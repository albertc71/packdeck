// The frame around the screens: the sidebar, and the heading every screen but Home, a profile's page and the Library takes.
import * as React from "react"

import { HarnessIcon } from "@/components/harness-icons"
import { ActivityIcon, CpuIcon, HouseIcon, LibraryIcon, MessageSquareIcon, RotateCcwIcon, SearchIcon, ShieldCheckIcon, SlidersHorizontalIcon, SparklesIcon } from "@/components/icons"
import { PackdeckBrand } from "@/components/packdeck-brand"
import { Button } from "@/components/ui/button"
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarHeader,
  SidebarMenu,
  SidebarMenuBadge,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarMenuName,
} from "@/components/ui/sidebar"

import { agentReach, nameList } from "./home-model"
import { EDGE } from "./home-parts"
import { harnessCapabilities } from "./hub-shared"
import { count } from "./model"
import { draftSending } from "./live-reply"
import { usePanel, type View, shownView, viewOn } from "./panel-state"

export const windowChrome = navigator.platform.startsWith("Mac") ? "mac" : navigator.platform.startsWith("Win") ? "windows" : undefined
const searchShortcut = windowChrome === "mac" ? "⌘K" : "Ctrl K"

export function WindowDragSurface() {
  const surface = React.useRef<HTMLDivElement>(null)
  React.useLayoutEffect(() => {
    if (windowChrome !== "mac") return
    const app = surface.current?.parentElement
    const rail = app?.querySelector('[data-slot="sidebar-gap"]')
    if (!app || !rail) return
    const measure = () => app.style.setProperty("--window-sidebar-width", `${rail.getBoundingClientRect().width}px`)
    const observer = new ResizeObserver(measure)
    measure()
    observer.observe(rail)
    return () => observer.disconnect()
  }, [])
  return windowChrome ? <div ref={surface} aria-hidden="true" className="window-drag-surface" /> : null
}

export const VIEW_NAMES: Record<View, string> = {
  profiles: "Home",
  skills: "Library",
  loadout: "Loadout",
  studio: "Create",
  live: "Live",
  settings: "Settings",
  plugins: "Plugins",
}

