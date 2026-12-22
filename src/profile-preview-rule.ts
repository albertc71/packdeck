import type { Profile } from "./types.ts";

export interface PreviewFacts {
  // Whether the person confirmed this profile's preview and it has not changed since, as the caller judges it.
  confirmed: boolean;
  profile: Profile | undefined;
  clashes: { profiles: string[] }[];
  parts: { packId?: string }[];
  // True when the hooks and tool servers could not be read, so none can be ruled out.
  partsUnknown: boolean;
  singleSkillSwitch: "off" | "on" | undefined;
  // An exclusive switch turns the other profiles off, so a clash with them ends with it.
  exclusive: boolean;
}

// The part of the preview rule the window and the tray's switch share. The tray's switch asks for more: unchanged file
// contents, and no hook or tool server in the front matter of a skill the profile uses.
// No Node import may enter this file: the window's page bundles it.
export function needsPreview({ confirmed, profile, clashes, parts, partsUnknown, singleSkillSwitch, exclusive }: PreviewFacts): boolean {
  if (!confirmed || !profile || partsUnknown || singleSkillSwitch === "on") return true;
  const wholePacks = new Set(profile.members.filter((member) => (!member.kind || member.kind === "skill") && !member.skillName).map((member) => member.packId));
  return profile.members.some((member) => member.kind === "hook" || member.kind === "mcp")
    || parts.some((part) => part.packId !== undefined && wholePacks.has(part.packId))
    || (!exclusive && clashes.some((clash) => clash.profiles.includes(profile.name)));
}
