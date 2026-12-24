import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { activeLinkTargets, liesInside } from "./harness-state.ts";
import { insideRoot, installedAgentPlace, installedCommandPlace, missingPlainly, NESTED_QUARANTINE_DIR, routeLeaf, skillRootMeta } from "./paths.ts";
import { checkWriteRoute, ensurePluginDirectory, heldIn, heldLink, pluginWriteActive, preparePluginCopy, replacePluginPath, writeDigest } from "./plugin-writes.ts";
import { removeLink, removeTree } from "./remove-tree.ts";
import { isGone, linkedInsideDetail, linkedParentDetail, listSkillFiles, unopenedInsideDetail, unreadableDetail } from "./skills.ts";
import { loadEntityQuarantine, loadQuarantine, PackdeckError, saveEntityQuarantine, saveQuarantine } from "./store.ts";
import type { EntityQuarantineEntry, HarnessId, Homes, QuarantineEntry, SkillRecord } from "./types.ts";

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

// Thrown while the skill's folder is untouched and unrecorded, so a switch of several leaves this skill on and goes on.
export class SkillStaysOnError extends PackdeckError {
  readonly reasons: string[];
  constructor(...reasons: string[]) {
    super(reasons.join(". "));
    this.reasons = reasons;
  }
}

const block = Buffer.allocUnsafe(1 << 20);

// What in a folder cannot be read, and why. It looks at everything a copy takes, .git included, which the skill scan
// passes over. A link is copied as a link, so nothing behind it is read.
function unreadableEntries(file: string): { file: string; why: string }[] {
  try {
    const info = fs.lstatSync(file);
    if (info.isSymbolicLink()) return [];
    if (info.isDirectory()) return fs.readdirSync(file).flatMap((name) => unreadableEntries(path.join(file, name)));
    // Opening a pipe waits for its other end.
    if (!info.isFile()) return [{ file, why: "not a plain file" }];
    const handle = fs.openSync(file, "r");
    try {
      while (fs.readSync(handle, block, 0, block.length, null) > 0);
    } finally {
      fs.closeSync(handle);
    }
    return [];
  } catch (error) {
    return isGone(error) ? [] : [{ file, why: (error as NodeJS.ErrnoException).code ?? String(error) }];
  }
}

function normForCompare(target: string): string {
  const resolved = path.resolve(target);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

export function isStrictDescendant(child: string, parent: string): boolean {
  const c = normForCompare(child);
  const p = normForCompare(parent);
  return c !== p && c.startsWith(p.endsWith(path.sep) ? p : p + path.sep);
}

function sameResolved(a: string, b: string): boolean {
  return normForCompare(a) === normForCompare(b);
}

function nestedSlotName(rel: string): string {
  const norm = rel.replaceAll("\\", "/");
  const base = path.basename(norm).toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-|-$/g, "").slice(0, 32) || "skill";
  const key = process.platform === "win32" ? norm.toLowerCase() : norm;
  const digest = createHash("sha256").update(key).digest("hex").slice(0, 12);
  return `${base}-${digest}`;
}

// Primary path matches the skill's relative path; the flat .nested slot is used only when the primary path
// overlaps a recorded quarantined skill (such as an outer skill moved after a skill inside it).
export function skillQuarantinePaths(home: string, rootId: string, rel: string): { primary: string; nested: string } {
  const norm = rel.replaceAll("\\", "/");
  return {
    primary: path.join(home, "disabled", rootId, ...norm.split("/")),
    nested: path.join(home, "disabled", NESTED_QUARANTINE_DIR, rootId, nestedSlotName(norm)),
  };
}

function pathDepth(target: string): number {
  return path.resolve(target).split(path.sep).filter(Boolean).length;
}

// Outer skills restore before skills inside them so each folder moves back whole when restored together.
export function orderQuarantineRestores<T extends { originalPath: string }>(entries: readonly T[]): T[] {
  return [...entries].sort((a, b) => pathDepth(a.originalPath) - pathDepth(b.originalPath));
}

// True only when dir is a plain directory whose entire visible tree leads exclusively to recorded
// non-symlink manifest entries strictly below it, never an unrecorded leftover or stray file.
function occupiedOnlyByManifest(dir: string, manifest: readonly QuarantineEntry[]): boolean {
  const info = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (!info || info.isSymbolicLink() || !info.isDirectory()) return false;
  const heldPaths = manifest
    .filter((entry) => !entry.isSymlink && isStrictDescendant(entry.quarantinePath, dir))
    .map((entry) => normForCompare(entry.quarantinePath));
  if (heldPaths.length === 0) return false;
  const heldSet = new Set(heldPaths);
  const walkCheck = (current: string): boolean => {
    const entries = fs.readdirSync(current, { withFileTypes: true });
    if (entries.length === 0) return false;
    for (const dirent of entries) {
      if (dirent.isSymbolicLink() || !dirent.isDirectory()) return false;
      const child = path.join(current, dirent.name);
      const norm = normForCompare(child);
      if (heldSet.has(norm)) continue;
      const prefix = norm.endsWith(path.sep) ? norm : norm + path.sep;
      if (!heldPaths.some((hp) => hp.startsWith(prefix))) return false;
      if (!walkCheck(child)) return false;
    }
    return true;
  };
  return walkCheck(dir);
}

