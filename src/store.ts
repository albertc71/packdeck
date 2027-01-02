import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { closedFolderCliCode, couldNotOpen, insideClosed, isLeftOut, leftOutAt, unopenedInSkillsFolder, type ClosedFolder } from "./closed-folders.ts";
import { SKILL_MD_BYTES } from "./front-matter.ts";
import { matchGithubSource, splitLinkPart, versionInPart, versionLink } from "./link-source.ts";
import { assertCanRecoverPack, assertRecoveredGitRef, assertRestoredSkills, bindLostCopySlot, commitRecoveredPack, copyFilesProblem, inspectCopyFiles, sameFolderIdentity, sameLocalSource, skillRelFolder, type PackSlotBinding } from "./pack-recovery.ts";
import { encodePackId, envValue, folderSpelling, harnessesForRoot, insideSource, isDirectory, libraryRoot, missingPlainly, packDir, packFilesRoot, pathsOverlap, reachedThroughLink, realPath, routeLeaf, sameFolderSpelledPlainly, skillLinkName, skillNameKey, skillQuarantineRoots } from "./paths.ts";
import { discoverSkills, isDeletedSkill, isGone, isLink, linksBefore, listSkillFiles, readSkillText, skillTextFile, type DiscoverOptions, type ParsedMatter } from "./skills.ts";
import { ensurePluginDirectory, pluginWriteActive, replacePluginPath, writeDigest } from "./plugin-writes.ts";
import { returnPlace, withSkillsBack } from "./returned-skills.ts";
import { atomicWrite, atomicWriteYielding } from "./transaction.ts";
import { removeTree } from "./remove-tree.ts";
import { resolveLinks, stepsBack } from "./resolve-links.ts";
export { removeTree } from "./remove-tree.ts";
import type { EntityQuarantineEntry, GitRefKind, GrokDedupeMode, Homes, PackRecord, Profile, ProfileMember, QuarantineEntry, SkillRecord, SkillSwitch, StateFile } from "./types.ts";

import { cliCodeOf, combineCliErrorCodes, PackdeckError, type CliErrorCode } from "./errors.ts";
export { cliCodeOf, combineCliErrorCodes, PackdeckError, type CliErrorCode };

export function nothingSwitched(reasons: string[], detail = ""): string {
  return `${reasons.join("; ")}${detail}; nothing was switched`;
}

// Refused only because the skill's folder links to another skill: the person may ask for the same switch anyway.
export class LinkedSkillKept extends PackdeckError {
  constructor(message: string, options?: ErrorOptions) {
    super(message, { ...options, code: "REFUSED" });
  }
}

export type LibraryReads = { errors: Map<string, string>; closed: ClosedFolder[] };
let library: LibraryReads | undefined;

// Only synchronous Library reads can substitute a partial result. Recovery under the write lock,
// switch previews and actual writes must never interpret an unreadable setting as an absent one.
export function collectingSettingsErrors<T>(reads: LibraryReads | undefined, read: () => T): T {
  const outer = library;
  library = reads;
  try { return read(); }
  finally { library = outer; }
}

// Opens a settings file by its own entry so a dangling link or a link into a closed folder throws instead of looking absent.
export function entrySettingsText(file: string): string {
  if (library && insideClosed(library.closed, file)) return "";
  try {
    if (!fs.lstatSync(file, { throwIfNoEntry: false })) return "";
  } catch (error) {
    if (isGone(error)) return "";
    throw error;
  }
  return fs.readFileSync(file, "utf8");
}

// existsSync hides a denied lookup behind a settings link. In Library, only an absent entry or
// a folder already named by the scan can be skipped without a file notice.
export function settingsText(file: string): string {
  if (!library) return fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
  return entrySettingsText(file);
}

// Readers that already tolerate invalid input can still name it in the Library without changing
// how their other callers handle that input. A JSON parser can quote credentials in its error.
export function unreadSetting(file: string, error: unknown): string {
  const reason = error instanceof SyntaxError ? `invalid JSON${error.message.match(/ \(line \d+ column \d+\)$/)?.[0] ?? ""}`
    : error instanceof Error ? error.message : String(error);
  const named = reason.includes(file) ? path.basename(file) : file;
  const message = `${named} could not be read: ${reason}`;
  if (library && !library.errors.has(file) && !insideClosed(library.closed, file)) library.errors.set(file, message);
  return message;
}

export const readingLibrary = () => library !== undefined;

export function unreadInLibrary(file: string): boolean {
  return library !== undefined && (library.errors.has(file) || insideClosed(library.closed, file));
}

export function settingsRead<T>(file: string, read: () => T, unavailable?: () => T): T {
  try { return read(); }
  catch (error) {
    if (error instanceof PackdeckError) throw error;
    const message = unreadSetting(file, error);
    if (!library || !unavailable) throw new PackdeckError(message, { cause: error });
    return unavailable();
  }
}

// A file system error's message holds the path it failed on. A draft step names what it was doing and the system's
// error code instead, since a draft's paths may hold names a request never shows.
export function fileStep<T>(operation: string, run: () => T): T {
  try {
    return run();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (error instanceof PackdeckError || typeof code !== "string") throw error;
    throw new PackdeckError(`this computer cannot ${operation}${/^[A-Z0-9_]+$/.test(code) ? ` (${code})` : ""}`, { cause: error });
  }
}

// A program Packdeck started may still be running: it was asked to stop and Packdeck could not confirm it did.
// A cancel or a time limit never reports itself in place of this error.
export class StopNotConfirmed extends PackdeckError {
  constructor(message: string, options?: ErrorOptions) {
    super(message, { ...options, code: "RUNTIME_ERROR" });
  }
}

// How long a stopped program is given to end before the stop is called unconfirmed. Here, not in the Claude Code
// route, so the Antigravity route that must load before the project's packages are installed can share it.
export const STOP_CONFIRM_MS = 10_000;

// Characters a reader cannot see are written as escapes, so the text shown is every character that is copied.
// Control characters other than tab and line feed are among them: a terminal would act on them, rewriting or
// hiding what it shows.
const INVISIBLE = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u00ad\u061c\u180e\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff]|\uDB40[\uDC00-\uDC7F]/g;

export function visible(text: string): string {
  return text.replace(/\r\n/g, "\n").replace(INVISIBLE, (match) => Array.from({ length: match.length }, (_, index) => `\\u${match.charCodeAt(index).toString(16).padStart(4, "0")}`).join(""));
}


// An agent command Packdeck could not confirm stopped. It may still write files in its agent's home.
export class CommandStillRunning extends PackdeckError {
  readonly home: string;
  constructor(command: string, home: string) {
    super(`Packdeck could not confirm that ${command} and the programs it started stopped, so it stopped before reading or changing more settings`, "RUNTIME_ERROR");
    this.home = home;
  }
}

export function ensureHome(home: string): void {
  fs.mkdirSync(home, { recursive: true });
  // A library or generated folder that is a link is refused where Packdeck writes it. Making it here would instead fail
  // on a link to nowhere or to a file with a system error that names the local path.
  const library = libraryRoot(home);
  if (!fs.lstatSync(library, { throwIfNoEntry: false })?.isSymbolicLink()) fs.mkdirSync(library, { recursive: true });
  fs.mkdirSync(path.join(home, "backups"), { recursive: true });
  const generated = path.join(home, "generated");
  if (!fs.lstatSync(generated, { throwIfNoEntry: false })?.isSymbolicLink()) fs.mkdirSync(generated, { recursive: true });
}

// A cached scan outlives its folder. Never let a replacement link turn a profile, file read or
// duplicate comparison into access to a different tree. Keep members and the quarantine ledger intact.
// A pack whose own folder is missing or a link, or with a skill reached through one until the next scan drops that skill,
// is marked library-only, so no profile holding it can be turned on; it lists only its other skills, which a profile
// already on is still written with. A skill whose folder or SKILL.md is only missing or closed stays listed, as a
// built-in agent's does: there is nothing to read there, and a profile is written without it and names it. A lookup of
// one skill (requested) is about to read it, so it finds none then.
function checkedSource(home: string, pack: PackRecord, requested?: (skill: SkillRecord) => boolean): PackRecord {
  if (!pack.manifestHome) return pack;
  // Nothing in a folder a switch leaves out is read while it runs, so a profile goes on without the skills there.
  if (isLeftOut(pack.source)) return { ...pack, skills: [] };
  const plain = routeLeaf(pack.source, pack.manifestHome)?.isDirectory() && !pathsOverlap(pack.source, home);
  const selected = requested && pack.skills.find(requested);
  const skills = requested ? (selected ? [selected] : []) : pack.skills;
  const safe = plain ? skills.filter((skill) => {
    const file = path.join(skill.directory, "SKILL.md");
    let last = null as fs.BigIntStats | null;
    const inDisabled = skillQuarantineRoots(home, skill.rootId!).some((root) => insideSource(file, root));
    const leaf = routeLeaf(file, inDisabled ? home : pack.source, (_, stat) => { last = stat; });
    return leaf ? leaf.isFile() : !requested && last !== null && !last.isSymbolicLink();
  }) : [];
  return { ...pack, skills: safe, ...(plain && safe.length === skills.length ? {} : { libraryOnly: true }) };
}

export function checkLibrary(home: string): void {
  if (fs.lstatSync(libraryRoot(home), { throwIfNoEntry: false })?.isSymbolicLink()) throw new PackdeckError("the library must not be a link", "REFUSED");
}

export function checkPackFolder(home: string, id: string): void {
  if (!routeLeaf(packDir(home, id), libraryRoot(home))?.isDirectory()) throw new PackdeckError(`${id} is not a plain pack folder`, "REFUSED");
}

// Pack ids encode ':' as '--'. An imported folder can have that spelling without owning the inventory.
export function checkPackSlot(home: string, id: string, inventory = id.startsWith("installed:"), source?: string): void {
  const dir = packDir(home, id);
  if (path.dirname(dir) !== libraryRoot(home)) throw new PackdeckError("invalid pack id", "INVALID_USAGE");
  checkLibrary(home);
  if (!fs.lstatSync(dir, { throwIfNoEntry: false })) return;
  const file = path.join(dir, "pack.json");
  checkPackFolder(home, id);
  const names = fs.readdirSync(dir);
  if (!names.length) return;
  // A built-in can be configured to scan its own slot or its files subtree. It owns only pack.json.
  if (inventory && source && insideSource(source, dir) && !fs.lstatSync(file, { throwIfNoEntry: false })) return;
  const owner = routeLeaf(file, dir)?.isFile() && readJson<PackRecord>(file);
  if (!owner || owner.id !== id || packStorage(home, owner) !== (inventory ? "inventory" : "copy")) throw new PackdeckError(`${id} conflicts with an existing library folder`, "CONFLICT");
}

// Case rules can differ from the parent's. With no child name to observe, Review must
// defer the comparison; only a locked writer can create a temporary child to check it.
export type SlotCheck = "locked" | { deferred: boolean };
export function samePackSlot(home: string, left: string, right: string, check: SlotCheck): boolean {
  const a = encodePackId(left);
  const b = encodePackId(right);
  if (a === b) return true;
  if (a.toLowerCase() !== b.toLowerCase()) return false;
  const library = libraryRoot(home);
  if (!fs.lstatSync(library).isDirectory()) throw new PackdeckError("the library must be a plain folder", "REFUSED");
  const child = fs.readdirSync(library, { withFileTypes: true }).find((item) => item.isDirectory() && /[a-z]/i.test(item.name));
  if (!child && check !== "locked") {
    check.deferred = true;
    return false;
  }
  const folder = child ? path.join(library, child.name) : fs.mkdtempSync(path.join(library, ".case-"));
  try {
    const alias = path.basename(folder).replace(/[a-z]/i, (c) => c === c.toLowerCase() ? c.toUpperCase() : c.toLowerCase());
    return folderSpelling(path.join(library, alias), folder) !== "different";
  } finally {
    if (!child) fs.rmdirSync(folder);
  }
}

// An empty inventory has no pack.json yet, but the next scan will still need its slot.
export function checkImportSlot(home: string, id: string, roots: () => Iterable<string>, check: SlotCheck): void {
  if (!encodePackId(id).toLowerCase().startsWith("installed--")) return;
  const reserved = [...roots(), ...(loadSettings(home).customSkillRoots ?? []).map((root) => root.id)];
  if (id.startsWith("installed:") || reserved.some((root) => samePackSlot(home, id, `installed:${root}`, check))) {
    throw new PackdeckError(`${id} conflicts with an installed inventory`, "CONFLICT");
  }
}

export function loadPacks(home: string): PackRecord[] {
  const root = libraryRoot(home);
  // A library folder, pack folder or pack.json reached through a link is not one Packdeck saved, so it is
  // neither listed nor read.
  if (!fs.existsSync(root) || fs.lstatSync(root).isSymbolicLink()) return [];
  return fs
    .readdirSync(root)
    .filter((name) => !reachedThroughLink(path.join(root, name, "pack.json"), root))
    .map((name) => readJson<PackRecord>(path.join(root, name, "pack.json")))
    .filter((pack): pack is PackRecord => pack !== null)
    .map((pack) => checkedSource(home, pack))
    .sort((left, right) => left.id.localeCompare(right.id));
}

// Description reads visit every visible skill. Look up its saved pack directly, checking the same
// links as loadPacks on every read. Fall back to the inventory for older or renamed pack folders.
export function loadPack(home: string, packId: string, requested?: (skill: SkillRecord) => boolean): PackRecord | undefined {
  const name = typeof packId === "string" ? encodePackId(packId) : "";
  if (name && name !== "." && name !== ".." && !name.includes("\\")) {
    const root = libraryRoot(home);
    const file = path.join(root, name, "pack.json");
    if (!reachedThroughLink(file, root)) {
      const pack = readJson<PackRecord>(file);
      if (pack?.id === packId) return checkedSource(home, pack, requested);
    }
  }
  return loadPacks(home).find((pack) => pack.id === packId);
}

export function savePack(home: string, pack: PackRecord): void {
  const directory = packDir(home, pack.id);
  // An ordinary scan or add has no plugin transaction guarding the path after the slot check, and a copy saved again
  // is described from its files in between.
  const checkFolder = () => checkPackFolder(home, pack.id);
  checkLibrary(home);
  if (fs.lstatSync(directory, { throwIfNoEntry: false })) checkFolder();
  fs.mkdirSync(directory, { recursive: true });
  atomicWrite(path.join(directory, "pack.json"), packText(pack), undefined, checkFolder);
}

function packText(pack: PackRecord): string {
  return JSON.stringify(pack, null, 2) + "\n";
}

