// Ask Packdeck: change the plugin list by talking. Each message becomes a request the person reads whole before it is
// copied or sent; it lists each plugin's id, kind, state and description and never a skill file. An answer's change set
// shows on a change card with every operation, the plugin list's check and the raw reply, and nothing changes until
// the person presses Apply; Undo then takes the set back through the list's History.
import * as React from "react"

import { Trash2Icon, Undo2Icon, XIcon } from "@/components/icons"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card } from "@/components/ui/card"
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select"
import { Textarea } from "@/components/ui/textarea"

import { count, request } from "./model"
import { usePanel, type ChangeOperation, type ChangeSet, type Checked, type PlanMessage, type PlanRecord } from "./panel-state"
import { AgentStepDetail, Cap, Note, type AgentStep } from "./parts"
import { SendControls } from "./send-controls"
import { SendProgress } from "./send-progress"

// One operation in plain words, from the set itself, so a refused operation is still listed.
export function operationText(op: ChangeOperation): string {
  switch (op.op) {
    case "switch": return `Switch ${op.id} ${op.enabled ? "on" : "off"}`
    case "set":
      // A kept set holds the image fetched when the reply arrived, or null where a link could not be fetched.
      if (op.key === "logo") return op.value?.startsWith("data:image/") ? `Change the logo of ${op.id}` : `Give ${op.id} a letter tile`
      return op.value === null ? `Go back to the built-in text of ${op.id}` : `Keep your own text for ${op.id} (${count([...op.value].length, "character")})`
    case "add": return `Add ${op.id}${op.manifest ? ` (${op.manifest.name})` : op.draft ? ` from draft ${op.draft}` : ""}`
    case "remove": return `Remove ${op.id}`
    case "add-member": return `Add ${op.pack}${op.skill ? `/${op.skill}` : ""} to ${op.profile}`
    case "remove-member": return `Remove ${op.pack}${op.skill ? `/${op.skill}` : ""} from ${op.profile}`
  }
}

const OUTCOME: Record<NonNullable<PlanRecord["decision"]>, string> = {
  applied: "Applied",
  discarded: "Discarded",
  undone: "Applied, then undone",
  unconfirmed: "Apply pressed; the outcome was not recorded. Check Plugins and its History.",
}

// The engine's check of an undecided set, read again whenever the library may have changed: after a request, and when
// the window comes back into focus, since a command or an agent can change it from outside. Apply sends its digest, so
// what applies is what the card shows. A decided set is not checked again.
export function useFreshCheck(open: boolean, name: string, input: Record<string, unknown>): { fresh: Checked | null; checkError: string } {
  const { state } = usePanel()
  const [fresh, setFresh] = React.useState<Checked | null>(null)
  const [checkError, setCheckError] = React.useState("")
  const [focused, setFocused] = React.useState(0)
  const asked = JSON.stringify(input)
  React.useEffect(() => {
    const again = () => setFocused((n) => n + 1)
    window.addEventListener("focus", again)
    return () => window.removeEventListener("focus", again)
  }, [])
  React.useEffect(() => {
    if (!open || state.busy) return
    let live = true
    request(name, JSON.parse(asked)).then(
      (result: Checked) => { if (live) { setFresh(result); setCheckError("") } },
      (error: unknown) => { if (live) { setFresh(null); setCheckError((error as Error)?.message || String(error)) } })
    return () => { live = false }
  }, [open, name, asked, state.data, state.busy, focused])
  return { fresh: open ? fresh : null, checkError }
}

