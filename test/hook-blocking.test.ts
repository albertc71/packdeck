// A hook test must report an answer or failure as blocking only where its agent documents it, and must read each
// agent's own failure setting and default instead of assuming failClosed everywhere.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { openEngine } from "../src/engine.ts";
import {
  hookFailPolicyLabel,
  ignoredFailureSettingWarning,
  type HookFailureConfig,
} from "../src/hook-blocking.ts";
import { parseHookVerdict, type HookDialect } from "../src/hook-runner.ts";
import { defaultHomes, entityAllowRoots } from "../src/paths.ts";
import { parseTomlHooks } from "../src/toml-edit.ts";
import { fileOnlyEnv, stripAgentEnv } from "./agent-env.ts";
import { scratchFolder } from "./scratch-folder.ts";

// Read from each agent's own hook page, answer by answer: the events which that answer blocks or, for a stop event,
// keeps going, the events the page says no hook can block, which failure setting the agent honors, and which failures
// block by default even without that setting.
const failingCommand = (events: string) => ({ "a failed hook": events, "unusable output": events, "a hook timeout": events });
const failing = (events: string) => ({ ...failingCommand(events), "a failed HTTP hook": events });
interface Page {
  agent: string;
  blockedBy: Record<string, string>;
  // Failures the agent documents as blocking even when no fail-closed setting is set on the hook.
  defaultFailed: Record<string, string>;
  unblockable: string;
  // Where the page says that continue: false ends the turn whatever else the hook answers.
  endsTurn?: string;
  // Events that come after their action: what a hook can still do there, and the answers which do it.
  afterwards?: Record<string, { still: string; answers: string[] }>;
}
const pages: Record<HookDialect, Page> = {
  // https://code.claude.com/docs/en/hooks
  claude: {
    agent: "Claude Code",
    blockedBy: {
      "exit code 2": "PreToolUse UserPromptSubmit UserPromptExpansion PreSkillShellCommand Stop SubagentStop TeammateIdle TaskCreated TaskCompleted ConfigChange PostToolBatch PreCompact PreModelSwitch Elicitation ElicitationResult WorktreeCreate WorktreeRemove",
      "permissionDecision: deny": "PreToolUse PreModelSwitch PreSkillShellCommand",
      "decision.behavior: deny": "PermissionRequest",
      "decision: block": "PreToolUse UserPromptSubmit UserPromptExpansion PreSkillShellCommand Stop SubagentStop TeammateIdle TaskCreated TaskCompleted ConfigChange PostToolBatch PreCompact PreModelSwitch Elicitation ElicitationResult",
      "additionalContext": "Stop SubagentStop",
      "continue: false": "UserPromptSubmit UserPromptExpansion PreSkillShellCommand PostToolBatch",
      ...failing("PreToolUse PermissionRequest UserPromptSubmit UserPromptExpansion PreSkillShellCommand TaskCreated ConfigChange PostToolBatch PreCompact PreModelSwitch Elicitation ElicitationResult WorktreeCreate WorktreeRemove"),
    },
    defaultFailed: {
      "a failed hook": "WorktreeCreate WorktreeRemove",
      "a failed HTTP hook": "WorktreeCreate",
      "unusable output": "WorktreeCreate",
      "a hook timeout": "WorktreeCreate PreModelSwitch",
    },
    endsTurn: "Stop SubagentStop TeammateIdle",
    unblockable: "StopFailure Interrupt PostToolUse PostToolUseFailure PermissionDenied Notification SubagentStart SessionStart Setup SessionEnd CwdChanged DirectoryAdded FileChanged PostCompact PostModelSwitch InstructionsLoaded MessageDisplay",
  },
  // https://docs.x.ai/build/features/hooks and the user guide's hooks page in https://github.com/xai-org/grok-build
  grok: {
    agent: "Grok Build terminal",
    blockedBy: {
      "exit code 2": "PreToolUse UserPromptSubmit Stop SubagentStop SubagentEnd",
      "permissionDecision: deny": "PreToolUse",
      "permissionDecision: block": "PreToolUse",
      "decision: deny": "PreToolUse",
      "decision: block": "PreToolUse UserPromptSubmit Stop SubagentStop SubagentEnd",
      "additionalContext": "Stop SubagentStop SubagentEnd",
      ...failing("PreToolUse UserPromptSubmit"),
    },
    defaultFailed: {},
    endsTurn: "Stop SubagentStop SubagentEnd",
    unblockable: "SessionStart SessionEnd PostToolUse PostToolUseFailure PermissionDenied StopFailure StopCancelled Notification SubagentStart PreCompact PostCompact",
  },
  // https://antigravity.google/docs/hooks
  antigravity: {
    agent: "Antigravity",
    blockedBy: {
      "decision: deny": "PreToolUse",
      "decision: continue": "Stop",
      "terminationBehavior: terminate": "PreInvocation PostInvocation",
      ...failing("PreToolUse"),
    },
    defaultFailed: {},
    unblockable: "PostToolUse SessionStart",
  },
  // https://learn.chatgpt.com/docs/hooks, and OpenAI's published source for exit code 2 on PermissionRequest and for
  // onFailure: block, "Failure policy for synchronous hooks that support blocking". Codex has no HTTP hooks.
  codex: {
    agent: "Codex",
    blockedBy: {
      "exit code 2": "PreToolUse PermissionRequest UserPromptSubmit Stop SubagentStop",
      "permissionDecision: deny": "PreToolUse",
      "decision.behavior: deny": "PermissionRequest",
      "decision: block": "PreToolUse UserPromptSubmit Stop SubagentStop",
      "continue: false": "SessionStart UserPromptSubmit PreCompact",
      ...failingCommand("PreToolUse PermissionRequest UserPromptSubmit Stop SubagentStop SessionStart SubagentStart PreCompact"),
    },
    defaultFailed: {},
    endsTurn: "Stop SubagentStop",
    afterwards: {
      PostToolUse: {
        still: "because the tool already ran. It can still withhold the tool's result from the model",
        answers: ["exit code 2", "decision: block", "continue: false", "a failed hook", "unusable output", "a hook timeout"],
      },
      PostCompact: {
        still: "because the chat is already compacted. It can still make Codex stop there",
        answers: ["continue: false", "a failed hook", "unusable output", "a hook timeout"],
      },
    },
    unblockable: "PreModelRequest PostModelRequest SessionEnd Interrupt",
  },
  // https://cursor.com/docs/hooks
  cursor: {
    agent: "Grok Build desktop",
    blockedBy: {
      "exit code 2": "preToolUse beforeShellExecution beforeMCPExecution beforeReadFile beforeTabFileRead subagentStart beforeSubmitPrompt",
      "permission: deny": "preToolUse beforeShellExecution beforeMCPExecution beforeReadFile beforeTabFileRead subagentStart",
      "continue: false": "beforeSubmitPrompt",
      ...failing("preToolUse beforeShellExecution beforeMCPExecution beforeReadFile beforeTabFileRead subagentStart beforeSubmitPrompt"),
    },
    defaultFailed: {
      "unusable output": "preToolUse beforeShellExecution beforeMCPExecution beforeReadFile beforeTabFileRead subagentStart",
    },
    unblockable: "sessionStart sessionEnd postToolUse postToolUseFailure subagentStop afterShellExecution afterMCPExecution afterFileEdit afterTabFileEdit afterAgentResponse afterAgentThought preCompact stop workspaceOpen",
  },
  // https://docs.github.com/en/copilot/reference/hooks-reference
  copilot: {
    agent: "GitHub Copilot CLI",
    blockedBy: {
      "exit code 2": "preToolUse PreToolUse permissionRequest PermissionRequest",
      "permissionDecision: deny": "preToolUse PreToolUse",
      "behavior: deny": "permissionRequest PermissionRequest",
      "decision: block": "agentStop Stop subagentStop SubagentStop",
      "a failed hook": "preToolUse PreToolUse",
    },
    defaultFailed: {
      "a failed hook": "preToolUse PreToolUse",
    },
    unblockable: "sessionStart SessionStart sessionEnd SessionEnd userPromptSubmitted UserPromptSubmit userPromptTransformed postToolUse PostToolUse postToolUseFailure PostToolUseFailure errorOccurred ErrorOccurred notification preCompact PreCompact subagentStart",
  },
};
const dialects = Object.keys(pages) as HookDialect[];
const snakeCase = (event: string) => event.replace(/(?<=[a-z])[A-Z]/g, "_$&").toLowerCase();
const has = (events: string | undefined, event: string) => (events ?? "").split(" ").includes(event);
const blockableEvents = (dialect: HookDialect) => new Set(Object.values(pages[dialect].blockedBy).join(" ").split(" "));
const otherEvents = (dialect: HookDialect) => [...Object.keys(pages[dialect].afterwards ?? {}), ...pages[dialect].unblockable.split(" ")];

type Run = Omit<Parameters<typeof parseHookVerdict>[0], "dialect" | "event">;
const ran = (outcome: Partial<Run>): Run => ({ exitCode: 0, stdout: "", stderr: "", ...outcome });
const prints = (json: object, outcome: Partial<Run> = {}) => ran({ stdout: JSON.stringify(json), ...outcome });

const failureConfigs: ReadonlyArray<{
  name: string;
  config: HookFailureConfig;
  failClosedAgents: readonly HookDialect[];
  httpFailClosedAgents?: readonly HookDialect[];
  backgroundAgents?: readonly HookDialect[];
  skippedAgents?: readonly HookDialect[];
}> = [
  { name: "unset", config: {}, failClosedAgents: [] },
  { name: "failClosed: false", config: { failClosed: false }, failClosedAgents: [] },
  { name: "failClosed: true", config: { failClosed: true }, failClosedAgents: ["grok", "cursor"] },
  { name: "onFailure: continue", config: { onFailure: "continue" }, failClosedAgents: [] },
  { name: "onFailure: block", config: { onFailure: "block" }, failClosedAgents: ["claude", "grok", "codex"] },
  { name: "failClosed: false and onFailure: block", config: { failClosed: false, onFailure: "block" }, failClosedAgents: ["claude", "codex"] },
  { name: "failClosed: true and onFailure: continue", config: { failClosed: true, onFailure: "continue" }, failClosedAgents: ["grok", "cursor"] },
  { name: "enforced: true", config: { enforced: true }, failClosedAgents: ["antigravity"] },
  { name: "async: true and onFailure: block", config: { async: true, onFailure: "block" }, failClosedAgents: ["grok"], httpFailClosedAgents: ["claude", "grok", "codex"], backgroundAgents: ["claude", "codex"], skippedAgents: ["codex"] },
  { name: "asyncRewake: true and onFailure: block", config: { asyncRewake: true, onFailure: "block" }, failClosedAgents: ["grok", "codex"], httpFailClosedAgents: ["claude", "grok", "codex"], backgroundAgents: ["claude"] },
];
type FailureConfigEntry = (typeof failureConfigs)[number];
const configFailsClosed = (entry: FailureConfigEntry, dialect: HookDialect, http = false) =>
  (http && entry.httpFailClosedAgents ? entry.httpFailClosedAgents : entry.failClosedAgents).includes(dialect);

const reason = "Deploys are frozen until Monday.";

// The denials each agent's tests can print, by the words its page would list them under.
function denials(dialect: HookDialect, event: string): Record<string, object> {
  if (dialect === "antigravity") {
    return event === "PreToolUse" ? { "decision: deny": { decision: "deny", reason } }
      : event === "Stop" ? { "decision: continue": { decision: "continue", reason } }
      : event === "PreInvocation" || event === "PostInvocation" ? { "terminationBehavior: terminate": { terminationBehavior: "terminate" } }
      : {};
  }
  const decisions = { "decision: block": { decision: "block", reason }, "decision: deny": { decision: "deny", reason } };
  if (dialect === "cursor") return { "permission: deny": { permission: "deny", user_message: reason }, ...decisions };
  const permission = { permissionDecision: "deny", permissionDecisionReason: reason };
  if (dialect === "copilot") return { "permissionDecision: deny": permission, "behavior: deny": { behavior: "deny", message: reason }, ...decisions };
  return {
    "permissionDecision: deny": { hookSpecificOutput: { hookEventName: event, ...permission } },
    "permissionDecision: block": { hookSpecificOutput: { hookEventName: event, ...permission, permissionDecision: "block" } },
    "permissionDecision: deny outside hookSpecificOutput": permission,
    "decision.behavior: deny": { hookSpecificOutput: { hookEventName: event, decision: { behavior: "deny", message: reason } } },
    ...decisions,
  };
}

const failures: Record<string, { how: string; run: Run; kind?: string }[]> = {
  "a failed hook": [
    { how: "exits 1", run: ran({ exitCode: 1, stderr: "Cannot find module" }) },
    { how: "is killed", run: ran({ exitCode: null }) },
    { how: "cannot start", run: ran({ exitCode: null, startError: "spawn ENOENT" }) },
    { how: "floods its output", run: ran({ outputLimitExceeded: true }) },
  ],
  "a failed HTTP hook": [
    { how: "gets HTTP 500", run: ran({ exitCode: 1, httpStatus: 500 }) },
    { how: "gets no HTTP response", run: ran({ exitCode: 1, httpStatus: null, startError: "fetch failed" }) },
  ],
  "a hook timeout": [{ how: "times out", run: ran({ exitCode: null, timedOut: true }) }],
  "unusable output": [{ how: "prints broken JSON", run: ran({ stdout: '{"decision":}' }), kind: "invalid-json" }],
};

