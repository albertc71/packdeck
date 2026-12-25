// Intent: after the skill inside a skill's folder is switched off, the outer skill can be switched off too, and
// switching each on again puts both folders back where they were with their original permissions. VISION.md: Packdeck
// changes only what it can match to its own record, never overwrites a file or folder created or edited by hand, and
// undoes a switch that fails part way.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { packSwitchState } from "../desktop/src/panel/hub-shared.ts";
import { openEngine } from "../src/engine.ts";
import { defaultHomes } from "../src/paths.ts";
import { restoreQuarantinedSkill, switchRoutes, undoMergedRestore } from "../src/quarantine.ts";
import { loadQuarantine } from "../src/store.ts";
import { scratchFolder } from "./scratch-folder.ts";
import { moveTest, onAnotherDisk, openAll, under } from "./two-disks.ts";

function skill(folder: string, name: string, description: string, extras: Record<string, string> = {}) {
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, "SKILL.md"), `---\nname: ${name}\ndescription: ${description}\n---\n\nFollow the repository checks.\n`);
  for (const [rel, content] of Object.entries(extras)) {
    const full = path.join(folder, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  }
}

function setDirMode(dir: string, mode: number) {
  if (process.platform !== "win32") fs.chmodSync(dir, mode);
}

function tree(root: string, at = ""): string[] {
  if (!fs.existsSync(root)) return [];
  return fs.readdirSync(path.join(root, at), { withFileTypes: true })
    .sort((a, b) => a.name.localeCompare(b.name))
    .flatMap((entry) => {
      const rel = at ? `${at}/${entry.name}` : entry.name;
      const full = path.join(root, rel);
      if (entry.isSymbolicLink()) return [`${rel} -> ${fs.readlinkSync(full)}`];
      if (entry.isDirectory()) {
        const mode = process.platform === "win32" ? "" : ` (${(fs.lstatSync(full).mode & 0o777).toString(8)})`;
        return [`${rel}/${mode}`, ...tree(root, rel)];
      }
      return [`${rel}: ${fs.readFileSync(full, "utf8")}`];
    });
}

function permutations<T>(items: readonly T[]): T[][] {
  if (items.length <= 1) return [[...items]];
  const out: T[][] = [];
  for (let i = 0; i < items.length; i++) {
    const rest = [...items.slice(0, i), ...items.slice(i + 1)];
    for (const tail of permutations(rest)) out.push([items[i], ...tail]);
  }
  return out;
}

