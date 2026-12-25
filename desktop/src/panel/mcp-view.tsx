// MCP hub view: installed user MCP servers & library pack MCP servers with approval, transport, duplicate badges, and batch controls.
import * as React from "react"

import { HarnessIcon } from "@/components/harness-icons"
import {
  GlobeIcon,
  LockIcon,
  ServerIcon,
  ShieldAlertIcon,
  ShieldCheckIcon,
  TagIcon,
  TerminalIcon,
  TriangleAlertIcon,
} from "@/components/icons"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card } from "@/components/ui/card"
import { Checkbox } from "@/components/ui/checkbox"
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty"
import { Table, TableBody, TableCell, TableRow } from "@/components/ui/table"

import {
  mcpCanDirectToggle,
  mcpForAgent,
  mcpIsOn,
  mcpStateBadgeText,
  mcpStatusLabel,
  mcpTagKey,
  unreadPackFilesForTab,
} from "./hub-shared"
import { agentName, oldAgentNames } from "../../../src/harness-registry"
import { count, tagBadgeClass, type McpServerRecord } from "./model"
import { usePanel, type McpSourceFilter, type McpStatusFilter, type McpTransportFilter } from "./panel-state"
import { PanelSwitch } from "./parts"
import { ClearFilters, FilterSelect, FiltersPopover } from "./skill-filters"

function tagOptionValue(tag: string) {
  const id = tag.toLowerCase()
  return id === "all" || id === "__untagged__" || id.startsWith("#") ? `#${id}` : id
}

function matchesMcpStatus(mcp: McpServerRecord, status: McpStatusFilter): boolean {
  if (status === "all") return true
  if (status === "needs-approval") {
    return mcp.sourceKind === "library" && (mcp.approvalStatus === "needs-yes" || mcp.approvalStatus === "changed")
  }
  if (status === "refused") {
    return Boolean(mcp.refused) || mcp.approvalStatus === "refused"
  }
  if (status === "stashed") return Boolean(mcp.stashed)
  if (status === "duplicate") return mcp.duplicateStatus.status !== "unique"
  if (status === "on") return mcpIsOn(mcp)
  return !mcpIsOn(mcp)
}

function McpDuplicateBadge({ mcp }: { mcp: McpServerRecord }) {
  if (mcp.duplicateStatus.status === "unique") return null
  if (mcp.duplicateStatus.status === "active-duplicate") {
    return <Badge variant="destructive" title={mcp.duplicateStatus.detail}>Duplicate load</Badge>
  }
  if (mcp.duplicateStatus.status === "shadowed") {
    return <Badge variant="warning" title={mcp.duplicateStatus.detail}>Shadowed</Badge>
  }
  return <Badge variant="secondary" title={mcp.duplicateStatus.detail}>Symlink alias</Badge>
}

function McpStatusBadge({ mcp }: { mcp: McpServerRecord }) {
  const label = mcpStateBadgeText(mcp)
  if (!label) return null
  if (mcp.sourceKind !== "library") {
    if (mcp.stashed) return <Badge variant="warning">{label}</Badge>
    return <Badge variant="secondary" className="gap-1" title={mcp.readOnlyReason}><LockIcon className="size-3" />{label}</Badge>
  }
  if (mcp.refused || mcp.approvalStatus === "refused") {
    return <Badge variant="destructive" title={mcp.refused ?? "Refused by safety policy"}>{label}</Badge>
  }
  if (mcp.approvalStatus === "allowed") {
    if (mcp.effectiveActive) {
      return <Badge variant="success" className="gap-1" title={mcp.activeInProfiles?.length ? `Active in: ${mcp.activeInProfiles.join(", ")}` : "Active in agent copy"}><ShieldCheckIcon className="size-3" />{label}</Badge>
    }
    return <Badge variant="outline" className="gap-1 text-success-foreground border-success-border" title="Approved, not active in any generated profile output"><ShieldCheckIcon className="size-3" />{label}</Badge>
  }
  return <Badge variant="warning" className="gap-1"><ShieldAlertIcon className="size-3" />{label}</Badge>
}

