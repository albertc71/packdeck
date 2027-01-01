// Read-only inspector for global instruction files (CLAUDE.md, AGENTS.md, GEMINI.md,
// copilot-instructions.md) and modular rules (.claude/rules/*.md, .cursor/rules/*.mdc).
// Shows which coding tool loads each file, exact byte and heuristic token weight,
// and side-by-side drift detection without editing any user file.
import * as React from "react"

import { HarnessIcon } from "@/components/harness-icons"
import { FileIcon, GitCompareIcon, InfoIcon, TriangleAlertIcon } from "@/components/icons"
import { Alert, AlertDescription } from "@/components/ui/alert"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card } from "@/components/ui/card"
import { Empty, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty"
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select"
import { Spinner } from "@/components/ui/spinner"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"

import { oldAgentNames } from "../../../src/harness-registry"
import type { DriftStatus, InstructionDriftPair, InstructionFileRecord, InstructionsDriftReport } from "../../../src/instructions-drift"
import { SideBySideTable, SideBySideWhole } from "./diff-view"
import { COLUMN } from "./home-parts"
import { count, request } from "./model"
import { usePanel } from "./panel-state"

const DRIFT_BADGE: Record<DriftStatus, { label: string; variant: "warning" | "brand" | "success" | "secondary" }> = {
  drifted: { label: "Different", variant: "warning" },
  "endings-only": { label: "Only line endings differ", variant: "brand" },
  identical: { label: "Same", variant: "success" },
  "shared-symlink": { label: "One file", variant: "secondary" },
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
}

function DriftDiffPanel({ pair }: { pair: InstructionDriftPair }) {
  const meta = DRIFT_BADGE[pair.status]
  return (
    <Card size="sm" data-drift-panel={pair.id} className="shrink-0 gap-0 overflow-hidden p-0">
      <div className="flex flex-wrap items-center gap-2 border-b bg-surface px-3 py-2 text-xs">
        <GitCompareIcon className="size-3.5 shrink-0 text-muted-foreground" />
        <span className="font-mono text-xs font-semibold break-all">{pair.leftPath}</span>
        <span className="text-muted-foreground">and</span>
        <span className="font-mono text-xs font-semibold break-all">{pair.rightPath}</span>
        <Badge variant={meta.variant}>{meta.label}</Badge>
        <Badge variant="outline" className="tabular-nums">{`${pair.similarity}% similar`}</Badge>
        {pair.status !== "identical" && pair.status !== "shared-symlink" ? (
          <span className="ml-auto font-mono text-xs text-muted-foreground tabular-nums">
            {`+${pair.addedLines} −${pair.removedLines} lines`}
          </span>
        ) : null}
      </div>

      {pair.status === "shared-symlink" ? (
        <div className="px-3 py-2.5 text-xs text-muted-foreground">
          One is a link to the other, so they always match.
        </div>
      ) : pair.status === "identical" ? (
        <div className="px-3 py-2.5 text-xs text-muted-foreground">
          Both files hold exactly the same {pair.sameLines} lines.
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
              Only the settings at the top differ. The text matches.
            </div>
          ) : null}
          {pair.rows ? (
            <SideBySideTable
              rows={pair.rows}
              leftFile={pair.leftPath}
              rightFile={pair.rightPath}
              ariaLabel={`Side by side: ${pair.leftPath} vs ${pair.rightPath}`}
              leftHeader={pair.leftPath}
              rightHeader={pair.rightPath}
              maxHeightClass="max-h-80"
            />
          ) : (
            <SideBySideWhole
              leftLabel={pair.leftPath}
              rightLabel={pair.rightPath}
              leftText={pair.leftText ?? ""}
              rightText={pair.rightText ?? ""}
            />
          )}
        </>
      )}
    </Card>
  )
}

