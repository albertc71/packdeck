// Commands hub view: installed slash commands & prompts plus library pack commands, flagging duplicates and skill collisions.
import * as React from "react"

import { HarnessIcon } from "@/components/harness-icons"
import { CommandIcon, TagIcon, TriangleAlertIcon } from "@/components/icons"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card } from "@/components/ui/card"
import { Checkbox } from "@/components/ui/checkbox"
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty"
import { Table, TableBody, TableCell, TableRow } from "@/components/ui/table"

import { commandCanDirectToggle, commandIsOn, commandReadOnlyLabel, commandStateBadgeTexts, commandStatusLabel, commandTagKey, unreadPackFilesForTab } from "./hub-shared"
import { agentName, oldAgentNames } from "../../../src/harness-registry"
import { count, tagBadgeClass, type SlashCommandRecord } from "./model"
import { usePanel, type CommandSourceFilter, type CommandStatusFilter } from "./panel-state"
import { PanelSwitch } from "./parts"
import { ClearFilters, FilterSelect, FiltersPopover } from "./skill-filters"

function tagOptionValue(tag: string) {
  const id = tag.toLowerCase()
  return id === "all" || id === "__untagged__" || id.startsWith("#") ? `#${id}` : id
}

function matchesCommandStatus(cmd: SlashCommandRecord, status: CommandStatusFilter): boolean {
  if (status === "all") return true
  if (status === "quarantined") return cmd.quarantined
  if (status === "duplicate") return cmd.duplicateStatus.status !== "unique"
  if (status === "collision") return Boolean(cmd.skillCollision)
  return commandIsOn(cmd)
}

function CommandBadges({ cmd }: { cmd: SlashCommandRecord }) {
  const labels = commandStateBadgeTexts(cmd)
  return (
    <>
      {labels.map((label) => {
        if (label === "Quarantined") {
          return <Badge key={label} variant="warning" title={cmd.activeInProfiles?.length ? `Generated copy remains active in profile(s): ${cmd.activeInProfiles.join(", ")}` : undefined}>{label}</Badge>
        }
        if (label === "In profile") {
          return <Badge key={label} variant="secondary" title={`Generated profile copy in: ${cmd.activeInProfiles?.join(", ")}`}>{label}</Badge>
        }
        if (label === "Duplicate") {
          return <Badge key={label} variant="destructive" title={cmd.duplicateStatus.detail}>{label}</Badge>
        }
        if (label === "Duplicate name") {
          return <Badge key={label} variant="warning" title={cmd.duplicateStatus.detail}>{label}</Badge>
        }
        if (label === "Symlink alias") {
          return <Badge key={label} variant="secondary" title={cmd.duplicateStatus.detail}>{label}</Badge>
        }
        return (
          <Badge key={label} variant="warning" className="gap-1" title={cmd.skillCollision?.detail}>
            <TriangleAlertIcon className="size-3" />{label}
          </Badge>
        )
      })}
    </>
  )
}

