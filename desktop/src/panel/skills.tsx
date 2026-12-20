// Browse the skill catalog or work with one pack at a time.
import * as React from "react"

import { HarnessIcon } from "@/components/harness-icons"
import {
  BotIcon,
  CommandIcon,
  FileIcon,
  InfoIcon,
  LayoutGridIcon,
  LibraryIcon,
  ListIcon,
  LockIcon,
  PlusIcon,
  PuzzleIcon,
  SearchIcon,
  ServerIcon,
  TagIcon,
  TerminalIcon,
  TriangleAlertIcon,
  WebhookIcon,
} from "@/components/icons"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card } from "@/components/ui/card"
import { Checkbox } from "@/components/ui/checkbox"
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty"
import { Input } from "@/components/ui/input"
import { InputGroup, InputGroupAddon, InputGroupInput } from "@/components/ui/input-group"
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select"
import { Table, TableBody, TableCell, TableRow } from "@/components/ui/table"
import { Toggle } from "@/components/ui/toggle"

import { AgentsView } from "./agents-view"
import { CommandsView } from "./commands-view"
import { DedupeBanner } from "./dedupe-banner"
import { HooksView } from "./hooks-view"
import { InstructionsView } from "./instructions-view"
import { Library } from "./library"
import { McpView } from "./mcp-view"
import { ThirdPartyPluginsView } from "./third-party-plugins-view"
import {
  agentList,
  grokOnly,
  agentStatusText,
  count,
  packSwitchState,
  NO_READER_NOTE,
  readerless,
  restorable,
  SHARED_FOLDER_WARNING,
  skillSwitchText,
  tagBadgeClass,
  type CatalogSkill,
  type DuplicateStatus,
  type HarnessId,
  type HarnessSkillState,
} from "./model"
import { useDescription, usePanel, viewOn, type HubTab, type Panel } from "./panel-state"
import { builtLabel, builtTitle, PanelSwitch, SharedSwitchBadge, switchLabel } from "./parts"
import { ClearFilters, SkillFilters, useSkillFilters } from "./skill-filters"
import type { Holder } from "./skill-switches"
import { movesSharedFolder, selectionWidth, useVirtualRows } from "./virtual"

const QuickProfileBar = React.memo(function QuickProfileBar() {
  const { state, profiles, clashes, actions } = usePanel()
  const busy = state.busy
  const anyProfileOn = profiles.some((p) => p.on)
  return (
    <div aria-label="Quick profiles" className="quick-profiles flex max-h-24 shrink-0 flex-wrap items-center gap-1.5 overflow-auto border-b bg-surface px-[18px] py-2">
      <span className="text-[11px] font-semibold tracking-[.05em] text-muted-foreground uppercase">Profiles</span>
      {profiles.length ? (
        <>
          {profiles.map((p) => {
            const hasClash = clashes.some((c) => c.profiles.includes(p.name))
            return (
              <Button
                key={p.name}
                type="button"
                variant={p.on ? "secondary" : "outline"}
                size="xs"
                aria-pressed={p.on}
                data-focus-key={`quick-profile:${p.name}`}
                disabled={busy}
                onClick={() => actions.toggleProfile(p.name, !p.on)}
                title={`${p.name} · ${p.on ? "On" : "Off"}`}
                className={`h-6 max-w-full gap-1.5 rounded-full px-2.5 text-xs ${p.on ? "border-success-border bg-success-soft text-success-foreground hover:bg-success-soft/80" : ""}`}
              >
                <i className={`size-1.5 rounded-full ${p.on ? "bg-success" : "bg-muted-foreground/40"}`} />
                <span className="truncate">{p.name}</span>
                {hasClash ? <Badge variant="warning" className="h-4 px-1 py-0 text-[10px]">clash</Badge> : null}
              </Button>
            )
          })}
          {anyProfileOn ? (
            <Button
              type="button"
              variant="ghost"
              size="xs"
              data-focus-key="quick-profiles-all-off"
              disabled={busy}
              onClick={actions.allProfilesOff}
              className="ml-auto h-6 px-2 text-[11px] text-muted-foreground"
            >
              Turn off all profiles
            </Button>
          ) : null}
        </>
      ) : (
        <Button type="button" variant="outline" size="xs" onClick={actions.startCreate} className="h-6 px-2 text-[11px]">
          <PlusIcon data-icon="inline-start" />New profile
        </Button>
      )}
    </div>
  )
})

