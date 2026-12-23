// The dialogs any screen can open: a new profile, and putting the agents' settings back.
import * as React from "react"

import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"

import { agentReach } from "./home-model"
import { Fold, MEDIUM, Refusal, Sheet, SheetEnd } from "./home-parts"
import { count, request } from "./model"
import { usePanel } from "./panel-state"

export function CreateProfileDialog() {
  const { state, set, run, actions } = usePanel()
  const missingName = state.error === "Enter a profile name."
  const create = () => void run(async () => {
    const name = state.name.trim()
    if (!name) throw new Error("Enter a profile name.")
    await request("packdeck.profile.create", { name })
    set({ name: "", create: false, view: "profiles", profileOpen: name, selected: name, target: name })
  }, state.name.trim() ? `Creating profile ${state.name.trim()}` : "Creating profile")
  return (
    <Sheet title="New profile" description="A profile is a set of skills you turn on and off together." busy={state.busy} onClose={actions.cancelCreate}>
      <form aria-label="Create profile" onSubmit={(event) => { event.preventDefault(); create() }}>
        <Input id="input-name" className="mt-3.5 h-[38px] rounded-[9px] px-3" aria-label="Profile name" placeholder="Name, such as Writing" autoFocus aria-invalid={missingName}
          value={state.name} onChange={(event) => set({ name: event.target.value, ...(missingName ? { error: "" } : {}) })} />
        {state.error ? <Refusal>{state.error}</Refusal> : null}
        <SheetEnd>
          <Button type="button" variant="outline" className={MEDIUM} disabled={state.busy} onClick={actions.cancelCreate}>Cancel</Button>
          <Button type="submit" variant="brand" className={MEDIUM} disabled={state.busy}>Create</Button>
        </SheetEnd>
      </form>
    </Sheet>
  )
}

export function RestoreDialog() {
  const { state, set, run, agents } = usePanel()
  const [refused, setRefused] = React.useState("")
  const { reached, unreached } = agentReach(agents)
  const n = reached.length + unreached.length
  const close = () => set({ restoreOpen: false })
  const restore = () => void run(async () => {
    setRefused("")
    const result = await request("packdeck.restore").catch((error: unknown) => {
      setRefused((error as Error)?.message || String(error))
      throw error
    })
    set({ restoreOpen: false, firstDone: null })
    return result
  }, "Restoring settings", { text: "Agent settings are back to before Packdeck" })
  return (
    <Sheet title="Restore agent settings?" description={`Puts back every setting Packdeck changed in ${n ? count(n, "agent") : "your agents"}. Your skills stay on this computer.`} busy={state.busy} onClose={close}>
      <Fold title="What will be put back">
        <p>Packdeck turns off profiles, returns quarantined folders and puts back the settings it changed. Skill switches that changed agent settings are released.</p>
        <p>It also returns quarantined commands, restores installed MCP server entries, removes hooks and tool servers from generated plugins and clears their approvals.</p>
        <p>If a config file was changed by hand after Packdeck edited it, Restore reports the conflict and leaves that stash for you to review. Your library stays intact.</p>
      </Fold>
      {refused ? <Refusal>{refused}</Refusal> : null}
      <SheetEnd>
        <Button variant="outline" className={MEDIUM} disabled={state.busy} onClick={close}>Cancel</Button>
        <Button variant="brand" className={MEDIUM} data-focus-key="confirm-restore" disabled={state.busy} onClick={restore}>Restore</Button>
      </SheetEnd>
    </Sheet>
  )
}
