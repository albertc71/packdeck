// Pure, side-effect-free Coverage Matrix classification and row builder.
// Kept free of DOM, React, and path-alias imports so bounded and property checks can test it directly.

import { HARNESSES, oldAgentNames } from "../../../src/harness-registry.ts"
import type {
  AgentRecord,
  DuplicateStatus,
  HarnessId,
  HookRecord,
  McpServerRecord,
  SlashCommandRecord,
  SnapshotDrift,
} from "../../../src/types.ts"
import { ACTIVE_UNKNOWN, APPROVAL_UNREAD, hookTitle } from "./hub-shared.ts"
import type { CatalogSkill, HarnessSkillState } from "./model.ts"
import { nameList, omissionLabel, sharedHookAgents } from "./hub-shared.ts"
import { MOD_UNSURE, modLabel, modLine, modPluginLabel, modState, type ModRecord } from "./mods-model.ts"

export type MatrixItemKind = "skill" | "hook" | "agent" | "mcp" | "command"
export type MatrixKindFilter = "all" | MatrixItemKind

export type MatrixCellState =
  | "on"
  | "off-packdeck"
  | "off-external"
  | "quarantined"
  | "on-elsewhere"
  | "stashed"
  | "check-incomplete"
  | "shadowed"
  | "drifted"
  | "needs-approval"
  | "approval-unread"
  | "refused"
  | "enforced"
  | "not-loaded"
  | "read-only"
  | "not-applicable"

export type MatrixStatusFilter = "all" | Exclude<MatrixCellState, "not-applicable">

export type MatrixCell = {
  state: MatrixCellState
  label: string
  detail: string
  canToggle: boolean
  nextEnabled?: boolean
  sharedFolder?: boolean
  sharedNotice?: string
  duplicateKind?: DuplicateStatus["status"]
  inLibraryOnly?: boolean
  activeInProfile?: boolean
  aliasNote?: boolean
}

export type MatrixColumn = {
  id: HarnessId
  label: string
  display: string
  detected: boolean
  closed: boolean
  emptied: boolean
  sharesAgents: boolean
}

export type MatrixInspectTarget =
  | { kind: "skill"; pack: string; skill: string; relativePath?: string; key: string; studioKey?: string }
  | { kind: "hook"; hookId: string }
  | { kind: "agent"; agentId: string }
  | { kind: "mcp"; mcpId: string }
  | { kind: "command"; commandId: string }
  | { kind: "mod"; modId: string }

export type MatrixToggleTarget =
  | { kind: "installed-skill"; packId: string; relativePath: string }
  | { kind: "hook"; id: string }
  | { kind: "agent"; id: string }
  | { kind: "mcp"; id: string }
  | { kind: "command"; id: string }

export type MatrixRow = {
  id: string
  kind: MatrixItemKind
  name: string
  subtitle: string
  sourceKind: string
  searchText: string
  inspect: MatrixInspectTarget
  toggle?: MatrixToggleTarget
  cells: Record<HarnessId, MatrixCell>
  hasIssue: boolean
  mod?: ModRecord["mod"]
}

export type MatrixCellInput = {
  harness: HarnessId
  rawStatus: string
  canToggle: boolean
  mode?: string
  detail?: string
  duplicateStatus?: DuplicateStatus
  drifted?: boolean
  driftDetail?: string
  activeInProfile?: boolean
  inLibrary?: boolean
  enforced?: boolean
  refused?: string | null
  quarantined?: boolean
  stashed?: boolean
  sharedNotice?: string
}

// Higher rank wins deterministically if multiple raw entries compete for the same (item, harness) cell.
export const MATRIX_STATE_RANK: Record<MatrixCellState, number> = {
  "not-applicable": 0,
  "read-only": 1,
  on: 2,
  "check-incomplete": 2.5,
  shadowed: 3,
  drifted: 4,
  "off-packdeck": 5,
  "off-external": 6,
  "not-loaded": 7,
  stashed: 8,
  "on-elsewhere": 9,
  quarantined: 10,
  "approval-unread": 11,
  "needs-approval": 12,
  enforced: 13,
  refused: 14,
}

