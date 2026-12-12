import type { HarnessId, Skill, Snapshot } from "./model"

export const LIBRARY_AGENTS: HarnessId[] = ["claude", "codex", "antigravity", "grok"]

const folderOf = (skill: Pick<Skill, "name" | "relativePath" | "folderName">) =>
  skill.folderName ?? skill.relativePath?.split(/[\\/]/).filter(Boolean).pop() ?? skill.name

// Index once per snapshot. Several installed folders may share a name in a pack.
// A Packdeck disable or quarantine in any of them wins over the saved switch.
// A library skill shows each agent's switch the way the engine writes it (routeSwitches in src/apply.ts), where a saved
// switch that is off wins over any that is on:
// - Claude and Grok switch by skill name, so a switch off for them in any pack reaches every skill of that name;
// - Codex switches one SKILL.md, so a switch saved with a relative path reaches only the copy at that path, and one
//   saved without a path reaches every copy of that name in its pack;
// - Antigravity excludes by folder name, so a switch reaches every copy, in any pack, whose folder has the name of a copy
//   the switch matched in its own pack.
// A lookup without a path stands for the first copy of that name in the pack, as the inspector opens it.
export function indexSkillSwitches(data: Snapshot | null) {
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
  const offNames = { claude: new Set<string>(), grok: new Set<string>() }
  const offFolders = new Set<string>()
  const codexOff = new Map<string, Array<string | undefined>>()
  // An installed folder the snapshot no longer lists shows off while a switch for all its agents is saved off.
  const installedOff = new Map<string, Array<string | undefined>>()
  for (const item of data?.switches ?? []) {
    if (item.enabled) continue
    if (item.packId.startsWith("installed:") && !item.harness) {
      const key = JSON.stringify([item.packId, item.name])
      installedOff.set(key, [...(installedOff.get(key) ?? []), item.relativePath])
    }
    const targets = item.harness ? [item.harness]
      : item.packId.startsWith("installed:") ? [...(settingsAgents.get(item.packId) ?? [])]
      : LIBRARY_AGENTS
    if (targets.includes("claude")) offNames.claude.add(item.name)
    if (targets.includes("grok")) offNames.grok.add(item.name)
    if (targets.includes("codex") && !item.packId.startsWith("installed:")) {
      const key = JSON.stringify([item.packId, item.name])
      codexOff.set(key, [...(codexOff.get(key) ?? []), item.relativePath])
    }
    if (targets.includes("antigravity")) {
      for (const skill of copies.get(JSON.stringify([item.packId, item.name])) ?? [])
        if (!item.relativePath || skill.relativePath === item.relativePath) offFolders.add(folderOf(skill))
    }
  }
  return (pack: string, name: string, harness?: HarnessId, relativePath?: string) => {
    const fromInstalled = installed.get(pack)?.get(name)
    if (fromInstalled !== undefined) return fromInstalled
    const key = JSON.stringify([pack, name])
    if (pack.startsWith("installed:")) return !(installedOff.get(key) ?? []).some((saved) => !saved || saved === relativePath)
    const copy = copies.get(key)?.find((skill) => relativePath === undefined || skill.relativePath === relativePath)
    const path = relativePath ?? copy?.relativePath
    const folder = folderOf(copy ?? { name, relativePath })
    const off = (agent: HarnessId) =>
      agent === "claude" || agent === "grok" ? offNames[agent].has(name)
      : agent === "codex" ? (codexOff.get(key) ?? []).some((saved) => !saved || saved === path)
      : agent === "antigravity" ? offFolders.has(folder)
      : false
    // The main switch stays on as long as at least one agent is enabled.
    return harness ? !off(harness) : LIBRARY_AGENTS.some((agent) => !off(agent))
  }
}