export function CommandsView({ search, setSearch }: { search: string; setSearch: (value: string) => void }) {
  const { state, set, commands, tags, labels, actions } = usePanel()
  const { commandHarness, commandSource, commandStatus, commandTag } = state
  const grid = state.skillsLayout === "grid"
  const query = search.trim().toLowerCase()
  const selected = React.useMemo(() => new Set(state.selectedKeys), [state.selectedKeys])

  const filtered = React.useMemo(() => commands.filter((cmd) => {
    const cmdTags = tags[commandTagKey(cmd.id)] ?? []
    if (commandHarness !== "all" && !cmd.harnesses.includes(commandHarness)) return false
    if (commandSource !== "all" && cmd.sourceKind !== commandSource) return false
    if (!matchesCommandStatus(cmd, commandStatus)) return false
    if (commandTag === "__untagged__" && cmdTags.length > 0) return false
    if (commandTag !== "all" && commandTag !== "__untagged__" && !cmdTags.some((t) => tagOptionValue(t) === commandTag)) return false
    if (!query) return true
    const haystack = [
      cmd.name,
      cmd.slashName,
      cmd.description ?? "",
      cmd.packId,
      cmd.relativePath,
      cmd.skillCollision?.skillName ?? "",
      cmd.skillCollision ? "collision collides" : "",
      cmd.duplicateStatus.status !== "unique" ? "duplicate" : "",
      ...cmd.harnesses,
      ...oldAgentNames(cmd.harnesses),
      ...cmd.harnesses.map((h) => labels[h] ?? h),
      ...cmdTags,
    ].join(" ").toLowerCase()
    return haystack.includes(query)
  }), [commands, tags, commandHarness, commandSource, commandStatus, commandTag, query, labels])

  const { harnessCounts, sourceCounts, duplicateCount, collisionCount, tagOptions, untagged } = React.useMemo(() => {
    const harnessCounts = new Map<string, number>()
    const sourceCounts = { installed: 0, library: 0 }
    const tagMap = new Map<string, [string, string, number]>()
    let duplicateCount = 0
    let collisionCount = 0
    let untagged = 0
    for (const cmd of commands) {
      sourceCounts[cmd.sourceKind]++
      for (const h of cmd.harnesses) harnessCounts.set(h, (harnessCounts.get(h) ?? 0) + 1)
      if (cmd.duplicateStatus.status !== "unique") duplicateCount++
      if (cmd.skillCollision) collisionCount++
      const cmdTags = tags[commandTagKey(cmd.id)] ?? []
      if (!cmdTags.length) untagged++
      for (const label of cmdTags) {
        const id = tagOptionValue(label)
        const existing = tagMap.get(id)
        if (existing) existing[2]++
        else tagMap.set(id, [id, label, 1])
      }
    }
    return {
      harnessCounts,
      sourceCounts,
      duplicateCount,
      collisionCount,
      tagOptions: [...tagMap.values()].sort((a, b) => a[1].localeCompare(b[1])),
      untagged,
    }
  }, [commands, tags])

  const activeFilters = [commandHarness, commandSource, commandStatus, commandTag].filter((value) => value !== "all").length
  const active = Boolean(query || activeFilters > 0)
  const clear = () => {
    setSearch("")
    set({ commandHarness: "all", commandSource: "all", commandStatus: "all", commandTag: "all" })
  }

  const toggleSelection = (id: string) => {
    set((s) => {
      const next = new Set(s.selectedKeys)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return { selectedKeys: [...next] }
    })
  }

  const selectedItems = React.useMemo(() => filtered.filter((c) => selected.has(c.id)), [filtered, selected])
  const toggleableSelected = selectedItems.filter(commandCanDirectToggle)
  const unreadPack = unreadPackFilesForTab(state.data?.unreadPackFiles, "commands")

  return (
    <>
      <div className="flex shrink-0 flex-wrap items-center gap-2 border-b px-[18px] py-2.5">
        <FiltersPopover label="Command filters" activeCount={activeFilters}>
        <FilterSelect<string>
          label="Filter by agent"
          focusKey="command-filter-harness"
          value={commandHarness}
          options={[
            ["all", "All agents", commands.length],
            ...[...harnessCounts.entries()].sort((a, b) => (labels[a[0]] ?? a[0]).localeCompare(labels[b[0]] ?? b[0])).map(([id, n]) => [id, labels[id] ?? id, n] as [string, string, number]),
          ]}
          onChange={(v) => set({ commandHarness: v })}
        />
        <FilterSelect<CommandSourceFilter>
          label="Filter by source"
          focusKey="command-filter-source"
          value={commandSource}
          options={[
            ["all", "All sources", commands.length],
            ["installed", "Installed", sourceCounts.installed],
            ["library", "Library packs", sourceCounts.library],
          ]}
          onChange={(v) => set({ commandSource: v })}
        />
        <FilterSelect<CommandStatusFilter>
          label="Filter by status"
          focusKey="command-filter-status"
          value={commandStatus}
          options={[
            ["all", "Any status"],
            ["on", "On"],
            ["quarantined", "Quarantined"],
            ["duplicate", "Duplicates", duplicateCount],
            ["collision", "Skill collisions", collisionCount],
          ]}
          onChange={(v) => set({ commandStatus: v })}
        />
        <FilterSelect<string>
          label="Filter by tag"
          focusKey="command-filter-tag"
          value={commandTag}
          options={[
            ["all", "All tags"],
            ...tagOptions,
            ...(untagged > 0 ? [["__untagged__", "Untagged", untagged] as [string, string, number]] : []),
          ]}
          onChange={(v) => set({ commandTag: v })}
        />
        </FiltersPopover>
        <div className="ml-auto flex items-center gap-2">
          {active && filtered.length > 0 ? <ClearFilters onClear={clear} /> : null}
          <span role="status" className="text-xs text-muted-foreground tabular-nums">
            {active ? `${filtered.length} of ` : ""}{count(commands.length, "command")}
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
                onClick={() => actions.toggleCommandsBatch(toggleableSelected.map((c) => ({ id: c.id, enabled: true })), true)}
              >
                Enable ({toggleableSelected.length})
              </Button>
              <Button
                type="button"
                variant="outline"
                size="xs"
                disabled={state.busy}
                onClick={() => actions.toggleCommandsBatch(toggleableSelected.map((c) => ({ id: c.id, enabled: false })), false)}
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
        {!filtered.length ? (
          <Empty className="m-auto max-w-md py-12">
            <EmptyHeader>
              <EmptyMedia variant="icon"><CommandIcon className="size-6" /></EmptyMedia>
              <EmptyTitle>
                {active ? "No matching commands" : unreadPack.length ? "Pack command files could not be read" : "No slash commands found"}
              </EmptyTitle>
              <EmptyDescription>
                {active
                  ? "Adjust your search or filters to see slash commands and prompts."
                  : unreadPack.length
                    ? "Packdeck could not read every library pack file listed above, so any slash commands inside are not shown. Restore access or fix those files, then click Re-scan."
                    : `Packdeck scans Claude Code, ${agentName("grok")}, ${agentName("cursor")}, and OpenCode commands, Pi prompt templates, and library packs.`}
              </EmptyDescription>
            </EmptyHeader>
            {active ? <ClearFilters onClear={clear} /> : unreadPack.length ? (
              <EmptyContent className="flex-row flex-wrap justify-center">
                <Button variant="brand" disabled={state.busy} onClick={actions.refresh}>Re-scan</Button>
              </EmptyContent>
            ) : null}
          </Empty>
        ) : grid ? (
          <div className="grid grid-cols-[repeat(auto-fill,minmax(300px,1fr))] gap-3">
            {filtered.map((cmd) => {
              const cmdTags = tags[commandTagKey(cmd.id)] ?? []
              const canToggle = commandCanDirectToggle(cmd)
              const on = commandIsOn(cmd)
              return (
                <Card
                  key={cmd.id}
                  size="sm"
                  data-command-row={cmd.id}
                  data-command-id={cmd.id}
                  tabIndex={0}
                  onClick={() => actions.openCommandInspector(cmd.id, "overview")}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault()
                      actions.openCommandInspector(cmd.id, "overview")
                    }
                  }}
                  className="cursor-pointer gap-2 p-3.5 transition-colors hover:border-brand-border/70 hover:bg-surface/60"
                >
                  <div className="flex items-start gap-2">
                    {canToggle ? (
                      <div onClick={(e) => e.stopPropagation()} className="pt-0.5">
                        <Checkbox
                          aria-label={`Select command ${cmd.slashName}`}
                          checked={selected.has(cmd.id)}
                          onCheckedChange={() => toggleSelection(cmd.id)}
                        />
                      </div>
                    ) : null}
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5">
                        <code className="truncate font-mono text-[13.5px] font-semibold">{cmd.slashName}</code>
                      </div>
                      <div className="mt-0.5 truncate text-[11px] text-muted-foreground">
                        {cmd.sourceKind === "library" ? cmd.packId : cmd.relativePath}
                      </div>
                    </div>
                    {canToggle ? (
                      <div className="flex items-center gap-1.5" onClick={(e) => e.stopPropagation()}>
                        <span className="text-[11px] text-muted-foreground">{commandStatusLabel(cmd)}</span>
                        <PanelSwitch
                          checked={on}
                          label={`Switch command ${cmd.slashName}`}
                          disabled={state.busy}
                          onChange={() => actions.toggleCommand(cmd.id, !on)}
                        />
                      </div>
                    ) : (
                      <Badge variant="secondary" className="text-[10.5px]">{commandReadOnlyLabel(cmd)}</Badge>
                    )}
                  </div>
                  {cmd.description ? (
                    <div className="line-clamp-2 text-xs text-muted-foreground">{cmd.description}</div>
                  ) : null}
                  <div className="flex flex-wrap items-center gap-1.5">
                    {cmd.harnesses.map((h) => (
                      <Badge key={h} variant="secondary" className="gap-1 px-1.5 py-0 text-[10.5px] font-normal">
                        <HarnessIcon harness={h} className="size-3" />
                        {labels[h] ?? h}
                      </Badge>
                    ))}
                    <CommandBadges cmd={cmd} />
                    {cmdTags.slice(0, 3).map((t) => (
                      <Badge key={t} variant="outline" className={`gap-0.5 px-1.5 py-0 text-[10px] ${tagBadgeClass(t)}`}>
                        <TagIcon className="size-2.5" />{t}
                      </Badge>
                    ))}
                  </div>
                </Card>
              )
            })}
          </div>
        ) : (
          <Card size="sm" className="py-0">
            <Table>
              <TableBody>
                {filtered.map((cmd) => {
                  const canToggle = commandCanDirectToggle(cmd)
                  const on = commandIsOn(cmd)
                  return (
                    <TableRow
                      key={cmd.id}
                      data-command-row={cmd.id}
                      data-command-id={cmd.id}
                      className="cursor-pointer"
                      onClick={() => actions.openCommandInspector(cmd.id, "overview")}
                    >
                      <TableCell className="w-8 pr-0" onClick={(e) => e.stopPropagation()}>
                        {canToggle ? (
                          <Checkbox
                            aria-label={`Select command ${cmd.slashName}`}
                            checked={selected.has(cmd.id)}
                            onCheckedChange={() => toggleSelection(cmd.id)}
                          />
                        ) : null}
                      </TableCell>
                      <TableCell className="whitespace-normal">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <code className="font-mono font-semibold">{cmd.slashName}</code>
                          <CommandBadges cmd={cmd} />
                        </div>
                        {cmd.description ? <div className="mt-0.5 truncate text-xs text-muted-foreground">{cmd.description}</div> : null}
                      </TableCell>
                      <TableCell className="whitespace-nowrap">
                        <div className="flex flex-wrap items-center gap-1">
                          {cmd.harnesses.map((h) => (
                            <Badge key={h} variant="secondary" className="gap-1 px-1.5 py-0 text-[10.5px] font-normal">
                              <HarnessIcon harness={h} className="size-3" />
                              {labels[h] ?? h}
                            </Badge>
                          ))}
                        </div>
                      </TableCell>
                      <TableCell className="w-px text-right whitespace-nowrap" onClick={(e) => e.stopPropagation()}>
                        {canToggle ? (
                          <PanelSwitch
                            checked={on}
                            label={`Switch command ${cmd.slashName}`}
                            disabled={state.busy}
                            onChange={() => actions.toggleCommand(cmd.id, !on)}
                          />
                        ) : <Badge variant="secondary">{commandReadOnlyLabel(cmd)}</Badge>}
                      </TableCell>
                    </TableRow>
                  )
                })}
              </TableBody>
            </Table>
          </Card>
        )}
      </div>
    </>
  )
}