// Rule: Packdeck says an answer or failed hook blocks an event only where that agent's documented failure setting,
// default and event rules say it blocks, and says so plainly whenever the agent documents that no hook can block it.
test("bounded check: a tested hook blocks only where its agent documents it, reading each agent's documented failure setting and default (every documented event of 6 agents in own and snake case plus one unknown event, 10 failure setting combinations including async/asyncRewake, every listed denial, empty JSON, exit 1 with JSON denial and failure mode)", (t) => {
  let checked = 0;
  for (const dialect of dialects) {
    const { agent, blockedBy, defaultFailed, unblockable, endsTurn, afterwards } = pages[dialect];
    const known = blockableEvents(dialect);
    for (const event of [...known, ...otherEvents(dialect), "SomeFutureEvent"]) {
      const expected = (kind: string, answers: string[], spelled: string, run: Run, configEntry?: FailureConfigEntry): { blocks: boolean; note?: string } => {
        const cannot = `A hook cannot block ${spelled} in ${agent}`;
        if (has(unblockable, event)) {
          const skipped = run.httpStatus === undefined && Boolean(configEntry?.skippedAgents?.includes(dialect));
          return {
            blocks: false,
            note: skipped
              ? `${cannot}. Codex skips async command hooks configured with onFailure: "block".`
              : `${cannot}.`,
          };
        }
        if (run.httpStatus === undefined && configEntry?.backgroundAgents?.includes(dialect)) {
          if (configEntry.skippedAgents?.includes(dialect)) {
            return { blocks: false, note: 'Codex skips async command hooks configured with onFailure: "block".' };
          }
          const note = `A background command hook cannot block ${spelled} in ${agent}`;
          return {
            blocks: false,
            note: dialect === "claude" && configEntry.config.asyncRewake && run.exitCode === 2
              ? `${note}; exit code 2 still wakes Claude.`
              : `${note}.`,
          };
        }
        const after = afterwards?.[event];
        if (after) {
          const acting = answers.find((answer) => after.answers.includes(answer));
          const does = !answers.length ? "" : !acting ? `, but ${agent}'s documentation does not say that ${answers[0]} does`
            : kind === "deny" && acting === "unusable output" ? `, as ${agent} does here because it cannot use this answer`
            : ", as this answer does";
          return { blocks: false, note: `${cannot}, ${after.still}${does}.` };
        }
        if (!answers.length) return { blocks: false, note: undefined };
        if (!known.has(event)) return { blocks: false, note: `${agent}'s documentation does not say that a hook can block ${spelled}.` };
        if (has(endsTurn, event) && answers.includes("continue: false")) return { blocks: false, note: `A hook that returns continue: false cannot block ${spelled} in ${agent}.` };
        const blocking = answers.find((answer) => has(blockedBy[answer], event));
        if (!blocking) return { blocks: false, note: `${agent}'s documentation does not say that ${answers[0]} blocks ${spelled}.` };
        if (dialect === "claude" && event === "WorktreeRemove" && run.httpStatus === undefined && run.exitCode !== null && run.exitCode !== 0) {
          return { blocks: true, note: `Claude Code fails ${spelled} on a non-zero exit if the directory still exists.` };
        }
        return { blocks: true, note: kind === "deny" && blocking === "unusable output" ? `${agent} blocks ${spelled} because it cannot use this answer.` : undefined };
      };
      const check = (how: string, run: Run, kind: string, answers: string[], expectedFailPolicy?: "fail-open" | "fail-closed", configEntry?: FailureConfigEntry, codexDetail?: (spelled: string) => string) => {
        for (const spelled of new Set([event, event === "SomeFutureEvent" ? event : snakeCase(event)])) {
          const verdict = parseHookVerdict({ dialect, event: spelled, ...run });
          const exp = expected(kind, answers, spelled, run, configEntry);
          const isSkipped = run.httpStatus === undefined && Boolean(configEntry?.skippedAgents?.includes(dialect));
          if (codexDetail && !isSkipped) {
            const detail = codexDetail(spelled);
            exp.note = exp.blocks
              ? `Codex blocks ${spelled} because it refuses this answer: ${detail}.`
              : `Codex refuses this ${spelled} answer: ${detail}.`;
          }
          assert.deepEqual(
            { kind: verdict.kind, blocks: verdict.blocksAction, note: verdict.blockNote },
            { kind, ...exp },
            `${agent} ${spelled}: the hook ${how}`,
          );
          if (expectedFailPolicy) {
            assert.equal(verdict.failPolicy, expectedFailPolicy, `${agent} ${spelled}: failPolicy when the hook ${how}`);
          }
          checked += 1;
        }
      };
      const codexRefusalDetail = (answer: string, spelled: string): string | undefined => {
        if (dialect !== "codex" || (has(unblockable, event) && event !== "Interrupt") || event === "SomeFutureEvent") return undefined;
        const hasHso = has("PreToolUse PostToolUse PermissionRequest SessionStart SubagentStart UserPromptSubmit", event);
        const hasDecision = has("PreToolUse PostToolUse UserPromptSubmit Stop SubagentStop", event);
        if (answer === "permissionDecision: deny") {
          return event === "PreToolUse" ? undefined : hasHso ? "hookSpecificOutput.permissionDecision is not an accepted field" : "hookSpecificOutput is not an accepted field";
        }
        if (answer === "permissionDecision: block") {
          return event === "PreToolUse" ? 'hookSpecificOutput.permissionDecision must be "allow", "deny", "ask" or null'
            : hasHso ? "hookSpecificOutput.permissionDecision is not an accepted field" : "hookSpecificOutput is not an accepted field";
        }
        if (answer === "permissionDecision: deny outside hookSpecificOutput") return "permissionDecision is not an accepted field";
        if (answer === "decision.behavior: deny") {
          return event === "PermissionRequest" ? undefined : hasHso ? "hookSpecificOutput.decision is not an accepted field" : "hookSpecificOutput is not an accepted field";
        }
        if (answer === "decision: block") return hasDecision ? undefined : "decision is not an accepted field";
        if (answer === "decision: deny") {
          return event === "PreToolUse" ? 'decision must be "approve", "block" or null'
            : hasDecision ? 'decision must be "block" or null' : "decision is not an accepted field";
        }
        if (answer === "continue: false") {
          return event === "Interrupt" ? "continue is not an accepted field"
            : has("PreToolUse PermissionRequest", event) ? `continue: false is not supported on ${spelled}` : undefined;
        }
        return undefined;
      };
      const checkDenial = (how: string, json: object, answers: string[], withContinue = false) => {
        for (const entry of failureConfigs) {
          const { name, config } = entry;
          if (dialect === "claude" && event === "WorktreeCreate") {
            // Claude Code WorktreeCreate command hooks read stdout as a path, never as a JSON decision.
            check(`${how} (${name})`, prints(json, config), "allow", [], undefined, entry);
            continue;
          }
          const closed = configFailsClosed(entry, dialect);
          // "For permission hooks", "a response that doesn't match the hook's schema blocks the action", so one without a
          // permission does even when failClosed is false.
          const unusable = dialect === "cursor" && has(blockedBy["permission: deny"], event) && !("permission" in json);
          for (const spelled of new Set([event, event === "SomeFutureEvent" ? event : snakeCase(event)])) {
            const detail = codexRefusalDetail(answers[0], spelled)
              ?? (withContinue ? codexRefusalDetail("continue: false", spelled) : undefined);
            const verdict = parseHookVerdict({ dialect, event: spelled, ...prints(json, config) });
            const isInterrupt = event === "Interrupt";
            const isSkipped = Boolean(entry.skippedAgents?.includes(dialect));
            if (detail && !isSkipped) {
              const after = afterwards?.[event];
              const note = isInterrupt
                ? `A hook cannot block ${spelled} in ${agent}. Codex refuses this answer: ${detail}.`
                : after
                  ? `A hook cannot block ${spelled} in ${agent}, ${after.still}, ${closed ? "as Codex does here because it refuses this answer" : "but Codex refuses this answer"}: ${detail}.`
                  : closed
                    ? `Codex blocks ${spelled} because it refuses this answer: ${detail}.`
                    : `Codex refuses this ${spelled} answer: ${detail}.`;
              assert.deepEqual(
                { kind: verdict.kind, blocks: verdict.blocksAction, note: verdict.blockNote },
                { kind: "deny", blocks: !isInterrupt && !after && closed, note },
                `${agent} ${spelled}: the hook ${how} (${name})`,
              );
            } else {
              // Codex fails a hook whose answer the event does not take when onFailure is block; SubagentStart accepts continue: false.
              const unusableClosed = unusable || (closed && dialect === "codex" && (event !== "SubagentStart" || answers[0] !== "continue: false"));
              assert.deepEqual(
                { kind: verdict.kind, blocks: verdict.blocksAction, note: verdict.blockNote },
                { kind: "deny", ...expected("deny", unusableClosed ? [...answers, "unusable output"] : answers, spelled, prints(json, config), entry) },
                `${agent} ${spelled}: the hook ${how} (${name})`,
              );
            }
            checked += 1;
          }
        }
      };

      for (const entry of failureConfigs) {
        const { name, config } = entry;
        const isBg = (entry.backgroundAgents ?? []).includes(dialect);
        const closed = configFailsClosed(entry, dialect);
        const emptyBlocks = (!isBg && dialect === "claude" && event === "WorktreeCreate")
          || (dialect === "cursor" && closed && has(blockedBy["unusable output"], event));
        const emptyKind = dialect === "claude" && event === "WorktreeCreate"
          ? (isBg ? "fail-open" : "fail-closed")
          : emptyBlocks ? "fail-closed" : "allow";
        check(
          `exits 0 in silence (${name})`,
          ran(config),
          emptyKind,
          emptyBlocks ? ["unusable output"] : [],
          undefined,
          entry,
        );
        if (dialect === "claude" && event === "WorktreeCreate") {
          check(
            `exits 0 with ANSI reset only (${name})`,
            ran({ stdout: "\x1b[0m\n", ...config }),
            isBg ? "fail-open" : "fail-closed",
            isBg ? [] : ["unusable output"],
            isBg ? "fail-open" : "fail-closed",
            entry,
          );
          check(`returns HTTP 200 {} (${name})`, prints({}, { httpStatus: 200, ...config }), "invalid-json", ["unusable output"], "fail-closed", entry);
        }
        const emptyObjBlocks = dialect === "cursor" && has(blockedBy["permission: deny"], event);
        check(
          `exits 0 with {} (${name})`,
          prints({}, config),
          emptyObjBlocks ? "invalid-json" : "allow",
          emptyObjBlocks ? ["unusable output"] : [],
          emptyObjBlocks ? "fail-closed" : undefined,
          entry,
        );
      }
      if (dialect === "grok" && has("Stop SubagentStop SubagentEnd", event)) {
        for (const exitCode of [0, 1]) {
          for (const entry of failureConfigs) {
            const { name, config } = entry;
            check(
              `exits ${exitCode} with stop additionalContext (${name})`,
              prints({ hookSpecificOutput: { additionalContext: "Run the tests first." } }, { exitCode, ...config }),
              "inject",
              ["additionalContext"],
              undefined,
              entry,
            );
            check(
              `exits ${exitCode} with approve and stop additionalContext (${name})`,
              prints({ decision: "approve", hookSpecificOutput: { additionalContext: "Run the tests first." } }, { exitCode, ...config }),
              "inject",
              ["additionalContext"],
              undefined,
              entry,
            );
            check(
              `exits ${exitCode} with continue: false and stop additionalContext (${name})`,
              prints({ continue: false, hookSpecificOutput: { additionalContext: "Run the tests first." } }, { exitCode, ...config }),
              "deny",
              ["continue: false", "additionalContext"],
              undefined,
              entry,
            );
          }
        }
      }
      if (dialect === "claude" && has("Stop SubagentStop", event)) {
        for (const exitCode of [0, 1]) {
          for (const entry of failureConfigs) {
            const { name, config } = entry;
            check(
              `exits ${exitCode} with named stop additionalContext (${name})`,
              prints({ hookSpecificOutput: { hookEventName: event, additionalContext: "Run the tests first." } }, { exitCode, ...config }),
              "inject",
              ["additionalContext"],
              undefined,
              entry,
            );
            check(
              `exits ${exitCode} with continue: false and named stop additionalContext (${name})`,
              prints({ continue: false, hookSpecificOutput: { hookEventName: event, additionalContext: "Run the tests first." } }, { exitCode, ...config }),
              "deny",
              ["continue: false", "additionalContext"],
              undefined,
              entry,
            );
          }
        }
      }
      if (dialect === "claude" && event === "PreToolUse") {
        for (const entry of failureConfigs) {
          const { name, config } = entry;
          const closed = configFailsClosed(entry, dialect);
          const policy = closed ? "fail-closed" : "fail-open";
          check(
            `prints nested allow without hookEventName (${name})`,
            prints({ hookSpecificOutput: { permissionDecision: "allow" } }, config),
            "invalid-json",
            closed ? ["unusable output"] : [],
            policy,
            entry,
          );
          check(
            `prints continue: false with nested allow without hookEventName (${name})`,
            prints({ continue: false, hookSpecificOutput: { permissionDecision: "allow" } }, config),
            "invalid-json",
            closed ? ["unusable output"] : [],
            policy,
            entry,
          );
          check(
            `prints continue: false with named nested allow (${name})`,
            prints({ continue: false, hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow" } }, config),
            "deny",
            ["continue: false"],
            undefined,
            entry,
          );
        }
      }
      if (dialect === "codex" && event === "PreToolUse") {
        for (const entry of failureConfigs) {
          const { name, config } = entry;
          const closed = configFailsClosed(entry, dialect);
          const policy = closed ? "fail-closed" : "fail-open";
          check(`prints decision: null (${name})`, prints({ decision: null }, config), "allow", [], policy, entry);
          check(
            `prints decision: block with nested permissionDecision: null (${name})`,
            prints({ decision: "block", reason, hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: null } }, config),
            "deny",
            ["decision: block"],
            policy,
            entry,
          );
          for (const [label, body, detail] of [
            ["permissionDecision: ask", { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "ask", permissionDecisionReason: "Confirm" } }, (s: string) => `hookSpecificOutput.permissionDecision "ask" is not supported on ${s}`],
            ["permissionDecision: allow without updatedInput", { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow" } }, () => 'hookSpecificOutput.permissionDecision "allow" requires hookSpecificOutput.updatedInput'],
            ["updatedInput without permissionDecision: allow", { hookSpecificOutput: { hookEventName: "PreToolUse", updatedInput: { command: "ls" } } }, () => 'hookSpecificOutput.updatedInput requires hookSpecificOutput.permissionDecision to be "allow"'],
            ["lone decision: approve", { decision: "approve" }, (s: string) => `decision "approve" is not supported on ${s}`],
            ["decision: block with lone nested permissionDecisionReason", { decision: "block", reason, hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecisionReason: "Only a reason" } }, () => "hookSpecificOutput.permissionDecisionReason requires hookSpecificOutput.permissionDecision"],
          ] as const) {
            check(`prints ${label} (${name})`, prints(body, config), "invalid-json", closed ? ["unusable output"] : [], policy, entry, detail);
          }
        }
      }
      if (dialect === "codex" && has("Stop SubagentStop UserPromptSubmit", event)) {
        for (const entry of failureConfigs) {
          const { name, config } = entry;
          const closed = configFailsClosed(entry, dialect);
          const policy = closed ? "fail-closed" : "fail-open";
          check(`prints decision: approve (${name})`, prints({ decision: "approve" }, config), "invalid-json", closed ? ["unusable output"] : [], policy, entry, () => 'decision must be "block" or null');
        }
      }
      if (dialect === "codex" && event === "PermissionRequest") {
        for (const entry of failureConfigs) {
          const { name, config } = entry;
          const closed = configFailsClosed(entry, dialect);
          const policy = closed ? "fail-closed" : "fail-open";
          check(
            `prints named permissionDecision: allow (${name})`,
            prints({ hookSpecificOutput: { hookEventName: "PermissionRequest", permissionDecision: "allow" } }, config),
            "invalid-json",
            closed ? ["unusable output"] : [],
            policy,
            entry,
            () => "hookSpecificOutput.permissionDecision is not an accepted field",
          );
        }
      }
      if (dialect !== "antigravity") {
        check("exits 2 with a reason", ran({ exitCode: 2, stderr: reason }), "deny", ["exit code 2"]);
        checkDenial("prints continue: false", { continue: false }, ["continue: false"]);
      }
      for (const [answer, json] of Object.entries(denials(dialect, event))) {
        checkDenial(`prints ${answer}`, json, [answer]);
        for (const entry of failureConfigs) {
          const { name, config } = entry;
          const isBg = (entry.backgroundAgents ?? []).includes(dialect);
          const closed = configFailsClosed(entry, dialect);
          const honorsJson = dialect === "claude"
            ? !(closed && has(blockedBy["a failed hook"], event)) && event !== "WorktreeCreate" && event !== "WorktreeRemove"
            : dialect === "grok"
              ? has("Stop SubagentStop SubagentEnd", event) || (has("PreToolUse UserPromptSubmit", event) && has(blockedBy[answer], event))
              : false;
          if (honorsJson) {
            check(`exits 1 and prints ${answer} (${name})`, prints(json, { exitCode: 1, ...config }), "deny", [answer], undefined, entry);
          } else {
            const failsClosed = !isBg && (closed || has(defaultFailed["a failed hook"], event));
            const policy = failsClosed ? "fail-closed" : "fail-open";
            check(`exits 1 and prints ${answer} (${name})`, prints(json, { exitCode: 1, ...config }), policy, failsClosed ? ["a failed hook"] : [], policy, entry);
          }
        }
        if (dialect === "antigravity") continue;
        checkDenial(`prints ${answer} and continue: false`, { ...json, continue: false }, [answer, "continue: false"], true);
      }
      for (const [answer, runs] of Object.entries(failures)) {
        for (const { how, run, kind } of runs) {
          const effectiveRun = dialect === "claude" && event === "WorktreeCreate" && answer === "unusable output"
            ? { ...run, httpStatus: 200 }
            : run;
          for (const entry of failureConfigs) {
            const { name, config } = entry;
            const isHttp = effectiveRun.httpStatus !== undefined;
            const isBg = !isHttp && (entry.backgroundAgents ?? []).includes(dialect);
            const failsClosed = !isBg && (configFailsClosed(entry, dialect, isHttp) || has(defaultFailed[answer], event));
            const policy = failsClosed ? "fail-closed" : "fail-open";
            check(`${how} (${name})`, { ...effectiveRun, ...config }, kind ?? policy, failsClosed ? [answer] : [], policy, entry);
          }
        }
      }
      if (dialect === "antigravity") {
        for (const entry of failureConfigs) {
          const { name, config } = entry;
          const failsClosed = configFailsClosed(entry, dialect);
          const policy = failsClosed ? "fail-closed" : "fail-open";
          check(`exits 2 (${name})`, ran({ exitCode: 2, stderr: reason, ...config }), policy, failsClosed ? ["a failed hook"] : [], policy, entry);
        }
      }
    }
  }
  t.diagnostic(`${checked} cases`);
});

// One hook can answer in several ways at once, or in a form its agent refuses. Each row is one such answer, the page
// passage it comes from, and the note Packdeck should show; no note means that the answer blocks.
test("an answer blocks only in the form its agent accepts, and with whatever else the hook answered", () => {
  const goes = { continue: false, stopReason: "Enough for today." };
  const deny = (hookEventName?: string) => ({ hookSpecificOutput: { hookEventName, permissionDecision: "deny", permissionDecisionReason: reason } });
  const permDeny = (hookEventName?: string, extra: Record<string, unknown> = {}) => ({
    hookSpecificOutput: { ...(hookEventName !== undefined ? { hookEventName } : {}), decision: { behavior: "deny", message: reason, ...extra } },
  });
  const exit2 = { exitCode: 2, stderr: reason };
  const onFailureBlock = { onFailure: "block" as const };
  const ignoredFailClosed = { failClosed: true };
  const feedback = { hookSpecificOutput: { additionalContext: "Run the tests first." } };
  const rows: [HookDialect, string, Run, string?][] = [
    // Claude Code: "On PreToolUse, the tool call stays blocked with or without the field."
    ["claude", "PreToolUse", prints(goes, exit2)],
    ["claude", "PreToolUse", prints({ ...deny("PreToolUse"), ...goes })],
    // "Claude Code ignores continue: false from this event", and PreCompact and ConfigChange discard it.
    ["claude", "TaskCreated", prints(goes, exit2)],
    ["claude", "PreCompact", prints({ decision: "block", reason, ...goes })],
    ["claude", "ConfigChange", prints(goes, exit2)],
    // "On events such as Stop and SubagentStop, the field takes precedence over exit code 2."
    ["claude", "Stop", prints(goes, exit2), "A hook that returns continue: false cannot block Stop in Claude Code."],
    ["claude", "TeammateIdle", prints(goes, exit2), "A hook that returns continue: false cannot block TeammateIdle in Claude Code."],
    // The teammate goes idle "with the task still in progress".
    ["claude", "TaskCompleted", prints(goes, exit2)],
    ["claude", "task_completed", ran({ exitCode: 2, stderr: "sh: check.sh: No such file or directory" }), "Claude Code's documentation does not say that exit code 2 with a missing-file error blocks task_completed."],
    // "Claude Code assumes a missing script, so exit 2 is a non-blocking error."
    ["claude", "Stop", ran({ exitCode: 2, stderr: "sh: check.sh: No such file or directory" }), "Claude Code's documentation does not say that exit code 2 with a missing-file error blocks Stop."],
    ["claude", "PreToolUse", ran({ exitCode: 2, stderr: "sh: check.sh: No such file or directory" })],
    // hookSpecificOutput "requires a hookEventName field set to the event name", or PreToolUse on PreSkillShellCommand.
    ["claude", "PreToolUse", prints(deny()), "Claude Code's documentation does not say that permissionDecision: deny without a matching hookEventName blocks PreToolUse."],
    ["claude", "PreSkillShellCommand", prints(deny("PreToolUse"))],
    // onFailure: block covers output that "fails schema validation", while failClosed is ignored in Claude Code.
    ["claude", "PreToolUse", prints(deny(), onFailureBlock), "Claude Code blocks PreToolUse because it cannot use this answer."],
    ["claude", "PreToolUse", prints(deny(), ignoredFailClosed), "Claude Code's documentation does not say that permissionDecision: deny without a matching hookEventName blocks PreToolUse."],
    // Grok Build: "a valid decision JSON on stdout wins over the exit code", and continue: false overrides any blocks.
    ["grok", "Stop", prints({ decision: "approve" }, exit2), "Grok Build terminal's documentation does not say that exit code 2 with JSON on stdout blocks Stop."],
    ["grok", "Stop", prints(goes, exit2), "A hook that returns continue: false cannot block Stop in Grok Build terminal."],
    ["grok", "Stop", prints({ decision: "block", reason }, exit2)],
    // A stop hook's additionalContext keeps the agent working, as its feedback.
    ["grok", "Stop", prints(feedback, exit2)],
    ["grok", "SubagentStop", prints({ decision: "approve", ...feedback }, exit2)],
    ["grok", "SubagentEnd", prints({ ...feedback, ...goes }, exit2), "A hook that returns continue: false cannot block SubagentEnd in Grok Build terminal."],
    ["grok", "Stop", prints({ hookSpecificOutput: { additionalContext: " " } }, exit2), "Grok Build terminal's documentation does not say that exit code 2 with JSON on stdout blocks Stop."],
    ["grok", "Stop", prints({ decision: "deny", ...feedback }, exit2), "Grok Build terminal's documentation does not say that decision: deny blocks Stop."],
    ["grok", "PreToolUse", prints({ decision: "allow" }, exit2)],
    ["grok", "PreToolUse", prints(deny())],
    // Codex reads exit code 2 with "the blocking reason" on stderr, and its source reads nothing else then.
    ["codex", "PreToolUse", ran({ exitCode: 2 }), "Codex's documentation does not say that exit code 2 without a reason on stderr blocks PreToolUse."],
    ["codex", "PermissionRequest", ran({ exitCode: 2, stderr: " \n" }), "Codex's documentation does not say that exit code 2 without a reason on stderr blocks PermissionRequest."],
    ["codex", "Stop", ran({ exitCode: 2, stdout: "Run the tests first." }), "Codex's documentation does not say that exit code 2 without a reason on stderr blocks Stop."],
    ["codex", "Stop", prints(goes, exit2)],
    ["codex", "Stop", prints({ decision: "block" }), 'Codex refuses this Stop answer: reason must be a non-empty string when decision is "block".'],
    ["codex", "UserPromptSubmit", prints({ decision: "block", reason: " " }), 'Codex refuses this UserPromptSubmit answer: reason must be a non-empty string when decision is "block".'],
    ["codex", "PreToolUse", prints({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny" } }), 'Codex refuses this PreToolUse answer: hookSpecificOutput.permissionDecisionReason must be a non-empty string when permissionDecision is "deny".'],
    ["codex", "PreToolUse", prints({ ...deny("PreToolUse"), stopReason: "Frozen" }), "Codex refuses this PreToolUse answer: stopReason is not supported on PreToolUse."],
    // Codex's published wire structs use #[serde(deny_unknown_fields)] and reject wrong types or unknown fields on the
    // whole answer. Decision fields are Option<...> so null is absent only where that event actually has the field.
    ["codex", "PreToolUse", prints({ ...deny("PreToolUse"), decision: "deny" }), 'Codex refuses this PreToolUse answer: decision must be "approve", "block" or null.'],
    ["codex", "PreToolUse", prints({ ...deny("PreToolUse"), decision: "approve" })],
    ["codex", "PreToolUse", prints({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: null }, decision: "block", reason })],
    ["codex", "UserPromptSubmit", prints({ ...deny("UserPromptSubmit"), decision: "block", reason }), "Codex refuses this UserPromptSubmit answer: hookSpecificOutput.permissionDecision is not an accepted field."],
    ["codex", "UserPromptSubmit", prints({ decision: "block", reason, permission: "allow" }), "Codex refuses this UserPromptSubmit answer: permission is not an accepted field."],
    ["codex", "UserPromptSubmit", prints({ decision: null, ...goes })],
    ["codex", "Stop", prints({ decision: "approve", ...goes }), 'Codex refuses this Stop answer: decision must be "block" or null.'],
    ["codex", "SessionStart", prints({ decision: null, ...goes }), "Codex refuses this SessionStart answer: decision is not an accepted field."],
    // A failed hook blocks when it is set to onFailure: block, while failClosed is ignored in Codex.
    ["codex", "SessionStart", prints({ decision: "block", ...goes }, onFailureBlock), "Codex blocks SessionStart because it refuses this answer: decision is not an accepted field."],
    ["codex", "SessionStart", prints({ decision: "block", ...goes }, ignoredFailClosed), "Codex refuses this SessionStart answer: decision is not an accepted field."],
    ["codex", "PermissionRequest", ran({ exitCode: 2, ...onFailureBlock }), "Codex blocks PermissionRequest because it cannot use this answer."],
    ["codex", "PermissionRequest", ran({ exitCode: 2, ...ignoredFailClosed }), "Codex's documentation does not say that exit code 2 without a reason on stderr blocks PermissionRequest."],
    // Codex "replaces the tool result" with the hook's feedback, unless the answer has a field this event does not support.
    ["codex", "PostToolUse", prints({ decision: "block", reason, suppressOutput: true }), "A hook cannot block PostToolUse in Codex, because the tool already ran. It can still withhold the tool's result from the model, but Codex refuses this answer: suppressOutput is not supported on PostToolUse."],
    ["codex", "PostToolUse", ran({ exitCode: 2, ...onFailureBlock }), "A hook cannot block PostToolUse in Codex, because the tool already ran. It can still withhold the tool's result from the model, as Codex does here because it cannot use this answer."],
    ["codex", "PostCompact", ran({ ...exit2, ...onFailureBlock }), "A hook cannot block PostCompact in Codex, because the chat is already compacted. It can still make Codex stop there, as Codex does here because it cannot use this answer."],
    // Copilot: "exit 2 always denies", and an agentStop block needs a nonempty reason.
    ["copilot", "preToolUse", prints({ permissionDecision: "allow" }, exit2)],
    ["copilot", "agentStop", prints({ decision: "block" }), "GitHub Copilot CLI's documentation does not say that decision: block without a reason blocks agentStop."],
    // PermissionRequest denials across Claude Code, Codex, and GitHub Copilot CLI.
    ["claude", "PermissionRequest", prints(permDeny("PermissionRequest"))],
    ["claude", "PermissionRequest", prints({ hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "deny" } } })],
    ["claude", "PermissionRequest", prints(permDeny("PermissionRequest", { interrupt: true }))],
    ["claude", "PermissionRequest", prints({ ...permDeny("PermissionRequest"), ...goes })],
    ["claude", "PermissionRequest", prints(permDeny()), "Claude Code's documentation does not say that decision.behavior: deny without a matching hookEventName blocks PermissionRequest."],
    ["claude", "PermissionRequest", prints(permDeny("PreToolUse")), "Claude Code's documentation does not say that decision.behavior: deny without a matching hookEventName blocks PermissionRequest."],
    ["claude", "PermissionRequest", prints(permDeny(), onFailureBlock), "Claude Code blocks PermissionRequest because it cannot use this answer."],
    ["claude", "PermissionRequest", prints(permDeny(), ignoredFailClosed), "Claude Code's documentation does not say that decision.behavior: deny without a matching hookEventName blocks PermissionRequest."],
    ["claude", "PreToolUse", prints(permDeny("PreToolUse")), "Claude Code's documentation does not say that decision.behavior: deny blocks PreToolUse."],
    ["claude", "PermissionRequest", prints({ hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "DENY" } } }), "Claude Code's documentation does not say that this decision blocks PermissionRequest."],
    ["codex", "PermissionRequest", prints(permDeny("PermissionRequest"))],
    ["codex", "PermissionRequest", prints({ hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "deny" } } })],
    ["codex", "PermissionRequest", prints(permDeny("PermissionRequest", { interrupt: false, updatedInput: null, updatedPermissions: null }))],
    ["codex", "permission_request", prints(permDeny("PermissionRequest"))],
    ["codex", "PermissionRequest", prints(permDeny()), "Codex refuses this PermissionRequest answer: hookSpecificOutput.hookEventName is required."],
    ["codex", "PermissionRequest", prints(permDeny(), onFailureBlock), "Codex blocks PermissionRequest because it refuses this answer: hookSpecificOutput.hookEventName is required."],
    ["codex", "PermissionRequest", prints(permDeny(), ignoredFailClosed), "Codex refuses this PermissionRequest answer: hookSpecificOutput.hookEventName is required."],
    ["codex", "PermissionRequest", prints(permDeny("PermissionRequest", { interrupt: true })), "Codex refuses this PermissionRequest answer: hookSpecificOutput.decision.interrupt: true is not supported on PermissionRequest."],
    ["codex", "PermissionRequest", prints(permDeny("PermissionRequest", { interrupt: true }), onFailureBlock), "Codex blocks PermissionRequest because it refuses this answer: hookSpecificOutput.decision.interrupt: true is not supported on PermissionRequest."],
    ["codex", "PermissionRequest", prints(permDeny("PermissionRequest", { interrupt: true }), ignoredFailClosed), "Codex refuses this PermissionRequest answer: hookSpecificOutput.decision.interrupt: true is not supported on PermissionRequest."],
    ["codex", "PermissionRequest", prints(permDeny("PermissionRequest", { updatedInput: { command: "ls" } })), "Codex refuses this PermissionRequest answer: hookSpecificOutput.decision.updatedInput is not supported on PermissionRequest."],
    ["codex", "PermissionRequest", prints(permDeny("PermissionRequest", { updatedPermissions: [] })), "Codex refuses this PermissionRequest answer: hookSpecificOutput.decision.updatedPermissions is not supported on PermissionRequest."],
    ["codex", "PermissionRequest", prints({ ...permDeny("PermissionRequest"), stopReason: "Frozen" }), "Codex refuses this PermissionRequest answer: stopReason is not supported on PermissionRequest."],
    ["codex", "PermissionRequest", prints({ ...permDeny("PermissionRequest"), suppressOutput: true }), "Codex refuses this PermissionRequest answer: suppressOutput is not supported on PermissionRequest."],
    ["codex", "PermissionRequest", prints({ ...permDeny("PermissionRequest"), continue: false }), "Codex refuses this PermissionRequest answer: continue: false is not supported on PermissionRequest."],
    ["codex", "PermissionRequest", prints({ ...permDeny("PermissionRequest"), decision: "approve" }), "Codex refuses this PermissionRequest answer: decision is not an accepted field."],
    ["codex", "PermissionRequest", prints({ hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "deny", message: reason }, permissionDecision: "allow" } }), "Codex refuses this PermissionRequest answer: hookSpecificOutput.permissionDecision is not an accepted field."],
    ["codex", "PreToolUse", prints({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason, decision: { behavior: "allow" } } }), "Codex refuses this PreToolUse answer: hookSpecificOutput.decision is not an accepted field."],
    ["copilot", "permissionRequest", prints({ behavior: "deny", message: reason })],
    ["copilot", "permissionRequest", prints({ behavior: "deny" })],
    ["copilot", "permissionRequest", prints({ behavior: "deny", interrupt: true, message: reason })],
    ["copilot", "PermissionRequest", prints({ behavior: "deny", message: reason })],
    ["copilot", "permissionRequest", prints({ behavior: "allow" }, exit2)],
    ["copilot", "preToolUse", prints({ behavior: "deny", message: reason }), "GitHub Copilot CLI's documentation does not say that behavior: deny blocks preToolUse."],
    ["copilot", "permissionRequest", prints({ behavior: "DENY" }), "GitHub Copilot CLI's documentation does not say that this decision blocks permissionRequest."],
    // On exit codes other than 0 or 2, Claude Code still lets valid JSON fields decide (unless the event is
    // WorktreeCreate/WorktreeRemove or onFailure is block on an event where failures can block), and Grok Build honors
    // a PreToolUse deny, UserPromptSubmit block or Stop decision on stdout.
    ["claude", "PreToolUse", prints(deny("PreToolUse"), { exitCode: 1 })],
    ["claude", "PreToolUse", prints({ decision: "block", reason }, { exitCode: 1 })],
    ["claude", "UserPromptSubmit", prints({ decision: "block", reason }, { exitCode: 1 })],
    ["claude", "PermissionRequest", prints(permDeny("PermissionRequest"), { exitCode: 1 })],
    ["claude", "Stop", prints({ decision: "block", reason }, { exitCode: 1, ...onFailureBlock })],
    ["claude", "SubagentStop", prints({ decision: "block", reason }, { exitCode: 1, ...onFailureBlock })],
    ["claude", "TaskCompleted", prints({ decision: "block", reason }, { exitCode: 1, ...onFailureBlock })],
    ["claude", "TeammateIdle", prints({ decision: "block", reason }, { exitCode: 1, ...onFailureBlock })],
    ["grok", "PreToolUse", prints({ decision: "deny", reason }, { exitCode: 1 })],
    ["grok", "PreToolUse", prints({ decision: "deny", reason, updatedInput: { command: "ls" } }, { exitCode: 1 })],
    ["grok", "PreToolUse", prints(deny("PreToolUse"), { exitCode: 1 })],
    ["grok", "UserPromptSubmit", prints({ decision: "block", reason }, { exitCode: 1 })],
    ["grok", "Stop", prints({ decision: "block", reason }, { exitCode: 1 })],
    ["grok", "SubagentStop", prints({ decision: "block", reason }, { exitCode: 1 })],
    ["grok", "SubagentEnd", prints({ decision: "block", reason }, { exitCode: 1 })],
    ["grok", "Stop", prints(goes, { exitCode: 1 }), "A hook that returns continue: false cannot block Stop in Grok Build terminal."],
    ["grok", "SubagentEnd", prints({ ...feedback, ...goes }, { exitCode: 1 }), "A hook that returns continue: false cannot block SubagentEnd in Grok Build terminal."],
  ];
  for (const [dialect, event, run, note] of rows) {
    const { kind, blocksAction, blockNote } = parseHookVerdict({ dialect, event, ...run });
    const blocks = !note || / blocks \w+ because it (?:cannot use|refuses) this answer/.test(note);
    assert.deepEqual({ kind, blocksAction, blockNote }, { kind: "deny", blocksAction: blocks, blockNote: note }, `${dialect} ${event} exits ${run.exitCode} and prints ${run.stdout}`);
  }
  // Null on nested permissionDecision is absent only for Codex; Claude Code and Grok Build treat null as invalid JSON.
  for (const [dialect, closedExtra] of [["claude", onFailureBlock], ["grok", { failClosed: true }]] as const) {
    const nullPermPayload = { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: null }, decision: "block", reason, ...goes };
    const openNull = parseHookVerdict({ dialect, event: "PreToolUse", ...prints(nullPermPayload) });
    assert.deepEqual({ kind: openNull.kind, blocksAction: openNull.blocksAction }, { kind: "invalid-json", blocksAction: false }, `${dialect} null permissionDecision open`);
    const closedNull = parseHookVerdict({ dialect, event: "PreToolUse", ...prints(nullPermPayload, closedExtra) });
    assert.deepEqual({ kind: closedNull.kind, blocksAction: closedNull.blocksAction }, { kind: "invalid-json", blocksAction: true }, `${dialect} null permissionDecision closed`);
  }
  // Grok Build stop additionalContext keeps the agent working on exit 0 and exit 1 while preserving injectedContext.
  for (const exitCode of [0, 1]) {
    const stopFb = parseHookVerdict({ dialect: "grok", event: "Stop", ...prints(feedback, { exitCode }) });
    assert.deepEqual(
      { kind: stopFb.kind, blocksAction: stopFb.blocksAction, injectedContext: stopFb.injectedContext, blockNote: stopFb.blockNote },
      { kind: "inject", blocksAction: true, injectedContext: "Run the tests first.", blockNote: undefined },
      `grok Stop feedback exit ${exitCode}`,
    );
    const subApproveFb = parseHookVerdict({ dialect: "grok", event: "SubagentStop", ...prints({ decision: "approve", ...feedback }, { exitCode }) });
    assert.deepEqual(
      { kind: subApproveFb.kind, blocksAction: subApproveFb.blocksAction, injectedContext: subApproveFb.injectedContext, blockNote: subApproveFb.blockNote },
      { kind: "inject", blocksAction: true, injectedContext: "Run the tests first.", blockNote: undefined },
      `grok SubagentStop approve+feedback exit ${exitCode}`,
    );
  }
  // Claude Code exit 1 with valid allow JSON decides from JSON when fail-open, counts as a failure with onFailure: block
  // on events where failures block, and always fails on WorktreeCreate and WorktreeRemove (with removal qualified).
  const claudeExit1Allow = parseHookVerdict({
    dialect: "claude",
    event: "PreToolUse",
    ...prints({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow" } }, { exitCode: 1 }),
  });
  assert.deepEqual({ kind: claudeExit1Allow.kind, blocksAction: claudeExit1Allow.blocksAction }, { kind: "allow", blocksAction: false });
  const claudeExit1ClosedAllow = parseHookVerdict({
    dialect: "claude",
    event: "PreToolUse",
    ...prints({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow" } }, { exitCode: 1, ...onFailureBlock }),
  });
  assert.deepEqual({ kind: claudeExit1ClosedAllow.kind, blocksAction: claudeExit1ClosedAllow.blocksAction }, { kind: "fail-closed", blocksAction: true });
  const claudeExit1ClosedDeny = parseHookVerdict({
    dialect: "claude",
    event: "PreToolUse",
    ...prints(deny("PreToolUse"), { exitCode: 1, ...onFailureBlock }),
  });
  assert.deepEqual({ kind: claudeExit1ClosedDeny.kind, blocksAction: claudeExit1ClosedDeny.blocksAction }, { kind: "fail-closed", blocksAction: true });
  const claudeStopBareCrash = parseHookVerdict({
    dialect: "claude",
    event: "Stop",
    ...ran({ exitCode: 1, stderr: "crash", ...onFailureBlock }),
  });
  assert.deepEqual(
    { kind: claudeStopBareCrash.kind, blocksAction: claudeStopBareCrash.blocksAction, blockNote: claudeStopBareCrash.blockNote },
    { kind: "fail-closed", blocksAction: false, blockNote: "Claude Code's documentation does not say that a failed hook blocks Stop." },
  );
  const claudeWtCreateExit1 = parseHookVerdict({
    dialect: "claude",
    event: "WorktreeCreate",
    ...prints({ hookSpecificOutput: { hookEventName: "WorktreeCreate", worktreePath: "/tmp/wt" } }, { exitCode: 1 }),
  });
  assert.deepEqual({ kind: claudeWtCreateExit1.kind, blocksAction: claudeWtCreateExit1.blocksAction }, { kind: "fail-closed", blocksAction: true });
  const claudeWtRemoveExit1 = parseHookVerdict({
    dialect: "claude",
    event: "WorktreeRemove",
    ...prints({ decision: "allow" }, { exitCode: 1 }),
  });
  assert.deepEqual(
    { kind: claudeWtRemoveExit1.kind, blocksAction: claudeWtRemoveExit1.blocksAction, blockNote: claudeWtRemoveExit1.blockNote },
    { kind: "fail-closed", blocksAction: true, blockNote: "Claude Code fails WorktreeRemove on a non-zero exit if the directory still exists." },
  );

  // Claude Code Stop and SubagentStop named additionalContext keeps Claude working on exit 0 and exit 1 while
  // preserving injectedContext and continue: false precedence; unnamed hookSpecificOutput fails schema validation.
  for (const event of ["Stop", "SubagentStop"] as const) {
    for (const exitCode of [0, 1]) {
      for (const extra of [{}, onFailureBlock]) {
        const fb = parseHookVerdict({
          dialect: "claude",
          event,
          ...prints({ hookSpecificOutput: { hookEventName: event, additionalContext: "Run the tests first." } }, { exitCode, ...extra }),
        });
        assert.deepEqual(
          { kind: fb.kind, blocksAction: fb.blocksAction, injectedContext: fb.injectedContext, blockNote: fb.blockNote },
          { kind: "inject", blocksAction: true, injectedContext: "Run the tests first.", blockNote: undefined },
          `claude ${event} feedback exit ${exitCode} ${JSON.stringify(extra)}`,
        );
        const override = parseHookVerdict({
          dialect: "claude",
          event,
          ...prints({ continue: false, hookSpecificOutput: { hookEventName: event, additionalContext: "Run the tests first." } }, { exitCode, ...extra }),
        });
        assert.deepEqual(
          { kind: override.kind, blocksAction: override.blocksAction, blockNote: override.blockNote },
          { kind: "deny", blocksAction: false, blockNote: `A hook that returns continue: false cannot block ${event} in Claude Code.` },
          `claude ${event} continue:false override exit ${exitCode}`,
        );
      }
    }
    const unnamed = parseHookVerdict({ dialect: "claude", event, ...prints({ hookSpecificOutput: { additionalContext: "Run the tests first." } }) });
    assert.deepEqual({ kind: unnamed.kind, blocksAction: unnamed.blocksAction }, { kind: "invalid-json", blocksAction: false }, `claude ${event} unnamed additionalContext`);
  }
  // Claude Code and Codex reject malformed non-denial responses under the hook's failure policy while honoring valid rewrites.
  for (const [label, dialect, event, payload] of [
    ["claude allow missing hookEventName", "claude", "PreToolUse", { hookSpecificOutput: { permissionDecision: "allow" } }],
    ["claude allow wrong hookEventName", "claude", "PreToolUse", { hookSpecificOutput: { hookEventName: "PostToolUse", permissionDecision: "allow" } }],
    ["claude continue:false with nested allow missing hookEventName", "claude", "PreToolUse", { continue: false, hookSpecificOutput: { permissionDecision: "allow" } }],
    ["claude continue:false with unrecognized decision", "claude", "PreToolUse", { continue: false, decision: "bogus" }],
    ["claude ask missing hookEventName", "claude", "PreToolUse", { hookSpecificOutput: { permissionDecision: "ask" } }],
    ["codex ask", "codex", "PreToolUse", { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "ask", permissionDecisionReason: "Confirm" } }],
    ["codex allow without updatedInput", "codex", "PreToolUse", { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow" } }],
    ["codex updatedInput without allow", "codex", "PreToolUse", { hookSpecificOutput: { hookEventName: "PreToolUse", updatedInput: { command: "ls" } } }],
    ["codex lone decision approve", "codex", "PreToolUse", { decision: "approve" }],
    ["codex PreToolUse block with lone nested permissionDecisionReason", "codex", "PreToolUse", { decision: "block", reason, hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecisionReason: "Only a reason" } }],
    ["codex PreToolUse block with lone nested updatedInput", "codex", "PreToolUse", { decision: "block", reason, hookSpecificOutput: { hookEventName: "PreToolUse", updatedInput: { command: "ls" } } }],
    ["codex PreToolUse rewrite with non-callable decision.toString", "codex", "PreToolUse", { decision: { toString: null }, hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow", updatedInput: { command: "ls" } } }],
    ["codex Stop decision approve", "codex", "Stop", { decision: "approve" }],
    ["codex SubagentStop decision approve", "codex", "SubagentStop", { decision: "approve" }],
    ["codex UserPromptSubmit decision approve", "codex", "UserPromptSubmit", { decision: "approve" }],
    ["codex PermissionRequest permissionDecision allow", "codex", "PermissionRequest", { hookSpecificOutput: { hookEventName: "PermissionRequest", permissionDecision: "allow" } }],
    ["codex rewrite missing hookEventName", "codex", "PreToolUse", { hookSpecificOutput: { permissionDecision: "allow", updatedInput: { command: "ls" } } }],
  ] as const) {
    const openV = parseHookVerdict({ dialect, event, ...prints(payload) });
    assert.deepEqual({ kind: openV.kind, blocksAction: openV.blocksAction }, { kind: "invalid-json", blocksAction: false }, `${label} default`);
    const closedV = parseHookVerdict({ dialect, event, ...prints(payload, onFailureBlock) });
    assert.deepEqual({ kind: closedV.kind, failPolicy: closedV.failPolicy, blocksAction: closedV.blocksAction }, { kind: "invalid-json", failPolicy: "fail-closed", blocksAction: true }, `${label} onFailure: block`);
  }
  // With the required hookEventName, continue: false beside nested allow still does not block Claude Code PreToolUse.
  const claudeContinueNamedAllow = parseHookVerdict({
    dialect: "claude",
    event: "PreToolUse",
    ...prints({ continue: false, hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow" } }, onFailureBlock),
  });
  assert.deepEqual(
    { kind: claudeContinueNamedAllow.kind, blocksAction: claudeContinueNamedAllow.blocksAction, blockNote: claudeContinueNamedAllow.blockNote },
    { kind: "deny", blocksAction: false, blockNote: "Claude Code's documentation does not say that continue: false blocks PreToolUse." },
  );
  // Codex optional null decision and nested permissionDecision: null allow top-level decision: block; nested PreToolUse
  // rewrite wins over top-level decision: approve; non-callable decision.toString beside a nested denial does not throw.
  for (const extra of [{}, onFailureBlock]) {
    const codexNullDecision = parseHookVerdict({ dialect: "codex", event: "PreToolUse", ...prints({ decision: null }, extra) });
    assert.deepEqual({ kind: codexNullDecision.kind, blocksAction: codexNullDecision.blocksAction }, { kind: "allow", blocksAction: false }, `codex PreToolUse decision:null ${JSON.stringify(extra)}`);
    const codexNullNestedBlock = parseHookVerdict({
      dialect: "codex",
      event: "PreToolUse",
      ...prints({ decision: "block", reason, hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: null } }, extra),
    });
    assert.deepEqual(
      { kind: codexNullNestedBlock.kind, blocksAction: codexNullNestedBlock.blocksAction, blockNote: codexNullNestedBlock.blockNote },
      { kind: "deny", blocksAction: true, blockNote: undefined },
      `codex PreToolUse decision:block with nested permissionDecision:null ${JSON.stringify(extra)}`,
    );
    const codexNestedPrecedence = parseHookVerdict({
      dialect: "codex",
      event: "PreToolUse",
      ...prints({ decision: "approve", hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow", updatedInput: { command: "ls" } } }, extra),
    });
    assert.deepEqual(
      { kind: codexNestedPrecedence.kind, blocksAction: codexNestedPrecedence.blocksAction, updatedInput: codexNestedPrecedence.updatedInput },
      { kind: "rewrite", blocksAction: false, updatedInput: { command: "ls" } },
      `codex PreToolUse nested precedence ${JSON.stringify(extra)}`,
    );
  }
  const codexBadObjDenyOpen = parseHookVerdict({
    dialect: "codex",
    event: "PreToolUse",
    ...prints({ decision: { toString: null }, hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason } }),
  });
  assert.deepEqual(
    { kind: codexBadObjDenyOpen.kind, blocksAction: codexBadObjDenyOpen.blocksAction, blockNote: codexBadObjDenyOpen.blockNote },
    { kind: "deny", blocksAction: false, blockNote: 'Codex refuses this PreToolUse answer: decision must be "approve", "block" or null.' },
  );
  const codexBadObjDenyClosed = parseHookVerdict({
    dialect: "codex",
    event: "PreToolUse",
    ...prints({ decision: { toString: null }, hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason } }, onFailureBlock),
  });
  assert.deepEqual(
    { kind: codexBadObjDenyClosed.kind, blocksAction: codexBadObjDenyClosed.blocksAction, blockNote: codexBadObjDenyClosed.blockNote },
    { kind: "deny", blocksAction: true, blockNote: 'Codex blocks PreToolUse because it refuses this answer: decision must be "approve", "block" or null.' },
  );
  // Background command hooks never promise failure blocking in Claude Code (async/asyncRewake) or Codex (async), while
  // synchronous controls block on failure.
  for (const bg of [{ async: true }, { asyncRewake: true }] as const) {
    const claudeBg = parseHookVerdict({ dialect: "claude", event: "PreToolUse", ...ran({ exitCode: 1, stderr: "boom", ...onFailureBlock, ...bg }) });
    assert.deepEqual(
      { kind: claudeBg.kind, failPolicy: claudeBg.failPolicy, blocksAction: claudeBg.blocksAction, blockNote: claudeBg.blockNote },
      { kind: "fail-open", failPolicy: "fail-open", blocksAction: false, blockNote: "A background command hook cannot block PreToolUse in Claude Code." },
      `claude ${JSON.stringify(bg)}`,
    );
  }
  const claudeSync = parseHookVerdict({ dialect: "claude", event: "PreToolUse", ...ran({ exitCode: 1, stderr: "boom", ...onFailureBlock }) });
  assert.deepEqual({ kind: claudeSync.kind, blocksAction: claudeSync.blocksAction }, { kind: "fail-closed", blocksAction: true });
  const codexBg = parseHookVerdict({ dialect: "codex", event: "PreToolUse", ...ran({ exitCode: 1, stderr: "boom", ...onFailureBlock, async: true }) });
  assert.deepEqual(
    { kind: codexBg.kind, failPolicy: codexBg.failPolicy, blocksAction: codexBg.blocksAction, blockNote: codexBg.blockNote },
    { kind: "fail-open", failPolicy: "fail-open", blocksAction: false, blockNote: 'Codex skips async command hooks configured with onFailure: "block".' },
  );
  const codexSync = parseHookVerdict({ dialect: "codex", event: "PreToolUse", ...ran({ exitCode: 1, stderr: "boom", ...onFailureBlock }) });
  assert.deepEqual({ kind: codexSync.kind, blocksAction: codexSync.blocksAction }, { kind: "fail-closed", blocksAction: true });
  for (const dialect of ["claude", "codex"] as const) {
    const validRewrite = parseHookVerdict({
      dialect,
      event: "PreToolUse",
      ...prints({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow", updatedInput: { command: "ls" } } }, onFailureBlock),
    });
    assert.deepEqual(
      { kind: validRewrite.kind, blocksAction: validRewrite.blocksAction, updatedInput: validRewrite.updatedInput },
      { kind: "rewrite", blocksAction: false, updatedInput: { command: "ls" } },
      `${dialect} valid PreToolUse rewrite`,
    );
  }
  const claudePreSkillAllow = parseHookVerdict({
    dialect: "claude",
    event: "PreSkillShellCommand",
    ...prints({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow" } }, onFailureBlock),
  });
  assert.deepEqual({ kind: claudePreSkillAllow.kind, blocksAction: claudePreSkillAllow.blocksAction }, { kind: "allow", blocksAction: false });

  // Grok Build terminal exit 1 drops non-deny rewrites, honors Stop approve JSON, and fails on PreToolUse allow when failClosed.
  const grokExit1Rewrite = parseHookVerdict({
    dialect: "grok",
    event: "PreToolUse",
    ...prints({ decision: "allow", updatedInput: { command: "ls" } }, { exitCode: 1 }),
  });
  assert.deepEqual({ kind: grokExit1Rewrite.kind, blocksAction: grokExit1Rewrite.blocksAction, updatedInput: grokExit1Rewrite.updatedInput }, { kind: "fail-open", blocksAction: false, updatedInput: undefined });
  const grokExit1ClosedAllow = parseHookVerdict({
    dialect: "grok",
    event: "PreToolUse",
    ...prints({ decision: "allow" }, { exitCode: 1, failClosed: true }),
  });
  assert.deepEqual({ kind: grokExit1ClosedAllow.kind, blocksAction: grokExit1ClosedAllow.blocksAction }, { kind: "fail-closed", blocksAction: true });
  const grokExit1DenyDropsRewrite = parseHookVerdict({
    dialect: "grok",
    event: "PreToolUse",
    ...prints({ decision: "deny", reason, updatedInput: { command: "ls" } }, { exitCode: 1 }),
  });
  assert.deepEqual({ kind: grokExit1DenyDropsRewrite.kind, blocksAction: grokExit1DenyDropsRewrite.blocksAction, updatedInput: grokExit1DenyDropsRewrite.updatedInput }, { kind: "deny", blocksAction: true, updatedInput: undefined });
  const grokExit1StopApprove = parseHookVerdict({
    dialect: "grok",
    event: "Stop",
    ...prints({ decision: "approve" }, { exitCode: 1 }),
  });
  assert.deepEqual({ kind: grokExit1StopApprove.kind, blocksAction: grokExit1StopApprove.blocksAction }, { kind: "allow", blocksAction: false });
  // Codex does not honor JSON on exit 1.
  const codexExit1Deny = parseHookVerdict({
    dialect: "codex",
    event: "PreToolUse",
    ...prints({ decision: "block", reason }, { exitCode: 1 }),
  });
  assert.deepEqual({ kind: codexExit1Deny.kind, blocksAction: codexExit1Deny.blocksAction }, { kind: "fail-open", blocksAction: false });

  // Copilot preToolUse non-zero exit other than 2 fails closed even when stdout prints permissionDecision: allow.
  const copilotErr = parseHookVerdict({
    dialect: "copilot",
    event: "preToolUse",
    ...prints({ permissionDecision: "allow" }, { exitCode: 1, stderr: "boom" }),
  });
  assert.deepEqual({ kind: copilotErr.kind, blocksAction: copilotErr.blocksAction, blockNote: copilotErr.blockNote }, { kind: "fail-closed", blocksAction: true, blockNote: undefined });

  // "Plain-text stdout from a command hook isn't a failure" in Claude Code, and Codex wants JSON only from a stop hook.
  const chatty: [HookDialect, string, Partial<Run>, string?][] = [
    ["claude", "PreToolUse", {}, "Claude Code's documentation does not say that plain text on stdout blocks PreToolUse."],
    ["claude", "PreToolUse", { httpStatus: 200 }],
    ["codex", "PreToolUse", {}, "Codex's documentation does not say that plain text on stdout blocks PreToolUse."],
    ["codex", "Stop", {}],
  ];
  for (const [dialect, event, how, note] of chatty) {
    const { blocksAction, blockNote } = parseHookVerdict({ dialect, event, ...ran({ stdout: "Checked 3 files.", ...onFailureBlock, ...how }) });
    assert.deepEqual({ blocksAction, blockNote }, { blocksAction: !note, blockNote: note }, `${dialect} ${event} prints plain text`);
  }
  // Claude Code WorktreeCreate command hooks read the last non-empty ANSI-stripped stdout line as the worktree path;
  // empty or ANSI-only stdout and HTTP 200 without worktreePath fail closed, while a path or HTTP worktreePath allows.
  const wtPlain = parseHookVerdict({ dialect: "claude", event: "WorktreeCreate", ...ran({ stdout: "/tmp/worktree-1\n" }) });
  assert.deepEqual(
    { kind: wtPlain.kind, blocksAction: wtPlain.blocksAction, reason: wtPlain.reason, blockNote: wtPlain.blockNote },
    { kind: "allow", blocksAction: false, reason: "WorktreeCreate returned path /tmp/worktree-1.", blockNote: undefined },
  );
  const wtBannerAnsi = parseHookVerdict({ dialect: "claude", event: "WorktreeCreate", ...ran({ stdout: "\x1b[32mbanner\x1b[0m\n\x1b[36m/tmp/worktree-2\x1b[0m\n" }) });
  assert.deepEqual(
    { kind: wtBannerAnsi.kind, blocksAction: wtBannerAnsi.blocksAction, reason: wtBannerAnsi.reason },
    { kind: "allow", blocksAction: false, reason: "WorktreeCreate returned path /tmp/worktree-2." },
  );
  const wtAnsiOnly = parseHookVerdict({ dialect: "claude", event: "WorktreeCreate", ...ran({ stdout: "\x1b[0m\n" }) });
  assert.deepEqual({ kind: wtAnsiOnly.kind, blocksAction: wtAnsiOnly.blocksAction, blockNote: wtAnsiOnly.blockNote }, { kind: "fail-closed", blocksAction: true, blockNote: undefined });
  const wtEmpty = parseHookVerdict({ dialect: "claude", event: "WorktreeCreate", ...ran({ stdout: "  \n" }) });
  assert.deepEqual({ kind: wtEmpty.kind, blocksAction: wtEmpty.blocksAction, blockNote: wtEmpty.blockNote }, { kind: "fail-closed", blocksAction: true, blockNote: undefined });
  const wtHttpEmpty = parseHookVerdict({ dialect: "claude", event: "WorktreeCreate", ...ran({ stdout: "", httpStatus: 200 }) });
  assert.deepEqual({ kind: wtHttpEmpty.kind, blocksAction: wtHttpEmpty.blocksAction, blockNote: wtHttpEmpty.blockNote }, { kind: "fail-closed", blocksAction: true, blockNote: undefined });
  for (const badBody of [
    {},
    { hookSpecificOutput: { hookEventName: "WorktreeCreate" } },
    { hookSpecificOutput: { hookEventName: "WorktreeCreate", worktreePath: "  " } },
    { hookSpecificOutput: { hookEventName: "PreToolUse", worktreePath: "/tmp/wt" } },
  ]) {
    const v = parseHookVerdict({ dialect: "claude", event: "WorktreeCreate", ...prints(badBody, { httpStatus: 200 }) });
    assert.deepEqual({ kind: v.kind, failPolicy: v.failPolicy, blocksAction: v.blocksAction, blockNote: v.blockNote }, { kind: "invalid-json", failPolicy: "fail-closed", blocksAction: true, blockNote: undefined }, JSON.stringify(badBody));
  }
  const wtHttpOk = parseHookVerdict({
    dialect: "claude",
    event: "WorktreeCreate",
    ...prints({ hookSpecificOutput: { hookEventName: "WorktreeCreate", worktreePath: "/tmp/wt" } }, { httpStatus: 200 }),
  });
  assert.deepEqual({ kind: wtHttpOk.kind, blocksAction: wtHttpOk.blocksAction, blockNote: wtHttpOk.blockNote }, { kind: "allow", blocksAction: false, blockNote: undefined });

  // Grok Build desktop permission hooks block on any response missing a valid permission field, even with failClosed unset,
  // while leaving recognized denials as deny and non-permission events unaffected.
  for (const event of ["preToolUse", "beforeShellExecution", "beforeMCPExecution", "beforeReadFile", "beforeTabFileRead", "subagentStart"]) {
    for (const badPerm of [
      {},
      { decision: "allow" },
      { decision: "ask" },
      { user_message: "Looks fine" },
      { updated_input: { command: "ls" } },
      { additional_context: "Extra note" },
      { permission: "ALLOW" },
    ]) {
      const v = parseHookVerdict({ dialect: "cursor", event, ...prints(badPerm) });
      assert.deepEqual(
        { kind: v.kind, failPolicy: v.failPolicy, blocksAction: v.blocksAction, blockNote: v.blockNote },
        { kind: "invalid-json", failPolicy: "fail-closed", blocksAction: true, blockNote: undefined },
        `cursor ${event} ${JSON.stringify(badPerm)}`,
      );
    }
    const okAllow = parseHookVerdict({ dialect: "cursor", event, ...prints({ permission: "allow" }) });
    assert.deepEqual({ kind: okAllow.kind, blocksAction: okAllow.blocksAction }, { kind: "allow", blocksAction: false }, `cursor ${event} allow`);
    const okRewrite = parseHookVerdict({ dialect: "cursor", event, ...prints({ permission: "allow", updated_input: { command: "ls" } }) });
    assert.deepEqual({ kind: okRewrite.kind, blocksAction: okRewrite.blocksAction, updatedInput: okRewrite.updatedInput }, { kind: "rewrite", blocksAction: false, updatedInput: { command: "ls" } }, `cursor ${event} rewrite`);
    const okAsk = parseHookVerdict({ dialect: "cursor", event, ...prints({ permission: "ask", user_message: "Confirm?" }) });
    assert.deepEqual({ kind: okAsk.kind, blocksAction: okAsk.blocksAction }, { kind: "ask", blocksAction: false }, `cursor ${event} ask`);
    const denyNoPerm = parseHookVerdict({ dialect: "cursor", event, ...prints({ decision: "deny", reason }) });
    assert.deepEqual(
      { kind: denyNoPerm.kind, blocksAction: denyNoPerm.blocksAction, blockNote: denyNoPerm.blockNote },
      { kind: "deny", blocksAction: true, blockNote: `Grok Build desktop blocks ${event} because it cannot use this answer.` },
      `cursor ${event} decision deny`,
    );
  }
  for (const event of ["beforeSubmitPrompt", "postToolUse", "stop"]) {
    assert.equal(parseHookVerdict({ dialect: "cursor", event, ...prints({}) }).kind, "allow", `cursor ${event} empty object`);
    assert.equal(parseHookVerdict({ dialect: "cursor", event, ...prints({ additional_context: "Note" }) }).kind, "inject", `cursor ${event} inject`);
  }
});

test("hookFailPolicyLabel and ignoredFailureSettingWarning reflect each agent's documented setting and defaults", () => {
  const base = { harnesses: [], kind: "command" as const };
  assert.equal(hookFailPolicyLabel({ ...base, rootId: "claude", event: "PreToolUse", onFailure: "block" }), "Fail-closed");
  assert.equal(hookFailPolicyLabel({ ...base, rootId: "claude", event: "PreToolUse", onFailure: "block", async: true }), "Fail-open (background)");
  assert.equal(hookFailPolicyLabel({ ...base, rootId: "claude", event: "PreToolUse", onFailure: "block", asyncRewake: true }), "Fail-open (background)");
  assert.equal(hookFailPolicyLabel({ ...base, rootId: "claude", event: "WorktreeCreate", async: true }), "Fail-open (background)");
  assert.equal(hookFailPolicyLabel({ ...base, rootId: "claude", event: "PreToolUse", failClosed: true }), "Fail-open");
  assert.equal(hookFailPolicyLabel({ ...base, rootId: "claude", event: "Stop", onFailure: "block" }), "Fail-closed (does not block)");
  assert.equal(hookFailPolicyLabel({ ...base, rootId: "claude", event: "WorktreeCreate" }), "Fail-closed");
  assert.equal(hookFailPolicyLabel({ ...base, rootId: "claude", event: "WorktreeRemove" }), "Fail-closed on errors");
  assert.equal(hookFailPolicyLabel({ ...base, rootId: "claude", event: "WorktreeRemove", kind: "http" }), "Fail-open");
  assert.equal(hookFailPolicyLabel({ ...base, rootId: "claude", event: "PreModelSwitch" }), "Fail-open, timeouts block");
  assert.equal(hookFailPolicyLabel({ ...base, rootId: "grok", event: "PreToolUse", onFailure: "block" }), "Fail-closed");
  assert.equal(hookFailPolicyLabel({ ...base, rootId: "grok", event: "PreToolUse", failClosed: false, onFailure: "block" }), "Fail-open");
  assert.equal(hookFailPolicyLabel({ ...base, rootId: "grok-system", event: "PreToolUse", enforced: true }), "Fail-open");
  assert.equal(hookFailPolicyLabel({ ...base, rootId: "codex", event: "PreToolUse", onFailure: "block" }), "Fail-closed");
  assert.equal(hookFailPolicyLabel({ ...base, rootId: "codex", event: "PreToolUse", onFailure: "block", async: true }), "Fail-open (async, skipped)");
  assert.equal(hookFailPolicyLabel({ ...base, rootId: "codex", event: "PreToolUse", async: true }), "Fail-open (background)");
  assert.equal(hookFailPolicyLabel({ ...base, rootId: "codex", event: "PostToolUse", onFailure: "block" }), "Fail-closed (does not block)");
  assert.equal(hookFailPolicyLabel({ ...base, rootId: "codex", event: "PreToolUse", failClosed: true }), "Fail-open");
  assert.equal(hookFailPolicyLabel({ ...base, rootId: "cursor", event: "beforeShellExecution" }), "Fail-open, invalid output blocks");
  assert.equal(hookFailPolicyLabel({ ...base, rootId: "cursor", event: "beforeSubmitPrompt" }), "Fail-open");
  assert.equal(hookFailPolicyLabel({ ...base, rootId: "cursor", event: "beforeShellExecution", failClosed: true }), "Fail-closed");
  assert.equal(hookFailPolicyLabel({ ...base, rootId: "cursor", event: "HookScript" }), "Fail-open, invalid output blocks");
  assert.equal(hookFailPolicyLabel({ ...base, rootId: "copilot", event: "preToolUse" }), "Fail-closed on errors");
  assert.equal(hookFailPolicyLabel({ ...base, rootId: "copilot", event: "HookScript" }), "Fail-closed on errors");
  assert.equal(hookFailPolicyLabel({ ...base, rootId: "copilot", event: "preToolUse", kind: "http" }), "Fail-open");
  assert.equal(hookFailPolicyLabel({ ...base, rootId: "gemini", event: "PreToolUse", failClosed: true }), "Fail-open");
  assert.equal(hookFailPolicyLabel({ ...base, rootId: "gemini", event: "PreToolUse", enforced: true }), "Fail-closed");

  assert.equal(ignoredFailureSettingWarning("claude", { failClosed: true }), 'Claude Code ignores failClosed; set onFailure to "block" to block when this hook fails.');
  assert.equal(ignoredFailureSettingWarning("claude", { failClosed: true }, "PreToolUse"), 'Claude Code ignores failClosed; set onFailure to "block" to block when this hook fails.');
  assert.equal(ignoredFailureSettingWarning("claude", { failClosed: true }, "Stop"), "Claude Code ignores failClosed.");
  assert.equal(ignoredFailureSettingWarning("claude", { onFailure: "block" }), null);
  assert.equal(ignoredFailureSettingWarning("claude", { failClosed: true, onFailure: "block" }), null);
  assert.equal(ignoredFailureSettingWarning("claude", { onFailure: "block", async: true }, "PreToolUse"), 'Claude Code ignores onFailure: "block" on background (async/asyncRewake) command hooks.');
  assert.equal(ignoredFailureSettingWarning("claude", { onFailure: "block", asyncRewake: true }, "PreToolUse"), 'Claude Code ignores onFailure: "block" on background (async/asyncRewake) command hooks.');
  assert.equal(ignoredFailureSettingWarning("claude", { failClosed: true, async: true }, "PreToolUse"), "Claude Code ignores failClosed; background command hooks cannot block on failure.");
  assert.equal(ignoredFailureSettingWarning("codex", { failClosed: true }), 'Codex ignores failClosed; set onFailure to "block" to block when this hook fails.');
  assert.equal(ignoredFailureSettingWarning("codex", { failClosed: true }, "Interrupt"), "Codex ignores failClosed.");
  assert.equal(ignoredFailureSettingWarning("codex", { failClosed: true }, "PreToolUse", "http"), "Codex ignores failClosed.");
  assert.equal(ignoredFailureSettingWarning("codex", { onFailure: "block", async: true }, "PreToolUse"), 'Codex skips async command hooks configured with onFailure: "block".');
  assert.equal(ignoredFailureSettingWarning("codex", { failClosed: true, async: true }, "PreToolUse"), 'Codex ignores failClosed; async command hooks cannot use onFailure: "block".');
  assert.equal(ignoredFailureSettingWarning("grok", { onFailure: "block" }), null);
  assert.equal(ignoredFailureSettingWarning("grok", { failClosed: true }), null);
  assert.equal(ignoredFailureSettingWarning("cursor", { onFailure: "block" }), "Grok Build desktop ignores onFailure; set failClosed to true to block when this hook fails.");
  assert.equal(ignoredFailureSettingWarning("cursor", { onFailure: "block" }, "postToolUse"), "Grok Build desktop ignores onFailure.");
  assert.equal(ignoredFailureSettingWarning("cursor", { failClosed: true }), null);
  assert.equal(ignoredFailureSettingWarning("copilot", { failClosed: true }), "GitHub Copilot CLI ignores failClosed; preToolUse command errors block by default and timeouts always fail open.");
  assert.equal(ignoredFailureSettingWarning("copilot", { failClosed: true, onFailure: "block" }), "GitHub Copilot CLI ignores failClosed and onFailure; preToolUse command errors block by default and timeouts always fail open.");
  assert.equal(ignoredFailureSettingWarning("antigravity", { failClosed: true }), "Antigravity ignores failClosed on user and workspace hooks; execution failures fail open.");
  assert.equal(ignoredFailureSettingWarning("antigravity", { failClosed: true, enforced: true }), null);
});

function openHome(t: TestContext) {
  const root = scratchFolder(t, "packdeck-hook-blocking-");
  const homes = { ...defaultHomes(root), grokSystem: path.join(root, "etc-grok") };
  const script = (name: string, source: string) => {
    const file = path.join(root, name);
    fs.writeFileSync(file, source);
    return (...args: string[]) => ({ hooks: [{ type: "command", command: [`"${process.execPath}"`, `"${file}"`, ...args].join(" ") }] });
  };
  const freeze = script("freeze.mjs", `process.stderr.write(${JSON.stringify(reason)});\nprocess.exit(2);\n`)();
  const log = script("log.mjs", "process.exit(0);\n")();
  // Repeats the event name from its input, as Claude Code requires beside a permissionDecision.
  const echo = script("echo.mjs", `import fs from "node:fs";
const { hook_event_name } = JSON.parse(fs.readFileSync(0, "utf8"));
console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: hook_event_name, permissionDecision: "deny", permissionDecisionReason: ${JSON.stringify(reason)} } }));
`)();
  // Keeps Copilot working only when the input has the fields that its page lists for the event name the hook is set on.
  const keepWorking = script("keep-working.mjs", `import fs from "node:fs";
const input = JSON.parse(fs.readFileSync(0, "utf8"));
const expected = {
  agentStop: { sessionId: "string", timestamp: "number", cwd: "string", transcriptPath: "string", stopReason: "end_turn", stop_hook_active: false },
  Stop: { hook_event_name: "Stop", session_id: "string", timestamp: "string", cwd: "string", transcript_path: "string", stop_reason: "end_turn", stop_hook_active: false },
}[process.argv[2]];
const wrong = Object.keys({ ...input, ...expected }).filter((key) => input[key] !== expected[key] && typeof input[key] !== expected[key]);
if (typeof input.timestamp === "string" && new Date(input.timestamp).toISOString() !== input.timestamp) wrong.push("timestamp");
if (wrong.length) throw new Error("Unexpected input: " + wrong.join(", "));
console.log(JSON.stringify({ decision: "block", reason: "Run the tests first." }));
`);
  fs.mkdirSync(homes.codex, { recursive: true });
  fs.mkdirSync(homes.copilot!, { recursive: true });
  fs.writeFileSync(path.join(homes.codex, "hooks.json"), JSON.stringify({ hooks: { Interrupt: [freeze, log], PreToolUse: [{ matcher: "Bash", ...freeze }], SessionStart: [echo] } }));
  fs.writeFileSync(path.join(homes.copilot!, "hooks.json"), JSON.stringify({ version: 1, hooks: { agentStop: keepWorking("agentStop").hooks, Stop: keepWorking("Stop").hooks } }));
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

  // All three cases pass alike, so only the line under a case tells which of them cannot block.
  packdeck("test", interrupt, "--save-case", "Freeze interrupts", "--expect", "deny");
  packdeck("test", interrupt, "--event", "PreToolUse", "--save-case", "Freeze commands", "--expect", "deny");
  packdeck("test", interrupt, "--event", "SessionEnd", "--save-case", "Freeze exits", "--expect", "deny");
  assert.equal(run(interrupt, "--verify"), [
    "PASS  Freeze interrupts: expected deny, observed deny",
    "      A hook cannot block Interrupt in Codex.",
    "PASS  Freeze commands: expected deny, observed deny",
    "PASS  Freeze exits: expected deny, observed deny",
    "      A hook cannot block SessionEnd in Codex.",
    "",
  ].join("\n"));
});

test("every event Test Run offers is one its agent documents, and a Copilot stop hook gets the input of the event name it is set on, which it can block, as an event typed in snake case gets its agent's name", async (t) => {
  const { root, homes } = openHome(t);
  const engine = openEngine({
    home: homes.packdeck, homes, crewEnv: { ...stripAgentEnv(), HOME: root, USERPROFILE: root }, allowRoots: entityAllowRoots(homes), registerWithCli: false,
  });
  const stopHooks = engine.hooks({ harness: "copilot" });
  assert.deepEqual(stopHooks.map(({ rawEvent }) => rawEvent), ["agentStop", "Stop"]);
  for (const dialect of dialects) {
    const documented = new Set([...blockableEvents(dialect), ...otherEvents(dialect)]);
    const offered = engine.previewHookTest(stopHooks[0].id, { dialect }).availablePresets.map(({ event }) => event);
    assert.deepEqual(offered.filter((event) => !documented.has(event)), [], pages[dialect].agent);
  }
  for (const { id, rawEvent } of stopHooks) {
    const preview = engine.previewHookTest(id);
    const { event, stderr, verdict } = await engine.runHookTest(id, { confirmed: true, previewHash: preview.previewHash });
    assert.deepEqual([preview.event, event, stderr], [rawEvent, rawEvent, ""]);
    assert.deepEqual([verdict.kind, verdict.blocksAction, verdict.blockNote], ["deny", true, undefined], rawEvent);
  }
  // An event typed in snake case still reaches the hook under the agent's own name, so a hook that repeats it blocks.
  const echo = engine.hooks({ harness: "codex" }).find(({ command }) => command?.includes("echo.mjs"))!;
  const typed = { dialect: "claude" as const, event: "pre_skill_shell_command" };
  const { event, verdict } = await engine.runHookTest(echo.id, { ...typed, confirmed: true, previewHash: engine.previewHookTest(echo.id, typed).previewHash });
  assert.deepEqual([event, verdict.blocksAction, verdict.blockNote], ["PreSkillShellCommand", true, undefined]);
});

test("permission request hooks handle allow, Claude rewrite vs Codex invalid-json on updatedInput, malformed behavior, and CLI end-to-end denials and saved guardrails", (t) => {
  for (const [dialect, event, stdout] of [
    ["claude", "PermissionRequest", JSON.stringify({ hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "allow" } } })],
    ["codex", "PermissionRequest", JSON.stringify({ hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "allow" } } })],
    ["codex", "PermissionRequest", JSON.stringify({ hookSpecificOutput: { hookEventName: "PermissionRequest", decision: null } })],
    ["codex", "PermissionRequest", JSON.stringify({ hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "allow", updatedInput: null, updatedPermissions: null, interrupt: false } } })],
    ["copilot", "permissionRequest", JSON.stringify({ behavior: "allow" })],
  ] as const) {
    const v = parseHookVerdict({ dialect, event, exitCode: 0, stdout, stderr: "" });
    assert.deepEqual({ kind: v.kind, blocksAction: v.blocksAction, blockNote: v.blockNote }, { kind: "allow", blocksAction: false, blockNote: undefined }, `${dialect} ${event} ${stdout}`);
  }

  // Claude Code documents updatedInput on allow only; null is a no-op rather than a rewrite.
  const claudeRewrite = parseHookVerdict({
    dialect: "claude",
    event: "PermissionRequest",
    exitCode: 0,
    stdout: JSON.stringify({ hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "allow", updatedInput: { command: "npm run lint" } } } }),
    stderr: "",
  });
  assert.equal(claudeRewrite.kind, "rewrite");
  assert.equal(claudeRewrite.blocksAction, false);
  assert.deepEqual(claudeRewrite.updatedInput, { command: "npm run lint" });

  const claudeNullRewrite = parseHookVerdict({
    dialect: "claude",
    event: "PermissionRequest",
    exitCode: 0,
    stdout: JSON.stringify({ hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "allow", updatedInput: null } } }),
    stderr: "",
  });
  assert.equal(claudeNullRewrite.kind, "allow");
  assert.equal(claudeNullRewrite.updatedInput, undefined);

  const claudeDeny = parseHookVerdict({
    dialect: "claude",
    event: "PermissionRequest",
    exitCode: 0,
    stdout: JSON.stringify({ hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "deny", message: reason } } }),
    stderr: "",
  });
  assert.equal(claudeDeny.reason, reason);

  const copilotDeny = parseHookVerdict({
    dialect: "copilot",
    event: "permissionRequest",
    exitCode: 0,
    stdout: JSON.stringify({ behavior: "deny", message: reason }),
    stderr: "",
  });
  assert.equal(copilotDeny.reason, reason);

  // Codex marks reserved PermissionRequest fields and unsupported universal/decision fields as a failed hook,
  // blocking only when onFailure is "block" (ignoring failClosed), rather than rewriting or allowing.
  for (const [label, payload, expectedField] of [
    ["updatedInput", { hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "allow", updatedInput: { command: "npm run lint" } } } }, "updatedInput"],
    ["updatedPermissions", { hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "allow", updatedPermissions: [{ type: "addRules" }] } } }, "updatedPermissions"],
    ["interrupt: true", { hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "allow", interrupt: true } } }, "interrupt: true"],
    ["stopReason", { stopReason: "Stopped", hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "allow" } } }, "stopReason"],
    ["suppressOutput", { suppressOutput: true, hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "allow" } } }, "suppressOutput"],
    ["permissionDecision", { hookSpecificOutput: { hookEventName: "PermissionRequest", permissionDecision: "allow", decision: { behavior: "allow" } } }, "permissionDecision"],
    ["top-level decision", { decision: "block", hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "allow" } } }, "decision"],
  ] as const) {
    for (const event of ["PermissionRequest", "permission_request"]) {
      const openV = parseHookVerdict({ dialect: "codex", event, exitCode: 0, stdout: JSON.stringify(payload), stderr: "" });
      assert.equal(openV.kind, "invalid-json", `codex ${event} ${label} fail-open`);
      assert.equal(openV.blocksAction, false, `codex ${event} ${label} fail-open`);
      assert.equal(openV.updatedInput, undefined);
      assert.match(openV.parseError ?? "", new RegExp(expectedField.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));

      const ignoredV = parseHookVerdict({ dialect: "codex", event, exitCode: 0, stdout: JSON.stringify(payload), stderr: "", failClosed: true });
      assert.equal(ignoredV.kind, "invalid-json", `codex ${event} ${label} failClosed ignored`);
      assert.equal(ignoredV.blocksAction, false, `codex ${event} ${label} failClosed ignored`);

      const closedV = parseHookVerdict({ dialect: "codex", event, exitCode: 0, stdout: JSON.stringify(payload), stderr: "", onFailure: "block" });
      assert.equal(closedV.kind, "invalid-json", `codex ${event} ${label} onFailure block`);
      assert.equal(closedV.blocksAction, true, `codex ${event} ${label} onFailure block`);
    }
  }

  for (const [dialect, event, payload] of [
    ["claude", "PermissionRequest", { hookSpecificOutput: { hookEventName: "PermissionRequest", decision: {} } }],
    ["claude", "PermissionRequest", { hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: 123 } } }],
    ["claude", "PermissionRequest", { hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "block" } } }],
    ["claude", "PermissionRequest", { decision: { behavior: "deny" } }],
    ["codex", "PermissionRequest", { hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "ask" } } }],
    ["copilot", "permissionRequest", { behavior: 123 }],
    ["copilot", "permissionRequest", { behavior: null }],
    ["copilot", "permissionRequest", { behavior: "block" }],
  ] as const) {
    const v = parseHookVerdict({ dialect, event, exitCode: 0, stdout: JSON.stringify(payload), stderr: "" });
    assert.equal(v.kind, "invalid-json", `${dialect} ${event} ${JSON.stringify(payload)}`);
  }

  // Codex rejects hookSpecificOutput.decision on events other than PermissionRequest (deny_unknown_fields), blocking when onFailure is "block".
  for (const event of ["PreToolUse", "Stop", "UserPromptSubmit"] as const) {
    for (const hookEventName of [event, "PermissionRequest"]) {
      const stdout = JSON.stringify({ hookSpecificOutput: { hookEventName, decision: { behavior: "allow" } } });
      const openV = parseHookVerdict({ dialect: "codex", event, exitCode: 0, stdout, stderr: "" });
      assert.equal(openV.kind, "invalid-json", `codex ${event} (${hookEventName}) decision allow fail-open`);
      assert.equal(openV.blocksAction, false, `codex ${event} (${hookEventName}) decision allow fail-open`);
      const ignoredV = parseHookVerdict({ dialect: "codex", event, exitCode: 0, stdout, stderr: "", failClosed: true });
      assert.equal(ignoredV.kind, "invalid-json", `codex ${event} (${hookEventName}) decision allow failClosed ignored`);
      assert.equal(ignoredV.blocksAction, false, `codex ${event} (${hookEventName}) decision allow failClosed ignored`);
      const closedV = parseHookVerdict({ dialect: "codex", event, exitCode: 0, stdout, stderr: "", onFailure: "block" });
      assert.equal(closedV.kind, "invalid-json", `codex ${event} (${hookEventName}) decision allow onFailure block`);
      assert.equal(closedV.blocksAction, true, `codex ${event} (${hookEventName}) decision allow onFailure block`);
    }
  }

  // Claude Code requires hookEventName: "PermissionRequest" on hookSpecificOutput before honoring an allow or rewrite;
  // Codex requires hookEventName to be present and one of its 11 HookEventNameWire names, without comparing it to the event.
  for (const [dialect, payload] of [
    ["claude", { hookSpecificOutput: { decision: { behavior: "allow" } } }],
    ["claude", { hookSpecificOutput: { hookEventName: "PreToolUse", decision: { behavior: "allow" } } }],
    ["claude", { hookSpecificOutput: { decision: { behavior: "allow", updatedInput: { command: "npm run lint" } } } }],
    ["codex", { hookSpecificOutput: { decision: { behavior: "allow" } } }],
    ["codex", { hookSpecificOutput: { hookEventName: "BogusEvent", decision: { behavior: "allow" } } }],
  ] as const) {
    const stdout = JSON.stringify(payload);
    const openV = parseHookVerdict({ dialect, event: "PermissionRequest", exitCode: 0, stdout, stderr: "" });
    assert.equal(openV.kind, "invalid-json", `${dialect} allow without valid hookEventName fail-open`);
    assert.equal(openV.blocksAction, false);
    assert.match(openV.parseError ?? "", /hookEventName/);
    const ignoredV = parseHookVerdict({ dialect, event: "PermissionRequest", exitCode: 0, stdout, stderr: "", failClosed: true });
    assert.equal(ignoredV.kind, "invalid-json", `${dialect} allow without valid hookEventName failClosed ignored`);
    assert.equal(ignoredV.blocksAction, false);
    const closedV = parseHookVerdict({ dialect, event: "PermissionRequest", exitCode: 0, stdout, stderr: "", onFailure: "block" });
    assert.equal(closedV.kind, "invalid-json", `${dialect} allow without valid hookEventName onFailure block`);
    assert.equal(closedV.blocksAction, true);
  }
  for (const extra of [{}, { onFailure: "block" as const }, { failClosed: true }]) {
    const codexCrossEventAllow = parseHookVerdict({
      dialect: "codex",
      event: "PermissionRequest",
      exitCode: 0,
      stdout: JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", decision: { behavior: "allow" } } }),
      stderr: "",
      ...extra,
    });
    assert.deepEqual(
      { kind: codexCrossEventAllow.kind, blocksAction: codexCrossEventAllow.blocksAction, blockNote: codexCrossEventAllow.blockNote },
      { kind: "allow", blocksAction: false, blockNote: undefined },
    );
  }

  // On non-permissionRequest Copilot events, unsupported behavior/message fields do not override documented decisions or reasons.
  const copilotStop = parseHookVerdict({
    dialect: "copilot",
    event: "agentStop",
    exitCode: 0,
    stdout: JSON.stringify({ decision: "block", reason: "Run the tests first.", message: "Unrelated message." }),
    stderr: "",
  });
  assert.deepEqual({ kind: copilotStop.kind, blocksAction: copilotStop.blocksAction, reason: copilotStop.reason }, {
    kind: "deny",
    blocksAction: true,
    reason: "Run the tests first.",
  });
  for (const [event, payload] of [
    ["preToolUse", { behavior: "stop" }],
    ["preToolUse", { behavior: 123 }],
    ["agentStop", { behavior: "stop" }],
    ["preToolUse", { permissionDecision: "allow", behavior: "deny" }],
  ] as const) {
    const v = parseHookVerdict({ dialect: "copilot", event, exitCode: 0, stdout: JSON.stringify(payload), stderr: "" });
    assert.equal(v.kind, "allow", `copilot ${event} ${JSON.stringify(payload)}`);
  }
  const copilotPreAsk = parseHookVerdict({
    dialect: "copilot",
    event: "preToolUse",
    exitCode: 0,
    stdout: JSON.stringify({ permissionDecision: "ask", behavior: "deny" }),
    stderr: "",
  });
  assert.equal(copilotPreAsk.kind, "ask");
  assert.equal(copilotPreAsk.blocksAction, false);
  const copilotPreRewrite = parseHookVerdict({
    dialect: "copilot",
    event: "preToolUse",
    exitCode: 0,
    stdout: JSON.stringify({ modifiedArgs: { command: "ls" }, behavior: "deny" }),
    stderr: "",
  });
  assert.equal(copilotPreRewrite.kind, "rewrite");
  assert.deepEqual(copilotPreRewrite.updatedInput, { command: "ls" });

  const root = scratchFolder(t, "packdeck-perm-cli-");
  const homes = { ...defaultHomes(root), grokSystem: path.join(root, "etc-grok") };
  for (const dir of [homes.claude, homes.codex, homes.copilot!, homes.grokSystem]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const write = (name: string, src: string) => {
    const file = path.join(root, name);
    fs.writeFileSync(file, src);
    return `"${process.execPath}" "${file}"`;
  };
  const claudeDenyCmd = write("claude-perm.mjs", `import fs from "node:fs";
const input = JSON.parse(fs.readFileSync(0, "utf8") || "{}");
console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: input.hook_event_name || "PermissionRequest", decision: { behavior: "deny", message: ${JSON.stringify(reason)} } } }));
`);
  const codexDenyCmd = write("codex-perm.mjs", `console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "deny", message: ${JSON.stringify(reason)} } } }));\n`);
  const copilotDenyCmd = write("copilot-perm.mjs", `console.log(JSON.stringify({ behavior: "deny", message: ${JSON.stringify(reason)} }));\n`);

  fs.writeFileSync(path.join(homes.claude, "settings.json"), JSON.stringify({
    hooks: { PermissionRequest: [{ hooks: [{ type: "command", command: claudeDenyCmd }] }] },
  }));
  fs.writeFileSync(path.join(homes.codex, "hooks.json"), JSON.stringify({
    hooks: { PermissionRequest: [{ hooks: [{ type: "command", command: codexDenyCmd }] }] },
  }));
  fs.writeFileSync(path.join(homes.copilot!, "hooks.json"), JSON.stringify({
    version: 1,
    hooks: {
      permissionRequest: [{ type: "command", command: copilotDenyCmd }],
      PermissionRequest: [{ type: "command", command: copilotDenyCmd }],
    },
  }));

  const env = { ...fileOnlyEnv(root), PACKDECK_GROK_SYSTEM_DIR: homes.grokSystem };
  const packdeck = (...args: string[]) => {
    const exec = spawnSync(process.execPath, [path.resolve("src/bin.js"), "hooks", ...args], { cwd: root, env, encoding: "utf8", timeout: 30_000 });
    assert.ifError(exec.error);
    assert.equal(exec.status, 0, exec.stderr || exec.stdout);
    return exec.stdout;
  };
  const installed: { id: string; rootId: string; rawEvent?: string; event: string }[] = JSON.parse(packdeck("list", "--json"));
  const find = (rootId: string, rawEvent: string) => installed.find((h) => h.rootId === rootId && (h.rawEvent ?? h.event) === rawEvent)!.id;

  const copilotId = find("copilot", "permissionRequest");
  const copilotPreview = JSON.parse(packdeck("test", copilotId, "--json"));
  assert.equal(copilotPreview.event, "permissionRequest");
  assert.ok(copilotPreview.availablePresets.some((p: { event: string }) => p.event === "permissionRequest"));
  assert.ok("toolName" in JSON.parse(copilotPreview.stdinJson));
  assert.ok("toolInput" in JSON.parse(copilotPreview.stdinJson));

  for (const [label, id] of [
    ["claude", find("claude", "PermissionRequest")],
    ["codex", find("codex", "PermissionRequest")],
    ["copilot camel", copilotId],
    ["copilot Pascal", find("copilot", "PermissionRequest")],
  ] as const) {
    const prev = JSON.parse(packdeck("test", id, "--json"));
    const out = packdeck("test", id, "--run", "--preview-hash", prev.previewHash);
    const lines = out.split("\n").filter((line) => /^(Verdict|Blocking|Reason):/.test(line));
    assert.deepEqual(lines, ["Verdict:  deny (blocks action)", `Reason:   ${reason}`], label);
  }

  // Saved guardrails pass without warning on PermissionRequest and show the warning only under PreToolUse.
  const claudeId = find("claude", "PermissionRequest");
  packdeck("test", claudeId, "--save-case", "Deny permission", "--expect", "deny");
  packdeck("test", claudeId, "--event", "PreToolUse", "--save-case", "Wrong PreToolUse", "--expect", "deny");
  const claudeVerifyPrev = JSON.parse(packdeck("test", claudeId, "--verify", "--json"));
  assert.equal(packdeck("test", claudeId, "--verify", "--run", "--preview-hash", claudeVerifyPrev.previewHash), [
    "PASS  Deny permission: expected deny, observed deny",
    "PASS  Wrong PreToolUse: expected deny, observed deny",
    "      Claude Code's documentation does not say that decision.behavior: deny blocks PreToolUse.",
    "",
  ].join("\n"));

  packdeck("test", copilotId, "--save-case", "Deny Copilot permission", "--expect", "deny");
  const copilotVerifyPrev = JSON.parse(packdeck("test", copilotId, "--verify", "--json"));
  assert.equal(packdeck("test", copilotId, "--verify", "--run", "--preview-hash", copilotVerifyPrev.previewHash), "PASS  Deny Copilot permission: expected deny, observed deny\n");
});

