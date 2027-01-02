// What a pack update would change, shown before it replaces anything. Words shared with the packdeck command are in
// src/update-words.ts.
import * as React from "react"

import { ChevronDownIcon, ChevronLeftIcon, ChevronRightIcon, FileIcon, GlobeIcon, LockIcon, ServerIcon, TerminalIcon, TriangleAlertIcon, WebhookIcon } from "@/components/icons"
import { Alert, AlertDescription } from "@/components/ui/alert"
import { Button } from "@/components/ui/button"

import type { LineFlag } from "../../../src/checks.ts"
import { INVISIBLE, type DiffRow } from "../../../src/line-diff.ts"
import type { ReviewAccess, ReviewFile, ReviewPart } from "../../../src/update-review.ts"
import { accessLine, CUT_WARNINGS, filesLine, partGroups, versionLine, warningPlace, warningsLine } from "../../../src/update-words.ts"
import { HIDDEN as HIDDEN_IN_CODE } from "./code/hidden"
import { codeLines, colorable, COLOR_MS, crowded, hiddenPieces, languageOf, PAGE_CHARS, PAGE_LINES, PAGE_MARKS, pagesOf, unended, type Piece } from "./code/text"
import { CodeView, copySource, FlagNotes, Pieces, selectAllWithin } from "./code/view"
import { EndingMark } from "./diff-view"
import { COLUMN, MEDIUM, QUIET } from "./home-parts"
import { holdsText } from "./item-panel"
import { shownView, usePanel, type PendingUpdate } from "./panel-state"
import { VIEW_NAMES } from "./shell"

const HIDDEN = new RegExp(`(${INVISIBLE.source})`)

// A character that would hide or reorder what is read is drawn as its boxed code point, which no file text can pass for.
function Shown({ text }: { text: string }) {
  return <>{text.split(HIDDEN).map((piece, index) => index % 2
    ? <EndingMark key={index} end={`U+${piece.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}`} />
    : piece)}</>
}

const jumps = (row: DiffRow, last: { left: number; right: number }) =>
  (row.left !== undefined && row.left.n > last.left + 1) || (row.right !== undefined && row.right.n > last.right + 1)

// The shown rows as the shared code viewer reads them. Each stretch between two gaps is colored on its own, so a string
// left open before a gap cannot color what follows it; a removed line is read among the old file's lines, every other
// among the new one's. The whole file has the viewer's one share of time and size, and past it its lines stay plain.
function readRows(rows: DiffRow[], path: string) {
  const gaps = new Set<DiffRow>()
  const stretches: DiffRow[][] = []
  const last = { left: 0, right: 0 }
  for (const row of rows) {
    if (stretches.length && jumps(row, last)) gaps.add(row)
    if (!stretches.length || gaps.has(row)) stretches.push([])
    stretches.at(-1)!.push(row)
    if (row.left) last.left = row.left.n
    if (row.right) last.right = row.right.n
  }
  const all = rows.map((row) => (row.right ?? row.left)!.text).join("\n")
  const language = languageOf(path, rows.flatMap((row) => row.right ? [row.right.text] : []).join("\n") || all)
  const full = crowded(all)
  const plain = full || !colorable(all, language)
  const colors = new Map<DiffRow, Piece[]>()
  const until = performance.now() + COLOR_MS
  if (!plain) for (const stretch of stretches) for (const side of ["left", "right"] as const) {
    const had = stretch.filter((row) => row[side])
    const lines = codeLines(had.map((row) => row[side]!.text).join("\n"), language, false, false, until)
    had.forEach((row, at) => { if (side === "right" || !row.right) colors.set(row, unended(lines[at] ?? [])) })
  }
  const note = !plain || !language ? null : full ? "So much here is hidden characters that it is shown as plain text." : "Too long to color, so it is shown as plain text."
  return { gaps, colors, note, pages: pagesOfRows(rows) }
}

// A line, or the stretch of a very long one that a page holds.
type Part = { row: DiffRow; from: number; to: number }

