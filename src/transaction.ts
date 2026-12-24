import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { removeTree } from "./remove-tree.ts";
import { checkWriteRoute, heldFile, preparePluginCopy, recoverPluginWrites, replacePluginPath, pluginWriteActive } from "./plugin-writes.ts";

// The lock is named within the Packdeck folder, never by its full path: a refused AI request prints this message as
// it stands, and requests never carry the person's own folders.
function busy(): never {
  throw new Error("Packdeck is writing this library; try again. If no Packdeck process is running, inspect .write-lock in the Packdeck folder");
}

// How many writes this process is running. A lock this process owns while it runs none is one a finished write
// could not release, so the next write retires it as it would a dead process's.
let held = 0;

function alive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

// How long a writer waits for another live process to release .write-lock before refusing as busy.
export const LOCK_WAIT_MS = 2_000;
const LOCK_POLL_MS = 25;
const lockSleep = new Int32Array(new SharedArrayBuffer(4));
const BUSY = Symbol("busy");
const SELF_BUSY = Symbol("self-busy");

function sleepSync(ms: number): void {
  if (ms > 0) Atomics.wait(lockSleep, 0, 0, ms);
}

// Returns whether the retired lock's folder was left behind, or a contention sentinel when another live writer holds it.
function recoverDeadWriter(home: string, lock: string): boolean | typeof BUSY | typeof SELF_BUSY {
  const claim = path.join(lock, "recovery");
  let fd: number;
  try {
    fd = fs.openSync(claim, "wx");
  } catch {
    return BUSY;
  }
  let moved = false;
  let closed = false;
  // Closing the claim and removing it are separate steps: neither may stop the other or replace why recovery
  // stopped. A claim that cannot be closed is still tried, since Windows cannot move a folder with a file open in it.
  const close = () => {
    if (closed) return;
    closed = true;
    try { fs.closeSync(fd); } catch { /* the move or the claim's removal below reports what it stops */ }
  };
  try {
    let raw: string;
    try {
      raw = fs.readFileSync(path.join(lock, "owner.json"), "utf8");
    } catch (error) {
      // A holder that releases .write-lock after the claim opens vanishes before owner.json is read;
      // treat ENOENT as BUSY so polling retries (and a truly broken lock still refuses as busy at the deadline).
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return BUSY;
      throw error;
    }
    const owner = JSON.parse(raw) as { pid: number };
    if (!Number.isSafeInteger(owner.pid) || owner.pid <= 0) return BUSY;
    if (owner.pid === process.pid && held > 0) return SELF_BUSY;
    if (owner.pid !== process.pid && alive(owner.pid)) return BUSY;
    const retired = path.join(home, `.retired-lock-${randomUUID()}`);
    close();
    try {
      fs.renameSync(lock, retired);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return BUSY;
      throw error;
    }
    moved = true;
    // The lock is retired once moved; a retired folder left behind is removed by the next write.
    try {
      fs.rmSync(retired, { recursive: true, force: true });
      return false;
    } catch {
      return true;
    }
  } finally {
    if (!moved) {
      close();
      // A claim left behind keeps the lock busy for a person to inspect; it must not replace why recovery stopped.
      try { fs.rmSync(claim, { force: true }); } catch { /* the lock reads as busy */ }
    }
  }
}

// What a write that finished says when it could not release the lock, or could not remove a lock it retired.
export const LOCK_WARNING = "Packdeck could not finish releasing its write lock; the next Packdeck write tries again";

// A write that finished keeps its result when releasing the lock fails afterwards: onReleaseTrouble then reports the
// trouble beside the result. Without it, the release failure is thrown.
//
// onRecoveryTrouble is for taking back a yes or restoring settings: when finishing an interrupted plugin write fails,
// the write that named it carries on and learns why, since the recovery records stay for a later write. A later
// recovery restores a file only while it still holds the bytes the set wrote, so it cannot bring back what the
// carried-on write changed.
export function withWriteLock<T>(home: string, operation: () => T, onReleaseTrouble?: (result: T) => T, onRecoveryTrouble?: (error: unknown) => void, beforeRecovery?: () => void): T {
  return withLibraryLock(home, (candidate) => {
    beforeRecovery?.();
    prepareWrite(home, candidate, onRecoveryTrouble);
    return operation();
  }, onReleaseTrouble);
}

