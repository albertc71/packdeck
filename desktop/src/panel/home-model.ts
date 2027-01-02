// What Home decides from the snapshot, with no drawing in it: what a switch undoes to, what needs the person,
// which agent has which skill, and how a clash is settled.
import type { AgentIdentity } from "@/components/harness-icons"

// Both are named with their extension so Node can load this file for the bounded checks.
import { agentName } from "../../../src/harness-registry.ts"
import { healthNeeds, type Health, type HealthNeed } from "./health-needs.ts"
import { count, dedupeIssueCounts, harnessCapabilities, isSkillMember, isWholePackMember, nameList as list } from "./hub-shared.ts"
import type { AgentRecord, Clash, SlashCommandRecord, HookRecord, InstalledSkill, McpServerRecord, Pack, PartItem, Profile, ProfileMemberKind, Reload, Skill, Snapshot } from "./model"
import type { ChangeOperation } from "./panel-state"
import type { StagedSet } from "./staged-sets"

export type ProfileSwitch = { name: string; enabled: boolean }
// A switch waiting in the preview. back lists every profile it moves when it moves more than its own, as the Undo of
// "Use only this profile" does.
export type ProfileImpactRequest = { name: string; enabled: boolean; exclusive?: boolean; back?: ProfileSwitch[]; notes?: string[] }

// Every profile a preview's switch moves, the ones going off first, as the engine applies them.
export function impactSwitches(impact: ProfileImpactRequest, profiles: Profile[]): ProfileSwitch[] {
  if (impact.back) return [...impact.back].sort((a, b) => Number(a.enabled) - Number(b.enabled))
  const others = impact.exclusive ? profiles.filter((item) => item.name !== impact.name && item.on).map((item) => ({ name: item.name, enabled: false })) : []
  return [...others, { name: impact.name, enabled: impact.enabled }]
}

// The opposite switches, for the profiles the switches really move.
export function undoSwitches(switches: ProfileSwitch[], profiles: Profile[]): ProfileSwitch[] {
  return switches.flatMap(({ name, enabled }) => {
    const before = profiles.find((item) => item.name === name)
    return before && before.on !== enabled ? [{ name, enabled: before.on }] : []
  })
}

type Records = { memberSkills: (p: Profile) => Skill[]; hooks: HookRecord[]; subagents: AgentRecord[]; mcpServers: McpServerRecord[]; commands: SlashCommandRecord[]; parts: PartItem[] }

// Everything a profile brings: its own members, and what its whole packs hold.
export function contentsOf(p: Profile, { memberSkills, hooks, subagents, mcpServers, commands, parts }: Records) {
  const whole = new Set(p.members.filter(isWholePackMember).map((member) => member.packId))
  const single = p.members.filter((member) => !isSkillMember(member))
  const names = (kind: string, record: { id: string; packId: string; name?: string }) => single.some((m) => m.kind === kind &&
    (m.memberId ? m.memberId === record.id : m.packId === record.packId && m.memberName?.toLowerCase() === record.name?.toLowerCase()))
  return {
    whole,
    skills: memberSkills(p),
    hooks: hooks.filter((item) => whole.has(item.packId) || single.some((m) => m.kind === "hook" && m.memberId === item.id)),
    servers: mcpServers.filter((item) => whole.has(item.packId) || names("mcp", item)),
    subagents: subagents.filter((item) => whole.has(item.packId) || names("agent", item)),
    commands: commands.filter((item) => whole.has(item.packId) || names("command", item)),
    parts: parts.filter((part) => (part.packId && whole.has(part.packId)) || single.some((m) => (m.kind === "hook" || m.kind === "mcp") && m.memberId === part.id)),
  }
}

// The names a clash may give a hook: its own, or the one the engine gives a pack's hook.
export const hookNames = (hook: HookRecord) => [hook.name ?? hook.id, ...(hook.clashName ? [hook.clashName] : [])]

// How many different items a clash is between. The engine compares names only, so two profiles that hold the same skill
// of the same pack clash over one version. When a profile's item cannot be told, each profile counts as a version.
export function clashVersions(clash: Clash, profiles: Profile[], records: Records): number {
  const same = (...names: string[]) => names.some((name) => name.toLowerCase() === clash.name.toLowerCase())
  const held: Record<ProfileMemberKind, (items: ReturnType<typeof contentsOf>) => string[]> = {
    skill: (items) => items.skills.filter((skill) => same(skill.name)).map((skill) => `${skill.packId}\n${skill.relativePath ?? skill.name}`),
    hook: (items) => items.hooks.filter((hook) => same(...hookNames(hook))).map((hook) => hook.id),
    mcp: (items) => items.servers.filter((server) => same(server.name)).map((server) => server.id),
    agent: (items) => items.subagents.filter((agent) => same(agent.name)).map((agent) => agent.id),
    command: (items) => items.commands.filter((command) => same(command.name)).map((command) => command.id),
  }
  const versions = clash.profiles.map((name) => {
    const profile = profiles.find((item) => item.name === name)
    return profile ? held[clash.kind ?? "skill"](contentsOf(profile, records)) : []
  })
  return versions.every((ids) => ids.length) ? new Set(versions.flat()).size : clash.profiles.length
}

