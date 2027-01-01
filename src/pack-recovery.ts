import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { marketplaceRepository, matchesRecordedSource, matchGithubSource, parseLink } from "./link-source.ts";
import { insideSource, packDir, packFilesRoot, readPlain, routeLeaf, sameFolderSpelledPlainly } from "./paths.ts";
import { packParts } from "./plugin-parts.ts";
import { pluginWriteActive, replacePluginPath, watchPluginCopy, withPluginWrites, writeDigest, writeNode } from "./plugin-writes.ts";
import { isGone } from "./skills.ts";
import { cliCodeOf } from "./errors.ts";
import { checkLibrary, checkPackFolder, checkPackSlot, loadPacks, packStorage, PackdeckError } from "./store.ts";
import type { GitRefKind, PackRecord } from "./types.ts";

// Recovery-only module for library packs whose pack.json remains after their files folder disappeared.
// Ordinary fresh saves, pack updates, and plugin Undo keep their own code paths untouched.

const BUILTIN_SOURCE = "built into Packdeck";
const EMPTY_DIR_DIGEST = `d:${createHash("sha256").digest("hex")}`;
const HEX_SHA = /^[0-9a-f]{7,40}$/i;

export type CopyFilesState =
  | { kind: "present" }
  | { kind: "gone" }
  | { kind: "partial"; missing: string[] }
  | { kind: "unexpected" }
  | { kind: "invalid"; reason: string }
  | { kind: "unreadable"; code: string };

export interface PackSlotBinding {
  expected: string;
  expectedNode: string | null;
  record: PackRecord;
}

export type RecoverySource =
  | { kind: "folder"; route: "add" | "import"; source: string }
  | {
      kind: "git";
      route: "add" | "import";
      source: string;
      remote: string;
      subpath: string;
      label: string | null;
      refKind: GitRefKind;
      refAmbiguous?: boolean;
      commit?: string | null;
      entry?: string;
      parser: boolean;
      skillFilter?: boolean;
    }
  | {
      kind: "link";
      route: "import";
      source: string;
      entry?: string;
      parser: boolean;
    };

function packHadFiles(existing: PackRecord): boolean {
  if (existing.skills.length > 0) return true;
  return existing.refresh?.digest !== undefined && existing.refresh.digest !== EMPTY_DIR_DIGEST;
}

// Uses lstat only so links inside files/ are never followed.
function scanEmptyTree(dir: string): "empty" | "has-files" | "link" | "other" | { unreadable: string } {
  let entries: string[];
  try {
    entries = fs.readdirSync(dir);
  } catch (error) {
    return { unreadable: (error as NodeJS.ErrnoException).code ?? "ERR" };
  }
  for (const name of entries) {
    const child = path.join(dir, name);
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(child);
    } catch (error) {
      return { unreadable: (error as NodeJS.ErrnoException).code ?? "ERR" };
    }
    if (stat.isSymbolicLink()) return "link";
    if (stat.isFile()) return "has-files";
    if (!stat.isDirectory()) return "other";
    const below = scanEmptyTree(child);
    if (below !== "empty") return below;
  }
  return "empty";
}

