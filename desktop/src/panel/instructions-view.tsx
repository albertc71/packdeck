// Read-only inspector for global instruction files (CLAUDE.md, AGENTS.md, GEMINI.md,
// copilot-instructions.md) and modular rules (.claude/rules/*.md, .cursor/rules/*.mdc).
// Shows which coding tool loads each file, exact byte and heuristic token weight,
// and side-by-side drift detection without editing any user file.
import * as React from "react"

import { HarnessIcon } from "@/components/harness-icons"
import { FileIcon, GitCompareIcon, InfoIcon, LockIcon, TriangleAlertIcon } from "@/components/icons"
import { Alert, AlertDescription } from "@/components/ui/alert"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card } from "@/components/ui/card"
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty"
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select"
import { Spinner } from "@/components/ui/spinner"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"

import type { DriftStatus, InstructionDriftPair, InstructionFileRecord, InstructionsDriftReport } from "../../../src/instructions-drift"
import { splitLines } from "../../../src/line-diff"
import { request } from "./model"
import { usePanel } from "./panel-state"

const DIFF_SIDE_CLASS = {
  removed: "bg-warning-soft text-warning-foreground",
  added: "bg-success-soft text-success-foreground",
  same: "",
} as const

const DRIFT_BADGE: Record<DriftStatus, { label: string; variant: "warning" | "brand" | "success" | "secondary" }> = {
  drifted: { label: "Drifted", variant: "warning" },
  "endings-only": { label: "Line endings", variant: "brand" },
  identical: { label: "Identical", variant: "success" },
  "shared-symlink": { label: "Shared symlink", variant: "secondary" },
}

const WHOLE_PAGE_LINES = 500

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
}

function EndingMark({ end }: { end: string }) {
  return <span data-ending={end} className="ml-1 rounded border px-1 text-[10px] text-muted-foreground">{end}</span>
}

function WholePairSides({ pair }: { pair: InstructionDriftPair }) {
  const [at, setAt] = React.useState({ left: 0, right: 0 })
  const sides = ([["left", pair.leftPath, pair.leftText ?? ""], ["right", pair.rightPath, pair.rightText ?? ""]] as const).map(
    ([side, label, text]) => ({ side, label, lines: splitLines(text) }),
  )
  return (
    <div className="flex flex-col gap-2 px-3 py-2 text-xs text-muted-foreground">
      <div>Too long to align line by line; showing both files in {WHOLE_PAGE_LINES}-line pages.</div>
      <div className="grid grid-cols-2 gap-2 font-mono text-[11px]">
        {sides.map(({ side, label, lines }) => {
          const page = at[side]
          const pages = Math.max(1, Math.ceil(lines.length / WHOLE_PAGE_LINES))
          return (
            <div key={side} className="min-w-0 rounded border bg-surface p-2">
              <div className="mb-1 flex flex-wrap items-center gap-1 font-sans text-xs">
                <span className="truncate font-mono text-[11px] font-semibold text-foreground">{label}</span>
                <Button size="xs" variant="outline" disabled={page === 0} onClick={() => setAt((now) => ({ ...now, [side]: now[side] - 1 }))}>Prev</Button>
                <Button size="xs" variant="outline" disabled={page >= pages - 1} onClick={() => setAt((now) => ({ ...now, [side]: now[side] + 1 }))}>Next</Button>
                <span>{`${page + 1}/${pages}`}</span>
              </div>
              <pre className="max-h-64 overflow-auto whitespace-pre-wrap [overflow-wrap:anywhere]">
                {lines.slice(page * WHOLE_PAGE_LINES, (page + 1) * WHOLE_PAGE_LINES).map((line, idx) => {
                  const end = line.endsWith("\r\n") ? "CRLF" : line.endsWith("\r") ? "CR" : undefined
                  return end ? <React.Fragment key={idx}>{line.slice(0, end === "CRLF" ? -2 : -1)}<EndingMark end={end} />{"\n"}</React.Fragment> : line
                })}
              </pre>
            </div>
          )
        })}
      </div>
    </div>
  )
}

