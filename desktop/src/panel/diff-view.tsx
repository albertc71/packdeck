// Shared side-by-side line diff table and paged whole-text fallback used by
// Improve/Fork comparisons and the read-only global instructions drift inspector.
import * as React from "react"

import { Button } from "@/components/ui/button"

import { splitLines, type DiffRow } from "../../../src/line-diff.ts"
import { codeLines, crowded, hiddenPieces, languageOf, type Piece } from "./code/text"
import { CodeView, copySource, FlagNotes, Pieces, selectAllWithin, useFlags } from "./code/view"

// The tint alone: the text keeps its syntax colors.
const SIDE_CLASS = {
  removed: "bg-warning-soft",
  added: "bg-success-soft",
  same: "",
} as const

// An ending is drawn as a boxed mark, never as characters, so that no file text, such as a typed ␍ or "[CRLF]", can
// pass for one.
export const EndingMark = ({ end }: { end: string }) => (
  <span data-ending={end} className="ml-1 rounded border px-1 text-muted-foreground">{end}</span>
)

// A long text is drawn this many lines at a time: a file within its size limit can hold tens of thousands of
// lines, and drawing them all at once stalls the window.
const PAGE = 500

const ENDINGS = { LF: "\n", CRLF: "\r\n", CR: "\r", "no line break": "" }

// Each hidden character is drawn as an element, so sides full of them are read in the viewer, which draws a page at a time.
function CrowdedSides({ sides }: { sides: { label: string; text: string; file?: string; checkAs?: string | null }[] }) {
  return (
    <div className="px-2.5 py-1.5 text-muted-foreground">
      <div>So much here is hidden characters that both sides are shown whole, a page at a time.</div>
      <div className="grid grid-cols-2 gap-2 text-foreground">
        {sides.map(({ label, text, file, checkAs = null }, side) => (
          <div key={side} className="min-w-0">
            <div className="py-1 font-sans text-xs">{label}</div>
            <CodeView text={text} file={file} checkAs={checkAs} label={`Whole ${label}`} height="max-h-72" showReturns />
          </div>
        ))}
      </div>
    </div>
  )
}

export function SideBySideWhole({
  leftLabel,
  rightLabel,
  leftText,
  rightText,
  leftKey = "left",
  rightKey = "right",
  leftAriaLabel,
  rightAriaLabel,
}: {
  leftLabel: string
  rightLabel: string
  leftText: string
  rightText: string
  leftKey?: string
  rightKey?: string
  leftAriaLabel?: string
  rightAriaLabel?: string
}) {
  // Each side keeps its own page: after an inserted or removed line, matching lines can sit on different pages.
  const [at, setAt] = React.useState({ left: 0, right: 0 })
  const sides = ([["left", leftKey, leftLabel, leftText, leftAriaLabel], ["right", rightKey, rightLabel, rightText, rightAriaLabel]] as const).map(
    ([side, key, label, text, ariaLabel]) => ({ side, key, label, text, ariaLabel, lines: splitLines(text) }),
  )
  const full = React.useMemo(() => crowded(leftText) || crowded(rightText), [leftText, rightText])
  if (full) return <CrowdedSides sides={[{ label: leftLabel, text: leftText }, { label: rightLabel, text: rightText }]} />
  return (
    <div className="px-2.5 py-1.5 text-muted-foreground">
      <div>{`Too long to compare line by line, so both sides are shown whole, each ${PAGE} lines at a time. A boxed CRLF is a Windows line ending and a boxed CR a lone carriage return; typed characters are never boxed.`}</div>
      <div className="grid grid-cols-2 gap-2 text-foreground">
        {sides.map(({ side, key, label, text, ariaLabel, lines }) => {
          const page = at[side]
          const pages = Math.max(1, Math.ceil(lines.length / PAGE))
          const turn = (by: number) => setAt((now) => ({ ...now, [side]: now[side] + by }))
          return (
            <div key={side} className="min-w-0">
              <div className="flex flex-wrap items-center gap-1 py-1 font-sans text-xs">
                <Button size="sm" variant="outline" aria-label={`Previous lines of the ${label}`} disabled={page === 0} onClick={() => turn(-1)}>Previous lines</Button>
                <Button size="sm" variant="outline" aria-label={`Next lines of the ${label}`} disabled={page === pages - 1} onClick={() => turn(1)}>Next lines</Button>
                <span data-page={key}>{`Page ${page + 1} of ${pages}`}</span>
              </div>
              <div>{`The ${label} ${text.endsWith("\n") || text.endsWith("\r") ? "ends with a" : "has no"} final line break.`}</div>
              <pre key={page} aria-label={ariaLabel ?? `Whole ${label}`} tabIndex={0} className="code-box max-h-72 overflow-auto"
                style={{ "--code-gutter": `${String(lines.length).length}ch` } as React.CSSProperties} onCopy={(event) => copySource(event)} onKeyDown={selectAllWithin}>
                {lines.slice(page * PAGE, (page + 1) * PAGE).map((line, i) => {
                  const end = line.endsWith("\r\n") ? "CRLF" : line.endsWith("\r") ? "CR" : undefined
                  return (
                    <span key={i} className="code-line" data-n={page * PAGE + i + 1}>
                      {end ? <><Pieces pieces={hiddenPieces(line.slice(0, end === "CRLF" ? -2 : -1))} /><EndingMark end={end} />{"\n"}</> : <Pieces pieces={hiddenPieces(line)} />}
                    </span>
                  )
                })}
              </pre>
            </div>
          )
        })}
      </div>
    </div>
  )
}

