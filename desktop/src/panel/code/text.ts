// A file's text as lines of colored pieces. No window is needed, so the rule that the pieces read back as the file
// can be checked on its own.
import Prism from "./grammars.ts"
import { HIDDEN, hiddenName } from "./hidden.ts"
import type { PrismToken } from "prismjs/components/prism-core.js"

export const HIDDEN_OR_RETURN = new RegExp(`\\r|${HIDDEN.source}`, HIDDEN.flags)

// mixed is prose that holds fenced blocks and JSON, as a request, a reply or a program's output does.
export type Lang = "bash" | "javascript" | "typescript" | "json" | "yaml" | "toml" | "python" | "powershell" | "ruby" | "perl" | "markdown" | "markup" | "diff" | "mixed"
export type Kind = "comment" | "string" | "variable" | "keyword" | "function" | "flag" | "number" | "url" | "inserted" | "deleted" | "program"
// hidden is the code point of a character that is drawn as a named mark; text then holds that name.
export type Piece = { text: string; kind?: Kind; hidden?: number }

const BY_EXTENSION: Record<string, Lang> = {
  sh: "bash", bash: "bash", zsh: "bash", dash: "bash", ksh: "bash", fish: "bash", js: "javascript", mjs: "javascript", cjs: "javascript", jsx: "javascript",
  ts: "typescript", mts: "typescript", cts: "typescript", tsx: "typescript", json: "json", jsonc: "json", yaml: "yaml",
  yml: "yaml", toml: "toml", py: "python", pyw: "python", ps1: "powershell", psm1: "powershell", psd1: "powershell", rb: "ruby", pl: "perl",
  md: "markdown", mdc: "markdown", markdown: "markdown", html: "markup", htm: "markup", xml: "markup", svg: "markup",
  diff: "diff", patch: "diff",
}
const BY_SHEBANG: Record<string, Lang> = { sh: "bash", bash: "bash", zsh: "bash", dash: "bash", ksh: "bash", fish: "bash", node: "javascript", deno: "typescript", python: "python", ruby: "ruby", perl: "perl", pwsh: "powershell" }
// env's options that take the next word as their value, and those complete in one word.
const ENV_VALUE = /^(-[i0vS]*[uCa]|--unset|--chdir|--argv0)$/
const ENV_FLAG = /^(-[i0vS]*([uCa].+)?|--(unset|chdir|argv0)=.*|--ignore-environment|--null|--debug|--list-signal-handling|--(default|ignore|block)-signal(=.*)?)$/

// A system reads only the start of a first line.
const SHEBANG_CHARS = 256

