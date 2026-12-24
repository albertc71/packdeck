// Who has what: one row for each item, one column for each agent, and in each cell what that agent does with the item.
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
import { COLUMN } from "./home-parts"
import { typeLabel, type LibraryKind } from "./library-model"
import { ModsUnread } from "./mod-inspector"
import { count, SHARED_FOLDER_WARNING } from "./model"
import { modCounts } from "./mods-model"
import { useMods, usePanel } from "./panel-state"
import { ClearFilters, FilterSelect } from "./skill-filters"

const PAGE_SIZE = 120

const KIND_ICON: Record<MatrixItemKind, React.ComponentType<{ className?: string }>> = {
  skill: LibraryIcon,
  hook: WebhookIcon,
  agent: BotIcon,
  mcp: ServerIcon,
  command: CommandIcon,
}

const CELL_STYLES: Record<Exclude<MatrixCellState, "not-applicable">, string> = {
  on: "border-success-border bg-success-soft text-success-foreground",
  "off-packdeck": "border-border bg-muted text-muted-foreground",
  "off-external": "border-warning-border bg-background text-warning-foreground",
  quarantined: "border-border bg-muted text-muted-foreground",
  "on-elsewhere": "border-warning-border bg-success-soft text-success-foreground",
  stashed: "border-border bg-muted text-muted-foreground",
  "check-incomplete": "border-warning-border bg-warning-soft text-warning-foreground",
  shadowed: "border-warning-border bg-warning-soft text-warning-foreground",
  drifted: "border-destructive/40 bg-destructive/10 text-destructive-foreground",
  "needs-approval": "border-warning-border bg-warning-soft text-warning-foreground",
  "approval-unread": "border-warning-border bg-warning-soft text-warning-foreground",
  refused: "border-destructive/40 bg-destructive/10 text-destructive-foreground",
  enforced: "border-brand-border bg-brand-soft text-brand-foreground",
  "not-loaded": "border-warning-border bg-warning-soft text-warning-foreground",
  "read-only": "border-border bg-muted/60 text-muted-foreground",
}

const STATUS_OPTIONS: Array<[MatrixStatusFilter, string]> = [
  ["all", "Any state"],
  ...(["on", "off-packdeck", "off-external", "quarantined", "on-elsewhere", "check-incomplete", "shadowed", "drifted", "needs-approval", "approval-unread", "refused", "enforced", "not-loaded", "read-only"] as const)
    .map((state): [MatrixStatusFilter, string] => [state, MATRIX_STATE_META[state].label]),
]

const KIND: Record<LibraryKind, MatrixItemKind> = { skills: "skill", hooks: "hook", agents: "agent", mcp: "mcp", commands: "command" }

// The cells a press opens for review, as their item cannot be switched from here.
const INSPECT_STATES = new Set<MatrixCellState>(["needs-approval", "approval-unread", "refused"])