// A page draws at most what the code viewer does: so many lines, characters and named hidden characters.
function pagesOfRows(rows: DiffRow[]): Part[][] {
  const pages: Part[][] = [[]]
  let chars = 0
  let marks = 0
  for (const row of rows) {
    const { text } = (row.right ?? row.left)!
    for (const { from, to } of text ? pagesOf(text) : [{ from: 0, to: 0 }]) {
      const found = text.slice(from, to).match(HIDDEN_IN_CODE)?.length ?? 0
      const page = pages.at(-1)!
      if (page.length && (page.length >= PAGE_LINES || chars + to - from > PAGE_CHARS || marks + found > PAGE_MARKS)) {
        pages.push([])
        chars = 0
        marks = 0
      }
      pages.at(-1)!.push({ row, from, to })
      chars += to - from
      marks += found
    }
  }
  return pages
}

// The tint alone: the text keeps its syntax colors.
const TINT = { removed: "bg-warning-soft", added: "bg-success-soft", same: "text-muted-foreground" } as const
const SIGN = { removed: ["-", "text-warning-foreground", "Removed line"], added: ["+", "text-success-foreground", "Added line"], same: ["", "", ""] } as const

const NO_FLAGS: LineFlag[] = []

// A box below the fold reads and draws its lines once it comes into view or the keyboard reaches it, so however many
// files a pack runs, opening the review draws only those on screen.
function useSeen(later: boolean) {
  const box = React.useRef<HTMLDivElement>(null)
  const [seen, setSeen] = React.useState(() => !later || typeof IntersectionObserver === "undefined")
  React.useEffect(() => {
    if (seen) return
    const observer = new IntersectionObserver((entries) => { if (entries.some((entry) => entry.isIntersecting)) setSeen(true) })
    observer.observe(box.current!)
    return () => observer.disconnect()
  }, [seen])
  return { box, seen, ready: () => setSeen(true) }
}

function Rows({ path, rows, flags = NO_FLAGS, later = false }: { path: string; rows: DiffRow[]; flags?: LineFlag[]; later?: boolean }) {
  const { box, seen, ready } = useSeen(later)
  const read = React.useMemo(() => seen ? readRows(rows, path) : null, [rows, path, seen])
  const pages = read?.pages ?? []
  const [turned, setTurned] = React.useState(0)
  const at = Math.max(0, Math.min(turned, pages.length - 1))
  // A file is cut into pages only once it is read, so its page buttons can appear after the keyboard is already on its
  // box. Where Tab brought it there from above, releasing the key goes on to the button it would have met first. A click
  // or other direct focus stays where it was put.
  const passed = React.useRef(false)
  const next = React.useRef<HTMLButtonElement>(null)
  const enter = (event: React.FocusEvent<HTMLElement>) => {
    const from = event.relatedTarget as Node | null
    passed.current = !seen && !!from && !!(from.compareDocumentPosition(event.currentTarget) & 4 /* Node.DOCUMENT_POSITION_FOLLOWING */)
    ready()
  }
  const arrived = (event: React.KeyboardEvent) => {
    if (event.key === "Tab" && !event.shiftKey && passed.current) next.current?.focus()
  }
  const flagged = new Set(flags.map((flag) => flag.line))
  const digits = String(Math.max(0, ...rows.map((row) => (row.right ?? row.left)!.n))).length
  return (
    <>
      {pages.length > 1 ? (
        <div className="flex flex-wrap items-center gap-2 px-3 py-1.5 text-xs">
          <Button type="button" size="sm" variant="outline" aria-label={`Previous lines of ${path}`} disabled={at === 0} onClick={() => setTurned(at - 1)}>Previous lines</Button>
          <Button ref={next} type="button" size="sm" variant="outline" aria-label={`Next lines of ${path}`} disabled={at === pages.length - 1} onClick={() => setTurned(at + 1)}>Next lines</Button>
          <span aria-live="polite">{`Page ${at + 1} of ${pages.length}`}</span>
        </div>
      ) : null}
      {read?.note ? <p className="px-3 py-1 text-xs text-muted-foreground">{read.note}</p> : null}
      <div key={at} ref={box} onFocus={enter} onKeyUp={arrived} role="group" aria-label={`Changed lines of ${path}`} tabIndex={0} className="code-text max-h-72 overflow-auto py-1 outline-none focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
        style={{ "--code-gutter": `${digits}ch`, minHeight: read ? undefined : `min(${rows.length * 1.5}em, 18rem)` } as React.CSSProperties} onCopy={(event) => copySource(event)} onKeyDown={selectAllWithin}>
        {read && read.pages[at].map(({ row, from, to }, index) => {
          const line = (row.right ?? row.left)!
          const ending = line.end === "no line break" ? "none" : line.end ?? "LF"
          const marked = !!row.right && flagged.has(row.right.n)
          const endings = row.kind === "same" && row.left?.end !== row.right?.end ? `${row.left?.end ?? "LF"} now ${row.right?.end ?? "LF"}` : row.kind !== "same" ? line.end : undefined
          const [sign, tone, said] = SIGN[row.kind]
          return (
            <React.Fragment key={index}>
              {read.gaps.has(row) && !from ? <div data-skip className="px-3 text-muted-foreground select-none">…</div> : null}
              {/* A flagged line keeps the warning tint, which the side's own tint would cover. */}
              <div data-line={row.kind} data-flagged={marked ? "" : undefined} className={`code-cell flex gap-2 px-3 ${marked ? "" : TINT[row.kind]}`}>
                <span className="code-number-cell min-w-[var(--code-gutter)] shrink-0 text-right text-muted-foreground tabular-nums select-none" data-n={from ? "" : line.n} />
                <span aria-hidden="true" data-skip className={`w-2 shrink-0 select-none ${tone}`}>{sign}</span>
                {said ? <span data-skip className="sr-only select-none">{said}</span> : null}
                <span className="min-w-0 flex-1">
                  <Pieces pieces={(to - from === line.text.length && read.colors.get(row)) || hiddenPieces(line.text.slice(from, to))} />
                  {to === line.text.length ? (
                    <>
                      {/* Whatever the mark says about the ending, it copies as the line's own. */}
                      {endings ? <EndingMark end={endings} source={ending} /> : null}
                      <span data-ending={ending}>{"\n"}</span>
                    </>
                  ) : null}
                </span>
              </div>
            </React.Fragment>
          )
        })}
      </div>
      {flags.length ? <div className="px-3 py-1.5"><FlagNotes flags={flags} /></div> : null}
    </>
  )
}

