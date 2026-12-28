// Pure, browser-safe command generation, quoting, harness selection, and launch-gate rules
// shared by the Packdeck engine, `packdeck launch-cmd` CLI, desktop terminal dialog,
// and formal verification checks. Contains no Node built-ins and never reads credentials.

import { HARNESSES } from "./harness-registry.ts";
import type { HarnessId } from "./types.ts";

export const TERMINAL_HARNESS_IDS = [
  "grok",
  "claude",
  "codex",
  "antigravity",
  "pi",
  "copilot",
  "kimi",
  "opencode",
] as const;

export type TerminalHarnessId = (typeof TERMINAL_HARNESS_IDS)[number];

export interface TerminalHarnessSpec {
  id: TerminalHarnessId;
  binary: string;
  label: string;
  short: string;
  aliases?: readonly string[];
  // Flag used to pass an initial prompt when the harness does not take a bare positional prompt.
  promptFlag: string | null;
}

const PROMPT_FLAGS: Record<TerminalHarnessId, { promptFlag: string | null; aliases?: readonly string[] }> = {
  grok: { promptFlag: null },
  claude: { promptFlag: null },
  codex: { promptFlag: null },
  antigravity: { promptFlag: "-i", aliases: ["agy"] },
  pi: { promptFlag: null },
  copilot: { promptFlag: "-i" },
  kimi: { promptFlag: "--prompt" },
  opencode: { promptFlag: "--prompt" },
};

// Derived from HARNESSES so labels, short names, and CLI binary names stay single-sourced.
export const TERMINAL_HARNESSES: readonly TerminalHarnessSpec[] = TERMINAL_HARNESS_IDS.map((id) => {
  const registrySpec = HARNESSES.find((item) => item.id === id);
  if (!registrySpec || !registrySpec.command) {
    throw new Error(`Harness registry entry missing command for ${id}`);
  }
  const extra = PROMPT_FLAGS[id];
  return {
    id,
    binary: registrySpec.command,
    label: registrySpec.label,
    short: registrySpec.short,
    ...(extra.aliases ? { aliases: extra.aliases } : {}),
    promptFlag: extra.promptFlag,
  };
});

export interface HarnessCliStatus {
  id: TerminalHarnessId;
  binary: string;
  label: string;
  short: string;
  detected: boolean;
  binaryPath: string | null;
  inactiveHint?: string | null;
}

export interface NativeTerminalInfo {
  id: string;
  label: string;
  short: string;
  executable: string;
  platform: NodeJS.Platform;
}

export type TerminalTestTarget =
  | { kind: "skill"; packId: string; name: string; relativePath?: string; studioKey?: string }
  | { kind: "agent"; id: string }
  // Opens an agent with only this saved profile.
  | { kind: "profile"; name: string };

// The agents a terminal can be opened in with one profile. Grok Build is untested, and Antigravity would need Packdeck
// to change the command it runs.
export const PROFILE_TERMINAL_HARNESS_IDS = ["claude", "codex"] as const;

// Something a profile terminal loads although the profile does not hold it.
export interface OutsideProfile {
  label: string;
  names: string[];
}

export interface TerminalTestTargetInfo {
  kind: "skill" | "agent" | "profile";
  name: string;
  id: string;
  packId?: string;
  relativePath?: string;
  agentKind?: "agent" | "persona";
  description?: string;
  harnesses: HarnessId[];
  activeForSelectedHarness?: boolean;
  inactiveHint?: string | null;
}

export interface TerminalEnvironment {
  platform: NodeJS.Platform;
  defaultCwd: string;
  harnesses: HarnessCliStatus[];
  terminals: NativeTerminalInfo[];
  defaultTerminalId: string | null;
}

export interface TerminalLaunchPreviewInput {
  target: TerminalTestTarget;
  harness?: string;
  cwd?: string;
  prompt?: string;
  command?: string;
  terminalId?: string;
}

export interface TerminalLaunchRunInput extends TerminalLaunchPreviewInput {
  confirmed?: boolean;
  previewHash?: string;
}

export interface TerminalLaunchPreview {
  platform: NodeJS.Platform;
  target: TerminalTestTargetInfo;
  harness: HarnessCliStatus;
  harnesses: HarnessCliStatus[];
  terminal: NativeTerminalInfo | null;
  terminals: NativeTerminalInfo[];
  cwd: string;
  cwdValid: boolean;
  cwdError: string | null;
  defaultPrompt: string;
  prompt: string;
  generatedCommand: string;
  command: string;
  commandCustomized: boolean;
  argv: string[];
  copyCommandWithCwd: string;
  canLaunch: boolean;
  launchUnavailableReason: string | null;
  warnings: string[];
  previewHash: string;
  // Present for a profile target. blocked says why the agent cannot open with it, and notices name what it leaves out.
  profile?: { name: string; outside: OutsideProfile[]; blocked: string | null; notices: string[] };
}