export const MATRIX_STATE_META: Record<Exclude<MatrixCellState, "not-applicable">, { short: string; label: string }> = {
  on: { short: "On", label: "On" },
  "off-packdeck": { short: "Off", label: "Off" },
  "off-external": { short: "Off in agent", label: "Off in the agent's settings" },
  quarantined: { short: "Moved aside", label: "Moved aside" },
  "on-elsewhere": { short: "Still on", label: "Still on from another folder" },
  stashed: { short: "Moved aside", label: "Moved aside" },
  "check-incomplete": { short: "Unchecked", label: "Skill hooks unchecked" },
  shadowed: { short: "Hidden", label: "Loads twice or hidden" },
  drifted: { short: "Differs", label: "Differs between agents" },
  "needs-approval": { short: "Needs yes", label: "Needs your yes" },
  "approval-unread": { short: "Not read", label: APPROVAL_UNREAD },
  refused: { short: "Refused", label: "Refused" },
  enforced: { short: "Always on", label: "Always on" },
  "not-loaded": { short: "Not loaded", label: "Not loaded" },
  "read-only": { short: "Read-only", label: "Read-only" },
}

export function notApplicableCell(harnessName: string, { closed, emptied }: Partial<Pick<MatrixColumn, "closed" | "emptied">> = {}): MatrixCell {
  return {
    state: "not-applicable",
    label: "—",
    detail: emptied ? `Unknown: ${harnessName}'s folder is empty` : closed ? `Unknown: Packdeck can't open ${harnessName}'s folder` : `Not loaded by ${harnessName}`,
    canToggle: false,
  }
}

function appliesToHarness(dup: DuplicateStatus | undefined, harness: HarnessId): boolean {
  if (!dup || dup.status === "unique") return false
  if (!dup.harnesses || dup.harnesses.length === 0) return true
  return dup.harnesses.includes(harness)
}

function isSharedFolderState(rawStatus: string, mode?: string, detail?: string): boolean {
  if (rawStatus === "on" && mode === "quarantine" && detail?.startsWith("Moves shared folder")) return true
  if ((rawStatus === "quarantined" || rawStatus === "on-elsewhere") && Boolean(detail?.endsWith("(shared folder)"))) return true
  return false
}

