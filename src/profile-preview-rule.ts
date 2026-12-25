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

export interface ProfileSwitchLike {
  name: string;
  enabled: boolean;
}

export interface ClashLike {
  name: string;
  profiles: string[];
  kind?: string;
}

// Clashes relevant to applying switches to profiles: when turning any profile on non-exclusively, every clash that
// would exist after the switch and involve a profile turning on; when only turning off, every active clash involving a
// profile turning off. An exclusive switch leaves only one profile on, so it leaves no clash.
export function switchClashes<T extends ClashLike>(
  profiles: ReadonlyArray<{ name: string; on: boolean }>,
  switches: ReadonlyArray<ProfileSwitchLike>,
  allClashes: ReadonlyArray<T>,
  activeClashes: ReadonlyArray<T>,
  exclusive = false,
): T[] {
  if (exclusive || switches.length === 0) return [];
  const on = new Set(profiles.filter((profile) => profile.on).map((profile) => profile.name));
  const turningOn = new Set<string>();
  const turningOff = new Set<string>();
  for (const item of switches) {
    if (item.enabled) {
      on.add(item.name);
      turningOn.add(item.name);
      turningOff.delete(item.name);
    } else {
      on.delete(item.name);
      turningOff.add(item.name);
      turningOn.delete(item.name);
    }
  }
  if (turningOn.size > 0) {
    const projected: T[] = [];
    for (const clash of allClashes) {
      const active = clash.profiles.filter((name) => on.has(name));
      if (active.length > 1 && active.some((name) => turningOn.has(name))) {
        projected.push({ ...clash, profiles: active });
      }
    }
    return projected;
  }
  return activeClashes.filter((clash) => clash.profiles.some((name) => turningOff.has(name)));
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
