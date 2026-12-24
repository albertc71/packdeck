// Pure, side-effect-free Claude Code hook trigger preview evaluator.
// Kept separate from hook-runner.ts so previewing trigger fields never executes
// hooks, reads session transcripts, touches settings, or calls dynamic regex code.
import { HARNESSES, agentName } from "./harness-registry.ts";
import type { HookRecord } from "./types.ts";

export const CLAUDE_TOOL_EVENTS = ["PreToolUse", "PostToolUse", "PostToolUseFailure"] as const;
export type ClaudeToolEvent = (typeof CLAUDE_TOOL_EVENTS)[number];

// Single source of truth shared with src/plugin-parts.ts so preview and approval refuse the same oversized matchers.
export const HOOK_MATCHER_MAX = 512;

export const HOOK_TRIGGER_DISCLAIMER =
  "A match only checks these trigger fields. It does not prove the agent loaded the hook, that it is enabled or approved, or that the script succeeded.";

export const HOOK_EVENT_MEANINGS: Record<ClaudeToolEvent, string> = {
  PreToolUse: "before a tool call runs",
  PostToolUse: "after a tool call succeeds",
  PostToolUseFailure: "after a tool call fails",
};

export type TriggerStatus = "match" | "no-match" | "not-evaluated" | "incomplete";
export type MatcherKind = "wildcard" | "literal" | "list" | "regex" | "ambiguous" | "unsupported";

export interface TriggerStepCheck {
  status: TriggerStatus;
  detail: string;
}

export type HookTriggerInput = Pick<
  HookRecord,
  | "rootId"
  | "sourceKind"
  | "harnesses"
  | "event"
  | "rawEvent"
  | "matcher"
  | "stashed"
  | "quarantined"
  | "refused"
  | "approvalStatus"
  | "unsupportedConditions"
>;

export interface HookTriggerPreviewResult {
  status: TriggerStatus;
  summary: string;
  dialect: { supported: boolean; label: string; detail: string };
  eventCheck: TriggerStepCheck;
  matcherKind: MatcherKind;
  matcherDisplay: string;
  matcherTokens: string[];
  matcherCheck: TriggerStepCheck;
  conditionsCheck: TriggerStepCheck | null;
  notes: string[];
  disclaimer: string;
}

// Per Claude Code hooks docs, exact/list matching uses only ASCII letters, digits, _, -, spaces, commas, and |.
// Any other character routes to JavaScript RegExp in Claude Code, which this preview refuses to execute.
const EXACT_OR_LIST_MATCHER_RE = /^[A-Za-z0-9_\- ,|]+$/;

export function isClaudeHookRecord(hook: Pick<HookRecord, "rootId" | "sourceKind" | "harnesses">): boolean {
  return hook.rootId === "claude" || (hook.sourceKind === "library" && hook.harnesses.includes("claude"));
}

function isNarrowingCondition(condition: string): boolean {
  return condition === "if condition" || condition.startsWith("if: ") || condition === "once condition";
}

export type ClassifiedMatcher =
  | { kind: "wildcard"; mode: "empty" | "star"; tokens: [] }
  | { kind: "literal"; tokens: [string] }
  | { kind: "list"; tokens: string[] }
  | { kind: "regex"; tokens: []; reason: string }
  | { kind: "ambiguous"; tokens: []; reason: string }
  | { kind: "unsupported"; tokens: []; reason: string };

export function classifyClaudeToolMatcher(matcher: string): ClassifiedMatcher {
  if (matcher.length > HOOK_MATCHER_MAX) {
    return {
      kind: "unsupported",
      tokens: [],
      reason: `Matcher exceeds ${HOOK_MATCHER_MAX} characters and is not evaluated.`,
    };
  }
  if (matcher === "") {
    return { kind: "wildcard", mode: "empty", tokens: [] };
  }
  if (matcher === "*") {
    return { kind: "wildcard", mode: "star", tokens: [] };
  }
  if (matcher.trim() === "") {
    return {
      kind: "ambiguous",
      tokens: [],
      reason: "Matcher contains only spaces; whether Claude Code treats it as match-all or a literal space is not evaluated.",
    };
  }
  if (!EXACT_OR_LIST_MATCHER_RE.test(matcher)) {
    return {
      kind: "regex",
      tokens: [],
      reason:
        "Matcher contains characters outside letters, digits, _, -, spaces, commas, and |. Claude Code evaluates it as a regular expression, and this preview does not run regular expressions.",
    };
  }
  if (matcher.includes("|") || matcher.includes(",")) {
    const parts = matcher.split(/[|,]/).map((part) => part.trim());
    if (parts.some((part) => part === "")) {
      return {
        kind: "ambiguous",
        tokens: [],
        reason: "Matcher has an empty entry around | or ,; empty list entries are not evaluated.",
      };
    }
    return { kind: "list", tokens: parts };
  }
  return { kind: "literal", tokens: [matcher.trim()] };
}

