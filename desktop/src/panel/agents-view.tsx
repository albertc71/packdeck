// Agents hub view: subagents & personas sharing Card Grid / Compact List, filters, tags, batch toolbar, and Inspector.
import * as React from "react"

import { HarnessIcon } from "@/components/harness-icons"
import { BotIcon, CpuIcon, LockIcon, TagIcon, TerminalIcon, WrenchIcon } from "@/components/icons"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card } from "@/components/ui/card"
import { Checkbox } from "@/components/ui/checkbox"
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty"
import { Input } from "@/components/ui/input"
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select"
import { Table, TableBody, TableCell, TableRow } from "@/components/ui/table"

import {
  agentCanDirectToggle,
  agentIsOn,
  agentStatusLabel,
  agentTagKey,
  canAddAgentToProfile,
  entityStateLabel,
  firstToggleableAgentHarness,
  unreadPackFilesForTab,
} from "./hub-shared"
import { oldAgentNames } from "../../../src/harness-registry"
import { count, tagBadgeClass, type AgentRecord, type HarnessId } from "./model"
import { usePanel, type AgentSourceFilter, type AgentStatusFilter } from "./panel-state"
import { PanelSwitch } from "./parts"
import { ClearFilters, FilterSelect, FiltersPopover } from "./skill-filters"

function tagOptionValue(tag: string) {
  const id = tag.toLowerCase()
  return id === "all" || id === "__untagged__" || id.startsWith("#") ? `#${id}` : id
}

function matchesAgentStatus(agent: AgentRecord, harness: string, status: AgentStatusFilter): boolean {
  if (status === "all") return true
  if (status === "quarantined") return agent.quarantined
  if (status === "duplicate") return agent.duplicateStatus.status !== "unique"
  const relevant = harness === "all" ? agent.states : agent.states.filter((s) => s.harness === harness)
  if (status === "on") return agentIsOn(agent) && (harness === "all" || relevant.some((s) => s.status === "on"))
  return !agentIsOn(agent) || relevant.some((s) => s.status === "off-packdeck" || s.status === "off-external" || s.status === "quarantined")
}

function DuplicateBadge({ agent }: { agent: AgentRecord }) {
  if (agent.duplicateStatus.status === "unique") return null
  if (agent.duplicateStatus.status === "active-duplicate") {
    return <Badge variant="destructive" title={agent.duplicateStatus.detail}>Duplicate load</Badge>
  }
  if (agent.duplicateStatus.status === "shadowed") {
    return <Badge variant="warning" title={agent.duplicateStatus.detail}>Shadowed</Badge>
  }
  return <Badge variant="secondary" title={agent.duplicateStatus.detail}>Symlink alias</Badge>
}

