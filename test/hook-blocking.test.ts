// The report: a Codex hook that exits 2 on Interrupt, PreModelRequest or SessionEnd was tested as blocking the action,
// though Codex documents that no hook can block those events, so someone could trust a guard that never guards.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { openEngine } from "../src/engine.ts";
import { parseHookVerdict, type HookDialect } from "../src/hook-runner.ts";
import { defaultHomes, entityAllowRoots } from "../src/paths.ts";
import { fileOnlyEnv, stripAgentEnv } from "./agent-env.ts";
import { scratchFolder } from "./scratch-folder.ts";

type Answer = "exit" | "decision" | "stop" | "crash" | "http" | "output" | "timeout";

// Read from each agent's own hook page, answer by answer: the events which that answer blocks or, for a stop event,
// keeps going, and the events the page says no hook can block. A failed hook counts only when it is set to fail closed.
const failing = (events: string) => ({ crash: events, http: events, output: events, timeout: events });
const pages: Record<HookDialect, { agent: string; blockedBy: Partial<Record<Answer, string>>; unblockable: string }> = {
  // https://code.claude.com/docs/en/hooks
  claude: {
    agent: "Claude Code",
    blockedBy: {
      exit: "PreToolUse UserPromptSubmit UserPromptExpansion PreSkillShellCommand Stop SubagentStop TeammateIdle TaskCreated TaskCompleted ConfigChange PostToolBatch PreCompact PreModelSwitch Elicitation ElicitationResult WorktreeCreate WorktreeRemove",
      decision: "PreToolUse UserPromptSubmit UserPromptExpansion PreSkillShellCommand Stop SubagentStop TeammateIdle TaskCreated TaskCompleted ConfigChange PostToolBatch PreCompact PreModelSwitch Elicitation ElicitationResult",
      stop: "UserPromptSubmit UserPromptExpansion PreSkillShellCommand PostToolBatch",
      ...failing("PreToolUse PermissionRequest UserPromptSubmit UserPromptExpansion PreSkillShellCommand TaskCreated ConfigChange PostToolBatch PreCompact PreModelSwitch Elicitation ElicitationResult WorktreeCreate WorktreeRemove"),
    },
    unblockable: "StopFailure Interrupt PostToolUse PostToolUseFailure PermissionDenied Notification SubagentStart SessionStart Setup SessionEnd CwdChanged DirectoryAdded FileChanged PostCompact PostModelSwitch InstructionsLoaded MessageDisplay",
  },
  // https://docs.x.ai/build/features/hooks
  grok: {
    agent: "Grok Build terminal",
    blockedBy: {
      exit: "PreToolUse UserPromptSubmit Stop SubagentStop SubagentEnd",
      decision: "PreToolUse UserPromptSubmit Stop SubagentStop SubagentEnd",
      ...failing("PreToolUse UserPromptSubmit"),
    },
    unblockable: "SessionStart SessionEnd PostToolUse PostToolUseFailure PermissionDenied StopFailure StopCancelled Notification SubagentStart PreCompact PostCompact",
  },
  // https://antigravity.google/docs/hooks
  antigravity: {
    agent: "Antigravity",
    blockedBy: { decision: "PreToolUse PreInvocation PostInvocation Stop", ...failing("PreToolUse") },
    unblockable: "PostToolUse SessionStart",
  },
  // https://learn.chatgpt.com/docs/hooks, and OpenAI's published source for exit code 2 on PermissionRequest
  codex: {
    agent: "Codex",
    blockedBy: {
      exit: "PreToolUse PermissionRequest UserPromptSubmit Stop SubagentStop",
      decision: "PreToolUse UserPromptSubmit Stop SubagentStop",
      stop: "SessionStart UserPromptSubmit PreCompact",
    },
    unblockable: "PreModelRequest PostModelRequest PostToolUse PostCompact SubagentStart SessionEnd Interrupt",
  },
  // https://cursor.com/docs/hooks
  cursor: {
    agent: "Grok Build desktop",
    blockedBy: {
      exit: "preToolUse beforeShellExecution beforeMCPExecution beforeReadFile beforeTabFileRead subagentStart beforeSubmitPrompt",
      decision: "preToolUse beforeShellExecution beforeMCPExecution beforeReadFile beforeTabFileRead subagentStart",
      stop: "beforeSubmitPrompt",
      ...failing("preToolUse beforeShellExecution beforeMCPExecution beforeReadFile beforeTabFileRead subagentStart beforeSubmitPrompt"),
    },
    unblockable: "sessionStart sessionEnd postToolUse postToolUseFailure subagentStop afterShellExecution afterMCPExecution afterFileEdit afterTabFileEdit afterAgentResponse afterAgentThought preCompact stop workspaceOpen",
  },
  // https://docs.github.com/en/copilot/reference/hooks-reference
  copilot: {
    agent: "GitHub Copilot CLI",
    blockedBy: { exit: "preToolUse permissionRequest", decision: "preToolUse agentStop subagentStop", crash: "preToolUse" },
    unblockable: "sessionStart sessionEnd userPromptSubmitted userPromptTransformed postToolUse postToolUseFailure errorOccurred notification preCompact subagentStart",
  },
};
const dialects = Object.keys(pages) as HookDialect[];
const blockableEvents = (dialect: HookDialect) => new Set(Object.values(pages[dialect].blockedBy).join(" ").split(" "));

