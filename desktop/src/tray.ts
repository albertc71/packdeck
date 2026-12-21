import path from "node:path";

export interface TrayProfile {
  name: string;
  on: boolean;
  members: Array<{ packId: string; skillName?: string; kind?: string; memberId?: string }>;
}

export interface TrayBinding {
  directory: string;
  profile: string;
  exists: boolean;
  profileExists: boolean;
  active: boolean;
}

export interface TrayPartSummary {
  id?: string;
  packId?: string;
  status?: string;
}

export interface TrayClash {
  name: string;
  profiles: string[];
}

export interface TraySnapshot {
  profiles: TrayProfile[];
  bindings?: TrayBinding[];
  clashes?: TrayClash[];
  partSummaries?: TrayPartSummary[];
  partsError?: string;
  singleSkillSwitch?: "on" | "off";
}

export interface TrayMenuItem {
  label?: string;
  sublabel?: string;
  toolTip?: string;
  type?: "normal" | "separator" | "checkbox";
  checked?: boolean;
  enabled?: boolean;
  submenu?: TrayMenuItem[];
  click?: () => void;
}

export interface TrayActions {
  toggleProfile: (name: string, nextEnabled: boolean) => void;
  useBinding: (profile: string, directory: string) => void;
  allProfilesOff: () => void;
  showWindow: () => void;
  quit: () => void;
}

export function escapeMenuLabel(text: string): string {
  return text.replace(/&/g, "&&");
}

function activeLabel(count: number): string {
  if (count === 0) return "No profiles on";
  return count === 1 ? "1 profile on" : `${count} profiles on`;
}

function isWholePackMember(member: TrayProfile["members"][number]): boolean {
  return (!member.kind || member.kind === "skill") && member.skillName === undefined;
}

function hasRiskyParts(profile: TrayProfile, snapshot: TraySnapshot): boolean {
  if (snapshot.partsError) return true;
  const parts = snapshot.partSummaries ?? [];
  const wholePacks = new Set(profile.members.filter(isWholePackMember).map((member) => member.packId));
  return parts.some((part) => {
    const inProfile =
      (part.packId && wholePacks.has(part.packId)) ||
      profile.members.some((member) => (member.kind === "hook" || member.kind === "mcp") && member.memberId === part.id);
    return inProfile && (part.status === "needs-yes" || part.status === "changed" || part.status === "refused");
  });
}

// Routes any switch that would touch unapproved/changed/refused executable parts, active clashes,
// or single-skill takeover mode through the desktop ProfileImpact preview instead of bypassing prompts.
export function trayProfileNeedsPreview(
  profile: TrayProfile,
  snapshot: TraySnapshot,
  nextEnabled: boolean,
  options: { exclusive?: boolean } = {},
): boolean {
  if (snapshot.singleSkillSwitch === "on") return true;
  if (!nextEnabled) return false;
  if (hasRiskyParts(profile, snapshot)) return true;
  if (!options.exclusive) {
    const clashes = snapshot.clashes ?? [];
    if (clashes.some((clash) => clash.profiles.includes(profile.name))) return true;
  }
  return false;
}

export function trayTooltip(snapshot: TraySnapshot | null): string {
  if (!snapshot) return "Packdeck";
  const count = snapshot.profiles.filter((profile) => profile.on).length;
  return `Packdeck — ${activeLabel(count)}`;
}

export function buildTrayMenuTemplate(
  snapshot: TraySnapshot | null,
  actions: TrayActions,
  options: { busy?: boolean } = {},
): TrayMenuItem[] {
  const busy = options.busy === true;
  const profiles = snapshot?.profiles ?? [];
  const bindings = snapshot?.bindings ?? [];
  const clashes = snapshot?.clashes ?? [];
  const activeCount = profiles.filter((profile) => profile.on).length;
  const items: TrayMenuItem[] = [
    { label: snapshot ? activeLabel(activeCount) : "Loading Packdeck…", enabled: false },
    { type: "separator" },
  ];

  if (!profiles.length) {
    items.push({ label: snapshot ? "No profiles yet" : "Loading profiles…", enabled: false });
  } else {
    for (const profile of profiles) {
      const hasClash = clashes.some((clash) => clash.profiles.includes(profile.name));
      const needsReview = Boolean(snapshot && !profile.on && hasRiskyParts(profile, snapshot));
      const suffix = needsReview ? " (review needed)" : hasClash ? " (clash)" : "";
      items.push({
        label: escapeMenuLabel(`${profile.name}${suffix}`),
        type: "checkbox",
        checked: profile.on,
        enabled: !busy,
        click: () => actions.toggleProfile(profile.name, !profile.on),
      });
    }
  }

  if (bindings.length > 0) {
    items.push({ type: "separator" });
    items.push({
      label: "Bound folders",
      enabled: !busy,
      submenu: bindings.map((binding) => {
        const folder = path.basename(binding.directory) || binding.directory;
        const notes = [
          binding.exists ? "" : "missing folder",
          binding.profileExists ? "" : "profile removed",
          binding.active && activeCount > 1 ? "stacked" : "",
        ].filter(Boolean);
        const suffix = notes.length ? ` (${notes.join(", ")})` : "";
        return {
          label: escapeMenuLabel(`${folder} → ${binding.profile}${suffix}`),
          sublabel: binding.directory,
          toolTip: binding.directory,
          type: "checkbox",
          checked: binding.active && activeCount === 1,
          enabled: !busy && binding.profileExists,
          click: () => actions.useBinding(binding.profile, binding.directory),
        };
      }),
    });
  }

  items.push({ type: "separator" });
  items.push({
    label: "Turn off all profiles",
    enabled: !busy && activeCount > 0,
    click: () => actions.allProfilesOff(),
  });
  items.push({ type: "separator" });
  items.push({
    label: "Show Packdeck",
    click: () => actions.showWindow(),
  });
  items.push({
    label: "Quit Packdeck",
    click: () => actions.quit(),
  });
  return items;
}
