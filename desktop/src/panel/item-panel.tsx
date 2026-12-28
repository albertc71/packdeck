// The panel beside the list. Whatever a person presses opens here, and the list stays lit and in reach. The frame is part
// of the first script, so the panel stands and Escape closes it while what it holds is still loading.
import * as React from "react"

import { usePanel, type ReaderTarget } from "./panel-state"

type Folds = { open: string[]; toggle: (id: string) => void }
const FoldsContext = React.createContext<Folds>({ open: [], toggle: () => undefined })
export const useFolds = () => React.useContext(FoldsContext)

export const readerId = (reader: ReaderTarget): string =>
  reader.kind === "hook" ? `hook:${reader.hookId}`
  : reader.kind === "agent" ? `agent:${reader.agentId}`
  : reader.kind === "mcp" ? `mcp:${reader.mcpId}`
  : reader.kind === "command" ? `command:${reader.commandId}`
  : reader.kind === "mod" ? `mod:${reader.modId}`
  : JSON.stringify([reader.pack, reader.skill, reader.relativePath, reader.studioKey])

// Escape first belongs to a field that holds text, such as the search box, which clears.
export const holdsText = (target: EventTarget | null) =>
  (target instanceof HTMLTextAreaElement || (target instanceof HTMLInputElement && target.type !== "checkbox")) && target.value !== ""

// `over`: the window is too narrow for both, so the panel lies over the whole list, which is inert meanwhile.
export function ItemPanel({ over, children }: { over: boolean; children: React.ReactNode }) {
  const { state, actions } = usePanel()
  const frame = React.useRef<HTMLElement>(null)
  // Kept while the panel stands, so a person comparing items finds the same parts open on each.
  const [open, setOpen] = React.useState<string[]>([])
  // Home can point straight at a saved key, including when another item's panel is already open.
  React.useLayoutEffect(() => {
    if (state.reader?.kind === "mcp" && state.reader.section === "config") {
      setOpen((now) => now.includes("says") ? now : [...now, "says"])
    }
  }, [state.reader])
  const folds = React.useMemo(() => ({
    open,
    toggle: (id: string) => setOpen((now) => (now.includes(id) ? now.filter((item) => item !== id) : [...now, id])),
  }), [open])
  const id = readerId(state.reader!)
  React.useEffect(() => frame.current?.focus({ preventScroll: true }), [id])
  // A window made narrower takes the keyboard from the list it covers.
  React.useEffect(() => {
    const at = document.activeElement
    if (over && (!at || at === document.body || at.closest("[inert]"))) frame.current?.focus({ preventScroll: true })
  }, [over])

  const close = React.useRef(actions.closeReader)
  close.current = actions.closeReader
  // An update review covers the panel, so Escape is the review's until it closes.
  const covered = React.useRef(false)
  covered.current = Boolean(state.updateReview)
  React.useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || holdsText(event.target) || covered.current) return
      close.current()
    }
    window.addEventListener("keydown", onKeyDown)
    return () => window.removeEventListener("keydown", onKeyDown)
  }, [])

  return (
    <aside
      ref={frame}
      tabIndex={-1}
      aria-labelledby="item-panel-name"
      data-item-panel
      data-over={over ? "" : undefined}
      className={`group/panel flex flex-col bg-muted outline-none duration-160 ease-out animate-in fade-in-0 slide-in-from-right-2.5 ${over ? "absolute inset-0 z-20" : "my-2 mr-2 w-[340px] shrink-0 rounded-lg"}`}
    >
      <FoldsContext.Provider value={folds}>{children}</FoldsContext.Provider>
    </aside>
  )
}
