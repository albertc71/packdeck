import { isUtf8 } from "node:buffer";
import { CODEX_EVENTS } from "./plugin-parts.ts";

// serde_json's default 128 recursion limit accepts 127 nested JSON containers from the root.
const CODEX_MAX_JSON_DEPTH = 127;
const I64_LIMIT = 2n ** 63n;
const U64_LIMIT = 2n ** 64n;
const UNSIGNED_INT_TOKEN = /^\d{1,20}$/;

function skipSpace(text: string, index: number): number {
  while (index < text.length) {
    const code = text.charCodeAt(index);
    if (code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d) index += 1;
    else break;
  }
  return index;
}

function readStringEnd(text: string, start: number): number {
  for (let i = start + 1; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === "\\") {
      i += 1;
      continue;
    }
    if (ch === '"') return i + 1;
  }
  return text.length;
}

function readString(text: string, start: number): { value: string; end: number } {
  const end = readStringEnd(text, start);
  return { value: JSON.parse(text.slice(start, end)) as string, end };
}

// Skips any already-validated JSON value iteratively so deep nesting inside ignored fields cannot overflow the stack.
function skipValue(text: string, start: number): number {
  const first = text[start];
  if (first === '"') return readStringEnd(text, start);
  if (first === "{" || first === "[") {
    let depth = 0;
    for (let i = start; i < text.length; i += 1) {
      const ch = text[i];
      if (ch === '"') {
        i = readStringEnd(text, i) - 1;
        continue;
      }
      if (ch === "{" || ch === "[") depth += 1;
      else if (ch === "}" || ch === "]") {
        depth -= 1;
        if (depth === 0) return i + 1;
      }
    }
    return text.length;
  }
  let i = start;
  while (i < text.length) {
    const ch = text[i];
    if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === "," || ch === "]" || ch === "}") break;
    i += 1;
  }
  return i;
}

function* objectEntries(text: string, open: number): IterableIterator<{ key: string; valueStart: number; valueEnd: number }> {
  let i = skipSpace(text, open + 1);
  while (i < text.length && text[i] !== "}") {
    const key = readString(text, i);
    i = skipSpace(text, key.end);
    const valueStart = skipSpace(text, i + 1);
    const valueEnd = skipValue(text, valueStart);
    yield { key: key.value, valueStart, valueEnd };
    i = skipSpace(text, valueEnd);
    if (text[i] === ",") i = skipSpace(text, i + 1);
  }
}

function* arrayElements(text: string, open: number): IterableIterator<{ start: number; end: number }> {
  let i = skipSpace(text, open + 1);
  while (i < text.length && text[i] !== "]") {
    const start = i;
    const end = skipValue(text, start);
    yield { start, end };
    i = skipSpace(text, end);
    if (text[i] === ",") i = skipSpace(text, i + 1);
  }
}

function isOptionalString(text: string, start: number, end: number): boolean {
  if (text.slice(start, end) === "null") return true;
  return text[start] === '"' && readString(text, start).value.isWellFormed();
}

function isBooleanToken(text: string, start: number, end: number): boolean {
  const token = text.slice(start, end);
  return token === "true" || token === "false";
}

// serde rejects decimal, exponent, negative and out-of-range tokens for u64/usize fields even when numerically integral.
function isOptionalU64Token(text: string, start: number, end: number): boolean {
  const token = text.slice(start, end);
  if (token === "null") return true;
  return UNSIGNED_INT_TOKEN.test(token) && BigInt(token) < U64_LIMIT;
}

