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

// Formats a TOML key segment safely (bare when valid, JSON-quoted otherwise).
export function formatTomlKey(key: string): string {
  return /^[A-Za-z0-9_-]+$/.test(key) ? key : JSON.stringify(key);
}

// True when tablePath (e.g. ["subagents", "toggle"]) is defined as an inline table, dotted key,
// array-of-tables, or duplicate table header so editing [a.b] could produce invalid or conflicting TOML.
export function hasDottedTableConflict(text: string, tablePath: readonly string[]): boolean {
  if (tablePath.length === 0) return false;
  const target = tablePath.join(".");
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
      if (!isArray && current.length === tablePath.length && current.join(".") === target) {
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
export function readTomlTableBooleans(text: string, tablePath: readonly string[], strict = false): Record<string, boolean> {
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
        let cursor: unknown = parseTomlScalar(inline);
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
      tableBlockEnd: number;
      onlyKeyInTable: boolean;
    };

export interface ParsedTomlHook {
  style: "grok-event-table" | "grok-table-array" | "kimi-array-table";
  event: string;
  matcher: string;
  type: string;
  command?: string;
  args?: string[];
  url?: string;
  timeout?: number;
  failClosed?: boolean;
  enforced?: boolean;
  env?: Record<string, string>;
  headers?: Record<string, string>;
  name?: string;
  // For a hook in a group, every key of the group and every key of the hook, known to Packdeck or not, each with its
  // value or undefined where Packdeck cannot read one. A dotted key and a table under either are named by their path.
  grouped?: { group: ReadonlyMap<string, unknown>; hook: ReadonlyMap<string, unknown> };
  groupIndex: number;
  hookIndex: number;
  // Exact character span of the removable block in source text (the [[hooks]] or [[hooks.<Event>]] / [[hooks.<Event>.hooks]] block).
  blockStart: number;
  blockEnd: number;
  canSpliceBlock: boolean;
  splice?: TomlHookSplice;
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

// Parses TOML hooks in Grok Build styles ([[hooks.<Event>]] with inline hooks=[{...}] or nested [[hooks.<Event>.hooks]],
// [hooks] table event arrays, and top-level dotted hooks.<Event> = [...]) and Kimi Code style ([[hooks]]).
export function parseTomlHooks(text: string): ParsedTomlHook[] {
  const results: ParsedTomlHook[] = [];
  if (!text.trim()) return results;
  const blocks = [...tableBlocks(text)];
  const eventGroupCounts = new Map<string, number>();
  let kimiIndex = 0;

  let currentEventBlock: {
    event: string;
    matcher: string;
    enforced: boolean;
    groupIndex: number;
    hookIndex: number;
    blockStart: number;
    blockEnd: number;
    groupHeader: string;
    nestedResults: ParsedTomlHook[];
    inlineCount: number;
  } | null = null;
  // The last group of each event and that group's last hook, which any later table under either still belongs to.
  const lastGroups = new Map<string, { group: Map<string, unknown>; hook?: Map<string, unknown> }>();

  const pushTableArrayEvent = (
    event: string,
    assignStart: number,
    assignEnd: number,
    valueStart: number,
    tableBlockStart: number,
    tableBlockEnd: number,
    onlyKeyInTable: boolean,
  ): void => {
    const arrStart = skipHorizontalSpace(text, valueStart);
    const eventArrayRaw = sliceTomlBalanced(text, arrStart, "[", "]");
    if (!eventArrayRaw) return;
    const eventArrayEnd = arrStart + eventArrayRaw.length;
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
      if (!hooksProp) continue;
      const hooksArrStart = groupStart + hooksProp.valueStart;
      const hooksArrRaw = sliceTomlBalanced(text, hooksArrStart, "[", "]");
      if (!hooksArrRaw) continue;
      const hooksArrEnd = hooksArrStart + hooksArrRaw.length;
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
        const enforced = rec.enforced === true || groupEnforced ? true : rec.enforced === false ? false : undefined;
        const env = isStringRecord(rec.env) ? rec.env : undefined;
        const headers = isStringRecord(rec.headers) ? rec.headers : isStringRecord(rec.http_headers) ? rec.http_headers : undefined;
        const itemStart = hooksArrStart + iSpan.start;
        const itemEnd = hooksArrStart + iSpan.end;
        results.push({
          style: "grok-table-array",
          event,
          matcher,
          type: hookType,
          ...(command !== undefined ? { command } : {}),
          ...(args ? { args } : {}),
          ...(url !== undefined ? { url } : {}),
          ...(timeout !== undefined ? { timeout } : {}),
          ...(failClosed !== undefined ? { failClosed } : {}),
          ...(enforced !== undefined ? { enforced } : {}),
          ...(env ? { env } : {}),
          ...(headers ? { headers } : {}),
          grouped: { group: groupKeys, hook: inlineTableKeys(itemRaw) },
          groupIndex,
          hookIndex: hookIndex++,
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
            tableBlockEnd,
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
        pushTableArrayEvent(stmt.keys[1], stmt.start, stmt.end, stmt.valueStart, -1, -1, false);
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

    // [hooks] table with <Event> = [{ matcher = ..., hooks = [...] }]
    if (!isArray && segs.length === 1 && segs[0] === "hooks") {
      currentEventBlock = null;
      const stmts = statementSpans(body);
      for (const stmt of stmts) {
        if (stmt.keys.length === 1) {
          pushTableArrayEvent(
            stmt.keys[0],
            block.headerEnd + stmt.start,
            block.headerEnd + stmt.end,
            block.headerEnd + stmt.valueStart,
            block.start,
            block.end,
            stmts.length === 1,
          );
        }
      }
      continue;
    }

    // Kimi Code style: [[hooks]] with event & command/url
    if (isArray && segs.length === 1 && segs[0] === "hooks") {
      currentEventBlock = null;
      const event = typeof fields.event === "string" ? fields.event : "PreToolUse";
      const matcher = typeof fields.matcher === "string" ? fields.matcher : "";
      const command = typeof fields.command === "string" ? fields.command : undefined;
      const url = typeof fields.url === "string" ? fields.url : undefined;
      if (!command && !url) continue;
      const hookType = typeof fields.type === "string" ? fields.type : url ? "http" : "command";
      const args = Array.isArray(fields.args) ? fields.args.filter((v): v is string => typeof v === "string") : undefined;
      const timeout = typeof fields.timeout === "number" ? fields.timeout : undefined;
      const failClosed = typeof fields.failClosed === "boolean" ? fields.failClosed : typeof fields.fail_closed === "boolean" ? fields.fail_closed : undefined;
      const enforced = typeof fields.enforced === "boolean" ? fields.enforced : typeof fields.policy === "boolean" ? fields.policy : undefined;
      const env = isStringRecord(fields.env) ? fields.env : undefined;
      const headers = isStringRecord(fields.headers) ? fields.headers : isStringRecord(fields.http_headers) ? fields.http_headers : undefined;
      const name = typeof fields.name === "string" ? fields.name : undefined;
      results.push({
        style: "kimi-array-table",
        event,
        matcher,
        type: hookType,
        ...(command !== undefined ? { command } : {}),
        ...(args ? { args } : {}),
        ...(url !== undefined ? { url } : {}),
        ...(timeout !== undefined ? { timeout } : {}),
        ...(failClosed !== undefined ? { failClosed } : {}),
        ...(enforced !== undefined ? { enforced } : {}),
        ...(env ? { env } : {}),
        ...(headers ? { headers } : {}),
        ...(name ? { name } : {}),
        groupIndex: kimiIndex,
        hookIndex: 0,
        blockStart: block.start,
        blockEnd: block.end,
        canSpliceBlock: true,
        splice: { kind: "block", start: block.start, end: block.end },
      });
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
      const rawGroupHeader = text.slice(block.start, block.end).trimEnd();
      currentEventBlock = {
        event,
        matcher,
        enforced: blockEnforced,
        groupIndex,
        hookIndex: 0,
        blockStart: block.start,
        blockEnd: block.end,
        groupHeader: rawGroupHeader,
        nestedResults: [],
        inlineCount: 0,
      };
      const group = tableKeys(body);
      lastGroups.set(event, { group });
      if (Array.isArray(fields.hooks)) {
        const hooksSpan = blockHooksArraySpan(text, block.headerEnd, body);
        const rawItems = hooksSpan ? tomlArrayElementSpans(text.slice(hooksSpan.start, hooksSpan.end)) : [];
        const groupHeaderWithoutHooks = stripHooksAssignmentFromBlock(text, block);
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
          const enforced = rec.enforced === true || blockEnforced ? true : rec.enforced === false ? false : undefined;
          const env = isStringRecord(rec.env) ? rec.env : undefined;
          const headers = isStringRecord(rec.headers) ? rec.headers : isStringRecord(rec.http_headers) ? rec.http_headers : undefined;
          currentEventBlock.inlineCount += 1;
          results.push({
            style: "grok-event-table",
            event,
            matcher,
            type: hookType,
            ...(command !== undefined ? { command } : {}),
            ...(args ? { args } : {}),
            ...(url !== undefined ? { url } : {}),
            ...(timeout !== undefined ? { timeout } : {}),
            ...(failClosed !== undefined ? { failClosed } : {}),
            ...(enforced !== undefined ? { enforced } : {}),
            ...(env ? { env } : {}),
            ...(headers ? { headers } : {}),
            grouped: { group, hook: inlineTableKeys(itemRaw) },
            groupIndex,
            hookIndex: currentEventBlock.hookIndex++,
            blockStart: block.start,
            blockEnd: block.end,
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
                    groupEnd: block.end,
                    groupHeader: groupHeaderWithoutHooks,
                    onlyItemInArray,
                  },
                }
              : {}),
          });
        }
      } else if (typeof fields.command === "string" || typeof fields.url === "string") {
        // Direct command/url on [[hooks.<Event>]]
        const command = typeof fields.command === "string" ? fields.command : undefined;
        const url = typeof fields.url === "string" ? fields.url : undefined;
        const hookType = typeof fields.type === "string" ? fields.type : url ? "http" : "command";
        const args = Array.isArray(fields.args) ? fields.args.filter((v): v is string => typeof v === "string") : undefined;
        const timeout = typeof fields.timeout === "number" ? fields.timeout : undefined;
        const failClosed = typeof fields.failClosed === "boolean" ? fields.failClosed : typeof fields.fail_closed === "boolean" ? fields.fail_closed : undefined;
        const enforced = typeof fields.enforced === "boolean" ? fields.enforced : undefined;
        const env = isStringRecord(fields.env) ? fields.env : undefined;
        const headers = isStringRecord(fields.headers) ? fields.headers : isStringRecord(fields.http_headers) ? fields.http_headers : undefined;
        results.push({
          style: "grok-event-table",
          event,
          matcher,
          type: hookType,
          ...(command !== undefined ? { command } : {}),
          ...(args ? { args } : {}),
          ...(url !== undefined ? { url } : {}),
          ...(timeout !== undefined ? { timeout } : {}),
          ...(failClosed !== undefined ? { failClosed } : {}),
          ...(enforced !== undefined ? { enforced } : {}),
          ...(env ? { env } : {}),
          ...(headers ? { headers } : {}),
          groupIndex,
          hookIndex: currentEventBlock.hookIndex++,
          blockStart: block.start,
          blockEnd: block.end,
          canSpliceBlock: true,
          splice: { kind: "block", start: block.start, end: block.end },
        });
      }
      continue;
    }

    // Nested Grok style: [[hooks.<Event>.hooks]]
    if (isArray && segs.length === 3 && segs[0] === "hooks" && segs[2] === "hooks") {
      const event = segs[1];
      const parentMatch = currentEventBlock && currentEventBlock.event === event ? currentEventBlock : null;
      const matcher = typeof fields.matcher === "string" ? fields.matcher : (parentMatch?.matcher ?? "");
      const groupIndex = parentMatch ? parentMatch.groupIndex : (eventGroupCounts.get(event) ?? 0);
      const hookIndex = parentMatch ? parentMatch.hookIndex++ : 0;
      const last = lastGroups.get(event);
      const hook = tableKeys(body);
      if (last) last.hook = hook;
      const command = typeof fields.command === "string" ? fields.command : undefined;
      const url = typeof fields.url === "string" ? fields.url : undefined;
      if (!command && !url) continue;
      const hookType = typeof fields.type === "string" ? fields.type : url ? "http" : "command";
      const args = Array.isArray(fields.args) ? fields.args.filter((v): v is string => typeof v === "string") : undefined;
      const timeout = typeof fields.timeout === "number" ? fields.timeout : undefined;
      const failClosed = typeof fields.failClosed === "boolean" ? fields.failClosed : typeof fields.fail_closed === "boolean" ? fields.fail_closed : undefined;
      const enforced = fields.enforced === true || parentMatch?.enforced === true ? true : fields.enforced === false ? false : undefined;
      const env = isStringRecord(fields.env) ? fields.env : undefined;
      const headers = isStringRecord(fields.headers) ? fields.headers : isStringRecord(fields.http_headers) ? fields.http_headers : undefined;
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
        ...(enforced !== undefined ? { enforced } : {}),
        ...(env ? { env } : {}),
        ...(headers ? { headers } : {}),
        // Without parentMatch the group's matcher was not read, so what the hook runs on is not known.
        ...(last && parentMatch ? { grouped: { group: last.group, hook } } : {}),
        groupIndex,
        hookIndex,
        blockStart: block.start,
        blockEnd: block.end,
        canSpliceBlock: true,
        splice: parentMatch
          ? {
              kind: "nested-table",
              start: block.start,
              end: block.end,
              parentStart: parentMatch.blockStart,
              parentEnd: parentMatch.blockEnd,
              groupHeader: parentMatch.groupHeader,
              onlyHookInGroup: false,
            }
          : { kind: "block", start: block.start, end: block.end },
      };
      results.push(parsedHook);
      if (parentMatch) {
        parentMatch.nestedResults.push(parsedHook);
        const only = parentMatch.nestedResults.length === 1 && parentMatch.inlineCount === 0 && parentMatch.blockEnd === parsedHook.blockStart;
        for (const item of parentMatch.nestedResults) {
          if (item.splice?.kind === "nested-table") item.splice.onlyHookInGroup = only;
        }
      }
      continue;
    }

    if (segs[0] === "hooks" && segs.length > 2) {
      const last = lastGroups.get(segs[1]);
      if (segs[2] === "hooks" && segs.length > 3) last?.hook?.set(segs.slice(3).join("."), undefined);
      else last?.group.set(segs.slice(2).join("."), undefined);
    }

    // Subtable belonging directly to the preceding TOML hook block (headers, http_headers, env, etc.).
    if (!isArray && segs[0] === "hooks") {
      const last = results[results.length - 1];
      const isKimiSub = Boolean(last && segs.length >= 2 && last.style === "kimi-array-table" && last.blockEnd === block.start);
      const isGrokNestedSub = Boolean(last && segs.length >= 4 && segs[2] === "hooks" && last.style === "grok-event-table" && last.event === segs[1] && last.blockEnd === block.start);
      const isGrokGroupSub = Boolean(last && segs.length >= 3 && segs[2] !== "hooks" && last.style === "grok-event-table" && last.event === segs[1] && last.blockEnd === block.start && last.splice?.kind !== "nested-table");
      if ((isKimiSub || isGrokNestedSub || isGrokGroupSub) && last) {
        last.blockEnd = block.end;
        if (last.splice?.kind === "block" || last.splice?.kind === "nested-table") last.splice.end = block.end;
        else if (last.splice?.kind === "inline-array") last.splice.groupEnd = block.end;
        if (segs[segs.length - 1] === "headers" || segs[segs.length - 1] === "http_headers") {
          const merged: Record<string, string> = { ...(last.headers ?? {}) };
          for (const [k, v] of Object.entries(fields)) {
            if (typeof v === "string") merged[k] = v;
          }
          if (Object.keys(merged).length > 0) last.headers = merged;
        } else if (segs[segs.length - 1] === "env") {
          const merged: Record<string, string> = { ...(last.env ?? {}) };
          for (const [k, v] of Object.entries(fields)) {
            if (typeof v === "string") merged[k] = v;
          }
          if (Object.keys(merged).length > 0) last.env = merged;
        }
        continue;
      }
    }

    currentEventBlock = null;
  }

  return results;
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

function blockHooksArraySpan(text: string, headerEnd: number, body: string): { start: number; end: number } | null {
  for (const stmt of statementSpans(body)) {
    if (stmt.keys.length !== 1 || stmt.keys[0] !== "hooks") continue;
    const arrStart = skipHorizontalSpace(text, headerEnd + stmt.valueStart);
    const rawArr = sliceTomlBalanced(text, arrStart, "[", "]");
    if (rawArr) return { start: arrStart, end: arrStart + rawArr.length };
  }
  return null;
}

function stripHooksAssignmentFromBlock(text: string, block: TableBlock): string {
  const body = text.slice(block.headerEnd, block.end);
  for (const stmt of statementSpans(body)) {
    if (stmt.keys.length === 1 && stmt.keys[0] === "hooks") {
      const without = text.slice(block.start, block.headerEnd + stmt.start) + text.slice(block.headerEnd + stmt.end, block.end);
      return without.trimEnd();
    }
  }
  return text.slice(block.start, block.end).trimEnd();
}

// Removes one element from a TOML array while keeping sibling formatting, comments and line endings intact.
function removeTomlArrayElement(text: string, arrayStart: number, arrayEnd: number, itemIndex: number): { afterText: string; removedItem: string } {
  const raw = text.slice(arrayStart, arrayEnd);
  const items = tomlArrayElementSpans(raw);
  const item = items[itemIndex];
  if (!item) throw new Error(`TOML array item ${itemIndex} not found`);
  const removedItem = raw.slice(item.start, item.end);
  const lineStart = raw.lastIndexOf("\n", item.start - 1) + 1;
  const lineEndAt = raw.indexOf("\n", item.end);
  const after = raw.slice(item.end, lineEndAt < 0 ? raw.length : lineEndAt);
  const commaAt = nextComma(raw, item.end);
  let nextRaw: string;
  if (lineStart > 0 && /^[ \t]*$/.test(raw.slice(lineStart, item.start)) && /^[ \t]*,?[ \t]*(?:#[^\r\n]*)?\r?$/.test(after) && lineEndAt >= 0) {
    let rest = raw.slice(lineEndAt + 1);
    if (commaAt > lineEndAt) {
      const at = commaAt - (lineEndAt + 1);
      const lineFrom = rest.lastIndexOf("\n", at) + 1;
      const lineTo = rest.indexOf("\n", at);
      const whole = rest.slice(lineFrom, lineTo < 0 ? rest.length : lineTo);
      rest =
        /^[ \t]*,[ \t]*(?:#[^\r\n]*)?\r?$/.test(whole) && lineTo >= 0
          ? rest.slice(0, lineFrom) + (/#/.test(whole) ? `${whole.replace(/^([ \t]*),[ \t]*/, "$1")}\n` : "") + rest.slice(lineTo + 1)
          : rest.slice(0, at) + rest.slice(at + 1).replace(/^[ \t]+/, "");
    }
    const kept = /#/.test(after) ? `${raw.slice(0, item.start)}${after.replace(/^[ \t]*,?[ \t]*/, "")}\n` : raw.slice(0, lineStart);
    nextRaw = kept + rest;
  } else if (commaAt >= 0) {
    const between = raw.slice(item.end, commaAt);
    const tail = raw.slice(commaAt + 1).replace(/^[ \t]+/, "");
    nextRaw = raw.slice(0, item.start) + (between.trim() === "" ? "" : between) + tail;
  } else if (itemIndex > 0) {
    const before = items[itemIndex - 1].end;
    const sepComma = before + separatorComma(raw.slice(before, item.start));
    const kept = raw.slice(sepComma + 1, item.start);
    nextRaw = raw.slice(0, sepComma) + (kept.trim() === "" ? "" : kept) + raw.slice(item.end);
  } else {
    nextRaw = raw.slice(0, item.start) + raw.slice(item.end);
  }
  return { afterText: text.slice(0, arrayStart) + nextRaw + text.slice(arrayEnd), removedItem };
}

function insertTomlArrayElement(text: string, arrayStart: number, arrayEnd: number, itemText: string, index: number): string {
  const raw = text.slice(arrayStart, arrayEnd);
  const newline = lineEnding(text);
  const items = tomlArrayElementSpans(raw);
  const close = raw.lastIndexOf("]");
  let nextRaw: string;
  if (items.length === 0) {
    const open = raw.indexOf("[");
    if (!raw.includes("\n")) {
      nextRaw = `${raw.slice(0, open + 1)}${itemText}${raw.slice(open + 1)}`;
    } else {
      const closeLine = raw.lastIndexOf("\n", close) + 1;
      const indent = /^[ \t]*$/.test(raw.slice(closeLine, close)) ? `${raw.slice(closeLine, close)}  ` : "  ";
      nextRaw = `${raw.slice(0, closeLine)}${indent}${itemText},${newline}${raw.slice(closeLine)}`;
    }
  } else if (index >= items.length) {
    const last = items[items.length - 1];
    const lineStart = raw.lastIndexOf("\n", last.start - 1) + 1;
    const indentText = raw.slice(lineStart, last.start);
    const ownLine = lineStart > 0 && /^[ \t]*$/.test(indentText);
    const commaAt = nextComma(raw, last.end);
    const comma = commaAt >= 0;
    const closesHere = !raw.slice(last.end, close).includes("\n") || (comma && !raw.slice(commaAt, close).includes("\n"));
    if (!ownLine || closesHere) {
      nextRaw = `${raw.slice(0, last.end)}, ${itemText}${raw.slice(last.end)}`;
    } else {
      const lineEndAt = raw.indexOf("\n", comma ? commaAt : last.end);
      const eol = lineEndAt < 0 ? raw.length : lineEndAt;
      const crlf = eol > 0 && raw[eol - 1] === "\r";
      const stop = crlf ? eol - 1 : eol;
      const ending = crlf ? "\r\n" : newline;
      if (comma) {
        nextRaw = `${raw.slice(0, stop)}${ending}${indentText}${itemText},${raw.slice(stop)}`;
      } else {
        nextRaw = `${raw.slice(0, last.end)},${raw.slice(last.end, stop)}${ending}${indentText}${itemText}${raw.slice(stop)}`;
      }
    }
  } else {
    const target = items[Math.max(0, index)];
    const lineStart = raw.lastIndexOf("\n", target.start - 1) + 1;
    const indentText = raw.slice(lineStart, target.start);
    const ownLine = lineStart > 0 && /^[ \t]*$/.test(indentText);
    if (ownLine) {
      nextRaw = `${raw.slice(0, lineStart)}${indentText}${itemText},${newline}${raw.slice(lineStart)}`;
    } else {
      nextRaw = `${raw.slice(0, target.start)}${itemText}, ${raw.slice(target.start)}`;
    }
  }
  return text.slice(0, arrayStart) + nextRaw + text.slice(arrayEnd);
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

function appendTomlText(currentText: string, blockText: string): string {
  const nl = lineEnding(currentText || blockText);
  const block = blockText.trimEnd();
  if (!currentText.trim()) return `${block}${nl}`;
  const trimmed = currentText.replace(/(?:\r?\n)+$/, "");
  return `${trimmed}${nl}${nl}${block}${nl}`;
}

function insertTomlBlockAt(text: string, pos: number, blockText: string, nl: string): string {
  const block = blockText.trimEnd();
  const before = text.slice(0, pos).replace(/[ \t]+$/, "");
  const after = text.slice(pos).replace(/^(?:\r?\n)+/, "");
  const head = before.length === 0 ? "" : `${before.replace(/(?:\r?\n)+$/, "")}${nl}${nl}`;
  const tail = after.length === 0 ? nl : `${nl}${nl}${after}`;
  return `${head}${block}${tail}`;
}

export interface RemovedTomlHook {
  afterText: string;
  tomlBlock?: string;
  tomlInlineItem?: string;
  tomlGroupHeader?: string;
  tomlSplice: "block" | "inline-array" | "nested-table" | "table-array";
  removedGroup?: boolean;
  removedEvent?: boolean;
}

export function removeParsedTomlHook(beforeText: string, target: ParsedTomlHook): RemovedTomlHook {
  const splice = target.splice;
  if (!splice || splice.kind === "block") {
    const start = splice?.start ?? target.blockStart;
    const end = splice?.end ?? target.blockEnd;
    return {
      afterText: spliceOutRange(beforeText, start, end),
      tomlBlock: beforeText.slice(start, end),
      tomlSplice: "block",
    };
  }
  if (splice.kind === "inline-array") {
    const itemText = beforeText.slice(splice.itemStart, splice.itemEnd);
    if (splice.onlyItemInArray) {
      return {
        afterText: spliceOutRange(beforeText, splice.groupStart, splice.groupEnd),
        tomlBlock: beforeText.slice(splice.groupStart, splice.groupEnd),
        tomlInlineItem: itemText,
        tomlGroupHeader: splice.groupHeader,
        tomlSplice: "inline-array",
        removedGroup: true,
      };
    }
    const { afterText, removedItem } = removeTomlArrayElement(beforeText, splice.arrayStart, splice.arrayEnd, splice.itemIndex);
    return {
      afterText,
      tomlInlineItem: removedItem,
      tomlGroupHeader: splice.groupHeader,
      tomlSplice: "inline-array",
      removedGroup: false,
    };
  }
  if (splice.kind === "nested-table") {
    const childBlock = beforeText.slice(splice.start, splice.end);
    if (splice.onlyHookInGroup) {
      return {
        afterText: spliceOutRange(beforeText, splice.parentStart, splice.end),
        tomlBlock: childBlock,
        tomlGroupHeader: splice.groupHeader,
        tomlSplice: "nested-table",
        removedGroup: true,
      };
    }
    return {
      afterText: spliceOutRange(beforeText, splice.start, splice.end),
      tomlBlock: childBlock,
      tomlGroupHeader: splice.groupHeader,
      tomlSplice: "nested-table",
      removedGroup: false,
    };
  }
  const itemText = beforeText.slice(splice.itemStart, splice.itemEnd);
  if (splice.itemCount > 1) {
    const { afterText, removedItem } = removeTomlArrayElement(beforeText, splice.hooksArrayStart, splice.hooksArrayEnd, splice.itemIndex);
    return { afterText, tomlInlineItem: removedItem, tomlSplice: "table-array", removedGroup: false, removedEvent: false };
  }
  const groupText = beforeText.slice(splice.groupStart, splice.groupEnd);
  if (splice.groupCount > 1) {
    const { afterText } = removeTomlArrayElement(beforeText, splice.eventArrayStart, splice.eventArrayEnd, splice.groupIndexInEvent);
    return { afterText, tomlBlock: groupText, tomlInlineItem: itemText, tomlSplice: "table-array", removedGroup: true, removedEvent: false };
  }
  let afterText = spliceOutRange(beforeText, splice.eventAssignStart, splice.eventAssignEnd);
  if (splice.tableBlockStart >= 0 && splice.onlyKeyInTable) {
    const hooksTable = findTable(afterText, "[hooks]");
    if (hooksTable && tableIsBare(afterText, "[hooks]")) {
      afterText = spliceOutRange(afterText, hooksTable.start, hooksTable.end);
    }
  }
  return { afterText, tomlBlock: groupText, tomlInlineItem: itemText, tomlSplice: "table-array", removedGroup: true, removedEvent: true };
}

export interface StashedTomlHookReinsert {
  event: string;
  matcher: string;
  groupIndex?: number;
  hookIndex?: number;
  tomlBlock?: string;
  tomlInlineItem?: string;
  tomlGroupHeader?: string;
  tomlSplice?: "block" | "inline-array" | "nested-table" | "table-array";
  removedGroup?: boolean;
}

export function reinsertStashedTomlHook(currentText: string, entry: StashedTomlHookReinsert): string {
  const nl = lineEnding(currentText || entry.tomlBlock || entry.tomlGroupHeader || "\n");
  const mode = entry.tomlSplice ?? "block";

  if (mode === "inline-array" && entry.tomlInlineItem) {
    const blocks = [...tableBlocks(currentText)];
    const candidates: Array<{ groupIndex: number; matcher: string; header: string; arr: { start: number; end: number } }> = [];
    let eventCount = 0;
    for (const block of blocks) {
      if (!block.header.startsWith("[[")) continue;
      const inner = block.header.slice(2, -2);
      const segs = Array.from(inner.matchAll(headerKey), ([token]) => keyName(token) ?? token);
      if (segs.length !== 2 || segs[0] !== "hooks" || segs[1] !== entry.event) continue;
      const gi = eventCount++;
      const body = currentText.slice(block.headerEnd, block.end);
      const arr = blockHooksArraySpan(currentText, block.headerEnd, body);
      if (!arr) continue;
      const fields = readBlockFields(body);
      const matcher = typeof fields.matcher === "string" ? fields.matcher : "";
      const header = stripHooksAssignmentFromBlock(currentText, block);
      candidates.push({ groupIndex: gi, matcher, header, arr });
    }
    const headerMatches = (c: { matcher: string; header: string }) =>
      c.matcher === entry.matcher && (!entry.tomlGroupHeader || c.header.trim() === entry.tomlGroupHeader.trim());
    const target =
      candidates.find((c) => c.groupIndex === entry.groupIndex && headerMatches(c)) ??
      candidates.find(headerMatches);
    if (target) {
      return insertTomlArrayElement(currentText, target.arr.start, target.arr.end, entry.tomlInlineItem, entry.hookIndex ?? Number.MAX_SAFE_INTEGER);
    }
    if (entry.tomlBlock && entry.removedGroup) {
      return appendTomlText(currentText, entry.tomlBlock);
    }
    const header =
      entry.tomlGroupHeader ??
      `[[hooks.${formatTomlKey(entry.event)}]]${entry.matcher ? `${nl}matcher = ${quoteToml(entry.matcher, false)}` : ""}`;
    return appendTomlText(currentText, `${header}${nl}hooks = [${entry.tomlInlineItem}]`);
  }

  if (mode === "nested-table" && entry.tomlBlock) {
    const blocks = [...tableBlocks(currentText)];
    type GroupInfo = {
      groupIndex: number;
      matcher: string;
      header: string;
      blockEnd: number;
      children: Array<{ start: number; end: number }>;
    };
    const groups: GroupInfo[] = [];
    let eventCount = 0;
    let active: GroupInfo | null = null;
    for (const block of blocks) {
      const isArray = block.header.startsWith("[[");
      const inner = block.header.replace(/^\[+|\]+$/g, "");
      const segs = Array.from(inner.matchAll(headerKey), ([token]) => keyName(token) ?? token);
      if (isArray && segs.length === 2 && segs[0] === "hooks" && segs[1] === entry.event) {
        const gi = eventCount++;
        const body = currentText.slice(block.headerEnd, block.end);
        const hasInlineHooks = blockHooksArraySpan(currentText, block.headerEnd, body) !== null;
        if (hasInlineHooks) {
          active = null;
          continue;
        }
        const fields = readBlockFields(body);
        const matcher = typeof fields.matcher === "string" ? fields.matcher : "";
        const header = currentText.slice(block.start, block.end).trimEnd();
        active = { groupIndex: gi, matcher, header, blockEnd: block.end, children: [] };
        groups.push(active);
      } else if (isArray && segs.length === 3 && segs[0] === "hooks" && segs[1] === entry.event && segs[2] === "hooks" && active) {
        active.children.push({ start: block.start, end: block.end });
      } else if (!isArray && segs[0] === "hooks" && segs[1] === entry.event && segs[2] === "hooks" && segs.length >= 4 && active && active.children.length > 0 && active.children[active.children.length - 1].end === block.start) {
        active.children[active.children.length - 1].end = block.end;
      } else {
        active = null;
      }
    }
    const headerMatches = (g: GroupInfo) =>
      g.matcher === entry.matcher && (!entry.tomlGroupHeader || g.header.trim() === entry.tomlGroupHeader.trim());
    const target =
      groups.find((g) => g.groupIndex === entry.groupIndex && headerMatches(g)) ??
      groups.find(headerMatches);
    if (target) {
      const idx = entry.hookIndex ?? target.children.length;
      if (idx >= 0 && idx < target.children.length) {
        return insertTomlBlockAt(currentText, target.children[idx].start, entry.tomlBlock, nl);
      }
      const pos = target.children.length > 0 ? target.children[target.children.length - 1].end : target.blockEnd;
      return insertTomlBlockAt(currentText, pos, entry.tomlBlock, nl);
    }
    const header =
      entry.tomlGroupHeader ??
      `[[hooks.${formatTomlKey(entry.event)}]]${entry.matcher ? `${nl}matcher = ${quoteToml(entry.matcher, false)}` : ""}`;
    return appendTomlText(currentText, `${header}${nl}${nl}${entry.tomlBlock.trimEnd()}`);
  }

  if (mode === "table-array" && entry.tomlInlineItem) {
    const findEventArrays = (): Array<{ arrStart: number; arrEnd: number }> => {
      const found: Array<{ arrStart: number; arrEnd: number }> = [];
      const blocks = [...tableBlocks(currentText)];
      const firstStart = blocks.length > 0 ? blocks[0].start : currentText.length;
      if (firstStart > 0) {
        for (const stmt of statementSpans(currentText.slice(0, firstStart))) {
          if (stmt.keys.length === 2 && stmt.keys[0] === "hooks" && stmt.keys[1] === entry.event) {
            const s = skipHorizontalSpace(currentText, stmt.valueStart);
            const raw = sliceTomlBalanced(currentText, s, "[", "]");
            if (raw) found.push({ arrStart: s, arrEnd: s + raw.length });
          }
        }
      }
      for (const block of blocks) {
        if (block.header !== "[hooks]") continue;
        const body = currentText.slice(block.headerEnd, block.end);
        for (const stmt of statementSpans(body)) {
          if (stmt.keys.length === 1 && stmt.keys[0] === entry.event) {
            const s = skipHorizontalSpace(currentText, block.headerEnd + stmt.valueStart);
            const raw = sliceTomlBalanced(currentText, s, "[", "]");
            if (raw) found.push({ arrStart: s, arrEnd: s + raw.length });
          }
        }
      }
      return found;
    };
    const eventArrays = findEventArrays();
    const groups: Array<{ groupIndex: number; matcher: string; hooksStart: number; hooksEnd: number }> = [];
    let gi = 0;
    for (const ea of eventArrays) {
      const rawArr = currentText.slice(ea.arrStart, ea.arrEnd);
      for (const gSpan of tomlArrayElementSpans(rawArr)) {
        const gRaw = rawArr.slice(gSpan.start, gSpan.end);
        const gObj = Object.fromEntries(parseTomlInlineTable(gRaw));
        const prop = inlineTablePropertySpan(gRaw, "hooks");
        if (!prop) continue;
        const hs = ea.arrStart + gSpan.start + prop.valueStart;
        const hRaw = sliceTomlBalanced(currentText, hs, "[", "]");
        if (!hRaw) continue;
        groups.push({ groupIndex: gi++, matcher: typeof gObj.matcher === "string" ? gObj.matcher : "", hooksStart: hs, hooksEnd: hs + hRaw.length });
      }
    }
    const matchingGroup =
      groups.find((g) => g.groupIndex === entry.groupIndex && g.matcher === entry.matcher) ??
      groups.find((g) => g.matcher === entry.matcher);
    if (matchingGroup) {
      return insertTomlArrayElement(currentText, matchingGroup.hooksStart, matchingGroup.hooksEnd, entry.tomlInlineItem, entry.hookIndex ?? Number.MAX_SAFE_INTEGER);
    }
    const groupLiteral = entry.removedGroup && entry.tomlBlock
      ? entry.tomlBlock
      : `{ ${entry.matcher ? `matcher = ${quoteToml(entry.matcher, false)}, ` : ""}hooks = [${entry.tomlInlineItem}] }`;
    if (eventArrays.length > 0) {
      return insertTomlArrayElement(currentText, eventArrays[0].arrStart, eventArrays[0].arrEnd, groupLiteral, entry.groupIndex ?? Number.MAX_SAFE_INTEGER);
    }
    const hooksTable = findTable(currentText, "[hooks]");
    if (hooksTable) {
      const assign = `${formatTomlKey(entry.event)} = [${groupLiteral}]${nl}`;
      const bodyRaw = currentText.slice(hooksTable.headerEnd, hooksTable.end);
      const bodyTrimmed = bodyRaw.replace(/(?:\r?\n)+$/, "");
      const trailing = bodyRaw.slice(bodyTrimmed.length);
      const sep = bodyTrimmed.length > 0 && !bodyTrimmed.endsWith("\n") ? nl : "";
      const head = currentText.slice(0, hooksTable.headerEnd) + bodyTrimmed + sep;
      return `${head}${assign}${trailing}${currentText.slice(hooksTable.end)}`;
    }
    if (declaresAsKey(currentText, "hooks")) {
      const blocks = [...tableBlocks(currentText)];
      const insertAt = blocks.length > 0 ? blocks[0].start : currentText.length;
      const topRaw = currentText.slice(0, insertAt);
      const topTrimmed = topRaw.replace(/(?:\r?\n)+$/, "");
      const trailing = topRaw.slice(topTrimmed.length);
      const sep = topTrimmed.length > 0 ? nl : "";
      return `${topTrimmed}${sep}hooks.${formatTomlKey(entry.event)} = [${groupLiteral}]${nl}${trailing}${currentText.slice(insertAt)}`;
    }
    return appendTomlText(currentText, `[hooks]${nl}${formatTomlKey(entry.event)} = [${groupLiteral}]`);
  }

  if (!entry.tomlBlock) {
    throw new Error(`stashed TOML hook is missing its saved TOML block`);
  }
  return appendTomlText(currentText, entry.tomlBlock);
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