function DriftDiffPanel({ pair }: { pair: InstructionDriftPair }) {
  const meta = DRIFT_BADGE[pair.status]
  return (
    <Card size="sm" data-drift-panel={pair.id} className="gap-0 overflow-hidden p-0">
      <div className="flex flex-wrap items-center gap-2 border-b bg-surface px-3 py-2 text-xs">
        <GitCompareIcon className="size-3.5 shrink-0 text-muted-foreground" />
        <span className="font-mono text-[11px] font-semibold break-all">{pair.leftPath}</span>
        <span className="text-muted-foreground">vs</span>
        <span className="font-mono text-[11px] font-semibold break-all">{pair.rightPath}</span>
        <Badge variant={meta.variant}>{meta.label}</Badge>
        <Badge variant="outline" className="tabular-nums">{`${pair.similarity}% similar`}</Badge>
        {pair.status !== "identical" && pair.status !== "shared-symlink" ? (
          <span className="ml-auto font-mono text-[11px] text-muted-foreground tabular-nums">
            {`+${pair.addedLines} / -${pair.removedLines} lines`}
          </span>
        ) : null}
      </div>

      {pair.status === "shared-symlink" ? (
        <div className="px-3 py-2.5 text-xs text-muted-foreground">
          Both paths resolve to the same canonical file on disk via symlink. There is no drift between them.
        </div>
      ) : pair.status === "identical" ? (
        <div className="px-3 py-2.5 text-xs text-muted-foreground">
          Both files have identical UTF-8 bytes ({pair.sameLines} lines).
        </div>
      ) : (
        <>
          {pair.endingsOnly ? (
            <div className="border-b bg-brand-soft/60 px-3 py-1.5 text-xs text-brand-foreground">
              Only line endings or the final line break differ; every line of text matches.
            </div>
          ) : null}
          {pair.frontmatterOnly ? (
            <div className="border-b bg-brand-soft/60 px-3 py-1.5 text-xs text-brand-foreground">
              Only YAML frontmatter differs; rule bodies match.
            </div>
          ) : null}
          {pair.rows ? (
            <div role="table" aria-label={`Side by side: ${pair.leftPath} vs ${pair.rightPath}`} className="max-h-80 overflow-auto font-mono text-[11px]">
              <div role="row" className="sticky top-0 grid grid-cols-2 border-b bg-muted/60 px-2 py-1 font-sans text-[11px] font-medium text-muted-foreground">
                <div role="columnheader" className="truncate">{pair.leftPath}</div>
                <div role="columnheader" className="truncate border-l pl-2">{pair.rightPath}</div>
              </div>
              {pair.rows.map((row, idx) => (
                <div role="row" key={idx} className="grid grid-cols-2 border-t">
                  {(["left", "right"] as const).map((side) => {
                    const line = row[side]
                    const ending = line ? line.end ?? (row.kind === "same" && row.left?.end !== row.right?.end ? "LF" : undefined) : undefined
                    const highlight = line && row.kind !== "same" && (side === "left") === (row.kind === "removed")
                    return (
                      <div
                        role="cell"
                        key={side}
                        className={`flex min-w-0 gap-2 px-2 py-px whitespace-pre-wrap [overflow-wrap:anywhere] ${side === "right" ? "border-l" : ""} ${highlight ? DIFF_SIDE_CLASS[row.kind] : ""}`}
                      >
                        <span className="w-7 shrink-0 text-right text-muted-foreground tabular-nums">{line?.n ?? ""}</span>
                        <span className="min-w-0 flex-1">{line?.text ?? ""}{ending ? <EndingMark end={ending} /> : null}</span>
                      </div>
                    )
                  })}
                </div>
              ))}
            </div>
          ) : (
            <WholePairSides pair={pair} />
          )}
        </>
      )}
    </Card>
  )
}