// bare leaves out the box and the path, for a list row that already names the file.
function Lines({ file, bare = false, later }: { file: ReviewFile; bare?: boolean; later?: boolean }) {
  return (
    <div className={bare ? undefined : "overflow-hidden rounded-xl border"} data-review-file={file.path}>
      {bare ? null : <div className="border-b bg-muted/60 px-3 py-1.5 font-mono text-xs text-muted-foreground [overflow-wrap:anywhere]"><Shown text={file.path} /></div>}
      {file.note ? <p className="px-3 py-2 text-[13px] text-muted-foreground">{file.note}</p> : null}
      {file.rows?.length ? <Rows path={file.path} rows={file.rows} flags={file.flags} later={later} /> : null}
      {file.hidden ? <p className={`${bare ? "" : "border-t "}px-3 py-2 text-[13px] text-muted-foreground`}>{`${file.hidden} more changed lines are not shown.`}</p> : null}
    </div>
  )
}

const WARM = "bg-warning-soft text-warning-foreground"

function Row({ icon: Icon, tone = WARM, title, note, action, children }: { icon: typeof FileIcon; tone?: string; title: string; note?: string; action?: React.ReactNode; children?: React.ReactNode }) {
  return (
    <li className="px-3.5 py-3">
      <div className="flex items-center gap-3">
        <span aria-hidden="true" className={`grid size-8 shrink-0 place-items-center rounded-lg ${tone}`}><Icon className="size-4" /></span>
        <div className="min-w-0 flex-1">
          <div className="text-sm font-[600] [overflow-wrap:anywhere]">{title}</div>
          {note ? <div className="text-[13px] text-muted-foreground [overflow-wrap:anywhere]">{note}</div> : null}
        </div>
        {action}
      </div>
      {children}
    </li>
  )
}

