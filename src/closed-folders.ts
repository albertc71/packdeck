// Agents' own folders, such as ~/.claude, and folders in them that Packdeck cannot look inside.
import fs from "node:fs";
import path from "node:path";
import { insideSource, resolveHarnessHomes, routeLeaf } from "./paths.ts";
import type { CliErrorCode } from "./errors.ts";
import { lostFolderSteps, waitingPath, type LostFolderStep } from "./plugin-writes.ts";
import { resolveLinks, spellOut, stepsBack } from "./resolve-links.ts";
import { isGone, walkSkillFolders, type DiscoverOptions } from "./skills.ts";
import type { HarnessId, Homes } from "./types.ts";

export interface ClosedFolder {
  path: string;
  error: NodeJS.ErrnoException;
  // Where Packdeck keeps what it still has to put back there, for a folder that is not closed but gone or another one now.
  record?: string;
  // Set for a folder that opens but holds nothing, or that is not there, though Packdeck has something in it on record.
  emptied?: true;
  missing?: true;
  // Where Packdeck wrote in it, when its links no longer lead there.
  recordedAt?: string[];
  // Match only this path (not where a link leads) in leavingOut, so a redirected link cannot hide errors elsewhere.
  exact?: true;
}

let showing = false;
let shownEmptied: ClosedFolder[] = [];
let shownSkipped: ((folder: string, error: NodeJS.ErrnoException) => void) | undefined;
let leftOut: { folder: ClosedFolder; places: string[] }[] = [];

// For work that only shows what is on this computer: an agent's own folder, or a folder inside its agents folder, that
// Packdeck cannot look inside then reads as empty and everything else still shows. So whoever lists things in this also
// names closedAgentFolders and each folder a scan reports through unopened. Every write runs outside it, because
// taking any unreadable folder for empty could drop Packdeck's record of what it wrote there. work is synchronous, so no
// write in this process runs meanwhile.
// An agent whose folder is among emptied is shown like one whose folder is closed: what Packdeck wrote there and the
// settings that decide what the agent loads are out of sight, not gone. Work inside that names none keeps those named
// around it.
export function whileShowing<T>(
  work: () => T,
  emptied: ClosedFolder[] = shownEmptied,
  onSkipped: ((folder: string, error: NodeJS.ErrnoException) => void) | undefined = shownSkipped,
): T {
  const outer = { showing, shownEmptied, shownSkipped };
  showing = true;
  shownEmptied = emptied;
  shownSkipped = onSkipped;
  try {
    return work();
  } finally {
    ({ showing, shownEmptied, shownSkipped } = outer);
  }
}

export const isShowing = (): boolean => showing;

export function noteSkippedWhileShowing(folder: string, error: NodeJS.ErrnoException): void {
  if (showing) shownSkipped?.(folder, error);
}

