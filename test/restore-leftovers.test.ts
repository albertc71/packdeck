import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { openEngine } from "../src/engine.ts";
import { homesFromEnv } from "../src/paths.ts";
import { isRestoreLeftoverDetail, summarizeRestoreLeftovers, type RestoreLeftoverDetail, type RestoreLeftoverEntry, type RestoreLeftoverKind } from "../src/restore-leftovers.ts";
import { fileOnlyEnv } from "./agent-env.ts";
import { scratchFolder } from "./scratch-folder.ts";

// Intent (PACK-1473): when Restore finishes with leftovers, the Restore window shows one short summary with each
// leftover folder named once, keeping the title and buttons readable, and the full detail stays available, without
// ever advising removal of an unverified, unfinished, kept, Antigravity, Grok, or blocked folder (VISION.md).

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

const REMOVABLE_KINDS: ReadonlySet<RestoreLeftoverKind> = new Set(["claude-cache", "removable-copy"]);

function normKey(folder: string): string {
  const trimmed = folder === "/" || folder === "\\"
    ? folder
    : /^[A-Za-z]:[\\/]+$/.test(folder)
      ? folder.slice(0, 3)
      : folder.replace(/[\\/]+$/, "");
  return trimmed.replace(/\\/g, "/");
}

function isStrictChild(child: string, parent: string): boolean {
  if (child.length <= parent.length) return false;
  if (parent === "/" || /^[A-Za-z]:\/$/.test(parent)) return child.startsWith(parent);
  return child.startsWith(`${parent}/`);
}

// Independent oracle derived directly from the two rules, never sharing code with summarizeRestoreLeftovers.
function assertRulesHold(entries: readonly RestoreLeftoverEntry[], details: readonly string[], label: string): RestoreLeftoverDetail {
  const result = summarizeRestoreLeftovers({ entries, details });
  assert.equal(isRestoreLeftoverDetail(result), true, `${label}: valid shape`);

  // Rule 1a: every emitted folder appears at most once.
  const emittedKeys = result.folders.map((item) => normKey(item.folder));
  assert.equal(new Set(emittedKeys).size, emittedKeys.length, `${label}: duplicate folder in ${emittedKeys}`);

  // Rule 1b: every input folder is either emitted directly or is a strict child of a clean removable claude-cache folder that is emitted.
  const emittedSet = new Set(emittedKeys);
  const entryKeys = entries.map((entry) => ({ key: normKey(entry.folder), kind: entry.kind }));
  const unsafeAtOrInside = (key: string) =>
    entryKeys.some((entry) => (entry.key === key || isStrictChild(entry.key, key)) && !REMOVABLE_KINDS.has(entry.kind));
  const cleanClaudeParents = new Set(
    entryKeys.filter((entry) => entry.kind === "claude-cache" && !unsafeAtOrInside(entry.key)).map((entry) => entry.key),
  );
  for (const { key } of entryKeys) {
    const coveredByParent = [...cleanClaudeParents].some((parent) => isStrictChild(key, parent) && emittedSet.has(parent));
    assert.ok(emittedSet.has(key) || coveredByParent, `${label}: folder ${key} missing from summary`);
  }

  // Rule 1c: every distinct detail line stays available in details.
  for (const line of details) {
    assert.ok(result.details.includes(line), `${label}: detail line missing: ${line}`);
  }

  // Rule 2: removal/deletion advice is given if and only if no unsafe kind sits at or inside that folder.
  for (const item of result.folders) {
    const key = normKey(item.folder);
    const unsafe = unsafeAtOrInside(key);
    assert.equal(item.removable, !unsafe, `${label}: removable flag mismatch for ${item.folder}`);
    if (unsafe) {
      assert.doesNotMatch(item.summary, /\b(?:remove|delete|reinstall)\b/i, `${label}: unsafe removal wording for ${item.folder}: ${item.summary}`);
    } else {
      assert.match(item.summary, /\b(?:remove|delete)\b/i, `${label}: removable folder missing action for ${item.folder}: ${item.summary}`);
    }
  }
  return result;
}

