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