// Classifies one raw state for one (item, harness) pair. Gated, off, shadowed, and drifted states always win over plain "on".
export function classifyMatrixCell(input: MatrixCellInput): MatrixCell {
  const details = new Set<string>()
  if (input.detail) details.add(input.detail)
  if (input.refused) details.add(input.refused)
  const dupApplies = appliesToHarness(input.duplicateStatus, input.harness)
  if (dupApplies && input.duplicateStatus?.detail) details.add(input.duplicateStatus.detail)
  if (input.drifted && input.driftDetail) details.add(input.driftDetail)

  const sharedFolder = isSharedFolderState(input.rawStatus, input.mode, input.detail)
  const sharedNotice = input.sharedNotice
  const dupKind = dupApplies ? input.duplicateStatus?.status : undefined
  const aliasNote = dupKind === "symlink-alias"
  const sortedDetail = [...details].sort().join(" · ")
  const safeCanToggle =
    input.canToggle &&
    !input.refused &&
    !input.enforced &&
    input.rawStatus !== "refused" &&
    input.rawStatus !== "enforced" &&
    input.rawStatus !== "needs-yes" &&
    input.rawStatus !== "changed" &&
    input.rawStatus !== "still-active" &&
    input.rawStatus !== "not-loaded" &&
    input.rawStatus !== "unread" &&
    input.rawStatus !== "read-only"

  if (input.refused || input.rawStatus === "refused") {
    return {
      state: "refused",
      label: MATRIX_STATE_META.refused.short,
      detail: sortedDetail || "Packdeck refuses to run it",
      canToggle: false,
    }
  }
  if (input.enforced || input.rawStatus === "enforced") {
    return {
      state: "enforced",
      label: MATRIX_STATE_META.enforced.short,
      detail: sortedDetail || "A system policy keeps it on",
      canToggle: false,
    }
  }
  if (input.rawStatus === "needs-yes" || input.rawStatus === "changed" || input.rawStatus === "still-active") {
    const label = input.rawStatus === "changed" ? "Changed" : input.rawStatus === "still-active" ? "On, no yes" : MATRIX_STATE_META["needs-approval"].short
    const fallback = input.rawStatus === "changed"
      ? "The file changed since you said yes, so it stays off until you say yes again"
      : input.rawStatus === "still-active"
        ? "It still runs in this agent without your yes"
        : "Off until you say yes to its exact file"
    return {
      state: "needs-approval",
      label,
      detail: sortedDetail || fallback,
      canToggle: false,
    }
  }
  if (input.rawStatus === "unread") {
    return {
      state: "approval-unread",
      label: MATRIX_STATE_META["approval-unread"].short,
      detail: sortedDetail,
      canToggle: false,
    }
  }
  if (input.quarantined || input.rawStatus === "quarantined") {
    return {
      state: "quarantined",
      label: MATRIX_STATE_META.quarantined.short,
      detail: sortedDetail || "Packdeck moved it aside, so this agent does not load it",
      canToggle: safeCanToggle,
      ...(safeCanToggle ? { nextEnabled: true } : {}),
      sharedFolder,
      ...(sharedNotice ? { sharedNotice } : {}),
    }
  }
  if (input.rawStatus === "on-elsewhere") {
    return {
      state: "on-elsewhere",
      label: MATRIX_STATE_META["on-elsewhere"].short,
      detail: sortedDetail || "Still loaded from another folder",
      canToggle: safeCanToggle,
      ...(safeCanToggle ? { nextEnabled: true } : {}),
      sharedFolder,
      ...(sharedNotice ? { sharedNotice } : {}),
    }
  }
  if (input.stashed || input.rawStatus === "stashed") {
    return {
      state: "stashed",
      label: MATRIX_STATE_META.stashed.short,
      detail: sortedDetail || "Packdeck took it out of the agent's settings and kept it",
      canToggle: safeCanToggle,
      ...(safeCanToggle ? { nextEnabled: true } : {}),
      ...(sharedNotice ? { sharedNotice } : {}),
    }
  }
  if (input.rawStatus === "off-external") {
    return {
      state: "off-external",
      label: MATRIX_STATE_META["off-external"].short,
      detail: sortedDetail || "Turned off in the agent's own settings",
      canToggle: safeCanToggle,
      ...(safeCanToggle ? { nextEnabled: true } : {}),
      ...(sharedNotice ? { sharedNotice } : {}),
    }
  }
  if (input.rawStatus === "off-packdeck") {
    return {
      state: "off-packdeck",
      label: MATRIX_STATE_META["off-packdeck"].short,
      detail: sortedDetail || "Packdeck turned it off",
      canToggle: safeCanToggle,
      ...(safeCanToggle ? { nextEnabled: true } : {}),
      ...(sharedNotice ? { sharedNotice } : {}),
    }
  }
  if (input.rawStatus === "not-loaded") {
    return {
      state: "not-loaded",
      label: MATRIX_STATE_META["not-loaded"].short,
      detail: sortedDetail || "Not loaded",
      canToggle: false,
    }
  }
  if (input.rawStatus === "read-only") {
    return {
      state: "read-only",
      label: MATRIX_STATE_META["read-only"].short,
      detail: sortedDetail || "Read-only",
      canToggle: false,
    }
  }

  // Active states: surface drift and shadowing/duplicates ahead of plain "on".
  if (input.drifted) {
    return {
      state: "drifted",
      label: MATRIX_STATE_META.drifted.short,
      detail: sortedDetail || "This copy differs from another agent's copy",
      canToggle: input.canToggle,
      nextEnabled: false,
      sharedFolder,
      ...(sharedNotice ? { sharedNotice } : {}),
      duplicateKind: dupKind,
    }
  }
  if (dupKind === "check-incomplete") {
    return {
      state: dupKind,
      label: MATRIX_STATE_META[dupKind].short,
      detail: sortedDetail || MATRIX_STATE_META[dupKind].label,
      canToggle: input.canToggle,
      nextEnabled: false,
      ...(sharedNotice ? { sharedNotice } : {}),
      duplicateKind: dupKind,
    }
  }
  if (dupKind === "active-duplicate" || dupKind === "standby-duplicate" || dupKind === "inactive-duplicate" || dupKind === "possible-duplicate" || dupKind === "shadowed") {
    const label = dupKind === "active-duplicate" ? "Loads twice" : dupKind === "standby-duplicate" ? "On standby" : dupKind === "inactive-duplicate" ? "Not loaded" : dupKind === "possible-duplicate" ? "Duplicate?" : MATRIX_STATE_META.shadowed.short
    return {
      state: "shadowed",
      label,
      detail: sortedDetail || (dupKind === "active-duplicate" ? "This agent loads it twice" : dupKind === "standby-duplicate" ? "Duplicate that runs only where this agent cannot find its program" : dupKind === "inactive-duplicate" ? "This agent runs another copy of it" : dupKind === "possible-duplicate" ? "This agent may load it twice" : "This agent uses another copy with the same name"),
      canToggle: input.canToggle,
      nextEnabled: false,
      sharedFolder,
      ...(sharedNotice ? { sharedNotice } : {}),
      duplicateKind: dupKind,
    }
  }

  const label = input.rawStatus === "custom-external"
    ? "On"
    : input.rawStatus === "allowed"
      ? "Allowed"
      : input.inLibrary && !input.activeInProfile
        ? input.activeInProfile === undefined ? "Unknown" : "Not in use"
        : MATRIX_STATE_META.on.short
  const fallback = input.inLibrary && !input.activeInProfile
    ? input.activeInProfile === undefined ? `In your library. ${ACTIVE_UNKNOWN}` : "In your library. No profile that is on uses it"
    : input.inLibrary && input.activeInProfile
      ? "A profile that is on uses it"
      : input.rawStatus === "allowed"
        ? "You said yes to this exact file"
        : input.rawStatus === "custom-external"
          ? "Turned on in the agent's own settings"
          : "On"
  return {
    state: "on",
    label,
    detail: sortedDetail || fallback,
    canToggle: input.canToggle,
    nextEnabled: false,
    sharedFolder,
    ...(sharedNotice ? { sharedNotice } : {}),
    ...(aliasNote ? { aliasNote: true, duplicateKind: dupKind } : {}),
    ...(input.inLibrary ? { inLibraryOnly: !input.activeInProfile, activeInProfile: Boolean(input.activeInProfile) } : {}),
  }
}

