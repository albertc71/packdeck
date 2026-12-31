import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { activeCopies, restoreLines } from "../src/apply.ts";
import { openEngine } from "../src/engine.ts";
import { createPanelRequests } from "../src/panel-requests.ts";
import { homesFromEnv } from "../src/paths.ts";
import { replacePluginPath, withPluginWrites, writeDigest } from "../src/plugin-writes.ts";
import { appendRestoreOther, isRestoreLeftoverDetail, summarizeRestoreLeftovers, type RestoreLeftoverDetail, type RestoreLeftoverEntry, type RestoreLeftoverKind } from "../src/restore-leftovers.ts";
import type { RestoreScope } from "../src/restore-groups.ts";
import { fileOnlyEnv } from "./agent-env.ts";
import { agentFolders, closed, passesThrough } from "./agent-folders.ts";
import { denyRead, readsEverything } from "./deny-read.ts";
import { addExtraClaudePlugin, ensureClaudeSettings, restoreAgentRunner, writeRestoreToolkitPack, writeSkillFolder } from "./restore-leftovers-fixture.ts";
import { scratchFolder } from "./scratch-folder.ts";

// Intent: when Restore finishes with leftovers, the Restore window shows one short summary with each
// leftover folder or file named once, keeping the title and buttons readable, and the full detail stays available,
// without ever advising removal of an unverified, unfinished, kept, Antigravity, Grok, or blocked item (VISION.md).

const ALL_KINDS: readonly RestoreLeftoverKind[] = [
  "blocked-skill",
  "waiting-skill",
  "blocked-entity",
  "claude-cache",
  "removable-copy",
  "antigravity-copy",
  "grok-plugin",
  "unverified",
  "unfinished",
  "kept",
];

// Explicit per-kind safety table derived directly from VISION.md, independent of production code.
const SAFE_KIND: Readonly<Record<RestoreLeftoverKind, boolean>> = {
  "claude-cache": true,
  "removable-copy": true,
  "blocked-skill": false,
  "waiting-skill": false,
  "blocked-entity": false,
  "antigravity-copy": false,
  "grok-plugin": false,
  "unverified": false,
  "unfinished": false,
  "kept": false,
};

// Formal verification (bounded check):
// Rule 1: For any combination of Restore leftovers, the summary names each distinct leftover folder or file once
// (naming each distinct copy under a clean Claude Code cache folder rather than hiding it behind the parent) and keeps
// every full notice in details.
// Rule 2: For any combination of Restore leftovers, the summary advises removing or deleting a folder only when the
// audit succeeded and every leftover recorded for it and inside it is a removable plugin copy or Claude Code's
// empty-install cache folder, never when any unverified, unfinished, kept, Antigravity, Grok, or blocked item shares
// that folder or sits inside it; an unfinished folder is never described as left as it was.
// When a later audit rules out removing a cache, its earlier deletion notice is marked as superseded.
test("bounded check: every subset of leftover kinds on one folder and every nested cache state upholds both rules", () => {
  // Part A: all 2^10 - 1 = 1,023 non-empty subsets of all 10 leftover kinds on one folder, in both orders (2,046 cases).
  const oneFolder = "/demo/.claude/plugins/cache/packdeck/pd-daily/0.0.0";
  const makeEntry = (kind: RestoreLeftoverKind): RestoreLeftoverEntry => ({
    kind,
    folder: oneFolder,
    ...(kind === "blocked-skill" || kind === "waiting-skill" ? { name: "mine", reason: `Cannot restore mine: ${oneFolder} already exists` } : {}),
    ...(kind === "blocked-entity" ? { name: "agent reviewer", reason: `Cannot restore reviewer: ${oneFolder} already exists` } : {}),
    ...(kind === "removable-copy" ? { observed: "parts" as const } : {}),
  });
  let singleCases = 0;
  for (let mask = 1; mask < (1 << ALL_KINDS.length); mask++) {
    const picked = ALL_KINDS.filter((_, bit) => (mask & (1 << bit)) !== 0);
    const expectedRemovable = picked.every((kind) => SAFE_KIND[kind]);
    const hasUnfinished = picked.includes("unfinished");
    const forward = picked.map(makeEntry);
    const details = picked.map((kind) => `detail:${kind}:${oneFolder}`);

    const first = summarizeRestoreLeftovers({ entries: forward, details, sep: "/" });
    const second = summarizeRestoreLeftovers({ entries: [...forward].reverse(), details, sep: "/" });
    for (const [tag, result] of [["fwd", first], ["rev", second]] as const) {
      assert.equal(isRestoreLeftoverDetail(result), true, `single-${tag}-${mask}: valid shape`);
      assert.equal(result.folders.length, 1, `single-${tag}-${mask}: named once`);
      assert.equal(result.folders[0].folder, oneFolder, `single-${tag}-${mask}: exact folder path`);
      assert.equal(result.folders[0].removable, expectedRemovable, `single-${tag}-${mask}: removable`);
      if (expectedRemovable) {
        assert.match(result.folders[0].summary, /\b(?:remove|delete)\b/i, `single-${tag}-${mask}: removal advice`);
      } else {
        assert.doesNotMatch(result.folders[0].summary, /\b(?:remove|delete|reinstall)\b/i, `single-${tag}-${mask}: no unsafe removal wording`);
      }
      if (hasUnfinished) {
        assert.doesNotMatch(result.folders[0].summary, /left (?:it |this folder |as it )?(?:as it is|is)/i, `single-${tag}-${mask}: unfinished never says left as it is`);
      }
      for (const line of details) assert.ok(result.details.includes(line), `single-${tag}-${mask}: detail preserved`);
    }
    assert.equal(first.folders[0].removable, second.folders[0].removable, `order invariance on mask ${mask}`);
    assert.equal(first.folders[0].summary, second.folders[0].summary, `summary order invariance on mask ${mask}`);
    singleCases += 2;
  }
  assert.equal(singleCases, 2046);

  // Part B: explicit finite-state table across Claude Code cache, two distinct child copies, an external blocked skill,
  // and audit failure, in both parent-first and child-first order: (3 * 5 * 4 * 2 - 1) * 2 * 2 = 476 cases.
  // Expected folder names, parent links, and removal advice are worked out directly from the finite state tags without
  // re-implementing production path normalization, strict-child checks, or parent-folding logic.
  const cache = "/demo/.claude/plugins/cache/packdeck";
  const childA = "/demo/.claude/plugins/cache/packdeck/pd-daily/0.0.0";
  const childB = "/demo/.claude/plugins/cache/packdeck/pd-work/0.0.0";
  const skill = "/demo/.cursor/skills/mine";

  const advice = `Claude Code clears old plugin copies only while it has a plugin installed, and it has none, so Packdeck's copies stay in ${cache}; you can delete that folder`;
  const parentStates = [
    { tag: "none" as const, entries: [] as RestoreLeftoverEntry[], unsafe: false },
    { tag: "clean" as const, entries: [{ kind: "claude-cache" as const, folder: cache, advice }], unsafe: false },
    { tag: "unverified" as const, entries: [{ kind: "claude-cache" as const, folder: cache, advice }, { kind: "unverified" as const, folder: cache }], unsafe: true },
  ];
  const childAStates = [
    { tag: "none" as const, entries: [] as RestoreLeftoverEntry[], unsafe: false },
    {
      tag: "removable" as const,
      entries: [
        { kind: "removable-copy" as const, folder: childA, observed: "parts" as const },
        { kind: "removable-copy" as const, folder: childA, observed: "parts" as const },
      ],
      unsafe: false,
    },
    { tag: "unverified" as const, entries: [{ kind: "unverified" as const, folder: childA }], unsafe: true },
    {
      tag: "mixed" as const,
      entries: [
        { kind: "removable-copy" as const, folder: childA, observed: "parts" as const },
        { kind: "unverified" as const, folder: childA },
      ],
      unsafe: true,
    },
    { tag: "kept" as const, entries: [{ kind: "kept" as const, folder: childA }], unsafe: true },
  ];
  const childBStates = [
    { tag: "none" as const, entries: [] as RestoreLeftoverEntry[], unsafe: false },
    { tag: "removable" as const, entries: [{ kind: "removable-copy" as const, folder: childB, observed: "parts" as const }], unsafe: false },
    { tag: "unfinished" as const, entries: [{ kind: "unfinished" as const, folder: childB }], unsafe: true },
    { tag: "antigravity" as const, entries: [{ kind: "antigravity-copy" as const, folder: childB }], unsafe: true },
  ];
  const skillStates = [
    { tag: "none" as const, entries: [] as RestoreLeftoverEntry[] },
    { tag: "blocked" as const, entries: [{ kind: "blocked-skill" as const, folder: skill, name: "mine", reason: `Cannot restore mine: ${skill} already exists` }] },
  ];

  let nestedCases = 0;
  for (const auditFailed of [false, true]) {
    for (const p of parentStates) {
      for (const a of childAStates) {
        for (const b of childBStates) {
          for (const s of skillStates) {
            const base = [...p.entries, ...a.entries, ...b.entries, ...s.entries];
            if (base.length === 0) continue;

            const cacheUnsafe = auditFailed || p.unsafe || a.unsafe || b.unsafe;
            const hasAnyChild = a.tag !== "none" || b.tag !== "none";
            const cleanParentWithChildren = p.tag === "clean" && !cacheUnsafe && hasAnyChild;
            const expected = new Map<string, { removable: boolean; parent?: string; relative?: string }>();
            if (p.tag !== "none" && !cleanParentWithChildren) {
              expected.set(cache, { removable: p.tag === "clean" && !cacheUnsafe });
            }
            if (a.tag !== "none") {
              const rem = a.tag === "removable" && !auditFailed;
              expected.set(childA, {
                removable: rem,
                ...(cleanParentWithChildren && rem ? { parent: cache, relative: "pd-daily/0.0.0" } : {}),
              });
            }
            if (b.tag !== "none") {
              const rem = b.tag === "removable" && !auditFailed;
              expected.set(childB, {
                removable: rem,
                ...(cleanParentWithChildren && rem ? { parent: cache, relative: "pd-work/0.0.0" } : {}),
              });
            }
            if (s.tag !== "none") {
              expected.set(skill, { removable: false });
            }

            const details = base.map((entry, idx) => entry.kind === "claude-cache" ? advice : `notice-${idx}:${entry.kind}:${entry.folder}`);
            const parentFirst = summarizeRestoreLeftovers({ entries: base, details, auditFailed, sep: "/" });
            const childFirst = summarizeRestoreLeftovers({ entries: [...a.entries, ...b.entries, ...s.entries, ...p.entries], details, auditFailed, sep: "/" });
            for (const [orderTag, result] of [["pf", parentFirst], ["cf", childFirst]] as const) {
              const label = `nested-${orderTag}-${auditFailed ? "fail" : "ok"}-${p.tag}-${a.tag}-${b.tag}-${s.tag}`;
              assert.equal(isRestoreLeftoverDetail(result), true, `${label}: valid shape`);
              assert.deepEqual(result.superseded ?? [], cacheUnsafe && p.tag !== "none" ? [advice] : [], `${label}: earlier cache advice`);
              const actualNames = result.folders.map((row) => row.folder);
              assert.equal(new Set(actualNames).size, actualNames.length, `${label}: no duplicate folder`);
              assert.equal(result.folders.length, expected.size, `${label}: exact folder count (${JSON.stringify(actualNames)})`);
              for (const row of result.folders) {
                const want = expected.get(row.folder);
                assert.ok(want, `${label}: unexpected folder ${row.folder}`);
                assert.equal(row.removable, want.removable, `${label}: removable mismatch for ${row.folder}`);
                assert.equal(row.parent, want.parent, `${label}: parent mismatch for ${row.folder}`);
                assert.equal(row.relative, want.relative, `${label}: relative mismatch for ${row.folder}`);
                if (want.removable) {
                  assert.match(row.summary, /\b(?:remove|delete)\b/i, `${label}: missing action on ${row.folder}`);
                } else {
                  assert.doesNotMatch(row.summary, /\b(?:remove|delete|reinstall)\b/i, `${label}: unsafe advice on ${row.folder}: ${row.summary}`);
                }
              }
              for (const line of details) assert.ok(result.details.includes(line), `${label}: detail preserved`);
            }
            assert.deepEqual(
              new Map(parentFirst.folders.map((f) => [f.folder, { removable: f.removable, parent: f.parent, relative: f.relative, summary: f.summary }])),
              new Map(childFirst.folders.map((f) => [f.folder, { removable: f.removable, parent: f.parent, relative: f.relative, summary: f.summary }])),
            );
            nestedCases += 2;
          }
        }
      }
    }
  }
  assert.equal(nestedCases, 476);
});

