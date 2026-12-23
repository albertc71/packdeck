import { createSnapshotHolder } from "../../src/snapshot-parts.ts";
import path from "node:path";

export interface TrayProfile {
  name: string;
  on: boolean;
}

export interface TrayBinding {
  directory: string;
  profile: string;
  exists: boolean;
  profileExists: boolean;
  active: boolean;
}

export interface TrayClash {
  name: string;
  profiles: string[];
}

export interface TraySnapshot {
  profiles: TrayProfile[];
  bindings?: TrayBinding[];
  clashes?: TrayClash[];
}

export type TrayCommand =
  | { kind: "toggle"; name: string; enabled: boolean }
  | { kind: "use"; name: string; exclusive: true }
  | { kind: "confirmOff" };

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

export function trayTooltip(snapshot: TraySnapshot | null): string {
  if (!snapshot) return "Packdeck";
  const count = snapshot.profiles.filter((profile) => profile.on).length;
  return `Packdeck — ${activeLabel(count)}`;
}

export function buildTrayMenuTemplate(
  snapshot: TraySnapshot | null,
  actions: TrayActions,
): TrayMenuItem[] {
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
      const suffix = hasClash ? " (clash)" : "";
      items.push({
        label: escapeMenuLabel(`${profile.name}${suffix}`),
        type: "checkbox",
        checked: profile.on,
        click: () => actions.toggleProfile(profile.name, !profile.on),
      });
    }
  }

  if (bindings.length > 0) {
    items.push({ type: "separator" });
    items.push({
      label: "Bound folders",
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
          enabled: binding.profileExists,
          click: () => actions.useBinding(binding.profile, binding.directory),
        };
      }),
    });
  }

  items.push({ type: "separator" });
  items.push({
    label: "Turn off all profiles",
    enabled: activeCount > 0,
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

export interface TrayControllerHost {
  showWindow: () => void;
  sendIfReady: (command: TrayCommand) => boolean;
  onMenuChange: () => void;
  quit: () => void;
}

// Routes every tray switch through the window's own profile-switching handlers so preview rules,
// ConfirmOff, error reporting, reload notices, and write serialization live in one place.
export function createTrayController(host: TrayControllerHost) {
  let snapshot: TraySnapshot | null = null;
  const held = createSnapshotHolder<Partial<TraySnapshot>>();
  const pending: TrayCommand[] = [];

  // False when the answer builds on a version the tray does not hold, so the full snapshot must be asked for.
  const updateSnapshot = (value: unknown): boolean => {
    if (!value || typeof value !== "object") return true;
    const candidate = held.take(value);
    if (!candidate) return false;
    if (!Array.isArray(candidate.profiles)) return true;
    snapshot = candidate as TraySnapshot;
    host.onMenuChange();
    return true;
  };

  const dispatch = (command: TrayCommand) => {
    host.showWindow();
    if (!host.sendIfReady(command)) {
      pending.push(command);
    }
  };

  const actions: TrayActions = {
    toggleProfile: (name, nextEnabled) => {
      if (!snapshot?.profiles.some((item) => item.name === name)) return;
      dispatch({ kind: "toggle", name, enabled: nextEnabled });
    },
    useBinding: (profileName) => {
      if (!snapshot?.profiles.some((item) => item.name === profileName)) return;
      dispatch({ kind: "use", name: profileName, exclusive: true });
    },
    allProfilesOff: () => {
      dispatch({ kind: "confirmOff" });
    },
    showWindow: () => host.showWindow(),
    quit: () => host.quit(),
  };

  return {
    actions,
    updateSnapshot,
    menuTemplate: () => buildTrayMenuTemplate(snapshot, actions),
    tooltip: () => trayTooltip(snapshot),
    takePending: (): TrayCommand[] => pending.splice(0),
    get snapshot() { return snapshot; },
  };
}
