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
