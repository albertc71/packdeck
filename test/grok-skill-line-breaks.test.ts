import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { openEngine } from "../src/engine.ts";
import { defaultHomes } from "../src/paths.ts";

// Regression: copying the neighbours' single quotes put a raw line break in Grok's settings. Check each spelling
// through both switches and through Restore, including a later personal edit that rules out restoring the snapshot.
const names = [
  { yaml: "|\n  tdd\n  notes", name: "tdd\nnotes", toml: '"tdd\\nnotes"' },
  { yaml: '"tdd\\rnotes"', name: "tdd\rnotes", toml: '"tdd\\rnotes"' },
  { yaml: '"tdd\\r\\nnotes"', name: "tdd\r\nnotes", toml: '"tdd\\r\\nnotes"' },
  { yaml: '"tdd\\n\\x7fnotes"', name: "tdd\n\u007fnotes", toml: '"tdd\\n\\u007fnotes"' },
];

for (const { yaml, name, toml } of names) {
  for (const action of ["Enable", "Restore", "Restore after an edit"]) {
    test(`${action} removes only ${toml} beside single-quoted Grok skills`, (t) => {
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
      const settings = (extra: string) => `[skills]\r\ndisabled = ['blast-radius'${extra}] # keep\r\n`;
      fs.writeFileSync(file, settings(""));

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
