import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { loadApprovals } from "./approvals.ts";
import { BUILTIN_SOURCE } from "./builtin-packs.ts";
import { confirmImport, stageFolder, stageImport, validateImport } from "./import-draft.ts";
import { matchesRecordedSource } from "./link-source.ts";
import { treeMods } from "./mods.ts";
import type { AutomaticSafety } from "./automatic-safety.ts";
import type { NetworkOptions } from "./net-guard.ts";
import { insideSource, packDir, pathsOverlap, packFilesRoot } from "./paths.ts";
import { packParts, pluginRootOf } from "./plugin-parts.ts";
import { replacePluginPath, withPluginWrites, writeDigest, treeDigests } from "./plugin-writes.ts";
import { resolveLinks } from "./resolve-links.ts";
import { addPack, assertProfilesCompatibleWithPack, checkImportSlot, checkPackSlot, ensureHome, gitSkillTrees, loadPack, loadProfiles, loadSettings, packageRunnersAllowed, packStorage, PackdeckError, parseSource, removeTree, savePack, type WholeFolderRoots } from "./store.ts";
import type { PackRecord } from "./types.ts";
import { contentDigest, examine, reviewUpdate, spelledOnDisk, treeFiles, type UpdateReview } from "./update-review.ts";

type CheckSource = (source: string, kind: "github" | "folder" | "link") => void;

function current(home: string, id: string, roots: () => Iterable<string>, check: CheckSource) {
  if (loadSettings(home).packUpdates !== "on") throw new PackdeckError("Turn on Allow pack updates in Settings or run packdeck setting pack-updates on first", "REFUSED");
  const pack = loadPack(home, id);
  if (!pack) throw new PackdeckError("Choose a library pack added from a link or folder", "NOT_FOUND");
  if (packStorage(home, pack) !== "copy" || pack.manifestHome || pack.builtWithAi || pack.source === BUILTIN_SOURCE || pack.disabledOnSave) {
    throw new PackdeckError("Choose a library pack added from a link or folder", "REFUSED");
  }
  checkImportSlot(home, id, roots, "locked");
  checkPackSlot(home, id, false);
  const target = packDir(home, id);
  if (fs.readdirSync(target).sort().join("/") !== "files/pack.json" || !fs.lstatSync(path.join(target, "files")).isDirectory()) throw new PackdeckError(`${id} has unexpected files or folders`, "REFUSED");
  if (pack.refresh?.kind === "parser") throw new PackdeckError("Review the source parser and its destination again through Add link or folder", "REFUSED");
  const local = path.isAbsolute(pack.source);
  const staged = pack.refresh ? pack.refresh.kind === "import" : pack.libraryOnly !== undefined;
  const entry = pack.refresh?.entry;
  const source = entry === undefined ? pack.source : pack.source.slice(0, -entry.length - 1);
  check(source, local ? "folder" : staged ? "link" : "github");
  if (local) {
    if (!fs.lstatSync(source, { throwIfNoEntry: false })?.isDirectory() || pathsOverlap(source, home) || resolveLinks(source) !== source) {
      throw new PackdeckError(`Cannot read the original folder for ${id} as a plain folder outside the library`, "REFUSED");
    }
  }
  if (!local && !staged && (!pack.commit || !parseSource(source, { remoteOnly: true }).git)) throw new PackdeckError("Cannot identify the original repository", "REFUSED");
  const active = loadProfiles(home).find((profile) => profile.on && profile.members.some((member) => member.packId === id));
  if (active) throw new PackdeckError(`Turn off ${active.name} before updating ${id}`, "REFUSED");
  if (loadApprovals(home).some((approval) => approval.packId === id)) throw new PackdeckError(`Take back the yeses for ${id} before updating it`, "REFUSED");
  return { pack, target, local, staged, source, entry };
}

function selected(pack: PackRecord, root: string) {
  return pack.skills.map(({ directory, name }) => {
    if (!insideSource(directory, root)) throw new PackdeckError("A skill is outside the pack", "REFUSED");
    return { name, folder: path.relative(root, directory).split(path.sep).join("/") };
  });
}

async function fetchCopy(scratch: string, old: ReturnType<typeof current>, network?: NetworkOptions) {
  const { pack, target, staged, local, source, entry } = old;
  const skills = selected(pack, path.join(target, "files"));
  ensureHome(scratch);
  if (!staged) {
    const folders = pack.refresh?.folders ?? skills.map(({ folder }) => path.posix.relative(pack.sourceSubpath || ".", folder || ".") || ".");
    return addPack(scratch, source, folders, undefined, local ? undefined : { remoteOnly: true });
  }
  const draft = local ? stageFolder(scratch, source) : await stageImport(scratch, source, undefined, { network, entry, recorded: true });
  if (draft.kind !== "import" || draft.packId !== pack.id) throw new PackdeckError("The source no longer identifies the same pack", "CONFLICT");
  const selection = skills.map(({ name, folder }) => {
    const choice = draft.choices.find((item) => item.folder === folder && item.name === name);
    if (!choice) throw new PackdeckError(`The source no longer has ${name} in its saved folder`, "CONFLICT");
    return choice.code;
  });
  validateImport(scratch, draft.id, { selection });
  return confirmImport(scratch, draft.id, () => []);
}

