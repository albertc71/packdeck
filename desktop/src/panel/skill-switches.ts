import { savedCopyEnabled } from "../../../src/copy-switches.ts"
import type { HarnessId, Pack, Skill, Snapshot } from "./model"
import { HARNESSES } from "../../../src/harness-registry.ts"

export const LIBRARY_AGENTS = HARNESSES.filter((agent) => agent.profile !== "none").map((agent) => agent.id)

const folderOf = (skill: Pick<Skill, "name" | "relativePath" | "folderName">) =>
  skill.folderName ?? skill.relativePath?.split(/[\\/]/).filter(Boolean).pop() ?? skill.name

// Another skill a library switch also reaches, or whose saved switch holds a skill off, and the agents that applies to.
export type SkillAgents = { packId: string; pack?: Pack; name: string; agents: HarnessId[] }
// A reached skill also names each copy reached, by its path in its pack.
export type Reached = SkillAgents & { copies: string[] }

export type SwitchIndex = {
  agents: HarnessId[]
  // The library agents not switched off in Plugins, found or not: a library switch is saved for each of them.
  active: HarnessId[]
  (pack: string, name: string, harness?: HarnessId, relativePath?: string): boolean
  // Agents a library switch asked to switch this skill off for that the engine kept on, and whose settings leave it on.
  // The same goes for an agent whose own installed plugin gives the skill, which keptPlugin names.
  kept: (pack: string, name: string) => HarnessId[]
  keptPlugin: (pack: string, name: string, agent: HarnessId) => string | undefined
  // For a skill whose library Grok switch the engine leaves unwritten, Grok's settings holding the name off: by an entry
  // Packdeck wrote, which switching the skill on takes out, or by one it did not write, which stays.
  grokSettingsOff: (pack: string, name: string) => "off-packdeck" | "off-external" | "off-unknown" | undefined
  // Other skills whose saved switches hold this copy off, per agent: switching this copy on leaves those agents off.
  // cleared leaves out a saved switch the same action takes out for that agent.
  offElsewhere: (pack: string, name: string, relativePath?: string, cleared?: (holder: Holder, agent: HarnessId) => boolean) => SkillAgents[]
  // Other skills this skill's library switch also reaches for the given agents, switching it on or off. skip leaves out
  // a copy, by its pack and path, before each skill's agents are gathered, so an agent that reaches only a skipped copy
  // is not named for the rest.
  reach: (pack: string, name: string, agents: HarnessId[], enabling: boolean, skip?: (packId: string, path: string) => boolean) => Reached[]
}

// A skill a switch can reach: its pack, its name and path there, and for an installed folder the agents that read it.
type Place = { packId: string; name: string; path: string; readers?: Set<HarnessId> }
// The skill a saved switch names, and the path it was saved with, if any.
export type Holder = { packId: string; name: string; path?: string }

const identity = (packId: string, name: string) => JSON.stringify([packId, name])

function addHolder(map: Map<string, Map<string, Holder>>, key: string, holder: Holder) {
  let holders = map.get(key)
  if (!holders) map.set(key, (holders = new Map()))
  holders.set(JSON.stringify([holder.packId, holder.name, holder.path ?? null]), holder)
}

// Each skill once, with the agents, and for a reached skill the copies, gathered for it.
function bySkill<T extends Holder>(entries: Array<{ skill: T; agent: HarnessId; copy?: string }>) {
  const skills = new Map<string, { skill: T; agents: Set<HarnessId>; copies: Set<string> }>()
  for (const { skill, agent, copy } of entries) {
    const key = identity(skill.packId, skill.name)
    let entry = skills.get(key)
    if (!entry) skills.set(key, (entry = { skill, agents: new Set(), copies: new Set() }))
    entry.agents.add(agent)
    if (copy !== undefined) entry.copies.add(copy)
  }
  return [...skills.values()].map(({ skill, agents, copies }) => ({
    packId: skill.packId,
    name: skill.name,
    agents: LIBRARY_AGENTS.filter((agent) => agents.has(agent)),
    copies: [...copies],
  }))
}

