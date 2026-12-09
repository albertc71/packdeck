// The reply a running Send is writing, shown as plain text, and the Live tab that lists every running Send.
import * as React from "react"

import { Button } from "@/components/ui/button"
import { Spinner } from "@/components/ui/spinner"

import { usePanel, type Sending } from "./panel-state"
import { Note } from "./parts"

// The route's text so far. Plain text only, never rendered as markup, and kept scrolled to its newest line.
export function LiveText({ sending }: { sending: Sending }) {
  const box = React.useRef<HTMLPreElement>(null)
  React.useEffect(() => { if (box.current) box.current.scrollTop = box.current.scrollHeight }, [sending.reply])
  if (!sending.reply && !sending.thinking) return null
  return (
    <div className="flex flex-col gap-1.5">
      {sending.thinking ? (
        <details>
          <summary className="cursor-pointer text-xs text-muted-foreground">Thinking</summary>
          <pre aria-label="Live thinking" className="mt-1.5 max-h-40 overflow-auto rounded-md bg-muted px-3 py-2 font-mono text-[11px] whitespace-pre-wrap">{sending.thinking}</pre>
        </details>
      ) : null}
      {sending.reply ? <pre ref={box} aria-label="Live reply" tabIndex={0} className="max-h-[320px] overflow-auto rounded-md bg-muted px-3 py-2.5 font-mono text-[11px] whitespace-pre-wrap">{sending.reply}</pre> : null}
    </div>
  )
}

// Every Send running now, by draft, with its text as it is written. A Send that ends leaves the tab; its reply stays
// on its thread.
export function Live() {
  const { state, actions } = usePanel()
  const running = Object.entries(state.sending)
  return (
    <div className="min-h-0 flex-1 overflow-auto px-[18px] pt-3.5 pb-5">
      <div className="flex max-w-[760px] flex-col gap-3.5">
        {running.length === 0 ? <Note>No Send is running. A reply shows here while it is written.</Note> : null}
        {running.map(([id, sending]) => (
          <section key={id} aria-label={`Live Send for ${state.drafts.find((d) => d.id === id)?.title || "draft"}`} className="flex flex-col gap-2">
            <div className="flex flex-wrap items-center gap-2.5 text-xs">
              <Spinner className="size-4" />
              <span className="min-w-0 flex-1">
                <b className="font-semibold">{`Sending to ${sending.label}`}</b>
                {` · ${state.drafts.find((d) => d.id === id)?.title || "draft"}`}
              </span>
              <Button variant="outline" size="sm" disabled={sending.cancelling} onClick={() => actions.cancelSend(id)}>Cancel</Button>
              <Button variant="outline" size="sm" onClick={() => actions.openThread(id)}>Open thread</Button>
            </div>
            {sending.reply || sending.thinking ? <LiveText sending={sending} /> : <Note>Waiting for the first words.</Note>}
          </section>
        ))}
      </div>
    </div>
  )
}
