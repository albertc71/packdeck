// Hook slide-over Inspector: Overview + hash-bound Approve/Deny, interactive Test Run tab, Source, and Tags.
import * as React from "react"

import { HarnessIcon } from "@/components/harness-icons"
import {
  BanIcon,
  CheckCircle2Icon,
  CheckIcon,
  CopyIcon,
  FolderOpenIcon,
  GitCompareIcon,
  GlobeIcon,
  LockIcon,
  PlayIcon,
  PlusIcon,
  RotateCcwIcon,
  ShieldAlertIcon,
  ShieldCheckIcon,
  SquareIcon,
  TagIcon,
  TerminalIcon,
  TriangleAlertIcon,
  WebhookIcon,
  XIcon,
} from "@/components/icons"
import { Alert, AlertDescription } from "@/components/ui/alert"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { DialogTitle } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select"
import { Spinner } from "@/components/ui/spinner"
import { Textarea } from "@/components/ui/textarea"

import { hookFailPolicyLabel } from "../../../src/hook-blocking"
import {
  CLAUDE_TOOL_EVENTS,
  evaluateClaudeHookTrigger,
  type ClaudeToolEvent,
  type TriggerStatus,
} from "../../../src/hook-trigger-preview"
import {
  buildHookTestRequest,
  canAddHookToProfile,
  canApproveHook,
  canDenyHook,
  canRunHookTest,
  DIALECT_LABELS,
  entityStateLabel,
  firstToggleableHookHarness,
  formatTimeoutLabel,
  HOOK_TIMEOUT_PRESETS,
  hookCanDirectToggle,
  hookIsOn,
  activeHookDuplicateLabel,
  hookStatusLabel,
  hookTagKey,
  hookTestInputKey,
  isAlwaysBlockedHookEnv,
  sharedHookAgents,
  timeoutPresetOptions,
  type HookTestInputState,
} from "./hub-shared"
import { hookSyntax } from "./hook-syntax"
import { useInspectorCopy } from "./inspector-copy"
import {
  findOpenHook,
  request,
  tagBadgeClass,
  type HookDialect,
  type HookRecord,
  type HookTestPreview,
  type HookTestResult,
} from "./model"
import { usePanel, type InspectorTab } from "./panel-state"
import { Cap, PanelSwitch } from "./parts"
import { OldCopies } from "./old-copies"
import { CapabilityReach } from "./reach-card"
import { HookGuardrails } from "./hook-guardrails"

const HOOK_TABS: Array<[InspectorTab, string]> = [
  ["overview", "Overview"],
  ["test-run", "Test Run"],
  ["source", "Source"],
  ["tags", "Tags"],
]

function verdictStyle({ kind, blocksAction }: HookTestResult["verdict"]): {
  variant: "success" | "destructive" | "warning" | "brand" | "secondary"
  label: string
} {
  switch (kind) {
    case "allow": return { variant: "success", label: "Allow" }
    case "deny": return blocksAction ? { variant: "destructive", label: "Deny · blocks action" } : { variant: "warning", label: "Deny · does not block" }
    case "ask": return { variant: "warning", label: "Ask" }
    case "rewrite": return { variant: "brand", label: "Rewrite" }
    case "inject": return blocksAction ? { variant: "destructive", label: "Inject · blocks action" } : { variant: "brand", label: "Inject" }
    case "dry-run": return { variant: "secondary", label: "Dry run" }
    case "fail-open": return { variant: "warning", label: "Fail open" }
    case "fail-closed": return blocksAction ? { variant: "destructive", label: "Fail closed · blocks action" } : { variant: "warning", label: "Fail closed · does not block" }
    case "invalid-json": return blocksAction ? { variant: "destructive", label: "Invalid JSON · blocks action" } : { variant: "warning", label: "Invalid JSON · does not block" }
    case "cancelled": return { variant: "secondary", label: "Cancelled" }
  }
}

const sourceColors = {
  key: "text-brand-foreground",
  string: "text-success-foreground",
  literal: "text-warning-foreground",
  comment: "text-muted-foreground",
}

const HookCode = React.memo(function HookCode({ source, path }: { source: string; path: string }) {
  return (
    <pre className="rounded-lg border bg-muted p-3 font-mono text-xs whitespace-pre-wrap [overflow-wrap:anywhere]">
      {hookSyntax(source, path).map(({ text, tone }, index) => tone === "plain" ? text : <span key={index} className={sourceColors[tone]}>{text}</span>)}
    </pre>
  )
})