// Formal verification (bounded check):
// Rule 1: For any combination of Restore leftovers, the summary names each leftover folder once (grouping removable
// plugin copies inside a leftover Claude Code cache folder under that folder) and keeps every full notice in details.
// Rule 2: For any combination of Restore leftovers, the summary advises removing or deleting a folder only when every
// leftover recorded for it and inside it is a removable plugin copy or Claude Code's empty-install cache folder, never
// when any unverified, unfinished, kept, Antigravity, Grok, or blocked item shares that folder or sits inside it.
test("bounded check: every subset of leftover kinds on one folder and every nested cache combination upholds both rules", () => {
  // Part A: all 2^10 - 1 = 1,023 non-empty subsets of all 10 leftover kinds on one folder, in both orders (2,046 cases).
  const oneFolder = "/demo/.claude/plugins/cache/packdeck/pd-daily/0.0.0";
  const makeEntry = (kind: RestoreLeftoverKind, folder: string): RestoreLeftoverEntry => ({
    kind,
    folder,
    ...(kind === "blocked-skill" || kind === "waiting-skill" ? { name: "mine", reason: `Cannot restore mine: ${folder} already exists` } : {}),
    ...(kind === "blocked-entity" ? { name: "agent reviewer", reason: `Cannot restore reviewer: ${folder} already exists` } : {}),
  });
  let singleCases = 0;
  for (let mask = 1; mask < (1 << ALL_KINDS.length); mask++) {
    const picked = ALL_KINDS.filter((_, bit) => (mask & (1 << bit)) !== 0);
    const forward = picked.map((kind) => makeEntry(kind, oneFolder));
    const details = picked.map((kind) => `detail:${kind}:${oneFolder}`);
    const first = assertRulesHold(forward, details, `single-fwd-${mask}`);
    const second = assertRulesHold([...forward].reverse(), details, `single-rev-${mask}`);
    assert.equal(first.folders.length, 1);
    assert.equal(first.folders[0].removable, second.folders[0].removable, `order invariance on mask ${mask}`);
    assert.equal(first.folders[0].summary, second.folders[0].summary, `summary order invariance on mask ${mask}`);
    singleCases += 2;
  }
  assert.equal(singleCases, 2046);

  // Part B: parent/child/sibling nesting across Claude Code cache, two child copies, and an external blocked skill (236 cases).
  const cache = "/demo/.claude/plugins/cache/packdeck";
  const childA = `${cache}/pd-daily/0.0.0`;
  const childB = `${cache}/pd-work/0.0.0`;
  const skill = "/demo/.cursor/skills/mine";
  const parentStates: RestoreLeftoverEntry[][] = [
    [],
    [{ kind: "claude-cache", folder: cache }],
    [{ kind: "claude-cache", folder: cache }, { kind: "unverified", folder: cache }],
  ];
  const childAStates: RestoreLeftoverEntry[][] = [
    [],
    [{ kind: "removable-copy", folder: childA }, { kind: "removable-copy", folder: childA }, { kind: "removable-copy", folder: childA }],
    [{ kind: "unverified", folder: childA }],
    [{ kind: "removable-copy", folder: childA }, { kind: "unverified", folder: childA }],
    [{ kind: "kept", folder: childA }],
  ];
  const childBStates: RestoreLeftoverEntry[][] = [
    [],
    [{ kind: "removable-copy", folder: childB }],
    [{ kind: "unfinished", folder: childB }],
    [{ kind: "antigravity-copy", folder: childB }],
  ];
  const skillStates: RestoreLeftoverEntry[][] = [
    [],
    [{ kind: "blocked-skill", folder: skill, name: "mine", reason: `Cannot restore mine: ${skill} already exists` }],
  ];

  let nestedCases = 0;
  for (const p of parentStates) {
    for (const a of childAStates) {
      for (const b of childBStates) {
        for (const s of skillStates) {
          const base = [...p, ...a, ...b, ...s];
          if (base.length === 0) continue;
          const details = base.map((entry, idx) => `notice-${idx}:${entry.kind}:${entry.folder}`);
          const parentFirst = assertRulesHold(base, details, `nested-pf-${nestedCases}`);
          const childFirst = assertRulesHold([...a, ...b, ...s, ...p], details, `nested-cf-${nestedCases}`);
          // Folding and safety flags must agree regardless of arrival order.
          assert.deepEqual(
            new Map(parentFirst.folders.map((f) => [f.folder, { removable: f.removable, summary: f.summary }])),
            new Map(childFirst.folders.map((f) => [f.folder, { removable: f.removable, summary: f.summary }])),
          );
          nestedCases += 2;
        }
      }
    }
  }
  assert.equal(nestedCases, 238);
});

