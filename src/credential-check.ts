// Browser-safe credential screening and Markdown block structure helpers shared by draft requests and Create's input gate.

// File names that hold credentials by convention. A request leaves them out whatever they contain.
const CREDENTIAL_NAMES = [
  /^\.env(?:\..*)?$/i,
  /\.(?:pem|key|p12|pfx|jks|keystore|ppk)$/i,
  /^id_(?:rsa|dsa|ecdsa|ed25519)(?:\.pub)?$/i,
  /^\.(?:npmrc|pypirc|netrc|git-credentials|pgpass)$/i,
  /^_netrc$/i,
  /^credentials(?:\.json)?$/i,
  /^\.(?:dockercfg|htpasswd|vault-token|boto|s3cfg|terraformrc)$/i,
  /^(?:auth|secrets?)\.(?:json|ya?ml|toml)$/i,
  /\.tfvars(?:\.json)?$/i,
  /^service[-_]?account.*\.json$/i,
];

// Credential stores known by their folder as well as their name, such as a Docker or kubectl login.
const CREDENTIAL_PATHS = [
  /(?:^|\/)\.docker\/config\.json$/i,
  /(?:^|\/)\.aws\/(?:credentials|config)$/i,
  /(?:^|\/)\.kube\/config$/i,
  /(?:^|\/)\.config\/gh\/hosts\.ya?ml$/i,
  /(?:^|\/)\.gnupg\//i,
  /(?:^|\/)\.ssh\//i,
];

// Token shapes issued by common services, private key blocks and passwords written into links. Matching any one
// keeps the text out of a request.
const CREDENTIAL_TEXT = [
  /-----BEGIN (?:[A-Z]+ )*PRIVATE KEY-----/,
  /\bgh[pousr]_[A-Za-z0-9]{36,}/,
  /\bgithub_pat_[A-Za-z0-9_]{40,}/,
  /\bglpat-[A-Za-z0-9_-]{20,}/,
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/,
  /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{20,}/,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/,
  /\bAIza[0-9A-Za-z_-]{35}/,
  /\bnpm_[A-Za-z0-9]{36}/,
  /\b[a-z][a-z0-9+.-]*:\/\/[^\s/:@]+:[^\s/@]+@/i,
  // A Docker login keeps base64 of user:password under "auth".
  /"auth"\s*:\s*"[A-Za-z0-9+/]{12,}={0,2}"/,
  /\bAuthorization\s*:\s*(?:Bearer|Basic|token)\s+[A-Za-z0-9._~+/=-]{8,}/i,
];

// A credential field written with its value, in any common notation: password = hunter-secret, DB_PASSWORD=...,
// "Authorization": "Bearer ...", apiKey: '...'. A name may carry a prefix such as db_ or client-. The field may
// also sit inside JSON text, where its quotes are written \" and a line break \n ends an unquoted value. Prose names a
// value with a verb instead, as in the passphrase is correct horse battery staple, which is read the same way, also
// when the sentence wraps onto the next line of its paragraph.
const FIELD_NAMES = "password|passwd|passphrase|pwd|secret|token|authorization|api[_-]?key|access[_-]?key|private[_-]?key|secret[_-]?key|client[_-]?secret|auth[_-]?token|access[_-]?token|refresh[_-]?token";
const FIELD_VALUE = String.raw`(?:\\"([^"\\\r\n]*)\\"|"([^"\r\n]*)"|'([^'\r\n]*)'|((?:(?:Bearer|Basic|Token)[ \t]+)?(?:<[^<>\r\n]*>|\$?\{\{[^{}\r\n]*\}\}|\$\{[^{}\r\n]*\})|(?:Bearer|Basic|Token)[ \t]+[^\s,;}\])\\"]+|[^\s,;}\])\\"]+))`;
const FIELD_NAME = String.raw`(?<![A-Za-z0-9])(?:[A-Za-z0-9]+[_-])*(?:${FIELD_NAMES})\\?["']?`;
const CREDENTIAL_FIELD = new RegExp(String.raw`${FIELD_NAME}(?:[ \t]*[:=][ \t]*|[ \t]+(?:is|was|are)[ \t]+)${FIELD_VALUE}`, "gi");
// The verb form alone, read on a paragraph whose wrapped lines are joined (see paragraphs).
const PROSE_FIELD = new RegExp(String.raw`${FIELD_NAME}[ \t]+(?:is|was|are)[ \t]+${FIELD_VALUE}`, "gi");

