import { execFileSync, type ExecFileSyncOptionsWithStringEncoding } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { apply, clashes, restore } from "./apply.ts";
import { homesFromEnv, pluginSlug } from "./paths.ts";
import { fingerprint, listSkillFiles, readSkillFile } from "./skills.ts";
import {
  PackdeckError,
  addPack,
  assertUniqueNames,
  ensureHome,
  loadPacks,
  loadProfiles,
  loadSettings,
  loadSwitches,
  saveSettings,
  profileSkills,
  saveProfiles,
  saveSwitches,
  scanInstalled,
} from "./store.ts";
import type { ApplyOptions, ApplyReport, Homes, Profile, SkillRecord } from "./types.ts";

export interface EngineOptions extends ApplyOptions {
  home: string;
}

export function openEngine(options: EngineOptions) {
  ensureHome(options.home);
  return {
    add(source: string, skillFolders: string[] = []) {
      return addPack(options.home, source, skillFolders);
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
      profile.members.push({ packId, skillName });
      assertUniqueNames(profileSkills(profile, loadPacks(options.home)), name);
      const report = profile.on ? apply(options.home, options, { profiles }) : null;
      saveProfiles(options.home, profiles);
      return { profile, report };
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
    },
  };
}

export function engineFromEnv(env: NodeJS.ProcessEnv = process.env) {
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

function commandRunner(env: NodeJS.ProcessEnv, homes: Homes) {
  const homeEnv = (override: string, native: string, home: string) =>
    env[override] ? { ...env, [native]: path.resolve(home) } : env;
  const agentEnvs = new Map([
    ["claude", homeEnv("PACKDECK_CLAUDE_HOME", "CLAUDE_CONFIG_DIR", homes.claude)],
    ["codex", homeEnv("PACKDECK_CODEX_HOME", "CODEX_HOME", homes.codex)],
    ["grok", homeEnv("PACKDECK_GROK_HOME", "GROK_HOME", homes.grok)],
  ]);
  return {
    run(command: string, args: string[]) {
      const options: ExecFileSyncOptionsWithStringEncoding = {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        env: agentEnvs.get(command),
      };
      try {
        let stdout: string;
        try {
          stdout = execFileSync(command, args, options);
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (command !== "codex" || process.platform !== "win32" || code !== "ENOENT") throw error;
          // The npm Windows launcher is a command script, not an executable. Only fixed plugin arguments reach it.
          if (!args.every((arg) => /^[a-z0-9@-]+$/.test(arg))) throw error;
          stdout = execFileSync("cmd.exe", ["/d", "/c", "codex.cmd", ...args], options);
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
