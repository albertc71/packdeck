import childProcess, { type SpawnSyncOptions } from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import type { TestContext } from "node:test";

// Puts a folder on a disk of its own as far as moves are concerned: a rename into or out of it is refused the way the
// system refuses one between disks, since a second disk cannot be had on every computer. Everything after that is real.
export function onAnotherDisk(t: TestContext, folder: string): void {
  const inside = (file: string) => file.startsWith(folder + path.sep);
  const rename = fs.renameSync;
  t.mock.method(fs, "renameSync", (from: string, to: string) => {
    if (inside(from) !== inside(to)) throw Object.assign(new Error("Cross-device rename"), { code: "EXDEV" });
    rename(from, to);
  });
}

// Has a folder on a disk that ignores case, as disks on Windows and macOS do, as far as looking for a name goes: what is
// there under the same name in another case is found.
export function ignoresCase(t: TestContext, folder: string): void {
  const lstat = fs.lstatSync;
  t.mock.method(fs, "lstatSync", (file: string, options?: fs.StatSyncOptions) => {
    const beside = path.dirname(file);
    const found = !file.startsWith(folder + path.sep) || lstat(file, { throwIfNoEntry: false }) || !fs.existsSync(beside)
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
  const { fstatSync, lstatSync, openSync } = fs, there = new Set<number>();
  const inside = (file: string) => file.startsWith(folder + path.sep);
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

// Has a move take the steps it takes on Windows, on any computer. kept tells what else Windows keeps with a file, which
// PowerShell passes on as the numbers of the letters. A folder has to be one that can be written to, since on Windows its mode
// keeps nothing from being removed.
export function asOnWindows(t: TestContext, kept = (_file: string): string | undefined => undefined): void {
  if (process.platform === "win32") return;
  const system = Object.getOwnPropertyDescriptor(process, "platform")!;
  Object.defineProperty(process, "platform", { ...system, value: "win32" });
  t.after(() => Object.defineProperty(process, "platform", system));
  forPowerShell(t, ({ PACKDECK_MOVE_FOLDER: folder, PACKDECK_MOVE_FROM: from, PACKDECK_MOVE_NAME: name }) => {
    if (folder) return "NTFS\r\n";
    const what = kept(from!), numbers = (text: string) => [...text].map((letter) => letter.charCodeAt(0)).join(" ");
    if (!name) return what ? `${numbers(what)}|${numbers(from!)}\r\n|\r\n` : "|\r\n";
    const to = path.join(path.dirname(from!), name);
    if (!fs.existsSync(to)) fs.renameSync(from!, to);
    return "";
  });
}
