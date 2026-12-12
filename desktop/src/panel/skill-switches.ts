import type { HarnessId, Skill, Snapshot } from "./model"

export const LIBRARY_AGENTS: HarnessId[] = ["claude", "codex", "antigravity", "grok"]

const folderOf = (skill: Pick<Skill, "name" | "relativePath" | "folderName">) =>
  skill.folderName ?? skill.relativePath?.split(/[\\/]/).filter(Boolean).pop() ?? skill.name

// Another pack a switch reaches, or whose switch holds a skill off, and the agents that applies to.
export type PackAgents = { packId: string; agents: HarnessId[] }

export type SwitchIndex = {
  (pack: string, name: string, harness?: HarnessId, relativePath?: string): boolean
  // Agents a library switch asked to switch this skill off for that the engine kept on.
  kept: (pack: string, name: string) => HarnessId[]
  // Other packs whose switches hold this copy off, per agent: switching this copy on leaves those agents off.
  offElsewhere: (pack: string, name: string, relativePath?: string) => PackAgents[]
  // Skills in other packs that a library switch of this skill also reaches for the given agents.
  reach: (pack: string, name: string, agents: HarnessId[], relativePath?: string) => PackAgents[]
}

type Place = { packId: string; readers?: Set<HarnessId> }

function addTo<T>(map: Map<string, Set<T>>, key: string, value: T) {
  let values = map.get(key)
  if (!values) map.set(key, (values = new Set()))
  values.add(value)
}

function grouped(byPack: Map<string, Set<HarnessId>>): PackAgents[] {
  return [...byPack].map(([packId, agents]) => ({ packId, agents: LIBRARY_AGENTS.filter((agent) => agents.has(agent)) }))
}

