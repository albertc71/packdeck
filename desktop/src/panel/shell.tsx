// The frame around the screens: sidebar and top bar.
import * as React from "react"

import { HarnessIcon } from "@/components/harness-icons"
import { ActivityIcon, CpuIcon, LayersIcon, LibraryIcon, LinkIcon, MessageSquareIcon, PlusIcon, RefreshCwIcon, SearchIcon, ShuffleIcon, SlidersHorizontalIcon, SparklesIcon } from "@/components/icons"
import { PackdeckBrand } from "@/components/packdeck-brand"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Spinner } from "@/components/ui/spinner"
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

import { count, OPEN_DRAFT } from "./model"
import { harnessCapabilities } from "./hub-shared"
import { draftSending } from "./live-reply"
import { usePanel, type View, shownView, viewOn } from "./panel-state"
import { Cap } from "./parts"

const searchShortcut = navigator.platform.startsWith("Mac") ? "⌘K" : "Ctrl+K"

export function PanelSidebar() {
  const { state, set, profiles, profilesError, packs, actions, agents } = usePanel()
  const view = state.reader ? state.reader.from : shownView(state)
  const running = draftSending(state)
  // A Send stops at a permission question until it is answered, so the sidebar says so from every view.
  const asks = running.some((id) => state.sending[id].permission)
  const totalSkills = packs.reduce((n, p) => n + p.skills.length, 0)
  // A view switched off in Plugins leaves the sidebar; the palette still reaches Plugins, so it can be switched on again.
  const off = new Set(state.data?.pluginsOff ?? [])
  const sections = [
    ["profiles", "Profiles", LayersIcon, profilesError ? "" : profiles.length],
    ["skills", "Skills", LibraryIcon, totalSkills],
    ["loadout", "Loadout", CpuIcon, ""],
    // AI Studio counts the drafts still open, whichever route staged them.
    ["studio", "AI Studio", SparklesIcon, state.drafts.filter((d) => OPEN_DRAFT.has(d.status)).length],
    ...(state.data?.liveReply === "tab" ? [["live", "Live", ActivityIcon, running.length || ""] as [View, string, React.ComponentType, number | ""]] : []),
    ["settings", "Settings", SlidersHorizontalIcon, ""],
  ].filter(([id]) => viewOn(state.data, id as string)) as Array<[View, string, React.ComponentType, number | ""]>
  return (
    <Sidebar role="complementary">
      <SidebarHeader className="gap-3 pt-3">
        <PackdeckBrand className="group-data-[collapsible=icon]:px-1 [&>svg]:size-6 [&>b]:text-base" active={profilesError ? null : profiles.filter((p) => p.on).length} />
        {viewOn(state.data, "command-palette") ? <Button
          variant="outline"
          aria-label="Open command palette"
          title={`Search skills, profiles and commands (${searchShortcut})`}
          data-focus-key="open-palette"
          onClick={() => set({ paletteOpen: true })}
          className="justify-start gap-2 px-2 text-[13px] text-sidebar-foreground group-data-[collapsible=icon]:justify-center group-data-[collapsible=icon]:px-0"
        >
          <SearchIcon />
          <span className="group-data-[collapsible=icon]:hidden">Search</span>
          <kbd className="ml-auto rounded border bg-surface px-1 font-mono text-[11px] group-data-[collapsible=icon]:hidden">{searchShortcut}</kbd>
        </Button> : null}
      </SidebarHeader>
      <SidebarContent>
        <SidebarGroup>
          <nav id="nav" aria-label="Packdeck sections">
            <SidebarMenu className="gap-1">
              {!viewOn(state.data, "settings") ? <SidebarMenuItem><SidebarMenuButton aria-label="Restore settings" tooltip="Restore settings" onClick={() => set({ view: "settings", confirmRestore: true })}><SlidersHorizontalIcon /><span className="group-data-[collapsible=icon]:hidden">Restore settings</span></SidebarMenuButton></SidebarMenuItem> : null}
              {!viewOn(state.data, "settings") && !viewOn(state.data, "command-palette") ? <SidebarMenuItem><SidebarMenuButton aria-label="Open Plugins" tooltip="Open Plugins" onClick={() => actions.go("plugins")}><SlidersHorizontalIcon /><span className="group-data-[collapsible=icon]:hidden">Open Plugins</span></SidebarMenuButton></SidebarMenuItem> : null}
              {sections.map(([id, name, Icon, n]) => (
                <SidebarMenuItem key={id}>
                  <SidebarMenuButton
                    isActive={view === id}
                    className="h-9 gap-2.5 data-active:bg-brand-soft data-active:font-semibold data-active:text-brand-foreground"
                    aria-label={name}
                    aria-current={view === id ? "page" : undefined}
                    tooltip={name}
                    data-focus-key={`nav:${id}`}
                    onClick={() => (id === "studio" && state.data?.liveReply !== "tab" && running.length === 1 ? actions.openThread(running[0]) : actions.go(id))}
                  >
                    <Icon />
                    <span className="group-data-[collapsible=icon]:hidden">{name}</span>
                    {id === "studio" && (asks || (state.data?.liveReply !== "tab" && running.length)) ? <span className="text-[11px] text-sidebar-foreground group-data-[collapsible=icon]:hidden">{asks ? "Asks you" : "Sending"}</span> : null}
                    <span className="count ml-auto text-xs font-normal tabular-nums group-data-[collapsible=icon]:hidden">{n}</span>
                  </SidebarMenuButton>
                  {/* The icon rail has no room beside the icon, so the mark sits over the button's corner. */}
                  {id === "studio" && (asks || (state.data?.liveReply !== "tab" && running.length)) ? <i role="img" aria-label={asks ? "Asks you" : "Sending"} className="pointer-events-none absolute top-0.5 right-0.5 hidden size-2 rounded-full bg-primary group-data-[collapsible=icon]:block" /> : null}
                </SidebarMenuItem>
              ))}
            </SidebarMenu>
          </nav>
        </SidebarGroup>
      </SidebarContent>
      <SidebarFooter className="max-h-[42vh] gap-1.5 overflow-y-auto border-t border-sidebar-border py-3">
        <Cap className="px-1.5 group-data-[collapsible=icon]:hidden">Agents</Cap>
        {agents.filter((agent) => !off.has(`agent:${agent.id}`) && (agent.folderFound || agent.folderClosed || agent.profile !== "none" || agent.manifest || agent.own.some((root) => packs.some((pack) => pack.id === `installed:${root}`)))).sort((a, b) => Number(harnessCapabilities(b).detected) - Number(harnessCapabilities(a).detected)).map((agent) => {
          const { id, display: name } = agent
          const cap = harnessCapabilities(agent)
          const method = cap.mode === "quarantine" ? "Packdeck moves skill folders to turn them off." : cap.mode === "mixed" ? "Packdeck uses settings for some skills and moves folders for others." : "Packdeck uses this agent's settings to switch skills."
          return (
            <div
              key={id}
              data-sidebar-agent={id}
              title={`${name}: ${cap.detected ? "detected" : cap.closed ? "Packdeck cannot open its folder" : "not detected"}. ${method}`}
              className="flex flex-col gap-0.5 px-2 py-0.5 text-xs group-data-[collapsible=icon]:items-center group-data-[collapsible=icon]:px-0"
            >
              <div className="flex w-full items-center gap-1.5 group-data-[collapsible=icon]:justify-center">
                <i
                  aria-label={cap.detected ? `${name} detected` : cap.closed ? `${name} folder cannot be opened` : `${name} not detected`}
                  title={cap.detected ? `${name} detected on this computer` : cap.closed ? `${name} folder cannot be opened` : `${name} folder not found`}
                  className={`size-1.5 shrink-0 rounded-full group-data-[collapsible=icon]:hidden ${cap.detected ? "bg-success" : cap.closed ? "bg-warning" : "bg-muted-foreground/35"}`}
                />
                <HarnessIcon harness={id} className="size-4 shrink-0" />
                <span className="min-w-0 flex-1 truncate group-data-[collapsible=icon]:hidden">{name}</span>
                {!cap.detected ? <span className="text-[10px] text-muted-foreground group-data-[collapsible=icon]:hidden">{cap.closed ? "Can't open" : "Not found"}</span> : null}
              </div>
              {cap.sharesAgents ? (
                <div className="flex flex-wrap items-center gap-1 pl-3 group-data-[collapsible=icon]:hidden">
                  <Badge
                    variant="outline"
                    title={cap.agentsSwitchMode === "settings" ? "Reads ~/.agents/skills (switches via settings)" : "Reads ~/.agents/skills (switches via shared folder quarantine)"}
                    className="h-4 px-1 py-0 font-mono text-[9.5px] font-normal text-muted-foreground"
                  >
                    .agents
                  </Badge>
                </div>
              ) : null}
            </div>
          )
        })}
      </SidebarFooter>
    </Sidebar>
  )
}