test("POSIX preserves literal backslashes while Windows groups distinct copies under a backslash cache path", () => {
  // POSIX: trailing or embedded backslashes are literal folder-name characters, never separators.
  const posix = summarizeRestoreLeftovers({
    entries: [
      { kind: "removable-copy", folder: "/demo/cache/v1\\", observed: "parts" },
      { kind: "unverified", folder: "/demo/cache/v1" },
      { kind: "claude-cache", folder: "/demo/cache/a" },
      { kind: "removable-copy", folder: "/demo/cache/a\\b", observed: "parts" },
    ],
    details: ["n1", "n2", "n3", "n4"],
    sep: "/",
  });
  const byPosix = new Map(posix.folders.map((item) => [item.folder, item]));
  assert.equal(posix.folders.length, 4, `literal POSIX paths stay distinct: ${JSON.stringify(posix.folders)}`);
  assert.equal(byPosix.get("/demo/cache/v1\\")?.removable, true);
  assert.equal(byPosix.get("/demo/cache/v1")?.removable, false);
  assert.equal(byPosix.get("/demo/cache/a")?.removable, true);
  assert.equal(byPosix.get("/demo/cache/a\\b")?.parent, undefined, "a\\b is not a child of a on POSIX");

  // Windows: backslash separators group distinct copies under the common cache folder without dropping either copy.
  const cache = "C:\\Users\\demo\\.claude\\plugins\\cache\\packdeck\\";
  const daily = "C:\\Users\\demo\\.claude\\plugins\\cache\\packdeck\\pd-daily\\0.0.0";
  const work = "C:\\Users\\demo\\.claude\\plugins\\cache\\packdeck\\pd-work\\0.0.0";
  const win = summarizeRestoreLeftovers({
    entries: [
      { kind: "claude-cache", folder: cache },
      { kind: "removable-copy", folder: daily, observed: "parts" },
      { kind: "removable-copy", folder: daily, observed: "parts" },
      { kind: "removable-copy", folder: work, observed: "manifest" },
    ],
    details: ["cache notice", "daily part", "work manifest"],
    sep: "\\",
  });
  assert.equal(win.headline, "Restored settings, with 2 leftover folders.");
  assert.equal(win.folders.length, 2, JSON.stringify(win.folders));
  const byWin = new Map(win.folders.map((item) => [item.folder, item]));
  assert.equal(byWin.get(daily)?.parent, "C:\\Users\\demo\\.claude\\plugins\\cache\\packdeck");
  assert.equal(byWin.get(daily)?.relative, "pd-daily\\0.0.0");
  assert.match(byWin.get(daily)?.summary ?? "", /hooks or tool servers/);
  assert.equal(byWin.get(work)?.parent, "C:\\Users\\demo\\.claude\\plugins\\cache\\packdeck");
  assert.equal(byWin.get(work)?.relative, "pd-work\\0.0.0");
  assert.doesNotMatch(byWin.get(work)?.summary ?? "", /hooks or tool servers/, "manifest-only copy does not claim hooks or tool servers");
  assert.match(byWin.get(work)?.summary ?? "", /unexpected plugin manifest/);
});

