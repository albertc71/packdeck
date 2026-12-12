import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { activeLinkTargets } from "./harness-state.ts";
import { insideRoot, skillRootMeta } from "./paths.ts";
import { checkWriteRoute, ensurePluginDirectory, pluginWriteActive, replacePluginPath, writeDigest } from "./plugin-writes.ts";
import { removeTree } from "./remove-tree.ts";
import { listSkillFiles } from "./skills.ts";
import { loadQuarantine, PackdeckError, saveQuarantine } from "./store.ts";
import type { QuarantineEntry, SkillRecord } from "./types.ts";

export function quarantineSkill(
  home: string,
  skill: SkillRecord,
  allSkills: SkillRecord[],
  allowRoots: string[],
  harness?: string,
): QuarantineEntry {
  if (skill.system) {
    throw new PackdeckError(`Built-in system skill ${skill.name} cannot be quarantined`);
  }
  const rel = skill.relativePath ?? path.basename(skill.directory);
  if (rel === ".") {
    throw new PackdeckError(`Cannot quarantine ${skill.name}: SKILL.md is at the root of the skill folder`);
  }
  const { rootId } = skillRootMeta(skill);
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
    const prefix = norm.endsWith(path.sep) ? norm : norm + path.sep;
    const hasNested = allSkills.some((other) => {
      const otherNorm = process.platform === "win32" ? path.resolve(other.directory).toLowerCase() : path.resolve(other.directory);
      return otherNorm !== norm && otherNorm.startsWith(prefix);
    });
    if (hasNested) {
      throw new PackdeckError(`Cannot quarantine ${skill.name} because it contains nested skills`);
    }
  }

  const quarantinePath = path.join(home, "disabled", rootId, rel);
  checkWriteRoute(skill.directory);
  checkWriteRoute(quarantinePath);
  if (fs.existsSync(quarantinePath) || isLink(quarantinePath)) {
    throw new PackdeckError(`Quarantine destination already exists for ${skill.name}: ${quarantinePath}`);
  }
  const isSymlink = Boolean(skill.isSymlink) || isLink(skill.directory);
  const symlinkTarget = isSymlink ? readLinkTarget(skill.directory, skill.symlinkTarget) : undefined;
  const sha256 = hashSkill(skill.directory);
  const entry: QuarantineEntry = {
    id: `${skill.packId}:${rel}`,
    ...(harness ? { harness } : {}),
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
  try {
    fs.renameSync(skill.directory, quarantinePath);
    try {
      saveQuarantine(home, [...manifest, entry]);
    } catch (error) {
      fs.renameSync(quarantinePath, skill.directory);
      throw error;
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "EXDEV") throw error;
    // Cross-device fallback: copy first, verify digest, record manifest, and only then remove source.
    fs.cpSync(skill.directory, quarantinePath, { recursive: true, verbatimSymlinks: true });
    if (hashSkill(quarantinePath) !== sha256) {
      removeTree(quarantinePath, true);
      throw new PackdeckError(`Quarantine copy verification failed for ${skill.name}; original folder left intact`);
    }
    saveQuarantine(home, [...manifest, entry]);
    removeTree(skill.directory, true);
  }
  return entry;
}

