// The card a Send shows while it runs and after it ends, in the thread under the request it sent or in the Live tab,
// and the Live tab that lists every running Send.
import * as React from "react"

import { Button } from "@/components/ui/button"
import { Spinner } from "@/components/ui/spinner"

import { liveFiles } from "./live-files"
import { usePanel, type Sending } from "./panel-state"
import { Note } from "./parts"

const STAGES: Record<NonNullable<Sending["stage"]> | "writing", string> = {
  starting: "Checking the route and sign-in",
  waiting: "Request sent, waiting for the reply",
  writing: "Writing the reply",
  checking: "Checking the reply as a pasted one would be",
}

const NEAR_END = 24
const bytes = (n: number) => (n < 1024 ? `${n} bytes` : `${(n / 1024).toFixed(1)} KB`)

// Text that follows its newest line until the person scrolls up, then holds where they are and offers a way back.
// Given several pieces it shows the newest; once held it keeps the piece the person was reading, even as a newer one
// starts, until they jump to the latest.
function Follow({ pieces, className }: { pieces: Array<{ label: string; text: string }>; className: string }) {
  const box = React.useRef<HTMLPreElement>(null)
  const [held, setHeld] = React.useState<number | null>(null)
  const index = held !== null && held < pieces.length ? held : pieces.length - 1
  const piece = pieces[index]
  React.useEffect(() => {
    const el = box.current
    if (el && held === null) el.scrollTop = el.scrollHeight
  }, [piece.text, index, held])
  const onScroll = () => {
    const el = box.current
    if (!el) return
    const atEnd = el.scrollHeight - el.scrollTop - el.clientHeight <= NEAR_END
    setHeld(atEnd && index === pieces.length - 1 ? null : atEnd ? held : index)
  }
  const jump = () => {
    setHeld(null)
    const el = box.current
    if (el) el.scrollTop = el.scrollHeight
  }
  return (
    <div className="relative">
      <pre ref={box} aria-label={piece.label} tabIndex={0} onScroll={onScroll} className={className}>{piece.text}</pre>
      {held !== null ? <Button variant="outline" size="sm" className="absolute right-3 bottom-2" onClick={jump}>Jump to latest</Button> : null}
    </div>
  )
}

const TEXT_BOX = "max-h-[320px] overflow-auto rounded-md bg-muted px-3 py-2.5 font-mono text-[11px] whitespace-pre-wrap"

// A build reply lists its files as they are written; the Raw reply switch shows the reply as received instead. Mix,
// fix and review replies are shown as received. Plain text only, never markup.
function LiveText({ sending }: { sending: Sending }) {
  const [raw, setRaw] = React.useState(false)
  if (!sending.reply && !sending.thinking) return null
  const files = sending.kind === "build" && sending.reply ? liveFiles(sending.reply) : null
  const listed = files !== null && files.length > 0 && !raw
  return (
    <div className="flex flex-col gap-1.5">
      {sending.thinking ? (
        <details>
          <summary className="cursor-pointer text-xs text-muted-foreground">Thinking</summary>
          <pre aria-label="Live thinking" className="mt-1.5 max-h-40 overflow-auto rounded-md bg-muted px-3 py-2 font-mono text-[11px] whitespace-pre-wrap">{sending.thinking}</pre>
        </details>
      ) : null}
      {files !== null && files.length > 0 ? (
        <label className="flex items-center gap-1.5 text-xs">
          <input type="checkbox" checked={raw} onChange={(e) => setRaw(e.target.checked)} />
          Raw reply
        </label>
      ) : null}
      {listed ? (
        <>
          <ul aria-label="Files in the reply" className="flex flex-col gap-1 text-xs">
            {files!.map((file, index) => (
              <li key={index} className="flex flex-wrap gap-x-2">
                <span className="font-mono [overflow-wrap:anywhere]">{file.path}</span>
                <span className="text-muted-foreground">{`${bytes(file.bytes)} so far · ${file.done ? "done" : "writing"}`}</span>
              </li>
            ))}
          </ul>
          <Follow pieces={files!.map((file) => ({ label: `Live text of ${file.path}`, text: file.text }))} className={TEXT_BOX} />
        </>
      ) : sending.reply ? <Follow pieces={[{ label: "Live reply", text: sending.reply }]} className={TEXT_BOX} /> : null}
    </div>
  )
}

// A running Send: where it went, the model, how long it has run and the stage the engine reports.
function Progress({ sending, onCancel, children }: { sending: Sending; onCancel: () => void; children?: React.ReactNode }) {
  const [now, setNow] = React.useState(Date.now())
  React.useEffect(() => { const timer = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(timer) }, [])
  const seconds = Math.max(0, Math.floor((now - sending.startedAt) / 1000))
  return (
    <div role="status" aria-label="Send progress" className="flex flex-wrap items-center gap-2.5 rounded-md bg-muted px-3 py-2 text-xs">
      <Spinner className="size-4" />
      <span className="min-w-0 flex-1">
        <b className="font-semibold">{`Sending to ${sending.label}`}</b>
        {` · ${sending.model ?? `${sending.label} chooses the model`} · ${seconds} s · ${sending.cancelling ? "Cancelling…" : STAGES[sending.stage === "waiting" && (sending.reply || sending.thinking) ? "writing" : sending.stage ?? "starting"]}`}
      </span>
      <Button variant="outline" size="sm" data-focus-key="cancel-send" disabled={sending.cancelling} onClick={onCancel}>Cancel</Button>
      {children}
    </div>
  )
}

// The card of one request's Send. Under a request it shows only that request's Send, running or ended; in the Live
// tab it shows the draft's running Send whichever request it carries and a way to its thread.
export function SendCard({ id, request, live }: { id: string; request?: string; live?: boolean }) {
  const { state, actions } = usePanel()
  const sending = state.sending[id]
  if (sending && (live || sending.request === request)) {
    return (
      <div className="flex flex-col gap-2">
        <Progress sending={sending} onCancel={() => actions.cancelSend(id)}>
          {live ? <Button variant="outline" size="sm" onClick={() => actions.openThread(id)}>Open thread</Button> : null}
        </Progress>
        {live || state.data?.liveReply !== "tab" ? (sending.reply || sending.thinking ? <LiveText sending={sending} /> : live ? <Note>Waiting for the first words.</Note> : null) : null}
      </div>
    )
  }
  const ended = state.sent[id]
  if (live || !ended || ended.request !== request || sending) return null
  return (
    <div role="status" aria-label="Send result" className="rounded-md bg-muted px-3 py-2 text-xs">
      <b className="font-semibold">{ended.checked ? `Sent to ${ended.label} · reply checked` : `Send to ${ended.label} · not applied`}</b>
      {ended.checked ? "" : ` · ${ended.text}`}
    </div>
  )
}

// Every Send running now, by draft, with its text as it is written. A Send that ends leaves the tab; its reply stays
// on its thread.
export function Live() {
  const { state } = usePanel()
  const running = Object.keys(state.sending)
  return (
    <div className="min-h-0 flex-1 overflow-auto px-[18px] pt-3.5 pb-5">
      <div className="flex max-w-[760px] flex-col gap-3.5">
        {running.length === 0 ? <Note>No Send is running. A reply shows here while it is written.</Note> : null}
        {running.map((id) => (
          <section key={id} aria-label={`Live Send for ${state.drafts.find((d) => d.id === id)?.title || "draft"}`} className="flex flex-col gap-2">
            <b className="text-xs font-semibold">{state.drafts.find((d) => d.id === id)?.title || "Draft"}</b>
            <SendCard id={id} live />
          </section>
        ))}
      </div>
    </div>
  )
}
