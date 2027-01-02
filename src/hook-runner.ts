import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import dns from "node:dns";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { agentName } from "./harness-registry.ts";
import { needsShellExecution, splitShellWords } from "./dedupe.ts";
import { quoteWindowsArgument } from "./engine.ts";
import {
  canonicalEventForDialect,
  codexJsonRefusal,
  codexPreToolUseUsesNested,
  codexUnmodeledControlRefusal,
  configuredFailClosed,
  defaultFailPolicy,
  documentedBlocking,
  documentedEvent,
  emptyStdoutFailsClosed,
  extractClaudeWorktreePath,
  failureFailsClosed,
  failureSettingCanBlock,
  HOOK_DIALECTS,
  ignoredFailureSettingWarning,
  inferHookDialect,
  isCodexModeledEvent,
  isCursorPermissionEvent,
  isHookDialect,
  isPascalCaseEvent,
  parseJsonObject,
  type HookDialect,
  type HookFailureConfig,
} from "./hook-blocking.ts";
import { isSensitiveEnvVar, publicHookRecord, REDACTED_HOOK_ENV_VALUE } from "./hook-env.ts";
import { readSessionEndTimeoutOverride, resolveTimeoutMs } from "./hook-timeouts.ts";
import { jobLauncher, launcherEnv, POWERSHELL_LIMITED, powershellLimitedNote } from "./windows-job.ts";
import { movesToRecordWhenOff } from "./hook-record-rule.ts";
import { detectHookPluginRoot, legacyHookRefOf, loadStashedHooks, noSuchHook, parseJsonOrJsonc, readStashedHooks, scanHooks, type StashedHooksReading } from "./hooks.ts";
import { classifyClaudeToolMatcher, HOOK_MATCHER_MAX } from "./hook-trigger-preview.ts";
import { DIFF_MAX_LINES, splitLines } from "./line-diff.ts";
import { expandV6 } from "./net-guard.ts";
import { entityAllowRoots, insideRoot, packFilesRoot, reachedThroughLink, resolvedPlace } from "./paths.ts";
import { CODEX_EVENTS, packParts, type ExecPart, type Inventory } from "./plugin-parts.ts";
import { removeTree } from "./remove-tree.ts";
import { resolveLinks } from "./resolve-links.ts";
import type { DiscoverOptions } from "./skills.ts";
import { loadEntityQuarantine, loadPacks, packageRunnersAllowed, PackdeckError, StopNotConfirmed } from "./store.ts";
import { parseTomlHooks, stashedTomlHookText } from "./toml-edit.ts";
import { atomicWrite } from "./transaction.ts";
import type { Homes, HookFailureAction, HookKind, HookRecord, StashedHookEntry } from "./types.ts";

export { isSensitiveEnvVar } from "./hook-env.ts";

const DESKTOP = agentName("cursor");

export { HOOK_DIALECTS, inferHookDialect, isHookDialect, type HookDialect };

export const MAX_HOOK_OUTPUT_BYTES = 256 * 1024;
const HARD_FLOOD_BYTES = 16 * 1024 * 1024;
const MAX_STDIN_BYTES = 512 * 1024;
const MAX_HOOK_CONFIG_BYTES = 1024 * 1024;
const MAX_DIFF_ENTRIES = 500;
const MAX_DIFF_FILE_BYTES = 64 * 1024;
const STOP_GRACE_MS = 500;
const STOP_CONFIRM_MS = 5_000;

const FORBIDDEN_HTTP_HEADERS = new Set([
  "content-length",
  "host",
  "transfer-encoding",
  "connection",
  "keep-alive",
  "proxy-connection",
  "upgrade",
  "te",
  "trailer",
]);

export type HookVerdictKind =
  | "allow"
  | "deny"
  | "ask"
  | "rewrite"
  | "inject"
  | "fail-open"
  | "fail-closed"
  | "invalid-json"
  | "dry-run"
  | "cancelled";

export interface HookVerdict {
  kind: HookVerdictKind;
  dialect: HookDialect;
  event: string;
  // Whether the agent documents that this answer blocks this event. A deny, fail-closed or invalid-json answer can be false.
  blocksAction: boolean;
  // Why a hook on this event, or this answer, does not block, or that it blocks only because the agent cannot use it.
  blockNote?: string;
  reason?: string;
  userMessage?: string;
  agentMessage?: string;
  updatedInput?: unknown;
  overwriteResult?: string;
  injectedContext?: string | unknown[];
  permissionOverrides?: string[];
  continue?: boolean;
  stopReason?: string;
  parsedJson?: Record<string, unknown> | null;
  parseError?: string;
  failPolicy: "fail-open" | "fail-closed";
}

export interface HookEventPreset {
  dialect: HookDialect;
  event: string;
  label: string;
  description: string;
  payload: Record<string, unknown>;
}

export interface HookEnvPreviewEntry {
  name: string;
  value: string;
  source: "host" | "hook-config" | "packdeck" | "opt-in" | "override";
  sensitive?: boolean;
  redacted?: boolean;
}

export interface HookExpansion {
  variable: string;
  value: string;
}

export interface HookHttpRequestPreview {
  method: "POST";
  url: string;
  host: string | null;
  headers: Record<string, string>;
  body: string;
  dryRun: boolean;
}

export interface HookScratchDiffEntry {
  path: string;
  status: "added" | "modified" | "deleted";
  kind: "file" | "directory" | "symlink";
  size?: number;
  symlinkTarget?: string;
  binary?: boolean;
  truncated?: boolean;
  diff?: string;
}

export interface HookScratchDiff {
  available: boolean;
  cwdMode: "scratch" | "custom";
  changes: HookScratchDiffEntry[];
  truncated: boolean;
  summary: string;
}

export interface HookTestOptions {
  dialect?: HookDialect;
  event?: string;
  preset?: string;
  stdinJson?: string;
  envOptIn?: string[];
  extraEnv?: Record<string, string>;
  cwd?: string;
  timeoutSec?: number;
  timeoutMs?: number;
  allowHttp?: boolean;
  baseEnv?: NodeJS.ProcessEnv;
}

export interface HookRunOptions extends HookTestOptions {
  confirmed?: boolean;
  previewHash?: string;
  signal?: AbortSignal;
  // Optional overrides for unit tests exercising containment stop timers without waiting seconds.
  stopGraceMs?: number;
  stopConfirmMs?: number;
}

export interface HookTestPreview {
  hook: HookRecord;
  runnable: boolean;
  refusedReason: string | null;
  kind: HookKind;
  dialect: HookDialect;
  availableDialects: readonly HookDialect[];
  event: string;
  availablePresets: Array<{ event: string; label: string; description: string }>;
  rawCommand: string | null;
  resolvedCommand: string | null;
  argv: string[];
  useShell: boolean;
  pluginRoot: string | null;
  expansions: HookExpansion[];
  scriptPath: string | null;
  scriptSha256: string | null;
  stdinJson: string;
  stdinValidJson: boolean;
  env: {
    kept: HookEnvPreviewEntry[];
    stripped: string[];
    optedIn: string[];
  };
  cwdMode: "scratch" | "custom";
  cwd: string;
  cwdWarning: string | null;
  timeoutMs: number;
  timeoutBaseMs: number;
  timeoutFromHook: boolean;
  timeoutMaxMs: number;
  timeoutMaxFromAgent: boolean;
  timeoutClamped: boolean;
  maxOutputBytes: number;
  httpRequest: HookHttpRequestPreview | null;
  warnings: string[];
  previewHash: string;
}

export type HookExpectation = "allow" | "deny";

export interface HookGuardrailInput {
  name: string;
  expect: HookExpectation;
  dialect?: HookDialect;
  event?: string;
  stdinJson?: string;
}

export interface HookGuardrail {
  id: string;
  hookId: string;
  hookKey: string;
  name: string;
  expect: HookExpectation;
  dialect: HookDialect;
  event: string;
  stdinJson: string;
}

export interface HookGuardrailReview {
  cases: Array<{ fixture: HookGuardrail; preview: HookTestPreview }>;
  previewHash: string;
}

export interface HookGuardrailResult {
  id: string;
  name: string;
  expect: HookExpectation;
  actual: HookVerdictKind;
  passed: boolean;
  blockNote?: string;
}

export interface HookTestResult {
  hookId: string;
  hookName: string;
  kind: HookKind;
  dialect: HookDialect;
  event: string;
  previewHash: string;
  command: string | null;
  argv: string[];
  useShell: boolean;
  cwdMode: "scratch" | "custom";
  cwd: string;
  cwdWarning: string | null;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  durationMs: number;
  timedOut: boolean;
  cancelled: boolean;
  outputLimitExceeded: boolean;
  verdict: HookVerdict;
  stdout: string;
  stderr: string;
  stdoutTruncated: boolean;
  stderrTruncated: boolean;
  stdoutTotalBytes: number;
  stderrTotalBytes: number;
  scratchDiff: HookScratchDiff;
  scratchCleanedUp: boolean;
  httpDryRun: boolean;
  httpRequest: HookHttpRequestPreview | null;
  httpStatus: number | null;
  warnings: string[];
}

const INTERPRETER_NAMES = new Set([
  "node",
  "nodejs",
  "bun",
  "python",
  "python3",
  "py",
  "ruby",
  "perl",
  "php",
  "sh",
  "bash",
  "dash",
  "zsh",
  "ksh",
  "pwsh",
  "powershell",
  "tsx",
  "ts-node",
]);

const ALWAYS_BLOCKED_ENV_PATTERNS: RegExp[] = [/^PACKDECK_JOB_/i];

