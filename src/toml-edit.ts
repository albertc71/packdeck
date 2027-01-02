/**
 * Codex keeps comments in its TOML settings; a rewrite would drop them.
 */
import fs from "node:fs";
import path from "node:path";
import { parse as parseToml } from "smol-toml";
import { parseHookBackground, parseHookOnFailure } from "./hook-blocking.ts";
import { keepsHome, unknownHome } from "./hook-home.ts";
import type { HookFailureAction } from "./types.ts";

export function upsertTable(text: string, header: string, assignments: Record<string, string> | null): string {
  const newline = lineEnding(text);
  const normalized = terminate(text, newline);
  const block = findTable(normalized, header);
  if (assignments === null) return block ? removeBlock(normalized, block) : text;
  if (!block) {
    return appendBlock(normalized, [header, ...Object.entries(assignments).map(([key, value]) => `${formatTomlKey(key)} = ${value}`)], newline);
  }
  const blockNewline = lineEnding(normalized.slice(block.start, block.headerEnd));
  let body = normalized.slice(block.headerEnd, block.end);
  for (const [key, value] of Object.entries(assignments)) {
    body = upsertAssignment(body, key, value, blockNewline);
  }
  return normalized.slice(0, block.headerEnd) + body + normalized.slice(block.end);
}

export function removeAssignment(text: string, header: string, key: string): string {
  const block = findTable(text, header);
  if (!block) return text;
  const body = text.slice(block.headerEnd, block.end);
  const assignment = findAssignment(body, key);
  if (!assignment) return text;
  const ending = /^[ \t]*\r?\n/.exec(body.slice(assignment.end))?.[0] ?? "";
  const end = assignment.end + ending.length;
  return text.slice(0, block.headerEnd) + body.slice(0, assignment.start) + body.slice(end) + text.slice(block.end);
}

export function tableExists(text: string, header: string): boolean {
  return findTable(text, header) !== null;
}

export function* tomlTableHeaders(text: string): IterableIterator<string> {
  for (const { header } of tableBlocks(text)) yield header;
}

export function assignmentValue(text: string, header: string, key: string): string {
  const block = findTable(text, header);
  if (!block) return "absent";
  const assignment = findAssignment(text.slice(block.headerEnd, block.end), key);
  return assignment ? assignment.raw.trim() : "absent";
}

// True when the array assigned to key is written as nothing but brackets and blanks: no item and no comment to keep.
export function arrayIsBare(text: string, section: string, key: string): boolean {
  return /^\[\s*\]$/.test(assignmentValue(text, `[${section}]`, key));
}

// A table with nothing in it at all, not even a comment of the person's.
export function tableIsBare(text: string, header: string): boolean {
  const block = findTable(text, header);
  return block !== null && text.slice(block.start, block.headerEnd).trim() === header && text.slice(block.headerEnd, block.end).trim() === "";
}

export function tableIsEmpty(text: string, header: string): boolean {
  const block = findTable(text, header);
  if (!block) return true;
  return !text
    .slice(block.headerEnd, block.end)
    .split("\n")
    .some((line) => line.trim() !== "" && !line.trim().startsWith("#"));
}

type TomlStringStyle = "basic" | "literal";

export function tomlStringArrayItemStyle(text: string, section: string, key: string, item: string): TomlStringStyle | undefined {
  const raw = assignmentValue(text, `[${section}]`, key);
  const match = parseStringArray(raw).find(({ value }) => value === item);
  if (!match) return undefined;
  return match.spelling.startsWith("'") ? "literal" : "basic";
}

// The string items of one array, with the quote style each was written in; empty when the key is absent.
export function tomlStringArrayItems(text: string, section: string, key: string): { value: string; literal: boolean }[] {
  const raw = assignmentValue(text, `[${section}]`, key);
  if (raw === "absent" || !raw.startsWith("[")) return [];
  return parseStringArray(raw).map(({ value, spelling }) => ({ value, literal: spelling.startsWith("'") }));
}

// The string items of an array value as assignmentValue gives it; none for "absent" or a value that is not an array.
export function tomlArrayValueItems(raw: string): string[] {
  return raw.startsWith("[") ? parseStringArray(raw).map(({ value }) => value) : [];
}

export function tomlKeyExists(text: string, section: string, key: string): boolean {
  return assignmentValue(text, `[${section}]`, key) !== "absent";
}

type TomlStringAddition = { value: string; literal: boolean };

// Adds and removes items in place: every other byte of the array, its layout, comments, line endings and the
// spelling of the items kept, stays as it was. A new item copies the layout of the array's last item.
export function editTomlStringArray(
  text: string, section: string, key: string, add: TomlStringAddition[], remove: string[],
): string {
  const newline = lineEnding(text);
  const header = `[${section}]`;
  let working = terminate(text, newline);
  let block = findTable(working, header);
  if (!block) {
    if (add.length === 0) return text;
    // A table written as a dotted key or an inline table cannot be given a second [section] header.
    if (declaresAsKey(working, section)) {
      throw new Error(`[${section}] is written as a dotted key or an inline table, which Packdeck does not edit`);
    }
    for (const other of tableBlocks(working)) {
      if (other.header === `[[${section}]]`) throw new Error(`[${section}] is written as an array of tables, which Packdeck does not edit`);
    }
    working = appendBlock(working, [header], newline);
    block = findTable(working, header);
  }
  if (!block) throw new Error(`missing [${section}]`);
  const bodyAt = block.headerEnd;
  const assignment = findAssignment(working.slice(bodyAt, block.end), key);
  if (!assignment) {
    if (add.length === 0) return working === terminate(text, newline) ? text : working;
    if (redeclares(working, block, section, key)) {
      throw new Error(`${key} in [${section}] is written as a dotted key or a table of its own, which Packdeck does not edit`);
    }
    const spellings = add.filter((item, at) => add.findIndex((other) => other.value === item.value) === at).map(spell);
    const inserted = `${key} = [${spellings.join(", ")}]${lineEnding(working.slice(block.start, block.headerEnd))}`;
    return working.slice(0, bodyAt) + inserted + working.slice(bodyAt);
  }
  const valueAt = bodyAt + assignment.end - assignment.raw.length;
  if (!assignment.raw.startsWith("[")) throw new Error(`${key} in [${section}] is not an array`);
  let array = assignment.raw;
  // Only strings are items Packdeck can tell apart; any other element is refused rather than written around.
  const brackets = Array.from(array.matchAll(arrayToken), ([token]) => token).filter((token) => token === "[" || token === "]").length;
  if (brackets !== 2 || array.replace(arrayToken, "").replace(/[\s,[\]]/g, "") !== "") {
    throw new Error(`${key} in [${section}] holds something other than strings, which Packdeck does not edit`);
  }
  // Every copy of a removed value goes, so none is left behind to keep the item on.
  for (const value of new Set(remove)) while (arrayItems(array).some((item) => item.value === value)) array = removeArrayItem(array, value);
  for (const item of add) {
    if (!arrayItems(array).some(({ value }) => value === item.value)) array = appendArrayItem(array, spell(item), newline);
  }
  return working.slice(0, valueAt) + array + working.slice(valueAt + assignment.raw.length);
}

// True when the top level, before the first table header, declares the section as a key: a dotted key or an inline
// table. A line inside a multiline string is not a declaration, and a key is read by what it names.
function declaresAsKey(text: string, section: string): boolean {
  let lex: Lex = { quote: null, depth: 0 };
  for (let start = 0; start <= text.length; ) {
    const lineEnd = text.indexOf("\n", start);
    const line = text.slice(start, lineEnd < 0 ? text.length : lineEnd);
    if (!inValue(lex)) {
      if (normalizedHeader(line) !== null) return false;
      const found = /^[ \t]*("(?:\\.|[^"\\])*"|'[^']*'|[A-Za-z0-9_-]+)[ \t]*(?:=|\.)/.exec(line);
      if (found && keyName(found[1]) === section) return true;
    }
    lex = lexAfter(line, lex);
    if (lineEnd < 0) break;
    start = lineEnd + 1;
  }
  return false;
}

// True when the key is already declared another way than as an assignment in its table: a dotted key in the table, or a
// table of its own below it. A second declaration would be invalid TOML.
function redeclares(text: string, block: TableBlock, section: string, key: string): boolean {
  const below = [`[${section}.${key}]`, `[[${section}.${key}]]`, `[${section}.${key}.`, `[[${section}.${key}.`];
  let lex: Lex = { quote: null, depth: 0 };
  for (let start = 0; start <= text.length; ) {
    const lineEnd = text.indexOf("\n", start);
    const line = text.slice(start, lineEnd < 0 ? text.length : lineEnd);
    if (!inValue(lex)) {
      const header = normalizedHeader(line);
      if (header !== null && below.some((prefix) => header === prefix || (prefix.endsWith(".") && header.startsWith(prefix)))) return true;
      const found = start >= block.headerEnd && start < block.end ? /^[ \t]*("(?:\\.|[^"\\])*"|'[^']*'|[A-Za-z0-9_-]+)[ \t]*\./.exec(line) : null;
      if (found && keyName(found[1]) === key) return true;
    }
    lex = lexAfter(line, lex);
    if (lineEnd < 0) break;
    start = lineEnd + 1;
  }
  return false;
}

function spell({ value, literal }: TomlStringAddition): string {
  return quoteToml(value, literal);
}

type ArrayItem = { value: string; spelling: string; start: number; end: number };

function arrayItems(raw: string): ArrayItem[] {
  const items: ArrayItem[] = [];
  let depth = 0;
  for (const { 0: token, index } of raw.matchAll(arrayToken)) {
    if (token === "[") depth += 1;
    else if (token === "]") depth -= 1;
    else if ((token.startsWith('"') || token.startsWith("'")) && depth === 1) {
      items.push({ value: unquote(token), spelling: token, start: index, end: index + token.length });
    } else if (token.startsWith('"') || token.startsWith("'")) {
      throw new Error("nested TOML arrays are not supported");
    }
  }
  return items;
}

function removeArraySpan(raw: string, items: ReadonlyArray<{ start: number; end: number }>, at: number): string {
  const item = items[at];
  if (!item) return raw;
  const lineStart = raw.lastIndexOf("\n", item.start - 1) + 1;
  const lineEndAt = raw.indexOf("\n", item.end);
  const after = raw.slice(item.end, lineEndAt < 0 ? raw.length : lineEndAt);
  const commaAt = nextComma(raw, item.end);
  // A lone item on its line, with only its comma and its own comment after it, goes with its whole line. A comma that
  // follows on a later line goes with it: its whole line when it holds nothing else, otherwise the comma alone.
  if (lineStart > 0 && /^[ \t]*$/.test(raw.slice(lineStart, item.start)) && /^[ \t]*,?[ \t]*(?:#[^\r\n]*)?\r?$/.test(after) && lineEndAt >= 0) {
    let rest = raw.slice(lineEndAt + 1);
    if (commaAt > lineEndAt) {
      const commaPos = commaAt - (lineEndAt + 1);
      const lineFrom = rest.lastIndexOf("\n", commaPos) + 1;
      const lineTo = rest.indexOf("\n", commaPos);
      const whole = rest.slice(lineFrom, lineTo < 0 ? rest.length : lineTo);
      // A comma-only line goes with the comma; a comment on it stays on a line of its own.
      rest =
        /^[ \t]*,[ \t]*(?:#[^\r\n]*)?\r?$/.test(whole) && lineTo >= 0
          ? rest.slice(0, lineFrom) + (/#/.test(whole) ? `${whole.replace(/^([ \t]*),[ \t]*/, "$1")}\n` : "") + rest.slice(lineTo + 1)
          : rest.slice(0, commaPos) + rest.slice(commaPos + 1).replace(/^[ \t]+/, "");
    }
    // A comment beside the item, whoever wrote it, stays on a line of its own.
    const kept = /#/.test(after) ? `${raw.slice(0, item.start)}${after.replace(/^[ \t]*,?[ \t]*/, "")}\n` : raw.slice(0, lineStart);
    return kept + rest;
  }
  if (commaAt >= 0) {
    const between = raw.slice(item.end, commaAt);
    const tail = raw.slice(commaAt + 1).replace(/^[ \t]+/, "");
    return raw.slice(0, item.start) + (between.trim() === "" ? "" : between) + tail;
  }
  if (at > 0) {
    // Only the comma that separated it from the item before goes; a comment between the two stays.
    const before = items[at - 1].end;
    const sepComma = before + separatorComma(raw.slice(before, item.start));
    const kept = raw.slice(sepComma + 1, item.start);
    return raw.slice(0, sepComma) + (kept.trim() === "" ? "" : kept) + raw.slice(item.end);
  }
  return raw.slice(0, item.start) + raw.slice(item.end);
}

function removeArrayItem(raw: string, value: string): string {
  const items = arrayItems(raw);
  const at = items.findIndex((item) => item.value === value);
  return at < 0 ? raw : removeArraySpan(raw, items, at);
}

// The comma after an item, which may sit on a line of its own, skipping whitespace and comments; -1 when none follows.
function nextComma(raw: string, from: number): number {
  for (let at = from; at < raw.length; at += 1) {
    if (raw[at] === "#") {
      const lineEnd = raw.indexOf("\n", at);
      at = lineEnd < 0 ? raw.length : lineEnd;
    } else if (raw[at] === ",") return at;
    else if (!/\s/.test(raw[at])) return -1;
  }
  return -1;
}

// Where the comma between two items is, skipping a comment that may hold commas of its own.
function separatorComma(between: string): number {
  for (let at = 0; at < between.length; at += 1) {
    if (between[at] === "#") {
      const lineEnd = between.indexOf("\n", at);
      at = lineEnd < 0 ? between.length : lineEnd;
    } else if (between[at] === ",") return at;
  }
  return 0;
}

function appendArraySpan(raw: string, items: ReadonlyArray<{ start: number; end: number }>, spelling: string, newline: string): string {
  const close = raw.lastIndexOf("]");
  const last = items[items.length - 1];
  if (!last) {
    const open = raw.indexOf("[");
    if (!raw.includes("\n")) return `${raw.slice(0, open + 1)}${spelling}${raw.slice(open + 1)}`;
    const closeLine = raw.lastIndexOf("\n", close) + 1;
    const indent = /^[ \t]*$/.test(raw.slice(closeLine, close)) ? `${raw.slice(closeLine, close)}  ` : "  ";
    return `${raw.slice(0, closeLine)}${indent}${spelling},${newline}${raw.slice(closeLine)}`;
  }
  const lineStart = raw.lastIndexOf("\n", last.start - 1) + 1;
  const indentText = raw.slice(lineStart, last.start);
  const ownLine = lineStart > 0 && /^[ \t]*$/.test(indentText);
  const commaAt = nextComma(raw, last.end);
  const comma = commaAt >= 0;
  // A closing bracket on the item's own line takes the new item before it, never after it.
  const closesHere = !raw.slice(last.end, close).includes("\n") || (comma && !raw.slice(commaAt, close).includes("\n"));
  if (!ownLine || closesHere) return raw.slice(0, last.end) + `, ${spelling}` + raw.slice(last.end);
  const lineEndAt = raw.indexOf("\n", comma ? commaAt : last.end);
  const eol = lineEndAt < 0 ? raw.length : lineEndAt;
  const crlf = eol > 0 && raw[eol - 1] === "\r";
  const stop = crlf ? eol - 1 : eol;
  const ending = crlf ? "\r\n" : newline;
  if (comma) return `${raw.slice(0, stop)}${ending}${indentText}${spelling},${raw.slice(stop)}`;
  // The last item had no comma: it gets one before its comment, and the new item follows in the same style.
  const head = `${raw.slice(0, last.end)},${raw.slice(last.end, stop)}`;
  return `${head}${ending}${indentText}${spelling}${raw.slice(stop)}`;
}

function insertArraySpan(raw: string, items: ReadonlyArray<{ start: number; end: number }>, spelling: string, index: number, newline: string): string {
  if (items.length === 0 || index >= items.length) return appendArraySpan(raw, items, spelling, newline);
  const target = items[Math.max(0, index)];
  const lineStart = raw.lastIndexOf("\n", target.start - 1) + 1;
  const indentText = raw.slice(lineStart, target.start);
  const ownLine = lineStart > 0 && /^[ \t]*$/.test(indentText);
  if (ownLine) return `${raw.slice(0, lineStart)}${indentText}${spelling},${newline}${raw.slice(lineStart)}`;
  return `${raw.slice(0, target.start)}${spelling}, ${raw.slice(target.start)}`;
}

function appendArrayItem(raw: string, spelling: string, newline: string): string {
  return appendArraySpan(raw, arrayItems(raw), spelling, newline);
}

export function skillsConfigValue(text: string, skillPath: string): string {
  const match = findSkillConfig(text, skillPath);
  return match ? match.enabled?.value ?? "true" : "absent";
}

export function upsertSkillsConfig(text: string, skillPath: string, enabled: boolean | null): string {
  const newline = lineEnding(text);
  const normalized = terminate(text, newline);
  const match = findSkillConfig(normalized, skillPath);
  if (enabled === null) return match ? removeBlock(normalized, match) : text;
  if (!match) {
    return appendBlock(normalized, ["[[skills.config]]", `path = ${quoteToml(skillPath)}`, `enabled = ${enabled}`], newline);
  }
  if (match.enabled) {
    const { start, value } = match.enabled;
    return normalized.slice(0, start) + String(enabled) + normalized.slice(start + value.length);
  }
  const blockNewline = lineEnding(normalized.slice(match.start, match.headerEnd));
  return normalized.slice(0, match.headerEnd) + `enabled = ${enabled}${blockNewline}` + normalized.slice(match.headerEnd);
}

function lineEnding(text: string): string {
  return text.match(/\r?\n/)?.[0] ?? "\n";
}

function terminate(text: string, newline: string): string {
  return text.endsWith("\n") || text === "" ? text : text + newline;
}

function appendBlock(text: string, lines: string[], newline: string): string {
  // Give each appended block its own separator so undo does not consume a pre-existing blank line.
  return text + (text === "" ? "" : newline) + lines.join(newline) + newline;
}

function removeBlock(text: string, block: { start: number; end: number }): string {
  const prefix = text.slice(0, block.start).replace(/(\r?\n)\r?\n$/, "$1");
  return prefix + text.slice(block.end);
}

function upsertAssignment(body: string, key: string, value: string, newline: string): string {
  const renderedKey = formatTomlKey(key);
  const assignment = findAssignment(body, key);
  if (!assignment) return `${renderedKey} = ${value}${newline}` + body;
  return body.slice(0, assignment.start) + `${assignment.indent}${renderedKey} = ${value}` + body.slice(assignment.end);
}

const headerKey = /(?:[A-Za-z0-9_-]+|"(?:\\.|[^"\\])*"|'[^']*')/g;
const headerPath = String.raw`[ \t]*${headerKey.source}(?:[ \t]*\.[ \t]*${headerKey.source})*[ \t]*`;
const headerLine = new RegExp(String.raw`^\uFEFF?[ \t]*(?:\[\[(${headerPath})\]\]|\[(${headerPath})\])[ \t]*(?:#[^\r]*)?\r?$`);

function normalizedHeader(line: string): string | null {
  const match = headerLine.exec(line);
  if (!match) return null;
  // A quoted key that a bare one could spell names the same table.
  const keys = Array.from((match[1] ?? match[2]).matchAll(headerKey), ([key]) => {
    const name = unquote(key);
    return /^[A-Za-z0-9_-]+$/.test(name) ? name : JSON.stringify(name);
  }).join(".");
  return match[1] ? `[[${keys}]]` : `[${keys}]`;
}

const multilineEnd = { '"""': /\\.|"{3,5}/, "'''": /'{3,5}/ };
const valueToken = /#|"""|'''|"(?:\\.|[^"\\])*"|'[^']*'|[[\]{}]/;
const strictValueToken = new RegExp(valueToken.source + `|["']`);
type MultilineQuote = keyof typeof multilineEnd | null;

// A line is part of a value, not a table header or a key, while a multiline string or an array is still open.
type Lex = { quote: MultilineQuote; depth: number };

function inValue({ quote, depth }: Lex): boolean {
  return quote !== null || depth > 0;
}

function lexAfter(line: string, lex: Lex, strictStack?: string[]): Lex {
  let { quote, depth } = lex;
  while (line.length > 0) {
    const token = (quote ? multilineEnd[quote] : strictStack ? strictValueToken : valueToken).exec(line);
    if (!token || token[0] === "#") break;
    line = line.slice(token.index + token[0].length);
    if (quote) {
      if (!token[0].startsWith("\\")) quote = null;
      else if (strictStack && !/^\\[ \t]*\r?$/.test(token[0] + line)) {
        decodeBasicString(token[0] + line.slice(0, token[0] === "\\u" ? 4 : token[0] === "\\U" ? 8 : 0));
      }
    } else if (token[0] === '"""' || token[0] === "'''") {
      quote = token[0];
    } else if (token[0] === "[" || token[0] === "{") {
      strictStack?.push(token[0]);
      depth += 1;
    } else if (token[0] === "]" || token[0] === "}") {
      if (strictStack && strictStack.pop() !== (token[0] === "]" ? "[" : "{")) {
        throw new Error("mismatched TOML value delimiters");
      }
      depth = Math.max(0, depth - 1);
    } else if (strictStack && (token[0].startsWith('"') || token[0].startsWith("'"))) {
      if (token[0].length === 1) throw new Error("unclosed TOML string");
      unquote(token[0]);
    }
  }
  return { quote, depth };
}

type TableBlock = { header: string; start: number; headerEnd: number; end: number };

export function* tableBlocks(text: string): IterableIterator<TableBlock> {
  let block: Omit<TableBlock, "end"> | undefined;
  let lex: Lex = { quote: null, depth: 0 };
  let start = 0;
  for (const line of text.split("\n")) {
    const headerEnd = Math.min(start + line.length + 1, text.length);
    // Multiline settings such as Codex instructions can contain examples of these same headers.
    const header = !inValue(lex) ? normalizedHeader(line) : null;
    if (header !== null) {
      if (block) yield { ...block, end: start };
      block = { header, start, headerEnd };
    } else {
      lex = lexAfter(line, lex);
    }
    start = headerEnd;
  }
  if (block) yield { ...block, end: text.length };
}

export function findTable(text: string, header: string): TableBlock | null {
  for (const block of tableBlocks(text)) {
    if (block.header === header) return block;
  }
  return null;
}

export function findTables(text: string, header: string): TableBlock[] {
  const found: TableBlock[] = [];
  for (const block of tableBlocks(text)) {
    if (block.header === header) found.push(block);
  }
  return found;
}

const assignmentStart = /^([ \t]*)("(?:\\.|[^"\\])*"|'[^']*'|[A-Za-z0-9_-]+)[ \t]*=[ \t]*/;