export function TopBar() {
  const { state, packs, profiles, hooks, subagents, actions } = usePanel()
  const { busy } = state
  const view = shownView(state)
  const profileView = view === "profiles"
  const heading = {
    profiles: "Profiles",
    skills: "Skills",
    loadout: "Loadout",
    studio: "AI Studio",
    live: "Live",
    settings: "Settings",
    plugins: "Plugins",
  }[view]
  const skillsSummary = [
    count(packs.length, "pack"),
    count(packs.reduce((n, p) => n + p.skills.length, 0), "skill"),
    ...(hooks.length ? [count(hooks.length, "hook")] : []),
    ...(subagents.length ? [count(subagents.length, "agent")] : []),
  ].join(" · ")
  const subtitle = {
    profiles: "Turn on multiple profiles to combine their skills, hooks and agents.",
    skills: skillsSummary,
    loadout: "Read-only effective loadout, shadow winners and estimated context cost per agent.",
    studio: "Build skills, review packs or mix profiles.",
    live: "Replies as the AI writes them",
    settings: "Manage agents, connections and preferences.",
    plugins: "Everything in Packdeck, on or off, changed in sets you can undo.",
  }[view]
  return (
    <header id="top" className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-2 px-5 py-3 max-[700px]:px-3 max-[700px]:py-2">
      <div>
        <div className="flex items-center gap-2.5">
          <h1 className="text-xl leading-6 font-semibold tracking-tight">{heading}</h1>
          {/* Beside the title, and without its word where the buttons leave no room, so the bar never wraps for it. */}
          {state.unchecked ? (
            <span role="status" title="This is your library as you last saw it. Switches unlock once Packdeck has checked the files." className="flex h-6 items-center gap-1.5 text-xs text-muted-foreground">
              <Spinner className="size-3.5" /><span className="max-[940px]:sr-only">Checking…</span>
            </span>
          ) : null}
        </div>
        <div className={`sub mt-0.5 text-xs text-muted-foreground ${profileView ? "max-[1120px]:hidden" : "max-[720px]:hidden"}`}>{subtitle}</div>
      </div>
      <div className="ml-auto flex flex-wrap items-center gap-2">
        <Button variant="ghost" size="sm" aria-label="Refresh" title="Refresh and scan installed agent skills" data-focus-key="refresh" disabled={busy} onClick={actions.refresh}>
          <RefreshCwIcon data-icon="inline-start" /><span className="max-[1120px]:hidden">Refresh</span>
        </Button>
        {viewOn(state.data, "ask-packdeck") ? (
          <Button variant={state.askDock && state.data?.askPanel !== "studio" ? "secondary" : "ghost"} size="sm" aria-label="Ask Packdeck" title="Ask Packdeck (Ctrl+J)"
            aria-pressed={state.data?.askPanel !== "studio" ? state.askDock : undefined} onClick={actions.toggleAskPackdeck}>
            <MessageSquareIcon /><span className="max-[1120px]:hidden">Ask Packdeck</span>
          </Button>
        ) : null}
        {view !== "studio" ? (
          <>
            <span className="mx-0.5 h-5 border-l max-[700px]:hidden" />
            <Button id="open-add" aria-label="Add link or folder" title="Review a link or local folder" variant={view === "skills" ? "brand" : "outline"} onClick={actions.startAdd}>
              <LinkIcon data-icon="inline-start" /><span className="max-[680px]:hidden">Add link or folder</span>
            </Button>
          </>
        ) : null}
        {profileView && profiles.length > 0 ? (
          <>
            {viewOn(state.data, "studio") && viewOn(state.data, "mix-with-ai") ? <Button variant="outline" aria-label="Mix with AI" title="Mix with AI" data-focus-key="mix-with-ai" onClick={() => actions.studio("mix")}>
              <ShuffleIcon data-icon="inline-start" /><span className="max-[680px]:hidden">Mix with AI</span>
            </Button> : null}
            <Button variant="brand" aria-expanded={state.create} data-focus-key="new-profile" onClick={state.create ? actions.cancelCreate : actions.startCreate}>
              <PlusIcon data-icon="inline-start" />New profile
            </Button>
          </>
        ) : null}
      </div>
    </header>
  )
}
