// Intent: PACK-890 goal ("A profile import preview says a pack's hooks or tool servers could not be compared, naming the
// file, when either computer could not read the file that declares them, instead of calling them missing or extra"),
// VISION.md ("Failures are named, never guessed"), and README.md ("Export" and "Import").
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { LIMITS } from "../src/checks.ts";
import { packFilesRoot } from "../src/paths.ts";
import {
  PORTABLE_PROFILE_FORMAT,
  PORTABLE_PROFILE_VERSION,
  applyPortableProfileImport,
  exportPortableProfiles,
  parsePortableProfileBundle,
  previewPortableProfileImport,
} from "../src/profile-sync.ts";
import { ensureHome, savePack, saveProfiles, saveTags } from "../src/store.ts";
import type { PackRecord, Profile, SkillRecord } from "../src/types.ts";
import { denyList, denyRead, readsEverything } from "./deny-read.ts";
import { canLinkFiles } from "./link-swap.ts";
import { scratchFolder } from "./scratch-folder.ts";

const SQL = "---\nname: sql-tuning\ndescription: Finds slow queries\n---\n\nRead the query plan first.\n";
const DEPLOY = "---\ndescription: Deploys the branch to staging\n---\n\nDeploy the branch.\n";
const TESTER = "---\nname: tester\ndescription: Runs the tests a change needs\n---\n\nRun the tests.\n";
const SCRIPTS = {
  "scripts/guard.js": "process.exit(0);\n",
  "scripts/extra.js": "process.exit(0);\n",
  "scripts/notes.js": "process.stdin.resume();\n",
};

const hookJson = (groups: Array<{ matcher: string; script: string }>) =>
  JSON.stringify({
    hooks: {
      PreToolUse: groups.map(({ matcher, script }) => ({
        matcher,
        hooks: [{ type: "command", command: `node \${CLAUDE_PLUGIN_ROOT}/${script}` }],
      })),
    },
  }, null, 2) + "\n";

// A skill, command or subagent file whose front matter declares one hook.
const hookedText = (name: string, matcher: string) => [
  "---",
  `name: ${name}`,
  "description: Finds slow queries",
  "hooks:",
  "  PreToolUse:",
  `    - matcher: ${matcher}`,
  "      hooks:",
  "        - type: command",
  '          command: "node ${CLAUDE_PLUGIN_ROOT}/scripts/guard.js"',
  "---",
  "",
  "Read the query plan first.",
].join("\n") + "\n";

const mcpJson = (names: readonly string[]) =>
  JSON.stringify({
    mcpServers: Object.fromEntries(names.map((name) => [name, { command: "node", args: ["${CLAUDE_PLUGIN_ROOT}/scripts/notes.js"] }])),
  }, null, 2) + "\n";

interface HomeFixture {
  root: string;
  home: string;
  files: string;
  at: (rel: string) => string;
}

function makePackHome(
  t: TestContext,
  prefix: string,
  packId: string,
  files: Record<string, string>,
  skillPaths: readonly string[],
  profiles: Profile[] = [],
): HomeFixture {
  const root = scratchFolder(t, prefix);
  const home = path.join(root, "packdeck");
  ensureHome(home);
  const filesRoot = packFilesRoot(home, packId);
  for (const [rel, text] of Object.entries(files)) {
    const full = path.join(filesRoot, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, text);
  }
  const skills: SkillRecord[] = skillPaths.map((relativePath) => ({
    packId,
    name: path.posix.basename(relativePath),
    author: "acme",
    directory: path.join(filesRoot, ...relativePath.split("/")),
    relativePath,
  }));
  const pack: PackRecord = {
    id: packId,
    source: `https://github.com/acme/${packId.split("/").pop()}`,
    author: "acme",
    commit: "0123456789abcdef0123456789abcdef01234567",
    branch: "main",
    defaultBranch: "main",
    skills,
    installedPluginNames: [packId.split("/").pop()!],
  };
  savePack(home, pack);
  saveProfiles(home, profiles);
  return { root, home, files: filesRoot, at: (rel) => path.join(filesRoot, ...rel.split("/")) };
}

const stripErrno = (line: string) => line.replaceAll(/ \((?:EACCES|EPERM)\)/g, "");

type Preview = ReturnType<typeof previewPortableProfileImport>;

// Exports from one computer and previews on another, with the given files closed on one of them only.
function previewWith(src: HomeFixture, dst: HomeFixture, side: "exporting" | "this", closed: readonly string[]): Preview {
  const reopen = closed.map((file) => denyRead((side === "exporting" ? src : dst).at(file)));
  const allow = () => reopen.splice(0).forEach((open) => open());
  try {
    const { json } = exportPortableProfiles(src.home);
    if (side === "exporting") allow();
    return previewPortableProfileImport(dst.home, json);
  } finally {
    allow();
  }
}

// What the preview says of one pack's parts, by the names a person reads. A part only this computer holds has no row
// but its id, so those are named from this computer's own export.
function differences(preview: Preview, dst: HomeFixture) {
  const labels = new Map([
    ...exportPortableProfiles(dst.home).bundle.packs.flatMap((pack) => pack.parts.map((part) => [part.id, part.label] as const)),
    ...preview.executablePartsNeedingApproval.map((part) => [part.id, part.label] as const),
  ]);
  const [diff] = preview.partDifferences;
  return {
    missing: (diff?.missingLocally ?? []).map((id) => labels.get(id)).sort(),
    extra: (diff?.extraLocally ?? []).map((id) => labels.get(id)).sort(),
    notCompared: (diff?.notCompared ?? []).map((item) => `${item.label}: ${stripErrno(item.reason)}`).sort(),
  };
}

const daily = (packId: string): Profile[] => [{ name: "Daily", on: false, members: [{ packId }] }];