// Distinguishes a pack whose files folder is wholly gone (missing or holding only empty directories) from
// a pack with partial loss, unexpected entries beside pack.json, or a link/non-file/unreadable entry at the
// pack folder, files folder, or a recorded skill's SKILL.md path.
export function inspectCopyFiles(home: string, existing: PackRecord): CopyFilesState {
  checkLibrary(home);
  checkPackFolder(home, existing.id);
  const dir = packDir(home, existing.id);
  let top: string[];
  try {
    top = fs.readdirSync(dir);
  } catch (error) {
    return { kind: "unreadable", code: (error as NodeJS.ErrnoException).code ?? "ERR" };
  }
  const files = packFilesRoot(home, existing.id);
  let stat: fs.Stats | undefined;
  try {
    stat = fs.lstatSync(files, { throwIfNoEntry: false });
  } catch (error) {
    return { kind: "unreadable", code: (error as NodeJS.ErrnoException).code ?? "ERR" };
  }
  const extra = top.some((name) => name !== "pack.json" && name !== "files");
  if (!stat) return extra ? { kind: "unexpected" } : { kind: "gone" };
  if (stat.isSymbolicLink()) return { kind: "invalid", reason: `${existing.id} is not a plain pack folder` };
  if (!stat.isDirectory()) return { kind: "invalid", reason: `${existing.id} has a file where its files folder belongs; Packdeck did not replace it` };
  const tree = scanEmptyTree(files);
  if (typeof tree === "object") return { kind: "unreadable", code: tree.unreadable };
  if (tree === "empty") {
    if (!packHadFiles(existing)) return { kind: "present" };
    return extra ? { kind: "unexpected" } : { kind: "gone" };
  }
  const missing: string[] = [];
  for (const skill of existing.skills) {
    const file = path.join(skill.directory, "SKILL.md");
    let routeError: unknown;
    // routeLeaf walks with lstat only inside files/, refusing links or paths outside the pack before opening anything,
    // and readPlain opens with O_NOFOLLOW|O_NONBLOCK so a special file (such as a FIFO) cannot hang the check.
    const leaf = routeLeaf(file, files, undefined, (error) => { routeError = error; });
    if (!leaf) {
      if (routeError !== undefined) {
        if (isGone(routeError)) {
          if (!missing.includes(skill.name)) missing.push(skill.name);
          continue;
        }
        return { kind: "unreadable", code: (routeError as NodeJS.ErrnoException).code ?? "ERR" };
      }
      return { kind: "invalid", reason: `${existing.id} is not a plain pack folder` };
    }
    if (!leaf.isFile()) {
      return { kind: "invalid", reason: `${existing.id} has a non-file entry at ${skill.name}/SKILL.md; Packdeck did not replace it` };
    }
    try {
      readPlain(file, files, leaf, () => undefined);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code) {
        if (isGone(error)) {
          if (!missing.includes(skill.name)) missing.push(skill.name);
          continue;
        }
        return { kind: "unreadable", code };
      }
      return { kind: "invalid", reason: `${existing.id} is not a plain pack folder` };
    }
  }
  if (missing.length > 0) return { kind: "partial", missing };
  return { kind: "present" };
}

export function copyFilesProblem(id: string, state: Exclude<CopyFilesState, { kind: "present" | "gone" }>): PackdeckError {
  if (state.kind === "invalid") return new PackdeckError(state.reason, "REFUSED");
  if (state.kind === "unreadable") return new PackdeckError(`Packdeck could not read ${id}'s files folder (${state.code}); it left the library copy alone`, "RUNTIME_ERROR");
  if (state.kind === "unexpected") return new PackdeckError(`${id}'s files are gone, but its library folder holds unexpected entries beside pack.json; Packdeck did not replace it`, "REFUSED");
  return new PackdeckError(`${id} is missing files for ${state.missing.join(", ")} in the library, while other files remain in its files folder; Packdeck did not overwrite them`, "REFUSED");
}

// Compares a recorded canonical folder path against an incoming canonical folder without blind whole-path
// case folding (Windows directories under a case-sensitive parent stay distinct) and without following a
// symlink that later replaced either the recorded folder or any of its parent folders.
export function sameFolderIdentity(recorded: string, incoming: string): boolean {
  if (recorded === incoming) return true;
  if (process.platform === "win32") {
    const recRoot = path.parse(recorded).root;
    const incRoot = path.parse(incoming).root;
    if (recRoot.toLowerCase() === incRoot.toLowerCase() && recorded.slice(recRoot.length) === incoming.slice(incRoot.length)) {
      return true;
    }
  }
  return sameFolderSpelledPlainly(incoming, recorded) && sameFolderSpelledPlainly(recorded, incoming);
}

export function sameLocalSource(existing: PackRecord, localFolder: string): boolean {
  if (!path.isAbsolute(existing.source) || existing.commit !== null || existing.builtWithAi || existing.manifestHome || existing.refresh?.kind === "parser" || existing.refresh?.entry !== undefined) {
    return false;
  }
  let incoming: string;
  try {
    incoming = fs.realpathSync.native(localFolder);
  } catch {
    return false;
  }
  return sameFolderIdentity(path.resolve(existing.source), incoming);
}