// Merges multiple raw states for the same (item, harness) pair deterministically, invariant to input order.
export function resolveMatrixCell(inputs: readonly MatrixCellInput[], harnessName: string): MatrixCell {
  if (inputs.length === 0) return notApplicableCell(harnessName)
  const classified = inputs.map(classifyMatrixCell)
  let winner = classified[0]!
  const allDetails = new Set<string>()
  const sharedNotices = new Set<string>()
  let sharedFolder = false
  let aliasNote = false
  let anyBlockedToggle = false
  for (const cell of classified) {
    if (cell.detail) allDetails.add(cell.detail)
    if (cell.sharedNotice) sharedNotices.add(cell.sharedNotice)
    if (cell.sharedFolder) sharedFolder = true
    if (cell.aliasNote) aliasNote = true
    if (!cell.canToggle) anyBlockedToggle = true
    const diff = MATRIX_STATE_RANK[cell.state] - MATRIX_STATE_RANK[winner.state]
    if (
      diff > 0 ||
      (diff === 0 && (
        cell.label.localeCompare(winner.label) < 0 ||
        (cell.label === winner.label && (cell.duplicateKind ?? "").localeCompare(winner.duplicateKind ?? "") > 0)
      ))
    ) {
      winner = cell
    }
  }
  const detail = [...allDetails].sort().join(" · ")
  const sharedNotice = [...sharedNotices].sort().join(" · ")
  const canToggle = winner.canToggle && !anyBlockedToggle
  return {
    ...winner,
    canToggle,
    ...(canToggle && winner.nextEnabled !== undefined ? { nextEnabled: winner.nextEnabled } : { nextEnabled: undefined }),
    detail: detail || winner.detail,
    ...(sharedFolder ? { sharedFolder: true } : {}),
    ...(sharedNotice ? { sharedNotice } : {}),
    ...(aliasNote ? { aliasNote: true } : {}),
  }
}

type AgentLike = {
  id: HarnessId
  short: string
  display: string
  folderFound?: boolean
  folderClosed?: true
  emptiedFolders?: string[]
  paused?: boolean
  roots?: Array<{ id: string }>
}

const HARNESS_ORDER = new Map<string, number>(HARNESSES.map((h, i) => [h.id, i]))

function harnessRank(id: HarnessId): number {
  return HARNESS_ORDER.get(id) ?? HARNESSES.length
}

