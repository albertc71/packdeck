// How Packdeck runs a command on Windows so that it can stop it with everything it started, and how it finds out
// later whether such a command still runs. Both need Windows' job objects, which neither Node.js nor PowerShell offers
// by itself. Node.js 26.1 and newer can call Windows directly (node:ffi), so there a second Node.js process holds the
// job. Older versions use a PowerShell script that compiles C#, which Windows refuses on a PC that limits PowerShell
// to its Constrained Language Mode; that script then says so and starts nothing.
import { spawnSync } from "node:child_process";
import path from "node:path";

export interface WindowsJob {
  line: string;
  // Up to 0xFFFFFFFE; the PowerShell launcher's wait takes 0xFFFFFFFF as no limit.
  limitMs: number;
  name: string;
  // The launcher writes how the command ended here, in the command's record folder.
  result: string;
  // A file whose appearance ends the whole job.
  cancel?: string;
  // Ends whatever the command left running as soon as the command itself exits.
  endWithCommand?: boolean;
}

export interface LauncherCommand {
  file: string;
  args: string[];
  env: NodeJS.ProcessEnv;
}

// The launcher's result when Windows limits PowerShell: nothing was started.
export const POWERSHELL_LIMITED = "powershell-limited";
const CHECK_LIMITED = 3;

// One argument of a Windows command line, quoted as programs split it.
export function quoteWindowsArgument(argument: string): string {
  if (argument !== "" && !/[\s"]/.test(argument)) return argument;
  return `"${argument.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, "$1$1")}"`;
}

// The environment for the job launcher: none of its own controls is inherited in any spelling, so each caller's
// launcher waits as that caller sets it, whatever Packdeck itself was started with.
export function launcherEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return windowsEnv(Object.fromEntries(Object.entries(env).filter(([name]) => !name.toUpperCase().startsWith("PACKDECK_JOB_"))));
}

// Windows variable names ignore case. When two names differ only in case, Node passes a child the first in
// sorted order, so the launcher, its command and the PATH lookup below all use that one.
function windowsEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const seen = new Set<string>();
  const kept: NodeJS.ProcessEnv = {};
  for (const key of Object.keys(env).sort()) {
    if (seen.has(key.toUpperCase()) || env[key] === undefined) continue;
    seen.add(key.toUpperCase());
    kept[key] = env[key];
  }
  return kept;
}

// The Windows functions both Node.js scripts call. A probe loads all of them before a command is trusted to them.
const kernel32 = `const ffi = require("node:ffi");
const p = "pointer", u = "uint32", i = "int32";
const { functions: k } = ffi.dlopen("kernel32.dll", {
  CreateJobObjectW: { return: p, arguments: [p, p] },
  OpenJobObjectW: { return: p, arguments: [u, i, p] },
  SetInformationJobObject: { return: i, arguments: [p, i, p, u] },
  QueryInformationJobObject: { return: i, arguments: [p, i, p, u, p] },
  AssignProcessToJobObject: { return: i, arguments: [p, p] },
  TerminateJobObject: { return: i, arguments: [p, u] },
  CreateProcessW: { return: i, arguments: [p, p, p, p, i, u, p, p, p, p] },
  TerminateProcess: { return: i, arguments: [p, u] },
  ResumeThread: { return: u, arguments: [p] },
  WaitForSingleObject: { return: u, arguments: [p, u] },
  GetExitCodeProcess: { return: i, arguments: [p, p] },
  GetStdHandle: { return: p, arguments: [u] },
  SetHandleInformation: { return: i, arguments: [p, u, u] },
  ProcessIdToSessionId: { return: i, arguments: [u, p] },
  FormatMessageW: { return: u, arguments: [u, p, u, u, p, u, p] },
  GetLastError: { return: u, arguments: [] },
  SetLastError: { return: "void", arguments: [u] },
});
const wide = (text) => Buffer.from(text + String.fromCharCode(0), "utf16le");
const ownSession = () => {
  const session = Buffer.alloc(4);
  if (!k.ProcessIdToSessionId(process.pid, session)) throw new Error("Windows did not name this session");
  return String(session.readUInt32LE(0));
};
`;

// Exits 0 only where every function above loaded. The structures below are laid out for 64-bit Windows.
const nodeProbe = `${kernel32}process.exit(["x64", "arm64"].includes(process.arch) && ownSession() ? 0 : 1);
`;

