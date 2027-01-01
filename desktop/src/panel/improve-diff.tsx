// Improve and Fork: the copy of a skill beside the original, line by line. The original is never written; Save adds
// the copy as a new local pack.
import * as React from "react"

import { Badge } from "@/components/ui/badge"
import { Card } from "@/components/ui/card"

import type { DiffRow } from "../../../src/line-diff.ts"
import { SideBySideTable, SideBySideWhole } from "./diff-view"
import { request } from "./model"
import { Cap, Note } from "./parts"

type DiffFile = { path: string; status: "same" | "changed" | "added" | "removed"; rows: DiffRow[] | null; endingsOnly?: boolean; sides?: { before: string; after: string } }
type Diff = { name: string; hash: string; from: { name: string; pack: string; mode: "improve" | "fork" }; files: DiffFile[] }

const STATUS = { same: "Unchanged", changed: "Changed", added: "Added", removed: "Removed" } as const

// A closed file draws nothing, so a copy with many changed files costs only what the person opens.
function FileDiff({ file, only }: { file: DiffFile; only: boolean }) {
  const [open, setOpen] = React.useState(only)
  return (
    <details open={open} onToggle={(e) => setOpen(e.currentTarget.open)} className="rounded-md border text-xs">
      <summary className="cursor-pointer px-2.5 py-1.5"><span className="font-mono text-[11px] font-semibold">{file.path}</span> <span className="text-muted-foreground">{STATUS[file.status]}</span></summary>
      {!open ? null : file.rows ? (
        <SideBySideTable rows={file.rows} ariaLabel={`Side by side: ${file.path}`} leftFile={file.path} rightFile={file.path} checked />
      ) : (
        <SideBySideWhole
          checkFile={file.path}
          leftKey="original"
          rightKey="copy"
          leftLabel={`original ${file.path}`}
          rightLabel={`copy ${file.path}`}
          leftText={file.sides?.before ?? ""}
          rightText={file.sides?.after ?? ""}
        />
      )}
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
