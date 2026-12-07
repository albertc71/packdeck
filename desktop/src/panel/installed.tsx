// Installed: cross-harness skill matrix with live states, filters, per-harness chips and bulk toggles.
import * as React from "react"

import { HarnessIcon } from "@/components/harness-icons"
import { LockIcon, PlusIcon, SearchIcon } from "@/components/icons"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card } from "@/components/ui/card"
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty"
import { InputGroup, InputGroupAddon, InputGroupInput } from "@/components/ui/input-group"
import { Table, TableBody, TableCell, TableRow } from "@/components/ui/table"
import { Toggle } from "@/components/ui/toggle"

import { count, HARNESS_LABELS, inProfile, type HarnessId, type HarnessSkillState, type InstalledSkill } from "./model"
import { usePanel, type InstalledStatusFilter } from "./panel-state"
import { Note, PanelSwitch } from "./parts"

const HARNESS_FILTERS: Array<[string, string]> = [
  ["all", "All"],
  ["claude", "Claude"],
  ["codex", "Codex"],
  ["antigravity", "Antigravity"],
  ["grok", "Grok"],
  ["cursor", "Cursor"],
  ["pi", "Pi"],
  ["custom", "Custom"],
]

const STATUS_FILTERS: Array<[InstalledStatusFilter, string]> = [
  ["all", "All status"],
  ["on", "On"],
  ["off", "Off"],
  ["external-off", "External off"],
]