// Rule (from the ask and published Claude Code and Codex hook docs, plus Codex's codex-rs/hooks/src/engine/discovery.rs
// and command_runner.rs): a Claude Code command hook with async or asyncRewake set to true, or a Codex command hook with
// async set to true, never counts as blocking its event, regardless of answer or failure policy; events no hook can block
// keep their own sentence; cancelled tests carry no note; non-command hooks and other agents ignore these fields.
test("bounded check: Claude Code and Codex background command hooks never block (every documented event of 6 agents in both spellings plus one unknown event, command/agent/http, non-default flag pairs, allow/deny/failure/cancelled answers, both failure policies)", (t) => {
  const kinds = [
    { label: "command" },
    { label: "agent", prompt: true as const },
    { label: "http", httpStatus: 200 },
  ];
  const flags = [
    { async: true, asyncRewake: false },
    { async: false, asyncRewake: true },
    { async: true, asyncRewake: true },
  ];
  const answers: { how: string; run: Run }[] = [
    { how: "allows", run: ran({}) },
    { how: "exits 2", run: ran({ exitCode: 2, stderr: reason }) },
    { how: "returns continue: false", run: prints({ continue: false }) },
    { how: "prints broken JSON", run: ran({ stdout: '{"decision":}' }) },
    { how: "exits 1", run: ran({ exitCode: 1, stderr: "crash" }) },
    { how: "times out", run: ran({ exitCode: null, timedOut: true }) },
    { how: "floods output", run: ran({ outputLimitExceeded: true }) },
    { how: "is cancelled", run: ran({ exitCode: null, cancelled: true }) },
  ];
  let checked = 0;
  for (const dialect of dialects) {
    const { agent, unblockable } = pages[dialect];
    const events = [...blockableEvents(dialect), ...otherEvents(dialect), "SomeFutureEvent"];
    for (const event of events) {
      const eventUnblockable = has(unblockable, event);
      const spellings = [...new Set([event, event === "SomeFutureEvent" ? event : snakeCase(event)])];
      for (const spelled of spellings) {
        for (const kindSpec of kinds) {
          for (const flag of flags) {
            const isCommand = kindSpec.label === "command";
            const background = isCommand && (
              (dialect === "claude" && (flag.async || flag.asyncRewake))
              || (dialect === "codex" && flag.async)
            );
            for (const { how, run } of answers) {
              for (const failClosed of [false, true]) {
                const outcome = {
                  dialect,
                  event: spelled,
                  ...(kindSpec.prompt ? { prompt: true as const } : {}),
                  ...(kindSpec.httpStatus !== undefined ? { httpStatus: kindSpec.httpStatus } : {}),
                  ...(flag.async ? { async: true } : {}),
                  ...(flag.asyncRewake ? { asyncRewake: true } : {}),
                  ...run,
                  failClosed,
                };
                const verdict = parseHookVerdict(outcome);
                const context = `${agent} ${spelled} ${kindSpec.label} async=${flag.async} asyncRewake=${flag.asyncRewake} failClosed=${failClosed}: ${how}`;
                if (run.cancelled) {
                  assert.deepEqual([verdict.kind, verdict.blocksAction, verdict.blockNote], ["cancelled", false, undefined], context);
                } else if (eventUnblockable) {
                  const expectedNote = dialect === "codex" && event === "Interrupt" && how === "returns continue: false"
                    ? `A hook cannot block ${spelled} in ${agent}. Codex refuses this answer: continue is not an accepted field.`
                    : `A hook cannot block ${spelled} in ${agent}.`;
                  assert.deepEqual([verdict.blocksAction, verdict.blockNote], [false, expectedNote], context);
                } else if (background) {
                  const expectedNote = dialect === "claude" && flag.asyncRewake && run.exitCode === 2
                    ? `A background command hook cannot block ${spelled} in ${agent}; exit code 2 still wakes Claude.`
                    : dialect === "codex" && how === "returns continue: false" && has("PreToolUse PermissionRequest", event)
                      ? `A background command hook cannot block ${spelled} in ${agent}. Codex refuses this answer: continue: false is not supported on ${spelled}.`
                      : `A background command hook cannot block ${spelled} in ${agent}.`;
                  assert.deepEqual([verdict.blocksAction, verdict.blockNote], [false, expectedNote], context);
                } else {
                  const base = parseHookVerdict({
                    dialect,
                    event: spelled,
                    ...(kindSpec.httpStatus !== undefined ? { httpStatus: kindSpec.httpStatus } : {}),
                    ...run,
                    failClosed,
                  });
                  assert.deepEqual(
                    [verdict.kind, verdict.blocksAction, verdict.blockNote],
                    [base.kind, base.blocksAction, base.blockNote],
                    context,
                  );
                }
                checked += 1;
              }
            }
          }
        }
      }
    }
  }
  t.diagnostic(`${checked} cases`);
});

