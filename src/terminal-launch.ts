// Engine-side native terminal detection, read-only CLI detection across PATH and standard install folders
// (no credential access), preview hash binding, and detached OS terminal launching for Windows, macOS, and Linux.

import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PackdeckError } from "./store.ts";
import {
  buildHarnessArgv,
  defaultTestPrompt,
  evaluateTerminalLaunchGate,
  formatCopyCommandWithCwd,
  formatShellCommand,
  MAX_COMMAND_CHARS,
  MAX_PROMPT_CHARS,
  normalizeTerminalHarnessId,
  pickDefaultTerminalHarness,
  PREVIEW_HASH_RE,
  quotePosixArg,
  quotePowerShellArg,
  TERMINAL_HARNESSES,
  type HarnessCliStatus,
  type NativeTerminalInfo,
  type TerminalEnvironment,
  type TerminalHarnessId,
  type TerminalLaunchPreview,
  type TerminalLaunchResult,
  type TerminalTestTargetInfo,
} from "./terminal-command.ts";

export * from "./terminal-command.ts";

export interface TerminalDetectOptions {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  defaultCwd?: string;
  // Injectable filesystem hooks for deterministic cross-platform tests without touching host paths.
  existsSync?: (filePath: string) => boolean;
  isExecutable?: (filePath: string) => boolean;
  realpathSync?: (filePath: string) => string;
}

export interface NativeTerminalSpawnPlan {
  executable: string;
  args: string[];
  cwd: string;
  detached: true;
  windowsHide: boolean;
  platform: NodeJS.Platform;
  terminal: NativeTerminalInfo;
}

export interface TerminalSpawnResult {
  pid?: number;
  unref?: () => void;
  once: ChildProcess["once"];
}

export type TerminalSpawnFn = (
  executable: string,
  args: string[],
  options: SpawnOptions,
) => TerminalSpawnResult;

function envLookup(env: NodeJS.ProcessEnv, name: string, windows: boolean): string | undefined {
  if (!windows) return env[name];
  const upper = name.toUpperCase();
  const key = Object.keys(env).find((k) => k.toUpperCase() === upper && env[k] !== undefined);
  return key === undefined ? undefined : env[key];
}

