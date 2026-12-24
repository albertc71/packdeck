// Pure helpers shared by the Library, the panel beside it, search and Settings. Kept side-effect free so bounded checks
// can exercise every state combination directly.

import type { AgentIdentity } from "@/components/harness-icons"
import { agentName, HARNESSES } from "../../../src/harness-registry.ts"
import { copyHoldsFolders, holdsSkill, skillNameKey } from "../../../src/skill-folder.ts"
import type { DedupeOverlap, DedupeReport } from "../../../src/dedupe"
import type { HookDialect, HookTestPreview } from "../../../src/hook-runner"
import type { AgentRecord, DuplicateStatus, HarnessId, HookRecord, McpServerRecord, SavedCopy, SlashCommandRecord, UnreadPackFile } from "../../../src/types"
import type { CatalogSkill, HarnessSkillState, InstalledSkill, Member, Pack, PartItem, Profile, Skill, SkillOmission } from "./model"
import type { HubTab } from "./panel-state"

export const count = (n: number, noun: string, plural = `${noun}s`) => `${n} ${n === 1 ? noun : plural}`
// With most, the names past it are counted instead of named.
export const nameList = (names: string[], most = names.length) => {
  const shown = names.length > most ? [...names.slice(0, most), `${names.length - most} more`] : names
  return shown.length > 1 ? `${shown.slice(0, -1).join(", ")} and ${shown.at(-1)}` : shown[0] ?? ""
}
export const wordList = (words: string[]) =>
  words.length > 1 ? `${words.slice(0, -1).join(", ")} and ${words[words.length - 1]}` : words.join("")
export const HARNESS_LABELS: Record<string, string> = Object.fromEntries(HARNESSES.map((agent) => [agent.id, agent.short]))
export const agentList = (agents: HarnessId[]) => wordList(agents.map((agent) => HARNESS_LABELS[agent]))
// Said wherever the window would otherwise call a pack's part inactive: with no profiles read, that is not known.
export const ACTIVE_UNKNOWN = "Your profiles could not be read, so Packdeck cannot tell whether it is active."
// Said in place of an approval state: the yes may be saved, so the item is not called unapproved.
export const APPROVAL_UNREAD = "Approval not read"
export const isSkillMember = (m: Member) => !m.kind || m.kind === "skill"
export const isWholePackMember = (m: Member) => isSkillMember(m) && !m.skillName
// A pack can hold two skills of one name in different folders. A profile that names a folder holds the one there alone.
export const inProfile = (profile: Profile | undefined, pack: string, skill: string, relativePath?: string) =>
  Boolean(profile?.members.some((m) => isSkillMember(m) && m.packId === pack && (!m.skillName || m.skillName === skill) &&
    (!relativePath || !m.relativePath || m.relativePath === relativePath)))

export type HarnessSwitchMode = "native" | "mixed" | "quarantine"

export type HarnessCapabilitySummary = {
  mode: HarnessSwitchMode
  modeLabel: string
  sharesAgents: boolean
  agentsSwitchMode: "settings" | "folders" | null
  detected: boolean
  // The agent's own folder is there but Packdeck cannot open it or found it emptied, so nothing is known about what the
  // agent has.
  closed: boolean
  emptied: boolean
  infinitary: boolean
}

export function harnessCapabilities(agent: Pick<AgentIdentity, "roots" | "profile" | "restore" | "folderFound" | "folderClosed" | "emptiedFolders" | "infinitary">): HarnessCapabilitySummary {
  const roots = agent.roots ?? []
  const settingsRoots = roots.filter((r) => r.switch === "settings")
  const folderRoots = roots.filter((r) => r.switch === "folders")

  let mode: HarnessSwitchMode
  if (roots.length > 0) {
    if (settingsRoots.length > 0 && folderRoots.length === 0) mode = "native"
    else if (settingsRoots.length > 0 && folderRoots.length > 0) mode = "mixed"
    else mode = "quarantine"
  } else {
    mode = agent.profile !== "none" || agent.restore === "journal" ? "native" : "quarantine"
  }

  const agentsRoot = roots.find((r) => r.id === "agents") ?? roots.find((r) => r.id === "config-agents")
  const sharesAgents = Boolean(agentsRoot)
  const agentsSwitchMode = agentsRoot?.switch ?? null
  const modeLabel = mode === "native" ? "Native" : mode === "mixed" ? "Native + Quarantine" : "Quarantine"

  return {
    mode,
    modeLabel,
    sharesAgents,
    agentsSwitchMode,
    detected: agent.folderFound === true,
    closed: agent.folderClosed === true,
    emptied: Boolean(agent.emptiedFolders),
    infinitary: agent.infinitary === true,
  }
}

// Prefix entity tag keys so hook, agent, MCP, and command ids never collide with skill keys in tags.json.
export const hookTagKey = (hook: HookRecord) => hook.tagKey ?? `hook:${hook.id}`
export const agentTagKey = (id: string) => `agent:${id}`
export const mcpTagKey = (id: string) => `mcp:${id}`
export const commandTagKey = (id: string) => `command:${id}`

export function hookIsOn(hook: HookRecord): boolean {
  if (hook.enforced) return true
  if (hook.sourceKind === "library") {
    return hook.approvalStatus === "allowed" || hook.approvalStatus === "still-active"
  }
  return hook.states.some((s) => s.status === "on" || s.status === "allowed" || s.status === "enforced")
}

export function hookCanDirectToggle(hook: HookRecord): boolean {
  if (hook.enforced) return false
  if (hook.sourceKind === "library") return false
  return hook.states.some((s) => s.canToggle)
}

// A hook every agent only reads, such as one in Codex's config.toml, has nothing to switch, so no switch is drawn for it.
export const hookIsReadOnly = (hook: HookRecord) =>
  !hook.enforced && hook.sourceKind !== "library" && hook.states.length > 0 && hook.states.every((s) => s.status === "read-only")