// A change card's operations and checks. A passed check lists its own steps: an open card those of the check its Apply
// binds, a decided one those kept when the set arrived (keptWhen says when). A refused or unchecked set has none, so
// the card lists the set's operations instead.
export function SetChecks({ set, kept, open, fresh, checkError, keptWhen }: { set: ChangeSet; kept: PlanRecord["checked"]; open: boolean; fresh: Checked | null; checkError: string; keptWhen: string }) {
  const refusals = open ? fresh?.refusals ?? [] : kept.refusals
  const ok = open ? fresh?.ok === true : kept.ok
  const refusedAt = new Map(refusals.filter((item) => item.n > 0).map((item) => [item.n, item.text]))
  const steps: Array<{ text: string; agent?: AgentStep }> | null = ok ? (open ? fresh!.steps : kept.steps.map((text) => ({ text }))) : null
  return (
    <>
      <ol aria-label="Operations" className="flex list-decimal flex-col gap-1 pl-4 text-xs">
        {steps ? steps.map((step, i) => (
          <li key={i} className="[overflow-wrap:anywhere]">
            {step.text}
            {step.agent ? <AgentStepDetail agent={step.agent} /> : null}
          </li>
        )) : set.operations.map((op, i) => (
          <li key={i} className="[overflow-wrap:anywhere]">
            {operationText(op)}
            {refusedAt.has(i + 1) ? <span className="text-destructive-foreground">{` · refused: ${refusedAt.get(i + 1)}`}</span> : null}
          </li>
        ))}
      </ol>
      <section aria-label="Checks" className="flex flex-col gap-1.5">
        <Cap>Checks</Cap>
        {open && !fresh && !checkError ? <Note>Checking…</Note> : null}
        {checkError ? <div role="alert" className="text-xs text-destructive-foreground [overflow-wrap:anywhere]">{`The set could not be checked: ${checkError}`}</div> : null}
        {refusals.filter((item) => item.n === 0).map((item) => <div key={item.text} role="alert" className="text-xs text-destructive-foreground [overflow-wrap:anywhere]">{item.text}</div>)}
        {(open ? fresh !== null : true) ? (ok
          ? <Note brand>{open ? "The plugin list's check passed. The whole set applies in one step when you press Apply." : `The plugin list's check passed ${keptWhen}.`}</Note>
          : <div role="alert" className="rounded-md bg-destructive/10 px-2 py-1.5 text-xs text-destructive-foreground [overflow-wrap:anywhere]">{`Refused: ${refusals.map((item) => item.n ? `operation ${item.n}: ${item.text}` : item.text).join("; ")}. Nothing changes.`}</div>) : null}
        {open && fresh ? fresh.dependents.map((d) => <Note key={d.id}><span className="font-mono">{d.id}</span> is still held by {d.heldBy.join(", ")}</Note>) : null}
        {(open ? fresh?.touchesSettings : kept.touchesSettings) ? <Note>This changes what an agent reads. Undo puts every file Packdeck changed back; agent commands it ran are not run backwards.</Note> : null}
        {(open ? fresh?.note : kept.note) ? <Note>{open ? fresh?.note : kept.note}</Note> : null}
      </section>
    </>
  )
}

function ChangeCard({ conversation, index, message, plan }: { conversation: string; index: number; message: PlanMessage; plan: PlanRecord }) {
  const { state, run, actions } = usePanel()
  const sending = Boolean(state.sending.plan)
  const open = !plan.decision
  const { fresh: shown, checkError } = useFreshCheck(open, "packdeck.plan.check", { conversation, message: index })
  const decide = (decision: "apply" | "discard") => void run(async () => {
    const result = await request("packdeck.plan.decide", { conversation, message: index, decision, ...(decision === "apply" ? { digest: shown!.digest } : {}) })
    actions.updatePlan({ current: result.conversation })
    return { effects: [...(result.applied?.effects ?? []), ...(result.warning ? [result.warning] : [])], commands: result.applied?.commands ?? [] }
  })
  const undo = () => void run(async () => {
    const result = await request("packdeck.plan.undo", { conversation, message: index })
    actions.updatePlan({ current: result.conversation })
    return { effects: [...(result.undone?.effects ?? []), ...(result.warning ? [result.warning] : [])], commands: result.undone?.commands ?? [] }
  })
  return (
    <div role="group" aria-label="Change card" data-testid="ask-change-card" className="mt-1.5 flex flex-col gap-2 rounded-lg border bg-card p-3">
      <div className="flex flex-wrap items-center gap-2">
        <b className="min-w-0 flex-1 basis-40 font-semibold [overflow-wrap:anywhere]">{plan.set.title || "Change set"}</b>
        {plan.decision ? <Badge variant={plan.decision === "applied" ? "success" : "secondary"}>{plan.decision === "unconfirmed" ? "Not recorded" : OUTCOME[plan.decision]}</Badge> : null}
      </div>
      <SetChecks set={plan.set} kept={plan.checked} open={open} fresh={shown} checkError={checkError} keptWhen="when the answer arrived" />
      {message.reply !== undefined ? (
        <details className="text-xs">
          <summary className="cursor-pointer">Raw reply</summary>
          <pre aria-label="Raw reply" tabIndex={0} className="mt-1 max-h-60 overflow-auto rounded-md bg-muted px-2.5 py-2 font-mono text-[11px] whitespace-pre-wrap [overflow-wrap:anywhere]">{message.reply}</pre>
        </details>
      ) : null}
      {open ? (
        <div className="flex gap-1.5">
          <Button size="sm" disabled={state.busy || sending || shown?.ok !== true} onClick={() => decide("apply")}>Apply</Button>
          <Button size="sm" variant="outline" disabled={state.busy || sending} onClick={() => decide("discard")}>Discard</Button>
        </div>
      ) : plan.decision === "applied" ? (
        <div className="flex gap-1.5">
          <Button size="sm" variant="outline" disabled={state.busy || sending} onClick={undo}><Undo2Icon data-icon="inline-start" />Undo</Button>
        </div>
      ) : null}
    </div>
  )
}

