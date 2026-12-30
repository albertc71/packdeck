import { agentName } from "./harness-registry.ts";
import type { HookOutcome, HookVerdict } from "./hook-runner.ts";
import type { HookFailureAction, HookKind, HookRecord } from "./types.ts";

export const HOOK_DIALECTS = ["claude", "grok", "antigravity", "codex", "cursor", "copilot"] as const;
export type HookDialect = (typeof HOOK_DIALECTS)[number];

export interface HookFailureConfig {
  failClosed?: boolean;
  onFailure?: HookFailureAction;
  enforced?: boolean;
  prompt?: true;
  async?: boolean;
  asyncRewake?: boolean;
}

export function normalizeHookEvent(event: string): string {
  return event.trim().replace(/[_-]/g, "").toLowerCase();
}

export function parseHookOnFailure(value: unknown): HookFailureAction | undefined {
  return value === "block" || value === "continue" ? value : undefined;
}

export function parseHookBackground(
  record: Record<string, unknown>,
  kind: string,
): { async?: true; asyncRewake?: true } {
  if (kind.toLowerCase() !== "command") return {};
  return {
    ...(record.async === true ? { async: true as const } : {}),
    ...(record.asyncRewake === true ? { asyncRewake: true as const } : {}),
  };
}

// Claude Code treats async and asyncRewake on command hooks as background runs that cannot block (and ignores both on
// Interrupt, which cannot be blocked anyway); asyncRewake still wakes Claude on exit code 2. Codex treats async on
// command hooks as background runs that drop Stop and Feedback and skips async commands configured with onFailure: block.
export function isBackgroundCommand(
  dialect: HookDialect,
  config: HookFailureConfig,
  kind: HookKind = "command",
): boolean {
  if (kind !== "command" || config.prompt === true) return false;
  if (dialect === "claude") return config.async === true || config.asyncRewake === true;
  if (dialect === "codex") return config.async === true;
  return false;
}

export function isHookDialect(value: unknown): value is HookDialect {
  return typeof value === "string" && (HOOK_DIALECTS as readonly string[]).includes(value);
}

export function inferHookDialect(hook: Pick<HookRecord, "rootId" | "harnesses">): HookDialect {
  const root = hook.rootId.toLowerCase();
  if (root === "claude") return "claude";
  if (root === "grok" || root === "grok-system") return "grok";
  if (root === "gemini" || root === "antigravity") return "antigravity";
  if (root === "codex") return "codex";
  if (root === "cursor") return "cursor";
  if (root === "copilot") return "copilot";
  for (const harness of hook.harnesses) {
    if (isHookDialect(harness)) return harness;
  }
  return "claude";
}

// Whether the hook's own declaration asks this agent to block on failure. Fields an agent does not document are ignored.
export function configuredFailClosed(dialect: HookDialect, config: HookFailureConfig, kind: HookKind = "command"): boolean {
  switch (dialect) {
    case "claude":
    case "codex":
      return !isBackgroundCommand(dialect, config, kind) && config.onFailure === "block";
    case "grok":
      return config.failClosed !== undefined ? config.failClosed : config.onFailure === "block";
    case "cursor":
      return config.failClosed === true;
    case "copilot":
      return false;
    case "antigravity":
      return config.enforced === true;
  }
}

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

// Failures an agent lets block when configured to fail closed, or by default on events listed in DEFAULT_FAILED.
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
    ["Stop SubagentStop", "exit code 2", "decision: block", "additionalContext", ENDS_TURN],
    ["TeammateIdle", "exit code 2", "decision: block", ENDS_TURN],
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
  // https://antigravity.google/docs/hooks. Every exit code but 0 is a failure, so none is a decision. User and workspace
  // hooks fail open; only organization-required PreToolUse hooks fail closed.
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

