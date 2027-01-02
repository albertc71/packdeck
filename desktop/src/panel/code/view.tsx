// The one place Packdeck shows code: colored by language, numbered, with hidden characters named and flagged lines
// said in words. What it draws reads back as the text it was given, and a copy out of it is that text.
import * as React from "react"

import { TriangleAlertIcon } from "@/components/icons"
import { Button } from "@/components/ui/button"

import type { LineFlag } from "../../../../src/checks.ts"
import { request } from "../model"
import { HIDDEN } from "./hidden"
import { blocksOf, codeLines, colorable, crowded, HIDDEN_OR_RETURN, hiddenPieces, languageOf, pagesOf, PAGE_LINES, withProgram, type Lang, type Piece } from "./text"

export function Pieces({ pieces }: { pieces: Piece[] }) {
  return <>{pieces.map((piece, at) => piece.hidden !== undefined
    ? <span key={at} className="code-hidden" data-cp={piece.hidden} title={`Hidden character U+${piece.hidden.toString(16).toUpperCase().padStart(4, "0")}`}>{piece.text}</span>
    : piece.kind ? <span key={at} className={`code-${piece.kind}`}>{piece.text}</span> : <React.Fragment key={at}>{piece.text}</React.Fragment>)}</>
}

export const withMarks = (text: string): React.ReactNode => {
  const pieces = hiddenPieces(text)
  return pieces.some((piece) => piece.hidden !== undefined) ? <Pieces pieces={pieces} /> : text
}

const ENDINGS: Record<string, string> = { CRLF: "\r\n", CR: "\r", LF: "\n" }

// What a selection stands for in the file: a mark gives back its character or its line ending. row names a drawn line
// that holds no line ending of its own, so one is put back between two of them.
export function selectedSource(root: Element, range: Range, row?: string): string {
  const walker = root.ownerDocument.createTreeWalker(root, 4 /* NodeFilter.SHOW_TEXT */)
  let out = ""
  let last: Element | null = null
  // An ending mark gives the line's ending, so the line feed drawn or put back after it is not added again.
  let ended = false
  for (let node = walker.nextNode() as Text | null; node; node = walker.nextNode() as Text | null) {
    if (!range.intersectsNode(node)) continue
    const from = node === range.startContainer ? range.startOffset : 0
    const to = node === range.endContainer ? range.endOffset : node.data.length
    // What a view draws beside the file's text, such as a sign that a line was added.
    if (from >= to || node.parentElement!.closest("[data-skip]")) continue
    const at = row ? node.parentElement!.closest(row) : null
    if (last && at && at !== last && !ended) out += "\n"
    last = at ?? last
    const ending = node.parentElement!.closest("[data-ending]")
    if (ending) {
      const real = ENDINGS[ending.getAttribute("data-ending")!] ?? ""
      // A drawn line feed after the ending's mark stands for the same ending.
      const feed = node.data === "\n"
      if (!(feed && ended)) out += real
      ended = !feed && real !== ""
      continue
    }
    const mark = node.parentElement!.closest("[data-cp]")
    out += mark ? String.fromCodePoint(Number(mark.getAttribute("data-cp"))) : node.data.slice(ended && node.data[from] === "\n" ? from + 1 : from, to)
    ended = false
  }
  return out
}

// Copies the file's own characters where the selection holds a mark or crosses drawn lines.
export function copySource(event: React.ClipboardEvent<Element>, row?: string): void {
  const root = event.currentTarget
  const selection = root.ownerDocument.defaultView?.getSelection()
  if (!selection || selection.isCollapsed || !selection.rangeCount) return
  const range = selection.getRangeAt(0)
  if (!root.contains(range.commonAncestorContainer)) return
  // Lines that are elements of their own copy well enough as they are, unless a mark stands in for a character.
  if (row && ![...root.querySelectorAll("[data-cp], [data-ending]")].some((mark) => range.intersectsNode(mark))) return
  event.preventDefault()
  event.clipboardData.setData("text/plain", selectedSource(root, range, row))
}

