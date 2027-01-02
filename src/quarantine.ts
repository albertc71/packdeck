import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { MessageChannel, receiveMessageOnPort, Worker } from "node:worker_threads";
import { refuseLeftOut } from "./closed-folders.ts";
import { activeLinkTargets, liesInside, normalizePath } from "./harness-state.ts";
import { insideRoot, installedAgentPlace, installedCommandPlace, missingPlainly, NESTED_QUARANTINE_DIR, routeLeaf, skillRootMeta } from "./paths.ts";
import { checkWriteRoute, ensurePluginDirectory, heldIn, heldLink, pluginWriteActive, preparePluginCopy, replacePluginPath, writeDigest } from "./plugin-writes.ts";
import { removeLink, removeTree } from "./remove-tree.ts";
import { spellOut } from "./resolve-links.ts";
import { isGone, linkedInsideDetail, linkedParentDetail, listSkillFiles, unopenedInsideDetail, unreadableDetail } from "./skills.ts";
import { cliCodeOf, loadEntityQuarantine, loadQuarantine, PackdeckError, saveEntityQuarantine, saveQuarantine, type CliErrorCode } from "./store.ts";
import type { EntityQuarantineEntry, HarnessId, Homes, QuarantineEntry, SkillRecord, SkillRoot } from "./types.ts";
import { ALREADY_EXISTS, diskKind, giveName, makeFolders, removeEntries, runPowerShell, WindowsEntryError } from "./windows-entries.ts";
import { exclusiveOwner, quarantineOwnerAgent, type RestoreRun } from "./restore-plan.ts";

// Directory times and link counts change when a sibling is switched. Keep identity, not contents, for
// this switch only: a fresh scan of a replacement at the same spelling must not authorize moving it.
function identity(file: string): string | null {
  try {
    const info = fs.lstatSync(file, { bigint: true });
    if (info.ino === 0n || !(info.isDirectory() || info.isSymbolicLink())) return null;
    return `${info.isSymbolicLink() ? "link" : "dir"}:${info.dev}:${info.ino}:${info.birthtimeNs}`;
  } catch {
    return null;
  }
}

export function switchRoutes(initial?: string) {
  const seen = new Map<string, string | null>();
  function observe(directory: string) {
    for (let file = path.resolve(directory); !seen.has(file); file = path.dirname(file)) seen.set(file, identity(file));
  }
  function replaced(directory: string) {
    const leaf = path.resolve(directory);
    seen.set(leaf, identity(leaf));
    const prefix = leaf.endsWith(path.sep) ? leaf : leaf + path.sep;
    for (const file of seen.keys()) {
      if (file.startsWith(prefix)) seen.set(file, identity(file));
    }
  }
  if (initial) observe(initial);
  function confirm(directory: string, name: string, expected: "link" | "folder" | "parents") {
    const leaf = path.resolve(directory);
    const start = expected === "parents" ? path.dirname(leaf) : leaf;
    for (let file = start; ; file = path.dirname(file)) {
      const before = seen.get(file);
      const link = file === leaf && expected === "link";
      if (!before || before.startsWith("link:") !== link || identity(file) !== before) {
        throw new PackdeckError(`Cannot switch ${name}: its folder or a parent changed or could not be checked; refresh and try again`, "CONFLICT");
      }
      if (file === path.dirname(file)) return;
    }
  }
  return { observe, replaced, confirm };
}

// stays tells what is left even when the undo went well.
function undoOrReport(cause: unknown, remaining: string | (() => string), undo: () => void, stays = () => ""): never {
  try {
    undo();
  } catch (failure) {
    const said = cause instanceof Error ? cause.message : String(cause);
    const why = typeof remaining === "string" && failure instanceof PackdeckError && !failure.message.includes(said) ? ` ${failure.message}` : "";
    const more = stays(), message = `${said}. ${typeof remaining === "string" ? remaining : remaining()}${why}${more && ` ${more}.`}`;
    // What stays of the copy of one skill is no reason to stop the switch of the others, whose report ends each reason itself.
    throw cause instanceof SkillStaysOnError ? SkillStaysOnError.withCode("RUNTIME_ERROR", message.replace(/\.$/, "")) : new AggregateError([cause, failure], message, { cause });
  }
  const more = stays();
  if (more && cause instanceof SkillStaysOnError) throw SkillStaysOnError.withCode(cause.cliCode!, ...cause.reasons, more);
  if (more && cause instanceof Error) cause.message += `. ${more}`;
  throw cause;
}

// A rename takes the place of an empty folder, or of any file when it moves one, so what somebody has put there by now
// would be gone.
function refuseTaken(from: string, to: string): void {
  if (fs.lstatSync(to, { throwIfNoEntry: false })) throw new PackdeckError(`${to} already exists, so Packdeck could not move ${from} there`, "CONFLICT");
}

function moveInto(from: string, to: string): void {
  refuseTaken(from, to);
  fs.renameSync(from, to);
}

// Thrown while the skill's folder is untouched and unrecorded, so a switch of several leaves this skill on and goes on.
export class SkillStaysOnError extends PackdeckError {
  readonly reasons: string[];
  constructor(...reasons: string[]) {
    super(reasons.join(". "), "REFUSED");
    this.name = "SkillStaysOnError";
    this.reasons = reasons;
  }
  static withCode(code: CliErrorCode, ...reasons: string[]): SkillStaysOnError {
    const error = new SkillStaysOnError(...reasons);
    Object.defineProperty(error, "cliCode", { value: code, enumerable: true });
    return error;
  }
}

// The full path a link is put back with. A full path stays as the person wrote it.
const fullTarget = (link: string, text: string): string => path.isAbsolute(text) ? text : spellOut(path.dirname(link), text);

const block = Buffer.allocUnsafe(1 << 20);

// Node refuses to read a file over 2 GB in one call.
function eachBlock(file: string, take: (part: Buffer) => void): void {
  const handle = fs.openSync(file, "r");
  try {
    for (let read = -1; (read = fs.readSync(handle, block, 0, block.length, null)) > 0;) take(block.subarray(0, read));
  } finally {
    fs.closeSync(handle);
  }
}

function sumOf(file: string): string {
  const sum = createHash("sha256");
  eachBlock(file, (part) => sum.update(part));
  return sum.digest("hex");
}

// What in a folder cannot be read, and why. It looks at everything a copy takes, .git included, which the skill scan
// passes over. A link is copied as a link, so nothing behind it is read.
function unreadableEntries(file: string): { file: string; why: string }[] {
  try {
    const info = fs.lstatSync(file);
    if (info.isSymbolicLink()) return [];
    if (info.isDirectory()) return fs.readdirSync(file).flatMap((name) => unreadableEntries(path.join(file, name)));
    // Opening a pipe waits for its other end.
    if (!info.isFile()) return [{ file, why: "not a plain file" }];
    eachBlock(file, () => {});
    return [];
  } catch (error) {
    return isGone(error) ? [] : [{ file, why: (error as NodeJS.ErrnoException).code ?? String(error) }];
  }
}

function unreadableDetailIn(file: string): string | undefined {
  const [first, ...others] = unreadableEntries(file);
  return first && `Packdeck could not read ${first.file} (${first.why})${others.length ? ` and ${others.length} more` : ""}`;
}

// Node hands a time over as a fraction of seconds, which can be a little less than the time. A disk that rounds down, as
// exFAT does to 10 ms, then keeps the step before it. The number after that one is less than a microsecond later. Node
// takes a number before 1970 for the current time, but not a date.
function timeOf(ms: number): number | Date {
  if (ms < 0) return new Date(ms);
  const seconds = ms / 1000;
  return (seconds % 1) * 1000 < ms % 1000 ? seconds * (1 + Number.EPSILON) : seconds;
}

// Thrown while the original is in place and unrecorded, about what keeps only that one from moving: something in its way, or a
// copy that could be somebody's own.
class MoveRefusedError extends Error {
  readonly cliCode: CliErrorCode;
  constructor(message: string, code: CliErrorCode) {
    super(message);
    this.cliCode = code;
  }
}

const lost = (file: string) => new MoveRefusedError(`${file} was moved, changed or replaced, or could not be checked`, "CONFLICT");
const taken = (place: string) => new MoveRefusedError(`${place} already exists`, "CONFLICT");
const spoiled = (place: string) => new MoveRefusedError(`${place} is not as Packdeck left it. Check it and move it away before you try again`, "CONFLICT");
const changed = (place: string) => Object.assign(new Error(`${place} changed while Packdeck moved it`), { cliCode: "CONFLICT" as const });

const hiddenIn = (folder: string) => path.join(folder, `.packdeck-move-${randomUUID()}`);

// Runs a step that writes in a folder with that folder as the current one, so that the step reaches this very folder and
// nothing somebody puts at its name: Linux and macOS go by the folder itself, and Windows lets nobody move or remove a current
// folder, nor one above it. Node offers no other way that all three have. The step has to name what it writes from here, as
// inFolder does, and an error then gets the whole path back.
function within<T>(folder: string, made: string | null | undefined, step: () => T): T {
  // Nothing relative leads anywhere from a current folder that is gone or closed by now, so the top will do in its place.
  let before = "/";
  try {
    before = process.cwd();
  } catch {}
  try {
    process.chdir(folder);
  } catch {
    throw lost(folder);
  }
  try {
    if (!made || entityIdentity(".") !== made) throw lost(folder);
    return step();
  } catch (error) {
    if (error instanceof Error) error.message = error.message.replace(/'\.(?=[/'])/g, () => `'${folder}`);
    throw error;
  } finally {
    try {
      process.chdir(before);
    } catch {
      process.chdir("/");
    }
  }
}

const inFolder = (file: string) => `./${path.basename(file)}`;

// Runs a step within a folder that Packdeck knows by what it noted: one of its copy, or the one the copy goes to.
type Inside = <T>(folder: string, step: () => T) => T;

// The kinds of disk where Packdeck can tell what is its own. Linux reports every change of a name on these, and on a network
// disk, or one that a program provides, none that is made on another computer or by that program. FAT and exFAT keep no access
// rights there. On Windows only NTFS keeps the number of an entry its own: Microsoft says that a number on ReFS can stand for
// two, and that one on FAT goes by where the name of the entry is.
const LINUX_DISKS = new Set(Object.values({
  ext: 0xef53, btrfs: 0x9123683e, xfs: 0x58465342, f2fs: 0xf2f52010, zfs: 0x2fc12fc1, bcachefs: 0xca451a4e, tmpfs: 0x01021994,
  overlay: 0x794c7630, ntfs3: 0x7366746e,
}));

type Refuse = (why: string) => Error;
const refuseCopy = (beside: string): Refuse => (why) => new MoveRefusedError(`Packdeck could not make sure that nobody else changes its copy in ${beside} (${why}), so it moved nothing`, "REFUSED");
const OPEN_TO_OTHERS = "others could look into a closed folder there", BUSY = "more changes there than it can follow";

// macOS joins its reports about one name, so there Packdeck can tell on no disk. checkWriteRoute, which comes first, lets no
// drive letter through that stands for a network disk.
function confirmDisk(folder: string, made: string | null, refuse: Refuse): void {
  if (!made) throw lost(folder);
  let known = false;
  if (process.platform === "linux") {
    // Nothing is closed to an administrator.
    if (process.getuid!() === 0) throw refuse(OPEN_TO_OTHERS);
    // One that keeps times in whole seconds, as an old ext3 does, does not show that a folder changed twice in one.
    known = within(folder, made, () => LINUX_DISKS.has(fs.statfsSync(".").type) && fs.lstatSync(".", { bigint: true }).ctimeNs % 1_000_000_000n !== 0n);
  }
  else if (process.platform === "win32" && !folder.startsWith("\\\\")) {
    try {
      known = diskKind(folder, whichOf(made)) === "NTFS";
    } catch (error) {
      throw refuse((error as Error).message);
    }
  }
  if (!known) throw refuse("it cannot tell for sure there which entries are its own");
}

