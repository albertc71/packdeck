// Plugins: the one list of what Packdeck is made of, a change card that checks a set of operations as a whole before it
// applies (and shows the sets the person's coding agent staged), and History with Undo of the newest set.
import * as React from "react"
import { LocalViews } from "./local-views"

import { AgentImage, HarnessIcon } from "@/components/harness-icons"
import { LockIcon, Undo2Icon } from "@/components/icons"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Textarea } from "@/components/ui/textarea"

import { CREW_ID, CREW_UNKNOWN } from "../../../src/crew-reader-contract"
import { count, request } from "./model"
import { usePanel } from "./panel-state"
import { AgentStepDetail, Cap, Note, PanelSwitch } from "./parts"
import { StagedSets } from "./staged-sets"

type Plugin = { manifest?: { reload: string }; logo?: string; id: string; kind: string; name: string; origin: string; enabled: boolean; settings: Record<string, string>; locked: boolean; detail?: string }
type Operation = { op: string; id?: string; enabled?: boolean; key?: string; value?: string | null; [more: string]: unknown }
type AgentPreview = { record: Plugin; roots?: string[]; logo?: string; writeLogo?: boolean; folders?: { kind: string; path: string }[]; skills?: Array<{ name: string; folder: string }> }
type Checked = { ok: boolean; prepared?: { title?: string; operations: Operation[] }; steps: Array<{ text: string; agent?: AgentPreview }>; refusals: Array<{ n: number; text: string }>; dependents: Array<{ id: string; heldBy: string[] }>; note?: string; touchesSettings: boolean; digest: string }
type HistorySet = { id: string; at: string; title?: string; summary: string[]; note?: string; touchesSettings: boolean }
type History = { keep: number; sets: HistorySet[] }
type SwitchReceipt = { id: string; at: string; kind: string; action: string; summary: string[]; recovery: string }
type SwitchReceipts = { keep: number; receipts: SwitchReceipt[] }

const KINDS: Array<[string, string]> = [
  ["core", "Locked core"],
  ["view", "Views"],
  ["agent", "Agents"],
  ["link-source", "Link sources"],
  ["warning", "Warnings"],
  ["route", "AI routes"],
  ["prompt", "Prompts"],
  ["profile", "Profiles"],
  ["pack", "Packs"],
]
const ORIGINS: Record<string, string> = { "built-in": "Built in", installed: "Installed", link: "From a link", folder: "Local folder", ai: "Made with AI", manifest: "Manifest" }
const message = (error: unknown) => (error as Error)?.message || String(error)
const when = (at: string) => { const date = new Date(at); return Number.isNaN(date.getTime()) ? at : date.toLocaleString() }

function PickLogo({ name, disabled, choose }: { name: string; disabled: boolean; choose: (logo: string | null) => void }) {
  const input = React.useRef<HTMLInputElement>(null)
  return <>
    <Button variant="outline" size="sm" aria-label={`Choose logo for ${name}`} disabled={disabled} onClick={() => input.current?.click()}>Choose logo</Button>
    <input ref={input} type="file" accept="image/png,image/webp,image/svg+xml" hidden onChange={(event) => {
      const file = event.target.files?.[0]
      event.target.value = ""
      if (!file) return
      if (file.size > 256 * 1024) return choose(null)
      const reader = new FileReader()
      reader.onloadend = () => choose(typeof reader.result === "string" ? reader.result : null)
      reader.readAsDataURL(file)
    }} />
  </>
}

