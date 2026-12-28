// The frame around the screens: the sidebar, and the heading every screen but Home and a profile's page takes.
import * as React from "react"

import { HarnessIcon } from "@/components/harness-icons"
import { ActivityIcon, CpuIcon, HouseIcon, LibraryIcon, MessageSquareIcon, PlusIcon, RefreshCwIcon, RotateCcwIcon, SearchIcon, ShieldCheckIcon, SlidersHorizontalIcon, SparklesIcon } from "@/components/icons"
import { PackdeckBrand } from "@/components/packdeck-brand"
import { Button } from "@/components/ui/button"
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarHeader,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
} from "@/components/ui/sidebar"

import { agentReach, nameList } from "./home-model"
import { harnessCapabilities } from "./hub-shared"
import { count } from "./model"
import { draftSending } from "./live-reply"
import { usePanel, type View, shownView, viewOn } from "./panel-state"

const searchShortcut = navigator.platform.startsWith("Mac") ? "⌘K" : "Ctrl K"

export const VIEW_NAMES: Record<View, string> = {
  profiles: "Home",
  skills: "Library",
  loadout: "Loadout",
  studio: "Create",
  live: "Live",
  settings: "Settings",
  plugins: "Plugins",
}

const words = "group-data-[collapsible=icon]:hidden"
const row = "relative gap-[11px] rounded-[9px] px-2.5 group-data-[collapsible=icon]:h-10! group-data-[collapsible=icon]:w-full! group-data-[collapsible=icon]:justify-center group-data-[collapsible=icon]:p-0!"
const navRow = `${row} h-[38px] font-medium data-active:bg-brand-soft data-active:font-semibold data-active:text-brand-foreground data-active:hover:bg-brand-soft data-active:hover:text-brand-foreground [&_svg]:size-[18px]`
const footRow = `${row} h-8 gap-2.5 text-[13px]`

