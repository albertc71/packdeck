import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { loadApprovals } from "./approvals.ts";
import { BUILTIN_SOURCE } from "./builtin-packs.ts";
import { confirmImport, stageFolder, stageImport, validateImport } from "./import-draft.ts";
import type { NetworkOptions } from "./net-guard.ts";
import { insideSource, packDir, pathsOverlap, packFilesRoot } from "./paths.ts";
import { replacePluginPath, withPluginWrites, writeDigest, treeDigests } from "./plugin-writes.ts";
import { addPack, assertProfilesCompatibleWithPack, checkImportSlot, commandLimit, checkPackSlot, ensureHome, loadPack, loadPacks, loadProfiles, loadSettings, packStorage, PackdeckError, parseSource, removeTree, savePack } from "./store.ts";
import type { PackRecord } from "./types.ts";

type CheckSource = (source: string, kind: "github" | "folder" | "link") => void;

function current(home: string, id: string, roots: () => Iterable<string>, check: CheckSource) {
  if (loadSettings(home).packUpdates !== "on") throw new PackdeckError("Turn on Allow pack updates in Settings or run packdeck setting pack-updates on first");
  const pack = loadPack(home, id);
  if (!pack || packStorage(home, pack) !== "copy" || pack.manifestHome || pack.builtWithAi || pack.source === BUILTIN_SOURCE || pack.disabledOnSave) {
    throw new PackdeckError("Choose a library pack added from a link or folder");
  }
  checkImportSlot(home, id, roots, "locked");
  checkPackSlot(home, id, false);
  const target = packDir(home, id);
  if (fs.readdirSync(target).sort().join("/") !== "files/pack.json" || !fs.lstatSync(path.join(target, "files")).isDirectory()) throw new PackdeckError(`${id} has unexpected files or folders`);
  if (pack.refresh?.kind === "parser") throw new PackdeckError("Review the source parser and its destination again through Add link or folder");
  const local = path.isAbsolute(pack.source);
  const staged = pack.refresh ? pack.refresh.kind === "import" : pack.libraryOnly !== undefined;
  const entry = pack.refresh?.entry;
  const source = entry === undefined ? pack.source : pack.source.slice(0, -entry.length - 1);
  check(source, local ? "folder" : staged ? "link" : "github");
  if (local) {
    if (!fs.lstatSync(source, { throwIfNoEntry: false })?.isDirectory() || pathsOverlap(source, home) || fs.realpathSync(source) !== source) {
      throw new PackdeckError(`Cannot read the original folder for ${id} as a plain folder outside the library`);
    }
  }
  if (!local && !staged && (!pack.commit || !parseSource(source).git)) throw new PackdeckError("Cannot identify the original repository");
  const active = loadProfiles(home).find((profile) => profile.on && profile.members.some((member) => member.packId === id));
  if (active) throw new PackdeckError(`Turn off ${active.name} before updating ${id}`);
  if (loadApprovals(home).some((approval) => approval.packId === id)) throw new PackdeckError(`Take back the yeses for ${id} before updating it`);
  return { pack, target, local, staged, source, entry };
}

function selected(pack: PackRecord, root: string) {
  return pack.skills.map(({ directory, name }) => {
    if (!insideSource(directory, root)) throw new PackdeckError("A skill is outside the pack");
    return { name, folder: path.relative(root, directory).split(path.sep).join("/") };
  });
}

// A monorepo's HEAD moves whenever any folder in it does. The Git tree id of a folder moves only when something
// inside that folder does, so it is what says whether a chosen skill changed. Null means Git cannot answer, and
// the caller falls back to the commit.
function subtrees(checkout: string, commit: string, folders: string[]): string[] | null {
  try {
    return folders.map((folder) => execFileSync("git", ["rev-parse", "--verify", `${commit}:${folder}`], {
      ...commandLimit(), cwd: checkout, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"],
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never" },
    }).trim()).map((id) => /^[0-9a-f]{40,64}$/.test(id) ? id : "");
  } catch {
    return null;
  }
}

async function fetchCopy(scratch: string, old: ReturnType<typeof current>, network?: NetworkOptions) {
  const { pack, target, staged, local, source, entry } = old;
  const skills = selected(pack, path.join(target, "files"));
  ensureHome(scratch);
  if (!staged) {
    const folders = pack.refresh?.folders ?? skills.map(({ folder }) => path.posix.relative(pack.sourceSubpath || ".", folder || ".") || ".");
    return addPack(scratch, source, folders);
  }
  const draft = local ? stageFolder(scratch, source) : await stageImport(scratch, source, undefined, { network, entry });
  if (draft.kind !== "import" || draft.packId !== pack.id) throw new PackdeckError("The source no longer identifies the same pack");
  const selection = skills.map(({ name, folder }) => {
    const choice = draft.choices.find((item) => item.folder === folder && item.name === name);
    if (!choice) throw new PackdeckError(`The source no longer has ${name} in its saved folder`);
    return choice.code;
  });
  validateImport(scratch, draft.id, { selection });
  return confirmImport(scratch, draft.id, () => []);
}

