import * as React from "react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { usePanel } from "./panel-state"
import { Cap } from "./parts"

declare global {
  interface Window { packdeckViewSupported?: boolean; packdeckLocalView?: (action: string, value?: string) => Promise<any> }
}
type RecordView = { id: string; enabled: boolean; approved: boolean; version: string; error?: string }
type Review = { id: string; origin: string; version: string; digest: string; home: string; installation: string; policy: number }
type Row = { id: string; name: string; enabled: boolean }
const literal = (value: string) => JSON.stringify(value).replace(/[^ -~]/g, char => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`)

export function LocalViews() {
  const { state, actions } = usePanel()
  const call = window.packdeckLocalView
  const [list, setList] = React.useState<RecordView[]>([])
  const [source, setSource] = React.useState("")
  const [review, setReview] = React.useState<Review>()
  const [answer, setAnswer] = React.useState("")
  const [view, setView] = React.useState<{ id: string; rows: Row[] }>()
  const [message, setMessage] = React.useState("")
  const [pending, setPending] = React.useState("")
  const sequence = React.useRef(0)
  React.useEffect(() => {
    if (!call) return
    const refresh = () => {
      const n = sequence.current
      call("list").then(value => { if (n === sequence.current) setList(value) }, error => { if (n === sequence.current) setMessage(error.message) })
    }
    refresh()
    window.addEventListener("focus", refresh)
    return () => {
      window.removeEventListener("focus", refresh)
      sequence.current++
      void call("close")
    }
  }, [call])
  if (!call) return null
  const act = async (action: string, value: string) => {
    const n = ++sequence.current
    setPending(action)
    setMessage("")
    try {
      const result = await call(action, value)
      if (n !== sequence.current) return
      if (action === "navigate") {
        if (result) actions.openReader(result.pack, result.name, result.relativePath)
        return
      }
      setAnswer("")
      setReview(action === "review" ? result : undefined)
      setView(action === "open" ? { id: value, rows: result } : undefined)
      if (action === "add") setSource("")
      if (result?.notice) setMessage(result.notice)
    } catch (error) {
      if (n !== sequence.current) return
      setMessage((error as Error).message)
      setView(undefined)
      setReview(undefined)
      setAnswer("")
    } finally {
      if (n === sequence.current) {
        setPending("")
        try {
          const records = await call("list")
          if (n === sequence.current) setList(records)
        } catch (error) { if (n === sequence.current) setMessage((error as Error).message) }
      }
    }
  }
  const control = (action: string, label: string, value: string, disabled = false) => (
    <Button variant={action === "apply" || action === "open" ? "default" : "outline"} size="sm" data-local-view={action}
      disabled={disabled || (action !== "deny" && action !== "off" && (!!pending || state.busy))}
      onClick={() => void act(action, value)}>{label}</Button>
  )
  return <section aria-label="Local code views" className="flex flex-col gap-2 text-xs [overflow-wrap:anywhere]">
    <Cap>Local code views · {list.length}</Cap>
    <div className="flex flex-col gap-2 rounded-lg border bg-card p-3">
      {window.packdeckViewSupported ? <>
        <p className="text-muted-foreground">Add a local WebAssembly folder. Code stays off until you approve it and runs only when you open the view.</p>
        <div className="flex items-center gap-2">
          <Input aria-label="Local view folder" placeholder="Absolute folder path" value={source} onChange={e => setSource(e.target.value)} />
          {control("add", "Add view", source, !source)}
        </div>
      </> : <p>Code off: only the Linux x64 worker is verified.</p>}
      {message && <p role="alert">{message}</p>}
      {list.map(item => <div key={item.id} className="flex flex-col gap-2 border-t pt-2">
        <div className="flex flex-wrap items-center gap-2">
          <strong className="font-mono">{item.id}</strong><span>{item.version}</span>
          <span className="text-muted-foreground">{item.enabled ? "On" : item.approved ? "Paused" : "Off"}</span>
        </div>
        {item.error && <p>{item.error}</p>}
        <div className="flex flex-wrap gap-1.5">
          {window.packdeckViewSupported && !item.error && !item.approved && control("review", "Review", item.id)}
          {window.packdeckViewSupported && item.enabled && control("open", "Open view", item.id)}
          {window.packdeckViewSupported && item.approved && control(item.enabled ? "off" : "on", item.enabled ? "Off" : "Resume", item.id)}
          {control("deny", "Revoke", item.id)}{control("remove", "Remove", item.id)}
        </div>
        {review?.id === item.id && <div className="flex flex-col gap-2 rounded-md border bg-background p-3" data-testid="local-review">
          <b>Packdeck · Review {review.id} v{review.version}</b>
          <p>Reads up to 256 opaque skill IDs and active profile membership in this library. Returns a list for the skill inspector. No network or file access.</p>
          <p>Source <code>{literal(review.origin)}</code><br />Library <code>{literal(review.home)}</code></p>
          <p>Installation <code>{review.installation}</code> · Policy {review.policy}</p>
          <p>SHA-256 <code>{review.digest}</code><br />This identifies the bytes, not the author.</p>
          <label htmlFor="local-view-answer">Type yes to allow this code</label>
          <div className="flex flex-wrap items-center gap-2">
            <Input className="w-24" id="local-view-answer" data-package={item.id} autoComplete="off" value={answer} onChange={e => setAnswer(e.target.value)} onPaste={e => e.preventDefault()} onDrop={e => e.preventDefault()} />
            {control("apply", "Apply", item.id, answer !== "yes")}{control("close", "Cancel", "")}
          </div>
        </div>}
        {view?.id === item.id && <section aria-label="Plugin result" className="flex flex-col gap-2 rounded-md border bg-background p-3">
          <b>Plugin view · {view.id}</b>
          {!view.rows.length && <p>No skills in this view.</p>}
          {[true, false].map(enabled => {
            const rows = view.rows.filter(row => row.enabled === enabled)
            return rows.length ? <div key={String(enabled)}>
              <Cap>{enabled ? "In active profiles" : "Outside active profiles"}</Cap>
              {rows.map(row => <div key={row.id} className="flex items-center justify-between gap-2 py-1">
                <code>Skill {literal(row.name)}</code>{control("navigate", "Inspect skill", row.id)}
              </div>)}
            </div> : null
          })}
          {control("close", "Close view", "")}
        </section>}
      </div>)}
    </div>
  </section>
}