// Code withdrawal must precede even interrupted-write recovery. No other library
// changes may use the bare lock: ordinary writes need the recovery above.
export function withLibraryLock<T>(home: string, operation: (candidate: string) => T, onReleaseTrouble?: (result: T) => T): T {
  const { candidate, release } = takeLibraryLock(home);
  let finished = false;
  let result: T;
  try {
    result = operation(candidate);
    finished = true;
  } finally {
    result = released(release, finished, result!, onReleaseTrouble);
  }
  return result;
}

// Releases the lock after an operation. One that did not finish keeps its own error, whatever the release does.
function released<T>(release: () => boolean, finished: boolean, result: T, onReleaseTrouble?: (result: T) => T): T {
  let troubled = false;
  try { troubled = release(); }
  catch (error) {
    if (finished && !onReleaseTrouble) throw error;
    troubled = true;
  }
  return finished && troubled && onReleaseTrouble ? onReleaseTrouble(result) : result;
}

function prepareWrite(home: string, candidate: string, onRecoveryTrouble?: (error: unknown) => void) {
  try {
    // What recovery left alone stays for the operation's own result to report, through takeRecoveryNotes.
    recoverPluginWrites(home);
  } catch (error) {
    if (!onRecoveryTrouble) throw error;
    onRecoveryTrouble(error);
  }
  for (const entry of fs.readdirSync(home, { withFileTypes: true })) {
    if (entry.isDirectory() && /^\.(?:import|publish)-[A-Za-z0-9]{6}$/.test(entry.name)) removeTree(path.join(home, entry.name), true);
    // A released lock whose removal failed. Another process retiring its own lock may be removing it too.
    if (entry.isDirectory() && /^\.retired-lock-[0-9a-f-]{36}$/.test(entry.name)) {
      // Packdeck closes no folder in a lock, so one that will not go was closed by someone else. removeTree would open it.
      try { fs.rmSync(path.join(home, entry.name), { recursive: true, force: true }); } catch { /* the next write tries again */ }
    }
    // A candidate lock a write could not remove. Only one whose owner has ended, or one this process made while
    // it holds the lock, is removed: another process's candidate may still be about to take the lock.
    if (entry.isDirectory() && /^\.lock-[A-Za-z0-9]{6}$/.test(entry.name) && path.join(home, entry.name) !== candidate) {
      try {
        const owner = JSON.parse(fs.readFileSync(path.join(home, entry.name, "owner.json"), "utf8")) as { pid: number };
        if (owner.pid === process.pid || !alive(owner.pid)) removeTree(path.join(home, entry.name), true);
      } catch { /* unreadable, or not removed: the next write tries again */ }
    }
  }
}

function isDestinationRaceError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return code === "ENOTEMPTY" || code === "EEXIST" || code === "EPERM" || code === "EBUSY";
}

