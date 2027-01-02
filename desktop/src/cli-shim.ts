import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { candidateNode, nodeArgs } from "../../src/windows-job.ts";
import type { DesktopTarget } from "./cli-mode.ts";

const execFileAsync = promisify(execFile);
type RunProgram = (file: string, args: string[], options: { env?: NodeJS.ProcessEnv }) => Promise<{ stdout: string }>;
const runProgram: RunProgram = (file, args, options) => execFileAsync(file, args, { ...options, encoding: "utf8", windowsHide: true, timeout: WIN_PATH_TIMEOUT_MS });
const WIN_PATH_TIMEOUT_MS = 15_000;

export const POSIX_SHIM_MARKER = "# Packdeck managed CLI shim (do not edit)";
export const WIN_SHIM_MARKER = "rem Packdeck managed CLI shim (do not edit)";

export interface CliShimRecord {
  version: 1;
  platform: NodeJS.Platform;
  shimPath: string;
  shimDir: string;
  shimSha256: string;
  // Set only while an update runs: the file still holds these bytes if the app is ended before the new ones are written.
  replacesSha256?: string;
  targetExecutable: string;
  targetArgs: string[];
  addedToUserPath: boolean;
  addedPathEntry?: string;
  installedAt: string;
}

export type CliShimState =
  | "not-installed"
  | "installed"
  | "installed-stale"
  | "modified"
  | "conflict";

export interface CliShimStatus {
  state: CliShimState;
  platform: NodeJS.Platform;
  shimPath: string;
  shimDir: string;
  inPath: boolean;
  pathHint?: string;
  targetExecutable: string;
  targetArgs: string[];
  canInstall: boolean;
  canRemove: boolean;
  addedToUserPath: boolean;
  message?: string;
}

export interface WinUserPathAdapter {
  read(): Promise<string>;
  write(next: string): Promise<void>;
}

export interface CliShimOptions {
  platform?: NodeJS.Platform;
  home: string;
  env: NodeJS.ProcessEnv;
  recordPath: string;
  target: DesktopTarget;
  pathEnv?: string;
  winPathAdapter?: WinUserPathAdapter;
  now?: () => string;
}

export class CliShimError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CliShimError";
  }
}

export function sha256Hex(data: Buffer | string): string {
  return createHash("sha256").update(data).digest("hex");
}

export function defaultShimLocation(platform: NodeJS.Platform, env: NodeJS.ProcessEnv, home: string): { shimDir: string; shimPath: string } {
  if (platform === "win32") {
    const localAppData = env.LOCALAPPDATA?.trim() || path.join(home, "AppData", "Local");
    const shimDir = path.join(localAppData, "Packdeck", "bin");
    return { shimDir, shimPath: path.join(shimDir, "packdeck.cmd") };
  }
  const shimDir = path.join(home, ".local", "bin");
  return { shimDir, shimPath: path.join(shimDir, "packdeck") };
}

function assertSafeTargetValue(value: string, label: string, platform: NodeJS.Platform): void {
  if (!value || /[\0\r\n]/.test(value)) {
    throw new CliShimError(`Cannot install the packdeck shim: invalid ${label}.`);
  }
  if (platform === "win32" && value.includes('"')) {
    throw new CliShimError(`Cannot install the packdeck shim: ${label} cannot contain quotes on Windows.`);
  }
}

