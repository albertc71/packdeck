import { isUtf8 } from "node:buffer";
import { exceedsCodexJsonDepth } from "./hook-blocking.ts";
import { isRecord } from "./hook-settings.ts";
import { jsonArraySpans, jsonObjectEntries, jsonObjectSpan, wellFormedJsonStrings, type JsonValueSpan } from "./json-edit.ts";
import { CODEX_EVENTS } from "./plugin-parts.ts";

const I64_LIMIT = 2n ** 63n;
const U64_LIMIT = 2n ** 64n;
const UNSIGNED_INT_TOKEN = /^\d{1,20}$/;

const COMMAND_HANDLER_FIELDS = new Set([
  "command",
  "commandWindows",
  "timeout",
  "additionalContextLimit",
  "async",
  "includeWorkspaceRoots",
  "statusMessage",
  "onFailure",
]);

const MCP_HANDLER_FIELDS = new Set([
  "server",
  "tool",
  "input",
  "timeout",
  "additionalContextLimit",
  "includeWorkspaceRoots",
  "statusMessage",
  "onFailure",
]);

// The last valid u64 and the first invalid one round to the same Number. Preserve integer tokens for the
// hook checks only after checking nesting depth: JSON.parse with a reviver traverses recursively.
export function codexHookNumber(_key: string, value: unknown, context?: { source?: string }): unknown {
  if (typeof value !== "number") return value;
  const token = context?.source;
  return token && UNSIGNED_INT_TOKEN.test(token) ? BigInt(token) : value;
}

const isOptionalText = (value: unknown): boolean => value === undefined || value === null || typeof value === "string";

const isOptionalU64 = (value: unknown): boolean =>
  value === undefined || value === null || (typeof value === "bigint" && value >= 0n && value < U64_LIMIT);

// Externally tagged unit enum HookFailurePolicy (codex-rs/protocol/src/hooks.rs) accepts "continue", "block",
// or a single-entry unit map such as {"continue": null} or {"block": {}}.
function isOptionalFailurePolicy(value: unknown): boolean {
  if (value === undefined || value === null || value === "continue" || value === "block") return true;
  if (!isRecord(value)) return false;
  const entries = Object.entries(value);
  if (entries.length !== 1) return false;
  const [key, inner] = entries[0];
  if (key !== "continue" && key !== "block") return false;
  return inner === null || (isRecord(inner) && Object.keys(inner).length === 0);
}

function isValidCodexTomlValue(value: unknown): boolean {
  if (typeof value === "string" || typeof value === "boolean") return true;
  // Codex rejects only unsigned integers outside TOML's signed range. Because codex-rs builds serde_json with
  // arbitrary_precision, larger-than-u64, decimal, and exponent tokens (including 1e999) parse as floats, not u64.
  if (typeof value === "bigint") return value < I64_LIMIT || value >= U64_LIMIT;
  if (typeof value === "number") return true;
  if (Array.isArray(value)) return value.every(isValidCodexTomlValue);
  if (isRecord(value)) return Object.values(value).every(isValidCodexTomlValue);
  return false;
}

function isValidCodexHookHandler(value: unknown): boolean {
  if (!isRecord(value) || typeof value.type !== "string") return false;
  if (value.type === "prompt" || value.type === "agent") return true;
  if (value.type === "command") {
    if (typeof value.command !== "string") return false;
    if (Object.hasOwn(value, "commandWindows") && Object.hasOwn(value, "command_windows")) return false;
    if (!isOptionalText(value.commandWindows) || !isOptionalText(value.command_windows)) return false;
    if (!isOptionalU64(value.timeout) || !isOptionalU64(value.additionalContextLimit)) return false;
    if (value.async !== undefined && typeof value.async !== "boolean") return false;
    if (value.includeWorkspaceRoots !== undefined && typeof value.includeWorkspaceRoots !== "boolean") return false;
    return isOptionalText(value.statusMessage) && isOptionalFailurePolicy(value.onFailure);
  }
  if (value.type === "mcp_tool") {
    if (typeof value.server !== "string" || typeof value.tool !== "string") return false;
    if (value.input !== undefined && (!isRecord(value.input) || !Object.values(value.input).every(isValidCodexTomlValue))) return false;
    if (!isOptionalU64(value.timeout) || !isOptionalU64(value.additionalContextLimit)) return false;
    if (value.includeWorkspaceRoots !== undefined && typeof value.includeWorkspaceRoots !== "boolean") return false;
    return isOptionalText(value.statusMessage) && isOptionalFailurePolicy(value.onFailure);
  }
  return false;
}

function isValidCodexMatcherGroup(group: unknown): boolean {
  if (Array.isArray(group)) {
    if (group.length > 2) return false;
    if (group.length >= 1 && !isOptionalText(group[0])) return false;
    return group.length < 2 || (Array.isArray(group[1]) && group[1].every(isValidCodexHookHandler));
  }
  if (!isRecord(group) || !isOptionalText(group.matcher)) return false;
  return group.hooks === undefined || (Array.isArray(group.hooks) && group.hooks.every(isValidCodexHookHandler));
}

// Mirrors HooksFile (deny_unknown_fields) and HookEventsToml in Codex 0.180.0.
export function isValidCodexHooksFile(value: unknown): boolean {
  if (!isRecord(value)) return false;
  for (const key of Object.keys(value)) {
    if (key !== "description" && key !== "hooks") return false;
  }
  if (!isOptionalText(value.description)) return false;
  if (value.hooks === undefined) return true;
  if (!isRecord(value.hooks)) return false;
  for (const event of CODEX_EVENTS) {
    const groups = value.hooks[event];
    if (groups === undefined) continue;
    if (!Array.isArray(groups) || !groups.every(isValidCodexMatcherGroup)) return false;
  }
  return true;
}

