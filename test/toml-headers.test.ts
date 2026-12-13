import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { openEngine } from "../src/engine.ts";
import { defaultHomes } from "../src/paths.ts";
import { upsertTable } from "../src/toml-edit.ts";

const fixtures = fileURLToPath(new URL("fixtures/", import.meta.url));

function setup(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-toml-headers-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const homes = defaultHomes(root);
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false });
  const pack = engine.add(path.join(fixtures, "pstack"));
  return { engine, homes, pack };
}

function settingsFixture(name: string, newline: string): string {
  return fs.readFileSync(path.join(fixtures, "settings", name), "utf8").replace(/\r?\n/g, newline);
}

function writeConfig(home: string, text: string): string {
  fs.mkdirSync(home, { recursive: true });
  const file = path.join(home, "config.toml");
  fs.writeFileSync(file, text);
  return file;
}

for (const [variant, header] of [
  ["a comment", '[plugins."pstack@pstack-claude"] # Installed from the author’s marketplace'],
  ["extra spaces", '  [ plugins .\t"pstack@pstack-claude" ]  '],
]) {
  test(`Codex switches and restores the installed plugin under a header with ${variant}`, (t) => {
    const { engine, homes, pack } = setup(t);
    const before = settingsFixture("codex-config.toml", "\r\n").replace('[plugins."pstack@pstack-claude"]', header);
    const file = writeConfig(homes.codex, before);
    engine.createProfile("Pstack");
    engine.addToProfile("Pstack", pack.id);

    engine.off("Pstack");
    const switched = fs.readFileSync(file, "utf8");
    const expected = before.replace(`${header}\r\nenabled = true`, `${header}\r\nenabled = false`);
    assert.equal(switched.slice(0, expected.length), expected);
    assert.equal(switched.split("pstack@pstack-claude").length - 1, 1);

    engine.restore();
    assert.equal(fs.readFileSync(file, "utf8"), before);
  });
}

test("A commented header example in Codex instructions is not a table", () => {
  const header = '[plugins."pstack@pstack-claude"]';
  const before = settingsFixture("codex-config.toml", "\n");
  for (const quote of ['"""', "'''"]) {
    const instructions = `developer_instructions = ${quote}\nFor the settings documentation, show:\n${header} # Installed plugin\n${quote}\n\n`;
    const expected = instructions + before.replace(`${header}\nenabled = true`, `${header}\nenabled = false`);
    assert.equal(upsertTable(instructions + before, header, { enabled: "false" }), expected);
  }
});

test("Codex switches the selected skill under a spaced, commented array header", (t) => {
  const { engine, homes, pack } = setup(t);
  const skill = pack.skills.find(({ name }) => name === "tdd");
  const neighbour = pack.skills.find(({ name }) => name === "blast-radius");
  assert.ok(skill && neighbour);
  const skillPath = JSON.stringify(path.join(skill.directory, "SKILL.md"));
  const neighbourPath = JSON.stringify(path.join(neighbour.directory, "SKILL.md"));
  const target = `[[ skills . config ]]\t# My test-driven development skill\r\npath = ${skillPath}\r\nenabled = `;
  const before = settingsFixture("codex-config.toml", "\r\n") +
    `\r\n[[skills.config]]\r\npath = ${neighbourPath}\r\nenabled = true\r\n\r\n${target}true\r\n`;
  const file = writeConfig(homes.codex, before);

  engine.skillSwitch("tdd", false, pack.id);
  const switched = fs.readFileSync(file, "utf8");
  const expected = before.replace(`${target}true`, `${target}false`);
  assert.equal(switched.slice(0, expected.length), expected);
  assert.equal(switched.match(/^[ \t]*\[\[/gm)?.length, 2);

  engine.restore();
  assert.equal(fs.readFileSync(file, "utf8"), before);
});

test("Codex changes the existing quoted path key's setting rather than adding a second entry", (t) => {
  const { engine, homes, pack } = setup(t);
  const skill = pack.skills.find(({ name }) => name === "tdd")!;
  const target = JSON.stringify(path.join(skill.directory, "SKILL.md"));
  const instruction = 'developer_instructions = """\n[skills]\nconfig = []\n"""\n';
  const before = `${instruction}\n[[skills.config]]\n"path" = ${target}\n'enabled' = true # Keep neighboring settings\n`;
  const file = writeConfig(homes.codex, before);
  engine.skillSwitch("tdd", false, pack.id);
  const saved = fs.readFileSync(file, "utf8");
  assert.ok(saved.startsWith(before.replace("= true #", "= false #")));
  assert.equal(saved.match(/^\[\[skills\.config\]\]/gm)?.length, 1);
  engine.restore();
  assert.equal(fs.readFileSync(file, "utf8"), before);
});

test("Grok switches a skill off inside decorated tables, leaving their headers and comments as written", (t) => {
  const { engine, homes, pack } = setup(t);
  const fixture = settingsFixture("grok-config.toml", "\n");
  const plugins = "\uFEFF[plugins ] # Local plugins";
  const skills = "  [ skills ]\t# Per-skill overrides";
  const before = `${plugins}\n\n${skills}\n\n${fixture}`;
  const file = writeConfig(homes.grok, before);

  engine.skillSwitch("tdd", false, pack.id);
  assert.equal(fs.readFileSync(file, "utf8"), `${plugins}\n\n${skills}\ndisabled = ["tdd"]\n\n${fixture}`);

  engine.restore();
  assert.equal(fs.readFileSync(file, "utf8"), before);
});