export function matrixColumns(
  agents: readonly AgentLike[],
  rows: readonly MatrixRow[],
  showAllAgents: boolean,
): MatrixColumn[] {
  const presentInRows = new Set<HarnessId>()
  for (const row of rows) {
    for (const [harness, cell] of Object.entries(row.cells)) {
      if (cell.state !== "not-applicable") presentInRows.add(harness)
    }
  }
  const cols: MatrixColumn[] = []
  const seen = new Set<HarnessId>()
  for (const agent of agents) {
    if (agent.paused) continue
    if (!showAllAgents && !agent.folderFound && !agent.folderClosed && agent.id !== "custom") continue
    if (agent.id === "custom" && !presentInRows.has("custom")) continue
    seen.add(agent.id)
    cols.push({
      id: agent.id,
      label: agent.short,
      display: agent.display,
      detected: agent.folderFound === true,
      closed: agent.folderClosed === true,
      emptied: Boolean(agent.emptiedFolders),
      sharesAgents: Boolean(agent.roots?.some((r) => r.id === "agents" || r.id === "config-agents")),
    })
  }
  if (presentInRows.has("custom") && !seen.has("custom")) {
    cols.push({ id: "custom", label: "Custom", display: "Custom folders", detected: true, closed: false, emptied: false, sharesAgents: false })
  }
  cols.sort((a, b) => harnessRank(a.id) - harnessRank(b.id) || a.display.localeCompare(b.display))
  return cols
}

const ISSUE_STATES = new Set<MatrixCellState>([
  "off-external",
  "quarantined",
  "on-elsewhere",
  "stashed",
  "check-incomplete",
  "shadowed",
  "drifted",
  "needs-approval",
  "approval-unread",
  "refused",
  "not-loaded",
])

function buildDriftLookups(drift: SnapshotDrift | undefined) {
  const mcp = new Map<string, { harnesses: Set<HarnessId>; detail: string }>()
  const skills = new Map<string, { harnesses: Set<HarnessId>; detail: string }>()
  for (const entry of drift?.mcp ?? []) {
    const harnesses = [...entry.harnesses].sort()
    const fields = [...entry.fields].sort()
    mcp.set(entry.server, {
      harnesses: new Set(harnesses),
      detail: `Differs across ${harnesses.join(", ")}: ${fields.join(", ")} differ`,
    })
  }
  for (const entry of drift?.skills ?? []) {
    const harnesses = [...entry.harnesses].sort()
    const roots = [...entry.roots].sort()
    skills.set(entry.skill, {
      harnesses: new Set(harnesses),
      detail: `SKILL.md differs across roots: ${roots.join(", ")}`,
    })
  }
  return { mcp, skills }
}

function buildCells(
  perHarness: Map<HarnessId, MatrixCellInput[]>,
  labels: Record<string, string>,
): { cells: Record<HarnessId, MatrixCell>; hasIssue: boolean } {
  const cells: Record<HarnessId, MatrixCell> = {}
  let hasIssue = false
  for (const harness of [...perHarness.keys()].sort()) {
    const cell = resolveMatrixCell(perHarness.get(harness) ?? [], labels[harness] ?? harness)
    cells[harness] = cell
    if (ISSUE_STATES.has(cell.state)) hasIssue = true
  }
  return { cells, hasIssue }
}

function pushInput(map: Map<HarnessId, MatrixCellInput[]>, harness: HarnessId, input: MatrixCellInput) {
  const list = map.get(harness) ?? []
  list.push(input)
  map.set(harness, list)
}

