import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { assertCommandsStopped } from "./command-records.ts";
import { removeTree } from "./remove-tree.ts";

const ABSENT = "-";

function stat(file: string): fs.Stats | undefined {
  return fs.lstatSync(file, { throwIfNoEntry: false });
}

type Tree = string | Map<string, Tree>;

function readTree(file: string): Tree {
  const info = stat(file);
  if (!info) return ABSENT;
  const hash = createHash("sha256");
  if (info.isSymbolicLink()) return `l:${hash.update(fs.readlinkSync(file)).digest("hex")}`;
  if (info.isFile()) return `f:${hash.update(fs.readFileSync(file)).digest("hex")}`;
  if (!info.isDirectory()) throw new Error(`Packdeck cannot verify the file type at ${file}`);
  return new Map(fs.readdirSync(file).map((name) => [name, readTree(path.join(file, name))]));
}

function treeDigest(tree: Tree): string {
  if (typeof tree === "string") return tree;
  const hash = createHash("sha256");
  for (const name of [...tree.keys()].sort()) hash.update(`${name}\0${treeDigest(tree.get(name)!)}\0`);
  return `d:${hash.digest("hex")}`;
}

export function writeDigest(file: string): string {
  return treeDigest(readTree(file));
}

function samePath(a: string, b: string): boolean {
  return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

export function checkWriteRoute(file: string): void {
  for (let parent = path.dirname(path.resolve(file)); ; parent = path.dirname(parent)) {
    const info = stat(parent);
    if (!info) continue;
    if (info.isDirectory() && !info.isSymbolicLink() && samePath(fs.realpathSync.native(parent), parent)) return;
    throw new Error(`${file} is not reached through a plain directory`);
  }
}

type Step = { file: string; old: string; next: string; backup: string; parked: boolean; oldNode: string | null; nextNode: string | null; phase: "prepared" | "applied" | "restoring"; retain?: true; withdrawn?: string[] | "all"; returnTo?: string; disposing?: Partial<Record<"backup" | "discard", string>> };

function node(file: string): string | null {
  const info = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
  if (!info || info.isFile() || info.ino === 0n) return null;
  return `${info.dev}:${info.ino}:${info.birthtimeNs}`;
}
type Pending = { version: 1; phase: "writing" | "committed"; steps: Step[] };
const pendingPath = (home: string) => path.join(home, ".plugin-write.json");
export const pluginRecoveryPending = (home: string) => stat(pendingPath(home)) !== undefined;

let current: { home: string; pending: Pending; expected: Map<string, Tree>; afterCommit: Map<string, () => void> } | undefined;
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

// History takes its ending state from the initial tree plus the replacements we made, not a rescan of the live files.
export function pluginExpectedDigest(file: string): string {
  const tree = current?.expected.get(path.resolve(file));
  if (tree === undefined) throw new Error(`Packdeck did not track ${file} in this set`);
  return treeDigest(tree);
}

function save(home: string, pending: Pending): void {
  const file = pendingPath(home);
  checkWriteRoute(file);
  const temporary = path.join(home, `.plugin-write-${randomUUID()}.tmp`);
  try {
    fs.writeFileSync(temporary, JSON.stringify(pending), { flag: "wx", mode: 0o600, flush: true });
    fs.renameSync(temporary, file);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

function backupOf(home: string, file: string): string {
  const inside = path.relative(home, file);
  const base = !inside.startsWith(`..${path.sep}`) && !path.isAbsolute(inside) ? home : path.dirname(file);
  return path.join(base, `.plugin-backup-${randomUUID()}`);
}

// The intent is durable before the destination can change. Directories are parked by rename, so losing the process
// between its two renames doesn't lose the original tree, including the identities in its ownership records.
export function replacePluginPath(file: string, source?: string, options: { expected?: string; retain?: string; returnSource?: boolean; confirm?: () => void } = {}): void {
  if (!current) {
    options.confirm?.();
    if (source === undefined) removeTree(file, true);
    else fs.renameSync(source, file);
    return;
  }
  file = path.resolve(file);
  checkWriteRoute(file);
  if (source !== undefined) checkWriteRoute(source);
  const old = writeDigest(file);
  if (options.expected !== undefined && old !== options.expected) throw new Error(`${file} no longer matches the checked contents`);
  const replacement = source === undefined ? ABSENT : readTree(source);
  const next = treeDigest(replacement);
  const trackedSource = source === undefined ? undefined : current.expected.get(path.resolve(source));
  if (trackedSource !== undefined && treeDigest(trackedSource) !== next) throw new Error(`${source} no longer matches the checked contents`);
  const updates = new Map<string, Tree>();
  for (const [root, tree] of current.expected) {
    const parts = childrenOf(root, file);
    if (parts !== null) {
      if (treeDigest(subtree(tree, parts)) !== old) throw new Error(`${file} no longer matches the checked contents`);
      updates.set(root, withReplacement(tree, parts, replacement));
    } else {
      const below = childrenOf(file, root);
      if (below !== null) updates.set(root, subtree(replacement, below));
    }
  }
  if (source !== undefined && next === ABSENT) throw new Error(`the replacement for ${file} is missing`);
  if (old === next && (source === undefined || old.startsWith("f:"))) {
    if (source !== undefined) fs.unlinkSync(source);
    return;
  }
  const parked = old !== ABSENT && !(old.startsWith("f:") && next.startsWith("f:"));
  const backup = options.retain ?? backupOf(current.home, file);
  checkWriteRoute(backup);
  if (stat(backup)) throw new Error(`the recovery location for ${file} is occupied`);
  const oldNode = node(file);
  const nextNode = source === undefined ? null : node(source);
  if (old !== ABSENT && !parked) {
    fs.copyFileSync(file, backup, fs.constants.COPYFILE_EXCL);
    if (writeDigest(backup) !== old) {
      fs.unlinkSync(backup);
      throw new Error(`${file} changed while Packdeck prepared its recovery copy`);
    }
  }
  const step: Step = { file, old, next, backup, parked, oldNode, nextNode, phase: "prepared", ...(options.retain ? { retain: true as const } : {}), ...(options.returnSource ? { returnTo: source } : {}) };
  current.pending.steps.push(step);
  save(current.home, current.pending);
  checkWriteRoute(file);
  options.confirm?.();
  if (writeDigest(file) !== old || node(file) !== oldNode || (source !== undefined && (writeDigest(source) !== next || node(source) !== nextNode))) {
    current.pending.steps.pop();
    save(current.home, current.pending);
    if (old !== ABSENT && !parked) removeTree(backup);
    throw new Error(`${file} or its replacement changed before it could be written`);
  }
  if (parked) fs.renameSync(file, backup);
  if (source !== undefined) fs.renameSync(source, file);
  step.phase = "applied";
  save(current.home, current.pending);
  for (const [root, tree] of updates) current.expected.set(root, tree);
}

type Ledger = { version?: number; approvals?: { id: string }[] };

function readLedger(file: string): Ledger | null {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")) as Ledger;
  } catch {
    return null;
  }
}

// Ledger text that is readable and has a list of yeses, or a refusal naming what could not be verified.
function checkedLedger(file: string, what: string): { id: string }[] {
  const read = readLedger(file);
  if (!read || !Array.isArray(read.approvals)) throw new Error(`${what} ${file} cannot be read as a list of yeses; it and the recovery copy were kept`);
  return read.approvals;
}

// An explicit withdrawal of yeses outside the interrupted write that left recovery pending, recorded before the ledger
// is changed so that a stop in between cannot let recovery mistake the withdrawal for the write's own change. Recovery
// then leaves the ledger without these yeses, even when its bytes match what the interrupted write left, so a yes taken
// back never returns without a new one; the write's other yeses are still put back. Returns whether a pending yes was
// withdrawn: "all" withdraws every yes, a list only those ids.
export function releasePluginRecovery(home: string, file: string, ids: string[] | "all"): boolean {
  if (current) return false;
  home = fs.realpathSync.native(home);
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
    const held = new Set((readLedger(step.backup)?.approvals ?? []).map((approval) => approval.id));
    const wanted = ids === "all" ? "all" : ids.filter((id) => held.has(id));
    if (wanted !== "all" && wanted.length === 0) continue;
    step.withdrawn = wanted === "all" || step.withdrawn === "all" ? "all" : [...new Set([...(step.withdrawn ?? []), ...wanted])];
    marked = true;
  }
  if (marked) save(home, pending);
  return marked;
}

// Finishes the interrupted write's ledger with the yeses withdrawn since taken out, whether or not the ledger already
// shows it: every yes still standing or saved, less those withdrawn; none at all after Restore. The recovery copy and the
// ledger are both checked first, and neither is touched when one cannot be verified.
function restoreLedger(step: Step): void {
  checkWriteRoute(step.file);
  checkWriteRoute(step.backup);
  if (step.old !== ABSENT && writeDigest(step.backup) !== step.old) throw new Error(`the recovery copy for ${step.file} is missing or changed; it and the ledger were kept`);
  const info = stat(step.file);
  if (info && !info.isFile()) throw new Error(`${step.file} is not a plain file; it and the recovery copy were kept`);
  const live = info ? checkedLedger(step.file, "the yes record") : [];
  const withdrawn = new Set(step.withdrawn === "all" ? [] : step.withdrawn ?? []);
  const saved = (step.old === ABSENT ? [] : checkedLedger(step.backup, "the recovery copy")).filter((approval) => !live.some((item) => item.id === approval.id));
  const result = step.withdrawn === "all" ? [] : [...saved, ...live].filter((approval) => !withdrawn.has(approval.id));
  const staged = `${step.file}.${randomUUID()}.merge`;
  fs.writeFileSync(staged, JSON.stringify({ version: 1, approvals: result }, null, 2) + "\n", { flag: "wx" });
  fs.renameSync(staged, step.file);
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
  const staging = fs.mkdtempSync(path.join(parent, ".packdeck-directory-"));
  try {
    replacePluginPath(directory, staging, { expected: ABSENT });
  } finally {
    removeTree(staging, true);
  }
}

function restore(step: Step, record: () => void): void {
  const { file, old, next, backup, parked } = step;
  checkWriteRoute(file);
  checkWriteRoute(backup);
  const now = writeDigest(file);
  const identity = node(file);
  const savedNode = node(backup);
  if (now === old && (identity === step.oldNode || (!parked && savedNode === null))) return;
  const sameBackup = old !== ABSENT && writeDigest(backup) === old && (!parked || savedNode === step.oldNode);
  const inTransit = now === ABSENT && parked && sameBackup && step.phase !== "applied";
  if ((now !== next || identity !== step.nextNode) && !inTransit) throw new Error(`${file} changed outside Packdeck; its recovery copy was kept`);
  if (old !== ABSENT && !sameBackup) throw new Error(`the recovery copy for ${file} is missing or changed`);
  step.phase = "restoring";
  record();
  // Retire a new directory whole before restoring its predecessor. A recursive removal may fail part way through.
  if (now !== ABSENT && (parked || old === ABSENT)) {
    const retired = step.returnTo ?? `${backup}.discard`;
    checkWriteRoute(retired);
    if (stat(retired)) throw new Error(`the recovery location for replacement ${file} is occupied`);
    fs.renameSync(file, retired);
  }
  if (old !== ABSENT) fs.renameSync(backup, file);
}

function dispose(step: Step, kind: "backup" | "discard", record: () => void): void {
  const place = kind === "backup" ? step.backup : `${step.backup}.discard`;
  if (!stat(place)) return;
  checkWriteRoute(place);
  const identity = node(place);
  const checked = step.disposing?.[kind];
  const expected = kind === "backup" ? step.old : step.next;
  const expectedNode = kind === "backup" ? step.oldNode : step.nextNode;
  if (checked !== undefined ? identity !== checked : writeDigest(place) !== expected || identity !== expectedNode) {
    throw new Error(`Packdeck cannot verify the retired ${kind} for ${step.file}`);
  }
  // Once recursive deletion starts, only the root's identity can still be checked on a retry.
  if (checked === undefined && identity !== null && stat(place)?.isDirectory()) {
    (step.disposing ??= {})[kind] = identity;
    record();
  }
  removeTree(place, true);
}

// Returns whether recovery finished a write whose yeses were withdrawn meanwhile, so the plugins it put back are brought
// in line with the yeses that stand.
export function recoverPluginWrites(home: string): boolean {
  home = fs.realpathSync.native(home);
  const file = pendingPath(home);
  const info = stat(file);
  if (!info) return false;
  checkWriteRoute(file);
  assertCommandsStopped(home);
  if (!info.isFile()) throw new Error("the pending plugin write record is not a plain file");
  const pending = JSON.parse(fs.readFileSync(file, "utf8")) as Pending;
  if (pending.version !== 1 || !["writing", "committed"].includes(pending.phase) || !Array.isArray(pending.steps)) throw new Error("Packdeck cannot read its pending plugin writes");
  let withdrew = false;
  while (pending.steps.length > 0) {
    const step = pending.steps.at(-1)!;
    const historyCopy = (place: string) => /^plugin-history[\\/]set-[a-z0-9]+-[a-z0-9]+[\\/]before[\\/]generated$/.test(path.relative(home, place));
    const ordinary = /^\.plugin-backup-[0-9a-f-]{36}$/.test(path.basename(step.backup)) && [home, path.dirname(step.file)].some((root) => samePath(path.dirname(step.backup), root));
    if (!path.isAbsolute(step.file) || !(step.retain ? historyCopy(step.backup) : ordinary) || (step.returnTo !== undefined && !historyCopy(step.returnTo))) throw new Error("Packdeck cannot locate a pending plugin recovery copy");
    const record = () => save(home, pending);
    if (pending.phase === "writing" && step.withdrawn) {
      restoreLedger(step);
      withdrew = true;
    } else if (pending.phase === "writing") restore(step, record);
    if (!(pending.phase === "committed" && step.retain)) dispose(step, "backup", record);
    if (step.phase === "restoring") dispose(step, "discard", record);
    pending.steps.pop();
    save(home, pending);
  }
  fs.unlinkSync(file);
  return withdrew;
}

// The caller holds the library write lock for the entire transaction and recovery.
export function withPluginWrites<T>(home: string, action: () => T, expected: Iterable<readonly [string, string]> = [], nativeFailure?: (error: unknown) => void): T {
  if (current) throw new Error("a plugin write is already active");
  home = fs.realpathSync.native(home);
  recoverPluginWrites(home);
  const pending: Pending = { version: 1, phase: "writing", steps: [] };
  const trees = new Map<string, Tree>();
  for (const [file, hash] of expected) trees.set(path.resolve(file), checkedTree(file, hash));
  const afterCommit = new Map<string, () => void>();
  current = { home, pending, expected: trees, afterCommit };
  let result: T;
  try {
    result = action();
    save(home, { ...pending, phase: "committed" });
  } catch (error) {
    try {
      recoverPluginWrites(home);
    } catch (recovery) {
      throw new AggregateError([error, recovery], `${String(error)}; plugin recovery is pending: ${String(recovery)}`);
    }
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
