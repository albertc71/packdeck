// Per-agent, per-event documented hook timeouts.
import { normalizeHookEvent } from "./dedupe.ts";
import { agentName } from "./harness-registry.ts";
import type { HookDialect } from "./hook-runner.ts";
import { readClaudeUserEnvValue } from "./hooks.ts";
import { envValue } from "./paths.ts";
import { PackdeckError } from "./store.ts";
import type { Homes, HookKind, HookRecord } from "./types.ts";

export const DEFAULT_HOOK_TIMEOUT_MS = 30_000;
export const MIN_HOOK_TIMEOUT_MS = 100;
export const MAX_HOOK_TIMEOUT_MS = 600_000;

type TimeoutRule = readonly [events: string, defaultMs: number, maxMs?: number];

// One table per agent from each agent's official hooks page (and published source for Codex and Grok Build terminal).
// Lookup normalizes spellings and includes Cursor post-tool aliases Grok Build loads that canonicalEventForDialect
// leaves unmapped.
const DOCUMENTED: Record<HookDialect, { defaultMs: number; rules?: readonly TimeoutRule[] }> = {
  // https://learn.chatgpt.com/docs/hooks and openai/codex codex-rs/hooks/src/engine/discovery.rs
  codex: {
    defaultMs: 600_000,
    rules: [["Interrupt SessionEnd", 1_000, 3_000]],
  },
  // https://code.claude.com/docs/en/hooks ("Timeouts" and "SessionEnd input")
  claude: {
    defaultMs: 600_000,
    rules: [
      ["SessionEnd", 1_500, 60_000],
      ["MessageDisplay", 10_000],
      ["UserPromptSubmit Interrupt PreModelSwitch PostModelSwitch", 30_000],
    ],
  },
  // https://docs.x.ai/build/features/hooks and xai-org/grok-build xai-grok-hooks/src/{config,event}.rs
  grok: {
    defaultMs: 5_000,
    rules: [
      ["SessionEnd", 1_500, 60_000],
      ["UserPromptSubmit beforeSubmitPrompt", 30_000],
      ["PostToolUse Stop SubagentStop SubagentEnd afterShellExecution afterMCPExecution afterFileEdit afterAgentResponse afterAgentThought", 600_000],
    ],
  },
  // https://docs.github.com/en/copilot/reference/hooks-reference
  copilot: { defaultMs: 30_000 },
  // https://antigravity.google/docs/hooks
  antigravity: { defaultMs: 30_000 },
  // https://cursor.com/docs/hooks ("platform default", no number documented -> Packdeck 30s fallback)
  cursor: { defaultMs: DEFAULT_HOOK_TIMEOUT_MS },
};

const BY_EVENT = Object.fromEntries(Object.entries(DOCUMENTED).map(([dialect, spec]) => [
  dialect,
  new Map((spec.rules ?? []).flatMap(([events, defaultMs, maxMs]) =>
    events.split(" ").map((event) => [normalizeHookEvent(event), { event, defaultMs, maxMs }] as const),
  )),
])) as Record<HookDialect, Map<string, { event: string; defaultMs: number; maxMs?: number }>>;

export interface ResolvedHookTimeout {
  timeoutMs: number;
  maxMs: number;
  maxFromAgent: boolean;
  fromHook: boolean;
  warning?: string;
}

export function formatHookTimeout(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "0s";
  return ms < 1000 ? `${Math.round(ms)}ms` : `${Number((ms / 1000).toFixed(3))}s`;
}

export function readSessionEndTimeoutOverride(homes: Homes, dialect: HookDialect, event: string, env: NodeJS.ProcessEnv): { ms?: number; warning?: string } {
  if (normalizeHookEvent(event) !== "sessionend") return {};
  if (dialect === "claude") {
    const key = "CLAUDE_CODE_SESSIONEND_HOOKS_TIMEOUT_MS";
    const { value, warning } = readClaudeUserEnvValue(homes.claude, key);
    // A settings env entry replaces even a valid shell export when the entry is empty.
    return { ms: parseClaudeMilliseconds(value ?? envValue(env, key)), warning };
  }
  if (dialect === "grok") return { ms: parseGrokMilliseconds(envValue(env, "GROK_SESSION_END_HOOKS_TIMEOUT_MS")) };
  return {};
}

function parseClaudeMilliseconds(value?: string): number | undefined {
  const numeric = value?.trim().replace(/(?<=\d)_(?=\d)/g, "");
  if (!numeric || !/^\+?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(numeric)) return undefined;
  const ms = Number(numeric);
  return Number.isFinite(ms) && ms > 0 ? Math.max(1, Math.round(ms)) : undefined;
}

