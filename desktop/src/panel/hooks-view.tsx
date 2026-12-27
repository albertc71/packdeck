// Hooks hub view: shared Card Grid / Compact List, filters, tags, batch toolbar, and Inspector triggers.
import * as React from "react"

import { HarnessIcon } from "@/components/harness-icons"
import {
  GlobeIcon,
  LockIcon,
  PlayIcon,
  ShieldAlertIcon,
  ShieldCheckIcon,
  TagIcon,
  TerminalIcon,
  TriangleAlertIcon,
  WebhookIcon,
} from "@/components/icons"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card } from "@/components/ui/card"
import { Checkbox } from "@/components/ui/checkbox"
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty"
import { Input } from "@/components/ui/input"
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select"
import { Table, TableBody, TableCell, TableRow } from "@/components/ui/table"

import {
  canAddHookToProfile,
  entityStateLabel,
  firstToggleableHookHarness,
  hookCanDirectToggle,
  hookIsOn,
  activeHookDuplicateLabel,
  hookStatusLabel,
  hookTagKey,
  nameList,
  selectBatchHookTargets,
  sharedHookAgents,
  unreadPackFilesForTab,
} from "./hub-shared"
import { oldAgentNames } from "../../../src/harness-registry"
import { count, tagBadgeClass, type HarnessId, type HookRecord } from "./model"
import { usePanel, type HookSourceFilter, type HookStatusFilter } from "./panel-state"
import { PanelSwitch } from "./parts"
import { ClearFilters, FilterSelect, FiltersPopover } from "./skill-filters"

function tagOptionValue(tag: string) {
  const id = tag.toLowerCase()
  return id === "all" || id === "__untagged__" || id.startsWith("#") ? `#${id}` : id
}

function matchesHookStatus(hook: HookRecord, harness: string, status: HookStatusFilter): boolean {
  if (status === "all") return true
  if (status === "enforced") return Boolean(hook.enforced)
  const relevant = harness === "all" ? hook.states : hook.states.filter((s) => s.harness === harness)
  // A copy one agent loads keeps a library hook still active for that agent alone, so a picked agent answers for itself.
  const approval = harness === "all" ? hook.approvalStatus : relevant[0]?.status
  if (status === "needs-approval") return hook.sourceKind === "library" && (approval === "needs-yes" || approval === "changed")
  if (status === "quarantined-or-stashed") return Boolean(hook.quarantined || hook.stashed)
  if (status === "duplicate") return hook.duplicateStatus.status !== "unique" && hook.duplicateStatus.status !== "check-incomplete"
  if (hook.sourceKind === "library") return (status === "on") === (approval === "allowed" || approval === "still-active")
  if (status === "on") return hookIsOn(hook) && (harness === "all" || relevant.some((s) => s.status === "on" || s.status === "allowed" || s.status === "enforced"))
  return relevant.some((s) => s.status === "off-packdeck" || s.status === "off-external" || s.status === "quarantined" || s.status === "stashed")
}

function DuplicateBadge({ hook }: { hook: HookRecord }) {
  if (hook.duplicateStatus.status === "unique") return null
  if (hook.duplicateStatus.status === "check-incomplete") {
    return <Badge variant="warning" title={hook.duplicateStatus.detail}>Skill hooks unchecked</Badge>
  }
  if (hook.duplicateStatus.status === "active-duplicate") {
    return <Badge variant="destructive" title={hook.duplicateStatus.detail}>{activeHookDuplicateLabel(hook.duplicateStatus)}</Badge>
  }
  if (hook.duplicateStatus.status === "standby-duplicate") {
    return <Badge variant="secondary" title={hook.duplicateStatus.detail}>Duplicate, on standby</Badge>
  }
  if (hook.duplicateStatus.status === "inactive-duplicate") {
    return <Badge variant="warning" title={hook.duplicateStatus.detail}>Duplicate, not loaded</Badge>
  }
  if (hook.duplicateStatus.status === "shadowed") {
    return <Badge variant="warning" title={hook.duplicateStatus.detail}>Shadowed</Badge>
  }
  return <Badge variant="secondary" title={hook.duplicateStatus.detail}>Symlink alias</Badge>
}