// Bounded check of one rule on the real engine: whichever combination of a pack's plugin.json, hooks/hooks.json and
// .mcp.json cannot be read on either the exporting or the importing computer, a profile import preview never calls a
// hook or tool server declared in an unreadable file missing or extra; instead it names each unreadable file, says each
// affected hook or tool server could not be compared, keeps picked parts out of missingPartRefs, and still reports real
// missing or extra hooks and tool servers from readable files. All 8 exporting states x 8 importing states = 64 pairs.
test("bounded check: whichever combination of plugin.json, hooks/hooks.json and .mcp.json cannot be read on either computer, import preview names each file and never calls affected parts missing or extra", { skip: readsEverything }, (t) => {
  const manifest = ".claude-plugin/plugin.json";
  const hooks = "hooks/hooks.json";
  const servers = ".mcp.json";
  const tracked = [manifest, hooks, servers] as const;

  const baseFiles = {
    [manifest]: JSON.stringify({ name: "team-pack" }),
    "skills/sql-tuning/SKILL.md": SQL,
    "commands/deploy.md": DEPLOY,
    "agents/tester.md": TESTER,
    ...SCRIPTS,
  };
  const srcFiles = {
    ...baseFiles,
    [hooks]: hookJson([{ matcher: "Bash", script: "scripts/guard.js" }, { matcher: "Write", script: "scripts/extra.js" }]),
    [servers]: mcpJson(["notes", "src-only"]),
  };
  const dstFiles = {
    ...baseFiles,
    [hooks]: hookJson([{ matcher: "Bash", script: "scripts/guard.js" }, { matcher: "Edit", script: "scripts/extra.js" }]),
    [servers]: mcpJson(["notes", "dst-only"]),
  };

  const src = makePackHome(t, "packdeck-fv-src-", "team-pack", srcFiles, ["skills/sql-tuning"]);
  const dst = makePackHome(t, "packdeck-fv-dst-", "team-pack", dstFiles, ["skills/sql-tuning"]);

  // Read the real ids once while everything is readable so the Picked profile references real parts.
  const baseline = exportPortableProfiles(src.home);
  const srcParts = baseline.bundle.packs[0].parts;
  const guardId = srcParts.find((p) => p.label === "hook on PreToolUse matching Bash")!.id;
  const srcOnlyHookId = srcParts.find((p) => p.label === "hook on PreToolUse matching Write")!.id;
  const notesId = srcParts.find((p) => p.label === "tool server notes")!.id;
  const srcOnlyServerId = srcParts.find((p) => p.label === "tool server src-only")!.id;
  const dstBaseline = exportPortableProfiles(dst.home);
  const dstParts = dstBaseline.bundle.packs[0].parts;
  const dstOnlyHookId = dstParts.find((p) => p.label === "hook on PreToolUse matching Edit")!.id;
  const dstOnlyServerId = dstParts.find((p) => p.label === "tool server dst-only")!.id;

  saveProfiles(src.home, [
    { name: "Whole", on: false, members: [{ packId: "team-pack" }] },
    {
      name: "Picked",
      on: false,
      members: [
        { packId: "team-pack", kind: "hook", memberId: guardId, memberName: "hook on PreToolUse matching Bash" },
        { packId: "team-pack", kind: "mcp", memberId: notesId, memberName: "notes" },
        { packId: "team-pack", kind: "command", memberId: "library:team-pack:.:commands/deploy.md", memberName: "deploy" },
        { packId: "team-pack", kind: "agent", memberId: "library:team-pack:agent:tester.md", memberName: "tester" },
      ],
    },
  ]);

  let cases = 0;
  for (let srcMask = 0; srcMask < 8; srcMask += 1) {
    const srcClosed = tracked.filter((_, i) => (srcMask & (1 << i)) !== 0);
    const reopenSrc = srcClosed.map((file) => denyRead(src.at(file)));
    let exported: ReturnType<typeof exportPortableProfiles>;
    try {
      exported = exportPortableProfiles(src.home);
    } finally {
      for (const allow of reopenSrc) allow();
    }

    const srcManifestClosed = srcClosed.includes(manifest);
    const srcHooksClosed = srcClosed.includes(hooks);
    const srcServersClosed = srcClosed.includes(servers);
    const srcReadsHooks = !srcManifestClosed && !srcHooksClosed;
    const srcReadsServers = !srcManifestClosed && !srcServersClosed;

    // Clean exports must omit `unread` completely; unreadable exports must record each closed file.
    if (srcMask === 0) {
      assert.equal(exported.bundle.packs[0].unread, undefined, "clean export must omit pack.unread");
    } else {
      assert.deepEqual(
        exported.bundle.packs[0].unread?.map((u) => u.place).sort(),
        [...srcClosed].sort(),
        `srcMask=${srcMask}: exported unread places`,
      );
    }

    for (let dstMask = 0; dstMask < 8; dstMask += 1) {
      const dstClosed = tracked.filter((_, i) => (dstMask & (1 << i)) !== 0);
      const reopenDst = dstClosed.map((file) => denyRead(dst.at(file)));
      let preview: ReturnType<typeof previewPortableProfileImport>;
      try {
        preview = previewPortableProfileImport(dst.home, exported.json);
      } finally {
        for (const allow of reopenDst) allow();
      }

      const label = `src=[${srcClosed.join(",")}] dst=[${dstClosed.join(",")}]`;
      const dstManifestClosed = dstClosed.includes(manifest);
      const dstHooksClosed = dstClosed.includes(hooks);
      const dstServersClosed = dstClosed.includes(servers);
      const dstReadsHooks = !dstManifestClosed && !dstHooksClosed;
      const dstReadsServers = !dstManifestClosed && !dstServersClosed;

      assert.equal(preview.digest, exported.digest, `${label}: digest round-trip`);

      // Expected missing and extra parts: only real differences from files readable on both computers.
      const expectedMissing = [
        ...(srcReadsHooks && dstReadsHooks ? [srcOnlyHookId] : []),
        ...(srcReadsServers && dstReadsServers ? [srcOnlyServerId] : []),
      ].sort();
      const expectedExtra = [
        ...(srcReadsHooks && dstReadsHooks ? [dstOnlyHookId] : []),
        ...(srcReadsServers && dstReadsServers ? [dstOnlyServerId] : []),
      ].sort();

      // Expected notCompared parts: parts readable on exactly one computer because the other computer could not read
      // the manifest or config that declares them.
      const expectedNotCompared: Array<{ id: string; files: string[]; who: "this computer" | "the exporting computer" }> = [];
      if (srcReadsHooks && !dstReadsHooks) {
        const files = [manifest, hooks].filter((f) => dstClosed.includes(f));
        expectedNotCompared.push({ id: guardId, files, who: "this computer" });
        expectedNotCompared.push({ id: srcOnlyHookId, files, who: "this computer" });
      } else if (!srcReadsHooks && dstReadsHooks) {
        const files = [manifest, hooks].filter((f) => srcClosed.includes(f));
        expectedNotCompared.push({ id: guardId, files, who: "the exporting computer" });
        expectedNotCompared.push({ id: dstOnlyHookId, files, who: "the exporting computer" });
      }
      if (srcReadsServers && !dstReadsServers) {
        const files = [manifest, servers].filter((f) => dstClosed.includes(f));
        expectedNotCompared.push({ id: notesId, files, who: "this computer" });
        expectedNotCompared.push({ id: srcOnlyServerId, files, who: "this computer" });
      } else if (!srcReadsServers && dstReadsServers) {
        const files = [manifest, servers].filter((f) => srcClosed.includes(f));
        expectedNotCompared.push({ id: notesId, files, who: "the exporting computer" });
        expectedNotCompared.push({ id: dstOnlyServerId, files, who: "the exporting computer" });
      }

      const diff = preview.partDifferences.find((d) => d.packId === "team-pack");
      if (expectedMissing.length === 0 && expectedExtra.length === 0 && expectedNotCompared.length === 0) {
        assert.equal(diff, undefined, `${label}: expected no partDifferences`);
      } else {
        assert.ok(diff, `${label}: expected partDifferences`);
        assert.deepEqual(diff.missingLocally, expectedMissing, `${label}: missingLocally`);
        assert.deepEqual(diff.extraLocally, expectedExtra, `${label}: extraLocally`);
        assert.deepEqual(
          diff.notCompared.map((item) => item.id).sort(),
          expectedNotCompared.map((item) => item.id).sort(),
          `${label}: notCompared ids`,
        );
        for (const exp of expectedNotCompared) {
          const actual = diff.notCompared.find((item) => item.id === exp.id)!;
          for (const file of exp.files) {
            assert.ok(
              actual.reason.includes(`${exp.who} could not read ${file}`),
              `${label}: expected reason for ${exp.id} to mention "${exp.who} could not read ${file}", got "${actual.reason}"`,
            );
          }
          // Every exported part blocked by a local unreadable file must carry localStatus "not-read", never "pack-missing".
          if (exp.who === "this computer") {
            const execRow = preview.executablePartsNeedingApproval.find((p) => p.id === exp.id)!;
            assert.equal(execRow.localStatus, "not-read", `${label}: ${exp.id} localStatus`);
            assert.equal(execRow.requiresFreshApproval, true, `${label}: ${exp.id} requiresFreshApproval`);
          }
        }
      }

      // Pack-level unread notices must name every closed file on each side, even when neither side read any parts from it.
      const expectedNotices = [
        ...(srcManifestClosed ? ["Any hooks and tool servers that need .claude-plugin/plugin.json from team-pack could not be compared; the exporting computer could not read .claude-plugin/plugin.json"] : []),
        ...(srcHooksClosed ? ["Any hooks declared in hooks/hooks.json from team-pack could not be compared; the exporting computer could not read hooks/hooks.json"] : []),
        ...(srcServersClosed ? ["Any tool servers declared in .mcp.json from team-pack could not be compared; the exporting computer could not read .mcp.json"] : []),
        ...(dstManifestClosed ? ["Any commands, subagents, hooks and tool servers that need .claude-plugin/plugin.json from team-pack could not be compared; this computer could not read .claude-plugin/plugin.json"] : []),
        ...(dstHooksClosed ? ["Any hooks declared in hooks/hooks.json from team-pack could not be compared; this computer could not read hooks/hooks.json"] : []),
        ...(dstServersClosed ? ["Any tool servers declared in .mcp.json from team-pack could not be compared; this computer could not read .mcp.json"] : []),
      ].sort();
      assert.deepEqual(preview.unreadFiles.map(stripErrno).sort(), expectedNotices, `${label}: unreadFiles`);
      for (const notice of preview.unreadFiles) {
        assert.ok(preview.warnings.includes(`${notice}.`), `${label}: warning missing "${notice}."`);
      }

      // Picked profile must never report any of its readable-on-disk parts as missing while a settings file is closed.
      const pickedEntry = preview.profiles.find((p) => p.name === "Picked")!;
      assert.deepEqual(pickedEntry.missingPartRefs, [], `${label}: picked missingPartRefs`);
      const expectedUnreadRefs = [
        ...(!dstReadsHooks ? ["team-pack hook on PreToolUse matching Bash"] : []),
        ...(!dstReadsServers ? ["team-pack MCP server notes"] : []),
        ...(dstManifestClosed ? ["team-pack slash command deploy", "team-pack subagent tester"] : []),
      ].sort();
      assert.deepEqual(pickedEntry.unreadPartRefs, expectedUnreadRefs, `${label}: picked unreadPartRefs`);

      cases += 1;
    }
  }
  assert.equal(cases, 64);
  t.diagnostic(`${cases} cases`);
});

