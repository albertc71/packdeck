// Reads the value of one front matter key - the hooks or tool servers a command, subagent or skill declares - in the
// plain block forms of YAML only: nested mappings and dash lists, quoted and plain words, numbers, true, false and
// null, and a JSON value on one line. Anchors, aliases, tags, merge keys, multi-line text, tabs and anything else an
// agent's YAML reader could read differently make it null, so a declaration Packdeck cannot read is never written.

class Unreadable extends Error {}

// The stop check of the read in progress, run every 1024 lines the reader looks at, including those it passes over, so a
// stop asked for during a long front matter ends the read. The read is synchronous, so one read never sees another's.
let stopCheck: () => void = () => {};
let looked = 0;
const look = () => {
  if (++looked % 1024 === 0) stopCheck();
};

// How deep a declaration's lists and maps may nest. Declarations Packdeck writes nest a few levels; one nested deeper
// is refused where it is judged, and the block reader below reads no deeper, so reading, hashing and comparing a
// declaration, all of which walk it, never run out of stack. A JSON value on one line is read by JSON.parse, which does
// not recurse, and is left to the judging.
export const DEEPEST = 64;
// How many values one list or map may hold. A declaration Packdeck writes holds a handful; one past this is refused like
// a too-deep one, so every later pass over a declaration is bounded by this and DEEPEST.
export const WIDEST = 1024;

// What the block reader puts in place of a list or map that sits deeper than DEEPEST: its lines are passed over unread,
// so the declaration holding it is refused on its own while the declarations beside it are read as usual.
export const TOO_DEEP: object = Object.freeze({});

// Whether value nests deeper than DEEPEST, holds a list or map of more than WIDEST values, or holds what the block
// reader passed over as too deep, found without recursion so a deep value cannot overflow the check itself. Each frame
// holds one list or map and how far through it the walk is, so no more than DEEPEST frames ever wait and a list's items
// are looked at in place. checkpoint runs every 1024 values, and once more when a list or map is found too wide, since
// listing the keys of one is a single step it cannot interrupt.
export function beyondLimits(value: unknown, checkpoint: () => void = () => {}, limit = DEEPEST, width = WIDEST): boolean {
  if (value === TOO_DEEP) return true;
  if (!value || typeof value !== "object") return false;
  const open = (container: object) => ({ container, keys: Array.isArray(container) ? null : Object.keys(container), at: 0 });
  const frames = [open(value)];
  let seen = 0;
  while (frames.length > 0) {
    const frame = frames[frames.length - 1];
    const size = frame.keys ? frame.keys.length : (frame.container as unknown[]).length;
    if (size > width) {
      checkpoint();
      return true;
    }
    if (frame.at === size) {
      frames.pop();
      continue;
    }
    const at = frame.at++;
    const item = frame.keys ? (frame.container as Record<string, unknown>)[frame.keys[at]] : (frame.container as unknown[])[at];
    if (++seen % 1024 === 0) checkpoint();
    if (item === TOO_DEEP) return true;
    if (!item || typeof item !== "object") continue;
    if (frames.length >= limit) return true;
    frames.push(open(item));
  }
  return false;
}

interface Line {
  indent: number;
  text: string;
}

const KEY = /^(?:([A-Za-z0-9_.$-]+)|"([^"\\]*)"|'([^']*)')[ \t]*:(?:[ \t]+(.*))?$/;