// Externally tagged unit enum HookFailureMode accepts "continue", "block", or a single-entry unit map.
function isOptionalFailureMode(text: string, start: number, end: number): boolean {
  const token = text.slice(start, end);
  if (token === "null") return true;
  if (text[start] === '"') {
    const value = readString(text, start).value;
    return value === "continue" || value === "block";
  }
  if (text[start] === "{") {
    const entries = [...objectEntries(text, start)];
    if (entries.length !== 1) return false;
    const [entry] = entries;
    if (entry.key !== "continue" && entry.key !== "block") return false;
    if (text.slice(entry.valueStart, entry.valueEnd) === "null") return true;
    return text[entry.valueStart] === "{" && [...objectEntries(text, entry.valueStart)].length === 0;
  }
  return false;
}

// Codex converts mcp_tool.input into a TOML table, rejecting null and unsigned integers above i64::MAX (below 2^64).
function isValidTomlJsonValue(text: string, start: number, end: number): boolean {
  const stack: Array<[number, number]> = [[start, end]];
  while (stack.length > 0) {
    const [s, e] = stack.pop()!;
    const ch = text[s];
    if (ch === '"' || ch === "t" || ch === "f") continue;
    if (ch === "n") return false;
    if (ch === "[") {
      for (const el of arrayElements(text, s)) stack.push([el.start, el.end]);
      continue;
    }
    if (ch === "{") {
      for (const entry of objectEntries(text, s)) stack.push([entry.valueStart, entry.valueEnd]);
      continue;
    }
    const token = text.slice(s, e);
    if (UNSIGNED_INT_TOKEN.test(token)) {
      const value = BigInt(token);
      if (value >= I64_LIMIT && value < U64_LIMIT) return false;
    }
  }
  return true;
}

// Internally tagged HookHandlerConfig buffers the entire handler object into serde Content before inspecting fields,
// enforcing serde_json's nesting limit and Unicode scalar validity on every key and value inside it, including ignored ones.
function isValidBufferedHandler(text: string, start: number, end: number, parentDepth: number): boolean {
  let depth = parentDepth;
  for (let i = start; i < end; i += 1) {
    const ch = text[i];
    if (ch === '"') {
      const parsed = readString(text, i);
      if (!parsed.value.isWellFormed()) return false;
      i = parsed.end - 1;
      continue;
    }
    if (ch === "{" || ch === "[") {
      depth += 1;
      if (depth > CODEX_MAX_JSON_DEPTH) return false;
    } else if (ch === "}" || ch === "]") {
      depth -= 1;
    }
  }
  return true;
}

function validateHookHandler(text: string, start: number, end: number): boolean {
  if (text[start] !== "{") return false;
  if (!isValidBufferedHandler(text, start, end, 5)) return false;

  const entries = [...objectEntries(text, start)];
  let kind: string | undefined;
  let typeCount = 0;
  for (const entry of entries) {
    if (entry.key !== "type") continue;
    typeCount += 1;
    if (typeCount > 1 || text[entry.valueStart] !== '"') return false;
    kind = readString(text, entry.valueStart).value;
  }
  if (typeCount !== 1 || kind === undefined) return false;
  if (kind === "prompt" || kind === "agent") return true;
  if (kind !== "command" && kind !== "mcp_tool") return false;

  const seen = new Set<string>();
  for (const { key, valueStart, valueEnd } of entries) {
    if (key === "type") continue;
    if (kind === "command") {
      const slot = key === "command_windows" ? "commandWindows" : key;
      if (
        slot !== "command" && slot !== "commandWindows" && slot !== "timeout" && slot !== "additionalContextLimit"
        && slot !== "async" && slot !== "includeWorkspaceRoots" && slot !== "statusMessage" && slot !== "onFailure"
      ) continue;
      if (seen.has(slot)) return false;
      seen.add(slot);
      if (slot === "command") {
        if (text[valueStart] !== '"') return false;
      } else if (slot === "commandWindows" || slot === "statusMessage") {
        if (!isOptionalString(text, valueStart, valueEnd)) return false;
      } else if (slot === "timeout" || slot === "additionalContextLimit") {
        if (!isOptionalU64Token(text, valueStart, valueEnd)) return false;
      } else if (slot === "async" || slot === "includeWorkspaceRoots") {
        if (!isBooleanToken(text, valueStart, valueEnd)) return false;
      } else if (!isOptionalFailureMode(text, valueStart, valueEnd)) {
        return false;
      }
    } else {
      if (
        key !== "server" && key !== "tool" && key !== "input" && key !== "timeout"
        && key !== "additionalContextLimit" && key !== "includeWorkspaceRoots" && key !== "statusMessage" && key !== "onFailure"
      ) continue;
      if (seen.has(key)) return false;
      seen.add(key);
      if (key === "server" || key === "tool") {
        if (text[valueStart] !== '"') return false;
      } else if (key === "input") {
        if (text[valueStart] !== "{" || !isValidTomlJsonValue(text, valueStart, valueEnd)) return false;
      } else if (key === "timeout" || key === "additionalContextLimit") {
        if (!isOptionalU64Token(text, valueStart, valueEnd)) return false;
      } else if (key === "includeWorkspaceRoots") {
        if (!isBooleanToken(text, valueStart, valueEnd)) return false;
      } else if (key === "statusMessage") {
        if (!isOptionalString(text, valueStart, valueEnd)) return false;
      } else if (!isOptionalFailureMode(text, valueStart, valueEnd)) {
        return false;
      }
    }
  }
  return kind === "command" ? seen.has("command") : seen.has("server") && seen.has("tool");
}