function keyName(spelling: string): string | null {
  try {
    return unquote(spelling);
  } catch {
    return null;
  }
}

// A key is matched by what it names, however it is spelled, and only on a line that is not inside a multiline string.
export function findAssignment(body: string, key: string): { start: number; end: number; indent: string; raw: string } | null {
  let lex: Lex = { quote: null, depth: 0 };
  for (let start = 0; start <= body.length; ) {
    const lineEnd = body.indexOf("\n", start);
    const line = body.slice(start, lineEnd < 0 ? body.length : lineEnd);
    const found = !inValue(lex) ? assignmentStart.exec(line) : null;
    if (found && keyName(found[2]) === key) {
      const valueStart = start + found[0].length;
      const raw = readTomlValue(body, valueStart);
      return { start, end: valueStart + raw.length, indent: found[1], raw };
    }
    lex = lexAfter(line, lex);
    if (lineEnd < 0) break;
    start = lineEnd + 1;
  }
  return null;
}

export function findAssignments(body: string, key: string): Array<{ start: number; end: number; indent: string; raw: string }> {
  const matches: Array<{ start: number; end: number; indent: string; raw: string }> = [];
  let lex: Lex = { quote: null, depth: 0 };
  for (let start = 0; start <= body.length; ) {
    const lineEnd = body.indexOf("\n", start);
    const line = body.slice(start, lineEnd < 0 ? body.length : lineEnd);
    const found = !inValue(lex) ? assignmentStart.exec(line) : null;
    if (found && keyName(found[2]) === key) {
      const valueStart = start + found[0].length;
      const raw = readTomlValue(body, valueStart);
      matches.push({ start, end: valueStart + raw.length, indent: found[1], raw });
    }
    lex = lexAfter(line, lex);
    if (lineEnd < 0) break;
    start = lineEnd + 1;
  }
  return matches;
}

// Every table header and key assignment outside multiline values, for a reader that must refuse whatever it does not
// recognise. keys is null for a line that is neither, and valueStart indexes the text.
export function* tomlStatements(text: string, strict = false): IterableIterator<{ header: string } | { keys: string[] | null; valueStart: number }> {
  let lex: Lex = { quote: null, depth: 0 };
  let start = 0;
  const strictStack = strict ? [] : undefined;
  for (const line of text.split("\n")) {
    if (!inValue(lex)) {
      const header = normalizedHeader(line);
      if (header !== null) yield { header };
      else if (!/^\uFEFF?[ \t]*(?:#[^\r]*)?\r?$/.test(line)) {
        const found = keyLine.exec(line);
        const keys = found ? Array.from(found[1].matchAll(headerKey), ([key]) => keyName(key)) : null;
        const decoded = keys?.every((key) => key !== null) ? keys : null;
        if (strict) {
          if (!decoded || !found) throw new Error("malformed TOML statement or key");
          checkTomlValueStart(line.slice(found[0].length));
        }
        yield { keys: decoded, valueStart: start + (found?.[0].length ?? 0) };
        lex = lexAfter(line, lex, strictStack);
      }
    }
    else lex = lexAfter(line, lex, strictStack);
    start += line.length + 1;
  }
  if (strict && inValue(lex)) throw new Error("unclosed TOML value");
}

// All a statement says after its key: up to the end of the line that closes its last string, array or table.
function statementValue(text: string, start: number): string {
  let lex: Lex = { quote: null, depth: 0 };
  let end = start;
  do {
    const lineEnd = text.indexOf("\n", end) + 1 || text.length;
    lex = lexAfter(text.slice(end, lineEnd), lex);
    end = lineEnd;
  } while (inValue(lex) && end < text.length);
  return text.slice(start, end);
}

// Each table a header opens and each key an assignment sets, as the whole path it names however that is spelled. under is
// how many of the path's keys its table header gave; header is null on an assignment.
export function* tomlPaths(text: string): IterableIterator<{ path: string[]; under: number; header: "table" | "array" | null }> {
  let table: string[] = [];
  for (const statement of tomlStatements(text)) {
    if ("header" in statement) {
      table = Array.from(statement.header.replace(/^\[+|\]+$/g, "").matchAll(headerKey), ([key]) => keyName(key) ?? key);
      yield { path: table, under: table.length, header: statement.header.startsWith("[[") ? "array" : "table" };
    } else if (statement.keys) yield { path: [...table, ...statement.keys], under: table.length, header: null };
  }
}

// The id of every plugin a Codex settings file says anything about.
export function codexPluginIds(text: string): string[] {
  const inline = readTomlTopLevel(text).plugins;
  return [...new Set([
    ...(inline && typeof inline === "object" ? Object.keys(inline) : []),
    ...[...tomlPaths(text)].flatMap(({ path }) => (path[0] === "plugins" && path.length > 1 ? [path[1]] : [])),
  ])];
}

const keyLine = new RegExp(String.raw`^\uFEFF?[ \t]*(${headerKey.source}(?:[ \t]*\.[ \t]*${headerKey.source})*)[ \t]*=[ \t]*`);

// The array boundary and item reader must agree on which brackets and quotes are data.
const arrayToken = /"""|'''|"(?:\\.|[^"\\\r\n])*"|'[^'\r\n]*'|#[^\r\n]*|\[|\]/g;

export function readTomlValue(text: string, start: number): string {
  const rest = text.slice(start);
  if (rest.startsWith("[")) {
    let depth = 0;
    for (const { 0: token, index } of rest.matchAll(arrayToken)) {
      if (token === '"""' || token === "'''") throw new Error("multiline TOML strings in arrays are not supported");
      if (token === "[") depth += 1;
      if (token === "]" && --depth === 0) return rest.slice(0, index + 1);
    }
    throw new Error("unclosed TOML array");
  }
  return rest.split("\n")[0].trimEnd();
}

function parseStringArray(raw: string): { value: string; spelling: string }[] {
  return Array.from(raw.matchAll(arrayToken), ([token]) => token)
    .filter((token) => token.startsWith('"') || token.startsWith("'"))
    .map((spelling) => ({ value: unquote(spelling), spelling }));
}

export class CodexSkillConfigError extends Error {}

const assignmentLine = new RegExp(String.raw`^\uFEFF?(${headerPath})=[ \t]*`);

function* statementLines(text: string) {
  let lex: Lex = { quote: null, depth: 0 };
  let start = 0;
  for (const line of text.split("\n")) {
    const end = Math.min(start + line.length + 1, text.length);
    if (!inValue(lex)) yield { line, start, end };
    lex = lexAfter(line, lex);
    start = end;
  }
}

type SkillConfigBlock = { readonly start: number; readonly headerEnd: number; readonly end: number; readonly path: string; readonly enabled?: { readonly value: string; readonly start: number } };
// trouble is what stopped the reading; the blocks before it still count, since one of them may be refused first.
type SkillConfig = { readonly blocks: readonly SkillConfigBlock[]; readonly trouble: CodexSkillConfigError | null };

// Every installed skill asks the same settings text, so its last reading is kept. The key is the whole text, so a
// changed file is always read again, before a write as well.
let lastSkillConfig: { text: string; config: SkillConfig } | null = null;

function skillConfig(text: string): SkillConfig {
  if (lastSkillConfig?.text !== text) lastSkillConfig = { text, config: readSkillConfig(text) };
  return lastSkillConfig!.config;
}

function findSkillConfig(text: string, skillPath: string): SkillConfigBlock | null {
  const { blocks, trouble } = skillConfig(text);
  let match: SkillConfigBlock | null = null;
  for (const block of blocks) {
    if (!pathsEqual(block.path, skillPath)) continue;
    if (match) throw new CodexSkillConfigError("more than one Codex setting names this skill file");
    match = block;
  }
  if (trouble) throw new CodexSkillConfigError(trouble.message);
  return match;
}

