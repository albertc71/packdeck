/**
 * Edits one JSON property or string array and leaves every other byte in place.
 * A full rewrite would show unrelated entries as changed.
 */

export type JsonEdit = unknown;

export interface JsonEditOptions {
  allowBom?: boolean;
}

// JSON whitespace is only ASCII space, tab, LF and CR; String.trim() also strips U+FEFF and U+00A0.
const JSON_BLANK = /^[ \t\r\n]*$/;

export function stripLeadingBom(text: string, allowBom = false): { prefix: string; body: string } {
  if (allowBom && text.startsWith("\uFEFF")) return { prefix: "\uFEFF", body: text.slice(1) };
  return { prefix: "", body: text };
}

export function isBlankJson(text: string, allowBom = false): boolean {
  return JSON_BLANK.test(stripLeadingBom(text, allowBom).body);
}

interface Span {
  open: number;
  close: number;
}

interface KeySpan {
  keyStart: number;
  valueStart: number;
  valueEnd: number;
}

export function setJsonKey(
  text: string,
  path: string[],
  key: string,
  value: JsonEdit | undefined,
  options?: JsonEditOptions,
): string {
  const { prefix, body } = stripLeadingBom(text, options?.allowBom);
  if (JSON_BLANK.test(body)) {
    if (path.length > 0) throw new Error(`missing ${path.join(".")} in empty JSON`);
    if (value === undefined) return `${prefix}{}\n`;
    return `${prefix}${JSON.stringify({ [key]: value }, null, 2)}\n`;
  }
  JSON.parse(body);
  let object = rootObject(body);
  for (const segment of path) {
    const found = findKey(body, object, segment);
    if (!found) throw new Error(`missing ${[...path, key].join(".")}`);
    if (body[found.valueStart] !== "{") throw new Error(`${segment} is not an object`);
    object = { open: found.valueStart, close: matchingBracket(body, found.valueStart, "{", "}") };
  }
  const existing = findKey(body, object, key);
  if (value === undefined) {
    if (!existing) return text;
    return prefix + deleteProperty(body, existing);
  }
  const rendered = JSON.stringify(value);
  if (existing) {
    return prefix + body.slice(0, existing.valueStart) + rendered + body.slice(existing.valueEnd);
  }
  return prefix + insertProperty(body, object, key, rendered);
}

export function editJsonStringArray(
  text: string,
  path: string[],
  key: string,
  add: string[],
  remove: string[],
): string {
  const source = text.trim() === "" ? "{}\n" : text;
  JSON.parse(source);
  let object = rootObject(source);
  for (const segment of path) {
    const found = findKey(source, object, segment);
    if (!found) throw new Error(`missing ${path.join(".")}`);
    if (source[found.valueStart] !== "{") throw new Error(`${segment} is not an object`);
    object = { open: found.valueStart, close: matchingBracket(source, found.valueStart, "{", "}") };
  }
  const existing = findKey(source, object, key);
  const removeSet = new Set(remove);
  if (!existing) {
    if (add.length === 0) return source;
    return insertProperty(source, object, key, JSON.stringify(add));
  }
  if (source[existing.valueStart] !== "[") throw new Error(`${key} is not an array`);
  const arrayClose = matchingBracket(source, existing.valueStart, "[", "]");
  const raw = source.slice(existing.valueStart, arrayClose + 1);
  const items = JSON.parse(raw) as unknown[];
  if (!items.every((item) => typeof item === "string")) throw new Error(`${key} is not a string array`);
  const next = (items as string[]).filter((item) => !removeSet.has(item));
  for (const item of add) {
    if (!next.includes(item)) next.push(item);
  }
  return source.slice(0, existing.valueStart) + JSON.stringify(next) + source.slice(arrayClose + 1);
}

function rootObject(text: string): Span {
  const start = skipSpace(text, 0);
  if (text[start] !== "{") throw new Error("JSON root is not an object");
  return { open: start, close: matchingBracket(text, start, "{", "}") };
}

