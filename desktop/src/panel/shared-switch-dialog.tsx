import { HarnessIcon } from "@/components/harness-icons"
import { Alert, AlertDescription } from "@/components/ui/alert"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { TriangleAlertIcon } from "@/components/icons"
import { agentName } from "../../../src/harness-registry"
import { count, nameList } from "./hub-shared"
import type { HarnessId } from "./model"
import { usePanel, type SharedSwitch } from "./panel-state"

// Asks before a switch for one agent changes a hook or subagent for every agent that reads the same file or folder.
export function SharedSwitchDialog({ confirm }: { confirm: SharedSwitch }) {
  const { state, hooks, subagents, agents, labels, actions } = usePanel()
  const displayName = (id: HarnessId) =>
    agents.find((agent) => agent.id === id)?.display ?? labels[id] ?? agentName(id)
  const noun = confirm.kind
  // A hook sits in a settings file that holds others too; a subagent is a whole file or folder.
  const place = noun === "hook" ? "file" : "copy"
  const verb = confirm.enabled ? "on" : "off"
  const requested = displayName(confirm.requestedHarness)
  const isBatch = Boolean(confirm.batch)
  const single = !isBatch ? confirm.items[0] : undefined
  const includesRequested = single ? single.readers.includes(confirm.requestedHarness) : true

  let singleOtherCount = 0
  const leftOut = confirm.leftOut ?? []
  if (confirm.batch) {
    const notOthers = new Set([
      ...confirm.items.map((item) => `${item.id}\0${item.requestedHarness}`),
      ...leftOut.map((item) => `${item.id}\0${item.harness ?? ""}`),
    ])
    for (const target of confirm.batch.targets) {
      if (notOthers.has(`${target.id}\0${target.harness ?? ""}`)) continue
      const record = (noun === "hook" ? hooks : subagents).find((candidate) => candidate.id === target.id)
      if (!record) {
        singleOtherCount += 1
        continue
      }
      const st = target.harness ? record.states.find((item) => item.harness === target.harness) : record.states[0]
      if (!st) continue
      const isOn = st.status === "on" || st.status === "allowed" || st.status === "enforced"
      if (isOn !== target.enabled) singleOtherCount += 1
    }
  }
  const totalSwitchingCount = confirm.items.length + singleOtherCount
  const askedCount = totalSwitchingCount + leftOut.length
  const batchSharedPhrase = confirm.items.every((item) => item.readers.includes(confirm.requestedHarness))
    ? `read from a ${place} shared with other agents`
    : "read by other agents"

  const title = isBatch
    ? `Switch ${count(confirm.items.length, `shared ${noun}`)} ${verb} for every reading agent?`
    : single!.readers.length === 1
      ? `Switch ${noun} ${verb} for ${displayName(single!.readers[0])}?`
      : `Switch ${noun} ${verb} for all ${single!.readers.length} agents?`

  const description = isBatch
    ? singleOtherCount > 0 || leftOut.length > 0
      ? `You asked to switch ${count(askedCount, noun)} ${verb} for ${requested} only. ${confirm.items.length === 1 ? "One of them is" : `${confirm.items.length} of them are`} ${batchSharedPhrase}, so nothing has changed yet.`
      : `You asked to switch ${count(confirm.items.length, noun)} ${verb} for ${requested} only. ${confirm.items.length === 1 ? "It is" : "They are"} ${batchSharedPhrase}, so nothing has changed yet.`
    : includesRequested
      ? `This ${noun} is read from one ${place} by all of these agents, so switching it ${verb} for ${requested} switches it ${verb} for all of them.`
      : `${requested} no longer reads this ${place}. Switching this ${noun} ${verb} changes it for ${nameList(single!.readers.map(displayName))} instead.`

  const confirmLabel = isBatch
    ? `Switch ${count(totalSwitchingCount, noun)} ${verb}`
    : single!.readers.length === 1
      ? `Switch ${verb} for ${displayName(single!.readers[0])}`
      : `Switch ${verb} for all ${single!.readers.length} agents`

  return (
    <Dialog open onOpenChange={(open) => { if (!open && !state.busy) actions.cancelSharedSwitch() }}>
      <DialogContent
        showCloseButton={false}
        data-testid={`shared-${noun}-confirm-dialog`}
        className="flex max-h-[85vh] flex-col sm:max-w-lg"
      >
        <DialogHeader className="shrink-0">
          <DialogTitle className="font-semibold [overflow-wrap:anywhere]">{title}</DialogTitle>
          <DialogDescription className="[overflow-wrap:anywhere]">{description}</DialogDescription>
        </DialogHeader>

        {confirm.readersChanged ? (
          <Alert variant="warning" data-testid={`shared-${noun}-readers-changed`} className="shrink-0">
            <TriangleAlertIcon className="size-4" />
            <AlertDescription className="text-xs">
              {isBatch
                ? `The agents reading one or more selected ${place === "file" ? "files" : "copies"} changed while this dialog was open. Review the updated list below before confirming.`
                : `The agents reading this ${place} changed while this dialog was open. Review the updated list below before confirming.`}
            </AlertDescription>
          </Alert>
        ) : null}

        {single ? (
          <div data-testid={`shared-${noun}-readers`} className="flex shrink-0 flex-col gap-1.5">
            <span className="text-xs font-medium text-muted-foreground">Agents that read this {noun}</span>
            <div className="flex flex-wrap gap-1.5">
              {single.readers.map((id) => (
                <span
                  key={id}
                  data-shared-reader={id}
                  className="inline-flex items-center gap-1.5 rounded-md bg-muted px-2 py-1 text-xs font-medium text-foreground"
                >
                  <HarnessIcon harness={id} className="size-3.5 shrink-0" />
                  <span>{displayName(id)}</span>
                </span>
              ))}
            </div>
          </div>
        ) : null}

        <div data-testid={`shared-${noun}-dialog-body`} className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto py-0.5">

          {single ? (
            <>
              <div className="flex flex-col gap-1">
                <span className="text-xs font-medium text-muted-foreground">Shared {place}</span>
                <code className="rounded-md bg-muted px-2.5 py-1.5 font-mono text-xs break-all text-foreground">
                  {single.sourceFile}
                </code>
              </div>
              <div className="flex flex-col gap-1">
                <span className="text-xs font-medium text-muted-foreground">{noun === "hook" ? "Hook" : "Subagent"}</span>
                <div data-testid={`shared-${noun}-name`} className="text-xs font-medium text-foreground [overflow-wrap:anywhere]">
                  {single.name}
                </div>
              </div>
            </>
          ) : (
            <>
              <div className="flex flex-col gap-3">
                {confirm.items.map((item) => (
                  <div key={`${item.id}:${item.requestedHarness}`} className="flex flex-col gap-1.5">
                    <div className="text-xs font-semibold text-foreground [overflow-wrap:anywhere]">{item.name}</div>
                    <code className="rounded-md bg-muted px-2 py-1 font-mono text-[11px] break-all text-muted-foreground">
                      {item.sourceFile}
                    </code>
                    <div className="flex flex-wrap gap-1.5">
                      {item.readers.map((id) => (
                        <span
                          key={id}
                          data-shared-reader={id}
                          className="inline-flex items-center gap-1.5 rounded-md bg-muted px-2 py-1 text-xs font-medium text-foreground"
                        >
                          <HarnessIcon harness={id} className="size-3.5 shrink-0" />
                          <span>{displayName(id)}</span>
                        </span>
                      ))}
                    </div>
                  </div>
                ))}
              </div>
              {singleOtherCount > 0 ? (
                <p className="text-xs text-muted-foreground">
                  {`The other ${count(singleOtherCount, `selected ${noun}`)} will switch ${verb} for ${requested} only.`}
                </p>
              ) : null}
              {[...new Set(leftOut.map((item) => item.why))].map((why) => (
                <p key={why} className="text-xs text-muted-foreground [overflow-wrap:anywhere]">
                  {`${count(leftOut.filter((item) => item.why === why).length, `selected ${noun}`)} will not switch: ${why}.`}
                </p>
              ))}
            </>
          )}
        </div>

        <DialogFooter className="shrink-0">
          <Button type="button" variant="outline" disabled={state.busy} onClick={actions.cancelSharedSwitch}>
            Cancel
          </Button>
          <Button
            type="button"
            variant={confirm.enabled ? "brand" : "destructive"}
            data-focus-key={`confirm-shared-${noun}`}
            disabled={state.busy}
            onClick={actions.confirmSharedSwitch}
          >
            {confirmLabel}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