function readSkillConfig(text: string): SkillConfig {
  const unverified = () => new CodexSkillConfigError("the Codex skills configuration could not be checked for this file");
  const keys = (dotted: string) => Array.from(dotted.matchAll(headerKey), ([key]) => {
    try { return unquote(key); } catch { throw unverified(); }
  });
  const blocks: SkillConfigBlock[] = [];
  let block: { start: number; headerEnd: number; path?: string; enabled?: { value: string; start: number } } | undefined;
  let table: string[] = [];
  const finish = (end: number) => {
    if (!block) return;
    if (block.path === undefined) throw unverified();
    blocks.push({ ...block, path: block.path, end });
  };
  try {
    for (const { line, start, end } of statementLines(text)) {
      const header = headerLine.exec(line);
      if (header) {
        finish(start);
        block = undefined;
        table = keys(header[1] ?? header[2]);
        if (table[0] === "skills" && table[1] === "config") {
          if (!header[1] || table.length !== 2) throw unverified();
          block = { start, headerEnd: end };
        } else if (table[0] === "skills" && table.length === 1 && header[1]) throw unverified();
        continue;
      }
      const assignment = assignmentLine.exec(line);
      if (!assignment) continue;
      const key = keys(assignment[1]);
      if (!block) {
        const full = [...table, ...key];
        // Appending an array table would conflict with an inline or dotted definition of the same setting.
        if (full[0] === "skills" && (full.length === 1 || full[1] === "config")) throw unverified();
        continue;
      }
      const raw = line.slice(assignment[0].length).trimEnd();
      if (key[0] === "path") {
        const literal = raw.match(/^("(?:\\.|[^"\\])*"|'[^']*')[ \t]*(?:#.*)?$/)?.[1];
        if (!literal || key.length !== 1 || block.path !== undefined) throw unverified();
        try { block.path = unquote(literal); } catch { throw unverified(); }
      } else if (key[0] === "enabled") {
        const value = /^(true|false)[ \t]*(?:#.*)?$/.exec(raw)?.[1];
        if (!value || key.length !== 1 || block.enabled) throw unverified();
        block.enabled = { value, start: start + assignment[0].length };
      }
    }
    finish(text.length);
  } catch (error) {
    if (!(error instanceof CodexSkillConfigError)) throw error;
    return { blocks, trouble: error };
  }
  return { blocks, trouble: null };
}

function unquote(literal: string): string {
  if (literal.startsWith("'") && literal.endsWith("'")) return literal.slice(1, -1);
  if (literal.startsWith('"') && literal.endsWith('"')) return decodeBasicString(literal.slice(1, -1));
  return literal;
}

const basicEscapes: Record<string, string> = { b: "\b", t: "\t", n: "\n", f: "\f", r: "\r", '"': '"', "\\": "\\" };

// TOML's basic-string escapes, which JSON parsing gets wrong: \U takes eight hex digits and \u exactly four.
function decodeBasicString(body: string): string {
  return body.replace(/\\(?:(u[0-9A-Fa-f]{4}|U[0-9A-Fa-f]{8})|(.))/gs, (_all, hex: string | undefined, plain: string | undefined) => {
    if (hex !== undefined) {
      const code = Number.parseInt(hex.slice(1), 16);
      if (code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) throw new Error(`invalid TOML escape \\${hex}`);
      return String.fromCodePoint(code);
    }
    const decoded = basicEscapes[plain!];
    if (decoded === undefined) throw new Error(`invalid TOML escape \\${plain}`);
    return decoded;
  });
}

export function quoteToml(value: string, preferLiteral = true): string {
  if (!value.isWellFormed()) throw new Error("Cannot write invalid Unicode to TOML");
  // Single-line literals cannot escape apostrophes or control characters. TOML allows a raw tab but, unlike JSON, not DEL.
  if (preferLiteral && !/['\u0000-\u0008\u000a-\u001f\u007f]/.test(value)) return `'${value}'`;
  return JSON.stringify(value).replaceAll("\u007f", "\\u007f");
}

function pathsEqual(left: string, right: string): boolean {
  if (left === right) return true;
  if (!path.isAbsolute(left) || !path.isAbsolute(right) || path.normalize(left).toLowerCase() !== path.normalize(right).toLowerCase()) return false;
  // Path spelling is only a lookup hint: even a Windows or macOS folder may distinguish case.
  const options = { bigint: true, throwIfNoEntry: false } as const;
  const first = fs.statSync(left, options);
  const second = fs.statSync(right, options);
  return !!first?.isFile() && !!second?.isFile() && first.ino !== 0n && first.dev === second.dev && first.ino === second.ino;
}

// Puts one key's value back exactly as it was written, every other byte of the file untouched; text unchanged when
// the key is not there.
export function replaceAssignmentValue(text: string, section: string, key: string, raw: string): string {
  const block = findTable(text, `[${section}]`);
  if (!block) return text;
  const assignment = findAssignment(text.slice(block.headerEnd, block.end), key);
  if (!assignment) return text;
  const valueAt = block.headerEnd + assignment.end - assignment.raw.length;
  return text.slice(0, valueAt) + raw + text.slice(valueAt + assignment.raw.length);
}

// Formats a TOML key segment safely (bare when valid, JSON-quoted otherwise).
export function formatTomlKey(key: string): string {
  return /^[A-Za-z0-9_-]+$/.test(key) ? key : JSON.stringify(key);
}

// True when tablePath (e.g. ["subagents", "toggle"]) is defined as an inline table, dotted key,
// array-of-tables, or duplicate table header so editing [a.b] could produce invalid or conflicting TOML.
export function hasDottedTableConflict(text: string, tablePath: readonly string[]): boolean {
  if (tablePath.length === 0) return false;
  let current: string[] = [];
  let seenExact = 0;
  for (const statement of tomlStatements(text)) {
    if ("header" in statement) {
      const isArray = statement.header.startsWith("[[");
      const inner = statement.header.replace(/^\[+|\]+$/g, "");
      current = Array.from(inner.matchAll(headerKey), ([token]) => keyName(token) ?? token);
      if (isArray && current.length <= tablePath.length && current.every((part, i) => part === tablePath[i])) {
        return true;
      }
      if (!isArray && current.length === tablePath.length && current.every((part, i) => part === tablePath[i])) {
        seenExact += 1;
        if (seenExact > 1) return true;
      }
      continue;
    }
    if (!statement.keys || statement.keys.length === 0) continue;
    const full = [...current, ...statement.keys];
    // Inline table or direct assignment to an ancestor or exact path (e.g. subagents = { ... } or toggle = { ... }).
    if (full.length <= tablePath.length && full.every((part, i) => part === tablePath[i])) {
      return true;
    }
    // Dotted key reaching into the target table from outside it (e.g. subagents.toggle.foo = false).
    if (statement.keys.length > 1 && full.length > tablePath.length && tablePath.every((part, i) => full[i] === part)) {
      return true;
    }
  }
  return false;
}

const tomlBareValue = /^(?:true|false|[+-]?(?:\d[\d_]*(?:\.\d[\d_]*)?(?:[eE][+-]?\d[\d_]*)?|inf|nan)|0x[0-9A-Fa-f_]+|0o[0-7_]+|0b[01_]+|\d{4}-\d{2}-\d{2}(?:[Tt ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:[Zz]|[+-]\d{2}:\d{2})?)?|\d{2}:\d{2}:\d{2}(?:\.\d+)?)$/;

function checkTomlValueStart(line: string): void {
  const value = stripTomlComment(line).trim();
  if (!/^["'[{]/.test(value) && !tomlBareValue.test(value)) throw new Error("malformed TOML value");
}

export function readCodexOmitSkillDescriptions(text: string): boolean | undefined {
  const features = readTomlTableBooleans(text, ["features"], true);
  return Object.hasOwn(features, "omit_skill_descriptions") ? features.omit_skill_descriptions : undefined;
}

// Reads boolean assignments inside a table header such as "[subagents.toggle]" (also honoring dotted or inline definitions).
export function readTomlTableBooleans(text: string, tablePath: readonly string[], strict = false, allowDottedInline = false): Record<string, boolean> {
  const out: Record<string, boolean> = {};
  if (!text.trim() || tablePath.length === 0) return out;
  let current: string[] = [];
  let inArrayTable = false;
  for (const statement of tomlStatements(text, strict)) {
    if ("header" in statement) {
      inArrayTable = statement.header.startsWith("[[");
      if (inArrayTable) {
        current = [];
        continue;
      }
      const inner = statement.header.slice(1, -1);
      current = Array.from(inner.matchAll(headerKey), ([token]) => keyName(token) ?? token);
      continue;
    }
    if (inArrayTable || !statement.keys || statement.keys.length === 0) continue;
    const full = [...current, ...statement.keys];
    if (full.length === tablePath.length + 1 && tablePath.every((part, i) => full[i] === part)) {
      const lineEnd = text.indexOf("\n", statement.valueStart);
      const rawLine = text.slice(statement.valueStart, lineEnd < 0 ? text.length : lineEnd);
      const val = stripTomlComment(rawLine).trim();
      if (val === "true" || val === "false") setOwnProperty(out, full[tablePath.length], val === "true");
    } else if (full.length === tablePath.length && tablePath.every((part, i) => full[i] === part)) {
      const inline = sliceTomlBalanced(text, statement.valueStart, "{", "}");
      if (strict && text[statement.valueStart] === "{") {
        if (!inline) throw new Error("unclosed TOML inline table");
        const end = statement.valueStart + inline.length;
        const lineEnd = text.indexOf("\n", end);
        if (stripTomlComment(text.slice(end, lineEnd < 0 ? text.length : lineEnd)).trim()) {
          throw new Error("unexpected text after TOML inline table");
        }
        for (const part of splitTomlTopLevel(inline.slice(1, -1))) {
          const entry = inlineEntryLine.exec(part);
          if (!entry) throw new Error("malformed TOML inline table entry");
          checkTomlValueStart(entry[2]);
        }
      }
      if (inline) {
        for (const [k, v] of parseTomlInlineTable(inline)) {
          if (typeof v === "boolean") setOwnProperty(out, k, v);
        }
      }
    } else if (full.length < tablePath.length && full.every((part, i) => tablePath[i] === part)) {
      const inline = sliceTomlBalanced(text, statement.valueStart, "{", "}");
      if (inline) {
        let cursor: unknown = parseTomlScalar(inline, allowDottedInline);
        for (const seg of tablePath.slice(full.length)) {
          if (cursor && typeof cursor === "object" && !Array.isArray(cursor)) {
            cursor = Object.hasOwn(cursor, seg) ? (cursor as Record<string, unknown>)[seg] : undefined;
          } else {
            cursor = undefined;
            break;
          }
        }
        if (cursor && typeof cursor === "object" && !Array.isArray(cursor)) {
          for (const [k, v] of Object.entries(cursor as Record<string, unknown>)) {
            if (typeof v === "boolean") setOwnProperty(out, k, v);
          }
        }
      }
    }
  }
  return out;
}

// Reads top-level scalar fields (strings, numbers, booleans, string arrays) from a flat TOML file such as a Grok persona.
export function readTomlTopLevel(text: string): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  let inTable = false;
  for (const statement of tomlStatements(text)) {
    if ("header" in statement) {
      inTable = true;
      continue;
    }
    if (inTable || !statement.keys || statement.keys.length !== 1) continue;
    const key = statement.keys[0];
    const parsed = parseTomlValueAt(text, statement.valueStart);
    if (parsed !== undefined) out[key] = parsed;
  }
  return out;
}

export type TomlHookSplice =
  | { kind: "block"; start: number; end: number }
  | {
      kind: "nested-table";
      start: number;
      end: number;
      parentStart: number;
      parentEnd: number;
      groupHeader: string;
      onlyHookInGroup: boolean;
    }
  | {
      kind: "inline-array";
      arrayStart: number;
      arrayEnd: number;
      itemIndex: number;
      itemStart: number;
      itemEnd: number;
      groupStart: number;
      groupEnd: number;
      groupHeader: string;
      onlyItemInArray: boolean;
    }
  | {
      kind: "table-array";
      eventAssignStart: number;
      eventAssignEnd: number;
      eventArrayStart: number;
      eventArrayEnd: number;
      groupIndexInEvent: number;
      groupStart: number;
      groupEnd: number;
      groupCount: number;
      hooksArrayStart: number;
      hooksArrayEnd: number;
      itemIndex: number;
      itemStart: number;
      itemEnd: number;
      itemCount: number;
      tableBlockStart: number;
      onlyKeyInTable: boolean;
    };

type HookDeclarationSpan = {
  start: number;
  end: number;
  inline?: { start: number; end: number; item: string };
};

export interface ParsedTomlHook {
  style: "grok-event-table" | "grok-table-array" | "kimi-array-table";
  event: string;
  matcher: string;
  type: string;
  command?: string;
  [unknownHome]?: true;
  args?: string[];
  url?: string;
  timeout?: number;
  failClosed?: boolean;
  onFailure?: HookFailureAction;
  async?: boolean;
  asyncRewake?: boolean;
  enforced?: boolean;
  env?: Record<string, string>;
  headers?: Record<string, string>;
  name?: string;
  // For a hook in a group, every key of the group and every key of the hook, known to Packdeck or not, each with its
  // value or undefined where Packdeck cannot read one. A dotted key and a table under either are named by their path.
  grouped?: { group: ReadonlyMap<string, unknown>; hook: ReadonlyMap<string, unknown> };
  groupIndex: number;
  hookIndex: number;
  // An event-table declaration can span unrelated settings. Its readable pieces are not a safe splice range.
  declarationSpans: HookDeclarationSpan[];
  // Shared reference to the enclosing group's spans so many children and subtables stay linear in memory and time.
  groupSpans?: HookDeclarationSpan[];
  // True when a parted [[hooks.<Event>.hooks]] block omitted matcher and inherited a non-empty group matcher that older versions read as "".
  legacyLostMatcher?: boolean;
  rawHookIndex?: number;
  groupOrderIndex?: number;
  // Exact character span of the removable block in source text (the [[hooks]] or [[hooks.<Event>]] / [[hooks.<Event>.hooks]] block).
  blockStart: number;
  blockEnd: number;
  canSpliceBlock: boolean;
  splice?: TomlHookSplice;
}

export interface TomlHookGroup {
  kind: "inline-array" | "nested-table" | "table-array" | "direct";
  event: string;
  groupIndex: number;
  matcher: string;
  header: string;
  blockStart: number;
  contentEnd: number;
  hooksArraySpan?: { start: number; end: number };
  children?: Array<{ start: number; end: number }>;
  parted?: boolean;
}

export interface TomlHookLayout {
  hooks: ParsedTomlHook[];
  groups: TomlHookGroup[];
  eventArrays: Array<{ event: string; arrStart: number; arrEnd: number }>;
}

export interface ParsedTomlMcpServer {
  name: string;
  tableHeader: string;
  command?: string;
  args?: string[];
  url?: string;
  enabled?: boolean;
  hasEnabledKey: boolean;
  envKeys: string[];
  headerKeys: string[];
  rawValues: Record<string, unknown>;
  blockStart: number;
  blockEnd: number;
  canEditEnabled: boolean;
  readOnlyReason?: string;
}

function setOwnProperty(target: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });
}

// Guard intermediate lookups with Object.hasOwn and write with defineProperty so __proto__ stays an own key.
function setOwnPath(target: Record<string, unknown>, keys: readonly string[], value: unknown): void {
  let cursor = target;
  for (let i = 0; i < keys.length - 1; i++) {
    const seg = keys[i];
    const next = Object.hasOwn(cursor, seg) ? cursor[seg] : undefined;
    if (!next || typeof next !== "object" || Array.isArray(next)) {
      const child: Record<string, unknown> = {};
      setOwnProperty(cursor, seg, child);
      cursor = child;
    } else {
      cursor = next as Record<string, unknown>;
    }
  }
  setOwnProperty(cursor, keys[keys.length - 1], value);
}

export function parseTomlTableEntries(body: string): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const statement of tomlStatements(body)) {
    if ("header" in statement || !statement.keys || statement.keys.length === 0) continue;
    const val = parseTomlValueAt(body, statement.valueStart, true);
    if (val === undefined) continue;
    setOwnPath(out, statement.keys, val);
  }
  return out;
}

// Parses Codex/Grok TOML MCP server tables (`[mcp_servers.<name>]`, plus optional `.env` and `.http_headers` sub-tables).
export function parseTomlMcpServers(text: string): ParsedTomlMcpServer[] {
  if (!text.trim()) return [];
  const servers = new Map<string, ParsedTomlMcpServer>();
  const dottedConflicts = new Set<string>();
  const duplicateMain = new Set<string>();

  const ensure = (name: string, header: string, start: number, end: number): ParsedTomlMcpServer => {
    let existing = servers.get(name);
    if (!existing) {
      existing = {
        name,
        tableHeader: header,
        hasEnabledKey: false,
        envKeys: [],
        headerKeys: [],
        rawValues: {},
        blockStart: start,
        blockEnd: end,
        canEditEnabled: true,
      };
      servers.set(name, existing);
    }
    return existing;
  };

  const addKeys = (target: string[], obj: Record<string, unknown>) => {
    const seen = new Set(target);
    for (const k of Object.keys(obj)) {
      if (!seen.has(k)) {
        seen.add(k);
        target.push(k);
      }
    }
  };

  const recordServerFields = (rec: ParsedTomlMcpServer, obj: Record<string, unknown>) => {
    if (typeof obj.command === "string") rec.command = obj.command;
    if (Array.isArray(obj.args) && obj.args.every((v) => typeof v === "string")) rec.args = obj.args as string[];
    if (typeof obj.url === "string") rec.url = obj.url;
    if (typeof obj.enabled === "boolean") {
      rec.enabled = obj.enabled;
      rec.hasEnabledKey = true;
    }
    if (obj.env && typeof obj.env === "object" && !Array.isArray(obj.env)) {
      addKeys(rec.envKeys, obj.env as Record<string, unknown>);
    }
    if (obj.http_headers && typeof obj.http_headers === "object" && !Array.isArray(obj.http_headers)) {
      addKeys(rec.headerKeys, obj.http_headers as Record<string, unknown>);
    }
    if (obj.headers && typeof obj.headers === "object" && !Array.isArray(obj.headers)) {
      addKeys(rec.headerKeys, obj.headers as Record<string, unknown>);
    }
  };

  for (const block of tableBlocks(text)) {
    if (block.header.startsWith("[[")) continue;
    const inner = block.header.slice(1, -1);
    const parts = Array.from(inner.matchAll(headerKey), ([token]) => keyName(token)).filter((v): v is string => v !== null);
    if (parts.length < 2 || parts[0] !== "mcp_servers") continue;
    const name = parts[1];
    const sub = parts[2];
    const body = text.slice(block.headerEnd, block.end);
    const entries = parseTomlTableEntries(body);

    if (parts.length === 2) {
      if (servers.has(name) && servers.get(name)!.tableHeader === block.header) {
        duplicateMain.add(name);
      }
      const rec = ensure(name, block.header, block.start, block.end);
      rec.tableHeader = block.header;
      rec.blockStart = block.start;
      rec.blockEnd = block.end;
      // Spread preserves own __proto__ keys instead of invoking Object.prototype's setter via Object.assign.
      rec.rawValues = { ...rec.rawValues, ...entries };
      recordServerFields(rec, entries);
    } else if (parts.length === 3 && sub === "env") {
      const rec = ensure(name, `[mcp_servers.${formatTomlKey(name)}]`, block.start, block.end);
      addKeys(rec.envKeys, entries);
      rec.rawValues.env = { ...(typeof rec.rawValues.env === "object" && rec.rawValues.env && !Array.isArray(rec.rawValues.env) ? (rec.rawValues.env as Record<string, unknown>) : {}), ...entries };
    } else if (parts.length === 3 && (sub === "http_headers" || sub === "headers")) {
      const rec = ensure(name, `[mcp_servers.${formatTomlKey(name)}]`, block.start, block.end);
      addKeys(rec.headerKeys, entries);
      rec.rawValues.http_headers = { ...(typeof rec.rawValues.http_headers === "object" && rec.rawValues.http_headers && !Array.isArray(rec.rawValues.http_headers) ? (rec.rawValues.http_headers as Record<string, unknown>) : {}), ...entries };
    }
  }

  // Also detect dotted / inline definitions such as `mcp_servers.foo = { command = ... }` (marked read-only).
  const dottedServers = new Set<ParsedTomlMcpServer>();
  let current: string[] = [];
  for (const statement of tomlStatements(text)) {
    if ("header" in statement) {
      const inner = statement.header.replace(/^\[+|\]+$/g, "");
      current = Array.from(inner.matchAll(headerKey), ([token]) => keyName(token) ?? token);
      continue;
    }
    if (!statement.keys || statement.keys.length === 0) continue;
    const full = [...current, ...statement.keys];
    if (full[0] === "mcp_servers" && full.length >= 2) {
      const name = full[1];
      if (current.length < 2) {
        dottedConflicts.add(name);
        const val = parseTomlValueAt(text, statement.valueStart, true);
        const rec = ensure(name, `[mcp_servers.${formatTomlKey(name)}]`, statement.valueStart, statement.valueStart);
        if (val && typeof val === "object" && !Array.isArray(val) && full.length === 2) {
          const obj = val as Record<string, unknown>;
          rec.rawValues = { ...rec.rawValues, ...obj };
          recordServerFields(rec, obj);
        } else if (full.length > 2 && val !== undefined) {
          setOwnPath(rec.rawValues, full.slice(2), val);
          dottedServers.add(rec);
        }
      }
    }
  }
  for (const rec of dottedServers) {
    recordServerFields(rec, rec.rawValues);
  }

  for (const [name, rec] of servers) {
    if (duplicateMain.has(name)) {
      rec.canEditEnabled = false;
      rec.readOnlyReason = `duplicate [mcp_servers.${name}] table headers`;
    } else if (dottedConflicts.has(name) || hasDottedTableConflict(text, ["mcp_servers", name])) {
      rec.canEditEnabled = false;
      rec.readOnlyReason = "defined as a dotted key or inline table";
    }
  }

  return [...servers.values()];
}