// Failures each agent documents as blocking by default, even when no fail-closed setting is set on the hook.
const DEFAULT_FAILED: Record<HookDialect, readonly Rule[]> = {
  // WorktreeCreate fails creation on any hook failure or missing path; WorktreeRemove fails removal on a non-zero exit
  // if the directory still exists; PreModelSwitch blocks the switch when a hook times out.
  claude: [
    ["WorktreeCreate", ...FAILED],
    ["WorktreeRemove", "a failed hook"],
    ["PreModelSwitch", "a hook timeout"],
  ],
  grok: [],
  antigravity: [],
  codex: [],
  // Permission hooks block on invalid JSON or a response that does not match the schema even when failClosed is false.
  cursor: [
    ["preToolUse beforeShellExecution beforeMCPExecution beforeReadFile beforeTabFileRead subagentStart", "unusable output"],
  ],
  // preToolUse command hooks fail closed on crashes and non-zero exits; timeouts, HTTP failures and bad JSON fail open.
  copilot: [
    ["preToolUse", "a failed hook"],
  ],
};

const BLOCKING = Object.fromEntries(Object.entries(DOCUMENTED).map(([dialect, rules]) => [
  dialect,
  new Map(rules.flatMap(([events, ...rule]) => events.split(" ").map((event) => [normalizeHookEvent(event), { event, rule }] as const))),
])) as Record<HookDialect, Map<string, { event: string; rule: Documented[] }>>;

const DEFAULT_FAIL_BLOCKING = Object.fromEntries(Object.entries(DEFAULT_FAILED).map(([dialect, rules]) => [
  dialect,
  new Map(rules.flatMap(([events, ...rule]) => events.split(" ").map((event) => [normalizeHookEvent(event), rule] as const))),
])) as Record<HookDialect, Map<string, Documented[]>>;

// The agent's own spelling of an event that a person may have typed another way, such as task_completed.
export function documentedEvent(dialect: HookDialect, event: string): string {
  return BLOCKING[dialect].get(normalizeHookEvent(event))?.event ?? event;
}

// Strips ANSI CSI, OSC and single-character ESC sequences before reading a WorktreeCreate command path.
const ANSI_ESCAPE_RE = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])/g;

export function extractClaudeWorktreePath(stdout: string): string | null {
  const cleaned = stdout.replace(ANSI_ESCAPE_RE, "");
  const lines = cleaned.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  return lines.length > 0 ? lines[lines.length - 1] : null;
}

export function isCursorPermissionEvent(event: string): boolean {
  return Boolean(BLOCKING.cursor.get(normalizeHookEvent(event))?.rule.includes("permission: deny"));
}

export function failureSettingCanBlock(dialect: HookDialect, event: string, kind: HookKind = "command"): boolean {
  const rule = BLOCKING[dialect].get(normalizeHookEvent(event))?.rule;
  if (!rule || rule.includes(AFTER_TOOL) || rule.includes(AFTER_COMPACTING)) return false;
  const execFailure: BlockingAnswer = kind === "http" ? "a failed HTTP hook" : "a failed hook";
  return rule.includes(execFailure);
}

// Maps synthetic standalone HookScript names and cross-agent event aliases to the event Test Run and Overview use.
const COPILOT_EVENTS: ReadonlyArray<readonly [camel: string, pascal?: string]> = [
  ["preToolUse", "PreToolUse"],
  ["permissionRequest", "PermissionRequest"],
  ["postToolUse", "PostToolUse"],
  ["postToolUseFailure", "PostToolUseFailure"],
  ["userPromptSubmitted", "UserPromptSubmit"],
  ["userPromptTransformed"],
  ["sessionStart", "SessionStart"],
  ["sessionEnd", "SessionEnd"],
  ["agentStop", "Stop"],
  ["subagentStart"],
  ["subagentStop", "SubagentStop"],
  ["preCompact", "PreCompact"],
  ["notification"],
  ["errorOccurred", "ErrorOccurred"],
];

export function isPascalCaseEvent(event: string): boolean {
  return /^[A-Z][a-z]/.test(event);
}

const DEFAULT_CANONICAL_EVENTS = new Map<string, string>([
  ["pretooluse", "PreToolUse"],
  ["posttooluse", "PostToolUse"],
  ["posttoolusefailure", "PostToolUseFailure"],
  ["userpromptsubmit", "UserPromptSubmit"],
  ["sessionstart", "SessionStart"],
  ["sessionend", "SessionEnd"],
  ["stop", "Stop"],
  ["subagentstart", "SubagentStart"],
  ["subagentstop", "SubagentStop"],
  ["permissionrequest", "PermissionRequest"],
  ["precompact", "PreCompact"],
  ["postcompact", "PostCompact"],
  ["notification", "Notification"],
  ["beforeshellexecution", "PreToolUse"],
  ["aftershellexecution", "PostToolUse"],
  ["beforesubmitprompt", "UserPromptSubmit"],
  ["userpromptsubmitted", "UserPromptSubmit"],
  ["hookscript", "PreToolUse"],
]);

