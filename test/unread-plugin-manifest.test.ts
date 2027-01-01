// Intent: a report that packdeck dedupe called a subagent a duplicate load after the plugin.json of a profile's plugin could
// not be read, although Packdeck had left that subagent out of the plugin there. The check must name the file, count nothing
// the file may have left out, and still report the other real duplicates, except the two kinds the rule below names.
// VISION.md: "Failures are named, never guessed."
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { createPanelRequests } from "../src/panel-requests.ts";
import type { DedupeReport } from "../src/types.ts";
import { agentFolders } from "./agent-folders.ts";
import { denyRead, readsEverything } from "./deny-read.ts";

const OWN = ".packdeck/generated/marketplace/plugins/pd-daily";
const ANTIGRAVITY = ".gemini/config/plugins/pd-daily";
const IN_CODEX = ".codex/plugins/cache/packdeck/pd-daily/0.0.0";
const GROK = ".grok/plugins/pd-daily";

// A profile Daily whose plugin leaves out what each agent already has of its own: the subagent reviewer and the skill
// code-review for Claude Code and the Grok Build terminal, the subagent tester for Antigravity, and the hook changed-files.sh
// and the skills deploy-checks and branch-rules for Codex. Packdeck puts a skill that only some agents get in a folder named after each of them.
function daily(t: TestContext, codexInstalled: boolean) {
  const { home, engine, write, skill } = agentFolders(t);
  const at = (file: string) => path.join(home, file);
  const team = at("team").split(path.sep).join("/");
  const on = (matcher: string, folder: string, script: string) => [{ matcher, hooks: [{ type: "command", command: `"${folder}/hooks/${script}"` }] }];
  const hooks = (folder: string, scripts = ["changed-files.sh", "check-types.sh"]) => ({ PostToolUse: scripts.flatMap((script) => on("Edit", folder, script)) });
  const branchRules = `---
name: branch-rules
description: Checks a branch before a command changes it
hooks: ${JSON.stringify({ PreToolUse: on("Bash", "${CLAUDE_PLUGIN_ROOT}", "check-branch.sh") })}
---

Read the project's instructions first.
`;
  write("team/.claude-plugin/plugin.json", JSON.stringify({ name: "team", version: "1.0.0", description: "The team's skills" }));
  skill("team/skills/sprint-notes", "Writes the notes of a sprint");
  skill("team/skills/meeting-notes", "Writes the notes of a meeting");
  skill("team/skills/code-review", "Reviews a pull request for regressions");
  skill("team/skills/deploy-checks", "Runs the checks a deploy needs");
  for (const folder of ["team", ".codex"]) write(`${folder}/skills/branch-rules/SKILL.md`, branchRules);
  write("team/commands/standup.md", "---\ndescription: Sums up yesterday's work\n---\n\nList what changed since yesterday.\n");
  write("team/hooks/hooks.json", JSON.stringify({ hooks: hooks("${CLAUDE_PLUGIN_ROOT}") }));
  for (const [script, text] of [["changed-files.sh", "git diff --name-only main"], ["check-types.sh", "npx tsc --noEmit"], ["check-branch.sh", "git status --short"]]) {
    write(`team/hooks/${script}`, `#!/bin/sh\n${text}\n`);
    fs.chmodSync(at(`team/hooks/${script}`), 0o755);
  }
  write("team/agents/reviewer.md", fs.readFileSync(at(".claude/agents/reviewer.md"), "utf8"));
  write("team/agents/tester.md", "---\nname: tester\ndescription: Tests a change before it is merged\n---\n\nReport each failure.\n");
  write(".gemini/config/agents/tester.md", fs.readFileSync(at("team/agents/tester.md"), "utf8"));
  write(".codex/hooks.json", JSON.stringify({ hooks: hooks(team, ["changed-files.sh"]) }));
  engine.createProfile("Daily");
  engine.addToProfile("Daily", engine.add(at("team")).id);
  for (const part of engine.parts()) if ("hash" in part && part.hash) engine.allowPart(part.id, part.hash);
  engine.on("Daily");
  for (const copy of [ANTIGRAVITY, ...codexInstalled ? [IN_CODEX] : []]) fs.cpSync(at(OWN), at(copy), { recursive: true });
  const requests = createPanelRequests(engine);
  const manifest = (file: string) => JSON.parse(fs.readFileSync(at(file), "utf8"));
  assert.deepEqual(manifest(`${OWN}/.claude-plugin/plugin.json`).agents, ["./agents/tester.md"]);
  assert.deepEqual(manifest(`${ANTIGRAVITY}/plugin.json`).agents, ["./agents/reviewer.md"]);
  assert.equal(manifest(`${OWN}/.codex-plugin/plugin.json`).hooks, "./hooks/codex-hooks.json");
  return {
    at, reports: (): Record<string, DedupeReport> => ({ check: engine.dedupe(), app: requests["packdeck.snapshot"]().dedupe }),
    // Copies of what the plugin does hold for each agent, which that agent then loads twice. Codex has its own changed-files.sh
    // and Claude Code its own code-review already, and the plugin holds neither for them. Claude Code loads the command standup
    // itself, never the skill made from it in command-skills/. The Grok Build terminal's plugin.json leaves that folder out in
    // this plugin, because the plugin has skills for only some agents. So neither loads its own skill standup twice.
    addDuplicates: () => {
      for (const [folder, skills] of [
        [".claude/skills", ["skills/sprint-notes", "claude-skills/deploy-checks", "command-skills/standup"]],
        [".codex/skills", ["skills/sprint-notes", "codex-skills/code-review", "command-skills/standup"]],
        [".gemini/config/skills", ["skills/sprint-notes", "antigravity-skills/code-review", "antigravity-skills/deploy-checks", "command-skills/standup"]],
        [".grok/skills", ["grok-skills/deploy-checks", "command-skills/standup"]],
      ] as const) for (const from of skills) fs.cpSync(at(`${OWN}/${from}`), at(`${folder}/${path.basename(from)}`), { recursive: true });
      write(".claude/settings.json", JSON.stringify({ hooks: { ...hooks(team), PreToolUse: on("Bash", team, "check-branch.sh") } }));
      write(".codex/hooks.json", JSON.stringify({ hooks: hooks(team) }));
      write(".grok/agents/tester.md", fs.readFileSync(at("team/agents/tester.md"), "utf8"));
    },
  };
}
// Cursor loads no plugin, but reads the skills folders of Claude Code, Codex and the Grok Build terminal.
const DUPLICATES = [
  "antigravity skill code-review", "antigravity skill deploy-checks", "antigravity skill sprint-notes", "antigravity skill standup",
  "claude hook changed-files.sh", "claude hook check-branch.sh", "claude hook check-types.sh", "claude skill deploy-checks", "claude skill sprint-notes",
  "codex hook check-types.sh", "codex skill code-review", "codex skill sprint-notes", "codex skill standup",
  "cursor skill code-review", "cursor skill deploy-checks", "cursor skill deploy-checks", "cursor skill sprint-notes",
  "cursor skill standup", "cursor skill standup",
  "grok agent tester", "grok hook changed-files.sh", "grok hook check-types.sh", "grok skill deploy-checks", "grok skill sprint-notes",
];
const duplicatesIn = (report: DedupeReport) => report.activeDuplicates.map((item) => `${item.harness} ${item.kind} ${item.kind === "hook" ? /[^/"]+(?="?$)/.exec(item.name)![0] : item.name}`).sort();

