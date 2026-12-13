// A change card's parts shared by Ask Packdeck's answers and the sets a coding agent staged: the operations in plain
// words, the plugin list's fresh check that Apply binds to, and the checks as the card shows them. Kept apart from
// Ask Packdeck so the Plugins view does not load it.
import * as React from "react"

import { count, request } from "./model"
import { usePanel, type ChangeOperation, type ChangeSet, type Checked, type PlanRecord } from "./panel-state"
import { AgentStepDetail, Cap, Note, type AgentStep } from "./parts"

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

// The engine's check of an undecided set, read again whenever the library may have changed: after a request, and when
// the window comes back into focus, since a command or an agent can change it from outside. Apply sends its digest, so
// what applies is what the card shows. Each answer is tagged with the inputs it was asked for, and checking is worked
// out while rendering, so the very render in which those inputs change already holds Apply back until the new answer
// arrives; the last check stays on screen meanwhile, so the card does not flash on every focus. A decided set is not
// checked again.
export function useFreshCheck(open: boolean, name: string, input: Record<string, unknown>): { fresh: Checked | null; checking: boolean; checkError: string } {
  const { state } = usePanel()
  const [answer, setAnswer] = React.useState<{ for: object; fresh: Checked | null; error: string } | null>(null)
  const [focused, setFocused] = React.useState(0)
  const asked = JSON.stringify(input)
  React.useEffect(() => {
    if (!open) return
    const again = () => setFocused((n) => n + 1)
    window.addEventListener("focus", again)
    return () => window.removeEventListener("focus", again)
  }, [open])
  // A new object whenever anything the check depends on changes; an answer counts only for the object it was asked for.
  const current = React.useMemo(() => ({}), [open, name, asked, state.data, state.busy, focused])
  React.useEffect(() => {
    if (!open || state.busy) return
    let live = true
    request(name, JSON.parse(asked)).then(
      (result: Checked) => { if (live) setAnswer({ for: current, fresh: result, error: "" }) },
      (error: unknown) => { if (live) setAnswer({ for: current, fresh: null, error: (error as Error)?.message || String(error) }) })
    return () => { live = false }
  }, [current])
  return { fresh: open ? answer?.fresh ?? null : null, checking: open && (state.busy || answer?.for !== current), checkError: answer?.error ?? "" }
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