test("broken JSON, non-object JSON, oversized files, linked files and linked folders are named in import preview instead of calling parts missing or extra", (t) => {
  // Intent: PACK-890 goal + PACK-773 continuity: every unreadable/unused settings file Packdeck reports on export is
  // carried and matched symmetrically in import preview.
  const baseFiles = {
    ".claude-plugin/plugin.json": JSON.stringify({ name: "team-pack" }),
    "skills/sql-tuning/SKILL.md": SQL,
    "hooks/hooks.json": hookJson([{ matcher: "Bash", script: "scripts/guard.js" }]),
    ".mcp.json": mcpJson(["notes"]),
    ...SCRIPTS,
  };
  const profiles: Profile[] = [{ name: "Daily", on: false, members: [{ packId: "team-pack" }] }];
  const faults: Array<{
    name: string;
    file: string;
    spoil: (at: (rel: string) => string, outside: string) => void;
    expectedReason: string;
    needsLinks?: true;
    affectedKind: "hook" | "server";
  }> = [
    {
      name: "broken hooks JSON",
      file: "hooks/hooks.json",
      spoil: (at) => fs.writeFileSync(at("hooks/hooks.json"), "{ broken"),
      expectedReason: "could not read hooks/hooks.json (its JSON is broken)",
      affectedKind: "hook",
    },
    {
      name: "non-object .mcp.json",
      file: ".mcp.json",
      spoil: (at) => fs.writeFileSync(at(".mcp.json"), "[]"),
      expectedReason: "could not read .mcp.json (its JSON is not an object)",
      affectedKind: "server",
    },
    {
      name: "oversized hooks/hooks.json",
      file: "hooks/hooks.json",
      spoil: (at) => fs.appendFileSync(at("hooks/hooks.json"), " ".repeat(5 * 1024 * 1024)),
      expectedReason: "could not read hooks/hooks.json (it is larger than 5 MB)",
      affectedKind: "hook",
    },
    {
      name: "linked hooks/hooks.json",
      file: "hooks/hooks.json",
      spoil: (at, outside) => {
        const moved = path.join(outside, "hooks.json");
        fs.renameSync(at("hooks/hooks.json"), moved);
        fs.symlinkSync(moved, at("hooks/hooks.json"), "file");
      },
      expectedReason: "could not read hooks/hooks.json (it is a link, which Packdeck does not follow)",
      needsLinks: true,
      affectedKind: "hook",
    },
    {
      name: "linked hooks folder",
      file: "hooks/hooks.json",
      spoil: (at, outside) => {
        const moved = path.join(outside, "hooks");
        fs.renameSync(at("hooks"), moved);
        fs.symlinkSync(moved, at("hooks"), "junction");
      },
      expectedReason: "could not read hooks/hooks.json (its folder hooks is a link, which Packdeck does not follow)",
      affectedKind: "hook",
    },
  ];

  for (const fault of faults) {
    const src = makePackHome(t, "packdeck-fault-src-", "team-pack", baseFiles, ["skills/sql-tuning"], profiles);
    const dst = makePackHome(t, "packdeck-fault-dst-", "team-pack", baseFiles, ["skills/sql-tuning"], profiles);
    const srcOutside = path.join(src.root, "outside");
    const dstOutside = path.join(dst.root, "outside");
    fs.mkdirSync(srcOutside);
    fs.mkdirSync(dstOutside);
    if (fault.needsLinks && !canLinkFiles(t, srcOutside)) continue;

    // Direction 1: complete export, fault on importing computer
    const clean = exportPortableProfiles(src.home);
    assert.equal(clean.bundle.packs[0].unread, undefined, fault.name);
    fault.spoil(dst.at, dstOutside);
    const localFault = previewPortableProfileImport(dst.home, clean.json);
    assert.deepEqual(localFault.partDifferences.map((d) => ({ missing: d.missingLocally, extra: d.extraLocally, kinds: d.notCompared.map((n) => n.kind) })), [
      { missing: [], extra: [], kinds: [fault.affectedKind] },
    ], `${fault.name} (local)`);
    assert.equal(localFault.partDifferences[0].notCompared[0].reason, `this computer ${fault.expectedReason}`, `${fault.name} (local reason)`);
    assert.ok(localFault.unreadFiles.some((line) => line.includes(`this computer ${fault.expectedReason}`)), `${fault.name} (local unreadFiles)`);

    // Direction 2: fault on exporting computer, clean importing computer
    const cleanDst = makePackHome(t, "packdeck-fault-clean-dst-", "team-pack", baseFiles, ["skills/sql-tuning"], profiles);
    fault.spoil(src.at, srcOutside);
    const partial = exportPortableProfiles(src.home);
    const remoteFault = previewPortableProfileImport(cleanDst.home, partial.json);
    assert.deepEqual(remoteFault.partDifferences.map((d) => ({ missing: d.missingLocally, extra: d.extraLocally, kinds: d.notCompared.map((n) => n.kind) })), [
      { missing: [], extra: [], kinds: [fault.affectedKind] },
    ], `${fault.name} (exporting)`);
    assert.equal(remoteFault.partDifferences[0].notCompared[0].reason, `the exporting computer ${fault.expectedReason}`, `${fault.name} (exporting reason)`);
    assert.ok(remoteFault.unreadFiles.some((line) => line.includes(`the exporting computer ${fault.expectedReason}`)), `${fault.name} (exporting unreadFiles)`);

    // Direction 3: both computers have the fault; Apply repeats both notices
    const bothFault = previewPortableProfileImport(dst.home, partial.json);
    assert.deepEqual(bothFault.partDifferences, [], `${fault.name} (both)`);
    assert.equal(bothFault.unreadFiles.length, 2, `${fault.name} (both unreadFiles)`);
    const applied = applyPortableProfileImport(dst.home, partial.json, { digest: bothFault.digest });
    for (const notice of bothFault.unreadFiles) {
      assert.ok(applied.effects.includes(notice), `${fault.name}: Apply effects missing "${notice}"`);
    }
  }
});