// Follows the PowerShell launcher below step for step, with the same variables in and the same result out.
export const nodeLauncher = `${kernel32}const fs = require("node:fs"), path = require("node:path");
const take = (name) => {
  const value = process.env["PACKDECK_JOB_" + name];
  delete process.env["PACKDECK_JOB_" + name];
  return value;
};
const line = take("LINE"), limit = Number(take("LIMIT")), name = take("NAME"), result = take("RESULT");
const cancel = take("CANCEL"), endWithCommand = take("END_WITH_COMMAND") === "1";
// Kept from this process, which they would change, and given back for the command.
Object.assign(process.env, JSON.parse(take("ASIDE") || "{}"));
const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const refused = (what, code = k.GetLastError()) => {
  const text = Buffer.alloc(1024);
  // FORMAT_MESSAGE_FROM_SYSTEM | FORMAT_MESSAGE_IGNORE_INSERTS
  const length = k.FormatMessageW(0x1200, null, code, 0, text, 512, null);
  return new Error((length ? text.toString("utf16le", 0, length * 2).trim() : what + " failed") + " (Windows error " + code + ")");
};
// True from the command's creation until it and everything it started are confirmed stopped.
let running = false;
function run() {
  const clock = performance.now();
  const session = ownSession();
  const job = k.CreateJobObjectW(null, wide(name));
  if (!job) throw refused("CreateJobObject");
  // JOBOBJECT_EXTENDED_LIMIT_INFORMATION (class 9): LimitFlags at byte 16, KILL_ON_JOB_CLOSE, so a stopped launcher
  // takes the job with it.
  const limits = Buffer.alloc(144);
  limits.writeUInt32LE(0x2000, 16);
  if (!k.SetInformationJobObject(job, 9, limits, 144)) throw refused("SetInformationJobObject");
  // STARTUPINFOW with STARTF_USESTDHANDLES: the command writes to the pipes Packdeck reads. Node.js marks its own
  // standard handles as not inherited when it starts, so they are marked back.
  const startup = Buffer.alloc(104), info = Buffer.alloc(24);
  startup.writeUInt32LE(104, 0);
  startup.writeUInt32LE(0x100, 60);
  for (const [which, at] of [[-10, 80], [-11, 88], [-12, 96]]) {
    const handle = k.GetStdHandle(which >>> 0) || 0n;
    k.SetHandleInformation(handle, 1, 1);
    startup.writeBigUInt64LE(BigInt.asUintN(64, handle), at);
  }
  // CREATE_SUSPENDED, so the command cannot start a program before it is in the job.
  if (!k.CreateProcessW(null, wide(line), null, null, 1, 0x4, null, null, startup, info)) throw refused("CreateProcess");
  running = true;
  const command = info.readBigUInt64LE(0), thread = info.readBigUInt64LE(8);
  // Only while the command is still suspended: it started nothing, so it has stopped once its own exit is seen.
  const undo = () => {
    if (k.TerminateProcess(command, 1) && k.WaitForSingleObject(command, 10000) === 0) running = false;
  };
  if (!k.AssignProcessToJobObject(job, command)) {
    const error = refused("AssignProcessToJobObject");
    undo();
    throw error;
  }
  // "started" tells a later Packdeck the command ran, with the only session where it can find this job. A later
  // Packdeck moves the record of a launcher whose job it does not find, and then "started" cannot be written, so the
  // command never runs; once the job exists, a later Packdeck refuses.
  try {
    fs.writeFileSync(path.join(path.dirname(result), "started"), session);
  } catch (error) {
    undo();
    throw error;
  }
  const cancelled = () => Boolean(cancel) && fs.existsSync(cancel);
  // A cancel already here leaves the command suspended, having run none of its own code; the wait below ends the job.
  // One written after this check is acted on by that wait.
  const neverRan = cancelled();
  if (!neverRan && k.ResumeThread(thread) === 0xffffffff) {
    const error = refused("ResumeThread");
    undo();
    throw error;
  }
  const over = () => performance.now() - clock >= limit || cancelled();
  const accounting = Buffer.alloc(48);
  // JOBOBJECT_BASIC_ACCOUNTING_INFORMATION (class 1) holds ActiveProcesses at byte 40.
  const empty = () => {
    if (!k.QueryInformationJobObject(job, 1, accounting, 48, null)) throw refused("QueryInformationJobObject");
    return accounting.readUInt32LE(40) === 0;
  };
  let code = 1, exited = false;
  while (!exited && !over()) exited = k.WaitForSingleObject(command, 50) === 0;
  if (exited) {
    const status = Buffer.alloc(4);
    if (k.GetExitCodeProcess(command, status)) code = status.readInt32LE(0);
    // The command's own exit does not end the wait: a program it started may still write settings.
    while (!endWithCommand && !over()) {
      if (empty()) return { outcome: "exited", code };
      pause(50);
    }
  }
  k.TerminateJobObject(job, 1);
  for (let waited = 0; waited <= 10000; waited += 50) {
    if (empty()) {
      if (exited && endWithCommand) return { outcome: "exited", code };
      return { outcome: neverRan ? "not-started" : "stopped", code: 1 };
    }
    pause(50);
  }
  return { code: 1 };
}
let ended;
try {
  ended = run();
} catch (error) {
  ended = running
    ? { code: 1, message: "Could not confirm that " + line + " stopped: " + error.message }
    : { outcome: "not-started", code: 1, message: "Could not start " + line + ": " + error.message };
}
try {
  if (ended.message) fs.writeSync(2, ended.message + String.fromCharCode(10));
} catch {
  // Nobody reads the message any more; the result still counts.
}
// Outside the first try: a result that cannot be written confirms nothing, and must not become "not-started".
if (ended.outcome) fs.writeFileSync(result, ended.outcome);
process.exit(ended.code);
`;

