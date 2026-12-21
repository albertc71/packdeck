import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { openEngine } from "../src/engine.ts";
import { HARNESSES, reloadLine } from "../src/harness-registry.ts";
import { defaultHomes } from "../src/paths.ts";

// Rule (profile switches and absent agents): switching a profile on or off writes settings, registers plugins and names
// reload steps only for agents whose folder Packdeck found, and never creates a missing agent's settings folder.
// Bounded check: every subset of the five built-in settings-backed agents (32 subsets) with a shared ~/.agents/skills
// copy present, exercised through six profile switch routes: on, off, on again, allProfilesOff, and Plugins change-set
// switch on and off (192 cases).

const packFixture = fileURLToPath(new URL("./fixtures/matt", import.meta.url));
const claudeFixture = fileURLToPath(new URL("./fixtures/settings/claude-settings.json", import.meta.url));
const agents = ["claude", "codex", "antigravity", "grok", "pi"] as const;
const reloads = agents.map((id) => reloadLine(HARNESSES.find((spec) => spec.id === id)!));

function openFixture(root: string, commands: string[]) {
  const homes = defaultHomes(root);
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
  const { id } = engine.add(packFixture);
  engine.createProfile("Daily");
  engine.addToProfile("Daily", id);
  return { homes, engine };
}

test("switching a profile acts only for agents whose folder Packdeck found, for every subset of built-in settings agents", (t) => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-profile-presence-"));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  let cases = 0;

  for (let mask = 0; mask < 1 << agents.length; mask += 1) {
    const root = path.join(scratch, `${mask}`);
    const commands: string[] = [];
    const { engine, homes } = openFixture(root, commands);
    const dirs = [homes.claude, homes.codex, homes.gemini, homes.grok, homes.pi!];
    const found = (index: number) => Boolean(mask & (1 << index));

    // A shared skill folder alone must not make Codex, Antigravity, Grok Build or Pi count as found.
    const shared = path.join(homes.agents!, "skills", "tdd");
    fs.cpSync(path.join(packFixture, "skills", "tdd"), shared, { recursive: true });
    for (const [index, dir] of dirs.entries()) {
      if (!found(index)) continue;
      fs.mkdirSync(dir, { recursive: true });
      if (index === 0) fs.copyFileSync(claudeFixture, path.join(dir, "settings.json"));
    }

    const expectedReloads = [0, 1, 2, 3].filter(found).map((index) => reloads[index]);
    const expectedFoundIds = agents.filter((_, index) => found(index));
    const expectedOnCli = [...(found(0) ? ["claude"] : []), ...(found(1) ? ["codex"] : [])].sort();
    const expectedOffCli = found(0) ? ["claude"] : [];

    const routes: Array<{ action: string; enabled: boolean; run: () => { effects: string[] } }> = [
      { action: "on", enabled: true, run: () => engine.on("Daily") },
      { action: "off", enabled: false, run: () => engine.off("Daily") },
      { action: "on again", enabled: true, run: () => engine.on("Daily") },
      { action: "all off", enabled: false, run: () => engine.allProfilesOff() },
      {
        action: "plugins switch on",
        enabled: true,
        run: () => {
          const set = { operations: [{ op: "switch" as const, id: "profile:Daily", enabled: true }] };
          const checked = engine.plugins.check(set);
          assert.ok(checked.ok, `mask ${mask} plugins check on: ${JSON.stringify(checked.refusals)}`);
          return engine.plugins.apply(set, checked.digest);
        },
      },
      {
        action: "plugins switch off",
        enabled: false,
        run: () => {
          const set = { operations: [{ op: "switch" as const, id: "profile:Daily", enabled: false }] };
          const checked = engine.plugins.check(set);
          assert.ok(checked.ok, `mask ${mask} plugins check off: ${JSON.stringify(checked.refusals)}`);
          return engine.plugins.apply(set, checked.digest);
        },
      },
    ];

    for (const { action, enabled, run } of routes) {
      cases += 1;
      const label = `${expectedFoundIds.join("+") || "none"}, ${action}`;
      commands.length = 0;
      const report = run();

      assert.equal(engine.status().profiles.find(({ name }) => name === "Daily")?.on, enabled, `${label}: saved profile state`);

      for (const [index, dir] of dirs.entries()) {
        assert.equal(fs.existsSync(dir), found(index), `${label}: ${agents[index]} folder presence`);
      }
      const reportedFound = engine.harnesses().filter((h) => h.folderFound).map((h) => h.id);
      assert.deepEqual(reportedFound, expectedFoundIds, `${label}: harnesses folderFound unchanged`);

      const emittedReloads = reloads.filter((line) => report.effects.includes(line));
      assert.deepEqual(emittedReloads, expectedReloads, `${label}: reload steps`);

      const called = [...new Set(commands)].sort();
      assert.deepEqual(called, enabled ? expectedOnCli : expectedOffCli, `${label}: CLI registration recipients`);

      if (found(0)) {
        const claudeJson = JSON.parse(fs.readFileSync(path.join(homes.claude, "settings.json"), "utf8"));
        assert.equal(claudeJson.enabledPlugins?.["pd-daily@packdeck"], enabled, `${label}: Claude settings`);
      }
      if (found(1)) {
        const codexToml = fs.readFileSync(path.join(homes.codex, "config.toml"), "utf8");
        assert.match(codexToml, new RegExp(`\\[plugins\\."pd-daily@packdeck"\\][\\s\\S]*?enabled = ${enabled}`), `${label}: Codex config`);
      }
      if (found(2)) {
        const antigravityJson = JSON.parse(fs.readFileSync(path.join(homes.gemini, "config.json"), "utf8"));
        assert.equal(antigravityJson.plugins?.["pd-daily"]?.enabled, enabled, `${label}: Antigravity config`);
      }
      if (found(3)) {
        const grokToml = fs.readFileSync(path.join(homes.grok, "config.toml"), "utf8");
        assert.match(grokToml, new RegExp(`^${enabled ? "enabled" : "disabled"} = \\[.*"pd-daily"`, "m"), `${label}: Grok config`);
        assert.equal(fs.existsSync(path.join(homes.grok, "plugins", "pd-daily")), enabled, `${label}: Grok plugin copy`);
      }
      if (found(4)) {
        assert.equal(fs.existsSync(path.join(homes.pi!, "settings.json")), false, `${label}: Pi settings untouched by profile switch`);
      }
    }
  }

  assert.equal(cases, 192);
  t.diagnostic(`${cases} cases`);
});
