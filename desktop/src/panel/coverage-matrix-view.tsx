// Coverage Matrix view: rows = skills/hooks/subagents/MCP/commands, columns = detected coding agents.
// Shows exact state per (item, agent) pair with Inspector access and scoped direct toggles where safe.
import * as React from "react"

import { HarnessIcon } from "@/components/harness-icons"
import {
  BotIcon,
  CommandIcon,
  LibraryIcon,
  LockIcon,
  ServerIcon,
  ShieldAlertIcon,
  TriangleAlertIcon,
  WebhookIcon,
} from "@/components/icons"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty"
import { Toggle } from "@/components/ui/toggle"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"

import {
  buildMatrixRows,
  filterMatrixRows,
  MATRIX_STATE_META,
  matrixColumns,
  notApplicableCell,
  type MatrixCell,
  type MatrixCellState,
  type MatrixItemKind,
  type MatrixKindFilter,
  type MatrixRow,
  type MatrixStatusFilter,
} from "./coverage-matrix"
import { count, SHARED_FOLDER_WARNING } from "./model"
import { usePanel, type HubTab } from "./panel-state"
import { ClearFilters, FilterSelect } from "./skill-filters"

const PAGE_SIZE = 120

const KIND_ICON: Record<MatrixItemKind, React.ComponentType<{ className?: string }>> = {
  skill: LibraryIcon,
  hook: WebhookIcon,
  agent: BotIcon,
  mcp: ServerIcon,
  command: CommandIcon,
}

const KIND_LABEL: Record<MatrixItemKind, string> = {
  skill: "Skills",
  hook: "Hooks",
  agent: "Subagents",
  mcp: "MCP",
  command: "Commands",
}

const CELL_STYLES: Record<Exclude<MatrixCellState, "not-applicable">, string> = {
  on: "border-success-border bg-success-soft text-success-foreground",
  "off-packdeck": "border-border bg-muted text-muted-foreground",
  "off-external": "border-warning-border bg-background text-warning-foreground",
  quarantined: "border-warning-border bg-warning-soft text-warning-foreground",
  "on-elsewhere": "border-warning-border bg-success-soft text-success-foreground",
  stashed: "border-warning-border bg-warning-soft text-warning-foreground",
  "check-incomplete": "border-warning-border bg-warning-soft text-warning-foreground",
  shadowed: "border-warning-border bg-warning-soft text-warning-foreground",
  drifted: "border-destructive/40 bg-destructive/10 text-destructive-foreground",
  "needs-approval": "border-warning-border bg-warning-soft text-warning-foreground",
  refused: "border-destructive/40 bg-destructive/10 text-destructive-foreground",
  enforced: "border-brand-border bg-brand-soft text-brand-foreground",
  "not-loaded": "border-warning-border bg-warning-soft text-warning-foreground",
  "read-only": "border-border bg-muted/60 text-muted-foreground",
}

const LEGEND_STATES: Array<Exclude<MatrixCellState, "not-applicable">> = [
  "on",
  "off-packdeck",
  "off-external",
  "quarantined",
  "on-elsewhere",
  "shadowed",
  "drifted",
  "needs-approval",
  "refused",
]

const STATUS_OPTIONS: Array<[MatrixStatusFilter, string]> = [
  ["all", "All states"],
  ["on", "On"],
  ["off-packdeck", "Off (Packdeck)"],
  ["off-external", "External off"],
  ["quarantined", "Quarantined"],
  ["on-elsewhere", "Still on from another folder"],
  ["stashed", "Stashed"],
  ["check-incomplete", MATRIX_STATE_META["check-incomplete"].label],
  ["shadowed", "Shadowed / Duplicate"],
  ["drifted", "Drifted"],
  ["needs-approval", "Needs approval"],
  ["refused", "Refused"],
  ["enforced", "Enforced"],
  ["not-loaded", "Not loaded"],
  ["read-only", "Read-only"],
]

