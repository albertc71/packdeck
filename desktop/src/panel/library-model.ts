// What a Library row says about a skill, hook, subagent, tool server or command, and which rows a search or filter keeps.
// Free of React and of the browser, so checks can run every combination against it directly.
import { oldAgentNames } from "../../../src/harness-registry.ts"
import type { AgentRecord, DuplicateStatus, HarnessId, HookRecord, McpServerRecord, SlashCommandRecord } from "../../../src/types"
import {
  ACTIVE_UNKNOWN, agentCanDirectToggle, agentIsOn, agentList, agentTagKey, commandCanDirectToggle, commandIsOn, commandReadOnlyLabel, commandTagKey, duplicateLabel, entityStateLabel, hookCanDirectToggle, hookIsOn, hookIsReadOnly, hookTagKey,
  hookTitle, hubTabShown, keptByLink, mcpCanDirectToggle, mcpIsOn, mcpTagKey, NO_READER_NOTE, omissionLabel, omissionReason, readerless,
} from "./hub-shared.ts"
import type { CatalogSkill } from "./model"
import { modLabel, modLine, modState, type ModRecord } from "./mods-model.ts"
import type { HubTab } from "./panel-state"

export type LibraryKind = "skills" | "hooks" | "agents" | "mcp" | "commands"
export const LIBRARY_KINDS: LibraryKind[] = ["skills", "hooks", "agents", "mcp", "commands"]
export const isLibraryKind = (tab: HubTab): tab is LibraryKind => (LIBRARY_KINDS as HubTab[]).includes(tab)

// What stands at the end of a row. A part that runs code has no switch: its yes covers one exact file, so the row only
// leads to the panel that shows that file. A locked switch that asks can still be pressed: only a link to another skill
// keeps that skill on, so the person is warned first.
export type RowControl =
  | { type: "switch"; on: boolean; locked: boolean; asks?: boolean; idle: boolean; profilesUnread?: boolean; why?: string }
  | { type: "waits"; text: string }
  | { type: "allowed" }
  | { type: "refused"; why?: string }
  | { type: "fixed"; text: string; warn?: boolean; profilesUnread?: boolean; why?: string }

type EntryBase = {
  key: string
  name: string
  packId: string
  // What the row can say without reading a file; a skill's description is read when its row is drawn.
  line: string
  agents: HarnessId[]
  // What its switch or its yes says. A part with a yes still runs only while a profile that is on holds it.
  on: boolean
  control: RowControl
  waits: boolean
  trouble: { text: string; why?: string } | null
  duplicate: DuplicateStatus | undefined
  tags: string[]
  tagKey: string
  source: string
  event: string
  transport: string
  search: string
  signature: string
}
export type LibraryEntry = EntryBase & (
  | { kind: "skills"; record: CatalogSkill }
  | { kind: "hooks"; record: HookRecord }
  | { kind: "agents"; record: AgentRecord }
  | { kind: "mcp"; record: McpServerRecord }
  | { kind: "commands"; record: SlashCommandRecord }
  // A mod comes from a hooks file, so Hooks lists it among them, as itself.
  | { kind: "mods"; record: ModRecord }
)
export type EntryKind = LibraryEntry["kind"]
// Packdeck only reads a mod or a saved-copy-only skill: nothing switches it, tags it or adds it to a profile.
export const canPick = (entry: LibraryEntry) => entry.kind !== "mods" && !(entry.kind === "skills" && entry.record.savedOnly)

export const waitsForYes = (part: { sourceKind: string; approvalStatus?: string; refused?: string | null }) =>
  part.sourceKind === "library" && !part.refused &&
  (part.approvalStatus === "needs-yes" || part.approvalStatus === "changed" || part.approvalStatus === "still-active")

const isOnState = (status: string) => status === "on" || status === "custom-external" || status === "allowed" || status === "enforced"