export function duplicateLabel(status: DuplicateStatus): string {
  if (status.status !== "active-duplicate" || !status.codexCopies?.length) return entityStateLabel(status.status)
  return status.codexCopies.length > 1 ? "Old Codex copies run too" : "Old Codex copy runs too"
}

// One set of words for the state of a part, shared by the Library's rows, search and each agent's line in a panel.
const ENTITY_STATES = {
  on: "On", "off-packdeck": "Off", "off-external": "Off in the agent's settings", quarantined: "Moved aside", stashed: "Moved aside", enforced: "Always on",
  "needs-yes": "Needs your yes", allowed: "Allowed", changed: "Changed since your yes", refused: "Refused", "still-active": "On without your yes", unread: APPROVAL_UNREAD, "not-loaded": "Not loaded",
  "in-profile": "On in a profile", "not-in-use": "Not in use", "profiles-unread": "Profiles not read",
  "active-duplicate": "Loads twice", "standby-duplicate": "Duplicate, on standby", "inactive-duplicate": "Another copy runs instead", "possible-duplicate": "Possible duplicate", shadowed: "Hidden by another copy", "duplicate-name": "Duplicate name", "symlink-alias": "Same folder as another", "check-incomplete": "Skill hooks unchecked", collision: "Same name as a skill",
}
export const entityStateLabel = (status: string): string => (ENTITY_STATES as Record<string, string>)[status] ?? "Read-only"

const approvalLabel = (part: { approvalStatus?: string; refused?: string | null }) => entityStateLabel(part.refused ? "refused" : part.approvalStatus ?? "needs-yes")

export function hookStatusLabel(hook: HookRecord): string {
  if (hook.enforced) return ENTITY_STATES.enforced
  if (hook.sourceKind === "library") return approvalLabel(hook)
  if (hook.stashed || hook.quarantined) return ENTITY_STATES.stashed
  const toggleable = hook.states.filter((s) => s.canToggle)
  const onCount = toggleable.filter((s) => s.status === "on").length
  if (toggleable.length > 1 && onCount > 0 && onCount < toggleable.length) return `${onCount}/${toggleable.length} on`
  if (hookIsOn(hook)) return "On"
  if (hook.states.some((s) => s.status === "not-loaded")) return ENTITY_STATES["not-loaded"]
  if (hook.states.some((s) => s.status === "off-external")) return ENTITY_STATES["off-external"]
  if (hook.states.some((s) => s.status === "read-only")) return "Read-only"
  return "Off"
}

export function agentIsOn(agent: AgentRecord): boolean {
  if (agent.sourceKind === "library") return true
  if (agent.quarantined) return false
  return agent.states.some((s) => s.status === "on")
}

export function agentCanDirectToggle(agent: AgentRecord): boolean {
  if (agent.sourceKind === "library") return false
  return agent.states.some((s) => s.canToggle)
}

export function agentStatusLabel(agent: AgentRecord): string {
  if (agent.sourceKind === "library") return "Library"
  if (agent.quarantined) return ENTITY_STATES.quarantined
  const toggleable = agent.states.filter((s) => s.canToggle)
  const onCount = toggleable.filter((s) => s.status === "on").length
  if (toggleable.length > 1 && onCount > 0 && onCount < toggleable.length) return `${onCount}/${toggleable.length} on`
  if (agentIsOn(agent)) return "On"
  if (agent.states.some((s) => s.status === "off-external")) return ENTITY_STATES["off-external"]
  if (agent.states.some((s) => s.status === "read-only")) return "Read-only"
  return "Off"
}

const DUPLICATE_RANK: Record<DuplicateStatus["status"], number> = {
  unique: 0,
  "check-incomplete": 0,
  "symlink-alias": 1,
  "inactive-duplicate": 2,
  "standby-duplicate": 3,
  "possible-duplicate": 4,
  shadowed: 5,
  "active-duplicate": 6,
}

export function firstToggleableHookHarness(hook: HookRecord, harness?: HarnessId): HarnessId | undefined {
  if (hook.enforced || hook.sourceKind === "library") return undefined
  const match = harness
    ? hook.states.find((s) => s.harness === harness && s.canToggle)
    : hook.states.find((s) => s.canToggle)
  return match?.harness
}

// Listed agents from the snapshot (or saved off record); the engine checks live readers before writing.
export function sharedHookAgents(hook: HookRecord, harness: HarnessId): HarnessId[] {
  if (hook.enforced || hook.sourceKind === "library") return []
  const state = hook.states.find((s) => s.harness === harness)
  if (!state || !state.canToggle || (state.mode !== "stash" && state.mode !== "quarantine")) return []
  const agents = [...new Set(hook.states.map((s) => s.harness))]
  return agents.every((id) => id === harness) ? [] : agents
}

export function firstToggleableAgentHarness(agent: AgentRecord, harness?: HarnessId): HarnessId | undefined {
  if (agent.sourceKind === "library") return undefined
  const match = harness
    ? agent.states.find((s) => s.harness === harness && s.canToggle)
    : agent.states.find((s) => s.canToggle)
  return match?.harness
}

const ALWAYS_BLOCKED_HOOK_ENV_RE = /^PACKDECK_JOB_/i

export function isAlwaysBlockedHookEnv(name: string): boolean {
  return ALWAYS_BLOCKED_HOOK_ENV_RE.test(name.trim())
}

function normPath(value: string): string {
  return value.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase()
}

type OverlapItem = DedupeOverlap["items"][number]

function addTo(index: Map<string, CatalogSkill[]>, key: string, skill: CatalogSkill) {
  const list = index.get(key)
  if (list) list.push(skill)
  else index.set(key, [skill])
}