export function Installed() {
  const { state, set, installed, target, memberSkills, actions } = usePanel()
  const busy = state.busy
  const query = state.installedSearch.toLowerCase().trim()

  const presentHarnesses = new Set(installed.flatMap((item) => item.harnesses))
  const harnessPills = HARNESS_FILTERS.filter(
    ([id]) => id === "all" || id === "claude" || id === "codex" || id === "antigravity" || id === "grok" || presentHarnesses.has(id as HarnessId),
  )

  const filtered = installed.filter((item) => {
    if (state.installedHarness !== "all" && !item.harnesses.includes(state.installedHarness as HarnessId)) return false
    if (state.installedStatus !== "all") {
      const relevant = state.installedHarness !== "all"
        ? item.states.filter((s) => s.harness === state.installedHarness)
        : item.states
      if (state.installedStatus === "on" && !relevant.some((s) => s.status === "on")) return false
      if (state.installedStatus === "off" && !relevant.some((s) => s.status === "off-packdeck" || s.status === "off-external" || s.status === "quarantined")) return false
      if (state.installedStatus === "external-off" && !relevant.some((s) => s.status === "off-external")) return false
    }
    if (query) {
      const hay = `${item.name} ${item.folderName} ${item.rootId} ${item.relativePath} ${item.directory}`.toLowerCase()
      if (!hay.includes(query)) return false
    }
    return true
  })

  const bulkDisableTargets = filtered
    .filter((item) => !item.system && item.states.some((s) => s.canToggle && (s.status === "on" || s.status === "custom-external")))
    .map((item) => ({
      packId: item.packId,
      relativePath: item.relativePath,
      ...(state.installedHarness !== "all" ? { harness: state.installedHarness as HarnessId } : {}),
    }))

  const bulkEnableTargets = filtered
    .filter((item) => item.states.some((s) => s.canToggle && (s.status === "off-packdeck" || s.status === "off-external" || s.status === "quarantined")))
    .map((item) => ({
      packId: item.packId,
      relativePath: item.relativePath,
      ...(state.installedHarness !== "all" ? { harness: state.installedHarness as HarnessId } : {}),
    }))

  if (!installed.length) {
    return (
      <Empty className="m-auto max-w-[380px] flex-none">
        <EmptyHeader>
          <EmptyMedia variant="icon" className="size-11 rounded-xl bg-brand-soft text-brand-foreground">
            <SearchIcon />
          </EmptyMedia>
          <EmptyTitle className="text-[15px] font-semibold">No installed skills found</EmptyTitle>
          <EmptyDescription>Packdeck scans your agent skill folders automatically. Add a custom folder in Settings or re-scan.</EmptyDescription>
        </EmptyHeader>
        <EmptyContent className="flex-row flex-wrap justify-center">
          <Button variant="outline" disabled={busy} onClick={actions.scan}>Re-scan</Button>
          <Button variant="outline" disabled={busy} onClick={() => actions.go("settings")}>Open Settings</Button>
        </EmptyContent>
      </Empty>
    )
  }

  return (
    <div key="installed" className="installed flex min-h-0 flex-1 flex-col overflow-hidden">
      <div className="flex flex-col gap-2 border-b bg-surface px-[18px] py-2.5">
        <div className="flex flex-wrap items-center gap-2">
          <InputGroup className="h-8 min-w-[200px] flex-1">
            <InputGroupAddon><SearchIcon /></InputGroupAddon>
            <InputGroupInput
              id="installed-search"
              type="search"
              className="text-[12.5px]"
              placeholder="Search installed skills..."
              aria-label="Search installed skills"
              value={state.installedSearch}
              onChange={(e) => set({ installedSearch: e.target.value })}
            />
          </InputGroup>
          <div className="flex shrink-0 items-center gap-1.5">
            <Button
              variant="outline"
              size="sm"
              data-focus-key="installed-enable-all"
              disabled={busy || bulkEnableTargets.length === 0}
              onClick={() => actions.toggleInstalledMany(bulkEnableTargets, true)}
            >
              Enable shown
            </Button>
            <Button
              variant="outline"
              size="sm"
              data-focus-key="installed-disable-all"
              disabled={busy || bulkDisableTargets.length === 0}
              onClick={() => actions.toggleInstalledMany(bulkDisableTargets, false)}
            >
              Disable shown
            </Button>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <div role="group" aria-label="Harness filter" className="flex flex-wrap items-center gap-1">
            {harnessPills.map(([id, label]) => (
              <Toggle
                key={id}
                variant="outline"
                size="sm"
                pressed={state.installedHarness === id}
                onPressedChange={(pressed) => { if (pressed) set({ installedHarness: id }) }}
                data-focus-key={`installed-harness:${id}`}
                disabled={busy}
                className="h-6 rounded-full px-2.5 text-[11.5px] aria-pressed:border-primary aria-pressed:bg-primary aria-pressed:text-primary-foreground"
              >
                {label}
              </Toggle>
            ))}
          </div>
          <span className="text-border">|</span>
          <div role="group" aria-label="Status filter" className="flex flex-wrap items-center gap-1">
            {STATUS_FILTERS.map(([id, label]) => (
              <Toggle
                key={id}
                variant="outline"
                size="sm"
                pressed={state.installedStatus === id}
                onPressedChange={(pressed) => { if (pressed) set({ installedStatus: id }) }}
                data-focus-key={`installed-status:${id}`}
                disabled={busy}
                className="h-6 rounded-full px-2.5 text-[11.5px] aria-pressed:border-primary aria-pressed:bg-primary aria-pressed:text-primary-foreground"
              >
                {label}
              </Toggle>
            ))}
          </div>
          <span className="ml-auto text-xs text-muted-foreground">{count(filtered.length, "skill")}</span>
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-auto px-[18px] py-3">
        {filtered.length ? (
          <Card size="sm" className="py-0">
            <Table>
              <TableBody>
                {filtered.map((item) => (
                  <InstalledRow
                    key={item.key}
                    item={item}
                    busy={busy}
                    targetProfile={target}
                    takenInTarget={Boolean(target && !inProfile(target, item.packId, item.name) && memberSkills(target).some((s) => s.name === item.name))}
                    alreadyInTarget={inProfile(target, item.packId, item.name)}
                    onOpenReader={() => actions.openReader(item.packId, item.name, item.relativePath)}
                    onAddMember={() => actions.addMember(item.packId, item.name, item.relativePath)}
                    onToggleMaster={(nextEnabled) => actions.toggleInstalled(item.packId, item.relativePath, nextEnabled)}
                    onToggleHarness={(harness, nextEnabled) => actions.toggleInstalled(item.packId, item.relativePath, nextEnabled, harness)}
                  />
                ))}
              </TableBody>
            </Table>
          </Card>
        ) : (
          <Note>No installed skills match the current search or filters.</Note>
        )}
      </div>
    </div>
  )
}