// The program a shebang line runs, by its own name without a version: the first word, or the one env is given after
// its options and settings. A later word is an argument, whatever it is called. Where env's words cannot be told
// apart, as with an escape or an option not named above, or the line does not end where it is read, there is no program.
function programOf(text: string): string {
  const prefix = text.slice(0, SHEBANG_CHARS)
  if (!prefix.includes("\n") && text.length > SHEBANG_CHARS) return ""
  const line = /^#!(.*)/.exec(prefix)?.[1] ?? ""
  // A quoted stretch stays in its word, as env -S reads it.
  const words = Array.from(line.matchAll(/(?:[^\s"']|"[^"]*"?|'[^']*'?)+/g), ([word]) => word.replace(/["']/g, ""))
  let program = words[0] ?? ""
  if (/(^|\/)env$/.test(program)) {
    program = ""
    const escaped = line.includes("\\")
    // No option follows --, so a later word that starts with a dash is the program.
    let options = true
    for (let at = 1; !escaped && at < words.length; at++) {
      const word = options ? words[at].replace(/^(-S|--split-string=?)/, "") : words[at]
      const option = options && word.startsWith("-")
      if (option && word === "--") options = false
      else if (option && ENV_VALUE.test(word)) at++
      else if (!word || (option ? ENV_FLAG.test(word) : word.includes("="))) continue
      else {
        program = option ? "" : word
        break
      }
    }
  }
  return program.split("/").pop()!.replace(/[\d.]+$/, "")
}

const NAMES: Lang[] = ["bash", "javascript", "typescript", "json", "yaml", "toml", "python", "powershell", "ruby", "perl", "markdown", "markup", "diff"]

// The word after a Markdown fence: a language's name, one of its endings, or nothing, and then the text decides.
export function fenceLanguage(word: string, text: string): Lang | null {
  if (!word) return languageOf(undefined, text)
  if (word === "shell") return "bash"
  return NAMES.find((name) => name === word) ?? byExtension(word)
}

// The word comes from a file, so a name every object has, such as constructor, must not count as an ending.
const byExtension = (word: string): Lang | null => Object.hasOwn(BY_EXTENSION, word) ? BY_EXTENSION[word] : null

// A shebang line that names a known interpreter decides, then the file's ending, then a text that reads as JSON.
export function languageOf(file: string | undefined, text: string): Lang | null {
  const base = file?.split(/[\\/]/).pop() ?? ""
  const extension = /\.([a-z0-9]+)$/i.exec(base)?.[1].toLowerCase()
  const named = extension ? byExtension(extension) : null
  const program = programOf(text)
  const interpreter = Object.hasOwn(BY_SHEBANG, program) ? program : undefined
  // Node runs TypeScript too, which the JavaScript colors would misread.
  if (interpreter) return interpreter === "node" && named === "typescript" ? named : BY_SHEBANG[interpreter]
  if (extension) return named
  if (/^\s*[[{]/.test(text)) {
    try {
      JSON.parse(text)
      return "json"
    } catch {}
  }
  return null
}

// Coloring walks the whole text with many patterns, so past these sizes it could hold the window.
export const COLOR_CHARS = 100_000
export const COLOR_LINE_CHARS = 2_000

// Each hidden character is drawn as an element, so a page, or a view that draws a whole text at once, takes only this
// many of them.
export const PAGE_MARKS = 5_000
export function crowded(text: string, marks = HIDDEN): boolean {
  let found = 0
  for (const _ of text.matchAll(marks)) if (++found > PAGE_MARKS) return true
  return false
}

// Each hidden character is an element of its own, so a preview draws only the start of a long text, never cutting a
// character of two units in half.
export const PREVIEW_CHARS = 500
export const previewStart = (text: string) => text.slice(0, /[\uD800-\uDBFF][\uDC00-\uDFFF]/.test(text.slice(PREVIEW_CHARS - 1, PREVIEW_CHARS + 1)) ? PREVIEW_CHARS - 1 : PREVIEW_CHARS)

// Only the size bounds JSON, whose patterns stay quick on a long line, as a reply that is one line needs, and prose,
// whose fenced blocks are each bounded by their own language.
export function colorable(text: string, lang: Lang | null): boolean {
  if (text.length > COLOR_CHARS) return false
  if (lang === "json" || lang === "mixed") return true
  for (let at = 0; at < text.length; ) {
    const end = text.indexOf("\n", at)
    const next = end < 0 ? text.length : end
    if (next - at > COLOR_LINE_CHARS) return false
    at = next + 1
  }
  return true
}

const KINDS: Record<string, Kind> = {
  comment: "comment", prolog: "comment", cdata: "comment", doctype: "comment", shebang: "comment",
  string: "string", char: "string", "attr-value": "string", "template-string": "string", "triple-quoted-string": "string", regex: "string", code: "string", "code-snippet": "string",
  variable: "variable", environment: "variable", "assign-left": "variable",
  keyword: "keyword", boolean: "keyword", important: "keyword", atrule: "keyword", tag: "keyword", selector: "keyword", title: "keyword", null: "keyword",
  function: "function", builtin: "function", "class-name": "function", "function-name": "function", property: "function", key: "function", "attr-name": "function", table: "function",
  parameter: "flag", option: "flag",
  number: "number", date: "number",
  url: "url",
  "inserted-sign": "inserted", inserted: "inserted", "deleted-sign": "deleted", deleted: "deleted",
}

function kindOf(token: PrismToken): Kind | undefined {
  const names = [token.type, ...(Array.isArray(token.alias) ? token.alias : token.alias ? [token.alias] : [])]
  for (const name of names) if (Object.hasOwn(KINDS, name)) return KINDS[name]
  return undefined
}

// Some grammars take seconds on a few thousand hostile characters. A long text is therefore colored a part at a
// time, and once coloring has had its time the rest stays plain.
export const PART_CHARS = 1_000
export const COLOR_MS = 200

// A part ends before a line that starts at the margin, after a blank one where there is one, so a string or comment
// seldom runs from one part into the next. A Markdown fence is kept in one part where it fits.
function partEnd(text: string, from: number, lang: Lang): number {
  if (text.length - from <= PART_CHARS) return text.length
  const part = text.slice(from, from + PART_CHARS)
  // A line longer than a part is a part of its own.
  let end = part.lastIndexOf("\n") + 1 || (text.indexOf("\n", from) + 1 || text.length) - from
  for (const margin of [/\n[ \t\r]*\n(?=\S)/g, /\n(?=\S)/g]) {
    const found = [...part.matchAll(margin)].at(-1)
    if (found && found.index + found[0].length > PART_CHARS / 2) {
      end = found.index + found[0].length
      break
    }
  }
  if (lang === "markdown") {
    const fences = [...part.slice(0, end).matchAll(/^[ \t]*```/gm)]
    if (fences.length % 2 && fences.at(-1)!.index > 0) end = fences.at(-1)!.index
  }
  return from + end
}

// The blocks of a mixed text that have a language; what lies between them is prose.
type Block = { from: number; to: number; lang: Lang | null }

const FENCE = /^[ \t]*(`{3,}|~{3,})[ \t]*([\w+-]*)[^`]*$/
// The start of a line that opens JSON: an object with a key or nothing in it, an array of objects, strings or arrays,
// or a bracket left open, alone or after a label as in "rawInput: {". A space or a word after "[" is a checkbox or a
// log tag.
const JSON_START = /^(?:\s*(?:\{\s*["}]|\[\s*(?:[{"]|\[\s*[[{"\d\]]))|(?:[\w.-]+: )?[[{]+$)/
// Strings are matched whole, so a bracket inside one is not counted.
const JSON_BRACKET = /"[^"\\]*(?:\\.[^"\\]*)*"?|[[\]{}]/g

export function blocksOf(text: string): Block[] {
  const blocks: Block[] = []
  let fence: { marks: string; word: string; from: number } | null = null
  let json: number | null = null
  let depth = 0
  const close = (to: number) => {
    if (fence) blocks.push({ from: fence.from, to, lang: fenceLanguage(fence.word, text.slice(fence.from, to)) })
    if (json !== null) blocks.push({ from: json, to, lang: "json" })
    fence = null
    json = null
    depth = 0
  }
  for (let from = 0; from < text.length; ) {
    const end = text.indexOf("\n", from)
    const next = end < 0 ? text.length : end + 1
    const line = text.slice(from, next).trimEnd()
    if (fence) {
      const closing = line.trimStart()
      if (closing.startsWith(fence.marks) && closing === closing[0].repeat(closing.length)) close(from)
    } else {
      // No line of JSON reads as a fence, so one also ends a bracket that was never closed.
      const opening = FENCE.exec(line)
      if (opening) {
        close(from)
        fence = { marks: opening[1], word: opening[2].toLowerCase(), from: next }
      } else if (json !== null || JSON_START.test(line)) {
        json ??= from
        for (const found of line.matchAll(JSON_BRACKET)) {
          if (found[0] === "{" || found[0] === "[") depth++
          else if ((found[0] === "}" || found[0] === "]") && --depth === 0) {
            // What follows the closing bracket on its line is prose again.
            close(from + found.index + 1)
            break
          }
        }
      }
    }
    from = next
  }
  // A reply still being written can end inside a block.
  close(text.length)
  return blocks
}

function colored(text: string, lang: Lang | null, until = performance.now() + COLOR_MS): Piece[] {
  if (lang === "mixed" && colorable(text, lang)) {
    const out: Piece[] = []
    let at = 0
    for (const block of blocksOf(text)) {
      if (block.from > at) out.push({ text: text.slice(at, block.from) })
      for (const piece of colored(text.slice(block.from, block.to), block.lang, until)) out.push(piece)
      at = block.to
    }
    if (at < text.length) out.push({ text: text.slice(at) })
    return out
  }
  const grammar = lang && colorable(text, lang) ? Prism.languages[lang] : undefined
  if (!grammar) return text ? [{ text }] : []
  const out: Piece[] = []
  const walk = (node: string | PrismToken | Array<string | PrismToken>, kind: Kind | undefined) => {
    if (typeof node === "string") out.push(kind ? { text: node, kind } : { text: node })
    else if (Array.isArray(node)) for (const child of node) walk(child, kind)
    else walk(node.content, kindOf(node) ?? kind)
  }
  for (let from = 0; from < text.length; ) {
    if (performance.now() > until) {
      out.push({ text: text.slice(from) })
      break
    }
    const to = partEnd(text, from, lang!)
    walk(Prism.tokenize(text.slice(from, to), grammar), undefined)
    from = to
  }
  return out
}

const URL_TEXT = /https?:\/\/[^\s"'`<>()]+/g

function linked(pieces: Piece[]): Piece[] {
  return pieces.flatMap((piece) => {
    if (piece.kind !== undefined && piece.kind !== "string" && piece.kind !== "comment") return [piece]
    const out: Piece[] = []
    let at = 0
    for (const match of piece.text.matchAll(URL_TEXT)) {
      if (match.index > at) out.push({ ...piece, text: piece.text.slice(at, match.index) })
      out.push({ text: match[0], kind: "url" })
      at = match.index + match[0].length
    }
    if (!out.length) return [piece]
    if (at < piece.text.length) out.push({ ...piece, text: piece.text.slice(at) })
    return out
  })
}

// Hidden characters are found in the whole text first: a color boundary can fall between a carriage return and its
// line feed.
function marked(pieces: Piece[], text: string, showReturns?: boolean): Piece[] {
  const hidden = [...text.matchAll(showReturns ? HIDDEN_OR_RETURN : HIDDEN)]
  if (!hidden.length) return pieces
  const out: Piece[] = []
  let start = 0
  // Past the piece's start when a mark drawn with the piece before already holds its first unit.
  let drawn = 0
  let next = 0
  for (const piece of pieces) {
    const end = start + piece.text.length
    let at = Math.max(start, drawn)
    while (next < hidden.length && hidden[next].index < end) {
      const found = hidden[next]
      // A pattern can end a token between the two halves of one character; the mark is drawn with the first half.
      if (found.index >= at) {
        if (found.index > at) out.push({ ...piece, text: text.slice(at, found.index) })
        const code = found[0].codePointAt(0)!
        out.push({ text: hiddenName(code), hidden: code })
        at = found.index + found[0].length
      }
      next++
    }
    if (at < end) out.push({ ...piece, text: text.slice(at, end) })
    drawn = at
    start = end
  }
  return out
}

// A run of prose with its hidden characters named, and nothing colored.
export const hiddenPieces = (text: string): Piece[] => marked(text ? [{ text }] : [], text)

// Each line's pieces, its ending included, so the lines read back as the text. plain leaves even an address uncolored.
// until lets a view that colors one file in several stretches give them one share of time.
export function codeLines(text: string, lang: Lang | null, showReturns?: boolean, plain?: boolean, until?: number): Piece[][] {
  const lines: Piece[][] = []
  let line: Piece[] = []
  const pieces = plain ? (text ? [{ text }] : []) : linked(colored(text, lang, until))
  for (const piece of marked(pieces, text, showReturns)) {
    if (piece.hidden !== undefined || !piece.text.includes("\n")) {
      line.push(piece)
      continue
    }
    for (const part of piece.text.split(/(?<=\n)/)) {
      line.push({ ...piece, text: part })
      if (part.endsWith("\n")) {
        lines.push(line)
        line = []
      }
    }
  }
  if (line.length) lines.push(line)
  return lines
}

// The first chars of a command's text are the program it starts, marked apart so that it is read first.
export function withProgram(lines: Piece[][], chars: number): Piece[][] {
  let left = chars
  return lines.map((pieces) => pieces.flatMap((piece): Piece[] => {
    if (left <= 0) return [piece]
    if (piece.hidden !== undefined) {
      left -= String.fromCodePoint(piece.hidden).length
      return [piece]
    }
    const head: Piece = { text: piece.text.slice(0, left), kind: "program" }
    const rest = piece.text.slice(left)
    left -= head.text.length
    return rest ? [head, { ...piece, text: rest }] : [head]
  }))
}

// A line drawn without the line feed that codeLines leaves at its end.
export function unended(pieces: Piece[]): Piece[] {
  const last = pieces.at(-1)
  return last?.text.endsWith("\n") && last.hidden === undefined ? [...pieces.slice(0, -1), { ...last, text: last.text.slice(0, -1) }] : pieces
}

export const PAGE_LINES = 1000
export const PAGE_CHARS = 100_000

// continued: the page starts inside a line, so its first row has no number of its own.
export type Page = { from: number; to: number; line: number; continued: boolean }

// A text is drawn a page at a time, broken between lines where it can be: a file within its size limit can hold tens
// of thousands of lines, or one line of megabytes, and drawing it all at once stalls the window. marks finds what the
// caller draws as a mark and lineEnds what it numbers lines by. The text is read through once.
export function pagesOf(text: string, { marks = HIDDEN, lineEnds = /\n/g, lines = PAGE_LINES } = {}): Page[] {
  const pages: Page[] = []
  const found = text.matchAll(marks)
  // Where the next marks are, from index first on, read only as far as a page can reach.
  let ahead: number[] = []
  let first = 0
  const ends = text.matchAll(lineEnds)
  // Where the line being read ends.
  let end = 0
  let line = 1
  let continued = false
  for (let from = 0; from < text.length; ) {
    while (ahead[first] < from) first++
    if (first > PAGE_MARKS) {
      ahead = ahead.slice(first)
      first = 0
    }
    while (ahead.length - first <= PAGE_MARKS) {
      const mark = found.next()
      if (mark.done) break
      if (mark.value.index >= from) ahead.push(mark.value.index)
    }
    // A page ends before the first mark past its share.
    const limit = Math.min(from + PAGE_CHARS, ahead[first + PAGE_MARKS] ?? text.length)
    const start = line
    let to = from
    for (let count = 0; to < text.length && count < lines; count++) {
      while (end <= to) {
        const next = ends.next()
        end = next.done ? text.length : next.value.index + next.value[0].length
      }
      if (end > limit) break
      to = end
      line++
    }
    const whole = to > from
    if (!whole) {
      to = limit
      // Never between the two halves of one character, or between a carriage return and its line feed.
      if (/[\uD800-\uDBFF\r]/.test(text[to - 1])) to--
    }
    pages.push({ from, to, line: start, continued })
    continued = !whole
    from = to
  }
  return pages
}
