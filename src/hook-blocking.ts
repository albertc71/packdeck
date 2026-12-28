import { normalizeHookEvent } from "./dedupe.ts";
import { agentName } from "./harness-registry.ts";
import type { HookDialect, HookOutcome, HookVerdict } from "./hook-runner.ts";

// The answers an agent's documentation tells apart when it says what blocks, in the words shown to the person.
type BlockingAnswer =
  | "exit code 2"
  | "permissionDecision: deny"
  | "permission: deny"
  | "decision: block"
  | "decision: deny"
  | "decision: continue"
  | "terminationBehavior: terminate"
  | "continue: false"
  | "a failed hook" // could not start, another exit code, a signal or Packdeck's output limit
  | "a failed HTTP hook" // no response, or a status outside 2xx
  | "unusable output" // exit 0 with output the agent cannot use
  | "a hook timeout"
  // No agent documents that these block.
  | "exit code 2 without a reason on stderr"
  | "exit code 2 with a missing-file error"
  | "exit code 2 with JSON on stdout"
  | "permissionDecision: deny without a reason"
  | "permissionDecision: deny without a matching hookEventName"
  | "permissionDecision: deny outside hookSpecificOutput"
  | "decision: block without a reason"
  | "a denial sent with continue: false, stopReason, suppressOutput or updatedInput"
  | "this decision";

// Packdeck reads these as an attempt to block only from a hook set to fail closed.
const FAILED: BlockingAnswer[] = ["a failed hook", "a failed HTTP hook", "unusable output", "a hook timeout"];

// On these events continue: false ends the turn even when the same hook also asks to keep the agent working.
const ENDS_TURN = "continue: false ends the turn";

type Documented = BlockingAnswer | typeof ENDS_TURN;
type Rule = readonly [events: string, ...answers: Documented[]];

