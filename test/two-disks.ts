import assert from "node:assert/strict";
import childProcess, { type SpawnSyncOptions } from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import type { TestContext } from "node:test";

// Ahead of any stand-in for another system.
const windows = process.platform === "win32";

// Tells whether a file is in a folder, also one named from the current folder, as a move between disks names what it writes.
const isIn = (folder: string) => (file: string) => path.resolve(file).startsWith(folder + path.sep);

// Puts a folder on a disk of its own as far as moves are concerned: a rename into or out of it is refused the way the
// system refuses one between disks, since a second disk cannot be had on every computer. Everything after that is real.
export function onAnotherDisk(t: TestContext, folder: string): void {
  const inside = isIn(folder);
  const rename = fs.renameSync;
  t.mock.method(fs, "renameSync", (from: string, to: string) => {
    if (inside(from) !== inside(to)) throw Object.assign(new Error("Cross-device rename"), { code: "EXDEV" });
    rename(from, to);
  });
}

// Has a folder on a disk that ignores case, as disks on Windows and macOS do, as far as looking for a name goes: what is
// there under the same name in another case is found.
export function ignoresCase(t: TestContext, folder: string): void {
  const lstat = fs.lstatSync, inside = isIn(folder);
  t.mock.method(fs, "lstatSync", (file: string, options?: fs.StatSyncOptions) => {
    const beside = path.dirname(file);
    const found = !inside(file) || lstat(file, { throwIfNoEntry: false }) || !fs.existsSync(beside)
      ? undefined : fs.readdirSync(beside).find((name) => name.toLowerCase() === path.basename(file).toLowerCase());
    return lstat(found ? path.join(beside, found) : file, options);
  });
}

// What a disk that keeps no time of the last change of a file gives for it: Linux the time of the last writing, which anybody
// can set, and Windows the start of its calendar.
export const changeTimes: { disk: string; changed: (info: fs.BigIntStats) => bigint }[] = [
  { disk: " on a disk that gives the modification time for the change time", changed: (info) => info.mtimeNs },
  { disk: " on a disk that gives no change time", changed: () => -11_644_473_600_000_000_000n },
];
export function withChangeTime(t: TestContext, folder: string, changed: (info: fs.BigIntStats) => bigint): void {
  const { fstatSync, lstatSync, openSync } = fs, there = new Set<number>(), inside = isIn(folder);
  const given = <Info extends fs.Stats | fs.BigIntStats | undefined>(info: Info) => typeof info?.mtimeMs === "bigint" ? Object.assign(info, { ctimeNs: changed(info as fs.BigIntStats) }) : info;
  t.mock.method(fs, "openSync", (file: string, flags?: fs.OpenMode, mode?: fs.Mode) => {
    const handle = openSync(file, flags ?? "r", mode);
    there[inside(file) ? "add" : "delete"](handle);
    return handle;
  });
  t.mock.method(fs, "fstatSync", (handle: number, options?: fs.StatSyncOptions) => there.has(handle) ? given(fstatSync(handle, options) as fs.Stats | fs.BigIntStats) : fstatSync(handle, options));
  t.mock.method(fs, "lstatSync", (file: string, options?: fs.StatSyncOptions) => inside(file) ? given(lstatSync(file, options)) : lstatSync(file, options));
}

// Answers what a move between disks asks PowerShell, with what it prints. It asks for the kind of disk that
// PACKDECK_MOVE_FOLDER is on, for what a copy of PACKDECK_MOVE_FROM would lose, or, with PACKDECK_MOVE_NAME, for the new name.
// What gets no answer goes on to PowerShell itself.
export function forPowerShell(t: TestContext, answer: (asked: NodeJS.ProcessEnv) => string | undefined): void {
  const { spawnSync } = childProcess;
  const stand = t.mock.method(childProcess, "spawnSync", (file: string, args: string[], options: SpawnSyncOptions) => {
    const stdout = file.endsWith("powershell.exe") ? answer(options.env!) : undefined;
    return stdout === undefined ? spawnSync(file, args, options) : { pid: 0, status: 0, signal: null, output: [], stdout, stderr: "" };
  });
  syncBuiltinESMExports();
  t.after(() => { stand.mock.restore(); syncBuiltinESMExports(); });
}

export function asOn(t: TestContext, name: NodeJS.Platform): void {
  const system = Object.getOwnPropertyDescriptor(process, "platform")!;
  Object.defineProperty(process, "platform", { ...system, value: name });
  t.after(() => Object.defineProperty(process, "platform", system));
}

