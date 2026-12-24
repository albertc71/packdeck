import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { activeLinkTargets, liesInside } from "./harness-state.ts";
import { insideRoot, installedAgentPlace, installedCommandPlace, missingPlainly, readPlain, routeLeaf, skillRootMeta } from "./paths.ts";
import { eachEntry, SOURCE_LIMITS } from "./plugin-parts.ts";
import { checkWriteRoute, ensurePluginDirectory, pluginWriteActive, replacePluginPath, writeDigest } from "./plugin-writes.ts";
import { removeTree } from "./remove-tree.ts";
import { isGone, linkedInsideDetail, listSkillFiles, SKIP, unopenedInsideDetail, unreadableDetail } from "./skills.ts";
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

  const quarantinePath = path.join(home, "disabled", rootId, rel);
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

// hashSkill's digest for a profile's write, which every switch makes beside all the other profiles. No more of the folder
// is read than of a pack, each file a piece at a time, and this throws where hashSkill passes over a folder it cannot
// open, since a move may have recorded the digest without it. known gives a file's bytes as already read, so the digest is
// over those very bytes.
function hashWholeSkill(directory: string, known: { file: string; bytes: Buffer }): string {
  const left = { ...SOURCE_LIMITS };
  const spend = (of: keyof typeof left, amount: number) => {
    left[of] -= amount;
    if (left[of] < 0) throw new PackdeckError(`over the limit of ${SOURCE_LIMITS.files} files and folders and ${SOURCE_LIMITS.bytes / 1024 / 1024} MB for one folder`);
  };
  const files: string[] = [];
  const folders = [""];
  const chunk = Buffer.allocUnsafe(64 * 1024);
  let at = directory;
  try {
    for (const folder of folders) {
      at = path.join(directory, folder);
      eachEntry(at, (entry) => {
        spend("files", 1);
        if (SKIP.has(entry.name)) return true;
        if (entry.isDirectory()) folders.push(`${folder}${entry.name}/`);
        else if (entry.isFile()) files.push(folder + entry.name);
        return true;
      });
    }
    const lines = files.sort().map((name) => {
      const hash = createHash("sha256");
      at = path.join(directory, name);
      if (name === known.file) {
        spend("bytes", known.bytes.length);
        hash.update(known.bytes);
      } else {
        const seen = routeLeaf(at, directory);
        if (!seen) throw new PackdeckError("changed while being read");
        let rest = Number(seen.size);
        spend("bytes", rest);
        // Only as much as was counted: readPlain refuses a file that grew, but not before the read is over.
        readPlain(at, directory, seen, (fd) => {
          for (let count; (count = fs.readSync(fd, chunk, 0, Math.min(chunk.length, rest), null)) > 0; rest -= count) hash.update(chunk.subarray(0, count));
        });
      }
      return `${hash.digest("hex")}  ${name}`;
    });
    return createHash("sha256").update(lines.join("\n")).digest("hex");
  } catch (error) {
    // Node's own message for a folder it cannot open leaves out which one.
    throw new PackdeckError(`${at}: ${(error as NodeJS.ErrnoException).code ?? (error as Error).message}`, { cause: error });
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
// with notMoved, which says why bytes read from it are not the ones Packdeck moved, since Restore puts back nothing else.
// unread is the one in its agent's folder that Packdeck could not look at, such as in a folder that cannot be entered, with
// the error, and off how the notice about it starts when the file is switched off or Packdeck cannot tell. why says what to
// tell the person when there is none of these, and maybeOff that the file is switched off or that Packdeck cannot tell.
export function profileOwnFile(kind: "agent" | "command", home: string, homes: Homes, packId: string, relativePath: string, allowRoots?: string[]): { file: string; root: string; notMoved?: (bytes: Buffer) => string | undefined } | { why: string; maybeOff?: true } | { unread: Map<string, unknown>; off: string } {
  const place = (kind === "agent" ? installedAgentPlace : installedCommandPlace)(homes, packId, relativePath, allowRoots);
  const refused = { why: PATH_REFUSED[kind] };
  if (!place) return refused;
  let blocked: unknown = null;
  if (routeLeaf(place.file, place.root, undefined, (error) => { if (!isGone(error)) blocked = error; })?.isFile()) return place;
  const unread = blocked ? new Map([[place.file, blocked]]) : null;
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
  const { isDirectory, sha256 } = entry;
  // Worked out again and not taken from the record, which an edit could point at another file and which may spell home in
  // another way than Restore does.
  const file = movedPlace(home, kind, packId.slice("installed:".length), path.relative(place.root, place.file));
  const root = path.join(home, "disabled");
  if (!file || !routeLeaf(file, root)?.isFile()) return { why: `it is switched off, and Packdeck has no plain copy of its file at ${file}`, maybeOff: true };
  const folder = path.dirname(file);
  const notMoved = (bytes: Buffer): string | undefined => {
    let found: string;
    try {
      found = isDirectory ? hashWholeSkill(folder, { file: path.basename(file), bytes }) : createHash("sha256").update(bytes).digest("hex");
    } catch (error) {
      return `Packdeck could not check its folder at ${folder} against its record of what it moved (${error instanceof Error ? error.message : String(error)})`;
    }
    return found === sha256 ? undefined : `its ${isDirectory ? `folder at ${folder}` : `file at ${file}`} does not match Packdeck's record of what it moved`;
  };
  return { file, root, notMoved };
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
      if (fs.readdirSync(current).length > 0) break;
      fs.rmdirSync(current);
      current = path.dirname(current);
    } catch {
      break;
    }
  }
}