function agentsShown(harnesses: HarnessId[], states: Array<{ harness: HarnessId; status: string }>, on: boolean) {
  const using = on ? states.filter((s) => isOnState(s.status)).map((s) => s.harness) : []
  return using.length ? using : harnesses
}

// A copy Packdeck moved aside reads as off, though an agent may still load the skill from another folder.
const stillOn = (item: CatalogSkill) => {
  const elsewhere = item.states.find((s) => s.status === "on-elsewhere")
  return elsewhere ? { text: "Still on from another folder", why: elsewhere.detail } : null
}

// An agent that still has a skill Packdeck switched off. Without a word here the row would only show a switch that is off.
export const keptOn = (item: CatalogSkill) => item.kept.length
  ? { text: `${agentList(item.kept)} kept on`, why: item.states.filter((s) => item.kept.includes(s.harness)).map((s) => s.detail).join(". ") }
  : null

// A library skill that a profile left out of its copy for some or all agents names that profile on its row.
const leftOut = (item: CatalogSkill) => item.omissions?.length
  ? { text: item.omissions.map(omissionLabel).join(" · "), why: [...new Set(item.omissions.map(omissionReason))].join(" ") }
  : null

const mayLoadTwice = (duplicate: DuplicateStatus | undefined) =>
  duplicate?.status === "active-duplicate" || duplicate?.status === "possible-duplicate" || duplicate?.status === "check-incomplete" ? { text: duplicateLabel(duplicate), why: duplicate.detail } : null

const searchText = (words: Array<string | null | undefined>, harnesses: HarnessId[], labels: Record<string, string>, tags: string[]) =>
  [...words, ...harnesses, ...oldAgentNames(harnesses), ...harnesses.map((id) => labels[id] ?? id), ...tags].filter(Boolean).join(" ").toLowerCase()

function approvalControl(part: { approvalStatus?: string; refused?: string | null }): RowControl {
  if (part.refused || part.approvalStatus === "refused") return { type: "refused", ...(part.refused ? { why: part.refused } : {}) }
  if (part.approvalStatus === "allowed") return { type: "allowed" }
  return { type: "waits", text: entityStateLabel(part.approvalStatus === "still-active" ? "still-active" : "needs-yes") }
}

const toolList = (matcher: string) => {
  const names = matcher.split("|")
  return names.every((name) => /^[A-Za-z][A-Za-z0-9_]*$/.test(name)) ? names : null
}

function toolWords(matcher: string) {
  if (!matcher || matcher === "*") return "each tool"
  const names = toolList(matcher)
  if (!names) return `tools that match ${matcher}`
  if (names.length === 1 && names[0] === "Bash") return "each shell command"
  return `each use of ${names.length > 1 ? `${names.slice(0, -1).join(", ")} or ${names.at(-1)}` : names[0]}`
}

const EVENT_WORDS: Record<string, string> = {
  UserPromptSubmit: "Runs when you send a message",
  SessionStart: "Runs when a session starts",
  SessionEnd: "Runs when a session ends",
  Stop: "Runs when the agent finishes",
  SubagentStart: "Runs when a subagent starts",
  SubagentStop: "Runs when a subagent finishes",
  PreCompact: "Runs before the agent shortens the chat",
  PostCompact: "Runs after the agent shortens the chat",
  Notification: "Runs when the agent sends a notification",
  PermissionRequest: "Runs when the agent asks for permission",
}

export function hookLine(hook: Pick<HookRecord, "event" | "matcher">): string {
  const matcher = hook.matcher?.trim() ?? ""
  if (hook.event === "PreToolUse") return `Runs before ${toolWords(matcher)}`
  if (hook.event === "PostToolUse") return `Runs after ${toolWords(matcher)}`
  if (hook.event === "PostToolUseFailure") return `Runs when ${toolWords(matcher)} fails`
  return EVENT_WORDS[hook.event] ?? (hook.event ? `Runs on ${hook.event}` : "Runs when your agent calls it")
}

