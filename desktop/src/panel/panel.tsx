// The desktop panel: Packdeck's sidebar, top bar, notices and its screens, built from the design system in src/ui.
import * as React from "react"
import { createRoot } from "react-dom/client"

import { SearchIcon } from "@/components/icons"
import { Alert, AlertDescription } from "@/components/ui/alert"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Spinner } from "@/components/ui/spinner"
import { Input } from "@/components/ui/input"
import { SidebarProvider } from "@/components/ui/sidebar"
import { TooltipProvider } from "@/components/ui/tooltip"

import type { PaletteResultsProps } from "./command-palette"
import { count, isWholePackMember, request } from "./model"
import { Notices } from "./notices"
import { markProfileImpactSeen, PanelProvider, usePanel, shownView, viewOn, type State as PanelState } from "./panel-state"
import { Plugins } from "./plugins"
import { Profiles } from "./profiles"
import { Live } from "./live-reply"
import { PanelSidebar, TopBar } from "./shell"
import { Skills } from "./skills"
import { useFreshCheck } from "./set-checks"
import { SwitchOffAnyway } from "./switch-off-anyway"

declare const INLINE_PANEL: boolean

// React 19 can delay revealing a suspended screen even after its module has loaded.
// A screen whose file cannot load says so and applies `failed`, so nothing stays open unseen.
function onFirstOpen<P extends object>(load: () => Promise<React.ComponentType<P>>, failed: Partial<PanelState> = {}, Pending?: React.ComponentType) {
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
    if (Component) return <Component {...(props as unknown as P)} />
    return open && Pending ? <Pending /> : null
  }
}

// The reader's dialog answers Escape itself once loaded. Until then this does, unless a newer dialog took the key.
function ReaderPending() {
  const { actions } = usePanel()
  React.useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => { if (event.key === "Escape" && !event.defaultPrevented) actions.closeReader() }
    window.addEventListener("keydown", onKeyDown)
    return () => window.removeEventListener("keydown", onKeyDown)
  }, [actions])
  return null
}

const Studio = onFirstOpen(() => import("./ai-studio").then((m) => m.Studio))
const AddPackReview = onFirstOpen(() => import("./ai-studio").then((m) => m.AddPackReview), { addOpen: false })
const Loadout = onFirstOpen(() => import("./loadout").then((m) => m.Loadout))
const Settings = onFirstOpen(() => import("./settings").then((m) => m.Settings))
const Reader = onFirstOpen(() => import("./reader").then((m) => m.Reader), { reader: null }, ReaderPending)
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

  return (
    <Dialog open onOpenChange={(open) => set({ paletteOpen: open })}>
      {/* Software rendering would blur the whole window again on each keystroke. */}
      <DialogContent
        showCloseButton={false}
        overlayClassName="supports-backdrop-filter:backdrop-blur-none"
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
            placeholder="Search skills, hooks, subagents, MCP servers, commands, packs, profiles or actions…"
            className="h-7 border-0 bg-transparent px-0 text-sm shadow-none focus-visible:ring-0"
            value={query}
            onChange={(e) => { setQuery(e.target.value); select(0) }}
            onKeyDown={(e) => keys.current?.(e)}
          />
          <kbd className="rounded border bg-muted px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">Esc</kbd>
        </div>
        <PaletteResults id={resultsId} query={query} activeIndex={activeIndex} highlighted={highlighted} select={select} input={input} keys={keys} onActive={setActive} />
      </DialogContent>
    </Dialog>
  )
}

