import type { HarnessId, SkillSwitch } from "./types.ts";

export const COPY_HARNESSES = ["claude", "codex", "antigravity", "grok"] as const;
type CopyHarness = typeof COPY_HARNESSES[number];
type CopyPack = { id: string; disabledOnSave?: string[] };

export function isSavedCopy(pack: CopyPack | undefined, name: string): boolean {
  return pack?.disabledOnSave?.includes(name) === true;
}

// Scoped choices override the all-harness choice; without either, a saved copy is off.
export function savedCopyEnabled(switches: readonly SkillSwitch[], packId: string, name: string, harness: HarnessId): boolean {
  const states = switches.filter((item) => item.packId === packId && item.name === name);
  return (states.find((item) => item.harness === harness) ?? states.find((item) => !item.harness))?.enabled === true;
}

export function savedCopyHarnesses(switches: readonly SkillSwitch[], packId: string, name: string): CopyHarness[] {
  return COPY_HARNESSES.filter((harness) => savedCopyEnabled(switches, packId, name, harness));
}