export function McpView({ search, setSearch }: { search: string; setSearch: (value: string) => void }) {
  const { state, set, mcpServers: everyServer, tags, labels, actions } = usePanel()
  const { mcpHarness, mcpSource, mcpTransport, mcpStatus, mcpTag } = state
  const mcpServers = React.useMemo(() => everyServer.map((mcp) => mcpForAgent(mcp, mcpHarness)), [everyServer, mcpHarness])
  const grid = state.skillsLayout === "grid"
  const query = search.trim().toLowerCase()
  const selected = React.useMemo(() => new Set(state.selectedKeys), [state.selectedKeys])

  const filtered = React.useMemo(() => mcpServers.filter((mcp) => {
    const mcpTags = tags[mcpTagKey(mcp.id)] ?? []
    if (mcpHarness !== "all" && !mcp.harnesses.includes(mcpHarness)) return false
    if (mcpSource !== "all" && mcp.sourceKind !== mcpSource) return false
    if (mcpTransport !== "all" && mcp.transport !== mcpTransport) return false
    if (!matchesMcpStatus(mcp, mcpStatus)) return false
    if (mcpTag === "__untagged__" && mcpTags.length > 0) return false
    if (mcpTag !== "all" && mcpTag !== "__untagged__" && !mcpTags.some((t) => tagOptionValue(t) === mcpTag)) return false
    if (!query) return true
    const haystack = [
      mcp.name,
      mcp.transport,
      mcp.command ?? "",
      mcp.url ?? "",
      mcp.host ?? "",
      mcp.packId,
      mcp.relativePath,
      mcp.approvalStatus ?? "",
      mcp.refused ?? "",
      ...(mcp.envKeys ?? []),
      ...(mcp.headerKeys ?? []),
      ...mcp.harnesses,
      ...oldAgentNames(mcp.harnesses),
      ...mcp.harnesses.map((h) => labels[h] ?? h),
      ...mcpTags,
    ].join(" ").toLowerCase()
    return haystack.includes(query)
  }), [mcpServers, tags, mcpHarness, mcpSource, mcpTransport, mcpStatus, mcpTag, query, labels])

  const { harnessCounts, sourceCounts, tagOptions, untagged, needsApproval, refusedCount, duplicateCount } = React.useMemo(() => {
    const harnessCounts = new Map<string, number>()
    const sourceCounts = { installed: 0, library: 0 }
    const tagMap = new Map<string, [string, string, number]>()
    let untagged = 0
    let needsApproval = 0
    let refusedCount = 0
    let duplicateCount = 0
    for (const mcp of mcpServers) {
      sourceCounts[mcp.sourceKind]++
      for (const h of mcp.harnesses) harnessCounts.set(h, (harnessCounts.get(h) ?? 0) + 1)
      if (mcp.sourceKind === "library" && (mcpHarness === "all" || mcp.harnesses.includes(mcpHarness))) {
        if (mcp.refused || mcp.approvalStatus === "refused") refusedCount++
        else if (mcp.approvalStatus === "needs-yes" || mcp.approvalStatus === "changed") needsApproval++
      }
      if (mcp.duplicateStatus.status !== "unique") duplicateCount++
      const mcpTags = tags[mcpTagKey(mcp.id)] ?? []
      if (!mcpTags.length) untagged++
      for (const label of mcpTags) {
        const id = tagOptionValue(label)
        const existing = tagMap.get(id)
        if (existing) existing[2]++
        else tagMap.set(id, [id, label, 1])
      }
    }
    return {
      harnessCounts,
      sourceCounts,
      tagOptions: [...tagMap.values()].sort((a, b) => a[1].localeCompare(b[1])),
      untagged,
      needsApproval,
      refusedCount,
      duplicateCount,
    }
  }, [mcpServers, mcpHarness, tags])

  const activeFilters = [mcpHarness, mcpSource, mcpTransport, mcpStatus, mcpTag].filter((value) => value !== "all").length
  const active = Boolean(query || activeFilters > 0)
  const clear = () => {
    setSearch("")
    set({ mcpHarness: "all", mcpSource: "all", mcpTransport: "all", mcpStatus: "all", mcpTag: "all" })
  }

  const toggleSelection = (id: string) => {
    set((s) => {
      const next = new Set(s.selectedKeys)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return { selectedKeys: [...next] }
    })
  }

  const selectedItems = React.useMemo(() => filtered.filter((m) => selected.has(m.id)), [filtered, selected])
  const toggleableSelected = selectedItems.filter(mcpCanDirectToggle)
  const unreadPack = unreadPackFilesForTab(state.data?.unreadPackFiles, "mcp")

  const summaryOf = (mcp: McpServerRecord) => {
    if (mcp.url) return mcp.url
    if (mcp.command) return [mcp.command, ...(mcp.args ?? [])].join(" ")
    return mcp.relativePath
  }

  const renderToggle = (mcp: McpServerRecord) => {
    if (mcp.sourceKind === "library") {
      return (
        <Button
          type="button"
          variant={mcp.refused || mcp.approvalStatus === "refused" ? "outline" : "brand"}
          size="xs"
          disabled={state.busy}
          onClick={(e) => { e.stopPropagation(); actions.openMcpInspector(mcp.id, "overview") }}
        >
          {mcp.refused || mcp.approvalStatus === "refused" ? "Details" : mcp.approvalStatus === "allowed" ? "Review" : "Approve…"}
        </Button>
      )
    }
    const canToggle = mcpCanDirectToggle(mcp)
    const on = mcpIsOn(mcp)
    return (
      <div className="flex items-center gap-1.5" onClick={(e) => e.stopPropagation()}>
        <span className="text-[11px] text-muted-foreground">{mcpStatusLabel(mcp)}</span>
        <PanelSwitch
          checked={on}
          label={`Switch MCP server ${mcp.name}`}
          disabled={state.busy || !canToggle}
          onChange={() => actions.toggleMcp(mcp.id, !on)}
        />
      </div>
    )
  }

  return (
    <>
      <div className="flex shrink-0 flex-wrap items-center gap-2 border-b px-[18px] py-2.5">
        <FiltersPopover label="MCP filters" activeCount={activeFilters}>
        <FilterSelect<string>
          label="Filter by agent"
          focusKey="mcp-filter-harness"
          value={mcpHarness}
          options={[
            ["all", "All agents", mcpServers.length],
            ...[...harnessCounts.entries()].sort((a, b) => (labels[a[0]] ?? a[0]).localeCompare(labels[b[0]] ?? b[0])).map(([id, n]) => [id, labels[id] ?? id, n] as [string, string, number]),
          ]}
          onChange={(v) => set({ mcpHarness: v })}
        />
        <FilterSelect<McpSourceFilter>
          label="Filter by source"
          focusKey="mcp-filter-source"
          value={mcpSource}
          options={[
            ["all", "All sources", mcpServers.length],
            ["installed", "Installed", sourceCounts.installed],
            ["library", "Library packs", sourceCounts.library],
          ]}
          onChange={(v) => set({ mcpSource: v })}
        />
        <FilterSelect<McpTransportFilter>
          label="Filter by transport"
          focusKey="mcp-filter-transport"
          value={mcpTransport}
          options={[
            ["all", "All transports"],
            ["stdio", "stdio"],
            ["http", "HTTP"],
            ["sse", "SSE"],
          ]}
          onChange={(v) => set({ mcpTransport: v })}
        />
        <FilterSelect<McpStatusFilter>
          label="Filter by status"
          focusKey="mcp-filter-status"
          value={mcpStatus}
          options={[
            ["all", "Any status"],
            ["on", "On / Approved"],
            ["off", "Off"],
            ["needs-approval", "Needs approval", needsApproval],
            ["refused", "Refused", refusedCount],
            ["stashed", "Stashed"],
            ["duplicate", "Duplicates", duplicateCount],
          ]}
          onChange={(v) => set({ mcpStatus: v })}
        />
        <FilterSelect<string>
          label="Filter by tag"
          focusKey="mcp-filter-tag"
          value={mcpTag}
          options={[
            ["all", "All tags"],
            ...tagOptions,
            ...(untagged > 0 ? [["__untagged__", "Untagged", untagged] as [string, string, number]] : []),
          ]}
          onChange={(v) => set({ mcpTag: v })}
        />
        </FiltersPopover>
        <div className="ml-auto flex items-center gap-2">
          {active && filtered.length > 0 ? <ClearFilters onClear={clear} /> : null}
          <span role="status" className="text-xs text-muted-foreground tabular-nums">
            {active ? `${filtered.length} of ` : ""}{count(mcpServers.length, "MCP server")}
          </span>
        </div>
      </div>

      {selectedItems.length > 0 ? (
        <div className="flex shrink-0 flex-wrap items-center gap-2 border-b bg-brand-soft/60 px-[18px] py-2 text-xs">
          <span className="font-semibold text-brand-foreground">{count(selectedItems.length, "selected")}</span>
          {toggleableSelected.length > 0 ? (
            <>
              <Button
                type="button"
                variant="outline"
                size="xs"
                disabled={state.busy}
                onClick={() => actions.toggleMcpBatch(toggleableSelected.map((m) => ({ id: m.id, enabled: true })), true)}
              >
                Enable ({toggleableSelected.length})
              </Button>
              <Button
                type="button"
                variant="outline"
                size="xs"
                disabled={state.busy}
                onClick={() => actions.toggleMcpBatch(toggleableSelected.map((m) => ({ id: m.id, enabled: false })), false)}
              >
                Disable ({toggleableSelected.length})
              </Button>
            </>
          ) : null}
          <Button type="button" variant="ghost" size="xs" className="ml-auto" onClick={() => set({ selectedKeys: [] })}>
            Clear selection
          </Button>
        </div>
      ) : null}

      <div className="min-h-0 flex-1 overflow-auto p-[18px]">
        {state.data?.mcpStashError ? (
          <div className="mb-3 rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive-foreground" role="alert">
            MCP ownership record unreadable: {state.data.mcpStashError}. Installed MCP switches are disabled until this is repaired.
          </div>
        ) : null}
        {!filtered.length ? (
          <Empty className="m-auto max-w-md py-12">
            <EmptyHeader>
              <EmptyMedia variant="icon"><ServerIcon className="size-6" /></EmptyMedia>
              <EmptyTitle>
                {active ? "No matching MCP servers" : unreadPack.length ? "Pack MCP files could not be read" : "No MCP servers found"}
              </EmptyTitle>
              <EmptyDescription>
                {active
                  ? "Adjust your search or filters to see installed or library MCP servers."
                  : unreadPack.length
                    ? "Packdeck could not read every library pack file listed above, so any MCP servers inside are not shown. Restore access or fix those files, then click Re-scan."
                    : `Packdeck scans Claude, Codex, ${agentName("grok")}, ${agentName("cursor")}, Antigravity, Gemini CLI, OpenCode, Copilot, and Pi configs plus library packs without running any server.`}
              </EmptyDescription>
            </EmptyHeader>
            {active ? <ClearFilters onClear={clear} /> : unreadPack.length ? (
              <EmptyContent className="flex-row flex-wrap justify-center">
                <Button variant="brand" disabled={state.busy} onClick={actions.refresh}>Re-scan</Button>
              </EmptyContent>
            ) : null}
          </Empty>
        ) : grid ? (
          <div className="grid grid-cols-[repeat(auto-fill,minmax(310px,1fr))] gap-3">
            {filtered.map((mcp) => {
              const mcpTags = tags[mcpTagKey(mcp.id)] ?? []
              const secretKeyCount = (mcp.envKeys?.length ?? 0) + (mcp.headerKeys?.length ?? 0)
              return (
                <Card
                  key={mcp.id}
                  size="sm"
                  data-mcp-row={mcp.id}
                  data-mcp-id={mcp.id}
                  tabIndex={0}
                  onClick={() => actions.openMcpInspector(mcp.id, "overview")}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault()
                      actions.openMcpInspector(mcp.id, "overview")
                    }
                  }}
                  className="cursor-pointer gap-2.5 p-3.5 transition-colors hover:border-brand-border/70 hover:bg-surface/60"
                >
                  <div className="flex items-start gap-2">
                    {mcpCanDirectToggle(mcp) ? (
                      <div onClick={(e) => e.stopPropagation()} className="pt-0.5">
                        <Checkbox
                          aria-label={`Select MCP server ${mcp.name}`}
                          checked={selected.has(mcp.id)}
                          onCheckedChange={() => toggleSelection(mcp.id)}
                        />
                      </div>
                    ) : null}
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        {mcp.transport === "http" || mcp.transport === "sse"
                          ? <GlobeIcon className="size-3.5 shrink-0 text-muted-foreground" />
                          : <TerminalIcon className="size-3.5 shrink-0 text-muted-foreground" />}
                        <span className="truncate text-[13.5px] font-semibold">{mcp.name}</span>
                        <Badge variant="outline" className="h-4 px-1 py-0 text-[10px] uppercase">{mcp.transport}</Badge>
                      </div>
                      <div className="mt-0.5 flex flex-wrap items-center gap-1 text-[11px] text-muted-foreground">
                        <span>{mcp.sourceKind === "library" ? mcp.packId : mcp.relativePath}</span>
                        {secretKeyCount > 0 ? (
                          <span className="inline-flex items-center gap-0.5 text-muted-foreground">
                            · <LockIcon className="size-2.5" />{count(secretKeyCount, "secret key")} hidden
                          </span>
                        ) : null}
                      </div>
                    </div>
                    {renderToggle(mcp)}
                  </div>

                  <div className="truncate rounded bg-muted/60 px-2 py-1 font-mono text-[11px] text-muted-foreground" title={summaryOf(mcp)}>
                    {summaryOf(mcp)}
                  </div>

                  <div className="flex flex-wrap items-center gap-1.5">
                    {mcp.harnesses.map((h) => (
                      <Badge key={h} variant="secondary" className="gap-1 px-1.5 py-0 text-[10.5px] font-normal">
                        <HarnessIcon harness={h} className="size-3" />
                        {labels[h] ?? h}
                      </Badge>
                    ))}
                    <McpStatusBadge mcp={mcp} />
                    <McpDuplicateBadge mcp={mcp} />
                    {mcpTags.slice(0, 3).map((t) => (
                      <Badge key={t} variant="outline" className={`gap-0.5 px-1.5 py-0 text-[10px] ${tagBadgeClass(t)}`}>
                        <TagIcon className="size-2.5" />{t}
                      </Badge>
                    ))}
                  </div>
                  {mcp.duplicateStatus.status === "active-duplicate" ? (
                    <div className="flex items-start gap-1 text-[11px] text-destructive-foreground">
                      <TriangleAlertIcon className="mt-0.5 size-3 shrink-0" />
                      <span>{mcp.duplicateStatus.detail}</span>
                    </div>
                  ) : null}
                </Card>
              )
            })}
          </div>
        ) : (
          <Card size="sm" className="py-0">
            <Table>
              <TableBody>
                {filtered.map((mcp) => (
                  <TableRow
                    key={mcp.id}
                    data-mcp-row={mcp.id}
                    data-mcp-id={mcp.id}
                    className="cursor-pointer"
                    onClick={() => actions.openMcpInspector(mcp.id, "overview")}
                  >
                    <TableCell className="w-8 pr-0" onClick={(e) => e.stopPropagation()}>
                      {mcpCanDirectToggle(mcp) ? (
                        <Checkbox
                          aria-label={`Select MCP server ${mcp.name}`}
                          checked={selected.has(mcp.id)}
                          onCheckedChange={() => toggleSelection(mcp.id)}
                        />
                      ) : null}
                    </TableCell>
                    <TableCell className="whitespace-normal">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="font-semibold">{mcp.name}</span>
                        <Badge variant="outline" className="h-4 px-1 py-0 text-[10px] uppercase">{mcp.transport}</Badge>
                        <McpStatusBadge mcp={mcp} />
                        <McpDuplicateBadge mcp={mcp} />
                      </div>
                      <div className="mt-0.5 truncate font-mono text-[11px] text-muted-foreground">{summaryOf(mcp)}</div>
                    </TableCell>
                    <TableCell className="whitespace-nowrap">
                      <div className="flex flex-wrap items-center gap-1">
                        {mcp.harnesses.map((h) => (
                          <Badge key={h} variant="secondary" className="gap-1 px-1.5 py-0 text-[10.5px] font-normal">
                            <HarnessIcon harness={h} className="size-3" />
                            {labels[h] ?? h}
                          </Badge>
                        ))}
                      </div>
                    </TableCell>
                    <TableCell className="w-px text-right whitespace-nowrap">{renderToggle(mcp)}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </Card>
        )}
      </div>
    </>
  )
}