const NO_FLAGS: LineFlag[] = []

// The marks the checks give a text, asked of the engine so the view and the Safety check read by one rule.
export function useFlags(file: string | null | undefined, text: string): { flags: LineFlag[]; failed: boolean } {
  const [answer, setAnswer] = React.useState<{ file: string; text: string; flags: LineFlag[] | null } | null>(null)
  React.useEffect(() => {
    if (!file) return
    let live = true
    request("packdeck.code.flags", { file, text }).then(
      (flags: LineFlag[]) => { if (live) setAnswer({ file, text, flags }) },
      () => { if (live) setAnswer({ file, text, flags: null }) },
    )
    return () => { live = false }
  }, [file, text])
  const current = answer && answer.file === file && answer.text === text ? answer : null
  return { flags: current?.flags ?? NO_FLAGS, failed: current?.flags === null }
}

const NAMED_LINES = 5

const listed = (lines: number[]) => {
  if (lines.length > NAMED_LINES) return `${lines.slice(0, NAMED_LINES).join(", ")} and ${lines.length - NAMED_LINES} more`
  return `${lines.slice(0, -1).join(", ")} and ${lines.at(-1)}`
}

// Each reason once, with the lines it was found on.
export function flagSentences(flags: LineFlag[]): string[] {
  const byReason = new Map<string, number[]>()
  for (const { line, reason } of flags) {
    const lines = byReason.get(reason)
    if (lines) lines.push(line)
    else byReason.set(reason, [line])
  }
  return [...byReason].map(([reason, lines]) => lines.length === 1 ? `Line ${lines[0]} ${reason}` : `Lines ${listed(lines)}: ${reason}`)
}

export function FlagNotes({ flags, failed }: { flags: LineFlag[]; failed?: boolean }) {
  const sentences = failed ? ["The check of these lines could not run"] : flagSentences(flags)
  if (!sentences.length) return null
  return (
    <ul aria-label="Flagged lines" className="grid list-none gap-1 p-0 text-[13px] text-warning-foreground">
      {sentences.map((sentence) => (
        <li key={sentence} className="flex gap-2"><TriangleAlertIcon aria-hidden className="mt-0.5 size-3.5 shrink-0" />{sentence}</li>
      ))}
    </ul>
  )
}

// A message in a conversation reads as prose, and in the viewer once it holds code or JSON.
export function Message({ text }: { text: string }) {
  const code = React.useMemo(() => blocksOf(text).length > 0 || crowded(text), [text])
  return code
    ? <CodeView text={text} lang="mixed" checkAs={null} />
    : <div className="whitespace-pre-wrap [overflow-wrap:anywhere]" onCopy={(event) => copySource(event)}>{withMarks(text)}</div>
}

export function selectAllWithin(event: React.KeyboardEvent<HTMLElement>): void {
  if (event.target !== event.currentTarget || !(event.ctrlKey || event.metaKey) || event.shiftKey || event.altKey || event.key.toLowerCase() !== "a") return
  event.preventDefault()
  event.currentTarget.ownerDocument.defaultView?.getSelection()?.selectAllChildren(event.currentTarget)
}

export type CodeViewProps = {
  text: string
  // The file the text came from, which names its language and what the checks read it as.
  file?: string
  lang?: Lang | null
  // The name the checks read it under, when that is not file; null leaves the lines unchecked.
  checkAs?: string | null
  // The text is a part of checked, starting at line startLine of it.
  checked?: string
  startLine?: number
  testId?: string
  label?: string
  tall?: boolean
  // How high the box grows before it scrolls.
  height?: string
  boxRef?: React.Ref<HTMLPreElement>
  onScroll?: (box: HTMLPreElement, lastPage: boolean) => void
  // Given for a reply still being written, which keeps the page in view while more arrives: true follows the last one.
  followEnd?: boolean
  onTurnPage?: () => void
  // The marks of a text the caller has already asked about, drawn without their sentences.
  flags?: LineFlag[]
  // Name a carriage return before a line feed too, rather than reading the two as one line ending.
  showReturns?: boolean
  // How many of a command's first characters name the program it starts.
  program?: number
}

