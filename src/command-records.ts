import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { PackdeckError } from "./store.ts";

// Every agent command Packdeck starts has a folder here until Packdeck confirms that the command and every program
// it started have stopped. A folder outlives a Packdeck that was stopped or could not confirm that, so a later
// Packdeck can tell whether those programs may still write an agent's settings before it reads or changes them.
// On macOS and Linux the folder holds the command's process group in "group"; on Windows, its job's name in "job".
function recordsFolder(home: string): string {
  return path.join(home, "commands");
}

export function newCommandRecord(home: string): string {
  fs.mkdirSync(recordsFolder(home), { recursive: true });
  return fs.mkdtempSync(path.join(recordsFolder(home), "command-"));
}

export function assertCommandsStopped(home: string): void {
  let names: string[];
  try {
    names = fs.readdirSync(recordsFolder(home));
  } catch {
    return;
  }
  for (const name of names) {
    const record = path.join(recordsFolder(home), name);
    if (process.platform === "win32" ? jobRunning(record) : groupRunning(record)) {
      throw new PackdeckError(`An agent command an earlier Packdeck started may still be running, so Packdeck stopped before reading or changing settings. Try again once it has stopped; if it has, delete ${record}`);
    }
    fs.rmSync(record, { recursive: true, force: true });
  }
}

function groupRunning(record: string): boolean {
  let group: number;
  try {
    group = Number(fs.readFileSync(path.join(record, "group"), "utf8"));
  } catch {
    // The command records its group as it starts, a moment after the folder is made. A folder that never got one
    // within a few seconds belongs to a command that never started.
    return Date.now() - fs.statSync(record).mtimeMs < 5000;
  }
  if (!(group > 1)) return false;
  try {
    process.kill(-group, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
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
  } catch {
    // Packdeck names the job before it starts the launcher, so a folder without one started nothing.
    return false;
  }
  const shell = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const check = spawnSync(shell, ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(jobCheck, "utf16le").toString("base64")], {
    stdio: "ignore",
    env: { ...process.env, PACKDECK_JOB_NAME: name },
    timeout: 60_000,
  });
  return check.status !== 0;
}