function FileRow({ file }: { file: InstructionFileRecord }) {
  const fmBits: string[] = []
  if (file.frontmatter?.alwaysApply !== undefined) fmBits.push(`alwaysApply: ${file.frontmatter.alwaysApply}`)
  if (file.frontmatter?.paths?.length) fmBits.push(`paths: ${file.frontmatter.paths.join(", ")}`)
  if (file.frontmatter?.globs?.length) fmBits.push(`globs: ${file.frontmatter.globs.join(", ")}`)
  return (
    <TableRow data-instruction-file={file.id}>
      <TableCell className="min-w-[180px] align-top">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="font-mono text-[11.5px] font-medium text-foreground break-all">{file.displayPath}</span>
          {file.isSymlink ? (
            <Badge variant="outline" title={file.symlinkTarget ? `Points to ${file.symlinkTarget}` : "Symbolic link"} className="h-4 px-1 text-[10px]">
              symlink
            </Badge>
          ) : null}
        </div>
        {file.frontmatter?.description ? (
          <div className="mt-0.5 text-[11px] text-muted-foreground">{file.frontmatter.description}</div>
        ) : null}
        {fmBits.length > 0 ? (
          <div className="mt-0.5 font-mono text-[10.5px] text-muted-foreground break-all">{fmBits.join(" · ")}</div>
        ) : null}
        {file.warnings.length > 0 ? (
          <div className="mt-1 flex flex-col gap-0.5 text-[11px] text-warning-foreground">
            {file.warnings.map((w, idx) => <span key={idx}>{w}</span>)}
          </div>
        ) : null}
      </TableCell>
      <TableCell className="align-top">
        <Badge variant={file.category === "global-instruction" ? "brand" : "secondary"} className="h-5 text-[10.5px] whitespace-nowrap">
          {file.category === "global-instruction" ? "Global" : "Rule"}
        </Badge>
      </TableCell>
      <TableCell className="min-w-[140px] align-top">
        <div className="flex flex-wrap gap-1">
          {file.loadedBy.map((tool) => (
            <Badge
              key={tool.id + ":" + (tool.note ?? "")}
              variant="outline"
              title={tool.note ?? tool.label}
              className="h-5 gap-1 px-1.5 text-[10.5px] font-normal whitespace-nowrap"
            >
              {tool.id !== "agents" ? <HarnessIcon harness={tool.id} className="size-3 shrink-0" /> : null}
              <span>{tool.label}</span>
            </Badge>
          ))}
        </div>
      </TableCell>
      <TableCell className="text-right align-top font-mono text-[11.5px] whitespace-nowrap tabular-nums">
        {!file.exists ? (
          <span className="text-muted-foreground">—</span>
        ) : !file.readable ? (
          <span className="text-warning-foreground">Unreadable</span>
        ) : (
          <div>
            <div>{formatBytes(file.bytes)}</div>
            <div className="text-[10.5px] text-muted-foreground">{`~${file.estimatedTokens.toLocaleString()} tok`}</div>
          </div>
        )}
      </TableCell>
      <TableCell className="text-right align-top whitespace-nowrap">
        {!file.exists ? (
          <Badge variant="outline" className="h-5 text-[10.5px] text-muted-foreground">Missing</Badge>
        ) : !file.readable ? (
          <Badge variant="warning" className="h-5 text-[10.5px]">Unreadable</Badge>
        ) : (
          <Badge variant="success" className="h-5 text-[10.5px]">{`${file.lines} lines`}</Badge>
        )}
      </TableCell>
    </TableRow>
  )
}