export interface TerminalLaunchResult {
  launched: true;
  platform: NodeJS.Platform;
  harness: TerminalHarnessId;
  binary: string;
  terminal: NativeTerminalInfo;
  cwd: string;
  command: string;
  previewHash: string;
  pid: number | null;
}

export const PREVIEW_HASH_RE = /^[0-9a-f]{64}$/;
export const MAX_PROMPT_CHARS = 16 * 1024;
export const MAX_COMMAND_CHARS = 32 * 1024;

export function getTerminalHarnessSpec(id: TerminalHarnessId): TerminalHarnessSpec {
  const found = TERMINAL_HARNESSES.find((item) => item.id === id);
  if (!found) throw new Error(`Unknown terminal harness: ${id}`);
  return found;
}

// Accepts either the canonical HarnessId (e.g. "antigravity") or the CLI binary alias ("agy").
export function normalizeTerminalHarnessId(raw: string | undefined | null): TerminalHarnessId | null {
  if (typeof raw !== "string") return null;
  const cleaned = raw.trim().toLowerCase();
  if (!cleaned) return null;
  for (const spec of TERMINAL_HARNESSES) {
    if (spec.id === cleaned || spec.binary === cleaned || spec.aliases?.includes(cleaned)) {
      return spec.id;
    }
  }
  return null;
}

// Sanitizes a name embedded inside the generated natural-language prompt so control chars
// or newlines in untrusted metadata never break the default prompt formatting.
function cleanPromptLabel(value: string): string {
  return value.replace(/[\r\n\t\0]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 160);
}

export function defaultTestPrompt(target: Pick<TerminalTestTargetInfo, "kind" | "name" | "agentKind">): string {
  // A profile terminal is for the person's own work, so it opens with nothing typed.
  if (target.kind === "profile") return "";
  const safeName = cleanPromptLabel(target.name) || (target.kind === "agent" ? "agent" : "skill");
  if (target.kind === "agent") {
    const noun = target.agentKind === "persona" ? "persona" : "agent";
    return `Test the "${safeName}" ${noun} in this workspace: confirm it is available, summarize its role and tools, and run a short read-only check without modifying files.`;
  }
  return `Test the "${safeName}" skill in this workspace: confirm it is loaded, briefly explain when it triggers, and walk through one safe example without modifying files.`;
}

// Builds the unmodified harness CLI argv. Antigravity uses `agy -i` interactively with its own
// default agent and sign-in (never custom agent replacement, proxy flags, or credential reading).
export function buildHarnessArgv(harnessId: TerminalHarnessId, prompt: string): string[] {
  const spec = getTerminalHarnessSpec(harnessId);
  const trimmed = prompt.trim();
  if (!trimmed) return [spec.binary];
  if (spec.promptFlag) return [spec.binary, spec.promptFlag, trimmed];
  // Prevent a prompt starting with "-" from being parsed as a CLI option by positional harnesses.
  if (trimmed.startsWith("-")) return [spec.binary, "--", trimmed];
  return [spec.binary, trimmed];
}

const POSIX_SAFE_RE = /^[A-Za-z0-9_./:-]+$/;
const CONTROL_OR_NEWLINE_RE = /[\r\n\t\x00-\x1f\x7f]/;

// Single-line POSIX shell quoting. Plain single quotes cover ordinary text; ANSI-C $'...'
// preserves newlines or control bytes on one line without literal breaks.
export function quotePosixArg(arg: string): string {
  if (arg === "") return "''";
  if (POSIX_SAFE_RE.test(arg)) return arg;
  if (!CONTROL_OR_NEWLINE_RE.test(arg)) {
    return `'${arg.replace(/'/g, "'\\''")}'`;
  }
  let out = "$'";
  for (let i = 0; i < arg.length; i += 1) {
    const ch = arg[i];
    const code = arg.charCodeAt(i);
    if (ch === "\\") out += "\\\\";
    else if (ch === "'") out += "\\'";
    else if (ch === "\n") out += "\\n";
    else if (ch === "\r") out += "\\r";
    else if (ch === "\t") out += "\\t";
    else if (code < 0x20 || code === 0x7f) out += `\\x${code.toString(16).padStart(2, "0")}`;
    else out += ch;
  }
  return `${out}'`;
}

const POWERSHELL_SAFE_RE = /^[A-Za-z0-9_./:\\-]+$/;
// PowerShell's parser treats Unicode curly single quotes (U+2018-U+201B) as single-quote
// string delimiters and Unicode curly double quotes (U+201C-U+201E) as double-quote delimiters.
const PS_UNICODE_SINGLE_QUOTE_RE = /[\u2018-\u201b]/;
const PS_UNICODE_DOUBLE_QUOTE_RE = /[\u201c-\u201e]/;

