import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test, { type TestContext } from "node:test";
import { engineFromEnv, openEngine } from "../src/engine.ts";
import { defaultHomes } from "../src/paths.ts";
import { tomlStringArrayItems } from "../src/toml-edit.ts";

// Intent (review of the Grok part): Packdeck changes Grok's settings only for plugin folders and list entries it owns,
// keeps a person's edit across switches and restore, offers a switch only where its own entry decides the skill, and
// leaves a Grok home that is not there alone for ordinary library switches.
const packFixture = fileURLToPath(new URL("fixtures/pstack", import.meta.url));
const skillFixture = fileURLToPath(new URL("fixtures/matt/skills/tdd/", import.meta.url));
const profile = "Daily Mix";
const slug = "pd-daily-mix";
const CONFIG = "[cli]\ninstaller = 'internal'\n";

function setup(t: TestContext, config: string | null = CONFIG) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-grok-custody-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const homes = defaultHomes(root);
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false });
  const pack = engine.add(packFixture);
  engine.createProfile(profile);
  engine.addToProfile(profile, pack.id, "tdd");
  const file = path.join(homes.grok, "config.toml");
  if (config !== null) {
    fs.mkdirSync(homes.grok, { recursive: true });
    fs.writeFileSync(file, config);
  }
  const agents = homes.skillRoots.find((item) => item.id === "agents")!.path;
  return { root, homes, engine, pack, file, agents, plugin: path.join(homes.grok, "plugins", slug), read: () => fs.readFileSync(file, "utf8") };
}

const listed = (text: string, section: string, key: string) => tomlStringArrayItems(text, section, key).map((item) => item.value);

test("switching a profile off leaves a folder Packdeck did not publish, and Grok's settings, as they are", (t) => {
  const { engine, plugin, read } = setup(t);
  fs.mkdirSync(path.join(plugin, "skills"), { recursive: true });
  fs.writeFileSync(path.join(plugin, "mine.txt"), "mine");
  const report = engine.off(profile);
  assert.equal(read(), CONFIG);
  assert.ok(fs.existsSync(path.join(plugin, "mine.txt")));
  assert.match(report.effects.join("\n"), /did not publish, so Packdeck left it and did not change its setting/);
  engine.restore();
  assert.ok(fs.existsSync(path.join(plugin, "mine.txt")));
});

test("a list edited by hand between two switches keeps the edit on restore", (t) => {
  const { engine, pack, file, read } = setup(t);
  engine.on(profile);
  assert.deepEqual(listed(read(), "plugins", "enabled"), [slug]);
  fs.writeFileSync(file, read().replace(`["${slug}"]`, `["${slug}", "mine"]`));
  engine.addToProfile(profile, pack.id, "blast-radius");
  engine.restore();
  assert.deepEqual(listed(read(), "plugins", "enabled"), ["mine"]);
});

test("an installed skill disabled under both its name and its folder name is read-only, from the inventory and the command line", (t) => {
  const { engine, agents, file, read } = setup(t, `${CONFIG}\n[skills]\ndisabled = ["tdd", "tdd-copy"]\n`);
  fs.cpSync(skillFixture, path.join(agents, "tdd-copy"), { recursive: true });
  engine.scan();
  const state = () => engine.installed({ harness: "grok" }).find((entry) => entry.relativePath === "tdd-copy")?.states.find((item) => item.harness === "grok");
  assert.equal(state()?.canToggle, false);
  const before = read();
  assert.throws(() => engine.skillSwitch("tdd", true, undefined, { harness: "grok", path: "tdd-copy" }), /Disabled in Grok|read-only/);
  assert.equal(read(), before);
  fs.writeFileSync(file, `${CONFIG}\n[skills]\ndisabled = ["tdd-copy"]\n`);
  assert.equal(state()?.canToggle, false);
  fs.writeFileSync(file, `${CONFIG}\n[skills]\ndisabled = ["tdd"]\n`);
  assert.equal(state()?.canToggle, true);
});

