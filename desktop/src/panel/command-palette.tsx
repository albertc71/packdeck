// Global Ctrl+K Command Palette: fuzzy search across skills, packs/harnesses, profiles, and quick actions.
import * as React from "react"

import { HarnessIcon } from "@/components/harness-icons"
import {
  CommandIcon,
  LayersIcon,
  LibraryIcon,
  LinkIcon,
  PlusIcon,
  PuzzleIcon,
  RefreshCwIcon,
  ScanLineIcon,
  SearchIcon,
  ShuffleIcon,
  SlidersHorizontalIcon,
  SparklesIcon,
} from "@/components/icons"
import { Badge } from "@/components/ui/badge"
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"

import { agentList, buildCatalogSkills, count, fuzzyScore, packTitle } from "./model"
import { usePanel, viewOn } from "./panel-state"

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
  const { state, set } = usePanel()
  const on = viewOn(state.data, "command-palette")

  React.useEffect(() => {
    if (!on) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (!(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey || state.confirmOff) return
      if (event.key.toLowerCase() === "f" && state.view === "skills" && !state.reader && !state.paletteOpen) {
        const search = document.querySelector<HTMLInputElement>("#skills-search, #input-search")
        if (search) {
          event.preventDefault()
          search.focus()
          search.select()
        }
      }
      if (event.key.toLowerCase() === "k") {
        event.preventDefault()
        set((s) => ({ paletteOpen: !s.paletteOpen }))
      }
    }
    window.addEventListener("keydown", onKeyDown)
    return () => window.removeEventListener("keydown", onKeyDown)
  }, [set, state.view, state.confirmOff, state.reader, state.paletteOpen, on])

  if (!state.paletteOpen || !on) return null
  return <CommandPaletteDialog />
}

