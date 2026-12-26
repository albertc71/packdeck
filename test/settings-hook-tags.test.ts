// Regression: a tag on grep "\.ts" followed grep \.ts, although sh gives the latter a different pattern.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { hookTagKey } from "../desktop/src/panel/hub-shared.ts";
import { openEngine } from "../src/engine.ts";
import { createPanelRequests } from "../src/panel-requests.ts";
import { defaultHomes, entityAllowRoots } from "../src/paths.ts";
import { loadTags, saveTags } from "../src/store.ts";
import { scopeExecutableSearch } from "./executable-stand-in.ts";
import { scratchFolder } from "./scratch-folder.ts";

const quoted = { command: String.raw`grep "\.ts"` };
const bare = { command: String.raw`grep \.ts` };
type Entry = { command: string; args?: string[] };

function library(t: TestContext) {
  const root = scratchFolder(t, "settings-hook-tags-");
  t.after(scopeExecutableSearch(root));
  const homes = { ...defaultHomes(root), grokSystem: path.join(root, "etc-grok") };
  for (const dir of [homes.claude, homes.grok, homes.packdeck]) fs.mkdirSync(dir, { recursive: true });
  const file = path.join(homes.claude, "settings.json");
  const open = () => createPanelRequests(openEngine({ home: homes.packdeck, homes, allowRoots: entityAllowRoots(homes), registerWithCli: false }));
  return {
    open, homes, file,
    write(...hooks: Entry[]) {
      fs.writeFileSync(file, JSON.stringify({ hooks: { PreToolUse: [{ matcher: "Bash", hooks }] } }));
    },
  };
}

test("bounded check: a settings tag follows the written command and argument list through replacements and reorderings", (t) => {
  const { open, write } = library(t);
  const forms = [
    quoted, bare,
    { command: 'grep "two words"' }, { command: 'grep "two  words"' }, { command: "grep two words" },
    { command: "grep", args: ["two words"] }, { command: "grep", args: ["two", "words"] },
    { command: "grep", args: ["two", "words", ""] },
  ];
  const panel = open();
  for (const [index, entry] of forms.entries()) {
    write(entry);
    const { hooks, tags } = panel["packdeck.snapshot"]();
    const key = hookTagKey(hooks[0]);
    assert.equal(tags[key], undefined, JSON.stringify(entry));
    panel["packdeck.tags.set"]({ key, tags: [`rule ${index}`] });
  }
  const reopened = open();
  for (const [i, first] of forms.entries()) {
    for (const [j, second] of forms.entries()) {
      write(first, second);
      const { hooks, tags } = reopened["packdeck.snapshot"]();
      assert.deepEqual(hooks.map((hook) => tags[hookTagKey(hook)]), [[`rule ${i}`], i === j ? undefined : [`rule ${j}`]], `${i}, ${j}`);
    }
  }
});

