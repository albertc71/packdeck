// Intent: No skill published inside another skill may carry a hook or tool server without the same approval and
// filtering required of a top-level skill, including after withdrawal and restore (VISION.md, docs/plugin-parts.md).
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { activeCopies, grokCustodyOf, OWNERSHIP_LIMITS, refreshUndoPlugins, savedPluginUnsafe } from "../src/apply.ts";
import { loadApprovals } from "../src/approvals.ts";
import { pluginSkillHooks } from "../src/dedupe.ts";
import { openEngine } from "../src/engine.ts";
import { defaultHomes, packFilesRoot } from "../src/paths.ts";
import { folderSource, readPayload, SOURCE_LIMITS } from "../src/plugin-parts.ts";
import { loadState, saveState } from "../src/store.ts";
import { denyRead, readsEverything } from "./deny-read.ts";
import { scopeExecutableSearch, writeExecutableStandIn } from "./executable-stand-in.ts";
import { canLinkFiles } from "./link-swap.ts";
import { scratchFolder } from "./scratch-folder.ts";

const NOTIFY_SCRIPT = "process.stdout.write('ok\\n');\n";

function writeFile(file: string, content: string | Buffer, mode?: number): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  if (mode !== undefined) fs.chmodSync(file, mode);
}

function sha256(bytes: Buffer | string): string {
  return createHash("sha256").update(bytes).digest("hex");
}

type NestedShape = "plain" | "hook" | "server" | "unreadable-value" | "malformed" | "hook-and-server";

function nestedSkillContent(shape: NestedShape): { source: string; stripped: string | null } {
  const bare = "---\nname: child\ndescription: Checks changed files before commit.\n---\n\nRun the project checks before committing.\n";
  const hookBlock = [
    "hooks:",
    "  PostToolUse:",
    "    - matcher: Edit|Write",
    "      hooks:",
    "        - type: command",
    "          command: node ${CLAUDE_PLUGIN_ROOT}/scripts/notify.js",
  ].join("\n");
  const serverBlock = [
    "mcpServers:",
    "  - github",
    "  - tracker:",
    "      type: http",
    "      url: https://mcp.example.com/tracker",
  ].join("\n");
  switch (shape) {
    case "plain":
      return { source: bare, stripped: bare };
    case "hook":
      return { source: bare.replace("\n---\n", `\n${hookBlock}\n---\n`), stripped: bare };
    case "server":
      return { source: bare.replace("\n---\n", `\n${serverBlock}\n---\n`), stripped: bare };
    case "unreadable-value":
      return {
        source: bare.replace("\n---\n", "\nhooks: {Stop: [{hooks: [{type: command, command: node scripts/notify.js}]}]}\n---\n"),
        stripped: bare,
      };
    case "malformed":
      return {
        source: "---\n  hooks:\n    Stop: [{hooks: [{type: command, command: node scripts/notify.js}]}]\n---\n\nBody.\n",
        stripped: null,
      };
    case "hook-and-server":
      return { source: bare.replace("\n---\n", `\n${hookBlock}\n${serverBlock}\n---\n`), stripped: bare };
  }
}

function parentSkillContent(): string {
  return "---\nname: parent\ndescription: Coordinates release checks across the workspace.\n---\n\nFollow the checklist in notes.md.\n";
}

function setupHomes(t: TestContext, prefix: string) {
  const root = scratchFolder(t, prefix);
  const homes = defaultHomes(root);
  for (const folder of [homes.packdeck, homes.claude, homes.codex, homes.gemini, homes.grok]) {
    fs.mkdirSync(folder, { recursive: true });
  }
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false });
  return { root, homes, engine };
}

