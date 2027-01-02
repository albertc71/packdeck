import { isUtf8 } from "node:buffer";
import fs from "node:fs";
import path from "node:path";
import { parse as parseToml } from "smol-toml";
import { isLeftOut } from "./closed-folders.ts";
import type { SettingsReader } from "./harness-state.ts";
import { isRecord, MAX_SCAN_FILE_BYTES } from "./hook-settings.ts";
import { isGone } from "./skills.ts";
import { settingsRead, unreadInLibrary, unreadSetting } from "./store.ts";
import { tomlStatements } from "./toml-edit.ts";
import type { Homes } from "./types.ts";

// Grok Build 2.0.15 validates ~/.cursor/hooks.json against Cursor's 20 known hook steps before running any
// native flat entry (an entry without a `hooks` array). Any other key in `hooks` makes Cursor refuse the file,
// so Grok runs none of its flat entries (nested Claude-style matcher groups still run independently).
export const CURSOR_HOOK_EVENTS: ReadonlySet<string> = new Set([
  "sessionStart",
  "sessionEnd",
  "preToolUse",
  "postToolUse",
  "postToolUseFailure",
  "subagentStart",
  "subagentStop",
  "beforeShellExecution",
  "afterShellExecution",
  "beforeMCPExecution",
  "afterMCPExecution",
  "beforeReadFile",
  "afterFileEdit",
  "beforeSubmitPrompt",
  "preCompact",
  "stop",
  "afterAgentResponse",
  "afterAgentThought",
  "beforeTabFileRead",
  "afterTabFileEdit",
]);

// When `[features] cursor_hook_entries = true` is set, Grok Build 2.0.15 runs native flat entries from
// ~/.cursor/hooks.json only under the exact event key `preToolUse`.
export const GROK_CURSOR_FLAT_EVENTS: ReadonlySet<string> = new Set(["preToolUse"]);

// Grok Build 2.0.15 rejects any flat Cursor hooks.json containing a matcher outside empty string, `*`,
// plain word/alternation (`Bash`, `Shell|Read`), `^Word$`, or `^(Word1|Word2)$`.
const GROK_CURSOR_MATCHER = /^(?:\*|[A-Za-z0-9_]+(?:\|[A-Za-z0-9_]+)*|\^[A-Za-z0-9_]+\$|\^\([A-Za-z0-9_]+(?:\|[A-Za-z0-9_]+)*\)\$)$/;

export function grokSupportsCursorMatcher(matcher: string): boolean {
  return matcher === "" || GROK_CURSOR_MATCHER.test(matcher);
}

export function stripUtf8Bom(text: string): string {
  return text.startsWith("\uFEFF") ? text.slice(1) : text;
}

export function isStrictUtf8JsonObject(raw: Buffer | string): boolean {
  if (Buffer.isBuffer(raw) && !isUtf8(raw)) return false;
  const text = stripUtf8Bom(Buffer.isBuffer(raw) ? raw.toString("utf8") : raw);
  try {
    return isRecord(JSON.parse(text));
  } catch {
    return false;
  }
}

const VALID_LOOP_LIMIT = Symbol("validCursorLoopLimit");
const INVALID_LOOP_LIMIT = Symbol("invalidCursorLoopLimit");
const POSITIVE_U64_TOKEN = /^[1-9]\d{0,19}$/;
const U64_LIMIT = 2n ** 64n;

function cursorLoopLimitReviver(key: string, value: unknown, context?: { source?: string }): unknown {
  if (key !== "loop_limit" || typeof value !== "number") return value;
  const token = context?.source;
  return token && POSITIVE_U64_TOKEN.test(token) && BigInt(token) < U64_LIMIT
    ? VALID_LOOP_LIMIT
    : INVALID_LOOP_LIMIT;
}

