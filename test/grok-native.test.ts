import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test, { type TestContext } from "node:test";
import { agentName } from "../src/harness-registry.ts";
import { openEngine } from "../src/engine.ts";
import { defaultHomes } from "../src/paths.ts";
import { harnessReports, HARNESSES, readersOfRoot } from "../src/harnesses.ts";

// Intent (the captain's words for this work): Grok Build is supported natively - Packdeck publishes the profile plugin
// to Grok's own plugins folder and edits config.toml itself, refuses a folder it does not own, and restore puts every
// byte back.
const packFixture = fileURLToPath(new URL("fixtures/pstack", import.meta.url));
const skillFixture = fileURLToPath(new URL("fixtures/matt/skills/tdd/", import.meta.url));
const profile = "Daily Mix";
const slug = "pd-daily-mix";

function setup(t: TestContext, config?: string) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-grok-native-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const homes = defaultHomes(root);
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false });
  const pack = engine.add(packFixture);
  engine.createProfile(profile);
  engine.addToProfile(profile, pack.id, "tdd");
  fs.mkdirSync(homes.grok, { recursive: true });
  const file = path.join(homes.grok, "config.toml");
  if (config !== undefined) fs.writeFileSync(file, config);
  return { root, homes, engine, pack, file, plugin: path.join(homes.grok, "plugins", slug), read: () => fs.readFileSync(file, "utf8") };
}

test("switching a profile on publishes its plugin to Grok's plugins folder and lists it as enabled, in the person's own layout", (t) => {
  const original = "# my grok settings\n[cli]\ninstaller = 'internal'\n\n[plugins]\nenabled = [\n  'workspace', # keep\n]\n";
  const { engine, plugin, read } = setup(t, original);
  engine.on(profile);
  assert.ok(fs.existsSync(path.join(plugin, ".claude-plugin", "plugin.json")), "the plugin manifest is published");
  assert.ok(fs.existsSync(path.join(plugin, "skills", "tdd", "SKILL.md")), "the skill is published");
  assert.equal(read(), "# my grok settings\n[cli]\ninstaller = 'internal'\n\n[plugins]\nenabled = [\n  'workspace', # keep\n  'pd-daily-mix',\n]\n");
});

test("switching it off takes the folder away and moves the name to disabled; restore returns config.toml byte for byte", (t) => {
  const original = "[cli]\ninstaller = 'internal'\n";
  const { engine, plugin, read } = setup(t, original);
  engine.on(profile);
  engine.off(profile);
  assert.equal(fs.existsSync(plugin), false);
  assert.equal(read(), `${original}\n[plugins]\ndisabled = ["pd-daily-mix"]\n`);
  engine.restore();
  assert.equal(read(), original);
  assert.equal(fs.existsSync(plugin), false);
});

test("restore removes a config.toml Packdeck created, and the plugin folder with it", (t) => {
  const { engine, plugin, file } = setup(t);
  engine.on(profile);
  assert.ok(fs.existsSync(file));
  engine.restore();
  assert.equal(fs.existsSync(file), false);
  assert.equal(fs.existsSync(plugin), false);
});

test("a plugin folder Packdeck did not publish is left as it is, and Grok's config is not told to enable it", (t) => {
  const original = "[cli]\ninstaller = 'internal'\n";
  const { engine, plugin, read } = setup(t, original);
  fs.mkdirSync(plugin, { recursive: true });
  fs.writeFileSync(path.join(plugin, "mine.txt"), "mine");
  const report = engine.on(profile);
  assert.equal(fs.readFileSync(path.join(plugin, "mine.txt"), "utf8"), "mine");
  assert.equal(fs.readdirSync(plugin).length, 1);
  assert.match(report.effects.join("\n"), /did not publish.*left it/);
  assert.equal(read().includes('"pd-daily-mix"') && /enabled\s*=\s*\[[^\]]*pd-daily-mix/.test(read()), false);
  engine.restore();
  assert.equal(fs.readFileSync(path.join(plugin, "mine.txt"), "utf8"), "mine");
  assert.equal(read(), original);
});

test("a plugins folder that is a link leading outside Packdeck's folders is refused", (t) => {
  const { engine, homes, read } = setup(t, "[cli]\ninstaller = 'internal'\n");
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-grok-outside-"));
  t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
  fs.symlinkSync(outside, path.join(homes.grok, "plugins"), process.platform === "win32" ? "junction" : "dir");
  const report = engine.on(profile);
  assert.deepEqual(fs.readdirSync(outside), []);
  assert.match(report.effects.join("\n"), new RegExp(`outside ${agentName("grok")}'s own folder`));
  assert.equal(read(), "[cli]\ninstaller = 'internal'\n");
});