test("two plugins in one pack, portable mcp.json, embedded skill hooks, missing pack unread notices and sensitive config names behave accurately", { skip: readsEverything }, (t) => {
  // 1. Two plugins in one pack: unreadable hooks/hooks.json in plugins/db does not suppress real differences in plugins/web.
  const plugin = (folder: string, skill: string, matcher: string, extraMatcher?: string) => Object.fromEntries(
    Object.entries({
      ".claude-plugin/plugin.json": JSON.stringify({ name: folder }),
      [`skills/${skill}/SKILL.md`]: SQL.replace("sql-tuning", skill),
      "hooks/hooks.json": hookJson([
        { matcher, script: "scripts/guard.js" },
        ...(extraMatcher ? [{ matcher: extraMatcher, script: "scripts/extra.js" }] : []),
      ]),
      ...SCRIPTS,
    }).map(([rel, text]) => [`plugins/${folder}/${rel}`, text]),
  );
  const srcTwo = makePackHome(
    t,
    "packdeck-two-src-",
    "multi-pack",
    { ...plugin("db", "sql-tuning", "Bash"), ...plugin("web", "page-speed", "Write", "Glob") },
    ["plugins/db/skills/sql-tuning", "plugins/web/skills/page-speed"],
    [{ name: "Daily", on: false, members: [{ packId: "multi-pack" }] }],
  );
  const dstTwo = makePackHome(
    t,
    "packdeck-two-dst-",
    "multi-pack",
    { ...plugin("db", "sql-tuning", "Bash"), ...plugin("web", "page-speed", "Write", "Read") },
    ["plugins/db/skills/sql-tuning", "plugins/web/skills/page-speed"],
  );
  const reopenDb = denyRead(srcTwo.at("plugins/db/hooks/hooks.json"));
  const partialTwo = exportPortableProfiles(srcTwo.home);
  reopenDb();
  const previewTwo = previewPortableProfileImport(dstTwo.home, partialTwo.json);
  const diffTwo = previewTwo.partDifferences[0];
  assert.equal(diffTwo.missingLocally.length, 1, "web Glob hook stays missing locally");
  assert.equal(diffTwo.extraLocally.length, 1, "web Read hook stays extra locally");
  assert.deepEqual(
    diffTwo.notCompared.map((n) => [n.label, stripErrno(n.reason)]),
    [["hook on PreToolUse matching Bash", "the exporting computer could not read plugins/db/hooks/hooks.json"]],
  );

  // 2. Embedded skill hook when .claude-plugin/plugin.json is unreadable on either side: never falsely missing or extra.
  const embeddedFiles = {
    ".claude-plugin/plugin.json": JSON.stringify({ name: "embed-pack" }),
    "skills/sql-tuning/SKILL.md": hookedText("sql-tuning", "Bash"),
    "scripts/guard.js": SCRIPTS["scripts/guard.js"],
  };
  const srcEmb = makePackHome(t, "packdeck-emb-src-", "embed-pack", embeddedFiles, ["skills/sql-tuning"], [{ name: "Daily", on: false, members: [{ packId: "embed-pack" }] }]);
  const dstEmb = makePackHome(t, "packdeck-emb-dst-", "embed-pack", embeddedFiles, ["skills/sql-tuning"]);
  const cleanEmb = exportPortableProfiles(srcEmb.home);
  const reopenEmbDst = denyRead(dstEmb.at(".claude-plugin/plugin.json"));
  const previewEmbLocal = previewPortableProfileImport(dstEmb.home, cleanEmb.json);
  reopenEmbDst();
  assert.deepEqual(previewEmbLocal.partDifferences[0].missingLocally, [], "embedded hook must not be missing when local manifest is closed");
  assert.deepEqual(previewEmbLocal.partDifferences[0].extraLocally, [], "loose embedded hook must not be extra when local manifest is closed");
  assert.equal(previewEmbLocal.partDifferences[0].notCompared.length, 2);

  const reopenEmbSrc = denyRead(srcEmb.at(".claude-plugin/plugin.json"));
  const partialEmb = exportPortableProfiles(srcEmb.home);
  reopenEmbSrc();
  const previewEmbRemote = previewPortableProfileImport(dstEmb.home, partialEmb.json);
  assert.deepEqual(previewEmbRemote.partDifferences[0].missingLocally, [], "exported loose embedded hook must not be missing when exporting manifest was closed");
  assert.deepEqual(previewEmbRemote.partDifferences[0].extraLocally, [], "local plugin embedded hook must not be extra when exporting manifest was closed");
  assert.equal(previewEmbRemote.partDifferences[0].notCompared.length, 2);

  // 3. Missing pack on importing computer whose export had unreadable hooks/hooks.json still names it in preview and Apply.
  const emptyDst = makePackHome(t, "packdeck-missing-dst-", "other-pack", { "skills/s/SKILL.md": SQL }, ["skills/s"]);
  const missingPreview = previewPortableProfileImport(emptyDst.home, partialTwo.json);
  assert.deepEqual(
    missingPreview.unreadFiles.map(stripErrno),
    ["Any hooks declared in plugins/db/hooks/hooks.json from multi-pack may be missing from this bundle; the exporting computer could not read plugins/db/hooks/hooks.json"],
  );
  const missingApplied = applyPortableProfileImport(emptyDst.home, partialTwo.json, { digest: missingPreview.digest });
  assert.ok(missingApplied.effects.some((line) => line.includes("plugins/db/hooks/hooks.json")));

  // 4. Sensitive config filename (state.json) is redacted in bundle.packs[0].unread and still hides hooks on import,
  // while leaving a real extra tool server in readable .mcp.json reported as extra.
  const sensitiveFiles = {
    ".claude-plugin/plugin.json": JSON.stringify({ name: "sens-pack", hooks: "./state.json" }),
    "skills/sql-tuning/SKILL.md": SQL,
    "state.json": hookJson([{ matcher: "Bash", script: "scripts/guard.js" }]),
    ".mcp.json": mcpJson(["notes"]),
    ...SCRIPTS,
  };
  const srcSens = makePackHome(t, "packdeck-sens-src-", "sens-pack", sensitiveFiles, ["skills/sql-tuning"], [{ name: "Daily", on: false, members: [{ packId: "sens-pack" }] }]);
  const dstSens = makePackHome(t, "packdeck-sens-dst-", "sens-pack", { ...sensitiveFiles, ".mcp.json": mcpJson(["notes", "metrics"]) }, ["skills/sql-tuning"]);
  const reopenSens = denyRead(srcSens.at("state.json"));
  const sensExport = exportPortableProfiles(srcSens.home);
  reopenSens();
  assert.equal(sensExport.json.includes("state.json"), false, "bundle must not leak sensitive marker state.json");
  assert.equal(sensExport.bundle.packs[0].unread?.[0].place, "a file whose name is not shared");
  const sensPreview = previewPortableProfileImport(dstSens.home, sensExport.json);
  assert.equal(sensPreview.digest, sensExport.digest);
  assert.equal(sensPreview.partDifferences[0].extraLocally.length, 1, "extra server in readable .mcp.json stays extra");
  assert.deepEqual(
    sensPreview.partDifferences[0].notCompared.map((n) => [n.label, stripErrno(n.reason)]),
    [["hook on PreToolUse matching Bash", "the exporting computer could not read a file whose name is not shared"]],
  );

  // 5. Portable plugin.json beside .claude-plugin/plugin.json: closing plugin.json sets aside only mcp.json tool
  // servers while leaving real missing/extra hooks in hooks/hooks.json AND real missing/extra servers in readable
  // .mcp.json reported as missing/extra in both directions.
  const portableFiles = {
    ".claude-plugin/plugin.json": JSON.stringify({ name: "port-pack" }),
    "plugin.json": JSON.stringify({ $schema: "https://agent-plugins.org/schemas/1.1.0/plugin.schema.json", name: "port-pack" }),
    "mcp.json": JSON.stringify({
      $schema: "https://agent-plugins.org/schemas/1.1.0/mcp.schema.json",
      mcpServers: { notes: { type: "stdio", command: "node", args: ["${PLUGIN_ROOT}/scripts/notes.js"] } },
    }),
    ".mcp.json": mcpJson(["shared-srv", "src-srv"]),
    "hooks/hooks.json": hookJson([{ matcher: "Bash", script: "scripts/guard.js" }, { matcher: "Write", script: "scripts/extra.js" }]),
    "skills/sql-tuning/SKILL.md": SQL,
    ...SCRIPTS,
  };
  const srcPort = makePackHome(t, "packdeck-port-src-", "port-pack", portableFiles, ["skills/sql-tuning"], [{ name: "Daily", on: false, members: [{ packId: "port-pack" }] }]);
  const dstPort = makePackHome(t, "packdeck-port-dst-", "port-pack", {
    ...portableFiles,
    ".mcp.json": mcpJson(["shared-srv", "dst-srv"]),
    "hooks/hooks.json": hookJson([{ matcher: "Bash", script: "scripts/guard.js" }, { matcher: "Edit", script: "scripts/extra.js" }]),
  }, ["skills/sql-tuning"]);
  const cleanPort = exportPortableProfiles(srcPort.home);
  const labelsOf = (preview: ReturnType<typeof previewPortableProfileImport>, ids: readonly string[]) =>
    ids.map((id) => preview.executablePartsNeedingApproval.find((p) => p.id === id)?.label).sort();
  const reopenPortDst = denyRead(dstPort.at("plugin.json"));
  const portPreviewLocal = previewPortableProfileImport(dstPort.home, cleanPort.json);
  reopenPortDst();
  assert.deepEqual(
    labelsOf(portPreviewLocal, portPreviewLocal.partDifferences[0].missingLocally),
    ["hook on PreToolUse matching Write", "tool server src-srv"],
    "missing hook and missing .mcp.json server stay missing when only portable plugin.json is closed",
  );
  assert.deepEqual(
    labelsOf(portPreviewLocal, portPreviewLocal.partDifferences[0].extraLocally),
    ["hook on PreToolUse matching Edit", "tool server dst-srv"],
    "extra hook and extra .mcp.json server stay extra when only portable plugin.json is closed",
  );
  assert.deepEqual(
    portPreviewLocal.partDifferences[0].notCompared.map((n) => [n.label, stripErrno(n.reason)]),
    [["tool server notes", "this computer could not read plugin.json"]],
  );
  const reopenPortSrc = denyRead(srcPort.at("plugin.json"));
  const partialPort = exportPortableProfiles(srcPort.home);
  reopenPortSrc();
  const portPreviewRemote = previewPortableProfileImport(dstPort.home, partialPort.json);
  assert.deepEqual(
    labelsOf(portPreviewRemote, portPreviewRemote.partDifferences[0].missingLocally),
    ["hook on PreToolUse matching Write", "tool server src-srv"],
    "missing hook and missing .mcp.json server stay missing when exporting portable plugin.json is closed",
  );
  assert.deepEqual(
    labelsOf(portPreviewRemote, portPreviewRemote.partDifferences[0].extraLocally),
    ["hook on PreToolUse matching Edit", "tool server dst-srv"],
    "extra hook and extra .mcp.json server stay extra when exporting portable plugin.json is closed",
  );
  assert.deepEqual(
    portPreviewRemote.partDifferences[0].notCompared.map((n) => [n.label, stripErrno(n.reason)]),
    [["tool server notes", "the exporting computer could not read plugin.json"]],
  );
});