// Finds the skills an overlap item stands for: an installed skill by its folder, or by its root and name; a library
// skill only for a profile's item, by its folder or skill key, or by its name when the item's id names its pack or the
// profile holds that skill or its whole pack.
function indexOverlapSkills(skills: CatalogSkill[], profiles: Profile[]): (item: OverlapItem) => Set<CatalogSkill> {
  const installedByFolder = new Map<string, CatalogSkill[]>()
  const installedByRoot = new Map<string, Map<string, CatalogSkill[]>>()
  const libraryByFolder = new Map<string, CatalogSkill[]>()
  const libraryByName = new Map<string, CatalogSkill[]>()
  for (const skill of skills) {
    const folder = normPath((skill.installed ?? skill.skill).directory ?? "")
    if (folder) addTo(skill.installed ? installedByFolder : libraryByFolder, folder, skill)
    if (!skill.installed) { addTo(libraryByName, skill.name.toLowerCase(), skill); continue }
    let names = installedByRoot.get(skill.installed.rootId)
    if (!names) installedByRoot.set(skill.installed.rootId, names = new Map())
    addTo(names, skill.name.toLowerCase(), skill)
  }
  const profilesByName = new Map(profiles.map((p) => [p.name, p]))

  return (item) => {
    const found = new Set<CatalogSkill>()
    if (item.kind !== "skill") return found
    const add = (list: CatalogSkill[] | undefined) => { for (const skill of list ?? []) found.add(skill) }
    // An item can name a skill nested in another skill's folder, so every folder above it counts as well.
    const addAtOrAbove = (index: Map<string, CatalogSkill[]>, target: string) => {
      for (let folder = normPath(target); folder; folder = folder.slice(0, Math.max(0, folder.lastIndexOf("/")))) add(index.get(folder))
    }
    const name = item.name.toLowerCase()
    addAtOrAbove(installedByFolder, item.path)
    add(installedByRoot.get(item.root)?.get(name))
    if (item.sourceKind !== "profile") return found
    addAtOrAbove(libraryByFolder, item.path)
    if (item.skillKey) addAtOrAbove(libraryByFolder, item.skillKey)
    const profile = item.profileName ? profilesByName.get(item.profileName) : undefined
    for (const skill of libraryByName.get(name) ?? []) {
      if ((item.id.startsWith("profile:") && item.id.includes(`:skill:${skill.packId}:`)) || inProfile(profile, skill.packId, skill.name)) found.add(skill)
    }
    return found
  }
}

export type SkillDuplicateStatus = DuplicateStatus & { canDeduplicate?: boolean }

// Maps each CatalogSkill.key to its highest-severity duplicate/shadow classification, invariant to overlap order.
export function buildSkillDuplicateMap(
  dedupe: Omit<DedupeReport, "harnesses"> | undefined,
  skills: CatalogSkill[],
  profiles: Profile[] = [],
): Map<string, SkillDuplicateStatus> {
  const out = new Map<string, SkillDuplicateStatus>()
  if (!dedupe) return out
  const overlaps: DedupeOverlap[] = [
    ...dedupe.activeDuplicates,
    ...dedupe.shadowed,
    ...dedupe.symlinkAliases,
  ]
  if (overlaps.length === 0) return out
  const skillsFor = indexOverlapSkills(skills, profiles)
  const acc = new Map<string, { status: DuplicateStatus["status"]; harnesses: Set<HarnessId>; details: Set<string>; canDeduplicate: boolean }>()
  for (const overlap of overlaps) {
    if (overlap.kind !== "skill") continue
    const nextRank = DUPLICATE_RANK[overlap.classification]
    const removable = Boolean(overlap.removable)
    for (const skill of new Set(overlap.items.flatMap((item) => [...skillsFor(item)]))) {
      const existing = acc.get(skill.key)
      if (!existing) {
        const details = new Set<string>()
        if (overlap.detail) details.add(overlap.detail)
        acc.set(skill.key, {
          status: overlap.classification,
          harnesses: new Set<HarnessId>([overlap.harness]),
          details,
          canDeduplicate: removable,
        })
        continue
      }
      existing.harnesses.add(overlap.harness)
      const prevRank = DUPLICATE_RANK[existing.status]
      if (nextRank > prevRank) {
        existing.status = overlap.classification
        existing.details.clear()
        if (overlap.detail) existing.details.add(overlap.detail)
        existing.canDeduplicate = removable
      } else if (nextRank === prevRank) {
        if (overlap.detail) existing.details.add(overlap.detail)
        if (removable) existing.canDeduplicate = true
      }
    }
  }
  for (const [key, entry] of acc) {
    const detail = [...entry.details].sort().join("; ")
    out.set(key, {
      status: entry.status,
      harnesses: [...entry.harnesses].sort(),
      ...(detail ? { detail } : {}),
      ...(entry.canDeduplicate ? { canDeduplicate: true } : {}),
    })
  }
  return out
}

export type DedupeSummaryCounts = {
  activeDuplicates: number
  shadowed: number
  symlinkAliases: number
  leakedFallbacks: number
  warnings: number
  actionableTotal: number
  hasIssues: boolean
}

export function dedupeIssueCounts(dedupe: Omit<DedupeReport, "harnesses"> | undefined): DedupeSummaryCounts {
  if (!dedupe) {
    return { activeDuplicates: 0, shadowed: 0, symlinkAliases: 0, leakedFallbacks: 0, warnings: 0, actionableTotal: 0, hasIssues: false }
  }
  const activeDuplicates = dedupe.activeDuplicates.length
  const shadowed = dedupe.shadowed.length
  const symlinkAliases = dedupe.symlinkAliases.length
  const leakedFallbacks = dedupe.grokFallbacks.filter((f) => f.leaked).length
  const warnings = dedupe.warnings.length
  const actionableTotal = activeDuplicates + shadowed + leakedFallbacks + warnings
  return {
    activeDuplicates,
    shadowed,
    symlinkAliases,
    leakedFallbacks,
    warnings,
    actionableTotal,
    hasIssues: actionableTotal > 0,
  }
}