// Whether the library already holds pack as savePack would write it. As in loadPacks, nothing reached through a
// link is read.
function alreadySaved(home: string, pack: PackRecord): boolean {
  const file = path.join(packDir(home, pack.id), "pack.json");
  try {
    return routeLeaf(file, libraryRoot(home))?.isFile() === true && fs.readFileSync(file, "utf8") === packText(pack);
  } catch {
    return false;
  }
}

export const PROFILES_FILE = "profiles.json";
export const STATE_FILE = "state.json";
export const SWITCHES_FILE = "switches.json";
const SWITCHED_OFF_FILES = "disabled/entities.json";

// Removing the switches only switches skills back on. The profiles, the record Restore puts settings back from, the one
// that says where each switched-off file goes, and the names gone from folders profiles hold whole are kept nowhere else,
// so the advice is to fix or replace those files.
const FIX_OR_REMOVE = "fix or remove it in the Packdeck folder";
const FIX_OR_PUT_BACK = "fix it or put back a working copy in the Packdeck folder";

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const isText = (value: unknown): value is string => typeof value === "string";
const isTextOrUnset = (value: unknown) => value === undefined || value === null || isText(value);
const isListOf = (check: (item: unknown) => boolean) => (value: unknown) => Array.isArray(value) && value.every(check);
const isRecordOf = (check: (item: unknown) => boolean) => (value: unknown) => isObject(value) && Object.values(value).every(check);
// A field that came after the file's first version. Its readers take only a missing one as unset, and Packdeck never saves null.
const missingOr = (check: (value: unknown) => boolean) => (value: unknown) => value === undefined || check(value);

// Every version has saved these three fields. A member kind this version does not know is left for a later one to read.
function isProfile(value: unknown): value is Profile {
  return isObject(value) && isText(value.name) && typeof value.on === "boolean"
    && isListOf((member) => isObject(member) && isText(member.packId)
      && [member.skillName, member.relativePath, member.kind, member.memberId, member.memberName].every(missingOr(isText)))(value.members);
}

// Switches saved before relativePath and harness existed hold neither; the other fields have been saved since the first.
function isSkillSwitch(value: unknown): value is SkillSwitch {
  return isObject(value) && isText(value.packId) && isText(value.name) && typeof value.enabled === "boolean"
    && [value.harness, value.relativePath].every(isTextOrUnset);
}

const isCopyRecord = (value: unknown) => isObject(value) && isText(value.identity) && isText(value.hash);

function isFileJournal(value: unknown): boolean {
  return isObject(value) && isText(value.path) && (value.backup === null || isText(value.backup)) && typeof value.created === "boolean"
    && isListOf((entry) => isObject(entry) && isText(entry.pointer) && isText(entry.before) && missingOr(isText)(entry.wrote)
      && [entry.undoHeld, entry.restoreIfUnchanged].every(missingOr((flag) => typeof flag === "boolean")))(value.entries)
    && missingOr((original) => isObject(original) && isText(original.lastTable) && isText(original.ending))(value.original)
    && missingOr(isText)(value.emptyOriginal) && missingOr(isListOf(isText))(value.codexInstalls) && missingOr(isRecordOf(isText))(value.codexCopies)
    && missingOr(isText)(value.agent);
}

// The first version saved only the files and the takeovers; the other fields came later, some of their agents later still.
function isStateFile(value: unknown): value is StateFile {
  return isObject(value) && isRecordOf(isFileJournal)(value.files)
    && isListOf((item) => isObject(item) && isText(item.agent) && isText(item.pluginId) && isText(item.packId))(value.takeovers)
    && missingOr(isRecordOf((copy) => isText(copy) || isCopyRecord(copy)))(value.antigravityCopies)
    && missingOr(isRecordOf(isCopyRecord))(value.grokPlugins)
    && missingOr(isListOf((copy) => isObject(copy) && [copy.kind, copy.name, copy.root, copy.path, copy.realPath, copy.sha256].every(isText)
      && isListOf(isText)(copy.loadedBy)))(value.installedCopies)
    && missingOr((homes) => isObject(homes) && [homes.codex, homes.gemini, homes.grok, homes.claude].every(missingOr(isListOf(isText))))(value.agentHomes);
}

// Node.js takes an empty path for the folder Packdeck runs in.
export const isPlace = (value: unknown): value is string => isText(value) && value !== "";

// Only the fields Restore uses, so an entry wrong elsewhere still goes back.
export function isRestorable(value: unknown): value is EntityQuarantineEntry {
  return isObject(value) && [value.entityKind, value.id, value.name, value.sha256].every(isText) && [value.originalPath, value.quarantinePath].every(isPlace)
    && [value.isDirectory, value.isSymlink].every((flag) => typeof flag === "boolean")
    && (value.isSymlink ? isPlace : missingOr(isText))(value.symlinkTarget) && missingOr(isListOf(isText))(value.harnesses);
}

// For readers that have always taken a file holding null as nothing saved: saving over it loses nothing.
const orNull = <T>(holds: (value: unknown) => value is T) => (value: unknown): value is T | null => value === null || holds(value);

// For a change: it stops on a file it cannot read, because saving again would replace what the file holds. Null when
// there is no file. One reached through a link that leads nowhere, such as to a drive that is not there, or through a file
// where its folder should be, is a file that cannot be read.
function parseSaved<T>(home: string, file: string, text: string | null, holds: (value: unknown) => value is T, what: string, advice: string): T | null {
  if (text === null) {
    for (let at = file; at !== "."; at = path.dirname(at)) {
      const place = path.join(home, at), there = fs.existsSync(place);
      if (!there && isLink(place)) throw new PackdeckError(`${file} is reached through a link that leads nowhere; ${advice}`);
      if (there && at !== file && !isDirectory(place)) throw new PackdeckError(`${file} is reached through ${at}, which is not a folder; ${advice}`);
    }
    return null;
  }
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch {
    throw new PackdeckError(`${file} is not valid JSON; ${advice}`);
  }
  if (!holds(parsed)) throw new PackdeckError(`${file} is not ${what}; ${advice}`);
  return parsed;
}

// For a view: one damaged file must not take the whole window down, so the view gets nothing and the reason to show.
function readSaved<T>(file: string, load: () => T, nothing: T, advice: string): { value: T; error?: string } {
  try {
    return { value: load() };
  } catch (error) {
    if (error instanceof PackdeckError) return { value: nothing, error: error.message };
    return { value: nothing, error: `${file} could not be read (${(error as NodeJS.ErrnoException).code ?? String(error)}); ${advice}` };
  }
}

// The profiles together with the file they were read from, null when there is none, from one read, so a later look can
// tell the very file apart from any other, a missing file from an empty list included.
export function loadProfilesFile(home: string): { profiles: Profile[]; version: string | null } {
  const version = profilesVersion(home);
  const isProfiles = (value: unknown): value is Profile[] => isListOf(isProfile)(value);
  return { profiles: parseSaved(home, PROFILES_FILE, version, orNull(isProfiles), "a list of profiles", FIX_OR_PUT_BACK) ?? [], version };
}

export function loadProfiles(home: string): Profile[] {
  return loadProfilesFile(home).profiles;
}

export function readProfiles(home: string): { profiles: Profile[]; error?: string } {
  const { value: profiles, ...rest } = readSaved(PROFILES_FILE, () => loadProfiles(home), [], FIX_OR_PUT_BACK);
  return { profiles, ...rest };
}

export function profilesVersion(home: string): string | null {
  return readText(path.join(home, PROFILES_FILE));
}

export function writeProfiles(home: string, profiles: Profile[], confirm?: () => void): void {
  atomicWrite(path.join(home, PROFILES_FILE), JSON.stringify(profiles, null, 2) + "\n", confirm);
}

export function saveProfiles(home: string, profiles: Profile[], confirm?: () => void, carried?: { from: string; to: string }): void {
  writeProfiles(home, profiles, confirm);
  settleHeldNames(home, profiles, carried);
}

// The skill names a profile has seen in an installed folder it holds whole. A scan drops a gone skill from the folder's
// record, so this is what keeps its name taken. It lies outside the library, so a lost library keeps it.
export interface HeldNames {
  profile: string;
  packId: string;
  names: string[];
}

const HELD_NAMES_FILE = "held-names.json";

function readHeldNames(home: string): HeldNames[] {
  const isHeldNames = (value: unknown): value is HeldNames[] => isListOf((entry) => isObject(entry) && isText(entry.profile)
    && isText(entry.packId) && isListOf(isText)(entry.names))(value);
  const text = readText(path.join(home, HELD_NAMES_FILE));
  // A link that leads nowhere counts as no names: saving profiles reads these after writing them, and would stop halfway.
  return text === null ? [] : parseSaved(home, HELD_NAMES_FILE, text, orNull(isHeldNames), "a list of held skill names", FIX_OR_PUT_BACK) ?? [];
}

function saveHeldNames(home: string, held: HeldNames[]): void {
  atomicWrite(path.join(home, HELD_NAMES_FILE), JSON.stringify(held, null, 2) + "\n");
}

function wholeFolders(profile: Profile): string[] {
  return profile.members.filter((member) => isWholePackMember(member) && member.packId.startsWith("installed:")).map((member) => member.packId);
}

// The folder's record as the last scan wrote it. loadPacks would leave out skills it cannot reach now.
function recordedSkills(home: string, packId: string): SkillRecord[] {
  const file = path.join(packDir(home, packId), "pack.json");
  return routeLeaf(file, libraryRoot(home))?.isFile() ? (readJson<PackRecord>(file)?.skills ?? []) : [];
}

// A folder skill under a name the profile also takes from a library pack is a clash already made. It is not remembered,
// so that deleting that copy ends the clash.
function rememberNames(names: string[], skills: SkillRecord[], profile: Profile, packs: PackRecord[]): string[] {
  const library = new Set(profile.members.flatMap((member) => {
    if (!isSkillMember(member) || member.packId.startsWith("installed:")) return [];
    const taken = member.skillName === undefined ? (packs.find((pack) => pack.id === member.packId)?.skills.map((skill) => skill.name) ?? []) : [member.skillName];
    return taken.map(skillNameKey);
  }));
  const next = new Set(names);
  for (const skill of skills) {
    // An unreadable skill is listed under its last recorded name or its folder's, neither of them read from it now.
    if (skill.unreadable) continue;
    const key = skillNameKey(skill.name);
    if (library.has(key)) {
      for (const item of next) if (skillNameKey(item) === key) next.delete(item);
    } else next.add(skill.name);
  }
  return [...next].sort();
}

// One entry for each folder a profile holds whole: the one saved for it, or else what the folder's record lists, as for
// a profile saved before names were kept.
function namesFor(home: string, profiles: Profile[], saved: HeldNames[]): HeldNames[] {
  let packs: PackRecord[] | undefined;
  return profiles.flatMap((profile) => wholeFolders(profile).map((packId) =>
    saved.find((entry) => entry.profile === profile.name && entry.packId === packId)
    ?? { profile: profile.name, packId, names: rememberNames([], recordedSkills(home, packId), profile, (packs ??= loadPacks(home))) }));
}

export function loadHeldNames(home: string, profiles: Profile[] = loadProfiles(home)): HeldNames[] {
  return profiles.length === 0 ? [] : namesFor(home, profiles, readHeldNames(home));
}

// Follows profiles just written: a hold that ended drops its names, so none come back with a later one, and a hold that
// began saves what its folder has now. carried gives a renamed or duplicated profile the names of the one it came from.
export function settleHeldNames(home: string, profiles: Profile[], carried?: { from: string; to: string }): void {
  const saved = readHeldNames(home);
  const source = carried
    ? [...saved.filter((entry) => entry.profile !== carried.to), ...saved.filter((entry) => entry.profile === carried.from).map((entry) => ({ ...entry, profile: carried.to }))]
    : saved;
  const next = namesFor(home, profiles, source);
  if (JSON.stringify(next) !== JSON.stringify(saved)) saveHeldNames(home, next);
}

// Called before a scan replaces a folder's record with what it found.
function followHeldNames(home: string, packId: string, found: SkillRecord[]): void {
  const { profiles, error } = readProfiles(home);
  if (error || !profiles.some((profile) => wholeFolders(profile).includes(packId))) return;
  const saved = readHeldNames(home);
  const packs = loadPacks(home);
  const next = namesFor(home, profiles, saved).map((entry) => (entry.packId === packId
    ? { ...entry, names: rememberNames(entry.names, found, profiles.find((profile) => profile.name === entry.profile)!, packs) }
    : entry));
  if (JSON.stringify(next) !== JSON.stringify(saved)) saveHeldNames(home, next);
}

export type WholeFolderRoots = Pick<Homes, "skillRoots" | "unopenedAgentRoot">;
export type WholeFolderCache = Map<string, ClosedFolder | undefined>;

export interface HeldNameEntry {
  packId: string;
  name: string;
  folder: string;
  unopened?: ClosedFolder;
}

function wholeFolderPlace(
  packId: string,
  packs: PackRecord[],
  roots?: WholeFolderRoots,
): { folder?: string; followLinks: boolean; manifestHome?: string; rootId?: string } {
  const pack = packs.find((item) => item.id === packId);
  const rootId = packId.startsWith("installed:") ? packId.slice("installed:".length) : undefined;
  const root = rootId === undefined ? undefined : roots?.skillRoots.find((item) => item.id === rootId);
  const folder = pack?.source ?? root?.path;
  const manifestHome = pack?.manifestHome ?? root?.manifestHome;
  if (folder !== undefined) {
    return { folder, followLinks: !(manifestHome || root?.manifest), manifestHome, rootId };
  }
  return { followLinks: false, rootId };
}

function checkWholeFolder(
  packId: string,
  packs: PackRecord[],
  roots?: WholeFolderRoots,
  cache?: WholeFolderCache,
): ClosedFolder | undefined {
  const place = wholeFolderPlace(packId, packs, roots);
  if (place.folder !== undefined) {
    const key = `${place.followLinks ? "1" : "0"}\0${place.manifestHome ?? ""}\0${place.folder}`;
    if (cache?.has(key)) return cache.get(key);
    const found = unopenedInSkillsFolder(place.folder, place.followLinks, place.manifestHome);
    cache?.set(key, found);
    return found;
  }
  if (!place.rootId || !roots?.unopenedAgentRoot) return undefined;
  const key = `agent\0${place.rootId}`;
  if (cache?.has(key)) return cache.get(key);
  const found = roots.unopenedAgentRoot(place.rootId);
  cache?.set(key, found);
  return found;
}

function takenInstalledKeys(profile: Profile, packs: PackRecord[]): Set<string> {
  return new Set(profile.members.flatMap((member) => {
    if (!isSkillMember(member) || !member.packId.startsWith("installed:")) return [];
    const names = member.skillName === undefined ? (packs.find((pack) => pack.id === member.packId)?.skills.map((skill) => skill.name) ?? []) : [member.skillName];
    return names.map(skillNameKey);
  }));
}