function quotePosix(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

// cmd.exe expands %VAR% even inside double quotes; DisableDelayedExpansion overrides registry defaults so ! stays literal.
function quoteWindowsCmd(value: string): string {
  return `"${value.replaceAll("%", "%%")}"`;
}

export function buildShimContent(target: DesktopTarget, platform: NodeJS.Platform): string {
  assertSafeTargetValue(target.executable, "executable path", platform);
  for (const arg of target.args) assertSafeTargetValue(arg, "application argument", platform);
  if (platform === "win32") {
    const command = [target.executable, ...target.args].map(quoteWindowsCmd).join(" ");
    return [
      "@echo off",
      WIN_SHIM_MARKER,
      "setlocal DisableDelayedExpansion",
      'set "ELECTRON_RUN_AS_NODE="',
      `${command} --cli %*`,
      "exit /b %ERRORLEVEL%",
      "",
    ].join("\r\n");
  }
  // On Linux, Chromium otherwise initializes X11 during startup and kills long-running CLI commands like
  // interactive `packdeck confirm` when DISPLAY is unset, or writes [PID:...:ERROR] noise onto stderr.
  const headlessFlags = platform === "linux" ? ["--ozone-platform=headless", "--disable-gpu", "--log-level=3"] : [];
  const command = [target.executable, ...headlessFlags, ...target.args].map(quotePosix).join(" ");
  return [
    "#!/bin/sh",
    POSIX_SHIM_MARKER,
    "unset ELECTRON_RUN_AS_NODE",
    `exec ${command} --cli "$@"`,
    "",
  ].join("\n");
}

function normalizePathEntry(entry: string, platform: NodeJS.Platform): string {
  let cleaned = entry.trim();
  if (platform === "win32" && cleaned.length >= 2 && cleaned.startsWith('"') && cleaned.endsWith('"')) {
    cleaned = cleaned.slice(1, -1).trim();
  }
  if (!cleaned) return "";
  if (platform === "win32") {
    cleaned = cleaned.replaceAll("/", "\\").replace(/\\+$/, "");
    return cleaned.toLowerCase();
  }
  return cleaned === "/" ? "/" : cleaned.replace(/\/+$/, "");
}

function splitPathEntries(pathValue: string, platform: NodeJS.Platform): string[] {
  const sep = platform === "win32" ? ";" : ":";
  return pathValue.split(sep).filter((part) => part.trim().length > 0);
}

export function isDirInPath(dir: string, pathValue: string | undefined, platform: NodeJS.Platform): boolean {
  if (!pathValue) return false;
  const wanted = normalizePathEntry(dir, platform);
  if (!wanted) return false;
  return splitPathEntries(pathValue, platform).some((entry) => normalizePathEntry(entry, platform) === wanted);
}

// Preserves empty segments and a trailing separator so removing the appended entry restores the exact prior string.
export function addDirToPathValue(current: string, dir: string, platform: NodeJS.Platform = "win32"): { next: string; added: boolean } {
  const sep = platform === "win32" ? ";" : ":";
  if (isDirInPath(dir, current, platform)) return { next: current, added: false };
  if (!current.trim()) return { next: dir, added: true };
  if (current.endsWith(sep)) return { next: `${current}${dir}${sep}`, added: true };
  return { next: `${current}${sep}${dir}`, added: true };
}

// Removes only the last matching entry (where Packdeck appends), keeping every empty segment and trailing separator intact.
export function removeDirFromPathValue(current: string, dir: string, platform: NodeJS.Platform = "win32"): { next: string; removed: boolean } {
  const sep = platform === "win32" ? ";" : ":";
  const wanted = normalizePathEntry(dir, platform);
  if (!wanted) return { next: current, removed: false };
  const parts = current.split(sep);
  for (let i = parts.length - 1; i >= 0; i -= 1) {
    if (parts[i].trim().length > 0 && normalizePathEntry(parts[i], platform) === wanted) {
      parts.splice(i, 1);
      return { next: parts.join(sep), removed: true };
    }
  }
  return { next: current, removed: false };
}

export function posixPathHint(shimDir: string, home: string): string {
  const normalizedDir = normalizePathEntry(shimDir, "linux");
  // posixPathHint compares POSIX paths even when called from cross-platform code or tests on Windows.
  const normalizedDefault = normalizePathEntry(path.posix.join(home, ".local", "bin"), "linux");
  if (normalizedDir === normalizedDefault) return 'export PATH="$HOME/.local/bin:$PATH"';
  return `export PATH=${quotePosix(shimDir)}:"$PATH"`;
}

function loadRecord(recordPath: string): CliShimRecord | null {
  try {
    const raw = JSON.parse(fs.readFileSync(recordPath, "utf8")) as Partial<CliShimRecord>;
    if (
      raw.version === 1
      && typeof raw.platform === "string"
      && typeof raw.shimPath === "string"
      && typeof raw.shimDir === "string"
      && typeof raw.shimSha256 === "string"
      && typeof raw.targetExecutable === "string"
      && Array.isArray(raw.targetArgs)
      && raw.targetArgs.every((arg) => typeof arg === "string")
      && typeof raw.addedToUserPath === "boolean"
      && typeof raw.installedAt === "string"
    ) {
      return raw as CliShimRecord;
    }
    return null;
  } catch {
    return null;
  }
}

function saveRecord(recordPath: string, record: CliShimRecord): void {
  fs.mkdirSync(path.dirname(recordPath), { recursive: true });
  const tmp = `${recordPath}.${randomUUID()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(record, null, 2) + "\n", { encoding: "utf8", flush: true });
  fs.renameSync(tmp, recordPath);
}

function removeRecord(recordPath: string): void {
  fs.rmSync(recordPath, { force: true });
}

type Inspection =
  | { kind: "missing" }
  | { kind: "owned-intact"; sha256: string; bytes: Buffer; mode: number }
  | { kind: "owned-modified"; sha256: string }
  | { kind: "foreign-file" }
  | { kind: "foreign-symlink" }
  | { kind: "foreign-dir" }
  | { kind: "foreign-other" };

function inspectShimFile(shimPath: string, record: CliShimRecord | null): Inspection {
  const stat = fs.lstatSync(shimPath, { throwIfNoEntry: false });
  if (!stat) return { kind: "missing" };
  if (stat.isSymbolicLink()) return { kind: "foreign-symlink" };
  if (stat.isDirectory()) return { kind: "foreign-dir" };
  if (!stat.isFile()) return { kind: "foreign-other" };
  const bytes = fs.readFileSync(shimPath);
  const sha256 = sha256Hex(bytes);
  if (record && record.shimPath === shimPath) {
    return sha256 === record.shimSha256 || sha256 === record.replacesSha256
      ? { kind: "owned-intact", sha256, bytes, mode: stat.mode & 0o777 }
      : { kind: "owned-modified", sha256 };
  }
  return { kind: "foreign-file" };
}

function refusalMessage(action: "install" | "remove", shimPath: string, inspection: Inspection): string {
  const verb = action === "install" ? "replace" : "remove";
  switch (inspection.kind) {
    case "owned-modified":
      return `Packdeck did not ${verb} ${shimPath} because it was edited after Packdeck installed it. Remove or rename it yourself if you want Packdeck to manage it.`;
    case "foreign-symlink":
      return `Packdeck did not ${verb} ${shimPath} because it is a symbolic link that Packdeck does not own.`;
    case "foreign-dir":
      return `Packdeck did not ${verb} ${shimPath} because it is a folder, not a Packdeck shim.`;
    case "foreign-other":
      return `Packdeck did not ${verb} ${shimPath} because it is not a regular file owned by Packdeck.`;
    default:
      return `Packdeck did not ${verb} ${shimPath} because a file Packdeck did not create already exists there.`;
  }
}

export interface WinUserPath {
  value: string;
  expand: boolean;
}

const unread = () => new Error("Packdeck could not read your user PATH from the Windows registry");

const system32 = (env: NodeJS.ProcessEnv, name: string) => path.win32.join(env.SystemRoot ?? "C:\\Windows", "System32", name);

// No variable but the given ones goes to PowerShell: a PSModulePath from PowerShell 7 can keep Windows PowerShell from
// loading its own cmdlets.
const runPowerShell = (env: NodeJS.ProcessEnv, run: RunProgram, script: string, variables: NodeJS.ProcessEnv = {}) =>
  run(system32(env, "WindowsPowerShell\\v1.0\\powershell.exe"), ["-NoProfile", "-NonInteractive", "-Command", `$ErrorActionPreference = 'Stop'; ${script}`], {
    env: { SystemRoot: env.SystemRoot ?? "C:\\Windows", ...variables },
  });

// The value goes from the registry to Packdeck through a pipe, as base64 since PowerShell prints in the PC's own code
// page. No file is written: an export would leave the user's other variables on the disk if the app were ended.
const readWithPowerShell = "$key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment'); if ($null -eq $key -or $key.GetValueNames() -notcontains 'Path') { [Console]::Write('none') } else { [Console]::Write([string]$key.GetValueKind('Path') + ' ' + [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes([string]$key.GetValue('Path', '', [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)))) }";

// The same answer from Node.js, for a PC that limits PowerShell: cmdlets the limit allows give Path with its variables
// already filled in.
export const readWithNode = (key: string) => `const { functions } = require("node:ffi").dlopen("advapi32.dll", { RegGetValueW: { return: "uint32", arguments: ["pointer", "pointer", "pointer", "uint32", "pointer", "pointer", "pointer"] } });
const wide = (text) => Buffer.from(text + String.fromCharCode(0), "utf16le"), kind = Buffer.alloc(4), size = Buffer.alloc(4), data = Buffer.alloc(1 << 20);
size.writeUInt32LE(data.length);
// HKEY_CURRENT_USER; text of either kind, its variables not filled in, always ending in one zero.
const code = functions.RegGetValueW(0xffffffff80000001n, wide(${JSON.stringify(key)}), wide("Path"), 0x10000006, kind, data, size);
// ERROR_FILE_NOT_FOUND
if (code !== 0 && code !== 2) throw new Error("Windows error " + code);
process.stdout.write(code ? "none" : (kind.readUInt32LE(0) === 2 ? "ExpandString " : "String ") + data.toString("base64", 0, size.readUInt32LE(0) - 2));
`;

const carriedNode = () => candidateNode(process.versions, process.execPath, (process as { resourcesPath?: string }).resourcesPath);

async function readWinUserPath(env: NodeJS.ProcessEnv, run: RunProgram, node: string | null): Promise<WinUserPath | undefined> {
  const { stdout } = await runPowerShell(env, run, readWithPowerShell).catch((error) => {
    if (!node) throw error;
    return run(node, nodeArgs(readWithNode("Environment")), { env: { SystemRoot: env.SystemRoot ?? "C:\\Windows" } });
  }).catch(() => { throw unread(); });
  const found = /^(?:none|(String|ExpandString) ([A-Za-z0-9+/]*={0,2}))$/.exec(stdout);
  if (!found) throw unread();
  return found[1] ? { value: Buffer.from(found[2], "base64").toString("utf16le"), expand: found[1] === "ExpandString" } : undefined;
}

// Reads and changes only HKCU\Environment\Path. The change uses a cmdlet, since PowerShell under Constrained Language Mode
// refuses .NET calls; nothing can then tell open programs about the change, so only programs started after the next
// sign-in are sure to see it.
// PACKDECK_WIN_PATH_FILE directs reads/writes to a scratch file so automated tests never touch the runner's own user PATH.
export function defaultWinPathAdapter(env: NodeJS.ProcessEnv = process.env, run = runProgram, node = carriedNode()): WinUserPathAdapter {
  const file = env.PACKDECK_WIN_PATH_FILE?.trim();
  if (file) {
    return {
      async read(): Promise<string> {
        try {
          return await fs.promises.readFile(file, "utf8");
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
          throw error;
        }
      },
      async write(next: string): Promise<void> {
        await fs.promises.mkdir(path.dirname(file), { recursive: true });
        const tmp = `${file}.${randomUUID()}.tmp`;
        await fs.promises.writeFile(tmp, next, "utf8");
        await fs.promises.rename(tmp, file);
      },
    };
  }
  return {
    async read(): Promise<string> {
      return (await readWinUserPath(env, run, node))?.value ?? "";
    },
    async write(next: string): Promise<void> {
      const type = (await readWinUserPath(env, run, node))?.expand === false ? "String" : "ExpandString";
      // The value goes through the environment, never the command line, so it cannot be read as PowerShell.
      await runPowerShell(env, run, `Set-ItemProperty -LiteralPath 'HKCU:\\Environment' -Name Path -Type ${type} -Value ([string]$env:PACKDECK_NEXT_USER_PATH)`, { PACKDECK_NEXT_USER_PATH: next });
    },
  };
}

function getWinPathAdapter(options: CliShimOptions, platform: NodeJS.Platform): WinUserPathAdapter | undefined {
  if (platform !== "win32") return undefined;
  return options.winPathAdapter ?? defaultWinPathAdapter(options.env);
}

export async function cliShimStatus(options: CliShimOptions): Promise<CliShimStatus> {
  const platform = options.platform ?? process.platform;
  const { shimDir, shimPath } = defaultShimLocation(platform, options.env, options.home);
  const record = loadRecord(options.recordPath);
  const inspection = inspectShimFile(shimPath, record);
  const winPath = getWinPathAdapter(options, platform);
  let pathValue = options.pathEnv ?? options.env.PATH ?? options.env.Path ?? "";
  if (winPath) {
    try {
      pathValue = await winPath.read();
    } catch {
      // Fall back to process PATH when the registry read is unavailable.
    }
  }
  const inPath = isDirInPath(shimDir, pathValue, platform);
  const targetMatches = (
    record !== null
    && record.shimPath === shimPath
    && record.targetExecutable === options.target.executable
    && record.targetArgs.length === options.target.args.length
    && record.targetArgs.every((arg, index) => arg === options.target.args[index])
  );
  const base = {
    platform,
    shimPath,
    shimDir,
    inPath,
    targetExecutable: options.target.executable,
    targetArgs: [...options.target.args],
    addedToUserPath: Boolean(record?.addedToUserPath && record.shimPath === shimPath),
  };

  if (inspection.kind === "missing") {
    return {
      ...base,
      state: "not-installed",
      canInstall: true,
      canRemove: Boolean(record?.addedToUserPath),
    };
  }
  if (inspection.kind === "owned-intact") {
    let expectedHash = "";
    try {
      expectedHash = sha256Hex(buildShimContent(options.target, platform));
    } catch {
      expectedHash = "";
    }
    const targetCurrent = targetMatches && inspection.sha256 === expectedHash;
    const missingWinPath = platform === "win32" && !inPath;
    const current = targetCurrent && !missingWinPath;
    return {
      ...base,
      state: current ? "installed" : "installed-stale",
      canInstall: !current,
      canRemove: true,
      ...(!inPath && platform !== "win32" ? { pathHint: posixPathHint(shimDir, options.home) } : {}),
      ...(current
        ? {}
        : {
          message: !targetCurrent
            ? "The Packdeck executable moved or changed. Update the shim to point at this app."
            : "Packdeck's folder is not on your Windows user PATH. Update the command to add it.",
        }),
    };
  }
  if (inspection.kind === "owned-modified") {
    return {
      ...base,
      state: "modified",
      canInstall: false,
      canRemove: false,
      message: refusalMessage("remove", shimPath, inspection),
    };
  }
  return {
    ...base,
    state: "conflict",
    canInstall: false,
    canRemove: false,
    message: refusalMessage("install", shimPath, inspection),
  };
}

function writeShimAtomic(shimPath: string, content: string, platform: NodeJS.Platform): void {
  const tmp = `${shimPath}.${randomUUID()}.tmp`;
  fs.writeFileSync(tmp, content, { encoding: "utf8", flag: "wx", mode: platform === "win32" ? 0o644 : 0o755, flush: true });
  if (platform !== "win32") fs.chmodSync(tmp, 0o755);
  fs.renameSync(tmp, shimPath);
}

export async function installCliShim(options: CliShimOptions): Promise<CliShimStatus> {
  const platform = options.platform ?? process.platform;
  const { shimDir, shimPath } = defaultShimLocation(platform, options.env, options.home);
  const winPath = getWinPathAdapter(options, platform);
  const pathFailed = (error: unknown) => new CliShimError(`Could not add ${shimDir} to your user PATH: ${error instanceof Error ? error.message : String(error)}`);
  // Read before the file is looked at: this can take seconds, and a file put there after that look would be overwritten.
  const userPath = winPath && addDirToPathValue(await winPath.read().catch((error) => { throw pathFailed(error); }), shimDir, "win32");
  const record = loadRecord(options.recordPath);
  const inspection = inspectShimFile(shimPath, record);
  if (inspection.kind !== "missing" && inspection.kind !== "owned-intact") {
    throw new CliShimError(refusalMessage("install", shimPath, inspection));
  }
  const content = buildShimContent(options.target, platform);
  const addedBefore = record?.addedToUserPath && record.shimPath === shimPath;
  const addedPathEntry = userPath?.added ? shimDir : addedBefore ? record.addedPathEntry : undefined;
  const installed: CliShimRecord = {
    version: 1,
    platform,
    shimPath,
    shimDir,
    shimSha256: sha256Hex(content),
    targetExecutable: options.target.executable,
    targetArgs: [...options.target.args],
    addedToUserPath: Boolean(userPath?.added || addedBefore),
    ...(addedPathEntry ? { addedPathEntry } : {}),
    installedAt: (options.now ?? (() => new Date().toISOString()))(),
  };

  // The record goes first and names all that follows, so wherever the app is ended, the next start still knows the file and
  // the PATH entry as Packdeck's. Written last, it would leave a file that Packdeck refuses to touch.
  saveRecord(options.recordPath, inspection.kind === "owned-intact" ? { ...installed, replacesSha256: inspection.sha256 } : installed);
  try {
    fs.mkdirSync(shimDir, { recursive: true });
    writeShimAtomic(shimPath, content, platform);
    if (winPath && userPath?.added) await winPath.write(userPath.next).catch((error) => { throw pathFailed(error); });
  } catch (error) {
    // Undo what was written, so a failed step leaves no partial install. The record goes back last, and stays when the
    // file cannot be put back, for the same reason it is written first.
    try {
      if (inspection.kind === "missing") fs.rmSync(shimPath, { force: true });
      else writeShimAtomic(shimPath, inspection.bytes.toString("utf8"), platform);
      if (record) saveRecord(options.recordPath, record);
      else removeRecord(options.recordPath);
    } catch {
      // Report the original failure below.
    }
    throw error;
  }
  if (inspection.kind === "owned-intact") saveRecord(options.recordPath, installed);
  return cliShimStatus(options);
}

export async function removeCliShim(options: CliShimOptions): Promise<CliShimStatus> {
  const platform = options.platform ?? process.platform;
  const { shimPath } = defaultShimLocation(platform, options.env, options.home);
  const record = loadRecord(options.recordPath);
  const inspection = inspectShimFile(shimPath, record);
  if (inspection.kind !== "missing" && inspection.kind !== "owned-intact") {
    throw new CliShimError(refusalMessage("remove", shimPath, inspection));
  }
  const winPath = getWinPathAdapter(options, platform);
  if (winPath && record?.addedToUserPath && record.addedPathEntry) {
    const currentPath = await winPath.read();
    const updated = removeDirFromPathValue(currentPath, record.addedPathEntry, "win32");
    if (updated.removed) await winPath.write(updated.next);
  }
  if (inspection.kind === "owned-intact") {
    fs.unlinkSync(shimPath);
  }
  removeRecord(options.recordPath);
  return cliShimStatus(options);
}