function pathContains(parent: string, child: string): boolean {
  const rel = path.relative(parent, child);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

function assertDisjointQuarantine(home: string) {
  const entries = loadQuarantine(home).filter((e) => !e.isSymlink);
  for (let i = 0; i < entries.length; i++) {
    for (let j = i + 1; j < entries.length; j++) {
      const a = path.resolve(entries[i].quarantinePath);
      const b = path.resolve(entries[j].quarantinePath);
      const normA = process.platform === "win32" ? a.toLowerCase() : a;
      const normB = process.platform === "win32" ? b.toLowerCase() : b;
      assert.notEqual(normA, normB, `quarantine paths must not match: ${a}`);
      assert.equal(pathContains(normA, normB), false, `${b} must not lie inside ${a}`);
      assert.equal(pathContains(normB, normA), false, `${a} must not lie inside ${b}`);
    }
  }
}

type Layout = {
  what: string;
  // Skills in deepest-first off order; outer is last.
  offOrder: string[];
  pressesToOff: number;
  make: (skillsDir: string) => void;
};

const layouts: Layout[] = [
  {
    what: "direct inner skill (suite -> suite/lint)",
    offOrder: ["suite/lint", "suite"],
    pressesToOff: 2,
    make: (skills) => {
      skill(path.join(skills, "suite"), "suite", "Runs every check the project has", { "notes.md": "Suite guide\n" });
      skill(path.join(skills, "suite", "lint"), "lint", "Runs the linter alone", { "rules.md": "Lint rules\n" });
      setDirMode(path.join(skills, "suite"), 0o700);
    },
  },
  {
    what: "subfolder inner skill with sibling files (suite -> suite/tools/lint)",
    offOrder: ["suite/tools/lint", "suite"],
    pressesToOff: 2,
    make: (skills) => {
      skill(path.join(skills, "suite"), "suite", "Runs every check the project has", {
        "tools/helper.md": "Shared helper\n",
        "tools/extra/info.md": "More info\n",
      });
      skill(path.join(skills, "suite", "tools", "lint"), "lint", "Runs the linter alone", { "rules.md": "Lint rules\n" });
      setDirMode(path.join(skills, "suite", "tools"), 0o700);
      setDirMode(path.join(skills, "suite"), 0o700);
    },
  },
  {
    what: "two sibling inner skills (suite -> suite/lint and suite/fmt)",
    offOrder: ["suite/lint", "suite/fmt", "suite"],
    pressesToOff: 2,
    make: (skills) => {
      skill(path.join(skills, "suite"), "suite", "Runs every check the project has", { "tools/helper.md": "Helper\n" });
      skill(path.join(skills, "suite", "lint"), "lint", "Runs the linter alone");
      skill(path.join(skills, "suite", "fmt"), "fmt", "Formats source files");
      setDirMode(path.join(skills, "suite"), 0o700);
    },
  },
  {
    what: "three-level nesting (suite -> suite/sub -> suite/sub/lint)",
    offOrder: ["suite/sub/lint", "suite/sub", "suite"],
    pressesToOff: 3,
    make: (skills) => {
      skill(path.join(skills, "suite"), "suite", "Top level suite", { "top.md": "Top file\n" });
      skill(path.join(skills, "suite", "sub"), "sub", "Middle level checks", { "mid.md": "Mid file\n" });
      skill(path.join(skills, "suite", "sub", "lint"), "lint", "Deepest linter", { "leaf.md": "Leaf file\n" });
      setDirMode(path.join(skills, "suite", "sub"), 0o700);
      setDirMode(path.join(skills, "suite"), 0o700);
    },
  },
];

const places: Array<{ rootId: "cursor" | "agents"; agents: Array<"cursor" | "codex" | "grok" | "kimi">; quarantineHarness: "cursor" | "kimi" }> = [
  { rootId: "cursor", agents: ["cursor"], quarantineHarness: "cursor" },
  { rootId: "agents", agents: ["codex", "grok", "kimi"], quarantineHarness: "kimi" },
];

function setupPlace(t: TestContext, place: typeof places[number], layout: Layout) {
  const home = scratchFolder(t, "packdeck-nested-q-");
  const homes = defaultHomes(home);
  for (const agent of place.agents) fs.mkdirSync(homes[agent]!, { recursive: true });
  const skills = homes.skillRoots.find((r) => r.id === place.rootId)!.path;
  layout.make(skills);
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [home], registerWithCli: false });
  engine.scan();
  const packId = `installed:${place.rootId}`;
  const assertCleanConfigs = (label: string) => {
    if (place.rootId !== "agents") return;
    const codexFile = path.join(homes.codex, "config.toml");
    const grokFile = path.join(homes.grok, "config.toml");
    if (fs.existsSync(codexFile)) assert.doesNotMatch(fs.readFileSync(codexFile, "utf8"), /enabled = false/, `codex clean: ${label}`);
    if (fs.existsSync(grokFile)) assert.doesNotMatch(fs.readFileSync(grokFile, "utf8"), /suite|lint|fmt|sub/, `grok clean: ${label}`);
  };
  return { home, homes, skills, engine, packId, assertCleanConfigs };
}

