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

// Directory times and link counts change when a sibling is switched. Keep identity, not contents, for
// this switch only: a fresh scan of a replacement at the same spelling must not authorize moving it.
function identity(file: string): string | null {
  try {
    const info = fs.lstatSync(file, { bigint: true });
    if (info.ino === 0n || !(info.isDirectory() || info.isSymbolicLink())) return null;
    return `${info.isSymbolicLink() ? "link" : "dir"}:${info.dev}:${info.ino}:${info.birthtimeNs}`;
  } catch {
    return null;
  }
}

export function switchRoutes(initial?: string) {
  const seen = new Map<string, string | null>();
  function observe(directory: string) {
    for (let file = path.resolve(directory); !seen.has(file); file = path.dirname(file)) seen.set(file, identity(file));
  }
  if (initial) observe(initial);
  function confirm(directory: string, name: string, expected: "link" | "folder" | "parents") {
    const leaf = path.resolve(directory);
    const start = expected === "parents" ? path.dirname(leaf) : leaf;
    for (let file = start; ; file = path.dirname(file)) {
      const before = seen.get(file);
      const link = file === leaf && expected === "link";
      if (!before || before.startsWith("link:") !== link || identity(file) !== before) {
        throw new PackdeckError(`Cannot switch ${name}: its folder or a parent changed or could not be checked; refresh and try again`);
      }
      if (file === path.dirname(file)) return;
    }
  }
  return { observe, confirm };
}

function undoOrReport(cause: unknown, remaining: string, undo: () => void): never {
  try {
    undo();
  } catch (failure) {
    throw new AggregateError([cause, failure], `${cause instanceof Error ? cause.message : String(cause)}. ${remaining}`, { cause });
  }
  throw cause;
}

export function quarantineSkill(
  home: string,
  skill: SkillRecord,
  allSkills: SkillRecord[],
  allowRoots: string[],
  harness?: string,
  routes = switchRoutes(skill.directory),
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
  const isSymlink = Boolean(skill.isSymlink);
  const confirm = () => routes.confirm(skill.directory, skill.name, isSymlink ? "link" : "folder");
  confirm();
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
  const raw = isSymlink ? fs.readlinkSync(skill.directory) : undefined;
  const symlinkTarget = raw && !path.isAbsolute(raw) ? path.resolve(path.dirname(skill.directory), raw) : raw;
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
      removeLink(skill.directory, confirm);
    } catch (error) {
      undoOrReport(error, `The switch record for ${skill.directory} could not be undone. Check ${path.join(home, "disabled", "manifest.json")}.`,
        () => saveQuarantine(home, manifest));
    }
    return entry;
  }

  fs.mkdirSync(path.dirname(quarantinePath), { recursive: true });
  checkWriteRoute(quarantinePath);
  confirm();
  try {
    fs.renameSync(skill.directory, quarantinePath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "EXDEV") throw error;
    // Cross-device fallback: copy first, verify digest, record manifest, and only then remove source.
    checkWriteRoute(quarantinePath);
    confirm();
    fs.cpSync(skill.directory, quarantinePath, { recursive: true, verbatimSymlinks: true, force: false, errorOnExist: true });
    const copy = switchRoutes(quarantinePath);
    const confirmCopy = () => copy.confirm(quarantinePath, skill.name, "folder");
    let recorded = false;
    try {
      if (!sha256 || hashSkill(quarantinePath) !== sha256) {
        throw new PackdeckError(`Quarantine copy verification failed for ${skill.name}; original folder left intact`);
      }
      saveQuarantine(home, [...manifest, entry]);
      recorded = true;
      confirmCopy();
      confirm();
    } catch (error) {
      undoOrReport(error, `Packdeck could not clean up the copy of ${skill.name}. Check ${quarantinePath}.`, () => {
        if (recorded) saveQuarantine(home, manifest);
        confirmCopy();
        removeTree(quarantinePath, true, confirmCopy);
      });
    }
    let firstFailure: unknown;
    try {
      removeTree(skill.directory, true, (error) => {
        firstFailure = error;
        confirm();
      });
    } catch (error) {
      const cause = firstFailure ?? error;
      throw new PackdeckError(`${skill.name} is recorded as switched off at ${quarantinePath}, but removal of ${skill.directory} did not finish: ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
    }
    return entry;
  }
  try {
    saveQuarantine(home, [...manifest, entry]);
  } catch (error) {
    undoOrReport(error, `${skill.name} stays switched off at ${quarantinePath} without a saved switch record.`, () => {
      routes.confirm(skill.directory, skill.name, "parents");
      fs.renameSync(quarantinePath, skill.directory);
    });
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

function removeLink(target: string, confirm: () => void): void {
  confirm();
  try {
    fs.unlinkSync(target);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EPERM" || code === "EISDIR") {
      confirm();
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
