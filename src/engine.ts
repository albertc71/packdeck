import { execFileSync, type ExecFileSyncOptionsWithStringEncoding } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { apply, clashes, restore, type ApplyOptions } from "./apply.ts";
import { homesFromEnv, packDir, pluginSlug } from "./paths.ts";
import { fingerprint, listSkillFiles, readSkillFile } from "./skills.ts";
import {
  commandLimit,
  PackdeckError,
  addPackAtomic,
  assertUniqueNames,
  ensureHome,
  loadPacks,
  loadProfiles,
  loadSettings,
  loadSwitches,
  saveSettings,
  profileSkills,
  removeTree,
  saveProfiles,
  saveSwitches,
  scanInstalled,
} from "./store.ts";
import type { ApplyOptions, ApplyReport, Homes, Profile, SkillRecord } from "./types.ts";
import { withWriteLock } from "./transaction.ts";
import { cancelMix, confirmMix, inspectMix, stageMix, validateMix } from "./mix-draft.ts";
import { cancelImport, confirmImport, inspectImport, stageFolder, stageImport, validateImport } from "./import-draft.ts";

export interface EngineOptions extends ApplyOptions {
  home: string;
}

export function openEngine(options: EngineOptions) {
  ensureHome(options.home);
  const engine = {
    add(source: string, skillFolders: string[] = []) {
      return addPackAtomic(options.home, source, skillFolders);
    },
    stageMix(name: string, profiles: string[]) {
      return stageMix(options.home, name, profiles);
    },
    stageImport(source: string, started?: (id: string) => void) {
      return stageImport(options.home, source, started);
    },
    stageFolder(source: string, started?: (id: string) => void) {
      return stageFolder(options.home, source, started);
    },
    inspectDraft(id: string) {
      return isImport(options.home, id) ? inspectImport(options.home, id) : inspectMix(options.home, id);
    },
    draftRequest(id: string, text: string) {
      if (text.length > 4096) throw new PackdeckError("request is too long");
      const draft = isImport(options.home, id) ? inspectImport(options.home, id) : inspectMix(options.home, id);
      if (!("choices" in draft)) throw new PackdeckError("import is still running");
      const publicSource = draft.kind === "import" && "publicSource" in draft && draft.publicSource;
      const packs = new Map(loadPacks(options.home).map((pack) => [pack.id, pack]));
      return { request: text, choices: draft.choices.map((choice) => {
        if ("name" in choice) return { code: choice.code, label: publicSource ? choice.name : `Skill ${choice.code}` };
        const pack = packs.get(choice.member.packId);
        const source = pack?.source.trim().replace(/[?#].*$/, "").replace(/\/+$/, "").replace(/\.git$/, "") ?? "";
        const github = pack && typeof pack.commit === "string" && pack.commit.length > 0 && (/github\.com[:/][^/]+\/[^/]+(?:\/(?:tree|blob)\/.+)?$/i.test(source) || /^[^/\\]+\/[^/\\]+$/.test(source));
        const label = choice.member.skillName ? "Single skill" : "Whole pack";
        return { code: choice.code, label: github ? `${label} ${choice.member.skillName ? `${choice.member.skillName} (${pack.id})` : pack.id}` : `${label} ${choice.code}` };
      }), response: { selection: ["selection codes"] } };
    },
    validateDraft(id: string, draft: unknown) {
      return isImport(options.home, id) ? validateImport(options.home, id, draft) : validateMix(options.home, id, draft);
    },
    confirmDraft(id: string) {
      return isImport(options.home, id) ? confirmImport(options.home, id) : confirmMix(options.home, id);
    },
    cancelDraft(id: string) {
      return isImport(options.home, id) ? cancelImport(options.home, id) : cancelMix(options.home, id);
    },
    list() {
      const packs = loadPacks(options.home);
      return { packs, skills: packs.flatMap((pack) => pack.skills) };
    },
    scan() {
      return scanInstalled(options.homes, options.home);
    },
    createProfile(name: string): Profile {
      const profiles = loadProfiles(options.home);
      if (profiles.some((profile) => profile.name === name)) throw new PackdeckError(`${name} already exists`);
      const taken = profiles.find((profile) => pluginSlug(profile.name) === pluginSlug(name));
      if (taken) throw new PackdeckError(`${name} uses the same plugin as ${taken.name}`);
      const profile = { name, members: [], on: false };
      profiles.push(profile);
      saveProfiles(options.home, profiles);
      return profile;
    },
    addToProfile(name: string, packId: string, skillName?: string): { profile: Profile; report: ApplyReport | null } {
      const profiles = loadProfiles(options.home);
      const profile = profiles.find((item) => item.name === name);
      if (!profile) throw new PackdeckError(`no profile ${name}`);
      profile.members.push(skillName === undefined ? { packId } : { packId, skillName });
      assertUniqueNames(profileSkills(profile, loadPacks(options.home)), name);
      const report = profile.on ? apply(options.home, options, { profiles }) : null;
      saveProfiles(options.home, profiles);
      return { profile, report };
    },
    removeFromProfile(name: string, packId: string, skillName?: string): { profile: Profile; report: ApplyReport | null } {
      const profiles = loadProfiles(options.home);
      const profile = profiles.find((item) => item.name === name);
      if (!profile) throw new PackdeckError(`no profile ${name}`);
      const index = profile.members.findIndex((member) => member.packId === packId && member.skillName === skillName);
      if (index < 0) throw new PackdeckError(`profile ${name} does not contain that member`);
      const previousProfiles = structuredClone(profiles);
      profile.members.splice(index, 1);
      const report = apply(options.home, options, { profiles, previousProfiles });
      saveProfiles(options.home, profiles);
      return { profile, report };
    },
    removePack(packId: string): void {
      const pack = loadPacks(options.home).find((item) => item.id === packId);
      if (!pack) throw new PackdeckError(`unknown pack ${packId}`);
      const used = loadProfiles(options.home).find((profile) => profile.members.some((member) => member.packId === packId));
      if (used) throw new PackdeckError(`remove ${packId} from profile ${used.name} first`);
      if (loadSwitches(options.home).some((item) => item.packId === packId)) throw new PackdeckError(`restore settings before removing ${packId}`);
      const target = path.resolve(packDir(options.home, packId));
      if (path.dirname(target) !== path.resolve(options.home, "library")) throw new PackdeckError("invalid library pack path");
      removeTree(target);
    },
    on(name: string): ApplyReport {
      return setProfile(options, name, true);
    },
    off(name: string): ApplyReport {
      return setProfile(options, name, false);
    },
    skillSwitch(name: string, enabled: boolean, packId?: string): ApplyReport {
      const skills = loadPacks(options.home)
        .flatMap((pack) => pack.skills)
        .filter((skill) => skill.name === name && (!packId || skill.packId === packId));
      if (skills.length === 0) throw new PackdeckError(packId ? `no skill ${name} in ${packId}` : `no skill ${name}`);
      if (!packId && new Set(skills.map((skill) => skill.directory)).size > 1 && new Set(skills.map((skill) => fileHash(skill))).size > 1) {
        throw new PackdeckError(`${name} names more than one skill; pass --pack`);
      }
      const chosen = new Set(skills.map((skill) => skill.packId));
      if (chosen.has("installed:grok")) {
        const guidance = !packId && chosen.size > 1 ? "; use --pack to select a supported copy" : "";
        throw new PackdeckError(`Grok skill switching is unavailable to protect existing settings${guidance}`);
      }
      const switches = loadSwitches(options.home).filter((item) => item.name !== name || !chosen.has(item.packId));
      for (const id of chosen) switches.push({ name, packId: id, enabled });
      const report = apply(options.home, options, { switches });
      saveSwitches(options.home, switches);
      return report;
    },
    read(packId: string, skillName: string, file?: string): { files: string[]; text?: string } {
      const skill = findSkill(options.home, packId, skillName);
      const files = listSkillFiles(skill.directory);
      if (!file) return { files };
      return { files, text: readSkillFile(skill.directory, file) };
    },
    status() {
      return {
        profiles: loadProfiles(options.home),
        clashes: clashes(options.home),
        switches: loadSwitches(options.home),
        singleSkillSwitch: loadSettings(options.home).singleSkillSwitch,
      };
    },
    setSingleSkillSwitch(enabled: boolean): ApplyReport {
      const before = loadSettings(options.home);
      const next = enabled ? "on" : "off";
      saveSettings(options.home, { singleSkillSwitch: next });
      try {
        return apply(options.home, options, { previousSingleSkillSwitch: before.singleSkillSwitch === "on" });
      } catch (error) {
        saveSettings(options.home, before);
        throw error;
      }
    },
    fingerprint() {
      return fingerprint(options.homes.skillRoots.map((root) => root.path));
    },
    restore() {
      restore(options.home, options);
      saveProfiles(options.home, loadProfiles(options.home).map((profile) => ({ ...profile, on: false })));
      saveSwitches(options.home, []);
    },
  };
  return {
    ...engine,
    add: (...args: Parameters<typeof engine.add>) => withWriteLock(options.home, () => engine.add(...args)),
    scan: () => withWriteLock(options.home, () => engine.scan()),
    createProfile: (...args: Parameters<typeof engine.createProfile>) => withWriteLock(options.home, () => engine.createProfile(...args)),
    addToProfile: (...args: Parameters<typeof engine.addToProfile>) => withWriteLock(options.home, () => engine.addToProfile(...args)),
    removeFromProfile: (...args: Parameters<typeof engine.removeFromProfile>) => withWriteLock(options.home, () => engine.removeFromProfile(...args)),
    removePack: (...args: Parameters<typeof engine.removePack>) => withWriteLock(options.home, () => engine.removePack(...args)),
    on: (...args: Parameters<typeof engine.on>) => withWriteLock(options.home, () => engine.on(...args)),
    off: (...args: Parameters<typeof engine.off>) => withWriteLock(options.home, () => engine.off(...args)),
    skillSwitch: (...args: Parameters<typeof engine.skillSwitch>) => withWriteLock(options.home, () => engine.skillSwitch(...args)),
    setSingleSkillSwitch: (...args: Parameters<typeof engine.setSingleSkillSwitch>) => withWriteLock(options.home, () => engine.setSingleSkillSwitch(...args)),
    restore: () => withWriteLock(options.home, () => engine.restore()),
    stageMix: (...args: Parameters<typeof engine.stageMix>) => withWriteLock(options.home, () => engine.stageMix(...args)),
    stageFolder: (...args: Parameters<typeof engine.stageFolder>) => withWriteLock(options.home, () => engine.stageFolder(...args)),
    inspectDraft: (...args: Parameters<typeof engine.inspectDraft>) => withWriteLock(options.home, () => engine.inspectDraft(...args)),
    draftRequest: (...args: Parameters<typeof engine.draftRequest>) => withWriteLock(options.home, () => engine.draftRequest(...args)),
    validateDraft: (...args: Parameters<typeof engine.validateDraft>) => withWriteLock(options.home, () => engine.validateDraft(...args)),
    confirmDraft: (...args: Parameters<typeof engine.confirmDraft>) => withWriteLock(options.home, () => engine.confirmDraft(...args)),
    cancelDraft: (...args: Parameters<typeof engine.cancelDraft>) => withWriteLock(options.home, () => engine.cancelDraft(...args)),
  };
}

function isImport(home: string, id: string): boolean {
  if (!/^[0-9a-f-]{36}$/.test(id)) throw new PackdeckError("invalid draft id");
  return fs.existsSync(path.join(home, "drafts", id, "draft.json")) || fs.existsSync(path.join(home, "drafts", id, "running"));
}

export function engineFromEnv(env: NodeJS.ProcessEnv = process.env) {
  commandLimit(env);
  const homes = homesFromEnv(env);
  const allowRoots = [homes.packdeck, homes.claude, homes.codex, homes.gemini, homes.grok, ...homes.skillRoots.map((root) => root.path)];
  return openEngine({
    home: homes.packdeck,
    homes,
    allowRoots,
    registerWithCli: env.PACKDECK_REGISTER_CLI !== "0",
    runner: env.PACKDECK_REGISTER_CLI === "0" ? undefined : commandRunner(env, homes),
  });
}

function pause(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

type Limit = ReturnType<typeof commandLimit>;

function notStopped(command: string): PackdeckError {
  return new PackdeckError(`${command} kept running after its time limit, so Packdeck stopped before reading or changing more settings`);
}

function timedOut(command: string, stdout: unknown): Error {
  return Object.assign(new Error(`spawnSync ${command} ETIMEDOUT`), { code: "ETIMEDOUT", stdout });
}

// On macOS and Linux the command leads its own process group, so it can be stopped with everything it started.
// A terminal's Ctrl+C reaches only Packdeck's process group, so a watcher inside the command's group
// sends the command the same interrupt once Packdeck has stopped.
const watchParent = [
  'parent=$1; shift',
  '(while kill -0 "$parent" 2>/dev/null; do sleep 0.2; done; kill -INT 0) </dev/null >/dev/null 2>&1 &',
  'watcher=$!',
  '"$@"; status=$?',
  'kill "$watcher" 2>/dev/null',
  'exit "$status"',
].join("\n");

function runInGroup(command: string, args: string[], env: NodeJS.ProcessEnv, limit: Limit): string {
  try {
    return execFileSync("/bin/sh", ["-c", watchParent, "packdeck", String(process.pid), command, ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      env,
      detached: true,
      ...limit,
    });
  } catch (error) {
    const failed = error as NodeJS.ErrnoException & { pid?: number };
    if (failed.code === "ETIMEDOUT" && failed.pid && failed.pid > 1) stopGroup(failed.pid, command);
    throw error;
  }
}

function stopGroup(leader: number, command: string): void {
  const exists = () => {
    try {
      process.kill(-leader, 0);
      return true;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "EPERM";
    }
  };
  if (exists()) process.kill(-leader, "SIGKILL");
  for (let waited = 0; exists(); waited += 50) {
    if (waited >= 10_000) throw notStopped(command);
    pause(50);
  }
}

// Exit codes the Windows job launcher gives for a command it stopped at its time limit.
const STOPPED = 0x50440001;
const NOT_STOPPED = 0x50440002;

// Windows has no process groups, so the command runs in a job object. It starts suspended and joins the job
// before it runs; every program it starts joins the job too and cannot leave it. At the time limit the launcher
// ends the whole job and waits until the job holds no process. Packdeck tracks nothing by process id.
const jobLauncher = `$ErrorActionPreference = 'Stop'
# Progress records would reach the command's error output, which Packdeck reads.
$ProgressPreference = 'SilentlyContinue'
$line = $env:PACKDECK_JOB_LINE
$limit = [uint32]$env:PACKDECK_JOB_LIMIT
[Environment]::SetEnvironmentVariable('PACKDECK_JOB_LINE', $null)
[Environment]::SetEnvironmentVariable('PACKDECK_JOB_LIMIT', $null)
Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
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

  // 0 when the command finished, 1 when the job was ended and emptied, 2 when it did not empty.
  public static int Outcome;

  public static int Run(string line, uint limit) {
    IntPtr job = CreateJobObject(IntPtr.Zero, null);
    if (job == IntPtr.Zero) throw new Win32Exception();
    StartupInfo startup = new StartupInfo();
    startup.cb = Marshal.SizeOf(startup);
    startup.flags = 0x100; // STARTF_USESTDHANDLES: the command writes to the pipes Packdeck reads.
    startup.input = GetStdHandle(-10);
    startup.output = GetStdHandle(-11);
    startup.error = GetStdHandle(-12);
    ProcessInfo info;
    // CREATE_SUSPENDED, so the command cannot start a program before it is in the job.
    if (!CreateProcess(null, new StringBuilder(line), IntPtr.Zero, IntPtr.Zero, true, 0x4, IntPtr.Zero, null, ref startup, out info)) throw new Win32Exception();
    if (!AssignProcessToJobObject(job, info.process)) {
      int error = Marshal.GetLastWin32Error();
      TerminateProcess(info.process, 1);
      throw new Win32Exception(error);
    }
    ResumeThread(info.thread);
    uint code;
    if (WaitForSingleObject(info.process, limit) == 0) {
      GetExitCodeProcess(info.process, out code);
      return unchecked((int)code);
    }
    TerminateJobObject(job, 1);
    // JOBOBJECT_BASIC_ACCOUNTING_INFORMATION (class 1) holds ActiveProcesses at byte 40.
    IntPtr accounting = Marshal.AllocHGlobal(48);
    for (int waited = 0; waited <= 10000; waited += 50) {
      if (QueryInformationJobObject(job, 1, accounting, 48, IntPtr.Zero) && Marshal.ReadInt32(accounting, 40) == 0) {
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
try {
  $code = [PackdeckJob]::Run($line, $limit)
} catch {
  # PowerShell would write the error as XML, since its error output is a pipe.
  [Console]::Error.WriteLine("Could not start $line" + ': ' + $_.Exception.GetBaseException().Message)
  exit 1
}
if ([PackdeckJob]::Outcome -eq 1) { exit ${STOPPED} }
if ([PackdeckJob]::Outcome -eq 2) { exit ${NOT_STOPPED} }
exit $code
`;

function quoteWindowsArgument(argument: string): string {
  if (argument !== "" && !/[\s"]/.test(argument)) return argument;
  return `"${argument.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, "$1$1")}"`;
}

function isFile(file: string): boolean {
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

// Finds the command on PATH as Windows starts programs, and gives the command line that starts it.
function windowsCommandLine(command: string, args: string[], env: NodeJS.ProcessEnv): string {
  const pathKey = Object.keys(env).find((key) => key.toUpperCase() === "PATH");
  for (const dir of (pathKey ? env[pathKey] ?? "" : "").split(";").filter(Boolean)) {
    for (const extension of [".com", ".exe"]) {
      const file = path.join(dir, command + extension);
      if (isFile(file)) return [file, ...args].map(quoteWindowsArgument).join(" ");
    }
  }
  // The npm Windows launcher is a command script, not an executable. Only fixed plugin arguments reach it.
  if (command === "codex" && args.every((arg) => /^[a-z0-9@-]+$/.test(arg))) {
    const cmd = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "cmd.exe");
    return [cmd, "/d", "/c", "codex.cmd", ...args].map(quoteWindowsArgument).join(" ");
  }
  // Not on PATH: Windows searches its own folders too, and the launcher reports a command it cannot find.
  return [command, ...args].map(quoteWindowsArgument).join(" ");
}

function runInJob(command: string, args: string[], env: NodeJS.ProcessEnv, limit: Limit): string {
  const line = windowsCommandLine(command, args, env);
  const shell = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  try {
    return execFileSync(shell, ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(jobLauncher, "utf16le").toString("base64")], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      // The job's wait takes milliseconds up to 0xFFFFFFFE; 0xFFFFFFFF would mean no limit.
      env: { ...env, PACKDECK_JOB_LINE: line, PACKDECK_JOB_LIMIT: String(Math.min(limit.timeout, 0xfffffffe)) },
      // The launcher keeps the time limit; this one only ends a launcher that never answers.
      timeout: limit.timeout + 60_000,
      killSignal: limit.killSignal,
    });
  } catch (error) {
    const failed = error as NodeJS.ErrnoException & { status?: number | null; stdout?: string };
    if (failed.status === STOPPED) throw timedOut(command, failed.stdout);
    if (failed.status === NOT_STOPPED || failed.code === "ETIMEDOUT") throw notStopped(command);
    throw error;
  }
}

export function commandRunner(env: NodeJS.ProcessEnv, homes: Homes) {
  const homeEnv = (override: string, native: string, home: string) =>
    env[override] ? { ...env, [native]: path.resolve(home) } : env;
  const agentEnvs = new Map([
    ["claude", homeEnv("PACKDECK_CLAUDE_HOME", "CLAUDE_CONFIG_DIR", homes.claude)],
    ["codex", homeEnv("PACKDECK_CODEX_HOME", "CODEX_HOME", homes.codex)],
  ]);
  return {
    run(command: string, args: string[]) {
      const commandEnv = agentEnvs.get(command) ?? process.env;
      try {
        const run = process.platform === "win32" ? runInJob : runInGroup;
        return { code: 0, stdout: run(command, args, commandEnv, commandLimit(env)), stderr: "" };
      } catch (error) {
        // A command that may still be running must stop the change before its agent's settings are read or rolled back.
        if (error instanceof PackdeckError) throw error;
        const failed = error as { status?: number; stdout?: string; stderr?: string; message?: string };
        return {
          code: typeof failed.status === "number" ? failed.status : 1,
          stdout: String(failed.stdout ?? ""),
          stderr: String(failed.stderr || failed.message || ""),
        };
      }
    },
  };
}

function setProfile(options: EngineOptions, name: string, on: boolean): ApplyReport {
  const profiles = loadProfiles(options.home);
  const profile = profiles.find((item) => item.name === name);
  if (!profile) throw new PackdeckError(`no profile ${name}`);
  profile.on = on;
  const report = apply(options.home, options, { profiles });
  saveProfiles(options.home, profiles);
  return report;
}

function findSkill(home: string, packId: string, skillName: string): SkillRecord {
  const pack = loadPacks(home).find((item) => item.id === packId);
  if (!pack) throw new PackdeckError(`unknown pack ${packId}`);
  const skill = pack.skills.find((item) => item.name === skillName);
  if (!skill) throw new PackdeckError(`no skill ${skillName} in ${packId}`);
  return skill;
}

function fileHash(skill: SkillRecord): string {
  const file = path.join(skill.directory, "SKILL.md");
  return fs.existsSync(file) ? fs.readFileSync(file, "utf8") : skill.directory;
}

export type { Homes };