// Tells whether a file is opened to make it, for which a move between disks gives Windows flags that have no letters.
export const makesFile = (flags: unknown): boolean => flags === "wx" || typeof flags === "number";

// Somebody who, right before one step of a move between disks after another, puts a folder that looks just like it, or an empty
// one, in place of the one that step is about to write in. The first time is as soon as Packdeck knows which folder the copy goes
// to. Each round of the test is a new move and waits for the next step. Windows lets nobody take away the folder a move writes in,
// only one that it is about to enter.
// look tells what stands at a place.
export function lookAlikes(t: TestContext, folder: string, look: (file: string) => unknown) {
  const holds = (at: string) => `${at}${path.sep}`.startsWith(folder + path.sep);
  let step = 0, awaited = 0, theirs = "", put: unknown, reached = true, empty = false;
  const ahead = (at: string, entering: boolean) => {
    if (reached || !holds(at) || step++ !== awaited) return;
    reached = true;
    if (windows && !entering) return assert.throws(() => fs.renameSync(at, `${at}-moved`), /^Error: (EBUSY|EPERM|EACCES)/);
    fs.renameSync(at, `${at}-moved`);
    if (empty) fs.mkdirSync(at);
    else {
      fs.cpSync(`${at}-moved`, at, { recursive: true, preserveTimestamps: true, verbatimSymlinks: true });
      // Packdeck also enters a folder that nobody may write in, to open it.
      const { mode } = fs.lstatSync(at);
      fs.chmodSync(at, 0o755);
      fs.writeFileSync(path.join(at, "notes.md"), "Kept by hand");
      fs.chmodSync(at, mode);
    }
    [theirs, put] = [at, look(at)];
  };
  const { chdir } = process, { lstatSync } = fs;
  t.mock.method(process, "chdir", (to: string) => { ahead(path.resolve(to), true); chdir(to); });
  t.mock.method(fs, "lstatSync", (file: string, options?: fs.StatSyncOptions) => {
    const info = lstatSync(file, options);
    if (step === 0 && file === folder && options?.bigint) ahead(folder, true);
    return info;
  });
  for (const [call, named] of Object.entries({ mkdirSync: 0, openSync: 0, symlinkSync: 1, linkSync: 1, renameSync: 1, lutimesSync: 0, chmodSync: 0, unlinkSync: 0, rmdirSync: 0, writeFileSync: 0 })) {
    const run = fs[call as "openSync"] as (...args: unknown[]) => number;
    t.mock.method(fs, call as "openSync", (...args: unknown[]) => {
      const here = process.cwd();
      // Packdeck first tries to move the original itself. On Windows PowerShell gives the copy its name, out of reach of a stand-in.
      const [hides, shows] = [args[1], args[0]].map((file) => path.basename(String(file)).startsWith(".packdeck-move-"));
      const writes = call === "openSync" ? makesFile(args[1]) : call === "writeFileSync" ? String(args[0]).endsWith(":Zone.Identifier") : call !== "renameSync" || hides || (process.platform !== "win32" && shows);
      if (writes) ahead(holds(here) ? here : path.dirname(path.resolve(String(args[named]))), false);
      return run(...args);
    });
  }
  return {
    // Returns whether the move came to that step, and which folder somebody put there, if they could, with what stood there.
    during: (next: number, move: () => void, bare = false): { reached: boolean; theirs: string; put: unknown } => {
      [step, awaited, theirs, reached, empty] = [0, next, "", false, bare];
      move();
      const came = reached;
      reached = true;
      return { reached: came, theirs, put };
    },
  };
}

// Has a move take the steps it takes on Windows, on any computer. kept tells what else Windows keeps with a file, which
// PowerShell passes on as the numbers of the letters. A folder has to be one that can be written to, since on Windows its mode
// keeps nothing from being removed.
export function asOnWindows(t: TestContext, kept = (_file: string): string | undefined => undefined): void {
  if (process.platform === "win32") return;
  asOn(t, "win32");
  forPowerShell(t, ({ PACKDECK_MOVE_FOLDER: folder, PACKDECK_MOVE_FROM: from, PACKDECK_MOVE_NAME: name }) => {
    if (folder) return "NTFS\r\n";
    const what = kept(from!), numbers = (text: string) => [...text].map((letter) => letter.charCodeAt(0)).join(" ");
    if (!name) return what ? `${numbers(what)}|${numbers(from!)}\r\n|\r\n` : "|\r\n";
    const to = path.join(path.dirname(from!), name);
    if (!fs.existsSync(to)) fs.renameSync(from!, to);
    return "";
  });
}
