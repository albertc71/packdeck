// Agents' own folders, such as ~/.claude, and folders in them that Packdeck cannot look inside.
import fs from "node:fs";
import path from "node:path";
import { insideSource, resolveHarnessHomes } from "./paths.ts";
import { isGone, type DiscoverOptions } from "./skills.ts";
import type { Homes } from "./types.ts";

export interface ClosedFolder {
  path: string;
  error: NodeJS.ErrnoException;
}

let showing = false;

// For work that only shows what is on this computer: an agent's own folder, or a folder inside its agents folder, that
// Packdeck cannot look inside then reads as empty and everything else still shows. So whoever lists things in this also
// names closedAgentFolders and each folder a scan reports through unopened. Every write runs outside it and stops at
// such a folder, because taking it for empty could drop Packdeck's record of what it wrote there. work is synchronous,
// so no write in this process runs meanwhile.
export function whileShowing<T>(work: () => T): T {
  const outer = showing;
  showing = true;
  try {
    return work();
  } finally {
    showing = outer;
  }
}

export const isShowing = (): boolean => showing;

export const closedWhileShowing = (folder: string): boolean => showing && closedBy(folder) !== undefined;

// The error that keeps Packdeck from looking inside folder, if one does. Asking about a name inside is what tells: a
// folder without search permission can still be found, and even listed. A folder that is not there is not closed.
export function closedBy(folder: string): NodeJS.ErrnoException | undefined {
  try {
    fs.lstatSync(path.join(folder, "skills"), { throwIfNoEntry: false });
    return undefined;
  } catch (error) {
    return isGone(error) ? undefined : (error as NodeJS.ErrnoException);
  }
}

// The outermost closed folder that keeps Packdeck from looking inside folder, if one does.
export function outermostClosed(folder: string): ClosedFolder | undefined {
  const error = closedBy(folder);
  if (!error) return undefined;
  let outermost = folder;
  for (let above = path.dirname(folder); above !== outermost && closedBy(above); above = path.dirname(above)) outermost = above;
  return { path: outermost, error };
}

// What is directly in folder, or nothing when it is not there or cannot be opened, which unopened then hears.
export function folderEntries(folder: string, unopened: DiscoverOptions["unopened"]): fs.Dirent[] {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(folder, { withFileTypes: true });
  } catch (error) {
    if (!isGone(error)) unopened?.(folder, error as NodeJS.ErrnoException);
    return [];
  }
  // A folder without search permission can still be listed, but nothing in it can be read.
  const closed = unopened && closedBy(folder);
  if (!closed) return entries;
  unopened(folder, closed);
  return [];
}

// Tells unopened of an entry of folder that is itself a folder Packdeck cannot look inside. A link that cannot be followed
// counts as a folder unless its name matches file, and one that only leads back to itself holds nothing.
export function reportClosedEntry(folder: string, entry: fs.Dirent, file: RegExp, unopened: DiscoverOptions["unopened"]): void {
  if (!unopened || !(entry.isDirectory() || (entry.isSymbolicLink() && !file.test(entry.name)))) return;
  const full = path.join(folder, entry.name);
  const error = closedBy(full);
  if (error && error.code !== "ELOOP") unopened(full, error);
}

// Each folder is named once, by the outermost closed one: with ~/.config closed, nothing can say whether
// ~/.config/opencode is there. A person's custom folders are not agents' own, and the skill scan names those itself.
export function closedAgentFolders(homes: Homes): ClosedFolder[] {
  const { userHome: _user, grokSystem: _system, ...agentHomes } = resolveHarnessHomes(homes);
  const closed = new Map<string, NodeJS.ErrnoException>();
  for (const folder of [...Object.values(agentHomes), ...homes.skillRoots.filter((root) => !root.custom).map((root) => path.dirname(root.path)), ...(homes.unresolvedParents ?? [])]) {
    const found = outermostClosed(folder);
    if (found && !closed.has(found.path)) closed.set(found.path, found.error);
  }
  return [...closed].map(([at, error]) => ({ path: at, error }));
}

// The skill scan also meets the folders inside a closed one, which its name covers.
export const insideClosed = (closed: ClosedFolder[], target: string): boolean => closed.some((folder) => insideSource(target, folder.path));
