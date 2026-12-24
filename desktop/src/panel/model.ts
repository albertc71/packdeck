// What the panel reads from the engine's snapshot, and the wording rules shared by its screens.

import type { BuiltinPackStatus } from "../../../src/builtin-pack-contract"
import type { CliShimStatus } from "../cli-shim"
import type { ReachCard, skillDetails } from "../../../src/checks"
import type { CrewBadge, CrewSource, CrewState } from "../../../src/crew-reader-contract"
import type { DedupeReport } from "../../../src/dedupe"
import type { HealthReport } from "../../../src/health"
import type { HookDialect, HookTestPreview, HookTestResult } from "../../../src/hook-runner"
import type { HookLeftOut, HookSharedReaders } from "../../../src/hooks"
import type { TerminalTestTarget } from "../../../src/terminal-command"
import type { AgentRecord, AntigravityHookFileRejection, DuplicateStatus, GrokDedupeMode, HookRecord, KeptByPlugin, McpDriftRecord, McpServerRecord, McpTransportKind, ProfileMemberKind, SavedCopy, SkillDriftRecord, SlashCommandRecord, SnapshotDrift, UnopenedFolder, UnreadPackFile } from "../../../src/types"
import type { Reached, SwitchIndex } from "./skill-switches"
import { HARNESSES, oldAgentNames } from "../../../src/harness-registry"
import { harnessIconKeyFromPackId, type AgentIdentity, type HarnessIconKey } from "@/components/harness-icons"

import { agentList, count, followsSwitch, HARNESS_LABELS, hubTabShown, inProfile, installedOn, isSkillMember, isWholePackMember, keptByLink, keptInPlace, lockReasons, NO_READER_NOTE, packSwitchState, profileActivity, readerless, restorable, SAVED_COPY_PACK_ID, savedOnlySkills, skillSwitchText, unreadPackFilesForTab, unreadPackTitle, withSavedCopies, wordList } from "./hub-shared"
export { agentList, followsSwitch, HARNESS_LABELS, hubTabShown, inProfile, installedOn, isSkillMember, isWholePackMember, keptByLink, keptInPlace, lockReasons, NO_READER_NOTE, packSwitchState, readerless, restorable, SAVED_COPY_PACK_ID, skillSwitchText, unreadPackFilesForTab, unreadPackTitle, wordList }
export type { AgentRecord, DedupeReport, DuplicateStatus, GrokDedupeMode, HealthReport, HookDialect, HookLeftOut, HookRecord, HookSharedReaders, HookTestPreview, HookTestResult, McpDriftRecord, McpServerRecord, McpTransportKind, ProfileMemberKind, SkillDriftRecord, SlashCommandRecord, SnapshotDrift, TerminalTestTarget, UnreadPackFile }
export type HookSourceRead = { hook: HookRecord; content: string; scriptPath?: string; scriptContent?: string; reach?: ReachCard }
export type AgentSourceRead = { agent: AgentRecord; content: string; frontmatter?: Record<string, unknown>; body: string }
export type McpSourceRead = { mcp: McpServerRecord & { reach?: ReachCard }; content: string }
export type SkillDetails = ReturnType<typeof skillDetails>
export type CommandSourceRead = { command: SlashCommandRecord; content: string }
export type PartItem = {
  id?: string
  kind: "hook" | "server" | "command" | "agent" | "unknown" | "kept"
  packId?: string
  root?: string
  label?: string
  name?: string
  file?: string
  config?: string
  command?: string
  host?: string
  files?: string[]
  hash?: string
  declined?: true
  status?: "needs-yes" | "unread" | "allowed" | "changed" | "refused" | "still-active" | "kept"
  refused?: string
  activeIn?: string[]
  oldCopies?: string[]
  keptIn?: string[]
  nativePlugins?: Array<{ agent: string; pluginId: string }>
  writes?: Record<string, Record<string, unknown>>
  loadedBy?: string[]
  notWritten?: string
  leftOut?: string[]
}

