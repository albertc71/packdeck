// The desktop panel: Packdeck's sidebar, top bar, notices and the four screens, built from the design system in src/ui.
import * as React from "react"
import { createRoot } from "react-dom/client"

import { SidebarInset, SidebarProvider } from "@/components/ui/sidebar"
import { TooltipProvider } from "@/components/ui/tooltip"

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
    <SidebarProvider id="app" open={!narrow} aria-busy={state.busy} className="h-svh min-h-0 overflow-hidden">
      <PanelSidebar />
      <SidebarInset className="h-svh min-w-0">
        <TopBar />
        <AddForm />
        <Notices />
        <div id="content" className="flex min-h-0 flex-1 border-t">
          {state.reader ? <Reader /> : state.view === "profiles" ? <Profiles /> : state.view === "library" ? <Library /> : <Settings />}
        </div>
      </SidebarInset>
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