export function CodeView({ text, file, lang, checkAs = file ?? null, checked = text, startLine = 1, testId, label, tall, height = "max-h-80", boxRef, onScroll, followEnd, onTurnPage, showReturns, flags: given, program = 0 }: CodeViewProps) {
  const language = React.useMemo(() => lang === undefined ? languageOf(file, checked) : lang, [lang, file, checked])
  const marks = showReturns ? HIDDEN_OR_RETURN : HIDDEN
  // A crowded text is cut into pages inside its lines, which the colored whole is not.
  const full = React.useMemo(() => crowded(text, marks), [text, marks])
  const colors = React.useMemo(() => !full && colorable(text, language), [full, text, language])
  const pages = React.useMemo(() => pagesOf(text, { marks }), [text, marks])
  const all = React.useMemo(() => colors ? codeLines(text, language, showReturns) : null, [text, language, colors, showReturns])
  const [turned, setTurned] = React.useState({ text, page: 0 })
  const last = Math.max(0, pages.length - 1)
  if (followEnd && turned.page !== last) setTurned({ text, page: last })
  // Another text starts from its first page, also when an earlier one comes back.
  else if (followEnd === undefined && turned.text !== text) setTurned({ text, page: 0 })
  const at = followEnd !== undefined || turned.text === text ? Math.min(turned.page, last) : 0
  const turn = (to: number) => { onTurnPage?.(); setTurned({ text, page: to }) }
  const page = pages[at]
  // A colored text is read whole, so a string or comment that runs over a page break keeps its color.
  const rows = React.useMemo(() => {
    if (!page) return []
    if (all) return all.slice(page.line - 1, page.line - 1 + PAGE_LINES)
    return codeLines(text.slice(page.from, page.to), null, showReturns, true)
  }, [all, page, text, showReturns])
  const drawn = React.useMemo(() => program && at === 0 ? withProgram(rows, program) : rows, [rows, program, at])
  const asked = useFlags(given ? null : checkAs, checked)
  const flags = given ?? asked.flags
  const flagged = React.useMemo(() => new Set(flags.map((flag) => flag.line)), [flags])
  const shown = flags.filter((flag) => flag.line >= startLine)
  const first = startLine + (page?.line ?? 1) - 1
  const digits = String(first + rows.length).length
  return (
    <div className="grid grid-cols-[minmax(0,1fr)] gap-1.5">
      {pages.length > 1 ? (
        <div className="flex flex-wrap items-center gap-2 text-xs">
          <Button type="button" size="sm" variant="outline" aria-label="Previous lines" disabled={at === 0} onClick={() => turn(at - 1)}>Previous lines</Button>
          <Button type="button" size="sm" variant="outline" aria-label="Next lines" disabled={at === pages.length - 1} onClick={() => turn(at + 1)}>Next lines</Button>
          <span aria-live="polite">{`Page ${at + 1} of ${pages.length}`}</span>
        </div>
      ) : null}
      {!colors && language ? <p className="text-xs text-muted-foreground">{full ? "So much here is hidden characters that it is shown as plain text." : "Too long to color, so it is shown as plain text."}</p> : null}
      <pre key={at} ref={boxRef} data-testid={testId} aria-label={label} tabIndex={0} className={`code-box ${tall ? "" : `${height} overflow-auto`}`}
        onScroll={onScroll ? (event) => onScroll(event.currentTarget, at === last) : undefined}
        style={{ "--code-gutter": `${digits}ch` } as React.CSSProperties} onCopy={(event) => copySource(event)} onKeyDown={selectAllWithin}>
        {drawn.map((pieces, row) => {
          const number = first + row
          return (
            <span key={row} className="code-line" data-n={row === 0 && page?.continued ? "" : number} data-flagged={flagged.has(number) ? "" : undefined}><Pieces pieces={pieces} /></span>
          )
        })}
      </pre>
      {given ? null : <FlagNotes flags={shown} failed={asked.failed} />}
    </div>
  )
}
