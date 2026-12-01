import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { apply, clashes, restore } from "./apply.ts";
import { homesFromEnv } from "./paths.ts";
import { fingerprint, listSkillFiles, readSkillFile } from "./skills.ts";
import {
  PackdeckError,
  addPack,
  assertUniqueNames,
  ensureHome,
  loadPacks,
  loadProfiles,
  loadSwitches,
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
    add(source: string) {
      return addPack(options.home, source);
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
      const profile = { name, members: [], on: false };
      profiles.push(profile);
      saveProfiles(options.home, profiles);
      return profile;
    },
    addToProfile(name: string, packId: string, skillName?: string): Profile {
      const profiles = loadProfiles(options.home);
      const profile = profiles.find((item) => item.name === name);
      if (!profile) throw new PackdeckError(`no profile ${name}`);
      profile.members.push({ packId, skillName });
      assertUniqueNames(profileSkills(profile, loadPacks(options.home)), name);
      saveProfiles(options.home, profiles);
      return profile;
    },
    on(name: string): ApplyReport {
      return setProfile(options, name, true);
    },
    off(name: string): ApplyReport {
      return setProfile(options, name, false);
    },
    skillSwitch(name: string, enabled: boolean): ApplyReport {
      const skills = loadPacks(options.home).flatMap((pack) => pack.skills).filter((skill) => skill.name === name);
      if (skills.length === 0) throw new PackdeckError(`no skill ${name}`);
      if (new Set(skills.map((skill) => skill.directory)).size > 1 && new Set(skills.map((skill) => fileHash(skill))).size > 1) {
        throw new PackdeckError(`${name} names more than one skill; say the pack and the skill`);
      }
      const switches = loadSwitches(options.home).filter((item) => item.name !== name);
      switches.push({ name, packId: skills[0].packId, enabled });
      saveSwitches(options.home, switches);
      return apply(options.home, options);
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
      };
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
    runner: env.PACKDECK_REGISTER_CLI === "0" ? undefined : commandRunner(),
  });
}

function commandRunner() {
  return {
    run(command: string, args: string[]) {
      try {
        const stdout = execFileSync(command, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
        return { code: 0, stdout, stderr: "" };
      } catch (error) {
        const failed = error as { status?: number; stdout?: string; stderr?: string };
        return {
          code: typeof failed.status === "number" ? failed.status : 1,
          stdout: String(failed.stdout ?? ""),
          stderr: String(failed.stderr ?? ""),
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
  saveProfiles(options.home, profiles);
  return apply(options.home, options);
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