function parseGrokMilliseconds(value?: string): number | undefined {
  // Grok parses a positive u64; values above its 60s cap can still be valid input.
  const digits = /^\+?0*(\d{1,20})$/.exec(value?.trim() ?? "")?.[1];
  if (!digits) return undefined;
  const ms = BigInt(digits);
  return ms > 0n && ms < (1n << 64n) ? Number(ms) : undefined;
}

export function resolveTimeoutMs(
  hookTimeoutSec: number | undefined,
  options: {
    dialect: HookDialect;
    event: string;
    kind?: HookKind;
    agentHook?: boolean;
    sourceKind?: HookRecord["sourceKind"];
    userSessionEndTimeoutMs?: number;
    timeoutSec?: number;
    timeoutMs?: number;
  },
): ResolvedHookTimeout {
  const { dialect, event, kind = "command", agentHook = false, sourceKind } = options;
  const matched = BY_EVENT[dialect].get(normalizeHookEvent(event));
  const sessionEnd = matched?.event === "SessionEnd";
  // Claude replaces the whole budget; Grok changes only the default for hooks without a timeout.
  const claudeBudget = sessionEnd && dialect === "claude" ? options.userSessionEndTimeoutMs : undefined;
  const grokDefault = sessionEnd && dialect === "grok" ? options.userSessionEndTimeoutMs : undefined;
  // A pack hook cannot raise Claude Code's budget on its own, but an explicit user budget applies to it too.
  const pluginSessionEnd = sessionEnd && dialect === "claude" && sourceKind === "library" && claudeBudget === undefined;
  const agentMax = claudeBudget ?? (pluginSessionEnd ? matched.defaultMs : matched?.maxMs);
  const maxMs = Math.min(agentMax ?? MAX_HOOK_TIMEOUT_MS, MAX_HOOK_TIMEOUT_MS);
  const maxFromAgent = agentMax !== undefined && agentMax <= MAX_HOOK_TIMEOUT_MS;
  const defaultMs = claudeBudget ?? grokDefault ?? matched?.defaultMs ?? (dialect === "claude"
    ? (kind === "prompt" ? 30_000 : agentHook ? 60_000 : 600_000)
    : DOCUMENTED[dialect].defaultMs);

  let requested: number;
  let fromHook = false;
  if (options.timeoutMs !== undefined) {
    if (typeof options.timeoutMs !== "number" || !Number.isFinite(options.timeoutMs) || options.timeoutMs <= 0) {
      throw new PackdeckError("timeoutMs must be a positive finite number", "INVALID_USAGE");
    }
    requested = Math.round(options.timeoutMs);
  } else if (options.timeoutSec !== undefined) {
    if (typeof options.timeoutSec !== "number" || !Number.isFinite(options.timeoutSec) || options.timeoutSec <= 0) {
      throw new PackdeckError("timeout must be a positive number of seconds", "INVALID_USAGE");
    }
    requested = Math.round(options.timeoutSec * 1000);
  } else if (typeof hookTimeoutSec === "number" && Number.isFinite(hookTimeoutSec) && hookTimeoutSec > 0) {
    requested = Math.round(hookTimeoutSec * 1000);
    fromHook = true;
  } else {
    requested = defaultMs;
  }

  // The Packdeck minimum applies only to explicit requests, not an agent's own default.
  const minMs = options.timeoutMs !== undefined || options.timeoutSec !== undefined || fromHook
    ? Math.min(MIN_HOOK_TIMEOUT_MS, maxMs)
    : 0;
  if (requested < minMs) {
    return {
      timeoutMs: minMs,
      maxMs,
      maxFromAgent,
      fromHook,
      warning: `Timeout ${requested}ms is below minimum; raised to ${minMs}ms.`,
    };
  }
  if (requested > maxMs) {
    const scope = pluginSessionEnd ? "plugin SessionEnd" : (matched?.event ?? event);
    const limit = formatHookTimeout(maxMs);
    const amount = requested > Number.MAX_SAFE_INTEGER ? `at least ${formatHookTimeout(Number.MAX_SAFE_INTEGER)}` : formatHookTimeout(requested);
    const maximum = maxFromAgent ? `${agentName(dialect)}'s ${limit} maximum for ${scope}` : `Packdeck's ${limit} test maximum`;
    const warning = `Timeout ${amount} exceeds ${maximum}; clamped to ${limit}.`;
    return { timeoutMs: maxMs, maxMs, maxFromAgent, fromHook, warning };
  }
  return { timeoutMs: requested, maxMs, maxFromAgent, fromHook };
}
