// Library: one search box, one View button and one button for each type the person has, above the rows.
import * as React from "react"

import { HarnessIcon } from "@/components/harness-icons"
import { LayoutGridIcon, LibraryIcon, ListIcon, PlusIcon, RefreshCwIcon, SearchIcon, SlidersHorizontalIcon, Table2Icon, TagIcon, XIcon } from "@/components/icons"
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
import { Button } from "@/components/ui/button"
import {
  DropdownMenu, DropdownMenuCheckboxItem, DropdownMenuContent, DropdownMenuGroup, DropdownMenuItem, DropdownMenuLabel, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuSeparator, DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { InputGroup, InputGroupAddon, InputGroupInput } from "@/components/ui/input-group"

import { CoverageMatrixView } from "./coverage-matrix-view"
import { Unread } from "./first-run"
import { contentsOf } from "./home-model"
import { COLUMN, MEDIUM, MENU, MENU_ITEM, ScreenHeading, useMenuFocus } from "./home-parts"
import { agentTagKey, commandTagKey, hookTagKey, mcpForAgent, mcpTagKey, unreadPackFilesForTab, unreadPackTitle } from "./hub-shared"
import { InstructionsView } from "./instructions-view"
import { SelectionBar } from "./library-batch"
import {
  agentEntry, anyFilter, canPick, commandEntry, filterOptions, hookEntry, isLibraryKind, modEntry, NO_FILTERS, serverEntry, shownEntries, skillEntry, typeButtons, typeLabel, waitsForYes,
  type LibraryEntry, type LibraryFilters, type LibraryKind,
} from "./library-model"
import { LibraryList } from "./library-rows"
import { packSearchHaystack, packSwitchState, request } from "./model"
import { ModsUnread } from "./mod-inspector"
import { modCounts, type ModRecord } from "./mods-model"
import { PackHeading } from "./pack-care"
import { NOT_PICKING, useMods, usePanel, type HubTab, type SkillsLayout, type State } from "./panel-state"
import { ClearFilters, FilterSelect } from "./skill-filters"
import { UpdateCheckButton } from "./update-check-button"
import { ThirdPartyPluginsView } from "./third-party-plugins-view"
import { DesktopNotice } from "./desktop-notice"
import { ClosedAgentFolders, UnreadNotices, UnreadPackNotices } from "./unread-notices"

const focusSoon = (selector: string) => setTimeout(() => document.querySelector<HTMLElement>(selector)?.focus())

const NO_MODS: ModRecord[] = []

export function useLibraryEntries(kind: LibraryKind): LibraryEntry[] {
  const { state, getCatalog, getSkillDuplicates, hooks, subagents, mcpServers, commands, tags, labels, profiles, profilesError } = usePanel()
  const catalog = getCatalog(), duplicates = getSkillDuplicates(), mods = state.mods?.list ?? NO_MODS
  const unwritable = Boolean(state.data?.mcpStashError)
  // One agent can still load an old copy of a tool server, so a picked agent answers for itself.
  const serverAgent = kind === "mcp" ? state.filters.agent : "all"
  // A subagent from a pack has no state of its own: a profile that is on is what brings it to the agents.
  const inUse = React.useMemo(() => kind !== "agents" ? null : new Set(profiles.filter((profile) => profile.on)
    .flatMap((profile) => contentsOf(profile, { memberSkills: () => [], hooks: [], subagents, mcpServers: [], commands: [], parts: [] }).subagents.map((agent) => agent.id))),
  [kind, profiles, subagents])
  return React.useMemo(() => {
    const entries = kind === "skills" ? catalog.map((item) => skillEntry(item, duplicates.get(item.key)))
      : kind === "hooks" ? [...hooks.map((hook) => hookEntry(hook, tags[hookTagKey(hook)] ?? [], labels)), ...mods.map((mod) => modEntry(mod, labels))]
      : kind === "agents" ? subagents.map((agent) => agentEntry(agent, tags[agentTagKey(agent.id)] ?? [], labels, profilesError ? undefined : inUse!.has(agent.id)))
      : kind === "mcp" ? mcpServers.map((server) => serverEntry(mcpForAgent(server, serverAgent), tags[mcpTagKey(server.id)] ?? [], labels, unwritable))
      : commands.map((command) => commandEntry(command, tags[commandTagKey(command.id)] ?? [], labels, Boolean(profilesError)))
    // What waits for a yes comes first, so the mark on its type leads straight to it.
    return entries.some((entry) => entry.waits) ? [...entries.filter((entry) => entry.waits), ...entries.filter((entry) => !entry.waits)] : entries
  }, [kind, catalog, duplicates, hooks, mods, subagents, mcpServers, commands, tags, labels, inUse, unwritable, serverAgent, profilesError])
}

// How many plugins and instruction files there are is read from the disk, so it is asked only once the Library is open,
// and again when a refresh has read everything else anew.
function useTypeCounts() {
  const { state: { typeCounts }, set, generation } = usePanel()
  const known = typeCounts?.generation === generation
  React.useEffect(() => {
    if (known) return
    let live = true
    // With none found and something it could not read, how many there are is not known. Only the type's own screen says
    // what that was, so its button stays.
    const tally = (method: string, of: (value: any) => number, warned: (value: any) => boolean) =>
      request(method).then((value) => of(value) || (warned(value) ? null : 0), () => null)
    void Promise.all([
      tally(
        "packdeck.nativePlugins.list",
        (value) => value.summary.thirdParty + (value.summary.unknownOrigin ?? 0),
        (value) => value.warnings.length > 0 || value.plugins.some((plugin: { warnings?: unknown[] }) => (plugin.warnings?.length ?? 0) > 0),
      ),
      tally(
        "packdeck.instructions.list",
        (value) => value.files.filter((file: { exists: boolean }) => file.exists).length,
        (value) => value.warnings.length > 0 || value.files.some((file: { warnings?: unknown[] }) => (file.warnings?.length ?? 0) > 0),
      ),
    ]).then(([plugins, instructions]) => { if (live) set({ typeCounts: { generation, plugins, instructions } }) })
    return () => { live = false }
  }, [known, generation, set])
  return typeCounts
}

export function Library() {
  const { state, set, packs, installed, hooks, subagents, mcpServers, commands, enabled, librarySearch, getCatalog, actions } = usePanel()
  const { hubTab, filters, onlyOn, skillsLayout: layout } = state
  const query = React.useSyncExternalStore(librarySearch.subscribe, librarySearch.get)
  const deferred = React.useDeferredValue(query)
  const typeCounts = useTypeCounts()
  const ready = Boolean(state.data)
  const kind = isLibraryKind(hubTab) ? hubTab : null
  const rejection = kind === "hooks" ? state.data?.rejectedAntigravityHookFile : undefined
  const unreadLibrary = !ready && kind !== null
  const matrix = ready && kind !== null && layout === "matrix"
  const mods = useMods(kind === "hooks" || state.showDetails)
  const entries = useLibraryEntries(kind ?? "skills")
  const pickable = React.useMemo(() => entries.filter(canPick), [entries])
  const listed = React.useMemo(() => modCounts(entries.flatMap((entry) => entry.kind === "mods" ? [entry.record.mod] : [])), [entries])
  const shown = React.useMemo(() => shownEntries(entries, { query: deferred, filters, onlyOn }), [entries, deferred, filters, onlyOn])
  const narrowed = Boolean(query.trim() || onlyOn || anyFilter(filters))
  const clear = () => {
    librarySearch.set("")
    set({ filters: NO_FILTERS, onlyOn: false, filtersOpen: false })
  }

  const unreadPackFiles = state.data?.unreadPackFiles
  const unreadIn = (tab: HubTab) => {
    const files = unreadPackFilesForTab(unreadPackFiles, tab)
    return files.length ? unreadPackTitle(files) : ""
  }
  const snapCount = (id: LibraryKind, n: number) => ready ? n : id === hubTab || id === "skills" || id === "hooks" ? null : 0
  const savedOnlyCount = getCatalog().filter((item) => item.savedOnly).length
  const types = typeButtons({
    counts: {
      // Without a snapshot, only Skills, Hooks and the open type stay (with unknown counts); Plugins and Instructions still read their own files.
      skills: snapCount("skills", packs.reduce((n, pack) => n + pack.skills.length, 0) + savedOnlyCount),
      hooks: snapCount("hooks", hooks.length),
      agents: snapCount("agents", subagents.length),
      mcp: snapCount("mcp", mcpServers.length),
      commands: snapCount("commands", commands.length),
      // Until they are read these two take no button, so none comes and goes.
      "native-plugins": typeCounts ? typeCounts.plugins : 0, instructions: typeCounts ? typeCounts.instructions : 0,
    },
    waits: ready ? { hooks: hooks.filter(waitsForYes).length, mcp: mcpServers.filter(waitsForYes).length } : {},
    failed: { mcp: Boolean(state.data?.mcpStashError) },
    unread: ready ? { hooks: unreadIn("hooks"), agents: unreadIn("agents"), mcp: unreadIn("mcp"), commands: unreadIn("commands") } : {},
    mods: ready && mods ? modCounts(mods.list.map(({ mod }) => mod)) : [],
    open: hubTab,
  })

  const grouped = state.skillsMode === "packs"
  const groups = React.useMemo(() => {
    if (!grouped) return null
    if (kind !== "skills") return []
    // Every pack has its heading, with skills or without, so its update and Remove can always be reached.
    const words = deferred.trim().toLowerCase()
    return packs.filter((pack) => words ? packSearchHaystack(pack).includes(words) : !onlyOn && !anyFilter(filters)).map((pack) => pack.id)
  }, [grouped, kind, packs, deferred, onlyOn, filters])
  const open = state.reader
  const openKey = !open ? undefined
    : open.kind === "hook" ? open.hookId : open.kind === "agent" ? open.agentId : open.kind === "mcp" ? open.mcpId : open.kind === "command" ? open.commandId : open.kind === "mod" ? open.modId : open.key
  const onAimed = React.useCallback(() => set({ packAim: "" }), [set])
  const heading = React.useCallback((packId: string, size: number, mods: ModRecord["mod"][]) => <PackHeading packId={packId} size={size} mods={mods} kind={kind ?? "skills"} />, [kind])
  const picking = ready && kind !== null && !matrix && (state.picking || state.selectedKeys.length > 0)

  return (
    <div className="skills-hub flex min-h-0 min-w-0 flex-1 flex-col">
      {/* The filters and unread notices can fill a short window. Keep room for the results or their Refresh action. */}
      <div className="max-h-[calc(100%-var(--bottom-bar,0px)-10rem)] shrink-0 overflow-y-auto [scrollbar-gutter:stable]">
        <div className={`${COLUMN} pt-[26px] pb-2.5 max-[900px]:pt-5`}>
          <div className="flex min-h-9 items-start gap-2">
            <ScreenHeading className="mr-auto text-2xl">Library</ScreenHeading>
            {ready && packs.some((pack) => pack.origin !== "installed") ? <UpdateCheckButton /> : null}
            <Button id="open-add" variant={unreadLibrary ? "outline" : "brand"} className={MEDIUM} aria-label="Add link or folder" title="Review a link or local folder" onClick={actions.startAdd}><PlusIcon data-icon="inline-start" />Add</Button>
          </div>
          <div className="mt-4 flex gap-2">
            {unreadLibrary ? null : <SearchBox kind={hubTab} pending={query !== deferred} />}
            <ViewMenu kind={kind} ready={ready} anyPackOn={() => packs.some((pack) => packSwitchState(pack, installed, enabled).onCount > 0)} />
          </div>
          <div className="mt-3 flex min-h-7 flex-wrap items-center gap-x-3 gap-y-1.5">
            <div role="group" aria-label="Types" className="-ml-0.5 flex flex-wrap gap-1">
              {types.map(({ id, label, count, mods, waits, unread }) => {
                const dot = waits ? `${waits} ${waits === 1 ? "needs" : "need"} your yes` : unread
                return (
                  <button key={id} type="button" aria-pressed={id === hubTab} data-focus-key={`hub-tab:${id}`} onClick={() => actions.setHubTab(id)}
                    className="flex h-7 cursor-pointer items-center gap-[7px] rounded-lg px-[11px] text-[13px] text-muted-foreground transition-colors duration-120 hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring aria-pressed:bg-accent aria-pressed:font-semibold aria-pressed:text-foreground">
                    {label}
                    {count !== null && (id === hubTab || state.showDetails) ? <span className="font-normal text-muted-foreground tabular-nums">{[...(count || !mods ? [count] : []), ...(mods ?? [])].join(" · ")}</span> : null}
                    {dot ? <span role="img" aria-label={dot} title={dot} className="size-[7px] rounded-full bg-warning" /> : null}
                  </button>
                )
              })}
            </div>
            {kind && ready && !matrix ? (
              <div className="ml-auto flex items-center gap-1.5 text-[13px] text-muted-foreground">
                <span role="status" className={narrowed ? "tabular-nums" : "sr-only"}>{narrowed ? `${shown.length} of ${entries.length}` : [`${entries.filter((entry) => entry.kind !== "mods").length} ${typeLabel(kind).toLowerCase()}`, ...listed].join(", ")}</span>
                {narrowed && shown.length ? <ClearFilters onClear={clear} /> : null}
              </div>
            ) : null}
          </div>
          {kind && ready && !matrix && (state.filtersOpen || anyFilter(filters)) ? <FilterStrip kind={kind} entries={entries} /> : null}
        </div>
        <ClosedAgentFolders />
        {kind === "skills" ? <UnreadNotices /> : null}
        {kind === "skills" ? <DesktopNotice /> : null}
        <UnreadPackNotices tab={hubTab} />
        {rejection ? (
          <div className={`${COLUMN} pb-3`}>
            <Alert variant="warning">
              <HarnessIcon harness="antigravity" className="size-4" />
              <AlertTitle>Antigravity did not load any hooks from this file</AlertTitle>
              <AlertDescription className="text-xs [overflow-wrap:anywhere]">
                <code>{rejection.file}</code>
                <div>{rejection.reason}. Fix the file, then choose Refresh under View.</div>
              </AlertDescription>
            </Alert>
          </div>
        ) : null}
        {kind === "hooks" && ready ? <ModsUnread mods={mods} className={`${COLUMN} pb-3`} /> : null}
        {kind === "mcp" && state.data?.mcpStashError ? (
          <div className={`${COLUMN} pb-3`}>
            <Alert variant="destructive"><AlertDescription className="[overflow-wrap:anywhere]">{`Packdeck cannot read its record of the tool servers it switched off: ${state.data.mcpStashError}. Switches for installed tool servers stay locked until this is repaired.`}</AlertDescription></Alert>
          </div>
        ) : null}
      </div>
      {!kind ? (hubTab === "native-plugins" ? <ThirdPartyPluginsView search={deferred} setSearch={librarySearch.set} /> : <InstructionsView search={deferred} setSearch={librarySearch.set} />)
        : !ready ? <Unread embedded what="skills, hooks and tool servers" />
        : matrix ? <CoverageMatrixView kind={kind} search={deferred} setSearch={librarySearch.set} />
        : !shown.length && !groups?.length ? <Nothing kind={kind} query={query} narrowed={narrowed} rejection={Boolean(rejection)} onClear={clear} />
        : (
          <LibraryList kind={kind} entries={shown} groups={groups} heading={heading} tiles={layout === "grid"}
            resetKey={JSON.stringify([kind, deferred.trim().toLowerCase(), filters, onlyOn, grouped, layout])} openKey={openKey} aim={state.packAim} onAimed={onAimed} />
        )}
      {picking ? <SelectionBar kind={kind} entries={pickable} shown={shown.filter(canPick)} /> : null}
    </div>
  )
}

function SearchBox({ kind, pending }: { kind: HubTab; pending: boolean }) {
  const { librarySearch } = usePanel()
  const query = React.useSyncExternalStore(librarySearch.subscribe, librarySearch.get)
  const label = `Search ${typeLabel(kind).toLowerCase()}`
  return (
    <InputGroup className="h-9 min-w-0 flex-1">
      <InputGroupAddon><SearchIcon /></InputGroupAddon>
      <InputGroupInput id="skills-search" type="search" className="text-sm" placeholder={label} aria-label={label} value={query} aria-busy={pending} onChange={(event) => librarySearch.set(event.target.value)} />
    </InputGroup>
  )
}

const LAYOUTS: Array<[SkillsLayout, string, React.ComponentType]> = [["list", "List", ListIcon], ["grid", "Tiles", LayoutGridIcon], ["matrix", "Who has what", Table2Icon]]

function ViewMenu({ kind, ready, anyPackOn }: { kind: LibraryKind | null; ready: boolean; anyPackOn: () => boolean }) {
  const { state, set, actions } = usePanel()
  const menu = useMenuFocus()
  const toFilters = React.useRef(false)
  const rows = ready && kind !== null && state.skillsLayout !== "matrix"
  const check = (label: string, checked: boolean, patch: Partial<State>, disabled = !rows) => (
    <DropdownMenuCheckboxItem className={MENU_ITEM} checked={checked} disabled={disabled} onCheckedChange={() => set(patch)}>{label}</DropdownMenuCheckboxItem>
  )
  return (
    <DropdownMenu onOpenChange={menu.onOpenChange}>
      <DropdownMenuTrigger ref={menu.trigger} render={<Button id="library-view" variant="ghost" className="h-9" data-focus-key="library-view" />}><SlidersHorizontalIcon data-icon="inline-start" />View</DropdownMenuTrigger>
      <DropdownMenuContent align="end" className={MENU} finalFocus={() => {
        if (!toFilters.current) return menu.finalFocus()
        toFilters.current = false
        return document.querySelector<HTMLElement>('[data-focus-key="library-filter:tag"]')
      }}>
        {kind && ready ? (
          <>
            <DropdownMenuRadioGroup aria-label="Layout" value={state.skillsLayout} onValueChange={(skillsLayout: SkillsLayout) => set({ skillsLayout, ...(skillsLayout === "matrix" ? NOT_PICKING : {}) })}>
              {LAYOUTS.map(([id, label, Icon]) => <DropdownMenuRadioItem key={id} value={id} closeOnClick className={MENU_ITEM}><Icon />{label}</DropdownMenuRadioItem>)}
            </DropdownMenuRadioGroup>
            <DropdownMenuSeparator />
            <DropdownMenuGroup>
              <DropdownMenuLabel className="px-2.5 text-xs">Show</DropdownMenuLabel>
              {check("Only what is on", state.onlyOn, { onlyOn: !state.onlyOn })}
              {check("Group by agent or pack", state.skillsMode === "packs", { skillsMode: state.skillsMode === "packs" ? "all" : "packs" })}
              <DropdownMenuItem className={MENU_ITEM} disabled={!rows} onClick={() => { toFilters.current = true; set({ filtersOpen: true }) }}><TagIcon />Filter by tag…</DropdownMenuItem>
            </DropdownMenuGroup>
            <DropdownMenuSeparator />
            {check("Select several", state.picking, state.picking ? NOT_PICKING : { picking: true })}
          </>
        ) : null}
        <DropdownMenuItem className={MENU_ITEM} disabled={state.busy} title="Read the agents' skill folders again" data-focus-key="refresh" onClick={actions.refresh}><RefreshCwIcon />Refresh</DropdownMenuItem>
        {kind === "skills" && ready ? <DropdownMenuItem className={MENU_ITEM} disabled={state.busy || !anyPackOn()} onClick={actions.allPacksOff}><XIcon />Turn off all skills</DropdownMenuItem> : null}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

const FILTERS: Array<[keyof LibraryFilters, string, LibraryKind?]> = [["tag", "Filter by tag"], ["agent", "Filter by agent"], ["source", "Filter by source"], ["status", "Filter by status"], ["event", "Filter by event", "hooks"], ["transport", "Filter by connection", "mcp"]]

function FilterStrip({ kind, entries }: { kind: LibraryKind; entries: LibraryEntry[] }) {
  const { state: { filters }, set, labels } = usePanel()
  const options = React.useMemo(() => filterOptions(kind, entries, filters, labels), [kind, entries, filters, labels])
  return (
    <div role="group" aria-label="Filters" className="mt-3 flex items-start gap-2">
      <div className="grid min-w-0 max-w-2xl flex-1 grid-cols-[repeat(auto-fit,minmax(7rem,1fr))] gap-2 [&>*]:w-full">
        {FILTERS.filter(([, , only]) => !only || only === kind).map(([id, label]) => (
          <FilterSelect key={id} label={label} focusKey={`library-filter:${id}`} value={filters[id]} options={options[id]} onChange={(value) => set({ filters: { ...filters, [id]: value } })} />
        ))}
      </div>
      <Button variant="ghost" size="icon" className="text-muted-foreground" aria-label="Close filters" title="Close filters" onClick={() => { set({ filters: NO_FILTERS, filtersOpen: false }); focusSoon("#library-view") }}><XIcon /></Button>
    </div>
  )
}

const NONE: Record<LibraryKind, string> = {
  skills: "No skills yet. Look for the ones your agents have, or add a pack.",
  hooks: "No hooks yet. A hook is code that runs by itself. Each one stays off until you say yes.",
  agents: "No subagents here yet. Add a pack to bring some in.",
  mcp: "No tool servers here yet. Add a pack to bring some in.",
  commands: "No commands here yet. Add a pack to bring some in.",
}

const UNREAD_EMPTY: Partial<Record<LibraryKind, string>> = {
  hooks: "Pack hook files could not be read",
  agents: "Pack subagent files could not be read",
  mcp: "Pack tool server files could not be read",
  commands: "Pack command files could not be read",
}

function Nothing({ kind, query, narrowed, rejection, onClear }: { kind: LibraryKind; query: string; narrowed: boolean; rejection?: boolean; onClear: () => void }) {
  const { state, actions } = usePanel()
  const words = query.trim()
  const unreadPack = !narrowed && unreadPackFilesForTab(state.data?.unreadPackFiles, kind).length > 0 ? UNREAD_EMPTY[kind] : undefined
  if (kind === "hooks" && !narrowed && !unreadPack && rejection) {
    return (
      <div className="flex min-h-0 flex-1 flex-col items-center justify-center overflow-auto px-8 py-14">
        <Button variant="brand" disabled={state.busy} onClick={actions.refresh}>Re-scan</Button>
      </div>
    )
  }
  return (
    <div className="flex min-h-0 flex-1 flex-col items-center gap-3 overflow-auto px-8 py-14 text-center text-sm text-muted-foreground">
      <LibraryIcon aria-hidden="true" className="size-6" />
      {unreadPack ? (
        <>
          <p className="max-w-[46ch] font-semibold text-foreground [overflow-wrap:anywhere]">{unreadPack}</p>
          <p className="max-w-[46ch] [overflow-wrap:anywhere]">Restore access or fix those files, then press Refresh.</p>
          <Button variant="outline" className={MEDIUM} disabled={state.busy} onClick={actions.refresh}><RefreshCwIcon data-icon="inline-start" />Refresh</Button>
        </>
      ) : (
        <>
          <p className="max-w-[46ch] [overflow-wrap:anywhere]">{!narrowed ? NONE[kind] : words && !state.onlyOn && !anyFilter(state.filters) ? `Nothing matches “${words}”.` : `Nothing here matches what you chose to see${words ? ` and “${words}”` : ""}.`}</p>
          {narrowed ? <ClearFilters onClear={onClear} /> : kind === "skills" ? (
            <div className="flex flex-wrap justify-center gap-2">
              <Button variant="outline" className={MEDIUM} disabled={state.busy} onClick={actions.scan}><RefreshCwIcon data-icon="inline-start" />Look for skills</Button>
              <Button variant="outline" className={MEDIUM} onClick={actions.startAdd}><PlusIcon data-icon="inline-start" />Add pack</Button>
            </div>
          ) : null}
        </>
      )}
    </div>
  )
}