function scalar(raw: string): unknown {
  const text = raw.trim();
  if (text === "") return null;
  if (text.startsWith('"')) {
    try {
      const value = JSON.parse(text) as unknown;
      if (typeof value === "string") return value;
    } catch {
      // Falls through to the refusal below.
    }
    throw new Unreadable();
  }
  if (text.startsWith("'")) {
    if (!/^'(?:[^']|'')*'$/.test(text)) throw new Unreadable();
    return text.slice(1, -1).replaceAll("''", "'");
  }
  if (text.startsWith("{") || text.startsWith("[")) {
    try {
      return JSON.parse(text) as unknown;
    } catch {
      throw new Unreadable();
    }
  }
  // A plain word: a comment after it ends it; a character that starts another YAML form is refused.
  const plain = text.replace(/[ \t]+#.*$/, "");
  if (/^[&*!|>%@`#,?:-]/.test(plain) && !/^-?\d/.test(plain)) throw new Unreadable();
  if (/: |:$|[ \t]#/.test(plain)) throw new Unreadable();
  if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(plain)) return Number(plain);
  if (plain === "true") return true;
  if (plain === "false") return false;
  if (plain === "null" || plain === "~") return null;
  return plain;
}

// depth counts the lists and maps the reader is inside; a list or map past DEEPEST is passed over as TOO_DEEP, up to
// the line where it would have ended.
function parseBlock(lines: Line[], start: number, parentIndent: number, depth: number): { value: unknown; next: number } {
  if (start >= lines.length || lines[start].indent <= parentIndent) return { value: null, next: start };
  const indent = lines[start].indent;
  if (lines[start].text === "-" || lines[start].text.startsWith("- ")) return parseList(lines, start, indent, depth);
  return parseMap(lines, start, indent, parentIndent, depth);
}

function parseMap(lines: Line[], start: number, indent: number, parentIndent: number, depth: number): { value: unknown; next: number } {
  if (depth > DEEPEST) {
    let end = start;
    while (end < lines.length && lines[end].indent >= indent) {
      look();
      end++;
    }
    return { value: TOO_DEEP, next: end };
  }
  const map: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  let at = start;
  while (at < lines.length && lines[at].indent >= indent) {
    look();
    const line = lines[at];
    if (line.indent !== indent) throw new Unreadable();
    const match = KEY.exec(line.text);
    if (!match) throw new Unreadable();
    const key = match[1] ?? match[2] ?? match[3];
    if (key === "<<" || Object.prototype.hasOwnProperty.call(map, key)) throw new Unreadable();
    const rest = match[4]?.replace(/^#.*$/, "") ?? "";
    if (rest.trim() !== "") {
      map[key] = scalar(rest);
      at++;
      continue;
    }
    // A list may sit at the key's own indent, as YAML allows; anything else nested sits deeper.
    const next = lines[at + 1];
    if (next && next.indent === indent && (next.text === "-" || next.text.startsWith("- ")) && indent > parentIndent) {
      const list = parseList(lines, at + 1, indent, depth + 1);
      map[key] = list.value;
      at = list.next;
      continue;
    }
    const child = parseBlock(lines, at + 1, indent, depth + 1);
    map[key] = child.value;
    at = child.next;
  }
  return { value: { ...map }, next: at };
}

function parseList(lines: Line[], start: number, indent: number, depth: number): { value: unknown; next: number } {
  if (depth > DEEPEST) {
    let end = start;
    while (end < lines.length && (lines[end].indent > indent || (lines[end].indent === indent && (lines[end].text === "-" || lines[end].text.startsWith("- "))))) {
      look();
      end++;
    }
    return { value: TOO_DEEP, next: end };
  }
  const list: unknown[] = [];
  let at = start;
  while (at < lines.length && lines[at].indent === indent && (lines[at].text === "-" || lines[at].text.startsWith("- "))) {
    look();
    const rest = lines[at].text.slice(1);
    const content = rest.trimStart();
    if (content === "" || content.startsWith("#")) {
      const child = parseBlock(lines, at + 1, indent, depth + 1);
      list.push(child.value);
      at = child.next;
      continue;
    }
    const column = indent + 1 + (rest.length - content.length);
    if (KEY.test(content)) {
      // A mapping that starts on the dash's line continues on the lines indented to its first key.
      const inner: Line[] = [{ indent: column, text: content }];
      let end = at + 1;
      while (end < lines.length && lines[end].indent >= column) {
        look();
        inner.push(lines[end++]);
      }
      const parsed = parseMap(inner, 0, column, indent, depth + 1);
      if (parsed.next !== inner.length) throw new Unreadable();
      list.push(parsed.value);
      at = end;
      continue;
    }
    if (content.startsWith("- ")) throw new Unreadable();
    list.push(scalar(content));
    at++;
  }
  if (at < lines.length && lines[at].indent > indent) throw new Unreadable();
  return { value: list, next: at };
}

// inline is what follows the key's colon on its own line; body is each line after it that belongs to the key.
export function readBlockValue(inline: string, body: string[], checkpoint: () => void = () => {}): unknown | undefined {
  stopCheck = checkpoint;
  looked = 0;
  try {
    const lines: Line[] = [];
    for (const raw of body) {
      look();
      const text = raw.replace(/\r?\n$/, "");
      if (text.trim() === "" || text.trim().startsWith("#")) continue;
      const leading = /^[ ]*/.exec(text)![0].length;
      if (/^[ ]*\t/.test(text)) throw new Unreadable();
      lines.push({ indent: leading, text: text.slice(leading).replace(/[ \t]+$/, "") });
    }
    const first = inline.replace(/^[ \t]+/, "").replace(/^#.*$/, "").trimEnd();
    if (first !== "") {
      if (lines.length > 0) throw new Unreadable();
      return scalar(first);
    }
    const parsed = parseBlock(lines, 0, -1, 0);
    if (parsed.next !== lines.length) throw new Unreadable();
    return parsed.value;
  } catch (error) {
    if (error instanceof Unreadable) return undefined;
    throw error;
  } finally {
    stopCheck = () => {};
  }
}
