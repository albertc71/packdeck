import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { openEngine } from "../src/engine.ts";
import { defaultHomes } from "../src/paths.ts";
import { CommandStillRunning } from "../src/store.ts";
import type { CommandResult } from "../src/types.ts";

const fixtures = fileURLToPath(new URL("fixtures/", import.meta.url));

function withEngine(t: TestContext, codex?: (args: string[], held?: string) => CommandResult) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-codex-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const homes = defaultHomes(root);
  fs.mkdirSync(homes.codex, { recursive: true });
  const config = path.join(homes.codex, "config.toml");
  const baseline = fs.readFileSync(path.join(fixtures, "settings", "codex-config.toml"), "utf8");
  fs.writeFileSync(config, baseline);
  const commands: string[][] = [];
  const engine = openEngine({
    home: homes.packdeck,
    homes,
    allowRoots: [root],
    registerWithCli: true,
    runner: {
      run(command, args, held) {
        if (command === "codex") commands.push(args);
        return (command === "codex" && codex?.(args, held)) || { code: 0, stdout: "", stderr: "" };
      },
    },
  });
  return { homes, config, baseline, commands, engine };
}

test("Codex profile switching installs active profiles and restores only Packdeck installs", (t) => {
  const { homes, config, baseline, commands, engine } = withEngine(t);
  const pack = engine.add(path.join(fixtures, "matt"));
  engine.createProfile("Daily mix");
  engine.addToProfile("Daily mix", pack.id, "tdd");
  engine.createProfile("Matt Pocock");
  engine.addToProfile("Matt Pocock", pack.id);
  engine.on("Daily mix");
  assert.deepEqual(commands.splice(0), [["plugin", "add", "pd-daily-mix@packdeck"]]);
  const marketplace = path.join(homes.packdeck, "generated", "marketplace");
  const { plugins } = JSON.parse(fs.readFileSync(path.join(marketplace, ".agents", "plugins", "marketplace.json"), "utf8"));
  const skill = path.join(marketplace, plugins.find((plugin: { name: string }) => plugin.name === "pd-daily-mix").source.path, "skills", "tdd");
  assert.ok(fs.lstatSync(skill).isDirectory());
  assert.deepEqual(fs.readFileSync(path.join(skill, "SKILL.md")), fs.readFileSync(path.join(fixtures, "matt", "skills", "tdd", "SKILL.md")));

  engine.off("Daily mix");
  assert.deepEqual(commands, []);
  const newline = baseline.includes("\r\n") ? "\r\n" : "\n";
  assert.ok(fs.readFileSync(config, "utf8").includes(`[plugins."pd-daily-mix@packdeck"]${newline}enabled = false${newline}`));
  const version = path.join(homes.codex, "plugins", "cache", "packdeck", "pd-daily-mix", "0.0.0");
  fs.mkdirSync(version, { recursive: true });
  fs.copyFileSync(path.join(fixtures, "matt", "plugin.json"), path.join(version, "plugin.json"));
  engine.restore();
  assert.deepEqual(commands.splice(0), [["plugin", "remove", "pd-daily-mix@packdeck"]]);
  assert.equal(fs.readFileSync(config, "utf8"), baseline);

  fs.rmSync(version, { recursive: true });
  engine.on("Daily mix");
  assert.deepEqual(commands, [["plugin", "add", "pd-daily-mix@packdeck"]]);
});

