import * as React from "react"
import { Popover } from "@base-ui/react/popover"

import { XIcon } from "@/components/icons"
import { Button } from "@/components/ui/button"
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select"

import { type CatalogSkill, type HarnessId } from "./model"
import { usePanel, type InstalledStatusFilter, type SkillsSourceFilter } from "./panel-state"

export function FiltersPopover({ label, activeCount = 0, children }: { label: string; activeCount?: number; children: React.ReactNode }) {
  return (
    <Popover.Root>
      <Popover.Trigger render={<Button variant="outline" size="sm" aria-label="Filters" data-filters-trigger="" />}>
        Filters{activeCount > 0 ? <span className="ml-1 rounded-full bg-brand-soft px-1.5 py-px font-mono text-[10.5px] text-brand-foreground tabular-nums">{activeCount}</span> : null}
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Positioner sideOffset={6} align="start" className="z-50">
          <Popover.Popup aria-label={label} className="w-64 max-w-[calc(100vw-2rem)] rounded-lg border bg-popover p-3 text-popover-foreground shadow-md">
            <div role="group" aria-label={label} className="grid gap-2 [&>div]:w-full">{children}</div>
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  )
}

export function FilterSelect<T extends string>({ label, focusKey, value, options, onChange }: {
  label: string
  focusKey: string
  value: T
  options: Array<[T, string, number?]>
  onChange: (value: T) => void
}) {
  const active = value !== "all"
  return (
    <NativeSelect
      size="sm"
      aria-label={label}
      data-focus-key={focusKey}
      value={value}
      title={options.find(([id]) => id === value)?.[1]}
      onChange={(event) => onChange(event.target.value as T)}
      className={`min-w-0 max-w-full [&_select]:truncate [&_select]:pr-6 [&_select]:pl-2 [&_select]:text-xs [&_svg]:right-1.5 ${active ? "[&_select]:border-brand-border [&_select]:bg-brand-soft [&_select]:text-brand-foreground" : ""}`}
    >
      {options.map(([id, name, n]) => (
        <NativeSelectOption key={id} value={id}>{n == null ? name : `${name} (${n})`}</NativeSelectOption>
      ))}
    </NativeSelect>
  )
}

export function ClearFilters({ onClear }: { onClear: () => void }) {
  return (
    <Button variant="ghost" size="xs" className="text-brand-foreground" data-focus-key="clear-filters" onClick={() => {
      onClear()
      document.querySelector<HTMLInputElement>("#skills-search, #input-search")?.focus()
    }}>
      <XIcon />Clear filters
    </Button>
  )
}

function hasStatus(item: CatalogSkill, agent: string, status: InstalledStatusFilter) {
  // A moved folder is itself off, including when no agent Packdeck found reads it. One agent may still load the skill
  // from another folder, so it is asked for its own state.
  if (status === "all" || ((status === "quarantined" || (status === "off" && agent === "all")) && item.quarantined)) return true
  return item.states.some((s) => {
    if (agent !== "all" && s.harness !== agent) return false
    if (status === "on") return s.status === "on" || s.status === "custom-external" || (agent !== "all" && s.status === "on-elsewhere")
    if (status === "off") return s.status === "off-packdeck" || s.status === "off-external" || s.status === "quarantined"
    if (status === "external-off") return s.status === "off-external"
    return s.status === "quarantined"
  })
}

const statuses: Array<[InstalledStatusFilter, string]> = [
  ["on", "On"], ["off", "Off"], ["external-off", "External off"], ["quarantined", "Quarantined"],
]

// Tags are case-insensitive. Escape labels that would collide with a built-in option.
function tagValue(tag: string) {
  const id = tag.toLowerCase()
  return id === "all" || id === "__untagged__" || id.startsWith("#") ? `#${id}` : id
}