// Grok Build 2.0.15 refuses flat Cursor entries when ~/.cursor or ~/.cursor/hooks.json itself is a symlink
// (an ancestor symlink such as HOME itself is still accepted). Returns null when the path cannot be inspected.
export function cursorHooksPathIsSymlink(filePath: string): boolean | null {
  for (const target of [path.dirname(filePath), filePath]) {
    if (isLeftOut(target)) return null;
    try {
      const info = fs.lstatSync(target, { throwIfNoEntry: false });
      if (info?.isSymbolicLink()) return true;
    } catch (error) {
      if (isGone(error)) continue;
      return null;
    }
  }
  return false;
}

// Validates one entry in Cursor's hooks.json against Grok Build 2.0.15's whole-file Cursor schema.
// When `parsed` is true (e.g., an already-deserialized stashed entry), numeric `loop_limit` is checked as a positive integer.
export function grokCursorFlatEntryFieldsValid(entry: Record<string, unknown>, parsed = false): boolean {
  if (Object.hasOwn(entry, "type")) {
    if (entry.type !== "command" && entry.type !== "prompt") return false;
  }
  if (entry.type === "prompt") {
    if (typeof entry.prompt !== "string" || entry.prompt.trim().length === 0) return false;
    if (Object.hasOwn(entry, "model") && (typeof entry.model !== "string" || entry.model.trim().length === 0)) {
      return false;
    }
  } else if (typeof entry.command !== "string") {
    return false;
  }
  if (Object.hasOwn(entry, "timeout") && (typeof entry.timeout !== "number" || !(entry.timeout > 0))) {
    return false;
  }
  if (Object.hasOwn(entry, "failClosed") && typeof entry.failClosed !== "boolean") {
    return false;
  }
  if (Object.hasOwn(entry, "loop_limit") && entry.loop_limit !== null) {
    const ok = entry.loop_limit === VALID_LOOP_LIMIT
      || (parsed && typeof entry.loop_limit === "number" && Number.isInteger(entry.loop_limit) && entry.loop_limit >= 1);
    if (!ok) return false;
  }
  if (Object.hasOwn(entry, "matcher") && (typeof entry.matcher !== "string" || !grokSupportsCursorMatcher(entry.matcher))) {
    return false;
  }
  return true;
}

// Per-entry gate for a native flat entry in ~/.cursor/hooks.json after whole-file validation passes.
export function grokRunsCursorFlatEntry(rawEvent: string, entry: Record<string, unknown>, fileAccepted: boolean): boolean {
  if (!fileAccepted) return false;
  if (!GROK_CURSOR_FLAT_EVENTS.has(rawEvent)) return false;
  if (Object.hasOwn(entry, "hooks") && entry.hooks !== null && entry.hooks !== undefined) return false;
  if (Object.hasOwn(entry, "type") && entry.type !== undefined && entry.type !== "command") return false;
  return typeof entry.command === "string" && entry.command.trim().length > 0;
}

export interface GrokCursorFileAnalysis {
  accepted: boolean;
  hasFlatPreToolUse: (skipEvent?: string, skipGroupIndex?: number) => boolean;
  wouldAcceptWithout: (rawEvent: string, groupIndex: number, flatEntry: boolean) => boolean;
  wouldRejectWith: (rawEvent: string, flatEntry: boolean, entryJson: Record<string, unknown>) => boolean;
}

