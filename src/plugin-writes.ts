import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { assertCommandsStopped } from "./command-records.ts";
import { removeLink, removeTree } from "./remove-tree.ts";
import {
  applySettingsAccess,
  assertPlainWritableSettingsTarget,
  ChangedOutside,
  cleanupOwnedFile,
  settingsCopyOwners,
  settingsOwnersForFingerprint,
  verifySettingsAclExternalMany,
  verifySettingsFastStat,
  type SettingsAccess,
} from "./settings-access.ts";
import { assertSettingsStagePaths, assertStagedSettings, cleanSettingsStage, createSettingsStage, settingsStageRecord, prepareSettingsPublication, recoverSettingsCopy, settingsBackupSource, settingsConflictPath, settingsStageAway, settingsStagePath, settingsStagingPath, transferSettingsStage, whileLinksSettle, type SettingsStage } from "./settings-staging.ts";
import { readPlain, sameSavedFile, underResolved } from "./paths.ts";
import { isGone } from "./skills.ts";
import type { FileJournal } from "./types.ts";

const ABSENT = "-";
const POSIX = process.platform !== "win32";

function stat(file: string): fs.Stats | undefined {
  return fs.lstatSync(file, { throwIfNoEntry: false });
}

const CHUNK = 1 << 20;

// Read in pieces above a size, since Node reads no file of more than 2 GiB at once.
function fileSum(file: string, size: number): string {
  const hash = createHash("sha256");
  if (size <= CHUNK) return hash.update(fs.readFileSync(file)).digest("hex");
  const handle = fs.openSync(file, "r"), chunk = Buffer.allocUnsafe(CHUNK);
  try {
    for (let read; (read = fs.readSync(handle, chunk, 0, CHUNK, null)) > 0;) hash.update(chunk.subarray(0, read));
  } finally {
    fs.closeSync(handle);
  }
  return hash.digest("hex");
}

type Tree = string | Map<string, Tree>;

function readTree(file: string, readChild: (file: string) => Tree = readTree): Tree {
  const info = stat(file);
  if (!info) return ABSENT;
  if (info.isSymbolicLink()) return `l:${createHash("sha256").update(fs.readlinkSync(file)).digest("hex")}`;
  if (info.isFile()) return `f:${fileSum(file, info.size)}`;
  if (!info.isDirectory()) throw new ChangedOutside(`Packdeck cannot verify the file type at ${file}`);
  return new Map(fs.readdirSync(file).map((name) => [name, readChild(path.join(file, name))]));
}

function treeDigest(tree: Tree): string {
  if (typeof tree === "string") return tree;
  const hash = createHash("sha256");
  for (const name of [...tree.keys()].sort()) hash.update(`${name}\0${treeDigest(tree.get(name)!)}\0`);
  return `d:${hash.digest("hex")}`;
}

// One line for each folder, file and link: what it is, and its place in the copy it belongs to.
const heldSum = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");
export const heldFolder = (at = "") => `d ${at}`;
export const heldFile = (bytes: string | Buffer, at = "") => `f:${heldSum(bytes)} ${at}`;
export const heldLink = (target: string, at = "") => `l:${heldSum(target)} ${at}`;
export function heldIn(file: string, at = ""): string[] {
  const lines = (tree: Tree, place: string): string[] => typeof tree === "string" ? [`${tree} ${place}`]
    : [heldFolder(place), ...[...tree].flatMap(([name, child]) => lines(child, path.posix.join(place, name)))];
  return lines(readTree(file), at);
}

// The digest of a folder and of places below it, all from one read, so they cannot describe different bytes.
export function treeDigests(file: string, below: string[][]): { whole: string; below: string[] } {
  const tree = readTree(file);
  return { whole: treeDigest(tree), below: below.map((parts) => treeDigest(subtree(tree, parts))) };
}

export function writeDigest(file: string): string {
  return treeDigest(readTree(file));
}

// The same with the permissions of each file, for a comparison that is never saved.
export function digestWithModes(file: string): string {
  const read = (at: string): Tree => {
    const tree = readTree(at, read);
    return typeof tree === "string" ? `${tree} ${stat(at)?.mode}` : tree;
  };
  return treeDigest(read(file));
}

// The digest of a folder a set reads and does not write. A file or folder in it that refuses to be read counts as that
// refusal, so the set can still be shown, and one shown before the file could be read again no longer matches. A folder can
// refuse only its listing: what named holds, which Packdeck opens without one, is then read on its own.
export function readDigest(file: string, named: string[]): string {
  const read = (at: string): Tree => {
    try {
      return readTree(at, read);
    } catch (error) {
      const { code } = error as NodeJS.ErrnoException;
      if (!code || isGone(error)) throw error;
      const steps = new Set(named.map((place) => path.relative(at, place).split(path.sep)[0]).filter((step) => step !== "" && step !== ".."));
      return new Map([["", `x:${code}`], ...[...steps].map((name): [string, Tree] => [name, read(path.join(at, name))])]);
    }
  };
  return treeDigest(read(file));
}