export function canonicalEventForDialect(dialect: HookDialect, rawEvent: string | undefined): string {
  const norm = normalizeHookEvent(rawEvent ?? "");
  if (dialect === "cursor") {
    if (!norm || norm === "beforeshellexecution" || norm === "hookscript") return "beforeShellExecution";
    if (norm === "pretooluse") return "preToolUse";
    if (norm === "posttooluse") return "postToolUse";
    if (norm === "posttoolusefailure") return "postToolUseFailure";
    if (norm === "subagentstart") return "subagentStart";
    if (norm === "subagentstop") return "subagentStop";
    if (norm === "aftershellexecution") return "afterShellExecution";
    if (norm === "beforereadfile") return "beforeReadFile";
    if (norm === "afterfileedit") return "afterFileEdit";
    if (norm === "beforemcpexecution") return "beforeMCPExecution";
    if (norm === "userpromptsubmit" || norm === "beforesubmitprompt") return "beforeSubmitPrompt";
    if (norm === "stop") return "stop";
    if (norm === "sessionend") return "sessionEnd";
    return rawEvent?.trim() || "beforeShellExecution";
  }
  if (dialect === "copilot") {
    const trimmed = rawEvent?.trim() ?? "";
    if (!norm || norm === "hookscript") return "preToolUse";
    // Preserve Copilot's configured spelling: PascalCase names select VS Code compatible snake_case input,
    // while camelCase names select Copilot's native camelCase input.
    if (norm === "stop") return "Stop";
    const pascalRequested = isPascalCaseEvent(trimmed);
    for (const [camel, pascal] of COPILOT_EVENTS) {
      if (normalizeHookEvent(camel) === norm || (pascal && normalizeHookEvent(pascal) === norm)) {
        return pascal && pascalRequested ? pascal : camel;
      }
    }
    return trimmed || "preToolUse";
  }
  if (dialect === "antigravity") {
    if (!norm || norm === "pretooluse" || norm === "hookscript") return "PreToolUse";
    if (norm === "posttooluse") return "PostToolUse";
    if (norm === "sessionstart") return "SessionStart";
    if (norm === "preinvocation" || norm === "userpromptsubmit") return "PreInvocation";
    if (norm === "postinvocation") return "PostInvocation";
    if (norm === "stop" || norm === "sessionend") return "Stop";
    return rawEvent?.trim() || "PreToolUse";
  }
  if (dialect === "codex") {
    const event = BLOCKING.codex.get(norm)?.event;
    if (event) return event;
  }
  return DEFAULT_CANONICAL_EVENTS.get(norm) ?? (documentedEvent(dialect, rawEvent?.trim() ?? "") || "PreToolUse");
}

// Baseline failure policy for non-failure verdicts and HTTP dry-runs.
export function defaultFailPolicy(dialect: HookDialect, event: string, kind: HookKind, config: HookFailureConfig): "fail-open" | "fail-closed" {
  if (isBackgroundCommand(dialect, config, kind)) return "fail-open";
  if (configuredFailClosed(dialect, config, kind)) return "fail-closed";
  const defaults = DEFAULT_FAIL_BLOCKING[dialect].get(normalizeHookEvent(event));
  if (!defaults?.length) return "fail-open";
  const execFailure: BlockingAnswer = kind === "http" ? "a failed HTTP hook" : "a failed hook";
  return defaults.includes(execFailure) ? "fail-closed" : "fail-open";
}

// Claude Code WorktreeCreate fails when a synchronous hook produces no path; Grok Build desktop treats empty stdout as a
// failure when failClosed is true on events that gate an action.
export function emptyStdoutFailsClosed(
  dialect: HookDialect,
  event: string,
  config: HookFailureConfig,
  kind: HookKind = "command",
): boolean {
  if (isBackgroundCommand(dialect, config, kind)) return false;
  const norm = normalizeHookEvent(event);
  if (dialect === "claude" && norm === "worktreecreate") return true;
  if (dialect !== "cursor" || !configuredFailClosed(dialect, config, kind)) return false;
  const rule = BLOCKING[dialect].get(norm)?.rule;
  return Boolean(rule?.includes("unusable output"));
}