// Linux queues a report as part of the change it is about, and one without a name for any that it had to drop, which Node does
// not pass on. So a second thread has Node watch the current folder, and then stands still while the switch reads the queue,
// which Node keeps one of for each thread.
const WATCHER = `const { workerData: { port, turn } } = require("node:worker_threads");
const { readdirSync, readlinkSync, watch } = require("node:fs");
const queues = () => readdirSync("/proc/self/fd").filter((handle) => {
  try { return readlinkSync("/proc/self/fd/" + handle) === "anon_inode:inotify"; } catch { return false; }
});
let answer;
try {
  const others = queues();
  watch(".", () => {});
  const made = queues().filter((handle) => !others.includes(handle));
  if (made.length !== 1) throw new Error("its reports could not be told from others");
  answer = { queue: Number(made[0]) };
} catch (error) {
  answer = { why: error.message };
}
port.postMessage(answer);
Atomics.store(turn, 0, 1);
Atomics.notify(turn, 0);
Atomics.wait(turn, 0, 1);`;

// Takes what is in the queue of a watch: the name of each entry in the folder that was made, changed, moved or removed, "" for
// the folder itself, and only null when a report was lost. Each report there is four numbers of four bytes, of which the second
// tells what happened and the last how long the name after them is, which zeros fill up. A folder where others change something
// all the time can fill the queue as fast as it is read, so 64 reads without an end count as a lost report. Unless somebody
// raised its limit, a full queue takes five at most.
const IN_Q_OVERFLOW = 0x4000;
function takeQueued(queue: number): (string | null)[] {
  const reports: string[] = [];
  for (let reads = 0; reads < 64; reads += 1) {
    let size: number;
    try {
      size = fs.readSync(queue, block, 0, block.length, null);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EAGAIN") return reports;
      throw error;
    }
    for (let at = 0; at < size;) {
      const name = at + 16, end = name + block.readUInt32LE(at + 12);
      if (block.readUInt32LE(at + 4) & IN_Q_OVERFLOW) return [null];
      reports.push(block.toString("utf8", name, end).replace(/\0+$/, ""));
      at = end;
    }
  }
  return [null];
}

function watchHere(refuse: Refuse): { reports: () => (string | null)[]; end: () => void } {
  const { port1: port, port2 } = new MessageChannel(), turn = new Int32Array(new SharedArrayBuffer(4));
  const worker = new Worker(WATCHER, { eval: true, execArgv: [], workerData: { port: port2, turn }, transferList: [port2] });
  worker.unref();
  // A thread that cannot start shows as one that tells nothing.
  worker.on("error", () => {});
  const end = () => {
    port.close();
    void worker.terminate();
  };
  const told = Atomics.wait(turn, 0, 0, 20_000) === "timed-out" ? { why: "the system reported nothing for 20 seconds" } : receiveMessageOnPort(port)!.message as { queue?: number; why?: string };
  if (told.why === undefined) return { reports: () => takeQueued(told.queue!), end };
  end();
  throw refuse(told.why);
}

// The one folder of Packdeck's own beside a place on Linux, in which every move to that place makes its copy. Linux has no call
// that changes or removes an entry by anything but its name. This folder can be entered but neither listed nor watched, so nobody
// finds out the random name Packdeck gives to what it makes in it, and under that name nobody has anything else. That holds only
// as long as nobody has ever opened it, not even for an instant, since who did can go on listing it. While a move runs, the reports
// of what happens beside it tell that. Between two moves its change time does, which nobody can set back: Packdeck keeps it as the
// time of a file in the folder, and setting that changes nothing of the folder itself. The name of the folder anybody can find out,
// and put another folder there or give it another mode at any instant. So Packdeck never removes or opens it: it stays, closed, for
// the next move, and where it is not as Packdeck left it, Packdeck makes no other. known tells which folder all this happens in.
// The first digit of the mode means nothing for a folder of one owner, and tells it from a closed folder of somebody else.
const CLOSED = 0o1300, STAMP = "./stamp";

function closedFolder(folder: string, known: string | null, refuse: Refuse) {
  const file = path.join(folder, ".packdeck-move");
  let watch: ReturnType<typeof watchHere> | undefined, made: string | null = null, isNew = false;
  let stamp: number | undefined, noted: bigint | undefined;
  // Of one that is not closed any more, or not surely its own, Packdeck keeps its hands off.
  let state: "none" | "closed" | "unsure" = "none";
  const reports = () => {
    const told = watch!.reports();
    // Somebody who changes something there all the time could hide what happens to this name.
    return told.includes(null) ? undefined : told.filter((report) => report === path.basename(file)).length;
  };
  const confirm = () => {
    if (state === "closed") {
      state = "unsure";
      if (reports() === 0 && entityIdentity(file) === made) state = "closed";
    }
    if (state !== "closed") throw lost(file);
  };
  // The time is read before the reports, so that none is kept that somebody who opened the folder gave it. Another Packdeck can
  // work in it too, so it looks again after each time it keeps. A disk that refuses the time, as a full one can, is asked again
  // the next time Packdeck looks.
  const keepTime = () => {
    for (let looks = 0; looks < 8; looks += 1) {
      const info = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
      confirm();
      if (stamp === undefined || !info || info.ctimeNs === noted) return;
      const seconds = Number(info.ctimeNs) / 1e9;
      try { fs.futimesSync(stamp, seconds, seconds); } catch { return; }
      noted = info.ctimeNs;
    }
  };
  // Packdeck writes in the folder itself only from here.
  const enter = <T>(step: () => T): T => {
    confirm();
    try {
      return within(file, made, step);
    } finally {
      keepTime();
    }
  };
  // Looks once more, and tells how the folder stands.
  const look = () => {
    if (state === "closed") try { keepTime(); } catch {}
    return state;
  };
  // A folder can take on the bit that hands its group down.
  const isOurs = (info: fs.BigIntStats, around: string) => info.isDirectory() && (Number(info.mode) & 0o5777) === CLOSED && info.dev === fs.lstatSync(around, { bigint: true }).dev;
  // Opens the file with the time of a folder that stood like this. Something can have kept Packdeck from making the file, such as a
  // full disk, and then the folder has not changed since it was made. A time that Node sets is less than 2 microseconds off.
  const openStamp = ({ birthtimeNs, mtimeNs, ctimeNs }: fs.BigIntStats): number | undefined => {
    const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
    let handle: number;
    try {
      handle = fs.openSync(STAMP, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT" || !(isNew || (birthtimeNs === ctimeNs && mtimeNs === ctimeNs))) throw spoiled(file);
      return undefined;
    }
    const info = fs.fstatSync(handle, { bigint: true }), off = info.mtimeNs - ctimeNs;
    if (info.isFile() && off > -2000n && off < 2000n) return handle;
    fs.closeSync(handle);
    throw spoiled(file);
  };
  return {
    file,
    confirm,
    enter,
    look,
    // Marks the folder untrusted after tampering inside it so end() spoils stamp and later moves refuse it.
    spoil: () => { if (state === "closed") state = "unsure"; },
    isNew: () => isNew,
    // Refuses a folder that make would not take as Packdeck's own, and changes nothing.
    check: () => {
      const info = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
      if (!info) return;
      if (!isOurs(info, folder)) throw spoiled(file);
      const handle = within(file, identityOf(info), () => openStamp(info));
      if (handle !== undefined) fs.closeSync(handle);
    },
    // links tells whether this disk has to give a file a second name, as Packdeck does to put a single file at its place.
    make: (links: boolean) => {
      const info = within(folder, known, () => {
        // The finished copy goes here in the end, when it is too late to find out that nobody may write here.
        fs.accessSync(".", fs.constants.W_OK | fs.constants.X_OK);
        watch = watchHere(refuse);
        if (reports() === undefined) throw refuse(BUSY);
        const stands = () => fs.lstatSync(inFolder(file), { bigint: true, throwIfNoEntry: false }), there = stands();
        if (!there) {
          fs.mkdirSync(inFolder(file), { mode: CLOSED });
          [isNew, state] = [true, "unsure"];
        }
        const info = there ?? stands();
        if (!info || reports() !== (isNew ? 1 : 0)) throw lost(file);
        made = identityOf(info);
        if (isNew) state = "closed";
        if (isOurs(info, ".")) return info;
        throw isNew ? refuse(OPEN_TO_OTHERS) : spoiled(file);
      });
      stamp = within(file, made, () => openStamp(info) ?? fs.openSync(STAMP, "wx", 0o600));
      state = "closed";
      keepTime();
      let listed = true;
      try {
        enter(() => fs.readdirSync("."));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EACCES") throw error;
        listed = false;
      }
      // Some rights of a program open every folder to it.
      if (listed) throw refuse(OPEN_TO_OTHERS);
      if (links) enter(() => {
        const second = `./${randomUUID()}`;
        try {
          fs.linkSync(STAMP, second);
        } catch (error) {
          throw refuse(`a file cannot get a second name there, ${(error as NodeJS.ErrnoException).code}`);
        }
        fs.unlinkSync(second);
      });
    },
    // Comes once the caller has looked again and waited.
    end: () => {
      if (stamp !== undefined) {
        try { confirm(); } catch { try { fs.futimesSync(stamp, 0, 0); } catch {} }
        fs.closeSync(stamp);
      }
      watch?.end();
    },
  };
}

// What Packdeck made in a hidden copy, a folder ahead of what is in it: which entry it is, for a file what it wrote there and,
// but for a folder that is still being filled, how Packdeck left it. mark is what it wrote on Windows to tell that the file came
// from the web.
type Made = { made: string | null; left?: string; sum?: string; mark?: Buffer };
type Own = Map<string, Made>;

// Another entry that is there by now does not take the place of the one first noted.
function note(own: Own, file: string, info = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false }), filling = false): void {
  if (!info) throw lost(file);
  const made = identityOf(info), known = own.get(file) ?? { made };
  if (known.made === made) own.set(file, { ...known, left: filling ? undefined : leftAs(info) });
}

const leftAs = ({ mode, size, mtimeNs, ctimeNs }: fs.BigIntStats) => [mode, size, mtimeNs, ctimeNs].join("/");

// A change shows in the change time, which nobody can set back.
function confirmMade(file: string, own: Own): fs.BigIntStats {
  const info = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false }), known = own.get(file);
  if (!info || !known?.made || identityOf(info) !== known.made || (known.left ?? leftAs(info)) !== leftAs(info)) throw lost(file);
  return info;
}

// The volume and the number of an entry on Windows.
const whichOf = (made: string) => made.slice(made.indexOf(":") + 1);

// Removes a hidden copy, or nothing of it when anything in it is not as Packdeck left it. The entries go one by one and a
// folder only while it is empty, so that what somebody puts in meanwhile stays too. at hears which one is next.
function removeMade(copy: string, own: Own, inside: Inside, at: (file: string) => void): void {
  const confirmAll = (file: string) => {
    at(file);
    if (confirmMade(file, own).isDirectory()) for (const name of fs.readdirSync(file)) confirmAll(path.join(file, name));
  };
  confirmAll(copy);
  const files = [...own.keys()];
  if (process.platform === "win32") {
    try {
      return removeEntries(files.map((file) => {
        const { made, left, sum, mark } = own.get(file)!, [mode, size, mtimeNs, ctimeNs] = left?.split("/").map(BigInt) ?? [];
        return { file, which: whichOf(made!), left: left ? { size, mtimeNs, ctimeNs, readOnly: !(mode & 0o200n) } : undefined, sum, mark };
      }));
    } catch (error) {
      at(error instanceof WindowsEntryError ? files[error.at] : copy);
      throw error;
    }
  }
  const each = (entries: string[], step: (file: string, info: fs.BigIntStats) => void) => {
    for (const file of entries) {
      at(file);
      inside(path.dirname(file), () => step(file, confirmMade(file, own)));
    }
  };
  each(files, (file, info) => {
    if (!info.isDirectory()) return;
    // A read-only folder gives up nothing that is in it. Its mode is set from inside it, which reaches no other folder. An empty
    // one can stay as it is, and could be one that nobody may enter.
    if ((info.mode & 0o700n) !== 0o700n && fs.readdirSync(inFolder(file)).length) inside(file, () => fs.chmodSync(".", Number(info.mode | 0o700n)));
    note(own, file, undefined, true);
  });
  each(files.reverse(), (file, info) => info.isDirectory() ? fs.rmdirSync(inFolder(file)) : fs.unlinkSync(inFolder(file)));
}

const wouldLose = (file: string, what: string) => new MoveRefusedError(`Packdeck cannot copy ${file} to another disk with all that Windows keeps with it (${what}), so it moved nothing`, "REFUSED");

