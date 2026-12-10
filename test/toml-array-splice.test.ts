import assert from "node:assert/strict";
import test from "node:test";
import { editTomlStringArray, tomlStringArrayItems } from "../src/toml-edit.ts";

// Intent: Grok's config.toml is a person's own file, so editing [plugins].enabled changes only the items asked for
// and leaves layout, comments, line endings and quote style as written.
const basic = (value: string) => ({ value, literal: false });
const literal = (value: string) => ({ value, literal: true });

test("a multiline array gets a new item on its own line, copying the last item's indent and keeping every comment", () => {
  const before = `[plugins]\nenabled = [\n  'workspace "preview"', # my preview\n  "pd-old",\n]\n`;
  assert.equal(
    editTomlStringArray(before, "plugins", "enabled", [basic("pd-daily-mix")], []),
    `[plugins]\nenabled = [\n  'workspace "preview"', # my preview\n  "pd-old",\n  "pd-daily-mix",\n]\n`,
  );
});

test("removing an item deletes the item and its comma, keeps its comment and leaves the neighbours untouched", () => {
  const before = `[plugins]\nenabled = [\n  'keep-me', # keep\n  "pd-daily-mix", # packdeck\n  "other"\n]\n`;
  assert.equal(
    editTomlStringArray(before, "plugins", "enabled", [], ["pd-daily-mix"]),
    `[plugins]\nenabled = [\n  'keep-me', # keep\n  # packdeck\n  "other"\n]\n`,
  );
});

test("CRLF files keep CRLF on added lines and single-quoted items stay single-quoted", () => {
  const before = `[plugins]\r\nenabled = [\r\n  'a',\r\n  'b'\r\n]\r\n`;
  assert.equal(
    editTomlStringArray(before, "plugins", "enabled", [literal("c")], ["a"]),
    `[plugins]\r\nenabled = [\r\n  'b',\r\n  'c'\r\n]\r\n`,
  );
});

test("a last item without a trailing comma gains the comma ahead of its comment", () => {
  const before = `[plugins]\nenabled = [\n  "a" # first\n]\n`;
  assert.equal(
    editTomlStringArray(before, "plugins", "enabled", [basic("b")], []),
    `[plugins]\nenabled = [\n  "a", # first\n  "b"\n]\n`,
  );
});

test("a one-line array keeps its brackets in text, other items verbatim and an inline comment", () => {
  const before = `[plugins]\nenabled = ['x]y', "a"] # note\n`;
  assert.equal(
    editTomlStringArray(before, "plugins", "enabled", [basic("b")], ["a"]),
    `[plugins]\nenabled = ['x]y', "b"] # note\n`,
  );
});

test("an item already present is not added twice and an absent one is not removed", () => {
  const before = `[plugins]\nenabled = ["a"]\n`;
  assert.equal(editTomlStringArray(before, "plugins", "enabled", [basic("a")], ["zzz"]), before);
});

test("a missing key or table is created without touching the rest of the file", () => {
  assert.equal(
    editTomlStringArray(`[x]\na = 1\n`, "plugins", "disabled", [basic("p")], []),
    `[x]\na = 1\n\n[plugins]\ndisabled = ["p"]\n`,
  );
  assert.equal(editTomlStringArray(`[x]\na = 1\n`, "plugins", "disabled", [], ["p"]), `[x]\na = 1\n`);
});

test("an empty multiline array takes its first item on a new line before the closing bracket", () => {
  assert.equal(
    editTomlStringArray(`[plugins]\nenabled = [\n]\n`, "plugins", "enabled", [basic("p")], []),
    `[plugins]\nenabled = [\n  "p",\n]\n`,
  );
});

test("a new item goes before a closing bracket that shares the last item's line", () => {
  assert.equal(
    editTomlStringArray(`[plugins]\nenabled = [\n  "a",\n  "b"]\n`, "plugins", "enabled", [basic("c")], []),
    `[plugins]\nenabled = [\n  "a",\n  "b", "c"]\n`,
  );
});

