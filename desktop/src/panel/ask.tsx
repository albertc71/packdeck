// Ask: a private conversation that remembers. The person reads each request whole, with the conversation so far in it,
// before it is copied or sent, and the question and answer are kept on this computer until they press Delete
// conversation (Forget history only leaves them out of later requests). An answer is only text; nothing in it runs.
import * as React from "react"

import { Trash2Icon } from "@/components/icons"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card } from "@/components/ui/card"
import { Checkbox } from "@/components/ui/checkbox"
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select"
import { Textarea } from "@/components/ui/textarea"

import { request } from "./model"
import { usePanel } from "./panel-state"
import { Cap, Note } from "./parts"
import { SendControls } from "./send-controls"
import { SendProgress } from "./send-progress"

export function Ask() {
  const { state, set, run, actions, recentRoutes, installed, packs } = usePanel()
  const { list, current, text, library, attachment, shown: asked, pasted, refused } = state.ask
  const choices = [...installed.filter((skill) => !skill.isSymlink).map((skill) => ({ key: skill.key, name: skill.name, source: `${skill.rootId}: ${skill.relativePath}` })),
    ...packs.filter((pack) => !pack.id.startsWith("installed:")).flatMap((pack) => pack.skills.map((skill) => ({ key: skill.studioKey ?? `${pack.id}:${skill.relativePath ?? skill.name}`, name: skill.name, source: skill.studioKey ?? pack.id })))]
  const sending = state.sending.ask
  const { updateAsk, refreshAsk } = actions
  React.useEffect(() => { void refreshAsk() }, [refreshAsk])
  React.useEffect(() => { if (asked) void actions.loadRoutes() }, [asked !== null])

  const open = (id: string | null) => void run(async () => updateAsk({ current: id ? await request("packdeck.ask.get", { id }) : null, shown: null, text: "", attachment: "", pasted: "" }), "Opening conversation")
  const input = { conversation: current?.id ?? null, text, library, attachment: attachment || undefined }
  const show = () => void run(async () => {
    updateAsk({ shown: null, pasted: "" })
    updateAsk({ shown: await request("packdeck.ask.request", input) })
  }, "Preparing question request")
  const copy = async () => {
    try { await navigator.clipboard.writeText(asked!.prompt.text); set({ notice: "Copied the request. Paste the AI's whole reply below." }) }
    catch (error) { set({ error: (error as Error)?.message || String(error) }) }
  }
  const addReply = () => void run(async () => {
    if (!pasted.trim()) throw new Error("Paste the AI's reply first.")
    const result = await request("packdeck.ask.reply", { ...input, request: asked!.sha256, reply: pasted })
    if (result.status === "stale-preview") {
      set((s) => s.ask.shown === asked ? { ask: { ...s.ask, shown: null, pasted: "" } } : {})
      throw new Error(result.message)
    }
    await actions.keepAsk(result)
  }, "Saving AI reply")
  // Forget leaves the history out of later requests and keeps the thread; the request on screen was built with that
  // history, so it is dropped and shown again. Delete removes the thread.
  const forget = (id: string) => void run(async () => { await request("packdeck.ask.forget", { id }); updateAsk({ shown: null, pasted: "", current: await request("packdeck.ask.get", { id }) }); await refreshAsk() }, "Forgetting conversation history")
  const remove = (id: string) => void run(async () => { await request("packdeck.ask.delete", { id }); updateAsk({ current: null, shown: null, pasted: "", text: "", attachment: "" }); await refreshAsk(); await actions.refreshSendHistory() }, "Deleting conversation")

  const choose = (conversation: string, message: number, suggestion: string, decision: "switch-off" | "keep") => void run(async () => {
    const result = await request("packdeck.ask.suggestion", { conversation, message, suggestion, decision })
    updateAsk({ current: result.conversation, shown: null, pasted: "" })
    return { effects: [...(result.applied?.effects ?? []), ...[result.warning, result.applied?.cleanupWarning].filter(Boolean)], commands: result.applied?.commands ?? [] }
  }, decision === "switch-off" ? "Applying skill suggestion" : "Keeping skill on")

  return (
    <section aria-label="Ask" className="flex flex-col gap-3">
      <Note>A private conversation that remembers. Each request shows the conversation so far and leaves only when you copy or send it. Antigravity is not offered here.</Note>
      {refused ? <div role="alert" className="text-xs text-destructive-foreground [overflow-wrap:anywhere]">{`Your conversations could not be read: ${refused}`}</div> : null}
      <div role="group" aria-label="Conversations" className="flex flex-wrap items-center gap-1.5">
        <Button type="button" size="sm" variant={current ? "outline" : "secondary"} aria-current={current ? undefined : "true"} disabled={state.busy || Boolean(sending)} onClick={() => open(null)}>New conversation</Button>
        {list.map((item) => (
          <Button key={item.id} type="button" size="sm" variant={current?.id === item.id ? "secondary" : "outline"} aria-current={current?.id === item.id ? "true" : undefined} disabled={state.busy || Boolean(sending)} onClick={() => open(item.id)}>{item.title || "Conversation"}</Button>
        ))}
      </div>
      {current ? (
        <Card size="sm" aria-label="Conversation" className="gap-2 px-3.5 py-3">
          <div className="flex items-center gap-2"><Cap>{current.title}</Cap>
            <Button variant="outline" size="sm" className="ml-auto" disabled={state.busy || Boolean(sending)} onClick={() => forget(current.id)}>Forget history</Button>
            <Button variant="outline" size="sm" disabled={state.busy || Boolean(sending)} onClick={() => remove(current.id)}><Trash2Icon data-icon="inline-start" />Delete conversation</Button>
          </div>
          {current.messages.map((m, i) => (
            <div key={i} className={`text-xs${i < (current.leftOut ?? 0) ? " opacity-60" : ""}`}>
              <span className="font-semibold">{m.role === "you" ? "You" : "AI"}</span>{m.route ? <span className="text-muted-foreground">{` · ${m.route}`}</span> : null}
              <div className="whitespace-pre-wrap [overflow-wrap:anywhere]">{m.text}</div>
              {m.suggestions?.map((suggestion) => (
                <div key={suggestion.id} className="mt-1 flex flex-wrap items-center gap-2">
                  {suggestion.decision ? <span className="text-muted-foreground">{`${suggestion.name} · ${suggestion.decision === "keep" ? "left as is" : suggestion.decision === "switch-off" ? "switched off" : "outcome not recorded; check Skills"}`}</span> : <>
                    {suggestion.location ? <Button size="sm" variant="outline" className="h-auto min-h-7 whitespace-normal text-left" disabled={state.busy || Boolean(sending)} onClick={() => choose(current.id, i, suggestion.id, "switch-off")}>{`Switch off ${suggestion.name} in Codex (${suggestion.location})`}</Button>
                      : <span className="text-muted-foreground">This suggestion no longer identifies a single setting.</span>}
                    <Button size="sm" variant="ghost" disabled={state.busy || Boolean(sending)} onClick={() => choose(current.id, i, suggestion.id, "keep")}>Keep as is</Button>
                  </>}
                </div>
              ))}
            </div>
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
      <label className="flex flex-wrap items-center gap-2 text-xs font-medium">
        Attach a skill
        <NativeSelect aria-label="Attach a skill" size="sm" className="max-w-full min-w-0" value={attachment} disabled={state.busy || Boolean(sending)}
          onChange={(e) => updateAsk({ attachment: e.target.value, shown: null, pasted: "" })}>
          <NativeSelectOption value="">No attachment</NativeSelectOption>
          {attachment && !choices.some((item) => item.key === attachment) ? <NativeSelectOption value={attachment}>Skill no longer available</NativeSelectOption> : null}
          {choices.map((item) => <NativeSelectOption key={item.key} value={item.key}>{`${item.name} · ${item.source}`}</NativeSelectOption>)}
        </NativeSelect>
      </label>
      <div><Button data-focus-key="show-ask" disabled={state.busy || Boolean(sending) || !text.trim()} onClick={show}>Show request</Button></div>
      {!asked && sending ? <SendProgress sending={sending} onCancel={() => actions.cancelSend("ask")} /> : null}
      {asked ? (
        <Card size="sm" aria-label="Request" className="gap-2.5 px-3.5 py-3">
          <div className="flex flex-wrap items-center gap-2">
            <Cap>Request</Cap>
            <Badge variant="secondary" className="font-mono text-[10.5px]">{`${asked.prompt.id} v${asked.prompt.version}`}</Badge>
            <span className="text-xs text-muted-foreground">{`${asked.bytes} bytes · ${asked.history} earlier messages${asked.dropped ? ` · ${asked.dropped} older messages left out by the history limit` : ""} · ${asked.library} skills listed`}</span>
            <div className="ml-auto flex flex-wrap items-center gap-2">
              <SendControls message={{ ask: {}, sendable: asked.sendable }} routes={state.routes} routesError={state.routesError} recentRoutes={recentRoutes}
                sending={Boolean(sending)} disabled={state.busy || Boolean(refused)} onSend={(route) => void actions.sendAsk(route)} onCopy={() => void copy()} />
            </div>
          </div>
          {sending ? <SendProgress sending={sending} onCancel={() => actions.cancelSend("ask")} /> : null}
          <div className="font-mono text-[11px] break-all text-muted-foreground">{`sha256 ${asked.sha256}`}</div>
          <div className="text-xs">
            <b>What leaves: </b>{asked.shared.length ? "This text includes the attached files below." : "This text only; no attached files."}
            {asked.shared.length ? <ul className="mt-1 ml-4 list-disc font-mono text-[11px]">{asked.shared.map((file, i) => <li key={i}>{`${file.path} · ${file.bytes} bytes`}</li>)}</ul> : null}
            {asked.omitted.length ? <details><summary className="cursor-pointer">Files left out</summary><ul className="ml-4 list-disc">{asked.omitted.map((file, i) => <li key={i}>{`${file.path}: ${file.reason}`}</li>)}</ul></details> : null}
          </div>
          {asked.sendSystem ? <details open><summary>{`Send also includes your system prompt v${asked.sendSystem.version}`}</summary><pre className="max-h-60 overflow-auto font-mono text-[11px] whitespace-pre-wrap">{asked.sendSystem.text}</pre></details> : null}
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
