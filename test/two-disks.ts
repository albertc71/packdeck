import assert from "node:assert/strict";
import childProcess, { type SpawnSyncOptions } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { powershell } from "../src/windows-job.ts";

// Ahead of any stand-in for another system or another call.
const windows = process.platform === "win32", { chmodSync } = fs;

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

// Has everything in a folder show the number of another disk, as it does on one, where Packdeck looks before it moves anything.
export function showsAnotherDisk(t: TestContext, folder: string): void {
  const { lstatSync } = fs, inside = isIn(folder);
  t.mock.method(fs, "lstatSync", (file: string, options?: fs.StatSyncOptions) => {
    const info = lstatSync(file, options);
    if (info && inside(file)) if (typeof info.dev === "bigint") info.dev += 1n; else info.dev += 1;
    return info;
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

// Has every file in a folder show the same time of its last change, as when somebody who changes one sets that back, which Windows
// lets them do. Packdeck asks Windows itself as well, so this is for a stand-in for Windows only.
export function withoutChangeTime(t: TestContext, folder: string): void {
  const { fstatSync, lstatSync, openSync } = fs, there = new Set<number>(), inside = isIn(folder);
  const given = <Info extends fs.Stats | fs.BigIntStats | undefined>(info: Info) => typeof info?.mtimeMs === "bigint" ? Object.assign(info, { ctimeNs: 0n }) : info;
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
export type Asked = { what: "extras" | "disk" | "make" | "name" | "remove"; rows: string[][] };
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

// Has the C# that goes to PowerShell fail for one entry at the end of its removal, once nobody else can open that: it finds other
// streams, or none that it can read, or Windows refuses to let the entry go. Of the entries it is asked to remove it looks at the
// streams of all, and then again from the last to the first as it removes them. Folders it made and takes away again it only looks
// at then. Windows lets nobody add a stream by then, so that this is the way to see what follows on Windows itself.
export const LAST_LOOKS = { others: "it has another stream", unread: "its streams cannot be read", refused: "Windows refuses to let it go" };
export function failsAsItGoes(t: TestContext, entry: (rows: string[][]) => number, how: keyof typeof LAST_LOOKS): void {
  standInForPowerShell(t, (options, start) => {
    const { what, rows } = askedOf(options);
    if (what !== "remove" && what !== "make") return start();
    const [csharp, ...rest] = String(options.input).split("\n"), text = Buffer.from(csharp, "base64").toString();
    const turn = what === "make" ? 1 : (how === "refused" ? rows.length : 2 * rows.length) - entry(rows);
    let patched: string;
    if (how === "refused") {
      // Inject after Mark clears ReadOnly so the failure exercises ReadOnly restoration and Discard's access restoration.
      const step = "static void Mark(SafeFileHandle entry) {";
      const call = "if (SetFileInformationByHandle(entry, 21, BitConverter.GetBytes(3), 4) || SetFileInformationByHandle(entry, 4, new byte[] { 1 }, 1)) return;\n    Win32Exception refused = new Win32Exception();";
      assert.ok(text.includes(step) && text.includes(call));
      patched = text
        .replace(step, `static int turns;\n  ${step}`)
        .replace(call, `bool refuse = ++turns == ${turn};\n    if (!refuse && (SetFileInformationByHandle(entry, 21, BitConverter.GetBytes(3), 4) || SetFileInformationByHandle(entry, 4, new byte[] { 1 }, 1))) return;\n    Win32Exception refused = refuse ? new Win32Exception(5) : new Win32Exception();`);
    } else {
      const step = "static string StreamsOf(SafeFileHandle entry) {";
      assert.ok(text.includes(step));
      const then = how === "others" ? 'return ":notes:$DATA\\n";' : "throw new Win32Exception(234);";
      patched = text.replace(step, `static int turns;\n  ${step}\n    if (++turns == ${turn}) ${then}`);
    }
    options.input = [Buffer.from(patched).toString("base64"), ...rest].join("\n");
    return start();
  });
}

// Runs PowerShell through the unmocked spawnSync so test-side ACL checks bypass stand-ins for Packdeck's own calls.
function realPowerShell(script: string, env: Record<string, string>): string {
  const { file, args } = powershell(`$ErrorActionPreference = 'Stop'\n$env:PSModulePath = "$PSHOME\\Modules"\n${script}`);
  const result = spawnSync(file, args, { stdio: ["ignore", "pipe", "pipe"], encoding: "utf8", windowsHide: true, timeout: 60_000, env: { ...process.env, ...env } });
  assert.equal(result.status, 0, result.stderr || result.error?.message);
  return result.stdout.trim();
}

// The DACL of a Windows entry in SDDL form, including inheritance flags (AI/ID vs P) and every rule.
export function windowsAccess(file: string): string {
  const sddl = realPowerShell("(Get-Acl -LiteralPath $env:PACKDECK_ACL_PATH).GetSecurityDescriptorSddlForm('Access')", { PACKDECK_ACL_PATH: file });
  assert.ok(sddl.startsWith("D:"), `unexpected SDDL: ${sddl}`);
  return sddl;
}

// Converts inherited Windows rules on an entry into explicit rules with DACL protection enabled (D:P...).
export function protectWindowsAccess(file: string): string {
  realPowerShell("$item = Get-Item -LiteralPath $env:PACKDECK_ACL_PATH -Force; $acl = $item.GetAccessControl('Access'); $acl.SetAccessRuleProtection($true, $true); $item.SetAccessControl($acl)", { PACKDECK_ACL_PATH: file });
  const sddl = windowsAccess(file);
  assert.match(sddl, /^D:P/);
  return sddl;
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
export const makesFile = (flags: unknown): boolean => flags === "wx" || (typeof flags === "number" && Boolean(flags & fs.constants.O_CREAT));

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
  // Linux can give the same time to changes up to 10 ms apart, and Packdeck takes a closed folder that never changed for its own.
  let made: fs.BigIntStats;
  do {
    fs.chmodSync(at, mode);
    made = fs.lstatSync(at, { bigint: true });
  } while (process.platform === "linux" && made.ctimeNs === made.birthtimeNs);
}

// Somebody who, right before one step of a move between disks after another, puts a folder that looks just like it, or an empty
// one, in place of the one that step is about to write in, or of the last one they can find on the way there. The first time is
// as soon as Packdeck knows which folder the copy goes to. Each round of the test is a new move and waits for the next step.
// Windows protects both the current folder and the parent of the exclusive file, even while Packdeck is outside it to read the web mark.
// look tells what stands at a place.
export function lookAlikes(t: TestContext, folder: string, look: (file: string) => unknown) {
  const holds = (at: string) => `${at}${path.sep}`.startsWith(folder + path.sep);
  let step = 0, awaited = 0, theirs = "", put: unknown, reached = true, empty = false;
  let writing: { handle: number; folder: string } | undefined;
  const ahead = (at: string, entering: boolean) => {
    if (reached || !holds(at) || step++ !== awaited) return;
    reached = true;
    if (windows && (!entering || writing?.folder === at)) {
      return assert.throws(() => fs.renameSync(at, `${at}-moved`), (error: NodeJS.ErrnoException) => {
        if (entering) t.diagnostic(`Step ${awaited}: rename while the file is open: ${error.code}`);
        return ["EBUSY", "EPERM", "EACCES"].includes(error.code!);
      });
    }
    const place = found(at);
    // Linux lets nobody move a folder into itself or a folder that is not there.
    if (!fs.existsSync(place)) return;
    fs.renameSync(place, `${place}-moved`);
    if (empty) fs.mkdirSync(place);
    else putAlike(`${place}-moved`, place);
    [theirs, put] = [place, look(place)];
  };
  const { chdir } = process, { lstatSync, closeSync } = fs;
  if (windows) t.mock.method(fs, "closeSync", (handle: number) => {
    closeSync(handle);
    if (handle === writing?.handle) writing = undefined;
  });
  t.mock.method(process, "chdir", (to: string) => { ahead(path.resolve(to), true); chdir(to); });
  t.mock.method(fs, "lstatSync", (file: string, options?: fs.StatSyncOptions) => {
    const info = lstatSync(file, options);
    if (step === 0 && options?.bigint && path.resolve(file) === folder) ahead(folder, true);
    return info;
  });
  for (const [call, named] of Object.entries({ mkdirSync: 0, openSync: 0, symlinkSync: 1, linkSync: 1, renameSync: 1, lutimesSync: 0, chmodSync: 0, unlinkSync: 0, rmdirSync: 0, writeFileSync: 0 })) {
    const run = fs[call as "openSync"] as (...args: unknown[]) => number;
    t.mock.method(fs, call as "openSync", (...args: unknown[]) => {
      const here = process.cwd();
      const writes = call === "openSync" ? makesFile(args[1]) : call === "writeFileSync" ? String(args[0]).endsWith(":Zone.Identifier") : true;
      // Packdeck first tries to move the original itself, by its whole path.
      if (writes && !(call === "renameSync" && path.isAbsolute(String(args[0])))) ahead(holds(here) ? here : path.dirname(path.resolve(String(args[named]))), false);
      const result = run(...args);
      if (windows && call === "openSync" && writes && holds(here) && !String(args[0]).endsWith(":Zone.Identifier")) writing = { handle: result, folder: here };
      return result;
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
// Windows happens here in one go, with the calls as they are by now. Nobody comes in between there but for a stream of an entry
// that Packdeck has looked at and is about to remove: going runs then, and throws where Windows would not list the streams again or
// let the entry go.
// kept tells what else Windows keeps with a file.
export function asOnWindows(t: TestContext, kept = (_file: string): string | undefined => undefined, going = (_file: string): void => {}): void {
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
  const which = (info: fs.BigIntStats) => `${info.dev}:${info.ino}`;
  const isLeft = ([file, it, left, sum, mark]: string[]) => {
    const info = lstatSync(file, { bigint: true, throwIfNoEntry: false });
    if (!info || which(info) !== it || (left && left !== [info.size, info.mtimeNs, info.ctimeNs, info.mode & 0o200n ? 0 : 1].join("/"))) return false;
    return (!sum || sum === createHash("sha256").update(readFileSync(file)).digest("hex"))
      && [...streams(file)].every(([stream, text]) => stream === "Zone.Identifier" && mark !== "-" && Buffer.from(mark, "base64").indexOf(text) === 0);
  };
  forPowerShell(t, ({ what, rows }) => {
    const told: string[] = [], stopped = (at: number, code = 0) => `${[...told, ["stopped", at, code, Buffer.from(code ? "refused" : "it was changed or replaced").toString("base64")].join("\t")].join("\r\n")}\r\n`;
    if (what === "extras") return [...extras(rows[0][0]), ["", ""]].map((told) => `${told.map((text) => [...text].map((letter) => letter.charCodeAt(0)).join(" ")).join("|")}\r\n`).join("");
    if (what === "disk") {
      if (which(about(rows[0][0])) !== rows[0][1]) return stopped(0);
      told.push("NTFS");
    }
    if (what === "make") {
      const [[folder, it], ...folders] = rows, places = [folder];
      if (which(about(folder)) !== it) return stopped(0);
      for (const [into, name] of folders) {
        const place = path.join(places[Number(into)], name);
        if (lstatSync(place, { throwIfNoEntry: false })) {
          for (const made of places.slice(1).reverse()) rmdirSync(made);
          return stopped(places.length, 183);
        }
        mkdirSync(place);
        places.push(place);
        told.push(which(about(place)));
      }
    }
    if (what === "name") {
      const [file, it, to] = rows[0];
      if (which(about(file)) !== it) return stopped(0);
      if (lstatSync(to, { throwIfNoEntry: false })) return stopped(0, 183);
      renameSync(file, to);
    }
    if (what === "remove") {
      const other = rows.findIndex((row) => !isLeft(row));
      if (other >= 0) return stopped(other);
      const seen = rows.map(([file]) => [...streams(file).keys()].join());
      for (const [at, [file]] of [...rows.entries()].reverse()) {
        const folder = lstatSync(file).isDirectory();
        if (folder && (readdirSync(file) as string[]).length) return stopped(at, 145);
        try {
          going(file);
        } catch {
          return stopped(at, 234);
        }
        if ([...streams(file).keys()].join() !== seen[at] || (!folder && lstatSync(file).nlink > 1)) return stopped(at);
        if (folder) rmdirSync(file);
        else unlinkSync(file);
      }
    }
    return `${[...told, "done"].join("\r\n")}\r\n`;
  });
}

// Packdeck names what it writes in a copy from the folder that is the current one by then, so a stand-in that waits for one entry
// looks at the whole path. On Windows the copy is hidden beside its place. On Linux it is in a closed folder there, under a name
// nobody can find out, and that folder stays for the next move with only the file in it whose time tells whether it changed.
export const HIDDEN = ".packdeck-move", STAMP = "stamp", CLOSED = 0o1300;
export const isHidden = (file: string) => {
  const name = path.basename(path.resolve(file));
  return process.platform === "linux" ? name === HIDDEN : name.startsWith(`${HIDDEN}-`);
};
export const isCopy = (file: string) => {
  const at = path.resolve(file);
  return process.platform === "linux" ? isHidden(path.dirname(at)) && path.basename(at) !== STAMP : isHidden(at);
};

// Whether a file is a copy that Packdeck has not put at its place yet, or is in one.
export const isInCopy = (file: string) => {
  for (let at = path.resolve(file); at !== path.dirname(at); at = path.dirname(at)) if (isCopy(at)) return true;
  return false;
};

// The whole path of each file Packdeck has made in such a copy, by its handle, for a stand-in that fails or counts what Packdeck
// writes there. A switch also makes files of its own with the same calls, such as that of its lock, and has them before the copy.
export function filesInCopy(t: TestContext): Map<number, string> {
  const { openSync } = fs, made = new Map<number, string>();
  t.mock.method(fs, "openSync", (file: string, flags?: fs.OpenMode, mode?: fs.Mode) => {
    const handle = openSync(file, flags ?? "r", mode);
    if (makesFile(flags) && isInCopy(file)) made.set(handle, path.resolve(file));
    else made.delete(handle);
    return handle;
  });
  return made;
}

// Runs something as soon as Packdeck has made what is hidden beside a place, or has made its copy there in a folder that was hidden
// there already, and tells which entry is hidden.
export function whenHidden(t: TestContext, to: string, run: (shown: string) => void): void {
  if (process.platform === "win32") return afterPowerShell(t, ({ what, rows }) => { if (what === "make" && rows[0][0] === path.dirname(to)) run(path.join(rows[0][0], rows[1][1])); });
  const { mkdirSync, openSync } = fs, hidden = path.join(path.dirname(to), HIDDEN);
  const made = (file: string) => { const at = path.resolve(file); if (at === hidden || (isCopy(at) && path.dirname(at) === hidden)) run(hidden); };
  t.mock.method(fs, "mkdirSync", (file: string, options?: fs.MakeDirectoryOptions) => {
    const first = mkdirSync(file, options);
    made(file);
    return first;
  });
  t.mock.method(fs, "openSync", (file: string, flags?: fs.OpenMode, mode?: fs.Mode) => {
    const handle = openSync(file, flags ?? "r", mode);
    if (makesFile(flags)) made(file);
    return handle;
  });
}

// Whether Packdeck will use its closed folder again: the time of the file in it is that of its last change.
const isKept = (folder: string) => {
  const stamp = fs.lstatSync(path.join(folder, STAMP), { bigint: true, throwIfNoEntry: false });
  const off = stamp?.isFile() ? stamp.mtimeNs - fs.lstatSync(folder, { bigint: true }).ctimeNs : undefined;
  return off !== undefined && off > -2000n && off < 2000n;
};

// Gives the file in Packdeck's closed folder the time of that again, as if nobody had changed the folder.
export function keepAgain(folder: string): void {
  const seconds = Number(fs.lstatSync(folder, { bigint: true }).ctimeNs) / 1e9;
  fs.utimesSync(path.join(folder, STAMP), seconds, seconds);
}

// Makes a closed folder beside a place as Packdeck leaves one there.
export function makeHidden(place: string): void {
  const folder = path.join(path.dirname(place), HIDDEN);
  fs.mkdirSync(folder, { mode: CLOSED });
  fs.writeFileSync(path.join(folder, STAMP), "", { mode: 0o600 });
  keepAgain(folder);
}

// Whether a folder is one that Packdeck left for the next move, closed, stamped and with no copy in it. A look into it changes
// its change time, so the stamp is refreshed only after confirming it was already valid.
export function isAtRest(folder: string): boolean {
  const info = fs.lstatSync(folder, { bigint: true, throwIfNoEntry: false });
  if (!isHidden(folder) || !info?.isDirectory() || Number(info.mode & 0o7777n) !== CLOSED) return false;
  // Nothing has ever been put in it. What is put in right after it was made can leave these times the same.
  if (info.birthtimeNs === info.ctimeNs && info.mtimeNs === info.ctimeNs && !fs.existsSync(path.join(folder, STAMP))) return true;
  if (!isKept(folder)) return false;
  chmodSync(folder, 0o700);
  try {
    return !fs.readdirSync(folder).some((name) => name !== STAMP);
  } finally {
    chmodSync(folder, CLOSED);
    keepAgain(folder);
  }
}

// Everything beside a place and that itself, from the folder both are in, but for the folder Packdeck leaves for the next move.
export function beside(place: string): string[] {
  const folder = path.dirname(place);
  return fs.existsSync(folder) ? fs.readdirSync(folder).filter((name) => !isAtRest(path.join(folder, name))) : [];
}

// All files in a folder, without what is in a folder Packdeck leaves for the next move.
export function under(folder: string): string[] {
  const all = (at: string): string[] => fs.readdirSync(at, { withFileTypes: true }).flatMap((entry) => {
    const file = path.join(at, entry.name);
    return !entry.isDirectory() ? [path.relative(folder, file).replaceAll("\\", "/")] : isAtRest(file) ? [] : all(file);
  });
  return fs.existsSync(folder) ? all(folder).sort() : [];
}

// What Packdeck says of a move that failed, without the hidden folders that it made for it and left, which have to be at rest.
export function reason(message: string): string {
  return message.replace(/\.? Packdeck left its hidden (folders?) at (.+?)(\.?)$/, (_, many: string, at: string, end: string) => {
    const folders = at.split(" and ");
    assert.deepEqual([folders.length > 1, folders.filter((folder) => !isAtRest(folder))], [many === "folders", []]);
    return end;
  });
}

// Which entry stands at a place and when it last changed, with all that stands there.
export const exactly = (file: string): unknown => {
  const { ino, birthtimeNs, ctimeNs } = fs.lstatSync(file, { bigint: true });
  return [ino, birthtimeNs, ctimeNs, stand(file)];
};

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

// Takes away the closed folder that Packdeck left beside a place, if one is there.
export function dropHidden(place: string): void {
  const folder = path.join(path.dirname(place), HIDDEN);
  if (!fs.existsSync(folder)) return;
  openAll(folder);
  fs.rmSync(folder, { recursive: true });
}

export function clearBeside(place: string): void {
  const folder = path.dirname(place);
  // Restore prunes empty parents on Windows, where there is no closed folder to keep for the next move.
  if (!fs.lstatSync(folder, { throwIfNoEntry: false })) return;
  openAll(folder);
  for (const name of fs.readdirSync(folder)) fs.rmSync(path.join(folder, name), { recursive: true });
}