export function Plugins() {
  const { state, set, run, keep } = usePanel()
  const [plugins, setPlugins] = React.useState<Plugin[] | null>(null)
  const [history, setHistory] = React.useState<History | null>(null)
  const [receipts, setReceipts] = React.useState<SwitchReceipts | null>(null)
  const [loadError, setLoadError] = React.useState("")
  const [historyError, setHistoryError] = React.useState("")
  const [receiptsError, setReceiptsError] = React.useState("")
  const [ops, setOps] = React.useState<Operation[]>([])
  const [title, setTitle] = React.useState("")
  const [answer, setAnswer] = React.useState<{ asked: string; result: Checked } | null>(null)
  const [editing, setEditing] = React.useState<{ id: string; text: string } | null>(null)
  const [pasting, setPasting] = React.useState<string | null>(null)
  const [pasteError, setPasteError] = React.useState("")
  const [reviewing, setReviewing] = React.useState(false)
  const stagedSets = { list: state.staged, error: state.stagedError }
  const waiting = (state.staged ?? []).filter((item) => !item.decision).length

  // The list and History are read again whenever a request ends, since any panel action can change them.
  React.useEffect(() => {
    if (state.busy) return
    let live = true
    // Read apart, so one failed read never hides what the other found.
    request("packdeck.plugins.list").then(
      (list) => { if (live) { setPlugins(list); setLoadError("") } },
      (error) => { if (live) setLoadError(message(error)) },
    )
    request("packdeck.plugins.history").then(
      (past) => { if (live) { setHistory(past); setHistoryError("") } },
      (error) => { if (live) setHistoryError(message(error)) },
    )
    request("packdeck.switch.receipts").then(
      (log) => { if (live) { setReceipts(log); setReceiptsError("") } },
      (error) => { if (live) setReceiptsError(message(error)) },
    )
    return () => { live = false }
  }, [state.busy, state.data])

  // Home's Review lands on the first set that still waits, once the list is drawn: a narrow window puts the change card
  // below it.
  React.useLayoutEffect(() => {
    if (!state.focusStaged || (plugins === null && !loadError)) return
    const card = document.querySelector<HTMLElement>("[data-staged][data-waiting]") ?? document.querySelector<HTMLElement>('[data-testid="staged-sets"]')
    card?.focus({ preventScroll: true })
    card?.scrollIntoView?.({ block: "start" })
    keep({ focusStaged: false })
  }, [state.focusStaged, plugins, loadError, keep])

  const payload = { ...(title.trim() ? { title: title.trim() } : {}), operations: ops }
  const asked = JSON.stringify(payload)
  // An answer about an earlier version of the set is never shown or applied.
  const checked = ops.length > 0 && answer?.asked === asked ? answer.result : null

  // The card shows the engine's check of the whole staged set, and Apply sends back its digest, so what applies is what
  // was shown.
  React.useEffect(() => {
    if (ops.length === 0 || state.busy) return
    let live = true
    request("packdeck.plugins.check", { set: JSON.parse(asked) }).then(
      (result) => { if (live) setAnswer({ asked, result }) },
      (error) => { if (live) setAnswer({ asked, result: { ok: false, steps: [], refusals: [{ n: 0, text: message(error) }], dependents: [], touchesSettings: false, digest: "" } }) },
    )
    return () => { live = false }
  }, [asked, state.busy])

  const staged = (id: string) => ops.find((o) => o.id === id && (o.op === "switch" || (o.op === "set" && o.key === "text")))
  const effective = (plugin: Plugin) => {
    if (ops.some((o) => o.op === "remove" && o.id === plugin.id)) return false
    const flip = ops.filter((o) => o.op === "switch" && o.id === plugin.id).at(-1)
    return flip ? flip.enabled === true : plugin.enabled
  }
  const toggle = (plugin: Plugin) => {
    const next = !effective(plugin)
    setOps((current) => {
      const rest = current.filter((o) => !(o.op === "switch" && o.id === plugin.id))
      // Putting a plugin back where it started stages nothing.
      return next === plugin.enabled ? rest : [...rest, { op: "switch", id: plugin.id, enabled: next }]
    })
  }
  const chooseLogo = (id: string, value: string | null) => {
    setOps((current) => {
      const rest = current.filter((o) => !(o.op === "set" && o.key === "logo" && o.id === id))
      if (rest.some((o) => o.op === "add" && o.id === id)) {
        return rest.map((o) => o.op === "add" && o.id === id ? { ...o, manifest: { ...(o.manifest as object), logo: value } } : o)
      }
      return [...rest, { op: "set", id, key: "logo", value }]
    })
  }
  const stageCopy = (plugin: Plugin, text: string) => {
    setOps((current) => [...current.filter((o) => !(o.op === "set" && o.id === plugin.id && o.key === "text")), { op: "set", id: plugin.id, key: "text", value: text }])
    setEditing(null)
  }
  const discard = () => { setOps([]); setTitle(""); setAnswer(null); setEditing(null); setPasting(null); setPasteError("") }
  // The pasted value is checked as written, so a malformed row or an unknown field is refused here and never staged.
  const review = async () => {
    setReviewing(true)
    try {
      const parsed = JSON.parse(pasting ?? "")
      const pasted = Array.isArray(parsed) ? { operations: parsed } : parsed
      const result: Checked = await request("packdeck.plugins.check", { set: pasted })
      const unreadable = result.refusals.find((item) => item.n === 0)
      if (unreadable) throw new Error(unreadable.text)
      setOps(result.prepared?.operations ?? pasted.operations)
      setTitle(pasted.title ?? "")
      setPasting(null)
      setPasteError("")
    } catch (error) { setPasteError(message(error)) }
    finally { setReviewing(false) }
  }
  const edit = async (plugin: Plugin) => {
    const kept = ops.find((o) => o.op === "set" && o.id === plugin.id)
    try {
      const text = typeof kept?.value === "string" ? kept.value : (await request("packdeck.plugins.prompt", { id: plugin.id.slice("prompt:".length) })).text
      setEditing({ id: plugin.id, text })
    } catch (error) { setLoadError(message(error)) }
  }
  const apply = () => void run(async () => {
    const applied = await request("packdeck.plugins.apply", { set: checked?.prepared ?? payload, digest: checked?.digest })
    discard()
    return applied
  }, "Applying plugin changes")
  const undo = (id: string) => void run(() => request("packdeck.plugins.undo", { id }), "Undoing plugin change")

  const grouped = KINDS.map(([kind, label]) => [kind, label, (plugins ?? []).filter((p) => p.kind === kind)] as const).filter(([, , list]) => list.length > 0)

  return (
    <div className="flex min-h-0 w-full flex-1 overflow-auto max-[900px]:flex-col">
      <div className="flex min-w-0 flex-1 flex-col gap-4 py-[18px] pr-[18px] pl-12 max-[900px]:pl-8" data-testid="plugin-list">
        {/* A narrow window puts the change card below the whole list, so a set the agent staged is pointed to here. */}
        {waiting > 0 ? (
          <div className="hidden items-center gap-2 rounded-lg border bg-card p-3 text-xs max-[900px]:flex">
            <span className="min-w-0 flex-1">{waiting === 1 ? "Your coding agent staged a set that waits for you on the change card." : `Your coding agent staged ${waiting} sets that wait for you on the change card.`}</span>
            <Button variant="outline" size="sm" onClick={() => document.querySelector('[data-testid="staged-sets"]')?.scrollIntoView({ block: "start" })}>Review</Button>
          </div>
        ) : null}
        <LocalViews />
        {loadError ? <Note>{loadError}</Note> : null}
        {loadError || historyError ? (
          <div className="flex items-center gap-2 rounded-lg border bg-card p-3 text-xs">
            <span className="min-w-0 flex-1">Restore settings takes back what Packdeck changed in each agent's settings, even when the list or History cannot be read.</span>
            <Button variant="outline" size="sm" onClick={() => set({ restoreOpen: true })}>Restore settings</Button>
          </div>
        ) : null}
        {plugins === null && !loadError ? <Note>Reading the plugin list…</Note> : null}
        {grouped.map(([kind, label, list]) => (
          <section key={kind} aria-label={label} className="flex flex-col gap-1.5">
            <Cap>{label} · {list.length}</Cap>
            <div className="overflow-hidden rounded-lg border bg-card">
              {list.map((plugin) => {
                const on = effective(plugin)
                const copy = plugin.kind === "prompt"
                const removing = ops.some((op) => op.id === plugin.id && op.op === "remove")
                return (
                  <div key={plugin.id} data-plugin={plugin.id} className="flex flex-col gap-2 px-3.5 py-2.5 not-first:border-t">
                    <div className="flex flex-wrap items-center gap-2">
                      {plugin.origin === "manifest" ? <AgentImage name={plugin.name} logo={plugin.logo} className="size-5" /> : plugin.kind === "agent" ? <HarnessIcon harness={plugin.id.slice(6)} className="size-5" /> : null}
                      <div className="flex min-w-0 flex-1 basis-36 flex-col">
                        <span className="flex flex-wrap items-center gap-1.5">
                          <b className="font-semibold [overflow-wrap:anywhere]">{plugin.name}</b>
                          <span className="font-mono text-[11px] text-muted-foreground [overflow-wrap:anywhere]">{plugin.id}</span>
                          {plugin.locked ? <Badge variant="secondary"><LockIcon className="size-3" />Locked</Badge> : null}
                          {plugin.settings.version && plugin.kind === "prompt" ? <Badge variant="brand">Your copy v{plugin.settings.version}</Badge> : null}
                          {removing ? <Badge variant="warning">Remove staged</Badge> : staged(plugin.id) || ops.some((o) => o.id === plugin.id && o.key === "logo") ? <Badge variant="warning">Staged</Badge> : null}
                        </span>
                        <span className="text-xs text-muted-foreground [overflow-wrap:anywhere]">{ORIGINS[plugin.origin] ?? plugin.origin}{plugin.detail ? ` · ${plugin.detail}` : ""}</span>
                        {plugin.id === CREW_ID && state.data?.crew?.state === "unknown" ? <span className="text-xs text-muted-foreground">{CREW_UNKNOWN}</span> : null}
                      </div>
                      {plugin.kind === "agent" && plugin.id !== CREW_ID ? <div className="flex items-center gap-1.5">
                        {!removing ? <PickLogo name={plugin.name} disabled={state.busy} choose={(logo) => chooseLogo(plugin.id, logo)} /> : null}
                        <Button variant="outline" size="sm" aria-label={`${removing ? "Keep" : "Remove"} ${plugin.name}`} disabled={state.busy} onClick={() => setOps((current) => [
                          ...current.filter((o) => o.id !== plugin.id), ...(removing ? [] : [{ op: "remove", id: plugin.id }]),
                        ])}>{removing ? "Keep" : "Remove"}</Button>
                      </div> : null}
                      {copy ? (
                        <Button variant="outline" size="sm" onClick={() => void edit(plugin)}>Edit copy</Button>
                      ) : null}
                      {plugin.id === "core:journal" ? (
                        <Button variant="outline" size="sm" onClick={() => set({ restoreOpen: true })}>Restore settings</Button>
                      ) : null}
                      {/* A prompt is edited and a pack is switched through a profile, so neither has a switch of its own. */}
                      {copy || plugin.kind === "pack" ? null : (
                        <PanelSwitch checked={on} label={`${plugin.name} ${on ? "on" : "off"}`} disabled={state.busy || plugin.locked || removing} onChange={() => toggle(plugin)} />
                      )}
                    </div>
                    {editing?.id === plugin.id ? (
                      <div className="flex flex-col gap-2">
                        <Textarea aria-label={`Your copy of ${plugin.name}`} rows={6} value={editing.text} onChange={(e) => setEditing({ id: plugin.id, text: e.target.value })} className="font-mono text-xs" />
                        <div className="flex gap-1.5">
                          <Button size="sm" disabled={!editing.text.trim()} onClick={() => stageCopy(plugin, editing.text)}>Stage copy</Button>
                          <Button size="sm" variant="outline" onClick={() => setEditing(null)}>Cancel</Button>
                        </div>
                      </div>
                    ) : null}
                  </div>
                )
              })}
            </div>
          </section>
        ))}
      </div>
      <aside className="flex w-[340px] shrink-0 flex-col gap-4 overflow-auto border-l p-[18px] max-[900px]:w-auto max-[900px]:border-t max-[900px]:border-l-0" aria-label="Change card and History">
        <section aria-label="Change card" data-testid="change-card" className="flex flex-col gap-2.5">
          <Cap>Change card</Cap>
          <StagedSets {...stagedSets} />
          {ops.length === 0 && pasting === null ? (
            <Note>Switch something to stage a change. Nothing is written until you press Apply.</Note>
          ) : null}
          {ops.length > 0 ? (
            <div className="flex flex-col gap-2 rounded-lg border bg-card p-3">
              <input aria-label="Name of this set" placeholder="Name of this set (optional)" value={title} onChange={(e) => setTitle(e.target.value)} className="h-8 rounded-md border bg-background px-2 text-xs" />
              <b className="font-semibold">{count(ops.length, "operation")}</b>
              {checked ? (
                <>
                  <ol className="flex list-decimal flex-col gap-1 pl-4 text-xs">
                    {checked.steps.map(({ text, agent }, i) => <li key={i} className="[overflow-wrap:anywhere]">
                      {text}
                      {agent ? <AgentStepDetail agent={agent}>
                        <PickLogo name={agent.record.name} disabled={state.busy} choose={(logo) => chooseLogo(agent.record.id, logo)} />
                      </AgentStepDetail> : null}
                    </li>)}
                  </ol>
                  {checked.refusals.map((item) => (
                    <div key={`${item.n}:${item.text}`} role="alert" className="rounded-md bg-destructive/10 px-2 py-1.5 text-xs text-destructive-foreground [overflow-wrap:anywhere]">
                      {item.n ? `Operation ${item.n}: ` : ""}{item.text}
                    </div>
                  ))}
                  {checked.ok ? <Note brand>The whole set checks out and applies in one step.</Note> : <Note>One refusal refuses the whole set, so nothing is written.</Note>}
                  {checked.dependents.map((d) => <Note key={d.id}><span className="font-mono">{d.id}</span> is still held by {d.heldBy.join(", ")}</Note>)}
                  {checked.touchesSettings ? <Note>This changes what an agent reads. Undo puts every file Packdeck changed back; agent commands it ran are not run backwards.</Note> : null}
                  {checked.note ? <Note>{checked.note}</Note> : null}
                </>
              ) : <Note>Checking…</Note>}
              <div className="flex gap-1.5">
                <Button disabled={state.busy || !checked?.ok} onClick={apply}>Apply</Button>
                <Button variant="outline" onClick={discard}>Discard</Button>
              </div>
            </div>
          ) : null}
          {pasting === null ? (
            <Button variant="outline" size="sm" onClick={() => setPasting("")} className="self-start">Paste a change set</Button>
          ) : (
            <div className="flex flex-col gap-2">
              <Textarea aria-label="Change set" disabled={reviewing} rows={8} placeholder='{"title": "…", "operations": [{"op": "switch", "id": "view:studio", "enabled": false}]}' value={pasting} onChange={(e) => setPasting(e.target.value)} className="font-mono text-xs" />
              {pasteError ? <div role="alert" className="text-xs text-destructive-foreground">{pasteError}</div> : null}
              <div className="flex gap-1.5">
                <Button size="sm" disabled={reviewing || !pasting.trim()} onClick={() => void review()}>{reviewing ? "Checking…" : "Review set"}</Button>
                <Button size="sm" variant="outline" disabled={reviewing} onClick={() => { setPasting(null); setPasteError("") }}>Cancel</Button>
              </div>
            </div>
          )}
        </section>
        <section aria-label="History" data-testid="plugin-history" className="flex flex-col gap-2">
          <Cap>Change set history · keeps the last {history?.keep ?? 20}</Cap>
          <Note>Applies from the Change card or confirmed profile switches appear here with Undo of the latest set.</Note>
          {historyError ? <Note>{historyError}</Note> : null}
          {history && history.sets.length === 0 ? <Note>No set applied yet.</Note> : null}
          {(history?.sets ?? []).map((item, i) => (
            <div key={item.id} data-set={item.id} className="flex flex-col gap-1.5 rounded-lg border bg-card p-3">
              <div className="flex items-center gap-2">
                <b className="min-w-0 flex-1 font-semibold [overflow-wrap:anywhere]">{item.title || item.summary[0]}</b>
                {i === 0 ? (
                  <Button size="sm" variant="outline" disabled={state.busy} onClick={() => undo(item.id)}><Undo2Icon data-icon="inline-start" />Undo</Button>
                ) : null}
              </div>
              <span className="text-xs text-muted-foreground">{when(item.at)}</span>
              <ul className="list-disc pl-4 text-xs">{item.summary.map((line, n) => <li key={n} className="[overflow-wrap:anywhere]">{line}</li>)}</ul>
              {item.note ? <span className="text-xs text-muted-foreground">{item.note}</span> : null}
            </div>
          ))}
        </section>
        <section aria-label="Direct switch receipts" data-testid="switch-receipts" className="flex flex-col gap-2">
          <Cap>Direct switch receipts · keeps the last {receipts?.keep ?? 20}</Cap>
          <Note>One-click switches on skills, packs, profiles, hooks, MCP servers and commands are recorded here. Switch an item back to reverse it, or use Restore agent settings (All agents also clears approvals, unless approvals.json cannot be read).</Note>
          {receiptsError ? <Note>{receiptsError}</Note> : null}
          {receipts && receipts.receipts.length === 0 ? <Note>No direct switches recorded yet.</Note> : null}
          {(receipts?.receipts ?? []).map((item) => (
            <div key={item.id} data-receipt={item.id} className="flex flex-col gap-1.5 rounded-lg border bg-card p-3">
              <div className="flex items-center gap-2">
                <b className="min-w-0 flex-1 font-semibold [overflow-wrap:anywhere]">{item.action}</b>
                <Badge variant="secondary" className="shrink-0 text-[10px]">{item.kind}</Badge>
              </div>
              <span className="text-xs text-muted-foreground">{when(item.at)}</span>
              <ul className="list-disc pl-4 text-xs">{item.summary.map((line, n) => <li key={n} className="[overflow-wrap:anywhere]">{line}</li>)}</ul>
              <span className="text-xs text-muted-foreground [overflow-wrap:anywhere]">{item.recovery}</span>
            </div>
          ))}
          <Button variant="outline" size="sm" className="self-start" onClick={() => set({ restoreOpen: true })}>Review Restore settings</Button>
        </section>
      </aside>
    </div>
  )
}
