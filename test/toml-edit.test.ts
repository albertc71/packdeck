import assert from "node:assert/strict";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { removeAssignment, upsertSkillsConfig, upsertTable } from "../src/toml-edit.ts";

const config = fs.readFileSync(new URL("fixtures/settings/codex-config.toml", import.meta.url), "utf8");
const windowsConfig = config.replace(/\r?\n/g, "\r\n");
const installedPlugin = '[plugins."pstack@pstack-claude"]';

test("Windows Codex settings replace a plugin's enabled key without duplicating it or changing neighboring lines", () => {
  const after = upsertTable(windowsConfig, installedPlugin, { enabled: "false" });
  assert.equal(after, windowsConfig.replace(`${installedPlugin}\r\nenabled = true`, `${installedPlugin}\r\nenabled = false`));
});

test("Windows Codex settings append a generated plugin table in CRLF without using the existing final blank line", () => {
  const before = windowsConfig + "\r\n";
  const header = '[plugins."pd-daily-mix@packdeck"]';
  const after = upsertTable(before, header, { enabled: "true" });
  assert.equal(after.slice(0, before.length), before);
  assert.equal(after.slice(before.length).replace(/^(?:\r\n)+/, ""), `${header}\r\nenabled = true\r\n`);
  assert.equal(upsertTable(after, header, null), before);
});

test("Windows Codex settings remove an owned key including its entire line ending", () => {
  assert.equal(
    removeAssignment(windowsConfig, installedPlugin, "enabled"),
    windowsConfig.replace(`${installedPlugin}\r\nenabled = true\r\n`, `${installedPlugin}\r\n`),
  );
});

test("Windows Codex settings keep one CRLF skill entry through creation, update and removal", () => {
  const skill = fileURLToPath(new URL("fixtures/pstack/skills/tdd/SKILL.md", import.meta.url));
  const literal = skill.includes("'") ? JSON.stringify(skill) : `'${skill}'`;
  const entry = `\r\n[[skills.config]]\r\npath = ${literal}\r\nenabled = `;
  const off = upsertSkillsConfig(windowsConfig, skill, false);
  assert.equal(off, `${windowsConfig}${entry}false\r\n`);
  const on = upsertSkillsConfig(off, skill, true);
  assert.equal(on, `${windowsConfig}${entry}true\r\n`);
  assert.equal(upsertSkillsConfig(on, skill, null), windowsConfig);
});
