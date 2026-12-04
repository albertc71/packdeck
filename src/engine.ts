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

// Lists the processes a timed-out command started, by parent process id, then stops each and waits for it.
// Only processes created after the command started count, so a reused process id is never touched.
const stopDescendants = `& {
  $since = [datetime]::Parse($args[1]).ToLocalTime()
  $all = @(Get-CimInstance Win32_Process)
  $ids = [System.Collections.Generic.List[int]]::new()
  $ids.Add([int]$args[0])
  do {
    $added = $false
    foreach ($process in $all) {
      if ($ids.Contains([int]$process.ParentProcessId) -and -not $ids.Contains([int]$process.ProcessId) -and $process.CreationDate -ge $since) {
        $ids.Add([int]$process.ProcessId); $added = $true
      }
    }
  } while ($added)
  foreach ($id in $ids | Select-Object -Skip 1) {
    Stop-Process -Id $id -Force -ErrorAction SilentlyContinue
    Wait-Process -Id $id -Timeout 10 -ErrorAction SilentlyContinue
  }
}`;

// The time limit kills only the command itself, but an agent's launcher can leave its real program running,
// which could still write the agent's settings after Packdeck reads or rolls them back.
// So a timed-out command's remaining processes are stopped, and waited for, before the runner returns.
function endTimedOut(pid: number | undefined, started: Date): void {
  if (!pid) return;
  if (process.platform === "win32") {
    const shell = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    // Starting the command is not exact to the millisecond, so the window opens one second early.
    const since = new Date(started.getTime() - 1000).toISOString();
    execFileSync(shell, ["-NoProfile", "-NonInteractive", "-Command", stopDescendants, String(pid), since], { stdio: "ignore", timeout: 60_000 });
    return;
  }
  // The command leads its own process group, so the group holds everything it started.
  const group = -pid;
  const exists = () => {
    try { process.kill(group, 0); return true; } catch { return false; }
  };
  if (exists()) process.kill(group, "SIGKILL");
  for (let waited = 0; exists() && waited < 10_000; waited += 50) pause(50);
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
      const options: ExecFileSyncOptionsWithStringEncoding = {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        env: agentEnvs.get(command),
        // On macOS and Linux this puts the command in its own process group.
        detached: process.platform !== "win32",
        ...commandLimit(env),
      };
      const runOnce = (file: string, fileArgs: string[]) => {
        const started = new Date();
        try {
          return execFileSync(file, fileArgs, options);
        } catch (error) {
          const failed = error as NodeJS.ErrnoException & { pid?: number };
          if (failed.code === "ETIMEDOUT") endTimedOut(failed.pid, started);
          throw error;
        }
      };
      try {
        let stdout: string;
        try {
          stdout = runOnce(command, args);
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (command !== "codex" || process.platform !== "win32" || code !== "ENOENT") throw error;
          // The npm Windows launcher is a command script, not an executable. Only fixed plugin arguments reach it.
          if (!args.every((arg) => /^[a-z0-9@-]+$/.test(arg))) throw error;
          stdout = runOnce("cmd.exe", ["/d", "/c", "codex.cmd", ...args]);
        }
        return { code: 0, stdout, stderr: "" };
      } catch (error) {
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
