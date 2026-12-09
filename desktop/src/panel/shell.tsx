// The frame around the screens: sidebar and top bar.
import * as React from "react"

import { HarnessIcon, type HarnessIconKey } from "@/components/harness-icons"
import { CommandIcon, LayersIcon, LibraryIcon, LinkIcon, PlusIcon, RefreshCwIcon, ScanLineIcon, ShuffleIcon, SlidersHorizontalIcon, SparklesIcon } from "@/components/icons"
import { PackdeckBrand } from "@/components/packdeck-brand"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarHeader,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
} from "@/components/ui/sidebar"

import { count, OPEN_DRAFT, RELOAD_AGENTS, shortStep } from "./model"
import { usePanel, type View } from "./panel-state"
import { Cap, IconButton } from "./parts"

export function PanelSidebar() {
  const { state, profiles, packs, actions } = usePanel()
  const view = state.reader ? state.reader.from : state.view
  const totalSkills = packs.reduce((n, p) => n + p.skills.length, 0)
  const sections: Array<[View, string, React.ComponentType, number | ""]> = [
    ["profiles", "Profiles", LayersIcon, profiles.length],
    ["skills", "Skills", LibraryIcon, totalSkills],
    // AI Studio counts the drafts still open, whichever route staged them.
    ["studio", "AI Studio", SparklesIcon, state.drafts.filter((d) => OPEN_DRAFT.has(d.status)).length],
    ["settings", "Settings", SlidersHorizontalIcon, ""],
  ]
  const hint = (name: string) => state.reload.find((r) => r.agent === name)
  const agentIcon = (name: string): HarnessIconKey =>
    name === "Claude Code" ? "claude" : name === "Codex" ? "codex" : name === "Antigravity" ? "gemini" : "grok"
  const agent = (name: string, warn: boolean, label?: string, title?: string, rowTitle = name) => (
    <div key={name} title={rowTitle} className="flex flex-wrap items-center gap-x-[7px] gap-y-[3px] px-1.5 text-xs group-data-[collapsible=icon]:justify-center group-data-[collapsible=icon]:px-0">
      <i className={`size-[7px] shrink-0 rounded-full ${warn ? "bg-warning" : "bg-success"}`} />
      <HarnessIcon harness={agentIcon(name)} className="size-3.5 shrink-0 text-sidebar-foreground" />
      <span className="whitespace-nowrap group-data-[collapsible=icon]:hidden">{name}</span>
      {/* Wider fonts cannot fit a name and a long reload hint on one line; the hint then moves under the name. */}
      {label ? <Badge variant={warn ? "warning" : "brand"} title={title} className="ml-auto h-auto px-1.5 py-0 text-[10.5px] font-normal group-data-[collapsible=icon]:hidden">{label}</Badge> : null}
    </div>
  )
  return (
    <Sidebar role="complementary">
      <SidebarHeader>
        <PackdeckBrand active={profiles.filter((p) => p.on).length} />
      </SidebarHeader>
      <SidebarContent>
        <SidebarGroup>
          <nav id="nav" aria-label="Packdeck sections">
            <SidebarMenu>
              {sections.map(([id, name, Icon, n]) => (
                <SidebarMenuItem key={id}>
                  <SidebarMenuButton
                    isActive={view === id}
                    aria-current={view === id ? "page" : undefined}
                    tooltip={name}
                    data-focus-key={`nav:${id}`}
                    disabled={state.busy}
                    onClick={() => actions.go(id)}
                  >
                    <Icon />
                    <span>{name}</span>
                    <span className="count ml-auto font-mono text-[11px] text-sidebar-foreground group-data-[collapsible=icon]:hidden">{n}</span>
                  </SidebarMenuButton>
                </SidebarMenuItem>
              ))}
            </SidebarMenu>
          </nav>
        </SidebarGroup>
      </SidebarContent>
      <SidebarFooter className="gap-1.5 border-t border-sidebar-border">
        <Cap className="px-1.5 group-data-[collapsible=icon]:hidden">Agents</Cap>
        {RELOAD_AGENTS.map((name) => { const h = hint(name); return agent(name, false, h && shortStep(h.step), h?.step) })}
        {agent("Grok Build", false, "Quarantine", undefined, "Grok Build: installed skills toggle via lossless quarantine; profiles and settings stay untouched")}
      </SidebarFooter>
    </Sidebar>
  )
}

export function TopBar() {
  const { state, set, packs, actions } = usePanel()
  const busy = state.busy
  const tools = (
    <>
      <Button
        variant="outline"
        size="sm"
        aria-label="Open command palette"
        data-focus-key="open-palette"
        onClick={() => set({ paletteOpen: true })}
        className="h-8 gap-1.5 px-2.5 text-xs text-muted-foreground"
      >
        <CommandIcon className="size-3.5" />
        <span className="max-[900px]:hidden">Command</span>
        <kbd className="rounded border bg-muted px-1 font-mono text-[10px] max-[900px]:hidden">Ctrl+K</kbd>
      </Button>
      <IconButton label="Scan installed agent skills" onClick={actions.scan} disabled={busy}><ScanLineIcon /></IconButton>
      <IconButton label="Refresh" onClick={actions.refresh} disabled={busy}><RefreshCwIcon /></IconButton>
    </>
  )
  const add = state.view === "studio" ? null : (
    <Button id="open-add" disabled={busy} onClick={actions.startAdd}>
      <LinkIcon data-icon="inline-start" />Add from link
    </Button>
  )
  const title = (text: string) => <h1 className="min-w-0 truncate text-lg font-semibold tracking-tight">{text}</h1>
  const sub = (text: string) => <span className="sub min-w-0 truncate text-xs text-muted-foreground max-[900px]:hidden">{text}</span>
  let head: React.ReactNode
  if (state.view === "profiles") {
    head = <>{title("Profiles")}{sub("Profiles that are on stack together")}</>
  } else if (state.view === "skills") {
    head = <>{title("Skills")}{sub(`${count(packs.length, "pack")} · ${count(packs.reduce((n, p) => n + p.skills.length, 0), "skill")}`)}</>
  } else if (state.view === "studio") {
    head = <>{title("AI Studio")}{sub("Build, review and mix with AI: send a request or copy and paste it")}</>
  } else head = title("Settings")
  return (
    <header id="top" className="flex min-w-0 items-center gap-2 px-[18px] pt-3.5 pb-2.5">
      {head}
      <div className="ml-auto flex shrink-0 items-center gap-1.5">
        {tools}
        {state.view === "profiles" ? (
          <Button variant="outline" aria-expanded={state.create} data-focus-key="new-profile" disabled={busy} onClick={() => (state.create ? set({ create: false }) : actions.startCreate())}>
            <PlusIcon data-icon="inline-start" />New profile
          </Button>
        ) : null}
        {state.view === "profiles" ? (
          <Button variant="outline" data-focus-key="mix-with-ai" disabled={busy} onClick={() => actions.studio("mix")}>
            <ShuffleIcon data-icon="inline-start" />Mix with AI
          </Button>
        ) : null}
        {add}
      </div>
    </header>
  )
}
