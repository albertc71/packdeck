import type { HarnessId, Snapshot } from "./model"

export const LIBRARY_AGENTS: HarnessId[] = ["claude", "codex", "antigravity", "grok"]

type Scoped = { relativePath?: string }

// Index once per snapshot. Several installed folders may share a name in a pack.
// A Packdeck disable or quarantine in any of them wins over the saved switch.
// A library switch saved with a relative path reaches only the copy at that path, one without reaches every copy,
// as the engine reads them; a lookup without a path is reached only by switches without one.
export function indexSkillSwitches(data: Snapshot | null) {
  const installed = new Map<string, Map<string, boolean>>()
  const whole = new Map<string, Map<string, Array<Scoped & { enabled: boolean }>>>()
  const overrides = new Map<string, Map<string, Array<Scoped & { harness: HarnessId }>>>()
  function listFor<T>(index: Map<string, Map<string, T[]>>, pack: string, name: string): T[] {
    let skills = index.get(pack)
    if (!skills) index.set(pack, (skills = new Map()))
    let list = skills.get(name)
    if (!list) skills.set(name, (list = []))
    return list
  }
  for (const item of data?.installed ?? []) {
    if (!item.packId.startsWith("installed:")) continue
    let values = installed.get(item.packId)
    if (!values) installed.set(item.packId, (values = new Map()))
    const off = item.states.some((s) => s.status === "off-packdeck" || s.status === "quarantined")
    values.set(item.name, !off && values.get(item.name) !== false)
  }
  for (const item of data?.switches ?? []) {
    const scope = item.relativePath ? { relativePath: item.relativePath } : {}
    if (item.harness) {
      if (item.enabled || item.packId.startsWith("installed:")) continue
      listFor(overrides, item.packId, item.name).push({ ...scope, harness: item.harness })
      continue
    }
    listFor(whole, item.packId, item.name).push({ ...scope, enabled: item.enabled })
  }
  return (pack: string, name: string, harness?: HarnessId, relativePath?: string) => {
    const reaches = (item: Scoped) => !item.relativePath || item.relativePath === relativePath
    const fromInstalled = installed.get(pack)?.get(name)
    if (fromInstalled !== undefined) return fromInstalled
    if (whole.get(pack)?.get(name)?.find(reaches)?.enabled === false) return false
    const off = new Set(overrides.get(pack)?.get(name)?.filter(reaches).map((item) => item.harness))
    // The master switch stays on as long as at least one agent is enabled.
    return harness ? !off.has(harness) : LIBRARY_AGENTS.some((agent) => !off.has(agent))
  }
}