function HookApprovalBadge({ hook }: { hook: HookRecord }) {
  if (hook.enforced) {
    return <Badge variant="warning" className="gap-1" title={hook.policyReason ?? "Enforced by system policy"}><LockIcon className="size-3" />Enforced</Badge>
  }
  if (hook.sourceKind !== "library") {
    if (hook.stashed) return <Badge variant="warning">Stashed</Badge>
    if (hook.quarantined) return <Badge variant="warning">Quarantined</Badge>
    return null
  }
  if (hook.refused || hook.approvalStatus === "refused") {
    return <Badge variant="destructive" title={hook.refused ?? "Refused by safety policy"}>Refused</Badge>
  }
  if (hook.approvalStatus === "allowed") {
    return <Badge variant="success" className="gap-1"><ShieldCheckIcon className="size-3" />Approved</Badge>
  }
  if (hook.approvalStatus === "changed") {
    return <Badge variant="warning" className="gap-1"><ShieldAlertIcon className="size-3" />Changed · re-approve</Badge>
  }
  if (hook.approvalStatus === "still-active") {
    return <Badge variant="warning" className="gap-1"><ShieldAlertIcon className="size-3" />Still active</Badge>
  }
  return <Badge variant="warning" className="gap-1"><ShieldAlertIcon className="size-3" />Needs approval</Badge>
}