export function checkQuarantineRestore(entry: QuarantineEntry, allowRoots: string[], checkedSet = true): { destination: string; stamp: string; copy: string } {
  if (!insideRoot(entry.originalPath, allowRoots)) {
    throw new PackdeckError(`refusing to restore outside allowed roots: ${entry.originalPath}`);
  }
  checkWriteRoute(entry.originalPath);
  checkWriteRoute(entry.quarantinePath);
  if (fs.existsSync(entry.originalPath) || isLink(entry.originalPath)) {
    throw new PackdeckError(`Cannot restore ${entry.name}: ${entry.originalPath} already exists`);
  }
  if (entry.isSymlink && !entry.symlinkTarget) {
    throw new PackdeckError(`Cannot restore linked skill ${entry.name}: missing symlink target`);
  }
  let copy = "-";
  if (!entry.isSymlink) {
    if (!fs.existsSync(entry.quarantinePath)) throw new PackdeckError(`Cannot restore ${entry.name}: quarantined folder is missing`);
    if (!fs.lstatSync(entry.quarantinePath).isDirectory()) throw new PackdeckError(`Cannot restore ${entry.name}: quarantined folder is not a plain directory`);
    if (checkedSet) {
      copy = writeDigest(entry.quarantinePath);
      if (entry.sha256 && hashSkill(entry.quarantinePath) !== entry.sha256) throw new PackdeckError(`Cannot restore ${entry.name}: quarantined folder no longer matches the recorded skill`);
    }
  }
  const destination = path.resolve(entry.originalPath);
  const stamp = JSON.stringify([entry.id, destination, entry.quarantinePath, entry.isSymlink, entry.symlinkTarget, entry.sha256, copy]);
  return { destination, stamp, copy };
}

export function restoreQuarantinedSkill(home: string, entry: QuarantineEntry, allowRoots: string[], reviewed?: string): void {
  const journaled = pluginWriteActive();
  const { stamp, copy } = checkQuarantineRestore(entry, allowRoots, journaled);
  if (reviewed !== undefined && reviewed !== stamp) throw new PackdeckError(`the checked quarantine restore for ${entry.name} changed; review the set again`);
  ensurePluginDirectory(path.dirname(entry.originalPath));
  if (pluginWriteActive()) {
    const staged = path.join(path.dirname(entry.originalPath), `.packdeck-restore-${randomUUID()}`);
    try {
      if (entry.isSymlink) fs.symlinkSync(entry.symlinkTarget!, staged, process.platform === "win32" ? "junction" : "dir");
      else {
        checkWriteRoute(entry.quarantinePath);
        fs.cpSync(entry.quarantinePath, staged, { recursive: true, verbatimSymlinks: true });
      }
      if (checkQuarantineRestore(entry, allowRoots).stamp !== stamp || (!entry.isSymlink && writeDigest(staged) !== copy)) {
        throw new PackdeckError(`the quarantined copy for ${entry.name} changed before restore`);
      }
      replacePluginPath(entry.originalPath, staged, { expected: "-" });
      if (!entry.isSymlink) replacePluginPath(entry.quarantinePath, undefined, { expected: copy });
    } finally {
      removeTree(staged, true);
    }
  } else if (entry.isSymlink) {
    fs.symlinkSync(entry.symlinkTarget!, entry.originalPath, process.platform === "win32" ? "junction" : "dir");
  } else {
    try {
      fs.renameSync(entry.quarantinePath, entry.originalPath);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "EXDEV") throw error;
      fs.cpSync(entry.quarantinePath, entry.originalPath, { recursive: true, verbatimSymlinks: true });
      if (entry.sha256 && hashSkill(entry.originalPath) !== entry.sha256) {
        removeTree(entry.originalPath, true);
        throw new PackdeckError(`Restore copy verification failed for ${entry.name}; quarantined folder left intact`);
      }
      removeTree(entry.quarantinePath, true);
    }
  }
  const remaining = loadQuarantine(home).filter((item) => item.id !== entry.id);
  saveQuarantine(home, remaining);
  if (!pluginWriteActive()) pruneEmptyDirs(path.dirname(entry.quarantinePath), path.join(home, "disabled"));
}

export function restoreAllQuarantined(
  home: string,
  allowRoots: string[],
): { restored: QuarantineEntry[]; failed: Array<{ entry: QuarantineEntry; error: string }> } {
  const entries = [...loadQuarantine(home)].reverse();
  const restored: QuarantineEntry[] = [];
  const failed: Array<{ entry: QuarantineEntry; error: string }> = [];
  for (const entry of entries) {
    try {
      restoreQuarantinedSkill(home, entry, allowRoots);
      restored.push(entry);
    } catch (error) {
      failed.push({ entry, error: error instanceof Error ? error.message : String(error) });
    }
  }
  return { restored, failed };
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