const SHA256_RE = /^[0-9a-f]{64}$/

const ROOTED = /^(?:~|\$\{?\w+\}?|%\w+%|[A-Za-z]:)?[\\/]/

// The engine calls an agent's hook that has no name of its own by its event, matcher and whole command, which a row cuts
// off before the file that tells it apart. Its line says when it runs and its panel shows the exact command, so its title
// keeps the command alone, with "…/" where a long path to a file is left out. A pack's hook is "hook on" its event and
// matcher, and goes by those alone here as it does before a profile turns on.
export function hookTitle(hook: Pick<HookRecord, "id" | "name" | "event" | "matcher">): string {
  const name = hook.name ?? hook.id, when = `${hook.event}:${(hook.matcher ?? "").trim() || "*"}:`
  if (hook.event && name.startsWith(`hook on ${hook.event}`)) return name.slice("hook on ".length)
  if (!name.startsWith(when)) return name
  return name.slice(when.length).trim().replace(/"([^"]*)"|'([^']*)'|\S+/g, (part, double?: string, single?: string) => {
    const word = double ?? single ?? part, folders = word.split(/[\\/]/)
    return ROOTED.test(word) && folders.length > 2 && folders.at(-1) ? `…/${folders.at(-1)}` : part
  }) || name
}

// Library hook approval requires an exact 64-character SHA-256 hash shown to the user, and is
// refused whenever safety policy rejects the hook or the hook is already approved at that hash.
export function canApproveHook(hook: HookRecord | null | undefined, busy: boolean): boolean {
  if (!hook || busy) return false
  if (hook.sourceKind !== "library") return false
  if (hook.refused || hook.approvalStatus === "refused") return false
  if (hook.approvalStatus === "allowed" || hook.approvalStatus === "unread") return false
  return typeof hook.approvalHash === "string" && SHA256_RE.test(hook.approvalHash)
}

export function canDenyHook(hook: HookRecord | null | undefined, busy: boolean): boolean {
  if (!hook || busy) return false
  if (hook.sourceKind !== "library") return false
  return hook.approvalStatus === "allowed" || hook.approvalStatus === "changed" || hook.approvalStatus === "still-active"
}

export function canAddHookToProfile(hook: HookRecord): boolean {
  return hook.sourceKind === "library" && !hook.enforced
}

export function canAddAgentToProfile(agent: AgentRecord): boolean {
  if (agent.sourceKind === "library") return true
  if (agent.quarantined) return false
  if (agent.agentKind !== "agent" || agent.id.startsWith("codex:inline-agent:")) return false
  return agent.sourceFile.toLowerCase().endsWith(".md")
}

export type BatchHookSelection = {
  targets: Array<{ id: string; enabled: boolean; harness?: HarnessId }>
  skippedLibrary: number
  skippedEnforced: number
  skippedReadOnly: number
}

// Turning several hooks on or off never allows or switches a pack's hook, since each one needs a yes for its exact file,
// given in its own panel. It leaves out hooks a policy enforces too.
export function selectBatchHookTargets(
  hooks: HookRecord[],
  nextEnabled: boolean,
  harness?: HarnessId,
): BatchHookSelection {
  const targets: Array<{ id: string; enabled: boolean; harness?: HarnessId }> = []
  let skippedLibrary = 0
  let skippedEnforced = 0
  let skippedReadOnly = 0
  for (const hook of hooks) {
    if (hook.enforced) {
      skippedEnforced++
      continue
    }
    if (hook.sourceKind === "library") {
      skippedLibrary++
      continue
    }
    const targetHarness = firstToggleableHookHarness(hook, harness)
    if (!targetHarness) {
      skippedReadOnly++
      continue
    }
    targets.push({ id: hook.id, enabled: nextEnabled, harness: targetHarness })
  }
  return { targets, skippedLibrary, skippedEnforced, skippedReadOnly }
}

export type HookTestInputState = {
  hookId: string
  hookSha256?: string
  approvalHash?: string
  dialect?: HookDialect
  event?: string
  stdinJson?: string
  envOptIn: string[]
  cwdMode: "scratch" | "custom"
  customCwd: string
  timeoutSec?: number
  allowHttp: boolean
}

export function hookTestInputKey(input: HookTestInputState): string {
  return JSON.stringify([
    input.hookId,
    input.hookSha256 ?? "",
    input.approvalHash ?? "",
    input.dialect ?? "",
    input.event ?? "",
    input.stdinJson ?? "",
    [...new Set(input.envOptIn.map((n) => n.trim()).filter((n) => n && !isAlwaysBlockedHookEnv(n)))].sort(),
    input.cwdMode,
    input.cwdMode === "custom" ? input.customCwd.trim() : "",
    input.timeoutSec ?? null,
    input.allowHttp,
  ])
}

export type HookTestGateState = {
  input: HookTestInputState
  preview: HookTestPreview | null
  previewInputKey: string | null
  previewLoading: boolean
  running: boolean
}

export function canRunHookTest(gate: HookTestGateState): boolean {
  if (gate.running || gate.previewLoading || !gate.preview) return false
  if (!gate.preview.runnable || gate.preview.refusedReason) return false
  if (!gate.preview.stdinValidJson) return false
  if (typeof gate.preview.previewHash !== "string" || !SHA256_RE.test(gate.preview.previewHash)) return false
  if (gate.previewInputKey !== hookTestInputKey(gate.input)) return false
  if (gate.input.cwdMode === "custom" && !gate.input.customCwd.trim()) return false
  return true
}

export function buildHookTestRequest(gate: HookTestGateState, runId: string) {
  if (!canRunHookTest(gate) || !gate.preview) return null
  const { input, preview } = gate
  return {
    id: input.hookId,
    runId,
    previewHash: preview.previewHash,
    dialect: preview.dialect,
    event: preview.event,
    stdinJson: input.stdinJson ?? preview.stdinJson,
    envOptIn: [...new Set(input.envOptIn.map((n) => n.trim()).filter((n) => n && !isAlwaysBlockedHookEnv(n)))].sort(),
    ...(input.cwdMode === "custom" ? { cwd: input.customCwd.trim() } : {}),
    ...(input.timeoutSec !== undefined ? { timeoutSec: input.timeoutSec } : {}),
    allowHttp: input.allowHttp,
  }
}