export function HookInspector({ hookId }: { hookId: string }) {
  const { state, set, hooks, tags, profiles, target, labels, actions, dedupe } = usePanel()
  const [tagDraft, setTagDraft] = React.useState("")
  const { copiedKey, copyText } = useInspectorCopy()

  const hook = state.data ? findOpenHook(hooks, hookId, state.openHook) : state.openHook
  const tab: InspectorTab = HOOK_TABS.some(([id]) => id === state.inspectorTab) ? state.inspectorTab : "overview"
  const allLibraryTags = React.useMemo(
    () => (tab === "tags" ? [...new Set(Object.values(tags).flat())].sort((a, b) => a.localeCompare(b)) : []),
    [tab, tags],
  )
  const busy = state.busy

  if (!hook) {
    return (
      <div className="flex flex-1 flex-col">
        <div className="flex items-center justify-between border-b bg-surface px-4 py-3">
          <DialogTitle className="text-base font-semibold">Hook not found</DialogTitle>
          <Button variant="ghost" size="icon-sm" aria-label="Close inspector" data-focus-key="close-inspector" onClick={actions.closeReader}>
            <XIcon />
          </Button>
        </div>
        <div className="p-4 text-xs text-muted-foreground">
          {state.readerError || "This hook is no longer present in the current snapshot."}
        </div>
      </div>
    )
  }

  const key = hookTagKey(hook)
  const hookTags = tags[key] ?? []
  const isOn = hookIsOn(hook)
  const canToggle = hookCanDirectToggle(hook)
  const holders = profiles.filter((p) =>
    p.members.some((m) => m.kind === "hook" && (m.memberId === hook.id || (m.packId === hook.packId && m.memberName === hook.name))),
  )
  const inTarget = Boolean(target && holders.some((p) => p.name === target.name))
  const approveAllowed = canApproveHook(hook, busy)
  const denyAllowed = canDenyHook(hook, busy)
  // Deduplicate leaves a pack's hook out of the plugins Packdeck delivers, drops unapproved still-active copies from
  // them on rebuild, or has it stand by there. It leaves alone two starts of one script by different programs, which
  // this list still counts as one hook, and any copy installed in Antigravity.
  const same = [hook.id, ...(hook.duplicateStatus.hookIds ?? [])]
  const packCopies = hooks.filter((item) => item.storage === "library-part" && same.includes(item.id) && item.duplicateStatus.status === "active-duplicate")
  const antigravityOnly = hook.duplicateStatus.status === "active-duplicate" && hook.duplicateStatus.harnesses?.every((id) => id === "antigravity")
  const offersDeduplicate = hook.duplicateStatus.status !== "inactive-duplicate" && hook.duplicateStatus.status !== "standby-duplicate" && !antigravityOnly && (packCopies.length === 0 || packCopies.some(({ id, approvalStatus, duplicateStatus }) =>
    (approvalStatus === "still-active" && duplicateStatus.harnesses?.some((harness) => harness !== "antigravity" && (!hook.duplicateStatus.harnesses || hook.duplicateStatus.harnesses.includes(harness)))) ||
    dedupe?.omissions.some((left) => left.partId === id && left.harness !== "antigravity" && duplicateStatus.harnesses?.includes(left.harness)) ||
    dedupe?.activeDuplicates.some((pair) => pair.standbyPartId === id && duplicateStatus.harnesses?.includes(pair.harness))))

  return (
    <>
      <div className="flex items-start gap-2.5 border-b bg-surface px-4 py-3">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <WebhookIcon className="size-4 shrink-0 text-foreground" />
            <DialogTitle className="truncate text-base font-semibold [overflow-wrap:anywhere]">{hook.name}</DialogTitle>
            <Badge variant="brand" className="text-[10.5px]">{hook.event}</Badge>
            <Badge variant="outline" className="font-mono text-[10.5px]">{hook.kind}</Badge>
            {hook.enforced ? <Badge variant="warning" className="gap-1"><LockIcon className="size-2.5" />Enforced</Badge> : null}
            {hook.stashed ? <Badge variant="warning">Stashed</Badge> : null}
            {hook.quarantined ? <Badge variant="warning">Quarantined</Badge> : null}
            {hook.duplicateStatus.status === "active-duplicate" ? <Badge variant="destructive">{activeHookDuplicateLabel(hook.duplicateStatus)}</Badge> : null}
            {hook.duplicateStatus.status === "standby-duplicate" ? <Badge variant="secondary">Duplicate, on standby</Badge> : null}
            {hook.duplicateStatus.status === "inactive-duplicate" ? <Badge variant="warning">Duplicate, not loaded</Badge> : null}
            {hook.duplicateStatus.status === "shadowed" ? <Badge variant="warning">Shadowed</Badge> : null}
          </div>
          <div className="sub mt-0.5 truncate font-mono text-[11px] text-muted-foreground" title={hook.sourceFile}>
            {hook.sourceKind} · {hook.relativePath || hook.sourceFile}
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <span className={`text-xs font-medium ${isOn ? "text-success-foreground" : "text-muted-foreground"}`}>
            {hookStatusLabel(hook)}
          </span>
          {canToggle ? (
            <PanelSwitch
              checked={isOn}
              label={`Switch hook ${hook.name}`}
              disabled={busy}
              onChange={() => actions.toggleHook(hook.id, !isOn, firstToggleableHookHarness(hook))}
            />
          ) : null}
          <Button variant="ghost" size="icon-sm" aria-label="Close inspector" data-focus-key="close-inspector" onClick={actions.closeReader}>
            <XIcon />
          </Button>
        </div>
      </div>

      <div role="tablist" aria-label="Inspector sections" className="flex flex-wrap items-center gap-1 border-b bg-surface px-4 py-1.5">
        {HOOK_TABS.map(([id, label]) => {
          const active = tab === id
          return (
            <Button
              key={id}
              type="button"
              role="tab"
              aria-label={label}
              aria-selected={active}
              variant={active ? "secondary" : "ghost"}
              size="sm"
              data-focus-key={`inspector-tab:${id}`}
              onClick={() => set({ inspectorTab: id })}
              className={`h-7 px-2.5 text-xs ${active ? "font-semibold text-foreground" : "text-muted-foreground"}`}
            >
              {label}
              {id === "tags" && hookTags.length ? <span className="ml-1 font-mono text-[10.5px] opacity-70">{hookTags.length}</span> : null}
            </Button>
          )
        })}
      </div>

      <div className="doc-scroll min-h-0 flex-1 overflow-auto p-4">
        {tab === "overview" ? (
          <div data-testid="hook-overview" className="flex flex-col gap-4">
            {state.hookRead?.reach ? <CapabilityReach reach={state.hookRead.reach} scope="This check reads the hook declaration and any script shown in Source." /> : null}

            {hook.sourceKind === "library" || hook.approvalHash || hook.approvalStatus ? (
              <section data-testid="hook-approval-panel" className="flex flex-col gap-2">
                <Cap>Hash-bound approval</Cap>
                <div className={`flex flex-col gap-2.5 rounded-lg border p-3 text-xs ${
                  hook.refused || hook.approvalStatus === "refused"
                    ? "border-destructive/30 bg-destructive/10"
                    : hook.approvalStatus === "allowed"
                      ? "border-success-border bg-success-soft/50"
                      : "border-warning-border bg-warning-soft/50"
                }`}>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-1.5 font-semibold">
                      {hook.refused || hook.approvalStatus === "refused" ? (
                        <><BanIcon className="size-4 text-destructive-foreground" /><span>Refused by safety policy</span></>
                      ) : hook.approvalStatus === "allowed" ? (
                        <><ShieldCheckIcon className="size-4 text-success-foreground" /><span>Approved for exact SHA-256</span></>
                      ) : hook.approvalStatus === "changed" ? (
                        <><ShieldAlertIcon className="size-4 text-warning-foreground" /><span>Hook bytes changed since last approval</span></>
                      ) : hook.approvalStatus === "still-active" ? (
                        <><ShieldAlertIcon className="size-4 text-warning-foreground" /><span>Still active in a generated copy</span></>
                      ) : (
                        <><ShieldAlertIcon className="size-4 text-warning-foreground" /><span>Approval required before running in profiles</span></>
                      )}
                    </div>
                    <div className="flex items-center gap-1.5">
                      <Button
                        type="button"
                        variant="brand"
                        size="xs"
                        data-focus-key="hook-approve"
                        disabled={!approveAllowed}
                        onClick={() => {
                          if (approveAllowed && hook.approvalHash) {
                            actions.approveHookPart(hook.partId ?? hook.id, hook.approvalHash, hook.name)
                          }
                        }}
                      >
                        <CheckCircle2Icon data-icon="inline-start" />Approve
                      </Button>
                      <Button
                        type="button"
                        variant="destructive"
                        size="xs"
                        data-focus-key="hook-deny"
                        disabled={!denyAllowed}
                        onClick={() => actions.denyHookPart(hook.partId ?? hook.id, hook.name)}
                      >
                        <BanIcon data-icon="inline-start" />Deny
                      </Button>
                    </div>
                  </div>
                  {hook.refused ? (
                    <div className="text-destructive-foreground">{hook.refused}</div>
                  ) : null}
                  {hook.approvalHash ? (
                    <div className="flex flex-col gap-1">
                      <span className="text-[11px] text-muted-foreground">Bound SHA-256 (exact config and files):</span>
                      <div className="flex items-center gap-1.5">
                        <code
                          data-testid="hook-approval-hash"
                          className="min-w-0 flex-1 rounded bg-background/80 px-2 py-1 font-mono text-[11px] break-all text-foreground"
                        >
                          {hook.approvalHash}
                        </code>
                        <Button type="button" variant="outline" size="xs" aria-label="Copy SHA-256 hash" onClick={() => void copyText("hash", hook.approvalHash!)}>
                          {copiedKey === "hash" ? <CheckIcon /> : <CopyIcon />}
                        </Button>
                      </div>
                    </div>
                  ) : null}
                  {hook.files?.length ? (
                    <div className="text-[11px] text-muted-foreground">
                      Covered files: <span className="font-mono text-foreground">{hook.files.join(", ")}</span>
                    </div>
                  ) : null}
                  {hook.oldCopies?.length ? <OldCopies what="hook" places={hook.oldCopies} /> : null}
                </div>
              </section>
            ) : null}

            {hook.enforced ? (
              <Alert variant="warning">
                <LockIcon className="size-4" />
                <AlertDescription className="text-xs">
                  {hook.policyReason ?? "This hook is enforced by system policy and cannot be disabled by Packdeck."}
                </AlertDescription>
              </Alert>
            ) : null}

            {hook.duplicateStatus.status !== "unique" ? (
              <section className="flex flex-col gap-2">
                <Cap>Duplicate / shadow status</Cap>
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-warning-border bg-warning-soft p-3 text-xs text-warning-foreground">
                  <div className="min-w-0 flex-1">
                    <b className="font-semibold">{hook.duplicateStatus.status === "active-duplicate" ? "Active duplicate load" : hook.duplicateStatus.status === "standby-duplicate" ? "Duplicate, on standby" : hook.duplicateStatus.status === "inactive-duplicate" ? "Duplicate, not loaded" : hook.duplicateStatus.status === "shadowed" ? "Shadowed hook" : "Symlink alias"}</b>
                    {hook.duplicateStatus.detail ? <div className="mt-0.5 text-foreground">{hook.duplicateStatus.detail}</div> : null}
                  </div>
                  {offersDeduplicate ? (
                    <Button type="button" variant="outline" size="xs" disabled={busy} onClick={actions.runDeduplicate}>
                      <GitCompareIcon data-icon="inline-start" />Deduplicate
                    </Button>
                  ) : null}
                </div>
              </section>
            ) : null}

            <section className="flex flex-col gap-2">
              <div className="flex items-center justify-between">
                <Cap>Hook overview</Cap>
                <Button
                  type="button"
                  variant="outline"
                  size="xs"
                  data-focus-key="hook-open-test-run"
                  onClick={() => set({ inspectorTab: "test-run" })}
                >
                  <PlayIcon data-icon="inline-start" />Open Test Run
                </Button>
              </div>
              <div className="grid grid-cols-2 gap-2 rounded-lg border bg-card p-3 text-xs max-[520px]:grid-cols-1">
                <div>
                  <div className="text-[11px] text-muted-foreground">Event</div>
                  <div className="font-medium">{hook.event}{hook.rawEvent && hook.rawEvent !== hook.event ? <span className="ml-1 font-mono text-[11px] text-muted-foreground">({hook.rawEvent})</span> : null}</div>
                </div>
                <div>
                  <div className="text-[11px] text-muted-foreground">Matcher</div>
                  <div className="font-mono">{hook.matcher || "*"}</div>
                </div>
                <div>
                  <div className="text-[11px] text-muted-foreground">Kind &amp; storage</div>
                  <div className="font-mono">{hook.kind} · {hook.storage}</div>
                </div>
                <div>
                  <div className="text-[11px] text-muted-foreground">Fail policy &amp; timeout</div>
                  <div>{hookFailPolicyLabel(hook)}{hook.timeout ? ` · ${formatTimeoutLabel(hook.timeout * 1000)}` : ""}</div>
                </div>
                {hook.command ? (
                  <div className="col-span-full">
                    <div className="text-[11px] text-muted-foreground">Command</div>
                    <pre className="mt-0.5 rounded bg-muted px-2.5 py-1.5 font-mono text-[11.5px] whitespace-pre-wrap [overflow-wrap:anywhere]">{hook.command}</pre>
                  </div>
                ) : null}
                {hook.url ? (
                  <div className="col-span-full">
                    <div className="text-[11px] text-muted-foreground">Endpoint URL</div>
                    <pre className="mt-0.5 rounded bg-muted px-2.5 py-1.5 font-mono text-[11.5px] whitespace-pre-wrap [overflow-wrap:anywhere]">{hook.url}</pre>
                  </div>
                ) : null}
                <div className="col-span-full">
                  <div className="text-[11px] text-muted-foreground">Source file</div>
                  <div className="font-mono text-[11px] break-all text-sidebar-foreground">{hook.sourceFile}</div>
                </div>
                <div className="col-span-full">
                  <div className="text-[11px] text-muted-foreground">Content SHA-256</div>
                  <div className="font-mono text-[11px] break-all text-muted-foreground">{hook.sha256}</div>
                </div>
              </div>
            </section>

            <HookCheckTriggerSection hook={hook} />

            <section className="flex flex-col gap-2">
              <Cap>Per-agent status</Cap>
              {hook.states.some((st) => sharedHookAgents(hook, st.harness).length > 0) ? (
                <p data-testid="hook-shared-agents-note" className="text-xs text-muted-foreground">
                  {hook.stashed || hook.quarantined
                    ? "Listed for these agents when switched off from one file. Switching it from one agent below checks current readers and asks if another agent is affected."
                    : "Listed for these agents from one file. Switching it from one agent below checks current readers and asks if another agent is affected."}
                </p>
              ) : null}
              <div className="flex flex-col gap-1.5">
                {hook.states.map((st) => {
                  const name = labels[st.harness] ?? st.harness
                  const stateOn = st.status === "on" || st.status === "allowed" || st.status === "enforced"
                  return (
                    <div key={st.harness} className="flex items-center gap-2.5 rounded-lg border bg-card px-3 py-2">
                      <HarnessIcon harness={st.harness} className="size-4 text-foreground" />
                      <div className="min-w-0 flex-1">
                        <div className="text-xs font-semibold">{name}</div>
                        <div className="text-[11px] text-muted-foreground">
                          {entityStateLabel(st.status)} · {st.mode}{st.detail ? ` · ${st.detail}` : ""}
                        </div>
                      </div>
                      {st.canToggle && hook.sourceKind !== "library" && !hook.enforced ? (
                        <PanelSwitch
                          checked={stateOn}
                          label={`Toggle ${hook.name} for ${name}`}
                          disabled={busy}
                          onChange={() => actions.toggleHook(hook.id, !stateOn, st.harness, { singleAgent: true })}
                        />
                      ) : (
                        <Badge variant={hook.enforced ? "warning" : "secondary"} className="gap-1 text-[10.5px]">
                          {hook.enforced || !st.canToggle ? <LockIcon className="size-2.5" /> : null}
                          {entityStateLabel(st.status)}
                        </Badge>
                      )}
                    </div>
                  )
                })}
              </div>
            </section>

            <section className="flex flex-col gap-2">
              <Cap>In profiles</Cap>
              <div className="flex flex-wrap gap-1.5">
                {holders.length
                  ? holders.map((q) => <Badge key={q.name} variant={q.on ? "success" : "secondary"}>{`${q.name} · ${q.on ? "on" : "off"}`}</Badge>)
                  : <span className="text-xs text-muted-foreground">None yet</span>}
              </div>
              {target && !inTarget && canAddHookToProfile(hook) ? (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="self-start"
                  disabled={busy}
                  onClick={() => actions.addEntityToProfile(target.name, hook.packId, "hook", hook.id, hook.name)}
                >
                  <PlusIcon data-icon="inline-start" />{`Add to ${target.name}`}
                </Button>
              ) : null}
            </section>
          </div>
        ) : null}

        {tab === "test-run" ? (
          <HookTestRunTab key={hookId} hook={hook} />
        ) : null}

        {tab === "source" ? (
          <div className="flex flex-col gap-3">
            {state.readerError ? (
              <Alert variant="destructive"><AlertDescription>{state.readerError}</AlertDescription></Alert>
            ) : state.hookRead === null ? (
              <p className="text-xs text-muted-foreground">Loading hook source…</p>
            ) : (
              <>
                <div className="flex items-center justify-between gap-2">
                  <code className="truncate font-mono text-xs text-muted-foreground">{state.hookRead.hook.sourceFile}</code>
                  <Button type="button" variant="outline" size="xs" onClick={() => void copyText("source", state.hookRead!.content)}>
                    {copiedKey === "source" ? <CheckIcon data-icon="inline-start" /> : <CopyIcon data-icon="inline-start" />}
                    {copiedKey === "source" ? "Copied" : "Copy"}
                  </Button>
                </div>
                <HookCode path={state.hookRead.hook.sourceFile} source={state.hookRead.content} />
                {state.hookRead.scriptPath && state.hookRead.scriptContent !== undefined ? (
                  <div className="flex flex-col gap-1.5">
                    <div className="flex items-center justify-between gap-2">
                      <Cap>Referenced script: <span className="font-mono normal-case">{state.hookRead.scriptPath}</span></Cap>
                      <Button type="button" variant="outline" size="xs" onClick={() => void copyText("script", state.hookRead!.scriptContent!)}>
                        {copiedKey === "script" ? <CheckIcon data-icon="inline-start" /> : <CopyIcon data-icon="inline-start" />}
                        {copiedKey === "script" ? "Copied" : "Copy script"}
                      </Button>
                    </div>
                    <HookCode path={state.hookRead.scriptPath} source={state.hookRead.scriptContent} />
                  </div>
                ) : null}
              </>
            )}
          </div>
        ) : null}

        {tab === "tags" ? (
          <div className="flex flex-col gap-4">
            <section className="flex flex-col gap-2">
              <Cap>Hook tags</Cap>
              <div className="flex flex-wrap gap-1.5">
                {hookTags.length ? hookTags.map((tag) => (
                  <Badge key={tag} variant="outline" className={`gap-1 pr-1 ${tagBadgeClass(tag)}`}>
                    <TagIcon className="size-2.5" />
                    <span>{tag}</span>
                    <button
                      type="button"
                      aria-label={`Remove tag ${tag}`}
                      disabled={busy}
                      onClick={() => actions.setSkillTags(key, hookTags.filter((t) => t !== tag))}
                      className="ml-0.5 rounded-full p-0.5 hover:bg-background/40"
                    >
                      <XIcon className="size-2.5" />
                    </button>
                  </Badge>
                )) : <span className="text-xs text-muted-foreground">Untagged</span>}
              </div>
              <form
                className="flex items-center gap-2"
                onSubmit={(e) => {
                  e.preventDefault()
                  const additions = tagDraft.split(",").map((t) => t.trim()).filter(Boolean)
                  if (!additions.length) return
                  actions.setSkillTags(key, [...hookTags, ...additions])
                  setTagDraft("")
                }}
              >
                <Input
                  aria-label="Add tag"
                  placeholder="Add tag (comma separated)..."
                  className="h-8 flex-1 text-xs"
                  value={tagDraft}
                  disabled={busy}
                  onChange={(e) => setTagDraft(e.target.value)}
                />
                <Button type="submit" size="sm" disabled={busy || !tagDraft.trim()}>Add tag</Button>
              </form>
            </section>
            {allLibraryTags.length ? (
              <section className="flex flex-col gap-2">
                <Cap>Quick-pick existing tags</Cap>
                <div className="flex flex-wrap gap-1.5">
                  {allLibraryTags.map((tag) => {
                    const has = hookTags.some((t) => t.toLowerCase() === tag.toLowerCase())
                    return (
                      <Button
                        key={tag}
                        type="button"
                        variant="outline"
                        size="xs"
                        disabled={busy}
                        onClick={() => {
                          const next = has
                            ? hookTags.filter((t) => t.toLowerCase() !== tag.toLowerCase())
                            : [...hookTags, tag]
                          actions.setSkillTags(key, next)
                        }}
                        className={`h-6 rounded-full px-2.5 text-[11px] ${has ? tagBadgeClass(tag) : ""}`}
                      >
                        {has ? `✓ ${tag}` : `+ ${tag}`}
                      </Button>
                    )
                  })}
                </div>
              </section>
            ) : null}
          </div>
        ) : null}
      </div>
    </>
  )
}