test("Windows backslash and trailing-separator paths collapse cleanly under a Claude Code cache parent", () => {
  const cache = "C:\\Users\\demo\\.claude\\plugins\\cache\\packdeck\\";
  const child = "C:\\Users\\demo\\.claude\\plugins\\cache\\packdeck\\pd-daily\\0.0.0";
  const result = assertRulesHold(
    [
      { kind: "claude-cache", folder: cache },
      { kind: "removable-copy", folder: child },
      { kind: "removable-copy", folder: child },
    ],
    ["cache notice", "part 1", "part 2"],
    "windows-paths",
  );
  assert.equal(result.folders.length, 1);
  assert.equal(result.folders[0].folder, "C:\\Users\\demo\\.claude\\plugins\\cache\\packdeck");
  assert.equal(result.folders[0].removable, true);
  assert.match(result.folders[0].summary, /still holding hooks or tool servers/);
});

// Stand-in for Claude Code's plugin commands that leaves cache/packdeck copies behind on uninstall,
// matching Claude Code 2.1.358 when no other plugin remains installed (or when another plugin stays installed).
function claudeRunner(claudeHome: string, keepExtraPlugin = false) {
  const pluginsDir = path.join(claudeHome, "plugins");
  const installedFile = path.join(pluginsDir, "installed_plugins.json");
  const marketsFile = path.join(pluginsDir, "known_marketplaces.json");
  return {
    run(command: string, args: string[]) {
      if (command !== "claude") return { code: 0, stdout: "", stderr: "" };
      if (args[0] === "plugin" && args[1] === "marketplace" && args[2] === "add") {
        const mkt = args[3];
        fs.mkdirSync(pluginsDir, { recursive: true });
        let data: Record<string, unknown> = {};
        try { data = JSON.parse(fs.readFileSync(marketsFile, "utf8")); } catch { /* fresh */ }
        data.packdeck = { source: { source: "directory", path: mkt }, installLocation: mkt };
        fs.writeFileSync(marketsFile, JSON.stringify(data, null, 2) + "\n");
        return { code: 0, stdout: "", stderr: "" };
      }
      if (args[0] === "plugin" && args[1] === "install") {
        const slug = args[2];
        const mkt = args[args.indexOf("--marketplace") + 1];
        const id = slug.includes("@") ? slug : `${slug}@packdeck`;
        const bare = id.split("@")[0];
        const src = path.join(mkt, "plugins", bare);
        const dest = path.join(pluginsDir, "cache", "packdeck", bare, "0.0.0");
        fs.rmSync(dest, { recursive: true, force: true });
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.cpSync(src, dest, { recursive: true });
        let data: { version: number; plugins: Record<string, unknown[]> } = { version: 2, plugins: {} };
        try { data = JSON.parse(fs.readFileSync(installedFile, "utf8")); } catch { /* fresh */ }
        data.plugins[id] = [{ scope: "user", installPath: dest, version: "0.0.0" }];
        if (keepExtraPlugin) data.plugins["other@official"] = [{ scope: "user", installPath: path.join(pluginsDir, "cache", "other"), version: "1.0.0" }];
        fs.writeFileSync(installedFile, JSON.stringify(data, null, 2) + "\n");
        return { code: 0, stdout: "", stderr: "" };
      }
      if (args[0] === "plugin" && args[1] === "uninstall") {
        const id = args[2];
        if (fs.existsSync(installedFile)) {
          const data = JSON.parse(fs.readFileSync(installedFile, "utf8")) as { version: number; plugins?: Record<string, unknown[]> };
          if (data.plugins) delete data.plugins[id];
          fs.writeFileSync(installedFile, JSON.stringify(data, null, 2) + "\n");
        }
        return { code: 0, stdout: "", stderr: "" };
      }
      return { code: 0, stdout: "", stderr: "" };
    },
  };
}