// Puts something in the manifest's place that gives Packdeck no record of what the plugin holds, and returns how to undo it.
const replaced = (put: (file: string) => void) => (file: string) => {
  const saved = `${file}.saved`;
  fs.renameSync(file, saved);
  put(file);
  return () => {
    fs.rmSync(file, { recursive: true });
    fs.renameSync(saved, file);
  };
};
const holds = (text: string) => replaced((file) => fs.writeFileSync(file, text));
const UNREAD: Record<string, (file: string) => () => void> = {
  ...readsEverything ? {} : { "closed to reading": denyRead },
  "empty": holds(""),
  "cut off": holds('{ "name": "pd-daily",'),
  ...Object.fromEntries(["[]", "null", '"pd-daily"', "7", "true"].map((text) => [text, holds(text)])),
  "a folder": replaced((file) => fs.mkdirSync(file)),
  ...process.platform === "win32" ? {} : { "a link to nothing": replaced((file) => fs.symlinkSync("gone.json", file)) },
};

// Bounded check of one rule on the real engine: while the plugin.json that tells an agent what a profile's plugin holds cannot
// be used, the check and the app name that file once, report nothing the file left out, and report the same other duplicates
// as before, with two exceptions. Real duplicates go unlisted among the plugin's subagents for Claude Code, and among its
// commands written as skills for the Grok Build terminal, because the plugin does not show whether the file listed them.
// Antigravity loads nothing from a copy whose plugin.json it cannot use, so nothing in that copy is a duplicate there. Every
// agent's copy is tried with every way a manifest can be unusable, with and without real duplicates of other kinds.
for (const [what, file, codexInstalled] of [
  ["Claude Code's", `${OWN}/.claude-plugin/plugin.json`, false],
  ["Codex's", `${OWN}/.codex-plugin/plugin.json`, false],
  ["Codex's installed", `${IN_CODEX}/.codex-plugin/plugin.json`, true],
  ["Antigravity's", `${ANTIGRAVITY}/plugin.json`, false],
  ["Grok Build's", `${GROK}/plugin.json`, false],
] as const) test(`while ${what} plugin.json of a profile's plugin cannot be used, the duplicate check names it and reports only real duplicates`, (t) => {
  const { at, reports, addDuplicates } = daily(t, codexInstalled);
  for (const expected of [[], DUPLICATES]) {
    if (expected.length) addDuplicates();
    const healthy = (when: string) => {
      for (const [who, report] of Object.entries(reports())) {
        assert.deepEqual({ duplicates: duplicatesIn(report), warnings: report.warnings }, { duplicates: expected, warnings: [] }, `${who}, ${when}`);
      }
    };
    healthy("before");
    const real = file.startsWith(ANTIGRAVITY) ? expected.filter((item) => !item.startsWith("antigravity ")) : expected;
    for (const [how, spoil] of Object.entries(UNREAD)) {
      // Antigravity reads null as an empty manifest, so it still loads that copy.
      if (how === "null" && file.startsWith(ANTIGRAVITY)) continue;
      const undo = spoil(at(file));
      try {
        for (const [who, report] of Object.entries(reports())) {
          assert.deepEqual({ duplicates: duplicatesIn(report), named: report.warnings.map((warning) => warning.path), clean: report.clean },
            { duplicates: real, named: [at(file)], clean: false }, `${who}, ${how}`);
          assert.ok(report.warnings[0].message.startsWith(at(file)), report.warnings[0].message);
        }
      } finally {
        undo();
      }
    }
    healthy("after");
  }
});

