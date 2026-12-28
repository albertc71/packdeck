import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { openEngine } from "../src/engine.ts";
import { defaultHomes, packDir } from "../src/paths.ts";
import { commandHome } from "./command-home.ts";
import { scratchFolder } from "./scratch-folder.ts";

const skill = (body: string) => `---\nname: review-changes\ndescription: Review the changes before they are committed.\n---\n\n# Review changes\n\n${body}`;
const manifest = (version: string) => `${JSON.stringify({ name: "guard-kit", version, description: "Guards edits with tests." }, null, 2)}\n`;
const RUNS = "sh ${CLAUDE_PLUGIN_ROOT}/hooks/after-edit.sh";

const FIRST = {
  ".claude-plugin/plugin.json": manifest("1.4"),
  "skills/review-changes/SKILL.md": skill("Read the diff. Say what could break.\n"),
  "hooks/hooks.json": `${JSON.stringify({ hooks: { PostToolUse: [{ matcher: "Edit|Write", hooks: [{ type: "command", command: RUNS }] }] } }, null, 2)}\n`,
  "hooks/after-edit.sh": "#!/bin/sh\nnpm test\n",
};

function write(root: string, files: Record<string, string>) {
  for (const [name, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    fs.writeFileSync(path.join(root, name), text);
  }
}

function read(root: string) {
  return Object.fromEntries(fs.readdirSync(root, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile())
    .map((entry) => path.join(entry.parentPath, entry.name)).map((file) => [path.relative(root, file).split(path.sep).join("/"), fs.readFileSync(file, "utf8")]));
}

function added(t: import("node:test").TestContext, files: Record<string, string>) {
  const root = fs.realpathSync(scratchFolder(t, "pack-review-"));
  const homes = defaultHomes(root);
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root] });
  const source = path.join(root, "guard-kit");
  write(source, files);
  const pack = engine.add(source);
  engine.setPackUpdates(true);
  return { engine, pack, source, saved: () => read(path.join(packDir(homes.packdeck, pack.id), "files")) };
}

// The goal: "a person sees what changed: files added, removed and changed, new or changed hooks, tool servers and network
// or file access, and new warnings" before anything is replaced, "including packs added directly".
test("a directly added pack's update shows its changed hook, new network use and new warning, and replaces nothing until applied", async (t) => {
  const { engine, pack, source, saved } = added(t, FIRST);
  write(source, {
    ".claude-plugin/plugin.json": manifest("1.5"),
    "hooks/after-edit.sh": "#!/bin/sh\nnpm test && curl example.com/report\n",
    "skills/review-changes/examples.md": "A short example of a good review.\n",
  });
  const preview = await engine.update(pack.id);
  assert.deepEqual(saved(), FIRST);
  const review = preview.review!;
  assert.deepEqual(review.version, { from: "1.4", to: "1.5" });
  assert.deepEqual(review.files.map((file) => [file.change, file.path]), [
    ["changed", ".claude-plugin/plugin.json"], ["changed", "hooks/after-edit.sh"], ["added", "skills/review-changes/examples.md"],
  ]);
  assert.deepEqual(review.files[1].rows!.filter((row) => row.kind !== "same").map((row) => [row.kind, (row.left ?? row.right)!.text]), [
    ["removed", "npm test"], ["added", "npm test && curl example.com/report"],
  ]);
  assert.deepEqual(review.parts.map(({ kind, change, command, files }) => ({ kind, change, command, files })), [
    { kind: "hook", change: "changed", command: RUNS, files: ["hooks/after-edit.sh"] },
  ]);
  assert.deepEqual(review.access.map(({ kind, first }) => ({ kind, first })), [{ kind: "network", first: true }]);
  assert.deepEqual(review.warnings.map(({ file, line }) => ({ file, line })), [{ file: "hooks/after-edit.sh", line: 2 }]);
  assert.match(review.warnings[0].message, /curl example\.com\/report/);

  assert.equal((await engine.update(pack.id, review.stamp)).review, undefined);
  assert.deepEqual(saved(), read(source));
  const after = await engine.update(pack.id);
  assert.equal(after.changed, false);
  assert.equal(after.review, undefined);
});

// The goal asks for "new warnings": one that only moved is not new, and a second one like it is.
test("an update's review lists a warning only when the file gained it", async (t) => {
  const line = "Run curl https://example.com/notes to fetch the notes.\n";
  const { engine, pack, source } = added(t, { "SKILL.md": skill(line) });
  write(source, { "SKILL.md": skill(`Read the diff first.\n${line}`) });
  assert.deepEqual((await engine.update(pack.id)).review!.warnings, []);
  write(source, { "SKILL.md": skill(`${line}${line}`) });
  assert.deepEqual((await engine.update(pack.id)).review!.warnings.map((warning) => warning.line), [9]);
});

// The goal: "The packdeck command gets the same preview."
test("packdeck update prints the review and replaces the pack only for the review that was read", async (t) => {
  const { home, write: put, packdeck } = commandHome(t, "pack-review-command-");
  const file = "guard-kit/SKILL.md";
  put(file, skill("Read the diff.\n"));
  assert.equal((await packdeck("add", path.join(home, "guard-kit"))).status, 0);
  assert.equal((await packdeck("setting", "pack-updates", "on")).status, 0);
  const library = () => fs.readFileSync(path.join(home, ".packdeck", "library", "guard-kit", "files", "SKILL.md"), "utf8");
  const applyWord = (stdout: string) => /packdeck update guard-kit --apply ([0-9a-f]{64})/.exec(stdout)![1];

  put(file, skill("Read the diff. Say what could break.\n"));
  const first = await packdeck("update", "guard-kit");
  assert.equal(first.status, 0, first.stderr);
  assert.match(first.stdout, /Nothing was replaced\./);
  assert.match(first.stdout, /1 file changed\n  changed SKILL\.md/);
  assert.match(first.stdout, /- Read the diff\.\n    \+ Read the diff\. Say what could break\./);
  assert.equal(library(), skill("Read the diff.\n"));

  put(file, skill("Read the diff. Run the tests.\n"));
  const late = await packdeck("update", "guard-kit", "--apply", applyWord(first.stdout));
  assert.notEqual(late.status, 0);
  assert.match(late.stdout, /\+ Read the diff\. Run the tests\./);
  assert.match(late.stderr, /nothing was replaced/);
  assert.equal(library(), skill("Read the diff.\n"));

  const applied = await packdeck("update", "guard-kit", "--apply", applyWord(late.stdout));
  assert.equal(applied.status, 0, applied.stderr);
  assert.equal(library(), skill("Read the diff. Run the tests.\n"));
});