// Before refresh records, direct Git additions kept the whole checkout. Rebuild its recorded revision
// independently: the saved repository's own index and ignore rules cannot vouch for local edits.
async function checkLegacyGit(old: ReturnType<typeof current>, scratch: string, network?: NetworkOptions): Promise<PackRecord | undefined> {
  const { pack, source, target } = old;
  if (!pack.commit || !/^[a-f0-9]{40}$/.test(pack.commit)) return;
  const pinned = path.join(scratch, "pinned");
  if (old.staged) {
    const match = /^(?:https:\/\/github\.com\/)?([\w.-]+\/[\w.-]+?)(?:\.git)?(?:\/.*)?$/.exec(source);
    if (!match || !pack.id.startsWith(match[1] + "/") && pack.id !== match[1]) return;
    const link = `https://github.com/${match[1]}/tree/${pack.commit}${pack.sourceSubpath ? `/${pack.sourceSubpath}` : ""}`;
    const baseline = await fetchCopy(pinned, { ...old, source: link }, network);
    if (writeDigest(path.join(target, "files")) === writeDigest(packFilesRoot(pinned, pack.id))) return baseline;
    return;
  }
  const git = parseSource(source, { remoteOnly: true }).git;
  if (!git) return;
  const baseline = addPack(pinned, source, [], { git, commit: true, branch: pack.commit, subpath: null, id: pack.id }, { remoteOnly: true });
  const contents = (root: string) => fs.readdirSync(root).filter((name) => name !== ".git").sort().map((name) => [name, writeDigest(path.join(root, name))]);
  if (JSON.stringify(contents(path.join(target, "files"))) === JSON.stringify(contents(packFilesRoot(pinned, pack.id)))) return baseline;
}

// The folders whose mods are the pack's own: from each chosen skill up to its plugin, or to the source folder when no
// manifest marks one. A pack with no skills has its source folder.
// The library home may be relative, so folders are compared as absolute paths.
function ownsMod(files: string, pack: PackRecord): (modRoot: string) => boolean {
  const root = path.resolve(files);
  const within = (folder: string, parent: string) => folder === parent || folder.startsWith(parent + path.sep);
  const top = path.join(root, pack.sourceSubpath ?? "");
  if (pack.skills.length === 0) return (modRoot) => within(path.join(root, modRoot), top);
  const folders = new Set<string>();
  for (const { directory } of pack.skills) {
    const plugin = pluginRootOf(root, directory) ?? top;
    for (let folder = path.resolve(directory); within(folder, root); folder = path.dirname(folder)) {
      folders.add(folder);
      if (folder === plugin) break;
    }
  }
  return (modRoot) => folders.has(path.join(root, modRoot));
}

// A direct checkout can use plugin files from outside its selected skill folders. Compare the files
// the engine reads for those parts and for the pack's own mods, not the rest of the checkout.
function pluginFiles(root: string, saved: PackRecord) {
  const pack = spelledOnDisk(root, saved);
  const files = new Set<string>();
  for (const group of packParts(root, pack, undefined, { allowPackageRunners: true })) {
    for (const file of group.declarations) files.add(path.join(group.root, file));
    for (const part of [...group.hooks, ...group.servers]) {
      for (const file of part.support.keys()) files.add(path.join(group.root, file));
    }
  }
  const owns = ownsMod(root, pack);
  for (const mod of treeMods(root, pack.id)) {
    if (mod.unknown || !owns(mod.root)) continue;
    files.add(path.join(root, mod.root, mod.declaredIn));
    if (!mod.problem) files.add(path.join(root, mod.root, mod.file!));
  }
  return JSON.stringify([...files].sort().map((file) => [path.relative(root, file), writeDigest(file)]));
}

function gitContentsChanged(old: ReturnType<typeof current>, beforeRoot: string, baseline: PackRecord, afterRoot: string, next: PackRecord, copiedBytesChanged: boolean): boolean {
  const before = baseline.refresh?.gitTrees ?? (old.staged ? [] : gitSkillTrees(beforeRoot, baseline) ?? []);
  const after = next.refresh?.gitTrees ?? [];
  const previous = new Map(before.map((tree) => [tree.folder, tree]));
  const treeChanged = after.some((tree) => {
    const prior = previous.get(tree.folder);
    return prior ? !prior.filtered && !tree.filtered && prior.sha !== tree.sha : !old.staged;
  });
  // The selected copy includes retained plugin files and the license, and excludes unselected nested skills.
  if (old.staged) return treeChanged || copiedBytesChanged;
  return treeChanged || pluginFiles(path.join(old.target, "files"), old.pack) !== pluginFiles(afterRoot, next);
}

export interface UpdateResult {
  id: string;
  before: string;
  after: string;
  changed: boolean;
  effects: string[];
  // Present when nothing was replaced because the files differ and the person has not yet taken this review.
  review?: UpdateReview;
  // The stamp given was for another review: the saved copy or the source changed since it was read.
  stale?: true;
}