export function Skills() {
  const { state, set, packs, installed, hooks, subagents, mcpServers, commands, enabled, actions, installedSearch } = usePanel()
  const [search, updateSearch] = React.useState(() => installedSearch.current)
  const setSearch = React.useCallback((value: string) => {
    installedSearch.current = value
    updateSearch(value)
  }, [installedSearch])
  const deferred = React.useDeferredValue(search)
  const busy = state.busy
  const hubTab = state.hubTab
  const all = hubTab !== "skills" || state.skillsMode === "all"
  const totalSkills = React.useMemo(() => packs.reduce((n, p) => n + p.skills.length, 0), [packs])
  const anyPackOn = React.useMemo(() => packs.some((p) => packSwitchState(p, installed, enabled).onCount > 0), [packs, installed, enabled])
  const pendingHookApprovals = React.useMemo(
    () => hooks.filter((h) => h.sourceKind === "library" && (h.approvalStatus === "needs-yes" || h.approvalStatus === "changed")).length,
    [hooks],
  )
  const pendingMcpApprovals = React.useMemo(
    () => mcpServers.filter((m) => m.sourceKind === "library" && (m.approvalStatus === "needs-yes" || m.approvalStatus === "changed")).length,
    [mcpServers],
  )
  const commandIssues = React.useMemo(
    () => commands.filter((c) => c.duplicateStatus.status !== "unique" || Boolean(c.skillCollision)).length,
    [commands],
  )
  const hubTabs: Array<[HubTab, string, React.ComponentType<{ className?: string }>, number | null, string]> = [
    ["skills", "Skills", LibraryIcon, totalSkills, ""],
    ["hooks", "Hooks", WebhookIcon, hooks.length, pendingHookApprovals > 0 ? `${pendingHookApprovals} hooks need approval` : ""],
    ["agents", "Agents", BotIcon, subagents.length, ""],
    ["mcp", "MCP", ServerIcon, mcpServers.length, pendingMcpApprovals > 0 ? `${pendingMcpApprovals} MCP servers need approval` : ""],
    ["commands", "Commands", CommandIcon, commands.length, commandIssues > 0 ? `${commandIssues} command conflicts` : ""],
    ["native-plugins", "Third-party plugins", PuzzleIcon, null, ""],
    ["instructions", "Instructions", FileIcon, null, ""],
  ]

  const isReadOnlyTab = hubTab === "native-plugins" || hubTab === "instructions"
  const searchPlaceholder = hubTab === "hooks"
    ? "Search hooks, events, commands, harnesses or tags"
    : hubTab === "agents"
      ? "Search agents, models, tools, harnesses or tags"
      : hubTab === "mcp"
        ? "Search MCP servers, hosts, transports, harnesses or tags"
        : hubTab === "commands"
          ? "Search slash commands, prompts, collisions, harnesses or tags"
          : hubTab === "native-plugins"
            ? "Search third-party plugins, agents, skills, MCP servers or profiles"
            : hubTab === "instructions"
              ? "Search instruction files, rules or coding tools"
              : all
                ? "Search skills, agents, packs or tags"
                : "Search packs and skills"

  const emptySkills = hubTab === "skills" && !packs.length && !installed.length

  return (
    <div className="skills-hub flex min-h-0 flex-1 flex-col overflow-auto">
      <QuickProfileBar />
      <div
        role="tablist"
        aria-label="Catalog sections"
        className="hub-switcher flex shrink-0 flex-wrap items-center gap-1.5 border-b bg-background px-[18px] py-2"
      >
        {hubTabs.map(([id, label, Icon, n, attention]) => {
          const active = hubTab === id
          return (
            <Button
              key={id}
              type="button"
              role="tab"
              aria-selected={active}
              variant={active ? "secondary" : "ghost"}
              size="sm"
              data-focus-key={`hub-tab:${id}`}
              onClick={() => actions.setHubTab(id)}
              className={`h-8 gap-1.5 px-3 text-xs ${active ? "bg-brand-soft font-semibold text-brand-foreground hover:bg-brand-soft/90" : "text-muted-foreground"}`}
            >
              <Icon className="size-3.5" />
              <span>{label}</span>
              {n !== null ? <span className="rounded-full bg-background/70 px-1.5 py-px font-mono text-[10.5px] font-normal tabular-nums">{n}</span> : null}
              {attention ? <i aria-label={attention} className="size-1.5 rounded-full bg-warning" /> : null}
            </Button>
          )
        })}
      </div>
      <DedupeBanner />
      {emptySkills ? (
        <Empty className="m-auto max-w-[380px] flex-none">
          <EmptyHeader>
            <EmptyMedia variant="icon" className="size-11 rounded-xl bg-brand-soft text-brand-foreground">
              <LibraryIcon />
            </EmptyMedia>
            <EmptyTitle className="text-[15px] font-semibold">No skills found</EmptyTitle>
            <EmptyDescription>{viewOn(state.data, "studio") ? "Scan your agent skill folders, add a custom folder in Settings, or add a pack from GitHub or a local folder." : "Scan your agent skill folders, or switch AI Studio on in Plugins to add a pack."}</EmptyDescription>
          </EmptyHeader>
          <EmptyContent className="flex-row flex-wrap justify-center">
            <Button variant="brand" disabled={busy} onClick={actions.refresh}>Re-scan</Button>
            {viewOn(state.data, "studio") ? <Button variant="outline" onClick={actions.startAdd}>Add pack</Button> : null}
          </EmptyContent>
        </Empty>
      ) : (
        <>
          <div className={`flex shrink-0 flex-wrap items-center gap-3 px-[18px] pt-3 ${all ? "" : "border-b pb-3"}`}>
            {hubTab === "skills" ? (
              <div role="group" aria-label="Skills view" className="flex rounded-lg bg-muted p-0.5">
                {([["all", "All Skills"], ["packs", "By agent / pack"]] as const).map(([mode, label]) => (
                  <Toggle
                    key={mode}
                    size="sm"
                    pressed={state.skillsMode === mode}
                    onPressedChange={(pressed) => { if (pressed) set({ skillsMode: mode, confirmPack: "" }) }}
                    data-focus-key={`skills-mode:${mode}`}
                    className="rounded-md text-xs text-muted-foreground aria-pressed:bg-card aria-pressed:text-brand-foreground aria-pressed:shadow-sm"
                  >
                    {label}
                  </Toggle>
                ))}
              </div>
            ) : null}
            {all && !isReadOnlyTab ? (
              <div role="group" aria-label="Layout" className="flex gap-0.5">
                {([["grid", "Card Grid", LayoutGridIcon], ["list", "Compact List", ListIcon]] as const).map(([layout, label, Icon]) => (
                  <Toggle key={layout} size="sm" aria-label={label} title={label}
                    pressed={state.skillsLayout === layout}
                    onPressedChange={(pressed) => { if (pressed) set({ skillsLayout: layout }) }}
                    data-focus-key={`skills-layout:${layout}`}
                    className="size-7 rounded-md px-0 text-muted-foreground aria-pressed:bg-brand-soft aria-pressed:text-brand-foreground">
                    <Icon />
                  </Toggle>
                ))}
              </div>
            ) : null}
            <InputGroup className="h-8 min-w-[180px] flex-1 max-[710px]:order-last max-[710px]:basis-full">
              <InputGroupAddon><SearchIcon /></InputGroupAddon>
              <InputGroupInput
                id={all ? "skills-search" : "input-search"}
                type="search"
                className="text-[13px]"
                placeholder={searchPlaceholder}
                aria-label={hubTab === "hooks" ? "Search hooks" : hubTab === "agents" ? "Search agents" : hubTab === "mcp" ? "Search MCP servers" : hubTab === "commands" ? "Search commands" : hubTab === "native-plugins" ? "Search third-party plugins" : hubTab === "instructions" ? "Search instructions and rules" : all ? "Search skills" : "Search packs and skills"}
                value={all ? search : state.search}
                aria-busy={all && search !== deferred}
                onChange={(e) => all ? setSearch(e.target.value) : set({ search: e.target.value })}
              />
            </InputGroup>
            {hubTab === "skills" ? (
              <Button
                variant="outline"
                size="sm"
                data-focus-key={all ? "skills-all-off" : "library-all-off"}
                disabled={busy || !anyPackOn}
                onClick={actions.allPacksOff}
                className="ml-auto h-8 text-xs"
              >
                Turn off all skills
              </Button>
            ) : null}
          </div>
          {hubTab === "hooks" ? (
            <HooksView search={deferred} setSearch={setSearch} />
          ) : hubTab === "agents" ? (
            <AgentsView search={deferred} setSearch={setSearch} />
          ) : hubTab === "mcp" ? (
            <McpView search={deferred} setSearch={setSearch} />
          ) : hubTab === "commands" ? (
            <CommandsView search={deferred} setSearch={setSearch} />
          ) : hubTab === "native-plugins" ? (
            <ThirdPartyPluginsView search={deferred} setSearch={setSearch} />
          ) : hubTab === "instructions" ? (
            <InstructionsView search={deferred} setSearch={setSearch} />
          ) : all ? (
            <AllSkills search={deferred} setSearch={setSearch} />
          ) : (
            <div className="flex min-h-48 flex-1">
              <Library />
            </div>
          )}
        </>
      )}
    </div>
  )
}