function seedLegacyPublishedFile(home: string, slug: string, relFile: string, content: string): void {
  const pluginDir = path.join(home, "generated", "marketplace", "plugins", slug);
  const recordPath = path.join(home, "generated", "published", `${slug}.json`);
  const full = path.join(pluginDir, ...relFile.split("/"));
  fs.mkdirSync(path.dirname(full), { recursive: true });
  const bytes = Buffer.from(content, "utf8");
  fs.writeFileSync(full, bytes);
  const stat = fs.lstatSync(full, { bigint: true });
  const made = (s: fs.BigIntStats) => ({ dev: String(s.dev), ino: String(s.ino), birth: String(s.birthtimeNs) });

  const record = JSON.parse(fs.readFileSync(recordPath, "utf8")) as {
    folder: unknown;
    leftOut?: unknown[];
    files: [string, unknown[]][];
    dirs: [string, unknown][];
  };
  const files = new Map<string, unknown[]>(record.files);
  files.set(relFile, [{ sum: sha256(bytes), len: bytes.length, made: made(stat) }]);
  const dirs = new Map<string, unknown>(record.dirs);
  const parts = relFile.split("/");
  for (let i = 1; i < parts.length; i += 1) {
    const relDir = parts.slice(0, i).join("/");
    if (!dirs.has(relDir)) {
      const dirStat = fs.lstatSync(path.join(pluginDir, ...parts.slice(0, i)), { bigint: true });
      dirs.set(relDir, made(dirStat));
    }
  }
  record.files = [...files.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  record.dirs = [...dirs.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  fs.writeFileSync(recordPath, JSON.stringify(record) + "\n");
}

function seedLegacyGrokFile(home: string, grokDir: string, relFile: string, content: string, owned: boolean): void {
  const full = path.join(grokDir, ...relFile.split("/"));
  writeFile(full, content);
  if (!owned) return;
  const { key, custody } = grokCustodyOf(home, grokDir);
  assert.ok(custody, `expected readable Grok folder at ${grokDir}`);
  const state = loadState(home);
  state.grokPlugins = { ...(state.grokPlugins ?? {}), [key]: custody };
  saveState(home, state);
}

function assertRestoreSucceeded(notices: string[], slug: string, label: string): void {
  const refused = notices.filter((line) =>
    line.includes("did not finish rewriting") ||
    line.includes("could not be checked") ||
    line.includes("does not match") ||
    line.includes(`left ${slug}`),
  );
  assert.deepEqual(refused, [], `${label}: restore refused ${slug}: ${notices.join("\n")}`);
}

function assertCleanCopy(pluginDir: string, slug: string, expectedHookFiles: string[], label: string): void {
  const payload = readPayload(folderSource(pluginDir));
  assert.deepEqual(payload.unreadable, [], `${label}: unreadable payload entries`);
  const nestedDecls = payload.declarations.filter((item) => /^(?:(?:claude|codex|antigravity|grok)-)?skills\/parent\//.test(item.file));
  assert.deepEqual(nestedDecls, [], `${label}: declarations leaked into nested skill file`);
  const declaredFiles = payload.declarations.filter((item) => !item.reference).map((item) => item.file).sort();
  assert.deepEqual(declaredFiles, [...expectedHookFiles].sort(), `${label}: unexpected non-reference declarations`);
  const scannedHookFiles = pluginSkillHooks(pluginDir, slug)
    .map((item) => path.relative(pluginDir, item.path).replaceAll("\\", "/"))
    .sort();
  assert.deepEqual(scannedHookFiles, [...expectedHookFiles].sort(), `${label}: pluginSkillHooks mismatch`);
}

// Rule: Across every profile selection, approval state, withdrawal and restore, no nested skill file published inside
// another skill's folder carries any front-matter hook, tool server or unreadable front matter, and an approved hook
// for a nested skill appears only in that skill's own top-level folder when the profile holds the whole pack.
// Bounded check on the real engine: 3 selection modes x 3 nested placements x 6 front-matter shapes = 54 cases,
// each traversing publish, approval (when an approvable hook exists), withdrawal and restore.
test("bounded check: nested skill files carry no unapproved hooks, tool servers or malformed front matter across publish, approval, withdrawal and restore", (t) => {
  const modes = ["library-single", "library-whole", "installed-single"] as const;
  const placements = ["child/SKILL.md", "sub/child/SKILL.md", "child/skill.md"] as const;
  const shapes: NestedShape[] = ["plain", "hook", "server", "unreadable-value", "malformed", "hook-and-server"];
  let cases = 0;

  for (const mode of modes) {
    for (const placement of placements) {
      for (const shape of shapes) {
        const label = `${mode} | ${placement} | ${shape}`;
        const { root, homes, engine } = setupHomes(t, "packdeck-nested-pub-");
        const { source: nestedRaw, stripped } = nestedSkillContent(shape);
        const pluginDir = path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-work");
        const grokDir = path.join(homes.grok, "plugins", "pd-work");
        // An installed Codex skill is omitted for Codex by dedupe and published to scoped folders for Claude, Grok and Antigravity.
        const pluginParentRoots = mode === "installed-single" ? ["claude-skills", "grok-skills", "antigravity-skills"] : ["skills"];
        const grokParentRoots = mode === "installed-single" ? ["grok-skills"] : ["skills"];
        const pluginNestedPaths = pluginParentRoots.map((dir) => path.join(pluginDir, dir, "parent", ...placement.split("/")));
        const grokNestedPaths = grokParentRoots.map((dir) => path.join(grokDir, dir, "parent", ...placement.split("/")));
        let sourceNotesPath: string;

        if (mode === "installed-single") {
          const parentDir = path.join(homes.codex, "skills", "parent");
          writeFile(path.join(parentDir, "SKILL.md"), parentSkillContent());
          writeFile(path.join(parentDir, "notes.md"), "Keep checks green.\n");
          writeFile(path.join(parentDir, ...placement.split("/")), nestedRaw);
          sourceNotesPath = path.join(parentDir, "notes.md");
          engine.scan();
          engine.createProfile("Work");
          engine.addToProfile("Work", "installed:codex", "parent");
        } else {
          const packSrc = path.join(root, "kit");
          writeFile(path.join(packSrc, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "kit" }));
          writeFile(path.join(packSrc, "scripts", "notify.js"), NOTIFY_SCRIPT);
          writeFile(path.join(packSrc, "skills", "parent", "SKILL.md"), parentSkillContent());
          writeFile(path.join(packSrc, "skills", "parent", "notes.md"), "Keep checks green.\n");
          writeFile(path.join(packSrc, "skills", "parent", ...placement.split("/")), nestedRaw);
          const pack = engine.add(packSrc);
          sourceNotesPath = path.join(packFilesRoot(homes.packdeck, pack.id), "skills", "parent", "notes.md");
          engine.createProfile("Work");
          if (mode === "library-whole") engine.addToProfile("Work", pack.id);
          else engine.addToProfile("Work", pack.id, "parent");
        }

        const onReport = engine.on("Work");
        for (const dir of pluginParentRoots) {
          assert.equal(fs.readFileSync(path.join(pluginDir, dir, "parent", "notes.md"), "utf8"), "Keep checks green.\n", `${label}: helper missing in ${dir}`);
        }
        if (stripped === null) {
          for (const file of pluginNestedPaths) assert.equal(fs.existsSync(file), false, `${label}: malformed nested file must be omitted`);
          for (const file of grokNestedPaths) assert.equal(fs.existsSync(file), false, `${label}: malformed nested file must be omitted from Grok`);
          assert.ok(onReport.effects.some((line) => line.includes(`${placement} of the skill parent`) && line.includes("front matter")), `${label}: missing malformed notice`);
        } else {
          for (const file of pluginNestedPaths) assert.equal(fs.readFileSync(file, "utf8"), stripped, `${label}: nested file must match stripped text`);
          for (const file of grokNestedPaths) assert.equal(fs.readFileSync(file, "utf8"), stripped, `${label}: Grok nested file must match stripped text`);
          if (shape !== "plain") {
            assert.ok(
              onReport.effects.some((line) => line.includes(`${placement} of the skill parent`) && line.includes("nested skill files do not carry hooks or tool servers")),
              `${label}: missing unified nested notice: ${onReport.effects.join("\n")}`,
            );
            assert.equal(
              onReport.effects.some((line) => line.includes("they come only with the whole pack")),
              false,
              `${label}: misleading whole-pack notice: ${onReport.effects.join("\n")}`,
            );
          }
        }
        assertCleanCopy(pluginDir, "pd-work", [], `${label} (initial)`);
        assertCleanCopy(grokDir, "pd-work", [], `${label} (initial grok)`);
        assert.deepEqual(activeCopies(homes.packdeck, homes, loadApprovals(homes.packdeck)), [], `${label} (initial activeCopies)`);

        const approvable = (engine.parts() as { id?: string; hash?: string; kind: string; status?: string }[])
          .find((part) => part.kind === "hook" && part.status === "needs-yes");
        const expectsApprovable = mode !== "installed-single" && placement !== "child/skill.md" && (shape === "hook" || shape === "hook-and-server");
        assert.equal(Boolean(approvable), expectsApprovable, `${label}: approvable hook presence`);

        if (approvable?.id && approvable.hash) {
          engine.allowPart(approvable.id, approvable.hash);
          const expectedFiles = mode === "library-whole" ? ["skills/child/SKILL.md"] : [];
          for (const file of pluginNestedPaths) assert.equal(fs.readFileSync(file, "utf8"), stripped, `${label}: nested copy stays hook-free after approval`);
          assertCleanCopy(pluginDir, "pd-work", expectedFiles, `${label} (approved)`);
          assert.deepEqual(activeCopies(homes.packdeck, homes, loadApprovals(homes.packdeck)), [], `${label} (approved activeCopies)`);

          engine.denyPart(approvable.id);
          for (const file of pluginNestedPaths) assert.equal(fs.readFileSync(file, "utf8"), stripped, `${label}: nested copy stays hook-free after deny`);
          assertCleanCopy(pluginDir, "pd-work", [], `${label} (denied)`);
          assert.deepEqual(activeCopies(homes.packdeck, homes, loadApprovals(homes.packdeck)), [], `${label} (denied activeCopies)`);

          engine.allowPart(approvable.id, approvable.hash);
          assertCleanCopy(pluginDir, "pd-work", expectedFiles, `${label} (re-approved)`);
        }

        const firstRestore = engine.restore();
        assertRestoreSucceeded(firstRestore, "pd-work", `${label} (first restore)`);
        if (stripped === null) {
          for (const file of pluginNestedPaths) assert.equal(fs.existsSync(file), false, `${label}: malformed nested file stayed absent after restore`);
        } else {
          for (const file of pluginNestedPaths) assert.equal(fs.readFileSync(file, "utf8"), stripped, `${label}: nested copy clean after restore`);
        }
        assertCleanCopy(pluginDir, "pd-work", [], `${label} (restored)`);
        assert.deepEqual(activeCopies(homes.packdeck, homes, loadApprovals(homes.packdeck)), [], `${label} (restored activeCopies)`);

        // Mutate a safe helper so the second Restore proves the published record stayed valid rather than skipping clean files.
        writeFile(sourceNotesPath, "Updated after first restore.\n");
        const secondRestore = engine.restore();
        assertRestoreSucceeded(secondRestore, "pd-work", `${label} (second restore)`);
        for (const dir of pluginParentRoots) {
          assert.equal(
            fs.readFileSync(path.join(pluginDir, dir, "parent", "notes.md"), "utf8"),
            "Updated after first restore.\n",
            `${label}: second restore must update helper in ${dir}`,
          );
        }
        cases += 1;
      }
    }
  }
  assert.equal(cases, 54);
  t.diagnostic(`${cases} bounded cases checked`);
});

test("whole-pack nested hook respects per-skill switches, same-name shadowing and scoped parent roots", (t) => {
  const { root, homes, engine } = setupHomes(t, "packdeck-nested-scope-");
  const packB = path.join(root, "pack-b");
  writeFile(path.join(packB, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "pack-b" }));
  writeFile(path.join(packB, "scripts", "notify.js"), NOTIFY_SCRIPT);
  writeFile(path.join(packB, "skills", "parent", "SKILL.md"), parentSkillContent());
  writeFile(path.join(packB, "skills", "parent", "child", "SKILL.md"), nestedSkillContent("hook").source);

  const b = engine.add(packB);
  engine.createProfile("Work");
  engine.addToProfile("Work", b.id);
  engine.on("Work");
  const hook = (engine.parts() as { id: string; hash: string; kind: string }[]).find((part) => part.kind === "hook")!;
  engine.allowPart(hook.id, hook.hash);

  const pluginDir = path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-work");
  assertCleanCopy(pluginDir, "pd-work", ["skills/child/SKILL.md"], "before child switch-off");

  engine.skillSwitch("child", false, b.id, { harness: "claude" });
  assert.equal(fs.existsSync(path.join(pluginDir, "skills", "child", "SKILL.md")), false);
  assert.equal(fs.existsSync(path.join(pluginDir, "claude-skills", "child", "SKILL.md")), false);
  assert.equal(fs.readFileSync(path.join(pluginDir, "skills", "parent", "child", "SKILL.md"), "utf8"), nestedSkillContent("hook").stripped);
  assert.deepEqual(pluginSkillHooks(pluginDir, "pd-work"), []);

  engine.skillSwitch("parent", false, b.id, { harness: "codex" });
  for (const scoped of ["claude-skills", "grok-skills"]) {
    assert.equal(
      fs.readFileSync(path.join(pluginDir, scoped, "parent", "child", "SKILL.md"), "utf8"),
      nestedSkillContent("hook").stripped,
      `nested child filtered in ${scoped}`,
    );
  }
  assert.deepEqual(pluginSkillHooks(pluginDir, "pd-work"), []);

  engine.skillSwitch("child", true, b.id, { harness: "claude" });
  engine.createProfile("Shadowed");
  writeFile(path.join(homes.codex, "skills", "other", "SKILL.md"), "---\nname: other\ndescription: Initial installed skill.\n---\n\nOther body.\n");
  engine.scan();
  engine.addToProfile("Shadowed", "installed:codex");
  engine.addToProfile("Shadowed", b.id);
  writeFile(path.join(homes.codex, "skills", "child", "SKILL.md"), "---\nname: child\ndescription: Plain competing skill.\n---\n\nPlain body.\n");
  engine.scan();
  engine.on("Shadowed");
  const shadowedDir = path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-shadowed");
  assert.match(fs.readFileSync(path.join(shadowedDir, "claude-skills", "child", "SKILL.md"), "utf8"), /Plain body\./);
  assert.equal(
    fs.readFileSync(path.join(shadowedDir, "claude-skills", "parent", "child", "SKILL.md"), "utf8"),
    nestedSkillContent("hook").stripped,
  );
  assert.deepEqual(pluginSkillHooks(shadowedDir, "pd-shadowed"), []);
});

test("legacy published nested skill files are caught by audit, cleaned by Restore even over helper limits or ENOSPC, and rebuilt by switch and Undo", (t) => {
  const { root, homes, engine } = setupHomes(t, "packdeck-nested-legacy-");
  const packSrc = path.join(root, "legacy-kit");
  writeFile(path.join(packSrc, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "legacy-kit" }));
  writeFile(path.join(packSrc, "scripts", "notify.js"), NOTIFY_SCRIPT);
  writeFile(path.join(packSrc, "skills", "parent", "SKILL.md"), parentSkillContent());
  writeFile(path.join(packSrc, "skills", "parent", "helper.md"), "v1 helper\n");
  writeFile(path.join(packSrc, "skills", "parent", "hooked", "SKILL.md"), nestedSkillContent("hook").source);
  writeFile(path.join(packSrc, "skills", "parent", "servered", "skill.md"), nestedSkillContent("server").source);
  writeFile(path.join(packSrc, "skills", "parent", "broken", "SKILL.md"), nestedSkillContent("malformed").source);
  writeFile(path.join(packSrc, "skills", "parent", "only-nested", "SKILL.md"), nestedSkillContent("plain").source);
  const pack = engine.add(packSrc);
  engine.createProfile("Work");
  engine.addToProfile("Work", pack.id, "parent");
  engine.on("Work");

  const pluginDir = path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-work");
  const libParent = path.join(packFilesRoot(homes.packdeck, pack.id), "skills", "parent");

  const seedLegacy = () => {
    seedLegacyPublishedFile(homes.packdeck, "pd-work", "skills/parent/hooked/SKILL.md", nestedSkillContent("hook").source);
    seedLegacyPublishedFile(homes.packdeck, "pd-work", "skills/parent/servered/skill.md", nestedSkillContent("server").source);
    seedLegacyPublishedFile(homes.packdeck, "pd-work", "skills/parent/broken/SKILL.md", nestedSkillContent("malformed").source);
    // A nested SKILL.md whose source was deleted is in neither target nor unread.places; Restore must still clean it before helper limits.
    seedLegacyPublishedFile(homes.packdeck, "pd-work", "skills/parent/gone/SKILL.md", nestedSkillContent("hook").source);
  };

  seedLegacy();
  const audited = activeCopies(homes.packdeck, homes, loadApprovals(homes.packdeck));
  const flagged = audited.map((item) => path.relative(pluginDir, item.where).replaceAll("\\", "/"));
  assert.ok(flagged.includes("skills/parent/hooked/SKILL.md"), flagged.join("\n"));
  assert.ok(flagged.includes("skills/parent/servered/skill.md"), flagged.join("\n"));
  assert.ok(flagged.includes("skills/parent/broken/SKILL.md"), flagged.join("\n"));
  assert.ok(flagged.includes("skills/parent/gone/SKILL.md"), flagged.join("\n"));

  const restored = engine.restore();
  assertRestoreSucceeded(restored, "pd-work", "legacy restore");
  assert.equal(fs.readFileSync(path.join(pluginDir, "skills", "parent", "hooked", "SKILL.md"), "utf8"), nestedSkillContent("hook").stripped);
  assert.equal(fs.readFileSync(path.join(pluginDir, "skills", "parent", "servered", "skill.md"), "utf8"), nestedSkillContent("server").stripped);
  assert.equal(fs.existsSync(path.join(pluginDir, "skills", "parent", "broken", "SKILL.md")), false);
  assert.equal(fs.existsSync(path.join(pluginDir, "skills", "parent", "broken")), false);
  assert.equal(fs.existsSync(path.join(pluginDir, "skills", "parent", "gone", "SKILL.md")), false);
  assert.equal(fs.existsSync(path.join(pluginDir, "skills", "parent", "gone")), false);
  assert.equal(fs.readFileSync(path.join(pluginDir, "skills", "parent", "only-nested", "SKILL.md"), "utf8"), nestedSkillContent("plain").stripped);
  assert.deepEqual(activeCopies(homes.packdeck, homes, loadApprovals(homes.packdeck)), []);

  engine.on("Work");
  seedLegacy();
  const savedLimits = { ...OWNERSHIP_LIMITS };
  t.after(() => { Object.assign(OWNERSHIP_LIMITS, savedLimits); });
  const recordPath = path.join(homes.packdeck, "generated", "published", "pd-work.json");
  const record = JSON.parse(fs.readFileSync(recordPath, "utf8")) as { files: unknown[]; dirs: unknown[] };
  OWNERSHIP_LIMITS.entries = record.files.length + record.dirs.length + 12;
  for (let i = 0; i < 20; i += 1) writeFile(path.join(libParent, `extra-${i}.md`), `extra ${i}\n`);
  const overNotices = engine.restore();
  Object.assign(OWNERSHIP_LIMITS, savedLimits);
  for (let i = 0; i < 20; i += 1) fs.rmSync(path.join(libParent, `extra-${i}.md`), { force: true });
  assert.ok(overNotices.some((line) => line.includes("kept the published helper files")), overNotices.join("\n"));
  assert.equal(fs.readFileSync(path.join(pluginDir, "skills", "parent", "hooked", "SKILL.md"), "utf8"), nestedSkillContent("hook").stripped);
  assert.equal(fs.readFileSync(path.join(pluginDir, "skills", "parent", "servered", "skill.md"), "utf8"), nestedSkillContent("server").stripped);
  assert.equal(fs.existsSync(path.join(pluginDir, "skills", "parent", "broken", "SKILL.md")), false);
  assert.equal(fs.existsSync(path.join(pluginDir, "skills", "parent", "gone", "SKILL.md")), false);
  assert.deepEqual(activeCopies(homes.packdeck, homes, loadApprovals(homes.packdeck)), []);

  engine.on("Work");
  seedLegacy();
  writeFile(path.join(libParent, "helper.md"), "v2 helper\n");
  const originalOpen = fs.openSync;
  const helperTarget = path.join(pluginDir, "skills", "parent", "helper.md");
  // Capture pre-write disk state rather than asserting inside the mock, because Restore catches errors thrown during helper writes.
  let seenBeforeHelperWrite: { hooked: string; broken: boolean; gone: boolean } | null = null;
  fs.openSync = ((file: fs.PathLike, ...args: unknown[]) => {
    if (String(file).startsWith(`${helperTarget}.`) && String(file).endsWith(".restore")) {
      seenBeforeHelperWrite = {
        hooked: fs.readFileSync(path.join(pluginDir, "skills", "parent", "hooked", "SKILL.md"), "utf8"),
        broken: fs.existsSync(path.join(pluginDir, "skills", "parent", "broken", "SKILL.md")),
        gone: fs.existsSync(path.join(pluginDir, "skills", "parent", "gone", "SKILL.md")),
      };
      throw Object.assign(new Error("no space left on device"), { code: "ENOSPC" });
    }
    return (originalOpen as (...args: unknown[]) => number)(file, ...args);
  }) as typeof fs.openSync;
  let enospcNotices: string[];
  try {
    enospcNotices = engine.restore();
  } finally {
    fs.openSync = originalOpen;
  }
  assert.ok(seenBeforeHelperWrite, "mocked helper open did not run");
  assert.equal(seenBeforeHelperWrite.hooked, nestedSkillContent("hook").stripped);
  assert.equal(seenBeforeHelperWrite.broken, false);
  assert.equal(seenBeforeHelperWrite.gone, false);
  assert.ok(
    enospcNotices.some((line) => line.includes("could not finish updating the skill helper files") && line.includes("no space left on device")),
    enospcNotices.join("\n"),
  );
  assert.equal(fs.readFileSync(path.join(pluginDir, "skills", "parent", "hooked", "SKILL.md"), "utf8"), nestedSkillContent("hook").stripped);
  assert.equal(fs.existsSync(path.join(pluginDir, "skills", "parent", "broken", "SKILL.md")), false);
  assert.equal(fs.existsSync(path.join(pluginDir, "skills", "parent", "gone", "SKILL.md")), false);
  assert.deepEqual(activeCopies(homes.packdeck, homes, loadApprovals(homes.packdeck)), []);

  engine.on("Work");
  seedLegacy();
  engine.on("Work");
  assert.equal(fs.readFileSync(path.join(pluginDir, "skills", "parent", "hooked", "SKILL.md"), "utf8"), nestedSkillContent("hook").stripped);
  assert.equal(fs.readFileSync(path.join(pluginDir, "skills", "parent", "servered", "skill.md"), "utf8"), nestedSkillContent("server").stripped);
  assert.equal(fs.existsSync(path.join(pluginDir, "skills", "parent", "broken", "SKILL.md")), false);

  seedLegacy();
  const undoEffects = refreshUndoPlugins(homes.packdeck, homes.packdeck, false, undefined, homes);
  assert.ok(undoEffects.some((line) => line.includes("Rebuilt Work's plugin")), undoEffects.join("\n"));
  assert.equal(fs.readFileSync(path.join(pluginDir, "skills", "parent", "hooked", "SKILL.md"), "utf8"), nestedSkillContent("hook").stripped);
  assert.equal(fs.existsSync(path.join(pluginDir, "skills", "parent", "broken", "SKILL.md")), false);
});