export const serverLine = (mcp: Pick<McpServerRecord, "url" | "host" | "command">) =>
  mcp.url ? `Connects to ${mcp.host || mcp.url}` : mcp.command ? "Starts a program on this computer" : "Set up in your agent's own settings"

export function savedOnlyDetail(saved: CatalogSkill["saved"]): string {
  const line = saved ? `On ${saved.through}` : "On in Grok Build desktop"
  if (saved?.refresh.length) return `${line}. Packdeck no longer holds this skill.`
  const plural = saved?.through.endsWith(" profiles") ?? false
  return plural
    ? `${line}. Those profiles still give this skill. Take it out of them, or turn them off and on, to see the commands that renew Claude Code's saved copies.`
    : `${line}. That profile still gives this skill. Take it out of the profile, or turn the profile off and on, to see the commands that renew Claude Code's saved copy.`
}

export function skillEntry(item: CatalogSkill, duplicate: DuplicateStatus | undefined): LibraryEntry {
  if (item.savedOnly) {
    const stale = Boolean(item.saved?.refresh.length)
    const line = item.saved ? `On ${item.saved.through}` : "On in Grok Build desktop"
    return {
      kind: "skills", record: item, key: item.key, name: item.name, packId: item.packId, line,
      agents: item.harnesses, on: true,
      control: { type: "fixed", text: stale ? "Still on" : "Saved copy", warn: stale, why: savedOnlyDetail(item.saved) },
      waits: false, trouble: null, duplicate,
      tags: item.tags, tagKey: item.key, source: item.sourceKind, event: "", transport: "",
      search: item.searchText,
      signature: `${item.signature}|${duplicate?.status ?? ""}|${duplicate?.detail ?? ""}`,
    }
  }
  const idle = !item.installed && item.isOn && !item.activeInProfile
  const unread = Boolean(item.installed && readerless(item))
  const on = item.isOn && !idle && !unread
  const kept = keptByLink(item)
  const why = unread ? NO_READER_NOTE : item.canToggle ? undefined : (kept ?? item.states.find((s) => s.detail))?.detail
  const shownAgents = on && item.missingFor?.length
    ? item.states.filter((s) => isOnState(s.status) && !item.missingFor!.includes(s.harness)).map((s) => s.harness)
    : agentsShown(item.harnesses, item.states, on)
  return {
    kind: "skills", record: item, key: item.key, name: item.name, packId: item.packId, line: item.installed ? item.compactPath : `From ${item.packTitle}`,
    agents: shownAgents, on,
    control: { type: "switch", on: item.isOn, locked: !item.canToggle, asks: Boolean(kept), idle, ...(idle && item.activeInProfile === undefined ? { profilesUnread: true } : {}), ...(why ? { why } : {}) },
    waits: false,
    trouble: item.installed?.unreadable ? { text: "Can't be read" } : stillOn(item) ?? keptOn(item) ?? leftOut(item) ?? mayLoadTwice(duplicate), duplicate,
    tags: item.tags, tagKey: item.key, source: item.sourceKind, event: "", transport: "",
    search: item.searchText,
    signature: `${item.signature}|${duplicate?.status ?? ""}|${duplicate?.detail ?? ""}`,
  }
}