// Formal verification bounded check:
// Rule: Once every skill inside a skill's folder is switched off, the outer skill can be switched off too, and switching
// them back on in any order, together, or through Restore puts every folder and agent setting back where it was while
// leaving any unexpected file or folder untouched.
test("bounded check: once inner skills are off, outer skills switch off into disjoint quarantine and restore in every permutation, via folder switch, off-on-off cycle, and Restore", (t) => {
  let cases = 0;
  for (const place of places) {
    for (const layout of layouts) {
      const orders = permutations(layout.offOrder);
      // 1. Every permutation of switching back on one by one.
      for (const restoreOrder of orders) {
        const label = `${place.rootId}, ${layout.what}, restore [${restoreOrder.join(" -> ")}]`;
        const { homes, skills, engine, packId, assertCleanConfigs } = setupPlace(t, place, layout);
        const before = tree(skills);

        assert.throws(
          () => engine.toggleInstalledSkill({ packId, relativePath: "suite", harness: place.quarantineHarness, enabled: false }),
          /contains nested skills/i,
          `refused while nested: ${label}`,
        );

        for (const rel of layout.offOrder) {
          engine.toggleInstalledSkill({ packId, relativePath: rel, enabled: false });
        }
        assert.deepEqual(tree(skills), [], `all moved off disk: ${label}`);
        assert.equal(loadQuarantine(homes.packdeck).length, layout.offOrder.length, `all recorded: ${label}`);
        assertDisjointQuarantine(homes.packdeck);

        const restored = new Set<string>();
        for (const rel of restoreOrder) {
          engine.toggleInstalledSkill({ packId, relativePath: rel, enabled: true });
          restored.add(rel);
          const inv = engine.installed();
          for (const checkRel of layout.offOrder) {
            const view = inv.find((item) => item.packId === packId && item.relativePath === checkRel);
            assert.ok(view, `listed after restoring ${rel}: ${checkRel} (${label})`);
            if (restored.has(checkRel)) {
              assert.equal(view.quarantined, false, `${checkRel} no longer quarantined after ${rel} (${label})`);
              assert.ok(view.states.every((s) => s.status === "on"), `${checkRel} on for all found agents (${label})`);
            } else {
              assert.equal(view.quarantined, true, `${checkRel} stays quarantined (${label})`);
            }
          }
        }
        assert.deepEqual(tree(skills), before, `exact tree restored: ${label}`);
        assert.deepEqual(loadQuarantine(homes.packdeck), [], `manifest empty: ${label}`);
        assert.deepEqual(tree(path.join(homes.packdeck, "disabled")), [], `disabled pruned clean: ${label}`);
        assertCleanConfigs(label);
        cases += 1;
      }

      // 2. Folder switch (packSwitch) off repeatedly until all off, then on once.
      {
        const label = `${place.rootId}, ${layout.what}, packSwitch`;
        const { homes, skills, engine, packId, assertCleanConfigs } = setupPlace(t, place, layout);
        const before = tree(skills);
        const switchState = () => packSwitchState({ id: packId, author: "", source: "", skills: [] }, engine.installed(), () => assert.fail("installed folder reads from inventory"));

        for (let press = 0; press < layout.pressesToOff; press++) {
          assert.equal(switchState().checked, true, `checked before press ${press + 1}: ${label}`);
          engine.packSwitch(packId, false);
        }
        assert.equal(switchState().checked, false, `off after ${layout.pressesToOff} presses: ${label}`);
        assert.equal(switchState().statusText, "Off", `status Off: ${label}`);
        assert.deepEqual(tree(skills), [], `folder empty after packSwitch off: ${label}`);
        assertDisjointQuarantine(homes.packdeck);

        engine.packSwitch(packId, true);
        assert.equal(switchState().checked, true, `on after packSwitch true: ${label}`);
        assert.deepEqual(tree(skills), before, `exact tree after packSwitch on: ${label}`);
        assert.deepEqual(loadQuarantine(homes.packdeck), [], `manifest empty after packSwitch on: ${label}`);
        assert.deepEqual(tree(path.join(homes.packdeck, "disabled")), [], `disabled pruned after packSwitch on: ${label}`);
        assertCleanConfigs(label);
        cases += 1;
      }

      // 3. Restore from all-off state AND from inner-on/outer-off state.
      for (const restoreInnerFirst of [false, true]) {
        const label = `${place.rootId}, ${layout.what}, restore (innerOn=${restoreInnerFirst})`;
        const { homes, skills, engine, packId, assertCleanConfigs } = setupPlace(t, place, layout);
        const before = tree(skills);
        for (const rel of layout.offOrder) engine.toggleInstalledSkill({ packId, relativePath: rel, enabled: false });
        if (restoreInnerFirst) engine.toggleInstalledSkill({ packId, relativePath: layout.offOrder[0], enabled: true });

        engine.restore();
        assert.deepEqual(tree(skills), before, `exact tree after Restore: ${label}`);
        assert.deepEqual(loadQuarantine(homes.packdeck), [], `manifest empty after Restore: ${label}`);
        assert.deepEqual(tree(path.join(homes.packdeck, "disabled")), [], `disabled pruned after Restore: ${label}`);
        assertCleanConfigs(label);
        cases += 1;
      }

      // 4. Inner switched on while outer stays off, then inner switched off again (empty shell pruned), then both restored.
      {
        const label = `${place.rootId}, ${layout.what}, inner on-then-off cycle`;
        const { homes, skills, engine, packId, assertCleanConfigs } = setupPlace(t, place, layout);
        const before = tree(skills);
        for (const rel of layout.offOrder) engine.toggleInstalledSkill({ packId, relativePath: rel, enabled: false });
        const deepest = layout.offOrder[0];
        engine.toggleInstalledSkill({ packId, relativePath: deepest, enabled: true });
        assert.ok(fs.existsSync(path.join(skills, deepest, "SKILL.md")), label);
        engine.toggleInstalledSkill({ packId, relativePath: deepest, enabled: false });
        assert.deepEqual(tree(skills), [], `empty outer shell pruned after inner off again: ${label}`);
        assertDisjointQuarantine(homes.packdeck);
        for (const rel of [...layout.offOrder].reverse()) engine.toggleInstalledSkill({ packId, relativePath: rel, enabled: true });
        assert.deepEqual(tree(skills), before, `exact tree after cycle: ${label}`);
        assertCleanConfigs(label);
        cases += 1;
      }
    }
  }
  assert.equal(cases, places.length * (2 * (2 + 4) + 2 * (6 + 4)));
});