function defaultKindForTab(hubTab: HubTab): MatrixKindFilter {
  if (hubTab === "hooks") return "hook"
  if (hubTab === "agents") return "agent"
  if (hubTab === "mcp") return "mcp"
  if (hubTab === "commands") return "command"
  return "all"
}

function CellGlyph({ state }: { state: Exclude<MatrixCellState, "not-applicable"> }) {
  if (state === "drifted" || state === "shadowed" || state === "check-incomplete" || state === "off-external" || state === "quarantined" || state === "on-elsewhere" || state === "not-loaded") {
    return <TriangleAlertIcon className="size-3 shrink-0" />
  }
  if (state === "needs-approval") return <ShieldAlertIcon className="size-3 shrink-0" />
  if (state === "enforced" || state === "read-only") return <LockIcon className="size-3 shrink-0" />
  if (state === "refused") return <ShieldAlertIcon className="size-3 shrink-0" />
  return <i aria-hidden="true" className={`size-1.5 shrink-0 rounded-full ${state === "on" ? "bg-success" : "bg-muted-foreground/50"}`} />
}

function MatrixCellView({
  row,
  harnessId,
  harnessDisplay,
  cell,
  busy,
  onInspect,
  onToggle,
}: {
  row: MatrixRow
  harnessId: string
  harnessDisplay: string
  cell: MatrixCell
  busy: boolean
  onInspect: () => void
  onToggle: () => void
}) {
  if (cell.state === "not-applicable") {
    return (
      <td
        data-matrix-cell={`${row.id}::${harnessId}`}
        data-matrix-state="not-applicable"
        title={cell.detail}
        className="border-b border-l px-2 py-1.5 text-center text-xs text-muted-foreground/50"
      >
        —
      </td>
    )
  }

  const style = CELL_STYLES[cell.state]
  const tooltipText = [
    `${row.name} · ${harnessDisplay}: ${row.kind === "command" && cell.state === "shadowed" ? cell.label : MATRIX_STATE_META[cell.state].label}`,
    cell.detail,
    cell.sharedFolder ? SHARED_FOLDER_WARNING : "",
    cell.sharedNotice ?? "",
    cell.canToggle && row.toggle ? `Click to turn ${cell.nextEnabled ? "on" : "off"}` : cell.state === "needs-approval" || cell.state === "refused" ? "Click to inspect" : "",
  ].filter(Boolean).join("\n")

  const ariaLabel = `${row.name} for ${harnessDisplay}: ${cell.label}${cell.sharedFolder ? `. ${SHARED_FOLDER_WARNING}` : ""}${cell.sharedNotice ? `. ${cell.sharedNotice}` : ""}${cell.detail ? `. ${cell.detail}` : ""}`
  const isActionableToggle = Boolean(cell.canToggle && row.toggle && cell.nextEnabled !== undefined)
  const isApprovalInspect = cell.state === "needs-approval" || cell.state === "refused"
  const pillClass = `inline-flex h-6 max-w-full items-center justify-center gap-1 rounded-md border px-1.5 text-[11px] font-medium whitespace-nowrap ${style}`

  const content = isActionableToggle ? (
    <button
      type="button"
      disabled={busy}
      aria-label={ariaLabel}
      aria-pressed={cell.state === "on" || cell.state === "drifted" || cell.state === "shadowed" || cell.state === "check-incomplete"}
      onClick={onToggle}
      className={`${pillClass} cursor-pointer hover:opacity-85 focus-visible:outline-2 focus-visible:outline-brand disabled:cursor-not-allowed disabled:opacity-60`}
    >
      <CellGlyph state={cell.state} />
      <span>{cell.label}</span>
    </button>
  ) : isApprovalInspect ? (
    <button
      type="button"
      aria-label={ariaLabel}
      onClick={onInspect}
      className={`${pillClass} cursor-pointer hover:opacity-85 focus-visible:outline-2 focus-visible:outline-brand`}
    >
      <CellGlyph state={cell.state} />
      <span>{cell.label}</span>
    </button>
  ) : (
    <span aria-label={ariaLabel} className={pillClass}>
      <CellGlyph state={cell.state} />
      <span>{cell.label}</span>
    </span>
  )

  return (
    <td
      data-matrix-cell={`${row.id}::${harnessId}`}
      data-matrix-state={cell.state}
      className="border-b border-l px-1.5 py-1.5 text-center align-middle"
    >
      <Tooltip>
        <TooltipTrigger render={content} />
        <TooltipContent className="max-w-72 whitespace-pre-line text-left">{tooltipText}</TooltipContent>
      </Tooltip>
    </td>
  )
}

