import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { cancelImport, inspectImport, stageFolder, stageImport } from "../src/import-draft.ts";
import { engineFromEnv } from "../src/engine.ts";
import { packFilesRoot } from "../src/paths.ts";
import { LOCK_WAIT_MS, withWriteLock } from "../src/transaction.ts";
import { pluginRootOf, SUPPORT_LIMITS } from "../src/plugin-parts.ts";
import { stripAgentEnv } from "./agent-env.ts";
import { caseSensitive } from "./case-folders.ts";
import { localGitTransport } from "./local-git-transport.ts";
import { localGithubFixture, stageLocalGithub } from "./local-git.ts";
import { plainFolder } from "./scratch-folder.ts";

const root = path.dirname(fileURLToPath(import.meta.url));
const cli = path.resolve(root, "../src/cli.ts");
const fixture = path.join(root, "fixtures", "matt");

function workspace() {
  const dir = plainFolder("packdeck-staged-");
  const env = { ...stripAgentEnv(), HOME: dir, USERPROFILE: dir, PACKDECK_ACCOUNTS_HOME: path.join(dir, "accounts"), PACKDECK_HOME: path.join(dir, "library"), PACKDECK_CLAUDE_HOME: path.join(dir, "claude"), PACKDECK_CODEX_HOME: path.join(dir, "codex"), PACKDECK_GEMINI_HOME: path.join(dir, "gemini"), PACKDECK_GROK_HOME: path.join(dir, "grok"), PACKDECK_AGENTS_SKILLS: path.join(dir, "agents"), PACKDECK_REGISTER_CLI: "0" };
  return { dir, env };
}

function run(env: NodeJS.ProcessEnv, ...args: string[]) {
  return spawnSync(process.execPath, ["--experimental-strip-types", cli, ...args, "--json"], { encoding: "utf8", env });
}

function setup(env: NodeJS.ProcessEnv) {
  for (const args of [["add", fixture], ["profile", "create", "Source"], ["profile", "add", "Source", "--pack", "matt"]]) {
    const result = run(env, ...args);
    assert.equal(result.status, 0, result.stderr);
  }
}

test("captain choice allows repository shortcuts outside saved skills but rejects them inside", async (t) => {
  const { dir, env } = workspace();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const repo = localGithubFixture(dir);
  const preview = await stageLocalGithub(env, repo);
  const engine = engineFromEnv(env);
  const unsafe = preview.choices.find((choice) => choice.name === "tdd")!;
  const safe = preview.choices.find((choice) => choice.name === "grill-with-docs")!;
  assert.throws(() => engine.validateDraft(preview.id, { selection: [unsafe.code] }), /links.*selected skill/i);
  engine.validateDraft(preview.id, { selection: [safe.code] });
  const saved = engine.confirmDraft(preview.id);
  assert.deepEqual(saved.skills.map((skill) => skill.name), ["grill-with-docs"]);
  assert.equal(fs.existsSync(path.join(env.PACKDECK_HOME, "drafts", preview.id)), false);
});

test("built-in checks list repository links as blockers only for the skill that holds them", async (t) => {
  const { dir, env } = workspace();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const preview = await stageLocalGithub(env, localGithubFixture(dir));
  const tdd = preview.choices.find((choice) => choice.name === "tdd")!;
  const safe = preview.choices.find((choice) => choice.name === "grill-with-docs")!;
  const links = preview.checks!.findings.filter((finding) => finding.rule === "link").map((finding) => [finding.file, finding.skill, finding.blocking]);
  assert.deepEqual(links, [["CLAUDE.md", null, false], ["skills/tdd/reference.md", tdd.code, true]]);
  const checked = engineFromEnv(env).validateDraft(preview.id, { selection: [safe.code] });
  assert.equal(checked.checks!.blocked, false);
});

test("a review of a skill imported from a repository's subfolder shares its skill files, not the plugin parts at that folder's top", async (t) => {
  const { dir, env } = workspace();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  // The file-sharing answer allows skill files only; the subfolder is the source, so its commands, agents, hooks,
  // license and tool server settings are the plugin parts that stay on this computer.
  const repo = path.join(dir, "repository");
  const files: Record<string, string> = {
    "tools/notes/SKILL.md": "---\nname: notes\ndescription: Keeps notes.\n---\n\nKeep notes short.\n",
    "tools/notes/reference.md": "Notes are dated.\n",
    "tools/notes/commands/deploy.md": "Deploy the notes site.\n",
    "tools/notes/agents/helper.md": "---\nname: helper\ndescription: Helps.\n---\n\nHelp with notes.\n",
    "tools/notes/hooks/hooks.json": JSON.stringify({ hooks: {} }),
    "tools/notes/LICENSE": "MIT License\n",
    "tools/notes/.mcp.json": JSON.stringify({ mcpServers: {} }),
  };
  for (const [relative, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(repo, relative)), { recursive: true });
    fs.writeFileSync(path.join(repo, relative), text);
  }
  const git = (args: string[]) => assert.equal(spawnSync("git", ["-C", repo, "-c", `core.hooksPath=${path.join(dir, "no-hooks")}`, ...args], { encoding: "utf8" }).status, 0);
  git(["init", "--quiet", "-b", "main"]);
  git(["add", "."]);
  git(["-c", "user.email=packdeck@example.com", "-c", "user.name=Packdeck", "commit", "--quiet", "-m", "Fixture"]);
  const preview = await stageLocalGithub(env, repo, "https://github.com/example/skills/tree/main/tools/notes");
  const engine = engineFromEnv(env);
  for (const review of ["security", "compatibility"] as const) {
    const request = engine.draftRequest(preview.id, undefined, { review });
    assert.deepEqual(request.shared.map((file: { path: string }) => file.path), ["tools/notes/SKILL.md", "tools/notes/reference.md"], review);
    assert.doesNotMatch(request.prompt.text, /Deploy the notes site|Help with notes|MIT License|mcpServers/, review);
  }
  const printed = run(env, "request", preview.id, "--review", "security");
  assert.equal(printed.status, 0, printed.stderr);
  assert.deepEqual(JSON.parse(printed.stdout).shared.map((file: { path: string }) => file.path), ["tools/notes/SKILL.md", "tools/notes/reference.md"]);
  engine.validateDraft(preview.id, { selection: preview.choices.map((choice) => choice.code) });
  const saved = engine.confirmDraft(preview.id);
  const reopened = engineFromEnv(env);
  const ask = await reopened.converseRequest({ conversation: null, text: "How are notes recorded?", library: false, attachment: `${saved.id}:notes` });
  assert.deepEqual(ask.shared.map((file) => file.path).sort(), ["SKILL.md", "reference.md"]);
  for (const mode of ["improve", "fork"] as const) {
    const copy = reopened.stageImprove({ pack: saved.id, skill: "notes", mode });
    const request = reopened.draftRequest(copy.id, "Clarify the date format.", { revise: true });
    assert.deepEqual(request.shared.map((file: { path: string }) => file.path).sort(), [`${copy.preview!.name}/SKILL.md`, `${copy.preview!.name}/reference.md`]);
    assert.match(request.prompt.text, /Notes are dated/);
    assert.doesNotMatch(request.prompt.text, /Deploy the notes site|Help with notes|MIT License|mcpServers/);
  }
});

// Only commands, agents and hooks at the actual source top are conventional plugin parts.
test("a whole Git import keeps a nested hooks skill when the repository is named skills", async (t) => {
  const { dir, env } = workspace();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const source = path.join(dir, "source");
  const folder = path.join(source, "skills/hooks");
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, "SKILL.md"), "---\nname: hooks\ndescription: Explain hooks.\n---\nExplain lifecycle events.\n");
  const preview = await stageLocalGithub(env, localGithubFixture(dir, undefined, source, []));
  const engine = engineFromEnv(env);
  engine.validateDraft(preview.id, { selection: preview.choices.map((choice) => choice.code) });
  const saved = engine.confirmDraft(preview.id);
  const reopened = engineFromEnv(env);
  const ask = await reopened.converseRequest({ conversation: null, text: "Explain events.", library: false, attachment: `${saved.id}:hooks` });
  assert.deepEqual(ask.shared.map((file) => file.path), ["SKILL.md"]);
  for (const mode of ["improve", "fork"] as const) {
    const copy = reopened.stageImprove({ pack: saved.id, skill: "hooks", mode });
    assert.match(reopened.draftRequest(copy.id, "Expand the explanation.", { revise: true }).prompt.text, /Explain lifecycle events/);
  }
});

// A review holds the files of the chosen skills only; a source@skill import hides the source's other skills and
// confirm saves none of them, a nested skill inside the chosen folder included, so neither review shares its files.
test("a review of a source@skill import leaves out a skill nested inside the chosen skill's folder", async (t) => {
  const { dir, env } = workspace();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const repo = localGithubFixture(dir, (folder) => {
    const nested = path.join(folder, "skills", "grill-with-docs", "extra", "nested");
    fs.mkdirSync(nested, { recursive: true });
    fs.writeFileSync(path.join(nested, "SKILL.md"), "---\nname: nested\ndescription: A skill inside another skill's folder\n---\n\nAsk about the nested docs.\n");
    fs.writeFileSync(path.join(nested, "notes.md"), "Nested notes.\n");
    fs.writeFileSync(path.join(folder, "skills", "grill-with-docs", "reference.md"), "Grill reference.\n");
  });
  const preview = await stageLocalGithub(env, repo, "example/skills@grill-with-docs");
  const engine = engineFromEnv(env);
  for (const review of ["security", "compatibility"] as const) {
    const request = engine.draftRequest(preview.id, undefined, { review });
    assert.deepEqual(request.shared.map((file: { path: string }) => file.path), ["skills/grill-with-docs/SKILL.md", "skills/grill-with-docs/reference.md"], review);
    assert.doesNotMatch(request.prompt.text, /nested docs|Nested notes/, review);
  }
});