function validateMatcherGroup(text: string, start: number): boolean {
  if (text[start] === "[") {
    const els = [...arrayElements(text, start)];
    if (els.length > 2) return false;
    if (els.length >= 1 && !isOptionalString(text, els[0].start, els[0].end)) return false;
    if (els.length === 2) {
      if (text[els[1].start] !== "[") return false;
      for (const h of arrayElements(text, els[1].start)) {
        if (!validateHookHandler(text, h.start, h.end)) return false;
      }
    }
    return true;
  }
  if (text[start] !== "{") return false;
  const seen = new Set<string>();
  for (const { key, valueStart, valueEnd } of objectEntries(text, start)) {
    if (!key.isWellFormed()) return false;
    if (key === "matcher") {
      if (seen.has("matcher")) return false;
      seen.add("matcher");
      if (!isOptionalString(text, valueStart, valueEnd)) return false;
    } else if (key === "hooks") {
      if (seen.has("hooks")) return false;
      seen.add("hooks");
      if (text[valueStart] !== "[") return false;
      for (const h of arrayElements(text, valueStart)) {
        if (!validateHookHandler(text, h.start, h.end)) return false;
      }
    }
  }
  return true;
}

function validateHookEvents(text: string, start: number): boolean {
  if (text[start] !== "{") return false;
  const seen = new Set<string>();
  for (const { key, valueStart } of objectEntries(text, start)) {
    if (!key.isWellFormed()) return false;
    if (!CODEX_EVENTS.has(key)) continue;
    if (seen.has(key)) return false;
    seen.add(key);
    if (text[valueStart] !== "[") return false;
    for (const group of arrayElements(text, valueStart)) {
      if (!validateMatcherGroup(text, group.start)) return false;
    }
  }
  return true;
}

// Mirrors Codex 0.180.0 load_hooks_json (serde_json::from_str::<HooksFile> over UTF-8 text):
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
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
  const rootOpen = skipSpace(text, 0);
  if (text[rootOpen] !== "{") return false;
  const seen = new Set<string>();
  for (const { key, valueStart, valueEnd } of objectEntries(text, rootOpen)) {
    if (!key.isWellFormed()) return false;
    if (key !== "description" && key !== "hooks") return false;
    if (seen.has(key)) return false;
    seen.add(key);
    if (key === "description") {
      if (!isOptionalString(text, valueStart, valueEnd)) return false;
    } else if (!validateHookEvents(text, valueStart)) {
      return false;
    }
  }
  return true;
}