// Before refresh records, direct Git additions kept the whole checkout. Rebuild its recorded revision
// independently: the saved repository's own index and ignore rules cannot vouch for local edits.
async function checkLegacyGit(old: ReturnType<typeof current>, scratch: string, network?: NetworkOptions) {
  const { pack, source, target } = old;
  if (!pack.commit || !/^[a-f0-9]{40}$/.test(pack.commit)) return false;
  const pinned = path.join(scratch, "pinned");
  if (old.staged) {
    const match = /^(?:https:\/\/github\.com\/)?([\w.-]+\/[\w.-]+?)(?:\.git)?(?:\/.*)?$/.exec(source);
    if (!match || !pack.id.startsWith(match[1] + "/") && pack.id !== match[1]) return false;
    const link = `https://github.com/${match[1]}/tree/${pack.commit}${pack.sourceSubpath ? `/${pack.sourceSubpath}` : ""}`;
    await fetchCopy(pinned, { ...old, source: link }, network);
    return writeDigest(path.join(target, "files")) === writeDigest(path.join(packDir(pinned, pack.id), "files"));
  }
  const git = parseSource(source).git;
  if (!git) return false;
  addPack(pinned, source, [], { git, commit: true, branch: pack.commit, subpath: null, id: pack.id });
  const contents = (root: string) => fs.readdirSync(root).filter((name) => name !== ".git").sort().map((name) => [name, writeDigest(path.join(root, name))]);
  return JSON.stringify(contents(path.join(target, "files"))) === JSON.stringify(contents(path.join(packDir(pinned, pack.id), "files")));
}

// Whether the chosen skills differ, or undefined where the pack records no way to tell. A direct Git add keeps its
// checkout, so both sides can name each chosen folder's tree. A staged import keeps no Git data, but its copy holds
// only what the import selected, so its content fingerprint says the same thing.
function skillsChanged(old: ReturnType<typeof current>, scratch: string, next: PackRecord, fresh: string, digest: string): boolean | undefined {
  const { pack, staged, local, target } = old;
  if (!pack.refresh || local) return undefined;
  if (staged) return pack.commit && next.commit ? fresh !== digest : undefined;
  if (!pack.commit || !next.commit) return undefined;
  const folders = selected(pack, path.join(target, "files")).map(({ folder }) => folder);
  const before = subtrees(path.join(target, "files"), pack.commit, folders);
  const after = subtrees(packFilesRoot(scratch, pack.id), next.commit, folders);
  if (!before || !after || before.includes("") || after.includes("")) return undefined;
  return before.some((id, index) => id !== after[index]);
}

export async function updatePack(home: string, id: string, locked: <T>(run: () => T) => T, roots: () => Iterable<string>, check: CheckSource, network?: NetworkOptions) {
  const old = locked(() => {
    const state = current(home, id, roots, check);
    const { whole: expected, below: [digest] } = treeDigests(state.target, [["files"]]);
    if (state.pack.refresh && state.pack.refresh.digest !== digest) throw new PackdeckError(`${id} was edited locally; the library copy was left alone`);
    return { ...state, expected, digest };
  });
  const { target, pack, expected, digest } = old;
  const scratch = fs.mkdtempSync(path.join(home, ".update-"));
  try {
    const next = await fetchCopy(scratch, old, network);
    if (next.id !== id || next.source !== pack.source || (next.sourceSubpath ?? "") !== (pack.sourceSubpath ?? "") ||
        (pack.branch && pack.branch !== pack.defaultBranch && next.branch !== pack.branch)) throw new PackdeckError("The source changed repository, branch or folder");
    const from = packDir(scratch, id);
    const choices = selected(next, path.join(from, "files"));
    for (const skill of selected(pack, path.join(target, "files"))) {
      if (!choices.some(({ name, folder }) => name === skill.name && folder === skill.folder)) throw new PackdeckError(`The source moved or removed ${skill.name}; the pack was left alone`);
    }
    const fresh = writeDigest(packFilesRoot(scratch, id));
    if (next.refresh?.digest !== fresh) throw new PackdeckError("The fetched copy changed before it could be saved");
    if (!pack.refresh && fresh !== digest && !await checkLegacyGit(old, scratch, network)) throw new PackdeckError(`Cannot verify the old files of ${id}; keep your edits and import it again`);
    const before = pack.commit ?? digest.slice(2);
    const after = next.commit ?? fresh.slice(2);
    const changed = skillsChanged(old, scratch, next, fresh, digest) ?? before !== after;
    const result = { id, before, after, changed, effects: [changed ? `Updated ${id} from ${before.slice(0, 12)} to ${after.slice(0, 12)}. Review changed hooks and tool servers before enabling them.` : `${id} is up to date at ${after.slice(0, 12)}.`] };
    const replacement = { ...next, skills: next.skills.map((skill) => ({ ...skill, directory: path.join(target, path.relative(from, skill.directory)) })) };
    savePack(scratch, replacement);
    const prepared = writeDigest(from);
    return locked(() => {
      current(home, id, roots, check);
      if (writeDigest(target) !== expected) throw new PackdeckError(`${id} changed during the update; try again`);
      if (changed || !pack.refresh) {
        assertProfilesCompatibleWithPack(home, next);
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
