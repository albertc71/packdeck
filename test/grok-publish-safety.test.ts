import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test, { type TestContext } from "node:test";
import { agentName } from "../src/harness-registry.ts";
import { engineFromEnv, openEngine } from "../src/engine.ts";
import { defaultHomes } from "../src/paths.ts";
import { fileOnlyEnv } from "./agent-env.ts";

// Intent (PACK-91's approved plan, Grok Build part): Packdeck removes or replaces only a Grok plugin folder it
// published itself, confines every write to Grok's own plugins folder, puts the previous folder back when a switch
// fails, and names a hook left in a Grok copy after its yes is gone.
const packFixture = fileURLToPath(new URL("fixtures/pstack", import.meta.url));
const skillFixture = fileURLToPath(new URL("fixtures/matt/skills/tdd/", import.meta.url));
const profile = "Daily Mix";
const slug = "pd-daily-mix";
const CONFIG = "[cli]\ninstaller = 'internal'\n";

function setup(t: TestContext, config = CONFIG) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-grok-safety-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const homes = defaultHomes(root);
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false });
  const pack = engine.add(packFixture);
  engine.createProfile(profile);
  engine.addToProfile(profile, pack.id, "tdd");
  fs.mkdirSync(homes.grok, { recursive: true });
  const file = path.join(homes.grok, "config.toml");
  fs.writeFileSync(file, config);
  return { root, homes, engine, pack, file, plugin: path.join(homes.grok, "plugins", slug), read: () => fs.readFileSync(file, "utf8") };
}

test("a folder with the very bytes Packdeck would publish, but never published by it, is left and survives restore", (t) => {
  const { engine, plugin, root } = setup(t);
  engine.on(profile);
  const copy = path.join(root, "copy");
  fs.cpSync(plugin, copy, { recursive: true });
  engine.restore();
  fs.cpSync(copy, plugin, { recursive: true });
  const report = engine.on(profile);
  assert.match(report.effects.join("\n"), /did not publish/);
  engine.restore();
  assert.ok(fs.existsSync(path.join(plugin, ".claude-plugin", "plugin.json")));
});

test("a plugins folder that is a link into another folder Packdeck writes to is refused", (t) => {
  const { engine, homes, root } = setup(t);
  const target = path.join(root, "elsewhere");
  fs.mkdirSync(target);
  fs.symlinkSync(target, path.join(homes.grok, "plugins"), process.platform === "win32" ? "junction" : "dir");
  const report = engine.on(profile);
  assert.deepEqual(fs.readdirSync(target), []);
  assert.match(report.effects.join("\n"), new RegExp(`outside ${agentName("grok")}'s own folder`));
});

test("when the settings cannot be written, the plugin folder a switch replaced comes back as it was", (t) => {
  const { engine, pack, plugin, file } = setup(t);
  engine.on(profile);
  assert.deepEqual(fs.readdirSync(path.join(plugin, "skills")), ["tdd"]);
  // [plugins] written as an inline table: Packdeck will not edit it, so the switch fails after the folder changed.
  fs.writeFileSync(file, "plugins = { enabled = [] }\n");
  assert.throws(() => engine.addToProfile(profile, pack.id, "blast-radius"));
  assert.deepEqual(fs.readdirSync(path.join(plugin, "skills")), ["tdd"]);
  assert.deepEqual(fs.readdirSync(path.dirname(plugin)), [slug], "no staging or set-aside folder is left");
  assert.equal(fs.readFileSync(file, "utf8"), "plugins = { enabled = [] }\n");
});

test("when the settings cannot be written, a folder a switch took away is put back", (t) => {
  const { engine, plugin, file } = setup(t);
  engine.on(profile);
  fs.writeFileSync(file, "plugins = { enabled = [] }\n");
  assert.throws(() => engine.off(profile));
  assert.ok(fs.existsSync(path.join(plugin, "skills", "tdd", "SKILL.md")));
  assert.deepEqual(fs.readdirSync(path.dirname(plugin)), [slug]);
});

