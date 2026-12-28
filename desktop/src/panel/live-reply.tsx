// The card a Send shows while it runs and after it ends, in the thread under the request it sent or in the Live tab,
// and the Live tab that lists every running Send.
import * as React from "react"

import { Button } from "@/components/ui/button"

import { CodeView } from "./code/view"
import { EDGE } from "./home-parts"
import { liveFiles } from "./live-files"
import { usePanel, type Sending } from "./panel-state"
import { Note } from "./parts"
import { SendProgress } from "./send-progress"

// Draft-thread Sends only: Ask, Ask Packdeck and Organizer share state.sending under their own non-draft keys.
export const draftSending = (state: { sending: Record<string, Sending>; drafts: Array<{ id: string }> }) =>
  Object.keys(state.sending).filter((id) => state.drafts.some((d) => d.id === id))

const NEAR_END = 24
const bytes = (n: number) => (n < 1024 ? `${n} bytes` : `${(n / 1024).toFixed(1)} KB`)

// Text that follows its newest line until the person scrolls up, then holds where they are and offers a way back.
function Follow({ label, text, file, held, onScrolled, onJump }: { label: string; text: string; file?: string; held: boolean; onScrolled: (atEnd: boolean) => void; onJump: () => void }) {
  const box = React.useRef<HTMLPreElement>(null)
  React.useEffect(() => {
    const el = box.current
    if (el && !held) el.scrollTop = el.scrollHeight
  }, [label, text, held])
  const onScroll = (el: HTMLPreElement, lastPage: boolean) => onScrolled(lastPage && el.scrollHeight - el.scrollTop - el.clientHeight <= NEAR_END)
  const jump = () => {
    onJump()
    const el = box.current
    if (el) el.scrollTop = el.scrollHeight
  }
  return (
    <div className="relative">
      <CodeView boxRef={box} label={label} text={text} file={file} lang={file ? undefined : "mixed"} checkAs={null} height="max-h-[320px]" onScroll={onScroll} followEnd={!held} onTurnPage={() => onScrolled(false)} />
      {held ? <Button variant="outline" size="sm" className="absolute right-3 bottom-2" onClick={jump}>Jump to latest</Button> : null}
    </div>
  )
}

// A build reply lists its files as they are written; the Raw reply switch shows the reply as received instead. Mix,
// fix and review replies are shown as received. Plain text only, never markup.
function LiveText({ sending }: { sending: Sending }) {
  const [raw, setRaw] = React.useState(false)
  // What a person who scrolled up is reading: the reply as received or one file, kept even as files appear after it.
  const [held, setHeld] = React.useState<"raw" | number | null>(null)
  if (!sending.reply && !sending.thinking) return null
  const files = sending.kind === "build" && sending.reply ? liveFiles(sending.reply) : null
  const listed = files !== null && files.length > 0 && !raw
  const index = listed ? (typeof held === "number" && held < files!.length ? held : files!.length - 1) : -1
  const file = listed && held !== "raw" ? files![index] : null
  return (
    <div className="flex flex-col gap-1.5">
      {sending.thinking ? (
        <details>
          <summary className="cursor-pointer text-xs text-muted-foreground">Thinking</summary>
          <div className="mt-1.5"><CodeView label="Live thinking" text={sending.thinking} lang="mixed" checkAs={null} height="max-h-40" followEnd={false} /></div>
        </details>
      ) : null}
      {files !== null && files.length > 0 ? (
        <label className="flex items-center gap-1.5 text-xs">
          <input type="checkbox" checked={raw} onChange={(e) => { setRaw(e.target.checked); setHeld(null) }} />
          Raw reply
        </label>
      ) : null}
      {listed ? (
        <ul aria-label="Files in the reply" className="flex flex-col gap-1 text-xs">
          {files!.map((item, at) => (
            <li key={at} className="flex flex-wrap gap-x-2">
              <span className="font-mono [overflow-wrap:anywhere]">{item.path}</span>
              <span className="text-muted-foreground">{`${bytes(item.bytes)} so far · ${item.done ? "done" : "writing"}`}</span>
            </li>
          ))}
        </ul>
      ) : null}
      {sending.reply ? (
        <Follow
          label={file ? `Live text of ${file.path}` : "Live reply"}
          text={file ? file.text : sending.reply}
          file={file?.path}
          held={held !== null}
          // Back at the end of the newest piece it follows again; scrolled up it holds the piece on screen.
          onScrolled={(atEnd) => setHeld((now) => {
            if (!atEnd) return now ?? (file ? index : "raw")
            const newest = file ? index === files!.length - 1 : !listed
            return newest ? null : now
          })}
          onJump={() => setHeld(null)}
        />
      ) : null}
    </div>
  )
}

