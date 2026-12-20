// Shared side-by-side line diff table and paged whole-text fallback used by
// Improve/Fork comparisons and the read-only global instructions drift inspector.
import * as React from "react"

import { Button } from "@/components/ui/button"

import { splitLines, type DiffRow } from "../../../src/line-diff.ts"

const SIDE_CLASS = {
  removed: "bg-warning-soft text-warning-foreground",
  added: "bg-success-soft text-success-foreground",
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
  return (
    <div className="px-2.5 py-1.5 text-muted-foreground">
      <div>{`Too long to compare line by line, so both sides are shown whole, each ${PAGE} lines at a time. A boxed CRLF is a Windows line ending and a boxed CR a lone carriage return; typed characters are never boxed.`}</div>
      <div className="grid grid-cols-2 gap-2 font-mono text-[11px]">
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
              <pre key={page} aria-label={ariaLabel ?? `Whole ${label}`} className="max-h-72 overflow-auto whitespace-pre-wrap [overflow-wrap:anywhere]">
                {lines.slice(page * PAGE, (page + 1) * PAGE).map((line, i) => {
                  const end = line.endsWith("\r\n") ? "CRLF" : line.endsWith("\r") ? "CR" : undefined
                  return end ? <React.Fragment key={i}>{line.slice(0, end === "CRLF" ? -2 : -1)}<EndingMark end={end} />{"\n"}</React.Fragment> : line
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
}: {
  rows: DiffRow[]
  ariaLabel: string
  leftHeader?: string
  rightHeader?: string
  maxHeightClass?: string
}) {
  return (
    <div role="table" aria-label={ariaLabel} className={`${maxHeightClass} overflow-auto font-mono text-[11px]`}>
      {leftHeader !== undefined && rightHeader !== undefined ? (
        <div role="row" className="sticky top-0 grid grid-cols-2 border-b bg-muted/60 px-2 py-1 font-sans text-[11px] font-medium text-muted-foreground">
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
            return (
              <div
                role="cell"
                key={side}
                className={`flex min-w-0 gap-2 px-2 py-px whitespace-pre-wrap [overflow-wrap:anywhere] ${side === "right" && leftHeader !== undefined ? "border-l" : ""} ${line && row.kind !== "same" && (side === "left") === (row.kind === "removed") ? SIDE_CLASS[row.kind] : ""}`}
              >
                <span className="w-8 shrink-0 text-right text-muted-foreground tabular-nums">{line?.n ?? ""}</span>
                <span className="min-w-0 flex-1">{line?.text ?? ""}{ending ? <EndingMark end={ending} /> : null}</span>
              </div>
            )
          })}
        </div>
      ))}
    </div>
  )
}
