import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test, { type TestContext } from "node:test";
import { agentName } from "../src/harness-registry.ts";
import { engineFromEnv, openEngine } from "../src/engine.ts";
import { defaultHomes } from "../src/paths.ts";
import { tomlStringArrayItems } from "../src/toml-edit.ts";
import { createPanelRequests } from "../src/panel-requests.ts";
import { fileOnlyEnv } from "./agent-env.ts";
import { plainFolder } from "./scratch-folder.ts";

// Intent (review of the Grok part): Packdeck changes Grok's settings only for plugin folders and list entries it owns,
// keeps a person's edit across switches and restore, offers a switch only where its own entry decides the skill, and
// leaves a Grok home that is not there alone for ordinary library switches.
const packFixture = fileURLToPath(new URL("fixtures/pstack", import.meta.url));
const skillFixture = fileURLToPath(new URL("fixtures/matt/skills/tdd/", import.meta.url));
const profile = "Daily Mix";
const slug = "pd-daily-mix";
const CONFIG = "[cli]\ninstaller = 'internal'\n";

function setup(t: TestContext, config: string | null = CONFIG) {
  const root = plainFolder("packdeck-grok-custody-");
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
  assert.throws(() => engine.skillSwitch("tdd", true, undefined, { harness: "grok", path: "tdd-copy" }), /Disabled in ~\/\.grok\/config\.toml|read-only/);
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

// Intent (review of the skill switches): the panel reads which names Grok's settings switch off, and which of those
// entries switching a library skill on takes out, so a switch the engine holds shows as those settings leave it.
test("the panel's snapshot names each skill Grok's settings switch off, and marks only the entries Packdeck wrote", (t) => {
  const { engine, pack, agents, homes } = setup(t, `${CONFIG}\n[skills]\ndisabled = ["kept-by-hand"]\nignore = ["left-alone"]\n`);
  const snapshot = () => createPanelRequests(engine)["packdeck.snapshot"]().grokSkillsOff;
  engine.on(profile);
  engine.skillSwitch("tdd", false, pack.id);
  assert.deepEqual(snapshot(), [{ name: "kept-by-hand", packdeck: false }, { name: "tdd", packdeck: true }, { name: "left-alone", packdeck: false }]);
  // Once another Grok folder holds tdd, the switch is held and the entry Packdeck wrote stays, still Packdeck's.
  fs.cpSync(skillFixture, path.join(agents, "tdd"), { recursive: true });
  engine.skillSwitch("tdd", false, pack.id);
  assert.deepEqual(snapshot().find((entry: { name: string }) => entry.name === "tdd"), { name: "tdd", packdeck: true });
  // An ignore entry the person adds keeps tdd off even once Packdeck's own entry comes out.
  const config = path.join(homes.grok, "config.toml");
  const written = fs.readFileSync(config, "utf8");
  fs.writeFileSync(config, written.replace('ignore = ["left-alone"]', 'ignore = ["left-alone", "tdd"]'));
  assert.deepEqual(snapshot().find((entry: { name: string }) => entry.name === "tdd"), { name: "tdd", packdeck: false });
  fs.writeFileSync(config, written);
  engine.skillSwitch("tdd", true, pack.id);
  assert.deepEqual(snapshot(), [{ name: "kept-by-hand", packdeck: false }, { name: "left-alone", packdeck: false }]);
  fs.rmSync(path.join(homes.grok, "config.toml"));
  assert.deepEqual(snapshot(), []);
});

test("a library switch creates no Grok home or config when Grok is not installed", (t) => {
  const { engine, pack, homes } = setup(t, null);
  const report = engine.skillSwitch("tdd", false, pack.id);
  engine.skillSwitch("tdd", true, pack.id);
  assert.equal(fs.existsSync(homes.grok), false);
  assert.doesNotMatch(report.effects.join("\n"), new RegExp(agentName("grok")));
});

test("switching a Pi skill back on removes the entry however its folder was spelled", (t) => {
  const root = plainFolder("packdeck-pi-spelling-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const piHome = path.join(root, "pi-agent");
  const home = path.join(root, "home");
  t.mock.method(os, "homedir", () => home);
  const engine = engineFromEnv({ ...fileOnlyEnv(home), PI_CODING_AGENT_DIR: piHome, PACKDECK_GEMINI_HOME: path.join(home, "gemini") });
  const folder = path.join(home, ".agents", "skills", "tdd");
  fs.mkdirSync(path.dirname(folder), { recursive: true });
  fs.cpSync(skillFixture, folder, { recursive: true });
  fs.mkdirSync(piHome, { recursive: true });
  const spelling = `-${path.dirname(folder)}${path.sep}.${path.sep}tdd`;
  fs.writeFileSync(path.join(piHome, "settings.json"), JSON.stringify({ skills: [spelling, "+keep"] }));
  engine.scan();
  const state = () => engine.installed({ harness: "pi" }).find((entry) => entry.relativePath === "tdd")?.states.find((item) => item.harness === "pi");
  assert.match(state()?.status ?? "", /^off/);
  const report = engine.toggleInstalledSkill({ packId: "installed:agents", relativePath: "tdd", harness: "pi", enabled: true });
  assert.deepEqual(report.commands, [], "a Pi settings test must not register plugins with installed agents");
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

test("an item that was already in a Grok list is journaled as nobody's change, so restore does not bring it back", (t) => {
  const { engine, file, read } = setup(t, `${CONFIG}\n[plugins]\nenabled = ["${slug}"]\n`);
  engine.on(profile);
  fs.writeFileSync(file, read().replace(`["${slug}"]`, "[]"));
  engine.restore();
  assert.deepEqual(listed(read(), "plugins", "enabled"), []);
});

// Order of events: a folder is published (staged, then moved in) before Grok's settings name it, and a folder taken away
// is set aside before the settings change and deleted only after they are written, so a failed settings write can put it
// back. Every rename of a staging name, every write of Grok's own config.toml and every deletion of an aside folder is
// recorded in the order it happens.
function events(t: TestContext, config: string): string[] {
  const seen: string[] = [];
  const tag = (place: fs.PathLike) => path.basename(String(place)).replace(/.packdeck-[0-9a-f]+/, ".packdeck-TAG");
  const renameSync = fs.renameSync;
  const writeFileSync = fs.writeFileSync;
  const rmSync = fs.rmSync;
  t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
    if (String(from).includes(".packdeck-") || String(to).includes(".packdeck-")) seen.push(`move ${tag(from)} -> ${tag(to)}`);
    return renameSync(from, to);
  });
  t.mock.method(fs, "writeFileSync", (file: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
    if (path.resolve(String(file)) === path.resolve(config)) seen.push("write Grok settings");
    return (writeFileSync as (...args: unknown[]) => void)(file, ...rest);
  });
  t.mock.method(fs, "rmSync", (place: fs.PathLike, ...rest: unknown[]) => {
    if (String(place).endsWith(".old")) seen.push(`delete ${tag(place)}`);
    return (rmSync as (...args: unknown[]) => void)(place, ...rest);
  });
  return seen;
}

test("a plugin is moved in before the settings name it", (t) => {
  const { engine, file } = setup(t);
  const seen = events(t, file);
  engine.on(profile);
  assert.deepEqual(seen, [`move .${slug}.packdeck-TAG -> ${slug}`, "write Grok settings"]);
});

test("a plugin is set aside before the settings change and deleted only after they are written", (t) => {
  const { engine, file } = setup(t);
  engine.on(profile);
  const seen = events(t, file);
  engine.off(profile);
  assert.deepEqual(seen, [`move ${slug} -> .${slug}.packdeck-TAG.old`, "write Grok settings", `delete .${slug}.packdeck-TAG.old`]);
});

test("replacing a published folder sets the old one aside and moves the new one in, with no settings write", (t) => {
  const { engine, pack, file } = setup(t);
  engine.on(profile);
  const seen = events(t, file);
  engine.addToProfile(profile, pack.id, "blast-radius");
  assert.deepEqual(seen, [`move ${slug} -> .${slug}.packdeck-TAG.old`, `move .${slug}.packdeck-TAG -> ${slug}`, `delete .${slug}.packdeck-TAG.old`]);
});

test("a failure after the old folder was set aside puts it back and leaves no staging folder", (t) => {
  const { engine, pack, plugin } = setup(t);
  engine.on(profile);
  const original = fs.renameSync;
  t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
    if (path.basename(String(from)).startsWith(`.${slug}.packdeck-`) && !String(from).endsWith(".old") && path.basename(String(to)) === slug) throw new Error("disk full");
    return original(from, to);
  });
  assert.throws(() => engine.addToProfile(profile, pack.id, "blast-radius"), /disk full/);
  assert.deepEqual(fs.readdirSync(path.join(plugin, "skills")), ["tdd"]);
  assert.deepEqual(fs.readdirSync(path.dirname(plugin)), [slug]);
});

