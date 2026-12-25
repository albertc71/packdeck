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

type GivenSkill = { packId: string; name: string; directory?: string; folderName?: string; relativePath?: string };

// The agents whose copy of a profile's plugin has a skill, as far as the switches decide it. The plugin itself has to leave
// out what a library switch takes away: Claude Code's setting reaches no skill a plugin brings, and the entry Codex gets
// names the library's file, not the plugin's. A switch reaches as far as the agent's own setting would: by the skill's name
// in Claude Code and the Grok Build terminal, by its folder's name in Antigravity, and in Codex only the copy it was saved for. Off wins.
// It takes out a profile's copy of a skill the person installed as well, but a switch of such a skill takes nothing out,
// since the profile's copy steps in for it. A copy saved in Create follows only its own switch. A skill that is gone has no
// folder to go by, so Codex and Antigravity go by the pack and name its switch was saved with.
export function givenHarnesses(packs: readonly (CopyPack & { skills: readonly GivenSkill[] })[], switches: readonly SkillSwitch[]): (skill: GivenSkill) => readonly CopyHarness[] {
  const byId = new Map(packs.map((pack) => [pack.id, pack]));
  const folderOf = (skill: GivenSkill) => skill.folderName ?? skill.directory?.split(/[\\/]/).filter(Boolean).pop() ?? skill.name;
  const off = { claude: new Set<string>(), codex: new Set<string | undefined>(), antigravity: new Set<string>(), grok: new Set<string>() };
  for (const item of switches) {
    const pack = byId.get(item.packId);
    if (item.enabled || item.packId.startsWith("installed:") || isSavedCopy(pack, item.name)) continue;
    const reaches = (harness: CopyHarness) => !item.harness || item.harness === harness;
    if (reaches("claude")) off.claude.add(item.name);
    if (reaches("grok")) off.grok.add(item.name);
    for (const skill of pack?.skills ?? []) {
      if (skill.name !== item.name || (item.relativePath && skill.relativePath !== item.relativePath)) continue;
      if (reaches("codex") && skill.directory) off.codex.add(skill.directory);
      if (reaches("antigravity")) off.antigravity.add(folderOf(skill));
    }
  }
  return (skill) => {
    if (isSavedCopy(byId.get(skill.packId), skill.name)) return savedCopyHarnesses(switches, skill.packId, skill.name);
    const goneOff = (harness: CopyHarness) => skill.directory === undefined && !skill.packId.startsWith("installed:") && switches.some((item) =>
      !item.enabled && item.packId === skill.packId && item.name === skill.name && (!item.harness || item.harness === harness) &&
      (!item.relativePath || !skill.relativePath || item.relativePath === skill.relativePath));
    const out = {
      claude: off.claude.has(skill.name),
      codex: off.codex.has(skill.directory) || goneOff("codex"),
      antigravity: off.antigravity.has(folderOf(skill)) || goneOff("antigravity"),
      grok: off.grok.has(skill.name),
    };
    return COPY_HARNESSES.filter((harness) => !out[harness]);
  };
}
