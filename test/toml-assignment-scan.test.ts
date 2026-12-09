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

// An independent reader of the array grammar (strings, commas, comments, brackets), so a valid result is judged by
// code the editor does not share.
function readArray(text: string, key: string): string[] | null {
  const start = new RegExp(`^${key} = `, "m").exec(text);
  if (!start) return null;
  let at = start.index + start[0].length;
  const skip = () => {
    for (;;) {
      if (/\s/.test(text[at] ?? "x")) at += 1;
      else if (text[at] === "#") at = text.indexOf("\n", at) < 0 ? text.length : text.indexOf("\n", at);
      else return;
    }
  };
  skip();
  if (text[at] !== "[") return null;
  at += 1;
  const items: string[] = [];
  for (;;) {
    skip();
    if (text[at] === "]") return items;
    const quote = text[at];
    if (quote !== '"' && quote !== "'") return null;
    const end = text.indexOf(quote, at + 1);
    if (end < 0) return null;
    items.push(text.slice(at + 1, end));
    at = end + 1;
    skip();
    if (text[at] === ",") at += 1;
    else if (text[at] !== "]") return null;
  }
}

// Seeded: separators between items include a comma on its own line and commas inside comments; every edit of every
// subset must leave an array the independent reader accepts, with exactly the expected items.
test("edits leave a valid array whatever separates the items (seed 20261210, 120 layouts)", () => {
  let state = 20261210;
  const pick = <T,>(list: T[]): T => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return list[Math.floor((state / 0x100000000) * list.length)];
  };
  const separators = [", ", ",\n  ", "\n  ,\n  ", ", # note, with commas\n  ", " # note, x\n  , ", ",\n  # between, items\n  "];
  const tails = ["", ",", ",\n", "\n", " # end, tail\n"];
  const pool = ["a", "b", "c", "d"];
  for (let round = 0; round < 120; round += 1) {
    const held = pool.filter(() => pick([true, false]) || round % 4 === 0);
    if (held.length === 0) continue;
    const quoted = held.map((value) => { const q = pick(['"', "'"]); return `${q}${value}${q}`; });
    let joined = quoted[0];
    for (const item of quoted.slice(1)) joined += pick(separators) + item;
    const tail = pick(tails);
    const multi = joined.includes("\n") || tail.includes("\n");
    const array = `[${multi ? "\n  " : ""}${joined}${tail}${multi && !tail.endsWith("\n") ? "\n" : ""}]`;
    const before = `[skills]\ndisabled = ${array}\nignore = ["z"]\n`;
    assert.deepEqual(readArray(before, "disabled"), held, `round ${round}: layout is valid: ${JSON.stringify(before)}`);
    for (const remove of [held.slice(0, 1), held.slice(-1), held]) {
      const add = pool.filter((value) => !held.includes(value)).slice(0, 2);
      const after = editTomlStringArray(before, "skills", "disabled", add.map(basic), remove);
      const expected = [...held.filter((value) => !remove.includes(value)), ...add];
      assert.deepEqual(readArray(after, "disabled")?.sort(), expected.sort(), `round ${round}, remove ${remove}: ${JSON.stringify(before)} -> ${JSON.stringify(after)}`);
      assert.ok(after.endsWith('\nignore = ["z"]\n'));
    }
  }
});

test("a table written as a dotted key is refused however the key is spelled, and a string that looks like one is not", () => {
  for (const line of ['skills.disabled = ["a"]', '"skills".disabled = ["a"]', '"sk\\u0069lls" = { disabled = ["a"] }']) {
    assert.throws(() => editTomlStringArray(`${line}\n`, "skills", "disabled", [basic("b")], []), /dotted key or an inline table/, line);
  }
  const quoted = `note = """\nskills.disabled = 1\n"""\n`;
  assert.equal(editTomlStringArray(quoted, "skills", "disabled", [basic("b")], []), `${quoted}\n[skills]\ndisabled = ["b"]\n`);
});

test("a key spelled with TOML's eight-digit escape is the same key, and a dotted form of it is refused", () => {
  const before = `[skills]\n"dis\\U00000061bled" = ["a"]\n`;
  assert.equal(editTomlStringArray(before, "skills", "disabled", [basic("b")], []), `[skills]\n"dis\\U00000061bled" = ["a", "b"]\n`);
  assert.throws(() => editTomlStringArray(`"sk\\U00000069lls".disabled = ["a"]\n`, "skills", "disabled", [basic("b")], []));
  assert.equal(tomlStringArrayItems(`[skills]\n"disabled" = ["caf\\U000000E9"]\n`, "skills", "disabled")[0].value, "caf\u00e9");
});

test("a managed array that holds something other than strings is refused before anything is written", () => {
  for (const raw of ["[1]", '["a", 1]', "[true]", '[["a"]]', "[{ a = 1 }]"]) {
    const before = `[skills]\ndisabled = ${raw}\n`;
    assert.throws(() => editTomlStringArray(before, "skills", "disabled", [basic("b")], []), /something other than strings|not supported/, raw);
    assert.throws(() => editTomlStringArray(before, "skills", "disabled", [], ["a"]), /something other than strings|not supported/, raw);
  }
  assert.equal(editTomlStringArray(`[skills]\ndisabled = [ # none yet\n]\n`, "skills", "disabled", [basic("b")], []).includes('"b"'), true);
});

test("a nested empty array in a managed list is refused too", () => {
  for (const raw of ["[[]]", '["a", []]']) {
    assert.throws(() => editTomlStringArray(`[skills]\ndisabled = ${raw}\n`, "skills", "disabled", [basic("b")], []), /something other than strings|not supported/, raw);
  }
});