test("restore leaves a plugin's setting in Grok's config when another folder has taken its place", (t) => {
  const { engine, plugin, read } = setup(t);
  engine.on(profile);
  fs.rmSync(plugin, { recursive: true, force: true });
  fs.mkdirSync(plugin);
  fs.writeFileSync(path.join(plugin, "mine.txt"), "mine");
  const lines = engine.restore();
  assert.ok(fs.existsSync(path.join(plugin, "mine.txt")));
  assert.deepEqual(listed(read(), "plugins", "enabled"), [slug]);
  assert.match(lines.join("\n"), /is not one Packdeck published/);
});

test("a failed rollback names the folder it could not put back in the error", (t) => {
  const { engine, pack } = setup(t);
  engine.on(profile);
  const original = fs.renameSync;
  t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
    const base = path.basename(String(from));
    if (base.startsWith(`.${slug}.packdeck-`) && path.basename(String(to)) === slug) throw new Error("disk full");
    return original(from, to);
  });
  assert.throws(() => engine.addToProfile(profile, pack.id, "blast-radius"), /disk full.*(could not put back|stays at)/s);
});

test("restore keeps the entries for a replaced folder on record and finishes once that folder is gone", (t) => {
  const { engine, plugin, read } = setup(t);
  engine.on(profile);
  fs.rmSync(plugin, { recursive: true, force: true });
  fs.mkdirSync(plugin);
  fs.writeFileSync(path.join(plugin, "mine.txt"), "mine");
  engine.restore();
  assert.deepEqual(listed(read(), "plugins", "enabled"), [slug]);
  fs.rmSync(plugin, { recursive: true, force: true });
  engine.restore();
  assert.deepEqual(listed(read(), "plugins", "enabled"), []);
});