const AllSkills = React.memo(function AllSkills({ search, setSearch }: { search: string; setSearch: (value: string) => void }) {
  const { state, set, getCatalog, getSkillDuplicates, wantMany, generation, actions, latestActions, labels } = usePanel()
  const catalog = getCatalog()
  const skillDuplicates = getSkillDuplicates()
  const { filtered, active, clear, filters } = useSkillFilters(catalog, search, setSearch)
  const selected = React.useMemo(() => new Set(state.selectedKeys), [state.selectedKeys])
  return (
    <>
      <div className="flex shrink-0 flex-wrap items-center gap-2 border-b px-[18px] py-2.5">
        <SkillFilters catalog={catalog} />
        <div className="ml-auto flex items-center gap-2 max-[710px]:flex-col">
          {active && filtered.length > 0 ? <ClearFilters onClear={clear} /> : null}
          <span role="status" className="text-xs text-muted-foreground tabular-nums">
            {active ? `${filtered.length} of ` : ""}{count(catalog.length, "skill")}
          </span>
        </div>
      </div>
      {selected.size > 0 ? <BatchToolbar selected={selected} catalog={catalog} filtered={filtered} /> : null}
      {/* Only write controls subscribe to SkillBusy so reads and navigation stay usable while a change runs. */}
      <SkillBusy.Provider value={state.busy}>
        <SkillResults
          catalog={catalog} items={filtered} filters={filters} selected={selected} grid={state.skillsLayout === "grid"}
          readerKey={state.reader?.key}
          skillDuplicates={skillDuplicates}
          set={set} latestActions={latestActions} labels={labels} wantMany={wantMany} generation={generation}
        >
          {!filtered.length ? (
            <div className="flex flex-col items-center justify-center gap-2 py-6">
              <span className="font-medium">{active ? "No skills match your search or filters." : "No skills in these packs."}</span>
              {active ? <ClearFilters onClear={clear} /> : <Button variant="outline" size="sm" onClick={actions.refresh} disabled={state.busy}>Re-scan</Button>}
            </div>
          ) : null}
        </SkillResults>
      </SkillBusy.Provider>
    </>
  )
})