// Index once per snapshot. Several installed folders may share a name in a pack.
// A Packdeck disable or quarantine in any of them wins over the saved switch.
// A library skill shows each agent's switch the way the engine writes it (routeSwitches in src/apply.ts), where a saved
// switch that is off wins over any that is on:
// - Claude and Grok switch by skill name, so a library switch off for them in any pack reaches every skill of that name.
//   Of the two, only Grok also lets a switch of an installed skill reach them: Claude gets library skills from a profile's
//   plugin, which its own setting does not reach and the engine takes nothing out of for that switch (givenHarnesses in
//   src/copy-switches.ts);
// - Codex switches one SKILL.md, so a switch saved with a relative path reaches only the copy at that path, and one
//   saved without a path reaches every copy of that name in its pack;
// - Antigravity excludes by folder name, so a switch reaches every copy, in any pack and under any name, whose folder has
//   the name of a copy the switch matched in its own pack;
// - while a folder Grok reads holds a skill Packdeck does not manage under that name or folder name
//   (unmanagedGrokSkills in src/apply.ts), the engine leaves a library switch off for Grok unwritten and writes only a
//   switch saved for such an installed folder, so Grok's settings decide that name: kept on where they leave it on.
//   Switching the library skill on takes out an entry Packdeck wrote, never one it did not (grokSettings).
// A lookup without a path stands for the first copy of that name in the pack, as the inspector opens it.
export function indexSkillSwitches(data: Snapshot | null, packs?: ReadonlyMap<string, Pack>): SwitchIndex {
  const active = LIBRARY_AGENTS.filter((id) => !data?.pluginsOff?.includes(`agent:${id}`))
  // A library switch is saved for every active agent but written only for those whose folder Packdeck found, so a skill
  // shows, and its main switch reads, only those. With none found, the main switch still shows the saved switch.
  const found = active.filter((id) => data?.agents?.find((agent) => agent.id === id)?.folderFound !== false)
  const shown = found.length ? found : active
  const copiesOff = new Set(data?.packs?.flatMap((p) => (p.disabledOnSave ?? []).map((name) => identity(p.id, name))))
  const installed = new Map<string, Map<string, boolean>>()
  // A folder no found agent reads is on unless Packdeck moved it, whatever other folders of its name hold, since no
  // agent switches it by name.
  const readerless = new Map<string, boolean>()
  for (const item of data?.installed ?? []) {
    if (!item.packId.startsWith("installed:")) continue
    if (!item.states.length) {
      readerless.set(identity(item.packId, item.relativePath), !item.quarantined)
      continue
    }
    let values = installed.get(item.packId)
    if (!values) installed.set(item.packId, (values = new Map()))
    const off = item.quarantined || item.states.some((s) => s.status === "off-packdeck" || s.status === "quarantined")
    values.set(item.name, !off && values.get(item.name) !== false)
  }
  // A switch saved for an installed folder without an agent reaches the agents whose own settings switch that folder,
  // which are the states the snapshot reads from settings.
  const settingsAgents = new Map<string, Set<HarnessId>>()
  for (const item of data?.installed ?? []) {
    let agents = settingsAgents.get(item.packId)
    if (!agents) settingsAgents.set(item.packId, (agents = new Set()))
    for (const state of item.states) if (state.mode === "config") agents.add(state.harness)
  }
  const copies = new Map<string, Skill[]>()
  for (const pack of data?.packs ?? [])
    for (const skill of pack.skills) {
      const key = identity(pack.id, skill.name)
      copies.set(key, [...(copies.get(key) ?? []), skill])
    }
  // A quarantined folder has moved out of the folders agents read, whatever state another copy gives its agents.
  const grokReads = new Set<string>()
  for (const item of data?.installed ?? [])
    if (!item.quarantined && item.states.some((s) => s.harness === "grok")) grokReads.add(item.name).add(item.folderName)
  const grokSettings = new Map((data?.grokSkillsOff ?? []).map((entry) => [entry.name, entry.ownershipUnknown ? "unknown" as const : entry.packdeck]))
  // The skills whose switches hold each skill name, or for Antigravity each folder name, off.
  const offBy = { claude: new Map<string, Map<string, Holder>>(), grok: new Map<string, Map<string, Holder>>(), antigravity: new Map<string, Map<string, Holder>>() }
  const heldGrok = new Set<string>()
  const codexOff = new Map<string, Array<string | undefined>>()
  // An installed folder the snapshot no longer lists shows off while a switch for all its agents is saved off.
  const installedOff = new Map<string, Array<string | undefined>>()
  for (const item of data?.switches ?? []) {
    if (item.enabled || copiesOff.has(identity(item.packId, item.name))) continue
    const library = !item.packId.startsWith("installed:")
    const key = identity(item.packId, item.name)
    const holder = { packId: item.packId, name: item.name, ...(item.relativePath ? { path: item.relativePath } : {}) }
    if (!library && !item.harness) installedOff.set(key, [...(installedOff.get(key) ?? []), item.relativePath])
    if (item.harness && data?.pluginsOff?.includes(`agent:${item.harness}`)) continue
    const targets = item.harness ? [item.harness] : library ? active : [...(settingsAgents.get(item.packId) ?? [])]
    if (targets.includes("claude") && library) addHolder(offBy.claude, item.name, holder)
    if (targets.includes("grok")) {
      if (library && grokReads.has(item.name)) heldGrok.add(item.name)
      else addHolder(offBy.grok, item.name, holder)
    }
    if (targets.includes("codex") && library) codexOff.set(key, [...(codexOff.get(key) ?? []), item.relativePath])
    if (targets.includes("antigravity"))
      for (const skill of copies.get(key) ?? [])
        if (!item.relativePath || skill.relativePath === item.relativePath) addHolder(offBy.antigravity, folderOf(skill), holder)
  }
  // Where a library switch can reach by name or folder: library copies, which every agent loads through profiles, and
  // installed folders, which only the agents that read them load.
  const byName = new Map<string, Place[]>()
  const byFolder = new Map<string, Place[]>()
  const place = (map: Map<string, Place[]>, key: string, value: Place) => map.set(key, [...(map.get(key) ?? []), value])
  for (const pack of data?.packs ?? []) {
    if (pack.id.startsWith("installed:") || pack.libraryOnly) continue
    for (const skill of pack.skills) {
      const where = { packId: pack.id, name: skill.name, path: skill.relativePath ?? skill.name }
      place(byName, skill.name, where)
      place(byFolder, folderOf(skill), where)
    }
  }
  for (const item of data?.installed ?? []) {
    const where = { packId: item.packId, name: item.name, path: item.relativePath, readers: new Set(item.quarantined ? [] : item.states.map((s) => s.harness)) }
    place(byName, item.name, where)
    place(byFolder, item.folderName, where)
  }

  const copyOf = (pack: string, name: string, relativePath?: string) =>
    copies.get(identity(pack, name))?.find((skill) => relativePath === undefined || skill.relativePath === relativePath)
  // The skills holding each agent off for one copy of a library skill.
  const holders = (pack: string, name: string, relativePath?: string) => {
    const copy = copyOf(pack, name, relativePath)
    const path = relativePath ?? copy?.relativePath
    const codex = (codexOff.get(identity(pack, name)) ?? []).some((saved) => !saved || saved === path)
    return new Map<HarnessId, Holder[]>([
      ["claude", [...(offBy.claude.get(name)?.values() ?? [])]],
      ["codex", codex ? [{ packId: pack, name }] : []],
      ["antigravity", [...(offBy.antigravity.get(folderOf(copy ?? { name, relativePath }))?.values() ?? [])]],
      ["grok", [...(offBy.grok.get(name)?.values() ?? [])]],
    ])
  }
  // A library skill whose name a folder Grok reads holds: the engine writes no library switch for it, so Grok's settings
  // decide it, unless a switch the engine writes holds the name off.
  const settingsDecide = (pack: string, name: string) => !pack.startsWith("installed:") && grokReads.has(name) && !offBy.grok.has(name)
  const held = (pack: string, name: string) => settingsDecide(pack, name) && heldGrok.has(name)
  // Claude Code goes by skill name, so a plugin of its own that gives the skill keeps every library copy of that name on.
  const keptKey = (pack: string, name: string, agent: HarnessId) => JSON.stringify(agent === "claude" ? [agent, name] : [agent, pack, name])
  const pluginKept = new Map((data?.keptByPlugin ?? []).map((item) => [keptKey(item.packId, item.name, item.harness), item.pluginId]))
  const keptPlugin = (pack: string, name: string, agent: HarnessId) =>
    pack.startsWith("installed:") || copiesOff.has(identity(pack, name)) ? undefined : pluginKept.get(keptKey(pack, name, agent))
  const kept = (pack: string, name: string): HarnessId[] =>
    LIBRARY_AGENTS.filter((agent) => keptPlugin(pack, name, agent) !== undefined || (agent === "grok" && held(pack, name) && !grokSettings.has(name)))
  const grokSettingsOff = (pack: string, name: string) => {
    if (!settingsDecide(pack, name) || !grokSettings.has(name)) return undefined
    const entry = grokSettings.get(name)
    return entry === "unknown" ? "off-unknown" as const : entry ? "off-packdeck" as const : "off-external" as const
  }

  const lookup = (pack: string, name: string, harness?: HarnessId, relativePath?: string) => {
    const alone = readerless.get(identity(pack, relativePath ?? name))
    if (alone !== undefined) return alone
    if (copiesOff.has(identity(pack, name))) return (harness ? [harness] : shown).some((agent) => savedCopyEnabled(data?.switches ?? [], pack, name, agent))
    const fromInstalled = installed.get(pack)?.get(name)
    if (fromInstalled !== undefined) return fromInstalled
    if (pack.startsWith("installed:"))
      return !(installedOff.get(identity(pack, name)) ?? []).some((saved) => !saved || saved === relativePath)
    const off = holders(pack, name, relativePath)
    const grokOff = held(pack, name) || grokSettingsOff(pack, name) !== undefined
    if (harness) return keptPlugin(pack, name, harness) !== undefined || (!off.get(harness)?.length && !(harness === "grok" && grokSettingsOff(pack, name)))
    // The main switch shows Packdeck's own switch: on while some agent has the skill on that no switch asked to turn
    // off, so an agent the engine kept on does not hold it on.
    return shown.some((agent) => !off.get(agent)?.length && !(agent === "grok" && grokOff))
  }

  const offElsewhere = (pack: string, name: string, relativePath?: string, cleared?: (holder: Holder, agent: HarnessId) => boolean) =>
    bySkill([...holders(pack, name, relativePath)].filter(([agent]) => found.includes(agent)).flatMap(([agent, holding]) =>
      holding.filter((holder) => identity(holder.packId, holder.name) !== identity(pack, name) && !cleared?.(holder, agent)).map((skill) => ({ skill, agent }))),
    ).map(({ packId, name, agents }) => ({ packId, pack: packs?.get(packId), name, agents }))

  const reach = (pack: string, name: string, agents: HarnessId[], enabling: boolean, skip?: (packId: string, path: string) => boolean) => {
    if (copiesOff.has(identity(pack, name))) return []
    const matched = copies.get(identity(pack, name)) ?? []
    const folders = new Set(matched.length ? matched.map(folderOf) : [name])
    // A library Grok switch the engine holds writes nothing switched off, and switched on takes out only Packdeck's entry.
    const grokWrites = !grokReads.has(name) || (enabling && grokSettings.get(name) === true && !offBy.grok.has(name))
    const reached: Array<{ skill: Place; agent: HarnessId; copy: string }> = []
    const from = (places: Place[] | undefined, agent: HarnessId) => {
      for (const where of places ?? [])
        if (identity(where.packId, where.name) !== identity(pack, name) && (!where.readers || where.readers.has(agent)) && !skip?.(where.packId, where.path))
          reached.push({ skill: where, agent, copy: where.path })
    }
    for (const agent of agents) {
      if (agent === "claude" || (agent === "grok" && grokWrites)) from(byName.get(name), agent)
      if (agent === "antigravity") for (const folder of folders) from(byFolder.get(folder), agent)
    }
    return bySkill(reached).map((where) => ({ ...where, pack: packs?.get(where.packId) }))
  }

  return Object.assign(lookup, { agents: found, active, kept, keptPlugin, grokSettingsOff, offElsewhere, reach })
}