export function ignoredFailureSettingWarning(
  dialect: HookDialect,
  config: HookFailureConfig,
  event?: string,
  kind: HookKind = "command",
): string | null {
  const agent = agentName(dialect);
  if (isBackgroundCommand(dialect, config, kind)) {
    if (dialect === "claude") {
      if (config.onFailure === "block" && config.failClosed === true) {
        return `${agent} ignores failClosed and onFailure: "block" on background (async/asyncRewake) command hooks.`;
      }
      if (config.onFailure === "block") {
        return `${agent} ignores onFailure: "block" on background (async/asyncRewake) command hooks.`;
      }
      if (config.failClosed === true) {
        return `${agent} ignores failClosed; background command hooks cannot block on failure.`;
      }
      return null;
    }
    if (dialect === "codex") {
      if (config.onFailure === "block" && config.failClosed === true) {
        return `${agent} ignores failClosed and skips async command hooks configured with onFailure: "block".`;
      }
      if (config.onFailure === "block") {
        return `${agent} skips async command hooks configured with onFailure: "block".`;
      }
      if (config.failClosed === true) {
        return `${agent} ignores failClosed; async command hooks cannot use onFailure: "block".`;
      }
      return null;
    }
  }
  const canBlock = event === undefined || failureSettingCanBlock(dialect, event, kind);
  if ((dialect === "claude" || dialect === "codex") && config.failClosed === true && config.onFailure === undefined) {
    return canBlock
      ? `${agent} ignores failClosed; set onFailure to "block" to block when this hook fails.`
      : `${agent} ignores failClosed.`;
  }
  if (dialect === "cursor" && config.onFailure === "block" && config.failClosed === undefined) {
    return canBlock
      ? `${agent} ignores onFailure; set failClosed to true to block when this hook fails.`
      : `${agent} ignores onFailure.`;
  }
  if (dialect === "copilot" && (config.failClosed === true || config.onFailure === "block")) {
    const field = config.failClosed === true && config.onFailure === "block"
      ? "failClosed and onFailure"
      : config.onFailure === "block" ? "onFailure" : "failClosed";
    return `${agent} ignores ${field}; preToolUse command errors block by default and timeouts always fail open.`;
  }
  if (dialect === "antigravity" && !config.enforced && (config.failClosed === true || config.onFailure === "block")) {
    const field = config.failClosed === true && config.onFailure === "block"
      ? "failClosed and onFailure"
      : config.onFailure === "block" ? "onFailure" : "failClosed";
    return `${agent} ignores ${field} on user and workspace hooks; execution failures fail open.`;
  }
  return null;
}

export function hookFailPolicyLabel(
  hook: Pick<HookRecord, "rootId" | "harnesses" | "event" | "rawEvent" | "kind" | "prompt" | "failClosed" | "onFailure" | "enforced" | "async" | "asyncRewake">,
): string {
  const dialect = inferHookDialect(hook);
  const event = canonicalEventForDialect(dialect, hook.rawEvent ?? hook.event);
  const norm = normalizeHookEvent(event);
  if (isBackgroundCommand(dialect, hook, hook.kind)) {
    return dialect === "codex" && hook.onFailure === "block" ? "Fail-open (async, skipped)" : "Fail-open (background)";
  }
  const execFailure: BlockingAnswer = hook.kind === "http" ? "a failed HTTP hook" : "a failed hook";
  if (configuredFailClosed(dialect, hook, hook.kind)) {
    return failureSettingCanBlock(dialect, event, hook.kind) ? "Fail-closed" : "Fail-closed (does not block)";
  }
  const defaults = DEFAULT_FAIL_BLOCKING[dialect].get(norm);
  if (!defaults?.length) return "Fail-open";
  if (defaults.includes(execFailure)) {
    return defaults.includes("a hook timeout") ? "Fail-closed" : "Fail-closed on errors";
  }
  if (defaults.includes("a hook timeout")) return "Fail-open, timeouts block";
  if (defaults.includes("unusable output")) return "Fail-open, invalid output blocks";
  return "Fail-open";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export function parseJsonObject(text: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(text);
    return isRecord(value) ? value : null;
  } catch {
    return null;
  }
}