export function useSkillFilters(catalog: CatalogSkill[], search: string, setSearch: (value: string) => void) {
  const { state, set } = usePanel()
  const { installedHarness: agent, installedStatus: status, skillsSource: source, skillsTag: tag } = state
  const query = search.trim().toLowerCase()
  const filtered = React.useMemo(() => catalog.filter((item) => {
    if (source !== "all" && item.sourceKind !== source) return false
    if (agent !== "all" && !item.harnesses.includes(agent as HarnessId)) return false
    if (!hasStatus(item, agent, status)) return false
    if (tag === "__untagged__" && item.tags.length > 0) return false
    if (tag !== "all" && tag !== "__untagged__" && !item.tags.some((t) => tagValue(t) === tag)) return false
    return !query || item.searchText.includes(query)
  }), [catalog, source, agent, status, tag, query])

  const active = Boolean(search || agent !== "all" || source !== "all" || status !== "all" || tag !== "all")
  const clear = () => {
    setSearch("")
    set({ installedHarness: "all", skillsSource: "all", installedStatus: "all", skillsTag: "all" })
  }
  return { filtered, active, clear, filters: JSON.stringify([query, agent, source, status, tag]) }
}

export const SkillFilters = React.memo(function SkillFilters({ catalog }: { catalog: CatalogSkill[] }) {
  const { state, set, labels } = usePanel()
  const { installedHarness: agent, skillsTag: tag } = state
  // Count across the catalog. Status reflects the chosen agent, as a skill can be on for one and off for another.
  const { agents, sources, tags, untagged } = React.useMemo(() => {
    const agents = new Map<string, number>()
    const sources = { installed: 0, github: 0, local: 0 }
    const tags = new Map<string, [string, string, number]>()
    let untagged = 0
    for (const item of catalog) {
      sources[item.sourceKind]++
      for (const id of item.harnesses) agents.set(id, (agents.get(id) ?? 0) + 1)
      if (!item.tags.length) untagged++
      for (const label of item.tags) {
        const id = tagValue(label)
        const option = tags.get(id)
        if (option) option[2]++
        else tags.set(id, [id, label, 1])
      }
    }
    return { agents, sources, tags, untagged }
  }, [catalog])
  const statusOptions = React.useMemo(() => statuses.map(([id, name]): [InstalledStatusFilter, string, number] =>
    [id, name, catalog.filter((item) => (agent === "all" || item.harnesses.includes(agent as HarnessId)) && hasStatus(item, agent, id)).length]
  ), [catalog, agent])
  const tagOptions = React.useMemo(() => {
    const options = Array.from(tags.values()).sort((a, b) => a[1].localeCompare(b[1]))
    // Keep a removed filter visible until the user clears it.
    if (tag !== "all" && tag !== "__untagged__" && !tags.has(tag)) options.push([tag, tag.replace(/^#/, ""), 0])
    return options
  }, [tags, tag])
  const activeCount = [agent, state.installedStatus, state.skillsSource, tag].filter((value) => value !== "all").length
  return (
    <FiltersPopover label="Skill filters" activeCount={activeCount}>
      <FilterSelect label="Filter by agent" focusKey="skills-harness" value={agent}
        options={[["all", "All agents"], ...Object.entries(labels)
          .filter(([id]) => agents.has(id) || id === agent)
          .map(([id, name]): [string, string, number] => [id, name, agents.get(id) ?? 0])]}
        onChange={(installedHarness) => set({ installedHarness })} />
      <FilterSelect<SkillsSourceFilter> label="Filter by source" focusKey="skills-source" value={state.skillsSource}
        options={[["all", "All sources"], ["installed", "Installed", sources.installed], ["github", "GitHub", sources.github], ["local", "Local", sources.local]]}
        onChange={(skillsSource) => set({ skillsSource })} />
      <FilterSelect<InstalledStatusFilter> label="Filter by status" focusKey="skills-status" value={state.installedStatus}
        options={[["all", "Any status"], ...statusOptions]}
        onChange={(installedStatus) => set({ installedStatus })} />
      <FilterSelect label="Filter by tag" focusKey="skills-tag" value={tag}
        options={[["all", "All tags"], ["__untagged__", "Untagged", untagged], ...tagOptions]}
        onChange={(skillsTag) => set({ skillsTag })} />
    </FiltersPopover>
  )
})
