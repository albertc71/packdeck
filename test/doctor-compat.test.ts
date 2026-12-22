import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { toolNotes, yamlNotes } from "../src/compatibility-notes.ts";
import { runDoctor, type DoctorReport } from "../src/doctor.ts";
import { defaultHomes } from "../src/paths.ts";

// Intent: the goal "YAML 1.2 and tool-name compatibility advisories" in packdeck doctor. An advisory is a note, so it
// never fails --check, and names the file, the line and the agents it affects.
const bin = fileURLToPath(new URL("../src/bin.js", import.meta.url));

function scratch(t: TestContext): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-compat-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function write(home: string, file: string, text: string): void {
  fs.mkdirSync(path.dirname(path.join(home, file)), { recursive: true });
  fs.writeFileSync(path.join(home, file), text);
}

const LENIENT = "---\nname: triage\ndescription: Sorts new issues\nargument-hint: [issue] [label]\n---\nSteps.\n";
const CLAUDE_TOOLS = "---\nname: plan\ndescription: Plans a feature\n---\nAsk with AskUserQuestion, then track steps with TodoWrite.\n";

test("doctor notes lenient YAML and another agent's tool names with file, line and agents, and --check still passes", (t) => {
  const home = scratch(t);
  fs.mkdirSync(path.join(home, ".codex"));
  write(home, ".agents/skills/triage/SKILL.md", LENIENT);
  write(home, ".agents/skills/plan/SKILL.md", CLAUDE_TOOLS);
  write(home, ".claude/agents/reviewer.md", "---\nname: reviewer\ndescription: Reviews code: bugs first\n---\nReview.\n");
  write(home, ".claude/commands/ship.md", "---\ndescription: Ship it\ndescription: Ship the release\n---\nShip.\n");

  const run = spawnSync(process.execPath, [bin, "doctor", "--check", "--json"], { env: { PATH: process.env.PATH ?? "", HOME: home, USERPROFILE: home }, encoding: "utf8", timeout: 30_000 });
  assert.equal(run.status, 0, run.stderr);
  const report = JSON.parse(run.stdout) as DoctorReport;
  assert.deepEqual(
    report.findings.map(({ kind, severity, file, line, field, harnesses }) => [kind, severity, file, line, field, harnesses?.join()]).sort((a, b) => (String(a[2]) < String(b[2]) ? -1 : 1)),
    [
      ["tool-name", "info", "~/.agents/skills/plan/SKILL.md", 5, undefined, "codex"],
      ["yaml", "info", "~/.agents/skills/triage/SKILL.md", 4, "argument-hint", "codex"],
      ["yaml", "info", "~/.claude/agents/reviewer.md", 3, "description", "claude"],
      ["yaml", "info", "~/.claude/commands/ship.md", 3, "description", "claude"],
    ],
  );
  const tool = report.findings.find((finding) => finding.kind === "tool-name");
  assert.equal(tool?.message, "~/.agents/skills/plan/SKILL.md line 5: names Claude Code tools (AskUserQuestion, TodoWrite) that Codex does not have under those names");
});

test("doctor raises no tool-name note where only the tools' own agent reads the skill, or no other reader is on this computer", (t) => {
  const home = scratch(t);
  fs.mkdirSync(path.join(home, ".codex"));
  write(home, ".claude/skills/plan/SKILL.md", CLAUDE_TOOLS);
  assert.deepEqual(runDoctor(defaultHomes(home)).findings, []);
  const other = scratch(t);
  fs.mkdirSync(path.join(other, ".claude"));
  write(other, ".agents/skills/plan/SKILL.md", CLAUDE_TOOLS);
  assert.deepEqual(runDoctor(defaultHomes(other)).findings.filter((finding) => finding.kind === "tool-name").flatMap((finding) => finding.harnesses), []);
});

// Each expected line and key was read from the YAML 1.2.2 specification's rules for plain values, flow collections,
// aliases, indentation and unique keys.
test("yamlNotes names front matter a YAML 1.2 reader refuses or reads differently, and never the value", () => {
  const notes = (...lines: string[]) => yamlNotes(["---", ...lines, "---", "Body: with [text] here", ""].join("\n")).map(({ line, field }) => [line, field]);
  assert.deepEqual(notes("name: a", "description: Reviews code: bugs first"), [[3, "description"]]);
  assert.deepEqual(notes("description: @mentions people"), [[2, "description"]]);
  assert.deepEqual(notes('description: "unclosed'), [[2, "description"]]);
  assert.deepEqual(notes("argument-hint: [file] [mode]"), [[2, "argument-hint"]]);
  assert.deepEqual(notes("globs: *.ts"), [[2, "globs"]]);
  assert.deepEqual(notes("tools:", "\t- Read"), [[2, "tools"]]);
  assert.deepEqual(notes("name: a", "name: b"), [[3, "name"]]);
  assert.deepEqual(notes("name: a", "just some words"), [[3, null]]);
  assert.deepEqual(notes("disable-model-invocation: yes"), [[2, "disable-model-invocation"]]);
  for (const { problem } of yamlNotes("---\ntoken: ghp_abc: secretvalue\n---\n")) assert.doesNotMatch(problem, /ghp_|secretvalue/);
});

test("yamlNotes accepts valid YAML 1.2 front matter", () => {
  assert.deepEqual(yamlNotes([
    "---", "# who this is for", "name: triage", 'description: "Reviews code: bugs first"', "argument-hint: '[file] [mode]'",
    "allowed-tools: [Read, \"Bash(git:*)\"] # read only", "globs:", "  - '*.ts'", "  - src/**", "metadata:", "  author: me", "  tags: [a, b]",
    "notes: |", "  Any text: even [this", "homepage: https://example.com/a#b", "disable-model-invocation: true", "my.key: 1", "tools: [", "  Read,", "  Grep", "  ]", "---", "Body", "",
  ].join("\n")), []);
  assert.deepEqual(yamlNotes("No front matter: here\n"), []);
});

test("toolNotes reads tool names from the tools field and the text, not from code blocks or ordinary words", () => {
  const owners = (text: string) => toolNotes(text).map(({ ownerLabel, tools, line }) => [ownerLabel, tools.join(), line]);
  assert.deepEqual(owners("---\nname: a\nallowed-tools: Read, Bash(git log:*)\n---\nGo.\n"), [["Claude Code", "Read,Bash", 3]]);
  assert.deepEqual(owners("Edit files with apply_patch.\n"), [["Codex", "apply_patch", 1]]);
  assert.deepEqual(owners("Use the `Grep` tool.\n"), [["Claude Code", "Grep", 1]]);
  assert.deepEqual(owners("Read the task, then Edit and Write it.\n"), []);
  assert.deepEqual(owners("```\nTodoWrite\n```\n"), []);
});

test("toolNotes leaves out an agent whose own tools the text names too", () => {
  assert.deepEqual(toolNotes("Track steps with TodoWrite, or update_plan in Codex.\n").map(({ lackedBy }) => lackedBy), [["antigravity"], ["antigravity"]]);
});