// Files that differ are replaced only when approved names the review of exactly this saved copy and these fetched
// files; otherwise the review is returned and the library is left as it was.
export async function updatePack(home: string, id: string, locked: <T>(run: () => T) => T, roots: () => Iterable<string>, check: CheckSource, network?: NetworkOptions, folderRoots?: () => WholeFolderRoots, approved?: string, safety?: (root: string, pack: PackRecord, review: UpdateReview) => Promise<AutomaticSafety | undefined>): Promise<UpdateResult> {
  const old = locked(() => {
    const state = current(home, id, roots, check);
    const { whole: expected, below: [digest] } = treeDigests(state.target, [["files"]]);
    if (state.pack.refresh && state.pack.refresh.digest !== digest) throw new PackdeckError(`${id} was edited locally; the library copy was left alone`, "REFUSED");
    return { ...state, expected, digest };
  });
  const { target, pack, expected, digest } = old;
  const scratch = fs.mkdtempSync(path.join(home, ".update-"));
  try {
    const next = await fetchCopy(scratch, old, network);
    if (next.id !== id || !matchesRecordedSource(pack, next.source) || (next.sourceSubpath ?? "") !== (pack.sourceSubpath ?? "") ||
        (pack.branch && pack.branch !== pack.defaultBranch && next.branch !== pack.branch)) throw new PackdeckError("The source changed repository, branch or folder", "CONFLICT");
    const from = packDir(scratch, id);
    const choices = selected(next, path.join(from, "files"));
    for (const skill of selected(pack, path.join(target, "files"))) {
      if (!choices.some(({ name, folder }) => name === skill.name && folder === skill.folder)) throw new PackdeckError(`The source moved or removed ${skill.name}; the pack was left alone`, "CONFLICT");
    }
    const fresh = writeDigest(packFilesRoot(scratch, id));
    if (next.refresh?.digest !== fresh) throw new PackdeckError("The fetched copy changed before it could be saved", "CONFLICT");
    const legacy = !pack.refresh && fresh !== digest ? await checkLegacyGit(old, scratch, network) : undefined;
    if (!pack.refresh && fresh !== digest && !legacy) throw new PackdeckError(`Cannot verify the old files of ${id}; keep your edits and import it again`, "REFUSED");
    const before = pack.commit ?? digest.slice(2);
    const after = next.commit ?? fresh.slice(2);
    const beforeRoot = legacy ? packFilesRoot(path.join(scratch, "pinned"), id) : path.join(target, "files");
    const changed = !old.local && pack.commit && next.commit
      ? gitContentsChanged(old, beforeRoot, legacy ?? pack, packFilesRoot(scratch, id), next, fresh !== digest)
      : before !== after;
    const saved = changed || !pack.refresh ? after : before;
    const result: UpdateResult = { id, before, after: saved, changed, effects: [changed ? `Updated ${id} from ${before.slice(0, 12)} to ${after.slice(0, 12)}. Review changed hooks and tool servers before enabling them.` : `${id} is up to date at ${saved.slice(0, 12)}.`] };
    const replacement = { ...next, skills: next.skills.map((skill) => ({ ...skill, directory: path.join(target, path.relative(from, skill.directory)) })) };
    savePack(scratch, replacement);
    const prepared = writeDigest(from);
    let review: UpdateReview | undefined;
    if (changed || !pack.refresh) {
      const files = treeFiles(path.join(from, "files"));
      const content = contentDigest(files);
      if (content !== contentDigest(treeFiles(path.join(target, "files")))) {
        const stamp = createHash("sha256").update(JSON.stringify([id, expected, content])).digest("hex");
        if (approved !== stamp) {
          const runners = packageRunnersAllowed(home);
          review = reviewUpdate(examine(path.join(target, "files"), pack, runners), examine(path.join(from, "files"), next, runners), stamp, { from: pack.commit, to: next.commit });
        }
      }
    }
    if (review && safety) {
      const checked = await safety(path.join(from, "files"), next, review);
      if (checked) review.automaticSafety = checked;
    }
    return locked(() => {
      current(home, id, roots, check);
      if (writeDigest(target) !== expected) throw new PackdeckError(`${id} changed during the update; try again`, "CONFLICT");
      if (review) {
        assertProfilesCompatibleWithPack(home, next, folderRoots?.());
        return { ...result, effects: ["Nothing was replaced. Read the changes, then update."], review, ...(approved ? { stale: true as const } : {}) };
      }
      if (changed || !pack.refresh) {
        assertProfilesCompatibleWithPack(home, next, folderRoots?.());
        // Old Git metadata was never fingerprinted. Keep it with the original checkout rather than discarding it.
        const retain = !pack.refresh && !old.staged && pack.commit ? path.join(home, "backups", `pack-${randomUUID()}`) : undefined;
        withPluginWrites(home, () => replacePluginPath(target, from, { expected, retain }), [[from, prepared]]);
        if (retain) result.effects.push(`Kept the original checkout in ${retain}`);
      }
      return result;
    });
  } finally {
    removeTree(scratch, true);
  }
}