test("a library switch is held for a skill another Grok folder holds under that name, found by its SKILL.md name", (t) => {
  const { engine, pack, agents, read } = setup(t);
  engine.on(profile);
  const other = path.join(agents, "renamed-folder");
  fs.cpSync(skillFixture, other, { recursive: true });
  const report = engine.skillSwitch("tdd", false, pack.id);
  assert.deepEqual(listed(read(), "skills", "disabled"), []);
  assert.match(report.effects.join("\n"), /another skill with that name/);
});

test("switching a library skill on takes out only the entry Packdeck made, never one the person wrote", (t) => {
  const { engine, pack, read } = setup(t, `${CONFIG}\n[skills]\ndisabled = ["tdd"]\n`);
  engine.on(profile);
  engine.skillSwitch("tdd", false, pack.id);
  engine.skillSwitch("tdd", true, pack.id);
  assert.deepEqual(listed(read(), "skills", "disabled"), ["tdd"]);
  engine.restore();
  assert.deepEqual(listed(read(), "skills", "disabled"), ["tdd"]);
});

test("a library switch creates no Grok home or config when Grok is not installed", (t) => {
  const { engine, pack, homes } = setup(t, null);
  const report = engine.skillSwitch("tdd", false, pack.id);
  engine.skillSwitch("tdd", true, pack.id);
  assert.equal(fs.existsSync(homes.grok), false);
  assert.doesNotMatch(report.effects.join("\n"), /Grok Build/);
});

test("switching a Pi skill back on removes the entry however its folder was spelled", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-pi-spelling-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const piHome = path.join(root, "pi-agent");
  const home = path.join(root, "home");
  t.mock.method(os, "homedir", () => home);
  const engine = engineFromEnv({ PI_CODING_AGENT_DIR: piHome, PACKDECK_GEMINI_HOME: path.join(home, "gemini") });
  const folder = path.join(home, ".agents", "skills", "tdd");
  fs.mkdirSync(path.dirname(folder), { recursive: true });
  fs.cpSync(skillFixture, folder, { recursive: true });
  fs.mkdirSync(piHome, { recursive: true });
  const spelling = `-${path.dirname(folder)}${path.sep}.${path.sep}tdd`;
  fs.writeFileSync(path.join(piHome, "settings.json"), JSON.stringify({ skills: [spelling, "+keep"] }));
  engine.scan();
  const state = () => engine.installed({ harness: "pi" }).find((entry) => entry.relativePath === "tdd")?.states.find((item) => item.harness === "pi");
  assert.match(state()?.status ?? "", /^off/);
  engine.toggleInstalledSkill({ packId: "installed:agents", relativePath: "tdd", harness: "pi", enabled: true });
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(piHome, "settings.json"), "utf8")).skills, ["+keep"]);
  assert.equal(state()?.status, "on");
});

test("a hook left in a Grok copy reached through a link inside Grok's own folder is named by its real place", (t) => {
  const { engine, homes } = setup(t);
  const store = path.join(homes.grok, "store");
  fs.mkdirSync(store, { recursive: true });
  fs.symlinkSync(store, path.join(homes.grok, "plugins"), process.platform === "win32" ? "junction" : "dir");
  engine.on(profile);
  const copy = path.join(store, slug);
  assert.ok(fs.existsSync(path.join(copy, ".claude-plugin", "plugin.json")));
  fs.mkdirSync(path.join(copy, "hooks"), { recursive: true });
  fs.writeFileSync(path.join(copy, "hooks", "hooks.json"), JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: "command", command: "echo hi" }] }] } }));
  const report = engine.off(profile);
  assert.ok(fs.existsSync(path.join(copy, "hooks", "hooks.json")), "an edited copy is left");
  assert.ok(report.effects.some((line) => line.includes(copy) && /hook/i.test(line)), `the real place is named: ${report.effects.join(" | ")}`);
});
