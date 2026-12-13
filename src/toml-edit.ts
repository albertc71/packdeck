/**
 * Codex keeps comments in its TOML settings; a rewrite would drop them.
 */
import fs from "node:fs";
import path from "node:path";

export function upsertTable(text: string, header: string, assignments: Record<string, string> | null): string {
  const newline = lineEnding(text);
  const normalized = terminate(text, newline);
  const block = findTable(normalized, header);
  if (assignments === null) return block ? removeBlock(normalized, block) : text;
  if (!block) {
    return appendBlock(normalized, [header, ...Object.entries(assignments).map(([key, value]) => `${key} = ${value}`)], newline);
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

function removeArrayItem(raw: string, value: string): string {
  const items = arrayItems(raw);
  const at = items.findIndex((item) => item.value === value);
  if (at < 0) return raw;
  const item = items[at];
  const lineStart = raw.lastIndexOf("\n", item.start - 1) + 1;
  const lineEndAt = raw.indexOf("\n", item.end);
  const after = raw.slice(item.end, lineEndAt < 0 ? raw.length : lineEndAt);
  const commaAt = nextComma(raw, item.end);
  // A lone item on its line, with only its comma and its own comment after it, goes with its whole line. A comma that
  // follows on a later line goes with it: its whole line when it holds nothing else, otherwise the comma alone.
  if (lineStart > 0 && /^[ \t]*$/.test(raw.slice(lineStart, item.start)) && /^[ \t]*,?[ \t]*(?:#[^\r\n]*)?\r?$/.test(after) && lineEndAt >= 0) {
    let rest = raw.slice(lineEndAt + 1);
    if (commaAt > lineEndAt) {
      const at = commaAt - (lineEndAt + 1);
      const lineFrom = rest.lastIndexOf("\n", at) + 1;
      const lineTo = rest.indexOf("\n", at);
      const whole = rest.slice(lineFrom, lineTo < 0 ? rest.length : lineTo);
      // A comma-only line goes with the comma; a comment on it stays on a line of its own.
      rest =
        /^[ \t]*,[ \t]*(?:#[^\r\n]*)?\r?$/.test(whole) && lineTo >= 0
          ? rest.slice(0, lineFrom) + (/#/.test(whole) ? `${whole.replace(/^([ \t]*),[ \t]*/, "$1")}\n` : "") + rest.slice(lineTo + 1)
          : rest.slice(0, at) + rest.slice(at + 1).replace(/^[ \t]+/, "");
    }
    // A comment beside the item, whoever wrote it, stays on a line of its own.
    const kept = /#/.test(after) ? `${raw.slice(0, item.start)}${after.replace(/^[ \t]*,?[ \t]*/, "")}\n` : raw.slice(0, lineStart);
    return kept + rest;
  }
  if (commaAt >= 0) {
    const between = raw.slice(item.end, commaAt);
    const after = raw.slice(commaAt + 1).replace(/^[ \t]+/, "");
    return raw.slice(0, item.start) + (between.trim() === "" ? "" : between) + after;
  }
  if (at > 0) {
    // Only the comma that separated it from the item before goes; a comment between the two stays.
    const before = items[at - 1].end;
    const commaAt = before + separatorComma(raw.slice(before, item.start));
    const kept = raw.slice(commaAt + 1, item.start);
    return raw.slice(0, commaAt) + (kept.trim() === "" ? "" : kept) + raw.slice(item.end);
  }
  return raw.slice(0, item.start) + raw.slice(item.end);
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

function appendArrayItem(raw: string, spelling: string, newline: string): string {
  const items = arrayItems(raw);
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
  const assignment = findAssignment(body, key);
  if (!assignment) return `${key} = ${value}${newline}` + body;
  return body.slice(0, assignment.start) + `${assignment.indent}${key} = ${value}` + body.slice(assignment.end);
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
type MultilineQuote = keyof typeof multilineEnd | null;

// A line is part of a value, not a table header or a key, while a multiline string or an array is still open.
type Lex = { quote: MultilineQuote; depth: number };

function inValue({ quote, depth }: Lex): boolean {
  return quote !== null || depth > 0;
}

function lexAfter(line: string, lex: Lex): Lex {
  let { quote, depth } = lex;
  while (line.length > 0) {
    const token = (quote ? multilineEnd[quote] : valueToken).exec(line);
    if (!token || token[0] === "#") break;
    line = line.slice(token.index + token[0].length);
    if (quote) {
      if (!token[0].startsWith("\\")) quote = null;
    } else if (token[0] === '"""' || token[0] === "'''") {
      quote = token[0];
    } else if (token[0] === "[" || token[0] === "{") {
      depth += 1;
    } else if (token[0] === "]" || token[0] === "}") {
      depth = Math.max(0, depth - 1);
    }
  }
  return { quote, depth };
}

type TableBlock = { header: string; start: number; headerEnd: number; end: number };

function* tableBlocks(text: string): IterableIterator<TableBlock> {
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

function findTable(text: string, header: string): TableBlock | null {
  for (const block of tableBlocks(text)) {
    if (block.header === header) return block;
  }
  return null;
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
function findAssignment(body: string, key: string): { start: number; end: number; indent: string; raw: string } | null {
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

// Every table header and key assignment outside multiline values, for a reader that must refuse whatever it does not
// recognise. keys is null for a line that is neither, and valueStart indexes the text.
export function* tomlStatements(text: string): IterableIterator<{ header: string } | { keys: string[] | null; valueStart: number }> {
  let lex: Lex = { quote: null, depth: 0 };
  let start = 0;
  for (const line of text.split("\n")) {
    if (!inValue(lex)) {
      const header = normalizedHeader(line);
      if (header !== null) yield { header };
      else if (!/^\uFEFF?[ \t]*(?:#[^\r]*)?\r?$/.test(line)) {
        const found = keyLine.exec(line);
        const keys = found ? Array.from(found[1].matchAll(headerKey), ([key]) => keyName(key)) : null;
        yield { keys: keys?.every((key) => key !== null) ? keys : null, valueStart: start + (found?.[0].length ?? 0) };
        lex = lexAfter(line, lex);
      }
    }
    else lex = lexAfter(line, lex);
    start += line.length + 1;
  }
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

type SkillConfigBlock = { start: number; headerEnd: number; end: number; path?: string; enabled?: { value: string; start: number } };

function findSkillConfig(text: string, skillPath: string): SkillConfigBlock | null {
  const unverified = () => new CodexSkillConfigError("the Codex skills configuration could not be checked for this file");
  const keys = (dotted: string) => Array.from(dotted.matchAll(headerKey), ([key]) => {
    try { return unquote(key); } catch { throw unverified(); }
  });
  let match: SkillConfigBlock | null = null;
  let block: SkillConfigBlock | undefined;
  let table: string[] = [];
  const finish = (end: number) => {
    if (!block) return;
    if (block.path === undefined) throw unverified();
    if (pathsEqual(block.path, skillPath)) {
      if (match) throw new CodexSkillConfigError("more than one Codex setting names this skill file");
      match = { ...block, end };
    }
  };
  for (const { line, start, end } of statementLines(text)) {
    const header = headerLine.exec(line);
    if (header) {
      finish(start);
      block = undefined;
      table = keys(header[1] ?? header[2]);
      if (table[0] === "skills" && table[1] === "config") {
        if (!header[1] || table.length !== 2) throw unverified();
        block = { start, headerEnd: end, end: text.length };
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
  return match;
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

function quoteToml(value: string, preferLiteral = true): string {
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