export type ClashNeed = { id: string; kind: "clash"; title: string; detail: string; clash: Clash; versions: number }
export type Need =
  | ClashNeed
  | { id: string; kind: "approval"; title: string; detail: string; parts: PartItem[] }
  | { id: string; kind: "staged"; title: string; detail: string; label: string }
  | { id: string; kind: "duplicates"; title: string; detail: string }
  | { id: string; kind: "reload"; title: string; detail: string; steps: Reload[] }
  | HealthNeed

export { list as nameList }

const CLASH_NOUN = { skill: "", hook: "hook ", agent: "subagent ", mcp: "tool server ", command: "command " } as const
const NUMBER = ["No", "One", "Two", "Three", "Four", "Five"]
export const versionsText = (n: number) => `${NUMBER[n] ?? n} versions`

// What agents do with the copies a clash is between. A profile reaches Claude Code, Codex and the Grok Build terminal,
// each as a plugin of its own, and they keep what two plugins bring apart. A tool server is the exception: Codex and the Grok
// Build terminal tell servers apart by name alone, and Claude Code by what they start or connect to. The Grok Build desktop
// app, which has Claude Code's copies of the plugins, tells them apart by plugin, except that it uses a web address once.
export const clashEffect = ({ kind }: Clash, desktop: DesktopServer = null) => kind === "mcp"
  ? `${desktop === "address" ? `${agentName("claude")} and ${agentName("cursor")} use` : `${agentName("claude")} uses`} each different one. ${agentName("codex")} and ${agentName("grok")} use only one.${startsEach(desktop)}`
  : `Agents ${kind === "hook" ? "run" : "load"} every one they get.`
const startsEach = (desktop: DesktopServer) => desktop === "program" ? ` ${agentName("cursor")} starts it once for each profile that has it.` : ""

export type DesktopServer = "program" | "address" | null
// How the desktop app gets a tool server that profiles clash over: null when it gets none of their copies.
export function desktopServer(clash: Clash, agents: AgentIdentity[], profiles: Profile[], contents: (profile: Profile) => { servers: Pick<McpServerRecord, "name" | "command" | "url">[] }): DesktopServer {
  if (clash.kind !== "mcp") return null
  const { reached, unreached } = agentReach(agents)
  if (!reached.some((agent) => agent.id === "claude") || !unreached.some((agent) => agent.id === "cursor")) return null
  const held = profiles.filter((profile) => clash.profiles.includes(profile.name)).flatMap((profile) => contents(profile).servers)
    .filter((server) => server.name.toLowerCase() === clash.name.toLowerCase())
  if (!held.length) return null
  return held.some((server) => server.url) && !held.some((server) => server.command) ? "address" : "program"
}

// What a set the coding agent staged is called, on its change card and on Home.
export const stagedTitle = (item: Pick<StagedSet, "name" | "set">) => item.set.title?.trim() || item.name

