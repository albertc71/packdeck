import fs from "node:fs";
import path from "node:path";
import { closedBy, closedWhileShowing, emptiedWhileShowing, isLeftOut, isLeftOutFile, isShowing, type ClosedFolder } from "./closed-folders.ts";
import { blockedByPlainFile } from "./paths.ts";
import { isGone } from "./skills.ts";
import { readingLibrary, settingsRead } from "./store.ts";
import type { HarnessId, Homes } from "./types.ts";

import { HARNESSES, type HarnessSpec } from "./harness-registry.ts";
export { HARNESSES, configReadersOfRoot, readersOfRoot, type HarnessSpec } from "./harness-registry.ts";

// Settings-backed agents whose settings home (or an ancestor of it) is a confirmed plain file cannot hold settings
// or plugins; share this check across inventory, named switches, and apply.
export function blockedSettingsAgents(homes: Homes, specs = HARNESSES): Set<HarnessId> {
  const homeScope = homes.userHome ?? "";
  return new Set(
    specs
      .filter((spec) => spec.settings && homes[spec.settings.home] && blockedByPlainFile(homes[spec.settings.home]!, homeScope))
      .map((spec) => spec.id),
  );
}

// Roots more than one harness reads: a copy placed there loads once in each of them, so a second copy of the same
// skill anywhere those harnesses read would load twice.
function sharedRoots(specs: HarnessSpec[]): string[] {
  const counts = new Map<string, number>();
  for (const spec of specs) for (const root of spec.reads) counts.set(root, (counts.get(root) ?? 0) + 1);
  return [...counts].filter(([, count]) => count > 1).map(([root]) => root);
}

export interface HarnessReport {
  id: HarnessId;
  label: string;
  display: string;
  short: string;
  oldNames?: string[];
  formerly?: string;
  logo?: string;
  mark?: string;
  manifest?: boolean;
  reload: string;
  profile: HarnessSpec["profile"];
  restore: HarnessSpec["restore"];
  hooks?: string[];
  agents?: string[];
  own: string[];
  infinitary: boolean;
  command?: string;
  // True when the harness's own folder, or a skill folder only it reads, is a folder on this computer; for an agent added
  // from a manifest, any skill folder the manifest names. Packdeck does not look for the program itself.
  folderFound: boolean;
  // The folder that decides folderFound is closed, or while showing emptied, so Packdeck cannot tell what this agent has.
  folderClosed?: true;
  // Beside folderClosed: the folders found empty that keep this agent's own out of sight. One can be above the agent's own,
  // and the same one as another agent's.
  emptiedFolders?: string[];
  settingsFile?: string;
  // switch says how Packdeck turns a skill in that root off for this harness: through the harness's settings, or by moving
  // the folder, which every harness that reads the root sees.
  roots: { id: string; path: string; exists: boolean; shared: boolean; switch: "settings" | "folders" }[];
}

// A file where an agent's folder belongs does not make the agent found: switching for it could move a folder another
// agent reads. statSync, not lstatSync: for a path under a file, lstatSync throws ENOTDIR even with throwIfNoEntry false.
export const isFolder = (dir: string): boolean => {
  if (isLeftOut(dir)) return false;
  try {
    return fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory() ?? false;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOTDIR" || isShowing()) return false;
    throw error;
  }
};

// While showing, a folder Packdeck cannot look inside does not make its agent found: what is shown for an agent comes
// from the settings in there.
export const isOpenFolder = (dir: string): boolean => isFolder(dir) && !closedWhileShowing(dir);

const geminiCliFolder = (homes: Homes): string => homes.geminiCli ?? path.join(homes.userHome ?? path.dirname(homes.claude), ".gemini");
const GEMINI_CLI_FILES = ["settings.json", "GEMINI.md"] as const;

// Stops at the first regular file so a valid settings.json avoids reading GEMINI.md; otherwise records every entry
// that failed with a non-missing error so callers outside showing can name it.
function scanGeminiCliFiles(folder: string): { found: boolean; unreadable: ClosedFolder[] } {
  const unreadable: ClosedFolder[] = [];
  for (const name of GEMINI_CLI_FILES) {
    const file = path.join(folder, name);
    if (isLeftOutFile(file)) continue;
    try {
      if (fs.statSync(file, { throwIfNoEntry: false })?.isFile()) return { found: true, unreadable: [] };
    } catch (error) {
      if (!isGone(error)) unreadable.push({ path: file, error: error as NodeJS.ErrnoException });
    }
  }
  return { found: false, unreadable };
}

// Marker files inside an open Gemini CLI folder that could not be checked when neither file confirms Gemini CLI is here.
export function unreadableGeminiCliFiles(homes: Homes): ClosedFolder[] {
  const folder = geminiCliFolder(homes);
  if (isLeftOut(folder) || closedBy(folder) || !isFolder(folder)) return [];
  return scanGeminiCliFiles(folder).unreadable;
}

const isRegularFile = (file: string): boolean => {
  try {
    return fs.statSync(file, { throwIfNoEntry: false })?.isFile() ?? false;
  } catch (error) {
    if (isGone(error)) return false;
    throw error;
  }
};