export function AgentsView({ search, setSearch }: { search: string; setSearch: (value: string) => void }) {
  const { state, set, subagents, tags, labels, actions } = usePanel()
  const { agentHarness, agentSource, agentStatus, agentTag } = state
  const grid = state.skillsLayout === "grid"
  const query = search.trim().toLowerCase()

  const selected = React.useMemo(() => new Set(state.selectedKeys), [state.selectedKeys])

  const filtered = React.useMemo(() => subagents.filter((agent) => {
    const agentTags = tags[agentTagKey(agent.id)] ?? []
    if (agentHarness !== "all" && !agent.harnesses.includes(agentHarness)) return false
    if (agentSource !== "all" && agent.sourceKind !== agentSource) return false
    if (!matchesAgentStatus(agent, agentHarness, agentStatus)) return false
    if (agentTag === "__untagged__" && agentTags.length > 0) return false
    if (agentTag !== "all" && agentTag !== "__untagged__" && !agentTags.some((t) => tagOptionValue(t) === agentTag)) return false
    if (!query) return true
    const haystack = [
      agent.name,
      agent.agentKind,
      agent.description ?? "",
      agent.model ?? "",
      ...(agent.tools ?? []),
      agent.packId,
      agent.relativePath,
      ...agent.harnesses,
      ...oldAgentNames(agent.harnesses),
      ...agent.harnesses.map((h) => labels[h] ?? h),
      ...agentTags,
    ].join(" ").toLowerCase()
    return haystack.includes(query)
  }), [subagents, tags, agentHarness, agentSource, agentStatus, agentTag, query, labels])

  const { harnessCounts, sourceCounts, tagOptions, untagged } = React.useMemo(() => {
    const harnessCounts = new Map<string, number>()
    const sourceCounts = { installed: 0, library: 0 }
    const tagMap = new Map<string, [string, string, number]>()
    let untagged = 0
    for (const agent of subagents) {
      sourceCounts[agent.sourceKind]++
      for (const h of agent.harnesses) harnessCounts.set(h, (harnessCounts.get(h) ?? 0) + 1)
      const agentTags = tags[agentTagKey(agent.id)] ?? []
      if (!agentTags.length) untagged++
      for (const label of agentTags) {
        const id = tagOptionValue(label)
        const existing = tagMap.get(id)
        if (existing) existing[2]++
        else tagMap.set(id, [id, label, 1])
      }
    }
    const tagOptions = Array.from(tagMap.values()).sort((a, b) => a[1].localeCompare(b[1]))
    if (agentTag !== "all" && agentTag !== "__untagged__" && !tagMap.has(agentTag)) {
      tagOptions.push([agentTag, agentTag.replace(/^#/, ""), 0])
    }
    return { harnessCounts, sourceCounts, tagOptions, untagged }
  }, [subagents, tags, agentTag])

  const activeFilters = [agentHarness, agentSource, agentStatus, agentTag].filter((value) => value !== "all").length
  const active = Boolean(search || activeFilters > 0)
  const clear = () => {
    setSearch("")
    set({ agentHarness: "all", agentSource: "all", agentStatus: "all", agentTag: "all" })
  }

  const unreadPack = unreadPackFilesForTab(state.data?.unreadPackFiles, "agents")

  if (!subagents.length) {
    return (
      <Empty className="m-auto max-w-[400px] flex-none">
        <EmptyHeader>
          <EmptyMedia variant="icon" className="size-11 rounded-xl bg-brand-soft text-brand-foreground">
            <BotIcon />
          </EmptyMedia>
          <EmptyTitle className="text-[15px] font-semibold">
            {unreadPack.length ? "Pack subagent files could not be read" : "No subagents or personas discovered"}
          </EmptyTitle>
          <EmptyDescription>
            {unreadPack.length
              ? "Packdeck could not read every library pack file listed above, so any subagents inside are not shown. Restore access or fix those files, then click Re-scan."
              : "Packdeck discovers subagents and personas across your coding agents and library packs. Add a pack or click Refresh after adding subagent files."}
          </EmptyDescription>
        </EmptyHeader>
        <EmptyContent className="flex-row flex-wrap justify-center">
          <Button variant="brand" disabled={state.busy} onClick={actions.refresh}>Re-scan</Button>
        </EmptyContent>
      </Empty>
    )
  }

  return (
    <>
      <div className="flex shrink-0 flex-wrap items-center gap-2 border-b px-[18px] py-2.5">
        <FiltersPopover label="Subagent filters" activeCount={activeFilters}>
          <FilterSelect
            label="Filter subagents by coding agent"
            focusKey="agents-harness"
            value={agentHarness}
            options={[
              ["all", "All agents"],
              ...Object.entries(labels)
                .filter(([id]) => harnessCounts.has(id) || id === agentHarness)
                .map(([id, name]): [string, string, number] => [id, name, harnessCounts.get(id) ?? 0]),
            ]}
            onChange={(next) => set({ agentHarness: next })}
          />
          <FilterSelect<AgentSourceFilter>
            label="Filter agents by source"
            focusKey="agents-source"
            value={agentSource}
            options={[
              ["all", "All sources"],
              ["installed", "Installed", sourceCounts.installed],
              ["library", "Library", sourceCounts.library],
            ]}
            onChange={(next) => set({ agentSource: next })}
          />
          <FilterSelect<AgentStatusFilter>
            label="Filter agents by status"
            focusKey="agents-status"
            value={agentStatus}
            options={[
              ["all", "Any status"],
              ["on", "On"],
              ["off", "Off"],
              ["quarantined", "Quarantined"],
              ["duplicate", "Duplicate / Shadowed"],
            ]}
            onChange={(next) => set({ agentStatus: next })}
          />
          <FilterSelect
            label="Filter agents by tag"
            focusKey="agents-tag"
            value={agentTag}
            options={[["all", "All tags"], ["__untagged__", "Untagged", untagged], ...tagOptions]}
            onChange={(next) => set({ agentTag: next })}
          />
        </FiltersPopover>
        <div className="ml-auto flex items-center gap-2 max-[710px]:flex-col">
          {active && filtered.length > 0 ? <ClearFilters onClear={clear} /> : null}
          <span role="status" className="text-xs text-muted-foreground tabular-nums">
            {active ? `${filtered.length} of ` : ""}{count(subagents.length, "subagent")}
          </span>
        </div>
      </div>

      {selected.size > 0 ? <AgentsBatchToolbar selected={selected} subagents={subagents} filtered={filtered} /> : null}

      <div className="agent-results min-h-36 flex-1 overflow-auto bg-surface px-[18px] py-3.5">
        {!filtered.length ? (
          <div className="flex flex-col items-center justify-center gap-2 py-8">
            <span className="font-medium">No subagents match your search or filters.</span>
            <ClearFilters onClear={clear} />
          </div>
        ) : grid ? (
          <div className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,300px),1fr))] gap-3">
            {filtered.map((agent) => (
              <AgentCard key={agent.id} agent={agent} selected={selected.has(agent.id)} />
            ))}
          </div>
        ) : (
          <Card size="sm" className="min-w-[520px] py-0">
            <Table>
              <TableBody>
                {filtered.map((agent) => (
                  <AgentCompactRow key={agent.id} agent={agent} selected={selected.has(agent.id)} />
                ))}
              </TableBody>
            </Table>
          </Card>
        )}
      </div>
    </>
  )
}

