import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { openEngine } from "../src/engine.ts";
import { defaultHomes } from "../src/paths.ts";
import { createPanelRequests } from "../src/panel-requests.ts";
import { assignmentValue } from "../src/toml-edit.ts";

// Intent (configurable Grok deduplication setting and explicit pd-* fallback guard):
// Support both smart-omission and disable-compat Grok settings modes, exact restore, hand-edit
// preservation, and explicit disabling of inactive Claude-enabled pd-* plugins in Grok.

const packFixture = fileURLToPath(new URL("fixtures/pstack", import.meta.url));
const tddFixture = fileURLToPath(new URL("fixtures/pstack/skills/tdd/", import.meta.url));
const cliBin = fileURLToPath(new URL("../src/bin.js", import.meta.url));

function setup(t: TestContext, grokConfig?: string) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-dedupe-grok-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const homes = defaultHomes(root);
  fs.mkdirSync(homes.grok, { recursive: true });
  fs.mkdirSync(homes.claude, { recursive: true });
  const configFile = path.join(homes.grok, "config.toml");
  if (grokConfig !== undefined) fs.writeFileSync(configFile, grokConfig);
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false });
  return {
    root,
    homes,
    engine,
    configFile,
    readConfig: () => (fs.existsSync(configFile) ? fs.readFileSync(configFile, "utf8") : ""),
  };
}

test("smart-omission leaves Grok compat flags untouched while omitting ~/.claude/skills duplicates from Grok's copy", (t) => {
  const original = "# user config\n[cli]\ninstaller = 'internal'\n";
  const { homes, engine, readConfig } = setup(t, original);
  const claudeTdd = path.join(homes.claude, "skills", "tdd");
  fs.mkdirSync(path.dirname(claudeTdd), { recursive: true });
  fs.cpSync(tddFixture, claudeTdd, { recursive: true });

  const pack = engine.add(packFixture);
  engine.createProfile("Daily");
  engine.addToProfile("Daily", pack.id, "tdd");
  engine.on("Daily");

  assert.equal(engine.grokDedupeMode(), "smart-omission");
  assert.equal(readConfig().includes("[compat.claude]"), false);
  assert.equal(readConfig().includes("[compat.cursor]"), false);
  // Grok reads ~/.claude/skills in smart-omission mode, so Grok's plugin copy omits tdd.
  const grokPlugin = path.join(homes.grok, "plugins", "pd-daily");
  assert.equal(fs.existsSync(path.join(grokPlugin, "skills", "tdd")), false);
  assert.equal(fs.existsSync(path.join(grokPlugin, "grok-skills", "tdd")), false);
  // Codex does NOT read ~/.claude/skills, so Codex still gets tdd in codex-skills/.
  const marketPlugin = path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-daily");
  assert.ok(fs.existsSync(path.join(marketPlugin, "codex-skills", "tdd", "SKILL.md")));
});