function skillRow(
  item: CatalogSkill,
  duplicate: DuplicateStatus | undefined,
  skillDrift: Map<string, { harnesses: Set<HarnessId>; detail: string }>,
  labels: Record<string, string>,
): MatrixRow {
  const driftEntry = item.installed && !item.quarantined ? skillDrift.get(item.name) : undefined
  const perHarness = new Map<HarnessId, MatrixCellInput[]>()
  for (const s of item.states as HarnessSkillState[]) {
    const isDrifted = Boolean(driftEntry && driftEntry.harnesses.has(s.harness))
    const activeInProfile = item.activeInProfile && !item.missingFor?.includes(s.harness)
    const omitted = item.omissions?.filter((row) => row.missing.includes(s.harness)).map(omissionLabel).join("; ")
    pushInput(perHarness, s.harness, {
      harness: s.harness,
      rawStatus: s.status,
      canToggle: Boolean(item.installed && (s.canToggle || s.offAnyway)),
      mode: s.mode,
      detail: s.detail ?? (omitted && activeInProfile ? `Active in profile · ${omitted}` : omitted),
      duplicateStatus: duplicate,
      drifted: isDrifted,
      driftDetail: isDrifted ? driftEntry!.detail : undefined,
      // An agent that kept a skill loads it whether or not a profile that is on uses it.
      inLibrary: !item.installed && !item.kept.includes(s.harness),
      activeInProfile,
      quarantined: item.quarantined && s.status === "quarantined",
    })
  }
  const { cells, hasIssue } = buildCells(perHarness, labels)
  return {
    id: item.key,
    kind: "skill",
    name: item.name,
    subtitle: item.sourceLabel,
    sourceKind: item.sourceKind,
    searchText: `${item.searchText} skill ${item.sourceLabel} ${item.packTitle}`.toLowerCase(),
    inspect: {
      kind: "skill",
      pack: item.packId,
      skill: item.name,
      ...(item.relativePath ? { relativePath: item.relativePath } : {}),
      key: item.key,
      ...(item.skill.studioKey ? { studioKey: item.skill.studioKey } : {}),
    },
    ...(item.installed ? { toggle: { kind: "installed-skill" as const, packId: item.packId, relativePath: item.installed.relativePath } } : {}),
    cells,
    hasIssue,
  }
}

function hookRow(hook: HookRecord, labels: Record<string, string>): MatrixRow {
  const perHarness = new Map<HarnessId, MatrixCellInput[]>()
  for (const s of hook.states) {
    const shared = sharedHookAgents(hook, s.harness)
    const sharedNotice = shared.length > 0
      ? `Listed for ${nameList(shared.map((id) => labels[id] ?? id))} from one file; switching checks current readers and asks if another agent is affected`
      : undefined
    pushInput(perHarness, s.harness, {
      harness: s.harness,
      rawStatus: s.status,
      canToggle: Boolean(hook.sourceKind === "installed" && !hook.enforced && s.canToggle),
      mode: s.mode,
      detail: s.detail ?? hook.policyReason,
      duplicateStatus: hook.duplicateStatus,
      enforced: hook.enforced,
      refused: hook.refused,
      quarantined: hook.quarantined && s.status === "quarantined",
      stashed: hook.stashed && s.status === "stashed",
      ...(sharedNotice ? { sharedNotice } : {}),
    })
  }
  const { cells, hasIssue } = buildCells(perHarness, labels)
  return {
    id: hook.id,
    kind: "hook",
    name: hookTitle(hook),
    subtitle: `${hook.event} · ${hook.sourceKind}`,
    sourceKind: hook.sourceKind,
    searchText: [hook.name, hook.event, hook.matcher, hook.kind, hook.packId, hook.relativePath, "hook", ...hook.harnesses, ...oldAgentNames(hook.harnesses), ...hook.harnesses.map((h) => labels[h] ?? h)].join(" ").toLowerCase(),
    inspect: { kind: "hook", hookId: hook.id },
    ...(hook.sourceKind === "installed" && !hook.enforced ? { toggle: { kind: "hook" as const, id: hook.id } } : {}),
    cells,
    hasIssue,
  }
}

const MOD_CELL: Record<ModRecord["state"], Pick<MatrixCell, "state" | "label">> = {
  on: { state: "on", label: "Plugin on" },
  off: { state: "off-external", label: "Plugin off" },
  unknown: { state: "read-only", label: "Not known" },
  "left-out": { state: "not-applicable", label: "—" },
}

// A mod stands among the hooks, as in the Library's list, and has no switch.
function modRow(record: ModRecord, labels: Record<string, string>): MatrixRow {
  const { mod } = record
  const plugin = modPluginLabel(record), line = modLine(mod)
  const cell: MatrixCell = { ...MOD_CELL[modState(record)], detail: record.state === "on" ? `${plugin}. ${MOD_UNSURE}` : plugin, canToggle: false }
  return {
    id: record.id,
    kind: "hook",
    name: mod.plugin,
    subtitle: `${modLabel(mod)} · ${line}`,
    sourceKind: record.sourceKind,
    searchText: [mod.plugin, line, mod.declaredIn, record.packId, record.pluginId ?? "", "mod", ...record.harnesses, ...record.harnesses.map((h) => labels[h] ?? h)].join(" ").toLowerCase(),
    inspect: { kind: "mod", modId: record.id },
    cells: Object.fromEntries(record.harnesses.map((h) => [h, cell])),
    hasIssue: Boolean(mod.problem),
    mod,
  }
}