export const DIALECT_LABELS: Record<HookDialect, string> = {
  claude: "Claude Code",
  grok: agentName("grok"),
  antigravity: "Antigravity",
  codex: "Codex",
  cursor: agentName("cursor"),
  copilot: "GitHub Copilot CLI",
}

export const HOOK_TIMEOUT_PRESETS = [1, 3, 5, 15, 30, 60, 120, 300, 600] as const

export function formatTimeoutLabel(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "0s"
  return ms < 1000 ? `${Math.round(ms)}ms` : `${Number((ms / 1000).toFixed(3))}s`
}

export function timeoutPresetOptions(maxMs: number): number[] {
  return HOOK_TIMEOUT_PRESETS.filter((sec) => sec * 1000 <= maxMs)
}

// A server as one agent has it, or the whole record for "all". A copy one agent loads keeps a library server still active
// for that agent alone. effectiveActive is also true for another agent's copy, so any other agent answers from the profiles.
export function mcpForAgent(mcp: McpServerRecord, harness: string): McpServerRecord {
  const own = mcp.sourceKind === "library" ? mcp.states.find((s) => s.harness === harness)?.status : undefined
  if (own === undefined || own === mcp.approvalStatus) return mcp
  return { ...mcp, approvalStatus: own as McpServerRecord["approvalStatus"], effectiveActive: Boolean(mcp.activeInProfiles?.length) }
}

export function mcpIsOn(mcp: McpServerRecord): boolean {
  if (mcp.sourceKind === "library") {
    return mcp.approvalStatus === "allowed" || mcp.approvalStatus === "still-active"
  }
  return Boolean(mcp.enabled) && !mcp.stashed
}

export function mcpCanDirectToggle(mcp: McpServerRecord): boolean {
  if (mcp.sourceKind === "library") return false
  if (mcp.readOnlyReason) return false
  return mcp.states.some((s) => s.canToggle)
}

export function mcpStatusLabel(mcp: McpServerRecord): string {
  if (mcp.sourceKind === "library") return approvalLabel(mcp)
  if (mcp.stashed) return ENTITY_STATES.stashed
  if (mcp.readOnlyReason) return mcp.enabled ? "On (read-only)" : "Off (read-only)"
  return mcp.enabled ? "On" : "Off"
}

export function canApproveMcp(mcp: McpServerRecord, busy: boolean): boolean {
  if (busy) return false
  if (mcp.sourceKind !== "library") return false
  if (mcp.refused || mcp.approvalStatus === "refused") return false
  if (!mcp.approvalHash || !/^[0-9a-f]{64}$/.test(mcp.approvalHash)) return false
  return mcp.approvalStatus === "needs-yes" || mcp.approvalStatus === "changed" || mcp.approvalStatus === "still-active"
}

export function canDenyMcp(mcp: McpServerRecord, busy: boolean): boolean {
  if (busy) return false
  if (mcp.sourceKind !== "library") return false
  return mcp.approvalStatus === "allowed" || mcp.approvalStatus === "changed" || mcp.approvalStatus === "still-active"
}

export function canAddMcpToProfile(mcp: McpServerRecord, profile: Profile | undefined): boolean {
  if (!profile || mcp.sourceKind !== "library" || mcp.declaredIn) return false
  return !profile.members.some((m) => m.kind === "mcp" && (m.memberId ? m.memberId === mcp.id : m.packId === mcp.packId && m.memberName === mcp.name))
}

export function commandIsOn(cmd: SlashCommandRecord, harness = "all"): boolean {
  if (cmd.sourceKind === "library") return Boolean(cmd.activeHarnesses?.some((id) => harness === "all" || id === harness))
  return !cmd.quarantined
}

// For commands, a shared name alone says nothing about which copy an agent loads.
export const commandDuplicateState = (cmd: SlashCommandRecord) => cmd.duplicateStatus.status === "shadowed" ? "duplicate-name" : cmd.duplicateStatus.status

export function verifiedCommandAgents(cmd: SlashCommandRecord): string {
  return cmd.activeHarnesses?.map((id) => id === "codex" ? "Codex as a skill" : agentName(id)).join(", ") ?? ""
}

export function commandCanDirectToggle(cmd: SlashCommandRecord): boolean {
  if (cmd.sourceKind !== "installed") return false
  return cmd.states.some((s) => s.canToggle)
}

export function commandStatusLabel(cmd: SlashCommandRecord): string {
  if (cmd.sourceKind === "library") return "Pack"
  return cmd.quarantined ? ENTITY_STATES.quarantined : "On"
}

export function commandReadOnlyLabel(cmd: SlashCommandRecord): string {
  if (cmd.sourceKind === "library") return "Pack"
  if (cmd.states.some((s) => s.detail?.startsWith("Conflict:"))) return "Conflict"
  if (cmd.states.some((s) => s.detail?.startsWith("Cannot verify restore route:"))) return "Unverified"
  return "Read-only"
}

// What search says after whether a part is on. An allowed tool server still starts only while a profile that is on holds
// it, and a command that was moved aside can still be on through a profile's copy.
const furtherStates = (part: McpServerRecord | SlashCommandRecord): string[] => [
  "transport" in part
    ? part.sourceKind !== "library" || part.refused || part.approvalStatus !== "allowed" ? "" : part.effectiveActive ? "in-profile" : part.profilesUnread ? "profiles-unread" : "not-in-use"
    : part.quarantined && part.activeInProfiles?.length ? "in-profile" : "",
  part.duplicateStatus.status === "unique" ? "" : "transport" in part ? part.duplicateStatus.status : commandDuplicateState(part),
  "skillCollision" in part && part.skillCollision ? "collision" : "",
].filter(Boolean)
export const furtherStateLabels = (part: McpServerRecord | SlashCommandRecord): string[] => furtherStates(part).map(entityStateLabel)