function CommandPalette() {
  const { state, set } = usePanel()
  const on = viewOn(state.data, "command-palette")

  React.useEffect(() => {
    if (!on) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (!(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey || state.confirmOff || state.terminalTarget) return
      if (event.key.toLowerCase() === "f" && state.view === "skills" && !state.reader && !state.paletteOpen && !state.terminalTarget) {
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
  }, [set, state.view, state.confirmOff, state.reader, state.paletteOpen, state.terminalTarget, on])

  return state.paletteOpen && on ? <PaletteDialog /> : null
}

// Ctrl+J (Command+J on a Mac) opens and closes Ask Packdeck from every view, except while a confirmation is open.
function useAskShortcut() {
  const { state, actions } = usePanel()
  const toggle = React.useRef(actions.toggleAskPackdeck)
  toggle.current = actions.toggleAskPackdeck
  const blocked = Boolean(state.confirmOff)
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

function ProfileImpact() {
  const { state, set, run, memberSkills, clashes, parts } = usePanel()
  const impact = state.profileImpact!
  const profile = state.data?.profiles.find((item) => item.name === impact.name)
  const others = impact.exclusive ? (state.data?.profiles ?? []).filter((item) => item.name !== impact.name && item.on) : []
  const change = {
    operations: [
      ...others.map((item) => ({ op: "switch" as const, id: `profile:${item.name}`, enabled: false })),
      { op: "switch" as const, id: `profile:${impact.name}`, enabled: impact.enabled },
    ],
  }
  const { fresh, checking, checkError } = useFreshCheck(true, "packdeck.plugins.check", { set: change, profile: impact.name })
  const profileClashes = impact.exclusive ? [] : clashes.filter((clash) => clash.profiles.includes(impact.name))
  const wholePacks = new Set(profile?.members.filter(isWholePackMember).map((member) => member.packId) ?? [])
  const profileParts = parts.filter((part) => (part.packId && wholePacks.has(part.packId)) || profile?.members.some((member) => (member.kind === "hook" || member.kind === "mcp") && member.memberId === part.id))
  const needApproval = profileParts.filter((part) => part.status === "needs-yes" || part.status === "changed").length
  const refusedParts = profileParts.filter((part) => part.status === "refused").length
  // Not the page's error, which can be older than this preview or come from another action.
  const [refused, setRefused] = React.useState<{ impact: typeof impact; reason: string } | null>(null)
  const cancel = () => set({ profileImpact: null })
  return <Dialog open onOpenChange={(open) => { if (!open && !state.busy) cancel() }}>
    <DialogContent className="max-h-[90vh] overflow-y-auto">
      <DialogHeader>
        <DialogTitle>{impact.exclusive && others.length ? `Switch to ${impact.name} only?` : `${impact.enabled ? "Turn on" : "Turn off"} ${impact.name}?`}</DialogTitle>
        <DialogDescription>{impact.exclusive && others.length ? `Turns off ${others.map((item) => item.name).join(", ")} and turns on ${impact.name}. Read-only preview. Nothing is written until you press Confirm switch.` : "Read-only preview. Nothing is written until you press Confirm switch."}</DialogDescription>
      </DialogHeader>
      {/* In the preview, as it covers the notice line and Confirm switch clears that line. */}
      {impact.notes?.length ? <Alert><AlertDescription className="whitespace-pre-wrap [overflow-wrap:anywhere]">{impact.notes.join("\n")}</AlertDescription></Alert> : null}
      <div className="space-y-2 text-sm">
        <p>{profile ? `${count(memberSkills(profile).length, "skill")} and ${count(profile.members.filter((member) => member.kind && member.kind !== "skill").length, "other item")} in this profile.` : "This profile is no longer available."}</p>
        {profileClashes.length ? <p className="text-warning-foreground">{`${count(profileClashes.length, "active clash")} with another turned-on profile: ${profileClashes.map((c) => c.name).join(", ")}.`}</p> : null}
        {needApproval || refusedParts ? <p className="text-warning-foreground">{[needApproval ? `${count(needApproval, "executable part")} still need exact-byte approval` : "", refusedParts ? `${count(refusedParts, "part")} refused` : ""].filter(Boolean).join(" · ")}.</p> : null}
        <p>Detected agents may need a new session. Existing approvals remain subject to their exact-byte checks, and Undo or Restore agent settings can reverse this change.</p>
        {fresh?.destinations?.flatMap((destination) => destination.agents).length ? <p>Agents: {[...new Set(fresh.destinations.flatMap((destination) => destination.agents))].map((id) => state.data?.agents?.find((agent) => agent.id === id)?.display ?? id).join(", ")}</p> : null}
        {fresh?.destinations?.flatMap((destination) => destination.files).length ? <details><summary>Settings files checked</summary><ul className="list-disc break-all pl-5">{[...new Set(fresh.destinations.flatMap((destination) => destination.files))].map((file) => <li key={file}>{file}</li>)}</ul></details> : null}
        {checking ? <p role="status">Checking impact…</p> : checkError ? <p role="alert">{checkError}</p> : fresh?.refusals.length ? <p role="alert">{fresh.refusals.map((refusal) => refusal.text).join("; ")}</p> : <ul className="list-disc pl-5">{fresh?.steps.map((step, index) => <li key={index}>{step.text}</li>)}</ul>}
      </div>
      {refused?.impact === impact ? <Alert variant="destructive"><AlertDescription className="whitespace-pre-wrap [overflow-wrap:anywhere]">{refused.reason}</AlertDescription></Alert> : null}
      <DialogFooter>
        <Button variant="outline" onClick={cancel}>Cancel</Button>
        <Button variant="brand" disabled={!profile || state.busy || checking || !fresh?.ok || !fresh.digest} onClick={() => void run(async () => {
          setRefused(null)
          const result = await request("packdeck.plugins.apply", { set: fresh!.prepared ?? change, digest: fresh!.digest }).catch((error: unknown) => {
            setRefused({ impact, reason: (error as Error)?.message || String(error) })
            throw error
          })
          markProfileImpactSeen(impact.name, profile)
          // The switch itself is done. Without this record the tray only shows the preview once more.
          if (fresh!.scope) await request("packdeck.profile.previewed", { name: impact.name, scope: fresh!.scope }).catch(() => undefined)
          set({ profileImpact: null })
          return result
        }, `Switching ${impact.name}`)}>Confirm switch</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>
}

// All entry points, including command palette actions, confirm the same library-wide scope.
function ConfirmOff({ what }: { what: "skills" | "profiles" }) {
  const { state, set, run } = usePanel()
  const skills = what === "skills"
  const cancel = () => set({ confirmOff: null })
  const confirm = () => {
    cancel()
    void run(
      () => request(skills ? "packdeck.pack.allOff" : "packdeck.profile.allOff"),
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
  const docked = state.askDock && state.data?.askPanel !== "studio" && viewOn(state.data, "ask-packdeck")
  return (
    <SidebarProvider id="app" open={!narrow} keyboardShortcut={false} aria-busy={state.busy || state.readerRefreshing} className="h-svh min-h-0 overflow-hidden">
      <PanelSidebar />
      {/* Not SidebarInset, which is a main element: the top bar is the page's banner and only the screen is its main
          content, as in the hand-built panel. */}
      <div className="relative flex h-svh w-full min-w-0 flex-1 flex-col bg-background">
        <TopBar />
        <Notices />
        <div className="relative flex min-h-0 flex-1 border-t">
          <main id="content" className="flex min-h-0 min-w-0 flex-1">
            {state.busy && !state.data ? (
              <div className="m-auto flex items-center gap-2 text-sm text-muted-foreground"><Spinner />Loading library…</div>
            ) : shown === "profiles" ? <Profiles /> : shown === "skills" ? <Skills /> : shown === "loadout" ? <Loadout /> : shown === "studio" ? <Studio /> : shown === "live" ? <Live /> : shown === "plugins" ? <Plugins /> : <Settings />}
          </main>
          {docked && state.data ? <AskDock /> : null}
        </div>
        <Reader open={!!state.reader} />
        {/* Nested inside Reader's Dialog while the Inspector is open so Base UI transfers focus and Escape cleanly. */}
        {state.terminalTarget && !state.reader ? <TerminalLaunchDialog target={state.terminalTarget} /> : null}
        <CommandPalette />
        {state.addOpen ? <Dialog open onOpenChange={(open) => { if (!open && !state.busy) set({ addOpen: false, addThread: "" }) }}>
          <DialogContent className="flex max-h-[90vh] max-w-[760px] flex-col overflow-auto">
            <DialogHeader><DialogTitle>Add pack</DialogTitle><DialogDescription>Review a link or folder before saving it to your library.</DialogDescription></DialogHeader>
            {state.error ? <Alert variant="destructive"><AlertDescription>{state.error}</AlertDescription></Alert> : null}
            <AddPackReview />
          </DialogContent>
        </Dialog> : null}
        {typeof state.confirmOff === "string" ? <ConfirmOff what={state.confirmOff} /> : state.confirmOff && !state.reader ? <SwitchOffAnyway skill={state.confirmOff} /> : null}
        {state.profileImpact ? <ProfileImpact /> : null}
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