// The events each agent documents, with the answers it documents as blocking the event or, for a stop event, as keeping
// the agent working. An event listed with no answer cannot be blocked. An event left out is not in the documentation.
const DOCUMENTED: Record<HookDialect, readonly Rule[]> = {
  // https://code.claude.com/docs/en/hooks, "Exit code 2 behavior per event", "Decision control" and "Block the action
  // when a hook fails". PermissionRequest is denied by decision.behavior, never by exit code 2 or a plain decision. A
  // task whose TaskCompleted hook blocks stays open even with continue: false, which only lets a teammate go idle.
  claude: [
    ["PreToolUse PreModelSwitch", "exit code 2", "permissionDecision: deny", "decision: block", ...FAILED],
    ["PreSkillShellCommand", "exit code 2", "permissionDecision: deny", "decision: block", "continue: false", ...FAILED],
    ["UserPromptSubmit UserPromptExpansion PostToolBatch", "exit code 2", "decision: block", "continue: false", ...FAILED],
    ["PreCompact TaskCreated ConfigChange Elicitation ElicitationResult", "exit code 2", "decision: block", ...FAILED],
    ["Stop SubagentStop TeammateIdle", "exit code 2", "decision: block", ENDS_TURN],
    ["TaskCompleted", "exit code 2", "decision: block"],
    ["WorktreeCreate WorktreeRemove", "exit code 2", ...FAILED],
    ["PermissionRequest", ...FAILED],
    ["PostToolUse PostToolUseFailure PermissionDenied StopFailure Interrupt Notification SubagentStart SessionStart Setup SessionEnd"],
    ["CwdChanged DirectoryAdded FileChanged PostCompact PostModelSwitch InstructionsLoaded MessageDisplay"],
  ],
  // https://docs.x.ai/build/features/hooks and the user guide's hooks page in https://github.com/xai-org/grok-build.
  grok: [
    ["PreToolUse", "exit code 2", "permissionDecision: deny", "decision: deny", "decision: block", ...FAILED],
    ["UserPromptSubmit", "exit code 2", "decision: block", ...FAILED],
    ["Stop SubagentStop SubagentEnd", "exit code 2", "decision: block", ENDS_TURN],
    ["PostToolUse PostToolUseFailure PermissionDenied StopFailure StopCancelled Notification SubagentStart SessionStart SessionEnd PreCompact PostCompact"],
  ],
  // https://antigravity.google/docs/hooks. Every exit code but 0 is a failure, so none is a decision.
  antigravity: [
    ["PreToolUse", "decision: deny", ...FAILED],
    ["PreInvocation PostInvocation", "terminationBehavior: terminate"],
    ["Stop", "decision: continue"],
    ["PostToolUse SessionStart"],
  ],
  // https://learn.chatgpt.com/docs/hooks. The page gives PermissionRequest only decision.behavior, but Codex's published
  // source, codex-rs/hooks/src/events/permission_request.rs in https://github.com/openai/codex, also denies the request
  // on exit code 2 with a reason on stderr. SessionStart's continue: false ends the turn before its model request. The
  // page has no setting that makes a failed hook block.
  codex: [
    ["PreToolUse", "exit code 2", "permissionDecision: deny", "decision: block"],
    ["UserPromptSubmit", "exit code 2", "decision: block", "continue: false"],
    ["Stop SubagentStop", "exit code 2", "decision: block", ENDS_TURN],
    ["PermissionRequest", "exit code 2"],
    ["PreCompact SessionStart", "continue: false"],
    ["PreModelRequest PostModelRequest PostToolUse PostCompact SessionEnd SubagentStart Interrupt"],
  ],
  // https://cursor.com/docs/hooks, which opens Grok Build's page for its desktop app.
  cursor: [
    ["preToolUse beforeShellExecution beforeMCPExecution beforeReadFile beforeTabFileRead subagentStart", "exit code 2", "permission: deny", ...FAILED],
    ["beforeSubmitPrompt", "exit code 2", "continue: false", ...FAILED],
    ["postToolUse postToolUseFailure subagentStop afterShellExecution afterMCPExecution afterFileEdit afterTabFileEdit"],
    ["afterAgentResponse afterAgentThought stop sessionStart sessionEnd preCompact workspaceOpen"],
  ],
  // https://docs.github.com/en/copilot/reference/hooks-reference. A preToolUse command that fails denies the call, while
  // a timeout, a failed HTTP request and output that is not JSON all let it through. Stop is agentStop's VS Code name.
  copilot: [
    ["preToolUse", "exit code 2", "permissionDecision: deny", "a failed hook"],
    ["permissionRequest", "exit code 2"],
    ["agentStop Stop subagentStop", "decision: block"],
    ["postToolUse postToolUseFailure userPromptSubmitted userPromptTransformed sessionStart sessionEnd errorOccurred notification preCompact subagentStart"],
  ],
};

const BLOCKING = Object.fromEntries(Object.entries(DOCUMENTED).map(([dialect, rules]) => [
  dialect,
  new Map(rules.flatMap(([events, ...answers]) => events.split(" ").map((event) => [normalizeHookEvent(event), answers] as const))),
])) as Record<HookDialect, Map<string, Documented[]>>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function jsonObject(text: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(text);
    return isRecord(value) ? value : null;
  } catch {
    return null;
  }
}