const FORMER_WORDS: Record<string, string> = {
  "needs-yes": "needs approval", allowed: "approved", changed: "changed re-approve", "still-active": "still active", stashed: "stashed", quarantined: "quarantined",
  "in-profile": "active in profile", "not-in-use": "inactive",
  "active-duplicate": "duplicate", shadowed: "duplicate name", "symlink-alias": "duplicate symlink alias", collision: "collides with skill",
}
// What a tool server's or command's state was called before, so a search by those words still finds it.
export function formerStateWords(part: McpServerRecord | SlashCommandRecord): string {
  const first = "transport" in part
    ? part.sourceKind === "library" ? part.approvalStatus ?? "needs-yes" : part.stashed ? "stashed" : ""
    : part.quarantined ? "quarantined" : ""
  return [first, ...furtherStates(part)].map((state) => FORMER_WORDS[state]).filter(Boolean).join(" ")
}

export function canAddCommandToProfile(cmd: SlashCommandRecord, profile: Profile | undefined): boolean {
  if (!profile) return false
  if (cmd.sourceKind === "installed" && cmd.quarantined) return false
  return !profile.members.some((m) => m.kind === "command" && (m.memberId ? m.memberId === cmd.id : m.packId === cmd.packId && m.memberName === cmd.name))
}

// A folder no agent Packdeck found reads has nothing to switch off; one Packdeck moved can still be put back, which needs
// no agent. Every view of an installed skill asks these, so they all offer the same action.
export const readerless = (item: Pick<InstalledSkill, "states">) => !item.states.length
export const NO_READER_NOTE = "No agent found on this computer reads this folder."
export const restorable = (item: Pick<InstalledSkill, "states" | "quarantined">) => readerless(item) && item.quarantined

// Whether an installed skill counts as on for its switches in the list and in its panel, and for its folder's switch. An
// agent no switch reaches counts only when that is every agent: counted beside the others, it would hold a switch on that
// has nothing left to switch off.
export const installedOn = (item: Pick<InstalledSkill, "states" | "quarantined">) => {
  if (readerless(item)) return !item.quarantined
  const toggleable = item.states.filter((s) => s.canToggle)
  return toggleable.length > 0
    ? toggleable.some((s) => s.status === "on" || s.status === "custom-external")
    : item.states.some((s) => s.status === "on")
}

// Why no switch reaches an installed skill, one line for each reason, naming its agents when the reasons differ. Empty
// for a skill with a switch to press, which includes one that only a link to another skill keeps in place.
export function lockReasons(item: Pick<InstalledSkill, "states">, labels: Record<string, string>): string[] {
  if (item.states.some((s) => s.canToggle) || keptByLink(item)) return []
  const agents = new Map<string, string[]>()
  for (const s of item.states) {
    const reason = s.detail ?? "Read-only"
    agents.set(reason, [...(agents.get(reason) ?? []), labels[s.harness] ?? s.harness])
  }
  return [...agents].map(([reason, names]) => agents.size > 1 ? `${names.join(", ")}: ${reason}` : reason)
}

export function omissionFor(profile: Profile, skill: Skill) {
  return profile.on ? profile.leftOut?.find((row) => row.packId === skill.packId && row.name === skill.name && row.directory === skill.directory) : undefined
}

export function omissionLabel(row: SkillOmission & { profile: string }) {
  const agents = row.missing.map(agentName).join(", ").replace(/, ([^,]+)$/, " and $1")
  return `Left out of ${row.profile}’s copy${row.all ? "" : ` for ${agents}`}`
}

export function omissionReason(omission: SkillOmission) {
  if (omission.reason === "same-name") return "Another skill has this name. Rename one to load both."
  const what = omission.reason === "front-matter" ? "the front matter in SKILL.md" : "SKILL.md"
  return `Packdeck couldn’t read ${what}. The next skill or profile switch tries again.`
}

// The library switch is permission to include a skill, not evidence that any profile supplied it.
export function profileActivity(profiles: Profile[], skill: Skill) {
  let activeInProfile = false
  const omissions: (SkillOmission & { profile: string })[] = []
  let missingFor: string[] | undefined
  for (const profile of profiles) {
    if (!profile.on || !inProfile(profile, skill.packId, skill.name, skill.relativePath)) continue
    const omission = omissionFor(profile, skill)
    if (omission) omissions.push({ ...omission, profile: profile.name })
    if (!omission?.all) activeInProfile = true
    const missing = omission?.missing ?? []
    missingFor = missingFor ? missingFor.filter((agent) => missing.includes(agent)) : missing
  }
  return { activeInProfile, ...(omissions.length ? { omissions, missingFor } : {}) }
}