test("unexpected files, stray quarantine entries, unrecorded disabled folders, symlinks, and tampered copies stay safe", (t) => {
  // 1a. Stray file beside quarantined inner skill in disabled/<root>/suite still lets outer suite switch off into .nested and leaves the stray file intact.
  {
    const { homes, skills, engine, packId } = setupPlace(t, places[0], layouts[0]);
    const before = tree(skills);
    engine.toggleInstalledSkill({ packId, relativePath: "suite/lint", enabled: false });
    const stray = path.join(homes.packdeck, "disabled", "cursor", "suite", ".DS_Store");
    fs.writeFileSync(stray, "finder metadata\n");
    engine.toggleInstalledSkill({ packId, relativePath: "suite", enabled: false });
    assert.deepEqual(tree(skills), []);
    assert.equal(fs.readFileSync(stray, "utf8"), "finder metadata\n");
    assertDisjointQuarantine(homes.packdeck);
    engine.toggleInstalledSkill({ packId, relativePath: "suite/lint", enabled: true });
    engine.toggleInstalledSkill({ packId, relativePath: "suite", enabled: true });
    assert.deepEqual(tree(skills), before);
    assert.equal(fs.readFileSync(stray, "utf8"), "finder metadata\n");
  }

  // 1b. Unrecorded folder in disabled/<root>/changelog (with no recorded manifest entry overlapping it) is still refused.
  {
    const { homes, skills, engine, packId } = setupPlace(t, places[0], layouts[0]);
    skill(path.join(skills, "changelog"), "changelog", "Writes release notes");
    engine.scan();
    const rogue = path.join(homes.packdeck, "disabled", "cursor", "changelog");
    fs.mkdirSync(rogue, { recursive: true });
    fs.writeFileSync(path.join(rogue, "SKILL.md"), "unrecorded copy\n");
    assert.throws(() => engine.toggleInstalledSkill({ packId, relativePath: "changelog", enabled: false }), /already exists/);
    assert.equal(fs.readFileSync(path.join(rogue, "SKILL.md"), "utf8"), "unrecorded copy\n");
    assert.ok(fs.existsSync(path.join(skills, "changelog", "SKILL.md")));
  }

  // 2. Hand-created file inside <root>/suite while suite is off and suite/lint is on refuses restore of suite.
  {
    const { skills, engine, packId } = setupPlace(t, places[0], layouts[0]);
    engine.toggleInstalledSkill({ packId, relativePath: "suite/lint", enabled: false });
    engine.toggleInstalledSkill({ packId, relativePath: "suite", enabled: false });
    engine.toggleInstalledSkill({ packId, relativePath: "suite/lint", enabled: true });
    const hand = path.join(skills, "suite", "hand-edit.md");
    fs.writeFileSync(hand, "my manual note\n");
    assert.throws(() => engine.toggleInstalledSkill({ packId, relativePath: "suite", enabled: true }), /hand-edit\.md already exists/);
    assert.equal(fs.readFileSync(hand, "utf8"), "my manual note\n");
    assert.ok(fs.existsSync(path.join(skills, "suite", "lint", "SKILL.md")));
    fs.rmSync(hand);
    engine.toggleInstalledSkill({ packId, relativePath: "suite", enabled: true });
    assert.ok(fs.existsSync(path.join(skills, "suite", "SKILL.md")));
  }

  // 3. Hand-created empty folder at <root>/suite while BOTH suite and suite/lint are still off refuses restore of suite.
  {
    const { skills, engine, packId } = setupPlace(t, places[0], layouts[0]);
    engine.toggleInstalledSkill({ packId, relativePath: "suite/lint", enabled: false });
    engine.toggleInstalledSkill({ packId, relativePath: "suite", enabled: false });
    fs.mkdirSync(path.join(skills, "suite"));
    assert.throws(() => engine.toggleInstalledSkill({ packId, relativePath: "suite", enabled: true }), /already exists/);
    assert.deepEqual(fs.readdirSync(path.join(skills, "suite")), []);
  }

  // 4. Unexpected symlink in place of ancestor folder <root>/suite/tools refuses merge-restore.
  {
    const { home, skills, engine, packId } = setupPlace(t, places[0], layouts[1]);
    engine.toggleInstalledSkill({ packId, relativePath: "suite/tools/lint", enabled: false });
    engine.toggleInstalledSkill({ packId, relativePath: "suite", enabled: false });
    engine.toggleInstalledSkill({ packId, relativePath: "suite/tools/lint", enabled: true });
    const outside = path.join(home, "outside-tools");
    const toolsLink = path.join(skills, "suite", "tools");
    fs.renameSync(toolsLink, outside);
    fs.symlinkSync(outside, toolsLink, process.platform === "win32" ? "junction" : "dir");
    const outsideBefore = tree(outside);
    assert.throws(() => engine.toggleInstalledSkill({ packId, relativePath: "suite", enabled: true }), /tools already exists/);
    assert.ok(fs.lstatSync(toolsLink).isSymbolicLink(), "symlink left untouched");
    assert.deepEqual(tree(outside), outsideBefore, "linked folder left untouched");
  }

  // 5. Tampered quarantined outer copy refuses merge-restore and leaves inner skill untouched.
  {
    const { homes, skills, engine, packId } = setupPlace(t, places[0], layouts[0]);
    engine.toggleInstalledSkill({ packId, relativePath: "suite/lint", enabled: false });
    engine.toggleInstalledSkill({ packId, relativePath: "suite", enabled: false });
    engine.toggleInstalledSkill({ packId, relativePath: "suite/lint", enabled: true });
    const suiteEntry = loadQuarantine(homes.packdeck).find((e) => e.relativePath === "suite")!;
    fs.appendFileSync(path.join(suiteEntry.quarantinePath, "SKILL.md"), "\ntampered\n");
    assert.throws(() => engine.toggleInstalledSkill({ packId, relativePath: "suite", enabled: true }), /no longer matches the recorded skill/);
    assert.ok(fs.existsSync(path.join(skills, "suite", "lint", "SKILL.md")));
    assert.equal(fs.existsSync(path.join(skills, "suite", "SKILL.md")), false);
  }
});