test("disable-compat sets [compat.claude] and [compat.cursor] skills/agents/hooks to false, keeps rules/MCP and comments, and restores byte for byte", (t) => {
  const original = [
    "# keep top comment",
    "[cli]",
    "installer = 'internal'",
    "",
    "[compat.claude]",
    "rules = true # keep rules",
    "mcp = true",
    "skills = true # user note",
    "",
  ].join("\n");
  const { homes, engine, readConfig } = setup(t, original);
  const claudeTdd = path.join(homes.claude, "skills", "tdd");
  fs.mkdirSync(path.dirname(claudeTdd), { recursive: true });
  fs.cpSync(tddFixture, claudeTdd, { recursive: true });

  const pack = engine.add(packFixture);
  engine.createProfile("Daily");
  engine.addToProfile("Daily", pack.id, "tdd");
  engine.on("Daily");

  engine.setGrokDedupeMode("disable-compat");
  assert.equal(engine.status().grokDedupeMode, "disable-compat");
  const disabledText = readConfig();
  assert.match(disabledText, /rules = true # keep rules/);
  assert.match(disabledText, /mcp = true/);
  assert.match(disabledText, /skills = false # user note/);
  for (const section of ["[compat.claude]", "[compat.cursor]"]) {
    for (const key of ["skills", "agents", "hooks"]) {
      assert.equal(assignmentValue(disabledText, section, key).split("#")[0].trim(), "false", `${section}.${key}`);
    }
  }

  // Because Grok no longer loads ~/.claude/skills under disable-compat, Grok's plugin now includes tdd in grok-skills/!
  const grokPlugin = path.join(homes.grok, "plugins", "pd-daily");
  assert.ok(fs.existsSync(path.join(grokPlugin, "grok-skills", "tdd", "SKILL.md")));
  const grokManifest = JSON.parse(fs.readFileSync(path.join(grokPlugin, ".claude-plugin", "plugin.json"), "utf8"));
  assert.deepEqual(grokManifest.skills, ["./skills/", "./grok-skills/"]);

  // Switching back to smart-omission reverts Packdeck's compat edits cleanly and omits grok-skills/tdd immediately.
  engine.setGrokDedupeMode("smart-omission");
  const backText = readConfig();
  assert.match(backText, /skills = true # user note/);
  assert.equal(backText.includes("[compat.cursor]"), false);
  assert.equal(fs.existsSync(path.join(grokPlugin, "grok-skills", "tdd")), false);

  // Full restore returns config.toml byte for byte.
  engine.setGrokDedupeMode("disable-compat");
  engine.restore();
  assert.equal(readConfig(), original);
});

test("switching back from disable-compat or restoring preserves user hand-edits to [compat.claude]", (t) => {
  const original = "[cli]\ninstaller = 'internal'\n";
  const { engine, configFile, readConfig } = setup(t, original);
  engine.setGrokDedupeMode("disable-compat");
  // User edits [compat.claude] skills back to true by hand.
  fs.writeFileSync(configFile, readConfig().replace("skills = false", "skills = true"));
  engine.setGrokDedupeMode("smart-omission");
  const after = readConfig();
  assert.match(after, /\[compat\.claude\]\nskills = true\n/);
  assert.equal(after.includes("agents = false"), false);
  assert.equal(after.includes("hooks = false"), false);
  assert.equal(after.includes("[compat.cursor]"), false);
});

test("explicit pd-* guard disables Claude-enabled pd-* plugins in Grok while leaving foreign Grok folders untouched", (t) => {
  const { homes, engine, readConfig } = setup(t, "[cli]\ninstaller = 'internal'\n");
  // Claude has two pd-* plugins enabled: pd-leaked (no Grok folder) and pd-foreign (unmanaged Grok folder).
  fs.writeFileSync(
    path.join(homes.claude, "settings.json"),
    JSON.stringify({ enabledPlugins: { "pd-leaked@packdeck": true, "pd-foreign@packdeck": true } }, null, 2),
  );
  const foreignDir = path.join(homes.grok, "plugins", "pd-foreign");
  fs.mkdirSync(foreignDir, { recursive: true });
  fs.writeFileSync(path.join(foreignDir, "mine.txt"), "keep");

  const pack = engine.add(packFixture);
  engine.createProfile("Active");
  engine.addToProfile("Active", pack.id, "tdd");
  const report = engine.on("Active");

  const text = readConfig();
  assert.match(text, /enabled = \["pd-active"\]/);
  assert.match(text, /disabled = \["pd-leaked"\]/);
  assert.equal(text.includes("pd-foreign"), false, "foreign folder must not receive a Grok setting");
  assert.equal(fs.readFileSync(path.join(foreignDir, "mine.txt"), "utf8"), "keep");
  assert.match(report.effects.join("\n"), /pd-foreign.*did not publish/);
  const check = engine.dedupe();
  assert.ok(check.warnings.some((w) => w.code === "grok-foreign-plugin"));
  assert.equal(check.zeroActiveDuplicates, true);

  engine.restore();
  assert.equal(readConfig(), "[cli]\ninstaller = 'internal'\n");
  assert.equal(fs.readFileSync(path.join(foreignDir, "mine.txt"), "utf8"), "keep");
});

test("dotted compat keys warn and stay uncorrupted under disable-compat", (t) => {
  const dotted = "[compat]\nclaude.skills = true\n";
  const { homes, engine, readConfig } = setup(t, dotted);
  const claudeTdd = path.join(homes.claude, "skills", "tdd");
  fs.mkdirSync(path.dirname(claudeTdd), { recursive: true });
  fs.cpSync(tddFixture, claudeTdd, { recursive: true });
  const pack = engine.add(packFixture);
  engine.createProfile("Daily");
  engine.addToProfile("Daily", pack.id, "tdd");
  engine.on("Daily");

  engine.setGrokDedupeMode("disable-compat");
  assert.match(readConfig(), /\[compat\]\nclaude\.skills = true\n/);
  // Since dotted compat kept [compat.claude] untouched, Grok still reads ~/.claude/skills so tdd stays omitted.
  const grokPlugin = path.join(homes.grok, "plugins", "pd-daily");
  assert.equal(fs.existsSync(path.join(grokPlugin, "grok-skills", "tdd")), false);
  assert.equal(fs.existsSync(path.join(grokPlugin, "skills", "tdd")), false);
  const check = engine.dedupe();
  assert.ok(check.warnings.some((w) => w.code === "toml-dotted-compat"));
  assert.equal(check.clean, false);
});

test("CLI setting grok-dedupe and panel IPC handlers update and report grokDedupeMode", async (t) => {
  const { root, homes, engine, readConfig } = setup(t, "[cli]\ninstaller = 'internal'\n");
  const env = { ...process.env, HOME: root, USERPROFILE: root, PACKDECK_HOME: homes.packdeck, PACKDECK_CLAUDE_HOME: homes.claude, PACKDECK_CODEX_HOME: homes.codex, PACKDECK_GEMINI_HOME: homes.gemini, PACKDECK_GROK_HOME: homes.grok, PACKDECK_PI_HOME: homes.pi };
  const setRes = spawnSync(process.execPath, [cliBin, "setting", "grok-dedupe", "disable-compat", "--json"], { env, encoding: "utf8" });
  assert.equal(setRes.status, 0);
  assert.deepEqual(JSON.parse(setRes.stdout), { grokDedupeMode: "disable-compat" });
  assert.match(readConfig(), /\[compat\.claude\]/);

  const panel = createPanelRequests(engine);
  panel["packdeck.setting.grokDedupe"]({ mode: "smart-omission" });
  assert.equal(engine.grokDedupeMode(), "smart-omission");
  const dedupeResult = panel["packdeck.dedupe"]({});
  assert.equal(dedupeResult.grokMode, "smart-omission");
});
