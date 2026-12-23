import assert from "node:assert/strict";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { removeAssignment, skillsConfigValue, upsertSkillsConfig, upsertTable } from "../src/toml-edit.ts";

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

// Intent: PACK-611 - Codex settings are read once per refresh, with the same answers as before.
// Rule (bounded check): the answer for a settings text never depends on which text was asked about before.
// Every settings text of up to three entries from five kinds, each asked right after every other one.
test("bounded check: a Codex skill setting reads the same whatever settings were read before it", () => {
  const release = "/home/dev/.codex/skills/release-notes/SKILL.md", review = "/home/dev/.codex/skills/code-review/SKILL.md";
  const kinds = {
    on: `[[skills.config]]\npath = "${release}"\nenabled = true\n`,
    off: `[[skills.config]]\nenabled = false\npath = '${release}'\n`,
    other: `[[skills.config]]\npath = "${review}"\nenabled = false\n`,
    unnamed: "[[skills.config]]\nenabled = true\n",
    server: '[mcp_servers.docs]\ncommand = "docs-server"\n',
  };
  type Kind = keyof typeof kinds;
  const names = Object.keys(kinds) as Kind[];
  const lists: Kind[][] = [[]];
  for (let from = 0, length = 1; length <= 3; length++) {
    const to = lists.length;
    for (; from < to; from++) for (const name of names) lists.push([...lists[from], name]);
  }
  assert.equal(lists.length, 156);
  // Entries are taken in order: a second one for the same skill, or one that names no skill, stops the reading.
  const expected = (list: Kind[], mine: Kind[]): string => {
    let answer = "absent";
    for (const kind of list) {
      if (kind === "unnamed") return "could not be checked";
      if (!mine.includes(kind)) continue;
      if (answer !== "absent") return "more than one";
      answer = kind === "on" ? "true" : "false";
    }
    return answer;
  };
  const cases = lists.map((list) => ({
    text: list.map((kind) => kinds[kind]).join("\n"),
    answers: [[release, expected(list, ["on", "off"])], [review, expected(list, ["other"])]] as const,
  }));
  const check = ({ text, answers }: typeof cases[number]) => {
    for (const [file, answer] of answers) {
      if (answer.includes(" ")) assert.throws(() => skillsConfigValue(text, file), new RegExp(answer), text);
      else assert.equal(skillsConfigValue(text, file), answer, text);
    }
  };
  for (const before of cases) for (const asked of cases) {
    check(before);
    check(asked);
  }
});