// Index once per snapshot. Several installed folders may share a name in a pack.
// A Packdeck disable or quarantine in any of them wins over the saved switch.
// A library skill shows each agent's switch the way the engine writes it (routeSwitches in src/apply.ts), where a saved
// switch that is off wins over any that is on:
// - Claude and Grok switch by skill name, so a switch off for them in any pack reaches every skill of that name;
// - Codex switches one SKILL.md, so a switch saved with a relative path reaches only the copy at that path, and one
//   saved without a path reaches every copy of that name in its pack;
// - Antigravity excludes by folder name, so a switch reaches every copy, in any pack, whose folder has the name of a copy
//   the switch matched in its own pack;
// - while a folder Grok reads holds a skill Packdeck does not manage under that name or folder name
//   (unmanagedGrokSkills in src/apply.ts), the engine leaves a library switch off for Grok unwritten, so Grok keeps the
//   name on, and writes only a switch saved for such an installed folder.
// A lookup without a path stands for the first copy of that name in the pack, as the inspector opens it.
export function indexSkillSwitches(data: Snapshot | null): SwitchIndex {
  const installed = new Map<string, Map<string, boolean>>()
  for (const item of data?.installed ?? []) {
    if (!item.packId.startsWith("installed:")) continue
    let values = installed.get(item.packId)
    if (!values) installed.set(item.packId, (values = new Map()))
    const off = item.states.some((s) => s.status === "off-packdeck" || s.status === "quarantined")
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
      const key = JSON.stringify([pack.id, skill.name])
      copies.set(key, [...(copies.get(key) ?? []), skill])
    }
  // A quarantined folder has moved out of the folders agents read.
  const grokReads = new Set<string>()
  for (const item of data?.installed ?? [])
    if (item.states.some((s) => s.harness === "grok" && s.status !== "quarantined")) grokReads.add(item.name).add(item.folderName)
  // The packs whose switches hold each skill name, or for Antigravity each folder name, off.
  const offBy = { claude: new Map<string, Set<string>>(), grok: new Map<string, Set<string>>(), antigravity: new Map<string, Set<string>>() }
  const keptGrok = new Set<string>()
  const codexOff = new Map<string, Array<string | undefined>>()
  // An installed folder the snapshot no longer lists shows off while a switch for all its agents is saved off.
  const installedOff = new Map<string, Array<string | undefined>>()
  for (const item of data?.switches ?? []) {
    if (item.enabled) continue
    const library = !item.packId.startsWith("installed:")
    const key = JSON.stringify([item.packId, item.name])
    if (!library && !item.harness) installedOff.set(key, [...(installedOff.get(key) ?? []), item.relativePath])
    const targets = item.harness ? [item.harness] : library ? LIBRARY_AGENTS : [...(settingsAgents.get(item.packId) ?? [])]
    if (targets.includes("claude")) addTo(offBy.claude, item.name, item.packId)
    if (targets.includes("grok")) {
      if (library && grokReads.has(item.name)) keptGrok.add(item.name)
      else addTo(offBy.grok, item.name, item.packId)
    }
    if (targets.includes("codex") && library) codexOff.set(key, [...(codexOff.get(key) ?? []), item.relativePath])
    if (targets.includes("antigravity"))
      for (const skill of copies.get(key) ?? [])
        if (!item.relativePath || skill.relativePath === item.relativePath) addTo(offBy.antigravity, folderOf(skill), item.packId)
  }
  // Where a library switch can reach by name or folder: library copies, which every agent loads through profiles, and
  // installed folders, which only the agents that read them load.
  const byName = new Map<string, Place[]>()
  const byFolder = new Map<string, Place[]>()
  const place = (map: Map<string, Place[]>, key: string, value: Place) => map.set(key, [...(map.get(key) ?? []), value])
  for (const pack of data?.packs ?? []) {
    if (pack.id.startsWith("installed:") || pack.libraryOnly) continue
    for (const skill of pack.skills) {
      place(byName, skill.name, { packId: pack.id })
      place(byFolder, folderOf(skill), { packId: pack.id })
    }
  }
  for (const item of data?.installed ?? []) {
    const readers = new Set(item.states.filter((s) => s.status !== "quarantined").map((s) => s.harness))
    place(byName, item.name, { packId: item.packId, readers })
    place(byFolder, item.folderName, { packId: item.packId, readers })
  }

  const copyOf = (pack: string, name: string, relativePath?: string) =>
    copies.get(JSON.stringify([pack, name]))?.find((skill) => relativePath === undefined || skill.relativePath === relativePath)
  // The packs holding each agent off for one copy of a library skill.
  const holders = (pack: string, name: string, relativePath?: string) => {
    const copy = copyOf(pack, name, relativePath)
    const path = relativePath ?? copy?.relativePath
    const codex = (codexOff.get(JSON.stringify([pack, name])) ?? []).some((saved) => !saved || saved === path)
    return new Map<HarnessId, ReadonlySet<string> | undefined>([
      ["claude", offBy.claude.get(name)],
      ["codex", codex ? new Set([pack]) : undefined],
      ["antigravity", offBy.antigravity.get(folderOf(copy ?? { name, relativePath }))],
      ["grok", offBy.grok.get(name)],
    ])
  }
  const kept = (pack: string, name: string): HarnessId[] =>
    !pack.startsWith("installed:") && keptGrok.has(name) && !offBy.grok.has(name) ? ["grok"] : []

  const lookup = (pack: string, name: string, harness?: HarnessId, relativePath?: string) => {
    const fromInstalled = installed.get(pack)?.get(name)
    if (fromInstalled !== undefined) return fromInstalled
    if (pack.startsWith("installed:"))
      return !(installedOff.get(JSON.stringify([pack, name])) ?? []).some((saved) => !saved || saved === relativePath)
    const off = holders(pack, name, relativePath)
    if (harness) return !off.get(harness)
    // The main switch shows Packdeck's own switch: on while some agent has the skill on that no switch asked to turn
    // off, so an agent the engine kept on does not hold it on.
    const keptOn = kept(pack, name)
    return LIBRARY_AGENTS.some((agent) => !off.get(agent) && !keptOn.includes(agent))
  }

  const offElsewhere = (pack: string, name: string, relativePath?: string) => {
    const byPack = new Map<string, Set<HarnessId>>()
    for (const [agent, packs] of holders(pack, name, relativePath))
      for (const packId of packs ?? []) if (packId !== pack) addTo(byPack, packId, agent)
    return grouped(byPack)
  }

  const reach = (pack: string, name: string, agents: HarnessId[], relativePath?: string) => {
    const matched = (copies.get(JSON.stringify([pack, name])) ?? []).filter((skill) => relativePath === undefined || skill.relativePath === relativePath)
    const folders = new Set(matched.length ? matched.map(folderOf) : [folderOf({ name, relativePath })])
    const byPack = new Map<string, Set<HarnessId>>()
    const reached = (places: Place[] | undefined, agent: HarnessId) => {
      for (const where of places ?? []) if (where.packId !== pack && (!where.readers || where.readers.has(agent))) addTo(byPack, where.packId, agent)
    }
    for (const agent of agents) {
      if (agent === "claude") reached(byName.get(name), agent)
      if (agent === "grok" && !grokReads.has(name)) reached(byName.get(name), agent)
      if (agent === "antigravity") for (const folder of folders) reached(byFolder.get(folder), agent)
    }
    return grouped(byPack)
  }

  return Object.assign(lookup, { kept, offElsewhere, reach })
}