function FileRow({ file }: { file: InstructionFileRecord }) {
  const missing = !file.exists && file.warnings.length === 0
  const fmBits: string[] = []
  if (file.frontmatter?.alwaysApply !== undefined) fmBits.push(`alwaysApply: ${file.frontmatter.alwaysApply}`)
  if (file.frontmatter?.paths?.length) fmBits.push(`paths: ${file.frontmatter.paths.join(", ")}`)
  if (file.frontmatter?.globs?.length) fmBits.push(`globs: ${file.frontmatter.globs.join(", ")}`)
  return (
    <TableRow data-instruction-file={file.id}>
      <TableCell className="min-w-[180px] align-top">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="font-mono text-xs font-medium text-foreground break-all">{file.displayPath}</span>
          {file.isSymlink ? (
            <Badge variant="outline" title={file.symlinkTarget ? `Points to ${file.symlinkTarget}` : "Symbolic link"} className="h-5 px-1.5 text-xs font-normal">
              Link
            </Badge>
          ) : null}
        </div>
        {file.frontmatter?.description ? (
          <div className="mt-0.5 text-xs text-muted-foreground">{file.frontmatter.description}</div>
        ) : null}
        {fmBits.length > 0 ? (
          <div className="mt-0.5 font-mono text-xs text-muted-foreground break-all">{fmBits.join(" · ")}</div>
        ) : null}
        {file.overriddenBy ? (
          <div className="mt-0.5 text-xs text-muted-foreground">{`${file.overriddenBy} replaces it, so no agent reads it.`}</div>
        ) : null}
        {file.warnings.length > 0 ? (
          <div className="mt-1 flex flex-col gap-0.5 text-xs text-warning-foreground">
            {file.warnings.map((w, idx) => <span key={idx}>{w}</span>)}
          </div>
        ) : null}
      </TableCell>
      <TableCell className="align-top">
        <Badge variant={file.category === "global-instruction" ? "brand" : "secondary"} className="h-5 text-xs whitespace-nowrap">
          {file.category === "global-instruction" ? "Every project" : "Rule"}
        </Badge>
      </TableCell>
      <TableCell className="min-w-[140px] align-top">
        <div className="flex flex-wrap gap-1">
          {file.overriddenBy ? (
            <Badge
              variant="outline"
              title={`Replaced by ${file.overriddenBy}`}
              className="h-5 px-1.5 text-xs font-normal text-muted-foreground whitespace-nowrap"
            >
              Replaced
            </Badge>
          ) : file.loadedBy.length === 0 ? (
            <Badge variant="outline" className="h-5 px-1.5 text-xs font-normal text-muted-foreground whitespace-nowrap">
              No agent
            </Badge>
          ) : file.loadedBy.map((tool) => (
            <Badge
              key={tool.id + ":" + (tool.note ?? "")}
              variant="outline"
              title={tool.note ?? tool.label}
              className="h-5 gap-1 px-1.5 text-xs font-normal whitespace-nowrap"
            >
              {tool.id !== "agents" ? <HarnessIcon harness={tool.id} className="size-3 shrink-0" /> : null}
              <span>{tool.label}</span>
            </Badge>
          ))}
        </div>
      </TableCell>
      <TableCell className="text-right align-top font-mono text-xs whitespace-nowrap tabular-nums">
        {missing ? (
          <span className="text-muted-foreground">—</span>
        ) : !file.readable ? (
          <span className="text-warning-foreground">Unreadable</span>
        ) : (
          <div>
            <div>{formatBytes(file.bytes)}</div>
            <div className="text-xs text-muted-foreground">{`about ${file.estimatedTokens.toLocaleString()} tokens`}</div>
          </div>
        )}
      </TableCell>
      <TableCell className="text-right align-top whitespace-nowrap">
        {missing ? (
          <Badge variant="outline" className="h-5 text-xs text-muted-foreground">No file</Badge>
        ) : !file.readable ? (
          <Badge variant="warning" className="h-5 text-xs">Unreadable</Badge>
        ) : (
          <span className="font-mono text-xs tabular-nums">{file.lines}</span>
        )}
      </TableCell>
    </TableRow>
  )
}