// Everything waiting for the person, each thing once: Home draws a row for each and the sidebar counts these same rows.
// Reload steps are left out while the first minute's last screen is showing them.
export function homeNeeds(input: { clashes: Clash[]; parts: PartItem[]; dedupe: Snapshot["dedupe"]; reload: Reload[]; packTitle: (id: string) => string | undefined; versions?: (clash: Clash) => number; desktop?: (clash: Clash) => DesktopServer; reloadShown?: boolean; staged?: StagedSet[]; stagedError?: string; health?: Health; mcpServers?: McpServerRecord[]; named?: string[]; noProfile?: boolean }): Need[] {
  const needs: Need[] = []
  const clashes = new Map<string, Clash>()
  for (const clash of input.clashes) {
    const key = `${clash.kind ?? "skill"}:${clash.name.toLowerCase()}`
    const seen = clashes.get(key)
    clashes.set(key, seen ? { ...seen, profiles: [...new Set([...seen.profiles, ...clash.profiles])] } : clash)
  }
  for (const [key, clash] of clashes) {
    const n = clash.profiles.length, versions = input.versions?.(clash) ?? n
    const what = `${CLASH_NOUN[clash.kind ?? "skill"]}${clash.name}`
    const desktop = input.desktop?.(clash) ?? null
    // A second copy of a hook runs its command again, so its row says that even when the profiles hold the same one.
    needs.push({
      id: `clash:${key}`, kind: "clash", clash, versions,
      title: versions === 1 ? `${(NUMBER[n] ?? `${n}`)} profiles hold ${what}` : `${versionsText(versions)} of ${what}`,
      detail: versions === 1 ? `${list(clash.profiles)} hold the same one. ${clash.kind === "hook" ? clashEffect(clash) : `Agents need it once.${startsEach(desktop)}`}` : `${list(clash.profiles)} each have one. ${clashEffect(clash, desktop)}`,
    })
  }
  const waiting = new Map<string, PartItem[]>()
  for (const part of input.parts) {
    if (part.declined || (part.status !== "needs-yes" && part.status !== "changed")) continue
    const key = part.packId ?? part.root ?? part.id ?? part.name ?? ""
    const group = waiting.get(key) ?? []
    if (!group.some((other) => other.id !== undefined && other.id === part.id)) waiting.set(key, [...group, part])
  }
  for (const [key, parts] of waiting) {
    const title = parts[0].packId ? input.packTitle(parts[0].packId) : undefined
    const hooks = parts.filter((part) => part.kind === "hook").length
    const servers = parts.filter((part) => part.kind === "server").length
    const others = parts.length - hooks - servers
    needs.push({
      id: `approval:${key}`, kind: "approval", parts,
      title: `${title ?? parts[0].packId ?? parts[0].name ?? key} wants to run code`,
      detail: `${list([hooks && count(hooks, "hook"), servers && count(servers, "tool server"), others && count(others, "other part")].filter(Boolean) as string[])}, off until you say yes`,
    })
  }
  // A decided set keeps its change card until it is closed, but no longer waits for anyone.
  const staged = (input.staged ?? []).filter((item) => !item.decision)
  if (input.stagedError) {
    needs.push({ id: "staged", kind: "staged", title: "The sets your coding agent staged could not be read", detail: input.stagedError, label: "Review why the staged sets could not be read" })
  } else if (staged.length) {
    const one = staged.length === 1 ? stagedTitle(staged[0]) : undefined
    needs.push({
      id: "staged", kind: "staged",
      title: one ? `Your coding agent staged “${one}”` : `Your coding agent staged ${count(staged.length, "change set")}`,
      detail: `Nothing changes until you apply ${one ? "it" : "them"}.`,
      label: `Review ${one ?? count(staged.length, "staged change set")}`,
    })
  }
  const issues = dedupeIssueCounts(input.dedupe)
  if (issues.hasIssues) {
    const active = issues.activeDuplicates + issues.leakedFallbacks
    needs.push({
      id: "duplicates", kind: "duplicates",
      title: active ? `${count(active, "thing")} may load twice` : issues.shadowed ? `${count(issues.shadowed, "copy", "copies")} hidden by another` : count(issues.warnings, "duplicate warning"),
      detail: active ? "An agent can read the same item from two places." : "An agent reads only the first copy it finds.",
    })
  }
  if (input.reload.length && !input.reloadShown) {
    needs.push({
      id: "reload", kind: "reload", steps: input.reload, detail: "",
      title: `Tell ${input.reload.length === 1 ? input.reload[0].agent : `${input.reload.length} open agents`} about the change`,
    })
  }
  if (input.health) needs.push(...healthNeeds({ health: input.health, mcpServers: input.mcpServers ?? [], named: input.named, noProfile: input.noProfile }))
  return needs
}

// The agents on this computer, split by whether a profile can write to them.
export function agentReach(agents: AgentIdentity[]): { reached: AgentIdentity[]; unreached: AgentIdentity[] } {
  const here = agents.filter((agent) => !agent.paused && harnessCapabilities(agent).detected)
  return { reached: here.filter((agent) => agent.profile !== "none"), unreached: here.filter((agent) => agent.profile === "none") }
}

export type CoverageRow = { name: string; have: Set<string> }

// The skills already on in some agent, one row a name, with the agents that have it. An installed record lists the
// Grok Build terminal for every skill in ~/.claude and ~/.cursor, even when its own settings stop it reading them; only the
// engine's account of what each agent loads knows that.
export function installedCoverage(installed: InstalledSkill[], loaded: Snapshot["skillsLoaded"]): CoverageRow[] {
  const grokLoads = loaded?.grok && new Set(loaded.grok)
  const rows = new Map<string, CoverageRow>()
  for (const item of installed) {
    if (item.system || item.quarantined) continue
    const on = item.states.filter((state) => (state.status === "on" || state.status === "custom-external") && (state.harness !== "grok" || !grokLoads || grokLoads.has(item.name)))
    if (!on.length) continue
    const row = rows.get(item.name) ?? { name: item.name, have: new Set<string>() }
    for (const state of on) row.have.add(state.harness)
    rows.set(item.name, row)
  }
  return [...rows.values()].sort((a, b) => a.name.localeCompare(b.name))
}