// Only the controls subscribe so a request can lock every visible skill without redrawing its row.
const SkillBusy = React.createContext(false)

type ResultsProps = Pick<Panel, "set" | "latestActions" | "labels" | "wantMany" | "generation"> & {
  catalog: CatalogSkill[]
  items: CatalogSkill[]
  filters: string
  selected: Set<string>
  grid: boolean
  readerKey?: string
  skillDuplicates: Map<string, DuplicateStatus>
  children: React.ReactNode
}

const SkillResults = React.memo(function SkillResults({
  catalog, items, filters, selected, grid, readerKey, skillDuplicates, set, latestActions, labels, wantMany, generation, children,
}: ResultsProps) {
  const { ref, measure, rows, count, columns, height, stride, total, switchWidth } = useVirtualRows(catalog, items, grid, filters, labels, readerKey, skillDuplicates)
  React.useLayoutEffect(() => {
    const mounted = rows.flatMap((row) => items.slice(row * columns, (row + 1) * columns))
    wantMany(mounted.map((item) => ({ pack: item.packId, skill: item.name, relativePath: item.relativePath, studioKey: item.skill.studioKey })))
    return () => wantMany([])
  }, [rows, columns, items, generation, wantMany])

  const skill = (item: CatalogSkill, rowIndex?: number) => (
    <SkillRow key={item.skill.studioKey ?? item.key} item={item} duplicate={skillDuplicates.get(item.key)} labels={labels} rowIndex={rowIndex} selected={selected.has(item.key)}
      set={set} latestActions={latestActions} />
  )
  const body: React.ReactNode[] = []
  if (!grid) {
    // Pins can leave several gaps. Keep the keyed rows as siblings as each gap opens and closes.
    // Chromium can draw a kept table row at its previous height, which holds a list short of its last
    // skill, so a gap of another size is a new row.
    let next = 0
    const spaceTo = (row: number) => {
      if (row > next) body.push(
        <tr key={`gap-${next}-${row}`} aria-hidden="true"><td colSpan={4} className="p-0" style={{ height: (row - next) * height }} /></tr>
      )
    }
    for (const row of rows) {
      spaceTo(row)
      body.push(skill(items[row], row + 1))
      next = row + 1
    }
    spaceTo(count)
  }

  return (
    <div ref={ref} onScroll={measure} className="skill-results min-h-36 flex-1 overflow-auto bg-surface px-[18px] py-3.5 [overflow-anchor:none]">
      {!items.length ? children : grid ? (
        <div role="table" aria-rowcount={count} className="relative" style={{ height: total }}>
          {rows.map((row) => (
            <div key={row} role="row" aria-rowindex={row + 1}
              className="absolute inset-x-0 grid grid-cols-[repeat(auto-fill,minmax(min(100%,285px),1fr))] grid-rows-1 gap-3"
              style={{ top: row * stride, height }}>
              {items.slice(row * columns, (row + 1) * columns).map((item) => skill(item))}
            </div>
          ))}
        </div>
      ) : (
        <Card size="sm" className="min-w-[480px] py-0">
          <Table aria-rowcount={count} style={{ tableLayout: "fixed", "--skill-height": `${height}px` } as React.CSSProperties}>
            <colgroup>
              <col style={{ width: selectionWidth }} />
              <col style={{ width: `calc(60% - ${selectionWidth + switchWidth}px)` }} />
              <col style={{ width: "40%" }} />
              <col style={{ width: switchWidth }} />
            </colgroup>
            <TableBody>{body}</TableBody>
          </Table>
        </Card>
      )}
    </div>
  )
})

