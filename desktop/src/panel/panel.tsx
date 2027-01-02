// The desktop panel: Packdeck's sidebar, notices and its screens, built from the design system in src/ui.
import * as React from "react"
import { createRoot } from "react-dom/client"

import "@/scroll-bars"
import { SearchIcon } from "@/components/icons"
import { Alert, AlertDescription } from "@/components/ui/alert"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Spinner } from "@/components/ui/spinner"
import { Input } from "@/components/ui/input"
import { SidebarProvider } from "@/components/ui/sidebar"
import { TooltipProvider } from "@/components/ui/tooltip"

import type { PaletteResultsProps } from "./command-palette"
import { Home } from "./home"
import { CreateProfileDialog, RestoreDialog } from "./home-dialogs"
import { useKeyboardBack } from "./home-parts"
import { ItemPanel } from "./item-panel"
import { request } from "./model"
import { Notices } from "./notices"
import { RemovePack } from "./pack-care"
import { acting, PanelProvider, usePanel, shownView, viewOn, type State as PanelState } from "./panel-state"
import { Plugins } from "./plugins"
import { ProfileImpact } from "./profile-impact"
import { Live } from "./live-reply"
import { PanelSidebar, ViewHead, WindowDragSurface, windowChrome } from "./shell"
import { UpdateReviewPage } from "./update-review"
import { Library } from "./library"
import { BottomMessage } from "./undo"
import { SharedSwitchDialog } from "./shared-switch-dialog"
import { SwitchOffAnyway } from "./switch-off-anyway"

declare const INLINE_PANEL: boolean

// React 19 can delay revealing a suspended screen even after its module has loaded.
// A screen whose file cannot load says so and applies `failed`, so nothing stays open unseen.
function onFirstOpen<P extends object>(load: () => Promise<React.ComponentType<P>>, failed: Partial<PanelState> = {}) {
  let loaded: React.ComponentType<P> | undefined
  async function get() {
    loaded ??= await load()
    return loaded
  }
  // The classic script already contains every screen. Its callers can open a form and use it in the same event.
  if (INLINE_PANEL) void get()
  return function Screen({ open = true, ...props }: { open?: boolean } & P) {
    const { set } = usePanel()
    const [Component, setComponent] = React.useState(() => loaded)
    React.useEffect(() => {
      if (open && !Component) get().then(
        (screen) => setComponent(() => screen),
        () => set({ ...failed, error: "Packdeck could not load this screen. Restart Packdeck and try again." }),
      )
    }, [open, Component, set])
    return Component ? <Component {...(props as unknown as P)} /> : null
  }
}

const Studio = onFirstOpen(() => import("./ai-studio").then((m) => m.Studio))
const AddPackReview = onFirstOpen(() => import("./ai-studio").then((m) => m.AddPackReview), { addOpen: false })
const Loadout = onFirstOpen(() => import("./loadout").then((m) => m.Loadout))
const Settings = onFirstOpen(() => import("./settings").then((m) => m.Settings))
const Reader = onFirstOpen(() => import("./reader").then((m) => m.Reader), { reader: null })
const DraftFiles = onFirstOpen(() => import("./draft-files").then((m) => m.DraftFiles), { reader: null })
const TerminalLaunchDialog = onFirstOpen(() => import("./terminal-launch-dialog").then((m) => m.TerminalLaunchDialog), { terminalTarget: null })
const AskDock = onFirstOpen(() => import("./ask-packdeck").then((m) => m.AskDock), { askDock: false })
// Memoized: the results tell the dialog which one is highlighted, and drawing that must not rank them all again.
const PaletteResults = React.memo(onFirstOpen(() => import("./command-palette").then((m) => m.PaletteResults), { paletteOpen: false }))