function takeLibraryLock(home: string) {
  const lock = path.join(home, ".write-lock");
  const candidate = fs.mkdtempSync(path.join(home, ".lock-"));
  // Set when a write that finishes leaves its lock, or a dead writer's retired lock, for the next write to remove.
  let troubled = false;
  const deadline = Date.now() + LOCK_WAIT_MS;
  try {
    fs.writeFileSync(path.join(candidate, "owner.json"), JSON.stringify({ pid: process.pid }));
    let checkedRecovery = false;
    let retriedVanished = false;
    const shouldRetryVanished = (error: unknown): boolean => {
      if (retriedVanished || !isDestinationRaceError(error)) return false;
      retriedVanished = true;
      return true;
    };
    for (;;) {
      try {
        fs.renameSync(candidate, lock);
        break;
      } catch (error) {
        if (!fs.existsSync(lock)) {
          // A holder can release .write-lock between renameSync failing with ENOTEMPTY and existsSync running.
          if (shouldRetryVanished(error)) continue;
          throw error;
        }
        retriedVanished = false;
        const remaining = deadline - Date.now();
        // Open a recovery claim only on first contention and once more at the deadline;
        // polling with renameSync avoids holding an open file inside a live lock on Windows.
        if (!checkedRecovery || remaining <= 0) {
          checkedRecovery = true;
          const recovered = recoverDeadWriter(home, lock);
          if (recovered === SELF_BUSY) return busy();
          if (recovered !== BUSY) {
            troubled = recovered;
            try {
              fs.renameSync(candidate, lock);
              break;
            } catch (next) {
              if (!fs.existsSync(lock)) {
                if (shouldRetryVanished(next)) continue;
                throw next;
              }
            }
          }
          if (remaining <= 0) return busy();
        }
        sleepSync(Math.min(LOCK_POLL_MS, Math.max(0, deadline - Date.now())));
      }
    }
    held += 1;
    const release = () => {
      held -= 1;
      const retired = path.join(home, `.retired-lock-${randomUUID()}`);
      fs.renameSync(lock, retired);
      fs.rmSync(retired, { recursive: true, force: true });
      return troubled;
    };
    return { candidate, release };
  } finally {
    // Once the lock is taken the candidate is gone. One left after a refusal must not replace its reason; the next
    // write removes it.
    try { fs.rmSync(candidate, { recursive: true, force: true }); } catch { /* the next write tries again */ }
  }
}

// As withWriteLock, for an operation that awaits while it holds the lock.
export async function withWriteLockYielding<T>(home: string, operation: () => Promise<T>, onReleaseTrouble?: (result: T) => T): Promise<T> {
  const { candidate, release } = takeLibraryLock(home);
  let finished = false;
  let result: T;
  try {
    prepareWrite(home, candidate);
    result = await operation();
    finished = true;
  } finally {
    result = released(release, finished, result!, onReleaseTrouble);
  }
  return result;
}

const POSIX = process.platform !== "win32";

function assertPlainWritableTarget(file: string, stat: fs.Stats | undefined): void {
  if (!stat) return;
  if (!stat.isFile()) throw new Error(`${file} is not a plain settings or library file`);
  if (stat.nlink > 1) throw new Error(`${file} has another hard link, so Packdeck cannot replace it without breaking the link`);
  // rename(2) checks only parent directory write permission on POSIX, so enforce the target file's own write permission first.
  fs.accessSync(file, fs.constants.W_OK);
}

function preserveOwner(file: string, temporary: string, prior: fs.Stats): void {
  if (!POSIX) return;
  const created = fs.lstatSync(temporary);
  if (prior.uid === created.uid && prior.gid === created.gid) return;
  if (prior.uid !== created.uid) {
    try {
      fs.chownSync(temporary, prior.uid, prior.gid);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "EPERM" || code === "EACCES") {
        throw new Error(`${file} belongs to another user, so Packdeck cannot replace it while keeping its owner`);
      }
      throw error;
    }
    return;
  }
  try {
    fs.chownSync(temporary, -1, prior.gid);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EPERM" || code === "EACCES") {
      // Group bits that differ from other bits control access by group, so dropping the group would change who can read or write the file.
      if (((prior.mode >> 3) & 7) !== (prior.mode & 7)) {
        throw new Error(`${file} belongs to another group, so Packdeck cannot replace it while keeping its group`);
      }
      return;
    }
    throw error;
  }
}