function openLeftoverScratch(
  t: TestContext,
  options: {
    secondProfile?: boolean;
    blockedSkill?: boolean;
    keepExtraPlugin?: boolean;
    unverifiedInsideCache?: boolean;
    refused?: { agent?: string };
    wrapRunner?: (base: ReturnType<typeof restoreAgentRunner>, homes: ReturnType<typeof homesFromEnv>) => ReturnType<typeof restoreAgentRunner>;
  } = {},
) {
  const root = fs.realpathSync.native(scratchFolder(t, "packdeck-restore-leftovers-"));
  const homes = homesFromEnv(fileOnlyEnv(root), root);
  fs.mkdirSync(homes.claude, { recursive: true });
  fs.mkdirSync(homes.codex, { recursive: true });
  ensureClaudeSettings(homes.claude);

  const packDir = path.join(root, "toolkit");
  writeRestoreToolkitPack(packDir);
  const packWorkDir = path.join(root, "toolkit-work");
  if (options.secondProfile) {
    writeRestoreToolkitPack(packWorkDir, { name: "toolkit-work", skill: "check-docs", guardScript: "lint.js", formatScript: "check.js", serverName: "docs-srv" });
  }

  let mineDir: string | undefined;
  if (options.blockedSkill !== false) {
    mineDir = writeSkillFolder(path.join(homes.cursor!, "skills"), "mine", "My skill.");
  }

  const refused = options.refused ?? {};
  const baseRunner = restoreAgentRunner(homes, refused, []);
  const runner = options.wrapRunner ? options.wrapRunner(baseRunner, homes) : baseRunner;
  const engine = openEngine({
    home: homes.packdeck,
    homes,
    allowRoots: [root],
    registerWithCli: true,
    runner,
  });
  engine.add(packDir);
  engine.createProfile("Daily");
  engine.addToProfile("Daily", "toolkit");
  if (options.secondProfile) {
    engine.add(packWorkDir);
    engine.createProfile("Work");
    engine.addToProfile("Work", "toolkit-work");
  }
  for (const part of engine.parts("Daily")) {
    if ("hash" in part && part.hash) engine.allowPart(part.id, part.hash);
  }
  if (options.secondProfile) {
    for (const part of engine.parts("Work")) {
      if ("hash" in part && part.hash) engine.allowPart(part.id, part.hash);
    }
  }
  engine.on("Daily");
  if (options.secondProfile) engine.on("Work");
  if (options.keepExtraPlugin) addExtraClaudePlugin(homes.claude);

  if (mineDir) {
    const mine = engine.installed().find((item) => item.name === "mine");
    assert.ok(mine, "installed skill mine discovered");
    engine.toggleInstalledSkill({ packId: mine.packId, relativePath: mine.relativePath, enabled: false });
    writeSkillFolder(path.join(homes.cursor!, "skills"), "mine", "Replacement.");
  }

  const cacheDir = path.join(homes.claude, "plugins", "cache", "packdeck");
  const dailyCopy = path.join(cacheDir, "pd-daily", "0.0.0");
  const workCopy = path.join(cacheDir, "pd-work", "0.0.0");
  assert.ok(fs.existsSync(dailyCopy), "Claude Code cache copy created by stand-in");
  let linkedCopy: string | undefined;
  if (options.unverifiedInsideCache) {
    linkedCopy = path.join(cacheDir, "linked-copy");
    fs.symlinkSync(packDir, linkedCopy, process.platform === "win32" ? "junction" : "dir");
  }
  return { root, homes, engine, refused, mineDir, cacheDir, dailyCopy, workCopy, linkedCopy };
}

test("engine.restore names each distinct cache copy once alongside blocked skills and preserves full error.message", (t) => {
  const { engine, mineDir, cacheDir, dailyCopy, workCopy } = openLeftoverScratch(t, { secondProfile: true });
  let thrown: (Error & { detail?: unknown }) | undefined;
  try {
    engine.restore(true);
  } catch (error) {
    thrown = error as Error & { detail?: unknown };
  }
  assert.ok(thrown, "Restore throws when a quarantined folder stayed in disabled");
  assert.match(thrown.message, /Restored settings, but 1 quarantined folder\(s\) stayed in disabled: mine \(/);
  assert.match(thrown.message, /Packdeck has no verified plugin to replace that copy with/);

  assert.ok(isRestoreLeftoverDetail(thrown.detail), "structured detail attached");
  const detail = thrown.detail;
  assert.equal(detail.headline, "Restored settings, with 3 leftover folders.");
  assert.deepEqual(detail.other, []);
  assert.equal(detail.folders.length, 3, `each distinct leftover folder named once: ${JSON.stringify(detail.folders)}`);
  const byFolder = new Map(detail.folders.map((item) => [item.folder, item]));
  assert.equal(byFolder.get(mineDir!)?.removable, false);
  assert.match(byFolder.get(mineDir!)?.summary ?? "", /Skill mine stayed switched off \(something else is already there\)\./);
  for (const [copy, rel] of [[dailyCopy, path.join("pd-daily", "0.0.0")], [workCopy, path.join("pd-work", "0.0.0")]]) {
    const row = byFolder.get(copy);
    assert.ok(row, `missing distinct copy ${copy}`);
    assert.equal(row.removable, true);
    assert.equal(row.parent, cacheDir);
    assert.equal(row.relative, rel);
    assert.match(row.summary, /hooks or tool servers/);
  }
  assert.ok(detail.details.length >= 30, `expected >= 30 full notices across both profiles, got ${detail.details.length}`);
  assert.ok(detail.details.some((line) => line.includes(mineDir!) && line.includes("already exists")));
  assert.ok(detail.details.some((line) => line.includes("Claude Code clears old plugin copies") && line.includes(cacheDir)));
  assert.ok(detail.details.some((line) => line.includes("hooks.json") && line.includes("Packdeck has no verified plugin")));
  assert.ok(detail.details.some((line) => line.includes(".mcp.json") && line.includes("Packdeck has no verified plugin")));
});

test("normal-return Restore with leftovers delivers structured leftovers through packdeck.restore while keeping reload steps", (t) => {
  const { engine, cacheDir, dailyCopy } = openLeftoverScratch(t, { blockedSkill: false });
  const requests = createPanelRequests(engine);
  const answer = requests["packdeck.restore"]({});
  assert.equal(answer.restored, true);
  assert.ok(answer.effects.some((line) => line.includes("run /reload-plugins")), `reload step preserved in effects: ${JSON.stringify(answer.effects)}`);
  assert.ok(isRestoreLeftoverDetail(answer.leftovers), "normal-return leftovers attached");
  assert.equal(answer.leftovers.headline, "Restored settings, with 1 leftover folder.");
  assert.equal(answer.leftovers.folders.length, 1);
  assert.equal(answer.leftovers.folders[0].folder, dailyCopy);
  assert.equal(answer.leftovers.folders[0].parent, cacheDir);
  assert.equal(answer.leftovers.folders[0].removable, true);
  assert.ok(!answer.leftovers.details.some((line) => line.includes("run /reload-plugins")), "reload hint stays out of leftover notices");
  assert.ok(answer.leftovers.details.length >= 19);
});

test("Restore counts skills-only Claude cache versions alongside copies with hooks, without claiming they hold hooks", (t) => {
  const { engine, cacheDir, dailyCopy } = openLeftoverScratch(t, { blockedSkill: false });
  const writing = path.join(cacheDir, "pd-writing", "0.0.0");
  writeSkillFolder(path.join(writing, "skills"), "copy-edit");
  const { leftovers } = createPanelRequests(engine)["packdeck.restore"]({});
  assert.ok(leftovers);
  assert.equal(leftovers.headline, "Restored settings, with 2 leftover folders.");
  assert.deepEqual(leftovers.folders.map((item) => item.folder).sort(), [dailyCopy, writing].sort());
  const plain = leftovers.folders.find((item) => item.folder === writing)!;
  assert.equal(plain.parent, cacheDir);
  assert.equal(plain.relative, path.join("pd-writing", "0.0.0"));
  assert.doesNotMatch(plain.summary, /hooks|tool servers/);
});

// A cache name alone proves neither that a folder is a profile plugin nor that its contents can be discarded.
for (const linked of [false, true]) test(`Restore protects personal cache entries with and without part findings ${linked ? "beside a link" : "on their own"}`, (t) => {
  const { engine, cacheDir, dailyCopy } = openLeftoverScratch(t, { blockedSkill: false, unverifiedInsideCache: linked });
  const personal = path.join(cacheDir, "personal");
  const notes = path.join(personal, "notes");
  const tools = path.join(personal, "0.0.0");
  const archive = path.join(path.dirname(dailyCopy), "archive");
  const checklist = path.join(cacheDir, "checklist.md");
  fs.writeFileSync(checklist, "Release checklist\n");
  for (const folder of [notes, tools, archive]) {
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, "keep.txt"), "My notes\n");
  }
  const config = path.join(tools, ".mcp.json");
  fs.writeFileSync(config, JSON.stringify({ mcpServers: { notes: { command: "my-notes" } } }));
  const { leftovers } = createPanelRequests(engine)["packdeck.restore"]({});
  assert.ok(leftovers);
  for (const folder of [cacheDir, personal, notes, tools, archive, checklist]) {
    const rows = leftovers.folders.filter((item) => item.folder === folder);
    assert.equal(rows.length, 1, folder);
    assert.equal(rows[0].removable, false, folder);
    assert.equal(Boolean(rows[0].isFile), folder === checklist, folder);
    assert.doesNotMatch(rows[0].summary, /\b(?:remove|delete|reinstall)\b/i);
  }
  const finding = leftovers.details.find((line) => line.includes(config));
  assert.ok(finding);
  assert.doesNotMatch(finding, /\b(?:remove|delete|reinstall)\b/i);
  const earlier = leftovers.details.find((line) => line.includes(cacheDir) && line.includes("you can delete that folder"));
  assert.ok(earlier);
  assert.deepEqual(leftovers.superseded, [earlier]);
});

