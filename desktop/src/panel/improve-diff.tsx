// Improve and Fork: the copy of a skill beside the original, line by line. The original is never written; Save adds
// the copy as a new local pack.
import * as React from "react"

import { Badge } from "@/components/ui/badge"
import { Card } from "@/components/ui/card"

import { request } from "./model"
import { Cap, Note } from "./parts"

type Line = { n: number; text: string; end?: "CRLF" | "no line break" }
type Row = { kind: "same" | "removed" | "added"; left?: Line; right?: Line }
type Diff = { name: string; from: { name: string; pack: string; mode: "improve" | "fork" }; files: Array<{ path: string; status: "same" | "changed" | "added" | "removed"; rows: Row[] | null; endingsOnly?: boolean; sides?: { before: string; after: string } }> }

const STATUS = { same: "Unchanged", changed: "Changed", added: "Added", removed: "Removed" } as const
const SIDE = { removed: "bg-warning-soft text-warning-foreground", added: "bg-success-soft text-success-foreground", same: "" } as const

// An ending is drawn as a boxed mark, never as characters, so that no file text, such as a typed ␍ or "[CRLF]", can
// pass for one.
const Mark = ({ end }: { end: string }) => <span data-ending={end} className="ml-1 rounded border px-1 text-muted-foreground">{end}</span>

// A carriage return draws like a space or a line break on its own, so each one is marked where it stands.
const withMarks = (text: string) => text.split(/(\r\n?)/).map((part, i) =>
  part === "\r\n" ? <React.Fragment key={i}><Mark end="CRLF" />{"\n"}</React.Fragment> : part === "\r" ? <Mark key={i} end="CR" /> : part)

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
    request("packdeck.draft.diff", { id, hash }).then((d: Diff & { hash: string }) => { if (live) { setDiff(d); setError(""); onShown(d.hash) } }, (e) => { if (live) setError((e as Error)?.message || String(e)) })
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
      {changed.map((file) => (
        <details key={file.path} open={changed.length === 1} className="rounded-md border text-xs">
          <summary className="cursor-pointer px-2.5 py-1.5"><span className="font-mono text-[11px] font-semibold">{file.path}</span> <span className="text-muted-foreground">{STATUS[file.status]}</span></summary>
          {file.rows ? (
            <div role="table" aria-label={`Side by side: ${file.path}`} className="max-h-72 overflow-auto font-mono text-[11px]">
              {file.rows.map((row, i) => (
                <div role="row" key={i} className="grid grid-cols-2 border-t">
                  {(["left", "right"] as const).map((side) => {
                    const line = row[side]
                    // "same" means the text lines up; its endings can still differ, and then each side names its own.
                    const ending = line ? line.end ?? (row.kind === "same" && row.left?.end !== row.right?.end ? "LF" : undefined) : undefined
                    return (
                      <div role="cell" key={side} className={`flex min-w-0 gap-2 px-2 py-px whitespace-pre-wrap [overflow-wrap:anywhere] ${line && row.kind !== "same" && (side === "left") === (row.kind === "removed") ? SIDE[row.kind] : ""}`}>
                        <span className="w-8 shrink-0 text-right text-muted-foreground">{line?.n ?? ""}</span><span>{withMarks(line?.text ?? "")}{ending ? <Mark end={ending} /> : null}</span>
                      </div>
                    )
                  })}
                </div>
              ))}
            </div>
          ) : (
            <div className="px-2.5 py-1.5 text-muted-foreground">
              <div>Too long to compare line by line, so both sides are shown whole. A boxed CRLF is a Windows line ending and a boxed CR a lone carriage return; typed characters are never boxed.</div>
              <div className="grid grid-cols-2 gap-2 font-mono text-[11px]">
                {([["original", file.sides?.before ?? ""], ["copy", file.sides?.after ?? ""]] as const).map(([side, text]) => (
                  <div key={side} className="min-w-0">
                    <div>{`The ${side} ${text.endsWith("\n") ? "ends with a" : "has no"} final line break.`}</div>
                    <pre aria-label={`Whole ${side} ${file.path}`} className="max-h-72 overflow-auto whitespace-pre-wrap">{withMarks(text)}</pre>
                  </div>
                ))}
              </div>
            </div>
          )}
          {file.endingsOnly ? <div className="border-t px-2.5 py-1.5 text-muted-foreground">Only the line endings or the final line break differ; no line has other changes.</div> : null}
        </details>
      ))}
    </Card>
  )
}
