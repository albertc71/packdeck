import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { engineFromEnv, openEngine } from "../src/engine.ts";
import { createPanelRequests } from "../src/panel-requests.ts";
import { defaultHomes } from "../src/paths.ts";
import { skillsConfigValue } from "../src/toml-edit.ts";
import { plainFolder } from "./scratch-folder.ts";

function setup(t: import("node:test").TestContext) {
  const root = plainFolder("packdeck-installed-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const homes = defaultHomes(root);
  fs.mkdirSync(homes.packdeck, { recursive: true });
  fs.mkdirSync(homes.claude, { recursive: true });
  fs.mkdirSync(homes.codex, { recursive: true });
  fs.mkdirSync(homes.gemini, { recursive: true });
  fs.mkdirSync(homes.grok, { recursive: true });
  // Kimi Code CLI is found here, so the Claude Code and shared folders it reads can be switched for it by moving them.
  fs.mkdirSync(homes.kimi!, { recursive: true });
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false });
  return { root, homes, engine };
}

function writeSkill(dir: string, name: string, body = "body") {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: ${name} desc\n---\n${body}\n`);
}

test("scanner skips .trash/.staging, tags .system and symlinks, prunes empty roots, and reads external states", (t) => {
  const { root, homes, engine } = setup(t);
  const claudeRoot = homes.skillRoots.find((r) => r.id === "claude")!.path;
  const codexRoot = homes.skillRoots.find((r) => r.id === "codex")!.path;
  const geminiRoot = homes.skillRoots.find((r) => r.id === "gemini")!.path;
  const cursorRoot = homes.skillRoots.find((r) => r.id === "cursor")!.path;
  const cursorSysRoot = homes.skillRoots.find((r) => r.id === "cursor-system")!.path;
  const grokRoot = homes.skillRoots.find((r) => r.id === "grok")!.path;

  writeSkill(path.join(claudeRoot, "alpha"), "alpha");
  writeSkill(path.join(claudeRoot, ".trash", "alpha-old"), "alpha");
  writeSkill(path.join(claudeRoot, "synced", "1", ".staging", "alpha-tmp"), "alpha");
  writeSkill(path.join(codexRoot, ".system", "skill-creator"), "skill-creator");
  writeSkill(path.join(geminiRoot, "ak-advise"), "ak:advise");
  writeSkill(path.join(geminiRoot, "tdd-helper"), "tdd-helper");
  writeSkill(path.join(cursorRoot, "cur-link"), "cur-link");
  writeSkill(path.join(cursorSysRoot, "cur-sys"), "cur-sys");
  writeSkill(path.join(grokRoot, "grok-skill"), "grok-skill");
  writeSkill(path.join(root, "temp-root-target"), "linked-target");
  fs.symlinkSync(path.join(root, "temp-root-target"), path.join(claudeRoot, "linked-skill"), process.platform === "win32" ? "junction" : "dir");

  fs.writeFileSync(path.join(homes.claude, "settings.json"), JSON.stringify({ skillOverrides: { alpha: "off", "linked-target": "name-only" } }, null, 2));
  fs.writeFileSync(path.join(homes.gemini, "skills.json"), JSON.stringify({ exclude: ["tdd"] }, null, 2));
  fs.writeFileSync(path.join(homes.grok, "config.toml"), '[skills]\ndisabled = ["grok-skill"]\n');

  const inv = engine.installed();
  assert.equal(inv.some((s) => s.relativePath.includes(".trash") || s.relativePath.includes(".staging")), false);
  const alpha = inv.find((s) => s.packId === "installed:claude" && s.relativePath === "alpha")!;
  assert.deepEqual(alpha.harnesses, ["claude", "grok", "kimi", "cursor"]);
  assert.equal(alpha.states[0].status, "off-external");
  assert.equal(alpha.states[1].harness, "grok");
  assert.equal(alpha.states[1].mode, "config");

  const linked = inv.find((s) => s.packId === "installed:claude" && s.relativePath === "linked-skill")!;
  assert.equal(linked.isSymlink, true);
  assert.equal(linked.states[0].status, "custom-external");

  const sys = inv.find((s) => s.packId === "installed:codex" && s.relativePath === ".system/skill-creator")!;
  assert.equal(sys.system, true);

  const curSys = inv.find((s) => s.packId === "installed:cursor-system" && s.relativePath === "cur-sys")!;
  assert.equal(curSys.system, true);
  assert.deepEqual(curSys.harnesses, ["cursor"]);

  const curSkill = inv.find((s) => s.packId === "installed:cursor" && s.relativePath === "cur-link")!;
  assert.deepEqual(curSkill.harnesses, ["grok", "cursor"]);

  const grokSkill = inv.find((s) => s.packId === "installed:grok" && s.relativePath === "grok-skill")!;
  assert.equal(grokSkill.states[0].status, "off-external");

  const ak = inv.find((s) => s.packId === "installed:gemini" && s.relativePath === "ak-advise")!;
  assert.equal(ak.name, "ak:advise");
  assert.equal(ak.folderName, "ak-advise");

  // Exact folder-name matching only: exclude ["tdd"] does not disable "tdd-helper"
  const tddHelper = inv.find((s) => s.packId === "installed:gemini" && s.relativePath === "tdd-helper")!;
  assert.equal(tddHelper.states[0].status, "on");
  assert.equal(tddHelper.states[0].canToggle, true);

  // Empty root pruning
  fs.rmSync(path.join(cursorRoot, "cur-link"), { recursive: true, force: true });
  engine.scan();
  assert.equal(engine.list().packs.some((p) => p.id === "installed:cursor"), false);
});

test("per-harness toggling isolates harnesses, preserves external off on restore, and cleans switches.json", (t) => {
  const { homes, engine } = setup(t);
  const claudeRoot = homes.skillRoots.find((r) => r.id === "claude")!.path;
  const geminiRoot = homes.skillRoots.find((r) => r.id === "gemini")!.path;
  const codexRoot = homes.skillRoots.find((r) => r.id === "codex")!.path;

  writeSkill(path.join(claudeRoot, "shared-skill"), "shared-skill");
  writeSkill(path.join(claudeRoot, "ext-off"), "ext-off");
  writeSkill(path.join(geminiRoot, "ak-advise"), "ak:advise");
  writeSkill(path.join(geminiRoot, "ext-gem"), "ext-gem");
  writeSkill(path.join(codexRoot, "codex-skill"), "codex-skill");
  writeSkill(path.join(codexRoot, "ext-codex"), "ext-codex");

  fs.writeFileSync(path.join(homes.claude, "settings.json"), JSON.stringify({ skillOverrides: { "shared-skill": "name-only", "ext-off": "off" } }, null, 2));
  fs.writeFileSync(path.join(homes.gemini, "skills.json"), JSON.stringify({ exclude: ["ext-gem"] }, null, 2));
  const extCodexMd = path.join(codexRoot, "ext-codex", "SKILL.md");
  fs.writeFileSync(path.join(homes.codex, "config.toml"), `[[skills.config]]\npath = '${extCodexMd}'\nenabled = false\n`);

  // Disable in Claude only
  engine.toggleInstalledSkill({ packId: "installed:claude", relativePath: "shared-skill", harness: "claude", enabled: false });
  assert.equal(JSON.parse(fs.readFileSync(path.join(homes.gemini, "skills.json"), "utf8")).exclude.includes("shared-skill"), false);
  assert.equal(JSON.parse(fs.readFileSync(path.join(homes.claude, "settings.json"), "utf8")).skillOverrides["shared-skill"], "off");

  // Re-enable in Claude -> restores name-only and clears switches.json
  engine.toggleInstalledSkill({ packId: "installed:claude", relativePath: "shared-skill", harness: "claude", enabled: true });
  assert.equal(JSON.parse(fs.readFileSync(path.join(homes.claude, "settings.json"), "utf8")).skillOverrides["shared-skill"], "name-only");
  assert.equal(engine.status().switches.length, 0);

  // Re-enable externally disabled skills -> removes them while active, then disable -> enable stays on (does not revert to external off), and restore puts all 3 back
  engine.toggleInstalledSkill({ packId: "installed:claude", relativePath: "ext-off", harness: "claude", enabled: true });
  engine.toggleInstalledSkill({ packId: "installed:gemini", relativePath: "ext-gem", harness: "antigravity", enabled: true });
  engine.toggleInstalledSkill({ packId: "installed:codex", relativePath: "ext-codex", harness: "codex", enabled: true });
  assert.equal(JSON.parse(fs.readFileSync(path.join(homes.claude, "settings.json"), "utf8")).skillOverrides["ext-off"], undefined);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(homes.gemini, "skills.json"), "utf8")).exclude, []);

  // Second round-trip on externally-off skills (disable -> enable) must stay on!
  engine.toggleInstalledSkill({ packId: "installed:claude", relativePath: "ext-off", harness: "claude", enabled: false });
  engine.toggleInstalledSkill({ packId: "installed:claude", relativePath: "ext-off", harness: "claude", enabled: true });
  assert.equal(JSON.parse(fs.readFileSync(path.join(homes.claude, "settings.json"), "utf8")).skillOverrides["ext-off"], undefined);

  engine.toggleInstalledSkill({ packId: "installed:codex", relativePath: "ext-codex", harness: "codex", enabled: false });
  engine.toggleInstalledSkill({ packId: "installed:codex", relativePath: "ext-codex", harness: "codex", enabled: true });
  assert.doesNotMatch(fs.readFileSync(path.join(homes.codex, "config.toml"), "utf8"), /ext-codex/);

  engine.restore();
  assert.equal(JSON.parse(fs.readFileSync(path.join(homes.claude, "settings.json"), "utf8")).skillOverrides["ext-off"], "off");
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(homes.gemini, "skills.json"), "utf8")).exclude, ["ext-gem"]);
  assert.match(fs.readFileSync(path.join(homes.codex, "config.toml"), "utf8"), /enabled = false/);
});

// approved plan: faster lists change no status. The inventory asks for real paths only when Codex's settings hold
// an array table, and a linked skill may be listed there by either spelling.
test("a skill switched off in Codex's settings shows off, by its own path or by its linked folder's real one", (t) => {
  const { root, homes, engine } = setup(t);
  const codexRoot = homes.skillRoots.find((r) => r.id === "codex")!.path;
  writeSkill(path.join(codexRoot, "release-notes"), "release-notes");
  writeSkill(path.join(codexRoot, "code-review"), "code-review");
  writeSkill(path.join(root, "team-skills", "triage"), "triage");
  fs.symlinkSync(path.join(root, "team-skills", "triage"), path.join(codexRoot, "triage"), process.platform === "win32" ? "junction" : "dir");
  const read = () => Object.fromEntries(engine.installed().filter((s) => s.packId === "installed:codex")
    .map((s) => [s.name, s.states.find((state) => state.harness === "codex")!.status]));
  const config = path.join(homes.codex, "config.toml");

  fs.writeFileSync(config, 'model = "gpt-5"\n\n[history]\npersistence = "none"\n');
  assert.deepEqual(read(), { "code-review": "on", "release-notes": "on", triage: "on" });

  for (const listed of [path.join(codexRoot, "release-notes", "SKILL.md"), fs.realpathSync(path.join(codexRoot, "triage", "SKILL.md"))]) {
    fs.appendFileSync(config, `\n[[skills.config]]\npath = '${listed}'\nenabled = false\n`);
  }
  assert.deepEqual(read(), { "code-review": "on", "release-notes": "off-external", triage: "off-external" });
});

// approved plan: faster lists keep every switch on its own skill. Switching moves the folder the scan recorded.
test("a shared folder that becomes a link between two skills' reads is recorded as a link", (t) => {
  const { root, homes, engine } = setup(t);
  const cursorRoot = homes.skillRoots.find((r) => r.id === "cursor")!.path;
  const shared = path.join(cursorRoot, "shared");
  const moved = path.join(root, "team-skills");
  writeSkill(path.join(shared, "alpha"), "alpha");
  writeSkill(path.join(shared, "beta"), "beta");

  const open = fs.openSync;
  const swap = t.mock.method(fs, "openSync", (...args: Parameters<typeof fs.openSync>) => {
    if (args[0] === path.join(shared, "beta", "SKILL.md") && !fs.existsSync(moved)) {
      fs.renameSync(shared, moved);
      fs.symlinkSync(moved, shared, process.platform === "win32" ? "junction" : "dir");
    }
    return open(...args);
  });
  const found = engine.scan();
  swap.mock.restore();
  assert.equal(found.find((skill) => skill.name === "beta")!.isSymlink, true);
});

// approved plan: faster lists change no status.
test("a Codex settings table no skill consults cannot fail the inventory", (t) => {
  const { homes, engine } = setup(t);
  const claudeRoot = homes.skillRoots.find((r) => r.id === "claude")!.path;
  writeSkill(path.join(claudeRoot, "release-notes"), "release-notes");
  fs.writeFileSync(path.join(homes.codex, "config.toml"), '["bad\\q"]\n');
  assert.deepEqual(engine.installed().map((s) => s.name), ["release-notes"]);
});

test("legacy switches.json entries without harness or relativePath become per-harness offs for the harnesses left off when one is enabled", (t) => {
  const { homes, engine } = setup(t);
  const claudeRoot = homes.skillRoots.find((r) => r.id === "claude")!.path;
  const agentsRoot = homes.skillRoots.find((r) => r.id === "agents")!.path;
  writeSkill(path.join(claudeRoot, "leg-claude"), "leg-claude");
  writeSkill(path.join(agentsRoot, "leg-agents"), "leg-agents");
  engine.scan();

  const legCodexMd = path.join(agentsRoot, "leg-agents", "SKILL.md");
  fs.writeFileSync(path.join(homes.claude, "settings.json"), JSON.stringify({ skillOverrides: { "leg-claude": "off" } }, null, 2));
  fs.writeFileSync(path.join(homes.codex, "config.toml"), `[[skills.config]]\npath = '${legCodexMd}'\nenabled = false\n`);
  fs.writeFileSync(
    path.join(homes.packdeck, "switches.json"),
    JSON.stringify([
      { name: "leg-claude", packId: "installed:claude", enabled: false },
      { name: "leg-agents", packId: "installed:agents", enabled: false },
    ], null, 2),
  );

  engine.skillSwitch("leg-claude", true, "installed:claude");
  assert.equal(JSON.parse(fs.readFileSync(path.join(homes.claude, "settings.json"), "utf8")).skillOverrides?.["leg-claude"], undefined);

  engine.toggleInstalledSkill({ packId: "installed:agents", relativePath: "leg-agents", harness: "codex", enabled: true });
  assert.equal(skillsConfigValue(fs.readFileSync(path.join(homes.codex, "config.toml"), "utf8"), legCodexMd), "absent");
  assert.deepEqual(engine.status().switches.map((s) => ({ name: s.name, packId: s.packId, enabled: s.enabled, harness: s.harness })), [
    { name: "leg-agents", packId: "installed:agents", enabled: false, harness: "grok" },
    { name: "leg-agents", packId: "installed:agents", enabled: false, harness: "pi" },
  ]);
});

test("legacy library switch without harness splits into per-harness offs when enabling one agent", (t) => {
  const { root, homes, engine } = setup(t);
  const packDir = path.join(root, "lib-pack");
  writeSkill(path.join(packDir, "skills", "tdd"), "tdd");
  const pack = engine.add(packDir);
  engine.createProfile("Daily mix");
  engine.addToProfile("Daily mix", pack.id, "tdd");
  engine.on("Daily mix");

  // Seed legacy switch without harness, alongside disabled states in all three config harnesses.
  fs.writeFileSync(
    path.join(homes.packdeck, "switches.json"),
    JSON.stringify([{ name: "tdd", packId: pack.id, enabled: false }], null, 2),
  );
  engine.on("Daily mix");

  const claudeSettings = () => JSON.parse(fs.readFileSync(path.join(homes.claude, "settings.json"), "utf8"));
  const codexSkillMd = path.join(pack.skills[0].directory, "SKILL.md");
  const agSkillsJson = () => JSON.parse(fs.readFileSync(path.join(homes.gemini, "skills.json"), "utf8"));

  assert.equal(claudeSettings().skillOverrides?.tdd, "off");
  assert.equal(skillsConfigValue(fs.readFileSync(path.join(homes.codex, "config.toml"), "utf8"), codexSkillMd), "false");
  assert.ok(agSkillsJson().exclude?.includes("tdd"));

  engine.skillSwitch("tdd", true, pack.id, { harness: "claude" });

  assert.equal(claudeSettings().skillOverrides?.tdd, undefined);
  assert.equal(skillsConfigValue(fs.readFileSync(path.join(homes.codex, "config.toml"), "utf8"), codexSkillMd), "false");
  assert.ok(agSkillsJson().exclude?.includes("tdd"));
  assert.deepEqual(
    engine.status().switches.map((s) => ({ name: s.name, packId: s.packId, enabled: s.enabled, harness: s.harness })),
    [
      { name: "tdd", packId: pack.id, enabled: false, harness: "codex" },
      { name: "tdd", packId: pack.id, enabled: false, harness: "antigravity" },
      { name: "tdd", packId: pack.id, enabled: false, harness: "grok" },
    ],
  );
});

test("safe quarantine refuses .system, nested parents, and active symlink targets, and restores cleanly", (t) => {
  const { homes, engine } = setup(t);
  const agentsRoot = homes.skillRoots.find((r) => r.id === "agents")!.path;
  const cursorRoot = homes.skillRoots.find((r) => r.id === "cursor")!.path;
  const cursorSysRoot = homes.skillRoots.find((r) => r.id === "cursor-system")!.path;

  writeSkill(path.join(agentsRoot, "shared-target"), "shared-target", "original-bytes");
  writeSkill(path.join(agentsRoot, "parent-skill"), "parent-skill");
  writeSkill(path.join(agentsRoot, "parent-skill", "nested-child"), "nested-child");
  writeSkill(path.join(cursorSysRoot, "builtin"), "builtin");
  fs.mkdirSync(cursorRoot, { recursive: true });
  fs.symlinkSync(path.join(agentsRoot, "shared-target"), path.join(cursorRoot, "linked-copy"), process.platform === "win32" ? "junction" : "dir");

  // Refuses .system
  assert.throws(() => engine.toggleInstalledSkill({ packId: "installed:cursor-system", relativePath: "builtin", harness: "cursor", enabled: false }), /read-only|system/i);

  // Refuses parent containing nested skill (both via toggleInstalledSkill and no-harness skillSwitch)
  writeSkill(path.join(cursorRoot, "cur-parent"), "cur-parent");
  writeSkill(path.join(cursorRoot, "cur-parent", "cur-child"), "cur-child");
  engine.scan();
  assert.throws(() => engine.toggleInstalledSkill({ packId: "installed:agents", relativePath: "parent-skill", harness: "kimi", enabled: false }), /nested|read-only/i);
  assert.throws(() => engine.skillSwitch("cur-parent", false, "installed:cursor", { harness: "cursor" }), /nested|read-only/i);

  // No-harness skillSwitch on a Codex .system skill still toggles Codex config (matching main)
  const codexRoot = homes.skillRoots.find((r) => r.id === "codex")!.path;
  const sysSkillMd = path.join(codexRoot, ".system", "sys-skill", "SKILL.md");
  writeSkill(path.join(codexRoot, ".system", "sys-skill"), "sys-skill");
  engine.scan();
  engine.skillSwitch("sys-skill", false, "installed:codex");
  assert.equal(skillsConfigValue(fs.readFileSync(path.join(homes.codex, "config.toml"), "utf8"), sysSkillMd), "false");
  engine.skillSwitch("sys-skill", true, "installed:codex");
  assert.equal(skillsConfigValue(fs.readFileSync(path.join(homes.codex, "config.toml"), "utf8"), sysSkillMd), "absent");

  // Refuses to quarantine agents/shared-target because cursor/linked-copy links to it
  assert.throws(() => engine.toggleInstalledSkill({ packId: "installed:agents", relativePath: "shared-target", harness: "kimi", enabled: false }), /Targeted by linked skill|links to it|read-only/i);

  // Quarantining the link itself (cursor/linked-copy) succeeds and restores exact junction
  engine.toggleInstalledSkill({ packId: "installed:cursor", relativePath: "linked-copy", harness: "cursor", enabled: false });
  assert.equal(fs.existsSync(path.join(cursorRoot, "linked-copy")), false);
  const invOff = engine.installed().find((s) => s.packId === "installed:cursor" && s.relativePath === "linked-copy")!;
  assert.equal(invOff.quarantined, true);

  engine.restore();
  assert.equal(fs.lstatSync(path.join(cursorRoot, "linked-copy")).isSymbolicLink(), true);
  assert.equal(fs.readFileSync(path.join(cursorRoot, "linked-copy", "SKILL.md"), "utf8").includes("original-bytes"), true);
});

test("quarantine routing restores quarantined shared skills on any harness chip and rolls back atomically on settings failure", (t) => {
  const { root, homes, engine } = setup(t);
  const agentsRoot = homes.skillRoots.find((r) => r.id === "agents")!.path;
  const cursorRoot = homes.skillRoots.find((r) => r.id === "cursor")!.path;
  writeSkill(path.join(agentsRoot, "shared-one"), "shared-one");
  writeSkill(path.join(cursorRoot, "cur-one"), "cur-one");

  // Shared folder quarantine chip labels other affected harnesses
  const inv1 = engine.installed();
  const sharedView = inv1.find((s) => s.packId === "installed:agents" && s.relativePath === "shared-one")!;
  const agyChip = sharedView.states.find((s) => s.harness === "antigravity")!;
  assert.match(agyChip.detail ?? "", /Moves shared folder.*Codex.*Grok/);

  // Quarantining via antigravity chip moves folder; clicking codex chip on quarantined skill restores it!
  engine.toggleInstalledSkill({ packId: "installed:agents", relativePath: "shared-one", harness: "antigravity", enabled: false });
  assert.equal(fs.existsSync(path.join(agentsRoot, "shared-one")), false);
  engine.toggleInstalledSkill({ packId: "installed:agents", relativePath: "shared-one", harness: "codex", enabled: true });
  assert.equal(fs.existsSync(path.join(agentsRoot, "shared-one")), true);

  // Master switch off -> on on shared ~/.agents/skills restores folder AND clears Codex config switch
  engine.toggleInstalledSkill({ packId: "installed:agents", relativePath: "shared-one", enabled: false });
  assert.equal(fs.existsSync(path.join(agentsRoot, "shared-one")), false);
  assert.match(fs.readFileSync(path.join(homes.codex, "config.toml"), "utf8"), /enabled = false/);
  engine.toggleInstalledSkill({ packId: "installed:agents", relativePath: "shared-one", enabled: true });
  assert.equal(fs.existsSync(path.join(agentsRoot, "shared-one")), true);
  assert.doesNotMatch(fs.readFileSync(path.join(homes.codex, "config.toml"), "utf8"), /shared-one/);
  assert.equal(engine.status().switches.length, 0);

  // No-harness switch on installed:cursor quarantines and restores
  engine.skillSwitch("cur-one", false, "installed:cursor");
  assert.equal(fs.existsSync(path.join(cursorRoot, "cur-one")), false);
  engine.skillSwitch("cur-one", true, "installed:cursor");
  assert.equal(fs.existsSync(path.join(cursorRoot, "cur-one")), true);

  // Bulk toggle atomicity: if settings write fails (beforeWrite throws), quarantine move is rolled back
  const failingEngine = openEngine({
    home: homes.packdeck,
    homes,
    allowRoots: [root],
    registerWithCli: false,
    beforeWrite: (file) => {
      if (file.endsWith("config.toml")) throw new Error("simulated concurrent edit");
    },
  });
  assert.throws(() =>
    failingEngine.toggleInstalledMany({
      items: [
        { packId: "installed:cursor", relativePath: "cur-one", harness: "cursor" },
        { packId: "installed:agents", relativePath: "shared-one", harness: "codex" },
      ],
      enabled: false,
    }),
  /simulated concurrent edit/);
  assert.equal(fs.existsSync(path.join(cursorRoot, "cur-one")), true, "cur-one rolled back from quarantine");
});

// Intent of the tests that use savedProfile: after All off, Restore or one skill switched off moves skill folders, every saved
// profile's published copy still holds its readable skills, and turning such a profile on right after Restore loads them.
function savedProfile({ homes, engine }: ReturnType<typeof setup>) {
  const claudeRoot = homes.skillRoots.find((r) => r.id === "claude")!.path;
  for (const name of ["changelog", "code-review"]) writeSkill(path.join(claudeRoot, name), name, `How to do ${name}`);
  engine.scan();
  engine.createProfile("Daily");
  for (const name of ["changelog", "code-review"]) engine.addToProfile("Daily", "installed:claude", name);
  engine.on("Daily");
  const plugin = path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-daily");
  // The skills an agent gets from the profile, each with its text; a copy every agent needs is published once, in skills.
  const copies = (agent: string) => ["skills", `${agent}-skills`].flatMap((folder) => {
    const at = path.join(plugin, folder);
    return fs.existsSync(at) ? fs.readdirSync(at).map((name) => [name, /How to do .*/.exec(fs.readFileSync(path.join(at, name, "SKILL.md"), "utf8"))?.[0]]) : [];
  }).sort();
  const whole = ["changelog", "code-review"].map((name) => [name, `How to do ${name}`]);
  return { claudeRoot, copies, whole };
}

test("a saved profile publishes its skills to each agent that does not load them itself, wherever a switch moves their folders, and right after Restore", (t) => {
  const scratch = setup(t);
  const { engine } = scratch;
  const { claudeRoot, copies, whole } = savedProfile(scratch);
  const changelog = { packId: "installed:claude", relativePath: "changelog" };
  for (const [action, run, inPlace] of [
    ["changelog off for Kimi Code alone", () => engine.toggleInstalledSkill({ ...changelog, harness: "kimi", enabled: false }).effects, ["code-review"]],
    ["changelog on for Kimi Code alone", () => engine.toggleInstalledSkill({ ...changelog, harness: "kimi", enabled: true }).effects, ["changelog", "code-review"]],
    ["changelog off", () => engine.toggleInstalledSkill({ ...changelog, enabled: false }).effects, ["code-review"]],
    ["all skills off", () => engine.allPacksOff().effects, []],
  ] as const) {
    const said = run();
    assert.deepEqual(fs.readdirSync(claudeRoot).sort(), inPlace, action);
    assert.deepEqual(copies("codex"), whole, `Codex, ${action}`);
    // Claude Code loads a skill in its own folder itself, so the profile leaves that copy out for it.
    assert.deepEqual(copies("claude"), whole.filter(([name]) => !inPlace.some((item) => item === name)), `Claude Code, ${action}`);
    assert.deepEqual(said.filter((line) => line.startsWith("Dedupe warning: ")), [], action);
  }
  engine.restore();
  assert.deepEqual(fs.readdirSync(claudeRoot).sort(), ["changelog", "code-review"]);
  assert.deepEqual(copies("codex"), whole, "Codex, Restore");
  engine.on("Daily");
  assert.deepEqual([copies("codex"), copies("claude")], [whole, []], "turned on right after Restore");
});

// README.md: Codex and Pi switch a skill in their own settings. Each off setting names the skill's own folder, once, also
// while Packdeck keeps that folder elsewhere for an agent without such a setting, and nothing of it stays once the skill
// is on again.
test("Codex's and Pi's settings switch a skill off by its own folder while that folder is moved away, and hold nothing of it once it is on again", (t) => {
  const { homes, engine } = setup(t);
  fs.mkdirSync(homes.pi!, { recursive: true });
  const folder = path.join(homes.skillRoots.find((r) => r.id === "agents")!.path, "deploy-checks");
  writeSkill(folder, "deploy-checks");
  engine.scan();
  engine.createProfile("Daily");
  engine.addToProfile("Daily", "installed:agents", "deploy-checks");
  const skill = { packId: "installed:agents", relativePath: "deploy-checks" };
  const named = () => ({
    codex: [...fs.readFileSync(path.join(homes.codex, "config.toml"), "utf8").matchAll(/^path = ['"](.*)['"]$/gm)].map((match) => match[1].replaceAll("\\\\", "\\")),
    pi: JSON.parse(fs.readFileSync(path.join(homes.pi!, "settings.json"), "utf8")).skills,
  });
  const off = { codex: [path.join(folder, "SKILL.md")], pi: [`-${folder}`] };
  engine.toggleInstalledSkill({ ...skill, enabled: false });
  assert.equal(fs.existsSync(folder), false);
  assert.deepEqual(named(), off, "the skill off");
  engine.on("Daily");
  assert.deepEqual(named(), off, "a profile switched beside it");
  engine.toggleInstalledSkill({ ...skill, enabled: true });
  assert.deepEqual(named(), { codex: [], pi: [] }, "the skill on again");
});

// VISION.md: "A switch that fails part way is undone, or its error names each copy that still holds the change".
test("a switch whose settings cannot be written puts the moved folder back and leaves the saved profile holding its skills", (t) => {
  const scratch = setup(t);
  const { root, homes, engine } = scratch;
  const { claudeRoot, copies, whole } = savedProfile(scratch);
  const failing = openEngine({
    home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false,
    beforeWrite: (file) => { if (file.endsWith("settings.json")) throw new Error("simulated concurrent edit"); },
  });
  assert.throws(() => failing.toggleInstalledSkill({ packId: "installed:claude", relativePath: "changelog", enabled: false }), /simulated concurrent edit/);
  assert.deepEqual(fs.readdirSync(claudeRoot).sort(), ["changelog", "code-review"]);
  assert.deepEqual([copies("codex"), copies("claude")], [whole, []], "after the failed switch");
  engine.on("Daily");
  assert.deepEqual([copies("codex"), copies("claude")], [whole, []], "at the next switch");
});

// Leaves no room on the disk to write the saved profile again, which every switch does once a skill it holds is deleted.
function noRoomForProfile(t: import("node:test").TestContext, claudeRoot: string) {
  fs.rmSync(path.join(claudeRoot, "code-review"), { recursive: true });
  const make = fs.mkdirSync;
  t.mock.method(fs, "mkdirSync", ((folder: fs.PathLike, options?: fs.MakeDirectoryOptions) => {
    if (String(folder).includes("pd-daily.next")) throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
    return make(folder, options);
  }) as typeof fs.mkdirSync);
}

// VISION.md: a switch's "error names each copy that still holds the change". Moving a folder needs nothing from the saved
// profiles, so one that cannot be written is named and does not undo the move.
test("beside a saved profile that cannot be written, a switch that only moves a skill's folder stands and names the cause", (t) => {
  const scratch = setup(t);
  const { engine } = scratch;
  const { claudeRoot, copies, whole } = savedProfile(scratch);
  noRoomForProfile(t, claudeRoot);
  for (const enabled of [false, true]) {
    const said = engine.toggleInstalledSkill({ packId: "installed:claude", relativePath: "changelog", harness: "kimi", enabled }).effects;
    assert.deepEqual(fs.readdirSync(claudeRoot), enabled ? ["changelog"] : []);
    const named = said.filter((line) => line.startsWith("The switch went through, but Packdeck could not write the saved profiles again: "));
    assert.equal(named.length, 1, said.join("\n"));
    assert.match(named[0], /pd-daily was not written: ENOSPC/);
    assert.deepEqual(copies("codex"), whole, "the copy published before is kept");
  }
});

// VISION.md: "A switch that fails part way is undone, or its error names each copy that still holds the change".
test("beside a saved profile that cannot be written, a failed switch puts the moved folder back and names the plugin it could not write again", (t) => {
  const scratch = setup(t);
  const { engine } = scratch;
  const { claudeRoot, copies, whole } = savedProfile(scratch);
  noRoomForProfile(t, claudeRoot);
  assert.throws(() => engine.toggleInstalledSkill({ packId: "installed:claude", relativePath: "changelog", enabled: false }), /pd-daily was not written: ENOSPC/);
  assert.deepEqual(fs.readdirSync(claudeRoot), ["changelog"]);
  assert.deepEqual(copies("codex"), whole, "the copy published before is kept");
});

// VISION.md: "When a file cannot be read or matched to Packdeck's record, Packdeck leaves it alone and says so".
test("Restore puts a moved folder back and says so when a folder of the person's own keeps it from recording the skill folders again", (t) => {
  const scratch = setup(t);
  const { homes, engine } = scratch;
  const { claudeRoot } = savedProfile(scratch);
  engine.toggleInstalledSkill({ packId: "installed:claude", relativePath: "changelog", enabled: false });
  const notes = path.join(homes.packdeck, "library", "installed--agents", "notes.md");
  fs.mkdirSync(path.dirname(notes));
  fs.writeFileSync(notes, "Skills to share with the team\n");
  writeSkill(path.join(homes.skillRoots.find((r) => r.id === "agents")!.path, "deploy-checks"), "deploy-checks");
  const said = engine.restore();
  assert.deepEqual(fs.readdirSync(claudeRoot).sort(), ["changelog", "code-review"]);
  assert.deepEqual(said.filter((line) => line.startsWith("Packdeck could not scan")), ["Packdeck could not scan the skill folders again: installed:agents conflicts with an existing library folder"]);
  assert.equal(fs.readFileSync(notes, "utf8"), "Skills to share with the team\n");
});

test("restore continues past a failed quarantine entry and still resets profiles and switches", (t) => {
  const { homes, engine } = setup(t);
  const cursorRoot = homes.skillRoots.find((r) => r.id === "cursor")!.path;
  const claudeRoot = homes.skillRoots.find((r) => r.id === "claude")!.path;
  writeSkill(path.join(cursorRoot, "c1"), "c1");
  writeSkill(path.join(cursorRoot, "c2"), "c2");
  writeSkill(path.join(claudeRoot, "cl1"), "cl1");

  engine.toggleInstalledSkill({ packId: "installed:cursor", relativePath: "c1", harness: "cursor", enabled: false });
  engine.toggleInstalledSkill({ packId: "installed:cursor", relativePath: "c2", harness: "cursor", enabled: false });
  engine.toggleInstalledSkill({ packId: "installed:claude", relativePath: "cl1", harness: "claude", enabled: false });

  // Block c1's original path on disk so c1 cannot be restored, while c2 and cl1 CAN be restored
  writeSkill(path.join(cursorRoot, "c1"), "c1-blocking");
  assert.throws(() => engine.restore(), /already exists/);
  assert.equal(fs.existsSync(path.join(cursorRoot, "c2", "SKILL.md")), true);
  assert.deepEqual(engine.status().switches, []);
});

// Restore takes the folders it may write from the settings it reads under its lock (review of the unreadable-settings
// recovery), so an app opened before another Packdeck process added a skill folder still puts that folder's skills back.
test("restore in an engine opened before a skill folder was added puts that folder's quarantined skill back", (t) => {
  const root = plainFolder("packdeck-installed-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  t.mock.method(os, "homedir", () => root);
  const env = { PACKDECK_REGISTER_CLI: "0" };
  const opened = engineFromEnv(env);
  const customDir = path.join(root, "my-custom-skills");
  writeSkill(path.join(customDir, "custom-one"), "custom-one");
  const other = engineFromEnv(env);
  other.addCustomSkillRoot(customDir);
  other.toggleInstalledSkill({ packId: "installed:custom-my-custom-skills", relativePath: "custom-one", harness: "custom", enabled: false });
  assert.equal(fs.existsSync(path.join(customDir, "custom-one", "SKILL.md")), false);

  opened.restore();
  assert.equal(fs.readFileSync(path.join(customDir, "custom-one", "SKILL.md"), "utf8"), "---\nname: custom-one\ndescription: custom-one desc\n---\nbody\n");
});

test("panel requests auto-scan, support custom roots with overlap/quarantine guards, and disambiguate copies by relativePath", (t) => {
  const { root, homes, engine } = setup(t);
  const customDir = path.join(root, "my-custom-skills");
  writeSkill(path.join(customDir, "custom-one"), "custom-one");
  writeSkill(path.join(customDir, "copy-a", "dup"), "dup", "from-copy-a");
  writeSkill(path.join(customDir, "copy-b", "dup"), "dup", "from-copy-b");

  const requests = createPanelRequests(engine);
  assert.equal(requests["packdeck.snapshot"]().installed.length, 0);

  // Overlapping custom root is refused (including drive root and case-variant on case-insensitive disks)
  assert.throws(() => requests["packdeck.customRoot.add"]({ path: root }), /overlaps/i);
  assert.throws(() => requests["packdeck.customRoot.add"]({ path: path.parse(root).root }), /overlaps/i);
  const claudeRoot = homes.skillRoots.find((r) => r.id === "claude")!.path;
  fs.mkdirSync(claudeRoot, { recursive: true });
  if (fs.existsSync(claudeRoot.toUpperCase())) {
    assert.throws(() => requests["packdeck.customRoot.add"]({ path: claudeRoot.toUpperCase() }), /overlaps/i);
  }

  // Library pack named "codex" or "pi" is NOT treated as an installed root
  const libPackDir = path.join(root, "pi");
  writeSkill(path.join(libPackDir, "skills", "pi-skill"), "pi-skill");
  engine.add(libPackDir);
  engine.skillSwitch("pi-skill", false, "pi");
  assert.equal(JSON.parse(fs.readFileSync(path.join(homes.claude, "settings.json"), "utf8")).skillOverrides["pi-skill"], "off");
  assert.equal(fs.existsSync(path.join(libPackDir, "skills", "pi-skill", "SKILL.md")), true);
  engine.restore();

  requests["packdeck.customRoot.add"]({ path: customDir });
  const snap = requests["packdeck.snapshot"]();
  assert.equal(snap.installed.some((s) => s.name === "custom-one"), true);

  // Read disambiguates copies by relativePath
  const readB = requests["packdeck.read"]({ pack: "installed:custom-my-custom-skills", skill: "dup", relativePath: "copy-b/dup", file: "SKILL.md" });
  assert.match(readB.text!, /from-copy-b/);

  // Removing custom root is refused while a skill in it is quarantined
  requests["packdeck.installed.toggle"]({ pack: "installed:custom-my-custom-skills", path: "custom-one", harness: "custom", enabled: false });
  assert.throws(() => requests["packdeck.customRoot.remove"]({ id: "custom-my-custom-skills" }), /Restore quarantined skills/);
  requests["packdeck.installed.toggle"]({ pack: "installed:custom-my-custom-skills", path: "custom-one", harness: "custom", enabled: true });
  requests["packdeck.customRoot.remove"]({ id: "custom-my-custom-skills" });
});

function makeRng(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(1664525, state) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

test("property test: lossless file/link preservation, harness isolation/restore, and scan convergence (seed 20261206, 60 cases)", () => {
  const rng = makeRng(20261206);
  const CASES = 60;
  for (let c = 0; c < CASES; c += 1) {
    const root = plainFolder("packdeck-prop-");
    try {
      const homes = defaultHomes(root);
      fs.mkdirSync(homes.packdeck, { recursive: true });
      fs.mkdirSync(homes.claude, { recursive: true });
      fs.mkdirSync(homes.codex, { recursive: true });
      fs.mkdirSync(homes.gemini, { recursive: true });
      fs.mkdirSync(homes.grok, { recursive: true });

      const claudeRoot = homes.skillRoots.find((r) => r.id === "claude")!.path;
      const geminiRoot = homes.skillRoots.find((r) => r.id === "gemini")!.path;
      const cursorRoot = homes.skillRoots.find((r) => r.id === "cursor")!.path;
      const agentsRoot = homes.skillRoots.find((r) => r.id === "agents")!.path;
      const expectedBytes = new Map<string, string>();

      const claudePrior = rng() < 0.34 ? "name-only" : rng() < 0.67 ? "off" : undefined;
      fs.writeFileSync(
        path.join(homes.claude, "settings.json"),
        JSON.stringify({ unrelatedKey: c, ...(claudePrior ? { skillOverrides: { s1: claudePrior } } : {}) }, null, 2),
      );
      const gemPriorExclude = rng() < 0.5 ? ["folder-s2", "kept-external"] : ["kept-external"];
      fs.writeFileSync(path.join(homes.gemini, "skills.json"), JSON.stringify({ exclude: gemPriorExclude }, null, 2));

      const s1Dir = path.join(claudeRoot, "s1");
      writeSkill(s1Dir, "s1", `payload-${c}-1`);
      expectedBytes.set(path.join(s1Dir, "SKILL.md"), fs.readFileSync(path.join(s1Dir, "SKILL.md"), "utf8"));

      const s2Dir = path.join(geminiRoot, "folder-s2");
      writeSkill(s2Dir, "ns:s2", `payload-${c}-2`);
      expectedBytes.set(path.join(s2Dir, "SKILL.md"), fs.readFileSync(path.join(s2Dir, "SKILL.md"), "utf8"));

      const s3Dir = path.join(cursorRoot, "s3");
      writeSkill(s3Dir, "s3", `payload-${c}-3`);
      expectedBytes.set(path.join(s3Dir, "SKILL.md"), fs.readFileSync(path.join(s3Dir, "SKILL.md"), "utf8"));

      const s4Dir = path.join(agentsRoot, "shared-s4");
      writeSkill(s4Dir, "shared-s4", `payload-${c}-4`);
      expectedBytes.set(path.join(s4Dir, "SKILL.md"), fs.readFileSync(path.join(s4Dir, "SKILL.md"), "utf8"));

      const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false });

      for (let step = 0; step < 6; step += 1) {
        const pick = Math.floor(rng() * 5);
        const enabled = rng() < 0.5;
        if (pick === 0) {
          engine.toggleInstalledSkill({ packId: "installed:claude", relativePath: "s1", harness: "claude", enabled });
          const gem = JSON.parse(fs.readFileSync(path.join(homes.gemini, "skills.json"), "utf8")) as { exclude: string[] };
          assert.equal(gem.exclude.includes("s1"), false);
          const s1State = engine.installed().find((i) => i.key === "installed:claude:s1")!.states[0];
          assert.equal(s1State.status === "on" || s1State.status === "custom-external", enabled);
        } else if (pick === 1) {
          engine.toggleInstalledSkill({ packId: "installed:gemini", relativePath: "folder-s2", harness: "antigravity", enabled });
          const s2State = engine.installed().find((i) => i.key === "installed:gemini:folder-s2")!.states[0];
          assert.equal(s2State.status === "on", enabled);
        } else if (pick === 2) {
          engine.toggleInstalledSkill({ packId: "installed:cursor", relativePath: "s3", harness: "cursor", enabled });
          const s3State = engine.installed().find((i) => i.key === "installed:cursor:s3")!.states[0];
          assert.equal(s3State.status === "on", enabled);
        } else if (pick === 3) {
          engine.toggleInstalledSkill({ packId: "installed:agents", relativePath: "shared-s4", harness: "antigravity", enabled });
          const s4View = engine.installed().find((i) => i.key === "installed:agents:shared-s4")!;
          assert.equal(s4View.quarantined, !enabled);
        } else {
          // Mutate disk with .trash and check scan convergence
          const trashDir = path.join(claudeRoot, ".trash", `t-${step}`);
          writeSkill(trashDir, "trash-skill");
          const inv = engine.installed();
          const keys = inv.map((i) => i.key);
          assert.equal(new Set(keys).size, keys.length, "scan convergence: unique keys");
          assert.equal(inv.some((i) => i.relativePath.includes(".trash")), false);
        }
      }

      engine.restore();

      for (const [file, content] of expectedBytes) {
        assert.equal(fs.readFileSync(file, "utf8"), content);
      }
      const claudeAfter = JSON.parse(fs.readFileSync(path.join(homes.claude, "settings.json"), "utf8"));
      assert.equal(claudeAfter.unrelatedKey, c);
      assert.equal(claudeAfter.skillOverrides?.s1, claudePrior);
      const gemAfter = JSON.parse(fs.readFileSync(path.join(homes.gemini, "skills.json"), "utf8"));
      assert.deepEqual([...gemAfter.exclude].sort(), [...gemPriorExclude].sort());
      const finalInv = engine.installed();
      assert.equal(finalInv.length, 4);
      assert.equal(finalInv.every((i) => !i.quarantined), true);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }
});

// Per-agent reload guidance: after initial marketplace setup, only agents whose settings changed need a reload.
test("reload steps follow every subset of installed skill switches, including a repeated switch", (t) => {
  const { homes, engine } = setup(t);
  const agents = [
    ["claude", "claude", "Claude Code: run /reload-plugins"],
    ["codex", "codex", "Codex: start a new session"],
    ["gemini", "antigravity", "Antigravity: start a new conversation"],
  ];
  const switches = agents.map(([root, harness]) => {
    const name = `${root}-review`;
    writeSkill(path.join(homes.skillRoots.find((item) => item.id === root)!.path, name), name);
    return { packId: `installed:${root}`, name, harness, enabled: false };
  });
  engine.skillSwitchMany(switches);
  for (let mask = 0; mask < 8; mask++) {
    const targets = switches.map((item, i) => ({ ...item, enabled: Boolean(mask & (1 << i)) }));
    const expected = agents.filter((_, i) => mask & (1 << i)).map(([, , line]) => line);
    assert.deepEqual(engine.skillSwitchMany(targets).effects, expected, `enable ${mask}`);
    assert.deepEqual(engine.skillSwitchMany(targets).effects, [], `repeat ${mask}`);
    assert.deepEqual(engine.skillSwitchMany(switches).effects, expected, `disable ${mask}`);
  }
});