test("packdeck hooks test reports Claude Code and Codex background command hooks as non-blocking, preserves async on stash and TOML, and rejects stale previews", async (t) => {
  const root = scratchFolder(t, "packdeck-bg-hooks-");
  const homes = { ...defaultHomes(root), grokSystem: path.join(root, "etc-grok") };
  const binDir = path.join(root, "bin");
  for (const dir of [homes.claude, homes.codex, homes.grok, homes.grokSystem, binDir]) {
    fs.mkdirSync(dir, { recursive: true });
  }

  const server = http.createServer((_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason } }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const { port } = server.address() as { port: number };

  const script = (name: string, src: string) => {
    const file = path.join(root, name);
    fs.writeFileSync(file, src);
    return `"${process.execPath}" "${file}"`;
  };
  const freeze = script("freeze.mjs", `process.stderr.write(${JSON.stringify(reason)});\nprocess.exit(2);\n`);
  const allow = script("allow.mjs", "process.exit(0);\n");
  const crash = script("crash.mjs", 'process.stderr.write("crash");\nprocess.exit(1);\n');
  const jsonDeny = script("json-deny.mjs", `console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: ${JSON.stringify(reason)} } }));\n`);

  const claudeSettings = path.join(homes.claude, "settings.json");
  fs.writeFileSync(claudeSettings, JSON.stringify({
    hooks: {
      PreToolUse: [{
        matcher: "Bash",
        hooks: [
          { type: "command", command: freeze, async: true },
          { type: "command", command: freeze, asyncRewake: true },
          { type: "command", command: jsonDeny, asyncRewake: true },
          { type: "command", command: allow, async: true },
          { type: "command", command: crash, async: true, failClosed: true },
          { type: "command", command: freeze },
          { type: "http", url: `http://127.0.0.1:${port}/hook`, async: true },
        ],
      }],
    },
  }));
  fs.writeFileSync(path.join(homes.codex, "hooks.json"), JSON.stringify({
    hooks: {
      PreToolUse: [{
        matcher: "Bash",
        hooks: [
          { type: "command", command: freeze, async: true },
          { type: "command", command: allow, async: true },
          { type: "command", command: crash, async: true, failClosed: true },
          { type: "command", command: freeze, asyncRewake: true },
          { type: "command", command: freeze },
        ],
      }],
      PostToolUse: [{
        matcher: "Bash",
        hooks: [
          { type: "command", command: freeze, async: true },
        ],
      }],
    },
  }));
  fs.writeFileSync(path.join(homes.grok, "config.toml"), [
    "[[hooks.PreToolUse]]",
    'matcher = "Bash"',
    "",
    "[[hooks.PreToolUse.hooks]]",
    'type = "command"',
    `command = ${JSON.stringify(freeze)}`,
    "async = true",
    "",
  ].join("\n"));

  const tomlParsed = parseTomlHooks([
    "[[hooks]]",
    'event = "PreToolUse"',
    'command = "a"',
    "async = true",
    "",
    "[[hooks.PreToolUse]]",
    'hooks = [{ type = "command", command = "b", async = true }, { type = "command", command = "c", async = false }, { type = "command", command = "d", async = "true" }]',
    "",
    "[[hooks.UserPromptSubmit]]",
    'type = "command"',
    'command = "e"',
    "async = true",
    "",
    "[[hooks.Stop]]",
    'matcher = ""',
    "[[hooks.Stop.hooks]]",
    'type = "command"',
    'command = "f"',
    "async = true",
    "",
    "[hooks]",
    'Notification = [{ matcher = "", hooks = [{ type = "command", command = "g", async = true }, { type = "command", command = "h", async = false }] }]',
    "",
  ].join("\n"));
  assert.deepEqual(
    tomlParsed.map((item) => [item.style, item.command, Boolean(item.async)]),
    [
      ["kimi-array-table", "a", true],
      ["grok-event-table", "b", true],
      ["grok-event-table", "c", false],
      ["grok-event-table", "d", false],
      ["grok-event-table", "e", true],
      ["grok-event-table", "f", true],
      ["grok-table-array", "g", true],
      ["grok-table-array", "h", false],
    ],
  );

  const env = { ...fileOnlyEnv(root), PACKDECK_GROK_SYSTEM_DIR: homes.grokSystem };
  const cli = (...args: string[]) => new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    const child = spawn(process.execPath, [path.resolve("src/bin.js"), "hooks", ...args], {
      cwd: root,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (d) => { stdout += d; });
    child.stderr.on("data", (d) => { stderr += d; });
    const timer = setTimeout(() => child.kill("SIGKILL"), 30_000);
    child.once("error", (err) => { clearTimeout(timer); reject(err); });
    child.once("close", (status) => { clearTimeout(timer); resolve({ status, stdout, stderr }); });
  });
  const ok = async (...args: string[]) => {
    const res = await cli(...args);
    assert.equal(res.status, 0, res.stderr || res.stdout);
    return res.stdout;
  };
  const lines = (output: string) => output.split("\n").filter((line) => /^(Verdict|Blocking):/.test(line));
  const run = async (id: string, ...args: string[]) => {
    const preview = JSON.parse(await ok("test", id, ...args, "--json"));
    return ok("test", id, ...args, "--run", "--preview-hash", preview.previewHash);
  };

  type ListedHook = { id: string; rootId: string; event: string; kind: string; command?: string; async?: boolean; asyncRewake?: boolean; failClosed?: boolean };
  const installed: ListedHook[] = JSON.parse(await ok("list", "--json"));
  const pick = (pred: (h: ListedHook) => boolean) => {
    const hit = installed.find(pred);
    assert.ok(hit, "expected hook in list");
    return hit;
  };

  const claudeAsync = pick((h) => h.rootId === "claude" && h.event === "PreToolUse" && Boolean(h.async) && !h.asyncRewake && h.kind === "command" && Boolean(h.command?.includes("freeze.mjs")));
  const claudeRewake = pick((h) => h.rootId === "claude" && h.event === "PreToolUse" && Boolean(h.asyncRewake) && Boolean(h.command?.includes("freeze.mjs")));
  const claudeRewakeJson = pick((h) => h.rootId === "claude" && h.event === "PreToolUse" && Boolean(h.asyncRewake) && Boolean(h.command?.includes("json-deny.mjs")));
  const claudeAllow = pick((h) => h.rootId === "claude" && h.event === "PreToolUse" && Boolean(h.async) && Boolean(h.command?.includes("allow.mjs")));
  const claudeCrash = pick((h) => h.rootId === "claude" && h.event === "PreToolUse" && Boolean(h.async) && Boolean(h.failClosed) && Boolean(h.command?.includes("crash.mjs")));
  const claudeSync = pick((h) => h.rootId === "claude" && h.event === "PreToolUse" && !h.async && !h.asyncRewake && h.kind === "command" && Boolean(h.command?.includes("freeze.mjs")));
  const claudeHttp = pick((h) => h.rootId === "claude" && h.kind === "http");

  assert.deepEqual(lines(await run(claudeAsync.id)), ["Verdict:  deny (does not block)", "Blocking: A background command hook cannot block PreToolUse in Claude Code."]);
  assert.deepEqual(lines(await run(claudeRewake.id)), ["Verdict:  deny (does not block)", "Blocking: A background command hook cannot block PreToolUse in Claude Code; exit code 2 still wakes Claude."]);
  assert.deepEqual(lines(await run(claudeRewakeJson.id)), ["Verdict:  deny (does not block)", "Blocking: A background command hook cannot block PreToolUse in Claude Code."]);
  assert.deepEqual(lines(await run(claudeAllow.id)), ["Verdict:  allow", "Blocking: A background command hook cannot block PreToolUse in Claude Code."]);
  assert.deepEqual(lines(await run(claudeCrash.id)), ["Verdict:  fail-open", "Blocking: A background command hook cannot block PreToolUse in Claude Code."]);
  assert.deepEqual(lines(await run(claudeSync.id)), ["Verdict:  deny (blocks action)"]);
  assert.deepEqual(lines(await run(claudeHttp.id, "--allow-http")), ["Verdict:  deny (blocks action)"]);

  const codexAsync = pick((h) => h.rootId === "codex" && h.event === "PreToolUse" && Boolean(h.async) && Boolean(h.command?.includes("freeze.mjs")));
  const codexAllow = pick((h) => h.rootId === "codex" && h.event === "PreToolUse" && Boolean(h.async) && Boolean(h.command?.includes("allow.mjs")));
  const codexCrash = pick((h) => h.rootId === "codex" && h.event === "PreToolUse" && Boolean(h.async) && Boolean(h.failClosed) && Boolean(h.command?.includes("crash.mjs")));
  const codexRewakeOnly = pick((h) => h.rootId === "codex" && h.event === "PreToolUse" && !h.async && Boolean(h.asyncRewake));
  const codexSync = pick((h) => h.rootId === "codex" && h.event === "PreToolUse" && !h.async && !h.asyncRewake && Boolean(h.command?.includes("freeze.mjs")));
  const codexPostAsync = pick((h) => h.rootId === "codex" && h.event === "PostToolUse" && Boolean(h.async));

  assert.deepEqual(lines(await run(codexAsync.id)), ["Verdict:  deny (does not block)", "Blocking: A background command hook cannot block PreToolUse in Codex."]);
  assert.deepEqual(lines(await run(codexAllow.id)), ["Verdict:  allow", "Blocking: A background command hook cannot block PreToolUse in Codex."]);
  assert.deepEqual(lines(await run(codexCrash.id)), ["Verdict:  fail-open", "Blocking: A background command hook cannot block PreToolUse in Codex."]);
  assert.deepEqual(lines(await run(codexRewakeOnly.id)), ["Verdict:  deny (blocks action)"]);
  assert.deepEqual(lines(await run(codexSync.id)), ["Verdict:  deny (blocks action)"]);
  assert.deepEqual(lines(await run(codexPostAsync.id)), ["Verdict:  deny (does not block)", "Blocking: A background command hook cannot block PostToolUse in Codex."]);

  await ok("test", codexAsync.id, "--save-case", "Freeze async", "--expect", "deny");
  const verifyPreview = JSON.parse(await ok("test", codexAsync.id, "--verify", "--json"));
  assert.equal(await ok("test", codexAsync.id, "--verify", "--run", "--preview-hash", verifyPreview.previewHash), [
    "PASS  Freeze async: expected deny, observed deny",
    "      A background command hook cannot block PreToolUse in Codex.",
    "",
  ].join("\n"));

  const grokToml = pick((h) => h.rootId === "grok" && Boolean(h.async));
  assert.deepEqual(lines(await run(grokToml.id, "--dialect", "codex")), ["Verdict:  deny (does not block)", "Blocking: A background command hook cannot block PreToolUse in Codex."]);
  assert.deepEqual(lines(await run(grokToml.id, "--dialect", "claude")), ["Verdict:  deny (does not block)", "Blocking: A background command hook cannot block PreToolUse in Claude Code."]);

  // Stashing a background hook preserves its async/asyncRewake flag across rescans.
  const engine = openEngine({
    home: homes.packdeck,
    homes,
    crewEnv: { ...stripAgentEnv(), HOME: root, USERPROFILE: root },
    allowRoots: entityAllowRoots(homes),
    registerWithCli: false,
  });
  engine.toggleHook(claudeRewake.id, false, "claude");
  const stashed = engine.hooks({ harness: "claude" }).find((h) => h.stashed && h.command?.includes("freeze.mjs"));
  assert.ok(stashed?.asyncRewake, "stashed hook keeps asyncRewake");
  const stashedPreview = engine.previewHookTest(stashed.id);
  const stashedRes = await engine.runHookTest(stashed.id, { confirmed: true, previewHash: stashedPreview.previewHash });
  assert.deepEqual(
    [stashedRes.verdict.kind, stashedRes.verdict.blocksAction, stashedRes.verdict.blockNote],
    ["deny", false, "A background command hook cannot block PreToolUse in Claude Code; exit code 2 still wakes Claude."],
  );

  // Removing async invalidates a previewHash created while async was true.
  const beforeHash = JSON.parse(await ok("test", claudeAsync.id, "--json")).previewHash;
  const doc = JSON.parse(fs.readFileSync(claudeSettings, "utf8"));
  delete doc.hooks.PreToolUse[0].hooks[0].async;
  fs.writeFileSync(claudeSettings, JSON.stringify(doc, null, 2));
  const staleRun = await cli("test", claudeAsync.id, "--run", "--preview-hash", beforeHash);
  assert.notEqual(staleRun.status, 0);
  assert.match(staleRun.stderr, /preview changed/i);
});