export function HooksView({ search, setSearch }: { search: string; setSearch: (value: string) => void }) {
  const { state, set, hooks, tags, labels, actions } = usePanel()
  const { hookHarness, hookSource, hookEvent, hookStatus, hookTag } = state
  const grid = state.skillsLayout === "grid"
  const query = search.trim().toLowerCase()

  const selected = React.useMemo(() => new Set(state.selectedKeys), [state.selectedKeys])

  const filtered = React.useMemo(() => hooks.filter((hook) => {
    const hookTags = tags[hookTagKey(hook)] ?? []
    if (hookHarness !== "all" && !hook.harnesses.includes(hookHarness)) return false
    if (hookSource !== "all" && hook.sourceKind !== hookSource) return false
    if (hookEvent !== "all" && hook.event !== hookEvent) return false
    if (!matchesHookStatus(hook, hookHarness, hookStatus)) return false
    if (hookTag === "__untagged__" && hookTags.length > 0) return false
    if (hookTag !== "all" && hookTag !== "__untagged__" && !hookTags.some((t) => tagOptionValue(t) === hookTag)) return false
    if (!query) return true
    const haystack = [
      hook.name,
      hook.event,
      hook.matcher,
      hook.kind,
      hook.command ?? "",
      hook.url ?? "",
      hook.packId,
      hook.relativePath,
      ...hook.harnesses,
      ...oldAgentNames(hook.harnesses),
      ...hook.harnesses.map((h) => labels[h] ?? h),
      ...hookTags,
    ].join(" ").toLowerCase()
    return haystack.includes(query)
  }), [hooks, tags, hookHarness, hookSource, hookEvent, hookStatus, hookTag, query, labels])

  const { harnessCounts, sourceCounts, eventCounts, tagOptions, untagged } = React.useMemo(() => {
    const harnessCounts = new Map<string, number>()
    const sourceCounts = { installed: 0, library: 0, policy: 0 }
    const eventCounts = new Map<string, number>()
    const tagMap = new Map<string, [string, string, number]>()
    let untagged = 0
    for (const hook of hooks) {
      sourceCounts[hook.sourceKind]++
      eventCounts.set(hook.event, (eventCounts.get(hook.event) ?? 0) + 1)
      for (const h of hook.harnesses) harnessCounts.set(h, (harnessCounts.get(h) ?? 0) + 1)
      const hookTags = tags[hookTagKey(hook)] ?? []
      if (!hookTags.length) untagged++
      for (const label of hookTags) {
        const id = tagOptionValue(label)
        const existing = tagMap.get(id)
        if (existing) existing[2]++
        else tagMap.set(id, [id, label, 1])
      }
    }
    const tagOptions = Array.from(tagMap.values()).sort((a, b) => a[1].localeCompare(b[1]))
    if (hookTag !== "all" && hookTag !== "__untagged__" && !tagMap.has(hookTag)) {
      tagOptions.push([hookTag, hookTag.replace(/^#/, ""), 0])
    }
    return { harnessCounts, sourceCounts, eventCounts, tagOptions, untagged }
  }, [hooks, tags, hookTag])

  const activeFilters = [hookHarness, hookSource, hookEvent, hookStatus, hookTag].filter((value) => value !== "all").length
  const active = Boolean(search || activeFilters > 0)
  const clear = () => {
    setSearch("")
    set({ hookHarness: "all", hookSource: "all", hookEvent: "all", hookStatus: "all", hookTag: "all" })
  }

  const unreadPack = unreadPackFilesForTab(state.data?.unreadPackFiles, "hooks")
  const rejection = state.data?.rejectedAntigravityHookFile

  if (!hooks.length) {
    if (rejection && !unreadPack.length) {
      return (
        <Empty className="m-auto max-w-[400px] flex-none">
          <EmptyContent className="flex-row flex-wrap justify-center">
            <Button variant="brand" disabled={state.busy} onClick={actions.refresh}>Re-scan</Button>
          </EmptyContent>
        </Empty>
      )
    }
    return (
      <Empty className="m-auto max-w-[400px] flex-none">
        <EmptyHeader>
          <EmptyMedia variant="icon" className="size-11 rounded-xl bg-brand-soft text-brand-foreground">
            <WebhookIcon />
          </EmptyMedia>
          <EmptyTitle className="text-[15px] font-semibold">
            {unreadPack.length ? "Pack hook files could not be read" : "No hooks discovered"}
          </EmptyTitle>
          <EmptyDescription>
            {unreadPack.length
              ? "Restore access or fix those files, then click Re-scan."
              : "Packdeck scans hooks and extensions from your coding agent configs and library packs. Add a pack or click Refresh after adding hook configs."}
          </EmptyDescription>
        </EmptyHeader>
        <EmptyContent className="flex-row flex-wrap justify-center">
          <Button variant="brand" disabled={state.busy} onClick={actions.refresh}>Re-scan</Button>
        </EmptyContent>
      </Empty>
    )
  }

  return (
    <>
      <div className="flex shrink-0 flex-wrap items-center gap-2 border-b px-[18px] py-2.5">
        <FiltersPopover label="Hook filters" activeCount={activeFilters}>
          <FilterSelect
            label="Filter hooks by agent"
            focusKey="hooks-harness"
            value={hookHarness}
            options={[
              ["all", "All agents"],
              ...Object.entries(labels)
                .filter(([id]) => harnessCounts.has(id) || id === hookHarness)
                .map(([id, name]): [string, string, number] => [id, name, harnessCounts.get(id) ?? 0]),
            ]}
            onChange={(next) => set({ hookHarness: next })}
          />
          <FilterSelect<HookSourceFilter>
            label="Filter hooks by source"
            focusKey="hooks-source"
            value={hookSource}
            options={[
              ["all", "All sources"],
              ["installed", "Installed", sourceCounts.installed],
              ["library", "Library", sourceCounts.library],
              ["policy", "Policy", sourceCounts.policy],
            ]}
            onChange={(next) => set({ hookSource: next })}
          />
          <FilterSelect
            label="Filter hooks by event"
            focusKey="hooks-event"
            value={hookEvent}
            options={[
              ["all", "All events"],
              ...[...eventCounts.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([ev, n]): [string, string, number] => [ev, ev, n]),
            ]}
            onChange={(next) => set({ hookEvent: next })}
          />
          <FilterSelect<HookStatusFilter>
            label="Filter hooks by status"
            focusKey="hooks-status"
            value={hookStatus}
            options={[
              ["all", "Any status"],
              ["on", "On"],
              ["off", "Off"],
              ["needs-approval", "Needs approval"],
              ["quarantined-or-stashed", "Stashed / Quarantined"],
              ["enforced", "Enforced"],
              ["duplicate", "Duplicate / Shadowed"],
            ]}
            onChange={(next) => set({ hookStatus: next })}
          />
          <FilterSelect
            label="Filter hooks by tag"
            focusKey="hooks-tag"
            value={hookTag}
            options={[["all", "All tags"], ["__untagged__", "Untagged", untagged], ...tagOptions]}
            onChange={(next) => set({ hookTag: next })}
          />
        </FiltersPopover>
        <div className="ml-auto flex items-center gap-2 max-[710px]:flex-col">
          {active && filtered.length > 0 ? <ClearFilters onClear={clear} /> : null}
          <span role="status" className="text-xs text-muted-foreground tabular-nums">
            {active ? `${filtered.length} of ` : ""}{count(hooks.length, "hook")}
          </span>
        </div>
      </div>

      {selected.size > 0 ? <HooksBatchToolbar selected={selected} hooks={hooks} filtered={filtered} /> : null}

      <div className="hook-results min-h-36 flex-1 overflow-auto bg-surface px-[18px] py-3.5">
        {!filtered.length ? (
          <div className="flex flex-col items-center justify-center gap-2 py-8">
            <span className="font-medium">No hooks match your search or filters.</span>
            <ClearFilters onClear={clear} />
          </div>
        ) : grid ? (
          <div className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,300px),1fr))] gap-3">
            {filtered.map((hook) => (
              <HookCard key={hook.id} hook={hook} selected={selected.has(hook.id)} />
            ))}
          </div>
        ) : (
          <Card size="sm" className="min-w-[520px] py-0">
            <Table>
              <TableBody>
                {filtered.map((hook) => (
                  <HookCompactRow key={hook.id} hook={hook} selected={selected.has(hook.id)} />
                ))}
              </TableBody>
            </Table>
          </Card>
        )}
      </div>
    </>
  )
}