function isClaudeToolEvent(value: string): value is ClaudeToolEvent {
  return (CLAUDE_TOOL_EVENTS as readonly string[]).includes(value);
}

function dialectLabel(hook: HookTriggerInput): string {
  if (hook.rootId === "claude") return "Claude Code";
  if (hook.sourceKind === "library" && hook.harnesses.includes("claude")) return "Library (Claude Code rules)";
  if (hook.rootId === "agents") return "Shared agents (~/.agents)";
  if (hook.rootId === "grok-system") return `${agentName("grok")} policy`;
  const byRoot = HARNESSES.find((spec) => spec.id === hook.rootId || spec.own.includes(hook.rootId));
  if (byRoot) return byRoot.display;
  // Never fall back to "claude" for an unsupported root whose harnesses array happens to include it first.
  const otherHarness = hook.harnesses.find((id) => id !== "claude");
  const byHarness = otherHarness ? HARNESSES.find((spec) => spec.id === otherHarness) : undefined;
  return byHarness?.display ?? otherHarness ?? hook.rootId;
}

function matcherDisplayFor(matcher: string, conditions: readonly string[]): string {
  if (conditions.includes("non-string matcher")) return "(non-string matcher)";
  if (conditions.includes(`matcher exceeds ${HOOK_MATCHER_MAX} characters`) || matcher.length > HOOK_MATCHER_MAX) {
    return `(exceeds ${HOOK_MATCHER_MAX} characters)`;
  }
  if (matcher === "") return "(omitted / empty)";
  return matcher;
}

function formatTokenList(tokens: readonly string[]): string {
  return tokens.join(", ");
}

function buildNotes(
  hook: HookTriggerInput,
  recordedEvent: string,
  sampleEvent: ClaudeToolEvent,
  rawToolName: string,
  sampleTool: string,
  matcherTokens: readonly string[],
  matcherStatus: TriggerStatus,
): string[] {
  const notes: string[] = [];
  if (hook.rootId === "claude" && hook.harnesses.includes("grok")) {
    notes.push(`This Claude Code settings file is also shared with ${agentName("grok")}; only Claude Code rules are previewed.`);
  }
  if (hook.sourceKind === "library" && hook.harnesses.includes("claude")) {
    notes.push("This library hook is previewed under Claude Code rules only; approval and generation into agent configs are not checked.");
  }
  if (hook.stashed) {
    notes.push("This hook is currently stashed (disabled) in Packdeck.");
  }
  if (hook.quarantined) {
    notes.push("This hook is currently quarantined (disabled) in Packdeck.");
  }
  if (hook.refused) {
    notes.push("This hook is currently refused by Packdeck safety policy.");
  } else if (hook.sourceKind === "library" && hook.approvalStatus && hook.approvalStatus !== "allowed") {
    notes.push(hook.approvalStatus === "unread" ? "Packdeck could not read whether this library hook is approved." : "This library hook is not currently approved in Packdeck.");
  }
  if (recordedEvent === "PostToolUse" && sampleEvent === "PostToolUseFailure") {
    notes.push("Claude Code docs note that PostToolUse hooks from managed settings also run after some failed calls in the main conversation.");
  }
  if (rawToolName !== sampleTool && sampleTool.length > 0) {
    notes.push("Surrounding whitespace in the entered tool name was trimmed for comparison.");
  }
  if (matcherTokens.length === 1 && matcherTokens[0].includes(" ")) {
    notes.push("Spaces inside a single matcher entry do not split tool names; use | or , to list alternatives.");
  }
  if (
    matcherStatus === "no-match" &&
    sampleTool.length > 0 &&
    matcherTokens.some((token) => token.toLowerCase() === sampleTool.toLowerCase())
  ) {
    notes.push("Case mismatch: exact tool-name matching is case-sensitive.");
  }
  return notes;
}

function notEvaluatedResult(params: {
  summary: string;
  dialect: { supported: boolean; label: string; detail: string };
  eventDetail: string;
  matcherDisplay: string;
  matcherDetail: string;
  conditionsCheck: TriggerStepCheck | null;
  notes: string[];
}): HookTriggerPreviewResult {
  return {
    status: "not-evaluated",
    summary: params.summary,
    dialect: params.dialect,
    eventCheck: { status: "not-evaluated", detail: params.eventDetail },
    matcherKind: "unsupported",
    matcherDisplay: params.matcherDisplay,
    matcherTokens: [],
    matcherCheck: { status: "not-evaluated", detail: params.matcherDetail },
    conditionsCheck: params.conditionsCheck,
    notes: params.notes,
    disclaimer: HOOK_TRIGGER_DISCLAIMER,
  };
}