test("packdeck hooks test and engine read each agent's failure settings, defaults, ignored-setting warnings, library hooks and stashed hooks", async (t) => {
  const { default: http } = await import("node:http");
  const root = scratchFolder(t, "packdeck-hook-failure-");
  const homes = { ...defaultHomes(root), grokSystem: path.join(root, "etc-grok") };
  for (const dir of [homes.packdeck, homes.claude, homes.codex, homes.grok, homes.grokSystem, homes.cursor!, homes.copilot!, homes.gemini]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const writeScript = (name: string, source: string) => {
    const file = path.join(root, name);
    fs.writeFileSync(file, source);
    return `"${process.execPath}" "${file}"`;
  };
  const crash = writeScript("crash.mjs", 'process.stderr.write("Module missing");\nprocess.exit(1);\n');
  const exit1ClaudeDeny = writeScript("exit1-claude-deny.mjs", `console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: ${JSON.stringify(reason)} } }));\nprocess.exit(1);\n`);
  const exit1StopBlock = writeScript("exit1-stop-block.mjs", `console.log(JSON.stringify({ decision: "block", reason: ${JSON.stringify(reason)} }));\nprocess.exit(1);\n`);
  const exit1ClaudeStopFb = writeScript("exit1-claude-stop-fb.mjs", 'console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: "Stop", additionalContext: "Run the tests first." } }));\nprocess.exit(1);\n');
  const exit1GrokDeny = writeScript("exit1-grok-deny.mjs", `console.log(JSON.stringify({ decision: "deny", reason: ${JSON.stringify(reason)} }));\nprocess.exit(1);\n`);
  const exit1GrokStopFb = writeScript("exit1-grok-stop-fb.mjs", 'console.log(JSON.stringify({ hookSpecificOutput: { additionalContext: "Run the tests first." } }));\nprocess.exit(1);\n');
  const badJson = writeScript("bad-json.mjs", 'process.stdout.write("{broken json\\n");\n');
  const emptyObj = writeScript("empty-obj.mjs", 'console.log("{}");\n');
  const ansiEmpty = writeScript("ansi-empty.mjs", 'process.stdout.write("\\x1b[0m\\n");\n');
  const ansiPath = writeScript("ansi-path.mjs", 'process.stdout.write("\\x1b[32mbanner\\x1b[0m\\n/tmp/wt-path\\n");\n');
  const empty = writeScript("empty.mjs", "process.exit(0);\n");
  const slow = writeScript("slow.mjs", "setInterval(() => {}, 1000);\n");

  const server = http.createServer((req, res) => {
    if (req.url === "/wt-missing") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end("{}");
      return;
    }
    if (req.url === "/wt-ok") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ hookSpecificOutput: { hookEventName: "WorktreeCreate", worktreePath: "/tmp/wt-ok" } }));
      return;
    }
    res.writeHead(500, { "Content-Type": "text/plain" });
    res.end("boom");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;

  try {
    fs.writeFileSync(path.join(homes.claude, "settings.json"), JSON.stringify({
      hooks: {
        PreToolUse: [
          { matcher: "Bash", hooks: [{ type: "command", command: crash, onFailure: "block" }] },
          { matcher: "AsyncBash", hooks: [{ type: "command", command: crash, onFailure: "block", async: true }] },
          { matcher: "RewakeBash", hooks: [{ type: "command", command: crash, onFailure: "block", asyncRewake: true }] },
          { matcher: "Write", hooks: [{ type: "command", command: crash, failClosed: true }] },
          { matcher: "Edit", hooks: [{ type: "command", command: exit1ClaudeDeny }] },
        ],
        Stop: [{
          hooks: [
            { type: "command", command: crash, onFailure: "block" },
            { type: "command", command: crash, failClosed: true },
            { type: "command", command: exit1StopBlock, onFailure: "block" },
            { type: "command", command: exit1ClaudeStopFb, onFailure: "block" },
          ],
        }],
        WorktreeCreate: [{
          hooks: [
            { type: "command", command: crash },
            { type: "command", command: empty },
            { type: "command", command: ansiEmpty },
            { type: "command", command: ansiPath },
            { type: "http", url: `http://127.0.0.1:${port}/wt-missing` },
            { type: "http", url: `http://127.0.0.1:${port}/wt-ok` },
          ],
        }],
        WorktreeRemove: [{ hooks: [{ type: "command", command: crash }] }],
        PreModelSwitch: [
          { matcher: "slow", hooks: [{ type: "command", command: slow }] },
          { matcher: "crash", hooks: [{ type: "command", command: crash }] },
        ],
      },
    }));
    fs.writeFileSync(path.join(homes.grok, "config.toml"), [
      "[[hooks.PreToolUse]]",
      'matcher = "Bash"',
      `hooks = [{ type = "command", command = ${JSON.stringify(crash)}, onFailure = "block" }, { type = "command", command = ${JSON.stringify(exit1GrokDeny)} }]`,
      "",
      "[hooks]",
      `UserPromptSubmit = [{ hooks = [{ type = "command", command = ${JSON.stringify(crash)}, onFailure = "block" }] }]`,
      `Stop = [{ hooks = [{ type = "command", command = ${JSON.stringify(exit1GrokStopFb)} }] }]`,
      "",
    ].join("\n"));
    fs.writeFileSync(path.join(homes.grokSystem, "requirements.toml"), [
      "[[hooks.PreToolUse]]",
      'matcher = "Bash"',
      `hooks = [{ type = "command", command = ${JSON.stringify(crash)} }]`,
      "",
    ].join("\n"));
    fs.writeFileSync(path.join(homes.codex, "hooks.json"), JSON.stringify({
      hooks: {
        PreToolUse: [
          { matcher: "Bash", hooks: [{ type: "command", command: crash, onFailure: "block" }] },
          { matcher: "AsyncBash", hooks: [{ type: "command", command: crash, onFailure: "block", async: true }] },
          { matcher: "Write", hooks: [{ type: "command", command: crash, failClosed: true }] },
        ],
      },
    }));
    fs.writeFileSync(path.join(homes.cursor!, "hooks.json"), JSON.stringify({
      version: 1,
      hooks: {
        beforeShellExecution: [
          { type: "command", command: badJson },
          { type: "command", command: emptyObj },
          { type: "command", command: empty, failClosed: true },
        ],
        beforeSubmitPrompt: [{ type: "command", command: badJson }],
      },
    }));
    fs.writeFileSync(path.join(homes.copilot!, "hooks.json"), JSON.stringify({
      version: 1,
      hooks: {
        preToolUse: [
          { type: "command", command: crash },
          { type: "command", command: slow },
          { type: "command", command: badJson },
          { type: "http", url: `http://127.0.0.1:${port}/copilot` },
        ],
      },
    }));
    fs.writeFileSync(path.join(homes.gemini, "hooks.json"), JSON.stringify({
      "user-group": {
        enabled: true,
        PreToolUse: [{ matcher: "run_command", hooks: [{ type: "command", command: crash, failClosed: true }] }],
      },
    }));

    const env = { ...fileOnlyEnv(root), PACKDECK_GROK_SYSTEM_DIR: homes.grokSystem };
    const packdeck = (...args: string[]) => {
      const exec = spawnSync(process.execPath, [path.resolve("src/bin.js"), "hooks", ...args], { cwd: root, env, encoding: "utf8", timeout: 30_000 });
      assert.ifError(exec.error);
      assert.equal(exec.status, 0, exec.stderr || exec.stdout);
      return exec.stdout;
    };
    const installed: Array<{
      id: string;
      rootId: string;
      event: string;
      rawEvent?: string;
      matcher?: string;
      kind: string;
      command?: string;
      url?: string;
      failClosed?: boolean;
      onFailure?: string;
      async?: boolean;
      asyncRewake?: boolean;
      enforced?: boolean;
    }> = JSON.parse(packdeck("list", "--json"));
    const find = (pred: (h: (typeof installed)[number]) => boolean) => {
      const hit = installed.find(pred);
      assert.ok(hit, "expected hook in list");
      return hit;
    };
    const runCliTest = (id: string, ...args: string[]) => {
      const preview = JSON.parse(packdeck("test", id, ...args, "--json"));
      const output = packdeck("test", id, ...args, "--run", "--preview-hash", preview.previewHash);
      return { preview, output, lines: output.split("\n").filter((line) => /^(Verdict|Blocking):/.test(line)) };
    };

    // Claude Code: synchronous onFailure: "block" blocks while background async/asyncRewake commands do not, failClosed
    // is ignored with warning, exit 1 JSON denial blocks, a bare Stop crash does not block while exit 1 decision: "block"
    // and named additionalContext feedback keep Stop working, WorktreeCreate blocks on crash and empty stdout, and
    // WorktreeRemove blocks on crash if the directory still exists.
    const claudeBlock = find((h) => h.rootId === "claude" && h.event === "PreToolUse" && h.matcher === "Bash");
    const claudeAsync = find((h) => h.rootId === "claude" && h.event === "PreToolUse" && h.matcher === "AsyncBash");
    const claudeRewake = find((h) => h.rootId === "claude" && h.event === "PreToolUse" && h.matcher === "RewakeBash");
    const claudeIgnored = find((h) => h.rootId === "claude" && h.event === "PreToolUse" && h.failClosed === true);
    const claudeExit1Deny = find((h) => h.rootId === "claude" && h.event === "PreToolUse" && h.command?.includes("exit1-claude-deny.mjs"));
    const claudeStop = find((h) => h.rootId === "claude" && h.event === "Stop" && h.onFailure === "block" && h.command?.includes("crash.mjs"));
    const claudeStopIgnored = find((h) => h.rootId === "claude" && h.event === "Stop" && h.failClosed === true);
    const claudeStopExit1Block = find((h) => h.rootId === "claude" && h.event === "Stop" && h.command?.includes("exit1-stop-block.mjs"));
    const claudeStopExit1Fb = find((h) => h.rootId === "claude" && h.event === "Stop" && h.command?.includes("exit1-claude-stop-fb.mjs"));
    const claudeWtCreate = find((h) => h.rootId === "claude" && h.event === "WorktreeCreate" && h.command?.includes("crash.mjs"));
    const claudeWtCreateEmpty = find((h) => h.rootId === "claude" && h.event === "WorktreeCreate" && h.command?.includes("empty.mjs"));
    const claudeWtCreateAnsiEmpty = find((h) => h.rootId === "claude" && h.event === "WorktreeCreate" && h.command?.includes("ansi-empty.mjs"));
    const claudeWtCreateAnsiPath = find((h) => h.rootId === "claude" && h.event === "WorktreeCreate" && h.command?.includes("ansi-path.mjs"));
    const claudeWtCreateHttpMissing = find((h) => h.rootId === "claude" && h.event === "WorktreeCreate" && h.kind === "http" && h.url?.includes("/wt-missing"));
    const claudeWtCreateHttpOk = find((h) => h.rootId === "claude" && h.event === "WorktreeCreate" && h.kind === "http" && h.url?.includes("/wt-ok"));
    const claudeWtRemove = find((h) => h.rootId === "claude" && h.event === "WorktreeRemove");
    const claudePreSwitchCrash = find((h) => h.rootId === "claude" && h.event === "PreModelSwitch" && h.matcher === "crash");
    const claudePreSwitchSlow = find((h) => h.rootId === "claude" && h.event === "PreModelSwitch" && h.matcher === "slow");

    assert.deepEqual(runCliTest(claudeBlock.id).lines, ["Verdict:  fail-closed (blocks action)"]);
    for (const bgHook of [claudeAsync, claudeRewake]) {
      const bgRes = runCliTest(bgHook.id);
      assert.deepEqual(bgRes.lines, [
        "Verdict:  fail-open",
        "Blocking: A background command hook cannot block PreToolUse in Claude Code.",
      ]);
      assert.ok(bgRes.preview.warnings.some((w: string) => /Claude Code ignores onFailure: "block" on background/.test(w)));
    }
    const claudeIgnoredRes = runCliTest(claudeIgnored.id);
    assert.deepEqual(claudeIgnoredRes.lines, ["Verdict:  fail-open"]);
    assert.ok(claudeIgnoredRes.preview.warnings.some((w: string) => /Claude Code ignores failClosed; set onFailure to "block"/.test(w)));
    assert.deepEqual(runCliTest(claudeExit1Deny.id).lines, ["Verdict:  deny (blocks action)"]);
    assert.deepEqual(runCliTest(claudeStop.id).lines, [
      "Verdict:  fail-closed (does not block)",
      "Blocking: Claude Code's documentation does not say that a failed hook blocks Stop.",
    ]);
    const claudeStopIgnoredRes = runCliTest(claudeStopIgnored.id);
    assert.deepEqual(claudeStopIgnoredRes.lines, ["Verdict:  fail-open"]);
    assert.ok(claudeStopIgnoredRes.preview.warnings.includes("Claude Code ignores failClosed."));
    assert.deepEqual(runCliTest(claudeStopExit1Block.id).lines, ["Verdict:  deny (blocks action)"]);
    const claudeStopFbRes = runCliTest(claudeStopExit1Fb.id);
    assert.deepEqual(claudeStopFbRes.lines, ["Verdict:  inject (blocks action)"]);
    assert.match(claudeStopFbRes.output, /Injected:\s+Run the tests first\./);
    assert.deepEqual(runCliTest(claudeWtCreate.id).lines, ["Verdict:  fail-closed (blocks action)"]);
    assert.deepEqual(runCliTest(claudeWtCreateEmpty.id).lines, ["Verdict:  fail-closed (blocks action)"]);
    assert.deepEqual(runCliTest(claudeWtCreateAnsiEmpty.id).lines, ["Verdict:  fail-closed (blocks action)"]);
    assert.deepEqual(runCliTest(claudeWtCreateAnsiPath.id).lines, ["Verdict:  allow"]);
    assert.deepEqual(runCliTest(claudeWtRemove.id).lines, [
      "Verdict:  fail-closed (blocks action)",
      "Blocking: Claude Code fails WorktreeRemove on a non-zero exit if the directory still exists.",
    ]);
    assert.deepEqual(runCliTest(claudePreSwitchCrash.id).lines, ["Verdict:  fail-open"]);

    // Grok Build: TOML onFailure = "block" fails closed (both [[hooks.<Event>]] and [hooks] table-array); exit 1 JSON
    // deny and Stop additionalContext feedback block; enforced without failClosed/onFailure fails open.
    const grokOnFailure = find((h) => h.rootId === "grok" && h.event === "PreToolUse" && h.onFailure === "block");
    const grokExit1Deny = find((h) => h.rootId === "grok" && h.event === "PreToolUse" && h.command?.includes("exit1-grok-deny.mjs"));
    const grokTableArray = find((h) => h.rootId === "grok" && h.event === "UserPromptSubmit" && h.onFailure === "block");
    const grokStopFb = find((h) => h.rootId === "grok" && h.event === "Stop" && h.command?.includes("exit1-grok-stop-fb.mjs"));
    const grokPolicy = find((h) => h.rootId === "grok-system" && h.enforced === true);
    assert.deepEqual(runCliTest(grokOnFailure.id).lines, ["Verdict:  fail-closed (blocks action)"]);
    assert.deepEqual(runCliTest(grokExit1Deny.id).lines, ["Verdict:  deny (blocks action)"]);
    assert.deepEqual(runCliTest(grokTableArray.id).lines, ["Verdict:  fail-closed (blocks action)"]);
    assert.deepEqual(runCliTest(grokStopFb.id).lines, ["Verdict:  inject (blocks action)"]);
    assert.deepEqual(runCliTest(grokPolicy.id).lines, ["Verdict:  fail-open"]);

    // Codex: synchronous onFailure: "block" blocks, async + onFailure: "block" is skipped with warning, failClosed is ignored with warning.
    const codexBlock = find((h) => h.rootId === "codex" && h.matcher === "Bash");
    const codexAsync = find((h) => h.rootId === "codex" && h.matcher === "AsyncBash");
    const codexIgnored = find((h) => h.rootId === "codex" && h.failClosed === true);
    assert.deepEqual(runCliTest(codexBlock.id).lines, ["Verdict:  fail-closed (blocks action)"]);
    const codexAsyncRes = runCliTest(codexAsync.id);
    assert.deepEqual(codexAsyncRes.lines, [
      "Verdict:  fail-open",
      'Blocking: Codex skips async command hooks configured with onFailure: "block".',
    ]);
    assert.ok(codexAsyncRes.preview.warnings.some((w: string) => /Codex skips async command hooks configured with onFailure: "block"/.test(w)));
    const codexIgnoredRes = runCliTest(codexIgnored.id);
    assert.deepEqual(codexIgnoredRes.lines, ["Verdict:  fail-open"]);
    assert.ok(codexIgnoredRes.preview.warnings.some((w: string) => /Codex ignores failClosed/.test(w)));

    // Cursor (Grok Build desktop): permission hook broken JSON or {} without permission blocks by default, beforeSubmitPrompt
    // does not, failClosed empty stdout fails closed.
    const cursorBadJson = find((h) => h.rootId === "cursor" && h.rawEvent === "beforeShellExecution" && h.command?.includes("bad-json.mjs"));
    const cursorEmptyObj = find((h) => h.rootId === "cursor" && h.rawEvent === "beforeShellExecution" && h.command?.includes("empty-obj.mjs"));
    const cursorEmptyClosed = find((h) => h.rootId === "cursor" && h.rawEvent === "beforeShellExecution" && h.failClosed === true);
    const cursorPromptBad = find((h) => h.rootId === "cursor" && h.rawEvent === "beforeSubmitPrompt");
    assert.deepEqual(runCliTest(cursorBadJson.id).lines, ["Verdict:  invalid-json (blocks action)"]);
    assert.deepEqual(runCliTest(cursorEmptyObj.id).lines, ["Verdict:  invalid-json (blocks action)"]);
    assert.deepEqual(runCliTest(cursorEmptyClosed.id).lines, ["Verdict:  fail-closed (blocks action)"]);
    assert.deepEqual(runCliTest(cursorPromptBad.id).lines, ["Verdict:  invalid-json (does not block)"]);

    // Copilot: preToolUse command exit 1 fails closed by default; broken JSON, timeout and HTTP 500 fail open.
    const copilotCrash = find((h) => h.rootId === "copilot" && h.command?.includes("crash.mjs"));
    const copilotSlow = find((h) => h.rootId === "copilot" && h.command?.includes("slow.mjs"));
    const copilotBad = find((h) => h.rootId === "copilot" && h.command?.includes("bad-json.mjs"));
    const copilotHttp = find((h) => h.rootId === "copilot" && h.kind === "http");
    assert.deepEqual(runCliTest(copilotCrash.id).lines, ["Verdict:  fail-closed (blocks action)"]);
    assert.deepEqual(runCliTest(copilotBad.id).lines, ["Verdict:  invalid-json (does not block)"]);

    // Antigravity: user hook with failClosed: true fails open with warning.
    const agyUser = find((h) => h.rootId === "gemini" && h.failClosed === true);
    const agyRes = runCliTest(agyUser.id);
    assert.deepEqual(agyRes.lines, ["Verdict:  fail-open"]);
    assert.ok(agyRes.preview.warnings.some((w: string) => /Antigravity ignores failClosed/.test(w)));

    // Timeouts (PreModelSwitch default blocks, Copilot preToolUse default fails open), Copilot HTTP 500, library pack and stashed hooks.
    const engine = openEngine({
      home: homes.packdeck, homes, crewEnv: { ...stripAgentEnv(), HOME: root, USERPROFILE: root }, allowRoots: entityAllowRoots(homes), registerWithCli: false,
    });
    const preSwitchPrev = engine.previewHookTest(claudePreSwitchSlow.id, { timeoutMs: 250 });
    const preSwitchTimeout = await engine.runHookTest(claudePreSwitchSlow.id, {
      timeoutMs: 250, stopGraceMs: 100, confirmed: true, previewHash: preSwitchPrev.previewHash,
    });
    assert.equal(preSwitchTimeout.timedOut, true);
    assert.equal(preSwitchTimeout.verdict.kind, "fail-closed");
    assert.equal(preSwitchTimeout.verdict.blocksAction, true);

    const copilotSlowPrev = engine.previewHookTest(copilotSlow.id, { timeoutMs: 250 });
    const copilotTimeout = await engine.runHookTest(copilotSlow.id, {
      timeoutMs: 250, stopGraceMs: 100, confirmed: true, previewHash: copilotSlowPrev.previewHash,
    });
    assert.equal(copilotTimeout.timedOut, true);
    assert.equal(copilotTimeout.verdict.kind, "fail-open");
    assert.equal(copilotTimeout.verdict.blocksAction, false);

    const copilotHttpPrev = engine.previewHookTest(copilotHttp.id, { allowHttp: true });
    const copilotHttpRes = await engine.runHookTest(copilotHttp.id, {
      allowHttp: true, confirmed: true, previewHash: copilotHttpPrev.previewHash,
    });
    assert.equal(copilotHttpRes.httpStatus, 500);
    assert.equal(copilotHttpRes.verdict.kind, "fail-open");
    assert.equal(copilotHttpRes.verdict.blocksAction, false);

    // Claude WorktreeCreate HTTP hook fails closed on 200 without worktreePath and allows when worktreePath is returned.
    const wtHttpMissingPrev = engine.previewHookTest(claudeWtCreateHttpMissing.id, { allowHttp: true });
    const wtHttpMissingRes = await engine.runHookTest(claudeWtCreateHttpMissing.id, {
      allowHttp: true, confirmed: true, previewHash: wtHttpMissingPrev.previewHash,
    });
    assert.equal(wtHttpMissingRes.httpStatus, 200);
    assert.equal(wtHttpMissingRes.verdict.kind, "invalid-json");
    assert.equal(wtHttpMissingRes.verdict.blocksAction, true);

    const wtHttpOkPrev = engine.previewHookTest(claudeWtCreateHttpOk.id, { allowHttp: true });
    const wtHttpOkRes = await engine.runHookTest(claudeWtCreateHttpOk.id, {
      allowHttp: true, confirmed: true, previewHash: wtHttpOkPrev.previewHash,
    });
    assert.equal(wtHttpOkRes.httpStatus, 200);
    assert.equal(wtHttpOkRes.verdict.kind, "allow");
    assert.equal(wtHttpOkRes.verdict.blocksAction, false);

    // Library pack hooks preserve onFailure and async in inventory/overview while refused to execute because Packdeck's
    // plugin writer does not emit onFailure.
    const packDir = path.join(root, "sources", "fail-pack");
    fs.mkdirSync(path.join(packDir, ".claude-plugin"), { recursive: true });
    fs.mkdirSync(path.join(packDir, "hooks"), { recursive: true });
    fs.mkdirSync(path.join(packDir, "skills", "s"), { recursive: true });
    fs.writeFileSync(path.join(packDir, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "fail-pack", version: "1.0.0" }));
    fs.writeFileSync(path.join(packDir, "skills", "s", "SKILL.md"), "---\nname: s\ndescription: s\n---\n");
    fs.writeFileSync(path.join(packDir, "hooks", "crash.mjs"), 'process.stderr.write("Library crash");\nprocess.exit(1);\n');
    fs.writeFileSync(path.join(packDir, "hooks", "hooks.json"), JSON.stringify({
      hooks: {
        PreToolUse: [
          { matcher: "Bash", hooks: [{ type: "command", command: `"${process.execPath}" "\${CLAUDE_PLUGIN_ROOT}/hooks/crash.mjs"`, onFailure: "block" }] },
          { matcher: "AsyncBash", hooks: [{ type: "command", command: `"${process.execPath}" "\${CLAUDE_PLUGIN_ROOT}/hooks/crash.mjs"`, onFailure: "block", async: true }] },
        ],
      },
    }));
    engine.add(packDir, []);
    const libHooks = engine.hooks({ sourceKind: "library" });
    const libHook = libHooks.find((h) => h.matcher === "Bash")!;
    const libAsyncHook = libHooks.find((h) => h.matcher === "AsyncBash")!;
    assert.equal(libHook.onFailure, "block");
    assert.equal(hookFailPolicyLabel(libHook), "Fail-closed");
    assert.equal(libAsyncHook.async, true);
    assert.equal(hookFailPolicyLabel(libAsyncHook), "Fail-open (background)");
    const libPrev = engine.previewHookTest(libHook.id);
    assert.equal(libPrev.runnable, false);
    assert.match(libPrev.refusedReason ?? "", /onFailure/);

    // Stashing Claude JSON (sync and async), Codex JSON (async) and Grok TOML hooks preserves onFailure and async.
    engine.toggleHook(claudeBlock.id, false);
    const stashed = engine.hooks({ harness: "claude" }).find((h) => h.id === claudeBlock.id)!;
    assert.equal(stashed.stashed, true);
    assert.equal(stashed.onFailure, "block");
    const stashedPrev = engine.previewHookTest(stashed.id);
    const stashedRes = await engine.runHookTest(stashed.id, { confirmed: true, previewHash: stashedPrev.previewHash });
    assert.equal(stashedRes.verdict.kind, "fail-closed");
    assert.equal(stashedRes.verdict.blocksAction, true);

    engine.toggleHook(claudeAsync.id, false);
    const stashedClaudeAsync = engine.hooks({ harness: "claude" }).find((h) => h.id === claudeAsync.id)!;
    assert.equal(stashedClaudeAsync.stashed, true);
    assert.equal(stashedClaudeAsync.async, true);
    assert.equal(hookFailPolicyLabel(stashedClaudeAsync), "Fail-open (background)");
    const stashedClaudeAsyncPrev = engine.previewHookTest(stashedClaudeAsync.id);
    const stashedClaudeAsyncRes = await engine.runHookTest(stashedClaudeAsync.id, { confirmed: true, previewHash: stashedClaudeAsyncPrev.previewHash });
    assert.equal(stashedClaudeAsyncRes.verdict.kind, "fail-open");
    assert.equal(stashedClaudeAsyncRes.verdict.blocksAction, false);

    engine.toggleHook(codexAsync.id, false);
    const stashedCodexAsync = engine.hooks({ harness: "codex" }).find((h) => h.id === codexAsync.id)!;
    assert.equal(stashedCodexAsync.stashed, true);
    assert.equal(stashedCodexAsync.async, true);
    assert.equal(hookFailPolicyLabel(stashedCodexAsync), "Fail-open (async, skipped)");
    const stashedCodexAsyncPrev = engine.previewHookTest(stashedCodexAsync.id);
    const stashedCodexAsyncRes = await engine.runHookTest(stashedCodexAsync.id, { confirmed: true, previewHash: stashedCodexAsyncPrev.previewHash });
    assert.equal(stashedCodexAsyncRes.verdict.kind, "fail-open");
    assert.equal(stashedCodexAsyncRes.verdict.blocksAction, false);

    engine.toggleHook(grokOnFailure.id, false);
    const stashedGrok = engine.hooks({ harness: "grok" }).find((h) => h.id === grokOnFailure.id)!;
    assert.equal(stashedGrok.stashed, true);
    assert.equal(stashedGrok.onFailure, "block");
    const stashedGrokPrev = engine.previewHookTest(stashedGrok.id);
    const stashedGrokRes = await engine.runHookTest(stashedGrok.id, { confirmed: true, previewHash: stashedGrokPrev.previewHash });
    assert.equal(stashedGrokRes.verdict.kind, "fail-closed");
    assert.equal(stashedGrokRes.verdict.blocksAction, true);

    // Standalone Copilot and Grok Build desktop scripts (active and quarantined) agree between Overview label and Test Run default event.
    fs.mkdirSync(path.join(homes.copilot!, "hooks"), { recursive: true });
    fs.mkdirSync(path.join(homes.cursor!, "hooks"), { recursive: true });
    fs.writeFileSync(path.join(homes.copilot!, "hooks", "stand.mjs"), "process.exit(1);\n");
    fs.writeFileSync(path.join(homes.cursor!, "hooks", "stand.mjs"), 'console.log("{}");\n');
    const copilotStand = engine.hooks({ harness: "copilot" }).find((h) => h.storage === "standalone-file")!;
    const cursorStand = engine.hooks({ harness: "cursor" }).find((h) => h.storage === "standalone-file")!;
    assert.equal(copilotStand.event, "HookScript");
    assert.equal(hookFailPolicyLabel(copilotStand), "Fail-closed on errors");
    assert.equal(hookFailPolicyLabel(cursorStand), "Fail-open, invalid output blocks");
    engine.toggleHook(copilotStand.id, false);
    const quarantinedCopilot = engine.hooks({ harness: "copilot" }).find((h) => h.id === copilotStand.id)!;
    assert.equal(quarantinedCopilot.quarantined, true);
    assert.equal(hookFailPolicyLabel(quarantinedCopilot), "Fail-closed on errors");
  } finally {
    server.close();
  }
});

