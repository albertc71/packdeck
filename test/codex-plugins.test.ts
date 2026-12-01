import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { openEngine } from "../src/engine.ts";
import { defaultHomes } from "../src/paths.ts";

const fixtures = fileURLToPath(new URL("fixtures/", import.meta.url));

function withEngine(t: TestContext) {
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
      run(command, args) {
        if (command === "codex") commands.push(args);
        return { code: 0, stdout: "", stderr: "" };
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
