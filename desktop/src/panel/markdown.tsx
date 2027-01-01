// The Markdown skill files use, drawn as elements. It never reads HTML, so a file cannot put its own markup in the panel.
import * as React from "react"

import { CodeView, copySource, FlagNotes, useFlags, withMarks } from "./code/view"
import { crowded, fenceLanguage } from "./code/text"
import type { LineFlag } from "../../../src/checks.ts"
import { frontMatter } from "./model"

// Inline Markdown: code, bold, italic, and links shown as text with their address, since the panel opens no pages.
function inline(value: string): React.ReactNode[] {
  const out: React.ReactNode[] = []
  let last = 0
  for (const match of value.matchAll(/(`[^`]+`|\*\*[^*]+\*\*|\*[^*]+\*|\[[^\]]+\]\([^)]+\))/g)) {
    out.push(withMarks(value.slice(last, match.index)))
    const token = match[0], key = out.length
    if (token.startsWith("`")) out.push(<code key={key}>{withMarks(token.slice(1, -1))}</code>)
    else if (token.startsWith("**")) out.push(<strong key={key}>{withMarks(token.slice(2, -2))}</strong>)
    else if (token.startsWith("*")) out.push(<em key={key}>{withMarks(token.slice(1, -1))}</em>)
    else out.push(withMarks(`${token.slice(1, token.indexOf("]"))} (${token.slice(token.indexOf("(") + 1, -1)})`))
    last = match.index! + token.length
  }
  out.push(withMarks(value.slice(last)))
  return out.map((node, key) => <React.Fragment key={key}>{node}</React.Fragment>)
}

// Spaces and tabs only: trim() would also drop hidden characters, which must be shown.
const tidy = (line: string) => line.replace(/^[ \t]+|[ \t]+$/g, "")

// The subset of Markdown skill files use: headings, paragraphs, lists and fenced code.
function markdown(text: string, file: string, flags: LineFlag[]): React.ReactNode[] {
  const { lines } = frontMatter(text)
  // The front matter is not drawn, so a block's numbers start past the lines it held.
  const skipped = text.split(/\r?\n/).length - lines.length
  const blocks: React.ReactNode[] = []
  type List = { tag: "ul" | "ol"; items: string[] }
  let paragraph: string[] = [], list = null as List | null, pre = null as { lines: string[]; line: number; lang: string } | null
  const flushPre = () => {
    if (!pre) return
    const code = pre.lines.map((item) => `${item}\n`).join("")
    blocks.push(<div key={blocks.length} className="mb-2.5"><CodeView text={code} file={file} lang={fenceLanguage(pre.lang, code)} checked={text} startLine={pre.line} flags={flags} /></div>)
    pre = null
  }
  const flushParagraph = () => { if (paragraph.length) { blocks.push(<p key={blocks.length}>{inline(paragraph.join(" "))}</p>); paragraph = [] } }
  const flushList = () => {
    if (!list) return
    const List = list.tag
    blocks.push(<List key={blocks.length}>{list.items.map((item, i) => <li key={i}>{inline(item)}</li>)}</List>)
    list = null
  }
  const flush = () => { flushParagraph(); flushList() }
  for (const [index, line] of lines.entries()) {
    const fence = /^\s*```+\s*([\w+-]*)/.exec(line)
    if (fence) {
      flush()
      if (pre) flushPre()
      else pre = { lines: [], line: skipped + index + 2, lang: fence[1].toLowerCase() }
      continue
    }
    if (pre) { pre.lines.push(line); continue }
    if (!tidy(line)) { flush(); continue }
    const heading = /^(#{1,6})[ \t]+([^]+?)[ \t]*#*[ \t]*$/.exec(line)
    if (heading) {
      flush()
      // A part of the panel is already headed by an h3, so the file's own headings start below it.
      const Heading = `h${Math.min(6, heading[1].length + 3)}` as "h4"
      blocks.push(<Heading key={blocks.length}>{inline(heading[2])}</Heading>)
      continue
    }
    const item = /^[ \t]*(?:([-+*])[ \t]+|(\d+)\.[ \t]+)([^]*)$/.exec(line)
    if (item) {
      flushParagraph()
      const tag = item[2] ? "ol" : "ul"
      if ((list as List | null)?.tag !== tag) { flushList(); list = { tag, items: [] } }
      ;(list as List).items.push(item[3])
      continue
    }
    flushList()
    paragraph.push(tidy(line))
  }
  // An unclosed fence still shows its lines.
  flush()
  flushPre()
  return blocks
}

const drawn = "document text-[13px] leading-relaxed text-sidebar-foreground [overflow-wrap:anywhere] [&_:is(h4,h5,h6)]:mt-4 [&_:is(h4,h5,h6)]:mb-1.5 [&_:is(h4,h5,h6)]:text-sm [&_:is(h4,h5,h6)]:font-semibold [&_:is(h4,h5,h6)]:text-foreground [&_h4:first-child]:mt-0 [&_p]:mb-2.5 [&_:is(ul,ol)]:mb-2.5 [&_:is(ul,ol)]:pl-5 [&_ul]:list-disc [&_ol]:list-decimal [&_strong]:text-foreground [&_code]:rounded-[5px] [&_code]:bg-secondary [&_code]:px-[5px] [&_code]:py-px [&_code]:font-mono [&_code]:text-xs [&_code]:text-foreground"

export const isMarkdown = (file: string) => /\.(?:md|markdown)$/i.test(file)

export function Markdown({ text, file }: { text: string; file: string }) {
  return crowded(text) ? <CodeView text={text} file={file} /> : <Rendered text={text} file={file} />
}

function Rendered({ text, file }: { text: string; file: string }) {
  const { flags, failed } = useFlags(file, text)
  const blocks = React.useMemo(() => markdown(text, file, flags), [text, file, flags])
  if (!blocks.length) return <p>This file has no text.</p>
  return (
    <div className="grid grid-cols-[minmax(0,1fr)] gap-2.5">
      <div className={drawn} onCopy={(event) => copySource(event, "p, li, h4, h5, h6, pre")}>{blocks}</div>
      <FlagNotes flags={flags} failed={failed} />
    </div>
  )
}
