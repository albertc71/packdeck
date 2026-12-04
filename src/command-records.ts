import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { PackdeckError } from "./store.ts";

// Every agent command Packdeck starts has a folder here until Packdeck confirms that the command and every program
// it started have stopped. A folder outlives a Packdeck that was stopped or could not confirm that, so a later
// Packdeck can tell whether those programs may still write an agent's settings before it reads or changes them.
// Packdeck writes "origin" first, before anything can start; a folder without it is not Packdeck's record, or is one
// whose command never started, and is left alone. On macOS and Linux the folder holds the command's process group
// in "group"; on Windows, its job's name in "job", "started" with the launcher's Windows session once the launcher
// lets the command run, and the launcher's "result". "held" names the file the command held, if any, and the mark it
// held; "released" is that file while the watcher removes it. A folder is removed only once it holds nothing but
// those files and shows its command stopped.
// Anything Packdeck cannot read or confirm keeps settings untouched, and is left as it is.
const recordName = /^command-[A-Za-z0-9]{6}(-claimed)?$/;
// "origin" goes last, so a record interrupted while it is removed still shows it is Packdeck's.
const recordFiles = ["group", "job", "started", "result", "released", "held", "origin"];
// The only file a command may hold: the install mark in a plugin Packdeck offers Codex (see apply.ts).
const heldName = "packdeck-install";

function recordsFolder(home: string): string {
  return path.join(home, "commands");
}

// The watcher in engine.ts checks the same words.
export function recordOrigin(record: string): string {
  return `Packdeck agent command record ${path.basename(record).replace(/-claimed$/, "")}`;
}

// held is an absolute path; the record keeps it with the mark the file holds now.
export function newCommandRecord(home: string, held?: string): string {
  fs.mkdirSync(recordsFolder(home), { recursive: true });
  const record = fs.mkdtempSync(path.join(recordsFolder(home), "command-"));
  try {
    fs.writeFileSync(path.join(record, "origin"), recordOrigin(record), { flag: "wx" });
    if (held) fs.writeFileSync(path.join(record, "held"), JSON.stringify({ file: held, mark: fs.readFileSync(held, "utf8") }), { flag: "wx" });
  } catch (error) {
    for (const file of recordFiles) fs.rmSync(path.join(record, file), { force: true });
    fs.rmdirSync(record);
    throw error;
  }
  return record;
}