function agentRow(agent: AgentRecord, labels: Record<string, string>): MatrixRow {
  const perHarness = new Map<HarnessId, MatrixCellInput[]>()
  for (const s of agent.states) {
    pushInput(perHarness, s.harness, {
      harness: s.harness,
      rawStatus: s.status,
      canToggle: Boolean(agent.sourceKind === "installed" && s.canToggle),
      mode: s.mode,
      detail: s.detail,
      duplicateStatus: agent.duplicateStatus,
      quarantined: agent.quarantined && s.status === "quarantined",
    })
  }
  const { cells, hasIssue } = buildCells(perHarness, labels)
  return {
    id: agent.id,
    kind: "agent",
    name: agent.name,
    subtitle: `${agent.agentKind === "persona" ? "Persona" : "Subagent"} · ${agent.sourceKind}`,
    sourceKind: agent.sourceKind,
    searchText: [agent.name, agent.agentKind, agent.description ?? "", agent.model ?? "", agent.packId, "subagent agent", ...agent.harnesses, ...oldAgentNames(agent.harnesses), ...agent.harnesses.map((h) => labels[h] ?? h)].join(" ").toLowerCase(),
    inspect: { kind: "agent", agentId: agent.id },
    ...(agent.sourceKind === "installed" ? { toggle: { kind: "agent" as const, id: agent.id } } : {}),
    cells,
    hasIssue,
  }
}

function mcpRow(
  mcp: McpServerRecord,
  mcpDrift: Map<string, { harnesses: Set<HarnessId>; detail: string }>,
  labels: Record<string, string>,
): MatrixRow {
  const driftEntry = mcp.sourceKind === "installed" ? mcpDrift.get(mcp.name) : undefined
  const perHarness = new Map<HarnessId, MatrixCellInput[]>()
  for (const s of mcp.states) {
    const isDrifted = Boolean(driftEntry && driftEntry.harnesses.has(s.harness))
    pushInput(perHarness, s.harness, {
      harness: s.harness,
      rawStatus: s.status,
      canToggle: Boolean(mcp.sourceKind === "installed" && !mcp.readOnlyReason && s.canToggle),
      mode: s.mode,
      detail: s.detail ?? mcp.readOnlyReason,
      duplicateStatus: mcp.duplicateStatus,
      drifted: isDrifted,
      driftDetail: isDrifted ? driftEntry!.detail : undefined,
      refused: mcp.refused,
      stashed: mcp.stashed && s.status === "stashed",
    })
  }
  const { cells, hasIssue } = buildCells(perHarness, labels)
  return {
    id: mcp.id,
    kind: "mcp",
    name: mcp.name,
    subtitle: `${mcp.transport.toUpperCase()} · ${mcp.sourceKind}`,
    sourceKind: mcp.sourceKind,
    searchText: [mcp.name, mcp.transport, mcp.host ?? "", mcp.packId, mcp.relativePath, "mcp server", ...mcp.harnesses, ...oldAgentNames(mcp.harnesses), ...mcp.harnesses.map((h) => labels[h] ?? h)].join(" ").toLowerCase(),
    inspect: { kind: "mcp", mcpId: mcp.id },
    ...(mcp.sourceKind === "installed" && !mcp.readOnlyReason ? { toggle: { kind: "mcp" as const, id: mcp.id } } : {}),
    cells,
    hasIssue,
  }
}