// What a hook or tool server runs; an address is not parsed or checked as a shell command.
function Command({ text }: { text: string }) {
  const address = /^[a-z][a-z0-9+.-]*:\/\//i.test(text)
  return <CodeView text={text} lang={address ? null : "bash"} checkAs={address ? null : "command.sh"} showReturns tall />
}

function Parts({ group }: { group: ReturnType<typeof partGroups>[number] }) {
  const [open, setOpen] = React.useState(false)
  const id = React.useId()
  return (
    <Row icon={group.kind === "hook" ? WebhookIcon : ServerIcon} title={group.title} note={group.note}
      action={<Button variant="outline" size="sm" aria-expanded={open} aria-controls={id} aria-label={`Read ${group.title}`} data-focus-key={`update-read:${group.kind}:${group.change}`} onClick={() => setOpen(!open)}>Read</Button>}>
      <ul id={id} hidden={!open} className="mt-2 flex flex-col gap-2 pl-11">
        {open ? group.parts.map((part, index) => <Part key={index} part={part} />) : null}
      </ul>
    </Row>
  )
}

function Part({ part }: { part: ReviewPart }) {
  return (
    <li className="flex flex-col gap-1 text-[13px]">
      <span className="font-medium [overflow-wrap:anywhere]"><Shown text={part.label} /></span>
      {part.was !== undefined ? <><span className="text-muted-foreground">Ran before</span><Command text={part.was} /></> : null}
      <span className="text-muted-foreground">{part.change === "removed" ? "Ran" : "Runs"}</span>
      <Command text={part.command} />
      {part.refused ? <span className="text-muted-foreground [overflow-wrap:anywhere]"><Shown text={`Packdeck will not switch it on: ${part.refused}.`} /></span> : null}
    </li>
  )
}

const ACCESS_ICONS: Record<ReviewAccess["kind"], typeof FileIcon> = {
  network: GlobeIcon, shell: TerminalIcon, files: FileIcon, privateData: LockIcon, untrustedContent: TriangleAlertIcon, unpinned: TriangleAlertIcon,
}

function Disclosure({ open, onToggle, controls, focusKey, children }: { open: boolean; onToggle: () => void; controls: string; focusKey: string; children: React.ReactNode }) {
  return (
    <button type="button" aria-expanded={open} aria-controls={controls} data-focus-key={focusKey} onClick={onToggle}
      className="flex w-full items-center gap-3 rounded-lg text-left outline-none focus-visible:outline-2 focus-visible:outline-brand">
      {children}
      {open ? <ChevronDownIcon className="size-4 shrink-0 text-muted-foreground" /> : <ChevronRightIcon className="size-4 shrink-0 text-muted-foreground" />}
    </button>
  )
}

function FileRow({ file }: { file: ReviewFile }) {
  const [open, setOpen] = React.useState(false)
  const id = React.useId()
  return (
    <li>
      <Disclosure open={open} onToggle={() => setOpen(!open)} controls={id} focusKey={`update-file:${file.path}`}>
        <span className="w-16 shrink-0 text-[13px] text-muted-foreground">{file.change[0].toUpperCase() + file.change.slice(1)}</span>
        <span className="min-w-0 flex-1 py-1 font-mono text-xs [overflow-wrap:anywhere]"><Shown text={file.path} /></span>
      </Disclosure>
      <div id={id} hidden={!open} className="py-1">{open ? <Lines file={file} bare /> : null}</div>
    </li>
  )
}

function Files({ files, title }: { files: ReviewFile[]; title: string }) {
  const [open, setOpen] = React.useState(false)
  const id = React.useId()
  return (
    <li className="px-3.5 py-3">
      <Disclosure open={open} onToggle={() => setOpen(!open)} controls={id} focusKey="update-files">
        <span aria-hidden="true" className="grid size-8 shrink-0 place-items-center rounded-lg bg-muted text-muted-foreground"><FileIcon className="size-4" /></span>
        <span className="min-w-0 flex-1 text-sm font-[600]">{title}</span>
      </Disclosure>
      <ul id={id} hidden={!open} className="mt-2 flex flex-col gap-1 pl-11">{files.map((file) => <FileRow key={file.path} file={file} />)}</ul>
    </li>
  )
}

