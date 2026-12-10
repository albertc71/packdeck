// Ask: a private conversation that remembers. The person reads each request whole, with the conversation so far in it,
// before it is copied or sent, and the question and answer are kept on this computer until they press Delete
// conversation (Forget history only leaves them out of later requests). An answer is only text; nothing in it runs.
import * as React from "react"

import { CopyIcon, SendIcon, Trash2Icon } from "@/components/icons"
import { Button } from "@/components/ui/button"
import { Card } from "@/components/ui/card"
import { Checkbox } from "@/components/ui/checkbox"
import { Textarea } from "@/components/ui/textarea"

import { request } from "./model"
import { usePanel } from "./panel-state"
import { Cap, Note } from "./parts"
import { sendRoutes, type SendRoute } from "./send-rule"

type Message = { role: "you" | "ai"; at: number; text: string; route?: string }
type Conversation = { id: string; title: string; leftOut?: number; messages: Message[] }
type Summary = { id: string; title: string; updatedAt: number; messages: number }
type Asked = { sha256: string; bytes: number; history: number; library: number; sendable: string[]; prompt: { id: string; version: number; text: string } }

export function Ask() {
  const { state, set, run, actions } = usePanel()
  const [list, setList] = React.useState<Summary[]>([])
  const [current, setCurrent] = React.useState<Conversation | null>(null)
  const [text, setText] = React.useState("")
  const [library, setLibrary] = React.useState(true)
  const [asked, setAsked] = React.useState<Asked | null>(null)
  const [pasted, setPasted] = React.useState("")
  const [sending, setSending] = React.useState<{ send: string; label: string; cancelling: boolean } | null>(null)
  // A refused read is not an empty list: the reason stays in view until the conversations can be read.
  const [refused, setRefused] = React.useState("")
  const refresh = () => request("packdeck.ask.list").then(
    (found) => { setList(found); setRefused("") },
    (error) => { setList([]); setRefused((error as Error)?.message || String(error)) },
  )
  React.useEffect(() => { void refresh() }, [])
  React.useEffect(() => { if (asked) void actions.loadRoutes() }, [asked !== null])
  const offered = asked ? sendRoutes({ ask: {}, sendable: asked.sendable }, state.routes, undefined) : []

  const open = (id: string | null) => void run(async () => { setCurrent(id ? await request("packdeck.ask.get", { id }) : null); setAsked(null); setText("") })
  const show = () => void run(async () => { setAsked(await request("packdeck.ask.request", { conversation: current?.id ?? null, text, library })) })
  const kept = async (conversation: Conversation) => { setCurrent(conversation); setAsked(null); setText(""); setPasted(""); await refresh() }
  const send = async (route: SendRoute) => {
    const id = `ask-${Date.now()}`
    setSending({ send: id, label: route.label, cancelling: false })
    set({ error: "", notice: "" })
    try {
      const result = await request("packdeck.ask.send", { agent: route.agent, conversation: current?.id ?? null, text, library, request: asked!.sha256, send: id })
      await kept(result.conversation)
    } catch (error) {
      const message = (error as Error)?.message || String(error)
      set(/^Send cancelled\b/.test(message) ? { notice: `Send to ${route.label} cancelled. Nothing was kept.` } : { error: message })
    } finally { setSending(null) }
  }
  const copy = async () => {
    try { await navigator.clipboard.writeText(asked!.prompt.text); set({ notice: "Copied the request. Paste the AI's whole reply below." }) }
    catch (error) { set({ error: (error as Error)?.message || String(error) }) }
  }
  const addReply = () => void run(async () => {
    if (!pasted.trim()) throw new Error("Paste the AI's reply first.")
    await kept(await request("packdeck.ask.reply", { conversation: current?.id ?? null, text, library, request: asked!.sha256, reply: pasted }))
  })
  // Forget leaves the history out of later requests and keeps the thread; the request on screen was built with that
  // history, so it is dropped and shown again. Delete removes the thread.
  const forget = (id: string) => void run(async () => { await request("packdeck.ask.forget", { id }); setAsked(null); setCurrent(await request("packdeck.ask.get", { id })); await refresh() })
  const remove = (id: string) => void run(async () => { await request("packdeck.ask.delete", { id }); if (current?.id === id) { setCurrent(null); setAsked(null) } await refresh() })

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
        <Textarea aria-label="Your question" rows={3} value={text} disabled={state.busy || Boolean(sending)} onChange={(e) => { setText(e.target.value); setAsked(null) }} />
      </label>
      <label className="flex items-center gap-1.5 text-xs">
        <Checkbox aria-label="Share my skill list" checked={library} disabled={state.busy || Boolean(sending)} onCheckedChange={(on) => { setLibrary(Boolean(on)); setAsked(null) }} />Share my skills' names, tags and short descriptions with this question
      </label>
      <div><Button data-focus-key="show-ask" disabled={state.busy || Boolean(sending) || !text.trim()} onClick={show}>Show request</Button></div>
      {asked ? (
        <Card size="sm" aria-label="Request" className="gap-2.5 px-3.5 py-3">
          <div className="flex flex-wrap items-center gap-2">
            <Cap>Request</Cap>
            <span className="text-xs text-muted-foreground">{`${asked.bytes} bytes · ${asked.history} earlier messages · ${asked.library} skills listed`}</span>
            <div className="ml-auto flex flex-wrap items-center gap-2">
              {sending ? <span role="status" className="text-xs text-muted-foreground">{`Waiting for ${sending.label}…`}</span> : offered.map((route) => (
                <Button key={route.agent} size="sm" onClick={() => void send(route)}><SendIcon data-icon="inline-start" />{`Send to ${route.label}`}</Button>
              ))}
              {sending ? <Button size="sm" variant="outline" disabled={sending.cancelling} onClick={() => { setSending({ ...sending, cancelling: true }); void request("packdeck.send.cancel", { send: sending.send }).catch(() => undefined) }}>Cancel</Button> : null}
              <Button variant="outline" size="sm" disabled={Boolean(sending)} onClick={() => void copy()}><CopyIcon data-icon="inline-start" />Copy prompt</Button>
            </div>
          </div>
          <div className="font-mono text-[11px] break-all text-muted-foreground">{`sha256 ${asked.sha256}`}</div>
          <pre aria-label="Request text" tabIndex={0} className="max-h-[260px] overflow-auto rounded-md bg-muted px-3 py-2.5 font-mono text-[11px] whitespace-pre-wrap">{asked.prompt.text}</pre>
          <label className="flex flex-col gap-1.5 text-xs font-medium">
            Paste the reply
            <Textarea rows={4} value={pasted} disabled={state.busy || Boolean(sending)} onChange={(e) => setPasted(e.target.value)} placeholder="The AI's whole reply, unchanged" className="font-mono text-[11px]" />
          </label>
          <div><Button size="sm" disabled={state.busy || Boolean(sending)} onClick={addReply}>Keep reply</Button></div>
        </Card>
      ) : null}
    </section>
  )
}
