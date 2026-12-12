// Improve and Fork: the copy of a skill beside the original, line by line. The original is never written; Save adds
// the copy as a new local pack.
import * as React from "react"

import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card } from "@/components/ui/card"

import { splitLines } from "../../../src/line-diff.ts"
import { request } from "./model"
import { Cap, Note } from "./parts"

type Line = { n: number; text: string; end?: "CRLF" | "CR" | "no line break" }
type Row = { kind: "same" | "removed" | "added"; left?: Line; right?: Line }
type DiffFile = { path: string; status: "same" | "changed" | "added" | "removed"; rows: Row[] | null; endingsOnly?: boolean; sides?: { before: string; after: string } }
type Diff = { name: string; hash: string; from: { name: string; pack: string; mode: "improve" | "fork" }; files: DiffFile[] }

const STATUS = { same: "Unchanged", changed: "Changed", added: "Added", removed: "Removed" } as const
const SIDE = { removed: "bg-warning-soft text-warning-foreground", added: "bg-success-soft text-success-foreground", same: "" } as const

// An ending is drawn as a boxed mark, never as characters, so that no file text, such as a typed ␍ or "[CRLF]", can
// pass for one.
const Mark = ({ end }: { end: string }) => <span data-ending={end} className="ml-1 rounded border px-1 text-muted-foreground">{end}</span>

// A long text is drawn this many lines at a time: a skill file within its size limit can hold tens of thousands of
// lines, and drawing them all at once holds up the window before Save.
const PAGE = 500

function WholeSides({ file }: { file: DiffFile }) {
  // Each side keeps its own page: after an inserted or removed line, matching lines can sit on different pages.
  const [at, setAt] = React.useState({ original: 0, copy: 0 })
  const sides = ([["original", file.sides?.before ?? ""], ["copy", file.sides?.after ?? ""]] as const).map(([side, text]) => ({ side, text, lines: splitLines(text) }))
  return (
    <div className="px-2.5 py-1.5 text-muted-foreground">
      <div>Too long to compare line by line, so both sides are shown whole, each {PAGE} lines at a time. A boxed CRLF is a Windows line ending and a boxed CR a lone carriage return; typed characters are never boxed.</div>
      <div className="grid grid-cols-2 gap-2 font-mono text-[11px]">
        {sides.map(({ side, text, lines }) => {
          const page = at[side]
          const pages = Math.max(1, Math.ceil(lines.length / PAGE))
          const turn = (by: number) => setAt((now) => ({ ...now, [side]: now[side] + by }))
          return (
          <div key={side} className="min-w-0">
            <div className="flex flex-wrap items-center gap-1 py-1 font-sans text-xs">
              <Button size="sm" variant="outline" aria-label={`Previous lines of the ${side} ${file.path}`} disabled={page === 0} onClick={() => turn(-1)}>Previous lines</Button>
              <Button size="sm" variant="outline" aria-label={`Next lines of the ${side} ${file.path}`} disabled={page === pages - 1} onClick={() => turn(1)}>Next lines</Button>
              <span data-page={side}>{`Page ${page + 1} of ${pages}`}</span>
            </div>
            <div>{`The ${side} ${text.endsWith("\n") || text.endsWith("\r") ? "ends with a" : "has no"} final line break.`}</div>
            <pre key={page} aria-label={`Whole ${side} ${file.path}`} className="max-h-72 overflow-auto whitespace-pre-wrap">
              {lines.slice(page * PAGE, (page + 1) * PAGE).map((line, i) => {
                const end = line.endsWith("\r\n") ? "CRLF" : line.endsWith("\r") ? "CR" : undefined
                return end ? <React.Fragment key={i}>{line.slice(0, end === "CRLF" ? -2 : -1)}<Mark end={end} />{"\n"}</React.Fragment> : line
              })}
            </pre>
          </div>
          )
        })}
      </div>
    </div>
  )
}

// A closed file draws nothing, so a copy with many changed files costs only what the person opens.
function FileDiff({ file, only }: { file: DiffFile; only: boolean }) {
  const [open, setOpen] = React.useState(only)
  return (
    <details open={open} onToggle={(e) => setOpen(e.currentTarget.open)} className="rounded-md border text-xs">
      <summary className="cursor-pointer px-2.5 py-1.5"><span className="font-mono text-[11px] font-semibold">{file.path}</span> <span className="text-muted-foreground">{STATUS[file.status]}</span></summary>
      {!open ? null : file.rows ? (
        <div role="table" aria-label={`Side by side: ${file.path}`} className="max-h-72 overflow-auto font-mono text-[11px]">
          {file.rows.map((row, i) => (
            <div role="row" key={i} className="grid grid-cols-2 border-t">
              {(["left", "right"] as const).map((side) => {
                const line = row[side]
                // "same" means the text lines up; its endings can still differ, and then each side names its own.
                const ending = line ? line.end ?? (row.kind === "same" && row.left?.end !== row.right?.end ? "LF" : undefined) : undefined
                return (
                  <div role="cell" key={side} className={`flex min-w-0 gap-2 px-2 py-px whitespace-pre-wrap [overflow-wrap:anywhere] ${line && row.kind !== "same" && (side === "left") === (row.kind === "removed") ? SIDE[row.kind] : ""}`}>
                    <span className="w-8 shrink-0 text-right text-muted-foreground">{line?.n ?? ""}</span><span>{line?.text ?? ""}{ending ? <Mark end={ending} /> : null}</span>
                  </div>
                )
              })}
            </div>
          ))}
        </div>
      ) : <WholeSides file={file} />}
      {file.endingsOnly ? <div className="border-t px-2.5 py-1.5 text-muted-foreground">Only the line endings or the final line break differ; no line has other changes.</div> : null}
    </details>
  )
}

// hash is the checked preview's hash: a new reply changes it, and the comparison is read again.
// onShown names the hash of the comparison on screen, or null while none is, so Save is offered only for the build
// whose comparison the person is looking at.
export function DiffCard({ id, hash, onShown }: { id: string; hash: string; onShown: (hash: string | null) => void }) {
  const [diff, setDiff] = React.useState<Diff | null>(null)
  const [error, setError] = React.useState("")
  React.useEffect(() => {
    let live = true
    setDiff(null)
    onShown(null)
    request("packdeck.draft.diff", { id, hash }).then((d: Diff) => { if (live) { setDiff(d); setError(""); onShown(d.hash) } }, (e) => { if (live) setError((e as Error)?.message || String(e)) })
    return () => { live = false }
  }, [id, hash])
  if (error) return <Note>{`The comparison could not be read: ${error}`}</Note>
  if (!diff) return null
  const changed = diff.files.filter((f) => f.status !== "same")
  return (
    <Card size="sm" aria-label="Changes from the original" className="gap-2.5 px-3.5 py-3">
      <div className="flex flex-wrap items-center gap-2">
        <Cap>{`Changes from ${diff.from.name}`}</Cap>
        <Badge variant="secondary">{changed.length ? `${changed.length} of ${diff.files.length} files differ` : "No changes yet"}</Badge>
        <span className="text-xs text-muted-foreground">{`${diff.from.mode === "fork" ? "Forked" : "Improved"} copy ${diff.name}. The original stays as it is.`}</span>
      </div>
      {changed.map((file) => <FileDiff key={`${diff.hash} ${file.path}`} file={file} only={changed.length === 1} />)}
    </Card>
  )
}
