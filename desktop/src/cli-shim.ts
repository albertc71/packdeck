import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import type { DesktopTarget } from "./cli-mode.ts";

const execFileAsync = promisify(execFile);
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

// Updates only HKCU\Environment\Path asynchronously via PowerShell reading the path from an env var (no interpolation).
// The WM_SETTINGCHANGE broadcast is best-effort so a broadcast error never rolls back a succeeded registry write.
// PACKDECK_WIN_PATH_FILE directs reads/writes to a scratch file so automated tests never touch the runner's registry.
export function defaultWinPathAdapter(env: NodeJS.ProcessEnv = process.env): WinUserPathAdapter {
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
  const readScript = [
    "$ErrorActionPreference = 'Stop'",
    "$key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment', $false)",
    "if ($null -eq $key) { exit 0 }",
    "try { $val = $key.GetValue('Path', '', [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames); if ($null -ne $val) { [Console]::Out.Write([string]$val) } } finally { $key.Close() }",
  ].join("; ");
  const writeScript = [
    "$ErrorActionPreference = 'Stop'",
    "$key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment', $true)",
    "if ($null -eq $key) { $key = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey('Environment') }",
    "try { $kind = if ($key.GetValueNames() -contains 'Path') { $key.GetValueKind('Path') } else { [Microsoft.Win32.RegistryValueKind]::ExpandString }; $key.SetValue('Path', [string]$env:PACKDECK_NEXT_USER_PATH, $kind) } finally { $key.Close() }",
    "try { Add-Type -Namespace Packdeck -Name NativeMethods -MemberDefinition '[DllImport(\"user32.dll\", SetLastError = true, CharSet = CharSet.Auto)] public static extern IntPtr SendMessageTimeout(IntPtr hWnd, uint Msg, UIntPtr wParam, string lParam, uint fuFlags, uint uTimeout, out UIntPtr lpdwResult);' -ErrorAction Stop; $result = [UIntPtr]::Zero; [void][Packdeck.NativeMethods]::SendMessageTimeout([IntPtr]0xffff, 0x001A, [UIntPtr]::Zero, 'Environment', 2, 1000, [ref]$result) } catch {}",
  ].join("; ");
  return {
    async read(): Promise<string> {
      const { stdout } = await execFileAsync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", readScript], {
        encoding: "utf8",
        windowsHide: true,
        timeout: WIN_PATH_TIMEOUT_MS,
      });
      return stdout;
    },
    async write(next: string): Promise<void> {
      await execFileAsync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", writeScript], {
        env: { ...env, PACKDECK_NEXT_USER_PATH: next },
        encoding: "utf8",
        windowsHide: true,
        timeout: WIN_PATH_TIMEOUT_MS,
      });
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