function scratchWithPartsAndBlockedSkill(t: TestContext, { keepExtraPlugin = false, unverifiedInsideCache = false } = {}) {
  const root = fs.realpathSync.native(scratchFolder(t, "packdeck-restore-leftovers-"));
  const homes = homesFromEnv(fileOnlyEnv(root), root);
  fs.mkdirSync(homes.claude, { recursive: true });
  fs.mkdirSync(homes.codex, { recursive: true });
  fs.writeFileSync(path.join(homes.claude, "settings.json"), JSON.stringify({
    hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "echo own" }] }] },
  }, null, 2) + "\n");

  const packDir = path.join(root, "toolkit");
  const files: Record<string, string> = {
    ".claude-plugin/plugin.json": JSON.stringify({ name: "toolkit", version: "1.0.0" }),
    "skills/review-pr/SKILL.md": "---\nname: review-pr\ndescription: Reviews pull requests.\n---\n\nCheck the diff.\n",
    "hooks/hooks.json": JSON.stringify({
      hooks: {
        PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: 'node "${CLAUDE_PLUGIN_ROOT}/hooks/guard.js"' }] }],
        PostToolUse: [{ matcher: "Edit|Write", hooks: [{ type: "command", command: 'node "${CLAUDE_PLUGIN_ROOT}/hooks/format.js"' }] }],
      },
    }, null, 2),
    "hooks/guard.js": "process.exit(0);\n",
    "hooks/format.js": "process.exit(0);\n",
    ".mcp.json": JSON.stringify({
      mcpServers: {
        notes: { command: "node", args: ["${CLAUDE_PLUGIN_ROOT}/servers/notes.js"] },
        docs: { url: "https://docs.example.invalid/mcp" },
      },
    }, null, 2),
    "servers/notes.js": "process.stdin.resume();\n",
  };
  for (const [rel, text] of Object.entries(files)) {
    const full = path.join(packDir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, text);
  }

  const mineDir = path.join(homes.cursor!, "skills", "mine");
  fs.mkdirSync(mineDir, { recursive: true });
  fs.writeFileSync(path.join(mineDir, "SKILL.md"), "---\nname: mine\ndescription: My skill.\n---\n\nMine.\n");

  const engine = openEngine({
    home: homes.packdeck,
    homes,
    allowRoots: [root],
    registerWithCli: true,
    runner: claudeRunner(homes.claude, keepExtraPlugin),
  });
  engine.add(packDir);
  engine.createProfile("Daily");
  engine.addToProfile("Daily", "toolkit");
  for (const part of engine.parts("Daily")) {
    if ("hash" in part && part.hash) engine.allowPart(part.id, part.hash);
  }
  engine.on("Daily");

  const mine = engine.installed().find((item) => item.name === "mine");
  assert.ok(mine, "installed skill mine discovered");
  engine.toggleInstalledSkill({ packId: mine.packId, relativePath: mine.relativePath, enabled: false });
  fs.mkdirSync(mineDir, { recursive: true });
  fs.writeFileSync(path.join(mineDir, "SKILL.md"), "---\nname: mine\ndescription: Replacement.\n---\n\nKeep me.\n");

  const cacheDir = path.join(homes.claude, "plugins", "cache", "packdeck");
  const copyDir = path.join(cacheDir, "pd-daily", "0.0.0");
  assert.ok(fs.existsSync(copyDir), "Claude Code cache copy created by stand-in");
  let linkedCopy: string | undefined;
  if (unverifiedInsideCache) {
    linkedCopy = path.join(cacheDir, "linked-copy");
    fs.symlinkSync(packDir, linkedCopy, process.platform === "win32" ? "junction" : "dir");
  }
  return { root, homes, engine, mineDir, cacheDir, copyDir, linkedCopy };
}