test("symlink inner skill switched off, then outer off, then restored inner-first puts both back", (t) => {
  const home = scratchFolder(t, "packdeck-nested-link-");
  const homes = defaultHomes(home);
  fs.mkdirSync(homes.cursor!, { recursive: true });
  const skills = homes.skillRoots.find((r) => r.id === "cursor")!.path;
  const external = path.join(home, "team", "lint");
  skill(external, "lint", "Shared external lint skill");
  skill(path.join(skills, "suite"), "suite", "Runs every check", { "notes.md": "Notes\n" });
  fs.symlinkSync(external, path.join(skills, "suite", "lint"), process.platform === "win32" ? "junction" : "dir");
  const before = tree(skills);
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [home], registerWithCli: false });
  engine.scan();

  engine.toggleInstalledSkill({ packId: "installed:cursor", relativePath: "suite/lint", enabled: false });
  engine.toggleInstalledSkill({ packId: "installed:cursor", relativePath: "suite", enabled: false });
  assert.deepEqual(tree(skills), []);

  engine.toggleInstalledSkill({ packId: "installed:cursor", relativePath: "suite/lint", enabled: true });
  engine.toggleInstalledSkill({ packId: "installed:cursor", relativePath: "suite", enabled: true });
  assert.deepEqual(tree(skills), before);
  assert.ok(fs.lstatSync(path.join(skills, "suite", "lint")).isSymbolicLink());
});

