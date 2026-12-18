// Pure helpers shared by the unified Skills | Hooks | Agents hub, Sidebar, Settings,
// Dedupe banner, and Inspector safety gates. Kept side-effect free so bounded checks can exercise
// every state combination directly.

import type { AgentIdentity } from "@/components/harness-icons"
import type { DedupeOverlap, DedupeReport } from "../../../src/dedupe"
import type { HookDialect, HookTestPreview } from "../../../src/hook-runner"
import type { AgentRecord, DuplicateStatus, HarnessId, HookRecord } from "../../../src/types"
import type { CatalogSkill, Member, Profile } from "./model"

export const isSkillMember = (m: Member) => !m.kind || m.kind === "skill"
export const isWholePackMember = (m: Member) => isSkillMember(m) && !m.skillName
export const inProfile = (profile: Profile | undefined, pack: string, skill: string) =>
  Boolean(profile?.members.some((m) => isSkillMember(m) && m.packId === pack && (!m.skillName || m.skillName === skill)))

export type HarnessSwitchMode = "native" | "mixed" | "quarantine"

export type HarnessCapabilitySummary = {
  mode: HarnessSwitchMode
  modeLabel: string
  sharesAgents: boolean
  agentsSwitchMode: "settings" | "folders" | null
  detected: boolean
  infinitary: boolean
}

export function harnessCapabilities(agent: Pick<AgentIdentity, "roots" | "profile" | "restore" | "folderFound" | "infinitary">): HarnessCapabilitySummary {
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
    infinitary: agent.infinitary === true,
  }
}

// Prefix entity tag keys so hook and agent ids never collide with skill keys in tags.json.
export const hookTagKey = (id: string) => `hook:${id}`
export const agentTagKey = (id: string) => `agent:${id}`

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

export function hookStatusLabel(hook: HookRecord): string {
  if (hook.enforced) return "Enforced"
  if (hook.sourceKind === "library") {
    if (hook.refused || hook.approvalStatus === "refused") return "Refused"
    if (hook.approvalStatus === "allowed") return "Approved"
    if (hook.approvalStatus === "changed") return "Changed"
    if (hook.approvalStatus === "still-active") return "Still active"
    return "Needs approval"
  }
  if (hook.stashed) return "Stashed"
  if (hook.quarantined) return "Quarantined"
  const toggleable = hook.states.filter((s) => s.canToggle)
  const onCount = toggleable.filter((s) => s.status === "on").length
  if (toggleable.length > 1 && onCount > 0 && onCount < toggleable.length) return `${onCount}/${toggleable.length} on`
  if (hookIsOn(hook)) return "On"
  if (hook.states.some((s) => s.status === "off-external")) return "External off"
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
  if (agent.quarantined) return "Quarantined"
  const toggleable = agent.states.filter((s) => s.canToggle)
  const onCount = toggleable.filter((s) => s.status === "on").length
  if (toggleable.length > 1 && onCount > 0 && onCount < toggleable.length) return `${onCount}/${toggleable.length} on`
  if (agentIsOn(agent)) return "On"
  if (agent.states.some((s) => s.status === "off-external")) return "External off"
  return "Off"
}

export function entityStateLabel(status: string): string {
  switch (status) {
    case "on": return "On"
    case "off-packdeck": return "Off (Packdeck)"
    case "off-external": return "External off"
    case "quarantined": return "Quarantined"
    case "stashed": return "Stashed"
    case "enforced": return "Enforced by policy"
    case "needs-yes": return "Needs approval"
    case "allowed": return "Approved"
    case "changed": return "Changed (re-approve)"
    case "refused": return "Refused"
    case "still-active": return "Still active"
    default: return "Read-only"
  }
}

const DUPLICATE_RANK: Record<DuplicateStatus["status"], number> = {
  unique: 0,
  "symlink-alias": 1,
  shadowed: 2,
  "active-duplicate": 3,
}

