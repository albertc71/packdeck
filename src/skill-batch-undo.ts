import { createHash } from "node:crypto";
import { linkPlaces } from "./paths.ts";
import { writeDigest } from "./plugin-writes.ts";
import { PackdeckError } from "./store.ts";
import { givenHarnesses, COPY_HARNESSES } from "./copy-switches.ts";
import type { InstalledSkillView } from "./harness-state.ts";
import type { PackRecord, SkillSwitch } from "./types.ts";

type Installed = { packId: string; relativePath: string; harness?: string; expect?: string };
type Library = { packId: string; name: string; relativePath?: string; harness?: string; expect?: string };
// name is the skill's own, which the window says when only the installed half could be put back.
export type SkillBatchUndoTarget = { installed: Array<Installed & { name: string }>; library: Library[]; enabled: boolean };

// A single inverse flips every reader of the original target. It is safe only if all those readers actually
// changed together; a missing, skipped or already matching reader must not acquire a new switch on Undo.
type States = Map<string, boolean>;
export function changedSkills<T>(items: readonly T[], enabled: (item: T) => boolean, before: (item: T) => States, after: (item: T) => States): T[] {
  return [...new Map(items.map((item) => [JSON.stringify(item), item])).values()].filter((item) => {
    const was = before(item), now = after(item);
    return was.size > 0 && was.size === now.size && [...was].every(([id, on]) => on !== enabled(item) && now.get(id) === enabled(item));
  });
}

// A skill can keep its name and path while its folder or one of its readers changes during the toast.
export function skillUndoKey(item: Installed | Library, states: States, skills: PackRecord["skills"]): string | undefined {
  const copies = skills.filter((s) => s.packId === item.packId && (!("name" in item) || s.name === item.name) && (!item.relativePath || s.relativePath === item.relativePath));
  if (!copies.length) return;
  try {
    const folders = copies.map((s) => [linkPlaces(s.directory), s.harnesses, writeDigest(s.directory)]);
    return createHash("sha256").update(JSON.stringify([[...states], folders])).digest("hex");
  } catch {
    // The switch already completed. Do not offer to move a folder whose contents cannot be checked.
    return;
  }
}

export function checkSkillUndo<T extends Installed | Library>(items: T[], before: (item: T) => States, skills: PackRecord["skills"]) {
  for (const item of items) {
    if (item.expect !== undefined && skillUndoKey(item, before(item), skills) !== item.expect) {
      throw new PackdeckError(`Cannot undo ${item.relativePath ?? ("name" in item ? item.name : item.packId)}: the skill or its readers changed since the switch`, "CONFLICT");
    }
  }
}

export function installedStates(inventory: InstalledSkillView[]) {
  return (item: Installed): States => {
    const row = inventory.find((skill) => skill.packId === item.packId && skill.relativePath === item.relativePath);
    const states = row?.states.filter((s) => s.canToggle && (!item.harness || item.harness === "all" || item.harness === s.harness)) ?? [];
    return new Map(states.map((s) => [s.harness, s.status === "on" || s.status === "custom-external"]));
  };
}

export function libraryStates(packs: PackRecord[], switches: SkillSwitch[], inactive: string[] = []) {
  const given = givenHarnesses(packs, switches);
  return (item: Library): States => {
    const copies = packs.find((pack) => pack.id === item.packId)?.skills.filter((skill) => skill.name === item.name && (!item.relativePath || skill.relativePath === item.relativePath)) ?? [];
    const readers = COPY_HARNESSES.filter((id) => !inactive.includes(id) && (!item.harness || id === item.harness));
    return new Map(copies.flatMap((skill) => {
      const on = given(skill);
      return readers.map((id) => [JSON.stringify([id, skill.relativePath]), on.includes(id)] as const);
    }));
  };
}