moveTest("cross-device EXDEV quarantine and merge-restore copy, verify, and clean up without losing files", (t) => {
  let disabled = "";
  // Registered ahead of the removal of the scratch folder, which a closed folder would stop.
  t.after(() => { t.mock.reset(); openAll(disabled); });
  const { homes, skills, engine, packId } = setupPlace(t, places[0], layouts[1]);
  const before = tree(skills);
  disabled = path.join(homes.packdeck, "disabled");
  onAnotherDisk(t, disabled);

  engine.toggleInstalledSkill({ packId, relativePath: "suite/tools/lint", enabled: false });
  engine.toggleInstalledSkill({ packId, relativePath: "suite", enabled: false });
  assert.deepEqual(tree(skills), []);
  assertDisjointQuarantine(homes.packdeck);

  engine.toggleInstalledSkill({ packId, relativePath: "suite/tools/lint", enabled: true });
  engine.toggleInstalledSkill({ packId, relativePath: "suite", enabled: true });
  assert.deepEqual(tree(skills), before);
  assert.deepEqual(loadQuarantine(homes.packdeck), []);
  // On Linux the folder each move was made in stays closed for the next one.
  assert.deepEqual(process.platform === "linux" ? under(disabled) : tree(disabled), []);
});

test("rollback of a merge-restore puts only the outer skill back in quarantine and leaves the inner skill intact", (t) => {
  const { home, homes, skills, engine, packId } = setupPlace(t, places[1], layouts[1]);
  engine.toggleInstalledSkill({ packId, relativePath: "suite/tools/lint", enabled: false });
  engine.toggleInstalledSkill({ packId, relativePath: "suite", enabled: false });
  engine.toggleInstalledSkill({ packId, relativePath: "suite/tools/lint", enabled: true });
  const beforeFailedRestore = tree(skills);
  const suiteBefore = loadQuarantine(homes.packdeck).find((e) => e.relativePath === "suite")!;
  const qTreeBefore = tree(suiteBefore.quarantinePath);

  let tripped = false;
  const failingEngine = openEngine({
    home: homes.packdeck,
    homes,
    allowRoots: [home],
    registerWithCli: false,
    beforeWrite: (file) => {
      if (file.endsWith("config.toml")) {
        tripped = true;
        throw new Error("Simulated config write failure");
      }
    },
  });
  assert.throws(
    () => failingEngine.toggleInstalledSkill({ packId, relativePath: "suite", enabled: true }),
    (error: Error) => {
      assert.match(error.message, /Simulated config write failure/);
      assert.doesNotMatch(error.message, /rollback had errors/i);
      return true;
    },
  );
  assert.equal(tripped, true, "failure actually triggered during applySwitches after merge-restore");
  assert.deepEqual(tree(skills), beforeFailedRestore, "inner skill stays untouched and outer files rolled back");
  const suiteAfter = loadQuarantine(homes.packdeck).find((e) => e.relativePath === "suite");
  assert.ok(suiteAfter, "outer skill still recorded in manifest after rollback");
  assert.deepEqual(tree(suiteAfter.quarantinePath), qTreeBefore, "quarantined outer copy restored whole on rollback");
  if (process.platform !== "win32") {
    assert.equal(fs.lstatSync(suiteAfter.quarantinePath).mode & 0o777, 0o700, "outer folder permissions preserved on rollback");
  }
});