export function packSwitchState(
  p: Pack,
  installed: InstalledSkill[],
  enabled: (pack: string, name: string, harness?: HarnessId, relativePath?: string) => boolean,
  profiles: Profile[] = [],
): { total: number; onCount: number; activeCount: number; leftOut?: number; systemCount: number; checked: boolean; statusText: string } {
  if (p.id.startsWith("installed:")) {
    const items = installed.filter((item) => item.packId === p.id)
    if (items.length > 0) {
      const toggleable = items.filter((item) => !item.system && (item.states.some((s) => s.canToggle) || restorable(item)))
      const onCount = toggleable.filter((item) => installedOn(item)).length
      const systemCount = items.filter((item) => item.system).length
      const total = toggleable.length
      return {
        total,
        onCount,
        activeCount: onCount,
        systemCount,
        checked: onCount > 0,
        statusText: total === 0 ? "" : onCount === 0 ? "Off" : `${onCount}/${total} on`,
      }
    }
  }
  if (p.libraryOnly) return { total: 0, onCount: 0, activeCount: 0, systemCount: 0, checked: false, statusText: "" }
  const toggleable = p.skills.filter((s) => !s.system)
  const onSkills = toggleable.filter((s) => enabled(p.id, s.name, undefined, s.relativePath))
  const onCount = onSkills.length
  let activeCount = 0, leftOut = 0
  for (const skill of onSkills) {
    const activity = profileActivity(profiles, skill)
    if (activity.activeInProfile) activeCount++
    else if (activity.omissions) leftOut++
  }
  const total = toggleable.length
  const statusText = total === 0
    ? ""
    : onCount === 0
      ? "Excluded"
      : activeCount > 0 && activeCount === onCount
        ? `${activeCount}/${total} active in profile`
        : activeCount > 0
          ? `${activeCount} active · ${onCount}/${total} in library`
          : `${onCount}/${total} in library`
  return {
    total,
    onCount,
    activeCount,
    systemCount: p.skills.length - total,
    checked: onCount > 0,
    ...(leftOut ? { leftOut } : {}),
    statusText: leftOut ? `${statusText} · ${leftOut} left out` : statusText,
  }
}

export function librarySkillText({ isOn, activeInProfile, missingFor }: Pick<CatalogSkill, "isOn" | "activeInProfile" | "missingFor">) {
  if (!isOn) return "Excluded"
  if (missingFor?.length) return activeInProfile ? "Partly active" : "Left out"
  return activeInProfile ? "Active in profile" : "In library"
}

// Library rows and the Command Palette show the same words for the same switch.
export function skillSwitchText(item: Pick<CatalogSkill, "installed" | "states" | "canToggle" | "isOn" | "activeInProfile" | "missingFor">) {
  if (item.installed && readerless(item)) return item.isOn ? "No agent" : "Off"
  if (!item.canToggle) return "Locked"
  if (!item.installed && item.isOn && item.missingFor?.length) return librarySkillText(item)
  const toggleable = item.states.filter((s) => s.canToggle)
  const on = toggleable.filter((s) => s.status === "on" || s.status === "custom-external").length
  if (on > 0 && on < toggleable.length) return `${on}/${toggleable.length} on`
  if (!item.installed) return librarySkillText(item)
  return item.isOn ? "On" : "Off"
}

export const movesSharedFolder = (state: HarnessSkillState) =>
  state.status === "on" && state.mode === "quarantine" && Boolean(state.detail?.startsWith("Moves shared folder"))
// Switching off moves a shared folder away and switching on moves it back, for every agent that reads it.
export const switchesSharedFolder = (state: HarnessSkillState) =>
  movesSharedFolder(state) || ((state.status === "quarantined" || state.status === "on-elsewhere") && Boolean(state.detail?.endsWith("(shared folder)")))

// A skill's row names an agent only when that agent does not do what the skill's one switch shows, since the switches
// for each agent are in the skill's panel. "Locked" already covers a skill no switch reaches.
export function followsSwitch(item: Pick<CatalogSkill, "isOn" | "canToggle" | "kept">, state: HarnessSkillState) {
  if (item.kept.includes(state.harness)) return false
  if (item.isOn) return state.status === "on"
  return state.status === "off-packdeck" || state.status === "quarantined" || (!item.canToggle && state.status === "read-only")
}

// Whether a linked folder an installed skill lies in, a closed folder inside its own folder, or linked from there, or a
// link in it to another skill keeps it on for this agent, or for any without one: the agent is switched off only by moving
// the skill's folder.
export const keptInPlace = (item: Pick<InstalledSkill, "states" | "unopenedInside" | "linkedParent">, harness?: HarnessId) =>
  item.states.some((s) => (item.linkedParent || item.unopenedInside || s.offAnyway) && s.status === "on" && !s.canToggle && (!harness || s.harness === harness))

// The state that says what switching this skill off does, when a link to another skill is all that keeps it on for this
// agent, or for every one without it. The person sees that first; an agent whose own setting switches it needs no warning.
export const keptByLink = (item: Pick<InstalledSkill, "states">, harness?: HarnessId | "all") => {
  const asked = item.states.filter((s) => !harness || harness === "all" || s.harness === harness)
  return asked.some((s) => s.canToggle) ? undefined : asked.find((s) => s.offAnyway)
}

// An empty type gets no button, except Hooks, which VISION.md keeps visible, the type already on screen, which the
// command palette can open while it is empty, and one that could not be read, whose notice shows only inside it. A null
// count is a type whose number is not known.
export const hubTabShown = (id: HubTab, entries: number | null, open: HubTab, failed: boolean) =>
  id === "skills" || id === "hooks" || id === open || failed || entries !== 0

const TAB_PART_KIND: Partial<Record<HubTab, UnreadPackFile["kinds"][number]>> = {
  hooks: "hook",
  agents: "agent",
  mcp: "server",
  commands: "command",
}

// Library pack files or folders that could not be read and may hide items belonging to this catalog tab.
export function unreadPackFilesForTab(files: readonly UnreadPackFile[] | undefined, tab: HubTab): UnreadPackFile[] {
  const kind = TAB_PART_KIND[tab]
  if (!kind || !files?.length) return []
  return files.filter((item) => item.kinds.includes(kind))
}

export function unreadPackTitle(files: readonly UnreadPackFile[]): string {
  const folders = files.filter((item) => item.is === "folder" || item.is === "part-folder").length
  if (folders === files.length) return `${count(folders, "pack folder")} could not be opened`
  return `${folders === 0 ? count(files.length, "pack file") : count(files.length, "pack file or folder", "pack files or folders")} could not be read`
}