export function CoverageMatrixView({
  search,
  setSearch,
}: {
  search: string
  setSearch: (value: string) => void
}) {
  const {
    state,
    agents,
    getCatalog,
    getSkillDuplicates,
    hooks,
    subagents,
    mcpServers,
    commands,
    labels,
    actions,
  } = usePanel()

  const [kindFilter, setKindFilter] = React.useState<MatrixKindFilter>(() => defaultKindForTab(state.hubTab))
  const [statusFilter, setStatusFilter] = React.useState<MatrixStatusFilter>("all")
  const [showAllAgents, setShowAllAgents] = React.useState(false)
  const [limit, setLimit] = React.useState(PAGE_SIZE)

  React.useEffect(() => {
    setKindFilter(defaultKindForTab(state.hubTab))
    setLimit(PAGE_SIZE)
  }, [state.hubTab])

  const catalog = getCatalog()
  const skillDuplicates = getSkillDuplicates()
  const allRows = React.useMemo(
    () => buildMatrixRows({
      catalog,
      hooks,
      subagents,
      mcpServers,
      commands,
      skillDuplicates,
      drift: state.data?.drift,
      labels,
    }),
    [catalog, hooks, subagents, mcpServers, commands, skillDuplicates, state.data?.drift, labels],
  )

  const columns = React.useMemo(
    () => matrixColumns(agents, allRows, showAllAgents),
    [agents, allRows, showAllAgents],
  )

  const kindCounts = React.useMemo(() => {
    const counts: Record<MatrixKindFilter, number> = { all: allRows.length, skill: 0, hook: 0, agent: 0, mcp: 0, command: 0 }
    for (const row of allRows) counts[row.kind]++
    return counts
  }, [allRows])

  const filtered = React.useMemo(
    () => filterMatrixRows(allRows, columns, { kind: kindFilter, status: statusFilter, search }),
    [allRows, columns, kindFilter, statusFilter, search],
  )

  const visible = filtered.slice(0, limit)
  const activeFilters = Boolean(search.trim() || statusFilter !== "all" || kindFilter !== "all")
  const clearFilters = () => {
    setSearch("")
    setStatusFilter("all")
    setKindFilter("all")
  }

  const openInspect = (row: MatrixRow) => {
    const target = row.inspect
    if (target.kind === "skill") actions.openReader(target.pack, target.skill, target.relativePath, "rendered", target.key, target.studioKey)
    else if (target.kind === "hook") actions.openHookInspector(target.hookId, "overview")
    else if (target.kind === "agent") actions.openAgentInspector(target.agentId, "overview")
    else if (target.kind === "mcp") actions.openMcpInspector(target.mcpId, "overview")
    else actions.openCommandInspector(target.commandId, "overview")
  }

  const runToggle = (row: MatrixRow, harnessId: string, nextEnabled: boolean) => {
    const target = row.toggle
    if (!target) return
    if (target.kind === "installed-skill") actions.toggleInstalled(target.packId, target.relativePath, nextEnabled, harnessId)
    else if (target.kind === "hook") actions.toggleHook(target.id, nextEnabled, harnessId, { singleAgent: true })
    else if (target.kind === "agent") actions.toggleAgentEntity(target.id, nextEnabled, harnessId)
    else if (target.kind === "mcp") actions.toggleMcp(target.id, nextEnabled, harnessId)
    else actions.toggleCommand(target.id, nextEnabled)
  }

  const undetectedCount = agents.filter((a) => !a.paused && !a.folderFound && !a.folderClosed && a.id !== "custom").length

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-testid="coverage-matrix-view">
      <div className="flex shrink-0 flex-wrap items-center gap-2 border-b px-[18px] py-2.5">
        <div role="group" aria-label="Matrix item types" className="flex flex-wrap items-center gap-1">
          {(["all", "skill", "hook", "agent", "mcp", "command"] as const).map((kind) => {
            const label = kind === "all" ? "All" : KIND_LABEL[kind]
            return (
              <Toggle
                key={kind}
                size="sm"
                pressed={kindFilter === kind}
                data-matrix-kind={kind}
                onPressedChange={(pressed) => { if (pressed) { setKindFilter(kind); setLimit(PAGE_SIZE) } }}
                className="h-7 gap-1 rounded-md px-2 text-xs text-muted-foreground aria-pressed:bg-brand-soft aria-pressed:text-brand-foreground"
              >
                <span>{label}</span>
                <span className="font-mono text-[10.5px] tabular-nums">{kindCounts[kind]}</span>
              </Toggle>
            )
          })}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <FilterSelect<MatrixStatusFilter>
            label="Filter matrix status"
            focusKey="matrix-status"
            value={statusFilter}
            options={STATUS_OPTIONS}
            onChange={(value) => { setStatusFilter(value); setLimit(PAGE_SIZE) }}
          />
          {undetectedCount > 0 ? (
            <Toggle
              size="sm"
              pressed={showAllAgents}
              data-testid="matrix-show-all-agents"
              onPressedChange={(pressed) => setShowAllAgents(pressed)}
              className="h-7 rounded-md border px-2 text-xs text-muted-foreground aria-pressed:border-brand-border aria-pressed:bg-brand-soft aria-pressed:text-brand-foreground"
            >
              {showAllAgents ? "Detected only" : `Show all agents (+${undetectedCount})`}
            </Toggle>
          ) : null}
          {activeFilters ? <ClearFilters onClear={clearFilters} /> : null}
        </div>
        <span role="status" className="ml-auto text-xs text-muted-foreground tabular-nums">
          {`${count(filtered.length, "item")} · ${count(columns.length, "agent")}`}
        </span>
      </div>

      <div aria-label="Matrix state legend" className="flex shrink-0 flex-wrap items-center gap-x-2 gap-y-1 border-b bg-surface px-[18px] py-1.5 text-[11px] text-muted-foreground">
        {LEGEND_STATES.map((stateKey) => (
          <span
            key={stateKey}
            title={MATRIX_STATE_META[stateKey].label}
            className={`inline-flex h-4.5 items-center rounded border px-1.5 text-[10.5px] font-medium ${CELL_STYLES[stateKey]}`}
          >
            {MATRIX_STATE_META[stateKey].label}
          </span>
        ))}
        <span className="ml-auto hidden text-[10.5px] lg:inline">Click an item name to inspect · Click a switchable cell to toggle</span>
      </div>

      {columns.length === 0 ? (
        <Empty className="m-auto max-w-md flex-none">
          <EmptyHeader>
            <EmptyMedia variant="icon" className="size-11 rounded-xl bg-brand-soft text-brand-foreground">
              <ServerIcon />
            </EmptyMedia>
            <EmptyTitle className="text-[15px] font-semibold">No coding agents detected</EmptyTitle>
            <EmptyDescription>Packdeck found no agent configuration folders on this computer yet.</EmptyDescription>
          </EmptyHeader>
          {undetectedCount > 0 ? (
            <EmptyContent>
              <Button variant="outline" size="sm" onClick={() => setShowAllAgents(true)}>
                Show all agents
              </Button>
            </EmptyContent>
          ) : null}
        </Empty>
      ) : filtered.length === 0 ? (
        <div className="flex flex-col items-center justify-center gap-2 py-10 text-sm">
          <span className="font-medium">{activeFilters ? "No items match your search or filters." : "No items found yet."}</span>
          {activeFilters ? <ClearFilters onClear={clearFilters} /> : null}
        </div>
      ) : (
        <div className="min-h-36 flex-1 overflow-auto bg-surface px-[18px] py-3">
          <div className="overflow-auto rounded-lg border bg-card">
            <table data-testid="coverage-matrix" className="w-full min-w-max border-collapse text-left text-xs">
              <thead className="sticky top-0 z-20 bg-surface">
                <tr>
                  <th
                    scope="col"
                    className="sticky left-0 z-30 min-w-[190px] max-w-[260px] border-b bg-surface px-3 py-2 text-[11px] font-semibold tracking-[.04em] text-muted-foreground uppercase"
                  >
                    Item
                  </th>
                  {columns.map((col) => (
                    <th
                      key={col.id}
                      scope="col"
                      data-matrix-harness={col.id}
                      title={`${col.display}${col.detected ? " (detected)" : col.emptied ? " (its folder is empty)" : col.closed ? " (Packdeck cannot open its folder)" : " (not found)"}`}
                      className="min-w-[84px] border-b border-l px-2 py-2 text-center align-middle"
                    >
                      <div className="flex flex-col items-center gap-1">
                        <div className="flex items-center gap-1">
                          <i
                            aria-hidden="true"
                            className={`size-1.5 shrink-0 rounded-full ${col.detected ? "bg-success" : col.closed ? "bg-warning" : "bg-muted-foreground/35"}`}
                          />
                          <HarnessIcon harness={col.id} className="size-3.5 shrink-0" />
                          <span className="text-[11px] font-semibold text-foreground">{col.label}</span>
                        </div>
                        {!col.detected ? <span className="text-[9.5px] font-normal text-muted-foreground">{col.emptied ? "Folder empty" : col.closed ? "Can't open" : "Not found"}</span> : null}
                      </div>
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {visible.map((row) => {
                  const Icon = KIND_ICON[row.kind]
                  return (
                    <tr
                      key={row.id}
                      data-matrix-row={row.id}
                      data-matrix-row-kind={row.kind}
                      className="hover:bg-muted/30"
                    >
                      <th
                        scope="row"
                        className="sticky left-0 z-10 min-w-[190px] max-w-[260px] border-b bg-card px-3 py-1.5 text-left font-normal"
                      >
                        <div className="flex items-start gap-2">
                          <Icon className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" />
                          <div className="min-w-0 flex-1">
                            <button
                              type="button"
                              onClick={() => openInspect(row)}
                              title={`Inspect ${row.name}`}
                              className="block max-w-full truncate rounded-sm text-left text-[12.5px] font-semibold text-foreground hover:text-brand-foreground hover:underline focus-visible:outline-2 focus-visible:outline-brand"
                            >
                              {row.name}
                            </button>
                            <div className="flex items-center gap-1 text-[10.5px] text-muted-foreground">
                              <span className="truncate">{row.subtitle}</span>
                              {row.hasIssue ? <Badge variant="warning" className="h-3.5 shrink-0 px-1 py-0 text-[9px] font-normal">Attention</Badge> : null}
                            </div>
                          </div>
                        </div>
                      </th>
                      {columns.map((col) => {
                        const cell = row.cells[col.id] ?? notApplicableCell(col.display, col)
                        return (
                          <MatrixCellView
                            key={col.id}
                            row={row}
                            harnessId={col.id}
                            harnessDisplay={col.display}
                            cell={cell}
                            busy={state.busy}
                            onInspect={() => openInspect(row)}
                            onToggle={() => {
                              if (cell.nextEnabled !== undefined) runToggle(row, col.id, cell.nextEnabled)
                            }}
                          />
                        )
                      })}
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
          {filtered.length > visible.length ? (
            <div className="mt-3 flex items-center justify-center gap-2 text-xs text-muted-foreground">
              <span>{`Showing ${visible.length} of ${filtered.length} items`}</span>
              <Button variant="outline" size="xs" onClick={() => setLimit((prev) => prev + PAGE_SIZE)}>
                Show more
              </Button>
              <Button variant="ghost" size="xs" onClick={() => setLimit(filtered.length)}>
                Show all
              </Button>
            </div>
          ) : null}
        </div>
      )}
    </div>
  )
}