// A codex command that may still be running can write config.toml at any moment, so a failed restore must not
// read or roll back that file; other agents' settings files are still rolled back.
test("a Codex removal that may still be running keeps restore's rollback away from Codex settings", (t) => {
  let removals = 0;
  let removed = "";
  const context = withEngine(t, (args) => {
    if (args[1] !== "remove") return undefined;
    removals += 1;
    if (removals === 2) throw new CommandStillRunning("codex", context.homes.codex);
    // Codex's uninstall drops the plugin's whole table.
    removed = fs.readFileSync(context.config, "utf8").replace(/\[plugins\."pd-daily-mix@packdeck"\]\r?\nenabled = (true|false)\r?\n/, "");
    fs.writeFileSync(context.config, removed);
    return undefined;
  });
  const { homes, config, engine } = context;
  const pack = engine.add(path.join(fixtures, "matt"));
  for (const name of ["Daily mix", "Matt Pocock"]) {
    engine.createProfile(name);
    engine.addToProfile(name, pack.id, name === "Daily mix" ? "tdd" : undefined);
    engine.on(name);
  }
  for (const slug of ["pd-daily-mix", "pd-matt-pocock"]) {
    const version = path.join(homes.codex, "plugins", "cache", "packdeck", slug, "0.0.0");
    fs.mkdirSync(version, { recursive: true });
    fs.copyFileSync(path.join(fixtures, "matt", "plugin.json"), path.join(version, "plugin.json"));
  }
  const claude = path.join(homes.claude, "settings.json");
  const claudeBefore = fs.readFileSync(claude, "utf8");

  assert.throws(() => engine.restore(), (error) => error instanceof CommandStillRunning && error.message.includes(`did not roll back ${config}`));
  assert.equal(removals, 2);
  assert.notEqual(removed, "", "the first removal changed config.toml");
  assert.equal(fs.readFileSync(config, "utf8"), removed, "config.toml stays as the first removal left it");
  assert.equal(fs.readFileSync(claude, "utf8"), claudeBefore, "Claude Code's settings were rolled back");
});

// Codex copies the plugin Packdeck offers into its cache whole, as Codex 0.173 does, before the install ends.
function codexCopiesPlugin({ homes }: ReturnType<typeof withEngine>): string {
  const offered = path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-daily-mix");
  const version = path.join(homes.codex, "plugins", "cache", "packdeck", "pd-daily-mix", "0.0.0");
  fs.cpSync(offered, version, { recursive: true });
  return version;
}

// An install that Packdeck could not confirm stopped, or that was running when Packdeck itself was stopped, as
// Ctrl+C does, may already have put the plugin in Codex's cache. It is still Packdeck's own, so the very next
// restore removes it. A stopped Packdeck keeps only what it saved before the install started; the runner's error
// below stands in for that stop. Once the install has stopped, the command runner removes the file it held, as
// the watcher on macOS and Linux and the job launcher on Windows do.
for (const [way, stop] of [
  ["may still be running", (home: string) => new CommandStillRunning("codex", home)],
  ["was running when Packdeck stopped", () => new Error("Packdeck stopped")],
] as const) test(`a Codex install that ${way} stays Packdeck's to restore`, (t) => {
  const context = withEngine(t, (args, held) => {
    if (args[1] !== "add") return undefined;
    codexCopiesPlugin(context);
    fs.rmSync(held!);
    throw stop(context.homes.codex);
  });
  const { commands, engine } = context;
  const pack = engine.add(path.join(fixtures, "matt"));
  engine.createProfile("Daily mix");
  engine.addToProfile("Daily mix", pack.id, "tdd");
  assert.throws(() => engine.on("Daily mix"), { message: stop(context.homes.codex).message });

  commands.length = 0;
  engine.restore();
  assert.deepEqual(commands, [["plugin", "remove", "pd-daily-mix@packdeck"]]);
});

// Packdeck stopped before its install started, so nothing removed the mark the install would have held. A plugin
// installed by hand from Packdeck's marketplace before Packdeck runs again copies that mark, but is not Packdeck's:
// the very next restore leaves it alone, and switching the profile on refuses it as someone else's.
test("a Codex install stopped before it started does not make a later install by hand Packdeck's", (t) => {
  const context = withEngine(t, (args) => {
    if (args[1] === "add") throw new Error("Packdeck stopped");
    return undefined;
  });
  const { commands, engine } = context;
  const pack = engine.add(path.join(fixtures, "matt"));
  engine.createProfile("Daily mix");
  engine.addToProfile("Daily mix", pack.id, "tdd");
  assert.throws(() => engine.on("Daily mix"), { message: "Packdeck stopped" });
  const version = codexCopiesPlugin(context);
  assert.ok(fs.existsSync(path.join(version, "packdeck-install")), "the install by hand copied the mark");
  commands.length = 0;
  engine.restore();
  assert.deepEqual(commands, [], "restore leaves the install by hand alone");
  assert.ok(fs.existsSync(path.join(version, "plugin.json")));
  assert.throws(() => engine.on("Daily mix"), /already installed outside this Packdeck library/);
});