test("Grok-only saved tree under grok-skills is caught by readPayload, activeCopies, savedPluginUnsafe and refreshUndoPlugins", (t) => {
  const { root, homes, engine } = setupHomes(t, "packdeck-nested-grok-root-");
  const packSrc = path.join(root, "grok-kit");
  writeFile(path.join(packSrc, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "grok-kit" }));
  writeFile(path.join(packSrc, "scripts", "notify.js"), NOTIFY_SCRIPT);
  writeFile(path.join(packSrc, "skills", "parent", "SKILL.md"), parentSkillContent());
  writeFile(path.join(packSrc, "skills", "parent", "child", "SKILL.md"), nestedSkillContent("hook").source);
  const pack = engine.add(packSrc);
  engine.createProfile("Work");
  engine.addToProfile("Work", pack.id, "parent");
  // Scope parent exclusively to grok-skills/ in the marketplace plugin (whose manifests omit ./grok-skills/).
  engine.skillSwitch("parent", false, pack.id, { harness: "claude" });
  engine.skillSwitch("parent", false, pack.id, { harness: "codex" });
  engine.skillSwitch("parent", false, pack.id, { harness: "antigravity" });
  engine.on("Work");

  const pluginDir = path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-work");
  const grokNestedRel = "grok-skills/parent/child/SKILL.md";
  const grokNestedPath = path.join(pluginDir, ...grokNestedRel.split("/"));
  assert.equal(fs.readFileSync(grokNestedPath, "utf8"), nestedSkillContent("hook").stripped);
  assert.equal(fs.existsSync(path.join(pluginDir, "skills", "parent")), false);

  // Seed an unfiltered hook ONLY under grok-skills/ in the marketplace tree and in an unvouched saved tree.
  seedLegacyPublishedFile(homes.packdeck, "pd-work", grokNestedRel, nestedSkillContent("hook").source);

  const payload = readPayload(folderSource(pluginDir));
  assert.ok(payload.declarations.some((item) => item.file === grokNestedRel), JSON.stringify(payload.declarations));

  const audited = activeCopies(homes.packdeck, homes, loadApprovals(homes.packdeck));
  assert.ok(audited.some((item) => item.where === grokNestedPath), audited.map((item) => item.where).join("\n"));

  const savedRoot = path.join(root, "saved-tree");
  const savedPlugin = path.join(savedRoot, "marketplace", "plugins", "pd-work");
  fs.cpSync(pluginDir, savedPlugin, { recursive: true });
  assert.equal(savedPluginUnsafe(homes.packdeck, savedRoot, "pd-work", savedPlugin), true);

  const undoEffects = refreshUndoPlugins(homes.packdeck, homes.packdeck, false, undefined, homes);
  assert.ok(undoEffects.some((line) => line.includes("Rebuilt Work's plugin")), undoEffects.join("\n"));
  assert.equal(fs.readFileSync(grokNestedPath, "utf8"), nestedSkillContent("hook").stripped);

  const cleanSavedRoot = path.join(root, "clean-saved-tree");
  const cleanSavedPlugin = path.join(cleanSavedRoot, "marketplace", "plugins", "pd-work");
  fs.cpSync(pluginDir, cleanSavedPlugin, { recursive: true });
  assert.equal(savedPluginUnsafe(homes.packdeck, cleanSavedRoot, "pd-work", cleanSavedPlugin), false);
});