// A name too long for the slim column is said short under its icon, and in full by its tooltip and to a screen reader.
const full = (children: string) => ({ children, hidden: false })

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
      <SidebarHeader className="mt-(--window-titlebar-inset) gap-0 px-2 pt-3.5 pb-0.5 [-webkit-app-region:no-drag]">
        <PackdeckBrand className="mb-3 h-[30px]" />
        {viewOn(state.data, "command-palette") ? (
          <SidebarMenuButton aria-label="Search or ask" tooltip={full(`Search skills, profiles and commands (${searchShortcut})`)} data-focus-key="open-palette" onClick={() => set({ paletteOpen: true })}>
            <SearchIcon /><SidebarMenuName>Search</SidebarMenuName>
          </SidebarMenuButton>
        ) : null}
      </SidebarHeader>
      <SidebarContent className="px-2">
        <nav id="nav" aria-label="Packdeck sections">
          <SidebarMenu className="gap-0.5">
            {!viewOn(state.data, "settings") && !viewOn(state.data, "command-palette") ? (
              <SidebarMenuItem>
                <SidebarMenuButton aria-label="Open Plugins" tooltip="Open Plugins" onClick={() => actions.go("plugins")}>
                  <SlidersHorizontalIcon /><SidebarMenuName>Plugins</SidebarMenuName>
                </SidebarMenuButton>
              </SidebarMenuItem>
            ) : null}
            {sections.map(([id, Icon]) => {
              const name = VIEW_NAMES[id], waiting = id === "profiles" ? needs.length : 0
              return (
                <SidebarMenuItem key={id}>
                  <SidebarMenuButton
                    isActive={view === id}
                    aria-label={waiting ? `${name}, ${waiting} ${waiting === 1 ? "needs" : "need"} you` : name}
                    aria-current={view === id ? "page" : undefined}
                    tooltip={name}
                    data-focus-key={`nav:${id}`}
                    onClick={() => (id === "studio" && asking ? actions.openThread(asking) : id === "studio" && state.data?.liveReply !== "tab" && running.length === 1 ? actions.openThread(running[0]) : actions.go(id))}
                  >
                    <Icon />
                    <SidebarMenuName>{name}</SidebarMenuName>
                    {id === "studio" && sendMark ? <SidebarMenuName className="font-normal text-muted-foreground">{sendMark}</SidebarMenuName> : null}
                  </SidebarMenuButton>
                  {waiting ? <SidebarMenuBadge aria-hidden="true" data-testid="needs-count">{waiting}</SidebarMenuBadge> : null}
                  {/* The icon rail has no room for the words, so the mark sits over the button's corner. */}
                  {id === "studio" && sendMark ? <i role="img" aria-label={sendMark} className="pointer-events-none absolute top-1 right-1 hidden size-2 rounded-full bg-brand mark-dot forced-colors:outline-2 forced-colors:outline-[Canvas] group-data-[collapsible=icon]:block" /> : null}
                </SidebarMenuItem>
              )
            })}
          </SidebarMenu>
        </nav>
      </SidebarContent>
      <SidebarFooter className="px-2 pt-2 pb-3">
        <SidebarMenu className="gap-0.5">
          {leftOut.length && viewOn(state.data, "settings") ? (
            <SidebarMenuItem>
              <SidebarMenuButton
                aria-label={agentsLabel}
                tooltip={full(agentsLabel)}
                onClick={() => set({ view: "settings", reader: null, confirmPack: "", focusConnections: false, focusAgents: true })}
              >
                <span className="relative">
                  <HarnessIcon harness={leftOut[0].those[0].id} className="size-[18px]" />
                  <i aria-hidden="true" className="absolute -top-1 -right-1.5 size-2 rounded-full bg-warning ring-2 ring-sidebar mark-dot forced-colors:outline-2 forced-colors:outline-[Canvas]" />
                </span>
                {leftOut.map(({ says }, index) => <SidebarMenuName key={says} className={`text-center whitespace-normal ${index ? "mt-1" : ""}`}>{says}</SidebarMenuName>)}
              </SidebarMenuButton>
            </SidebarMenuItem>
          ) : null}
          <SidebarMenuItem>
            <SidebarMenuButton aria-label="Hooks and approvals" tooltip={full("Hooks and approvals")} onClick={() => actions.go("skills", "all", "hooks")}>
              <ShieldCheckIcon /><SidebarMenuName>Approvals</SidebarMenuName>
            </SidebarMenuButton>
          </SidebarMenuItem>
          <SidebarMenuItem>
            <SidebarMenuButton aria-label="Restore agent settings" tooltip={full("Restore agent settings")} data-focus-key="restore-settings" onClick={() => set({ restoreOpen: true })}>
              <RotateCcwIcon /><SidebarMenuName>Restore</SidebarMenuName>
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
  if (view === "profiles" || view === "skills" || state.updateReview) return null
  return (
    <header id="top" className={`flex shrink-0 flex-wrap items-start gap-2 pt-[26px] pb-3 max-[900px]:pt-5 ${EDGE}`}>
      <h1 tabIndex={-1} className="mr-auto text-2xl font-semibold tracking-[-.015em] outline-none">{VIEW_NAMES[view]}</h1>
      {view === "studio" && viewOn(state.data, "ask-packdeck") ? (
        <Button variant="outline" title="Ask Packdeck (Ctrl+J)" data-focus-key="ask-packdeck"
          aria-pressed={state.data?.askPanel !== "studio" ? state.askDock : undefined} onClick={actions.toggleAskPackdeck}>
          <MessageSquareIcon data-icon="inline-start" />Ask Packdeck
        </Button>
      ) : null}
    </header>
  )
}
