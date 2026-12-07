// The desktop panel: Packdeck's sidebar, top bar, notices and its screens, built from the design system in src/ui.
import * as React from "react"
import { createRoot } from "react-dom/client"

import { SidebarProvider } from "@/components/ui/sidebar"
import { TooltipProvider } from "@/components/ui/tooltip"

import { CommandPalette } from "./command-palette"
import { Notices } from "./notices"
import { PanelProvider, usePanel } from "./panel-state"
import { Profiles } from "./profiles"
import { Reader } from "./reader"
import { Settings } from "./settings"
import { PanelSidebar, TopBar } from "./shell"
import { Studio } from "./ai-studio"
import { Skills } from "./skills"

// A window near its 760 px minimum keeps both panes and shrinks the sidebar to its icon rail.
const NARROW = "(max-width: 900px)"
function useNarrow() {
  const query = React.useMemo(() => (typeof matchMedia === "function" ? matchMedia(NARROW) : null), [])
  const [narrow, setNarrow] = React.useState(query?.matches ?? false)
  React.useEffect(() => {
    if (!query) return
    const change = () => setNarrow(query.matches)
    query.addEventListener("change", change)
    return () => query.removeEventListener("change", change)
  }, [query])
  return narrow
}

function ZoomHud() {
  const [zoom, setZoom] = React.useState<number | null>(null)
  const timer = React.useRef<ReturnType<typeof setTimeout> | null>(null)
  React.useEffect(() => {
    const bridge = window.packdeckZoom
    if (!bridge) return
    return bridge.onChange((factor) => {
      setZoom(factor)
      if (timer.current) clearTimeout(timer.current)
      timer.current = setTimeout(() => setZoom(null), 1500)
    })
  }, [])
  React.useEffect(() => () => { if (timer.current) clearTimeout(timer.current) }, [])
  if (zoom === null) return null
  return (
    <div
      role="status"
      aria-live="polite"
      data-testid="zoom-hud"
      className="pointer-events-none fixed right-4 bottom-4 z-50 rounded-full border bg-popover px-3 py-1 font-mono text-xs font-medium text-popover-foreground shadow-md"
    >
      {`${Math.round(zoom * 100)}%`}
    </div>
  )
}

function Panel() {
  const { state } = usePanel()
  const narrow = useNarrow()
  return (
    <SidebarProvider id="app" open={!narrow} keyboardShortcut={false} aria-busy={state.busy} className="h-svh min-h-0 overflow-hidden">
      <PanelSidebar />
      {/* Not SidebarInset, which is a main element: the top bar is the page's banner and only the screen is its main
          content, as in the hand-built panel. */}
      <div className="relative flex h-svh w-full min-w-0 flex-1 flex-col bg-background">
        <TopBar />
        <Notices />
        <main id="content" className="flex min-h-0 flex-1 border-t">
          {state.view === "profiles" ? <Profiles /> : state.view === "skills" ? <Skills /> : state.view === "studio" ? <Studio /> : <Settings />}
        </main>
        <Reader />
        <CommandPalette />
        <ZoomHud />
      </div>
    </SidebarProvider>
  )
}

createRoot(document.getElementById("root")!).render(
  <TooltipProvider>
    <PanelProvider>
      <Panel />
    </PanelProvider>
  </TooltipProvider>
)
