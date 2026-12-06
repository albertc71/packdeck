// The desktop panel: Packdeck's sidebar, top bar, notices and the four screens, built from the design system in src/ui.
import * as React from "react"
import { createRoot } from "react-dom/client"

import { SidebarProvider } from "@/components/ui/sidebar"
import { TooltipProvider } from "@/components/ui/tooltip"

import { Installed } from "./installed"
import { Library } from "./library"
import { Notices } from "./notices"
import { PanelProvider, usePanel } from "./panel-state"
import { Profiles } from "./profiles"
import { Reader } from "./reader"
import { Settings } from "./settings"
import { AddForm, PanelSidebar, TopBar } from "./shell"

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
        <AddForm />
        <Notices />
        <main id="content" className="flex min-h-0 flex-1 border-t">
          {state.reader ? <Reader /> : state.view === "profiles" ? <Profiles /> : state.view === "installed" ? <Installed /> : state.view === "library" ? <Library /> : <Settings />}
        </main>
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
