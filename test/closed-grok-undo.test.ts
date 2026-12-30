// Intent: a report that when a generated Grok Build plugin folder (such as ~/.grok/plugins/pd-daily), a folder or file inside
// it, or ~/.grok/plugins itself closes inside an open ~/.grok between applying a change set and pressing Undo, Undo must
// handle it cleanly by naming the unopened path instead of failing with a raw EACCES scandir error, while keeping
// Packdeck's ownership record and Grok's settings consistent and still refusing closed folders that Packdeck does not own.
// VISION.md: "When a file cannot be read or matched to Packdeck's record, Packdeck leaves it alone and says so."
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { agentName, reloadLine, HARNESSES } from "../src/harness-registry.ts";
import { SOURCE_LIMITS } from "../src/plugin-parts.ts";
import { type Operation } from "../src/plugins.ts";
import { loadProfiles, loadState } from "../src/store.ts";
import { tomlStringArrayItems } from "../src/toml-edit.ts";
import { fileOnlyEnv } from "./agent-env.ts";
import { agentFiles, agentFolders, closed, filesOf, inside, passesThrough } from "./agent-folders.ts";
import { tree } from "./build-draft-fixture.ts";
import { denyEntry, denyList, denyRead, readsEverything } from "./deny-read.ts";

const skip = readsEverything || passesThrough;
const GROK_NAME = agentName("grok");
const GROK_RELOAD = reloadLine(HARNESSES.find((spec) => spec.profile === "grok-copy")!);
const GROK_PLUGINS = ".grok/plugins";
const PD_DAILY = `${GROK_PLUGINS}/pd-daily`;
const PD_RELEASE = `${GROK_PLUGINS}/pd-release`;
const GROK_CONFIG = ".grok/config.toml";
const CLI = fileURLToPath(new URL("../src/bin.js", import.meta.url));
const RAW_ERROR = /scandir|permission denied/i;
const UNTRUE_FOREIGN = /no longer the .* plugin folder Packdeck published|did not publish|not one Packdeck published/;

const leftPlugin = (closedPath: string, slug = "pd-daily") =>
  `Packdeck could not open ${closedPath} (EACCES), so it left ${slug} in ${GROK_NAME} as it is. Once you can open it, your next profile switch brings it up to date.`;

const leftPluginsDir = (closedPath: string) =>
  `Packdeck could not open ${closedPath} (EACCES), so it left ${GROK_NAME}'s plugins as they are. Once you can open it, your next profile switch brings them up to date.`;

const enabledInGrok = (home: string) => {
  const file = path.join(home, GROK_CONFIG);
  return fs.existsSync(file) ? tomlStringArrayItems(fs.readFileSync(file, "utf8"), "plugins", "enabled").map(({ value }) => value) : [];
};

const grokCustody = (home: string, rel = PD_DAILY) =>
  loadState(path.join(home, ".packdeck")).grokPlugins?.[path.join(fs.realpathSync(home), rel)];

function applySet(engine: ReturnType<typeof agentFolders>["engine"], operations: Operation[]) {
  const checked = engine.plugins.check({ operations });
  assert.equal(checked.ok, true, checked.refusals.map(({ text }) => text).join("; "));
  return engine.plugins.apply({ operations }, checked.digest);
}

function prepared(t: TestContext, opts: { grokConfig?: string | null; withHook?: boolean } = {}) {
  const { home, homes, engine, write, skill, snapshot } = agentFolders(t);
  const at = (rel: string) => path.join(home, rel);
  if (opts.grokConfig !== null) {
    write(GROK_CONFIG, opts.grokConfig ?? "[plugins]\nenabled = [\n  'notes' # used every day\n]\n");
  }
  skill("team/skills/sprint-notes", "Writes the notes of a sprint");
  write("team/.claude-plugin/plugin.json", JSON.stringify({ name: "team", version: "1.0.0", description: "Team skills" }));
  write("team/agents/tester.md", "---\nname: tester\ndescription: Tests a change before it is merged\n---\n\nReport each failure.\n");
  if (opts.withHook) {
    write("team/hooks/hooks.json", JSON.stringify({ hooks: { PostToolUse: [{ matcher: "Edit", hooks: [{ type: "command", command: "${CLAUDE_PLUGIN_ROOT}/hooks/changed-files.sh" }] }] } }));
    write("team/hooks/changed-files.sh", "#!/bin/sh\ngit diff --name-only main\n");
    fs.chmodSync(at("team/hooks/changed-files.sh"), 0o755);
  }
  skill("bugs/skills/triage", "Sorts new bugs by area");
  skill("extra/skills/changelog-notes", "Drafts release changelog notes");
  snapshot();
  const team = engine.add(at("team")).id;
  const bugs = engine.add(at("bugs")).id;
  const extra = engine.add(at("extra")).id;
  if (opts.withHook) {
    for (const part of engine.parts()) if ("hash" in part && part.packId === team) engine.allowPart(part.id, part.hash);
  }
  engine.createProfile("Daily");
  engine.addToProfile("Daily", team);
  engine.createProfile("Release");
  engine.addToProfile("Release", bugs);
  return { home, homes, engine, write, at, team, bugs, extra, original: agentFiles(home) };
}

