// Per-agent, per-event documented hook timeouts.
import { normalizeHookEvent } from "./dedupe.ts";
import { agentName } from "./harness-registry.ts";
import type { HookDialect } from "./hook-runner.ts";
import { PackdeckError } from "./store.ts";
import type { HookKind, HookRecord } from "./types.ts";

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

export function resolveTimeoutMs(
  hookTimeoutSec: number | undefined,
  options: {
    dialect: HookDialect;
    event: string;
    kind?: HookKind;
    agentHook?: boolean;
    sourceKind?: HookRecord["sourceKind"];
    timeoutSec?: number;
    timeoutMs?: number;
  },
): ResolvedHookTimeout {
  const { dialect, event, kind = "command", agentHook = false, sourceKind } = options;
  const matched = BY_EVENT[dialect].get(normalizeHookEvent(event));
  // Claude Code documents that timeouts on plugin-provided SessionEnd hooks do not raise its 1.5s budget;
  // Packdeck installs pack (library) hooks through a Claude Code plugin.
  const pluginSessionEnd = dialect === "claude" && matched?.event === "SessionEnd" && sourceKind === "library";
  const defaultMs = matched
    ? matched.defaultMs
    : dialect === "claude"
      ? (kind === "prompt" ? 30_000 : agentHook ? 60_000 : 600_000)
      : DOCUMENTED[dialect].defaultMs;
  const maxMs = pluginSessionEnd ? 1_500 : (matched?.maxMs ?? MAX_HOOK_TIMEOUT_MS);
  const maxFromAgent = pluginSessionEnd || matched?.maxMs !== undefined;

  let requested: number;
  let fromHook = false;
  if (options.timeoutMs !== undefined) {
    if (typeof options.timeoutMs !== "number" || !Number.isFinite(options.timeoutMs) || options.timeoutMs <= 0) {
      throw new PackdeckError("timeoutMs must be a positive finite number");
    }
    requested = Math.round(options.timeoutMs);
  } else if (options.timeoutSec !== undefined) {
    if (typeof options.timeoutSec !== "number" || !Number.isFinite(options.timeoutSec) || options.timeoutSec <= 0) {
      throw new PackdeckError("timeout must be a positive number of seconds");
    }
    requested = Math.round(options.timeoutSec * 1000);
  } else if (typeof hookTimeoutSec === "number" && Number.isFinite(hookTimeoutSec) && hookTimeoutSec > 0) {
    requested = Math.round(hookTimeoutSec * 1000);
    fromHook = true;
  } else {
    requested = defaultMs;
  }

  if (requested < MIN_HOOK_TIMEOUT_MS) {
    return {
      timeoutMs: MIN_HOOK_TIMEOUT_MS,
      maxMs,
      maxFromAgent,
      fromHook,
      warning: `Timeout ${requested}ms is below minimum; raised to ${MIN_HOOK_TIMEOUT_MS}ms.`,
    };
  }
  if (requested > maxMs) {
    const scope = pluginSessionEnd ? "plugin SessionEnd" : (matched?.event ?? event);
    const warning = maxFromAgent
      ? `Timeout ${formatHookTimeout(requested)} exceeds ${agentName(dialect)}'s ${formatHookTimeout(maxMs)} maximum for ${scope}; clamped to ${formatHookTimeout(maxMs)}.`
      : `Timeout ${formatHookTimeout(requested)} exceeds Packdeck's ${formatHookTimeout(maxMs)} test maximum; clamped to ${formatHookTimeout(maxMs)}.`;
    return { timeoutMs: maxMs, maxMs, maxFromAgent, fromHook, warning };
  }
  return { timeoutMs: requested, maxMs, maxFromAgent, fromHook };
}