function replaceCodexCopy({ homes, root, dailyCopy }: ReturnType<typeof openLeftoverScratch>) {
  const profile = path.join(homes.codex, "plugins", "cache", "packdeck", "pd-daily");
  const replacement = path.join(profile, fs.readdirSync(profile)[0]);
  fs.renameSync(replacement, path.join(root, "previous"));
  fs.cpSync(dailyCopy, replacement, { recursive: true });
  return replacement;
}

// A searchable cache can deny enumeration while allowing access to a known profile's copies.
test("Restore retains readable Claude and Codex copy findings beside the two failed cache listings", (t) => {
  const scratch = openLeftoverScratch(t, { blockedSkill: false });
  const { engine, homes, cacheDir, dailyCopy } = scratch;
  const codex = path.join(homes.codex, "plugins", "cache", "packdeck");
  const replacement = replaceCodexCopy(scratch);
  const open = fs.opendirSync;
  t.mock.method(fs, "opendirSync", (...args: Parameters<typeof open>) => {
    if ([cacheDir, codex].includes(String(args[0]))) throw Object.assign(new Error("permission denied"), { code: "EACCES" });
    return open(...args);
  });
  const { leftovers } = createPanelRequests(engine)["packdeck.restore"]({});
  assert.ok(leftovers);
  for (const [cache, copy] of [[cacheDir, dailyCopy], [codex, replacement]]) {
    assert.ok(leftovers.folders.some((row) => row.folder === cache && !row.removable), cache);
    assert.ok(leftovers.details.some((line) => line.includes(`Packdeck could not list ${cache} (EACCES)`)), cache);
    assert.ok(leftovers.folders.some((row) => row.folder === copy), copy);
    assert.ok(leftovers.details.some((line) => line.includes(path.join(copy, "hooks", "hooks.json"))), copy);
  }
});

// A second spelling supplied by Codex can reach the same copy through Claude's fallback and the other agents' probes.
test("Restore gives confirmed aliases one conservative row and keeps the hook notices under both spellings", (t) => {
  const scratch = openLeftoverScratch(t, { blockedSkill: false });
  const { engine, homes, cacheDir, dailyCopy, root } = scratch;
  const codex = path.dirname(replaceCodexCopy(scratch));
  const mixed = (file: string) => file.replace("pd-daily", "PD-Daily");
  fs.renameSync(codex, path.join(root, "moving"));
  fs.renameSync(path.join(root, "moving"), mixed(codex));
  const generated = path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-daily");
  fs.writeFileSync(path.join(generated, "my-notes.txt"), "Keep my changes.\n");
  const others = [homes.gemini, homes.grok].map((home) => path.join(home, "plugins", "pd-daily"));
  for (const copy of others) fs.cpSync(path.join(dailyCopy, "hooks"), path.join(copy, "hooks"), { recursive: true });

  // On case-sensitive disks, direct both spellings to the same real folders for the audit's reads.
  const aliases = [path.dirname(dailyCopy), generated, ...others].map(mixed).filter((dir) => !fs.existsSync(dir));
  const lookup = <T extends fs.PathOrFileDescriptor>(file: T) => typeof file === "string" && aliases.some((dir) => file === dir || file.startsWith(dir + path.sep))
    ? file.replace("PD-Daily", "pd-daily") : file;
  const { lstatSync, readFileSync, opendirSync } = fs;
  t.mock.method(fs, "lstatSync", (...[file, ...rest]: Parameters<typeof lstatSync>) => lstatSync(lookup(file), ...rest));
  t.mock.method(fs, "readFileSync", (...[file, ...rest]: Parameters<typeof readFileSync>) => readFileSync(lookup(file), ...rest));
  t.mock.method(fs, "opendirSync", (...[file, ...rest]: Parameters<typeof opendirSync>) => {
    if (file === cacheDir) throw Object.assign(new Error("permission denied"), { code: "EACCES" });
    return opendirSync(lookup(file), ...rest);
  });
  const { leftovers } = createPanelRequests(engine)["packdeck.restore"]({});
  t.mock.restoreAll();
  assert.ok(leftovers);
  assert.ok(leftovers.details.some((line) => line.includes(`Packdeck could not list ${cacheDir} (EACCES)`)));
  for (const copy of [dailyCopy, generated, ...others]) {
    const names = [copy, mixed(copy)];
    const rows = leftovers.folders.filter((row) => names.includes(row.folder));
    assert.equal(rows.length, 1, copy);
    assert.equal(rows[0].removable, false, copy);
    for (const name of names) {
      const lines = leftovers.details.filter((line) => line.includes(path.join(name, "hooks", "hooks.json")));
      assert.ok(lines.length, name);
      assert.doesNotMatch(lines.join("\n"), /\b(?:remove|delete|reinstall)\b/i);
    }
  }
});