export function PanelSidebar() {
  const { state, set, needs, actions, agents } = usePanel()
  const view = state.reader ? state.reader.from : shownView(state)
  const running = draftSending(state)
  // A Send stops at a permission question until it is answered, so the sidebar says so from every view.
  const asking = running.find((id) => state.sending[id].permission)
  const sendMark = asking ? "Asks you" : state.data?.liveReply !== "tab" && running.length ? "Sending" : ""
  const here = agentReach(agents).reached
  const unknown = agents.filter((agent) => !agent.paused && harnessCapabilities(agent).closed)
  const [closed, emptied] = [false, true].map((empty) => unknown.filter((agent) => harnessCapabilities(agent).emptied === empty))
  // Agents can share a folder, and one agent can have two, so the empty folders are counted by themselves, as the Library does.
  const empty = count(new Set(emptied.flatMap((agent) => agent.emptiedFolders ?? [])).size, "folder")
  const leftOut = [
    { those: closed, says: `${closed.length} can't open`, label: `${here.length ? closed.length : count(closed.length, "agent")} can't open` },
    { those: emptied, says: `${empty} empty`, label: `${empty} empty` },
  ].filter(({ those }) => those.length)
  const agentsLabel = [...(here.length ? [`${count(here.length, "agent")} ready`] : []), ...leftOut.map(({ those, label }) => `${label}: ${nameList(those.map((agent) => agent.display))}`)].join(", ")
  // A view switched off in Plugins leaves the sidebar; the palette still reaches Plugins, so it can be switched on again.
  const sections = ([
    ["profiles", HouseIcon],
    ["skills", LibraryIcon],
    ["loadout", CpuIcon],
    ["studio", SparklesIcon],
    ["live", ActivityIcon],
    ["settings", SlidersHorizontalIcon],
  ] as Array<[View, React.ComponentType]>).filter(([id]) => viewOn(state.data, id) && (id !== "live" || state.data?.liveReply === "tab"))
  return (
    <Sidebar role="complementary">
      <SidebarHeader className="gap-3.5 px-2.5 pt-3.5 pb-3 max-[900px]:px-[9px]">
        <PackdeckBrand className="px-2 pt-0.5 group-data-[collapsible=icon]:px-0" />
        {viewOn(state.data, "command-palette") ? (
          <Button
            variant="outline"
            aria-label="Search or ask"
            title={`Search skills, profiles and commands (${searchShortcut})`}
            data-focus-key="open-palette"
            onClick={() => set({ paletteOpen: true })}
            className="h-9 w-full justify-start gap-2.5 rounded-[9px] px-2.5 text-[13px] font-normal text-muted-foreground group-data-[collapsible=icon]:justify-center group-data-[collapsible=icon]:px-0"
          >
            <SearchIcon className="size-[18px]" />
            <span className={words}>Search or ask</span>
            <kbd className={`ml-auto font-sans text-xs ${words}`}>{searchShortcut}</kbd>
          </Button>
        ) : null}
      </SidebarHeader>
      <SidebarContent className="px-2.5 max-[900px]:px-[9px]">
        <nav id="nav" aria-label="Packdeck sections">
          <SidebarMenu className="gap-0.5">
            {!viewOn(state.data, "settings") && !viewOn(state.data, "command-palette") ? (
              <SidebarMenuItem>
                <SidebarMenuButton aria-label="Open Plugins" tooltip="Open Plugins" className={navRow} onClick={() => actions.go("plugins")}>
                  <SlidersHorizontalIcon /><span className={words}>Open Plugins</span>
                </SidebarMenuButton>
              </SidebarMenuItem>
            ) : null}
            {sections.map(([id, Icon]) => {
              const name = VIEW_NAMES[id], waiting = id === "profiles" ? needs.length : 0
              return (
                <SidebarMenuItem key={id}>
                  <SidebarMenuButton
                    isActive={view === id}
                    className={navRow}
                    aria-label={waiting ? `${name}, ${waiting} ${waiting === 1 ? "needs" : "need"} you` : name}
                    aria-current={view === id ? "page" : undefined}
                    tooltip={name}
                    data-focus-key={`nav:${id}`}
                    onClick={() => (id === "studio" && asking ? actions.openThread(asking) : id === "studio" && state.data?.liveReply !== "tab" && running.length === 1 ? actions.openThread(running[0]) : actions.go(id))}
                  >
                    <Icon />
                    <span className={words}>{name}</span>
                    {id === "studio" && sendMark ? <span className={`ml-auto text-xs font-normal ${words}`}>{sendMark}</span> : null}
                    {waiting ? <span data-testid="needs-count" className="ml-auto grid h-5 min-w-5 place-items-center rounded-full bg-warning-soft px-1.5 text-xs font-semibold text-warning-foreground tabular-nums group-data-[collapsible=icon]:absolute group-data-[collapsible=icon]:top-px group-data-[collapsible=icon]:right-px group-data-[collapsible=icon]:h-[17px] group-data-[collapsible=icon]:min-w-[17px] group-data-[collapsible=icon]:px-1">{waiting}</span> : null}
                  </SidebarMenuButton>
                  {/* The icon rail has no room beside the icon, so the mark sits over the button's corner. */}
                  {id === "studio" && sendMark ? <i role="img" aria-label={sendMark} className="pointer-events-none absolute top-1 right-1 hidden size-2 rounded-full bg-primary group-data-[collapsible=icon]:block" /> : null}
                </SidebarMenuItem>
              )
            })}
          </SidebarMenu>
        </nav>
      </SidebarContent>
      <SidebarFooter className="gap-0.5 px-2.5 pt-2 pb-3 max-[900px]:px-[9px]">
        <SidebarMenu className="gap-0.5">
          {agentsLabel && viewOn(state.data, "settings") ? (
            <SidebarMenuItem>
              <SidebarMenuButton
                aria-label={agentsLabel}
                tooltip={agentsLabel}
                className={`h-auto min-h-9 gap-1.5 rounded-[9px] px-2.5 text-[13px] group-data-[collapsible=icon]:h-auto! group-data-[collapsible=icon]:w-full! group-data-[collapsible=icon]:flex-col group-data-[collapsible=icon]:py-2!${leftOut.length ? " flex-wrap" : ""}`}
                onClick={() => set({ view: "settings", reader: null, confirmPack: "", confirmRestore: false, focusConnections: false, focusAgents: true })}
              >
                {here.slice(0, 4).map((agent) => <HarnessIcon key={agent.id} harness={agent.id} className="size-[18px]!" />)}
                {here.length ? <span className={`ml-0.5 ${words}`}>{here.length} ready{leftOut.length ? "," : ""}</span> : null}
                {/* The icon rail shows no words, so a second mark would only repeat the first. */}
                {leftOut.map(({ says }, index) => (
                  <span key={says} className={`flex basis-full items-center gap-1.5 ${index ? words : "group-data-[collapsible=icon]:basis-auto"}`}>
                    <span className="grid size-[18px] shrink-0 place-items-center"><i aria-hidden="true" className="size-2 rounded-full bg-warning" /></span>
                    <span className={words}>{says}</span>
                  </span>
                ))}
              </SidebarMenuButton>
            </SidebarMenuItem>
          ) : null}
          <SidebarMenuItem>
            <SidebarMenuButton aria-label="Hooks and approvals" tooltip="Hooks and approvals" className={footRow} onClick={() => actions.go("skills", "all", "hooks")}>
              <ShieldCheckIcon /><span className={words}>Hooks and approvals</span>
            </SidebarMenuButton>
          </SidebarMenuItem>
          <SidebarMenuItem>
            <SidebarMenuButton aria-label="Restore agent settings" tooltip="Restore agent settings" className={footRow} data-focus-key="restore-settings" onClick={() => set({ restoreOpen: true })}>
              <RotateCcwIcon /><span className={words}>Restore agent settings</span>
            </SidebarMenuButton>
          </SidebarMenuItem>
        </SidebarMenu>
      </SidebarFooter>
    </Sidebar>
  )
}

export function ViewHead() {
  const { state, actions } = usePanel()
  const view = shownView(state)
  if (view === "profiles") return null
  return (
    <header id="top" className="flex shrink-0 flex-wrap items-center gap-2 px-5 pt-5 pb-3 max-[700px]:px-4">
      <h1 className="mr-auto text-2xl leading-tight font-[650] tracking-tight">{VIEW_NAMES[view]}</h1>
      {view === "studio" && viewOn(state.data, "ask-packdeck") ? (
        <Button variant="outline" className="h-9 px-3.5" title="Ask Packdeck (Ctrl+J)" data-focus-key="ask-packdeck"
          aria-pressed={state.data?.askPanel !== "studio" ? state.askDock : undefined} onClick={actions.toggleAskPackdeck}>
          <MessageSquareIcon data-icon="inline-start" />Ask Packdeck
        </Button>
      ) : null}
      {view === "skills" ? (
        <>
          <Button variant="outline" className="h-9 px-3.5" title="Read the agents' skill folders again" data-focus-key="refresh" disabled={state.busy} onClick={actions.refresh}>
            <RefreshCwIcon data-icon="inline-start" />Refresh
          </Button>
          <Button id="open-add" variant="brand" className="h-9 px-3.5" aria-label="Add link or folder" title="Review a link or local folder" onClick={actions.startAdd}>
            <PlusIcon data-icon="inline-start" />Add
          </Button>
        </>
      ) : null}
    </header>
  )
}
