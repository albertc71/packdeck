import { normalizeHookEvent } from "./dedupe.ts";
import { agentName } from "./harness-registry.ts";
import type { HookDialect, HookOutcome, HookVerdict } from "./hook-runner.ts";

// The answers an agent's documentation tells apart when it says what blocks, in the words shown to the person.
type BlockingAnswer =
  | "exit code 2"
  | "permissionDecision: deny"
  | "permissionDecision: block"
  | "permission: deny"
  | "decision.behavior: deny"
  | "behavior: deny"
  | "decision: block"
  | "decision: deny"
  | "decision: continue"
  | "terminationBehavior: terminate"
  | "continue: false"
  | "additionalContext"
  | "a failed hook" // could not start, another exit code, a signal or Packdeck's output limit
  | "a failed HTTP hook" // no response, or a status outside 2xx
  | "unusable output" // exit 0 with output the agent cannot use
  | "a hook timeout"
  // No agent documents that these block.
  | "exit code 2 without a reason on stderr"
  | "exit code 2 with a missing-file error"
  | "exit code 2 with JSON on stdout"
  | "plain text on stdout"
  | "permissionDecision: deny without a reason"
  | "permissionDecision: deny without a matching hookEventName"
  | "permissionDecision: deny outside hookSpecificOutput"
  | "decision.behavior: deny without a matching hookEventName"
  | "decision: block without a reason"
  | "a denial sent with an unsupported decision"
  | "a denial sent with continue: false, stopReason, suppressOutput or updatedInput"
  | "a denial sent with continue: false, stopReason, suppressOutput, updatedInput, updatedPermissions or interrupt"
  | "a denial sent with suppressOutput or updatedMCPToolOutput"
  | "this decision";

// Packdeck reads these as an attempt to block only from a hook set to fail closed.
const FAILED: BlockingAnswer[] = ["a failed hook", "a failed HTTP hook", "unusable output", "a hook timeout"];
// Codex has no HTTP hooks.
const CODEX_FAILED = FAILED.filter((answer) => answer !== "a failed HTTP hook");

// On these events continue: false ends the turn even when the same hook also asks to keep the agent working.
const ENDS_TURN = "continue: false ends the turn";

// These events come after their action, so the answers listed with them do not block it but do what is said here.
const AFTER_TOOL = "because the tool already ran. It can still withhold the tool's result from the model";
const AFTER_COMPACTING = "because the chat is already compacted. It can still make Codex stop there";