// Windows keeps in a second stream of a file that it came from the web, and warns before it runs such a file. A file without
// that stream, and a disk without streams, are both "not found".
function originOf(file: string): Buffer | undefined {
  try {
    return fs.readFileSync(`${file}:Zone.Identifier`);
  } catch (error) {
    if (!isGone(error)) throw error;
  }
}

function keepOrigin(from: string, to: string, own: Own, inside: Inside): void {
  const mark = originOf(from);
  if (!mark) return;
  own.get(to)!.mark = mark;
  try {
    inside(path.dirname(to), () => fs.writeFileSync(`${inFolder(to)}:Zone.Identifier`, mark, { flag: "wx" }));
  } catch (error) {
    if (!isGone(error)) throw error;
  }
  if (!originOf(to)?.equals(mark)) throw wouldLose(from, "the mark that it came from the web");
}

// Tells of each file in a folder, or of a single one, what else Windows keeps with it and a copy would lose. It tells of nothing
// a link leads to, and says so when it is done, or why it is not. Each text goes as the numbers of its letters, since PowerShell
// writes others than those of English in a way that depends on the computer. A disk without streams refuses to list them.
const WINDOWS_EXTRAS = `$ErrorActionPreference = "Stop"
function Say($what, $file) { ($what, $file | ForEach-Object { [int[]][char[]]"$_" -join " " }) -join "|" }
function Look($entry) {
  if ("SymbolicLink", "Junction" -contains $entry.LinkType) { return }
  if ($entry.PSIsContainer) { Get-ChildItem -LiteralPath $entry.FullName -Force | ForEach-Object { Look $_ }; return }
  "$($entry.Attributes)" -split ", " | Where-Object { "Hidden", "System", "Encrypted" -contains $_ } | ForEach-Object { Say $_ $entry.FullName }
  try {
    Get-Item -LiteralPath $entry.FullName -Force -Stream * | Where-Object { ':$DATA', "Zone.Identifier" -notcontains $_.Stream } | ForEach-Object { Say "the stream $($_.Stream)" $entry.FullName }
  } catch {
    for ($why = $_.Exception; $why -and $why.NativeErrorCode -ne 87; $why = $why.InnerException) {}
    if (!$why) { throw }
  }
}
try { Look (Get-Item -LiteralPath $env:PACKDECK_MOVE_FROM -Force); Say "" "" } catch { Say "" $_.Exception.Message }`;

function keptWith(file: string): { what: string; file: string }[] {
  const { error, stdout } = runPowerShell(WINDOWS_EXTRAS, { env: { PACKDECK_MOVE_FROM: file } });
  const told = (stdout ?? "").trimEnd().split(/\r?\n/).map((line) => line.split("|").map((text) => String.fromCharCode(...text.split(" ").filter(Boolean).map(Number))));
  const [done, why] = told.pop()!;
  if (error || done || why !== "") throw new MoveRefusedError(`Packdeck could not find out what else Windows keeps with ${file} (${error?.message || why || "PowerShell did not tell"}), so it moved nothing`, "RUNTIME_ERROR");
  return told.map(([what, of]) => ({ what, file: of }));
}

function confirmCarried(from: string): void {
  const [extra] = keptWith(from);
  if (extra) throw wouldLose(extra.file, extra.what);
}

// Writes a copy of a file at a free place, and notes how it leaves it, finished or not. The handle that made the file tells
// which one it is and sets everything on it, so that nothing put there meanwhile is changed. Only the mark of Windows goes by
// the name of the file. There the handle shares the file with nobody, so that the name leads to this very file until it closes.
function writeNew(from: string, to: string, original: fs.Stats, own: Own, inside: Inside): void {
  const windows = process.platform === "win32", sum = createHash("sha256");
  // Node has no name for that flag, the last one, which libuv calls UV_FS_O_EXLOCK.
  const alone = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | 0x10000000;
  const handle = inside(path.dirname(to), () => fs.openSync(inFolder(to), windows ? alone : "wx", 0o600));
  // Until it can be told from others, it is there and nobody's.
  own.set(to, { made: null });
  try {
    own.set(to, { made: identityOf(fs.fstatSync(handle, { bigint: true })) });
    eachBlock(from, (part) => {
      for (let done = 0; done < part.length;) {
        const end = done + fs.writeSync(handle, part, done);
        sum.update(part.subarray(done, end));
        done = end;
      }
    });
    if (windows) {
      confirmMade(to, own);
      keepOrigin(from, to, own, inside);
    }
    fs.futimesSync(handle, timeOf(original.atimeMs), timeOf(original.mtimeMs));
    fs.fchmodSync(handle, original.mode);
  } finally {
    own.get(to)!.sum = sum.digest("hex");
    let left: fs.BigIntStats;
    try {
      left = fs.fstatSync(handle, { bigint: true });
      note(own, to, left);
    } finally {
      fs.closeSync(handle);
    }
    // Windows moves the times of a file on once more when a handle that wrote to it is closed. Nothing else is taken from this
    // look, which could already find what somebody changed.
    const closed = windows ? fs.lstatSync(to, { bigint: true, throwIfNoEntry: false }) : undefined;
    if (closed?.mode === left.mode) note(own, to, closed);
  }
}

const sameName = (file: string) => new MoveRefusedError(`${file} and something beside it have the same name on the other disk, which may ignore case`, "REFUSED");

// All folders of a folder, each ahead of those in it. Windows lets few accounts make a link, and none make one so that Packdeck
// could tell it from somebody's own.
function foldersOf(folder: string): string[] {
  return [folder, ...fs.readdirSync(folder, { withFileTypes: true }).flatMap((entry) => {
    const file = path.join(folder, entry.name);
    if (process.platform === "win32" && entry.isSymbolicLink()) throw new MoveRefusedError(`${file} is a link, and on Windows Packdeck copies no folder with a link in it to another disk`, "REFUSED");
    return entry.isDirectory() ? foldersOf(file) : [];
  })];
}

// Makes the folders of a copy, all of them empty, in the folder that known tells of. own gets every entry made, since an undo may
// remove no other.
function copyFolders(from: string, to: string, known: string | null, own: Own, inside: Inside): void {
  const folders = foldersOf(from), copies = folders.map((folder) => path.join(to, path.relative(from, folder)));
  if (process.platform !== "win32") return copies.forEach((copy, index) => inside(path.dirname(copy), () => {
    if (fs.lstatSync(copy, { throwIfNoEntry: false })) throw sameName(folders[index]);
    fs.mkdirSync(inFolder(copy), { mode: 0o700 });
    note(own, copy, undefined, true);
  }));
  if (!known) throw lost(path.dirname(to));
  const rows = new Map(copies.map((copy, index) => [copy, index + 1]));
  try {
    const made = makeFolders(path.dirname(to), whichOf(known), copies.map((copy) => ({ into: rows.get(path.dirname(copy)) ?? 0, name: path.basename(copy) })));
    copies.forEach((copy, index) => own.set(copy, { made: `dir:${made[index]}` }));
  } catch (error) {
    if (error instanceof WindowsEntryError && !error.at) throw lost(path.dirname(to));
    if (error instanceof WindowsEntryError && error.code === ALREADY_EXISTS) throw sameName(folders[error.at - 1]);
    throw error;
  }
}

// Fills the folders of a copy with the files and links of the original, and gives them its modes and times. inside puts
// everything into that very folder, so that nothing somebody put there meanwhile is filled or changed, and confirm looks again at
// it and at every one above it, so that a name found in another folder is not taken for one of the copy. Node's own recursive
// copy does not look, and follows a link there.
function copyTree(from: string, to: string, confirm: () => void, own: Own, inside: Inside): void {
  const info = fs.lstatSync(from);
  for (const name of fs.readdirSync(from)) {
    const source = path.join(from, name), copy = path.join(to, name), entry = fs.lstatSync(source);
    const confirmCopy = () => {
      confirm();
      confirmMade(copy, own);
    };
    if (entry.isDirectory()) {
      if (!own.has(copy)) throw changed(from);
      confirmCopy();
      copyTree(source, copy, confirmCopy, own, inside);
      continue;
    }
    confirm();
    if (fs.lstatSync(copy, { throwIfNoEntry: false })) throw sameName(source);
    if (entry.isFile()) writeNew(source, copy, entry, own, inside);
    else inside(to, () => {
      fs.symlinkSync(fs.readlinkSync(source), inFolder(copy));
      note(own, copy);
    });
    confirmCopy();
  }
  inside(to, () => {
    fs.lutimesSync(".", timeOf(info.atimeMs), timeOf(info.mtimeMs));
    fs.chmodSync(".", info.mode);
  });
  // Not from inside it, since the mode it has by now can bar everybody from entering.
  note(own, to);
}

// What every entry of a folder reports about itself. Each change shows in it, and unlike a digest it is quick to take.
// Folders come last, each after those inside it, so that what goes from one while the files are looked at shows too.
function stampOf(file: string): string {
  const folders: string[] = [], stamps: string[] = [];
  const add = (entry: string, info: fs.BigIntStats, names: string[] = []) => stamps.push([entry, info.dev, info.ino, info.mode, info.size, info.mtimeNs, info.ctimeNs, ...names].join("/"));
  const look = (entry: string) => {
    const info = fs.lstatSync(entry, { bigint: true });
    if (!info.isDirectory()) return void add(entry, info);
    for (const name of fs.readdirSync(entry).sort()) look(path.join(entry, name));
    folders.push(entry);
  };
  look(file);
  for (const folder of folders) add(folder, fs.lstatSync(folder, { bigint: true }), fs.readdirSync(folder).sort());
  return stamps.join("\n");
}

function confirmOwn(file: string, made: string | null | undefined): void {
  if (!made || entityIdentity(file) !== made) throw lost(file);
  checkWriteRoute(file);
}

interface DiskCopy {
  name: string;
  // Whether this step has to bring the original back too, which some disks do not allow.
  returns?: boolean;
  confirm: () => void;
  verify: (copy: string) => void;
  record: { save: () => void; undo: () => void };
  explain?: (error: unknown) => unknown;
}