function CellGlyph({ state }: { state: Exclude<MatrixCellState, "not-applicable"> }) {
  if (state === "drifted" || state === "shadowed" || state === "check-incomplete" || state === "off-external" || state === "on-elsewhere" || state === "not-loaded") return <TriangleAlertIcon className="size-3 shrink-0" />
  if (state === "needs-approval" || state === "approval-unread") return <ShieldAlertIcon className="size-3 shrink-0" />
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

  const shownState = cell.inLibraryOnly ? "off-packdeck" : cell.state
  const style = CELL_STYLES[shownState]
  const tooltipText = [
    `${row.name} · ${harnessDisplay}: ${row.kind === "command" && cell.state === "shadowed" ? cell.label : MATRIX_STATE_META[cell.state].label}`,
    cell.detail,
    cell.sharedFolder ? SHARED_FOLDER_WARNING : "",
    cell.sharedNotice ?? "",
    cell.canToggle && row.toggle ? `Press to turn it ${cell.nextEnabled ? "on" : "off"}` : INSPECT_STATES.has(cell.state) ? "Press to open it" : "",
  ].filter(Boolean).join("\n")

  const ariaLabel = `${row.name} for ${harnessDisplay}: ${cell.label}${cell.sharedFolder ? `. ${SHARED_FOLDER_WARNING}` : ""}${cell.sharedNotice ? `. ${cell.sharedNotice}` : ""}${cell.detail ? `. ${cell.detail}` : ""}`
  const isActionableToggle = Boolean(cell.canToggle && row.toggle && cell.nextEnabled !== undefined)
  const isApprovalInspect = INSPECT_STATES.has(cell.state)
  const pillClass = `inline-flex h-6 max-w-full items-center justify-center gap-1 rounded-md border px-1.5 text-xs font-medium whitespace-nowrap ${style}`

  const content = isActionableToggle ? (
    <button
      type="button"
      disabled={busy}
      aria-label={ariaLabel}
      aria-pressed={cell.state === "on" || cell.state === "drifted" || cell.state === "shadowed" || cell.state === "check-incomplete"}
      onClick={onToggle}
      className={`${pillClass} cursor-pointer hover:opacity-85 focus-visible:outline-2 focus-visible:outline-brand disabled:cursor-not-allowed disabled:opacity-60`}
    >
      <CellGlyph state={shownState} />
      <span>{cell.label}</span>
    </button>
  ) : isApprovalInspect ? (
    <button
      type="button"
      aria-label={ariaLabel}
      onClick={onInspect}
      className={`${pillClass} cursor-pointer hover:opacity-85 focus-visible:outline-2 focus-visible:outline-brand`}
    >
      <CellGlyph state={shownState} />
      <span>{cell.label}</span>
    </button>
  ) : (
    <span aria-label={ariaLabel} className={pillClass}>
      <CellGlyph state={shownState} />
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
  kind,
  search,
  setSearch,
}: {
  kind: LibraryKind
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

  const [everyType, setEveryType] = React.useState(false)
  const kindFilter: MatrixKindFilter = everyType ? "all" : KIND[kind]
  const [statusFilter, setStatusFilter] = React.useState<MatrixStatusFilter>("all")
  const [showAllAgents, setShowAllAgents] = React.useState(false)
  const [limit, setLimit] = React.useState(PAGE_SIZE)

  React.useEffect(() => {
    setEveryType(false)
    setLimit(PAGE_SIZE)
  }, [kind])

  const catalog = getCatalog()
  const skillDuplicates = getSkillDuplicates()
  const modsRead = useMods()
  const mods = modsRead?.list
  const allRows = React.useMemo(
    () => buildMatrixRows({
      catalog,
      hooks,
      mods,
      subagents,
      mcpServers,
      commands,
      skillDuplicates,
      drift: state.data?.drift,
      labels,
    }),
    [catalog, hooks, mods, subagents, mcpServers, commands, skillDuplicates, state.data?.drift, labels],
  )

  const columns = React.useMemo(
    () => matrixColumns(agents, allRows, showAllAgents),
    [agents, allRows, showAllAgents],
  )

  const filtered = React.useMemo(
    () => filterMatrixRows(allRows, columns, { kind: kindFilter, status: statusFilter, search }),
    [allRows, columns, kindFilter, statusFilter, search],
  )

  const visible = filtered.slice(0, limit)
  const filteredMods = filtered.flatMap((row) => row.mod ? [row.mod] : [])
  const activeFilters = Boolean(search.trim() || statusFilter !== "all")
  const clearFilters = () => {
    setSearch("")
    setStatusFilter("all")
  }

  const openInspect = (row: MatrixRow) => {
    const target = row.inspect
    if (target.kind === "skill") actions.openReader(target.pack, target.skill, target.relativePath, target.key, target.studioKey)
    else if (target.kind === "hook") actions.openHookInspector(target.hookId)
    else if (target.kind === "agent") actions.openAgentInspector(target.agentId)
    else if (target.kind === "mcp") actions.openMcpInspector(target.mcpId)
    else if (target.kind === "mod") actions.openModInspector(target.modId)
    else actions.openCommandInspector(target.commandId)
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

  const chip = "h-8 rounded-lg border px-2.5 text-[13px] font-medium text-muted-foreground aria-pressed:border-brand-border aria-pressed:bg-brand-soft aria-pressed:text-brand-foreground"

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-testid="coverage-matrix-view">
      <div className="shrink-0 overflow-hidden [scrollbar-gutter:stable]">
        <div className={`flex flex-wrap items-center gap-2 pb-3 ${COLUMN}`}>
          <FilterSelect<MatrixStatusFilter>
            label="Filter by state"
            focusKey="matrix-status"
            value={statusFilter}
            options={STATUS_OPTIONS}
            onChange={(value) => { setStatusFilter(value); setLimit(PAGE_SIZE) }}
          />
          <Toggle size="sm" pressed={everyType} data-matrix-kind="all" onPressedChange={(pressed) => { setEveryType(pressed); setLimit(PAGE_SIZE) }} className={chip}>Every type</Toggle>
          {undetectedCount > 0 ? (
            <Toggle size="sm" pressed={showAllAgents} data-testid="matrix-show-all-agents" onPressedChange={setShowAllAgents} className={chip}>
              {`Agents not found (${undetectedCount})`}
            </Toggle>
          ) : null}
          <div className="ml-auto flex items-center gap-1.5 text-[13px] text-muted-foreground">
            <span role="status" className="tabular-nums">{(everyType ? [`${filtered.length} of every type`] : [`${filtered.length - filteredMods.length} ${typeLabel(kind).toLowerCase()}`, ...modCounts(filteredMods)]).concat(count(columns.length, "agent")).join(" · ")}</span>
            {activeFilters ? <ClearFilters onClear={clearFilters} /> : null}
          </div>
        </div>
      </div>

      {/* The Library says this above the list of hooks, whatever its layout. */}
      {everyType && kind !== "hooks" ? <ModsUnread mods={modsRead} className={`${COLUMN} shrink-0 pb-3`} /> : null}

      {columns.length === 0 ? (
        <Empty className="m-auto max-w-md flex-none">
          <EmptyHeader>
            <EmptyMedia variant="icon" className="size-11 rounded-xl bg-brand-soft text-brand-foreground">
              <ServerIcon />
            </EmptyMedia>
            <EmptyTitle className="text-sm font-semibold">No agents found</EmptyTitle>
            <EmptyDescription>Packdeck found no agent's settings folder on this computer yet.</EmptyDescription>
          </EmptyHeader>
          {undetectedCount > 0 ? (
            <EmptyContent>
              <Button variant="outline" size="sm" onClick={() => setShowAllAgents(true)}>
                Show agents that were not found
              </Button>
            </EmptyContent>
          ) : null}
        </Empty>
      ) : filtered.length === 0 ? (
        <div className="flex flex-col items-center justify-center gap-2 py-10 text-sm">
          <span className="font-medium">{activeFilters ? "Nothing matches your search or filter." : "Nothing here yet."}</span>
        </div>
      ) : (
        <div className="flex min-h-36 flex-1 flex-col items-start overflow-hidden px-12 pb-4 [scrollbar-gutter:stable] max-[900px]:pr-4 max-[900px]:pl-8">
          <div className="min-h-0 max-w-full min-w-[min(100%,920px)] overflow-auto rounded-xl border bg-card">
            <table data-testid="coverage-matrix" className="w-full min-w-max border-separate border-spacing-0 text-left text-xs">
              <thead className="sticky top-0 z-20 bg-surface">
                <tr>
                  <th
                    scope="col"
                    className="sticky left-0 z-30 min-w-[190px] max-w-[190px] border-b bg-surface px-3 py-2 font-medium text-muted-foreground"
                  >
                    Name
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
                        <div className={`flex items-center gap-1.5 ${col.detected ? "text-foreground" : "text-muted-foreground"}`}>
                          <HarnessIcon harness={col.id} className="size-3.5 shrink-0" />
                          <span className="max-w-[72px] text-left leading-tight font-medium [overflow-wrap:anywhere]">{col.label}</span>
                        </div>
                        {!col.detected ? <span className={`font-normal ${col.closed || col.emptied ? "text-warning-foreground" : "text-muted-foreground"}`}>{col.emptied ? "Folder empty" : col.closed ? "Can't open" : "Not found"}</span> : null}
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
                        className="sticky left-0 z-10 min-w-[190px] max-w-[190px] border-b bg-card px-3 py-1.5 text-left font-normal"
                      >
                        <div className="flex items-start gap-2">
                          <Icon className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" />
                          <div className="min-w-0 flex-1">
                            <button
                              type="button"
                              onClick={() => openInspect(row)}
                              title={`Open ${row.name}`}
                              className="block max-w-full truncate rounded-sm text-left text-[13px] font-semibold text-foreground hover:underline focus-visible:outline-2 focus-visible:outline-brand"
                            >
                              {row.name}
                            </button>
                            <div title={row.subtitle} className={`text-xs text-muted-foreground ${row.mod ? "line-clamp-5 [overflow-wrap:anywhere]" : "truncate"}`}>{row.subtitle}</div>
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
            <div className="mt-3 flex shrink-0 items-center gap-2 text-xs text-muted-foreground">
              <span>{`Showing ${visible.length} of ${filtered.length}`}</span>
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