export type HarnessId = string
export type HarnessSkillStateKind = "on" | "off-packdeck" | "off-external" | "custom-external" | "quarantined" | "on-elsewhere" | "read-only"
export type HarnessSkillState = {
  harness: HarnessId
  status: HarnessSkillStateKind
  knownOff?: true
  detail?: string
  canToggle: boolean
  mode?: "config" | "quarantine"
  offAnyway?: string
}
export type InstalledSkill = {
  key: string
  packId: string
  rootId: string
  relativePath: string
  folderName: string
  name: string
  author: string
  directory: string
  isSymlink?: boolean
  symlinkTarget?: string
  system?: boolean
  harnesses: HarnessId[]
  states: HarnessSkillState[]
  quarantined: boolean
  linkedBy?: string[]
  unreadable?: string
  unopenedInside?: UnopenedFolder[]
  linkedParent?: string
}
export const skillFile = (skill: Pick<InstalledSkill, "directory">) =>
  `${skill.directory}${skill.directory.includes("\\") ? "\\" : "/"}SKILL.md`
export type CustomSkillRoot = { id: string; path: string }

export type Skill = { studioKey?: string; name: string; packId: string; directory?: string; relativePath?: string; folderName?: string; system?: boolean; isSymlink?: boolean }
export type Pack = {
  agent?: AgentIdentity
  sourceHarness?: HarnessIconKey
  id: string; author: string; source: string; commit?: string; version?: string; libraryOnly?: boolean; disabledOnSave?: string[]; skills: Skill[]
  refresh?: { kind: "add" | "import" | "parser" }
  manifestHome?: string
  // An agent's own skills folder, not a copy in the library.
  origin?: "installed"
  builtWithAi?: {
    kind: "skill" | "plugin"; agents: string[]; prompt: string; promptVersion: number; rounds: number; built: string
    localCopy?: boolean
    improvedFrom?: { name: string; pack: string; mode: "improve" | "fork" }
    aiSends?: Array<{ route: string; model?: string; requestSha256: string; replySha256: string }>
    requestSha256?: string
  }
}
export type Member = { packId: string; skillName?: string; relativePath?: string; kind?: ProfileMemberKind; memberId?: string; memberName?: string }
export type SkillOmission = ReturnType<typeof import("../../../src/apply").profileOmissions>[number]
export type Profile = { name: string; on: boolean; members: Member[]; leftOut?: SkillOmission[] }
export type BindingView = { directory: string; profile: string; updatedAt: string; exists: boolean; profileExists: boolean; active: boolean }
export type Clash = { name: string; profiles: string[]; kind?: ProfileMemberKind }
export type Snapshot = {
  agents?: AgentIdentity[]
  packs: Pack[]
  agentTools?: BuiltinPackStatus
  installed?: InstalledSkill[]
  unopenedFolders?: UnopenedFolder[]
  unreadPackFiles?: UnreadPackFile[]
  settingsError?: string
  hooks?: HookRecord[]
  rejectedAntigravityHookFile?: AntigravityHookFileRejection
  subagents?: AgentRecord[]
  mcpServers?: McpSourceRead["mcp"][]
  partSummaries?: PartItem[]
  mcpStashError?: string
  commands?: SlashCommandRecord[]
  dedupe?: Omit<DedupeReport, "harnesses"> & { fixRefused?: boolean }
  skillsLoaded?: Partial<Record<HarnessId, string[]>>
  keptByPlugin?: KeptByPlugin[]
  savedCopies?: SavedCopy[]
  drift?: SnapshotDrift
  crew?: { state: CrewState; source: CrewSource; badges: Record<string, CrewBadge> }
  profiles: Profile[]
  goneNames?: Array<{ profile: string; packId: string; name: string }>
  unopenedWholeFolders?: Array<{ profile: string; packId: string; path: string; code: string }>
  bindings?: BindingView[]
  bindingsError?: string
  // Why profiles is empty although profiles.json is there: the file could not be read as a list of profiles.
  profilesError?: string
  // Packdeck's record of the agent settings it changed could not be read, so it changes none of them.
  stateError?: string
  switches: Array<{ packId: string; name: string; enabled: boolean; harness?: HarnessId; relativePath?: string }>
  // Why switches is empty although Packdeck's file of saved switches is there: the file could not be read as a list.
  switchesError?: string
  // Packdeck's record of your yeses could not be read, so each hook and tool server it covers has the status "unread".
  approvalsError?: string
  // Packdeck's record of the hooks it switched off could not be read, so those hooks are missing from hooks.
  stashedHooksError?: string
  tags?: Record<string, string[]>
  clashes: Clash[]
  allClashes?: Clash[]
  singleSkillSwitch?: "on" | "off"
  packUpdates?: "on" | "off"
  batchLibrarySwitch?: "on" | "off"
  agentDraftSave?: "app" | "typed-name"
  withdrawBeforeRemoval?: "on" | "off"
  packageRunners?: "on" | "off"
  grokDedupeMode?: GrokDedupeMode
  // Where Ask Packdeck opens: docked beside every view, the default, or as a thread in Create.
  askPanel?: "dock" | "studio"
  liveReply?: "thread" | "tab"
  loadoutView?: "on" | "off"
  customSkillRoots?: CustomSkillRoot[]
  // The names Grok Build's settings switch off; packdeck is true for an entry switching a library skill on takes out.
  grokSkillsOff?: Array<{ name: string; packdeck: boolean; ownershipUnknown?: boolean }>
  // Ids of the plugins switched off in the plugin list, so the panel hides a view or an agent that is off.
  pluginsOff?: string[]
}
export type Reload = { agent: string; step: string }