test("Restore names each listed Claude cache version once using the spelling on disk, including distinct case-sensitive siblings", (t) => {
  const { engine, cacheDir, dailyCopy, root } = openLeftoverScratch(t, { blockedSkill: false });
  const lower = path.dirname(dailyCopy);
  const mixed = path.join(cacheDir, "PD-Daily");
  const moved = path.join(root, "moving");
  fs.renameSync(lower, moved);
  fs.renameSync(moved, mixed);
  if (!fs.existsSync(lower)) fs.cpSync(mixed, lower, { recursive: true });
  const listed = fs.readdirSync(cacheDir).map((name) => path.join(cacheDir, name, "0.0.0")).sort();
  const { leftovers } = createPanelRequests(engine)["packdeck.restore"]({});
  assert.ok(leftovers);
  const versions = leftovers.folders.filter((item) => path.dirname(path.dirname(item.folder)) === cacheDir);
  assert.deepEqual(versions.map((item) => item.folder).sort(), listed);
  const hooks = leftovers.details.filter((line) => line.includes(cacheDir) && line.includes("hooks.json"));
  for (const version of listed) assert.ok(hooks.some((line) => line.includes(version)), version);
  for (const line of hooks) assert.ok(listed.some((version) => line.includes(version)), line);
});

test("when Claude Code keeps another plugin installed, Restore names the leftover copy folder once without a cache parent", (t) => {
  const { engine, mineDir, cacheDir, dailyCopy } = openLeftoverScratch(t, { keepExtraPlugin: true });
  let thrown: (Error & { detail?: unknown }) | undefined;
  try {
    engine.restore(true);
  } catch (error) {
    thrown = error as Error & { detail?: unknown };
  }
  assert.ok(thrown && isRestoreLeftoverDetail(thrown.detail));
  const detail = thrown.detail;
  assert.equal(detail.folders.length, 2, JSON.stringify(detail.folders));
  const byFolder = new Map(detail.folders.map((item) => [item.folder, item]));
  assert.equal(byFolder.has(cacheDir), false, "no parent cache notice when another Claude plugin stays installed");
  assert.equal(byFolder.get(dailyCopy)?.removable, true);
  assert.equal(byFolder.get(dailyCopy)?.parent, undefined);
  assert.match(byFolder.get(dailyCopy)?.summary ?? "", /remove this folder to take them out/);
  assert.equal(byFolder.get(mineDir!)?.removable, false);
});

test("an unverified link inside Claude Code's cache blocks deletion advice on the cache folder and names the link without removal advice", (t) => {
  const { engine, mineDir, cacheDir, dailyCopy, linkedCopy } = openLeftoverScratch(t, { unverifiedInsideCache: true });
  let thrown: (Error & { detail?: unknown }) | undefined;
  try {
    engine.restore(true);
  } catch (error) {
    thrown = error as Error & { detail?: unknown };
  }
  assert.ok(thrown && isRestoreLeftoverDetail(thrown.detail));
  const detail = thrown.detail;
  const byFolder = new Map(detail.folders.map((item) => [item.folder, item]));
  assert.equal(detail.folders.length, 4, JSON.stringify(detail.folders));
  for (const unsafeFolder of [mineDir!, cacheDir, linkedCopy!]) {
    const entry = byFolder.get(unsafeFolder);
    assert.ok(entry, `missing folder ${unsafeFolder}`);
    assert.equal(entry.removable, false, `${unsafeFolder} must not be removable`);
    assert.doesNotMatch(entry.summary, /\b(?:remove|delete|reinstall)\b/i, `${unsafeFolder}: ${entry.summary}`);
  }
  assert.equal(byFolder.get(dailyCopy)?.removable, true, "plain sibling copy keeps its removal advice");
});

test("a renamed profile's orphan plugin with a handwritten file is kept as unverified with no removal advice and no duplicate notice", (t) => {
  const { engine, homes } = openLeftoverScratch(t, { blockedSkill: false });
  const orphanDir = path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-daily");
  assert.ok(fs.existsSync(orphanDir), "generated plugin exists before rename");
  engine.off("Daily");
  engine.renameProfile("Daily", "Renamed");
  // Add a handwritten file inside the old generated plugin so removeOrphanPlugins must keep it.
  fs.writeFileSync(path.join(orphanDir, "my-notes.txt"), "handwritten file\n");

  let detail: RestoreLeftoverDetail | undefined;
  engine.restore(true, { leftovers: (value) => { detail = value; } });
  assert.ok(detail, "structured leftovers returned");
  const orphanRow = detail.folders.find((item) => item.folder === orphanDir);
  assert.ok(orphanRow, `orphan plugin listed: ${JSON.stringify(detail.folders)}`);
  assert.equal(orphanRow.removable, false, "orphan plugin with handwritten file must never be marked removable");
  assert.doesNotMatch(orphanRow.summary, /\b(?:remove|delete|reinstall)\b/i, orphanRow.summary);
  assert.ok(!detail.other.some((line) => line.includes(orphanDir)), `orphan refusal stays associated with its folder, not duplicated in other: ${JSON.stringify(detail.other)}`);
  assert.ok(detail.details.some((line) => line.includes(orphanDir) && line.includes("no profile uses it any more")));
  assert.ok(!detail.details.some((line) => line.includes(orphanDir) && /so remove it to take it out/i.test(line)), "audit notices for the orphan plugin must not advise removing it");
});

test("when the post-restore audit of agent copies fails, Restore never marks Claude Code's cache folder deletable", (t) => {
  const stateRef = { failNextStateRead: false };
  const { engine, homes, cacheDir } = openLeftoverScratch(t, {
    blockedSkill: false,
    wrapRunner: (base) => ({
      run(command: string, args: string[]) {
        const res = base.run(command, args);
        if (command === "claude" && args[0] === "plugin" && args[1] === "uninstall") {
          stateRef.failNextStateRead = true;
        }
        return res;
      },
    }),
  });
  const stateFile = path.join(homes.packdeck, "state.json");
  const origReadFileSync = fs.readFileSync;
  t.mock.method(fs, "readFileSync", ((file: fs.PathOrFileDescriptor, options?: unknown) => {
    if (stateRef.failNextStateRead && String(file) === stateFile) {
      stateRef.failNextStateRead = false;
      throw new Error("simulated audit failure");
    }
    return origReadFileSync(file, options as never);
  }) as typeof fs.readFileSync);

  let detail: RestoreLeftoverDetail | undefined;
  engine.restore(true, { leftovers: (value) => { detail = value; } });
  t.mock.restoreAll();
  assert.ok(detail, "structured leftovers returned");
  const cacheRow = detail.folders.find((item) => item.folder === cacheDir);
  assert.ok(cacheRow, JSON.stringify(detail.folders));
  assert.equal(cacheRow.removable, false, "cache folder must not be marked deletable when the audit failed");
  assert.doesNotMatch(cacheRow.summary, /\b(?:remove|delete|reinstall)\b/i, cacheRow.summary);
  assert.ok(detail.other.some((line) => line.includes("the agents' copies could not be checked: simulated audit failure")));
  const earlier = detail.details.find((line) => line.includes(cacheDir) && line.includes("you can delete that folder"));
  assert.ok(earlier);
  assert.deepEqual(detail.superseded, [earlier]);
});