export function hookEntry(hook: HookRecord, tags: string[], labels: Record<string, string>): LibraryEntry {
  const on = hookIsOn(hook)
  const notLoaded = hook.states.find((s) => s.status === "not-loaded")
  return {
    kind: "hooks", record: hook, key: hook.id, name: hookTitle(hook), packId: hook.packId, line: hookLine(hook),
    agents: agentsShown(hook.harnesses, hook.states, on), on,
    control: hook.enforced ? { type: "fixed", text: "Always on", ...(hook.policyReason ? { why: hook.policyReason } : {}) }
      : notLoaded ? { type: "fixed", text: entityStateLabel("not-loaded"), warn: true, ...(notLoaded.detail ? { why: notLoaded.detail } : {}) }
      : hook.sourceKind === "library" ? approvalControl(hook)
      : hookIsReadOnly(hook) ? { type: "fixed", text: entityStateLabel("read-only"), why: hook.states.find((s) => s.detail)?.detail }
      : { type: "switch", on, locked: !hookCanDirectToggle(hook), idle: false, ...(hookCanDirectToggle(hook) ? {} : { why: hook.states.find((s) => s.detail)?.detail }) },
    waits: waitsForYes(hook), trouble: mayLoadTwice(hook.duplicateStatus), duplicate: hook.duplicateStatus,
    tags, tagKey: hookTagKey(hook), source: hook.sourceKind, event: hook.event, transport: "",
    search: searchText([hook.name, hook.event, hook.matcher, hook.kind, hook.command, hook.url, hook.packId, hook.relativePath], hook.harnesses, labels, tags),
    signature: JSON.stringify([hook, tags]),
  }
}

export function modEntry(record: ModRecord, labels: Record<string, string>): LibraryEntry {
  const { mod } = record
  const line = modLine(mod)
  return {
    kind: "mods", record, key: record.id, name: mod.plugin, packId: record.packId, line, agents: record.harnesses, on: modState(record) === "on",
    control: { type: "fixed", text: modLabel(mod), ...(mod.problem ? { warn: true, why: line } : {}) },
    waits: false, trouble: null, duplicate: undefined, tags: [], tagKey: "", source: record.sourceKind, event: "", transport: "",
    search: searchText(["mod", mod.plugin, mod.file, mod.declared, mod.declaredIn, record.packId, record.pluginId], record.harnesses, labels, []),
    signature: JSON.stringify(record),
  }
}

export function agentEntry(agent: AgentRecord, tags: string[], labels: Record<string, string>, inUse: boolean | undefined): LibraryEntry {
  const library = agent.sourceKind === "library"
  const on = library ? Boolean(inUse) : agentIsOn(agent)
  return {
    kind: "agents", record: agent, key: agent.id, name: agent.name, packId: agent.packId, line: agent.description || agent.relativePath,
    agents: agentsShown(agent.harnesses, agent.states, on), on,
    control: library ? followsProfiles(inUse)
      : { type: "switch", on, locked: !agentCanDirectToggle(agent), idle: false, ...(agentCanDirectToggle(agent) ? {} : { why: agent.states.find((s) => s.detail)?.detail }) },
    waits: false, trouble: mayLoadTwice(agent.duplicateStatus), duplicate: agent.duplicateStatus,
    tags, tagKey: agentTagKey(agent.id), source: agent.sourceKind, event: "", transport: "",
    search: searchText([agent.name, agent.agentKind, agent.description, agent.model, ...(agent.tools ?? []), agent.packId, agent.relativePath], agent.harnesses, labels, tags),
    signature: JSON.stringify([agent, tags, inUse]),
  }
}

export function serverEntry(mcp: McpServerRecord, tags: string[], labels: Record<string, string>, unwritable: boolean): LibraryEntry {
  const on = mcpIsOn(mcp)
  const locked = unwritable || !mcpCanDirectToggle(mcp)
  return {
    kind: "mcp", record: mcp, key: mcp.id, name: mcp.name, packId: mcp.packId, line: serverLine(mcp),
    agents: agentsShown(mcp.harnesses, mcp.states, on), on,
    control: mcp.sourceKind === "library" ? approvalControl(mcp)
      : { type: "switch", on, locked, idle: false, ...(locked && mcp.readOnlyReason ? { why: mcp.readOnlyReason } : {}) },
    waits: waitsForYes(mcp), trouble: mayLoadTwice(mcp.duplicateStatus), duplicate: mcp.duplicateStatus,
    tags, tagKey: mcpTagKey(mcp.id), source: mcp.sourceKind, event: "", transport: mcp.transport,
    search: searchText([mcp.name, mcp.transport, mcp.command, mcp.url, mcp.host, mcp.packId, mcp.relativePath, mcp.approvalStatus, mcp.refused, ...(mcp.envKeys ?? []), ...(mcp.headerKeys ?? [])], mcp.harnesses, labels, tags),
    signature: JSON.stringify([mcp, tags, unwritable]),
  }
}