export function InstructionsView({ search, setSearch }: { search: string; setSearch: (value: string) => void }) {
  const { state } = usePanel()
  const [data, setData] = React.useState<InstructionsDriftReport | null>(null)
  const [error, setError] = React.useState("")
  const [loading, setLoading] = React.useState(true)
  const [categoryFilter, setCategoryFilter] = React.useState<"all" | "global-instruction" | "modular-rule">("all")
  const [presentOnly, setPresentOnly] = React.useState(false)
  const [selectedPairId, setSelectedPairId] = React.useState<string>("")

  React.useEffect(() => {
    let live = true
    setLoading(true)
    request("packdeck.instructions.list").then(
      (res: InstructionsDriftReport) => {
        if (!live) return
        setData(res)
        setError("")
        setLoading(false)
        setSelectedPairId((prev) => {
          if (prev && res.drifts.some((d) => d.id === prev)) return prev
          const firstDrifted = res.drifts.find((d) => d.status === "drifted" || d.status === "endings-only")
          return firstDrifted?.id ?? res.drifts[0]?.id ?? ""
        })
      },
      (err: unknown) => {
        if (!live) return
        setError(err instanceof Error ? err.message : String(err))
        setLoading(false)
      },
    )
    return () => { live = false }
  }, [state.data])

  const filteredFiles = React.useMemo(() => {
    if (!data) return []
    const q = search.trim().toLowerCase()
    return data.files.filter((file) => {
      if (categoryFilter !== "all" && file.category !== categoryFilter) return false
      if (presentOnly && !file.exists) return false
      if (q) {
        const hay = [
          file.fileName,
          file.displayPath,
          file.stem,
          file.frontmatter?.description ?? "",
          ...file.loadedBy.map((t) => `${t.id} ${t.label} ${t.note ?? ""}`),
        ].join(" ").toLowerCase()
        if (!hay.includes(q)) return false
      }
      return true
    })
  }, [data, search, categoryFilter, presentOnly])

  const selectedPair = React.useMemo(
    () => data?.drifts.find((d) => d.id === selectedPairId) ?? null,
    [data, selectedPairId],
  )

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3 px-[18px] py-3">
      <div className="flex flex-wrap items-center gap-2 rounded-lg border bg-surface px-3 py-2">
        <Badge variant="outline" className="gap-1 text-[11px]">
          <LockIcon className="size-3" />
          Read-only
        </Badge>
        <div className="min-w-0 flex-1 text-xs text-muted-foreground">
          Shows which coding tool loads each instruction file, exact UTF-8 byte weight, heuristic token estimate (bytes ÷ 4), and side-by-side drift. Hand-written user files are never edited.
        </div>
      </div>

      {error ? (
        <Alert variant="destructive">
          <TriangleAlertIcon className="size-4" />
          <AlertDescription>{`Could not inspect instruction files: ${error}`}</AlertDescription>
        </Alert>
      ) : null}

      {loading && !data ? (
        <div className="m-auto flex items-center gap-2 py-12 text-sm text-muted-foreground">
          <Spinner />Inspecting instruction files and rules…
        </div>
      ) : data ? (
        <>
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant="secondary" className="tabular-nums">{`${data.summary.globalFound}/${data.summary.globalExpected} global`}</Badge>
            <Badge variant="secondary" className="tabular-nums">{`${data.summary.rulesFound} modular rule${data.summary.rulesFound === 1 ? "" : "s"}`}</Badge>
            <Badge variant="outline" className="font-mono text-[11px] tabular-nums">{`${formatBytes(data.summary.totalBytes)} · ~${data.summary.totalEstimatedTokens.toLocaleString()} tok`}</Badge>
            {data.summary.driftedPairs > 0 ? (
              <Badge variant="warning" className="tabular-nums">{`${data.summary.driftedPairs} drifted pair${data.summary.driftedPairs === 1 ? "" : "s"}`}</Badge>
            ) : data.summary.identicalPairs + data.summary.sharedSymlinkPairs > 0 ? (
              <Badge variant="success" className="tabular-nums">No drift</Badge>
            ) : null}
          </div>

          <div className="grid grid-cols-2 gap-2 min-[720px]:grid-cols-3 min-[1040px]:grid-cols-5" aria-label="Weight per coding tool">
            {data.toolWeights.filter((w) => w.fileCount > 0 || ["claude", "codex", "grok", "antigravity", "copilot"].includes(w.id)).map((weight) => (
              <Card key={weight.id} size="sm" className="gap-1 px-2.5 py-2">
                <div className="flex items-center gap-1.5 text-xs font-medium">
                  {weight.id !== "agents" ? <HarnessIcon harness={weight.id} className="size-3.5 shrink-0" /> : null}
                  <span className="truncate">{weight.label}</span>
                </div>
                <div className="font-mono text-[11px] text-foreground tabular-nums">
                  {weight.fileCount === 0 ? "0 files" : `${formatBytes(weight.bytes)} · ~${weight.estimatedTokens.toLocaleString()} tok`}
                </div>
                <div className="text-[10.5px] text-muted-foreground tabular-nums">
                  {`${weight.globalCount} global · ${weight.ruleCount} rule${weight.ruleCount === 1 ? "" : "s"}`}
                </div>
              </Card>
            ))}
          </div>

          {data.warnings.length > 0 ? (
            <Alert variant="warning">
              <InfoIcon className="size-4" />
              <AlertDescription className="flex flex-col gap-1 text-xs">
                {data.warnings.map((w, i) => <span key={i}>{w}</span>)}
              </AlertDescription>
            </Alert>
          ) : null}

          <div className="flex flex-wrap items-center gap-2 border-b pb-2.5">
            <NativeSelect
              aria-label="Filter instruction files by type"
              size="sm"
              value={categoryFilter}
              onChange={(e) => setCategoryFilter(e.target.value as "all" | "global-instruction" | "modular-rule")}
              className="h-8 text-xs"
            >
              <NativeSelectOption value="all">All files</NativeSelectOption>
              <NativeSelectOption value="global-instruction">Global instructions</NativeSelectOption>
              <NativeSelectOption value="modular-rule">Modular rules</NativeSelectOption>
            </NativeSelect>
            <Button
              type="button"
              variant={presentOnly ? "secondary" : "outline"}
              size="sm"
              aria-pressed={presentOnly}
              onClick={() => setPresentOnly((v) => !v)}
              className="h-8 text-xs"
            >
              Present only
            </Button>
            <span role="status" className="ml-auto text-xs text-muted-foreground tabular-nums">
              {`${filteredFiles.length} shown`}
            </span>
          </div>

          {filteredFiles.length === 0 ? (
            <Empty className="my-4 max-w-[420px] self-center">
              <EmptyHeader>
                <EmptyMedia variant="icon" className="size-10 rounded-xl bg-brand-soft text-brand-foreground">
                  <FileIcon />
                </EmptyMedia>
                <EmptyTitle className="text-[14px] font-semibold">No instruction files match</EmptyTitle>
                <EmptyDescription>Try clearing your search or filters to see expected global instruction paths.</EmptyDescription>
              </EmptyHeader>
              <Button variant="outline" size="sm" onClick={() => { setCategoryFilter("all"); setPresentOnly(false); setSearch("") }}>Clear filters</Button>
            </Empty>
          ) : (
            <div className="overflow-x-auto rounded-lg border">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>File</TableHead>
                    <TableHead>Type</TableHead>
                    <TableHead>Loaded by</TableHead>
                    <TableHead className="text-right">Weight</TableHead>
                    <TableHead className="text-right">Status</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {filteredFiles.map((file) => <FileRow key={file.id} file={file} />)}
                </TableBody>
              </Table>
            </div>
          )}

          <section aria-label="Side-by-side drift detection" className="flex flex-col gap-2.5 pt-1 pb-4">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-sm font-semibold">Side-by-side drift detection</h2>
              <span className="text-xs text-muted-foreground">Compares global instruction files and modular rules sharing the same filename stem.</span>
            </div>
            {data.drifts.length === 0 ? (
              <div className="rounded-lg border bg-surface px-3 py-3 text-xs text-muted-foreground">
                Add at least two readable global instruction files (or matching rule stems across .claude/rules and .cursor/rules) to compare drift side by side.
              </div>
            ) : (
              <>
                <div className="flex flex-wrap items-center gap-2">
                  <NativeSelect
                    aria-label="Select file pair to compare"
                    size="sm"
                    value={selectedPairId}
                    onChange={(e) => setSelectedPairId(e.target.value)}
                    className="h-8 max-w-full min-w-[240px] flex-1 text-xs"
                  >
                    {data.drifts.map((d) => (
                      <NativeSelectOption key={d.id} value={d.id}>
                        {`[${d.scope}] ${d.leftPath} vs ${d.rightPath} — ${DRIFT_BADGE[d.status].label} (${d.similarity}%)`}
                      </NativeSelectOption>
                    ))}
                  </NativeSelect>
                </div>
                {selectedPair ? <DriftDiffPanel pair={selectedPair} /> : null}
              </>
            )}
          </section>
        </>
      ) : null}
    </div>
  )
}