// Stands in for a rename between two disks, up to the removal of the original. The copy is made and checked under a hidden
// name beside its place and takes the place in one step: all of it is there or nothing is, and the step refuses anything there
// except, outside Windows, an empty folder made since the look just before it.
// Packdeck fills, changes and removes only what it surely made. On Windows it does so by the handle that holds an entry, and on
// Linux in a closed folder where nobody else finds an entry. Where neither can be had, and there also for the way back, nothing
// is copied. An undo removes the hidden copy only when every entry in it is as Packdeck left it, and names one that is not. It
// leaves the folders above the copy, since one that is empty could be somebody's. Once the copy is at its place, Packdeck
// removes nothing of it, since no check could tell for sure that nobody changed it: a later failure names it instead.
function copyToOtherDisk(home: string, from: string, to: string, { name, returns, confirm, verify, record, explain = (error) => error }: DiskCopy): void {
  const beside = path.dirname(to), windows = process.platform === "win32";
  const refuse = refuseCopy(beside);
  const back = path.dirname(from), refuseBack: Refuse = (why) => new MoveRefusedError(`Packdeck could not put it back in ${back} later (${why}), so it moved nothing`, "REFUSED");
  // Nothing goes to another folder that somebody puts at one of these two places from here on.
  const own: Own = new Map(), known = entityIdentity(beside), knownBack = entityIdentity(back);
  const closed = windows ? undefined : closedFolder(beside, known, refuse), rooms = closed ? [closed] : [];
  const copy = closed ? path.join(closed.file, randomUUID()) : hiddenIn(beside);
  let left = closed?.file ?? copy, begun = false, recorded = false, compromised = false;
  let placed: string | null | undefined;
  const confirmClosed = () => {
    if (!closed) return;
    const last = left;
    left = closed.file;
    closed.confirm();
    left = last;
  };
  const inside: Inside = (folder, step) => {
    if (folder === beside) return within(beside, known, step);
    confirmClosed();
    return folder === closed?.file ? closed.enter(step) : within(folder, own.get(folder)?.made, step);
  };
  const confirmCopy = () => {
    confirmClosed();
    confirmMade(copy, own);
    checkWriteRoute(copy);
  };
  // A copy that is no longer there although Packdeck made it went somewhere with somebody, so that one is named too.
  const removeCopy = () => {
    if (begun && (own.size || fs.lstatSync(copy, { throwIfNoEntry: false }))) {
      try {
        checkWriteRoute(copy);
        confirmClosed();
        removeMade(copy, own, inside, (file) => { left = file; });
        own.clear();
      } catch (error) {
        compromised = true;
        throw error;
      }
    }
    left = "";
  };
  try {
    confirm();
    checkWriteRoute(to);
    const original = stampOf(from), info = fs.lstatSync(from);
    confirmDisk(beside, known, refuse);
    if (returns) {
      confirmDisk(back, knownBack, refuseBack);
      if (closed) {
        const trial = closedFolder(back, knownBack, refuseBack);
        rooms.push(trial);
        trial.make(info.isFile());
      }
    }
    if (windows) confirmCarried(from);
    closed?.make(info.isFile());
    begun = true;
    if (info.isDirectory()) {
      copyFolders(from, copy, known, own, inside);
      confirmCopy();
      copyTree(from, copy, confirmCopy, own, inside);
    } else {
      writeNew(from, copy, info, own, inside);
      confirmCopy();
    }
    verify(copy);
    const whole = writeDigest(copy);
    // What somebody changed in the copy by now is found while the copy can still be taken away. On Windows writeNew takes the
    // change time from the finished file, and somebody could have changed the file by then.
    for (const file of own.keys()) if (confirmMade(file, own).isFile() && windows && sumOf(file) !== own.get(file)!.sum) throw lost(file);
    confirm();
    confirmCopy();
    if (fs.lstatSync(to, { throwIfNoEntry: false })) throw taken(to);
    const { made } = own.get(copy)!, hidden = `./${path.relative(beside, copy)}`;
    // Linux moves a folder into another one only while it can be written to.
    let movable: bigint | undefined;
    if (!windows && info.isDirectory() && !(info.mode & 0o200)) {
      inside(copy, () => fs.chmodSync(".", info.mode | 0o200));
      note(own, copy);
      movable = confirmMade(copy, own).mode;
    }
    inside(beside, () => {
      // Linux moves whatever has that name by then, so nothing comes between this look and the step.
      confirmClosed();
      try {
        if (windows) giveName(copy, whichOf(made!), to);
        else if (info.isDirectory()) fs.renameSync(hidden, inFolder(to));
        // A rename would replace a file, and a second name replaces nothing.
        else fs.linkSync(hidden, inFolder(to));
      } catch (error) {
        // PowerShell can also end late, with the copy at its place.
        if (windows && entityIdentity(to) === made) return;
        if (fs.lstatSync(to, { throwIfNoEntry: false })) throw taken(to);
        throw error instanceof WindowsEntryError && !error.code ? lost(copy) : error;
      }
    });
    placed = made;
    closed?.look();
    if (windows || info.isDirectory()) own.clear();
    // The second name moved the change time on.
    else note(own, copy);
    if (movable !== undefined) within(to, placed, () => {
      // By now anybody can find the folder, and give it a mode of their own.
      if (fs.lstatSync(".", { bigint: true }).mode !== movable) throw lost(to);
      fs.chmodSync(".", info.mode);
    });
    removeCopy();
    record.save();
    recorded = true;
    // The original goes next, so nothing may be missing from the copy by now, nor be new in the original, not even something
    // that changed after its turn to be read. The copy is looked at last: what it loses while Packdeck looks at the original
    // is then nowhere else.
    const installed = stampOf(to);
    for (const place of [to, from]) if (writeDigest(place) !== whole) throw changed(place);
    for (const [place, stamp] of [[from, original], [to, installed]] as const) if (stampOf(place) !== stamp) throw changed(place);
    confirm();
    confirmOwn(to, placed);
  } catch (error) {
    if (closed && error instanceof MoveRefusedError && error.message.startsWith(`${closed.file}${path.sep}`)) compromised = true;
    const cause = explain(error);
    const copied = entityIdentity(to) === placed
      ? `Packdeck left its copy of ${name} at ${to}. Check it and move it away before you try again`
      : `Packdeck no longer finds its copy of ${name} at ${to}, and left what is there as it is`;
    undoOrReport(
      placed === undefined ? cause : new PackdeckError(`${cause instanceof Error ? cause.message : String(cause)}. ${copied}`, { cause: error }),
      () => `Packdeck could not clean up its copy of ${name}. Check ${recorded ? path.join(home, "disabled") : left}.`,
      () => {
        if (recorded) record.undo();
        removeCopy();
        // Nothing of the copy is there any more once it is at its place.
        left = placed === undefined ? rooms.find((room) => room.look() === "unsure")?.file ?? "" : "";
        if (left) throw lost(left);
      },
      () => {
        const stay = rooms.filter((room) => !(compromised && room === closed) && room.look() === "closed" && room.isNew() && !left.startsWith(room.file)).map((room) => room.file);
        return stay.length ? `Packdeck left its hidden folder${stay.length > 1 ? "s" : ""} at ${stay.join(" and ")}` : "";
      },
    );
  } finally {
    if (compromised) closed?.spoil();
    const stand = rooms.map((room) => room.look());
    // Linux can give the same time to changes up to 10 ms apart. Whatever comes after this wait has another one than the last look
    // kept, and what came before it has been reported.
    if (stand.includes("closed")) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    for (const room of rooms) room.end();
  }
}

// Called before a folder is copied to another disk. check throws once that folder or one above it is another one, or it
// holds anything else, .git included, since an edit made meanwhile may be in no other place.
function asCopied(directory: string): { check: () => void; remove: () => void } {
  const route = () => {
    const folders: Array<string | null> = [];
    for (let file = path.resolve(directory); ; file = path.dirname(file)) {
      folders.push(identity(file));
      if (file === path.dirname(file)) return folders.join();
    }
  };
  const found = route(), held = writeDigest(directory);
  const confirm = (same: boolean) => {
    if (!same || route() !== found) throw new PackdeckError(`${directory} changed while Packdeck copied it, so Packdeck left it there`, "CONFLICT");
  };
  return { check: () => confirm(writeDigest(directory) === held), remove: () => removeTree(directory, true, () => confirm(true)) };
}

export function isStrictDescendant(child: string, parent: string): boolean {
  const c = normalizePath(child);
  const p = normalizePath(parent);
  return c !== p && c.startsWith(p.endsWith(path.sep) ? p : p + path.sep);
}

function nestedSlotName(rel: string): string {
  const norm = rel.replaceAll("\\", "/");
  const base = path.basename(norm).toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-|-$/g, "").slice(0, 32) || "skill";
  const key = process.platform === "win32" ? norm.toLowerCase() : norm;
  const digest = createHash("sha256").update(key).digest("hex").slice(0, 12);
  return `${base}-${digest}`;
}

// Primary path matches the skill's relative path; the flat .nested slot is used only when the primary path
// overlaps a recorded quarantined skill (such as an outer skill moved after a skill inside it), or holds only
// closed folders that moves to another disk left there.
export function skillQuarantinePaths(home: string, rootId: string, rel: string): { primary: string; nested: string } {
  const norm = rel.replaceAll("\\", "/");
  return {
    primary: path.join(home, "disabled", rootId, ...norm.split("/")),
    nested: path.join(home, "disabled", NESTED_QUARANTINE_DIR, rootId, nestedSlotName(norm)),
  };
}

function pathDepth(target: string): number {
  return path.resolve(target).split(path.sep).filter(Boolean).length;
}

// Outer skills restore before skills inside them so each folder moves back whole when restored together.
export function orderQuarantineRestores<T extends { originalPath: string }>(entries: readonly T[]): T[] {
  return [...entries].sort((a, b) => pathDepth(a.originalPath) - pathDepth(b.originalPath));
}

// A closed folder stays where a skill inside this one was once moved to another disk, and would keep this one from its place for
// good. Packdeck neither removes nor opens it, so what is there by any other name, or cannot be listed, still counts as taken.
function holdsOnlyClosed(folder: string): boolean {
  try {
    const entries = fs.readdirSync(folder, { withFileTypes: true });
    return entries.length > 0 && entries.every((entry) => entry.isDirectory() && (entry.name === ".packdeck-move" || holdsOnlyClosed(path.join(folder, entry.name))));
  } catch {
    return false;
  }
}

function chooseQuarantinePath(home: string, rootId: string, rel: string, manifest: readonly QuarantineEntry[]): string {
  const { primary, nested } = skillQuarantinePaths(home, rootId, rel);
  const primaryNorm = normalizePath(primary);
  // Use the disjoint .nested slot whenever a recorded non-link entry overlaps the primary path or only closed
  // folders are there, leaving any unrelated entry already inside the primary folder untouched.
  const overlapsRecorded = manifest.some(
    (entry) =>
      !entry.isSymlink &&
      (normalizePath(entry.quarantinePath) === primaryNorm ||
        isStrictDescendant(primary, entry.quarantinePath) ||
        isStrictDescendant(entry.quarantinePath, primary)),
  );
  return overlapsRecorded || (!isLink(primary) && holdsOnlyClosed(primary)) ? nested : primary;
}

// Removes empty shell directories created when an inner skill was restored while an outer skill stayed quarantined.
export function pruneQuarantinedAncestors(home: string, originalPath: string): void {
  const manifest = loadQuarantine(home);
  const ancestors = manifest
    .filter((entry) => !entry.isSymlink && isStrictDescendant(originalPath, entry.originalPath))
    .sort((a, b) => path.resolve(a.originalPath).length - path.resolve(b.originalPath).length);
  if (ancestors.length === 0) return;
  const outermost = path.resolve(ancestors[0].originalPath);
  pruneEmptyDirs(path.dirname(originalPath), path.dirname(outermost));
}