function triggerStatusStyle(status: TriggerStatus): {
  variant: "success" | "destructive" | "warning" | "secondary"
  label: string
} {
  switch (status) {
    case "match": return { variant: "success", label: "Match" }
    case "no-match": return { variant: "destructive", label: "Does not match" }
    case "not-evaluated": return { variant: "warning", label: "Not evaluated" }
    case "incomplete": return { variant: "secondary", label: "Enter a tool name" }
  }
}

function stepStatusStyle(status: TriggerStatus): {
  variant: "success" | "destructive" | "warning" | "secondary"
  label: string
} {
  switch (status) {
    case "match": return { variant: "success", label: "Match" }
    case "no-match": return { variant: "destructive", label: "Mismatch" }
    case "not-evaluated": return { variant: "warning", label: "Not evaluated" }
    case "incomplete": return { variant: "secondary", label: "Waiting" }
  }
}

const SAMPLE_EVENT_LABELS: Record<ClaudeToolEvent, string> = {
  PreToolUse: "PreToolUse · before tool",
  PostToolUse: "PostToolUse · after success",
  PostToolUseFailure: "PostToolUseFailure · after failure",
}

function initialSampleEvent(hook: HookRecord): ClaudeToolEvent {
  const recorded = hook.rawEvent ?? hook.event
  return (CLAUDE_TOOL_EVENTS as readonly string[]).includes(recorded) ? (recorded as ClaudeToolEvent) : "PreToolUse"
}

