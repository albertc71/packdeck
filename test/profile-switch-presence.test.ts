import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { openEngine } from "../src/engine.ts";
import { HARNESSES, reloadLine } from "../src/harness-registry.ts";
import { defaultHomes } from "../src/paths.ts";

// Intent (profile switches and absent agents): profile switches and Plugins change sets act only for agents whose
// folder Packdeck found, ignoring plain files in absent agents' folder positions, keeping restore clean, and refusing a
// change set if a missing agent folder appears between Check and Apply.

const packFixture = fileURLToPath(new URL("./fixtures/matt", import.meta.url));
const claudeFixture = fileURLToPath(new URL("./fixtures/settings/claude-settings.json", import.meta.url));
const claudeReload = reloadLine(HARNESSES.find((spec) => spec.id === "claude")!);

function claudeOnly(t: import("node:test").TestContext, commands: string[] = []) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-profile-edge-"));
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
    registerWithCli: true,
    runner: {
      run(command) {
        commands.push(command);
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
  assert.ok(!single.effects.some((line) => line.startsWith("Codex:") || line.startsWith("Antigravity:") || line.startsWith("Grok Build:")));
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