function validateHandlerText(text: string, span: JsonValueSpan, parsed: unknown): boolean {
  if (text[span.valueStart] !== "{" || !isRecord(parsed)) return false;
  // Internally tagged HookHandlerConfig buffers the entire handler into serde Content at depth 5 (root -> hooks ->
  // event -> group -> hooks), enforcing serde_json's nesting limit and Unicode scalar validity on every string inside.
  if (exceedsCodexJsonDepth(parsed, 5) || !wellFormedJsonStrings(text, span)) return false;
  const entries = [...jsonObjectEntries(text, jsonObjectSpan(text, span.valueStart))];
  let typeCount = 0;
  for (const { key } of entries) {
    if (key === "type") typeCount += 1;
  }
  if (typeCount !== 1 || typeof parsed.type !== "string") return false;
  if (parsed.type === "prompt" || parsed.type === "agent") return true;
  if (parsed.type !== "command" && parsed.type !== "mcp_tool") return false;

  const known = parsed.type === "command" ? COMMAND_HANDLER_FIELDS : MCP_HANDLER_FIELDS;
  const seen = new Set<string>();
  for (const { key, span: fieldSpan } of entries) {
    const slot = parsed.type === "command" && key === "command_windows" ? "commandWindows" : key;
    if (!known.has(slot)) continue;
    if (seen.has(slot)) return false;
    seen.add(slot);
    if (slot === "onFailure" && text[fieldSpan.valueStart] === "{") {
      if ([...jsonObjectEntries(text, jsonObjectSpan(text, fieldSpan.valueStart))].length !== 1) return false;
    }
  }
  return isValidCodexHookHandler(JSON.parse(text.slice(span.valueStart, span.valueEnd), codexHookNumber));
}

function validateMatcherGroupText(text: string, span: JsonValueSpan, parsed: unknown): boolean {
  if (text[span.valueStart] === "[") {
    const els = [...jsonArraySpans(text, span.valueStart)];
    if (!Array.isArray(parsed) || els.length > 2) return false;
    if (els.length >= 1 && (!isOptionalText(parsed[0]) || !wellFormedJsonStrings(text, els[0]))) return false;
    if (els.length === 2) {
      if (text[els[1].valueStart] !== "[" || !Array.isArray(parsed[1])) return false;
      let idx = 0;
      for (const h of jsonArraySpans(text, els[1].valueStart)) {
        if (!validateHandlerText(text, h, parsed[1][idx])) return false;
        idx += 1;
      }
    }
    return true;
  }
  if (text[span.valueStart] !== "{" || !isRecord(parsed)) return false;
  const seen = new Set<string>();
  for (const { key, span: fieldSpan } of jsonObjectEntries(text, jsonObjectSpan(text, span.valueStart))) {
    if (!key.isWellFormed()) return false;
    if (key === "matcher") {
      if (seen.has("matcher") || !isOptionalText(parsed.matcher) || !wellFormedJsonStrings(text, fieldSpan)) return false;
      seen.add("matcher");
    } else if (key === "hooks") {
      if (seen.has("hooks") || text[fieldSpan.valueStart] !== "[" || !Array.isArray(parsed.hooks)) return false;
      seen.add("hooks");
      let idx = 0;
      for (const h of jsonArraySpans(text, fieldSpan.valueStart)) {
        if (!validateHandlerText(text, h, parsed.hooks[idx])) return false;
        idx += 1;
      }
    }
  }
  return true;
}

// Validates already-parsed JSON text against Codex 0.180.0 load_hooks_json (serde_json::from_str::<HooksFile>),
// adding what parsed JS values drop: duplicate keys, lone surrogates, integer token bounds, and handler depth.
export function codexAcceptsHooksJsonText(text: string, parsed: unknown): boolean {
  if (!isRecord(parsed)) return false;
  const seenTop = new Set<string>();
  for (const { key, span } of jsonObjectEntries(text)) {
    if (!key.isWellFormed() || (key !== "description" && key !== "hooks") || seenTop.has(key)) return false;
    seenTop.add(key);
    if (key === "description") {
      if (!isOptionalText(parsed.description) || !wellFormedJsonStrings(text, span)) return false;
    } else {
      if (text[span.valueStart] !== "{" || !isRecord(parsed.hooks)) return false;
      const seenEvents = new Set<string>();
      for (const { key: event, span: eventSpan } of jsonObjectEntries(text, jsonObjectSpan(text, span.valueStart))) {
        if (!event.isWellFormed()) return false;
        if (!CODEX_EVENTS.has(event)) continue;
        if (seenEvents.has(event) || text[eventSpan.valueStart] !== "[" || !Array.isArray(parsed.hooks[event])) return false;
        seenEvents.add(event);
        let groupIdx = 0;
        for (const groupSpan of jsonArraySpans(text, eventSpan.valueStart)) {
          if (!validateMatcherGroupText(text, groupSpan, parsed.hooks[event][groupIdx])) return false;
          groupIdx += 1;
        }
      }
    }
  }
  return true;
}

// Mirrors Codex 0.180.0 load_hooks_json (UTF-8 + serde_json::from_str::<HooksFile>):
// any parse error rejects the entire hooks.json and loads no hook from it.
export function codexAcceptsHooksJson(raw: Buffer | string): boolean {
  let text: string;
  if (Buffer.isBuffer(raw)) {
    if (!isUtf8(raw)) return false;
    text = raw.toString("utf8");
  } else {
    text = raw;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return false;
  }
  return codexAcceptsHooksJsonText(text, parsed);
}