test("a plugin folder someone edited after Packdeck published it is not removed", (t) => {
  const { engine, plugin } = setup(t, "[cli]\ninstaller = 'internal'\n");
  engine.on(profile);
  fs.writeFileSync(path.join(plugin, "extra.txt"), "added by hand");
  const report = engine.off(profile);
  assert.equal(fs.readFileSync(path.join(plugin, "extra.txt"), "utf8"), "added by hand");
  assert.match(report.effects.join("\n"), /no longer exactly what Packdeck published/);
});

test("Grok is left alone when it is not installed: no home, no plugins folder, no config", (t) => {
  const { engine, homes } = setup(t);
  fs.rmSync(homes.grok, { recursive: true, force: true });
  engine.on(profile);
  assert.equal(fs.existsSync(homes.grok), false);
});

test("a skill switched off for Grok goes in [skills].disabled and comes back on restore", (t) => {
  const original = "[cli]\ninstaller = 'internal'\n";
  const { engine, homes, read } = setup(t, original);
  const folder = path.join(homes.skillRoots.find((root) => root.id === "agents")!.path, "tdd");
  fs.mkdirSync(path.dirname(folder), { recursive: true });
  fs.cpSync(skillFixture, folder, { recursive: true });
  engine.scan();
  engine.toggleInstalledSkill({ packId: "installed:agents", relativePath: "tdd", harness: "grok", enabled: false });
  assert.match(read(), /\[skills\]\ndisabled = \["tdd"\]/);
  assert.ok(fs.existsSync(path.join(folder, "SKILL.md")), "the shared folder is not moved");
  const item = engine.installed({ harness: "grok" }).find((entry) => entry.packId === "installed:agents");
  assert.equal(item?.states.find((state) => state.harness === "grok")?.status, "off-packdeck");
  engine.restore();
  assert.equal(read(), original);
});

test("Pi's skills are switched off with a -folder entry in its settings.json, leaving the shared folder in place", (t) => {
  const { engine, homes } = setup(t);
  fs.mkdirSync(homes.pi!, { recursive: true });
  const folder = path.join(homes.skillRoots.find((root) => root.id === "agents")!.path, "tdd");
  fs.mkdirSync(path.dirname(folder), { recursive: true });
  fs.cpSync(skillFixture, folder, { recursive: true });
  engine.scan();
  const settings = path.join(homes.pi!, "settings.json");
  engine.toggleInstalledSkill({ packId: "installed:agents", relativePath: "tdd", harness: "pi", enabled: false });
  assert.deepEqual(JSON.parse(fs.readFileSync(settings, "utf8")), { skills: [`-${folder}`] });
  assert.ok(fs.existsSync(path.join(folder, "SKILL.md")));
  engine.toggleInstalledSkill({ packId: "installed:agents", relativePath: "tdd", harness: "pi", enabled: true });
  assert.deepEqual(JSON.parse(fs.readFileSync(settings, "utf8")).skills, []);
});

test("the registry lists every harness that reads ~/.agents/skills, in the order Packdeck reports them", () => {
  assert.deepEqual(readersOfRoot("agents"), ["codex", "antigravity", "grok", "pi", "copilot", "kimi", "opencode", "cursor"]);
  assert.deepEqual(HARNESSES.filter((spec) => spec.infinitary).map((spec) => spec.id), ["claude", "codex", "antigravity", "grok", "pi", "copilot", "kimi", "opencode"]);
});

test("the harness report finds each harness by its own folders and marks shared roots", (t) => {
  const { homes } = setup(t);
  fs.mkdirSync(path.join(path.dirname(homes.grok), ".copilot", "skills"), { recursive: true });
  const reports = harnessReports(homes);
  const copilot = reports.find((item) => item.id === "copilot")!;
  assert.equal(copilot.folderFound, true);
  assert.deepEqual(copilot.roots.map((root) => [root.id, root.shared, root.switch]), [["copilot", false, "folders"], ["agents", true, "folders"]]);
  assert.equal(reports.find((item) => item.id === "opencode")!.folderFound, false);
  assert.equal(reports.find((item) => item.id === "grok")!.folderFound, true);
  // Antigravity switches only its own folder by settings; the shared root it reads is moved.
  assert.deepEqual(reports.find((item) => item.id === "antigravity")!.roots.map((root) => [root.id, root.switch]), [["agents", "folders"], ["gemini", "settings"]]);
  // Another harness reading Claude's folder does not hide that Claude's own folder is there.
  fs.mkdirSync(path.join(path.dirname(homes.grok), ".claude", "skills"), { recursive: true });
  assert.equal(harnessReports(homes).find((item) => item.id === "claude")!.folderFound, true);
  assert.ok(readersOfRoot("config-agents").includes("kimi"), "Kimi's ~/.config/agents/skills is a registered root");
});
