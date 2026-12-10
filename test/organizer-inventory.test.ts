import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { organizerRequest } from "../src/organizer.ts";

// PACK-85 review: one verified read supplies the shown description, fingerprint and exact local revision.
test("Organizer reads each skill file only once to build its request and audit", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-inventory-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const directory = path.join(root, "release-notes");
  fs.mkdirSync(directory);
  const files = {
    "SKILL.md": "---\nname: release-notes\ndescription: Summarize changes in a release.\n---\n\nRead the log after the last tag.\n",
    "format.md": "# Release note format\n\nPut fixes and features under separate headings.\n",
  };
  for (const [file, text] of Object.entries(files)) fs.writeFileSync(path.join(directory, file), text);
  const read = fs.readSync;
  let bytes = 0;
  t.mock.method(fs, "readSync", (...args: Parameters<typeof read>) => {
    const count = Reflect.apply(read, fs, args) as number;
    bytes += count;
    return count;
  });
  const request = organizerRequest(root, [{ key: "release:notes", name: "release-notes", harnesses: [], directory, tags: [] }]);
  assert.equal(bytes, Object.values(files).reduce((sum, text) => sum + Buffer.byteLength(text), 0));
  assert.equal(request.unaudited, 0);
  assert.match(request.prompt.text, /Summarize changes in a release\./);
  assert.doesNotMatch(request.prompt.text, /Read the log after the last tag|Put fixes and features/);
});

// PACK-85 review: an Organizer row must not read a skill reached through a link from its library or harness root.
test("Organizer omits a skill under a linked parent without reading its files", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-inventory-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const boundary = path.join(root, "library");
  const outside = path.join(root, "outside");
  fs.mkdirSync(boundary);
  fs.mkdirSync(path.join(outside, "notes"), { recursive: true });
  fs.writeFileSync(path.join(outside, "notes", "SKILL.md"), "---\nname: notes\ndescription: A skill in a different library.\n---\n\nSummarize release changes.\n");
  fs.symlinkSync(outside, path.join(boundary, "pack"), "junction");
  const read = t.mock.method(fs, "readSync");
  const directory = path.join(boundary, "pack", "notes");
  const request = organizerRequest(root, [{ key: "release:notes", name: "notes", harnesses: [], directory, boundary, tags: [] }]);
  assert.deepEqual([request.skills, request.omitted, request.unaudited], [0, 1, 1]);
  assert.doesNotMatch(request.prompt.text, /A skill in a different library/);
  assert.equal(read.mock.callCount(), 0);
});