const reason = "Deploys are frozen until Monday.";
function decisionOutput(dialect: HookDialect, event: string): string {
  if (dialect === "cursor") return JSON.stringify({ permission: "deny", user_message: reason });
  if (dialect === "copilot" && event === "preToolUse") return JSON.stringify({ permissionDecision: "deny", permissionDecisionReason: reason });
  if (dialect === "antigravity" && event === "PreToolUse") return JSON.stringify({ decision: "deny", reason });
  if (dialect === "antigravity" && event === "Stop") return JSON.stringify({ decision: "continue", reason });
  if (dialect === "antigravity") return JSON.stringify({ terminationBehavior: "terminate" });
  return JSON.stringify({ decision: "block", reason });
}

type Run = Omit<Parameters<typeof parseHookVerdict>[0], "dialect" | "event" | "failClosed">;
const ran = (outcome: Partial<Run>): Run => ({ exitCode: 0, stdout: "", stderr: "", ...outcome });

// Every way a tested hook can end, with the answer the agent takes it for: null when the hook did not try to block.
function endings(dialect: HookDialect, event: string): { how: string; run: Run; answer: Answer | null; kind: string }[] {
  const failed = "failed";
  const all: ReturnType<typeof endings> = [
    { how: "exits 0 in silence", run: ran({}), answer: null, kind: "allow" },
    { how: "exits 2", run: ran({ exitCode: 2, stderr: reason }), ...(dialect === "antigravity" ? { answer: "crash", kind: failed } : { answer: "exit", kind: "deny" }) },
    { how: "exits 1", run: ran({ exitCode: 1, stderr: "Cannot find module" }), answer: "crash", kind: failed },
    { how: "is killed", run: ran({ exitCode: null }), answer: "crash", kind: failed },
    { how: "cannot start", run: ran({ exitCode: null, startError: "spawn ENOENT" }), answer: "crash", kind: failed },
    { how: "floods its output", run: ran({ outputLimitExceeded: true }), answer: "crash", kind: failed },
    { how: "times out", run: ran({ exitCode: null, timedOut: true }), answer: "timeout", kind: failed },
    { how: "gets HTTP 500", run: ran({ exitCode: 1, httpStatus: 500 }), answer: "http", kind: failed },
    { how: "gets no HTTP response", run: ran({ exitCode: 1, httpStatus: null, startError: "fetch failed" }), answer: "http", kind: failed },
    { how: "prints broken JSON", run: ran({ stdout: '{"decision":' }), answer: "output", kind: "invalid-json" },
  ];
  // Antigravity has no continue field, and its PostToolUse and SessionStart have no field that denies.
  if (dialect !== "antigravity") all.push({ how: "prints continue: false", run: ran({ stdout: JSON.stringify({ continue: false }) }), answer: "stop", kind: "deny" });
  if (dialect !== "antigravity" || !["PostToolUse", "SessionStart"].includes(event)) {
    all.push({ how: "prints a deny decision", run: ran({ stdout: decisionOutput(dialect, event) }), answer: "decision", kind: "deny" });
  }
  return all;
}

const named: Record<Answer, string> = {
  exit: "exit code 2", decision: "this decision", stop: "continue: false", crash: "a failed hook",
  http: "a failed HTTP hook", output: "unusable output", timeout: "a hook timeout",
};

// Rule: Packdeck says an answer blocks an event only where that agent documents that this answer blocks it, and says so
// plainly whenever the agent documents that no hook can block the event.
test("bounded check: a tested hook blocks only where its agent documents it (every documented event of 6 agents and one unknown event, up to 12 endings, failing open and closed)", () => {
  for (const dialect of dialects) {
    const { agent, blockedBy, unblockable } = pages[dialect];
    const never = unblockable.split(" ");
    const known = blockableEvents(dialect);
    for (const event of [...known, ...never, "SomeFutureEvent"]) {
      for (const { how, run, answer, kind } of endings(dialect, event)) {
        for (const failClosed of [false, true]) {
          const verdict = parseHookVerdict({ dialect, event, failClosed, ...run });
          const triedToBlock = answer !== null && (kind === "deny" || failClosed);
          const blocks = triedToBlock && (blockedBy[answer] ?? "").split(" ").includes(event);
          const note = never.includes(event) ? `A hook cannot block ${event} in ${agent}.`
            : !triedToBlock || blocks ? undefined
            : known.has(event) ? `${agent}'s documentation does not say that ${named[answer]} blocks ${event}.`
            : `${agent}'s documentation does not say that a hook can block ${event}.`;
          assert.deepEqual(
            { kind: verdict.kind, blocks: verdict.blocksAction, note: verdict.blockNote },
            { kind: kind === "failed" ? (failClosed ? "fail-closed" : "fail-open") : kind, blocks, note },
            `${agent} ${event}: the hook ${how}, failing ${failClosed ? "closed" : "open"}`,
          );
        }
      }
    }
  }
});