// Once a record shows its command started and has stopped, the file it held goes. The runner removes it, or the
// watcher, or a later Packdeck before it settles what that command did. Only the mark this record's command held,
// in a plugin Packdeck offers under this Packdeck home and reached through no link, is ever removed: a later install
// writes a new mark in the same place, which stays.
export function releaseHeld(home: string, record: string): void {
  let text: string;
  try {
    text = fs.readFileSync(path.join(record, "held"), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  const refused = new PackdeckError(`${record} names a file Packdeck does not hold, so Packdeck left it alone`);
  let held: { file?: unknown; mark?: unknown };
  try {
    held = JSON.parse(text) as typeof held;
  } catch {
    throw refused;
  }
  const { file, mark } = held ?? {};
  const offered = path.join(path.resolve(home), "generated", "marketplace", "plugins");
  if (typeof file !== "string" || typeof mark !== "string" || !path.isAbsolute(file) || path.basename(file) !== heldName || path.dirname(path.dirname(file)) !== offered) {
    throw refused;
  }
  let real: string;
  let stat: fs.Stats;
  try {
    real = fs.realpathSync(path.dirname(file));
    stat = fs.lstatSync(file);
    if (real !== path.join(fs.realpathSync(offered), path.basename(path.dirname(file)))) throw refused;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  if (!stat.isFile()) throw refused;
  if (fs.readFileSync(file, "utf8") === mark) fs.rmSync(file);
}

function isPackdecks(record: string): boolean {
  try {
    return fs.readFileSync(path.join(record, "origin"), "utf8") === recordOrigin(record);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

// Checks the whole record before anything in it is changed, so a folder holding anything else is left alone.
function assertRecordOnly(record: string): void {
  if (!isPackdecks(record)) {
    throw new PackdeckError(`${record} is not an agent command record Packdeck wrote, so Packdeck left it alone`);
  }
  for (const entry of fs.readdirSync(record, { withFileTypes: true })) {
    if (!recordFiles.includes(entry.name) || !entry.isFile()) {
      throw new PackdeckError(`Packdeck found ${entry.name}, which it did not write, in its agent command record ${record}, so it stopped before reading or changing settings: the command may still be running`);
    }
  }
}

export function removeCommandRecord(record: string): void {
  assertRecordOnly(record);
  for (const file of recordFiles) fs.rmSync(path.join(record, file), { force: true });
  fs.rmdirSync(record);
}

function refuse(record: string): never {
  throw new PackdeckError(`An agent command an earlier Packdeck started may still be running, so Packdeck stopped before reading or changing settings. Try again once it has stopped; if it has, delete ${record}`);
}

export function assertCommandsStopped(home: string): void {
  const folder = recordsFolder(home);
  let names: string[];
  try {
    if (!fs.lstatSync(folder).isDirectory()) throw new Error("not a folder");
    names = fs.readdirSync(folder);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw new PackdeckError(`Packdeck could not read the records of agent commands it started in ${folder}, so it stopped before reading or changing settings: one may still be running`);
  }
  for (const name of names) {
    let record = path.join(folder, name);
    if (!recordName.test(name)) continue;
    try {
      if (!fs.lstatSync(record).isDirectory() || !isPackdecks(record)) continue;
      assertRecordOnly(record);
      record = claimed(record);
      if (process.platform === "win32" ? jobRunning(record) : groupRunning(record)) refuse(record);
      // The command started only once its group, or on Windows "started", is in its record.
      if (fs.existsSync(path.join(record, process.platform === "win32" ? "started" : "group"))) releaseHeld(home, record);
      removeCommandRecord(record);
    } catch (error) {
      if (error instanceof PackdeckError) throw error;
      refuse(record);
    }
  }
}

// A command publishes its group before it starts, into its record. Moving a record that has no group yet means the
// command can no longer publish one, so it never starts; the watcher claims a record the same way. On Windows the
// launcher creates its job and then writes "started" in its record before it lets the command run, so once the
// record is moved, a job that does not exist yet never runs anything.
function claimed(record: string): string {
  if (record.endsWith("-claimed")) return record;
  if (process.platform !== "win32" && fs.existsSync(path.join(record, "group"))) return record;
  fs.renameSync(record, `${record}-claimed`);
  return `${record}-claimed`;
}

function groupRunning(record: string): boolean {
  let text: string;
  try {
    text = fs.readFileSync(path.join(record, "group"), "utf8");
  } catch (error) {
    // Only a claimed record can lack a group, and its command can no longer start.
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
  // An empty or partial group is still being published. A number that cannot be a process group, 1 above all, which
  // would reach every process Packdeck may signal, identifies no command, so the record is not confirmed.
  if (!/^[1-9][0-9]{0,9}$/.test(text) || Number(text) < 2 || Number(text) > 2147483647) return true;
  try {
    process.kill(-Number(text), 0);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    throw error;
  }
}

// Exits 0 when the named job is gone. While the launcher lives it holds the job, which ends with it. A Local job name
// is looked up only in this Windows session, so a job a launcher started in another session cannot be checked.
const jobCheck = `$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Diagnostics;
using System.Runtime.InteropServices;
public static class PackdeckJobCheck {
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  static extern IntPtr OpenJobObject(int access, bool inherit, string name);
  public static int Active(string name, string session) {
    if (session != "" && session != Process.GetCurrentProcess().SessionId.ToString()) return 1;
    // JOB_OBJECT_QUERY. A job is gone once no handle and no process holds it: ERROR_FILE_NOT_FOUND.
    IntPtr job = OpenJobObject(4, false, name);
    return job == IntPtr.Zero && Marshal.GetLastWin32Error() == 2 ? 0 : 1;
  }
}
'@
exit [PackdeckJobCheck]::Active($env:PACKDECK_JOB_NAME, $env:PACKDECK_JOB_SESSION)
`;

function jobRunning(record: string): boolean {
  let name: string;
  try {
    name = fs.readFileSync(path.join(record, "job"), "utf8");
  } catch (error) {
    // Packdeck names the job before it starts the launcher, so a record without one started nothing.
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
  // An empty or unrecognised name names no job that can be checked, so it cannot show the command never started.
  if (!/^Local\\packdeck-[0-9a-f-]{36}$/.test(name)) return true;
  // Once the command may run, "started" holds the launcher's session. A record without it was moved before this
  // check, so its launcher can no longer write "started" and its command never runs.
  let session = "";
  try {
    session = fs.readFileSync(path.join(record, "started"), "utf8");
    if (!/^[0-9]{1,10}$/.test(session)) return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const shell = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const check = spawnSync(shell, ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(jobCheck, "utf16le").toString("base64")], {
    stdio: "ignore",
    env: { ...process.env, PACKDECK_JOB_NAME: name, PACKDECK_JOB_SESSION: session },
    timeout: 60_000,
  });
  return check.status !== 0;
}