function AgentsBatchToolbar({
  selected,
  subagents,
  filtered,
}: {
  selected: Set<string>
  subagents: AgentRecord[]
  filtered: AgentRecord[]
}) {
  const { state, set, profiles, target, actions, labels } = usePanel()
  const [batchTag, setBatchTag] = React.useState("")
  const [profileName, setProfileName] = React.useState(target?.name ?? profiles[0]?.name ?? "")
  const busy = state.busy
  const activeHarness = state.agentHarness !== "all" ? (state.agentHarness as HarnessId) : undefined
  const selectedItems = subagents.filter((a) => selected.has(a.id))
  if (selectedItems.length === 0) return null
  const hidden = selectedItems.length - filtered.filter((a) => selected.has(a.id)).length
  const toggleTargets = selectedItems
    .map((a) => {
      const harness = firstToggleableAgentHarness(a, activeHarness)
      return harness ? { id: a.id, harness } : null
    })
    .filter((item): item is { id: string; harness: HarnessId } => item !== null)
  const skippedLibrary = selectedItems.filter((a) => a.sourceKind === "library").length
  const profileTargets = selectedItems
    .filter(canAddAgentToProfile)
    .map((a) => ({
      packId: a.packId,
      kind: "agent" as const,
      memberId: a.id,
      memberName: a.name,
    }))
  const activeProfile = profiles.some((p) => p.name === profileName) ? profileName : target?.name ?? ""

  return (
    <div aria-label="Batch actions" className="batch-toolbar flex shrink-0 flex-wrap items-center gap-x-2 gap-y-1.5 border-b bg-brand-soft px-[18px] py-2">
      <span role="status" className="text-xs font-semibold text-brand-foreground">
        {`${selectedItems.length} selected`}{hidden ? ` (including ${hidden} hidden)` : ""}
      </span>
      <Button type="button" variant="outline" size="xs" disabled={!filtered.length} onClick={() => set({ selectedKeys: filtered.map((a) => a.id) })}>
        Select shown
      </Button>
      <Button type="button" variant="ghost" size="xs" onClick={() => set({ selectedKeys: [] })}>
        Clear
      </Button>
      <div className="flex items-center gap-1 border-l border-brand-border pl-2">
        {activeHarness ? <span className="text-xs">{labels[activeHarness]} only</span> : null}
        <Button
          type="button"
          variant="outline"
          size="xs"
          disabled={busy || toggleTargets.length === 0}
          onClick={() => actions.toggleAgentsBatch(toggleTargets.map((item) => ({ ...item, enabled: true })), true)}
        >
          Enable
        </Button>
        <Button
          type="button"
          variant="outline"
          size="xs"
          disabled={busy || toggleTargets.length === 0}
          onClick={() => actions.toggleAgentsBatch(toggleTargets.map((item) => ({ ...item, enabled: false })), false)}
        >
          Disable
        </Button>
      </div>
      {skippedLibrary > 0 ? (
        <span className="text-[11px] text-muted-foreground">
          {`${count(skippedLibrary, "library agent")} controlled via profiles`}
        </span>
      ) : null}
      <form
        className="flex items-center gap-1"
        onSubmit={(e) => {
          e.preventDefault()
          if (busy) return
          const tagList = batchTag.split(",").map((t) => t.trim()).filter(Boolean)
          if (!tagList.length) return
          const keys = selectedItems.map((a) => agentTagKey(a.id))
          if (!keys.length) return
          actions.batchTags(keys, { add: tagList })
          setBatchTag("")
        }}
      >
        <Input
          aria-label="Batch tag"
          placeholder="Tags"
          className="h-7 w-24 bg-background text-xs"
          value={batchTag}
          onChange={(e) => setBatchTag(e.target.value)}
        />
        <Button type="submit" variant="outline" size="xs" disabled={busy || !batchTag.trim()}>Add tag</Button>
      </form>
      {profiles.length > 0 ? (
        <div className="flex items-center gap-1">
          <NativeSelect
            size="sm"
            aria-label="Target profile for batch add"
            value={activeProfile}
            onChange={(e) => setProfileName(e.target.value)}
            className="max-w-32 [&_select]:truncate [&_select]:bg-background [&_select]:text-xs"
          >
            {profiles.map((p) => <NativeSelectOption key={p.name} value={p.name}>{p.name}</NativeSelectOption>)}
          </NativeSelect>
          <Button
            type="button"
            variant="outline"
            size="xs"
            disabled={busy || !activeProfile || profileTargets.length === 0}
            onClick={() => actions.addManyMembers(activeProfile, profileTargets)}
          >
            Add to profile
          </Button>
        </div>
      ) : null}
    </div>
  )
}

