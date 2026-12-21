export interface FrontMatterField {
  value: string;
  line: number;
  list: string[] | null;
  // False for lists, mappings, numbers, true/false, null, anchors, aliases and tags: YAML values that are not a
  // plain string.
  text: boolean;
  // A quoted value that is not one valid, closed YAML quoted scalar, or a plain value YAML readers refuse.
  malformed: boolean;
  // The key appears more than once; YAML readers disagree on which value wins.
  repeated: boolean;
}

export interface FrontMatter {
  present: boolean;
  fields: Map<string, FrontMatterField>;
  // Line numbers of top-level lines that are not a key, a comment or a continuation.
  malformed: number[];
  // Line number of the closing --- or ..., so the body starts on the next line; 0 without front matter.
  end: number;
}

// Skill discovery and front matter parsing read at most this much of a SKILL.md. The scanner reads each file
// whole within its own per-file limit and blocks a SKILL.md larger than this.
export const SKILL_MD_BYTES = 256 * 1024;

// A plain (unquoted) value YAML readers refuse: one starting with a reserved or flow indicator, or with - ? or :
// before a space, and one holding a colon before a space or at its end.
const PLAIN_INVALID = /^(?:[,\]}@`%|>]|[-?:](?:\s|$))|:(?:\s|$)/;

const NOT_A_STRING =/^(?:true|false|null|~|[-+]?(?:\d[\d_]*(?:\.\d*)?|\.\d+)(?:e[-+]?\d+)?|0x[0-9a-f]+|0o[0-7]+|[-+]?\.inf|\.nan)$/i;

// Removes a trailing YAML comment: a # that starts the value or follows whitespace, outside quotes.
function withoutComment(raw: string): string {
  if (raw.startsWith("#")) return "";
  const quote = raw[0];
  if (quote === '"' || quote === "'") {
    let at = 1;
    while (at < raw.length) {
      if (quote === '"' && raw[at] === "\\") at += 2;
      else if (raw[at] === quote && quote === "'" && raw[at + 1] === "'") at += 2;
      else if (raw[at] === quote) break;
      else at++;
    }
    const rest = raw.slice(at + 1);
    return /^\s*(?:#.*)?$/.test(rest) ? raw.slice(0, at + 1) : raw;
  }
  const comment = /\s#/.exec(raw);
  return (comment ? raw.slice(0, comment.index) : raw).trimEnd();
}

// YAML 1.2 double-quoted escapes; these differ from JSON's (\x, \U, \e, \N, \_, \L, \P, \0, \a, \v, escaped space and tab).
const ESCAPES: Record<string, string> = {
  "0": String.fromCharCode(0),
  a: String.fromCharCode(7),
  b: "\b",
  t: "\t",
  "\t": "\t",
  n: "\n",
  v: "\v",
  f: "\f",
  r: "\r",
  e: String.fromCharCode(0x1b),
  " ": " ",
  '"': '"',
  "/": "/",
  "\\": "\\",
  N: String.fromCharCode(0x85),
  _: String.fromCharCode(0xa0),
  L: String.fromCharCode(0x2028),
  P: String.fromCharCode(0x2029),
};
const HEX_DIGITS: Record<string, number> = { x: 2, u: 4, U: 8 };

// Checks and decodes a whole YAML quoted scalar in one pass, so what is accepted is exactly what is decoded.
// Null when it is not one closed scalar: an unknown escape, a bare quote inside, or text after the closing quote.
function quotedScalar(text: string): string | null {
  const quote = text[0];
  if (quote !== '"' && quote !== "'") return null;
  let value = "";
  for (let at = 1; at < text.length; at++) {
    const char = text[at];
    if (char === quote) {
      if (quote === "'" && text[at + 1] === "'") {
        value += "'";
        at++;
        continue;
      }
      return at === text.length - 1 ? value : null;
    }
    if (quote === '"' && char === "\\") {
      const code = text[++at] ?? "";
      const digits = HEX_DIGITS[code];
      if (digits) {
        const hex = text.slice(at + 1, at + 1 + digits);
        if (hex.length !== digits || !/^[0-9a-fA-F]+$/.test(hex) || parseInt(hex, 16) > 0x10ffff) return null;
        value += String.fromCodePoint(parseInt(hex, 16));
        at += digits;
      } else if (Object.hasOwn(ESCAPES, code)) value += ESCAPES[code];
      else return null;
      continue;
    }
    value += char;
  }
  return null;
}

function unquote(value: string): string {
  return /^["']/.test(value) ? quotedScalar(value) ?? value : value;
}

type Decoded = Pick<FrontMatterField, "value" | "list" | "text"> & { malformed?: boolean };

// A YAML block scalar header: | or >, then a chomping indicator (+ or -) and an indentation indicator (1 to 9) in
// either order, each optional, then an optional comment after whitespace.
const BLOCK_HEADER = /^([|>])(?:([+-])([1-9])?|([1-9])([+-])?)?(?:[ \t]+#.*)?[ \t]*$/;

// Decodes a top-level block scalar the way YAML does, so the length checked is the length an agent reads: the
// content indentation is removed (and only it), > folds line breaks between ordinary lines, and the chomping
// indicator decides the final line breaks. Null when the lines cannot form that scalar.
function blockScalar(literal: boolean, chomp: string, indicator: number, continuation: string[]): string | null {
  const spaces = (line: string) => /^ */.exec(line)![0].length;
  // YAML counts a line as empty only when it holds nothing but up to the content indentation in spaces; any other
  // character past that, a space or tab included, is content.
  const emptyAt = (line: string, indent: number) => /^ *$/.test(line) && line.length <= indent;
  let indent = indicator;
  if (!indent) {
    const first = continuation.find((line) => !/^ *$/.test(line));
    indent = first ? spaces(first) : 1;
    if (indent < 1) return null;
    // A leading empty line indented past the first content line is an error in YAML.
    for (const line of continuation) {
      if (!/^ *$/.test(line)) break;
      if (line.length > indent) return null;
    }
  }
  const lines: string[] = [];
  const empty: boolean[] = [];
  for (const [at, line] of continuation.entries()) {
    if (emptyAt(line, indent)) {
      lines.push("");
      empty.push(true);
    } else if (spaces(line) < indent) {
      // A comment indented less than the content ends the value, and only comments and empty lines may follow it;
      // a # line at the content's indentation is text.
      if (/^\s*#/.test(line) && continuation.slice(at).every((rest) => /^\s*(?:#.*)?$/.test(rest))) break;
      return null;
    } else {
      lines.push(line.slice(indent));
      empty.push(false);
    }
  }
  let end = lines.length;
  while (end > 0 && empty[end - 1]) end--;
  const trailing = lines.length - end;
  const content = lines.slice(0, end);
  let body = "";
  if (literal) body = content.join("\n");
  else {
    let previous: string | null = null;
    let between = 0;
    content.forEach((line, at) => {
      if (empty[at]) {
        if (previous === null) body += "\n";
        else between++;
        return;
      }
      // Line breaks next to a more-indented line are kept; between two ordinary lines one becomes a space, and
      // each empty line between them becomes a line break.
      if (previous !== null) body += /^[ \t]/.test(line) || /^[ \t]/.test(previous) ? "\n".repeat(between + 1) : between ? "\n".repeat(between) : " ";
      body += line;
      previous = line;
      between = 0;
    });
  }
  if (chomp === "-" || content.length === 0) return chomp === "+" ? "\n".repeat(trailing) : body;
  return chomp === "+" ? body + "\n".repeat(trailing + 1) : body + "\n";
}

function decode(raw: string, continuation: string[]): Decoded {
  const block = BLOCK_HEADER.exec(raw);
  if (block) {
    const value = blockScalar(block[1] === "|", block[2] ?? block[5] ?? "", Number(block[3] ?? block[4] ?? 0), continuation);
    return { value: value ?? [raw, ...continuation].join("\n"), list: null, text: true, malformed: value === null };
  }
  const value = withoutComment(raw);
  const rest = continuation.filter((line) => line.trim() && !/^\s*#/.test(line));
  if (!value && rest.length > 0) {
    if (rest.every((line) => /^\s*-(?:\s|$)/.test(line))) {
      const list = rest.map((line) => unquote(withoutComment(line.replace(/^\s*-\s*/, ""))));
      return { value: list.join(" "), list, text: false };
    }
    if (/^\s*["']?[^\s"'#][^:"']*["']?\s*:(?:\s|$)/.test(rest[0])) return { value: "", list: null, text: false };
  }
  if (value.startsWith("[")) {
    const list = value.replace(/^\[|\]$/g, "").split(",").map((item) => unquote(item.trim())).filter(Boolean);
    return { value: list.join(" "), list, text: false };
  }
  if (value.startsWith("{")) return { value: "", list: null, text: false };
  const joined = [value, ...rest.map((line) => withoutComment(line.trim()))].filter(Boolean).join(" ").trim();
  if (/^["']/.test(joined)) {
    const decoded = quotedScalar(joined);
    return { value: decoded ?? joined, list: null, text: true, malformed: decoded === null };
  }
  // An anchor, alias or tag makes the value a YAML node Packdeck does not resolve, so it is not read as text.
  if (/^[&*!]/.test(joined)) return { value: joined, list: null, text: false };
  return { value: joined, list: null, text: !NOT_A_STRING.test(joined), malformed: PLAIN_INVALID.test(joined) };
}

// The one reader for SKILL.md front matter, used by discovery and the checks so both see the same name.
// It reads top-level keys with plain, quoted, block (| and >), list and mapping values, and drops YAML comments.
export function readFrontMatter(text: string): FrontMatter {
  const fields: FrontMatter["fields"] = new Map();
  const malformed: number[] = [];
  const bounded = text.length > SKILL_MD_BYTES ? text.slice(0, SKILL_MD_BYTES) : text;
  const lines = (bounded.charCodeAt(0) === 0xfeff ? bounded.slice(1) : bounded).split(/\r?\n/);
  if (lines[0]?.trim() !== "---") return { present: false, fields, malformed, end: 0 };
  const end = lines.findIndex((line, index) => index > 0 && /^(?:---|\.\.\.)\s*$/.test(line));
  if (end < 0) return { present: false, fields, malformed, end: 0 };
  for (let index = 1; index < end; index++) {
    // A key may be plain or quoted, as YAML allows: name, "name" or 'name'.
    const match = /^(?:"([^"\\]+)"|'([^']+)'|([A-Za-z0-9_-]+))\s*:(?:\s+(.*?))?\s*$/.exec(lines[index]);
    if (!match) {
      if (lines[index].trim() && !/^\s*#/.test(lines[index])) malformed.push(index + 1);
      continue;
    }
    const key = match[1] ?? match[2] ?? match[3];
    const line = index + 1;
    const continuation: string[] = [];
    if (BLOCK_HEADER.test(match[4] ?? "")) {
      // A block value runs to the next line that starts at column 0 with text, keeping every blank line before
      // it, since keep chomping counts the final ones.
      while (index + 1 < end && (/^\s/.test(lines[index + 1]) || lines[index + 1] === "")) continuation.push(lines[++index]);
    } else {
      while (index + 1 < end && (/^\s+\S/.test(lines[index + 1]) || (/^\s*$/.test(lines[index + 1]) && index + 2 < end && /^\s+\S/.test(lines[index + 2])) || /^-(?:\s|$)/.test(lines[index + 1]))) {
        continuation.push(lines[++index]);
      }
    }
    const decoded = decode(match[4] ?? "", continuation);
    const earlier = fields.get(key);
    fields.set(key, { ...decoded, malformed: decoded.malformed ?? false, line, repeated: Boolean(earlier) });
  }
  return { present: true, fields, malformed, end: end + 1 };
}

export function frontMatterText(source: string | FrontMatter, key: string): string | null {
  const field = (typeof source === "string" ? readFrontMatter(source) : source).fields.get(key);
  return field?.text && !field.malformed && !field.repeated && field.value.trim() ? field.value.trim() : null;
}