export function evaluateClaudeHookTrigger(
  hook: HookTriggerInput,
  sampleEvent: ClaudeToolEvent,
  rawToolName: string,
): HookTriggerPreviewResult {
  const recordedEvent = hook.rawEvent ?? hook.event;
  const sampleTool = rawToolName.trim();
  const conditions = hook.unsupportedConditions ?? [];
  const label = dialectLabel(hook);
  const matcherDisplay = matcherDisplayFor(hook.matcher, conditions);

  if (!isClaudeHookRecord(hook)) {
    const detail = `${label} hooks are not evaluated here. This preview supports only Claude Code PreToolUse, PostToolUse, and PostToolUseFailure triggers.`;
    return notEvaluatedResult({
      summary: detail,
      dialect: { supported: false, label, detail },
      eventDetail: "Skipped because the hook dialect is not Claude Code.",
      matcherDisplay,
      matcherDetail: "Skipped because the hook dialect is not Claude Code.",
      conditionsCheck: null,
      notes: buildNotes(hook, recordedEvent, sampleEvent, rawToolName, sampleTool, [], "not-evaluated"),
    });
  }

  const dialect = {
    supported: true,
    label,
    detail:
      hook.sourceKind === "library"
        ? "Evaluated with Claude Code exact-match rules."
        : "Claude Code hook.",
  };

  const conditionsCheck: TriggerStepCheck | null = conditions.length
    ? {
        status: "not-evaluated",
        detail: `Not evaluated: ${conditions.join(", ")}.`,
      }
    : null;

  if (!isClaudeToolEvent(recordedEvent)) {
    const caseMatches = CLAUDE_TOOL_EVENTS.find((ev) => ev.toLowerCase() === recordedEvent.replace(/[_-]/g, "").toLowerCase());
    const eventDetail = caseMatches
      ? `Recorded event "${recordedEvent}" does not match exact case-sensitive Claude Code event name "${caseMatches}".`
      : `Recorded event "${recordedEvent || "(empty)"}" is not one of PreToolUse, PostToolUse, or PostToolUseFailure, so tool-name preview is not evaluated.`;
    return notEvaluatedResult({
      summary: eventDetail,
      dialect,
      eventDetail,
      matcherDisplay,
      matcherDetail: "Tool-name matcher evaluation applies only to PreToolUse, PostToolUse, and PostToolUseFailure.",
      conditionsCheck,
      notes: buildNotes(hook, recordedEvent, sampleEvent, rawToolName, sampleTool, [], "not-evaluated"),
    });
  }

  const eventMatched = recordedEvent === sampleEvent;
  const eventCheck: TriggerStepCheck = eventMatched
    ? {
        status: "match",
        detail: `Recorded ${recordedEvent} (${HOOK_EVENT_MEANINGS[recordedEvent]}) matches sample ${sampleEvent}.`,
      }
    : {
        status: "no-match",
        detail: `Recorded ${recordedEvent} (${HOOK_EVENT_MEANINGS[recordedEvent]}) does not match sample ${sampleEvent} (${HOOK_EVENT_MEANINGS[sampleEvent]}).`,
      };

  const hasNonStringMatcher = conditions.includes("non-string matcher");
  const hasOversizedMatcher = conditions.includes(`matcher exceeds ${HOOK_MATCHER_MAX} characters`);
  const onlyNarrowingConditions = conditions.every(isNarrowingCondition);

  let matcherKind: MatcherKind;
  let matcherTokens: string[] = [];
  let matcherCheck: TriggerStepCheck;

  if (hasNonStringMatcher) {
    matcherKind = "unsupported";
    matcherCheck = {
      status: "not-evaluated",
      detail: "Matcher is not a text string, so exact matching cannot be evaluated.",
    };
  } else if (hasOversizedMatcher) {
    matcherKind = "unsupported";
    matcherCheck = {
      status: "not-evaluated",
      detail: `Matcher exceeds ${HOOK_MATCHER_MAX} characters and is not evaluated.`,
    };
  } else {
    const classified = classifyClaudeToolMatcher(hook.matcher);
    matcherKind = classified.kind;
    if (classified.kind === "regex" || classified.kind === "ambiguous" || classified.kind === "unsupported") {
      matcherCheck = { status: "not-evaluated", detail: classified.reason };
    } else if (sampleTool === "") {
      matcherTokens = [...classified.tokens];
      matcherCheck = {
        status: "incomplete",
        detail:
          classified.kind === "wildcard"
            ? `Wildcard matcher (${matcherDisplay}) matches any tool name once entered.`
            : classified.kind === "literal"
              ? `Enter a tool name to compare exactly against "${classified.tokens[0]}".`
              : `Enter a tool name to compare against exact list: ${formatTokenList(classified.tokens)}.`,
      };
    } else if (classified.kind === "wildcard") {
      matcherCheck = {
        status: "match",
        detail:
          classified.mode === "empty"
            ? `Omitted or empty matcher matches every tool name, including "${sampleTool}".`
            : `Wildcard matcher "*" matches every tool name, including "${sampleTool}".`,
      };
    } else if (
      recordedEvent === "PreToolUse" &&
      sampleEvent === "PreToolUse" &&
      sampleTool === "Monitor" &&
      classified.tokens.includes("Bash") &&
      !classified.tokens.includes("Monitor")
    ) {
      matcherTokens = [...classified.tokens];
      matcherCheck = {
        status: "not-evaluated",
        detail:
          "On PreToolUse, Claude Code v2.1.314+ also runs a Bash matcher for Monitor shell commands, but not for WebSocket watches. Because that depends on runtime Monitor arguments, this case is not evaluated.",
      };
    } else if (classified.kind === "literal") {
      matcherTokens = [...classified.tokens];
      const exact = classified.tokens[0];
      matcherCheck = sampleTool === exact
        ? { status: "match", detail: `Sample tool "${sampleTool}" matches exact literal "${exact}".` }
        : { status: "no-match", detail: `Sample tool "${sampleTool}" does not match exact literal "${exact}".` };
    } else {
      matcherTokens = [...classified.tokens];
      const hit = classified.tokens.find((token) => token === sampleTool) ?? null;
      matcherCheck = hit !== null
        ? {
            status: "match",
            detail: `Sample tool "${sampleTool}" matches "${hit}" in exact list [${formatTokenList(classified.tokens)}].`,
          }
        : {
            status: "no-match",
            detail: `Sample tool "${sampleTool}" is not in exact list [${formatTokenList(classified.tokens)}].`,
          };
    }
  }

  let status: TriggerStatus;
  let summary: string;

  // A definite event mismatch or matcher failure still rules out the hook when any extra conditions only narrow (if, once).
  if (!eventMatched && onlyNarrowingConditions && (sampleTool !== "" || matcherCheck.status !== "incomplete")) {
    status = "no-match";
    const caveats: string[] = [];
    if (matcherCheck.status === "no-match") {
      caveats.push(`and tool "${sampleTool}" does not match ${matcherDisplay}`);
    }
    const unassessed: string[] = [];
    if (matcherCheck.status === "not-evaluated") {
      unassessed.push(matcherKind === "regex" ? "regular expression matcher" : "matcher rules");
    }
    if (conditionsCheck !== null) unassessed.push(conditions.join(", "));
    const tail = unassessed.length ? ` Note: ${unassessed.join(" and ")} not evaluated.` : "";
    summary = caveats.length
      ? `Does not match: event ${recordedEvent} differs from ${sampleEvent}, ${caveats.join(" ")}.${tail}`
      : `Does not match because recorded event is ${recordedEvent} (${HOOK_EVENT_MEANINGS[recordedEvent]}), not ${sampleEvent} (${HOOK_EVENT_MEANINGS[sampleEvent]}).${tail}`;
  } else if (sampleTool !== "" && matcherCheck.status === "no-match" && onlyNarrowingConditions) {
    status = "no-match";
    const tail = conditionsCheck !== null ? ` Note: ${conditions.join(", ")} not evaluated.` : "";
    summary =
      matcherKind === "literal"
        ? `Does not match because tool "${sampleTool}" differs from exact matcher "${matcherTokens[0]}".${tail}`
        : `Does not match because tool "${sampleTool}" is not in exact matcher list [${formatTokenList(matcherTokens)}].${tail}`;
  } else if (conditionsCheck !== null || matcherCheck.status === "not-evaluated") {
    status = "not-evaluated";
    const parts: string[] = [];
    if (conditionsCheck !== null) parts.push(`unassessed conditions (${conditions.join(", ")})`);
    if (matcherCheck.status === "not-evaluated") {
      parts.push(matcherKind === "regex" ? "regular expression matcher" : "matcher rules");
    }
    const eventNote = eventMatched ? "" : ` Note: recorded ${recordedEvent} does not match sample ${sampleEvent}.`;
    summary = `Not evaluated because of ${parts.join(" and ")}.${eventNote}`;
  } else if (sampleTool === "") {
    status = "incomplete";
    summary = "Enter a tool name to preview this trigger.";
  } else {
    status = "match";
    summary = `Matches recorded ${recordedEvent} trigger fields for tool "${sampleTool}".`;
  }

  return {
    status,
    summary,
    dialect,
    eventCheck,
    matcherKind,
    matcherDisplay,
    matcherTokens,
    matcherCheck,
    conditionsCheck,
    notes: buildNotes(hook, recordedEvent, sampleEvent, rawToolName, sampleTool, matcherTokens, matcherCheck.status),
    disclaimer: HOOK_TRIGGER_DISCLAIMER,
  };
}
