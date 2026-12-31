// Intent: when a generated Grok Build plugin folder (such as ~/.grok/plugins/pd-daily), a folder or file inside it,
// or ~/.grok/plugins itself closes inside an open ~/.grok between applying a change set and pressing Undo, Undo must
// leave the inaccessible plugin and its config.toml setting untouched, revert unrelated files, name the unopened path
// without raw EACCES or speculative deletion advice, keep Packdeck's ownership record and Grok settings consistent
// across follow-up Undos and Restore, and still refuse closed folders that Packdeck does not own.
// VISION.md: "When a file cannot be read or matched to Packdeck's record, Packdeck leaves it alone and says so."
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { openEngine } from "../src/engine.ts";
import { agentName, reloadLine, HARNESSES } from "../src/harness-registry.ts";
import { SOURCE_LIMITS } from "../src/plugin-parts.ts";
import { type Operation } from "../src/plugins.ts";
import { loadProfiles, loadState } from "../src/store.ts";
import { assignmentValue, tomlStringArrayItems } from "../src/toml-edit.ts";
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
const REMOVAL_ADVICE = /remove that copy or reinstall the plugin/i;

const leftPlugin = (closedPath: string, slug = "pd-daily") =>
  `Packdeck could not open ${closedPath} (EACCES), so it left ${slug} in ${GROK_NAME} as it is. Once you can open it, your next profile switch brings it up to date.`;

const leftPluginsDir = (closedPath: string) =>
  `Packdeck could not open ${closedPath} (EACCES), so it left ${GROK_NAME}'s plugins as they are. Once you can open it, your next profile switch brings them up to date.`;

const uncheckedAudit = (closedPath: string) =>
  `Packdeck could not check ${closedPath}, since it cannot open it; it may still hold hooks or tool servers`;

const grokList = (home: string, key: "enabled" | "disabled") => {
  const file = path.join(home, GROK_CONFIG);
  return fs.existsSync(file) ? tomlStringArrayItems(fs.readFileSync(file, "utf8"), "plugins", key).map(({ value }) => value) : [];
};
const enabledInGrok = (home: string) => grokList(home, "enabled");
const disabledInGrok = (home: string) => grokList(home, "disabled");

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

