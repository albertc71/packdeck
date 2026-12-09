// Unified Skills hub: Quick Profile Pills, By Harness/Pack & All Skills views, Card Grid & Compact List,
// colored tag filters, clickable per-agent SVG badges, and multi-select batch toolbar.
import * as React from "react"

import { HarnessIcon } from "@/components/harness-icons"
import {
  LayoutGridIcon,
  LibraryIcon,
  ListIcon,
  LockIcon,
  PlusIcon,
  SearchIcon,
  TagIcon,
  XIcon,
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

import { Library } from "./library"
import {
  buildCatalogSkills,
  count,
  HARNESS_LABELS,
  packSwitchState,
  tagBadgeClass,
  type CatalogSkill,
  type HarnessId,
  type HarnessSkillState,
} from "./model"
import {
  useDescription,
  usePanel,
  type InstalledStatusFilter,
  type SkillsLayout,
  type SkillsMode,
  type SkillsSourceFilter,
} from "./panel-state"
import { Note, PanelSwitch } from "./parts"

const HARNESS_FILTERS: Array<[string, string]> = [
  ["all", "All harnesses"],
  ["claude", "Claude"],
  ["codex", "Codex"],
  ["antigravity", "Antigravity"],
  ["grok", "Grok"],
  ["cursor", "Cursor"],
  ["pi", "Pi"],
  ["copilot", "Copilot CLI"],
  ["kimi", "Kimi Code"],
  ["opencode", "OpenCode"],
  ["custom", "Custom"],
]

const SOURCE_FILTERS: Array<[SkillsSourceFilter, string]> = [
  ["all", "All sources"],
  ["installed", "Installed"],
  ["github", "GitHub"],
  ["local", "Local"],
]

const STATUS_FILTERS: Array<[InstalledStatusFilter, string]> = [
  ["all", "All status"],
  ["on", "On"],
  ["off", "Off"],
  ["external-off", "External off"],
  ["quarantined", "Quarantined"],
]

function QuickProfileBar() {
  const { state, profiles, clashes, actions } = usePanel()
  const busy = state.busy
  const anyProfileOn = profiles.some((p) => p.on)
  return (
    <div aria-label="Quick profiles" className="quick-profiles flex flex-wrap items-center gap-1.5 border-b bg-surface px-[18px] py-2">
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
                className={`h-6 gap-1.5 rounded-full px-2.5 text-[11.5px] ${p.on ? "border-success-border bg-success-soft text-success-foreground hover:bg-success-soft/80" : ""}`}
              >
                <i className={`size-1.5 rounded-full ${p.on ? "bg-success" : "bg-muted-foreground/40"}`} />
                <span>{p.name}</span>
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
              All profiles off
            </Button>
          ) : null}
        </>
      ) : (
        <Button type="button" variant="outline" size="xs" disabled={busy} onClick={actions.startCreate} className="h-6 px-2 text-[11px]">
          <PlusIcon data-icon="inline-start" />New profile
        </Button>
      )}
    </div>
  )
}