test("a modified Grok Build plugin associates its settings refusal and folder notice into one folder row", (t) => {
  const root = fs.realpathSync.native(scratchFolder(t, "packdeck-restore-grok-"));
  const homes = homesFromEnv(fileOnlyEnv(root), root);
  fs.mkdirSync(homes.grok, { recursive: true });
  fs.writeFileSync(path.join(homes.grok, "config.toml"), "[plugins]\nenabled = []\n");
  const packDir = path.join(root, "toolkit");
  writeRestoreToolkitPack(packDir);

  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false });
  engine.add(packDir);
  engine.createProfile("Daily");
  engine.addToProfile("Daily", "toolkit");
  for (const part of engine.parts("Daily")) {
    if ("hash" in part && part.hash) engine.allowPart(part.id, part.hash);
  }
  engine.on("Daily");

  const grokPlugin = path.join(homes.grok, "plugins", "pd-daily");
  assert.ok(fs.existsSync(grokPlugin), "Grok Build plugin written");
  // Modify the plugin by hand so Restore refuses both the config.toml entry and folder removal.
  fs.writeFileSync(path.join(grokPlugin, "handwritten.txt"), "keep me\n");

  let detail: RestoreLeftoverDetail | undefined;
  engine.restore(true, { leftovers: (value) => { detail = value; } });
  assert.ok(detail, "structured leftovers returned for modified Grok plugin");
  const grokRow = detail.folders.find((item) => item.folder === grokPlugin);
  assert.ok(grokRow, JSON.stringify(detail.folders));
  assert.equal(grokRow.removable, false);
  assert.doesNotMatch(grokRow.summary, /\b(?:remove|delete|reinstall)\b/i);
  assert.deepEqual(detail.other, [], `settings refusal must be associated with ${grokPlugin}, not duplicated in other: ${JSON.stringify(detail.other)}`);
  assert.ok(detail.details.some((line) => line.includes("config.toml") && line.includes(grokPlugin)));
  assert.ok(detail.details.some((line) => line.includes("Packdeck left") && line.includes(grokPlugin)));
});

// Intent: the summary names each leftover folder once (see the top of this file), and VISION.md's "failures are named, never
// guessed": Grok Build's settings can list a plugin that was never there, which its closed plugins folder hides.
test("with Grok Build's plugins folder closed, Restore's summary names that folder alone, and with part of one plugin closed, that plugin alone", { skip: readsEverything || passesThrough }, (t) => {
  for (const [shut, named] of [["plugins", "plugins"], ["plugins/pd-daily/skills", "plugins/pd-daily"]]) {
    const { home, homes, engine } = agentFolders(t);
    writeRestoreToolkitPack(path.join(home, "toolkit"));
    engine.add(path.join(home, "toolkit"));
    engine.createProfile("Daily");
    engine.addToProfile("Daily", "toolkit");
    const settings = path.join(homes.claude, "settings.json");
    fs.writeFileSync(settings, JSON.stringify({ ...JSON.parse(fs.readFileSync(settings, "utf8")), enabledPlugins: { "pd-retired@packdeck": true } }));
    engine.on("Daily");
    const plugins = path.join(homes.grok, "plugins");
    assert.ok(fs.existsSync(path.join(plugins, "pd-daily", "skills")), "Packdeck published the profile's plugin");
    assert.ok(!fs.existsSync(path.join(plugins, "pd-retired")), "the listed plugin was never there");
    assert.match(fs.readFileSync(path.join(homes.grok, "config.toml"), "utf8"), /"pd-retired"/);
    closed([path.join(homes.grok, shut)], () => {
      let detail: RestoreLeftoverDetail | undefined;
      engine.restore(true, { leftovers: (value) => { detail = value; } });
      assert.ok(detail, shut);
      assert.deepEqual(detail.folders.map((item) => item.folder), [path.join(homes.grok, named)], JSON.stringify(detail.folders));
      assert.equal(detail.headline, "Restored settings, with 1 leftover folder.", JSON.stringify(detail.other));
      assert.equal(detail.folders[0].removable, false);
      const left = detail.details.filter((line) => line.includes("could not open") && line.includes(path.join(homes.grok, shut)));
      assert.ok(left.some((line) => line.includes("it left pd-daily in")), detail.details.join("\n"));
      assert.equal(left.some((line) => line.includes("it left pd-retired in")), shut === "plugins", detail.details.join("\n"));
    });
  }
});

// A refused orphan used to cause a disk lookup against every ancestor of every unrelated part.
test("Restore compares unrelated orphan folders once per audit, not once per part", (t) => {
  const { homes, dailyCopy } = openLeftoverScratch(t, { blockedSkill: false });
  const rows = activeCopies(homes.packdeck, homes, []).filter((item) => item.copy === dailyCopy);
  assert.ok(rows.length > 1);
  const plugins = path.join(homes.packdeck, "generated", "marketplace", "plugins");
  const orphans = ["pd-writing", "pd-planning", "pd-research"].map((name) => path.join(plugins, name));
  for (const folder of orphans) {
    fs.mkdirSync(folder);
    fs.writeFileSync(path.join(folder, "personal.md"), "My release checklist\n");
  }
  const look = t.mock.method(fs, "lstatSync");
  const lines = restoreLines(rows, orphans, []);
  const orphanLooks = look.mock.calls.filter(({ arguments: [file] }) => orphans.includes(String(file)));
  t.mock.restoreAll();
  assert.equal(orphanLooks.length, orphans.length);
  assert.equal(lines.length, rows.length);
  for (const line of lines) assert.match(line, /remove it to take it out/);
});

// Restore's copy audit can run before the install journals are processed, or without a journal at all.
for (const early of [false, true]) test(`audit never recommends removing an unowned generated folder, Grok plugin or replaced Codex copy ${early ? "on early failure" : "on completion"}`, (t) => {
  const scratch = openLeftoverScratch(t, { blockedSkill: false });
  const { engine, homes, dailyCopy } = scratch;
  const personal = path.join(homes.packdeck, "generated", "marketplace", "plugins", "personal");
  fs.mkdirSync(personal);
  fs.writeFileSync(path.join(personal, ".mcp.json"), JSON.stringify({ mcpServers: { notes: { command: "my-notes" } } }));
  const grok = path.join(homes.grok, "plugins", "pd-daily");
  fs.cpSync(path.join(dailyCopy, "hooks"), path.join(grok, "hooks"), { recursive: true });
  const codex = replaceCodexCopy(scratch);
  if (early) {
    const read = fs.readFileSync;
    let stopped = false;
    t.mock.method(fs, "readFileSync", (...args: Parameters<typeof read>) => {
      if (!stopped && path.basename(String(args[0])) === "pack.json") {
        stopped = true;
        throw Object.assign(new Error("cannot read pack record"), { code: "EIO" });
      }
      return read(...args);
    });
  }
  let result: unknown;
  try {
    engine.restore(true, { leftovers: (value) => { result = value; } });
    assert.ok(!early, "the unreadable pack record stops Restore before agent cleanup");
  } catch (error) {
    if (!early || !(error instanceof Error) || !("detail" in error)) throw error;
    assert.match(error.message, /cannot read pack record/);
    result = error.detail;
  }
  assert.ok(isRestoreLeftoverDetail(result));
  for (const folder of [personal, grok, codex]) {
    const row = result.folders.find((item) => item.folder === folder);
    assert.ok(row, `names ${folder}`);
    assert.equal(row.removable, false);
    const lines = result.details.filter((line) => line.includes(folder));
    assert.ok(lines.some((line) => line.includes(folder === personal ? ".mcp.json" : "hooks.json")), lines.join("\n"));
    assert.doesNotMatch([row.summary, ...lines].join("\n"), /\b(?:remove|delete|reinstall)\b/i);
  }
});

test("a closed agent folder alone keeps the Restore result available", { skip: readsEverything || passesThrough }, (t) => {
  const { homes, engine } = agentFolders(t);
  closed([homes.claude], () => {
    const { leftovers } = createPanelRequests(engine)["packdeck.restore"]({});
    assert.ok(leftovers);
    assert.deepEqual(leftovers.folders.map((item) => item.folder), [homes.claude]);
    assert.deepEqual(leftovers.other, []);
    assert.ok(leftovers.details.some((line) => line.includes(homes.claude) && line.includes("run Restore again")));
  });
});