// Bounded formal check on the real engine against pre-set snapshots (never a second Undo).
// Rule: when a generated Grok Build plugin folder (or any folder or plain file inside it, or ~/.grok/plugins itself)
// closes inside an open ~/.grok between applying a change set and Undo, Undo leaves that closed plugin and its Grok
// config.toml setting untouched, restores every unrelated file and profiles.json to its pre-set snapshot, names the
// first unopened folder or file without raw EACCES or speculative deletion advice, and keeps Packdeck's ownership
// record and config.toml journal consistent so a later profile switch or Restore once reopened finishes cleanly.
test("bounded check: Undo beside a closed Grok Build plugin folder, inner folder/file, or plugins parent leaves it untouched, reverts everything else, and stays consistent", { skip }, (t) => {
  type Scenario = {
    name: string;
    grokConfig?: string | null;
    setup: (w: ReturnType<typeof prepared>) => void;
    operations: (w: ReturnType<typeof prepared>) => Operation[];
    expectGrokReload: boolean;
    expectEnabledAfterUndo: string[];
    checkAllParts?: true;
    dailyActiveBeforeSet: boolean;
  };
  const scenarios: Scenario[] = [
    {
      name: "edit active Daily (add second pack)",
      setup: (w) => w.engine.on("Daily"),
      operations: (w) => [{ op: "add-member", profile: "profile:Daily", pack: `pack:${w.extra}` }],
      expectGrokReload: false,
      expectEnabledAfterUndo: ["notes", "pd-daily"],
      checkAllParts: true,
      dailyActiveBeforeSet: true,
    },
    {
      name: "turn Daily on with commented single-quoted config.toml",
      setup: () => {},
      operations: () => [{ op: "switch", id: "profile:Daily", enabled: true }],
      expectGrokReload: false,
      expectEnabledAfterUndo: ["notes", "pd-daily"],
      dailyActiveBeforeSet: false,
    },
    {
      name: "turn Daily on with no prior config.toml",
      grokConfig: null,
      setup: () => {},
      operations: () => [{ op: "switch", id: "profile:Daily", enabled: true }],
      expectGrokReload: false,
      expectEnabledAfterUndo: ["pd-daily"],
      dailyActiveBeforeSet: false,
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
      dailyActiveBeforeSet: false,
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
      dailyActiveBeforeSet: true,
    },
  ];

  for (const scenario of scenarios) {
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
          { target: GROK_PLUGINS, deny: denyList, isParent: true },
          { target: GROK_PLUGINS, deny: denyEntry, isParent: true },
        ]
      : [
          { target: PD_DAILY, deny: denyRead },
          { target: `${PD_DAILY}/skills`, deny: denyEntry },
          { target: innerFiles.find((f) => f.endsWith("SKILL.md"))!, deny: denyRead },
          { target: GROK_PLUGINS, deny: denyRead, isParent: true },
          { target: GROK_PLUGINS, deny: denyList, isParent: true },
        ];
    if (scenario.checkAllParts) {
      assert.ok(innerDirs.length >= 5 && innerFiles.some((f) => f.endsWith("SKILL.md")) && innerFiles.some((f) => f.endsWith("hooks.json")), "every plugin directory and file kind is exercised");
    }

    for (const { target, deny, isParent } of closures) {
      const label = `${scenario.name} | closed ${target} (${deny.name})`;
      const world = prepared(t, { grokConfig: scenario.grokConfig, withHook: scenario.checkAllParts });
      scenario.setup(world);

      const beforeSetAgentFiles = agentFiles(world.home);
      const beforeSetProfiles = loadProfiles(path.join(world.home, ".packdeck"));
      const beforeSetPlugin = scenario.dailyActiveBeforeSet ? tree(world.at(PD_DAILY)) : null;

      applySet(world.engine, scenario.operations(world));

      const beforeUndoPlugin = tree(world.at(PD_DAILY));
      const beforeUndoCustody = grokCustody(world.home, PD_DAILY);
      assert.ok(beforeUndoCustody, `recorded custody before Undo (${label})`);
      const beforeReleaseExists = fs.existsSync(world.at(PD_RELEASE));
      const beforeUndoRelease = beforeReleaseExists ? tree(world.at(PD_RELEASE)) : null;
      const beforeUndoReleaseCustody = beforeReleaseExists ? grokCustody(world.home, PD_RELEASE) : undefined;
      const beforeUndoGrokConfig = fs.readFileSync(world.at(GROK_CONFIG), "utf8");

      let effects: string[] = [];
      closed([world.at(target)], () => {
        effects = world.engine.plugins.undo().effects;
      }, deny);

      const expectedNotice = isParent ? leftPluginsDir(world.at(target)) : leftPlugin(world.at(target));
      assert.ok(effects.includes(expectedNotice), `${label}: expected notice "${expectedNotice}", got:\n${effects.join("\n")}`);
      assert.equal(effects.some((line) => RAW_ERROR.test(line) || UNTRUE_FOREIGN.test(line)), false, `${label}: raw or untrue notice:\n${effects.join("\n")}`);
      assert.equal(effects.some((line) => REMOVAL_ADVICE.test(line)), false, `${label}: speculative deletion advice:\n${effects.join("\n")}`);

      const releaseClosed = Boolean(isParent && beforeReleaseExists);
      const expectReload = scenario.expectGrokReload && !releaseClosed;
      assert.equal(effects.includes(GROK_RELOAD), expectReload, `${label}: Grok reload notice`);

      if (isParent || target === PD_DAILY || target === `${PD_DAILY}/hooks` || target === `${PD_DAILY}/hooks/hooks.json` || target === `${PD_DAILY}/agents` || target === `${PD_DAILY}/agents/tester.md` || target === `${PD_DAILY}/.packdeck-parts.json`) {
        const auditLines = effects.filter((line) => line.startsWith("Packdeck could not check "));
        if (deny !== denyList) {
          assert.deepEqual(auditLines, [uncheckedAudit(world.at(target))], `${label}: one explicit audit warning`);
        }
      }

      assert.deepEqual(tree(world.at(PD_DAILY)), beforeUndoPlugin, `${label}: closed pd-daily untouched`);
      assert.deepEqual(grokCustody(world.home, PD_DAILY), beforeUndoCustody, `${label}: state.grokPlugins kept exact post-set custody`);
      if (releaseClosed) {
        assert.deepEqual(tree(world.at(PD_RELEASE)), beforeUndoRelease, `${label}: closed pd-release untouched`);
        assert.deepEqual(grokCustody(world.home, PD_RELEASE), beforeUndoReleaseCustody, `${label}: state.grokPlugins kept pd-release custody`);
      } else if (beforeReleaseExists) {
        assert.equal(fs.existsSync(world.at(PD_RELEASE)), false, `${label}: open pd-release removed`);
        assert.equal(grokCustody(world.home, PD_RELEASE), undefined, `${label}: open pd-release custody cleared`);
      }
      assert.deepEqual(loadProfiles(path.join(world.home, ".packdeck")), beforeSetProfiles, `${label}: profiles.json matches pre-set snapshot`);
      assert.deepEqual(world.engine.plugins.history().sets, [], `${label}: set consumed from History`);

      const wantEnabled = releaseClosed ? [...scenario.expectEnabledAfterUndo, "pd-release"] : scenario.expectEnabledAfterUndo;
      assert.deepEqual(enabledInGrok(world.home), wantEnabled, `${label}: config.toml enabled plugins`);
      assert.deepEqual(disabledInGrok(world.home), [], `${label}: config.toml disabled plugins`);
      const afterUndoGrokConfig = fs.readFileSync(world.at(GROK_CONFIG), "utf8");
      if (!expectReload) {
        assert.equal(afterUndoGrokConfig, beforeUndoGrokConfig, `${label}: deferred config.toml unchanged byte-for-byte`);
      } else if (scenario.grokConfig !== null) {
        assert.match(afterUndoGrokConfig, /# used every day/, `${label}: config.toml comment preserved`);
        assert.match(afterUndoGrokConfig, /'pd-daily'/, `${label}: config.toml quote style preserved`);
      }

      const excluded = [PD_DAILY, GROK_CONFIG, ...(releaseClosed ? [PD_RELEASE] : [])];
      assert.deepEqual(
        agentFiles(world.home, excluded),
        new Map([...beforeSetAgentFiles].filter(([file]) => !inside(file, excluded))),
        `${label}: every unrelated agent file restored to pre-set snapshot`,
      );

      const configBook = Object.values(loadState(path.join(world.home, ".packdeck")).files).find((b) => path.basename(b.path) === "config.toml" && b.path.includes(".grok"));
      assert.ok(configBook && configBook.entries.length > 0, `${label}: config.toml journal preserved`);
      const dailyEntry = configBook.entries.find((e) => e.pointer === "tarr:plugins.enabled/pd-daily");
      assert.ok(dailyEntry, `${label}: pd-daily journal entry exists`);
      if (!scenario.dailyActiveBeforeSet) assert.equal(dailyEntry.undoHeld, true, `${label}: pd-daily entry marked undoHeld`);
      if (releaseClosed) {
        const releaseEntry = configBook.entries.find((e) => e.pointer === "tarr:plugins.enabled/pd-release");
        assert.ok(releaseEntry && releaseEntry.undoHeld === true, `${label}: closed pd-release entry marked undoHeld`);
      }
      if (scenario.grokConfig === null) {
        assert.equal(configBook.entries.find((e) => e.pointer === "toml-present:[plugins]")?.undoHeld, true, `${label}: table creation entry held`);
        assert.equal(configBook.entries.find((e) => e.pointer === "tarr-key:plugins/enabled")?.undoHeld, true, `${label}: key creation entry held`);
      }
      const firstRawIdx = configBook.entries.findIndex((e) => e.pointer.startsWith("tarr-raw:"));
      assert.notEqual(firstRawIdx, -1, `${label}: tarr-raw snapshot exists`);
      assert.equal(configBook.entries.slice(firstRawIdx).every((e) => e.pointer.startsWith("tarr-raw:")), true, `${label}: tarr-raw stays last`);
      const enabledRaw = configBook.entries.find((e) => e.pointer === "tarr-raw:plugins/enabled");
      assert.ok(enabledRaw, `${label}: tarr-raw:plugins/enabled exists`);
      const expectedRawBefore = scenario.grokConfig === null
        ? "absent"
        : assignmentValue(scenario.grokConfig ?? "[plugins]\nenabled = [\n  'notes' # used every day\n]\n", "[plugins]", "enabled");
      assert.equal(enabledRaw.before, expectedRawBefore, `${label}: tarr-raw before matches original config.toml`);
      assert.equal(enabledRaw.wrote, assignmentValue(afterUndoGrokConfig, "[plugins]", "enabled"), `${label}: tarr-raw wrote matches current config.toml`);
      if (!scenario.dailyActiveBeforeSet) assert.equal(enabledRaw.undoHeld, true, `${label}: tarr-raw marked undoHeld`);

      if (scenario.dailyActiveBeforeSet) {
        world.engine.on("Daily");
        if (releaseClosed) world.engine.off("Release");
        assert.deepEqual(tree(world.at(PD_DAILY)), beforeSetPlugin, `${label}: catch-up switch restores pre-set pd-daily`);
        assert.equal(fs.existsSync(world.at(PD_RELEASE)), false, `${label}: pd-release gone after catch-up`);
      } else {
        world.engine.off("Daily");
        if (releaseClosed) world.engine.off("Release");
        assert.equal(fs.existsSync(world.at(PD_DAILY)), false, `${label}: reopened off removes pd-daily`);
        assert.equal(fs.existsSync(world.at(PD_RELEASE)), false, `${label}: reopened off removes pd-release`);
        assert.deepEqual(enabledInGrok(world.home), scenario.grokConfig === null ? [] : ["notes"], `${label}: reopened off clears enabled`);
      }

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
  for (const deny of [denyRead, denyEntry, denyList]) {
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
    assert.equal(effects.some((line) => RAW_ERROR.test(line) || UNTRUE_FOREIGN.test(line) || REMOVAL_ADVICE.test(line)), false);
    assert.deepEqual(enabledInGrok(world.home), ["notes"], "config.toml does not re-enable absent plugins");
    assert.deepEqual(disabledInGrok(world.home), ["pd-daily", "pd-release"], "config.toml keeps absent plugins disabled");
    const afterConfig = fs.readFileSync(world.at(GROK_CONFIG), "utf8");
    const configBook = Object.values(loadState(path.join(world.home, ".packdeck")).files).find((b) => path.basename(b.path) === "config.toml" && b.path.includes(".grok"));
    assert.ok(configBook, "config.toml journal kept when removal is held");
    for (const slug of ["pd-daily", "pd-release"]) {
      assert.equal(configBook.entries.find((e) => e.pointer === `tarr:plugins.disabled/${slug}`)?.undoHeld, true, `${slug} disabled entry held (${deny.name})`);
    }
    assert.equal(configBook.entries.find((e) => e.pointer === "tarr-key:plugins/disabled")?.undoHeld, true, `disabled key entry held (${deny.name})`);
    const disabledRaw = configBook.entries.find((e) => e.pointer === "tarr-raw:plugins/disabled");
    assert.ok(disabledRaw && disabledRaw.undoHeld === true, `tarr-raw:plugins/disabled held (${deny.name})`);
    assert.equal(disabledRaw.before, "absent");
    assert.equal(disabledRaw.wrote, assignmentValue(afterConfig, "[plugins]", "disabled"));
    assert.equal(grokCustody(world.home, PD_DAILY), undefined, "stale pd-daily custody is not restored while absent on disk");
    assert.equal(grokCustody(world.home, PD_RELEASE), undefined, "stale pd-release custody is not restored while absent on disk");
    assert.deepEqual(loadProfiles(path.join(world.home, ".packdeck")).map((p) => [p.name, p.on]), [["Daily", true], ["Release", true]]);

    world.engine.on("Daily");
    assert.ok(fs.existsSync(world.at(PD_DAILY)) && fs.existsSync(world.at(PD_RELEASE)));
    assert.deepEqual(enabledInGrok(world.home), ["notes", "pd-daily", "pd-release"]);
    world.engine.restore();
    assert.deepEqual(agentFiles(world.home), world.original);
  }

  // Same bytes under a new inode after off-then-on: Undo binds ownership unless closed.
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
  assert.equal(effects.some((line) => RAW_ERROR.test(line) || UNTRUE_FOREIGN.test(line) || REMOVAL_ADVICE.test(line)), false);
  assert.deepEqual(grokCustody(moved.home, PD_DAILY), movedCustody, "keeps the moved folder's custody instead of reverting to stale inode");
  moved.engine.off("Daily");
  assert.equal(fs.existsSync(moved.at(PD_DAILY)), false);
  moved.engine.restore();
  assert.deepEqual(agentFiles(moved.home), moved.original);
});

test("older Undo carries closed-parent plugin absence through History whether ~/.grok/plugins stays closed or reopens between Undos", { skip }, (t) => {
  const stayClosed = prepared(t);
  stayClosed.engine.on("Daily");
  applySet(stayClosed.engine, [{ op: "switch", id: "profile:Release", enabled: true }]);
  const releaseCustodyA = grokCustody(stayClosed.home, PD_RELEASE);
  assert.ok(releaseCustodyA);
  applySet(stayClosed.engine, [{ op: "switch", id: "profile:Daily", enabled: false }]);
  assert.equal(fs.existsSync(stayClosed.at(PD_DAILY)), false);
  closed([stayClosed.at(GROK_PLUGINS)], () => {
    const undo2 = stayClosed.engine.plugins.undo();
    assert.ok(undo2.effects.includes(leftPluginsDir(stayClosed.at(GROK_PLUGINS))));
    assert.equal(grokCustody(stayClosed.home, PD_DAILY), undefined);
    assert.deepEqual(enabledInGrok(stayClosed.home), ["notes", "pd-release"]);

    const undo1 = stayClosed.engine.plugins.undo();
    assert.ok(undo1.effects.includes(leftPluginsDir(stayClosed.at(GROK_PLUGINS))), undo1.effects.join("\n"));
    assert.equal(undo1.effects.some((line) => RAW_ERROR.test(line) || UNTRUE_FOREIGN.test(line) || REMOVAL_ADVICE.test(line)), false);
    assert.equal(grokCustody(stayClosed.home, PD_DAILY), undefined, "older Undo does not revive stale pd-daily ownership");
    assert.deepEqual(grokCustody(stayClosed.home, PD_RELEASE), releaseCustodyA, "older Undo keeps closed pd-release ownership");
    assert.deepEqual(enabledInGrok(stayClosed.home), ["notes", "pd-release"], "older Undo does not re-enable absent pd-daily");
  });
  assert.equal(fs.existsSync(stayClosed.at(PD_DAILY)), false);
  assert.equal(fs.existsSync(stayClosed.at(PD_RELEASE)), true);
  stayClosed.engine.on("Daily");
  stayClosed.engine.off("Release");
  assert.equal(fs.existsSync(stayClosed.at(PD_DAILY)), true);
  assert.equal(fs.existsSync(stayClosed.at(PD_RELEASE)), false);
  assert.deepEqual(enabledInGrok(stayClosed.home), ["notes", "pd-daily"]);
  stayClosed.engine.restore();
  assert.deepEqual(agentFiles(stayClosed.home), stayClosed.original);

  for (const grokConfig of [undefined, null] as const) {
    const reopened = prepared(t, { grokConfig });
    reopened.engine.on("Daily");
    applySet(reopened.engine, [{ op: "switch", id: "profile:Release", enabled: true }]);
    applySet(reopened.engine, [{ op: "switch", id: "view:studio", enabled: false }]);
    applySet(reopened.engine, [{ op: "switch", id: "profile:Daily", enabled: false }]);
    closed([reopened.at(GROK_PLUGINS)], () => {
      const undo3 = reopened.engine.plugins.undo();
      assert.ok(undo3.effects.includes(leftPluginsDir(reopened.at(GROK_PLUGINS))));
    });
    // View-only Undo between Set 2 and Set 1 must preserve Set 1's carried absence.
    reopened.engine.plugins.undo();
    const undo1 = reopened.engine.plugins.undo();
    assert.equal(undo1.effects.some((line) => line.includes("could not open")), false, `reopened Undo emits no closed notice:\n${undo1.effects.join("\n")}`);
    assert.equal(fs.existsSync(reopened.at(PD_DAILY)), false, "pd-daily stays absent on disk");
    assert.equal(fs.existsSync(reopened.at(PD_RELEASE)), false, "open pd-release removed");
    assert.equal(grokCustody(reopened.home, PD_DAILY), undefined, "older Undo does not revive stale pd-daily ownership after reopen");
    assert.equal(grokCustody(reopened.home, PD_RELEASE), undefined);
    assert.deepEqual(enabledInGrok(reopened.home), grokConfig === null ? [] : ["notes"], "older Undo does not re-enable absent pd-daily after reopen");
    reopened.engine.restore();
    assert.deepEqual(agentFiles(reopened.home), reopened.original);
    if (grokConfig === null) assert.equal(fs.existsSync(reopened.at(GROK_CONFIG)), false);
  }

  const editThenOff = prepared(t);
  editThenOff.engine.on("Daily");
  const beforeEditPlugin = tree(editThenOff.at(PD_DAILY));
  applySet(editThenOff.engine, [{ op: "add-member", profile: "profile:Daily", pack: `pack:${editThenOff.extra}` }]);
  applySet(editThenOff.engine, [{ op: "switch", id: "profile:Daily", enabled: false }]);
  closed([editThenOff.at(GROK_PLUGINS)], () => {
    assert.ok(editThenOff.engine.plugins.undo().effects.includes(leftPluginsDir(editThenOff.at(GROK_PLUGINS))));
  });
  editThenOff.engine.plugins.undo();
  assert.deepEqual(tree(editThenOff.at(PD_DAILY)), beforeEditPlugin, "reopened Undo restores pd-daily on disk");
  assert.ok(grokCustody(editThenOff.home, PD_DAILY), "reopened Undo binds restored pd-daily ownership");
  assert.deepEqual(enabledInGrok(editThenOff.home), ["notes", "pd-daily"], "reopened Undo re-enables restored pd-daily");
  editThenOff.engine.restore();
  assert.deepEqual(agentFiles(editThenOff.home), editThenOff.original);

  // Three sets (edit Daily -> turn Release on -> turn Daily off): Set 2's config.toml change must not stop
  // Set 1 from restoring pd-daily's enabled setting on reopen (or holding it absent while staying closed).
  for (const stayClosedAll of [false, true]) {
    const three = prepared(t);
    three.engine.on("Daily");
    const beforeEdit = tree(three.at(PD_DAILY));
    applySet(three.engine, [{ op: "add-member", profile: "profile:Daily", pack: `pack:${three.extra}` }]);
    applySet(three.engine, [{ op: "switch", id: "profile:Release", enabled: true }]);
    const releaseCustody = grokCustody(three.home, PD_RELEASE);
    applySet(three.engine, [{ op: "switch", id: "profile:Daily", enabled: false }]);
    if (stayClosedAll) {
      closed([three.at(GROK_PLUGINS)], () => {
        assert.ok(three.engine.plugins.undo().effects.includes(leftPluginsDir(three.at(GROK_PLUGINS))));
        assert.ok(three.engine.plugins.undo().effects.includes(leftPluginsDir(three.at(GROK_PLUGINS))));
        assert.ok(three.engine.plugins.undo().effects.includes(leftPluginsDir(three.at(GROK_PLUGINS))));
      });
      assert.equal(fs.existsSync(three.at(PD_DAILY)), false);
      assert.equal(fs.existsSync(three.at(PD_RELEASE)), true);
      assert.equal(grokCustody(three.home, PD_DAILY), undefined);
      assert.deepEqual(grokCustody(three.home, PD_RELEASE), releaseCustody);
      assert.deepEqual(enabledInGrok(three.home), ["notes", "pd-release"]);
      assert.deepEqual(disabledInGrok(three.home), ["pd-daily"]);
    } else {
      closed([three.at(GROK_PLUGINS)], () => {
        assert.ok(three.engine.plugins.undo().effects.includes(leftPluginsDir(three.at(GROK_PLUGINS))));
      });
      assert.deepEqual(enabledInGrok(three.home), ["notes", "pd-release"]);
      assert.deepEqual(disabledInGrok(three.home), ["pd-daily"]);
      three.engine.plugins.undo();
      assert.equal(fs.existsSync(three.at(PD_RELEASE)), false);
      assert.equal(fs.existsSync(three.at(PD_DAILY)), false);
      assert.deepEqual(enabledInGrok(three.home), ["notes"]);
      assert.deepEqual(disabledInGrok(three.home), ["pd-daily"]);
      three.engine.plugins.undo();
      assert.deepEqual(tree(three.at(PD_DAILY)), beforeEdit, "third Undo restores pd-daily on disk");
      assert.ok(grokCustody(three.home, PD_DAILY), "third Undo restores pd-daily ownership");
      assert.deepEqual(enabledInGrok(three.home), ["notes", "pd-daily"], "third Undo re-enables restored pd-daily in config.toml");
      assert.deepEqual(disabledInGrok(three.home), [], "third Undo clears pd-daily from disabled in config.toml");
    }
    three.engine.restore();
    assert.deepEqual(agentFiles(three.home), three.original);
  }
});

test("closing a Grok Build plugin in an earlier Grok home does not keep the active Grok home's activation when Undo removes its copy", { skip }, (t) => {
  const world = prepared(t);
  world.engine.on("Daily");
  const oldPlugin = world.at(PD_DAILY);
  const oldCustody = grokCustody(world.home, PD_DAILY);
  assert.ok(oldCustody);

  const newGrokHome = world.at(".grok-new");
  fs.mkdirSync(newGrokHome, { recursive: true });
  fs.writeFileSync(path.join(newGrokHome, "config.toml"), "[plugins]\nenabled = [\n  'other'\n]\n");
  const newEngine = openEngine({
    home: world.homes.packdeck,
    homes: { ...world.homes, grok: newGrokHome },
    allowRoots: [world.home],
    registerWithCli: false,
  });
  newEngine.off("Daily");
  applySet(newEngine, [{ op: "switch", id: "profile:Daily", enabled: true }]);
  const newPlugin = path.join(newGrokHome, "plugins", "pd-daily");
  assert.equal(fs.existsSync(newPlugin), true);
  assert.deepEqual(tomlStringArrayItems(fs.readFileSync(path.join(newGrokHome, "config.toml"), "utf8"), "plugins", "enabled").map(({ value }) => value), ["other", "pd-daily"]);

  closed([oldPlugin], () => {
    const res = newEngine.plugins.undo();
    assert.ok(res.effects.includes(leftPlugin(oldPlugin)), res.effects.join("\n"));
    assert.equal(res.effects.some((line) => RAW_ERROR.test(line) || REMOVAL_ADVICE.test(line)), false, res.effects.join("\n"));
  });
  assert.equal(fs.existsSync(newPlugin), false, "open copy in new Grok home removed");
  assert.deepEqual(
    tomlStringArrayItems(fs.readFileSync(path.join(newGrokHome, "config.toml"), "utf8"), "plugins", "enabled").map(({ value }) => value),
    ["other"],
    "new Grok home's config.toml drops pd-daily instead of leaking hold from closed old home",
  );
  assert.equal(fs.existsSync(oldPlugin), true, "closed copy in earlier Grok home left untouched");
  assert.deepEqual(grokCustody(world.home, PD_DAILY), oldCustody, "earlier Grok home ownership preserved");
});

test("two-set Undo with a closed plugin folder preserves ownership and restores byte-for-byte", { skip }, (t) => {
  const pathA = prepared(t);
  applySet(pathA.engine, [{ op: "switch", id: "profile:Daily", enabled: true }]);
  applySet(pathA.engine, [{ op: "add-member", profile: "profile:Daily", pack: `pack:${pathA.extra}` }]);
  closed([pathA.at(PD_DAILY)], () => {
    assert.ok(pathA.engine.plugins.undo().effects.includes(leftPlugin(pathA.at(PD_DAILY))));
  });
  pathA.engine.plugins.undo();
  assert.equal(fs.existsSync(pathA.at(PD_DAILY)), false);
  assert.deepEqual(agentFiles(pathA.home), pathA.original);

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
    assert.ok(undo1.effects.includes(leftPlugin(pathC.at(PD_DAILY))), undo1.effects.join("\n"));
    assert.equal(fs.existsSync(pathC.at(PD_RELEASE)), false);
    assert.deepEqual(enabledInGrok(pathC.home), ["pd-daily"]);
  });
  assert.deepEqual(grokCustody(pathC.home, PD_DAILY), custodyC);
  pathC.engine.restore();
  assert.equal(fs.existsSync(pathC.at(PD_DAILY)), false);
  assert.equal(fs.existsSync(pathC.at(GROK_CONFIG)), false);
  assert.deepEqual(agentFiles(pathC.home), pathC.original);
});