function HooksBatchToolbar({
  selected,
  hooks,
  filtered,
}: {
  selected: Set<string>
  hooks: HookRecord[]
  filtered: HookRecord[]
}) {
  const { state, set, profiles, target, actions, labels } = usePanel()
  const [batchTag, setBatchTag] = React.useState("")
  const [profileName, setProfileName] = React.useState(target?.name ?? profiles[0]?.name ?? "")
  const busy = state.busy
  const activeHarness = state.hookHarness !== "all" ? (state.hookHarness as HarnessId) : undefined
  const selectedItems = hooks.filter((h) => selected.has(h.id))
  if (selectedItems.length === 0) return null
  const hidden = selectedItems.length - filtered.filter((h) => selected.has(h.id)).length
  const enableSel = selectBatchHookTargets(selectedItems, true, activeHarness)
  const disableSel = selectBatchHookTargets(selectedItems, false, activeHarness)
  const profileTargets = selectedItems
    .filter(canAddHookToProfile)
    .map((h) => ({ packId: h.packId, kind: "hook" as const, memberId: h.id, memberName: h.name }))
  const activeProfile = profiles.some((p) => p.name === profileName) ? profileName : target?.name ?? ""

  return (
    <div aria-label="Batch actions" className="batch-toolbar flex shrink-0 flex-wrap items-center gap-x-2 gap-y-1.5 border-b bg-brand-soft px-[18px] py-2">
      <span role="status" className="text-xs font-semibold text-brand-foreground">
        {`${selectedItems.length} selected`}{hidden ? ` (including ${hidden} hidden)` : ""}
      </span>
      <Button type="button" variant="outline" size="xs" disabled={!filtered.length} onClick={() => set({ selectedKeys: filtered.map((h) => h.id) })}>
        Select shown
      </Button>
      <Button type="button" variant="ghost" size="xs" onClick={() => set({ selectedKeys: [] })}>
        Clear
      </Button>
      <div className="flex items-center gap-1 border-l border-brand-border pl-2">
        {activeHarness ? <span className="text-xs">{labels[activeHarness]} only</span> : null}
        <Button
          type="button"
          variant="outline"
          size="xs"
          disabled={busy || enableSel.targets.length === 0}
          onClick={() => actions.toggleHooksBatch(enableSel.targets, true, activeHarness)}
        >
          Enable
        </Button>
        <Button
          type="button"
          variant="outline"
          size="xs"
          disabled={busy || disableSel.targets.length === 0}
          onClick={() => actions.toggleHooksBatch(disableSel.targets, false, activeHarness)}
        >
          Disable
        </Button>
      </div>
      {enableSel.skippedLibrary > 0 ? (
        <span className="flex items-center gap-1 text-[11px] text-warning-foreground">
          <TriangleAlertIcon className="size-3 shrink-0" />
          {`${count(enableSel.skippedLibrary, "library hook")} skipped (review hash and approve individually in Inspector).`}
        </span>
      ) : null}
      {enableSel.skippedEnforced > 0 ? (
        <span className="flex items-center gap-1 text-[11px] text-warning-foreground">
          <LockIcon className="size-3 shrink-0" />
          {`${count(enableSel.skippedEnforced, "policy-enforced hook")} locked.`}
        </span>
      ) : null}
      <form
        className="flex items-center gap-1"
        onSubmit={(e) => {
          e.preventDefault()
          if (busy) return
          const tagList = batchTag.split(",").map((t) => t.trim()).filter(Boolean)
          if (!tagList.length) return
          const keys = selectedItems.map(hookTagKey)
          if (!keys.length) return
          actions.batchTags(keys, { add: tagList })
          setBatchTag("")
        }}
      >
        <Input
          aria-label="Batch tag"
          placeholder="Tags"
          className="h-7 w-24 bg-background text-xs"
          value={batchTag}
          onChange={(e) => setBatchTag(e.target.value)}
        />
        <Button type="submit" variant="outline" size="xs" disabled={busy || !batchTag.trim()}>Add tag</Button>
      </form>
      {profiles.length > 0 ? (
        <div className="flex items-center gap-1">
          <NativeSelect
            size="sm"
            aria-label="Target profile for batch add"
            value={activeProfile}
            onChange={(e) => setProfileName(e.target.value)}
            className="max-w-32 [&_select]:truncate [&_select]:bg-background [&_select]:text-xs"
          >
            {profiles.map((p) => <NativeSelectOption key={p.name} value={p.name}>{p.name}</NativeSelectOption>)}
          </NativeSelect>
          <Button
            type="button"
            variant="outline"
            size="xs"
            disabled={busy || !activeProfile || profileTargets.length === 0}
            onClick={() => actions.addManyMembers(activeProfile, profileTargets)}
          >
            Add to profile
          </Button>
        </div>
      ) : null}
    </div>
  )
}

