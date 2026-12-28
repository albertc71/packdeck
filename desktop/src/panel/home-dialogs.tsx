// The dialogs any screen can open: a new profile, and putting the agents' settings back.
import * as React from "react"

import { RESTORE_GROUPS, type RestoreChange, type RestoreGroup, type RestorePlan } from "../../../src/restore-groups"

import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"

import { Fold, MEDIUM, Refusal, Sheet, SheetEnd } from "./home-parts"
import { request } from "./model"
import { acting, usePanel } from "./panel-state"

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
    <Sheet title="New profile" description="A profile is a set of skills you turn on and off together." busy={acting(state)} onClose={actions.cancelCreate}>
      <form aria-label="Create profile" onSubmit={(event) => { event.preventDefault(); create() }}>
        <Input id="input-name" className="mt-3.5 h-[38px] rounded-[9px] px-3" aria-label="Profile name" placeholder="Name, such as Writing" autoFocus aria-invalid={missingName}
          value={state.name} onChange={(event) => set({ name: event.target.value, ...(missingName ? { error: "" } : {}) })} />
        {state.error ? <Refusal>{state.error}</Refusal> : null}
        <SheetEnd>
          <Button type="button" variant="outline" className={MEDIUM} disabled={acting(state)} onClick={actions.cancelCreate}>Cancel</Button>
          <Button type="submit" variant="brand" className={MEDIUM} disabled={state.busy}>Create</Button>
        </SheetEnd>
      </form>
    </Sheet>
  )
}

// Items that share a file are named under it once; a profile, hook or tool server Restore only names has none.
function byFile(changes: RestoreChange[]): Array<{ file?: string; items: RestoreChange[] }> {
  const files = new Map<string | undefined, RestoreChange[]>()
  for (const change of changes) files.set(change.file, [...(files.get(change.file) ?? []), change])
  return [...files].map(([file, items]) => ({ file, items }))
}

function RestoreList({ plan, refused }: { plan: RestorePlan; refused: boolean }) {
  if (plan.changes.length === 0) return <p className="mt-3.5 text-sm text-muted-foreground">Restore has nothing to put back.</p>
  return (
    // The second bound leaves room for the sheet's title, note and buttons, and for a two-line refusal once one shows, so
    // the smallest window at 100% zoom scrolls only the list; its floor keeps several items in view when zoomed in.
    <div role="region" aria-label="What Restore will do" tabIndex={0} data-testid="restore-list"
      className={`mt-3.5 grid ${refused ? "max-h-[min(46vh,max(10rem,calc(88vh_-_22rem)))]" : "max-h-[min(46vh,max(10rem,calc(88vh_-_17rem)))]"} gap-3 overflow-y-auto rounded-[9px] border p-3 text-[13px] [overflow-wrap:anywhere]`}>
      {(Object.keys(RESTORE_GROUPS) as RestoreGroup[]).map((group) => {
        const changes = plan.changes.filter((change) => change.group === group)
        return changes.length === 0 ? null : (
          <section key={group} className="grid gap-1">
            <h3 className="font-semibold">{RESTORE_GROUPS[group]}</h3>
            <ul className="grid gap-1.5">
              {byFile(changes).map(({ file, items }) => (
                <li key={file ?? ""}>
                  <ul>
                    {items.map((item) => (
                      <li key={`${item.name}\n${item.reason ?? ""}`}>
                        {item.name}
                        {item.reason ? <span className="block text-muted-foreground">{item.reason}</span> : null}
                      </li>
                    ))}
                  </ul>
                  {file ? <span className="block font-mono text-[11.5px] leading-snug text-muted-foreground">{file}</span> : null}
                </li>
              ))}
            </ul>
          </section>
        )
      })}
    </div>
  )
}

export function RestoreDialog() {
  const { state, set, run } = usePanel()
  const [refused, setRefused] = React.useState("")
  // null while the list is read; why is set when it could not be, and Restore then runs without one.
  const [listed, setListed] = React.useState<{ plan?: RestorePlan; why?: string } | null>(null)
  const list = React.useCallback(async () => {
    try {
      setListed({ plan: await request("packdeck.restore.plan") as RestorePlan })
    } catch (error) {
      setListed({ why: (error as Error)?.message || String(error) })
    }
  }, [])
  React.useEffect(() => { void list() }, [list])
  const close = () => set({ restoreOpen: false })
  const restore = () => void run(async () => {
    setRefused("")
    const result = await request("packdeck.restore", listed?.plan ? { expect: listed.plan.sha256 } : undefined).catch(async (error: unknown) => {
      setRefused((error as Error)?.message || String(error))
      // A refusal may be that the list no longer holds, so it is read again for the next press.
      await list()
      throw error
    })
    set({ restoreOpen: false, firstDone: null })
    return result
  }, "Restoring settings", { text: "Agent settings are back to before Packdeck" })
  return (
    <Sheet wide title="Restore agent settings?" description="Puts back every setting Packdeck changed in your agents. Your skills stay on this computer." busy={acting(state)} onClose={close}>
      {listed === null ? <p role="status" className="mt-3.5 text-sm text-muted-foreground">Reading what Restore would change…</p> : null}
      {listed?.plan ? <RestoreList plan={listed.plan} refused={refused !== ""} /> : null}
      {listed?.plan ? <p className="mt-2 text-[12px] text-muted-foreground">Agent copies that still hold a hook or tool server are named after Restore runs.</p> : null}
      {listed?.why ? <Refusal>{`Packdeck could not list what Restore would change. ${listed.why}`}</Refusal> : null}
      <Fold title="How Restore works">
        <p>Restore releases skill switches that changed agent settings. It keeps the local enablement choices for saved Create copies. Packdeck turns off profiles, returns quarantined folders and puts back the settings it changed.</p>
        <p>It also returns quarantined commands, restores installed MCP server entries, removes hooks and tool servers from generated plugins and clears their approvals.</p>
        <p>If a config file was changed by hand after Packdeck edited it, Restore reports the conflict and leaves that stash for you to review. Your library stays intact.</p>
      </Fold>
      {refused ? <Refusal>{refused}</Refusal> : null}
      <SheetEnd>
        <Button variant="outline" className={MEDIUM} disabled={acting(state)} onClick={close}>Cancel</Button>
        <Button variant="brand" className={MEDIUM} data-focus-key="confirm-restore" disabled={state.busy || listed === null} onClick={restore}>Restore</Button>
      </SheetEnd>
    </Sheet>
  )
}