function CommandPaletteDialog() {
  const { state, set, profiles, packs, installed, tags, enabled, actions } = usePanel()
  const [query, setQuery] = React.useState("")
  const [activeIndex, setActiveIndex] = React.useState(0)

  const catalog = React.useMemo(() => buildCatalogSkills(packs, installed, enabled, tags), [packs, installed, enabled, tags])
  const resultsId = React.useId()
  const list = React.useRef<HTMLUListElement>(null)
  const close = () => set({ paletteOpen: false })

  const allItems: PaletteItem[] = [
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
      title: "Turn off all skills",
      subtitle: "Disable all toggleable skills across library packs and installed folders",
      badge: "Action",
      icon: <CommandIcon className="size-4 text-muted-foreground" />,
      run: () => { close(); actions.allPacksOff() },
    },
    {
      id: "action:all-profiles-off",
      kind: "action",
      title: "Turn off all profiles",
      subtitle: "Turn off all active profiles",
      badge: "Action",
      icon: <LayersIcon className="size-4 text-muted-foreground" />,
      run: () => { close(); actions.allProfilesOff() },
    },
    {
      id: "action:new-profile",
      kind: "action",
      title: "New profile",
      subtitle: "Group skills to switch them on together",
      badge: "Action",
      icon: <PlusIcon className="size-4 text-muted-foreground" />,
      run: () => { close(); actions.startCreate() },
    },
    {
      id: "action:ai-build-skill",
      kind: "action",
      title: "Ask AI: build a skill",
      subtitle: "Describe a skill; send the request to a connected AI, or copy it and paste the reply back",
      badge: "AI Studio",
      icon: <SparklesIcon className="size-4 text-muted-foreground" />,
      run: () => { close(); actions.studio("build-skill") },
    },
    {
      id: "action:ai-build-plugin",
      kind: "action",
      title: "Ask AI: build a plugin",
      subtitle: "Describe a plugin; send the request to a connected AI, or copy it and paste the reply back",
      badge: "AI Studio",
      icon: <SparklesIcon className="size-4 text-muted-foreground" />,
      run: () => { close(); actions.studio("build-plugin") },
    },
    {
      id: "action:add-from-link",
      kind: "action",
      title: "Add link or folder",
      subtitle: "Review a GitHub link, archive link or local folder before it joins the Library",
      badge: "AI Studio",
      icon: <LinkIcon className="size-4 text-muted-foreground" />,
      run: () => { close(); actions.startAdd() },
    },
    {
      id: "action:ai-mix",
      kind: "action",
      title: "Mix profile with AI",
      subtitle: "Make a new profile from the members of others",
      badge: "AI Studio",
      icon: <ShuffleIcon className="size-4 text-muted-foreground" />,
      run: () => { close(); actions.studio("mix") },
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
      id: "action:connections",
      kind: "action",
      title: "AI connections",
      subtitle: "Sign in or check which agents can receive requests",
      badge: "Settings",
      icon: <SlidersHorizontalIcon className="size-4 text-muted-foreground" />,
      run: () => {
        close()
        actions.go("settings")
        const section = document.getElementById("ai-connections")
        section?.focus()
        section?.scrollIntoView?.({ block: "start" })
      },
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
      id: "action:plugins",
      kind: "action",
      title: "Go to Plugins",
      subtitle: "Switch parts of Packdeck on or off and undo the change",
      badge: "View",
      icon: <PuzzleIcon className="size-4 text-muted-foreground" />,
      run: () => { close(); actions.go("plugins") },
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
    allItems.push({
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
    allItems.push({
      id: `pack:${pack.id}`,
      kind: "pack",
      title,
      subtitle: `${count(pack.skills.length, "skill")} · ${pack.source}`,
      badge: pack.id.startsWith("installed:") ? "Harness" : "Pack",
      icon: pack.id.startsWith("installed:")
        ? <HarnessIcon packId={pack.id} className="size-4 text-muted-foreground" />
        : <LibraryIcon className="size-4 text-muted-foreground" />,
      run: () => { close(); set({ view: "skills", skillsMode: "packs", pack: pack.id, search: "", filter: "all", confirmPack: "", reader: null }) },
    })
  }

  for (const skill of catalog) {
    allItems.push({
      id: `skill:${skill.key}`,
      kind: "skill",
      title: skill.name,
      subtitle: `${skill.sourceLabel} · ${skill.compactPath}${skill.tags.length ? ` · #${skill.tags.join(" #")}` : ""}`,
      // The main switch shows Packdeck's own switch; an agent the engine kept on still runs the skill.
      badge: skill.isOn ? "On" : skill.kept.length ? `${agentList(skill.kept)} kept on` : "Off",
      icon: skill.sourceHarness
        ? <HarnessIcon harness={skill.sourceHarness} className="size-4 text-muted-foreground" />
        : <LibraryIcon className="size-4 text-muted-foreground" />,
      run: () => { close(); actions.openReader(skill.packId, skill.name, skill.relativePath, "rendered", skill.key) },
    })
  }

  // An entry that would only lead into something switched off is not offered. Restore stays whatever is off.
  const needs = (id: string): string[] =>
    id === "action:ai-mix" ? ["studio", "mix-with-ai"]
    : id.startsWith("action:ai-") || id === "action:add-from-link" ? ["studio"]
    : id === "action:new-profile" ? ["profiles"]
    : id.startsWith("action:view-") || id.startsWith("pack:") ? ["skills"]
    : id.startsWith("skill:") ? ["inspector"]
    : []
  const offered = allItems.filter((item) => needs(item.id).every((view) => viewOn(state.data, view)))

  const q = query.trim()
  const results = !q
    ? offered.slice(0, 20)
    : offered
      .map((item) => ({
        item,
        score: Math.max(fuzzyScore(q, item.title) * 2, fuzzyScore(q, `${item.title} ${item.subtitle}`)),
      }))
      .filter((entry) => entry.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, 25)
      .map((entry) => entry.item)

  const clampedIndex = activeIndex >= results.length ? 0 : activeIndex

  React.useLayoutEffect(() => {
    list.current?.children[clampedIndex]?.scrollIntoView?.({ block: "nearest" })
  }, [clampedIndex, query])

  const onInputKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "ArrowDown") {
      event.preventDefault()
      setActiveIndex((i) => (results.length ? (i + 1) % results.length : 0))
    } else if (event.key === "ArrowUp") {
      event.preventDefault()
      setActiveIndex((i) => (results.length ? (i - 1 + results.length) % results.length : 0))
    } else if (event.key === "Enter" && results[clampedIndex]) {
      event.preventDefault()
      results[clampedIndex].run()
    }
  }

  return (
    <Dialog open onOpenChange={(open) => set({ paletteOpen: open })}>
      <DialogContent
        showCloseButton={false}
        aria-label="Command palette"
        className="command-palette top-[12vh] max-w-[560px] translate-y-0 gap-0 overflow-hidden p-0 shadow-2xl sm:max-w-[560px]"
      >
        <DialogTitle className="sr-only">Command palette</DialogTitle>
        <div className="flex items-center gap-2 border-b px-3 py-2.5">
          <SearchIcon className="size-4 shrink-0 text-muted-foreground" />
          <Input
            autoFocus
            role="combobox"
            aria-expanded="true"
            aria-controls={resultsId}
            aria-activedescendant={results.length ? `${resultsId}-${clampedIndex}` : undefined}
            aria-label="Command palette search"
            placeholder="Search skills, packs, profiles or actions…"
            className="h-7 border-0 bg-transparent px-0 text-sm shadow-none focus-visible:ring-0"
            value={query}
            onChange={(e) => { setQuery(e.target.value); setActiveIndex(0) }}
            onKeyDown={onInputKeyDown}
          />
          <kbd className="rounded border bg-muted px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">Esc</kbd>
        </div>
        <ul ref={list} id={resultsId} role="listbox" aria-label="Command palette results" className="m-0 max-h-[min(360px,62vh)] list-none overflow-auto scroll-py-1.5 p-1.5">
          {results.length ? results.map((item, idx) => (
            <li key={item.id} id={`${resultsId}-${idx}`} role="option" aria-selected={idx === clampedIndex}>
              <button
                type="button"
                tabIndex={-1}
                onMouseMove={() => setActiveIndex(idx)}
                onClick={item.run}
                className={`flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-xs ${idx === clampedIndex ? "bg-brand-soft text-brand-foreground" : "hover:bg-accent/50"}`}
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
      </DialogContent>
    </Dialog>
  )
}