// Codex PreToolUse switches from top-level decision to hookSpecificOutput whenever any of these three fields is non-null.
export function codexPreToolUseUsesNested(nested: Record<string, unknown>): boolean {
  return nested.permissionDecision != null || nested.permissionDecisionReason != null || nested.updatedInput != null;
}

// Codex refuses a whole answer over one decision field or value that the event does not take, even when the rest of the
// answer would block.
function codexRefusedField(event: string, rule: Documented[], json: Record<string, unknown>, nested: Record<string, unknown>): string | null {
  const decisions: unknown[] = [null, undefined, ...(rule.includes("decision: block") ? ["block"] : []), ...(event === "PreToolUse" ? ["approve"] : [])];
  if (json.permissionDecision != null) return "permissionDecision";
  if (event !== "PreToolUse" && nested.permissionDecision != null) return "permissionDecision";
  if (event !== "PermissionRequest" && nested.decision != null) return "hookSpecificOutput.decision";
  if (json.permission != null) return "permission";
  if (json.terminationBehavior != null) return "terminationBehavior";
  if (isRecord(json.hookSpecificOutput) && nested.hookEventName !== event) return "hookEventName";
  if (!decisions.includes(json.decision)) {
    return typeof json.decision === "string" ? `decision: "${json.decision}"` : "decision";
  }
  return null;
}

function codexRefuses(event: string, rule: Documented[], json: Record<string, unknown>, nested: Record<string, unknown>): boolean {
  return codexRefusedField(event, rule, json, nested) !== null;
}