// For a switch or Restore while an agent's own folder is closed, lost, emptied or missing, or while a built-in skills
// folder or Gemini CLI marker file cannot be opened. Only the entries found so before it started read as absent, for as
// long as it runs: one that opens meanwhile stays left out, since part of the work has already passed it by, and one that
// closes meanwhile stops the work, which then rolls back. Whatever Packdeck has on record about a place where isLeftOut
// is true must stay on record, because it cannot see whether that is still so. Entries marked exact match only their own
// path without placesOf, so a link pointing into another agent's folder cannot hide an error there.
export function leavingOut<T>(closed: ClosedFolder[], work: () => T): T {
  const outer = leftOut;
  leftOut = [...outer, ...closed.map((folder) => ({ folder, places: folder.exact ? [folder.path] : placesOf(folder) }))];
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

// The literal path segments after the last unread .., followed by any unresolved tail.
function steppedSuffix(led: string, rest: string): string[] {
  const parts = led.split(path.sep);
  const lastBack = parts.lastIndexOf("..");
  const after = lastBack >= 0 ? parts.slice(lastBack + 1) : [];
  const tail = rest ? rest.split(path.sep) : [];
  return [...after, ...tail].filter((part) => part !== "" && part !== ".");
}

function isAbsent(target: string): boolean {
  try {
    fs.statSync(target);
    return false;
  } catch (error) {
    return isGone(error);
  }
}

// Where target leads, by every link on the way, as far as that way can be followed when its end is not there. there is the
// deepest folder on it that is, or the root of a drive that is out, unless the way is closed, ends at a file or leads in a
// circle.
function follow(target: string, lookingForGap = false): { place: string; there?: string; steppedBack?: true; suffix?: string[] } {
  let place = path.resolve(target);
  let steppedBack: true | undefined;
  let suffix: string[] | undefined;
  try {
    // No more links are followed than Linux itself follows, even if a link changes during the lookup.
    for (let links = 0; links <= 40; links++) {
      let there = place;
      let entry = entryAt(there);
      for (; !entry && path.dirname(there) !== there; entry = entryAt(there)) there = path.dirname(there);
      const rest = path.relative(there, place);
      if (!entry?.isSymbolicLink()) {
        const real = entry ? fs.realpathSync.native(there) : there;
        return {
          place: path.join(real, rest),
          ...(entry && !entry.isDirectory() ? {} : { there: real }),
          ...(steppedBack ? { steppedBack } : {}),
          ...(suffix !== undefined ? { suffix } : {}),
        };
      }
      // A relative link starts from the folder that really holds it, which can be reached through a linked folder.
      const led = spellOut(fs.realpathSync.native(path.dirname(there)), fs.readlinkSync(there));
      if (stepsBack(led)) {
        // A missing step before .. can still tell Restore which drive is out, but never which folder the link led to.
        const missing = lookingForGap && missingFrom(led);
        // ENOTDIR can leave .. just after a link to a file. Joining that suffix would invent a reachable folder.
        if (!missing || stepsBack(missing)) return { place };
        steppedBack = true;
        if (!suffix) suffix = steppedSuffix(led, rest);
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

export function closedFolderCliCode(folder: ClosedFolder): CliErrorCode {
  return folder.record || folder.emptied || folder.missing ? "REFUSED" : "RUNTIME_ERROR";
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

// The folder left out that holds an installed hook, subagent or slash command, which no scan lists while it is closed. An
// id starts with the name of the agent folder its file is in, and a subagent's ends with the file's place there, since the
// folder of subagents can be closed alone.
export function leftOutItem(homes: Homes, id: string): ClosedFolder | undefined {
  const [root, kind, ...place] = id.split(":");
  const name = root.replace(/-(.)/g, (_, letter: string) => letter.toUpperCase());
  const folder = Object.entries(resolveHarnessHomes(homes)).find(([key]) => key === name)?.[1];
  return folder ? leftOutAt(path.join(folder, kind === "agent" || kind === "persona" ? place.join(":") : "")) : undefined;
}

// The folder left out that keeps an installed hook or subagent from being switched for an agent. The Grok Build terminal
// loads those in ~/.claude and ~/.cursor too, and its own folder decides which.
export function leftOutSwitch(homes: Homes, id: string, harness?: HarnessId): ClosedFolder | undefined {
  return leftOutItem(homes, id) ?? (harness === "grok" && ["claude", "cursor"].includes(id.split(":")[0]) ? leftOutAt(homes.grok) : undefined);
}

// The folder found empty that keeps what is in folder out of sight, if one does.
export const emptiedWhileShowing = (folder: string): string | undefined => showing
  ? shownEmptied.find((empty) => insideClosed([empty, ...(empty.recordedAt ?? []).map((place) => ({ ...empty, path: place }))], folder))?.path
  : undefined;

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

// The closed folder keeping Packdeck from opening target's parent or looking up target inside it, if any.
export function unopenedParent(target: string): ClosedFolder | undefined {
  const parent = path.dirname(target);
  try {
    fs.lstatSync(target, { throwIfNoEntry: false });
  } catch (error) {
    if (isGone(error)) return undefined;
    return outermostClosed(target) ?? { path: target, error: error as NodeJS.ErrnoException };
  }
  const closed = outermostClosed(parent);
  if (closed) return closed;
  try {
    fs.opendirSync(parent).closeSync();
    return undefined;
  } catch (error) {
    if (isGone(error)) return undefined;
    return outermostClosed(parent) ?? { path: parent, error: error as NodeJS.ErrnoException };
  }
}

// Checks manifestHome -> folder with lstat only so a link on an added Agent's route is never opened or followed.
function plainFolderRoute(folder: string, manifestHome: string): "plain" | "rejected" | ClosedFolder {
  let lastPlain: string | undefined;
  let failedError: unknown;
  const leaf = routeLeaf(
    folder,
    manifestHome,
    (place, stat) => {
      if (stat && !stat.isSymbolicLink() && stat.isDirectory()) lastPlain = place;
    },
    (error) => { failedError = error; },
  );
  if (leaf) return leaf.isDirectory() ? "plain" : "rejected";
  if (failedError !== undefined && !isGone(failedError)) {
    const error = failedError as NodeJS.ErrnoException;
    const base = lastPlain ?? path.resolve(manifestHome);
    return outermostClosed(base) ?? { path: base, error };
  }
  return "rejected";
}

// Checks manifestHome -> folder with plainFolderRoute first when manifestHome is set, then checks outermostClosed.
function closedRootFolder(folder: string, manifestHome?: string): ClosedFolder | "rejected" | undefined {
  if (manifestHome !== undefined) {
    const route = plainFolderRoute(folder, manifestHome);
    if (route !== "plain") return route;
  }
  return outermostClosed(folder);
}

// The outermost closed folder keeping Packdeck from looking inside folder, or the first folder inside it (including
// folder itself when its listing cannot be read, or a linked folder when followLinks is true) that cannot be opened.
// When manifestHome is given, checks the plain-folder route first without following links.
export function unopenedInSkillsFolder(folder: string, followLinks = true, manifestHome?: string): ClosedFolder | undefined {
  const closed = closedRootFolder(folder, manifestHome);
  if (closed === "rejected") return undefined;
  if (closed) return closed;
  let found: ClosedFolder | undefined;
  walkSkillFolders(
    folder,
    followLinks,
    (directory, error) => { found ??= { path: directory, error }; },
    {
      stop: () => found !== undefined,
      observeDirectory: (directory) => {
        if (found) return;
        // A folder without search permission (mode 400) can still be listed on POSIX, so check searchability too.
        const denied = closedBy(directory);
        if (denied) found = { path: directory, error: denied };
      },
    },
  );
  return found;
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
  const closed = new Map<string, ClosedFolder>();
  for (const folder of agentFolders(homes)) {
    const found = outermostClosed(folder);
    if (found) {
      const key = path.resolve(found.path);
      if (!closed.has(key)) closed.set(key, found);
    }
  }
  return [...closed.values()];
}

// Built-in (and resolved manifest) skills folders such as ~/.claude/skills that cannot be opened while the agent's
// own folder stays open. Manifest roots check plainFolderRoute first so a replacement symlink is never followed.
// Folders already inside covered are dropped, and each returned entry is marked exact for leavingOut.
export function closedSkillFolders(homes: Homes, covered: readonly ClosedFolder[] = []): ClosedFolder[] {
  const closed = new Map<string, ClosedFolder>();
  for (const root of homes.skillRoots) {
    if (root.custom) continue;
    const found = closedRootFolder(root.path, root.manifestHome);
    if (!found || found === "rejected" || insideClosed(covered, found.path)) continue;
    const key = path.resolve(found.path);
    if (!closed.has(key)) closed.set(key, { ...found, exact: true });
  }
  return [...closed.values()];
}

type OwnerAgent = Exclude<keyof ReturnType<typeof resolveHarnessHomes>, "userHome" | "grokSystem">;
type JournalAgent = "claude" | "codex" | "gemini" | "grok" | "pi";
type RecordedEntry = { place: string; owner?: string | null; journal?: true; waiting?: true; nested?: true };
type RawBesideEntry = { place: string; rootId?: string; skill?: true; nested?: true };

const ROOT_ID_OWNER: Record<string, OwnerAgent> = {
  claude: "claude",
  codex: "codex",
  gemini: "gemini",
  antigravity: "gemini",
  "gemini-cli": "geminiCli",
  grok: "grok",
  pi: "pi",
  copilot: "copilot",
  kimi: "kimi",
  "kimi-code": "kimiCode",
  opencode: "opencode",
  "opencode-json": "opencode",
  "opencode-jsonc": "opencode",
  cursor: "cursor",
  agents: "agents",
};

const JOURNAL_FILES: Record<JournalAgent, readonly string[]> = {
  claude: ["settings.json"],
  codex: ["config.toml"],
  gemini: ["config.json", "settings.json", "hooks.json"],
  grok: ["config.toml", "disabled-hooks"],
  pi: ["settings.json"],
};

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;

const nonEmptyString = (value: unknown): string | undefined =>
  typeof value === "string" && value !== "" ? value : undefined;

// One that cannot be read names nothing here: the work that needs it reports it.
function entriesIn<T>(home: string, file: string, extract: (record: T) => RawBesideEntry[]): RawBesideEntry[] {
  try {
    return extract(JSON.parse(fs.readFileSync(path.join(home, file), "utf8")) as T).filter((item) => typeof item.place === "string");
  } catch {
    return [];
  }
}

function rawBesideJournals(home: string): RawBesideEntry[] {
  return [
    ...entriesIn<unknown[]>(home, "disabled/manifest.json", (items) => Array.isArray(items) ? items.flatMap((item) => {
      const rec = asRecord(item);
      return typeof rec?.originalPath === "string" ? [{ place: rec.originalPath, rootId: nonEmptyString(rec.rootId), skill: true as const, nested: true as const }] : [];
    }) : []),
    ...entriesIn<unknown[]>(home, "disabled/entities.json", (items) => Array.isArray(items) ? items.flatMap((item) => {
      const rec = asRecord(item);
      return typeof rec?.originalPath === "string" ? [{ place: rec.originalPath, rootId: nonEmptyString(rec.rootId), nested: true as const }] : [];
    }) : []),
    ...entriesIn<unknown[]>(home, "disabled-hooks.json", (items) => Array.isArray(items) ? items.flatMap((item) => {
      const rec = asRecord(item);
      return typeof rec?.sourceFile === "string" ? [{ place: rec.sourceFile, rootId: nonEmptyString(rec.rootId) }] : [];
    }) : []),
    ...entriesIn<unknown>(home, "disabled-mcp.json", (data) => {
      const entries = asRecord(data)?.entries;
      return Array.isArray(entries) ? entries.flatMap((item) => {
        const rec = asRecord(item);
        return typeof rec?.sourceFile === "string" ? [{ place: rec.sourceFile, rootId: nonEmptyString(rec.rootId) }] : [];
      }) : [];
    }),
    ...entriesIn<unknown>(home, "translated-mcp.json", (data) => {
      const entries = asRecord(data)?.entries;
      return Array.isArray(entries) ? entries.flatMap((item) => {
        const rec = asRecord(item);
        return typeof rec?.file === "string" ? [{ place: rec.file, rootId: nonEmptyString(rec.target) }] : [];
      }) : [];
    }),
    ...entriesIn<unknown>(home, "codex-profile-files.json", (data) => Object.keys(asRecord(data) ?? {}).map((place) => ({ place, rootId: "codex" }))),
  ];
}

// The files and folders named by each record Packdeck keeps beside the settings journals in state.json.
export function placesBesideJournals(home: string): string[] {
  return rawBesideJournals(home).map((entry) => entry.place);
}

function ownerFolderOf(entry: RawBesideEntry, homes: Homes, resolved: ReturnType<typeof resolveHarnessHomes>): string | null | undefined {
  if (!entry.rootId) return undefined;
  if (entry.skill) {
    const root = homes.skillRoots.find((item) => item.id === entry.rootId);
    if (root) return root.custom ? null : path.dirname(root.path);
    const agent = ROOT_ID_OWNER[entry.rootId];
    return agent ? resolved[agent] : null;
  }
  if (entry.rootId === "grok-system") return null;
  const agent = ROOT_ID_OWNER[entry.rootId];
  return agent ? resolved[agent] : undefined;
}

function readState(home: string): Record<string, unknown> | undefined {
  try {
    return asRecord(JSON.parse(fs.readFileSync(path.join(home, "state.json"), "utf8")));
  } catch {
    return undefined;
  }
}

// Identifies the owning agent from a FileJournal's recorded agent or, for earlier state files, its fields and pointers.
function journalOwner(book: Record<string, unknown>, place: string): OwnerAgent | undefined {
  const explicit = typeof book.agent === "string" ? ROOT_ID_OWNER[book.agent] : undefined;
  if (explicit) return explicit;
  if (Array.isArray(book.codexInstalls) || asRecord(book.codexCopies)) return "codex";
  if (path.basename(place) === "disabled-hooks") return "grok";
  const entries = Array.isArray(book.entries) ? book.entries : [];
  for (const item of entries) {
    const pointer = asRecord(item)?.pointer;
    if (typeof pointer !== "string") continue;
    if (pointer.startsWith("line:") || /^(?:tarray:|tarr(?:-key|-raw)?:|toml-present:\[(?:plugins|skills|compat\.claude|compat\.cursor|subagents\.toggle)\]$|toml-key:\[compat\.(?:claude|cursor)\]\/|toml-keyu?:\[subagents\.toggle\]\/)/.test(pointer)) return "grok";
    if (pointer.startsWith("skill:") || /^toml(?:-(?:present|key))?:\[(?:plugins\.|marketplaces\.|features\])/.test(pointer)) return "codex";
    if (/^(?:jarrayu?:(?:extensions|skills)\/|json:(?:extensions|skills)$)/.test(pointer)) return "pi";
    if (/^json:(?:enabledPlugins|extraKnownMarketplaces|skillOverrides)(?:\/|$)/.test(pointer)) return "claude";
    if (/^(?:jsonu:|json:(?:plugins|exclude)(?:\/|$)|jarray:exclude\/)/.test(pointer)) return "gemini";
  }
  return path.basename(place) === "config.json" ? "gemini" : undefined;
}

function waitingStepOwner(step: LostFolderStep, resolved: ReturnType<typeof resolveHarnessHomes>): string | undefined {
  const explicit = typeof step.owner === "string" ? ROOT_ID_OWNER[step.owner] : undefined;
  const book = asRecord(step.book);
  const agent = explicit ?? (book ? journalOwner(book, step.file) : undefined);
  return agent ? resolved[agent] : undefined;
}

// Where Packdeck wrote in the agents' folders, or moved something out of them, by each record it keeps of that.
// harness-switches.json is left out, as it names settings only of agents a person added, which no profile switch writes
// and Restore keeps on record while they are missing.
function recordedEntries(home: string, homes: Homes, resolved: ReturnType<typeof resolveHarnessHomes>, state: Record<string, unknown> | undefined): RecordedEntry[] {
  const files = asRecord(state?.files);
  const grokPlugins = asRecord(state?.grokPlugins);
  const antigravityCopies = asRecord(state?.antigravityCopies);
  return [
    ...(files ? Object.values(files).flatMap((item) => {
      const book = asRecord(item);
      if (typeof book?.path !== "string") return [];
      const owner = journalOwner(book, book.path);
      return [{ place: book.path, owner: owner ? resolved[owner] : undefined, journal: true as const }];
    }) : []),
    ...(grokPlugins ? Object.keys(grokPlugins).map((place): RecordedEntry => ({ place, owner: resolved.grok, nested: true })) : []),
    ...(antigravityCopies ? Object.keys(antigravityCopies).map((place): RecordedEntry => ({ place, owner: resolved.gemini, nested: true })) : []),
    ...rawBesideJournals(home).map((entry): RecordedEntry => ({ place: entry.place, owner: ownerFolderOf(entry, homes, resolved), ...(entry.nested ? { nested: true as const } : {}) })),
  ];
}

// The resolved place of each agent's folder a profile was written in.
function homesWritten(state: Record<string, unknown> | undefined): { agent: "claude" | "codex" | "gemini" | "grok"; place: string }[] {
  const homes = asRecord(state?.agentHomes);
  if (!homes) return [];
  return (["claude", "codex", "gemini", "grok"] as const).flatMap((agent) => {
    const list = homes[agent];
    return Array.isArray(list) ? list.filter((place): place is string => typeof place === "string").map((place) => ({ agent, place })) : [];
  });
}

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
// second is the outermost missing folder for an ordinary path. For a link with an unread .. step, the surviving prefix
// (there) still bounds untagged legacy journals, while confirmed owners check destination state directly beyond it.
function gapsAt(folder: string): { path: string; within: string; empty?: string; link?: boolean; steppedBack?: true; suffix?: string[] }[] {
  const missing = missingFrom(folder);
  if (!missing) return [{ path: folder, within: folder, empty: folder }];
  const { place, there, steppedBack, suffix } = follow(missing, true);
  if (!there) return [];
  const link = entryAt(missing) !== undefined;
  const stepped = { ...(steppedBack ? { steppedBack } : {}), ...(suffix !== undefined ? { suffix } : {}) };
  // On Windows a drive that is out takes its root with it, so nothing on it is there, whichever folder a link leads to.
  if (!entryAt(there)) return [{ path: missing, within: there, link, ...stepped }];
  const above = path.dirname(missing);
  const narrower = steppedBack ? there : path.join(there, path.relative(there, place).split(path.sep)[0]);
  return [
    link ? { path: missing, within: there, empty: there, link, ...stepped } : { path: above, within: there, empty: above },
    { path: missing, within: narrower, link, ...stepped },
  ];
}

// Each agent's folder that holds nothing, or is not there, although Packdeck has something in it on record. A drive that
// drops out leaves it so, and so does someone who clears or removes it; nothing tells them apart. Taken for a folder never
// written in, it would be set up afresh or its record dropped, so it is left out until it holds something again.
// showing also counts what a stopped change still has to put back, which a switch names by that record instead.
// Every refresh asks this, so it looks only into folders the record names, and never into one that Packdeck's folder or
// another agent's shows to hold something: above an agent that is not here, that is the person's whole home folder.
function lostAgentFolders(home: string, homes: Homes, showing = false, waiting?: LostFolderStep[], state = readState(home)): ClosedFolder[] {
  const resolved = resolveHarnessHomes(homes);
  const entries = recordedEntries(home, homes, resolved, state);
  if (showing) {
    for (const step of waiting ?? lostFolderSteps(home)) {
      const owner = waitingStepOwner(step, resolved);
      const matching = entries.filter((entry) => entry.place === step.file);
      if (matching.length > 0) {
        for (const entry of matching) {
          entry.waiting = true;
          if (entry.owner === undefined && owner) entry.owner = owner;
        }
      } else {
        entries.push({ place: step.file, owner, waiting: true });
      }
    }
  }
  const recorded = [...new Set(entries.map((entry) => path.dirname(entry.place)))];
  if (recorded.length === 0) return [];
  const written = homesWritten(state);
  const folders = agentFolders(homes);
  const knownExisting = [...new Set([home, ...folders].filter((known) => fs.existsSync(known)).flatMap((known) => {
    try {
      const real = resolveLinks(known);
      return real === known ? [known] : [known, real];
    } catch {
      return [known];
    }
  }))];
  const holdsKnown = (at: string) => knownExisting.some((known) => known !== at && insideSource(known, at));
  const emptyCache = new Map<string, boolean>();
  const isEmpty = (dir: string) => {
    const cached = emptyCache.get(dir);
    if (cached !== undefined) return cached;
    const empty = holdsNothing(dir);
    emptyCache.set(dir, empty);
    return empty;
  };
  const gapsByFolder = folders.map((folder) => ({ folder, gaps: gapsAt(folder) }));
  const gapsByAt = new Map<string, ReturnType<typeof gapsAt>>();
  for (const { gaps } of gapsByFolder) {
    for (const gap of gaps) {
      const list = gapsByAt.get(gap.path) ?? [];
      if (!list.some((item) => item.within === gap.within && item.empty === gap.empty)) list.push(gap);
      gapsByAt.set(gap.path, list);
    }
  }
  const corroborates = (at: string, suffix: string[] | undefined, agent: JournalAgent, dir: string): boolean => {
    if (suffix === undefined || !insideSource(resolved[agent], at)) return false;
    const rel = path.relative(at, resolved[agent]);
    const expected = [...suffix, ...(rel ? rel.split(path.sep).filter((part) => part !== "" && part !== ".") : [])];
    if (expected.length === 0) return false;
    const parts = dir.split(path.sep).filter((part) => part !== "");
    return parts.length >= expected.length && expected.every((part, index) => parts[parts.length - expected.length + index] === part);
  };
  const ownedByLink = (entry: RecordedEntry, at: string, within: string, dir: string): boolean => {
    if (typeof entry.owner === "string") return insideSource(entry.owner, at);
    if (entry.owner === null) return false;
    // Earlier state files without FileJournal.agent: require location and unique suffix corroboration, never overriding a direct route.
    if (!entry.journal || !insideSource(dir, within)) return false;
    const compatible = (Object.entries(JOURNAL_FILES) as [JournalAgent, readonly string[]][])
      .filter(([, names]) => names.includes(path.basename(entry.place)))
      .map(([agent]) => agent);
    if (compatible.some((agent) => follow(resolved[agent]).place === dir)) return false;
    const corroborated = compatible.filter((agent) =>
      [...gapsByAt.entries()].some(([linkAt, gaps]) =>
        gaps.some((gap) => gap.link && insideSource(dir, gap.within) && corroborates(linkAt, gap.suffix, agent, dir))));
    return corroborated.length === 1 && insideSource(resolved[corroborated[0]], at);
  };
  const destinationState = (entry: RecordedEntry, homeDir: string, within: string): "emptied" | "missing" | undefined => {
    if (isAbsent(homeDir)) return "missing";
    if (!holdsKnown(homeDir) && isEmpty(homeDir)) return "emptied";
    if (entry.waiting) return "missing";
    if (entry.journal && insideSource(within, homeDir) && !holdsKnown(homeDir) && isAbsent(entry.place)) return "missing";
    return undefined;
  };
  const aliasesForLink = (at: string, within: string, steppedBack: boolean): { aliases: string[]; emptied: boolean } => {
    const matched = new Set<string>();
    let emptied = false;
    for (const entry of entries) {
      const dir = path.dirname(entry.place);
      if ((!steppedBack && !insideSource(dir, within)) || !ownedByLink(entry, at, within, dir)) continue;
      const homeDir = entry.nested && path.dirname(dir) !== dir && (steppedBack || insideSource(path.dirname(dir), within)) ? path.dirname(dir) : dir;
      if (!steppedBack) {
        matched.add(dir);
        continue;
      }
      const stateOf = destinationState(entry, homeDir, within);
      if (!stateOf) continue;
      matched.add(homeDir);
      if (stateOf === "emptied") emptied = true;
    }
    for (const { agent, place } of written) {
      if (!insideSource(homes[agent], at) || (!steppedBack && !insideSource(place, within))) continue;
      const relevant = entries.filter((entry) => entry.owner === undefined && insideSource(path.dirname(entry.place), place));
      if (relevant.length === 0) continue;
      if (!steppedBack) {
        matched.add(place);
        continue;
      }
      for (const entry of relevant) {
        const stateOf = destinationState(entry, place, within);
        if (!stateOf) continue;
        matched.add(place);
        if (stateOf === "emptied") emptied = true;
      }
    }
    return { aliases: [...matched], emptied };
  };
  const lost = (gaps: ReturnType<typeof gapsAt>): ClosedFolder | undefined => {
    for (const { path: at, within, empty, link, steppedBack } of gaps) {
      const { aliases: recordedAt, emptied } = link ? aliasesForLink(at, within, Boolean(steppedBack)) : { aliases: [], emptied: false };
      const isEmptied = Boolean(empty || emptied);
      const found: ClosedFolder = {
        path: at,
        error: Object.assign(new Error(`${at} is ${isEmptied ? "empty" : "missing"}`), { code: "ENOENT" }),
        ...(isEmptied ? { emptied: true } : { missing: true }),
        // A link that is itself on a drive that is out cannot be followed, so the record says where it led.
        ...(recordedAt.length ? { recordedAt } : {}),
      };
      const places = placesOf(found);
      if (recorded.some((place) => insidePlaces(places, place)) && (!empty || (!holdsKnown(empty) && isEmpty(empty)))) return found;
    }
    return undefined;
  };
  const found = new Map<string, ClosedFolder>();
  for (const { gaps } of gapsByFolder) {
    const folder = lost(gaps);
    if (!folder) continue;
    const key = path.resolve(folder.path);
    if (!found.has(key)) found.set(key, folder);
  }
  return [...found.values()];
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
  const lostSteps = lostFolderSteps(home);
  const state = readState(home);
  if (lostSteps.length > 0) {
    const resolved = resolveHarnessHomes(homes);
    const lostForWaiting = lostAgentFolders(home, homes, true, lostSteps, state);
    for (const step of lostSteps) {
      const { file } = step;
      const ownerFolder = waitingStepOwner(step, resolved);
      const foundPlaces = found.flatMap(placesOf);
      if (insidePlaces(foundPlaces, file) && (!ownerFolder || insidePlaces(foundPlaces, ownerFolder))) continue;
      const lost = (at: string, recordedAt?: string[]): ClosedFolder => ({
        path: at,
        error: Object.assign(new Error(`${at} is not the folder it was`), { code: "ENOENT" }),
        record: waitingPath(home),
        ...(recordedAt?.length ? { recordedAt } : {}),
      });
      const matchDepth = (folder: ClosedFolder) => Math.max(0, ...placesOf(folder).filter((place) => insideSource(file, place)).map((place) => place.length));
      // Rank a proven waiting owner ahead of path-only aliases, then by deepest matched place without borrowing file's directory onto ancestors.
      const candidates = [
        ...agentFolders(homes).map((at) => lost(at)),
        ...lostForWaiting
          .filter((folder) => insidePlaces(placesOf(folder), file))
          .map((folder) => {
            const matchedAliases = (folder.recordedAt ?? []).filter((alias) => insideSource(file, alias));
            return lost(folder.path, matchedAliases.length ? matchedAliases : undefined);
          }),
      ];
      const [own] = candidates
        .map((folder) => ({
          folder,
          owner: ownerFolder !== undefined && insideSource(ownerFolder, folder.path) ? 1 : 0,
          depth: matchDepth(folder),
        }))
        .filter(({ depth }) => depth > 0)
        .sort((a, b) => b.owner - a.owner || b.depth - a.depth || b.folder.path.length - a.folder.path.length);
      const chosen = own?.folder ?? lost(path.dirname(file));
      const existing = found.find((entry) => entry.record !== undefined && entry.path === chosen.path);
      if (existing) {
        existing.recordedAt = [...new Set([...(existing.recordedAt ?? []), ...(chosen.recordedAt ?? [])])];
      } else {
        found.push(chosen);
      }
    }
  }
  const gone = lostAgentFolders(home, homes, false, undefined, state).filter((folder) => folder.emptied || restoring
    || (insideSource(homes.grok, folder.path) && entryAt(folder.path)?.isSymbolicLink()));
  const prior = [...found];
  for (const folder of gone) {
    const folderPlaces = placesOf(folder);
    const priorPlaces = prior.flatMap(placesOf);
    if (folderPlaces.every((place) => insidePlaces(priorPlaces, place))) continue;
    const overlap = prior.find((entry) =>
      insideSource(folder.path, entry.path) ||
      (entry.record !== undefined && insidePlaces(folderPlaces, entry.path)));
    if (overlap) {
      const extra = folderPlaces.filter((place) => !insidePlaces(priorPlaces, place));
      overlap.recordedAt = [...new Set([...(overlap.recordedAt ?? []), ...extra])];
    } else {
      found.push(folder);
    }
  }
  return found;
}

// The skill scan also meets the folders inside a closed one, which its name covers.
export const insideClosed = (closed: ClosedFolder[], target: string): boolean => closed.some((folder) => insideSource(target, folder.path));