function HookSelection({ hook, selected }: { hook: HookRecord; selected: boolean }) {
  const { set } = usePanel()
  return (
    <Checkbox
      checked={selected}
      aria-label={`Select ${hook.name}`}
      title="Select for batch actions"
      data-focus-key={`hook-select:${hook.id}`}
      onCheckedChange={() => set((s) => ({
        selectedKeys: s.selectedKeys.includes(hook.id)
          ? s.selectedKeys.filter((k) => k !== hook.id)
          : [...s.selectedKeys, hook.id],
      }))}
      className="data-checked:border-brand data-checked:bg-brand data-checked:text-background dark:data-checked:bg-brand"
    />
  )
}

function HookHarnessPills({ hook }: { hook: HookRecord }) {
  const { state, labels, actions } = usePanel()
  const busy = state.busy
  return (
    <div className="flex flex-wrap items-center gap-1">
      {hook.states.map((st) => {
        const name = labels[st.harness] ?? st.harness
        const isOn = st.status === "on" || st.status === "allowed" || st.status === "enforced"
        const text = `${name} ${entityStateLabel(st.status).toLowerCase()}`
        if (!st.canToggle || hook.sourceKind === "library" || hook.enforced) {
          return (
            <Badge key={st.harness} variant="secondary" title={st.detail ?? text} className="max-w-full gap-1 px-1 text-[11px] font-normal text-muted-foreground">
              <HarnessIcon harness={st.harness} className="size-3" />
              {st.status !== "not-loaded" && (hook.enforced || !st.canToggle) ? <LockIcon className="size-2.5" /> : null}
              <span className="truncate">{name}</span>
              {st.status !== "not-loaded" ? <span className="opacity-80">{entityStateLabel(st.status)}</span> : null}
            </Badge>
          )
        }
        const shared = sharedHookAgents(hook, st.harness)
        const sharedNames = shared.length > 0 ? nameList(shared.map((id) => labels[id] ?? id)) : ""
        const style = st.status === "quarantined" || st.status === "stashed" || st.status === "off-external"
          ? "border-warning-border bg-warning-soft text-warning-foreground hover:bg-warning-soft/80"
          : isOn
            ? "border-success-border bg-success-soft text-success-foreground hover:bg-success-soft/80"
            : "border-border text-muted-foreground"
        return (
          <Button
            key={st.harness}
            type="button"
            variant="outline"
            size="xs"
            title={st.detail ?? (sharedNames
              ? `Switch ${hook.name} ${isOn ? "off" : "on"} (listed for ${sharedNames}; asks if another agent is affected)`
              : `Switch ${hook.name} ${isOn ? "off" : "on"} for ${name}`)}
            aria-label={`Toggle ${hook.name} for ${name}: currently ${text}${sharedNames ? `. Listed for ${sharedNames}; asks if another agent is affected` : ""}`}
            aria-pressed={isOn}
            disabled={busy}
            data-focus-key={`hook-agent:${st.harness}:${hook.id}`}
            onClick={() => actions.toggleHook(hook.id, !isOn, st.harness, { singleAgent: true })}
            className={`max-w-full gap-1 rounded-md px-1.5 text-[11px] ${style}`}
          >
            <HarnessIcon harness={st.harness} className="size-3" />
            <span className="truncate">{st.status === "on" ? name : text}</span>
          </Button>
        )
      })}
    </div>
  )
}