function samePath(a: string, b: string): boolean {
  return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

export function checkWriteRoute(file: string): void {
  for (let parent = path.dirname(path.resolve(file)); ; parent = path.dirname(parent)) {
    const info = stat(parent);
    if (!info) continue;
    if (info.isDirectory() && !info.isSymbolicLink() && samePath(fs.realpathSync.native(parent), parent)) return;
    throw new ChangedOutside(`${file} is not reached through a plain directory`);
  }
}

type Step = { file: string; old: string; next: string; backup: string; parked: boolean; oldNode: string | null; nextNode: string | null; phase: "prepared" | "applied" | "restoring" | "unwritten"; retain?: true; withdrawn?: string[] | "all"; merged?: string; returnTo?: string; kept?: string; settingsAccess?: SettingsAccess; publishedNode?: string | null; backupNode?: string | null; backupParent?: string | null; backupOwners?: number[]; backupStage?: SettingsStage; strip?: { names: string[]; from: string; to: string; slots: Record<string, { digest: string; node: string | null }>; aside?: string | null; keep?: string[]; keepAt?: string; keepNode?: string | null }; disposing?: Partial<Record<"backup" | "discard", string>>; folderNode?: string | null; owner?: string; book?: FileJournal };

const nodeId = (info: fs.BigIntStats) => info.ino === 0n ? null : `${info.dev}:${info.ino}:${info.birthtimeNs}`;
function node(file: string): string | null {
  const info = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
  return info && !info.isFile() ? nodeId(info) : null;
}
function fileNode(file: string): string | null {
  const info = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
  return info?.isFile() ? nodeId(info) : null;
}
// A copy a set is making. parent is the folder it stands in, and holds every line it may come to hold, so that a half-made
// copy can still be shown to be Packdeck's. made is the folder it was when it was about to move into use, and left says that
// the code that made it already refused to remove what stood there.
type Prepared = { path: string; parent: string | null; holds: string[]; made?: string | null; left?: true; settings?: { inode?: string | null; owners?: number[]; publishTo?: string; complete?: true; stage?: SettingsStage } };
type Pending = { version: 1; id?: string; phase: "writing" | "committed"; steps: Step[]; waited?: true; refresh?: true; withheld?: string[]; revoked?: { file: string; ids: string[] | "all" }; rebound?: { file: string; from: string; base?: string; to?: string }[]; keptAside?: string[]; returned?: { returnTo: string; file: string; to: string; node: string | null }[]; tracked?: Record<string, string>; trackedBefore?: Record<string, string>; trackedMid?: Record<string, string[]>; seen?: Record<string, string[]>; prepared?: Prepared[] };
const pendingPath = (home: string) => path.join(home, ".plugin-write.json");
export const pluginRecoveryPending = (home: string) => stat(pendingPath(home)) !== undefined ||
  fs.readdirSync(home).some((name) => /^\.settings-write-plugin-[0-9a-f]{64}\.json$/.test(name));
// What a set still owes in an agent's folder that stopped opening while Packdeck undid the set or cleaned up after it. The
// pending record stops every later write; this one stops only a write to a file it names: each write first looks whether a
// folder opens again, and moves what is owed there back to the pending record to finish it.
export const waitingPath = (home: string) => path.join(home, ".plugin-waiting.json");

let current: { home: string; pending: Pending; expected: Map<string, Tree>; afterCommit: Map<string, () => void>; recovering?: true; wrote?: Map<string, string> } | undefined;
export const pluginWriteActive = () => current !== undefined;

export function afterPluginCommit(key: string, run: () => void): boolean {
  if (!current) return false;
  current.afterCommit.set(key, run);
  return true;
}

function childrenOf(root: string, file: string): string[] | null {
  const rel = path.relative(root, file);
  if (rel === "") return [];
  if (rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return null;
  return rel.split(path.sep);
}

function childKey(tree: Map<string, Tree>, part: string): string {
  return tree.has(part) || process.platform !== "win32" ? part : [...tree.keys()].find((name) => samePath(name, part)) ?? part;
}

function subtree(tree: Tree, parts: string[]): Tree {
  for (const part of parts) {
    if (typeof tree === "string") return ABSENT;
    tree = tree.get(childKey(tree, part)) ?? ABSENT;
  }
  return tree;
}

function withReplacement(tree: Tree, parts: string[], replacement: Tree): Tree {
  if (parts.length === 0) return replacement;
  const copy = new Map(typeof tree === "string" ? [] : tree);
  const key = childKey(copy, parts[0]);
  if (parts.length === 1 && replacement === ABSENT) copy.delete(key);
  else copy.set(key, withReplacement(copy.get(key) ?? ABSENT, parts.slice(1), replacement));
  return copy;
}

function checkedTree(file: string, hash: string): Tree {
  checkWriteRoute(file);
  const tree = readTree(file);
  if (treeDigest(tree) !== hash) throw new Error(`${file} changed while Packdeck prepared the set`);
  return tree;
}

export function watchPluginCopy(file: string, hash: string): void {
  current?.expected.set(path.resolve(file), checkedTree(file, hash));
}

// Whether a file or folder is covered by the active change set's captured targets (always true outside a set or during recovery).
export function isPluginTracked(file: string): boolean {
  if (!current || current.recovering) return true;
  const resolved = path.resolve(file);
  if (current.expected.has(resolved)) return true;
  for (const root of current.expected.keys()) {
    if (childrenOf(root, resolved) !== null) return true;
  }
  return false;
}

// History takes its ending state from the initial tree plus the replacements we made, not a rescan of the live files.
export function pluginExpectedDigest(file: string): string {
  const resolved = path.resolve(file);
  const exact = current?.expected.get(resolved);
  if (exact !== undefined) return treeDigest(exact);
  const wrote = current?.wrote?.get(resolved);
  if (wrote !== undefined) return wrote;
  for (const [root, tree] of current?.expected ?? []) {
    const parts = childrenOf(root, resolved);
    if (parts !== null) return treeDigest(subtree(tree, parts));
  }
  throw new Error(`Packdeck did not track ${file} in this set`);
}

function save(home: string, pending: Pending, beforeRename?: () => void): void {
  saveRecord(home, pendingPath(home), pending, beforeRename);
}

function saveRecord(home: string, file: string, record: unknown, beforeRename?: () => void): void {
  checkWriteRoute(file);
  const temporary = path.join(home, `.plugin-write-${randomUUID()}.tmp`);
  try {
    fs.writeFileSync(temporary, JSON.stringify(record), { flag: "wx", mode: 0o600, flush: true });
    beforeRename?.();
    fs.renameSync(temporary, file);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

// The names this write has parked folders under. One taken out of an agent's skill folder is parked beside its old place,
// where a scan would take it for a skill the agent still loads. Uuid names match however the folder is reached.
export function parkedNames(): ReadonlySet<string> {
  return new Set(current?.pending.steps.filter((step) => !step.retain).map((step) => path.basename(step.backup)));
}

function backupOf(home: string, file: string): string {
  const inside = path.relative(home, file);
  const base = !inside.startsWith(`..${path.sep}`) && !path.isAbsolute(inside) ? home : path.dirname(file);
  return path.join(base, `.plugin-backup-${randomUUID()}`);
}

// The intent is durable before the destination can change. Directories are parked by rename, so losing the process
// between its two renames doesn't lose the original tree, including the identities in its ownership records.
export const writeNode = node;

// Windows can deny an atomic replacement while a reader has the old file open. Never
// unlink it to get around sharing, or reuse a successful check across the wait.
function publishFile(publish: () => void, recheck?: () => void): void {
  for (let attempt = 0; ; attempt++) {
    try { return publish(); } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (!recheck || process.platform !== "win32" || attempt >= 20 || (code !== "EPERM" && code !== "EBUSY" && code !== "EACCES")) throw error;
    }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, attempt + 1);
    recheck();
  }
}

export function replacePluginPath(file: string, source?: string, options: { expected?: string; expectedNode?: string | null; retain?: string; returnSource?: boolean; confirm?: (retry?: { stat?: fs.BigIntStats }) => void; confirmStaging?: () => void; afterPark?: () => void; settingsAccess?: SettingsAccess; stage?: SettingsStage; owner?: string } = {}): void {
  refuseWaiting(file);
  if (options.stage && source !== undefined) assertSettingsStagePaths(options.stage, source, file);
  if (!current) {
    options.confirmStaging?.();
    const preparedPub = options.stage && prepareSettingsPublication(options.stage, file);
    const confirm = () => options.confirm?.(preparedPub ? { stat: preparedPub.stat } : undefined);
    confirm();
    if (source === undefined) removeTree(file, true);
    else if (preparedPub) publishFile(preparedPub.publish, options.settingsAccess ? confirm : undefined);
    else publishFile(() => fs.renameSync(source, file), options.settingsAccess ? () => options.confirm?.({}) : undefined);
    return;
  }
  file = path.resolve(file);
  checkWriteRoute(file);
  const sourceFile = options.stage ? settingsStagingPath(options.stage) : source;
  if (sourceFile !== undefined) checkWriteRoute(sourceFile);
  const prepared = source === undefined ? undefined : preparedAt(source);
  const old = writeDigest(file);
  if (options.expected !== undefined && old !== options.expected) throw new Error(`${file} no longer matches the checked contents`);
  const replacement = sourceFile === undefined ? ABSENT : readTree(sourceFile);
  const next = treeDigest(replacement);
  const trackedSource = source === undefined ? undefined : current.expected.get(path.resolve(source));
  if (trackedSource !== undefined && treeDigest(trackedSource) !== next) throw new Error(`${source} no longer matches the checked contents`);
  const updates = new Map<string, Tree>();
  const mid: Record<string, string[]> = {};
  for (const [root, tree] of current.expected) {
    const parts = childrenOf(root, file);
    if (parts !== null) {
      if (treeDigest(subtree(tree, parts)) !== old) throw new Error(`${file} no longer matches the checked contents`);
      updates.set(root, withReplacement(tree, parts, replacement));
      mid[root] = [treeDigest(withReplacement(tree, parts, ABSENT)), treeDigest(withReplacement(withReplacement(tree, parts, replacement), parts, ABSENT))];
    } else {
      const below = childrenOf(file, root);
      if (below !== null) updates.set(root, subtree(replacement, below));
    }
  }
  if (sourceFile !== undefined && next === ABSENT) throw new Error(`the replacement for ${file} is missing`);
  if (sourceFile !== undefined && prepared?.settings?.inode && fileNode(sourceFile) !== prepared.settings.inode) throw new ChangedOutside(`the replacement for ${file} changed`);
  if (old === next && (source === undefined || old.startsWith("f:"))) {
    if (source !== undefined && !options.stage) fs.unlinkSync(source);
    return;
  }
  const parked = old !== ABSENT && !(old.startsWith("f:") && next.startsWith("f:"));
  const backup = options.retain ?? backupOf(current.home, file);
  checkWriteRoute(backup);
  if (stat(backup)) throw new Error(`the recovery location for ${file} is occupied`);
  const oldNode = node(file);
  const folderNode = node(path.dirname(file));
  // A folder checked as Packdeck's is replaced only while it is still that folder, not one with the same bytes.
  if (options.expectedNode !== undefined && oldNode !== options.expectedNode) throw new Error(`${file} is no longer the folder that was checked`);
  const nextNode = sourceFile === undefined ? null : node(sourceFile);
  const settingsAccess = options.settingsAccess;
  let backupNode: string | null | undefined;
  let stagedBackup: ReturnType<typeof createSettingsStage> | undefined;
  let backupStat: fs.BigIntStats | undefined;
  const publishedNode = settingsAccess ? (sourceFile === undefined ? null : prepared?.settings ? prepared.settings.inode ?? null : fileNode(sourceFile)) : undefined;
  const backupChanged = () => `the recovery copy for ${file} changed while Packdeck prepared it: ${stagedBackup ? settingsStagePath(stagedBackup.stage) : backup}`;
  if (old !== ABSENT && !parked) {
    if (settingsAccess) {
      // Lock private access on an empty recovery copy; Windows verifies saved access rules before writing bytes,
      // and POSIX restores them afterward.
      const before = fs.readFileSync(file);
      stagedBackup = createSettingsStage(file, backup, before, "fd", file, settingsAccess, preparePluginSettingsCopy);
      try {
        const backupFile = settingsStagingPath(stagedBackup.stage);
        const backupLinks = stagedBackup.stage.privateOnly ? 1n : 2n;
        if (POSIX) applySettingsAccess(file, backupFile, settingsAccess, backupLinks);
        if (writeDigest(backupFile) !== old) throw new ChangedOutside(backupChanged());
        backupStat = assertStagedSettings(stagedBackup, backupChanged());
        backupNode = nodeId(stagedBackup.identity);
      } catch (error) {
        try { stagedBackup.cleanup(); } catch { /* recovery still has the copy's own record */ }
        throw error;
      }
    } else {
      fs.copyFileSync(file, backup, fs.constants.COPYFILE_EXCL);
      if (writeDigest(backup) !== old) {
        fs.unlinkSync(backup);
        throw new Error(`${file} changed while Packdeck prepared its recovery copy`);
      }
    }
  } else if (old !== ABSENT && parked && settingsAccess) {
    backupNode = fileNode(file);
  }
  // What each checked folder holds once this step is done, saved with the step: recovery accepts a live tree that holds only that
  // state, or the one before it when the stop came between the step's two records, and keeps any other.
  current.pending.trackedBefore = { ...current.pending.tracked };
  // A stop inside any earlier nested step leaves its folder parked, so every such state of the tree is one the set produced.
  current.pending.trackedMid = { ...current.pending.trackedMid, ...Object.fromEntries(Object.entries(mid).map(([root, digests]) => [root, [...new Set([...(current!.pending.trackedMid?.[root] ?? []), ...digests])]])) };
  current.pending.tracked = { ...current.pending.tracked, ...Object.fromEntries([...updates].map(([root, tree]) => [root, treeDigest(tree)])) };
  // Every state a checked folder has held in this set, since recovery undoing a nested step itself leaves the folder in an earlier one.
  current.pending.seen = { ...current.pending.seen, ...Object.fromEntries([...updates].map(([root]) => [root, [...new Set([...(current!.pending.seen?.[root] ?? []), current!.pending.tracked![root]!, current!.pending.trackedBefore?.[root] ?? current!.pending.tracked![root]!])]])) };
  const backupCopy = stagedBackup && preparedAt(backup);
  if (backupCopy?.settings?.stage) backupCopy.settings.stage.complete = true;
  const step: Step = {
    file, old, next, backup, parked, oldNode, nextNode, phase: "prepared",
    ...(options.retain ? { retain: true as const } : {}),
    ...(options.returnSource ? { returnTo: source } : {}),
    ...(settingsAccess ? { settingsAccess, publishedNode, backupNode } : {}),
    ...(backupCopy ? { backupParent: backupCopy.parent, backupOwners: backupCopy.settings?.owners, backupStage: backupCopy.settings?.stage } : {}),
    ...(options.owner ? { owner: options.owner } : {}),
    folderNode,
  };
  // Once the step can restore from this copy, only the step may dispose of it.
  current.pending.steps.push(step);
  if (backupCopy) current.pending.prepared = current.pending.prepared!.filter((copy) => copy !== backupCopy);
  if (prepared && !prepared.settings) prepared.made = nextNode;
  save(current.home, current.pending);
  const { home, pending } = current;
  let preparedPub: ReturnType<typeof prepareSettingsPublication> | undefined;
  const sourceChanged = () => {
    const currentSource = options.stage ? settingsStagingPath(options.stage) : sourceFile;
    return currentSource !== undefined && (writeDigest(currentSource) !== next || node(currentSource) !== nextNode || (publishedNode && fileNode(currentSource) !== publishedNode));
  };
  const checkChanged = () => new Error(`${file} or its replacement changed before it could be written`);
  const abortStep = (error: unknown): never => {
    pending.steps.pop();
    if (backupCopy) pending.prepared!.push(backupCopy);
    pending.tracked = pending.trackedBefore;
    try { save(home, pending); } catch (failure) {
      // The on-disk step still owns the backup. Keep its path in the refusal even when recovery cannot save either.
      throw new AggregateError([error, failure], `${String(error)}; ${String(failure)}`);
    }
    if (old !== ABSENT && !parked) {
      if (stagedBackup) {
        try { stagedBackup.cleanup(); } catch (cleanup) {
          if (error instanceof Error) {
            error.message += cleanup instanceof ChangedOutside
              ? `; ${cleanup.message}`
              : `; Packdeck kept ${settingsConflictPath(cleanup, settingsStagePath(stagedBackup.stage) || backup)}: ${String(cleanup)}`;
          }
        }
      } else {
        dropUnused(step, () => removeTree(backup));
      }
    }
    throw error;
  };
  const verifyBackup = () => {
    if (!backupStat || !stagedBackup) return;
    assertStagedSettings(stagedBackup, backupChanged(), backupStat);
    if (writeDigest(settingsStagingPath(stagedBackup.stage)) !== old) throw new ChangedOutside(backupChanged());
  };
  const confirmDetached = () => {
    checkWriteRoute(file);
    if (preparedPub) checkWriteRoute(preparedPub.source);
    options.confirm?.(preparedPub ? { stat: preparedPub.stat } : undefined);
    verifyBackup();
    if (writeDigest(file) !== old || node(file) !== oldNode || sourceChanged()) throw checkChanged();
  };
  try {
    if (options.stage) {
      checkWriteRoute(file);
      options.confirmStaging?.();
      verifyBackup();
      if (sourceChanged()) throw checkChanged();
      preparedPub = prepareSettingsPublication(options.stage, file);
    }
    confirmDetached();
  } catch (error) { abortStep(error); }
  const recheck = () => {
    try { confirmDetached(); } catch (error) { abortStep(error); }
  };
  if (parked) {
    fs.renameSync(file, backup);
    if (options.afterPark) {
      checkWriteRoute(file);
      options.afterPark();
    }
  }
  if (source !== undefined) {
    if (preparedPub) publishFile(preparedPub.publish, settingsAccess && !parked ? recheck : undefined);
    else publishFile(() => fs.renameSync(source, file), settingsAccess && !parked ? recheck : undefined);
  }
  if (prepared && !options.stage) current.pending.prepared = current.pending.prepared!.filter((copy) => copy !== prepared);
  step.phase = "applied";
  save(current.home, current.pending);
  for (const [root, tree] of updates) current.expected.set(root, tree);
  // A folder outside every checked tree that the recovery's own rebuild replaced: History follows it from the digest this write
  // checked to the digest it wrote, and only while the folder still holds exactly that.
  if (current.recovering && updates.size === 0) {
    const owed = current.pending.rebound?.find((item) => item.file === file);
    (current.wrote ??= new Map()).set(path.resolve(file), next);
    if (owed) owed.to = next;
    else (current.pending.rebound ??= []).push({ file, from: old, to: next });
  }
}

// Removes the recovery copy of a write that did not happen. A folder that closed first still holds the copy, so it goes on record
// to be removed with whatever else the set owes there.
function dropUnused({ file, old, backup, folderNode }: Pick<Step, "file" | "old" | "backup" | "folderNode">, remove: () => void): void {
  const { home, pending } = current!;
  let failure: { error: unknown } | undefined;
  try { remove(); } catch (error) { failure = { error }; }
  if (isAway(home, file, folderNode, backup) || (failure && isShut(home, file, failure.error))) {
    pending.steps.push({ file, old, next: old, backup, parked: false, oldNode: null, nextNode: null, phase: "unwritten", folderNode });
    save(home, pending);
  } else if (failure) throw failure.error;
}

// Keeps, with the set's last write of a settings file, the record of what that file then holds. Undoing the set takes the record
// out of state.json, and a file that cannot be put back needs it again.
export function keepWithWrite(file: string, book: FileJournal): void {
  const step = current?.pending.steps.findLast((item) => item.file === path.resolve(file));
  if (step) step.book = book;
}

const PREPARED = /[\\/](?:\.packdeck-(?:directory|restore|undo)-[0-9a-f-]{36}|\.[^\\/]+\.packdeck-[0-9a-f]{12}|\.[^\\/]+\.[0-9a-f-]{36}\.tmp|generated[\\/]published[\\/][^\\/]+\.json\.[0-9a-f]{16}\.next)$/;
const SETTINGS_BACKUP = /^\.plugin-backup-[0-9a-f-]{36}$/;

const preparedAt = (copy: string) => current?.pending.prepared?.find((item) => item.path === path.resolve(copy));

// Records the place, under a new random name, where a set is about to prepare a copy before it moves the copy into use. An
// agent reads what stands in its folders, so the place is recorded first, and recovery is not over while the copy is there.
export function preparePluginCopy(copy: string, holds: string[]): string {
  if (current) {
    (current.pending.prepared ??= []).push({ path: path.resolve(copy), parent: node(path.dirname(path.resolve(copy))), holds });
    save(current.home, current.pending);
  }
  return copy;
}

export function preparePluginSettingsCopy(stage: SettingsStage, created: fs.BigIntStats): { save: () => void; forget: () => void; unrecorded: () => boolean } {
  const { home, pending } = current!;
  stage.plugin = true;
  const preparation = settingsStageRecord(home, stage);
  let transferred = false;
  const item: Prepared = {
    path: stage.copy, parent: node(path.dirname(stage.copy)), holds: [`f:${stage.expected} `],
    settings: { inode: nodeId(created), owners: stage.owners, publishTo: stage.publishTo, stage },
  };
  return {
    unrecorded: () => preparation.unrecorded() && !pending.prepared?.includes(item),
    save() {
      if (!transferred) {
        preparation.save();
        (pending.prepared ??= []).push(item);
        save(home, pending);
        preparation.transfer();
        transferred = true;
      } else save(home, pending);
    },
    forget() {
      if (!pending.prepared?.includes(item)) return;
      pending.prepared = pending.prepared.filter((copy) => copy !== item);
      save(home, pending);
    },
  };
}

// For the code that made a copy and will not remove what now stands there: recovery then leaves it too.
export function leavePluginCopy(copy: string): void {
  const prepared = preparedAt(copy);
  if (!prepared) return;
  prepared.left = true;
  try { save(current!.home, current!.pending); } catch { /* recovery still compares what stands there with what was recorded */ }
}

function isPrepared(copy: Prepared): boolean {
  try {
    checkWriteRoute(copy.path);
    // A full disk leaves a file it could not write empty, and an empty file holds nothing anyone wrote.
    const holds = new Set(copy.holds.flatMap((line) => line.startsWith("f:") ? [line, heldFile("", line.slice(heldFile("").length))] : [line]));
    return !copy.left && node(path.dirname(copy.path)) === copy.parent && (copy.made === undefined || node(copy.path) === copy.made)
      && heldIn(copy.path).every((line) => holds.has(line));
  } catch {
    return false;
  }
}

function preparedPublished(copy: Prepared, parent: string): boolean {
  const { inode, publishTo } = copy.settings!;
  return Boolean(inode && publishTo && samePath(path.dirname(publishTo), parent) && node(parent) === copy.parent && fileNode(publishTo) === inode);
}

const editedCopyMovedAside = (copy: Prepared, parent: string): boolean => copy.left === true && copy.parent !== null && node(parent) === copy.parent;

function preparedAway(home: string, copy: Prepared): boolean {
  if (copy.parent !== null && isAway(home, copy.path, copy.parent)) return true;
  if (!copy.settings) return false;
  try {
    if (copy.settings.stage) return settingsStageAway(preparedSettingsStage(copy, copy.settings.stage));
    // A missing copy might still return unless its inode has reached the published name.
    const parent = path.dirname(copy.path);
    return copy.settings.inode !== undefined && !stat(copy.path) && !editedCopyMovedAside(copy, parent) && !preparedPublished(copy, parent);
  } catch (error) {
    return !(error instanceof ChangedOutside);
  }
}

function preparedSettingsStage(copy: Prepared, stage: SettingsStage): SettingsStage {
  if (!copy.settings?.publishTo) throw new ChangedOutside(`Packdeck cannot verify the recovery record for ${settingsStagePath(stage) || copy.path}`);
  assertSettingsStagePaths(stage, copy.path, copy.settings.publishTo);
  return stage;
}

function removePreparedSettings(copy: Prepared, parent: string, record: () => void): boolean {
  if (copy.settings?.stage) return cleanSettingsStage(preparedSettingsStage(copy, copy.settings.stage), record);
  checkWriteRoute(copy.path);
  const directory = fs.lstatSync(parent, { bigint: true });
  const found = fs.lstatSync(copy.path, { bigint: true, throwIfNoEntry: false });
  if (!found) return copy.settings?.inode === undefined || editedCopyMovedAside(copy, parent) || preparedPublished(copy, parent);
  const changed = () => new ChangedOutside(`Packdeck cannot show that ${copy.path} is the settings copy it prepared`);
  if (copy.left || !copy.parent || nodeId(directory) !== copy.parent || !copy.settings?.inode || nodeId(found) !== copy.settings.inode || !found.isFile() || found.nlink !== 1n) throw changed();
  const bytes = readPlain(copy.path, copy.path, found, (fd) => fs.readFileSync(fd));
  const exact = copy.holds[0] === heldFile(bytes);
  const owners = copy.settings.complete && !exact ? undefined : settingsOwnersForFingerprint(copy.settings.owners ?? settingsCopyOwners(), exact, bytes.length);
  if (!owners || (process.getuid && !owners.includes(Number(found.uid)))) {
    // Only an edit to the recorded inode can resolve cleanup once moved aside. A substitute tells us nothing about it.
    copy.left = true;
    throw changed();
  }
  return cleanupOwnedFile(parent, copy.path, directory, parent, found, undefined, owners);
}

// Removes the copies a stopped set prepared, whole or half made. One it cannot show to be such a copy may be someone's own work:
// it stays, and recovery stays pending, as for any other place that changed outside Packdeck, until a person moves it away.
// Returns what kept a copy, so that the steps are still put back before recovery refuses. A copy that was dealt with leaves the
// record before the steps are undone, since undoing them can take the folder it was in.
function removePrepared(home: string, pending: Pending): { error: unknown } | undefined {
  let stuck: { error: unknown } | undefined;
  let notedEdit = false;
  const kept: Prepared[] = [];
  for (const copy of pending.prepared ?? []) {
    if (!path.isAbsolute(copy.path) || !(PREPARED.test(copy.path) || copy.settings && SETTINGS_BACKUP.test(path.basename(copy.path)))) throw new Error("Packdeck cannot locate a copy that a pending plugin write prepared");
    const wasLeft = copy.left;
    try {
      if (preparedAway(home, copy)) {
        wait(home, pending, { copy });
        continue;
      }
      if (copy.settings) {
        if (copy.settings.stage) transferSettingsStage(home, preparedSettingsStage(copy, copy.settings.stage));
        if (!removePreparedSettings(copy, path.dirname(copy.path), () => save(home, pending))) wait(home, pending, { copy });
        continue;
      }
      const found = stat(copy.path);
      if (!found) continue;
      if (!isPrepared(copy)) throw new ChangedOutside(`Packdeck left ${copy.path}, which it could not show is the copy it made there; move it elsewhere, and the next change lets Packdeck finish`);
      if (found.isDirectory()) removeTree(copy.path, true);
      else if (found.isSymbolicLink()) removeLink(copy.path);
      else fs.unlinkSync(copy.path);
    } catch (error) {
      if ((copy.settings && isGone(error)) || isShut(home, copy.path, error) || (pending.waited && couldNotCheck(error))) wait(home, pending, { copy });
      else if (pending.waited && error instanceof ChangedOutside) {
        const fallback = copy.settings?.stage ? settingsStagePath(copy.settings.stage) || copy.path : copy.path;
        note(home, `Packdeck kept ${settingsConflictPath(error, fallback)}, which it could not show is the copy it made there.`);
        if (copy.settings) wait(home, pending, { copy });
      }
      else {
        stuck ??= { error };
        notedEdit ||= copy.left !== wasLeft;
        kept.push(copy);
      }
    }
  }
  if (notedEdit || kept.length < (pending.prepared?.length ?? 0)) {
    pending.prepared = kept;
    save(home, pending);
  }
  return stuck;
}

// A disk can disappear, leave a different folder at the mount point, or leave the same folder without its settings and private backup.
// Never treat an empty path inside Packdeck's own library as a disconnected drive.
function isAway(home: string, file: string, folderNode: string | null | undefined, backup?: string, mayHaveEmptied = false): boolean {
  if (inside(home, file)) return false;
  const folder = path.dirname(file);
  try {
    return !stat(folder) || ((mayHaveEmptied || !!folderNode && node(folder) !== folderNode) && !stat(file) && !(backup && stat(backup)));
  } catch {
    return true;
  }
}

function stepAway(home: string, step: Step, phase: Pending["phase"]): boolean {
  if (!step.backupNode || step.parked) return isAway(home, step.file, step.folderNode, step.backup, Boolean(step.backupNode));
  if (phase !== "writing" || step.phase === "unwritten" || inside(home, step.file)) return false;
  try {
    // A replacement keeps a live file throughout. Rollback still needs both paths if only one has returned.
    if (!stat(step.file)) return true;
    if (!sameSavedFile(step.publishedNode, fileNode(step.file)) || stat(step.backup)) return false;
    if (!step.backupStage) return true;
    assertSettingsStagePaths(step.backupStage, step.backup, step.file);
    return settingsBackupSource(step.backupStage) === undefined;
  } catch (error) {
    return !(error instanceof ChangedOutside);
  }
}

function opens(folder: string): boolean {
  try {
    fs.accessSync(folder, fs.constants.R_OK | fs.constants.W_OK | fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

// Whether error came from the system refusing the folder that holds file or something in it, rather than from Packdeck finding
// there what it did not write.
function isShut(home: string, file: string, error: unknown): boolean {
  if (inside(home, file)) return false;
  const folder = path.dirname(file);
  const { code, path: from, dest } = error as NodeJS.ErrnoException & { dest?: string };
  return !opens(folder) || (typeof code === "string" && [from, dest].some((at) => typeof at === "string" && (samePath(at, folder) || inside(folder, at))));
}

// Whether error came from a check that could not be made, such as one of the access rules that timed out, rather than from what
// the check found or from the system refusing a file.
const couldNotCheck = (error: unknown): boolean => !(error instanceof ChangedOutside) && (error as NodeJS.ErrnoException).code === undefined;

const overlaps = (a: string, b: string) => samePath(a, b) || inside(a, b) || inside(b, a);

function readWaiting(home: string): Pending[] {
  const file = waitingPath(home);
  if (!stat(file)) return [];
  let sets: unknown;
  try { sets = (JSON.parse(fs.readFileSync(file, "utf8")) as { sets?: unknown }).sets; } catch { /* reported below */ }
  if (!Array.isArray(sets) || !sets.every((set) => Array.isArray(set?.steps) && Array.isArray(set?.prepared))) throw new Error(`Packdeck cannot read ${file}, where it keeps what it could not put back in an agent's folder; move that file elsewhere to go on without it`);
  for (const set of sets as Pending[]) followDevice(home, set);
  return sets as Pending[];
}

// A drive that is mounted again can get another device number, so what a set recorded in an agent's folder there is read under
// the number the folder has now. A folder with another inode or birth time is another folder and keeps none of it.
function followDevice(home: string, { steps, prepared = [] }: Pending): void {
  const follow = (item: object, file: string, was: string | null | undefined) => {
    if (!was || inside(home, file)) return;
    let now: string | null;
    try { now = node(path.dirname(file)); } catch { return; }
    const device = (id: string) => id.slice(0, id.indexOf(":") + 1);
    if (!now || device(now) === device(was) || now.slice(device(now).length) !== was.slice(device(was).length)) return;
    Object.assign(item, JSON.parse(JSON.stringify(item), (_key, value: unknown) =>
      typeof value === "string" && value.startsWith(device(was)) && /^\d+:\d+:\d+$/.test(value) ? device(now) + value.slice(device(was).length) : value));
  };
  for (const step of steps) follow(step, step.file, step.folderNode);
  for (const copy of prepared) follow(copy, copy.path, copy.parent);
}

function saveWaiting(home: string, sets: Pending[]): void {
  const left = sets.filter((set) => set.steps.length + set.prepared!.length > 0);
  if (left.length > 0) saveRecord(home, waitingPath(home), { version: 1, sets: left });
  else fs.rmSync(waitingPath(home), { force: true });
}

const sameSet = (set: Pending, pending: Pending) => set.id === pending.id && set.phase === pending.phase;

// Moves a step or a prepared copy to the waiting record, in the order its set wrote them. The caller then takes it off the
// pending record, which wins for as long as both name it.
function wait(home: string, pending: Pending, { step, copy }: { step?: Step; copy?: Prepared }): void {
  if (!pending.id) {
    pending.id = randomUUID();
    save(home, pending);
  }
  const sets = readWaiting(home);
  let set = sets.find((item) => sameSet(item, pending));
  if (!set) sets.push(set = { version: 1, id: pending.id, phase: pending.phase, steps: [], prepared: [] });
  if (pending.refresh) set.refresh = true;
  if (step) {
    set.steps.unshift(step);
    // A rebuild of the plugins that did not wait leaves this one alone.
    pending.withheld = pending.withheld?.filter((file) => file !== step.file);
  }
  if (copy && !set.prepared!.some((item) => samePath(item.path, copy.path))) set.prepared!.push(copy);
  saveWaiting(home, sets);
}

// The files a stopped set wrote that still wait to be put back, by home, as the last recovery left them.
const unrestored = new Map<string, string[]>();

// A folder can open again just after recovery looked. A write there would then build on what the stopped set left, and one that
// found nothing to change would be undone with it.
export function refuseWaiting(file: string): void {
  const place = path.resolve(file);
  for (const [home, files] of unrestored) {
    if (!files.some((item) => overlaps(item, place))) continue;
    const next = filesInLostFolders(home).some((item) => overlaps(item, place))
      ? `That folder is gone or is another one now: try again once it is back or, if it will not come back, move ${waitingPath(home)} elsewhere, and Packdeck goes on without it`
      : "Try again once Packdeck can open and change it";
    throw new Error(`${file} still waits for Packdeck to put back what a stopped change wrote there. ${next}`);
  }
}

export interface LostFolderStep {
  file: string;
  owner?: string;
  book?: FileJournal;
}

// The steps a stopped set still has to put back in a folder that is gone or another one now.
export function lostFolderSteps(home: string): LostFolderStep[] {
  try {
    home = fs.realpathSync.native(home);
    const byFile = new Map<string, LostFolderStep>();
    for (const step of stepsLeftWritten(home, (set, item) => stepAway(home, item, set.phase))) {
      const owner = typeof step.owner === "string" ? step.owner : undefined;
      const book = step.book && typeof step.book === "object" && !Array.isArray(step.book) ? step.book : undefined;
      const existing = byFile.get(step.file);
      if (!existing) {
        byFile.set(step.file, { file: step.file, ...(owner ? { owner } : {}), ...(book ? { book } : {}) });
      } else {
        if (!existing.owner && owner) existing.owner = owner;
        if (!existing.book && book) existing.book = book;
      }
    }
    return [...byFile.values()];
  } catch {
    // The next write reports a record that cannot be read.
    return [];
  }
}

// The files a stopped set still has to put back in a folder that is gone or another one now.
export function filesInLostFolders(home: string): string[] {
  return lostFolderSteps(home).map((step) => step.file);
}

// The folders where Packdeck still has to remove the recovery copies of a set that finished.
export function foldersAwaitingCleanup(home: string): string[] {
  home = fs.realpathSync.native(home);
  const needsNotice = (copy: Prepared) => {
    if (!copy.settings) return true;
    // A missing copy at an open folder may already have been removed before recovery could save its progress.
    try {
      const place = copy.settings.stage ? settingsStagePath(copy.settings.stage) || copy.path : copy.path;
      return !opens(path.dirname(copy.path)) || Boolean(stat(place));
    } catch { return true; }
  };
  return [...new Set(readWaiting(home).filter((set) => set.phase === "committed").flatMap((set) => [...set.steps.map((step) => step.file), ...set.prepared!.filter(needsNotice).map((copy) => copy.path)]).map((file) => path.dirname(file)))];
}

export function waitingRecord(home: string): string | null {
  const file = waitingPath(home);
  return stat(file) ? fs.readFileSync(file, "utf8") : null;
}

type Ledger = { version?: number; approvals?: { id: string }[] };

function readLedger(file: string): Ledger | null {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")) as Ledger;
  } catch {
    return null;
  }
}

// An explicit withdrawal of yeses outside the interrupted write that left recovery pending, recorded before the ledger
// is changed so that a stop in between cannot let recovery mistake the withdrawal for the write's own change. Recovery
// then leaves the ledger without these yeses, even when its bytes match what the interrupted write left, so a yes taken
// back never returns without a new one; the write's other yeses are still put back. Returns whether a pending yes was
// withdrawn: "all" withdraws every yes, a list only those ids.
export function releasePluginRecovery(home: string, file: string, ids: string[] | "all"): boolean {
  const configured = home;
  home = fs.realpathSync.native(home);
  file = underResolved(configured, home, file) ?? path.resolve(file);
  // A plugin waiting in a closed folder is then rebuilt from the yeses that stand too, not put back as saved.
  let waiting: Pending[] = [];
  try { waiting = readWaiting(home); } catch { /* A record that cannot be read puts nothing back, and stops no withdrawal. */ }
  if (waiting.some((set) => set.phase === "writing" && !set.refresh)) {
    for (const set of waiting) if (set.phase === "writing") set.refresh = true;
    saveWaiting(home, waiting);
  }
  if (current) return false;
  const place = pendingPath(home);
  const info = stat(place);
  if (!info?.isFile()) return false;
  let pending: Pending;
  try {
    pending = JSON.parse(fs.readFileSync(place, "utf8")) as Pending;
  } catch {
    return false;
  }
  const target = path.resolve(file);
  let marked = false;
  for (const step of pending.steps ?? []) {
    if (path.resolve(step.file) !== target) continue;
    // Once the write's ledger is merged its recovery copy may be gone, so the yeses on record now are what can be withdrawn.
    // "all" names no yes, so it is recorded without reading any ledger, which may be the very thing Restore is replacing.
    const listed = (place: string) => { const read = readLedger(place)?.approvals; return Array.isArray(read) ? read.map((approval) => approval?.id) : []; };
    const held = new Set(ids === "all" ? [] : [...(step.merged === undefined ? [] : listed(step.file)), ...listed(step.backup)]);
    const wanted = ids === "all" ? "all" : ids.filter((id) => held.has(id));
    if (wanted !== "all" && wanted.length === 0) continue;
    step.withdrawn = wanted === "all" || step.withdrawn === "all" ? "all" : [...new Set([...(step.withdrawn ?? []), ...wanted])];
    marked = true;
  }
  // A set that never touched the ledger still has plugin outputs to rebuild from the yeses that stand, so the obligation is
  // recorded for every interrupted write, not only one with a ledger step.
  // The exact withdrawal is saved with the obligation, ahead of any ledger change, so a restart rebuilds from the yeses
  // that stand without it even when the ledger still holds the old yes.
  const live = ids === "all" ? [] : ids.filter((id) => { const read = readLedger(file)?.approvals; return Array.isArray(read) && read.some((approval) => approval?.id === id); });
  const revoked = ids === "all" ? "all" : live;
  const revokes = revoked === "all" || revoked.length > 0;
  if (pending.phase === "writing" && revokes) {
    const before = pending.revoked?.file === file ? pending.revoked.ids : [];
    pending.revoked = { file, ids: revoked === "all" || before === "all" ? "all" : [...new Set([...before, ...revoked])] };
    pending.refresh = true;
    save(home, pending);
  } else if (marked) {
    // Each changed step is saved, whether or not an earlier denial already owed the rebuild.
    pending.refresh = true;
    save(home, pending);
  }
  return marked;
}

// The one reader of a yes record: JSON whose approvals is a list of entries that each carry an id, or an error naming what it was.
function parseLedger(bytes: Buffer, what: string, file: string): { doc: Ledger; approvals: { id: string }[] } {
  try {
    const doc = JSON.parse(bytes.toString("utf8")) as Ledger;
    if (Array.isArray(doc.approvals) && doc.approvals.every((item) => item !== null && typeof item === "object" && typeof item.id === "string" && typeof (item as { hash?: unknown }).hash === "string")) return { doc, approvals: doc.approvals };
  } catch { /* reported below */ }
  throw new Error(`${what} ${file} cannot be read as a list of yeses; it and the recovery copy were kept`);
}

// The one writer of a yes record: staged beside it with the live file's access (owner-only when it is new), flushed, and put
// in place only while the file still holds the bytes that were read.
function replaceLedger(file: string, read: Buffer | undefined, readMode: number | undefined, text: string): void {
  const staged = `${file}.${randomUUID()}.merge`;
  try {
    const mode = (readMode ?? 0o600) & 0o777;
    fs.writeFileSync(staged, text, { flag: "wx", mode, flush: true });
    // The creation mode is masked by the umask, so the checked mode is applied explicitly.
    fs.chmodSync(staged, mode);
    const now = stat(file);
    if (read ? !now?.isFile() || (now.mode & 0o777) !== mode || !fs.readFileSync(file).equals(read) : now !== undefined) throw new Error(`${file} changed while Packdeck finished the interrupted write; it and the recovery copy were kept`);
    fs.renameSync(staged, file);
  } finally {
    fs.rmSync(staged, { force: true });
  }
}

// Finishes the interrupted write's ledger with the yeses withdrawn since taken out, whether or not the ledger already
// shows it: every yes still standing or saved, less those withdrawn; none at all after Restore. The recovery copy and the
// ledger are each read once and checked, the result is built from those bytes, and neither file is touched when one cannot
// be verified or the ledger changes before the result replaces it. The step is marked done before its recovery copy goes,
// so a stop in between cannot leave a later run asking for a copy already removed.
function restoreLedger(step: Step, record: () => void): void {
  // What this merge applied, so a yes withdrawn after an earlier merge still gets taken out on the next run.
  const applied = step.withdrawn === "all" ? "all" : [...(step.withdrawn ?? [])].sort().join(",");
  if (step.merged === applied) return;
  checkWriteRoute(step.file);
  checkWriteRoute(step.backup);
  const sum = (bytes: Buffer) => `f:${createHash("sha256").update(bytes).digest("hex")}`;
  const parse = (bytes: Buffer, what: string) => parseLedger(bytes, what, step.file).approvals;
  let saved: { id: string }[] = [];
  if (step.old !== ABSENT && step.merged === undefined) {
    const info = stat(step.backup);
    const bytes = info?.isFile() ? fs.readFileSync(step.backup) : undefined;
    if (!bytes || sum(bytes) !== step.old) throw new Error(`the recovery copy for ${step.file} is missing or changed; it and the ledger were kept`);
    saved = parse(bytes, "the recovery copy of");
  }
  const info = stat(step.file);
  if (info && !info.isFile()) throw new Error(`${step.file} is not a plain file; it and the recovery copy were kept`);
  const liveBytes = info ? fs.readFileSync(step.file) : undefined;
  const live = liveBytes ? parse(liveBytes, "the yes record") : [];
  const withdrawn = new Set(step.withdrawn === "all" ? [] : step.withdrawn ?? []);
  const result = step.withdrawn === "all" ? [] : [...saved.filter((approval) => !live.some((item) => item.id === approval.id)), ...live].filter((approval) => !withdrawn.has(approval.id));
  replaceLedger(step.file, liveBytes, info?.mode, JSON.stringify({ version: 1, approvals: result }, null, 2) + "\n");
  step.merged = applied;
  record();
}

export function ensurePluginDirectory(directory: string): void {
  if (!current) {
    fs.mkdirSync(directory, { recursive: true });
    return;
  }
  checkWriteRoute(path.join(directory, ".entry"));
  if (stat(directory)) return;
  const parent = path.dirname(directory);
  ensurePluginDirectory(parent);
  const staging = preparePluginCopy(path.join(parent, `.packdeck-directory-${randomUUID()}`), [heldFolder()]);
  fs.mkdirSync(staging, { mode: 0o700 });
  try {
    replacePluginPath(directory, staging, { expected: ABSENT });
  } finally {
    removeTree(staging, true);
  }
}

class SettingsBackupChanged extends ChangedOutside {}

function restore(step: Step, record: () => void): void {
  const { file, old, next, backup, parked } = step;
  const backupChanged = (place = backup, message = `the recovery copy for ${file} is missing or changed: ${place}`) =>
    step.backupNode && !parked ? new SettingsBackupChanged(message) : new ChangedOutside(message);
  checkWriteRoute(file);
  checkWriteRoute(backup);
  const now = writeDigest(file);
  const identity = node(file);
  const savedNode = node(backup);
  if (now === old && (identity === step.oldNode || (!parked && savedNode === null))) return;
  let recoverySource = backup;
  if (step.backupStage) {
    const stagePlace = () => settingsStagePath(step.backupStage!) || backup;
    try {
      assertSettingsStagePaths(step.backupStage, backup, file);
      const checked = settingsBackupSource(step.backupStage);
      if (!checked) throw backupChanged(stagePlace());
      recoverySource = checked;
    } catch (error) {
      if (error instanceof SettingsBackupChanged) throw error;
      if (error instanceof ChangedOutside) throw backupChanged(settingsConflictPath(error, stagePlace()));
      throw error;
    }
  }
  const sameBackup = old !== ABSENT && (!step.backupNode || sameSavedFile(step.backupNode, fileNode(recoverySource))) && writeDigest(recoverySource) === old && (!parked || savedNode === step.oldNode);
  const inTransit = now === ABSENT && parked && sameBackup && step.phase !== "applied";
  if ((now !== next || identity !== step.nextNode) && !inTransit) throw new ChangedOutside(`${file} changed outside Packdeck; its recovery copy was kept`);
  if (old !== ABSENT && !sameBackup) throw backupChanged(recoverySource);
  const accessChanged = `${file} changed permissions, owner, or access rules after Packdeck wrote it; its recovery copy was kept`;
  const verifyLiveSettings = (liveStat?: fs.BigIntStats) => {
    if (!step.settingsAccess || now === ABSENT) return;
    const curLive = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
    assertPlainWritableSettingsTarget(file, curLive);
    if (step.publishedNode && !sameSavedFile(step.publishedNode, fileNode(file))) throw new ChangedOutside(`${file} was replaced after Packdeck wrote it; its recovery copy was kept`);
    try { verifySettingsFastStat(file, step.settingsAccess, liveStat, curLive); } catch { throw new ChangedOutside(accessChanged); }
    if (writeDigest(file) !== next) throw new ChangedOutside(`${file} changed outside Packdeck; its recovery copy was kept`);
    return curLive;
  };
  const verifySettingsRecovery = (liveStat?: fs.BigIntStats, backupStat?: fs.BigIntStats, source = recoverySource) => {
    const access = step.settingsAccess;
    if (!access || old === ABSENT) return;
    // Run slow external ACL checks first (batched in one call on Windows), then cheap identity, metadata, and digest checks right before rename(2).
    const aclChecks: Parameters<typeof verifySettingsAclExternalMany>[0] = [
      { file: source, expected: access, errorMessage: backupChanged(source).message, createError: () => backupChanged(source) },
    ];
    if (now !== ABSENT) aclChecks.push({ file, expected: access, errorMessage: accessChanged });
    verifySettingsAclExternalMany(aclChecks);
    const curBackup = fs.lstatSync(source, { bigint: true, throwIfNoEntry: false });
    if (!curBackup?.isFile() || (step.backupNode && !sameSavedFile(step.backupNode, fileNode(source)))) {
      throw backupChanged(source);
    }
    const links = step.backupStage && source === backup ? 2 : 1;
    if (step.backupStage) {
      try {
        if (settingsBackupSource(step.backupStage) !== source) throw backupChanged(source);
      } catch (error) {
        if (error instanceof SettingsBackupChanged) throw error;
        if (error instanceof ChangedOutside) throw backupChanged(settingsConflictPath(error, source));
        throw error;
      }
    }
    try {
      verifySettingsFastStat(source, access, backupStat, curBackup, links);
    } catch (error) {
      if (error instanceof ChangedOutside) throw backupChanged(source, error.message);
      throw error;
    }
    if (writeDigest(source) !== old) throw backupChanged(source);
    return { curLive: verifyLiveSettings(liveStat), curBackup };
  };
  const checked = verifySettingsRecovery();
  const confirmSettings = (source = recoverySource, backupStat = checked?.curBackup) =>
    whileLinksSettle([file, source], [checked?.curLive, backupStat], ([live, copy]) => verifySettingsRecovery(live, copy, source));
  step.phase = "restoring";
  record();
  if (step.settingsAccess && old !== ABSENT && !step.backupStage) confirmSettings();
  // Retire a new directory whole before restoring its predecessor. A recursive removal may fail part way through.
  if (now !== ABSENT && (parked || old === ABSENT)) {
    const retired = step.returnTo ?? `${backup}.discard`;
    checkWriteRoute(retired);
    if (stat(retired)) throw new ChangedOutside(`the recovery location for replacement ${file} is occupied`);
    fs.renameSync(file, retired);
  }
  if (old !== ABSENT) {
    if (step.backupStage) {
      let preparedPub: ReturnType<typeof prepareSettingsPublication>;
      try { preparedPub = prepareSettingsPublication(step.backupStage, file); }
      catch (error) {
        if (error instanceof ChangedOutside) throw backupChanged(settingsConflictPath(error, settingsStagePath(step.backupStage) || recoverySource));
        throw error;
      }
      const confirmRecovery = () => {
        checkWriteRoute(file);
        checkWriteRoute(preparedPub.source);
        if (step.folderNode && node(path.dirname(file)) !== step.folderNode) throw new ChangedOutside(`the folder containing ${file} changed during recovery`);
        if (step.settingsAccess) confirmSettings(preparedPub.source, preparedPub.stat);
        else verifyLiveSettings(checked?.curLive);
      };
      confirmRecovery();
      publishFile(preparedPub.publish, step.settingsAccess && !parked ? confirmRecovery : undefined);
    } else {
      publishFile(() => fs.renameSync(backup, file), step.settingsAccess && !parked ? () => {
        checkWriteRoute(file);
        checkWriteRoute(backup);
        if (step.folderNode && node(path.dirname(file)) !== step.folderNode) throw new ChangedOutside(`the folder containing ${file} changed during recovery`);
        confirmSettings();
      } : undefined);
    }
  }
}

// Takes the set's version of a plugin output off its live path and leaves the older one aside, where no agent reads it, to be
// rebuilt from the yeses that stand before anything is put in its place.
function withholdStep(step: Step, record: () => void): void {
  const { file, old, next, backup } = step;
  checkWriteRoute(file);
  checkWriteRoute(backup);
  const now = writeDigest(file);
  if (now === ABSENT) return;
  const identity = node(file);
  // The earlier folder is accepted as Packdeck's only with the identity it had before the set, not by its bytes alone.
  const putBackEarlier = old !== ABSENT && now === old && (identity === step.oldNode || (step.oldNode === null && !step.parked));
  if (!putBackEarlier && (now !== next || identity !== step.nextNode)) throw new ChangedOutside(`${file} changed outside Packdeck; its recovery copy was kept`);
  step.phase = "restoring";
  if (putBackEarlier) {
    step.next = now;
    step.nextNode = identity;
  }
  record();
  const retired = `${backup}.discard`;
  checkWriteRoute(retired);
  if (stat(retired)) throw new ChangedOutside(`the recovery location for replacement ${file} is occupied`);
  fs.renameSync(file, retired);
}

function dispose(home: string, pending: Pending, step: Step, kind: "backup" | "discard", record: () => void): void {
  const place = kind === "backup" ? step.backup : `${step.backup}.discard`;
  const privateBackup = kind === "backup" ? step.backupNode : undefined;
  if (privateBackup && !step.parked) {
    const parent = path.dirname(place);
    const sibling = samePath(parent, path.dirname(step.file));
    // The step has finished. Only a cleanup is owed if its backup comes back later or a different file occupies its name.
    const copy: Prepared = {
      path: place, parent: step.backupParent ?? (sibling ? step.folderNode ?? null : node(parent)), holds: [`${step.old} `],
      settings: { inode: privateBackup, owners: step.backupOwners ?? settingsCopyOwners(undefined, step.settingsAccess?.uid), publishTo: step.file, complete: true, stage: step.backupStage },
    };
    try {
      if (!step.backupStage && !stat(place) && fileNode(step.file) === privateBackup) return;
      if (!removePreparedSettings(copy, parent, record)) wait(home, pending, { copy });
    } catch (error) {
      if (!(error instanceof ChangedOutside) && !isGone(error) && !isShut(home, place, error)) throw error;
      if (error instanceof ChangedOutside) note(home, `Packdeck kept ${settingsConflictPath(error, step.backupStage ? settingsStagePath(step.backupStage) || place : place)}, which it could not show is the copy it made there.`);
      wait(home, pending, { copy });
    }
    return;
  }
  const found = stat(place);
  if (!found) {
    if (privateBackup && stepAway(home, step, pending.phase)) throw new Error(`the folder lost its settings and recovery copy for ${step.file}`);
    return;
  }
  checkWriteRoute(place);
  if (privateBackup && (!found.isFile() || found.nlink !== 1 || !sameSavedFile(privateBackup, fileNode(place)))) throw new ChangedOutside(`Packdeck cannot verify the retired ${kind} for ${step.file}`);
  const identity = node(place);
  const checked = step.disposing?.[kind];
  const expected = kind === "backup" ? step.old : step.next;
  const expectedNode = kind === "backup" ? step.oldNode : step.nextNode;
  if (checked !== undefined ? identity !== checked : writeDigest(place) !== expected || identity !== expectedNode) {
    throw new ChangedOutside(`Packdeck cannot verify the retired ${kind} for ${step.file}`);
  }
  // Once recursive deletion starts, only the root's identity can still be checked on a retry.
  if (checked === undefined && identity !== null && stat(place)?.isDirectory()) {
    (step.disposing ??= {})[kind] = identity;
    record();
  }
  if (privateBackup) fs.unlinkSync(place);
  else removeTree(place, true);
}

// What the engine that owns a home gives recovery: which paths are plugin outputs an agent may load, and how to rebuild the
// ones recovery withheld from the yeses that stand, returning what it had to leave alone.
const refreshers = new Map<string, { refresh: (withheld: string[]) => string[]; managed: (file: string) => boolean; plugins: string; owns?: (folder: string, name: string, root: string) => boolean; unsafe?: (folder: string, name: string, root: string, withdrawn: string[] | "all") => boolean }>();
// Told once recovery has rebuilt a generated tree it put back: what History recorded as that tree's end state is now the rebuilt one.
let rebound: ((home: string, file: string, from: string, to: string) => void) | undefined;
let returned: ((home: string, set: string, file: string, to: string) => void) | undefined;
export function onPluginReturned(run: (home: string, set: string, file: string, to: string) => void): void {
  returned = run;
}
export function onPluginRebound(run: (home: string, file: string, from: string, to: string) => void): void {
  rebound = run;
}
// Makes a change below folder that no set made, and has the sets History holds follow it, so that a set which left folder as
// it was before the change can still be undone. A set that saved folder itself puts it back whole and needs none of this.
export function changeForUndo<T>(home: string, folder: string, change: () => T): T {
  if (current && isPluginTracked(folder)) return change();
  let from: string | undefined;
  try {
    from = writeDigest(folder);
  } catch { /* No set can have saved a folder that cannot be read whole. */ }
  const result = change();
  const follow = () => {
    // When History cannot be read or written, Undo refuses that set, as it does after any other change to folder.
    try {
      const to = writeDigest(folder);
      if (from !== undefined && from !== to) rebound?.(home, folder, from, to);
    } catch { /* The change itself is done. */ }
  };
  if (!afterPluginCommit(`follow ${folder}`, follow)) follow();
  return result;
}
// plugins is the folder of generated plugins; a saved tree that holds one is rebuilt from the yeses that stand, never put back as saved.
export function onWithdrawnRecovery(home: string, refresh: (withheld: string[]) => string[], managed: (file: string) => boolean, plugins: string, owns?: (folder: string, name: string, root: string) => boolean, unsafe?: (folder: string, name: string, root: string, withdrawn: string[] | "all") => boolean): void {
  refreshers.set(fs.realpathSync.native(home), { refresh, managed, plugins, owns, unsafe });
}
// What a finished recovery left as it was, by home, until the operation that ran it reports it.
const recoveryNotes = new Map<string, string[]>();
export function takeRecoveryNotes(home: string): string[] {
  home = fs.realpathSync.native(home);
  const notes = recoveryNotes.get(home) ?? [];
  recoveryNotes.delete(home);
  return notes;
}
export function peekRecoveryNotes(home: string): string[] {
  return recoveryNotes.get(fs.realpathSync.native(home)) ?? [];
}

const inside = (root: string, file: string) => {
  const rel = path.relative(root, file);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
};

// A saved folder that holds generated plugins goes back with the plugins Packdeck published left out: they are rebuilt from the
// yeses that stand, so none is ever reachable as saved. The saved tree must be exactly what the set saved before anything is
// removed, and what is left after must equal that tree less the recorded names, so an edit anywhere else, or a plugin Packdeck
// did not publish, is kept and refuses the recovery rather than being adopted. The names and digests are recorded before
// the first removal, so a stop at any point resumes against the same expectation.
function stripSavedPlugins(step: Step, plugins: string, pending: Pending, owns: ((folder: string, name: string, root: string) => boolean) | undefined, unsafe: ((folder: string, name: string, root: string, withdrawn: string[] | "all") => boolean) | undefined, record: () => void): void {
  const relative = path.relative(step.file, plugins);
  if (relative.startsWith("..") || path.isAbsolute(relative)) return;
  checkWriteRoute(step.backup);
  const where = relative.split(path.sep);
  const tree = readTree(step.backup);
  const without = (names: string[]) => names.reduce((rest, name) => withReplacement(rest, [...where, name], ABSENT), tree);
  if (!step.strip) {
    if (treeDigest(tree) !== step.old) throw new Error(`the recovery copy for ${step.file} is missing or changed`);
    const saved = subtree(tree, where);
    const all = saved instanceof Map ? [...saved.keys()] : [];
    const owned = all.filter((name) => owns === undefined || owns(path.join(step.backup, relative, name), name, step.backup));
    // A saved copy Packdeck cannot vouch for that holds a part without a standing yes is taken off the live path too, but kept.
    const gone = withdrawnIds(pending);
    const keep = all.filter((name) => !owned.includes(name) && unsafe?.(path.join(step.backup, relative, name), name, step.backup, gone) === true);
    const names = [...owned, ...keep];
    step.strip = { keep, names, from: step.old, to: treeDigest(without(names)), slots: Object.fromEntries(names.map((name) => [name, { digest: treeDigest(subtree(tree, [...where, name])), node: node(path.join(step.backup, relative, name)) }])) };
    record();
  }
  if (treeDigest(without(step.strip.names)) !== step.strip.to) throw new Error(`the recovery copy for ${step.file} changed outside Packdeck; it was kept`);
  // Consent can move between a stop and its retry: a saved plugin still headed for the live tree is judged again against the
  // withdrawals recorded by now, and one that is no longer safe joins the ones kept aside.
  {
    const left = subtree(tree, where);
    const held = new Set(step.strip.names);
    const more = left instanceof Map ? [...left.keys()].filter((name) => !held.has(name) && unsafe?.(path.join(step.backup, relative, name), name, step.backup, withdrawnIds(pending)) === true) : [];
    if (more.length > 0) {
      const names = [...step.strip.names, ...more];
      step.strip = { ...step.strip, keep: [...(step.strip.keep ?? []), ...more], names, to: treeDigest(without(names)), slots: { ...step.strip.slots, ...Object.fromEntries(more.map((name) => [name, { digest: treeDigest(subtree(tree, [...where, name])), node: node(path.join(step.backup, relative, name)) }])) } };
      record();
    }
  }
  const { names, to } = step.strip;
  if (names.length > 0) {
    pending.withheld = [...new Set([...(pending.withheld ?? []), ...names.map((name) => path.join(plugins, name))])];
    pending.refresh = true;
    record();
  }
  // A slot leaves the saved copy by one rename, only while it is the folder and bytes that were recorded, so a stop during the
  // later recursive removal cannot leave the saved copy half stripped; a different folder with the same bytes is kept.
  const aside = `${step.backup}.strip`;
  checkWriteRoute(aside);
  for (const name of names) {
    const place = path.join(step.backup, relative, name);
    if (!stat(place)) continue;
    const slot = step.strip.slots[name]!;
    if (writeDigest(place) !== slot.digest || node(place) !== slot.node) throw new Error(`the saved plugin ${name} is not the folder that was recorded; it was kept`);
    if (step.strip.keep?.includes(name)) {
      // What Packdeck cannot vouch for goes beside the live folder, outside the History copy that Packdeck later removes.
      if (step.strip.keepAt === undefined) {
        const place = path.join(path.dirname(step.file), `.plugin-kept-${randomUUID()}`);
        checkWriteRoute(place);
        fs.mkdirSync(place);
        step.strip.keepAt = place;
        step.strip.keepNode = node(place);
        pending.keptAside = [...(pending.keptAside ?? []), place];
        record();
      } else if (node(step.strip.keepAt) !== step.strip.keepNode) throw new Error(`the place kept for the saved plugins of ${step.file} is not the folder that was recorded`);
      if (stat(path.join(step.strip.keepAt, name))) throw new Error(`the place kept for the saved plugin ${name} is occupied`);
      fs.renameSync(path.join(step.backup, relative, name), path.join(step.strip.keepAt, name));
      // Said once a file is in it, so the notice never names an empty place.
      announce(step.strip.keepAt, step.file);
      continue;
    }
    // The storage is a folder this recovery made and recorded; one that was already there, or was replaced, is never used or removed.
    if (step.strip.aside === undefined) {
      if (stat(aside)) throw new Error(`the recovery location for the saved plugins of ${step.file} is occupied`);
      fs.mkdirSync(aside);
      step.strip.aside = node(aside);
      record();
    } else if (node(aside) !== step.strip.aside) throw new Error(`the recovery location for the saved plugins of ${step.file} is not the folder that was recorded`);
    if (stat(path.join(aside, name))) throw new Error(`the recovery location for the saved plugin ${name} is occupied`);
    fs.renameSync(place, path.join(aside, name));
  }
  // A restart that finds everything already moved still says where it went.
  if (step.strip.keepAt !== undefined) announceIfFilled(step.strip.keepAt, step.file);
  step.old = to;
  record();
}

// Takes the live folder of a step that contains plugin outputs away whole, by the identity Packdeck gave it, since the
// steps inside it were not undone one by one.
// Whether a live generated tree differs from the saved one only by plugins Packdeck itself published: a rebuild after the
// interruption changes those, and nothing else, so the rest of the two trees must be identical.
function onlyPublishedDiffers(step: Step, plugins: string, owns: ((folder: string, name: string, root: string) => boolean) | undefined): boolean {
  const relative = path.relative(step.file, plugins);
  if (!owns || step.old === ABSENT || relative.startsWith("..") || path.isAbsolute(relative) || !stat(step.backup)) return false;
  const where = relative.split(path.sep);
  const live = readTree(step.file);
  const saved = readTree(step.backup);
  // The saved tree stands in for what the set saved only once it matches the journal; otherwise the live tree is kept.
  if (treeDigest(saved) !== step.old) return false;
  const slots = subtree(live, where);
  if (!(slots instanceof Map)) return false;
  const names = [...slots.keys()].filter((name) => owns(path.join(step.file, relative, name), name, step.file));
  const without = (tree: Tree) => names.reduce((rest, name) => withReplacement(withReplacement(rest, [...where, name], ABSENT), ["published", `${name}.json`], ABSENT), tree);
  return treeDigest(without(live)) === treeDigest(without(saved));
}

function withholdWhole(step: Step, pending: Pending, record: () => void, plugins?: string, owns?: (folder: string, name: string, root: string) => boolean): void {
  checkWriteRoute(step.file);
  const now = writeDigest(step.file);
  if (now === ABSENT) return;
  const identity = node(step.file);
  // A new engine makes an empty folder where the set's tree was taken away; that placeholder is not the tree, and is not kept.
  if (step.phase === "restoring" && identity !== step.nextNode && identity !== step.oldNode && stat(step.file)?.isDirectory() && fs.readdirSync(step.file).length === 0) {
    fs.rmdirSync(step.file);
    return;
  }
  const earlier = step.old !== ABSENT && now === step.old && identity === step.oldNode;
  // Put back by an earlier run that stopped before the step was dropped: nothing is left to take away.
  if (earlier && !stat(step.backup)) return;
  if (!earlier && identity !== step.nextNode) throw new Error(`${step.file} changed outside Packdeck; its recovery copy was kept`);
  // Only a tree the set itself wrote is taken away: one whose bytes the set never produced holds something Packdeck did not
  // write, and is kept with the recovery copy rather than adopted and deleted. A tree of no tracked state falls back to identity.
  const known = [pending.tracked?.[step.file], pending.trackedBefore?.[step.file], ...(pending.trackedMid?.[step.file] ?? []), ...(pending.seen?.[step.file] ?? [])].filter((digest): digest is string => digest !== undefined);
  // A tree the set never produced is moved off the live path and kept beside it, never deleted with the set's own leftovers.
  const unknown = (step.phase === "restoring" ? now !== step.next && !known.includes(now) : !earlier && known.length > 0 && !known.includes(now)) && !(plugins !== undefined && onlyPublishedDiffers(step, plugins, owns));
  if (unknown && !step.kept) {
    step.kept = path.join(path.dirname(step.file), `.plugin-kept-${randomUUID()}`);
    pending.keptAside = [...(pending.keptAside ?? []), step.kept];
  }
  step.phase = "restoring";
  step.next = now;
  step.nextNode = identity;
  // An Undo's saved copy that goes back to History is the tree and folder checked here, before the move, so a stop after the
  // rename cannot lead History to follow whatever later occupies that path.
  if (step.returnTo !== undefined && !step.kept && !pending.returned?.some((item) => item.returnTo === step.returnTo)) (pending.returned ??= []).push({ returnTo: step.returnTo, file: step.file, to: now, node: identity });
  record();
  // An Undo that moved its saved tree into place gets it back where it came from, still the verified source for a retry.
  const retired = step.kept ?? step.returnTo ?? `${step.backup}.discard`;
  checkWriteRoute(retired);
  if (stat(retired)) throw new Error(`the recovery location for replacement ${step.file} is occupied`);
  fs.renameSync(step.file, retired);
}

// Said when something is set aside, so a recovery that then refuses still tells where the files are.
function announceKept(step: Step): void {
  if (step.kept) announce(step.kept, step.file);
}
// A place already in the notes waiting to be read is not said twice; one whose notice was read is said again by a later run that
// finds it still recorded, since that notice may have been lost with the process that said it.
function announce(place: string, near = place): void {
  const home = fs.realpathSync.native(path.dirname(path.resolve(near) === path.resolve(place) ? place : near));
  note(home, `Packdeck kept ${place}, which holds files it did not write, and left it alone.`);
}

// The yeses taken back that the record names, whether by the step that withdrew them or by a standalone withdrawal.
function withdrawnIds(pending: Pending): string[] | "all" {
  const ids = new Set<string>();
  for (const withdrawn of [pending.revoked?.ids, ...pending.steps.map((step) => step.withdrawn)]) {
    if (withdrawn === "all") return "all";
    for (const id of withdrawn ?? []) ids.add(id);
  }
  return [...ids];
}

// Removes only what the strip moved into the storage it recorded, then the storage itself if nothing else is in it; an entry or
// folder Packdeck cannot vouch for stays where it is.
function retireStrip(step: Step, pending: Pending, record: () => void): void {
  const aside = `${step.backup}.strip`;
  if (!step.strip || !step.strip.aside || !stat(aside)) return;
  if (node(aside) === step.strip.aside) {
    for (const name of step.strip.names) {
      if (step.strip.keep?.includes(name)) continue;
      const place = path.join(aside, name);
      const slot = step.strip.slots[name];
      // Only the folder and bytes that were recorded are removed; anything else that took the place of a moved plugin stays.
      if (slot && stat(place) && writeDigest(place) === slot.digest && node(place) === slot.node) removeTree(place, true);
    }
    if (fs.readdirSync(aside).length === 0) {
      fs.rmdirSync(aside);
      return;
    }
  }
  // What is left is not what was recorded, so it is Packdeck's to keep, not to delete. It sits inside the History copy, which
  // pruning and Undo remove whole, so it moves beside the live folder first.
  const place = path.join(path.dirname(step.file), `.plugin-kept-${randomUUID()}`);
  checkWriteRoute(place);
  pending.keptAside = [...(pending.keptAside ?? []), place];
  record();
  fs.renameSync(aside, place);
  announce(place, step.file);
}

function note(home: string, line: string): void {
  const waiting = recoveryNotes.get(home) ?? [];
  if (!waiting.includes(line)) recoveryNotes.set(home, [...waiting, line]);
}

export function noteKept(home: string, line: string): void {
  note(fs.realpathSync.native(home), line);
}

// Given the record of what a settings file holds, for a file that keeps what a stopped set wrote in it.
const bookKeepers = new Map<string, (book: FileJournal) => void>();
export function onChangedWhileWaiting(home: string, keep: (book: FileJournal) => void): void {
  bookKeepers.set(fs.realpathSync.native(home), keep);
}

// A file that waited in a closed folder and is no longer what the set wrote may hold someone's own work, so it stays, and so do
// the steps an earlier write of it would undo. Settings get back the record of what the set wrote in them, which is all that a
// switch or Restore needs to take that out, and their recovery copies go. Anything else is named with its recovery copies.
function leaveChanged(home: string, pending: Pending, step: Step, record: () => void): void {
  const unwritten = step.phase === "unwritten";
  const steps = pending.steps.filter((item) => item === step || (!unwritten && overlaps(item.file, step.file)));
  const written = pending.phase === "writing" && !unwritten ? stat(step.file) : undefined;
  const keep = step.book && written?.isFile() ? bookKeepers.get(home) : undefined;
  if (keep) {
    keep(step.book!);
    for (const item of steps) try { dispose(home, pending, item, "backup", record); } catch { /* named below */ }
    note(home, `Packdeck kept ${step.file}, which changed before Packdeck could put back what a stopped change wrote there. A switch or Restore takes out only what Packdeck wrote in it.`);
  }
  const copies = steps.map((item) => item.backupStage ? settingsStagePath(item.backupStage) || item.backup : item.backup).filter((copy) => stat(copy)).join(" and ");
  if (written && !keep) note(home, `Packdeck kept ${step.file}, which changed before Packdeck could put back what a stopped change wrote there${copies && `. What it held before that change is in ${copies}`}.`);
  else if (copies) note(home, `Packdeck kept ${copies}, which is no longer the recovery copy Packdeck made.`);
  pending.steps = pending.steps.filter((item) => !steps.includes(item));
  record();
}

// The places the record says were kept aside, said again by a run that did not move them: the first run's notice was lost with
// its process, or a stop fell after the move and before it was said, or no step is left to retry. A place that is not there
// yet, holds nothing, or cannot be looked at is not named, and never stops the recovery: only a place seen holding something is
// claimed as kept.
function announceRecorded(pending: Pending): void {
  for (const place of pending.keptAside ?? []) announceIfFilled(place);
}

function announceIfFilled(place: string, near = place): void {
  try {
    const found = stat(place);
    if (found && (!found.isDirectory() || fs.readdirSync(place).length > 0)) announce(place, near);
  } catch { /* not confirmed, so not named */ }
}

function finishSteps(home: string, pending: Pending, hold = false): boolean {
  // Before the steps: a copy left inside a folder the set made would make that folder read as changed by someone else.
  const stuck = removePrepared(home, pending);
  let withdrew: boolean;
  try {
    withdrew = finishEachStep(home, pending, hold);
  } catch (error) {
    // The copy may be why the step was refused, so both are said.
    if (stuck) throw new AggregateError([stuck.error, error], `${String(stuck.error)}; ${String(error)}`);
    throw error;
  }
  if (stuck) throw stuck.error;
  return withdrew;
}

// Undoes or cleans up after each step, the last one first. One in a folder that stopped opening waits for it, with every earlier
// step on the same place, and the others go on.
function finishEachStep(home: string, pending: Pending, hold: boolean): boolean {
  let withdrew = false;
  while (pending.steps.length > 0) {
    const step = pending.steps.at(-1)!;
    const historyCopy = (place: string) => /^plugin-history[\\/]set-[a-z0-9]+-[a-z0-9]+[\\/]before[\\/]generated$/.test(path.relative(home, place));
    const ordinary = /^\.plugin-backup-[0-9a-f-]{36}$/.test(path.basename(step.backup)) && [home, path.dirname(step.file)].some((root) => samePath(path.dirname(step.backup), root));
    if (!path.isAbsolute(step.file) || !(step.retain ? historyCopy(step.backup) : ordinary) || (step.returnTo !== undefined && !historyCopy(step.returnTo))) throw new Error("Packdeck cannot locate a pending plugin recovery copy");
    const record = () => save(home, pending);
    announceRecorded(pending);
    let waits: boolean;
    try {
      waits = mustWait(home, pending, step);
      if (!waits && finishStep(home, pending, step, hold, record)) withdrew = true;
    } catch (error) {
      waits = (Boolean(step.backupNode) && stepAway(home, step, pending.phase)) || isShut(home, step.file, error) || (pending.waited === true && couldNotCheck(error));
      // Only what Packdeck found changed is left; a disk that fails in Packdeck's own folder keeps the step for the next write.
      if (!waits && pending.waited && error instanceof ChangedOutside && !(error instanceof SettingsBackupChanged)) {
        leaveChanged(home, pending, step, record);
        continue;
      }
      if (!waits) throw error;
    }
    if (waits) wait(home, pending, { step });
    pending.steps.pop();
    record();
  }
  return withdrew;
}

function mustWait(home: string, pending: Pending, step: Step): boolean {
  if (stepAway(home, step, pending.phase)) return true;
  if (pending.phase !== "writing" || inside(home, step.file)) return false;
  const set = readWaiting(home).find((item) => sameSet(item, pending));
  return set !== undefined && [...set.steps.map((item) => item.file), ...set.prepared!.map((copy) => copy.path)].some((file) => overlaps(file, step.file));
}

// Returns whether yeses withdrawn since kept something from going back as it was saved.
function finishStep(home: string, pending: Pending, step: Step, hold: boolean, record: () => void): boolean {
  if (step.phase === "unwritten") {
    dispose(home, pending, step, "backup", record);
    return false;
  }
  const kept = hold ? refreshers.get(home) : undefined;
  const managed = kept?.managed;
  let withdrew = false;
  const holding = pending.phase === "writing" && kept !== undefined;
  // Whole-tree: a step on a folder that holds the generated plugins, which an earlier step of the set replaced as one tree.
  const wholeTree = holding && inside(step.file, kept!.plugins);
  // Nested: a step inside a folder an earlier step of this set replaced whole; that step takes the folder away as one tree.
  const nested = holding && pending.steps.slice(0, -1).some((earlier) => inside(earlier.file, step.file) && inside(earlier.file, kept!.plugins));
  if (pending.phase === "writing" && step.withdrawn) {
    restoreLedger(step, record);
    // Durable with the step still listed, so the plugins it put back are rebuilt even if this run stops here.
    pending.refresh = true;
    record();
    withdrew = true;
  } else if (nested) {
    pending.refresh = true;
    record();
    withdrew = true;
  } else if (wholeTree) {
    pending.refresh = true;
    record();
    withholdWhole(step, pending, record, kept!.plugins, kept!.owns);
    announceKept(step);
    // Once an earlier run put the copy back, there is nothing left to strip and the step only needs its cleanup.
    if (step.old !== ABSENT && stat(step.backup)) stripSavedPlugins(step, kept!.plugins, pending, kept!.owns, kept!.unsafe, record);
    restore(step, record);
    if (step.strip && !pending.rebound?.some((item) => item.file === step.file)) (pending.rebound ??= []).push({ file: step.file, from: step.strip.from, base: step.strip.to });
    withdrew = true;
  } else if (holding && managed && !step.retain && managed(step.file)) {
    // A plugin output is not put back while a yes has been withdrawn since it was written: it stays off the live path
    // until the rebuild, which the record keeps owed, makes the plugin from the yeses that stand.
    if (!pending.withheld?.includes(step.file) || !pending.refresh) {
      pending.withheld = [...new Set([...(pending.withheld ?? []), step.file])];
      pending.refresh = true;
      record();
    }
    withholdStep(step, record);
    // History expects this folder as it stood before the set; the rebuild that fills the slot again moves that to what it wrote.
    if (!pending.rebound?.some((item) => item.file === step.file)) (pending.rebound ??= []).push({ file: step.file, from: step.old });
    // Taking a plugin off its path is recovery's own change to the folder that holds it, a state the whole-tree step may then find.
    for (const root of Object.keys(pending.tracked ?? {})) if (inside(root, step.file)) pending.seen = { ...pending.seen, [root]: [...new Set([...(pending.seen?.[root] ?? []), writeDigest(root)])] };
    record();
    withdrew = true;
  } else if (pending.phase === "writing") restore(step, record);
  if (!(pending.phase === "committed" && step.retain)) dispose(home, pending, step, "backup", record);
  if (step.phase === "restoring" && !step.kept) dispose(home, pending, step, "discard", record);
  retireStrip(step, pending, record);
  // A settings file goes back by moving its recovery copy there, so that copy is then what an earlier write of the file left.
  const earlier = pending.phase === "writing" && step.backupNode ? pending.steps.slice(0, -1).findLast((item) => samePath(item.file, step.file)) : undefined;
  if (earlier?.publishedNode && sameSavedFile(step.backupNode, fileNode(step.file))) earlier.publishedNode = step.backupNode;
  return withdrew;
}

// Takes the recorded withdrawal out of this home's live ledger before anything is rebuilt from it, from one checked read,
// replacing the file only while it still holds those bytes. Taking out what is already gone changes nothing, so a restart
// repeats it safely. A ledger that is not a plain list of yeses, another place, or a change underneath throws, which keeps
// the withdrawal and the rebuild owed.
function applyRevoked(home: string, pending: Pending): void {
  const revoked = pending.revoked;
  if (!revoked) return;
  if (path.resolve(revoked.file) !== path.join(home, "approvals.json")) throw new Error(`the recorded withdrawal names ${revoked.file}, which is not this home's yes record`);
  checkWriteRoute(revoked.file);
  const info = stat(revoked.file);
  if (!info) return;
  if (!info.isFile()) throw new Error(`${revoked.file} is not a plain file; the recorded withdrawal was kept`);
  const bytes = fs.readFileSync(revoked.file);
  const { doc, approvals } = parseLedger(bytes, "the yes record", revoked.file);
  const kept = revoked.ids === "all" ? [] : approvals.filter((approval) => !(revoked.ids as string[]).includes(approval.id));
  if (kept.length === approvals.length) return;
  replaceLedger(revoked.file, bytes, info.mode, JSON.stringify({ ...doc, approvals: kept }, null, 2) + "\n");
}

// History keeps the end state of each set; the tree recovery put back and rebuilt is that state again, so the entry follows it.
// Only a tree whose end state was recorded after the rebuild, from the digest the verified saved copy had, is rebound.
function rebindHistory(home: string, pending: Pending): void {
  for (const item of pending.returned ?? []) {
    const set = path.basename(path.dirname(path.dirname(item.returnTo)));
    if (writeDigest(item.returnTo) === item.to && node(item.returnTo) === item.node) returned?.(home, set, item.file, item.to);
  }
  for (const item of pending.rebound ?? []) {
    if (item.to === undefined || item.to === item.from) continue;
    try {
      if (writeDigest(item.file) !== item.to) continue;
    } catch (error) {
      // Undo of that set then refuses, as after any change Packdeck could not follow.
      if (isShut(home, item.file, error)) continue;
      throw error;
    }
    rebound?.(home, item.file, item.from, item.to);
  }
}

// A rollback that finished a write whose yeses were withdrawn leaves the record in place until the plugins it put back
// have been rebuilt from the yeses that stand, inside the same kind of recorded write, so a stop or refusal before then
// is retried by the next write instead of being lost. Returns whether that rebuild ran.
export function recoverPluginWrites(home: string): boolean {
  home = fs.realpathSync.native(home);
  unrestored.delete(home);
  const rebuilt = finishPending(home);
  const more = finishWaiting(home);
  for (const entry of fs.readdirSync(home, { withFileTypes: true })) {
    const kept = recoverSettingsCopy(home, entry, true);
    if (kept) note(home, kept);
  }
  const files = filesLeftWritten(home);
  if (files.length > 0) unrestored.set(home, files);
  return rebuilt || more;
}

const stepsLeftWritten = (home: string, which: (set: Pending, step: Step) => boolean = () => true): Step[] =>
  readWaiting(home).filter((set) => set.phase === "writing").flatMap((set) => set.steps.filter((step) => step && typeof step === "object" && step.phase !== "unwritten" && typeof step.file === "string" && which(set, step)));

const filesLeftWritten = (home: string, which: (set: Pending, step: Step) => boolean = () => true): string[] =>
  [...new Set(stepsLeftWritten(home, which).map((step) => step.file))];

// Goes on with each set that waits for a folder, as far as its folders open again. Each goes through the pending record, so a stop
// on the way is recovered like any other. A folder that still does not open changes nothing.
function finishWaiting(home: string): boolean {
  let rebuilt = false;
  for (const { id, phase } of readWaiting(home).toReversed()) {
    const sets = readWaiting(home);
    const set = sets.find((item) => sameSet(item, { version: 1, id, phase, steps: [] }))!;
    const checked = new Map<string, boolean>();
    const canRecover = (file: string) => {
      const folder = path.dirname(file);
      const known = checked.get(folder);
      if (known !== undefined) return known;
      const open = opens(folder);
      checked.set(folder, open);
      return open;
    };
    const copies = set.prepared!.filter((copy) => canRecover(copy.path) && !preparedAway(home, copy));
    const still = set.prepared!.filter((copy) => !copies.includes(copy)).map((copy) => copy.path);
    const steps = set.steps.toReversed().filter((step) => {
      if (canRecover(step.file) && !stepAway(home, step, phase) && !still.some((file) => overlaps(file, step.file))) return true;
      still.push(step.file);
      return false;
    }).reverse();
    if (steps.length + copies.length === 0) continue;
    const managed = refreshers.get(home)?.managed;
    save(home, { version: 1, id, phase, waited: true, steps, prepared: copies, ...(set.refresh && managed && steps.some((step) => managed(step.file)) ? { refresh: true as const } : {}) });
    set.steps = set.steps.filter((step) => !steps.includes(step));
    set.prepared = set.prepared!.filter((copy) => !copies.includes(copy));
    saveWaiting(home, sets);
    rebuilt = finishPending(home) || rebuilt;
  }
  return rebuilt;
}

function finishPending(home: string): boolean {
  const file = pendingPath(home);
  const info = stat(file);
  if (!info) return false;
  checkWriteRoute(file);
  assertCommandsStopped(home);
  if (!info.isFile()) throw new Error("the pending plugin write record is not a plain file");
  const pending = JSON.parse(fs.readFileSync(file, "utf8")) as Pending;
  if (pending.version !== 1 || !["writing", "committed"].includes(pending.phase) || !Array.isArray(pending.steps)) throw new Error("Packdeck cannot read its pending plugin writes");
  followDevice(home, pending);
  // A stop between the two records leaves what moved from one to the other in both.
  const waiting = readWaiting(home);
  const twin = waiting.find((set) => sameSet(set, pending));
  if (twin) {
    twin.steps = twin.steps.filter((step) => !pending.steps.some((item) => item.backup === step.backup));
    twin.prepared = twin.prepared!.filter((copy) => !pending.prepared?.some((item) => item.path === copy.path) && !pending.steps.some((item) => item.backup === copy.path));
    saveWaiting(home, waiting);
  }
  announceRecorded(pending);
  finishSteps(home, pending, refreshers.has(home) && (pending.refresh === true || pending.steps.some((step) => step.withdrawn !== undefined)));
  const refresh = pending.refresh ? refreshers.get(home)?.refresh : undefined;
  if (!refresh) {
    rebindHistory(home, pending);
    fs.unlinkSync(file);
    return false;
  }
  // What the rebuild writes from here on is new, so none of it waited.
  delete pending.waited;
  pending.phase = "writing";
  save(home, pending);
  applyRevoked(home, pending);
  const afterCommit = new Map<string, () => void>();
  // The put-back tree is the checked starting point of the rebuild only while it is exactly the saved copy less the stripped
  // plugins; any other state, or one that cannot be read, is not adopted, so History is not rebound to it. This is read before
  // the transaction is active, so a refusal here cannot leave a stale one behind.
  const seeded = new Map<string, Tree>();
  for (const item of pending.rebound ?? []) {
    if (item.base === undefined) continue;
    try {
      const tree = readTree(item.file);
      if (treeDigest(tree) === item.base) seeded.set(path.resolve(item.file), tree);
      else delete item.base;
    } catch { delete item.base; }
  }
  current = { home, pending, expected: seeded, afterCommit, recovering: true };
  let notes: string[] = [];
  try {
    notes = refresh(pending.withheld ?? []);
    for (const item of pending.rebound ?? []) {
      const tree = item.base === undefined ? undefined : current.expected.get(path.resolve(item.file));
      if (tree !== undefined) item.to = treeDigest(tree);
    }
    // The flag stays on the record a rollback would save until the committed one is durable.
    const { refresh: _owed, withheld: _held, revoked: _revoked, ...done } = pending;
    save(home, { ...done, phase: "committed" });
    delete pending.refresh;
    delete pending.withheld;
    delete pending.revoked;
  } catch (error) {
    current = undefined;
    try {
      // The rebuild stays owed: a refused rebuild or commit puts none of the outputs it touched back on a live path.
      finishSteps(home, pending, refreshers.has(home));
    } catch (recovery) {
      throw new AggregateError([error, recovery], `${String(error)}; plugin recovery is pending: ${String(recovery)}`);
    }
    throw error;
  } finally {
    current = undefined;
  }
  pending.phase = "committed";
  finishSteps(home, pending);
  rebindHistory(home, pending);
  fs.unlinkSync(file);
  try {
    for (const run of afterCommit.values()) run();
  } catch (error) {
    notes.push(`Packdeck could not finish a native step after rebuilding plugins: ${String(error)}`);
  }
  // Said only once recovery has finished, so a refused or interrupted one never reports itself as done.
  if (notes.length > 0) recoveryNotes.set(home, [...(recoveryNotes.get(home) ?? []), ...notes]);
  return true;
}

// The caller holds the library write lock for the entire transaction and recovery.
export function withPluginWrites<T>(home: string, action: () => T, expected: Iterable<readonly [string, string]> = [], nativeFailure?: (error: unknown) => void, beforeCommit?: () => void): T {
  if (current) throw new Error("a plugin write is already active");
  home = fs.realpathSync.native(home);
  recoverPluginWrites(home);
  const id = randomUUID();
  const pending: Pending = { version: 1, id, phase: "writing", steps: [] };
  const trees = new Map<string, Tree>();
  for (const [file, hash] of expected) trees.set(path.resolve(file), checkedTree(file, hash));
  const afterCommit = new Map<string, () => void>();
  pending.tracked = Object.fromEntries([...trees].map(([file, tree]) => [file, treeDigest(tree)]));
  pending.seen = Object.fromEntries(Object.entries(pending.tracked).map(([file, digest]) => [file, [digest]]));
  current = { home, pending, expected: trees, afterCommit };
  let result: T;
  try {
    result = action();
    save(home, { ...pending, phase: "committed" }, beforeCommit);
  } catch (error) {
    // What recovery itself writes, such as the record of an edited file that waited, is no part of the set it undoes.
    current = undefined;
    try {
      recoverPluginWrites(home);
    } catch (recovery) {
      throw new AggregateError([error, recovery], `${String(error)}; plugin recovery is pending: ${String(recovery)}`);
    }
    const left = filesLeftWritten(home, (set) => set.id === id);
    if (left.length > 0 && error instanceof Error) error.message += `. Still as this change wrote it: ${left.join(", ")}. Packdeck puts it back at your next change or Restore once it can open and change it`;
    throw error;
  } finally {
    current = undefined;
  }
  try { recoverPluginWrites(home); } catch { /* The next locked write finishes cleanup; the change was committed. */ }
  try {
    for (const run of afterCommit.values()) run();
  } catch (error) {
    nativeFailure?.(error);
  }
  return result;
}