export function commandEntry(cmd: SlashCommandRecord, tags: string[], labels: Record<string, string>, profilesUnread = false): LibraryEntry {
  const library = cmd.sourceKind === "library"
  const on = commandIsOn(cmd)
  const why = cmd.states.find((s) => s.detail)?.detail
  return {
    kind: "commands", record: cmd, key: cmd.id, name: cmd.slashName, packId: cmd.packId, line: cmd.description || cmd.relativePath,
    agents: library && cmd.activeHarnesses?.length ? cmd.activeHarnesses : cmd.harnesses, on,
    control: library ? followsProfiles(on || !profilesUnread ? on : undefined)
      : commandCanDirectToggle(cmd) ? { type: "switch", on, locked: false, idle: false }
      : { type: "fixed", text: commandReadOnlyLabel(cmd), ...(why ? { why } : {}) },
    waits: false,
    trouble: mayLoadTwice(cmd.duplicateStatus) ?? (cmd.skillCollision ? { text: entityStateLabel("collision"), why: `The skill ${cmd.skillCollision.skillName} has the same name.` } : null),
    duplicate: cmd.duplicateStatus,
    tags, tagKey: commandTagKey(cmd.id), source: cmd.sourceKind, event: "", transport: "",
    search: searchText([cmd.name, cmd.slashName, cmd.description, cmd.packId, cmd.relativePath, cmd.skillCollision?.skillName, cmd.skillCollision ? "collision collides" : "", cmd.duplicateStatus.status !== "unique" ? "duplicate" : ""], cmd.harnesses, labels, tags),
    signature: JSON.stringify([cmd, tags, profilesUnread]),
  }
}

// Undefined: the profiles could not be read.
const followsProfiles = (inUse: boolean | undefined): RowControl => inUse === undefined
  ? { type: "fixed", text: entityStateLabel("profiles-unread"), profilesUnread: true, why: ACTIVE_UNKNOWN }
  : inUse
  ? { type: "fixed", text: "On in a profile", why: "A profile that is on holds it. It goes on and off with that profile." }
  : { type: "fixed", text: "Not in use", why: "It goes on and off with a profile that delivers it." }

export type LibraryFilters = { agent: string; source: string; status: string; tag: string; event: string; transport: string }
export const NO_FILTERS: LibraryFilters = { agent: "all", source: "all", status: "all", tag: "all", event: "all", transport: "all" }
export const anyFilter = (filters: LibraryFilters) => Object.values(filters).some((value) => value !== "all")

// Tags are case-insensitive. Escape labels that would collide with a built-in option.
export function tagValue(tag: string) {
  const id = tag.toLowerCase()
  return id === "all" || id === "__untagged__" || id.startsWith("#") ? `#${id}` : id
}

const isOffState = ({ status, knownOff }: { status: string; knownOff?: true }) => knownOff || status === "off-packdeck" || status === "off-external" || status === "quarantined" || status === "stashed"