export function quarantineSkill(
  home: string,
  skill: SkillRecord,
  allSkills: SkillRecord[],
  allowRoots: string[],
  harness?: string,
  routes = switchRoutes(skill.directory),
  // Whether the person asked to switch this skill off though its folder links to another skill.
  anyway = false,
): QuarantineEntry {
  if (skill.system) {
    throw new PackdeckError(`Built-in system skill ${skill.name} cannot be quarantined`, "REFUSED");
  }
  if (skill.unreadable) throw new PackdeckError(unreadableDetail(skill), "RUNTIME_ERROR");
  const rel = skill.relativePath ?? path.basename(skill.directory);
  if (rel === ".") {
    throw new PackdeckError(`Cannot quarantine ${skill.name}: SKILL.md is at the root of the skill folder`, "REFUSED");
  }
  const { rootId } = skillRootMeta(skill);
  const manifest = loadQuarantine(home);
  const existing = manifest.find((entry) => entry.packId === skill.packId && entry.relativePath === rel);
  if (existing) return existing;

  if (!insideRoot(skill.directory, allowRoots)) {
    throw new PackdeckError(`refusing to quarantine outside allowed roots: ${skill.directory}`, "REFUSED");
  }
  const linkedParent = linkedParentDetail(skill);
  if (linkedParent) throw new PackdeckError(linkedParent, "REFUSED");
  const isSymlink = Boolean(skill.isSymlink);
  const confirm = () => routes.confirm(skill.directory, skill.name, isSymlink ? "link" : "folder");
  confirm();
  const targets = activeLinkTargets(allSkills);
  if (!skill.isSymlink) {
    const held = unopenedInsideDetail(skill);
    if (held) throw new PackdeckError(held, "RUNTIME_ERROR");
    const norm = normalizePath(skill.directory);
    const linkedBy = targets.get(norm);
    if (linkedBy?.length) {
      throw new PackdeckError(`Cannot quarantine ${skill.name} because ${linkedBy[0]} links to it`, "REFUSED");
    }
    if (skill.holdsSkill || allSkills.some((other) => liesInside(skill, other))) {
      throw new PackdeckError(`Cannot quarantine ${skill.name} because it contains nested skills`, "REFUSED");
    }
    const linked = linkedInsideDetail(skill);
    if (linked && !anyway) throw new PackdeckError(linked, "REFUSED");
  }

  const quarantinePath = chooseQuarantinePath(home, rootId, rel, manifest);
  checkWriteRoute(skill.directory);
  checkWriteRoute(quarantinePath);
  const checkFree = () => {
    if (fs.existsSync(quarantinePath) || isLink(quarantinePath)) {
      throw SkillStaysOnError.withCode("CONFLICT", `${quarantinePath} already exists, so Packdeck could not move the skill's folder there`);
    }
  };
  checkFree();
  const symlinkTarget = isSymlink ? fullTarget(skill.directory, fs.readlinkSync(skill.directory)) : undefined;
  const sha256 = hashSkill(skill.directory);
  const heldInside = isSymlink
    ? []
    : manifest
      .filter((item) => isStrictDescendant(item.originalPath, skill.directory))
      .map((item) => path.relative(path.resolve(skill.directory), path.resolve(item.originalPath)).split(path.sep).join("/"))
      .sort();
  const entry: QuarantineEntry = {
    id: `${skill.packId}:${rel}`,
    ...(harness ? { harness } : {}),
    rootId,
    packId: skill.packId,
    relativePath: rel,
    name: skill.name,
    originalPath: skill.directory,
    quarantinePath,
    isSymlink,
    ...(symlinkTarget ? { symlinkTarget } : {}),
    sha256,
    ...(heldInside.length > 0 ? { heldInside } : {}),
  };

  if (isSymlink) {
    saveQuarantine(home, [...manifest, entry]);
    try {
      removeLink(skill.directory, confirm);
    } catch (error) {
      undoOrReport(error, `The switch record for ${skill.directory} could not be undone. Check ${path.join(home, "disabled", "manifest.json")}.`,
        () => saveQuarantine(home, manifest));
    }
    return entry;
  }

  fs.mkdirSync(path.dirname(quarantinePath), { recursive: true });
  checkWriteRoute(quarantinePath);
  checkFree();
  confirm();
  try {
    fs.renameSync(skill.directory, quarantinePath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "EXDEV") throw error;
    // Cross-device fallback: read everything, copy, verify digest, record manifest, and only then remove source.
    // The reading comes first to tell a file that cannot be read, which leaves only this skill on, from a copy that
    // cannot be written, which stops the switch.
    const unreadable = unreadableDetailIn(skill.directory);
    if (unreadable) {
      throw SkillStaysOnError.withCode("RUNTIME_ERROR", `${unreadable}, so it could not copy the skill's folder to ${path.join(home, "disabled")}, which is on another disk`);
    }
    checkFree();
    copyToOtherDisk(home, skill.directory, quarantinePath, {
      name: skill.name,
      confirm: () => {
        checkWriteRoute(quarantinePath);
        confirm();
      },
      verify: (copy) => {
        if (!sha256 || hashSkill(copy) !== sha256) throw new SkillStaysOnError(`Quarantine copy verification failed for ${skill.name}; original folder left intact`);
      },
      explain: (error) => error instanceof MoveRefusedError ? SkillStaysOnError.withCode(error.cliCode, error.message) : error,
      record: { save: () => saveQuarantine(home, [...manifest, entry]), undo: () => saveQuarantine(home, manifest) },
    });
    let firstFailure: unknown;
    try {
      removeTree(skill.directory, true, (error) => {
        firstFailure = error;
        confirm();
      });
    } catch (error) {
      const cause = firstFailure ?? error;
      throw new PackdeckError(`${skill.name} is recorded as switched off at ${quarantinePath}, but removal of ${skill.directory} did not finish: ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
    }
    return entry;
  }
  try {
    saveQuarantine(home, [...manifest, entry]);
  } catch (error) {
    undoOrReport(error, `${skill.name} stays switched off at ${quarantinePath} without a saved switch record.`, () => {
      routes.confirm(skill.directory, skill.name, "parents");
      moveInto(quarantinePath, skill.directory);
    });
  }
  return entry;
}

function validHeldRelative(rel: string): string | null {
  if (typeof rel !== "string" || !rel || rel.includes("\0") || rel.includes("\\") || path.isAbsolute(rel)) return null;
  const parts = rel.split("/");
  if (parts.some((part) => !part || part === "." || part === "..")) return null;
  return parts.join("/");
}

function relKey(rel: string): string {
  return process.platform === "win32" ? rel.toLowerCase() : rel;
}

// Inner skills recorded on entry that are no longer quarantined (already switched back on).
function restoredHeldPaths(entry: QuarantineEntry, manifest: readonly QuarantineEntry[]): string[] {
  if (!entry.heldInside?.length) return [];
  const stillHeld = new Set(
    manifest
      .filter((item) => item.id !== entry.id && isStrictDescendant(item.originalPath, entry.originalPath))
      .map((item) => relKey(path.relative(path.resolve(entry.originalPath), path.resolve(item.originalPath)).split(path.sep).join("/"))),
  );
  const out: string[] = [];
  for (const raw of entry.heldInside) {
    const clean = validHeldRelative(raw);
    if (!clean) return [];
    if (!stillHeld.has(relKey(clean))) out.push(clean);
  }
  return out;
}

// What an undo of a restore around inner skills needs. Each step throws before it moves or removes what somebody has put in
// the place of an inner skill, of a folder on the way to one, or where one is to go.
export interface MergeRestoreUndo {
  // The folder the inner skills were in, which an undo gives back to them. clear removes it once nothing can be undone.
  aside: string;
  check: () => void;
  takeOut: () => void;
  putIn: () => void;
  clear: () => void;
}

export function undoMergedRestore(
  home: string,
  entry: QuarantineEntry,
  undo: MergeRestoreUndo,
  routes: ReturnType<typeof switchRoutes>,
): void {
  const { aside } = undo;
  const record = () => {
    const manifest = loadQuarantine(home);
    if (!manifest.some((item) => item.id === entry.id)) saveQuarantine(home, [...manifest, entry]);
  };
  let movedOuter = false;
  try {
    routes.confirm(entry.originalPath, entry.name, "folder");
    checkWriteRoute(entry.originalPath);
    checkWriteRoute(entry.quarantinePath);
    if (fs.existsSync(entry.quarantinePath) || isLink(entry.quarantinePath)) {
      throw new PackdeckError(`Cannot undo restore of ${entry.name}: ${entry.quarantinePath} already exists`, "CONFLICT");
    }
    undo.takeOut();
    fs.mkdirSync(path.dirname(entry.quarantinePath), { recursive: true });
    try {
      moveInto(entry.originalPath, entry.quarantinePath);
      movedOuter = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EXDEV") throw error;
      const source = asCopied(entry.originalPath);
      // The filter keeps Node from copying folders in C++, where on some versions, such as 22.18, a folder it cannot create
      // ends the whole process instead of throwing, so nothing would be undone.
      fs.cpSync(entry.originalPath, entry.quarantinePath, { recursive: true, verbatimSymlinks: true, filter: () => true });
      try {
        if (entry.sha256 && hashSkill(entry.quarantinePath) !== entry.sha256) throw new PackdeckError(`Undo restore copy verification failed for ${entry.name}`);
        source.check();
      } catch (cause) {
        removeTree(entry.quarantinePath, true);
        throw cause;
      }
      source.remove();
      movedOuter = true;
    }
    undo.check();
    moveInto(aside, entry.originalPath);
    routes.replaced(entry.originalPath);
  } catch (error) {
    undoOrReport(error, `Packdeck could not put ${entry.originalPath} back as it was. Check ${aside}.`, movedOuter ? record : () => {
      undo.putIn();
      undo.clear();
    });
  }
  record();
}

// Verifies that an occupied originalPath holds only Packdeck's own already-restored inner skills
// inside plain ancestor directories and does not collide with anything in the quarantined outer folder.
function planMergeRestore(entry: QuarantineEntry, manifest: readonly QuarantineEntry[]): string[] {
  if (entry.isSymlink) {
    throw new PackdeckError(`Cannot restore ${entry.name}: ${entry.originalPath} already exists`, "CONFLICT");
  }
  const restored = restoredHeldPaths(entry, manifest);
  if (restored.length === 0) {
    throw new PackdeckError(`Cannot restore ${entry.name}: ${entry.originalPath} already exists`, "CONFLICT");
  }
  const origStat = fs.lstatSync(entry.originalPath, { throwIfNoEntry: false });
  if (!origStat || origStat.isSymbolicLink() || !origStat.isDirectory()) {
    throw new PackdeckError(`Cannot restore ${entry.name}: ${entry.originalPath} already exists`, "CONFLICT");
  }
  const restoredKeys = new Set(restored.map(relKey));
  const restoredAncestors = new Set<string>();
  for (const rel of restored) {
    const parts = rel.split("/");
    for (let i = 1; i < parts.length; i++) restoredAncestors.add(relKey(parts.slice(0, i).join("/")));
  }

  const present: string[] = [];
  const checkExisting = (dir: string, relDir: string): void => {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    if (entries.length === 0) {
      throw new PackdeckError(`Cannot restore ${entry.name}: ${dir} already exists`, "CONFLICT");
    }
    for (const dirent of entries) {
      const childRel = relDir ? `${relDir}/${dirent.name}` : dirent.name;
      const key = relKey(childRel);
      const childFull = path.join(dir, dirent.name);
      if (restoredKeys.has(key)) {
        present.push(childRel);
        continue;
      }
      if (restoredAncestors.has(key) && !dirent.isSymbolicLink() && dirent.isDirectory()) {
        checkExisting(childFull, childRel);
        continue;
      }
      throw new PackdeckError(`Cannot restore ${entry.name}: ${childFull} already exists`, "CONFLICT");
    }
  };
  checkExisting(entry.originalPath, "");
  if (present.length === 0) {
    throw new PackdeckError(`Cannot restore ${entry.name}: ${entry.originalPath} already exists`, "CONFLICT");
  }

  for (const rel of present) {
    const parts = rel.split("/");
    for (let i = 1; i < parts.length; i++) {
      const prefix = parts.slice(0, i);
      const existing = fs.lstatSync(path.join(entry.quarantinePath, ...prefix), { throwIfNoEntry: false });
      if (existing && (existing.isSymbolicLink() || !existing.isDirectory())) {
        throw new PackdeckError(`Cannot restore ${entry.name}: ${path.join(entry.originalPath, ...prefix)} already exists`, "CONFLICT");
      }
    }
    if (fs.lstatSync(path.join(entry.quarantinePath, ...parts), { throwIfNoEntry: false })) {
      throw new PackdeckError(`Cannot restore ${entry.name}: ${path.join(entry.originalPath, ...parts)} already exists`, "CONFLICT");
    }
  }
  return present;
}

export function checkQuarantineRestore(
  entry: QuarantineEntry,
  allowRoots: string[],
  checkedSet = true,
  manifest: readonly QuarantineEntry[] = [],
): { destination: string; stamp: string; copy: string; merge: boolean; present: string[]; existingDigest?: string } {
  if (!insideRoot(entry.originalPath, allowRoots)) {
    throw new PackdeckError(`refusing to restore outside allowed roots: ${entry.originalPath}`, "REFUSED");
  }
  refuseLeftOut(entry.originalPath);
  checkWriteRoute(entry.originalPath);
  checkWriteRoute(entry.quarantinePath);
  if (entry.isSymlink && !entry.symlinkTarget) {
    throw new PackdeckError(`Cannot restore linked skill ${entry.name}: missing symlink target`, "REFUSED");
  }
  let copy = "-";
  if (!entry.isSymlink) {
    if (!fs.existsSync(entry.quarantinePath)) throw new PackdeckError(`Cannot restore ${entry.name}: quarantined folder is missing`, "NOT_FOUND");
    if (!fs.lstatSync(entry.quarantinePath).isDirectory()) throw new PackdeckError(`Cannot restore ${entry.name}: quarantined folder is not a plain directory`, "REFUSED");
    if (checkedSet) {
      copy = writeDigest(entry.quarantinePath);
      if (entry.sha256 && hashSkill(entry.quarantinePath) !== entry.sha256) throw new PackdeckError(`Cannot restore ${entry.name}: quarantined folder no longer matches the recorded skill`, "CONFLICT");
    }
  }
  const exists = fs.existsSync(entry.originalPath) || isLink(entry.originalPath);
  let present: string[] = [];
  let existingDigest: string | undefined;
  if (exists) {
    present = planMergeRestore(entry, manifest);
    if (checkedSet) existingDigest = writeDigest(entry.originalPath);
  }
  const destination = path.resolve(entry.originalPath);
  const stampParts: unknown[] = [entry.id, destination, entry.quarantinePath, entry.isSymlink, entry.symlinkTarget, entry.sha256, copy];
  if (exists) stampParts.push(existingDigest ?? "merge");
  const stamp = JSON.stringify(stampParts);
  return { destination, stamp, copy, merge: exists, present, ...(existingDigest !== undefined ? { existingDigest } : {}) };
}

type Leftover = { place: string; remove: () => void };
function copiedSource(entry: QuarantineEntry): Leftover {
  const source = asCopied(entry.quarantinePath);
  return {
    place: entry.quarantinePath,
    remove: () => {
      source.check();
      source.remove();
    },
  };
}

// Removes what a restore leaves over, only once its record is saved: until then an undo needs it, and the record would
// name a folder that is gone. Nothing is undone from here on, so each folder that stays is named.
function removeLeftovers(entry: QuarantineEntry, leftovers: Leftover[]): void {
  const failures = leftovers.flatMap(({ place, remove }) => {
    try {
      remove();
      return [];
    } catch (cause) {
      return [{ cause, line: `removal of ${place} did not finish: ${cause instanceof Error ? cause.message : String(cause)}` }];
    }
  });
  if (failures.length > 0) throw new PackdeckError(`${entry.name} is switched on at ${entry.originalPath}, but ${failures.map(({ line }) => line).join("; ")}`, { cause: failures[0].cause });
}

export function restoreQuarantinedSkill(home: string, entry: QuarantineEntry, allowRoots: string[], reviewed?: string, rehearse = false): MergeRestoreUndo | undefined {
  refuseLeftOut(entry.originalPath);
  const journaled = pluginWriteActive();
  const manifest = loadQuarantine(home);
  const { stamp, copy, merge, present, existingDigest } = checkQuarantineRestore(entry, allowRoots, journaled, manifest);
  if (reviewed !== undefined && reviewed !== stamp) throw new PackdeckError(`the checked quarantine restore for ${entry.name} changed; review the set again`, "CONFLICT");
  if (rehearse) {
    if (merge && entry.sha256 && hashSkill(entry.quarantinePath) !== entry.sha256) {
      throw new PackdeckError(`Cannot restore ${entry.name}: quarantined folder no longer matches the recorded skill`, "CONFLICT");
    }
    return undefined;
  }
  ensurePluginDirectory(path.dirname(entry.originalPath));
  const remaining = manifest.filter((item) => item.id !== entry.id);

  if (pluginWriteActive()) {
    const stagedHolds = entry.isSymlink
      ? [heldLink(entry.symlinkTarget!)]
      : merge
        ? [...new Set([...heldIn(entry.quarantinePath), ...heldIn(entry.originalPath)])]
        : heldIn(entry.quarantinePath);
    const staged = preparePluginCopy(path.join(path.dirname(entry.originalPath), `.packdeck-restore-${randomUUID()}`), stagedHolds);
    try {
      if (entry.isSymlink) fs.symlinkSync(entry.symlinkTarget!, staged, process.platform === "win32" ? "junction" : "dir");
      else {
        checkWriteRoute(entry.quarantinePath);
        fs.cpSync(entry.quarantinePath, staged, { recursive: true, verbatimSymlinks: true });
        if (writeDigest(staged) !== copy) {
          throw new PackdeckError(`the quarantined copy for ${entry.name} changed before restore`, "CONFLICT");
        }
        for (const rel of present) {
          const parts = rel.split("/");
          const src = path.join(entry.originalPath, ...parts);
          const dst = path.join(staged, ...parts);
          const expectedInner = writeDigest(src);
          fs.mkdirSync(path.dirname(dst), { recursive: true });
          fs.cpSync(src, dst, { recursive: true, verbatimSymlinks: true, force: false, errorOnExist: true });
          if (writeDigest(dst) !== expectedInner) {
            throw new PackdeckError(`the restored skill inside ${entry.name} changed before restore`, "CONFLICT");
          }
        }
      }
      if (checkQuarantineRestore(entry, allowRoots, true, manifest).stamp !== stamp) {
        throw new PackdeckError(`the quarantined copy for ${entry.name} changed before restore`, "CONFLICT");
      }
      replacePluginPath(entry.originalPath, staged, { expected: merge ? existingDigest : "-" });
      if (!entry.isSymlink) replacePluginPath(entry.quarantinePath, undefined, { expected: copy });
    } finally {
      removeTree(staged, true);
    }
    saveQuarantine(home, remaining);
    return undefined;
  }

  if (merge) {
    if (entry.sha256 && hashSkill(entry.quarantinePath) !== entry.sha256) {
      throw new PackdeckError(`Cannot restore ${entry.name}: quarantined folder no longer matches the recorded skill`, "CONFLICT");
    }
    // The folders on the way to the inner skills, each after the one around it. The first is the skill's own.
    const folders = [...new Set(present.flatMap((rel) => rel.split("/").map((_, depth, parts) => parts.slice(0, depth).join("/"))))];
    // Those that the outer skill lacks, which putIn makes. One that is there but cannot be looked at is not among them.
    const lacking = folders.filter((rel) => !fs.lstatSync(path.join(entry.quarantinePath, rel), { throwIfNoEntry: false }));
    // Set the temporary outer shell aside, put the original outer folder back whole (preserving its
    // permissions), then move each already-restored inner skill into it before pruning the shell.
    const aside = path.join(path.dirname(entry.originalPath), `.packdeck-merge-${randomUUID()}`);
    checkWriteRoute(aside);
    fs.renameSync(entry.originalPath, aside);
    const beside = (rel: string) => path.join(aside, rel), within = (rel: string) => path.join(entry.originalPath, rel);
    // Each folder by itself: the ones above can be reached through a link by now and still hold these same ones.
    const kept = new Map<string, string | null>();
    for (const rel of folders) kept.set(beside(rel), identity(beside(rel))).set(within(rel), identity(path.join(entry.quarantinePath, rel)));
    // An inner skill is the same one in both of its places.
    for (const rel of present) kept.set(beside(rel), identity(beside(rel))).set(within(rel), identity(beside(rel)));
    const same = (places: string[]) => {
      for (const place of places) {
        const now = identity(place), before = kept.get(place);
        if (!now || now !== before) throw new PackdeckError(`${place} ${before ? "is no longer the same folder" : "could not be checked"}, so Packdeck left it alone`, "CONFLICT");
      }
    };
    const check = () => same(folders.map(beside));
    const inside: string[] = [], created: string[] = [];
    const checkRoute = (...inner: string[]) => same([...folders.map(beside), ...folders.filter((rel) => !lacking.includes(rel) || created.includes(rel)).map(within), ...inner]);
    const putIn = () => {
      for (const rel of lacking.filter((rel) => !created.includes(rel))) {
        checkRoute();
        fs.mkdirSync(within(rel));
        created.push(rel);
        kept.set(within(rel), identity(within(rel)));
      }
      for (const rel of present.filter((rel) => !inside.includes(rel))) {
        checkRoute(beside(rel));
        moveInto(beside(rel), within(rel));
        inside.push(rel);
      }
    };
    const takeOut = () => {
      // All of them first, so that none moves when another cannot.
      for (const rel of inside) {
        checkRoute(within(rel));
        refuseTaken(within(rel), beside(rel));
      }
      for (const rel of [...inside].reverse()) {
        moveInto(within(rel), beside(rel));
        inside.pop();
      }
      for (const rel of [...created].reverse()) {
        checkRoute();
        fs.rmdirSync(within(rel));
        created.pop();
      }
    };
    const leftovers: Leftover[] = [];
    let crossDevice = false;
    let outerInPlace = false;
    try {
      try {
        moveInto(entry.quarantinePath, entry.originalPath);
        outerInPlace = true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EXDEV") throw error;
        crossDevice = true;
        leftovers.push(copiedSource(entry));
        // The filter is there for the reason undoMergedRestore gives.
        fs.cpSync(entry.quarantinePath, entry.originalPath, { recursive: true, verbatimSymlinks: true, filter: () => true });
        if (entry.sha256 && hashSkill(entry.originalPath) !== entry.sha256) {
          throw new PackdeckError(`Restore copy verification failed for ${entry.name}; quarantined folder left intact`);
        }
        for (const folder of folders.map(within)) kept.set(folder, identity(folder));
      }
      putIn();
      saveQuarantine(home, remaining);
    } catch (error) {
      undoOrReport(error, `Packdeck could not put ${entry.originalPath} back as it was. Check ${aside}.`, () => {
        if (outerInPlace) {
          same([entry.originalPath]);
          refuseTaken(entry.originalPath, entry.quarantinePath);
        }
        takeOut();
        if (crossDevice) {
          if (fs.existsSync(entry.originalPath)) removeTree(entry.originalPath, true);
        } else if (outerInPlace) {
          moveInto(entry.originalPath, entry.quarantinePath);
        }
        check();
        moveInto(aside, entry.originalPath);
      });
    }
    // Each folder by itself, so that one which has anything else in it by now stays.
    const clear = () => removeLeftovers(entry, [{ place: aside, remove: () => {
      check();
      for (const rel of [...folders].reverse()) fs.rmdirSync(beside(rel));
    } }]);
    try {
      removeLeftovers(entry, leftovers);
    } catch (error) {
      undoOrReport(error, `Check ${aside}.`, clear);
    }
    pruneEmptyDirs(path.dirname(entry.quarantinePath), path.join(home, "disabled"));
    return { aside, check, takeOut, putIn, clear };
  }

  // Unset for a finished copy from another disk, since no check could tell that nobody has changed it.
  let undo: (() => void) | undefined;
  const leftovers: Leftover[] = [];
  if (entry.isSymlink) {
    fs.symlinkSync(entry.symlinkTarget!, entry.originalPath, process.platform === "win32" ? "junction" : "dir");
    const made = switchRoutes(entry.originalPath);
    undo = () => removeLink(entry.originalPath, () => made.confirm(entry.originalPath, entry.name, "link"));
  } else {
    try {
      moveInto(entry.quarantinePath, entry.originalPath);
      const made = switchRoutes(entry.originalPath);
      undo = () => {
        made.confirm(entry.originalPath, entry.name, "folder");
        moveInto(entry.originalPath, entry.quarantinePath);
      };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "EXDEV") throw error;
      // The copy takes its place only once it is whole, so cleaning up never reaches a folder somebody else put there.
      const staged = path.join(path.dirname(entry.originalPath), `.packdeck-restore-${randomUUID()}`);
      fs.mkdirSync(staged);
      const made = switchRoutes(staged);
      const confirm = () => made.confirm(staged, entry.name, "folder");
      try {
        leftovers.push(copiedSource(entry));
        // The filter is there for the reason undoMergedRestore gives.
        fs.cpSync(entry.quarantinePath, staged, { recursive: true, verbatimSymlinks: true, filter: () => true });
        if (entry.sha256 && hashSkill(staged) !== entry.sha256) {
          throw new PackdeckError(`Restore copy verification failed for ${entry.name}; quarantined folder left intact`);
        }
        checkQuarantineRestore(entry, allowRoots, false);
        fs.chmodSync(staged, fs.statSync(entry.quarantinePath).mode);
        moveInto(staged, entry.originalPath);
      } catch (cause) {
        undoOrReport(cause, `Packdeck could not clean up its unfinished copy of ${entry.name}. Check ${staged}.`, () => {
          confirm();
          removeTree(staged, true, confirm);
        });
      }
    }
  }
  try {
    saveQuarantine(home, remaining);
  } catch (error) {
    const stays = `${entry.name} stays switched on at ${entry.originalPath}, though its switch record still says it is off.`;
    if (undo) undoOrReport(error, stays, undo);
    throw new PackdeckError(`${error instanceof Error ? error.message : String(error)}. ${stays} Packdeck's own copy is still at ${entry.quarantinePath}.`, { cause: error });
  }
  removeLeftovers(entry, leftovers);
  pruneEmptyDirs(path.dirname(entry.quarantinePath), path.join(home, "disabled"));
  return undefined;
}

export function restoreAllQuarantined(
  home: string,
  allowRoots: string[],
  run?: RestoreRun,
  roots: SkillRoot[] = [],
): { restored: QuarantineEntry[]; failed: Array<{ entry: QuarantineEntry; error: string }> } {
  const scopedAgent = run?.scope.kind === "agent" ? run.scope.agent : null;
  const entries = orderQuarantineRestores([...loadQuarantine(home)].reverse())
    .filter((entry) => scopedAgent === null || quarantineOwnerAgent(entry, roots) === scopedAgent);
  const restored: QuarantineEntry[] = [];
  const failed: Array<{ entry: QuarantineEntry; error: string }> = [];
  for (const entry of entries) {
    try {
      // A listing moved nothing, so a place an earlier entry would have filled still looks empty.
      if (run?.dry && restored.some((earlier) => fills(earlier, entry.originalPath))) {
        throw new PackdeckError(`Cannot restore ${entry.name}: ${entry.originalPath} already exists`, "CONFLICT");
      }
      restoreQuarantinedSkill(home, entry, allowRoots, undefined, run?.dry)?.clear();
      restored.push(entry);
      run?.note("folder", entry.name, entry.originalPath);
    } catch (error) {
      failed.push({ entry, error: error instanceof Error ? error.message : String(error) });
      run?.note("kept", entry.name, entry.originalPath, (error as Error).message);
    }
  }
  return { restored, failed };
}

// Whether putting this folder back would fill the place.
function fills(entry: QuarantineEntry, place: string): boolean {
  const rel = path.relative(path.resolve(entry.originalPath), path.resolve(place));
  if (rel === "") return true;
  return !rel.startsWith("..") && !path.isAbsolute(rel) && fs.lstatSync(path.join(entry.quarantinePath, rel), { throwIfNoEntry: false }) !== undefined;
}

function isLink(target: string): boolean {
  try {
    return fs.lstatSync(target).isSymbolicLink();
  } catch {
    return false;
  }
}

function hashSkill(directory: string): string {
  try {
    const files = listSkillFiles(directory);
    const lines = files.map((file) => {
      const digest = createHash("sha256").update(fs.readFileSync(path.join(directory, file))).digest("hex");
      return `${digest}  ${file}`;
    });
    return createHash("sha256").update(lines.join("\n")).digest("hex");
  } catch {
    return "";
  }
}

function hashFile(filePath: string): string {
  try {
    return createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
  } catch {
    return "";
  }
}

// The number of an entry, and on Linux, which soon gives a number to another one, also its birth time. Elsewhere that time
// does not stay: macOS moves it back to an older modification time, and Windows gives an entry the one of another that had
// its new name seconds ago.
function identityOf(info: fs.BigIntStats): string | null {
  if (info.ino === 0n || !(info.isFile() || info.isDirectory() || info.isSymbolicLink())) return null;
  const kind = info.isSymbolicLink() ? "link" : info.isDirectory() ? "dir" : "file";
  return [kind, info.dev, info.ino, ...(process.platform === "linux" ? [info.birthtimeNs] : [])].join(":");
}

function entityIdentity(file: string): string | null {
  try {
    return identityOf(fs.lstatSync(file, { bigint: true }));
  } catch {
    return null;
  }
}

function assertPlainAncestors(target: string, boundaryRoots: string[], label: string): void {
  const leaf = path.resolve(target);
  const root = boundaryRoots
    .map((candidate) => path.resolve(candidate))
    .filter((candidate) => leaf === candidate || leaf.startsWith(candidate + path.sep))
    .sort((a, b) => b.length - a.length)[0];
  if (!root) throw new PackdeckError(`refusing to quarantine or restore ${label} outside allowed roots: ${target}`, "REFUSED");
  const rel = path.relative(root, path.dirname(leaf));
  const steps = rel ? rel.split(path.sep).filter(Boolean) : [];
  let current = root;
  for (const step of ["", ...steps]) {
    current = step ? path.join(current, step) : current;
    const stat = fs.lstatSync(current, { throwIfNoEntry: false });
    if (!stat) continue;
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new PackdeckError(`Cannot safely switch ${label}: parent path ${current} is a link or not a plain directory`, "REFUSED");
    }
  }
}

// Names the subagent, hook or command, which the system's own error does not.
function entitySwitchError(name: string, error: unknown): PackdeckError {
  if (error instanceof PackdeckError) return error;
  return new PackdeckError(`Cannot switch ${name}: ${error instanceof Error ? error.message : String(error)}`, { cause: error, code: cliCodeOf(error) });
}

// Names what cannot be read of one that goes to another disk, since nothing of it goes there then.
function unreadableError(name: string, from: string, to: string, cause?: unknown): PackdeckError | undefined {
  const unreadable = unreadableDetailIn(from);
  return unreadable === undefined ? undefined : entitySwitchError(name, new Error(`${unreadable}, so it could not copy ${path.basename(from)} to ${path.dirname(to)}, which is on another disk`, { cause }));
}

function makeParent(name: string, file: string): void {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
  } catch (error) {
    throw entitySwitchError(name, error);
  }
}

