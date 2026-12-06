// The frame around the screens: sidebar, top bar and the Add pack form.
import * as React from "react"

import { HarnessIcon, type HarnessIconKey } from "@/components/harness-icons"
import { ChevronLeftIcon, LayersIcon, LibraryIcon, PlusIcon, RefreshCwIcon, ScanLineIcon, SlidersHorizontalIcon } from "@/components/icons"
import { PackdeckBrand } from "@/components/packdeck-brand"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card } from "@/components/ui/card"
import { Input } from "@/components/ui/input"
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

import { count, packTitle, RELOAD_AGENTS, request, shortStep } from "./model"
import { usePanel, type View } from "./panel-state"
import { Cap, IconButton } from "./parts"

export function PanelSidebar() {
  const { state, profiles, packs, installed, actions } = usePanel()
  const view = state.reader ? state.reader.from : state.view
  const sections: Array<[View, string, React.ComponentType, number | ""]> = [
    ["profiles", "Profiles", LayersIcon, profiles.length],
    ["installed", "Installed", ScanLineIcon, installed.length],
    ["library", "Library", LibraryIcon, packs.length],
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
  const { state, set, packs, packFor, installed, actions } = usePanel()
  const busy = state.busy
  const tools = (
    <>
      <IconButton label="Scan installed agent skills" onClick={actions.scan} disabled={busy}><ScanLineIcon /></IconButton>
      <IconButton label="Refresh" onClick={actions.refresh} disabled={busy}><RefreshCwIcon /></IconButton>
    </>
  )
  const add = (
    <Button id="open-add" aria-expanded={state.add} disabled={busy} onClick={() => (state.add ? set({ add: false }) : actions.startAdd())}>
      <PlusIcon data-icon="inline-start" />Add pack
    </Button>
  )
  const title = (text: string) => <h1 className="min-w-0 truncate text-lg font-semibold tracking-tight">{text}</h1>
  const sub = (text: string) => <span className="sub min-w-0 truncate text-xs text-muted-foreground max-[900px]:hidden">{text}</span>
  let head: React.ReactNode
  if (state.reader) {
    const back = state.reader.from === "profiles" ? "Profiles" : state.reader.from === "installed" ? "Installed" : "Library"
    head = (
      <>
        <Button variant="ghost" size="sm" aria-label={`Back to ${back}`} disabled={busy} onClick={() => set({ reader: null })}>
          <ChevronLeftIcon data-icon="inline-start" />{back}
        </Button>
        {sub(`/ ${packFor(state.reader.pack) ? packTitle(packFor(state.reader.pack)!) : state.reader.pack} /`)}
        {title(state.reader.skill)}
      </>
    )
  } else if (state.view === "profiles") {
    head = <>{title("Profiles")}{sub("Profiles that are on stack together")}</>
  } else if (state.view === "installed") {
    head = <>{title("Installed skills")}{sub(`${installed.length} ${installed.length === 1 ? "copy" : "copies"} · auto-scanned`)}</>
  } else if (state.view === "library") {
    head = <>{title("Library")}{sub(`${count(packs.length, "pack")} · ${count(packs.reduce((n, p) => n + p.skills.length, 0), "skill")}`)}</>
  } else head = title("Settings")
  return (
    <header id="top" className="flex min-w-0 items-center gap-2 px-[18px] pt-3.5 pb-2.5">
      {head}
      <div className="ml-auto flex shrink-0 items-center gap-1.5">
        {tools}
        {!state.reader && state.view === "profiles" ? (
          <Button variant="outline" aria-expanded={state.create} data-focus-key="new-profile" disabled={busy} onClick={() => (state.create ? set({ create: false }) : actions.startCreate())}>
            <PlusIcon data-icon="inline-start" />New profile
          </Button>
        ) : null}
        {add}
      </div>
    </header>
  )
}

export function AddForm() {
  const { state, set, run, forgetDescriptions } = usePanel()
  if (!state.add) return <div id="add-form" />
  const submit = () => void run(async () => {
    const source = state.source.trim()
    if (!source) throw new Error("Enter a GitHub link or folder.")
    const result = await request("packdeck.add", { source, folders: state.folders.split(",").map((s) => s.trim()).filter(Boolean) })
    forgetDescriptions()
    set({ pack: result.id, source: "", folders: "", add: false, view: "library", reader: null })
  })
  return (
    <div id="add-form" className="px-[18px] pb-2.5">
      <Card size="sm" className="py-2.5">
        <form aria-label="Add pack to library" className="flex flex-wrap items-center gap-2 px-3" onSubmit={(e) => { e.preventDefault(); submit() }}>
          <Input id="input-source" className="flex-[1_1_220px]" placeholder="GitHub link or local folder" aria-label="GitHub link or local folder" autoFocus value={state.source} onChange={(e) => set({ source: e.target.value })} />
          <Input id="input-folders" className="flex-[1_1_220px]" placeholder="Optional skill folders (comma separated)" aria-label="Optional skill folders (comma separated)" value={state.folders} onChange={(e) => set({ folders: e.target.value })} />
          <Button type="submit" disabled={state.busy}>Add to library</Button>
          <Button type="button" variant="outline" disabled={state.busy} onClick={() => set({ add: false })}>Cancel</Button>
        </form>
      </Card>
    </div>
  )
}
