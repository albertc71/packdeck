import * as React from "react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { usePanel } from "./panel-state"
import { routeLabel } from "./send-rule"
import { Cap } from "./parts"

declare global {
  interface Window { packdeckViewSupported?: boolean; packdeckLocalView?: (action: string, value?: string) => Promise<{ value: any; notes: string[] }> }
}
type Binding = { name: string; file: string; field: string; template: string }
type Point = { point?: "view" | "route" | "source" | "harness"; destination?: unknown; binding?: Binding }
type RecordView = Point & { id: string; enabled: boolean; approved: boolean; version: string; error?: string }
type Review = Point & { id: string; origin: string; version: string; digest: string; home: string; installation: string; policy: number }
type Skills = { id: string; agent: string; file: string; field: string; rows: { ref: string; name: string; enabled: boolean | null; problem: string | null }[] }
type Proposal = { skill: string; agent: string; file: string; field: string; enabled: boolean; change: { before: string; after: string } }
type Row = { id: string; name: string; enabled: boolean }
// Exactly what a yes allows, from the manifest's own destination.
function allows({ point, destination }: Point): string {
  if (point === "route") {
    const choices = (destination as { backend: string; model: string }[]).map(choice => `${routeLabel(choice.backend)} ${choice.model}`).join(", ")
    return `Chooses one of these for a request you Send through it: ${choices}. It is given only the kind of request (build, fix, review or mix), never its text, reply, sign-in or history, and it calls nothing itself.`
  }
  if (point === "source") return `Turns a link you enter into a source on ${destination}. It is given only that link and fetches nothing itself; Packdeck shows the source before downloading it.`
  return "Reads up to 256 opaque skill IDs and active profile membership in this library. Returns a list for the skill inspector. No network or file access."
}
const literal = (value: string) => JSON.stringify(value).replace(/[^ -~]/g, char => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`)

export function LocalViews() {
  const { state, actions, run } = usePanel()
  const call = window.packdeckLocalView
  const [list, setList] = React.useState<RecordView[]>([])
  const [source, setSource] = React.useState("")
  const [review, setReview] = React.useState<Review>()
  const [answer, setAnswer] = React.useState("")
  const [view, setView] = React.useState<{ id: string; rows: Row[] }>()
  const [skills, setSkills] = React.useState<Skills>()
  const [proposal, setProposal] = React.useState<Proposal>()
  const [message, setMessage] = React.useState("")
  const [pending, setPending] = React.useState("")
  const sequence = React.useRef(0)
  // A refresh adds what it says beside the message already shown, never in its place, and says each line once.
  const add = (...lines: string[]) => setMessage(message => [...new Set([...message.split("\n"), ...lines])].filter(Boolean).join("\n"))
  React.useEffect(() => {
    if (!call) return
    const refresh = () => {
      const n = sequence.current
      call("list").then(({ value, notes }) => {
        if (n !== sequence.current) return
        setList(value)
        add(...notes)
      }, error => { if (n === sequence.current) add(error.message) })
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
    let switched = false
    try {
      const { value: result, notes } = await call(action, value)
      if (n !== sequence.current) return
      if (action === "navigate") {
        add(...notes)
        if (result) actions.openReader(result.pack, result.name, result.relativePath)
        return
      }
      setAnswer("")
      setReview(action === "review" ? result : undefined)
      setProposal(action === "propose" ? result : undefined)
      // A proposal stays under the list it was chosen from.
      if (action !== "propose") setSkills(action === "skills" ? { id: value, ...result } : undefined)
      switched = action === "switch"
      let said = switched ? `Switched ${result.skill} ${result.enabled ? "on" : "off"} for ${result.agent}. To load the change: ${result.reload}. Undo is in History.` : ""
      setView(action === "open" ? { id: value, rows: result } : undefined)
      if (action === "add") setSource("")
      if (result?.notice) said = result.notice
      add(said, ...notes)
    } catch (error) {
      if (n !== sequence.current) return
      setMessage((error as Error).message)
      setView(undefined)
      setReview(undefined)
      setSkills(undefined)
      setProposal(undefined)
      setAnswer("")
    } finally {
      if (n === sequence.current) {
        setPending("")
        try {
          const { value: records, notes } = await call("list")
          if (n === sequence.current) {
            setList(records)
            add(...notes)
          }
        } catch (error) { if (n === sequence.current) add((error as Error).message) }
      }
      // History and the library are read again, as after any other change. Only after the list: this process retires a
      // lock its switch could not release, which the engine's own process would otherwise find busy.
      if (switched) void run(() => undefined, "Refreshing library")
    }
  }
  const control = (action: string, label: string, value: string, disabled = false) => (
    <Button variant={action === "apply" || action === "open" || action === "skills" || action === "switch" ? "default" : "outline"} size="sm" data-local-view={action}
      disabled={disabled || (action !== "deny" && action !== "off" && (!!pending || state.busy))}
      onClick={() => void act(action, value)}>{label}</Button>
  )
  return <section aria-label="Local code plugins" className="flex flex-col gap-2 text-xs [overflow-wrap:anywhere]">
    <Cap>Local code plugins · {list.length}</Cap>
    <div className="flex flex-col gap-2 rounded-lg border bg-card p-3">
      {window.packdeckViewSupported ? <>
        <p className="text-muted-foreground">Add a local WebAssembly folder holding a view, a skill switch, an AI route or a link source parser. Code stays off until you approve it and runs only when you use it.</p>
        <div className="flex items-center gap-2">
          <Input aria-label="Local plugin folder" placeholder="Absolute folder path" value={source} onChange={e => setSource(e.target.value)} />
          {control("add", "Add plugin", source, !source)}
        </div>
      </> : <p>Code off: only the Linux x64 worker is verified.</p>}
      {message && <p role="alert" className="whitespace-pre-wrap">{message}</p>}
      {list.map(item => <div key={item.id} className="flex flex-col gap-2 border-t pt-2">
        <div className="flex flex-wrap items-center gap-2">
          <strong className="font-mono">{item.id}</strong><span>{item.version}</span>
          {item.point && <span className="text-muted-foreground">{item.point === "view" ? "View" : item.point === "harness" ? "Skill switch" : item.point === "route" ? "AI route" : "Link source parser"}</span>}
          <span className="text-muted-foreground">{item.enabled ? "On" : item.approved ? "Paused" : "Off"}</span>
        </div>
        {item.error && <p>{item.error}</p>}
        <div className="flex flex-wrap gap-1.5">
          {window.packdeckViewSupported && !item.error && !item.approved && control("review", "Review", item.id)}
          {window.packdeckViewSupported && item.enabled && (item.point === "harness" ? control("skills", "Choose skill", item.id) : item.point === "view" && control("open", "Open view", item.id))}
          {window.packdeckViewSupported && item.approved && control(item.enabled ? "off" : "on", item.enabled ? "Off" : "Resume", item.id)}
          {control("deny", "Revoke", item.id)}{control("remove", "Remove", item.id)}
        </div>
        {review?.id === item.id && <div className="flex flex-col gap-2 rounded-md border bg-background p-3" data-testid="local-review">
          <b>Packdeck · Review {review.id} v{review.version}</b>
          {review.binding ? <>
            <p>Switches one skill at a time for {review.binding.name}. The code sees an opaque skill ID with its current and new on/off state, never file contents or names. No network or file access.</p>
            <p>Settings file <code>{literal(review.binding.file)}</code><br />Field <code>{review.binding.field}</code> · Template <code>{review.binding.template}</code></p>
            <p>Packdeck shows the exact change and writes it only when you press Apply.</p>
          </> : <p>{allows(review)}</p>}
          <p>Source <code>{literal(review.origin)}</code><br />Library <code>{literal(review.home)}</code></p>
          <p>Installation <code>{review.installation}</code> · Policy {review.policy}</p>
          <p>SHA-256 <code>{review.digest}</code><br />This identifies the bytes, not the author.</p>
          <label htmlFor="local-view-answer">Type yes to allow this code</label>
          <div className="flex flex-wrap items-center gap-2">
            <Input className="w-24" id="local-view-answer" data-package={item.id} autoComplete="off" value={answer} onChange={e => setAnswer(e.target.value)} onPaste={e => e.preventDefault()} onDrop={e => e.preventDefault()} />
            {control("apply", "Apply", item.id, answer !== "yes")}{control("close", "Cancel", "")}
          </div>
        </div>}
        {skills?.id === item.id && <section aria-label="Skill switches" className="flex flex-col gap-2 rounded-md border bg-background p-3">
          <b>{skills.agent} skills</b>
          <p className="text-muted-foreground"><code>{literal(skills.file)}</code> · <code>{skills.field}</code></p>
          {skills.rows.map(row => <div key={row.ref} className="flex flex-wrap items-center justify-between gap-2 py-1">
            <span><code>{literal(row.name)}</code> <span className="text-muted-foreground">{row.enabled === null ? row.problem : row.enabled ? "On" : "Off"}</span></span>
            {row.enabled !== null && control("propose", row.enabled ? "Turn off" : "Turn on", row.ref)}
          </div>)}
          {proposal && <section aria-label="Change to apply" className="flex flex-col gap-2 rounded-md border p-3" data-testid="switch-preview">
            <b>Turn {literal(proposal.skill)} {proposal.enabled ? "on" : "off"} for {proposal.agent}</b>
            <p><code>{literal(proposal.file)}</code> · <code>{proposal.field}</code></p>
            <span className="text-muted-foreground">Now</span>
            <pre className="overflow-x-auto rounded border bg-card p-2 whitespace-pre-wrap" aria-label="Before">{proposal.change.before}</pre>
            <span className="text-muted-foreground">After Apply</span>
            <pre className="overflow-x-auto rounded border bg-card p-2 whitespace-pre-wrap" aria-label="After">{proposal.change.after}</pre>
            <div className="flex gap-2">{control("switch", "Apply", item.id)}{control("close", "Cancel", "")}</div>
          </section>}
          {!proposal && control("close", "Close skills", "")}
        </section>}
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