// One row of Create's threads, as packdeck.draft.list answers it.
export type DraftSummary = {
  id: string
  kind: "build" | "import" | "mix"
  title: string
  status: "staging" | "cancelling" | "failed" | "waiting" | "ready" | "blocked" | "saved" | "cancelled" | "expired"
  route: string
  sentAt: number | null
  routeUses?: { route: string; at: number }[]
  expires: number | null
  createdAt: number
  updatedAt: number
  blockers: number
  warnings: number
  thread: boolean
}
// A draft still open: one a person can still check, review or save.
export const OPEN_DRAFT = new Set<DraftSummary["status"]>(["staging", "cancelling", "waiting", "ready", "blocked"])

// How long a draft has before it expires, in the largest whole unit.
export function timeLeft(expires: number | null, now = Date.now()): string {
  if (expires === null) return ""
  const minutes = Math.floor((expires - now) / 60000)
  if (minutes < 1) return "expired"
  return minutes >= 60 ? `${Math.floor(minutes / 60)} h left` : `${minutes} min left`
}

declare global {
  interface Window {
    packdeckRequest: (name: string, input?: unknown) => Promise<any>
    packdeckRequestOutcome?: (name: string, input?: unknown) => Promise<{ ok: true; value: any } | { ok: false; message: string; detail?: unknown }>
    packdeckNotes?: () => string[]
    packdeckRequestWithNotes?: (name: string, input?: unknown) => Promise<{ ok: boolean; value?: any; message?: string; notes: string[] }>
    packdeckPickDirectory?: (defaultPath?: string) => Promise<string | null>
    packdeckCliShim?: {
      status: () => Promise<CliShimStatus>
      install: () => Promise<CliShimStatus>
      remove: () => Promise<CliShimStatus>
    }
    packdeckZoom?: {
      get: () => Promise<number>
      set: (action: "in" | "out" | "reset") => Promise<number>
      onChange: (listener: (factor: number) => void) => () => void
    }
    packdeckTray?: {
      onCommand: (listener: (command: TrayCommand) => void) => () => void
      takePending: () => Promise<TrayCommand[]>
      keep: () => Promise<TrayKeep>
      setKeep: (on: boolean) => Promise<TrayKeep>
    }
    packdeckLastLibrary?: () => Promise<string | null>
    packdeckWatch?: {
      onChange: (listener: (event: { paths: string[]; at: number; limited?: boolean; warning?: string }) => void) => () => void
    }
  }
}

