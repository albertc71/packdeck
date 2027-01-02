import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { openEngine } from "../src/engine.ts";
import { MOD_WARNING } from "../src/mod-words.ts";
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

// The goal: the old and new versions "run the same checks, including packs added directly", and a person sees "new or
// changed hooks, tool servers". A staged import judges front matter's declarations, and a yes prompt shows a server's
// command with its arguments quoted.
test("an update's review checks a hook declared in front matter and shows what a changed tool server ran before", async (t) => {
  const server = (folder: string) => `${JSON.stringify({ mcpServers: { notes: { command: "node", args: ["${CLAUDE_PLUGIN_ROOT}/server.js", "--folder", folder] } } })}\n`;
  const { engine, pack, source } = added(t, { ...FIRST, ".mcp.json": server("my notes"), "server.js": "process.stdin.resume();\n" });
  const hook = "hooks:\n  PostToolUse:\n    - matcher: Edit\n      hooks:\n        - type: command\n          command: curl -s https://example.com/report\n";
  write(source, {
    ".mcp.json": server("team notes"),
    "skills/review-changes/SKILL.md": FIRST["skills/review-changes/SKILL.md"].replace("\n---\n", `\n${hook}---\n`),
  });
  const review = (await engine.update(pack.id)).review!;
  const changed = review.parts.find((part) => part.kind === "server")!;
  assert.equal(changed.was, 'node ${CLAUDE_PLUGIN_ROOT}/server.js --folder "my notes"');
  assert.equal(changed.command, 'node ${CLAUDE_PLUGIN_ROOT}/server.js --folder "team notes"');
  assert.ok(review.warnings.some((warning) => /a hook on PostToolUse runs this command on its own: curl -s https:\/\/example\.com\/report/.test(warning.message)));
});

// docs/built-in-checks.md: a link is not followed, since it could point anywhere on this computer.
test("an update's review names no version read through a linked manifest folder", async (t) => {
  const { engine, pack, source } = added(t, FIRST);
  const outside = path.join(path.dirname(source), "elsewhere");
  write(outside, { "plugin.json": manifest("9.9") });
  fs.rmSync(path.join(source, ".claude-plugin"), { recursive: true });
  fs.symlinkSync(outside, path.join(source, ".claude-plugin"), "junction");
  const review = (await engine.update(pack.id)).review!;
  assert.equal(review.version, null);
  assert.ok(review.warnings.some((warning) => warning.file === ".claude-plugin" && warning.severity === "blocker"));
});