export function AskPackdeck({ docked = false }: { docked?: boolean }) {
  const { state, set, run, actions, recentRoutes } = usePanel()
  const { list, current, text, shown: asked, pasted, refused } = state.plan
  const sending = state.sending.plan
  const { updatePlan, refreshPlan } = actions
  React.useEffect(() => { if (!sending) void refreshPlan() }, [refreshPlan])
  React.useEffect(() => { if (asked) void actions.loadRoutes() }, [asked !== null])
  const locked = state.busy || Boolean(sending)

  const open = (id: string) => void run(async () => updatePlan({ current: id ? await request("packdeck.ask.get", { id }) : null, shown: null, text: "", pasted: "" }))
  const input = { conversation: current?.id ?? null, text }
  const show = () => void run(async () => {
    updatePlan({ shown: null, pasted: "" })
    updatePlan({ shown: await request("packdeck.plan.request", input) })
  })
  const copy = async () => {
    try { await navigator.clipboard.writeText(asked!.prompt.text); set({ notice: "Copied the request. Paste the AI's whole reply below." }) }
    catch (error) { set({ error: (error as Error)?.message || String(error) }) }
  }
  const addReply = () => void run(async () => {
    if (!pasted.trim()) throw new Error("Paste the AI's reply first.")
    const result = await request("packdeck.plan.reply", { ...input, request: asked!.sha256, reply: pasted })
    if (result.status === "stale-preview") {
      set((s) => s.plan.shown === asked ? { plan: { ...s.plan, shown: null, pasted: "" } } : {})
      throw new Error(result.message)
    }
    await actions.keepPlan(result)
  })
  const forget = (id: string) => void run(async () => { await request("packdeck.ask.forget", { id }); updatePlan({ shown: null, pasted: "", current: await request("packdeck.ask.get", { id }) }); await refreshPlan() })
  const remove = (id: string) => void run(async () => { await request("packdeck.ask.delete", { id }); updatePlan({ current: null, shown: null, pasted: "", text: "" }); await refreshPlan(); await actions.refreshSendHistory() })

  return (
    <section aria-label="Ask Packdeck" className="flex flex-col gap-3">
      {docked ? (
        <div className="flex items-center gap-2">
          <h2 className="text-sm font-semibold">Ask Packdeck</h2>
          <Button variant="ghost" size="icon-sm" className="ml-auto" aria-label="Close Ask Packdeck" title="Close Ask Packdeck (Ctrl+J)" onClick={actions.toggleAskPackdeck}><XIcon /></Button>
        </div>
      ) : null}
      <Note>Ask for a change to your plugin list. You read each request before it leaves, and nothing changes until you press Apply. Antigravity is not offered here.</Note>
      {refused ? <div role="alert" className="text-xs text-destructive-foreground [overflow-wrap:anywhere]">{`Your conversations could not be read: ${refused}`}</div> : null}
      <div className="flex flex-wrap items-center gap-1.5">
        <NativeSelect aria-label="Choose a conversation" size="sm" className="max-w-full min-w-0 flex-1 [&_select]:truncate" title={current ? current.title || "Conversation" : "New conversation"} value={current?.id ?? ""} disabled={locked} onChange={(e) => open(e.target.value)}>
          <NativeSelectOption value="">New conversation</NativeSelectOption>
          {list.map((item) => <NativeSelectOption key={item.id} value={item.id}>{item.title || "Conversation"}</NativeSelectOption>)}
        </NativeSelect>
        {current ? <>
          <Button variant="outline" size="sm" disabled={locked} onClick={() => forget(current.id)}>Forget history</Button>
          <Button variant="outline" size="sm" aria-label="Delete conversation" title="Delete conversation" disabled={locked} onClick={() => remove(current.id)}><Trash2Icon /></Button>
        </> : null}
      </div>
      {current ? (
        <Card size="sm" aria-label="Conversation" className="gap-2 px-3.5 py-3">
          {current.messages.map((m, i) => (
            <div key={i} className={`text-xs${i < (current.leftOut ?? 0) ? " opacity-60" : ""}`}>
              <span className="font-semibold">{m.role === "you" ? "You" : "AI"}</span>{m.route ? <span className="text-muted-foreground">{` · ${m.route}`}</span> : null}
              <div className="whitespace-pre-wrap [overflow-wrap:anywhere]">{m.text}</div>
              {m.plan ? <ChangeCard conversation={current.id} index={i} message={m} plan={m.plan} /> : null}
            </div>
          ))}
        </Card>
      ) : null}
      <label className="flex flex-col gap-1.5 text-xs font-medium">
        Your message
        <Textarea aria-label="Your message" rows={3} placeholder="For example: switch off the Grok Build route" value={text} disabled={locked} onChange={(e) => updatePlan({ text: e.target.value, shown: null, pasted: "" })} />
      </label>
      <div><Button data-focus-key="show-plan" disabled={locked || !text.trim()} onClick={show}>Show request</Button></div>
      {asked ? (
        <Card size="sm" aria-label="Request" className="gap-2.5 px-3.5 py-3">
          <div className="flex flex-wrap items-center gap-2">
            <Cap>Request</Cap>
            <Badge variant="secondary" className="font-mono text-[10.5px]">{`${asked.prompt.id} v${asked.prompt.version}`}</Badge>
            <span className="text-xs text-muted-foreground">{`${asked.bytes} bytes · ${count(asked.history, "earlier message")}${asked.dropped ? ` · ${asked.dropped} older left out by the history limit` : ""} · ${count(asked.plugins, "plugin")} listed${asked.leftOut ? ` · ${asked.leftOut} more not listed` : ""}`}</span>
            <div className="ml-auto flex flex-wrap items-center gap-2">
              <SendControls message={{ ask: {}, sendable: asked.sendable }} routes={state.routes} routesError={state.routesError} recentRoutes={recentRoutes}
                sending={Boolean(sending)} disabled={state.busy || Boolean(refused)} onSend={(route) => void actions.sendPlan(route)} onCopy={() => void copy()} />
            </div>
          </div>
          {sending ? <SendProgress sending={sending} onCancel={() => actions.cancelSend("plan")} /> : null}
          <div className="font-mono text-[11px] break-all text-muted-foreground">{`sha256 ${asked.sha256}`}</div>
          <div className="text-xs"><b>What leaves: </b>This text only: your message, the conversation so far, each plugin's id, kind, state and description, and the change-set format. No skill files.</div>
          {asked.sendSystem ? <details open><summary>{`Send also includes your system prompt v${asked.sendSystem.version}`}</summary><pre className="max-h-60 overflow-auto font-mono text-[11px] whitespace-pre-wrap">{asked.sendSystem.text}</pre></details> : null}
          <pre aria-label="Request text" tabIndex={0} className="max-h-[260px] overflow-auto rounded-md bg-muted px-3 py-2.5 font-mono text-[11px] whitespace-pre-wrap [overflow-wrap:anywhere]">{asked.prompt.text}</pre>
          <label className="flex flex-col gap-1.5 text-xs font-medium">
            Paste the reply
            <Textarea rows={4} value={pasted} disabled={locked} onChange={(e) => updatePlan({ pasted: e.target.value })} placeholder="The AI's whole reply, unchanged" className="font-mono text-[11px]" />
          </label>
          <div><Button size="sm" disabled={locked} onClick={addReply}>Keep reply</Button></div>
        </Card>
      ) : null}
    </section>
  )
}

// The dock beside every view. It stays mounted only while open; the conversation and request live in the panel's
// state, so closing and opening it again keeps them. At 1100 px wide or less the views' own two columns have no room
// for it, so it floats over the right of the view instead of squeezing them; Ctrl+J or its close button hides it.
export function AskDock() {
  return (
    <aside aria-label="Ask Packdeck dock" data-testid="ask-dock" className="flex w-[360px] shrink-0 flex-col overflow-auto border-l bg-background p-4 max-[1100px]:absolute max-[1100px]:inset-y-0 max-[1100px]:right-0 max-[1100px]:z-20 max-[1100px]:shadow-xl max-[900px]:w-[320px]">
      <AskPackdeck docked />
    </aside>
  )
}