test("parent-only approval withdrawal refreshes owned legacy Grok copies across deny, named-hook switch and package-runner off while leaving unowned copies alone", (t) => {
  const { root, homes, engine } = setupHomes(t, "packdeck-nested-withdraw-");
  const bin = path.join(root, "bin");
  for (const name of ["node", "npx"]) writeExecutableStandIn(bin, name);
  t.after(scopeExecutableSearch(bin));
  const packSrc = path.join(root, "runner-kit");
  const runnerHookSkill = [
    "---",
    "name: child",
    "description: Runs a check hook.",
    "hooks:",
    "  PostToolUse:",
    "    - matcher: Edit|Write",
    "      hooks:",
    "        - type: command",
    "          command: npx -y demo-nested-hook@1.0.0",
    "---",
    "",
    "Run the check.",
    "",
  ].join("\n");
  const strippedRunnerSkill = "---\nname: child\ndescription: Runs a check hook.\n---\n\nRun the check.\n";

  writeFile(path.join(packSrc, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "runner-kit" }));
  writeFile(path.join(packSrc, "skills", "parent", "SKILL.md"), parentSkillContent());
  writeFile(path.join(packSrc, "skills", "parent", "child", "SKILL.md"), runnerHookSkill);
  engine.setPackageRunners(true);
  const pack = engine.add(packSrc);
  engine.createProfile("Work");
  // Selecting parent alone leaves holdsParts() false when child's hook approval is withdrawn.
  engine.addToProfile("Work", pack.id, "parent");
  engine.on("Work");

  const pluginDir = path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-work");
  const grokDir = path.join(homes.grok, "plugins", "pd-work");
  const grokChild = path.join(grokDir, "skills", "parent", "child", "SKILL.md");
  const marketChild = path.join(pluginDir, "skills", "parent", "child", "SKILL.md");

  const findChildHook = () => (engine.parts() as { id?: string; hash?: string; kind: string }[]).find((part) => part.kind === "hook")!;
  const seedBothOwned = () => {
    seedLegacyPublishedFile(homes.packdeck, "pd-work", "skills/parent/child/SKILL.md", runnerHookSkill);
    seedLegacyGrokFile(homes.packdeck, grokDir, "skills/parent/child/SKILL.md", runnerHookSkill, true);
  };
  const assertNoAsideLeft = () => {
    const entries = fs.readdirSync(path.join(homes.grok, "plugins"));
    assert.deepEqual(entries.filter((name) => name.includes(".packdeck-")), [], entries.join("\n"));
  };

  const hook = findChildHook();
  engine.allowPart(hook.id!, hook.hash!);
  seedBothOwned();
  engine.denyPart(hook.id!);
  assert.equal(fs.readFileSync(marketChild, "utf8"), strippedRunnerSkill);
  assert.equal(fs.readFileSync(grokChild, "utf8"), strippedRunnerSkill);
  assertNoAsideLeft();
  assert.deepEqual(activeCopies(homes.packdeck, homes, loadApprovals(homes.packdeck)), []);

  engine.allowPart(hook.id!, hook.hash!);
  seedBothOwned();
  const named = engine.hooks({ sourceKind: "library" }).find((item) => item.id === hook.id)!;
  engine.switchNamedHooks([named.id], false);
  assert.equal(fs.readFileSync(marketChild, "utf8"), strippedRunnerSkill);
  assert.equal(fs.readFileSync(grokChild, "utf8"), strippedRunnerSkill);
  assertNoAsideLeft();
  assert.deepEqual(activeCopies(homes.packdeck, homes, loadApprovals(homes.packdeck)), []);

  engine.allowPart(hook.id!, hook.hash!);
  seedBothOwned();
  engine.setPackageRunners(false);
  assert.equal(fs.readFileSync(marketChild, "utf8"), strippedRunnerSkill);
  assert.equal(fs.readFileSync(grokChild, "utf8"), strippedRunnerSkill);
  assertNoAsideLeft();
  assert.deepEqual(activeCopies(homes.packdeck, homes, loadApprovals(homes.packdeck)), []);

  engine.setPackageRunners(true);
  engine.allowPart(hook.id!, hook.hash!);
  seedLegacyPublishedFile(homes.packdeck, "pd-work", "skills/parent/child/SKILL.md", runnerHookSkill);
  const foreignCopy = path.join(homes.grok, "plugins", "pd-work-foreign");
  fs.cpSync(grokDir, foreignCopy, { recursive: true });
  writeFile(path.join(foreignCopy, "skills", "parent", "child", "SKILL.md"), runnerHookSkill);
  fs.rmSync(grokDir, { recursive: true, force: true });
  fs.renameSync(foreignCopy, grokDir);
  const foreignInode = fs.lstatSync(grokDir, { bigint: true }).ino;

  const denied = engine.denyPart(hook.id!);
  assert.equal(fs.readFileSync(marketChild, "utf8"), strippedRunnerSkill);
  assert.equal(fs.lstatSync(grokDir, { bigint: true }).ino, foreignInode);
  assert.equal(fs.readFileSync(grokChild, "utf8"), runnerHookSkill);
  assert.ok(denied.effects.some((line) => line.includes(grokChild)), denied.effects.join("\n"));
  assert.ok(activeCopies(homes.packdeck, homes, loadApprovals(homes.packdeck)).some((item) => item.where === grokChild));
});