test("multi-skill restore orders outer before inner by originalPath, rolls back cleanly when both start off, and undoMergedRestore updates replaced routes", (t) => {
  // 1. Both skills start off; caller passes inner first where quarantine paths have equal depth.
  {
    const { home, homes, skills, engine, packId } = setupPlace(t, places[1], layouts[0]);
    engine.toggleInstalledSkill({ packId, relativePath: "suite/lint", enabled: false });
    engine.toggleInstalledSkill({ packId, relativePath: "suite", enabled: false });
    const qBefore = new Map(loadQuarantine(homes.packdeck).map((e) => [e.relativePath, tree(e.quarantinePath)]));

    const renameTargets: string[] = [];
    const origRename = fs.renameSync;
    const mockRename = t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
      renameTargets.push(String(to));
      origRename(from, to);
    });

    let tripped = false;
    const failingEngine = openEngine({
      home: homes.packdeck,
      homes,
      allowRoots: [home],
      registerWithCli: false,
      beforeWrite: (file) => {
        if (file.endsWith("config.toml")) {
          tripped = true;
          throw new Error("Simulated config write failure");
        }
      },
    });
    assert.throws(
      () => failingEngine.toggleInstalledMany({
        items: [
          { packId, relativePath: "suite/lint" },
          { packId, relativePath: "suite" },
        ],
        enabled: true,
      }),
      (error: Error) => {
        assert.match(error.message, /Simulated config write failure/);
        assert.doesNotMatch(error.message, /rollback had errors/i);
        return true;
      },
    );
    mockRename.mock.restore();
    assert.equal(tripped, true);
    const suiteIdx = renameTargets.indexOf(path.join(skills, "suite"));
    const lintIdx = renameTargets.indexOf(path.join(skills, "suite", "lint"));
    assert.ok(suiteIdx >= 0 && lintIdx > suiteIdx, `outer suite must restore before suite/lint: ${JSON.stringify(renameTargets)}`);
    assert.ok(!renameTargets.some((target) => path.basename(target).startsWith(".packdeck-merge-")), "no merge-restore needed when both start off");
    assert.deepEqual(tree(skills), [], "neither skill stranded on disk after multi-skill rollback");
    const after = loadQuarantine(homes.packdeck);
    assert.equal(after.length, 2, "both skills remain recorded in manifest after rollback");
    for (const entry of after) {
      assert.deepEqual(tree(entry.quarantinePath), qBefore.get(entry.relativePath));
      if (entry.relativePath === "suite" && process.platform !== "win32") {
        assert.equal(fs.lstatSync(entry.quarantinePath).mode & 0o777, 0o700);
      }
    }
  }

  // 2. undoMergedRestore updates routes for the replaced outer directory so subsequent rollback steps on inner skills pass routes.confirm.
  {
    const { home, homes, skills, engine, packId } = setupPlace(t, places[0], layouts[1]);
    engine.toggleInstalledSkill({ packId, relativePath: "suite/tools/lint", enabled: false });
    engine.toggleInstalledSkill({ packId, relativePath: "suite", enabled: false });
    engine.toggleInstalledSkill({ packId, relativePath: "suite/tools/lint", enabled: true });
    const suiteEntry = loadQuarantine(homes.packdeck).find((e) => e.relativePath === "suite")!;
    const lintPath = path.join(skills, "suite", "tools", "lint");
    const routes = switchRoutes(lintPath);
    const mergeUndo = restoreQuarantinedSkill(homes.packdeck, suiteEntry, [home]);
    assert.ok(mergeUndo, "merge-restore returned undo metadata");
    routes.replaced(suiteEntry.originalPath);
    undoMergedRestore(homes.packdeck, suiteEntry, mergeUndo, routes);
    assert.doesNotThrow(() => routes.confirm(lintPath, "lint", "folder"));
  }
});