// Exits 0 when the named job is gone. A job is gone once no handle and no process holds it: ERROR_FILE_NOT_FOUND.
// Node.js does not promise that Windows' last error is still the one its previous call left, so a value no Windows
// call sets goes in first, and only the same answer three times over counts.
export const nodeCheck = `${kernel32}const name = process.env.PACKDECK_JOB_NAME, session = process.env.PACKDECK_JOB_SESSION;
const gone = () => {
  k.SetLastError(0x20000000);
  // JOB_OBJECT_QUERY
  const job = k.OpenJobObjectW(4, 0, wide(name));
  return !job && k.GetLastError() === 2;
};
process.exit((!session || session === ownSession()) && gone() && gone() && gone() ? 0 : 1);
`;

export const nodeArgs = (script: string) => ["--experimental-ffi", "--disable-warning=ExperimentalWarning", "--input-type=commonjs", "-e", script];

// Variables that change how Node.js itself starts, such as NODE_OPTIONS, or that can stop it.
const changesNode = (name: string) => /^(NODE_|OPENSSL_)/i.test(name);
export const withoutNodeVariables = (env: NodeJS.ProcessEnv) => Object.fromEntries(Object.entries(env).filter(([name]) => !changesNode(name)));

// The desktop app's own Node.js is built without node:ffi, so the Windows app carries Node.js's node.exe beside it.
export function candidateNode(versions: NodeJS.ProcessVersions, execPath: string, resourcesPath: string | undefined): string | null {
  if (versions.electron) return resourcesPath ? path.join(resourcesPath, "node", "node.exe") : null;
  const [major, minor] = versions.node.split(".").map(Number);
  return major > 26 || (major === 26 && minor >= 1) ? execPath : null;
}

let workingNode: string | undefined;

// The Node.js that can call Windows here, or null. node:ffi is experimental, so a version that should have it is asked
// first. A failure is not remembered: a busy PC can fail one probe, and PowerShell answers meanwhile.
export function nodeWithFfi(): string | null {
  if (workingNode) return workingNode;
  const node = candidateNode(process.versions, process.execPath, (process as { resourcesPath?: string }).resourcesPath);
  if (!node) return null;
  const probe = spawnSync(node, nodeArgs(nodeProbe), { stdio: "ignore", env: withoutNodeVariables(process.env), timeout: 10_000, windowsHide: true });
  if (probe.status !== 0) return null;
  return (workingNode = node);
}

export function powershell(script: string): { file: string; args: string[] } {
  return {
    file: path.win32.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
    args: ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")],
  };
}

// An environment for Node.js to start in and the variables that would change how it starts, which its script gives back
// to the command it starts.
export function nodeEnv(env: NodeJS.ProcessEnv): { env: NodeJS.ProcessEnv; aside: string } {
  return { env: withoutNodeVariables(env), aside: JSON.stringify(Object.fromEntries(Object.entries(env).filter(([name]) => changesNode(name)))) };
}