// What each agent reads now, from the engine's own account of its folders and of what profiles wrote.
export function loadedCoverage(names: string[], loaded: Snapshot["skillsLoaded"], installed: InstalledSkill[]): CoverageRow[] {
  const found = new Map(installedCoverage(installed, loaded).map((row) => [row.name, row.have]))
  const agents = Object.entries(loaded ?? {}).map(([agent, skills]) => [agent, new Set(skills)] as const)
  return names.map((name) => ({ name, have: new Set([...found.get(name) ?? [], ...agents.flatMap(([agent, skills]) => skills.has(name) ? [agent] : [])]) }))
}

// The installed skills that every other agent has off and the Grok Build desktop app still reads from a folder. The app
// has no switch for one skill, so switching one off there moves its folder.
export function desktopLeftovers(installed: InstalledSkill[], loaded: Snapshot["skillsLoaded"], agents: AgentIdentity[]): InstalledSkill[] {
  // With no list of what agents load, as when the profiles cannot be read, no skill is known to be off everywhere else.
  if (!loaded || !agents.some((agent) => agent.id === "cursor" && !agent.paused && harnessCapabilities(agent).detected)) return []
  // An installed record lists the Grok Build terminal as on even when its own settings stop it reading the folder.
  const off = (name: string, { harness, status }: InstalledSkill["states"][number]) =>
    status === "off-packdeck" || status === "off-external" || status === "quarantined" || (harness === "grok" && status === "on" && loaded?.grok?.includes(name) === false)
  const candidates = installed.filter((item) => {
    const others = item.states.filter((state) => state.harness !== "cursor")
    return !item.system && !item.quarantined && others.length > 0 && others.every((state) => off(item.name, state))
      && item.states.some((state) => state.harness === "cursor" && state.status === "on" && state.canToggle)
  })
  const have = loadedCoverage(candidates.map((item) => item.name), loaded, installed)
  return candidates.filter((_, index) => [...have[index].have].every((agent) => agent === "cursor"))
}

// What a switch of one skill's copy says once it is done. Agents can have the skill all the same: a profile that is on
// steps in for a copy of the person's own, and another folder can hold one too.
export function skillSwitchedText(name: string, enabled: boolean, givers: string[], agents: AgentIdentity[], data: Pick<Snapshot, "skillsLoaded" | "installed">): string {
  if (enabled) return `${name} is on`
  const { have } = loadedCoverage([name], data.skillsLoaded, data.installed ?? [])[0]
  const { reached, unreached } = agentReach(agents)
  const names = (those: AgentIdentity[]) => those.filter((agent) => have.has(agent.id)).map((agent) => agent.display)
  const kept = names(reached), still = [...kept, ...names(unreached)]
  if (!still.length) return `${name} is off`
  if (givers.length && kept.length) return `Your own copy of ${name} is off. ${list(givers)} still ${givers.length === 1 ? "gives" : "give"} it, so ${list(kept)} ${kept.length === 1 ? "keeps" : "keep"} it.`
  return `${name} is off here, but ${list(still)} still ${still.length === 1 ? "has" : "have"} it`
}

// The set that leaves only the kept profile's version of a skill: every other profile that has one lets go of it, and
// a profile holding the skill through its whole pack keeps the pack's other skills one by one. A pack that also brings
// hooks, tool servers, subagents or commands cannot be split that way, so that profile is opened instead.
export function clashChoice(keep: string, clash: Clash, profiles: Profile[], packFor: (id: string) => Pack | undefined, holdsOtherParts: (packId: string) => boolean): { operations: ChangeOperation[]; open: string | null } {
  const operations: ChangeOperation[] = []
  if ((clash.kind ?? "skill") !== "skill") return { operations, open: clash.profiles[0] ?? null }
  const same = (name: string) => name.toLowerCase() === clash.name.toLowerCase()
  for (const name of clash.profiles) {
    if (name === keep) continue
    const profile = profiles.find((item) => item.name === name)
    for (const member of profile?.members ?? []) {
      if (!isSkillMember(member)) continue
      const id = `profile:${name}`, pack = `pack:${member.packId}`
      if (member.skillName) {
        if (same(member.skillName)) operations.push({ op: "remove-member", profile: id, pack, skill: member.skillName })
        continue
      }
      const skills = packFor(member.packId)?.skills ?? []
      if (!skills.some((skill) => same(skill.name))) continue
      if (holdsOtherParts(member.packId)) return { operations: [], open: name }
      operations.push({ op: "remove-member", profile: id, pack })
      for (const skill of skills) if (!same(skill.name)) operations.push({ op: "add-member", profile: id, pack, skill: skill.name, ...(skill.relativePath ? { relativePath: skill.relativePath } : {}) })
    }
  }
  return { operations, open: operations.length ? null : clash.profiles.find((name) => name !== keep) ?? null }
}
