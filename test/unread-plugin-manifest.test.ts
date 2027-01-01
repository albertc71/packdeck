// Intent: a report that packdeck dedupe called a subagent a duplicate load after the plugin.json of a profile's plugin could
// not be read, although Packdeck had left that subagent out of the plugin there. The check must name the file, count nothing
// the file may have left out, and still report every real duplicate. VISION.md: "Failures are named, never guessed."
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

// A profile Daily whose plugin leaves out what each agent already has of its own: the subagent reviewer for Claude Code and
// the Grok Build terminal, the subagent tester for Antigravity and the hook for Codex.
function daily(t: TestContext, codexInstalled: boolean) {
  const { home, engine, write, skill } = agentFolders(t);
  const at = (file: string) => path.join(home, file);
  const script = at("team/hooks/changed-files.sh");
  const hooks = (command: string) => JSON.stringify({ hooks: { PostToolUse: [{ matcher: "Edit", hooks: [{ type: "command", command }] }] } });
  const own = hooks(JSON.stringify(script));
  skill("team/skills/sprint-notes", "Writes the notes of a sprint");
  skill("team/skills/meeting-notes", "Writes the notes of a meeting");
  write("team/.claude-plugin/plugin.json", JSON.stringify({ name: "team", version: "1.0.0", description: "The team's skills" }));
  write("team/hooks/hooks.json", hooks("${CLAUDE_PLUGIN_ROOT}/hooks/changed-files.sh"));
  write("team/hooks/changed-files.sh", "#!/bin/sh\ngit diff --name-only main\n");
  fs.chmodSync(script, 0o755);
  write("team/agents/reviewer.md", fs.readFileSync(at(".claude/agents/reviewer.md"), "utf8"));
  write("team/agents/tester.md", "---\nname: tester\ndescription: Tests a change before it is merged\n---\n\nReport each failure.\n");
  write(".gemini/config/agents/tester.md", fs.readFileSync(at("team/agents/tester.md"), "utf8"));
  write(".codex/hooks.json", own);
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
    at, requests, reports: (): Record<string, DedupeReport> => ({ check: engine.dedupe(), app: requests["packdeck.snapshot"]().dedupe }),
    // Copies of what the plugin does hold, one or more for each agent, which each then loads twice. Cursor loads no plugin,
    // but reads the skills folders of both Claude Code and Codex.
    addDuplicates: () => {
      for (const folder of [".claude/skills", ".codex/skills", ".gemini/config/skills"]) skill(`${folder}/sprint-notes`, "Writes the notes of a sprint");
      write(".claude/settings.json", own);
      write(".grok/agents/tester.md", fs.readFileSync(at("team/agents/tester.md"), "utf8"));
    },
  };
}
const DUPLICATES = ["antigravity skill sprint-notes", "claude hook", "claude skill sprint-notes", "codex skill sprint-notes", "cursor skill sprint-notes", "grok agent tester", "grok hook", "grok skill sprint-notes"];
const duplicatesIn = (report: DedupeReport) => report.activeDuplicates.map((item) => `${item.harness} ${item.kind}${item.kind === "hook" ? "" : ` ${item.name}`}`).sort();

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
// as before. Every agent's copy is tried with every way a manifest can be unusable, with and without real duplicates.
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
    for (const [how, spoil] of Object.entries(UNREAD)) {
      const undo = spoil(at(file));
      try {
        for (const [who, report] of Object.entries(reports())) {
          assert.deepEqual({ duplicates: duplicatesIn(report), named: report.warnings.map((warning) => warning.path), clean: report.clean },
            { duplicates: expected, named: [at(file)], clean: false }, `${who}, ${how}`);
          assert.ok(report.warnings[0].message.startsWith(at(file)), report.warnings[0].message);
        }
      } finally {
        undo();
      }
    }
    healthy("after");
  }
});

test("without a plugin.json, or with one that lists no subagents, Claude Code loads every subagent in the plugin, so the one it also has itself counts as a duplicate", (t) => {
  const { at, reports } = daily(t, false);
  const file = at(`${OWN}/.claude-plugin/plugin.json`);
  for (const change of [() => fs.writeFileSync(file, "{}"), () => fs.rmSync(file)]) {
    change();
    for (const [who, report] of Object.entries(reports())) assert.deepEqual([duplicatesIn(report), report.warnings], [["claude agent reviewer"], []], who);
  }
});

test("Deduplicate writes an unusable plugin.json of a profile's plugin again, and the check is then complete", (t) => {
  const { at, reports, requests } = daily(t, false);
  for (const folder of [".claude-plugin", ".codex-plugin"]) {
    const file = at(`${OWN}/${folder}/plugin.json`);
    const written = fs.readFileSync(file, "utf8");
    fs.writeFileSync(file, '{ "name": "pd-daily",');
    requests["packdeck.dedupe"]({ fix: true });
    assert.equal(fs.readFileSync(file, "utf8"), written);
    for (const [who, report] of Object.entries(reports())) assert.equal(report.clean, true, `${who}, ${folder}`);
  }
});
