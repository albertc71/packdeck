// Agents' own folders, such as ~/.claude, and folders in them that Packdeck cannot look inside.
import fs from "node:fs";
import path from "node:path";
import { insideSource, resolveHarnessHomes } from "./paths.ts";
import { filesInLostFolders, waitingPath } from "./plugin-writes.ts";
import { isGone, type DiscoverOptions } from "./skills.ts";
import type { Homes, StateFile } from "./types.ts";

export interface ClosedFolder {
  path: string;
  error: NodeJS.ErrnoException;
  // Where Packdeck keeps what it still has to put back there, for a folder that is not closed but gone or another one now.
  record?: string;
  // Set for a folder that opens but holds nothing, though Packdeck has something in it on record.
  emptied?: true;
}

let showing = false;
let shownEmptied: ClosedFolder[] = [];
let leftOut: ClosedFolder[] = [];

// For work that only shows what is on this computer: an agent's own folder, or a folder inside its agents folder, that
// Packdeck cannot look inside then reads as empty and everything else still shows. So whoever lists things in this also
// names closedAgentFolders and each folder a scan reports through unopened. Every write runs outside it, because
// taking any unreadable folder for empty could drop Packdeck's record of what it wrote there. work is synchronous, so no
// write in this process runs meanwhile.
// An agent whose folder is among emptied is shown like one whose folder is closed: what Packdeck wrote there and the
// settings that decide what the agent loads are out of sight, not gone. Work inside that names none keeps those named
// around it.
export function whileShowing<T>(work: () => T, emptied: ClosedFolder[] = shownEmptied): T {
  const outer = { showing, shownEmptied };
  showing = true;
  shownEmptied = emptied;
  try {
    return work();
  } finally {
    ({ showing, shownEmptied } = outer);
  }
}

export const isShowing = (): boolean => showing;

// For a switch or Restore while an agent's own folder is closed, lost or emptied. Only the folders found so before it
// started read as absent, for as long as it runs: one that opens meanwhile stays left out, since part of the work has
// already passed it by, and one that closes meanwhile stops the work, which then rolls back. Whatever Packdeck has on
// record about a place where isLeftOut is true must stay on record, because it cannot see whether that is still so.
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

export function couldNotOpen(folder: ClosedFolder): string {
  if (folder.record) return `Packdeck still has to put back what a stopped change wrote in ${folder.path}, and that folder is gone or is another one now`;
  if (folder.emptied) return `Packdeck found ${folder.path} empty`;
  return `Packdeck could not open ${folder.path} (${folder.error.code})`;
}

export const isLeftOut = (target: string): boolean => leftOut.length > 0 && insideClosed(leftOut, target);

// The folder left out that holds target, for a message that has to name it.
export const leftOutAt = (target: string): ClosedFolder | undefined => leftOut.find((folder) => insideClosed([folder], target));

// For whatever writes at target itself, such as something of the person's it puts back. A closed folder refuses that, but
// the folder that stands in for one that is gone, or an emptied one, would take it, and hide it once the agent's own is back.
export function refuseLeftOut(target: string): void {
  const folder = leftOutAt(target);
  if (folder) throw new Error(couldNotOpen(folder));
}

// The folder found empty that keeps what is in folder out of sight, if one does.
export const emptiedWhileShowing = (folder: string): string | undefined => showing ? shownEmptied.find((empty) => insideClosed([empty], folder))?.path : undefined;

export const closedWhileShowing = (folder: string): boolean => showing && (closedBy(folder) !== undefined || emptiedWhileShowing(folder) !== undefined);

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