// Parses ~/.cursor/hooks.json once against Grok Build 2.0.15's whole-file Cursor validation and reports
// whether adding or removing a single entry would flip Grok's acceptance of sibling flat preToolUse guards.
export function analyzeGrokCursorFile(raw: Buffer | string, filePath?: string): GrokCursorFileAnalysis {
  let hooksObj: Record<string, unknown> | null = null;
  let fileHeaderValid = false;
  if ((filePath === undefined || cursorHooksPathIsSymlink(filePath) === false) && !(Buffer.isBuffer(raw) && !isUtf8(raw))) {
    const text = stripUtf8Bom(Buffer.isBuffer(raw) ? raw.toString("utf8") : raw);
    try {
      const doc: unknown = JSON.parse(text, cursorLoopLimitReviver);
      if (
        isRecord(doc)
        && typeof doc.version === "number"
        && doc.version >= 1
        && (Number.isInteger(doc.version) || doc.version === Infinity)
        && isRecord(doc.hooks)
      ) {
        fileHeaderValid = true;
        hooksObj = doc.hooks;
      }
    } catch {
      // Invalid JSON fails whole-file validation.
    }
  }

  const entriesValid = (skip?: { rawEvent: string; groupIndex: number; flatEntry: boolean }): boolean => {
    if (!fileHeaderValid || !hooksObj) return false;
    for (const [event, entries] of Object.entries(hooksObj)) {
      let removeGroup = false;
      if (skip && event === skip.rawEvent && Array.isArray(entries) && skip.groupIndex >= 0 && skip.groupIndex < entries.length) {
        const target = entries[skip.groupIndex];
        removeGroup = skip.flatEntry || (isRecord(target) && Array.isArray(target.hooks) && target.hooks.length <= 1);
        if (removeGroup && entries.length === 1) continue;
      }
      if (!CURSOR_HOOK_EVENTS.has(event)) return false;
      if (!Array.isArray(entries)) return false;
      for (let i = 0; i < entries.length; i += 1) {
        if (removeGroup && i === skip!.groupIndex) continue;
        const entry = entries[i];
        if (!isRecord(entry) || !grokCursorFlatEntryFieldsValid(entry)) return false;
      }
    }
    return true;
  };

  const accepted = entriesValid();
  return {
    accepted,
    hasFlatPreToolUse(skipEvent?: string, skipGroupIndex?: number): boolean {
      const list = hooksObj && Array.isArray(hooksObj.preToolUse) ? hooksObj.preToolUse : null;
      if (!list) return false;
      for (let i = 0; i < list.length; i += 1) {
        if (skipEvent === "preToolUse" && i === skipGroupIndex) continue;
        const entry = list[i];
        if (isRecord(entry) && grokRunsCursorFlatEntry("preToolUse", entry, true)) return true;
      }
      return false;
    },
    wouldAcceptWithout(rawEvent: string, groupIndex: number, flatEntry: boolean): boolean {
      if (!fileHeaderValid || accepted) return false;
      return entriesValid({ rawEvent, groupIndex, flatEntry });
    },
    wouldRejectWith(rawEvent: string, flatEntry: boolean, entryJson: Record<string, unknown>): boolean {
      if (!accepted) return false;
      if (!CURSOR_HOOK_EVENTS.has(rawEvent)) return true;
      if (!flatEntry) return true;
      return !grokCursorFlatEntryFieldsValid(entryJson, true);
    },
  };
}

// Mirrors Grok Build 2.0.15's whole-file Cursor validation for ~/.cursor/hooks.json before running native flat entries.
export function grokCursorFlatFileAccepted(raw: Buffer | string, filePath?: string): boolean {
  return analyzeGrokCursorFile(raw, filePath).accepted;
}

// Grok Build 2.0.15 config and policy files in ascending precedence (later layers override earlier ones):
// system managed_config.toml < user managed_config.toml < user config.toml < user requirements.toml < system requirements.toml.
export function grokPolicyFiles(homes: Homes): string[] {
  return [
    ...(homes.grokSystem ? [path.join(homes.grokSystem, "managed_config.toml")] : []),
    path.join(homes.grok, "managed_config.toml"),
    path.join(homes.grok, "config.toml"),
    path.join(homes.grok, "requirements.toml"),
    ...(homes.grokSystem ? [path.join(homes.grokSystem, "requirements.toml")] : []),
  ];
}

// Strips smol-toml's source codeblock from parse errors so tokens near a syntax mistake never appear in notices.
function sanitizedTomlError(error: unknown): Error {
  const err = error as { line?: unknown; column?: unknown } | null;
  const line = typeof err?.line === "number" ? err.line : null;
  const col = typeof err?.column === "number" ? err.column : null;
  const loc = line !== null ? ` (line ${line}${col !== null ? ` column ${col}` : ""})` : "";
  return new Error(`invalid TOML${loc}`);
}