// The program that runs the job, for a caller to start with the command's own input, output and folder.
export function jobLauncher(env: NodeJS.ProcessEnv, job: WindowsJob, node = nodeWithFfi()): LauncherCommand {
  const base = launcherEnv(env);
  const controls = {
    PACKDECK_JOB_LINE: job.line,
    PACKDECK_JOB_LIMIT: String(Math.min(job.limitMs, 0xfffffffe)),
    PACKDECK_JOB_NAME: job.name,
    PACKDECK_JOB_RESULT: job.result,
    ...(job.cancel ? { PACKDECK_JOB_CANCEL: job.cancel } : {}),
    ...(job.endWithCommand ? { PACKDECK_JOB_END_WITH_COMMAND: "1" } : {}),
  };
  if (!node) return { ...powershell(powershellLauncher), env: { ...base, ...controls } };
  const { env: nodes, aside } = nodeEnv(base);
  return { file: node, args: nodeArgs(nodeLauncher), env: { ...nodes, ...controls, PACKDECK_JOB_ASIDE: aside } };
}

// Whether the named job is gone. "limited" means PowerShell could not look because Windows limits it.
export function jobState(name: string, session: string, node = nodeWithFfi()): "gone" | "unconfirmed" | "limited" {
  const { file, args } = node ? { file: node, args: nodeArgs(nodeCheck) } : powershell(powershellCheck);
  const check = spawnSync(file, args, {
    stdio: "ignore",
    env: { ...withoutNodeVariables(process.env), PACKDECK_JOB_NAME: name, PACKDECK_JOB_SESSION: session },
    timeout: 60_000,
  });
  if (check.status === 0) return "gone";
  return !node && check.status === CHECK_LIMITED ? "limited" : "unconfirmed";
}

export function powershellLimitedNote(versions: NodeJS.ProcessVersions = process.versions): string {
  const limit = "Windows limits PowerShell on this PC (Constrained Language Mode), so Packdeck needs Node.js 26.1 or newer with its node:ffi module";
  if (versions.electron) return `${limit}, and the copy inside the Packdeck app is missing or did not run; install the app again`;
  return `${limit}; it runs on Node.js ${versions.node}${candidateNode(versions, "node", undefined) ? ", whose node:ffi did not work" : ""}`;
}