function moveEntityToOtherDisk(home: string, entry: EntityQuarantineEntry, from: string, to: string, confirm: () => void, record: DiskCopy["record"]): void {
  copyToOtherDisk(home, from, to, {
    name: entry.name,
    returns: to === entry.quarantinePath,
    confirm,
    record,
    verify: (copy) => {
      if (entry.sha256 && (entry.isDirectory ? hashSkill(copy) : hashFile(copy)) !== entry.sha256) {
        throw new PackdeckError(`Cannot switch ${entry.name}: its copy does not match ${from}, which is left as it was`);
      }
    },
    explain: (error) => (error instanceof PackdeckError ? undefined : unreadableError(entry.name, from, to, error)) ?? entitySwitchError(entry.name, error),
  });
  try {
    removeTree(from, true, confirm);
  } catch (error) {
    throw new PackdeckError(
      `${entry.name} is ${to === entry.quarantinePath ? "recorded as switched off" : "switched back on"} at ${to}, but removal of ${from} did not finish: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
}

export interface QuarantineEntityInput {
  entityKind: "hook" | "agent" | "command";
  id: string;
  rootId: string;
  packId: string;
  relativePath: string;
  name: string;
  targetPath: string;
  harness?: HarnessId;
  harnesses?: HarnessId[];
  metadata?: EntityQuarantineEntry["metadata"];
}

// Where a switch moves a hook, subagent or command file to; null for a relative path that names nothing.
function movedPlace(home: string, entityKind: EntityQuarantineEntry["entityKind"], rootId: string, relativePath: string): string | null {
  const bucket = entityKind === "hook" ? "hooks" : entityKind === "command" ? "commands" : "agents";
  const safeRel = relativePath.replace(/^[\\/]+/, "").split(/[\\/]+/).filter((part) => part && part !== "." && part !== "..").join(path.sep);
  return safeRel ? path.join(home, "disabled", bucket, rootId, safeRel) : null;
}

export const PATH_REFUSED = {
  agent: "its path is outside allowed agent folders, linked, or not a plain markdown file",
  command: "its path is outside allowed command folders, linked, or not a plain markdown file",
};

// The file a saved profile reads one of the person's own subagents or commands from, and the folder it is reached from
// without a link: the one in its agent's folder or, while it is switched off, the one Packdeck moved away. That one comes
// with movedSha256, the digest Restore holds what was moved to, empty when the record has none so that no file matches it.
// A profile holds a command to it and publishes a subagent without it: the digest of one kept as a folder covers files no
// profile publishes, and a change to one of those must not take the subagent from its profiles. unread is whichever of the
// two Packdeck could not look at, such as in a folder that cannot be entered, with the error, and off how the notice about
// it starts when the file is switched off or Packdeck cannot tell. why says what to tell the person when there is none of
// these, and maybeOff that the file is switched off or that Packdeck cannot tell.
export function profileOwnFile(kind: "agent" | "command", home: string, homes: Homes, packId: string, relativePath: string, allowRoots?: string[]): { file: string; root: string; movedSha256?: string } | { why: string; maybeOff?: true } | { unread: Map<string, unknown>; off: string } {
  const place = (kind === "agent" ? installedAgentPlace : installedCommandPlace)(homes, packId, relativePath, allowRoots);
  const refused = { why: PATH_REFUSED[kind] };
  if (!place) return refused;
  const look = (file: string, root: string) => {
    let blocked: unknown = null;
    const plain = routeLeaf(file, root, undefined, (error) => { if (!isGone(error)) blocked = error; })?.isFile() === true;
    return { plain, unread: blocked ? new Map([[file, blocked]]) : null };
  };
  const { plain, unread } = look(place.file, place.root);
  if (plain) return place;
  const missing = missingPlainly(place.file, place.root);
  let entry: EntityQuarantineEntry | undefined;
  try {
    // A subagent kept as a folder is recorded by that folder, and the profile names the agent.md in it.
    entry = loadEntityQuarantine(home).find((item) => item.entityKind === kind && item.originalPath === (item.isDirectory ? path.dirname(place.file) : place.file));
  } catch (error) {
    // Thrown on, this would stop every switch of a profile, and Restore before it puts anything back.
    const unsure = `Packdeck could not read its record of switched-off files (${error instanceof Error ? error.message : String(error)})`;
    return unread ? { unread, off: `${unsure}, and ` } : { why: `${missing ? "it is not in its folder" : refused.why}, and ${unsure}`, maybeOff: true };
  }
  if (unread) return { unread, off: entry ? "it is switched off, and " : "" };
  if (!entry) return refused;
  // The moved copy is not used either then, as Restore will not put it back over what is there.
  if (!missing) return { why: `it is switched off, and something else, such as a link or a folder, has taken its place at ${place.file}`, maybeOff: true };
  // Worked out again and not taken from the record, which an edit could point at another file and which may spell home in
  // another way than Restore does.
  const file = movedPlace(home, kind, packId.slice("installed:".length), path.relative(place.root, place.file));
  const root = path.join(home, "disabled");
  const moved = file ? look(file, root) : null;
  if (moved?.unread) return { unread: moved.unread, off: "it is switched off, and " };
  if (!file || !moved?.plain) return { why: `it is switched off, and Packdeck has no plain copy of its file at ${file}`, maybeOff: true };
  return { file, root, movedSha256: entry.sha256 ?? "" };
}

export function checkEntityQuarantine(home: string, input: QuarantineEntityInput, allowRoots: string[]) {
  const target = path.resolve(input.targetPath);
  if (!insideRoot(target, allowRoots)) {
    throw new PackdeckError(`refusing to quarantine outside allowed roots: ${target}`, "REFUSED");
  }
  assertPlainAncestors(target, allowRoots, input.name);

  const lstat = fs.lstatSync(target, { throwIfNoEntry: false });
  if (!lstat) throw new PackdeckError(`Cannot quarantine ${input.name}: ${target} does not exist`, "NOT_FOUND");
  const isSymlink = lstat.isSymbolicLink();
  let isDirectory = lstat.isDirectory();
  if (isSymlink) {
    try {
      isDirectory = fs.statSync(target).isDirectory();
    } catch {
      isDirectory = false;
    }
  } else if (!lstat.isFile() && !lstat.isDirectory()) {
    throw new PackdeckError(`Cannot quarantine ${input.name}: ${target} is not a plain file, directory, or symlink`, "REFUSED");
  }

  const beforeId = entityIdentity(target);
  const confirmTarget = () => {
    if (!beforeId || entityIdentity(target) !== beforeId) {
      throw new PackdeckError(`Cannot switch ${input.name}: ${target} changed while being quarantined; refresh and try again`, "CONFLICT");
    }
  };

  const quarantinePath = movedPlace(home, input.entityKind, input.rootId, input.relativePath);
  if (!quarantinePath) throw new PackdeckError(`Cannot quarantine ${input.name}: invalid relative path`, "REFUSED");
  checkWriteRoute(target);
  checkWriteRoute(quarantinePath);
  if (fs.existsSync(quarantinePath) || isLink(quarantinePath)) {
    throw new PackdeckError(`Quarantine destination already exists for ${input.name}: ${quarantinePath}`, "CONFLICT");
  }

  const rawLink = isSymlink ? fs.readlinkSync(target) : undefined;
  const symlinkTarget = rawLink && fullTarget(target, rawLink);
  const sha256 = isSymlink ? "" : isDirectory ? hashSkill(target) : hashFile(target);
  if (!isSymlink && !sha256) {
    throw new PackdeckError(`Cannot quarantine ${input.name}: ${unreadableDetailIn(target) ?? "failed to compute SHA-256 digest"}`);
  }

  const entry: EntityQuarantineEntry = {
    entityKind: input.entityKind,
    ...(input.harness ? { harness: input.harness } : {}),
    ...(input.harnesses && input.harnesses.length > 0 ? { harnesses: [...new Set(input.harnesses)] } : {}),
    id: input.id,
    rootId: input.rootId,
    packId: input.packId,
    relativePath: input.relativePath,
    name: input.name,
    originalPath: target,
    quarantinePath,
    isDirectory,
    isSymlink,
    ...(symlinkTarget ? { symlinkTarget } : {}),
    sha256,
    ...(input.metadata ? { metadata: input.metadata } : {}),
  };

  return { entry, confirmTarget, rawLink };
}

export function quarantineEntity(
  home: string,
  input: QuarantineEntityInput,
  allowRoots: string[],
): EntityQuarantineEntry {
  const manifest = loadEntityQuarantine(home);
  const existing = manifest.find((entry) => entry.entityKind === input.entityKind && entry.id === input.id);
  if (existing) return existing;

  const { entry, confirmTarget } = checkEntityQuarantine(home, input, allowRoots);
  const { originalPath: target, quarantinePath, isSymlink } = entry;
  if (isSymlink) {
    saveEntityQuarantine(home, [...manifest, entry]);
    try {
      removeLink(target, confirmTarget);
    } catch (error) {
      undoOrReport(
        error,
        `The switch record for ${target} could not be undone. Check ${path.join(home, "disabled", "entities.json")}.`,
        () => saveEntityQuarantine(home, manifest),
      );
    }
    return entry;
  }

  makeParent(input.name, quarantinePath);
  const confirm = () => {
    checkWriteRoute(quarantinePath);
    confirmTarget();
  };
  confirm();
  try {
    fs.renameSync(target, quarantinePath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "EXDEV") throw error;
    moveEntityToOtherDisk(home, entry, target, quarantinePath, confirm, {
      save: () => saveEntityQuarantine(home, [...manifest, entry]),
      undo: () => saveEntityQuarantine(home, manifest),
    });
    return entry;
  }

  try {
    saveEntityQuarantine(home, [...manifest, entry]);
  } catch (error) {
    undoOrReport(error, `${input.name} stays switched off at ${quarantinePath} without a saved switch record.`, () => {
      assertPlainAncestors(target, allowRoots, input.name);
      moveInto(quarantinePath, target);
    });
  }
  return entry;
}

export function assertEntityRestoreRoute(entry: EntityQuarantineEntry, allowRoots: string[]): void {
  if (!insideRoot(entry.originalPath, allowRoots)) {
    throw new PackdeckError(`refusing to restore outside allowed roots: ${entry.originalPath}`, "REFUSED");
  }
  assertPlainAncestors(entry.originalPath, allowRoots, entry.name);
  checkWriteRoute(entry.originalPath);
  checkWriteRoute(entry.quarantinePath);
}

export function checkEntityRestore(entry: EntityQuarantineEntry, allowRoots: string[]): void {
  refuseLeftOut(entry.originalPath);
  assertEntityRestoreRoute(entry, allowRoots);
  if (fs.existsSync(entry.originalPath) || isLink(entry.originalPath)) {
    throw new PackdeckError(`Cannot restore ${entry.name}: ${entry.originalPath} already exists`, "CONFLICT");
  }
  if (entry.isSymlink) {
    if (!entry.symlinkTarget) throw new PackdeckError(`Cannot restore linked ${entry.entityKind} ${entry.name}: missing symlink target`, "REFUSED");
  } else {
    const qStat = fs.lstatSync(entry.quarantinePath, { throwIfNoEntry: false });
    if (!qStat) throw new PackdeckError(`Cannot restore ${entry.name}: quarantined copy is missing`, "NOT_FOUND");
    if (entry.isDirectory && !qStat.isDirectory()) {
      throw new PackdeckError(`Cannot restore ${entry.name}: quarantined copy is not a plain directory`, "REFUSED");
    }
    if (!entry.isDirectory && !qStat.isFile()) {
      throw new PackdeckError(`Cannot restore ${entry.name}: quarantined copy is not a plain file`, "REFUSED");
    }
    // Every move records a digest, so a record without one was changed since.
    if (!entry.sha256 && entry.entityKind === "command") throw new PackdeckError(`Cannot restore ${entry.name}: Packdeck's record has no SHA-256 digest to check the quarantined copy against`, "CONFLICT");
    if (entry.sha256) {
      const actual = entry.isDirectory ? hashSkill(entry.quarantinePath) : hashFile(entry.quarantinePath);
      if (actual !== entry.sha256) {
        const unreadable = unreadableDetailIn(entry.quarantinePath);
        throw new PackdeckError(`Cannot restore ${entry.name}: ${unreadable ?? "quarantined copy no longer matches the recorded SHA-256 digest"}`, unreadable === undefined ? "CONFLICT" : "RUNTIME_ERROR");
      }
    }
  }
}

// What can be seen of an entry, and of the place on another disk that it goes back to, that would keep it from going there, for the
// list of what Restore will do. The list does not tell a full disk, or anything else that shows only as Packdeck writes there or
// watches the folder. Nor does it tell, on any disk, that nobody may write at that place.
function checkWayBack({ name, isSymlink, isDirectory, quarantinePath, originalPath }: EntityQuarantineEntry): void {
  if (isSymlink) return;
  const beside = path.dirname(originalPath);
  // Restore makes the folders that are missing, which puts them on the disk of the nearest one that is there.
  let there = beside;
  while (!fs.existsSync(there) && there !== path.dirname(there)) there = path.dirname(there);
  try {
    there = fs.realpathSync(there);
    if (fs.lstatSync(there, { bigint: true }).dev === fs.lstatSync(quarantinePath, { bigint: true }).dev) return;
    // Restore names this ahead of any other reason.
    const unreadable = unreadableError(name, quarantinePath, originalPath);
    if (unreadable) throw unreadable;
    const refuse = refuseCopy(beside);
    confirmDisk(there, entityIdentity(there), refuse);
    if (process.platform === "win32") {
      confirmCarried(quarantinePath);
      if (isDirectory) foldersOf(quarantinePath);
    } else closedFolder(beside, null, refuse).check();
  } catch (error) {
    throw entitySwitchError(name, error);
  }
}

export function restoreQuarantinedEntity(home: string, entry: EntityQuarantineEntry, allowRoots: string[]): void {
  checkEntityRestore(entry, allowRoots);
  const manifest = loadEntityQuarantine(home);
  const record = {
    save: () => saveEntityQuarantine(home, manifest.filter((item) => !(item.entityKind === entry.entityKind && item.id === entry.id))),
    undo: () => saveEntityQuarantine(home, manifest),
  };
  if (entry.isSymlink) {
    fs.mkdirSync(path.dirname(entry.originalPath), { recursive: true });
    fs.symlinkSync(
      entry.symlinkTarget!,
      entry.originalPath,
      entry.isDirectory ? (process.platform === "win32" ? "junction" : "dir") : "file",
    );
  } else {
    makeParent(entry.name, entry.originalPath);
    try {
      fs.renameSync(entry.quarantinePath, entry.originalPath);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "EXDEV") throw error;
      moveEntityToOtherDisk(home, entry, entry.quarantinePath, entry.originalPath, () => assertEntityRestoreRoute(entry, allowRoots), record);
      return pruneEmptyDirs(path.dirname(entry.quarantinePath), path.join(home, "disabled"));
    }
  }
  record.save();
  pruneEmptyDirs(path.dirname(entry.quarantinePath), path.join(home, "disabled"));
}

