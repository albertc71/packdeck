// What Packdeck does differently in its Microsoft Store package on Windows. Windows redirects the new AppData folders a
// packaged program makes, and those of the programs it starts itself: no program outside the package sees them, and
// removing the package deletes them. A program started through the job launcher runs outside the package, with real files.
import { spawn, spawnSync, type ChildProcess, type SpawnOptions } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PackdeckError } from "./store.ts";
import { candidateNode, jobLauncher, launcherEnv, nodeArgs, nodeEnv, quoteWindowsArgument } from "./windows-job.ts";

// Electron sets windowsStore in every process of its own that has package identity, which only the Store package gives
// Packdeck.
export function inStorePackage(): boolean {
  return (process as { windowsStore?: boolean }).windowsStore === true;
}

// Only Node.js can do this here: PowerShell, the launcher's other way, would be a program the package starts itself.
function launcherNode(): string {
  const node = candidateNode(process.versions, process.execPath, (process as { resourcesPath?: string }).resourcesPath);
  if (!node) throw new PackdeckError("the Node.js inside the Packdeck app is missing; install the app again");
  return node;
}

// The launcher for one command, and the folder it writes how the command ended in.
function outside(line: string, env: NodeJS.ProcessEnv, limitMs: number) {
  const record = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-store-"));
  const result = path.join(record, "result");
  const launcher = jobLauncher(env, { line, limitMs, name: `Local\\packdeck-store-${randomUUID()}`, result, endWithCommand: true }, launcherNode());
  const ended = () => {
    try {
      return fs.readFileSync(result, "utf8");
    } catch {
      return "";
    } finally {
      fs.rmSync(record, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  };
  return { launcher, ended };
}

// Makes a folder, and any above it, so that it is a real one. Call it before anything in the package writes there: a
// folder the package made first stays redirected.
export function makeRealFolder(folder: string): void {
  // cmd expands the folder's variable once, inside quotes. A quote or line break, which no Windows name holds, would end
  // them and let the rest of the value run as commands.
  if (!folder || /["\r\n\0]/.test(folder)) throw new PackdeckError(`Packdeck cannot make the folder ${JSON.stringify(folder)}: that is not a name Windows allows`);
  if (fs.existsSync(folder)) return;
  // process.env reads names in any case on Windows, as a copy of it would not.
  const cmd = path.win32.join(process.env.SystemRoot || "C:\\Windows", "System32", "cmd.exe");
  const { launcher, ended } = outside(`"${cmd}" /d /e:on /v:off /s /c "mkdir "%PACKDECK_REAL_FOLDER%""`, { ...process.env, PACKDECK_REAL_FOLDER: folder }, 30_000);
  const run = spawnSync(launcher.file, launcher.args, { env: launcher.env, encoding: "utf8", timeout: 60_000, windowsHide: true });
  const outcome = ended();
  // Another Packdeck may have made it meanwhile, which fails this mkdir.
  if (!fs.existsSync(folder)) throw new PackdeckError(`Packdeck could not make the folder ${folder}${outcome === "exited" ? "" : " (the launcher did not finish)"}${run.stderr ? `: ${run.stderr.trim()}` : ""}`);
}

// spawn for a program that must run outside the package. Ending the returned process ends the program and everything it
// started, since the launcher holds their job.
export function spawnOutsidePackage(file: string, args: string[], options: SpawnOptions & { env: NodeJS.ProcessEnv }): ChildProcess {
  const { launcher, ended } = outside([file, ...args].map(quoteWindowsArgument).join(" "), options.env, 0xfffffffe);
  const child = spawn(launcher.file, launcher.args, { ...options, env: launcher.env });
  child.once("close", ended);
  child.once("error", ended);
  return child;
}

// The launcher ends the program and all it started at options.timeout; the longer limit around it only catches a
// launcher that hangs.
export function spawnSyncOutsidePackage(file: string, args: string[], options: { cwd: string; env: NodeJS.ProcessEnv; timeout: number }) {
  const { launcher, ended } = outside([file, ...args].map(quoteWindowsArgument).join(" "), options.env, options.timeout);
  const run = spawnSync(launcher.file, launcher.args, { cwd: options.cwd, env: launcher.env, encoding: "utf8", timeout: options.timeout + 60_000, windowsHide: true });
  const outcome = ended();
  const stderr = run.stderr ?? "";
  let error: NodeJS.ErrnoException | undefined;
  // A launcher that did not run says nothing about the program, so its code is left out.
  if (run.error) error = new Error(run.error.message);
  else if (outcome === "stopped") error = new Error(`${file} did not finish in ${options.timeout} ms`);
  else if (outcome === "not-started") {
    // Windows errors 2 and 3, no such file or folder, are what spawnSync calls ENOENT.
    error = Object.assign(new Error(stderr.trim()), /\(Windows error [23]\)/.test(stderr) ? { code: "ENOENT" } : {});
  }
  return { status: run.status, stdout: run.stdout ?? "", stderr, error };
}

// Starts the command line it is given in a new console window and outside the package, then exits. The job launcher
// cannot: it waits for its command, and the command ends with it.
export const windowStarter = `const ffi = require("node:ffi");
const p = "pointer", u = "uint32", i = "int32";
const { functions: k } = ffi.dlopen("kernel32.dll", {
  InitializeProcThreadAttributeList: { return: i, arguments: [p, u, u, p] },
  UpdateProcThreadAttribute: { return: i, arguments: [p, u, "uint64", p, "uint64", p, p] },
  CreateProcessW: { return: i, arguments: [p, p, p, p, i, u, p, p, p, p] },
  GetLastError: { return: u, arguments: [] },
});
const line = process.env.PACKDECK_WINDOW_LINE;
delete process.env.PACKDECK_WINDOW_LINE;
Object.assign(process.env, JSON.parse(process.env.PACKDECK_WINDOW_ASIDE));
delete process.env.PACKDECK_WINDOW_ASIDE;
const check = (ok) => {
  if (ok) return;
  process.stderr.write("Windows error " + k.GetLastError() + String.fromCharCode(10));
  process.exit(1);
};
const size = Buffer.alloc(8);
k.InitializeProcThreadAttributeList(null, 1, 0, size);
const list = Buffer.alloc(Number(size.readBigUInt64LE(0)));
check(k.InitializeProcThreadAttributeList(list, 1, 0, size));
// PROC_THREAD_ATTRIBUTE_DESKTOP_APP_POLICY: PROCESS_CREATION_DESKTOP_APP_BREAKAWAY_ENABLE_PROCESS_TREE.
const policy = Buffer.alloc(4);
policy.writeUInt32LE(1);
check(k.UpdateProcThreadAttribute(list, 0, 0x20012n, policy, 4n, null, null));
// STARTUPINFOEXW: STARTUPINFOW with its size set to the whole, then the attribute list.
const startup = Buffer.alloc(112), info = Buffer.alloc(24);
startup.writeUInt32LE(112, 0);
startup.writeBigUInt64LE(ffi.getRawPointer(list), 104);
// EXTENDED_STARTUPINFO_PRESENT | CREATE_NEW_CONSOLE, without this process's handles, so the program gets the new console's.
check(k.CreateProcessW(null, Buffer.from(line + String.fromCharCode(0), "utf16le"), null, null, 0, 0x80010, null, null, startup, info));
`;

// The command that opens a program in a console window of its own outside the package.
export function outsidePackageWindow(file: string, args: string[], env: NodeJS.ProcessEnv): { executable: string; args: string[]; env: NodeJS.ProcessEnv } {
  const { env: nodes, aside } = nodeEnv(launcherEnv(env));
  return {
    executable: launcherNode(),
    args: nodeArgs(windowStarter),
    env: { ...nodes, PACKDECK_WINDOW_LINE: [file, ...args].map(quoteWindowsArgument).join(" "), PACKDECK_WINDOW_ASIDE: aside },
  };
}
