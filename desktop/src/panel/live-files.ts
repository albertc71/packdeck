// A build reply is {"files":[{"path":"…","text":"…"}]}. While it is still being written this reads the files whose
// path has arrived, each with the text so far and whether its object has closed. It reads the text only to show it;
// the checked reply is the engine's own parse of the whole reply.
export type LiveFile = { path: string; text: string; bytes: number; done: boolean }

const ESCAPES: Record<string, string> = { n: "\n", t: "\t", r: "\r", b: "\b", f: "\f", "/": "/", "\\": "\\", '"': '"' }

// Reads a string whose opening quote is at index; an unfinished string gives what has arrived and closed false.
function readString(text: string, index: number): { value: string; end: number; closed: boolean } {
  let value = ""
  let at = index + 1
  while (at < text.length) {
    const char = text[at]
    if (char === '"') return { value, end: at + 1, closed: true }
    if (char !== "\\") { value += char; at++; continue }
    const next = text[at + 1]
    if (next === undefined) break
    if (next === "u") {
      const hex = text.slice(at + 2, at + 6)
      if (hex.length < 4) break
      value += String.fromCharCode(parseInt(hex, 16) || 0)
      at += 6
    } else {
      value += ESCAPES[next] ?? next
      at += 2
    }
  }
  return { value, end: text.length, closed: false }
}

const blank = (text: string, at: number) => { while (at < text.length && /\s/.test(text[at])) at++; return at }

// Past one JSON value that is not a string: a number or word, or an object or array with its strings read as strings.
// Null when the value has not ended yet.
function skipValue(text: string, start: number): number | null {
  let at = start
  let depth = 0
  while (at < text.length) {
    const char = text[at]
    if (char === '"') {
      const string = readString(text, at)
      if (!string.closed) return null
      at = string.end
      if (depth === 0) return at
      continue
    }
    if (char === "{" || char === "[") depth++
    else if (char === "}" || char === "]") { if (depth === 0) return at; depth-- ; if (depth === 0) return at + 1 }
    else if (char === "," && depth === 0) return at
    at++
  }
  return null
}

// Where the list of the top-level "files" property starts, found by reading the object's own keys, so a "files" or a
// bracket inside another property's text is not taken for it. -1 when the reply has no such list yet.
function filesStart(reply: string): number {
  let at = blank(reply, 0)
  if (reply.startsWith("```")) at = blank(reply, reply.indexOf("\n") < 0 ? reply.length : reply.indexOf("\n") + 1)
  if (reply[at] !== "{") return -1
  at++
  while (at < reply.length) {
    at = blank(reply, at)
    if (reply[at] === ",") { at++; continue }
    if (reply[at] !== '"') return -1
    const key = readString(reply, at)
    if (!key.closed) return -1
    at = blank(reply, key.end)
    if (reply[at] !== ":") return -1
    at = blank(reply, at + 1)
    if (key.value === "files") return reply[at] === "[" ? at + 1 : -1
    const next = skipValue(reply, at)
    if (next === null) return -1
    at = next
  }
  return -1
}

// Null when the reply holds no top-level "files" list, so its text can only be shown as received.
export function liveFiles(reply: string): LiveFile[] | null {
  const open = filesStart(reply)
  if (open < 0) return null
  const files: LiveFile[] = []
  let at = open
  while (at < reply.length) {
    while (at < reply.length && /[\s,]/.test(reply[at])) at++
    if (reply[at] !== "{") break
    at++
    const file: LiveFile = { path: "", text: "", bytes: 0, done: false }
    let pathClosed = false
    let finished = false
    while (at < reply.length) {
      while (at < reply.length && /[\s,]/.test(reply[at])) at++
      if (reply[at] === "}") { file.done = true; at++; finished = true; break }
      if (reply[at] !== '"') { at = reply.length; break }
      const key = readString(reply, at)
      if (!key.closed) { at = reply.length; break }
      at = key.end
      while (at < reply.length && /[\s:]/.test(reply[at])) at++
      if (reply[at] !== '"') { at = reply.length; break }
      const value = readString(reply, at)
      at = value.end
      if (key.value === "path") { file.path = value.value; pathClosed = value.closed }
      else if (key.value === "text") file.text = value.value
    }
    if (file.path && pathClosed) files.push({ ...file, bytes: new TextEncoder().encode(file.text).length })
    if (!finished) break
  }
  return files
}
