import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { PackdeckError } from "./store.ts";

// Every agent command Packdeck starts has a folder here until Packdeck confirms that the command and every program
// it started have stopped. A folder outlives a Packdeck that was stopped or could not confirm that, so a later
// Packdeck can tell whether those programs may still write an agent's settings before it reads or changes them.
// Packdeck writes "origin" first, before anything can start; a folder without it is not Packdeck's record, or is one
// whose command never started, and is left alone. One whose origin is missing or changed but that names a command's
// group or job, or shows it started, may be Packdeck's with its command still running, so it stops recovery. On macOS and Linux the folder holds the command's process group
// in "group"; on Windows, its job's name in "job", "started" with the launcher's Windows session once the launcher
// lets the command run, and the launcher's "result". A folder is removed only once it holds nothing but those files
// and shows its command stopped.
// Anything Packdeck cannot read or confirm keeps settings untouched, and is left as it is.
const recordName = /^command-[A-Za-z0-9]{6}(-claimed)?$/;
// "origin" goes last, so a record interrupted while it is removed still shows it is Packdeck's, and "started" goes
// before "job", so it never shows a command started without naming the job to check.
const recordFiles = ["group", "started", "result", "job", "origin"];

function recordsFolder(home: string): string {
  return path.join(home, "commands");
}

// The watcher in engine.ts checks the same words.
export function recordOrigin(record: string): string {
  return `Packdeck agent command record ${path.basename(record).replace(/-claimed$/, "")}`;
}

export function newCommandRecord(home: string): string {
  fs.mkdirSync(recordsFolder(home), { recursive: true });
  const record = fs.mkdtempSync(path.join(recordsFolder(home), "command-"));
  try {
    fs.writeFileSync(path.join(record, "origin"), recordOrigin(record), { flag: "wx" });
  } catch (error) {
    for (const file of recordFiles) fs.rmSync(path.join(record, file), { force: true });
    fs.rmdirSync(record);
    throw error;
  }
  return record;
}

function exists(file: string): boolean {
  try {
    fs.lstatSync(file);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

function isPackdecks(record: string): boolean {
  const origin = path.join(record, "origin");
  return exists(origin) && fs.lstatSync(origin).isFile() && fs.readFileSync(origin, "utf8") === recordOrigin(record);
}

// Checks the whole record before anything in it is changed, so a folder holding anything else is left alone.
// A record or records folder reached through a link may lead anywhere, so only a real folder is checked or changed.
function assertRecordOnly(record: string): void {
  if (!fs.lstatSync(path.dirname(record)).isDirectory() || !fs.lstatSync(record).isDirectory() || !isPackdecks(record)) {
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

export function assertCommandsStopped(home: string, { readOnly = false } = {}): void {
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
      const stat = fs.lstatSync(record);
      // A link may stand where a record was, as the watcher leaves it while that record's command runs.
      if (stat.isSymbolicLink()) refuse(record);
      if (!stat.isDirectory()) continue;
      if (!isPackdecks(record)) {
        if (["group", "job", "started"].some((file) => exists(path.join(record, file)))) refuse(record);
        continue;
      }
      assertRecordOnly(record);
      if (!readOnly) record = claimed(record);
      if (process.platform === "win32" ? jobRunning(record) : groupRunning(record)) refuse(record);
      if (!readOnly) removeCommandRecord(record);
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
    // Packdeck names the job before it starts the launcher, so a record without one started nothing, unless it shows
    // the launcher let its command run, when the job that would show it stopped is no longer named.
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return exists(path.join(record, "started"));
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