const SENSITIVE_HEADER_PATTERNS: RegExp[] = [
  /^authorization$/i,
  /^proxy-authorization$/i,
  /^cookie$/i,
  /^set-cookie$/i,
  /api[-_]?key/i,
  /token/i,
  /secret/i,
  /password/i,
  /auth/i,
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function sha256Text(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function sha256Buffer(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function isSensitiveHeader(name: string): boolean {
  return SENSITIVE_HEADER_PATTERNS.some((pattern) => pattern.test(name.trim()));
}

function isAlwaysBlockedEnvVar(name: string): boolean {
  return ALWAYS_BLOCKED_ENV_PATTERNS.some((pattern) => pattern.test(name.trim()));
}

const CURSOR_POST_TOOL_MAP = new Map<string, string>([
  ["Bash", "Shell"],
  ["Edit", "Write"],
  ["MultiEdit", "Write"],
]);

const COPILOT_RUNTIME_TO_CLAUDE_TOOL = new Map<string, string>([
  ["bash", "Bash"],
  ["powershell", "Bash"],
  ["view", "Read"],
  ["create", "Write"],
  ["edit", "Edit"],
  ["str_replace_editor", "Edit"],
  ["apply_patch", "Edit"],
  ["grep", "Grep"],
  ["rg", "Grep"],
  ["glob", "Glob"],
  ["web_fetch", "WebFetch"],
  ["web_search", "WebSearch"],
  ["ask_user", "AskUserQuestion"],
  ["update_todo", "TodoWrite"],
  ["task", "Agent"],
  // GitHub's matcher table accepts literal Task as an alias, while Copilot reports Agent in tool_name.
  ["Task", "Agent"],
]);

const COPILOT_CLAUDE_TO_RUNTIME_TOOL = new Map<string, string>([
  ["Bash", "bash"],
  ["Read", "view"],
  ["Write", "create"],
  ["Edit", "edit"],
  ["MultiEdit", "edit"],
  ["Grep", "grep"],
  ["Glob", "glob"],
  ["WebFetch", "web_fetch"],
  ["WebSearch", "web_search"],
  ["AskUserQuestion", "ask_user"],
  ["TodoWrite", "update_todo"],
  ["Agent", "task"],
  ["Task", "task"],
]);

const ANTIGRAVITY_TOOL_MAP = new Map<string, string>([
  ["Bash", "run_command"],
  ["Edit", "edit_file"],
  ["MultiEdit", "edit_file"],
  ["Write", "write_file"],
  ["Read", "read_file"],
  ["Grep", "grep_search"],
  ["Glob", "find_by_name"],
  ["WebFetch", "read_url_content"],
  ["Task", "invoke_subagent"],
]);

const COPILOT_NOTIFICATION_TYPES = new Set([
  "shell_completed",
  "shell_detached_completed",
  "agent_completed",
  "agent_idle",
  "permission_prompt",
  "elicitation_dialog",
]);

const SESSION_START_SOURCES = new Set(["startup", "resume", "clear", "compact", "fork"]);
const COMPACT_TRIGGERS = new Set(["manual", "auto"]);
const CLAUDE_SESSION_END_REASONS = new Set(["clear", "resume", "logout", "prompt_input_exit", "other"]);
// Codex documents only "other" for SessionEnd.reason; Grok Build emits "shutdown" or "channel_closed".
const CODEX_SESSION_END_REASONS = new Set(["other"]);
const GROK_SESSION_END_REASONS = new Set(["shutdown", "channel_closed"]);

const CODEX_TOOL_ALIASES = new Map<string, string>([
  ["Edit", "apply_patch"],
  ["Write", "apply_patch"],
  ["Agent", "spawn_agent"],
]);

type MatcherCandidate = { value: string; endAnchored: boolean };

const MATCHER_MAX_DEPTH = 8;
const MATCHER_MAX_CANDIDATES = 64;
const ESCAPABLE_LITERAL_RE = /[.\\^$|()[\]{}*+?\-_,:\/]/;

// Extracts concrete literal strings named by a matcher without compiling or executing it as a RegExp.
// Reuses classifyClaudeToolMatcher for Claude Code's exact/list path so long plain lists are not truncated.
function matcherLiterals(matcher: string, options: { allowComma?: boolean } = {}): string[] {
  const trimmed = matcher.trim();
  if (!trimmed || trimmed === "*" || trimmed.length > HOOK_MATCHER_MAX) return [];
  if (options.allowComma) {
    const classified = classifyClaudeToolMatcher(trimmed);
    if (classified.kind === "wildcard") return [];
    if (classified.kind === "literal" || classified.kind === "list") {
      return classified.tokens.filter((part) => part && part !== "*");
    }
  }

  let pos = 0;

  const combine = (left: MatcherCandidate[], right: MatcherCandidate[]): MatcherCandidate[] => {
    const out: MatcherCandidate[] = [];
    for (const a of left) {
      if (a.endAnchored) continue;
      for (const b of right) {
        out.push({ value: a.value + b.value, endAnchored: b.endAnchored });
        if (out.length >= MATCHER_MAX_CANDIDATES) return out;
      }
    }
    return out;
  };

  // Advances to the next | or matching ) of the enclosing expression while respecting escapes,
  // character classes, and nested groups. Pass initialParens = 1 after already consuming an opening (.
  const skipRest = (initialParens = 0): { literals: MatcherCandidate[]; syntaxOk: boolean } => {
    let parens = initialParens;
    let inClass = false;
    while (pos < trimmed.length) {
      const ch = trimmed[pos];
      if (ch === "\\") {
        if (pos + 1 >= trimmed.length) return { literals: [], syntaxOk: false };
        pos += 2;
        continue;
      }
      if (inClass) {
        if (ch === "]") inClass = false;
        pos += 1;
        continue;
      }
      if (ch === "[") {
        inClass = true;
        pos += 1;
        continue;
      }
      if (ch === "(") {
        parens += 1;
        pos += 1;
        continue;
      }
      if (ch === ")") {
        if (parens === 0) return { literals: [], syntaxOk: true };
        parens -= 1;
        pos += 1;
        continue;
      }
      if (ch === "|" && parens === 0) return { literals: [], syntaxOk: true };
      pos += 1;
    }
    return { literals: [], syntaxOk: !inClass && parens === 0 };
  };

  const parseBranch = (
    depth: number,
    canStart: boolean,
  ): { literals: MatcherCandidate[]; syntaxOk: boolean } => {
    let supported = true;
    let values: MatcherCandidate[] = [{ value: "", endAnchored: false }];

    if (pos < trimmed.length && trimmed[pos] === "^") {
      if (!canStart) return skipRest();
      pos += 1;
    }

    let atomIndex = 0;
    while (pos < trimmed.length) {
      const ch = trimmed[pos];
      if (ch === "|" || ch === ")") break;
      if (!supported) return skipRest();

      let atomValues: MatcherCandidate[];
      if (ch === "$") {
        values = values.map((item) => ({ value: item.value, endAnchored: true }));
        pos += 1;
        atomIndex += 1;
        continue;
      }
      if (ch === "(") {
        pos += 1;
        if (trimmed[pos] === "?") {
          if (trimmed[pos + 1] !== ":") return skipRest(1);
          pos += 2;
        }
        const inner = parseExpr(depth + 1, canStart && atomIndex === 0);
        if (!inner.syntaxOk || trimmed[pos] !== ")") return { literals: [], syntaxOk: false };
        pos += 1;
        atomValues = inner.literals;
        if (atomValues.length === 0) supported = false;
      } else if (ch === "\\") {
        if (pos + 1 >= trimmed.length) return { literals: [], syntaxOk: false };
        const esc = trimmed[pos + 1];
        pos += 2;
        if (!ESCAPABLE_LITERAL_RE.test(esc)) return skipRest();
        atomValues = [{ value: esc, endAnchored: false }];
      } else if ("^[]{}*+? ".includes(ch)) {
        return skipRest();
      } else {
        // Keep bare dots (e.g. server.tool) because "." matches literal "."; the quantifier check below still drops ".*".
        atomValues = [{ value: ch, endAnchored: false }];
        pos += 1;
      }

      if (pos < trimmed.length && "*+?{".includes(trimmed[pos])) return skipRest();
      if (supported) {
        values = combine(values, atomValues);
        if (values.length === 0) supported = false;
      }
      atomIndex += 1;
    }

    return { literals: supported ? values : [], syntaxOk: true };
  };

  const parseExpr = (
    depth: number,
    canStart: boolean,
  ): { literals: MatcherCandidate[]; syntaxOk: boolean } => {
    if (depth > MATCHER_MAX_DEPTH) return { literals: [], syntaxOk: false };
    const collected: MatcherCandidate[] = [];
    const seen = new Set<string>();
    while (true) {
      const branch = parseBranch(depth, canStart);
      if (!branch.syntaxOk) return { literals: [], syntaxOk: false };
      for (const item of branch.literals) {
        if (depth > 0 && collected.length >= MATCHER_MAX_CANDIDATES) break;
        const key = `${item.endAnchored ? "1" : "0"}:${item.value}`;
        if (!seen.has(key)) {
          seen.add(key);
          collected.push(item);
        }
      }
      if (pos >= trimmed.length || trimmed[pos] === ")") {
        return { literals: collected, syntaxOk: true };
      }
      if (trimmed[pos] === "|") {
        pos += 1;
        continue;
      }
      return { literals: [], syntaxOk: false };
    }
  };

  const parsed = parseExpr(0, true);
  if (!parsed.syntaxOk || pos !== trimmed.length) return [];
  const out: string[] = [];
  const seenValues = new Set<string>();
  for (const { value } of parsed.literals) {
    if (!seenValues.has(value)) {
      seenValues.add(value);
      out.push(value);
    }
  }
  return out;
}

function pickMatcherValue(
  candidates: readonly string[],
  allowed: ReadonlySet<string>,
  fallback: string,
): string {
  return candidates.find((candidate) => allowed.has(candidate)) ?? fallback;
}

// Plugin-scoped subagent names contain a colon (e.g. my-plugin:reviewer).
function firstSubagentType(candidates: readonly string[]): string | undefined {
  return candidates.find((part) => /^[A-Za-z0-9_.:-]+$/.test(part));
}

function resolveToolCandidate(
  token: string,
  dialect: HookDialect,
  copilotPascal: boolean,
  cursorToolEvent: boolean,
): { toolName: string; argsTool: string; matchesCandidate: boolean } {
  if (cursorToolEvent) {
    const toolName = CURSOR_POST_TOOL_MAP.get(token) ?? token;
    return { toolName, argsTool: toolName, matchesCandidate: toolName === token };
  }
  if (dialect === "antigravity") {
    const toolName = ANTIGRAVITY_TOOL_MAP.get(token) ?? token;
    return { toolName, argsTool: toolName, matchesCandidate: toolName === token };
  }
  if (dialect === "copilot") {
    // GitHub Copilot sends Claude tool names for PascalCase events and runtime tool names for camelCase events,
    // while forwarding the underlying runtime tool's own argument schema in both forms. On PascalCase regexes,
    // literal Task still defers to a candidate matching the emitted Claude name (Agent).
    const runtimeTool = COPILOT_CLAUDE_TO_RUNTIME_TOOL.get(token) ?? token;
    const toolName = copilotPascal ? (COPILOT_RUNTIME_TO_CLAUDE_TOOL.get(token) ?? token) : runtimeTool;
    return { toolName, argsTool: runtimeTool, matchesCandidate: toolName === token };
  }
  // Codex takes Edit and Write as matchers for apply_patch and Agent as a matcher for spawn_agent.
  if (dialect === "codex") {
    const mapped = CODEX_TOOL_ALIASES.get(token);
    if (mapped) return { toolName: mapped, argsTool: mapped, matchesCandidate: true };
  }
  return { toolName: token, argsTool: token, matchesCandidate: true };
}

function inferToolFromMatcher(
  candidates: readonly string[],
  dialect: HookDialect,
  copilotPascal = false,
  cursorToolEvent = false,
): { toolName: string; argsTool: string } {
  const pattern = cursorToolEvent ? /^(?:MCP:)?[A-Za-z0-9_.-]+$/ : /^[A-Za-z0-9_.-]+$/;
  const valid = candidates.filter((part) => pattern.test(part));
  let first: { toolName: string; argsTool: string } | undefined;
  for (const token of valid) {
    const resolved = resolveToolCandidate(token, dialect, copilotPascal, cursorToolEvent);
    if (resolved.matchesCandidate) return { toolName: resolved.toolName, argsTool: resolved.argsTool };
    first ??= { toolName: resolved.toolName, argsTool: resolved.argsTool };
  }
  if (first) return first;
  if (cursorToolEvent) return { toolName: "Shell", argsTool: "Shell" };
  if (dialect === "antigravity") return { toolName: "run_command", argsTool: "run_command" };
  if (dialect === "copilot") {
    return { toolName: copilotPascal ? "Bash" : "bash", argsTool: "bash" };
  }
  return { toolName: "Bash", argsTool: "Bash" };
}

function toolInputFor(toolName: string, cwd: string, dialect: HookDialect): Record<string, unknown> {
  const lower = toolName.toLowerCase();
  if (dialect === "antigravity") {
    if (lower === "run_command") return { CommandLine: "echo hello" };
    if (lower === "write_file" || lower === "write_to_file") {
      return { Path: path.join(cwd, "sample.txt"), Content: "hello\n" };
    }
    if (lower === "edit_file" || lower === "replace_file_content") {
      return { Path: path.join(cwd, "sample.txt"), Target: "a", Replacement: "b" };
    }
    if (lower === "read_file" || lower === "view_file") {
      return { Path: path.join(cwd, "sample.txt") };
    }
    return { CommandLine: "echo hello" };
  }
  if (dialect === "copilot") {
    // Copilot CLI uses path/file_text/old_str/new_str for view/create/edit, command: "str_replace" for
    // str_replace_editor, and patch text for apply_patch, and forwards those arguments unchanged in tool_input.
    if (lower === "write" || lower === "create") {
      return { path: path.join(cwd, "sample.txt"), file_text: "hello\n" };
    }
    if (lower === "str_replace_editor") {
      return { command: "str_replace", path: path.join(cwd, "sample.txt"), old_str: "a", new_str: "b" };
    }
    if (lower === "edit" || lower === "multiedit") {
      return { path: path.join(cwd, "sample.txt"), old_str: "a", new_str: "b" };
    }
    if (lower === "read" || lower === "view") return { path: path.join(cwd, "sample.txt") };
    if (lower === "apply_patch") return { command: "*** Begin Patch\n*** End Patch" };
    return { command: "echo hello" };
  }
  if (lower === "write") return { file_path: path.join(cwd, "sample.txt"), content: "hello\n" };
  if (lower === "edit" || lower === "multiedit") {
    return { file_path: path.join(cwd, "sample.txt"), old_string: "a", new_string: "b" };
  }
  if (lower === "read") return { file_path: path.join(cwd, "sample.txt") };
  if (lower === "apply_patch") return { command: "*** Begin Patch\n*** End Patch" };
  return { command: "echo hello" };
}

// A Codex hook gets the text the model sees, or for an MCP tool the MCP call's result.
function codexToolResponse(toolName: string): unknown {
  return toolName.startsWith("mcp__") ? { content: [{ type: "text", text: "hello\n" }] } : "hello\n";
}

// The model, turn and permission fields https://learn.chatgpt.com/docs/hooks gives each Codex event. The page lists model
// among the common fields, but its SessionEnd example has none and Codex's released schema for SessionEnd refuses it.
// Codex adds agent_id and agent_type to other events only from a subagent's thread; this sample stands for the main one.
function codexTurnFields(event: string): Record<string, unknown> {
  if (event === "SessionEnd" || !CODEX_EVENTS.has(event)) return {};
  const model = { model: "gpt-6.1-terra" };
  const mode = { permission_mode: "default" };
  if (event === "SessionStart") return { ...model, ...mode };
  const turn = { ...model, turn_id: "packdeck-test-turn" };
  return ["PreModelRequest", "PostModelRequest", "PreCompact", "PostCompact"].includes(event) ? turn : { ...turn, ...mode };
}
export function buildHookStdinPreset(
  dialect: HookDialect,
  event: string,
  cwd: string,
  matcher = "",
): HookEventPreset {
  const canonicalEvent = canonicalEventForDialect(dialect, event);
  const copilotPascal = dialect === "copilot" && isPascalCaseEvent(canonicalEvent);
  // Scope Cursor's MCP:<tool_name> matching and tool renames to tool events so beforeMCPExecution keeps literal names.
  const cursorToolEvent = dialect === "cursor" && (
    canonicalEvent === "preToolUse"
    || canonicalEvent === "postToolUse"
    || canonicalEvent === "postToolUseFailure"
  );
  const allowComma = dialect === "claude";
  let cachedCandidates: string[] | undefined;
  const getCandidates = (): string[] => (cachedCandidates ??= matcher ? matcherLiterals(matcher, { allowComma }) : []);
  const resolveTool = () => {
    const { toolName, argsTool } = inferToolFromMatcher(getCandidates(), dialect, copilotPascal, cursorToolEvent);
    return { toolName, toolInput: toolInputFor(argsTool, cwd, dialect) };
  };

  if (dialect === "antigravity") {
    const common = {
      conversationId: "packdeck-test-conversation",
      workspacePaths: [cwd],
      transcriptPath: path.join(cwd, ".gemini", "antigravity", "transcript.jsonl"),
      artifactDirectoryPath: path.join(cwd, ".gemini", "antigravity", "artifacts"),
      modelName: "auto",
      lastUserInput: "Check the workspace files",
      hookEventName: canonicalEvent,
      cwd,
    };
    if (canonicalEvent === "PostToolUse") {
      const { toolName, toolInput } = resolveTool();
      return {
        dialect,
        event: canonicalEvent,
        label: "Antigravity PostToolUse",
        description: "After an Antigravity tool call completes",
        payload: { ...common, toolCall: { id: "toolu_packdeck_01", name: toolName, args: toolInput }, stepIdx: 1 },
      };
    }
    if (canonicalEvent === "SessionStart") {
      return {
        dialect,
        event: canonicalEvent,
        label: "Antigravity SessionStart",
        description: "When a new Antigravity conversation starts",
        payload: common,
      };
    }
    if (canonicalEvent === "PreInvocation") {
      return {
        dialect,
        event: canonicalEvent,
        label: "Antigravity PreInvocation",
        description: "Before an Antigravity model call",
        payload: { ...common, invocationNum: 0, initialNumSteps: 1 },
      };
    }
    if (canonicalEvent === "PostInvocation") {
      return {
        dialect,
        event: canonicalEvent,
        label: "Antigravity PostInvocation",
        description: "After an Antigravity model call and tool steps finish",
        payload: { ...common, invocationNum: 0, initialNumSteps: 2 },
      };
    }
    if (canonicalEvent === "Stop") {
      return {
        dialect,
        event: canonicalEvent,
        label: "Antigravity Stop",
        description: "When the Antigravity execution loop terminates",
        payload: {
          ...common,
          executionNum: 0,
          terminationReason: "NO_TOOL_CALL",
          error: "",
          fullyIdle: true,
          continuationActive: false,
        },
      };
    }
    const { toolName, toolInput } = resolveTool();
    return {
      dialect,
      event: canonicalEvent,
      label: `Antigravity ${canonicalEvent}`,
      description: "Before an Antigravity tool call runs",
      payload: { ...common, toolCall: { id: "toolu_packdeck_01", name: toolName, args: toolInput }, stepIdx: 1 },
    };
  }

  if (dialect === "cursor") {
    const common = {
      conversation_id: "packdeck-test-conversation",
      generation_id: "packdeck-test-generation",
      hook_event_name: canonicalEvent,
      workspace_roots: [cwd],
      cwd,
    };
    if (canonicalEvent === "preToolUse") {
      const { toolName, toolInput } = resolveTool();
      return {
        dialect,
        event: canonicalEvent,
        label: `${DESKTOP} preToolUse`,
        description: `Before a ${DESKTOP} tool call executes`,
        payload: {
          ...common,
          tool_name: toolName,
          tool_input: toolInput,
          tool_use_id: "toolu_packdeck_01",
        },
      };
    }
    if (canonicalEvent === "postToolUse") {
      const { toolName, toolInput } = resolveTool();
      return {
        dialect,
        event: canonicalEvent,
        label: `${DESKTOP} postToolUse`,
        description: `After a ${DESKTOP} tool call completes`,
        payload: {
          ...common,
          tool_name: toolName,
          tool_input: toolInput,
          // Cursor documents tool_output as a JSON-stringified result string rather than an object.
          tool_output: JSON.stringify({ exitCode: 0, stdout: "hello\n" }),
          tool_use_id: "toolu_packdeck_01",
          duration: 12,
        },
      };
    }
    if (canonicalEvent === "postToolUseFailure") {
      const { toolName, toolInput } = resolveTool();
      return {
        dialect,
        event: canonicalEvent,
        label: `${DESKTOP} postToolUseFailure`,
        description: `After a ${DESKTOP} tool call fails`,
        payload: {
          ...common,
          tool_name: toolName,
          tool_input: toolInput,
          tool_use_id: "toolu_packdeck_01",
          error_message: "Command exited with status 1",
          failure_type: "error",
          duration: 12,
          is_interrupt: false,
        },
      };
    }
    if (canonicalEvent === "subagentStart") {
      return {
        dialect,
        event: canonicalEvent,
        label: `${DESKTOP} subagentStart`,
        description: `Before ${DESKTOP} launches a subagent`,
        payload: {
          ...common,
          subagent_id: "agent-test-01",
          subagent_type: firstSubagentType(getCandidates()) ?? "generalPurpose",
          task: "Explore the workspace.",
        },
      };
    }
    if (canonicalEvent === "subagentStop") {
      return {
        dialect,
        event: canonicalEvent,
        label: `${DESKTOP} subagentStop`,
        description: `When a ${DESKTOP} subagent finishes`,
        payload: {
          ...common,
          subagent_type: firstSubagentType(getCandidates()) ?? "generalPurpose",
          status: "completed",
          task: "Explore the workspace.",
        },
      };
    }
    if (canonicalEvent === "afterShellExecution") {
      return {
        dialect,
        event: canonicalEvent,
        label: `${DESKTOP} afterShellExecution`,
        description: `After a ${DESKTOP} shell command completes`,
        payload: { ...common, command: "echo hello", output: "hello\n", duration: 12 },
      };
    }
    if (canonicalEvent === "beforeReadFile") {
      return {
        dialect,
        event: canonicalEvent,
        label: `${DESKTOP} beforeReadFile`,
        description: `Before ${DESKTOP} reads a file`,
        payload: { ...common, file_path: path.join(cwd, "sample.txt"), content: "hello\n" },
      };
    }
    if (canonicalEvent === "afterFileEdit") {
      return {
        dialect,
        event: canonicalEvent,
        label: `${DESKTOP} afterFileEdit`,
        description: `After ${DESKTOP} edits a file`,
        payload: {
          ...common,
          file_path: path.join(cwd, "sample.txt"),
          edits: [{ old_string: "a", new_string: "b" }],
        },
      };
    }
    if (canonicalEvent === "beforeMCPExecution") {
      const { toolName, toolInput } = resolveTool();
      return {
        dialect,
        event: canonicalEvent,
        label: `${DESKTOP} beforeMCPExecution`,
        description: `Before ${DESKTOP} calls an MCP tool`,
        payload: { ...common, tool_name: toolName, tool_input: toolInput },
      };
    }
    if (canonicalEvent === "beforeSubmitPrompt") {
      return {
        dialect,
        event: canonicalEvent,
        label: `${DESKTOP} beforeSubmitPrompt`,
        description: `Before submitting a prompt in ${DESKTOP}`,
        payload: { ...common, prompt: "Inspect the workspace." },
      };
    }
    if (canonicalEvent === "sessionEnd") {
      return {
        dialect,
        event: canonicalEvent,
        label: `${DESKTOP} sessionEnd`,
        description: `When a ${DESKTOP} session ends`,
        payload: {
          ...common,
          session_id: "packdeck-test-session",
          reason: "completed",
          duration_ms: 1200,
          is_background_agent: false,
          final_status: "completed",
        },
      };
    }
    if (canonicalEvent === "stop") {
      return {
        dialect,
        event: canonicalEvent,
        label: `${DESKTOP} stop`,
        description: `When a ${DESKTOP} agent run stops`,
        payload: { ...common, status: "completed" },
      };
    }
    return {
      dialect,
      event: canonicalEvent,
      label: `${DESKTOP} ${canonicalEvent}`,
      description: `Before ${DESKTOP} runs a shell command`,
      payload: { ...common, command: "echo hello" },
    };
  }

  if (dialect === "copilot") {
    // Deterministic constant keeps previewHash stable across repeated previews of the same hook.
    const timestampMs = 1700000000000;
    const timestampIso = new Date(timestampMs).toISOString();
    const sessionId = "packdeck-test-session";
    const transcriptPath = path.join(cwd, ".copilot-transcript.jsonl");
    const camelCommon = { sessionId, timestamp: timestampMs, cwd };
    const pascalCommon = { hook_event_name: canonicalEvent, session_id: sessionId, timestamp: timestampIso, cwd };
    const preset = (description: string, fields: Record<string, unknown>): HookEventPreset => ({
      dialect,
      event: canonicalEvent,
      label: `Copilot ${canonicalEvent}`,
      description: copilotPascal ? `${description}, with VS Code field names` : description,
      payload: { ...(copilotPascal ? pascalCommon : camelCommon), ...fields },
    });

    switch (canonicalEvent) {
      case "preToolUse":
      case "PreToolUse": {
        const { toolName, toolInput } = resolveTool();
        return preset(
          "Before GitHub Copilot CLI executes a tool",
          copilotPascal ? { tool_name: toolName, tool_input: toolInput } : { toolName, toolArgs: toolInput },
        );
      }
      case "permissionRequest":
      case "PermissionRequest": {
        const { toolName, toolInput } = resolveTool();
        return preset(
          "When GitHub Copilot CLI requests tool permission",
          copilotPascal ? { tool_name: toolName, tool_input: toolInput } : { toolName, toolInput },
        );
      }
      case "postToolUse":
      case "PostToolUse": {
        const { toolName, toolInput } = resolveTool();
        return preset(
          "After GitHub Copilot CLI finishes a tool call",
          copilotPascal
            ? { tool_name: toolName, tool_input: toolInput, tool_result: { result_type: "success", text_result_for_llm: "hello\n" } }
            : { toolName, toolArgs: toolInput, toolResult: { resultType: "success", textResultForLlm: "hello\n" } },
        );
      }
      case "postToolUseFailure":
      case "PostToolUseFailure": {
        const { toolName, toolInput } = resolveTool();
        return preset(
          "After a GitHub Copilot CLI tool call fails",
          copilotPascal
            ? { tool_name: toolName, tool_input: toolInput, error: "Command exited with status 1" }
            : { toolName, toolArgs: toolInput, error: "Command exited with status 1" },
        );
      }
      case "userPromptSubmitted":
      case "UserPromptSubmit":
        return preset("When a user submits a prompt in Copilot CLI", { prompt: "Inspect the workspace." });
      case "userPromptTransformed":
        return preset("After Copilot CLI transforms a submitted prompt for the model", {
          prompt: "Inspect the workspace.",
          transformedPrompt: "Inspect the workspace.",
        });
      case "sessionStart":
      case "SessionStart":
        return preset(
          "When a Copilot CLI session starts",
          copilotPascal
            ? { source: "new", initial_prompt: "Inspect the workspace." }
            : { source: "new", initialPrompt: "Inspect the workspace." },
        );
      case "sessionEnd":
      case "SessionEnd":
        return preset("When a Copilot CLI session ends", { reason: "complete" });
      case "agentStop":
      case "Stop":
        return preset(
          "When Copilot CLI finishes a turn",
          copilotPascal
            ? { transcript_path: transcriptPath, stop_reason: "end_turn", stop_hook_active: false }
            : { transcriptPath, stopReason: "end_turn", stop_hook_active: false },
        );
      case "subagentStart": {
        const agentNameVal = firstSubagentType(getCandidates()) ?? "explore";
        const agentDisplayVal = agentNameVal === "explore" ? "Explore" : agentNameVal;
        return preset("When Copilot CLI spawns a subagent", {
          transcriptPath,
          agentName: agentNameVal,
          agentDisplayName: agentDisplayVal,
          agentDescription: "Inspect the workspace.",
        });
      }
      case "subagentStop":
      case "SubagentStop":
        return preset(
          "When a Copilot CLI subagent finishes",
          copilotPascal
            ? {
                transcript_path: transcriptPath,
                agent_id: "agent-test-01",
                agent_type: "explore",
                agent_name: "explore",
                agent_display_name: "Explore",
                last_assistant_message: "Inspected the workspace files.",
                stop_reason: "end_turn",
              }
            : {
                transcriptPath,
                agentId: "agent-test-01",
                agentType: "explore",
                agentName: "explore",
                agentDisplayName: "Explore",
                response: "Inspected the workspace files.",
                stopReason: "end_turn",
              },
        );
      case "preCompact":
      case "PreCompact": {
        const trigger = pickMatcherValue(getCandidates(), COMPACT_TRIGGERS, "manual");
        return preset(
          "Before Copilot CLI compacts context",
          copilotPascal
            ? { transcript_path: transcriptPath, trigger, custom_instructions: "" }
            : { transcriptPath, trigger, customInstructions: "" },
        );
      }
      case "notification": {
        const notificationType = pickMatcherValue(getCandidates(), COPILOT_NOTIFICATION_TYPES, "agent_completed");
        return preset("When Copilot CLI emits a system notification", {
          hook_event_name: "Notification",
          message: "Task finished",
          title: "Agent completed",
          notification_type: notificationType,
        });
      }
      case "errorOccurred":
      case "ErrorOccurred":
        return preset(
          "When an error occurs during a Copilot CLI session",
          copilotPascal
            ? { error: { name: "Error", message: "Sample tool error" }, error_context: "tool_execution", recoverable: true }
            : { error: { name: "Error", message: "Sample tool error" }, errorContext: "tool_execution", recoverable: true },
        );
      default: {
        const { toolName, toolInput } = resolveTool();
        return preset(
          "Before GitHub Copilot CLI executes a tool",
          copilotPascal ? { tool_name: toolName, tool_input: toolInput } : { toolName, toolArgs: toolInput },
        );
      }
    }
  }

  // Claude Code, Grok Build, and Codex share the snake_case Claude-style hook envelope with harness-specific fields.
  const transcriptName = dialect === "codex"
    ? ".codex-transcript.jsonl"
    : dialect === "grok"
      ? ".grok-transcript.jsonl"
      : ".claude-transcript.jsonl";
  const common: Record<string, unknown> = {
    session_id: "packdeck-test-session",
    transcript_path: path.join(cwd, transcriptName),
    cwd,
    ...(dialect === "claude" ? { permission_mode: "default" } : {}),
    ...(dialect === "grok" ? { workspace_root: cwd } : {}),
    hook_event_name: canonicalEvent,
    ...(dialect === "codex" ? codexTurnFields(canonicalEvent) : {}),
  };
  const labelPrefix = dialect === "grok" ? agentName("grok") : dialect === "codex" ? "Codex" : "Claude Code";

  if (dialect === "codex") {
    if (canonicalEvent === "PreModelRequest") {
      return {
        dialect,
        event: canonicalEvent,
        label: `${labelPrefix} PreModelRequest`,
        description: `Before ${labelPrefix} sends a model request, including each retry`,
        payload: common,
      };
    }
    if (canonicalEvent === "PostModelRequest") {
      return {
        dialect,
        event: canonicalEvent,
        label: `${labelPrefix} PostModelRequest`,
        description: `After a ${labelPrefix} model request completes, fails or is cancelled`,
        payload: {
          ...common,
          status: "completed",
          error: null,
          // The page leaves the counts to Codex's generated schemas.
          token_usage: {
            input_tokens: 24763,
            cached_input_tokens: 24448,
            cache_write_input_tokens: 0,
            output_tokens: 122,
            reasoning_output_tokens: 64,
            total_tokens: 24885,
          },
        },
      };
    }
    if (canonicalEvent === "Interrupt") {
      return {
        dialect,
        event: canonicalEvent,
        label: `${labelPrefix} Interrupt`,
        description: `When a running ${labelPrefix} turn is interrupted`,
        payload: common,
      };
    }
  }

  if (canonicalEvent === "PostToolUse") {
    const { toolName, toolInput } = resolveTool();
    return {
      dialect,
      event: canonicalEvent,
      label: `${labelPrefix} PostToolUse`,
      description: `After a ${labelPrefix} tool call completes`,
      payload: {
        ...common,
        tool_name: toolName,
        ...(dialect === "grok" ? { toolName } : {}),
        tool_use_id: "toolu_packdeck_01",
        tool_input: toolInput,
        tool_response: dialect === "codex" ? codexToolResponse(toolName) : { stdout: "hello\n", stderr: "", exit_code: 0 },
      },
    };
  }
  if (canonicalEvent === "PostToolUseFailure") {
    const { toolName, toolInput } = resolveTool();
    return {
      dialect,
      event: canonicalEvent,
      label: `${labelPrefix} PostToolUseFailure`,
      description: `After a ${labelPrefix} tool call fails`,
      payload: {
        ...common,
        tool_name: toolName,
        ...(dialect === "grok" ? { toolName } : {}),
        tool_use_id: "toolu_packdeck_01",
        tool_input: toolInput,
        error: "Command exited with status 1",
        is_interrupt: false,
      },
    };
  }
  if (canonicalEvent === "UserPromptSubmit") {
    return {
      dialect,
      event: canonicalEvent,
      label: `${labelPrefix} UserPromptSubmit`,
      description: `When a prompt is submitted to ${labelPrefix}`,
      payload: { ...common, prompt: "Summarize the files in this workspace." },
    };
  }
  if (canonicalEvent === "SessionStart") {
    return {
      dialect,
      event: canonicalEvent,
      label: `${labelPrefix} SessionStart`,
      description: `When a ${labelPrefix} session starts`,
      payload: { ...common, source: pickMatcherValue(getCandidates(), SESSION_START_SOURCES, "startup") },
    };
  }
  if (canonicalEvent === "SessionEnd") {
    const reasons = dialect === "codex"
      ? CODEX_SESSION_END_REASONS
      : dialect === "grok"
        ? GROK_SESSION_END_REASONS
        : CLAUDE_SESSION_END_REASONS;
    const fallbackReason = dialect === "grok" ? "shutdown" : "other";
    return {
      dialect,
      event: canonicalEvent,
      label: `${labelPrefix} SessionEnd`,
      description: `When a ${labelPrefix} session ends`,
      payload: { ...common, reason: pickMatcherValue(getCandidates(), reasons, fallbackReason) },
    };
  }
  if (canonicalEvent === "Stop") {
    return {
      dialect,
      event: canonicalEvent,
      label: `${labelPrefix} Stop`,
      description: `When ${labelPrefix} finishes responding`,
      payload: { ...common, stop_hook_active: false, ...(dialect === "codex" ? { last_assistant_message: "The files are summarized." } : {}) },
    };
  }
  if (canonicalEvent === "SubagentStart") {
    const agentType = firstSubagentType(getCandidates())
      ?? (dialect === "codex" ? "worker" : "general-purpose");
    return {
      dialect,
      event: canonicalEvent,
      label: `${labelPrefix} SubagentStart`,
      description: `When ${labelPrefix} launches a subagent`,
      payload: dialect === "grok"
        ? { ...common, subagentId: "agent-test-01", subagentType: agentType }
        : { ...common, agent_id: "agent-test-01", agent_type: agentType },
    };
  }
  if (canonicalEvent === "SubagentStop" || (dialect === "grok" && canonicalEvent === "SubagentEnd")) {
    const agentType = firstSubagentType(getCandidates())
      ?? (dialect === "codex" ? "worker" : "general-purpose");
    return {
      dialect,
      event: canonicalEvent,
      label: `${labelPrefix} ${canonicalEvent}`,
      description: `When a ${labelPrefix} subagent finishes`,
      payload: dialect === "codex"
        ? {
            ...common,
            agent_id: "agent-test-01",
            agent_type: agentType,
            agent_transcript_path: path.join(cwd, ".codex-subagent-transcript.jsonl"),
            stop_hook_active: false,
            last_assistant_message: "The files are summarized.",
          }
        : dialect === "grok"
          ? {
              ...common,
              hook_event_name: "SubagentStop",
              phase: "gate",
              subagentId: "agent-test-01",
              subagentType: agentType,
              stopHookActive: false,
            }
          : { ...common, agent_id: "agent-test-01", agent_type: agentType, stop_hook_active: false },
    };
  }
  if (canonicalEvent === "PermissionRequest") {
    const { toolName, toolInput } = resolveTool();
    return {
      dialect,
      event: canonicalEvent,
      label: `${labelPrefix} PermissionRequest`,
      description: `When ${labelPrefix} requests tool permission`,
      payload: {
        ...common,
        tool_name: toolName,
        ...(dialect === "grok" ? { toolName } : {}),
        // Codex gives its reason for asking with shell commands only.
        tool_input: dialect === "codex" && toolName === "Bash" ? { ...toolInput, description: "Print a greeting" } : toolInput,
      },
    };
  }
  if (canonicalEvent === "PreCompact" || canonicalEvent === "PostCompact") {
    const compactValue = pickMatcherValue(getCandidates(), COMPACT_TRIGGERS, "manual");
    return {
      dialect,
      event: canonicalEvent,
      label: `${labelPrefix} ${canonicalEvent}`,
      description: `Around context compaction in ${labelPrefix}`,
      payload: dialect === "grok"
        ? { ...common, source: compactValue }
        : {
            ...common,
            trigger: compactValue,
            ...(dialect === "codex" ? {} : { custom_instructions: "" }),
          },
    };
  }
  if (canonicalEvent === "Notification") {
    return {
      dialect,
      event: canonicalEvent,
      label: `${labelPrefix} Notification`,
      description: `When ${labelPrefix} emits a notification`,
      payload: { ...common, message: "Task finished", notification_type: "idle_prompt" },
    };
  }
  const { toolName, toolInput } = resolveTool();
  return {
    dialect,
    event: canonicalEvent,
    label: `${labelPrefix} ${canonicalEvent}`,
    description: `Before a ${labelPrefix} tool call executes`,
    payload: {
      ...common,
      tool_name: toolName,
      ...(dialect === "grok" ? { toolName } : {}),
      tool_use_id: "toolu_packdeck_01",
      tool_input: toolInput,
    },
  };
}

const DIALECT_PRESET_EVENTS: Record<HookDialect, string[]> = {
  claude: [
    "PreToolUse",
    "PostToolUse",
    "PostToolUseFailure",
    "UserPromptSubmit",
    "SessionStart",
    "SessionEnd",
    "Stop",
    "PermissionRequest",
    "SubagentStart",
    "SubagentStop",
    "PreCompact",
    "Notification",
  ],
  grok: [
    "PreToolUse",
    "PostToolUse",
    "UserPromptSubmit",
    "SessionStart",
    "SessionEnd",
    "Stop",
    "SubagentStart",
    "SubagentStop",
    "Notification",
  ],
  antigravity: [
    "PreToolUse",
    "PostToolUse",
    "SessionStart",
    "PreInvocation",
    "PostInvocation",
    "Stop",
  ],
  codex: [...CODEX_EVENTS],
  cursor: [
    "beforeShellExecution",
    "afterShellExecution",
    "preToolUse",
    "postToolUse",
    "postToolUseFailure",
    "beforeReadFile",
    "afterFileEdit",
    "beforeMCPExecution",
    "beforeSubmitPrompt",
    "subagentStart",
    "subagentStop",
    "stop",
    "sessionEnd",
  ],
  copilot: [
    "preToolUse",
    "PreToolUse",
    "permissionRequest",
    "PermissionRequest",
    "postToolUse",
    "PostToolUse",
    "postToolUseFailure",
    "PostToolUseFailure",
    "userPromptSubmitted",
    "UserPromptSubmit",
    "userPromptTransformed",
    "sessionStart",
    "SessionStart",
    "sessionEnd",
    "SessionEnd",
    "agentStop",
    "Stop",
    "subagentStart",
    "subagentStop",
    "SubagentStop",
    "preCompact",
    "PreCompact",
    "notification",
    "errorOccurred",
    "ErrorOccurred",
  ],
};

export function scrubHookEnv(
  baseEnv: NodeJS.ProcessEnv,
  options: {
    envOptIn?: string[];
    hookEnv?: Record<string, string>;
    extraEnv?: Record<string, string>;
    pluginRoot?: string | null;
    cwd?: string;
  } = {},
): {
  childEnv: NodeJS.ProcessEnv;
  kept: HookEnvPreviewEntry[];
  stripped: string[];
  optedIn: string[];
} {
  const optInRequested = new Set(
    (options.envOptIn ?? []).map((name) => name.trim()).filter(Boolean),
  );
  const optInUpper = new Set([...optInRequested].map((name) => name.toUpperCase()));
  const childEnv: NodeJS.ProcessEnv = {};
  const keptMap = new Map<string, HookEnvPreviewEntry>();
  const stripped: string[] = [];
  const optedIn: string[] = [];

  for (const key of Object.keys(baseEnv).sort()) {
    const val = baseEnv[key];
    if (val === undefined) continue;
    if (isAlwaysBlockedEnvVar(key)) {
      stripped.push(key);
      continue;
    }
    const sensitive = isSensitiveEnvVar(key);
    if (sensitive) {
      const matchedOptIn = process.platform === "win32"
        ? optInUpper.has(key.toUpperCase())
        : optInRequested.has(key);
      if (matchedOptIn) {
        childEnv[key] = val;
        optedIn.push(key);
        keptMap.set(key, {
          name: key,
          value: "[redacted: opted-in host env]",
          source: "opt-in",
          sensitive: true,
          redacted: true,
        });
      } else {
        stripped.push(key);
      }
      continue;
    }
    childEnv[key] = val;
    keptMap.set(key, { name: key, value: val, source: "host" });
  }

  // Packdeck injects plugin root variables when the hook belongs to a plugin root, plus a test marker.
  if (options.pluginRoot) {
    for (const varName of ["CLAUDE_PLUGIN_ROOT", "PLUGIN_ROOT", "GROK_PLUGIN_ROOT", "CURSOR_PLUGIN_ROOT"]) {
      childEnv[varName] = options.pluginRoot;
      keptMap.set(varName, { name: varName, value: options.pluginRoot, source: "packdeck" });
    }
  }
  childEnv.PACKDECK_HOOK_TEST = "1";
  keptMap.set("PACKDECK_HOOK_TEST", { name: "PACKDECK_HOOK_TEST", value: "1", source: "packdeck" });

  if (options.cwd) {
    childEnv.PWD = options.cwd;
    keptMap.set("PWD", { name: "PWD", value: options.cwd, source: "packdeck" });
  }

  if (options.hookEnv) {
    for (const [key, val] of Object.entries(options.hookEnv).sort(([a], [b]) => a.localeCompare(b))) {
      if (isAlwaysBlockedEnvVar(key)) continue;
      const sensitive = isSensitiveEnvVar(key);
      childEnv[key] = val;
      keptMap.set(key, {
        name: key,
        value: sensitive ? REDACTED_HOOK_ENV_VALUE : val,
        source: "hook-config",
        ...(sensitive ? { sensitive: true, redacted: true } : {}),
      });
    }
  }

  if (options.extraEnv) {
    for (const [key, val] of Object.entries(options.extraEnv).sort(([a], [b]) => a.localeCompare(b))) {
      if (!key.trim() || isAlwaysBlockedEnvVar(key)) continue;
      const sensitive = isSensitiveEnvVar(key);
      childEnv[key] = val;
      keptMap.set(key, {
        name: key,
        value: sensitive ? "[redacted: override env]" : val,
        source: "override",
        ...(sensitive ? { sensitive: true, redacted: true } : {}),
      });
    }
  }

  const kept = [...keptMap.values()].sort((a, b) => a.name.localeCompare(b.name));
  stripped.sort();
  optedIn.sort();
  return { childEnv, kept, stripped, optedIn };
}

export function expandPluginRootTokens(
  text: string,
  pluginRoot: string | null,
  userHome?: string,
): { expanded: string; expansions: HookExpansion[] } {
  const seen = new Map<string, string>();
  let out = text;
  if (pluginRoot) {
    const patterns: Array<{ variable: string; regex: RegExp }> = [
      { variable: "${CLAUDE_PLUGIN_ROOT}", regex: /\$\{CLAUDE_PLUGIN_ROOT\}/g },
      { variable: "$CLAUDE_PLUGIN_ROOT", regex: /\$CLAUDE_PLUGIN_ROOT(?![A-Za-z0-9_])/g },
      { variable: "${GROK_PLUGIN_ROOT}", regex: /\$\{GROK_PLUGIN_ROOT\}/g },
      { variable: "$GROK_PLUGIN_ROOT", regex: /\$GROK_PLUGIN_ROOT(?![A-Za-z0-9_])/g },
      { variable: "${CURSOR_PLUGIN_ROOT}", regex: /\$\{CURSOR_PLUGIN_ROOT\}/g },
      { variable: "$CURSOR_PLUGIN_ROOT", regex: /\$CURSOR_PLUGIN_ROOT(?![A-Za-z0-9_])/g },
      { variable: "${PLUGIN_ROOT}", regex: /\$\{PLUGIN_ROOT\}/g },
      { variable: "$PLUGIN_ROOT", regex: /\$PLUGIN_ROOT(?![A-Za-z0-9_])/g },
    ];
    for (const { variable, regex } of patterns) {
      if (regex.test(out)) {
        seen.set(variable, pluginRoot);
        out = out.replace(regex, () => pluginRoot);
      }
    }
  }
  if (userHome && /^~(?:[\\/]|$)/.test(out)) {
    seen.set("~", userHome);
    out = userHome + out.slice(1);
  }
  const expansions: HookExpansion[] = [...seen.entries()].map(([variable, value]) => ({ variable, value }));
  return { expanded: out, expansions };
}

function findLibraryPart(home: string, hook: HookRecord): { part: ExecPart; root: string } | null {
  if (hook.sourceKind !== "library") return null;
  const pack = loadPacks(home).find((item) => item.id === hook.packId);
  if (!pack) return null;
  const filesRoot = packFilesRoot(home, pack.id);
  const inventory: Inventory = new Map();
  const allowPackageRunners = packageRunnersAllowed(home);
  for (const parts of packParts(filesRoot, pack, inventory, { allowPackageRunners })) {
    const found = parts.hooks.find((item) => item.id === (hook.partId ?? hook.id));
    if (found) return { part: found, root: parts.root };
  }
  return null;
}

function formatCommandDisplay(argv: string[]): string {
  return argv
    .map((word) => (word === "" || /[\s"'\\$`|&;<>()[\]*?]/.test(word) ? JSON.stringify(word) : word))
    .join(" ");
}

// Under Electron (desktop main or headless --cli) process.execPath is the Packdeck binary, not Node.
export function standaloneJsRuntime(
  versions: NodeJS.ProcessVersions = process.versions,
  execPath: string = process.execPath,
): string {
  return versions.electron ? "node" : execPath;
}

export function resolveStandaloneScriptArgv(scriptPath: string, platform: NodeJS.Platform = process.platform): string[] {
  const ext = path.extname(scriptPath).toLowerCase();
  if (platform === "win32") {
    if (ext === ".ps1") return ["powershell.exe", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", scriptPath];
    // .cmd/.bat scripts are wrapped with cmd.exe /d /s /c by buildWindowsJobCommandLine so quoting happens in one place.
    if (ext === ".cmd" || ext === ".bat") return [scriptPath];
    if (ext === ".py") return ["python", scriptPath];
    if (ext === ".js" || ext === ".mjs" || ext === ".cjs") return [standaloneJsRuntime(), scriptPath];
    if (ext === ".sh" || ext === ".bash") return ["sh", scriptPath];
    return [scriptPath];
  }
  let executable = false;
  try {
    executable = (fs.statSync(scriptPath).mode & 0o111) !== 0;
  } catch {
    executable = false;
  }
  if (executable) return [scriptPath];
  if (ext === ".sh" || ext === ".bash") return ["/bin/sh", scriptPath];
  if (ext === ".zsh") return ["zsh", scriptPath];
  if (ext === ".py") return ["python3", scriptPath];
  if (ext === ".js" || ext === ".mjs" || ext === ".cjs") return [standaloneJsRuntime(), scriptPath];
  if (ext === ".ps1") return ["pwsh", "-NoProfile", "-File", scriptPath];
  return [scriptPath];
}

function resolveRelativeArgv(tokens: string[], baseDir: string, userHome?: string): { argv: string[]; scriptPath: string | null; expansions: HookExpansion[] } {
  const expansions: HookExpansion[] = [];
  const argv = [...tokens];
  if (argv.length === 0) return { argv, scriptPath: null, expansions };

  if (userHome && /^~(?:[\\/]|$)/.test(argv[0])) {
    argv[0] = userHome + argv[0].slice(1);
    expansions.push({ variable: "~", value: userHome });
  }
  if (!path.isAbsolute(argv[0]) && (argv[0].startsWith("./") || argv[0].startsWith("../") || argv[0].includes("/") || argv[0].includes("\\"))) {
    argv[0] = path.resolve(baseDir, argv[0]);
  }

  let scriptPath: string | null = null;
  const firstBase = path.basename(argv[0]).replace(/\.(?:exe|cmd|bat|com)$/i, "").toLowerCase();
  if (INTERPRETER_NAMES.has(firstBase)) {
    for (let i = 1; i < argv.length; i += 1) {
      const arg = argv[i];
      if (!arg) continue;
      if (arg === "-c" || arg === "-e" || arg === "--eval" || arg === "-Command") break;
      if (arg.startsWith("-")) {
        if ((arg === "-File" || arg === "-f") && argv[i + 1]) {
          i += 1;
        } else if ((arg === "-m" || arg === "-r" || arg === "--require" || arg === "--import") && argv[i + 1]) {
          i += 1;
          continue;
        } else {
          continue;
        }
      }
      const candidate = argv[i];
      if (!candidate) break;
      const expandedHome = userHome && /^~(?:[\\/]|$)/.test(candidate) ? userHome + candidate.slice(1) : candidate;
      const resolved = path.isAbsolute(expandedHome) ? expandedHome : path.resolve(baseDir, expandedHome);
      let isFile = false;
      try {
        isFile = fs.statSync(resolved).isFile();
      } catch {
        isFile = false;
      }
      if (isFile) {
        argv[i] = resolved;
        scriptPath = resolved;
        if (expandedHome !== candidate && userHome) expansions.push({ variable: "~", value: userHome });
      }
      break;
    }
  } else if (path.isAbsolute(argv[0])) {
    try {
      if (fs.statSync(argv[0]).isFile()) scriptPath = argv[0];
    } catch {
      // Missing or unreadable target is handled when executing.
    }
  }

  return { argv, scriptPath, expansions };
}

function expandAllowRoots(roots: string[]): string[] {
  const out = new Set<string>();
  for (const root of roots) {
    const resolved = path.resolve(root);
    out.add(resolved);
    try {
      out.add(resolveLinks(resolved));
    } catch {
      // Root may not exist yet; keep the resolved path.
    }
  }
  return [...out];
}

function extractStringHeaders(target: Record<string, unknown>): Record<string, string> {
  const rawHeaders = isRecord(target.headers) ? target.headers : isRecord(target.http_headers) ? target.http_headers : null;
  if (!rawHeaders) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(rawHeaders)) {
    if (typeof v === "string") out[k] = v;
  }
  return out;
}

function filterHookHttpHeaders(rawHeaders: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  const seenLower = new Map<string, string>();
  for (const [k, v] of Object.entries(rawHeaders)) {
    const lower = k.toLowerCase();
    if (!k.trim() || FORBIDDEN_HTTP_HEADERS.has(lower) || /[\r\n\0]/.test(k) || /[\r\n\0]/.test(v)) continue;
    const prevKey = seenLower.get(lower);
    if (prevKey) delete out[prevKey];
    seenLower.set(lower, k);
    out[k] = v;
  }
  return out;
}

function buildLiveHttpHeaders(
  hookHeaders: Record<string, string>,
  defaults: Record<string, string>,
  forced: Record<string, string>,
): Record<string, string> {
  const out: Record<string, string> = {};
  const seenLower = new Map<string, string>();
  const setCaseInsensitive = (key: string, value: string) => {
    const lower = key.toLowerCase();
    const prevKey = seenLower.get(lower);
    if (prevKey) delete out[prevKey];
    seenLower.set(lower, key);
    out[key] = value;
  };
  for (const [k, v] of Object.entries(defaults)) setCaseInsensitive(k, v);
  for (const [k, v] of Object.entries(filterHookHttpHeaders(hookHeaders))) setCaseInsensitive(k, v);
  for (const [k, v] of Object.entries(forced)) setCaseInsensitive(k, v);
  return out;
}

function readHttpHeadersFromSource(homes: Homes, home: string, hook: HookRecord): Record<string, string> {
  if (hook.kind !== "http") return {};
  if (hook.stashed) {
    const entry = loadStashedHooks(home).find((item) => item.id === hook.id);
    if (isRecord(entry?.entryJson)) return extractStringHeaders(entry.entryJson);
    const tomlText = entry ? stashedTomlHookText(entry) : null;
    if (tomlText) {
      const parsedToml = parseTomlHooks(tomlText);
      const match = parsedToml.find((item) => item.url === hook.url) ?? parsedToml[0];
      return match?.headers ? { ...match.headers } : {};
    }
    return {};
  }
  if (!hook.sourceFile) return {};
  const allowRoots = expandAllowRoots([
    ...entityAllowRoots(homes),
    path.join(home, "disabled"),
    ...(homes.grokSystem ? [homes.grokSystem] : []),
  ]);
  let text: string;
  try {
    const real = resolveLinks(hook.sourceFile);
    if (!insideRoot(real, allowRoots)) return {};
    const stat = fs.statSync(real);
    if (!stat.isFile() || stat.size > MAX_HOOK_CONFIG_BYTES) return {};
    text = fs.readFileSync(real, "utf8");
  } catch {
    return {};
  }

  const isToml = hook.storage === "inline-toml"
    || hook.storage === "policy"
    || hook.sourceFile.toLowerCase().endsWith(".toml");
  if (isToml) {
    const allToml = parseTomlHooks(text);
    const parsedToml = hook.rootId === "codex"
      ? allToml.filter((item) => item.style === "grok-event-table")
      : allToml;
    const rawEvent = hook.rawEvent ?? hook.event;
    const match = parsedToml.find(
      (item) => item.event === rawEvent
        && item.groupIndex === (hook.groupIndex ?? 0)
        && item.hookIndex === (hook.hookIndex ?? 0)
        && (!hook.url || item.url === hook.url),
    ) ?? parsedToml.find((item) => item.event === rawEvent && item.url === hook.url);
    return match?.headers ? { ...match.headers } : {};
  }

  const parsed = parseJsonOrJsonc(text);
  if (!parsed || !isRecord(parsed.value)) return {};
  const doc = parsed.value;
  const container = hook.groupName && isRecord(doc[hook.groupName])
    ? doc[hook.groupName] as Record<string, unknown>
    : isRecord(doc.hooks)
      ? doc.hooks
      : null;
  if (!container) return {};
  const list = container[hook.rawEvent ?? hook.event];
  if (!Array.isArray(list)) return {};
  const group = list[hook.groupIndex ?? 0];
  if (!isRecord(group)) return {};
  const target = hook.flatEntry
    ? group
    : Array.isArray(group.hooks)
      ? group.hooks[hook.hookIndex ?? 0]
      : null;
  if (!isRecord(target)) return {};
  return extractStringHeaders(target);
}

function expandHomeDir(value: string, userHome: string): string {
  return /^~(?:[\\/]|$)/.test(value) ? userHome + value.slice(1) : value;
}

function resolvePreviewInternal(
  homes: Homes,
  home: string,
  id: string,
  options: HookTestOptions = {},
  stash = readStashedHooks(home),
): {
  preview: HookTestPreview;
  childEnv: NodeJS.ProcessEnv;
  rawHttpHeaders: Record<string, string>;
  scriptBytesSha256: string | null;
  part: ExecPart | null;
  hooks: HookRecord[];
  rawHook: HookRecord;
} {
  if (typeof id !== "string" || !id.trim()) {
    throw new PackdeckError("hook test requires a hook id", "INVALID_USAGE");
  }
  if (options.envOptIn !== undefined && (!Array.isArray(options.envOptIn) || !options.envOptIn.every((item) => typeof item === "string"))) {
    throw new PackdeckError("envOptIn must be an array of environment variable names", "INVALID_USAGE");
  }
  if (options.extraEnv !== undefined && (!isRecord(options.extraEnv) || !Object.values(options.extraEnv).every((v) => typeof v === "string"))) {
    throw new PackdeckError("extraEnv must be an object of string values", "INVALID_USAGE");
  }
  const hooks = scanHooks(homes, home, { stash });
  const hook = hooks.find((item) => item.id === id);
  if (!hook) throw noSuchHook(home, id, [], stash);

  const dialect: HookDialect = options.dialect !== undefined
    ? (isHookDialect(options.dialect) ? options.dialect : (() => { throw new PackdeckError(`unsupported hook dialect "${String(options.dialect)}"; expected ${HOOK_DIALECTS.join(", ")}`, "INVALID_USAGE"); })())
    : inferHookDialect(hook);

  const userHome = homes.userHome ?? os.homedir();
  const warnings: string[] = [];
  const baseEnv = options.baseEnv ?? process.env;

  let cwdMode: "scratch" | "custom" = "scratch";
  let previewCwd = path.join(home, "tmp", "hook-test-<uuid>");
  let cwdWarning: string | null = null;
  if (options.cwd !== undefined && options.cwd.trim() !== "") {
    const resolvedCwd = path.resolve(expandHomeDir(options.cwd.trim(), userHome));
    let stat: fs.Stats;
    try {
      stat = fs.statSync(resolvedCwd);
    } catch {
      throw new PackdeckError(`selected working directory does not exist: ${resolvedCwd}`, "NOT_FOUND");
    }
    if (!stat.isDirectory()) {
      throw new PackdeckError(`selected working directory is not a folder: ${resolvedCwd}`, "INVALID_USAGE");
    }
    cwdMode = "custom";
    previewCwd = resolvedCwd;
    cwdWarning = `Running in your selected folder (${resolvedCwd}) instead of a disposable scratch workspace. Files in that folder can be read, modified, or deleted by the hook script.`;
    warnings.push(cwdWarning);
  }

  const libraryFound = findLibraryPart(home, hook);
  const part = libraryFound?.part ?? null;
  const pluginRoot = libraryFound?.root ?? detectHookPluginRoot(hook);

  const rawEventInput = options.event ?? options.preset ?? hook.rawEvent ?? hook.event;
  const event = canonicalEventForDialect(dialect, rawEventInput);
  const presetObj = buildHookStdinPreset(dialect, event, previewCwd, hook.matcher);
  const availablePresets = DIALECT_PRESET_EVENTS[dialect].map((ev) => {
    const p = buildHookStdinPreset(dialect, ev, previewCwd);
    return { event: p.event, label: p.label, description: p.description };
  });

  const stdinJson = options.stdinJson !== undefined
    ? options.stdinJson
    : `${JSON.stringify(presetObj.payload, null, 2)}\n`;
  if (Buffer.byteLength(stdinJson, "utf8") > MAX_STDIN_BYTES) {
    throw new PackdeckError(`stdin JSON payload exceeds the ${MAX_STDIN_BYTES / 1024} KiB limit`, "INVALID_USAGE");
  }
  let stdinValidJson = true;
  try {
    JSON.parse(stdinJson);
  } catch {
    stdinValidJson = false;
    warnings.push("stdin payload is not valid JSON; the hook will receive these raw bytes as-is.");
  }

  const hookTimeout = hook.timeout ?? (typeof part?.entry.timeout === "number" ? part.entry.timeout : undefined);
  const timeoutOverride = readSessionEndTimeoutOverride(homes, dialect, event, baseEnv);
  if (timeoutOverride.warning) warnings.push(timeoutOverride.warning);
  const timeoutContext = {
    dialect,
    event,
    kind: hook.kind,
    agentHook: Boolean(hook.kind === "command" && hook.prompt),
    sourceKind: hook.sourceKind,
    userSessionEndTimeoutMs: timeoutOverride.ms,
  };
  const timeoutResolved = resolveTimeoutMs(hookTimeout, { ...options, ...timeoutContext });
  const baseTimeoutResolved = resolveTimeoutMs(hookTimeout, timeoutContext);
  if (timeoutResolved.warning) warnings.push(timeoutResolved.warning);

  const allowHttp = options.allowHttp === true;
  let runnable = true;
  let refusedReason: string | null = null;
  let rawCommand: string | null = null;
  let resolvedCommand: string | null = null;
  let argv: string[] = [];
  let useShell = false;
  let scriptPath: string | null = null;
  let scriptSha256: string | null = null;
  let httpRequest: HookHttpRequestPreview | null = null;
  let rawHttpHeaders: Record<string, string> = {};
  const expansions: HookExpansion[] = [];
  const addExpansions = (items: HookExpansion[]) => {
    for (const item of items) {
      if (!expansions.some((existing) => existing.variable === item.variable && existing.value === item.value)) {
        expansions.push(item);
      }
    }
  };

  if (hook.kind === "extension") {
    runnable = false;
    refusedReason = `${hook.rootId === "pi" ? "Pi" : "OpenCode"} extensions run inside the harness runtime and cannot be executed as standalone hook scripts.`;
    warnings.push(refusedReason);
  } else if (hook.kind === "prompt") {
    runnable = false;
    refusedReason = "Prompt hooks are evaluated by an LLM inside the harness and have no local script command to execute.";
    warnings.push(refusedReason);
  } else if (hook.kind === "command" && hook.prompt) {
    runnable = false;
    refusedReason = "Agent hooks are evaluated by an LLM inside the harness and have no local script command to execute.";
    warnings.push(refusedReason);
  } else if (hook.sourceKind === "library") {
    if (!part) {
      runnable = false;
      refusedReason = `library hook ${hook.id} could not be resolved from its saved pack files`;
      warnings.push(refusedReason);
    } else if (part.refused) {
      runnable = false;
      refusedReason = `Packdeck refuses to execute this library hook: ${part.refused}`;
      warnings.push(refusedReason);
    } else if (hook.kind === "http") {
      runnable = false;
      refusedReason = "Packdeck refuses to execute untrusted library HTTP hooks.";
      warnings.push(refusedReason);
    } else if (!part.launch || part.launch.length === 0) {
      runnable = false;
      refusedReason = "library hook has no resolvable command";
      warnings.push(refusedReason);
    } else {
      rawCommand = part.command;
      const baseWords = part.runWith
        ? [...part.runWith, ...part.launch]
        : part.launch.map((word, index) => (index === 0 && part.program ? part.program : word));
      argv = baseWords.map((word) => {
        // Without the home folder: a ~ still in these words is one the pack quoted, so the program gets it as text.
        const res = expandPluginRootTokens(word, pluginRoot);
        addExpansions(res.expansions);
        return res.expanded;
      });
      resolvedCommand = formatCommandDisplay(argv);
      const firstScript = part.named[0];
      if (firstScript && pluginRoot) {
        const candidate = path.resolve(pluginRoot, firstScript);
        if (fs.existsSync(candidate)) scriptPath = candidate;
      }
      scriptSha256 = part.hash;
      if (hook.approvalStatus !== "allowed") {
        warnings.push(`${hook.approvalStatus === "unread" ? "Packdeck could not read whether this library hook is approved" : "Library hook is not permanently approved"}; running this test will never write approvals.json.`);
      }
    }
  } else if (hook.kind === "http") {
    const url = hook.url ?? "";
    rawCommand = url || null;
    resolvedCommand = url || null;
    rawHttpHeaders = filterHookHttpHeaders(readHttpHeadersFromSource(homes, home, hook));
    const sanitizedHeaders = buildLiveHttpHeaders(
      Object.fromEntries(
        Object.entries(rawHttpHeaders).map(([k, v]) => [k, isSensitiveHeader(k) ? "[redacted]" : v]),
      ),
      {
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      {},
    );
    if (!url) {
      runnable = false;
      refusedReason = "HTTP hook has no URL configured.";
      warnings.push(refusedReason);
    } else {
      let parsedUrl: URL | null = null;
      try {
        parsedUrl = new URL(url);
      } catch {
        runnable = false;
        refusedReason = `HTTP hook URL is invalid: ${url}`;
        warnings.push(refusedReason);
      }
      if (parsedUrl && parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
        runnable = false;
        refusedReason = `HTTP hook protocol "${parsedUrl.protocol}" is refused; only http and https are allowed.`;
        warnings.push(refusedReason);
      } else if (parsedUrl && (parsedUrl.username || parsedUrl.password)) {
        runnable = false;
        refusedReason = "HTTP hook URLs with embedded credentials are refused.";
        warnings.push(refusedReason);
      } else if (parsedUrl && isBlockedMetadataHost(parsedUrl.hostname)) {
        runnable = false;
        refusedReason = "HTTP hook targeting link-local metadata address is refused.";
        warnings.push(refusedReason);
      } else if (parsedUrl && parsedUrl.protocol === "http:" && !isLoopbackHost(parsedUrl.hostname)) {
        warnings.push("HTTP hook uses unencrypted http:// to a non-loopback host.");
      }
    }
    if (!allowHttp) {
      warnings.push("HTTP hook is in dry-run mode by default; no network request will be sent unless allowHttp / --allow-http is enabled.");
    }
    httpRequest = {
      method: "POST",
      url,
      host: hook.host ?? null,
      headers: sanitizedHeaders,
      body: stdinJson,
      dryRun: !allowHttp,
    };
  } else if (hook.storage === "standalone-file") {
    let actualFile = hook.sourceFile;
    if (hook.quarantined) {
      const q = loadEntityQuarantine(home).find((item) => item.entityKind === "hook" && item.id === hook.id);
      if (!q) {
        runnable = false;
        refusedReason = `quarantined hook record missing for ${hook.id}`;
        warnings.push(refusedReason);
      } else if (q.isSymlink) {
        if (!q.symlinkTarget) {
          runnable = false;
          refusedReason = `quarantined symlink hook ${hook.id} is missing its target`;
          warnings.push(refusedReason);
        } else {
          actualFile = path.isAbsolute(q.symlinkTarget)
            ? q.symlinkTarget
            : path.resolve(path.dirname(q.originalPath), q.symlinkTarget);
        }
      } else {
        actualFile = q.quarantinePath;
      }
      warnings.push("Hook is currently quarantined; testing runs the quarantined copy without re-enabling it.");
    }
    if (runnable) {
      const allowRoots = expandAllowRoots([...entityAllowRoots(homes), path.join(home, "disabled")]);
      let real: string | null = null;
      try {
        real = resolveLinks(actualFile);
      } catch {
        real = null;
      }
      if (!real || !insideRoot(real, allowRoots) || !fs.statSync(real).isFile()) {
        runnable = false;
        refusedReason = `standalone hook script is missing or outside allowed folders: ${actualFile}`;
        warnings.push(refusedReason);
      } else {
        rawCommand = actualFile;
        argv = resolveStandaloneScriptArgv(real);
        resolvedCommand = formatCommandDisplay(argv);
        scriptPath = real;
        const stat = fs.statSync(real);
        scriptSha256 = stat.size <= 10 * 1024 * 1024 ? sha256Buffer(fs.readFileSync(real)) : null;
      }
    }
  } else {
    const hasExplicitArgv = Boolean(hook.explicitArgv && hook.argv && hook.argv.length > 0);
    rawCommand = hook.command ?? (hasExplicitArgv ? formatCommandDisplay(hook.argv!) : null);
    if (!hasExplicitArgv && (!rawCommand || !rawCommand.trim())) {
      runnable = false;
      refusedReason = "Hook has no executable command.";
      warnings.push(refusedReason);
    } else {
      const baseDir = pluginRoot ?? path.dirname(hook.sourceFile);
      if (hasExplicitArgv || !needsShellExecution(rawCommand!)) {
        const rawTokens = hasExplicitArgv ? hook.argv! : splitShellWords(rawCommand!, { posixBlanks: process.platform !== "win32" });
        const expandedTokens = rawTokens.map((tok) => {
          const res = expandPluginRootTokens(tok, pluginRoot, userHome);
          addExpansions(res.expansions);
          return res.expanded;
        });
        const rel = resolveRelativeArgv(expandedTokens, baseDir, userHome);
        addExpansions(rel.expansions);
        argv = rel.argv;
        scriptPath = rel.scriptPath;
        if (scriptPath) {
          try {
            const stat = fs.statSync(scriptPath);
            scriptSha256 = stat.size <= 10 * 1024 * 1024 ? sha256Buffer(fs.readFileSync(scriptPath)) : null;
          } catch {
            scriptSha256 = null;
          }
        }
        useShell = false;
        resolvedCommand = formatCommandDisplay(argv);
      } else {
        const exp = expandPluginRootTokens(rawCommand!, pluginRoot, userHome);
        addExpansions(exp.expansions);
        useShell = true;
        resolvedCommand = exp.expanded;
        if (process.platform === "win32") {
          const cmd = path.win32.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "cmd.exe");
          argv = [cmd, "/d", "/s", "/c", exp.expanded];
        } else {
          // Shell-quote and expand plugin root tokens directly in the POSIX command string so spaces or
          // metacharacters in the plugin root path cannot split arguments inside /bin/sh -c.
          const shellCmd = pluginRoot ? shellExpandPluginRoot(rawCommand!, pluginRoot) : exp.expanded;
          argv = ["/bin/sh", "-c", shellCmd];
        }
      }
      if (hook.stashed) {
        warnings.push("Hook is currently stashed (disabled); testing executes the stashed command without unstashing it.");
      }
    }
  }

  const hookEnv = hook.env ?? (isRecord(part?.entry.env) ? parseStringRecord(part.entry.env) : undefined);
  const failConfig = hookFailureConfig(hook);
  const ignoredFailWarning = ignoredFailureSettingWarning(dialect, failConfig, event, hook.kind);
  if (ignoredFailWarning) warnings.push(ignoredFailWarning);
  const envScrubbed = scrubHookEnv(baseEnv, {
    envOptIn: options.envOptIn,
    hookEnv,
    extraEnv: options.extraEnv,
    pluginRoot,
    cwd: previewCwd,
  });

  if (envScrubbed.optedIn.length > 0) {
    warnings.push(`Sensitive host environment variables explicitly opted in: ${envScrubbed.optedIn.join(", ")}.`);
  }

  // Deterministic previewHash bound to the exact hook identity, resolved command/script bytes,
  // hook env, failure settings, environment opt-in policy, cwd, timeout, HTTP opt-in, dialect, event, and stdin payload.
  const hashPayload = JSON.stringify({
    v: 1,
    id: hook.id,
    kind: hook.kind,
    prompt: Boolean(hook.prompt),
    sourceKind: hook.sourceKind,
    storage: hook.storage,
    sourceFile: hook.sourceFile,
    hookSha256: hook.sha256,
    approvalHash: hook.approvalHash ?? null,
    scriptSha256,
    failClosed: hook.failClosed ?? null,
    onFailure: hook.onFailure ?? null,
    enforced: Boolean(hook.enforced),
    async: Boolean(hook.async),
    asyncRewake: Boolean(hook.asyncRewake),
    hookEnvHash: sha256Text(JSON.stringify(Object.entries(hookEnv ?? {}).sort(([a], [b]) => a.localeCompare(b)))),
    runnable,
    refusedReason,
    argv,
    useShell,
    httpUrl: httpRequest?.url ?? null,
    httpHeadersHash: sha256Text(JSON.stringify(Object.entries(rawHttpHeaders).sort(([a], [b]) => a.localeCompare(b)))),
    allowHttp,
    dialect,
    event,
    stdinJson,
    envOptIn: [...new Set((options.envOptIn ?? []).map((x) => x.trim()).filter(Boolean))].sort(),
    extraEnvHash: sha256Text(JSON.stringify(Object.entries(options.extraEnv ?? {}).sort(([a], [b]) => a.localeCompare(b)))),
    cwdMode,
    customCwd: cwdMode === "custom" ? previewCwd : null,
    timeoutMs: timeoutResolved.timeoutMs,
  });
  const previewHash = sha256Text(hashPayload);

  const preview: HookTestPreview = {
    hook: publicHookRecord(hook),
    runnable,
    refusedReason,
    kind: hook.kind,
    dialect,
    availableDialects: HOOK_DIALECTS,
    event,
    availablePresets,
    rawCommand,
    resolvedCommand,
    argv,
    useShell,
    pluginRoot,
    expansions,
    scriptPath,
    scriptSha256,
    stdinJson,
    stdinValidJson,
    env: {
      kept: envScrubbed.kept,
      stripped: envScrubbed.stripped,
      optedIn: envScrubbed.optedIn,
    },
    cwdMode,
    cwd: previewCwd,
    cwdWarning,
    timeoutMs: timeoutResolved.timeoutMs,
    timeoutBaseMs: baseTimeoutResolved.timeoutMs,
    timeoutFromHook: baseTimeoutResolved.fromHook,
    timeoutMaxMs: timeoutResolved.maxMs,
    timeoutMaxFromAgent: timeoutResolved.maxFromAgent,
    timeoutClamped: timeoutResolved.warning !== undefined,
    maxOutputBytes: MAX_HOOK_OUTPUT_BYTES,
    httpRequest,
    warnings,
    previewHash,
  };

  return {
    preview,
    childEnv: envScrubbed.childEnv,
    rawHttpHeaders,
    scriptBytesSha256: scriptSha256,
    part,
    hooks,
    rawHook: hook,
  };
}

function parseStringRecord(value: Record<string, unknown>): Record<string, string> | undefined {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(value)) {
    if (typeof v === "string") out[k] = v;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

// Replaces plugin root variables in a POSIX shell command string safely: inside double quotes substitutes
// double-quote-escaped text, outside quotes substitutes single-quoted text, and leaves single-quoted literals alone.
function shellExpandPluginRoot(command: string, pluginRoot: string): string {
  const dqSafe = pluginRoot.replace(/([\\"$`])/g, "\\$1");
  const sqSafe = `'${pluginRoot.replaceAll("'", `'\\''`)}'`;
  const varRe = /^\$(?:\{(?:CLAUDE_|GROK_|CURSOR_)?PLUGIN_ROOT\}|(?:CLAUDE_|GROK_|CURSOR_)?PLUGIN_ROOT(?![A-Za-z0-9_]))/;
  let out = "";
  let inSingle = false;
  let inDouble = false;
  let escape = false;
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i];
    if (escape) {
      out += ch;
      escape = false;
      continue;
    }
    if (inSingle) {
      out += ch;
      if (ch === "'") inSingle = false;
      continue;
    }
    if (ch === "\\") {
      out += ch;
      escape = true;
      continue;
    }
    if (ch === '"' && !inDouble) {
      inDouble = true;
      out += ch;
      continue;
    }
    if (ch === '"' && inDouble) {
      inDouble = false;
      out += ch;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = true;
      out += ch;
      continue;
    }
    if (ch === "$") {
      const m = varRe.exec(command.slice(i));
      if (m) {
        out += inDouble ? dqSafe : sqSafe;
        i += m[0].length - 1;
        continue;
      }
    }
    out += ch;
  }
  return out;
}

export function previewHookTest(
  homes: Homes,
  home: string,
  id: string,
  options: HookTestOptions = {},
): HookTestPreview {
  return resolvePreviewInternal(homes, home, id, options).preview;
}

const MAX_GUARDRAILS_PER_HOOK = 16;
const MAX_GUARDRAIL_STORE_BYTES = 4 * 1024 * 1024;
const STORE_NAME = "hook-guardrails.json";

function validFixtureJson(text: string): boolean {
  if (Buffer.byteLength(text, "utf8") > MAX_STDIN_BYTES) return false;
  try { return isRecord(JSON.parse(text)); } catch { return false; }
}

function validCaseName(name: unknown): name is string {
  return typeof name === "string" && name.trim().length > 0 && name.length <= 80 && !/[\x00-\x1f\x7f]/.test(name);
}

function validExpectation(expect: unknown): expect is HookExpectation {
  return expect === "allow" || expect === "deny";
}

function readGuardrails(home: string): HookGuardrail[] {
  const file = path.join(home, STORE_NAME);
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return [];
  if (!stat.isFile() || stat.size > MAX_GUARDRAIL_STORE_BYTES) throw new PackdeckError("Saved guardrails are not a readable local file within the size limit.");
  let store: unknown;
  try {
    store = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    throw new PackdeckError("Could not read saved guardrails; Packdeck left the file unchanged.");
  }
  if (!isRecord(store) || store.version !== 1 || !Array.isArray(store.cases)) {
    throw new PackdeckError("Saved guardrails have an unsupported format; Packdeck left the file unchanged.");
  }
  const cases: HookGuardrail[] = [];
  const ids = new Set<string>();
  const byHook = new Map<string, number>();
  for (const item of store.cases) {
    if (!isRecord(item) || typeof item.id !== "string" || !/^[0-9a-f-]{36}$/.test(item.id) || ids.has(item.id) ||
        typeof item.hookId !== "string" || !item.hookId || typeof item.hookKey !== "string" || !/^[0-9a-f]{64}$/.test(item.hookKey) ||
        !validCaseName(item.name) || !validExpectation(item.expect) ||
        !isHookDialect(item.dialect) || typeof item.event !== "string" || !item.event ||
        typeof item.stdinJson !== "string" || !validFixtureJson(item.stdinJson)) {
      throw new PackdeckError("A saved guardrail is invalid; Packdeck left the file unchanged.");
    }
    const { id, hookId, hookKey, name, expect, dialect, event, stdinJson } = item;
    cases.push({ id, hookId, hookKey, name, expect, dialect, event, stdinJson });
    ids.add(id);
    const total = (byHook.get(hookKey) ?? 0) + 1;
    if (total > MAX_GUARDRAILS_PER_HOOK) throw new PackdeckError("A hook has too many saved guardrails.", "REFUSED");
    byHook.set(hookKey, total);
  }
  return cases;
}

function writeGuardrails(home: string, cases: HookGuardrail[]): void {
  const contents = JSON.stringify({ version: 1, cases }, null, 2) + "\n";
  if (Buffer.byteLength(contents, "utf8") > MAX_GUARDRAIL_STORE_BYTES) throw new PackdeckError("Saved guardrails exceed the local storage size limit; remove an old case first.", "REFUSED");
  atomicWrite(path.join(home, STORE_NAME), contents, undefined, undefined, 0o600);
}

// Keep saved guardrails reachable for Grok hooks that previously stored positional grokHookName keys (with raw event
// spelling and config.toml/global/<stem> prefixes) before Grok hooks switched to hash-based stable ids.
function guardrailGrokName(hook: HookRecord, groupIndex = hook.groupIndex, hookIndex = hook.hookIndex): string | undefined {
  if (hook.rootId !== "grok" && hook.rootId !== "grok-system") return hook.grokHookName;
  const rawEvent = hook.rawEvent ?? hook.event;
  const gi = groupIndex ?? 0;
  const hi = hookIndex ?? 0;
  const base = path.basename(hook.sourceFile);
  if (hook.rootId === "grok-system") {
    const src = base === "managed_config.toml" ? "system_managed" : "requirements/system";
    return `${src}:${rawEvent}[${gi}].hooks[${hi}]`;
  }
  if (hook.storage === "inline-json") {
    const stem = path.basename(hook.sourceFile, path.extname(hook.sourceFile));
    return `global/${stem}:${rawEvent}[${gi}].hooks[${hi}]`;
  }
  if (hook.storage === "inline-toml" || hook.storage === "policy") {
    const src =
      base === "config.toml"
        ? "config.toml"
        : base === "managed_config.toml"
          ? "managed_config.toml"
          : hook.enforced
            ? "requirements/signed"
            : "requirements/user";
    return `${src}:${rawEvent}[${gi}].hooks[${hi}]`;
  }
  return hook.grokHookName;
}

// An inline hook's ID ends in a short hash of its declaration and script bytes, plus a count when two are alike (see
// makeStableInlineId in hooks.ts), so each script edit gives it a new ID. What comes before names its root, file and event.
const INLINE_ID_HASH = /:[0-9a-f]{8}(?::\d+)?$/;
const INLINE_ID_PARTS = /:([0-9a-f]{8})(?::(\d+))?$/;
const INLINE_ID_BASE = /^(.+:[0-9a-f]{8})(?::\d+)?$/;
const GROK_POSITIONAL_ID = /:([^:[\]]+)\[(\d+)\]\.hooks\[(\d+)\]$/;

function inlineIdBase(id: string): string | null {
  return INLINE_ID_BASE.exec(id)?.[1] ?? null;
}

// The same for every hook on one event of one file.
function inlineIdStem(id: string): string {
  return id.replace(INLINE_ID_HASH, "");
}

function guardrailSourceFile(sourceFile: string): string {
  const dir = resolvedPlace(path.dirname(sourceFile));
  return dir ? path.join(dir, path.basename(sourceFile)) : sourceFile;
}

function guardrailDeclarationBase(hook: HookRecord, matcher: string): string {
  // Tie saved guardrails to the hook declaration without group/hook positions or script bytes,
  // so switching another hook off/on or editing the script keeps each hook's guardrails in place.
  return sha256Text(JSON.stringify([
    "guardrail-v2",
    hook.rootId,
    guardrailSourceFile(hook.sourceFile),
    hook.groupName,
    hook.partId,
    hook.rawEvent ?? hook.event,
    matcher,
    hook.shell,
    hook.kind,
    hook.command,
    hook.argv,
  ]));
}

function guardrailSlotKey(base: string, slot: number): string {
  return sha256Text(JSON.stringify([base, slot]));
}

function legacyPositionalGuardrailKey(
  hook: HookRecord,
  matcher: string,
  groupIndex = hook.groupIndex,
  hookIndex = hook.hookIndex,
  sourceFile = hook.sourceFile,
): string {
  return sha256Text(JSON.stringify([
    hook.rootId, sourceFile, hook.groupName, hook.partId, hook.rawEvent ?? hook.event, matcher,
    groupIndex, hookIndex, guardrailGrokName(hook, groupIndex, hookIndex), hook.kind, hook.command, hook.argv,
  ]));
}

function inlineIdInfo(id: string): { hash: string | null; occ: number } {
  const match = INLINE_ID_PARTS.exec(id);
  return { hash: match?.[1] ?? null, occ: match?.[2] ? Number(match[2]) : 0 };
}

function eventScopeKey(rootId: string, sourceFile: string, rawEvent: string): string {
  return JSON.stringify([rootId, guardrailSourceFile(sourceFile), rawEvent]);
}

function historicalPositionsForHook(
  hook: HookRecord,
  stashedByEvent: ReadonlyMap<string, StashedHookEntry[]>,
): Array<{ groupIndex: number | undefined; hookIndex: number | undefined }> {
  const positions: Array<{ groupIndex: number | undefined; hookIndex: number | undefined }> = [
    { groupIndex: hook.groupIndex, hookIndex: hook.hookIndex },
  ];
  if (hook.groupIndex === undefined || hook.hookIndex === undefined) return positions;
  const entries = stashedByEvent.get(eventScopeKey(hook.rootId, hook.sourceFile, hook.rawEvent ?? hook.event));
  if (!entries || entries.length === 0) return positions;
  const start = hook.stashed
    ? entries.findIndex((entry) => entry.id === hook.id) - 1
    : entries.length - 1;
  if (start < 0) return positions;
  let gi = hook.groupIndex;
  let hi = hook.hookIndex;
  const seen = new Set<string>([`${gi}:${hi}`]);
  for (let i = start; i >= 0; i -= 1) {
    const entry = entries[i];
    const sGi = entry.groupIndex ?? 0;
    const sHi = entry.hookIndex ?? 0;
    const groupRemoved = Boolean(entry.removedGroup || entry.flatEntry || (entry.format === "toml" && entry.tomlSplice === "block"));
    if (groupRemoved) {
      if (gi >= sGi) gi += 1;
    } else if (gi === sGi && hi >= sHi) {
      hi += 1;
    }
    const tag = `${gi}:${hi}`;
    if (!seen.has(tag)) {
      seen.add(tag);
      positions.push({ groupIndex: gi, hookIndex: hi });
    }
  }
  return positions;
}

// How far down an event's hooks an older saved position is looked for.
const MAX_EVENT_POSITION = 64;

interface GuardrailHookIndex {
  hooks: readonly HookRecord[];
  keyOf: Map<HookRecord, string>;
  byCurrentKey: Map<string, HookRecord[]>;
  byLegacyKey: Map<string, HookRecord[]>;
  byId: Map<string, HookRecord[]>;
  byIdBase: Map<string, HookRecord[]>;
  uniqueDeclarationHooks: Set<HookRecord>;
  eventBounds: Map<string, number>;
  // Why disabled-hooks.json cannot be read, while it cannot.
  stashError?: string;
}

function addHookBucket(map: Map<string, HookRecord[]>, key: string, hook: HookRecord): void {
  const list = map.get(key);
  if (!list) {
    map.set(key, [hook]);
  } else if (!list.includes(hook)) {
    list.push(hook);
  }
}

// stash is the reading of disabled-hooks.json the hooks were scanned with: another one, made before or after the file was
// damaged, would tie an ID from the one to a hook from the other.
function indexGuardrailHooks(hooks: readonly HookRecord[], stash: StashedHooksReading): GuardrailHookIndex {
  const keyOf = new Map<HookRecord, string>();
  const byCurrentKey = new Map<string, HookRecord[]>();
  const byLegacyKey = new Map<string, HookRecord[]>();
  const byId = new Map<string, HookRecord[]>();
  const byIdBase = new Map<string, HookRecord[]>();
  const idBaseCounts = new Map<string, number>();
  const byDeclarationBase = new Map<string, HookRecord[]>();
  const eventStats = new Map<string, { count: number; maxGi: number; maxHi: number; stashed: number }>();

  const stashedByEvent = new Map<string, StashedHookEntry[]>();
  for (const entry of stash.entries) {
    const scope = eventScopeKey(entry.rootId, entry.sourceFile, entry.event);
    const list = stashedByEvent.get(scope);
    if (list) list.push(entry);
    else stashedByEvent.set(scope, [entry]);
  }

  for (const hook of hooks) {
    const idBase = inlineIdBase(hook.id);
    if (idBase) idBaseCounts.set(idBase, (idBaseCounts.get(idBase) ?? 0) + 1);
    const base = guardrailDeclarationBase(hook, hook.matcher);
    const group = byDeclarationBase.get(base);
    if (group) group.push(hook);
    else byDeclarationBase.set(base, [hook]);
  }

  const uniqueDeclarationHooks = new Set<HookRecord>();
  for (const [base, group] of byDeclarationBase) {
    if (group.length === 1) {
      const [hook] = group;
      uniqueDeclarationHooks.add(hook);
      const slotKey = guardrailSlotKey(base, 0);
      keyOf.set(hook, slotKey);
      addHookBucket(byCurrentKey, slotKey, hook);
      continue;
    }
    const infos = group.map((hook) => ({ hook, idBase: inlineIdBase(hook.id), ...inlineIdInfo(hook.id) }));
    const groupIdBaseCounts = new Map<string, number>();
    for (const info of infos) {
      if (info.idBase) groupIdBaseCounts.set(info.idBase, (groupIdBaseCounts.get(info.idBase) ?? 0) + 1);
    }
    const hashes = new Set(infos.map((i) => i.hash));
    // Copies remain unambiguous by occurrence order unless two share an occurrence number, or a script edit splits
    // hashes while another declaration outside this group shares a stashed copy's ID hash prefix.
    const stashedSharedHash = hashes.size > 1 && infos.some(({ hook, idBase }) =>
      hook.stashed && idBase !== null && (idBaseCounts.get(idBase) ?? 0) > (groupIdBaseCounts.get(idBase) ?? 0),
    );
    const colliding = new Set(infos.map((i) => i.occ)).size !== group.length || stashedSharedHash;
    infos.sort((a, b) => a.occ - b.occ);
    infos.forEach(({ hook }, idx) => {
      const slotKey = guardrailSlotKey(base, colliding ? 0 : idx);
      keyOf.set(hook, slotKey);
      addHookBucket(byCurrentKey, slotKey, hook);
    });
  }

  for (const hook of hooks) {
    const ref = legacyHookRefOf(hook);

    addHookBucket(byId, hook.id, hook);
    const idBase = inlineIdBase(hook.id);
    if (idBase) addHookBucket(byIdBase, idBase, hook);
    if (ref) {
      addHookBucket(byId, ref.legacyId, hook);
      const legacyIdBase = inlineIdBase(ref.legacyId);
      if (legacyIdBase) addHookBucket(byIdBase, legacyIdBase, hook);
    }

    const scope = eventScopeKey(hook.rootId, hook.sourceFile, hook.rawEvent ?? hook.event);
    const stat = eventStats.get(scope) ?? { count: 0, maxGi: 0, maxHi: 0, stashed: 0 };
    stat.count += 1;
    if (hook.groupIndex !== undefined && hook.groupIndex > stat.maxGi) stat.maxGi = hook.groupIndex;
    if (hook.hookIndex !== undefined && hook.hookIndex > stat.maxHi) stat.maxHi = hook.hookIndex;
    if (hook.stashed) stat.stashed += 1;
    eventStats.set(scope, stat);

    const positions = historicalPositionsForHook(hook, stashedByEvent);
    const matchers = ref ? [hook.matcher, ref.legacyMatcher] : [hook.matcher];
    const canonicalSource = guardrailSourceFile(hook.sourceFile);
    const sources = canonicalSource !== hook.sourceFile ? [hook.sourceFile, canonicalSource] : [hook.sourceFile];
    for (const { groupIndex, hookIndex } of positions) {
      for (const matcher of matchers) {
        for (const source of sources) {
          addHookBucket(byLegacyKey, legacyPositionalGuardrailKey(hook, matcher, groupIndex, hookIndex, source), hook);
        }
      }
    }
  }

  const eventBounds = new Map<string, number>();
  for (const [scope, stat] of eventStats) {
    eventBounds.set(scope, Math.min(Math.max(stat.count - 1, stat.maxGi + stat.maxHi) + stat.stashed, MAX_EVENT_POSITION));
  }

  return { hooks, keyOf, byCurrentKey, byLegacyKey, byId, byIdBase, uniqueDeclarationHooks, eventBounds, stashError: stash.error };
}

const AMBIGUOUS_GUARDRAIL_MESSAGE = "A saved guardrail matches more than one hook declaration; Packdeck left saved cases unchanged.";

type GuardrailResolution =
  | { status: "none" }
  | { status: "unique"; hook: HookRecord }
  | { status: "ambiguous"; candidates: HookRecord[] };

function matchesLegacyPositionalAt(hook: HookRecord, hookKey: string, gi: number, hi: number): boolean {
  const ref = legacyHookRefOf(hook);
  const matchers = ref ? [hook.matcher, ref.legacyMatcher] : [hook.matcher];
  const canonicalSource = guardrailSourceFile(hook.sourceFile);
  const sources = canonicalSource !== hook.sourceFile ? [hook.sourceFile, canonicalSource] : [hook.sourceFile];
  for (const matcher of matchers) {
    for (const source of sources) {
      if (legacyPositionalGuardrailKey(hook, matcher, gi, hi, source) === hookKey) return true;
    }
  }
  return false;
}

function matchesLegacyPositionalWithinBound(index: GuardrailHookIndex, hook: HookRecord, hookKey: string): boolean {
  if (hook.groupIndex === undefined || hook.hookIndex === undefined) return false;
  const bound = index.eventBounds.get(eventScopeKey(hook.rootId, hook.sourceFile, hook.rawEvent ?? hook.event)) ?? 0;
  for (let gi = 0; gi <= bound; gi += 1) {
    for (let hi = 0; hi <= bound - gi; hi += 1) {
      if (matchesLegacyPositionalAt(hook, hookKey, gi, hi)) return true;
    }
  }
  return false;
}

function resolveGuardrailFixture(
  index: GuardrailHookIndex,
  fixture: Pick<HookGuardrail, "hookKey" | "hookId">,
): GuardrailResolution {
  const candidates: HookRecord[] = [];
  const seen = new Set<HookRecord>();
  const add = (hook: HookRecord) => {
    if (!seen.has(hook)) { seen.add(hook); candidates.push(hook); }
  };
  const currentMatches = index.byCurrentKey.get(fixture.hookKey) ?? [];
  for (const hook of currentMatches) add(hook);
  for (const hook of index.byLegacyKey.get(fixture.hookKey) ?? []) add(hook);
  if (currentMatches.length === 0) {
    // Also consider the hook whose current or legacy ID is the saved hookId when its declaration fits the legacy
    // positional key within the bound, so a shifted alike sibling's historical position cannot claim it first.
    for (const hook of index.byId.get(fixture.hookId) ?? []) {
      if (!seen.has(hook) && matchesLegacyPositionalWithinBound(index, hook, fixture.hookKey)) add(hook);
    }
    // Two distinct commands with identical script bytes share an inline ID hash prefix, so a non-reverse restore can
    // trade their occurrence suffixes while keeping the slot occupied. Match only when the declaration itself is unique.
    if (candidates.length === 0 && index.byId.has(fixture.hookId)) {
      const idBase = inlineIdBase(fixture.hookId);
      if (idBase) {
        for (const hook of index.byIdBase.get(idBase) ?? []) {
          if (index.uniqueDeclarationHooks.has(hook) && matchesLegacyPositionalWithinBound(index, hook, fixture.hookKey)) add(hook);
        }
      }
    }
    if (candidates.length === 0) {
      const grokPos = GROK_POSITIONAL_ID.exec(fixture.hookId);
      if (grokPos) {
        const rawEvent = grokPos[1];
        const gi = Number(grokPos[2]);
        const hi = Number(grokPos[3]);
        for (const hook of index.hooks) {
          if ((hook.rootId !== "grok" && hook.rootId !== "grok-system") || (hook.rawEvent ?? hook.event) !== rawEvent) continue;
          if (matchesLegacyPositionalAt(hook, fixture.hookKey, gi, hi)) add(hook);
        }
      }
    }
  }
  if (candidates.length === 0) return { status: "none" };
  if (candidates.length === 1) return { status: "unique", hook: candidates[0] };
  const idMatches = candidates.filter(
    (hook) => hook.id === fixture.hookId || legacyHookRefOf(hook)?.legacyId === fixture.hookId,
  );
  if (idMatches.length === 1) return { status: "unique", hook: idMatches[0] };
  return { status: "ambiguous", candidates };
}

// Without the record of the hooks that are off, an identical hook still on takes the ID and key of one that is off, and a
// hook that never had an identical one looks just the same. So whose a saved case is stays unknown, and this is the reason
// to give.
function ownerUnread({ stashError }: GuardrailHookIndex, hook: HookRecord): PackdeckError | undefined {
  return stashError !== undefined && movesToRecordWhenOff(hook) ? new PackdeckError(stashError) : undefined;
}

// The keys a case of this hook or of an identical one can have, whichever of them are off. One that is missing says nothing:
// a hook further down its event than is looked for has others.
function keysOfIdentical(hook: HookRecord): Set<string> {
  const base = guardrailDeclarationBase(hook, hook.matcher);
  const keys = new Set<string>();
  for (let slot = 0; slot <= MAX_EVENT_POSITION; slot += 1) keys.add(guardrailSlotKey(base, slot));
  const matchers = new Set([hook.matcher, legacyHookRefOf(hook)?.legacyMatcher ?? hook.matcher]);
  const sources = new Set([hook.sourceFile, guardrailSourceFile(hook.sourceFile)]);
  for (const matcher of matchers) {
    for (const source of sources) {
      for (let gi = 0; gi <= MAX_EVENT_POSITION; gi += 1) {
        for (let hi = 0; hi <= MAX_EVENT_POSITION - gi; hi += 1) keys.add(legacyPositionalGuardrailKey(hook, matcher, gi, hi, source));
      }
    }
  }
  return keys;
}

// Tells whether a saved case may belong to target or to an identical hook that is off, for while disabled-hooks.json cannot
// be read. A case of no listed hook may be theirs when it was saved on their event, unless its key is that of another there.
function mayBelongTo(index: GuardrailHookIndex, target: HookRecord): (fixture: HookGuardrail, resolved: GuardrailResolution) => boolean {
  const baseOf = (hook: HookRecord) => guardrailDeclarationBase(hook, hook.matcher);
  const own = baseOf(target), event = inlineIdStem(target.id);
  let others: Set<string>[] | undefined;
  const isOfAnother = (key: string) => {
    others ??= [...new Map(index.hooks.filter((hook) => inlineIdStem(hook.id) === event).map((hook) => [baseOf(hook), hook]))]
      .filter(([base]) => base !== own).map(([, hook]) => keysOfIdentical(hook));
    return others.some((keys) => keys.has(key));
  };
  return ({ hookId, hookKey }, resolved) => {
    if (resolved.status === "none") return inlineIdStem(hookId) === event && !isOfAnother(hookKey);
    return (resolved.status === "unique" ? [resolved.hook] : resolved.candidates).some((hook) => baseOf(hook) === own);
  };
}

function guardrailsForHook(
  index: GuardrailHookIndex,
  target: HookRecord,
  fixtures: readonly HookGuardrail[],
): HookGuardrail[] {
  const owned: HookGuardrail[] = [];
  const unread = ownerUnread(index, target);
  const unsure = unread && mayBelongTo(index, target);
  for (const fixture of fixtures) {
    const resolved = resolveGuardrailFixture(index, fixture);
    if (unsure?.(fixture, resolved)) throw unread;
    if (resolved.status === "ambiguous" && resolved.candidates.includes(target)) {
      throw new PackdeckError(AMBIGUOUS_GUARDRAIL_MESSAGE, "CONFLICT");
    }
    if (resolved.status === "unique" && resolved.hook === target) owned.push(fixture);
  }
  return owned;
}

function guardrailTarget(
  homes: Homes,
  home: string,
  id: string,
  fixtures: HookGuardrail[],
  unopened?: DiscoverOptions["unopened"],
): { id: string; key: string; hook: HookRecord; index: GuardrailHookIndex; stash: StashedHooksReading } {
  const stash = readStashedHooks(home);
  const hooks = scanHooks(homes, home, { unopened, stash });
  const index = indexGuardrailHooks(hooks, stash);
  const exact = hooks.find((hook) => hook.id === id);
  if (exact) return { id, key: index.keyOf.get(exact)!, hook: exact, index, stash };
  // The ID the cases were saved under names their declaration. An ID read after a later edit no longer matches it and
  // only shares the file and event with every hook declared there, so it stands for a hook only when that hook is the
  // one declaration on that event; otherwise it could be a sibling's ID and pick up the wrong hook's cases.
  const savedUnder = fixtures.filter((fixture) => fixture.hookId === id);
  const alone = INLINE_ID_HASH.test(id) && hooks.filter((hook) => inlineIdStem(hook.id) === inlineIdStem(id)).length === 1;
  const prior = savedUnder.length || !alone ? savedUnder : fixtures.filter((fixture) => inlineIdStem(fixture.hookId) === inlineIdStem(id));
  const resolved = new Set<HookRecord>();
  for (const fixture of prior) {
    const match = resolveGuardrailFixture(index, fixture);
    if (match.status === "ambiguous") throw new PackdeckError(AMBIGUOUS_GUARDRAIL_MESSAGE, "CONFLICT");
    if (match.status === "unique") resolved.add(match.hook);
  }
  if (resolved.size !== 1) {
    const displaced = hooks.some((hook) => legacyHookRefOf(hook)?.legacyId === id);
    if (displaced) {
      throw new PackdeckError(`hook ${id} changed ID after its group matcher was restored; refresh the hook list and preview again.`, "CONFLICT");
    }
    // As for noSuchHook, a hook Packdeck switched off is missing from the list while its record cannot be read.
    if (stash.error !== undefined) throw new PackdeckError(stash.error);
    throw new PackdeckError("Could not match this hook to its current declaration. Refresh the hook list and preview again.", "NOT_FOUND");
  }
  const [target] = resolved;
  return { id: target.id, key: index.keyOf.get(target)!, hook: target, index, stash };
}

export function hookGuardrails(homes: Homes, home: string, hookId: string, unopened?: DiscoverOptions["unopened"]): HookGuardrail[] {
  const fixtures = readGuardrails(home);
  const target = guardrailTarget(homes, home, hookId, fixtures, unopened);
  return guardrailsForHook(target.index, target.hook, fixtures);
}

function requireLocalGuardrail(preview: HookTestPreview): void {
  if (!preview.runnable) throw new PackdeckError(preview.refusedReason ?? "This hook is not runnable.", "REFUSED");
  if (preview.kind !== "command" || preview.useShell || !preview.scriptPath || !preview.scriptSha256) {
    throw new PackdeckError("Saved guardrails need a local command hook with a file Packdeck can hash. They cannot use remote or inline shell hooks.", "REFUSED");
  }
}

export function saveHookGuardrail(homes: Homes, home: string, hookId: string, input: HookGuardrailInput, baseEnv?: NodeJS.ProcessEnv): HookGuardrail {
  if (!input || !validCaseName(input.name) || !validExpectation(input.expect)) throw new PackdeckError("A guardrail needs a short name and an allow or deny expectation.", "INVALID_USAGE");
  if (input.stdinJson !== undefined && (typeof input.stdinJson !== "string" || !validFixtureJson(input.stdinJson))) {
    throw new PackdeckError("Guardrail input must be one JSON object within the hook input size limit.", "INVALID_USAGE");
  }
  if (input.event !== undefined && typeof input.event !== "string") throw new PackdeckError("Guardrail event must be text.", "INVALID_USAGE");
  const options = { dialect: input.dialect, event: input.event, stdinJson: input.stdinJson, baseEnv };
  const fixtures = readGuardrails(home);
  const target = guardrailTarget(homes, home, hookId, fixtures);
  const { preview, hooks: previewHooks, rawHook } = resolvePreviewInternal(homes, home, target.id, options, target.stash);
  const index = indexGuardrailHooks(previewHooks, target.stash);
  const unread = ownerUnread(index, rawHook);
  if (unread) throw unread;
  requireLocalGuardrail(preview);
  const siblings = guardrailsForHook(index, rawHook, fixtures);
  const hookKey = index.keyOf.get(rawHook)!;
  const ownerCheck = resolveGuardrailFixture(index, { hookKey, hookId: preview.hook.id });
  if ((index.byCurrentKey.get(hookKey)?.length ?? 0) !== 1 || ownerCheck.status !== "unique" || ownerCheck.hook !== rawHook) {
    throw new PackdeckError("More than one hook shares this declaration key, so Packdeck cannot safely save a guardrail for it; resolve the duplicate hook first.", "CONFLICT");
  }
  if (siblings.length >= MAX_GUARDRAILS_PER_HOOK || fixtures.filter((fixture) => fixture.hookKey === hookKey).length >= MAX_GUARDRAILS_PER_HOOK) {
    throw new PackdeckError(`A hook can hold up to ${MAX_GUARDRAILS_PER_HOOK} guardrails.`, "REFUSED");
  }
  const name = input.name.trim();
  if (siblings.some((fixture) => fixture.name === name)) throw new PackdeckError("A guardrail with that name already exists for this hook.", "CONFLICT");
  const fixture = { id: randomUUID(), hookId: preview.hook.id, hookKey, name, expect: input.expect, dialect: preview.dialect, event: preview.event, stdinJson: preview.stdinJson };
  writeGuardrails(home, [...fixtures, fixture]);
  return fixture;
}

export function removeHookGuardrail(homes: Homes, home: string, hookId: string, caseId: string): void {
  const fixtures = readGuardrails(home);
  const target = guardrailTarget(homes, home, hookId, fixtures);
  const owned = new Set(guardrailsForHook(target.index, target.hook, fixtures).map((fixture) => fixture.id));
  const remaining = fixtures.filter((fixture) => !owned.has(fixture.id) || fixture.id !== caseId);
  if (remaining.length === fixtures.length) throw ownerUnread(target.index, target.hook) ?? new PackdeckError("No saved guardrail with that ID belongs to this hook.", "NOT_FOUND");
  writeGuardrails(home, remaining);
}

function previewHookGuardrailsInternal(homes: Homes, home: string, hookId: string, baseEnv?: NodeJS.ProcessEnv): { review: HookGuardrailReview; target: ReturnType<typeof guardrailTarget> } {
  const all = readGuardrails(home);
  const target = guardrailTarget(homes, home, hookId, all);
  const fixtures = guardrailsForHook(target.index, target.hook, all);
  if (!fixtures.length) throw ownerUnread(target.index, target.hook) ?? new PackdeckError("Save a guardrail for this hook before verifying it.", "REFUSED");
  const cases = fixtures.map((fixture) => {
    const { dialect, event, stdinJson } = fixture;
    const { preview, hooks: previewHooks, rawHook } = resolvePreviewInternal(homes, home, target.id, { dialect, event, stdinJson, baseEnv }, target.stash);
    requireLocalGuardrail(preview);
    const previewKey = indexGuardrailHooks(previewHooks, target.stash).keyOf.get(rawHook);
    if (previewKey !== target.key) throw new PackdeckError("Hook declaration changed while building the preview. Preview again.", "CONFLICT");
    return { fixture, preview };
  });
  return {
    target,
    review: { cases, previewHash: sha256Text(JSON.stringify(["hook-guardrails-v1", cases.map(({ fixture, preview }) => [fixture, preview.previewHash])])) },
  };
}

export function previewHookGuardrails(homes: Homes, home: string, hookId: string, baseEnv?: NodeJS.ProcessEnv): HookGuardrailReview {
  return previewHookGuardrailsInternal(homes, home, hookId, baseEnv).review;
}

export function guardrailPasses(expect: HookExpectation, actual: HookVerdictKind): boolean {
  return expect === actual;
}

export async function verifyHookGuardrails(homes: Homes, home: string, hookId: string, previewHash: string, signal?: AbortSignal, baseEnv?: NodeJS.ProcessEnv): Promise<HookGuardrailResult[]> {
  if (typeof previewHash !== "string" || !/^[0-9a-f]{64}$/.test(previewHash)) throw new PackdeckError("Preview the saved guardrails first and pass their exact preview hash.", "INVALID_USAGE");
  const { review, target } = previewHookGuardrailsInternal(homes, home, hookId, baseEnv);
  const changed = "Saved guardrails or hook bytes changed since preview; preview again before verifying.";
  if (previewHash !== review.previewHash) throw new PackdeckError(changed, "CONFLICT");
  const saved = JSON.stringify(review.cases.map(({ fixture }) => fixture));
  const results: HookGuardrailResult[] = [];
  for (const { fixture, preview } of review.cases) {
    if (signal?.aborted) throw new PackdeckError("Guardrail verification cancelled.");
    const stash = readStashedHooks(home);
    const currentHooks = scanHooks(homes, home, { stash });
    const currentIndex = indexGuardrailHooks(currentHooks, stash);
    // Asked before the ID and key, which the reviewed hook may have lost because the record cannot be read.
    const unread = ownerUnread(currentIndex, target.hook);
    if (unread) throw unread;
    const currentHook = currentHooks.find((item) => item.id === target.id);
    if (!currentHook || currentIndex.keyOf.get(currentHook) !== target.key) throw new PackdeckError(changed, "CONFLICT");
    if (JSON.stringify(guardrailsForHook(currentIndex, currentHook, readGuardrails(home))) !== saved) throw new PackdeckError(changed, "CONFLICT");
    const { id, name, expect, dialect, event, stdinJson } = fixture;
    const result = await runHookTest(homes, home, preview.hook.id, { dialect, event, stdinJson, baseEnv, previewHash: preview.previewHash, signal }, stash);
    if (result.cancelled) throw new PackdeckError("Guardrail verification cancelled.");
    if (!result.scratchCleanedUp) throw new PackdeckError(`Guardrail verification stopped: Packdeck could not remove scratch folder ${result.cwd}.`);
    if (result.stdoutTruncated) throw new PackdeckError(`Guardrail verification stopped: output was truncated for ${name}.`);
    const { kind: actual, blockNote } = result.verdict;
    results.push({ id, name, expect, actual, passed: guardrailPasses(expect, actual), ...(blockNote ? { blockNote } : {}) });
  }
  return results;
}

// Trim any trailing incomplete multi-byte UTF-8 sequence and guarantee the resulting string's UTF-8 byte
// length never exceeds maxBytes, even if the raw buffer contained invalid octets that expand to U+FFFD.
function decodeBoundedUtf8(raw: Buffer, maxBytes: number, truncated: boolean): string {
  let slice = raw.length > maxBytes ? raw.subarray(0, maxBytes) : raw;
  if (truncated && slice.length > 0) {
    let i = slice.length - 1;
    let cont = 0;
    while (i >= 0 && cont < 3 && (slice[i] & 0xc0) === 0x80) {
      i -= 1;
      cont += 1;
    }
    if (i >= 0) {
      const lead = slice[i];
      const expected = (lead & 0x80) === 0
        ? 1
        : (lead & 0xe0) === 0xc0
          ? 2
          : (lead & 0xf0) === 0xe0
            ? 3
            : (lead & 0xf8) === 0xf0
              ? 4
              : 0;
      const actual = slice.length - i;
      if (expected === 0 || actual < expected) {
        slice = slice.subarray(0, i);
      }
    }
  }
  let text = slice.toString("utf8");
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  // Invalid non-UTF8 binary octets decode to 3-byte U+FFFD; trim code points from the end until <= maxBytes.
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    const candidate = text.slice(0, mid);
    if (Buffer.byteLength(candidate, "utf8") <= maxBytes) lo = mid;
    else hi = mid - 1;
  }
  // Avoid cutting inside a UTF-16 surrogate pair.
  if (lo > 0) {
    const code = text.charCodeAt(lo - 1);
    if (code >= 0xd800 && code <= 0xdbff) lo -= 1;
  }
  return text.slice(0, lo);
}

export function createBoundedStreamCollector(
  maxBytes = MAX_HOOK_OUTPUT_BYTES,
  hardFloodBytes = HARD_FLOOD_BYTES,
  onFlood?: () => void,
) {
  const chunks: Buffer[] = [];
  let keptBytes = 0;
  let totalBytes = 0;
  let truncated = false;
  let flooded = false;
  return {
    push(chunk: Buffer): void {
      totalBytes += chunk.length;
      if (keptBytes < maxBytes) {
        const remaining = maxBytes - keptBytes;
        if (chunk.length <= remaining) {
          chunks.push(chunk);
          keptBytes += chunk.length;
        } else {
          chunks.push(chunk.subarray(0, remaining));
          keptBytes += remaining;
          truncated = true;
        }
      } else {
        truncated = true;
      }
      if (!flooded && totalBytes > hardFloodBytes) {
        flooded = true;
        onFlood?.();
      }
    },
    end(): { text: string; truncated: boolean; totalBytes: number; flooded: boolean } {
      const raw = chunks.length === 0 ? Buffer.alloc(0) : Buffer.concat(chunks, keptBytes);
      return {
        text: decodeBoundedUtf8(raw, maxBytes, truncated),
        truncated,
        totalBytes,
        flooded,
      };
    },
  };
}

function isLikelyBinary(bytes: Buffer): boolean {
  const probe = Math.min(bytes.length, 8192);
  for (let i = 0; i < probe; i += 1) {
    if (bytes[i] === 0) return true;
  }
  return false;
}

function formatAddedFileDiff(text: string): string {
  const rows = splitLines(text);
  if (rows.length > DIFF_MAX_LINES) return "(file too large for line diff)";
  return rows.map((line) => `+${line.replace(/[\r\n]+$/, "")}`).join("\n");
}

// Fresh scratch workspaces always begin empty, so walking once after execution records every created entry.
function collectScratchDiff(rootDir: string): HookScratchDiff {
  const changes: HookScratchDiffEntry[] = [];
  let seenEntries = 0;
  let truncated = false;

  const walk = (current: string, prefix: string): boolean => {
    let items: fs.Dirent[];
    try {
      items = fs.readdirSync(current, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    } catch {
      return false;
    }
    let hasDescendant = false;
    for (const item of items) {
      if (seenEntries >= MAX_DIFF_ENTRIES) {
        truncated = true;
        return hasDescendant;
      }
      const full = path.join(current, item.name);
      const rel = prefix ? `${prefix}/${item.name}` : item.name;
      let lstat: fs.Stats;
      try {
        lstat = fs.lstatSync(full);
      } catch {
        continue;
      }
      seenEntries += 1;
      hasDescendant = true;
      if (lstat.isSymbolicLink()) {
        let target = "";
        try {
          target = fs.readlinkSync(full);
        } catch {
          target = "";
        }
        changes.push({ path: rel, status: "added", kind: "symlink", symlinkTarget: target });
      } else if (lstat.isDirectory()) {
        // Record an empty directory directly; omit non-empty parents because their descendants are listed.
        const childHasEntries = walk(full, rel);
        if (!childHasEntries) {
          changes.push({ path: rel, status: "added", kind: "directory" });
        }
      } else if (lstat.isFile()) {
        const size = lstat.size;
        const fileTruncated = size > MAX_DIFF_FILE_BYTES;
        let bytes: Buffer;
        try {
          if (fileTruncated) {
            const fd = fs.openSync(full, "r");
            try {
              bytes = Buffer.alloc(MAX_DIFF_FILE_BYTES);
              const read = fs.readSync(fd, bytes, 0, MAX_DIFF_FILE_BYTES, 0);
              bytes = bytes.subarray(0, read);
            } finally {
              fs.closeSync(fd);
            }
          } else {
            bytes = fs.readFileSync(full);
          }
        } catch {
          bytes = Buffer.alloc(0);
        }
        const binary = isLikelyBinary(bytes);
        changes.push({
          path: rel,
          status: "added",
          kind: "file",
          size,
          ...(binary ? { binary: true } : {}),
          ...(fileTruncated ? { truncated: true } : {}),
          ...(!binary ? { diff: formatAddedFileDiff(bytes.toString("utf8")) } : {}),
        });
      }
    }
    return hasDescendant;
  };

  walk(rootDir, "");
  const summary = changes.length === 0
    ? "No files changed in scratch workspace."
    : `${changes.length} change${changes.length === 1 ? "" : "s"} in scratch workspace (${changes.length} added)${truncated ? " [truncated]" : ""}.`;
  return { available: true, cwdMode: "scratch", changes, truncated, summary };
}

function asNonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

const ANTIGRAVITY_ALLOWED_KEYS: Record<string, Set<string>> = {
  PreToolUse: new Set(["decision", "reason", "permissionOverrides", "overwrite", "allowTool", "denyReason"]),
  PostToolUse: new Set(["overwriteResult"]),
  SessionStart: new Set(["injectSteps"]),
  PreInvocation: new Set(["injectSteps", "terminationBehavior"]),
  PostInvocation: new Set(["injectSteps", "terminationBehavior"]),
  Stop: new Set(["decision", "reason"]),
};

export interface HookOutcome {
  dialect: HookDialect;
  event: string;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  failClosed?: boolean;
  onFailure?: HookFailureAction;
  enforced?: boolean;
  prompt?: true;
  async?: boolean;
  asyncRewake?: boolean;
  timedOut?: boolean;
  cancelled?: boolean;
  outputLimitExceeded?: boolean;
  startError?: string | null;
  stdoutTruncated?: boolean;
  // Left out for a command hook. Null for an HTTP hook whose request got no response.
  httpStatus?: number | null;
}

function hookFailureConfig(hook: HookRecord): HookFailureConfig {
  return {
    failClosed: hook.failClosed,
    onFailure: hook.onFailure,
    enforced: hook.enforced,
    ...(hook.prompt ? { prompt: true } : {}),
    ...(hook.async ? { async: true } : {}),
    ...(hook.asyncRewake ? { asyncRewake: true } : {}),
  };
}

export function parseHookVerdict(params: HookOutcome): HookVerdict {
  const answered = readHookAnswer(params);
  if (answered.kind === "cancelled") return answered;
  const { blocks, note, dropParsed } = documentedBlocking(params, answered);
  const clean: HookVerdict = dropParsed
    ? (({ updatedInput: _u, ...rest }) => ({ ...rest, parsedJson: null }))(answered)
    : answered;
  return { ...clean, blocksAction: blocks, ...(note ? { blockNote: note } : {}) };
}

type VerdictBase = { dialect: HookDialect; event: string; failPolicy: "fail-open" | "fail-closed" };
type FailedVerdictBase = VerdictBase & { kind: "fail-open" | "fail-closed"; blocksAction: boolean };
type InvalidVerdictBase = VerdictBase & { kind: "invalid-json"; blocksAction: boolean };
interface VerdictContext {
  base: VerdictBase;
  failed: FailedVerdictBase;
  invalid: InvalidVerdictBase;
  httpStatus?: number | null;
}

// What the hook's exit and output say. Here blocksAction means only that the hook answered in a way that blocks where
// the agent lets it.
function readHookAnswer(params: HookOutcome): HookVerdict {
  const { dialect, event, exitCode, stdout, stderr } = params;
  const hookKind: HookKind = params.httpStatus !== undefined ? "http" : "command";
  const failPolicy = defaultFailPolicy(dialect, event, hookKind, params);
  const base: VerdictBase = { dialect, event, failPolicy };
  const effectiveFailPolicy: "fail-open" | "fail-closed" = failureFailsClosed(params) ? "fail-closed" : "fail-open";
  const failed: FailedVerdictBase = {
    ...base,
    failPolicy: effectiveFailPolicy,
    kind: effectiveFailPolicy,
    blocksAction: effectiveFailPolicy === "fail-closed",
  };
  const invalid: InvalidVerdictBase = {
    ...base,
    failPolicy: effectiveFailPolicy,
    kind: "invalid-json",
    blocksAction: effectiveFailPolicy === "fail-closed",
  };
  const ctx: VerdictContext = { base, failed, invalid, httpStatus: params.httpStatus };
  const stderrTrim = stderr.trim();

  if (params.cancelled) {
    return { ...base, kind: "cancelled", blocksAction: false, reason: "Hook test was stopped by user." };
  }
  if (params.timedOut) {
    return { ...failed, reason: `Hook timed out (${effectiveFailPolicy}).` };
  }
  if (params.outputLimitExceeded) {
    return {
      ...failed,
      reason: `Hook output exceeded the ${HARD_FLOOD_BYTES / (1024 * 1024)} MiB hard flood limit (${effectiveFailPolicy}).`,
    };
  }
  if (params.startError) {
    return { ...failed, reason: `Hook execution failed: ${params.startError} (${effectiveFailPolicy}).` };
  }
  if (params.httpStatus !== undefined && params.httpStatus !== null && (params.httpStatus < 200 || params.httpStatus >= 300)) {
    return { ...failed, reason: `HTTP hook returned status ${params.httpStatus} (${effectiveFailPolicy}).` };
  }

  // Exit code semantics differ by harness dialect:
  // - Antigravity treats every non-zero exit code as an execution error (fail-open / fail-closed).
  // - Claude Code, Grok Build, Codex, Cursor, and Copilot treat exit code 2 as a deny on the events it can block.
  // - On other non-zero exit codes, Claude Code lets valid JSON fields decide (unless the event is WorktreeCreate or
  //   WorktreeRemove, or onFailure is "block" on an event where hook failures can block), and the Grok Build terminal
  //   honors a PreToolUse deny, UserPromptSubmit block or Stop decision (including additionalContext feedback) on stdout.
  if (exitCode !== 0 && exitCode !== null) {
    if (exitCode === 2 && dialect !== "antigravity") {
      return {
        ...base,
        kind: "deny",
        blocksAction: true,
        reason: stderrTrim || stdout.trim() || "Exited with code 2.",
      };
    }
    if (params.httpStatus === undefined && (dialect === "claude" || dialect === "grok")) {
      const parsed = parseJsonObject(stdout);
      if (parsed) {
        const docEvent = documentedEvent(dialect, event);
        const candidate = parseClaudeFamilyJson(parsed, ctx);
        if (dialect === "claude") {
          const failBlocks = configuredFailClosed("claude", params, "command") && failureSettingCanBlock("claude", event);
          if (!failBlocks && docEvent !== "WorktreeCreate" && docEvent !== "WorktreeRemove" && candidate.kind !== "invalid-json") {
            return candidate;
          }
        } else if (docEvent === "Stop" || docEvent === "SubagentStop" || docEvent === "SubagentEnd") {
          if (candidate.kind !== "invalid-json") return candidate;
        } else if (
          (docEvent === "PreToolUse" || docEvent === "UserPromptSubmit")
          && candidate.kind === "deny"
          && documentedBlocking(params, candidate).blocks
        ) {
          return candidate;
        }
      }
    }
    return { ...failed, reason: stderrTrim || `Hook exited with code ${exitCode} (${effectiveFailPolicy}).` };
  }
  if (exitCode === null) {
    return { ...failed, reason: stderrTrim || `Hook terminated by signal (${effectiveFailPolicy}).` };
  }

  // Claude Code WorktreeCreate command hooks print the worktree path as the last ANSI-stripped non-empty stdout line
  // instead of a JSON decision; no path makes worktree creation fail.
  if (dialect === "claude" && documentedEvent("claude", event) === "WorktreeCreate" && params.httpStatus === undefined) {
    const worktreePath = extractClaudeWorktreePath(stdout);
    if (!worktreePath) {
      return {
        ...failed,
        parsedJson: null,
        reason: `WorktreeCreate hook returned no worktree path (${effectiveFailPolicy}).`,
      };
    }
    return {
      ...base,
      kind: "allow",
      blocksAction: false,
      parsedJson: null,
      reason: `WorktreeCreate returned path ${worktreePath}.`,
    };
  }

  const trimmed = stdout.trim();
  if (!trimmed) {
    if (emptyStdoutFailsClosed(dialect, event, params, hookKind)) {
      const noPath = dialect === "claude" && documentedEvent("claude", event) === "WorktreeCreate";
      return {
        ...failed,
        parsedJson: null,
        reason: noPath
          ? `WorktreeCreate hook returned no worktree path (${effectiveFailPolicy}).`
          : "Hook exited 0 with no output (fail-closed).",
      };
    }
    return {
      ...base,
      kind: "allow",
      blocksAction: false,
      parsedJson: null,
      reason: "Exited 0 with empty stdout (allow).",
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch (error) {
    const parseError = error instanceof Error ? error.message : String(error);
    return {
      ...invalid,
      parsedJson: null,
      parseError,
      reason: params.stdoutTruncated
        ? `Invalid JSON on stdout after 256 KiB output truncation (${parseError}).`
        : `Invalid JSON on stdout (${parseError}).`,
    };
  }
  if (!isRecord(parsed)) {
    return {
      ...invalid,
      parsedJson: null,
      parseError: "Hook stdout JSON must be an object",
      reason: "Hook stdout JSON must be a JSON object.",
    };
  }

  if (dialect === "antigravity") {
    const agyEvent = documentedEvent(dialect, event);
    return parseAntigravityJson(parsed, {
      ...ctx,
      base: { ...base, event: agyEvent },
      failed: { ...failed, event: agyEvent },
      invalid: { ...invalid, event: agyEvent },
    });
  }
  if (dialect === "cursor") {
    return parseCursorJson(parsed, ctx);
  }
  if (dialect === "copilot") {
    return parseCopilotJson(parsed, ctx);
  }
  return parseClaudeFamilyJson(parsed, ctx);
}

function parseAntigravityJson(
  obj: Record<string, unknown>,
  ctx: VerdictContext,
): HookVerdict {
  const { base, failed, invalid } = ctx;
  const allowedKeys = ANTIGRAVITY_ALLOWED_KEYS[base.event];
  const unknownKeys = allowedKeys ? Object.keys(obj).filter((k) => !allowedKeys.has(k)) : [];

  if (base.event === "PreToolUse") {
    if (obj.decision !== undefined && typeof obj.decision !== "string") {
      return {
        ...invalid,
        parsedJson: obj,
        parseError: "Antigravity PreToolUse decision must be a string",
        reason: "Antigravity PreToolUse decision must be a string.",
      };
    }
    const rawDecision = typeof obj.decision === "string" ? obj.decision.toLowerCase() : undefined;
    const validDecision = rawDecision === "allow" || rawDecision === "deny" || rawDecision === "ask" || rawDecision === "force_ask";
    if (rawDecision !== undefined && !validDecision) {
      return {
        ...invalid,
        parsedJson: obj,
        parseError: `Unrecognized Antigravity decision "${obj.decision}"`,
        reason: `Unrecognized Antigravity PreToolUse decision "${String(obj.decision)}".`,
      };
    }
    // Antigravity ignores unknown keys on user/workspace PreToolUse only when an explicit valid decision is present.
    if (unknownKeys.length > 0 && !validDecision) {
      return {
        ...invalid,
        parsedJson: obj,
        parseError: `Unknown protojson keys: ${unknownKeys.join(", ")}`,
        reason: `Antigravity strict protojson rejected unknown keys: ${unknownKeys.join(", ")}.`,
      };
    }
    const reason = asNonEmptyString(obj.reason) ?? asNonEmptyString(obj.denyReason);
    const permissionOverrides = Array.isArray(obj.permissionOverrides)
      ? obj.permissionOverrides.filter((item): item is string => typeof item === "string")
      : undefined;
    const legacyDeny = obj.allowTool === false || (typeof obj.denyReason === "string" && obj.denyReason.length > 0 && obj.allowTool !== true);
    if (rawDecision === "deny" || (!rawDecision && legacyDeny)) {
      return { ...base, kind: "deny", blocksAction: true, reason: reason ?? "Denied by Antigravity hook.", parsedJson: obj };
    }
    if (rawDecision === "ask" || rawDecision === "force_ask") {
      return {
        ...base,
        kind: "ask",
        blocksAction: false,
        reason: reason ?? `Requested confirmation (${rawDecision}).`,
        ...(permissionOverrides ? { permissionOverrides } : {}),
        parsedJson: obj,
      };
    }
    if (isRecord(obj.overwrite) && Object.keys(obj.overwrite).length > 0) {
      return {
        ...base,
        kind: "rewrite",
        blocksAction: false,
        updatedInput: obj.overwrite,
        reason: reason ?? "Hook overwrote tool arguments.",
        ...(permissionOverrides ? { permissionOverrides } : {}),
        parsedJson: obj,
      };
    }
    if (base.failPolicy === "fail-closed" && Object.keys(obj).length > 0 && !rawDecision && obj.allowTool !== true) {
      return {
        ...failed,
        reason: "Fail-closed Antigravity PreToolUse hook returned non-empty JSON without an explicit decision.",
        parsedJson: obj,
      };
    }
    return {
      ...base,
      kind: "allow",
      blocksAction: false,
      reason: reason ?? "Allowed by Antigravity hook.",
      ...(permissionOverrides ? { permissionOverrides } : {}),
      parsedJson: obj,
    };
  }

  if (unknownKeys.length > 0) {
    return {
      ...invalid,
      parsedJson: obj,
      parseError: `Unknown protojson keys: ${unknownKeys.join(", ")}`,
      reason: `Antigravity ${base.event} strict protojson rejected unknown keys: ${unknownKeys.join(", ")}.`,
    };
  }

  if (base.event === "PostToolUse") {
    if (typeof obj.overwriteResult === "string") {
      return {
        ...base,
        kind: "rewrite",
        blocksAction: false,
        overwriteResult: obj.overwriteResult,
        reason: "Hook overwrote tool result.",
        parsedJson: obj,
      };
    }
    return { ...base, kind: "allow", blocksAction: false, reason: "PostToolUse completed with no overwrite.", parsedJson: obj };
  }

  if (base.event === "Stop") {
    if (obj.decision !== undefined && typeof obj.decision !== "string") {
      return {
        ...invalid,
        parsedJson: obj,
        parseError: "Antigravity Stop decision must be a string",
        reason: "Antigravity Stop decision must be a string.",
      };
    }
    const decision = typeof obj.decision === "string" ? obj.decision.toLowerCase() : undefined;
    if (decision !== undefined && !["", "continue", "allow", "stop"].includes(decision)) {
      return {
        ...invalid,
        parsedJson: obj,
        parseError: `Unrecognized Antigravity Stop decision "${obj.decision}"`,
        reason: `Unrecognized Antigravity Stop decision "${String(obj.decision)}".`,
      };
    }
    const reason = asNonEmptyString(obj.reason);
    if (decision === "continue") {
      return {
        ...base,
        kind: "deny",
        blocksAction: true,
        reason: reason ?? "Stop blocked (decision: continue).",
        parsedJson: obj,
      };
    }
    return { ...base, kind: "allow", blocksAction: false, reason: reason ?? "Allowed stop.", parsedJson: obj };
  }

  if (obj.terminationBehavior !== undefined && typeof obj.terminationBehavior !== "string") {
    return {
      ...invalid,
      parsedJson: obj,
      parseError: "Antigravity terminationBehavior must be a string",
      reason: "Antigravity terminationBehavior must be a string.",
    };
  }
  const term = typeof obj.terminationBehavior === "string" ? obj.terminationBehavior.toLowerCase() : "";
  const injectSteps = Array.isArray(obj.injectSteps) ? obj.injectSteps : [];
  if (term && term !== "terminate" && term !== "force_continue") {
    return {
      ...invalid,
      parsedJson: obj,
      parseError: `Unrecognized terminationBehavior "${obj.terminationBehavior}"`,
      reason: `Unrecognized Antigravity terminationBehavior "${String(obj.terminationBehavior)}".`,
    };
  }
  if (term === "terminate") {
    return {
      ...base,
      kind: "deny",
      blocksAction: true,
      ...(injectSteps.length > 0 ? { injectedContext: injectSteps } : {}),
      reason: "Antigravity hook requested termination (terminationBehavior: terminate).",
      parsedJson: obj,
    };
  }
  if (injectSteps.length > 0) {
    return {
      ...base,
      kind: "inject",
      blocksAction: false,
      injectedContext: injectSteps,
      reason: term === "force_continue"
        ? `Injected ${injectSteps.length} step(s) and forced continuation.`
        : `Injected ${injectSteps.length} step(s).`,
      parsedJson: obj,
    };
  }
  return {
    ...base,
    kind: "allow",
    blocksAction: false,
    reason: term === "force_continue" ? "Forced continuation (force_continue)." : "Allowed by Antigravity hook.",
    parsedJson: obj,
  };
}

function parseCursorJson(
  obj: Record<string, unknown>,
  ctx: VerdictContext,
): HookVerdict {
  const { base, invalid } = ctx;
  const userMessage = asNonEmptyString(obj.user_message) ?? asNonEmptyString(obj.userMessage);
  const agentMessage = asNonEmptyString(obj.agent_message) ?? asNonEmptyString(obj.agentMessage);
  const reason = userMessage ?? agentMessage ?? asNonEmptyString(obj.reason);
  const messages = {
    ...(userMessage ? { userMessage } : {}),
    ...(agentMessage ? { agentMessage } : {}),
  };

  if (obj.continue === false) {
    return { ...base, kind: "deny", blocksAction: true, continue: false, reason: reason ?? "Returned continue: false.", ...messages, parsedJson: obj };
  }

  const rawPermVal = obj.permission !== undefined ? obj.permission : obj.decision;
  if (rawPermVal !== undefined && typeof rawPermVal !== "string") {
    return {
      ...invalid,
      parsedJson: obj,
      parseError: `${DESKTOP} hook permission/decision must be a string`,
      reason: `${DESKTOP} hook permission/decision must be a string.`,
      ...messages,
    };
  }
  const rawPerm = typeof rawPermVal === "string" ? rawPermVal.toLowerCase() : undefined;

  if (rawPerm !== undefined && !["allow", "deny", "block", "ask"].includes(rawPerm)) {
    return {
      ...invalid,
      parsedJson: obj,
      parseError: `Unrecognized ${DESKTOP} permission "${rawPerm}"`,
      reason: `Unrecognized ${DESKTOP} hook permission "${rawPerm}".`,
    };
  }
  if (rawPerm === "deny" || rawPerm === "block") {
    return { ...base, kind: "deny", blocksAction: true, reason: reason ?? `Denied by ${DESKTOP} hook.`, ...messages, parsedJson: obj };
  }
  // Permission hooks fail closed on any answer missing a valid permission field, even when failClosed is false.
  if (isCursorPermissionEvent(base.event) && (typeof obj.permission !== "string" || !["allow", "deny", "ask"].includes(obj.permission))) {
    return {
      ...invalid,
      parsedJson: obj,
      parseError: `${DESKTOP} permission hook requires permission "allow", "deny", or "ask"`,
      reason: `${DESKTOP} permission hooks require a valid permission ("allow", "deny", or "ask").`,
      ...messages,
    };
  }
  if (rawPerm === "ask") {
    return { ...base, kind: "ask", blocksAction: false, reason: reason ?? "Hook requested user confirmation.", ...messages, parsedJson: obj };
  }

  const updatedInput = obj.updated_input !== undefined && obj.updated_input !== null
    ? obj.updated_input
    : obj.updatedInput !== undefined && obj.updatedInput !== null
      ? obj.updatedInput
      : undefined;
  if (updatedInput !== undefined) {
    return {
      ...base,
      kind: "rewrite",
      blocksAction: false,
      updatedInput,
      reason: reason ?? `${DESKTOP} hook rewrote tool input.`,
      ...messages,
      parsedJson: obj,
    };
  }

  const injected = asNonEmptyString(obj.followup_message)
    ?? asNonEmptyString(obj.additional_context)
    ?? asNonEmptyString(obj.additionalContext);
  if (injected) {
    return {
      ...base,
      kind: "inject",
      blocksAction: false,
      injectedContext: injected,
      reason: reason ?? `${DESKTOP} hook injected context.`,
      ...messages,
      parsedJson: obj,
    };
  }

  return { ...base, kind: "allow", blocksAction: false, reason: reason ?? `Allowed by ${DESKTOP} hook.`, ...messages, parsedJson: obj };
}

function parseCopilotJson(
  obj: Record<string, unknown>,
  ctx: VerdictContext,
): HookVerdict {
  const { base, invalid } = ctx;
  const isPermReq = documentedEvent("copilot", base.event) === "permissionRequest";
  const reason = asNonEmptyString(obj.permissionDecisionReason)
    ?? (isPermReq ? asNonEmptyString(obj.message) : undefined)
    ?? asNonEmptyString(obj.reason);
  if (obj.continue === false) {
    return { ...base, kind: "deny", blocksAction: true, continue: false, reason: reason ?? "Returned continue: false.", parsedJson: obj };
  }
  const rawDecisionVal = obj.permissionDecision !== undefined ? obj.permissionDecision : obj.decision;
  if (rawDecisionVal !== undefined && typeof rawDecisionVal !== "string") {
    return {
      ...invalid,
      parsedJson: obj,
      parseError: "Copilot hook permissionDecision/decision must be a string",
      reason: "Copilot hook permissionDecision/decision must be a string.",
    };
  }
  const rawDecision = typeof rawDecisionVal === "string" ? rawDecisionVal.toLowerCase() : undefined;

  if (rawDecision !== undefined && !["allow", "deny", "block", "ask"].includes(rawDecision)) {
    return {
      ...invalid,
      parsedJson: obj,
      parseError: `Unrecognized Copilot permissionDecision "${rawDecision}"`,
      reason: `Unrecognized Copilot permissionDecision "${rawDecision}".`,
    };
  }
  // Copilot documents behavior only on permissionRequest; other events ignore unsupported verdict fields.
  if (isPermReq && obj.behavior !== undefined && typeof obj.behavior !== "string") {
    return {
      ...invalid,
      parsedJson: obj,
      parseError: "Copilot hook behavior must be a string",
      reason: "Copilot hook behavior must be a string.",
    };
  }
  const rawBehavior = typeof obj.behavior === "string" ? obj.behavior.toLowerCase() : undefined;
  if (isPermReq && rawBehavior !== undefined && rawBehavior !== "allow" && rawBehavior !== "deny") {
    return {
      ...invalid,
      parsedJson: obj,
      parseError: `Unrecognized Copilot behavior "${rawBehavior}"`,
      reason: `Unrecognized Copilot behavior "${rawBehavior}".`,
    };
  }
  if (rawDecision === "deny" || rawDecision === "block" || (isPermReq && rawBehavior === "deny")) {
    return { ...base, kind: "deny", blocksAction: true, reason: reason ?? "Denied by Copilot hook.", parsedJson: obj };
  }
  if (rawDecision === "ask") {
    return { ...base, kind: "ask", blocksAction: false, reason: reason ?? "Copilot hook requested user confirmation.", parsedJson: obj };
  }
  const updatedInput = obj.modifiedArgs !== undefined && obj.modifiedArgs !== null
    ? obj.modifiedArgs
    : obj.updatedInput !== undefined && obj.updatedInput !== null
      ? obj.updatedInput
      : undefined;
  if (updatedInput !== undefined) {
    return { ...base, kind: "rewrite", blocksAction: false, updatedInput, reason: reason ?? "Copilot hook modified tool arguments.", parsedJson: obj };
  }
  const injected = asNonEmptyString(obj.additionalContext) ?? asNonEmptyString(obj.systemMessage);
  if (injected) {
    return { ...base, kind: "inject", blocksAction: false, injectedContext: injected, reason: reason ?? "Copilot hook injected context.", parsedJson: obj };
  }
  // Keep a lone behavior: deny on other events as a non-blocking denial so documentedBlocking explains why.
  if (!isPermReq && rawDecision === undefined && rawBehavior === "deny") {
    return { ...base, kind: "deny", blocksAction: true, reason: reason ?? "Denied by Copilot hook.", parsedJson: obj };
  }
  return { ...base, kind: "allow", blocksAction: false, reason: reason ?? "Allowed by Copilot hook.", parsedJson: obj };
}

function parseClaudeFamilyJson(
  obj: Record<string, unknown>,
  ctx: VerdictContext,
): HookVerdict {
  const { base, invalid, httpStatus } = ctx;
  const hso = isRecord(obj.hookSpecificOutput) ? obj.hookSpecificOutput : null;
  // WorktreeCreate HTTP hooks do not use allow/block decisions; creation fails unless hookSpecificOutput carries a path.
  if (base.dialect === "claude" && documentedEvent("claude", base.event) === "WorktreeCreate" && httpStatus !== undefined) {
    const worktreePath = hso?.hookEventName === "WorktreeCreate" ? asNonEmptyString(hso.worktreePath) : undefined;
    if (!worktreePath) {
      return {
        ...invalid,
        parsedJson: obj,
        parseError: 'WorktreeCreate HTTP hook requires hookSpecificOutput.hookEventName "WorktreeCreate" and a non-empty worktreePath',
        reason: 'Claude Code WorktreeCreate HTTP hooks require hookSpecificOutput with hookEventName: "WorktreeCreate" and a non-empty worktreePath.',
      };
    }
    return { ...base, kind: "allow", blocksAction: false, reason: `WorktreeCreate returned path ${worktreePath}.`, parsedJson: obj };
  }
  const docEvent = documentedEvent(base.dialect, base.event);
  const hsoDecision = isRecord(hso?.decision) ? hso.decision : null;
  const isPermReq = (base.dialect === "claude" || base.dialect === "codex") && docEvent === "PermissionRequest";
  // On non-PermissionRequest events, read a decision object only for a deny attempt so documentedBlocking can explain
  // why it does not block; any other decision object falls through as invalid JSON, matching Codex's deny_unknown_fields.
  const useDecisionObject = hsoDecision !== null
    && (isPermReq || (hso?.permissionDecision === undefined && obj.permissionDecision === undefined
      && typeof hsoDecision.behavior === "string" && hsoDecision.behavior.toLowerCase() === "deny"));
  const reason = asNonEmptyString(hso?.permissionDecisionReason)
    ?? (useDecisionObject ? asNonEmptyString(hsoDecision?.message) : undefined)
    ?? asNonEmptyString(obj.permissionDecisionReason)
    ?? asNonEmptyString(obj.stopReason)
    ?? asNonEmptyString(obj.reason);

  // In Codex's Rust schema, optional decision fields accept JSON null as absent.
  const codexNull = base.dialect === "codex";
  const hsoPerm = codexNull && docEvent === "PreToolUse" && hso?.permissionDecision === null ? undefined : hso?.permissionDecision;
  const hsoDec = codexNull && isPermReq && hso?.decision === null ? undefined : hso?.decision;
  const topDec = codexNull && obj.decision === null ? undefined : obj.decision;
  const codexPreNested = codexNull && docEvent === "PreToolUse" && hso !== null && codexPreToolUseUsesNested(hso);
  const rawPermVal = useDecisionObject
    ? hsoDecision.behavior
    : hsoPerm !== undefined
      ? hsoPerm
      : codexPreNested
        ? undefined
        : obj.permissionDecision !== undefined
          ? obj.permissionDecision
          : hsoDec !== undefined
            ? hsoDec
            : topDec;
  // Reuse codexJsonRefusal across Codex invalid-json branches on schema-modeled events so malformed/unrecognized
  // decisions and refused non-denials report one accurate field-naming refusal instead of generic or conflicting strings.
  const codexInvalid = (): HookVerdict | null => {
    if (base.dialect !== "codex") return null;
    const refusal = codexJsonRefusal(docEvent, base.event, obj);
    if (!refusal) return null;
    return {
      ...invalid,
      parsedJson: obj,
      parseError: refusal,
    };
  };
  if ((useDecisionObject || rawPermVal !== undefined) && typeof rawPermVal !== "string") {
    const codexErr = codexInvalid();
    if (codexErr) return codexErr;
    const field = useDecisionObject ? "decision.behavior" : "permissionDecision/decision";
    return {
      ...invalid,
      parsedJson: obj,
      parseError: `Hook ${field} must be a string`,
      reason: `Hook ${field} must be a string.`,
    };
  }
  const rawPerm = typeof rawPermVal === "string" ? rawPermVal.toLowerCase() : undefined;
  const validPerms = useDecisionObject
    ? ["allow", "deny"]
    : ["allow", "approve", "deny", "block", "ask", "force_ask", "defer"];

  if (rawPerm !== undefined && !validPerms.includes(rawPerm)) {
    const codexErr = codexInvalid();
    if (codexErr) return codexErr;
    const field = useDecisionObject ? "decision.behavior" : "decision";
    return {
      ...invalid,
      parsedJson: obj,
      parseError: `Unrecognized ${field} "${rawPerm}"`,
      reason: `Unrecognized hook ${field} "${rawPerm}".`,
    };
  }

  const stopReason = asNonEmptyString(obj.stopReason);
  if (rawPerm === "deny" || rawPerm === "block") {
    return {
      ...base,
      kind: "deny",
      blocksAction: true,
      ...(obj.continue === false ? { continue: false } : {}),
      ...(stopReason ? { stopReason } : {}),
      reason: reason ?? "Denied by hook.",
      parsedJson: obj,
    };
  }
  // Claude Code validates hookSpecificOutput.hookEventName before honoring continue: false or non-denials (PreToolUse
  // also matches PreSkillShellCommand). For Codex events without a modeled output schema (SessionEnd, PreModelRequest,
  // PostModelRequest, or unknown events), Codex ignores observer stdout; Packdeck still checks hookEventName here
  // before continue: false to preserve saved guardrail verdicts rather than turning malformed output into deny.
  if (hso !== null && (base.dialect === "claude" || (base.dialect === "codex" && !isCodexModeledEvent(docEvent)))) {
    const hsoNamed = hso.hookEventName === docEvent
      || (base.dialect === "claude" && docEvent === "PreSkillShellCommand" && hso.hookEventName === "PreToolUse");
    if (!hsoNamed) {
      return {
        ...invalid,
        parsedJson: obj,
        parseError: `${docEvent} hookSpecificOutput requires hookEventName "${docEvent}"`,
        reason: `${docEvent} hookSpecificOutput requires hookEventName: "${docEvent}".`,
      };
    }
  }
  if (obj.continue === false) {
    return {
      ...base,
      kind: "deny",
      blocksAction: true,
      continue: false,
      ...(stopReason ? { stopReason } : {}),
      reason: reason ?? "Returned continue: false.",
      parsedJson: obj,
    };
  }
  const codexRefused = codexInvalid();
  if (codexRefused) return codexRefused;
  if (base.dialect === "codex") {
    const unmodeledRefusal = codexUnmodeledControlRefusal(docEvent, obj);
    if (unmodeledRefusal) {
      return {
        ...invalid,
        parsedJson: obj,
        parseError: unmodeledRefusal,
        reason: `${unmodeledRefusal}.`,
      };
    }
  }
  if (rawPerm === "ask" || rawPerm === "force_ask" || rawPerm === "defer") {
    return { ...base, kind: "ask", blocksAction: false, reason: reason ?? "Hook requested confirmation.", parsedJson: obj };
  }

  const updatedInput = useDecisionObject
    ? (base.dialect === "claude" && hsoDecision.updatedInput !== undefined && hsoDecision.updatedInput !== null
        ? hsoDecision.updatedInput
        : undefined)
    : hso?.updatedInput !== undefined && hso.updatedInput !== null
      ? hso.updatedInput
      : obj.updatedInput !== undefined && obj.updatedInput !== null
        ? obj.updatedInput
        : obj.updated_input !== undefined && obj.updated_input !== null
          ? obj.updated_input
          : undefined;
  if (updatedInput !== undefined) {
    return {
      ...base,
      kind: "rewrite",
      blocksAction: false,
      updatedInput,
      reason: reason ?? "Hook rewrote tool input.",
      parsedJson: obj,
    };
  }

  const injected = asNonEmptyString(hso?.additionalContext)
    ?? asNonEmptyString(obj.additionalContext)
    ?? asNonEmptyString(obj.systemMessage);
  if (injected) {
    const blocksStop = asNonEmptyString(hso?.additionalContext) !== undefined && (
      (base.dialect === "grok" && (docEvent === "Stop" || docEvent === "SubagentStop" || docEvent === "SubagentEnd"))
      || (base.dialect === "claude" && (docEvent === "Stop" || docEvent === "SubagentStop") && rawPerm === undefined)
    );
    return {
      ...base,
      kind: "inject",
      blocksAction: blocksStop,
      injectedContext: injected,
      reason: reason ?? "Hook injected additional context.",
      parsedJson: obj,
    };
  }

  return {
    ...base,
    kind: "allow",
    blocksAction: false,
    reason: reason ?? "Allowed by hook.",
    parsedJson: obj,
  };
}

function normalizeHostForCheck(hostname: string): string {
  return hostname
    .trim()
    .replace(/^\[|\]$/g, "")
    .toLowerCase()
    .replace(/(?:%25|%).*$/, "")
    .replace(/\.+$/, "");
}

function isLoopbackHost(hostname: string): boolean {
  const bare = normalizeHostForCheck(hostname);
  if (bare === "localhost" || bare === "::1") return true;
  if (net.isIPv4(bare) && bare.startsWith("127.")) return true;
  const groups = expandV6(bare);
  if (!groups) return false;
  if (groups.slice(0, 7).every((g) => g === 0) && groups[7] === 1) return true;
  if (groups.slice(0, 5).every((g) => g === 0) && groups[5] === 0xffff && (groups[6] >>> 8) === 127) return true;
  return false;
}

export function isBlockedMetadataHost(hostname: string): boolean {
  const bare = normalizeHostForCheck(hostname);
  if (!bare) return false;
  if (bare === "metadata.google.internal" || bare.endsWith(".metadata.google.internal")) return true;
  if (bare === "metadata.goog" || bare.endsWith(".metadata.goog")) return true;
  if (net.isIPv4(bare)) return bare.startsWith("169.254.");
  const groups = expandV6(bare);
  if (!groups) return false;
  if ((groups[0] & 0xffc0) === 0xfe80) return true;
  const isLinkLocalV4 = (high: number): boolean => (high >>> 8) === 169 && (high & 255) === 254;
  // IPv4-mapped (::ffff:0:0/96) and deprecated IPv4-compatible (::/96)
  if (groups.slice(0, 5).every((g) => g === 0) && (groups[5] === 0xffff || groups[5] === 0)) {
    return isLinkLocalV4(groups[6]);
  }
  // IPv4-translated (::ffff:0:0:0/96)
  if (groups[0] === 0 && groups[1] === 0 && groups[2] === 0 && groups[3] === 0 && groups[4] === 0xffff && groups[5] === 0) {
    return isLinkLocalV4(groups[6]);
  }
  // NAT64 well-known prefix (64:ff9b::/96)
  if (groups[0] === 0x0064 && groups[1] === 0xff9b && groups.slice(2, 6).every((g) => g === 0)) {
    return isLinkLocalV4(groups[6]);
  }
  // 6to4 (2002::/16)
  if (groups[0] === 0x2002) {
    return isLinkLocalV4(groups[1]);
  }
  return false;
}

function quoteCmdBatchArg(arg: string): string {
  if (/[\r\n\0]/.test(arg)) {
    throw new PackdeckError("Windows batch hook arguments cannot contain newlines or NUL bytes.", "INVALID_USAGE");
  }
  if (arg === "") return '""';
  if (!/[\s"&|<>()^%!;,]/.test(arg)) return arg;
  // Keep spaces and cmd metacharacters inside double quotes; escape % and ! outside quotes so cmd.exe
  // does not expand variables, and double embedded quotes so quote state remains balanced.
  let out = "";
  let inSegment = false;
  for (let i = 0; i < arg.length; i += 1) {
    const ch = arg[i];
    if (ch === "%" || ch === "!") {
      if (inSegment) {
        out += '"';
        inSegment = false;
      }
      out += `^${ch}`;
    } else if (ch === '"') {
      if (!inSegment) {
        out += '"';
        inSegment = true;
      }
      out += '""';
    } else {
      if (!inSegment) {
        out += '"';
        inSegment = true;
      }
      out += ch;
    }
  }
  if (inSegment) out += '"';
  return out;
}

export function buildWindowsJobCommandLine(argv: string[], env: NodeJS.ProcessEnv, useShell = false): string {
  if (argv.length === 0) return "";
  const [command, ...rest] = argv;
  const isFile = (file: string) => {
    try {
      return fs.statSync(file).isFile();
    } catch {
      return false;
    }
  };
  let resolved: string | null = null;
  if (path.isAbsolute(command) || /[\\/]/.test(command)) {
    resolved = isFile(command) ? path.resolve(command) : command;
  } else {
    const pathKey = Object.keys(env).find((key) => key.toUpperCase() === "PATH");
    const hasExt = /\.(?:com|exe|cmd|bat)$/i.test(command);
    const names = hasExt ? [command] : [`${command}.com`, `${command}.exe`, `${command}.cmd`, `${command}.bat`];
    for (const dir of (pathKey ? env[pathKey] ?? "" : "").split(";").filter(Boolean)) {
      for (const name of names) {
        const candidate = path.join(dir, name);
        if (isFile(candidate)) {
          resolved = candidate;
          break;
        }
      }
      if (resolved) break;
    }
  }
  const target = resolved ?? command;
  // cmd.exe /d /s /c strips only the outermost pair of double quotes and does not parse MSVC \" escapes.
  if (useShell && rest.length >= 2 && /^(?:.*[/\\])?cmd(?:\.exe)?$/i.test(target) && rest[0].toLowerCase() === "/d") {
    const shellCmd = rest[rest.length - 1];
    if (/[\r\n\0]/.test(shellCmd)) {
      throw new PackdeckError("Windows shell hook commands cannot contain newlines or NUL bytes.", "INVALID_USAGE");
    }
    return `${quoteWindowsArgument(target)} /d /s /c "${shellCmd}"`;
  }
  if (/\.(?:cmd|bat)$/i.test(target)) {
    const cmd = path.win32.join(env.SystemRoot ?? process.env.SystemRoot ?? "C:\\Windows", "System32", "cmd.exe");
    if (/["\r\n\0%!]/.test(target)) {
      throw new PackdeckError("Windows batch hook path contains characters unsupported by cmd.exe.", "INVALID_USAGE");
    }
    const quotedTarget = /[\s&|<>()^;,]/.test(target) ? `"${target}"` : target;
    const inner = [quotedTarget, ...rest.map(quoteCmdBatchArg)].join(" ");
    return `${quoteWindowsArgument(cmd)} /d /s /c "${inner}"`;
  }
  return [target, ...rest].map(quoteWindowsArgument).join(" ");
}

interface RawProcessResult {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  durationMs: number;
  timedOut: boolean;
  cancelled: boolean;
  outputLimitExceeded: boolean;
  startError: string | null;
  stdout: string;
  stderr: string;
  stdoutTruncated: boolean;
  stderrTruncated: boolean;
  stdoutTotalBytes: number;
  stderrTotalBytes: number;
}

function executeInProcessGroup(params: {
  argv: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  stdin: string;
  timeoutMs: number;
  signal?: AbortSignal;
  stopGraceMs?: number;
  stopConfirmMs?: number;
}): Promise<RawProcessResult> {
  const { argv, cwd, env, stdin, timeoutMs, signal } = params;
  const graceMs = params.stopGraceMs ?? STOP_GRACE_MS;
  const confirmMs = params.stopConfirmMs ?? STOP_CONFIRM_MS;

  if (signal?.aborted) {
    return Promise.resolve({
      exitCode: null,
      signal: null,
      durationMs: 0,
      timedOut: false,
      cancelled: true,
      outputLimitExceeded: false,
      startError: null,
      stdout: "",
      stderr: "",
      stdoutTruncated: false,
      stderrTruncated: false,
      stdoutTotalBytes: 0,
      stderrTotalBytes: 0,
    });
  }

  return new Promise<RawProcessResult>((resolve, reject) => {
    let startedAt = Date.now();
    let timer: NodeJS.Timeout | undefined;
    let timedOut = false;
    let cancelled = false;
    let outputLimitExceeded = false;
    let ending = false;
    let closed = false;
    let groupGone = false;
    let settled = false;
    let exitCode: number | null = null;
    let exitSignal: NodeJS.Signals | null = null;
    let startError: string | null = null;

    const child = spawn(argv[0], argv.slice(1), {
      cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
      detached: true,
    });

    const settle = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      fn();
    };

    const giveUp = () => settle(() => {
      child.stdin.destroy();
      child.stdout.destroy();
      child.stderr.destroy();
      child.unref();
      reject(new StopNotConfirmed("Packdeck could not confirm that the hook test script and the programs it started have stopped"));
    });

    const sendGroup = (sig: NodeJS.Signals | 0): boolean => {
      if (!child.pid || child.pid <= 1) return false;
      try {
        process.kill(-child.pid, sig);
        return true;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "ESRCH") return false;
        if (code === "EPERM") return true;
        throw error;
      }
    };

    const finish = () => {
      if (!closed || !groupGone) return;
      settle(() => {
        const out = stdoutCol.end();
        const err = stderrCol.end();
        resolve({
          exitCode,
          signal: exitSignal,
          durationMs: Math.max(0, Date.now() - startedAt),
          timedOut,
          cancelled,
          outputLimitExceeded: outputLimitExceeded || out.flooded || err.flooded,
          startError,
          stdout: out.text,
          stderr: err.text,
          stdoutTruncated: out.truncated,
          stderrTruncated: err.truncated,
          stdoutTotalBytes: out.totalBytes,
          stderrTotalBytes: err.totalBytes,
        });
      });
    };

    const endGroup = () => {
      // Wait for child.pid before setting ending/groupGone so an abort arriving before spawn
      // cannot suppress the spawn-time kill and leave the hook process group unkilled.
      if (ending || !child.pid || child.pid <= 1) return;
      ending = true;
      clearTimeout(timer);
      const stopStart = Date.now();
      let killed = false;
      const poll = () => {
        if (settled) return;
        try {
          if (!killed && Date.now() - stopStart >= graceMs) {
            killed = true;
            sendGroup("SIGKILL");
          }
          if (!sendGroup(0)) {
            groupGone = true;
            if (!closed) {
              setTimeout(() => {
                if (!closed && !settled) giveUp();
              }, confirmMs).unref();
            }
            finish();
            return;
          }
        } catch {
          giveUp();
          return;
        }
        if (Date.now() - stopStart >= graceMs + confirmMs) {
          giveUp();
          return;
        }
        setTimeout(poll, 25);
      };
      try {
        sendGroup("SIGTERM");
      } catch {
        giveUp();
        return;
      }
      poll();
    };

    const onAbort = () => {
      cancelled = true;
      endGroup();
    };

    const onFlood = () => {
      outputLimitExceeded = true;
      endGroup();
    };

    const stdoutCol = createBoundedStreamCollector(MAX_HOOK_OUTPUT_BYTES, HARD_FLOOD_BYTES, onFlood);
    const stderrCol = createBoundedStreamCollector(MAX_HOOK_OUTPUT_BYTES, HARD_FLOOD_BYTES, onFlood);
    child.stdout.on("data", (chunk: Buffer) => stdoutCol.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => stderrCol.push(chunk));

    signal?.addEventListener("abort", onAbort, { once: true });

    // Count the timeout from the process's actual start per VISION.md.
    child.on("spawn", () => {
      startedAt = Date.now();
      if (cancelled || signal?.aborted) {
        onAbort();
        return;
      }
      timer = setTimeout(() => {
        timedOut = true;
        endGroup();
      }, timeoutMs);
    });

    child.on("error", (error: NodeJS.ErrnoException) => {
      startError = error.code ? `${error.code}: ${error.message}` : error.message;
      if (!child.pid || child.pid <= 1) {
        groupGone = true;
        closed = true;
        finish();
      } else {
        endGroup();
      }
    });

    child.on("exit", (code, sig) => {
      exitCode = code;
      exitSignal = sig;
      endGroup();
    });

    child.on("close", (code, sig) => {
      if (exitCode === null) exitCode = code;
      if (exitSignal === null) exitSignal = sig;
      closed = true;
      if (!child.pid || child.pid <= 1) {
        groupGone = true;
      } else {
        endGroup();
      }
      finish();
    });

    child.stdin.on("error", () => undefined);
    child.stdin.end(stdin, "utf8");
  });
}

function executeInWindowsJob(params: {
  argv: string[];
  useShell: boolean;
  cwd: string;
  env: NodeJS.ProcessEnv;
  stdin: string;
  timeoutMs: number;
  signal?: AbortSignal;
}): Promise<RawProcessResult> {
  const { argv, useShell, cwd, env, stdin, timeoutMs, signal } = params;
  if (signal?.aborted) {
    return Promise.resolve({
      exitCode: null,
      signal: null,
      durationMs: 0,
      timedOut: false,
      cancelled: true,
      outputLimitExceeded: false,
      startError: null,
      stdout: "",
      stderr: "",
      stdoutTruncated: false,
      stderrTruncated: false,
      stdoutTotalBytes: 0,
      stderrTotalBytes: 0,
    });
  }

  const cleanEnv = launcherEnv(env);
  const line = buildWindowsJobCommandLine(argv, cleanEnv, useShell);
  const record = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-hook-job-"));
  const resultFile = path.join(record, "result");
  const cancelFile = path.join(record, "cancel");
  const command = jobLauncher(cleanEnv, {
    line,
    limitMs: timeoutMs,
    name: `Local\\packdeck-hook-test-${randomUUID()}`,
    result: resultFile,
    cancel: cancelFile,
    endWithCommand: true,
  });

  return new Promise<RawProcessResult>((resolve, reject) => {
    const startedAt = Date.now();
    let cancelled = false;
    let outputLimitExceeded = false;
    let stopping = false;
    let settled = false;
    let backstop: NodeJS.Timeout | undefined;
    let startError: string | null = null;

    const launcher = spawn(command.file, command.args, {
      cwd,
      env: command.env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });

    const stop = () => {
      if (stopping) return;
      stopping = true;
      try {
        fs.writeFileSync(cancelFile, "");
      } catch {
        launcher.kill();
      }
      backstop = setTimeout(() => launcher.kill(), 2 * STOP_CONFIRM_MS);
    };

    const onAbort = () => {
      cancelled = true;
      stop();
    };
    const onFlood = () => {
      outputLimitExceeded = true;
      stop();
    };

    const stdoutCol = createBoundedStreamCollector(MAX_HOOK_OUTPUT_BYTES, HARD_FLOOD_BYTES, onFlood);
    const stderrCol = createBoundedStreamCollector(MAX_HOOK_OUTPUT_BYTES, HARD_FLOOD_BYTES, onFlood);
    launcher.stdout.on("data", (chunk: Buffer) => stdoutCol.push(chunk));
    launcher.stderr.on("data", (chunk: Buffer) => stderrCol.push(chunk));

    const settle = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(backstop);
      signal?.removeEventListener("abort", onAbort);
      fn();
    };

    signal?.addEventListener("abort", onAbort, { once: true });

    launcher.on("error", (error: NodeJS.ErrnoException) => {
      startError = error.code ? `${error.code}: ${error.message}` : error.message;
      if (!launcher.pid) {
        settle(() => {
          const out = stdoutCol.end();
          const err = stderrCol.end();
          resolve({
            exitCode: null,
            signal: null,
            durationMs: Math.max(0, Date.now() - startedAt),
            timedOut: false,
            cancelled,
            outputLimitExceeded,
            startError,
            stdout: out.text,
            stderr: err.text,
            stdoutTruncated: out.truncated,
            stderrTruncated: err.truncated,
            stdoutTotalBytes: out.totalBytes,
            stderrTotalBytes: err.totalBytes,
          });
        });
      }
    });

    launcher.on("close", (code) => settle(() => {
      const out = stdoutCol.end();
      const err = stderrCol.end();
      let outcome = "";
      try {
        outcome = fs.readFileSync(resultFile, "utf8").trim();
      } catch {
        outcome = "";
      }
      if (outcome === "not-started" || outcome === POWERSHELL_LIMITED) {
        resolve({
          exitCode: null,
          signal: null,
          durationMs: Math.max(0, Date.now() - startedAt),
          timedOut: false,
          cancelled,
          outputLimitExceeded,
          startError: cancelled ? null : outcome === POWERSHELL_LIMITED ? powershellLimitedNote() : (err.text.trim() || "Hook command could not start"),
          stdout: out.text,
          stderr: err.text,
          stdoutTruncated: out.truncated,
          stderrTruncated: err.truncated,
          stdoutTotalBytes: out.totalBytes,
          stderrTotalBytes: err.totalBytes,
        });
        return;
      }
      if (outcome !== "exited" && outcome !== "stopped") {
        reject(new StopNotConfirmed("Packdeck could not confirm that the hook test job object stopped"));
        return;
      }
      const timedOut = outcome === "stopped" && !cancelled && !outputLimitExceeded;
      resolve({
        exitCode: outcome === "exited" ? code : null,
        signal: null,
        durationMs: Math.max(0, Date.now() - startedAt),
        timedOut,
        cancelled,
        outputLimitExceeded: outputLimitExceeded || out.flooded || err.flooded,
        startError: null,
        stdout: out.text,
        stderr: err.text,
        stdoutTruncated: out.truncated,
        stderrTruncated: err.truncated,
        stdoutTotalBytes: out.totalBytes,
        stderrTotalBytes: err.totalBytes,
      });
    }));

    launcher.stdin.on("error", () => undefined);
    launcher.stdin.end(stdin, "utf8");
  }).finally(() => {
    try {
      removeTree(record, true);
    } catch {
      // Leave for OS temp cleanup.
    }
  });
}

function executeHttpHookLive(params: {
  url: string;
  headers: Record<string, string>;
  body: string;
  timeoutMs: number;
  signal?: AbortSignal;
}): Promise<{
  status: number | null;
  body: string;
  bodyTruncated: boolean;
  bodyTotalBytes: number;
  outputLimitExceeded: boolean;
  stderr: string;
  durationMs: number;
  timedOut: boolean;
  cancelled: boolean;
  startError: string | null;
}> {
  const { url, headers, body, timeoutMs, signal } = params;
  if (signal?.aborted) {
    return Promise.resolve({
      status: null,
      body: "",
      bodyTruncated: false,
      bodyTotalBytes: 0,
      outputLimitExceeded: false,
      stderr: "",
      durationMs: 0,
      timedOut: false,
      cancelled: true,
      startError: null,
    });
  }
  const parsed = new URL(url);
  const startedAt = Date.now();
  const payloadBytes = Buffer.from(body, "utf8");

  return new Promise((resolve) => {
    let settled = false;
    let timedOut = false;
    let cancelled = false;
    let outputLimitExceeded = false;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
    const onAbort = () => {
      cancelled = true;
      controller.abort();
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    const done = (result: {
      status: number | null;
      body: string;
      bodyTruncated: boolean;
      bodyTotalBytes: number;
      stderr: string;
      startError: string | null;
    }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolve({
        ...result,
        outputLimitExceeded,
        durationMs: Math.max(0, Date.now() - startedAt),
        timedOut,
        cancelled,
      });
    };

    const transport = parsed.protocol === "https:" ? https : http;
    const req = transport.request(
      parsed,
      {
        method: "POST",
        signal: controller.signal,
        agent: false,
        lookup: (hostname, opts, cb) => {
          const all = typeof opts === "object" && opts !== null && Boolean((opts as { all?: boolean }).all);
          dns.lookup(hostname, { all: true, verbatim: true }, (err, addresses) => {
            if (err) {
              if (all) (cb as unknown as (e: NodeJS.ErrnoException | null, addrs?: dns.LookupAddress[]) => void)(err);
              else cb(err, "", 4);
              return;
            }
            const list = Array.isArray(addresses) ? addresses : [];
            if (list.some((item) => isBlockedMetadataHost(item.address))) {
              const blocked = new Error("HTTP hook resolved to a blocked link-local metadata address") as NodeJS.ErrnoException;
              if (all) (cb as unknown as (e: NodeJS.ErrnoException | null, addrs?: dns.LookupAddress[]) => void)(blocked);
              else cb(blocked, "", 4);
              return;
            }
            if (all) {
              (cb as unknown as (e: NodeJS.ErrnoException | null, addrs: dns.LookupAddress[]) => void)(null, list);
            } else {
              const first = list[0];
              if (!first) cb(new Error(`Could not resolve ${hostname}`) as NodeJS.ErrnoException, "", 4);
              else cb(null, first.address, first.family);
            }
          });
        },
        headers: buildLiveHttpHeaders(
          headers,
          {
            "Content-Type": "application/json",
            Accept: "application/json",
            "User-Agent": "packdeck-hook-test",
          },
          {
            "Content-Length": String(payloadBytes.byteLength),
          },
        ),
      },
      (res) => {
        const col = createBoundedStreamCollector(MAX_HOOK_OUTPUT_BYTES, HARD_FLOOD_BYTES, () => {
          outputLimitExceeded = true;
          res.destroy();
        });
        res.on("data", (chunk: Buffer) => col.push(chunk));
        res.on("end", () => {
          const out = col.end();
          const status = res.statusCode ?? null;
          done({
            status,
            body: out.text,
            bodyTruncated: out.truncated,
            bodyTotalBytes: out.totalBytes,
            stderr: status !== null && (status < 200 || status >= 300) ? `HTTP ${status} ${res.statusMessage ?? ""}`.trim() : "",
            startError: null,
          });
        });
        res.on("error", (error) => {
          const out = col.end();
          done({
            status: res.statusCode ?? null,
            body: out.text,
            bodyTruncated: out.truncated,
            bodyTotalBytes: out.totalBytes,
            stderr: outputLimitExceeded ? "HTTP response exceeded hard output limit" : error.message,
            startError: cancelled || timedOut || outputLimitExceeded ? null : error.message,
          });
        });
        res.on("close", () => {
          if (settled) return;
          const out = col.end();
          const status = res.statusCode ?? null;
          const premature = !res.complete && !outputLimitExceeded && !cancelled && !timedOut;
          done({
            status,
            body: out.text,
            bodyTruncated: out.truncated,
            bodyTotalBytes: out.totalBytes,
            stderr: outputLimitExceeded
              ? "HTTP response exceeded hard output limit"
              : premature
                ? "HTTP response stream closed prematurely before completion"
                : status !== null && (status < 200 || status >= 300)
                  ? `HTTP ${status} ${res.statusMessage ?? ""}`.trim()
                  : "",
            startError: premature ? "HTTP response stream closed prematurely before completion" : null,
          });
        });
      },
    );

    req.on("error", (error) => {
      done({
        status: null,
        body: "",
        bodyTruncated: false,
        bodyTotalBytes: 0,
        stderr: cancelled ? "" : timedOut ? `Timed out after ${timeoutMs}ms` : error.message,
        startError: cancelled || timedOut ? null : error.message,
      });
    });

    req.end(payloadBytes);
  });
}

function createScratchWorkspace(home: string): string {
  const homeResolved = path.resolve(home);
  if (fs.existsSync(homeResolved) && fs.lstatSync(homeResolved).isSymbolicLink()) {
    throw new PackdeckError(`refusing to create hook scratch workspace under symlinked home: ${homeResolved}`, "REFUSED");
  }
  fs.mkdirSync(homeResolved, { recursive: true });
  const tmpParent = path.join(homeResolved, "tmp");
  if (fs.existsSync(tmpParent)) {
    const stat = fs.lstatSync(tmpParent);
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new PackdeckError(`refusing to create hook scratch workspace: ${tmpParent} is not a plain folder`, "REFUSED");
    }
  } else {
    fs.mkdirSync(tmpParent, { recursive: true, mode: 0o700 });
  }
  const scratchDir = path.join(tmpParent, `hook-test-${randomUUID()}`);
  fs.mkdirSync(scratchDir, { mode: 0o700 });
  return scratchDir;
}

function cleanupScratchWorkspace(home: string, scratchDir: string): boolean {
  const tmpParent = path.resolve(home, "tmp");
  const full = path.resolve(scratchDir);
  if (!full.startsWith(tmpParent + path.sep) || reachedThroughLink(full, tmpParent)) {
    return false;
  }
  try {
    removeTree(full, true);
    return !fs.existsSync(full);
  } catch {
    return false;
  }
}

function substituteScratchCwdInStdin(stdinText: string, placeholderCwd: string, actualCwd: string): string {
  if (placeholderCwd === actualCwd) return stdinText;
  let out = stdinText;
  const jsonPlaceholder = JSON.stringify(placeholderCwd).slice(1, -1);
  const jsonActual = JSON.stringify(actualCwd).slice(1, -1);
  if (jsonPlaceholder !== placeholderCwd && out.includes(jsonPlaceholder)) {
    out = out.split(jsonPlaceholder).join(jsonActual);
  }
  if (out.includes(placeholderCwd)) {
    out = out.split(placeholderCwd).join(actualCwd);
  }
  return out;
}

export async function runHookTest(
  homes: Homes,
  home: string,
  id: string,
  options: HookRunOptions = {},
  stash?: StashedHooksReading,
): Promise<HookTestResult> {
  if (options.confirmed === false || !options.previewHash) {
    throw new PackdeckError("Hook tests never auto-run; preview first and pass the exact 64-character previewHash returned by previewHookTest.", "REFUSED");
  }
  if (!/^[0-9a-f]{64}$/.test(options.previewHash)) {
    throw new PackdeckError("previewHash must be the exact 64-character SHA-256 hash returned by previewHookTest.", "INVALID_USAGE");
  }

  const resolved = resolvePreviewInternal(homes, home, id, options, stash);
  const { preview, rawHttpHeaders } = resolved;

  if (options.previewHash !== preview.previewHash) {
    throw new PackdeckError("Hook preview changed since it was shown (hook config, script bytes, or test options changed); preview again before running.", "CONFLICT");
  }
  if (!preview.runnable) {
    throw new PackdeckError(preview.refusedReason ?? `hook ${id} cannot be executed by the hook script test-runner`, "REFUSED");
  }

  const failConfig = hookFailureConfig(preview.hook);

  if (preview.kind === "http") {
    const allowHttp = options.allowHttp === true;
    const httpPreview = preview.httpRequest!;
    if (!allowHttp) {
      return {
        hookId: preview.hook.id,
        hookName: preview.hook.name,
        kind: "http",
        dialect: preview.dialect,
        event: preview.event,
        previewHash: preview.previewHash,
        command: preview.resolvedCommand,
        argv: [],
        useShell: false,
        cwdMode: preview.cwdMode,
        cwd: preview.cwd,
        cwdWarning: preview.cwdWarning,
        exitCode: null,
        signal: null,
        durationMs: 0,
        timedOut: false,
        cancelled: false,
        outputLimitExceeded: false,
        verdict: {
          kind: "dry-run",
          dialect: preview.dialect,
          event: preview.event,
          blocksAction: false,
          reason: "HTTP hook kept in dry-run mode (pass --allow-http or allowHttp: true to send a live request).",
          failPolicy: defaultFailPolicy(preview.dialect, preview.event, "http", failConfig),
        },
        stdout: "",
        stderr: "",
        stdoutTruncated: false,
        stderrTruncated: false,
        stdoutTotalBytes: 0,
        stderrTotalBytes: 0,
        scratchDiff: {
          available: false,
          cwdMode: preview.cwdMode,
          changes: [],
          truncated: false,
          summary: "HTTP dry-run did not execute a local command or touch any files.",
        },
        scratchCleanedUp: true,
        httpDryRun: true,
        httpRequest: httpPreview,
        httpStatus: null,
        warnings: [...preview.warnings],
      };
    }

    const httpRes = await executeHttpHookLive({
      url: httpPreview.url,
      headers: rawHttpHeaders,
      body: preview.stdinJson,
      timeoutMs: preview.timeoutMs,
      signal: options.signal,
    });
    const verdict = parseHookVerdict({
      dialect: preview.dialect,
      event: preview.event,
      exitCode: httpRes.status !== null && httpRes.status >= 200 && httpRes.status < 300 ? 0 : 1,
      stdout: httpRes.body,
      stderr: httpRes.stderr,
      ...failConfig,
      timedOut: httpRes.timedOut,
      cancelled: httpRes.cancelled,
      outputLimitExceeded: httpRes.outputLimitExceeded,
      startError: httpRes.startError,
      stdoutTruncated: httpRes.bodyTruncated,
      httpStatus: httpRes.status,
    });
    return {
      hookId: preview.hook.id,
      hookName: preview.hook.name,
      kind: "http",
      dialect: preview.dialect,
      event: preview.event,
      previewHash: preview.previewHash,
      command: preview.resolvedCommand,
      argv: [],
      useShell: false,
      cwdMode: preview.cwdMode,
      cwd: preview.cwd,
      cwdWarning: preview.cwdWarning,
      exitCode: null,
      signal: null,
      durationMs: httpRes.durationMs,
      timedOut: httpRes.timedOut,
      cancelled: httpRes.cancelled,
      outputLimitExceeded: httpRes.outputLimitExceeded,
      verdict,
      stdout: httpRes.body,
      stderr: httpRes.stderr,
      stdoutTruncated: httpRes.bodyTruncated,
      stderrTruncated: false,
      stdoutTotalBytes: httpRes.bodyTotalBytes,
      stderrTotalBytes: Buffer.byteLength(httpRes.stderr, "utf8"),
      scratchDiff: {
        available: false,
        cwdMode: preview.cwdMode,
        changes: [],
        truncated: false,
        summary: "HTTP hook ran remotely without a local scratch workspace.",
      },
      scratchCleanedUp: true,
      httpDryRun: false,
      httpRequest: httpPreview,
      httpStatus: httpRes.status,
      warnings: [...preview.warnings],
    };
  }

  let scratchDir: string | null = null;
  let actualCwd = preview.cwd;
  let scratchCleanedUp = true;
  const resultWarnings = [...preview.warnings];

  if (preview.cwdMode === "scratch") {
    scratchDir = createScratchWorkspace(home);
    actualCwd = scratchDir;
  }

  // Populate the real disposable scratch directory in stdin whether the caller used the default preset
  // or passed back preview.stdinJson (or an edited copy) carrying the scratch cwd placeholder.
  const actualStdin = options.stdinJson !== undefined
    ? (preview.cwdMode === "scratch" ? substituteScratchCwdInStdin(options.stdinJson, preview.cwd, actualCwd) : options.stdinJson)
    : `${JSON.stringify(buildHookStdinPreset(preview.dialect, preview.event, actualCwd, preview.hook.matcher).payload, null, 2)}\n`;

  const childEnv: NodeJS.ProcessEnv = { ...resolved.childEnv, PWD: actualCwd };

  let rawResult: RawProcessResult;
  let scratchDiff: HookScratchDiff;
  try {
    rawResult = process.platform === "win32"
      ? await executeInWindowsJob({
          argv: preview.argv,
          useShell: preview.useShell,
          cwd: actualCwd,
          env: childEnv,
          stdin: actualStdin,
          timeoutMs: preview.timeoutMs,
          signal: options.signal,
        })
      : await executeInProcessGroup({
          argv: preview.argv,
          cwd: actualCwd,
          env: childEnv,
          stdin: actualStdin,
          timeoutMs: preview.timeoutMs,
          signal: options.signal,
          stopGraceMs: options.stopGraceMs,
          stopConfirmMs: options.stopConfirmMs,
        });

    if (scratchDir) {
      scratchDiff = collectScratchDiff(scratchDir);
    } else {
      scratchDiff = {
        available: false,
        cwdMode: "custom",
        changes: [],
        truncated: false,
        summary: "File diff is only captured for disposable scratch workspaces.",
      };
    }
  } finally {
    if (scratchDir) {
      scratchCleanedUp = cleanupScratchWorkspace(home, scratchDir);
      if (!scratchCleanedUp) {
        resultWarnings.push(`Scratch workspace could not be removed cleanly: ${scratchDir}`);
      }
    }
  }

  const verdict = parseHookVerdict({
    dialect: preview.dialect,
    event: preview.event,
    ...(preview.hook.prompt ? { prompt: true } : {}),
    ...(preview.hook.async ? { async: true } : {}),
    ...(preview.hook.asyncRewake ? { asyncRewake: true } : {}),
    exitCode: rawResult.exitCode,
    stdout: rawResult.stdout,
    stderr: rawResult.stderr,
    ...failConfig,
    timedOut: rawResult.timedOut,
    cancelled: rawResult.cancelled,
    outputLimitExceeded: rawResult.outputLimitExceeded,
    startError: rawResult.startError,
    stdoutTruncated: rawResult.stdoutTruncated,
  });

  return {
    hookId: preview.hook.id,
    hookName: preview.hook.name,
    kind: preview.kind,
    dialect: preview.dialect,
    event: preview.event,
    previewHash: preview.previewHash,
    command: preview.resolvedCommand,
    argv: preview.argv,
    useShell: preview.useShell,
    cwdMode: preview.cwdMode,
    cwd: actualCwd,
    cwdWarning: preview.cwdWarning,
    exitCode: rawResult.exitCode,
    signal: rawResult.signal,
    durationMs: rawResult.durationMs,
    timedOut: rawResult.timedOut,
    cancelled: rawResult.cancelled,
    outputLimitExceeded: rawResult.outputLimitExceeded,
    verdict,
    stdout: rawResult.stdout,
    stderr: rawResult.stderr,
    stdoutTruncated: rawResult.stdoutTruncated,
    stderrTruncated: rawResult.stderrTruncated,
    stdoutTotalBytes: rawResult.stdoutTotalBytes,
    stderrTotalBytes: rawResult.stderrTotalBytes,
    scratchDiff,
    scratchCleanedUp,
    httpDryRun: false,
    httpRequest: null,
    httpStatus: null,
    warnings: resultWarnings,
  };
}