import type { TrayCommand } from "../tray"
export type { BuiltinPackStatus, CliShimStatus, TrayCommand }
export type TrayKeep = { on: boolean; available: boolean }
export const request = (name: string, input?: unknown) => window.packdeckRequest(name, input)
// Reads a plain outcome across Electron's context bridge and builds any Error in the panel so custom detail survives.
export async function requestWithDetail(name: string, input?: unknown): Promise<any> {
  if (!window.packdeckRequestOutcome) return window.packdeckRequest(name, input)
  const answer = await window.packdeckRequestOutcome(name, input)
  if (!answer.ok) throw Object.assign(new Error(answer.message), answer.detail === undefined ? {} : { detail: answer.detail })
  return answer.value
}
// For a caller outside run(): the notes come back with this request's own answer, to show with it, never left for a
// later action. A refused request's error carries them as notes.
export async function requestWithNotes(name: string, input?: unknown): Promise<{ value: any; notes: string[] }> {
  if (!window.packdeckRequestWithNotes) return { value: await request(name, input), notes: [] }
  const answer = await window.packdeckRequestWithNotes(name, input)
  if (!answer.ok) throw Object.assign(new Error(answer.message), { notes: answer.notes })
  return { value: answer.value, notes: answer.notes }
}
export const notesOf = (error: unknown): string[] => (error as { notes?: string[] } | null)?.notes ?? []

export { count }

// "Daily: omitted skill plan-first for claude (claude already loads it)": a copy the engine left alone on purpose.
const LEFT_ALONE = /^.+: omitted \S+ .+ for \S+ \(.+\)$/

// Match the complete hint: warnings that also start with an agent name need room to wrap.
export function report(result: any, agents: AgentIdentity[] = HARNESSES): { reload: Reload[]; notice: string; skipped: string[] } {
  const value = result?.report ?? result
  const reload: Reload[] = [], lines: string[] = [], skipped: string[] = []
  for (const effect of (value?.effects ?? []) as string[]) {
    const agent = agents.find(({ display, reload }) => effect === `${display}: ${reload}`)
    if (agent) reload.push({ agent: agent.display, step: agent.reload })
    else if (LEFT_ALONE.test(effect)) skipped.push(effect)
    else lines.push(effect)
  }
  for (const item of (value?.commands ?? []) as Array<{ code: number; command: string; stderr?: string; stdout?: string }>) {
    if (item.code !== 0) lines.push(`${item.command}: ${item.stderr || item.stdout}`)
  }
  for (const err of (value?.errors ?? []) as Array<{ id?: string; error?: string } | string>) {
    if (typeof err === "string") lines.push(err)
    else if (err?.error) lines.push(err.id ? `${err.id}: ${err.error}` : err.error)
  }
  return { reload, notice: lines.join("\n"), skipped }
}

export const grokOnly = (pack?: Pack) => pack?.id === "installed:grok" && (pack.sourceHarness ?? "grok") === "grok"

const INSTALLED_PACK_META: Record<string, { dotFolder: string; aliases: string }> = {
  "installed:claude": { dotFolder: "~/.claude/skills", aliases: "claude .claude .claude/skills" },
  "installed:codex": { dotFolder: "~/.codex/skills", aliases: "codex .codex .codex/skills" },
  "installed:gemini": { dotFolder: "~/.gemini/config/skills", aliases: "antigravity gemini .gemini .gemini/config/skills" },
  "installed:grok": { dotFolder: "~/.grok/skills", aliases: "grok .grok .grok/skills" },
  "installed:agents": { dotFolder: "~/.agents/skills", aliases: "agents shared .agents .agents/skills" },
  "installed:cursor": { dotFolder: "~/.cursor/skills", aliases: "cursor .cursor .cursor/skills" },
  "installed:cursor-system": { dotFolder: "~/.cursor/skills-cursor", aliases: "cursor system .cursor .cursor/skills-cursor" },
  "installed:copilot": { dotFolder: "~/.copilot/skills", aliases: "copilot github" },
  "installed:kimi": { dotFolder: "~/.kimi/skills", aliases: "kimi" },
  "installed:kimi-code": { dotFolder: "~/.kimi-code/skills", aliases: "kimi" },
  "installed:config-agents": { dotFolder: "~/.config/agents/skills", aliases: "agents shared .config/agents" },
  "installed:opencode": { dotFolder: "~/.config/opencode/skills", aliases: "opencode" },
  "installed:pi": { dotFolder: "~/.pi/agent/skills", aliases: "pi .pi .pi/agent/skills" },
}