function openHome(t: TestContext) {
  const root = scratchFolder(t, "packdeck-hook-blocking-");
  const homes = { ...defaultHomes(root), grokSystem: path.join(root, "etc-grok") };
  const script = (name: string, source: string) => {
    const file = path.join(root, name);
    fs.writeFileSync(file, source);
    return { hooks: [{ type: "command", command: `"${process.execPath}" "${file}"` }] };
  };
  const freeze = script("freeze.mjs", `process.stderr.write(${JSON.stringify(reason)});\nprocess.exit(2);\n`);
  const log = script("log.mjs", "process.exit(0);\n");
  const keepWorking = script("keep-working.mjs", 'console.log(JSON.stringify({ decision: "block", reason: "Run the tests first." }));\n');
  fs.mkdirSync(homes.codex, { recursive: true });
  fs.mkdirSync(homes.copilot!, { recursive: true });
  fs.writeFileSync(path.join(homes.codex, "hooks.json"), JSON.stringify({ hooks: { Interrupt: [freeze, log], PreToolUse: [{ matcher: "Bash", ...freeze }] } }));
  fs.writeFileSync(path.join(homes.copilot!, "hooks.json"), JSON.stringify({ version: 1, hooks: { Stop: keepWorking.hooks } }));
  return { root, homes };
}

test("packdeck hooks test says that a hook cannot block Codex Interrupt, whether it denies, allows or passes a saved guardrail", (t) => {
  const { root } = openHome(t);
  const env = { ...fileOnlyEnv(root), PACKDECK_GROK_SYSTEM_DIR: path.join(root, "etc-grok") };
  const packdeck = (...args: string[]) => {
    const exec = spawnSync(process.execPath, [path.resolve("src/bin.js"), "hooks", ...args], { cwd: root, env, encoding: "utf8", timeout: 30_000 });
    assert.ifError(exec.error);
    assert.equal(exec.status, 0, exec.stderr || exec.stdout);
    return exec.stdout;
  };
  const installed: { id: string; event: string; command: string }[] = JSON.parse(packdeck("list", "--json"));
  const hook = (event: string, script: string) => installed.find((each) => each.event === event && each.command.includes(script))!.id;
  const run = (id: string, ...args: string[]) => packdeck("test", id, ...args, "--run", "--preview-hash", JSON.parse(packdeck("test", id, ...args, "--json")).previewHash);
  const lines = (output: string) => output.split("\n").filter((line) => /^(Verdict|Blocking):/.test(line));

  const interrupt = hook("Interrupt", "freeze.mjs");
  assert.deepEqual(lines(run(interrupt)), ["Verdict:  deny (does not block)", "Blocking: A hook cannot block Interrupt in Codex."]);
  assert.deepEqual(lines(run(hook("Interrupt", "log.mjs"))), ["Verdict:  allow", "Blocking: A hook cannot block Interrupt in Codex."]);
  assert.deepEqual(lines(run(hook("PreToolUse", "freeze.mjs"))), ["Verdict:  deny (blocks action)"]);

  packdeck("test", interrupt, "--save-case", "Freeze deploys", "--expect", "deny");
  assert.equal(run(interrupt, "--verify"), "PASS  Freeze deploys: expected deny, observed deny\nA hook cannot block Interrupt in Codex.\n");
});

test("every event Test Run offers is one its agent documents, and a Copilot Stop hook is tested as agentStop, which it can block", async (t) => {
  const { root, homes } = openHome(t);
  const engine = openEngine({
    home: homes.packdeck, homes, crewEnv: { ...stripAgentEnv(), HOME: root, USERPROFILE: root }, allowRoots: entityAllowRoots(homes), registerWithCli: false,
  });
  const [{ id }] = engine.hooks({ harness: "copilot" });
  for (const dialect of dialects) {
    const documented = new Set([...blockableEvents(dialect), ...pages[dialect].unblockable.split(" ")]);
    const offered = engine.previewHookTest(id, { dialect }).availablePresets.map(({ event }) => event);
    assert.deepEqual(offered.filter((event) => !documented.has(event)), [], pages[dialect].agent);
  }
  const preview = engine.previewHookTest(id);
  const input = JSON.parse(preview.stdinJson);
  assert.equal(preview.event, "agentStop");
  assert.deepEqual([typeof input.sessionId, typeof input.timestamp, typeof input.cwd, typeof input.transcriptPath], ["string", "number", "string", "string"]);
  assert.deepEqual([input.stopReason, input.stop_hook_active], ["end_turn", false]);
  const { verdict } = await engine.runHookTest(id, { confirmed: true, previewHash: preview.previewHash });
  assert.deepEqual([verdict.kind, verdict.blocksAction, verdict.blockNote], ["deny", true, undefined]);
});
