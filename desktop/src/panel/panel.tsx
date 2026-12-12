// The desktop panel: Packdeck's sidebar, top bar, notices and its screens, built from the design system in src/ui.
import * as React from "react"
import { createRoot } from "react-dom/client"

import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Spinner } from "@/components/ui/spinner"
import { SidebarProvider } from "@/components/ui/sidebar"
import { TooltipProvider } from "@/components/ui/tooltip"

import { request } from "./model"
import { Notices } from "./notices"
import { PanelProvider, usePanel, shownView, viewOn } from "./panel-state"
import { Plugins } from "./plugins"
import { Profiles } from "./profiles"
import { PanelSidebar, TopBar } from "./shell"
import { Skills } from "./skills"

declare const INLINE_PANEL: boolean

// React 19 can delay revealing a suspended screen even after its module has loaded.
function onFirstOpen(load: () => Promise<React.ComponentType>) {
  let loaded: React.ComponentType | undefined
  async function get() {
    loaded ??= await load()
    return loaded
  }
  // The classic script already contains every screen. Its callers can open a form and use it in the same event.
  if (INLINE_PANEL) void get()
  return function Screen({ open = true }: { open?: boolean }) {
    const [Component, setComponent] = React.useState(() => loaded)
    React.useEffect(() => {
      if (open && !Component) void get().then((screen) => setComponent(() => screen))
    }, [open, Component])
    return Component ? <Component /> : null
  }
}

const Studio = onFirstOpen(() => import("./ai-studio").then((m) => m.Studio))
const Settings = onFirstOpen(() => import("./settings").then((m) => m.Settings))
const Reader = onFirstOpen(() => import("./reader").then((m) => m.Reader))
const CommandPaletteDialog = onFirstOpen(() => import("./command-palette").then((m) => m.CommandPaletteDialog))

function CommandPalette() {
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

  return state.paletteOpen && on ? <CommandPaletteDialog /> : null
}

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

// All entry points, including command palette actions, confirm the same library-wide scope.
function ConfirmOff() {
  const { state, set, run } = usePanel()
  const skills = state.confirmOff === "skills"
  const cancel = () => set({ confirmOff: null })
  const confirm = () => {
    cancel()
    void run(() => request(skills ? "packdeck.pack.allOff" : "packdeck.profile.allOff"))
  }
  return (
    <Dialog open onOpenChange={(open) => { if (!open) cancel() }}>
      <DialogContent showCloseButton={false}>
        <DialogHeader>
          <DialogTitle className="font-semibold">Turn off all {state.confirmOff}?</DialogTitle>
          <DialogDescription>
            {skills
              ? "This affects every switchable skill in your packs and installed folders, including skills hidden by filters. System skills stay on."
              : "This turns off every active profile. You can turn them back on later with the same packs and skills."}
          </DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button variant="outline" onClick={cancel}>Cancel</Button>
          <Button variant="destructive" disabled={state.busy} onClick={confirm}>Turn off {state.confirmOff}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

function Panel() {
  const { state } = usePanel()
  const narrow = useNarrow()
  const shown = shownView(state)
  return (
    <SidebarProvider id="app" open={!narrow} keyboardShortcut={false} aria-busy={state.busy} className="h-svh min-h-0 overflow-hidden">
      <PanelSidebar />
      {/* Not SidebarInset, which is a main element: the top bar is the page's banner and only the screen is its main
          content, as in the hand-built panel. */}
      <div className="relative flex h-svh w-full min-w-0 flex-1 flex-col bg-background">
        <TopBar />
        <Notices />
        <main id="content" className="flex min-h-0 flex-1 border-t">
          {state.busy && !state.data ? (
            <div className="m-auto flex items-center gap-2 text-sm text-muted-foreground"><Spinner />Loading library…</div>
          ) : shown === "profiles" ? <Profiles /> : shown === "skills" ? <Skills /> : shown === "studio" ? <Studio /> : shown === "plugins" ? <Plugins /> : <Settings />}
        </main>
        <Reader open={!!state.reader} />
        <CommandPalette />
        {state.confirmOff ? <ConfirmOff /> : null}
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