test("parsePortableProfileBundle validates pack.unread strictly and canonicalizes order and duplicates", () => {
  // Intent: portable bundle parser rejects malformed or leaky unread entries and keeps deterministic digests.
  const withUnread = (unread: unknown) => JSON.stringify({
    format: PORTABLE_PROFILE_FORMAT,
    version: PORTABLE_PROFILE_VERSION,
    packs: [{
      id: "acme/pack",
      source: "https://github.com/acme/pack",
      sourceKind: "github",
      commit: "0123456789abcdef0123456789abcdef01234567",
      branch: "main",
      defaultBranch: "main",
      author: "acme",
      skills: [],
      parts: [],
      unread,
    }],
    profiles: [],
    tags: {},
    excluded: { approvals: true, pluginHistory: true, state: true, codeViews: true, localPaths: true, accounts: true },
  });

  assert.throws(() => parsePortableProfileBundle(withUnread([])), /unread must be a list of unreadable files/);
  assert.throws(() => parsePortableProfileBundle(withUnread("hooks/hooks.json")), /unread must be a list of unreadable files/);
  assert.throws(() => parsePortableProfileBundle(withUnread([{ place: "hooks/hooks.json", is: "config", kinds: ["hook"], reason: "EACCES", extra: 1 }])), /unexpected fields: extra/);
  assert.throws(() => parsePortableProfileBundle(withUnread([{ place: "", is: "config", kinds: ["hook"], reason: "EACCES" }])), /place must not be empty/);
  assert.throws(() => parsePortableProfileBundle(withUnread([{ place: "/home/alice/hooks.json", is: "config", kinds: ["hook"], reason: "EACCES" }])), /place must not contain a local machine path/);
  assert.throws(() => parsePortableProfileBundle(withUnread([{ place: "state.json", is: "config", kinds: ["hook"], reason: "EACCES" }])), /place must not reference local-only state files/);
  assert.throws(() => parsePortableProfileBundle(withUnread([{ place: "hooks/hooks.json", is: "script", kinds: ["hook"], reason: "EACCES" }])), /is must be config, manifest, or folder/);
  assert.throws(() => parsePortableProfileBundle(withUnread([{ place: "hooks/hooks.json", is: "config", kinds: [], reason: "EACCES" }])), /kinds must be a list of hook or server/);
  assert.throws(() => parsePortableProfileBundle(withUnread([{ place: "hooks/hooks.json", is: "config", kinds: ["command"], reason: "EACCES" }])), /kinds\[0\] must be hook or server/);
  assert.throws(() => parsePortableProfileBundle(withUnread([{ place: "hooks/hooks.json", is: "config", kinds: ["hook"], reason: "   " }])), /reason must not be empty/);
  assert.throws(() => parsePortableProfileBundle(withUnread([{ place: "hooks/hooks.json", is: "config", kinds: ["hook"], reason: "/Users/bob/secret" }])), /reason must not contain a local machine path/);
  assert.throws(() => parsePortableProfileBundle(withUnread([{ place: "hooks/hooks.json", is: "config", kinds: ["hook"], reason: "approvals.json locked" }])), /reason must not reference local-only state files/);
  assert.throws(() => parsePortableProfileBundle(withUnread([{ place: "hooks/hooks.json", is: "config", kinds: ["hook"], reason: "its folder state.json is a link, which Packdeck does not follow" }])), /reason must not reference local-only state files/);

  const parsed = parsePortableProfileBundle(withUnread([
    { place: "hooks/hooks.json", is: "config", kinds: ["hook"], reason: "EACCES" },
    { place: ".claude-plugin/plugin.json", is: "manifest", kinds: ["server"], reason: "EACCES" },
    { place: ".claude-plugin/plugin.json", is: "manifest", kinds: ["hook"], reason: "EACCES" },
  ]));
  assert.deepEqual(parsed.packs[0].unread, [
    { place: ".claude-plugin/plugin.json", is: "manifest", kinds: ["hook", "server"], reason: "EACCES" },
    { place: "hooks/hooks.json", is: "config", kinds: ["hook"], reason: "EACCES" },
  ]);
});

