import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { packDir } from "./paths.ts";
import { discoverSkills, packAuthor } from "./skills.ts";
import type { Homes, PackRecord, Profile, SkillRecord, SkillSwitch, StateFile } from "./types.ts";

export class PackdeckError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PackdeckError";
  }
}

export function ensureHome(home: string): void {
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(path.join(home, "library"), { recursive: true });
  fs.mkdirSync(path.join(home, "backups"), { recursive: true });
  fs.mkdirSync(path.join(home, "generated"), { recursive: true });
}

export function loadPacks(home: string): PackRecord[] {
  const root = path.join(home, "library");
  if (!fs.existsSync(root)) return [];
  return fs
    .readdirSync(root)
    .map((name) => readJson<PackRecord>(path.join(root, name, "pack.json")))
    .filter((pack): pack is PackRecord => pack !== null)
    .sort((left, right) => left.id.localeCompare(right.id));
}

export function savePack(home: string, pack: PackRecord): void {
  const directory = packDir(home, pack.id);
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(directory, "pack.json"), JSON.stringify(pack, null, 2) + "\n");
}

export function loadProfiles(home: string): Profile[] {
  return readJson<Profile[]>(path.join(home, "profiles.json")) ?? [];
}

export function saveProfiles(home: string, profiles: Profile[]): void {
  fs.writeFileSync(path.join(home, "profiles.json"), JSON.stringify(profiles, null, 2) + "\n");
}

export function loadSwitches(home: string): SkillSwitch[] {
  return readJson<SkillSwitch[]>(path.join(home, "switches.json")) ?? [];
}

export function saveSwitches(home: string, switches: SkillSwitch[]): void {
  fs.writeFileSync(path.join(home, "switches.json"), JSON.stringify(switches, null, 2) + "\n");
}

export function loadState(home: string): StateFile {
  return (
    readJson<StateFile>(path.join(home, "state.json")) ?? {
      version: 1,
      files: {},
      takeovers: [],
    }
  );
}

export function saveState(home: string, state: StateFile): void {
  fs.writeFileSync(path.join(home, "state.json"), JSON.stringify(state, null, 2) + "\n");
}

export function parseSource(source: string): { id: string; git: string | null; local: string | null } {
  const trimmed = source.trim().replace(/\.git$/, "");
  const github = trimmed.match(/github\.com[:/]([^/]+)\/([^/#]+)/);
  if (github) {
    const id = `${github[1]}/${github[2]}`;
    return { id, git: `https://github.com/${id}.git`, local: null };
  }
  if (/^[^/\\]+\/[^/\\]+$/.test(trimmed) && !fs.existsSync(trimmed)) {
    return { id: trimmed, git: `https://github.com/${trimmed}.git`, local: null };
  }
  if (fs.existsSync(source)) {
    const resolved = path.resolve(source);
    return { id: path.basename(resolved), git: null, local: resolved };
  }
  throw new PackdeckError(`cannot add ${source}: not a GitHub pack or a folder`);
}

function readNamedSkillFolders(directory: string, packId: string, author: string, folders: string[]): ReturnType<typeof discoverSkills> {
  const base = path.resolve(directory);
  return folders.flatMap((folder) => {
    const root = path.resolve(directory, folder);
    if (root !== base && !root.startsWith(base + path.sep)) throw new PackdeckError(`${folder} is outside the pack`);
    if (!fs.existsSync(root)) throw new PackdeckError(`no skill folder ${folder}`);
    return discoverSkills(root, packId, author);
  });
}

export function addPack(home: string, source: string, skillFolders: string[] = []): PackRecord {
  ensureHome(home);
  const parsed = parseSource(source);
  const existing = loadPacks(home).find((pack) => pack.id === parsed.id || pack.source === source);
  if (existing) return existing;
  const directory = path.join(packDir(home, parsed.id), "files");
  fs.mkdirSync(directory, { recursive: true });
  let commit: string | null = null;
  if (parsed.git) {
    try {
      execFileSync("git", ["clone", "--depth", "1", parsed.git, directory], {
        stdio: "pipe",
        env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never" },
      });
    } catch (error) {
      fs.rmSync(path.join(packDir(home, parsed.id)), { recursive: true, force: true });
      throw error;
    }
    commit = execFileSync("git", ["rev-parse", "HEAD"], { cwd: directory, encoding: "utf8" }).trim();
  } else if (parsed.local) {
    fs.cpSync(parsed.local, directory, { recursive: true });
  }
  const fallback = parsed.id.split("/")[0] ?? parsed.id;
  try {
    const { author, pluginNames } = packAuthor(directory, fallback);
    const skills = skillFolders.length === 0 ? discoverSkills(directory, parsed.id, author) : readNamedSkillFolders(directory, parsed.id, author, skillFolders);
    const pack: PackRecord = {
      id: parsed.id,
      source,
      author,
      commit,
      skills,
      installedPluginNames: pluginNames,
    };
    savePack(home, pack);
    return pack;
  } catch (error) {
    fs.rmSync(path.join(packDir(home, parsed.id)), { recursive: true, force: true });
    throw error;
  }
}

export function scanInstalled(homes: Homes, home: string): SkillRecord[] {
  ensureHome(home);
  const found: SkillRecord[] = [];
  for (const root of homes.skillRoots) {
    const packId = `installed:${root.id}`;
    const skills = discoverSkills(root.path, packId, "already on this computer", true);
    found.push(...skills);
    if (skills.length === 0) continue;
    const pack: PackRecord = {
      id: packId,
      source: root.path,
      author: "already on this computer",
      commit: null,
      skills,
      installedPluginNames: [],
    };
    savePack(home, pack);
  }
  return found;
}

export function profileSkills(profile: Profile, packs: PackRecord[]): SkillRecord[] {
  const chosen: SkillRecord[] = [];
  for (const member of profile.members) {
    const pack = packs.find((item) => item.id === member.packId);
    if (!pack) throw new PackdeckError(`unknown pack ${member.packId}`);
    // A named skill keeps one copy when the pack has two folders with that name.
    const skills = member.skillName ? pack.skills.filter((skill) => skill.name === member.skillName).slice(0, 1) : pack.skills;
    if (member.skillName && skills.length === 0) throw new PackdeckError(`no skill ${member.skillName} in ${pack.id}`);
    chosen.push(...skills);
  }
  return chosen;
}

export function assertUniqueNames(skills: SkillRecord[], profileName: string): void {
  const seen = new Set<string>();
  for (const skill of skills) {
    if (seen.has(skill.name)) {
      throw new PackdeckError(`${profileName} already holds a skill named ${skill.name}`);
    }
    seen.add(skill.name);
  }
}

function readJson<T>(file: string): T | null {
  if (!fs.existsSync(file)) return null;
  return JSON.parse(fs.readFileSync(file, "utf8")) as T;
}