test("a plugin with no folder of skills for only some agents gets no other warning while no plugin.json can be used", (t) => {
  const { at, reports } = daily(t, false);
  for (const plugin of [OWN, ANTIGRAVITY, GROK]) {
    for (const name of fs.readdirSync(at(plugin))) if (name.endsWith("-skills")) fs.rmSync(at(`${plugin}/${name}`), { recursive: true });
  }
  const files = [`${OWN}/.claude-plugin/plugin.json`, `${OWN}/.codex-plugin/plugin.json`, `${ANTIGRAVITY}/plugin.json`, `${GROK}/plugin.json`].map(at);
  for (const file of files) fs.writeFileSync(file, '{ "name": "pd-daily",');
  for (const [who, report] of Object.entries(reports())) assert.deepEqual([duplicatesIn(report), report.warnings.map((warning) => warning.path).sort()], [[], [...files].sort()], who);
});

test("the check counts what Antigravity loads from the plugin's usual folders while its plugin.json lists nothing", (t) => {
  const { at, reports } = daily(t, false);
  for (const text of ["{}", "null"]) {
    fs.writeFileSync(at(`${ANTIGRAVITY}/plugin.json`), text);
    for (const [who, report] of Object.entries(reports())) assert.deepEqual([duplicatesIn(report), report.warnings], [["antigravity agent tester"], []], `${who}, ${text}`);
  }
});

test("the check names the manifest that stops Antigravity from loading the plugin, and none while settings it follows switch the plugin off", (t) => {
  const { at, reports } = daily(t, false);
  const preferred = at(`${ANTIGRAVITY}/.antigravity-plugin/plugin.json`);
  fs.mkdirSync(path.dirname(preferred));
  fs.writeFileSync(preferred, '{ "name": "pd-daily",');
  const named = () => Object.values(reports()).map((report) => [duplicatesIn(report), report.warnings.map((warning) => warning.path)]);
  assert.deepEqual(named(), [[[], [preferred]], [[], [preferred]]]);
  const settings = (others: object) => fs.writeFileSync(at(".gemini/config/config.json"), JSON.stringify({ plugins: { "pd-daily": { enabled: false }, ...others } }));
  settings({});
  assert.deepEqual(named(), [[[], []], [[], []]]);
  // Antigravity ignores every plugin setting while one entry is invalid.
  settings({ other: true });
  assert.deepEqual(named(), [[[], [preferred]], [[], [preferred]]]);
});

test("without a plugin.json, or with one that lists nothing, the check counts what Claude Code loads from the plugin's usual folders", (t) => {
  const { at, reports, addDuplicates } = daily(t, false);
  const file = at(`${OWN}/.claude-plugin/plugin.json`);
  const apart = ["claude hook check-branch.sh", "claude skill deploy-checks"];
  addDuplicates();
  for (const change of [() => fs.writeFileSync(file, "{}"), () => fs.rmSync(file)]) {
    change();
    for (const [who, report] of Object.entries(reports())) {
      assert.deepEqual([duplicatesIn(report), report.warnings], [["claude agent reviewer", ...DUPLICATES.filter((item) => !apart.includes(item))].sort(), []], who);
    }
  }
});
