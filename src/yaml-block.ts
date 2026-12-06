// Reads the value of one front matter key - the hooks or tool servers a command, subagent or skill declares - in the
// plain block forms of YAML only: nested mappings and dash lists, quoted and plain words, numbers, true, false and
// null, and a JSON value on one line. Anchors, aliases, tags, merge keys, multi-line text, tabs and anything else an
// agent's YAML reader could read differently make it null, so a declaration Packdeck cannot read is never written.

class Unreadable extends Error {}

// How deep a declaration's lists and maps may nest. Declarations Packdeck writes nest a few levels; a value nested
// deeper is unreadable, so reading, hashing and comparing it, all of which walk it, never run out of stack.
export const DEEPEST = 64;

// Whether value nests deeper than DEEPEST, found without recursion so a deep value cannot overflow the check itself.
export function deeperThan(value: unknown, limit = DEEPEST): boolean {
  const pending: { value: unknown; depth: number }[] = [{ value, depth: 0 }];
  while (pending.length > 0) {
    const { value: item, depth } = pending.pop()!;
    if (!item || typeof item !== "object") continue;
    if (depth >= limit) return true;
    for (const child of Object.values(item)) pending.push({ value: child, depth: depth + 1 });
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

function parseBlock(lines: Line[], start: number, parentIndent: number): { value: unknown; next: number } {
  if (start >= lines.length || lines[start].indent <= parentIndent) return { value: null, next: start };
  const indent = lines[start].indent;
  if (lines[start].text === "-" || lines[start].text.startsWith("- ")) return parseList(lines, start, indent);
  return parseMap(lines, start, indent, parentIndent);
}

function parseMap(lines: Line[], start: number, indent: number, parentIndent: number): { value: unknown; next: number } {
  const map: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  let at = start;
  while (at < lines.length && lines[at].indent >= indent) {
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
      const list = parseList(lines, at + 1, indent);
      map[key] = list.value;
      at = list.next;
      continue;
    }
    const child = parseBlock(lines, at + 1, indent);
    map[key] = child.value;
    at = child.next;
  }
  return { value: { ...map }, next: at };
}

function parseList(lines: Line[], start: number, indent: number): { value: unknown; next: number } {
  const list: unknown[] = [];
  let at = start;
  while (at < lines.length && lines[at].indent === indent && (lines[at].text === "-" || lines[at].text.startsWith("- "))) {
    const rest = lines[at].text.slice(1);
    const content = rest.trimStart();
    if (content === "" || content.startsWith("#")) {
      const child = parseBlock(lines, at + 1, indent);
      list.push(child.value);
      at = child.next;
      continue;
    }
    const column = indent + 1 + (rest.length - content.length);
    if (KEY.test(content)) {
      // A mapping that starts on the dash's line continues on the lines indented to its first key.
      const inner: Line[] = [{ indent: column, text: content }];
      let end = at + 1;
      while (end < lines.length && lines[end].indent >= column) inner.push(lines[end++]);
      const parsed = parseMap(inner, 0, column, indent);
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

function shallow(value: unknown): unknown {
  if (deeperThan(value)) throw new Unreadable();
  return value;
}

// inline is what follows the key's colon on its own line; body is each line after it that belongs to the key.
export function readBlockValue(inline: string, body: string[]): unknown | undefined {
  try {
    const lines: Line[] = [];
    for (const raw of body) {
      const text = raw.replace(/\r?\n$/, "");
      if (text.trim() === "" || text.trim().startsWith("#")) continue;
      const leading = /^[ ]*/.exec(text)![0].length;
      if (/^[ ]*\t/.test(text)) throw new Unreadable();
      lines.push({ indent: leading, text: text.slice(leading).replace(/[ \t]+$/, "") });
    }
    // Each level the block reader goes into sits at an indent of its own, so few indents keep its recursion shallow.
    if (new Set(lines.map((line) => line.indent)).size > DEEPEST) throw new Unreadable();
    const first = inline.replace(/^[ \t]+/, "").replace(/^#.*$/, "").trimEnd();
    if (first !== "") {
      if (lines.length > 0) throw new Unreadable();
      return shallow(scalar(first));
    }
    const parsed = parseBlock(lines, 0, -1);
    if (parsed.next !== lines.length) throw new Unreadable();
    return shallow(parsed.value);
  } catch (error) {
    if (error instanceof Unreadable) return undefined;
    throw error;
  }
}