function HookSwitchControl({ hook }: { hook: HookRecord }) {
  const { state, actions } = usePanel()
  const isOn = hookIsOn(hook)
  const canToggle = hookCanDirectToggle(hook)
  const statusText = hookStatusLabel(hook)

  if (hook.states.some((s) => s.status === "not-loaded")) {
    return <span className="ml-auto shrink-0 text-xs font-medium text-warning-foreground">{statusText}</span>
  }

  if (hook.sourceKind === "library" && !hook.refused && hook.approvalStatus !== "allowed") {
    return (
      <div className="ml-auto flex shrink-0 items-center gap-1.5">
        <Button
          type="button"
          variant="outline"
          size="xs"
          data-focus-key={`hook-review:${hook.id}`}
          onClick={() => actions.openHookInspector(hook.id, "overview")}
          className="h-6 border-warning-border bg-warning-soft px-2 text-[11px] text-warning-foreground hover:bg-warning-soft/80"
        >
          Review &amp; approve
        </Button>
      </div>
    )
  }

  const canDenyApproved = hook.sourceKind === "library" && hook.approvalStatus === "allowed"
  if (!canToggle && !canDenyApproved) {
    return (
      <div className="ml-auto flex shrink-0 items-center gap-1.5">
        <span className={`text-xs font-medium ${isOn ? "text-success-foreground" : "text-muted-foreground"}`}>
          {statusText}
        </span>
      </div>
    )
  }

  return (
    <div className="ml-auto flex shrink-0 items-center gap-1.5">
      <span className={`text-xs font-medium ${isOn ? "text-success-foreground" : "text-muted-foreground"}`}>
        {statusText}
      </span>
      <PanelSwitch
        checked={isOn}
        focusKey={`hook-switch:${hook.id}`}
        label={`Toggle hook ${hook.name}`}
        disabled={state.busy}
        onChange={() => {
          if (canDenyApproved) {
            actions.denyHookPart(hook.id, hook.name)
            return
          }
          actions.toggleHook(hook.id, !isOn, firstToggleableHookHarness(hook))
        }}
      />
    </div>
  )
}

