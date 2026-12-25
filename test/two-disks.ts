import assert from "node:assert/strict";
import childProcess, { type SpawnSyncOptions } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import test, { type TestContext } from "node:test";

// Ahead of any stand-in for another system.
const windows = process.platform === "win32";

// Packdeck moves nothing between disks where it cannot keep others out of its copy: on macOS, and for root on Linux, who can look
// into any folder. That it refuses there is tested for a subagent, and tests of a move are only there where there is one.
export const moveTest = (process.platform === "darwin" || process.getuid?.() === 0 ? () => {} : test) as typeof test;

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
// there under the same name in another case is found, until the returned step. That goes for folders whose names can be listed.
export function ignoresCase(t: TestContext, folder: string): () => void {
  const lstat = fs.lstatSync, inside = isIn(folder);
  let ignoring = true;
  const listed = (at: string): string[] => {
    try {
      return fs.readdirSync(at);
    } catch {
      return [];
    }
  };
  t.mock.method(fs, "lstatSync", (file: string, options?: fs.StatSyncOptions) => {
    const beside = path.dirname(file);
    const found = !ignoring || !inside(file) || lstat(file, { throwIfNoEntry: false }) ? undefined : listed(beside).find((name) => name.toLowerCase() === path.basename(file).toLowerCase());
    return lstat(found ? path.join(beside, found) : file, options);
  });
  return () => { ignoring = false; };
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

// What a move between disks asks PowerShell: what a copy of a file or folder would lose, or for src/windows-entries.ts the kind
// of the disk a folder is on, or to make, name or remove entries, with the fields that go with each.
export type Asked = { what: "extras" | "disks" | "make" | "name" | "remove"; rows: string[][] };
function askedOf({ env, input }: SpawnSyncOptions): Asked {
  if (!input) return { what: "extras", rows: [[env!.PACKDECK_MOVE_FROM!]] };
  const [, what, ...rows] = String(input).split("\n"), text = (field: string) => Buffer.from(field, "base64").toString().replace("\\\\?\\", "");
  const texts = (row: number) => what === "make" ? [row ? 1 : 0] : [0, 2].slice(0, what === "name" ? 2 : 1);
  return { what: what as Asked["what"], rows: rows.map((line, row) => line.split("\t").map((field, at) => texts(row).includes(at) ? text(field) : field)) };
}

// Stands in for the start of PowerShell, whether another stand-in for it is there or not. Node undoes stand-ins in the order they
// were made, so each puts the call back that was there before all of them.
const { spawnSync } = childProcess;
function standInForPowerShell(t: TestContext, run: (options: SpawnSyncOptions, start: () => unknown) => unknown): void {
  const before = childProcess.spawnSync as (...args: unknown[]) => unknown;
  const put = (call: unknown) => { childProcess.spawnSync = call as typeof spawnSync; syncBuiltinESMExports(); };
  put((file: string, args: string[], options: SpawnSyncOptions) => file.endsWith("powershell.exe") ? run(options, () => before(file, args, options)) : before(file, args, options));
  t.after(() => put(spawnSync));
}

// Answers what a move between disks asks PowerShell, with what it prints. What gets no answer goes on to PowerShell itself.
export function forPowerShell(t: TestContext, answer: (asked: Asked) => string | undefined): void {
  standInForPowerShell(t, (options, start) => {
    const stdout = answer(askedOf(options));
    return stdout === undefined ? start() : { pid: 0, status: 0, signal: null, output: [], stdout, stderr: "" };
  });
}

// Runs something each time PowerShell has answered, which can give another answer.
export function afterPowerShell(t: TestContext, run: (asked: Asked) => string | void): void {
  standInForPowerShell(t, (options, start) => {
    const answer = start(), stdout = run(askedOf(options));
    return stdout === undefined ? answer : Object.assign(answer as object, { stdout });
  });
}

export function asOn(t: TestContext, name: NodeJS.Platform): void {
  const system = Object.getOwnPropertyDescriptor(process, "platform")!;
  Object.defineProperty(process, "platform", { ...system, value: name });
  t.after(() => Object.defineProperty(process, "platform", system));
}

// Tells whether a file is opened to make it, for which a move between disks gives Windows flags that have no letters.
export const makesFile = (flags: unknown): boolean => flags === "wx" || typeof flags === "number";

// The folder on the way to a file that somebody can find who only looks into folders: the file itself, unless one of the
// folders it is in lets nobody look into it.
export function found(file: string): string {
  for (let at = path.dirname(file), seen = file; ; at = path.dirname(at)) {
    try {
      fs.readdirSync(at);
    } catch (error) {
      if (!["EACCES", "EPERM"].includes((error as NodeJS.ErrnoException).code!)) throw error;
      seen = at;
    }
    if (at === path.dirname(at)) return seen;
  }
}

// Puts a folder at a place that looks just like another one, as far as somebody can look into that, and has one more file.
export function putAlike(like: string, at: string): void {
  const { mode } = fs.lstatSync(like);
  fs.mkdirSync(at);
  let names: string[] = [];
  try {
    names = fs.readdirSync(like);
  } catch {}
  for (const name of names) {
    const [from, to] = [like, at].map((folder) => path.join(folder, name));
    const info = fs.lstatSync(from);
    if (info.isDirectory()) putAlike(from, to);
    else if (info.isSymbolicLink()) fs.symlinkSync(fs.readlinkSync(from), to);
    else fs.cpSync(from, to, { preserveTimestamps: true });
  }
  fs.writeFileSync(path.join(at, "notes.md"), "Kept by hand");
  fs.chmodSync(at, mode);
}

// Somebody who, right before one step of a move between disks after another, puts a folder that looks just like it, or an empty
// one, in place of the one that step is about to write in, or of the last one they can find on the way there. The first time is
// as soon as Packdeck knows which folder the copy goes to. Each round of the test is a new move and waits for the next step.
// Windows lets nobody take away the folder a move writes in, only one that it is about to enter.
// look tells what stands at a place.
export function lookAlikes(t: TestContext, folder: string, look: (file: string) => unknown) {
  const holds = (at: string) => `${at}${path.sep}`.startsWith(folder + path.sep);
  let step = 0, awaited = 0, theirs = "", put: unknown, reached = true, empty = false;
  const ahead = (at: string, entering: boolean) => {
    if (reached || !holds(at) || step++ !== awaited) return;
    reached = true;
    if (windows && !entering) return assert.throws(() => fs.renameSync(at, `${at}-moved`), /^Error: (EBUSY|EPERM|EACCES)/);
    const place = found(at);
    // Linux lets nobody move a folder into itself or a folder that is not there.
    if (!fs.existsSync(place)) return;
    fs.renameSync(place, `${place}-moved`);
    if (empty) fs.mkdirSync(place);
    else putAlike(`${place}-moved`, place);
    [theirs, put] = [place, look(place)];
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
      const writes = call === "openSync" ? makesFile(args[1]) : call === "writeFileSync" ? String(args[0]).endsWith(":Zone.Identifier") : true;
      // Packdeck first tries to move the original itself, by its whole path.
      if (writes && !(call === "renameSync" && path.isAbsolute(String(args[0])))) ahead(holds(here) ? here : path.dirname(path.resolve(String(args[named]))), false);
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

// Has a move take the steps it takes on Windows, on any computer. The streams of a file are kept here for each file, wherever it
// goes, and a path with a colon leads to one. PowerShell passes most texts on as the numbers of their letters. A folder has to be
// one that can be written to, since on Windows its mode keeps nothing from being removed. What Packdeck has a handle do on
// Windows happens here in one go, with the calls as they are by now, since nobody comes in between there. kept tells what else
// Windows keeps with a file.
export function asOnWindows(t: TestContext, kept = (_file: string): string | undefined => undefined): void {
  if (process.platform === "win32") return;
  asOn(t, "win32");
  const { lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmdirSync, unlinkSync, utimesSync, writeFileSync } = fs;
  const all = new Map<string, Map<string, Buffer>>(), about = (file: string) => lstatSync(file, { bigint: true });
  const streams = (file: string): Map<string, Buffer> => {
    const { dev, ino, birthtimeNs } = about(file), which = [dev, ino, birthtimeNs].join();
    return all.get(which) ?? all.set(which, new Map()).get(which)!;
  };
  // The file and the name of the stream that a path leads to, and nothing for a path of a file.
  const streamAt = (at: unknown): [string, string] | undefined => {
    const [, file, name] = typeof at === "string" && /^(.*):([^:/]+)$/.exec(at) || [];
    return name ? [file, name] : undefined;
  };
  const changed = (file: string, change: (of: Map<string, Buffer>) => void) => { change(streams(file)); utimesSync(file, new Date(), new Date()); };
  t.mock.method(fs, "lstatSync", (at: string, options?: fs.StatSyncOptions) => {
    const [file, name] = streamAt(at) ?? [at];
    return lstatSync(name && lstatSync(file, { throwIfNoEntry: false }) && streams(file).has(name) ? file : at, options);
  });
  t.mock.method(fs, "readFileSync", (at: fs.PathOrFileDescriptor, options?: BufferEncoding) => {
    const [file, name] = streamAt(at) ?? [], text = name && lstatSync(file!, { throwIfNoEntry: false }) && streams(file!).get(name);
    return text ? options ? text.toString(options) : text : readFileSync(at, options);
  });
  t.mock.method(fs, "writeFileSync", (at: fs.PathOrFileDescriptor, text: string | Buffer, options?: fs.WriteFileOptions) => {
    const [file, name] = streamAt(at) ?? [];
    if (!name) return writeFileSync(at, text, options);
    if ((options as { flag?: string } | undefined)?.flag === "wx" && streams(file!).has(name)) throw Object.assign(new Error("EEXIST: file already exists"), { code: "EEXIST" });
    changed(file!, (of) => of.set(name, Buffer.from(text as string)));
  });
  t.mock.method(fs, "unlinkSync", (at: string) => {
    const [file, name] = streamAt(at) ?? [];
    if (name) changed(file!, (of) => of.delete(name));
    else unlinkSync(at);
  });
  const extras = (file: string): [string, string][] => lstatSync(file).isDirectory() ? (readdirSync(file) as string[]).flatMap((name) => extras(path.join(file, name)))
    : [kept(file), ...[...streams(file).keys()].filter((stream) => stream !== "Zone.Identifier").map((stream) => `the stream ${stream}`)].flatMap((what): [string, string][] => what ? [[what, file]] : []);
  const isLeft = ([file, ino, left, sum, mark]: string[]) => {
    const info = lstatSync(file, { bigint: true, throwIfNoEntry: false });
    if (String(info?.ino) !== ino || (left && left !== [info!.size, info!.mtimeNs, info!.ctimeNs, info!.mode & 0o200n ? 0 : 1].join("/"))) return false;
    return (!sum || sum === createHash("sha256").update(readFileSync(file)).digest("hex"))
      && [...streams(file)].every(([stream, text]) => stream === "Zone.Identifier" && mark !== "-" && Buffer.from(mark, "base64").indexOf(text) === 0);
  };
  forPowerShell(t, ({ what, rows }) => {
    const told: (string | bigint)[] = [], stopped = (at: number, code = 0) => `${[...told, ["stopped", at, code, Buffer.from("refused").toString("base64")].join("\t")].join("\r\n")}\r\n`;
    if (what === "extras") return [...extras(rows[0][0]), ["", ""]].map((told) => `${told.map((text) => [...text].map((letter) => letter.charCodeAt(0)).join(" ")).join("|")}\r\n`).join("");
    if (what === "disks") told.push(...rows.map(() => "NTFS"));
    if (what === "make") {
      const [[folder, ino], ...folders] = rows, places = [folder];
      if (String(about(folder).ino) !== ino) return stopped(0);
      for (const [into, name] of folders) {
        const place = path.join(places[Number(into)], name);
        if (lstatSync(place, { throwIfNoEntry: false })) {
          for (const made of places.slice(1).reverse()) rmdirSync(made);
          return stopped(places.length, 183);
        }
        mkdirSync(place);
        places.push(place);
        told.push(about(place).ino);
      }
    }
    if (what === "name") {
      const [file, ino, to] = rows[0];
      if (String(about(file).ino) !== ino) return stopped(0);
      if (lstatSync(to, { throwIfNoEntry: false })) return stopped(0, 183);
      renameSync(file, to);
    }
    if (what === "remove") {
      const other = rows.findIndex((row) => !isLeft(row));
      if (other >= 0) return stopped(other);
      for (const [at, [file]] of [...rows.entries()].reverse()) {
        if (!lstatSync(file).isDirectory()) unlinkSync(file);
        else if ((readdirSync(file) as string[]).length) return stopped(at, 145);
        else rmdirSync(file);
      }
    }
    return `${[...told, "done"].join("\r\n")}\r\n`;
  });
}

// Packdeck names what it writes in a copy from the folder that is the current one by then, so a stand-in that waits for one entry
// looks at the whole path. On Linux the hidden entry is a closed folder and the copy is in it, under a name nobody can find out.
export const isHidden = (file: string) => path.basename(path.resolve(file)).startsWith(".packdeck-move-");
export const isCopy = (file: string) => process.platform === "linux" ? isHidden(path.dirname(path.resolve(file))) : isHidden(file);

// Runs something as soon as Packdeck has made what is hidden beside a place, and tells which entry that is.
export function whenHidden(t: TestContext, to: string, run: (shown: string) => void): void {
  if (process.platform === "win32") return afterPowerShell(t, ({ what, rows }) => { if (what === "make") run(path.join(rows[0][0], rows[1][1])); });
  const { mkdirSync } = fs;
  t.mock.method(fs, "mkdirSync", (file: string, options?: fs.MakeDirectoryOptions) => {
    const first = mkdirSync(file, options), at = path.resolve(file);
    if (isHidden(file) && path.dirname(at) === path.dirname(to)) run(at);
    return first;
  });
}

// All that stands at a place, with its modes and times and as much of it as can be read.
export const stand = (file: string): unknown => {
  const tried = (look: () => unknown): unknown => {
    try {
      return look();
    } catch (error) {
      return (error as NodeJS.ErrnoException).code;
    }
  };
  return tried(() => {
    const info = fs.lstatSync(file);
    return [info.mode, info.isSymbolicLink() ? "" : info.mtimeMs, tried(() => info.isDirectory() ? fs.readdirSync(file).sort().map((name) => [name, stand(path.join(file, name))])
      : info.isSymbolicLink() ? fs.readlinkSync(file) : info.isFile() ? fs.readFileSync(file, "utf8") : "not a file")];
  });
};

// Lets everything in a folder be listed and removed.
export const openAll = (folder: string) => {
  if (windows) return;
  fs.chmodSync(folder, 0o755);
  for (const entry of fs.readdirSync(folder, { withFileTypes: true })) if (entry.isDirectory()) openAll(path.join(folder, entry.name));
};

// Takes away all that is beside a place, also what cannot be looked into.
export function clearBeside(place: string): void {
  openAll(path.dirname(place));
  for (const name of fs.readdirSync(path.dirname(place))) fs.rmSync(path.join(path.dirname(place), name), { recursive: true });
}