// A thing can be on for one agent and off for another, so a chosen agent answers for itself.
export function hasStatus(entry: LibraryEntry, agent: string, status: string): boolean {
  if (status === "all") return true
  if (entry.kind === "mods") return status === modState(entry.record)
  const states = (entry.record.states as Array<{ harness: HarnessId; status: string; knownOff?: true }>).filter((s) => agent === "all" || s.harness === agent)
  if (status === "duplicate" && entry.kind === "commands" && agent !== "all" && entry.duplicate?.status === "active-duplicate") {
    return Boolean(entry.duplicate.harnesses?.includes(agent))
  }
  if (status === "duplicate") return entry.kind === "skills" ? entry.duplicate?.status === "active-duplicate" : Boolean(entry.duplicate && entry.duplicate.status !== "unique" && entry.duplicate.status !== "check-incomplete")
  if (entry.kind === "skills") {
    const { quarantined, kept } = entry.record
    // A moved folder is itself off, including when no agent Packdeck found reads it. One agent may still load the skill
    // from another folder, so it is asked for its own state.
    // A saved profile copy keeps the skill on for the desktop app although its folder was moved.
    if (quarantined && (status === "quarantined" || (status === "off" && agent === "all")) && !(agent === "cursor" && entry.record.saved)) return true
    // An agent that kept the skill has it, though the row's switch is off. An agent the active profile left out does not.
    if (status === "on") return states.some((s) => (isOnState(s.status) && ((entry.on && !entry.record.missingFor?.includes(s.harness)) || kept.includes(s.harness))) || (agent !== "all" && s.status === "on-elsewhere"))
    if (status === "idle") return entry.control.type === "switch" && entry.control.idle && !entry.control.profilesUnread
    if (status === "off") return states.some(isOffState) || (agent === "all" && Boolean(entry.record.savedOff))
    return states.some((s) => s.status === (status === "external-off" ? "off-external" : "quarantined"))
  }
  if (entry.kind === "hooks" || entry.kind === "mcp") {
    // One agent can still load an old copy of a part that has no current yes, so its own state wins over the part's.
    const approval = (agent === "all" ? undefined : states[0]?.status) ?? entry.record.approvalStatus
    if (status === "refused") return Boolean(entry.record.refused) || entry.record.approvalStatus === "refused"
    // Over every agent this keeps what the type's dot counts, so pressing it always finds what waits.
    if (status === "needs-approval") return agent === "all" ? entry.waits : entry.record.sourceKind === "library" && (approval === "needs-yes" || approval === "changed")
    if (status === "moved") return Boolean(entry.record.stashed || (entry.kind === "hooks" && entry.record.quarantined))
    if (status === "enforced") return entry.kind === "hooks" && Boolean(entry.record.enforced)
    if (status === "not-loaded") return entry.kind === "hooks" && states.some((s) => s.status === "not-loaded")
    if (entry.record.sourceKind === "library") return (status === "on") === (approval === "allowed" || approval === "still-active")
  }
  if (entry.control.type === "fixed" && entry.control.profilesUnread && (status === "on" || status === "off")) return false
  if (entry.kind === "commands") {
    if (status === "collision") return Boolean(entry.record.skillCollision)
    if (status === "on" || status === "off") return commandIsOn(entry.record, agent) === (status === "on")
  }
  if ((entry.kind === "agents" || entry.kind === "commands") && status === "quarantined") return entry.record.quarantined
  if (status === "on") return entry.on && (agent === "all" || entry.kind === "mcp" || states.some((s) => isOnState(s.status)) || !states.length)
  // An unreadable settings file leaves installed hooks and subagents read-only (unknown), never confirmed off.
  if (entry.kind === "hooks" || (entry.kind === "agents" && entry.record.sourceKind !== "library")) return states.some(isOffState)
  return !entry.on || states.some(isOffState)
}

