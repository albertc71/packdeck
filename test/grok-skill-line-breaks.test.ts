import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { openEngine } from "../src/engine.ts";
import { defaultHomes } from "../src/paths.ts";

const settings = (extra: string) => `[skills]\r\ndisabled = ['blast-radius'${extra}] # keep\r\n`;

function setup(t: TestContext, yaml: string, original = settings("")) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-grok-lines-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const homes = defaultHomes(root);
  const source = path.join(root, "pstack");
  fs.cpSync(new URL("fixtures/pstack", import.meta.url), source, { recursive: true });
  const skill = path.join(source, "skills", "tdd", "SKILL.md");
  fs.writeFileSync(skill, fs.readFileSync(skill, "utf8").replace("name: tdd", `name: ${yaml}`));
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false });
  const pack = engine.add(source);
  fs.mkdirSync(homes.grok, { recursive: true });
  const file = path.join(homes.grok, "config.toml");
  fs.writeFileSync(file, original);
  return { engine, pack, file };
}

// Regression: copying the neighbours' single quotes put a raw line break in Grok's settings. Check each spelling
// through both switches and through Restore, including a later personal edit that rules out restoring the snapshot.
const names = [
  { yaml: "|\n  tdd\n  notes", name: "tdd\nnotes", toml: '"tdd\\nnotes"' },
  { yaml: '"tdd\\rnotes"', name: "tdd\rnotes", toml: '"tdd\\rnotes"' },
  { yaml: '"tdd\\r\\nnotes"', name: "tdd\r\nnotes", toml: '"tdd\\r\\nnotes"' },
  { yaml: '"tdd\\n\\x7fnotes"', name: "tdd\n\u007fnotes", toml: '"tdd\\n\\u007fnotes"' },
  { yaml: '"tdd\\n\\uD835\\uDCDDotes"', name: "tdd\n\u{1D4DD}otes", toml: '"tdd\\n\u{1D4DD}otes"' },
];

for (const { yaml, name, toml } of names) {
  for (const action of ["Enable", "Restore", "Restore after an edit"]) {
    test(`${action} removes only ${toml} beside single-quoted Grok skills`, (t) => {
      const { engine, pack, file } = setup(t, yaml);
      engine.skillSwitch(name, false, pack.id);
      assert.equal(fs.readFileSync(file, "utf8"), settings(`, ${toml}`));
      assert.deepEqual(engine.grokSkillsOff(), [{ name: "blast-radius", packdeck: false }, { name, packdeck: true }]);

      const edit = action === "Restore after an edit" ? ", 'review'" : "";
      if (edit) fs.writeFileSync(file, settings(`, ${toml}${edit}`));
      if (action === "Enable") engine.skillSwitch(name, true, pack.id);
      else engine.restore();
      assert.equal(fs.readFileSync(file, "utf8"), settings(edit));
    });
  }
}

// An unpaired surrogate blocks Restore as a basic escape. In a literal the UTF-8 writer silently replaces it.
for (const yaml of ['"tdd\\n\\uD800notes"', '"tdd\\uDC00notes"']) {
  test(`disabling a pack with ${yaml} leaves an earlier Grok switch restorable`, (t) => {
    const original = "[skills]\ndisabled = ['personal']\n";
    const { engine, pack, file } = setup(t, yaml, original);
    engine.skillSwitch("blast-radius", false, pack.id);
    const before = fs.readFileSync(file, "utf8");

    assert.throws(() => engine.packSwitch(pack.id, false), /invalid Unicode.*TOML/);
    assert.equal(fs.readFileSync(file, "utf8"), before);
    assert.deepEqual(engine.grokSkillsOff(), [{ name: "personal", packdeck: false }, { name: "blast-radius", packdeck: true }]);
    engine.restore();
    assert.equal(fs.readFileSync(file, "utf8"), original);
  });
}
