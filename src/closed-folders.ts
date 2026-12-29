// Agents' own folders, such as ~/.claude, and folders in them that Packdeck cannot look inside.
import fs from "node:fs";
import path from "node:path";
import { insideSource, resolveHarnessHomes } from "./paths.ts";
import { filesInLostFolders, waitingPath } from "./plugin-writes.ts";
import { resolveLinks, spellOut, stepsBack } from "./resolve-links.ts";
import { isGone, type DiscoverOptions } from "./skills.ts";
import type { Homes, StateFile } from "./types.ts";

export interface ClosedFolder {
  path: string;
  error: NodeJS.ErrnoException;
  // Where Packdeck keeps what it still has to put back there, for a folder that is not closed but gone or another one now.
  record?: string;
  // Set for a folder that opens but holds nothing, or that is not there, though Packdeck has something in it on record.
  emptied?: true;
  missing?: true;
  // Where a profile was written in it, when its links no longer lead there.
  recordedAt?: string[];
}

let showing = false;
let shownEmptied: ClosedFolder[] = [];
let leftOut: { folder: ClosedFolder; places: string[] }[] = [];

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

// For a switch or Restore while an agent's own folder is closed, lost, emptied or missing. Only the folders found so
// before it started read as absent, for as long as it runs: one that opens meanwhile stays left out, since part of the
// work has already passed it by, and one that closes meanwhile stops the work, which then rolls back. Whatever Packdeck
// has on record about a place where isLeftOut is true must stay on record, because it cannot see whether that is still so.
// Files passed as files are added by their own path without placesOf, so a link pointing into another agent's
// folder cannot hide an error there.
export function leavingOut<T>(closed: ClosedFolder[], work: () => T, files: ClosedFolder[] = []): T {
  const outer = leftOut;
  leftOut = [...outer, ...closed.map((folder) => ({ folder, places: placesOf(folder) })), ...files.map((folder) => ({ folder, places: [folder.path] }))];
  try {
    return work();
  } finally {
    leftOut = outer;
  }
}

// Packdeck's record names the resolved place of a file, so a folder behind a link is left out under every name it has there.
function placesOf({ path: folder, recordedAt = [] }: ClosedFolder): string[] {
  try {
    return [folder, resolveLinks(folder), ...recordedAt];
  } catch {
    return [folder, follow(folder).place, ...recordedAt];
  }
}

const insidePlaces = (places: string[], target: string): boolean => places.some((place) => insideSource(target, place));

// Where target leads, by every link on the way, as far as that way can be followed when its end is not there. there is the
// deepest folder on it that is, or the root of a drive that is out, unless the way is closed, ends at a file or leads in a
// circle.
function follow(target: string, lookingForGap = false): { place: string; there?: string } {
  let place = path.resolve(target);
  try {
    // No more links are followed than Linux itself follows, even if a link changes during the lookup.
    for (let links = 0; links <= 40; links++) {
      let there = place;
      let entry = entryAt(there);
      for (; !entry && path.dirname(there) !== there; entry = entryAt(there)) there = path.dirname(there);
      const rest = path.relative(there, place);
      if (!entry?.isSymbolicLink()) {
        const real = entry ? fs.realpathSync.native(there) : there;
        return { place: path.join(real, rest), ...(entry && !entry.isDirectory() ? {} : { there: real }) };
      }
      // A relative link starts from the folder that really holds it, which can be reached through a linked folder.
      const led = spellOut(fs.realpathSync.native(path.dirname(there)), fs.readlinkSync(there));
      if (stepsBack(led)) {
        // A missing step before .. can still tell Restore which drive is out, but never which folder the link led to.
        const missing = lookingForGap && missingFrom(led);
        // ENOTDIR can leave .. just after a link to a file. Joining that suffix would invent a reachable folder.
        if (!missing || stepsBack(missing)) return { place };
        place = missing;
      } else {
        place = path.join(led, rest);
      }
    }
  } catch {
    // Closed on the way, so place is as far as it could be followed.
  }
  return { place };
}

function entryAt(target: string): fs.Stats | undefined {
  try {
    return fs.lstatSync(target);
  } catch (error) {
    if (isGone(error)) return undefined;
    throw error;
  }
}

export function couldNotOpen(folder: ClosedFolder): string {
  if (folder.record) return `Packdeck still has to put back what a stopped change wrote in ${folder.path}, and that folder is gone or is another one now`;
  if (folder.emptied) return `Packdeck found ${folder.path} empty`;
  if (folder.missing) return `Packdeck found ${folder.path} missing`;
  return `Packdeck could not open ${folder.path} (${folder.error.code})`;
}

export const isLeftOut = (target: string): boolean => leftOutAt(target) !== undefined;

// The folder or file left out that holds target, for a message that has to name it.
export const leftOutAt = (target: string): ClosedFolder | undefined => leftOut.find(({ places }) => insidePlaces(places, target))?.folder;

// For whatever writes at target itself, such as something of the person's it puts back. A closed folder refuses that, but
// the folder that stands in for one that is gone, or an emptied one, would take it, and a missing one would be made for it.
// Either hides it once the agent's own is back.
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

// The resolved place of each agent's folder a profile was written in.
const homesWritten = (home: string) => (["claude", "codex", "gemini", "grok"] as const).flatMap((agent) =>
  placesIn<StateFile>(home, "state.json", ({ agentHomes }) => agentHomes?.[agent] ?? []).map((place) => ({ agent, place })));