test("a switch that changed nothing in a list leaves no entry, so restore keeps a list the person adds later", (t) => {
  const { engine, file, read } = setup(t);
  engine.on(profile);
  assert.deepEqual(listed(read(), "plugins", "disabled"), []);
  fs.writeFileSync(file, `${read()}disabled = []\n`);
  engine.restore();
  assert.match(read(), /disabled = \[\]/);
});

test("a batch switch with no harness named still refuses an installed skill that Grok cannot switch", (t) => {
  const { engine, agents, read } = setup(t, `${CONFIG}\n[skills]\ndisabled = ["tdd", "tdd-copy"]\n`);
  fs.cpSync(skillFixture, path.join(agents, "tdd-copy"), { recursive: true });
  engine.scan();
  const entry = engine.installed({ harness: "grok" }).find((item) => item.relativePath === "tdd-copy")!;
  const before = read();
  assert.throws(() => engine.skillSwitchMany([{ packId: entry.packId, relativePath: "tdd-copy", name: "tdd", enabled: true }]), /Disabled in ~\/\.grok\/config\.toml|read-only/);
  assert.equal(read(), before);
});

test("restore keeps a comment the person wrote in a table Packdeck created, and the table with it", (t) => {
  const { engine, file, read } = setup(t);
  engine.on(profile);
  fs.writeFileSync(file, read().replace("[plugins]", "[plugins]\n# my own note"));
  engine.restore();
  assert.match(read(), /\[plugins\]\s*\n# my own note/);
});

test("restore keeps an empty list that has a comment inside it", (t) => {
  const { engine, file, read } = setup(t);
  engine.on(profile);
  fs.writeFileSync(file, read().replace(`enabled = ["${slug}"]`, `enabled = [ # mine\n]`));
  engine.restore();
  assert.match(read(), /enabled = \[ # mine/);
});

test("a retried restore undoes only what is still Packdeck's after another plugin's entries were left", (t) => {
  const { engine, pack, file, read } = setup(t);
  engine.createProfile("Other");
  engine.addToProfile("Other", pack.id, "tdd");
  engine.on(profile);
  engine.on("Other");
  const folder = path.join(path.dirname(file), "plugins", slug);
  fs.rmSync(folder, { recursive: true, force: true });
  fs.mkdirSync(folder);
  fs.writeFileSync(path.join(folder, "mine.txt"), "mine");
  engine.restore();
  assert.deepEqual(listed(read(), "plugins", "enabled"), [slug]);
  fs.writeFileSync(file, read().replace(`["${slug}"]`, `["${slug}", "pd-other"]`));
  fs.rmSync(folder, { recursive: true, force: true });
  engine.restore();
  assert.deepEqual(listed(read(), "plugins", "enabled"), ["pd-other"]);
});

test("a plugin folder that cannot be read is not taken for an absent one: switching off changes neither folder nor settings", (t) => {
  const { engine, plugin, read } = setup(t);
  engine.on(profile);
  const before = read();
  const lstat = fs.lstatSync;
  t.mock.method(fs, "lstatSync", (place: fs.PathLike, ...rest: unknown[]) => {
    if (path.resolve(String(place)) === path.resolve(plugin)) throw Object.assign(new Error("EACCES"), { code: "EACCES" });
    return (lstat as (...args: unknown[]) => unknown)(place, ...rest);
  });
  assert.doesNotThrow(() => engine.off(profile));
  t.mock.restoreAll();
  assert.equal(read(), before);
  assert.ok(fs.existsSync(path.join(plugin, ".claude-plugin", "plugin.json")));
});

test("a staged copy that changed before a failed move is left and named in the error", (t) => {
  const { engine, pack, plugin } = setup(t);
  engine.on(profile);
  const original = fs.renameSync;
  t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
    if (path.basename(String(from)).startsWith(`.${slug}.packdeck-`) && !String(from).endsWith(".old") && path.basename(String(to)) === slug) {
      fs.writeFileSync(path.join(String(from), "added-later.txt"), "x");
      throw new Error("disk full");
    }
    return original(from, to);
  });
  assert.throws(() => engine.addToProfile(profile, pack.id, "blast-radius"), /disk full.*Packdeck left .*packdeck-/s);
  const left = fs.readdirSync(path.dirname(plugin)).filter((name) => name.startsWith(`.${slug}.packdeck-`));
  assert.equal(left.length, 1);
});

test("a retried restore leaves the config exactly as it was before Packdeck once the replaced folder is gone", (t) => {
  const { engine, pack, file, read } = setup(t);
  engine.createProfile("Other");
  engine.addToProfile("Other", pack.id, "tdd");
  engine.on(profile);
  engine.on("Other");
  const folder = path.join(path.dirname(file), "plugins", slug);
  fs.rmSync(folder, { recursive: true, force: true });
  fs.mkdirSync(folder);
  fs.writeFileSync(path.join(folder, "mine.txt"), "mine");
  engine.restore();
  assert.deepEqual(listed(read(), "plugins", "enabled"), [slug]);
  fs.rmSync(folder, { recursive: true, force: true });
  engine.restore();
  assert.equal(read(), CONFIG);
});

test("restore keeps a comment the person put on the header line of a table Packdeck created", (t) => {
  const { engine, file, read } = setup(t);
  engine.on(profile);
  fs.writeFileSync(file, read().replace("[plugins]", "[plugins] # mine"));
  engine.restore();
  assert.match(read(), /\[plugins\] # mine/);
});

test("a file where Grok's plugins folder should be is not a route: nothing is published and no setting changes", (t) => {
  const { engine, homes, file, read } = setup(t);
  fs.writeFileSync(path.join(homes.grok, "plugins"), "not a folder");
  engine.on(profile);
  assert.equal(read(), CONFIG);
  assert.equal(fs.readFileSync(path.join(homes.grok, "plugins"), "utf8"), "not a folder");
});

test("a copy that stopped part way is left and named, not deleted", (t) => {
  const engineHomes = setup(t);
  const { engine } = engineHomes;
  const copy = fs.copyFileSync;
  t.mock.method(fs, "copyFileSync", (from: fs.PathLike, to: fs.PathLike, ...rest: unknown[]) => {
    if (String(to).includes(".packdeck-")) throw new Error("disk full");
    return (copy as (...args: unknown[]) => void)(from, to, ...rest);
  });
  const { homes } = engineHomes;
  assert.throws(() => engine.on(profile), /disk full.*Packdeck left .*\.packdeck-/s);
  assert.ok(fs.readdirSync(path.join(homes.grok, "plugins")).some((name) => name.startsWith(`.${slug}.packdeck-`)), "the partial stage is still on disk");
});

// Source: the review of what a stopped set removes, and VISION.md: "A file or folder that someone edited by hand is left as it
// is and named, never overwritten or removed".
for (const way of ["a switch", "a staged set"]) {
  test(`a note put by hand into the copy ${way} is making is left and named, and nothing is switched on`, async (t) => {
    const { engine, homes, read } = setup(t);
    const { id } = await engine.stagedSets.stage({ name: "set.json", text: JSON.stringify({ operations: [{ op: "switch", id: `profile:${profile}`, enabled: true }] }) });
    const { digest } = engine.stagedSets.check({ id });
    let note = "";
    const copy = fs.copyFileSync;
    t.mock.method(fs, "copyFileSync", (from: fs.PathLike, to: fs.PathLike, mode?: number) => {
      copy(from, to, mode);
      if (note || !String(to).includes(`.${slug}.packdeck-`)) return;
      note = path.join(path.dirname(String(to)), "notes.md");
      fs.writeFileSync(note, "Written by hand.\n");
    });
    let said = "";
    try { said = way === "a switch" ? engine.on(profile).effects.join() : engine.stagedSets.decide({ id, decision: "apply", digest, person: true }).warning ?? ""; }
    catch (error) { said = String(error); }
    assert.equal(fs.readFileSync(note, "utf8"), "Written by hand.\n");
    const stage = path.join(homes.grok, "plugins", path.relative(path.join(homes.grok, "plugins"), note).split(path.sep)[0]);
    assert.ok(said.includes(`Packdeck left ${stage}`), said);
    assert.equal(read(), CONFIG);
    if (way === "a staged set") assert.equal(engine.stagedSets.list()[0].decision, "unconfirmed", "the set is not offered again while the copy is there");
  });
}

test("restore stops when the folder is replaced after its entries were read, and changes no setting", (t) => {
  const { root, homes, plugin, file, read } = setup(t);
  let swap = false;
  const engine = openEngine({
    home: homes.packdeck,
    homes,
    allowRoots: [root],
    registerWithCli: false,
    beforeWrite: (written) => {
      if (swap && path.resolve(written) === path.resolve(file)) {
        fs.rmSync(plugin, { recursive: true, force: true });
        fs.mkdirSync(plugin);
        fs.writeFileSync(path.join(plugin, "mine.txt"), "mine");
      }
    },
  });
  engine.on(profile);
  const before = read();
  swap = true;
  assert.throws(() => engine.restore(), new RegExp(`changed while ${agentName("grok")}'s settings were being restored`));
  assert.equal(read(), before);
  assert.ok(fs.existsSync(path.join(plugin, "mine.txt")));
});

test("a route that runs through a file is unverified, not absent: switching off changes neither settings nor ownership", (t) => {
  const { engine, homes, plugin, read } = setup(t);
  engine.on(profile);
  const before = read();
  const plugins = path.join(homes.grok, "plugins");
  fs.renameSync(plugins, `${plugins}-moved`);
  fs.writeFileSync(plugins, "a file where the folder was");
  engine.off(profile);
  assert.equal(read(), before);
  fs.rmSync(plugins);
  fs.renameSync(`${plugins}-moved`, plugins);
  assert.ok(fs.existsSync(path.join(plugin, ".claude-plugin", "plugin.json")));
  engine.off(profile);
  assert.deepEqual(listed(read(), "plugins", "enabled"), []);
});

// Intent: Restore puts a person's untouched config back byte for byte, also when an earlier pass refused every item of
// the list because another folder had taken the plugin's place.
test("a list whose only item was refused keeps its snapshot, so the retry restores the original bytes", (t) => {
  const original = `${CONFIG}\n[plugins]\nenabled = [\n  'mine'\n]\n`;
  const { engine, plugin, read } = setup(t, original);
  engine.on(profile);
  fs.rmSync(plugin, { recursive: true, force: true });
  fs.mkdirSync(plugin);
  fs.writeFileSync(path.join(plugin, "mine.txt"), "mine");
  engine.restore();
  assert.deepEqual(listed(read(), "plugins", "enabled"), ["mine", slug]);
  fs.rmSync(plugin, { recursive: true, force: true });
  engine.restore();
  assert.equal(read(), original);
});

// Intent: a recorded copy behind a route Packdeck cannot check is neither deleted nor forgotten, and a stage left by a
// failed copy stays where it can be found.
test("a recorded copy behind a blocked route keeps its settings and its record", (t) => {
  const { engine, homes, plugin, read } = setup(t);
  engine.on(profile);
  const before = read();
  const plugins = path.join(homes.grok, "plugins");
  fs.renameSync(plugins, `${plugins}-moved`);
  fs.writeFileSync(plugins, "a file where the folder was");
  engine.restore();
  assert.equal(read(), before);
  fs.rmSync(plugins);
  fs.renameSync(`${plugins}-moved`, plugins);
  assert.ok(fs.existsSync(plugin));
  engine.restore();
  assert.deepEqual(listed(read(), "plugins", "enabled"), []);
});

// Intent: a plugins folder that is a link to nowhere is an unchecked route, not proof the copy is gone.
test("a plugins folder that is a dangling link keeps the copy's settings and record on restore", (t) => {
  const { engine, homes, plugin, read } = setup(t);
  engine.on(profile);
  const before = read();
  const plugins = path.join(homes.grok, "plugins");
  fs.renameSync(plugins, `${plugins}-moved`);
  try {
    fs.symlinkSync(path.join(homes.grok, "nowhere"), plugins, "junction");
  } catch {
    t.skip("links cannot be made here");
    fs.renameSync(`${plugins}-moved`, plugins);
    return;
  }
  engine.restore();
  assert.equal(read(), before);
  fs.rmSync(plugins, { recursive: true, force: true });
  fs.renameSync(`${plugins}-moved`, plugins);
  assert.ok(fs.existsSync(plugin));
  engine.restore();
  assert.deepEqual(listed(read(), "plugins", "enabled"), []);
});

// Intent: Restore puts an untouched list back byte for byte, whether or not a different list still waits on a foreign folder.
test("a list with no refused item is restored whole even while another list waits on a replaced folder", (t) => {
  const original = `${CONFIG}\n[plugins]\ndisabled = [\n  'x', # mine\n  "pd-other"\n]\n`;
  const { engine, pack, file, read } = setup(t, original);
  engine.createProfile("Other");
  engine.addToProfile("Other", pack.id, "tdd");
  engine.on(profile);
  engine.on("Other");
  const folder = path.join(path.dirname(file), "plugins", slug);
  fs.rmSync(folder, { recursive: true, force: true });
  fs.mkdirSync(folder);
  fs.writeFileSync(path.join(folder, "mine.txt"), "mine");
  engine.restore();
  assert.match(read(), /^  "pd-other"$/m);
  fs.rmSync(folder, { recursive: true, force: true });
  engine.restore();
  assert.equal(read(), original);
});

// Intent: a snapshot dropped by a partial Restore is never taken again from a list that still holds what Packdeck left.
test("a switch after a partial restore does not make the left-over item part of the original list", (t) => {
  const { engine, pack, file, read } = setup(t);
  engine.createProfile("Other");
  engine.addToProfile("Other", pack.id, "tdd");
  engine.on(profile);
  engine.on("Other");
  const folder = path.join(path.dirname(file), "plugins", slug);
  fs.rmSync(folder, { recursive: true, force: true });
  fs.mkdirSync(folder);
  fs.writeFileSync(path.join(folder, "mine.txt"), "mine");
  engine.restore();
  engine.on("Other");
  fs.rmSync(folder, { recursive: true, force: true });
  engine.restore();
  assert.equal(read(), CONFIG);
});

// Intent: whatever settings writes fail and in whatever order switches and Restore are retried, a refused write changes
// nothing of Grok's, settings never name a published plugin without its folder, and once writes succeed again Restore
// gives back the original bytes and removes every folder Packdeck made.
// Bounded check: every order of three steps out of switching either profile on, switching one off and Restore, each with
// the settings write succeeding or refused, then one Restore that succeeds.
const STEPS = ["on", "on other", "off", "restore"].flatMap((action) => [false, true].map((refused) => ({ action, refused })));
const ORIGINAL = `${CONFIG}\n[plugins]\ndisabled = [\n  'x', # mine\n  "pd-other"\n]\n`;
type Step = (typeof STEPS)[number];

function runOrder(t: TestContext, order: Step[], trace?: string[]): number {
  let refusedRestores = 0;
  const root = plainFolder("packdeck-grok-orders-");
  try {
    const homes = defaultHomes(root);
    const file = path.join(homes.grok, "config.toml");
    const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false });
    const pack = engine.add(packFixture);
    for (const name of [profile, "Other"]) {
      engine.createProfile(name);
      engine.addToProfile(name, pack.id, "tdd");
    }
    fs.mkdirSync(homes.grok, { recursive: true });
    fs.writeFileSync(file, ORIGINAL);
    const plugins = path.join(homes.grok, "plugins");
    const journal = path.join(homes.packdeck, "state.json");
    const state = () => (fs.existsSync(journal) ? JSON.parse(fs.readFileSync(journal, "utf8")) : {});
    const folders = () => (fs.existsSync(plugins) ? fs.readdirSync(plugins).sort() : []);
    // The settings journal Restore replays: state.files' entry for Grok's own config.toml.
    const book = () => Object.entries<{ entries: unknown[] }>(state().files ?? {}).find(([at]) => path.basename(path.dirname(at)) === ".grok" && path.basename(at) === "config.toml")?.[1];
    const grok = () => ({ settings: fs.readFileSync(file, "utf8"), folders: folders(), record: state().grokPlugins ?? {}, journal: book()?.entries ?? [] });
    // Refuses a write that is really attempted, once: a switch that leaves the settings as they are meets no refusal.
    let refuse = false;
    const writeFileSync = fs.writeFileSync;
    const writer = t.mock.method(fs, "writeFileSync", (target: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
      if (refuse && path.resolve(String(target)) === path.resolve(file)) {
        refuse = false;
        throw new Error("settings write refused");
      }
      return (writeFileSync as (...args: unknown[]) => void)(target, ...rest);
    });
    const seen = trace ? events(t, file) : [];
    for (const [at, step] of order.entries()) {
      const before = grok();
      const label = `step ${at + 1}: ${step.action}${step.refused ? " with the settings write refused" : ""}`;
      refuse = step.refused;
      let failed = false;
      try {
        if (step.action === "off") engine.off(profile);
        else if (step.action === "restore") engine.restore();
        else engine.on(step.action === "on" ? profile : "Other");
      } catch (error) {
        assert.match(String(error), /settings write refused/, label);
        failed = true;
      }
      assert.equal(failed, step.refused && !refuse, `${label}: a refused write did not fail the step`);
      if (failed && step.action === "restore") refusedRestores += 1;
      refuse = false;
      trace?.push(`${label}${failed ? " (failed)" : ""}`, ...seen.splice(0));
      const after = grok();
      if (failed) assert.deepEqual(after, before, `${label}: a refused write changed something of Grok's`);
      assert.deepEqual(after.folders.filter((name) => name.includes(".packdeck-")), [], `${label}: a staging folder was left`);
      for (const name of listed(after.settings, "plugins", "enabled")) assert.ok(after.folders.includes(name), `${label}: settings name ${name} without its folder`);
    }
    engine.restore();
    assert.deepEqual(grok(), { settings: ORIGINAL, folders: [], record: {}, journal: [] }, "after the last Restore");
    writer.mock.restore();
    return refusedRestores;
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

test("every order of three switches and restores, with refused settings writes, keeps Grok's settings and folders consistent", (t) => {
  // All 512 orders take about half an hour on Windows, so the suite runs those that start from a profile switched on and
  // then refuse a write; PACKDECK_ALL_ORDERS=1 runs the whole bound.
  const all = process.env.PACKDECK_ALL_ORDERS === "1";
  const firsts = all ? STEPS : STEPS.filter((step) => step.action === "on" && !step.refused);
  const seconds = all ? STEPS : STEPS.filter((step) => step.refused);
  let ran = 0;
  let refusedRestores = 0;
  for (const first of firsts) {
    for (const second of seconds) {
      for (const third of STEPS) {
        const order = [first, second, third];
        try {
          refusedRestores += runOrder(t, order);
        } catch (error) {
          const trace: string[] = [];
          assert.throws(() => runOrder(t, order, trace));
          assert.fail(`${String(error)}\nreplayed against the real writes:\n${trace.join("\n")}`);
        }
        ran += 1;
      }
    }
  }
  assert.equal(ran, all ? STEPS.length ** 3 : 32);
  assert.ok(refusedRestores > 0, "no order reached a Restore whose settings write was refused");
});