function AgentSelection({ agent, selected }: { agent: AgentRecord; selected: boolean }) {
  const { set } = usePanel()
  return (
    <Checkbox
      checked={selected}
      aria-label={`Select ${agent.name}`}
      title="Select for batch actions"
      data-focus-key={`agent-select:${agent.id}`}
      onCheckedChange={() => set((s) => ({
        selectedKeys: s.selectedKeys.includes(agent.id)
          ? s.selectedKeys.filter((k) => k !== agent.id)
          : [...s.selectedKeys, agent.id],
      }))}
      className="data-checked:border-brand data-checked:bg-brand data-checked:text-background dark:data-checked:bg-brand"
    />
  )
}

function AgentHarnessPills({ agent }: { agent: AgentRecord }) {
  const { state, labels, actions } = usePanel()
  const busy = state.busy
  return (
    <div className="flex flex-wrap items-center gap-1">
      {agent.states.map((st) => {
        const name = labels[st.harness] ?? st.harness
        const isOn = st.status === "on"
        const text = `${name} ${entityStateLabel(st.status).toLowerCase()}`
        if (!st.canToggle || agent.sourceKind === "library") {
          return (
            <Badge key={st.harness} variant="secondary" title={st.detail ?? text} className="max-w-full gap-1 px-1 text-[11px] font-normal text-muted-foreground">
              <HarnessIcon harness={st.harness} className="size-3" />
              {!st.canToggle ? <LockIcon className="size-2.5" /> : null}
              <span className="truncate">{name}</span>
              <span className="opacity-80">{entityStateLabel(st.status)}</span>
            </Badge>
          )
        }
        const style = st.status === "quarantined" || st.status === "off-external"
          ? "border-warning-border bg-warning-soft text-warning-foreground hover:bg-warning-soft/80"
          : isOn
            ? "border-success-border bg-success-soft text-success-foreground hover:bg-success-soft/80"
            : "border-border text-muted-foreground"
        return (
          <Button
            key={st.harness}
            type="button"
            variant="outline"
            size="xs"
            title={st.detail ?? `Toggle ${agent.name} for ${name} (${st.mode})`}
            aria-label={`Toggle ${agent.name} for ${name}: currently ${text}`}
            aria-pressed={isOn}
            disabled={busy}
            data-focus-key={`agent-harness:${st.harness}:${agent.id}`}
            onClick={() => actions.toggleAgentEntity(agent.id, !isOn, st.harness)}
            className={`max-w-full gap-1 rounded-md px-1.5 text-[11px] ${style}`}
          >
            <HarnessIcon harness={st.harness} className="size-3" />
            <span className="truncate">{st.status === "on" ? name : text}</span>
          </Button>
        )
      })}
    </div>
  )
}

