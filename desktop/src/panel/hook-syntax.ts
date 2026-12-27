type Tone = "key" | "string" | "literal" | "comment" | "plain"
type Piece = { text: string; tone: Tone }

// An unfinished single or double quote stops at the line break. Backtick
// strings can span lines, so their contents stay together across breaks.
const quoted = /"(?:\\.|[^"\\\r\n])*"?|'(?:\\.|[^'\\\r\n])*'?|`(?:\\[\s\S]|[^`\\])*`?/

const literal = /\$\w+|\b(?:true|false|null|undefined|True|False|None)\b|-?\b\d+(?:\.\d+)?(?:[eE][+-]?\d+)?\b/
const keyword = /\b(?:import|export|from|as|const|let|var|function|async|await|return|throw|try|catch|finally|new|class|def|if|then|elif|else|fi|for|in|while|do|done|case|esac|break|continue|echo|printf|exit|print|set|local)\b/

function scanner(comment: RegExp) {
  return new RegExp(`(${quoted.source})|(${comment.source})|(${literal.source})|${keyword.source}`, "g")
}

const slashComments = scanner(/^#!.*|\/\*[\s\S]*?(?:\*\/|$)|\/\/.*/)
const hashComments = scanner(/#.*/)
const shellComments = scanner(/(?<![^\s;|&()<>])#.*/)

function tokensFor(path: string, text: string) {
  const shebang = /^#!.*/.exec(text)?.[0]
  if (shebang ? /\b(?:ba|da|k|z|fi)?sh\b/.test(shebang) : /\.(?:ba|da|k|z|fi)?sh$/i.test(path)) return shellComments
  if (shebang ? /\b(?:python[\d.]*|ruby|perl|pwsh)\b/.test(shebang) : /\.(?:pyw?|rb|pl|ps1|ya?ml|toml)$/i.test(path)) return hashComments
  return slashComments
}

function toneOf(match: RegExpExecArray, source: string, end: number): Tone {
  if (match[1]) return /^\s*:/.test(source.slice(end)) ? "key" : "string"
  if (match[2]) return "comment"
  if (match[3]) return "literal"
  return "key"
}

export function hookSyntax(source: string, path: string): Piece[] {
  // Limit both work before the first match and the DOM size. Leave the match
  // at the scan boundary with the plain tail in case the token continues.
  const prefix = source.slice(0, 64 * 1024)
  const pieces: Piece[] = []
  let start = 0
  try {
    for (const match of prefix.matchAll(tokensFor(path, prefix))) {
      const end = match.index + match[0].length
      if (pieces.length >= 10000 || (end === prefix.length && end < source.length)) break
      if (match.index > start) pieces.push({ text: prefix.slice(start, match.index), tone: "plain" })
      pieces.push({ text: match[0], tone: toneOf(match, prefix, end) })
      start = end
    }
  } catch (error) {
    // A regexp stack limit must not prevent inspecting the original file.
    if (!(error instanceof RangeError)) throw error
    return [{ text: source, tone: "plain" }]
  }
  if (start < source.length) pieces.push({ text: source.slice(start), tone: "plain" })
  return pieces
}
