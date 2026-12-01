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
