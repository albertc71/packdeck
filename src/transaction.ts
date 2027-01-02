import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { removeTree } from "./remove-tree.ts";
import { checkWriteRoute, heldFile, noteKept, preparePluginCopy, preparePluginSettingsCopy, recoverPluginWrites, replacePluginPath, pluginWriteActive } from "./plugin-writes.ts";
import { assertStagedSettings, createSettingsStage, recoverSettingsCopy, settingsConflictPath, settingsStagePath, settingsStageRecord, settingsStagingPath, whileLinksSettle } from "./settings-staging.ts";
import {
  applySettingsAccess,
  assertOwnedTemp,
  assertPlainWritableSettingsTarget,
  captureSettingsAccess,
  cleanupOwnedFile,
  createPrivateOwnedFile,
  sameParentDirectory,
  settingsAclOps,
  settingsAccessEqual,
  verifySettingsAclExternal,
  verifySettingsAclExternalMany,
  verifySettingsFastStat,
  type SettingsAccess,
} from "./settings-access.ts";

// The lock is named within the Packdeck folder, never by its full path: a refused AI request prints this message as
// it stands, and requests never carry the person's own folders.
function busy(): never {
  throw Object.assign(
    new Error("Packdeck is writing this library; try again. If no Packdeck process is running, inspect .write-lock in the Packdeck folder"),
    { cliCode: "REFUSED" as const },
  );
}

// Active lock tokens held by this process. A lock this process owns whose token is no longer active is one
// a finished write could not release, so the next write retires it as it would a dead process's.
const activeLocks = new Set<string>();
const OPEN_LOCK_OWNER = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);

function ownsLock(target: string, token: string): boolean {
  let fd: number;
  try {
    if (!fs.lstatSync(target, { throwIfNoEntry: false })?.isDirectory()) return false;
    const ownerPath = path.join(target, "owner.json");
    if (!fs.lstatSync(ownerPath, { throwIfNoEntry: false })?.isFile()) return false;
    fd = fs.openSync(ownerPath, OPEN_LOCK_OWNER);
  } catch {
    return false;
  }
  try {
    if (!fs.fstatSync(fd).isFile()) return false;
    const owner = JSON.parse(fs.readFileSync(fd, "utf8")) as { pid?: unknown; token?: unknown };
    return owner.pid === process.pid && owner.token === token;
  } catch {
    return false;
  } finally {
    try { fs.closeSync(fd); } catch { /* read-only verification already read the descriptor */ }
  }
}

// Settings can live outside the library. Attribute their staging records to the lock that serializes
// the write, even when another library is being written while a yielding operation waits.
const writingHome = new AsyncLocalStorage<string>();

export function lockedWriteHome(): string | undefined {
  return writingHome.getStore();
}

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
    if (!fs.lstatSync(lock, { throwIfNoEntry: false })?.isDirectory()) return BUSY;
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
    const ownerPath = path.join(lock, "owner.json");
    if (!fs.lstatSync(ownerPath, { throwIfNoEntry: false })?.isFile()) return BUSY;
    let raw: string;
    try {
      raw = fs.readFileSync(ownerPath, "utf8");
    } catch (error) {
      // A holder that releases .write-lock after the claim opens vanishes before owner.json is read;
      // treat ENOENT as BUSY so polling retries (and a truly broken lock still refuses as busy at the deadline).
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return BUSY;
      throw error;
    }
    const owner = JSON.parse(raw) as { pid: number; token?: unknown };
    if (!Number.isSafeInteger(owner.pid) || owner.pid <= 0) return BUSY;
    if (owner.pid === process.pid) {
      if (typeof owner.token === "string" && activeLocks.has(owner.token)) return SELF_BUSY;
    } else if (alive(owner.pid)) return BUSY;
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
export function withWriteLock<T>(home: string, operation: () => T, onReleaseTrouble?: (result: T) => T, onRecoveryTrouble?: (error: unknown) => void, beforeRecovery?: (lockHome: string) => void): T {
  return withLibraryLock(home, (candidate, lockHome) => {
    beforeRecovery?.(lockHome);
    prepareWrite(lockHome, candidate, onRecoveryTrouble);
    return writingHome.run(lockHome, operation);
  }, onReleaseTrouble);
}

