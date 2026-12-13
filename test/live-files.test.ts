import assert from "node:assert/strict";
import { test } from "node:test";

import { liveFiles } from "../desktop/src/panel/live-files.ts";

// Intent: PACK-163, a build reply lists its files while it is written: path, size so far, done or writing, and the
// text so far; a reply with no files list is shown as received.
test("a build reply being written lists its files with the text so far and which one is still writing", () => {
  const whole = JSON.stringify({ files: [{ path: "skills/a/SKILL.md", text: "é\n\"q\" 🙂" }, { path: "skills/a/b.md", text: "second" }] });
  assert.deepEqual(liveFiles(whole), [
    { path: "skills/a/SKILL.md", text: "é\n\"q\" 🙂", bytes: 11, done: true },
    { path: "skills/a/b.md", text: "second", bytes: 6, done: true },
  ]);
  const cut = whole.slice(0, whole.indexOf("second") + 3);
  assert.deepEqual(liveFiles(cut)!.map((file) => [file.path, file.text, file.done]), [["skills/a/SKILL.md", "é\n\"q\" 🙂", true], ["skills/a/b.md", "sec", false]]);
  assert.deepEqual(liveFiles('{"files":[{"path":"skills/a/b.md","te')!.map((file) => [file.path, file.text, file.done]), [["skills/a/b.md", "", false]]);
  assert.deepEqual(liveFiles('{"files":[{"path":"skills/a/b.md","text":"a\\'), [{ path: "skills/a/b.md", text: "a", bytes: 1, done: false }]);
  assert.equal(liveFiles('{"selection":["S1"],'), null);
});

// Intent: PACK-163 review, the files list is the top-level property; a description with brackets or a "files" word
// before it is not mistaken for it, and a path shows only once its string closes.
test("the files list is found by the top-level key, not by the first bracket or word, and a path shows once whole", () => {
  const head = JSON.stringify({ description: 'uses "files" [see notes] and {more}', count: 2, files: [{ path: "skills/a/SKILL.md", text: "x" }] });
  assert.deepEqual(liveFiles(head)!.map((file) => file.path), ["skills/a/SKILL.md"]);
  assert.deepEqual(liveFiles('{"description":"a [b","files":[{"path":"skills/a/b.md","text":"t'), [{ path: "skills/a/b.md", text: "t", bytes: 1, done: false }]);
  assert.deepEqual(liveFiles('{"files":[{"path":"skills/a/SKILL.md","text":"x"},{"path":"skills/a/b'), [{ path: "skills/a/SKILL.md", text: "x", bytes: 1, done: true }]);
  assert.equal(liveFiles('{"description":"the files [one"'), null);
  assert.equal(liveFiles('{"selection":["S1"],"note":"files"'), null);
  assert.deepEqual(
    liveFiles('\n  ```json\n{"files":[{"path":"skills/a/SKILL.md","text":"ok"}]}\n```'),
    [{ path: "skills/a/SKILL.md", text: "ok", bytes: 2, done: true }],
    "leading whitespace before a fenced JSON reply is skipped",
  );
});
