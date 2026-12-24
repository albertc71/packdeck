import type { ActiveSendSummary } from "../../src/panel-requests.ts";
import { createSnapshotHolder } from "../../src/snapshot-parts.ts";
import path from "node:path";
import { MAX_PENDING_PATHS, type Answer } from "./requests.ts";

export type TraySend = ActiveSendSummary;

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
  // Why profiles is empty although profiles.json is there. The window says it whole; the menu only names the file.
  profilesError?: string;
  bindings?: TrayBinding[];
  clashes?: TrayClash[];
}

export type TraySwitch =
  | { kind: "toggle"; name: string; enabled: boolean }
  | { kind: "use"; name: string; exclusive: true };

// preview asks the window to show the switch's preview even where its own memory would skip it: the engine has found
// that the profile is unconfirmed or changed. failed carries why the switch from the tray failed. openSend brings the
// window straight to a running Send or its waiting permission question.
export type TrayCommand =
  | (TraySwitch & { preview?: true; notes?: string[] })
  | { kind: "confirmOff" }
  | { kind: "failed"; message: string; notes?: string[] }
  | { kind: "openSend"; send: string; target: string; scope: TraySend["scope"] };

// notes are what the engine said beside its answer, such as a file it left alone after an interrupted write; the window
// shows them when it opens.
export type QuietAnswer = { switched: true } | { switched: false; notes?: string[] } | { failed: string; notes?: string[] };

// Said outside the window, since there is none: the switch, any item another profile that is on also holds, the agents
// that need a new session, and the engine's notes.
export function switchNotice(command: TraySwitch, report: { clashes: TrayClash[]; effects: string[] }, notes: string[] = []): { title: string; body: string } {
  const on = command.kind === "use" || command.enabled;
  const clashes = on ? report.clashes.filter((clash) => clash.profiles.includes(command.name)) : [];
  return {
    title: `${command.name} is ${on ? "on" : "off"}`,
    body: [...clashes.map((clash) => `Clash: ${clash.name} is also in ${clash.profiles.filter((name) => name !== command.name).join(", ")}.`), ...report.effects, ...notes].join("\n"),
  };
}