const STATUSES: Record<LibraryKind, Array<[string, string]>> = {
  skills: [["on", "On"], ["idle", "No profile that is on uses it"], ["off", "Off"], ["external-off", "Off in the agent's settings"], ["quarantined", "Moved aside"], ["duplicate", "Loads twice"]],
  hooks: [["on", "On"], ["off", "Off"], ["not-loaded", "Not loaded"], ["needs-approval", "Needs your yes"], ["refused", "Refused"], ["moved", "Moved aside"], ["enforced", "Always on"], ["duplicate", "More than one copy"]],
  agents: [["on", "On"], ["off", "Off"], ["quarantined", "Moved aside"], ["duplicate", "More than one copy"]],
  mcp: [["on", "On"], ["off", "Off"], ["needs-approval", "Needs your yes"], ["refused", "Refused"], ["moved", "Moved aside"], ["duplicate", "More than one copy"]],
  commands: [["on", "On"], ["off", "Off"], ["quarantined", "Moved aside"], ["duplicate", "More than one copy"], ["collision", "Same name as a skill"]],
}
const SOURCES: Record<LibraryKind, Array<[string, string]>> = {
  skills: [["installed", "Installed"], ["github", "GitHub"], ["local", "Local"], ["saved-copy", "Saved copy"]],
  hooks: [["installed", "Installed"], ["library", "Packs"], ["policy", "Policy"]],
  agents: [["installed", "Installed"], ["library", "Packs"]],
  mcp: [["installed", "Installed"], ["library", "Packs"]],
  commands: [["installed", "Installed"], ["library", "Packs"]],
}

export function shownEntries(entries: LibraryEntry[], { query, filters, onlyOn }: { query: string; filters: LibraryFilters; onlyOn: boolean }): LibraryEntry[] {
  const words = query.trim().toLowerCase()
  if (!words && !onlyOn && !anyFilter(filters)) return entries
  return entries.filter((entry) => {
    if (onlyOn && !hasStatus(entry, filters.agent, "on")) return false
    if (filters.agent !== "all" && !entry.record.harnesses.includes(filters.agent)) return false
    if (filters.source !== "all" && entry.source !== filters.source) return false
    if (filters.event !== "all" && entry.event !== filters.event) return false
    if (filters.transport !== "all" && entry.transport !== filters.transport) return false
    if (!hasStatus(entry, filters.agent, filters.status)) return false
    if (filters.tag === "__untagged__" ? entry.tags.length > 0 : filters.tag !== "all" && !entry.tags.some((tag) => tagValue(tag) === filters.tag)) return false
    return !words || entry.search.includes(words)
  })
}

export type FilterOption = [value: string, label: string, count?: number]