export function Skills() {
  const { state, set, packs, installed, tags, enabled, wantMany, actions } = usePanel()
  const busy = state.busy
  const catalog = React.useMemo(
    () => buildCatalogSkills(packs, installed, enabled, tags),
    [packs, installed, enabled, tags],
  )
  const anyPackOn = packs.some((p) => packSwitchState(p, installed, enabled).onCount > 0)

  const allTags = React.useMemo(() => {
    const counts = new Map<string, number>()
    for (const item of catalog) {
      for (const t of item.tags) counts.set(t, (counts.get(t) ?? 0) + 1)
    }
    return [...counts.entries()].sort((a, b) => a[0].localeCompare(b[0]))
  }, [catalog])
  const untaggedCount = React.useMemo(() => catalog.filter((item) => item.tags.length === 0).length, [catalog])

  const query = state.installedSearch.toLowerCase().trim()
  const presentHarnesses = new Set(catalog.flatMap((item) => item.harnesses))
  const harnessPills = HARNESS_FILTERS.filter(
    ([id]) => id === "all" || id === "claude" || id === "codex" || id === "antigravity" || id === "grok" || presentHarnesses.has(id as HarnessId),
  )

  const filtered = catalog.filter((item) => {
    if (state.skillsSource !== "all" && item.sourceKind !== state.skillsSource) return false
    if (state.installedHarness !== "all" && !item.harnesses.includes(state.installedHarness as HarnessId)) return false
    if (state.installedStatus !== "all") {
      const relevant = state.installedHarness !== "all"
        ? item.states.filter((s) => s.harness === state.installedHarness)
        : item.states
      if (state.installedStatus === "on" && !relevant.some((s) => s.status === "on" || s.status === "custom-external")) return false
      if (state.installedStatus === "off" && !relevant.some((s) => s.status === "off-packdeck" || s.status === "off-external" || s.status === "quarantined")) return false
      if (state.installedStatus === "external-off" && !relevant.some((s) => s.status === "off-external")) return false
      if (state.installedStatus === "quarantined" && !item.quarantined && !relevant.some((s) => s.status === "quarantined")) return false
    }
    if (state.skillsTag === "__untagged__" && item.tags.length > 0) return false
    if (state.skillsTag !== "all" && state.skillsTag !== "__untagged__") {
      if (!item.tags.some((t) => t.toLowerCase() === state.skillsTag.toLowerCase())) return false
    }
    if (query) {
      const hay = `${item.name} ${item.folderName ?? ""} ${item.packId} ${item.packTitle} ${item.sourceLabel} ${item.compactPath} ${item.tags.join(" ")}`.toLowerCase()
      if (!hay.includes(query)) return false
    }
    return true
  })

  const visibleSignature = state.skillsMode === "all"
    ? filtered.map((item) => `${item.packId}\n${item.name}\n${item.relativePath ?? ""}`).join("\t")
    : ""
  React.useLayoutEffect(() => {
    if (state.skillsMode !== "all" || !visibleSignature) return
    wantMany(filtered.map((item) => ({ pack: item.packId, skill: item.name, relativePath: item.relativePath })))
    return () => wantMany([])
  }, [state.skillsMode, visibleSignature, wantMany])

  const selectedSet = new Set(state.selectedKeys)
  const toggleSelected = (key: string) => {
    set((s) => ({
      selectedKeys: s.selectedKeys.includes(key)
        ? s.selectedKeys.filter((k) => k !== key)
        : [...s.selectedKeys, key],
    }))
  }

  if (!packs.length && !installed.length) {
    return (
      <div className="flex min-h-0 flex-1 flex-col">
        <QuickProfileBar />
        <Empty className="m-auto max-w-[380px] flex-none">
          <EmptyHeader>
            <EmptyMedia variant="icon" className="size-11 rounded-xl bg-brand-soft text-brand-foreground">
              <LibraryIcon />
            </EmptyMedia>
            <EmptyTitle className="text-[15px] font-semibold">No skills found</EmptyTitle>
            <EmptyDescription>Scan your agent skill folders, add a custom folder in Settings, or add a pack from GitHub or a local folder.</EmptyDescription>
          </EmptyHeader>
          <EmptyContent className="flex-row flex-wrap justify-center">
            <Button variant="outline" disabled={busy} onClick={actions.scan}>Re-scan</Button>
            <Button variant="outline" disabled={busy} onClick={actions.startAdd}>Add pack</Button>
          </EmptyContent>
        </Empty>
      </div>
    )
  }

  return (
    <div key="skills" className="skills-hub flex min-h-0 flex-1 flex-col overflow-hidden">
      <QuickProfileBar />

      <div className="flex flex-wrap items-center gap-2 border-b bg-background px-[18px] py-2">
        <div role="group" aria-label="Skills view" className="flex">
          {([["all", "All Skills"], ["packs", "By Harness / Pack"]] as Array<[SkillsMode, string]>).map(([mode, label]) => (
            <Toggle
              key={mode}
              variant="outline"
              size="sm"
              pressed={state.skillsMode === mode}
              onPressedChange={(pressed) => { if (pressed) set({ skillsMode: mode }) }}
              data-focus-key={`skills-mode:${mode}`}
              disabled={busy}
              className="h-7 rounded-none px-2.5 text-xs not-first:border-l-0 first:rounded-l-lg last:rounded-r-lg aria-pressed:border-primary aria-pressed:bg-primary aria-pressed:text-primary-foreground"
            >
              {label}
            </Toggle>
          ))}
        </div>

        {state.skillsMode === "all" ? (
          <>
            <InputGroup className="h-7 min-w-[190px] flex-1">
              <InputGroupAddon><SearchIcon /></InputGroupAddon>
              <InputGroupInput
                id="skills-search"
                type="search"
                className="text-[12.5px]"
                placeholder="Search skills, harnesses, packs, or tags..."
                aria-label="Search skills"
                value={state.installedSearch}
                onChange={(e) => set({ installedSearch: e.target.value })}
              />
            </InputGroup>
            <div role="group" aria-label="Layout" className="flex shrink-0">
              {([["grid", "Card Grid", LayoutGridIcon], ["list", "Compact List", ListIcon]] as Array<[SkillsLayout, string, React.ComponentType]>).map(([layout, label, Icon]) => (
                <Toggle
                  key={layout}
                  variant="outline"
                  size="sm"
                  aria-label={label}
                  pressed={state.skillsLayout === layout}
                  onPressedChange={(pressed) => { if (pressed) set({ skillsLayout: layout }) }}
                  data-focus-key={`skills-layout:${layout}`}
                  disabled={busy}
                  className="h-7 rounded-none px-2 text-xs not-first:border-l-0 first:rounded-l-lg last:rounded-r-lg aria-pressed:border-primary aria-pressed:bg-primary aria-pressed:text-primary-foreground"
                >
                  <Icon />
                </Toggle>
              ))}
            </div>
            <Button
              variant="outline"
              size="sm"
              data-focus-key="skills-all-off"
              disabled={busy || !anyPackOn}
              onClick={actions.allPacksOff}
              className="h-7 px-2.5 text-xs"
            >
              All off
            </Button>
          </>
        ) : null}
      </div>

      {state.skillsMode === "packs" ? (
        <div className="flex min-h-0 flex-1 overflow-hidden">
          <Library />
        </div>
      ) : (
        <>
          <div className="flex flex-col gap-1.5 border-b bg-surface px-[18px] py-2">
            <div className="flex flex-wrap items-center gap-1.5">
              <div role="group" aria-label="Harness filter" className="flex flex-wrap items-center gap-1">
                {harnessPills.map(([id, label]) => (
                  <Toggle
                    key={id}
                    variant="outline"
                    size="sm"
                    pressed={state.installedHarness === id}
                    onPressedChange={(pressed) => { if (pressed) set({ installedHarness: id }) }}
                    data-focus-key={`skills-harness:${id}`}
                    disabled={busy}
                    className="h-6 rounded-full px-2.5 text-[11px] aria-pressed:border-primary aria-pressed:bg-primary aria-pressed:text-primary-foreground"
                  >
                    {label}
                  </Toggle>
                ))}
              </div>
              <span className="text-border">|</span>
              <div role="group" aria-label="Source filter" className="flex flex-wrap items-center gap-1">
                {SOURCE_FILTERS.map(([id, label]) => (
                  <Toggle
                    key={id}
                    variant="outline"
                    size="sm"
                    pressed={state.skillsSource === id}
                    onPressedChange={(pressed) => { if (pressed) set({ skillsSource: id }) }}
                    data-focus-key={`skills-source:${id}`}
                    disabled={busy}
                    className="h-6 rounded-full px-2.5 text-[11px] aria-pressed:border-primary aria-pressed:bg-primary aria-pressed:text-primary-foreground"
                  >
                    {label}
                  </Toggle>
                ))}
              </div>
              <span className="text-border">|</span>
              <div role="group" aria-label="Status filter" className="flex flex-wrap items-center gap-1">
                {STATUS_FILTERS.map(([id, label]) => (
                  <Toggle
                    key={id}
                    variant="outline"
                    size="sm"
                    pressed={state.installedStatus === id}
                    onPressedChange={(pressed) => { if (pressed) set({ installedStatus: id }) }}
                    data-focus-key={`skills-status:${id}`}
                    disabled={busy}
                    className="h-6 rounded-full px-2.5 text-[11px] aria-pressed:border-primary aria-pressed:bg-primary aria-pressed:text-primary-foreground"
                  >
                    {label}
                  </Toggle>
                ))}
              </div>
              <span className="ml-auto text-xs text-muted-foreground">{count(filtered.length, "skill")}</span>
            </div>

            <div role="group" aria-label="Tag filter" className="flex flex-wrap items-center gap-1">
              <Toggle
                variant="outline"
                size="sm"
                pressed={state.skillsTag === "all"}
                onPressedChange={(pressed) => { if (pressed) set({ skillsTag: "all" }) }}
                data-focus-key="skills-tag:all"
                disabled={busy}
                className="h-6 rounded-full px-2.5 text-[11px] aria-pressed:border-primary aria-pressed:bg-primary aria-pressed:text-primary-foreground"
              >
                All tags
              </Toggle>
              <Toggle
                variant="outline"
                size="sm"
                pressed={state.skillsTag === "__untagged__"}
                onPressedChange={(pressed) => { if (pressed) set({ skillsTag: "__untagged__" }) }}
                data-focus-key="skills-tag:untagged"
                disabled={busy}
                className="h-6 rounded-full px-2.5 text-[11px] aria-pressed:border-primary aria-pressed:bg-primary aria-pressed:text-primary-foreground"
              >
                {`Untagged (${untaggedCount})`}
              </Toggle>
              {allTags.map(([tag, n]) => (
                <Toggle
                  key={tag}
                  variant="outline"
                  size="sm"
                  pressed={state.skillsTag.toLowerCase() === tag.toLowerCase()}
                  onPressedChange={(pressed) => { if (pressed) set({ skillsTag: tag }) }}
                  data-focus-key={`skills-tag:${tag}`}
                  disabled={busy}
                  className={`h-6 gap-1 rounded-full px-2.5 text-[11px] ${state.skillsTag.toLowerCase() === tag.toLowerCase() ? "border-primary bg-primary text-primary-foreground" : tagBadgeClass(tag)}`}
                >
                  <TagIcon className="size-2.5" />
                  <span>{`${tag} (${n})`}</span>
                </Toggle>
              ))}
            </div>
          </div>

          {state.selectedKeys.length > 0 ? <BatchToolbar selectedKeys={state.selectedKeys} catalog={catalog} filtered={filtered} /> : null}

          <div className="min-h-0 flex-1 overflow-auto px-[18px] py-3">
            {!filtered.length ? (
              <Note>No skills match the current search or filters.</Note>
            ) : state.skillsLayout === "grid" ? (
              <div className="grid grid-cols-[repeat(auto-fill,minmax(290px,1fr))] gap-3">
                {filtered.map((item) => (
                  <SkillCard
                    key={item.key}
                    item={item}
                    selected={selectedSet.has(item.key)}
                    busy={busy}
                    onSelectToggle={() => toggleSelected(item.key)}
                    onInspect={(tab = "rendered") => actions.openReader(item.packId, item.name, item.relativePath, tab, item.key)}
                    onToggleMaster={(nextEnabled) => {
                      if (item.installed) actions.toggleInstalled(item.packId, item.installed.relativePath, nextEnabled)
                      else actions.toggleSkill(item.packId, item.name, item.relativePath)
                    }}
                    onToggleHarness={(harness, nextEnabled) => {
                      if (item.installed) actions.toggleInstalled(item.packId, item.installed.relativePath, nextEnabled, harness)
                    }}
                  />
                ))}
              </div>
            ) : (
              <Card size="sm" className="py-0">
                <Table>
                  <TableBody>
                    {filtered.map((item) => (
                      <SkillCompactRow
                        key={item.key}
                        item={item}
                        selected={selectedSet.has(item.key)}
                        busy={busy}
                        onSelectToggle={() => toggleSelected(item.key)}
                        onInspect={(tab = "rendered") => actions.openReader(item.packId, item.name, item.relativePath, tab, item.key)}
                        onToggleMaster={(nextEnabled) => {
                          if (item.installed) actions.toggleInstalled(item.packId, item.installed.relativePath, nextEnabled)
                          else actions.toggleSkill(item.packId, item.name, item.relativePath)
                        }}
                        onToggleHarness={(harness, nextEnabled) => {
                          if (item.installed) actions.toggleInstalled(item.packId, item.installed.relativePath, nextEnabled, harness)
                        }}
                      />
                    ))}
                  </TableBody>
                </Table>
              </Card>
            )}
          </div>
        </>
      )}
    </div>
  )
}

