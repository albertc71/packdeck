// Agents' own folders, such as ~/.claude, and folders in them that Packdeck cannot look inside.
import fs from "node:fs";
import path from "node:path";
import { insideSource, resolveHarnessHomes } from "./paths.ts";
import { filesInLostFolders, waitingPath } from "./plugin-writes.ts";
import { isGone, type DiscoverOptions } from "./skills.ts";
import type { Homes } from "./types.ts";

export interface ClosedFolder {
  path: string;
  error: NodeJS.ErrnoException;
  // Where Packdeck keeps what it still has to put back there, for a folder that is not closed but gone or another one now.
  record?: string;
}

let showing = false;
let leftOut: ClosedFolder[] = [];

// For work that only shows what is on this computer: an agent's own folder, or a folder inside its agents folder, that
// Packdeck cannot look inside then reads as empty and everything else still shows. So whoever lists things in this also
// names closedAgentFolders and each folder a scan reports through unopened. Every write runs outside it, because
// taking any unreadable folder for empty could drop Packdeck's record of what it wrote there. work is synchronous, so no
// write in this process runs meanwhile.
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

// For a switch or Restore while an agent's own folder is closed or lost. Only the folders found so before it started read as
// absent, for as long as it runs: one that opens meanwhile stays left out, since part of the work has already passed it
// by, and one that closes meanwhile stops the work, which then rolls back. Whatever Packdeck has on record about a place
// where isLeftOut is true must stay on record, because it cannot see whether that is still so.
export function leavingOut<T>(closed: ClosedFolder[], work: () => T): T {
  const outer = leftOut;
  leftOut = [...outer, ...closed.flatMap((folder) => [folder, ...resolvedPlace(folder)])];
  try {
    return work();
  } finally {
    leftOut = outer;
  }
}

// Packdeck's record names the resolved place of a file, so a folder behind a link is left out under both names.
function resolvedPlace(folder: ClosedFolder): ClosedFolder[] {
  try {
    const place = fs.realpathSync(folder.path);
    return place === folder.path ? [] : [{ ...folder, path: place }];
  } catch {
    try {
      return [{ ...folder, path: path.resolve(path.dirname(folder.path), fs.readlinkSync(folder.path)) }];
    } catch {
      return [];
    }
  }
}

export const couldNotOpen = (folder: ClosedFolder): string => folder.record
  ? `Packdeck still has to put back what a stopped change wrote in ${folder.path}, and that folder is gone or is another one now`
  : `Packdeck could not open ${folder.path} (${folder.error.code})`;

export const leavesFoldersOut = (): boolean => leftOut.length > 0;
export const isLeftOut = (target: string): boolean => leftOut.length > 0 && insideClosed(leftOut, target);

// The folder left out that holds target, for a message that has to name it.
export const leftOutAt = (target: string): ClosedFolder | undefined => leftOut.find((folder) => insideClosed([folder], target));

// For whatever puts something of the person's back at target. A closed folder refuses that by itself, but the folder that
// stands in for one that is gone would take it, and hide it once the agent's own is back.
export function refuseLeftOut(target: string): void {
  const folder = leftOutAt(target);
  if (folder) throw new Error(couldNotOpen(folder));
}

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

function agentFolders(homes: Homes): string[] {
  const { userHome: _user, grokSystem: _system, ...agentHomes } = resolveHarnessHomes(homes);
  return [...Object.values(agentHomes), ...homes.skillRoots.filter((root) => !root.custom).map((root) => path.dirname(root.path)), ...(homes.unresolvedParents ?? [])];
}

// Each folder is named once, by the outermost closed one: with ~/.config closed, nothing can say whether
// ~/.config/opencode is there. A person's custom folders are not agents' own, and the skill scan names those itself.
export function closedAgentFolders(homes: Homes): ClosedFolder[] {
  const closed = new Map<string, NodeJS.ErrnoException>();
  for (const folder of agentFolders(homes)) {
    const found = outermostClosed(folder);
    if (found && !closed.has(found.path)) closed.set(found.path, found.error);
  }
  return [...closed].map(([at, error]) => ({ path: at, error }));
}

// The folders a switch, a change set and Restore leave out: the closed ones, and each agent's folder where Packdeck still has to
// put back what a stopped change wrote but that is gone or another one now, such as the empty one a drive was mounted on. A
// change made there would be lost, or undone, when the folder comes back.
export function foldersToLeaveOut(home: string, homes: Homes): ClosedFolder[] {
  const found = closedAgentFolders(homes);
  const places = (folder: ClosedFolder) => [folder, ...resolvedPlace(folder)];
  for (const file of filesInLostFolders(home)) {
    if (insideClosed(found.flatMap(places), file)) continue;
    const lost = (at: string): ClosedFolder => ({ path: at, error: Object.assign(new Error(`${at} is not the folder it was`), { code: "ENOENT" }), record: waitingPath(home) });
    // The innermost one, since one agent's folder can hold another's.
    const [own] = agentFolders(homes).map(lost).filter((folder) => insideClosed(places(folder), file)).sort((a, b) => b.path.length - a.path.length);
    found.push(own ?? lost(path.dirname(file)));
  }
  return found;
}

// The skill scan also meets the folders inside a closed one, which its name covers.
export const insideClosed = (closed: ClosedFolder[], target: string): boolean => closed.some((folder) => insideSource(target, folder.path));