test("Undo restores Grok config.toml before rebuilding plugins so hook deduplication uses the settings Undo leaves behind", { skip }, (t) => {
  for (const closeRelease of [false, true]) {
    const world = prepared(t, { withHook: true });
    world.write(".claude/hooks/changed-files.sh", "#!/bin/sh\ngit diff --name-only main\n");
    fs.chmodSync(world.at(".claude/hooks/changed-files.sh"), 0o755);
    world.write(".claude/settings.json", JSON.stringify({
      hooks: { PostToolUse: [{ matcher: "Edit", hooks: [{ type: "command", command: world.at(".claude/hooks/changed-files.sh") }] }] },
    }, null, 2) + "\n");
    const original = agentFiles(world.home);

    world.engine.on("Daily");
    assert.equal(fs.existsSync(world.at(`${PD_DAILY}/hooks/hooks.json`)), false, "duplicate hook omitted before set");

    world.write(".packdeck/settings.json", JSON.stringify({ grokDedupeMode: "disable-compat" }, null, 2) + "\n");
    applySet(world.engine, [
      { op: "add-member", profile: "profile:Daily", pack: `pack:${world.extra}` },
      { op: "switch", id: "profile:Release", enabled: true },
    ]);
    assert.match(fs.readFileSync(world.at(GROK_CONFIG), "utf8"), /\[compat\.claude\]/);
    assert.equal(fs.existsSync(world.at(`${PD_DAILY}/hooks/hooks.json`)), true, "hook present while compat disabled");

    world.write(".packdeck/settings.json", JSON.stringify({ grokDedupeMode: "smart-omission" }, null, 2) + "\n");
    closed(closeRelease ? [world.at(PD_RELEASE)] : [], () => {
      const res = world.engine.plugins.undo();
      if (closeRelease) {
        assert.ok(res.effects.includes(leftPlugin(world.at(PD_RELEASE), "pd-release")), res.effects.join("\n"));
        assert.equal(res.effects.some((line) => REMOVAL_ADVICE.test(line)), false, res.effects.join("\n"));
      }
    });
    assert.doesNotMatch(fs.readFileSync(world.at(GROK_CONFIG), "utf8"), /\[compat\.claude\]/, "config.toml compat reverted");
    assert.equal(fs.existsSync(world.at(`${PD_DAILY}/hooks/hooks.json`)), false, `duplicate hook omitted after Undo (closeRelease=${closeRelease})`);
    world.engine.restore();
    assert.deepEqual(agentFiles(world.home), original);
  }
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
      // Edit after reopening mid-Undo so only explicit heldGrok tracking keeps the record.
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
  assert.equal(opened, true);
  assert.deepEqual(grokCustody(world.home, PD_DAILY), custodyBefore);
});