// Every MCP server under mcp_servers with all it holds: its keys, every sub-table at any depth, arrays of tables and
// dotted keys, for a reader that must judge every value and edits nothing. null when a line is neither a header, a
// comment nor a key, or when a value under mcp_servers does not parse, so the caller names the file as unread
// instead of judging part of it.
export function readTomlMcpServerTrees(text: string): Array<{ name: string; values: Record<string, unknown> }> | null {
  // Keys come from the file, so a key such as __proto__ must stay an own key: tables have no prototype, and every read
  // and write below touches own keys only, including in inline tables, which are plain objects.
  const table = (): Record<string, unknown> => Object.create(null) as Record<string, unknown>;
  const own = (from: Record<string, unknown>, key: string): unknown => (Object.hasOwn(from, key) ? from[key] : undefined);
  const put = (into: Record<string, unknown>, key: string, value: unknown): void => {
    Object.defineProperty(into, key, { value, writable: true, enumerable: true, configurable: true });
  };
  const root = table();
  const isTable = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === "object" && !Array.isArray(value);
  // A sub-table under an array of tables belongs to that array's last item, as TOML reads it.
  const descend = (from: Record<string, unknown>, keys: string[], newItem = false): Record<string, unknown> => {
    let cursor = from;
    keys.forEach((key, index) => {
      if (newItem && index === keys.length - 1) {
        const existing = own(cursor, key);
        const list = Array.isArray(existing) ? existing : [];
        const item = table();
        list.push(item);
        put(cursor, key, list);
        cursor = item;
        return;
      }
      let next = own(cursor, key);
      if (Array.isArray(next) && isTable(next[next.length - 1])) next = next[next.length - 1];
      if (!isTable(next)) {
        next = table();
        put(cursor, key, next);
      }
      cursor = next as Record<string, unknown>;
    });
    return cursor;
  };
  let header: string[] = [];
  let target: Record<string, unknown> | null = null;
  for (const statement of tomlStatements(text)) {
    if ("header" in statement) {
      const array = statement.header.startsWith("[[");
      const inner = statement.header.slice(array ? 2 : 1, array ? -2 : -1);
      header = Array.from(inner.matchAll(headerKey), ([token]) => keyName(token) ?? token);
      target = header[0] === "mcp_servers" ? descend(root, header.slice(1), array) : null;
      continue;
    }
    if (!statement.keys) return null;
    const into = target ?? (header.length === 0 && statement.keys[0] === "mcp_servers" ? root : null);
    if (!into) continue;
    const keys = target ? statement.keys : statement.keys.slice(1);
    const value = parseTomlScalar(statementValue(text, statement.valueStart), true, true);
    if (value === undefined) return null;
    if (keys.length === 0) {
      if (isTable(value)) for (const [name, inner] of Object.entries(value)) put(root, name, inner);
      continue;
    }
    put(descend(into, keys.slice(0, -1)), keys[keys.length - 1], value);
  }
  return Object.entries(root).filter((entry): entry is [string, Record<string, unknown>] => isTable(entry[1])).map(([name, values]) => ({ name, values }));
}

export function tomlMcpNameTaken(text: string, serverName: string): boolean {
  const target = ["mcp_servers", serverName];
  return hasDottedTableConflict(text, target) || [...tomlTableHeaders(text)].some((header) => {
    const keys = Array.from(header.slice(1, -1).matchAll(headerKey), ([key]) => keyName(key));
    return target.every((key, index) => keys[index] === key);
  });
}

export interface TomlMcpServerDefinition {
  mainBlock: TableBlock;
  fullCanonical: string;
  nonFlagCanonical: string;
  ambiguous: boolean;
  ambiguousReason?: string;
  hasEnabled: boolean;
  enabledRaw: string | null;
}

