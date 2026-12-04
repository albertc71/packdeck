export interface FrontMatterField {
  value: string;
  line: number;
  list: string[] | null;
  // False for lists, mappings, numbers, true/false and null: YAML values that are not a string.
  text: boolean;
  // A quoted value with no closing quote.
  malformed: boolean;
  // The key appears more than once; YAML readers disagree on which value wins.
  repeated: boolean;
}

export interface FrontMatter {
  present: boolean;
  fields: Map<string, FrontMatterField>;
  // Line numbers of top-level lines that are not a key, a comment or a continuation.
  malformed: number[];
}

// Discovery and the checks read at most this much of a SKILL.md, the Agent Skills size the checks enforce.
export const SKILL_MD_BYTES = 256 * 1024;

const NOT_A_STRING = /^(?:true|false|null|~|[-+]?(?:\d[\d_]*(?:\.\d*)?|\.\d+)(?:e[-+]?\d+)?|0x[0-9a-f]+|0o[0-7]+|[-+]?\.inf|\.nan)$/i;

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

function unquote(value: string): string {
  if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
    try { return JSON.parse(value); } catch { return value.slice(1, -1); }
  }
  if (value.length >= 2 && value.startsWith("'") && value.endsWith("'")) return value.slice(1, -1).replaceAll("''", "'");
  return value;
}

type Decoded = Pick<FrontMatterField, "value" | "list" | "text"> & { malformed?: boolean };

function closedQuote(value: string): boolean {
  if (value.length < 2 || value[value.length - 1] !== value[0]) return false;
  if (value[0] === "'") return true;
  try {
    JSON.parse(value);
    return true;
  } catch {
    return false;
  }
}

function decode(raw: string, continuation: string[]): Decoded {
  const block = /^([|>])[+-]?\d*\s*(?:#.*)?$/.exec(raw);
  if (block) {
    const body = continuation.map((line) => line.trim());
    return { value: block[1] === "|" ? body.join("\n").trim() : body.join(" ").replace(/\s+/g, " ").trim(), list: null, text: true };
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
  if (/^["']/.test(joined)) return { value: unquote(joined), list: null, text: true, malformed: !closedQuote(joined) };
  return { value: joined, list: null, text: !NOT_A_STRING.test(joined) };
}

// The one reader for SKILL.md front matter, used by discovery and the checks so both see the same name.
// It reads top-level keys with plain, quoted, block (| and >), list and mapping values, and drops YAML comments.
export function readFrontMatter(text: string): FrontMatter {
  const fields: FrontMatter["fields"] = new Map();
  const malformed: number[] = [];
  const bounded = text.length > SKILL_MD_BYTES ? text.slice(0, SKILL_MD_BYTES) : text;
  const lines = (bounded.charCodeAt(0) === 0xfeff ? bounded.slice(1) : bounded).split(/\r?\n/);
  if (lines[0]?.trim() !== "---") return { present: false, fields, malformed };
  const end = lines.findIndex((line, index) => index > 0 && /^(?:---|\.\.\.)\s*$/.test(line));
  if (end < 0) return { present: false, fields, malformed };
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
    while (index + 1 < end && (/^\s+\S/.test(lines[index + 1]) || (/^\s*$/.test(lines[index + 1]) && index + 2 < end && /^\s+\S/.test(lines[index + 2])) || /^-(?:\s|$)/.test(lines[index + 1]))) {
      continuation.push(lines[++index]);
    }
    const decoded = decode(match[4] ?? "", continuation);
    const earlier = fields.get(key);
    fields.set(key, { ...decoded, malformed: decoded.malformed ?? false, line, repeated: Boolean(earlier) });
  }
  return { present: true, fields, malformed };
}

export function frontMatterText(text: string, key: string): string | null {
  const field = readFrontMatter(text).fields.get(key);
  return field?.text && !field.malformed && !field.repeated && field.value.trim() ? field.value.trim() : null;
}
