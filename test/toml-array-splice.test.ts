import assert from "node:assert/strict";
import test from "node:test";
import { editTomlStringArray } from "../src/toml-edit.ts";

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

test("removing an item deletes its whole line with its own comment and leaves the neighbours untouched", () => {
  const before = `[plugins]\nenabled = [\n  'keep-me', # keep\n  "pd-daily-mix", # packdeck\n  "other"\n]\n`;
  assert.equal(
    editTomlStringArray(before, "plugins", "enabled", [], ["pd-daily-mix"]),
    `[plugins]\nenabled = [\n  'keep-me', # keep\n  "other"\n]\n`,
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