// A Codex install that failed and put nothing in Codex's cache is not Packdeck's, so a same-named plugin installed
// later from elsewhere is left alone.
test("a Codex install that failed without installing is not left for restore", (t) => {
  const context = withEngine(t, (args) => (args[1] === "add" ? { code: 1, stdout: "", stderr: "no such plugin" } : undefined));
  const { commands, engine } = context;
  const pack = engine.add(path.join(fixtures, "matt"));
  engine.createProfile("Daily mix");
  engine.addToProfile("Daily mix", pack.id, "tdd");
  engine.on("Daily mix");
  const version = path.join(context.homes.codex, "plugins", "cache", "packdeck", "pd-daily-mix", "0.0.0");
  fs.mkdirSync(version, { recursive: true });
  fs.copyFileSync(path.join(fixtures, "matt", "plugin.json"), path.join(version, "plugin.json"));
  commands.length = 0;
  engine.restore();
  assert.deepEqual(commands, [], "restore leaves an install it did not make to its owner");
});

test("Codex restore skips uninstall when the recorded plugin version was removed elsewhere", (t) => {
  const { homes, config, baseline, commands, engine } = withEngine(t);
  const pack = engine.add(path.join(fixtures, "matt"));
  engine.createProfile("Daily mix");
  engine.addToProfile("Daily mix", pack.id, "tdd");
  engine.on("Daily mix");
  assert.deepEqual(commands.splice(0), [["plugin", "add", "pd-daily-mix@packdeck"]]);

  const cache = path.join(homes.codex, "plugins", "cache", "packdeck", "pd-daily-mix");
  fs.mkdirSync(cache, { recursive: true });
  engine.restore();
  assert.deepEqual(commands, []);
  assert.equal(fs.readFileSync(config, "utf8"), baseline);
});

function installDailyMix({ homes, engine, commands }: ReturnType<typeof withEngine>): void {
  const pack = engine.add(path.join(fixtures, "matt"));
  engine.createProfile("Daily mix");
  engine.addToProfile("Daily mix", pack.id, "tdd");
  engine.on("Daily mix");
  commands.length = 0;
  const version = path.join(homes.codex, "plugins", "cache", "packdeck", "pd-daily-mix", "0.0.0");
  fs.mkdirSync(version, { recursive: true });
  fs.copyFileSync(path.join(fixtures, "matt", "plugin.json"), path.join(version, "plugin.json"));
}

for (const [kind, settings] of [
  ["table", '  [ plugins . "pd-daily-mix@packdeck" . mcp_servers . review ] # My settings\ncommand = "node"\n'],
  ["array of tables", '  [[ plugins . "pd-daily-mix@packdeck" . hooks ]] # My settings\nevent = "PostToolUse"\n'],
]) {
  test(`Codex restore protects an installed plugin's settings under a spaced ${kind} header`, (t) => {
    const context = withEngine(t);
    const { config, commands, engine } = context;
    installDailyMix(context);
    const current = fs.readFileSync(config, "utf8") + `\n${settings}`;
    fs.writeFileSync(config, current);

    assert.throws(() => engine.restore(), /restore would remove other Codex settings/);
    assert.deepEqual(commands, []);
    assert.equal(fs.readFileSync(config, "utf8"), current);
  });
}

test("Codex restore does not treat a plugin sub-table example in instructions as settings", (t) => {
  const context = withEngine(t);
  const { config, baseline, commands, engine } = context;
  const instructions = 'developer_instructions = """\nShow an example with:\n[plugins."pd-daily-mix@packdeck".mcp_servers]\n"""\n\n';
  fs.writeFileSync(config, instructions + baseline);
  installDailyMix(context);

  engine.restore();
  assert.deepEqual(commands, [["plugin", "remove", "pd-daily-mix@packdeck"]]);
  assert.equal(fs.readFileSync(config, "utf8"), instructions + baseline);
});

test("Codex profile switching refuses a same-name install not owned by this Packdeck library", (t) => {
  const { homes, config, baseline, commands, engine } = withEngine(t);
  const cache = path.join(homes.codex, "plugins", "cache", "packdeck", "pd-daily-mix", "0.0.0");
  fs.mkdirSync(cache, { recursive: true });
  fs.copyFileSync(path.join(fixtures, "matt", "plugin.json"), path.join(cache, "plugin.json"));
  engine.createProfile("Daily mix");
  assert.throws(() => engine.on("Daily mix"), /already installed outside this Packdeck library/);
  assert.deepEqual(commands, []);
  assert.equal(fs.readFileSync(config, "utf8"), baseline);
  assert.ok(fs.existsSync(path.join(cache, "plugin.json")));
});
