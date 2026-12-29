import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { getCallSites } from "node:util";
import { openEngine } from "../src/engine.ts";
import { agentName, HARNESSES, reloadLine } from "../src/harness-registry.ts";
import { defaultHomes } from "../src/paths.ts";
import { canLinkFiles } from "./link-swap.ts";
import { plainFolder } from "./scratch-folder.ts";

// Intent (profile switches and absent agents): profile switches and Plugins change sets act only for agents whose
// folder Packdeck found, ignoring plain files and file-linked routes in absent agents' folder positions, keeping
// restore and dedupe diagnostics intact, refusing presence drift before or during Apply, and never recreating a
// removed agent home.

const packFixture = fileURLToPath(new URL("./fixtures/matt", import.meta.url));
const ubFixture = fileURLToPath(new URL("./fixtures/ub", import.meta.url));
const claudeFixture = fileURLToPath(new URL("./fixtures/settings/claude-settings.json", import.meta.url));
const claudeReload = reloadLine(HARNESSES.find((spec) => spec.id === "claude")!);

function claudeOnly(
  t: import("node:test").TestContext,
  commands: string[] = [],
  extra?: { beforeWrite?: (file: string) => void; onRun?: (command: string, args: string[]) => void },
) {
  const root = plainFolder("packdeck-profile-edge-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const homes = defaultHomes(root);
  fs.mkdirSync(homes.claude, { recursive: true });
  const settings = path.join(homes.claude, "settings.json");
  const original = fs.readFileSync(claudeFixture, "utf8");
  fs.writeFileSync(settings, original);
  const engine = openEngine({
    home: homes.packdeck,
    homes,
    allowRoots: [root],
    beforeWrite: extra?.beforeWrite,
    registerWithCli: true,
    runner: {
      run(command, args) {
        commands.push(command);
        extra?.onRun?.(command, args);
        return { code: 0, stdout: "", stderr: "" };
      },
    },
  });
  const pack = engine.add(packFixture);
  engine.createProfile("Daily");
  engine.addToProfile("Daily", pack.id, "tdd");
  return { root, homes, engine, pack, settings, original };
}

test("a Plugins change set skips plain files at missing Codex and Grok folder positions and Undo restores Claude Code", (t) => {
  const commands: string[] = [];
  const { homes, engine, settings, original } = claudeOnly(t, commands);
  const codexFile = "Codex home is not a folder\n";
  const grokFile = "Grok home is not a folder\n";
  fs.writeFileSync(homes.codex, codexFile);
  fs.writeFileSync(homes.grok, grokFile);

  const set = { operations: [{ op: "switch" as const, id: "profile:Daily", enabled: true }] };
  const checked = engine.plugins.check(set);
  assert.ok(checked.ok, JSON.stringify(checked.refusals));
  assert.equal(fs.readFileSync(settings, "utf8"), original, "Check writes no settings");

  const applied = engine.plugins.apply(set, checked.digest);
  assert.equal(JSON.parse(fs.readFileSync(settings, "utf8")).enabledPlugins["pd-daily@packdeck"], true);
  assert.equal(fs.existsSync(homes.gemini), false);
  assert.deepEqual([...new Set(commands)], ["claude"]);
  assert.deepEqual(applied.effects.filter((line) => line.includes("new session") || line.includes("new conversation") || line.includes("/reload-plugins")), [claudeReload]);

  engine.plugins.undo();
  assert.equal(fs.readFileSync(settings, "utf8"), original);
  assert.equal(engine.status().profiles.find(({ name }) => name === "Daily")?.on, false);
  assert.equal(fs.readFileSync(homes.codex, "utf8"), codexFile);
  assert.equal(fs.readFileSync(homes.grok, "utf8"), grokFile);
  assert.equal(fs.existsSync(homes.gemini), false);
});

test("editing members of an active profile, toggling single-skill-switch and restoring create no missing agent folders", (t) => {
  const commands: string[] = [];
  const { homes, engine, pack, settings, original } = claudeOnly(t, commands);
  engine.on("Daily");

  commands.length = 0;
  const added = engine.addToProfile("Daily", pack.id, "grill-with-docs");
  assert.ok(added.report);
  assert.deepEqual(added.report.effects, [claudeReload]);
  assert.deepEqual([...new Set(commands)], ["claude"]);

  commands.length = 0;
  const removed = engine.removeFromProfile("Daily", pack.id, "grill-with-docs");
  assert.ok(removed.report);
  assert.deepEqual(removed.report.effects, [claudeReload]);
  assert.deepEqual([...new Set(commands)], ["claude"]);

  commands.length = 0;
  const single = engine.setSingleSkillSwitch(true);
  assert.ok(!single.effects.some((line) => line.startsWith("Codex:") || line.startsWith("Antigravity:") || line.startsWith(`${agentName("grok")}:`)));
  assert.deepEqual([...new Set(commands)], ["claude"]);

  for (const missing of [homes.codex, homes.gemini, homes.grok, homes.pi!]) {
    assert.equal(fs.existsSync(missing), false, `${missing} was not created`);
  }

  engine.restore();
  assert.equal(fs.readFileSync(settings, "utf8"), original);
  assert.deepEqual(engine.harnesses().filter((h) => h.folderFound).map((h) => h.id), ["claude"]);
  for (const missing of [homes.codex, homes.gemini, homes.grok, homes.pi!]) {
    assert.equal(fs.existsSync(missing), false, `${missing} stays absent after restore`);
  }
});

test("a Plugins change set refuses Apply if a missing agent folder appears after Check", (t) => {
  const { homes, engine } = claudeOnly(t);
  const set = { operations: [{ op: "switch" as const, id: "profile:Daily", enabled: true }] };
  const checked = engine.plugins.check(set);
  assert.ok(checked.ok);

  fs.mkdirSync(homes.codex, { recursive: true });
  assert.throws(() => engine.plugins.apply(set, checked.digest), /differs from what was shown/);
  assert.equal(fs.existsSync(path.join(homes.codex, "config.toml")), false);
  assert.equal(engine.status().profiles.find(({ name }) => name === "Daily")?.on, false);
});

test("Plugins Apply refuses and rolls back if a missing agent folder appears during target capture or member edits", async (t) => {
  for (const mode of ["switch", "add-member", "remove-member", "staged"] as const) {
    const commands: string[] = [];
    const { homes, engine, pack, settings, original } = claudeOnly(t, commands);
    if (mode === "add-member" || mode === "remove-member") {
      if (mode === "remove-member") engine.addToProfile("Daily", pack.id, "grill-with-docs");
      engine.on("Daily");
      commands.length = 0;
    }
    const beforeSettings = fs.readFileSync(settings, "utf8");
    const set = mode === "add-member"
      ? { operations: [{ op: "add-member" as const, profile: "profile:Daily", pack: `pack:${pack.id}`, skill: "grill-with-docs" }] }
      : mode === "remove-member"
        ? { operations: [{ op: "remove-member" as const, profile: "profile:Daily", pack: `pack:${pack.id}`, skill: "grill-with-docs" }] }
        : { operations: [{ op: "switch" as const, id: "profile:Daily", enabled: true }] };
    const staged = mode === "staged"
      ? await engine.stagedSets.stage({ name: "daily-on.json", text: JSON.stringify(set) })
      : null;
    const checked = staged ? engine.stagedSets.check({ id: staged.id }) : engine.plugins.check(set);
    assert.ok(checked.ok, `${mode}: ${JSON.stringify(checked.refusals)}`);

    let created = false;
    const cp = fs.cpSync;
    t.mock.method(fs, "cpSync", (src: fs.PathLike, dest: fs.PathLike, options?: fs.CopySyncOptions) => {
      cp(src, dest, options);
      if (!created && String(dest).includes(`${path.sep}plugin-history${path.sep}`)) {
        created = true;
        fs.mkdirSync(homes.codex, { recursive: true });
      }
    });
    if (staged) {
      assert.throws(() => engine.stagedSets.decide({ id: staged.id, decision: "apply", digest: checked.digest, person: true }), /installed agent folders changed during Apply/);
    } else {
      assert.throws(() => engine.plugins.apply(set, checked.digest), /installed agent folders changed during Apply/);
    }
    t.mock.restoreAll();

    assert.equal(created, true, `${mode}: capture hook ran`);
    assert.equal(fs.existsSync(path.join(homes.codex, "config.toml")), false, `${mode}: Codex config not written`);
    assert.deepEqual(commands, [], `${mode}: no agent registration ran`);
    assert.equal(fs.readFileSync(settings, "utf8"), beforeSettings, `${mode}: Claude settings stayed rolled back`);
    assert.equal(engine.plugins.history().sets.length, 0, `${mode}: History stayed empty`);
    if (mode === "switch" || mode === "staged") {
      assert.equal(fs.readFileSync(settings, "utf8"), original);
      assert.equal(engine.status().profiles.find(({ name }) => name === "Daily")?.on, false);
    }
    // Intent (a stopped Apply leaves a staged set you cannot review again): everything was put back, so the card offers the set
    // again with a fresh check, and Apply on that check goes through.
    if (staged) {
      assert.deepEqual(engine.stagedSets.list().map(({ id, decision }) => ({ id, decision })), [{ id: staged.id, decision: undefined }]);
      const again = engine.stagedSets.check({ id: staged.id });
      assert.notEqual(again.digest, checked.digest, "the new check covers the Codex folder that appeared");
      assert.equal(engine.stagedSets.decide({ id: staged.id, decision: "apply", digest: again.digest, person: true }).staged?.decision, "applied");
      assert.equal(engine.status().profiles.find(({ name }) => name === "Daily")?.on, true);
    }
  }
});

test("pausing Claude Code in the same Plugins change set stops deferred registration for it", (t) => {
  const commands: string[] = [];
  const { homes, engine } = claudeOnly(t, commands);
  const set = {
    operations: [
      { op: "switch" as const, id: "profile:Daily", enabled: true },
      { op: "switch" as const, id: "agent:claude", enabled: false },
    ],
  };
  const checked = engine.plugins.check(set);
  assert.ok(checked.ok, JSON.stringify(checked.refusals));
  engine.plugins.apply(set, checked.digest);
  assert.deepEqual(commands, []);
  assert.equal(fs.existsSync(homes.codex), false);
});

test("removing a Codex home during beforeWrite refuses without recreating it across direct switches, All profiles off and Plugins Apply", (t) => {
  for (const mode of ["direct-on", "all-profiles-off", "plugins-apply"] as const) {
    let armed = false;
    let codexHome = "";
    const commands: string[] = [];
    const { homes, engine, settings, original } = claudeOnly(t, commands, {
      beforeWrite(file) {
        if (armed && path.basename(file) === "config.toml") {
          armed = false;
          fs.rmSync(codexHome, { recursive: true, force: true });
        }
      },
    });
    codexHome = homes.codex;
    fs.mkdirSync(homes.codex, { recursive: true });
    if (mode === "all-profiles-off") {
      engine.on("Daily");
      fs.rmSync(path.join(homes.codex, "config.toml"), { force: true });
      // All profiles off leaves out a Codex folder it finds empty, so the write this test interrupts would never start.
      fs.writeFileSync(path.join(homes.codex, "history.jsonl"), "");
      commands.length = 0;
    }
    const beforeClaude = fs.readFileSync(settings, "utf8");
    const set = { operations: [{ op: "switch" as const, id: "profile:Daily", enabled: true }] };
    const checked = mode === "plugins-apply" ? engine.plugins.check(set) : null;
    if (checked) assert.ok(checked.ok);

    armed = true;
    assert.throws(() => {
      if (mode === "direct-on") engine.on("Daily");
      else if (mode === "all-profiles-off") engine.allProfilesOff();
      else engine.plugins.apply(set, checked!.digest);
    }, /no longer there/);

    assert.equal(fs.existsSync(homes.codex), false, `${mode}: vanished Codex home was not recreated`);
    assert.equal(fs.readFileSync(settings, "utf8"), beforeClaude, `${mode}: Claude settings rolled back`);
    assert.deepEqual(commands, [], `${mode}: registration did not run after rollback`);
    if (mode !== "all-profiles-off") {
      assert.equal(fs.readFileSync(settings, "utf8"), original);
      assert.equal(engine.status().profiles.find(({ name }) => name === "Daily")?.on, false);
    } else {
      assert.equal(engine.status().profiles.find(({ name }) => name === "Daily")?.on, true);
    }
  }
});

test("removing Claude Code home during Codex registration skips Claude registration", (t) => {
  const commands: string[] = [];
  let claudeHome = "";
  const { homes, engine } = claudeOnly(t, commands, {
    onRun(command) {
      if (command === "codex" && fs.existsSync(claudeHome)) {
        fs.rmSync(claudeHome, { recursive: true, force: true });
      }
    },
  });
  claudeHome = homes.claude;
  fs.mkdirSync(homes.codex, { recursive: true });

  engine.on("Daily");
  assert.ok(commands.includes("codex"), "Codex registration ran");
  assert.equal(commands.includes("claude"), false, "Claude registration skipped once its folder disappeared");
  assert.equal(fs.existsSync(homes.claude), false, "vanished Claude home was not recreated");
});

test("a Grok home linked to a regular file does not cause ENOTDIR across switches, Plugins, dedupe --fix and restore while dangling links stay protected", (t) => {
  const commands: string[] = [];
  const { root, homes, engine, settings, original } = claudeOnly(t, commands);
  if (!canLinkFiles(t, root)) return t.skip("this account cannot make file links");
  const targetFile = path.join(root, "plain-grok-file");
  fs.writeFileSync(targetFile, "not a folder\n");
  fs.symlinkSync(targetFile, homes.grok);

  engine.on("Daily");
  assert.equal(JSON.parse(fs.readFileSync(settings, "utf8")).enabledPlugins["pd-daily@packdeck"], true);
  const deduped = engine.dedupe({ fix: true });
  assert.ok(deduped.applied);
  engine.off("Daily");

  const set = { operations: [{ op: "switch" as const, id: "profile:Daily", enabled: true }] };
  const checked = engine.plugins.check(set);
  assert.ok(checked.ok, JSON.stringify(checked.refusals));
  engine.plugins.apply(set, checked.digest);
  engine.plugins.undo();
  engine.restore();

  assert.equal(fs.readFileSync(settings, "utf8"), original);
  assert.equal(fs.lstatSync(homes.grok).isSymbolicLink(), true);
  assert.equal(fs.readFileSync(targetFile, "utf8"), "not a folder\n");

  // Removing the link target makes homes.grok a dangling link, which settings protection must still reject.
  fs.rmSync(targetFile);
  assert.throws(() => engine.on("Daily"), /Grok settings are protected/);
});

test("pausing Grok Build keeps its dotted compat diagnostic in dedupe", (t) => {
  const { homes, engine } = claudeOnly(t);
  fs.mkdirSync(homes.grok, { recursive: true });
  fs.writeFileSync(path.join(homes.grok, "config.toml"), "[compat]\nclaude.skills = false\n");

  const pause = { operations: [{ op: "switch" as const, id: "agent:grok", enabled: false }] };
  const checked = engine.plugins.check(pause);
  assert.ok(checked.ok, JSON.stringify(checked.refusals));
  engine.plugins.apply(pause, checked.digest);

  const report = engine.dedupe();
  assert.ok(report.warnings.some((warning) => warning.code === "toml-dotted-compat"), JSON.stringify(report.warnings));
});

test("a Grok home disappearing during target collection or redirecting before write cannot bypass Undo capture", (t) => {
  // Part 1: Grok home disappears before target collection runs and returns before capture and Apply. It goes while
  // profileOutcome reads the manifest, after the check has recorded the paths it will write: any earlier, and the check
  // itself refuses because the folder is gone.
  {
    const { root, homes, engine } = claudeOnly(t);
    fs.mkdirSync(homes.grok, { recursive: true });
    const grokConfig = path.join(homes.grok, "config.toml");
    const grokInitial = "# Grok user config\n";
    fs.writeFileSync(grokConfig, grokInitial);
    const grokAside = path.join(root, "grok-aside");
    const set = { operations: [{ op: "switch" as const, id: "profile:Daily", enabled: true }] };
    const checked = engine.plugins.check(set);
    assert.ok(checked.ok, JSON.stringify(checked.refusals));

    const manifest = path.join(homes.packdeck, "disabled", "manifest.json");
    const origReadFile = fs.readFileSync;
    const origMkdir = fs.mkdirSync;
    let bounced = false;
    let returned = false;
    t.mock.method(fs, "readFileSync", ((target: fs.PathOrFileDescriptor, opts?: unknown) => {
      if (!bounced && String(target) === manifest && getCallSites(50).some(({ functionName }) => functionName === "profileOutcome")) {
        bounced = true;
        fs.renameSync(homes.grok, grokAside);
      }
      return origReadFile(target, opts as never);
    }) as typeof fs.readFileSync);
    t.mock.method(fs, "mkdirSync", (target: fs.PathLike, opts?: fs.MakeDirectoryOptions) => {
      if (bounced && !returned && String(target).includes(`${path.sep}plugin-history${path.sep}`) && String(target).endsWith(`${path.sep}before`)) {
        returned = true;
        fs.renameSync(grokAside, homes.grok);
      }
      return origMkdir(target, opts as never);
    });

    engine.plugins.apply(set, checked.digest);
    t.mock.restoreAll();

    assert.equal(bounced, true, "Grok home vanished before target collection");
    assert.equal(returned, true, "Grok home returned before Apply");
    const grokCopy = path.join(homes.grok, "plugins", "pd-daily");
    assert.equal(fs.existsSync(grokCopy), true, "Apply published Grok plugin");
    assert.match(fs.readFileSync(grokConfig, "utf8"), /pd-daily/);

    engine.plugins.undo();
    assert.equal(fs.existsSync(grokCopy), false, "Undo removed the published Grok plugin");
    assert.equal(fs.readFileSync(grokConfig, "utf8"), grokInitial, "Undo restored Grok config byte for byte");
    assert.equal(engine.status().profiles.find(({ name }) => name === "Daily")?.on, false);
  }

  // Part 2: Grok home link redirected after capture to an uncaptured folder refuses Apply without writing there.
  {
    let armed = false;
    let homesRef: ReturnType<typeof defaultHomes>;
    let grokA = "";
    let grokB = "";
    const { root, homes, engine, settings, original } = claudeOnly(t, [], {
      beforeWrite(file) {
        if (armed && path.basename(file) === "settings.json") {
          armed = false;
          fs.unlinkSync(homesRef.grok);
          fs.symlinkSync(grokB, homesRef.grok, process.platform === "win32" ? "junction" : "dir");
        }
      },
    });
    homesRef = homes;
    grokA = path.join(root, "grok-a");
    grokB = path.join(root, "grok-b");
    fs.mkdirSync(grokA, { recursive: true });
    fs.mkdirSync(grokB, { recursive: true });
    fs.writeFileSync(path.join(grokA, "config.toml"), "# A\n");
    fs.writeFileSync(path.join(grokB, "config.toml"), "# B\n");
    fs.symlinkSync(grokA, homes.grok, process.platform === "win32" ? "junction" : "dir");

    const set = { operations: [{ op: "switch" as const, id: "profile:Daily", enabled: true }] };
    const checked = engine.plugins.check(set);
    assert.ok(checked.ok, JSON.stringify(checked.refusals));

    armed = true;
    assert.throws(() => engine.plugins.apply(set, checked.digest), /was not captured for this change set/);
    assert.equal(fs.readFileSync(path.join(grokB, "config.toml"), "utf8"), "# B\n");
    assert.equal(fs.existsSync(path.join(grokB, "plugins")), false);
    assert.equal(fs.readFileSync(path.join(grokA, "config.toml"), "utf8"), "# A\n");
    assert.equal(fs.existsSync(path.join(grokA, "plugins")), false);
    assert.equal(fs.readFileSync(settings, "utf8"), original);
    assert.equal(engine.status().profiles.find(({ name }) => name === "Daily")?.on, false);
  }
});

test("removing Claude Code configuration home skips Claude registration and release even when a separate Claude skills folder remains", (t) => {
  for (const mode of ["direct", "deferred", "release"] as const) {
    const root = plainFolder("packdeck-claude-sep-");
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const homes = defaultHomes(root);
    const separateSkills = path.join(root, "separate-claude-skills");
    fs.mkdirSync(separateSkills, { recursive: true });
    homes.skillRoots.find((item) => item.id === "claude")!.path = separateSkills;
    fs.mkdirSync(homes.claude, { recursive: true });
    fs.mkdirSync(homes.codex, { recursive: true });
    const claudeSettings = path.join(homes.claude, "settings.json");
    const baseSettings = JSON.parse(fs.readFileSync(claudeFixture, "utf8")) as Record<string, unknown>;
    if (mode === "release") {
      baseSettings.enabledPlugins = { ...(baseSettings.enabledPlugins as Record<string, boolean> | undefined), "matt@native": true };
    }
    fs.writeFileSync(claudeSettings, JSON.stringify(baseSettings, null, 2) + "\n");

    const commands: string[] = [];
    let removeOnCodex = false;
    const engine = openEngine({
      home: homes.packdeck,
      homes,
      allowRoots: [root],
      registerWithCli: true,
      runner: {
        run(command) {
          commands.push(command);
          if (removeOnCodex && command === "codex" && fs.existsSync(homes.claude)) {
            fs.rmSync(homes.claude, { recursive: true, force: true });
          }
          return { code: 0, stdout: "", stderr: "" };
        },
      },
    });
    const matt = engine.add(packFixture);
    engine.createProfile("Daily");
    if (mode === "release") {
      const ub = engine.add(ubFixture);
      engine.addToProfile("Daily", matt.id);
      engine.createProfile("Other");
      engine.addToProfile("Other", ub.id, "ub-mode");
      engine.on("Daily");
      engine.on("Other");
      commands.length = 0;
    } else {
      engine.addToProfile("Daily", matt.id, "tdd");
    }

    removeOnCodex = true;
    if (mode === "direct") {
      engine.on("Daily");
    } else if (mode === "deferred") {
      const set = { operations: [{ op: "switch" as const, id: "profile:Daily", enabled: true }] };
      const checked = engine.plugins.check(set);
      assert.ok(checked.ok, JSON.stringify(checked.refusals));
      engine.plugins.apply(set, checked.digest);
    } else {
      engine.removeFromProfile("Daily", matt.id);
    }

    assert.equal(fs.existsSync(separateSkills), true, `${mode}: separate Claude skills folder stays on disk`);
    assert.equal(engine.harnesses().find((h) => h.id === "claude")?.folderFound, true, `${mode}: installed-agent detection stays unchanged`);
    assert.ok(commands.includes("codex"), `${mode}: Codex registration ran`);
    assert.equal(commands.includes("claude"), false, `${mode}: Claude registration and release skipped when config home vanished`);
    assert.equal(fs.existsSync(homes.claude), false, `${mode}: vanished Claude config home was not recreated`);
  }
});
