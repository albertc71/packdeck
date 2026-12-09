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

// Null when the reply holds no "files" list, so its text can only be shown as received.
export function liveFiles(reply: string): LiveFile[] | null {
  const start = reply.indexOf('"files"')
  if (start < 0) return null
  const open = reply.indexOf("[", start)
  if (open < 0) return null
  const files: LiveFile[] = []
  let at = open + 1
  while (at < reply.length) {
    while (at < reply.length && /[\s,]/.test(reply[at])) at++
    if (reply[at] !== "{") break
    at++
    const file: LiveFile = { path: "", text: "", bytes: 0, done: false }
    let finished = false
    while (at < reply.length && !finished) {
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
      if (key.value === "path") file.path = value.value
      else if (key.value === "text") file.text = value.value
    }
    if (file.path) files.push({ ...file, bytes: new TextEncoder().encode(file.text).length })
    if (!finished) break
  }
  return files
}