test("a hook left in Grok's copy of a plugin is named once the profile is off", (t) => {
  const { engine, plugin } = setup(t);
  engine.on(profile);
  fs.mkdirSync(path.join(plugin, "hooks"), { recursive: true });
  fs.writeFileSync(path.join(plugin, "hooks", "hooks.json"), JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: "command", command: "echo hi" }] }] } }));
  const report = engine.off(profile);
  assert.match(report.effects.join("\n"), /still in .*pd-daily-mix.*hooks|hook.*pd-daily-mix/is);
});

test("a library skill switched off is switched off for Grok too, unless an unmanaged skill of that name would go with it", (t) => {
  const { engine, homes, pack, read } = setup(t);
  engine.on(profile);
  engine.skillSwitch("tdd", false, pack.id);
  assert.match(read(), /disabled = \["tdd"\]/);
  engine.skillSwitch("tdd", true, pack.id);
  assert.doesNotMatch(read(), /disabled = \["tdd"\]/);
  const folder = path.join(homes.skillRoots.find((item) => item.id === "agents")!.path, "tdd");
  fs.mkdirSync(path.dirname(folder), { recursive: true });
  fs.cpSync(skillFixture, folder, { recursive: true });
  const report = engine.skillSwitch("tdd", false, pack.id);
  assert.doesNotMatch(read(), /disabled = \["tdd"\]/);
  assert.match(report.effects.join("\n"), /another skill with that name/);
});

test("an installed skill listed in ignore, or matched only by its folder name, is shown off and not offered as a switch", (t) => {
  const { engine, homes, file } = setup(t, `${CONFIG}\n[skills]\ndisabled = ["tdd"]\nignore = ["tdd"]\n`);
  const folder = path.join(homes.skillRoots.find((item) => item.id === "agents")!.path, "tdd");
  fs.mkdirSync(path.dirname(folder), { recursive: true });
  fs.cpSync(skillFixture, folder, { recursive: true });
  engine.scan();
  const state = () => engine.installed({ harness: "grok" }).find((entry) => entry.packId === "installed:agents")?.states.find((item) => item.harness === "grok");
  assert.equal(state()?.canToggle, false);
  fs.writeFileSync(file, `${CONFIG}\n[skills]\ndisabled = ["tdd"]\n`);
  assert.equal(state()?.canToggle, true);
  engine.toggleInstalledSkill({ packId: "installed:agents", relativePath: "tdd", harness: "grok", enabled: true });
  assert.doesNotMatch(fs.readFileSync(file, "utf8"), /"tdd"/);
});

test("the Pi settings home is written through the engine the command line and the desktop open", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-pi-env-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const piHome = path.join(root, "elsewhere", "pi-agent");
  fs.mkdirSync(piHome, { recursive: true });
  const home = path.join(root, "home");
  t.mock.method(os, "homedir", () => home);
  const engine = engineFromEnv({ ...fileOnlyEnv(home), PI_CODING_AGENT_DIR: piHome, PACKDECK_GEMINI_HOME: path.join(home, "gemini") });
  const folder = path.join(home, ".agents", "skills", "tdd");
  fs.mkdirSync(path.dirname(folder), { recursive: true });
  fs.cpSync(skillFixture, folder, { recursive: true });
  engine.scan();
  const report = engine.toggleInstalledSkill({ packId: "installed:agents", relativePath: "tdd", harness: "pi", enabled: false });
  assert.deepEqual(report.commands, [], "a Pi settings test must not register plugins with installed agents");
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(piHome, "settings.json"), "utf8")).skills, [`-${folder}`]);
  engine.restore();
  assert.equal(fs.existsSync(path.join(piHome, "settings.json")), false);
});

test("restore puts a removed item back in its own quotes and comment, and keeps a later edit to the same list", (t) => {
  const original = `${CONFIG}\n[plugins]\ndisabled = [\n  'other', # keep me\n  'pd-daily-mix', # mine\n]\n`;
  const { engine, file, read } = setup(t, original);
  engine.on(profile);
  assert.doesNotMatch(read(), /pd-daily-mix.*# mine/);
  assert.match(read(), /^  # mine$/m);
  engine.restore();
  assert.equal(read(), original);

  engine.on(profile);
  fs.writeFileSync(file, `${read()}\n[later]\nkey = 1\n`.replace("'other',", "'other', 'added-by-hand',"));
  engine.restore();
  assert.match(read(), /'added-by-hand'/);
  assert.match(read(), /pd-daily-mix/);
});