// Per-pack unopened folder for every whole installed folder held by profile, checked independently of missing keys
// so a cached or unreadable skill inside a closed folder still reports the folder.
export function wholeFolderUnopenedMap(
  profile: Profile,
  packs: PackRecord[],
  roots?: WholeFolderRoots,
  cache?: WholeFolderCache,
): Map<string, ClosedFolder> {
  const found = new Map<string, ClosedFolder>();
  for (const packId of wholeFolders(profile)) {
    if (found.has(packId)) continue;
    const unopened = checkWholeFolder(packId, packs, roots, cache);
    if (unopened) found.set(packId, unopened);
  }
  return found;
}

function unopenedForPresentSkill(
  skill: SkillRecord,
  pack: PackRecord | undefined,
  wholeUnopened: ClosedFolder,
  followLinks: boolean,
  manifestHome?: string,
): ClosedFolder | undefined {
  if (
    insideSource(skill.directory, wholeUnopened.path)
    || insideSource(wholeUnopened.path, skill.directory)
    || (pack && insideSource(pack.source, wholeUnopened.path))
  ) {
    return wholeUnopened;
  }
  // Another closed subfolder came first in directory order: inspect this skill's own folder, and if its cached copy
  // is already gone from disk, wholeUnopened is what prevents confirming whether the skill moved there.
  const own = unopenedInSkillsFolder(skill.directory, followLinks, manifestHome);
  if (own) return own;
  try {
    fs.lstatSync(path.join(skill.directory, "SKILL.md"));
    return undefined;
  } catch (error) {
    return isGone(error) ? wholeUnopened : { path: skill.directory, error: error as NodeJS.ErrnoException };
  }
}

export function tagWholeFolderSkills(
  skills: SkillRecord[],
  packs: PackRecord[],
  unopenedWhole: ReadonlyMap<string, ClosedFolder>,
  roots?: WholeFolderRoots,
): NamedSkill[] {
  if (unopenedWhole.size === 0) return skills;
  return skills.map((skill) => {
    const wholeUnopened = unopenedWhole.get(skill.packId);
    if (!wholeUnopened) return skill;
    const place = wholeFolderPlace(skill.packId, packs, roots);
    const pack = packs.find((item) => item.id === skill.packId);
    const unopened = unopenedForPresentSkill(skill, pack, wholeUnopened, place.followLinks, place.manifestHome);
    return unopened ? { ...skill, unopened } : skill;
  });
}