test("a quoted table header or key is the same table and key as a bare one, so nothing is assigned twice", () => {
  const before = `["plugins"]\n"enabled" = ["a"]\n`;
  assert.equal(editTomlStringArray(before, "plugins", "enabled", [basic("b")], []), `["plugins"]\n"enabled" = ["a", "b"]\n`);
});

test("removing the last item keeps a comment that sat between it and the item before", () => {
  const before = `[plugins]\nenabled = [\n  "a", # one, two\n  # kept note\n  "b"\n]\n`;
  assert.equal(
    editTomlStringArray(before, "plugins", "enabled", [], ["b"]),
    `[plugins]\nenabled = [\n  "a", # one, two\n  # kept note\n]\n`,
  );
});

test("every copy of a removed item goes", () => {
  assert.equal(editTomlStringArray(`[plugins]\nenabled = ["a", "b", "a"]\n`, "plugins", "enabled", [], ["a"]), `[plugins]\nenabled = ["b"]\n`);
});

test("a table written as a dotted key or an inline table is refused rather than given a second header", () => {
  for (const text of [`plugins.enabled = ["a"]\n`, `plugins = { enabled = ["a"] }\n`]) {
    assert.throws(() => editTomlStringArray(text, "plugins", "enabled", [basic("b")], []), /dotted key or an inline table/);
  }
});

// Intent: the edit result is always a valid config.toml a person's own file can keep using.
test("an item appended where the trailing comma shares the bracket's line goes before the bracket", () => {
  const before = `[plugins]\nenabled = [\n  "a",]\n`;
  assert.equal(editTomlStringArray(before, "plugins", "enabled", [basic("b")], []), `[plugins]\nenabled = [\n  "a", "b",]\n`);
});

test("a key already declared as a dotted path or a child table is refused instead of declared a second time", () => {
  for (const text of [`[plugins]\nenabled.x = 1\n`, `[plugins]\n[plugins.enabled]\nk = 1\n`]) {
    assert.throws(() => editTomlStringArray(text, "plugins", "enabled", [basic("b")], []), /dotted key or a table of its own/, text);
  }
});

test("removing items keeps a comment that trails the item and one on a line of its own beside the delimiter", () => {
  const before = `[plugins]\nenabled = [\n  "a", # one\n  "b" # two\n]\n`;
  assert.equal(editTomlStringArray(before, "plugins", "enabled", [], ["a"]), `[plugins]\nenabled = [\n  # one\n  "b" # two\n]\n`);
});

// Intent: a line that only looks like a table header inside another table's array is data, so the real table is found
// and a conflicting table kind is refused rather than given a second declaration.
test("a header-looking line inside an unrelated multiline array is not the managed table", () => {
  const before = `[other]\nlist = [\n  ["plugins"]\n]\n`;
  assert.equal(editTomlStringArray(before, "plugins", "enabled", [basic("b")], []), `${before}\n[plugins]\nenabled = ["b"]\n`);
  const own = `[other]\nlist = [\n  ["plugins"]\n]\n[plugins]\nenabled = ["a"]\n`;
  assert.equal(editTomlStringArray(own, "plugins", "enabled", [basic("b")], []), `[other]\nlist = [\n  ["plugins"]\n]\n[plugins]\nenabled = ["a", "b"]\n`);
});

test("an array of tables with the managed name is refused instead of getting a table of the same name", () => {
  assert.throws(() => editTomlStringArray(`[[plugins]]\nname = "x"\n`, "plugins", "enabled", [basic("b")], []), /array of tables/);
});

test("an item appended where the trailing comma is on a later line shared with the bracket stays inside the array", () => {
  const before = `[plugins]\nenabled = [\n  "a"\n  ,]\n`;
  assert.equal(editTomlStringArray(before, "plugins", "enabled", [basic("b")], []), `[plugins]\nenabled = [\n  "a", "b"\n  ,]\n`);
});

test("removing an item keeps a comment that sits on a line with only the delimiter", () => {
  const before = `[plugins]\nenabled = [\n  "a"\n  , # why a\n  "b"\n]\n`;
  const after = editTomlStringArray(before, "plugins", "enabled", [], ["a"]);
  assert.match(after, /# why a/);
  assert.deepEqual(tomlStringArrayItems(after, "plugins", "enabled").map((item) => item.value), ["b"]);
});
