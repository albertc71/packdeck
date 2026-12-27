// What a Send shows while it runs and in its menu; shared by Create's Send card (and Live tab), Ask, Ask Packdeck
// and the Library Organizer.
import * as React from "react"

import { Button } from "@/components/ui/button"
import { Spinner } from "@/components/ui/spinner"

import { usePanel, type Sending } from "./panel-state"
import type { MenuRoute } from "./send-rule"

// A Send menu row's state: ready routes name their model, and the last one used says so; the rest say why they
// cannot be picked.
export function menuState(r: MenuRoute): string {
  if (r.status === "off") return "Off: see AI connections in Settings"
  if (r.status === "not offered") return "Not offered for this request"
  return [r.last ? "Ready, used last" : "Ready", r.model ?? `${r.label} chooses the model`].join(" · ")
}

const STAGES: Record<NonNullable<Sending["stage"]> | "writing", string> = {
  starting: "Checking the route and sign-in",
  waiting: "Request sent, waiting for the reply",
  writing: "Writing the reply",
  checking: "Checking the reply as a pasted one would be",
}

// A running Send: where it went, the model, how long it has run and the stage the engine reports.
export function SendProgress({ sending, onCancel, children }: { sending: Sending; onCancel: () => void; children?: React.ReactNode }) {
  const { state: { revealSend }, keep } = usePanel()
  const progress = React.useRef<HTMLDivElement>(null)
  // The thread loads after navigation. Reveal its Send once, leaving room below for the question or live text,
  // without focusing a choice or pulling the reader back on subsequent status updates. scroll-mt-3.5 matches the
  // pane's top padding and keeps the top edge clear when scrollTop rounds a fractional offset to whole pixels.
  React.useLayoutEffect(() => {
    if (revealSend !== sending.send) return
    progress.current?.scrollIntoView?.({ block: "start", inline: "nearest" })
    keep({ revealSend: undefined })
  }, [revealSend, sending.send, keep])
  const [now, setNow] = React.useState(Date.now())
  React.useEffect(() => { const timer = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(timer) }, [])
  const seconds = Math.max(0, Math.floor((now - sending.startedAt) / 1000))
  return (
    <div ref={progress} role="status" aria-label="Send progress" className="flex scroll-mt-3.5 flex-wrap items-center gap-2.5 rounded-md bg-muted px-3 py-2 text-xs">
      <Spinner className="size-4" />
      <span className="min-w-0 flex-1">
        <b className="font-semibold">{`Sending to ${sending.label}`}</b>
        {` · ${sending.model ?? `${sending.label} chooses the model`} · ${seconds} s · ${sending.cancelling ? "Cancelling…" : sending.permission ? "Waiting for your answer" : STAGES[sending.stage === "waiting" && (sending.reply || sending.thinking) ? "writing" : sending.stage ?? "starting"]}`}
      </span>
      <Button variant="outline" size="sm" data-focus-key="cancel-send" disabled={sending.cancelling} onClick={onCancel}>Cancel</Button>
      {children}
    </div>
  )
}