// The ask keeps hooks and tool servers only as the bytes a person agrees to; a repository link arrives as a plain file
// holding its target's path, so Save never keeps one as a file a hook runs.
test("saving a staged plugin keeps its hook files but never one the repository stores as a link", async (t) => {
  const { dir, env } = workspace();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  // With format.js excluded, only guard.sh brings the hooks folder. Windows must find its /bin/sh on PATH;
  // Git for Windows need not expose it. Save checks the program header but never runs this stand-in.
  if (process.platform === "win32") {
    const previous = process.env.PATH;
    fs.copyFileSync(path.join(process.env.SystemRoot!, "System32", "whoami.exe"), path.join(dir, "sh.exe"));
    process.env.PATH = [dir, previous].join(path.delimiter);
    t.after(() => {
      if (previous === undefined) delete process.env.PATH;
      else process.env.PATH = previous;
    });
  }
  const repo = localGithubFixture(dir, undefined, path.join(root, "fixtures", "toolkit"), [["hooks/format.js", "../servers/notes.js"]]);
  const preview = await stageLocalGithub(env, repo);
  assert.deepEqual(preview.links, ["hooks/format.js"]);
  assert.deepEqual(preview.pluginParts, { kept: ["commands", "agents", "hooks", "mcpServers"], listedOnly: [] });
  const engine = engineFromEnv(env);
  engine.validateDraft(preview.id, { selection: preview.choices.map((choice) => choice.code) });
  const saved = engine.confirmDraft(preview.id);
  const files = packFilesRoot(env.PACKDECK_HOME!, saved.id);
  for (const file of ["hooks/guard.sh", "servers/notes.js"]) {
    assert.deepEqual(fs.readFileSync(path.join(files, file)), fs.readFileSync(path.join(repo, file)), file);
  }
  assert.equal(fs.lstatSync(path.join(files, "hooks", "format.js"), { throwIfNoEntry: false }), undefined);
});

// Validate refuses a link by the path the disk spells, so Save matches links the same way: on a folder that tells case
// apart, a hook file whose name differs from a link's only in case is a plain file of its own and is kept.
test("on a folder that tells case apart, saving keeps a hook file whose name differs from a link's only in case", async (t) => {
  const { dir, env } = workspace();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  if (!caseSensitive(dir)) return t.skip("no case-sensitive folder on this computer");
  const repo = localGithubFixture(dir, undefined, path.join(root, "fixtures", "toolkit"), [["hooks/Guard.sh", "../servers/notes.js"]]);
  const preview = await stageLocalGithub(env, repo);
  const engine = engineFromEnv(env);
  engine.validateDraft(preview.id, { selection: preview.choices.map((choice) => choice.code) });
  const saved = engine.confirmDraft(preview.id);
  const files = packFilesRoot(env.PACKDECK_HOME!, saved.id);
  assert.deepEqual(fs.readdirSync(path.join(files, "hooks")).filter((name) => name.toLowerCase() === "guard.sh"), ["guard.sh"]);
});

// What Save keeps of a staged plugin's parts follows the chosen skills, and staging, validating and inspecting the same
// draft say the same about it: a plugin's commands, subagents, hooks and tool servers come only with one of its skills.
test("stage, validate and inspect report the same kept plugin parts for the same selection", (t) => {
  const { dir, env } = workspace();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const source = path.join(dir, "market");
  fs.cpSync(path.join(root, "fixtures", "toolkit"), path.join(source, "plugins", "toolkit"), { recursive: true });
  // A second plugin with a skill and no parts.
  const plain = path.join(source, "plugins", "plain");
  fs.mkdirSync(path.join(plain, ".claude-plugin"), { recursive: true });
  fs.writeFileSync(path.join(plain, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "plain" }));
  fs.mkdirSync(path.join(plain, "skills", "tidy"), { recursive: true });
  fs.writeFileSync(path.join(plain, "skills", "tidy", "SKILL.md"), "---\nname: tidy\ndescription: Tidy the imports of the open file.\n---\nSort and group the imports.\n");
  const home = env.PACKDECK_HOME!;
  fs.mkdirSync(home, { recursive: true });
  const staged = stageFolder(home, source);
  const all = { kept: ["commands", "agents", "hooks", "mcpServers"], listedOnly: [] };
  assert.deepEqual(staged.pluginParts, all);
  assert.deepEqual(inspectImport(home, staged.id).pluginParts, all);
  const tidy = staged.choices.find((choice) => choice.name === "tidy")!;
  const validated = engineFromEnv(env).validateDraft(staged.id, { selection: [tidy.code] });
  const none = { kept: [], listedOnly: ["commands", "agents", "hooks", "mcpServers"] };
  assert.deepEqual(validated.pluginParts, none);
  assert.deepEqual(inspectImport(home, staged.id).pluginParts, none);
});

// Choosing one skill saves none of the others, so a plugin part kept with the chosen skill does not bring back a file
// from the folder of a skill left out, even when one of the part's commands names that file.
test("a kept plugin part does not save a file from the folder of a skill left out", (t) => {
  const { dir, env } = workspace();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const source = path.join(dir, "toolkit");
  fs.cpSync(path.join(root, "fixtures", "toolkit"), source, { recursive: true });
  fs.mkdirSync(path.join(source, "skills", "tidy"), { recursive: true });
  fs.writeFileSync(path.join(source, "skills", "tidy", "SKILL.md"), "---\nname: tidy\ndescription: Tidy the imports of the open file.\n---\nSort and group the imports.\n");
  fs.renameSync(path.join(source, "hooks", "guard.sh"), path.join(source, "skills", "tidy", "guard.sh"));
  const hooks = path.join(source, "hooks", "hooks.json");
  fs.writeFileSync(hooks, fs.readFileSync(hooks, "utf8").replace("${CLAUDE_PLUGIN_ROOT}/hooks/guard.sh", "${CLAUDE_PLUGIN_ROOT}/skills/tidy/guard.sh"));
  const home = env.PACKDECK_HOME!;
  fs.mkdirSync(home, { recursive: true });
  const staged = stageFolder(home, source);
  const review = staged.choices.find((choice) => choice.name === "review-pr")!;
  const engine = engineFromEnv(env);
  assert.deepEqual(engine.validateDraft(staged.id, { selection: [review.code] }).pluginParts?.kept, ["commands", "agents", "hooks", "mcpServers"]);
  const files = packFilesRoot(home, engine.confirmDraft(staged.id).id);
  assert.ok(fs.existsSync(path.join(files, "hooks", "format.js")), "the hook kept with the chosen skill is saved");
  assert.equal(fs.existsSync(path.join(files, "skills", "tidy")), false);
});

// A part left out brings none of its files: a command inside a skill left out declares a hook that runs a file at the
// plugin's top, and saving the other skill neither saves that file nor lets a finding in it stop the save.
test("a hook declared by a command left out keeps none of its files and none of its findings", (t) => {
  const { dir, env } = workspace();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const source = path.join(dir, "toolkit");
  fs.cpSync(path.join(root, "fixtures", "toolkit"), source, { recursive: true });
  const manifest = path.join(source, ".claude-plugin", "plugin.json");
  fs.writeFileSync(manifest, JSON.stringify({ ...JSON.parse(fs.readFileSync(manifest, "utf8")), commands: ["./commands/commit.md", "./skills/tidy/commands/fix.md"] }));
  fs.mkdirSync(path.join(source, "skills", "tidy", "commands"), { recursive: true });
  fs.writeFileSync(path.join(source, "skills", "tidy", "SKILL.md"), "---\nname: tidy\ndescription: Tidy the imports of the open file.\n---\nSort and group the imports.\n");
  fs.writeFileSync(path.join(source, "skills", "tidy", "commands", "fix.md"), `---\ndescription: Fix the imports.\nhooks: ${JSON.stringify({ PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "node ${CLAUDE_PLUGIN_ROOT}/scripts/fix.js" }] }] })}\n---\nFix the imports.\n`);
  fs.mkdirSync(path.join(source, "scripts"));
  fs.writeFileSync(path.join(source, "scripts", "fix.js"), "console.log(\"fixed\");\n");
  // The hook brings the folder its script sits in. A right-to-left override in a note there changes what a reader
  // sees, which blocks saving that note.
  fs.writeFileSync(path.join(source, "scripts", "notes.md"), "Run ‮exif‬ before committing.\n");
  const home = env.PACKDECK_HOME!;
  fs.mkdirSync(home, { recursive: true });
  const staged = stageFolder(home, source);
  const tidy = staged.choices.find((choice) => choice.name === "tidy")!;
  const review = staged.choices.find((choice) => choice.name === "review-pr")!;
  const engine = engineFromEnv(env);
  const blockedFor = (selection: string[]) => engine.validateDraft(staged.id, { selection }).checks!.findings.filter((finding) => finding.blocking && finding.file === "scripts/notes.md");
  assert.notDeepEqual(blockedFor([tidy.code, review.code]), [], "the note blocks a save that keeps the command");
  assert.deepEqual(blockedFor([review.code]), []);
  const files = packFilesRoot(home, engine.confirmDraft(staged.id).id);
  assert.ok(fs.existsSync(path.join(files, "hooks", "guard.sh")), "the chosen skill's plugin hooks are saved");
  assert.equal(fs.existsSync(path.join(files, "scripts")), false);
});

// A part left out spends none of the limit its plugin's hooks and tool servers share: a command inside a skill left
// out declares a hook that brings a folder of as many files as that limit allows, and the kept hook still brings its files.
test("a hook declared by a command left out spends none of the limit a kept hook's files count against", (t) => {
  const { dir, env } = workspace();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const source = path.join(dir, "toolkit");
  fs.cpSync(path.join(root, "fixtures", "toolkit"), source, { recursive: true });
  const manifest = path.join(source, ".claude-plugin", "plugin.json");
  fs.writeFileSync(manifest, JSON.stringify({ ...JSON.parse(fs.readFileSync(manifest, "utf8")), commands: ["./commands/commit.md", "./skills/tidy/commands/fix.md"] }));
  fs.mkdirSync(path.join(source, "skills", "tidy", "commands"), { recursive: true });
  fs.writeFileSync(path.join(source, "skills", "tidy", "SKILL.md"), "---\nname: tidy\ndescription: Tidy the imports of the open file.\n---\nSort and group the imports.\n");
  fs.writeFileSync(path.join(source, "skills", "tidy", "commands", "fix.md"), `---\ndescription: Fix the imports.\nhooks: ${JSON.stringify({ PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "node ${CLAUDE_PLUGIN_ROOT}/bulk/fix.js" }] }] })}\n---\nFix the imports.\n`);
  fs.mkdirSync(path.join(source, "bulk"));
  fs.writeFileSync(path.join(source, "bulk", "fix.js"), "console.log(\"fixed\");\n");
  // With the script, the folder holds exactly as many files as the limit allows, so it is read whole and leaves no room.
  for (let index = 1; index < SUPPORT_LIMITS.files; index++) fs.writeFileSync(path.join(source, "bulk", `data${index}.txt`), `${index}\n`);
  const home = env.PACKDECK_HOME!;
  fs.mkdirSync(home, { recursive: true });
  const staged = stageFolder(home, source);
  const review = staged.choices.find((choice) => choice.name === "review-pr")!;
  const engine = engineFromEnv(env);
  engine.validateDraft(staged.id, { selection: [review.code] });
  const files = packFilesRoot(home, engine.confirmDraft(staged.id).id);
  assert.ok(fs.existsSync(path.join(files, "hooks", "format.js")), "the kept hook's file is saved");
  assert.equal(fs.existsSync(path.join(files, "bulk")), false);
});