function AgentSwitchControl({ agent }: { agent: AgentRecord }) {
  const { state, actions } = usePanel()
  const isOn = agentIsOn(agent)
  const canToggle = agentCanDirectToggle(agent)
  const statusText = agentStatusLabel(agent)

  return (
    <div className="ml-auto flex shrink-0 items-center gap-1.5">
      <span className={`text-xs font-medium ${isOn && canToggle ? "text-success-foreground" : "text-muted-foreground"}`}>
        {statusText}
      </span>
      <PanelSwitch
        checked={isOn}
        focusKey={`agent-switch:${agent.id}`}
        label={`Toggle agent ${agent.name}`}
        disabled={state.busy || !canToggle}
        onChange={() => actions.toggleAgentEntity(agent.id, !isOn, firstToggleableAgentHarness(agent))}
      />
    </div>
  )
}

function AgentCard({ agent, selected }: { agent: AgentRecord; selected: boolean }) {
  const { tags, actions } = usePanel()
  const agentTags = tags[agentTagKey(agent.id)] ?? []
  const tools = agent.tools ?? []

  return (
    <Card
      size="sm"
      data-agent-id={agent.id}
      className={`agent-card flex h-full flex-col gap-2 p-3.5 ${selected ? "bg-brand-soft ring-2 ring-brand-border" : ""}`}
    >
      <div className="flex items-start gap-2">
        <AgentSelection agent={agent} selected={selected} />
        <button
          type="button"
          data-focus-key={`agent-inspect:${agent.id}`}
          title={agent.name}
          onClick={() => actions.openAgentInspector(agent.id, "overview")}
          className="line-clamp-2 min-w-0 flex-1 rounded-sm text-left text-sm font-semibold text-foreground hover:text-brand-foreground hover:underline focus-visible:outline-brand [overflow-wrap:anywhere]"
        >
          {agent.name}
        </button>
        <AgentSwitchControl agent={agent} />
      </div>

      <div className="flex flex-wrap items-center gap-1.5">
        <Badge variant="secondary" className="text-[10.5px]">
          {agent.agentKind === "persona" ? "Persona" : "Agent"}
        </Badge>
        {agent.sourceKind === "library" ? <Badge variant="outline" className="text-[10.5px]">{agent.packId}</Badge> : null}
        {agent.quarantined ? <Badge variant="warning">Quarantined</Badge> : null}
        {agent.isSymlink ? <Badge variant="secondary">Linked</Badge> : null}
        <DuplicateBadge agent={agent} />
        <Button
          type="button"
          variant="ghost"
          size="xs"
          aria-label={`Tag ${agent.name}`}
          data-focus-key={`agent-tags:${agent.id}`}
          onClick={() => actions.openAgentInspector(agent.id, "tags")}
          className="ml-auto px-1 text-muted-foreground"
        >
          <TagIcon />{agentTags.length ? "Edit tags" : "Tag"}
        </Button>
      </div>

      <p
        title={agent.description || agent.relativePath}
        className="line-clamp-2 min-h-9 text-[13px] leading-[18px] text-sidebar-foreground [overflow-wrap:anywhere]"
      >
        {agent.description || agent.relativePath}
      </p>

      {(agent.model || tools.length > 0) ? (
        <div className="flex flex-wrap items-center gap-1">
          {agent.model ? (
            <Badge variant="outline" className="gap-1 font-mono text-[10.5px]" title={`Model: ${agent.model}`}>
              <CpuIcon className="size-2.5" />{agent.model}
            </Badge>
          ) : null}
          {tools.slice(0, 3).map((tool) => (
            <Badge key={tool} variant="secondary" className="gap-1 font-mono text-[10px]">
              <WrenchIcon className="size-2.5" />{tool}
            </Badge>
          ))}
          {tools.length > 3 ? (
            <Badge variant="secondary" className="font-mono text-[10px]">+{tools.length - 3}</Badge>
          ) : null}
        </div>
      ) : null}

      {agentTags.length ? (
        <div className="flex flex-wrap gap-1">
          {agentTags.map((tag) => (
            <Badge key={tag} variant="outline" className={`px-1.5 text-[11px] ${tagBadgeClass(tag)}`}>{tag}</Badge>
          ))}
        </div>
      ) : null}

      <div className="mt-auto flex flex-wrap items-center gap-1 border-t pt-2">
        <AgentHarnessPills agent={agent} />
        <Button
          type="button"
          variant="ghost"
          size="xs"
          aria-label={`Test ${agent.name} in terminal`}
          title={`Test ${agent.name} in terminal`}
          data-focus-key={`agent-terminal:${agent.id}`}
          data-testid={`agent-terminal:${agent.id}`}
          onClick={() => actions.openTerminalTest({ kind: "agent", id: agent.id })}
          className="ml-auto h-6 px-1.5 text-[11px] text-muted-foreground hover:text-foreground"
        >
          <TerminalIcon />Test in terminal
        </Button>
      </div>
    </Card>
  )
}

