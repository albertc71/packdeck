// Change sets the person's own coding agent staged with `packdeck plugins stage <file>`, each on a change card in the
// Plugins view: what the set does, the plugin list's fresh check and the file the agent wrote. Nothing changes until
// the person presses Apply here, which sends the digest of the check on screen; Undo then takes the set back through
// History.
import * as React from "react"

import { Undo2Icon, XIcon } from "@/components/icons"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"

import { request } from "./model"
import { usePanel, type ChangeSet, type PlanRecord } from "./panel-state"
import { Note } from "./parts"
import { SetChecks, useFreshCheck } from "./set-checks"

export type StagedSet = { id: string; at: string; agentMade: true; name: string; file: string; set: ChangeSet; checked: PlanRecord["checked"]; decision?: "applied" | "undone" | "unconfirmed"; decidedAt?: string; history?: string }

const OUTCOME: Record<NonNullable<StagedSet["decision"]>, string> = { applied: "Applied", undone: "Applied, then undone", unconfirmed: "Not recorded" }
const when = (at: string) => { const date = new Date(at); return Number.isNaN(date.getTime()) ? at : date.toLocaleString() }

// The staged sets, read again whenever a request ends and whenever the window comes back into focus, since the agent
// stages them from outside the app.
export function useStagedSets(): { list: StagedSet[] | null; error: string } {
  const { state } = usePanel()
  const [list, setList] = React.useState<StagedSet[] | null>(null)
  const [error, setError] = React.useState("")
  const [focused, setFocused] = React.useState(0)
  React.useEffect(() => {
    const again = () => setFocused((n) => n + 1)
    window.addEventListener("focus", again)
    return () => window.removeEventListener("focus", again)
  }, [])
  React.useEffect(() => {
    if (state.busy) return
    let live = true
    request("packdeck.plugins.staged").then(
      (found: StagedSet[]) => { if (live) { setList(found); setError("") } },
      (failure: unknown) => { if (live) setError((failure as Error)?.message || String(failure)) })
    return () => { live = false }
  }, [state.busy, state.data, focused])
  return { list, error }
}

function StagedCard({ item }: { item: StagedSet }) {
  const { state, run } = usePanel()
  const open = !item.decision
  const { fresh, checking, checkError } = useFreshCheck(open, "packdeck.plugins.staged.check", { id: item.id })
  const title = item.set.title || item.name
  const outcome = (result: { applied?: { effects?: string[]; commands?: unknown[] }; undone?: { effects?: string[]; commands?: unknown[] }; warning?: string }) => {
    const done = result.applied ?? result.undone
    return { effects: [...(done?.effects ?? []), ...(result.warning ? [result.warning] : [])], commands: done?.commands ?? [] }
  }
  const decide = (decision: "apply" | "discard") => void run(async () => outcome(await request("packdeck.plugins.staged.decide", { id: item.id, decision, ...(decision === "apply" ? { digest: fresh!.digest } : {}) })))
  const undo = () => void run(async () => outcome(await request("packdeck.plugins.staged.undo", { id: item.id })))
  const close = () => void run(async () => { await request("packdeck.plugins.staged.close", { id: item.id }); return { effects: [] } })
  return (
    <div role="group" aria-label={`Staged set ${title}`} data-testid="staged-change-card" data-staged={item.id} className="flex flex-col gap-2 rounded-lg border bg-card p-3">
      <div className="flex flex-wrap items-center gap-2">
        <b className="min-w-0 flex-1 basis-40 font-semibold [overflow-wrap:anywhere]">{title}</b>
        {item.decision ? <Badge variant={item.decision === "applied" ? "success" : "secondary"}>{OUTCOME[item.decision]}</Badge> : <Badge variant="warning">Waiting for you</Badge>}
      </div>
      <span className="text-xs text-muted-foreground">Staged by your coding agent · {when(item.at)}</span>
      <SetChecks set={item.set} kept={item.checked} open={open} fresh={fresh} checkError={checkError} keptWhen="when it was staged" />
      {item.decision === "unconfirmed" ? <Note>Apply was pressed, but its outcome was not recorded. Check History before anything else.</Note> : null}
      <details className="text-xs">
        <summary className="cursor-pointer [overflow-wrap:anywhere]">Staged file <span className="font-mono">{item.name}</span></summary>
        <pre aria-label="Staged file" tabIndex={0} className="mt-1 max-h-60 overflow-auto rounded-md bg-muted px-2.5 py-2 font-mono text-[11px] whitespace-pre-wrap [overflow-wrap:anywhere]">{item.file}</pre>
      </details>
      {open ? (
        <div className="flex gap-1.5">
          <Button size="sm" disabled={state.busy || checking || fresh?.ok !== true} onClick={() => decide("apply")}>Apply</Button>
          <Button size="sm" variant="outline" disabled={state.busy} onClick={() => decide("discard")}>Discard</Button>
        </div>
      ) : (
        <div className="flex gap-1.5">
          {item.decision === "applied" ? <Button size="sm" variant="outline" disabled={state.busy} onClick={undo}><Undo2Icon data-icon="inline-start" />Undo</Button> : null}
          <Button size="sm" variant="ghost" disabled={state.busy} onClick={close}><XIcon data-icon="inline-start" />Close</Button>
        </div>
      )}
    </div>
  )
}

export function StagedSets({ list, error }: { list: StagedSet[] | null; error: string }) {
  if (error) return <Note>{`The sets your coding agent staged could not be read: ${error}`}</Note>
  if (!list?.length) return null
  return (
    <section aria-label="Staged by your coding agent" data-testid="staged-sets" className="flex flex-col gap-2">
      {list.map((item) => <StagedCard key={item.id} item={item} />)}
    </section>
  )
}
