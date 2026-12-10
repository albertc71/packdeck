import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { assertCommandsStopped } from "./command-records.ts";
import { removeTree } from "./remove-tree.ts";

const ABSENT = "-";

function stat(file: string): fs.Stats | undefined {
  return fs.lstatSync(file, { throwIfNoEntry: false });
}

export function writeDigest(file: string): string {
  const info = stat(file);
  if (!info) return ABSENT;
  const hash = createHash("sha256");
  if (info.isSymbolicLink()) return `l:${hash.update(fs.readlinkSync(file)).digest("hex")}`;
  if (info.isFile()) return `f:${hash.update(fs.readFileSync(file)).digest("hex")}`;
  if (!info.isDirectory()) throw new Error(`Packdeck cannot verify the file type at ${file}`);
  for (const name of fs.readdirSync(file).sort()) hash.update(`${name}\0${writeDigest(path.join(file, name))}\0`);
  return `d:${hash.digest("hex")}`;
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

type Step = { file: string; old: string; next: string; backup: string; parked: boolean; oldNode: string | null; nextNode: string | null; phase: "prepared" | "applied" | "restoring"; retain?: true; returnTo?: string };

function node(file: string): string | null {
  const info = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
  if (!info || info.isFile() || info.ino === 0n) return null;
  return `${info.dev}:${info.ino}:${info.birthtimeNs}`;
}
type Pending = { version: 1; phase: "writing" | "committed"; steps: Step[] };
const pendingPath = (home: string) => path.join(home, ".plugin-write.json");
export const pluginRecoveryPending = (home: string) => stat(pendingPath(home)) !== undefined;

let current: { home: string; pending: Pending; expected: Map<string, string> } | undefined;
export const pluginWriteActive = () => current !== undefined;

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
export function replacePluginPath(file: string, source?: string, options: { expected?: string; retain?: string; returnSource?: boolean } = {}): void {
  if (!current) {
    if (source === undefined) removeTree(file, true);
    else fs.renameSync(source, file);
    return;
  }
  file = path.resolve(file);
  checkWriteRoute(file);
  if (source !== undefined) checkWriteRoute(source);
  const old = writeDigest(file);
  const expected = options.expected ?? current.expected.get(file);
  if (expected !== undefined && old !== expected) throw new Error(`${file} no longer matches the checked contents`);
  const next = source === undefined ? ABSENT : writeDigest(source);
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
  if (current.expected.has(file)) current.expected.set(file, next);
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
  const sameBackup = old !== ABSENT && writeDigest(backup) === old && (!parked || savedNode === step.oldNode);
  if (now === old && (identity === step.oldNode || (!parked && savedNode === null))) return;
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

export function recoverPluginWrites(home: string): void {
  home = fs.realpathSync.native(home);
  const file = pendingPath(home);
  const info = stat(file);
  if (!info) return;
  checkWriteRoute(file);
  assertCommandsStopped(home);
  if (!info.isFile()) throw new Error("the pending plugin write record is not a plain file");
  const pending = JSON.parse(fs.readFileSync(file, "utf8")) as Pending;
  if (pending.version !== 1 || !["writing", "committed"].includes(pending.phase) || !Array.isArray(pending.steps)) throw new Error("Packdeck cannot read its pending plugin writes");
  while (pending.steps.length > 0) {
    const step = pending.steps.at(-1)!;
    const historyCopy = (place: string) => /^plugin-history[\\/]set-[a-z0-9]+-[a-z0-9]+[\\/]before[\\/]generated$/.test(path.relative(home, place));
    const ordinary = /^\.plugin-backup-[0-9a-f-]{36}$/.test(path.basename(step.backup)) && [home, path.dirname(step.file)].some((root) => samePath(path.dirname(step.backup), root));
    if (!path.isAbsolute(step.file) || !(step.retain ? historyCopy(step.backup) : ordinary) || (step.returnTo !== undefined && !historyCopy(step.returnTo))) throw new Error("Packdeck cannot locate a pending plugin recovery copy");
    if (pending.phase === "writing") restore(step, () => save(home, pending));
    checkWriteRoute(step.backup);
    const backup = writeDigest(step.backup);
    if (backup !== ABSENT && !(pending.phase === "committed" && step.retain)) {
      if (backup !== step.old) throw new Error(`the recovery copy for ${step.file} changed outside Packdeck`);
      removeTree(step.backup, true);
    }
    const discard = `${step.backup}.discard`;
    if (stat(discard)) {
      if (step.phase !== "restoring" || node(discard) !== step.nextNode) throw new Error(`Packdeck cannot verify the retired replacement for ${step.file}`);
      removeTree(discard, true);
    }
    pending.steps.pop();
    save(home, pending);
  }
  fs.unlinkSync(file);
}

// The caller holds the library write lock for the entire transaction and recovery.
export function withPluginWrites<T>(home: string, action: () => T, expected: Iterable<readonly [string, string]> = []): T {
  if (current) throw new Error("a plugin write is already active");
  home = fs.realpathSync.native(home);
  recoverPluginWrites(home);
  const pending: Pending = { version: 1, phase: "writing", steps: [] };
  current = { home, pending, expected: new Map([...expected].map(([file, hash]) => [path.resolve(file), hash])) };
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
  return result;
}