function preparedWrite(file: string, contents: string | Buffer, checkFolder?: () => void, mode?: number) {
  const temporary = path.join(path.dirname(file), `.${path.basename(file)}.${randomUUID()}.tmp`);
  let created = false;
  const refuse = (error: unknown): never => {
    if (created) {
      try {
        // After a folder swap even the temporary name may now belong to someone else.
        checkFolder?.();
        fs.rmSync(temporary, { force: true });
      } catch (cleanup) {
        if (error instanceof Error) error.message += `; ${path.basename(temporary)} was left beside ${path.basename(file)}: ${cleanup instanceof Error ? cleanup.message : String(cleanup)}`;
      }
    }
    throw error;
  };
  checkFolder?.();
  let prior: fs.Stats | undefined;
  try {
    const checked = pluginWriteActive();
    if (checked) {
      checkWriteRoute(file);
      preparePluginCopy(temporary, [heldFile(contents)]);
    }
    prior = fs.lstatSync(file, { throwIfNoEntry: false });
    assertPlainWritableTarget(file, prior);
    const fileMode = POSIX ? (mode !== undefined ? mode & 0o777 : prior ? prior.mode & 0o777 : undefined) : undefined;
    created = true;
    // Stage with 0o600 while writing and chowning so no other user can read incomplete bytes or wrong-owner contents, then apply fileMode after chown.
    fs.writeFileSync(temporary, contents, { flag: "wx", ...(fileMode !== undefined ? { mode: 0o600 } : {}), flush: true });
    if (prior) preserveOwner(file, temporary, prior);
    if (fileMode !== undefined) fs.chmodSync(temporary, fileMode);
  } catch (error) { refuse(error); }
  const verifyPrior = () => {
    const now = fs.lstatSync(file, { throwIfNoEntry: false });
    assertPlainWritableTarget(file, now);
    if (!prior && now) throw new Error(`${file} appeared while Packdeck was preparing to write it`);
    if (!POSIX || !prior || !now) return;
    if (now.uid !== prior.uid || now.gid !== prior.gid || (now.mode & 0o777) !== (prior.mode & 0o777)) {
      throw new Error(`${file} changed permissions or owner while Packdeck was preparing to write it`);
    }
  };
  return { temporary, verifyPrior, publish: () => replacePluginPath(file, temporary), refuse };
}

// Confirm runs once after preparation. A folder check also guards creation and cleanup of the temporary file.
export function atomicWrite(file: string, contents: string | Buffer, confirm?: () => void, checkFolder?: () => void, mode?: number): void {
  const write = preparedWrite(file, contents, checkFolder, mode);
  try {
    confirm?.();
    checkFolder?.();
    write.verifyPrior();
    write.publish();
  } catch (error) { write.refuse(error); }
}

export async function atomicWriteYielding(file: string, contents: string, confirm: () => void, settle?: () => Promise<void>): Promise<void> {
  const parent = path.dirname(file);
  const stat = (name: string) => fs.lstatSync(name, { bigint: true, throwIfNoEntry: false });
  const same = (seen: fs.BigIntStats, now: fs.BigIntStats | undefined) => now && seen.ino !== 0n && seen.dev === now.dev && seen.ino === now.ino;
  const directory = stat(parent);
  if (!directory?.isDirectory() || directory.ino === 0n) throw new Error("Packdeck could not verify the folder for the pending write");
  const write = preparedWrite(file, contents);
  const pending = stat(write.temporary);
  const owned = (current: fs.BigIntStats | undefined) => same(directory, stat(parent)) && pending?.isFile() && same(pending, current);
  try {
    await settle?.();
    // Confirmation can scan the batch, so check the pending file's identity and metadata after it finishes.
    confirm();
    const current = stat(write.temporary);
    if (!current || !pending || !owned(current) || current.nlink !== 1n || current.ctimeNs !== pending.ctimeNs || current.mtimeNs !== pending.mtimeNs || current.size !== pending.size) {
      throw new Error("Packdeck's pending write or its folder changed before publication");
    }
    write.verifyPrior();
    write.publish();
  } catch (error) {
    let clean = false;
    try { clean = Boolean(owned(stat(write.temporary))); } catch { /* The pending file is no longer verifiable. */ }
    if (clean) write.refuse(error);
    throw error;
  }
}