function chooseQuarantinePath(home: string, rootId: string, rel: string, manifest: readonly QuarantineEntry[]): string {
  const { primary, nested } = skillQuarantinePaths(home, rootId, rel);
  const dirEntries = manifest.filter((entry) => !entry.isSymlink);
  if (dirEntries.some((entry) => isStrictDescendant(primary, entry.quarantinePath) || sameResolved(primary, entry.quarantinePath))) {
    return nested;
  }
  const primaryExists = fs.existsSync(primary) || isLink(primary);
  if (primaryExists ? occupiedOnlyByManifest(primary, manifest) : dirEntries.some((entry) => isStrictDescendant(entry.quarantinePath, primary))) {
    return nested;
  }
  return primary;
}

// Removes empty shell directories created when an inner skill was restored while an outer skill stayed quarantined.
export function pruneQuarantinedAncestors(home: string, originalPath: string): void {
  const manifest = loadQuarantine(home);
  const ancestors = manifest
    .filter((entry) => !entry.isSymlink && isStrictDescendant(originalPath, entry.originalPath))
    .sort((a, b) => path.resolve(a.originalPath).length - path.resolve(b.originalPath).length);
  if (ancestors.length === 0) return;
  const outermost = path.resolve(ancestors[0].originalPath);
  pruneEmptyDirs(path.dirname(originalPath), path.dirname(outermost));
}