function BatchToolbar({
  selected,
  catalog,
  filtered,
}: {
  selected: Set<string>
  catalog: CatalogSkill[]
  filtered: CatalogSkill[]
}) {
  const { state, set, profiles, target, actions, enabled, labels } = usePanel()
  const [batchTag, setBatchTag] = React.useState("")
  const [profileName, setProfileName] = React.useState(target?.name ?? profiles[0]?.name ?? "")
  const busy = state.busy
  const selectedItems = catalog.filter((item) => selected.has(item.key))
  const hidden = selected.size - filtered.filter((item) => selected.has(item.key)).length
  const activeHarness = state.installedHarness !== "all" ? (state.installedHarness as HarnessId) : undefined
  const installedItems = selectedItems
    .filter((item) => item.installed && !item.system && item.states.some((s) => s.canToggle && (!activeHarness || s.harness === activeHarness)))
  const installedTargets = installedItems
    .map((item) => ({ packId: item.packId, relativePath: item.installed!.relativePath, ...(activeHarness ? { harness: activeHarness } : {}) }))
  // A folder no found agent reads that Packdeck moved can only be put back, which Enable does for every agent at once.
  const restoreTargets = activeHarness ? [] : selectedItems
    .filter((item) => item.installed && !item.system && restorable(item))
    .map((item) => ({ packId: item.packId, relativePath: item.installed!.relativePath }))
  const batchLibraryOn = state.data?.batchLibrarySwitch !== "off"
  const libraryItems = selectedItems
    .filter((item) => !item.installed && !item.pack.libraryOnly && !item.system && (!activeHarness || item.harnesses.includes(activeHarness)))
  const libraryTargets = libraryItems.map((item) => ({ name: item.name, packId: item.packId, ...(activeHarness ? { harness: activeHarness } : {}) }))
  const activeLibraryItems = batchLibraryOn ? libraryItems : []
  const activeLibraryTargets = batchLibraryOn ? libraryTargets : []
  // A library target names a skill, not a folder, so it also switches the copies of that name in its pack that are not
  // selected, or not shown.
  const targetedNames = new Set(activeLibraryTargets.map((item) => JSON.stringify([item.packId, item.name])))
  const otherCopies = targetedNames.size
    ? catalog.filter((item) => !item.installed && !selected.has(item.key) && targetedNames.has(JSON.stringify([item.packId, item.name]))).length
    : 0
  // Claude and Grok switch by skill name and Antigravity by folder name, so a target also reaches other skills, and
  // another skill's saved switch, or Grok's own settings, keep a target off for them after Enable. The reach counted is
  // Enable's, which holds Disable's: a Grok entry Packdeck wrote comes out on Enable only.
  const batchAgents = activeHarness ? [activeHarness] : enabled.agents
  const reached = new Set<string>()
  const reachedAgents = new Set<HarnessId>()
  const heldAgents = new Set<HarnessId>()
  const heldBy = new Set<"switch" | "settings">()
  // Enable takes out every saved switch of a library skill it targets, and an installed folder's switches for each agent
  // it switches that were saved for that folder's path or for none (matchesOp in src/engine.ts), so only a switch it
  // leaves holds a target off after it.
  const clears = (holder: Holder, agent: HarnessId) =>
    targetedNames.has(JSON.stringify([holder.packId, holder.name])) ||
    installedItems.some((item) => item.packId === holder.packId && item.name === holder.name &&
      (!holder.path || holder.path === item.installed!.relativePath) &&
      item.states.some((s) => s.harness === agent && s.canToggle && (!activeHarness || s.harness === activeHarness)))
  let heldOff = 0
  const selectedFolders = new Set(installedItems.map((item) => JSON.stringify([item.packId, item.installed!.relativePath])))
  for (const item of activeLibraryItems) {
    for (const where of enabled.reach(item.packId, item.name, batchAgents, true, (packId, path) => selectedFolders.has(JSON.stringify([packId, path])))) {
      if (targetedNames.has(JSON.stringify([where.packId, where.name]))) continue
      for (const copy of where.copies) reached.add(JSON.stringify([where.packId, where.name, copy]))
      for (const agent of where.agents) reachedAgents.add(agent)
    }
    const holding = enabled.offElsewhere(item.packId, item.name, item.relativePath, clears)
      .flatMap((where) => where.agents).filter((agent) => batchAgents.includes(agent))
    const settings: HarnessId[] = batchAgents.includes("grok") && enabled.grokSettingsOff(item.packId, item.name) === "off-external" ? ["grok"] : []
    if (holding.length) heldBy.add("switch")
    if (settings.length) heldBy.add("settings")
    if (holding.length || settings.length) heldOff++
    for (const agent of [...holding, ...settings]) heldAgents.add(agent)
  }
  const heldReason = heldBy.size === 2 ? "a switch saved for another skill, or Grok's own settings, keep"
    : heldBy.has("switch") ? "a switch saved for another skill keeps"
    : "Grok's own settings keep"
  const sharedFolders = activeHarness
    ? selectedItems.filter((item) => item.installed && !item.system && item.states.some((s) => s.harness === activeHarness && s.canToggle && switchesSharedFolder(s))).length
    : 0
  const skippedLibraryCount = batchLibraryOn ? 0 : libraryTargets.length
  const profileTargets = selectedItems
    .filter((item) => !grokOnly(item.pack) && !item.pack.libraryOnly && !item.system)
    .map((item) => ({ packId: item.packId, skillName: item.name, ...(item.relativePath ? { relativePath: item.relativePath } : {}) }))

  const activeProfile = profiles.some((p) => p.name === profileName) ? profileName : target?.name ?? ""

  return (
    <div aria-label="Batch actions" className="batch-toolbar flex shrink-0 flex-wrap items-center gap-x-2 gap-y-1.5 border-b bg-brand-soft px-[18px] py-2">
      <span role="status" className="text-xs font-semibold text-brand-foreground">
        {`${selected.size} selected`}{hidden ? ` (including ${hidden} hidden)` : ""}
      </span>
      <Button type="button" variant="outline" size="xs" disabled={!filtered.length} title="Replace selection with shown skills" onClick={() => set({ selectedKeys: filtered.map((i) => i.key) })}>
        Select shown
      </Button>
      <Button type="button" variant="ghost" size="xs" onClick={() => set({ selectedKeys: [] })}>
        Clear
      </Button>
      <div className="flex items-center gap-1 border-l border-brand-border pl-2">
        {activeHarness ? <span className="text-xs">{labels[activeHarness]}{sharedFolders ? "" : " only"}</span> : null}
        <Button
          type="button"
          variant="outline"
          size="xs"
          disabled={busy || (installedTargets.length === 0 && restoreTargets.length === 0 && activeLibraryTargets.length === 0)}
          onClick={() => actions.toggleSkillsBatch([...installedTargets, ...restoreTargets], activeLibraryTargets, true)}
        >
          Enable
        </Button>
        <Button
          type="button"
          variant="outline"
          size="xs"
          disabled={busy || (installedTargets.length === 0 && activeLibraryTargets.length === 0)}
          onClick={() => actions.toggleSkillsBatch(installedTargets, activeLibraryTargets, false)}
        >
          Disable
        </Button>
      </div>
      {sharedFolders ? (
        <span className="flex items-center gap-1 text-[11px] text-warning-foreground">
          <TriangleAlertIcon className="size-3 shrink-0" />
          {`${count(sharedFolders, "selected skill")} ${sharedFolders === 1 ? "is" : "are"} in a shared folder: switching moves the folder for every agent that reads it.`}
        </span>
      ) : null}
      {otherCopies ? (
        <span className="flex items-center gap-1 text-[11px] text-warning-foreground">
          <TriangleAlertIcon className="size-3 shrink-0" />
          {`Also switches ${otherCopies === 1 ? "1 copy" : `${otherCopies} copies`} not selected: library skills switch every copy with their name in their pack.`}
        </span>
      ) : null}
      {reached.size ? (
        <span className="flex items-center gap-1 text-[11px] text-warning-foreground">
          <TriangleAlertIcon className="size-3 shrink-0" />
          {`Also switches ${count(reached.size, "other skill")} for ${agentList(enabled.agents.filter((agent) => reachedAgents.has(agent)))}, which switch by skill name or folder.`}
        </span>
      ) : null}
      {heldOff ? (
        <span className="flex items-center gap-1 text-[11px] text-warning-foreground">
          <TriangleAlertIcon className="size-3 shrink-0" />
          {`${count(heldOff, "selected skill")} ${heldOff === 1 ? "stays" : "stay"} off for ${agentList(enabled.agents.filter((agent) => heldAgents.has(agent)))} after Enable: ${heldReason} ${heldOff === 1 ? "it" : "them"} off.`}
        </span>
      ) : null}
      {skippedLibraryCount > 0 ? (
        <span className="text-[11px] text-muted-foreground">
          {`${skippedLibraryCount} library ${skippedLibraryCount === 1 ? "skill" : "skills"} skipped (enable in Settings)`}
        </span>
      ) : null}
      <form
        className="flex items-center gap-1"
        onSubmit={(e) => {
          e.preventDefault()
          if (busy) return
          const tags = batchTag.split(",").map((t) => t.trim()).filter(Boolean)
          if (!tags.length) return
          const keys = selectedItems.map((item) => item.key)
          if (!keys.length) return
          actions.batchTags(keys, { add: tags })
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

type SkillProps = Pick<Panel, "set" | "latestActions" | "labels"> & {
  item: CatalogSkill
  duplicate?: DuplicateStatus
  selected: boolean
  rowIndex?: number
}

const SkillRow = React.memo(function SkillRow(props: SkillProps) {
  return props.rowIndex === undefined
    ? <div role="cell" className="min-h-0 min-w-0"><SkillCard {...props} /></div>
    : <SkillCompactRow {...props} />
}, (a, b) => a.item.signature === b.item.signature && a.duplicate?.status === b.duplicate?.status && a.duplicate?.detail === b.duplicate?.detail && a.rowIndex === b.rowIndex && a.selected === b.selected &&
  a.latestActions === b.latestActions && a.set === b.set && a.labels === b.labels)

function SkillSelection({ item, selected, set }: SkillProps) {
  return (
    <Checkbox
      checked={selected}
      aria-label={`Select ${item.name}`}
      title="Select for batch actions"
      data-focus-key={`skill-select:${item.key}`}
      onCheckedChange={() => set((s) => ({
        selectedKeys: s.selectedKeys.includes(item.key)
          ? s.selectedKeys.filter((k) => k !== item.key)
          : [...s.selectedKeys, item.key],
      }))}
      className="data-checked:border-brand data-checked:bg-brand data-checked:text-background dark:data-checked:bg-brand"
    />
  )
}

function SkillTitle({ item, latestActions }: SkillProps) {
  return (
    <button
      type="button"
      data-focus-key={`skill-inspect:${item.key}`}
      title={item.name}
      onClick={() => latestActions.current.openReader(item.packId, item.name, item.relativePath, "rendered", item.key, item.skill.studioKey)}
      className="line-clamp-2 min-w-0 rounded-sm text-left text-sm font-semibold text-foreground hover:text-brand-foreground hover:underline focus-visible:outline-brand [overflow-wrap:anywhere]"
    >
      {item.name}
    </button>
  )
}

function SkillSwitch({ item, latestActions }: SkillProps) {
  const busy = React.useContext(SkillBusy)
  return (
    <div className="ml-auto flex shrink-0 items-center gap-1.5">
      <span className={`text-xs font-medium ${item.isOn ? "text-success-foreground" : "text-muted-foreground"}`}>
        {skillSwitchText(item)}
      </span>
      <PanelSwitch
        checked={item.isOn}
        focusKey={`skill-switch:${item.key}`}
        label={item.canToggle ? switchLabel(`Toggle ${item.name}`, item.copies, item.packId, item.reach) : `Toggle ${item.name}`}
        disabled={busy || !item.canToggle}
        onChange={() => {
          if (item.installed) latestActions.current.toggleInstalled(item.packId, item.installed.relativePath, !item.isOn)
          else latestActions.current.toggleSkill(item.packId, item.name, item.relativePath)
        }}
      />
    </div>
  )
}

function SkillSource({ item, duplicate }: { item: CatalogSkill; duplicate?: DuplicateStatus }) {
  return (
    <>
      <span title={item.packTitle} className="inline-flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
        {item.sourceHarness ? <HarnessIcon harness={item.sourceHarness} className="size-3.5 shrink-0" /> : <LibraryIcon className="size-3.5 shrink-0" />}
        <span className="truncate">{item.sourceLabel}</span>
      </span>
      {item.system ? <Badge variant="secondary">System</Badge> : null}
      {item.canToggle ? <SharedSwitchBadge pack={item.packId} name={item.name} copies={item.copies} reach={item.reach} /> : null}
      {item.quarantined ? <Badge variant="warning">Quarantined</Badge> : null}
      {item.isSymlink ? <Badge variant="secondary">Linked</Badge> : null}
      {duplicate && duplicate.status === "active-duplicate" ? <Badge variant="destructive" title={duplicate.detail}>Duplicate load</Badge> : null}
      {duplicate && duplicate.status === "shadowed" ? <Badge variant="warning" title={duplicate.detail}>Shadowed</Badge> : null}
      {duplicate && duplicate.status === "symlink-alias" ? <Badge variant="secondary" title={duplicate.detail}>Symlink alias</Badge> : null}
      {item.pack.builtWithAi ? <Badge variant="brand" title={builtTitle(item.pack.builtWithAi)}>{builtLabel(item.pack.builtWithAi)}</Badge> : null}
    </>
  )
}

function SkillTags({ item }: { item: CatalogSkill }) {
  if (!item.tags.length) return null
  return (
    <div className="flex max-w-full flex-wrap gap-1">
      {item.tags.map((tag) => (
        <Badge key={tag} variant="outline" className={`px-1.5 text-[11px] ${tagBadgeClass(tag)}`}>
          {tag}
        </Badge>
      ))}
    </div>
  )
}

function SkillDescription({ item, compact }: { item: CatalogSkill; compact?: boolean }) {
  const description = useDescription(item.packId, item.name, item.relativePath, item.skill.studioKey)
  if (compact) return description ? <div title={description} className="mt-0.5 line-clamp-1 text-xs text-muted-foreground [overflow-wrap:anywhere]">{description}</div> : null
  return (
    <p title={description || item.compactPath} className="line-clamp-2 min-h-9 text-[13px] leading-[18px] text-sidebar-foreground [overflow-wrap:anywhere]">
      {description || item.compactPath}
    </p>
  )
}

function SkillTerminalButton({ item, latestActions, compact }: SkillProps & { compact?: boolean }) {
  return (
    <Button
      type="button"
      variant="ghost"
      size="xs"
      aria-label={`Test ${item.name} in terminal`}
      title={`Test ${item.name} in terminal`}
      data-focus-key={`skill-terminal:${item.key}`}
      data-testid={`skill-terminal:${item.key}`}
      onClick={() => latestActions.current.openTerminalTest({
        kind: "skill",
        packId: item.packId,
        name: item.name,
        ...(item.installed?.relativePath ?? item.relativePath ? { relativePath: item.installed?.relativePath ?? item.relativePath } : {}),
        ...(item.skill.studioKey ? { studioKey: item.skill.studioKey } : {}),
      })}
      className={compact ? "px-1.5 text-muted-foreground hover:text-foreground" : "ml-auto h-6 px-1.5 text-[11px] text-muted-foreground hover:text-foreground"}
    >
      <TerminalIcon />{compact ? "Test" : "Test in terminal"}
    </Button>
  )
}

function SkillTagButton({ item, latestActions }: SkillProps) {
  return (
    <Button
      type="button"
      variant="ghost"
      size="xs"
      aria-label={`Tag ${item.name}`}
      data-focus-key={`skill-tags:${item.key}`}
      onClick={() => latestActions.current.openReader(item.packId, item.name, item.relativePath, "tags", item.key, item.skill.studioKey)}
      className="ml-auto px-1 text-muted-foreground"
    >
      <TagIcon />{item.tags.length ? "Edit tags" : "Tag"}
    </Button>
  )
}

function SkillCard(props: SkillProps) {
  const { item, selected } = props
  return (
    <Card
      size="sm"
      data-skill-key={item.key}
      className={`skill-card h-full gap-1.5 overflow-auto p-3.5 *:shrink-0 ${selected ? "bg-brand-soft ring-2 ring-brand-border" : ""}`}
    >
      <div className="flex items-center gap-2">
        <SkillSelection {...props} />
        <SkillTitle {...props} />
        <SkillSwitch {...props} />
      </div>
      <div className="flex flex-wrap items-center gap-1.5">
        <SkillSource item={item} duplicate={props.duplicate} />
        <SkillTagButton {...props} />
      </div>
      <SkillDescription item={item} />
      <SkillTags item={item} />
      <div className="mt-auto border-t pt-2">
        <AgentBadges {...props} footerAction={<SkillTerminalButton {...props} />} />
      </div>
    </Card>
  )
}

function SkillCompactRow(props: SkillProps) {
  const { item, selected, rowIndex } = props
  return (
    <TableRow data-skill-key={item.key} aria-rowindex={rowIndex} style={{ height: "var(--skill-height)" }} className={selected ? "bg-brand-soft hover:bg-brand-soft" : ""}>
      <TableCell className="px-3"><SkillSelection {...props} /></TableCell>
      <TableCell className="whitespace-normal">
        <div className="max-h-[calc(var(--skill-height)-18px)] overflow-auto">
          <div className="flex flex-wrap items-center gap-1.5">
            <SkillTitle {...props} />
            <SkillSource item={item} duplicate={props.duplicate} />
            <SkillTags item={item} />
          </div>
          <SkillDescription item={item} compact />
        </div>
      </TableCell>
      <TableCell className="whitespace-normal">
        <div className="max-h-[calc(var(--skill-height)-18px)] overflow-auto"><AgentBadges {...props} /></div>
      </TableCell>
      <TableCell className="px-3">
        <div className="flex items-center justify-end gap-1.5">
          <SkillTerminalButton {...props} compact />
          <SkillSwitch {...props} />
        </div>
      </TableCell>
    </TableRow>
  )
}

// Disabling moves a shared folder away and enabling moves a quarantined one back, for every agent that reads it.
function switchesSharedFolder(state: HarnessSkillState) {
  return movesSharedFolder(state) || (state.status === "quarantined" && Boolean(state.detail?.endsWith("(shared folder)")))
}

function AgentBadges({ item, latestActions, labels, footerAction }: SkillProps & { footerAction?: React.ReactNode }) {
  const busy = React.useContext(SkillBusy)
  return (
    <div className="flex flex-wrap items-center gap-1">
      {item.states.map((state) => {
        const name = labels[state.harness] ?? state.harness
        const shared = movesSharedFolder(state)
        const on = state.status === "on" || state.status === "custom-external"
        const status = agentStatusText(state.status)
        const text = `${name} ${status}`
        if (!item.installed || !state.canToggle) {
          const kept = item.kept.includes(state.harness)
          return (
            <Badge key={state.harness} variant="secondary" title={state.detail ?? text} className="max-w-full gap-1 px-1 text-[11px] font-normal text-muted-foreground">
              <HarnessIcon harness={state.harness} className="size-3" />
              {!state.canToggle ? <LockIcon className="size-3" /> : null}
              <span className="truncate">{name}</span><span className={state.status === "on" && !kept ? "sr-only" : ""}> {kept ? "kept on" : status}</span>
            </Badge>
          )
        }
        const style = shared || state.status === "off-external" || state.status === "custom-external" || state.status === "quarantined"
          ? "border-warning-border bg-warning-soft text-warning-foreground hover:bg-warning-soft/80"
          : on ? "border-success-border bg-success-soft text-success-foreground hover:bg-success-soft/80"
          : "border-border text-muted-foreground"
        return (
          <Button
            key={state.harness}
            type="button"
            variant="outline"
            size="xs"
            title={state.detail ?? `Toggle ${item.name} for ${name}`}
            aria-label={`Toggle ${item.name} for ${name}: currently ${text}${shared ? `. ${state.detail}` : ""}`}
            aria-pressed={on}
            disabled={busy}
            data-focus-key={`skill-agent:${state.harness}:${item.key}`}
            onClick={() => {
              if (item.installed) latestActions.current.toggleInstalled(item.packId, item.installed.relativePath, !on, state.harness)
            }}
            className={`max-w-full gap-1 rounded-md px-1.5 text-[11px] ${style}`}
          >
            {shared ? <TriangleAlertIcon /> : null}<HarnessIcon harness={state.harness} className="size-3" />
            <span className="truncate">{state.status === "on" ? name : text}</span>
          </Button>
        )
      })}
      {item.crew ? (
        <Badge variant="secondary" data-testid="crew-badge" title={item.crew.detail} className="max-w-full gap-1 whitespace-normal px-1 text-[11px] font-normal text-muted-foreground">
          <LockIcon className="size-3 shrink-0" />
          <span className="[overflow-wrap:anywhere]">{item.crew.text}</span>
        </Badge>
      ) : null}
      {footerAction}
      {item.installed && readerless(item) ? (
        <span className="flex w-full items-center gap-1 text-[11px] leading-4 text-muted-foreground">
          <InfoIcon className="size-3 shrink-0" />{NO_READER_NOTE}
        </span>
      ) : null}
      {item.states.some(movesSharedFolder) ? (
        <span className="flex w-full items-center gap-1 text-[11px] leading-4 text-warning-foreground">
          <TriangleAlertIcon className="size-3 shrink-0" />{SHARED_FOLDER_WARNING}
        </span>
      ) : null}
      {item.crew?.warning ? (
        <span className="flex w-full items-start gap-1 text-[11px] leading-4 text-warning-foreground">
          <TriangleAlertIcon className="mt-0.5 size-3 shrink-0" /><span className="[overflow-wrap:anywhere]">{item.crew.warning}</span>
        </span>
      ) : null}
    </div>
  )
}