// Single lexical locator and complete canonical representation for `[mcp_servers.<name>]` and all its subtables,
// matching indented, spaced, and quoted headers through tableBlocks + headerKey/keyName.
export function tomlMcpServerDefinition(text: string, serverName: string): TomlMcpServerDefinition | null {
  if (!text.trim()) return null;
  const mainBlocks: TableBlock[] = [];
  const subBlocks: Array<{ pathKey: string; isArray: boolean; body: string }> = [];
  const seenSubKeys = new Set<string>();
  const arrayPrefixes: string[] = [];
  let hasArraySubtable = false;
  let ambiguousReason: string | undefined;

  try {
    for (const block of tableBlocks(text)) {
      const isArray = block.header.startsWith("[[");
      const inner = isArray ? block.header.slice(2, -2) : block.header.slice(1, -1);
      const parts = Array.from(inner.matchAll(headerKey), ([token]) => keyName(token)).filter((v): v is string => v !== null);
      if (parts.length < 2 || parts[0] !== "mcp_servers" || parts[1] !== serverName) continue;
      const body = text.slice(block.headerEnd, block.end);
      if (parts.length === 2) {
        if (isArray) {
          ambiguousReason ??= `array-of-tables [[mcp_servers.${serverName}]] is not supported`;
        } else {
          mainBlocks.push(block);
        }
      } else {
        if (parts[2] === "enabled") {
          ambiguousReason ??= `"enabled" is defined as a subtable under [mcp_servers.${serverName}]; left read-only`;
        }
        const normalizedPath = parts.map(formatTomlKey).join(".");
        const pathKey = `${isArray ? "array:" : "table:"}${normalizedPath}`;
        if (isArray) {
          hasArraySubtable = true;
          arrayPrefixes.push(`${normalizedPath}.`);
        } else {
          const underArray = arrayPrefixes.some((pref) => normalizedPath.startsWith(pref));
          if (!underArray && seenSubKeys.has(pathKey)) {
            ambiguousReason ??= `duplicate subtable ${parts.join(".")} under mcp_servers.${serverName}`;
          }
          seenSubKeys.add(pathKey);
        }
        subBlocks.push({ pathKey, isArray, body: body.replace(/\r\n/g, "\n").trim() });
      }
    }

    let hasDotted = false;
    let current: string[] = [];
    for (const statement of tomlStatements(text)) {
      if ("header" in statement) {
        const inner = statement.header.replace(/^\[+|\]+$/g, "");
        current = Array.from(inner.matchAll(headerKey), ([token]) => keyName(token) ?? token);
        continue;
      }
      if (!statement.keys || statement.keys.length === 0) continue;
      const full = [...current, ...statement.keys];
      if (full[0] === "mcp_servers" && full[1] === serverName && current.length < 2) {
        hasDotted = true;
        break;
      }
      if (full[0] === "mcp_servers" && full[1] === serverName && full[2] === "enabled" && full.length > 3) {
        ambiguousReason ??= `"enabled" is defined as a dotted table under [mcp_servers.${serverName}]; left read-only`;
      }
    }
    if (hasDotted || hasDottedTableConflict(text, ["mcp_servers", serverName])) {
      ambiguousReason ??= "defined as a dotted key or inline table";
    }
  } catch (err) {
    return {
      mainBlock: { header: `[mcp_servers.${formatTomlKey(serverName)}]`, start: 0, headerEnd: 0, end: 0 },
      fullCanonical: "",
      nonFlagCanonical: "",
      ambiguous: true,
      ambiguousReason: `TOML could not be parsed safely: ${err instanceof Error ? err.message : String(err)}`,
      hasEnabled: false,
      enabledRaw: null,
    };
  }

  if (mainBlocks.length === 0) return null;
  if (mainBlocks.length > 1) {
    ambiguousReason ??= `duplicate [mcp_servers.${serverName}] table headers`;
  }

  const mainBlock = mainBlocks[0];
  const mainBody = text.slice(mainBlock.headerEnd, mainBlock.end);
  let enabledMatches: Array<{ start: number; end: number; indent: string; raw: string }> = [];
  try {
    enabledMatches = findAssignments(mainBody, "enabled");
  } catch (err) {
    return {
      mainBlock,
      fullCanonical: "",
      nonFlagCanonical: "",
      ambiguous: true,
      ambiguousReason: `TOML "enabled" value could not be read safely: ${err instanceof Error ? err.message : String(err)}`,
      hasEnabled: false,
      enabledRaw: null,
    };
  }
  if (enabledMatches.length > 1) {
    ambiguousReason ??= `duplicate "enabled" key in [mcp_servers.${serverName}]`;
  }
  const hasEnabled = enabledMatches.length === 1;
  const enabledRaw = hasEnabled
    ? enabledMatches[0].raw.replace(/[ \t]*#[^\r\n]*$/, "").trim()
    : null;

  const strippedMain = hasEnabled
    ? (mainBody.slice(0, enabledMatches[0].start) + mainBody.slice(enabledMatches[0].end)).replace(/\r\n/g, "\n").trim()
    : mainBody.replace(/\r\n/g, "\n").trim();

  // Preserve exact lexical order whenever array-of-tables blocks are present so reordering entries changes the identity.
  const orderedSubs = hasArraySubtable
    ? subBlocks.map(({ pathKey, body }) => ({ pathKey, body }))
    : [...subBlocks].sort((a, b) => a.pathKey.localeCompare(b.pathKey) || a.body.localeCompare(b.body)).map(({ pathKey, body }) => ({ pathKey, body }));
  const fullCanonical = JSON.stringify({
    main: mainBody.replace(/\r\n/g, "\n").trim(),
    subs: orderedSubs,
  });
  const nonFlagCanonical = JSON.stringify({
    main: strippedMain,
    subs: orderedSubs,
  });

  return {
    mainBlock,
    fullCanonical,
    nonFlagCanonical,
    ambiguous: Boolean(ambiguousReason),
    ...(ambiguousReason ? { ambiguousReason } : {}),
    hasEnabled,
    enabledRaw,
  };
}

// Parses TOML hooks and their group structure in one pass for Grok Build styles
// ([[hooks.<Event>]] with inline hooks=[{...}] or nested [[hooks.<Event>.hooks]], [hooks] table event arrays,
// and top-level dotted hooks.<Event> = [...]) and Kimi Code style ([[hooks]]).
export function parseTomlHookLayout(text: string, userHome?: string): TomlHookLayout {
  const results: ParsedTomlHook[] = [];
  const groups: TomlHookGroup[] = [];
  const eventArrays: Array<{ event: string; arrStart: number; arrEnd: number }> = [];
  if (!text.trim()) return { hooks: results, groups, eventArrays };
  const blocks = [...tableBlocks(text)];
  const eventGroupCounts = new Map<string, number>();
  const envParents = new Map<string, ParsedTomlHook>();
  // Dotted fields inform comparison only. They must not add variables or HTTP headers to Test Hook.
  const addInline = (raw: string, hook: ParsedTomlHook) => {
    if (userHome && !keepsHome(parseTomlInlineTableObject(raw) ?? {}, userHome)) hook[unknownHome] = true;
    results.push(hook);
  };
  let kimiIndex = 0;

  type EventGroupBlock = {
    event: string;
    matcher: string;
    enforced: boolean;
    groupIndex: number;
    groupOrderIndex: number;
    groupInfo: TomlHookGroup;
    hookIndex: number;
    nestedTotalCount: number;
    blockStart: number;
    rawEnd: number;
    contentEnd: number;
    groupHeader: string;
    groupResults: ParsedTomlHook[];
    groupSpans: HookDeclarationSpan[];
    inlineCount: number;
    lastChildRawEnd: number;
    parted: boolean;
  };
  let currentEventBlock: EventGroupBlock | null = null;
  // Mirrors pre-fix main, where another event's child did not clear the active header.
  let legacyEventBlock: EventGroupBlock | null = null;
  let legacyLastChildRawEnd = -1;
  let lastKimiHook: ParsedTomlHook | null = null;
  let lastHookRawEnd = -1;
  // The last group of each event and that group's last hook, which any later table under either still belongs to.
  const lastGroups = new Map<string, {
    group: Map<string, unknown>;
    hook?: { keys: Map<string, unknown>; entry?: ParsedTomlHook };
    block: EventGroupBlock;
  }>();
  const markGroupParted = (groupBlock: EventGroupBlock | undefined): void => {
    if (!groupBlock) return;
    groupBlock.parted = true;
    groupBlock.groupInfo.parted = true;
    for (const item of groupBlock.groupResults) {
      item.canSpliceBlock = false;
      item.splice = undefined;
    }
  };

  const pushTableArrayEvent = (
    event: string,
    assignStart: number,
    assignEnd: number,
    valueStart: number,
    tableBlockStart: number,
    onlyKeyInTable: boolean,
  ): void => {
    const arrStart = skipHorizontalSpace(text, valueStart);
    const eventArrayRaw = sliceTomlBalanced(text, arrStart, "[", "]");
    if (!eventArrayRaw) return;
    const eventArrayEnd = arrStart + eventArrayRaw.length;
    eventArrays.push({ event, arrStart, arrEnd: eventArrayEnd });
    const groupSpans = tomlArrayElementSpans(eventArrayRaw);
    for (let gi = 0; gi < groupSpans.length; gi += 1) {
      const gSpan = groupSpans[gi];
      const groupRaw = eventArrayRaw.slice(gSpan.start, gSpan.end);
      if (!groupRaw.startsWith("{") || !groupRaw.endsWith("}")) continue;
      const groupObj = Object.fromEntries(parseTomlInlineTable(groupRaw));
      const groupStart = arrStart + gSpan.start;
      const groupEnd = arrStart + gSpan.end;
      const groupIndex = eventGroupCounts.get(event) ?? 0;
      eventGroupCounts.set(event, groupIndex + 1);
      const matcher = typeof groupObj.matcher === "string" ? groupObj.matcher : "";
      const groupEnforced = groupObj.enforced === true;
      const hooksProp = inlineTablePropertySpan(groupRaw, "hooks");
      const hooksArrStart = hooksProp ? groupStart + hooksProp.valueStart : -1;
      const hooksArrRaw = hooksProp ? sliceTomlBalanced(text, hooksArrStart, "[", "]") : null;
      const hooksArrEnd = hooksArrRaw ? hooksArrStart + hooksArrRaw.length : -1;
      const groupOrderIndex = groups.length;
      groups.push({
        kind: "table-array",
        event,
        groupIndex,
        matcher,
        header: "",
        blockStart: groupStart,
        contentEnd: groupEnd,
        ...(hooksArrRaw ? { hooksArraySpan: { start: hooksArrStart, end: hooksArrEnd } } : {}),
      });
      if (!hooksArrRaw) continue;
      const itemSpans = tomlArrayElementSpans(hooksArrRaw);
      const groupKeys = inlineTableKeys(groupRaw);
      let hookIndex = 0;
      for (let hi = 0; hi < itemSpans.length; hi += 1) {
        const iSpan = itemSpans[hi];
        const itemRaw = hooksArrRaw.slice(iSpan.start, iSpan.end);
        if (!itemRaw.startsWith("{") || !itemRaw.endsWith("}")) continue;
        const rec = Object.fromEntries(parseTomlInlineTable(itemRaw));
        const command = typeof rec.command === "string" ? rec.command : undefined;
        const url = typeof rec.url === "string" ? rec.url : undefined;
        if (!command && !url) continue;
        const hookType = typeof rec.type === "string" ? rec.type : url ? "http" : "command";
        const args = Array.isArray(rec.args) ? rec.args.filter((v): v is string => typeof v === "string") : undefined;
        const timeout = typeof rec.timeout === "number" ? rec.timeout : undefined;
        const failClosed = typeof rec.failClosed === "boolean" ? rec.failClosed : typeof rec.fail_closed === "boolean" ? rec.fail_closed : undefined;
        const onFailure = parseHookOnFailure(rec.onFailure);
        const bg = parseHookBackground(rec, hookType);
        const enforced = rec.enforced === true || groupEnforced ? true : rec.enforced === false ? false : undefined;
        const env = isStringRecord(rec.env) ? rec.env : undefined;
        const headers = isStringRecord(rec.headers) ? rec.headers : isStringRecord(rec.http_headers) ? rec.http_headers : undefined;
        const itemStart = hooksArrStart + iSpan.start;
        const itemEnd = hooksArrStart + iSpan.end;
        addInline(itemRaw, {
          style: "grok-table-array",
          declarationSpans: [],
          event,
          matcher,
          type: hookType,
          ...(command !== undefined ? { command } : {}),
          ...(args ? { args } : {}),
          ...(url !== undefined ? { url } : {}),
          ...(timeout !== undefined ? { timeout } : {}),
          ...(failClosed !== undefined ? { failClosed } : {}),
          ...(onFailure !== undefined ? { onFailure } : {}),
          ...bg,
          ...(enforced !== undefined ? { enforced } : {}),
          ...(env ? { env } : {}),
          ...(headers ? { headers } : {}),
          grouped: { group: groupKeys, hook: inlineTableKeys(itemRaw) },
          groupIndex,
          hookIndex: hookIndex++,
          rawHookIndex: hi,
          groupOrderIndex,
          blockStart: itemStart,
          blockEnd: itemEnd,
          canSpliceBlock: true,
          splice: {
            kind: "table-array",
            eventAssignStart: assignStart,
            eventAssignEnd: assignEnd,
            eventArrayStart: arrStart,
            eventArrayEnd,
            groupIndexInEvent: gi,
            groupStart,
            groupEnd,
            groupCount: groupSpans.length,
            hooksArrayStart: hooksArrStart,
            hooksArrayEnd: hooksArrEnd,
            itemIndex: hi,
            itemStart,
            itemEnd,
            itemCount: itemSpans.length,
            tableBlockStart,
            onlyKeyInTable,
          },
        });
      }
    }
  };

  // Top-level dotted definitions before the first table header: hooks.<Event> = [...]
  const firstBlockStart = blocks.length > 0 ? blocks[0].start : text.length;
  if (firstBlockStart > 0) {
    const topBody = text.slice(0, firstBlockStart);
    for (const stmt of statementSpans(topBody)) {
      if (stmt.keys.length === 2 && stmt.keys[0] === "hooks") {
        pushTableArrayEvent(stmt.keys[1], stmt.start, stmt.end, stmt.valueStart, -1, false);
      }
    }
  }

  for (let bi = 0; bi < blocks.length; bi += 1) {
    const block = blocks[bi];
    const isArray = block.header.startsWith("[[");
    const inner = block.header.replace(/^\[+|\]+$/g, "");
    const segs = Array.from(inner.matchAll(headerKey), ([token]) => keyName(token) ?? token);
    const body = text.slice(block.headerEnd, block.end);
    const fields = readBlockFields(body);
    // A child table belongs to the most recent element of its array, even across other tables. Still let the
    // layout reader below attach adjacent fields and preserve the next handler's matcher and switch name.
    if (userHome && !isArray && segs[0] === "hooks" && segs.at(-1) === "env") {
      const parent = envParents.get(JSON.stringify(segs.slice(0, -1)));
      if (parent && !keepsHome({ env: parseTomlTableEntries(body) }, userHome)) parent[unknownHome] = true;
    }
    const table = userHome && isArray && segs[0] === "hooks" ? JSON.stringify(segs) : undefined;
    if (table) {
      envParents.delete(table);
      if (segs.length === 2) envParents.delete(JSON.stringify([...segs, "hooks"]));
    }
    const addHandler = (hook: ParsedTomlHook) => {
      if (table) {
        if (!keepsHome(parseTomlTableEntries(body), userHome)) hook[unknownHome] = true;
        envParents.set(table, hook);
      }
      results.push(hook);
    };
    const contentEnd = blockContentEnd(text, block.headerEnd, block.end);
    const span = { start: block.start, end: contentEnd };

    // [hooks] table with <Event> = [{ matcher = ..., hooks = [...] }]
    if (!isArray && segs.length === 1 && segs[0] === "hooks") {
      currentEventBlock = null;
      legacyEventBlock = null;
      legacyLastChildRawEnd = -1;
      lastHookRawEnd = -1;
      const stmts = statementSpans(body);
      for (const stmt of stmts) {
        if (stmt.keys.length === 1) {
          pushTableArrayEvent(
            stmt.keys[0],
            block.headerEnd + stmt.start,
            block.headerEnd + stmt.end,
            block.headerEnd + stmt.valueStart,
            block.start,
            stmts.length === 1,
          );
        }
      }
      continue;
    }

    // Kimi Code style: [[hooks]] with event & command/url
    if (isArray && segs.length === 1 && segs[0] === "hooks") {
      currentEventBlock = null;
      legacyEventBlock = null;
      legacyLastChildRawEnd = -1;
      const event = typeof fields.event === "string" ? fields.event : "PreToolUse";
      const matcher = typeof fields.matcher === "string" ? fields.matcher : "";
      const command = typeof fields.command === "string" ? fields.command : undefined;
      const url = typeof fields.url === "string" ? fields.url : undefined;
      if (!command && !url) {
        lastHookRawEnd = -1;
        continue;
      }
      const hookType = typeof fields.type === "string" ? fields.type : url ? "http" : "command";
      const args = Array.isArray(fields.args) ? fields.args.filter((v): v is string => typeof v === "string") : undefined;
      const timeout = typeof fields.timeout === "number" ? fields.timeout : undefined;
      const failClosed = typeof fields.failClosed === "boolean" ? fields.failClosed : typeof fields.fail_closed === "boolean" ? fields.fail_closed : undefined;
      const onFailure = parseHookOnFailure(fields.onFailure);
      const bg = parseHookBackground(fields, hookType);
      const enforced = typeof fields.enforced === "boolean" ? fields.enforced : typeof fields.policy === "boolean" ? fields.policy : undefined;
      const env = isStringRecord(fields.env) ? fields.env : undefined;
      const headers = isStringRecord(fields.headers) ? fields.headers : isStringRecord(fields.http_headers) ? fields.http_headers : undefined;
      const name = typeof fields.name === "string" ? fields.name : undefined;
      const parsedKimi: ParsedTomlHook = {
        style: "kimi-array-table",
        declarationSpans: [],
        event,
        matcher,
        type: hookType,
        ...(command !== undefined ? { command } : {}),
        ...(args ? { args } : {}),
        ...(url !== undefined ? { url } : {}),
        ...(timeout !== undefined ? { timeout } : {}),
        ...(failClosed !== undefined ? { failClosed } : {}),
        ...(onFailure !== undefined ? { onFailure } : {}),
        ...bg,
        ...(enforced !== undefined ? { enforced } : {}),
        ...(env ? { env } : {}),
        ...(headers ? { headers } : {}),
        ...(name ? { name } : {}),
        groupIndex: kimiIndex,
        hookIndex: 0,
        rawHookIndex: 0,
        blockStart: block.start,
        blockEnd: contentEnd,
        canSpliceBlock: true,
        splice: { kind: "block", start: block.start, end: contentEnd },
      };
      addHandler(parsedKimi);
      lastKimiHook = parsedKimi;
      lastHookRawEnd = block.end;
      kimiIndex += 1;
      continue;
    }

    // Grok Build style: [[hooks.<Event>]]
    if (isArray && segs.length === 2 && segs[0] === "hooks") {
      const event = segs[1];
      const groupIndex = eventGroupCounts.get(event) ?? 0;
      eventGroupCounts.set(event, groupIndex + 1);
      const matcher = typeof fields.matcher === "string" ? fields.matcher : "";
      const blockEnforced = fields.enforced === true;
      const hooksSpan = Array.isArray(fields.hooks) ? blockHooksArraySpan(text, block.headerEnd, body) : null;
      const isDirect = !Array.isArray(fields.hooks) && (typeof fields.command === "string" || typeof fields.url === "string");
      const groupHeader = Array.isArray(fields.hooks)
        ? stripHooksAssignmentFromBlock(text, block, contentEnd)
        : text.slice(block.start, contentEnd).trimEnd();
      const groupOrderIndex = groups.length;
      const groupInfo: TomlHookGroup = {
        kind: Array.isArray(fields.hooks) ? "inline-array" : isDirect ? "direct" : "nested-table",
        event,
        groupIndex,
        matcher,
        header: groupHeader,
        blockStart: block.start,
        contentEnd,
        ...(hooksSpan ? { hooksArraySpan: hooksSpan } : {}),
        ...(!Array.isArray(fields.hooks) && !isDirect ? { children: [] } : {}),
      };
      groups.push(groupInfo);
      currentEventBlock = {
        event,
        matcher,
        enforced: blockEnforced,
        groupIndex,
        groupOrderIndex,
        groupInfo,
        hookIndex: 0,
        nestedTotalCount: 0,
        blockStart: block.start,
        rawEnd: block.end,
        contentEnd,
        groupHeader,
        groupResults: [],
        groupSpans: !Array.isArray(fields.hooks) && !isDirect ? [span] : [],
        inlineCount: 0,
        lastChildRawEnd: -1,
        parted: false,
      };
      legacyEventBlock = currentEventBlock;
      legacyLastChildRawEnd = -1;
      const group = tableKeys(body);
      lastGroups.set(event, { group, block: currentEventBlock });
      lastHookRawEnd = -1;
      if (Array.isArray(fields.hooks)) {
        const rawItems = hooksSpan ? tomlArrayElementSpans(text.slice(hooksSpan.start, hooksSpan.end)) : [];
        const onlyItemInArray = rawItems.length === 1;
        for (let hi = 0; hi < rawItems.length; hi += 1) {
          const itemSpan = rawItems[hi];
          const itemStart = hooksSpan!.start + itemSpan.start;
          const itemEnd = hooksSpan!.start + itemSpan.end;
          const itemRaw = text.slice(itemStart, itemEnd);
          if (!itemRaw.startsWith("{") || !itemRaw.endsWith("}")) continue;
          const rec = Object.fromEntries(parseTomlInlineTable(itemRaw));
          const command = typeof rec.command === "string" ? rec.command : undefined;
          const url = typeof rec.url === "string" ? rec.url : undefined;
          if (!command && !url) continue;
          const hookType = typeof rec.type === "string" ? rec.type : url ? "http" : "command";
          const args = Array.isArray(rec.args) ? rec.args.filter((v): v is string => typeof v === "string") : undefined;
          const timeout = typeof rec.timeout === "number" ? rec.timeout : undefined;
          const failClosed = typeof rec.failClosed === "boolean" ? rec.failClosed : typeof rec.fail_closed === "boolean" ? rec.fail_closed : undefined;
          const onFailure = parseHookOnFailure(rec.onFailure);
          const bg = parseHookBackground(rec, hookType);
          const enforced = rec.enforced === true || blockEnforced ? true : rec.enforced === false ? false : undefined;
          const env = isStringRecord(rec.env) ? rec.env : undefined;
          const headers = isStringRecord(rec.headers) ? rec.headers : isStringRecord(rec.http_headers) ? rec.http_headers : undefined;
          currentEventBlock.inlineCount += 1;
          const parsedInline: ParsedTomlHook = {
            declarationSpans: [{ ...span, inline: { ...hooksSpan!, item: itemRaw } }],
            groupSpans: currentEventBlock.groupSpans,
            style: "grok-event-table",
            event,
            matcher,
            type: hookType,
            ...(command !== undefined ? { command } : {}),
            ...(args ? { args } : {}),
            ...(url !== undefined ? { url } : {}),
            ...(timeout !== undefined ? { timeout } : {}),
            ...(failClosed !== undefined ? { failClosed } : {}),
            ...(onFailure !== undefined ? { onFailure } : {}),
            ...bg,
            ...(enforced !== undefined ? { enforced } : {}),
            ...(env ? { env } : {}),
            ...(headers ? { headers } : {}),
            grouped: { group, hook: inlineTableKeys(itemRaw) },
            groupIndex,
            hookIndex: currentEventBlock.hookIndex++,
            rawHookIndex: hi,
            groupOrderIndex,
            blockStart: block.start,
            blockEnd: contentEnd,
            canSpliceBlock: Boolean(hooksSpan),
            ...(hooksSpan
              ? {
                  splice: {
                    kind: "inline-array" as const,
                    arrayStart: hooksSpan.start,
                    arrayEnd: hooksSpan.end,
                    itemIndex: hi,
                    itemStart,
                    itemEnd,
                    groupStart: block.start,
                    groupEnd: contentEnd,
                    groupHeader,
                    onlyItemInArray,
                  },
                }
              : {}),
          };
          addInline(itemRaw, parsedInline);
          currentEventBlock.groupResults.push(parsedInline);
          lastHookRawEnd = block.end;
        }
      } else if (isDirect) {
        const command = typeof fields.command === "string" ? fields.command : undefined;
        const url = typeof fields.url === "string" ? fields.url : undefined;
        const hookType = typeof fields.type === "string" ? fields.type : url ? "http" : "command";
        const args = Array.isArray(fields.args) ? fields.args.filter((v): v is string => typeof v === "string") : undefined;
        const timeout = typeof fields.timeout === "number" ? fields.timeout : undefined;
        const failClosed = typeof fields.failClosed === "boolean" ? fields.failClosed : typeof fields.fail_closed === "boolean" ? fields.fail_closed : undefined;
        const onFailure = parseHookOnFailure(fields.onFailure);
        const bg = parseHookBackground(fields, hookType);
        const enforced = typeof fields.enforced === "boolean" ? fields.enforced : undefined;
        const env = isStringRecord(fields.env) ? fields.env : undefined;
        const headers = isStringRecord(fields.headers) ? fields.headers : isStringRecord(fields.http_headers) ? fields.http_headers : undefined;
        const parsedDirect: ParsedTomlHook = {
          declarationSpans: [span],
          groupSpans: currentEventBlock.groupSpans,
          style: "grok-event-table",
          event,
          matcher,
          type: hookType,
          ...(command !== undefined ? { command } : {}),
          ...(args ? { args } : {}),
          ...(url !== undefined ? { url } : {}),
          ...(timeout !== undefined ? { timeout } : {}),
          ...(failClosed !== undefined ? { failClosed } : {}),
          ...(onFailure !== undefined ? { onFailure } : {}),
          ...bg,
          ...(enforced !== undefined ? { enforced } : {}),
          ...(env ? { env } : {}),
          ...(headers ? { headers } : {}),
          groupIndex,
          hookIndex: currentEventBlock.hookIndex++,
          rawHookIndex: 0,
          groupOrderIndex,
          blockStart: block.start,
          blockEnd: contentEnd,
          canSpliceBlock: true,
          splice: { kind: "block", start: block.start, end: contentEnd },
        };
        addHandler(parsedDirect);
        currentEventBlock.groupResults.push(parsedDirect);
        lastHookRawEnd = block.end;
      }
      continue;
    }

    // Nested Grok style: [[hooks.<Event>.hooks]]
    if (isArray && segs.length === 3 && segs[0] === "hooks" && segs[2] === "hooks") {
      const event = segs[1];
      const last = lastGroups.get(event);
      const parentMatch = currentEventBlock && currentEventBlock.event === event ? currentEventBlock : null;
      const ownerBlock = parentMatch ?? last?.block ?? null;
      if (!parentMatch) {
        markGroupParted(last?.block);
        // This child also interrupts the other event if its next child follows here.
        currentEventBlock = null;
      }
      const ownMatcher = typeof fields.matcher === "string" ? fields.matcher : undefined;
      const matcher = ownMatcher ?? ownerBlock?.matcher ?? "";
      const legacyParentMatch = legacyEventBlock && legacyEventBlock.event === event ? legacyEventBlock : null;
      const legacyLostMatcher = ownMatcher === undefined && !legacyParentMatch && matcher !== "";
      if (legacyParentMatch) legacyLastChildRawEnd = block.end;
      const groupIndex = ownerBlock ? ownerBlock.groupIndex : (eventGroupCounts.get(event) ?? 0);
      // Count every nested handler before skipping non-command/url entries so both group removal and legacy guardrail hookIndex stay aligned.
      const hookIndex = ownerBlock ? ownerBlock.hookIndex++ : 0;
      let rawHookIndex = 0;
      if (ownerBlock) {
        rawHookIndex = ownerBlock.nestedTotalCount;
        ownerBlock.nestedTotalCount += 1;
        if (parentMatch) {
          parentMatch.groupInfo.children?.push({ start: block.start, end: contentEnd });
          parentMatch.lastChildRawEnd = block.end;
          if (parentMatch.nestedTotalCount > 1) {
            for (const item of parentMatch.groupResults) {
              if (item.splice?.kind === "nested-table") item.splice.onlyHookInGroup = false;
            }
          }
        }
      }
      const hook = tableKeys(body);
      if (last) last.hook = { keys: hook };
      const command = typeof fields.command === "string" ? fields.command : undefined;
      const url = typeof fields.url === "string" ? fields.url : undefined;
      if (!command && !url) {
        lastHookRawEnd = -1;
        continue;
      }
      const hookType = typeof fields.type === "string" ? fields.type : url ? "http" : "command";
      const args = Array.isArray(fields.args) ? fields.args.filter((v): v is string => typeof v === "string") : undefined;
      const timeout = typeof fields.timeout === "number" ? fields.timeout : undefined;
      const failClosed = typeof fields.failClosed === "boolean" ? fields.failClosed : typeof fields.fail_closed === "boolean" ? fields.fail_closed : undefined;
      const onFailure = parseHookOnFailure(fields.onFailure);
      const bg = parseHookBackground(fields, hookType);
      const enforced = fields.enforced === true || ownerBlock?.enforced === true ? true : fields.enforced === false ? false : undefined;
      const env = isStringRecord(fields.env) ? fields.env : undefined;
      const headers = isStringRecord(fields.headers) ? fields.headers : isStringRecord(fields.http_headers) ? fields.http_headers : undefined;
      const canSplice = Boolean(parentMatch && !parentMatch.parted);
      const onlyInGroup = Boolean(
        canSplice &&
        parentMatch &&
        parentMatch.nestedTotalCount === 1 &&
        parentMatch.inlineCount === 0 &&
        parentMatch.rawEnd === block.start,
      );
      const parsedHook: ParsedTomlHook = {
        style: "grok-event-table",
        event,
        matcher,
        type: hookType,
        ...(command !== undefined ? { command } : {}),
        ...(args ? { args } : {}),
        ...(url !== undefined ? { url } : {}),
        ...(timeout !== undefined ? { timeout } : {}),
        ...(failClosed !== undefined ? { failClosed } : {}),
        ...(onFailure !== undefined ? { onFailure } : {}),
        ...bg,
        ...(enforced !== undefined ? { enforced } : {}),
        ...(env ? { env } : {}),
        ...(headers ? { headers } : {}),
        ...(last ? { grouped: { group: last.group, hook } } : {}),
        declarationSpans: [span],
        ...(ownerBlock ? { groupSpans: ownerBlock.groupSpans } : {}),
        ...(legacyLostMatcher ? { legacyLostMatcher: true } : {}),
        groupIndex,
        hookIndex,
        rawHookIndex,
        ...(ownerBlock ? { groupOrderIndex: ownerBlock.groupOrderIndex } : {}),
        blockStart: block.start,
        blockEnd: contentEnd,
        canSpliceBlock: canSplice,
        ...(canSplice && parentMatch
          ? {
              splice: {
                kind: "nested-table",
                start: block.start,
                end: contentEnd,
                parentStart: parentMatch.blockStart,
                parentEnd: parentMatch.contentEnd,
                groupHeader: parentMatch.groupHeader,
                onlyHookInGroup: onlyInGroup,
              },
            }
          : {}),
      };
      if (last?.hook) last.hook.entry = parsedHook;
      addHandler(parsedHook);
      lastHookRawEnd = block.end;
      if (ownerBlock) ownerBlock.groupResults.push(parsedHook);
      continue;
    }

    if (segs[0] === "hooks" && segs.length > 2) {
      const last = lastGroups.get(segs[1]);
      const nested = segs[2] === "hooks" && segs.length > 3;
      if (nested && last?.hook) {
        last.hook.keys.set(segs.slice(3).join("."), undefined);
        last.hook.entry?.declarationSpans.push(span);
      } else if (last) {
        last.group.set(segs.slice(2).join("."), undefined);
        last.block.groupSpans.push(span);
      }
      // Resolve headers by TOML ownership, keep detached env out of hook records and Test Hook,
      // and extend a removable range only for adjacent blocks below.
      const subKey = segs[segs.length - 1];
      const owner = nested && segs.length === 4 ? last?.hook?.entry
        : segs.length === 3 && last?.block.groupInfo.kind === "direct" ? last.block.groupResults[0] : undefined;
      if (owner && !isArray && subKey !== "env") attachHookFields(owner, subKey, fields);
    }

    // Subtable belonging directly to the preceding TOML hook block (headers, http_headers, env, etc.).
    let legacyAttachedPromptChild = false;
    if (!isArray && segs[0] === "hooks") {
      let attachedPromptChild = false;
      if (
        legacyEventBlock &&
        segs.length >= 4 &&
        segs[1] === legacyEventBlock.event &&
        segs[2] === "hooks" &&
        legacyLastChildRawEnd === block.start
      ) {
        legacyLastChildRawEnd = block.end;
        legacyAttachedPromptChild = true;
      }
      if (
        currentEventBlock &&
        segs.length >= 4 &&
        segs[1] === currentEventBlock.event &&
        segs[2] === "hooks" &&
        currentEventBlock.lastChildRawEnd === block.start &&
        currentEventBlock.groupInfo.children?.length
      ) {
        currentEventBlock.groupInfo.children[currentEventBlock.groupInfo.children.length - 1].end = contentEnd;
        currentEventBlock.lastChildRawEnd = block.end;
        attachedPromptChild = true;
      }
      const last = results[results.length - 1];
      const isKimiSub = Boolean(last && segs.length >= 2 && last.style === "kimi-array-table" && lastHookRawEnd === block.start);
      const isGrokNestedSub = Boolean(last && segs.length >= 4 && segs[2] === "hooks" && last.style === "grok-event-table" && last.event === segs[1] && lastHookRawEnd === block.start);
      const isGrokGroupSub = Boolean(last && segs.length >= 3 && segs[2] !== "hooks" && last.style === "grok-event-table" && last.event === segs[1] && lastHookRawEnd === block.start && last.splice?.kind === "block");
      if ((isKimiSub || isGrokNestedSub || isGrokGroupSub) && last) {
        last.blockEnd = contentEnd;
        lastHookRawEnd = block.end;
        if (last.splice?.kind === "block" || last.splice?.kind === "nested-table") last.splice.end = contentEnd;
        attachHookFields(last, segs[segs.length - 1], fields);
        continue;
      }
      if (attachedPromptChild) {
        continue;
      }
    }

    // Any other table under hooks.<Event> is parted from its hook or group header, so refuse splicing that group.
    if (segs[0] === "hooks" && segs.length >= 3) {
      markGroupParted(lastGroups.get(segs[1])?.block);
    } else if (!isArray && segs[0] === "hooks" && segs.length === 2 && lastKimiHook && !lastGroups.has(segs[1])) {
      lastKimiHook.canSpliceBlock = false;
      lastKimiHook.splice = undefined;
    }

    currentEventBlock = null;
    if (!legacyAttachedPromptChild) {
      legacyEventBlock = null;
      legacyLastChildRawEnd = -1;
    }
    lastHookRawEnd = -1;
  }

  return { hooks: results, groups, eventArrays };
}

function attachHookFields(hook: ParsedTomlHook, key: string, fields: Record<string, unknown>): void {
  const field = key === "http_headers" ? "headers" : key;
  if (field !== "headers" && field !== "env") return;
  const merged = { ...hook[field] };
  for (const [k, v] of Object.entries(fields)) {
    if (typeof v === "string") merged[k] = v;
  }
  if (Object.keys(merged).length > 0) hook[field] = merged;
}

export function parseTomlHooks(text: string): ParsedTomlHook[] {
  return parseTomlHookLayout(text).hooks;
}

// Include this table's leading comments, not comments introducing the next table.
function sliceTomlSpan(text: string, span: HookDeclarationSpan): string {
  const leadStart = leadingCommentStart(text, span.start);
  const { inline } = span;
  if (!inline) return text.slice(leadStart, span.end).trimEnd();
  return (text.slice(leadStart, inline.start) + `[${inline.item}]` + text.slice(inline.end, span.end)).trimEnd();
}

// Source reads the file again after scanning. A new command in the old slot must not be returned as the selection.
export function extractTomlHookDeclaration(
  text: string,
  target: Pick<ParsedTomlHook, "event" | "groupIndex" | "hookIndex" | "command" | "url">,
): string | null {
  const fullTarget = (item: ParsedTomlHook) =>
    (item.command && item.args?.length ? [item.command, ...item.args].join(" ") : item.command) ?? item.url;
  const wantTarget = target.command ?? target.url;
  const found = parseTomlHooks(text).find(
    (item) =>
      item.style === "grok-event-table" &&
      item.event === target.event &&
      item.groupIndex === target.groupIndex &&
      item.hookIndex === target.hookIndex &&
      fullTarget(item) === wantTarget,
  );
  if (!found) return null;
  const spans = [...(found.groupSpans ?? []), ...found.declarationSpans].sort((a, b) => a.start - b.start);
  return `${spans.map((span) => sliceTomlSpan(text, span)).join("\n\n")}\n`;
}

function isStringRecord(value: unknown): value is Record<string, string> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  return Object.values(value).every((v) => typeof v === "string");
}