// One permission question from the agent of a running Send, with the agent's own choices. No button takes the
// focus or looks like the default, so only a deliberate press allows anything.
function Permission({ asked, onAnswer }: { asked: NonNullable<Sending["permission"]>; onAnswer: (option: string) => void }) {
  const [answered, setAnswered] = React.useState(0)
  return (
    <div role="group" aria-label="Antigravity permission" className="flex flex-col gap-2 rounded-md border bg-card px-3 py-2.5 text-xs">
      <b role="status" className="font-semibold [overflow-wrap:anywhere]">{`Antigravity asks: ${asked.title}`}</b>
      {asked.detail ? <CodeView label="What it asks to do" text={asked.detail} lang={asked.kind === "execute" ? "bash" : "mixed"} checkAs={null} height="max-h-[240px]" /> : null}
      <div className="flex flex-wrap gap-2">
        {asked.options.map((option) => (
          <Button key={option.id} variant="outline" size="sm" disabled={answered === asked.number} onClick={() => { setAnswered(asked.number); onAnswer(option.id) }}>{option.name}</Button>
        ))}
      </div>
    </div>
  )
}

// The card of one request's Send. Under a request it shows only that request's Send, running or ended; in the Live
// tab it shows the draft's running Send whichever request it carries and a way to its thread.
export function SendCard({ id, request, of, live }: { id: string; request?: string; of?: string; live?: boolean }) {
  const { state, actions } = usePanel()
  const sending = state.sending[id]
  if (sending && (live || sending.request === request)) {
    return (
      <div className="flex flex-col gap-2">
        <SendProgress sending={sending} onCancel={() => actions.cancelSend(id)}>
          {live ? <Button variant="outline" size="sm" onClick={() => actions.openThread(id)}>Open thread</Button> : null}
        </SendProgress>
        {sending.permission ? <Permission asked={sending.permission} onAnswer={(option) => actions.answerPermission(id, sending.permission!.number, option)} /> : null}
        {live || state.data?.liveReply !== "tab" ? (sending.reply || sending.thinking ? <LiveText sending={sending} /> : live ? <Note>Waiting for the first words.</Note> : null) : null}
      </div>
    )
  }
  const ended = state.sent[id]
  if (live || !ended || ended.request !== request || sending) return null
  return (
    <div role="status" aria-label="Send result" className="rounded-md bg-muted px-3 py-2 text-xs">
      {/* Named when another request is chosen, so the result is not read as that request's. */}
      <b className="font-semibold">{`${ended.checked ? `Sent to ${ended.label} · reply checked` : `Send to ${ended.label} · not applied`}${of ? ` · ${of} request` : ""}`}</b>
      {ended.checked ? "" : ` · ${ended.text}`}
    </div>
  )
}

// Every draft Send running now, by draft, with its text as it is written. A Send that ends leaves the tab; its reply
// stays on its thread.
export function Live() {
  const { state } = usePanel()
  const running = draftSending(state)
  return (
    <div className={`min-h-0 flex-1 overflow-auto pt-3.5 pb-5 ${EDGE}`}>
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