test("bounded check: old tags stay with their original commands and saved references still read and switch them", (t) => {
  const { open, write, homes, file } = library(t);
  const panel = open();
  const pair = [quoted, bare];
  write(...pair);
  const original = fs.readFileSync(file);
  // The previous version wrote these references when grep was not on PATH, including the counter on the second copy.
  const id = "claude:settings.json:PreToolUse:0d4225d3";
  const ids = [id, `${id}:1`];
  const other = path.join(homes.claude, "settings.local.json");
  fs.writeFileSync(other, JSON.stringify({ hooks: { Stop: [{ command: "echo done" }] } }));
  const absent = panel["packdeck.hooks.list"]({ event: "Stop" })[0];
  fs.unlinkSync(other);
  const unrelated = { "installed:claude:review": ["work"], [`hook:${absent.id}`]: ["local"] };
  saveTags(homes.packdeck, { ...unrelated, ...Object.fromEntries(ids.map((id, i) => [`hook:${id}`, [`old ${i}`]])) });
  const read = () => {
    const { hooks, tags } = open()["packdeck.snapshot"]();
    return Object.fromEntries(hooks.map((hook) => [hook.command, tags[hookTagKey(hook)]]));
  };
  const expected = { [quoted.command]: ["old 0"], [bare.command]: ["old 1"] };
  assert.deepEqual(read(), expected);
  assert.deepEqual(fs.readFileSync(file), original);
  for (const order of [[bare, quoted], pair]) {
    write(...order);
    assert.deepEqual(read(), expected);
  }
  for (const [i, id] of ids.entries()) {
    assert.equal(panel["packdeck.hooks.read"]({ id }).hook.command, pair[i].command);
    for (const enabled of [false, true]) {
      panel["packdeck.hooks.toggle"]({ id, enabled });
      assert.deepEqual(read(), expected);
    }
    assert.deepEqual(fs.readFileSync(file), original);
  }
  const [first, second] = panel["packdeck.hooks.list"]();
  panel["packdeck.tags.batch"]({ keys: [hookTagKey(first), hookTagKey(second)], add: ["review"] });
  panel["packdeck.tags.set"]({ key: hookTagKey(first), tags: [] });
  assert.deepEqual(read(), { [quoted.command]: undefined, [bare.command]: ["old 1", "review"] });
  const saved = loadTags(homes.packdeck);
  for (const [key, labels] of Object.entries(unrelated)) assert.deepEqual(saved[key], labels);
});

test("editing a settings hook's tags before the panel has read an older version's tag leaves nothing for the next read to bring back", (t) => {
  // The settings file can be missing when the panel opens, so the older tag is still saved under the hook's id.
  const { open, write, homes } = library(t);
  write(quoted);
  const panel = open();
  const [hook] = panel["packdeck.hooks.list"]();
  const key = hookTagKey(hook);
  const edits: [() => unknown, string[] | undefined][] = [
    [() => panel["packdeck.tags.set"]({ key, tags: [] }), undefined],
    [() => panel["packdeck.tags.set"]({ key, tags: ["review"] }), ["review"]],
    [() => panel["packdeck.tags.batch"]({ keys: [key], set: [] }), undefined],
    [() => panel["packdeck.tags.batch"]({ keys: [key], remove: ["team rule"] }), undefined],
    [() => panel["packdeck.tags.batch"]({ keys: [key], add: ["review"] }), ["team rule", "review"]],
  ];
  for (const [index, [edit, expected]] of edits.entries()) {
    saveTags(homes.packdeck, { [`hook:${hook.id}`]: ["team rule"] });
    edit();
    assert.deepEqual(open()["packdeck.snapshot"]().tags[key], expected, `edit ${index}`);
  }
});

test("tags saved by a Grok hook reference do not move to a command taking that position", (t) => {
  const { open, homes } = library(t);
  const panel = open();
  const show = (...entries: string[]) => {
    fs.writeFileSync(path.join(homes.grok, "config.toml"), `[[hooks.PostToolUse]]\nmatcher = "Write"\nhooks = [${entries.join(", ")}]\n`);
    return panel["packdeck.snapshot"]();
  };
  const http = '{ type = "http", url = "https://example.com/report" }';
  const warning = '{ type = "command", command = "grep warning" }';
  const error = '{ type = "command", command = "grep error" }';
  const first = show(http).hooks[0];
  panel["packdeck.tags.set"]({ key: `hook:${first.id}`, tags: ["report"] });
  const second = show(warning, error).hooks[0];
  panel["packdeck.tags.batch"]({ keys: [`hook:${second.id}`], add: ["warnings"] });
  const { hooks, tags } = show(error, warning, http);
  assert.deepEqual(hooks.map((hook) => [hook.command ?? hook.url, tags[hookTagKey(hook)]]), [
    ["grep error", undefined], ["grep warning", ["warnings"]], ["https://example.com/report", ["report"]],
  ]);
});
