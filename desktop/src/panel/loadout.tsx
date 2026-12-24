// Strictly local, read-only Effective Loadout and Context Cost view per coding agent.
import * as React from "react"

import { HarnessIcon } from "@/components/harness-icons"
import {
  ActivityIcon,
  BanIcon,
  BotIcon,
  CheckCircle2Icon,
  FolderOpenIcon,
  LayersIcon,
  LibraryIcon,
  RefreshCwIcon,
  SearchIcon,
  ShieldAlertIcon,
  TerminalIcon,
  TriangleAlertIcon,
  WebhookIcon,
  WrenchIcon,
  XIcon,
} from "@/components/icons"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card } from "@/components/ui/card"
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty"
import { InputGroup, InputGroupAddon, InputGroupInput } from "@/components/ui/input-group"
import { Spinner } from "@/components/ui/spinner"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"

import type {
  AgentLoadout,
  LoadoutEntry,
  LoadoutItemKind,
  LoadoutProfileImpact,
  LoadoutReport,
  LoadoutResolution,
} from "../../../src/loadout"
import { harnessSpec, isAgentNamed } from "../../../src/harness-registry"
import { EDGE } from "./home-parts"
import { APPROVAL_UNREAD } from "./hub-shared"
import { count, request } from "./model"
import { usePanel } from "./panel-state"

type KindFilter = "all" | LoadoutItemKind
type StatusFilter = "all" | "loaded" | "overlaps" | "blocked" | "disabled"

const KIND_META: Record<LoadoutItemKind, { label: string; short: string; Icon: React.ComponentType<{ className?: string }> }> = {
  skill: { label: "Skills", short: "Skill", Icon: LibraryIcon },
  hook: { label: "Hooks", short: "Hook", Icon: WebhookIcon },
  agent: { label: "Subagents", short: "Subagent", Icon: BotIcon },
  mcp: { label: "MCP servers", short: "MCP", Icon: WrenchIcon },
  command: { label: "Commands", short: "Command", Icon: TerminalIcon },
}

const ALL_KINDS: LoadoutItemKind[] = ["skill", "hook", "agent", "mcp", "command"]
const WORKSPACE_DIRS = [".claude", ".agents", ".cursor", ".github/skills", ".opencode", ".codex", ".grok"] as const

function fmtBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  if (bytes >= 10_240) return `${(bytes / 1024).toFixed(1)} KB`
  return `${bytes.toLocaleString()} B`
}

function fmtSigned(value: number, suffix = ""): string {
  if (value === 0) return `0${suffix}`
  return `${value > 0 ? "+" : ""}${value.toLocaleString()}${suffix}`
}

function resolutionBadge(resolution: LoadoutResolution): { label: string; variant: "success" | "warning" | "destructive" | "secondary" | "outline" } {
  switch (resolution) {
    case "active": return { label: "Active", variant: "success" }
    case "duplicate": return { label: "Duplicate", variant: "destructive" }
    case "comparison": return { label: "Comparison", variant: "outline" }
    case "shadowed": return { label: "Shadowed", variant: "warning" }
    case "left-out": return { label: "Left out", variant: "secondary" }
    case "needs-approval": return { label: "Needs approval", variant: "warning" }
    case "approval-unread": return { label: APPROVAL_UNREAD, variant: "warning" }
    case "refused": return { label: "Refused", variant: "destructive" }
    case "disabled": return { label: "Disabled", variant: "secondary" }
  }
}

function reloadBadge(status: AgentLoadout["reloadStatus"]): { label: string; variant: "success" | "warning" | "secondary" | "outline" } {
  switch (status) {
    case "active": return { label: "Current", variant: "success" }
    case "pending": return { label: "Reload needed", variant: "warning" }
    case "paused": return { label: "Paused", variant: "secondary" }
    case "closed": return { label: "Can't open its folder", variant: "warning" }
    case "emptied": return { label: "Its folder is empty", variant: "warning" }
    case "not-detected": return { label: "Not detected", variant: "outline" }
  }
}