export function SideBySideTable({
  rows,
  ariaLabel,
  leftHeader,
  rightHeader,
  maxHeightClass = "max-h-72",
  leftFile,
  rightFile,
  checked,
}: {
  rows: DiffRow[]
  ariaLabel: string
  leftHeader?: string
  rightHeader?: string
  maxHeightClass?: string
  // The files the sides came from, which name their languages.
  leftFile: string
  rightFile: string
  // The right side is a text the checks read, so its flagged lines are marked.
  checked?: boolean
}) {
  const sides = React.useMemo(() => ({ left: sideOf(rows, "left", leftFile), right: sideOf(rows, "right", rightFile) }), [rows, leftFile, rightFile])
  const { flags, failed } = useFlags(checked ? rightFile : null, sides.right.text)
  const flagged = new Set(flags.map((flag) => flag.line))
  const full = React.useMemo(() => crowded(sides.left.text) || crowded(sides.right.text), [sides])
  if (full) {
    const whole = (side: "left" | "right") => rows.flatMap((row) => row[side] ? [row[side].text + ENDINGS[row[side].end ?? "LF"]] : []).join("")
    return <CrowdedSides sides={[
      { label: leftHeader ?? leftFile, text: whole("left"), file: leftFile },
      { label: rightHeader ?? rightFile, text: whole("right"), file: rightFile, checkAs: checked ? rightFile : null },
    ]} />
  }
  return (
    <>
    <div role="table" aria-label={ariaLabel} tabIndex={0} className={`${maxHeightClass} overflow-auto bg-surface`} onCopy={(event) => copySource(event, "[role=cell], [role=columnheader]")} onKeyDown={selectAllWithin}>
      {leftHeader !== undefined && rightHeader !== undefined ? (
        <div role="row" className="sticky top-0 grid grid-cols-2 border-b bg-muted/60 px-2 py-1 font-sans text-xs font-medium text-muted-foreground">
          <div role="columnheader" className="truncate">{leftHeader}</div>
          <div role="columnheader" className="truncate border-l pl-2">{rightHeader}</div>
        </div>
      ) : null}
      {rows.map((row, i) => (
        <div role="row" key={i} className="grid grid-cols-2 border-t">
          {(["left", "right"] as const).map((side) => {
            const line = row[side]
            // "same" means the text lines up; its endings can still differ, and then each side names its own.
            const ending = line ? line.end ?? (row.kind === "same" && row.left?.end !== row.right?.end ? "LF" : undefined) : undefined
            const marked = side === "right" && !!line && flagged.has(line.n)
            // A marked line keeps the warning tint, which the side's own tint would cover.
            const tint = !marked && line && row.kind !== "same" && (side === "left") === (row.kind === "removed") ? SIDE_CLASS[row.kind] : ""
            return (
              <div
                role="cell"
                key={side}
                data-flagged={marked ? "" : undefined}
                className={`code-cell flex min-w-0 gap-2 px-2 py-px ${side === "right" && leftHeader !== undefined ? "border-l" : ""} ${tint}`}
              >
                <span className="code-number-cell code-text min-w-8 shrink-0 text-right text-muted-foreground tabular-nums select-none" data-n={line?.n ?? ""} />
                <span className="code-text min-w-0 flex-1">{line ? <Pieces pieces={sides[side].lines[line.n - 1] ?? []} /> : null}{ending ? <EndingMark end={ending} /> : null}</span>
              </div>
            )
          })}
        </div>
      ))}
    </div>
    {checked && (flags.length || failed) ? <div className="border-t px-2.5 py-1.5"><FlagNotes flags={flags} failed={failed} /></div> : null}
    </>
  )
}

// One side's whole text, colored in one reading so a string or comment that runs over lines keeps its color.
function sideOf(rows: DiffRow[], side: "left" | "right", file: string): { text: string; lines: Piece[][] } {
  const text = rows.flatMap((row) => row[side] ? [row[side].text] : []).join("\n")
  const lines = codeLines(text, languageOf(file, text)).map((pieces) => {
    const last = pieces.at(-1)
    return last?.text.endsWith("\n") && last.hidden === undefined ? [...pieces.slice(0, -1), { ...last, text: last.text.slice(0, -1) }] : pieces
  })
  return { text, lines }
}