// The dialog and its input are part of the first script, so the keys typed while the results load stay in the palette.
function PaletteDialog() {
  const { set } = usePanel()
  const [query, setQuery] = React.useState("")
  const [activeIndex, setActiveIndex] = React.useState(0)
  const [active, setActive] = React.useState<string>()
  const input = React.useRef<HTMLInputElement>(null)
  // Enter can follow an arrow before React commits the new highlight.
  const highlighted = React.useRef(0)
  const select = React.useCallback((index: number) => {
    highlighted.current = index
    setActiveIndex(index)
  }, [])
  const keys = React.useRef<PaletteResultsProps["keys"]["current"]>(null)
  const resultsId = React.useId()
  // The input takes the keyboard before the dialog looks where it was, so the dialog would give it to a control used
  // earlier, even over a panel the palette just opened.
  useKeyboardBack()

  return (
    <Dialog open onOpenChange={(open) => set({ paletteOpen: open })}>
      <DialogContent
        finalFocus={false}
        showCloseButton={false}
        aria-label="Command palette"
        className="command-palette top-[12vh] max-w-[560px] translate-y-0 gap-0 overflow-hidden p-0 shadow-2xl sm:max-w-[560px]"
      >
        <DialogTitle className="sr-only">Command palette</DialogTitle>
        <div className="flex items-center gap-2 border-b px-3 py-2.5">
          <SearchIcon className="size-4 shrink-0 text-muted-foreground" />
          <Input
            ref={input}
            autoFocus
            role="combobox"
            aria-expanded="true"
            aria-controls={resultsId}
            aria-activedescendant={active}
            aria-label="Command palette search"
            placeholder="Search skills, hooks, subagents, tool servers, commands, packs, profiles or actions…"
            className="h-7 border-0 bg-transparent px-0 text-sm focus-visible:outline-none"
            value={query}
            onChange={(e) => { setQuery(e.target.value); select(0) }}
            onKeyDown={(e) => keys.current?.(e)}
          />
          <kbd className="rounded border bg-muted px-1.5 py-0.5 font-mono text-xs text-muted-foreground">Esc</kbd>
        </div>
        <PaletteResults id={resultsId} query={query} activeIndex={activeIndex} highlighted={highlighted} select={select} input={input} keys={keys} onActive={setActive} />
      </DialogContent>
    </Dialog>
  )
}

function CommandPalette() {
  const { state, set, actions } = usePanel()
  const on = viewOn(state.data, "command-palette")

  React.useEffect(() => {
    if (!on) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (!(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey || state.confirmOff || state.sharedSwitch || state.terminalTarget) return
      if (event.key.toLowerCase() === "f" && state.view === "skills" && !state.paletteOpen && !state.terminalTarget) {
        const search = document.querySelector<HTMLInputElement>("#skills-search")
        if (search) {
          event.preventDefault()
          const find = () => { search.focus(); search.select() }
          // An item's panel that lies over the list covers the search box too.
          if (search.closest("[inert]")) {
            actions.closeReader()
            setTimeout(find)
          } else find()
        }
      }
      if (event.key.toLowerCase() === "k") {
        event.preventDefault()
        set((s) => ({ paletteOpen: !s.paletteOpen }))
      }
    }
    window.addEventListener("keydown", onKeyDown)
    return () => window.removeEventListener("keydown", onKeyDown)
  }, [set, actions, state.view, state.confirmOff, state.sharedSwitch, state.paletteOpen, state.terminalTarget, on])

  return state.paletteOpen && on ? <PaletteDialog /> : null
}

// Ctrl+J (Command+J on a Mac) opens and closes Ask Packdeck from every view, except while a confirmation is open.
function useAskShortcut() {
  const { state, actions } = usePanel()
  const toggle = React.useRef(actions.toggleAskPackdeck)
  toggle.current = actions.toggleAskPackdeck
  const blocked = Boolean(state.confirmOff || state.sharedSwitch)
  React.useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (!(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey || blocked || event.key.toLowerCase() !== "j") return
      event.preventDefault()
      toggle.current()
    }
    window.addEventListener("keydown", onKeyDown)
    return () => window.removeEventListener("keydown", onKeyDown)
  }, [blocked])
}