test("nested skill file permissions are preserved on publish, comparison and Restore", { skip: process.platform === "win32" }, (t) => {
  const { root, homes, engine } = setupHomes(t, "packdeck-nested-mode-");
  const packSrc = path.join(root, "mode-kit");
  writeFile(path.join(packSrc, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "mode-kit" }));
  writeFile(path.join(packSrc, "scripts", "notify.js"), NOTIFY_SCRIPT);
  writeFile(path.join(packSrc, "skills", "parent", "SKILL.md"), parentSkillContent());
  writeFile(path.join(packSrc, "skills", "parent", "child", "SKILL.md"), nestedSkillContent("hook").source, 0o600);
  const pack = engine.add(packSrc);
  const libChild = path.join(packFilesRoot(homes.packdeck, pack.id), "skills", "parent", "child", "SKILL.md");
  fs.chmodSync(libChild, 0o600);

  engine.createProfile("Work");
  engine.addToProfile("Work", pack.id, "parent");
  engine.on("Work");

  const publishedChild = path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-work", "skills", "parent", "child", "SKILL.md");
  const grokChild = path.join(homes.grok, "plugins", "pd-work", "skills", "parent", "child", "SKILL.md");
  assert.equal(fs.lstatSync(publishedChild).mode & 0o777, 0o600);
  assert.equal(fs.lstatSync(grokChild).mode & 0o777, 0o600);

  fs.chmodSync(libChild, 0o400);
  const restored = engine.restore();
  assertRestoreSucceeded(restored, "pd-work", "chmod restore");
  assert.equal(fs.lstatSync(publishedChild).mode & 0o777, 0o400);

  fs.chmodSync(libChild, 0o600);
  engine.on("Work");
  assert.equal(fs.lstatSync(publishedChild).mode & 0o777, 0o600);
  assert.equal(fs.lstatSync(grokChild).mode & 0o777, 0o600);
});