// The end of the string that starts at start, or of the text when it is never closed. A triple-quoted string may end in
// up to two quotes of its own.
function tomlStringEnd(text: string, start: number): number {
  const char = text[start];
  const triple = text.startsWith(char.repeat(3), start);
  const close = char.repeat(triple ? 3 : 1);
  for (let i = start + close.length; i < text.length; i += 1) {
    if (char === '"' && text[i] === "\\") i += 1;
    else if (text.startsWith(close, i)) {
      i += close.length;
      for (let own = 0; triple && own < 2 && text[i] === char; own += 1) i += 1;
      return i;
    }
  }
  return text.length;
}

function stripTomlCommentsMultiline(text: string): string {
  let out = "";
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === "#") {
      const lineEnd = text.indexOf("\n", i);
      if (lineEnd < 0) break;
      i = lineEnd;
    }
    const end = text[i] === '"' || text[i] === "'" ? tomlStringEnd(text, i) : i + 1;
    out += text.slice(i, end);
    i = end - 1;
  }
  return out;
}

function stripTomlComment(line: string): string {
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (quote) {
      if (quote === '"' && ch === "\\") { i += 1; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
    else if (ch === "#") return line.slice(0, i);
  }
  return line;
}

function sliceTomlBalanced(text: string, start: number, openCh: string, closeCh: string): string {
  let i = start;
  while (i < text.length && (text[i] === " " || text[i] === "\t")) i += 1;
  if (text[i] !== openCh) return "";
  let depth = 0;
  let inComment = false;
  for (let j = i; j < text.length; j += 1) {
    const ch = text[j];
    if (inComment) {
      if (ch === "\n") inComment = false;
      continue;
    }
    if (ch === "#") { inComment = true; continue; }
    if (ch === '"' || ch === "'") j = tomlStringEnd(text, j) - 1;
    else if (ch === openCh) depth += 1;
    else if (ch === closeCh) {
      depth -= 1;
      if (depth === 0) return text.slice(i, j + 1);
    }
  }
  return "";
}

// gaps keeps the empty piece that two commas in a row leave, for a reader that refuses it.
function splitTomlTopLevel(inner: string, gaps = false): string[] {
  const parts: string[] = [];
  let start = 0;
  let brace = 0;
  let bracket = 0;
  let inComment = false;
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i];
    if (inComment) {
      if (ch === "\n") inComment = false;
      continue;
    }
    if (ch === "#") { inComment = true; continue; }
    if (ch === '"' || ch === "'") i = tomlStringEnd(inner, i) - 1;
    else if (ch === "{") brace += 1;
    else if (ch === "}") brace -= 1;
    else if (ch === "[") bracket += 1;
    else if (ch === "]") bracket -= 1;
    else if (ch === "," && brace === 0 && bracket === 0) {
      const piece = stripTomlCommentsMultiline(inner.slice(start, i)).trim();
      if (piece || gaps) parts.push(piece);
      start = i + 1;
    }
  }
  const tail = stripTomlCommentsMultiline(inner.slice(start)).trim();
  if (tail) parts.push(tail);
  return parts;
}

// One string in any of TOML's four forms, with nothing beside it: a missing comma leaves two.
const wholeTomlString = /^(?:"""(?:\r?\n)?((?:[^"\\]|\\[\s\S]|"{1,2}(?!"))*"{0,2})"""|'''(?:\r?\n)?((?:[^']|'{1,2}(?!'))*'{0,2})'''|"((?:[^"\\\r\n]|\\.)*)"|'([^'\r\n]*)')$/;

function parseWholeTomlString(raw: string): string | undefined {
  const [, block, literalBlock, basic, literal] = wholeTomlString.exec(raw) ?? [];
  // A backslash at the end of a line joins it to the next text.
  const escaped = block?.replace(/\\(?:[ \t]*\r?\n\s*|([\s\S]))/g, (all, char?: string) => (char === undefined ? "" : all)) ?? basic;
  try { return escaped === undefined ? literalBlock ?? literal : decodeBasicString(escaped); } catch { return undefined; }
}

// whole is for a reader that must judge every value: the answer is undefined unless all of raw is one value TOML could
// hold, where the loose reading leaves out what it does not know, and a number or date in a form only TOML has counts.
function parseTomlScalar(raw: string, allowDottedInline = false, whole = false): unknown {
  const trimmed = stripTomlCommentsMultiline(raw).trim();
  if (!trimmed) return undefined;
  if (trimmed === "true") return true;
  if (trimmed === "false") return false;
  if (/^-?\d+(?:\.\d+)?$/.test(trimmed)) return Number(trimmed);
  if (whole && /^["']/.test(trimmed)) return parseWholeTomlString(trimmed);
  if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) {
    try { return unquote(trimmed); } catch { return undefined; }
  }
  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
    return allowDottedInline ? parseTomlInlineTableObject(trimmed, whole) : Object.fromEntries(parseTomlInlineTable(trimmed));
  }
  if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
    // The MCP reader allows dotted inline keys and normally keeps partial tables. Its argument lists must stay
    // whole: joining or dropping one malformed item can separate a credential from the flag that hides it.
    const requireAll = whole || allowDottedInline;
    const items = splitTomlTopLevel(trimmed.slice(1, -1), requireAll).map((item) => parseTomlScalar(item, allowDottedInline, requireAll));
    return requireAll && items.includes(undefined) ? undefined : items.filter((item) => item !== undefined);
  }
  if (!whole || !tomlBareValue.test(trimmed)) return undefined;
  const number = Number(trimmed.replaceAll("_", ""));
  return Number.isNaN(number) ? trimmed : number;
}

const inlineEntryLine = new RegExp(
  String.raw`^\s*(${headerKey.source}(?:[ \t]*\.[ \t]*${headerKey.source})*)[ \t]*=[ \t]*([\s\S]*)$`,
);

function parseTomlInlineTableObject(raw: string, whole = false): Record<string, unknown> | undefined {
  const trimmed = raw.trim();
  const out: Record<string, unknown> = {};
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) return out;
  for (const part of splitTomlTopLevel(trimmed.slice(1, -1), whole)) {
    const match = inlineEntryLine.exec(part);
    const keys = Array.from(match?.[1].matchAll(headerKey) ?? [], ([token]) => keyName(token));
    const v = match && keys.length > 0 && !keys.includes(null) ? parseTomlScalar(match[2], true, whole) : undefined;
    if (v !== undefined) setOwnPath(out, keys as string[], v);
    else if (whole) return undefined;
  }
  return out;
}

function parseTomlInlineTable(raw: string): Array<[string, unknown]> {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) return [];
  const entries: Array<[string, unknown]> = [];
  for (const part of splitTomlTopLevel(trimmed.slice(1, -1))) {
    const match = /^\s*("(?:\\.|[^"\\])*"|'[^']*'|[A-Za-z0-9_-]+)\s*=\s*([\s\S]*)$/.exec(part);
    if (!match) continue;
    const k = keyName(match[1]);
    if (k === null) continue;
    const v = parseTomlScalar(match[2]);
    if (v !== undefined) entries.push([k, v]);
  }
  return entries;
}

function parseTomlValueAt(text: string, start: number, allowDottedInline = false): unknown {
  let i = start;
  while (i < text.length && (text[i] === " " || text[i] === "\t")) i += 1;
  const rest = text.slice(i);
  if (rest.startsWith('"""') || rest.startsWith("'''")) {
    const delim = rest.slice(0, 3);
    let bodyStart = 3;
    if (rest.slice(3, 5) === "\r\n") bodyStart = 5;
    else if (rest[3] === "\n") bodyStart = 4;
    const close = rest.indexOf(delim, bodyStart);
    if (close < 0) return undefined;
    const raw = rest.slice(bodyStart, close);
    if (delim === "'''") return raw;
    try { return decodeBasicString(raw); } catch { return raw; }
  }
  if (rest.startsWith("[")) {
    const balanced = sliceTomlBalanced(text, i, "[", "]");
    return balanced ? parseTomlScalar(balanced, allowDottedInline) : undefined;
  }
  if (rest.startsWith("{")) {
    const balanced = sliceTomlBalanced(text, i, "{", "}");
    return balanced ? parseTomlScalar(balanced, allowDottedInline) : undefined;
  }
  const lineEnd = text.indexOf("\n", i);
  const line = text.slice(i, lineEnd < 0 ? text.length : lineEnd);
  return parseTomlScalar(line, allowDottedInline);
}

// Every key a table's body sets, by its path. A value or a whole line this file cannot read is undefined.
function tableKeys(body: string): Map<string, unknown> {
  const keys = new Map<string, unknown>();
  for (const statement of tomlStatements(body)) {
    if (!("header" in statement)) keys.set(statement.keys?.join(".") ?? "", statement.keys ? parseTomlValueAt(body, statement.valueStart) : undefined);
  }
  return keys;
}

function inlineTableKeys(raw: string): Map<string, unknown> {
  const keys = new Map<string, unknown>();
  for (const part of splitTomlTopLevel(raw.slice(1, -1))) {
    const match = inlineEntryLine.exec(part);
    keys.set(match ? Array.from(match[1].matchAll(headerKey), ([key]) => keyName(key) ?? "").join(".") : "", match ? parseTomlScalar(match[2]) : undefined);
  }
  return keys;
}

function skipHorizontalSpace(text: string, start: number): number {
  let i = start;
  while (i < text.length && (text[i] === " " || text[i] === "\t")) i += 1;
  return i;
}

// Exact character spans (relative to raw, starting with '[' and ending with ']') of every top-level element in a TOML array.
function tomlArrayElementSpans(raw: string): Array<{ start: number; end: number }> {
  if (!raw.startsWith("[") || !raw.endsWith("]")) return [];
  const spans: Array<{ start: number; end: number }> = [];
  let brace = 0;
  let bracket = 0;
  let elemStart = -1;
  let elemEnd = -1;
  for (let i = 1; i < raw.length - 1; i += 1) {
    const ch = raw[i];
    if (ch === "#") {
      const nl = raw.indexOf("\n", i);
      if (nl < 0) break;
      i = nl;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const end = tomlStringEnd(raw, i);
      if (elemStart < 0) elemStart = i;
      elemEnd = end;
      i = end - 1;
      continue;
    }
    if (ch === "{") {
      if (elemStart < 0) elemStart = i;
      brace += 1;
      elemEnd = i + 1;
    } else if (ch === "}") {
      brace -= 1;
      elemEnd = i + 1;
    } else if (ch === "[") {
      if (elemStart < 0) elemStart = i;
      bracket += 1;
      elemEnd = i + 1;
    } else if (ch === "]") {
      bracket -= 1;
      elemEnd = i + 1;
    } else if (ch === "," && brace === 0 && bracket === 0) {
      if (elemStart >= 0) spans.push({ start: elemStart, end: elemEnd });
      elemStart = -1;
      elemEnd = -1;
    } else if (!/\s/.test(ch)) {
      if (elemStart < 0) elemStart = i;
      elemEnd = i + 1;
    }
  }
  if (elemStart >= 0) spans.push({ start: elemStart, end: elemEnd });
  return spans;
}