// A window near its 760 px minimum shrinks the sidebar to its icon rail, and an item's panel lies over the list.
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
function ConfirmOff({ what }: { what: "skills" | "profiles" }) {
  const { state, set, run, actions } = usePanel()
  const skills = what === "skills"
  const cancel = () => set({ confirmOff: null })
  const confirm = () => {
    cancel()
    void run(
      () => skills ? request("packdeck.pack.allOff") : request("packdeck.profile.allOff").catch(actions.refreshAfterSwitchRefusal),
      skills ? "Turning off all skills" : "Turning off all profiles",
    )
  }
  return (
    <Dialog open onOpenChange={(open) => { if (!open) cancel() }}>
      <DialogContent showCloseButton={false}>
        <DialogHeader>
          <DialogTitle className="font-semibold">Turn off all {what}?</DialogTitle>
          <DialogDescription>
            {skills
              ? "This affects every switchable skill in your packs and installed folders, including skills hidden by filters. System skills stay on."
              : "This turns off every active profile. You can turn them back on later with the same packs and skills."}
          </DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button variant="outline" onClick={cancel}>Cancel</Button>
          <Button variant="destructive" disabled={state.busy} onClick={confirm}>Turn off {what}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

function Panel() {
  const { state, set } = usePanel()
  const narrow = useNarrow()
  const shown = shownView(state)
  useAskShortcut()
  const draft = Boolean(state.reader && "draft" in state.reader && state.reader.draft)
  const item = Boolean(state.data && state.reader && !draft)
  const docked = state.askDock && state.data?.askPanel !== "studio" && viewOn(state.data, "ask-packdeck")
  return (
    <SidebarProvider id="app" data-window-chrome={windowChrome} open={!narrow} keyboardShortcut={false} aria-busy={state.busy || state.readerRefreshing} className="relative h-svh min-h-0 overflow-hidden bg-sidebar">
      <WindowDragSurface />
      <PanelSidebar />
      {/* Not SidebarInset, which is a main element: a view's heading is the page's banner and only the screen is its main
          content. */}
      <div data-testid="sheet" className="relative mt-[calc(var(--window-sheet-inset)+var(--spacing)*2)] mr-2 mb-2 flex w-full min-w-0 flex-1 flex-col overflow-hidden rounded-xl bg-background ring-1 ring-border">
        <ViewHead />
        <Notices />
        <div className="relative flex min-h-0 flex-1">
          <main id="content" inert={item && narrow && !state.updateReview} className="flex min-h-0 min-w-0 flex-1">
            {state.busy && !state.data ? (
              <div className="m-auto flex items-center gap-2 text-sm text-muted-foreground"><Spinner />Loading library…</div>
            ) : state.updateReview ? <UpdateReviewPage pending={state.updateReview} />
            : shown === "profiles" ? <Home /> : shown === "skills" ? <Library /> : shown === "loadout" ? <Loadout /> : shown === "studio" ? <Studio /> : shown === "live" ? <Live /> : shown === "plugins" ? <Plugins /> : <Settings />}
          </main>
          {/* One panel stands beside the screen at a time: the open item, or Ask Packdeck. A failed check takes both away
              with the last library, as nothing fresh says what they show is still so. */}
          {/* A review takes the screen alone. The open item stays mounted beside it, out of sight, so Not now returns
              the keyboard to the button that asked. */}
          <div className={state.updateReview ? "hidden" : "contents"}>
            {item ? <ItemPanel over={narrow}><Reader /></ItemPanel> : docked && state.data ? <AskDock /> : null}
          </div>
        </div>
        {state.terminalTarget ? <TerminalLaunchDialog target={state.terminalTarget} /> : null}
        <CommandPalette />
        {state.addOpen ? <Dialog open onOpenChange={(open) => { if (!open && !acting(state)) set({ addOpen: false, addThread: "" }) }}>
          <DialogContent className="flex max-h-[90vh] max-w-[760px] flex-col overflow-auto">
            <DialogHeader><DialogTitle>Add pack</DialogTitle><DialogDescription>Review a link or folder before saving it to your library.</DialogDescription></DialogHeader>
            {state.error ? <Alert variant="destructive"><AlertDescription>{state.error}</AlertDescription></Alert> : null}
            <AddPackReview />
          </DialogContent>
        </Dialog> : null}
        {/* After Add pack, which can open a draft's files over itself. */}
        {draft ? <DraftFiles /> : null}
        {state.confirmPack ? <RemovePack /> : null}
        {typeof state.confirmOff === "string" ? <ConfirmOff what={state.confirmOff} /> : state.confirmOff ? <SwitchOffAnyway skill={state.confirmOff} /> : null}
        {state.sharedSwitch ? <SharedSwitchDialog confirm={state.sharedSwitch} /> : null}
        {state.profileImpact ? <ProfileImpact /> : null}
        {state.create ? <CreateProfileDialog /> : null}
        {state.restoreOpen ? <RestoreDialog /> : null}
        <BottomMessage />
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