function HookCheckTriggerSection({ hook }: { hook: HookRecord }) {
  const [sampleEvent, setSampleEvent] = React.useState<ClaudeToolEvent>(() => initialSampleEvent(hook))
  const [sampleTool, setSampleTool] = React.useState("")
  const result = React.useMemo(
    () => evaluateClaudeHookTrigger(hook, sampleEvent, sampleTool),
    [hook, sampleEvent, sampleTool],
  )
  const overall = triggerStatusStyle(result.status)
  const eventStyle = stepStatusStyle(result.eventCheck.status)
  const matcherStyle = stepStatusStyle(result.matcherCheck.status)

  return (
    <section data-testid="hook-check-trigger" className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Cap>Check trigger</Cap>
        <Badge variant="secondary" className="text-[10.5px]">Preview only · no script runs</Badge>
      </div>
      <div className="flex flex-col gap-3 rounded-lg border bg-card p-3 text-xs">
        <div className="grid grid-cols-2 gap-2 max-[520px]:grid-cols-1">
          <div className="flex flex-col gap-1">
            <label htmlFor="hook-trigger-event" className="text-[11px] font-semibold tracking-[.04em] text-muted-foreground uppercase">
              Sample event
            </label>
            <NativeSelect
              id="hook-trigger-event"
              size="sm"
              aria-label="Sample event"
              className="w-full"
              value={sampleEvent}
              onChange={(e) => setSampleEvent(e.target.value as ClaudeToolEvent)}
            >
              {CLAUDE_TOOL_EVENTS.map((ev) => (
                <NativeSelectOption key={ev} value={ev}>{SAMPLE_EVENT_LABELS[ev]}</NativeSelectOption>
              ))}
            </NativeSelect>
          </div>
          <div className="flex flex-col gap-1">
            <label htmlFor="hook-trigger-tool" className="text-[11px] font-semibold tracking-[.04em] text-muted-foreground uppercase">
              Tool name
            </label>
            <Input
              id="hook-trigger-tool"
              aria-label="Sample tool name"
              placeholder="e.g. Write"
              className="h-7 font-mono text-xs"
              spellCheck={false}
              value={sampleTool}
              onChange={(e) => setSampleTool(e.target.value)}
            />
          </div>
        </div>

        <div
          data-testid="hook-trigger-result"
          aria-live="polite"
          className={`flex flex-col gap-2 rounded-md border p-2.5 ${
            result.status === "match"
              ? "border-success-border bg-success-soft/50"
              : result.status === "no-match"
                ? "border-destructive/30 bg-destructive/10"
                : result.status === "not-evaluated"
                  ? "border-warning-border bg-warning-soft/50"
                  : "border-border bg-surface"
          }`}
        >
          <div className="flex flex-wrap items-center gap-2">
            <Badge data-testid="hook-trigger-status" variant={overall.variant} className="text-[10.5px]">
              {overall.label}
            </Badge>
            <span className="min-w-0 flex-1 font-medium text-foreground [overflow-wrap:anywhere]">{result.summary}</span>
          </div>

          <div className="flex flex-col gap-1.5 border-t border-border/60 pt-2">
            <div data-testid="hook-trigger-dialect" className="flex flex-wrap items-start gap-2">
              <span className="w-20 shrink-0 text-[11px] font-medium text-muted-foreground">Dialect</span>
              <Badge variant={result.dialect.supported ? "secondary" : "warning"} className="text-[10px]">
                {result.dialect.supported ? result.dialect.label : "Not evaluated"}
              </Badge>
              <span className="min-w-0 flex-1 text-[11px] text-muted-foreground [overflow-wrap:anywhere]">{result.dialect.detail}</span>
            </div>

            <div data-testid="hook-trigger-event-check" className="flex flex-wrap items-start gap-2">
              <span className="w-20 shrink-0 text-[11px] font-medium text-muted-foreground">Event</span>
              <Badge variant={eventStyle.variant} className="text-[10px]">{eventStyle.label}</Badge>
              <span className="min-w-0 flex-1 text-[11px] text-foreground [overflow-wrap:anywhere]">{result.eventCheck.detail}</span>
            </div>

            <div data-testid="hook-trigger-matcher-check" className="flex flex-wrap items-start gap-2">
              <span className="w-20 shrink-0 text-[11px] font-medium text-muted-foreground">Matcher</span>
              <Badge variant={matcherStyle.variant} className="text-[10px]">{`${matcherStyle.label} · ${result.matcherKind}`}</Badge>
              <div className="min-w-0 flex-1 text-[11px] text-foreground [overflow-wrap:anywhere]">
                <span>{result.matcherCheck.detail}</span>
                <div className="mt-0.5 font-mono text-[10.5px] text-muted-foreground break-all">{`Recorded: ${result.matcherDisplay}`}</div>
              </div>
            </div>

            {result.conditionsCheck ? (
              <div data-testid="hook-trigger-conditions-check" className="flex flex-wrap items-start gap-2">
                <span className="w-20 shrink-0 text-[11px] font-medium text-muted-foreground">Conditions</span>
                <Badge variant="warning" className="text-[10px]">Not evaluated</Badge>
                <span className="min-w-0 flex-1 text-[11px] text-foreground [overflow-wrap:anywhere]">{result.conditionsCheck.detail}</span>
              </div>
            ) : null}
          </div>

          {result.notes.length > 0 ? (
            <ul className="m-0 list-disc space-y-0.5 border-t border-border/60 pt-2 pl-4 text-[11px] text-muted-foreground">
              {result.notes.map((note, idx) => (
                <li key={idx} className="[overflow-wrap:anywhere]">{note}</li>
              ))}
            </ul>
          ) : null}

          <p data-testid="hook-trigger-disclaimer" className="m-0 border-t border-border/60 pt-2 text-[11px] text-muted-foreground">
            {result.disclaimer}
          </p>
        </div>
      </div>
    </section>
  )
}