// The agents' own folders, each by the name its agent uses; one can hold another's.
export function agentFolders(homes: Homes): string[] {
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

// One that cannot be read names nothing here: the work that needs it reports it.
function placesIn<T>(home: string, file: string, places: (record: T) => string[]): string[] {
  try {
    return places(JSON.parse(fs.readFileSync(path.join(home, file), "utf8")) as T).filter((place) => typeof place === "string");
  } catch {
    return [];
  }
}

// The files and folders named by each record Packdeck keeps beside the settings journals in state.json.
export function placesBesideJournals(home: string): string[] {
  return [
    ...["disabled/manifest.json", "disabled/entities.json"].flatMap((file) => placesIn<{ originalPath: string }[]>(home, file, (items) => items.map((item) => item.originalPath))),
    ...placesIn<{ sourceFile: string }[]>(home, "disabled-hooks.json", (items) => items.map((item) => item.sourceFile)),
    ...placesIn<{ entries: { sourceFile: string }[] }>(home, "disabled-mcp.json", ({ entries }) => entries.map((entry) => entry.sourceFile)),
    ...placesIn<{ entries: { file: string }[] }>(home, "translated-mcp.json", ({ entries }) => entries.map((entry) => entry.file)),
  ];
}

// Where Packdeck wrote in the agents' folders, or moved something out of them, by each record it keeps of that.
// harness-switches.json is left out, as it names settings only of agents a person added, which no profile switch writes
// and Restore keeps on record while they are missing.
function recordedPlaces(home: string): string[] {
  return [
    ...placesIn<StateFile>(home, "state.json", (state) => [...Object.values(state.files).map((book) => book.path), ...Object.keys(state.grokPlugins ?? {}), ...Object.keys(state.antigravityCopies ?? {})]),
    ...placesBesideJournals(home),
  ];
}

// Whether folder, which is there, holds nothing. Only its first entry is asked for, because a folder of an agent's can be
// large and a refresh follows none of the names in it.
function holdsNothing(folder: string): boolean {
  try {
    const entries = fs.opendirSync(folder);
    try {
      return entries.readSync() === null;
    } finally {
      entries.closeSync();
    }
  } catch {
    return false;
  }
}

// The empty folder that stands where folder should be: itself, or the nearest one above it that is there, such as the one a
// drive is mounted on. A link into a drive that is out is named as the link, since that is the name its agent uses. asks
// says whether a folder is worth looking into. followed holds the links on the way: a target such as gone/../link can lead
// back to its own link though the system finds only a missing folder.
function emptyAt(folder: string, asks: { onRecord: (at: string) => boolean; holdsKnown: (at: string) => boolean }, followed: string[] = []): string | undefined {
  for (let at = folder; ; at = path.dirname(at)) {
    let target: string;
    try {
      if (fs.statSync(at, { throwIfNoEntry: false })) return asks.onRecord(at) && !asks.holdsKnown(at) && holdsNothing(at) ? at : undefined;
      target = fs.readlinkSync(at);
    } catch (error) {
      // Only a folder that is gone is looked for further up. One that is closed, or a link that leads back to itself, is not.
      if (!isGone(error) || path.dirname(at) === at) return undefined;
      continue;
    }
    if (followed.includes(at)) return undefined;
    // Packdeck's record can name what was there by the link alone, so where it leads is not held against the record too.
    return asks.onRecord(at) && emptyAt(path.resolve(path.dirname(at), target), { ...asks, onRecord: () => true }, [...followed, at]) ? at : undefined;
  }
}

// Each agent's folder that holds nothing although Packdeck has something in it on record. A drive that drops out leaves it
// so, and so does someone who clears it; nothing tells the two apart. Taken for a folder never written in, it would be set
// up afresh and the record of what is in the real one dropped, so it is left out until it holds something again.
// showing also counts what a stopped change still has to put back, which a switch names by that record instead, and leaves
// one that lists no names but refuses to look at any to closedAgentFolders, so that it is not named twice.
// Every refresh asks this, so it looks only into folders the record names, and never into one that Packdeck's folder or
// another agent's shows to hold something: above an agent that is not here, that is the person's whole home folder.
export function emptiedAgentFolders(home: string, homes: Homes, { showing = false } = {}): ClosedFolder[] {
  const recorded = [...new Set([...recordedPlaces(home), ...(showing ? filesInLostFolders(home) : [])].map((file) => path.dirname(file)))];
  if (recorded.length === 0) return [];
  const folders = agentFolders(homes);
  const named = (at: string): ClosedFolder => ({ path: at, error: Object.assign(new Error(`${at} is empty`), { code: "ENOENT" }), emptied: true });
  const asks = {
    onRecord: (at: string) => {
      const folder = named(at);
      const places = [folder, ...resolvedPlace(folder)];
      return recorded.some((place) => insideClosed(places, place));
    },
    holdsKnown: (at: string) => [home, ...folders].some((known) => known !== at && insideSource(known, at) && fs.existsSync(known)),
  };
  const empty = [...new Set(folders.flatMap((folder) => emptyAt(folder, asks) ?? []))];
  return empty.filter((at) => !showing || !closedBy(at)).map(named);
}

// The folders a switch, a change set and Restore leave out: the closed ones, the emptied ones, and each agent's folder
// where Packdeck still has to put back what a stopped change wrote but that is gone or another one now, such as the empty
// one a drive was mounted on. A change made there would be lost, or undone, when the folder comes back.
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
  return [...found, ...emptiedAgentFolders(home, homes).filter((folder) => !insideClosed(found.flatMap(places), folder.path))];
}

// The skill scan also meets the folders inside a closed one, which its name covers.
export const insideClosed = (closed: ClosedFolder[], target: string): boolean => closed.some((folder) => insideSource(target, folder.path));