// Code withdrawal must precede even interrupted-write recovery. No other library
// changes may use the bare lock: ordinary writes need the recovery above.
export function withLibraryLock<T>(home: string, operation: (candidate: string, lockHome: string) => T, onReleaseTrouble?: (result: T) => T): T {
  const { lockHome, candidate, release } = takeLibraryLock(home);
  let finished = false;
  let result: T;
  try {
    result = operation(candidate, lockHome);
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
    const kept = recoverSettingsCopy(home, entry);
    if (kept) noteKept(home, kept);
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
  // Pin the real library directory at acquisition time so redirecting a linked home during the write
  // still retires only this library's lock and never touches another library's lock.
  const lockHome = fs.realpathSync.native(home);
  const lock = path.join(lockHome, ".write-lock");
  const candidate = fs.mkdtempSync(path.join(lockHome, ".lock-"));
  const token = randomUUID();
  // Set when a write that finishes leaves its lock, or a dead writer's retired lock, for the next write to remove.
  let troubled = false;
  let acquired = false;
  const deadline = Date.now() + LOCK_WAIT_MS;
  try {
    fs.writeFileSync(path.join(candidate, "owner.json"), JSON.stringify({ pid: process.pid, token }), { flag: "wx" });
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
        acquired = true;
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
          const recovered = recoverDeadWriter(lockHome, lock);
          if (recovered === SELF_BUSY) return busy();
          if (recovered !== BUSY) {
            troubled = recovered;
            try {
              fs.renameSync(candidate, lock);
              acquired = true;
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
    activeLocks.add(token);
    const release = () => {
      activeLocks.delete(token);
      if (!ownsLock(lock, token)) throw new Error("Packdeck could not verify its write lock before releasing it");
      const retired = path.join(lockHome, `.retired-lock-${randomUUID()}`);
      fs.renameSync(lock, retired);
      if (!ownsLock(retired, token)) throw new Error("Packdeck could not verify its retired write lock before removing it");
      fs.rmSync(retired, { recursive: true, force: true });
      return troubled;
    };
    return { lockHome, candidate, release };
  } finally {
    // Once the lock is taken the candidate is gone. One left after a refusal must not replace its reason; the next
    // write removes it.
    if (!acquired) {
      try { fs.rmSync(candidate, { recursive: true, force: true }); } catch { /* the next write tries again */ }
    }
  }
}

// As withWriteLock, for an operation that awaits while it holds the lock.
export async function withWriteLockYielding<T>(home: string, operation: () => Promise<T>, onReleaseTrouble?: (result: T) => T): Promise<T> {
  const { lockHome, candidate, release } = takeLibraryLock(home);
  let finished = false;
  let result: T;
  try {
    prepareWrite(lockHome, candidate);
    result = await writingHome.run(lockHome, operation);
    finished = true;
  } finally {
    result = released(release, finished, result!, onReleaseTrouble);
  }
  return result;
}

const POSIX = process.platform !== "win32";

function preparedWrite(file: string, contents: string | Buffer, checkFolder?: () => void, mode?: number) {
  const parent = path.dirname(file);
  const temporary = path.join(parent, `.${path.basename(file)}.${randomUUID()}.tmp`);
  let dirBefore: fs.BigIntStats | undefined;
  let parentRealBefore: string | undefined;
  let tempIdentity: fs.BigIntStats | undefined;
  const refuse = (error: unknown): never => {
    if (tempIdentity) {
      try {
        cleanupOwnedFile(parent, temporary, dirBefore, parentRealBefore, tempIdentity, checkFolder);
      } catch (cleanup) {
        if (error instanceof Error) error.message += `; ${path.basename(temporary)} was left beside ${path.basename(file)}: ${cleanup instanceof Error ? cleanup.message : String(cleanup)}`;
      }
    }
    throw error;
  };
  checkFolder?.();
  try {
    const checked = pluginWriteActive();
    if (checked) {
      checkWriteRoute(file);
      preparePluginCopy(temporary, [heldFile(contents)]);
    }
    dirBefore = fs.statSync(parent, { bigint: true });
    parentRealBefore = fs.realpathSync.native(parent);
    const prior = checked || mode === undefined ? fs.lstatSync(file, { throwIfNoEntry: false }) : undefined;
    if (checked && prior && !prior.isFile()) throw new Error(`${file} is not a plain settings or library file`);
    const fileMode = mode ?? (prior?.isFile() ? prior.mode : undefined);
    const openFlags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW ?? 0);
    // Open with writable mode before applying fileMode (which may be read-only like 0o444) so the r+ write succeeds.
    const fd = fs.openSync(temporary, openFlags, fileMode !== undefined ? 0o600 : 0o666);
    try {
      tempIdentity = fs.fstatSync(fd, { bigint: true });
    } finally {
      fs.closeSync(fd);
    }
    const flush = fileMode !== undefined || checked;
    fs.writeFileSync(temporary, contents, { flag: "r+", ...(flush ? { flush: true } : {}) });
    if (fileMode !== undefined) fs.chmodSync(temporary, fileMode);
  } catch (error) { refuse(error); }
  return { temporary, publish: () => replacePluginPath(file, temporary), refuse };
}

// Confirm runs once after preparation. A folder check also guards creation and cleanup of the temporary file.
export function atomicWrite(file: string, contents: string | Buffer, confirm?: () => void, checkFolder?: () => void, mode?: number): void {
  const write = preparedWrite(file, contents, checkFolder, mode);
  try {
    confirm?.();
    checkFolder?.();
    write.publish();
  } catch (error) { write.refuse(error); }
}

export interface AtomicWriteSettingsOptions {
  confirm?: () => void;
  checkFolder?: () => void;
  onPublishedStat?: (stat: fs.BigIntStats, prior: fs.BigIntStats | undefined) => void;
  createMode?: number;
  restoreAccess?: SettingsAccess;
  expectedAccess?: SettingsAccess;
  expected?: string;
  owner?: string;
}

// Publishes an agent settings file atomically while verifying private staging access before bytes land and keeping
// links, permissions, ownership, and custom access rules intact across direct writes and durable plugin-write recovery.
export function atomicWriteSettings(file: string, contents: string | Buffer, options: AtomicWriteSettingsOptions = {}): SettingsAccess | undefined {
  const temporary = path.join(path.dirname(file), `.${path.basename(file)}.${randomUUID()}.tmp`);
  let staged: Pick<ReturnType<typeof createPrivateOwnedFile>, "cleanup"> | undefined;
  let stage: ReturnType<typeof createSettingsStage> | undefined;
  const refuse = (error: unknown): never => {
    if (staged) {
      try {
        staged.cleanup(options.checkFolder);
      } catch (cleanup) {
        if (error instanceof Error) {
          const fallback = stage ? settingsStagePath(stage.stage) || temporary : temporary;
          const place = settingsConflictPath(cleanup, fallback);
          const kept = place === temporary ? `${path.basename(temporary)} was left beside ${path.basename(file)}` : `Packdeck kept ${place}`;
          error.message += `; ${kept}: ${cleanup instanceof Error ? cleanup.message : String(cleanup)}`;
        }
      }
    }
    throw error;
  };
  options.checkFolder?.();
  let priorStat: fs.BigIntStats | undefined;
  let priorAccess: SettingsAccess | undefined;
  try {
    const inPluginWrite = pluginWriteActive();
    if (inPluginWrite) checkWriteRoute(file);
    priorStat = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
    assertPlainWritableSettingsTarget(file, priorStat);
    if (priorStat) {
      priorAccess = captureSettingsAccess(file, priorStat);
      if (options.expectedAccess && !settingsAccessEqual(priorAccess, options.expectedAccess)) {
        throw new Error(`${file} changed permissions, owner, or access rules while Packdeck was preparing to write it`);
      }
    }
    const targetAccess = priorAccess ?? options.restoreAccess;
    const home = writingHome.getStore();
    if (inPluginWrite || home !== undefined) {
      stage = createSettingsStage(file, temporary, contents, "path", file, targetAccess,
        (copy, created) => inPluginWrite ? preparePluginSettingsCopy(copy, created) : settingsStageRecord(home!, copy), options.checkFolder);
    }
    const prepared = staged = stage ?? createPrivateOwnedFile(file, temporary, contents, "path", options.checkFolder, undefined, targetAccess);
    const { parentStat, parentReal } = prepared;
    const writable = stage ? settingsStagingPath(stage.stage) : temporary;
    const links = stage && !stage.stage.privateOnly ? 2n : 1n;
    if (targetAccess) {
      if (POSIX) applySettingsAccess(file, writable, targetAccess, links);
    } else if (POSIX) {
      fs.chmodSync(writable, options.createMode !== undefined ? options.createMode & 0o777 : 0o666 & ~process.umask());
    } else {
      settingsAclOps.resetNewFileAcl(file, writable, links);
    }
    const changed = `Packdeck's pending write for ${file} changed before publication`;
    const stagedStat = stage ? assertStagedSettings(stage, changed) : assertOwnedTemp(temporary, prepared.identity, changed);
    const expectedBytes = typeof contents === "string" ? Buffer.from(contents) : contents;
    const confirmLive = (seen: fs.BigIntStats | undefined) => {
      options.checkFolder?.();
      if (!POSIX && !sameParentDirectory(path.dirname(file), parentStat, parentReal)) throw new Error(`${file} parent folder changed`);
      const now = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
      assertPlainWritableSettingsTarget(file, now);
      if (!priorStat && now) throw new Error(`${file} appeared while Packdeck was preparing to write it`);
      if (priorStat && !now) throw new Error(`${file} disappeared while Packdeck was preparing to write it`);
      if (priorStat && now && priorAccess) verifySettingsFastStat(file, priorAccess, seen, now);
    };
    const checkAcl = () => {
      const currentStaging = stage ? settingsStagingPath(stage.stage) : temporary;
      const errorMessage = `${file} changed permissions, owner, or access rules while Packdeck was preparing to write it`;
      if (priorStat && priorAccess) {
        assertPlainWritableSettingsTarget(file, fs.lstatSync(file, { bigint: true, throwIfNoEntry: false }));
        if (POSIX) {
          verifySettingsAclExternal(file, priorAccess);
          if (stage && priorAccess.acl !== null) verifySettingsAclExternal(currentStaging, priorAccess);
        } else {
          verifySettingsAclExternalMany([{ file, expected: priorAccess, errorMessage }, { file: currentStaging, expected: priorAccess, errorMessage }]);
        }
      } else if (!priorStat && options.restoreAccess) {
        if (POSIX) {
          if (stage && options.restoreAccess.acl !== null) verifySettingsAclExternal(currentStaging, options.restoreAccess);
        } else {
          verifySettingsAclExternalMany([{ file: currentStaging, expected: options.restoreAccess, errorMessage }]);
        }
      }
    };
    const confirmCopy = (expectedStat: fs.BigIntStats, checkBytes = !POSIX) => {
      const currentStaging = stage ? settingsStagingPath(stage.stage) : temporary;
      const copy = stage
        ? assertStagedSettings(stage, changed, expectedStat)
        : assertOwnedTemp(temporary, expectedStat, changed, { checkMetadata: true });
      if (checkBytes && (copy.ctimeNs !== expectedStat.ctimeNs || !fs.readFileSync(currentStaging).equals(expectedBytes))) {
        throw new Error(changed);
      }
    };
    // Check staged metadata before detaching the exposed link, then verify access, detached copy and live target before publication.
    // The live target comes last: publishing destroys an edit made there after its check, but only carries one made in the copy.
    const ownedStage = stage;
    const confirmStaging = ownedStage && (() => {
      confirmCopy(stagedStat);
    });
    const finalConfirm = (detached?: { stat?: fs.BigIntStats }) => whileLinksSettle([file, stage ? settingsStagingPath(stage.stage) : temporary], [priorStat, detached?.stat ?? stagedStat], ([live, copy]) => {
      checkAcl();
      options.confirm?.();
      confirmCopy(copy!, Boolean(detached) || !POSIX);
      confirmLive(live);
    });
    if (inPluginWrite) {
      options.confirm?.();
      options.checkFolder?.();
    }
    replacePluginPath(file, temporary, {
      ...(options.expected !== undefined ? { expected: options.expected } : {}),
      confirm: finalConfirm,
      stage: stage?.stage,
      confirmStaging,
      ...(priorStat && priorAccess ? { settingsAccess: priorAccess } : {}),
      ...(options.owner ? { owner: options.owner } : {}),
    });
    stage?.finish();
    options.onPublishedStat?.(stagedStat, priorStat);
    return priorAccess;
  } catch (error) { refuse(error); }
}

// Undo can park a file for durable rollback; Restore needs the same access record for its in-memory rollback.
export function atomicRemoveSettings(file: string, options: { confirm: () => void; expected?: string; owner?: string }): SettingsAccess {
  const inPluginWrite = pluginWriteActive();
  if (inPluginWrite) checkWriteRoute(file);
  options.confirm();
  const initial = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
  assertPlainWritableSettingsTarget(file, initial);
  if (!initial) throw new Error(`${file} disappeared while Packdeck was preparing to remove it`);
  const access = captureSettingsAccess(file, initial);
  // Run slow external ACL probe first, then cheap content and stat checks immediately before removal.
  const finalRemoveGuard = () => whileLinksSettle([file], [initial], ([live]) => {
    assertPlainWritableSettingsTarget(file, fs.lstatSync(file, { bigint: true, throwIfNoEntry: false }));
    verifySettingsAclExternal(file, access);
    options.confirm();
    const now = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
    verifySettingsFastStat(file, access, live, now);
  });
  if (inPluginWrite) {
    replacePluginPath(file, undefined, {
      ...(options.expected !== undefined ? { expected: options.expected } : {}),
      confirm: finalRemoveGuard,
      settingsAccess: access,
      ...(options.owner ? { owner: options.owner } : {}),
    });
  } else {
    finalRemoveGuard();
    fs.rmSync(file, { force: true });
  }
  return access;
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
    write.publish();
  } catch (error) {
    let clean = false;
    try { clean = Boolean(owned(stat(write.temporary))); } catch { /* The pending file is no longer verifiable. */ }
    if (clean) write.refuse(error);
    throw error;
  }
}