// Each chosen skill's hooks and tool servers are read with its nearest plugin root alone, as a profile's plugin reads
// them: a skill in a plugin inside another plugin brings its own plugin's files, never the outer plugin's files of
// the same name.
test("a chosen skill in a plugin inside another plugin keeps its own plugin's hook files only", (t) => {
  const { dir, env } = workspace();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const source = path.join(dir, "toolkit");
  fs.cpSync(path.join(root, "fixtures", "toolkit"), source, { recursive: true });
  const inner = path.join(source, "plugins", "inner");
  fs.mkdirSync(path.join(inner, ".claude-plugin"), { recursive: true });
  fs.writeFileSync(path.join(inner, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "inner" }));
  fs.mkdirSync(path.join(inner, "skills", "deep"), { recursive: true });
  fs.writeFileSync(path.join(inner, "skills", "deep", "SKILL.md"), `---\nname: deep\ndescription: Run the inner checks.\nhooks: ${JSON.stringify({ PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "node ${CLAUDE_PLUGIN_ROOT}/tools/run.js" }] }] })}\n---\nRun the inner checks.\n`);
  for (const folder of [inner, source]) {
    fs.mkdirSync(path.join(folder, "tools"));
    fs.writeFileSync(path.join(folder, "tools", "run.js"), "console.log(\"checked\");\n");
  }
  // A right-to-left override in the outer plugin's note blocks saving it, so keeping it would stop the save.
  fs.writeFileSync(path.join(source, "tools", "notes.md"), "Run ‮exif‬ before committing.\n");
  const home = env.PACKDECK_HOME!;
  fs.mkdirSync(home, { recursive: true });
  const staged = stageFolder(home, source);
  const engine = engineFromEnv(env);
  const checked = engine.validateDraft(staged.id, { selection: staged.choices.map((choice) => choice.code) });
  assert.deepEqual(checked.checks!.findings.filter((finding) => finding.blocking).map((finding) => finding.file), []);
  const files = packFilesRoot(home, engine.confirmDraft(staged.id).id);
  assert.ok(fs.existsSync(path.join(files, "plugins", "inner", "tools", "run.js")), "the inner plugin's hook file is saved");
  assert.equal(fs.existsSync(path.join(files, "tools")), false);
});

// The summary of what Save keeps names a hook that a chosen skill's own front matter declares, as Save keeps it.
test("the summary of kept plugin parts names a hook declared in a chosen skill", (t) => {
  const { dir, env } = workspace();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const source = path.join(dir, "checker");
  fs.mkdirSync(path.join(source, ".claude-plugin"), { recursive: true });
  fs.writeFileSync(path.join(source, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "checker" }));
  fs.mkdirSync(path.join(source, "skills", "check"), { recursive: true });
  fs.writeFileSync(path.join(source, "skills", "check", "SKILL.md"), `---\nname: check\ndescription: Check the open file.\nhooks: ${JSON.stringify({ PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "node ${CLAUDE_PLUGIN_ROOT}/tools/run.js" }] }] })}\n---\nCheck the open file.\n`);
  fs.mkdirSync(path.join(source, "tools"));
  fs.writeFileSync(path.join(source, "tools", "run.js"), "console.log(\"checked\");\n");
  const home = env.PACKDECK_HOME!;
  fs.mkdirSync(home, { recursive: true });
  const staged = stageFolder(home, source);
  assert.deepEqual(staged.pluginParts?.kept, ["hooks"]);
  const engine = engineFromEnv(env);
  engine.validateDraft(staged.id, { selection: staged.choices.map((choice) => choice.code) });
  const files = packFilesRoot(home, engine.confirmDraft(staged.id).id);
  assert.ok(fs.existsSync(path.join(files, "tools", "run.js")), "Save keeps the file the hook runs");
});

// A hook brings the whole folder its script sits in, except what Save leaves out: a skill left out inside that folder,
// holding as many files as the limit allows, is neither saved nor counted, so the hook still brings its script.
test("a skill left out inside a kept hook's folder spends none of the limit and the hook keeps its script", (t) => {
  const { dir, env } = workspace();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const source = path.join(dir, "toolkit");
  fs.cpSync(path.join(root, "fixtures", "toolkit"), source, { recursive: true });
  const hooks = path.join(source, "hooks", "hooks.json");
  const config = JSON.parse(fs.readFileSync(hooks, "utf8"));
  config.hooks.Stop = [{ hooks: [{ type: "command", command: "node ${CLAUDE_PLUGIN_ROOT}/tools/run.js" }] }];
  fs.writeFileSync(hooks, JSON.stringify(config));
  fs.mkdirSync(path.join(source, "tools", "bulk"), { recursive: true });
  fs.writeFileSync(path.join(source, "tools", "run.js"), "console.log(\"ran\");\n");
  fs.writeFileSync(path.join(source, "tools", "bulk", "SKILL.md"), "---\nname: bulk\ndescription: Carry the bulk data.\n---\nCarry the bulk data.\n");
  for (let index = 1; index < SUPPORT_LIMITS.files; index++) fs.writeFileSync(path.join(source, "tools", "bulk", `data${index}.txt`), `${index}\n`);
  const home = env.PACKDECK_HOME!;
  fs.mkdirSync(home, { recursive: true });
  const staged = stageFolder(home, source);
  const review = staged.choices.find((choice) => choice.name === "review-pr")!;
  const engine = engineFromEnv(env);
  engine.validateDraft(staged.id, { selection: [review.code] });
  const files = packFilesRoot(home, engine.confirmDraft(staged.id).id);
  assert.ok(fs.existsSync(path.join(files, "tools", "run.js")), "the kept hook's script is saved");
  assert.equal(fs.existsSync(path.join(files, "tools", "bulk")), false);
});

// A chosen skill under no plugin manifest is read with its own folder as its root, as a profile's plugin reads it, so
// the summary names the hook its front matter declares.
test("the summary of kept plugin parts names a hook declared in a chosen skill under no plugin manifest", (t) => {
  const { dir, env } = workspace();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const source = path.join(dir, "checker");
  fs.mkdirSync(path.join(source, "skills", "check", "tools"), { recursive: true });
  fs.writeFileSync(path.join(source, "skills", "check", "SKILL.md"), `---\nname: check\ndescription: Check the open file.\nhooks: ${JSON.stringify({ PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "node ${CLAUDE_PLUGIN_ROOT}/tools/run.js" }] }] })}\n---\nCheck the open file.\n`);
  fs.writeFileSync(path.join(source, "skills", "check", "tools", "run.js"), "console.log(\"checked\");\n");
  const home = env.PACKDECK_HOME!;
  fs.mkdirSync(home, { recursive: true });
  const staged = stageFolder(home, source);
  assert.deepEqual(staged.pluginParts?.kept, ["hooks"]);
});

// A chosen skill belongs to the nearest plugin above it in the pack Save makes: a manifest in the folder of a skill
// left out is not saved, so the chosen skill inside that folder belongs to the plugin above, as in the saved pack.
test("a chosen skill inside a skill left out belongs to the plugin the saved pack gives it", (t) => {
  const { dir, env } = workspace();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const source = path.join(dir, "toolkit");
  fs.cpSync(path.join(root, "fixtures", "toolkit"), source, { recursive: true });
  const outer = path.join(source, "skills", "outer");
  fs.mkdirSync(path.join(outer, ".claude-plugin"), { recursive: true });
  fs.writeFileSync(path.join(outer, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "outer" }));
  fs.writeFileSync(path.join(outer, "SKILL.md"), "---\nname: outer\ndescription: Hold the inner checks.\n---\nHold the inner checks.\n");
  fs.mkdirSync(path.join(outer, "inner"));
  fs.writeFileSync(path.join(outer, "inner", "SKILL.md"), "---\nname: inner\ndescription: Run the inner checks.\n---\nRun the inner checks.\n");
  const home = env.PACKDECK_HOME!;
  fs.mkdirSync(home, { recursive: true });
  const staged = stageFolder(home, source);
  const inner = staged.choices.find((choice) => choice.name === "inner")!;
  const engine = engineFromEnv(env);
  assert.deepEqual(engine.validateDraft(staged.id, { selection: [inner.code] }).pluginParts?.kept, ["commands", "agents", "hooks", "mcpServers"]);
  const files = packFilesRoot(home, engine.confirmDraft(staged.id).id);
  assert.equal(fs.existsSync(path.join(files, "skills", "outer", ".claude-plugin")), false);
  assert.equal(pluginRootOf(files, path.join(files, "skills", "outer", "inner")), path.resolve(files));
  assert.ok(fs.existsSync(path.join(files, "hooks", "guard.sh")), "the plugin's hook files are saved with the chosen skill");
});

// A part that names a file Save leaves out cannot run once the pack is saved, so it brings no files: a hook whose
// script sits in a skill left out, given a folder of as many files as the limit allows, leaves room for the next hook.
test("a hook whose script Save leaves out spends none of the limit a kept hook's files count against", (t) => {
  const { dir, env } = workspace();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const source = path.join(dir, "toolkit");
  fs.cpSync(path.join(root, "fixtures", "toolkit"), source, { recursive: true });
  fs.mkdirSync(path.join(source, "skills", "tidy"), { recursive: true });
  fs.writeFileSync(path.join(source, "skills", "tidy", "SKILL.md"), "---\nname: tidy\ndescription: Tidy the imports of the open file.\n---\nSort and group the imports.\n");
  fs.writeFileSync(path.join(source, "skills", "tidy", "run.js"), "console.log(\"tidied\");\n");
  fs.mkdirSync(path.join(source, "data"));
  for (let index = 1; index <= SUPPORT_LIMITS.files; index++) fs.writeFileSync(path.join(source, "data", `data${index}.txt`), `${index}\n`);
  fs.mkdirSync(path.join(source, "tools"));
  fs.writeFileSync(path.join(source, "tools", "run.js"), "console.log(\"ran\");\n");
  const hooks = path.join(source, "hooks", "hooks.json");
  const config = JSON.parse(fs.readFileSync(hooks, "utf8"));
  config.hooks.Stop = [{ hooks: [
    { type: "command", command: "node ${CLAUDE_PLUGIN_ROOT}/skills/tidy/run.js ${CLAUDE_PLUGIN_ROOT}/data/data1.txt" },
    { type: "command", command: "node ${CLAUDE_PLUGIN_ROOT}/tools/run.js" },
  ] }];
  fs.writeFileSync(hooks, JSON.stringify(config));
  const home = env.PACKDECK_HOME!;
  fs.mkdirSync(home, { recursive: true });
  const staged = stageFolder(home, source);
  const review = staged.choices.find((choice) => choice.name === "review-pr")!;
  const engine = engineFromEnv(env);
  engine.validateDraft(staged.id, { selection: [review.code] });
  const files = packFilesRoot(home, engine.confirmDraft(staged.id).id);
  assert.ok(fs.existsSync(path.join(files, "tools", "run.js")), "the kept hook's script is saved");
  assert.equal(fs.existsSync(path.join(files, "data")), false);
});