type Documented = BlockingAnswer | typeof ENDS_TURN | typeof AFTER_TOOL | typeof AFTER_COMPACTING;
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
    ["PermissionRequest", "decision.behavior: deny", ...FAILED],
    ["PostToolUse PostToolUseFailure PermissionDenied StopFailure Interrupt Notification SubagentStart SessionStart Setup SessionEnd"],
    ["CwdChanged DirectoryAdded FileChanged PostCompact PostModelSwitch InstructionsLoaded MessageDisplay"],
  ],
  // https://docs.x.ai/build/features/hooks and the user guide's hooks page in https://github.com/xai-org/grok-build.
  grok: [
    ["PreToolUse", "exit code 2", "permissionDecision: deny", "permissionDecision: block", "decision: deny", "decision: block", ...FAILED],
    ["UserPromptSubmit", "exit code 2", "decision: block", ...FAILED],
    ["Stop SubagentStop SubagentEnd", "exit code 2", "decision: block", "additionalContext", ENDS_TURN],
    ["PostToolUse PostToolUseFailure PermissionDenied StopFailure StopCancelled Notification SubagentStart SessionStart SessionEnd PreCompact PostCompact"],
  ],
  // https://antigravity.google/docs/hooks. Every exit code but 0 is a failure, so none is a decision.
  antigravity: [
    ["PreToolUse", "decision: deny", ...FAILED],
    ["PreInvocation PostInvocation", "terminationBehavior: terminate"],
    ["Stop", "decision: continue"],
    ["PostToolUse SessionStart"],
  ],
  // https://learn.chatgpt.com/docs/hooks. SessionStart's continue: false ends the turn before its model request. Codex's
  // published source, codex-rs in https://github.com/openai/codex, settles what the page leaves out: exit code 2 with a
  // reason on stderr denies a permission request (hooks/src/events/permission_request.rs), and a failed hook blocks when
  // it is set to onFailure: block (core/config.schema.json, hooks/src/events/common.rs).
  codex: [
    ["PreToolUse", "exit code 2", "permissionDecision: deny", "decision: block", ...CODEX_FAILED],
    ["UserPromptSubmit", "exit code 2", "decision: block", "continue: false", ...CODEX_FAILED],
    ["Stop SubagentStop", "exit code 2", "decision: block", ENDS_TURN, ...CODEX_FAILED],
    ["PermissionRequest", "exit code 2", "decision.behavior: deny", ...CODEX_FAILED],
    ["PreCompact SessionStart", "continue: false", ...CODEX_FAILED],
    ["SubagentStart", ...CODEX_FAILED],
    ["PostToolUse", AFTER_TOOL, "exit code 2", "decision: block", "continue: false", ...CODEX_FAILED],
    ["PostCompact", AFTER_COMPACTING, "continue: false", ...CODEX_FAILED],
    ["PreModelRequest PostModelRequest SessionEnd Interrupt"],
  ],
  // https://cursor.com/docs/hooks, which opens Grok Build's page for its desktop app.
  cursor: [
    ["preToolUse beforeShellExecution beforeMCPExecution beforeReadFile beforeTabFileRead subagentStart", "exit code 2", "permission: deny", ...FAILED],
    ["beforeSubmitPrompt", "exit code 2", "continue: false", ...FAILED],
    ["postToolUse postToolUseFailure subagentStop afterShellExecution afterMCPExecution afterFileEdit afterTabFileEdit"],
    ["afterAgentResponse afterAgentThought stop sessionStart sessionEnd preCompact workspaceOpen"],
  ],
  // https://docs.github.com/en/copilot/reference/hooks-reference. A preToolUse command that fails denies the call, while
  // a timeout, a failed HTTP request and output that is not JSON all let it through. Stop is agentStop's VS Code name,
  // and UserPromptSubmit is userPromptSubmitted's.
  copilot: [
    ["preToolUse", "exit code 2", "permissionDecision: deny", "a failed hook"],
    ["permissionRequest", "exit code 2", "behavior: deny"],
    ["agentStop Stop subagentStop", "decision: block"],
    ["postToolUse postToolUseFailure userPromptSubmitted UserPromptSubmit userPromptTransformed sessionStart sessionEnd errorOccurred notification preCompact subagentStart"],
  ],
};

const BLOCKING = Object.fromEntries(Object.entries(DOCUMENTED).map(([dialect, rules]) => [
  dialect,
  new Map(rules.flatMap(([events, ...rule]) => events.split(" ").map((event) => [normalizeHookEvent(event), { event, rule }] as const))),
])) as Record<HookDialect, Map<string, { event: string; rule: Documented[] }>>;

// The agent's own spelling of an event that a person may have typed another way, such as task_completed.
export function documentedEvent(dialect: HookDialect, event: string): string {
  return BLOCKING[dialect].get(normalizeHookEvent(event))?.event ?? event;
}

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

// Codex refuses a whole answer over one decision field or value that the event does not take, even when the rest of the
// answer would block.
function codexRefuses(event: string, rule: Documented[], json: Record<string, unknown>, nested: Record<string, unknown>): boolean {
  const decisions: unknown[] = [null, undefined, ...(rule.includes("decision: block") ? ["block"] : []), ...(event === "PreToolUse" ? ["approve"] : [])];
  return !decisions.includes(json.decision) || (event !== "PreToolUse" && nested.permissionDecision != null)
    || (event !== "PermissionRequest" && nested.decision != null)
    || json.permissionDecision != null || json.permission != null || json.terminationBehavior != null;
}

