// The dialogs any screen can open: a new profile, and putting the agents' settings back.
import * as React from "react"

import { HARNESSES } from "../../../src/harness-registry"
import {
  RESTORE_GROUPS,
  parseRestoreScopeKey,
  restoreScopeKey,
  restoreStatusLabel,
  restoreUntouchedSentence,
  type RestoreChange,
  type RestoreGroup,
  type RestorePlan,
  type RestoreScope,
} from "../../../src/restore-groups"
import { isRestoreLeftoverDetail, type RestoreLeftoverDetail, type RestoreLeftoverFolder } from "../../../src/restore-leftovers"

import { HarnessIcon } from "@/components/harness-icons"
import { Alert, AlertDescription } from "@/components/ui/alert"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select"

import { Fold, MEDIUM, Refusal, Sheet, SheetEnd, useRefusalShown } from "./home-parts"
import { request, requestWithDetail } from "./model"
import { acting, usePanel } from "./panel-state"
import { StateWord } from "./parts"

const COPY_AGENTS = new Set(["claude", "codex", "antigravity", "grok"])

type AgentLabels = Record<string, string>

// A sentence gives a built-in agent its full name. An agent the person added has one name, which only the labels hold.
function agentName(id: string, labels: AgentLabels): string {
  return HARNESSES.find((spec) => spec.id === id)?.display ?? labels[id] ?? id
}

function restoreDescription(scope: RestoreScope, labels: AgentLabels): string {
  if (scope.kind === "switched-off") return "Returns items Packdeck switched off. Your skills stay on this computer."
  if (scope.kind === "agent") return `Puts back what Packdeck changed in ${agentName(scope.agent, labels)}. Your skills stay on this computer.`
  return "Puts back the settings Packdeck changed in your agents and lists anything it will leave as it is. Your skills stay on this computer."
}

function restoreActionLabel(scope: RestoreScope, labels: AgentLabels): string {
  if (scope.kind === "switched-off") return "Return items"
  if (scope.kind === "agent") return `Restore ${labels[scope.agent] ?? scope.agent}`
  return "Restore"
}

function restoreDoneText(scope: RestoreScope, labels: AgentLabels): string {
  if (scope.kind === "switched-off") return "Switched-off items are back"
  if (scope.kind === "agent") return `${agentName(scope.agent, labels)} settings are back to before Packdeck`
  return "Agent settings are back to before Packdeck"
}

function emptyScopeText(scope: RestoreScope, labels: AgentLabels): string {
  if (scope.kind === "switched-off") return "No switched-off items to put back."
  if (scope.kind === "agent") return `Restore has nothing to put back for ${agentName(scope.agent, labels)}.`
  return "Restore has nothing to put back."
}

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
        <Input id="input-name" className="mt-3.5 h-9" aria-label="Profile name" placeholder="Name, such as Writing" autoFocus aria-invalid={missingName}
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

function StatusText({ group }: { group: RestoreGroup }) {
  const label = restoreStatusLabel(group)
  return <StateWord tone={label === "Left alone" ? "warn" : "plain"}>{label}</StateWord>
}