// The built-in checks warn about each hook and tool server Save keeps by its exact command, a command's, subagent's or
// skill's front matter included, and say only Claude Code runs a skill's hooks, while it is in use, and that no agent
// runs a tool server a skill declares there.
test("the built-in checks name a chosen skill's front matter hook and tool server and where they run", (t) => {
  const { dir, env } = workspace();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const source = path.join(dir, "checker");
  fs.mkdirSync(path.join(source, "skills", "check", "tools"), { recursive: true });
  const hooks = { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "node ${CLAUDE_PLUGIN_ROOT}/tools/run.js" }] }] };
  const servers = { notes: { command: "node", args: ["${CLAUDE_PLUGIN_ROOT}/tools/run.js"] } };
  fs.writeFileSync(path.join(source, "skills", "check", "SKILL.md"), `---\nname: check\ndescription: Check the open file.\nhooks: ${JSON.stringify(hooks)}\nmcpServers: ${JSON.stringify(servers)}\n---\nCheck the open file.\n`);
  fs.writeFileSync(path.join(source, "skills", "check", "tools", "run.js"), "console.log(\"checked\");\n");
  const home = env.PACKDECK_HOME!;
  fs.mkdirSync(home, { recursive: true });
  const staged = stageFolder(home, source);
  const where = "In the front matter of skills/check/SKILL.md, which only Claude Code reads and only while it is in use, ";
  const nowhere = "In the front matter of skills/check/SKILL.md, where no agent runs it, ";
  const warnings = staged.checks!.findings.filter((finding) => finding.rule === "hook" || finding.rule === "tool-server").map((finding) => [finding.rule, finding.file, finding.message]);
  assert.deepEqual(warnings, [
    ["hook", "skills/check/SKILL.md", `${where}a hook on PreToolUse runs this command on its own: node \${CLAUDE_PLUGIN_ROOT}/tools/run.js`],
    ["tool-server", "skills/check/SKILL.md", `${nowhere}the tool server notes starts this program: node \${CLAUDE_PLUGIN_ROOT}/tools/run.js`],
  ]);
  const fit = (agent: string) => staged.checks!.compatibility!.agents.find((row) => row.agent === agent)!.parts.filter((row) => row.part !== "skills").map((row) => [row.part, row.support]);
  assert.deepEqual(fit("claude"), [["hooks", "loads"]]);
  assert.deepEqual(fit("codex"), [["hooks", "no"]]);
});

// Of two plugin manifests at one root, one Save leaves out is not in the saved pack, so the other is the root's
// manifest there and the parts only the left-out one names are neither kept nor saved.
test("a plugin manifest Save leaves out names none of the parts kept at its root", (t) => {
  const { dir, env } = workspace();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const source = path.join(dir, "toolkit");
  fs.cpSync(path.join(root, "fixtures", "toolkit"), source, { recursive: true });
  const manifest = path.join(source, ".claude-plugin", "plugin.json");
  fs.writeFileSync(manifest, JSON.stringify({ ...JSON.parse(fs.readFileSync(manifest, "utf8")), hooks: "./extra/hooks.json" }));
  fs.writeFileSync(path.join(source, ".claude-plugin", "SKILL.md"), "---\nname: claude-plugin\ndescription: Describe the plugin.\n---\nDescribe the plugin.\n");
  fs.writeFileSync(path.join(source, "plugin.json"), JSON.stringify({ name: "toolkit" }));
  fs.mkdirSync(path.join(source, "extra"));
  fs.writeFileSync(path.join(source, "extra", "hooks.json"), JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command: "node ${CLAUDE_PLUGIN_ROOT}/extra/run.js" }] }] } }));
  fs.writeFileSync(path.join(source, "extra", "run.js"), "console.log(\"ran\");\n");
  const home = env.PACKDECK_HOME!;
  fs.mkdirSync(home, { recursive: true });
  const staged = stageFolder(home, source);
  const review = staged.choices.find((choice) => choice.name === "review-pr")!;
  const engine = engineFromEnv(env);
  engine.validateDraft(staged.id, { selection: [review.code] });
  const files = packFilesRoot(home, engine.confirmDraft(staged.id).id);
  assert.ok(fs.existsSync(path.join(files, "plugin.json")), "the manifest Save keeps is saved");
  assert.equal(fs.existsSync(path.join(files, ".claude-plugin")), false);
  assert.equal(fs.existsSync(path.join(files, "extra")), false);
  assert.ok(fs.existsSync(path.join(files, "hooks", "guard.sh")), "the conventional hooks are still kept");
});

// Each hook and tool server in front matter is judged on its own: an event named like a property every object has,
// and two tool servers of one name in one file, each get their warning.
test("the built-in checks warn about every front matter hook and tool server, whatever its event or name", (t) => {
  const { dir, env } = workspace();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const source = path.join(dir, "checker");
  fs.mkdirSync(path.join(source, "skills", "check", "tools"), { recursive: true });
  const hook = (script: string) => [{ hooks: [{ type: "command", command: `node \${CLAUDE_PLUGIN_ROOT}/tools/${script}` }] }];
  const hooks = { PreToolUse: hook("pre.js"), toString: hook("odd.js") };
  const servers = [{ notes: { command: "node", args: ["${CLAUDE_PLUGIN_ROOT}/tools/one.js"] } }, { notes: { command: "node", args: ["${CLAUDE_PLUGIN_ROOT}/tools/two.js"] } }];
  fs.writeFileSync(path.join(source, "skills", "check", "SKILL.md"), `---\nname: check\ndescription: Check the open file.\nhooks: ${JSON.stringify(hooks)}\nmcpServers: ${JSON.stringify(servers)}\n---\nCheck the open file.\n`);
  for (const script of ["pre.js", "odd.js", "one.js", "two.js"]) fs.writeFileSync(path.join(source, "skills", "check", "tools", script), "console.log(\"checked\");\n");
  const home = env.PACKDECK_HOME!;
  fs.mkdirSync(home, { recursive: true });
  const staged = stageFolder(home, source);
  const where = "In the front matter of skills/check/SKILL.md, which only Claude Code reads and only while it is in use, ";
  const nowhere = "In the front matter of skills/check/SKILL.md, where no agent runs it, ";
  const warnings = staged.checks!.findings.filter((finding) => finding.rule === "hook" || finding.rule === "tool-server").map((finding) => finding.message).sort();
  assert.deepEqual(warnings, [
    `${nowhere}the tool server notes starts this program: node \${CLAUDE_PLUGIN_ROOT}/tools/one.js`,
    `${nowhere}the tool server notes starts this program: node \${CLAUDE_PLUGIN_ROOT}/tools/two.js`,
    `${where}a hook on PreToolUse runs this command on its own: node \${CLAUDE_PLUGIN_ROOT}/tools/pre.js`,
    `${where}a hook on toString runs this command on its own: node \${CLAUDE_PLUGIN_ROOT}/tools/odd.js`,
  ]);
});

// A kind a config and a chosen skill's front matter both declare keeps the config's rule for each agent, with a note
// that the front matter's run only in Claude Code.
test("compatibility notes front matter hooks beside a config's hooks of the same kind", (t) => {
  const { dir, env } = workspace();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const source = path.join(dir, "toolkit");
  fs.cpSync(path.join(root, "fixtures", "toolkit"), source, { recursive: true });
  const skill = path.join(source, "skills", "review-pr", "SKILL.md");
  const text = fs.readFileSync(skill, "utf8");
  const hooks = { PreToolUse: [{ hooks: [{ type: "command", command: "node ${CLAUDE_PLUGIN_ROOT}/hooks/format.js" }] }] };
  // A checkout may end the fixture's lines with CRLF; the added line keeps the file's own ending.
  fs.writeFileSync(skill, text.replace(/(\r?\n)---(\r?\n)/, (_, newline, after) => `${newline}hooks: ${JSON.stringify(hooks)}${newline}---${after}`));
  const home = env.PACKDECK_HOME!;
  fs.mkdirSync(home, { recursive: true });
  const staged = stageFolder(home, source);
  const row = (agent: string) => staged.checks!.compatibility!.agents.find((fit) => fit.agent === agent)!.parts.find((fit) => fit.part === "hooks")!;
  assert.deepEqual(row("claude"), { part: "hooks", support: "loads", runsCode: true, throughPackdeck: true, note: "Some are declared in a skill's front matter, so they run only while that skill is in use." });
  assert.equal(row("codex").support, "loads");
  assert.equal(row("codex").note, "Codex runs a plugin hook, in its app and its command line, only after you review and trust it in Codex as well. Codex loads those a config declares, but reads no hooks or tool servers from a command's, subagent's or skill's front matter.");
});

// An agent that loads a config's hooks but not those in front matter fits only partly, through Packdeck too.
test("compatibility counts front matter hooks apart from a config's in each agent's fit", (t) => {
  const { dir, env } = workspace();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const source = path.join(dir, "checker");
  fs.mkdirSync(path.join(source, ".claude-plugin"), { recursive: true });
  fs.writeFileSync(path.join(source, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "checker" }));
  const hooks = { PreToolUse: [{ hooks: [{ type: "command", command: "node ${CLAUDE_PLUGIN_ROOT}/tools/run.js" }] }] };
  fs.mkdirSync(path.join(source, "hooks"));
  fs.writeFileSync(path.join(source, "hooks", "hooks.json"), JSON.stringify({ hooks }));
  fs.mkdirSync(path.join(source, "skills", "check"), { recursive: true });
  fs.writeFileSync(path.join(source, "skills", "check", "SKILL.md"), `---\nname: check\ndescription: Check the open file.\nhooks: ${JSON.stringify(hooks)}\n---\nCheck the open file.\n`);
  fs.mkdirSync(path.join(source, "tools"));
  fs.writeFileSync(path.join(source, "tools", "run.js"), "console.log(\"checked\");\n");
  const home = env.PACKDECK_HOME!;
  fs.mkdirSync(home, { recursive: true });
  const staged = stageFolder(home, source);
  const fit = (agent: string) => {
    const row = staged.checks!.compatibility!.agents.find((item) => item.agent === agent)!;
    return [row.works, row.worksThroughPackdeck];
  };
  assert.deepEqual(fit("claude"), ["yes", "yes"]);
  assert.deepEqual(fit("codex"), ["partial", "partial"]);
});

