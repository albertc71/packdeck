import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { openEngine } from "../src/engine.ts";
import { ORGANIZER_LIMITS, organizerRequest } from "../src/organizer.ts";

test("Organizer reads each skill file only once to build its bounded request and audit", async (t) => {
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
  const request = await organizerRequest(root, [{ key: "release:notes", name: "release-notes", harnesses: [], directory, tags: [] }]);
  assert.equal(bytes, Object.values(files).reduce((sum, text) => sum + Buffer.byteLength(text), 0));
  assert.equal(request.unaudited, 0);
  assert.match(request.prompt.text, /Summarize changes in a release\./);
  assert.doesNotMatch(request.prompt.text, /Read the log after the last tag|Put fixes and features/);
});

// The link is above the skill folder: checking only the skill leaf would accept it.
test("Organizer omits a skill under a linked parent without reading its files", async (t) => {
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
  const request = await organizerRequest(root, [{ key: "release:notes", name: "notes", harnesses: [], directory, boundary, tags: [] }]);
  assert.deepEqual([request.skills, request.omitted, request.unaudited], [0, 1, 1]);
  assert.doesNotMatch(request.prompt.text, /A skill in a different library/);
  assert.equal(read.mock.callCount(), 0);
});

function library(t: import("node:test").TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-inventory-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const home = path.join(root, "library");
  const codex = path.join(root, "codex");
  const claude = path.join(root, "claude");
  const local = path.join(codex, "skills");
  const other = path.join(claude, "skills");
  const engine = openEngine({ home, homes: {
    packdeck: home, claude, codex, gemini: path.join(root, "gemini"), grok: path.join(root, "grok"),
    skillRoots: [{ id: "codex", path: local }, { id: "claude", path: other }],
  }, allowRoots: [root], registerWithCli: false, accountsHome: path.join(root, "accounts"), agy: () => null });
  return { engine, local, other };
}

const writeSkill = (root: string, folder: string, text: string) => {
  const directory = path.join(root, folder);
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(directory, "SKILL.md"), text);
};

test("Organizer keeps both file-heavy skills taggable in separate batches and audits both together", async (t) => {
  const { engine, local, other } = library(t);
  const text = "---\nname: release-checklist\ndescription: Review a release candidate.\n---\n\nCompare the changelog and distribution artifacts.\n";
  for (const outlet of [local, other]) {
    writeSkill(outlet, "release-checklist", text);
    const skill = path.join(outlet, "release-checklist");
    // Empty archive directories count toward publication work without adding files to the duplicate fingerprint.
    for (let release = 0; release < ORGANIZER_LIMITS.inventoryEntries / 2; release++) fs.mkdirSync(path.join(skill, `release-${release}`));
  }
  const first = await engine.organizerRequest();
  assert.equal(first.pages, 2);
  const second = await engine.organizerRequest(1);
  assert.deepEqual([first.keys, second.keys], [["installed:claude:release-checklist"], ["installed:codex:release-checklist"]]);
  assert.deepEqual(first.audit.duplicates.map(({ keys }) => keys), [[...first.keys, ...second.keys]]);
  assert.deepEqual(second.audit, first.audit);
});

// The two outbound previews use the same canonical metadata as the Skills view.
test("Ask and Organizer read a complete long skill header, and local audit groups by its canonical name", async (t) => {
  const { engine, local, other } = library(t);
  const metadata = "---\nname: release-notes\ndescription: Draft accurate release summaries.\n";
  const heading = `${metadata}notes: |\n${"  Keep user-facing changes separate from internal refactors.\n".repeat(180)}---\n`;
  writeSkill(local, "personal-release", `${heading}\nRead the most recent release tag.\n`);
  writeSkill(other, "release-checklist", `${metadata}---\n\nReview the release checklist.\n`);
  assert.equal(engine.installed().find((item) => item.relativePath === "personal-release")?.name, "release-notes");
  const ask = await engine.converseRequest({ conversation: null, text: "Which skills can help write releases?", library: true });
  assert.match(ask.prompt.text, /^release-notes: Draft accurate release summaries\./m);
  assert.doesNotMatch(ask.prompt.text, /^personal-release:/m);
  assert.equal(ask.targets.find(({ key }) => key === "installed:codex:personal-release")?.name, "release-notes");
  const shown = await engine.organizerRequest();
  assert.doesNotMatch(shown.prompt.text, /personal-release|Read the most recent release tag/);
  assert.equal(shown.prompt.text.match(/"name":"release-notes"/g)?.length, 2);
  assert.equal(shown.prompt.text.match(/"description":"Draft accurate release summaries\."/g)?.length, 2);
  assert.deepEqual(shown.audit.drift.map(({ keys }) => keys.sort()), [["installed:claude:release-checklist", "installed:codex:personal-release"]]);
});

// The approved offline audit keeps checking the rest of the library when an installed root is incomplete.
test("a deep installed root does not block an unrelated attachment or the remaining audit", async (t) => {
  const { engine, local, other } = library(t);
  fs.mkdirSync(path.join(local, ...Array.from({ length: 26 }, (_, index) => `group-${index}`)), { recursive: true });
  const text = "---\nname: review-release\ndescription: Review the release checklist.\n---\n\nCheck the published changelog.\n";
  writeSkill(other, "release-checklist", text);
  writeSkill(other, "second-copy", text);
  const attach = await engine.converseRequest({ conversation: null, text: "How does this skill review a release?", library: false, attachment: "installed:claude:release-checklist" });
  assert.match(attach.prompt.text, /Check the published changelog\./);
  assert.deepEqual(attach.shared.map(({ path }) => path), ["SKILL.md"]);
  assert.equal(attach.library, 0);
  const shown = await engine.organizerRequest();
  assert.deepEqual(shown.incompleteRoots, ["codex"]);
  assert.deepEqual(shown.audit.duplicates.map(({ keys }) => keys.sort()), [["installed:claude:release-checklist", "installed:claude:second-copy"]]);
});

// Entry limits protect the scan even when a crowded directory contains no skills at all.
test("an installed root past the entry limit is reported without skipping the next root", async (t) => {
  const { engine, local, other } = library(t);
  fs.mkdirSync(local, { recursive: true });
  for (let entry = 0; entry <= 20_000; entry++) fs.closeSync(fs.openSync(path.join(local, `index-${entry}.md`), "wx"));
  const text = "---\nname: release-checklist\ndescription: Check a release candidate.\n---\n\nVerify the changelog and distribution artifacts.\n";
  writeSkill(other, "release-checklist", text);
  writeSkill(other, "release-checklist-backup", text);
  const shown = await engine.organizerRequest();
  assert.deepEqual(shown.incompleteRoots, ["codex"]);
  assert.deepEqual(shown.keys, ["installed:claude:release-checklist", "installed:claude:release-checklist-backup"]);
  assert.deepEqual(shown.audit.duplicates.map(({ keys }) => keys), [shown.keys]);
});