// Joins each paragraph's wrapped lines with a space. Paragraphs end where the Markdown reader that finds settings
// excerpts ends an inline block - a blank or marker-only line, a heading or break, a new quote, item or HTML block -
// and at each code block's edges, so a sentence never runs on into another block. Inside one, a line break and the
// quote markers or indent that open the next line read as one space.
function paragraphs(text: string): string {
  const { code, breaks } = markdownBlocks(text);
  const cuts = [...new Set([0, ...breaks, ...code.flat(), text.length])].filter((at) => at >= 0 && at <= text.length).sort((x, y) => x - y);
  const parts: string[] = [];
  for (let index = 1; index < cuts.length; index++) parts.push(text.slice(cuts[index - 1], cuts[index]).replace(/\r?\n[ \t]*(?:>[ \t]*)*/g, " "));
  return parts.join("\n");
}

// A field's value is a credential unless the whole value is one of these forms; a value that only contains one,
// such as p@ss<word>, is still a credential, and so is a short one. Placeholders: <your key>, ${KEY}, ${{ secrets.KEY }},
// {{key}}, %KEY%, $KEY, [REDACTED], ***, ..., xxxx, or words such as YOUR_API_KEY or change-me.
const PLACEHOLDER_FORMS = [/^<[^<>]*>$/, /^\$\{[^{}]*\}$/, /^\$?\{\{[^{}]*\}\}$/, /^%[A-Za-z0-9_]+%$/, /^\$[A-Za-z_][A-Za-z0-9_]*$/, /^\[[A-Za-z _-]*\]$/, /^\*+$/, /^\.{3,}$/, /^x{3,}$/i];
const PLACEHOLDER_WORDS = new Set(["your", "my", "the", "a", "an", "example", "sample", "dummy", "placeholder", "changeme", "change", "me", "redacted", "here", "goes", "replace", "with", "fake", "test", "api", "key", "token", "secret", "password", "pass", "value", "access", "auth", "client", "private", "bearer"]);
const PLACEHOLDER_MARKS = new Set(["your", "my", "example", "sample", "dummy", "placeholder", "changeme", "change", "redacted", "replace", "fake"]);
const TYPE_WORDS = /^(?:required|optional|string|str|boolean|bool|number|int|integer|undefined|null|nil|none|true|false|empty|unset)$/i;
// A whole field name with any prefix, as a settings key such as db.password or api_key spells it, or as the last
// part of a member read such as user.token or cfg.api_key.
const FIELD_IDENTIFIER = new RegExp(`^(?:[A-Za-z0-9]+[_.-])*(?:${FIELD_NAMES})$`, "i");
// Unquoted code that reads the value from elsewhere: process.env.KEY, os.environ["KEY"], config.apiKey, getToken(),
// a member read whose last part is a field name, as in token: user.token, or the field's own name, as in
// password = password.
const CODE_ROOT = /^(?:process\.env|import\.meta\.env|os\.environ|env|config|settings|options|opts|args|vars|secrets|inputs|credentials|context|ctx|this|self)(?:\.[A-Za-z_$][\w$]*|\[[^\]]*\])+$/;
const CALL = /^[A-Za-z_$][\w$.]*\([^()]*\)$/;
const NAMED_REFERENCE = /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*$/;

function placeholder(value: string): boolean {
  if (PLACEHOLDER_FORMS.some((form) => form.test(value)) || TYPE_WORDS.test(value)) return true;
  const words = value.toLowerCase().split(/[-_ .]+/).filter(Boolean);
  return words.length > 0 && words.every((word) => PLACEHOLDER_WORDS.has(word)) && words.some((word) => PLACEHOLDER_MARKS.has(word));
}

// Any other value counts as written out, prose after a field name included: a value cannot be told apart from
// words, as in password: correct horse battery staple, so text holding one is never sent. An unquoted value is
// judged whole: when more words follow its first word on the line, as in password: required hunter2, the first
// word alone cannot clear it. In a configuration file, such as YAML or a properties file, an unquoted value is a
// literal, never code that reads one, so only a placeholder clears it there. A placeholder closed by its own
// brackets, such as <your key> or ${TOKEN}, ends where they close.
const VALUE_END = /^[ \t]*(?:$|[\r\n,;)}\]"'`\\])/;
const BRACKETED = /^(?:(?:Bearer|Basic|Token)[ \t]+)?(?:<[^<>]*>|\$?\{\{[^{}]*\}\}|\$\{[^{}]*\})$/i;

function realValue(raw: string, quoted: boolean, field: string, after: string, literal: boolean): boolean {
  const value = raw.replace(/^(?:Bearer|Basic|Token)[ \t]+/i, "").trim();
  if (!quoted && !BRACKETED.test(raw) && !VALUE_END.test(after)) return true;
  if (value === "" || placeholder(value)) return false;
  if (quoted) return true;
  // An unquoted value may end a sentence, as in secret: required.
  const word = value.replace(/[.,!?]+$/, "");
  if (word === "" || placeholder(word)) return false;
  if (literal) return true;
  if (CODE_ROOT.test(word) || CALL.test(word)) return false;
  if (NAMED_REFERENCE.test(word) && word.includes(".") && FIELD_IDENTIFIER.test(word.split(".").pop()!)) return false;
  if (word.toLowerCase() === field.toLowerCase()) return false;
  return true;
}

