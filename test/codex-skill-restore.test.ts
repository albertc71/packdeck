import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { openEngine } from "../src/engine.ts";
import { defaultHomes } from "../src/paths.ts";

test("Windows Codex restore keeps the user's existing quoted skill entry", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-skill-restore-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const homes = { ...defaultHomes(root), packdeck: path.join(root, "Reader's Packdeck") };
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false });
  const pack = engine.add(fileURLToPath(new URL("fixtures/pstack/", import.meta.url)));
  const skill = pack.skills.find((item) => item.name === "tdd");
  assert.ok(skill);
  const skillConfig = `[[skills.config]]\r\npath = ${JSON.stringify(path.join(skill.directory, "SKILL.md"))}\r\n`;
  const fixture = fs.readFileSync(new URL("fixtures/settings/codex-config.toml", import.meta.url), "utf8");
  const before = `${fixture.replace(/\r?\n/g, "\r\n")}\r\n${skillConfig}enabled = true\r\n\r\n`;
  const config = path.join(homes.codex, "config.toml");
  fs.mkdirSync(homes.codex, { recursive: true });
  fs.writeFileSync(config, before);

  engine.skillSwitch("tdd", false, pack.id);
  assert.ok(fs.readFileSync(config, "utf8").includes(`${skillConfig}enabled = false\r\n`));
  engine.restore();
  assert.equal(fs.readFileSync(config, "utf8"), before);
});