// Intent: PACK-890 goal, for a pack that holds a manifest for more than one agent: the later manifest is read when the
// first cannot be, so that computer lists parts the other one, reading the first, does not.
test("a part listed only because an earlier manifest could not be read is not compared, and the rest of that plugin still is", { skip: readsEverything }, (t) => {
  const files = (matcher: string) => ({
    ".claude-plugin/plugin.json": JSON.stringify({ name: "two-agents" }),
    ".codex-plugin/plugin.json": JSON.stringify({ name: "two-agents", hooks: "./hooks/codex.json", mcpServers: "./servers/codex.json" }),
    "hooks/hooks.json": hookJson([{ matcher: "Bash", script: "scripts/guard.js" }, { matcher, script: "scripts/extra.js" }]),
    "hooks/codex.json": hookJson([{ matcher: "Read", script: "scripts/guard.js" }]),
    "servers/codex.json": mcpJson(["notes"]),
    "skills/sql-tuning/SKILL.md": hookedText("sql-tuning", "Grep"),
    ...SCRIPTS,
  });
  const make = (prefix: string, matcher: string) => makePackHome(t, prefix, "two-agents", files(matcher), ["skills/sql-tuning"], daily("two-agents"));
  const [src, same, changed] = [make("packdeck-agents-src-", "Write"), make("packdeck-agents-same-", "Write"), make("packdeck-agents-dst-", "Edit")];
  const closed = [".claude-plugin/plugin.json"];
  const blamed = (who: string) => ["hook on PreToolUse matching Read", "tool server notes"].map((label) => `${label}: ${who} could not read .claude-plugin/plugin.json`);
  for (const [side, who] of [["this", "this computer"], ["exporting", "the exporting computer"]] as const) {
    assert.deepEqual(differences(previewWith(src, same, side, closed), same), { missing: [], extra: [], notCompared: blamed(who) }, `identical copies, closed on ${who}`);
  }
  assert.deepEqual(
    differences(previewWith(src, changed, "this", closed), changed).extra,
    ["hook on PreToolUse matching Edit"],
    "a hook only this computer's hooks/hooks.json declares stays extra",
  );
  assert.deepEqual(
    differences(previewWith(src, changed, "exporting", closed), changed).missing,
    ["hook on PreToolUse matching Write"],
    "a hook only the exporting computer's hooks/hooks.json declares stays missing",
  );

  // A portable plugin.json leaves .mcp.json unread, so a computer that cannot read it lists servers the other does not.
  const portable = {
    "plugin.json": JSON.stringify({ $schema: "https://agent-plugins.org/schemas/1.1.0/plugin.schema.json", name: "portable" }),
    ".codex-plugin/plugin.json": JSON.stringify({ name: "portable" }),
    ".mcp.json": mcpJson(["notes"]),
    "skills/sql-tuning/SKILL.md": SQL,
    ...SCRIPTS,
  };
  const [from, to] = ["src", "dst"].map((side) => makePackHome(t, `packdeck-portable-${side}-`, "portable", portable, ["skills/sql-tuning"], daily("portable")));
  for (const [side, who] of [["this", "this computer"], ["exporting", "the exporting computer"]] as const) {
    assert.deepEqual(
      differences(previewWith(from, to, side, ["plugin.json"]), to),
      { missing: [], extra: [], notCompared: [`tool server notes: ${who} could not read plugin.json`] },
      `portable plugin.json closed on ${who}`,
    );
  }
});

// Intent: PACK-890 goal: only a part whose declaring file could not be read is set aside, so a plugin with its own
// readable manifest is compared whatever a manifest above it holds.
test("an unreadable manifest above a plugin leaves that plugin's front matter hooks compared, and its own sets them aside", { skip: readsEverything }, (t) => {
  const files = (matcher: string) => ({
    ".claude-plugin/plugin.json": JSON.stringify({ name: "outer" }),
    "skills/page-speed/SKILL.md": SQL.replace("sql-tuning", "page-speed"),
    "plugins/db/.claude-plugin/plugin.json": JSON.stringify({ name: "db" }),
    "plugins/db/skills/sql-tuning/SKILL.md": hookedText("sql-tuning", matcher),
    "plugins/db/scripts/guard.js": SCRIPTS["scripts/guard.js"],
    "scripts/guard.js": SCRIPTS["scripts/guard.js"],
  });
  const make = (prefix: string, matcher: string) => makePackHome(t, prefix, "nested", files(matcher), ["skills/page-speed", "plugins/db/skills/sql-tuning"], daily("nested"));
  const [src, same, changed] = [make("packdeck-nested-src-", "Write"), make("packdeck-nested-same-", "Write"), make("packdeck-nested-dst-", "Edit")];
  for (const side of ["this", "exporting"] as const) {
    assert.deepEqual(differences(previewWith(src, changed, side, [".claude-plugin/plugin.json"]), changed), {
      missing: ["hook on PreToolUse matching Write in skills/sql-tuning/SKILL.md"],
      extra: ["hook on PreToolUse matching Edit in skills/sql-tuning/SKILL.md"],
      notCompared: [],
    }, `outer manifest closed on ${side} computer`);
    const own = differences(previewWith(src, same, side, ["plugins/db/.claude-plugin/plugin.json"]), same);
    assert.deepEqual([own.missing, own.extra], [[], []], `own manifest closed on ${side} computer`);
    assert.equal(own.notCompared.length, 2, "the hook is listed under the outer plugin on one computer and under its own on the other");
  }
});

// Intent: PACK-890 goal, "the file that declares them": a skill, command or subagent file declares hooks in its front
// matter as hooks/hooks.json does in its own.
test("a hook declared in a SKILL.md, command or subagent file that cannot be read is not compared, and the file is named", { skip: readsEverything }, (t) => {
  const declaring = { "skills/sql-tuning/SKILL.md": "Bash", "commands/deploy.md": "Write", "agents/tester.md": "Edit" };
  const files = {
    ".claude-plugin/plugin.json": JSON.stringify({ name: "team-pack" }),
    ...Object.fromEntries(Object.entries(declaring).map(([file, matcher]) => [file, hookedText("sql-tuning", matcher)])),
    ...SCRIPTS,
  };
  const [src, dst] = ["src", "dst"].map((side) => makePackHome(t, `packdeck-text-${side}-`, "team-pack", files, ["skills/sql-tuning"], daily("team-pack")));
  const skillHook = exportPortableProfiles(src.home).bundle.packs[0].parts.find((part) => part.config === "skills/sql-tuning/SKILL.md")!;
  saveProfiles(src.home, [{ name: "Picked", on: false, members: [{ packId: "team-pack", kind: "hook", memberId: skillHook.id, memberName: skillHook.label }] }]);

  for (const [file, matcher] of Object.entries(declaring)) {
    for (const [side, who] of [["this", "this computer"], ["exporting", "the exporting computer"]] as const) {
      const preview = previewWith(src, dst, side, [file]);
      assert.deepEqual(differences(preview, dst), {
        missing: [], extra: [], notCompared: [`hook on PreToolUse matching ${matcher} in ${file}: ${who} could not read ${file}`],
      }, `${file} closed on ${who}`);
      assert.deepEqual(
        preview.unreadFiles.map(stripErrno),
        [`Any hooks and tool servers declared in ${file} from team-pack could not be compared; ${who} could not read ${file}`],
      );
    }
  }

  const picked = previewWith(src, dst, "this", ["skills/sql-tuning/SKILL.md"]).profiles[0];
  assert.deepEqual([picked.missingPartRefs, picked.unreadPartRefs], [[], [`team-pack ${skillHook.label}`]]);

  const reopen = denyRead(src.at("commands/deploy.md"));
  const { warnings } = exportPortableProfiles(src.home);
  reopen();
  assert.deepEqual(warnings.filter((line) => line.startsWith("This export")).map(stripErrno), ["This export leaves out any hooks and tool servers declared in commands/deploy.md from team-pack; this computer could not read commands/deploy.md."]);

  const closedFolder = previewWith(src, dst, "this", ["skills/sql-tuning"]);
  assert.equal(closedFolder.unreadFiles.length, 1, `one closed folder is named once, got ${closedFolder.unreadFiles.join(" | ")}`);
});

// Intent: the portable format 0.3.0 reads and writes: an export it made stays importable, and only the new unread reasons
// get a stricter check. The text is the one the engine gives a hook that runs a file its pack does not hold.
test("an export that names state.json in a sentence, as 0.3.0 writes it, still imports and is still written that way", (t) => {
  const files = {
    ".claude-plugin/plugin.json": JSON.stringify({ name: "team-pack" }),
    "skills/sql-tuning/SKILL.md": SQL,
    "hooks/hooks.json": hookJson([{ matcher: "Bash", script: "state.json" }]),
  };
  const [src, dst] = ["src", "dst"].map((side) => makePackHome(t, `packdeck-older-${side}-`, "team-pack", files, ["skills/sql-tuning"], daily("team-pack")));
  saveTags(src.home, { "team-pack": ["writes state.json"] });
  const exported = exportPortableProfiles(src.home);
  const older = structuredClone(exported.bundle);
  older.packs[0].parts[0].unreadable = "state.json is not a regular file in the pack";
  older.tags = { "team-pack": ["writes state.json"] };
  assert.equal(previewPortableProfileImport(dst.home, JSON.stringify(older)).canApply, true);
  assert.deepEqual([exported.bundle.packs[0].parts[0].unreadable, exported.bundle.tags], [older.packs[0].parts[0].unreadable, older.tags]);
});