function defaultHomeDir(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string {
  const windows = platform === "win32";
  const fromEnv = windows
    ? (envLookup(env, "USERPROFILE", true) ?? envLookup(env, "HOME", true))
    : envLookup(env, "HOME", false);
  if (fromEnv && fromEnv.trim()) return fromEnv.trim();
  return os.homedir();
}

export function resolveDefaultWorkspace(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string {
  const cwd = process.cwd();
  if (cwd && cwd !== "/" && cwd !== "\\") {
    try {
      if (fs.statSync(cwd).isDirectory()) return cwd;
    } catch {
      /* unusable cwd falls back to home */
    }
  }
  return defaultHomeDir(env, platform);
}

function defaultIsExecutable(filePath: string, windows: boolean): boolean {
  try {
    if (!fs.statSync(filePath).isFile()) return false;
    if (!windows) fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function pathEntries(env: NodeJS.ProcessEnv, windows: boolean): string[] {
  const raw = envLookup(env, "PATH", windows) ?? "";
  const sep = windows ? ";" : ":";
  const pathLib = windows ? path.win32 : path.posix;
  const dirs: string[] = [];
  for (const part of raw.split(sep)) {
    const cleaned = windows ? part.trim().replace(/^"(.*)"$/, "$1") : part.trim();
    // Skip empty or relative entries so CWD cannot hijack CLI or terminal lookup.
    if (!cleaned || !pathLib.isAbsolute(cleaned)) continue;
    dirs.push(cleaned);
  }
  return dirs;
}

function windowsPathExts(env: NodeJS.ProcessEnv): string[] {
  const raw = envLookup(env, "PATHEXT", true) ?? ".COM;.EXE;.BAT;.CMD";
  const exts = raw
    .split(";")
    .map((item) => item.trim())
    .filter((item) => item.startsWith("."));
  return exts.length > 0 ? exts : [".COM", ".EXE", ".BAT", ".CMD"];
}

const MACOS_HOMEBREW_BIN_DIRS: readonly string[] = ["/opt/homebrew/bin", "/usr/local/bin"];
const LINUX_SYSTEM_BIN_DIRS: readonly string[] = ["/opt/homebrew/bin", "/home/linuxbrew/.linuxbrew/bin", "/usr/local/bin"];

function posixHomeForFallback(env: NodeJS.ProcessEnv): string | null {
  const fromEnv = env.HOME;
  const raw = fromEnv !== undefined ? fromEnv.trim() : os.homedir();
  return raw && path.posix.isAbsolute(raw) ? raw : null;
}

function posixSystemFallbackDirs(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): readonly string[] {
  // PACKDECK_CLI_SYSTEM_DIRS overrides fixed host Homebrew/local bin folders so tests stay deterministic
  // on machines with real agent binaries in /opt/homebrew/bin, /home/linuxbrew/.linuxbrew/bin, or /usr/local/bin.
  const override = env.PACKDECK_CLI_SYSTEM_DIRS;
  if (override !== undefined) {
    return override
      .split(":")
      .map((entry) => entry.trim())
      .filter((entry) => Boolean(entry) && path.posix.isAbsolute(entry));
  }
  return platform === "darwin" ? MACOS_HOMEBREW_BIN_DIRS : LINUX_SYSTEM_BIN_DIRS;
}

// Standard macOS/Linux user-local and Homebrew/local bin folders searched after PATH when the app opens with a short PATH.
export function posixHarnessFallbackDirs(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string[] {
  if (platform === "win32") return [];
  const dirs: string[] = [];
  const home = posixHomeForFallback(env);
  if (home) dirs.push(path.posix.join(home, ".local", "bin"));
  dirs.push(...posixSystemFallbackDirs(env, platform));
  return dirs;
}

export function findBinaryOnPath(
  binary: string,
  opts: TerminalDetectOptions & { extraDirs?: string[]; fallbackDirs?: string[] } = {},
): string | null {
  const platform = opts.platform ?? process.platform;
  const windows = platform === "win32";
  const env = opts.env ?? process.env;
  const pathLib = windows ? path.win32 : path.posix;
  const check = opts.isExecutable ?? ((p: string) => defaultIsExecutable(p, windows));

  if (pathLib.isAbsolute(binary)) {
    return check(binary) ? binary : null;
  }

  const rawDirs = [...(opts.extraDirs ?? []), ...pathEntries(env, windows), ...(opts.fallbackDirs ?? [])];
  const dirs: string[] = [];
  const seen = new Set<string>();
  for (const dir of rawDirs) {
    if (!dir || !pathLib.isAbsolute(dir)) continue;
    const resolved = pathLib.resolve(dir);
    const key = windows ? resolved.toLowerCase() : resolved;
    if (seen.has(key)) continue;
    seen.add(key);
    dirs.push(dir);
  }
  const hasExt = windows && /\.[A-Za-z0-9]+$/.test(binary);
  const candidates = windows
    ? hasExt
      ? [binary]
      : windowsPathExts(env).map((ext) => `${binary}${ext.toLowerCase()}`)
    : [binary];

  for (const dir of dirs) {
    for (const fileName of candidates) {
      const candidate = pathLib.join(dir, fileName);
      if (check(candidate)) return candidate;
      if (windows && !hasExt) {
        const upper = pathLib.join(dir, `${binary}${fileName.slice(binary.length).toUpperCase()}`);
        if (upper !== candidate && check(upper)) return upper;
      }
    }
  }
  return null;
}

// Read-only filesystem probe for the 8 Infinitary harness CLIs across PATH and standard install folders.
// Never spawns any harness binary and never inspects credential stores or accounts.
export function detectHarnessClis(opts: TerminalDetectOptions = {}): HarnessCliStatus[] {
  const platform = opts.platform ?? process.platform;
  const windows = platform === "win32";
  const env = opts.env ?? process.env;
  const localAppData = windows ? envLookup(env, "LOCALAPPDATA", true) : undefined;
  const fallbackDirs = windows ? [] : posixHarnessFallbackDirs(env, platform);

  return TERMINAL_HARNESSES.map((spec) => {
    const extraDirs: string[] = [];
    if (spec.id === "antigravity" && windows && localAppData && path.win32.isAbsolute(localAppData)) {
      extraDirs.push(path.win32.join(localAppData, "agy", "bin"));
    }
    const found = findBinaryOnPath(spec.binary, { ...opts, env, platform, extraDirs, fallbackDirs });
    return {
      id: spec.id,
      binary: spec.binary,
      label: spec.label,
      short: spec.short,
      detected: found !== null,
      binaryPath: found,
    };
  });
}

const LINUX_TERMINALS: ReadonlyArray<{ id: string; binary: string; label: string; short: string }> = [
  { id: "xdg-terminal-exec", binary: "xdg-terminal-exec", label: "Default terminal (xdg-terminal-exec)", short: "Default terminal" },
  { id: "x-terminal-emulator", binary: "x-terminal-emulator", label: "System terminal (x-terminal-emulator)", short: "System terminal" },
  { id: "ghostty", binary: "ghostty", label: "Ghostty", short: "Ghostty" },
  { id: "alacritty", binary: "alacritty", label: "Alacritty", short: "Alacritty" },
  { id: "kitty", binary: "kitty", label: "Kitty", short: "Kitty" },
  { id: "wezterm", binary: "wezterm", label: "WezTerm", short: "WezTerm" },
  { id: "foot", binary: "foot", label: "Foot", short: "Foot" },
  { id: "gnome-terminal", binary: "gnome-terminal", label: "GNOME Terminal", short: "GNOME Terminal" },
  { id: "konsole", binary: "konsole", label: "Konsole", short: "Konsole" },
  { id: "xfce4-terminal", binary: "xfce4-terminal", label: "XFCE Terminal", short: "XFCE Terminal" },
  { id: "mate-terminal", binary: "mate-terminal", label: "MATE Terminal", short: "MATE Terminal" },
  { id: "tilix", binary: "tilix", label: "Tilix", short: "Tilix" },
  { id: "terminator", binary: "terminator", label: "Terminator", short: "Terminator" },
  { id: "urxvt", binary: "urxvt", label: "rxvt-unicode", short: "urxvt" },
  { id: "xterm", binary: "xterm", label: "XTerm", short: "XTerm" },
];

export function detectNativeTerminals(opts: TerminalDetectOptions = {}): NativeTerminalInfo[] {
  const platform = opts.platform ?? process.platform;
  const env = opts.env ?? process.env;
  const exists = opts.existsSync ?? ((p: string) => fs.existsSync(p));
  const checkExec = opts.isExecutable ?? ((p: string) => defaultIsExecutable(p, platform === "win32"));
  const resolveReal = opts.realpathSync ?? ((p: string) => {
    try { return fs.realpathSync(p); } catch { return p; }
  });
  const found: NativeTerminalInfo[] = [];
  const seenPaths = new Set<string>();
  const add = (info: NativeTerminalInfo) => {
    const key = platform === "win32" ? info.executable.toLowerCase() : resolveReal(info.executable);
    if (seenPaths.has(key)) return;
    seenPaths.add(key);
    found.push(info);
  };

  if (platform === "win32") {
    const localAppData = envLookup(env, "LOCALAPPDATA", true);
    const systemRoot = envLookup(env, "SYSTEMROOT", true) || "C:\\Windows";
    const wtExtra = localAppData && path.win32.isAbsolute(localAppData)
      ? [path.win32.join(localAppData, "Microsoft", "WindowsApps")]
      : [];
    const wt = findBinaryOnPath("wt.exe", { ...opts, env, platform, extraDirs: wtExtra });
    if (wt) {
      add({ id: "windows-terminal", label: "Windows Terminal", short: "Windows Terminal", executable: wt, platform });
    }
    const pwsh = findBinaryOnPath("pwsh.exe", { ...opts, env, platform });
    if (pwsh) {
      add({ id: "pwsh", label: "PowerShell 7 (pwsh)", short: "PowerShell 7", executable: pwsh, platform });
    }
    const psFallbackDir = path.win32.join(systemRoot, "System32", "WindowsPowerShell", "v1.0");
    const powershell = findBinaryOnPath("powershell.exe", { ...opts, env, platform, extraDirs: [psFallbackDir] });
    if (powershell) {
      add({ id: "powershell", label: "Windows PowerShell", short: "PowerShell", executable: powershell, platform });
    }
    return found;
  }

  if (platform === "darwin") {
    const osascript = checkExec("/usr/bin/osascript")
      ? "/usr/bin/osascript"
      : findBinaryOnPath("osascript", { ...opts, env, platform });
    if (!osascript) return found;
    const home = defaultHomeDir(env, platform);
    const hasIterm = exists("/Applications/iTerm.app") || exists(path.posix.join(home, "Applications", "iTerm.app"));
    const hasTerminal = exists("/System/Applications/Utilities/Terminal.app") || exists("/Applications/Utilities/Terminal.app");
    if (hasIterm) {
      found.push({ id: "iterm2", label: "iTerm2", short: "iTerm2", executable: osascript, platform });
    }
    if (hasTerminal) {
      found.push({ id: "apple-terminal", label: "Terminal.app", short: "Terminal", executable: osascript, platform });
    }
    return found;
  }

  // Linux / other POSIX: honor explicit PACKDECK_TERMINAL, then $TERMINAL, then standard emulators.
  const customTerminal = env.PACKDECK_TERMINAL?.trim();
  if (customTerminal) {
    const resolved = findBinaryOnPath(customTerminal, { ...opts, env, platform });
    if (resolved) {
      const base = path.posix.basename(resolved);
      add({
        id: "packdeck-terminal",
        label: `Configured terminal (${base})`,
        short: base,
        executable: resolved,
        platform,
      });
    }
  }

  const envTerminal = env.TERMINAL?.trim();
  if (envTerminal) {
    const resolved = findBinaryOnPath(envTerminal, { ...opts, env, platform });
    if (resolved) {
      const base = path.posix.basename(resolved);
      add({
        id: "env-terminal",
        label: `Default terminal (${base})`,
        short: base,
        executable: resolved,
        platform,
      });
    }
  }

  for (const spec of LINUX_TERMINALS) {
    const resolved = findBinaryOnPath(spec.binary, { ...opts, env, platform });
    if (resolved) {
      add({ id: spec.id, label: spec.label, short: spec.short, executable: resolved, platform });
    }
  }
  return found;
}

export function getTerminalEnvironment(opts: TerminalDetectOptions = {}): TerminalEnvironment {
  const platform = opts.platform ?? process.platform;
  const env = opts.env ?? process.env;
  const harnesses = detectHarnessClis({ ...opts, env, platform });
  const terminals = detectNativeTerminals({ ...opts, env, platform });
  const defaultCwd = opts.defaultCwd ?? resolveDefaultWorkspace(env, platform);
  return {
    platform,
    defaultCwd,
    harnesses,
    terminals,
    defaultTerminalId: terminals[0]?.id ?? null,
  };
}

export function computeLaunchPreviewHash(parts: {
  harness: TerminalHarnessId;
  command: string;
  cwd: string;
  terminalId: string | null;
}): string {
  return createHash("sha256")
    .update(JSON.stringify({ v: 1, harness: parts.harness, command: parts.command, cwd: parts.cwd, terminalId: parts.terminalId }), "utf8")
    .digest("hex");
}

export function resolveWorkspaceDirectory(
  rawCwd: string | undefined,
  opts: { defaultCwd: string; env?: NodeJS.ProcessEnv; platform?: NodeJS.Platform } ,
): { cwd: string; valid: boolean; error: string | null } {
  const platform = opts.platform ?? process.platform;
  const env = opts.env ?? process.env;
  const trimmed = typeof rawCwd === "string" ? rawCwd.trim() : "";
  if (!trimmed) {
    const fallback = opts.defaultCwd;
    try {
      if (fs.statSync(fallback).isDirectory()) return { cwd: fallback, valid: true, error: null };
      return { cwd: fallback, valid: false, error: "Default workspace path is not a directory." };
    } catch {
      return { cwd: fallback, valid: false, error: "Default workspace directory does not exist." };
    }
  }
  if (/[\0\r\n]/.test(trimmed)) {
    return { cwd: trimmed, valid: false, error: "Workspace directory cannot contain control characters or newlines." };
  }
  const home = defaultHomeDir(env, platform);
  let expanded = trimmed;
  if (expanded === "~") expanded = home;
  else if (/^~[\\/]/.test(expanded)) expanded = path.join(home, expanded.slice(2));
  const resolved = path.resolve(opts.defaultCwd, expanded);
  try {
    const stat = fs.statSync(resolved);
    if (!stat.isDirectory()) {
      return { cwd: resolved, valid: false, error: "Workspace path exists but is not a directory." };
    }
    return { cwd: resolved, valid: true, error: null };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    return {
      cwd: resolved,
      valid: false,
      error: code === "ENOENT" ? "Workspace directory does not exist." : `Workspace directory cannot be opened (${code ?? "error"}).`,
    };
  }
}

export function encodePowerShellScript(script: string): string {
  return Buffer.from(script, "utf16le").toString("base64");
}

// GLib g_shell_parse_argv (used by tilix -e) supports POSIX single quotes '...' verbatim
// (including newlines and backslashes) but does not expand bash ANSI-C $'...' strings.
function quoteGlibShellArg(arg: string): string {
  if (arg === "") return "''";
  if (/^[A-Za-z0-9_./:-]+$/.test(arg)) return arg;
  return `'${arg.replace(/'/g, "'\\''")}'`;
}

// Pure builder returning the exact detached OS spawn plan without executing anything.
export function buildNativeTerminalSpawnPlan(
  terminal: NativeTerminalInfo,
  cwd: string,
  command: string,
  opts: {
    platform?: NodeJS.Platform;
    env?: NodeJS.ProcessEnv;
    terminals?: readonly NativeTerminalInfo[];
    isExecutable?: (filePath: string) => boolean;
  } = {},
): NativeTerminalSpawnPlan {
  const platform = opts.platform ?? terminal.platform;
  const env = opts.env ?? process.env;
  const checkExec = opts.isExecutable ?? ((p: string) => defaultIsExecutable(p, platform === "win32"));

  if (platform === "win32") {
    const script = `Set-Location -LiteralPath ${quotePowerShellArg(cwd)}\n${command}`;
    const encoded = encodePowerShellScript(script);
    const available = opts.terminals ?? [];
    const psExe = terminal.id === "pwsh" || terminal.id === "powershell"
      ? terminal.executable
      : (available.find((t) => t.id === "pwsh")?.executable
        ?? available.find((t) => t.id === "powershell")?.executable
        ?? "powershell.exe");

    if (terminal.id === "windows-terminal") {
      return {
        executable: terminal.executable,
        args: ["-d", cwd, psExe, "-NoExit", "-EncodedCommand", encoded],
        cwd,
        detached: true,
        windowsHide: false,
        platform,
        terminal,
      };
    }

    // Spawning standalone pwsh/powershell directly with stdio:"ignore" redirects console handles to NUL
    // via STARTF_USESTDHANDLES. Use a hidden PowerShell Start-Process wrapper so the new window owns
    // fresh interactive console stdin/stdout/stderr handles.
    const launcherScript = `Start-Process -FilePath ${quotePowerShellArg(psExe)} -WorkingDirectory ${quotePowerShellArg(cwd)} -ArgumentList @('-NoExit', '-EncodedCommand', ${quotePowerShellArg(encoded)})`;
    return {
      executable: psExe,
      args: ["-NoProfile", "-WindowStyle", "Hidden", "-EncodedCommand", encodePowerShellScript(launcherScript)],
      cwd,
      detached: true,
      windowsHide: true,
      platform,
      terminal,
    };
  }

  if (platform === "darwin") {
    // Pass the shell line strictly via osascript `on run argv` so cwd and command never interpolate
    // into AppleScript source code.
    const shellLine = /[\r\n]/.test(command)
      ? `cd -- ${quotePosixArg(cwd)} && eval ${quotePosixArg(command)}`
      : `cd -- ${quotePosixArg(cwd)} && ${command}`;

    if (terminal.id === "iterm2") {
      return {
        executable: terminal.executable,
        args: [
          "-e", "on run argv",
          "-e", 'tell application "iTerm"',
          "-e", "activate",
          "-e", "set newWindow to (create window with default profile)",
          "-e", "tell current session of newWindow to write text (item 1 of argv)",
          "-e", "end tell",
          "-e", "end run",
          "--",
          shellLine,
        ],
        cwd,
        detached: true,
        windowsHide: false,
        platform,
        terminal,
      };
    }

    return {
      executable: terminal.executable,
      args: [
        "-e", "on run argv",
        "-e", 'tell application "Terminal"',
        "-e", "activate",
        "-e", "do script (item 1 of argv)",
        "-e", "end tell",
        "-e", "end run",
        "--",
        shellLine,
      ],
      cwd,
      detached: true,
      windowsHide: false,
      platform,
      terminal,
    };
  }

  // Linux / POSIX: use a POSIX outer shell for positional argument passing ($1=cwd, $2=command,
  // $3=user's interactive shell) so non-POSIX user shells (e.g. fish) still open cleanly afterward.
  const posixShell = checkExec("/bin/bash") ? "/bin/bash" : "/bin/sh";
  const userShellRaw = env.SHELL?.trim();
  const interactiveShell = userShellRaw && path.posix.isAbsolute(userShellRaw) && checkExec(userShellRaw)
    ? userShellRaw
    : posixShell;
  const wrapper = 'cd -- "$1" && eval "$2"; status=$?; printf "\\n[Packdeck] Command exited with status %s.\\n" "$status"; exec "$3"';
  const shellCmd = [posixShell, "-c", wrapper, "_", cwd, command, interactiveShell];

  const baseName = path.posix.basename(terminal.executable);
  const kind = terminal.id === "packdeck-terminal" || terminal.id === "env-terminal" ? baseName : terminal.id;

  let args: string[];
  switch (kind) {
    case "xdg-terminal-exec":
      args = [`--dir=${cwd}`, "--", ...shellCmd];
      break;
    case "ghostty":
      args = [`--working-directory=${cwd}`, "-e", ...shellCmd];
      break;
    case "alacritty":
      args = ["--working-directory", cwd, "-e", ...shellCmd];
      break;
    case "kitty":
      args = ["--directory", cwd, ...shellCmd];
      break;
    case "wezterm":
      args = ["start", "--cwd", cwd, "--", ...shellCmd];
      break;
    case "foot":
      args = ["--working-directory", cwd, ...shellCmd];
      break;
    case "gnome-terminal":
      args = ["--working-directory", cwd, "--", ...shellCmd];
      break;
    case "konsole":
      args = ["--workdir", cwd, "-e", ...shellCmd];
      break;
    case "xfce4-terminal":
    case "mate-terminal":
    case "terminator":
      args = ["--working-directory", cwd, "-x", ...shellCmd];
      break;
    case "tilix":
      args = ["-w", cwd, "-e", shellCmd.map(quoteGlibShellArg).join(" ")];
      break;
    default:
      args = ["-e", ...shellCmd];
      break;
  }

  return {
    executable: terminal.executable,
    args,
    cwd,
    detached: true,
    windowsHide: false,
    platform,
    terminal,
  };
}

export interface BuildPreviewOptions extends TerminalDetectOptions {
  targetInfo: TerminalTestTargetInfo;
  harness?: string;
  cwd?: string;
  prompt?: string;
  command?: string;
  terminalId?: string;
  inactiveHintForHarness?: (harnessId: TerminalHarnessId) => string | null;
}

export function buildTerminalLaunchPreview(opts: BuildPreviewOptions): TerminalLaunchPreview {
  const platform = opts.platform ?? process.platform;
  const env = opts.env ?? process.env;
  const terminalEnv = getTerminalEnvironment({ ...opts, env, platform });

  let selectedId: TerminalHarnessId;
  if (opts.harness !== undefined && opts.harness.trim() !== "") {
    const normalized = normalizeTerminalHarnessId(opts.harness);
    if (!normalized) {
      throw new PackdeckError(
        `Unknown harness CLI "${opts.harness}". Choose one of: grok, claude, codex, agy (antigravity), pi, copilot, kimi, opencode.`,
      );
    }
    selectedId = normalized;
  } else {
    selectedId = pickDefaultTerminalHarness(opts.targetInfo.harnesses, terminalEnv.harnesses);
  }

  const harness = terminalEnv.harnesses.find((item) => item.id === selectedId)!;
  const terminal = opts.terminalId
    ? (terminalEnv.terminals.find((item) => item.id === opts.terminalId) ?? null)
    : (terminalEnv.terminals[0] ?? null);
  if (opts.terminalId && !terminal) {
    throw new PackdeckError(`Native terminal "${opts.terminalId}" is not available on this computer.`);
  }

  const workspace = resolveWorkspaceDirectory(opts.cwd, {
    defaultCwd: terminalEnv.defaultCwd,
    env,
    platform,
  });

  const defaultPrompt = defaultTestPrompt(opts.targetInfo);
  const rawPrompt = opts.prompt !== undefined ? opts.prompt : defaultPrompt;
  if (rawPrompt.includes("\0")) {
    throw new PackdeckError("Test prompt cannot contain NUL characters.");
  }
  if (rawPrompt.length > MAX_PROMPT_CHARS) {
    throw new PackdeckError(`Test prompt exceeds the ${MAX_PROMPT_CHARS} character limit.`);
  }

  const argv = buildHarnessArgv(selectedId, rawPrompt);
  const generatedCommand = formatShellCommand(argv, platform);
  const commandCustomized = opts.command !== undefined && opts.command !== generatedCommand;
  const command = opts.command !== undefined ? opts.command : generatedCommand;

  if (command.includes("\0")) {
    throw new PackdeckError("Command cannot contain NUL characters.");
  }
  if (command.length > MAX_COMMAND_CHARS) {
    throw new PackdeckError(`Command exceeds the ${MAX_COMMAND_CHARS} character limit.`);
  }

  const inactiveHint = opts.inactiveHintForHarness?.(selectedId) ?? opts.targetInfo.inactiveHint ?? null;
  const warnings: string[] = [];
  if (!harness.detected) {
    warnings.push(`${harness.label} (${harness.binary}) was not found on PATH or in standard install folders. Install it to launch directly, or use Copy command.`);
  }
  if (!terminal) {
    warnings.push("No native OS terminal was detected. Copy the command and run it in your preferred terminal.");
  }
  if (!workspace.valid && workspace.error) {
    warnings.push(workspace.error);
  }
  if (inactiveHint) {
    warnings.push(inactiveHint);
  }

  const gate = evaluateTerminalLaunchGate({
    confirmed: true,
    previewHashMatches: true,
    cliDetected: harness.detected,
    terminalDetected: terminal !== null,
    cwdValid: workspace.valid,
    command,
  });

  const previewHash = computeLaunchPreviewHash({
    harness: selectedId,
    command,
    cwd: workspace.cwd,
    terminalId: terminal?.id ?? null,
  });

  return {
    platform,
    target: {
      ...opts.targetInfo,
      activeForSelectedHarness: inactiveHint === null,
      inactiveHint,
    },
    harness,
    harnesses: terminalEnv.harnesses,
    terminal,
    terminals: terminalEnv.terminals,
    cwd: workspace.cwd,
    cwdValid: workspace.valid,
    cwdError: workspace.error,
    defaultPrompt,
    prompt: rawPrompt,
    generatedCommand,
    command,
    commandCustomized,
    argv,
    copyCommandWithCwd: formatCopyCommandWithCwd(command, workspace.cwd, platform),
    canLaunch: gate.allowed,
    launchUnavailableReason: gate.reason,
    warnings,
    previewHash,
  };
}

export interface ExecuteLaunchOptions extends BuildPreviewOptions {
  confirmed?: boolean;
  previewHash?: string;
  spawnFn?: TerminalSpawnFn;
}

// On POSIX, Linux's non-login wrapper shell does not source login rc files; append the detected
// fallback binary's directory to PATH (using cleaned absolute entries so trailing colons never
// introduce an empty CWD entry) when it is not already on PATH.
function envWithBinaryDirOnPosixPath(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  binaryPath: string | null,
): NodeJS.ProcessEnv {
  if (platform === "win32" || !binaryPath || !path.posix.isAbsolute(binaryPath)) return env;
  const binDir = path.posix.dirname(binaryPath);
  if (!binDir || binDir.includes(":")) return env;
  const existing = pathEntries(env, false);
  const resolvedTarget = path.posix.resolve(binDir);
  if (existing.some((entry) => path.posix.resolve(entry) === resolvedTarget)) return env;
  const baseEntries = env.PATH === undefined ? ["/usr/bin", "/bin"] : existing;
  return { ...env, PATH: [...baseEntries, binDir].join(":") };
}

// Launches the native OS terminal detached with the exact previewed command and cwd.
// Never creates an embedded PTY, never reads credentials, and never writes agent settings.
export async function executeTerminalLaunch(opts: ExecuteLaunchOptions): Promise<TerminalLaunchResult> {
  const preview = buildTerminalLaunchPreview(opts);
  const hashProvided = typeof opts.previewHash === "string" && PREVIEW_HASH_RE.test(opts.previewHash);
  const previewHashMatches = hashProvided && opts.previewHash === preview.previewHash;

  const gate = evaluateTerminalLaunchGate({
    confirmed: opts.confirmed === true,
    previewHashMatches,
    cliDetected: preview.harness.detected,
    terminalDetected: preview.terminal !== null,
    cwdValid: preview.cwdValid,
    command: preview.command,
  });

  if (!gate.allowed || !preview.terminal) {
    throw new PackdeckError(gate.reason ?? "Terminal launch was refused.");
  }

  const env = opts.env ?? process.env;
  const spawnEnv = envWithBinaryDirOnPosixPath(env, preview.platform, preview.harness.binaryPath);
  const plan = buildNativeTerminalSpawnPlan(preview.terminal, preview.cwd, preview.command, {
    platform: preview.platform,
    env: spawnEnv,
    terminals: preview.terminals,
    isExecutable: opts.isExecutable,
  });

  const runSpawn: TerminalSpawnFn = opts.spawnFn ?? ((exe, args, spawnOpts) => spawn(exe, args, spawnOpts));

  const pid = await new Promise<number | null>((resolve, reject) => {
    let settled = false;
    let child: TerminalSpawnResult;
    try {
      child = runSpawn(plan.executable, plan.args, {
        cwd: plan.cwd,
        env: spawnEnv,
        detached: true,
        stdio: "ignore",
        windowsHide: plan.windowsHide,
      });
    } catch (error) {
      reject(new PackdeckError(`Could not launch ${preview.terminal!.label}: ${error instanceof Error ? error.message : String(error)}`));
      return;
    }

    child.once("error", (error) => {
      if (settled) return;
      settled = true;
      reject(new PackdeckError(`Could not launch ${preview.terminal!.label}: ${error instanceof Error ? error.message : String(error)}`));
    });
    child.once("spawn", () => {
      if (settled) return;
      settled = true;
      try { child.unref?.(); } catch { /* detached handle cleanup */ }
      resolve(typeof child.pid === "number" ? child.pid : null);
    });
  });

  return {
    launched: true,
    platform: preview.platform,
    harness: preview.harness.id,
    binary: preview.harness.binary,
    terminal: preview.terminal,
    cwd: preview.cwd,
    command: preview.command,
    previewHash: preview.previewHash,
    pid,
  };
}