export function UpdateReviewPage({ pending }: { pending: PendingUpdate }) {
  const { state, actions } = usePanel()
  const { review, title, stale } = pending
  const heading = React.useRef<HTMLHeadingElement>(null)
  // A review redrawn because something changed is read from its top again.
  React.useEffect(() => { heading.current?.focus() }, [review.stamp])
  // Heard from anywhere in the window, so Escape also works after a click on empty space.
  const escape = React.useRef<() => void>(() => undefined)
  escape.current = () => { if (!state.busy) actions.closeUpdate() }
  React.useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || holdsText(event.target)) return
      event.preventDefault()
      escape.current()
    }
    window.addEventListener("keydown", onKeyDown)
    return () => window.removeEventListener("keydown", onKeyDown)
  }, [])
  const version = versionLine(review)
  // What a hook or tool server runs is shown without being asked for.
  const run = new Set(review.parts.filter((part) => part.change !== "removed").flatMap((part) => part.files))
  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col" data-update-review={pending.id}>
      <div className="min-h-0 flex-1 overflow-y-auto [scrollbar-gutter:stable]">
        <div className={`${COLUMN} pt-[26px] pb-4 max-[900px]:pt-5`}>
          <div className="flex max-w-[640px] flex-col gap-3">
            <div>
              <Button variant="ghost" className={`${QUIET} -mt-2.5 mb-1.5 -ml-1.5 h-6 gap-0.5 py-0 pr-1.5 pl-0 text-[13px] font-normal`} data-focus-key="update-back" disabled={state.busy} onClick={actions.closeUpdate}><ChevronLeftIcon />{VIEW_NAMES[shownView(state)]}</Button>
              <h1 ref={heading} tabIndex={-1} className="text-2xl font-semibold tracking-[-.015em] outline-none [overflow-wrap:anywhere]">{`Update ${title}?`}</h1>
              {version ? <p className="mt-1 text-sm text-muted-foreground">{version}</p> : null}
            </div>
            {stale ? <Alert><AlertDescription>The pack or its source changed after you read the last review, so nothing was replaced. This is what would change now.</AlertDescription></Alert> : null}
            <ul className="divide-y rounded-xl border">
              {partGroups(review.parts).map((group) => <Parts key={`${review.stamp}:${group.kind}:${group.change}`} group={group} />)}
              {review.access.map((access) => <Row key={access.kind} icon={ACCESS_ICONS[access.kind]} {...accessLine(access)} />)}
              {review.warnings.length || review.warningsCut ? (
                <Row icon={TriangleAlertIcon} title={review.warnings.length ? warningsLine(review.warnings) : "Warnings"} note={review.warningsCut ? CUT_WARNINGS : undefined}>
                  {review.modWarning ? <p className="mt-2 pl-11 text-[13px]">{review.modWarning}</p> : null}
                  <ul className="mt-2 flex flex-col gap-1.5 pl-11 text-[13px] [overflow-wrap:anywhere]">
                    {review.warnings.map((warning, index) => (
                      <li key={index}>
                        {warningPlace(warning) ? <span className="block font-mono text-xs text-muted-foreground"><Shown text={warningPlace(warning)} /></span> : null}
                        <Shown text={warning.message} />
                      </li>
                    ))}
                  </ul>
                </Row>
              ) : null}
              <Files key={review.stamp} files={review.files} title={filesLine(review)} />
            </ul>
            {review.files.filter((file) => run.has(file.path)).map((file) => <Lines key={`${review.stamp}:${file.path}`} file={file} later />)}
          </div>
        </div>
      </div>
      {/* Below the scrolled review, so both choices stay in reach however long it is. */}
      <div className="shrink-0 border-t">
        <div className={`${COLUMN} py-3`}>
          <div className="flex max-w-[640px] gap-2">
            <Button variant="brand" className={`${MEDIUM} flex-1`} data-focus-key="update-apply" disabled={state.busy} onClick={actions.applyUpdate}>Update</Button>
            <Button variant="outline" className={MEDIUM} data-focus-key="update-not-now" disabled={state.busy} onClick={actions.closeUpdate}>Not now</Button>
          </div>
        </div>
      </div>
    </div>
  )
}