function credentialField(text: string, literal: boolean): boolean {
  return fieldIn(text, CREDENTIAL_FIELD, literal) || (text.includes("\n") && fieldIn(paragraphs(text), PROSE_FIELD, literal));
}

function fieldIn(text: string, pattern: RegExp, literal: boolean): boolean {
  for (const match of text.matchAll(pattern)) {
    const quoted = match[1] ?? match[2] ?? match[3];
    const field = /^[A-Za-z0-9_-]+/.exec(match[0])![0];
    if (realValue(quoted ?? match[4], quoted !== undefined, field, text.slice(match.index + match[0].length), literal)) return true;
  }
  return false;
}

// Files whose values are written as literals, never read by code.
const LITERAL_FORMATS = /\.(?:ya?ml|properties|ini|toml|cfg|conf|env|json|jsonc)$/i;

// A settings file is read the way its format reads it, so a credential field's whole value is judged, not the first
// word the prose rules above stop at. JSON is parsed and every credential key's value checked: text clears only as
// a whole placeholder, a number never does. Other formats, and JSON that does not parse, are read line by line: the
// value is the rest of the line, a quoted value runs to its closing quote, and a value that goes on to the next
// lines (an empty value before more-indented lines, a YAML | or > block, a line ending in a backslash, a quote not
// closed on its line) cannot be read safely, so it counts as a credential.
const SETTINGS_KEY = new RegExp(String.raw`(?<![A-Za-z0-9])(?:[A-Za-z0-9]+[_.-])*(?:${FIELD_NAMES})["']?[ \t]*[:=]`, "gi");
// A properties file, and the many .conf and .cfg formats written the same way, may also part a key from its value
// with spaces alone, as in db.password hunter2, when the key starts the line.
const SPACED_KEY = new RegExp(String.raw`^[ \t]*(?:[A-Za-z0-9]+[_.-])*(?:${FIELD_NAMES})[ \t]+(?=[^ \t:=])`, "gi");
const SPACED_FORMATS = /\.(?:properties|conf|cfg)$/i;
const AUTH_SCHEME = /^(?:Bearer|Basic|Token)[ \t]+/i;

function settingsValueReal(value: string): boolean {
  const bare = value.replace(AUTH_SCHEME, "").trim();
  return bare !== "" && !placeholder(bare);
}

// A credential key's value is judged whole, a list or object under it included: any number or text in it that is not
// a whole placeholder counts, as in "token": {"value": "..."} or "password": ["..."].
function writtenValue(value: unknown): boolean {
  if (typeof value === "number") return true;
  if (typeof value === "string") return settingsValueReal(value);
  if (value && typeof value === "object") return Object.values(value).some(writtenValue);
  return false;
}

function jsonCredential(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(jsonCredential);
  if (!value || typeof value !== "object") return false;
  return Object.entries(value).some(([key, item]) => (FIELD_IDENTIFIER.test(key) && writtenValue(item)) || jsonCredential(item));
}