export function installedPackInfo(pack: Pick<Pack, "sourceHarness" | "agent" | "id" | "author" | "source">): { title: string; compactPath: string; searchText: string } | null {
  if (!pack.id.startsWith("installed:")) return null
  const known = INSTALLED_PACK_META[pack.id]
  if (known) {
    const normalizedSource = pack.source.replace(/\\/g, "/").replace(/\/+$/, "")
    const suffix = known.dotFolder.slice(1)
    const compactPath = normalizedSource.endsWith(suffix) ? known.dotFolder : pack.source
    const key = pack.sourceHarness ?? harnessIconKeyFromPackId(pack.id)
    const agent = pack.agent ?? HARNESSES.find(({ id }) => id === key)
    const title = (agent?.display ?? "Shared agents") + (pack.id === "installed:cursor-system" ? " (system)" : "")
    return {
      title,
      compactPath,
      searchText: `${pack.id} ${title} ${known.dotFolder} ${known.aliases} ${key ? oldAgentNames([key]).join(" ") : ""} ${pack.source}`.toLowerCase(),
    }
  }
  const parts = pack.source.replace(/[\\/]+$/, "").split(/[\\/]/)
  const basename = pack.agent?.display || parts[parts.length - 1] || "Custom folder"
  return {
    title: basename,
    compactPath: pack.source,
    searchText: `${pack.id} ${basename} ${pack.source}`.toLowerCase(),
  }
}

const copyCounts = new WeakMap<Pack, Map<string, number>>()
// A library skill's switch is saved by skill name in its pack, so it turns every copy of that name in the pack on or
// off together. An installed folder switches on its own, and a library-only pack has no switch.
export function switchedCopies(pack: Pack | undefined, name: string): number {
  if (!pack || pack.libraryOnly || pack.id.startsWith("installed:")) return 1
  let counts = copyCounts.get(pack)
  if (!counts) {
    counts = new Map()
    for (const skill of pack.skills) counts.set(skill.name, (counts.get(skill.name) ?? 0) + 1)
    copyCounts.set(pack, counts)
  }
  return counts.get(name) ?? 1
}

export function packTitle(pack: Pick<Pack, "sourceHarness" | "agent" | "id" | "author" | "source">): string {
  return installedPackInfo(pack)?.title ?? pack.id
}

// How the panel names a pack in a sentence: an installed folder by its agent's title.
export function packName({ packId, pack }: { packId: string; pack?: Pack }): string {
  if (!pack && packId === SAVED_COPY_PACK_ID) return "Claude Code saved copies"
  return packTitle(pack ?? { id: packId, author: "", source: "" })
}

// Why an agent still has a skill its library switch is off for: its own installed plugin, when one is named, or another
// skill of that name.
export const keptWhy = (name: string, agent: string, plugin?: string) => plugin
  ? `${agent}'s own plugin ${plugin} gives ${name}, and Packdeck switches an installed plugin only as a whole`
  : `another skill named ${name} is in a folder ${agent} reads, and ${agent} switches by name`

// Another skill as a person reads it: its name and the pack it is in.
export const skillIn = (where: { packId: string; pack?: Pack; name: string }) => `${where.name} in ${packName(where)}`

export function packSearchHaystack(pack: Pick<Pack, "sourceHarness" | "agent" | "id" | "author" | "source">): string {
  const info = installedPackInfo(pack)
  return info ? info.searchText : `${pack.id} ${pack.author} ${pack.source}`.toLowerCase()
}