function commandRow(cmd: SlashCommandRecord, labels: Record<string, string>): MatrixRow {
  const perHarness = new Map<HarnessId, MatrixCellInput[]>()
  for (const s of cmd.states) {
    const collisionDetail = cmd.skillCollision ? cmd.skillCollision.detail : undefined
    pushInput(perHarness, s.harness, {
      harness: s.harness,
      rawStatus: s.status,
      canToggle: Boolean(cmd.sourceKind === "installed" && s.canToggle),
      mode: s.mode,
      detail: [s.detail, collisionDetail].filter(Boolean).join(" · ") || undefined,
      duplicateStatus: cmd.duplicateStatus.status === "shadowed" ? undefined : cmd.duplicateStatus,
      quarantined: cmd.quarantined && s.status === "quarantined",
    })
  }
  const { cells, hasIssue } = buildCells(perHarness, labels)
  const duplicate = cmd.duplicateStatus.status === "active-duplicate"
  if (duplicate) {
    for (const agent of cmd.duplicateStatus.harnesses ?? []) {
      // A profile can deliver to a different agent from the standalone command. Only the original cell has a switch.
      const cell = cells[agent] ??= { state: "read-only", label: "Loads twice", detail: cmd.duplicateStatus.detail ?? "", canToggle: false }
      cell.duplicateKind = "active-duplicate"
      if (cell.state === "read-only") cell.label = "Loads twice"
    }
  }
  return {
    id: cmd.id,
    kind: "command",
    name: cmd.slashName || cmd.name,
    subtitle: `${cmd.sourceKind}${cmd.skillCollision ? " · collides" : ""}`,
    sourceKind: cmd.sourceKind,
    searchText: [cmd.name, cmd.slashName, cmd.description ?? "", cmd.packId, "command slash prompt", ...cmd.harnesses, ...oldAgentNames(cmd.harnesses), ...cmd.harnesses.map((h) => labels[h] ?? h)].join(" ").toLowerCase(),
    inspect: { kind: "command", commandId: cmd.id },
    ...(cmd.sourceKind === "installed" ? { toggle: { kind: "command" as const, id: cmd.id } } : {}),
    cells,
    hasIssue: hasIssue || duplicate || Boolean(cmd.skillCollision),
  }
}

const KIND_ORDER: Record<MatrixItemKind, number> = {
  skill: 0,
  hook: 1,
  agent: 2,
  mcp: 3,
  command: 4,
}

export function buildMatrixRows(input: {
  catalog: readonly CatalogSkill[]
  hooks: readonly HookRecord[]
  mods?: readonly ModRecord[]
  subagents: readonly AgentRecord[]
  mcpServers: readonly McpServerRecord[]
  commands: readonly SlashCommandRecord[]
  skillDuplicates: Map<string, DuplicateStatus>
  drift?: SnapshotDrift
  labels: Record<string, string>
}): MatrixRow[] {
  const { mcp: mcpDrift, skills: skillDrift } = buildDriftLookups(input.drift)
  const rows: MatrixRow[] = [
    ...input.catalog.map((item) => skillRow(item, input.skillDuplicates.get(item.key), skillDrift, input.labels)),
    ...input.hooks.map((hook) => hookRow(hook, input.labels)),
    ...(input.mods ?? []).map((mod) => modRow(mod, input.labels)),
    ...input.subagents.map((agent) => agentRow(agent, input.labels)),
    ...input.mcpServers.map((mcp) => mcpRow(mcp, mcpDrift, input.labels)),
    ...input.commands.map((cmd) => commandRow(cmd, input.labels)),
  ]
  rows.sort((a, b) =>
    KIND_ORDER[a.kind] - KIND_ORDER[b.kind] ||
    a.name.localeCompare(b.name) ||
    a.subtitle.localeCompare(b.subtitle) ||
    a.id.localeCompare(b.id),
  )
  return rows
}

// The table calls two states by one name, and a pack skill no profile uses is ready but not on.
function matchesStatus(cell: MatrixCell, status: MatrixStatusFilter): boolean {
  if (status === "quarantined") return cell.state === "quarantined" || cell.state === "stashed"
  if (status === "on") return cell.state === "on" && !cell.inLibraryOnly
  return cell.state === status
}

export function filterMatrixRows(
  rows: readonly MatrixRow[],
  columns: readonly MatrixColumn[],
  filters: { kind: MatrixKindFilter; status: MatrixStatusFilter; search: string },
): MatrixRow[] {
  const query = filters.search.trim().toLowerCase()
  const colIds = columns.map((c) => c.id)
  return rows.filter((row) => {
    if (filters.kind !== "all" && row.kind !== filters.kind) return false
    if (query && !row.searchText.includes(query)) return false
    if (filters.status !== "all") {
      const shows = (cell: MatrixCell | undefined) => cell !== undefined && (matchesStatus(cell, filters.status)
        || (row.kind === "command" && filters.status === "shadowed" && cell.duplicateKind === "active-duplicate"))
      const match = colIds.some((id) => shows(row.cells[id])) || (colIds.length === 0 && Object.values(row.cells).some(shows))
      if (!match) return false
    }
    return true
  })
}