test("reading a moved skill, linksBefore, Organizer, and Plugins removal + Undo work when nested skills are quarantined", async (t) => {
  const home = scratchFolder(t, "packdeck-nested-plugin-");
  const homes = defaultHomes(home);
  const agentRoot = path.join(home, ".orbit");
  const skills = path.join(agentRoot, "skills");
  skill(path.join(skills, "suite"), "suite", "Runs every check", { "shared.md": "Outer shared doc\n" });
  skill(path.join(skills, "suite", "lint"), "lint", "Runs linter", { "rules.md": "Inner lint rules\n" });
  setDirMode(path.join(skills, "suite"), 0o700);
  const before = tree(skills);
  const engine = openEngine({
    home: homes.packdeck,
    homes,
    allowRoots: [home],
    registerWithCli: false,
    accountsHome: path.join(home, "accounts"),
    agy: () => null,
  });

  const addSet = {
    operations: [{
      op: "add" as const,
      id: "agent:orbit",
      manifest: {
        id: "orbit",
        name: "Orbit",
        skills: [{ path: skills, switch: "quarantine" as const }],
        reload: "Restart Orbit",
      },
    }],
  };
  const checkedAdd = engine.plugins.check(addSet);
  assert.equal(checkedAdd.ok, true, JSON.stringify(checkedAdd.refusals));
  engine.plugins.apply(addSet, checkedAdd.digest);

  const packId = "installed:agent-orbit-0";
  engine.toggleInstalledSkill({ packId, relativePath: "suite/lint", enabled: false });
  engine.toggleInstalledSkill({ packId, relativePath: "suite", enabled: false });
  assert.deepEqual(tree(skills), []);

  const readOuter = engine.read(packId, "suite", "SKILL.md", "suite");
  assert.match(readOuter.text ?? "", /Runs every check/);
  const readInner = engine.read(packId, "lint", "rules.md", "suite/lint");
  assert.match(readInner.text ?? "", /Inner lint rules/);

  const org = await engine.organizerRequest();
  assert.ok(org.keys.includes(`${packId}:suite`), `organizer finds outer skill in .nested: ${org.keys.join(", ")}`);
  assert.ok(org.keys.includes(`${packId}:suite/lint`), `organizer finds inner skill: ${org.keys.join(", ")}`);

  const removeSet = { operations: [{ op: "remove" as const, id: "agent:orbit" }] };
  const checkedRemove = engine.plugins.check(removeSet);
  assert.equal(checkedRemove.ok, true, JSON.stringify(checkedRemove.refusals));
  engine.plugins.apply(removeSet, checkedRemove.digest);
  assert.deepEqual(tree(skills), before, "Agent removal restored both nested skills");
  assert.deepEqual(loadQuarantine(homes.packdeck), []);

  engine.plugins.undo();
  assert.deepEqual(tree(skills), [], "Undo returned both skills to quarantine");
  assert.equal(loadQuarantine(homes.packdeck).length, 2);

  // Merge-restore inside a journaled change set when the inner skill is already back on disk.
  engine.toggleInstalledSkill({ packId, relativePath: "suite/lint", enabled: true });
  const lintOnlyTree = tree(skills);
  const checkedRemove2 = engine.plugins.check(removeSet);
  assert.equal(checkedRemove2.ok, true, JSON.stringify(checkedRemove2.refusals));
  engine.plugins.apply(removeSet, checkedRemove2.digest);
  assert.deepEqual(tree(skills), before, "Agent removal merged suite around lint");
  assert.deepEqual(loadQuarantine(homes.packdeck), []);

  engine.plugins.undo();
  assert.deepEqual(tree(skills), lintOnlyTree, "Undo returned suite to quarantine while keeping lint on disk");
  assert.deepEqual(loadQuarantine(homes.packdeck).map((e) => e.relativePath), ["suite"]);
});

test("linksBefore maps a relative link targeting a nested quarantined skill to the inner folder, not the outer folder", {
  skip: process.platform === "win32" && "File symlinks require elevated privileges on Windows",
}, (t) => {
  const home = scratchFolder(t, "packdeck-nested-linksbefore-");
  const homes = defaultHomes(home);
  fs.mkdirSync(homes.cursor!, { recursive: true });
  const skills = homes.skillRoots.find((r) => r.id === "cursor")!.path;
  skill(path.join(skills, "suite"), "suite", "Runs every check");
  skill(path.join(skills, "suite", "lint"), "lint", "Runs linter");
  fs.mkdirSync(path.join(skills, "alias"), { recursive: true });
  fs.symlinkSync(path.join("..", "suite", "lint", "SKILL.md"), path.join(skills, "alias", "SKILL.md"));
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [home], registerWithCli: false });
  engine.scan();

  // Quarantine alias first, then cycle suite/lint so manifest.json lists suite BEFORE suite/lint.
  engine.toggleInstalledSkill({ packId: "installed:cursor", relativePath: "alias", enabled: false });
  engine.toggleInstalledSkill({ packId: "installed:cursor", relativePath: "suite/lint", enabled: false });
  engine.toggleInstalledSkill({ packId: "installed:cursor", relativePath: "suite", enabled: false });
  engine.toggleInstalledSkill({ packId: "installed:cursor", relativePath: "suite/lint", enabled: true });
  engine.toggleInstalledSkill({ packId: "installed:cursor", relativePath: "suite/lint", enabled: false });
  assert.deepEqual(loadQuarantine(homes.packdeck).map((e) => e.relativePath), ["alias", "suite", "suite/lint"]);

  const read = engine.read("installed:cursor", "lint", "SKILL.md", "alias");
  assert.match(read.text ?? "", /Runs linter/);
});