export function firstToggleableHookHarness(hook: HookRecord, harness?: HarnessId): HarnessId | undefined {
  if (hook.enforced || hook.sourceKind === "library") return undefined
  const match = harness
    ? hook.states.find((s) => s.harness === harness && s.canToggle)
    : hook.states.find((s) => s.canToggle)
  return match?.harness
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

function skillMatchesOverlapItem(
  skill: CatalogSkill,
  item: DedupeOverlap["items"][number],
  profilesByName: Map<string, Profile>,
): boolean {
  if (item.kind !== "skill") return false
  if (skill.installed) {
    const skillDir = normPath(skill.installed.directory)
    const itemPath = normPath(item.path)
    if (skillDir && itemPath && (itemPath === skillDir || itemPath.startsWith(`${skillDir}/`))) return true
    if (item.root === skill.installed.rootId && item.name.toLowerCase() === skill.name.toLowerCase()) return true
    return false
  }
  if (item.sourceKind !== "profile") return false
  const skillDir = skill.skill.directory ? normPath(skill.skill.directory) : ""
  if (skillDir) {
    const itemPath = normPath(item.path)
    const itemSkillKey = item.skillKey ? normPath(item.skillKey) : ""
    if ((itemPath && (itemPath === skillDir || itemPath.startsWith(`${skillDir}/`)))
      || (itemSkillKey && (itemSkillKey === skillDir || itemSkillKey.startsWith(`${skillDir}/`)))) {
      return true
    }
  }
  if (item.name.toLowerCase() !== skill.name.toLowerCase()) return false
  if (item.id.startsWith("profile:") && item.id.includes(`:skill:${skill.packId}:`)) return true
  if (item.profileName) {
    const profile = profilesByName.get(item.profileName)
    if (profile && inProfile(profile, skill.packId, skill.name)) return true
  }
  return false
}

// Maps each CatalogSkill.key to its highest-severity duplicate/shadow classification, invariant to overlap order.
export function buildSkillDuplicateMap(
  dedupe: DedupeReport | undefined,
  skills: CatalogSkill[],
  profiles: Profile[] = [],
): Map<string, DuplicateStatus> {
  const out = new Map<string, DuplicateStatus>()
  if (!dedupe) return out
  const overlaps: DedupeOverlap[] = [
    ...dedupe.activeDuplicates,
    ...dedupe.shadowed,
    ...dedupe.symlinkAliases,
  ]
  if (overlaps.length === 0) return out
  const profilesByName = new Map(profiles.map((p) => [p.name, p]))
  const acc = new Map<string, { status: DuplicateStatus["status"]; harnesses: Set<HarnessId>; details: Set<string> }>()
  for (const overlap of overlaps) {
    if (overlap.kind !== "skill") continue
    const nextRank = DUPLICATE_RANK[overlap.classification]
    for (const skill of skills) {
      if (!overlap.items.some((item) => skillMatchesOverlapItem(skill, item, profilesByName))) continue
      const existing = acc.get(skill.key)
      if (!existing) {
        const details = new Set<string>()
        if (overlap.detail) details.add(overlap.detail)
        acc.set(skill.key, {
          status: overlap.classification,
          harnesses: new Set<HarnessId>([overlap.harness]),
          details,
        })
        continue
      }
      existing.harnesses.add(overlap.harness)
      const prevRank = DUPLICATE_RANK[existing.status]
      if (nextRank > prevRank) {
        existing.status = overlap.classification
        existing.details.clear()
        if (overlap.detail) existing.details.add(overlap.detail)
      } else if (nextRank === prevRank && overlap.detail) {
        existing.details.add(overlap.detail)
      }
    }
  }
  for (const [key, entry] of acc) {
    const detail = [...entry.details].sort().join("; ")
    out.set(key, {
      status: entry.status,
      harnesses: [...entry.harnesses].sort(),
      ...(detail ? { detail } : {}),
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

export function dedupeIssueCounts(dedupe: DedupeReport | undefined): DedupeSummaryCounts {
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

// Library hook approval requires an exact 64-character SHA-256 hash shown to the user, and is
// refused whenever safety policy rejects the hook or the hook is already approved at that hash.
export function canApproveHook(hook: HookRecord | null | undefined, busy: boolean): boolean {
  if (!hook || busy) return false
  if (hook.sourceKind !== "library") return false
  if (hook.refused || hook.approvalStatus === "refused") return false
  if (hook.approvalStatus === "allowed") return false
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

// Batch Enable/Disable never silently approves or toggles library hooks (each requires explicit
// per-hook SHA-256 review in Overview) and never attempts to toggle policy-enforced hooks.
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
  timeoutSec: number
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
    input.timeoutSec,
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
    timeoutSec: input.timeoutSec,
    allowHttp: input.allowHttp,
  }
}

export const DIALECT_LABELS: Record<HookDialect, string> = {
  claude: "Claude Code",
  grok: "Grok Build",
  antigravity: "Antigravity",
  codex: "Codex",
  cursor: "Cursor",
  copilot: "GitHub Copilot CLI",
}
