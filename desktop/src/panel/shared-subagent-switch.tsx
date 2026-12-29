import { HarnessIcon } from "@/components/harness-icons"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import type { HarnessId } from "./model"
import { usePanel, type SharedSwitch } from "./panel-state"

function Readers({ readers }: { readers: HarnessId[] }) {
  const { labels } = usePanel()
  return readers.map((harness) => (
    <li key={harness} className="flex items-center gap-1.5">
      <HarnessIcon harness={harness} />{labels[harness] ?? harness}
    </li>
  ))
}

function Place({ file }: { file: string }) {
  return <p className="font-mono text-[11px] text-muted-foreground [overflow-wrap:anywhere]">{file}</p>
}

// Asked when a switch for one agent would move a file or folder that other agents read, before anything is switched.
export function SharedSubagentSwitch({ asked }: { asked: SharedSwitch }) {
  const { state, set, actions, labels, subagents } = usePanel()
  const { items, shared } = asked
  const [{ enabled, harness }] = items
  const [{ name, target, readers }] = shared
  const only = items.length === 1
  const selected = subagents.filter(({ id }) => items.some((item) => item.id === id))
  const sameName = (name: string) => selected.filter((item) => item.name === name).length > 1
  const asksAgain = items.some(({ told }) => told)
  const turn = enabled ? "on" : "off"
  const pressed = labels[harness!] ?? harness
  const cancel = () => set({ sharedSwitch: null })
  const who = readers.length === 1 ? labels[readers[0]] ?? readers[0] : `${readers.length} agents`
  const some = shared.length === items.length ? "They are" : shared.length === 1 ? "1 of them is" : `${shared.length} of them are`
  const why = !only
    ? `${some} shared with other agents, so Packdeck can’t switch ${shared.length === 1 ? "it" : "those"} for ${pressed} alone.`
    : readers.includes(harness!)
      ? `They share one copy, so Packdeck can’t switch it for ${pressed} alone.`
      : `${pressed} no longer reads it.`

  return (
    <Dialog open onOpenChange={(open) => { if (!open) cancel() }}>
      <DialogContent showCloseButton={false} className="max-h-[85vh] grid-rows-[minmax(0,1fr)_auto]">
        {/* The heading scrolls with the agents, so a long name cannot take the room they are read in. */}
        <div className="flex flex-col gap-3 overflow-auto">
          <DialogHeader>
            <DialogTitle className="leading-snug font-semibold [overflow-wrap:anywhere]">
              {only ? `Switch ${name} ${turn} for ${who}?` : `Switch ${items.length} subagents ${turn}?`}
            </DialogTitle>
            <DialogDescription className="[overflow-wrap:anywhere]">
              {asksAgain ? `Which agents read ${only ? "it" : "them"} has just changed. ` : ""}{why}
            </DialogDescription>
          </DialogHeader>
          {only ? (
            <>
              <ul aria-label="Agents that read it" className="flex flex-col gap-1.5"><Readers readers={readers} /></ul>
              <Place file={target} />
            </>
          ) : shared.map((item) => (
            <section key={item.id} aria-label={item.name}>
              <h3 className="font-medium [overflow-wrap:anywhere]">{item.name}</h3>
              {sameName(item.name) ? <Place file={item.target} /> : null}
              <ul className="mt-1 flex flex-wrap gap-x-3 gap-y-1 text-xs"><Readers readers={item.readers} /></ul>
            </section>
          ))}
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={cancel}>Cancel</Button>
          <Button disabled={state.busy} onClick={() => actions.confirmSharedSwitch(asked)}>Switch {turn}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