function AgentCompactRow({ agent, selected }: { agent: AgentRecord; selected: boolean }) {
  const { tags, actions } = usePanel()
  const agentTags = tags[agentTagKey(agent.id)] ?? []

  return (
    <TableRow data-agent-id={agent.id} className={selected ? "bg-brand-soft hover:bg-brand-soft" : ""}>
      <TableCell className="w-10 px-3">
        <AgentSelection agent={agent} selected={selected} />
      </TableCell>
      <TableCell className="whitespace-normal">
        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            data-focus-key={`agent-inspect:${agent.id}`}
            onClick={() => actions.openAgentInspector(agent.id, "overview")}
            className="text-left text-sm font-semibold text-foreground hover:text-brand-foreground hover:underline"
          >
            {agent.name}
          </button>
          <Badge variant="secondary" className="text-[10.5px]">{agent.agentKind === "persona" ? "Persona" : "Agent"}</Badge>
          {agent.model ? <Badge variant="outline" className="font-mono text-[10.5px]">{agent.model}</Badge> : null}
          {agent.quarantined ? <Badge variant="warning">Quarantined</Badge> : null}
          <DuplicateBadge agent={agent} />
          {agentTags.map((tag) => (
            <Badge key={tag} variant="outline" className={`px-1.5 text-[11px] ${tagBadgeClass(tag)}`}>{tag}</Badge>
          ))}
        </div>
        {agent.description ? (
          <div className="mt-0.5 line-clamp-1 text-xs text-muted-foreground [overflow-wrap:anywhere]">{agent.description}</div>
        ) : null}
      </TableCell>
      <TableCell className="whitespace-normal">
        <AgentHarnessPills agent={agent} />
      </TableCell>
      <TableCell className="w-px px-3">
        <div className="flex items-center justify-end gap-1.5">
          <Button
            type="button"
            variant="ghost"
            size="xs"
            aria-label={`Test ${agent.name} in terminal`}
            title={`Test ${agent.name} in terminal`}
            data-focus-key={`agent-terminal:${agent.id}`}
            data-testid={`agent-terminal:${agent.id}`}
            onClick={() => actions.openTerminalTest({ kind: "agent", id: agent.id })}
            className="px-1.5 text-muted-foreground hover:text-foreground"
          >
            <TerminalIcon />Test
          </Button>
          <AgentSwitchControl agent={agent} />
        </div>
      </TableCell>
    </TableRow>
  )
}
