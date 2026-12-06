import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { activeLinkTargets } from "./harness-state.ts";
import { insideRoot } from "./paths.ts";
import { removeTree } from "./remove-tree.ts";
import { listSkillFiles } from "./skills.ts";
import { loadQuarantine, PackdeckError, saveQuarantine } from "./store.ts";
import type { QuarantineEntry, SkillRecord } from "./types.ts";

export function quarantineSkill(
  home: string,
  skill: SkillRecord,
  allSkills: SkillRecord[],
  allowRoots: string[],
): QuarantineEntry {
  if (skill.system) {
    throw new PackdeckError(`Built-in system skill ${skill.name} cannot be quarantined`);
  }
  const rel = skill.relativePath ?? path.basename(skill.directory);
  const rootId = skill.rootId ?? (skill.packId.startsWith("installed:") ? skill.packId.slice("installed:".length) : "library");
  const manifest = loadQuarantine(home);
  const existing = manifest.find((entry) => entry.packId === skill.packId && entry.relativePath === rel);
  if (existing) return existing;

  if (!insideRoot(skill.directory, allowRoots)) {
    throw new PackdeckError(`refusing to quarantine outside allowed roots: ${skill.directory}`);
  }
  const targets = activeLinkTargets(allSkills);
  if (!skill.isSymlink) {
    const norm = process.platform === "win32" ? path.resolve(skill.directory).toLowerCase() : path.resolve(skill.directory);
    const linkedBy = targets.get(norm);
    if (linkedBy?.length) {
      throw new PackdeckError(`Cannot quarantine ${skill.name} because ${linkedBy[0]} links to it`);
    }
  }

  const quarantinePath = path.join(home, "disabled", rootId, rel);
  const isSymlink = Boolean(skill.isSymlink) || isLink(skill.directory);
  const symlinkTarget = isSymlink ? readLinkTarget(skill.directory, skill.symlinkTarget) : undefined;
  const sha256 = hashSkill(skill.directory);
  const entry: QuarantineEntry = {
    id: `${skill.packId}:${rel}`,
    rootId,
    packId: skill.packId,
    relativePath: rel,
    name: skill.name,
    originalPath: skill.directory,
    quarantinePath,
    isSymlink,
    ...(symlinkTarget ? { symlinkTarget } : {}),
    sha256,
  };

  if (isSymlink) {
    saveQuarantine(home, [...manifest, entry]);
    try {
      removeLink(skill.directory);
    } catch (error) {
      saveQuarantine(home, manifest);
      throw error;
    }
    return entry;
  }

  fs.mkdirSync(path.dirname(quarantinePath), { recursive: true });
  moveDirectory(skill.directory, quarantinePath);
  try {
    saveQuarantine(home, [...manifest, entry]);
  } catch (error) {
    moveDirectory(quarantinePath, skill.directory);
    throw error;
  }
  return entry;
}

export function restoreQuarantinedSkill(home: string, entry: QuarantineEntry, allowRoots: string[]): void {
  if (!insideRoot(entry.originalPath, allowRoots)) {
    throw new PackdeckError(`refusing to restore outside allowed roots: ${entry.originalPath}`);
  }
  if (fs.existsSync(entry.originalPath) || isLink(entry.originalPath)) {
    throw new PackdeckError(`Cannot restore ${entry.name}: ${entry.originalPath} already exists`);
  }
  fs.mkdirSync(path.dirname(entry.originalPath), { recursive: true });
  if (entry.isSymlink) {
    if (!entry.symlinkTarget) {
      throw new PackdeckError(`Cannot restore linked skill ${entry.name}: missing symlink target`);
    }
    fs.symlinkSync(entry.symlinkTarget, entry.originalPath, process.platform === "win32" ? "junction" : "dir");
  } else {
    if (!fs.existsSync(entry.quarantinePath)) {
      throw new PackdeckError(`Cannot restore ${entry.name}: quarantined folder is missing`);
    }
    moveDirectory(entry.quarantinePath, entry.originalPath);
  }
  const remaining = loadQuarantine(home).filter((item) => item.id !== entry.id);
  saveQuarantine(home, remaining);
  pruneEmptyDirs(path.dirname(entry.quarantinePath), path.join(home, "disabled"));
}

export function restoreAllQuarantined(home: string, allowRoots: string[]): void {
  const entries = [...loadQuarantine(home)].reverse();
  for (const entry of entries) {
    restoreQuarantinedSkill(home, entry, allowRoots);
  }
}

function isLink(target: string): boolean {
  try {
    return fs.lstatSync(target).isSymbolicLink();
  } catch {
    return false;
  }
}

function readLinkTarget(target: string, fallback?: string): string | undefined {
  try {
    const raw = fs.readlinkSync(target);
    return path.isAbsolute(raw) ? raw : path.resolve(path.dirname(target), raw);
  } catch {
    return fallback;
  }
}

function removeLink(target: string): void {
  try {
    fs.unlinkSync(target);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EPERM" || code === "EISDIR") {
      fs.rmdirSync(target);
      return;
    }
    throw error;
  }
}

function moveDirectory(from: string, to: string): void {
  if (fs.existsSync(to)) removeTree(to, true);
  try {
    fs.renameSync(from, to);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "EXDEV" && code !== "EPERM") throw error;
    fs.cpSync(from, to, { recursive: true, verbatimSymlinks: true });
    removeTree(from, true);
  }
}

function hashSkill(directory: string): string {
  try {
    const files = listSkillFiles(directory);
    const lines = files.map((file) => {
      const digest = createHash("sha256").update(fs.readFileSync(path.join(directory, file))).digest("hex");
      return `${digest}  ${file}`;
    });
    return createHash("sha256").update(lines.join("\n")).digest("hex");
  } catch {
    return "";
  }
}

function pruneEmptyDirs(dir: string, stopAt: string): void {
  const stop = path.resolve(stopAt);
  let current = path.resolve(dir);
  while (current !== stop && current.startsWith(stop + path.sep)) {
    try {
      if (fs.readdirSync(current).length > 0) break;
      fs.rmdirSync(current);
      current = path.dirname(current);
    } catch {
      break;
    }
  }
}
