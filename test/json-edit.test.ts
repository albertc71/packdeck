import assert from "node:assert/strict";
import test from "node:test";
import { setJsonKey } from "../src/json-edit.ts";

for (const [label, newline] of [["LF", "\n"], ["CRLF", "\r\n"]]) {
  test(`deleting the final Claude Code skill override leaves valid formatted JSON (${label})`, () => {
    const opening = ["{", '  "theme": "dark",', '  "skillOverrides": {'];
    const closing = ["  }", "}", ""];
    const stillOff = '    "grill-with-docs": "off"';
    const settings = [...opening, `${stillOff},`, '    "tdd": "off"', ...closing].join(newline);
    const expected = [...opening, stillOff, ...closing].join(newline);

    assert.equal(setJsonKey(settings, ["skillOverrides"], "tdd", undefined), expected);
  });
}

const tddOff = '    "tdd": "off"';
const docsOff = '    "grill-with-docs": "off"';
const crlfCases = [
  {
    action: "inserting into a populated object",
    before: [docsOff],
    value: "off",
    after: { tdd: "off", "grill-with-docs": "off" },
  },
  {
    action: "inserting into an empty object",
    before: [],
    value: "off",
    after: { tdd: "off" },
  },
  {
    action: "deleting before a comma",
    before: [`${tddOff},`, docsOff],
    value: undefined,
    after: { "grill-with-docs": "off" },
  },
  {
    action: "deleting the only key",
    before: [tddOff],
    value: undefined,
    after: {},
  },
];

for (const { action, before, value, after } of crlfCases) {
  test(`Claude Code settings stay CRLF-only when ${action}`, () => {
    const settings = ["{", '  "theme": "dark",', '  "skillOverrides": {', ...before, "  }", "}", ""].join("\r\n");
    const edited = setJsonKey(settings, ["skillOverrides"], "tdd", value);

    assert.doesNotMatch(edited.replaceAll("\r\n", ""), /[\r\n]/);
    assert.deepEqual(JSON.parse(edited), { theme: "dark", skillOverrides: after });
  });
}

test("setJsonKey preserves one leading UTF-8 BOM only when allowBom is enabled", () => {
  const bom = "\uFEFF";
  const inserted = setJsonKey(`${bom}{}`, [], "plugins", { "pd-work": { enabled: true } }, { allowBom: true });
  assert.ok(inserted.startsWith(bom));
  assert.deepEqual(JSON.parse(inserted.slice(1)), { plugins: { "pd-work": { enabled: true } } });

  const updated = setJsonKey(
    `${bom}{\r\n  "theme": "dark",\r\n  "plugins": {\r\n    "pd-work": {"enabled":true}\r\n  }\r\n}\r\n`,
    ["plugins"],
    "pd-work",
    { enabled: false },
    { allowBom: true },
  );
  assert.ok(updated.startsWith(bom));
  assert.doesNotMatch(updated.replaceAll("\r\n", ""), /[\r\n]/);
  assert.deepEqual(JSON.parse(updated.slice(1)), { theme: "dark", plugins: { "pd-work": { enabled: false } } });

  const deleted = setJsonKey(updated, ["plugins"], "pd-work", undefined, { allowBom: true });
  assert.ok(deleted.startsWith(bom));
  assert.deepEqual(JSON.parse(deleted.slice(1)), { theme: "dark", plugins: {} });

  const missingDelete = setJsonKey(deleted, ["plugins"], "absent", undefined, { allowBom: true });
  assert.equal(missingDelete, deleted);

  for (const blank of [bom, `${bom}  \r\n`]) {
    const initialized = setJsonKey(blank, [], "plugins", {}, { allowBom: true });
    assert.ok(initialized.startsWith(bom));
    assert.deepEqual(JSON.parse(initialized.slice(1)), { plugins: {} });
  }

  const plain = setJsonKey("{}", [], "plugins", {}, { allowBom: true });
  assert.ok(!plain.startsWith(bom));
  assert.deepEqual(JSON.parse(plain), { plugins: {} });

  for (const malformed of [`${bom}${bom}`, `${bom}${bom}{}`, ` ${bom}{}`, `\n${bom}{}`, "\u00A0{}"]) {
    assert.throws(() => setJsonKey(malformed, [], "plugins", {}, { allowBom: true }), SyntaxError, JSON.stringify(malformed));
  }

  for (const strict of [bom, `${bom}{}`, `${bom}{"theme":"dark"}`]) {
    assert.throws(() => setJsonKey(strict, [], "theme", "light"), SyntaxError, JSON.stringify(strict));
  }
});