// Finds an existing local copy pack matching an incoming folder by canonical identity, by its recorded path
// (so a redirected recorded folder still binds to that slot and is refused), or by a symlink alias whose
// basename matches a lost copy pack.
export function findMatchingLocalCopyPack(home: string, packs: PackRecord[], rawResolved: string, canonical: string): PackRecord | undefined {
  return packs.find((pack) => packStorage(home, pack) === "copy" && sameLocalSource(pack, canonical))
    ?? packs.find((pack) => packStorage(home, pack) === "copy" && path.isAbsolute(pack.source) && sameFolderIdentity(path.resolve(pack.source), rawResolved))
    ?? (sameFolderIdentity(rawResolved, canonical)
      ? undefined
      : packs.find((pack) => packStorage(home, pack) === "copy" && pack.id === path.basename(rawResolved) && inspectCopyFiles(home, pack).kind !== "present"));
}

export function isReviewedImport(existing: PackRecord): boolean {
  if (existing.refresh) return existing.refresh.kind === "import" || existing.refresh.kind === "parser" || existing.refresh.entry !== undefined;
  return existing.libraryOnly !== undefined;
}

export function existingGitRemote(source: string): { remote: string; hasSkillFilter: boolean } | null {
  try {
    const parsed = parseLink(source);
    if (parsed.kind === "git") return { remote: parsed.remote, hasSkillFilter: Boolean(parsed.skill || parsed.at) };
    if (parsed.kind === "marketplace") {
      const repo = marketplaceRepository(parsed.url, "");
      if (repo) return { remote: repo.remote, hasSkillFilter: false };
    }
  } catch {}
  const trimmed = source.trim().replace(/[?#].*$/, "").replace(/\/+$/, "").replace(/\.git$/, "");
  const github = matchGithubSource(trimmed);
  if (github) return { remote: `https://github.com/${github.owner}/${github.repo}.git`, hasSkillFilter: /#@/.test(source) };
  if (/^[^/\\]+\/[^/\\]+$/.test(trimmed)) return { remote: `https://github.com/${trimmed}.git`, hasSkillFilter: /#@/.test(source) };
  return null;
}

function sameGitRemote(a: string, b: string): boolean {
  return /^https:\/\/github\.com\//i.test(a) && /^https:\/\/github\.com\//i.test(b)
    ? a.toLowerCase() === b.toLowerCase()
    : a === b;
}

function isCommitPinned(existing: PackRecord): boolean {
  if (existing.refKind === "commit") return true;
  if (existing.refKind === "branch" || existing.refKind === "tag") return false;
  if (!existing.branch) return Boolean(existing.commit);
  return Boolean(existing.commit && HEX_SHA.test(existing.branch) && existing.commit.toLowerCase().startsWith(existing.branch.toLowerCase()));
}

function describeRecordedGitRef(existing: PackRecord): string {
  if (isCommitPinned(existing)) return `commit ${existing.commit ?? existing.branch ?? "unknown"}`;
  if (existing.refKind === "tag") return `tag ${existing.branch ?? "unknown"}`;
  if (existing.refKind === "branch") return `branch ${existing.branch ?? "unknown"}`;
  return existing.branch ? `branch ${existing.branch}` : `commit ${existing.commit ?? "unknown"}`;
}

function describeIncomingGitRef(refKind: GitRefKind, label: string | null, commit?: string | null): string {
  if (refKind === "commit") return `commit ${commit ?? label ?? "unknown"}`;
  if (refKind === "tag") return `tag ${label ?? "unknown"}`;
  return label ? `branch ${label}` : "the default branch";
}

function gitRefMismatch(existing: PackRecord, source: string, incomingDesc: string): PackdeckError {
  return new PackdeckError(`${existing.id} is already in the library from ${existing.source} (${describeRecordedGitRef(existing)}), and its files are gone; ${source} resolves to ${incomingDesc}, so Packdeck did not replace it`, "CONFLICT");
}

function checkGitRefMatch(
  existing: PackRecord,
  source: string,
  incoming: { label: string | null; refKind: GitRefKind; refAmbiguous?: boolean; commit?: string | null },
): void {
  const incomingDesc = describeIncomingGitRef(incoming.refKind, incoming.label, incoming.commit);
  if (isCommitPinned(existing)) {
    if (incoming.refKind !== "commit") throw gitRefMismatch(existing, source, incomingDesc);
    const wanted = existing.commit?.toLowerCase();
    const gotCommit = incoming.commit?.toLowerCase();
    const gotLabel = incoming.label?.toLowerCase();
    if (wanted && gotCommit) {
      if (gotCommit !== wanted) throw gitRefMismatch(existing, source, incomingDesc);
      return;
    }
    if (wanted && gotLabel && HEX_SHA.test(gotLabel) && wanted.startsWith(gotLabel)) return;
    if (existing.branch && gotLabel && gotLabel === existing.branch.toLowerCase()) return;
    throw gitRefMismatch(existing, source, incomingDesc);
  }
  if (incoming.refKind === "commit") throw gitRefMismatch(existing, source, incomingDesc);
  if (existing.refKind === "branch" || existing.refKind === "tag") {
    if (incoming.refKind !== existing.refKind) throw gitRefMismatch(existing, source, incomingDesc);
  } else if (incoming.refAmbiguous) {
    const shared = incoming.label ?? existing.branch ?? "that ref";
    throw new PackdeckError(`${existing.id} is already in the library from ${existing.source} (${existing.branch ?? "unknown"}), and its files are gone; the remote has both a branch and a tag named ${shared} and the saved record does not say which one it used, so Packdeck did not replace it`, "CONFLICT");
  }
  if (incoming.label !== null) {
    if (incoming.label !== existing.branch) throw gitRefMismatch(existing, source, incomingDesc);
    return;
  }
  if (existing.branch !== existing.defaultBranch) throw gitRefMismatch(existing, source, incomingDesc);
}

// Verifies that the actually fetched Git revision (after clone or fetch) matches the recorded branch,
// tag, or commit, and catches moved default branches and ambiguous legacy records.
export function assertRecoveredGitRef(
  existing: PackRecord,
  source: string,
  fetched: { branch: string | null; commit: string | null; refKind: GitRefKind; refAmbiguous?: boolean },
): void {
  checkGitRefMatch(existing, source, {
    label: fetched.branch,
    refKind: fetched.refKind,
    refAmbiguous: fetched.refAmbiguous,
    commit: fetched.commit,
  });
}

// Single recovery-eligibility and source-identity check shared by CLI add, Add link or folder (folders,
// Git repositories, archives, direct skill files, well-known indexes, marketplace entries and source
// parsers), and validation/confirmation of recovery drafts.
export function assertCanRecoverPack(existing: PackRecord, target: RecoverySource): void {
  if (existing.builtWithAi) {
    throw new PackdeckError(`${existing.id} was built with AI and its files are gone; Packdeck cannot put them back from ${target.source}`, "REFUSED");
  }
  if (existing.source === BUILTIN_SOURCE) {
    throw new PackdeckError(`${existing.id} is a built-in pack and its files are gone; run packdeck add ${existing.id} to put them back`, "REFUSED");
  }
  if (existing.manifestHome) {
    throw new PackdeckError(`${existing.id} is already in the library from ${existing.source}, and its files are gone; Packdeck did not replace it from a different source`, "CONFLICT");
  }
  if (target.kind === "folder") {
    if (!sameLocalSource(existing, target.source)) {
      throw new PackdeckError(`${existing.id} is already in the library from ${existing.source}, and its files are gone; Packdeck did not replace it from a different source`, "CONFLICT");
    }
    if (target.route === "add" && isReviewedImport(existing)) {
      throw new PackdeckError(`${existing.id} was added through Add link or folder from ${existing.source}, and its files are gone; add it again from that same source through Add link or folder`, "REFUSED");
    }
    return;
  }
  const exactSource = matchesRecordedSource(existing, target.source);
  if (target.kind === "link") {
    if (target.parser !== (existing.refresh?.kind === "parser") || (target.entry ?? undefined) !== (existing.refresh?.entry ?? undefined) || !exactSource) {
      throw new PackdeckError(`${existing.id} is already in the library from ${existing.source}, and its files are gone; Packdeck did not replace it from a different source`, "CONFLICT");
    }
    return;
  }
  const prev = existingGitRemote(existing.source);
  const sameRepo = Boolean(prev && sameGitRemote(prev.remote, target.remote));
  if (target.route === "add" && (exactSource || sameRepo) && isReviewedImport(existing)) {
    throw new PackdeckError(`${existing.id} was added through Add link or folder from ${existing.source}, and its files are gone; add it again from that same source through Add link or folder`, "REFUSED");
  }
  if (target.parser !== (existing.refresh?.kind === "parser") || (target.entry ?? undefined) !== (existing.refresh?.entry ?? undefined)) {
    throw new PackdeckError(`${existing.id} is already in the library from ${existing.source}, and its files are gone; Packdeck did not replace it from a different source`, "CONFLICT");
  }
  if (!exactSource) {
    if (target.parser || target.skillFilter || !sameRepo || /#@/.test(existing.source) || /^https?:\/\/(?:www\.)?skills\.sh\//i.test(existing.source)) {
      throw new PackdeckError(`${existing.id} is already in the library from ${existing.source}, and its files are gone; Packdeck did not replace it from a different source`, "CONFLICT");
    }
    if (prev?.hasSkillFilter) {
      const suffix = existing.source.trim().slice(existing.source.trim().lastIndexOf("@") + 1).replace(/^refs\/(?:heads|tags)\//, "");
      if (suffix !== existing.branch && suffix !== existing.commit) {
        throw new PackdeckError(`${existing.id} is already in the library from ${existing.source}, and its files are gone; Packdeck did not replace it from a different source`, "CONFLICT");
      }
    }
  }
  if (existing.sourceSubpath !== undefined && existing.sourceSubpath !== target.subpath) {
    throw new PackdeckError(`${existing.id} is already in the library from ${existing.source}, and its files are gone; Packdeck did not replace it from a different source`, "CONFLICT");
  }
  checkGitRefMatch(existing, target.source, target);
}

// Checks whether an existing pack at packId is eligible for lost-files recovery from target. Returns null
// for a fresh slot, throws "pack already exists" for an intact or non-copy pack, throws copyFilesProblem
// for partial/invalid/unreadable/unexpected states, and throws a plain source mismatch if target differs.
export function checkRecoveryCandidate(home: string, packId: string, target: RecoverySource): PackRecord | null {
  const existing = loadPacks(home).find((pack) => pack.id === packId);
  if (!existing) return null;
  if (packStorage(home, existing) !== "copy") throw new PackdeckError("pack already exists", "CONFLICT");
  const state = inspectCopyFiles(home, existing);
  if (state.kind === "present") throw new PackdeckError("pack already exists", "CONFLICT");
  if (state.kind !== "gone") throw copyFilesProblem(existing.id, state);
  assertCanRecoverPack(existing, target);
  return existing;
}

export function skillRelFolder(root: string, directory: string): string | null {
  if (!insideSource(directory, root)) return null;
  return path.relative(root, directory).split(path.sep).join("/");
}

export function assertRestoredSkills(
  home: string,
  existing: PackRecord,
  candidateSkills: ReadonlyArray<{ name: string; folder: string }>,
  candidateFilesDir?: string,
  sourceChoices?: ReadonlyArray<{ name: string; folder: string }>,
): void {
  const existingFiles = packFilesRoot(home, existing.id);
  if (existing.skills.length === 0) {
    if (candidateFilesDir !== undefined && packHadFiles(existing)) {
      const tree = scanEmptyTree(candidateFilesDir);
      if (typeof tree === "object") {
        throw new PackdeckError(`Packdeck could not read ${existing.id}'s source files (${tree.unreadable}); it left the library copy alone`);
      }
      if (tree !== "has-files") {
        throw new PackdeckError(`${existing.id} cannot be restored because the source has no files to put back; Packdeck left the library copy alone`, "REFUSED");
      }
      const exactMatch = existing.refresh?.digest !== undefined && writeDigest(candidateFilesDir) === existing.refresh.digest;
      if (!exactMatch) {
        const parts = packParts(candidateFilesDir, { ...existing, skills: [] }, undefined, { allowPackageRunners: true });
        const hasPayload = parts.some((group) => group.commands.length > 0 || group.agents.length > 0 || group.hooks.length > 0 || group.servers.length > 0);
        if (!hasPayload) {
          throw new PackdeckError(`${existing.id} cannot be restored because the source no longer holds any verifiable commands, subagents, hooks or tool servers; Packdeck left the library copy alone`, "REFUSED");
        }
      }
    }
    return;
  }
  const have = new Set(candidateSkills.map((skill) => `${skill.name}\0${skill.folder}`));
  const sourceHas = sourceChoices ? new Set(sourceChoices.map((choice) => `${choice.name}\0${choice.folder}`)) : null;
  const unselected: string[] = [];
  const missing: string[] = [];
  for (const skill of existing.skills) {
    const rel = skillRelFolder(existingFiles, skill.directory);
    if (rel === null) {
      throw new PackdeckError(`${existing.id} records a skill path outside its files folder; Packdeck left the library copy alone`, "REFUSED");
    }
    const key = `${skill.name}\0${rel}`;
    if (have.has(key)) continue;
    if (sourceHas?.has(key)) {
      if (!unselected.includes(skill.name)) unselected.push(skill.name);
    } else if (!missing.includes(skill.name)) {
      missing.push(skill.name);
    }
  }
  if (missing.length > 0) {
    throw new PackdeckError(`${existing.id} cannot be restored because the source no longer has ${missing.join(", ")} in its recorded folder; Packdeck left the library copy alone`, "REFUSED");
  }
  if (unselected.length > 0) {
    throw new PackdeckError(`cannot restore ${existing.id} without its recorded skill${unselected.length === 1 ? "" : "s"} ${unselected.join(", ")}; select ${unselected.length === 1 ? "it" : "them"} or remove ${existing.id} first`, "REFUSED");
  }
}

// Captures the slot digest and inode around reading pack.json and verifying that its files are gone,
// binding the restore decision and final journaled swap to the exact inspected record and slot state.
export function bindLostCopySlot(home: string, existing: PackRecord): PackSlotBinding {
  checkLibrary(home);
  checkPackFolder(home, existing.id);
  const target = packDir(home, existing.id);
  const expected = writeDigest(target);
  const expectedNode = writeNode(target);
  const recordFile = path.join(target, "pack.json");
  const leaf = routeLeaf(recordFile, target);
  if (!leaf || !leaf.isFile()) throw new PackdeckError(`${existing.id} is not a plain pack folder`, "REFUSED");
  const checked = JSON.parse(readPlain(recordFile, target, leaf, (fd) => fs.readFileSync(fd, "utf8"))) as PackRecord;
  if (JSON.stringify(checked) !== JSON.stringify(existing)) {
    throw new PackdeckError(`${existing.id} changed before Packdeck could restore it; try again`, "CONFLICT");
  }
  const state = inspectCopyFiles(home, checked);
  if (state.kind !== "gone") {
    throw state.kind === "present" ? new PackdeckError(`${existing.id} already exists`, "CONFLICT") : copyFilesProblem(existing.id, state);
  }
  if (writeDigest(target) !== expected || writeNode(target) !== expectedNode) {
    throw new PackdeckError(`${existing.id} changed while Packdeck checked it; try again`, "CONFLICT");
  }
  return { expected, expectedNode, record: checked };
}

// Re-inspects the pack slot before swapping stagedDir into the library through the plugin-write journal,
// checking the bound digest and inode before parking and checking that the vacated slot remains plain and
// absent after parking.
export function commitRecoveredPack(
  home: string,
  id: string,
  stagedDir: string,
  binding: PackSlotBinding,
  beforeSwap?: () => void,
): void {
  const latest = loadPacks(home).find((item) => item.id === id);
  if (!latest) throw new PackdeckError(`${id} changed while staging; try again`, "CONFLICT");
  const again = inspectCopyFiles(home, latest);
  if (again.kind !== "gone") {
    throw again.kind === "present" ? new PackdeckError(`${id} already exists`, "CONFLICT") : copyFilesProblem(id, again);
  }
  beforeSwap?.();
  const target = packDir(home, id);
  checkPackSlot(home, id);
  if (writeDigest(target) !== binding.expected || writeNode(target) !== binding.expectedNode) {
    throw new PackdeckError(`${id} changed while staging; try again`, "CONFLICT");
  }
  const prepared = writeDigest(stagedDir);
  const swap = () => replacePluginPath(target, stagedDir, {
    expected: binding.expected,
    expectedNode: binding.expectedNode,
    confirm: () => checkPackSlot(home, id),
    afterPark: () => {
      checkPackSlot(home, id);
      if (fs.lstatSync(target, { throwIfNoEntry: false }) !== undefined) {
        throw new PackdeckError(`${id} changed while Packdeck replaced it`, "CONFLICT");
      }
    },
  });
  try {
    if (pluginWriteActive()) {
      watchPluginCopy(stagedDir, prepared);
      swap();
    } else {
      withPluginWrites(home, swap, [[stagedDir, prepared]]);
    }
  } catch (error) {
    if (error instanceof PackdeckError) throw error;
    throw new PackdeckError(error instanceof Error ? error.message : String(error), { cause: error, code: cliCodeOf(error) });
  }
}