function InstalledRow({
  item,
  busy,
  targetProfile,
  alreadyInTarget,
  takenInTarget,
  onOpenReader,
  onAddMember,
  onToggleMaster,
  onToggleHarness,
}: {
  item: InstalledSkill
  busy: boolean
  targetProfile: { name: string } | undefined
  alreadyInTarget: boolean
  takenInTarget: boolean
  onOpenReader: () => void
  onAddMember: () => void
  onToggleMaster: (enabled: boolean) => void
  onToggleHarness: (harness: HarnessId, enabled: boolean) => void
}) {
  const toggleable = item.states.filter((s) => s.canToggle)
  const hasToggleable = toggleable.length > 0
  const anyOn = toggleable.some((s) => s.status === "on" || s.status === "custom-external")
  const hasOff = toggleable.some((s) => s.status === "off-packdeck" || s.status === "off-external" || s.status === "quarantined")
  const masterChecked = hasToggleable ? anyOn : item.states.some((s) => s.status === "on")

  return (
    <TableRow className="hover:bg-transparent">
      <TableCell className="px-3 py-2.5 whitespace-normal">
        <div className="flex flex-wrap items-center gap-1.5">
          <Button
            variant="link"
            className="link h-auto max-w-full shrink p-0 text-left font-semibold text-foreground [overflow-wrap:anywhere] whitespace-normal"
            data-focus-key={`installed-reader:${item.key}`}
            disabled={busy}
            onClick={onOpenReader}
          >
            {item.name}
          </Button>
          {item.folderName !== item.name ? (
            <span className="font-mono text-[11px] text-muted-foreground">{`(${item.folderName})`}</span>
          ) : null}
          {item.system ? <Badge variant="secondary">System</Badge> : null}
          {item.isSymlink ? <Badge variant="secondary">Linked</Badge> : null}
          {item.quarantined ? <Badge variant="warning">Quarantined</Badge> : null}
          <span className="font-mono text-[11px] text-muted-foreground">{`${item.rootId}/${item.relativePath}`}</span>
        </div>
        <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
          {item.states.map((st) => (
            <HarnessChip
              key={st.harness}
              skillName={item.name}
              state={st}
              busy={busy}
              onToggle={() => onToggleHarness(st.harness, st.status !== "on" && st.status !== "custom-external")}
            />
          ))}
        </div>
      </TableCell>
      <TableCell className="w-px px-3 text-right align-middle">
        {!targetProfile || item.system ? null : alreadyInTarget ? (
          <Badge variant="success" className="h-auto w-max max-w-40 text-left whitespace-normal [overflow-wrap:anywhere]">{`In ${targetProfile.name}`}</Badge>
        ) : takenInTarget ? (
          <Badge variant="warning" title="This profile already holds a skill with this name">Name taken</Badge>
        ) : (
          <Button
            variant="outline"
            size="xs"
            aria-label={`Add ${item.name} to ${targetProfile.name}`}
            data-focus-key={`installed-add:${item.key}`}
            disabled={busy}
            onClick={onAddMember}
          >
            <PlusIcon data-icon="inline-start" />Add
          </Button>
        )}
      </TableCell>
      <TableCell className="w-px px-3 text-right align-middle">
        <PanelSwitch
          checked={masterChecked}
          label={hasToggleable ? `Toggle ${item.name}` : `${item.name} is read-only`}
          disabled={busy || !hasToggleable}
          onChange={() => onToggleMaster(hasOff || !anyOn)}
        />
      </TableCell>
    </TableRow>
  )
}

function HarnessChip({
  skillName,
  state,
  busy,
  onToggle,
}: {
  skillName: string
  state: HarnessSkillState
  busy: boolean
  onToggle: () => void
}) {
  const name = HARNESS_LABELS[state.harness] ?? state.harness
  const sharedMove = state.mode === "quarantine" && Boolean(state.detail?.startsWith("Moves shared folder"))
  const text =
    state.status === "on" ? (sharedMove ? `${name} (moves shared)` : `${name} on`)
    : state.status === "off-packdeck" ? `${name} off`
    : state.status === "quarantined" ? `${name} quarantined`
    : state.status === "off-external" ? `${name} external off`
    : state.status === "custom-external" ? `${name} custom`
    : `${name} read-only`

  if (!state.canToggle) {
    return (
      <Badge variant="warning" title={state.detail ?? `${name} is read-only`} className="gap-1 font-mono text-[10.5px]">
        <HarnessIcon harness={state.harness} className="size-3" />
        <LockIcon className="size-2.5" />
        {text}
      </Badge>
    )
  }

  const cls =
    state.status === "on"
      ? "border-success-border bg-success-soft text-success-foreground hover:bg-success-soft/80"
      : state.status === "off-external" || state.status === "custom-external"
        ? "border-warning-border bg-warning-soft text-warning-foreground hover:bg-warning-soft/80"
        : "border-border bg-muted text-muted-foreground hover:bg-muted/80"

  return (
    <Button
      type="button"
      variant="outline"
      size="xs"
      title={state.detail ?? `Toggle ${skillName} for ${name}`}
      aria-label={`Toggle ${skillName} for ${name}: currently ${text}`}
      disabled={busy}
      onClick={onToggle}
      className={`h-5 gap-1 rounded px-1.5 font-mono text-[10.5px] font-normal ${cls}`}
    >
      <HarnessIcon harness={state.harness} className="size-3" />
      {text}
    </Button>
  )
}
