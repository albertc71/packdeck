// Ask: a private conversation that remembers. The person reads each request whole, with the conversation so far in it,
// before it is copied or sent, and the question and answer are kept on this computer until they press Delete
// conversation (Forget history only leaves them out of later requests). An answer is only text; nothing in it runs.
import * as React from "react"

import { Trash2Icon } from "@/components/icons"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card } from "@/components/ui/card"
import { Checkbox } from "@/components/ui/checkbox"
import { Textarea } from "@/components/ui/textarea"

import { request } from "./model"
import { usePanel } from "./panel-state"
import { Cap, Note } from "./parts"
import { SendControls } from "./send-controls"
import { SendProgress } from "./send-progress"

export function Ask() {
  const { state, set, run, actions, lastRoute } = usePanel()
  const { list, current, text, library, shown: asked, pasted, refused } = state.ask
  const sending = state.sending.ask
  const { updateAsk, refreshAsk } = actions
  React.useEffect(() => { if (!sending) void refreshAsk() }, [refreshAsk])
  React.useEffect(() => { if (asked) void actions.loadRoutes() }, [asked !== null])

  const open = (id: string | null) => void run(async () => updateAsk({ current: id ? await request("packdeck.ask.get", { id }) : null, shown: null, text: "", pasted: "" }))
  const input = { conversation: current?.id ?? null, text, library }
  const show = () => void run(async () => updateAsk({ shown: await request("packdeck.ask.request", input), pasted: "" }))
  const copy = async () => {
    try { await navigator.clipboard.writeText(asked!.prompt.text); set({ notice: "Copied the request. Paste the AI's whole reply below." }) }
    catch (error) { set({ error: (error as Error)?.message || String(error) }) }
  }
  const addReply = () => void run(async () => {
    if (!pasted.trim()) throw new Error("Paste the AI's reply first.")
    await actions.keepAsk(await request("packdeck.ask.reply", { ...input, request: asked!.sha256, reply: pasted }))
  })
  // Forget leaves the history out of later requests and keeps the thread; the request on screen was built with that
  // history, so it is dropped and shown again. Delete removes the thread.
  const forget = (id: string) => void run(async () => { await request("packdeck.ask.forget", { id }); updateAsk({ shown: null, pasted: "", current: await request("packdeck.ask.get", { id }) }); await refreshAsk() })
  const remove = (id: string) => void run(async () => { await request("packdeck.ask.delete", { id }); updateAsk({ current: null, shown: null, pasted: "", text: "" }); await refreshAsk() })

  return (
    <section aria-label="Ask" className="flex flex-col gap-3">
      <Note>A private conversation that remembers. Each request shows the conversation so far and leaves only when you copy or send it. Antigravity is not offered here.</Note>
      {refused ? <div role="alert" className="text-xs text-destructive-foreground [overflow-wrap:anywhere]">{`Your conversations could not be read: ${refused}`}</div> : null}
      <div role="group" aria-label="Conversations" className="flex flex-wrap items-center gap-1.5">
        <Button type="button" size="sm" variant={current ? "outline" : "secondary"} disabled={state.busy || Boolean(sending)} onClick={() => open(null)}>New conversation</Button>
        {list.map((item) => (
          <Button key={item.id} type="button" size="sm" variant={current?.id === item.id ? "secondary" : "outline"} disabled={state.busy || Boolean(sending)} onClick={() => open(item.id)}>{item.title || "Conversation"}</Button>
        ))}
      </div>
      {current ? (
        <Card size="sm" aria-label="Conversation" className="gap-2 px-3.5 py-3">
          <div className="flex items-center gap-2"><Cap>{current.title}</Cap>
            <Button variant="outline" size="sm" className="ml-auto" disabled={state.busy || Boolean(sending)} onClick={() => forget(current.id)}>Forget history</Button>
            <Button variant="outline" size="sm" disabled={state.busy || Boolean(sending)} onClick={() => remove(current.id)}><Trash2Icon data-icon="inline-start" />Delete conversation</Button>
          </div>
          {current.messages.map((m, i) => (
            <div key={i} className={`text-xs${i < (current.leftOut ?? 0) ? " opacity-60" : ""}`}><span className="font-semibold">{m.role === "you" ? "You" : "AI"}</span>{m.route ? <span className="text-muted-foreground">{` · ${m.route}`}</span> : null}<div className="whitespace-pre-wrap [overflow-wrap:anywhere]">{m.text}</div></div>
          ))}
        </Card>
      ) : null}
      <label className="flex flex-col gap-1.5 text-xs font-medium">
        Your question
        <Textarea aria-label="Your question" rows={3} value={text} disabled={state.busy || Boolean(sending)} onChange={(e) => updateAsk({ text: e.target.value, shown: null, pasted: "" })} />
      </label>
      <label className="flex items-center gap-1.5 text-xs">
        <Checkbox aria-label="Share my skill list" checked={library} disabled={state.busy || Boolean(sending)} onCheckedChange={(on) => updateAsk({ library: Boolean(on), shown: null, pasted: "" })} />Share my skills' names, tags and short descriptions with this question
      </label>
      <div><Button data-focus-key="show-ask" disabled={state.busy || Boolean(sending) || !text.trim()} onClick={show}>Show request</Button></div>
      {asked ? (
        <Card size="sm" aria-label="Request" className="gap-2.5 px-3.5 py-3">
          <div className="flex flex-wrap items-center gap-2">
            <Cap>Request</Cap>
            <Badge variant="secondary" className="font-mono text-[10.5px]">{`${asked.prompt.id} v${asked.prompt.version}`}</Badge>
            <span className="text-xs text-muted-foreground">{`${asked.bytes} bytes · ${asked.history} earlier messages · ${asked.library} skills listed`}</span>
            <div className="ml-auto flex flex-wrap items-center gap-2">
              <SendControls message={{ ask: {}, sendable: asked.sendable }} routes={state.routes} routesError={state.routesError} lastRoute={lastRoute}
                sending={Boolean(sending)} disabled={state.busy || Boolean(refused)} onSend={(route) => void actions.sendAsk(route)} onCopy={() => void copy()} />
            </div>
          </div>
          {sending ? <SendProgress sending={sending} onCancel={() => actions.cancelSend("ask")} /> : null}
          <div className="font-mono text-[11px] break-all text-muted-foreground">{`sha256 ${asked.sha256}`}</div>
          <pre aria-label="Request text" tabIndex={0} className="max-h-[260px] overflow-auto rounded-md bg-muted px-3 py-2.5 font-mono text-[11px] whitespace-pre-wrap">{asked.prompt.text}</pre>
          <label className="flex flex-col gap-1.5 text-xs font-medium">
            Paste the reply
            <Textarea rows={4} value={pasted} disabled={state.busy || Boolean(sending)} onChange={(e) => updateAsk({ pasted: e.target.value })} placeholder="The AI's whole reply, unchanged" className="font-mono text-[11px]" />
          </label>
          <div><Button size="sm" disabled={state.busy || Boolean(sending)} onClick={addReply}>Keep reply</Button></div>
        </Card>
      ) : null}
    </section>
  )
}