function folderAndThoseIn(home: string, root: string): string[] {
  const dirs = [root];
  const walk = (rel: string) => {
    for (const entry of fs.readdirSync(path.join(home, rel), { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (!entry.isDirectory()) continue;
      const child = `${rel}/${entry.name}`;
      dirs.push(child);
      walk(child);
    }
  };
  walk(root);
  return dirs;
}

// Bounded formal check on the real engine.
// Rule: when a generated Grok Build plugin folder (or any folder or plain file inside it, or ~/.grok/plugins itself)
// closes inside an open ~/.grok between applying a change set and Undo, Undo leaves that closed plugin and its Grok
// config.toml setting untouched, reverts everything outside them identically to an open-folder Undo, names the first
// unopened folder or file, and keeps Packdeck's ownership record and config.toml journal consistent so a later profile
// switch or Restore once reopened brings every file to the expected state.
test("bounded check: Undo beside a closed Grok Build plugin folder, inner folder/file, or plugins parent leaves it untouched, reverts everything else, and stays consistent", { skip }, (t) => {
  type Scenario = {
    name: string;
    grokConfig?: string | null;
    setup: (w: ReturnType<typeof prepared>) => void;
    operations: (w: ReturnType<typeof prepared>) => Operation[];
    expectGrokReload: boolean;
    expectEnabledAfterUndo: string[];
    checkAllParts?: true;
    catchUp: (w: ReturnType<typeof prepared>) => void;
    checkOffAfterCatchUp?: true;
  };
  const scenarios: Scenario[] = [
    {
      name: "edit active Daily (add second pack)",
      setup: (w) => w.engine.on("Daily"),
      operations: (w) => [{ op: "add-member", profile: "profile:Daily", pack: `pack:${w.extra}` }],
      expectGrokReload: false,
      expectEnabledAfterUndo: ["notes", "pd-daily"],
      checkAllParts: true,
      catchUp: (w) => w.engine.on("Daily"),
    },
    {
      name: "turn Daily on with commented single-quoted config.toml",
      setup: () => {},
      operations: () => [{ op: "switch", id: "profile:Daily", enabled: true }],
      expectGrokReload: false,
      expectEnabledAfterUndo: ["notes", "pd-daily"],
      catchUp: (w) => w.engine.on("Daily"),
      checkOffAfterCatchUp: true,
    },
    {
      name: "turn Daily on with no prior config.toml",
      grokConfig: null,
      setup: () => {},
      operations: () => [{ op: "switch", id: "profile:Daily", enabled: true }],
      expectGrokReload: false,
      expectEnabledAfterUndo: ["pd-daily"],
      catchUp: (w) => w.engine.on("Daily"),
      checkOffAfterCatchUp: true,
    },
    {
      name: "mixed set turning Daily and Release on (pd-daily closed, pd-release open)",
      setup: () => {},
      operations: () => [
        { op: "switch", id: "profile:Daily", enabled: true },
        { op: "switch", id: "profile:Release", enabled: true },
      ],
      expectGrokReload: true,
      expectEnabledAfterUndo: ["notes", "pd-daily"],
      catchUp: (w) => w.engine.on("Daily"),
      checkOffAfterCatchUp: true,
    },
    {
      name: "edit active Daily and turn Release on (pd-daily closed, pd-release open)",
      setup: (w) => w.engine.on("Daily"),
      operations: (w) => [
        { op: "add-member", profile: "profile:Daily", pack: `pack:${w.extra}` },
        { op: "switch", id: "profile:Release", enabled: true },
      ],
      expectGrokReload: true,
      expectEnabledAfterUndo: ["notes", "pd-daily"],
      catchUp: (w) => w.engine.on("Daily"),
    },
  ];

  for (const scenario of scenarios) {
    // Open-folder reference run (expected state worked out by running with every folder open).
    const open = prepared(t, { grokConfig: scenario.grokConfig, withHook: scenario.checkAllParts });
    scenario.setup(open);
    applySet(open.engine, scenario.operations(open));
    open.engine.plugins.undo();
    const expectedAfterUndo = filesOf(open.home);
    const expectedProfiles = loadProfiles(path.join(open.home, ".packdeck"));
    scenario.catchUp(open);
    const expectedAfterCatchUp = filesOf(open.home);

    // Collect targets to close for this scenario.
    const probe = prepared(t, { grokConfig: scenario.grokConfig, withHook: scenario.checkAllParts });
    scenario.setup(probe);
    applySet(probe.engine, scenario.operations(probe));
    const innerDirs = folderAndThoseIn(probe.home, PD_DAILY);
    const innerFiles = [...tree(probe.at(PD_DAILY))].filter(([, value]) => value !== "<folder>").map(([file]) => `${PD_DAILY}/${file}`);
    const closures: Array<{ target: string; deny: typeof denyRead; isParent?: true }> = scenario.checkAllParts
      ? [
          ...innerDirs.flatMap((dir) => [denyRead, denyList, denyEntry].map((deny) => ({ target: dir, deny }))),
          ...innerFiles.map((file) => ({ target: file, deny: denyRead })),
          { target: GROK_PLUGINS, deny: denyRead, isParent: true },
          { target: GROK_PLUGINS, deny: denyEntry, isParent: true },
        ]
      : [
          { target: PD_DAILY, deny: denyRead },
          { target: `${PD_DAILY}/skills`, deny: denyEntry },
          { target: innerFiles.find((f) => f.endsWith("SKILL.md"))!, deny: denyRead },
          { target: GROK_PLUGINS, deny: denyRead, isParent: true },
        ];
    if (scenario.checkAllParts) {
      assert.ok(innerDirs.length >= 5 && innerFiles.some((f) => f.endsWith("SKILL.md")) && innerFiles.some((f) => f.endsWith("hooks.json")), "every plugin directory and file kind is exercised");
    }

    for (const { target, deny, isParent } of closures) {
      const label = `${scenario.name} | closed ${target} (${deny.name})`;
      const world = prepared(t, { grokConfig: scenario.grokConfig, withHook: scenario.checkAllParts });
      scenario.setup(world);
      applySet(world.engine, scenario.operations(world));

      const beforePlugin = tree(world.at(PD_DAILY));
      const beforeCustody = grokCustody(world.home, PD_DAILY);
      assert.ok(beforeCustody, `recorded custody before Undo (${label})`);
      const beforeReleaseExists = fs.existsSync(world.at(PD_RELEASE));

      let effects: string[] = [];
      closed([world.at(target)], () => {
        const result = world.engine.plugins.undo();
        effects = result.effects;
      }, deny);

      const expectedNotice = isParent ? leftPluginsDir(world.at(target)) : leftPlugin(world.at(target));
      assert.ok(effects.includes(expectedNotice), `${label}: expected notice "${expectedNotice}", got:\n${effects.join("\n")}`);
      assert.equal(effects.some((line) => RAW_ERROR.test(line) || UNTRUE_FOREIGN.test(line)), false, `${label}: raw or untrue notice:\n${effects.join("\n")}`);

      // When ~/.grok/plugins itself is closed in a mixed set, pd-release is also left untouched.
      const releaseClosed = Boolean(isParent && beforeReleaseExists);
      const expectReload = scenario.expectGrokReload && !releaseClosed;
      assert.equal(effects.includes(GROK_RELOAD), expectReload, `${label}: Grok reload notice`);

      assert.deepEqual(tree(world.at(PD_DAILY)), beforePlugin, `${label}: closed pd-daily bytes untouched`);
      assert.deepEqual(grokCustody(world.home, PD_DAILY), beforeCustody, `${label}: state.grokPlugins kept exact post-set custody`);
      assert.deepEqual(loadProfiles(path.join(world.home, ".packdeck")), expectedProfiles, `${label}: profiles.json reverted`);

      const wantEnabled = releaseClosed ? [...scenario.expectEnabledAfterUndo, "pd-release"] : scenario.expectEnabledAfterUndo;
      assert.deepEqual(enabledInGrok(world.home), wantEnabled, `${label}: config.toml enabled plugins`);
      if (scenario.grokConfig !== null) {
        assert.match(fs.readFileSync(world.at(GROK_CONFIG), "utf8"), /# used every day/, `${label}: config.toml comment preserved`);
      }

      // Every file outside the closed plugin(s) and config.toml matches the open-folder Undo byte-for-byte.
      const excluded = [PD_DAILY, GROK_CONFIG, ...(releaseClosed ? [PD_RELEASE] : [])];
      assert.deepEqual(
        filesOf(world.home, excluded),
        new Map([...expectedAfterUndo].filter(([file]) => !inside(file, excluded))),
        `${label}: every file outside closed plugin matches open Undo`,
      );
      if (!releaseClosed && beforeReleaseExists) {
        assert.equal(fs.existsSync(world.at(PD_RELEASE)), false, `${label}: open pd-release was removed`);
      }

      // Verify state.files[config.toml] keeps tarr-raw entries at the end so Restore works byte-for-byte.
      const configBook = Object.values(loadState(path.join(world.home, ".packdeck")).files).find((b) => path.basename(b.path) === "config.toml" && b.path.includes(".grok"));
      assert.ok(configBook && configBook.entries.length > 0, `${label}: config.toml journal preserved`);
      const lastRawIdx = configBook.entries.findIndex((e) => e.pointer.startsWith("tarr-raw:"));
      if (lastRawIdx !== -1) {
        assert.equal(configBook.entries.slice(lastRawIdx).every((e) => e.pointer.startsWith("tarr-raw:")), true, `${label}: tarr-raw stays last`);
      }

      // Path A after reopen: next profile switch brings Grok completely into sync.
      scenario.catchUp(world);
      if (releaseClosed) {
        world.engine.off("Release");
        assert.equal(fs.existsSync(world.at(PD_RELEASE)), false, `${label}: reopened off removes pd-release`);
      } else {
        assert.deepEqual(filesOf(world.home), expectedAfterCatchUp, `${label}: catch-up switch matches open control`);
      }
      if (scenario.checkOffAfterCatchUp) {
        world.engine.off("Daily");
        assert.equal(fs.existsSync(world.at(PD_DAILY)), false, `${label}: reopened off removes pd-daily`);
        assert.deepEqual(enabledInGrok(world.home), scenario.grokConfig === null ? [] : ["notes"], `${label}: reopened off clears pd-daily from enabled`);
      }

      // Path B after reopen: Restore puts every agent file back byte-for-byte (including deleting Packdeck-created config.toml).
      world.engine.restore();
      assert.deepEqual(agentFiles(world.home), world.original, `${label}: Restore returns every agent file byte-for-byte`);
      if (scenario.grokConfig === null) {
        assert.equal(fs.existsSync(world.at(GROK_CONFIG)), false, `${label}: Restore removes Packdeck-created config.toml`);
      }
      assert.equal(grokCustody(world.home, PD_DAILY), undefined, `${label}: custody cleared after Restore`);
    }
  }
});

test("Undo handles closed ~/.grok/plugins after removing plugins (after === '-') and same-bytes off-then-on identity moves", { skip }, (t) => {
  // Case 1: Set turns Daily (and Release) off -> ~/.grok/plugins closes -> Undo names ~/.grok/plugins ONCE and drops stale custody.
  for (const deny of [denyRead, denyEntry]) {
    const world = prepared(t);
    world.engine.on("Daily");
    world.engine.on("Release");
    applySet(world.engine, [
      { op: "switch", id: "profile:Daily", enabled: false },
      { op: "switch", id: "profile:Release", enabled: false },
    ]);
    assert.equal(fs.existsSync(world.at(PD_DAILY)), false);
    assert.equal(fs.existsSync(world.at(PD_RELEASE)), false);

    let effects: string[] = [];
    closed([world.at(GROK_PLUGINS)], () => {
      effects = world.engine.plugins.undo().effects;
    }, deny);

    const closedLines = effects.filter((line) => line.includes("could not open"));
    assert.deepEqual(closedLines, [leftPluginsDir(world.at(GROK_PLUGINS))], `names ~/.grok/plugins once (${deny.name})`);
    assert.equal(effects.some((line) => RAW_ERROR.test(line) || UNTRUE_FOREIGN.test(line)), false);
    assert.deepEqual(enabledInGrok(world.home), ["notes"], "config.toml does not re-enable absent plugins");
    assert.equal(grokCustody(world.home, PD_DAILY), undefined, "stale pd-daily custody is not restored while absent on disk");
    assert.equal(grokCustody(world.home, PD_RELEASE), undefined, "stale pd-release custody is not restored while absent on disk");
    assert.deepEqual(loadProfiles(path.join(world.home, ".packdeck")).map((p) => [p.name, p.on]), [["Daily", true], ["Release", true]]);

    // Once ~/.grok/plugins opens, the next switch publishes both plugins again, and Restore cleans everything.
    world.engine.on("Daily");
    assert.ok(fs.existsSync(world.at(PD_DAILY)) && fs.existsSync(world.at(PD_RELEASE)));
    assert.deepEqual(enabledInGrok(world.home), ["notes", "pd-daily", "pd-release"]);
    world.engine.restore();
    assert.deepEqual(agentFiles(world.home), world.original);
  }

  // Case 2: Set switches Daily off then on (same bytes, new inode -> grokRecordMoved) -> pd-daily closes -> Undo keeps new custody.
  const moved = prepared(t);
  moved.engine.on("Daily");
  applySet(moved.engine, [
    { op: "switch", id: "profile:Daily", enabled: false },
    { op: "switch", id: "profile:Daily", enabled: true },
  ]);
  const movedCustody = grokCustody(moved.home, PD_DAILY);
  assert.ok(movedCustody);
  let effects: string[] = [];
  closed([moved.at(PD_DAILY)], () => {
    effects = moved.engine.plugins.undo().effects;
  });
  assert.ok(effects.includes(leftPlugin(moved.at(PD_DAILY))), effects.join("\n"));
  assert.equal(effects.some((line) => RAW_ERROR.test(line) || UNTRUE_FOREIGN.test(line)), false);
  assert.deepEqual(grokCustody(moved.home, PD_DAILY), movedCustody, "keeps the moved folder's custody instead of reverting to stale inode");
  moved.engine.off("Daily");
  assert.equal(fs.existsSync(moved.at(PD_DAILY)), false, "after reopen, off removes pd-daily cleanly");
  moved.engine.restore();
  assert.deepEqual(agentFiles(moved.home), moved.original);
});

test("two-set Undo (with reopen between sets, staying closed through older Undo, and independent Set 1) preserves ownership and restores byte-for-byte", { skip }, (t) => {
  // Path A: Set 1 turns Daily on, Set 2 edits Daily -> Undo Set 2 closed -> reopen -> Undo Set 1 removes pd-daily cleanly.
  const pathA = prepared(t);
  applySet(pathA.engine, [{ op: "switch", id: "profile:Daily", enabled: true }]);
  applySet(pathA.engine, [{ op: "add-member", profile: "profile:Daily", pack: `pack:${pathA.extra}` }]);
  closed([pathA.at(PD_DAILY)], () => {
    const res = pathA.engine.plugins.undo();
    assert.ok(res.effects.includes(leftPlugin(pathA.at(PD_DAILY))));
  });
  pathA.engine.plugins.undo();
  assert.equal(fs.existsSync(pathA.at(PD_DAILY)), false, "older Undo after reopen removes pd-daily");
  assert.deepEqual(agentFiles(pathA.home), pathA.original);

  // Path B: Set 1 turns Daily on, Set 2 edits Daily -> Undo Set 2 closed -> Undo Set 1 STILL closed -> reopen -> Restore.
  const pathB = prepared(t);
  applySet(pathB.engine, [{ op: "switch", id: "profile:Daily", enabled: true }]);
  applySet(pathB.engine, [{ op: "add-member", profile: "profile:Daily", pack: `pack:${pathB.extra}` }]);
  const custodyB = grokCustody(pathB.home, PD_DAILY);
  closed([pathB.at(PD_DAILY)], () => {
    assert.ok(pathB.engine.plugins.undo().effects.includes(leftPlugin(pathB.at(PD_DAILY))));
    assert.ok(pathB.engine.plugins.undo().effects.includes(leftPlugin(pathB.at(PD_DAILY))));
  });
  assert.deepEqual(grokCustody(pathB.home, PD_DAILY), custodyB);
  assert.deepEqual(enabledInGrok(pathB.home), ["notes", "pd-daily"]);
  pathB.engine.restore();
  assert.deepEqual(agentFiles(pathB.home), pathB.original);

  // Path C: Set 1 turns Release on (no prior config.toml, Daily not in Set 1); Set 2 creates and turns Daily on ->
  // Undo Set 2 closed -> Undo Set 1 STILL closed -> pd-release reverts while pd-daily stays -> reopen -> Restore deletes config.toml.
  const pathC = prepared(t, { grokConfig: null });
  pathC.engine.deleteProfile("Daily");
  applySet(pathC.engine, [{ op: "switch", id: "profile:Release", enabled: true }]);
  applySet(pathC.engine, [
    { op: "add", id: "profile:Daily" },
    { op: "add-member", profile: "profile:Daily", pack: `pack:${pathC.team}` },
    { op: "switch", id: "profile:Daily", enabled: true },
  ]);
  const custodyC = grokCustody(pathC.home, PD_DAILY);
  assert.ok(custodyC);
  closed([pathC.at(PD_DAILY)], () => {
    const undo2 = pathC.engine.plugins.undo();
    assert.ok(undo2.effects.includes(leftPlugin(pathC.at(PD_DAILY))));
    assert.deepEqual(enabledInGrok(pathC.home), ["pd-release", "pd-daily"]);
    const undo1 = pathC.engine.plugins.undo();
    assert.ok(undo1.effects.includes(leftPlugin(pathC.at(PD_DAILY))), `older Undo names closed pd-daily:\n${undo1.effects.join("\n")}`);
    assert.equal(fs.existsSync(pathC.at(PD_RELEASE)), false, "older Undo removed open pd-release");
    assert.deepEqual(enabledInGrok(pathC.home), ["pd-daily"], "older Undo reverted pd-release while holding pd-daily");
  });
  assert.deepEqual(grokCustody(pathC.home, PD_DAILY), custodyC);
  pathC.engine.restore();
  assert.equal(fs.existsSync(pathC.at(PD_DAILY)), false);
  assert.equal(fs.existsSync(pathC.at(GROK_CONFIG)), false, "Restore removes Packdeck-created config.toml once pd-daily opens");
  assert.deepEqual(agentFiles(pathC.home), pathC.original);
});

test("mid-Undo reopen keeps the held Grok Build plugin record intact", { skip }, (t) => {
  const world = prepared(t);
  world.engine.on("Daily");
  applySet(world.engine, [{ op: "add-member", profile: "profile:Daily", pack: `pack:${world.extra}` }]);
  const custodyBefore = grokCustody(world.home, PD_DAILY);
  assert.ok(custodyBefore);
  const pluginDir = world.at(PD_DAILY);
  const historyDir = path.join(fs.realpathSync(world.home), ".packdeck", "plugin-history");
  const realRead = fs.readFileSync;
  const reopen = denyRead(pluginDir);
  let opened = false;
  const mock = t.mock.method(fs, "readFileSync", ((file: fs.PathLike, options: never) => {
    if (!opened && String(file).startsWith(`${historyDir}${path.sep}`) && String(file).endsWith(`${path.sep}history.json`)) {
      opened = true;
      reopen();
      // Edit after reopening mid-Undo: without heldGrok tracking, undoNativeOwnership would drop custody.
      fs.appendFileSync(path.join(pluginDir, "plugin.json"), "\n");
    }
    return realRead(file, options);
  }) as never);
  try {
    const res = world.engine.plugins.undo();
    assert.ok(res.effects.includes(leftPlugin(pluginDir)));
  } finally {
    mock.mock.restore();
    if (!opened) reopen();
  }
  assert.equal(opened, true, "folder opened during Undo");
  assert.deepEqual(grokCustody(world.home, PD_DAILY), custodyBefore, "ownership record preserved across mid-Undo reopen");
});

test("Undo names a closed unchanged Grok plugin needing hook refresh, names two closed entries alphabetically, and catches empty 0400 subfolders", { skip }, (t) => {
  // Hook refresh on an unchanged Grok plugin that closed after a personal hook was added.
  const hookWorld = prepared(t, { withHook: true });
  hookWorld.engine.on("Daily");
  hookWorld.engine.on("Release");
  applySet(hookWorld.engine, [{ op: "add-member", profile: "profile:Release", pack: `pack:${hookWorld.extra}` }]);
  // Add a personal Grok standalone hook matching the pack's hook so refreshUndoPlugins wants to refresh pd-daily/hooks/hooks.json.
  hookWorld.write(".grok/hooks/changed-files.sh", "#!/bin/sh\ngit diff --name-only main\n");
  fs.chmodSync(hookWorld.at(".grok/hooks/changed-files.sh"), 0o755);
  hookWorld.write(".grok/hooks/mine.json", JSON.stringify({ hooks: { PostToolUse: [{ matcher: "Edit", hooks: [{ type: "command", command: `${hookWorld.at(".grok/hooks/changed-files.sh")}` }] }] } }));
  let hookEffects: string[] = [];
  closed([hookWorld.at(PD_DAILY)], () => {
    hookEffects = hookWorld.engine.plugins.undo().effects;
  });
  assert.ok(hookEffects.includes(leftPlugin(hookWorld.at(PD_DAILY))), `names closed pd-daily needing hook refresh:\n${hookEffects.join("\n")}`);
  assert.deepEqual(loadProfiles(path.join(hookWorld.home, ".packdeck")).find((p) => p.name === "Release")?.members.map((m) => m.packId), [hookWorld.bugs], "Release reverted cleanly");

  // Two closed entries inside pd-daily: names the first alphabetically regardless of creation order.
  for (const order of [["a-notes", "z-notes"], ["z-notes", "a-notes"]]) {
    const world = prepared(t);
    world.engine.on("Daily");
    applySet(world.engine, [{ op: "add-member", profile: "profile:Daily", pack: `pack:${world.extra}` }]);
    const parts = order.map((name) => world.at(`${PD_DAILY}/${name}`));
    for (const part of parts) fs.mkdirSync(part);
    closed(parts, () => {
      const res = world.engine.plugins.undo();
      assert.deepEqual(res.effects.filter((line) => line.includes("could not open")), [leftPlugin(world.at(`${PD_DAILY}/a-notes`))]);
    });
  }

  // Empty 0o400 (denyEntry) subfolder inside pd-daily is detected and named cleanly.
  const emptyDirWorld = prepared(t);
  emptyDirWorld.engine.on("Daily");
  applySet(emptyDirWorld.engine, [{ op: "add-member", profile: "profile:Daily", pack: `pack:${emptyDirWorld.extra}` }]);
  const emptySub = emptyDirWorld.at(`${PD_DAILY}/empty-dir`);
  fs.mkdirSync(emptySub);
  closed([emptySub], () => {
    const res = emptyDirWorld.engine.plugins.undo();
    assert.deepEqual(res.effects.filter((line) => line.includes("could not open")), [leftPlugin(emptySub)]);
  }, denyEntry);
});

test("closed foreign folders, symlinks, edited open folders, and over-limit modified folders are refused cleanly with no raw EACCES and no disk changes", { skip }, (t) => {
  type RefusalCase = {
    name: string;
    setup: (w: ReturnType<typeof prepared>) => void;
    operations: (w: ReturnType<typeof prepared>) => Operation[];
    tamper: (w: ReturnType<typeof prepared>) => { close?: string[]; expect: RegExp };
  };
  const cases: RefusalCase[] = [
    {
      name: "replaced by different folder and closed",
      setup: (w) => w.engine.on("Daily"),
      operations: (w) => [{ op: "add-member", profile: "profile:Daily", pack: `pack:${w.extra}` }],
      tamper: (w) => {
        fs.rmSync(w.at(PD_DAILY), { recursive: true });
        fs.mkdirSync(w.at(PD_DAILY));
        fs.writeFileSync(w.at(`${PD_DAILY}/mine.txt`), "mine");
        return { close: [w.at(PD_DAILY)], expect: /no longer the .* plugin folder Packdeck published/ };
      },
    },
    {
      name: "replaced by same-bytes folder (new inode) and closed",
      setup: (w) => w.engine.on("Daily"),
      operations: (w) => [{ op: "add-member", profile: "profile:Daily", pack: `pack:${w.extra}` }],
      tamper: (w) => {
        fs.cpSync(w.at(PD_DAILY), w.at("copy"), { recursive: true });
        fs.rmSync(w.at(PD_DAILY), { recursive: true });
        fs.renameSync(w.at("copy"), w.at(PD_DAILY));
        return { close: [w.at(PD_DAILY)], expect: /no longer the .* plugin folder Packdeck published/ };
      },
    },
    {
      name: "foreign closed folder placed where set removed pd-daily (after === '-')",
      setup: (w) => w.engine.on("Daily"),
      operations: () => [{ op: "switch", id: "profile:Daily", enabled: false }],
      tamper: (w) => {
        fs.mkdirSync(w.at(PD_DAILY), { recursive: true });
        fs.writeFileSync(w.at(`${PD_DAILY}/mine.txt`), "mine");
        return { close: [w.at(PD_DAILY)], expect: /pd-daily changed after this set/ };
      },
    },
    {
      name: "pd-daily replaced by symlink to closed folder",
      setup: (w) => w.engine.on("Daily"),
      operations: (w) => [{ op: "add-member", profile: "profile:Daily", pack: `pack:${w.extra}` }],
      tamper: (w) => {
        fs.renameSync(w.at(PD_DAILY), w.at("moved-daily"));
        fs.symlinkSync(w.at("moved-daily"), w.at(PD_DAILY));
        return { close: [w.at("moved-daily")], expect: /pd-daily changed after this set/ };
      },
    },
    {
      name: "~/.grok/plugins replaced by symlink to closed folder",
      setup: (w) => w.engine.on("Daily"),
      operations: (w) => [{ op: "add-member", profile: "profile:Daily", pack: `pack:${w.extra}` }],
      tamper: (w) => {
        fs.renameSync(w.at(GROK_PLUGINS), w.at("moved-plugins"));
        fs.symlinkSync(w.at("moved-plugins"), w.at(GROK_PLUGINS));
        return { close: [w.at("moved-plugins")], expect: /not reached through a plain directory/ };
      },
    },
    {
      name: "open pd-daily edited by hand",
      setup: (w) => w.engine.on("Daily"),
      operations: (w) => [{ op: "add-member", profile: "profile:Daily", pack: `pack:${w.extra}` }],
      tamper: (w) => {
        fs.writeFileSync(w.at(`${PD_DAILY}/mine.txt`), "mine");
        return { expect: /pd-daily changed after this set/ };
      },
    },
    {
      name: "pd-daily modified past SOURCE_LIMITS.files with closed entry beyond limit",
      setup: (w) => w.engine.on("Daily"),
      operations: (w) => [{ op: "add-member", profile: "profile:Daily", pack: `pack:${w.extra}` }],
      tamper: (w) => {
        fs.mkdirSync(w.at(`${PD_DAILY}/many`));
        for (let i = 0; i < SOURCE_LIMITS.files; i++) fs.writeFileSync(w.at(`${PD_DAILY}/many/${i}`), "");
        fs.mkdirSync(w.at(`${PD_DAILY}/z-notes/closed`), { recursive: true });
        return { close: [w.at(`${PD_DAILY}/z-notes/closed`)], expect: /no longer the .* plugin folder Packdeck published/ };
      },
    },
  ];

  for (const item of cases) {
    const world = prepared(t);
    item.setup(world);
    applySet(world.engine, item.operations(world));
    const { close = [], expect } = item.tamper(world);
    const historyBefore = fs.readFileSync(path.join(world.home, ".packdeck", "plugin-history.json"), "utf8");
    const filesBefore = filesOf(world.home, [PD_DAILY, GROK_PLUGINS, "moved-daily", "moved-plugins"]);
    closed(close, () => {
      assert.throws(() => world.engine.plugins.undo(), (error: Error) => {
        assert.match(error.message, expect, item.name);
        assert.doesNotMatch(error.message, RAW_ERROR, item.name);
        return true;
      }, item.name);
    });
    assert.equal(fs.readFileSync(path.join(world.home, ".packdeck", "plugin-history.json"), "utf8"), historyBefore, `${item.name}: History unchanged`);
    assert.deepEqual(filesOf(world.home, [PD_DAILY, GROK_PLUGINS, "moved-daily", "moved-plugins"]), filesBefore, `${item.name}: disk unchanged`);
  }
});

test("real packdeck CLI Undo beside closed ~/.grok/plugins/pd-daily succeeds cleanly and Restore finishes once reopened", { skip }, (t) => {
  const world = prepared(t);
  world.engine.on("Daily");
  applySet(world.engine, [{ op: "add-member", profile: "profile:Daily", pack: `pack:${world.extra}` }]);
  const beforePlugin = tree(world.at(PD_DAILY));
  const env = { ...fileOnlyEnv(world.home), PACKDECK_REGISTER_CLI: "0" };
  const cli = (...args: string[]) => spawnSync(process.execPath, [CLI, ...args], { env, encoding: "utf8" });

  closed([world.at(PD_DAILY)], () => {
    const undo = cli("plugins", "undo");
    assert.equal(undo.status, 0, `CLI undo failed:\nstdout: ${undo.stdout}\nstderr: ${undo.stderr}`);
    const out = `${undo.stdout}\n${undo.stderr}`;
    assert.ok(out.includes(leftPlugin(world.at(PD_DAILY))), `CLI output names closed plugin:\n${out}`);
    assert.doesNotMatch(out, RAW_ERROR);
    assert.doesNotMatch(out, UNTRUE_FOREIGN);
  });

  assert.deepEqual(tree(world.at(PD_DAILY)), beforePlugin);
  assert.deepEqual(loadProfiles(path.join(world.home, ".packdeck")).find((p) => p.name === "Daily")?.members.map((m) => m.packId), [world.team]);

  const restore = cli("restore");
  assert.equal(restore.status, 0, `CLI restore failed:\n${restore.stdout}\n${restore.stderr}`);
  assert.deepEqual(agentFiles(world.home), world.original);
});