export function InstructionsView({ search, setSearch }: { search: string; setSearch: (value: string) => void }) {
  const { state, generation } = usePanel()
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
  }, [state.data, generation])

  const filteredFiles = React.useMemo(() => {
    if (!data) return []
    const q = search.trim().toLowerCase()
    return data.files.filter((file) => {
      if (categoryFilter !== "all" && file.category !== categoryFilter) return false
      if (presentOnly && !file.exists && file.warnings.length === 0) return false
      if (q) {
        const hay = [
          file.fileName,
          file.displayPath,
          file.stem,
          file.frontmatter?.description ?? "",
          ...file.loadedBy.map((t) => `${t.id} ${oldAgentNames([t.id]).join(" ")} ${t.label} ${t.note ?? ""}`),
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
    <div className="min-h-0 flex-1 overflow-auto [scrollbar-gutter:stable]">
      <div className={`flex min-h-full flex-col gap-3 pb-12 ${COLUMN}`}>
      <p className="text-[13px] text-muted-foreground">These files tell your agents how to work. Packdeck only reads them and never edits one.</p>

      {error ? (
        <Alert variant="destructive">
          <TriangleAlertIcon className="size-4" />
          <AlertDescription>{`Packdeck could not read the instruction files: ${error}`}</AlertDescription>
        </Alert>
      ) : null}

      {loading && !data ? (
        <div className="m-auto flex items-center gap-2 py-12 text-sm text-muted-foreground">
          <Spinner />Reading instruction files…
        </div>
      ) : data ? (
        <>
          {data.warnings.length > 0 ? (
            <Alert variant="warning">
              <InfoIcon className="size-4" />
              <AlertDescription className="flex flex-col gap-1 text-xs">
                {data.warnings.map((w, i) => <span key={i}>{w}</span>)}
              </AlertDescription>
            </Alert>
          ) : null}

          <div className="flex flex-wrap items-center gap-2">
            <NativeSelect
              aria-label="Filter instruction files by type"
              size="sm"
              value={categoryFilter}
              onChange={(e) => setCategoryFilter(e.target.value as "all" | "global-instruction" | "modular-rule")}
              className="[&_select]:h-8 [&_select]:text-[13px]"
            >
              <NativeSelectOption value="all">All files</NativeSelectOption>
              <NativeSelectOption value="global-instruction">For every project</NativeSelectOption>
              <NativeSelectOption value="modular-rule">Rules</NativeSelectOption>
            </NativeSelect>
            <Button
              type="button"
              variant={presentOnly ? "secondary" : "outline"}
              size="sm"
              aria-pressed={presentOnly}
              onClick={() => setPresentOnly((v) => !v)}
              className="h-8 text-[13px]"
            >
              Only files that exist
            </Button>
            <span role="status" className="ml-auto text-[13px] text-muted-foreground tabular-nums">
              {`${filteredFiles.length} shown`}
            </span>
          </div>

          {filteredFiles.length === 0 ? (
            <Empty className="my-4 max-w-[420px] self-center">
              <EmptyHeader>
                <EmptyMedia variant="icon" className="size-10 rounded-xl bg-brand-soft text-brand-foreground">
                  <FileIcon />
                </EmptyMedia>
                <EmptyTitle className="text-sm font-semibold">Nothing matches your search or filters.</EmptyTitle>
              </EmptyHeader>
              <Button variant="outline" size="sm" onClick={() => { setCategoryFilter("all"); setPresentOnly(false); setSearch("") }}>Clear filters</Button>
            </Empty>
          ) : (
            <div className="shrink-0 overflow-x-auto rounded-lg border">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>File</TableHead>
                    <TableHead>Type</TableHead>
                    <TableHead>Read by</TableHead>
                    <TableHead className="text-right">Size</TableHead>
                    <TableHead className="text-right">Lines</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {filteredFiles.map((file) => <FileRow key={file.id} file={file} />)}
                </TableBody>
              </Table>
            </div>
          )}

          <section aria-label="Compare two files" className="flex shrink-0 flex-col gap-2.5 pt-2">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-sm font-semibold">Compare two files</h2>
              <span className="text-xs text-muted-foreground">{data.summary.driftedPairs ? `${data.summary.driftedPairs} ${data.summary.driftedPairs === 1 ? "pair differs" : "pairs differ"}` : data.drifts.length ? "Nothing differs" : ""}</span>
            </div>
            {data.drifts.length === 0 ? (
              <div className="rounded-lg border bg-surface px-3 py-3 text-xs text-muted-foreground">
                There are no two files that belong together, so there is nothing to compare yet.
              </div>
            ) : (
              <>
                <div className="flex flex-wrap items-center gap-2">
                  <NativeSelect
                    aria-label="Select file pair to compare"
                    size="sm"
                    value={selectedPairId}
                    onChange={(e) => setSelectedPairId(e.target.value)}
                    className="max-w-full min-w-[240px] flex-1 [&_select]:h-8 [&_select]:text-[13px]"
                  >
                    {data.drifts.map((d) => (
                      <NativeSelectOption key={d.id} value={d.id}>
                        {`${d.leftPath} and ${d.rightPath}: ${DRIFT_BADGE[d.status].label.toLowerCase()}`}
                      </NativeSelectOption>
                    ))}
                  </NativeSelect>
                </div>
                {selectedPair ? <DriftDiffPanel key={selectedPair.id} pair={selectedPair} /> : null}
              </>
            )}
          </section>

          <details className="shrink-0">
            <summary className="w-fit cursor-pointer rounded-sm text-sm font-semibold outline-none select-none focus-visible:outline-2 focus-visible:outline-brand">How much each agent reads</summary>
            <div className="mt-2.5 grid grid-cols-[repeat(auto-fill,minmax(170px,1fr))] gap-2" aria-label="How much each agent reads">
              {data.toolWeights.filter((w) => w.fileCount > 0 || ["claude", "codex", "grok", "antigravity", "copilot"].includes(w.id)).map((weight) => (
                <Card key={weight.id} size="sm" className="gap-1 px-2.5 py-2">
                  <div className="flex items-center gap-1.5 text-xs font-medium">
                    {weight.id !== "agents" ? <HarnessIcon harness={weight.id} className="size-3.5 shrink-0" /> : null}
                    <span className="truncate">{weight.label}</span>
                  </div>
                  <div className="font-mono text-xs text-foreground tabular-nums">
                    {weight.fileCount === 0 ? "Nothing" : `${formatBytes(weight.bytes)}, about ${weight.estimatedTokens.toLocaleString()} tokens`}
                  </div>
                  <div className="text-xs text-muted-foreground tabular-nums">
                    {count(weight.fileCount, "file")}
                  </div>
                </Card>
              ))}
            </div>
          </details>
        </>
      ) : null}
      </div>
    </div>
  )
}
