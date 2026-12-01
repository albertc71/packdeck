import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { packDir, skillLinkName } from "./paths.ts";
import { discoverSkills } from "./skills.ts";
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

export function parseSource(source: string): { id: string; git: string | null; local: string | null; subpath: string | null } {
  const trimmed = source.trim().replace(/\.git$/, "");
  const github = trimmed.match(/github\.com[:/]([^/]+)\/([^/#?]+)(?:\/(?:tree|blob)\/[^/]+\/(.+))?$/);
  if (github) {
    const repo = github[2].replace(/\.git$/, "");
    const subpath = github[3] ? decodeURIComponent(github[3]).replace(/\/+$/, "") : null;
    const id = subpath ? `${github[1]}/${repo}/${subpath}` : `${github[1]}/${repo}`;
    return { id, git: `https://github.com/${github[1]}/${repo}.git`, local: null, subpath };
  }
  if (/^[^/\\]+\/[^/\\]+$/.test(trimmed) && !fs.existsSync(trimmed)) {
    return { id: trimmed, git: `https://github.com/${trimmed}.git`, local: null, subpath: null };
  }
  if (fs.existsSync(source)) {
    const resolved = path.resolve(source);
    return { id: path.basename(resolved), git: null, local: resolved, subpath: null };
  }
  throw new PackdeckError(`cannot add ${source}: not a GitHub pack or a folder`);
}

function insidePack(directory: string, folder: string): string {
  const base = path.resolve(directory);
  const root = path.resolve(directory, folder);
  if (root !== base && !root.startsWith(base + path.sep)) throw new PackdeckError(`${folder} is outside the pack`);
  return root;
}

function readNamedSkillFolders(directory: string, packId: string, author: string, folders: string[]): ReturnType<typeof discoverSkills> {
  return folders.flatMap((folder) => {
    const root = insidePack(directory, folder);
    if (!fs.existsSync(root)) throw new PackdeckError(`no skill folder ${folder}`);
    return discoverSkills(root, packId, author);
  });
}

function nearestManifest(directory: string, folder: string): string | null {
  const base = path.resolve(directory);
  let current = insidePack(directory, folder);
  while (true) {
    const candidate = path.join(current, "plugin.json");
    if (fs.existsSync(candidate)) return candidate;
    if (current === base) return null;
    const parent = path.dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

function authorFromFolders(directory: string, fallback: string, folders: string[]): { author: string; pluginNames: string[] } {
  const names: string[] = [];
  let author = fallback;
  for (const folder of folders) {
    const manifest = nearestManifest(directory, folder);
    if (!manifest) continue;
    try {
      const parsed = JSON.parse(fs.readFileSync(manifest, "utf8")) as { name?: string; author?: { name?: string } };
      if (parsed.name) names.push(parsed.name);
      if (parsed.author?.name && author === fallback) author = parsed.author.name;
    } catch {
      continue;
    }
  }
  return { author, pluginNames: [...new Set(names)] };
}

function foldersFor(skillFolders: string[], subpath: string | null): string[] {
  if (skillFolders.length > 0) return skillFolders;
  return subpath ? [subpath] : [];
}

function describePack(
  directory: string,
  id: string,
  source: string,
  fallback: string,
  commit: string | null,
  skillFolders: string[],
  subpath: string | null,
): PackRecord {
  const folders = foldersFor(skillFolders, subpath);
  if (folders.length > 0) {
    const { author, pluginNames } = authorFromFolders(directory, fallback, folders);
    return { id, source, author, commit, skills: readNamedSkillFolders(directory, id, author, folders), installedPluginNames: pluginNames };
  }
  const discovered = discoverSkills(directory, id, fallback);
  const { author, pluginNames, skills } = authorsFromSkills(directory, fallback, discovered);
  return { id, source, author, commit, skills, installedPluginNames: pluginNames };
}

function authorsFromSkills(
  directory: string,
  fallback: string,
  skills: SkillRecord[],
): { author: string; pluginNames: string[]; skills: SkillRecord[] } {
  const names: string[] = [];
  let author = fallback;
  const next = skills.map((skill) => {
    const manifest = nearestManifest(directory, path.relative(directory, skill.directory));
    if (!manifest) return skill;
    try {
      const parsed = JSON.parse(fs.readFileSync(manifest, "utf8")) as { name?: string; author?: { name?: string } };
      if (parsed.name) names.push(parsed.name);
      if (parsed.author?.name && author === fallback) author = parsed.author.name;
      return { ...skill, author: parsed.author?.name ?? fallback };
    } catch {
      return skill;
    }
  });
  return { author, pluginNames: [...new Set(names)], skills: next };
}

function keepsHeldSkills(home: string, packId: string, names: string[]): void {
  for (const profile of loadProfiles(home)) {
    for (const member of profile.members) {
      if (member.packId !== packId) continue;
      if (!member.skillName || !names.includes(member.skillName)) {
        throw new PackdeckError(`${profile.name} holds ${member.skillName ?? "the whole pack"}`);
      }
    }
  }
}

export function addPack(home: string, source: string, skillFolders: string[] = []): PackRecord {
  ensureHome(home);
  const parsed = parseSource(source);
  const existing = loadPacks(home).find((pack) => pack.id === parsed.id || pack.source === source);
  const folders = foldersFor(skillFolders, parsed.subpath);
  if (existing && folders.length === 0) return existing;
  if (existing) {
    const directory = path.join(packDir(home, existing.id), "files");
    const fallback = existing.id.split("/")[0] ?? existing.id;
    const pack = describePack(directory, existing.id, existing.source, fallback, existing.commit, skillFolders, parsed.subpath);
    keepsHeldSkills(home, existing.id, pack.skills.map((skill) => skill.name));
    savePack(home, pack);
    return pack;
  }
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
    const pack = describePack(directory, parsed.id, source, fallback, commit, skillFolders, parsed.subpath);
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
    const skills = member.skillName ? copiesOf(pack, member.skillName) : pack.skills;
    chosen.push(...skills);
  }
  return chosen;
}

function copiesOf(pack: PackRecord, skillName: string): SkillRecord[] {
  const matches = pack.skills.filter((skill) => skill.name === skillName);
  if (matches.length === 0) throw new PackdeckError(`no skill ${skillName} in ${pack.id}`);
  if (matches.length === 1 || sameSkillText(matches)) return [matches[0]];
  const folders = matches.map((skill) => skill.directory.split(path.sep).slice(-3).join("/"));
  throw new PackdeckError(`${skillName} is in ${folders.join(" and ")}; name the folder with --skills`);
}

function sameSkillText(skills: SkillRecord[]): boolean {
  const first = path.join(skills[0].directory, "SKILL.md");
  const text = fs.existsSync(first) ? fs.readFileSync(first, "utf8") : "";
  return skills.every((skill) => {
    const file = path.join(skill.directory, "SKILL.md");
    return (fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "") === text;
  });
}

export function assertUniqueNames(skills: SkillRecord[], profileName: string): void {
  const seen = new Map<string, string>();
  for (const skill of skills) {
    const link = skillLinkName(skill.name);
    const earlier = seen.get(link);
    if (earlier !== undefined) {
      const named = earlier === skill.name ? skill.name : link;
      throw new PackdeckError(
        earlier === skill.name
          ? `${profileName} already holds a skill named ${named}`
          : `${profileName} already holds a skill that links as ${link}`,
      );
    }
    seen.set(link, skill.name);
  }
}

function readJson<T>(file: string): T | null {
  if (!fs.existsSync(file)) return null;
  return JSON.parse(fs.readFileSync(file, "utf8")) as T;
}