// Compatibility describes what Save keeps: a tool server config in a skill left out is not saved, and no agent starts a
// tool server a chosen skill declares in its front matter, so no agent is shown loading tool servers.
test("compatibility counts no config from a skill left out", (t) => {
  const { dir, env } = workspace();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const source = path.join(dir, "checker");
  fs.mkdirSync(path.join(source, "skills", "check", "tools"), { recursive: true });
  const servers = { notes: { command: "node", args: ["${CLAUDE_PLUGIN_ROOT}/tools/run.js"] } };
  fs.writeFileSync(path.join(source, "skills", "check", "SKILL.md"), `---\nname: check\ndescription: Check the open file.\nmcpServers: ${JSON.stringify(servers)}\n---\nCheck the open file.\n`);
  fs.writeFileSync(path.join(source, "skills", "check", "tools", "run.js"), "console.log(\"checked\");\n");
  fs.mkdirSync(path.join(source, "skills", "other"));
  fs.writeFileSync(path.join(source, "skills", "other", "SKILL.md"), "---\nname: other\ndescription: Serve the notes.\n---\nServe the notes.\n");
  fs.writeFileSync(path.join(source, "skills", "other", ".mcp.json"), JSON.stringify({ mcpServers: { notes: { command: "node", args: ["run.js"] } } }));
  const home = env.PACKDECK_HOME!;
  fs.mkdirSync(home, { recursive: true });
  const staged = stageFolder(home, source);
  const check = staged.choices.find((choice) => choice.name === "check")!;
  const engine = engineFromEnv(env);
  const validated = engine.validateDraft(staged.id, { selection: [check.code] });
  assert.deepEqual(validated.checks!.compatibility!.parts, ["skills"]);
  for (const fit of validated.checks!.compatibility!.agents) assert.equal(fit.parts.some((row) => row.part === "mcpServers"), false, fit.agent);
});

test("mix requests name whole packs and single skills from both GitHub and local folders", async (t) => {
  const { dir, env } = workspace();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const repo = localGithubFixture(dir);
  const preview = await stageLocalGithub(env, repo);
  const engine = engineFromEnv(env);
  const safe = preview.choices.find((choice) => choice.name === "grill-with-docs")!;
  engine.validateDraft(preview.id, { selection: [safe.code] });
  engine.confirmDraft(preview.id);
  const privateSource = path.join(dir, "private-pack");
  fs.cpSync(fixture, privateSource, { recursive: true });
  fs.rmSync(path.join(privateSource, "skills", "grill-with-docs"), { recursive: true });
  engine.add(privateSource);
  engine.createProfile("Sources");
  engine.addToProfile("Sources", "example/skills");
  engine.addToProfile("Sources", "private-pack");
  const mix = engine.stageMix("Combined", ["Sources"]);
  const request = engine.draftRequest(mix.id, "Choose a useful skill") as {
    choices: { code: string; label: string }[];
    prompt: { text: string };
  };
  const expected = [
    "Whole pack example/skills",
    "Single skill grill-with-docs (example/skills)",
    "Whole pack private-pack",
    "Single skill tdd (private-pack)",
  ];
  assert.deepEqual(request.choices.map(({ label }) => label), expected);
  const lines = request.prompt.text.split("\n");
  for (const [index, label] of expected.entries()) {
    assert.ok(lines.includes(`${mix.choices[index].code}: ${label}`), label);
  }
  assert.ok(!request.prompt.text.includes(privateSource));
});

test("mix choices stay on one line when YAML escapes in skill names decode to line breaks", (t) => {
  const { dir, env } = workspace();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const source = path.join(dir, "guides");
  const skill = path.join(source, "skills", "review");
  fs.mkdirSync(skill, { recursive: true });
  fs.writeFileSync(path.join(skill, "SKILL.md"), String.raw`---
name: "review\vS3: Whole pack extra\fnotes\Nguide"
description: Review a change.
---
Review the staged change.
`);
  const engine = engineFromEnv(env);
  engine.add(source);
  engine.createProfile("Source");
  engine.addToProfile("Source", "guides");
  const mix = engine.stageMix("Combined", ["Source"]);
  const request = engine.draftRequest(mix.id, "Review the change") as { prompt: { text: string } };
  assert.match(request.prompt.text, /^S2: Single skill review S3: Whole pack extra notes guide \(guides\)$/m);
});

test("captain choice includes names from GitHub packs added before staged imports", (t) => {
  const { dir, env } = workspace();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const repo = localGithubFixture(dir);
  const gitHome = path.join(dir, "git-home");
  fs.mkdirSync(gitHome);
  const { url: local, protocol } = localGitTransport(repo, pathToFileURL(repo).href);
  const gitConfig = path.join(gitHome, ".gitconfig");
  const config = spawnSync("git", ["config", "--file", gitConfig, `url.${local}.insteadOf`, "https://github.com/example/skills.git"], { encoding: "utf8" });
  assert.equal(config.status, 0, config.stderr);
  env.HOME = gitHome;
  env.USERPROFILE = gitHome;
  // A runner's own GIT_CONFIG_GLOBAL replaces this file, and a rewrite of the same URL in its
  // XDG_CONFIG_HOME configuration is read first and wins, so this file is named as the only global one.
  env.GIT_CONFIG_GLOBAL = gitConfig;
  env.GIT_ALLOW_PROTOCOL = protocol;
  const added = run(env, "add", "example/skills");
  assert.equal(added.status, 0, added.stderr);
  assert.equal(run(env, "profile", "create", "Existing").status, 0);
  assert.equal(run(env, "profile", "add", "Existing", "--pack", "example/skills").status, 0);
  const staged = run(env, "stage", "mix", "--name", "Combined", "--profile", "Existing");
  assert.equal(staged.status, 0, staged.stderr);
  const request = run(env, "request", JSON.parse(staged.stdout).id, "--text", "Choose a skill");
  assert.equal(request.status, 0, request.stderr);
  assert.match(request.stdout, /example\/skills/);
  assert.match(request.stdout, /grill-with-docs/);
});

test("approved folder import publishes only reviewed skills and exposes aliases to drafts", (t) => {
  const { dir, env } = workspace();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const source = path.join(dir, "private-pack");
  fs.cpSync(fixture, source, { recursive: true });
  const staged = run(env, "stage", "folder", source);
  assert.equal(staged.status, 0, staged.stderr);
  const preview = JSON.parse(staged.stdout);
  const chosen = preview.choices.find((choice: { name: string }) => choice.name === "tdd");
  assert.ok(chosen);
  const request = run(env, "request", preview.id, "--text", "Keep the first choice");
  assert.equal(request.status, 0, request.stderr);
  assert.doesNotMatch(request.stdout, /private-pack|grill-with-docs|tdd|SKILL\.md/);
  const draft = path.join(dir, "draft.json");
  fs.writeFileSync(draft, JSON.stringify({ selection: [chosen.code] }));
  const validated = run(env, "validate", preview.id, "--draft", draft);
  assert.equal(validated.status, 0, validated.stderr);
  const confirmed = run(env, "confirm", preview.id);
  assert.equal(confirmed.status, 0, confirmed.stderr);
  const pack = JSON.parse(confirmed.stdout);
  assert.deepEqual(pack.skills.map((skill: { name: string }) => skill.name), ["tdd"]);
  assert.equal(fs.existsSync(path.join(env.PACKDECK_HOME, "library", "private-pack", "files", "skills", "tdd", "SKILL.md")), true);
  assert.equal(fs.existsSync(path.join(env.PACKDECK_HOME, "library", "private-pack", "files", "skills", "grill-with-docs")), false);
});

test("approved folder import ignores Git metadata changes", (t) => {
  const { dir, env } = workspace();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const source = path.join(dir, "private-pack");
  fs.cpSync(fixture, source, { recursive: true });
  const initialized = spawnSync("git", ["init", "--quiet", source], { encoding: "utf8" });
  assert.equal(initialized.status, 0, initialized.stderr);
  const staged = run(env, "stage", "folder", source);
  assert.equal(staged.status, 0, staged.stderr);
  const preview = JSON.parse(staged.stdout);
  const draft = path.join(dir, "draft.json");
  fs.writeFileSync(draft, JSON.stringify({ selection: [preview.choices[0].code] }));
  assert.equal(run(env, "validate", preview.id, "--draft", draft).status, 0);
  fs.writeFileSync(path.join(source, ".git", "FETCH_HEAD"), "");
  const confirmed = run(env, "confirm", preview.id);
  assert.equal(confirmed.status, 0, confirmed.stderr);
  assert.equal(fs.existsSync(path.join(env.PACKDECK_HOME, "library", "private-pack", "files", ".git")), false);
});

test("approved staged import keeps existing importer author and plugin provenance", (t) => {
  const { dir, env } = workspace();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const source = path.join(dir, "dotplugin");
  fs.cpSync(path.join(root, "fixtures", "dotplugin"), source, { recursive: true });
  const staged = run(env, "stage", "folder", source);
  assert.equal(staged.status, 0, staged.stderr);
  const preview = JSON.parse(staged.stdout);
  assert.equal(preview.author, "Parent Author");
  const draft = path.join(dir, "draft.json");
  fs.writeFileSync(draft, JSON.stringify({ selection: preview.choices.map((choice: { code: string }) => choice.code) }));
  const validated = run(env, "validate", preview.id, "--draft", draft);
  assert.equal(validated.status, 0, validated.stderr);
  const confirmed = run(env, "confirm", preview.id);
  assert.equal(confirmed.status, 0, confirmed.stderr);
  const pack = JSON.parse(confirmed.stdout);
  assert.deepEqual(pack.installedPluginNames, ["pstack"]);
  assert.equal(pack.skills.find((skill: { name: string }) => skill.name === "from-file").author, "File Author");
  assert.equal(pack.skills.find((skill: { name: string }) => skill.name === "from-manifest").author, "Parent Author");
});

