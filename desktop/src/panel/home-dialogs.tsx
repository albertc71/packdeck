// The dialogs any screen can open: a new profile, and putting the agents' settings back.
import * as React from "react"

import { RESTORE_GROUPS, type RestoreChange, type RestoreGroup, type RestorePlan } from "../../../src/restore-groups"
import { isRestoreLeftoverDetail, type RestoreLeftoverDetail, type RestoreLeftoverFolder } from "../../../src/restore-leftovers"

import { Alert, AlertDescription } from "@/components/ui/alert"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"

import { Fold, MEDIUM, Refusal, Sheet, SheetEnd, useRefusalShown } from "./home-parts"
import { request, requestWithDetail } from "./model"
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

function RestoreList({ plan }: { plan: RestorePlan }) {
  if (plan.changes.length === 0) return <p className="mt-3.5 text-sm text-muted-foreground">Restore has nothing to put back.</p>
  return (
    <div role="region" aria-label="What Restore will do" tabIndex={0} data-testid="restore-list"
      className="mt-3.5 grid gap-3 rounded-[9px] border p-3 text-[13px] [overflow-wrap:anywhere]">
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

type LeftoverRowGroup =
  | { kind: "single"; item: RestoreLeftoverFolder }
  | { kind: "cache-group"; parent: string; items: RestoreLeftoverFolder[] }

// Even one copy needs the cache path: the version folder is not the target of the shared action.
function groupLeftovers(folders: readonly RestoreLeftoverFolder[]): LeftoverRowGroup[] {
  const byParent = new Map<string, RestoreLeftoverFolder[]>()
  const groups: LeftoverRowGroup[] = []
  for (const item of folders) {
    if (!item.parent || !item.relative) {
      groups.push({ kind: "single", item })
      continue
    }
    let items = byParent.get(item.parent)
    if (!items) {
      items = []
      byParent.set(item.parent, items)
      groups.push({ kind: "cache-group", parent: item.parent, items })
    }
    items.push(item)
  }
  return groups
}

const withdrawnAdvice = "Keep this folder. Packdeck could not verify all its contents. The earlier advice below no longer applies."

function RestoreLeftoversAlert({ message, detail, variant }: { message?: string; detail: RestoreLeftoverDetail; variant: "destructive" | "warning" }) {
  useRefusalShown(message)
  const grouped = groupLeftovers(detail.folders)
  const superseded = new Set(detail.superseded)
  const detailsKey = `${detail.headline}\n${detail.details.length}\n${message ?? ""}`
  return (
    <Alert variant={variant} data-testid="restore-leftovers" className="mt-3.5">
      <AlertDescription className="min-w-0 [overflow-wrap:anywhere]">
        <div className="font-medium">{detail.headline}</div>
        {grouped.length > 0 ? (
          <ul data-testid="restore-leftover-folders" className="mt-1.5 grid gap-1.5 text-[13px] leading-snug text-foreground">
            {grouped.map((entry) => {
              if (entry.kind === "single") {
                return (
                  <li key={entry.item.folder} data-leftover-path={entry.item.folder}>
                    <span>{entry.item.summary}</span>
                    <span className="block font-mono text-[11.5px] leading-snug text-muted-foreground">{entry.item.folder}</span>
                  </li>
                )
              }
              const count = entry.items.length
              const sharedLead = `Claude Code kept ${count === 1 ? "an old plugin copy" : `${count} old plugin copies`}. You can delete this cache folder:`
              return (
                <li key={entry.parent} data-leftover-cache={entry.parent}>
                  <span>{sharedLead}</span>
                  <span className="block font-mono text-[11.5px] leading-snug text-muted-foreground">{entry.parent}</span>
                  <ul className="mt-1 grid gap-0.5 pl-3.5">
                    {entry.items.map((item) => (
                      <li key={item.folder} data-leftover-path={item.folder}>
                        <span className="font-mono text-[11.5px] leading-snug text-foreground">{item.relative}</span>
                      </li>
                    ))}
                  </ul>
                </li>
              )
            })}
          </ul>
        ) : null}
        {detail.other.length > 0 ? (
          <p className="mt-1.5 text-[13px] leading-snug">Check Full details for any further steps.</p>
        ) : null}
        {detail.details.length > 0 ? (
          <details key={detailsKey} data-testid="restore-leftovers-details" className="mt-2">
            <summary className="cursor-pointer rounded-sm py-0.5 text-[12.5px] font-medium text-muted-foreground hover:text-foreground">
              {`Full details (${detail.details.length} ${detail.details.length === 1 ? "notice" : "notices"})`}
            </summary>
            <ul tabIndex={0} className="mt-1.5 grid list-disc gap-1 pl-4 text-[12px] leading-snug text-muted-foreground">
              {detail.details.map((line, index) => (
                <li key={index} className="whitespace-pre-wrap [overflow-wrap:anywhere]">
                  {superseded.has(line) ? (
                    <>
                      <strong className="block text-foreground">{withdrawnAdvice}</strong>
                      <q>{line}</q>
                    </>
                  ) : line}
                </li>
              ))}
            </ul>
          </details>
        ) : null}
      </AlertDescription>
    </Alert>
  )
}

export function RestoreDialog() {
  const { state, set, run } = usePanel()
  const [outcome, setOutcome] = React.useState<{ message?: string; detail?: RestoreLeftoverDetail; variant: "destructive" | "warning" } | null>(null)
  const body = React.useRef<HTMLDivElement>(null)
  React.useLayoutEffect(() => {
    // The previous list may be scrolled to its end. A refresh or opening Full details must not move the reader again.
    if (outcome && body.current) body.current.scrollTop = 0
  }, [outcome])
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
    setOutcome(null)
    const result = await requestWithDetail("packdeck.restore", listed?.plan ? { expect: listed.plan.sha256 } : undefined).catch(async (error: unknown) => {
      const original = (error as Error)?.message || String(error)
      const raw = error && typeof error === "object" && "detail" in error ? (error as { detail?: unknown }).detail : undefined
      const detail = isRestoreLeftoverDetail(raw) ? raw : undefined
      // Notices shows the panel error once this dialog closes. Keep the qualification with the quoted notice there too.
      const message = detail?.superseded?.reduce((text, line) => text.replaceAll(line, () => `${withdrawnAdvice} “${line}”`), original) ?? original
      setOutcome({ message, detail, variant: "destructive" })
      // A refusal may be that the list no longer holds, so it is read again for the next press.
      await list()
      throw message === original ? error : new Error(message, { cause: error })
    })
    const leftovers = result && typeof result === "object" && "leftovers" in result ? (result as { leftovers?: unknown }).leftovers : undefined
    if (isRestoreLeftoverDetail(leftovers)) {
      setOutcome({ detail: leftovers, variant: "warning" })
      set({ firstDone: null })
      await list()
      return result
    }
    set({ restoreOpen: false, firstDone: null })
    return result
  }, "Restoring settings", { text: "Agent settings are back to before Packdeck" })
  const footer = (
    <>
      <Button variant="outline" className={MEDIUM} disabled={acting(state)} onClick={close}>Cancel</Button>
      <Button variant="brand" className={MEDIUM} data-focus-key="confirm-restore" disabled={state.busy || listed === null} onClick={restore}>Restore</Button>
    </>
  )
  return (
    <Sheet wide title="Restore agent settings?" description="Puts back every setting Packdeck changed in your agents. Your skills stay on this computer." busy={acting(state)} onClose={close} footer={footer} bodyRef={body}>
      {outcome ? (outcome.detail ? <RestoreLeftoversAlert message={outcome.message} detail={outcome.detail} variant={outcome.variant} /> : <Refusal>{outcome.message ?? ""}</Refusal>) : null}
      {listed === null ? <p role="status" className="mt-3.5 text-sm text-muted-foreground">Reading what Restore would change…</p> : null}
      {listed?.plan ? <RestoreList plan={listed.plan} /> : null}
      {listed?.plan ? <p className="mt-2 text-[12px] text-muted-foreground">Agent copies that still hold a hook or tool server are named after Restore runs.</p> : null}
      {listed?.why ? <Refusal>{`Packdeck could not list what Restore would change. ${listed.why}`}</Refusal> : null}
      <Fold title="How Restore works">
        <p>Restore releases skill switches that changed agent settings. It keeps the local enablement choices for saved Create copies. Packdeck turns off profiles, returns quarantined folders and puts back the settings it changed.</p>
        <p>It also returns quarantined commands, restores installed MCP server entries, removes hooks and tool servers from generated plugins and clears their approvals.</p>
        <p>If a config file was changed by hand after Packdeck edited it, Restore reports the conflict and leaves that stash for you to review. Your library stays intact.</p>
      </Fold>
    </Sheet>
  )
}