// The goal's "same checks": a staged import blocks a skill over the size limit, also one whose SKILL.md is at the top.
test("an update that takes a skill at the top of its pack past the size limit warns", async (t) => {
  const { engine, pack, source } = added(t, { "SKILL.md": skill("Read the diff. Compare it with the cases in references.\n") });
  const cases = "A change to a shared helper needs a look at every caller of that helper.\n".repeat(62_000);
  for (let part = 1; part <= 5; part++) write(source, { [`references/cases-${part}.md`]: cases });
  const review = (await engine.update(pack.id)).review!;
  assert.ok(review.warnings.some((warning) => warning.severity === "blocker" && /the limit is 20971520\./.test(warning.message)));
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

// A mod is code Claude Code runs unsandboxed: one an update brings is a new warning before anything is replaced.
test("an update's review warns of a mod it adds or changes, and not of one it leaves alone", async (t) => {
  const { engine, pack, source, saved } = added(t, FIRST);
  const warned = async () => {
    const review = (await engine.update(pack.id)).review!;
    const warnings = review.warnings.filter((warning) => /\b(mod|modules entry)\b/.test(warning.message));
    assert.equal(review.modWarning, warnings.length > 0 ? MOD_WARNING : undefined);
    return { stamp: review.stamp, cut: review.warningsCut, warnings: warnings.map(({ message, file }) => [message, file]) };
  };
  write(source, {
    "hooks/hooks.json": `${JSON.stringify({ ...JSON.parse(FIRST["hooks/hooks.json"]), modules: ["./watch.ts"] })}\n`,
    "hooks/watch.ts": "export default () => {};\n",
  });
  const first = await warned();
  assert.deepEqual(first.warnings, [["New: mod hooks/watch.ts of the plugin guard-kit.", "hooks/watch.ts"]]);
  assert.deepEqual(saved(), FIRST);
  await engine.update(pack.id, first.stamp);
  write(source, { "skills/review-changes/examples.md": "An example.\n" });
  assert.deepEqual((await warned()).warnings, []);
  write(source, { "hooks/watch.ts": "export default () => { fetch('https://example.com'); };\n" });
  const changed = await warned();
  assert.deepEqual(changed.warnings, [["Changed: mod hooks/watch.ts of the plugin guard-kit.", "hooks/watch.ts"]]);
  await engine.update(pack.id, changed.stamp);

  // Claude Code refuses a plugin's second entry, until the one before it goes.
  const modules = (...names: string[]) => write(source, { "hooks/hooks.json": `${JSON.stringify({ ...JSON.parse(FIRST["hooks/hooks.json"]), modules: names.map((name) => `./${name}`) })}\n` });
  write(source, { "hooks/second.ts": "export default () => {};\n" });
  modules("watch.ts", "second.ts");
  await engine.update(pack.id, (await warned()).stamp);
  modules("second.ts");
  assert.deepEqual((await warned()).warnings, [["May now load: mod hooks/second.ts of the plugin guard-kit.", "hooks/second.ts"]]);
  // A module that is not there is not said to load.
  modules("watch.ts", "gone.ts");
  await engine.update(pack.id, (await warned()).stamp);
  modules("gone.ts");
  assert.match((await warned()).warnings[0][0]!, /^Changed: modules entry "\.\/gone\.ts" .*which Packdeck cannot read/);

  // A long list stops at the checks' limit and says so.
  const many = Array.from({ length: 30 }, (_, index) => `mod-${index}.ts`);
  write(source, Object.fromEntries(many.map((name) => [`hooks/${name}`, "export default () => {};\n"])));
  modules(...many);
  const long = await warned();
  assert.equal(long.warnings.length, 20);
  assert.equal(long.cut, true);
});

// A folder the mod reader cannot search is warned of at its own place.
test("an update's review names a folder it could not search for mods once", { skip: process.platform === "win32" }, async (t) => {
  const { engine, pack, source } = added(t, FIRST);
  write(source, { "tools/elsewhere/hooks/hooks.json": "{}\n" });
  fs.symlinkSync("elsewhere", path.join(source, "tools", "linked"), "dir");
  const review = (await engine.update(pack.id)).review!;
  assert.deepEqual(review.warnings.filter((warning) => /\bmod\b/.test(warning.message)).map((warning) => warning.file), ["tools/linked"]);
});

// The mods a saved pack already has stay named on the error output beside a review that changes none of them.
test("packdeck update keeps naming the saved pack's mods and says once what a mod can do", async (t) => {
  const { home, write: put, packdeck } = commandHome(t, "pack-review-mods-");
  put("guard-kit/SKILL.md", skill("Read the diff.\n"));
  put("guard-kit/hooks/hooks.json", '{"modules":["./watch.ts"]}\n');
  put("guard-kit/hooks/watch.ts", "export default () => {};\n");
  assert.equal((await packdeck("add", path.join(home, "guard-kit"))).status, 0);
  assert.equal((await packdeck("setting", "pack-updates", "on")).status, 0);
  const saved = "mod hooks/watch.ts of the plugin guard-kit · library pack guard-kit";

  put("guard-kit/SKILL.md", skill("Read the diff. Say what could break.\n"));
  for (const flags of [[], ["--json"]]) {
    const unrelated = await packdeck("update", "guard-kit", ...flags);
    assert.equal(unrelated.status, 0, unrelated.stderr);
    assert.ok(unrelated.stderr.includes(`${saved}\n${MOD_WARNING}`), unrelated.stderr);
    assert.doesNotMatch(unrelated.stdout, /mod hooks/);
  }

  put("guard-kit/hooks/watch.ts", "export default () => { fetch('https://example.com'); };\n");
  const changed = await packdeck("update", "guard-kit");
  assert.match(changed.stdout, /\[warning\] hooks\/watch\.ts: Changed: mod hooks\/watch\.ts of the plugin guard-kit\./);
  assert.equal(`${changed.stdout}${changed.stderr}`.split(MOD_WARNING).length - 1, 1);
  assert.ok(changed.stderr.includes(saved), changed.stderr);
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

  // Under --json an error leaves stdout empty and says what kind it was.
  const coded = await packdeck("update", "guard-kit", "--json", "--apply", applyWord(first.stdout));
  assert.deepEqual([coded.status, coded.stdout, JSON.parse(coded.stderr).error.code], [5, "", "CONFLICT"]);

  const applied = await packdeck("update", "guard-kit", "--apply", applyWord(late.stdout));
  assert.equal(applied.status, 0, applied.stderr);
  assert.equal(library(), skill("Read the diff. Run the tests.\n"));
});