// Antigravity keeps its own settings under ~/.gemini as well, so that folder alone does not show Gemini CLI was used
// here; Gemini CLI's own settings.json or GEMINI.md beside it does.
export function geminiCliFound(homes: Homes): boolean {
  const folder = geminiCliFolder(homes);
  return isOpenFolder(folder) && GEMINI_CLI_FILES.some((name) => {
    const file = path.join(folder, name);
    if (isLeftOutFile(file)) return false;
    if (isShowing() && !readingLibrary()) {
      try { return isRegularFile(file); }
      catch { return false; }
    }
    return settingsRead(file, () => isRegularFile(file), () => false);
  });
}

// Harness-owned home directories outside settings-backed harnesses so hook-only or agent-only
// setups for Copilot CLI, Kimi Code, OpenCode, and the Grok Build desktop app are also live-detected.
function ownHomeDirs(spec: HarnessSpec, homes: Homes): string[] {
  const dirs: string[] = [];
  const settingsHome = spec.settings ? homes[spec.settings.home] : undefined;
  if (settingsHome) dirs.push(settingsHome);
  if (spec.id === "copilot" && homes.copilot) dirs.push(homes.copilot);
  if (spec.id === "kimi") {
    if (homes.kimi) dirs.push(homes.kimi);
    if (homes.kimiCode) dirs.push(homes.kimiCode);
  }
  if (spec.id === "opencode" && homes.opencode) dirs.push(homes.opencode);
  if (spec.id === "cursor" && homes.cursor) dirs.push(homes.cursor);
  return dirs;
}

// What Packdeck sees of each harness on this computer, from the folders it already resolves; it runs nothing.
export function harnessReports(homes: Homes, specs = HARNESSES): HarnessReport[] {
  const shared = new Set(sharedRoots(specs));
  const blocked = blockedSettingsAgents(homes, specs);
  const rootsById = new Map(homes.skillRoots.map((root) => [root.id, root]));
  return specs.filter((spec) => spec.id !== "custom").map((spec) => {
    const roots = spec.reads.flatMap((id) => {
      const root = rootsById.get(id);
      return root ? [{ id, path: root.path, exists: isFolder(root.path), shared: shared.has(id), switch: spec.configRoots.includes(id) ? ("settings" as const) : ("folders" as const) }] : [];
    });
    const home = spec.settings && homes[spec.settings.home];
    const deciding = spec.id === "gemini-cli" ? [geminiCliFolder(homes)] : ownHomeDirs(spec, homes);
    // A manifest names its skill folders, and Packdeck checked each is a folder, so a shared one counts for it too.
    const owned = roots.filter((root) => spec.own.includes(root.id) || Boolean(spec.manifest));
    const folderFound = !blocked.has(spec.id) && !(home && (isLeftOut(home) || closedWhileShowing(home))) && (spec.id === "gemini-cli" ? geminiCliFound(homes) : ownHomeDirs(spec, homes).some(isOpenFolder) || owned.some((root) => root.exists));
    const closed = !folderFound && deciding.some(closedBy);
    const emptied = folderFound || closed ? [] : [...new Set([...deciding, ...owned.map((root) => path.dirname(root.path))].flatMap((folder) => emptiedWhileShowing(folder) ?? []))];
    return {
      id: spec.id,
      label: spec.label,
      short: spec.short, display: spec.display, oldNames: spec.oldNames, formerly: spec.formerly, own: spec.own,
      manifest: spec.manifest, mark: spec.mark, logo: spec.logo, reload: spec.reload, profile: spec.profile, restore: spec.restore,
      hooks: spec.hooks, agents: spec.agents,
      infinitary: spec.infinitary,
      ...(spec.command ? { command: spec.command } : {}),
      folderFound,
      ...(closed || emptied.length ? { folderClosed: true as const } : {}),
      ...(emptied.length ? { emptiedFolders: emptied } : {}),
      ...(home && spec.settings ? { settingsFile: path.join(home, spec.settings.file) } : {}),
      roots,
    };
  });
}

const SHARED_FOLDER_AGENTS: HarnessId[] = ["claude", "codex", "antigravity", "grok", "cursor", "copilot", "kimi", "opencode"];

// While showing shared subagents, leave out an agent whose own folder is closed: the settings that could keep it from loading are in there.
export function sharedFolderAgents(homes: Homes): HarnessId[] {
  if (!isShowing()) return [...SHARED_FOLDER_AGENTS];
  const closed = new Set(harnessReports(homes).filter((report) => report.folderClosed).map((report) => report.id));
  return SHARED_FOLDER_AGENTS.filter((id) => !closed.has(id));
}

// Built-in agents whose folder Packdeck did not find. A skill or profile switch acts only for found agents, so
// switching never creates a missing agent's settings or moves a folder for it. An agent added from a manifest is never
// in this set: its manifest is the person's word that it is there.
export function absentAgents(homes: Homes): Set<HarnessId> {
  return new Set(harnessReports(homes).filter((report) => !report.folderFound).map((report) => report.id));
}

// Reuses inactiveAgents so apply, dedupe and Plugins change sets skip absent built-in agents through the same path as paused agents.
export function withPresentAgents(homes: Homes): Homes {
  const missing = absentAgents(homes);
  if (!missing.size) return homes;
  return { ...homes, inactiveAgents: [...new Set([...(homes.inactiveAgents ?? []), ...missing])] };
}