// Every answer in the JSON a hook printed, matched exactly as the agents spell them.
function jsonAnswers({ dialect, event }: HookOutcome, rule: Documented[], json: Record<string, unknown>): BlockingAnswer[] {
  const answers: BlockingAnswer[] = [];
  const nested = isRecord(json.hookSpecificOutput) ? json.hookSpecificOutput : {};
  const nestedDecision = isRecord(nested.decision) ? nested.decision : null;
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
  if (nested.permissionDecision === "block") answers.push("permissionDecision: block");
  if (nestedDecision?.behavior === "deny") {
    answers.push(named ? "decision.behavior: deny" : "decision.behavior: deny without a matching hookEventName");
  }
  if (dialect === "copilot" && json.behavior === "deny") answers.push("behavior: deny");
  if (json.permission === "deny") answers.push("permission: deny");
  // The nested permissionDecision wins over a top-level decision wherever an agent accepts both.
  if (nested.permissionDecision === undefined || !rule.includes("permissionDecision: deny")) {
    if (json.decision === "block") answers.push(explained(json.reason) ? "decision: block" : "decision: block without a reason");
    if (json.decision === "deny") answers.push("decision: deny");
    if (json.decision === "continue") answers.push("decision: continue");
  }
  if (json.terminationBehavior === "terminate") answers.push("terminationBehavior: terminate");
  if (dialect === "codex" && answers.length) {
    // Codex fails a hook that sends one of these, and goes on as if it had not answered.
    if (event === "PreToolUse" && (json.continue === false || json.stopReason != null || json.suppressOutput === true || nested.updatedInput != null)) {
      return ["a denial sent with continue: false, stopReason, suppressOutput or updatedInput"];
    }
    if (event === "PermissionRequest" && (json.continue === false || json.stopReason != null || json.suppressOutput === true
      || nestedDecision?.updatedInput != null || nestedDecision?.updatedPermissions != null || nestedDecision?.interrupt === true)) {
      return ["a denial sent with continue: false, stopReason, suppressOutput, updatedInput, updatedPermissions or interrupt"];
    }
    if (event === "PostToolUse" && json.continue !== false && (json.suppressOutput === true || nested.updatedMCPToolOutput != null)) {
      return ["a denial sent with suppressOutput or updatedMCPToolOutput"];
    }
  }
  if (json.continue === false) answers.push("continue: false");
  // Grok Build takes this from a stop hook as feedback to act on, unless the same answer has a decision it cannot read.
  if (dialect === "grok" && typeof nested.additionalContext === "string" && nested.additionalContext.trim()
    && [undefined, null, "approve", "block"].includes(json.decision as string)) answers.push("additionalContext");
  // A lone answer that the event does not take is named itself.
  const sibling = answers.length > 1 || answers[0] === "continue: false" || rule.includes(answers[0]);
  if (dialect === "codex" && sibling && codexRefuses(event, rule, json, nested)) return ["a denial sent with an unsupported decision"];
  return answers.length ? answers : ["this decision"];
}