// Intent: Restore for one agent, or for what is switched off, says what it put back and names no folder it had no need of.
test("a scoped Restore counts only the closed folders it needed, in its own words", { skip: readsEverything || passesThrough }, (t) => {
  const { homes, engine } = agentFolders(t);
  engine.toggleHook(engine.hooks().find((hook) => hook.command === "npm run lint")!.id, false);
  const restore = (scope: RestoreScope) => createPanelRequests(engine)["packdeck.restore"]({ scope }).leftovers;
  closed([homes.claude, homes.codex], () => {
    for (const [scope, done, folder, unread, other] of [
      [{ kind: "agent", agent: "codex" }, "Restored Codex", homes.codex, homes.claude, 0],
      [{ kind: "agent", agent: "claude" }, "Restored Claude Code", homes.claude, homes.codex, 0],
      [{ kind: "switched-off" }, "Returned switched-off items", homes.claude, homes.codex, 1],
    ] as const) {
      const left = restore(scope);
      assert.ok(left, done);
      assert.equal(left.headline, `${done}, with 1 leftover folder${other ? " and 1 other notice" : ""}.`, JSON.stringify(left));
      assert.deepEqual(left.folders.map((item) => item.folder), [folder]);
      assert.ok(left.details.some((line) => line.includes(folder) && line.includes("run Restore again")), left.details.join("\n"));
      assert.ok(!left.details.some((line) => line.includes(unread)), left.details.join("\n"));
      const more = appendRestoreOther(left, ["Packdeck could not save its receipt"]);
      assert.equal(more.headline, `${done}, with 1 leftover folder and ${other ? "2 other notices" : "1 other notice"}.`);
    }
    assert.equal(restore({ kind: "agent", agent: "cursor" }), undefined);
  });
});

// Intent: Restore for one agent leaves every yes in place (the approved scopes), so what it leaves behind is never said to
// be without one.
test("one-agent Restore names an old plugin copy without calling its approved parts unapproved", (t) => {
  const { engine, homes, dailyCopy } = openLeftoverScratch(t, { blockedSkill: false });
  const approvals = path.join(homes.packdeck, "approvals.json");
  const before = fs.readFileSync(approvals, "utf8");
  const { leftovers, effects } = createPanelRequests(engine)["packdeck.restore"]({ scope: { kind: "agent", agent: "claude" } });
  assert.equal(fs.readFileSync(approvals, "utf8"), before);
  assert.ok(leftovers);
  assert.deepEqual(leftovers.folders.map(({ folder, summary }) => ({ folder, summary })), [{
    folder: dailyCopy,
    summary: "Claude Code kept this old plugin copy, still holding hooks or tool servers; you can remove this folder or delete the cache folder.",
  }]);
  const hook = `hook on PreToolUse is still in ${path.join(dailyCopy, "hooks", "hooks.json")}; remove that copy to take it out`;
  assert.ok(leftovers.details.includes(hook), leftovers.details.join("\n"));
  assert.doesNotMatch([...leftovers.details, ...effects].join("\n"), /current yes|no verified plugin/);
});

// Intent: as above. The command Restore gives for trying again keeps to the one agent, since packdeck restore alone restores
// every agent, turns profiles off and takes back every yes.
test("one-agent Restore that could not check its plugins names the command for that agent alone", { skip: readsEverything || passesThrough }, (t) => {
  for (const [agent, place, spoil] of [
    ["claude", "plugins", denyRead],
    ["claude", "plugins/installed_plugins.json", (file: string) => { fs.writeFileSync(file, "["); }],
    ["claude", "plugins/known_marketplaces.json", (file: string) => { fs.writeFileSync(file, "["); }],
    ["codex", "plugins", denyRead],
    ["codex", "plugins/cache/packdeck/pd-daily", (folder: string) => {
      fs.renameSync(folder, `${folder}-moved`);
      fs.symlinkSync(`${folder}-moved`, folder, "junction");
    }],
  ] as const) {
    const { engine, homes } = openLeftoverScratch(t, { blockedSkill: false });
    const approvals = path.join(homes.packdeck, "approvals.json");
    const before = fs.readFileSync(approvals, "utf8");
    const target = path.join(homes[agent], place);
    const reopen = spoil(target);
    let said: string;
    try {
      said = engine.restore(true, { scope: { kind: "agent", agent } }).join("\n");
    } finally {
      reopen?.();
    }
    assert.deepEqual([...new Set(said.match(/packdeck restore(?: --[a-z-]+ [a-z]+)?/g))], [`packdeck restore --agent ${agent}`], `${target}: ${said}`);
    assert.ok(!said.includes(homes[agent === "claude" ? "codex" : "claude"]), said);
    assert.equal(fs.readFileSync(approvals, "utf8"), before);
  }
});

// Intent: as above, when a full disk stops the Restore partway.
test("one-agent Restore that stops partway names what it left and takes back no yes", (t) => {
  const { engine, homes, dailyCopy } = openLeftoverScratch(t, { blockedSkill: false });
  writeSkillFolder(path.join(homes.claude, "skills"), "draft-notes");
  engine.toggleInstalledSkill({ packId: "installed:claude", relativePath: "draft-notes", harness: "claude", enabled: false });
  const approvals = path.join(homes.packdeck, "approvals.json");
  const before = fs.readFileSync(approvals, "utf8");
  const rename = fs.renameSync;
  t.mock.method(fs, "renameSync", (...args: Parameters<typeof rename>) => {
    if (path.basename(String(args[1])) === "state.json") throw Object.assign(new Error("no space left on device"), { code: "ENOSPC" });
    return rename(...args);
  });
  assert.throws(() => engine.restore(true, { scope: { kind: "agent", agent: "claude" } }), (error: Error & { detail?: unknown }) => {
    assert.match(error.message, /^no space left on device/);
    assert.ok(isRestoreLeftoverDetail(error.detail));
    assert.equal(error.detail.headline, "no space left on device");
    assert.deepEqual(error.detail.folders.map((item) => item.folder), [dailyCopy]);
    assert.doesNotMatch([error.message, ...error.detail.details].join("\n"), /every yes|current yes/);
    return true;
  });
  assert.equal(fs.readFileSync(approvals, "utf8"), before);
});

test("a foreign Antigravity copy with no unexpected parts is named from its settings refusal", (t) => {
  const { homes, engine } = agentFolders(t);
  engine.createProfile("Daily");
  engine.on("Daily");
  const copy = path.join(homes.gemini, "plugins", "pd-daily");
  fs.mkdirSync(copy, { recursive: true });
  fs.writeFileSync(path.join(copy, "notes.txt"), "personal notes\n");
  const { leftovers } = createPanelRequests(engine)["packdeck.restore"]({});
  assert.ok(leftovers);
  assert.deepEqual(leftovers.folders.map((item) => item.folder), [copy]);
  assert.deepEqual(leftovers.other, []);
  assert.ok(leftovers.details.some((line) => line.includes(copy) && line.includes("not the one Packdeck installed")));
});

// Intent: a damaged record of switched-off files does not stop Restore, which names it beside what else stayed behind.
test("a blocked skill stays in the summary and Full details when the later command record is unreadable", (t) => {
  const { engine, homes, mineDir } = openLeftoverScratch(t);
  fs.writeFileSync(path.join(homes.packdeck, "disabled", "entities.json"), "[");
  assert.throws(() => engine.restore(true), (error) => {
    assert.ok(error instanceof Error && "detail" in error && isRestoreLeftoverDetail(error.detail));
    assert.match(error.message, /^Restored settings, but 1 quarantined folder\(s\) stayed in disabled: /);
    assert.ok(error.detail.folders.some((item) => item.folder === mineDir && !item.removable));
    assert.ok(error.detail.details.some((line) => line.includes(mineDir!) && line.includes("already exists")));
    for (const lines of [error.detail.other, error.detail.details]) assert.equal(lines.filter((line) => line.includes("disabled/entities.json is not valid JSON")).length, 1);
    return true;
  });
});