// Single-line PowerShell literal quoting. Quotes bare `--` (which PowerShell otherwise consumes as
// end-of-options), uses single quotes when no control chars or Unicode single-quote delimiters
// appear, and otherwise falls back to double quotes escaping $, `, ", control chars, and Unicode
// double-quote delimiters via $([char]...) so every code point passes verbatim.
export function quotePowerShellArg(arg: string): string {
  if (arg === "") return "''";
  if (arg === "--") return "'--'";
  if (POWERSHELL_SAFE_RE.test(arg)) return arg;
  if (!CONTROL_OR_NEWLINE_RE.test(arg) && !PS_UNICODE_SINGLE_QUOTE_RE.test(arg)) {
    return `'${arg.replace(/'/g, "''")}'`;
  }
  let out = '"';
  for (let i = 0; i < arg.length; i += 1) {
    const ch = arg[i];
    const code = arg.charCodeAt(i);
    if (ch === "`") out += "``";
    else if (ch === '"') out += '`"';
    else if (ch === "$") out += "`$";
    else if (ch === "\n") out += "`n";
    else if (ch === "\r") out += "`r";
    else if (ch === "\t") out += "`t";
    else if (code < 0x20 || code === 0x7f || PS_UNICODE_DOUBLE_QUOTE_RE.test(ch)) out += `$([char]${code})`;
    else out += ch;
  }
  return `${out}"`;
}

export function formatShellCommand(argv: readonly string[], platform: NodeJS.Platform, env: ReadonlyArray<readonly [string, string]> = []): string {
  const quote = platform === "win32" ? quotePowerShellArg : quotePosixArg;
  const variables = env.map(([name, value]) => (platform === "win32" ? `$env:${name} = ${quote(value)}; ` : `${name}=${quote(value)} `)).join("");
  return variables + argv.map(quote).join(" ");
}

export function formatCopyCommandWithCwd(command: string, cwd: string, platform: NodeJS.Platform): string {
  const trimmedCmd = command.trim();
  const trimmedCwd = cwd.trim();
  if (!trimmedCwd) return trimmedCmd;
  if (platform === "win32") {
    return `Set-Location -LiteralPath ${quotePowerShellArg(trimmedCwd)}; ${trimmedCmd}`;
  }
  return `cd -- ${quotePosixArg(trimmedCwd)} && ${trimmedCmd}`;
}

export function pickDefaultTerminalHarness(
  entityHarnesses: readonly string[],
  cliStatuses: readonly HarnessCliStatus[],
): TerminalHarnessId {
  const statusById = new Map(cliStatuses.map((item) => [item.id, item]));
  const entityIds: TerminalHarnessId[] = [];
  for (const raw of entityHarnesses) {
    const normalized = normalizeTerminalHarnessId(raw);
    if (normalized && !entityIds.includes(normalized)) entityIds.push(normalized);
  }
  for (const id of entityIds) {
    if (statusById.get(id)?.detected) return id;
  }
  const firstDetected = cliStatuses.find((item) => item.detected);
  if (firstDetected) return firstDetected.id;
  if (entityIds.length > 0) return entityIds[0];
  return "claude";
}

export interface LaunchGateInput {
  confirmed: boolean;
  previewHashMatches: boolean;
  cliDetected: boolean;
  terminalDetected: boolean;
  cwdValid: boolean;
  command: string;
}

export interface LaunchGateVerdict {
  allowed: boolean;
  reason: string | null;
}

// Single authoritative launch gate shared by engine execution and UI button state.
export function evaluateTerminalLaunchGate(input: LaunchGateInput): LaunchGateVerdict {
  if (!input.confirmed) {
    return { allowed: false, reason: "Explicit user confirmation is required before launching a terminal." };
  }
  if (!input.previewHashMatches) {
    return { allowed: false, reason: "Preview is out of date; review the command preview again before launching." };
  }
  if (!input.command || !input.command.trim()) {
    return { allowed: false, reason: "Enter a CLI command before launching." };
  }
  if (input.command.includes("\0")) {
    return { allowed: false, reason: "The command cannot contain NUL characters." };
  }
  if (input.command.length > MAX_COMMAND_CHARS) {
    return { allowed: false, reason: `The command exceeds the ${MAX_COMMAND_CHARS} character limit.` };
  }
  if (!input.cwdValid) {
    return { allowed: false, reason: "Choose an existing workspace directory before launching." };
  }
  if (!input.cliDetected) {
    return { allowed: false, reason: "Selected harness CLI was not found on PATH or in standard install folders; use Copy command or choose a detected CLI." };
  }
  if (!input.terminalDetected) {
    return { allowed: false, reason: "No native OS terminal was detected; copy the command to run it manually." };
  }
  return { allowed: true, reason: null };
}