// Every answer in the JSON a hook printed, matched exactly as the agents spell them.
function jsonAnswers({ dialect, event }: HookOutcome, json: Record<string, unknown>): BlockingAnswer[] {
  const answers: BlockingAnswer[] = [];
  const nested = isRecord(json.hookSpecificOutput) ? json.hookSpecificOutput : {};
  const permission = dialect === "copilot" ? json : nested;
  // Codex refuses a denial without a reason. Copilot documents the reason as required.
  const explained = (reason: unknown) => (dialect !== "codex" && dialect !== "copilot") || (typeof reason === "string" && reason.trim() !== "");
  // Claude Code lets a PreSkillShellCommand hook keep PreToolUse here, so that one script can serve both events.
  const named = (dialect !== "claude" && dialect !== "codex") || nested.hookEventName === event
    || (event === "PreSkillShellCommand" && nested.hookEventName === "PreToolUse");
  if (permission.permissionDecision === "deny") {
    answers.push(!explained(permission.permissionDecisionReason) ? "permissionDecision: deny without a reason"
      : named ? "permissionDecision: deny" : "permissionDecision: deny without a matching hookEventName");
  } else if (json.permissionDecision === "deny") answers.push("permissionDecision: deny outside hookSpecificOutput");
  if (json.permission === "deny") answers.push("permission: deny");
  // The nested permissionDecision wins over a top-level decision wherever an agent accepts both.
  if (nested.permissionDecision === undefined) {
    if (json.decision === "block") answers.push(explained(json.reason) ? "decision: block" : "decision: block without a reason");
    if (json.decision === "deny") answers.push("decision: deny");
    if (json.decision === "continue") answers.push("decision: continue");
  }
  if (json.terminationBehavior === "terminate") answers.push("terminationBehavior: terminate");
  // Codex rejects the whole answer to PreToolUse when it carries one of these, and the tool call goes ahead.
  if (dialect === "codex" && event === "PreToolUse" && answers.length
    && (json.continue === false || json.stopReason != null || json.suppressOutput === true || nested.updatedInput != null)) {
    return ["a denial sent with continue: false, stopReason, suppressOutput or updatedInput"];
  }
  if (json.continue === false) answers.push("continue: false");
  return answers.length ? answers : ["this decision"];
}

function exitAnswers(outcome: HookOutcome): BlockingAnswer[] {
  const { dialect, event, stdout, stderr } = outcome;
  // Codex reads only stderr here.
  if (dialect === "codex") return [stderr.trim() ? "exit code 2" : "exit code 2 without a reason on stderr"];
  const stopping = BLOCKING[dialect].get(normalizeHookEvent(event))?.includes(ENDS_TURN);
  const json = jsonObject(stdout);
  if (dialect === "claude") {
    // Claude Code takes this for a missing script and goes on. It does so for a plugin's UserPromptSubmit hook too, but a
    // test's outcome does not say whether a plugin set the hook.
    if ((stopping || event === "TaskCompleted") && !stdout.trim() && /no such file|can't open/i.test(stderr)) return ["exit code 2 with a missing-file error"];
    return json?.continue === false ? ["exit code 2", "continue: false"] : ["exit code 2"];
  }
  // For a Grok Build stop event, usable JSON decides and the exit code no longer counts.
  if (dialect === "grok" && stopping && json) {
    const answers = jsonAnswers(outcome, json);
    return answers[0] === "this decision" ? ["exit code 2 with JSON on stdout"] : answers;
  }
  return ["exit code 2"];
}

function blockingAnswers(outcome: HookOutcome, { kind, parsedJson }: HookVerdict): BlockingAnswer[] {
  if (kind === "deny") return outcome.exitCode === 2 ? exitAnswers(outcome) : jsonAnswers(outcome, parsedJson ?? {});
  if (outcome.timedOut) return ["a hook timeout"];
  if (outcome.exitCode === 0 && !outcome.outputLimitExceeded) return ["unusable output"];
  return [outcome.httpStatus === undefined ? "a failed hook" : "a failed HTTP hook"];
}

// Whether the agent documents that this hook's answer blocks the event, and the sentence to show when it does not. A
// hook that did not try to block has a sentence only on an event nothing can block.
export function documentedBlocking(outcome: HookOutcome, verdict: HookVerdict): { blocks: boolean; note?: string } {
  const { dialect, event } = outcome;
  const rule = BLOCKING[dialect].get(normalizeHookEvent(event));
  const agent = agentName(dialect);
  if (rule?.length === 0) return { blocks: false, note: `A hook cannot block ${event} in ${agent}.` };
  if (!verdict.blocksAction) return { blocks: false };
  if (!rule) return { blocks: false, note: `${agent}'s documentation does not say that a hook can block ${event}.` };
  const answers = blockingAnswers(outcome, verdict);
  if (rule.includes(ENDS_TURN) && answers.includes("continue: false")) {
    return { blocks: false, note: `A hook that returns continue: false cannot block ${event} in ${agent}.` };
  }
  if (answers.some((answer) => rule.includes(answer))) return { blocks: true };
  return { blocks: false, note: `${agent}'s documentation does not say that ${answers[0]} blocks ${event}.` };
}