// JSON.parse has already checked the syntax. Iterate the original spellings because the parsed object
// retains only the last occurrence of a key, even when two keys use different escapes.
export function* jsonObjectEntries(text: string, object = rootObject(text)): IterableIterator<{ key: string; span: KeySpan }> {
  let index = object.open + 1;
  while (index < object.close) {
    index = skipSpace(text, index);
    if (index >= object.close || text[index] === "}") return;
    if (text[index] !== '"') throw new Error("expected a key");
    const keyStart = index;
    const parsed = readString(text, index);
    index = skipSpace(text, parsed.end);
    if (text[index] !== ":") throw new Error("expected a colon");
    const valueStart = skipSpace(text, index + 1);
    const valueEnd = skipValue(text, valueStart);
    yield { key: parsed.value, span: { keyStart, valueStart, valueEnd } };
    index = skipSpace(text, valueEnd);
    if (text[index] === ",") index += 1;
  }
}

// JSON.parse accepts unpaired surrogate escapes, unlike decoders that require Unicode scalar values.
export function wellFormedJsonStrings(text: string, { valueStart, valueEnd }: KeySpan): boolean {
  for (let i = valueStart; i < valueEnd; i++) {
    if (text[i] !== '"') continue;
    const { value, end } = readString(text, i);
    if (!value.isWellFormed()) return false;
    i = end - 1;
  }
  return true;
}

function findKey(text: string, object: Span, key: string): KeySpan | null {
  for (const entry of jsonObjectEntries(text, object)) if (entry.key === key) return entry.span;
  return null;
}

function insertProperty(text: string, object: Span, key: string, rendered: string): string {
  const newline = text.match(/\r?\n/)?.[0] ?? "\n";
  const line = `${newline}  ${JSON.stringify(key)}: ${rendered}`;
  const inner = text.slice(object.open + 1, object.close);
  if (inner.trim() === "") {
    // Only an empty root has its original bytes in the journal. For nested maps, deletion removes the
    // property's leading line break, so leave the original whitespace before the closing brace intact.
    if (object.open !== skipSpace(text, 0)) {
      const property = inner.includes("\n") ? line : line.trimStart();
      return text.slice(0, object.open + 1) + property + text.slice(object.open + 1);
    }
    return text.slice(0, object.open + 1) + line + newline + text.slice(object.close);
  }
  return text.slice(0, object.open + 1) + line + "," + text.slice(object.open + 1);
}

function deleteProperty(text: string, keySpan: KeySpan): string {
  let start = keySpan.keyStart;
  let end = keySpan.valueEnd;
  let before = start - 1;
  while (before >= 0 && /[ \t]/.test(text[before])) before -= 1;
  if (text[before] === "\n") start = text[before - 1] === "\r" ? before - 1 : before;
  const after = skipSpace(text, end);
  if (text[after] === ",") {
    end = after + 1;
  } else {
    while (before >= 0 && /\s/.test(text[before])) before -= 1;
    if (text[before] === ",") start = before;
  }
  return text.slice(0, start) + text.slice(end);
}

function matchingBracket(text: string, open: number, left: string, right: string): number {
  let depth = 0;
  for (let index = open; index < text.length; index += 1) {
    const char = text[index];
    if (char === '"') {
      index = readString(text, index).end - 1;
      continue;
    }
    if (char === left) depth += 1;
    else if (char === right) {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  throw new Error("unclosed JSON value");
}

function skipValue(text: string, start: number): number {
  const char = text[start];
  if (char === '"') return readString(text, start).end;
  if (char === "{") return matchingBracket(text, start, "{", "}") + 1;
  if (char === "[") return matchingBracket(text, start, "[", "]") + 1;
  const match = text.slice(start).match(/^(true|false|null|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/);
  if (!match) throw new Error(`unreadable JSON value at ${start}`);
  return start + match[0].length;
}

function readString(text: string, start: number): { value: string; end: number } {
  let value = "";
  for (let index = start + 1; index < text.length; index += 1) {
    const char = text[index];
    if (char === "\\") {
      value += char + text[index + 1];
      index += 1;
      continue;
    }
    if (char === '"') return { value: JSON.parse(text.slice(start, index + 1)) as string, end: index + 1 };
  }
  throw new Error("unclosed string");
}

function skipSpace(text: string, index: number): number {
  while (index < text.length && /\s/.test(text[index])) index += 1;
  return index;
}