function RestoreList({ plan, scope, labels }: { plan: RestorePlan; scope: RestoreScope; labels: AgentLabels }) {
  if (plan.changes.length === 0) return <p className="mt-3.5 text-sm text-muted-foreground">{emptyScopeText(scope, labels)}</p>
  return (
    <div role="region" aria-label="What Restore will do" tabIndex={0} data-testid="restore-list"
      className="mt-4 grid gap-3.5 text-[13px] [overflow-wrap:anywhere]">
      {(Object.keys(RESTORE_GROUPS) as RestoreGroup[]).map((group) => {
        const changes = plan.changes.filter((change) => change.group === group)
        return changes.length === 0 ? null : (
          <section key={group} className="grid gap-1">
            <h3 className="text-xs font-medium text-muted-foreground">{RESTORE_GROUPS[group]}</h3>
            <ul className="grid gap-2">
              {byFile(changes).map(({ file, items }) => (
                <li key={file ?? ""}>
                  <ul className="grid gap-1">
                    {items.map((item) => (
                      <li key={`${item.name}\n${item.reason ?? ""}`} className="flex items-baseline justify-between gap-4">
                        <div className="min-w-0">
                          <span className="font-medium text-foreground">{item.name}</span>
                          {item.reason ? <span className="block text-xs text-muted-foreground">{item.reason}</span> : null}
                          {file && items.length === 1 ? <span className="block font-mono text-xs leading-snug text-muted-foreground">{file}</span> : null}
                        </div>
                        <StatusText group={group} />
                      </li>
                    ))}
                  </ul>
                  {file && items.length > 1 ? <span className="mt-0.5 block font-mono text-xs leading-snug text-muted-foreground">{file}</span> : null}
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
                    <span className="block font-mono text-xs leading-snug text-muted-foreground">{entry.item.folder}</span>
                  </li>
                )
              }
              const count = entry.items.length
              const sharedLead = `Claude Code kept ${count === 1 ? "an old plugin copy" : `${count} old plugin copies`}. You can delete this cache folder:`
              return (
                <li key={entry.parent} data-leftover-cache={entry.parent}>
                  <span>{sharedLead}</span>
                  <span className="block font-mono text-xs leading-snug text-muted-foreground">{entry.parent}</span>
                  <ul className="mt-1 grid gap-0.5 pl-3.5">
                    {entry.items.map((item) => (
                      <li key={item.folder} data-leftover-path={item.folder}>
                        <span className="font-mono text-xs leading-snug text-foreground">{item.relative}</span>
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
            <summary className="cursor-pointer rounded-sm py-0.5 text-xs font-medium text-muted-foreground hover:text-foreground">
              {`Full details (${detail.details.length} ${detail.details.length === 1 ? "notice" : "notices"})`}
            </summary>
            <ul tabIndex={0} className="mt-1.5 grid list-disc gap-1 pl-4 text-xs leading-snug text-muted-foreground">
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
  const { state, set, run, labels } = usePanel()
  const [scope, setScope] = React.useState<RestoreScope>({ kind: "all" })
  const [agentChoices, setAgentChoices] = React.useState<string[]>([])
  const [outcome, setOutcome] = React.useState<{ message?: string; detail?: RestoreLeftoverDetail; variant: "destructive" | "warning" } | null>(null)
  const body = React.useRef<HTMLDivElement>(null)
  React.useLayoutEffect(() => {
    // The previous list may be scrolled to its end. A refresh or opening Full details must not move the reader again.
    if (outcome && body.current) body.current.scrollTop = 0
  }, [outcome])
  // Only All agents can run without a list, so a read failure cannot enable a scoped retry.
  const [listed, setListed] = React.useState<{ plan?: RestorePlan; why?: string } | null>(null)
  const listSeq = React.useRef(0)
  const list = React.useCallback(async (targetScope: RestoreScope) => {
    const seq = ++listSeq.current
    try {
      const plan = await request("packdeck.restore.plan", targetScope.kind === "all" ? undefined : { scope: targetScope }) as RestorePlan
      if (seq !== listSeq.current) return
      // A second writer can empty the chosen scope. Keep its option selected until the person chooses another;
      // removing it would make the native select show All agents on a retry.
      const choices = plan.agents ?? []
      setAgentChoices(targetScope.kind === "agent" && !choices.includes(targetScope.agent) ? [...choices, targetScope.agent] : choices)
      setListed({ plan })
    } catch (error) {
      if (seq !== listSeq.current) return
      setListed({ why: (error as Error)?.message || String(error) })
    }
  }, [])
  React.useEffect(() => {
    setListed(null)
    void list(scope)
  }, [list, scope])
  const close = () => set({ restoreOpen: false })
  const changeScope = (value: string) => {
    setOutcome(null)
    setListed(null)
    setScope(parseRestoreScopeKey(value))
  }
  // Never pair a newly selected scope with a plan that was fetched for the previous scope.
  const currentListed = listed && (!listed.plan || restoreScopeKey(listed.plan.scope ?? { kind: "all" }) === restoreScopeKey(scope))
    ? listed
    : null
  const restore = () => void run(async () => {
    setOutcome(null)
    const payload = {
      ...(scope.kind === "all" ? {} : { scope }),
      ...(currentListed?.plan ? { expect: currentListed.plan.sha256 } : {}),
    }
    const result = await requestWithDetail("packdeck.restore", Object.keys(payload).length ? payload : undefined).catch(async (error: unknown) => {
      const original = (error as Error)?.message || String(error)
      const raw = error && typeof error === "object" && "detail" in error ? (error as { detail?: unknown }).detail : undefined
      const detail = isRestoreLeftoverDetail(raw) ? raw : undefined
      // Notices shows the panel error once this dialog closes. Keep the qualification with the quoted notice there too.
      const message = detail?.superseded?.reduce((text, line) => text.replaceAll(line, () => `${withdrawnAdvice} “${line}”`), original) ?? original
      setOutcome({ message, detail, variant: "destructive" })
      // A refusal may be that the list no longer holds, so it is read again for the next press.
      await list(scope)
      throw message === original ? error : new Error(message, { cause: error })
    })
    const leftovers = result && typeof result === "object" && "leftovers" in result ? (result as { leftovers?: unknown }).leftovers : undefined
    if (isRestoreLeftoverDetail(leftovers)) {
      setOutcome({ detail: leftovers, variant: "warning" })
      set({ firstDone: null })
      await list(scope)
      return result
    }
    set({ restoreOpen: false, firstDone: null })
    return result
  }, scope.kind === "switched-off" ? "Returning switched-off items" : scope.kind === "agent" ? `Restoring ${labels[scope.agent] ?? scope.agent}` : "Restoring settings", { text: restoreDoneText(scope, labels) })
  const untouched = currentListed?.plan ? restoreUntouchedSentence(currentListed.plan) : ""
  const showCopyNote = Boolean(currentListed?.plan) && (scope.kind === "all" || (scope.kind === "agent" && COPY_AGENTS.has(scope.agent)))
  const actionDisabled = state.busy || currentListed === null || (scope.kind !== "all" && !currentListed.plan?.changes.length)
  const footer = (
    <>
      <Button variant="outline" className={MEDIUM} disabled={acting(state)} onClick={close}>Cancel</Button>
      <Button variant="brand" className={MEDIUM} data-focus-key="confirm-restore" disabled={actionDisabled} onClick={restore}>{restoreActionLabel(scope, labels)}</Button>
    </>
  )
  return (
    <Sheet wide title="Restore agent settings?" description={restoreDescription(scope, labels)} busy={acting(state)} onClose={close} footer={footer} bodyRef={body}>
      <div className="mt-4 flex items-center justify-between gap-4">
        <label htmlFor="restore-scope" className="text-[13px] font-medium text-foreground">Restore scope</label>
        <div className="relative flex items-center">
          {scope.kind === "agent" ? <HarnessIcon harness={scope.agent} className="pointer-events-none absolute left-2.5 z-10 size-4" /> : null}
          <NativeSelect
            id="restore-scope"
            aria-label="Restore scope"
            value={restoreScopeKey(scope)}
            disabled={acting(state)}
            className={scope.kind === "agent" ? "[&_select]:pl-8" : undefined}
            onChange={(event) => changeScope(event.target.value)}
          >
            <NativeSelectOption value="all">All agents</NativeSelectOption>
            <NativeSelectOption value="switched-off">Return switched-off items</NativeSelectOption>
            {agentChoices.map((id) => (
              <NativeSelectOption key={id} value={`agent:${id}`}>{`${labels[id] ?? id} only`}</NativeSelectOption>
            ))}
          </NativeSelect>
        </div>
      </div>
      {outcome ? (outcome.detail ? <RestoreLeftoversAlert message={outcome.message} detail={outcome.detail} variant={outcome.variant} /> : <Refusal>{outcome.message ?? ""}</Refusal>) : null}
      {currentListed === null ? <p role="status" className="mt-3.5 text-sm text-muted-foreground">Reading what Restore would change…</p> : null}
      {currentListed?.plan ? <RestoreList plan={currentListed.plan} scope={scope} labels={labels} /> : null}
      {untouched ? <p className="mt-3 text-xs text-muted-foreground" data-testid="restore-untouched">{untouched}</p> : null}
      {showCopyNote ? <p className="mt-2 text-xs text-muted-foreground">Agent copies that still hold a hook or tool server are named after Restore runs.</p> : null}
      {currentListed?.why ? <Refusal>{`Packdeck could not list what Restore would change. ${currentListed.why}`}</Refusal> : null}
      <Fold title="How Restore works">
        {scope.kind === "switched-off" ? (
          <p>Packdeck returns quarantined folders, subagents and commands, and puts back stashed hooks and installed MCP servers. It keeps your profiles, approvals and other settings.</p>
        ) : (
          <>
            <p>Restore releases skill switches that changed agent settings. It keeps the local enablement choices for saved Create copies.</p>
            {scope.kind === "all" ? (
              <p>Restoring all agents turns off profiles, returns quarantined folders and commands, and puts back settings and installed MCP servers. It withdraws local code permissions, removes hooks and tool servers from generated plugins and clears their approvals.</p>
            ) : (
              <p>Only this agent’s settings, copies and stashes are restored. Profiles and approvals stay in place. To put back a shared folder, choose Return switched-off items or All agents.</p>
            )}
          </>
        )}
        {scope.kind === "all" ? (
          <p>If approvals.json or disabled-hooks.json cannot be read, Restore leaves that file as it is. Once approvals.json is repaired, the approvals in it can apply again. Once disabled-hooks.json is repaired, run Restore again to put back the hooks it holds.</p>
        ) : (
          <p>If disabled-hooks.json cannot be read, Restore leaves that file as it is. Once it is repaired, run Restore again to put back the hooks it holds.</p>
        )}
        <p>If a config file was changed by hand after Packdeck edited it, Restore reports the conflict and leaves that stash for you to review. Your library stays intact.</p>
      </Fold>
    </Sheet>
  )
}
