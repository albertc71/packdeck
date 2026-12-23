import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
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
  // interactive `packdeck confirm` when DISPLAY is unset.
  const headlessFlags = platform === "linux" ? ["--ozone-platform=headless", "--disable-gpu"] : [];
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
  fs.writeFileSync(tmp, JSON.stringify(record, null, 2) + "\n", "utf8");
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
    return sha256 === record.shimSha256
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

// Reads Path from what reg.exe exports of HKCU\Environment; undefined when the user has none. The whole key is read
// entry by entry, and one this does not know, or a Path that is not text, is an error: a Path taken for missing or
// read in part would be written back without the rest.
export function winPathFromExport(text: string): WinUserPath | undefined {
  const start = /^\uFEFF?Windows Registry Editor Version 5\.00\r\n\r\n\[HKEY_CURRENT_USER\\Environment\]\r\n/i.exec(text);
  if (!start) throw unread();
  const entry = /(?:@|"((?:[^"\\]|\\[^])*)")=(?:"((?:[^"\\]|\\[^])*)"|dword:[0-9a-f]{8}|hex(?:\(([0-9a-f]+)\))?:((?:[0-9a-f]{2}|,|\\\r\n *)*))\r\n/iy;
  const plain = (value: string) => value.replace(/\\([^])/g, "$1");
  let found: WinUserPath | undefined;
  let end = entry.lastIndex = start[0].length;
  for (let item = entry.exec(text); item; item = entry.exec(text)) {
    end = entry.lastIndex;
    if (item[1] === undefined || plain(item[1]).toLowerCase() !== "path") continue;
    if (item[2] !== undefined) found = { value: plain(item[2]), expand: false };
    // hex(2) is REG_EXPAND_SZ: UTF-16 with the zero that ends it.
    else if (item[3] === "2") found = { value: Buffer.from(item[4].replace(/[^0-9a-f]/gi, ""), "hex").toString("utf16le").replace(/\0+$/, ""), expand: true };
    else throw unread();
  }
  // Keys inside this one follow it after an empty line.
  if (!/^\r\n(?:$|\r\n|\[)/.test(text.slice(end))) throw unread();
  return found;
}

const system32 = (env: NodeJS.ProcessEnv, name: string) => path.win32.join(env.SystemRoot ?? "C:\\Windows", "System32", name);

// reg.exe prints in the PC's own code page, which loses characters, and PowerShell cmdlets give Path with its variables
// already filled in; the exported file has the exact text and kind. It also holds the user's other variables, so it is
// kept in a folder of its own and removed at once.
async function readWinUserPath(env: NodeJS.ProcessEnv, run: RunProgram): Promise<WinUserPath | undefined> {
  const folder = await fs.promises.mkdtemp(path.join(os.tmpdir(), "packdeck-path-"));
  try {
    const file = path.join(folder, "environment.reg");
    try {
      await run(system32(env, "reg.exe"), ["export", "HKCU\\Environment", file, "/y"], {});
    } catch {
      return await readWinUserPathWithPowerShell(env, run);
    }
    return winPathFromExport(await fs.promises.readFile(file, "utf16le"));
  } finally {
    await fs.promises.rm(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

// No variable but the given ones goes to PowerShell: a PSModulePath from PowerShell 7 can keep Windows PowerShell from
// loading its own cmdlets.
const runPowerShell = (env: NodeJS.ProcessEnv, run: RunProgram, script: string, variables: NodeJS.ProcessEnv = {}) =>
  run(system32(env, "WindowsPowerShell\\v1.0\\powershell.exe"), ["-NoProfile", "-NonInteractive", "-Command", `$ErrorActionPreference = 'Stop'; ${script}`], {
    env: { SystemRoot: env.SystemRoot ?? "C:\\Windows", ...variables },
  });

// reg.exe refuses to run where an administrator blocks registry editing tools; the .NET calls here still work there,
// unless PowerShell is limited too. The text comes as base64, since PowerShell prints in the PC's own code page.
async function readWinUserPathWithPowerShell(env: NodeJS.ProcessEnv, run: RunProgram): Promise<WinUserPath | undefined> {
  const script = "$key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment'); if ($null -eq $key -or $key.GetValueNames() -notcontains 'Path') { [Console]::Write('none') } else { [Console]::Write([string]$key.GetValueKind('Path') + ' ' + [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes([string]$key.GetValue('Path', '', [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)))) }";
  const { stdout } = await runPowerShell(env, run, script).catch(() => { throw unread(); });
  const found = /^(?:none|(String|ExpandString) ([A-Za-z0-9+/]*={0,2}))$/.exec(stdout);
  if (!found) throw unread();
  return found[1] ? { value: Buffer.from(found[2], "base64").toString("utf16le"), expand: found[1] === "ExpandString" } : undefined;
}

// Reads and changes only HKCU\Environment\Path, with Windows' own commands: PowerShell under Constrained Language Mode
// refuses .NET calls. Nothing can then tell open programs about the change, so only programs started after the next
// sign-in are sure to see it.
// PACKDECK_WIN_PATH_FILE directs reads/writes to a scratch file so automated tests never touch the runner's registry.
export function defaultWinPathAdapter(env: NodeJS.ProcessEnv = process.env, run = runProgram): WinUserPathAdapter {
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
      return (await readWinUserPath(env, run))?.value ?? "";
    },
    async write(next: string): Promise<void> {
      const type = (await readWinUserPath(env, run))?.expand === false ? "String" : "ExpandString";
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
            : "Packdeck's folder is no longer on your Windows user PATH. Update the command to add it again.",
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
  fs.writeFileSync(tmp, content, { encoding: "utf8", flag: "wx", mode: platform === "win32" ? 0o644 : 0o755 });
  if (platform !== "win32") fs.chmodSync(tmp, 0o755);
  fs.renameSync(tmp, shimPath);
}

export async function installCliShim(options: CliShimOptions): Promise<CliShimStatus> {
  const platform = options.platform ?? process.platform;
  const { shimDir, shimPath } = defaultShimLocation(platform, options.env, options.home);
  const record = loadRecord(options.recordPath);
  const inspection = inspectShimFile(shimPath, record);
  if (inspection.kind !== "missing" && inspection.kind !== "owned-intact") {
    throw new CliShimError(refusalMessage("install", shimPath, inspection));
  }
  const content = buildShimContent(options.target, platform);
  const shimSha256 = sha256Hex(content);
  fs.mkdirSync(shimDir, { recursive: true });
  writeShimAtomic(shimPath, content, platform);

  let addedToUserPath = Boolean(record?.addedToUserPath && record.shimPath === shimPath);
  let addedPathEntry = addedToUserPath ? record?.addedPathEntry : undefined;
  const winPath = getWinPathAdapter(options, platform);
  if (winPath) {
    try {
      const currentPath = await winPath.read();
      const updated = addDirToPathValue(currentPath, shimDir, "win32");
      if (updated.added) {
        await winPath.write(updated.next);
        addedToUserPath = true;
        addedPathEntry = shimDir;
      }
    } catch (error) {
      // Undo the shim write we just made so a failed PATH update leaves no partial install.
      try {
        if (inspection.kind === "missing") fs.rmSync(shimPath, { force: true });
        else writeShimAtomic(shimPath, inspection.bytes.toString("utf8"), platform);
      } catch {
        // Report the original PATH failure below.
      }
      throw new CliShimError(`Could not add ${shimDir} to your user PATH: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  saveRecord(options.recordPath, {
    version: 1,
    platform,
    shimPath,
    shimDir,
    shimSha256,
    targetExecutable: options.target.executable,
    targetArgs: [...options.target.args],
    addedToUserPath,
    ...(addedPathEntry ? { addedPathEntry } : {}),
    installedAt: (options.now ?? (() => new Date().toISOString()))(),
  });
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