export function frontMatter(text: string): { description: string; lines: string[] } {
  const lines = text.replace(/\r\n?/g, "\n").split("\n")
  let description = ""
  if (lines[0] === "---") {
    const end = lines.indexOf("---", 1)
    if (end > 0) {
      const body = lines.slice(1, end), at = body.findIndex((item) => /^description:/i.test(item))
      if (at >= 0) description = yamlValue(body[at].replace(/^description:\s*/i, ""), body.slice(at + 1))
      lines.splice(0, end + 1)
    }
  }
  return { description, lines }
}
// A YAML value may go on over indented lines: a | block keeps its line breaks, while a > block and a plain or quoted
// value fold lines into spaces and keep a blank line as a break. Indentation inside a block is not kept.
function yamlValue(first: string, rest: string[]): string {
  const more: string[] = []
  for (const item of rest) { if (item.trim() && !/^\s/.test(item)) break; more.push(item.trim()) }
  while (more.length && !more[more.length - 1]) more.pop()
  const block = /^([|>])(?:[+-]?\d?|\d[+-])\s*(?:#.*)?$/.exec(first)
  if (block?.[1] === "|") return more.join("\n")
  const fold = (items: string[]) => items.join("\n").split(/\n{2,}/).map((part) => part.replace(/\n/g, " ")).join("\n")
  return block ? fold(more) : fold([first.trim(), ...more]).replace(/^(['"])([\s\S]*)\1$/, "$2")
}

// Where the Grok Build desktop app has a skill from, and what takes it out of copies that have fallen behind.
export type SavedHold = { through: string; only: boolean; refresh: Array<{ profile: string; commands: string[] }> }

export type CatalogSkill = {
  searchText: string
  signature: string
  key: string
  name: string
  packId: string
  packTitle: string
  relativePath?: string
  folderName?: string
  sourceKind: "installed" | "github" | "local" | "saved-copy"
  sourceLabel: string
  sourceHarness: HarnessIconKey | null
  compactPath: string
  harnesses: HarnessId[]
  states: HarnessSkillState[]
  system: boolean
  quarantined: boolean
  isSymlink: boolean
  canToggle: boolean
  isOn: boolean
  // The skill's saved switch is off and no agent was found whose state would show it.
  savedOff?: boolean
  // Left out for a library skill while the profiles could not be read, which profiles null tells buildCatalogSkills.
  activeInProfile?: boolean
  omissions?: (SkillOmission & { profile: string })[]
  missingFor?: HarnessId[]
  hasExternalOff: boolean
  tags: string[]
  // How many copies the main switch turns on or off: see switchedCopies.
  copies: number
  // Other skills the main switch also reaches, by the name or folder some agents switch.
  reach: Reached[]
  // Agents a switch asked to turn this skill off for that kept it on.
  kept: HarnessId[]
  // The desktop app's line when Claude Code's saved copy of a profile holds the skill.
  saved?: SavedHold
  // Held only by Claude Code's saved copy after its pack or installed folder is gone.
  savedOnly?: true
  installed?: InstalledSkill
  crew?: CrewBadge
  pack: Pack
  skill: Skill
}

export function sharedSwitchText(pack: string, copies: number, reach: Reached[]) {
  if (copies < 2 && !reach.length) return ""
  const samePack = reach.some((where) => where.packId === pack)
  const more = !reach.length ? "" : samePack ? count(reach.length, "other skill") : count(new Set(reach.map((where) => where.packId)).size, "other pack")
  return [copies > 1 ? `All ${copies} copies` : "", more ? `${copies > 1 ? "" : samePack ? "Also " : "Also in "}${more}` : ""]
    .filter(Boolean).join(" + ")
}

export function agentStatusText(status: HarnessSkillStateKind) {
  return status === "off-packdeck" ? "off"
    : status === "off-external" ? "external off"
    : status === "custom-external" ? "custom"
    : status === "on-elsewhere" ? "still on"
    : status
}

export const SHARED_FOLDER_WARNING = "Disabling marked agents moves a shared folder."
export function skillTagKey(packId: string, name: string, relativePath?: string): string {
  return `${packId}:${relativePath ?? name}`
}

const TAG_PALETTE = [
  "border-brand-border bg-brand-soft text-brand-foreground",
  "border-success-border bg-success-soft text-success-foreground",
  "border-warning-border bg-warning-soft text-warning-foreground",
  "border-border bg-secondary text-secondary-foreground",
  "border-destructive/30 bg-destructive/10 text-destructive-foreground",
] as const

export function tagBadgeClass(tag: string): string {
  let hash = 0
  const lower = tag.toLowerCase()
  for (let i = 0; i < lower.length; i++) hash = (hash * 31 + lower.charCodeAt(i)) >>> 0
  return TAG_PALETTE[hash % TAG_PALETTE.length]
}

export function buildCatalogSkills(
  packs: Pack[],
  installed: InstalledSkill[],
  enabled: SwitchIndex,
  tagsMap: Record<string, string[]>,
  labels: Record<string, string> = HARNESS_LABELS,
  crew: Snapshot["crew"] = undefined,
  profiles: Profile[] | null = [],
  savedCopies: SavedCopy[] = [],
): CatalogSkill[] {
  const out: CatalogSkill[] = []
  const packMap = new Map(packs.map((p) => [p.id, p]))
  function push(item: Omit<CatalogSkill, "signature" | "searchText">) {
    // The row reads its own fields (including states), the installed path and the AI badge.
    // Including pack.skills here would serialize all siblings for every copy.
    const { pack, skill, installed, ...fields } = item
    const badge = crew?.badges[item.key]
    const signature = JSON.stringify([fields, badge, pack.builtWithAi, installed?.relativePath, Boolean(installed), installed?.unreadable, skill.studioKey, item.states.map((state) => labels[state.harness])])
    const searchText = [item.name, item.folderName, item.packId, item.packTitle, item.sourceLabel, item.compactPath, item.saved?.through, ...item.tags, ...item.harnesses, ...oldAgentNames(item.harnesses), ...item.harnesses.map((id) => labels[id])]
      .filter(Boolean).join(" ").toLowerCase()
    out.push({ ...item, crew: badge, signature, searchText })
  }
  const add = (plain: Omit<CatalogSkill, "signature" | "searchText">) => push(withSavedCopies(plain, savedCopies))

  for (const item of installed) {
    const pack = packMap.get(item.packId) ?? {
      id: item.packId,
      author: item.author,
      source: item.directory,
      skills: [{ name: item.name, packId: item.packId, relativePath: item.relativePath, folderName: item.folderName, system: item.system, isSymlink: item.isSymlink }],
    }
    const info = installedPackInfo(pack)
    const toggleable = item.states.filter((s) => s.canToggle)
    add({
      key: item.key,
      name: item.name,
      packId: item.packId,
      packTitle: info?.title ?? pack.id,
      relativePath: item.relativePath,
      folderName: item.folderName,
      sourceKind: "installed",
      sourceLabel: info?.title ?? item.rootId,
      sourceHarness: pack.sourceHarness ?? pack.agent?.id ?? harnessIconKeyFromPackId(item.packId),
      compactPath: info ? `${info.compactPath}/${item.relativePath}` : item.directory,
      harnesses: item.harnesses,
      states: item.states,
      system: Boolean(item.system),
      quarantined: item.quarantined,
      isSymlink: Boolean(item.isSymlink),
      canToggle: toggleable.length > 0 || restorable(item),
      isOn: installedOn(item),
      hasExternalOff: item.states.some((s) => s.status === "off-external"),
      tags: tagsMap[item.key] ?? [],
      copies: 1,
      reach: [],
      kept: [],
      installed: item,
      pack,
      skill: { name: item.name, packId: item.packId, relativePath: item.relativePath, folderName: item.folderName, system: item.system, isSymlink: item.isSymlink },
    })
  }

  for (const pack of packs) {
    if (pack.id.startsWith("installed:")) continue
    const isGithub = Boolean(pack.commit)
    for (const skill of pack.skills) {
      const key = skillTagKey(pack.id, skill.name, skill.relativePath)
      const isOn = !pack.libraryOnly && enabled(pack.id, skill.name, undefined, skill.relativePath)
      const kept = pack.libraryOnly ? [] : enabled.kept(pack.id, skill.name)
      const grokSettings = pack.libraryOnly ? undefined : enabled.grokSettingsOff(pack.id, skill.name)
      const elsewhere = pack.libraryOnly ? [] : enabled.offElsewhere(pack.id, skill.name, skill.relativePath)
      const states: HarnessSkillState[] = enabled.agents.map((h) => {
        const on = enabled(pack.id, skill.name, h, skill.relativePath)
        const holders = elsewhere.filter((where) => where.agents.includes(h)).map(skillIn)
        const settings = h === "grok" && !holders.length ? grokSettings : undefined
        return {
          harness: h,
          status: pack.libraryOnly ? "read-only" : on ? "on" : settings === "off-unknown" ? "read-only" : settings ?? "off-packdeck",
          ...(!on && holders.length ? { detail: `Off by the switch of ${holders.join(", ")}: switching ${skill.name} on here leaves it off for ${HARNESS_LABELS[h]}` }
            : !on && settings === "off-unknown" ? { knownOff: true as const, detail: `Off in ${HARNESS_LABELS[h]}'s settings; Packdeck could not read state.json to tell whether it wrote that entry` }
            : settings === "off-external" ? { detail: `Off in ${HARNESS_LABELS[h]}'s own settings, which Packdeck leaves as they are: switching ${skill.name} on here leaves it off` }
            : settings === "off-packdeck" ? { detail: `Off by an entry Packdeck wrote in ${HARNESS_LABELS[h]}'s settings, which switching ${skill.name} on here takes out` }
            : kept.includes(h) ? { detail: `Kept on: ${keptWhy(skill.name, HARNESS_LABELS[h], enabled.keptPlugin(pack.id, skill.name, h))}` }
            : {}),
          canToggle: !pack.libraryOnly && !skill.system,
          mode: "config",
        }
      })
      add({
        key,
        name: skill.name,
        packId: pack.id,
        packTitle: pack.id,
        relativePath: skill.relativePath,
        folderName: skill.folderName,
        sourceKind: isGithub ? "github" : "local",
        sourceLabel: isGithub ? pack.author : "Local",
        sourceHarness: null,
        compactPath: `${pack.id}/${skill.relativePath ?? skill.name}`,
        harnesses: enabled.agents,
        states,
        system: Boolean(skill.system),
        quarantined: false,
        isSymlink: Boolean(skill.isSymlink),
        canToggle: !pack.libraryOnly && !skill.system,
        isOn,
        // With every agent switched off in Plugins no switch is saved, so there is nothing to be off.
        savedOff: !pack.libraryOnly && !enabled.agents.length && enabled.active.length > 0 && !isOn,
        ...(profiles ? (isOn ? profileActivity(profiles, skill) : { activeInProfile: false }) : { activeInProfile: undefined }),
        hasExternalOff: grokSettings === "off-external",
        tags: tagsMap[key] ?? [],
        copies: switchedCopies(pack, skill.name),
        reach: pack.libraryOnly ? [] : enabled.reach(pack.id, skill.name, enabled.agents, !isOn),
        kept,
        pack,
        skill,
      })
    }
  }

  for (const item of savedOnlySkills(out, savedCopies)) push(item)

  return out
}

export function fuzzyScore(query: string, target: string): number {
  return fuzzyScoreLowercase(query.trim().toLowerCase(), target.toLowerCase())
}

// The palette normalizes the query once per ranking and both targets once per item.
export function fuzzyScoreLowercase(q: string, t: string): number {
  if (!q) return 1
  if (t === q) return 1000
  if (t.startsWith(q)) return 500 - (t.length - q.length)
  const idx = t.indexOf(q)
  if (idx >= 0) return 300 - idx
  let qi = 0
  let score = 0
  let consecutive = 0
  for (let ti = 0; ti < t.length && qi < q.length; ti++) {
    if (t[ti] === q[qi]) {
      qi++
      consecutive++
      score += 10 + consecutive * 4
    } else {
      consecutive = 0
    }
  }
  return qi === q.length ? score : 0
}

function sameHookDeclaration(a: HookRecord, b: HookRecord): boolean {
  return a.rootId === b.rootId
    && a.sourceFile === b.sourceFile
    && a.groupName === b.groupName
    && a.partId === b.partId
    && (a.rawEvent ?? a.event) === (b.rawEvent ?? b.event)
    && a.matcher === b.matcher
    && a.groupIndex === b.groupIndex
    && a.hookIndex === b.hookIndex
    && a.grokHookName === b.grokHookName
    && a.kind === b.kind
    && a.command === b.command
    && JSON.stringify(a.argv ?? null) === JSON.stringify(b.argv ?? null)
}

// Inline hook IDs include a short hash of script bytes, so an external edit rotates hook.id;
// fall back to a unique declaration match instead of showing Hook not found.
export function findOpenHook(hooks: readonly HookRecord[], hookId: string, previous?: HookRecord | null): HookRecord | null {
  const exact = hooks.find((item) => item.id === hookId)
  if (exact) return exact
  if (!previous) return null
  const matches = hooks.filter((item) => sameHookDeclaration(item, previous))
  return matches.length === 1 ? matches[0] : null
}
