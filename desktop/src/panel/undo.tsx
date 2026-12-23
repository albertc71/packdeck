// What the panel says at the bottom of the window: the action still running, then what a switch did, with its Undo.
import * as React from "react"

import { Button } from "@/components/ui/button"

import { UNDO_MS, usePanel } from "./panel-state"

const pill = "pointer-events-auto flex max-w-full items-center gap-3 rounded-xl bg-[#18181b] py-2.5 pr-2.5 pl-[18px] text-sm font-medium text-[#fafafa] shadow-lg dark:bg-[#ededef] dark:text-[#18181b]"

export function BottomMessage() {
  const { state } = usePanel()
  return (
    <div className="pointer-events-none absolute inset-x-4 bottom-[calc(var(--bottom-bar,0px)+20px)] z-30 flex justify-center">
      {state.busy && state.data && state.activity ? (
        <div role="status" data-testid="activity-status" title={state.unchecked ? "This is your library as you last saw it. Switches unlock once Packdeck has checked the files." : undefined}
          className={`${pill} pr-[18px]`}><span className="min-w-0 truncate">{state.unchecked ? "Checking…" : state.activity}</span></div>
      ) : state.undo && !state.reader ? <UndoMessage /> : null}
    </div>
  )
}

// An open skill panel keeps the pointer and the keyboard inside it, so the message is drawn there while one is open.
// It comes last in the panel: a panel gives its first control the focus, and focus holds the message open.
export function PanelMessage() {
  const { state } = usePanel()
  if (state.busy || !state.undo) return null
  return <div className="pointer-events-none absolute inset-x-4 bottom-5 z-30 flex justify-center"><UndoMessage /></div>
}

function UndoMessage() {
  const { state, set, actions } = usePanel()
  const undo = state.undo!
  // A pointer over it or the keyboard inside it holds it open, so Undo does not leave while it is being reached.
  const [held, setHeld] = React.useState(false)
  React.useEffect(() => {
    if (held) return
    const timer = setTimeout(() => set((now) => (now.undo === undo ? { undo: null } : {})), Math.max(0, undo.until! - Date.now()))
    return () => clearTimeout(timer)
  }, [undo, held, set])
  const release = () => {
    setHeld(false)
    set((now) => (now.undo === undo ? { undo: { ...undo, until: Date.now() + UNDO_MS } } : {}))
  }
  return (
    <div role="status" data-testid="undo-message" className={`${pill} ${undo.back ? "" : "pr-[18px]"}`}
      onPointerEnter={() => setHeld(true)} onPointerLeave={release}
      onFocus={() => setHeld(true)} onBlur={release}>
      <span className="min-w-0 [overflow-wrap:anywhere]">{undo.text}</span>
      {undo.back ? <Button variant="ghost" className="h-[30px] rounded-lg bg-white/15 px-3 text-[13px] font-semibold text-current hover:bg-white/25 hover:text-current dark:bg-black/10 dark:hover:bg-black/15" data-focus-key="undo" onClick={actions.undoLast}>Undo</Button> : null}
    </div>
  )
}
