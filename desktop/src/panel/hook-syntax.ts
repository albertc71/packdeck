type Tone = "key" | "string" | "literal" | "comment" | "plain"
type Piece = { text: string; tone: Tone }

// Read quoted text before looking for comment markers or keywords inside it. An
// unfinished quote consumes the rest of its line rather than rescanning it.
const quoted = /"(?:\\.|[^"\\\r\n])*"?|'(?:\\.|[^'\\\r\n])*'?|`(?:\\[\s\S]|[^`\\])*`?/
const comment = /\/\*[\s\S]*?(?:\*\/|$)|\/\/.*|#.*/
const literal = /\$\w+|\b(?:true|false|null|undefined|True|False|None)\b|-?\b\d+(?:\.\d+)?(?:[eE][+-]?\d+)?\b/
const keyword = /\b(?:import|export|from|as|const|let|var|function|async|await|return|throw|try|catch|finally|new|class|def|if|then|elif|else|fi|for|in|while|do|done|case|esac|break|continue|echo|printf|exit|print|set|local)\b/
const tokens = new RegExp(`(${quoted.source})|(${comment.source})|(${literal.source})|${keyword.source}`, "g")

function toneOf(match: RegExpExecArray, source: string, end: number): Tone {
  if (match[1]) return /^\s*:/.test(source.slice(end)) ? "key" : "string"
  if (match[2]) return "comment"
  if (match[3]) return "literal"
  return "key"
}

export function hookSyntax(source: string): Piece[] {
  const pieces: Piece[] = []
  let start = 0
  for (const match of source.matchAll(tokens)) {
    // A source file can be several megabytes. Bound the number of elements the
    // Inspector creates, leaving the entire remaining text selectable and visible.
    if (pieces.length >= 10000) break
    if (match.index > start) pieces.push({ text: source.slice(start, match.index), tone: "plain" })
    start = match.index + match[0].length
    pieces.push({ text: match[0], tone: toneOf(match, source, start) })
  }
  if (start < source.length) pieces.push({ text: source.slice(start), tone: "plain" })
  return pieces
}
