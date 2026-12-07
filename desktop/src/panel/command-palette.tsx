// Global Ctrl+K Command Palette: fuzzy search across skills, packs/harnesses, profiles, and quick actions.
import * as React from "react"

import { HarnessIcon } from "@/components/harness-icons"
import {
  CommandIcon,
  LayersIcon,
  LibraryIcon,
  PlusIcon,
  RefreshCwIcon,
  ScanLineIcon,
  SearchIcon,
  SlidersHorizontalIcon,
} from "@/components/icons"
import { Badge } from "@/components/ui/badge"
import { Input } from "@/components/ui/input"

import { buildCatalogSkills, fuzzyScore, packTitle } from "./model"
import { usePanel } from "./panel-state"

type PaletteItem = {
  id: string
  kind: "action" | "profile" | "pack" | "skill"
  title: string
  subtitle: string
  badge?: string
  icon?: React.ReactNode
  run: () => void
}

export function CommandPalette() {
  const { state, set, profiles, packs, installed, tags, enabled, actions } = usePanel()
  const [query, setQuery] = React.useState("")
  const [activeIndex, setActiveIndex] = React.useState(0)

  React.useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && !event.altKey && event.key.toLowerCase() === "k") {
        event.preventDefault()
        set((s) => ({ paletteOpen: !s.paletteOpen }))
      }
    }
    window.addEventListener("keydown", onKeyDown)
    return () => window.removeEventListener("keydown", onKeyDown)
  }, [set])

  React.useEffect(() => {
    if (state.paletteOpen) {
      setQuery("")
      setActiveIndex(0)
    }
  }, [state.paletteOpen])

  const catalog = React.useMemo(
    () => buildCatalogSkills(packs, installed, enabled, tags),
    [packs, installed, enabled, tags],
  )

  const allItems = React.useMemo<PaletteItem[]>(() => {
    const close = () => set({ paletteOpen: false })
    const items: PaletteItem[] = [
      {
        id: "action:scan",
        kind: "action",
        title: "Scan installed agent skills",
        subtitle: "Re-scan .claude, .codex, .agents, .gemini, .grok, .cursor, .pi, and custom folders",
        badge: "Action",
        icon: <ScanLineIcon className="size-4 text-muted-foreground" />,
        run: () => { close(); actions.scan() },
      },
      {
        id: "action:all-off",
        kind: "action",
        title: "All off (packs & harnesses)",
        subtitle: "Disable all toggleable skills across library packs and installed folders",
        badge: "Action",
        icon: <CommandIcon className="size-4 text-muted-foreground" />,
        run: () => { close(); actions.allPacksOff() },
      },
      {
        id: "action:all-profiles-off",
        kind: "action",
        title: "All profiles off",
        subtitle: "Turn off all active stackable profiles",
        badge: "Action",
        icon: <LayersIcon className="size-4 text-muted-foreground" />,
        run: () => { close(); actions.allProfilesOff() },
      },
      {
        id: "action:new-profile",
        kind: "action",
        title: "New profile",
        subtitle: "Create a new stackable skill profile",
        badge: "Action",
        icon: <PlusIcon className="size-4 text-muted-foreground" />,
        run: () => { close(); actions.startCreate() },
      },
      {
        id: "action:add-pack",
        kind: "action",
        title: "Add pack",
        subtitle: "Add a GitHub repository or local folder to Library",
        badge: "Action",
        icon: <PlusIcon className="size-4 text-muted-foreground" />,
        run: () => { close(); actions.startAdd() },
      },
      {
        id: "action:refresh",
        kind: "action",
        title: "Refresh",
        subtitle: "Reload snapshot and skill descriptions",
        badge: "Action",
        icon: <RefreshCwIcon className="size-4 text-muted-foreground" />,
        run: () => { close(); actions.refresh() },
      },
      {
        id: "action:restore",
        kind: "action",
        title: "Restore",
        subtitle: "Open Settings to restore Packdeck settings and quarantined folders",
        badge: "Action",
        icon: <SlidersHorizontalIcon className="size-4 text-muted-foreground" />,
        run: () => { close(); set({ view: "settings", reader: null, confirmRestore: true }) },
      },
      {
        id: "action:view-all",
        kind: "action",
        title: "Switch to All Skills",
        subtitle: "Open the flat cross-agent Skills grid and list",
        badge: "View",
        icon: <LibraryIcon className="size-4 text-muted-foreground" />,
        run: () => { close(); actions.go("skills", "all") },
      },
      {
        id: "action:view-packs",
        kind: "action",
        title: "Switch to By Harness / Pack",
        subtitle: "Browse skills grouped by harness folder and library pack",
        badge: "View",
        icon: <LibraryIcon className="size-4 text-muted-foreground" />,
        run: () => { close(); actions.go("skills", "packs") },
      },
    ]

    for (const p of profiles) {
      items.push({
        id: `profile:${p.name}`,
        kind: "profile",
        title: p.name,
        subtitle: `Profile · currently ${p.on ? "on" : "off"} · click to ${p.on ? "turn off" : "turn on"}`,
        badge: p.on ? "Profile · On" : "Profile · Off",
        icon: <LayersIcon className="size-4 text-muted-foreground" />,
        run: () => { close(); actions.toggleProfile(p.name, !p.on) },
      })
    }

    for (const pack of packs) {
      const title = packTitle(pack)
      items.push({
        id: `pack:${pack.id}`,
        kind: "pack",
        title,
        subtitle: `${pack.skills.length} skills · ${pack.source}`,
        badge: pack.id.startsWith("installed:") ? "Harness" : "Pack",
        icon: pack.id.startsWith("installed:")
          ? <HarnessIcon packId={pack.id} className="size-4 text-muted-foreground" />
          : <LibraryIcon className="size-4 text-muted-foreground" />,
        run: () => { close(); set({ view: "skills", skillsMode: "packs", pack: pack.id, reader: null }) },
      })
    }

    for (const skill of catalog) {
      items.push({
        id: `skill:${skill.key}`,
        kind: "skill",
        title: skill.name,
        subtitle: `${skill.sourceLabel} · ${skill.compactPath}${skill.tags.length ? ` · #${skill.tags.join(" #")}` : ""}`,
        badge: skill.isOn ? "On" : "Off",
        icon: skill.sourceHarness
          ? <HarnessIcon harness={skill.sourceHarness} className="size-4 text-muted-foreground" />
          : <LibraryIcon className="size-4 text-muted-foreground" />,
        run: () => { close(); actions.openReader(skill.packId, skill.name, skill.relativePath, "rendered", skill.key) },
      })
    }

    return items
  }, [profiles, packs, catalog, set, actions])

  const results = React.useMemo(() => {
    const q = query.trim()
    if (!q) return allItems.slice(0, 20)
    return allItems
      .map((item) => ({
        item,
        score: Math.max(fuzzyScore(q, item.title) * 2, fuzzyScore(q, `${item.title} ${item.subtitle}`)),
      }))
      .filter((entry) => entry.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, 25)
      .map((entry) => entry.item)
  }, [allItems, query])

  React.useEffect(() => {
    if (activeIndex >= results.length) setActiveIndex(0)
  }, [results.length, activeIndex])

  if (!state.paletteOpen) return null

  const onInputKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Escape") {
      event.preventDefault()
      set({ paletteOpen: false })
    } else if (event.key === "ArrowDown") {
      event.preventDefault()
      setActiveIndex((i) => (results.length ? (i + 1) % results.length : 0))
    } else if (event.key === "ArrowUp") {
      event.preventDefault()
      setActiveIndex((i) => (results.length ? (i - 1 + results.length) % results.length : 0))
    } else if (event.key === "Enter" && results[activeIndex]) {
      event.preventDefault()
      results[activeIndex].run()
    }
  }

  return (
    <div role="dialog" aria-modal="true" aria-label="Command palette" className="command-palette fixed inset-0 z-50 flex items-start justify-center pt-[12vh]">
      <div className="absolute inset-0 bg-background/60 backdrop-blur-[1px]" onClick={() => set({ paletteOpen: false })} />
      <div className="relative z-10 flex w-full max-w-[560px] flex-col overflow-hidden rounded-xl border bg-popover text-popover-foreground shadow-2xl">
        <div className="flex items-center gap-2 border-b px-3 py-2.5">
          <SearchIcon className="size-4 shrink-0 text-muted-foreground" />
          <Input
            autoFocus
            aria-label="Command palette search"
            placeholder="Search skills, harnesses, profiles, or actions..."
            className="h-7 border-0 bg-transparent px-0 text-sm shadow-none focus-visible:ring-0"
            value={query}
            onChange={(e) => { setQuery(e.target.value); setActiveIndex(0) }}
            onKeyDown={onInputKeyDown}
          />
          <kbd className="rounded border bg-muted px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">Esc</kbd>
        </div>
        <ul role="listbox" aria-label="Command palette results" className="m-0 max-h-[360px] list-none overflow-auto p-1.5">
          {results.length ? results.map((item, idx) => (
            <li key={item.id} role="option" aria-selected={idx === activeIndex}>
              <button
                type="button"
                onMouseEnter={() => setActiveIndex(idx)}
                onClick={item.run}
                className={`flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-xs ${idx === activeIndex ? "bg-accent text-accent-foreground" : "hover:bg-accent/50"}`}
              >
                {item.icon}
                <div className="min-w-0 flex-1">
                  <div className="truncate font-semibold">{item.title}</div>
                  <div className="truncate text-[11px] text-muted-foreground">{item.subtitle}</div>
                </div>
                {item.badge ? <Badge variant="secondary" className="shrink-0 text-[10px]">{item.badge}</Badge> : null}
              </button>
            </li>
          )) : (
            <li className="px-3 py-6 text-center text-xs text-muted-foreground">No matching skills, profiles, or actions.</li>
          )}
        </ul>
      </div>
    </div>
  )
}