// One part of a switch. run does it and gives what undoes it, when it can be undone after a later part fails.
export interface SwitchStep { id: string; run: () => (() => void) | void }

// Checks the move of one file into or out of the folder for switched-off files. Gives the move, or null when the file is
// already as asked.
export function checkedMove(home: string, input: QuarantineEntityInput, { enabled, quarantined }: { enabled: boolean; quarantined?: boolean }, allowRoots: string[]): SwitchStep["run"] | null {
  // Keep the exact record for the inverse move. A fresh scan could pick up a different file at the same path.
  const held = loadEntityQuarantine(home).find((entry) => entry.entityKind === input.entityKind && entry.id === input.id);
  if (!enabled) {
    if (quarantined) return null;
    if (held) throw new PackdeckError("another copy is already switched off", "CONFLICT");
    const { confirmTarget, rawLink } = checkEntityQuarantine(home, input, allowRoots);
    return () => {
      confirmTarget();
      const entry = quarantineEntity(home, input, allowRoots);
      // The saved record resolves a relative link for Restore. An undo must put back its original spelling.
      const original = entry.isSymlink && rawLink ? { ...entry, symlinkTarget: rawLink } : entry;
      return () => restoreQuarantinedEntity(home, original, allowRoots);
    };
  }
  if (!held && quarantined) throw new PackdeckError(`quarantined ${input.entityKind} record missing`, "NOT_FOUND");
  if (!held) return null;
  checkEntityRestore(held, allowRoots);
  return () => {
    const digest = held.isSymlink ? undefined : writeDigest(held.quarantinePath);
    restoreQuarantinedEntity(home, held, allowRoots);
    return () => {
      const file = held.originalPath;
      // Windows gives a folder link back with a separator added to its target, so compare where the links lead.
      const leads = (target = "") => path.resolve(path.dirname(file), target);
      if (held.isSymlink ? leads(fs.readlinkSync(file)) !== leads(held.symlinkTarget) : writeDigest(file) !== digest) {
        throw new PackdeckError(`${file} changed after restore`, "CONFLICT");
      }
      quarantineEntity(home, { ...held, targetPath: file }, allowRoots);
    };
  };
}