// Other text, such as build words or a skill's Markdown, can hold a settings excerpt too. There a value on its key's
// line is judged by the prose rules above, and only a value the prose rules cannot see is read here: one on the
// lines below its key, one continued past its line, or a quoted one never closed. A JSON value that opens on the
// line below its key, as in "password":\n{"value": ...}, is one of them whatever its indent.
function settingsCredential(text: string, relative: string, continuedOnly = false): boolean {
  if (!continuedOnly && /\.json$/i.test(relative)) {
    try { return jsonCredential(JSON.parse(text.replace(/^\uFEFF/, ""))); } catch { /* read line by line below */ }
  }
  const lines = text.split(/\r?\n/);
  const indent = (line: string) => /^[ \t]*/.exec(line)![0].length;
  const keys = (line: string) => [...line.matchAll(SETTINGS_KEY), ...(!continuedOnly && SPACED_FORMATS.test(relative) ? line.matchAll(SPACED_KEY) : [])];
  // YAML may also write a list under a key at the key's own indent, as in password:\n- hunter2, when the key starts
  // its line; prose such as "Set the token:" before a list does not.
  const listUnder = (line: string, at: number, next: string) =>
    /^[ \t]*["']?$/.test(line.slice(0, at)) && indent(next) === indent(line) && /^[ \t]*-(?:[ \t]|$)/.test(next);
  // A comment line, as in password:\n# rotated weekly\n- hunter2, sits between a key and its value without ending it.
  // Each line's next written line is found in one pass from the end, so a key never walks the lines after it again.
  const written: (string | undefined)[] = new Array(lines.length);
  for (let at = lines.length - 1, later: string | undefined; at >= 0; at--) {
    written[at] = later;
    if (!/^[ \t]*(?:#.*)?$/.test(lines[at])) later = lines[at];
  }
  return lines.some((line, at) => keys(line).some((match) => {
    const rest = line.slice(match.index + match[0].length).trim();
    const next = written[at];
    if (rest === "" || /^[|>][-+0-9]*$/.test(rest)) return next !== undefined && (indent(next) > indent(line) || (rest === "" && (/^[ \t]*[{["']/.test(next) || listUnder(line, match.index, next))));
    if (rest.endsWith("\\")) return true;
    const quote = rest[0] === '"' ? /^"((?:[^"\\]|\\.)*)"(.*)$/.exec(rest) : rest[0] === "'" ? /^'((?:[^']|'')*)'(.*)$/.exec(rest) : null;
    if (rest[0] === '"' || rest[0] === "'") return quote === null || (!continuedOnly && (!/^\s*(?:$|[,}\]#])/.test(quote[2]) || settingsValueReal(quote[1])));
    return !continuedOnly && settingsValueReal(rest.replace(/[,}\]]+$/, ""));
  }));
}

export const RAW_HTML = "script|pre|style|textarea";
export const RAW_OPEN = /^<(script|style|textarea)(?:[\s>]|$)/i;
export const HTML_BLOCK = "address|article|aside|base|basefont|blockquote|body|caption|center|col|colgroup|dd|details|dialog|dir|div|dl|dt|fieldset|figcaption|figure|footer|form|frame|frameset|h[1-6]|head|header|hr|html|iframe|legend|li|link|main|menu|menuitem|nav|noframes|ol|optgroup|option|p|param|search|section|summary|table|tbody|td|tfoot|th|thead|title|tr|track|ul";
// The lines that end a paragraph, shared by the link reading and by the blocks inline spans stay within.
const THEMATIC = /^ {0,3}(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})$/;
const HTML_START = new RegExp(String.raw`^ {0,3}<(?:!(?:--|\[CDATA\[|[A-Za-z])|\?|(?:${RAW_HTML})(?=[\s>]|$)|\/?(?:${HTML_BLOCK})(?=[\s/>]|$))`, "i");
// What ends an HTML block that opens with one of these and runs past its own line; other HTML blocks end at a blank line.
// Index of the pre element in HTML_CLOSE: its tags are markup, where the other blocks hold text.
const PRE = 5;
const RAW_BLOCKS = ["script", "pre", "style", "textarea"];
type Closer = { test(text: string): boolean; exec(text: string): { index: number; 0: string } | null };
// Where a pre element is as a line starts: in its text, in a comment, inside a tag (and a quoted attribute value of it),
// or in the body of a nested script, style or textarea element. None of the last three can end the element.
type PreState = { mode: "text" | "comment" | "tag" | "raw" | "rawend"; name: string; quote: string };
const PRE_TEXT: PreState = { mode: "text", name: "", quote: "" };
const RAW_NAMES = new Set(["script", "style", "textarea"]);
const RAW_CLOSE = Object.fromEntries([...RAW_NAMES].map((name) => [name, new RegExp(String.raw`</${name}[\t\n\f\r ]*(?:>|$)`, "gi")]));
const PRE_CLOSE = /<\/pre[\t\n\f\r ]*>/iy;
const TAG_OPEN = /<([A-Za-z][^\s/>]*)/y;

// Where the closing tag of the block's own element (pre, or a raw-text element that began the block) lies in a line that
// starts in the given state, and the state the line ends in; a closing tag whose `>` is on a later line ends there.
// Each character is read once.
function preScan(line: string, from: PreState, target = "pre"): { index: number; length: number; state: PreState } {
  let { mode, name, quote } = from;
  let at = 0;
  while (at < line.length) {
    if (mode === "comment") {
      const end = line.indexOf("-->", at);
      mode = end === -1 ? mode : "text";
      at = end === -1 ? line.length : end + 3;
    } else if (mode === "raw") {
      const close = RAW_CLOSE[name];
      close.lastIndex = at;
      const found = close.exec(line);
      // A closing tag may put its `>` on a later line, so one that ends the line waits for it.
      if (found && name === target && found[0].endsWith(">")) return { index: found.index, length: found[0].length, state: PRE_TEXT };
      mode = found ? (found[0].endsWith(">") ? "text" : "rawend") : mode;
      at = found ? found.index + found[0].length : line.length;
    } else if (mode === "rawend") {
      const space = /^[\t\n\f\r ]*/.exec(line.slice(at))![0].length;
      at += space;
      if (at >= line.length) break;
      if (line[at] === ">") {
        if (name === target) return { index: at, length: 1, state: PRE_TEXT };
        at++; mode = "text";
      } else mode = "raw";
    } else if (mode === "tag") {
      for (; at < line.length; at++) {
        const char = line[at];
        if (quote) { if (char === quote) quote = ""; } else if (char === '"' || char === "'") quote = char;
        else if (char === ">") { at++; mode = RAW_NAMES.has(name) ? "raw" : "text"; break; }
      }
    } else {
      const open = line.indexOf("<", at);
      if (open === -1) break;
      PRE_CLOSE.lastIndex = open;
      TAG_OPEN.lastIndex = open;
      const close = PRE_CLOSE.exec(line);
      const tag = TAG_OPEN.exec(line);
      if (line.startsWith("<!--", open)) { mode = "comment"; at = open + 4; }
      else if (close && target === "pre") return { index: open, length: close[0].length, state: PRE_TEXT };
      else if (tag) { mode = "tag"; name = tag[1].toLowerCase(); quote = ""; at = open + tag[0].length; }
      else at = open + 1;
    }
  }
  return { index: -1, length: 0, state: { mode, name, quote } };
}
const HTML_CLOSE: [RegExp, RegExp][] = [[/^ {0,3}<!--/, /-->/], [/^ {0,3}<\?/, /\?>/], [/^ {0,3}<!\[CDATA\[/, /\]\]>/], [/^ {0,3}<![A-Za-z]/, />/], [/^ {0,3}<script[\s>]/i, /<\/script[\t\n\f\r ]*>/i], [/^ {0,3}<pre[\s>]/i, /<\/pre>/i], [/^ {0,3}<style[\s>]/i, /<\/style[\t\n\f\r ]*>/i], [/^ {0,3}<textarea[\s>]/i, /<\/textarea[\t\n\f\r ]*>/i]];

// A fenced block in other text that names a settings format, as in ```properties or ```yaml, is an excerpt of such
// a file, so it is judged the way that file is, a key parted from its value by spaces included. The fence may sit in
// a block quote or a list item, or be indented; each line of its block then loses the quote markers, the item's
// indent and the padding Markdown allows, so a value's own indent below its key still reads as it would in the file.
// A fence in a container ends where the container does, as a Markdown reader ends it: at a line without the quote
// marker, or a written line without the item's indent. That line is read afresh, so a later settings fence is never taken into an earlier fence's block.
// The same reading gives the code blocks, as offsets into the text: each fence of any kind, from its opener's line to
// its closing line or the end of its container, and each indented code line, which starts after a blank line, at the
// start of the text or of a new container, or after another code line or a fence, and is indented four columns past
// its containers. A line that only looks like code inside a paragraph is taken as code too: code hides markup, and
// taking too much for code only means a closing tag is cleaned like any other path.
// Both readers follow where an HTML block ends. The markup reader takes the lines inside one as its text, while the
// credential reader keeps reading quotes, items and fences inside, so settings there are screened; a fence opened
// inside a block ends with it, so it cannot take in a settings excerpt that follows.
export function markdownBlocks(text: string, markup = false): { excerpts: { format: string; body: string }[]; code: [number, number][]; html: [number, number][]; pre: [number, number, number][]; breaks: number[] } {
  const found: { format: string; body: string }[] = [];
  const code: [number, number][] = [];
  // HTML blocks, from the opening line to the closing delimiter, or to where the quote or item holding them ends. The
  // pairing pass skips those whose text is not markup; a pre element's tags are real, so its ranges are kept apart,
  // and Markdown inline syntax does not apply inside them.
  const html: [number, number][] = [];
  // Each pre range also holds how many quote markers its owner strips from a line, which a line's literal leading
  // punctuation inside the element does not change.
  const pre: [number, number, number][] = [];
  let htmlFrom = 0;
  let htmlQuotes = 0;
  let htmlText = false;
  // The container depth that owns the open HTML block: marks entered inside it end with the block, never before it.
  let htmlDepth = 0;
  const endHtml = (to: number) => { if (htmlText) html.push([htmlFrom, to]); else pre.push([htmlFrom, to, htmlQuotes]); };
  // The text position just after the first match of a delimiter in a line's rest, which is a suffix of the line with
  // its tabs written out as columns, so a column is walked back to the character it came from.
  const after = (from: number, piece: string, line: string, rest: string, re: Closer, skip = 0) => {
    const hit = re.exec(rest.slice(skip));
    if (!hit) return Math.min(from + piece.length + 1, text.length);
    const column = line.length - rest.length + skip + hit.index + hit[0].length;
    let shown = 0;
    let index = 0;
    while (index < piece.length && shown < column) shown += piece[index++] === "\t" ? 4 - (shown % 4) : 1;
    return from + index;
  };
  const breaks: number[] = [];
  const literal = (from: number, to: number) => {
    const last = code.at(-1);
    if (last && last[1] >= from) last[1] = Math.max(last[1], Math.min(to, text.length));
    else code.push([from, Math.min(to, text.length)]);
  };
  // A container is a list of marks: a quote marker, or a list item's content indent. Padding is optional where
  // Markdown makes it so: up to three spaces before a quote marker and one after it, and up to the opener's own
  // indent before each line of the block.
  type Mark = { quote: true } | { quote: false; width: number };
  let open: { close: RegExp; marks: Mark[]; pad: number; format: string; lines: string[]; from: number; quotes: number[]; html: boolean } | null = null;
  // How many of the marks, outermost first, the line carries, and the line after them. The line's indentation is
  // counted once and consumed by offset, and a line with nothing left to read jumps to the next quote mark, whose
  // position quotes lists, so a deep nesting costs a line no more than its own length.
  const enter = (line: string, marks: Mark[], quotes: number[], count = marks.length): { kept: number; rest: string } => {
    let last = line.length;
    while (last > 0 && /\s/.test(line[last - 1])) last--;
    const QUOTE = / {0,3}>[ \t]?/y;
    let at = 0;
    let run = -1;
    let seen = 0;
    for (let kept = 0; kept < count; kept++) {
      const mark = marks[kept];
      if (at >= last) return { kept: Math.min(quotes[seen] ?? count, count), rest: "" };
      if (mark.quote) {
        QUOTE.lastIndex = at;
        if (!QUOTE.test(line)) return { kept, rest: line.slice(at) };
        at = QUOTE.lastIndex;
        seen++;
      } else {
        if (run < at) for (run = at; line[run] === " ";) run++;
        if (run - at < mark.width) return { kept, rest: line.slice(at) };
        at += mark.width;
      }
    }
    return { kept: count, rest: line.slice(at) };
  };
  // The containers a line outside a fence sits in, outermost first, quotes and list items in the order they nest. A
  // fence belongs to all of them, its opener's own included, so it ends where any of them does, whichever way a
  // list and a quote nest and whether the fence opens on an item's line or a continuation line.
  const containers: Mark[] = [];
  const quoteAt: number[] = [];
  // Markdown measures indents in columns, a tab reaching the next multiple of four, so each tab is written out as the
  // spaces it stands for before any mark is read: a tab-indented continuation then keeps its list item.
  const columns = (line: string) => [...line].reduce((written, char) => written + (char === "\t" ? " ".repeat(4 - (written.length % 4)) : char), "");
  let next = 0;
  let codeMayStart = true;
  let htmlClose: Closer | null = null;
  // A closing pre tag inside a comment of the element closes nothing, so the pre block's end is found with the comment
  // state each line starts in: preStart for the line being read, preNext for the line after it.
  let preStart = PRE_TEXT;
  let scanTarget = "pre";
  let preNext = PRE_TEXT;
  const preCloser: Closer = {
    test: (line) => preScan(line, preStart, scanTarget).index !== -1,
    exec: (line) => {
      const found = preScan(line, preStart, scanTarget);
      return found.index === -1 ? null : Object.assign([line.slice(found.index, found.index + found.length)] as [string], { index: found.index });
    },
  };
  for (const piece of text.split("\n")) {
    const from = next;
    next += piece.length + 1;
    const line = columns(piece.endsWith("\r") ? piece.slice(0, -1) : piece);
    // The HTML block's closer is looked for, and the split-closer state advanced, on the same content: what is left of
    // the line after the containers the block belongs to, whatever inner containers a fence has opened inside it.
    const owner = htmlClose === null ? null : enter(line, containers, quoteAt, htmlDepth);
    if (htmlClose === preCloser && owner!.kept >= htmlDepth) { preStart = preNext; preNext = preScan(owner!.rest, preStart, scanTarget).state; }
    if (open) {
      const { kept, rest } = enter(line, open.marks, open.quotes);
      const body = kept === open.marks.length ? rest.slice(Math.min(open.pad, /^ */.exec(rest)![0].length)) : null;
      const closeAt = open.html && htmlClose !== null ? htmlClose.exec(owner!.rest) : null;
      const closeIndex = closeAt === null ? 0 : Math.max(0, closeAt.index - (owner!.rest.length - rest.length));
      const blockEnds = closeAt !== null;
      if (body !== null && !blockEnds && !open.close.test(rest)) { open.lines.push(body); continue; }
      // What the closing line holds before the delimiter is still the excerpt's text, so it is screened with it.
      if (body !== null && closeAt !== null) {
        const before = rest.slice(0, closeIndex);
        open.lines.push(before.slice(Math.min(open.pad, /^ */.exec(before)![0].length)));
      }
      found.push({ format: open.format, body: open.lines.join("\n") });
      literal(open.from, body !== null && !blockEnds ? next : from);
      open = null;
      codeMayStart = true;
      if (body !== null && !blockEnds) continue;
    }
    const entered = enter(line, containers, quoteAt);
    const closed = entered.kept < containers.length;
    // The quote or item that held the block ending ends it; a quote or item opened inside it ending does not.
    if (htmlClose !== null && entered.kept < htmlDepth) { endHtml(from); htmlClose = null; }
    // Inside an open HTML block a line is the block's text: a marker on it opens no quote or item, and no line there
    // starts another HTML block.
    const inHtml = htmlClose !== null;
    const textOnly = inHtml && markup;
    containers.length = entered.kept;
    while (quoteAt.length > 0 && quoteAt[quoteAt.length - 1] >= entered.kept) quoteAt.pop();
    let rest = entered.rest;
    const depth = containers.length;
    // A line starts a new block, ending the paragraph before it, with a quote marker, a bullet or a first ordered
    // item that has content; any other number cannot interrupt a paragraph. An item marker is indented at most three
    // columns past its container, so a line indented four or more is indented code or a paragraph's continuation
    // and starts no item, whatever follows its indent.
    let starts = false;
    // Read once for the line as it stands: a rule never reads as items, and testing every rest left after a long run of
    // item markers would read the line again for each.
    const rule = THEMATIC.test(rest);
    for (; !textOnly;) {
      const quote = /^ {0,3}>[ \t]?/.exec(rest);
      // Padding after a marker joins the item's indent when it is one to four columns
      // and something follows; five or more, or nothing after it, leave one column, so what follows is indented code
      // inside the item.
      const item = quote || rule ? null : /^( {0,3}(?:[-*+]|\d{1,9}[.)]))([ \t]+)/.exec(rest);
      let used = 0;
      if (quote) { used = quote[0].length; quoteAt.push(containers.length); containers.push({ quote: true }); starts = true; }
      // A number other than 1 inside a paragraph is its text, not an item, so it opens no container that a later
      // continuation could appear to close.
      else if (item && !/^ *(?:[-*+]|1[.)])$/.test(item[1]) && containers.length === entered.kept && !closed && !codeMayStart) break;
      else if (item) {
        used = item[1].length + (item[0].length === rest.length || item[2].length > 4 ? 1 : item[2].length);
        containers.push({ quote: false, width: used });
        // An item that closes the previous item's container is that list's next item, whatever its number, so it
        // starts a block; inside the same container a number other than 1 only continues the paragraph.
        starts = starts || /^ *(?:[-*+]|1[.)])$/.test(item[1]) || (closed && containers.length === entered.kept + 1);
      } else break;
      rest = rest.slice(used);
    }
    if (starts && (containers.at(-1)!.quote || rest.trim() !== "")) breaks.push(from);
    const fence = /^([ \t]*)(`{3,}|~{3,})[ \t]*([A-Za-z0-9_+-]*)/.exec(rest);
    // A backtick fence's info string cannot hold a backtick, as CommonMark reads it, so ```a``` is inline code and opens
    // nothing that could take in a later settings fence.
    if (!fence || textOnly || (inHtml && htmlClose!.test(owner!.rest)) || (fence[2][0] === "`" && rest.slice(fence[1].length + fence[2].length).includes("`"))) {
      const blank = rest.trim() === "";
      let ended = blank;
      // The closing line of a comment, instruction, CDATA section, declaration or raw element opened on an earlier line
      // ends that block as a same-line close does.
      if (inHtml && htmlClose!.test(owner!.rest)) { ended = true; breaks.push(from); endHtml(after(from, piece, line, owner!.rest, htmlClose!)); htmlClose = null; }
      if (blank) breaks.push(from);
      else if (inHtml) { /* text of the open block */ }
      else if (/^ {0,3}#{1,6}(?:[ \t]|$)/.test(rest) || THEMATIC.test(rest) || /^ {0,3}=+[ \t]*$/.test(rest) || (!codeMayStart && /^ {0,3}-+[ \t]*$/.test(rest))) { breaks.push(from, next); ended = true; }
      else if (HTML_START.test(rest)) {
        breaks.push(from);
        // A comment, instruction, CDATA section, declaration or raw element that closes on its own line ends its block
        // there, so what follows can open a list; any other HTML block runs to the next blank line.
        ended = /^ {0,3}(?:<!--[^]*-->|<\?[^]*\?>|<!\[CDATA\[[^]*\]\]>|<![A-Za-z][^>]*>|<(script|pre|style|textarea)[\s>][^]*<\/\1[\t\n\f\r ]*>)/i.test(rest);
        const kind = HTML_CLOSE.findIndex(([opener]) => opener.test(rest));
        if (kind >= 4) {
          scanTarget = RAW_BLOCKS[kind - 4];
          // The opener's last character is `>` when its tag ends there, else white space inside the tag, whose
          // attributes the scan then reads as a tag's.
          const opener = HTML_CLOSE[kind][0].exec(rest)![0];
          preStart = !opener.endsWith(">") ? { mode: "tag", name: scanTarget, quote: "" } : RAW_NAMES.has(scanTarget) ? { mode: "raw", name: scanTarget, quote: "" } : PRE_TEXT;
          const scanned = preScan(rest.slice(opener.length), preStart, scanTarget);
          ended = scanned.index !== -1;
          preNext = scanned.state;
        }
        if (!ended) {
          htmlClose = kind === -1 ? null : kind >= 4 ? preCloser : HTML_CLOSE[kind][1];
          htmlText = kind !== PRE;
          htmlFrom = from;
          htmlDepth = containers.length;
          htmlQuotes = containers.filter((mark) => mark.quote).length;
        } else if (kind >= 4) {
          const end = after(from, piece, line, rest, preCloser, HTML_CLOSE[kind][0].exec(rest)![0].length);
          if (kind === PRE) pre.push([from, end, containers.filter((mark) => mark.quote).length]);
          else html.push([from, end]);
        }
      }
      if (!blank && /^ */.exec(rest)![0].length >= 4 && (codeMayStart || containers.length > depth) && !inHtml) {
        literal(from, next);
        codeMayStart = true;
      } else codeMayStart = ended;
      continue;
    }
    const format = fence[3].toLowerCase() === "dotenv" ? "env" : fence[3].toLowerCase();
    // An opener indented four columns or more is indented code, which ends at the next written line indented less,
    // so it is read as a fence inside a four-column container: an example it shows is still screened, and a settings
    // fence after it is read on its own. A closing marker, like an opener, is indented at most three columns within
    // its containers, whatever the opener's own indent, so a marker indented further is a line of the block.
    const code = fence[1].length >= 4;
    open = { close: new RegExp(String.raw`^ {0,3}${fence[2][0] === "`" ? "`" : "~"}{${fence[2].length},}[ \t]*$`), marks: code ? [...containers, { quote: false, width: 4 }] : [...containers], quotes: [...quoteAt], pad: code ? fence[1].length - 4 : fence[1].length, format, lines: [], from, html: htmlClose !== null };
  }
  if (open) {
    found.push({ format: open.format, body: open.lines.join("\n") });
    literal(open.from, text.length);
  }
  if (htmlClose !== null) endHtml(text.length);
  return { excerpts: found.filter((excerpt) => excerpt.format !== "" && LITERAL_FORMATS.test(`.${excerpt.format}`)), code, html, pre, breaks };
}

// relative names the file the text comes from, when there is one, so its format decides how a value reads.
export function credentialIn(original: string, relative?: string): boolean {
  const literal = relative !== undefined && LITERAL_FORMATS.test(relative);
  // Markdown, and the settings formats, end a line at a lone carriage return as at a line feed, while the readers below
  // split on line feeds; this copy is only read, so the text shared or saved keeps its own line endings.
  const text = original.replace(/\r\n?/g, "\n");
  return CREDENTIAL_TEXT.some((pattern) => pattern.test(text)) || credentialField(text, literal) || settingsCredential(text, relative ?? "", !literal)
    || (!literal && markdownBlocks(text).excerpts.some((excerpt) => credentialIn(excerpt.body, `excerpt.${excerpt.format}`)));
}

export function credentialName(relative: string): boolean {
  const name = relative.split("/").pop() ?? relative;
  return CREDENTIAL_NAMES.some((pattern) => pattern.test(name)) || CREDENTIAL_PATHS.some((pattern) => pattern.test(relative));
}

// A left-out path is still listed for the person, so a credential written into the path itself is masked there.
export function maskedPath(relative: string): string {
  if (!credentialIn(relative)) return relative;
  const masked = relative.split("/").map((part) => (credentialIn(part) ? "[hidden]" : part)).join("/");
  // A credential can span parts, such as a link with a password; then the whole path is hidden.
  return credentialIn(masked) ? "[hidden]" : masked;
}