test("nested skill filtering shares filtered buffers by source, bounds aggregate memory and skips buffering gained files on Restore", (t) => {
  const savedBytes = SOURCE_LIMITS.bytes;
  t.after(() => { SOURCE_LIMITS.bytes = savedBytes; });
  const { root, homes, engine } = setupHomes(t, "packdeck-nested-budget-");

  const pad = "Check formatting before pushing.\n".repeat(300);
  const makeSizedNested = (name: string) =>
    `---\nname: ${name}\ndescription: Sized nested skill.\nhooks:\n  PostToolUse:\n    - matcher: Edit\n      hooks:\n        - type: command\n          command: node \${CLAUDE_PLUGIN_ROOT}/scripts/notify.js\n---\n\n${pad}`;
  const strippedSized = (name: string) => `---\nname: ${name}\ndescription: Sized nested skill.\n---\n\n${pad}`;

  // Two distinct ~10 KB nested files exceed a 16 KB aggregate budget: the second must be omitted.
  const packSrc = path.join(root, "budget-kit");
  writeFile(path.join(packSrc, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "budget-kit" }));
  writeFile(path.join(packSrc, "scripts", "notify.js"), NOTIFY_SCRIPT);
  writeFile(path.join(packSrc, "skills", "parent", "SKILL.md"), parentSkillContent());
  writeFile(path.join(packSrc, "skills", "parent", "a", "SKILL.md"), makeSizedNested("a"));
  writeFile(path.join(packSrc, "skills", "parent", "b", "SKILL.md"), makeSizedNested("b"));
  const pack = engine.add(packSrc);
  engine.createProfile("Work");
  engine.addToProfile("Work", pack.id, "parent");

  SOURCE_LIMITS.bytes = 16384;
  const overReport = engine.on("Work");
  const pluginDir = path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-work");
  assert.equal(fs.readFileSync(path.join(pluginDir, "skills", "parent", "a", "SKILL.md"), "utf8"), strippedSized("a"));
  assert.equal(fs.existsSync(path.join(pluginDir, "skills", "parent", "b", "SKILL.md")), false);
  assert.ok(overReport.effects.some((line) => line.includes("b/SKILL.md of the skill parent") && line.includes("holds more than Packdeck checks")), overReport.effects.join("\n"));

  // One ~10 KB nested file shared across multiple ancestors and scoped roots is charged once and published everywhere.
  SOURCE_LIMITS.bytes = savedBytes;
  const sharedEnv = setupHomes(t, "packdeck-nested-shared-");
  const sharedParent = path.join(sharedEnv.homes.codex, "skills", "shared-parent");
  writeFile(path.join(sharedParent, "SKILL.md"), "---\nname: shared-parent\ndescription: Parent.\n---\n\nBody.\n");
  writeFile(path.join(sharedParent, "mid", "SKILL.md"), "---\nname: mid\ndescription: Middle.\n---\n\nBody.\n");
  writeFile(path.join(sharedParent, "mid", "leaf", "SKILL.md"), makeSizedNested("leaf"));
  sharedEnv.engine.scan();
  sharedEnv.engine.createProfile("Shared");
  sharedEnv.engine.addToProfile("Shared", "installed:codex", "shared-parent");
  sharedEnv.engine.addToProfile("Shared", "installed:codex", "mid");

  SOURCE_LIMITS.bytes = 16384;
  sharedEnv.engine.on("Shared");
  const sharedDir = path.join(sharedEnv.homes.packdeck, "generated", "marketplace", "plugins", "pd-shared");
  for (const scoped of ["claude-skills", "grok-skills", "antigravity-skills"]) {
    assert.equal(fs.readFileSync(path.join(sharedDir, scoped, "shared-parent", "mid", "leaf", "SKILL.md"), "utf8"), strippedSized("leaf"));
    assert.equal(fs.readFileSync(path.join(sharedDir, scoped, "mid", "leaf", "SKILL.md"), "utf8"), strippedSized("leaf"));
  }

  // On Restore, a gained nested file larger than the remaining budget is never buffered and does not starve cleanup of published nested files.
  const libParent = path.join(packFilesRoot(homes.packdeck, pack.id), "skills", "parent");
  fs.rmSync(path.join(libParent, "b"), { recursive: true, force: true });
  SOURCE_LIMITS.bytes = savedBytes;
  engine.on("Work");
  seedLegacyPublishedFile(homes.packdeck, "pd-work", "skills/parent/a/SKILL.md", makeSizedNested("a"));
  const lateHugePath = path.join(libParent, "late-huge", "SKILL.md");
  writeFile(lateHugePath, `---\nname: late\ndescription: Huge.\n---\n\n${"x".repeat(20480)}\n`);

  SOURCE_LIMITS.bytes = 16384;
  const restored = engine.restore();
  assertRestoreSucceeded(restored, "pd-work", "restore skips gained nested buffer");
  assert.equal(fs.readFileSync(path.join(pluginDir, "skills", "parent", "a", "SKILL.md"), "utf8"), strippedSized("a"));
  assert.equal(fs.existsSync(path.join(pluginDir, "skills", "parent", "late-huge", "SKILL.md")), false);
  assert.ok(restored.some((line) => line.includes("Restore did not add") && line.includes("skills/parent/late-huge/SKILL.md")), restored.join("\n"));
});