function HookTestRunTab({ hook }: { hook: HookRecord }) {
  const [dialect, setDialect] = React.useState<HookDialect | undefined>(undefined)
  const [event, setEvent] = React.useState<string | undefined>(undefined)
  // null means use the active dialect/event preset returned by preview; non-null tracks user edits without feedback loops.
  const [customStdin, setCustomStdin] = React.useState<string | null>(null)
  const [envOptIn, setEnvOptIn] = React.useState<string[]>([])
  const [cwdMode, setCwdMode] = React.useState<"scratch" | "custom">("scratch")
  const [customCwd, setCustomCwd] = React.useState("")
  const [timeoutSec, setTimeoutSec] = React.useState<number | undefined>(undefined)
  const [allowHttp, setAllowHttp] = React.useState(false)
  const [showKeptEnv, setShowKeptEnv] = React.useState(false)
  const [previewNonce, setPreviewNonce] = React.useState(0)

  const [preview, setPreview] = React.useState<HookTestPreview | null>(null)
  const [previewInputKey, setPreviewInputKey] = React.useState<string | null>(null)
  const [previewLoading, setPreviewLoading] = React.useState(true)
  const [previewError, setPreviewError] = React.useState("")

  const [running, setRunning] = React.useState(false)
  const [stopping, setStopping] = React.useState(false)
  const [runError, setRunError] = React.useState("")
  const [result, setResult] = React.useState<HookTestResult | null>(null)
  const { copiedKey: copiedStream, copyText: copyStream } = useInspectorCopy()

  const previewSeq = React.useRef(0)
  const activeRunId = React.useRef<string | null>(null)
  const runCounter = React.useRef(0)

  // Cancel any still-running test when the inspector closes or switches hooks.
  React.useEffect(() => () => {
    if (activeRunId.current) {
      const id = activeRunId.current
      activeRunId.current = null
      void request("packdeck.hook.cancel", { runId: id }).catch(() => undefined)
    }
  }, [])

  const stdinDirty = customStdin !== null
  const displayedStdin = customStdin ?? preview?.stdinJson ?? ""

  const inputState: HookTestInputState = React.useMemo(() => ({
    hookId: hook.id,
    hookSha256: hook.sha256,
    approvalHash: hook.approvalHash,
    dialect: dialect ?? preview?.dialect,
    event: event ?? preview?.event,
    stdinJson: customStdin ?? preview?.stdinJson ?? "",
    envOptIn,
    cwdMode,
    customCwd,
    timeoutSec,
    allowHttp,
  }), [hook.id, hook.sha256, hook.approvalHash, dialect, event, customStdin, preview?.dialect, preview?.event, preview?.stdinJson, envOptIn, cwdMode, customCwd, timeoutSec, allowHttp])

  React.useEffect(() => {
    const seq = ++previewSeq.current
    setPreviewLoading(true)
    setPreviewError("")

    const load = () => {
      const sanitizedOptIn = [...new Set(envOptIn.filter((n) => !isAlwaysBlockedHookEnv(n)))].sort()
      const payload: Record<string, unknown> = {
        id: hook.id,
        ...(dialect !== undefined ? { dialect } : {}),
        ...(event !== undefined ? { event } : {}),
        ...(customStdin !== null ? { stdinJson: customStdin } : {}),
        envOptIn: sanitizedOptIn,
        ...(cwdMode === "custom" && customCwd.trim() ? { cwd: customCwd.trim() } : {}),
        ...(timeoutSec !== undefined ? { timeoutSec } : {}),
        allowHttp,
      }
      void request("packdeck.hook.preview", payload).then(
        (next: HookTestPreview) => {
          if (previewSeq.current !== seq) return
          if (timeoutSec !== undefined && timeoutSec * 1000 > next.timeoutMaxMs) {
            setTimeoutSec(undefined)
            return
          }
          const effectiveStdin = customStdin ?? next.stdinJson
          const resolvedKey = hookTestInputKey({
            hookId: hook.id,
            hookSha256: hook.sha256,
            approvalHash: hook.approvalHash,
            dialect: next.dialect,
            event: next.event,
            stdinJson: effectiveStdin,
            envOptIn: sanitizedOptIn,
            cwdMode,
            customCwd,
            timeoutSec,
            allowHttp,
          })
          setPreview(next)
          setPreviewInputKey(resolvedKey)
          setPreviewLoading(false)
          setPreviewError("")
        },
        (err: unknown) => {
          if (previewSeq.current !== seq) return
          setPreviewLoading(false)
          setPreviewError((err as Error)?.message || String(err))
        },
      )
    }

    // Debounce typing in stdin/custom folder slightly; selectors & toggles refresh at once.
    const delayMs = customStdin !== null || (cwdMode === "custom" && customCwd.length > 0) ? 120 : 0
    const timer = delayMs ? window.setTimeout(load, delayMs) : null
    if (!delayMs) load()
    return () => { if (timer !== null) window.clearTimeout(timer) }
  }, [hook.id, hook.sha256, hook.approvalHash, dialect, event, customStdin, envOptIn, cwdMode, customCwd, timeoutSec, allowHttp, previewNonce])

  const gate = { input: inputState, preview, previewInputKey, previewLoading, running }
  const runAllowed = canRunHookTest(gate)

  const runTest = async () => {
    const runId = `hook-test-${Date.now()}-${++runCounter.current}`
    const payload = buildHookTestRequest(gate, runId)
    if (!payload) return
    activeRunId.current = runId
    setRunning(true)
    setStopping(false)
    setRunError("")
    try {
      const answer = await request("packdeck.hook.test", payload) as HookTestResult
      if (activeRunId.current === runId) {
        setResult(answer)
      }
    } catch (err: unknown) {
      if (activeRunId.current === runId) {
        setRunError((err as Error)?.message || String(err))
      }
    } finally {
      if (activeRunId.current === runId) {
        activeRunId.current = null
        setRunning(false)
        setStopping(false)
      }
    }
  }

  const stopTest = () => {
    const id = activeRunId.current
    if (!id || stopping) return
    setStopping(true)
    void request("packdeck.hook.cancel", { runId: id }).catch(() => undefined)
  }

  const toggleOptIn = (name: string) => {
    if (isAlwaysBlockedHookEnv(name)) return
    setEnvOptIn((prev) => (prev.includes(name) ? prev.filter((item) => item !== name) : [...prev, name]))
  }

  const activeDialect = dialect ?? preview?.dialect ?? "claude"
  const activeEvent = event ?? preview?.event ?? hook.event
  const presets = preview?.availablePresets ?? []
  const currentPreset = presets.find((p) => p.event === activeEvent)
  const alwaysBlockedNames = (preview?.env.stripped ?? []).filter(isAlwaysBlockedHookEnv)
  const serverOptedIn = new Set(preview?.env.optedIn ?? [])
  const optInNames = [...new Set([
    ...(preview?.env.stripped ?? []).filter((name) => !isAlwaysBlockedHookEnv(name)),
    ...(preview?.env.optedIn ?? []),
    ...(previewLoading ? envOptIn.filter((name) => !isAlwaysBlockedHookEnv(name)) : []),
  ])].sort()

  return (
    <div data-testid="hook-test-run-tab" className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border bg-surface px-3 py-2 text-xs">
        <div className="flex items-center gap-1.5 text-muted-foreground">
          <ShieldCheckIcon className="size-3.5 shrink-0 text-success-foreground" />
          <span>Preview-first isolated runner. Hooks never auto-run and test runs never edit approvals.json.</span>
        </div>
      </div>

      {previewError ? (
        <Alert variant="destructive">
          <TriangleAlertIcon className="size-4" />
          <AlertDescription className="flex flex-wrap items-center justify-between gap-2 text-xs">
            <span>{previewError}</span>
            <Button
              type="button"
              variant="outline"
              size="xs"
              data-focus-key="hook-preview-refresh"
              disabled={running || previewLoading}
              onClick={() => setPreviewNonce((n) => n + 1)}
              className="h-6 px-2 text-[11px]"
            >
              <RotateCcwIcon data-icon="inline-start" />Refresh preview
            </Button>
          </AlertDescription>
        </Alert>
      ) : null}

      {preview && !preview.runnable && preview.refusedReason ? (
        <Alert variant="destructive">
          <BanIcon className="size-4" />
          <AlertDescription className="text-xs">{preview.refusedReason}</AlertDescription>
        </Alert>
      ) : null}

      <section className="grid grid-cols-[auto_minmax(0,auto)_auto] justify-start gap-2 max-[560px]:grid-cols-1">
        <div className="flex flex-col gap-1">
          <label htmlFor="hook-dialect-select" className="text-[11px] font-semibold tracking-[.04em] text-muted-foreground uppercase">
            Dialect
          </label>
          <NativeSelect
            id="hook-dialect-select"
            size="sm"
            aria-label="Hook dialect"
            value={activeDialect}
            disabled={running}
            onChange={(e) => {
              setDialect(e.target.value as HookDialect)
              setEvent(undefined)
              setCustomStdin(null)
              setTimeoutSec(undefined)
            }}
          >
            {(preview?.availableDialects ?? (Object.keys(DIALECT_LABELS) as HookDialect[])).map((d) => (
              <NativeSelectOption key={d} value={d}>{DIALECT_LABELS[d] ?? d}</NativeSelectOption>
            ))}
          </NativeSelect>
        </div>

        <div className="flex flex-col gap-1">
          <label htmlFor="hook-preset-select" className="text-[11px] font-semibold tracking-[.04em] text-muted-foreground uppercase">
            Event preset
          </label>
          <NativeSelect
            id="hook-preset-select"
            size="sm"
            aria-label="Event preset"
            value={activeEvent}
            disabled={running || presets.length === 0}
            onChange={(e) => {
              setEvent(e.target.value)
              setCustomStdin(null)
              setTimeoutSec(undefined)
            }}
          >
            {presets.length > 0 && activeEvent && !presets.some((p) => p.event === activeEvent) ? (
              <NativeSelectOption value={activeEvent}>{activeEvent}</NativeSelectOption>
            ) : null}
            {presets.length > 0
              ? presets.map((p) => (
                <NativeSelectOption key={p.event} value={p.event}>{p.label}</NativeSelectOption>
              ))
              : <NativeSelectOption value={activeEvent}>{activeEvent}</NativeSelectOption>}
          </NativeSelect>
        </div>

        <div className="flex flex-col gap-1">
          <label htmlFor="hook-timeout-select" className="text-[11px] font-semibold tracking-[.04em] text-muted-foreground uppercase">
            Timeout
          </label>
          <NativeSelect
            id="hook-timeout-select"
            size="sm"
            aria-label="Timeout seconds"
            value={timeoutSec === undefined ? "" : String(timeoutSec)}
            disabled={running}
            onChange={(e) => setTimeoutSec(e.target.value === "" ? undefined : Number(e.target.value))}
          >
            <NativeSelectOption value="">
              {preview
                ? `${preview.timeoutFromHook ? "Hook" : "Default"} (${formatTimeoutLabel(preview.timeoutBaseMs)})`
                : "Default"}
            </NativeSelectOption>
            {(preview ? timeoutPresetOptions(preview.timeoutMaxMs) : HOOK_TIMEOUT_PRESETS).map((sec) => (
              <NativeSelectOption key={sec} value={String(sec)}>
                {sec === 1 ? "1 second" : `${sec} seconds`}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </div>
      </section>

      {currentPreset?.description ? (
        <p className="-mt-2 text-[11px] text-muted-foreground">{currentPreset.description}</p>
      ) : null}

      <section className="flex flex-col gap-1.5">
        <div className="flex items-center justify-between gap-2">
          <Cap>Editable stdin JSON</Cap>
          <div className="flex items-center gap-1.5">
            {preview ? (
              <Badge variant={preview.stdinValidJson ? "success" : "destructive"} className="text-[10px]">
                {preview.stdinValidJson ? "Valid JSON" : "Invalid JSON"}
              </Badge>
            ) : null}
            {stdinDirty ? (
              <Button
                type="button"
                variant="ghost"
                size="xs"
                data-focus-key="hook-test-reset-preset"
                disabled={running}
                onClick={() => setCustomStdin(null)}
                className="h-6 px-1.5 text-[11px]"
              >
                <RotateCcwIcon data-icon="inline-start" />Reset preset
              </Button>
            ) : null}
          </div>
        </div>
        <Textarea
          aria-label="Stdin JSON payload"
          data-testid="hook-stdin-json"
          rows={6}
          disabled={running}
          value={displayedStdin}
          onChange={(e) => setCustomStdin(e.target.value)}
          className="min-h-28 font-mono text-xs"
          spellCheck={false}
        />
      </section>

      {hook.kind === "command" ? (
        <HookGuardrails hookId={hook.id} hookVersion={`${hook.sha256}:${hook.approvalHash ?? ""}`} input={{ dialect: activeDialect, event: activeEvent, stdinJson: displayedStdin }}
          canSave={Boolean(preview?.runnable && preview.scriptPath && preview.scriptSha256 && !preview.useShell && displayedStdin && !previewLoading && !previewError)}
          unsupported={Boolean(preview && (!preview.runnable || !preview.scriptPath || !preview.scriptSha256 || preview.useShell))}
          testRunning={running} />
      ) : null}

      <section className="flex flex-col gap-2">
        <Cap>Working folder</Cap>
        <div role="radiogroup" aria-label="Working folder" className="flex flex-wrap gap-2">
          <Button
            type="button"
            role="radio"
            aria-checked={cwdMode === "scratch"}
            variant={cwdMode === "scratch" ? "default" : "outline"}
            size="sm"
            data-focus-key="hook-cwd-scratch"
            disabled={running}
            onClick={() => setCwdMode("scratch")}
          >
            <ShieldCheckIcon data-icon="inline-start" />Scratch folder (isolated)
          </Button>
          <Button
            type="button"
            role="radio"
            aria-checked={cwdMode === "custom"}
            variant={cwdMode === "custom" ? "default" : "outline"}
            size="sm"
            data-focus-key="hook-cwd-custom"
            disabled={running}
            onClick={() => setCwdMode("custom")}
          >
            <FolderOpenIcon data-icon="inline-start" />Custom folder
          </Button>
        </div>
        {cwdMode === "scratch" ? (
          <div className="text-[11px] text-muted-foreground">
            Runs in a fresh disposable scratch directory (<code className="font-mono">~/.packdeck/tmp/hook-test-*</code>), captures added/modified/deleted files, then deletes the folder.
          </div>
        ) : (
          <div className="flex flex-col gap-1.5">
            <Input
              aria-label="Custom working folder"
              placeholder="/path/to/working/folder"
              value={customCwd}
              disabled={running}
              onChange={(e) => setCustomCwd(e.target.value)}
              className="h-8 font-mono text-xs"
            />
            <Alert variant="warning">
              <TriangleAlertIcon className="size-4" />
              <AlertDescription className="text-xs">
                {preview?.cwdWarning || "Custom folder runs directly in the path above. File writes are NOT rolled back and no scratch file diff is captured."}
              </AlertDescription>
            </Alert>
          </div>
        )}
      </section>

      <section data-testid="hook-env-list" className="flex flex-col gap-2">
        <div className="flex items-center justify-between gap-2">
          <Cap>Scrubbed environment</Cap>
          <div className="flex items-center gap-1.5">
            <Badge variant="secondary" className="font-mono text-[10px]">
              {preview ? `${preview.env.stripped.length} scrubbed · ${preview.env.kept.length} kept` : "Loading…"}
            </Badge>
            <Button
              type="button"
              variant="ghost"
              size="xs"
              onClick={() => setShowKeptEnv((v) => !v)}
              className="h-6 px-2 text-[11px]"
            >
              {showKeptEnv ? "Hide kept env" : "Show kept env"}
            </Button>
          </div>
        </div>
        <div className="rounded-lg border bg-card p-2.5 text-xs">
          {optInNames.length > 0 || alwaysBlockedNames.length > 0 ? (
            <div className="flex flex-col gap-2">
              {optInNames.length > 0 ? (
                <div className="flex flex-col gap-1.5">
                  <div className="text-[11px] text-muted-foreground">
                    Sensitive host variables scrubbed by default (tick to opt in for this test run only):
                  </div>
                  <div className="flex max-h-28 flex-wrap gap-2 overflow-auto">
                    {optInNames.map((name) => {
                      const opted = previewLoading ? envOptIn.includes(name) : serverOptedIn.has(name)
                      return (
                        <label
                          key={name}
                          className={`inline-flex cursor-pointer items-center gap-1.5 rounded-md border px-2 py-1 font-mono text-[11px] ${
                            opted ? "border-warning-border bg-warning-soft text-warning-foreground" : "border-border bg-muted/40 text-muted-foreground"
                          }`}
                        >
                          <Checkbox
                            checked={opted}
                            aria-label={`Opt in env ${name}`}
                            disabled={running}
                            onCheckedChange={() => toggleOptIn(name)}
                          />
                          <span>{name}</span>
                        </label>
                      )
                    })}
                  </div>
                </div>
              ) : null}
              {alwaysBlockedNames.length > 0 ? (
                <div className="flex flex-col gap-1">
                  <div className="text-[11px] text-muted-foreground">
                    Always blocked from hook runs (cannot be opted in):
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    {alwaysBlockedNames.map((name) => (
                      <Badge key={name} variant="secondary" className="gap-1 font-mono text-[11px] text-muted-foreground">
                        <LockIcon className="size-2.5" />
                        <span>{name}</span>
                        <span className="opacity-75">always blocked</span>
                      </Badge>
                    ))}
                  </div>
                </div>
              ) : null}
            </div>
          ) : (
            <div className="text-[11px] text-muted-foreground">No sensitive host variables were found in the current process environment.</div>
          )}

          {showKeptEnv && preview ? (
            <div className="mt-2.5 max-h-36 overflow-auto border-t pt-2">
              <div className="mb-1 text-[11px] font-medium text-muted-foreground">Variables passed to the hook:</div>
              <div className="flex flex-col gap-1 font-mono text-[11px]">
                {preview.env.kept.map((entry) => (
                  <div key={entry.name} className="flex items-start gap-2">
                    <span className="shrink-0 font-semibold text-foreground">{entry.name}</span>
                    <Badge variant="outline" className="h-4 shrink-0 px-1 py-0 text-[9.5px]">{entry.source}</Badge>
                    <span className="min-w-0 flex-1 break-all text-muted-foreground">{entry.value}</span>
                  </div>
                ))}
              </div>
            </div>
          ) : null}
        </div>
      </section>

      {preview ? (
        <section className="flex flex-col gap-2">
          <div className="flex items-center justify-between gap-2">
            <Cap>Pre-flight preview</Cap>
            <Button
              type="button"
              variant="ghost"
              size="xs"
              data-focus-key="hook-preview-refresh"
              disabled={running || previewLoading}
              onClick={() => setPreviewNonce((n) => n + 1)}
              className="h-6 px-2 text-[11px]"
            >
              <RotateCcwIcon data-icon="inline-start" />Refresh preview
            </Button>
          </div>
          <div className="flex flex-col gap-2 rounded-lg border bg-card p-3 text-xs">
            {preview.httpRequest ? (
              <>
                <div className="flex flex-wrap items-center gap-1.5">
                  <GlobeIcon className="size-3.5 text-muted-foreground" />
                  <Badge variant="outline" className="font-mono text-[10.5px]">{preview.httpRequest.method}</Badge>
                  <code className="break-all font-mono text-[11.5px]">{preview.httpRequest.url}</code>
                  <Badge variant={preview.httpRequest.dryRun ? "secondary" : "warning"} className="ml-auto text-[10.5px]">
                    {preview.httpRequest.dryRun ? "Dry-run" : "Live HTTP"}
                  </Badge>
                </div>
                <label className="inline-flex cursor-pointer items-center gap-2 text-xs text-muted-foreground">
                  <Checkbox
                    checked={allowHttp}
                    aria-label="Send live HTTP request"
                    disabled={running}
                    onCheckedChange={(checked) => setAllowHttp(checked === true)}
                  />
                  <span>Send live HTTP request (unchecked stays dry-run)</span>
                </label>
              </>
            ) : (
              <div className="flex flex-col gap-1">
                <div className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
                  <TerminalIcon className="size-3.5" />
                  <span>Resolved command ({preview.useShell ? "shell" : "direct argv"}):</span>
                </div>
                <pre className="rounded bg-muted px-2.5 py-1.5 font-mono text-[11.5px] whitespace-pre-wrap [overflow-wrap:anywhere]">
                  {preview.resolvedCommand ?? preview.argv.join(" ")}
                </pre>
              </div>
            )}

            {preview.expansions.length > 0 ? (
              <div className="text-[11px] text-muted-foreground">
                Expansions:{" "}
                {preview.expansions.map((ex) => (
                  <code key={ex.variable} className="mr-2 font-mono text-foreground">{ex.variable}={ex.value}</code>
                ))}
              </div>
            ) : null}

            <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground">
              <span>Timeout:</span>
              <span data-testid="hook-preview-timeout" className="text-foreground">
                {formatTimeoutLabel(preview.timeoutMs)} (
                {preview.timeoutMaxFromAgent ? `${DIALECT_LABELS[preview.dialect]} max ` : "max "}
                {formatTimeoutLabel(preview.timeoutMaxMs)})
              </span>
            </div>

            <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground">
              <span>Preview hash:</span>
              <code data-testid="hook-preview-hash" className="font-mono text-foreground">{preview.previewHash}</code>
            </div>

            {preview.warnings.length > 0 ? (
              <div className="flex flex-col gap-1 rounded border border-warning-border bg-warning-soft px-2.5 py-1.5 text-[11px] text-warning-foreground">
                {preview.warnings.map((w, i) => (
                  <div key={i} className="flex items-start gap-1.5">
                    <TriangleAlertIcon className="mt-0.5 size-3 shrink-0" />
                    <span>{w}</span>
                  </div>
                ))}
              </div>
            ) : null}
          </div>
        </section>
      ) : null}

      <div className="flex flex-wrap items-center gap-2 border-t pt-3">
        <Button
          type="button"
          variant="brand"
          size="sm"
          data-focus-key="hook-test-run"
          disabled={!runAllowed}
          onClick={() => void runTest()}
        >
          {running ? <Spinner className="size-3.5" /> : <PlayIcon data-icon="inline-start" />}
          {running ? "Running…" : previewLoading ? "Refreshing preview…" : "Run test"}
        </Button>
        {running ? (
          <Button
            type="button"
            variant="destructive"
            size="sm"
            data-focus-key="hook-test-stop"
            disabled={stopping}
            onClick={stopTest}
          >
            <SquareIcon data-icon="inline-start" />
            {stopping ? "Stopping…" : "Stop"}
          </Button>
        ) : null}
      </div>

      {runError ? (
        <Alert variant="destructive">
          <TriangleAlertIcon className="size-4" />
          <AlertDescription className="text-xs">{runError}</AlertDescription>
        </Alert>
      ) : null}

      {result ? (
        <section data-testid="hook-test-result" className="flex flex-col gap-3 rounded-lg border bg-card p-3.5">
          <div className="flex flex-wrap items-center gap-2">
            <Cap>Test result</Cap>
            <Badge
              data-testid="hook-verdict-badge"
              variant={verdictStyle(result.verdict).variant}
              className="text-xs"
            >
              {verdictStyle(result.verdict).label}
            </Badge>
            <Badge variant="outline" className="font-mono text-[10.5px]">
              {result.exitCode !== null ? `exit ${result.exitCode}` : result.signal ? `signal ${result.signal}` : result.httpDryRun ? "dry-run" : "done"}
            </Badge>
            <Badge variant="secondary" className="font-mono text-[10.5px]">{result.durationMs} ms</Badge>
            {result.httpStatus !== null ? <Badge variant="outline" className="font-mono text-[10.5px]">HTTP {result.httpStatus}</Badge> : null}
            {result.timedOut ? <Badge variant="destructive" className="text-[10.5px]">Timed out</Badge> : null}
            {result.cancelled ? <Badge variant="warning" className="text-[10.5px]">Cancelled</Badge> : null}
            {result.outputLimitExceeded ? <Badge variant="warning" className="text-[10.5px]">Output capped</Badge> : null}
          </div>

          {(result.verdict.blockNote || result.verdict.reason || result.verdict.userMessage || result.verdict.agentMessage || result.verdict.parseError) ? (
            <div className="flex flex-col gap-1 rounded bg-surface px-2.5 py-2 text-xs">
              {result.verdict.blockNote ? <p className="font-semibold">{result.verdict.blockNote}</p> : null}
              {result.verdict.reason && result.verdict.reason !== result.verdict.blockNote ? <div><b className="font-semibold">Reason:</b> {result.verdict.reason}</div> : null}
              {result.verdict.userMessage ? <div><b className="font-semibold">User message:</b> {result.verdict.userMessage}</div> : null}
              {result.verdict.agentMessage ? <div><b className="font-semibold">Agent message:</b> {result.verdict.agentMessage}</div> : null}
              {result.verdict.parseError && !result.verdict.blockNote?.includes(result.verdict.parseError) ? <div className="text-destructive-foreground"><b className="font-semibold">Parse error:</b> {result.verdict.parseError}</div> : null}
            </div>
          ) : null}

          <div className="grid grid-cols-1 gap-2.5">
            <div className="flex flex-col gap-1">
              <div className="flex items-center justify-between text-[11px] text-muted-foreground">
                <span className="font-semibold uppercase">stdout ({result.stdoutTotalBytes} B{result.stdoutTruncated ? ", truncated" : ""})</span>
                {result.stdout ? (
                  <Button type="button" variant="ghost" size="xs" className="h-5 px-1.5 text-[11px]" onClick={() => void copyStream("stdout", result.stdout)}>
                    {copiedStream === "stdout" ? <CheckIcon /> : <CopyIcon />}{copiedStream === "stdout" ? "Copied" : "Copy"}
                  </Button>
                ) : null}
              </div>
              <pre
                data-testid="hook-stdout"
                className="max-h-44 overflow-auto rounded bg-muted p-2.5 font-mono text-[11.5px] whitespace-pre-wrap [overflow-wrap:anywhere]"
              >
                {result.stdout || "(empty)"}
              </pre>
            </div>

            <div className="flex flex-col gap-1">
              <div className="flex items-center justify-between text-[11px] text-muted-foreground">
                <span className="font-semibold uppercase">stderr ({result.stderrTotalBytes} B{result.stderrTruncated ? ", truncated" : ""})</span>
                {result.stderr ? (
                  <Button type="button" variant="ghost" size="xs" className="h-5 px-1.5 text-[11px]" onClick={() => void copyStream("stderr", result.stderr)}>
                    {copiedStream === "stderr" ? <CheckIcon /> : <CopyIcon />}{copiedStream === "stderr" ? "Copied" : "Copy"}
                  </Button>
                ) : null}
              </div>
              <pre
                data-testid="hook-stderr"
                className="max-h-36 overflow-auto rounded bg-muted p-2.5 font-mono text-[11.5px] whitespace-pre-wrap [overflow-wrap:anywhere]"
              >
                {result.stderr || "(empty)"}
              </pre>
            </div>
          </div>

          <div data-testid="hook-scratch-diff" className="flex flex-col gap-1.5 border-t pt-2.5">
            <div className="flex flex-wrap items-center gap-2">
              <Cap>Scratch file diff</Cap>
              <span className="text-xs text-muted-foreground">{result.scratchDiff.summary}</span>
              {result.cwdMode === "scratch" && result.scratchCleanedUp ? (
                <Badge variant="success" className="ml-auto text-[10px]">Scratch cleaned up</Badge>
              ) : null}
            </div>
            {result.scratchDiff.available && result.scratchDiff.changes.length > 0 ? (
              <div className="flex flex-col gap-2">
                {result.scratchDiff.changes.map((entry) => (
                  <div key={`${entry.status}:${entry.path}`} className="rounded border bg-surface p-2 text-xs">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Badge
                        variant={entry.status === "added" ? "success" : entry.status === "deleted" ? "destructive" : "warning"}
                        className="text-[10px]"
                      >
                        {entry.status}
                      </Badge>
                      <code className="font-mono text-[11.5px] font-semibold">{entry.path}</code>
                      <span className="text-[11px] text-muted-foreground">
                        {entry.kind}{entry.size !== undefined ? ` · ${entry.size} B` : ""}{entry.binary ? " · binary" : ""}
                      </span>
                    </div>
                    {entry.diff ? (
                      <pre className="mt-1.5 max-h-40 overflow-auto rounded bg-muted p-2 font-mono text-[11px] whitespace-pre-wrap [overflow-wrap:anywhere]">
                        {entry.diff}
                      </pre>
                    ) : null}
                  </div>
                ))}
              </div>
            ) : (
              <div className="text-xs text-muted-foreground">
                {result.scratchDiff.available
                  ? "No files were added, modified, or deleted in the scratch folder."
                  : "Scratch diff is only captured in Scratch folder mode."}
              </div>
            )}
          </div>
        </section>
      ) : null}
    </div>
  )
}