export function quarantineSkill(
  home: string,
  skill: SkillRecord,
  allSkills: SkillRecord[],
  allowRoots: string[],
  harness?: string,
  routes = switchRoutes(skill.directory),
  // Whether the person asked to switch this skill off though its folder links to another skill.
  anyway = false,
): QuarantineEntry {
  if (skill.system) {
    throw new PackdeckError(`Built-in system skill ${skill.name} cannot be quarantined`);
  }
  if (skill.unreadable) throw new PackdeckError(unreadableDetail(skill));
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
  const linkedParent = linkedParentDetail(skill);
  if (linkedParent) throw new PackdeckError(linkedParent);
  const isSymlink = Boolean(skill.isSymlink);
  const confirm = () => routes.confirm(skill.directory, skill.name, isSymlink ? "link" : "folder");
  confirm();
  const targets = activeLinkTargets(allSkills);
  if (!skill.isSymlink) {
    const held = unopenedInsideDetail(skill);
    if (held) throw new PackdeckError(held);
    const norm = process.platform === "win32" ? path.resolve(skill.directory).toLowerCase() : path.resolve(skill.directory);
    const linkedBy = targets.get(norm);
    if (linkedBy?.length) {
      throw new PackdeckError(`Cannot quarantine ${skill.name} because ${linkedBy[0]} links to it`);
    }
    if (skill.holdsSkill || allSkills.some((other) => liesInside(skill, other))) {
      throw new PackdeckError(`Cannot quarantine ${skill.name} because it contains nested skills`);
    }
    const linked = linkedInsideDetail(skill);
    if (linked && !anyway) throw new PackdeckError(linked);
  }

  const quarantinePath = chooseQuarantinePath(home, rootId, rel, manifest);
  checkWriteRoute(skill.directory);
  checkWriteRoute(quarantinePath);
  const checkFree = () => {
    if (fs.existsSync(quarantinePath) || isLink(quarantinePath)) {
      throw new SkillStaysOnError(`${quarantinePath} already exists, so Packdeck could not move the skill's folder there`);
    }
  };
  checkFree();
  const raw = isSymlink ? fs.readlinkSync(skill.directory) : undefined;
  const symlinkTarget = raw && !path.isAbsolute(raw) ? path.resolve(path.dirname(skill.directory), raw) : raw;
  const sha256 = hashSkill(skill.directory);
  const heldInside = isSymlink
    ? []
    : manifest
      .filter((item) => isStrictDescendant(item.originalPath, skill.directory))
      .map((item) => path.relative(path.resolve(skill.directory), path.resolve(item.originalPath)).split(path.sep).join("/"))
      .sort();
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
    ...(heldInside.length > 0 ? { heldInside } : {}),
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
    // Cross-device fallback: read everything, copy, verify digest, record manifest, and only then remove source.
    // The reading comes first to tell a file that cannot be read, which leaves only this skill on, from a copy that
    // cannot be written, which stops the switch.
    const [unreadable, ...others] = unreadableEntries(skill.directory);
    if (unreadable) {
      pruneEmptyDirs(path.dirname(quarantinePath), path.join(home, "disabled"));
      const more = others.length ? ` and ${others.length} more` : "";
      throw new SkillStaysOnError(`Packdeck could not read ${unreadable.file} (${unreadable.why})${more}, so it could not copy the skill's folder to ${path.join(home, "disabled")}, which is on another disk`);
    }
    checkWriteRoute(quarantinePath);
    checkFree();
    confirm();
    let copy: ReturnType<typeof switchRoutes> | undefined;
    const confirmCopy = () => copy?.confirm(quarantinePath, skill.name, "folder");
    let recorded = false;
    try {
      try {
        // The filter keeps Node from copying folders in C++, where on some versions, such as 22.18, a folder it cannot
        // create ends the whole process instead of throwing, so nothing would be undone.
        fs.cpSync(skill.directory, quarantinePath, { recursive: true, verbatimSymlinks: true, force: false, errorOnExist: true, filter: () => true });
      } finally {
        // A copy that stopped part way, as on a full disk, is removed below like one that does not match.
        if (fs.existsSync(quarantinePath)) copy = switchRoutes(quarantinePath);
      }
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
        pruneEmptyDirs(path.dirname(quarantinePath), path.join(home, "disabled"));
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

interface MergeMove {
  from: string;
  to: string;
  isDir: boolean;
  isLink: boolean;
}

function validHeldRelative(rel: string): string | null {
  if (typeof rel !== "string" || !rel || rel.includes("\0") || rel.includes("\\") || path.isAbsolute(rel)) return null;
  const parts = rel.split("/");
  if (parts.some((part) => !part || part === "." || part === "..")) return null;
  return parts.join("/");
}

function relKey(rel: string): string {
  return process.platform === "win32" ? rel.toLowerCase() : rel;
}

// Inner skills recorded on entry that are no longer quarantined (i.e. already switched back on).
function restoredHeldPaths(entry: QuarantineEntry, manifest: readonly QuarantineEntry[]): string[] {
  if (!entry.heldInside?.length) return [];
  const stillHeld = new Set(
    manifest
      .filter((item) => item.id !== entry.id && isStrictDescendant(item.originalPath, entry.originalPath))
      .map((item) => relKey(path.relative(path.resolve(entry.originalPath), path.resolve(item.originalPath)).split(path.sep).join("/"))),
  );
  const out: string[] = [];
  for (const raw of entry.heldInside) {
    const clean = validHeldRelative(raw);
    if (!clean) return [];
    if (!stillHeld.has(relKey(clean))) out.push(clean);
  }
  return out;
}

export interface MergeRestoreUndo {
  moves: MergeMove[];
  mergedDirs: string[];
}

export function undoMergedRestore(
  home: string,
  entry: QuarantineEntry,
  undo: MergeRestoreUndo,
  routes: ReturnType<typeof switchRoutes>,
): void {
  routes.confirm(entry.originalPath, entry.name, "folder");
  checkWriteRoute(entry.originalPath);
  checkWriteRoute(entry.quarantinePath);
  if (fs.existsSync(entry.quarantinePath) || isLink(entry.quarantinePath)) {
    throw new PackdeckError(`Cannot undo restore of ${entry.name}: ${entry.quarantinePath} already exists`);
  }
  fs.mkdirSync(entry.quarantinePath, { recursive: true });
  for (const dir of undo.mergedDirs) fs.mkdirSync(dir, { recursive: true });
  for (const move of [...undo.moves].reverse()) {
    fs.mkdirSync(path.dirname(move.from), { recursive: true });
    try {
      fs.renameSync(move.to, move.from);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EXDEV") throw error;
      const expected = writeDigest(move.to);
      copyMergeMove({ ...move, from: move.to, to: move.from }, move.from);
      if (writeDigest(move.from) !== expected) {
        removeMergeTarget(move.from, move.isDir);
        throw new PackdeckError(`Undo restore copy verification failed for ${entry.name}`);
      }
      removeMergeTarget(move.to, move.isDir);
    }
  }
  const manifest = loadQuarantine(home);
  if (!manifest.some((item) => item.id === entry.id)) saveQuarantine(home, [...manifest, entry]);
}

function planMergeRestore(entry: QuarantineEntry, manifest: readonly QuarantineEntry[]): MergeRestoreUndo {
  if (entry.isSymlink) {
    throw new PackdeckError(`Cannot restore ${entry.name}: ${entry.originalPath} already exists`);
  }
  const restored = restoredHeldPaths(entry, manifest);
  if (restored.length === 0) {
    throw new PackdeckError(`Cannot restore ${entry.name}: ${entry.originalPath} already exists`);
  }
  const origStat = fs.lstatSync(entry.originalPath, { throwIfNoEntry: false });
  if (!origStat || origStat.isSymbolicLink() || !origStat.isDirectory()) {
    throw new PackdeckError(`Cannot restore ${entry.name}: ${entry.originalPath} already exists`);
  }
  const restoredKeys = new Set(restored.map(relKey));
  const restoredAncestors = new Set<string>();
  for (const rel of restored) {
    const parts = rel.split("/");
    for (let i = 1; i < parts.length; i++) restoredAncestors.add(relKey(parts.slice(0, i).join("/")));
  }

  let matched = 0;
  const checkExisting = (dir: string, relDir: string): void => {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    if (entries.length === 0) {
      throw new PackdeckError(`Cannot restore ${entry.name}: ${dir} already exists`);
    }
    for (const dirent of entries) {
      const childRel = relDir ? `${relDir}/${dirent.name}` : dirent.name;
      const key = relKey(childRel);
      const childFull = path.join(dir, dirent.name);
      if (restoredKeys.has(key)) {
        matched += 1;
        continue;
      }
      if (restoredAncestors.has(key) && !dirent.isSymbolicLink() && dirent.isDirectory()) {
        checkExisting(childFull, childRel);
        continue;
      }
      throw new PackdeckError(`Cannot restore ${entry.name}: ${childFull} already exists`);
    }
  };
  checkExisting(entry.originalPath, "");
  if (matched === 0) {
    throw new PackdeckError(`Cannot restore ${entry.name}: ${entry.originalPath} already exists`);
  }

  const moves: MergeMove[] = [];
  const mergedDirs: string[] = [];
  const collectMoves = (qDir: string, destDir: string, relDir: string): void => {
    for (const dirent of fs.readdirSync(qDir, { withFileTypes: true })) {
      const childRel = relDir ? `${relDir}/${dirent.name}` : dirent.name;
      const from = path.join(qDir, dirent.name);
      const to = path.join(destDir, dirent.name);
      const existing = fs.lstatSync(to, { throwIfNoEntry: false });
      if (!existing) {
        moves.push({
          from,
          to,
          isDir: !dirent.isSymbolicLink() && dirent.isDirectory(),
          isLink: dirent.isSymbolicLink(),
        });
        continue;
      }
      const key = relKey(childRel);
      if (!dirent.isSymbolicLink() && dirent.isDirectory() && !existing.isSymbolicLink() && existing.isDirectory() && restoredAncestors.has(key) && !restoredKeys.has(key)) {
        mergedDirs.push(from);
        collectMoves(from, to, childRel);
        continue;
      }
      throw new PackdeckError(`Cannot restore ${entry.name}: ${to} already exists`);
    }
  };
  collectMoves(entry.quarantinePath, entry.originalPath, "");
  return { moves, mergedDirs };
}

function copyMergeMove(move: MergeMove, destination = move.to): void {
  if (move.isLink) {
    fs.cpSync(move.from, destination, { verbatimSymlinks: true, force: false, errorOnExist: true });
  } else if (move.isDir) {
    fs.cpSync(move.from, destination, { recursive: true, verbatimSymlinks: true, force: false, errorOnExist: true, filter: () => true });
  } else {
    fs.copyFileSync(move.from, destination, fs.constants.COPYFILE_EXCL);
  }
}

function removeMergeTarget(target: string, isDir: boolean): void {
  if (isDir) removeTree(target, true);
  else fs.rmSync(target, { force: true });
}

function removeEmptyTree(dir: string): void {
  for (const dirent of fs.readdirSync(dir, { withFileTypes: true })) {
    const child = path.join(dir, dirent.name);
    if (!dirent.isSymbolicLink() && dirent.isDirectory()) removeEmptyTree(child);
    else throw new PackdeckError(`Unexpected file left in ${dir}: ${child}`);
  }
  fs.rmdirSync(dir);
}

export function checkQuarantineRestore(
  entry: QuarantineEntry,
  allowRoots: string[],
  checkedSet = true,
  manifest: readonly QuarantineEntry[] = [],
): { destination: string; stamp: string; copy: string; merge: boolean } {
  if (!insideRoot(entry.originalPath, allowRoots)) {
    throw new PackdeckError(`refusing to restore outside allowed roots: ${entry.originalPath}`);
  }
  checkWriteRoute(entry.originalPath);
  checkWriteRoute(entry.quarantinePath);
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
  const exists = fs.existsSync(entry.originalPath) || isLink(entry.originalPath);
  let existingDigest: string | undefined;
  if (exists) {
    planMergeRestore(entry, manifest);
    if (checkedSet) existingDigest = writeDigest(entry.originalPath);
  }
  const destination = path.resolve(entry.originalPath);
  const stampParts: unknown[] = [entry.id, destination, entry.quarantinePath, entry.isSymlink, entry.symlinkTarget, entry.sha256, copy];
  if (exists) stampParts.push(existingDigest ?? "merge");
  const stamp = JSON.stringify(stampParts);
  return { destination, stamp, copy, merge: exists };
}

export function restoreQuarantinedSkill(home: string, entry: QuarantineEntry, allowRoots: string[], reviewed?: string): MergeRestoreUndo | undefined {
  const journaled = pluginWriteActive();
  const manifest = loadQuarantine(home);
  const { stamp, copy, merge } = checkQuarantineRestore(entry, allowRoots, journaled, manifest);
  if (reviewed !== undefined && reviewed !== stamp) throw new PackdeckError(`the checked quarantine restore for ${entry.name} changed; review the set again`);
  ensurePluginDirectory(path.dirname(entry.originalPath));
  const remaining = manifest.filter((item) => item.id !== entry.id);

  if (pluginWriteActive()) {
    if (merge) {
      if (checkQuarantineRestore(entry, allowRoots, true, manifest).stamp !== stamp) {
        throw new PackdeckError(`the quarantined copy for ${entry.name} changed before restore`);
      }
      const plan = planMergeRestore(entry, manifest);
      for (const move of plan.moves) {
        checkWriteRoute(move.from);
        checkWriteRoute(move.to);
        const expectedMove = writeDigest(move.from);
        const staged = path.join(path.dirname(move.to), `.packdeck-restore-${randomUUID()}`);
        try {
          copyMergeMove(move, staged);
          if (writeDigest(staged) !== expectedMove) {
            throw new PackdeckError(`the quarantined copy for ${entry.name} changed before restore`);
          }
          replacePluginPath(move.to, staged, { expected: "-" });
        } finally {
          removeTree(staged, true);
        }
      }
      replacePluginPath(entry.quarantinePath, undefined, { expected: copy });
      saveQuarantine(home, remaining);
      return plan;
    } else {
      const staged = preparePluginCopy(
        path.join(path.dirname(entry.originalPath), `.packdeck-restore-${randomUUID()}`),
        entry.isSymlink ? [heldLink(entry.symlinkTarget!)] : heldIn(entry.quarantinePath),
      );
      try {
        if (entry.isSymlink) fs.symlinkSync(entry.symlinkTarget!, staged, process.platform === "win32" ? "junction" : "dir");
        else {
          checkWriteRoute(entry.quarantinePath);
          fs.cpSync(entry.quarantinePath, staged, { recursive: true, verbatimSymlinks: true });
        }
        if (checkQuarantineRestore(entry, allowRoots, true, manifest).stamp !== stamp || (!entry.isSymlink && writeDigest(staged) !== copy)) {
          throw new PackdeckError(`the quarantined copy for ${entry.name} changed before restore`);
        }
        replacePluginPath(entry.originalPath, staged, { expected: "-" });
        if (!entry.isSymlink) replacePluginPath(entry.quarantinePath, undefined, { expected: copy });
      } finally {
        removeTree(staged, true);
      }
    }
    saveQuarantine(home, remaining);
    return undefined;
  }

  if (entry.isSymlink) {
    fs.symlinkSync(entry.symlinkTarget!, entry.originalPath, process.platform === "win32" ? "junction" : "dir");
    saveQuarantine(home, remaining);
    pruneEmptyDirs(path.dirname(entry.quarantinePath), path.join(home, "disabled"));
    return undefined;
  }

  if (merge) {
    if (entry.sha256 && hashSkill(entry.quarantinePath) !== entry.sha256) {
      throw new PackdeckError(`Cannot restore ${entry.name}: quarantined folder no longer matches the recorded skill`);
    }
    const plan = planMergeRestore(entry, manifest);
    const moves = plan.moves;
    const moved: MergeMove[] = [];
    let crossDevice = false;
    for (const move of moves) {
      checkWriteRoute(move.to);
      try {
        fs.renameSync(move.from, move.to);
        moved.push(move);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EXDEV") {
          for (const done of [...moved].reverse()) fs.renameSync(done.to, done.from);
          crossDevice = true;
          break;
        }
        undoOrReport(error, `Some files of ${entry.name} could not be moved back to ${entry.quarantinePath}.`, () => {
          for (const done of [...moved].reverse()) fs.renameSync(done.to, done.from);
        });
      }
    }
    if (!crossDevice) {
      try {
        saveQuarantine(home, remaining);
      } catch (error) {
        undoOrReport(error, `${entry.name} was moved back into ${entry.originalPath} without updating its switch record.`, () => {
          for (const done of [...moved].reverse()) fs.renameSync(done.to, done.from);
        });
      }
      removeEmptyTree(entry.quarantinePath);
      pruneEmptyDirs(path.dirname(entry.quarantinePath), path.join(home, "disabled"));
      return plan;
    }
    const copied: MergeMove[] = [];
    let recorded = false;
    try {
      for (const move of moves) {
        checkWriteRoute(move.to);
        const expectedDigest = writeDigest(move.from);
        copyMergeMove(move);
        copied.push(move);
        if (writeDigest(move.to) !== expectedDigest) {
          throw new PackdeckError(`Restore copy verification failed for ${entry.name}; quarantined folder left intact`);
        }
      }
      saveQuarantine(home, remaining);
      recorded = true;
    } catch (error) {
      undoOrReport(error, `Packdeck could not clean up the restored files of ${entry.name} in ${entry.originalPath}.`, () => {
        if (recorded) saveQuarantine(home, manifest);
        for (const done of [...copied].reverse()) removeMergeTarget(done.to, done.isDir);
      });
    }
    removeTree(entry.quarantinePath, true);
    pruneEmptyDirs(path.dirname(entry.quarantinePath), path.join(home, "disabled"));
    return plan;
  }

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
  saveQuarantine(home, remaining);
  pruneEmptyDirs(path.dirname(entry.quarantinePath), path.join(home, "disabled"));
  return undefined;
}

export function restoreAllQuarantined(
  home: string,
  allowRoots: string[],
): { restored: QuarantineEntry[]; failed: Array<{ entry: QuarantineEntry; error: string }> } {
  const entries = orderQuarantineRestores([...loadQuarantine(home)].reverse());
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

function hashFile(filePath: string): string {
  try {
    return createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
  } catch {
    return "";
  }
}

function entityIdentity(file: string): string | null {
  try {
    const info = fs.lstatSync(file, { bigint: true });
    if (info.ino === 0n || !(info.isFile() || info.isDirectory() || info.isSymbolicLink())) return null;
    const kind = info.isSymbolicLink() ? "link" : info.isDirectory() ? "dir" : "file";
    return `${kind}:${info.dev}:${info.ino}:${info.birthtimeNs}`;
  } catch {
    return null;
  }
}

function assertPlainAncestors(target: string, boundaryRoots: string[], label: string): void {
  const leaf = path.resolve(target);
  const root = boundaryRoots
    .map((candidate) => path.resolve(candidate))
    .filter((candidate) => leaf === candidate || leaf.startsWith(candidate + path.sep))
    .sort((a, b) => b.length - a.length)[0];
  if (!root) throw new PackdeckError(`refusing to quarantine or restore ${label} outside allowed roots: ${target}`);
  const rel = path.relative(root, path.dirname(leaf));
  const steps = rel ? rel.split(path.sep).filter(Boolean) : [];
  let current = root;
  for (const step of ["", ...steps]) {
    current = step ? path.join(current, step) : current;
    const stat = fs.lstatSync(current, { throwIfNoEntry: false });
    if (!stat) continue;
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new PackdeckError(`Cannot safely switch ${label}: parent path ${current} is a link or not a plain directory`);
    }
  }
}

export interface QuarantineEntityInput {
  entityKind: "hook" | "agent" | "command";
  id: string;
  rootId: string;
  packId: string;
  relativePath: string;
  name: string;
  targetPath: string;
  harness?: HarnessId;
  harnesses?: HarnessId[];
  metadata?: EntityQuarantineEntry["metadata"];
}

// Where a switch moves a hook, subagent or command file to; null for a relative path that names nothing.
function movedPlace(home: string, entityKind: EntityQuarantineEntry["entityKind"], rootId: string, relativePath: string): string | null {
  const bucket = entityKind === "hook" ? "hooks" : entityKind === "command" ? "commands" : "agents";
  const safeRel = relativePath.replace(/^[\\/]+/, "").split(/[\\/]+/).filter((part) => part && part !== "." && part !== "..").join(path.sep);
  return safeRel ? path.join(home, "disabled", bucket, rootId, safeRel) : null;
}

export const PATH_REFUSED = {
  agent: "its path is outside allowed agent folders, linked, or not a plain markdown file",
  command: "its path is outside allowed command folders, linked, or not a plain markdown file",
};

// The file a saved profile reads one of the person's own subagents or commands from, and the folder it is reached from
// without a link: the one in its agent's folder or, while it is switched off, the one Packdeck moved away. That one comes
// with movedSha256, the digest Restore holds what was moved to, empty when the record has none so that no file matches it.
// A profile holds a command to it and publishes a subagent without it: the digest of one kept as a folder covers files no
// profile publishes, and a change to one of those must not take the subagent from its profiles. unread is whichever of the
// two Packdeck could not look at, such as in a folder that cannot be entered, with the error, and off how the notice about
// it starts when the file is switched off or Packdeck cannot tell. why says what to tell the person when there is none of
// these, and maybeOff that the file is switched off or that Packdeck cannot tell.
export function profileOwnFile(kind: "agent" | "command", home: string, homes: Homes, packId: string, relativePath: string, allowRoots?: string[]): { file: string; root: string; movedSha256?: string } | { why: string; maybeOff?: true } | { unread: Map<string, unknown>; off: string } {
  const place = (kind === "agent" ? installedAgentPlace : installedCommandPlace)(homes, packId, relativePath, allowRoots);
  const refused = { why: PATH_REFUSED[kind] };
  if (!place) return refused;
  const look = (file: string, root: string) => {
    let blocked: unknown = null;
    const plain = routeLeaf(file, root, undefined, (error) => { if (!isGone(error)) blocked = error; })?.isFile() === true;
    return { plain, unread: blocked ? new Map([[file, blocked]]) : null };
  };
  const { plain, unread } = look(place.file, place.root);
  if (plain) return place;
  const missing = missingPlainly(place.file, place.root);
  let entry: EntityQuarantineEntry | undefined;
  try {
    // A subagent kept as a folder is recorded by that folder, and the profile names the agent.md in it.
    entry = loadEntityQuarantine(home).find((item) => item.entityKind === kind && item.originalPath === (item.isDirectory ? path.dirname(place.file) : place.file));
  } catch (error) {
    // Thrown on, this would stop every switch of a profile, and Restore before it puts anything back.
    const unsure = `Packdeck could not read its record of switched-off files (${error instanceof Error ? error.message : String(error)})`;
    return unread ? { unread, off: `${unsure}, and ` } : { why: `${missing ? "it is not in its folder" : refused.why}, and ${unsure}`, maybeOff: true };
  }
  if (unread) return { unread, off: entry ? "it is switched off, and " : "" };
  if (!entry) return refused;
  // The moved copy is not used either then, as Restore will not put it back over what is there.
  if (!missing) return { why: `it is switched off, and something else, such as a link or a folder, has taken its place at ${place.file}`, maybeOff: true };
  // Worked out again and not taken from the record, which an edit could point at another file and which may spell home in
  // another way than Restore does.
  const file = movedPlace(home, kind, packId.slice("installed:".length), path.relative(place.root, place.file));
  const root = path.join(home, "disabled");
  const moved = file ? look(file, root) : null;
  if (moved?.unread) return { unread: moved.unread, off: "it is switched off, and " };
  if (!file || !moved?.plain) return { why: `it is switched off, and Packdeck has no plain copy of its file at ${file}`, maybeOff: true };
  return { file, root, movedSha256: entry.sha256 ?? "" };
}

export function quarantineEntity(
  home: string,
  input: QuarantineEntityInput,
  allowRoots: string[],
): EntityQuarantineEntry {
  const target = path.resolve(input.targetPath);
  const manifest = loadEntityQuarantine(home);
  const existing = manifest.find((entry) => entry.entityKind === input.entityKind && entry.id === input.id);
  if (existing) return existing;

  if (!insideRoot(target, allowRoots)) {
    throw new PackdeckError(`refusing to quarantine outside allowed roots: ${target}`);
  }
  assertPlainAncestors(target, allowRoots, input.name);

  const lstat = fs.lstatSync(target, { throwIfNoEntry: false });
  if (!lstat) throw new PackdeckError(`Cannot quarantine ${input.name}: ${target} does not exist`);
  const isSymlink = lstat.isSymbolicLink();
  let isDirectory = lstat.isDirectory();
  if (isSymlink) {
    try {
      isDirectory = fs.statSync(target).isDirectory();
    } catch {
      isDirectory = false;
    }
  } else if (!lstat.isFile() && !lstat.isDirectory()) {
    throw new PackdeckError(`Cannot quarantine ${input.name}: ${target} is not a plain file, directory, or symlink`);
  }

  const beforeId = entityIdentity(target);
  const confirmTarget = () => {
    if (!beforeId || entityIdentity(target) !== beforeId) {
      throw new PackdeckError(`Cannot switch ${input.name}: ${target} changed while being quarantined; refresh and try again`);
    }
  };

  const quarantinePath = movedPlace(home, input.entityKind, input.rootId, input.relativePath);
  if (!quarantinePath) throw new PackdeckError(`Cannot quarantine ${input.name}: invalid relative path`);
  checkWriteRoute(target);
  checkWriteRoute(quarantinePath);
  if (fs.existsSync(quarantinePath) || isLink(quarantinePath)) {
    throw new PackdeckError(`Quarantine destination already exists for ${input.name}: ${quarantinePath}`);
  }

  const rawLink = isSymlink ? fs.readlinkSync(target) : undefined;
  const symlinkTarget = rawLink && !path.isAbsolute(rawLink) ? path.resolve(path.dirname(target), rawLink) : rawLink;
  const sha256 = isSymlink ? "" : isDirectory ? hashSkill(target) : hashFile(target);
  if (!isSymlink && !sha256) {
    throw new PackdeckError(`Cannot quarantine ${input.name}: failed to compute SHA-256 digest`);
  }

  const entry: EntityQuarantineEntry = {
    entityKind: input.entityKind,
    ...(input.harness ? { harness: input.harness } : {}),
    ...(input.harnesses && input.harnesses.length > 0 ? { harnesses: [...new Set(input.harnesses)] } : {}),
    id: input.id,
    rootId: input.rootId,
    packId: input.packId,
    relativePath: input.relativePath,
    name: input.name,
    originalPath: target,
    quarantinePath,
    isDirectory,
    isSymlink,
    ...(symlinkTarget ? { symlinkTarget } : {}),
    sha256,
    ...(input.metadata ? { metadata: input.metadata } : {}),
  };

  if (isSymlink) {
    saveEntityQuarantine(home, [...manifest, entry]);
    try {
      removeLink(target, confirmTarget);
    } catch (error) {
      undoOrReport(
        error,
        `The switch record for ${target} could not be undone. Check ${path.join(home, "disabled", "entities.json")}.`,
        () => saveEntityQuarantine(home, manifest),
      );
    }
    return entry;
  }

  fs.mkdirSync(path.dirname(quarantinePath), { recursive: true });
  checkWriteRoute(quarantinePath);
  confirmTarget();
  try {
    fs.renameSync(target, quarantinePath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "EXDEV") throw error;
    checkWriteRoute(quarantinePath);
    confirmTarget();
    if (isDirectory) {
      fs.cpSync(target, quarantinePath, { recursive: true, verbatimSymlinks: true, force: false, errorOnExist: true });
    } else {
      fs.copyFileSync(target, quarantinePath, fs.constants.COPYFILE_EXCL);
    }
    const verifyHash = isDirectory ? hashSkill(quarantinePath) : hashFile(quarantinePath);
    let recorded = false;
    try {
      if (verifyHash !== sha256) {
        throw new PackdeckError(`Quarantine copy verification failed for ${input.name}; original left intact`);
      }
      saveEntityQuarantine(home, [...manifest, entry]);
      recorded = true;
      confirmTarget();
    } catch (innerError) {
      undoOrReport(innerError, `Packdeck could not clean up the copy of ${input.name}. Check ${quarantinePath}.`, () => {
        if (recorded) saveEntityQuarantine(home, manifest);
        if (isDirectory) removeTree(quarantinePath, true);
        else fs.rmSync(quarantinePath, { force: true });
      });
    }
    try {
      if (isDirectory) removeTree(target, true);
      else fs.unlinkSync(target);
    } catch (removeError) {
      throw new PackdeckError(
        `${input.name} is recorded as switched off at ${quarantinePath}, but removal of ${target} did not finish: ${removeError instanceof Error ? removeError.message : String(removeError)}`,
        { cause: removeError },
      );
    }
    return entry;
  }

  try {
    saveEntityQuarantine(home, [...manifest, entry]);
  } catch (error) {
    undoOrReport(error, `${input.name} stays switched off at ${quarantinePath} without a saved switch record.`, () => {
      assertPlainAncestors(target, allowRoots, input.name);
      fs.renameSync(quarantinePath, target);
    });
  }
  return entry;
}

export function assertEntityRestoreRoute(entry: EntityQuarantineEntry, allowRoots: string[]): void {
  if (!insideRoot(entry.originalPath, allowRoots)) {
    throw new PackdeckError(`refusing to restore outside allowed roots: ${entry.originalPath}`);
  }
  assertPlainAncestors(entry.originalPath, allowRoots, entry.name);
  checkWriteRoute(entry.originalPath);
  checkWriteRoute(entry.quarantinePath);
}

export function restoreQuarantinedEntity(home: string, entry: EntityQuarantineEntry, allowRoots: string[]): void {
  assertEntityRestoreRoute(entry, allowRoots);
  if (fs.existsSync(entry.originalPath) || isLink(entry.originalPath)) {
    throw new PackdeckError(`Cannot restore ${entry.name}: ${entry.originalPath} already exists`);
  }
  if (entry.isSymlink) {
    if (!entry.symlinkTarget) throw new PackdeckError(`Cannot restore linked ${entry.entityKind} ${entry.name}: missing symlink target`);
    fs.mkdirSync(path.dirname(entry.originalPath), { recursive: true });
    fs.symlinkSync(
      entry.symlinkTarget,
      entry.originalPath,
      entry.isDirectory ? (process.platform === "win32" ? "junction" : "dir") : "file",
    );
  } else {
    const qStat = fs.lstatSync(entry.quarantinePath, { throwIfNoEntry: false });
    if (!qStat) throw new PackdeckError(`Cannot restore ${entry.name}: quarantined copy is missing`);
    if (entry.isDirectory && !qStat.isDirectory()) {
      throw new PackdeckError(`Cannot restore ${entry.name}: quarantined copy is not a plain directory`);
    }
    if (!entry.isDirectory && !qStat.isFile()) {
      throw new PackdeckError(`Cannot restore ${entry.name}: quarantined copy is not a plain file`);
    }
    // Every move records a digest, so a record without one was changed since.
    if (!entry.sha256 && entry.entityKind === "command") throw new PackdeckError(`Cannot restore ${entry.name}: Packdeck's record has no SHA-256 digest to check the quarantined copy against`);
    if (entry.sha256) {
      const actual = entry.isDirectory ? hashSkill(entry.quarantinePath) : hashFile(entry.quarantinePath);
      if (actual !== entry.sha256) {
        throw new PackdeckError(`Cannot restore ${entry.name}: quarantined copy no longer matches the recorded SHA-256 digest`);
      }
    }
    fs.mkdirSync(path.dirname(entry.originalPath), { recursive: true });
    try {
      fs.renameSync(entry.quarantinePath, entry.originalPath);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "EXDEV") throw error;
      if (entry.isDirectory) {
        fs.cpSync(entry.quarantinePath, entry.originalPath, { recursive: true, verbatimSymlinks: true });
      } else {
        fs.copyFileSync(entry.quarantinePath, entry.originalPath, fs.constants.COPYFILE_EXCL);
      }
      const restoredHash = entry.isDirectory ? hashSkill(entry.originalPath) : hashFile(entry.originalPath);
      if (entry.sha256 && restoredHash !== entry.sha256) {
        if (entry.isDirectory) removeTree(entry.originalPath, true);
        else fs.rmSync(entry.originalPath, { force: true });
        throw new PackdeckError(`Restore copy verification failed for ${entry.name}; quarantined copy left intact`);
      }
      if (entry.isDirectory) removeTree(entry.quarantinePath, true);
      else fs.rmSync(entry.quarantinePath, { force: true });
    }
  }
  const remaining = loadEntityQuarantine(home).filter((item) => !(item.entityKind === entry.entityKind && item.id === entry.id));
  saveEntityQuarantine(home, remaining);
  pruneEmptyDirs(path.dirname(entry.quarantinePath), path.join(home, "disabled"));
}

export function restoreAllQuarantinedEntities(
  home: string,
  allowRoots: string[],
): { restored: EntityQuarantineEntry[]; failed: Array<{ entry: EntityQuarantineEntry; error: string }> } {
  const entries = [...loadEntityQuarantine(home)].reverse();
  const restored: EntityQuarantineEntry[] = [];
  const failed: Array<{ entry: EntityQuarantineEntry; error: string }> = [];
  for (const entry of entries) {
    try {
      restoreQuarantinedEntity(home, entry, allowRoots);
      restored.push(entry);
    } catch (error) {
      failed.push({ entry, error: error instanceof Error ? error.message : String(error) });
    }
  }
  return { restored, failed };
}

function pruneEmptyDirs(dir: string, stopAt: string): void {
  const stop = path.resolve(stopAt);
  let current = path.resolve(dir);
  while (current !== stop && current.startsWith(stop + path.sep)) {
    try {
      const info = fs.lstatSync(current);
      if (info.isSymbolicLink() || !info.isDirectory()) break;
      if (fs.readdirSync(current).length > 0) break;
      fs.rmdirSync(current);
      current = path.dirname(current);
    } catch {
      break;
    }
  }
}