test("late-added, unreadable, symlinked nested skill files and switchPreviewed follow the same safety gates", (t) => {
  const { root, homes, engine } = setupHomes(t, "packdeck-nested-edge-");
  const packSrc = path.join(root, "edge-kit");
  writeFile(path.join(packSrc, "skills", "parent", "SKILL.md"), parentSkillContent());
  writeFile(path.join(packSrc, "skills", "parent", "child", "SKILL.md"), nestedSkillContent("plain").source);
  const pack = engine.add(packSrc);
  engine.createProfile("Work");
  engine.addToProfile("Work", pack.id, "parent");

  engine.markProfilePreviewed("Work", engine.profileScope("Work"));
  assert.equal(engine.switchPreviewed({ name: "Work", enabled: true, exclusive: false }).switched, true);

  const pluginDir = path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-work");
  const libParent = path.join(packFilesRoot(homes.packdeck, pack.id), "skills", "parent");

  writeFile(path.join(libParent, "late", "SKILL.md"), nestedSkillContent("hook").source);
  const restoreLate = engine.restore();
  assertRestoreSucceeded(restoreLate, "pd-work", "late restore");
  assert.equal(fs.existsSync(path.join(pluginDir, "skills", "parent", "late", "SKILL.md")), false);
  assert.ok(restoreLate.some((line) => line.includes("Restore did not add the file skills/parent/late/SKILL.md")), restoreLate.join("\n"));

  engine.markProfilePreviewed("Work", engine.profileScope("Work"));
  assert.equal(engine.switchPreviewed({ name: "Work", enabled: true, exclusive: false }).switched, false);

  engine.on("Work");
  assert.equal(fs.readFileSync(path.join(pluginDir, "skills", "parent", "late", "SKILL.md"), "utf8"), nestedSkillContent("hook").stripped);
  assertCleanCopy(pluginDir, "pd-work", [], "late-added nested file");

  if (!readsEverything) {
    const childFile = path.join(libParent, "child", "SKILL.md");
    const restoreForSwitch = denyRead(childFile);
    try {
      const switched = engine.on("Work");
      assert.equal(fs.existsSync(path.join(pluginDir, "skills", "parent", "child", "SKILL.md")), false);
      assert.ok(switched.effects.some((line) => line.includes(childFile)), switched.effects.join("\n"));
    } finally {
      restoreForSwitch();
    }
    engine.on("Work");
    assert.equal(fs.existsSync(path.join(pluginDir, "skills", "parent", "child", "SKILL.md")), true);

    const restoreForRestore = denyRead(childFile);
    try {
      const notices = engine.restore();
      assertRestoreSucceeded(notices, "pd-work", "unreadable restore");
      assert.equal(fs.existsSync(path.join(pluginDir, "skills", "parent", "child", "SKILL.md")), false);
      assert.ok(notices.some((line) => line.includes(childFile)), notices.join("\n"));
    } finally {
      restoreForRestore();
    }
    engine.on("Work");
    assert.equal(fs.existsSync(path.join(pluginDir, "skills", "parent", "child", "SKILL.md")), true);
  }

  if (canLinkFiles(t, root)) {
    const external = path.join(root, "outside-SKILL.md");
    writeFile(external, nestedSkillContent("hook").source);
    const childFile = path.join(libParent, "child", "SKILL.md");
    fs.rmSync(childFile);
    fs.symlinkSync(external, childFile);
    const notices = engine.restore();
    assertRestoreSucceeded(notices, "pd-work", "symlink restore");
    assert.equal(fs.existsSync(path.join(pluginDir, "skills", "parent", "child", "SKILL.md")), false);
    assert.ok(notices.some((line) => line.includes("child/SKILL.md") && line.includes("link")), notices.join("\n"));
    engine.on("Work");
    assert.equal(fs.existsSync(path.join(pluginDir, "skills", "parent", "child", "SKILL.md")), false);
  }
});
