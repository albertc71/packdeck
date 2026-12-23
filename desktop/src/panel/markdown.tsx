// The Markdown skill files use, drawn as elements. It never reads HTML, so a file cannot put its own markup in the panel.
import * as React from "react"

import { frontMatter } from "./model"

// Inline Markdown: code, bold, italic, and links shown as text with their address, since the panel opens no pages.
function inline(value: string): React.ReactNode[] {
  const out: React.ReactNode[] = []
  let last = 0
  for (const match of value.matchAll(/(`[^`]+`|\*\*[^*]+\*\*|\*[^*]+\*|\[[^\]]+\]\([^)]+\))/g)) {
    out.push(value.slice(last, match.index))
    const token = match[0], key = out.length
    if (token.startsWith("`")) out.push(<code key={key}>{token.slice(1, -1)}</code>)
    else if (token.startsWith("**")) out.push(<strong key={key}>{token.slice(2, -2)}</strong>)
    else if (token.startsWith("*")) out.push(<em key={key}>{token.slice(1, -1)}</em>)
    else out.push(`${token.slice(1, token.indexOf("]"))} (${token.slice(token.indexOf("(") + 1, -1)})`)
    last = match.index! + token.length
  }
  out.push(value.slice(last))
  return out
}

// The subset of Markdown skill files use: headings, paragraphs, lists and fenced code.
function markdown(text: string): React.ReactNode[] {
  const { lines } = frontMatter(text)
  const blocks: React.ReactNode[] = []
  type List = { tag: "ul" | "ol"; items: string[] }
  let paragraph: string[] = [], list = null as List | null, pre = null as string[] | null
  const flushParagraph = () => { if (paragraph.length) { blocks.push(<p key={blocks.length}>{inline(paragraph.join(" "))}</p>); paragraph = [] } }
  const flushList = () => {
    if (!list) return
    const List = list.tag
    blocks.push(<List key={blocks.length}>{list.items.map((item, i) => <li key={i}>{inline(item)}</li>)}</List>)
    list = null
  }
  const flush = () => { flushParagraph(); flushList() }
  for (const line of lines) {
    if (/^\s*```/.test(line)) {
      flush()
      if (pre) { blocks.push(<pre key={blocks.length}>{pre.map((item) => `${item}\n`).join("")}</pre>); pre = null } else pre = []
      continue
    }
    if (pre) { pre.push(line); continue }
    if (!line.trim()) { flush(); continue }
    const heading = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line)
    if (heading) {
      flush()
      // A part of the panel is already headed by an h3, so the file's own headings start below it.
      const Heading = `h${Math.min(6, heading[1].length + 3)}` as "h4"
      blocks.push(<Heading key={blocks.length}>{inline(heading[2])}</Heading>)
      continue
    }
    const item = /^\s*(?:([-+*])\s+|(\d+)\.\s+)(.*)$/.exec(line)
    if (item) {
      flushParagraph()
      const tag = item[2] ? "ol" : "ul"
      if ((list as List | null)?.tag !== tag) { flushList(); list = { tag, items: [] } }
      ;(list as List).items.push(item[3])
      continue
    }
    flushList()
    paragraph.push(line.trim())
  }
  // An unclosed fence still shows its lines.
  flush()
  if (pre) blocks.push(<pre key={blocks.length}>{(pre as string[]).map((item) => `${item}\n`).join("")}</pre>)
  return blocks
}

const drawn = "document text-[13px] leading-relaxed text-sidebar-foreground [overflow-wrap:anywhere] [&_:is(h4,h5,h6)]:mt-4 [&_:is(h4,h5,h6)]:mb-1.5 [&_:is(h4,h5,h6)]:text-sm [&_:is(h4,h5,h6)]:font-semibold [&_:is(h4,h5,h6)]:text-foreground [&_h4:first-child]:mt-0 [&_p]:mb-2.5 [&_:is(ul,ol)]:mb-2.5 [&_:is(ul,ol)]:pl-5 [&_ul]:list-disc [&_ol]:list-decimal [&_strong]:text-foreground [&_code]:rounded-[5px] [&_code]:bg-secondary [&_code]:px-[5px] [&_code]:py-px [&_code]:font-mono [&_code]:text-xs [&_code]:text-foreground [&_pre]:mb-2.5 [&_pre]:rounded-lg [&_pre]:bg-secondary [&_pre]:px-3 [&_pre]:py-2.5 [&_pre]:font-mono [&_pre]:text-xs [&_pre]:whitespace-pre-wrap [&_pre]:text-foreground"

export const isMarkdown = (file: string) => /\.(?:md|markdown)$/i.test(file)

export function Markdown({ text }: { text: string }) {
  const blocks = React.useMemo(() => markdown(text), [text])
  return blocks.length ? <div className={drawn}>{blocks}</div> : <p>This file has no text.</p>
}