// Names a profile keeps for its whole installed folders that no installed skill it currently holds has.
// When any whole folder keeping a skill key cannot be opened (or holds an unopened folder inside it), that entry carries
// unopened and wins over an open folder keeping the same key so the name cannot be freed while the folder stays closed.
export function missingHeldNames(
  profile: Profile,
  packs: PackRecord[],
  held: HeldNames[],
  roots?: WholeFolderRoots,
  cache: WholeFolderCache = new Map(),
  taken: ReadonlySet<string> = takenInstalledKeys(profile, packs),
): HeldNameEntry[] {
  const candidates = wholeFolders(profile).flatMap((packId) => {
    const names = (held.find((entry) => entry.profile === profile.name && entry.packId === packId)?.names ?? [])
      .filter((name) => !taken.has(skillNameKey(name)));
    if (names.length === 0) return [];
    const place = wholeFolderPlace(packId, packs, roots);
    const unopened = checkWholeFolder(packId, packs, roots, cache);
    return names.map((name) => ({ packId, name, folder: place.folder ?? packId, ...(unopened ? { unopened } : {}) }));
  });
  const ordered = [...candidates.filter((item) => item.unopened), ...candidates.filter((item) => !item.unopened)];
  const seen = new Set<string>();
  return ordered.filter((item) => {
    const key = skillNameKey(item.name);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

// The names a profile holds from its whole folders that no skill it holds from an installed folder has now,
// leaving out names whose whole folder cannot be opened.
export function goneHeldNames(
  profile: Profile,
  packs: PackRecord[],
  held: HeldNames[],
  roots?: WholeFolderRoots,
  cache?: WholeFolderCache,
  taken?: ReadonlySet<string>,
): { packId: string; name: string; folder: string }[] {
  return missingHeldNames(profile, packs, held, roots, cache, taken)
    .filter((item) => !item.unopened)
    .map(({ packId, name, folder }) => ({ packId, name, folder }));
}

// Derives both status lists from one per-request assessment of each distinct whole folder root and one taken set per profile.
export function wholeFolderStatus(
  profiles: Profile[],
  packs: PackRecord[],
  held: HeldNames[],
  roots?: WholeFolderRoots,
): {
  goneNames: Array<{ profile: string; packId: string; name: string }>;
  unopenedWholeFolders: Array<{ profile: string; packId: string; path: string; code: string }>;
} {
  const cache: WholeFolderCache = new Map();
  const goneNames: Array<{ profile: string; packId: string; name: string }> = [];
  const unopenedWholeFolders: Array<{ profile: string; packId: string; path: string; code: string }> = [];
  for (const profile of profiles) {
    const whole = [...new Set(wholeFolders(profile))];
    if (whole.length === 0) continue;
    const taken = takenInstalledKeys(profile, packs);
    for (const packId of whole) {
      const unopened = checkWholeFolder(packId, packs, roots, cache);
      if (unopened) {
        unopenedWholeFolders.push({ profile: profile.name, packId, path: unopened.path, code: unopened.error.code ?? "error" });
      }
    }
    for (const item of missingHeldNames(profile, packs, held, roots, cache, taken)) {
      if (!item.unopened) goneNames.push({ profile: profile.name, packId: item.packId, name: item.name });
    }
  }
  return { goneNames, unopenedWholeFolders };
}

// Two spellings with one key take one name, so they are one name to keep and to let go.
export function keepsName(home: string, profileName: string, packId: string, name: string): boolean {
  const key = skillNameKey(name);
  return loadHeldNames(home).some((entry) => entry.profile === profileName && entry.packId === packId && entry.names.some((item) => skillNameKey(item) === key));
}

// The first unopened whole folder of profile that keeps skillNameKey(name), if any.
export function unopenedFolderForHeldName(
  profile: Profile,
  packs: PackRecord[],
  held: HeldNames[],
  name: string,
  roots?: WholeFolderRoots,
  cache?: WholeFolderCache,
): ClosedFolder | undefined {
  const key = skillNameKey(name);
  for (const id of wholeFolders(profile)) {
    const entry = held.find((item) => item.profile === profile.name && item.packId === id);
    if (!entry?.names.some((item) => skillNameKey(item) === key)) continue;
    const unopened = checkWholeFolder(id, packs, roots, cache);
    if (unopened) return unopened;
  }
  return undefined;
}

// Lets a gone name of a whole folder go and returns that folder, or null where the profile keeps no such name or the
// folder still holds it. Refuses while any whole folder of the profile keeping that name cannot be opened.
export function releaseHeldName(home: string, profile: Profile, packId: string, name: string, roots?: WholeFolderRoots): string | null {
  if (!keepsName(home, profile.name, packId, name)) return null;
  const held = loadHeldNames(home);
  const packs = loadPacks(home);
  const cache: WholeFolderCache = new Map();
  const blocked = unopenedFolderForHeldName(profile, packs, held, name, roots, cache);
  if (blocked) {
    throw new PackdeckError(`${couldNotOpen(blocked)}, so ${profile.name} cannot give up the name ${name} until the folder opens`, closedFolderCliCode(blocked));
  }
  const key = skillNameKey(name);
  if (!goneHeldNames(profile, packs, held, roots, cache).some((item) => skillNameKey(item.name) === key)) return null;
  saveHeldNames(home, held.map((entry) => (entry.profile === profile.name ? { ...entry, names: entry.names.filter((item) => skillNameKey(item) !== key) } : entry)));
  return packs.find((pack) => pack.id === packId)?.source ?? roots?.skillRoots.find((item) => `installed:${item.id}` === packId)?.path ?? packId;
}

// For a change: it stops on a file it cannot read, because saving the switches again would replace what the file holds.
export function loadSwitches(home: string): SkillSwitch[] {
  const isSwitches = (value: unknown): value is SkillSwitch[] => isListOf(isSkillSwitch)(value);
  return parseSaved(home, SWITCHES_FILE, readText(path.join(home, SWITCHES_FILE)), isSwitches, "a list of skill switches", FIX_OR_REMOVE) ?? [];
}

export function readSwitches(home: string): { switches: SkillSwitch[]; error?: string } {
  const { value: switches, ...rest } = readSaved(SWITCHES_FILE, () => loadSwitches(home), [], FIX_OR_REMOVE);
  return { switches, ...rest };
}

export function saveSwitches(home: string, switches: SkillSwitch[]): void {
  atomicWrite(path.join(home, SWITCHES_FILE), JSON.stringify(switches, null, 2) + "\n");
}

export type SwitchReceiptKind = "profile" | "pack" | "skill" | "hook" | "subagent" | "mcp" | "command" | "restore";

export interface SwitchReceipt {
  id: string;
  at: string;
  kind: SwitchReceiptKind;
  action: string;
  summary: string[];
  recovery: string;
}

export const SWITCH_RECEIPTS_FILE = "switch-receipts.json";
export const SWITCH_RECEIPTS_KEEP = 20;

export function loadSwitchReceipts(home: string): { keep: number; receipts: SwitchReceipt[] } {
  const file = path.join(home, SWITCH_RECEIPTS_FILE);
  const raw = readText(file);
  if (raw === null) return { keep: SWITCH_RECEIPTS_KEEP, receipts: [] };
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch {
    throw new PackdeckError(`${SWITCH_RECEIPTS_FILE} is not valid JSON; fix or remove it in the Packdeck folder`);
  }
  const obj = parsed as { version?: unknown; keep?: unknown; receipts?: unknown } | null;
  if (!obj || obj.version !== 1 || !Array.isArray(obj.receipts) || !Number.isSafeInteger(obj.keep) || (obj.keep as number) < 1) {
    throw new PackdeckError(`${SWITCH_RECEIPTS_FILE} is not a receipts log this version reads`);
  }
  return { keep: obj.keep as number, receipts: obj.receipts as SwitchReceipt[] };
}

export function appendSwitchReceipt(home: string, entry: Omit<SwitchReceipt, "id" | "at">): SwitchReceipt {
  const current = loadSwitchReceipts(home);
  const receipt: SwitchReceipt = {
    id: `rcpt-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
    at: new Date().toISOString(),
    ...entry,
  };
  const next = [receipt, ...current.receipts].slice(0, current.keep);
  atomicWrite(path.join(home, SWITCH_RECEIPTS_FILE), JSON.stringify({ version: 1, keep: current.keep, receipts: next }, null, 2) + "\n");
  return receipt;
}

export function normalizeTags(tags: readonly string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of tags) {
    if (typeof raw !== "string") continue;
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const lower = trimmed.toLowerCase();
    if (seen.has(lower)) continue;
    seen.add(lower);
    out.push(trimmed);
  }
  return out;
}

export function loadTags(home: string): Record<string, string[]> {
  const saved = readJson<Record<string, unknown>>(path.join(home, "tags.json"));
  if (!saved || typeof saved !== "object" || Array.isArray(saved)) return {};
  const out: Record<string, string[]> = {};
  for (const [rawKey, rawValue] of Object.entries(saved)) {
    const key = rawKey.trim();
    if (!key || !Array.isArray(rawValue)) continue;
    const normalized = normalizeTags(rawValue.filter((item): item is string => typeof item === "string"));
    if (normalized.length > 0) out[key] = normalized;
  }
  return out;
}

function tagsText(tags: Record<string, string[]>): string {
  const clean: Record<string, string[]> = {};
  for (const key of Object.keys(tags).sort()) {
    const k = key.trim();
    if (!k) continue;
    const normalized = normalizeTags(tags[key] ?? []);
    if (normalized.length > 0) clean[k] = normalized;
  }
  return JSON.stringify(clean, null, 2) + "\n";
}

export function saveTags(home: string, tags: Record<string, string[]>): void {
  atomicWrite(path.join(home, "tags.json"), tagsText(tags));
}

export function saveTagsYielding(home: string, tags: Record<string, string[]>, confirm: () => void, settle: () => Promise<void>): Promise<void> {
  return atomicWriteYielding(path.join(home, "tags.json"), tagsText(tags), confirm, settle);
}

const noState = (): StateFile => ({ version: 1, files: {}, takeovers: [] });

export function loadState(home: string): StateFile {
  return parseSaved(home, STATE_FILE, readText(path.join(home, STATE_FILE)), orNull(isStateFile), "a record of changed agent settings", FIX_OR_PUT_BACK) ?? noState();
}

export function readState(home: string): { state: StateFile; error?: string } {
  const { value: state, ...rest } = readSaved(STATE_FILE, () => loadState(home), noState(), FIX_OR_PUT_BACK);
  return { state, ...rest };
}

export function saveState(home: string, state: StateFile): void {
  atomicWrite(path.join(home, STATE_FILE), JSON.stringify(state, null, 2) + "\n");
}

export interface CustomSkillRoot {
  id: string;
  path: string;
}

export interface PackdeckSettings {
  singleSkillSwitch: "off" | "on";
  packUpdates?: "off" | "on";
  batchLibrarySwitch?: "off" | "on";
  customSkillRoots?: CustomSkillRoot[];
  // How a person saves a build draft an agent made: "app", the default, only by Save in the desktop app; "typed-name"
  // also by typing its name in their own terminal. Only the app's Settings change it: a packdeck command that did
  // could be run by the agent, which could then save its own draft.
  agentDraftSave?: "app" | "typed-name";
  // Whether a change set refuses to remove a pack whose yes for hooks or tool servers still stands. "on", the default,
  // is not written; "off" lets Apply take the yes back as it removes the pack.
  withdrawBeforeRemoval?: "off" | "on";
  // Where Ask Packdeck opens: "dock", the default, is not written; "studio" opens it as a thread in AI Studio.
  askPanel?: "dock" | "studio";
  // Where the desktop app shows a reply while a Send writes it: under its request in the thread (the default) or in
  // the Live tab.
  liveReply?: "thread" | "tab";
  // Whether the read-only Loadout view is shown in the sidebar and command palette. "off", the default, is not written.
  loadoutView?: "off" | "on";
  // Whether a person has opted in to reviewing direct, version-pinned package runner invocations
  // (npx, uvx, bunx, pnpm dlx, pipx run) for pack parts. Off by default and not written when off.
  packageRunners?: "off" | "on";
  // How Packdeck prevents Grok Build from duplicating Claude Code and Cursor folders: "smart-omission" (the default,
  // not written) omits duplicates per harness while keeping compatibility on; "disable-compat" sets Grok's
  // [compat.claude] and [compat.cursor] skills, agents and hooks flags to false.
  grokDedupeMode?: GrokDedupeMode;
}

export function loadSettings(home: string): PackdeckSettings {
  const saved = readJson<Partial<PackdeckSettings>>(path.join(home, "settings.json"));
  const customSkillRoots = Array.isArray(saved?.customSkillRoots)
    ? saved.customSkillRoots.filter((item): item is CustomSkillRoot => Boolean(item && typeof item.id === "string" && typeof item.path === "string"))
    : undefined;
  return {
    singleSkillSwitch: saved?.singleSkillSwitch === "on" ? "on" : "off",
    ...(saved?.packUpdates === "on" ? { packUpdates: "on" as const } : {}),
    batchLibrarySwitch: saved?.batchLibrarySwitch === "off" ? "off" : "on",
    ...(customSkillRoots?.length ? { customSkillRoots } : {}),
    agentDraftSave: saved?.agentDraftSave === "typed-name" ? "typed-name" : "app",
    withdrawBeforeRemoval: saved?.withdrawBeforeRemoval === "off" ? "off" : "on",
    askPanel: saved?.askPanel === "studio" ? "studio" : "dock",
    liveReply: saved?.liveReply === "tab" ? "tab" : "thread",
    loadoutView: saved?.loadoutView === "on" ? "on" : "off",
    ...(saved?.packageRunners === "on" ? { packageRunners: "on" as const } : {}),
    grokDedupeMode: saved?.grokDedupeMode === "disable-compat" ? "disable-compat" : "smart-omission",
  };
}

export function packageRunnersAllowed(home: string): boolean {
  return loadSettings(home).packageRunners === "on";
}

export function saveSettings(home: string, settings: PackdeckSettings): void {
  const next: PackdeckSettings = {
    singleSkillSwitch: settings.singleSkillSwitch === "on" ? "on" : "off",
    ...(settings.packUpdates === "on" ? { packUpdates: "on" as const } : {}),
    ...(settings.batchLibrarySwitch === "off" ? { batchLibrarySwitch: "off" } : {}),
    ...(settings.customSkillRoots?.length ? { customSkillRoots: settings.customSkillRoots } : {}),
    ...(settings.agentDraftSave === "typed-name" ? { agentDraftSave: "typed-name" } : {}),
    ...(settings.withdrawBeforeRemoval === "off" ? { withdrawBeforeRemoval: "off" } : {}),
    ...(settings.askPanel === "studio" ? { askPanel: "studio" } : {}),
    ...(settings.liveReply === "tab" ? { liveReply: "tab" } : {}),
    ...(settings.loadoutView === "on" ? { loadoutView: "on" } : {}),
    ...(settings.packageRunners === "on" ? { packageRunners: "on" as const } : {}),
    ...(settings.grokDedupeMode === "disable-compat" ? { grokDedupeMode: "disable-compat" } : {}),
  };
  fs.writeFileSync(path.join(home, "settings.json"), JSON.stringify(next, null, 2) + "\n");
}

export function loadQuarantine(home: string): QuarantineEntry[] {
  return readJson<QuarantineEntry[]>(path.join(home, "disabled", "manifest.json")) ?? [];
}

// For work that a damaged record must not stop, such as Restore taking hooks out of generated plugins: it goes on as if
// nothing were switched off. A switch uses loadQuarantine, so that it never writes over a record it could not read.
export function readableQuarantine(home: string, damaged?: (record: string, error: Error) => void): QuarantineEntry[] {
  try {
    return loadQuarantine(home);
  } catch (error) {
    damaged?.(path.join(home, "disabled", "manifest.json"), error as Error);
    return [];
  }
}

export function saveQuarantine(home: string, entries: QuarantineEntry[]): void {
  const dir = path.join(home, "disabled");
  if (entries.length === 0) {
    replacePluginPath(path.join(dir, "manifest.json"));
    return;
  }
  fs.mkdirSync(dir, { recursive: true });
  atomicWrite(path.join(dir, "manifest.json"), JSON.stringify(entries, null, 2) + "\n");
}

// Every entry as it stands, for a change that saves the record again: one Packdeck cannot use stays for the person to fix.
// Null is refused: Packdeck removes this file once nothing is switched off, so a file holding null has lost its entries.
export function switchedOffRecord(home: string): unknown[] {
  const isList = (value: unknown): value is unknown[] => Array.isArray(value);
  return parseSaved(home, SWITCHED_OFF_FILES, readText(path.join(home, SWITCHED_OFF_FILES)), isList, "a list of switched-off files", FIX_OR_PUT_BACK) ?? [];
}

// An entry with a wrong field passes, so that one does not stop every switch and list; Restore looks into each. It comes
// last, so that a look by id finds the entry whose file can go back.
export function loadEntityQuarantine(home: string): EntityQuarantineEntry[] {
  const entries = switchedOffRecord(home).filter(isObject) as unknown as EntityQuarantineEntry[];
  return [...entries.filter(isRestorable), ...entries.filter((entry) => !isRestorable(entry))];
}

// For Restore: the entries it can put back, the last one first and one that is there twice only once, and what is wrong with
// the record when it does not hold them all.
export function restorableEntities(home: string): { entries: EntityQuarantineEntry[]; error?: string } {
  const { value, error } = readSaved(SWITCHED_OFF_FILES, () => switchedOffRecord(home), [], FIX_OR_PUT_BACK);
  const entries = [...new Map(value.filter(isRestorable).reverse().map((entry) => [JSON.stringify(entry), entry])).values()];
  const wrong = value.flatMap((entry, at) => isRestorable(entry) ? [] : [isObject(entry) && isText(entry.name) && entry.name ? entry.name : `number ${at + 1}`]);
  if (error || wrong.length === 0) return { entries, ...(error ? { error } : {}) };
  // Not to put back a whole copy: the files of the other entries go back now, and it would still list them.
  const [what, fix] = wrong.length === 1 ? ["an entry", "it"] : [`${wrong.length} entries`, "them"];
  return { entries, error: `${SWITCHED_OFF_FILES} has ${what} Packdeck cannot use (${wrong.join(", ")}); fix ${fix} in the Packdeck folder` };
}

// Takes the entry of a file that went back off the record, and gives the place it had there. An entry that differs in
// anything stays, whatever id and paths it has: it did not go back.
export function forgetSwitchedOff(home: string, entry: EntityQuarantineEntry): number {
  const record = switchedOffRecord(home), text = JSON.stringify(entry);
  const wentBack = (other: unknown) => JSON.stringify(other) === text;
  saveEntityQuarantine(home, record.filter((other) => !wentBack(other)));
  return record.findIndex(wentBack);
}

export function saveEntityQuarantine(home: string, entries: unknown[]): void {
  const dir = path.join(home, "disabled");
  if (entries.length === 0) {
    replacePluginPath(path.join(dir, "entities.json"));
    return;
  }
  fs.mkdirSync(dir, { recursive: true });
  atomicWrite(path.join(dir, "entities.json"), JSON.stringify(entries, null, 2) + "\n");
}

export type ParseSourceOptions = { remoteOnly?: boolean };

export function parseSource(source: string, options?: ParseSourceOptions): {
  id: string;
  git: string | null;
  local: string | null;
  subpath: string | null;
  branch: string | null;
  kind: "tree" | "blob" | null;
  refpath: string | null;
} {
  const trimmed = source.trim().replace(/[?#].*$/, "").replace(/\/+$/, "").replace(/\.git$/, "");
  const github = matchGithubSource(trimmed);
  // Bare github.com/owner/repo can name a local checkout; explicit links and remoteOnly lookups skip disk probes.
  if (github && (github.explicit || options?.remoteOnly || !isDirectory(source))) {
    const refpath = github.rawRefpath ? decodeURIComponent(github.rawRefpath).replace(/\/+$/, "") : null;
    const naive = refpath?.match(/^([^/]+)(?:\/(.+))?$/);
    const branch = naive?.[1] ?? null;
    const subpath = naive?.[2] ?? null;
    const id = subpath ? `${github.owner}/${github.repo}/${subpath}` : `${github.owner}/${github.repo}`;
    return { id, git: `https://github.com/${github.owner}/${github.repo}.git`, local: null, subpath, branch, kind: github.kind, refpath };
  }
  // A folder's own name can hold what is dropped above, as dir/my#folder does, so the text as given is looked for too.
  if (/^[^/\\]+\/[^/\\]+$/.test(trimmed) && (options?.remoteOnly || (!fs.existsSync(trimmed) && !fs.existsSync(source)))) {
    return { id: trimmed, git: `https://github.com/${trimmed}.git`, local: null, subpath: null, branch: null, kind: null, refpath: null };
  }
  if (!options?.remoteOnly && fs.existsSync(source)) {
    const resolved = path.resolve(source);
    return { id: path.basename(resolved), git: null, local: resolved, subpath: null, branch: null, kind: null, refpath: null };
  }
  throw new PackdeckError(`cannot add ${source}: not a GitHub pack or a folder`, "INVALID_USAGE");
}

// The engine runs git and agent commands synchronously, and the desktop app waits for a running request
// before it quits, so a stuck command must fail rather than wait forever. Clones of large packs need minutes.
// A synchronous call cannot send SIGTERM and later escalate: it sends one signal at the timeout and then waits
// for the command to exit, so a command that ignores SIGTERM would still hang. SIGKILL ends only that command;
// the engine process survives and reports the failure.
export function commandLimit(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): { timeout: number; killSignal: "SIGKILL" } {
  const text = envValue(env, "PACKDECK_COMMAND_TIMEOUT_MS", platform);
  if (text === undefined || text === "") return { timeout: 5 * 60 * 1000, killSignal: "SIGKILL" };
  const timeout = Number(text);
  if (!/^[1-9][0-9]*$/.test(text) || !Number.isSafeInteger(timeout)) {
    throw new PackdeckError("PACKDECK_COMMAND_TIMEOUT_MS must be a whole number of milliseconds above zero", "INVALID_USAGE");
  }
  return { timeout, killSignal: "SIGKILL" };
}

function gitEnv(): NodeJS.ProcessEnv {
  return { ...process.env, GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never" };
}

function repoIdOf(git: string): string {
  return git.slice("https://github.com/".length, -".git".length);
}

function listedRefs(git: string): { heads: Set<string>; tags: Set<string> } {
  let text = "";
  try {
    text = execFileSync("git", ["ls-remote", "--heads", "--tags", git], { ...commandLimit(), encoding: "utf8", env: gitEnv(), stdio: ["ignore", "pipe", "pipe"] });
  } catch {
    throw new PackdeckError(`cannot read branches for ${git}`);
  }
  const heads = new Set<string>();
  const tags = new Set<string>();
  for (const line of text.split(/\r?\n/)) {
    const ref = line.split("\t")[1];
    if (!ref || ref.endsWith("^{}")) continue;
    if (ref.startsWith("refs/heads/")) heads.add(ref.slice("refs/heads/".length));
    else if (ref.startsWith("refs/tags/")) tags.add(ref.slice("refs/tags/".length));
  }
  return { heads, tags };
}

function resolveRef(git: string, refpath: string): {
  ref: string;
  subpath: string | null;
  commit: boolean;
  refKind: GitRefKind;
  fullRef?: string;
  refAmbiguous?: boolean;
} {
  const { heads, tags } = listedRefs(git);
  const parts = refpath.split("/").filter(Boolean);
  if (parts[0] === "refs" && (parts[1] === "heads" || parts[1] === "tags") && parts.length >= 3) {
    const targetSet = parts[1] === "heads" ? heads : tags;
    const kind: GitRefKind = parts[1] === "heads" ? "branch" : "tag";
    for (let length = parts.length; length >= 3; length -= 1) {
      const ref = parts.slice(2, length).join("/");
      if (!targetSet.has(ref)) continue;
      const rest = parts.slice(length).join("/");
      return {
        ref,
        subpath: rest || null,
        commit: false,
        refKind: kind,
        fullRef: `refs/${parts[1]}/${ref}`,
        refAmbiguous: heads.has(ref) && tags.has(ref),
      };
    }
  }
  for (let length = parts.length; length >= 1; length -= 1) {
    const ref = parts.slice(0, length).join("/");
    const isHead = heads.has(ref);
    const isTag = tags.has(ref);
    if (!isHead && !isTag) continue;
    const rest = parts.slice(length).join("/");
    return {
      ref,
      subpath: rest || null,
      commit: false,
      refKind: isHead ? "branch" : "tag",
      fullRef: isHead ? `refs/heads/${ref}` : `refs/tags/${ref}`,
      refAmbiguous: isHead && isTag,
    };
  }
  if (/^[0-9a-f]{7,40}$/i.test(parts[0] ?? "")) {
    const rest = parts.slice(1).join("/");
    return { ref: parts[0], subpath: rest || null, commit: true, refKind: "commit", refAmbiguous: false };
  }
  throw new PackdeckError(`no branch ${refpath}`, "NOT_FOUND");
}

// The source to add for a link that ends in a "#" part: GitHub's link to that version when the repository has it, and
// otherwise the link without the part, which is named so the person can be told. A link that already names a version
// keeps it. A source saved with its part was fetched without it, so giving that text again changes nothing.
export function sourceWithVersion(home: string, source: string, options?: ParseSourceOptions): { source: string; ignoredLinkPart?: string } {
  const parsed = parseSource(source, options);
  const { link, part } = splitLinkPart(source);
  if (!parsed.git || part === undefined) return { source };
  if (loadPacks(home).some((pack) => pack.source === source)) return { source, ignoredLinkPart: part };
  if (!parsed.refpath) {
    const version = versionInPart(part);
    const named = () => {
      const { heads, tags } = listedRefs(parsed.git!);
      const [, kind, short] = /^refs\/(heads|tags)\/(.+)$/.exec(version) ?? [];
      return kind ? (kind === "heads" ? heads : tags).has(short) : heads.has(version) || tags.has(version);
    };
    const saved = /^[0-9a-f]{40}$/i.test(version) || named() ? versionLink(repoIdOf(parsed.git), version) : null;
    if (saved) return { source: saved };
  }
  return { source: link, ignoredLinkPart: part };
}

function skillFolder(subpath: string | null): string | null {
  if (!subpath) return null;
  const parent = path.posix.dirname(subpath);
  return parent === "." ? null : parent;
}

function insidePack(directory: string, folder: string): string {
  const base = path.resolve(directory);
  const root = path.resolve(directory, folder);
  if (root !== base && !root.startsWith(base + path.sep)) throw new PackdeckError(`${folder} is outside the pack`, "REFUSED");
  return root;
}

// Even an existence check can reach outside the pack. Name the link in the requested path, not its target.
function packEntry(directory: string, file: string): fs.BigIntStats | null {
  let link: string | undefined;
  const leaf = routeLeaf(file, directory, (place, stat) => {
    if (stat?.isSymbolicLink()) link = place;
  });
  if (link) throw new PackdeckError(`${path.relative(directory, link) || "files"} is a link; use a plain file or folder instead`, "REFUSED");
  return leaf;
}

function readNamedSkillFolders(directory: string, packId: string, author: string, folders: string[], check?: () => void): ReturnType<typeof discoverSkills> {
  return folders.flatMap((folder) => {
    const root = insidePack(directory, folder);
    if (!packEntry(directory, root)?.isDirectory()) throw new PackdeckError(`no skill folder ${folder}`, "NOT_FOUND");
    return discoverSkills(root, packId, author, false, check);
  });
}

const manifestFiles = ["plugin.json", path.join(".claude-plugin", "plugin.json"), path.join(".cursor-plugin", "plugin.json"), path.join(".codex-plugin", "plugin.json"), path.join(".grok-plugin", "plugin.json")];

// The two fields attribution reads from a plugin manifest.
type Attribution = { name?: string; author?: string };

// One scan's manifests, read once by file however many folders share them and kept only as the
// fields attribution reads, and the scan's own check, called at every folder level walked.
interface PluginScan { manifests: Map<string, Attribution | null>; check?: () => void }

function manifestAt(directory: string, file: string, scan: PluginScan): Attribution | null {
  if (scan.manifests.has(file)) return scan.manifests.get(file)!;
  let manifest: Attribution | null = null;
  // Attribution is optional: a linked manifest must not hide another plain one or block a plain skill folder.
  if (routeLeaf(file, directory)?.isFile()) {
    try {
      const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as { name?: string; author?: { name?: string } } | null;
      if (parsed && typeof parsed === "object") manifest = { name: parsed.name, author: parsed.author?.name };
    } catch {}
  }
  scan.manifests.set(file, manifest);
  return manifest;
}

function pluginAt(directory: string, folder: string, scan: PluginScan): { name?: string; author?: string } | null {
  const base = path.resolve(directory);
  let current = insidePack(directory, folder);
  let name: string | undefined;
  while (true) {
    scan.check?.();
    for (const relative of manifestFiles) {
      const parsed = manifestAt(base, path.join(current, relative), scan);
      if (!parsed) continue;
      if (!name && parsed.name) name = parsed.name;
      if (parsed.author) return { name: name ?? parsed.name, author: parsed.author };
    }
    if (current === base) return name ? { name } : null;
    const parent = path.dirname(current);
    if (parent === current) return name ? { name } : null;
    current = parent;
  }
}

function authorFromFolders(directory: string, fallback: string, folders: string[], check?: () => void): { author: string; pluginNames: string[] } {
  const names: string[] = [];
  let author = fallback;
  const scan: PluginScan = { manifests: new Map(), check };
  for (const folder of folders) {
    const plugin = pluginAt(directory, folder, scan);
    if (!plugin) continue;
    if (plugin.name) names.push(plugin.name);
    if (plugin.author && author === fallback) author = plugin.author;
  }
  return { author, pluginNames: [...new Set(names)] };
}

function foldersFor(skillFolders: string[], subpath: string | null): string[] {
  if (skillFolders.length === 0) return subpath ? [subpath] : [];
  return subpath ? skillFolders.map((folder) => `${subpath}/${folder}`.replace(/\/+$/, "")) : skillFolders;
}

export function describePack(
  directory: string,
  id: string,
  source: string,
  fallback: string,
  commit: string | null,
  branch: string | null,
  defaultBranch: string | null,
  skillFolders: string[],
  subpath: string | null,
  check?: () => void,
): PackRecord {
  const folders = foldersFor(skillFolders, subpath);
  const scope = commit || subpath ? { sourceSubpath: subpath ?? "" } : {};
  if (folders.length > 0) {
    const { author, pluginNames } = authorFromFolders(directory, fallback, folders, check);
    return { id, source, ...scope, author, commit, branch, defaultBranch, skills: readNamedSkillFolders(directory, id, author, folders, check), installedPluginNames: pluginNames };
  }
  const discovered = discoverSkills(directory, id, fallback, false, check);
  const { author, pluginNames, skills } = authorsFromSkills(directory, fallback, discovered, check);
  return { id, source, ...scope, author, commit, branch, defaultBranch, skills, installedPluginNames: pluginNames };
}

function authorsFromSkills(
  directory: string,
  fallback: string,
  skills: SkillRecord[],
  check?: () => void,
): { author: string; pluginNames: string[]; skills: SkillRecord[] } {
  const names: string[] = [];
  let author = fallback;
  const scan: PluginScan = { manifests: new Map(), check };
  const next = skills.map((skill) => {
    const plugin = pluginAt(directory, path.relative(directory, skill.directory), scan);
    if (!plugin) return skill;
    if (plugin.name) names.push(plugin.name);
    if (plugin.author && author === fallback) author = plugin.author;
    return { ...skill, author: skill.author !== fallback ? skill.author : plugin.author ?? fallback };
  });
  return { author, pluginNames: [...new Set(names)], skills: next };
}

function sameSkillFolder(left: string, right: string): boolean {
  return path.resolve(left) === path.resolve(right) || sameFolderSpelledPlainly(left, right);
}

// Two library skill folders are the same copy only when SKILL.md and every published file in them match byte for byte
// inside filesRoot. A missing, linked or unreadable file leaves that unconfirmed, so it is not treated as the same.
function sameSkillCopy(filesRoot: string, left: SkillRecord, right: SkillRecord): boolean {
  const read = (skill: SkillRecord): { files: string[]; bytes: Map<string, Buffer> } | null => {
    if (!routeLeaf(skill.directory, filesRoot)?.isDirectory()) return null;
    let unopened = false;
    const rawLinks: string[] = [];
    let files: string[];
    try {
      files = listSkillFiles(skill.directory, rawLinks, () => { unopened = true; });
    } catch {
      return null;
    }
    if (unopened || rawLinks.length > 0 || !files.includes("SKILL.md")) return null;
    const bytes = new Map<string, Buffer>();
    for (const file of files) {
      try {
        bytes.set(file, fs.readFileSync(path.join(skill.directory, file)));
      } catch {
        return null;
      }
    }
    return { files, bytes };
  };
  const first = read(left);
  const second = read(right);
  if (!first || !second || first.files.length !== second.files.length) return false;
  return first.files.every((file, index) => file === second.files[index] && first.bytes.get(file)!.equals(second.bytes.get(file)!));
}

function packRelative(root: string, directory: string): string {
  return path.relative(root, directory).split(path.sep).join("/") || ".";
}

// The folder that --skills must name, inside root, to list this skill at relativePath again.
function folderToName(root: string, skill: SkillRecord, relativePath: string | undefined): string {
  const folder = packRelative(root, skill.directory);
  if (!relativePath) return folder;
  const candidate = packRelative(root, path.join(skill.directory, path.posix.relative(relativePath, ".")));
  return candidate === ".." || candidate.startsWith("../") || path.isAbsolute(candidate) ? folder : candidate;
}

// A second, different copy of a skill held by name or a skill gone from its recorded path would prevent turning that
// profile on. Leaving out the held folder for a different copy of the same name would swap it silently. A path the pack
// already lacked, as an imported profile can hold, is not lost here. Both records' skill folders lie inside filesRoot.
function keepsHeldSkills(home: string, before: PackRecord, after: PackRecord, filesRoot: string): void {
  const root = path.join(filesRoot, after.sourceSubpath ?? "");
  for (const profile of loadProfiles(home)) {
    for (const member of profile.members) {
      if (member.packId !== after.id || !isSkillMember(member)) continue;
      const { skillName, relativePath } = member;
      if (!skillName || !after.skills.some((skill) => skill.name === skillName)) {
        throw new PackdeckError(`${profile.name} holds ${skillName ?? "the whole pack"}`, "REFUSED");
      }
      const held = (skill: SkillRecord) => skill.name === skillName && (!relativePath || skill.relativePath === relativePath);
      if (after.skills.some(held)) {
        let next: SkillRecord;
        try {
          [next] = copiesOf(after, skillName, undefined, relativePath);
        } catch (error) {
          throw new PackdeckError(`${profile.name} holds ${skillName}, but ${(error as Error).message}`, { cause: error, code: cliCodeOf(error) ?? "REFUSED" });
        }
        const prior = before.skills.filter(held);
        if (prior.length === 0) continue;
        // Narrowing an already-ambiguous pack to one of its existing copies resolves it; replacing with another copy swaps.
        let resolved: SkillRecord[] = prior;
        try {
          resolved = copiesOf(before, skillName, undefined, relativePath);
        } catch (error) {
          if (!(error instanceof PackdeckError)) throw error;
        }
        if (resolved.some((prev) => sameSkillFolder(prev.directory, next.directory) || sameSkillCopy(filesRoot, prev, next))) continue;
        const to = packRelative(root, next.directory);
        const froms = [...new Set(resolved.map((skill) => packRelative(root, skill.directory)))].join(" or ");
        const keeps = [...new Set(resolved.map((skill) => folderToName(root, skill, relativePath)))].join(" or ");
        throw new PackdeckError(`${profile.name} holds ${skillName} from ${froms}, not ${to}; keep ${keeps} with --skills, or remove ${skillName} from ${profile.name} first`, "REFUSED");
      }
      const lost = before.skills.find(held);
      if (!lost || !relativePath) continue;
      const folder = packRelative(root, path.join(lost.directory, path.posix.relative(relativePath, ".")));
      throw new PackdeckError(`${profile.name} holds ${skillName} by its path in ${folder}; name ${folder} with --skills, or remove ${skillName} from ${profile.name}`, "REFUSED");
    }
  }
}

type LocatedSource = {
  id: string;
  git: string | null;
  subpath: string | null;
  requestedPath?: string | null;
  branch: string | null;
  commit: boolean;
  refKind?: GitRefKind;
  fullRef?: string;
  refAmbiguous?: boolean;
};

function located(source: string, options?: ParseSourceOptions): LocatedSource {
  const parsed = parseSource(source, options);
  if (!parsed.git) {
    return { id: parsed.id, git: null, subpath: parsed.subpath, branch: parsed.branch, commit: false };
  }
  if (!parsed.refpath) {
    return { id: parsed.id, git: parsed.git, subpath: parsed.subpath, branch: null, commit: false, refKind: "branch" };
  }
  const resolved = resolveRef(parsed.git, parsed.refpath);
  let subpath = resolved.subpath;
  if (parsed.kind === "blob" || (subpath && path.posix.basename(subpath).toLowerCase() === "skill.md")) {
    const name = path.posix.basename(subpath ?? "");
    if (name.toLowerCase() !== "skill.md") throw new PackdeckError(`${source} is a file, not a skill`, "INVALID_USAGE");
    subpath = skillFolder(subpath);
  }
  const repoId = repoIdOf(parsed.git);
  return {
    id: subpath ? `${repoId}/${subpath}` : repoId,
    git: parsed.git,
    subpath,
    requestedPath: resolved.subpath,
    branch: resolved.ref,
    commit: resolved.commit,
    refKind: resolved.refKind,
    fullRef: resolved.fullRef,
    refAmbiguous: resolved.refAmbiguous,
  };
}

function cloneGit(git: string, directory: string, branch: string | null, commit: boolean, fullRef?: string): void {
  const env = gitEnv();
  if ((commit && branch) || (fullRef && fullRef.startsWith("refs/tags/"))) {
    const fetchRef = fullRef ?? branch!;
    execFileSync("git", ["init"], { ...commandLimit(), cwd: directory, env, stdio: "pipe" });
    execFileSync("git", ["remote", "add", "origin", git], { ...commandLimit(), cwd: directory, env, stdio: "pipe" });
    execFileSync("git", ["fetch", "--depth", "1", "origin", fetchRef], { ...commandLimit(), cwd: directory, env, stdio: "pipe" });
    execFileSync("git", ["checkout", "FETCH_HEAD"], { ...commandLimit(), cwd: directory, env, stdio: "pipe" });
    return;
  }
  const args = ["clone", "--depth", "1"];
  if (branch) args.push("--branch", branch);
  args.push(git, directory);
  execFileSync("git", args, { ...commandLimit(), env, stdio: "pipe" });
}

function ambiguousRef(parsed: ReturnType<typeof parseSource>): boolean {
  return Boolean(parsed.refpath && (parsed.refpath.includes("/") || /^[0-9a-f]{7,40}$/i.test(parsed.refpath.split("/")[0] ?? "")));
}

function withoutLookup(parsed: ReturnType<typeof parseSource>): LocatedSource {
  if (!parsed.git) return { id: parsed.id, git: null, subpath: parsed.subpath, branch: parsed.branch, commit: false };
  let subpath = parsed.subpath;
  if (parsed.kind === "blob" || (subpath && path.posix.basename(subpath).toLowerCase() === "skill.md")) {
    const name = path.posix.basename(subpath ?? "");
    if (name.toLowerCase() !== "skill.md") throw new PackdeckError(`${parsed.refpath ?? parsed.id} is a file, not a skill`, "INVALID_USAGE");
    subpath = skillFolder(subpath);
  }
  const repoId = repoIdOf(parsed.git);
  return { id: subpath ? `${repoId}/${subpath}` : repoId, git: parsed.git, subpath, branch: parsed.branch, commit: false };
}

function storedSubpath(parsed: ReturnType<typeof parseSource>, branch: string | null): string | null {
  if (!parsed.refpath || !branch) return parsed.subpath;
  const stripped = parsed.refpath.split("/").filter(Boolean).join("/").replace(/^refs\/(?:heads|tags)\//, "");
  if (stripped !== branch && !stripped.startsWith(`${branch}/`)) return parsed.subpath;
  return stripped.slice(branch.length).replace(/^\//, "") || null;
}

// A GitHub SKILL.md URL selects the enclosing folder, but the file named in the URL must not be a link either.
function checkGitSubpath(directory: string, source: string, subpath: string | null): void {
  if (!subpath) return;
  const entry = packEntry(directory, insidePack(directory, subpath));
  if (entry?.isFile() && path.posix.basename(subpath).toLowerCase() !== "skill.md") {
    throw new PackdeckError(`${source} is a file, not a skill`, "INVALID_USAGE");
  }
}

// Whether a link asks for the version already saved. A branch and a tag can share a name, so their kind counts too.
function sameVersion(
  existing: PackRecord,
  source: string,
  parsed: ReturnType<typeof parseSource>,
  asked: LocatedSource,
  options?: ParseSourceOptions,
): boolean {
  // A marketplace entry pinned by its commit is saved with no branch name.
  const saved = existing.branch ?? existing.commit;
  if (!parsed.refpath) return !saved || (saved === existing.defaultBranch && existing.refKind !== "tag");
  if (saved !== asked.branch) return !saved;
  // A bare name is the branch when the repository has both, so only a saved tag has to ask which one it is.
  const kind = asked.refKind ?? (existing.refKind === "tag" ? located(source, options).refKind : undefined);
  return !existing.refKind || !kind || kind === existing.refKind;
}

export function gitSkillTrees(directory: string, pack: PackRecord): NonNullable<NonNullable<PackRecord["refresh"]>["gitTrees"]> | undefined {
  if (!pack.commit || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(pack.commit)) return undefined;
  if (pack.skills.length === 0) return undefined;
  // On case-insensitive volumes, --skills can differ in letter case from Git's tree entries.
  const root = fs.realpathSync.native(directory);
  const folders = [...new Set(pack.skills.map((skill) => {
    const resolved = fs.realpathSync.native(skill.directory);
    if (!insideSource(resolved, root)) throw new PackdeckError(`Cannot verify the Git tree for ${skill.name}`);
    return path.relative(root, resolved).split(path.sep).join("/");
  }))];
  if (folders.some((folder) => /[\r\n]/.test(folder))) {
    throw new PackdeckError("Cannot verify the Git trees for this pack");
  }
  const output = execFileSync("git", ["cat-file", "--batch-check=%(objecttype) %(objectname)"], {
    ...commandLimit(),
    cwd: root,
    env: gitEnv(),
    encoding: "utf8",
    input: folders.map((folder) => (folder === "" ? `${pack.commit}^{tree}` : `${pack.commit}:${folder}`)).join("\n") + "\n",
    stdio: ["pipe", "pipe", "pipe"],
    maxBuffer: 16 * 1024 * 1024,
  });
  const lines = output.split(/\r?\n/);
  if (lines.at(-1) === "") lines.pop();
  if (lines.length !== folders.length) throw new PackdeckError("Cannot verify the Git trees for this pack");
  return folders.map((folder, index) => {
    const match = /^tree ([0-9a-f]{40}|[0-9a-f]{64})$/.exec(lines[index]);
    if (!match) throw new PackdeckError(`Cannot verify the Git tree for ${folder || "the root skill"}`);
    return { folder, sha: match[1] };
  });
}

function reopen(home: string, existing: PackRecord, skillFolders: string[], subpath: string | null): PackRecord {
  const folders = foldersFor(skillFolders, subpath);
  if (folders.length === 0) return existing;
  const directory = path.join(packDir(home, existing.id), "files");
  const fallback = existing.id.split("/")[0] ?? existing.id;
  const pack = describePack(directory, existing.id, existing.source, fallback, existing.commit, existing.branch, existing.defaultBranch, skillFolders, subpath);
  keepsHeldSkills(home, existing, pack, directory);
  if (existing.refresh) pack.refresh = {
    ...existing.refresh, folders: skillFolders,
    ...(existing.refresh.kind === "add" ? { gitTrees: gitSkillTrees(directory, pack) } : {}),
  };
  if (existing.refKind) pack.refKind = existing.refKind;
  if (existing.libraryOnly !== undefined) pack.libraryOnly = existing.libraryOnly;
  savePack(home, pack);
  return pack;
}

function checkedOut(
  directory: string,
  fallback: string | null,
  commit: boolean,
  named: boolean,
  knownKind?: GitRefKind,
): { branch: string | null; defaultBranch: string | null; refKind: GitRefKind; refAmbiguous: boolean } {
  let checked: string | null = null;
  try {
    // symbolic-ref reads the exact branch name under refs/heads/ even when a same-named tag exists
    // (rev-parse --abbrev-ref HEAD would print "heads/<name>" to disambiguate), and fails on detached HEAD.
    const sym = execFileSync("git", ["symbolic-ref", "--quiet", "HEAD"], { ...commandLimit(), cwd: directory, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
    if (sym.startsWith("refs/heads/")) checked = sym.slice("refs/heads/".length);
  } catch {
    checked = null;
  }
  const branch = commit ? fallback : checked ?? fallback;
  const refKind: GitRefKind = commit
    ? "commit"
    : checked
      ? "branch"
      : knownKind ?? (fallback ? "tag" : "commit");
  let defaultBranch: string | null = null;
  let hasHead = false;
  let hasTag = false;
  try {
    const query = ["ls-remote", "--symref", "origin", "HEAD"];
    if (branch && refKind !== "commit") query.push(`refs/heads/${branch}`, `refs/tags/${branch}`);
    const text = execFileSync("git", query, { ...commandLimit(), cwd: directory, encoding: "utf8", env: gitEnv(), stdio: ["ignore", "pipe", "pipe"] });
    for (const line of text.split(/\r?\n/)) {
      const [left, right] = line.split("\t");
      if (right === "HEAD" && left?.startsWith("ref: refs/heads/")) defaultBranch = left.slice("ref: refs/heads/".length);
      if (branch && right === `refs/heads/${branch}`) hasHead = true;
      if (branch && right === `refs/tags/${branch}`) hasTag = true;
    }
  } catch {
    defaultBranch = null;
  }
  if (!defaultBranch && !commit && !named) defaultBranch = checked;
  return { branch, defaultBranch, refKind, refAmbiguous: Boolean(branch && refKind !== "commit" && hasHead && hasTag) };
}

function restorePackFiles(
  home: string,
  existing: PackRecord,
  source: string,
  parsed: ReturnType<typeof parseSource>,
  locatedSource: LocatedSource,
  skillFolders: string[],
  binding: PackSlotBinding,
  roots?: WholeFolderRoots,
): PackRecord {
  assertCanRecoverPack(
    existing,
    parsed.local
      ? { kind: "folder", route: "add", source: parsed.local }
      : {
          kind: "git",
          route: "add",
          source,
          remote: locatedSource.git ?? "",
          subpath: locatedSource.subpath ?? "",
          label: locatedSource.branch,
          refKind: locatedSource.refKind ?? (locatedSource.commit ? "commit" : "branch"),
          ...(locatedSource.refAmbiguous ? { refAmbiguous: true } : {}),
          parser: false,
        },
  );
  const effectiveFolders = skillFolders.length > 0 ? skillFolders : (existing.refresh?.kind === "add" ? (existing.refresh.folders ?? []) : []);
  const staging = fs.mkdtempSync(path.join(path.resolve(home), ".import-"));
  try {
    const { pack: candidate, refAmbiguous } = stagePackCopyWithRefs(staging, existing.id, source, parsed, locatedSource, effectiveFolders);
    if (locatedSource.git) {
      assertRecoveredGitRef(existing, source, {
        branch: candidate.branch,
        commit: candidate.commit,
        refKind: candidate.refKind ?? (locatedSource.commit ? "commit" : "branch"),
        refAmbiguous: Boolean(locatedSource.refAmbiguous || refAmbiguous),
      });
    }
    const from = packDir(staging, candidate.id);
    const fromFiles = path.join(from, "files");
    const to = packDir(home, existing.id);
    const pairsIn = (skills: SkillRecord[]) => skills.flatMap((skill) => {
      const folder = skillRelFolder(fromFiles, skill.directory);
      return folder === null ? [] : [{ name: skill.name, folder }];
    });
    const candidatePairs = pairsIn(candidate.skills);
    const files = packFilesRoot(home, existing.id);
    const root = path.join(files, candidate.sourceSubpath ?? "");
    const toName = (skills: SkillRecord[]) => [...new Set(skills.map((skill) => folderToName(root, skill, skill.relativePath)))];
    const leftOut = skillFolders.length === 0 ? [] : existing.skills.filter((skill) => {
      const folder = skillRelFolder(files, skill.directory);
      return folder !== null && !candidatePairs.some((pair) => pair.name === skill.name && pair.folder === folder);
    });
    // Staging copied the whole source, whichever folders were named, so a skill they only left out is still there and one
    // the source lost is not. Reading the recorded folders, not every skill, also shows that naming them brings it back.
    // A folder that became a link in the source is not read, since it can lead outside the staged copy.
    const sourcePairs = leftOut.length === 0 ? [] : pairsIn(readNamedSkillFolders(fromFiles, existing.id, existing.author,
      foldersFor(toName(leftOut), candidate.sourceSubpath || null).filter((folder) => routeLeaf(insidePack(fromFiles, folder), fromFiles)?.isDirectory())));
    assertRestoredSkills(home, existing, [...candidatePairs, ...sourcePairs], fromFiles);
    if (leftOut.length > 0) {
      const skills = [...new Set(leftOut.map((skill) => `${skill.name} in ${packRelative(root, skill.directory)}`))].join(", ");
      throw new PackdeckError(`${existing.id} cannot be restored because the folders named with --skills leave out ${skills}, so Packdeck left the library copy alone; name ${toName(existing.skills).join(" and ")} with --skills instead`, "REFUSED");
    }
    const stagedPack: PackRecord = {
      ...candidate,
      id: existing.id,
      source: existing.source,
      skills: candidate.skills.map((skill) => ({ ...skill, packId: existing.id })),
      ...(existing.libraryOnly !== undefined ? { libraryOnly: existing.libraryOnly } : {}),
    };
    const pack: PackRecord = {
      ...stagedPack,
      skills: stagedPack.skills.map((skill) => ({ ...skill, directory: path.join(to, path.relative(from, skill.directory)) })),
    };
    if (skillFolders.length > 0) {
      // The recorded folders are gone from the library, so the held copies are read where the source just put them back.
      const returned = existing.skills.map((skill) => ({ ...skill, directory: path.join(from, path.relative(to, skill.directory)) }));
      keepsHeldSkills(home, { ...existing, skills: returned }, stagedPack, fromFiles);
    }
    atomicWrite(path.join(from, "pack.json"), packText(pack));
    commitRecoveredPack(home, existing.id, from, binding, () => assertProfilesCompatibleWithPack(home, pack, roots));
    return pack;
  } finally {
    removeTree(staging, true);
  }
}

function existingPack(
  home: string,
  existing: PackRecord,
  source: string,
  parsed: ReturnType<typeof parseSource>,
  resolved: LocatedSource | undefined,
  skillFolders: string[],
  matchedBySource = false,
  options?: ParseSourceOptions,
  roots?: WholeFolderRoots,
): PackRecord {
  const reopenPresent = () => {
    if (!matchedBySource && resolved?.git && !sameVersion(existing, source, parsed, resolved, options)) {
      throw new PackdeckError(`${existing.id} is already added`, "CONFLICT");
    }
    const requested = resolved ? resolved.requestedPath ?? resolved.subpath : storedSubpath(parsed, existing.branch);
    if (parsed.git) checkGitSubpath(packFilesRoot(home, existing.id), source, requested);
    const subpath = requested && path.posix.basename(requested).toLowerCase() === "skill.md" ? skillFolder(requested) : requested;
    return reopen(home, existing, skillFolders, subpath);
  };
  if (packStorage(home, existing) !== "copy") return reopenPresent();
  const filesState = inspectCopyFiles(home, existing);
  if (filesState.kind === "present") return reopenPresent();
  if (filesState.kind !== "gone") throw copyFilesProblem(existing.id, filesState);
  const locatedSource = resolved !== undefined && (!parsed.git || !parsed.refpath || resolved.refKind !== undefined)
    ? resolved
    : parsed.git && parsed.refpath
      ? located(source, options)
      : withoutLookup(parsed);
  const binding = bindLostCopySlot(home, existing);
  return restorePackFiles(home, binding.record, source, parsed, locatedSource, skillFolders, binding, roots);
}

function stagePackCopyWithRefs(
  home: string,
  id: string,
  source: string,
  parsed: ReturnType<typeof parseSource>,
  locatedSource: LocatedSource,
  skillFolders: string[],
  roots?: WholeFolderRoots,
): { pack: PackRecord; refAmbiguous: boolean } {
  checkPackSlot(home, id);
  const directory = path.join(packDir(home, id), "files");
  fs.mkdirSync(directory, { recursive: true });
  let commit: string | null = null;
  if (locatedSource.git) {
    try {
      cloneGit(locatedSource.git, directory, locatedSource.branch, locatedSource.commit, locatedSource.fullRef);
      checkGitSubpath(directory, source, locatedSource.requestedPath ?? locatedSource.subpath);
    } catch (error) {
      // The cause keeps Git's exit status and error output for whoever reads the stack, not the panel.
      throw discardAdded(home, id, error instanceof PackdeckError ? error : new PackdeckError(`cannot add ${source}`, { cause: error }));
    }
    commit = execFileSync("git", ["rev-parse", "HEAD"], { ...commandLimit(), cwd: directory, encoding: "utf8" }).trim();
  } else if (parsed.local) {
    // Resolve only the root folder itself so a folder given through a direct symlink copies its contents
    // into files/ rather than failing with EEXIST trying to copy the symlink over the directory.
    fs.cpSync(resolveLinks(parsed.local), directory, { recursive: true });
  }
  const refs = locatedSource.git
    ? checkedOut(directory, locatedSource.branch, locatedSource.commit, Boolean(locatedSource.branch), locatedSource.refKind)
    : { branch: null, defaultBranch: null, refKind: undefined, refAmbiguous: false };
  const fallback = id.split("/")[0] ?? id;
  try {
    const pack = describePack(directory, id, source, fallback, commit, refs.branch, refs.defaultBranch, skillFolders, locatedSource.subpath);
    if (refs.refKind) pack.refKind = refs.refKind;
    if (parsed.local) pack.source = resolveLinks(parsed.local);
    pack.refresh = { kind: "add", digest: writeDigest(directory), folders: skillFolders, gitTrees: gitSkillTrees(directory, pack) };
    assertProfilesCompatibleWithPack(home, pack, roots);
    savePack(home, pack);
    return { pack, refAmbiguous: refs.refAmbiguous };
  } catch (error) {
    throw discardAdded(home, id, error);
  }
}

function stagePackCopy(
  home: string,
  id: string,
  source: string,
  parsed: ReturnType<typeof parseSource>,
  locatedSource: LocatedSource,
  skillFolders: string[],
  roots?: WholeFolderRoots,
): PackRecord {
  return stagePackCopyWithRefs(home, id, source, parsed, locatedSource, skillFolders, roots).pack;
}

// Exact source equality only applies to remote packs; a bare local folder such as github.com/owner/repo
// must match only by local folder identity, never a saved remote pack recorded under that same text.
function sameSourcePack(pack: PackRecord, source: string, parsed: ReturnType<typeof parseSource>): boolean {
  return parsed.local === null
    ? pack.source === source
    : path.isAbsolute(pack.source) && sameFolderIdentity(path.resolve(pack.source), parsed.local);
}

export function addPack(
  home: string,
  source: string,
  skillFolders: string[] = [],
  resolved?: LocatedSource,
  options?: ParseSourceOptions,
  roots?: WholeFolderRoots,
): PackRecord {
  ensureHome(home);
  const parsed = parseSource(source, options);
  const packs = loadPacks(home);
  const sameSource = packs.find((pack) => sameSourcePack(pack, source, parsed));
  if (sameSource) return existingPack(home, sameSource, source, parsed, resolved, skillFolders, true, options, roots);
  if (parsed.local) {
    const byLocal = packs.find((pack) => packStorage(home, pack) === "copy" && sameLocalSource(pack, parsed.local!));
    if (byLocal) return existingPack(home, byLocal, source, parsed, resolved, skillFolders, true, options, roots);
  }
  const locatedSource = resolved ?? (parsed.git && ambiguousRef(parsed) ? located(source, options) : withoutLookup(parsed));
  const existing = packs.find((pack) => pack.id === locatedSource.id);
  if (existing) return existingPack(home, existing, source, parsed, locatedSource, skillFolders, false, options, roots);
  return stagePackCopy(home, locatedSource.id, source, parsed, locatedSource, skillFolders, roots);
}

// A failed add removes the folder it made only while that folder is still plain in the library: after a swap the same
// path leads into another tree, or names a link that is not Packdeck's to remove.
function discardAdded(home: string, id: string, error: unknown): unknown {
  try {
    checkPackFolder(home, id);
    removeTree(packDir(home, id), true);
  } catch (cleanup) {
    if (error instanceof Error) error.message += `; Packdeck left the folder for ${id} as it was: ${cleanup instanceof Error ? cleanup.message : String(cleanup)}`;
  }
  return error;
}

export function addPackAtomic(
  home: string,
  source: string,
  skillFolders: string[] = [],
  options?: ParseSourceOptions,
  roots?: WholeFolderRoots,
): PackRecord {
  // The library can be deleted while Packdeck is open, and the rename into it needs it there.
  ensureHome(home);
  const parsed = parseSource(source, options);
  const packs = loadPacks(home);
  if (packs.some((pack) => sameSourcePack(pack, source, parsed))) {
    return addPack(home, source, skillFolders, undefined, options, roots);
  }
  if (parsed.local && packs.some((pack) => packStorage(home, pack) === "copy" && sameLocalSource(pack, parsed.local!))) {
    return addPack(home, source, skillFolders, undefined, options, roots);
  }
  const locatedSource = parsed.git && ambiguousRef(parsed) ? located(source, options) : withoutLookup(parsed);
  if (packs.some((pack) => pack.id === locatedSource.id)) return addPack(home, source, skillFolders, locatedSource, options, roots);
  const staging = fs.mkdtempSync(path.join(home, ".import-"));
  try {
    const candidate = addPack(staging, source, skillFolders, locatedSource, options, roots);
    const latestPacks = loadPacks(home);
    const existing = latestPacks.find((pack) => pack.id === candidate.id || sameSourcePack(pack, source, parsed)
      || (parsed.local !== null && packStorage(home, pack) === "copy" && sameLocalSource(pack, parsed.local)));
    if (existing) return addPack(home, source, skillFolders, undefined, options, roots);
    const from = packDir(staging, candidate.id);
    const to = packDir(home, candidate.id);
    const pack = { ...candidate, skills: candidate.skills.map((skill) => ({ ...skill, directory: path.join(to, path.relative(from, skill.directory)) })) };
    atomicWrite(path.join(from, "pack.json"), JSON.stringify(pack, null, 2) + "\n");
    // Last before the rename, so a library that became a link while the record was staged cannot receive the pack.
    checkPackSlot(home, candidate.id);
    assertProfilesCompatibleWithPack(home, pack, roots);
    fs.renameSync(from, to);
    return pack;
  } finally {
    removeTree(staging, true);
  }
}

export const INSTALLED_AUTHOR = "already on this computer";

// Older scans have no origin. Metadata can mimic a scan's author, but a copy's files lie in
// its own library folder, outside its source. A configured scan can itself be under the library.
export function packStorage(home: string, pack: PackRecord): "inventory" | "copy" | "unknown" {
  if (pack.origin === "installed") return "inventory";
  if (!pack.id.startsWith("installed:") || pack.author !== INSTALLED_AUTHOR || pack.commit !== null || pack.branch !== null) return "copy";
  if (pack.skills.some((skill) => insideSource(skill.directory, pack.source))) return "inventory";
  // A missing or linked skill does not prove ownership in either direction. Mix reads use
  // the stricter scan boundary, but neither a scan nor a pack write may claim this slot.
  const files = packFilesRoot(home, pack.id);
  return pack.skills.length && pack.skills.every((skill) => !reachedThroughLink(skill.directory, files)) ? "copy" : "unknown";
}

export function retireInventory(home: string, id: string): void {
  const file = path.join(packDir(home, id), "pack.json");
  if (fs.existsSync(file)) replacePluginPath(file, undefined, { confirm: () => checkPackFolder(home, id) });
}

// Removal follows the saves of switches and approvals, so the slot check is no longer fresh. Through a library that
// became a link it would delete another tree; through a pack folder that became one, the link alone. A plugin write
// set checks the route itself and parks the folder for recovery instead of deleting it.
export function removeCopy(home: string, id: string): void {
  const target = path.resolve(packDir(home, id));
  if (pluginWriteActive()) return replacePluginPath(target);
  checkPackFolder(home, id);
  removeTree(target);
}

// Every snapshot reads each installed SKILL.md again, and parsing one costs more than reading it.
let lastParsed: ParsedMatter = new Map();

export function scanInstalled(homes: Homes, home: string, scan?: Pick<DiscoverOptions, "observeDirectory" | "unopened">): SkillRecord[] {
  ensureHome(home);
  const { profiles, error } = readProfiles(home);
  const saved = loadPacks(home);
  // Profiles that cannot be read may hold any saved pack, so none is retired as one no profile holds.
  const referenced = new Set(error === undefined ? profiles.flatMap((profile) => profile.members.map((member) => member.packId)) : saved.map((pack) => pack.id));
  const quarantine = loadQuarantine(home);
  const activeRootIds = new Set(homes.skillRoots.map((root) => `installed:${root.id}`));
  for (const existing of saved) {
    if (packStorage(home, existing) === "inventory" && !activeRootIds.has(existing.id) && !referenced.has(existing.id)) {
      checkPackSlot(home, existing.id);
      retireInventory(home, existing.id);
    }
  }
  const found: SkillRecord[] = [];
  const parsed = { last: lastParsed, next: new Map() as ParsedMatter };
  for (const root of homes.skillRoots) found.push(...scanRoot(home, root, referenced, quarantine, { ...scan, parsed }));
  lastParsed = parsed.next;
  return found;
}

// Profiles and switches hold a skill by name, so one that cannot be read keeps the name its last scan recorded. The
// record is read only when such a skill is met.
export function recordedName(home: string, root: Homes["skillRoots"][number]): NonNullable<DiscoverOptions["knownName"]> {
  let names: Map<string | undefined, string> | undefined;
  return (relativePath) => {
    names ??= new Map(loadPacks(home).find((pack) => pack.id === `installed:${root.id}`)?.skills.map((skill) => [skill.relativePath, skill.name]));
    return names.get(relativePath);
  };
}

// The folder a listed skill is really in, whichever link or spelling the list names it by.
export function skillRealFolder(skill: SkillRecord): string {
  const named = skill.symlinkTarget ?? skill.directory;
  try { return realPath(named); } catch { return named; }
}

// The names of moved skills by the relativePath each returns to in that folder.
function returningNames(root: string, back: QuarantineEntry[]): Map<string, string> {
  return new Map(back.map((entry) => [path.relative(root, returnPlace(entry, root)).split(path.sep).join("/"), entry.name]));
}

// back lists moved skills to read as if they were in place again, for a review of a change that puts them there.
export function rootSkills(root: Homes["skillRoots"][number], quarantine: QuarantineEntry[], scan?: Pick<DiscoverOptions, "parsed" | "observeDirectory" | "knownName" | "unopened">, back: QuarantineEntry[] = []): SkillRecord[] {
  const packId = `installed:${root.id}`;
  const harnesses = root.harnesses ?? harnessesForRoot(root.id);
  const returning = back.length ? { names: returningNames(root.path, back), view: withSkillsBack(back, root.path) } : undefined;
  const onDisk = discoverSkills(root.path, packId, INSTALLED_AUTHOR, !root.manifest, undefined, {
    rootId: root.id,
    systemRoot: root.system,
    harnesses,
    keepUnreadable: true,
    ...scan,
    ...(returning ? { view: returning.view, knownName: (relativePath) => returning.names.get(relativePath) ?? scan?.knownName?.(relativePath) } : {}),
  });
  const seenRel = new Set(onDisk.map((skill) => skill.relativePath ?? skill.name));
  const ledTo = linksBefore(quarantine);
  const quarantinedForRoot: SkillRecord[] = quarantine
    .filter((entry) => entry.rootId === root.id && !seenRel.has(entry.relativePath))
    .map((entry) => {
      // The record keeps a full path as the person wrote it. No name can be joined to one that steps back, so the folder it
      // leads to is used, and nothing where it leads nowhere.
      const written = entry.isSymlink ? entry.symlinkTarget : undefined;
      const led = written && stepsBack(written) ? ledTo(written) : written;
      const target = led && !stepsBack(led) ? led : undefined;
      const directory = target ?? entry.quarantinePath;
      const file = path.join(directory, "SKILL.md");
      const textFile = ledTo(file);
      return {
        packId,
        name: entry.name,
        author: INSTALLED_AUTHOR,
        directory,
        rootId: entry.rootId,
        relativePath: entry.relativePath,
        folderName: path.basename(entry.relativePath),
        isSymlink: entry.isSymlink,
        ...(target ? { symlinkTarget: target } : {}),
        ...(textFile === file ? {} : { textFile }),
        harnesses,
      };
    });
  return [...onDisk, ...quarantinedForRoot].sort(
    (left, right) => left.name.localeCompare(right.name) || (left.relativePath ?? left.directory).localeCompare(right.relativePath ?? right.directory),
  );
}

export function inventoryOf(root: Homes["skillRoots"][number], skills: SkillRecord[]): PackRecord {
  return {
    id: `installed:${root.id}`,
    source: root.path,
    manifestHome: root.manifestHome,
    author: INSTALLED_AUTHOR,
    commit: null,
    branch: null,
    defaultBranch: null,
    skills,
    installedPluginNames: [],
    origin: "installed",
  };
}

export function scanRoot(home: string, root: Homes["skillRoots"][number], referenced: Set<string>, quarantine = loadQuarantine(home), scan?: Pick<DiscoverOptions, "parsed" | "observeDirectory" | "unopened">): SkillRecord[] {
  const packId = `installed:${root.id}`;
  const skills = rootSkills(root, quarantine, { ...scan, knownName: recordedName(home, root) });
  // Nothing in a folder a switch leaves out can be seen, so a folder a profile references keeps its saved skills for the
  // first switch after it opens again.
  if (isLeftOut(root.path) && referenced.has(packId)) return skills;
  const retire = skills.length === 0 && !referenced.has(packId);
  // A retired built-in slot can still hold the user's source, without any metadata to remove.
  if (retire && missingPlainly(path.join(packDir(home, packId), "pack.json"), libraryRoot(home))) return [];
  checkPackSlot(home, packId, true, root.path);
  if (retire) {
    retireInventory(home, packId);
    return [];
  }
  const pack = inventoryOf(root, skills);
  if (referenced.has(packId)) followHeldNames(home, packId, skills);
  if (pluginWriteActive()) ensurePluginDirectory(packDir(home, packId));
  // Every snapshot scans, so an unchanged record is left as it is.
  if (!alreadySaved(home, pack)) savePack(home, pack);
  return skills;
}

// An Agent folder that cannot be used blocks turning a profile on, never turning one off. Only filter the working copy:
// once the source is repaired the saved profile must still name the same members.
// When skipMissing is true (off profiles, and reports that publish nothing), members whose pack or skill is absent on
// this computer are also skipped so an imported profile never blocks switching other profiles or updating other packs;
// turning it on still fails naming a missing pack or a library pack's missing skill.
export function availableMembers(profile: Profile, packs: PackRecord[], skipMissing = false): Profile {
  const members = profile.members.filter((member) => {
    if (member.kind === "hook" || member.kind === "agent" || member.kind === "mcp" || member.kind === "command") {
      if (member.packId.startsWith("installed:")) return true;
      const pack = packs.find((item) => item.id === member.packId);
      if (!pack) return !skipMissing;
      return !pack.manifestHome || !pack.libraryOnly;
    }
    const pack = packs.find((item) => item.id === member.packId);
    if (!pack) return !skipMissing;
    if (skipMissing) {
      return !pack.libraryOnly && (!member.skillName || pack.skills.some((skill) =>
        skill.name === member.skillName && (!member.relativePath || skill.relativePath === member.relativePath)));
    }
    return !pack.manifestHome || (!pack.libraryOnly && (!member.skillName || pack.skills.some((skill) =>
      skill.name === member.skillName && (!member.relativePath || skill.relativePath === member.relativePath))));
  });
  return { ...profile, members };
}

// The last scan lists no installed skill whose folder was deleted, or closed without a switch leaving it out, or whose
// SKILL.md leads nowhere. Every switch writes every profile, so a profile naming one goes on without it, and onGone lets the
// writer say so. A library pack's missing skill and an unavailable Agent folder stay in the profile, so turning it on is
// still refused.
export function withoutGoneSkills(profile: Profile, packs: PackRecord[], onGone?: (name: string, pack: PackRecord, folder: string) => void): Profile {
  const members = profile.members.filter((member) => {
    if (!isSkillMember(member) || member.skillName === undefined) return true;
    const pack = packs.find((item) => item.id === member.packId);
    if (pack?.origin !== "installed" || pack.libraryOnly) return true;
    if (pack.skills.some((skill) => skill.name === member.skillName && (!member.relativePath || skill.relativePath === member.relativePath))) return true;
    onGone?.(member.skillName, pack, path.join(pack.source, member.relativePath ?? ""));
    return false;
  });
  return { ...profile, members };
}

export type LeaveOut = (what: string, pack: PackRecord, them: string, folder: string, name?: string) => void;

// A saved profile without its installed skills that are gone, those of an added Agent's folder that cannot be used among
// them, and the packs to read the rest from. Each one left out is told to leaveOut.
export function presentSkills(profile: Profile, packs: PackRecord[], leaveOut: LeaveOut = () => {}): { profile: Profile; packs: PackRecord[] } {
  const usable = packs.map((pack) => {
    if (!pack.manifestHome || !pack.libraryOnly) return pack;
    if (profile.members.some((member) => member.packId === pack.id && isWholePackMember(member))) leaveOut("one or more skills", pack, "them", pack.source);
    return { ...pack, libraryOnly: false };
  });
  return { profile: withoutGoneSkills(profile, usable, (name, pack, folder) => leaveOut(`the skill ${name}`, pack, "it", folder, name)), packs: usable };
}

// An installed skill the profile names, or has had in a folder it holds whole, takes its name even while it is gone:
// another one under that name would clash with it once it is back. With skipMissing, library packs and skills this
// computer lacks are left out as in availableMembers and take no name, and an installed folder's lost record leaves its
// names taken; without it, a lost record is an error.
// all is the whole profile where profile leaves out the members of lost packs: a name kept for a folder held whole counts once
// beside any member of all that holds it. Which names of a folder with no record are gone is not known, so none is called gone.
function heldSkills(
  profile: Profile,
  packs: PackRecord[],
  held: HeldNames[],
  skipMissing = false,
  all = profile,
  roots?: WholeFolderRoots,
  cache: WholeFolderCache = new Map(),
): { present: NamedSkill[]; gone: NamedSkill[] } {
  const usable = presentSkills(profile, packs);
  const here = skipMissing ? availableMembers(usable.profile, usable.packs, true) : usable.profile;
  const unopenedWhole = wholeFolderUnopenedMap(all, usable.packs, roots, cache);
  const gone: NamedSkill[] = profile.members.flatMap((member) =>
    isSkillMember(member) && member.skillName !== undefined && member.packId.startsWith("installed:") && !here.members.includes(member) ? [{ packId: member.packId, name: member.skillName }] : []);
  const kept: NamedSkill[] = missingHeldNames(all, usable.packs, held, roots, cache).map((skill) =>
    skill.unopened
      ? { packId: skill.packId, name: skill.name, unopened: skill.unopened }
      : usable.packs.some((pack) => pack.id === skill.packId)
        ? { packId: skill.packId, name: skill.name, folder: skill.folder }
        : { packId: skill.packId, name: skill.name });
  const present = tagWholeFolderSkills(profileSkills(here, usable.packs), usable.packs, unopenedWhole, roots);
  return { present, gone: [...gone, ...kept] };
}

// What is added has to be there.
export function assertCanAdd(profile: Profile, added: ProfileMember[], packs: PackRecord[], held: HeldNames[], roots?: WholeFolderRoots): void {
  const cache: WholeFolderCache = new Map();
  const incoming = profileSkills({ ...profile, members: added }, packs);
  // When an existing member lost its library record, surface any known unopened-folder name collision before
  // profileSkills throws "unknown pack", while keeping that guard for non-colliding additions.
  if (profile.members.some((member) => isSkillMember(member) && !packs.some((pack) => pack.id === member.packId))) {
    const usable = presentSkills(profile, packs);
    const unopenedWhole = wholeFolderUnopenedMap(profile, usable.packs, roots, cache);
    const closedHeld: NamedSkill[] = [
      ...tagWholeFolderSkills(profileSkills(availableMembers(usable.profile, usable.packs, true), usable.packs), usable.packs, unopenedWhole, roots)
        .filter((skill) => skill.unopened !== undefined),
      ...missingHeldNames(profile, usable.packs, held, roots, cache)
        .filter((skill) => skill.unopened !== undefined)
        .map((skill) => ({ packId: skill.packId, name: skill.name, unopened: skill.unopened })),
    ];
    const byKey = new Map<string, NamedSkill>();
    for (const skill of closedHeld) {
      const key = skillNameKey(skill.name);
      if (!byKey.has(key)) byKey.set(key, skill);
    }
    for (const skill of incoming) {
      const earlier = byKey.get(skillNameKey(skill.name));
      if (earlier) assertUniqueNames([earlier, skill], profile.name);
    }
  }
  const { present, gone } = heldSkills(profile, packs, held, false, profile, roots, cache);
  const whole = new Set(added.filter(isWholePackMember).map((member) => member.packId));
  assertUniqueNames([
    ...present, ...gone,
    ...incoming, ...gone.filter((skill) => whole.has(skill.packId)),
  ], profile.name);
}

// Writing a profile's plugin names each skill it leaves out. Adding to a profile that is off writes none, so this names
// them, those that went since the last scan too.
export function goneSkills(profile: Profile, packs: PackRecord[]): string[] {
  const lines: string[] = [];
  const say = (what: string, packId: string, them: string, why: string) =>
    lines.push(`${profile.name} holds ${what} from ${packId}, but Packdeck could not ${why}. The profile keeps ${them}, but goes without ${them} until Packdeck can read ${them} there again`);
  const present = presentSkills(profile, packs, (what, pack, them, folder) => say(what, pack.id, them, `find or open ${them} in ${folder}`));
  for (const skill of profileSkills(present.profile, present.packs)) {
    try {
      readSkillText(skill);
    } catch (error) {
      say(`the skill ${skill.name}`, skill.packId, "it", `read ${skillTextFile(skill)} (${(error as NodeJS.ErrnoException).code ?? (error as Error).message})`);
    }
  }
  return lines;
}

export function assertProfilesCompatibleWithPack(home: string, pack: PackRecord, roots?: WholeFolderRoots): void {
  const packs = [...loadPacks(home).filter((item) => item.id !== pack.id), pack];
  const held = loadHeldNames(home);
  for (const profile of loadProfiles(home)) {
    if (!profile.members.some((member) => member.packId === pack.id)) continue;
    // Lost packs are added again one at a time, so the others of a profile that is on may still be missing. A skill held by
    // name from one of those keeps its name, as a gone one does; what a whole library pack brought is not known until it is
    // back. A profile that is off may name packs this computer never had, so what it lacks from the library takes no name.
    const lost = profile.on ? lostMembers(profile, packs) : [];
    const { present, gone } = heldSkills({ ...profile, members: profile.members.filter((member) => !lost.includes(member)) }, packs, held, !profile.on, profile, roots);
    const kept = lost.flatMap((member) => (member.skillName === undefined ? [] : [{ name: member.skillName, packId: member.packId }]));
    // Check what the profile already holds before the pack coming in, so a refusal names the held skill first.
    const existing = present.filter((skill) => skill.packId !== pack.id);
    const incoming = present.filter((skill) => skill.packId === pack.id);
    assertUniqueNames([...existing, ...gone, ...kept, ...incoming], profile.name);
  }
}

export function isSkillMember(member: Profile["members"][number]): boolean {
  return member.kind === undefined || member.kind === "skill";
}

export function isWholePackMember(member: Profile["members"][number]): boolean {
  return isSkillMember(member) && member.skillName === undefined;
}

// What a profile holds from packs that have no record in the library, as after their folders there were deleted. An
// installed subagent or command is read from its own folder, and its Agent may have no record while it is switched off,
// so it is not one of them.
export function lostMembers(profile: Profile, packs: PackRecord[]): ProfileMember[] {
  return profile.members.filter((member) =>
    !packs.some((pack) => pack.id === member.packId) && (isSkillMember(member) || !member.packId.startsWith("installed:")));
}

// The skills a profile takes from the library packs that are there, whatever has become of the installed skills and the
// other packs it holds.
export function librarySkills(profile: Profile, packs: PackRecord[]): SkillRecord[] {
  const there = new Set(packs.filter((pack) => !pack.id.startsWith("installed:")).map((pack) => pack.id));
  return profileSkills({ ...profile, members: profile.members.filter((member) => there.has(member.packId)) }, packs);
}

// An off profile whose contents cannot be listed must not hide the rest of the library.
export function inventorySkills(profile: Profile, packs: PackRecord[]): SkillRecord[] | undefined {
  try { return pluginSkills(profile, packs); }
  catch (error) {
    if (!profile.on && error instanceof PackdeckError) return undefined;
    throw error;
  }
}

type AmbiguousSkill = (name: string, packId: string, folders: string[], copies: SkillRecord[]) => void;
type SkillSelection = { within?: (packId: string) => string; leaveOut?: AmbiguousSkill };

// Every switch rebuilds even the plugins that stay off. Omit only the ambiguous name from the generated copy,
// never from the saved profile. Activation and edits still need the strict selection even when the profile starts off.
export function pluginSkills(profile: Profile, packs: PackRecord[], leaveOut: AmbiguousSkill = () => {}): SkillRecord[] {
  return selectSkills(profile, packs, profile.on ? {} : { leaveOut });
}

// With within, a copy reached through a link from its pack's boundary is never read to compare duplicates; it
// counts as a different copy.
export function profileSkills(profile: Profile, packs: PackRecord[], within?: (packId: string) => string): SkillRecord[] {
  return selectSkills(profile, packs, { within });
}

function selectSkills(profile: Profile, packs: PackRecord[], selection: SkillSelection): SkillRecord[] {
  const chosen: SkillRecord[] = [];
  for (const member of profile.members) {
    if (member.kind === "hook" || member.kind === "agent" || member.kind === "mcp" || member.kind === "command") continue;
    const pack = packs.find((item) => item.id === member.packId);
    if (!pack) throw new PackdeckError(`unknown pack ${member.packId}`, "NOT_FOUND");
    if (pack.libraryOnly) throw new PackdeckError(`${pack.id} is library-only and cannot be switched on`, "REFUSED");
    const skills = member.skillName ? copiesOf(pack, member.skillName, selection, member.relativePath) : pack.skills;
    chosen.push(...skills);
  }
  return chosen;
}

function copiesOf(pack: PackRecord, skillName: string, { within, leaveOut }: SkillSelection = {}, relativePath?: string): SkillRecord[] {
  const named = pack.skills.filter((skill) => skill.name === skillName && (!relativePath || skill.relativePath === relativePath));
  if (named.length === 0) {
    const folder = pack.origin === "installed" ? leftOutAt(pack.source) : undefined;
    if (folder) throw new PackdeckError(couldNotOpen(folder));
    throw new PackdeckError(`no skill ${skillName} in ${pack.id}`, "NOT_FOUND");
  }
  if (named.length === 1) return named;
  // An unreadable copy cannot be compared, so a readable one is meant. With none, publishing leaves the first out and names its file.
  const boundary = within?.(pack.id);
  const matches = named.filter((skill) => !unreadableCopy(skill, boundary));
  if (matches.length === 0) return [named[0]];
  if (matches.length === 1 || sameSkillText(matches, boundary)) return [matches[0]];
  const folders = matches.map((skill) => skill.directory.split(path.sep).slice(-3).join("/"));
  if (leaveOut && !relativePath) {
    leaveOut(skillName, pack.id, folders, named);
    return [];
  }
  throw new PackdeckError(`${skillName} is in ${folders.join(" and ")}; name the folder with --skills`, "INVALID_USAGE");
}

// The scan marks an installed skill it could not read. A library pack's record never says so, so its file is tried here,
// except for a staged mix (boundary given), which must not open a linked, oversized or non-regular file at all.
function unreadableCopy(skill: SkillRecord, boundary?: string): boolean {
  if (skill.unreadable || boundary !== undefined) return Boolean(skill.unreadable);
  try {
    readSkillText(skill);
    return false;
  } catch (error) {
    return !isDeletedSkill(skill, error);
  }
}

// boundary is given only when a staged mix resolves its choices; existing profile operations compare copies as before.
function sameSkillText(skills: SkillRecord[], boundary?: string): boolean {
  const files = skills.map(skillTextFile);
  if (boundary === undefined) {
    const text = fs.existsSync(files[0]) ? fs.readFileSync(files[0], "utf8") : "";
    return files.every((file) => (fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "") === text);
  }
  // A staged mix reads each copy only when it is a regular file inside its pack's boundary, reached through no link,
  // and within the SKILL.md size limit; otherwise the copies are not treated as the same and the choice must name a folder.
  const readable = (file: string) => {
    if (!boundary.trim() || reachedThroughLink(file, boundary)) return false;
    try {
      const stat = fs.lstatSync(file);
      return stat.isFile() && stat.size <= SKILL_MD_BYTES;
    } catch {
      return false;
    }
  };
  if (!files.every(readable)) return false;
  const text = fs.readFileSync(files[0], "utf8");
  return files.every((file) => fs.readFileSync(file, "utf8") === text);
}

export type NamedSkill = Pick<SkillRecord, "name" | "packId"> & Partial<Pick<SkillRecord, "directory">> & { folder?: string; unopened?: ClosedFolder };

// Where a skill is from, for a line that also names another of its name. An installed folder's pack id is no name the
// person gave it, and one pack can hold both, so in those cases the line gives the skill's folder too.
export function skillPlace(skill: NamedSkill, other: NamedSkill): string {
  return skill.directory && (skill.packId.startsWith("installed:") || skill.packId === other.packId) ? `${skill.packId} (${skill.directory})` : skill.packId;
}

// folder is set on a gone name kept for a whole folder; unopened is set when a whole folder holding or keeping the
// name cannot be opened, so the refusal names that folder instead of calling the skill gone or omitting the cause.
export function assertUniqueNames(skills: NamedSkill[], profileName: string): void {
  const seen = new Map<string, NamedSkill>();
  for (const skill of skills) {
    const key = skillNameKey(skill.name);
    const earlier = seen.get(key);
    if (earlier !== undefined) {
      const holds = earlier.name === skill.name ? `a skill named ${skill.name}`
        : earlier.name.toLowerCase() === skill.name.toLowerCase() ? `${earlier.name}, which differs from ${skill.name} only in letter case`
        : `${earlier.name}, which links as ${skillLinkName(earlier.name)}`;
      const unopened = skill.unopened ?? earlier.unopened;
      const kept = unopened ? undefined : skill.folder !== undefined ? skill : earlier.folder !== undefined ? earlier : undefined;
      throw new PackdeckError(
        `${profileName} already holds ${holds}, from ${skillPlace(earlier, skill)}; the other is from ${skillPlace(skill, earlier)}`
        + (unopened
          ? `. ${couldNotOpen(unopened)}, so ${profileName} keeps that name until the folder opens`
          : kept ? `. ${kept.name} is gone from ${kept.folder}, which ${profileName} holds whole; remove ${kept.name} from ${profileName} to free the name` : ""),
        unopened ? closedFolderCliCode(unopened) : "CONFLICT",
      );
    }
    seen.set(key, skill);
  }
}

// Only a file that is not there reads as absent. existsSync also answers false when the file is there but cannot be
// looked at, such as when a folder above it cannot be searched; read as absent, profiles.json would make Restore find no
// profiles and finish without checking any plugin.
function readJson<T>(file: string): T | null {
  const text = readText(file);
  return text === null ? null : (JSON.parse(text) as T);
}

function readText(file: string): string | null {
  try {
    return fs.readFileSync(file, "utf8");
  } catch (error) {
    // A path through a plain file, such as a stray file in the library folder, names no file either.
    if (["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) return null;
    throw error;
  }
}