function HookCard({ hook, selected }: { hook: HookRecord; selected: boolean }) {
  const { tags, actions } = usePanel()
  const hookTags = tags[hookTagKey(hook)] ?? []
  const targetPreview = hook.kind === "http" ? hook.url : hook.command
  const primaryHarness = hook.harnesses[0]

  return (
    <Card
      size="sm"
      data-hook-id={hook.id}
      className={`hook-card flex h-full flex-col gap-2 p-3.5 ${selected ? "bg-brand-soft ring-2 ring-brand-border" : ""}`}
    >
      <div className="flex items-start gap-2">
        <HookSelection hook={hook} selected={selected} />
        <button
          type="button"
          data-focus-key={`hook-inspect:${hook.id}`}
          title={hook.name}
          onClick={() => actions.openHookInspector(hook.id, "overview")}
          className="line-clamp-2 min-w-0 flex-1 rounded-sm text-left text-sm font-semibold text-foreground hover:text-brand-foreground hover:underline focus-visible:outline-brand [overflow-wrap:anywhere]"
        >
          {hook.name}
        </button>
        <HookSwitchControl hook={hook} />
      </div>

      <div className="flex flex-wrap items-center gap-1.5">
        <Badge variant="brand" className="text-[10.5px]">{hook.event}</Badge>
        <Badge variant="outline" className="gap-1 font-mono text-[10.5px]">
          {hook.kind === "http" ? <GlobeIcon className="size-2.5" /> : <TerminalIcon className="size-2.5" />}
          {hook.kind}
        </Badge>
        {hook.matcher && hook.matcher !== "*" ? (
          <Badge variant="secondary" className="max-w-36 truncate font-mono text-[10.5px]" title={`Matcher: ${hook.matcher}`}>
            {hook.matcher}
          </Badge>
        ) : null}
        <HookApprovalBadge hook={hook} />
        <DuplicateBadge hook={hook} />
      </div>

      {targetPreview ? (
        <div title={targetPreview} className="rounded bg-muted px-2 py-1">
          <code className="line-clamp-2 font-mono text-[11px] text-sidebar-foreground [overflow-wrap:anywhere]">
            {targetPreview}
          </code>
        </div>
      ) : (
        <div className="truncate font-mono text-[11px] text-muted-foreground" title={hook.relativePath || hook.sourceFile}>
          {hook.relativePath || hook.sourceFile}
        </div>
      )}

      {hookTags.length ? (
        <div className="flex flex-wrap gap-1">
          {hookTags.map((tag) => (
            <Badge key={tag} variant="outline" className={`px-1.5 text-[11px] ${tagBadgeClass(tag)}`}>{tag}</Badge>
          ))}
        </div>
      ) : null}

      <div className="mt-auto flex flex-wrap items-center justify-between gap-1.5 border-t pt-2">
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1">
          <HookHarnessPills hook={hook} />
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <Button
            type="button"
            variant="ghost"
            size="xs"
            aria-label={`Tag ${hook.name}`}
            data-focus-key={`hook-tags:${hook.id}`}
            onClick={() => actions.openHookInspector(hook.id, "tags")}
            className="px-1.5 text-muted-foreground"
          >
            <TagIcon />{hookTags.length ? "Tags" : "Tag"}
          </Button>
          <Button
            type="button"
            variant="outline"
            size="xs"
            aria-label={`Test run ${hook.name}`}
            data-focus-key={`hook-test-open:${hook.id}`}
            onClick={() => actions.openHookInspector(hook.id, "test-run")}
            className="h-6 gap-1 px-2 text-[11px]"
          >
            {primaryHarness ? <HarnessIcon harness={primaryHarness} className="size-3" /> : null}
            <PlayIcon className="size-2.5" />Test
          </Button>
        </div>
      </div>
    </Card>
  )
}

function HookCompactRow({ hook, selected }: { hook: HookRecord; selected: boolean }) {
  const { tags, actions } = usePanel()
  const hookTags = tags[hookTagKey(hook)] ?? []
  const targetPreview = hook.kind === "http" ? hook.url : hook.command

  return (
    <TableRow data-hook-id={hook.id} className={selected ? "bg-brand-soft hover:bg-brand-soft" : ""}>
      <TableCell className="w-10 px-3">
        <HookSelection hook={hook} selected={selected} />
      </TableCell>
      <TableCell className="whitespace-normal">
        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            data-focus-key={`hook-inspect:${hook.id}`}
            onClick={() => actions.openHookInspector(hook.id, "overview")}
            className="text-left text-sm font-semibold text-foreground hover:text-brand-foreground hover:underline"
          >
            {hook.name}
          </button>
          <Badge variant="brand" className="text-[10.5px]">{hook.event}</Badge>
          <Badge variant="outline" className="font-mono text-[10.5px]">{hook.kind}</Badge>
          <HookApprovalBadge hook={hook} />
          <DuplicateBadge hook={hook} />
          {hookTags.map((tag) => (
            <Badge key={tag} variant="outline" className={`px-1.5 text-[11px] ${tagBadgeClass(tag)}`}>{tag}</Badge>
          ))}
        </div>
        {targetPreview ? (
          <div className="mt-0.5 line-clamp-1 font-mono text-[11px] text-muted-foreground [overflow-wrap:anywhere]" title={targetPreview}>
            {targetPreview}
          </div>
        ) : null}
      </TableCell>
      <TableCell className="whitespace-normal">
        <HookHarnessPills hook={hook} />
      </TableCell>
      <TableCell className="w-px px-3">
        <div className="flex items-center justify-end gap-1.5">
          <Button
            type="button"
            variant="outline"
            size="xs"
            aria-label={`Test run ${hook.name}`}
            data-focus-key={`hook-test-open:${hook.id}`}
            onClick={() => actions.openHookInspector(hook.id, "test-run")}
            className="h-6 gap-1 px-2 text-[11px]"
          >
            <PlayIcon className="size-2.5" />Test
          </Button>
          <HookSwitchControl hook={hook} />
        </div>
      </TableCell>
    </TableRow>
  )
}