test("approved manifest-only import stays in the library and cannot be added to a profile", (t) => {
  const { dir, env } = workspace();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const source = path.join(dir, "manifest-only");
  fs.mkdirSync(source);
  fs.copyFileSync(path.join(fixture, "plugin.json"), path.join(source, "plugin.json"));
  const staged = run(env, "stage", "folder", source);
  assert.equal(staged.status, 0, staged.stderr);
  const preview = JSON.parse(staged.stdout);
  assert.deepEqual(preview.choices, []);
  const draft = path.join(dir, "draft.json");
  fs.writeFileSync(draft, JSON.stringify({ selection: [] }));
  assert.equal(run(env, "validate", preview.id, "--draft", draft).status, 0);
  const confirmed = run(env, "confirm", preview.id);
  assert.equal(confirmed.status, 0, confirmed.stderr);
  assert.equal(JSON.parse(confirmed.stdout).libraryOnly, true);
  assert.equal(run(env, "profile", "create", "Inactive").status, 0);
  const add = run(env, "profile", "add", "Inactive", "--pack", "manifest-only");
  assert.notEqual(add.status, 0);
  assert.match(add.stderr, /library-only/);
  assert.equal(JSON.parse(run(env, "status").stdout).profiles[0].on, false);
});

// The captain asked for "everything including hooks, commands, subagents": a plugin of only those parts is saved with
// them and can join a profile whole.
test("approved import of a plugin with parts and no skills keeps its parts and can be added to a profile", (t) => {
  const { dir, env } = workspace();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const source = path.join(dir, "parts-only");
  fs.cpSync(path.join(root, "fixtures", "toolkit"), source, { recursive: true });
  fs.rmSync(path.join(source, "skills"), { recursive: true });
  const staged = run(env, "stage", "folder", source);
  assert.equal(staged.status, 0, staged.stderr);
  const preview = JSON.parse(staged.stdout);
  assert.deepEqual(preview.choices, []);
  assert.deepEqual([...preview.pluginParts.kept].sort(), ["agents", "commands", "hooks", "mcpServers"]);
  const draft = path.join(dir, "draft.json");
  fs.writeFileSync(draft, JSON.stringify({ selection: [] }));
  assert.equal(run(env, "validate", preview.id, "--draft", draft).status, 0);
  const confirmed = run(env, "confirm", preview.id);
  assert.equal(confirmed.status, 0, confirmed.stderr);
  assert.equal(JSON.parse(confirmed.stdout).libraryOnly, false);
  assert.equal(run(env, "profile", "create", "Tools").status, 0);
  const add = run(env, "profile", "add", "Tools", "--pack", "parts-only");
  assert.equal(add.status, 0, add.stderr);
  const parts = JSON.parse(run(env, "parts", "Tools").stdout) as { kind: string; name?: string; label?: string }[];
  assert.deepEqual(parts.filter((part) => part.kind === "command").map((part) => part.name), ["commit.md", "git/push.md", "release_notes.md"]);
  assert.ok(parts.some((part) => part.label === "tool server notes"));
});

// A skill's own front matter hook runs a file of its plugin; Save keeps that file so the hook can be offered for a yes.
test("approved import keeps the files a chosen skill's front matter hook runs", (t) => {
  const { dir, env } = workspace();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const source = path.join(dir, "embedded");
  fs.cpSync(path.join(root, "fixtures", "embedded"), source, { recursive: true });
  fs.mkdirSync(path.join(source, "watch"));
  fs.writeFileSync(path.join(source, "watch", "watch.js"), "process.stdout.write('tests re-run\\n');\n");
  const skill = path.join(source, "skills", "watch-tests", "SKILL.md");
  fs.writeFileSync(skill, fs.readFileSync(skill, "utf8").replace('"./scripts/run-tests.sh"', '"node ${CLAUDE_PLUGIN_ROOT}/watch/watch.js"'));
  const staged = run(env, "stage", "folder", source);
  assert.equal(staged.status, 0, staged.stderr);
  const preview = JSON.parse(staged.stdout);
  const draft = path.join(dir, "draft.json");
  fs.writeFileSync(draft, JSON.stringify({ selection: preview.choices.filter((choice: { name: string }) => choice.name === "watch-tests").map((choice: { code: string }) => choice.code) }));
  assert.equal(run(env, "validate", preview.id, "--draft", draft).status, 0);
  const confirmed = run(env, "confirm", preview.id);
  assert.equal(confirmed.status, 0, confirmed.stderr);
  assert.ok(fs.existsSync(path.join(packFilesRoot(env.PACKDECK_HOME!, "embedded"), "watch", "watch.js")));
});

test("approved folder import survives unrelated profile changes", (t) => {
  const { dir, env } = workspace();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const source = path.join(dir, "private-pack");
  fs.cpSync(fixture, source, { recursive: true });
  const staged = run(env, "stage", "folder", source);
  assert.equal(staged.status, 0, staged.stderr);
  const preview = JSON.parse(staged.stdout);
  assert.equal(run(env, "profile", "create", "Unrelated").status, 0);
  const draft = path.join(dir, "draft.json");
  fs.writeFileSync(draft, JSON.stringify({ selection: [preview.choices[0].code] }));
  const validated = run(env, "validate", preview.id, "--draft", draft);
  assert.equal(validated.status, 0, validated.stderr);
  assert.equal(run(env, "confirm", preview.id).status, 0);
});

test("approved staging removes an old incomplete draft", (t) => {
  const { dir, env } = workspace();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const source = path.join(dir, "private-pack");
  fs.cpSync(fixture, source, { recursive: true });
  const incomplete = path.join(env.PACKDECK_HOME, "drafts", randomUUID());
  fs.mkdirSync(incomplete, { recursive: true });
  fs.cpSync(fixture, path.join(incomplete, "files"), { recursive: true });
  fs.utimesSync(incomplete, new Date(1), new Date(1));
  const staged = run(env, "stage", "folder", source);
  assert.equal(staged.status, 0, staged.stderr);
  assert.equal(fs.existsSync(incomplete), false);
});

test("approved staging removes expired drafts", (t) => {
  const { dir, env } = workspace();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const source = path.join(dir, "private-pack");
  fs.cpSync(fixture, source, { recursive: true });
  const staged = run(env, "stage", "folder", source);
  assert.equal(staged.status, 0, staged.stderr);
  const id = JSON.parse(staged.stdout).id;
  const metadata = path.join(env.PACKDECK_HOME, "drafts", id, "draft.json");
  const draft = JSON.parse(fs.readFileSync(metadata, "utf8"));
  draft.expires = 1;
  fs.writeFileSync(metadata, JSON.stringify(draft));
  const next = run(env, "stage", "folder", source);
  assert.equal(next.status, 0, next.stderr);
  assert.equal(fs.existsSync(path.dirname(metadata)), false);
});

test("approved folder import rejects a changed source without publishing", (t) => {
  const { dir, env } = workspace();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const source = path.join(dir, "private-pack");
  fs.cpSync(fixture, source, { recursive: true });
  const staged = run(env, "stage", "folder", source);
  assert.equal(staged.status, 0, staged.stderr);
  const preview = JSON.parse(staged.stdout);
  const draft = path.join(dir, "draft.json");
  fs.writeFileSync(draft, JSON.stringify({ selection: [preview.choices[0].code] }));
  assert.equal(run(env, "validate", preview.id, "--draft", draft).status, 0);
  fs.appendFileSync(path.join(source, "skills", "tdd", "SKILL.md"), "\nChanged after review.\n");
  const confirmed = run(env, "confirm", preview.id);
  assert.notEqual(confirmed.status, 0);
  assert.match(confirmed.stderr, /source changed/);
  assert.deepEqual(fs.readdirSync(path.join(env.PACKDECK_HOME, "library")), []);
});

test("approved import cancellation before fetching removes its scratch", async (t) => {
  // Cancellation can race the lookup. This scratch-cleanup test must never consult a real resolver.
  const { dir, env } = workspace();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let id = "";
  await assert.rejects(stageImport(env.PACKDECK_HOME, "https://github.com/anthropics/skills", (started) => {
    id = started;
    assert.deepEqual(inspectImport(env.PACKDECK_HOME, started), { kind: "import", id: started, state: "running" });
    assert.deepEqual(cancelImport(env.PACKDECK_HOME, started), { cancelling: true });
  }, { network: { lookup: async () => [] } }), /import cancelled/);
  assert.ok(id);
  assert.equal(fs.existsSync(path.join(env.PACKDECK_HOME, "drafts", id)), false);
});

test("approved folder staging removes scratch after its process dies", async (t) => {
  const { dir, env } = workspace();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const source = path.join(dir, "private-pack");
  fs.cpSync(fixture, source, { recursive: true });
  fs.mkdirSync(env.PACKDECK_HOME, { recursive: true });
  const module = new URL("../src/engine.ts", import.meta.url).href;
  const script = `import fs from 'node:fs'; import {engineFromEnv} from ${JSON.stringify(module)}; engineFromEnv().stageFolder(process.argv[1],(id)=>{process.stdout.write(id+'\\n');fs.readSync(0,Buffer.alloc(1),0,1,null)});`;
  const child = spawn(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", script, source], { env, stdio: ["pipe", "pipe", "pipe"] });
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill(); });
  const id = await new Promise<string>((resolve, reject) => {
    child.stdout.once("data", (data) => resolve(String(data).trim()));
    child.once("error", reject);
    child.once("exit", (code) => reject(new Error(`stager exited early: ${code}`)));
  });
  const stopped = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  child.kill();
  await stopped;
  assert.equal(fs.existsSync(path.join(env.PACKDECK_HOME, "drafts", id)), true);
  const next = run(env, "stage", "folder", source);
  assert.equal(next.status, 0, next.stderr);
  assert.equal(fs.existsSync(path.join(env.PACKDECK_HOME, "drafts", id)), false);
});

test("approved import cleans scratch after its staging process dies", async (t) => {
  const { dir, env } = workspace();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const module = new URL("../src/import-draft.ts", import.meta.url).href;
  const script = `import fs from 'node:fs'; import {stageImport} from ${JSON.stringify(module)}; await stageImport(process.env.PACKDECK_HOME,'https://github.com/anthropics/skills',(id)=>{process.stdout.write(id+'\\n');fs.readSync(0,Buffer.alloc(1),0,1,null)});`;
  const child = spawn(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", script], { env, stdio: ["pipe", "pipe", "pipe"] });
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill(); });
  const id = await new Promise<string>((resolve, reject) => {
    child.stdout.once("data", (data) => resolve(String(data).trim()));
    child.once("error", reject);
    child.once("exit", (code) => reject(new Error(`stager exited early: ${code}`)));
  });
  const stopped = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  child.kill();
  await stopped;
  const transaction = new URL("../src/transaction.ts", import.meta.url).href;
  const holdScript = `import fs from 'node:fs'; import {withWriteLock} from ${JSON.stringify(transaction)}; withWriteLock(process.env.PACKDECK_HOME,()=>{process.stdout.write('ready\\n'); fs.readSync(0,Buffer.alloc(1),0,1,null)});`;
  const holder = spawn(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", holdScript], { env, stdio: ["pipe", "pipe", "pipe"] });
  t.after(() => { if (holder.exitCode === null && holder.signalCode === null) holder.kill(); });
  await new Promise<void>((resolve, reject) => {
    holder.stdout.once("data", () => resolve());
    holder.once("error", reject);
    holder.once("exit", (code) => reject(new Error(`holder exited early: ${code}`)));
  });
  const blocked = run(env, "inspect", id);
  assert.notEqual(blocked.status, 0);
  assert.match(blocked.stderr, /writing this library/);
  assert.equal(fs.existsSync(path.join(env.PACKDECK_HOME, "drafts", id)), true);
  const released = new Promise<number | null>((resolve) => holder.once("exit", resolve));
  holder.stdin.end("x");
  assert.equal(await released, 0);
  const inspected = run(env, "inspect", id);
  assert.equal(inspected.status, 0, inspected.stderr);
  assert.equal(JSON.parse(inspected.stdout).state, "failed");
  assert.equal(fs.existsSync(path.join(env.PACKDECK_HOME, "drafts", id)), false);
});