function exitAnswers(outcome: HookOutcome, rule: Documented[]): BlockingAnswer[] {
  const { dialect, event, stdout, stderr } = outcome;
  // Codex reads only stderr here.
  if (dialect === "codex") return [stderr.trim() ? "exit code 2" : "exit code 2 without a reason on stderr"];
  const stopping = rule.includes(ENDS_TURN);
  const json = jsonObject(stdout);
  if (dialect === "claude") {
    // Claude Code takes this for a missing script and goes on. It does so for a plugin's UserPromptSubmit hook too, but a
    // test's outcome does not say whether a plugin set the hook.
    if ((stopping || event === "TaskCompleted") && !stdout.trim() && /no such file|can't open/i.test(stderr)) return ["exit code 2 with a missing-file error"];
    return json?.continue === false ? ["exit code 2", "continue: false"] : ["exit code 2"];
  }
  // For a Grok Build stop event, usable JSON decides and the exit code no longer counts.
  if (dialect === "grok" && stopping && json) {
    const answers = jsonAnswers(outcome, rule, json);
    return answers[0] === "this decision" ? ["exit code 2 with JSON on stdout"] : answers;
  }
  return ["exit code 2"];
}

// Whether the agent takes this denial for a failed hook that blocks: always for an answer without a valid permission on a
// Grok Build desktop permission event, and otherwise only from a hook set to fail closed.
function failsOnDenial({ dialect, event, exitCode, failClosed }: HookOutcome, rule: Documented[], answers: BlockingAnswer[], json: Record<string, unknown>): boolean {
  if (dialect === "cursor") return exitCode === 0 && rule.includes("permission: deny") && !["allow", "deny", "ask"].includes(json.permission as string);
  if (!failClosed) return false;
  // Codex refuses every denial that an event does not take, but a subagent's start accepts continue: false and ignores it.
  if (dialect === "codex") return event !== "SubagentStart" || answers[0] !== "continue: false";
  return dialect === "claude" && (
    answers.includes("permissionDecision: deny without a matching hookEventName")
    || answers.includes("decision.behavior: deny without a matching hookEventName")
  );
}

function blockingAnswers(outcome: HookOutcome, rule: Documented[], { kind, parsedJson }: HookVerdict): BlockingAnswer[] {
  const { dialect, exitCode, httpStatus } = outcome;
  if (kind === "deny") {
    const json = parsedJson ?? {};
    const answers = exitCode === 2 ? exitAnswers(outcome, rule) : jsonAnswers(outcome, rule, json);
    return failsOnDenial(outcome, rule, answers, json) ? [...answers, "unusable output"] : answers;
  }
  if (outcome.timedOut) return ["a hook timeout"];
  if (exitCode === 0 && !outcome.outputLimitExceeded) {
    // Claude Code and Codex do not take a command's plain text for a failure, except that a Codex stop event wants JSON.
    const text = outcome.stdout.trim();
    const plain = dialect === "codex" ? !rule.includes(ENDS_TURN) && !/^[{[]/.test(text)
      : dialect === "claude" && httpStatus === undefined && !/^\{[^]*\}$/.test(text);
    return [plain ? "plain text on stdout" : "unusable output"];
  }
  return [httpStatus === undefined ? "a failed hook" : "a failed HTTP hook"];
}

// Claude Code treats async and asyncRewake on command hooks as background runs that cannot block (and ignores both on
// Interrupt, which cannot be blocked anyway); asyncRewake still wakes Claude on exit code 2. Codex treats async on
// command hooks as background runs that drop Stop and Feedback (and runs SessionEnd synchronously, which cannot be
// blocked anyway).
function isBackgroundCommand(outcome: HookOutcome): boolean {
  if (outcome.httpStatus !== undefined || outcome.prompt) return false;
  if (outcome.dialect === "claude") return Boolean(outcome.async || outcome.asyncRewake);
  if (outcome.dialect === "codex") return Boolean(outcome.async);
  return false;
}

// Whether the agent documents that this hook's answer blocks the event, and the sentence to show when the badge alone
// would mislead. A hook that did not try to block has a sentence only on an event nothing can block or for a background
// command hook in Claude Code or Codex.
export function documentedBlocking(outcome: HookOutcome, verdict: HookVerdict): { blocks: boolean; note?: string } {
  const { dialect, event } = outcome;
  const agent = agentName(dialect);
  const cannot = `A hook cannot block ${event} in ${agent}`;
  const rule = BLOCKING[dialect].get(normalizeHookEvent(event))?.rule;
  if (rule?.length === 0) return { blocks: false, note: `${cannot}.` };
  if (isBackgroundCommand(outcome)) {
    const note = `A background command hook cannot block ${event} in ${agent}`;
    return {
      blocks: false,
      note: dialect === "claude" && outcome.asyncRewake && outcome.exitCode === 2
        ? `${note}; exit code 2 still wakes Claude.`
        : `${note}.`,
    };
  }
  const answers = verdict.blocksAction ? blockingAnswers({ ...outcome, event: documentedEvent(dialect, event) }, rule ?? [], verdict) : [];
  const accepted = answers.filter((answer) => rule?.includes(answer));
  const unusable = verdict.kind === "deny" && accepted.length > 0 && accepted.every((answer) => answer === "unusable output");
  const afterwards = rule?.find((answer) => answer === AFTER_TOOL || answer === AFTER_COMPACTING);
  if (afterwards) {
    const does = !answers.length ? "" : unusable ? `, as ${agent} does here because it cannot use this answer`
      : accepted.length ? ", as this answer does" : `, but ${agent}'s documentation does not say that ${answers[0]} does`;
    return { blocks: false, note: `${cannot}, ${afterwards}${does}.` };
  }
  if (!answers.length) return { blocks: false };
  if (!rule) return { blocks: false, note: `${agent}'s documentation does not say that a hook can block ${event}.` };
  if (rule.includes(ENDS_TURN) && answers.includes("continue: false")) {
    return { blocks: false, note: `A hook that returns continue: false cannot block ${event} in ${agent}.` };
  }
  if (!accepted.length) return { blocks: false, note: `${agent}'s documentation does not say that ${answers[0]} blocks ${event}.` };
  return unusable ? { blocks: true, note: `${agent} blocks ${event} because it cannot use this answer.` } : { blocks: true };
}
