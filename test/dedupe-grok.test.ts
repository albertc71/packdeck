import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { agentName } from "../src/harness-registry.ts";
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

  // Because Grok no longer loads ~/.claude/skills under disable-compat, Grok's plugin now includes tdd in grok-skills/,
  // and both root plugin.json (read first by Grok Build) and .claude-plugin/plugin.json declare ./grok-skills/.
  const grokPlugin = path.join(homes.grok, "plugins", "pd-daily");
  assert.ok(fs.existsSync(path.join(grokPlugin, "grok-skills", "tdd", "SKILL.md")));
  const grokManifest = JSON.parse(fs.readFileSync(path.join(grokPlugin, ".claude-plugin", "plugin.json"), "utf8"));
  const grokRootManifest = JSON.parse(fs.readFileSync(path.join(grokPlugin, "plugin.json"), "utf8"));
  assert.deepEqual(grokManifest.skills, ["./skills/", "./grok-skills/"]);
  assert.deepEqual(grokRootManifest.skills, ["./skills/", "./grok-skills/"]);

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

test("hand-edits to [compat.claude] survive subsequent applies under disable-compat, switching back, and restore", (t) => {
  const original = "[cli]\ninstaller = 'internal'\n";
  const { homes, engine, configFile, readConfig } = setup(t, original);
  const claudeTdd = path.join(homes.claude, "skills", "tdd");
  fs.mkdirSync(path.dirname(claudeTdd), { recursive: true });
  fs.cpSync(tddFixture, claudeTdd, { recursive: true });

  const pack = engine.add(packFixture);
  engine.createProfile("Daily");
  engine.addToProfile("Daily", pack.id, "tdd");
  engine.on("Daily");

  engine.setGrokDedupeMode("disable-compat");
  // User edits [compat.claude] skills back to true by hand while staying in disable-compat.
  fs.writeFileSync(configFile, readConfig().replace("skills = false", "skills = true"));
  // A subsequent apply must NOT overwrite the user's hand-edit AND must omit tdd from Grok's plugin because Claude compat is back on.
  engine.dedupe({ fix: true });
  const afterSecondApply = readConfig();
  assert.equal(assignmentValue(afterSecondApply, "[compat.claude]", "skills"), "true");
  const grokPlugin = path.join(homes.grok, "plugins", "pd-daily");
  assert.equal(fs.existsSync(path.join(grokPlugin, "grok-skills", "tdd")), false);
  assert.equal(fs.existsSync(path.join(grokPlugin, "skills", "tdd")), false);

  // Restore must also preserve the user's hand-edit while removing Packdeck's other compat keys.
  engine.restore();
  const afterRestore = readConfig();
  assert.equal(assignmentValue(afterRestore, "[compat.claude]", "skills"), "true");
  assert.equal(afterRestore.includes("agents = false"), false);
  assert.equal(afterRestore.includes("hooks = false"), false);
  assert.equal(afterRestore.includes("[compat.cursor]"), false);

  // Also verify symlinked $GROK_HOME parent (as on macOS /var -> /private/var) preserves hand-edits without false compat-drift warnings.
  const realBase = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-real-grok-"));
  const linkBase = path.join(os.tmpdir(), `packdeck-link-grok-${process.pid}-${Date.now()}`);
  t.after(() => {
    fs.rmSync(linkBase, { recursive: true, force: true });
    fs.rmSync(realBase, { recursive: true, force: true });
  });
  fs.symlinkSync(realBase, linkBase, "junction");
  const symHomes = defaultHomes(linkBase);
  fs.mkdirSync(symHomes.grok, { recursive: true });
  fs.mkdirSync(symHomes.claude, { recursive: true });
  const symConfig = path.join(symHomes.grok, "config.toml");
  fs.writeFileSync(symConfig, original);
  const symClaudeTdd = path.join(symHomes.claude, "skills", "tdd");
  fs.mkdirSync(path.dirname(symClaudeTdd), { recursive: true });
  fs.cpSync(tddFixture, symClaudeTdd, { recursive: true });
  const symEngine = openEngine({ home: symHomes.packdeck, homes: symHomes, allowRoots: [linkBase, realBase], registerWithCli: false });
  const symPack = symEngine.add(packFixture);
  symEngine.createProfile("Sym");
  symEngine.addToProfile("Sym", symPack.id, "tdd");
  symEngine.on("Sym");
  symEngine.setGrokDedupeMode("disable-compat");
  fs.writeFileSync(symConfig, fs.readFileSync(symConfig, "utf8").replace("skills = false", "skills = true"));
  symEngine.dedupe({ fix: true });
  assert.equal(assignmentValue(fs.readFileSync(symConfig, "utf8"), "[compat.claude]", "skills"), "true");
  const symGrokPlugin = path.join(symHomes.grok, "plugins", "pd-sym");
  assert.equal(fs.existsSync(path.join(symGrokPlugin, "grok-skills", "tdd")), false);
  assert.equal(fs.existsSync(path.join(symGrokPlugin, "skills", "tdd")), false);
  const symCheck = symEngine.dedupe();
  assert.equal(symCheck.warnings.some((w) => w.code === "grok-compat-drift"), false);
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

test("dotted, inline-table, and array-table compat declarations warn, stay uncorrupted, and read flags accurately", (t) => {
  for (const [label, snippet, claudeSkillsExpected] of [
    ["dotted-true", "[compat]\nclaude.skills = true\n", true],
    ["dotted-false", "[compat]\nclaude.skills = false\n", false],
    ["inline-child", "[compat]\nclaude = { skills = false, hooks = true }\n", false],
    ["inline-root", "compat = { claude = { skills = false } }\n", false],
    ["inline-root-bounded", "compat = { other = true }\n\n[other]\nnested = { a = 1, claude = { skills = false } }\n", true],
    ["array-table", "[[compat.claude]]\nskills = true\n", true],
  ] as const) {
    const { homes, engine, readConfig } = setup(t, snippet);
    const claudeTdd = path.join(homes.claude, "skills", "tdd");
    fs.mkdirSync(path.dirname(claudeTdd), { recursive: true });
    fs.cpSync(tddFixture, claudeTdd, { recursive: true });
    const pack = engine.add(packFixture);
    engine.createProfile("Daily");
    engine.addToProfile("Daily", pack.id, "tdd");
    engine.on("Daily");

    engine.setGrokDedupeMode("disable-compat");
    assert.ok(readConfig().startsWith(snippet), `${label}: original compat declaration must stay untouched`);
    assert.equal(readConfig().includes("[compat.claude]\n"), false, `${label}: must not append colliding [compat.claude] header`);
    const grokPlugin = path.join(homes.grok, "plugins", "pd-daily");
    const grokHasTdd = fs.existsSync(path.join(grokPlugin, "grok-skills", "tdd")) || fs.existsSync(path.join(grokPlugin, "skills", "tdd"));
    assert.equal(grokHasTdd, !claudeSkillsExpected, `${label}: Grok plugin skill presence must follow actual compat flag`);
    const check = engine.dedupe();
    assert.ok(check.warnings.some((w) => w.code === "toml-dotted-compat"), `${label}: must emit conflict warning`);
    assert.equal(check.clean, false);
  }
});

test("refused symlinked Grok plugins folder stays untouched even when Claude has pd-* plugins", (t) => {
  const original = "[cli]\ninstaller = 'internal'\n";
  const { homes, engine, readConfig } = setup(t, original);
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-grok-outside-"));
  t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
  fs.symlinkSync(outside, path.join(homes.grok, "plugins"), "junction");
  fs.writeFileSync(path.join(homes.claude, "settings.json"), JSON.stringify({ enabledPlugins: { "pd-leaked@packdeck": true } }));

  const pack = engine.add(packFixture);
  engine.createProfile("Daily");
  engine.addToProfile("Daily", pack.id, "tdd");
  const report = engine.on("Daily");

  assert.equal(readConfig(), original);
  assert.match(report.effects.join("\n"), new RegExp(`outside ${agentName("grok")}'s own folder`));
});

test("dedupe --fix repairs stale Grok enabled profile slugs and Claude leaks even when Claude is paused", (t) => {
  const { root, homes } = setup(t, '[plugins]\nenabled = ["pd-off"]\n');
  fs.writeFileSync(path.join(homes.claude, "settings.json"), JSON.stringify({ enabledPlugins: { "pd-paused-leak@packdeck": true } }));
  const pausedHomes = { ...homes, inactiveAgents: ["claude" as const] };
  const engine = openEngine({ home: homes.packdeck, homes: pausedHomes, allowRoots: [root], registerWithCli: false });
  engine.createProfile("Off");

  const before = engine.dedupe();
  assert.equal(before.zeroActiveDuplicates, false);
  assert.ok(before.grokFallbacks.some((f) => f.slug === "pd-off" && f.leaked));
  assert.ok(before.grokFallbacks.some((f) => f.slug === "pd-paused-leak" && f.leaked));

  const after = engine.dedupe({ fix: true });
  assert.equal(after.zeroActiveDuplicates, true);
  assert.equal(after.grokFallbacks.some((f) => f.leaked), false);
});

// Clear inherited PACKDECK_*_HOME / PACKDECK_*_SKILLS overrides so spawned CLI runs stay within this test's fixture.
function cliEnv(root: string, homes: ReturnType<typeof defaultHomes>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^(?:PACKDECK_(?:HOME|REGISTER_CLI|.*_(?:HOME|SKILLS))|CLAUDE_CONFIG_DIR|CODEX_HOME|GROK_HOME|PI_CODING_AGENT_DIR|HOME|USERPROFILE)$/i.test(key)) {
      delete env[key];
    }
  }
  env.HOME = root;
  env.USERPROFILE = root;
  env.PACKDECK_HOME = homes.packdeck;
  env.PACKDECK_ACCOUNTS_HOME = path.join(root, "accounts");
  env.PACKDECK_CLAUDE_HOME = homes.claude;
  env.PACKDECK_CODEX_HOME = homes.codex;
  env.PACKDECK_GEMINI_HOME = homes.gemini;
  env.PACKDECK_GROK_HOME = homes.grok;
  env.PACKDECK_PI_HOME = homes.pi;
  env.PACKDECK_REGISTER_CLI = "0";
  for (const skillRoot of homes.skillRoots) {
    env[`PACKDECK_${skillRoot.id.toUpperCase().replace(/-/g, "_")}_SKILLS`] = skillRoot.path;
  }
  return env;
}

test("CLI setting grok-dedupe and panel IPC handlers update and report grokDedupeMode", async (t) => {
  const { root, homes, engine, readConfig } = setup(t, "[cli]\ninstaller = 'internal'\n");
  const env = cliEnv(root, homes);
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
