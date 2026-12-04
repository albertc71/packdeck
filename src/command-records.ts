import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { PackdeckError } from "./store.ts";

// Every agent command Packdeck starts has a folder here until Packdeck confirms that the command and every program
// it started have stopped. A folder outlives a Packdeck that was stopped or could not confirm that, so a later
// Packdeck can tell whether those programs may still write an agent's settings before it reads or changes them.
// On macOS and Linux the folder holds the command's process group in "group"; on Windows, its job's name in "job"
// and the launcher's "result". A folder is removed only once it holds nothing but those files and shows its command
// stopped. Anything Packdeck cannot read or confirm keeps settings untouched, and is left as it is.
const recordName = /^command-[A-Za-z0-9]{6}(-claimed)?$/;
const recordFiles = ["group", "job", "result"];

function recordsFolder(home: string): string {
  return path.join(home, "commands");
}

export function newCommandRecord(home: string): string {
  fs.mkdirSync(recordsFolder(home), { recursive: true });
  return fs.mkdtempSync(path.join(recordsFolder(home), "command-"));
}

// Checks the whole record before anything in it is changed, so a folder holding anything else is left alone.
function assertRecordOnly(record: string): void {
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
      if (!fs.lstatSync(record).isDirectory()) continue;
      assertRecordOnly(record);
      if (process.platform === "win32") {
        if (jobRunning(record)) refuse(record);
      } else {
        record = claimed(record);
        if (groupRunning(record)) refuse(record);
      }
      removeCommandRecord(record);
    } catch (error) {
      if (error instanceof PackdeckError) throw error;
      refuse(record);
    }
  }
}

// A command publishes its group before it starts, into its record. Moving a record that has no group yet means the
// command can no longer publish one, so it never starts; the watcher claims a record the same way.
function claimed(record: string): string {
  if (fs.existsSync(path.join(record, "group")) || record.endsWith("-claimed")) return record;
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
  // An empty or partial group is still being published.
  if (!/^[1-9][0-9]*$/.test(text)) return true;
  try {
    process.kill(-Number(text), 0);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    throw error;
  }
}

// Exits 0 when the named job is gone or holds no process.
const jobCheck = `$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class PackdeckJobCheck {
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  static extern IntPtr OpenJobObject(int access, bool inherit, string name);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool QueryInformationJobObject(IntPtr job, int infoClass, IntPtr info, int length, IntPtr returned);
  public static int Active(string name) {
    // JOB_OBJECT_QUERY. A job is gone once no handle and no process holds it: ERROR_FILE_NOT_FOUND.
    IntPtr job = OpenJobObject(4, false, name);
    if (job == IntPtr.Zero) return Marshal.GetLastWin32Error() == 2 ? 0 : 1;
    // JOBOBJECT_BASIC_ACCOUNTING_INFORMATION (class 1) holds ActiveProcesses at byte 40.
    IntPtr accounting = Marshal.AllocHGlobal(48);
    if (!QueryInformationJobObject(job, 1, accounting, 48, IntPtr.Zero)) return 1;
    return Marshal.ReadInt32(accounting, 40) == 0 ? 0 : 1;
  }
}
'@
exit [PackdeckJobCheck]::Active($env:PACKDECK_JOB_NAME)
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
  const shell = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const check = spawnSync(shell, ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(jobCheck, "utf16le").toString("base64")], {
    stdio: "ignore",
    env: { ...process.env, PACKDECK_JOB_NAME: name },
    timeout: 60_000,
  });
  return check.status !== 0;
}