function compactText(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

// Shown outside the window when a Send pauses for a permission question: never carries the raw call detail, which the
// person reads whole inside Packdeck before choosing.
export function permissionNotice(send: TraySend): { title: string; body: string } {
  const question = compactText(send.permission?.title ?? "Permission requested", 160);
  const context = send.title && compactText(send.title, 80) !== question ? `${compactText(send.title, 80)}: ${question}` : question;
  return {
    title: `${send.label} asks for permission`,
    body: `${context}\nOpen Packdeck to review and answer.`,
  };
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
  openSend?: (send: TraySend) => void;
  showWindow: () => void;
  quit: () => void;
}

export function escapeMenuLabel(text: string): string {
  return text.replace(/&/g, "&&");
}

function activeLabel({ profiles, profilesError }: TraySnapshot): string {
  if (profilesError) return "Cannot read profiles.json";
  if (!profiles.length) return "No profiles yet";
  const count = profiles.filter((profile) => profile.on).length;
  if (count === 0) return "No profiles on";
  return count === 1 ? "1 profile on" : `${count} profiles on`;
}

// The files the menu is drawn from. A report with as many paths as one can hold may have left some out.
export function changesTrayMenu(paths: string[]): boolean {
  return paths.length >= MAX_PENDING_PATHS || paths.some((file) => ["profiles.json", "bindings.json"].includes(path.basename(file)));
}

export function trayTooltip(snapshot: TraySnapshot | null, sends: readonly TraySend[] = []): string {
  const waiting = sends.filter((item) => item.permission !== null);
  if (waiting.length === 1) return `Packdeck — ${waiting[0].label} asks: ${compactText(waiting[0].permission!.title, 60)}`;
  if (waiting.length > 1) return `Packdeck — ${waiting.length} Sends waiting for your answer`;
  if (sends.length === 1) return `Packdeck — Sending to ${sends[0].label}`;
  if (sends.length > 1) return `Packdeck — ${sends.length} Sends running`;
  if (!snapshot) return "Packdeck";
  return `Packdeck — ${activeLabel(snapshot)}`;
}

export function buildTrayMenuTemplate(
  snapshot: TraySnapshot | null,
  actions: TrayActions,
  sends: readonly TraySend[] = [],
): TrayMenuItem[] {
  const profiles = snapshot?.profiles ?? [];
  const bindings = snapshot?.bindings ?? [];
  const clashes = snapshot?.clashes ?? [];
  const activeCount = profiles.filter((profile) => profile.on).length;
  const items: TrayMenuItem[] = [];

  if (sends.length > 0) {
    const waiting = sends.filter((item) => item.permission !== null);
    const running = sends.filter((item) => item.permission === null);
    for (const item of waiting) {
      const question = compactText(item.permission!.title, 56);
      const title = compactText(item.title, 80);
      items.push({
        label: escapeMenuLabel(`Answer ${item.label}: ${question}`),
        ...(title ? { sublabel: title } : {}),
        toolTip: title ? `${title} — ${compactText(item.permission!.title, 120)}` : compactText(item.permission!.title, 120),
        click: () => actions.openSend?.(item),
      });
    }
    for (const item of running) {
      const title = compactText(item.title, 48);
      items.push({
        label: escapeMenuLabel(title ? `Sending to ${item.label}: ${title}` : `Sending to ${item.label}…`),
        toolTip: "Open Packdeck to see this Send",
        click: () => actions.openSend?.(item),
      });
    }
    items.push({ type: "separator" });
  }

  const noneSaved = snapshot !== null && !profiles.length && !snapshot.profilesError;
  items.push({ label: snapshot ? activeLabel(snapshot) : "Loading Packdeck…", enabled: false });
  // With nothing saved the line above says all there is, so no second line repeats it.
  if (!noneSaved) items.push({ type: "separator" });

  if (!profiles.length) {
    if (!noneSaved) items.push({ label: snapshot?.profilesError ? "Profiles show here once it is fixed" : "Loading profiles…", enabled: false });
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

  if (!noneSaved) {
    items.push({ type: "separator" });
    items.push({
      label: "Turn off all profiles",
      enabled: activeCount > 0,
      click: () => actions.allProfilesOff(),
    });
  }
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
  // Whether Packdeck rests in the tray with no window, so a switch asks the engine before it opens one.
  resting: () => boolean;
  switchQuietly: (command: TraySwitch) => Promise<QuietAnswer>;
  // Whether the main window is currently visible to the person. Defaults to !resting().
  windowVisible?: () => boolean;
  // Whether Packdeck will keep running without a visible window (tray rest, macOS Dock, or minimized window) and should
  // raise an OS notification for an unanswered permission question. Defaults to resting().
  canNotify?: () => boolean;
  // Shows an OS notification for a waiting permission question and may return a function that dismisses it.
  notifyPermission?: (send: TraySend, notice: { title: string; body: string }, onClick: () => void) => (() => void) | void;
}

// While a window is open every tray switch goes through its own profile-switching handlers, so preview rules,
// ConfirmOff, error reporting, reload notices, and write serialization live in one place. With no window the engine
// decides, by the window's rule and stricter checks of its own, and switches only when no preview is due; anything
// else opens the window.
export function createTrayController(host: TrayControllerHost) {
  let snapshot: TraySnapshot | null = null;
  let sends: TraySend[] = [];
  let quitting = false;
  const held = createSnapshotHolder<Partial<TraySnapshot>>();
  const pending: TrayCommand[] = [];
  // Permission questions already announced while no window was visible, keyed by `${send}:${number}`, so closing a
  // window after an unanswered question announces it once without repeating on later closes or updates.
  const notified = new Set<string>();
  const activeNotices = new Map<string, () => void>();

  const dismissNotice = (key: string) => {
    const dismiss = activeNotices.get(key);
    if (!dismiss) return;
    activeNotices.delete(key);
    try { dismiss(); } catch { /* The desktop notification may already be closed. */ }
  };

  const dismissAllNotices = () => {
    for (const key of [...activeNotices.keys()]) dismissNotice(key);
  };

  const isVisible = () => (host.windowVisible ? host.windowVisible() : !host.resting());
  const mayNotify = () => !quitting && (host.canNotify ? host.canNotify() : host.resting());

  // False when the answer builds on a version the tray does not hold, so its own small state must be asked for.
  const updateSnapshot = (value: unknown): boolean => {
    if (!value || typeof value !== "object") return true;
    const candidate = held.take(value);
    if (!candidate) return false;
    if (!Array.isArray(candidate.profiles)) return true;
    snapshot = candidate as TraySnapshot;
    host.onMenuChange();
    return true;
  };

  // The small answer the menu needs while no window reads the snapshot. The held version stays, so the window's next
  // partial answer still has its base.
  const updateState = (state: TraySnapshot): void => {
    snapshot = state;
    host.onMenuChange();
  };

  const open = (command: TrayCommand) => {
    host.showWindow();
    if (!host.sendIfReady(command)) {
      if (command.kind === "openSend") {
        // Keep only the latest navigation target if the user clicks a tray Send item or notification repeatedly before load.
        for (let i = pending.length - 1; i >= 0; i--) {
          if (pending[i].kind === "openSend") pending.splice(i, 1);
        }
      }
      pending.push(command);
    }
  };

  const openSend = (send: TraySend) => {
    open({ kind: "openSend", send: send.send, target: send.target, scope: send.scope });
  };

  const syncNotifications = () => {
    const currentKeys = new Set<string>();
    for (const item of sends) {
      if (item.permission) currentKeys.add(`${item.send}:${item.permission.number}`);
    }
    for (const key of [...activeNotices.keys()]) {
      if (!currentKeys.has(key)) dismissNotice(key);
    }
    for (const key of [...notified]) {
      if (!currentKeys.has(key)) notified.delete(key);
    }
    if (quitting || isVisible()) {
      dismissAllNotices();
      return;
    }
    if (!mayNotify()) return;
    for (const item of sends) {
      if (!item.permission) continue;
      const key = `${item.send}:${item.permission.number}`;
      if (notified.has(key)) continue;
      notified.add(key);
      const dismiss = host.notifyPermission?.(item, permissionNotice(item), () => openSend(item));
      if (typeof dismiss === "function") activeNotices.set(key, dismiss);
    }
  };

  const updateSends = (next: readonly TraySend[]): void => {
    sends = [...next];
    host.onMenuChange();
    syncNotifications();
  };

  const windowVisibilityChanged = (): void => {
    syncNotifications();
  };

  const beginQuit = (): void => {
    quitting = true;
    dismissAllNotices();
  };

  // One quiet switch at a time, in the order they were pressed.
  let quiet: Promise<void> = Promise.resolve();
  const dispatch = (command: TraySwitch) => {
    if (!host.resting()) return open(command);
    quiet = quiet.then(async () => {
      // An earlier press may have opened the window by now.
      if (!host.resting()) return open(command);
      const answer = await host.switchQuietly(command);
      if ("failed" in answer) open({ kind: "failed", message: answer.failed, ...(answer.notes?.length ? { notes: answer.notes } : {}) });
      else if (!answer.switched) open({ ...command, preview: true, ...(answer.notes?.length ? { notes: answer.notes } : {}) });
    }).catch((error: unknown) => open({ kind: "failed", message: error instanceof Error ? error.message : String(error) }));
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
      open({ kind: "confirmOff" });
    },
    openSend,
    showWindow: () => host.showWindow(),
    quit: () => host.quit(),
  };

  return {
    actions,
    openSend,
    updateSnapshot,
    updateState,
    updateSends,
    windowVisibilityChanged,
    beginQuit,
    menuTemplate: () => buildTrayMenuTemplate(snapshot, actions, sends),
    tooltip: () => trayTooltip(snapshot, sends),
    takePending: (): TrayCommand[] => pending.splice(0),
    get snapshot() { return snapshot; },
    get sends(): readonly TraySend[] { return sends; },
  };
}

// Keeps the menu up to date: from the window's own answers, or by a small request of its own. Never asks for a
// snapshot: the engine takes one as what the window shows, and stays quiet about a change that one already holds.
export function createTrayFollower(
  tray: ReturnType<typeof createTrayController>,
  request: (name: string, input: unknown) => Promise<Answer>,
  onRead: (notes: string[]) => void,
) {
  const refresh = async (): Promise<void> => {
    const answer = await request("packdeck.tray.state", {});
    if (answer.ok) tray.updateState(answer.value as TraySnapshot);
    onRead(answer.notes ?? []);
  };
  return {
    refresh,
    // Takes a snapshot the window was answered. One that does not fit is not kept, so the library kept for the next
    // launch stays the last one that did.
    shown(value: unknown, keep: (library: TraySnapshot) => void): void {
      // Not awaited, so the window's own answer never waits for the tray's.
      if (!tray.updateSnapshot(value)) void refresh();
      else if (tray.snapshot) keep(tray.snapshot);
    },
  };
}