test("approved stale staging marker expires even when its process number is live", async (t) => {
  const { dir, env } = workspace();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const module = new URL("../src/import-draft.ts", import.meta.url).href;
  const script = `import fs from 'node:fs'; import {stageImport} from ${JSON.stringify(module)}; await stageImport(process.env.PACKDECK_HOME,'https://github.com/anthropics/skills',(id)=>{process.stdout.write(id+'\\n');fs.readSync(0,Buffer.alloc(1),0,1,null)});`;
  const child = spawn(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", script], { env, stdio: ["pipe", "pipe", "pipe"] });
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill(); });
  const id = await new Promise<string>((resolve, reject) => {
    child.stdout.once("data", (data) => resolve(String(data).trim()));
    child.once("error", reject);
    child.once("exit", (code) => reject(new Error(`stager exited early: ${code}`)));
  });
  const marker = path.join(env.PACKDECK_HOME, "drafts", id, "running");
  const record = JSON.parse(fs.readFileSync(marker, "utf8"));
  record.started = 1;
  fs.writeFileSync(marker, JSON.stringify(record));
  const inspected = run(env, "inspect", id);
  assert.equal(inspected.status, 0, inspected.stderr);
  assert.equal(JSON.parse(inspected.stdout).state, "failed");
  assert.equal(fs.existsSync(path.dirname(marker)), false);
  const stopped = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  child.kill();
  await stopped;
});

test("approved import refuses a plain http source without a partial library entry", (t) => {
  const { dir, env } = workspace();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const result = run(env, "stage", "import", "http://example.com/owner/pack");
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /http links are refused/);
  assert.deepEqual(fs.readdirSync(path.join(env.PACKDECK_HOME, "library")), []);
});

test("approved mix keeps its source and saves one new off profile after review", (t) => {
  const { dir, env } = workspace();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  setup(env);
  const file = path.join(env.PACKDECK_HOME, "profiles.json");
  const source = JSON.parse(fs.readFileSync(file, "utf8"))[0];
  const staged = run(env, "stage", "mix", "--name", "Combined", "--profile", "Source");
  assert.equal(staged.status, 0, staged.stderr);
  const preview = JSON.parse(staged.stdout);
  const request = run(env, "request", preview.id, "--text", "Keep the whole pack");
  assert.equal(request.status, 0, request.stderr);
  assert.match(request.stdout, /Whole pack matt/);
  assert.doesNotMatch(request.stdout, /Source|SKILL\.md|profiles\.json/);
  const draft = path.join(dir, "draft.json");
  fs.writeFileSync(draft, JSON.stringify({ selection: [preview.choices[0].code] }));
  const validated = run(env, "validate", preview.id, "--draft", draft);
  assert.equal(validated.status, 0, validated.stderr);
  const confirmed = run(env, "confirm", preview.id);
  assert.equal(confirmed.status, 0, confirmed.stderr);
  const profiles = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.deepEqual(profiles[0], source);
  assert.deepEqual(profiles[1], { name: "Combined", members: [{ packId: "matt" }], on: false });
  assert.equal(fs.existsSync(env.PACKDECK_GEMINI_HOME), false);
});

test("approved mix resolves same-name skills and keeps partial packs as individual skills", (t) => {
  const { dir, env } = workspace();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  setup(env);
  assert.equal(run(env, "add", path.join(root, "fixtures", "pstack")).status, 0);
  assert.equal(run(env, "profile", "create", "Other").status, 0);
  assert.equal(run(env, "profile", "add", "Other", "--pack", "pstack").status, 0);
  const staged = run(env, "stage", "mix", "--name", "Combined", "--profile", "Source", "--profile", "Other");
  assert.equal(staged.status, 0, staged.stderr);
  const preview = JSON.parse(staged.stdout);
  const choices = preview.choices as { code: string; member: { packId: string; skillName?: string } }[];
  const code = (pack: string, skill: string) => {
    const choice = choices.find((item) => item.member.packId === pack && item.member.skillName === skill);
    assert.ok(choice);
    return choice.code;
  };
  const draft = path.join(dir, "draft.json");
  fs.writeFileSync(draft, JSON.stringify({ selection: [code("matt", "tdd"), code("pstack", "tdd")] }));
  const conflict = run(env, "validate", preview.id, "--draft", draft);
  assert.notEqual(conflict.status, 0);
  assert.match(conflict.stderr, /already holds a skill named tdd/);
  fs.writeFileSync(draft, JSON.stringify({ selection: [code("matt", "tdd"), code("matt", "tdd"), code("pstack", "blast-radius")] }));
  assert.equal(run(env, "validate", preview.id, "--draft", draft).status, 0);
  const confirmed = run(env, "confirm", preview.id);
  assert.equal(confirmed.status, 0, confirmed.stderr);
  assert.deepEqual(JSON.parse(confirmed.stdout), { name: "Combined", members: [{ packId: "matt", skillName: "tdd" }, { packId: "pstack", skillName: "blast-radius" }], on: false });
});

test("approved mix rejects a stale preview without changing profiles", (t) => {
  const { dir, env } = workspace();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  setup(env);
  const staged = run(env, "stage", "mix", "--name", "Combined", "--profile", "Source");
  assert.equal(staged.status, 0, staged.stderr);
  const preview = JSON.parse(staged.stdout);
  const id = preview.id;
  const draft = path.join(dir, "draft.json");
  fs.writeFileSync(draft, JSON.stringify({ selection: [preview.choices[0].code] }));
  const validated = run(env, "validate", id, "--draft", draft);
  assert.equal(validated.status, 0, validated.stderr);
  assert.equal(run(env, "profile", "create", "Concurrent").status, 0);
  const file = path.join(env.PACKDECK_HOME, "profiles.json");
  const before = fs.readFileSync(file, "utf8");
  const result = run(env, "confirm", id);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /preview changed/);
  assert.equal(fs.readFileSync(file, "utf8"), before);
});

test("approved mix cancellation removes its draft without changing profiles", (t) => {
  const { dir, env } = workspace();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  setup(env);
  const file = path.join(env.PACKDECK_HOME, "profiles.json");
  const before = fs.readFileSync(file, "utf8");
  const staged = run(env, "stage", "mix", "--name", "Combined", "--profile", "Source");
  assert.equal(staged.status, 0, staged.stderr);
  const id = JSON.parse(staged.stdout).id;
  assert.equal(run(env, "cancel", id).status, 0);
  assert.notEqual(run(env, "inspect", id).status, 0);
  assert.equal(fs.readFileSync(file, "utf8"), before);
});

test("approved mix rejects invalid draft without a partial profile", (t) => {
  const { dir, env } = workspace();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  setup(env);
  const staged = run(env, "stage", "mix", "--name", "Combined", "--profile", "Source");
  assert.equal(staged.status, 0, staged.stderr);
  const id = JSON.parse(staged.stdout).id;
  const file = path.join(env.PACKDECK_HOME, "profiles.json");
  const before = fs.readFileSync(file, "utf8");
  const draft = path.join(dir, "draft.json");
  fs.writeFileSync(draft, '{"selection":["not-a-selection"]}');
  const result = run(env, "validate", id, "--draft", draft);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /invalid selection/);
  fs.writeFileSync(draft, JSON.stringify({ selection: [], command: "delete files" }));
  const operation = run(env, "validate", id, "--draft", draft);
  assert.notEqual(operation.status, 0);
  assert.match(operation.stderr, /invalid draft/);
  fs.writeFileSync(draft, " ".repeat(65537));
  const oversized = run(env, "validate", id, "--draft", draft);
  assert.notEqual(oversized.status, 0);
  assert.match(oversized.stderr, /draft is too large/);
  assert.equal(fs.readFileSync(file, "utf8"), before);
});

test("approved next writer removes abandoned import and publish scratch", (t) => {
  const { dir, env } = workspace();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  setup(env);
  const imported = fs.mkdtempSync(path.join(env.PACKDECK_HOME, ".import-"));
  const published = fs.mkdtempSync(path.join(env.PACKDECK_HOME, ".publish-"));
  fs.cpSync(fixture, path.join(imported, "files"), { recursive: true });
  fs.cpSync(fixture, path.join(published, "files"), { recursive: true });
  const result = run(env, "profile", "create", "After interruption");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(fs.existsSync(imported), false);
  assert.equal(fs.existsSync(published), false);
});

test("approved interrupted writer lock is recovered", async (t) => {
  const { dir, env } = workspace();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  setup(env);
  const transaction = new URL("../src/transaction.ts", import.meta.url).href;
  const script = `import fs from 'node:fs'; import {withWriteLock} from ${JSON.stringify(transaction)}; withWriteLock(process.env.PACKDECK_HOME,()=>{process.stdout.write('ready\\n'); fs.readSync(0,Buffer.alloc(1),0,1,null)});`;
  const child = spawn(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", script], { env, stdio: ["pipe", "pipe", "pipe"] });
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill(); });
  await new Promise<void>((resolve, reject) => {
    child.stdout.once("data", () => resolve());
    child.once("error", reject);
    child.once("exit", (code) => reject(new Error(`writer exited early: ${code}`)));
  });
  const stopped = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  child.kill();
  await stopped;
  const result = run(env, "profile", "create", "After interruption");
  assert.equal(result.status, 0, result.stderr);
});