function matchesStatusFilter(entry: LoadoutEntry, filter: StatusFilter): boolean {
  if (filter === "all") return true
  if (filter === "loaded") return entry.activeOnSession
  if (filter === "overlaps") return entry.resolution === "shadowed" || entry.resolution === "duplicate"
  if (filter === "blocked") return entry.resolution === "needs-approval" || entry.resolution === "refused"
  return entry.resolution === "disabled" || entry.resolution === "left-out"
}

export function Loadout() {
  const { state, set, profilesError } = usePanel()
  const [report, setReport] = React.useState<LoadoutReport | null>(null)
  const [loading, setLoading] = React.useState(true)
  const [loadError, setLoadError] = React.useState("")
  const [workspaceInput, setWorkspaceInput] = React.useState(state.loadoutWorkspace)
  const [appliedWorkspace, setAppliedWorkspace] = React.useState(state.loadoutWorkspace)
  const [selectedHarness, setSelectedHarness] = React.useState<string>("")
  const [showAllAgents, setShowAllAgents] = React.useState(false)
  const [kindFilter, setKindFilter] = React.useState<KindFilter>("all")
  const [statusFilter, setStatusFilter] = React.useState<StatusFilter>("all")
  const [search, setSearch] = React.useState("")
  const requestSeq = React.useRef(0)

  const pendingReloadKey = React.useMemo(
    () => state.reload.map((item) => item.agent).sort().join("\0"),
    [state.reload],
  )

  const fetchLoadout = React.useCallback(async (workspaceDir: string, pendingNames: string[]) => {
    const seq = ++requestSeq.current
    setLoading(true)
    setLoadError("")
    try {
      const result = await request("packdeck.loadout", {
        ...(workspaceDir.trim() ? { workspaceDir: workspaceDir.trim() } : {}),
        ...(pendingNames.length ? { pendingReloads: pendingNames } : {}),
      }) as LoadoutReport
      if (requestSeq.current !== seq) return
      setReport(result)
    } catch (error) {
      if (requestSeq.current !== seq) return
      setLoadError(error instanceof Error ? error.message : String(error))
    } finally {
      if (requestSeq.current === seq) setLoading(false)
    }
  }, [])

  React.useEffect(() => {
    if (state.busy && !report) return
    const pendingNames = pendingReloadKey ? pendingReloadKey.split("\0") : []
    void fetchLoadout(appliedWorkspace, pendingNames)
  }, [appliedWorkspace, pendingReloadKey, state.data, fetchLoadout])

  const applyWorkspace = (dir: string) => {
    const cleaned = dir.trim()
    setWorkspaceInput(cleaned)
    setAppliedWorkspace(cleaned)
    set({ loadoutWorkspace: cleaned })
  }

  const pickWorkspace = async () => {
    if (!window.packdeckPickDirectory) return
    const picked = await window.packdeckPickDirectory(workspaceInput || undefined)
    if (picked) applyWorkspace(picked)
  }

  const visibleAgents = React.useMemo(() => {
    if (!report) return []
    if (showAllAgents) return report.agents
    const active = report.agents.filter(
      (a) => a.folderFound || a.folderClosed || a.totals.loaded > 0 || a.workspaceDirsRead.length > 0 || a.totals.shadowed > 0 || a.totals.comparison > 0 || a.totals.needsApproval > 0 || a.totals.approvalUnread > 0 || a.totals.refused > 0,
    )
    return active.length > 0 ? active : report.agents
  }, [report, showAllAgents])

  const activeAgent = React.useMemo(() => {
    if (!report) return null
    return visibleAgents.find((a) => a.harness === selectedHarness) ?? visibleAgents[0] ?? report.agents[0] ?? null
  }, [report, visibleAgents, selectedHarness])

  const filteredEntries = React.useMemo(() => {
    if (!activeAgent) return []
    const q = search.trim().toLowerCase()
    const named = isAgentNamed(activeAgent.harness, q)
    return activeAgent.entries.filter((entry) => {
      if (kindFilter !== "all" && entry.kind !== kindFilter) return false
      if (!matchesStatusFilter(entry, statusFilter)) return false
      if (!q || named) return true
      return [
        entry.name,
        entry.kind,
        entry.sourceLabel,
        entry.commandSummary ?? "",
        entry.shadowedBy ?? "",
        entry.statusDetail ?? "",
        entry.profileName ?? "",
      ].some((field) => field.toLowerCase().includes(q))
    })
  }, [activeAgent, kindFilter, statusFilter, search])

  return (
    <div data-testid="loadout-view" className="loadout-view flex min-h-0 flex-1 flex-col overflow-auto bg-surface">
      {/* Optional read-only workspace folder picker bar */}
      <div className={`flex shrink-0 flex-wrap items-center gap-2 border-b bg-background py-2.5 ${EDGE}`}>
        <form
          className="flex min-w-[220px] flex-1 items-center gap-1.5"
          onSubmit={(e) => {
            e.preventDefault()
            applyWorkspace(workspaceInput)
          }}
        >
          <InputGroup className="h-8 flex-1">
            <InputGroupAddon><FolderOpenIcon className="size-3.5" /></InputGroupAddon>
            <InputGroupInput
              id="loadout-workspace-input"
              aria-label="Workspace folder for read-only override preview"
              placeholder="Optional workspace folder (.claude, .agents, .cursor, .codex, .grok, .github/skills, .opencode)"
              className="font-mono text-xs"
              value={workspaceInput}
              onChange={(e) => setWorkspaceInput(e.target.value)}
            />
          </InputGroup>
          <Button type="submit" variant="outline" size="sm" className="h-8 shrink-0 text-xs" disabled={loading}>
            Preview
          </Button>
          {window.packdeckPickDirectory ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              data-testid="loadout-pick-workspace"
              className="h-8 shrink-0 gap-1.5 text-xs"
              disabled={loading}
              onClick={() => { void pickWorkspace() }}
            >
              <FolderOpenIcon className="size-3.5" />
              <span className="max-[780px]:hidden">Browse folder</span>
            </Button>
          ) : null}
          {appliedWorkspace ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              aria-label="Clear workspace preview"
              data-testid="loadout-clear-workspace"
              className="h-8 shrink-0 px-2 text-xs text-muted-foreground"
              onClick={() => applyWorkspace("")}
            >
              <XIcon className="size-3.5" />
              <span className="max-[780px]:hidden">Clear</span>
            </Button>
          ) : null}
        </form>
        <div className="flex shrink-0 items-center gap-1.5">
          <Badge variant="outline" className="gap-1 px-2 py-0.5 text-[11px] font-normal text-muted-foreground">
            <CheckCircle2Icon className="size-3 text-success" />
            Read-only
          </Badge>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            aria-label="Reload loadout preview"
            className="h-8 px-2 text-xs"
            disabled={loading}
            onClick={() => {
              const pendingNames = pendingReloadKey ? pendingReloadKey.split("\0") : []
              void fetchLoadout(appliedWorkspace, pendingNames)
            }}
          >
            <RefreshCwIcon className="size-3.5" />
          </Button>
        </div>
      </div>

      {/* Detected workspace folders status strip */}
      {report?.workspace ? (
        <div
          data-testid="loadout-workspace-status"
          className={`flex shrink-0 flex-wrap items-center gap-1.5 border-b bg-background/70 py-2 text-xs ${EDGE}`}
        >
          <span className="font-medium text-muted-foreground">Workspace:</span>
          <span className="max-w-[320px] truncate font-mono text-[11.5px]" title={report.workspace.path}>{report.workspace.path}</span>
          {!report.workspace.exists ? (
            <Badge variant="warning" className="gap-1 text-[11px]">
              <TriangleAlertIcon className="size-3" />
              Folder not found
            </Badge>
          ) : (
            WORKSPACE_DIRS.map((dir) => {
              const found = report.workspace!.detectedDirs.includes(dir)
              return (
                <Badge
                  key={dir}
                  data-detected={found ? "true" : "false"}
                  variant={found ? "brand" : "outline"}
                  className={`font-mono text-[10.5px] font-normal ${found ? "" : "text-muted-foreground/60"}`}
                >
                  {dir}
                </Badge>
              )
            })
          )}
        </div>
      ) : null}

      {loadError ? (
        <div role="alert" className="mx-12 mt-3 flex max-[900px]:mr-4 max-[900px]:ml-8 items-center gap-2 rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive-foreground">
          <TriangleAlertIcon className="size-4 shrink-0" />
          <span>{loadError}</span>
        </div>
      ) : null}

      {loading && !report ? (
        <div className="m-auto flex items-center gap-2 py-12 text-sm text-muted-foreground">
          <Spinner />
          Calculating effective loadout…
        </div>
      ) : report && activeAgent ? (
        <div className={`flex flex-col gap-4 py-4 ${EDGE}`}>
          {/* Summary KPI strip */}
          <div className="grid grid-cols-2 gap-2.5 lg:grid-cols-4">
            <Card size="sm" className="gap-0.5 p-3">
              <span className="text-[11px] font-medium text-muted-foreground">Detected agents</span>
              <div className="text-lg font-semibold tabular-nums">
                {report.summary.detectedAgents}
                <span className="ml-1 text-xs font-normal text-muted-foreground">of {report.summary.totalAgents}</span>
              </div>
            </Card>
            <Card size="sm" className="gap-0.5 p-3">
              <span className="text-[11px] font-medium text-muted-foreground">Loaded across agents</span>
              <div className="text-lg font-semibold tabular-nums" data-testid="loadout-summary-loaded">
                {report.summary.totalLoadedItems}
                <span className="ml-1.5 text-xs font-normal text-muted-foreground">
                  {report.summary.totalShadowed > 0 ? `${report.summary.totalShadowed} shadowed` : "0 shadowed"}
                  {report.summary.totalDuplicates > 0 ? ` · ${report.summary.totalDuplicates} dup` : ""}
                </span>
              </div>
            </Card>
            <Card size="sm" className="gap-0.5 p-3">
              <span className="text-[11px] font-medium text-muted-foreground">Estimated context cost</span>
              <div className="text-lg font-semibold tabular-nums" data-testid="loadout-summary-tokens">
                ~{report.summary.totalDescriptionTokens.toLocaleString()} tok
                <span className="ml-1.5 text-xs font-normal text-muted-foreground">{fmtBytes(report.summary.totalDescriptionBytes)}</span>
              </div>
            </Card>
            <Card size="sm" className="gap-0.5 p-3">
              <span className="text-[11px] font-medium text-muted-foreground">Estimate method</span>
              <div className="mt-0.5 text-[11.5px] leading-snug text-muted-foreground">
                ceil(UTF-8 bytes / 4) for the text each agent lists in its prompt; hooks and MCP show config-only bytes separately. Secrets redacted.
              </div>
            </Card>
          </div>

          {/* Agent selector tabs */}
          <div className="flex flex-wrap items-center gap-1.5">
            <div role="tablist" aria-label="Coding agents" className="flex flex-wrap items-center gap-1.5">
              {visibleAgents.map((agent) => {
                const selected = agent.harness === activeAgent.harness
                return (
                  <Button
                    key={agent.harness}
                    type="button"
                    role="tab"
                    aria-selected={selected}
                    variant={selected ? "secondary" : "outline"}
                    size="sm"
                    data-testid={`loadout-agent-tab:${agent.harness}`}
                    onClick={() => {
                      setSelectedHarness(agent.harness)
                      setKindFilter("all")
                      setStatusFilter("all")
                    }}
                    className={`h-8 gap-1.5 px-2.5 text-xs ${selected ? "border-brand-border bg-brand-soft font-semibold text-brand-foreground" : "bg-background"}`}
                  >
                    <HarnessIcon harness={agent.harness} className="size-3.5 shrink-0" />
                    <span>{agent.display}</span>
                    <span className="rounded-full bg-background/80 px-1.5 py-px font-mono text-[10.5px] font-normal tabular-nums text-muted-foreground">
                      {agent.folderClosed ? agent.folderEmptied ? "Folder empty" : "Can't open" : `${agent.totals.loaded} · ~${agent.totals.descriptionTokens} tok`}
                    </span>
                  </Button>
                )
              })}
            </div>
            {report.agents.length > visibleAgents.length || showAllAgents ? (
              <Button
                type="button"
                variant="ghost"
                size="xs"
                className="ml-auto h-7 text-xs text-muted-foreground"
                onClick={() => setShowAllAgents((prev) => !prev)}
              >
                {showAllAgents ? "Show detected only" : `Show all ${report.agents.length} agents`}
              </Button>
            ) : null}
          </div>

          {/* Active agent header + per-kind breakdown */}
          <Card size="sm" className="gap-3 p-4" data-testid={`loadout-agent-panel:${activeAgent.harness}`}>
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div className="flex min-w-0 flex-1 basis-64 items-start gap-2.5">
                <HarnessIcon harness={activeAgent.harness} className="mt-0.5 size-5 shrink-0" />
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <h2 className="text-base font-semibold">{activeAgent.display}</h2>
                    {(() => {
                      const badge = reloadBadge(activeAgent.reloadStatus)
                      return <Badge variant={badge.variant} data-testid="loadout-reload-badge">{badge.label}</Badge>
                    })()}
                    {activeAgent.workspaceDirsRead.map((dir) => (
                      <Badge key={dir} variant="brand" className="font-mono text-[10.5px] font-normal">
                        workspace: {dir}
                      </Badge>
                    ))}
                  </div>
                  <p className="mt-0.5 text-xs text-muted-foreground">
                    {harnessSpec(activeAgent.harness)?.formerly ? `Formerly ${harnessSpec(activeAgent.harness)!.formerly} · ` : null}
                    {activeAgent.reloadDetail}
                    {activeAgent.harness === "grok" && activeAgent.workspaceDirsRead.includes(".cursor")
                      ? ` · ${activeAgent.display} also reads .cursor overrides.`
                      : null}
                  </p>
                </div>
              </div>
              {activeAgent.folderClosed ? null : <div className="text-right">
                <div className="text-base font-semibold tabular-nums" data-testid="loadout-agent-tokens">
                  ~{activeAgent.totals.descriptionTokens.toLocaleString()} tok
                </div>
                <div className="text-xs text-muted-foreground tabular-nums" data-testid="loadout-agent-bytes">
                  {fmtBytes(activeAgent.totals.descriptionBytes)} prompt · {fmtBytes(activeAgent.totals.totalFileBytes)} full
                  {activeAgent.totals.configOnlyBytes > 0 ? ` · ${fmtBytes(activeAgent.totals.configOnlyBytes)} config-only` : ""}
                </div>
              </div>}
            </div>

            {/* Per-kind breakdown pills */}
            {activeAgent.folderClosed ? null : <div className="flex flex-wrap items-center gap-1.5">
              <Button
                type="button"
                variant={kindFilter === "all" ? "secondary" : "outline"}
                size="xs"
                className="h-7 gap-1 text-xs"
                onClick={() => setKindFilter("all")}
              >
                <ActivityIcon className="size-3" />
                All ({activeAgent.totals.loaded})
              </Button>
              {ALL_KINDS.map((kind) => {
                const bucket = activeAgent.totals.byKind[kind]
                const { label, Icon } = KIND_META[kind]
                const totalKnown = bucket.loaded + bucket.comparison + bucket.shadowed + bucket.leftOut + bucket.disabled + bucket.needsApproval + bucket.approvalUnread + bucket.refused
                return (
                  <Button
                    key={kind}
                    type="button"
                    variant={kindFilter === kind ? "secondary" : "outline"}
                    size="xs"
                    data-testid={`loadout-kind-filter:${kind}`}
                    className={`h-7 gap-1.5 text-xs ${totalKnown === 0 ? "opacity-60" : ""}`}
                    onClick={() => setKindFilter(kind)}
                  >
                    <Icon className="size-3" />
                    <span>{label}</span>
                    <span className="font-mono text-[10.5px] tabular-nums text-muted-foreground">
                      {kind === "mcp" || kind === "hook"
                        ? `${bucket.loaded} · ${fmtBytes(bucket.configOnlyBytes)} cfg`
                        : `${bucket.loaded} · ~${bucket.descriptionTokens} tok`}
                    </span>
                  </Button>
                )
              })}
            </div>}
          </Card>

          {/* Profile toggle impact table */}
          {activeAgent.folderClosed ? null : <Card size="sm" className="gap-2.5 p-4" data-testid="loadout-profile-impacts">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <LayersIcon className="size-4 text-muted-foreground" />
                <h3 className="text-sm font-semibold">Profile toggle impact (read-only preview)</h3>
              </div>
              <span className="text-xs text-muted-foreground">
                Preview delta after overlap resolution if one profile flips on or off
              </span>
            </div>
            {activeAgent.profileImpacts.length === 0 ? (
              <p className="text-xs text-muted-foreground">
                {profilesError
                  ? "Your profiles could not be read, so there is no change to preview."
                  : report.profiles.length === 0
                    ? "No profiles created yet. Create a profile on Home to preview context cost savings."
                    : `${activeAgent.display} does not apply Packdeck profiles directly.`}
              </p>
            ) : (
              <div className="overflow-x-auto">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead className="text-xs">Profile</TableHead>
                      <TableHead className="text-xs">Current</TableHead>
                      <TableHead className="text-xs">Preview action</TableHead>
                      <TableHead className="text-right text-xs">Loaded delta</TableHead>
                      <TableHead className="text-right text-xs">Token delta</TableHead>
                      <TableHead className="text-right text-xs">Byte delta</TableHead>
                      <TableHead className="text-xs">Details</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {activeAgent.profileImpacts.map((imp: LoadoutProfileImpact) => {
                      const deltaClass =
                        imp.deltaDescriptionTokens < 0
                          ? "text-success-foreground"
                          : imp.deltaDescriptionTokens > 0
                            ? "text-warning-foreground"
                            : "text-muted-foreground"
                      const notes: string[] = []
                      if (imp.addedItems > 0) notes.push(`+${imp.addedItems} added`)
                      if (imp.removedItems > 0) notes.push(`-${imp.removedItems} removed`)
                      if (imp.unshadowed > 0) notes.push(`${imp.unshadowed} unshadowed`)
                      if (imp.newlyShadowed > 0) notes.push(`${imp.newlyShadowed} shadowed`)
                      return (
                        <TableRow key={imp.name} data-testid={`loadout-impact:${imp.name}`}>
                          <TableCell className="font-medium">{imp.name}</TableCell>
                          <TableCell>
                            <Badge variant={imp.currentlyOn ? "success" : "secondary"}>{imp.currentlyOn ? "On" : "Off"}</Badge>
                          </TableCell>
                          <TableCell className="text-xs text-muted-foreground">
                            {imp.currentlyOn ? "If turned off" : "If turned on"}
                          </TableCell>
                          <TableCell className="text-right font-mono text-xs tabular-nums">
                            {fmtSigned(imp.deltaLoadedCount, " items")}
                          </TableCell>
                          <TableCell className={`text-right font-mono text-xs font-medium tabular-nums ${deltaClass}`}>
                            {fmtSigned(imp.deltaDescriptionTokens, " tok")}
                          </TableCell>
                          <TableCell className="text-right font-mono text-xs tabular-nums text-muted-foreground">
                            {fmtSigned(imp.deltaDescriptionBytes, " B")}
                          </TableCell>
                          <TableCell className="text-xs text-muted-foreground">
                            {notes.length ? notes.join(" · ") : "No net change"}
                          </TableCell>
                        </TableRow>
                      )
                    })}
                  </TableBody>
                </Table>
              </div>
            )}
          </Card>}

          {/* Effective entries table */}
          {activeAgent.folderClosed ? null : <Card size="sm" className="gap-3 p-4">
            <div className="flex flex-wrap items-center gap-2">
              <div className="flex flex-wrap items-center gap-1">
                {([
                  ["all", "All"],
                  ["loaded", `Loaded (${activeAgent.totals.loaded})`],
                  ["overlaps", `Shadow / Dup (${activeAgent.totals.shadowed + activeAgent.totals.duplicate})`],
                  ["blocked", `Blocked (${activeAgent.totals.needsApproval + activeAgent.totals.refused})`],
                  ["disabled", activeAgent.totals.leftOut
                    ? `Off / left out (${activeAgent.totals.disabled + activeAgent.totals.leftOut})`
                    : `Disabled (${activeAgent.totals.disabled})`],
                ] as Array<[StatusFilter, string]>).map(([id, label]) => (
                  <Button
                    key={id}
                    type="button"
                    variant={statusFilter === id ? "secondary" : "ghost"}
                    size="xs"
                    className="h-7 text-xs"
                    onClick={() => setStatusFilter(id)}
                  >
                    {label}
                  </Button>
                ))}
              </div>
              <InputGroup className="ml-auto h-7 w-56 max-w-full">
                <InputGroupAddon><SearchIcon className="size-3.5" /></InputGroupAddon>
                <InputGroupInput
                  type="search"
                  aria-label="Filter loadout items"
                  placeholder="Filter items…"
                  className="text-xs"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                />
              </InputGroup>
            </div>

            {filteredEntries.length === 0 ? (
              <Empty className="py-6">
                <EmptyHeader>
                  <EmptyMedia variant="icon" className="size-9 rounded-lg bg-muted text-muted-foreground">
                    <BanIcon className="size-4" />
                  </EmptyMedia>
                  <EmptyTitle className="text-sm font-semibold">No loadout entries match</EmptyTitle>
                  <EmptyDescription className="text-xs">
                    {activeAgent.entries.length === 0
                      ? `No skills, hooks, subagents, MCP servers or commands were found for ${activeAgent.display}.`
                      : "Try clearing the filter or search query to view all entries."}
                  </EmptyDescription>
                </EmptyHeader>
                {(kindFilter !== "all" || statusFilter !== "all" || search) ? (
                  <EmptyContent>
                    <Button variant="outline" size="xs" onClick={() => { setKindFilter("all"); setStatusFilter("all"); setSearch("") }}>
                      Clear filters
                    </Button>
                  </EmptyContent>
                ) : null}
              </Empty>
            ) : (
              <div className="overflow-x-auto">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead className="text-xs">Item</TableHead>
                      <TableHead className="text-xs">Status</TableHead>
                      <TableHead className="text-xs">Source</TableHead>
                      <TableHead className="text-right text-xs">Est. cost</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {filteredEntries.map((entry) => {
                      const kindMeta = KIND_META[entry.kind]
                      const resBadge = resolutionBadge(entry.resolution)
                      const KindIcon = kindMeta.Icon
                      return (
                        <TableRow
                          key={entry.id}
                          data-testid={`loadout-entry:${entry.kind}:${entry.name}`}
                          data-resolution={entry.resolution}
                          className={entry.activeOnSession ? "" : "opacity-75"}
                        >
                          <TableCell className="max-w-[360px] whitespace-normal">
                            <div className="flex items-start gap-2">
                              <KindIcon className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" />
                              <div className="min-w-0">
                                <div className="flex flex-wrap items-center gap-1.5">
                                  <span className="font-medium [overflow-wrap:anywhere]">{entry.name}</span>
                                  <Badge variant="outline" className="h-4 px-1 py-0 text-[10px] font-normal">
                                    {kindMeta.short}
                                  </Badge>
                                  {entry.event ? (
                                    <Badge variant="outline" className="h-4 px-1 py-0 font-mono text-[10px] font-normal">
                                      {entry.event}
                                    </Badge>
                                  ) : null}
                                  {entry.transport ? (
                                    <Badge variant="outline" className="h-4 px-1 py-0 font-mono text-[10px] font-normal">
                                      {entry.transport}
                                    </Badge>
                                  ) : null}
                                </div>
                                {entry.commandSummary ? (
                                  <div className="mt-0.5 font-mono text-[11px] text-muted-foreground [overflow-wrap:anywhere]">
                                    {entry.commandSummary}
                                  </div>
                                ) : null}
                                {entry.winnerReason ? (
                                  <div className="mt-0.5 text-[11px] text-warning-foreground [overflow-wrap:anywhere]">
                                    {entry.winnerReason}
                                  </div>
                                ) : entry.statusDetail ? (
                                  <div className="mt-0.5 text-[11px] text-muted-foreground [overflow-wrap:anywhere]">
                                    {entry.statusDetail}
                                  </div>
                                ) : null}
                              </div>
                            </div>
                          </TableCell>
                          <TableCell className="whitespace-nowrap">
                            <Badge variant={resBadge.variant}>{resBadge.label}</Badge>
                          </TableCell>
                          <TableCell className="max-w-[260px] whitespace-normal">
                            <div className="flex flex-col gap-0.5">
                              <span className="font-mono text-[11px] [overflow-wrap:anywhere]">{entry.sourceLabel}</span>
                              <span className="text-[10.5px] text-muted-foreground">
                                {entry.scope} · rank {entry.precedenceRank}
                              </span>
                            </div>
                          </TableCell>
                          <TableCell className="text-right whitespace-nowrap tabular-nums">
                            {entry.resolution === "comparison" ? (
                              <span className="text-muted-foreground">—</span>
                            ) : entry.costKind === "config-metadata" ? (
                              <>
                                <div className={`text-xs font-medium ${entry.activeOnSession ? "text-muted-foreground" : "text-muted-foreground line-through"}`}>
                                  {fmtBytes(entry.descriptionBytes)}
                                </div>
                                <div className="text-[10.5px] text-muted-foreground">
                                  config-only
                                </div>
                              </>
                            ) : (
                              <>
                                <div className={`text-xs font-medium ${entry.activeOnSession ? "" : "text-muted-foreground line-through"}`}>
                                  ~{entry.descriptionTokens.toLocaleString()} tok
                                </div>
                                <div className="text-[10.5px] text-muted-foreground">
                                  {fmtBytes(entry.descriptionBytes)} prompt
                                  {entry.totalFileBytes > entry.descriptionBytes ? ` · ${fmtBytes(entry.totalFileBytes)} full` : ""}
                                </div>
                              </>
                            )}
                          </TableCell>
                        </TableRow>
                      )
                    })}
                  </TableBody>
                </Table>
              </div>
            )}
          </Card>}

          {/* Named warnings (if any) */}
          {report.warnings.length > 0 ? (
            <Card size="sm" className="gap-1.5 border-warning-border bg-warning-soft p-3 text-xs text-warning-foreground" data-testid="loadout-warnings">
              <div className="flex items-center gap-1.5 font-semibold">
                <ShieldAlertIcon className="size-3.5 shrink-0" />
                {count(report.warnings.length, "scan warning")}
              </div>
              <ul className="list-disc space-y-0.5 pl-5">
                {report.warnings.map((w, idx) => (
                  <li key={`${w.scope}:${w.path ?? ""}:${idx}`} className="[overflow-wrap:anywhere]">
                    {w.path ? <span className="font-mono">{w.path}: </span> : null}
                    {w.message}
                  </li>
                ))}
              </ul>
            </Card>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}