// Intent: the choice made for PACK-890, "Warn at export that 0.3.0 and older cannot import it": 0.3.0 knows a pack's
// unsearched folders but refuses a file with unread ones, so only the second kind of export says so, once.
test("an export says 0.3.0 and older cannot import it when a file could not be read, and not when all could or only a commands folder was closed", { skip: readsEverything }, (t) => {
  const files = {
    ".claude-plugin/plugin.json": JSON.stringify({ name: "team-pack" }),
    "skills/sql-tuning/SKILL.md": SQL,
    "hooks/hooks.json": hookJson([{ matcher: "Bash", script: "scripts/guard.js" }]),
    ".mcp.json": mcpJson(["notes"]),
    "commands/deploy.md": hookedText("deploy", "Write"),
    ...SCRIPTS,
  };
  const { home, at } = makePackHome(t, "packdeck-older-reader-", "team-pack", files, ["skills/sql-tuning"], daily("team-pack"));
  const exportWith = (...closed: string[]) => {
    const reopen = closed.map((file) => denyRead(at(file)));
    try {
      const { bundle, warnings } = exportPortableProfiles(home);
      return { fields: Object.keys(bundle.packs[0]).filter((key) => key.startsWith("un")), older: warnings.filter((line) => line.includes("0.3.0")) };
    } finally {
      reopen.forEach((open) => open());
    }
  };
  assert.deepEqual(exportWith(), { fields: [], older: [] });
  // Denying a folder's listing on Windows still lets each file in it be opened, so nothing is unsearched there.
  if (process.platform !== "win32") assert.deepEqual(exportWith("commands"), { fields: ["unsearched"], older: [] });
  assert.deepEqual(exportWith("hooks/hooks.json", ".mcp.json"), {
    fields: ["unread"],
    older: ["Packdeck 0.3.0 and older cannot import this export. To make one they can import, fix each file or folder named here and export again."],
  });
});

// The profile import preview's own words for the two parts the tests below pick, and for a file or folder it names.
const DEPLOY_PICK = "team-pack slash command deploy";
const TESTER_PICK = "team-pack subagent tester";
const LINK = " (it is a link, which Packdeck does not follow)";
const couldNotCompare = (what: string, place: string, why = "") => `Any ${what} ${place} from team-pack could not be compared; this computer could not read ${place}${why}`;

// Puts a link in a folder's place and says how to undo it.
function linkFolder(home: HomeFixture, folder: string): () => void {
  const [at, moved] = [home.at(folder), home.at(`held-${folder.replaceAll("/", "-")}`)];
  fs.renameSync(at, moved);
  fs.symlinkSync(moved, at, "junction");
  return () => {
    fs.unlinkSync(at);
    fs.renameSync(moved, at);
  };
}

// Intent: the follow-up to the preview's unreadable settings files: "says a picked slash command or subagent could not be
// compared, naming its file, when this computer's copy of that file cannot be read, instead of listing it under missing
// parts", the ask to cover linked folders too, and the ask that for a file "over Packdeck's 5 MB limit" the import preview
// "name the file and its size limit instead of [...] calling it missing". Bounded check of one rule on the real engine: a
// picked command or subagent is called missing exactly when it is not found and nothing this computer could not read, use,
// list or follow may be or hold it, and each file or linked folder that may is named. Every state of the pack's manifest,
// its two folders, and the two command files and two subagent files in each plain folder: 2 x (5 x 5 + 2) x (5 x 6 + 2) =
// 1728 cases. Windows has no folder that cannot be listed while its files open, 2 x 26 x 31 = 1612, and without file links
// 2 x 17 x 21 = 714.
test("bounded check: whichever command, subagent and manifest files and folders this computer cannot read, does not have, finds linked or finds over 5 MB, import preview calls a picked command or subagent missing only when none of them may be or hold it, and names the file or linked folder", { skip: readsEverything }, (t) => {
  const [manifest, deploy, rollback, tester, reviewer] = [".claude-plugin/plugin.json", "commands/deploy.md", "commands/rollback.md", "agents/tester.md", "agents/reviewer.md"];
  const files = {
    [manifest]: JSON.stringify({ name: "team-pack" }),
    "skills/sql-tuning/SKILL.md": SQL,
    [deploy]: DEPLOY,
    [rollback]: DEPLOY.replace("Deploys the branch to", "Rolls back"),
    [tester]: TESTER,
    [reviewer]: TESTER.replace("name: tester", "name: reviewer"),
  };
  // An export leaves out a member's id or its name when that holds a word it does not share, so a pick can come by either.
  const [deployId, testerId] = ["library:team-pack:.:commands/deploy.md", "library:team-pack:agent:tester.md"];
  const picks = [{ name: "Both", id: true, named: true }, { name: "By id", id: true, named: false }, { name: "By name", id: false, named: true }];
  const src = makePackHome(t, "packdeck-picks-src-", "team-pack", files, ["skills/sql-tuning"], picks.map(({ name, id, named }) => ({ name, on: false, members: [
    { packId: "team-pack", kind: "command" as const, ...(id ? { memberId: deployId } : {}), ...(named ? { memberName: "deploy" } : {}) },
    { packId: "team-pack", kind: "agent" as const, ...(id ? { memberId: testerId } : {}), ...(named ? { memberName: "tester" } : {}) },
  ] })));
  const dst = makePackHome(t, "packdeck-picks-dst-", "team-pack", { ...files, "notes/shared.md": TESTER }, ["skills/sql-tuning"]);
  const { json } = exportPortableProfiles(src.home);
  const fileLinks = canLinkFiles(t, path.dirname(dst.at("notes/shared.md")));

  type State = "readable" | "closed" | "gone" | "linked" | "too large" | "unlisted" | "named tester";
  let cases = 0;
  const check = (now: Record<string, State>) => {
    const preview = previewPortableProfileImport(dst.home, json);
    const label = JSON.stringify(now);
    const is = (place: string, state: State) => now[place] === state;
    const unread = (file: string) => is(file, "closed") || is(file, "linked") || is(file, "too large");
    const blamed = new Set<string>();
    // Without its only manifest the pack shows no plugin at all. Otherwise a pick is found, or its own file is to blame,
    // or whatever else may be or hold it is.
    const judge = (found: boolean, own: string, mayBe: string[], unlisted: boolean) => {
      const blame = is(manifest, "closed") ? [manifest] : found ? [] : unread(own) ? [own] : mayBe;
      if (found && blame.length === 0) return "found";
      for (const place of blame) blamed.add(place);
      if (is(manifest, "closed") || unread(own)) return "unread";
      return unlisted ? "unchecked" : blame.length > 0 ? "unread" : "missing";
    };
    const plain = (folder: string) => is(folder, "readable");
    const [noCommands, noAgents] = [is("commands", "unlisted"), is("agents", "unlisted")];
    assert.equal(preview.profiles.length, 3, label);
    for (const { name, id, named } of picks) {
      const verdicts = {
        // Only its id says where a command sits. Without one, as for any subagent, each folder that was not listed may hold it.
        [named ? DEPLOY_PICK : `team-pack slash command ${deployId}`]: judge(plain("commands") && is(deploy, "readable"), deploy, is("commands", "linked") ? ["commands"] : [], noCommands || (!id && noAgents)),
        [named ? TESTER_PICK : `team-pack subagent ${testerId}`]: judge(plain("agents") && (is(tester, "readable") || (named && is(reviewer, "named tester"))), tester, is("agents", "linked") ? ["agents"] : named && unread(reviewer) ? [reviewer] : [], noCommands || noAgents),
      };
      const listed = (verdict: string) => Object.keys(verdicts).filter((pick) => verdicts[pick] === verdict);
      const entry = preview.profiles.find((profile) => profile.name === name)!;
      assert.deepEqual({ missing: entry.missingPartRefs, unread: entry.unreadPartRefs, unchecked: entry.uncheckedPartRefs }, { missing: listed("missing"), unread: listed("unread"), unchecked: listed("unchecked") }, `${name}: ${label}`);
    }
    // A closed file that no pick needs is still named for the hooks and tool servers its front matter may declare.
    const about = (file: string) => {
      const pick = blamed.has(file) ? (file.startsWith("commands/") ? "commands" : "subagents") : null;
      if (is(file, "linked") || is(file, "too large")) return pick ? [couldNotCompare(`${pick} declared in`, file, is(file, "linked") ? LINK : " (it is larger than 5 MB)")] : [];
      return is(file, "closed") ? [couldNotCompare(`${pick ? `${pick}, ` : ""}hooks and tool servers declared in`, file)] : [];
    };
    const notices = is(manifest, "closed")
      ? [couldNotCompare("commands, subagents, hooks and tool servers that need", manifest)]
      : [
          ...(is("commands", "linked") ? [couldNotCompare("commands in", "commands", LINK)] : [deploy, rollback].flatMap(about)),
          ...(is("agents", "linked") ? [couldNotCompare("subagents in", "agents", LINK)] : [tester, reviewer].flatMap(about)),
        ];
    assert.deepEqual(preview.unreadFiles.map(stripErrno).sort(), notices.sort(), label);
    cases += 1;
  };
  const link: State[] = fileLinks ? ["linked"] : [];
  // Denying a folder's listing on Windows still lets each file in it be opened, so nothing is unsearched there.
  const folder: State[] = ["readable", "linked", ...(process.platform === "win32" ? [] : ["unlisted" as const])];
  const states: Array<[string, State[]]> = [
    [manifest, ["readable", "closed"]],
    ["commands", folder],
    [deploy, ["readable", "closed", "gone", "too large", ...link]],
    [rollback, ["readable", "closed", "gone", "too large", ...link]],
    ["agents", folder],
    [tester, ["readable", "closed", "gone", "too large", ...link]],
    [reviewer, ["readable", "closed", "gone", "too large", ...link, "named tester"]],
  ];
  // Puts the file or folder in one state and says how to undo it.
  const put = (place: string, state: State): (() => void) => {
    const at = dst.at(place);
    if (!(place in files)) return state === "linked" ? linkFolder(dst, place) : state === "unlisted" ? denyList(at) : () => {};
    fs.rmSync(at, { force: true });
    if (state === "linked") fs.symlinkSync(dst.at("notes/shared.md"), at, "file");
    else if (state !== "gone") fs.writeFileSync(at, state === "named tester" ? TESTER : files[place]);
    if (state === "too large") fs.truncateSync(at, LIMITS.fileBytes + 1);
    return state === "closed" ? denyRead(at) : () => {};
  };
  const walk = (at: number, now: Record<string, State>) => {
    if (at === states.length) return check(now);
    const [place, each] = states[at];
    // The files in a folder that is a link or cannot be listed are not seen, so their own states change nothing.
    for (const state of (now[path.posix.dirname(place)] ?? "readable") === "readable" ? each : each.slice(0, 1)) {
      const undo = put(place, state);
      try {
        walk(at + 1, { ...now, [place]: state });
      } finally {
        undo();
      }
    }
  };
  walk(0, {});
  assert.equal(cases, process.platform !== "win32" ? 1728 : fileLinks ? 1612 : 714);
  t.diagnostic(`${cases} cases`);
});