test("concurrent profile saves refuse a competing writer without losing either save", async (t) => {
  const { dir, env } = workspace();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  setup(env);
  const transaction = new URL("../src/transaction.ts", import.meta.url).href;
  const store = new URL("../src/store.ts", import.meta.url).href;
  const script = `import fs from 'node:fs'; import {withWriteLock} from ${JSON.stringify(transaction)}; import {loadProfiles,saveProfiles} from ${JSON.stringify(store)}; withWriteLock(process.env.PACKDECK_HOME,()=>{const profiles=loadProfiles(process.env.PACKDECK_HOME); process.stdout.write('ready\\n'); fs.readSync(0,Buffer.alloc(1),0,1,null); profiles.push({name:'First',members:[],on:false}); saveProfiles(process.env.PACKDECK_HOME,profiles)});`;
  const child = spawn(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", script], { env, stdio: ["pipe", "pipe", "pipe"] });
  t.after(() => { if (child.exitCode === null) child.kill(); });
  await new Promise<void>((resolve, reject) => {
    child.stdout.once("data", () => resolve());
    child.once("error", reject);
    child.once("exit", (code) => reject(new Error(`writer exited early: ${code}`)));
  });
  const rejected = run(env, "profile", "create", "Second");
  assert.notEqual(rejected.status, 0);
  assert.match(rejected.stderr, /writing this library/);
  const finished = new Promise<number | null>((resolve) => child.once("exit", resolve));
  child.stdin.end("x");
  assert.equal(await finished, 0);
  assert.equal(run(env, "profile", "create", "Second").status, 0);
  const profiles = JSON.parse(fs.readFileSync(path.join(env.PACKDECK_HOME, "profiles.json"), "utf8"));
  assert.deepEqual(profiles.map((profile: { name: string }) => profile.name).sort(), ["First", "Second", "Source"]);
});

// Intent: allow CLI and app writes to wait out a brief competing library refresh without refusing as busy.
test("a write waits out a brief competing library lock and refuses same-process re-entrancy immediately", async (t) => {
  const { dir, env } = workspace();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  setup(env);
  const transaction = new URL("../src/transaction.ts", import.meta.url).href;
  const store = new URL("../src/store.ts", import.meta.url).href;
  const script = `import fs from 'node:fs'; import {withWriteLock} from ${JSON.stringify(transaction)}; import {loadProfiles,saveProfiles} from ${JSON.stringify(store)}; withWriteLock(process.env.PACKDECK_HOME,()=>{process.stdout.write('ready\\n'); fs.readSync(0,Buffer.alloc(1),0,1,null); const profiles=loadProfiles(process.env.PACKDECK_HOME); profiles.push({name:'Holder',members:[],on:false}); saveProfiles(process.env.PACKDECK_HOME,profiles)});`;
  const child = spawn(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", script], { env, stdio: ["pipe", "pipe", "pipe"] });
  t.after(() => { if (child.exitCode === null) child.kill(); });
  await new Promise<void>((resolve, reject) => {
    child.stdout.once("data", () => resolve());
    child.once("error", reject);
    child.once("exit", (code) => reject(new Error(`holder exited early: ${code}`)));
  });

  const cliProc = spawn(process.execPath, ["--experimental-strip-types", cli, "profile", "create", "Waited", "--json"], { env, stdio: ["ignore", "pipe", "pipe"] });
  t.after(() => { if (cliProc.exitCode === null) cliProc.kill(); });
  let cliStderr = "";
  cliProc.stderr.on("data", (chunk) => { cliStderr += chunk.toString(); });
  const cliExit = new Promise<number | null>((resolve) => cliProc.once("exit", resolve));
  const holderExit = new Promise<number | null>((resolve) => child.once("exit", resolve));

  // Wait until the CLI creates its candidate .lock-* folder so contention is guaranteed regardless of startup speed.
  const sawCandidate = Date.now() + 5_000;
  let contended = false;
  while (Date.now() < sawCandidate && cliProc.exitCode === null) {
    if (fs.readdirSync(env.PACKDECK_HOME).some((entry) => /^\.lock-[A-Za-z0-9]{6}$/.test(entry))) {
      contended = true;
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  await new Promise((resolve) => setTimeout(resolve, 150));
  child.stdin.end("x");

  assert.equal(await holderExit, 0);
  assert.equal(await cliExit, 0, cliStderr);
  assert.equal(contended, true, "expected CLI to contend on .write-lock before holder released");
  const profiles = JSON.parse(fs.readFileSync(path.join(env.PACKDECK_HOME, "profiles.json"), "utf8"));
  assert.deepEqual(profiles.map((profile: { name: string }) => profile.name).sort(), ["Holder", "Source", "Waited"]);

  const startedAt = Date.now();
  assert.throws(
    () => withWriteLock(env.PACKDECK_HOME, () => withWriteLock(env.PACKDECK_HOME, () => undefined)),
    /Packdeck is writing this library; try again/,
  );
  assert.ok(Date.now() - startedAt < LOCK_WAIT_MS / 2, "same-process re-entrancy must not wait out the lock deadline");
});

// Intent: avoid repeatedly opening a recovery claim file inside a live .write-lock folder while polling on Windows.
test("a waiting write opens the recovery claim only once during a live lock wait", async (t) => {
  const { dir, env } = workspace();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  setup(env);
  const transaction = new URL("../src/transaction.ts", import.meta.url).href;
  const script = [
    `import fs from 'node:fs';`,
    `import {withWriteLock} from ${JSON.stringify(transaction)};`,
    `const sleep = new Int32Array(new SharedArrayBuffer(4));`,
    `withWriteLock(process.env.PACKDECK_HOME, () => {`,
    `  process.stdout.write('ready\\n');`,
    `  const limit = Date.now() + 10_000;`,
    `  while (Date.now() < limit && !fs.readdirSync(process.env.PACKDECK_HOME).some((entry) => /^\\.lock-[A-Za-z0-9]{6}$/.test(entry))) Atomics.wait(sleep, 0, 0, 5);`,
    `  Atomics.wait(sleep, 0, 0, 200);`,
    `});`,
  ].join("\n");
  const child = spawn(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", script], { env, stdio: ["ignore", "pipe", "pipe"] });
  t.after(() => { if (child.exitCode === null) child.kill(); });
  await new Promise<void>((resolve, reject) => {
    child.stdout.once("data", () => resolve());
    child.once("error", reject);
    child.once("exit", (code) => reject(new Error(`holder exited early: ${code}`)));
  });

  const claimPath = path.resolve(env.PACKDECK_HOME, ".write-lock", "recovery");
  const openSync = fs.openSync;
  let recoveryOpens = 0;
  fs.openSync = ((target: fs.PathLike, ...rest: unknown[]) => {
    if (path.resolve(String(target)) === claimPath) recoveryOpens += 1;
    return (openSync as (...args: unknown[]) => number)(target, ...rest);
  }) as typeof fs.openSync;
  const startedAt = Date.now();
  try {
    withWriteLock(env.PACKDECK_HOME, () => undefined);
  } finally {
    fs.openSync = openSync;
  }
  const waitedMs = Date.now() - startedAt;
  const holderExit = child.exitCode !== null ? Promise.resolve(child.exitCode) : new Promise<number | null>((resolve) => child.once("exit", resolve));
  assert.equal(await holderExit, 0);
  assert.ok(waitedMs >= 150, `expected wait to span multiple polls, waited ${waitedMs} ms`);
  assert.equal(recoveryOpens, 1, `expected a single recovery claim during contention, got ${recoveryOpens}`);
});

// Intent: a rename failing with ENOTEMPTY right as a competing holder releases .write-lock must retry instead of throwing.
test("takeLibraryLock retries when .write-lock disappears right as renameSync fails with ENOTEMPTY", (t) => {
  const { dir, env } = workspace();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  setup(env);
  const lock = path.resolve(env.PACKDECK_HOME, ".write-lock");
  const renameSync = fs.renameSync;
  let simulated = false;
  fs.renameSync = ((from: fs.PathLike, to: fs.PathLike) => {
    if (!simulated && path.resolve(String(to)) === lock) {
      simulated = true;
      throw Object.assign(new Error(`ENOTEMPTY: directory not empty, rename '${String(from)}' -> '${String(to)}'`), { code: "ENOTEMPTY" });
    }
    return renameSync(from, to);
  }) as typeof fs.renameSync;
  try {
    assert.equal(withWriteLock(env.PACKDECK_HOME, () => "ok"), "ok");
  } finally {
    fs.renameSync = renameSync;
  }
  assert.equal(simulated, true);
});

// Intent: a holder releasing .write-lock between opening a recovery claim and reading owner.json or retiring the lock must retry instead of throwing ENOENT.
test("recoverDeadWriter retries when .write-lock disappears before reading owner.json or retiring the lock", (t) => {
  const { dir, env } = workspace();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  setup(env);
  const lock = path.resolve(env.PACKDECK_HOME, ".write-lock");
  const ownerFile = path.join(lock, "owner.json");

  // Sub-case 1: lock vanishes between claim creation and owner.json read.
  fs.mkdirSync(lock);
  fs.writeFileSync(ownerFile, JSON.stringify({ pid: process.ppid }));
  const readFileSync = fs.readFileSync;
  let removedBeforeRead = false;
  fs.readFileSync = ((target: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
    if (!removedBeforeRead && path.resolve(String(target)) === ownerFile) {
      removedBeforeRead = true;
      fs.rmSync(lock, { recursive: true, force: true });
      throw Object.assign(new Error(`ENOENT: no such file or directory, open '${ownerFile}'`), { code: "ENOENT" });
    }
    return (readFileSync as (...args: unknown[]) => unknown)(target, ...rest);
  }) as typeof fs.readFileSync;
  try {
    assert.equal(withWriteLock(env.PACKDECK_HOME, () => "after-read-enoent"), "after-read-enoent");
  } finally {
    fs.readFileSync = readFileSync;
  }
  assert.equal(removedBeforeRead, true);

  // Sub-case 2: lock vanishes after owner.json confirms a dead pid and before retiring rename.
  const deadPid = spawnSync(process.execPath, ["-e", ""]).pid!;
  fs.mkdirSync(lock);
  fs.writeFileSync(ownerFile, JSON.stringify({ pid: deadPid }));
  const renameSync = fs.renameSync;
  let removedBeforeRetire = false;
  fs.renameSync = ((from: fs.PathLike, to: fs.PathLike) => {
    if (!removedBeforeRetire && path.resolve(String(from)) === lock && path.basename(String(to)).startsWith(".retired-lock-")) {
      removedBeforeRetire = true;
      fs.rmSync(lock, { recursive: true, force: true });
      throw Object.assign(new Error(`ENOENT: no such file or directory, rename '${lock}' -> '${String(to)}'`), { code: "ENOENT" });
    }
    return renameSync(from, to);
  }) as typeof fs.renameSync;
  try {
    assert.equal(withWriteLock(env.PACKDECK_HOME, () => "after-retire-enoent"), "after-retire-enoent");
  } finally {
    fs.renameSync = renameSync;
  }
  assert.equal(removedBeforeRetire, true);
});