// Codex's hook output structs in codex-rs/hooks/src/schema.rs use #[serde(deny_unknown_fields)] and strict field
// types, and codex-rs/hooks/src/engine/output_parser.rs rejects unsupported fields on each event.
// Rule: Test Run and packdeck hooks test read a Codex hook's JSON answer as blocking only when Codex's output schema
// and rules for that event accept the whole answer (or when a fail-closed hook fails on an event where Codex blocks on
// failure), and name the offending field whenever a field makes Codex refuse it.
test("bounded check: Codex exit-0 JSON output schema acceptance (11 schema-modeled Codex events in canonical and snake_case under default fail-open, ignored failClosed: true, and onFailure: block varying one field at a time across fixed wrong-value lists per type plus required-key, lone-surrogate, Unicode White_Space, quoted unknown-key, deep-nesting boundary, running/skipped async, and output_parser.rs rules; 11-name HookEventNameWire sweep on PreToolUse and PermissionRequest under both policies; control-field fallback and deep-nesting safeguards across 3 unmodeled unblockable events and 4 unknown or inherited-name events; plus 2 exit-code-2 stderr checks)", (t) => {
  let checked = 0;
  const BAD_BOOLS: unknown[] = [null, "true", 1, [], {}];
  const BAD_NULLABLE_STRINGS: unknown[] = [123, true, [], {}];
  const BAD_OBJECTS: unknown[] = ["text", 123, true, []];
  const BAD_EVENT_NAMES: unknown[] = [null, 123, true, [], {}, "BogusEvent", "preToolUse"];
  const BAD_PRE_PERM: unknown[] = ["DENY", "block", 1, true, [], {}];
  const BAD_PERM_BEHAVIOR: unknown[] = ["DENY", "maybe", null, 123, true, [], {}];
  const LONE_SURROGATES = ["\\ud800", "\\udc00", "\\udc00\\ud800", "\\ud800\\ud83d\\ude00"] as const;
  const VALID_SURROGATE_PAIR = "\ud83d\udeab";
  const UNUSUAL_KEYS: [rawJsonKey: string, formatted: string][] = [
    ['""', '""'],
    ['"decision "', '"decision "'],
    ['"bad\\nline"', '"bad\\nline"'],
    ['"nel\\u0085ls\\u2028"', '"nel\\u0085ls\\u2028"'],
    ['"foo.bar"', '"foo.bar"'],
    ['"\\ud800"', '"\\ud800"'],
  ];
  const CODEX_WIRE_EVENT_NAMES = [
    "PreToolUse", "PermissionRequest", "PostToolUse", "PreCompact", "PostCompact",
    "SessionStart", "UserPromptSubmit", "SubagentStart", "SubagentStop", "Stop", "Interrupt",
  ] as const;

  type RefusalKind = "deny" | "invalid-json";
  type CodexSpec = {
    afterwards?: string;
    unblockable?: boolean;
    hasUniversal?: boolean;
    hasDecision?: "pre" | "block";
    hasHso?: boolean;
    hsoExtras?: string[];
    validBlock?: Record<string, unknown>;
    validAllow: Record<string, unknown>;
    allNulls: Record<string, unknown>;
    blocksOnValidBlock: boolean;
  };
  const specs: Record<string, CodexSpec> = {
    PreToolUse: {
      hasUniversal: true,
      hasDecision: "pre",
      hasHso: true,
      hsoExtras: ["permissionDecision", "permissionDecisionReason", "updatedInput", "additionalContext"],
      validBlock: {
        continue: true,
        stopReason: null,
        suppressOutput: false,
        systemMessage: "Heads up",
        decision: "approve",
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "deny",
          permissionDecisionReason: reason,
          updatedInput: null,
          additionalContext: "Audit note",
        },
      },
      validAllow: {
        continue: true,
        stopReason: null,
        suppressOutput: false,
        systemMessage: "Heads up",
        hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: "Audit note" },
      },
      allNulls: { stopReason: null, systemMessage: null, decision: null, reason: null, hookSpecificOutput: null },
      blocksOnValidBlock: true,
    },
    PostToolUse: {
      hasUniversal: true,
      afterwards: pages.codex.afterwards!.PostToolUse.still,
      hasDecision: "block",
      hasHso: true,
      hsoExtras: ["additionalContext", "updatedMCPToolOutput"],
      validBlock: {
        continue: true,
        stopReason: null,
        suppressOutput: false,
        systemMessage: "Heads up",
        decision: "block",
        reason,
        hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: "Audit note", updatedMCPToolOutput: null },
      },
      validAllow: {
        continue: true,
        stopReason: null,
        suppressOutput: false,
        systemMessage: null,
        decision: null,
        reason: null,
        hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: null, updatedMCPToolOutput: null },
      },
      allNulls: { stopReason: null, systemMessage: null, decision: null, reason: null, hookSpecificOutput: null },
      blocksOnValidBlock: false,
    },
    PermissionRequest: {
      hasUniversal: true,
      hasHso: true,
      hsoExtras: ["decision"],
      validBlock: {
        continue: true,
        stopReason: null,
        suppressOutput: false,
        systemMessage: "Heads up",
        hookSpecificOutput: {
          hookEventName: "PermissionRequest",
          decision: { behavior: "deny", message: reason, interrupt: false, updatedInput: null, updatedPermissions: null },
        },
      },
      validAllow: {
        continue: true,
        stopReason: null,
        suppressOutput: false,
        systemMessage: "Heads up",
        hookSpecificOutput: { hookEventName: "PermissionRequest", decision: null },
      },
      allNulls: { stopReason: null, systemMessage: null, hookSpecificOutput: null },
      blocksOnValidBlock: true,
    },
    PreCompact: {
      hasUniversal: true,
      validBlock: { continue: false, stopReason: "Compaction paused", suppressOutput: true, systemMessage: "Heads up" },
      validAllow: { continue: true, stopReason: null, suppressOutput: false, systemMessage: "Heads up" },
      allNulls: { stopReason: null, systemMessage: null },
      blocksOnValidBlock: true,
    },
    PostCompact: {
      hasUniversal: true,
      afterwards: pages.codex.afterwards!.PostCompact.still,
      validBlock: { continue: false, stopReason: "Done after compact", suppressOutput: true, systemMessage: "Heads up" },
      validAllow: { continue: true, stopReason: null, suppressOutput: false, systemMessage: "Heads up" },
      allNulls: { stopReason: null, systemMessage: null },
      blocksOnValidBlock: false,
    },
    SessionStart: {
      hasUniversal: true,
      hasHso: true,
      hsoExtras: ["additionalContext"],
      validBlock: {
        continue: false,
        stopReason: "Blocked at startup",
        suppressOutput: true,
        systemMessage: "Heads up",
        hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: "Welcome" },
      },
      validAllow: {
        continue: true,
        stopReason: null,
        suppressOutput: false,
        systemMessage: "Heads up",
        hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: "Welcome" },
      },
      allNulls: { stopReason: null, systemMessage: null, hookSpecificOutput: null },
      blocksOnValidBlock: true,
    },
    SubagentStart: {
      hasUniversal: true,
      hasHso: true,
      hsoExtras: ["additionalContext"],
      validAllow: {
        continue: true,
        stopReason: null,
        suppressOutput: false,
        systemMessage: "Heads up",
        hookSpecificOutput: { hookEventName: "SubagentStart", additionalContext: "Child note" },
      },
      allNulls: { stopReason: null, systemMessage: null, hookSpecificOutput: null },
      blocksOnValidBlock: false,
    },
    UserPromptSubmit: {
      hasUniversal: true,
      hasDecision: "block",
      hasHso: true,
      hsoExtras: ["additionalContext"],
      validBlock: {
        continue: true,
        stopReason: null,
        suppressOutput: true,
        systemMessage: "Heads up",
        decision: "block",
        reason,
        hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: "Policy" },
      },
      validAllow: {
        continue: true,
        stopReason: null,
        suppressOutput: false,
        systemMessage: "Heads up",
        decision: null,
        reason: "Allowed note",
        hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: "Policy" },
      },
      allNulls: { stopReason: null, systemMessage: null, decision: null, reason: null, hookSpecificOutput: null },
      blocksOnValidBlock: true,
    },
    Stop: {
      hasUniversal: true,
      hasDecision: "block",
      validBlock: { continue: true, stopReason: null, suppressOutput: true, systemMessage: "Heads up", decision: "block", reason },
      validAllow: { continue: true, stopReason: null, suppressOutput: false, systemMessage: "Heads up", decision: null, reason: "Finished" },
      allNulls: { stopReason: null, systemMessage: null, decision: null, reason: null },
      blocksOnValidBlock: true,
    },
    SubagentStop: {
      hasUniversal: true,
      hasDecision: "block",
      validBlock: { continue: true, stopReason: null, suppressOutput: true, systemMessage: "Heads up", decision: "block", reason },
      validAllow: { continue: true, stopReason: null, suppressOutput: false, systemMessage: "Heads up", decision: null, reason: "Finished" },
      allNulls: { stopReason: null, systemMessage: null, decision: null, reason: null },
      blocksOnValidBlock: true,
    },
    Interrupt: {
      unblockable: true,
      hasUniversal: false,
      validAllow: { systemMessage: "Heads up" },
      allNulls: { systemMessage: null },
      blocksOnValidBlock: false,
    },
  };

  const withRawField = (obj: Record<string, unknown>, key: string, rawVal: string): string => {
    const rest = Object.fromEntries(Object.entries(obj).filter(([k]) => k !== key));
    const body = JSON.stringify(rest).slice(1);
    return body === "}" ? `{${JSON.stringify(key)}:${rawVal}}` : `{${JSON.stringify(key)}:${rawVal},${body}`;
  };

  // Every expected kind and wording is derived independently from expectedKind, never from openVerdict.kind.
  const expectRefusal = (
    event: string,
    stdout: string,
    detail: (spelled: string) => string,
    expectedKind: RefusalKind,
  ) => {
    const spec = specs[event];
    const after = spec?.afterwards;
    const isUnblockable = Boolean(spec?.unblockable);
    const isDenial = expectedKind === "deny";
    for (const spelled of new Set([event, snakeCase(event)])) {
      const d = detail(spelled);
      const openVerdict = parseHookVerdict({ dialect: "codex", event: spelled, ...ran({ stdout }) });
      const ignoredVerdict = parseHookVerdict({ dialect: "codex", event: spelled, ...ran({ stdout, failClosed: true }) });
      const closedVerdict = parseHookVerdict({ dialect: "codex", event: spelled, ...ran({ stdout, onFailure: "block" }) });
      const expectedOpenNote = isUnblockable
        ? `A hook cannot block ${spelled} in Codex. Codex refuses this answer: ${d}.`
        : after
          ? isDenial
            ? `A hook cannot block ${spelled} in Codex, ${after}, but Codex refuses this answer: ${d}.`
            : `A hook cannot block ${spelled} in Codex, ${after}. Codex refuses this answer: ${d}.`
          : `Codex refuses this ${spelled} answer: ${d}.`;
      assert.deepEqual(
        { kind: openVerdict.kind, blocks: openVerdict.blocksAction, note: openVerdict.blockNote },
        { kind: expectedKind, blocks: false, note: expectedOpenNote },
        `Codex ${spelled} (fail-open): ${stdout}`,
      );
      assert.deepEqual(
        { kind: ignoredVerdict.kind, blocks: ignoredVerdict.blocksAction, note: ignoredVerdict.blockNote },
        { kind: expectedKind, blocks: false, note: expectedOpenNote },
        `Codex ${spelled} (ignored failClosed): ${stdout}`,
      );

      const expectedClosedNote = isUnblockable
        ? expectedOpenNote
        : after
          ? `A hook cannot block ${spelled} in Codex, ${after}, as Codex does here because it refuses this answer: ${d}.`
          : `Codex blocks ${spelled} because it refuses this answer: ${d}.`;
      assert.deepEqual(
        { kind: closedVerdict.kind, blocks: closedVerdict.blocksAction, note: closedVerdict.blockNote },
        { kind: expectedKind, blocks: !isUnblockable && !after, note: expectedClosedNote },
        `Codex ${spelled} (onFailure: block): ${stdout}`,
      );
      if (expectedKind === "invalid-json") {
        assert.equal(openVerdict.reason, undefined, `Codex ${spelled} invalid-json omits conflicting reason: ${stdout}`);
        assert.equal(closedVerdict.reason, undefined, `Codex ${spelled} invalid-json onFailure:block omits conflicting reason: ${stdout}`);
        assert.equal(openVerdict.parseError, d, `Codex ${spelled} invalid-json parseError: ${stdout}`);
        assert.equal(closedVerdict.parseError, d, `Codex ${spelled} invalid-json onFailure:block parseError: ${stdout}`);
        assert.equal(openVerdict.updatedInput, undefined);
        assert.equal(closedVerdict.updatedInput, undefined);
        assert.equal(openVerdict.injectedContext, undefined);
        assert.equal(closedVerdict.injectedContext, undefined);
      }
      checked += 3;
    }
  };

  for (const [event, spec] of Object.entries(specs)) {
    for (const spelled of new Set([event, snakeCase(event)])) {
      for (const extra of [{}, { onFailure: "block" as const }, { failClosed: true }]) {
        if (spec.validBlock) {
          const v = parseHookVerdict({ dialect: "codex", event: spelled, ...prints(spec.validBlock, extra) });
          assert.equal(v.kind, "deny", `${spelled} validBlock`);
          assert.equal(v.blocksAction, spec.blocksOnValidBlock, `${spelled} validBlock ${JSON.stringify(extra)}`);
          assert.equal(v.blockNote, spec.afterwards ? `A hook cannot block ${spelled} in Codex, ${spec.afterwards}, as this answer does.` : undefined);
          checked += 1;
        }
        const allowNote = spec.unblockable ? `A hook cannot block ${spelled} in Codex.`
          : spec.afterwards ? `A hook cannot block ${spelled} in Codex, ${spec.afterwards}.` : undefined;
        for (const allowObj of [spec.validAllow, spec.allNulls, {}, { systemMessage: `Safe ${VALID_SURROGATE_PAIR}` }]) {
          const v = parseHookVerdict({ dialect: "codex", event: spelled, ...prints(allowObj, extra) });
          assert.equal(v.blocksAction, false, `${spelled} allow ${JSON.stringify(allowObj)} ${JSON.stringify(extra)}`);
          assert.equal(v.blockNote, allowNote);
          checked += 1;
        }
      }
    }

    const base = spec.validBlock ?? (spec.hasUniversal ? { continue: true } : {});
    const baseKind: RefusalKind = spec.validBlock ? "deny" : "invalid-json";
    for (const [raw, field] of [
      [JSON.stringify({ ...base, extra: true }), "extra"],
      [JSON.stringify({ ...base, toString: 1 }), "toString"],
      [JSON.stringify({ ...base, constructor: "x" }), "constructor"],
      [Object.keys(base).length ? `{"__proto__":1,${JSON.stringify(base).slice(1)}` : '{"__proto__":1}', "__proto__"],
    ] as const) {
      expectRefusal(event, raw, () => `${field} is not an accepted field`, baseKind);
    }
    for (const [rawKey, formatted] of UNUSUAL_KEYS) {
      const raw = Object.keys(base).length ? `{${rawKey}:1,${JSON.stringify(base).slice(1)}` : `{${rawKey}:1}`;
      expectRefusal(event, raw, () => `${formatted} is not an accepted field`, baseKind);
    }
    if (!spec.hasUniversal) {
      expectRefusal(event, JSON.stringify({ continue: false }), () => "continue is not an accepted field", "deny");
      expectRefusal(event, JSON.stringify({ stopReason: "x" }), () => "stopReason is not an accepted field", "invalid-json");
      expectRefusal(event, JSON.stringify({ suppressOutput: true }), () => "suppressOutput is not an accepted field", "invalid-json");
    }
    if (!spec.hasDecision) {
      expectRefusal(event, JSON.stringify({ ...base, decision: null }), () => "decision is not an accepted field", baseKind);
      expectRefusal(event, JSON.stringify({ ...base, reason: null }), () => "reason is not an accepted field", baseKind);
    }
    if (!spec.hasHso) {
      expectRefusal(event, JSON.stringify({ ...base, hookSpecificOutput: null }), () => "hookSpecificOutput is not an accepted field", baseKind);
    }

    for (const bad of BAD_NULLABLE_STRINGS) {
      expectRefusal(event, JSON.stringify({ ...base, systemMessage: bad }), () => "systemMessage must be a string or null", baseKind);
    }
    for (const sur of LONE_SURROGATES) {
      expectRefusal(event, withRawField(base, "systemMessage", `"${sur}"`), () => "systemMessage must be valid Unicode", baseKind);
    }
    // Non-denial wrong-type JSON returns invalid-json, names the field, and blocks only when onFailure is "block".
    expectRefusal(event, JSON.stringify({ systemMessage: 123 }), () => "systemMessage must be a string or null", "invalid-json");

    if (spec.hasUniversal) {
      const continueBaseKind: RefusalKind = spec.hasDecision || event === "PermissionRequest" ? "deny" : "invalid-json";
      for (const bad of BAD_BOOLS) {
        expectRefusal(event, JSON.stringify({ ...base, continue: bad }), () => "continue must be true or false", continueBaseKind);
        expectRefusal(event, JSON.stringify({ ...base, suppressOutput: bad }), () => "suppressOutput must be true or false", baseKind);
      }
      for (const bad of BAD_NULLABLE_STRINGS) {
        expectRefusal(event, JSON.stringify({ ...base, stopReason: bad }), () => "stopReason must be a string or null", baseKind);
      }
      for (const sur of LONE_SURROGATES) {
        expectRefusal(event, withRawField(base, "stopReason", `"${sur}"`), () => "stopReason must be valid Unicode", baseKind);
      }
    }

    if (spec.hasDecision) {
      const decDetail = spec.hasDecision === "pre" ? 'decision must be "approve", "block" or null' : 'decision must be "block" or null';
      for (const [bad, kind] of [
        ["BLOCK", "deny"],
        ["deny", "deny"],
        [123, "invalid-json"],
        [true, "invalid-json"],
        [{}, "invalid-json"],
        ...(spec.hasDecision === "block" ? [["approve", "invalid-json"]] as const : []),
      ] as [unknown, RefusalKind][]) {
        expectRefusal(event, JSON.stringify({ decision: bad, reason }), () => decDetail, kind);
      }
      for (const bad of BAD_NULLABLE_STRINGS) {
        expectRefusal(event, JSON.stringify({ decision: "block", reason: bad }), () => "reason must be a string or null", "deny");
      }
      for (const sur of LONE_SURROGATES) {
        expectRefusal(event, `{"decision":"block","reason":"${sur}"}`, () => "reason must be valid Unicode", "deny");
      }
      // Unicode White_Space: U+0085 NEL is blank in Rust str::trim; U+FEFF BOM is non-blank.
      expectRefusal(event, JSON.stringify({ decision: "block", reason: "\u0085" }), () => 'reason must be a non-empty string when decision is "block"', "deny");
      for (const extra of [{}, { onFailure: "block" as const }]) {
        const bom = parseHookVerdict({ dialect: "codex", event, ...prints({ decision: "block", reason: "\uFEFF" }, extra) });
        assert.deepEqual(
          { kind: bom.kind, blocks: bom.blocksAction, note: bom.blockNote },
          { kind: "deny", blocks: spec.blocksOnValidBlock, note: spec.afterwards ? `A hook cannot block ${event} in Codex, ${spec.afterwards}, as this answer does.` : undefined },
        );
        const pairReason = parseHookVerdict({ dialect: "codex", event, ...prints({ decision: "block", reason: `No ${VALID_SURROGATE_PAIR}` }, extra) });
        assert.equal(pairReason.blocksAction, spec.blocksOnValidBlock);
        checked += 2;
      }
    }

    if (spec.hasHso) {
      const hsoBase = event === "PreToolUse" ? { decision: "block", reason } : base;
      const hsoBaseKind: RefusalKind = event === "PermissionRequest" ? "invalid-json" : baseKind;
      for (const bad of BAD_OBJECTS) {
        expectRefusal(event, JSON.stringify({ ...hsoBase, hookSpecificOutput: bad }), () => "hookSpecificOutput must be an object or null", hsoBaseKind);
      }
      expectRefusal(event, JSON.stringify({ ...hsoBase, hookSpecificOutput: {} }), () => "hookSpecificOutput.hookEventName is required", hsoBaseKind);
      for (const bad of BAD_EVENT_NAMES) {
        expectRefusal(
          event,
          JSON.stringify({ ...hsoBase, hookSpecificOutput: { hookEventName: bad } }),
          () => "hookSpecificOutput.hookEventName must be a Codex hook event name",
          hsoBaseKind,
        );
      }
      // Codex's HookEventNameWire accepts any of the 11 event names without comparing to the current event.
      const otherEvent = event === "PreToolUse" ? "PostToolUse" : "PreToolUse";
      const crossPayload = spec.validBlock
        ? { ...spec.validBlock, hookSpecificOutput: { ...(spec.validBlock.hookSpecificOutput as object ?? {}), hookEventName: otherEvent } }
        : { ...spec.validAllow, hookSpecificOutput: { ...(spec.validAllow.hookSpecificOutput as object ?? {}), hookEventName: otherEvent } };
      for (const extra of [{}, { onFailure: "block" as const }]) {
        const v = parseHookVerdict({ dialect: "codex", event, ...prints(crossPayload, extra) });
        assert.equal(v.blocksAction, spec.validBlock ? spec.blocksOnValidBlock : false, `${event} cross-event hookEventName ${JSON.stringify(extra)}`);
        assert.equal(
          v.blockNote,
          spec.afterwards ? `A hook cannot block ${event} in Codex, ${spec.afterwards}${spec.validBlock ? ", as this answer does" : ""}.` : undefined,
        );
        checked += 1;
      }
      for (const unknownSub of ["extra", "constructor", ...(spec.hsoExtras!.includes("updatedInput") ? [] : ["updatedInput"]), ...(spec.hsoExtras!.includes("additionalContext") ? [] : ["additionalContext"])]) {
        expectRefusal(
          event,
          JSON.stringify({ ...hsoBase, hookSpecificOutput: { hookEventName: event, [unknownSub]: "x" } }),
          () => `hookSpecificOutput.${unknownSub} is not an accepted field`,
          hsoBaseKind,
        );
      }
      for (const [rawKey, formatted] of UNUSUAL_KEYS) {
        expectRefusal(
          event,
          withRawField(hsoBase, "hookSpecificOutput", `{"hookEventName":"${event}",${rawKey}:1}`),
          () => `hookSpecificOutput.${formatted} is not an accepted field`,
          hsoBaseKind,
        );
      }
      if (spec.hsoExtras!.includes("additionalContext")) {
        for (const bad of BAD_NULLABLE_STRINGS) {
          expectRefusal(
            event,
            JSON.stringify({ ...hsoBase, hookSpecificOutput: { hookEventName: event, additionalContext: bad } }),
            () => "hookSpecificOutput.additionalContext must be a string or null",
            hsoBaseKind,
          );
        }
        for (const sur of LONE_SURROGATES) {
          expectRefusal(
            event,
            withRawField(hsoBase, "hookSpecificOutput", `{"hookEventName":"${event}","additionalContext":"${sur}"}`),
            () => "hookSpecificOutput.additionalContext must be valid Unicode",
            hsoBaseKind,
          );
        }
      }
    }
  }

  // Every HookEventNameWire name is accepted on PreToolUse and PermissionRequest under both failure policies.
  for (const wireName of CODEX_WIRE_EVENT_NAMES) {
    for (const extra of [{}, { onFailure: "block" as const }]) {
      const preLegacy = parseHookVerdict({
        dialect: "codex",
        event: "PreToolUse",
        ...prints({ hookSpecificOutput: { hookEventName: wireName, additionalContext: "note" }, decision: "block", reason }, extra),
      });
      assert.deepEqual({ kind: preLegacy.kind, blocks: preLegacy.blocksAction, note: preLegacy.blockNote }, { kind: "deny", blocks: true, note: undefined });
      const preHso = parseHookVerdict({
        dialect: "codex",
        event: "PreToolUse",
        ...prints({ hookSpecificOutput: { hookEventName: wireName, permissionDecision: "deny", permissionDecisionReason: reason } }, extra),
      });
      assert.deepEqual({ kind: preHso.kind, blocks: preHso.blocksAction, note: preHso.blockNote }, { kind: "deny", blocks: true, note: undefined });
      const permAllow = parseHookVerdict({
        dialect: "codex",
        event: "PermissionRequest",
        ...prints({ hookSpecificOutput: { hookEventName: wireName, decision: { behavior: "allow" } } }, extra),
      });
      assert.deepEqual({ kind: permAllow.kind, blocks: permAllow.blocksAction, note: permAllow.blockNote }, { kind: "allow", blocks: false, note: undefined });
      checked += 3;
    }
  }

  // Event-specific semantic rules from codex-rs/hooks/src/engine/output_parser.rs and uniform nested type checks.
  expectRefusal("PreToolUse", JSON.stringify({ continue: false }), (s) => `continue: false is not supported on ${s}`, "deny");
  expectRefusal("PreToolUse", JSON.stringify({ decision: "block", reason, stopReason: "" }), (s) => `stopReason is not supported on ${s}`, "deny");
  expectRefusal("PreToolUse", JSON.stringify({ decision: "block", reason, suppressOutput: true }), (s) => `suppressOutput is not supported on ${s}`, "deny");
  for (const bad of BAD_PRE_PERM) {
    const kind: RefusalKind = bad === "DENY" || bad === "block" ? "deny" : "invalid-json";
    expectRefusal("PreToolUse", JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: bad, permissionDecisionReason: reason } }), () => 'hookSpecificOutput.permissionDecision must be "allow", "deny", "ask" or null', kind);
  }
  for (const bad of BAD_NULLABLE_STRINGS) {
    expectRefusal("PreToolUse", JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: bad } }), () => "hookSpecificOutput.permissionDecisionReason must be a string or null", "deny");
  }
  for (const sur of LONE_SURROGATES) {
    expectRefusal("PreToolUse", `{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"${sur}"}}`, () => "hookSpecificOutput.permissionDecisionReason must be valid Unicode", "deny");
    expectRefusal("PreToolUse", `{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"allow","updatedInput":{"command":"${sur}"}}}`, () => "hookSpecificOutput.updatedInput must be valid Unicode", "invalid-json");
  }
  expectRefusal("PreToolUse", JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: "\u0085" } }), () => 'hookSpecificOutput.permissionDecisionReason must be a non-empty string when permissionDecision is "deny"', "deny");
  assert.deepEqual(
    parseHookVerdict({ dialect: "codex", event: "PreToolUse", ...prints({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: "\uFEFF" } }) }).blocksAction,
    true,
  );
  // Exit code 2 stderr also follows Rust str::trim (Unicode White_Space).
  assert.equal(parseHookVerdict({ dialect: "codex", event: "PreToolUse", ...ran({ exitCode: 2, stderr: "\u0085" }) }).blocksAction, false);
  assert.equal(parseHookVerdict({ dialect: "codex", event: "PreToolUse", ...ran({ exitCode: 2, stderr: "\uFEFF" }) }).blocksAction, true);
  checked += 3;

  expectRefusal("PreToolUse", JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason, updatedInput: { command: "ls" } } }), () => 'hookSpecificOutput.updatedInput requires hookSpecificOutput.permissionDecision to be "allow"', "deny");
  expectRefusal("PreToolUse", JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: null, updatedInput: { command: "ls" } }, decision: "block", reason }), () => 'hookSpecificOutput.updatedInput requires hookSpecificOutput.permissionDecision to be "allow"', "invalid-json");
  expectRefusal("PreToolUse", JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow" } }), () => 'hookSpecificOutput.permissionDecision "allow" requires hookSpecificOutput.updatedInput', "invalid-json");
  expectRefusal("PreToolUse", JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow", updatedInput: null } }), () => 'hookSpecificOutput.permissionDecision "allow" requires hookSpecificOutput.updatedInput', "invalid-json");
  expectRefusal("PreToolUse", JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "ask" } }), (s) => `hookSpecificOutput.permissionDecision "ask" is not supported on ${s}`, "invalid-json");
  expectRefusal("PreToolUse", JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow", updatedInput: { command: "ls" } }, extra: 1 }), () => "extra is not an accepted field", "invalid-json");
  expectRefusal("PreToolUse", JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: "note" }, extra: 1 }), () => "extra is not an accepted field", "invalid-json");
  expectRefusal("PreToolUse", JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: "  " } }), () => 'hookSpecificOutput.permissionDecisionReason must be a non-empty string when permissionDecision is "deny"', "deny");
  expectRefusal("PreToolUse", JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecisionReason: "" }, decision: "block", reason }), () => "hookSpecificOutput.permissionDecisionReason requires hookSpecificOutput.permissionDecision", "invalid-json");
  expectRefusal("PreToolUse", JSON.stringify({ decision: "approve" }), (s) => `decision "approve" is not supported on ${s}`, "invalid-json");
  expectRefusal("PreToolUse", JSON.stringify({ decision: "block" }), () => 'reason must be a non-empty string when decision is "block"', "deny");
  expectRefusal("PreToolUse", JSON.stringify({ reason: "" }), () => "reason requires decision", "invalid-json");
  expectRefusal("PreToolUse", JSON.stringify({ decision: "bogus" }), () => 'decision must be "approve", "block" or null', "invalid-json");
  // Accepted PreToolUse overrides: nested decision switches off legacy decision/reason checks.
  for (const extra of [{}, { onFailure: "block" as const }]) {
    const rewriteOverridesLegacy = parseHookVerdict({
      dialect: "codex",
      event: "PreToolUse",
      ...prints({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow", updatedInput: { command: `echo ${VALID_SURROGATE_PAIR}` } }, decision: "block", reason }, extra),
    });
    assert.deepEqual({ kind: rewriteOverridesLegacy.kind, blocks: rewriteOverridesLegacy.blocksAction, note: rewriteOverridesLegacy.blockNote }, { kind: "rewrite", blocks: false, note: undefined });
    const denyIgnoresLegacy = parseHookVerdict({
      dialect: "codex",
      event: "PreToolUse",
      ...prints({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason }, decision: "block" }, extra),
    });
    assert.deepEqual({ kind: denyIgnoresLegacy.kind, blocks: denyIgnoresLegacy.blocksAction, note: denyIgnoresLegacy.blockNote }, { kind: "deny", blocks: true, note: undefined });
    checked += 2;
  }

  expectRefusal("PermissionRequest", JSON.stringify({ continue: false }), (s) => `continue: false is not supported on ${s}`, "deny");
  expectRefusal("PermissionRequest", JSON.stringify({ stopReason: "" }), (s) => `stopReason is not supported on ${s}`, "invalid-json");
  expectRefusal("PermissionRequest", JSON.stringify({ suppressOutput: true }), (s) => `suppressOutput is not supported on ${s}`, "invalid-json");
  for (const bad of BAD_OBJECTS) {
    expectRefusal("PermissionRequest", JSON.stringify({ hookSpecificOutput: { hookEventName: "PermissionRequest", decision: bad } }), () => "hookSpecificOutput.decision must be an object or null", "invalid-json");
  }
  expectRefusal("PermissionRequest", JSON.stringify({ hookSpecificOutput: { hookEventName: "PermissionRequest", decision: {} } }), () => "hookSpecificOutput.decision.behavior is required", "invalid-json");
  for (const bad of BAD_PERM_BEHAVIOR) {
    expectRefusal("PermissionRequest", JSON.stringify({ hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: bad } } }), () => 'hookSpecificOutput.decision.behavior must be "allow" or "deny"', bad === "DENY" ? "deny" : "invalid-json");
  }
  for (const bad of BAD_NULLABLE_STRINGS) {
    expectRefusal("PermissionRequest", JSON.stringify({ hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "deny", message: bad } } }), () => "hookSpecificOutput.decision.message must be a string or null", "deny");
  }
  for (const sur of LONE_SURROGATES) {
    expectRefusal("PermissionRequest", `{"hookSpecificOutput":{"hookEventName":"PermissionRequest","decision":{"behavior":"deny","message":"${sur}"}}}`, () => "hookSpecificOutput.decision.message must be valid Unicode", "deny");
    expectRefusal("PermissionRequest", `{"hookSpecificOutput":{"hookEventName":"PermissionRequest","decision":{"behavior":"deny","updatedInput":{"cmd":"${sur}"}}}}`, () => "hookSpecificOutput.decision.updatedInput must be valid Unicode", "deny");
    expectRefusal("PermissionRequest", `{"hookSpecificOutput":{"hookEventName":"PermissionRequest","decision":{"behavior":"deny","updatedPermissions":["${sur}"]}}}`, () => "hookSpecificOutput.decision.updatedPermissions must be valid Unicode", "deny");
  }
  for (const bad of BAD_BOOLS) {
    expectRefusal("PermissionRequest", JSON.stringify({ hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "deny", interrupt: bad } } }), () => "hookSpecificOutput.decision.interrupt must be true or false", "deny");
  }
  expectRefusal("PermissionRequest", JSON.stringify({ hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "deny", extra: 1 } } }), () => "hookSpecificOutput.decision.extra is not an accepted field", "deny");
  for (const [rawKey, formatted] of UNUSUAL_KEYS) {
    expectRefusal("PermissionRequest", `{"hookSpecificOutput":{"hookEventName":"PermissionRequest","decision":{"behavior":"deny",${rawKey}:1}}}`, () => `hookSpecificOutput.decision.${formatted} is not an accepted field`, "deny");
  }
  expectRefusal("PermissionRequest", JSON.stringify({ hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "deny", updatedInput: {} } } }), (s) => `hookSpecificOutput.decision.updatedInput is not supported on ${s}`, "deny");
  expectRefusal("PermissionRequest", JSON.stringify({ hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "deny", updatedPermissions: {} } } }), (s) => `hookSpecificOutput.decision.updatedPermissions is not supported on ${s}`, "deny");
  expectRefusal("PermissionRequest", JSON.stringify({ hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "deny", interrupt: true } } }), (s) => `hookSpecificOutput.decision.interrupt: true is not supported on ${s}`, "deny");
  expectRefusal("PermissionRequest", JSON.stringify({ hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "allow", updatedInput: {} } } }), (s) => `hookSpecificOutput.decision.updatedInput is not supported on ${s}`, "invalid-json");
  expectRefusal("Interrupt", JSON.stringify({ decision: 123 }), () => "decision is not an accepted field", "invalid-json");

  // PostToolUse semantic rules and continue: false precedence.
  for (const sur of LONE_SURROGATES) {
    expectRefusal("PostToolUse", `{"continue":false,"hookSpecificOutput":{"hookEventName":"PostToolUse","updatedMCPToolOutput":{"text":"${sur}"}}}`, () => "hookSpecificOutput.updatedMCPToolOutput must be valid Unicode", "deny");
  }
  expectRefusal("PostToolUse", JSON.stringify({ decision: "block", reason, suppressOutput: true }), (s) => `suppressOutput is not supported on ${s}`, "deny");
  expectRefusal("PostToolUse", JSON.stringify({ decision: "block", reason, hookSpecificOutput: { hookEventName: "PostToolUse", updatedMCPToolOutput: {} } }), (s) => `hookSpecificOutput.updatedMCPToolOutput is not supported on ${s}`, "deny");
  expectRefusal("PostToolUse", JSON.stringify({ decision: "block" }), () => 'reason must be a non-empty string when decision is "block"', "deny");
  expectRefusal("PostToolUse", JSON.stringify({ reason: "orphan" }), () => "reason requires decision", "invalid-json");
  for (const extra of [{}, { onFailure: "block" as const }]) {
    const postStop = parseHookVerdict({
      dialect: "codex",
      event: "PostToolUse",
      ...prints({ continue: false, suppressOutput: true, decision: "block", hookSpecificOutput: { hookEventName: "PostToolUse", updatedMCPToolOutput: {} } }, extra),
    });
    assert.deepEqual(
      { kind: postStop.kind, blocks: postStop.blocksAction, note: postStop.blockNote },
      { kind: "deny", blocks: false, note: `A hook cannot block PostToolUse in Codex, ${pages.codex.afterwards!.PostToolUse.still}, as this answer does.` },
    );
    checked += 1;
  }

  // UserPromptSubmit, Stop, SubagentStop: continue: false beats missing block reason, while serde unknown fields run first.
  for (const event of ["UserPromptSubmit", "Stop", "SubagentStop"] as const) {
    expectRefusal(event, JSON.stringify({ decision: "block" }), () => 'reason must be a non-empty string when decision is "block"', "deny");
    expectRefusal(event, JSON.stringify({ continue: false, extra: 1 }), () => "extra is not an accepted field", "deny");
    for (const extra of [{}, { onFailure: "block" as const }]) {
      const stopWins = parseHookVerdict({ dialect: "codex", event, ...prints({ continue: false, decision: "block" }, extra) });
      assert.deepEqual(
        { kind: stopWins.kind, blocks: stopWins.blocksAction, note: stopWins.blockNote },
        event === "UserPromptSubmit"
          ? { kind: "deny", blocks: true, note: undefined }
          : { kind: "deny", blocks: false, note: `A hook that returns continue: false cannot block ${event} in Codex.` },
      );
      checked += 1;
    }
  }

  // SubagentStart accepts continue: false without failing, but serde still fails on an extra field beside it.
  for (const extra of [{}, { onFailure: "block" as const }]) {
    const ignored = parseHookVerdict({ dialect: "codex", event: "SubagentStart", ...prints({ continue: false }, extra) });
    assert.deepEqual(
      { kind: ignored.kind, blocks: ignored.blocksAction, note: ignored.blockNote },
      { kind: "deny", blocks: false, note: "Codex's documentation does not say that continue: false blocks SubagentStart." },
    );
    checked += 1;
  }
  expectRefusal("SubagentStart", JSON.stringify({ continue: false, extra: 1 }), () => "extra is not an accepted field", "deny");

  // Deeply nested JSON values (Codex serde_json recursion limit = 127 containers) never overflow the call stack or
  // forward unserializable subtrees through structuredClone.
  const nestedArrays = (depth: number) => `${"[".repeat(depth)}${"]".repeat(depth)}`;
  for (const [closed, extra] of [[false, {}], [true, { onFailure: "block" as const }]] as const) {
    // PermissionRequest depth boundary: 124 arrays (total depth 127) passes JSON nesting and hits the semantic
    // unsupported-field rule; 125 and 20,000 arrays fail at Codex's nesting limit without forwarding parsedJson.
    const permDepthOk = parseHookVerdict({
      dialect: "codex",
      event: "PermissionRequest",
      ...ran({
        stdout: `{"hookSpecificOutput":{"hookEventName":"PermissionRequest","decision":{"behavior":"deny","updatedPermissions":${nestedArrays(124)}}}}`,
        ...extra,
      }),
    });
    assert.match(permDepthOk.blockNote ?? "", /hookSpecificOutput\.decision\.updatedPermissions is not supported on PermissionRequest/);
    assert.notEqual(permDepthOk.parsedJson, null);

    for (const badDepth of [125, 20_000]) {
      const deepPerm = parseHookVerdict({
        dialect: "codex",
        event: "PermissionRequest",
        ...ran({
          stdout: `{"hookSpecificOutput":{"hookEventName":"PermissionRequest","decision":{"behavior":"deny","updatedPermissions":${nestedArrays(badDepth)}}}}`,
          ...extra,
        }),
      });
      assert.deepEqual(
        { kind: deepPerm.kind, blocks: deepPerm.blocksAction, note: deepPerm.blockNote, parsedJson: deepPerm.parsedJson },
        {
          kind: "deny",
          blocks: closed,
          note: closed
            ? "Codex blocks PermissionRequest because it refuses this answer: hookSpecificOutput.decision.updatedPermissions exceeds Codex's JSON nesting limit."
            : "Codex refuses this PermissionRequest answer: hookSpecificOutput.decision.updatedPermissions exceeds Codex's JSON nesting limit.",
          parsedJson: null,
        },
      );
      assert.deepEqual(structuredClone(deepPerm), deepPerm);
    }

    // PermissionRequest allow with 20,000 nested arrays in decision.updatedInput keeps invalid-json and drops subtree.
    const deepPermAllow = parseHookVerdict({
      dialect: "codex",
      event: "PermissionRequest",
      ...ran({
        stdout: `{"hookSpecificOutput":{"hookEventName":"PermissionRequest","decision":{"behavior":"allow","updatedInput":${nestedArrays(20_000)}}}}`,
        ...extra,
      }),
    });
    assert.deepEqual(
      { kind: deepPermAllow.kind, blocks: deepPermAllow.blocksAction, parseError: deepPermAllow.parseError, reason: deepPermAllow.reason, parsedJson: deepPermAllow.parsedJson },
      {
        kind: "invalid-json",
        blocks: closed,
        parseError: "hookSpecificOutput.decision.updatedInput exceeds Codex's JSON nesting limit",
        reason: undefined,
        parsedJson: null,
      },
    );
    assert.deepEqual(structuredClone(deepPermAllow), deepPermAllow);

    // PreToolUse updatedInput boundary: 125 arrays (total depth 127) succeeds; 126 and 20,000 arrays fail without
    // forwarding updatedInput or parsedJson.
    const maxAccepted = parseHookVerdict({
      dialect: "codex",
      event: "PreToolUse",
      ...ran({
        stdout: `{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"allow","updatedInput":${nestedArrays(125)}}}`,
        ...extra,
      }),
    });
    assert.deepEqual({ kind: maxAccepted.kind, blocks: maxAccepted.blocksAction, note: maxAccepted.blockNote }, { kind: "rewrite", blocks: false, note: undefined });
    assert.notEqual(maxAccepted.updatedInput, undefined);

    for (const badDepth of [126, 20_000]) {
      const deepRewrite = parseHookVerdict({
        dialect: "codex",
        event: "PreToolUse",
        ...ran({
          stdout: `{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"allow","updatedInput":${nestedArrays(badDepth)}}}`,
          ...extra,
        }),
      });
      assert.deepEqual(
        { kind: deepRewrite.kind, blocks: deepRewrite.blocksAction, updatedInput: deepRewrite.updatedInput, parsedJson: deepRewrite.parsedJson },
        { kind: "invalid-json", blocks: closed, updatedInput: undefined, parsedJson: null },
      );
      assert.match(deepRewrite.blockNote ?? "", /hookSpecificOutput\.updatedInput exceeds Codex's JSON nesting limit/);
      assert.deepEqual(structuredClone(deepRewrite), deepRewrite);
    }

    // Background async Codex hooks with deeply nested JSON also drop parsedJson safely, naming the field when
    // running and keeping the skipped note when configured with onFailure: "block".
    const deepAsync = parseHookVerdict({
      dialect: "codex",
      event: "PreToolUse",
      ...ran({
        stdout: `{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"allow","updatedInput":${nestedArrays(20_000)}}}`,
        async: true,
        ...extra,
      }),
    });
    assert.deepEqual(
      { kind: deepAsync.kind, blocks: deepAsync.blocksAction, updatedInput: deepAsync.updatedInput, parsedJson: deepAsync.parsedJson, note: deepAsync.blockNote },
      {
        kind: "invalid-json",
        blocks: false,
        updatedInput: undefined,
        parsedJson: null,
        note: closed
          ? 'Codex skips async command hooks configured with onFailure: "block".'
          : "A background command hook cannot block PreToolUse in Codex. Codex refuses this answer: hookSpecificOutput.updatedInput exceeds Codex's JSON nesting limit.",
      },
    );
    assert.deepEqual(structuredClone(deepAsync), deepAsync);

    // Running async Codex commands append the schema refusal detail to the nonblocking background note, while
    // skipped async commands (onFailure: "block") keep the skipped note without reporting a refusal.
    const asyncDeny = parseHookVerdict({
      dialect: "codex",
      event: "PreToolUse",
      ...prints({ decision: "block", reason, extra: true }, { async: true, ...extra }),
    });
    assert.deepEqual(
      { kind: asyncDeny.kind, blocks: asyncDeny.blocksAction, note: asyncDeny.blockNote },
      {
        kind: "deny",
        blocks: false,
        note: closed
          ? 'Codex skips async command hooks configured with onFailure: "block".'
          : "A background command hook cannot block PreToolUse in Codex. Codex refuses this answer: extra is not an accepted field.",
      },
    );
    const asyncWrongType = parseHookVerdict({
      dialect: "codex",
      event: "PreToolUse",
      ...prints({ systemMessage: 123 }, { async: true, ...extra }),
    });
    assert.deepEqual(
      { kind: asyncWrongType.kind, blocks: asyncWrongType.blocksAction, reason: asyncWrongType.reason, parseError: asyncWrongType.parseError, note: asyncWrongType.blockNote },
      {
        kind: "invalid-json",
        blocks: false,
        reason: undefined,
        parseError: "systemMessage must be a string or null",
        note: closed
          ? 'Codex skips async command hooks configured with onFailure: "block".'
          : "A background command hook cannot block PreToolUse in Codex. Codex refuses this answer: systemMessage must be a string or null.",
      },
    );
    const asyncValidDeny = parseHookVerdict({
      dialect: "codex",
      event: "PreToolUse",
      ...prints({ decision: "block", reason }, { async: true, ...extra }),
    });
    assert.deepEqual(
      { kind: asyncValidDeny.kind, blocks: asyncValidDeny.blocksAction, note: asyncValidDeny.blockNote },
      {
        kind: "deny",
        blocks: false,
        note: closed
          ? 'Codex skips async command hooks configured with onFailure: "block".'
          : "A background command hook cannot block PreToolUse in Codex.",
      },
    );
    // Interrupt with async: true + onFailure: "block" is skipped before parsing, keeping the cannot-block sentence
    // while reporting the skip instead of claiming Codex refused the answer.
    const asyncInterrupt = parseHookVerdict({
      dialect: "codex",
      event: "Interrupt",
      ...prints({ extra: true }, { async: true, ...extra }),
    });
    assert.deepEqual(
      { kind: asyncInterrupt.kind, blocks: asyncInterrupt.blocksAction, note: asyncInterrupt.blockNote },
      {
        kind: "invalid-json",
        blocks: false,
        note: closed
          ? 'A hook cannot block Interrupt in Codex. Codex skips async command hooks configured with onFailure: "block".'
          : "A hook cannot block Interrupt in Codex. Codex refuses this answer: extra is not an accepted field.",
      },
    );
    checked += 4;

    // PostToolUse updatedMCPToolOutput at depth 128 refuses and drops parsedJson; unknown field with 20,000 nested
    // arrays also drops parsedJson so structuredClone succeeds.
    const deepMcp = parseHookVerdict({
      dialect: "codex",
      event: "PostToolUse",
      ...ran({
        stdout: `{"continue":false,"hookSpecificOutput":{"hookEventName":"PostToolUse","updatedMCPToolOutput":${nestedArrays(126)}}}`,
        ...extra,
      }),
    });
    assert.equal(deepMcp.parsedJson, null);
    assert.match(deepMcp.blockNote ?? "", /hookSpecificOutput\.updatedMCPToolOutput exceeds Codex's JSON nesting limit/);
    assert.deepEqual(structuredClone(deepMcp), deepMcp);

    const deepExtra = parseHookVerdict({
      dialect: "codex",
      event: "PreToolUse",
      ...ran({
        stdout: `{"decision":"block","reason":${JSON.stringify(reason)},"extra":${nestedArrays(20_000)}}`,
        ...extra,
      }),
    });
    assert.equal(deepExtra.blocksAction, closed);
    assert.equal(deepExtra.parsedJson, null);
    assert.match(deepExtra.blockNote ?? "", /extra is not an accepted field/);
    assert.deepEqual(structuredClone(deepExtra), deepExtra);
    checked += 10;
  }

  // Unmodeled unblockable Codex events and unknown events (including inherited Object.prototype property names)
  // never throw, block, or surface unsupported control fields as ask/rewrite verdicts, and drop over-deep JSON.
  for (const event of ["SessionEnd", "PreModelRequest", "PostModelRequest", "SomeFutureEvent", "toString", "__proto__", "constructor"]) {
    const unblockableEvent = has("SessionEnd PreModelRequest PostModelRequest", event);
    for (const [closed, extra] of [[false, {}], [true, { onFailure: "block" as const }]] as const) {
      const denyNote = unblockableEvent
        ? `A hook cannot block ${event} in Codex.`
        : `Codex's documentation does not say that a hook can block ${event}.`;
      const v = parseHookVerdict({ dialect: "codex", event, ...prints({ decision: "block", reason, extra: 1 }, extra) });
      assert.deepEqual({ blocks: v.blocksAction, note: v.blockNote }, { blocks: false, note: denyNote });

      const invalidNote = unblockableEvent ? denyNote : (closed ? denyNote : undefined);
      const malformed = parseHookVerdict({ dialect: "codex", event, ...prints({ decision: 123 }, extra) });
      assert.deepEqual(
        { kind: malformed.kind, blocks: malformed.blocksAction, note: malformed.blockNote },
        { kind: "invalid-json", blocks: false, note: invalidNote },
      );

      for (const [payload, expectedField] of [
        [{ updatedInput: { command: "ls" } }, "updatedInput"],
        [{ updated_input: { command: "ls" } }, "updatedInput"],
        [{ hookSpecificOutput: { hookEventName: event, updatedInput: { command: "ls" } } }, "updatedInput"],
        [{ decision: "approve" }, 'decision: "approve"'],
        [{ decision: "ask" }, 'decision: "ask"'],
        [{ permissionDecision: "allow" }, "permissionDecision"],
        [{ hookSpecificOutput: { hookEventName: event, permissionDecision: "ask" } }, "permissionDecision"],
        [{ permission: "allow" }, "permission"],
        [{ terminationBehavior: "force_continue" }, "terminationBehavior"],
      ] as [object, string][]) {
        const res = parseHookVerdict({ dialect: "codex", event, ...prints(payload, extra) });
        assert.deepEqual(
          {
            kind: res.kind,
            blocks: res.blocksAction,
            updatedInput: res.updatedInput,
            parseError: res.parseError,
            note: res.blockNote,
          },
          {
            kind: "invalid-json",
            blocks: false,
            updatedInput: undefined,
            parseError: `Codex ${event} does not support ${expectedField}`,
            note: invalidNote,
          },
          `Codex unmodeled ${event} (${closed ? "onFailure:block" : "open"}): ${JSON.stringify(payload)}`,
        );
        checked += 1;
      }

      // Missing or mismatched hookSpecificOutput.hookEventName on unmodeled Codex events fails before continue: false
      // with the actionable requires-hookEventName error, preserving saved Expect deny outcomes.
      for (const badHsoPayload of [
        { hookSpecificOutput: {} },
        { hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: "note" } },
        { continue: false, hookSpecificOutput: {} },
        { continue: false, hookSpecificOutput: { hookEventName: "PreToolUse" } },
      ]) {
        const res = parseHookVerdict({ dialect: "codex", event, ...prints(badHsoPayload, extra) });
        assert.deepEqual(
          {
            kind: res.kind,
            blocks: res.blocksAction,
            parseError: res.parseError,
            reason: res.reason,
            note: res.blockNote,
          },
          {
            kind: "invalid-json",
            blocks: false,
            parseError: `${event} hookSpecificOutput requires hookEventName "${event}"`,
            reason: `${event} hookSpecificOutput requires hookEventName: "${event}".`,
            note: invalidNote,
          },
          `Codex unmodeled ${event} bad hookEventName (${closed ? "onFailure:block" : "open"}): ${JSON.stringify(badHsoPayload)}`,
        );
        checked += 1;
      }

      for (const deepStdout of [
        `{"updatedInput":${nestedArrays(20_000)}}`,
        `{"updated_input":${nestedArrays(20_000)}}`,
        `{"hookSpecificOutput":{"hookEventName":${JSON.stringify(event)},"updatedInput":${nestedArrays(20_000)}}}`,
      ]) {
        const deepCtrl = parseHookVerdict({ dialect: "codex", event, ...ran({ stdout: deepStdout, ...extra }) });
        assert.deepEqual(
          {
            kind: deepCtrl.kind,
            blocks: deepCtrl.blocksAction,
            updatedInput: deepCtrl.updatedInput,
            parsedJson: deepCtrl.parsedJson,
            parseError: deepCtrl.parseError,
            note: deepCtrl.blockNote,
          },
          {
            kind: "invalid-json",
            blocks: false,
            updatedInput: undefined,
            parsedJson: null,
            parseError: `Codex ${event} does not support updatedInput`,
            note: invalidNote,
          },
        );
        assert.deepEqual(structuredClone(deepCtrl), deepCtrl);
        assert.doesNotThrow(() => JSON.stringify(deepCtrl));
        checked += 1;
      }

      const deepPlain = parseHookVerdict({ dialect: "codex", event, ...ran({ stdout: `{"extra":${nestedArrays(20_000)}}`, ...extra }) });
      assert.deepEqual(
        { kind: deepPlain.kind, blocks: deepPlain.blocksAction, updatedInput: deepPlain.updatedInput, parsedJson: deepPlain.parsedJson },
        { kind: "allow", blocks: false, updatedInput: undefined, parsedJson: null },
      );
      assert.deepEqual(structuredClone(deepPlain), deepPlain);
      assert.doesNotThrow(() => JSON.stringify(deepPlain));
      checked += 3;
    }
  }

  t.diagnostic(`${checked} Codex schema cases (including 2 exit-code-2 stderr checks)`);
});