export function codexRejectsResponse(event: string, json: Record<string, unknown>): string | null {
  const docEvent = documentedEvent("codex", event);
  const rule = BLOCKING.codex.get(normalizeHookEvent(event))?.rule ?? [];
  const nested = isRecord(json.hookSpecificOutput) ? json.hookSpecificOutput : {};
  const refused = codexRefusedField(docEvent, rule, json, nested);
  if (refused) return `Codex ${docEvent} does not support ${refused}`;
  if (docEvent !== "PreToolUse" && (nested.updatedInput != null || json.updatedInput != null || json.updated_input != null)) {
    return `Codex ${docEvent} does not support updatedInput`;
  }
  return null;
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
  // On Codex PreToolUse, any non-null nested decision, reason or updatedInput takes precedence over top-level decision.
  const nestedTakesPrecedence = dialect === "codex" && event === "PreToolUse"
    ? codexPreToolUseUsesNested(nested)
    : nested.permissionDecision !== undefined && rule.includes("permissionDecision: deny");
  if (!nestedTakesPrecedence) {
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
  if (dialect === "claude" && (
    answers.includes("permissionDecision: deny without a matching hookEventName")
    || answers.includes("decision.behavior: deny without a matching hookEventName")
  )) return answers;
  if (json.continue === false) answers.push("continue: false");
  // Grok Build and Claude Code (with matching hookEventName on Stop/SubagentStop) take nonempty additionalContext from
  // a stop hook as feedback that keeps the agent working.
  if (typeof nested.additionalContext === "string" && nested.additionalContext.trim() && (
    (dialect === "grok" && [undefined, null, "approve", "block"].includes(json.decision as string))
    || (dialect === "claude" && (event === "Stop" || event === "SubagentStop") && named && [undefined, null, "block"].includes(json.decision as string))
  )) answers.push("additionalContext");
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
  const json = parseJsonObject(stdout);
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
// Grok Build desktop permission event, and otherwise only when the hook's documented setting asks to fail closed.
function failsOnDenial(outcome: HookOutcome, rule: Documented[], answers: BlockingAnswer[], json: Record<string, unknown>): boolean {
  const { dialect, event, exitCode } = outcome;
  const kind: HookKind = outcome.httpStatus !== undefined ? "http" : "command";
  if (dialect === "cursor") return exitCode === 0 && rule.includes("permission: deny") && !["allow", "deny", "ask"].includes(json.permission as string);
  if (!configuredFailClosed(dialect, outcome, kind)) return false;
  // Codex refuses every denial that an event does not take, but a subagent's start accepts continue: false and ignores it.
  if (dialect === "codex") return event !== "SubagentStart" || answers[0] !== "continue: false";
  return dialect === "claude" && (
    answers.includes("permissionDecision: deny without a matching hookEventName")
    || answers.includes("decision.behavior: deny without a matching hookEventName")
  );
}

function failureAnswer(outcome: HookOutcome, rule: Documented[]): BlockingAnswer {
  if (outcome.timedOut) return "a hook timeout";
  if (outcome.exitCode === 0 && !outcome.outputLimitExceeded) {
    if (outcome.dialect === "claude" && outcome.httpStatus === undefined && normalizeHookEvent(outcome.event) === "worktreecreate") {
      return extractClaudeWorktreePath(outcome.stdout) === null ? "unusable output" : "plain text on stdout";
    }
    // Claude Code and Codex do not take a command's plain text for a failure, except that a Codex stop event wants JSON.
    const text = outcome.stdout.trim();
    const plain = text !== "" && (outcome.dialect === "codex"
      ? !rule.includes(ENDS_TURN) && !/^[{[]/.test(text)
      : outcome.dialect === "claude" && outcome.httpStatus === undefined && !/^\{[^]*\}$/.test(text));
    return plain ? "plain text on stdout" : "unusable output";
  }
  return outcome.httpStatus === undefined ? "a failed hook" : "a failed HTTP hook";
}

export function failureFailsClosed(outcome: HookOutcome): boolean {
  const kind: HookKind = outcome.httpStatus !== undefined ? "http" : "command";
  if (isBackgroundCommand(outcome.dialect, outcome, kind)) return false;
  if (configuredFailClosed(outcome.dialect, outcome, kind)) return true;
  const norm = normalizeHookEvent(outcome.event);
  const defaults = DEFAULT_FAIL_BLOCKING[outcome.dialect].get(norm);
  if (!defaults?.length) return false;
  const rule = BLOCKING[outcome.dialect].get(norm)?.rule ?? [];
  return defaults.includes(failureAnswer(outcome, rule));
}

function blockingAnswers(outcome: HookOutcome, rule: Documented[], { kind, parsedJson }: HookVerdict): BlockingAnswer[] {
  if (kind === "deny" || kind === "inject") {
    const json = parsedJson ?? {};
    const answers = outcome.exitCode === 2 ? exitAnswers(outcome, rule) : jsonAnswers(outcome, rule, json);
    return kind === "deny" && failsOnDenial(outcome, rule, answers, json) ? [...answers, "unusable output"] : answers;
  }
  return [failureAnswer(outcome, rule)];
}

// Whether the agent documents that this hook's answer blocks the event, and the sentence to show when the badge alone
// would mislead. A hook that did not try to block has a sentence only on an unblockable event or for a background
// command hook in Claude Code or Codex.
export function documentedBlocking(outcome: HookOutcome, verdict: HookVerdict): { blocks: boolean; note?: string } {
  const { dialect, event } = outcome;
  const agent = agentName(dialect);
  const cannot = `A hook cannot block ${event} in ${agent}`;
  const rule = BLOCKING[dialect].get(normalizeHookEvent(event))?.rule;
  if (rule?.length === 0) return { blocks: false, note: `${cannot}.` };
  const kind: HookKind = outcome.httpStatus !== undefined ? "http" : "command";
  if (isBackgroundCommand(dialect, outcome, kind)) {
    if (dialect === "codex" && outcome.onFailure === "block") {
      return { blocks: false, note: 'Codex skips async command hooks configured with onFailure: "block".' };
    }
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
  if (dialect === "claude" && normalizeHookEvent(event) === "worktreeremove" && outcome.httpStatus === undefined && outcome.exitCode !== null && outcome.exitCode !== 0) {
    return { blocks: true, note: `Claude Code fails ${event} on a non-zero exit if the directory still exists.` };
  }
  return unusable ? { blocks: true, note: `${agent} blocks ${event} because it cannot use this answer.` } : { blocks: true };
}