// Intent: the same goal, "naming its file", and the ask to cover linked folders, in a pack that brings two plugins with
// files of the same name: a command's id names its plugin, so the other plugin's file or linked folder is never blamed,
// and a subagent's own file is named although a folder that cannot be listed might hold one too.
test("a picked command or subagent in a pack with two plugins is matched to its own unreadable file or linked folder, also beside a folder that cannot be listed", { skip: readsEverything }, (t) => {
  const plugin = (name: string, skill: string) => ({
    [`plugins/${name}/.claude-plugin/plugin.json`]: JSON.stringify({ name }),
    [`plugins/${name}/skills/${skill}/SKILL.md`]: SQL.replace("sql-tuning", skill),
    [`plugins/${name}/commands/deploy.md`]: DEPLOY,
  });
  const files = { ...plugin("db", "sql-tuning"), ...plugin("web", "page-speed"), "plugins/web/agents/tester.md": TESTER, "plugins/db/agents/reviewer.md": TESTER.replace("name: tester", "name: reviewer") };
  const skills = ["plugins/db/skills/sql-tuning", "plugins/web/skills/page-speed"];
  const src = makePackHome(t, "packdeck-two-picks-src-", "team-pack", files, skills, [{
    name: "Work",
    on: false,
    members: [
      { packId: "team-pack", kind: "command", memberId: "library:team-pack:plugins/web:commands/deploy.md", memberName: "deploy" },
      { packId: "team-pack", kind: "agent", memberId: "library:team-pack:agent:tester.md", memberName: "tester" },
    ],
  }]);
  const dst = makePackHome(t, "packdeck-two-picks-dst-", "team-pack", files, skills);
  const says = (...closed: string[]) => {
    const preview = previewWith(src, dst, "this", closed);
    const [{ missingPartRefs: missing, unreadPartRefs: unread, uncheckedPartRefs: unchecked }] = preview.profiles;
    return { missing, unread, unchecked, picks: preview.unreadFiles.map(stripErrno).filter((line) => /^Any (?:commands|subagents)/.test(line)) };
  };

  assert.deepEqual(says("plugins/db/commands/deploy.md"), { missing: [], unread: [], unchecked: [], picks: [] }, "the other plugin's command of the same name is not the one picked");
  const both = {
    missing: [],
    unread: [DEPLOY_PICK, TESTER_PICK],
    unchecked: [],
    picks: [
      couldNotCompare("commands, hooks and tool servers declared in", "plugins/web/commands/deploy.md"),
      couldNotCompare("subagents, hooks and tool servers declared in", "plugins/web/agents/tester.md"),
    ],
  };
  assert.deepEqual(says("plugins/web/commands/deploy.md", "plugins/web/agents/tester.md"), both);
  // Denying a folder's listing on Windows still lets each file in it be opened, so nothing is unsearched there.
  if (process.platform !== "win32") {
    const relist = denyList(dst.at("plugins/db/agents"));
    try {
      assert.deepEqual(says("plugins/web/commands/deploy.md", "plugins/web/agents/tester.md"), both, "with plugins/db/agents closed to listing");
    } finally {
      relist();
    }
  }

  const unlink = ["plugins/db/commands", "plugins/db/agents"].map((folder) => linkFolder(dst, folder));
  assert.deepEqual(says(), { missing: [], unread: [], unchecked: [], picks: [] }, "the other plugin's linked folders take away nothing picked");
  fs.rmSync(dst.at("plugins/web/agents/tester.md"));
  assert.deepEqual(says(), { missing: [], unread: [TESTER_PICK], unchecked: [], picks: [couldNotCompare("subagents in", "plugins/db/agents", LINK)] }, "a subagent's id names no plugin, so any linked folder may hold it");
  unlink.forEach((undo) => undo());
  const relink = linkFolder(dst, "plugins/web/commands");
  assert.deepEqual(says(), { missing: [TESTER_PICK], unread: [DEPLOY_PICK], unchecked: [], picks: [couldNotCompare("commands in", "plugins/web/commands", LINK)] }, "the picked command's own folder is a link");
  relink();

  fs.rmSync(dst.at("plugins/web/commands/deploy.md"));
  assert.deepEqual(says("plugins/db/commands/deploy.md"), { missing: [DEPLOY_PICK, TESTER_PICK], unread: [], unchecked: [], picks: [] }, "parts that are gone stay missing");
  const relinkOther = linkFolder(dst, "plugins/db/commands");
  assert.deepEqual(says(), { missing: [DEPLOY_PICK, TESTER_PICK], unread: [], unchecked: [], picks: [] }, "the other plugin's linked folder cannot hold the command its id places elsewhere");
  relinkOther();
});