function readLayerText(file: string, readSettings?: SettingsReader): { status: "missing" } | { status: "unreadable" } | { status: "ok"; text: string } {
  let lstat: fs.Stats | undefined;
  try {
    lstat = fs.lstatSync(file, { throwIfNoEntry: false });
  } catch (error) {
    if (isGone(error)) return { status: "missing" };
    unreadSetting(file, error);
    return { status: "unreadable" };
  }
  if (!lstat) {
    const planned = readSettings?.(file);
    return planned ? { status: "ok", text: planned } : { status: "missing" };
  }
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile()) {
      unreadSetting(file, new Error("not a regular file"));
      return { status: "unreadable" };
    }
    if (!readSettings && stat.size > MAX_SCAN_FILE_BYTES) {
      unreadSetting(file, new Error(`exceeds the ${MAX_SCAN_FILE_BYTES} byte scan limit`));
      return { status: "unreadable" };
    }
    const text = readSettings ? readSettings(file) : fs.readFileSync(file, "utf8");
    if (!text && unreadInLibrary(file)) return { status: "unreadable" };
    return { status: "ok", text };
  } catch (error) {
    if (isGone(error)) return { status: "missing" };
    unreadSetting(file, error);
    return { status: "unreadable" };
  }
}

export interface GrokCursorConfigState {
  cursorHookEntries: boolean | null;
  malformed: boolean;
}

// Resolves `[features] cursor_hook_entries` across Grok Build 2.0.15's five TOML layers (default false).
// A malformed TOML layer disables Cursor hooks altogether in Grok Build 2.0.15 (both flat and nested entries;
// malformed requirements.toml also fails admission), so `malformed: true` disables Cursor hooks for Grok
// without crashing callers outside Library mode while recording a line/column-only notice in Library.
export function readGrokCursorConfig(
  homes: Homes,
  opts: { skipLeftOut?: boolean; readSettings?: SettingsReader } = {},
): GrokCursorConfigState {
  let enabled = false;
  let unknown = false;
  let malformed = false;
  for (const file of grokPolicyFiles(homes)) {
    if (opts.skipLeftOut && isLeftOut(file)) continue;
    const read = readLayerText(file, opts.readSettings);
    if (read.status === "missing") continue;
    if (read.status === "unreadable") {
      unknown = true;
      continue;
    }
    if (!read.text.trim()) continue;
    let parsed: Record<string, unknown>;
    try {
      parsed = parseToml(read.text) as Record<string, unknown>;
    } catch (error) {
      unreadSetting(file, sanitizedTomlError(error));
      malformed = true;
      continue;
    }
    if (isRecord(parsed.features) && typeof parsed.features.cursor_hook_entries === "boolean") {
      enabled = parsed.features.cursor_hook_entries;
    }
  }
  if (malformed) return { cursorHookEntries: false, malformed: true };
  return { cursorHookEntries: unknown ? null : enabled, malformed: false };
}

export function managedHooksOnly(text: string): boolean {
  for (const stmt of tomlStatements(text)) {
    if ("header" in stmt || !stmt.keys || stmt.keys.length === 0) continue;
    const lastKey = stmt.keys[stmt.keys.length - 1];
    if (lastKey !== "allow_managed_hooks_only" && lastKey !== "allowManagedHooksOnly") continue;
    const lineEnd = text.indexOf("\n", stmt.valueStart);
    const rawLine = text.slice(stmt.valueStart, lineEnd < 0 ? text.length : lineEnd);
    if (rawLine.replace(/#.*$/, "").trim() === "true") return true;
  }
  return false;
}

export function readGrokAllowManagedHooksOnly(
  homes: Homes,
  opts: { skipLeftOut?: boolean; readSettings?: SettingsReader } = {},
): boolean | null {
  let unknown = false;
  for (const file of grokPolicyFiles(homes)) {
    if (opts.skipLeftOut && isLeftOut(file)) continue;
    const read = readLayerText(file, opts.readSettings);
    if (read.status === "ok" && read.text && settingsRead(file, () => managedHooksOnly(read.text), () => false)) {
      return true;
    }
    if (unreadInLibrary(file)) unknown = true;
  }
  return unknown ? null : false;
}