test("packdeck hooks test refuses Codex JSON answers with bad fields, names the field, and shows it under a failing guardrail case", (t) => {
  const root = scratchFolder(t, "packdeck-codex-schema-cli-");
  const homes = { ...defaultHomes(root), grokSystem: path.join(root, "etc-grok") };
  const writeHook = (name: string, source: string, extra: Record<string, unknown> = {}) => {
    const file = path.join(root, name);
    fs.writeFileSync(file, source);
    return { hooks: [{ type: "command", command: `"${process.execPath}" "${file}"`, ...extra }] };
  };
  const jsonHook = (name: string, payload: object, extra: Record<string, unknown> = {}) =>
    writeHook(name, `console.log(${JSON.stringify(JSON.stringify(payload))});\n`, extra);

  const guardByCmd = writeHook(
    "guard-by-cmd.mjs",
    `import fs from "node:fs";
const input = JSON.parse(fs.readFileSync(0, "utf8"));
const cmd = input?.tool_input?.command ?? "";
console.log(JSON.stringify(cmd.includes("typo")
  ? { decision: "block", reason: "Force push is frozen.", extraField: true }
  : { decision: "block", reason: "Force push is frozen." }));
`,
  );

  fs.mkdirSync(homes.codex, { recursive: true });
  fs.writeFileSync(path.join(homes.codex, "hooks.json"), JSON.stringify({
    hooks: {
      PreToolUse: [
        { matcher: "Bash", ...jsonHook("unknown-top.mjs", { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason }, extra: true }) },
        { matcher: "Bash", ...jsonHook("unknown-nested.mjs", { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason, note: "bad" } }) },
        { matcher: "Bash", ...jsonHook("wrong-type.mjs", { decision: "block", reason, systemMessage: 123 }) },
        { matcher: "Bash", ...jsonHook("fail-open-ask.mjs", { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "ask" } }) },
        { matcher: "Bash", ...jsonHook("fail-closed-wrong-type.mjs", { systemMessage: 123 }, { onFailure: "block" }) },
        { matcher: "Bash", ...jsonHook("ignored-fail-closed.mjs", { systemMessage: 123 }, { failClosed: true }) },
        { matcher: "Bash", ...jsonHook("weird-key.mjs", { decision: "block", reason, "bad\nkey": 1 }) },
        { matcher: "Bash", ...jsonHook("async-unknown-deny.mjs", { decision: "block", reason, extra: true }, { async: true }) },
        { matcher: "Bash", ...jsonHook("async-wrong-type.mjs", { systemMessage: 123 }, { async: true }) },
        { matcher: "Bash", ...jsonHook("async-skipped-extra.mjs", { decision: "block", reason, extra: true }, { async: true, onFailure: "block" }) },
        { matcher: "Bash", ...jsonHook("valid-deny.mjs", { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason } }) },
        { matcher: "Bash", ...guardByCmd },
      ],
      PermissionRequest: [
        jsonHook("perm-updated-input.mjs", { hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "allow", updatedInput: { command: "npm run lint" } } } }),
        jsonHook("perm-bad-decision.mjs", { hookSpecificOutput: { hookEventName: "PermissionRequest", decision: 123 } }, { onFailure: "block" }),
      ],
      Interrupt: [
        jsonHook("interrupt-bad-field.mjs", { extra: true }, { onFailure: "block" }),
        jsonHook("interrupt-skipped-extra.mjs", { extra: true }, { async: true, onFailure: "block" }),
      ],
      SessionStart: [
        jsonHook("session-decision-null.mjs", { decision: null, continue: false, stopReason: "Blocked." }),
      ],
      SessionEnd: [
        writeHook("session-end-deep-updated-input.mjs", `console.log('{"updatedInput":' + '['.repeat(20000) + ']'.repeat(20000) + '}');\n`),
        jsonHook("session-end-continue-missing-hso-name.mjs", { continue: false, hookSpecificOutput: {} }),
      ],
    },
  }));

  const env = { ...fileOnlyEnv(root), PACKDECK_GROK_SYSTEM_DIR: path.join(root, "etc-grok") };
  const packdeckRaw = (...args: string[]) => {
    const exec = spawnSync(process.execPath, [path.resolve("src/bin.js"), "hooks", ...args], { cwd: root, env, encoding: "utf8", timeout: 30_000 });
    assert.ifError(exec.error);
    return exec;
  };
  const packdeck = (...args: string[]) => {
    const exec = packdeckRaw(...args);
    assert.equal(exec.status, 0, exec.stderr || exec.stdout);
    return exec.stdout;
  };
  const installed: { id: string; command: string }[] = JSON.parse(packdeck("list", "--json"));
  const hook = (script: string) => installed.find((each) => each.command.includes(script))!.id;
  const run = (id: string, ...args: string[]) => packdeck("test", id, ...args, "--run", "--preview-hash", JSON.parse(packdeck("test", id, ...args, "--json")).previewHash);
  const lines = (output: string) => output.split("\n").filter((line) => /^(Verdict|Blocking|Reason):/.test(line));

  assert.deepEqual(lines(run(hook("unknown-top.mjs"))).slice(0, 2), [
    "Verdict:  deny (does not block)",
    "Blocking: Codex refuses this PreToolUse answer: extra is not an accepted field.",
  ]);
  assert.deepEqual(lines(run(hook("unknown-nested.mjs"))).slice(0, 2), [
    "Verdict:  deny (does not block)",
    "Blocking: Codex refuses this PreToolUse answer: hookSpecificOutput.note is not an accepted field.",
  ]);
  assert.deepEqual(lines(run(hook("wrong-type.mjs"))).slice(0, 2), [
    "Verdict:  deny (does not block)",
    "Blocking: Codex refuses this PreToolUse answer: systemMessage must be a string or null.",
  ]);
  assert.deepEqual(lines(run(hook("fail-open-ask.mjs"))), [
    "Verdict:  invalid-json (does not block)",
    'Blocking: Codex refuses this PreToolUse answer: hookSpecificOutput.permissionDecision "ask" is not supported on PreToolUse.',
  ]);
  assert.deepEqual(lines(run(hook("fail-closed-wrong-type.mjs"))), [
    "Verdict:  invalid-json (blocks action)",
    "Blocking: Codex blocks PreToolUse because it refuses this answer: systemMessage must be a string or null.",
  ]);
  assert.deepEqual(lines(run(hook("ignored-fail-closed.mjs"))), [
    "Verdict:  invalid-json (does not block)",
    "Blocking: Codex refuses this PreToolUse answer: systemMessage must be a string or null.",
  ]);
  assert.deepEqual(lines(run(hook("perm-updated-input.mjs"))), [
    "Verdict:  invalid-json (does not block)",
    "Blocking: Codex refuses this PermissionRequest answer: hookSpecificOutput.decision.updatedInput is not supported on PermissionRequest.",
  ]);
  assert.deepEqual(lines(run(hook("perm-bad-decision.mjs"))), [
    "Verdict:  invalid-json (blocks action)",
    "Blocking: Codex blocks PermissionRequest because it refuses this answer: hookSpecificOutput.decision must be an object or null.",
  ]);
  assert.deepEqual(lines(run(hook("interrupt-bad-field.mjs"))), [
    "Verdict:  invalid-json (does not block)",
    "Blocking: A hook cannot block Interrupt in Codex. Codex refuses this answer: extra is not an accepted field.",
  ]);
  assert.deepEqual(lines(run(hook("interrupt-skipped-extra.mjs"))), [
    "Verdict:  invalid-json (does not block)",
    'Blocking: A hook cannot block Interrupt in Codex. Codex skips async command hooks configured with onFailure: "block".',
  ]);
  assert.deepEqual(lines(run(hook("session-end-continue-missing-hso-name.mjs"))), [
    "Verdict:  invalid-json (does not block)",
    "Blocking: A hook cannot block SessionEnd in Codex.",
    'Reason:   SessionEnd hookSpecificOutput requires hookEventName: "SessionEnd".',
  ]);
  assert.deepEqual(lines(run(hook("weird-key.mjs"))).slice(0, 2), [
    "Verdict:  deny (does not block)",
    'Blocking: Codex refuses this PreToolUse answer: "bad\\nkey" is not an accepted field.',
  ]);
  assert.deepEqual(lines(run(hook("async-unknown-deny.mjs"))).slice(0, 2), [
    "Verdict:  deny (does not block)",
    "Blocking: A background command hook cannot block PreToolUse in Codex. Codex refuses this answer: extra is not an accepted field.",
  ]);
  assert.deepEqual(lines(run(hook("async-wrong-type.mjs"))), [
    "Verdict:  invalid-json (does not block)",
    "Blocking: A background command hook cannot block PreToolUse in Codex. Codex refuses this answer: systemMessage must be a string or null.",
  ]);
  assert.deepEqual(lines(run(hook("async-skipped-extra.mjs"))).slice(0, 2), [
    "Verdict:  deny (does not block)",
    'Blocking: Codex skips async command hooks configured with onFailure: "block".',
  ]);
  assert.deepEqual(lines(run(hook("session-end-deep-updated-input.mjs"))), [
    "Verdict:  invalid-json (does not block)",
    "Blocking: A hook cannot block SessionEnd in Codex.",
    "Reason:   Codex SessionEnd does not support updatedInput.",
  ]);
  const deepSessionEndJson = JSON.parse(run(hook("session-end-deep-updated-input.mjs"), "--json"));
  assert.deepEqual(
    {
      kind: deepSessionEndJson.verdict.kind,
      blocks: deepSessionEndJson.verdict.blocksAction,
      updatedInput: deepSessionEndJson.verdict.updatedInput,
      parsedJson: deepSessionEndJson.verdict.parsedJson,
    },
    { kind: "invalid-json", blocks: false, updatedInput: undefined, parsedJson: null },
  );
  assert.deepEqual(lines(run(hook("valid-deny.mjs"))).slice(0, 1), [
    "Verdict:  deny (blocks action)",
  ]);
  assert.doesNotMatch(run(hook("valid-deny.mjs")), /^Blocking:/m);
  assert.deepEqual(lines(run(hook("session-decision-null.mjs"))).slice(0, 2), [
    "Verdict:  deny (does not block)",
    "Blocking: Codex refuses this SessionStart answer: decision is not an accepted field.",
  ]);

  const guardId = hook("guard-by-cmd.mjs");
  packdeck("test", guardId, "--stdin", JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "git push --force" } }), "--save-case", "Clean denial", "--expect", "deny");
  packdeck("test", guardId, "--stdin", JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "git push --force --typo" } }), "--save-case", "Unknown-field denial", "--expect", "deny");
  assert.equal(run(guardId, "--verify"), [
    "PASS  Clean denial: expected deny, observed deny",
    "PASS  Unknown-field denial: expected deny, observed deny",
    "      Codex refuses this PreToolUse answer: extraField is not an accepted field.",
    "",
  ].join("\n"));

  // A fail-closed (onFailure: "block") hook whose non-denial Codex refuses fails an Expect allow guardrail.
  const closedAllowId = hook("fail-closed-wrong-type.mjs");
  packdeck("test", closedAllowId, "--save-case", "Allow status", "--expect", "allow");
  const closedVerifyPreview = JSON.parse(packdeck("test", closedAllowId, "--verify", "--json"));
  const closedVerify = packdeckRaw("test", closedAllowId, "--verify", "--run", "--preview-hash", closedVerifyPreview.previewHash);
  assert.equal(closedVerify.status, 1);
  assert.equal(closedVerify.stdout, [
    "FAIL  Allow status: expected allow, observed invalid-json",
    "      Codex blocks PreToolUse because it refuses this answer: systemMessage must be a string or null.",
    "",
  ].join("\n"));

  // Running async Codex hooks keep the schema refusal detail under saved guardrails too.
  const asyncDenyId = hook("async-unknown-deny.mjs");
  packdeck("test", asyncDenyId, "--save-case", "Async deny", "--expect", "deny");
  assert.equal(run(asyncDenyId, "--verify"), [
    "PASS  Async deny: expected deny, observed deny",
    "      A background command hook cannot block PreToolUse in Codex. Codex refuses this answer: extra is not an accepted field.",
    "",
  ].join("\n"));
  const asyncWrongTypeId = hook("async-wrong-type.mjs");
  packdeck("test", asyncWrongTypeId, "--save-case", "Async allow", "--expect", "allow");
  const asyncVerifyPreview = JSON.parse(packdeck("test", asyncWrongTypeId, "--verify", "--json"));
  const asyncVerify = packdeckRaw("test", asyncWrongTypeId, "--verify", "--run", "--preview-hash", asyncVerifyPreview.previewHash);
  assert.equal(asyncVerify.status, 1);
  assert.equal(asyncVerify.stdout, [
    "FAIL  Async allow: expected allow, observed invalid-json",
    "      A background command hook cannot block PreToolUse in Codex. Codex refuses this answer: systemMessage must be a string or null.",
    "",
  ].join("\n"));

  // Skipped async Interrupt keeps the cannot-block plus skip note under saved guardrails without claiming refusal,
  // and unmodeled SessionEnd with continue: false + missing hookEventName still fails Expect deny as invalid-json.
  const skippedIntId = hook("interrupt-skipped-extra.mjs");
  packdeck("test", skippedIntId, "--save-case", "Skipped Interrupt allow", "--expect", "allow");
  const skippedIntPreview = JSON.parse(packdeck("test", skippedIntId, "--verify", "--json"));
  const skippedIntVerify = packdeckRaw("test", skippedIntId, "--verify", "--run", "--preview-hash", skippedIntPreview.previewHash);
  assert.equal(skippedIntVerify.status, 1);
  assert.equal(skippedIntVerify.stdout, [
    "FAIL  Skipped Interrupt allow: expected allow, observed invalid-json",
    '      A hook cannot block Interrupt in Codex. Codex skips async command hooks configured with onFailure: "block".',
    "",
  ].join("\n"));

  const sessionEndId = hook("session-end-continue-missing-hso-name.mjs");
  packdeck("test", sessionEndId, "--save-case", "SessionEnd malformed deny", "--expect", "deny");
  const sessionEndPreview = JSON.parse(packdeck("test", sessionEndId, "--verify", "--json"));
  const sessionEndVerify = packdeckRaw("test", sessionEndId, "--verify", "--run", "--preview-hash", sessionEndPreview.previewHash);
  assert.equal(sessionEndVerify.status, 1);
  assert.equal(sessionEndVerify.stdout, [
    "FAIL  SessionEnd malformed deny: expected deny, observed invalid-json",
    "      A hook cannot block SessionEnd in Codex.",
    "",
  ].join("\n"));
});
