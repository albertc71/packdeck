import type { HarnessId, Snapshot } from "./model"

export const LIBRARY_AGENTS: HarnessId[] = ["claude", "codex", "antigravity", "grok"]

// Index once per snapshot. Several installed folders may share a name in a pack.
// A Packdeck disable or quarantine in any of them wins over the saved switch.
export function indexSkillSwitches(data: Snapshot | null) {
  const packs = new Map<string, Map<string, boolean>>()
  const overrides = new Map<string, Map<string, Set<HarnessId>>>()
  function switchesFor(pack: string) {
    let values = packs.get(pack)
    if (!values) {
      values = new Map()
      packs.set(pack, values)
    }
    return values
  }
  for (const item of data?.installed ?? []) {
    if (!item.packId.startsWith("installed:")) continue
    const values = switchesFor(item.packId)
    const off = item.states.some((s) => s.status === "off-packdeck" || s.status === "quarantined")
    values.set(item.name, !off && values.get(item.name) !== false)
  }
  for (const item of data?.switches ?? []) {
    if (item.harness) {
      if (item.enabled || item.packId.startsWith("installed:")) continue
      const skills = overrides.get(item.packId) ?? new Map<string, Set<HarnessId>>()
      const agents = skills.get(item.name) ?? new Set<HarnessId>()
      agents.add(item.harness)
      skills.set(item.name, agents)
      overrides.set(item.packId, skills)
      continue
    }
    const values = switchesFor(item.packId)
    if (!values.has(item.name)) values.set(item.name, item.enabled)
  }
  return (pack: string, name: string, harness?: HarnessId) => {
    if (packs.get(pack)?.get(name) === false) return false
    const off = overrides.get(pack)?.get(name)
    if (!off) return true
    // The master switch stays on as long as at least one agent is enabled.
    return harness ? !off.has(harness) : LIBRARY_AGENTS.some((agent) => !off.has(agent))
  }
}