export const isUpdatablePack = (pack: Pick<Pack, "id" | "manifestHome" | "builtWithAi" | "source" | "refresh">): boolean =>
  !pack.id.startsWith("installed:") &&
  !pack.manifestHome &&
  !pack.builtWithAi &&
  pack.source !== "built into Packdeck" &&
  pack.refresh?.kind !== "parser"

export type ContentsCounts = {
  skills: number
  hooks: number
  agents: number
  mcp: number
  commands: number
  needsApproval: number
  refused: number
  total: number
}

// Counts pack or profile contents without double-counting items present in both packdeck.parts and snapshot arrays.
export function summarizeContents(input: {
  skills: number
  hooks: Array<Pick<HookRecord, "id" | "sourceKind" | "approvalStatus" | "refused">>
  agents: number
  mcpServers: Array<Pick<McpServerRecord, "id" | "sourceKind" | "approvalStatus" | "refused">>
  commands: number
  parts?: PartItem[]
}): ContentsCounts {
  const needsIds = new Set<string>()
  const refusedIds = new Set<string>()

  const track = (id: string | undefined, status: string | undefined, refused: string | null | undefined) => {
    if (!id) return
    if (refused || status === "refused") {
      refusedIds.add(id)
    } else if (status === "needs-yes" || status === "changed") {
      needsIds.add(id)
    }
  }

  for (const h of input.hooks) {
    if (h.sourceKind === "library") track(h.id, h.approvalStatus, h.refused)
  }
  for (const m of input.mcpServers) {
    if (m.sourceKind === "library") track(m.id, m.approvalStatus, m.refused)
  }
  for (const p of input.parts ?? []) {
    if (p.kind === "hook" || p.kind === "server") track(p.id, p.status, p.refused)
  }

  const hooksCount = input.hooks.length
  const mcpCount = input.mcpServers.length
  return {
    skills: input.skills,
    hooks: hooksCount,
    agents: input.agents,
    mcp: mcpCount,
    commands: input.commands,
    needsApproval: needsIds.size,
    refused: refusedIds.size,
    total: input.skills + hooksCount + input.agents + mcpCount + input.commands,
  }
}

export const SAVED_COPY_PACK_ID = "saved-copy"

// The desktop app has what Claude Code's saved copy of a profile holds, whatever its folders and Packdeck's switches say,
// so it is never shown as off for such a skill.
export function withSavedCopies<T extends Omit<CatalogSkill, "signature" | "searchText">>(item: T, copies: SavedCopy[]): T {
  const desktop: HarnessId = "cursor"
  const held = copies.filter((copy) => copyHoldsFolders(copy.skills, copy.names, item.name))
  if (!held.length) return item
  const names = held.map((copy) => copy.profile)
  const through = `through the ${wordList(names)} ${names.length === 1 ? "profile" : "profiles"}`
  const own = item.states.find((s) => s.harness === desktop)
  // A folder that still gives the skill keeps its own line and switch.
  const folder = own && (own.status === "on" || own.status === "custom-external" || own.status === "on-elsewhere") ? own : undefined
  const state: HarnessSkillState = folder ?? { harness: desktop, status: "on", detail: `On ${through}`, canToggle: false, mode: "config" }
  // A row that reads as off says that the desktop app still has the skill.
  const reads = item.isOn && (Boolean(item.installed) || Boolean(item.activeInProfile))
  return {
    ...item,
    states: own ? item.states.map((s) => s === own ? state : s) : [...item.states, state],
    harnesses: item.harnesses.includes(desktop) ? item.harnesses : [...item.harnesses, desktop],
    kept: !reads && !item.kept.includes(desktop) ? [...item.kept, desktop] : item.kept,
    saved: {
      through,
      only: !folder,
      refresh: held.filter((copy) => copyHoldsFolders(copy.behind, copy.names, item.name)).map((copy) => ({ profile: copy.profile, commands: copy.refresh })),
    },
  }
}

// Skills still loaded by the desktop app from an enabled Claude Code saved copy after their pack or installed folder
// is gone, so they stay visible in the Library with their renew commands until the copy is renewed.
export function savedOnlySkills(
  existing: ReadonlyArray<Pick<CatalogSkill, "name">>,
  copies: SavedCopy[],
): Array<Omit<CatalogSkill, "signature" | "searchText">> {
  if (!copies.length) return []
  const byKey = new Map<string, { name: string; folder: string }>()
  for (const copy of copies) {
    for (const folder of copy.skills) {
      const declared = copy.names?.[folder]
      const matched = existing.some((item) =>
        holdsSkill([folder], item.name) || (declared !== undefined && item.name.toLowerCase() === declared.toLowerCase()),
      )
      if (matched) continue
      const key = skillNameKey(declared ?? folder)
      const prev = byKey.get(key)
      if (!prev || (declared && prev.name === prev.folder)) byKey.set(key, { name: declared ?? folder, folder })
    }
  }
  const pack = { id: SAVED_COPY_PACK_ID, author: "Claude Code", source: "Claude Code saved profile copies", skills: [] }
  return [...byKey.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, { name, folder }]) => {
      const plain: Omit<CatalogSkill, "signature" | "searchText"> = {
        key: `${SAVED_COPY_PACK_ID}:${key}`,
        name,
        packId: SAVED_COPY_PACK_ID,
        packTitle: "Claude Code saved copies",
        folderName: folder,
        sourceKind: "saved-copy",
        sourceLabel: "Saved copy",
        sourceHarness: "cursor",
        compactPath: "Claude Code saved copy",
        harnesses: [],
        states: [],
        system: false,
        quarantined: false,
        isSymlink: false,
        canToggle: false,
        isOn: false,
        hasExternalOff: false,
        tags: [],
        copies: 1,
        reach: [],
        kept: [],
        savedOnly: true,
        pack,
        skill: { name, packId: SAVED_COPY_PACK_ID, folderName: folder },
      }
      const held = withSavedCopies(plain, copies)
      return { ...held, compactPath: held.saved ? `On ${held.saved.through}` : held.compactPath }
    })
}
