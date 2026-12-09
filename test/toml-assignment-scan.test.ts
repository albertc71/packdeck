import assert from "node:assert/strict";
import test from "node:test";
import { editTomlStringArray, tomlStringArrayItems } from "../src/toml-edit.ts";

// Intent (review of the Grok part): a key is found by what it names, never inside a multiline string, an array whose
// comma sits on a line of its own is edited as valid TOML, and an edit changes only the items asked for.
const basic = (value: string) => ({ value, literal: false });
const names = (text: string) => tomlStringArrayItems(text, "skills", "disabled").map((item) => item.value);

test("a key-looking line inside a multiline string is not the key", () => {
  const before = `[skills]\nnote = """\ndisabled = ["trap"]\n"""\ndisabled = ["real"]\n`;
  const after = editTomlStringArray(before, "skills", "disabled", [basic("added")], ["real"]);
  assert.equal(after, `[skills]\nnote = """\ndisabled = ["trap"]\n"""\ndisabled = ["added"]\n`);
  assert.deepEqual(names(before), ["real"]);
});

test("a key spelled with an escape or quotes is the same key as the bare one", () => {
  for (const spelling of ['"dis\\u0061bled"', "'disabled'", '"disabled"']) {
    const before = `[skills]\n${spelling} = ["a"]\n`;
    assert.equal(editTomlStringArray(before, "skills", "disabled", [basic("b")], []), `[skills]\n${spelling} = ["a", "b"]\n`);
    assert.deepEqual(names(before), ["a"]);
  }
});

test("a comma on a line of its own goes with the item it follows and stays valid TOML", () => {
  const before = `[skills]\ndisabled = [\n  "a"\n  ,\n  "b"\n]\n`;
  assert.equal(editTomlStringArray(before, "skills", "disabled", [], ["a"]), `[skills]\ndisabled = [\n  "b"\n]\n`);
  assert.equal(editTomlStringArray(before, "skills", "disabled", [], ["b"]), `[skills]\ndisabled = [\n  "a"\n  ,\n]\n`);
  const lone = `[skills]\ndisabled = [\n  "a"\n  ,\n]\n`;
  assert.equal(editTomlStringArray(lone, "skills", "disabled", [basic("c")], []), `[skills]\ndisabled = [\n  "a"\n  ,\n  "c",\n]\n`);
});

// Seeded: 60 arrays in one-line and multiline layouts with a comment on every item; each edit leaves the kept items,
// their comments and everything outside the brackets as they were.
test("seeded arrays keep the kept items, their comments and the text around them (seed 20261209, 60 cases)", () => {
  let state = 20261209;
  const next = (below: number) => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return Math.floor((state / 0x100000000) * below);
  };
  const pool = ["alpha", "beta", "gamma", "delta", "epsilon"];
  for (let round = 0; round < 60; round += 1) {
    const held = pool.filter(() => next(2) === 1);
    const multiline = next(2) === 1;
    const items = held.map((value) => `"${value}"`);
    const body = multiline ? `[\n${held.map((value) => `  "${value}", # c-${value}\n`).join("")}]` : `[${items.join(", ")}]`;
    const before = `# head\n[other]\nk = 1\n\n[skills]\ndisabled = ${body}\nignore = ["z"]\n# tail\n`;
    const remove = held.filter(() => next(3) === 0);
    const add = pool.filter((value) => !held.includes(value) && next(3) === 0);
    const after = editTomlStringArray(before, "skills", "disabled", add.map(basic), remove);
    assert.deepEqual(names(after).sort(), [...held.filter((value) => !remove.includes(value)), ...add].sort(), `round ${round}`);
    assert.ok(after.startsWith("# head\n[other]\nk = 1\n\n[skills]\ndisabled = "), `round ${round}: text before the array`);
    assert.ok(after.endsWith('\nignore = ["z"]\n# tail\n'), `round ${round}: text after the array`);
    if (multiline) for (const value of held) assert.equal(after.includes(`# c-${value}`), !remove.includes(value), `round ${round}: comment of ${value}`);
  }
});