// Windows has no process groups, so the command runs in a job object. It starts suspended and joins the job
// before it runs; every program it starts joins the job too and cannot leave it. The launcher waits until the job
// holds no process, and at the time limit ends the whole job and waits for that. The job also ends if the launcher
// itself is stopped. Packdeck tracks nothing by process id. The job is named, so a later Packdeck can tell whether
// it still holds a program, and the launcher writes how the command ended to a file only once that is confirmed:
// "exited", "stopped" at the time limit or on a cancel, or "not-started", also when the cancel marker was already
// there at the check just before the command would be let run. A launcher that ends any other way confirms nothing.
const powershellLauncher = `$ErrorActionPreference = 'Stop'
# Before any .NET call: a limited PowerShell refuses those, and could then not say that nothing started.
if ($ExecutionContext.SessionState.LanguageMode -ne 'FullLanguage') {
  # A module path from PowerShell 7 can keep Set-Content from loading.
  $env:PSModulePath = "$PSHOME\\Modules"
  Set-Content -LiteralPath $env:PACKDECK_JOB_RESULT -Value '${POWERSHELL_LIMITED}' -NoNewline -Encoding ascii
  exit 1
}
# Progress records would reach the command's error output, which Packdeck reads.
$ProgressPreference = 'SilentlyContinue'
$line = $env:PACKDECK_JOB_LINE
$limit = [uint32]$env:PACKDECK_JOB_LIMIT
$name = $env:PACKDECK_JOB_NAME
$result = $env:PACKDECK_JOB_RESULT
$cancel = $env:PACKDECK_JOB_CANCEL
$endWithCommand = $env:PACKDECK_JOB_END_WITH_COMMAND -eq '1'
$record = [IO.Path]::GetDirectoryName($result)
foreach ($key in 'PACKDECK_JOB_LINE', 'PACKDECK_JOB_LIMIT', 'PACKDECK_JOB_NAME', 'PACKDECK_JOB_RESULT', 'PACKDECK_JOB_CANCEL', 'PACKDECK_JOB_END_WITH_COMMAND') {
  [Environment]::SetEnvironmentVariable($key, $null)
}
try {
Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
public static class PackdeckJob {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  struct StartupInfo {
    public int cb; public string reserved, desktop, title;
    public int x, y, width, height, columns, rows, fill, flags;
    public short show, reserved2; public IntPtr reserved3, input, output, error;
  }
  [StructLayout(LayoutKind.Sequential)]
  struct ProcessInfo { public IntPtr process, thread; public int processId, threadId; }
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  static extern bool CreateProcess(string application, StringBuilder line, IntPtr processAttributes, IntPtr threadAttributes, bool inheritHandles, int flags, IntPtr environment, string directory, ref StartupInfo startup, out ProcessInfo info);
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  static extern IntPtr CreateJobObject(IntPtr attributes, string name);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool SetInformationJobObject(IntPtr job, int infoClass, IntPtr info, int length);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool TerminateJobObject(IntPtr job, uint code);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool TerminateProcess(IntPtr process, uint code);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool QueryInformationJobObject(IntPtr job, int infoClass, IntPtr info, int length, IntPtr returned);
  [DllImport("kernel32.dll")] static extern uint ResumeThread(IntPtr thread);
  [DllImport("kernel32.dll")] static extern uint WaitForSingleObject(IntPtr handle, uint milliseconds);
  [DllImport("kernel32.dll")] static extern bool GetExitCodeProcess(IntPtr process, out uint code);
  [DllImport("kernel32.dll")] static extern IntPtr GetStdHandle(int which);

  // 0 when the job emptied by itself, 1 when it was ended at the time limit and emptied, 2 when it did not empty.
  public static int Outcome;
  // True from the command's start until the launcher confirms it and everything it started have stopped.
  public static bool Running;
  // True when a cancel came before the command ran any of its own code.
  public static bool NeverRan;

  static bool Empty(IntPtr job, IntPtr accounting) {
    // JOBOBJECT_BASIC_ACCOUNTING_INFORMATION (class 1) holds ActiveProcesses at byte 40.
    if (!QueryInformationJobObject(job, 1, accounting, 48, IntPtr.Zero)) throw new Win32Exception();
    return Marshal.ReadInt32(accounting, 40) == 0;
  }

  // cancel, when set, names a file whose appearance ends the whole job; endWithCommand ends whatever the command
  // left running as soon as the command itself exits. Settings commands set neither.
  public static int Run(string line, uint limit, string name, string record, string cancel, bool endWithCommand) {
    if (string.IsNullOrEmpty(cancel)) cancel = null;
    Stopwatch clock = Stopwatch.StartNew();
    IntPtr job = CreateJobObject(IntPtr.Zero, name);
    if (job == IntPtr.Zero) throw new Win32Exception();
    // JOBOBJECT_EXTENDED_LIMIT_INFORMATION (class 9): LimitFlags at byte 16, KILL_ON_JOB_CLOSE, so a stopped
    // launcher takes the job with it.
    int size = IntPtr.Size == 8 ? 144 : 112;
    IntPtr limits = Marshal.AllocHGlobal(size);
    for (int offset = 0; offset < size; offset += 4) Marshal.WriteInt32(limits, offset, 0);
    Marshal.WriteInt32(limits, 16, 0x2000);
    if (!SetInformationJobObject(job, 9, limits, size)) throw new Win32Exception();
    StartupInfo startup = new StartupInfo();
    startup.cb = Marshal.SizeOf(startup);
    startup.flags = 0x100; // STARTF_USESTDHANDLES: the command writes to the pipes Packdeck reads.
    startup.input = GetStdHandle(-10);
    startup.output = GetStdHandle(-11);
    startup.error = GetStdHandle(-12);
    ProcessInfo info;
    // CREATE_SUSPENDED, so the command cannot start a program before it is in the job.
    if (!CreateProcess(null, new StringBuilder(line), IntPtr.Zero, IntPtr.Zero, true, 0x4, IntPtr.Zero, null, ref startup, out info)) throw new Win32Exception();
    Running = true;
    if (!AssignProcessToJobObject(job, info.process)) {
      int error = Marshal.GetLastWin32Error();
      // Still suspended, so it started nothing; it has stopped once its exit is seen.
      if (TerminateProcess(info.process, 1) && WaitForSingleObject(info.process, 10000) == 0) Running = false;
      throw new Win32Exception(error);
    }
    // "started" tells a later Packdeck the command ran. A later Packdeck moves the record of a launcher whose job
    // it does not find, and then "started" cannot be written, so the command never runs; once the job exists, a
    // later Packdeck refuses.
    try {
      // With the launcher's session, the only one where a later Packdeck can find its job.
      File.WriteAllText(Path.Combine(record, "started"), Process.GetCurrentProcess().SessionId.ToString());
    } catch {
      if (TerminateProcess(info.process, 1) && WaitForSingleObject(info.process, 10000) == 0) Running = false;
      throw;
    }
    // This check acts only on a cancel marker present when it runs. Packdeck's cancel is a file it never removes,
    // so a marker written earlier, even while PowerShell was still starting, is still here, and the command stays
    // suspended without running any of its own code; the wait below then ends the job. A marker written after
    // this check, even before ResumeThread, does not stop the command from running; the wait below acts on it and
    // ends the job.
    if (cancel != null && File.Exists(cancel)) NeverRan = true;
    else ResumeThread(info.thread);
    IntPtr accounting = Marshal.AllocHGlobal(48);
    uint code = 1;
    bool exited;
    if (cancel == null) {
      exited = WaitForSingleObject(info.process, limit) == 0;
    } else {
      exited = false;
      while (clock.ElapsedMilliseconds < limit && !File.Exists(cancel)) {
        if (WaitForSingleObject(info.process, 50) == 0) { exited = true; break; }
      }
    }
    if (exited && endWithCommand) {
      GetExitCodeProcess(info.process, out code);
      TerminateJobObject(job, 1);
      for (int waited = 0; waited <= 10000; waited += 50) {
        if (Empty(job, accounting)) {
          Running = false;
          return unchecked((int)code);
        }
        Thread.Sleep(50);
      }
      Outcome = 2;
      return 1;
    }
    // The command's own exit does not end the wait: a program it started may still write settings.
    if (exited) {
      GetExitCodeProcess(info.process, out code);
      while (clock.ElapsedMilliseconds < limit) {
        if (Empty(job, accounting)) {
          Running = false;
          return unchecked((int)code);
        }
        Thread.Sleep(50);
      }
    }
    TerminateJobObject(job, 1);
    for (int waited = 0; waited <= 10000; waited += 50) {
      if (Empty(job, accounting)) {
        Running = false;
        Outcome = 1;
        return 1;
      }
      Thread.Sleep(50);
    }
    Outcome = 2;
    return 1;
  }
}
'@
  $code = [PackdeckJob]::Run($line, $limit, $name, $record, $cancel, $endWithCommand)
} catch {
  # PowerShell would write the error as XML, since its error output is a pipe.
  $message = $_.Exception.GetBaseException().Message
  # Add-Type itself may have failed, before the class exists.
  if (([Management.Automation.PSTypeName]'PackdeckJob').Type -and [PackdeckJob]::Running) {
    [Console]::Error.WriteLine("Could not confirm that $line stopped: $message")
    exit 1
  }
  [Console]::Error.WriteLine("Could not start $line" + ': ' + $message)
  [IO.File]::WriteAllText($result, 'not-started')
  exit 1
}
if ([PackdeckJob]::Running -or [PackdeckJob]::Outcome -eq 2) { exit 1 }
if ([PackdeckJob]::Outcome -eq 1 -and [PackdeckJob]::NeverRan) {
  [IO.File]::WriteAllText($result, 'not-started')
  exit 1
}
if ([PackdeckJob]::Outcome -eq 1) {
  [IO.File]::WriteAllText($result, 'stopped')
  exit 1
}
[IO.File]::WriteAllText($result, 'exited')
exit $code
`;

// Exits 0 when the named job is gone, and CHECK_LIMITED when PowerShell is limited and so cannot look. While the launcher lives it holds the job, which ends with it. A Local job name
// is looked up only in this Windows session, so a job a launcher started in another session cannot be checked.
const powershellCheck = `$ErrorActionPreference = 'Stop'
if ($ExecutionContext.SessionState.LanguageMode -ne 'FullLanguage') { exit ${CHECK_LIMITED} }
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