function BatchToolbar({
  selectedKeys,
  catalog,
  filtered,
}: {
  selectedKeys: string[]
  catalog: CatalogSkill[]
  filtered: CatalogSkill[]
}) {
  const { state, set, profiles, target, actions } = usePanel()
  const [batchTag, setBatchTag] = React.useState("")
  const [profileName, setProfileName] = React.useState(target?.name ?? profiles[0]?.name ?? "")
  const busy = state.busy
  const selectedItems = catalog.filter((item) => selectedKeys.includes(item.key))
  const activeHarness = state.installedHarness !== "all" ? (state.installedHarness as HarnessId) : undefined
  const installedTargets = selectedItems
    .filter((item) => item.installed && !item.system)
    .map((item) => ({ packId: item.packId, relativePath: item.installed!.relativePath, ...(activeHarness ? { harness: activeHarness } : {}) }))
  const batchLibraryOn = state.data?.batchLibrarySwitch !== "off"
  const libraryTargets = selectedItems
    .filter((item) => !item.installed && !item.pack.libraryOnly && !item.system && (!activeHarness || item.harnesses.includes(activeHarness)))
    .map((item) => ({ name: item.name, packId: item.packId, ...(activeHarness ? { harness: activeHarness } : {}) }))
  const activeLibraryTargets = batchLibraryOn ? libraryTargets : []
  const skippedLibraryCount = batchLibraryOn ? 0 : libraryTargets.length
  const profileTargets = selectedItems
    .filter((item) => item.packId !== "installed:grok" && !item.pack.libraryOnly && !item.system)
    .map((item) => ({ packId: item.packId, skillName: item.name, ...(item.relativePath ? { relativePath: item.relativePath } : {}) }))

  const activeProfile = profileName || target?.name || profiles[0]?.name || ""

  return (
    <div aria-label="Batch actions" className="batch-toolbar flex flex-wrap items-center gap-2 border-b bg-brand-soft px-[18px] py-2">
      <span className="text-xs font-semibold text-brand-foreground">{`${selectedKeys.length} selected`}</span>
      <Button type="button" variant="outline" size="xs" disabled={busy} onClick={() => set({ selectedKeys: filtered.map((i) => i.key) })}>
        Select shown
      </Button>
      <Button type="button" variant="ghost" size="xs" disabled={busy} onClick={() => set({ selectedKeys: [] })}>
        Clear
      </Button>
      <span className="text-border">|</span>
      <Button
        type="button"
        variant="outline"
        size="xs"
        disabled={busy || (installedTargets.length === 0 && activeLibraryTargets.length === 0)}
        onClick={() => actions.toggleSkillsBatch(installedTargets, activeLibraryTargets, true)}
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
      {skippedLibraryCount > 0 ? (
        <span className="text-[11px] text-muted-foreground">
          {`${skippedLibraryCount} library ${skippedLibraryCount === 1 ? "skill" : "skills"} skipped (enable in Settings)`}
        </span>
      ) : null}
      <form
        className="flex items-center gap-1"
        onSubmit={(e) => {
          e.preventDefault()
          const tags = batchTag.split(",").map((t) => t.trim()).filter(Boolean)
          if (!tags.length) return
          actions.batchTags(selectedKeys, { add: tags })
          setBatchTag("")
        }}
      >
        <Input
          aria-label="Batch tag"
          placeholder="Tag..."
          className="h-6 w-28 bg-background text-xs"
          value={batchTag}
          disabled={busy}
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
            className="h-6 text-xs"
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

function SkillCard({
  item,
  selected,
  busy,
  onSelectToggle,
  onInspect,
  onToggleMaster,
  onToggleHarness,
}: {
  item: CatalogSkill
  selected: boolean
  busy: boolean
  onSelectToggle: () => void
  onInspect: (tab?: "rendered" | "tags" | "agents") => void
  onToggleMaster: (enabled: boolean) => void
  onToggleHarness: (harness: HarnessId, enabled: boolean) => void
}) {
  const description = useDescription(item.packId, item.name)
  const statusDot = item.isOn
    ? "bg-success"
    : item.quarantined || item.hasExternalOff
      ? "bg-warning"
      : "bg-muted-foreground/40"

  return (
    <Card
      size="sm"
      data-skill-key={item.key}
      className={`skill-card flex flex-col gap-2 p-3 transition-colors ${selected ? "border-brand-border bg-brand-soft/30" : ""}`}
    >
      <div className="flex items-start gap-2">
        <Checkbox
          checked={selected}
          aria-label={`Select ${item.name}`}
          disabled={busy}
          onCheckedChange={onSelectToggle}
          className="mt-0.5"
        />
        <i className={`mt-1.5 size-2 shrink-0 rounded-full ${statusDot}`} />
        <button
          type="button"
          data-focus-key={`skill-inspect:${item.key}`}
          disabled={busy}
          onClick={() => onInspect("rendered")}
          className="min-w-0 flex-1 text-left text-sm font-semibold text-foreground hover:underline [overflow-wrap:anywhere]"
        >
          {item.name}
        </button>
        <PanelSwitch
          checked={item.isOn}
          label={`Toggle ${item.name}`}
          disabled={busy || !item.canToggle}
          onChange={() => onToggleMaster(!item.isOn)}
        />
      </div>

      <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground">
        {item.sourceHarness ? (
          <HarnessIcon harness={item.sourceHarness} className="size-3.5 text-foreground" />
        ) : (
          <LibraryIcon className="size-3.5 text-muted-foreground" />
        )}
        <span className="truncate font-medium">{item.sourceLabel}</span>
        {item.system ? <Badge variant="secondary" className="h-4 px-1.5 py-0 text-[10px]">System</Badge> : null}
        {item.quarantined ? <Badge variant="warning" className="h-4 px-1.5 py-0 text-[10px]">Quarantined</Badge> : null}
        {item.isSymlink ? <Badge variant="secondary" className="h-4 px-1.5 py-0 text-[10px]">Linked</Badge> : null}
        {item.pack.builtWithAi ? <Badge variant="brand" className="h-4 px-1.5 py-0 text-[10px]">Built with AI</Badge> : null}
      </div>

      <p className="line-clamp-2 min-h-[2.25rem] text-xs leading-relaxed text-muted-foreground">
        {description || item.compactPath}
      </p>

      <div className="flex flex-wrap items-center gap-1">
        {item.tags.map((tag) => (
          <Badge key={tag} variant="outline" className={`h-5 px-1.5 py-0 text-[10.5px] ${tagBadgeClass(tag)}`}>
            {tag}
          </Badge>
        ))}
        <Button
          type="button"
          variant="ghost"
          size="xs"
          aria-label={`Tag ${item.name}`}
          disabled={busy}
          onClick={() => onInspect("tags")}
          className="h-5 px-1.5 text-[10.5px] text-muted-foreground"
        >
          <TagIcon className="size-2.5" />{item.tags.length ? "+" : "Tag"}
        </Button>
      </div>

      <div className="mt-auto flex flex-wrap items-center gap-1 pt-1 border-t">
        {item.states.map((st) => (
          <AgentBadgeButton
            key={st.harness}
            skillName={item.name}
            state={st}
            interactive={Boolean(item.installed) && st.canToggle}
            busy={busy}
            onToggle={() => onToggleHarness(st.harness, st.status !== "on" && st.status !== "custom-external")}
          />
        ))}
      </div>
    </Card>
  )
}

function SkillCompactRow({
  item,
  selected,
  busy,
  onSelectToggle,
  onInspect,
  onToggleMaster,
  onToggleHarness,
}: {
  item: CatalogSkill
  selected: boolean
  busy: boolean
  onSelectToggle: () => void
  onInspect: (tab?: "rendered" | "tags" | "agents") => void
  onToggleMaster: (enabled: boolean) => void
  onToggleHarness: (harness: HarnessId, enabled: boolean) => void
}) {
  const description = useDescription(item.packId, item.name)
  const statusDot = item.isOn
    ? "bg-success"
    : item.quarantined || item.hasExternalOff
      ? "bg-warning"
      : "bg-muted-foreground/40"

  return (
    <TableRow data-skill-key={item.key} className={selected ? "bg-brand-soft/30" : "hover:bg-muted/40"}>
      <TableCell className="w-px px-3 py-2 align-middle">
        <Checkbox checked={selected} aria-label={`Select ${item.name}`} disabled={busy} onCheckedChange={onSelectToggle} />
      </TableCell>
      <TableCell className="px-2 py-2 whitespace-normal">
        <div className="flex flex-wrap items-center gap-1.5">
          <i className={`size-2 shrink-0 rounded-full ${statusDot}`} />
          <button
            type="button"
            data-focus-key={`skill-inspect:${item.key}`}
            disabled={busy}
            onClick={() => onInspect("rendered")}
            className="font-semibold text-foreground hover:underline"
          >
            {item.name}
          </button>
          <span className="inline-flex items-center gap-1 text-[11px] text-muted-foreground">
            {item.sourceHarness ? <HarnessIcon harness={item.sourceHarness} className="size-3" /> : <LibraryIcon className="size-3" />}
            {item.sourceLabel}
          </span>
          {item.pack.builtWithAi ? <Badge variant="brand" className="h-4 px-1.5 py-0 text-[10px]">Built with AI</Badge> : null}
          {item.tags.map((tag) => (
            <Badge key={tag} variant="outline" className={`h-4 px-1.5 py-0 text-[10px] ${tagBadgeClass(tag)}`}>{tag}</Badge>
          ))}
        </div>
        {description ? <div className="mt-0.5 line-clamp-1 text-[11.5px] text-muted-foreground">{description}</div> : null}
      </TableCell>
      <TableCell className="px-2 py-2 text-right align-middle">
        <div className="flex flex-wrap items-center justify-end gap-1">
          {item.states.map((st) => (
            <AgentBadgeButton
              key={st.harness}
              skillName={item.name}
              state={st}
              interactive={Boolean(item.installed) && st.canToggle}
              busy={busy}
              onToggle={() => onToggleHarness(st.harness, st.status !== "on" && st.status !== "custom-external")}
            />
          ))}
        </div>
      </TableCell>
      <TableCell className="w-px px-3 py-2 text-right align-middle">
        <PanelSwitch
          checked={item.isOn}
          label={`Toggle ${item.name}`}
          disabled={busy || !item.canToggle}
          onChange={() => onToggleMaster(!item.isOn)}
        />
      </TableCell>
    </TableRow>
  )
}

function AgentBadgeButton({
  skillName,
  state,
  interactive,
  busy,
  onToggle,
}: {
  skillName: string
  state: HarnessSkillState
  interactive: boolean
  busy: boolean
  onToggle: () => void
}) {
  const name = HARNESS_LABELS[state.harness] ?? state.harness
  const sharedMove = state.mode === "quarantine" && Boolean(state.detail?.startsWith("Moves shared folder"))
  const text =
    state.status === "on" ? (sharedMove ? `${name} (moves shared)` : `${name} on`)
    : state.status === "off-packdeck" ? `${name} off`
    : state.status === "quarantined" ? `${name} quarantined`
    : state.status === "off-external" ? `${name} external off`
    : state.status === "custom-external" ? `${name} custom`
    : `${name} read-only`

  if (!interactive) {
    return (
      <Badge variant="outline" title={state.detail ?? text} className="h-5 gap-1 px-1.5 font-mono text-[10px] text-muted-foreground">
        <HarnessIcon harness={state.harness} className="size-3" />
        {!state.canToggle ? <LockIcon className="size-2.5" /> : null}
        <span>{name}</span>
      </Badge>
    )
  }

  const cls =
    state.status === "on"
      ? "border-success-border bg-success-soft text-success-foreground hover:bg-success-soft/80"
      : state.status === "off-external" || state.status === "custom-external"
        ? "border-warning-border bg-warning-soft text-warning-foreground hover:bg-warning-soft/80"
        : "border-border bg-muted text-muted-foreground hover:bg-muted/80"

  return (
    <Button
      type="button"
      variant="outline"
      size="xs"
      title={state.detail ?? `Toggle ${skillName} for ${name}`}
      aria-label={`Toggle ${skillName} for ${name}: currently ${text}`}
      disabled={busy}
      onClick={onToggle}
      className={`h-5 gap-1 rounded px-1.5 font-mono text-[10px] font-normal ${cls}`}
    >
      <HarnessIcon harness={state.harness} className="size-3" />
      <span>{sharedMove && state.status === "on" ? `${name} (moves shared)` : name}</span>
    </Button>
  )
}
