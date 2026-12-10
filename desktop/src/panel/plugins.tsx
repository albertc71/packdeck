// Plugins: the one list of what Packdeck is made of, a change card that checks a set of operations as a whole before it
// applies, and History with Undo of the newest set.
import * as React from "react"

import { LockIcon, Undo2Icon } from "@/components/icons"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Textarea } from "@/components/ui/textarea"

import { count, request } from "./model"
import { usePanel } from "./panel-state"
import { Cap, Note, PanelSwitch } from "./parts"

type Plugin = { id: string; kind: string; name: string; origin: string; enabled: boolean; settings: Record<string, string>; locked: boolean; detail?: string }
type Operation = { op: string; id?: string; enabled?: boolean; key?: string; value?: string | null; [more: string]: unknown }
type Checked = { ok: boolean; steps: Array<{ text: string }>; refusals: Array<{ n: number; text: string }>; dependents: Array<{ id: string; heldBy: string[] }>; undoable: boolean; undoNote?: string; touchesSettings: boolean }
type HistorySet = { id: string; at: string; title?: string; summary: string[] | string; undoable: boolean; undoNote?: string; touchesSettings: boolean }
type History = { keep: number; sets: HistorySet[] }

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

export function Plugins() {
  const { state, run } = usePanel()
  const [plugins, setPlugins] = React.useState<Plugin[] | null>(null)
  const [history, setHistory] = React.useState<History | null>(null)
  const [loadError, setLoadError] = React.useState("")
  const [ops, setOps] = React.useState<Operation[]>([])
  const [title, setTitle] = React.useState("")
  const [checked, setChecked] = React.useState<Checked | null>(null)
  const [editing, setEditing] = React.useState<{ id: string; text: string } | null>(null)
  const [pasting, setPasting] = React.useState<string | null>(null)
  const [pasteError, setPasteError] = React.useState("")

  // The list and History are read again whenever a request ends, since any panel action can change them.
  React.useEffect(() => {
    if (state.busy) return
    let live = true
    Promise.all([request("packdeck.plugins.list"), request("packdeck.plugins.history")]).then(
      ([list, past]) => { if (live) { setPlugins(list); setHistory(past); setLoadError("") } },
      (error) => { if (live) setLoadError(message(error)) },
    )
    return () => { live = false }
  }, [state.busy, state.data])

  // The card shows the engine's check of the whole staged set, so what it says is what Apply will do.
  React.useEffect(() => {
    if (ops.length === 0) { setChecked(null); return }
    let live = true
    request("packdeck.plugins.check", { set: { ...(title.trim() ? { title: title.trim() } : {}), operations: ops } }).then(
      (result) => { if (live) setChecked(result) },
      (error) => { if (live) setChecked({ ok: false, steps: [], refusals: [{ n: 0, text: message(error) }], dependents: [], undoable: true, touchesSettings: false }) },
    )
    return () => { live = false }
  }, [ops, title])

  const staged = (id: string) => ops.find((o) => o.id === id && (o.op === "switch" || (o.op === "set" && o.key === "text")))
  const effective = (plugin: Plugin) => {
    const flip = ops.findLast((o) => o.op === "switch" && o.id === plugin.id)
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
  const stageCopy = (plugin: Plugin, text: string) => {
    setOps((current) => [...current.filter((o) => !(o.op === "set" && o.id === plugin.id && o.key === "text")), { op: "set", id: plugin.id, key: "text", value: text }])
    setEditing(null)
  }
  const discard = () => { setOps([]); setTitle(""); setEditing(null); setPasting(null); setPasteError("") }
  const review = () => {
    try {
      const parsed = JSON.parse(pasting ?? "")
      const list = Array.isArray(parsed) ? parsed : parsed?.operations
      if (!Array.isArray(list)) throw new Error('a change set is {"operations": [...]}')
      setOps(list as Operation[])
      setTitle(typeof parsed?.title === "string" ? parsed.title : "")
      setPasting(null)
      setPasteError("")
    } catch (error) { setPasteError(message(error)) }
  }
  const apply = () => void run(async () => {
    const applied = await request("packdeck.plugins.apply", { set: { ...(title.trim() ? { title: title.trim() } : {}), operations: ops } })
    discard()
    return { report: { effects: applied.steps ?? [] } }
  })
  const undo = () => void run(async () => {
    const undone = await request("packdeck.plugins.undo")
    return { report: { effects: undone.steps ?? [] } }
  })

  const grouped = KINDS.map(([kind, label]) => [kind, label, (plugins ?? []).filter((p) => p.kind === kind)] as const).filter(([, , list]) => list.length > 0)

  return (
    <div className="flex min-h-0 w-full flex-1 overflow-auto max-[900px]:flex-col">
      <div className="flex min-w-0 flex-1 flex-col gap-4 p-[18px]" data-testid="plugin-list">
        {loadError ? <Note>{loadError}</Note> : null}
        {plugins === null && !loadError ? <Note>Reading the plugin list…</Note> : null}
        {grouped.map(([kind, label, list]) => (
          <section key={kind} aria-label={label} className="flex flex-col gap-1.5">
            <Cap>{label} · {list.length}</Cap>
            <div className="overflow-hidden rounded-lg border bg-card">
              {list.map((plugin) => {
                const on = effective(plugin)
                const copy = plugin.kind === "prompt"
                return (
                  <div key={plugin.id} data-plugin={plugin.id} className="flex flex-col gap-2 px-3.5 py-2.5 not-first:border-t">
                    <div className="flex items-center gap-3">
                      <div className="flex min-w-0 flex-1 flex-col">
                        <span className="flex flex-wrap items-center gap-1.5">
                          <b className="font-semibold [overflow-wrap:anywhere]">{plugin.name}</b>
                          <span className="font-mono text-[11px] text-muted-foreground">{plugin.id}</span>
                          {plugin.locked ? <Badge variant="secondary"><LockIcon className="size-3" />Locked</Badge> : null}
                          {plugin.settings.version && plugin.kind === "prompt" ? <Badge variant="brand">Your copy v{plugin.settings.version}</Badge> : null}
                          {staged(plugin.id) ? <Badge variant="warning">Staged</Badge> : null}
                        </span>
                        <span className="text-xs text-muted-foreground [overflow-wrap:anywhere]">{ORIGINS[plugin.origin] ?? plugin.origin}{plugin.detail ? ` · ${plugin.detail}` : ""}</span>
                      </div>
                      {copy ? (
                        <Button variant="outline" size="sm" disabled={state.busy} onClick={() => setEditing({ id: plugin.id, text: plugin.settings.text ?? "" })}>Edit copy</Button>
                      ) : null}
                      <PanelSwitch checked={on} label={`${plugin.name} ${on ? "on" : "off"}`} disabled={state.busy || plugin.locked} onChange={() => toggle(plugin)} />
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
                    {checked.steps.map((step, i) => <li key={i} className="[overflow-wrap:anywhere]">{step.text}</li>)}
                  </ol>
                  {checked.refusals.map((item) => (
                    <div key={`${item.n}:${item.text}`} role="alert" className="rounded-md bg-destructive/10 px-2 py-1.5 text-xs text-destructive-foreground [overflow-wrap:anywhere]">
                      {item.n ? `Operation ${item.n}: ` : ""}{item.text}
                    </div>
                  ))}
                  {checked.ok ? <Note brand>The whole set checks out and applies in one step.</Note> : <Note>One refusal refuses the whole set, so nothing is written.</Note>}
                  {checked.dependents.map((d) => <Note key={d.id}><span className="font-mono">{d.id}</span> is still held by {d.heldBy.join(", ")}</Note>)}
                  {checked.touchesSettings ? <Note>This changes what an agent reads. Undo puts it back through the settings journal; only Restore removes the backups the journal kept.</Note> : null}
                  {!checked.undoable ? <Note>{checked.undoNote ?? "This set cannot be undone."}</Note> : null}
                </>
              ) : <Note>Checking…</Note>}
              <div className="flex gap-1.5">
                <Button disabled={state.busy || !checked?.ok} onClick={apply}>Apply</Button>
                <Button variant="outline" disabled={state.busy} onClick={discard}>Discard</Button>
              </div>
            </div>
          ) : null}
          {pasting === null ? (
            <Button variant="outline" size="sm" disabled={state.busy} onClick={() => setPasting("")} className="self-start">Paste a change set</Button>
          ) : (
            <div className="flex flex-col gap-2">
              <Textarea aria-label="Change set" rows={8} placeholder='{"title": "…", "operations": [{"op": "switch", "id": "view:studio", "enabled": false}]}' value={pasting} onChange={(e) => setPasting(e.target.value)} className="font-mono text-xs" />
              {pasteError ? <div role="alert" className="text-xs text-destructive-foreground">{pasteError}</div> : null}
              <div className="flex gap-1.5">
                <Button size="sm" disabled={!pasting.trim()} onClick={review}>Review set</Button>
                <Button size="sm" variant="outline" onClick={() => { setPasting(null); setPasteError("") }}>Cancel</Button>
              </div>
            </div>
          )}
        </section>
        <section aria-label="History" data-testid="plugin-history" className="flex flex-col gap-2">
          <Cap>History · keeps the last {history?.keep ?? 20}</Cap>
          {history && history.sets.length === 0 ? <Note>No set applied yet.</Note> : null}
          {(history?.sets ?? []).map((item, i) => (
            <div key={item.id} data-set={item.id} className="flex flex-col gap-1.5 rounded-lg border bg-card p-3">
              <div className="flex items-center gap-2">
                <b className="min-w-0 flex-1 font-semibold [overflow-wrap:anywhere]">{item.title || (Array.isArray(item.summary) ? item.summary[0] : item.summary)}</b>
                {i === 0 ? (
                  <Button size="sm" variant="outline" disabled={state.busy || !item.undoable} onClick={undo}><Undo2Icon data-icon="inline-start" />Undo</Button>
                ) : null}
              </div>
              <span className="text-xs text-muted-foreground">{when(item.at)}</span>
              {Array.isArray(item.summary) ? <ul className="list-disc pl-4 text-xs">{item.summary.map((line, n) => <li key={n} className="[overflow-wrap:anywhere]">{line}</li>)}</ul> : null}
              {!item.undoable && item.undoNote ? <span className="text-xs text-muted-foreground">{item.undoNote}</span> : null}
            </div>
          ))}
        </section>
      </aside>
    </div>
  )
}
