// Improve and Fork: the copy of a skill beside the original, line by line. The original is never written; Save adds
// the copy as a new local pack.
import * as React from "react"

import { Badge } from "@/components/ui/badge"
import { Card } from "@/components/ui/card"

import { request } from "./model"
import { Cap, Note } from "./parts"

type Row = { kind: "same" | "removed" | "added"; left?: { n: number; text: string }; right?: { n: number; text: string } }
type Diff = { name: string; from: { name: string; pack: string; mode: "improve" | "fork" }; files: Array<{ path: string; status: "same" | "changed" | "added" | "removed"; rows: Row[] | null; endingsOnly?: boolean; excerpt?: { before: string; after: string; from: number; beforeBytes: number; afterBytes: number } }> }

const STATUS = { same: "Unchanged", changed: "Changed", added: "Added", removed: "Removed" } as const
const SIDE = { removed: "bg-warning-soft text-warning-foreground", added: "bg-success-soft text-success-foreground", same: "" } as const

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
                    return (
                      <div role="cell" key={side} className={`flex min-w-0 gap-2 px-2 py-px whitespace-pre-wrap [overflow-wrap:anywhere] ${line && row.kind !== "same" && (side === "left") === (row.kind === "removed") ? SIDE[row.kind] : ""}`}>
                        <span className="w-8 shrink-0 text-right text-muted-foreground">{line?.n ?? ""}</span><span>{line?.text ?? ""}</span>
                      </div>
                    )
                  })}
                </div>
              ))}
            </div>
          ) : (
            <div className="px-2.5 py-1.5 text-muted-foreground">
              <div>{`Too long to compare line by line (${file.excerpt?.beforeBytes ?? 0} bytes before, ${file.excerpt?.afterBytes ?? 0} after). The first difference is at character ${file.excerpt?.from ?? 0}; this is each side from there:`}</div>
              <div className="grid grid-cols-2 gap-2 font-mono text-[11px]">
                <pre aria-label={`Excerpt of the original ${file.path}`} className="max-h-40 overflow-auto whitespace-pre-wrap">{file.excerpt?.before}</pre>
                <pre aria-label={`Excerpt of the copy ${file.path}`} className="max-h-40 overflow-auto whitespace-pre-wrap">{file.excerpt?.after}</pre>
              </div>
            </div>
          )}
          {file.endingsOnly ? <div className="border-t px-2.5 py-1.5 text-muted-foreground">Only the line endings or the final line break differ; no line has other changes.</div> : null}
        </details>
      ))}
    </Card>
  )
}