test("engine.restore attaches a deduplicated leftover summary while keeping full error.message and all verbatim notices", (t) => {
  const { engine, mineDir, cacheDir } = scratchWithPartsAndBlockedSkill(t);
  let thrown: (Error & { detail?: unknown }) | undefined;
  try {
    engine.restore(true);
  } catch (error) {
    thrown = error as Error & { detail?: unknown };
  }
  assert.ok(thrown, "Restore throws when a quarantined folder stayed in disabled");
  // Existing message contract stays intact for CLI and existing callers.
  assert.match(thrown.message, /Restored settings, but 1 quarantined folder\(s\) stayed in disabled: mine \(/);
  assert.match(thrown.message, /Packdeck has no verified plugin to replace that copy with/);

  assert.ok(isRestoreLeftoverDetail(thrown.detail), "structured detail attached");
  const detail = thrown.detail;
  assert.equal(detail.headline, "Restored settings, with 2 leftover folders.");
  assert.deepEqual(detail.other, []);
  assert.equal(detail.folders.length, 2, `each leftover folder named once: ${JSON.stringify(detail.folders)}`);
  const byFolder = new Map(detail.folders.map((item) => [item.folder, item]));
  assert.equal(byFolder.get(mineDir)?.removable, false);
  assert.match(byFolder.get(mineDir)?.summary ?? "", /Skill mine stayed switched off \(something else is already there\)\./);
  assert.equal(byFolder.get(cacheDir)?.removable, true);
  assert.match(byFolder.get(cacheDir)?.summary ?? "", /Claude Code kept Packdeck's old plugin copies here.*you can delete this folder/);
  assert.ok(detail.details.length >= 20, `expected >= 20 full notices, got ${detail.details.length}`);
  assert.ok(detail.details.some((line) => line.includes(mineDir) && line.includes("already exists")));
  assert.ok(detail.details.some((line) => line.includes("Claude Code clears old plugin copies") && line.includes(cacheDir)));
  assert.ok(detail.details.some((line) => line.includes("hooks.json") && line.includes("Packdeck has no verified plugin")));
  assert.ok(detail.details.some((line) => line.includes(".mcp.json") && line.includes("Packdeck has no verified plugin")));
});

test("when Claude Code keeps another plugin installed, Restore names the leftover copy folder once without a parent cache notice", (t) => {
  const { engine, mineDir, cacheDir, copyDir } = scratchWithPartsAndBlockedSkill(t, { keepExtraPlugin: true });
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
  assert.equal(byFolder.get(copyDir)?.removable, true);
  assert.match(byFolder.get(copyDir)?.summary ?? "", /remove this folder to take them out/);
  assert.equal(byFolder.get(mineDir)?.removable, false);
  assert.ok(detail.details.length >= 19);
});

test("an unverified link inside Claude Code's cache blocks deletion advice on the cache folder and names the link without removal advice", (t) => {
  const { engine, mineDir, cacheDir, copyDir, linkedCopy } = scratchWithPartsAndBlockedSkill(t, { unverifiedInsideCache: true });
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
  for (const unsafeFolder of [mineDir, cacheDir, linkedCopy!]) {
    const entry = byFolder.get(unsafeFolder);
    assert.ok(entry, `missing folder ${unsafeFolder}`);
    assert.equal(entry.removable, false, `${unsafeFolder} must not be removable`);
    assert.doesNotMatch(entry.summary, /\b(?:remove|delete|reinstall)\b/i, `${unsafeFolder}: ${entry.summary}`);
  }
  assert.equal(byFolder.get(copyDir)?.removable, true, "plain sibling copy keeps its removal advice");
});

test("non-folder notices stay in other and details alongside deduplicated leftover folders", (t) => {
  const { root, homes, engine, mineDir, copyDir } = scratchWithPartsAndBlockedSkill(t);
  // Make Claude's uninstall command fail so Claude Code still lists pd-daily@packdeck (a non-folder notice),
  // while leaving the cache copy behind for stillActive to audit.
  const failingEngine = openEngine({
    home: homes.packdeck,
    homes,
    allowRoots: [root],
    registerWithCli: true,
    runner: {
      run(command: string, args: string[]) {
        if (command === "claude" && args[0] === "plugin" && args[1] === "uninstall") {
          return { code: 1, stdout: "", stderr: "simulated uninstall failure" };
        }
        return { code: 0, stdout: "", stderr: "" };
      },
    },
  });
  // Keep engine variable used so TS stays clean.
  assert.ok(engine);
  let thrown: (Error & { detail?: unknown }) | undefined;
  try {
    failingEngine.restore(true);
  } catch (error) {
    thrown = error as Error & { detail?: unknown };
  }
  assert.ok(thrown && isRestoreLeftoverDetail(thrown.detail));
  const detail = thrown.detail;
  assert.match(detail.headline, /^Restored settings, with 2 leftover folders and \d+ other notices?\.$/);
  assert.equal(detail.folders.length, 2, JSON.stringify(detail.folders));
  const byFolder = new Map(detail.folders.map((item) => [item.folder, item]));
  assert.equal(byFolder.get(mineDir)?.removable, false);
  assert.equal(byFolder.get(copyDir)?.removable, true);
  assert.ok(detail.other.some((line) => line.includes("Claude Code still lists pd-daily@packdeck")), JSON.stringify(detail.other));
  assert.ok(detail.details.some((line) => line.includes("Claude Code still lists pd-daily@packdeck")));
  assert.ok(detail.details.length >= 21);
});

test("mid-restore failure with leftover notices preserves the failure headline and deduplicated folders", (t) => {
  const { root, homes, cacheDir } = scratchWithPartsAndBlockedSkill(t);
  const profilesFile = path.join(homes.packdeck, "profiles.json");
  const baseRunner = claudeRunner(homes.claude);
  // Modify profiles.json while Restore is uninstalling Claude's plugin, before saveProfiles checks profilesVersion.
  const failingEngine = openEngine({
    home: homes.packdeck,
    homes,
    allowRoots: [root],
    registerWithCli: true,
    runner: {
      run(command: string, args: string[]) {
        const res = baseRunner.run(command, args);
        if (command === "claude" && args[0] === "plugin" && args[1] === "uninstall") {
          fs.writeFileSync(profilesFile, fs.readFileSync(profilesFile, "utf8") + "\n");
        }
        return res;
      },
    },
  });
  let thrown: (Error & { detail?: unknown }) | undefined;
  try {
    failingEngine.restore(true);
  } catch (error) {
    thrown = error as Error & { detail?: unknown };
  }
  assert.ok(thrown, "Restore throws when profiles changed mid-restore");
  assert.match(thrown.message, /its profiles changed while Restore ran/);
  assert.ok(isRestoreLeftoverDetail(thrown.detail));
  const detail = thrown.detail;
  assert.match(detail.headline, /its profiles changed while Restore ran$/);
  assert.equal(detail.folders.length, 1, JSON.stringify(detail.folders));
  assert.equal(detail.folders[0].folder, cacheDir);
  assert.equal(detail.folders[0].removable, true);
  assert.ok(detail.details.length >= 20);
});
