// What the Library, a plugin's card and a profile's page know about each Claude Code mod, and the words for it. Free of
// React and of the browser, so checks can run every shape of mod against it directly.
import type { Mod, ShownMod } from "../../../src/mods"
import type { NativeMod, NativePluginRecord } from "../../../src/native-plugins"
import type { HarnessId, Profile } from "../../../src/types"
import { count } from "./hub-shared.ts"

export type ModRecord = {
  id: string
  mod: Mod & { notHeld?: true }
  sourceKind: "installed" | "library"
  packId: string
  // The setting of the plugin an installed mod came with. Packdeck writes no mod into a profile's plugin, so one in a pack
  // is left out.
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

// The file, entry or place a mod is known by.
export const modPlace = (mod: Mod) => mod.declaredIn === "." ? "its folder" : mod.unknown ? mod.declaredIn : mod.file ?? mod.declared ?? mod.declaredIn

export const modLine = (mod: ShownMod | Mod) => mod.problem
  ? `Packdeck cannot read ${modPlace(mod)}: ${mod.problem}`
  : `${mod.file}${"notHeld" in mod ? ", not in Packdeck's copy," : ""} can change your files and run programs`

// A plugin that is on does not say that Claude Code loads an entry Packdeck cannot read, or which of several it loads.
export const modState = ({ state, mod }: ModRecord): ModRecord["state"] => state === "on" && (mod.problem || mod.note) ? "unknown" : state
export const MOD_UNSURE = "Packdeck cannot tell whether Claude Code loads the mod"

const PLUGIN: Record<ModRecord["state"], string> = { on: "Its plugin is on", off: "Its plugin is off", unknown: "Can't tell whether its plugin is on", "left-out": "Left out of profiles" }
export const modPluginLabel = ({ state }: ModRecord) => PLUGIN[state]

// A file that may declare a mod is not counted as one.
export function modCounts(mods: readonly Mod[]): string[] {
  const possible = mods.filter((mod) => mod.unknown).length, named = mods.length - possible
  return [...(named ? [count(named, "mod")] : []), ...(possible ? [count(possible, "possible mod")] : [])]
}

// A warning has the manifest's spelling, such as "./config/./more.json", and a mod the plain "config/more.json". A path that
// leads out of the plugin gets no warning.
function plainPath(written: string) {
  const kept: string[] = []
  for (const name of written.split("/")) {
    if (name === "..") kept.pop()
    else if (name && name !== ".") kept.push(name)
  }
  return kept.join("/")
}

// The file, or the folder with its "/", that one of a plugin's warnings names.
function warnedPlace(warning: string) {
  const file = /^(?:Invalid JSON in|Could not read|Skipped (?:symlink|path) outside boundary:|Skipped oversized file \(\d+ bytes\):) (.+)$/.exec(warning)
  const folder = /^Skipped (?:(.+)\/ symlink|symlinked (skills) folder) outside plugin root$/.exec(warning)
  return file ? plainPath(file[1]) : folder ? `${folder[1] ?? folder[2]}/` : undefined
}

// A plugin's warnings speak only for the copy whose parts Packdeck lists, and there not for every file that may declare a
// mod. One of them gives its reason after the file.
function inWarnings(plugin: NativePluginRecord, { installPath, declaredIn, problem }: NativeMod) {
  if (installPath !== plugin.installPath) return false
  return declaredIn === "."
    || plugin.warnings.map(warnedPlace).some((place) => place === declaredIn || place === `${declaredIn} (${problem})` || (place?.endsWith("/") && declaredIn.startsWith(place)))
    || Boolean(plugin.unopenedFolders?.some(({ folder, code }) => (folder === "." || declaredIn.startsWith(`${folder}/`)) && problem?.endsWith(code)))
}

// What a plugin's card lists: its mods, and each place that may hold one and that its warnings leave out.
export const shownMods = (plugin: NativePluginRecord) => (plugin.mods ?? []).filter((mod) => !mod.unknown || !inWarnings(plugin, mod))

// A skill or part picked alone brings its pack's mod no more than the whole pack does, so each pack a profile takes from counts.
export const modsLeftOutOf = (profile: Profile, mods: readonly ModRecord[]) =>
  mods.filter((mod) => mod.sourceKind === "library" && profile.members.some((member) => member.packId === mod.packId))