// The outermost folder on the way to folder that is not there, by the name its agent uses, so a link that leads nowhere is
// named as the link.
function missingFrom(folder: string): string | undefined {
  let missing: string | undefined;
  for (let at = folder; ; at = path.dirname(at)) {
    try {
      fs.statSync(at);
      return missing;
    } catch (error) {
      if (!isGone(error)) return undefined;
      missing = at;
    }
    if (path.dirname(at) === at) return missing;
  }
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

// Each gap that folder may be in, the wider one first, by the name its agent uses. The first counts only while empty holds
// nothing: that is the folder itself, or the nearest one above it that is there, such as the one a drive is mounted on. The
// second is the outermost folder that is missing. within is the folder that holds nothing now, and link is set when path is
// a link that leads nowhere.
function gapsAt(folder: string): { path: string; within: string; empty?: string; link?: boolean }[] {
  const missing = missingFrom(folder);
  if (!missing) return [{ path: folder, within: folder, empty: folder }];
  const { place, there } = follow(missing, true);
  if (!there) return [];
  const link = entryAt(missing) !== undefined;
  // On Windows a drive that is out takes its root with it, so nothing on it is there, whichever folder a link leads to.
  if (!entryAt(there)) return [{ path: missing, within: there, link }];
  const above = path.dirname(missing);
  return [
    link ? { path: missing, within: there, empty: there, link } : { path: above, within: there, empty: above },
    { path: missing, within: path.join(there, path.relative(there, place).split(path.sep)[0]), link },
  ];
}

// Each agent's folder that holds nothing, or is not there, although Packdeck has something in it on record. A drive that
// drops out leaves it so, and so does someone who clears or removes it; nothing tells them apart. Taken for a folder never
// written in, it would be set up afresh or its record dropped, so it is left out until it holds something again.
// showing also counts what a stopped change still has to put back, which a switch names by that record instead.
// Every refresh asks this, so it looks only into folders the record names, and never into one that Packdeck's folder or
// another agent's shows to hold something: above an agent that is not here, that is the person's whole home folder.
function lostAgentFolders(home: string, homes: Homes, showing = false): ClosedFolder[] {
  const recorded = [...new Set([...recordedPlaces(home), ...(showing ? filesInLostFolders(home) : [])].map((file) => path.dirname(file)))];
  if (recorded.length === 0) return [];
  const folders = agentFolders(homes);
  const holdsKnown = (at: string) => [home, ...folders].some((known) => known !== at && insideSource(known, at) && fs.existsSync(known));
  const lost = (folder: string): ClosedFolder | undefined => {
    for (const { path: at, within, empty, link } of gapsAt(folder)) {
      const found: ClosedFolder = {
        path: at,
        error: Object.assign(new Error(`${at} is ${empty ? "empty" : "missing"}`), { code: "ENOENT" }),
        ...(empty ? { emptied: true } : { missing: true }),
        // A link that is itself on a drive that is out cannot be followed, so the record says where it led.
        ...(link ? { recordedAt: homesWritten(home).filter(({ agent, place }) => insideSource(homes[agent], at) && insideSource(place, within)).map(({ place }) => place) } : {}),
      };
      const places = placesOf(found);
      if (recorded.some((place) => insidePlaces(places, place)) && (!empty || (!holdsKnown(empty) && holdsNothing(empty)))) return found;
    }
    return undefined;
  };
  return [...new Map(folders.flatMap((folder) => lost(folder) ?? []).map((folder) => [folder.path, folder])).values()];
}

// showing leaves one that lists no names but refuses to look at any to closedAgentFolders, so that it is not named twice.
export const emptiedAgentFolders = (home: string, homes: Homes, { showing = false } = {}): ClosedFolder[] =>
  lostAgentFolders(home, homes, showing).filter((folder) => folder.emptied && !(showing && closedBy(folder.path)));

// The folders a switch, a change set and Restore leave out: the closed ones, the emptied ones, and each agent's folder
// where Packdeck still has to put back what a stopped change wrote but that is gone or another one now, such as the empty
// one a drive was mounted on. Restore also leaves out missing folders so it does not drop their records. Other callers
// leave out a missing linked Grok folder (or a linked parent holding it) that has a record, so Grok's settings protection
// can still check the other agents' files without trying to resolve the missing link. An unknown dangling settings link is
// not evidence of a missing drive.
export function foldersToLeaveOut(home: string, homes: Homes, restoring = false): ClosedFolder[] {
  const found = closedAgentFolders(homes);
  for (const file of filesInLostFolders(home)) {
    if (insidePlaces(found.flatMap(placesOf), file)) continue;
    const lost = (at: string): ClosedFolder => ({ path: at, error: Object.assign(new Error(`${at} is not the folder it was`), { code: "ENOENT" }), record: waitingPath(home) });
    // The innermost one, since one agent's folder can hold another's.
    const [own] = agentFolders(homes).map(lost).filter((folder) => insidePlaces(placesOf(folder), file)).sort((a, b) => b.path.length - a.path.length);
    found.push(own ?? lost(path.dirname(file)));
  }
  const gone = lostAgentFolders(home, homes).filter((folder) => folder.emptied || restoring
    || (insideSource(homes.grok, folder.path) && entryAt(folder.path)?.isSymbolicLink()));
  return [...found, ...gone.filter((folder) => !insidePlaces(found.flatMap(placesOf), folder.path))];
}

// The skill scan also meets the folders inside a closed one, which its name covers.
export const insideClosed = (closed: ClosedFolder[], target: string): boolean => closed.some((folder) => insideSource(target, folder.path));
