// Per-agent, per-event documented hook timeouts. Kept free of Node builtins so the desktop panel and engine share one source.
import type { HookDialect } from "./hook-runner.ts";
import type { HookKind } from "./types.ts";

export const DEFAULT_HOOK_TIMEOUT_MS = 30_000;
export const MIN_HOOK_TIMEOUT_MS = 100;
export const MAX_HOOK_TIMEOUT_MS = 600_000;

export type HookTimeoutSource = "override" | "hook" | "agent-default" | "fallback";

export interface DocumentedHookTimeout {
  defaultMs: number;
  defaultDocumented: boolean;
  maxMs: number;
  maxFromAgent: boolean;
  event: string;
}

const TIMEOUT_PRESET_SECONDS = [1, 3, 5, 15, 30, 60, 120, 300, 600] as const;

function normEvent(event: string): string {
  return event.trim().replace(/[_-]/g, "").toLowerCase();
}

// Claude Code (https://code.claude.com/docs/en/hooks, "Timeouts" and "SessionEnd input"):
// Command/HTTP/MCP default 600s, prompt 30s, agent 60s. Event-specific defaults take precedence:
// UserPromptSubmit, Interrupt, PreModelSwitch, PostModelSwitch -> 30s; MessageDisplay -> 10s;
// SessionEnd -> 1.5s default, per-hook timeout raises budget up to 60s.
const CLAUDE_30S_EVENTS = new Map<string, string>([
  ["userpromptsubmit", "UserPromptSubmit"],
  ["interrupt", "Interrupt"],
  ["premodelswitch", "PreModelSwitch"],
  ["postmodelswitch", "PostModelSwitch"],
]);

// Grok Build terminal (https://docs.x.ai/build/features/hooks and xai-org/grok-build xai-grok-hooks/src/{config,event}.rs):
// PostToolUse (plus Cursor desktop post-tool aliases it loads), Stop, SubagentStop/SubagentEnd -> 600s;
// UserPromptSubmit (plus beforeSubmitPrompt) -> 30s; SessionEnd -> 1.5s default, clipped to 60s;
// everything else (including PreToolUse) -> 5s.
const GROK_600S_EVENTS = new Map<string, string>([
  ["posttooluse", "PostToolUse"],
  ["stop", "Stop"],
  ["subagentstop", "SubagentStop"],
  ["subagentend", "SubagentEnd"],
  ["aftershellexecution", "PostToolUse"],
  ["aftermcpexecution", "PostToolUse"],
  ["afterfileedit", "PostToolUse"],
  ["afteragentresponse", "PostToolUse"],
  ["afteragentthought", "PostToolUse"],
]);

const GROK_30S_EVENTS = new Map<string, string>([
  ["userpromptsubmit", "UserPromptSubmit"],
  ["beforesubmitprompt", "UserPromptSubmit"],
]);

// Codex (https://learn.chatgpt.com/docs/hooks and openai/codex codex-rs/hooks/src/engine/discovery.rs):
// SessionEnd and Interrupt default to 1s and clamp to 3s; all other events default to 600s.
const CODEX_SHORT_EVENTS = new Map<string, string>([
  ["sessionend", "SessionEnd"],
  ["interrupt", "Interrupt"],
]);

export function documentedHookTimeout(
  dialect: HookDialect,
  event: string,
  kind: HookKind = "command",
  agentHook = false,
): DocumentedHookTimeout {
  const key = normEvent(event);
  const display = event.trim() || "hook";

  if (dialect === "codex") {
    const shortEvent = CODEX_SHORT_EVENTS.get(key);
    if (shortEvent) {
      return { defaultMs: 1_000, defaultDocumented: true, maxMs: 3_000, maxFromAgent: true, event: shortEvent };
    }
    return { defaultMs: 600_000, defaultDocumented: true, maxMs: MAX_HOOK_TIMEOUT_MS, maxFromAgent: false, event: display };
  }

  if (dialect === "claude") {
    if (key === "sessionend") {
      return { defaultMs: 1_500, defaultDocumented: true, maxMs: 60_000, maxFromAgent: true, event: "SessionEnd" };
    }
    if (key === "messagedisplay") {
      return { defaultMs: 10_000, defaultDocumented: true, maxMs: MAX_HOOK_TIMEOUT_MS, maxFromAgent: false, event: "MessageDisplay" };
    }
    const mediumEvent = CLAUDE_30S_EVENTS.get(key);
    if (mediumEvent) {
      return { defaultMs: 30_000, defaultDocumented: true, maxMs: MAX_HOOK_TIMEOUT_MS, maxFromAgent: false, event: mediumEvent };
    }
    const defaultMs = kind === "prompt" ? 30_000 : agentHook ? 60_000 : 600_000;
    return { defaultMs, defaultDocumented: true, maxMs: MAX_HOOK_TIMEOUT_MS, maxFromAgent: false, event: display };
  }

  if (dialect === "grok") {
    if (key === "sessionend") {
      return { defaultMs: 1_500, defaultDocumented: true, maxMs: 60_000, maxFromAgent: true, event: "SessionEnd" };
    }
    const longEvent = GROK_600S_EVENTS.get(key);
    if (longEvent) {
      return { defaultMs: 600_000, defaultDocumented: true, maxMs: MAX_HOOK_TIMEOUT_MS, maxFromAgent: false, event: longEvent };
    }
    const promptEvent = GROK_30S_EVENTS.get(key);
    if (promptEvent) {
      return { defaultMs: 30_000, defaultDocumented: true, maxMs: MAX_HOOK_TIMEOUT_MS, maxFromAgent: false, event: promptEvent };
    }
    return { defaultMs: 5_000, defaultDocumented: true, maxMs: MAX_HOOK_TIMEOUT_MS, maxFromAgent: false, event: display };
  }

  // Copilot (https://docs.github.com/en/copilot/reference/hooks-reference) and Antigravity
  // (https://antigravity.google/docs/hooks) both document a 30s default and no upper cap.
  if (dialect === "copilot" || dialect === "antigravity") {
    return { defaultMs: 30_000, defaultDocumented: true, maxMs: MAX_HOOK_TIMEOUT_MS, maxFromAgent: false, event: display };
  }

  // Grok Build desktop / Cursor (https://cursor.com/docs/hooks) lists "platform default" without a number.
  return { defaultMs: DEFAULT_HOOK_TIMEOUT_MS, defaultDocumented: false, maxMs: MAX_HOOK_TIMEOUT_MS, maxFromAgent: false, event: display };
}

export function formatHookTimeout(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "0s";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const sec = ms / 1000;
  return Number.isInteger(sec) ? `${sec}s` : `${Number(sec.toFixed(3))}s`;
}

export function timeoutPresetOptions(maxMs: number): number[] {
  return TIMEOUT_PRESET_SECONDS.filter((sec) => sec * 1000 <= maxMs);
}