test("Undo names a closed unchanged recorded Grok plugin across permission modes, keeps readable audit findings, and picks alphabetically", { skip }, (t) => {
  for (const deny of [denyList, denyRead, denyEntry]) {
    const world = prepared(t);
    world.engine.on("Daily");
    world.engine.on("Release");
    applySet(world.engine, [{ op: "add-member", profile: "profile:Release", pack: `pack:${world.extra}` }]);
    const beforeDaily = tree(world.at(PD_DAILY));
    const custodyDaily = grokCustody(world.home, PD_DAILY);
    let effects: string[] = [];
    closed([world.at(PD_DAILY)], () => {
      effects = world.engine.plugins.undo().effects;
    }, deny);
    assert.ok(effects.includes(leftPlugin(world.at(PD_DAILY))), `names unchanged closed pd-daily (${deny.name}):\n${effects.join("\n")}`);
    assert.equal(effects.some((line) => RAW_ERROR.test(line) || UNTRUE_FOREIGN.test(line) || REMOVAL_ADVICE.test(line)), false, effects.join("\n"));
    if (deny !== denyList) {
      assert.deepEqual(effects.filter((line) => line.startsWith("Packdeck could not check ")), [uncheckedAudit(world.at(PD_DAILY))]);
    }
    assert.deepEqual(tree(world.at(PD_DAILY)), beforeDaily);
    assert.deepEqual(grokCustody(world.home, PD_DAILY), custodyDaily);
    assert.deepEqual(loadProfiles(path.join(world.home, ".packdeck")).find((p) => p.name === "Release")?.members.map((m) => m.packId), [world.bugs]);
    world.engine.restore();
    assert.deepEqual(agentFiles(world.home), world.original);
  }

  const twoSubs = prepared(t, { withHook: true });
  twoSubs.engine.on("Daily");
  applySet(twoSubs.engine, [{ op: "add-member", profile: "profile:Daily", pack: `pack:${twoSubs.extra}` }]);
  closed([twoSubs.at(`${PD_DAILY}/agents`), twoSubs.at(`${PD_DAILY}/hooks`)], () => {
    const effects = twoSubs.engine.plugins.undo().effects;
    assert.deepEqual(effects.filter((line) => line.includes("could not open")), [leftPlugin(twoSubs.at(`${PD_DAILY}/agents`))]);
    assert.equal(effects.some((line) => REMOVAL_ADVICE.test(line)), false, effects.join("\n"));
    assert.ok(effects.includes(uncheckedAudit(twoSubs.at(`${PD_DAILY}/hooks`))), effects.join("\n"));
  });

  const readableHook = prepared(t, { withHook: true });
  readableHook.engine.on("Daily");
  readableHook.engine.on("Release");
  applySet(readableHook.engine, [{ op: "add-member", profile: "profile:Release", pack: `pack:${readableHook.extra}` }]);
  readableHook.write(".packdeck/approvals.json", JSON.stringify({ version: 1, approvals: [] }, null, 2) + "\n");
  closed([readableHook.at(PD_DAILY)], () => {
    const effects = readableHook.engine.plugins.undo().effects;
    assert.ok(effects.includes(leftPlugin(readableHook.at(PD_DAILY))), effects.join("\n"));
    assert.ok(effects.some((line) => line.includes("hooks/hooks.json") && line.includes("pd-daily")), `readable unapproved hook stays reported:\n${effects.join("\n")}`);
  }, denyList);

  const hookWorld = prepared(t, { withHook: true });
  hookWorld.engine.on("Daily");
  hookWorld.engine.on("Release");
  applySet(hookWorld.engine, [{ op: "add-member", profile: "profile:Release", pack: `pack:${hookWorld.extra}` }]);
  hookWorld.write(".grok/hooks/changed-files.sh", "#!/bin/sh\ngit diff --name-only main\n");
  fs.chmodSync(hookWorld.at(".grok/hooks/changed-files.sh"), 0o755);
  hookWorld.write(".grok/hooks/mine.json", JSON.stringify({ hooks: { PostToolUse: [{ matcher: "Edit", hooks: [{ type: "command", command: hookWorld.at(".grok/hooks/changed-files.sh") }] }] } }));
  let hookEffects: string[] = [];
  closed([hookWorld.at(PD_DAILY)], () => {
    hookEffects = hookWorld.engine.plugins.undo().effects;
  });
  assert.ok(hookEffects.includes(leftPlugin(hookWorld.at(PD_DAILY))), hookEffects.join("\n"));
  assert.equal(hookEffects.some((line) => REMOVAL_ADVICE.test(line)), false, hookEffects.join("\n"));
  assert.deepEqual(loadProfiles(path.join(hookWorld.home, ".packdeck")).find((p) => p.name === "Release")?.members.map((m) => m.packId), [hookWorld.bugs]);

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

  // Empty 0o400 subfolder still fails traversal even though opendir succeeds with zero entries.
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
    tamper: (w: ReturnType<typeof prepared>) => { close?: string[]; deny?: typeof denyRead; expect: RegExp };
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
      name: "foreign folder placed where set removed pd-daily while ~/.grok/plugins denies listing (0300)",
      setup: (w) => w.engine.on("Daily"),
      operations: () => [{ op: "switch", id: "profile:Daily", enabled: false }],
      tamper: (w) => {
        fs.mkdirSync(w.at(PD_DAILY), { recursive: true });
        fs.writeFileSync(w.at(`${PD_DAILY}/mine.txt`), "mine");
        return { close: [w.at(GROK_PLUGINS)], deny: denyList, expect: /pd-daily changed after this set/ };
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
    const { close = [], deny = denyRead, expect } = item.tamper(world);
    const packdeckFile = (name: string) => fs.readFileSync(path.join(world.home, ".packdeck", name), "utf8");
    const treeIdentities = (roots: string[]) => {
      const seen = new Map<string, string>();
      const walk = (rel: string) => {
        const full = world.at(rel);
        const stat = fs.lstatSync(full, { bigint: true, throwIfNoEntry: false });
        if (!stat) return;
        if (stat.isSymbolicLink()) {
          seen.set(rel, `link:${fs.readlinkSync(full)}:${stat.dev}:${stat.ino}`);
          return;
        }
        seen.set(rel, `${stat.isDirectory() ? "dir" : "file"}:${stat.dev}:${stat.ino}`);
        if (!stat.isDirectory()) return;
        for (const entry of fs.readdirSync(full, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
          if (entry.isDirectory() || entry.isSymbolicLink()) walk(`${rel}/${entry.name}`);
        }
      };
      for (const root of roots) walk(root);
      return seen;
    };
    const trackedPaths = [PD_DAILY, GROK_PLUGINS, "moved-daily", "moved-plugins"];
    const historyBefore = packdeckFile("plugin-history.json");
    const stateBefore = packdeckFile("state.json");
    const profilesBefore = packdeckFile("profiles.json");
    const identitiesBefore = treeIdentities(trackedPaths);
    const filesBefore = filesOf(world.home);
    closed(close, () => {
      assert.throws(() => world.engine.plugins.undo(), (error: Error) => {
        assert.match(error.message, expect, item.name);
        assert.doesNotMatch(error.message, RAW_ERROR, item.name);
        return true;
      }, item.name);
    }, deny);
    assert.equal(packdeckFile("plugin-history.json"), historyBefore, `${item.name}: History unchanged`);
    assert.equal(packdeckFile("state.json"), stateBefore, `${item.name}: state.json unchanged`);
    assert.equal(packdeckFile("profiles.json"), profilesBefore, `${item.name}: profiles.json unchanged`);
    assert.deepEqual(treeIdentities(trackedPaths), identitiesBefore, `${item.name}: directory identities and link targets unchanged`);
    assert.deepEqual(filesOf(world.home), filesBefore, `${item.name}: every protected file and tree unchanged`);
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
    assert.ok(out.includes(uncheckedAudit(world.at(PD_DAILY))), `CLI output includes explicit audit warning:\n${out}`);
    assert.doesNotMatch(out, RAW_ERROR);
    assert.doesNotMatch(out, UNTRUE_FOREIGN);
    assert.doesNotMatch(out, REMOVAL_ADVICE);
  });

  assert.deepEqual(tree(world.at(PD_DAILY)), beforePlugin);
  assert.deepEqual(loadProfiles(path.join(world.home, ".packdeck")).find((p) => p.name === "Daily")?.members.map((m) => m.packId), [world.team]);

  const restore = cli("restore");
  assert.equal(restore.status, 0, `CLI restore failed:\n${restore.stdout}\nstderr: ${restore.stderr}`);
  assert.deepEqual(agentFiles(world.home), world.original);
});