// A write can still fail after every check, so each step stays reversible until the last one is done.
export function runAllOrNone(steps: SwitchStep[]): void {
  const undo: Array<{ id: string; run: () => void }> = [];
  let current = "";
  try {
    for (const { id, run } of steps) {
      current = id;
      const back = run();
      if (back) undo.push({ id, run: back });
    }
  } catch (error) {
    const left: string[] = [];
    for (const { id, run } of undo.reverse()) {
      try {
        run();
      } catch (failure) {
        left.push(`${id} could not be put back: ${failure instanceof Error ? failure.message : String(failure)}`);
      }
    }
    // A step can report that a copy or a switch record remains. Do not promise that nothing moved in that case.
    const reason = `${current} cannot be switched: ${error instanceof Error ? error.message : String(error)}`;
    throw new PackdeckError([reason, ...left].join("; "), { cause: error, code: left.length > 0 ? "RUNTIME_ERROR" : cliCodeOf(error) });
  }
}

export function restoreAllQuarantinedEntities(
  home: string,
  allowRoots: string[],
  run: RestoreRun | undefined,
  readers: (entry: EntityQuarantineEntry) => Set<HarnessId>,
): { restored: EntityQuarantineEntry[]; failed: Array<{ entry: EntityQuarantineEntry; error: string }> } {
  const scopedAgent = run?.scope.kind === "agent" ? run.scope.agent : null;
  const entries = [...loadEntityQuarantine(home)].reverse()
    .filter((entry) => scopedAgent === null || exclusiveOwner(entry, readers(entry)) === scopedAgent);
  const restored: EntityQuarantineEntry[] = [];
  const failed: Array<{ entry: EntityQuarantineEntry; error: string }> = [];
  for (const entry of entries) {
    const name = `${entry.entityKind} ${entry.name}`;
    try {
      if (run?.dry && restored.some((earlier) => path.resolve(earlier.originalPath) === path.resolve(entry.originalPath))) {
        throw new PackdeckError(`Cannot restore ${entry.name}: ${entry.originalPath} already exists`, "CONFLICT");
      }
      if (run?.dry) {
        checkEntityRestore(entry, allowRoots);
        checkWayBack(entry);
      } else restoreQuarantinedEntity(home, entry, allowRoots);
      restored.push(entry);
      run?.note("folder", name, entry.originalPath);
    } catch (error) {
      failed.push({ entry, error: error instanceof Error ? error.message : String(error) });
      run?.note("kept", name, entry.originalPath, (error as Error).message);
    }
  }
  return { restored, failed };
}

function pruneEmptyDirs(dir: string, stopAt: string): void {
  const stop = path.resolve(stopAt);
  let current = path.resolve(dir);
  while (isStrictDescendant(current, stop)) {
    try {
      const info = fs.lstatSync(current);
      if (info.isSymbolicLink() || !info.isDirectory()) break;
      if (fs.readdirSync(current).length > 0) break;
      fs.rmdirSync(current);
      current = path.dirname(current);
    } catch {
      break;
    }
  }
}
