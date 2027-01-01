// What the Library, a plugin's card and a profile's page know about each Claude Code mod, and the words for it. Free of
// React and of the browser, so checks can run every shape of mod against it directly.
import type { Mod, ShownMod } from "../../../src/mods"
import type { HarnessId, Profile } from "../../../src/types"

export type ModRecord = {
  id: string
  mod: Mod & { notHeld?: true }
  sourceKind: "installed" | "library"
  packId: string
  // An installed mod is on with its plugin. Packdeck writes no mod into a profile's plugin, so one in a pack is never on.
  state: "on" | "off" | "unknown" | "left-out"
  harnesses: HarnessId[]
  // The plugin folder: inside the pack's files, or where Claude Code installed it.
  folder: string
  pluginId?: string
}

// A hooks file can list the same module twice, so a repeat is told apart by its place.
export function modRecords(mods: readonly ShownMod[]): ModRecord[] {
  const seen = new Map<string, number>()
  return mods.map((mod) => {
    const from = "packId" in mod
      ? { sourceKind: "library" as const, packId: mod.packId, state: "left-out" as const, folder: mod.root }
      : { sourceKind: "installed" as const, packId: "installed:claude", state: mod.state, folder: mod.installPath, pluginId: mod.pluginId }
    const own = JSON.stringify(["mod", from.sourceKind, from.pluginId ?? from.packId, from.folder, mod.declaredIn, mod.file ?? "", mod.declared ?? ""])
    const nth = (seen.get(own) ?? 0) + 1
    seen.set(own, nth)
    return { id: nth > 1 ? `${own}#${nth}` : own, mod, harnesses: ["claude"], ...from }
  })
}

// Packdeck cannot tell whether a hooks file it could not read declares a mod, so that one is not called a mod.
export const modLabel = (mod: Mod) => mod.unknown ? "May hold a mod" : "Mod"

export const modLine = (mod: Mod) => mod.problem
  ? `Packdeck cannot read ${mod.declaredIn === "." ? "its folder" : mod.unknown ? mod.declaredIn : mod.file ?? mod.declared}: ${mod.problem}`
  : `${mod.file} can change your files and run programs`

const STATES: Record<ModRecord["state"], string> = { on: "On with its plugin", off: "Off with its plugin", unknown: "Packdeck cannot tell if its plugin is on", "left-out": "Left out of profiles" }
export const modStateLabel = ({ state }: ModRecord) => STATES[state]

// A skill or part picked alone brings its pack's mod no more than the whole pack does, so each pack a profile takes from counts.
export const modsLeftOutOf = (profile: Profile, mods: readonly ModRecord[]) =>
  mods.filter((mod) => mod.sourceKind === "library" && profile.members.some((member) => member.packId === mod.packId))