// Exact character span (relative to rawTable, starting with '{') of the value assigned to key inside a TOML inline table.
function inlineTablePropertySpan(rawTable: string, targetKey: string): { valueStart: number; valueEnd: number } | null {
  if (!rawTable.startsWith("{") || !rawTable.endsWith("}")) return null;
  let brace = 0;
  let bracket = 0;
  let entryStart = 1;
  const checkEntry = (from: number, to: number): { valueStart: number; valueEnd: number } | null => {
    const piece = rawTable.slice(from, to);
    const match = /^([ \t\r\n]*)(?:#[^\n]*\n[ \t\r\n]*)*("(?:\\.|[^"\\])*"|'[^']*'|[A-Za-z0-9_-]+)[ \t]*=[ \t]*/.exec(piece);
    if (!match || keyName(match[2]) !== targetKey) return null;
    const valueStart = from + match[0].length;
    let valueEnd = to;
    while (valueEnd > valueStart && /\s/.test(rawTable[valueEnd - 1])) valueEnd -= 1;
    return { valueStart, valueEnd };
  };
  for (let i = 1; i < rawTable.length - 1; i += 1) {
    const ch = rawTable[i];
    if (ch === "#") {
      const nl = rawTable.indexOf("\n", i);
      if (nl < 0) break;
      i = nl;
      continue;
    }
    if (ch === '"' || ch === "'") {
      i = tomlStringEnd(rawTable, i) - 1;
      continue;
    }
    if (ch === "{") brace += 1;
    else if (ch === "}") brace -= 1;
    else if (ch === "[") bracket += 1;
    else if (ch === "]") bracket -= 1;
    else if (ch === "," && brace === 0 && bracket === 0) {
      const hit = checkEntry(entryStart, i);
      if (hit) return hit;
      entryStart = i + 1;
    }
  }
  return checkEntry(entryStart, rawTable.length - 1);
}

// Every key = value assignment in a table body with its exact character span [start, end) including any multiline value.
function statementSpans(body: string): Array<{ keys: string[]; start: number; end: number; valueStart: number }> {
  const out: Array<{ keys: string[]; start: number; end: number; valueStart: number }> = [];
  let lex: Lex = { quote: null, depth: 0 };
  let start = 0;
  while (start < body.length) {
    const lineEnd = body.indexOf("\n", start);
    const nextStart = lineEnd < 0 ? body.length : lineEnd + 1;
    const line = body.slice(start, lineEnd < 0 ? body.length : lineEnd);
    if (!inValue(lex) && normalizedHeader(line) === null && !/^\uFEFF?[ \t]*(?:#[^\r]*)?\r?$/.test(line)) {
      const found = keyLine.exec(line);
      if (found) {
        const keys = Array.from(found[1].matchAll(headerKey), ([token]) => keyName(token));
        if (keys.every((k): k is string => k !== null)) {
          const valueStart = start + found[0].length;
          let stmtLex = lexAfter(line, lex);
          let end = nextStart;
          while (inValue(stmtLex) && end < body.length) {
            const le = body.indexOf("\n", end);
            const ne = le < 0 ? body.length : le + 1;
            stmtLex = lexAfter(body.slice(end, le < 0 ? body.length : le), stmtLex);
            end = ne;
          }
          out.push({ keys, start, end, valueStart });
          lex = stmtLex;
          start = end;
          continue;
        }
      }
    }
    lex = lexAfter(line, lex);
    start = nextStart;
  }
  return out;
}

// End of the last line inside [headerEnd, blockEnd) that is neither blank nor a standalone comment,
// so comments above the following table stay with that table when this block is removed or saved.
function blockContentEnd(text: string, headerEnd: number, blockEnd: number): number {
  let lex: Lex = { quote: null, depth: 0 };
  let lastEnd = headerEnd;
  let pos = headerEnd;
  while (pos < blockEnd) {
    const nl = text.indexOf("\n", pos);
    const lineEnd = nl < 0 || nl >= blockEnd ? blockEnd : nl + 1;
    const line = text.slice(pos, nl < 0 || nl >= blockEnd ? blockEnd : nl);
    if (inValue(lex) || !/^[ \t]*(?:#[^\r]*)?\r?$/.test(line)) lastEnd = lineEnd;
    lex = lexAfter(line, lex);
    pos = lineEnd;
  }
  return lastEnd;
}

function blockHooksArraySpan(text: string, headerEnd: number, body: string): { start: number; end: number } | null {
  for (const stmt of statementSpans(body)) {
    if (stmt.keys.length !== 1 || stmt.keys[0] !== "hooks") continue;
    const arrStart = skipHorizontalSpace(text, headerEnd + stmt.valueStart);
    const rawArr = sliceTomlBalanced(text, arrStart, "[", "]");
    if (rawArr) return { start: arrStart, end: arrStart + rawArr.length };
  }
  return null;
}

function stripHooksAssignmentFromBlock(text: string, block: TableBlock, contentEnd: number): string {
  const body = text.slice(block.headerEnd, contentEnd);
  for (const stmt of statementSpans(body)) {
    if (stmt.keys.length === 1 && stmt.keys[0] === "hooks") {
      const without = text.slice(block.start, block.headerEnd + stmt.start) + text.slice(block.headerEnd + stmt.end, contentEnd);
      return without.trimEnd();
    }
  }
  return text.slice(block.start, contentEnd).trimEnd();
}

function removeTomlArrayElement(text: string, arrayStart: number, arrayEnd: number, itemIndex: number): { afterText: string; removedItem: string } {
  const raw = text.slice(arrayStart, arrayEnd);
  const items = tomlArrayElementSpans(raw);
  const item = items[itemIndex];
  if (!item) throw new Error(`TOML array item ${itemIndex} not found`);
  const removedItem = raw.slice(item.start, item.end);
  const nextRaw = removeArraySpan(raw, items, itemIndex);
  return { afterText: text.slice(0, arrayStart) + nextRaw + text.slice(arrayEnd), removedItem };
}

function insertTomlArrayElement(text: string, arrayStart: number, arrayEnd: number, itemText: string, index: number): { text: string; insertedAt: number } {
  const raw = text.slice(arrayStart, arrayEnd);
  const items = tomlArrayElementSpans(raw);
  const insertedAt = items.length === 0 || index >= items.length ? items.length : Math.max(0, index);
  const nextRaw = insertArraySpan(raw, items, itemText, index, lineEnding(text));
  return { text: text.slice(0, arrayStart) + nextRaw + text.slice(arrayEnd), insertedAt };
}

function spliceOutRange(text: string, start: number, end: number): string {
  const before = text.slice(0, start);
  const after = text.slice(end);
  let joined: string;
  if (/(?:\r?\n){2}$/.test(before) && /^\r?\n/.test(after)) {
    joined = before + after.replace(/^\r?\n/, "");
  } else if (before.length === 0) {
    joined = after.replace(/^(?:\r?\n)+/, "");
  } else {
    joined = before + after;
  }
  if (joined.trim() === "") return "";
  return joined.endsWith("\n") ? joined : joined + lineEnding(text);
}

function leadingCommentStart(text: string, start: number): number {
  let lead = start;
  while (lead > 0) {
    const prevEnd = text[lead - 1] === "\n" ? lead - 1 : lead;
    const prevLineStart = text.lastIndexOf("\n", prevEnd - 1) + 1;
    const prevLine = text.slice(prevLineStart, prevEnd).replace(/\r$/, "");
    if (!/^[ \t]*#/.test(prevLine)) break;
    lead = prevLineStart;
  }
  return lead;
}

function appendTomlText(currentText: string, blockText: string): string {
  const nl = lineEnding(currentText || blockText);
  const block = blockText.trimEnd();
  if (!currentText.trim()) return `${block}${nl}`;
  const trimmed = currentText.replace(/(?:\r?\n)+$/, "");
  return `${trimmed}${nl}${nl}${block.replace(/^\uFEFF/, "")}${nl}`;
}

function insertTomlBlockAt(text: string, pos: number, blockText: string, nl: string): string {
  const bom = text.startsWith("\uFEFF") && pos <= 1 ? "\uFEFF" : "";
  const body = bom ? text.slice(1) : text;
  const at = bom ? 0 : pos;
  const block = blockText.replace(/^\uFEFF/, "").trimEnd();
  const before = body.slice(0, at).replace(/[ \t]+$/, "");
  const after = body.slice(at).replace(/^(?:\r?\n)+/, "");
  const head = before.length === 0 ? "" : `${before.replace(/(?:\r?\n)+$/, "")}${nl}${nl}`;
  const tail = after.length === 0 ? nl : `${nl}${nl}${after}`;
  return `${bom}${head}${block}${tail}`;
}

export interface TomlHookMutation {
  event: string;
  groupIndex: number;
  hookIndex: number;
  groupChanged: boolean;
}

export interface RemovedTomlHook {
  afterText: string;
  tomlBlock?: string;
  tomlInlineItem?: string;
  tomlGroupHeader?: string;
  tomlItemIndex?: number;
  tomlSplice: "block" | "inline-array" | "nested-table" | "table-array";
  removedGroup?: boolean;
  removedEvent?: boolean;
  mutation: TomlHookMutation;
}

function isValidTomlDocument(text: string): boolean {
  if (!text.trim()) return true;
  try {
    parseToml(text);
    return true;
  } catch {
    return false;
  }
}

function validateTomlResult(text: string, event: string): string {
  if (!text.trim()) return text;
  try {
    parseToml(text);
    return text;
  } catch (error) {
    throw new Error(`updating TOML hook for ${event} would produce invalid TOML: ${error instanceof Error ? error.message : String(error)}`);
  }
}

export function removeParsedTomlHook(beforeText: string, target: ParsedTomlHook): RemovedTomlHook {
  const beforeValid = isValidTomlDocument(beforeText);
  const check = (out: Omit<RemovedTomlHook, "mutation">): RemovedTomlHook => {
    if (beforeValid) validateTomlResult(out.afterText, target.event);
    return {
      ...out,
      mutation: {
        event: target.event,
        groupIndex: target.groupIndex,
        hookIndex: target.rawHookIndex ?? target.hookIndex,
        groupChanged: Boolean(out.removedGroup || out.tomlSplice === "block"),
      },
    };
  };
  const splice = target.splice;
  const rawIndex = target.rawHookIndex;
  if (!splice || splice.kind === "block") {
    const start = splice?.start ?? target.blockStart;
    const end = splice?.end ?? target.blockEnd;
    return check({
      afterText: spliceOutRange(beforeText, start, end),
      tomlBlock: beforeText.slice(start, end),
      ...(rawIndex !== undefined ? { tomlItemIndex: rawIndex } : {}),
      tomlSplice: "block",
    });
  }
  if (splice.kind === "inline-array") {
    const itemText = beforeText.slice(splice.itemStart, splice.itemEnd);
    if (splice.onlyItemInArray) {
      return check({
        afterText: spliceOutRange(beforeText, splice.groupStart, splice.groupEnd),
        tomlBlock: beforeText.slice(splice.groupStart, splice.groupEnd),
        tomlInlineItem: itemText,
        tomlGroupHeader: splice.groupHeader,
        tomlItemIndex: splice.itemIndex,
        tomlSplice: "inline-array",
        removedGroup: true,
      });
    }
    const { afterText, removedItem } = removeTomlArrayElement(beforeText, splice.arrayStart, splice.arrayEnd, splice.itemIndex);
    return check({
      afterText,
      tomlInlineItem: removedItem,
      tomlGroupHeader: splice.groupHeader,
      tomlItemIndex: splice.itemIndex,
      tomlSplice: "inline-array",
      removedGroup: false,
    });
  }
  if (splice.kind === "nested-table") {
    const childBlock = beforeText.slice(splice.start, splice.end);
    if (splice.onlyHookInGroup) {
      return check({
        afterText: spliceOutRange(beforeText, splice.parentStart, splice.end),
        tomlBlock: childBlock,
        tomlGroupHeader: splice.groupHeader,
        ...(rawIndex !== undefined ? { tomlItemIndex: rawIndex } : {}),
        tomlSplice: "nested-table",
        removedGroup: true,
      });
    }
    return check({
      afterText: spliceOutRange(beforeText, splice.start, splice.end),
      tomlBlock: childBlock,
      tomlGroupHeader: splice.groupHeader,
      ...(rawIndex !== undefined ? { tomlItemIndex: rawIndex } : {}),
      tomlSplice: "nested-table",
      removedGroup: false,
    });
  }
  const itemText = beforeText.slice(splice.itemStart, splice.itemEnd);
  if (splice.itemCount > 1) {
    const { afterText, removedItem } = removeTomlArrayElement(beforeText, splice.hooksArrayStart, splice.hooksArrayEnd, splice.itemIndex);
    return check({ afterText, tomlInlineItem: removedItem, tomlItemIndex: splice.itemIndex, tomlSplice: "table-array", removedGroup: false, removedEvent: false });
  }
  const groupText = beforeText.slice(splice.groupStart, splice.groupEnd);
  if (splice.groupCount > 1) {
    const { afterText } = removeTomlArrayElement(beforeText, splice.eventArrayStart, splice.eventArrayEnd, splice.groupIndexInEvent);
    return check({ afterText, tomlBlock: groupText, tomlInlineItem: itemText, tomlItemIndex: splice.itemIndex, tomlSplice: "table-array", removedGroup: true, removedEvent: false });
  }
  let afterText = spliceOutRange(beforeText, splice.eventAssignStart, splice.eventAssignEnd);
  if (splice.tableBlockStart >= 0 && splice.onlyKeyInTable) {
    const hooksTable = findTable(afterText, "[hooks]");
    if (hooksTable && blockContentEnd(afterText, hooksTable.headerEnd, hooksTable.end) === hooksTable.headerEnd) {
      afterText = spliceOutRange(afterText, hooksTable.start, hooksTable.headerEnd);
    }
  }
  return check({ afterText, tomlBlock: groupText, tomlInlineItem: itemText, tomlItemIndex: splice.itemIndex, tomlSplice: "table-array", removedGroup: true, removedEvent: true });
}

export interface StashedTomlHookReinsert {
  event: string;
  matcher: string;
  groupIndex?: number;
  hookIndex?: number;
  tomlBlock?: string;
  tomlInlineItem?: string;
  tomlGroupHeader?: string;
  tomlItemIndex?: number;
  tomlSplice?: "block" | "inline-array" | "nested-table" | "table-array";
  removedGroup?: boolean;
}

export interface TomlHookOrderBounds {
  // Indices into parseTomlHookLayout(currentText).hooks of the nearest competing live peers:
  // the restored hook must land strictly after prevHookIndex and strictly before nextHookIndex.
  prevHookIndex?: number;
  nextHookIndex?: number;
}

export interface ReinsertedTomlHook {
  text: string;
  mutation: TomlHookMutation;
}

function pickClosestTomlGroup(candidates: readonly TomlHookGroup[], preferred: number | undefined): TomlHookGroup | undefined {
  if (candidates.length === 0) return undefined;
  if (preferred === undefined) return candidates[0];
  let best = candidates[0];
  let bestDist = Math.abs(best.groupIndex - preferred);
  for (let i = 1; i < candidates.length; i += 1) {
    const dist = Math.abs(candidates[i].groupIndex - preferred);
    if (dist < bestDist) {
      best = candidates[i];
      bestDist = dist;
    }
  }
  return best;
}

function insertTomlGroupBlock(
  currentText: string,
  eventGroups: readonly TomlHookGroup[],
  groupBlock: string,
  targetGi: number | undefined,
  event: string,
  nl: string,
): ReinsertedTomlHook {
  if (targetGi !== undefined && targetGi < eventGroups.length) {
    return {
      text: insertTomlBlockAt(currentText, leadingCommentStart(currentText, eventGroups[targetGi].blockStart), groupBlock, nl),
      mutation: { event, groupIndex: targetGi, hookIndex: 0, groupChanged: true },
    };
  }
  return {
    text: appendTomlText(currentText, groupBlock),
    mutation: { event, groupIndex: eventGroups.length, hookIndex: 0, groupChanged: true },
  };
}

function tomlEventGroupBounds(eventGroups: readonly TomlHookGroup[], prevPeer?: ParsedTomlHook, nextPeer?: ParsedTomlHook) {
  const minExistGi = prevPeer ? prevPeer.groupIndex : 0;
  const maxExistGi = nextPeer ? nextPeer.groupIndex : eventGroups.length - 1;
  const minNewGi = prevPeer ? prevPeer.groupIndex + 1 : 0;
  const maxNewGi = nextPeer ? nextPeer.groupIndex : eventGroups.length;
  const mustStayInSameGroup = Boolean(prevPeer && nextPeer && prevPeer.groupIndex === nextPeer.groupIndex);
  return { minExistGi, maxExistGi, minNewGi, maxNewGi, mustStayInSameGroup };
}

function insertIntoTableArrayForm(
  currentText: string,
  layout: TomlHookLayout,
  entry: StashedTomlHookReinsert,
  itemPos: number | undefined,
  nl: string,
  prevPeer?: ParsedTomlHook,
  nextPeer?: ParsedTomlHook,
): ReinsertedTomlHook {
  const inlineItem = entry.tomlInlineItem!;
  const eventGroups = layout.groups.filter((g) => g.event === entry.event);
  const { minExistGi, maxExistGi, minNewGi, maxNewGi, mustStayInSameGroup } = tomlEventGroupBounds(eventGroups, prevPeer, nextPeer);
  if (!entry.removedGroup || mustStayInSameGroup) {
    const candidates = layout.groups.filter(
      (g) => g.kind === "table-array" && g.event === entry.event && g.hooksArraySpan && g.groupIndex >= minExistGi && g.groupIndex <= maxExistGi,
    );
    const matchingGroup =
      candidates.find((g) => g.groupIndex === entry.groupIndex && g.matcher === entry.matcher) ??
      pickClosestTomlGroup(candidates.filter((g) => g.matcher === entry.matcher), entry.groupIndex) ??
      (mustStayInSameGroup ? candidates.find((g) => g.groupIndex === prevPeer!.groupIndex) : undefined);
    if (matchingGroup?.hooksArraySpan) {
      const itemsCount = tomlArrayElementSpans(currentText.slice(matchingGroup.hooksArraySpan.start, matchingGroup.hooksArraySpan.end)).length;
      const minIdx = prevPeer && prevPeer.groupIndex === matchingGroup.groupIndex ? (prevPeer.rawHookIndex ?? prevPeer.hookIndex) + 1 : 0;
      const maxIdx = nextPeer && nextPeer.groupIndex === matchingGroup.groupIndex ? (nextPeer.rawHookIndex ?? nextPeer.hookIndex) : itemsCount;
      const idx = Math.max(minIdx, Math.min(itemPos ?? itemsCount, maxIdx));
      const { text, insertedAt } = insertTomlArrayElement(currentText, matchingGroup.hooksArraySpan.start, matchingGroup.hooksArraySpan.end, inlineItem, idx);
      return { text, mutation: { event: entry.event, groupIndex: matchingGroup.groupIndex, hookIndex: insertedAt, groupChanged: false } };
    }
  }
  if (mustStayInSameGroup) {
    throw new Error(`cannot restore hooks.${entry.event} between two hooks in the same group without changing hook IDs; edit the file by hand`);
  }
  const groupLiteral = entry.tomlSplice === "table-array" && entry.removedGroup && entry.tomlBlock
    ? entry.tomlBlock
    : `{ ${entry.matcher ? `matcher = ${quoteToml(entry.matcher, false)}, ` : ""}hooks = [${inlineItem}] }`;
  const eventArr = layout.eventArrays.find((ea) => ea.event === entry.event);
  if (eventArr) {
    const minArrGi = prevPeer?.splice?.kind === "table-array" ? prevPeer.splice.groupIndexInEvent + 1 : minNewGi;
    const maxArrGi = nextPeer?.splice?.kind === "table-array" ? nextPeer.splice.groupIndexInEvent : maxNewGi;
    const targetGi = Math.max(minArrGi, Math.min(entry.groupIndex ?? Number.MAX_SAFE_INTEGER, maxArrGi));
    const { text, insertedAt } = insertTomlArrayElement(currentText, eventArr.arrStart, eventArr.arrEnd, groupLiteral, targetGi);
    return { text, mutation: { event: entry.event, groupIndex: insertedAt, hookIndex: 0, groupChanged: true } };
  }
  const hooksTable = findTable(currentText, "[hooks]");
  if (hooksTable) {
    const insertAt = blockContentEnd(currentText, hooksTable.headerEnd, hooksTable.end);
    const before = currentText.slice(0, insertAt);
    const sep = before.length > 0 && !before.endsWith("\n") ? nl : "";
    return {
      text: `${before}${sep}${formatTomlKey(entry.event)} = [${groupLiteral}]${nl}${currentText.slice(insertAt)}`,
      mutation: { event: entry.event, groupIndex: 0, hookIndex: 0, groupChanged: true },
    };
  }
  if (declaresAsKey(currentText, "hooks")) {
    const blocks = [...tableBlocks(currentText)];
    const firstTable = blocks.length > 0 ? blocks[0].start : currentText.length;
    const insertAt = blockContentEnd(currentText, 0, firstTable);
    const before = currentText.slice(0, insertAt);
    const sep = before.length > 0 && !before.endsWith("\n") ? nl : "";
    return {
      text: `${before}${sep}hooks.${formatTomlKey(entry.event)} = [${groupLiteral}]${nl}${currentText.slice(insertAt)}`,
      mutation: { event: entry.event, groupIndex: 0, hookIndex: 0, groupChanged: true },
    };
  }
  return {
    text: appendTomlText(currentText, `[hooks]${nl}${formatTomlKey(entry.event)} = [${groupLiteral}]`),
    mutation: { event: entry.event, groupIndex: 0, hookIndex: 0, groupChanged: true },
  };
}

function insertIntoInlineArrayTableForm(
  currentText: string,
  layout: TomlHookLayout,
  entry: StashedTomlHookReinsert,
  itemPos: number | undefined,
  nl: string,
  prevPeer?: ParsedTomlHook,
  nextPeer?: ParsedTomlHook,
): ReinsertedTomlHook {
  const inlineItem = entry.tomlInlineItem!;
  const headerMatches = (g: TomlHookGroup) =>
    g.matcher === entry.matcher && (!entry.tomlGroupHeader || g.header.trim() === entry.tomlGroupHeader.trim());
  const eventGroups = layout.groups.filter((g) => g.event === entry.event);
  const { minExistGi, maxExistGi, minNewGi, maxNewGi, mustStayInSameGroup } = tomlEventGroupBounds(eventGroups, prevPeer, nextPeer);
  if (!entry.removedGroup || mustStayInSameGroup) {
    const candidates = layout.groups.filter(
      (g) => g.kind === "inline-array" && !g.parted && g.event === entry.event && g.hooksArraySpan && g.groupIndex >= minExistGi && g.groupIndex <= maxExistGi,
    );
    const target =
      candidates.find((g) => g.groupIndex === entry.groupIndex && headerMatches(g)) ??
      pickClosestTomlGroup(candidates.filter(headerMatches), entry.groupIndex) ??
      (mustStayInSameGroup ? candidates.find((g) => g.groupIndex === prevPeer!.groupIndex) : undefined);
    if (target?.hooksArraySpan) {
      const itemsCount = tomlArrayElementSpans(currentText.slice(target.hooksArraySpan.start, target.hooksArraySpan.end)).length;
      const minIdx = prevPeer && prevPeer.groupIndex === target.groupIndex ? (prevPeer.rawHookIndex ?? prevPeer.hookIndex) + 1 : 0;
      const maxIdx = nextPeer && nextPeer.groupIndex === target.groupIndex ? (nextPeer.rawHookIndex ?? nextPeer.hookIndex) : itemsCount;
      const idx = Math.max(minIdx, Math.min(itemPos ?? itemsCount, maxIdx));
      const { text, insertedAt } = insertTomlArrayElement(currentText, target.hooksArraySpan.start, target.hooksArraySpan.end, inlineItem, idx);
      return { text, mutation: { event: entry.event, groupIndex: target.groupIndex, hookIndex: insertedAt, groupChanged: false } };
    }
  }
  if (mustStayInSameGroup) {
    throw new Error(`cannot restore [[hooks.${entry.event}]] between two hooks in the same group without changing hook IDs; edit the file by hand`);
  }
  const header =
    entry.tomlGroupHeader ??
    `[[hooks.${formatTomlKey(entry.event)}]]${entry.matcher ? `${nl}matcher = ${quoteToml(entry.matcher, false)}` : ""}`;
  const groupBlock = entry.tomlSplice === "inline-array" && entry.tomlBlock && entry.removedGroup
    ? entry.tomlBlock
    : `${header}${nl}hooks = [${inlineItem}]`;
  const targetGi = nextPeer ? Math.max(minNewGi, Math.min(entry.groupIndex ?? eventGroups.length, maxNewGi)) : undefined;
  return insertTomlGroupBlock(currentText, eventGroups, groupBlock, targetGi, entry.event, nl);
}

export function reinsertStashedTomlHook(
  currentText: string,
  entry: StashedTomlHookReinsert,
  orderBounds?: TomlHookOrderBounds,
): ReinsertedTomlHook {
  const nl = lineEnding(currentText || entry.tomlBlock || entry.tomlGroupHeader || "\n");
  const mode = entry.tomlSplice ?? "block";
  const itemPos = entry.tomlItemIndex ?? entry.hookIndex;
  const layout = parseTomlHookLayout(currentText);
  const prevPeer = orderBounds?.prevHookIndex !== undefined && orderBounds.prevHookIndex >= 0 ? layout.hooks[orderBounds.prevHookIndex] : undefined;
  const nextPeer = orderBounds?.nextHookIndex !== undefined && orderBounds.nextHookIndex >= 0 ? layout.hooks[orderBounds.nextHookIndex] : undefined;
  const hasTableArrayForEvent = layout.eventArrays.some((ea) => ea.event === entry.event);
  const hasEventTableForEvent = layout.groups.some((g) => g.kind !== "table-array" && g.event === entry.event);
  const eventGroups = layout.groups.filter((g) => g.event === entry.event);
  const headerMatches = (g: TomlHookGroup) =>
    g.matcher === entry.matcher && (!entry.tomlGroupHeader || g.header.trim() === entry.tomlGroupHeader.trim());

  let result: ReinsertedTomlHook;
  if (mode === "inline-array" && entry.tomlInlineItem) {
    // Follow the file's current form when a hand edit switched this event to [hooks] / hooks.<event> = [...].
    result = hasTableArrayForEvent
      ? insertIntoTableArrayForm(currentText, layout, entry, itemPos, nl, prevPeer, nextPeer)
      : insertIntoInlineArrayTableForm(currentText, layout, entry, itemPos, nl, prevPeer, nextPeer);
  } else if (mode === "table-array" && entry.tomlInlineItem) {
    // Follow the file's current form when a hand edit switched this event to [[hooks.<event>]].
    result = hasEventTableForEvent
      ? insertIntoInlineArrayTableForm(currentText, layout, entry, itemPos, nl, prevPeer, nextPeer)
      : insertIntoTableArrayForm(currentText, layout, entry, itemPos, nl, prevPeer, nextPeer);
  } else if (mode === "nested-table" && entry.tomlBlock) {
    if (hasTableArrayForEvent) {
      throw new Error(`cannot restore [[hooks.${entry.event}.hooks]] because ${entry.event} is now declared as an inline array under [hooks]; edit the file by hand`);
    }
    const { minExistGi, maxExistGi, minNewGi, maxNewGi, mustStayInSameGroup } = tomlEventGroupBounds(eventGroups, prevPeer, nextPeer);
    let target: TomlHookGroup | undefined;
    if (!entry.removedGroup || mustStayInSameGroup) {
      const candidates = layout.groups.filter(
        (g) => g.kind === "nested-table" && !g.parted && g.event === entry.event && g.groupIndex >= minExistGi && g.groupIndex <= maxExistGi,
      );
      target =
        candidates.find((g) => g.groupIndex === entry.groupIndex && headerMatches(g)) ??
        pickClosestTomlGroup(candidates.filter(headerMatches), entry.groupIndex) ??
        (mustStayInSameGroup ? candidates.find((g) => g.groupIndex === prevPeer!.groupIndex) : undefined);
    }
    if (target) {
      const children = target.children ?? [];
      const minIdx = prevPeer && prevPeer.groupIndex === target.groupIndex ? (prevPeer.rawHookIndex ?? prevPeer.hookIndex) + 1 : 0;
      const maxIdx = nextPeer && nextPeer.groupIndex === target.groupIndex ? (nextPeer.rawHookIndex ?? nextPeer.hookIndex) : children.length;
      const idx = Math.max(minIdx, Math.min(itemPos ?? children.length, maxIdx));
      if (idx >= 0 && idx < children.length) {
        result = {
          text: insertTomlBlockAt(currentText, leadingCommentStart(currentText, children[idx].start), entry.tomlBlock, nl),
          mutation: { event: entry.event, groupIndex: target.groupIndex, hookIndex: idx, groupChanged: false },
        };
      } else {
        const pos = children.length > 0 ? children[children.length - 1].end : target.contentEnd;
        result = {
          text: insertTomlBlockAt(currentText, pos, entry.tomlBlock, nl),
          mutation: { event: entry.event, groupIndex: target.groupIndex, hookIndex: children.length, groupChanged: false },
        };
      }
    } else {
      if (mustStayInSameGroup) {
        throw new Error(`cannot restore [[hooks.${entry.event}.hooks]] between two hooks in the same group without changing hook IDs; edit the file by hand`);
      }
      const header =
        entry.tomlGroupHeader ??
        `[[hooks.${formatTomlKey(entry.event)}]]${entry.matcher ? `${nl}matcher = ${quoteToml(entry.matcher, false)}` : ""}`;
      const groupBlock = `${header}${nl}${nl}${entry.tomlBlock.trimEnd()}`;
      const targetGi = nextPeer ? Math.max(minNewGi, Math.min(entry.groupIndex ?? eventGroups.length, maxNewGi)) : undefined;
      result = insertTomlGroupBlock(currentText, eventGroups, groupBlock, targetGi, entry.event, nl);
    }
  } else {
    if (!entry.tomlBlock) {
      throw new Error(`stashed TOML hook is missing its saved TOML block`);
    }
    const isKimiBlock = parseTomlHooks(entry.tomlBlock)[0]?.style === "kimi-array-table";
    if (!isKimiBlock && hasTableArrayForEvent) {
      throw new Error(`cannot restore [[hooks.${entry.event}]] because ${entry.event} is now declared as an inline array under [hooks]; edit the file by hand`);
    }
    if (isKimiBlock) {
      const kimiHooks = layout.hooks.filter((h) => h.style === "kimi-array-table");
      const minKi = prevPeer ? prevPeer.groupIndex + 1 : 0;
      const maxKi = nextPeer ? nextPeer.groupIndex : kimiHooks.length;
      const targetKi = nextPeer ? Math.max(minKi, Math.min(entry.groupIndex ?? kimiHooks.length, maxKi)) : kimiHooks.length;
      if (targetKi < kimiHooks.length) {
        result = {
          text: insertTomlBlockAt(currentText, leadingCommentStart(currentText, kimiHooks[targetKi].blockStart), entry.tomlBlock, nl),
          mutation: { event: entry.event, groupIndex: targetKi, hookIndex: 0, groupChanged: true },
        };
      } else {
        result = {
          text: appendTomlText(currentText, entry.tomlBlock),
          mutation: { event: entry.event, groupIndex: kimiHooks.length, hookIndex: 0, groupChanged: true },
        };
      }
    } else {
      const { minNewGi, maxNewGi, mustStayInSameGroup } = tomlEventGroupBounds(eventGroups, prevPeer, nextPeer);
      if (mustStayInSameGroup) {
        throw new Error(`cannot restore [[hooks.${entry.event}]] between two hooks in the same group without changing hook IDs; edit the file by hand`);
      }
      const targetGi = nextPeer ? Math.max(minNewGi, Math.min(entry.groupIndex ?? eventGroups.length, maxNewGi)) : undefined;
      result = insertTomlGroupBlock(currentText, eventGroups, entry.tomlBlock, targetGi, entry.event, nl);
    }
  }

  return { text: validateTomlResult(result.text, entry.event), mutation: result.mutation };
}

// Standalone parseable TOML text for a stashed TOML hook, used when reading its source or HTTP headers.
export function stashedTomlHookText(entry: StashedTomlHookReinsert): string | null {
  const mode = entry.tomlSplice ?? "block";
  if (mode === "inline-array" && entry.tomlInlineItem) {
    const header =
      entry.tomlGroupHeader ??
      `[[hooks.${formatTomlKey(entry.event)}]]${entry.matcher ? `\nmatcher = ${quoteToml(entry.matcher, false)}` : ""}`;
    return `${header.trimEnd()}\nhooks = [${entry.tomlInlineItem}]\n`;
  }
  if (mode === "table-array" && entry.tomlInlineItem) {
    const groupLiteral = entry.removedGroup && entry.tomlBlock
      ? entry.tomlBlock
      : `{ ${entry.matcher ? `matcher = ${quoteToml(entry.matcher, false)}, ` : ""}hooks = [${entry.tomlInlineItem}] }`;
    return `[hooks]\n${formatTomlKey(entry.event)} = [${groupLiteral}]\n`;
  }
  if (entry.tomlBlock) {
    return `${entry.tomlBlock.trimEnd()}\n`;
  }
  return null;
}

function readBlockFields(body: string): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  let lex: Lex = { quote: null, depth: 0 };
  for (let start = 0; start <= body.length; ) {
    const lineEnd = body.indexOf("\n", start);
    const line = body.slice(start, lineEnd < 0 ? body.length : lineEnd);
    if (!inValue(lex)) {
      const found = assignmentStart.exec(line);
      if (found) {
        const key = keyName(found[2]);
        if (key !== null) {
          const value = parseTomlValueAt(body, start + found[0].length);
          if (value !== undefined) out[key] = value;
        }
      }
    }
    lex = lexAfter(line, lex);
    if (lineEnd < 0) break;
    start = lineEnd + 1;
  }
  return out;
}