test("a part record and a named server reference alone do not claim a hook or server without approval", (t) => {
  const { engine, dailyCopy } = openLeftoverScratch(t, { blockedSkill: false });
  for (const name of fs.readdirSync(dailyCopy)) {
    if (name !== ".packdeck-parts.json") fs.rmSync(path.join(dailyCopy, name), { recursive: true });
  }
  const agent = path.join(dailyCopy, "agents", "release.md");
  fs.mkdirSync(path.dirname(agent));
  fs.writeFileSync(agent, '---\nmcpServers: ["github"]\n---\nPrepare a release.\n');
  const { leftovers } = createPanelRequests(engine)["packdeck.restore"]({});
  assert.ok(leftovers);
  assert.ok(leftovers.details.some((line) => line.includes("tool server reference github")));
  assert.ok(leftovers.details.some((line) => line.includes(`is still in ${dailyCopy};`)));
  const row = leftovers.folders.find((item) => item.folder === dailyCopy);
  assert.ok(row);
  assert.doesNotMatch(row.summary, /hooks or tool servers/);
});

test("a blocked quarantined command Markdown file is counted as a leftover file, not a folder", (t) => {
  const root = fs.realpathSync.native(scratchFolder(t, "packdeck-restore-file-"));
  const homes = homesFromEnv(fileOnlyEnv(root), root);
  const cmdFile = path.join(homes.claude, "commands", "ship.md");
  fs.mkdirSync(path.dirname(cmdFile), { recursive: true });
  fs.writeFileSync(cmdFile, "---\ndescription: Ship it.\n---\n\nShip.\n");
  ensureClaudeSettings(homes.claude);

  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false });
  const cmd = engine.commands().find((item) => item.name === "ship");
  assert.ok(cmd, "command discovered");
  engine.toggleCommand(cmd.id, false);
  // Put a replacement file at the original command path so Restore cannot put it back.
  fs.writeFileSync(cmdFile, "---\ndescription: Replacement.\n---\n\nKeep me.\n");

  let detail: RestoreLeftoverDetail | undefined;
  engine.restore(true, { leftovers: (value) => { detail = value; } });
  assert.ok(detail, "structured leftovers returned for blocked command file");
  assert.equal(detail.headline, "Restored settings, with 1 leftover file.");
  assert.equal(detail.folders.length, 1);
  assert.equal(detail.folders[0].folder, cmdFile);
  assert.equal(detail.folders[0].isFile, true);
  assert.equal(detail.folders[0].removable, false);
  assert.match(detail.folders[0].summary, /^Command ship stayed switched off \(something else is already there\)\.$/);
});

test("non-folder notices stay in other and details alongside deduplicated leftover folders", (t) => {
  const { engine, refused, mineDir, dailyCopy } = openLeftoverScratch(t);
  refused.agent = "claude";
  let thrown: (Error & { detail?: unknown }) | undefined;
  try {
    engine.restore(true);
  } catch (error) {
    thrown = error as Error & { detail?: unknown };
  }
  assert.ok(thrown && isRestoreLeftoverDetail(thrown.detail));
  const detail = thrown.detail;
  assert.match(detail.headline, /^Restored settings, with 2 leftover folders and \d+ other notices?\.$/);
  assert.equal(detail.folders.length, 2, JSON.stringify(detail.folders));
  const byFolder = new Map(detail.folders.map((item) => [item.folder, item]));
  assert.equal(byFolder.get(mineDir!)?.removable, false);
  assert.equal(byFolder.get(dailyCopy)?.removable, true);
  assert.ok(detail.other.some((line) => line.includes("Claude Code still lists pd-daily@packdeck")), JSON.stringify(detail.other));
  assert.ok(detail.details.some((line) => line.includes("Claude Code still lists pd-daily@packdeck")));
});

test("late recovery notices drained by lockedFor are included in error.detail other and details", (t) => {
  const { engine, homes } = openLeftoverScratch(t);
  const plugin = path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-daily");
  const ledger = path.join(homes.packdeck, "approvals.json");
  const firstPart = engine.parts("Daily").find((part) => "hash" in part && part.hash);
  assert.ok(firstPart, "approved part present");
  const blocked = { ledger: true, rebuild: true };
  const rename = fs.renameSync;
  t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
    if (blocked.ledger && String(to) === ledger && path.basename(String(from)).startsWith(".plugin-backup-")) {
      throw new Error("simulated ledger rollback failure");
    }
    if (!blocked.ledger && blocked.rebuild && String(to).startsWith(plugin)) {
      throw new Error("simulated rebuild failure");
    }
    return rename(from, to);
  });
  assert.throws(() => withPluginWrites(homes.packdeck, () => {
    const next = path.join(homes.packdeck, "next-plugin");
    fs.cpSync(plugin, next, { recursive: true });
    replacePluginPath(plugin, next, { expected: writeDigest(plugin) });
    const empty = path.join(homes.packdeck, "next-ledger.json");
    fs.writeFileSync(empty, JSON.stringify({ version: 1, approvals: [] }, null, 2) + "\n");
    replacePluginPath(ledger, empty, { expected: writeDigest(ledger) });
    throw new Error("simulated mid-write crash");
  }));
  engine.denyPart(firstPart.id);
  blocked.ledger = false;
  assert.throws(() => engine.createProfile("Other"), /simulated rebuild failure/);
  assert.equal(fs.existsSync(plugin), false, "plugin withheld while rebuild is owed");
  // Place a foreign folder at the withheld plugin path so recovery leaves it alone and records a note.
  fs.mkdirSync(plugin, { recursive: true });
  fs.writeFileSync(path.join(plugin, "foreign.txt"), "keep me\n");
  blocked.rebuild = false;
  t.mock.restoreAll();

  let thrown: (Error & { detail?: unknown }) | undefined;
  try {
    engine.restore(true);
  } catch (error) {
    thrown = error as Error & { detail?: unknown };
  }
  assert.ok(thrown && isRestoreLeftoverDetail(thrown.detail), "Restore throws with structured detail");
  assert.match(thrown.message, /After finishing an interrupted plugin write:/);
  assert.ok(thrown.detail.other.some((line) => line.includes("After finishing an interrupted plugin write:")), JSON.stringify(thrown.detail.other));
  assert.ok(thrown.detail.details.some((line) => line.includes("After finishing an interrupted plugin write:")), JSON.stringify(thrown.detail.details));
});

test("mid-restore failure with leftover notices preserves the failure headline and deduplicated folders", (t) => {
  const { engine, cacheDir, dailyCopy } = openLeftoverScratch(t, {
    wrapRunner: (base, homes) => ({
      run(command: string, args: string[]) {
        const res = base.run(command, args);
        if (command === "claude" && args[0] === "plugin" && args[1] === "uninstall") {
          const profilesFile = path.join(homes.packdeck, "profiles.json");
          fs.writeFileSync(profilesFile, fs.readFileSync(profilesFile, "utf8") + "\n");
        }
        return res;
      },
    }),
  });
  let thrown: (Error & { detail?: unknown }) | undefined;
  try {
    engine.restore(true);
  } catch (error) {
    thrown = error as Error & { detail?: unknown };
  }
  assert.ok(thrown, "Restore throws when profiles changed mid-restore");
  assert.match(thrown.message, /its profiles changed while Restore ran/);
  assert.ok(isRestoreLeftoverDetail(thrown.detail));
  const detail = thrown.detail;
  assert.match(detail.headline, /its profiles changed while Restore ran$/);
  assert.equal(detail.folders.length, 1, JSON.stringify(detail.folders));
  assert.equal(detail.folders[0].folder, dailyCopy);
  assert.equal(detail.folders[0].parent, cacheDir);
  assert.equal(detail.folders[0].removable, true);
  assert.ok(detail.details.length >= 20);
});