// Counts are over the whole type, as the choices must not shrink while the person is choosing.
export function filterOptions(kind: LibraryKind, entries: LibraryEntry[], filters: LibraryFilters, labels: Record<string, string>): Record<keyof LibraryFilters, FilterOption[]> {
  const tally = (values: string[]) => {
    const counts = new Map<string, number>()
    for (const value of values) if (value) counts.set(value, (counts.get(value) ?? 0) + 1)
    return counts
  }
  const agents = tally(entries.flatMap((entry) => entry.record.harnesses))
  const sources = tally(entries.map((entry) => entry.source))
  const tags = new Map<string, [string, string, number]>()
  for (const label of entries.flatMap((entry) => entry.tags)) {
    const option = tags.get(tagValue(label))
    if (option) option[2]++
    else tags.set(tagValue(label), [tagValue(label), label, 1])
  }
  const tagOptions = [...tags.values()].sort((a, b) => a[1].localeCompare(b[1]))
  // A chosen filter whose last match went away stays in its list until the person clears it.
  if (filters.tag !== "all" && filters.tag !== "__untagged__" && !tags.has(filters.tag)) tagOptions.push([filters.tag, filters.tag.replace(/^#/, ""), 0])
  const plain = (all: string, counts: Map<string, number>, chosen: string): FilterOption[] =>
    [["all", all], ...[...new Set([...counts.keys(), ...(chosen === "all" ? [] : [chosen])])].sort().map((value): FilterOption => [value, value, counts.get(value) ?? 0])]
  return {
    tag: [["all", "All tags"], ["__untagged__", "Untagged", entries.filter((entry) => !entry.tags.length).length], ...tagOptions],
    agent: [["all", "All agents"], ...Object.entries(labels).filter(([id]) => agents.has(id) || id === filters.agent).map(([id, name]): FilterOption => [id, name, agents.get(id) ?? 0])],
    source: [["all", "All sources"], ...SOURCES[kind].filter(([id]) => sources.has(id) || id === filters.source).map(([id, name]): FilterOption => [id, name, sources.get(id) ?? 0])],
    status: [["all", "Any status"], ...STATUSES[kind].map(([id, name]): FilterOption =>
      [id, name, entries.filter((entry) => (filters.agent === "all" || entry.record.harnesses.includes(filters.agent)) && hasStatus(entry, filters.agent, id)).length])
      .filter(([id, , n]) => n || id === "on" || id === "off" || id === filters.status)],
    event: plain("Any event", tally(entries.map((entry) => entry.event)), filters.event),
    transport: plain("Any connection", tally(entries.map((entry) => entry.transport)), filters.transport),
  }
}

export const TYPES: Array<[HubTab, string]> = [
  ["skills", "Skills"], ["hooks", "Hooks"], ["agents", "Subagents"], ["mcp", "MCP"], ["commands", "Commands"], ["native-plugins", "Plugins"], ["instructions", "Instructions"],
]
export const typeLabel = (tab: HubTab) => TYPES.find(([id]) => id === tab)![1]
// The type's name inside a sentence. Its button says MCP, which neither lowercases nor counts.
export const typeNoun = (tab: HubTab) => tab === "mcp" ? "MCP servers" : typeLabel(tab).toLowerCase()

export type TypeButton = { id: HubTab; label: string; count: number | null; mods?: string[]; waits: number; unread?: string }

// One button for each type the person has. A null count is a type whose number is not known yet.
export function typeButtons(input: { counts: Record<HubTab, number | null>; waits: Partial<Record<HubTab, number>>; failed: Partial<Record<HubTab, boolean>>; unread?: Partial<Record<HubTab, string>>; mods?: string[]; open: HubTab }): TypeButton[] {
  return TYPES
    .filter(([id]) => hubTabShown(id, input.counts[id], input.open, Boolean(input.failed[id] || input.unread?.[id])))
    .map(([id, label]) => ({ id, label, count: input.counts[id], ...(id === "hooks" && input.mods?.length ? { mods: input.mods } : {}), waits: input.waits[id] ?? 0, ...(input.unread?.[id] ? { unread: input.unread[id] } : {}) }))
}

export type LibraryLine =
  | { type: "group"; key: string; packId: string; size: number; mods: ModRecord["mod"][] }
  | { type: "row"; key: string; entry: LibraryEntry; index: number }
  | { type: "tiles"; key: string; entries: LibraryEntry[]; index: number }

// Lays the shown entries out as lines of known height, so only the lines on screen are ever drawn.
export function libraryLines(entries: LibraryEntry[], { groups, tiles, columns }: { groups: string[] | null; tiles: boolean; columns: number }): LibraryLine[] {
  const lines: LibraryLine[] = []
  let index = 0
  const add = (list: LibraryEntry[]) => {
    const size = tiles ? columns : 1
    for (let i = 0; i < list.length; i += size) {
      const row = list.slice(i, i + size)
      if (!tiles) lines.push({ type: "row", key: row[0].key, entry: row[0], index })
      else lines.push({ type: "tiles", key: `tiles:${row[0].key}`, entries: row, index })
      index += row.length
    }
  }
  if (!groups) { add(entries); return lines }
  const byPack = new Map<string, LibraryEntry[]>()
  for (const entry of entries) {
    const list = byPack.get(entry.packId)
    if (list) list.push(entry)
    else byPack.set(entry.packId, [entry])
  }
  for (const packId of new Set([...groups, ...byPack.keys()])) {
    const list = byPack.get(packId) ?? []
    lines.push({ type: "group", key: `group:${packId}`, packId, size: list.length, mods: list.flatMap((entry) => entry.kind === "mods" ? [entry.record.mod] : []) })
    add(list)
  }
  return lines
}
