import { spawn, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import { AGENT_PLUGIN_MCP_FILE, agentPluginMcpSchema } from "./agent-plugin-format.ts";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { missingPlainly, readPlain, routeLeaf, sameEntry, insideSource, packDir, skillLinkName } from "./paths.ts";
import { assertRestoredSkills, bindLostCopySlot, checkRecoveryCandidate, commitRecoveredPack, existingGitRemote, findMatchingLocalCopyPack, type RecoverySource } from "./pack-recovery.ts";
import { assertProfilesCompatibleWithPack, checkImportSlot, checkPackSlot, describePack, ensureHome, loadPacks, packageRunnersAllowed, PackdeckError, type WholeFolderRoots } from "./store.ts";
import type { AutomaticSafety } from "./automatic-safety.ts";
import type { GitRefKind } from "./types.ts";
import { pluginWriteActive, replacePluginPath, writeDigest } from "./plugin-writes.ts";
import { atomicWrite, withWriteLock } from "./transaction.ts";
import { removeTree } from "./remove-tree.ts";
import { cleanExpiredDrafts, DRAFT_LIFETIME_MS, runningAlive, withSend } from "./draft-lifecycle.ts";
import { declaredPartTargets, partConfigName, attachReview, buildReport, clashFindings, describeBlockers, scanTree, type CheckReport, type EmbeddedDeclaration } from "./checks.ts";
import { compatibilityFor } from "./compatibility.ts";
import { pluginEffects } from "./plugins.ts";
import { promptVersions } from "./prompts.ts";
import { shareFiles } from "./draft-requests.ts";
import { checkLink, fetchPublic, openTunnel, FETCH_LIMIT_BYTES, FETCH_TIMEOUT_MS, resolvePublic, stopReason, type NetworkOptions } from "./net-guard.ts";
import { ARCHIVE_MAX_BYTES, ARCHIVE_MAX_FILES, countFile, inTime, SOURCE_LIMIT_MESSAGE, extractArchive, safeSegments, type SourceTotals } from "./archive-reader.ts";
import { archivePackId, fileFolderPackId, githubRepo, isSkillName, marketplaceEntries, marketplaceRepository, marketplaceSource, parseLink, rawGithubFile, skillsShRepository, splitLinkPart, versionLink, type GitSource, type LinkSource } from "./link-source.ts";
import { frontmatter, frontmatterBlock } from "./skills.ts";
import { MANIFESTS, PackReader, pluginRootOf, readPluginParts, type ExecPart } from "./plugin-parts.ts";
import { MOD_WARNING } from "./mod-words.ts";
import { modWords, treeMods, type PackMod } from "./mods.ts";
import { resolveLinks } from "./resolve-links.ts";

export interface ImportDraft {
  kind: "import";
  id: string;
  source: string;
  publicSource: boolean;
  originalHash: string | null;
  packId: string;
  author: string;
  commit: string | null;
  branch: string | null;
  refKind?: GitRefKind;
  refAmbiguous?: boolean;
  // What followed "#" on the link given, when it did not choose the version fetched.
  ignoredLinkPart?: string;
  gitRemote?: string;
  defaultBranch: string | null;
  subpath: string;
  expires: number;
  license: string | null;
  licenseExcerpt: string | null;
  // Every plugin part kind found; the name stays for drafts saved before Save kept parts. pluginParts splits it into
  // what Save keeps beside the chosen skills and what it only lists.
  ignored: string[];
  pluginParts?: { kept: string[]; listedOnly: string[] };
  // The Claude Code mods the files declare, and whether Save keeps each one.
  mods?: DraftMod[];
  modWarning?: string;
  manifests: string[];
  links: string[];
  hash: string;
  choices: { code: string; name: string; folder: string; author: string; gitTree?: string }[];
  selection: string[] | null;
  prompts: Record<string, number>;
  checks: CheckReport | null;
  sourceKind?: string;
  parserSource?: true;
  catalogEntry?: string;
  version?: string | null;
  provenance?: string;
  hidden?: string[];
  // Set on a build preview: Save keeps every file, so a blocker in any file stops saving.
  keepsAll?: true;
  // Set on a build preview: the draft's folder holding this preview's files. Each validated reply gets its own.
  filesFolder?: string;
  // One record per Send whose review reply this import took, kept in the same write as the reply.
  sends?: unknown[];
  automaticSafety?: AutomaticSafety;
}

// What Save keeps of a draft's plugin parts: the commands, subagents, hook and tool server configs, and the files
// those parts run, of each plugin that holds a chosen skill, or of each plugin a manifest names when the source has no
// skills; and the part kinds those files bring. Paths are relative to the staged files, with forward slashes.
// The reader takes each file only by its exact spelling and never through a link, so a kept path is the file the scan
// read. A link in the repository arrives as a plain file holding its target's path; such a file is never kept as a part.
// Links are matched as the disk spells each path, as validate matches them, so a folder that tells case apart keeps a
// file whose name differs from a link's only in case. A file in the folder of a skill left out is not kept, unless a
// chosen skill inside that folder holds it, as the skills' own copy leaves it out. A file a hook or tool server runs
// is kept only with a declaration that is kept, so a part left out brings none of its files. step is the import's
// cancel and time limit check, run before each path is spelled as the disk spells it.
// What Save keeps of a draft's plugin parts: the files, the part kinds, and the hooks and tool servers the front
// matter of a kept command, subagent or skill declares, by that file's path relative to the staged files.
// standalone and inText name the kinds kept parts have from a manifest or config and from front matter, so a kind
// may be in both.
interface Retained {
  files: string[];
  kinds: string[];
  standalone: string[];
  inText: string[];
  embedded: EmbeddedDeclaration[];
  // The files and folders a hook's or tool server's command names, whether or not it can be switched on, and the files
  // declaring a part or a skill: partFilesOf keeps what the first name, except the second, out of a request.
  named: string[];
  declaring: string[];
}

// The declaration the checks judge for a part read from front matter; file is the part's config, from the files' top.
export function embeddedDeclaration(part: ExecPart, file: string): EmbeddedDeclaration {
  const ignored = part.ignored ? { ignored: true as const } : {};
  return part.kind === "server" ? { file, kind: "server", name: part.key, entry: part.entry, ...ignored } : { file, kind: "hook", event: part.event!, ...(part.matcher !== undefined ? { matcher: part.matcher } : {}), entry: part.entry, ...ignored };
}

function retainedParts(files: string, draft: ImportDraft, selection: string[], step: () => void = () => {}, allowPackageRunners = false): Retained {
  const reader = new PackReader(files, step);
  const within = (child: string, parent: string) => child === parent || child.startsWith(parent + path.sep);
  const spell = (relative: string) => {
    step();
    return onDisk(files, relative);
  };
  const links = draft.links.map(spell);
  const folders = [
    ...draft.choices.filter((choice) => selection.includes(choice.code)).map((choice) => ({ folder: spell(choice.folder), saved: true })),
    ...leftOut(draft, selection).map((folder) => ({ folder: spell(folder), saved: false })),
  ];
  const judgedPaths = new Map<string, boolean>();
  const leftBehind = (relative: string) => {
    const known = judgedPaths.get(relative);
    if (known !== undefined) return known;
    const spelled = spell(relative);
    const holder = folders.filter((skill) => within(spelled, skill.folder)).sort((a, b) => b.folder.length - a.folder.length)[0];
    const result = links.some((link) => within(spelled, link)) || (holder !== undefined && !holder.saved);
    judgedPaths.set(relative, result);
    return result;
  };
  const chosen = draft.choices.filter((choice) => selection.includes(choice.code)).map((choice) => path.join(files, choice.folder));
  // Each chosen skill is read with its nearest plugin root alone, as a profile's plugin reads it, counting only a
  // manifest Save keeps, so the root is the one the saved pack has.
  const saved = (manifest: string) => !leftBehind(path.relative(files, manifest).split(path.sep).join("/"));
  const nearest = new Map(chosen.map((folder) => [folder, pluginRootOf(files, folder, reader, saved)]));
  // A chosen skill under no plugin manifest is read with its own folder as its root, as a profile's plugin reads it.
  const roots: { root: string; skillsOnly: boolean }[] =
    draft.choices.length > 0
      ? [
          ...[...new Set([...nearest.values()].filter((root): root is string => root !== null))].sort().map((root) => ({ root, skillsOnly: false })),
          ...chosen.filter((folder) => nearest.get(folder) === null).sort().map((root) => ({ root, skillsOnly: true })),
        ]
      : [...new Set(draft.manifests.map((manifest) => {
          const parent = path.dirname(path.join(files, manifest));
          return path.basename(parent).startsWith(".") ? path.dirname(parent) : parent;
        }))].sort().map((root) => ({ root, skillsOnly: false }));
  const kept: string[] = [];
  const namedPaths = new Set<string>();
  const declaring = new Set(draft.choices.map((choice) => (choice.folder ? `${choice.folder}/SKILL.md` : "SKILL.md")));
  const standalone = new Set<string>();
  const inText = new Set<string>();
  const embedded: EmbeddedDeclaration[] = [];
  for (const { root, skillsOnly } of roots) {
    // The chosen skills whose nearest root this is are read too, so the files their own front matter's hooks and tool
    // servers run are kept with them.
    const skillFiles = skillsOnly
      ? ["SKILL.md"]
      : chosen.filter((folder) => nearest.get(folder) === root).map((folder) => path.relative(root, path.join(folder, "SKILL.md")).split(path.sep).join("/"));
    const relative = (file: string) => path.relative(files, path.join(root, file)).split(path.sep).join("/");
    // A part is kept when the file declaring it is: a chosen skill, or a manifest, config, command or subagent Save
    // keeps; and it brings only the files Save keeps.
    const declares = (config: string) => skillFiles.includes(config) || !leftBehind(relative(config));
    const parts = readPluginParts(draft.packId, root, files, reader, skillFiles, skillsOnly, { declares, takes: (file) => !leftBehind(relative(file)) }, allowPackageRunners);
    const keep = new Set(parts.declarations.filter(declares).map(relative));
    for (const file of parts.declarations) declaring.add(relative(file));
    // Parts naming the same files share one map of them, which is visited once.
    const visited = new Set<Map<string, Buffer>>();
    for (const part of [...parts.hooks, ...parts.servers]) {
      for (const item of part.named) namedPaths.add(relative(item));
      if (!declares(part.config)) continue;
      // A declaration no agent reads is no kind any agent loads, but the checks still name it.
      if (!part.ignored) (part.inText ? inText : standalone).add(part.kind === "hook" ? "hooks" : "mcpServers");
      if (part.inText) embedded.push(embeddedDeclaration(part, relative(part.config)));
      if (visited.has(part.support)) continue;
      visited.add(part.support);
      for (const item of part.support.keys()) keep.add(relative(item));
    }
    kept.push(...keep);
    if (parts.commands.some((part) => keep.has(relative(part.file)))) standalone.add("commands");
    if (parts.agents.some((part) => keep.has(relative(part.file)))) standalone.add("agents");
  }
  return {
    files: [...new Set(kept)].sort(),
    kinds: SAVED_PARTS.filter((kind) => standalone.has(kind) || inText.has(kind)),
    standalone: SAVED_PARTS.filter((kind) => standalone.has(kind)),
    inText: SAVED_PARTS.filter((kind) => inText.has(kind)),
    embedded: embedded.sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0)),
    named: [...namedPaths].sort(),
    declaring: [...declaring].sort(),
  };
}

// During staging, an unreadable settings.json must not abort an in-flight import; fail closed to false
// so package runners stay refused until settings can be read again.
function importPackageRunnersAllowed(home: string): boolean {
  try { return packageRunnersAllowed(home); } catch { return false; }
}

// What Save keeps of the plugin parts of a draft's files as they stand, for its selection or every skill before one is
// made. A build's files are in its revision folder, and it selects every skill. Judge opt-in runner parts as if the
// switch were on so files they reference outside chosen skill folders are retained when importing while the switch is
// off; keeping files runs nothing, and exact-byte yes approval still binds their hash once the switch is turned on.
function retainedOf(home: string, draft: ImportDraft, step?: () => void): Retained {
  return retainedParts(path.join(directory(home, draft.id), draft.filesFolder ?? "files"), draft, draft.selection ?? draft.choices.map((choice) => choice.code), step, true);
}

// Sets what Save keeps of the draft's plugin parts and what it only lists, worked out from its files and current
// selection, or every skill before one is made, so staging, validating and inspecting a draft all say the same. What
// it returns is what the checks and Save then use, so one walk serves each step.
function withRetention(home: string, draft: ImportDraft, step?: () => void): Retained {
  const retained = retainedOf(home, draft, step);
  draft.pluginParts = { kept: retained.kinds, listedOnly: draft.ignored.filter((kind) => !retained.kinds.includes(kind)) };
  withMods(home, draft, retained.files);
  return retained;
}

export interface DraftMod extends PackMod {
  words: string;
  saved: boolean;
}

// Save keeps a mod only when it keeps both the file declaring it and its module: as a part's file, inside a chosen
// skill's folder, or, for a build, as every file.
export function withMods(home: string, draft: ImportDraft, retained: readonly string[] = []): void {
  const files = path.join(directory(home, draft.id), draft.filesFolder ?? "files");
  const selection = draft.selection ?? draft.choices.map((choice) => choice.code);
  const chosen = draft.choices.filter((choice) => selection.includes(choice.code)).map((choice) => choice.folder.replaceAll("\\", "/"));
  const unchosen = leftOut(draft, selection).map((folder) => folder.replaceAll("\\", "/"));
  const within = (file: string, folder: string) => !folder || file === folder || file.startsWith(`${folder}/`);
  const keeps = (file: string) => draft.keepsAll === true || retained.includes(file)
    || chosen.some((folder) => within(file, folder) && !unchosen.some((left) => left !== folder && within(left, folder) && within(file, left)));
  const mods = treeMods(files, draft.packId).map((mod) => ({
    ...mod,
    words: modWords(mod),
    saved: !mod.problem && [mod.declaredIn, mod.file!].every((file) => keeps(path.posix.join(mod.root, file))),
  }));
  draft.mods = mods.length > 0 ? mods : undefined;
  draft.modWarning = mods.length > 0 ? MOD_WARNING : undefined;
}

// The part kinds Save can keep; language servers are listed only.
const SAVED_PARTS = ["commands", "agents", "hooks", "mcpServers"];

function scanDraft(home: string, draft: ImportDraft, step?: () => void, embedded?: EmbeddedDeclaration[]) {
  const files = path.join(directory(home, draft.id), draft.filesFolder ?? "files");
  // Skills a source@skill choice hid keep their own keys, never chosen: their findings stay theirs instead of
  // landing on a chosen skill whose folder holds them, and a reference into them still blocks as one into a skill left out.
  const skills = [...draft.choices.map((choice) => ({ key: choice.code, folder: choice.folder })), ...(draft.hidden ?? []).map((folder, index) => ({ key: `hidden-${index + 1}`, folder }))]
    .map((skill) => ({ ...skill, folderName: skill.folder ? path.posix.basename(skill.folder) : null }));
  const manifests = draft.manifests.map((manifest) => manifest.replaceAll("\\", "/"));
  return { files, manifests, scan: scanTree(files, skills, { links: draft.links, parts: { under: draft.subpath, also: manifests, embedded }, step, allowPackageRunners: importPackageRunnersAllowed(home) }) };
}

// The files the checks read as plugin parts, by the same rules, and the files a hook or tool server names or that sit
// in a folder it names, except a file declaring a part or a skill, so a request can leave them out before reading any.
// Only a request needs these, so the walk for them is made here, once, and each file looks up its own folders.
export function partFilesOf(home: string, draft: ImportDraft, step: () => void = () => {}): Set<string> {
  const { files, scan } = scanDraft(home, draft, step);
  const out = new Set(scan.partFiles);
  const retained = retainedOf(home, draft, step);
  if (retained.named.length === 0) return out;
  const named = new Set(retained.named.map((file) => path.relative(onDisk(files, "."), onDisk(files, file)).split(path.sep).join("/") || "."));
  const declaring = new Set(retained.declaring);
  for (const file of listTree(files)) {
    step();
    if (declaring.has(file)) continue;
    for (let at = file;; at = path.posix.dirname(at)) {
      if (named.has(at)) {
        out.add(file);
        break;
      }
      if (at === ".") break;
    }
  }
  return out;
}

// The part kinds a build's Save keeps: a built plugin that brings parts joins profiles whole even without skills.
export function keptPartKinds(home: string, draft: ImportDraft): string[] {
  return retainedOf(home, draft).kinds;
}

// retained is what Save keeps of an import's plugin parts, from withRetention for the same selection. A build keeps
// every file; the hooks and tool servers its front matter declares are read the same way.
export function runChecks(home: string, draft: ImportDraft, retained?: Retained, step?: () => void): CheckReport {
  const declared = retained ?? (draft.keepsAll ? retainedOf(home, draft, step) : undefined);
  const { files, manifests, scan } = scanDraft(home, draft, step, declared?.embedded);
  // Exclude the pack being restored from library clash checks so recovery never warns about clashing with itself
  // (or masks a real clash with another pack); build drafts keep checking every existing pack.
  const library = loadPacks(home)
    .filter((pack) => draft.keepsAll || pack.id !== draft.packId)
    .flatMap((pack) => pack.skills.map((skill) => ({ name: skill.name, packId: pack.id })));
  // Confirm always copies the license, and copies the manifests when the source has no skills.
  const kept = draft.keepsAll
    ? new Set(listTree(files))
    : new Set([...(draft.license ? [draft.license] : []), ...(draft.choices.length === 0 ? manifests : []), ...(retained?.files ?? [])]);
  return buildReport({
    scan,
    extra: clashFindings(draft.choices, library),
    selection: draft.selection,
    allSkills: draft.choices.map((choice) => choice.code),
    kept,
    // The kinds an import's Save keeps come from the parts it keeps, so a config in a skill left out counts for none;
    // language servers, which it only lists, come from the scan. A build keeps every file, so all its parts count.
    compatibility: retained === undefined
      ? compatibilityFor([...(draft.choices.length > 0 ? ["skills"] : []), ...scan.parts], declared?.inText)
      : compatibilityFor([...(draft.choices.length > 0 ? ["skills"] : []), ...retained.standalone, ...scan.parts.filter((kind) => !SAVED_PARTS.includes(kind))], retained.inText),
    prompts: draft.prompts ?? {},
    previous: draft.checks,
  });
}

export function directory(home: string, id: string): string {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id)) throw new PackdeckError("invalid draft id", "INVALID_USAGE");
  // Resolved, so the prefix checks on paths under it hold when the Packdeck home is given as a relative path.
  return path.resolve(home, "drafts", id);
}

function read(home: string, id: string): ImportDraft {
  try {
    return JSON.parse(fs.readFileSync(path.join(directory(home, id), "draft.json"), "utf8")) as ImportDraft;
  } catch {
    throw new PackdeckError("no such import draft", "NOT_FOUND");
  }
}

function save(home: string, draft: ImportDraft): void {
  atomicWrite(path.join(directory(home, draft.id), "draft.json"), JSON.stringify(draft));
}

// Every file under root by its relative path with forward slashes, never through a link.
export function listTree(root: string): string[] {
  const found: string[] = [];
  const visit = (folder: string) => {
    for (const entry of fs.readdirSync(folder, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.name === ".git") continue;
      const file = path.join(folder, entry.name);
      if (entry.isDirectory()) visit(file);
      else if (entry.isFile()) found.push(path.relative(root, file).replaceAll("\\", "/"));
    }
  };
  visit(root);
  return found;
}

export function findManifests(root: string, selected: string, totals?: SourceTotals): string[] {
  const found: string[] = [];
  function visit(folder: string) {
    for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
      if (totals) inTime(totals);
      if (entry.name === ".git") continue;
      const file = path.join(folder, entry.name);
      if (entry.isDirectory()) visit(file);
      else if (entry.isFile() && entry.name === "plugin.json") found.push(path.relative(root, file));
    }
  }
  visit(selected);
  let current = selected;
  while (current !== root) {
    current = path.dirname(current);
    for (const relative of MANIFESTS) {
      const file = path.join(current, relative);
      if (fs.existsSync(file) && fs.statSync(file).isFile()) found.push(path.relative(root, file));
    }
  }
  return [...new Set(found)].sort();
}

export function treeHash(root: string, totals?: SourceTotals): string {
  const hash = createHash("sha256");
  let size = 0;
  let count = 0;
  function walk(folder: string) {
    for (const entry of fs.readdirSync(folder, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (totals) inTime(totals);
      if (entry.name === ".git") continue;
      const file = path.join(folder, entry.name);
      if (entry.isSymbolicLink()) throw new PackdeckError("links are not allowed in an imported source", "REFUSED");
      if (entry.isDirectory()) walk(file);
      else if (entry.isFile()) {
        const stat = fs.statSync(file);
        size += stat.size;
        if (++count > 10000 || size > 100 * 1024 * 1024) throw new PackdeckError("source is too large", "REFUSED");
        const contents = fs.readFileSync(file);
        hash.update(path.relative(root, file).replaceAll("\\", "/") + "\0" + contents.length + "\0");
        hash.update(contents);
      } else throw new PackdeckError("unsupported source entry", "REFUSED");
    }
  }
  walk(root);
  return hash.digest("hex");
}

export function describeTree(home: string, id: string, source: string, publicSource: boolean, originalHash: string | null, packId: string, fallback: string, commit: string | null, branch: string | null, defaultBranch: string | null, subpath: string, totals?: SourceTotals, folder = "files"): ImportDraft {
  const files = path.join(directory(home, id), folder);
  const hash = treeHash(files, totals);
  const selectedRoot = path.resolve(files, subpath);
  if (selectedRoot !== files && !selectedRoot.startsWith(files + path.sep)) throw new PackdeckError("source is outside the repository", "REFUSED");
  if (!fs.existsSync(selectedRoot) || !fs.statSync(selectedRoot).isDirectory()) throw new PackdeckError("no such source folder", "NOT_FOUND");
  const described = describePack(files, packId, source, fallback, commit, branch, defaultBranch, [], subpath || null, totals && (() => inTime(totals)));
  const skills = described.skills;
  if (skills.length > 500 || skills.some((skill) => !skill.name.trim() || /[\u0000-\u001f\u007f]/.test(skill.name))) throw new PackdeckError("source has invalid or too many skill names", "INVALID_USAGE");
  const manifests: string[] = [];
  const ignored = new Set<string>();
  for (const manifest of findManifests(files, selectedRoot, totals)) {
    if (totals) inTime(totals);
    let parsed: Record<string, unknown>;
    try { parsed = JSON.parse(fs.readFileSync(path.join(files, manifest), "utf8")); } catch { continue; }
    if (!parsed || Array.isArray(parsed) || typeof parsed !== "object") continue;
    manifests.push(manifest);
    const parent = path.dirname(manifest);
    const pluginRoot = path.basename(parent).startsWith(".") ? path.dirname(parent) : parent;
    for (const name of ["commands", "agents", "hooks", "mcpServers", "lspServers"]) if (parsed[name]) ignored.add(name);
    for (const [relative, label] of [["commands", "commands"], ["agents", "agents"], ["hooks", "hooks"], [".mcp.json", "mcpServers"], [".lsp.json", "lspServers"],
      ...(agentPluginMcpSchema(parsed) ? [[AGENT_PLUGIN_MCP_FILE, "mcpServers"]] : [])]) {
      if (fs.existsSync(path.join(files, pluginRoot, relative))) ignored.add(label);
    }
  }
  if (skills.length === 0 && manifests.length === 0) throw new PackdeckError("source has no skills or recognised plugin manifest", "INVALID_USAGE");
  const author = described.author;
  if ([author, ...skills.map((skill) => skill.author)].some((label) => label.length > 120 || /[\u0000-\u001f\u007f]/.test(label))) throw new PackdeckError("source has invalid author labels", "INVALID_USAGE");
  const license = fs.readdirSync(files).find((name) => /^licen[cs]e(?:\..*)?$/i.test(name) && fs.statSync(path.join(files, name)).isFile()) ?? null;
  const licenseExcerpt = license ? fs.readFileSync(path.join(files, license)).subarray(0, 1024).toString("utf8") : null;
  // null means a choice is still to be checked. A source with no skill offers none, so the review never draws the check
  // that would clear null, and neither the review nor confirm would ever save the pack.
  const selection = skills.length === 0 ? [] : null;
  return { kind: "import", id, source, publicSource, originalHash, packId, author, commit, branch, defaultBranch, subpath, expires: Date.now() + DRAFT_LIFETIME_MS, license, licenseExcerpt, ignored: [...ignored], manifests, links: [], hash, choices: skills.map((skill, index) => ({ code: `S${index + 1}`, name: skill.name, folder: path.relative(files, skill.directory).replaceAll("\\", "/"), author: skill.author })), selection, prompts: promptVersions(["security-review", "compatibility-review"], pluginEffects(home).prompts), checks: null };
}

export interface StageOptions {
  network?: NetworkOptions;
  entry?: string;
  // The link is a saved pack's own source, read again as it was read when the pack was added.
  recorded?: boolean;
  // Set when a source parser chose the source: parsed is what it named (with its pin), origin the one site every
  // download must stay on, signal its approval being taken back, and commit saves only while that approval stands.
  chosen?: { parsed: LinkSource; origin: string; signal: AbortSignal; commit: (save: () => void) => void };
}

export interface CatalogListing {
  kind: "catalog";
  source: string;
  entries: { name: string; description: string; source: string; stageable: boolean; refused: string | null }[];
}

interface StageContext {
  home: string;
  id: string;
  dir: string;
  files: string;
  source: string;
  network: NetworkOptions;
  signal: AbortSignal;
  abort: (reason: PackdeckError) => void;
  totals: SourceTotals;
  // The one site every download must stay on, when a source parser chose the source.
  origin?: string;
  parser?: boolean;
  entry?: string;
  ignoredLinkPart?: string;
  // Bytes this source has downloaded so far, over every hop; all of them share one allowance.
  received: number;
  // With onLine, Git's output is handed over a line at a time as it arrives, and not kept.
  git: (args: string[], cwd?: string, maxBuffer?: number, extraEnv?: NodeJS.ProcessEnv, onLine?: (line: string) => void) => Promise<string>;
  cleanups: (() => void)[];
}

// Every download for one source, including each hop a marketplace entry takes, draws on one
// 100 MB allowance.
async function fetchFor(context: StageContext, link: string | URL, options: { maxBytes?: number; sameOrigin?: string; discardBody?: boolean } = {}) {
  const left = FETCH_LIMIT_BYTES - context.received;
  if (left <= 0) throw new PackdeckError(SOURCE_LIMIT_MESSAGE, "REFUSED");
  const fetched = await fetchPublic(link, context.network, { ...options, sameOrigin: context.origin ?? options.sameOrigin, signal: context.signal, maxBytes: Math.min(options.maxBytes ?? FETCH_LIMIT_BYTES, left) });
  context.received += fetched.bytes.length;
  return fetched;
}

const SMALL_FILE_BYTES = 1024 * 1024;

function sha256(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function json(bytes: Buffer, what: string): unknown {
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    throw new PackdeckError(`${what} is not valid JSON`);
  }
}

// The other skills' folders stay on the draft as hidden, so confirming leaves them out even
// when one sits inside the chosen skill's folder.
function keepOnlySkill(draft: ImportDraft, skill: string | undefined): ImportDraft {
  if (!skill) return draft;
  const chosen = draft.choices.filter((choice) => choice.name === skill || path.posix.basename(choice.folder) === skill);
  if (chosen.length !== 1) throw new PackdeckError(chosen.length ? `${skill} names more than one skill in this source` : `no skill named ${skill} in this source`, chosen.length ? "INVALID_USAGE" : "NOT_FOUND");
  return { ...draft, choices: [{ ...chosen[0], code: "S1" }], hidden: draft.choices.filter((choice) => choice !== chosen[0]).map((choice) => choice.folder) };
}

function assertCanImportDraft(home: string, draft: ImportDraft): import("./types.ts").PackRecord | null {
  const isGit = Boolean(draft.publicSource && (draft.gitRemote || draft.sourceKind === "git"));
  const check: RecoverySource = !draft.publicSource
    ? { kind: "folder", route: "import", source: draft.source }
    : isGit
      ? {
          kind: "git",
          route: "import",
          source: draft.source,
          remote: draft.gitRemote ?? existingGitRemote(draft.source)?.remote ?? "",
          subpath: draft.subpath,
          label: draft.branch,
          refKind: draft.refKind ?? (draft.branch ? "branch" : "commit"),
          ...(draft.refAmbiguous ? { refAmbiguous: true } : {}),
          commit: draft.commit,
          ...(draft.catalogEntry === undefined ? {} : { entry: draft.catalogEntry }),
          parser: Boolean(draft.parserSource),
          skillFilter: Boolean(draft.hidden?.length),
        }
      : {
          kind: "link",
          route: "import",
          source: draft.source,
          ...(draft.catalogEntry === undefined ? {} : { entry: draft.catalogEntry }),
          parser: Boolean(draft.parserSource),
        };
  return checkRecoveryCandidate(home, draft.packId, check);
}

// Every Git command runs with these settings. Git speaks only http, and only to Packdeck's
// forwarder on this computer, which the remote's address is rewritten to; an address left
// unrewritten is refused. The rewrite and the forwarder's random authorization reach Git through
// its environment, out of the command line. Redirects and proxies are off, and so is everything that could run a program or reach
// other places: hooks, credential helpers, LFS and other filters, submodules, file-system monitors
// and the background maintenance Git may start after a fetch. Links are checked out as plain
// files. Fetched packs are kept as received rather than unpacked into loose objects, so what Git
// stores while fetching grows only with what the forwarder lets through.
export function hardenedGit(noHooks: string): string[] {
  const settings = [
    "protocol.allow=never", "protocol.http.allow=always",
    "http.followRedirects=false", "http.proxy=",
    "fetch.unpackLimit=1", "transfer.unpackLimit=1",
    "credential.helper=", "core.askPass=", `core.hooksPath=${noHooks}`,
    "core.symlinks=false", "core.longpaths=true", "core.fsmonitor=false",
    "filter.lfs.required=false", "filter.lfs.smudge=", "filter.lfs.clean=", "filter.lfs.process=",
    "submodule.recurse=false", "fetch.recurseSubmodules=false", "protocol.version=2",
    "maintenance.auto=false", "gc.auto=0",
  ];
  return settings.flatMap((setting) => ["-c", setting]);
}

function gitFailure(error: unknown): Error {
  const text = `${(error as { stderr?: string }).stderr ?? ""} ${(error as Error).message ?? ""}`;
  if (/Authentication failed|could not read Username|could not read Password|terminal prompts disabled|returned error: 40[13]/i.test(text)) {
    return new PackdeckError("this link needs a sign-in; only public links are supported", "REFUSED");
  }
  return error as Error;
}

// Git's own redirect following stays off. The guarded download asks the remote for its refs and
// checks every redirect on the way; Git then talks only to the repository where that ended.
async function publicRemote(context: StageContext, remote: string): Promise<URL> {
  const probe = await fetchFor(context, `${remote.replace(/\/+$/, "")}/info/refs?service=git-upload-pack`, { discardBody: true });
  const final = new URL(probe.url);
  if (!final.pathname.endsWith("/info/refs")) throw new PackdeckError("the Git host redirected to something that is not a repository");
  final.pathname = final.pathname.slice(0, -"/info/refs".length);
  final.search = "";
  final.hash = "";
  return checkLink(final);
}

function folderBytes(folder: string): number {
  let total = 0;
  for (const entry of fs.readdirSync(folder, { withFileTypes: true, recursive: true })) {
    // Git renames temporary pack files while it writes, so a file listed here may already be gone.
    if (entry.isFile()) try { total += fs.statSync(path.join(entry.parentPath, entry.name)).size; } catch {}
  }
  return total;
}

// A depth-1 fetch within the 10,000-entry limit holds at most that many files and folders, plus
// the commit, its top folder and an annotated tag. Git writes its index of what it fetched, at
// most 36 bytes an object, only once the whole pack has arrived, and every object takes at least
// 9 bytes of the pack, so a pack whose count is never checked could have an index four times its
// size. A pack comes only in the answer to one of upload-pack's requests with a body, which
// Packdeck's forwarder reads as Git sends it. Until Packdeck has read the count, the forwarder holds
// what each such answer brings past a fifth of what was left when the fetch started: a pack within
// that and an index for as many objects as it can hold fit together, however long the list of refs
// before it and however late the count is read. Git reads the count from the pack's first bytes,
// so a held fetch waits for Packdeck rather than failing. A count within GIT_MAX_OBJECTS releases
// the rest, up to what is left less room for that many objects' index; a larger count stops Git.
const GIT_MAX_OBJECTS = ARCHIVE_MAX_FILES + 3;
const GIT_INDEX_RESERVE_BYTES = 64 * 1024 + 36 * GIT_MAX_OBJECTS;
const gitCountAllowance = (left: number) => Math.floor((left - 64 * 1024) / 5);
// The index checkout writes takes 62 bytes an entry before its path, padded to 8, with room
// kept here for the cache of folder hashes Git may add.
const GIT_INDEX_ENTRY_BYTES = 128;
const GIT_INDEX_FIXED_BYTES = 64 * 1024;

async function stageGit(context: StageContext, target: GitSource): Promise<ImportDraft> {
  const remoteUrl = await publicRemote(context, target.remote);
  const remote = remoteUrl.href;
  const address = await resolvePublic(remoteUrl, context.network, context.signal);
  const noHooks = path.join(context.dir, "no-hooks");
  fs.mkdirSync(noHooks, { recursive: true });
  const tunnel = await openTunnel(remoteUrl, address, FETCH_LIMIT_BYTES - context.received - GIT_INDEX_RESERVE_BYTES, () => context.abort(new PackdeckError(SOURCE_LIMIT_MESSAGE, "REFUSED")), context.network.connect);
  context.cleanups.push(() => tunnel.close());
  if (context.signal.aborted) throw stopReason(context.signal);
  context.signal.addEventListener("abort", () => tunnel.close(), { once: true });
  const hardened = hardenedGit(noHooks);
  const forward = {
    GIT_CONFIG_COUNT: "2",
    GIT_CONFIG_KEY_0: `url.${tunnel.url}${remoteUrl.pathname.replace(/\/+$/, "")}.insteadOf`, GIT_CONFIG_VALUE_0: remote.replace(/\/+$/, ""),
    GIT_CONFIG_KEY_1: "http.extraHeader", GIT_CONFIG_VALUE_1: `Authorization: ${tunnel.authorization}`,
  };
  const git = async (args: string[], cwd?: string, maxBuffer?: number, extraEnv?: NodeJS.ProcessEnv, onLine?: (line: string) => void) => {
    // Commands without a checkout run in the draft folder, so Git never reads the configuration
    // of whatever repository Packdeck was started in.
    try { return await context.git([...hardened, ...args], cwd ?? context.dir, maxBuffer, { ...forward, ...extraEnv }, onLine); } catch (error) { throw gitFailure(error); }
  };
  // A name already qualified, as raw GitHub links can carry, must be listed exactly as given.
  const candidatesFor = (name: string) => /^refs\/(heads|tags)\//.test(name) ? [name] : [`refs/heads/${name}`, `refs/tags/${name}`];
  const commitId = /^[0-9a-f]{40}$/i;
  const parts = target.refpath === undefined ? [] : target.refpath.replace(/\/+$/, "").split("/");
  if (parts.some((part) => !part || part === "." || part === ".." || part.includes("\\") || part.includes("\0"))) throw new PackdeckError("invalid link path", "INVALID_USAGE");
  const named = target.ref ?? target.at ?? target.version;
  // The branches and tags the link could mean: a leading part of a folder link, or the name it
  // gives; a full commit needs none. A leading part is a candidate's name, qualified or short as
  // candidatesFor gives it, that the link's path equals or continues past a slash. Only HEAD, the
  // named ref and the folder link's best candidate so far are kept from the listing, each under its
  // exact name, never one whose name merely ends in it: the longest leading part wins, and a branch
  // before a tag of the same name.
  const linkPath = parts.length > 0 && !commitId.test(parts[0]) ? parts.join("/") : null;
  const namedRefs = named !== undefined && !commitId.test(named) ? candidatesFor(named) : [];
  const namedShort = named !== undefined && !commitId.test(named) ? named.replace(/^refs\/(?:heads|tags)\//, "") : null;
  const leads = (part: string) => linkPath !== null && (linkPath === part || linkPath.startsWith(`${part}/`));
  let pathRef: { name: string; id: string; length: number; rank: number } | null = null;
  const consider = (name: string, id: string, part: string) => {
    if (!leads(part) || !candidatesFor(part).includes(name)) return;
    const length = part.split("/").length;
    const rank = length * 2 + (name.startsWith("refs/heads/") ? 1 : 0);
    if (!pathRef || rank > pathRef.rank) pathRef = { name, id, length, rank };
  };
  // Track branch/tag namespace presence only for candidate names this link could resolve to, keeping memory bounded.
  const refKindsSeen = new Map<string, Set<"branch" | "tag">>();
  const noteKind = (short: string, kind: "branch" | "tag") => {
    let seen = refKindsSeen.get(short);
    if (!seen) {
      seen = new Set();
      refKindsSeen.set(short, seen);
    }
    seen.add(kind);
  };
  // One listing serves the whole lookup: a host speaking version 0 of Git's protocol sends every
  // ref whatever Git asks for. It is read a line at a time as it arrives, up to the 100 MB a source
  // may send, and the rest of each line is dropped.
  let defaultBranch: string | null = null;
  const ids = new Map<string, string>();
  try {
    await git(["ls-remote", "--symref", remote], undefined, FETCH_LIMIT_BYTES, undefined, (line) => {
      const [id, name] = line.split("\t");
      if (name === "HEAD") {
        if (id.startsWith("ref: refs/heads/")) defaultBranch = id.slice("ref: refs/heads/".length);
        else ids.set(name, id);
      } else if (/^refs\/(heads|tags)\//.test(name) && !name.endsWith("^{}") && !id.startsWith("ref: ")) {
        const kind: "branch" | "tag" = name.startsWith("refs/heads/") ? "branch" : "tag";
        const short = name.slice(kind === "branch" ? "refs/heads/".length : "refs/tags/".length);
        if (
          (namedShort !== null && short === namedShort)
          || (defaultBranch !== null && short === defaultBranch)
          || leads(short)
          || leads(`refs/heads/${short}`)
          || leads(`refs/tags/${short}`)
        ) {
          noteKind(short, kind);
        }
        if (namedRefs.includes(name)) ids.set(name, id);
        consider(name, id, name);
        consider(name, id, short);
      }
    });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") throw new PackdeckError(SOURCE_LIMIT_MESSAGE, "REFUSED");
    throw error;
  }
  const fullRefFor = (name: string) => candidatesFor(name).find((full) => ids.has(full));
  let ref = "HEAD";
  let pathParts: string[] = [];
  let catalogPath = "";
  let skill = target.skill;
  if (target.refpath !== undefined) {
    // A full commit is taken as a commit before any branch or tag of the same spelling.
    let length = 0;
    if (commitId.test(parts[0])) {
      ref = parts[0].toLowerCase();
      length = 1;
    } else {
      const found = pathRef as { name: string; id: string; length: number } | null;
      if (found) {
        ref = found.name;
        length = found.length;
        ids.set(found.name, found.id);
      }
      if (length === 0 && /^[0-9a-f]{7,39}$/i.test(parts[0])) {
        ref = parts[0];
        length = 1;
      }
    }
    if (length === 0 || ref.startsWith("-")) throw new PackdeckError("no such revision", "NOT_FOUND");
    pathParts = parts.slice(length);
    if (target.blob) {
      if (pathParts.at(-1)?.toLowerCase() !== "skill.md") throw new PackdeckError("a file link must name SKILL.md", "INVALID_USAGE");
      pathParts = pathParts.slice(0, -1);
    }
    if (target.fileDepth !== undefined) {
      if (pathParts.length < target.fileDepth) throw new PackdeckError("invalid link path", "INVALID_USAGE");
      catalogPath = pathParts.join("/");
      pathParts = pathParts.slice(0, pathParts.length - target.fileDepth);
    }
  }
  // A marketplace entry's folder is read from the marketplace file at the fetched commit, below.
  if (target.subpath && !target.catalog) pathParts.push(...target.subpath.split("/"));
  let subpath = pathParts.join("/");
  const packIdFor = (folder: string) => folder ? `${target.packBase}/${folder}` : target.packBase;
  if (target.version !== undefined) {
    const found = commitId.test(target.version) ? target.version.toLowerCase() : fullRefFor(target.version);
    const link = found ? versionLink(target.packBase, target.version) : null;
    if (found && link) {
      ref = found;
      context.source = link;
      delete context.ignoredLinkPart;
    }
  } else if (named !== undefined) {
    if (commitId.test(named)) ref = named.toLowerCase();
    else {
      const fullRef = fullRefFor(named);
      if (fullRef) ref = fullRef;
      else if (target.ref !== undefined) throw new PackdeckError("no such revision", "NOT_FOUND");
      else skill = named;
    }
  }
  if (ref.startsWith("-")) throw new PackdeckError("no such revision", "NOT_FOUND");
  const label = target.sha && !target.ref ? null : ref === "HEAD" ? defaultBranch : ref.replace(/^refs\/(heads|tags)\//, "");
  const refKind: GitRefKind =
    target.sha && !target.ref
      ? "commit"
      : ref === "HEAD"
        ? (defaultBranch ? "branch" : "commit")
        : ref.startsWith("refs/heads/")
          ? "branch"
          : ref.startsWith("refs/tags/")
            ? "tag"
            : "commit";
  const seenKinds = label !== null ? refKindsSeen.get(label) : undefined;
  const refAmbiguous = Boolean(refKind !== "commit" && seenKinds?.has("branch") && seenKinds?.has("tag"));
  const gitCheck = (folder: string): RecoverySource => ({
    kind: "git",
    route: "import",
    source: context.source,
    remote: target.remote,
    subpath: folder,
    label,
    refKind,
    ...(refAmbiguous ? { refAmbiguous: true } : {}),
    commit: target.sha ?? (commitId.test(ref) ? ref : null),
    ...(context.entry !== undefined ? { entry: context.entry } : target.catalog ? { entry: target.catalog.entry } : {}),
    parser: Boolean(context.parser),
    skillFilter: Boolean(skill),
  });
  // An exact commit pin is what Git fetches; a ref given beside it only names the branch.
  const wanted = target.sha ?? ids.get(ref) ?? ref;
  if (!target.catalog) checkRecoveryCandidate(context.home, packIdFor(subpath), gitCheck(subpath));
  fs.mkdirSync(context.files);
  await git(["init", "--quiet", "--template="], context.files);
  // Git reads a pack's header, which holds its object count, as soon as the pack starts to arrive,
  // and starts index-pack with that count as --pack_header. Git's event trace, whose every value
  // is JSON-escaped so nothing the source sends can pose as an event, reports that start; the
  // count is taken from it rather than from anything Git prints once it has worked through an
  // object.
  const events = path.join(context.dir, "fetch-events.json");
  let objects: number | null = null;
  let offset = 0;
  let partial = "";
  const readCount = () => {
    if (objects !== null || !fs.existsSync(events)) return;
    const added = fs.readFileSync(events).subarray(offset);
    offset += added.length;
    const lines = (partial + added.toString("utf8")).split("\n");
    partial = lines.pop()!;
    for (const line of lines) {
      let event: { event?: string; argv?: unknown };
      try { event = JSON.parse(line); } catch { continue; }
      if (event.event !== "child_start" || !Array.isArray(event.argv)) continue;
      const found = event.argv.map((arg) => /^--pack_header=(\d+),(\d+)$/.exec(String(arg))).find(Boolean);
      if (!found) continue;
      objects = Number(found[2]);
      if (objects > GIT_MAX_OBJECTS) context.abort(new PackdeckError(`Git is sending ${objects} objects, more than a source within the 10,000-file limit holds`, "REFUSED"));
      else tunnel.release();
      return;
    }
  };
  tunnel.holdAfter(gitCountAllowance(FETCH_LIMIT_BYTES - context.received - tunnel.received), FETCH_LIMIT_BYTES - context.received - GIT_INDEX_RESERVE_BYTES);
  // A trace that cannot be read stops the stage through its own abort, which stops Git and
  // removes the scratch, rather than escaping from the timer.
  const watching = setInterval(() => {
    try { readCount(); } catch (error) { context.abort(new PackdeckError(`could not read Git's trace: ${(error as Error).message}`)); }
  }, 20);
  try {
    await git(["fetch", "--no-tags", "--no-recurse-submodules", "--depth", "1", remote, wanted], context.files, undefined, { GIT_TRACE2_EVENT: events });
    readCount();
  } finally {
    clearInterval(watching);
    fs.rmSync(events, { recursive: true, force: true });
  }
  if (objects === null) throw new PackdeckError("Git fetched no pack");
  // The forwarder bounds what arrives over the network and Git keeps it as one pack; this measures
  // what Git kept, with its index.
  if (folderBytes(path.join(context.files, ".git")) > ARCHIVE_MAX_BYTES) throw new PackdeckError(SOURCE_LIMIT_MESSAGE, "REFUSED");
  // A pin names what was fetched, which for an annotated tag is the tag; the files checked out
  // are its commit's, so that commit is what the draft records.
  const fetched = (await git(["rev-parse", "FETCH_HEAD"], context.files)).trim();
  if (commitId.test(wanted) && fetched !== wanted.toLowerCase()) throw new PackdeckError("the fetched commit is not the pinned one", "REFUSED");
  const [commit, rootTree] = (await git(["rev-parse", "FETCH_HEAD^{commit}", "FETCH_HEAD^{tree}"], context.files)).trim().split(/\r?\n/);
  if (target.catalog !== undefined) {
    // The entry, its kind and its folder all come from the marketplace file in the commit just
    // fetched, whatever a listing read earlier showed.
    const { link, entry } = target.catalog;
    const text = catalogPath ? await git(["cat-file", "blob", `FETCH_HEAD:${catalogPath}`], context.files).catch(() => null) : null;
    let entries: ReturnType<typeof marketplaceEntries>;
    try { entries = marketplaceEntries(new URL(link), JSON.parse(text ?? "")); } catch { throw new PackdeckError("the fetched commit has no valid marketplace file"); }
    const found = entries.find((item) => item.name === entry);
    if (!found) throw new PackdeckError(`the marketplace has no entry named ${entry}`, "NOT_FOUND");
    if (!found.stage) throw new PackdeckError(`${found.name}: ${found.refused}`, "REFUSED");
    if (found.stage.kind !== "git" || !found.stage.catalog) {
      // An entry kept elsewhere is staged from its own source with its own pins; nothing
      // fetched here stays.
      tunnel.close();
      context.received += tunnel.received;
      removeTree(context.files, true);
      return resolveStage(context, found.stage, undefined);
    }
    if (found.stage.subpath) subpath = [...pathParts, ...found.stage.subpath.split("/")].join("/");
    checkRecoveryCandidate(context.home, packIdFor(subpath), gitCheck(subpath));
  }
  const packId = packIdFor(subpath);
  // The tree's entry count and sizes are checked before anything is written out of Git's store.
  let tree: string;
  try {
    tree = await git(["ls-tree", "-r", "-t", "-l", "-z", "FETCH_HEAD"], context.files, 16 * 1024 * 1024);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") throw new PackdeckError(SOURCE_LIMIT_MESSAGE, "REFUSED");
    throw error;
  }
  const links: string[] = [];
  const trees = new Map([["", rootTree]]);
  let treeBytes = 0;
  let indexBytes = GIT_INDEX_FIXED_BYTES;
  for (const entry of tree.split("\0").filter(Boolean)) {
    const tab = entry.indexOf("\t");
    const [mode, type, oid, size] = entry.slice(0, tab).split(/ +/);
    const file = entry.slice(tab + 1);
    if (type === "tree") trees.set(file, oid);
    indexBytes += GIT_INDEX_ENTRY_BYTES + Buffer.byteLength(file);
    // Folders and submodule placeholders, which Git lists as commits and checks out as empty
    // folders, count toward the 10,000 entries, as an archive's folders do.
    if (type !== "blob") {
      countFile(context.totals, 0);
      continue;
    }
    countFile(context.totals, Number(size));
    treeBytes += Number(size);
    if (mode === "120000") links.push(file);
  }
  // Checkout writes the files and Git's index while the pack is still kept, so all three share
  // the 100 MB. The attributes file, which outranks any in the source, turns off every conversion
  // that would write a file larger than its blob: line endings, $Id$ expansion, filters and
  // re-encoding.
  if (folderBytes(path.join(context.files, ".git")) + treeBytes + indexBytes > ARCHIVE_MAX_BYTES) throw new PackdeckError(SOURCE_LIMIT_MESSAGE, "REFUSED");
  fs.mkdirSync(path.join(context.files, ".git", "info"), { recursive: true });
  fs.writeFileSync(path.join(context.files, ".git", "info", "attributes"), "* -text -eol -ident -filter -working-tree-encoding\n");
  await git(["checkout", "--detach", "FETCH_HEAD"], context.files);
  removeTree(path.join(context.files, ".git"), true);
  const draft = describeTree(context.home, context.id, context.source, true, null, packId, target.author, commit, label, defaultBranch, subpath, context.totals);
  for (const choice of draft.choices) {
    const sha = trees.get(choice.folder);
    if (!sha) throw new PackdeckError(`Cannot verify the Git tree for ${choice.folder || "the root skill"}`);
    choice.gitTree = sha;
  }
  draft.links = links;
  draft.sourceKind = "git";
  draft.refKind = refKind;
  if (refAmbiguous) draft.refAmbiguous = true;
  draft.gitRemote = target.remote;
  draft.version = commit;
  return keepOnlySkill(draft, skill);
}

async function stageArchive(context: StageContext, target: Extract<LinkSource, { kind: "archive" }>): Promise<ImportDraft> {
  const packId = archivePackId(target.url);
  checkRecoveryCandidate(context.home, packId, { kind: "link", route: "import", source: context.source, ...(context.entry === undefined ? {} : { entry: context.entry }), parser: Boolean(context.parser) });
  const fetched = await fetchFor(context, target.url);
  const digest = sha256(fetched.bytes);
  if (target.sha256 && digest !== target.sha256) throw new PackdeckError(`archive SHA-256 is ${digest}, not the pinned ${target.sha256}`, "REFUSED");
  await extractArchive(fetched.bytes, context.files, context.totals);
  const draft = describeTree(context.home, context.id, context.source, true, null, packId, target.url.hostname, null, null, null, "", context.totals);
  draft.sourceKind = "archive";
  draft.version = `sha256:${digest}`;
  return keepOnlySkill(draft, target.skill);
}

function skillText(bytes: Buffer): string {
  let text: string;
  try { text = new TextDecoder("utf-8", { fatal: true }).decode(bytes); } catch { throw new PackdeckError("SKILL.md is not UTF-8 text"); }
  text = text.replace(/^\uFEFF/, "");
  if (frontmatterBlock(text) === null) throw new PackdeckError("SKILL.md must start with a --- frontmatter block that is closed by ---");
  return text;
}

function skillFolderName(text: string, fallback: string): string {
  const name = frontmatter(text, "name");
  if (name && isSkillName(name)) return name;
  return isSkillName(fallback) ? fallback : "skill";
}

async function stageSkillFile(context: StageContext, target: Extract<LinkSource, { kind: "skill-file" }>): Promise<ImportDraft> {
  const packId = fileFolderPackId(target.url);
  checkRecoveryCandidate(context.home, packId, { kind: "link", route: "import", source: context.source, ...(context.entry === undefined ? {} : { entry: context.entry }), parser: Boolean(context.parser) });
  const fetched = await fetchFor(context, target.url, { maxBytes: SMALL_FILE_BYTES });
  const text = skillText(fetched.bytes);
  countFile(context.totals, fetched.bytes.length);
  const parts = target.url.pathname.split("/").filter(Boolean);
  const folder = skillFolderName(text, decodeURIComponent(parts.at(-2) ?? "skill"));
  fs.mkdirSync(path.join(context.files, folder), { recursive: true });
  fs.writeFileSync(path.join(context.files, folder, "SKILL.md"), fetched.bytes);
  const draft = describeTree(context.home, context.id, context.source, true, null, packId, target.url.hostname, null, null, null, "", context.totals);
  draft.sourceKind = "skill-file";
  draft.version = `sha256:${sha256(fetched.bytes)}`;
  return draft;
}

async function stageWellKnown(context: StageContext, target: Extract<LinkSource, { kind: "well-known" }>): Promise<ImportDraft> {
  const prefix = target.url.pathname.replace(/\/\.well-known\/(agent-)?skills\/index\.json$/, "");
  const packId = `${target.url.hostname.toLowerCase()}${prefix}`;
  checkRecoveryCandidate(context.home, packId, { kind: "link", route: "import", source: context.source, ...(context.entry === undefined ? {} : { entry: context.entry }), parser: Boolean(context.parser) });
  const index = await fetchFor(context, target.url, { maxBytes: SMALL_FILE_BYTES });
  const parsed = json(index.bytes, "the skills index") as { skills?: unknown };
  if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.skills) || parsed.skills.length > 500) throw new PackdeckError("invalid skills index");
  // Files resolve against where the index was actually read, and every hop must stay on that site.
  const site = index.url.origin;
  const download = async (link: URL) => {
    if (link.origin !== site) throw new PackdeckError("a skills index may only name files on its own site", "REFUSED");
    return (await fetchFor(context, link, { sameOrigin: site })).bytes;
  };
  const entries = (parsed.skills as Record<string, unknown>[]).filter((entry) => !target.skill || entry?.name === target.skill);
  if (target.skill && entries.length === 0) throw new PackdeckError(`no skill named ${target.skill} in this index`, "NOT_FOUND");
  fs.mkdirSync(context.files, { recursive: true });
  const seen = new Set<string>();
  for (const entry of entries) {
    const name = entry && typeof entry === "object" && typeof entry.name === "string" ? entry.name : "";
    if (!isSkillName(name) || seen.has(name.toLowerCase())) throw new PackdeckError(`invalid or repeated skill name in the index: ${JSON.stringify(name)}`);
    seen.add(name.toLowerCase());
    const folder = path.join(context.files, name);
    // The skill's own folder counts toward the entry limit like any other folder.
    countFile(context.totals, 0);
    if (typeof entry.url === "string") {
      const digest = typeof entry.digest === "string" ? /^sha256:([0-9a-f]{64})$/.exec(entry.digest)?.[1] : undefined;
      if (!digest) throw new PackdeckError(`${name} has no sha256 digest in the index`);
      const bytes = await download(checkLink(new URL(entry.url, index.url)));
      if (sha256(bytes) !== digest) throw new PackdeckError(`${name} does not match its digest in the index`, "REFUSED");
      if (entry.type === "skill-md") {
        skillText(bytes);
        countFile(context.totals, bytes.length);
        fs.mkdirSync(folder);
        fs.writeFileSync(path.join(folder, "SKILL.md"), bytes);
      } else if (entry.type === "archive") await extractArchive(bytes, folder, context.totals);
      else throw new PackdeckError(`${name} has an unknown artifact type`);
    } else if (Array.isArray(entry.files) && entry.files.length <= 10000 && entry.files.every((file) => typeof file === "string")) {
      const files = entry.files as string[];
      if (!files.includes("SKILL.md")) throw new PackdeckError(`${name} does not list SKILL.md`);
      const base = new URL(`${encodeURIComponent(name)}/`, index.url);
      // Names that differ only by case or Unicode normalization land on one file on Windows and
      // macOS, so each folded path may have one spelling and one kind. Each folder counts once
      // toward the entry limit when first seen; a known folder's parents are known too, so the
      // walk up stops at the first one.
      const paths = new Map<string, { spelling: string; folder: boolean }>();
      const claim = (spelling: string, folder: boolean) => {
        const key = spelling.normalize("NFC").toLowerCase();
        const earlier = paths.get(key);
        if (earlier && (earlier.spelling !== spelling || !earlier.folder || !folder)) throw new PackdeckError(`${name} lists duplicate or case-colliding names: ${spelling}`);
        if (earlier) return false;
        paths.set(key, { spelling, folder });
        if (folder) countFile(context.totals, 0);
        return true;
      };
      for (const file of files) {
        const segments = safeSegments(file);
        for (let depth = segments.length - 1; depth > 0; depth--) if (!claim(segments.slice(0, depth).join("/"), true)) break;
        claim(segments.join("/"), false);
        const bytes = await download(new URL(segments.map(encodeURIComponent).join("/"), base));
        countFile(context.totals, bytes.length);
        const destination = path.join(folder, ...segments);
        fs.mkdirSync(path.dirname(destination), { recursive: true });
        fs.writeFileSync(destination, bytes, { flag: "wx" });
      }
      skillText(fs.readFileSync(path.join(folder, "SKILL.md")));
    } else throw new PackdeckError(`${name} has no files or artifact in the index`);
  }
  const draft = describeTree(context.home, context.id, context.source, true, null, packId, target.url.hostname, null, null, null, "", context.totals);
  // A file-list index pins no file bytes, so the version is the reviewed snapshot's own hash and
  // the index digest is kept beside it as where that snapshot came from.
  draft.sourceKind = "well-known";
  draft.version = `sha256:${draft.hash}`;
  draft.provenance = `index sha256:${sha256(index.bytes)}`;
  return keepOnlySkill(draft, target.skill);
}

function marketplace(url: URL, bytes: Buffer) {
  return marketplaceEntries(url, json(bytes, "the marketplace file"));
}

async function resolveStage(context: StageContext, parsed: LinkSource, entry: string | undefined): Promise<ImportDraft> {
  if (parsed.kind === "marketplace") {
    // A marketplace file kept in a GitHub repository is read from the commit Git fetches, which
    // then chooses the entry; any other marketplace file is read once and chosen from directly.
    const repository = marketplaceRepository(parsed.url, entry ?? "");
    let draft: ImportDraft;
    if (repository) draft = await stageGit(context, repository);
    else {
      const found = marketplace(parsed.url, (await fetchFor(context, rawGithubFile(parsed.url), { maxBytes: SMALL_FILE_BYTES })).bytes).find((item) => item.name === entry);
      if (!found) throw new PackdeckError(`the marketplace has no entry named ${entry}`, "NOT_FOUND");
      if (!found.stage) throw new PackdeckError(`${found.name}: ${found.refused}`, "REFUSED");
      draft = await resolveStage(context, found.stage, undefined);
    }
    return { ...draft, sourceKind: `marketplace ${draft.sourceKind}` };
  }
  if (entry !== undefined) throw new PackdeckError("--entry is only for marketplace links", "INVALID_USAGE");
  if (parsed.kind === "skills-sh") {
    const page = await fetchFor(context, parsed.url, { maxBytes: 4 * SMALL_FILE_BYTES });
    const listed = skillsShRepository(page.bytes.toString("utf8"), parsed.owner, parsed.repo, parsed.skill);
    const draft = await stageGit(context, githubRepo(listed.owner, listed.repo, { skill: listed.skill }));
    return { ...draft, sourceKind: "skills.sh git" };
  }
  if (parsed.kind === "git") return stageGit(context, parsed);
  if (parsed.kind === "archive") return stageArchive(context, parsed);
  if (parsed.kind === "skill-file") return stageSkillFile(context, parsed);
  return stageWellKnown(context, parsed);
}

// How often (ms) an import looks for its cancel marker. It opens no fs.watch: on macOS every fs.watch in a process shares
// one event stream, and opening or closing one drops changes that the desktop app's live watcher, in this same process,
// has yet to report.
const CANCEL_POLL_MS = 25;

export async function stageImport(home: string, source: string, started?: (id: string) => void, options: StageOptions = {}): Promise<ImportDraft | CatalogListing> {
  const { chosen } = options;
  const parsed = chosen?.parsed ?? parseLink(source);
  const network = options.network ?? {};
  if (parsed.kind === "marketplace" && options.entry === undefined) {
    const entries = marketplace(parsed.url, (await fetchPublic(rawGithubFile(parsed.url), network, { maxBytes: SMALL_FILE_BYTES })).bytes);
    return { kind: "catalog", source, entries: entries.map(({ stage, ...entry }) => ({ ...entry, stageable: stage !== null })) };
  }
  fs.mkdirSync(home, { recursive: true });
  withWriteLock(home, () => cleanExpiredDrafts(home));
  const id = randomUUID();
  const dir = directory(home, id);
  const files = path.join(dir, "files");
  const cancelFile = path.join(dir, "cancel");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "running"), JSON.stringify({ pid: process.pid, started: Date.now() }));
  const controller = new AbortController();
  let cancelPoll: NodeJS.Timeout | undefined;
  const abort = (reason: PackdeckError) => {
    if (controller.signal.aborted) return;
    clearInterval(cancelPoll);
    controller.abort(reason);
  };
  const cancelled = () => { if (fs.existsSync(cancelFile)) abort(new PackdeckError("import cancelled")); };
  // One deadline covers the whole stage: every lookup, download and Git command.
  const begun = Date.now();
  const cleanups: (() => void)[] = [];
  const deadline = setTimeout(() => abort(new PackdeckError("import took too long")), FETCH_TIMEOUT_MS);
  const withdrawn = () => abort(chosen!.signal.reason as PackdeckError);
  chosen?.signal.addEventListener("abort", withdrawn, { once: true });
  try {
    if (chosen?.signal.aborted) withdrawn();
    started?.(id);
    cancelled();
    if (!controller.signal.aborted) cancelPoll = setInterval(cancelled, CANCEL_POLL_MS);
    // Git never reads the person's own configuration or credentials: HOME points at the draft
    // folder, the system configuration is skipped, repository discovery stops at the draft
    // folder, and nothing may prompt.
    const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, TMP: process.env.TMP, HOME: dir, USERPROFILE: dir, GIT_CONFIG_NOSYSTEM: "1", GIT_ATTR_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0", GIT_ASKPASS: "", SSH_ASKPASS: "", GCM_INTERACTIVE: "never", GIT_LFS_SKIP_SMUDGE: "1", GIT_NO_REPLACE_OBJECTS: "1", GIT_PROTOCOL_FROM_USER: "0", GIT_CEILING_DIRECTORIES: path.dirname(dir), LC_ALL: "C" };
    // Output past maxBuffer stops Git and fails the command with Node's own code for that.
    const git = (args: string[], cwd?: string, maxBuffer = 1024 * 1024, extraEnv?: NodeJS.ProcessEnv, onLine?: (line: string) => void) => new Promise<string>((resolve, reject) => {
      if (controller.signal.aborted) return reject(stopReason(controller.signal));
      const child = spawn("git", args, { env: { ...env, ...extraEnv }, cwd, windowsHide: true, detached: process.platform !== "win32", stdio: ["ignore", "pipe", "pipe"] });
      const kept: Buffer[] = [];
      const text = new StringDecoder("utf8");
      let size = 0;
      let partial = "";
      let stderr = "";
      let failure: Error | null = null;
      child.stdout.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > maxBuffer) {
          failure ??= Object.assign(new Error(`git ${args.at(-1)}: output over ${maxBuffer} bytes`), { code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" });
          stop();
          return;
        }
        if (!onLine) return void kept.push(chunk);
        const lines = (partial + text.write(chunk)).split("\n");
        partial = lines.pop()!;
        for (const line of lines) onLine(line.replace(/\r$/, ""));
      });
      child.stderr.on("data", (chunk: Buffer) => { if (stderr.length < 65536) stderr += chunk.toString("utf8"); });
      child.on("error", (error) => { failure ??= error; });
      child.on("close", (code, signal) => {
        controller.signal.removeEventListener("abort", stop);
        if (controller.signal.aborted) return reject(stopReason(controller.signal));
        if (failure) return reject(Object.assign(failure, { stderr }));
        if (code !== 0) return reject(Object.assign(new Error(`Command failed: git ${args.join(" ")}\n${stderr}`), { code, signal, stderr }));
        if (onLine && (partial += text.end())) onLine(partial.replace(/\r$/, ""));
        resolve(Buffer.concat(kept).toString("utf8"));
      });
      const stop = () => {
        if (!child.pid || child.exitCode !== null) return;
        if (process.platform === "win32") {
          const stopped = spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
          if (stopped.status !== 0) child.kill();
        } else {
          try { process.kill(-child.pid, "SIGTERM"); } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ESRCH") child.kill();
          }
        }
      };
      controller.signal.addEventListener("abort", stop, { once: true });
    });
    const { link, part } = splitLinkPart(source);
    // An archive's or a skills site's part is its pin or skill, and a saved marketplace link ends in its entry's name.
    const partIsUsed = parsed.kind === "archive" || parsed.kind === "well-known" || part === options.entry;
    // A saved source that still ends in a part was fetched without it. The same text gives the same copy again, whatever
    // the repository has named since; a newly given part is saved only as the version it chose.
    const recorded = options.recorded || (part !== undefined && loadPacks(home).some((pack) => pack.source === source));
    if (recorded && parsed.kind === "git") delete parsed.version;
    const given = partIsUsed || recorded ? source : link;
    const context: StageContext = { home, id, dir, files, source: options.entry === undefined ? given : marketplaceSource(given, options.entry), ...(partIsUsed || part === undefined ? {} : { ignoredLinkPart: part }), network, signal: controller.signal, abort, totals: { files: 0, bytes: 0, deadline: begun + FETCH_TIMEOUT_MS, signal: controller.signal, cancelFile }, ...(chosen ? { origin: chosen.origin, parser: true } : {}), ...(options.entry === undefined ? {} : { entry: options.entry }), received: 0, git, cleanups };
    const draft = await resolveStage(context, parsed, options.entry);
    if (chosen) draft.parserSource = true;
    if (context.ignoredLinkPart !== undefined) draft.ignoredLinkPart = context.ignoredLinkPart;
    if (options.entry !== undefined) draft.catalogEntry = options.entry;
    const existing = assertCanImportDraft(home, draft);
    if (existing) assertRestoredSkills(home, existing, draft.choices, files);
    const retained = withRetention(home, draft, () => inTime(context.totals));
    draft.checks = runChecks(home, draft, retained, () => inTime(context.totals));
    cancelled();
    // Hashing and skill discovery run without yielding, so the timer may not have fired yet.
    if (Date.now() - begun > FETCH_TIMEOUT_MS) abort(new PackdeckError("import took too long"));
    if (controller.signal.aborted) throw stopReason(controller.signal);
    (chosen?.commit ?? ((keep) => keep()))(() => save(home, draft));
    fs.rmSync(path.join(dir, "running"), { force: true });
    if (!fs.existsSync(dir) || fs.existsSync(cancelFile)) throw new PackdeckError("import cancelled");
    return draft;
  } catch (error) {
    removeTree(dir, true);
    if (controller.signal.aborted) throw stopReason(controller.signal);
    throw error;
  } finally {
    clearTimeout(deadline);
    clearInterval(cancelPoll);
    for (const cleanup of cleanups) cleanup();
    chosen?.signal.removeEventListener("abort", withdrawn);
  }
}

export function stageFolder(home: string, source: string, started?: (id: string) => void) {
  cleanExpiredDrafts(home);
  let original: string;
  try {
    original = fs.realpathSync.native(source);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new PackdeckError(`folder not found: ${source}`, { cause: error, code: "NOT_FOUND" });
    throw error;
  }
  if (!fs.statSync(original).isDirectory()) throw new PackdeckError("choose a folder", "INVALID_USAGE");
  const homePath = resolveLinks(home);
  if (insideSource(homePath, original)) throw new PackdeckError("the library cannot be inside the source folder", "REFUSED");
  const packs = loadPacks(home);
  const rawResolved = path.resolve(source);
  const matched = findMatchingLocalCopyPack(home, packs, rawResolved, original);
  const packId = matched?.id ?? path.basename(original);
  const existing = checkRecoveryCandidate(home, packId, { kind: "folder", route: "import", source: original });
  const id = randomUUID();
  const dir = directory(home, id);
  fs.mkdirSync(dir, { recursive: true });
  try {
    fs.writeFileSync(path.join(dir, "running"), JSON.stringify({ pid: process.pid, started: Date.now() }));
    started?.(id);
    const before = treeHash(original);
    fs.cpSync(original, path.join(dir, "files"), { recursive: true, filter: (entry) => path.basename(entry) !== ".git" });
    if (treeHash(original) !== before) throw new PackdeckError("source changed; stage again", "CONFLICT");
    const draft = describeTree(home, id, original, false, before, packId, packId, null, null, null, "");
    if (draft.hash !== before) throw new PackdeckError("source changed; stage again", "CONFLICT");
    if (existing) assertRestoredSkills(home, existing, draft.choices, path.join(dir, "files"));
    draft.checks = runChecks(home, draft, withRetention(home, draft));
    save(home, draft);
    fs.rmSync(path.join(dir, "running"));
    return draft;
  } catch (error) {
    removeTree(dir, true);
    throw error;
  }
}

export function inspectImport(home: string, id: string) {
  const dir = directory(home, id);
  if (fs.existsSync(path.join(dir, "running"))) {
    if (!runningAlive(dir)) {
      removeTree(dir, true);
      return { kind: "import" as const, id, state: "failed" };
    }
    return { kind: "import" as const, id, state: fs.existsSync(path.join(dir, "cancel")) ? "cancelling" : "running" };
  }
  const draft = read(home, id);
  withRetention(home, draft);
  return draft;
}

// A staged path as the disk spells it, or as given when nothing is there to spell it.
function onDisk(files: string, relative: string): string {
  try {
    return fs.realpathSync.native(path.join(files, relative));
  } catch {
    return path.resolve(files, relative);
  }
}

// Validate and confirm share this list, so a link validate refuses is one confirm would save.
function leftOut(draft: ImportDraft, selection: string[]): string[] {
  return [...draft.choices.filter((choice) => !selection.includes(choice.code)).map((choice) => choice.folder), ...(draft.hidden ?? [])];
}

export function validateImport(home: string, id: string, value: unknown) {
  return validated(home, id, value).draft;
}

// Validates the draft and returns with it the plugin part files Save keeps for that selection, so confirm saves the
// files the checks looked at.
function validated(home: string, id: string, value: unknown, write = true): { draft: ImportDraft; retained: string[] } {
  const dir = directory(home, id);
  if (fs.existsSync(path.join(dir, "running"))) {
    if (runningAlive(dir)) throw new PackdeckError("import is still running", "REFUSED");
    if (write) removeTree(dir, true);
    throw new PackdeckError("import was interrupted; stage again", "CONFLICT");
  }
  const draft = read(home, id);
  if (Date.now() > draft.expires) throw new PackdeckError("preview expired; stage again", "CONFLICT");
  if (draft.originalHash !== null && treeHash(draft.source) !== draft.originalHash) throw new PackdeckError("source changed; stage again", "CONFLICT");
  if (treeHash(path.join(directory(home, id), "files")) !== draft.hash) throw new PackdeckError("preview changed; stage again", "CONFLICT");
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new PackdeckError("invalid draft", "INVALID_USAGE");
  const input = value as Record<string, unknown>;
  if (Object.keys(input).some((key) => key !== "selection") || !Array.isArray(input.selection) || input.selection.length > draft.choices.length || input.selection.some((code) => typeof code !== "string")) throw new PackdeckError("invalid draft", "INVALID_USAGE");
  const selection = input.selection as string[];
  if (new Set(selection).size !== selection.length || selection.some((code) => !draft.choices.some((choice) => choice.code === code))) throw new PackdeckError("invalid selection", "INVALID_USAGE");
  if (draft.choices.length > 0 && selection.length === 0) throw new PackdeckError("select at least one skill", "INVALID_USAGE");
  const selected = draft.choices.filter((choice) => selection.includes(choice.code));
  const files = path.join(directory(home, id), "files");
  // Each path as the disk spells it, compared exactly as confirm's copy filter compares the folders it walks: a
  // folder that tells case apart may hold Nested beside nested, and folding case here would join them.
  const canonical = (relative: string) => fs.realpathSync.native(path.join(files, relative));
  const links = draft.links.map(canonical);
  const within = (child: string, parent: string) => child === parent || child.startsWith(parent + path.sep);
  // Only links confirm would save are refused: confirm skips a skill left out that sits inside a chosen one.
  const omitted = leftOut(draft, selection).map(canonical);
  if (selected.some((choice) => {
    const folder = canonical(choice.folder);
    return links.some((link) => within(link, folder) && !omitted.some((skipped) => skipped !== folder && within(skipped, folder) && within(link, skipped)));
  })) throw new PackdeckError("links are not allowed inside selected skills", "REFUSED");
  const names = selected.map((choice) => skillLinkName(choice.name).toLowerCase());
  if (new Set(names).size !== names.length) throw new PackdeckError("selected skills have conflicting names", "CONFLICT");
  const existing = assertCanImportDraft(home, draft);
  if (existing) assertRestoredSkills(home, existing, selected, undefined, draft.choices);
  checkPackSlot(home, draft.packId);
  draft.selection = selection;
  const retained = withRetention(home, draft);
  draft.checks = runChecks(home, draft, retained);
  if (write) save(home, draft);
  return { draft, retained: retained.files };
}

// Whether confirm would save this draft now, and what it would add, with nothing written or removed. A string says why
// it would not.
export function previewImport(home: string, id: string): { pack: ReturnType<typeof importRecord>; stamp: string } | string {
  try {
    const dir = directory(home, id);
    // Asked before the draft is read, since a draft still being staged has no draft.json yet.
    if (fs.existsSync(path.join(dir, "running"))) return runningAlive(dir) ? "import is still running" : "import was interrupted; stage again";
    const { selection } = read(home, id);
    if (!selection) return "choose its skills first";
    const { draft } = validated(home, id, { selection }, false);
    if (draft.checks!.blocked) return `fix or drop the blockers first: ${describeBlockers(draft.checks!)}`;
    return { pack: importRecord(draft, dir, packDir(home, draft.packId)), stamp: `${draft.hash} ${selection.join(",")}` };
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

export function keepImportSafety(home: string, id: string, stamp: ImportDraft, safety: AutomaticSafety): ImportDraft {
  const draft = read(home, id);
  if (draft.hash !== stamp.hash || JSON.stringify(draft.selection) !== JSON.stringify(stamp.selection)) return draft;
  const next = { ...draft, automaticSafety: safety };
  save(home, next);
  return next;
}

export function checkImport(home: string, id: string, review?: { kind: "security" | "compatibility"; reply: unknown }, send?: unknown) {
  const dir = directory(home, id);
  if (fs.existsSync(path.join(dir, "running"))) {
    if (runningAlive(dir)) throw new PackdeckError("import is still running", "REFUSED");
    removeTree(dir, true);
    throw new PackdeckError("import was interrupted; stage again", "CONFLICT");
  }
  const draft = read(home, id);
  if (Date.now() > draft.expires) throw new PackdeckError("preview expired; stage again", "CONFLICT");
  if (treeHash(path.join(dir, "files")) !== draft.hash) throw new PackdeckError("preview changed; stage again", "CONFLICT");
  let checks = runChecks(home, draft, withRetention(home, draft));
  if (review) checks = attachReview(checks, review.kind, review.reply, pluginEffects(home).prompts);
  draft.checks = checks;
  save(home, { ...draft, ...withSend(draft, send) });
  return { id, kind: "import" as const, selection: draft.selection, ...checks };
}

// The files a review request may share: the skill files of the chosen skills (all of them before a selection),
// without the nested skills left out, those a source@skill import hides included. The file-sharing answer allows skill files only, so a license, manifest or
// other plugin part stays on this computer.
export function reviewFilesOfImport(home: string, id: string) {
  const dir = directory(home, id);
  if (fs.existsSync(path.join(dir, "running"))) {
    if (runningAlive(dir)) throw new PackdeckError("import is still running", "REFUSED");
    removeTree(dir, true);
    throw new PackdeckError("import was interrupted; stage again", "CONFLICT");
  }
  const draft = read(home, id);
  if (Date.now() > draft.expires) throw new PackdeckError("preview expired; stage again", "CONFLICT");
  const files = path.join(dir, "files");
  if (treeHash(files) !== draft.hash) throw new PackdeckError("preview changed; stage again", "CONFLICT");
  const chosen = draft.selection ?? draft.choices.map((choice) => choice.code);
  // Git writes a link as a plain file holding its target, a path that may name a place on the author's computer.
  const links = new Set((draft.links ?? []).map((link) => link.replaceAll("\\", "/")));
  const parts = partFilesOf(home, draft);
  // A skill a source@skill import hides owns its folder as any nested skill does, and is never chosen.
  const owners = [...draft.choices, ...(draft.hidden ?? []).map((folder, index) => ({ code: `hidden-${index + 1}`, folder }))];
  const wanted = listTree(files).filter((relative) => !links.has(relative) && skillFileOf(owners, relative, chosen, parts, false, draft.subpath));
  return { draft, skills: chosen, ...shareFiles(files, wanted) };
}

// Files at the top of a source that belong to the plugin or the repository rather than to a skill kept there, by
// convention, whether or not the checks found a manifest: licenses, plugin manifests, tool server settings, and
// commands, subagents and hooks. A plugin folder such as .claude-plugin belongs to its plugin wherever it sits.
const SOURCE_PART = /^(?:(?:licen[cs]e|copying|notice)(?:[.-][^/]*)?|plugin\.json|\.mcp\.json|\.lsp\.json)$|^(?:commands|agents|hooks)\//i;
const PLUGIN_FOLDER = /(?:^|\/)\.(?:claude|codex|cursor|grok)-plugin(?:\/|$)/i;

// True when the file sits in a chosen skill's folder and is not a plugin part; a file of a nested skill belongs to
// that nested skill only. parts are the files the checks read as plugin parts (partFilesOf), wherever they sit; the
// conventional parts at the top stay out too, since a source without a manifest the checks can read still has them.
// They stay out before any skill owns them, so a SKILL.md inside commands/, agents/ or hooks/ does not bring that
// folder in. A skill build is known to hold one skill and nothing else, so standalone is true for it and its folder
// may be named commands, agents or hooks. root is the folder the source was imported from, such as a repository's
// subfolder, whose files keep their repository paths: the conventional parts sit at the top of that folder.
export function skillFileOf(choices: { code: string; folder: string }[], relative: string, chosen: string[], parts: Set<string>, standalone = false, root = ""): boolean {
  const top = root.replaceAll("\\", "/").replace(/^\/+|\/+$/g, "");
  const local = top && relative.startsWith(`${top}/`) ? relative.slice(top.length + 1) : relative;
  if (parts.has(relative) || PLUGIN_FOLDER.test(relative) || (!standalone && (SOURCE_PART.test(local) || partConfigName(path.posix.basename(relative).toLowerCase())))) return false;
  const inside = (folder: string) => folder === "" || relative === folder || relative.startsWith(folder + "/");
  const owner = choices.filter((choice) => inside(choice.folder)).sort((left, right) => right.folder.length - left.folder.length)[0];
  return owner !== undefined && chosen.includes(owner.code);
}

export type StudioSource = { root: string; standalone: boolean; skills?: string[]; held?: string[]; subpath?: string; gitId?: string };

// Read declaration paths, never the programs they name. The local declaration budget is
// independent of the selected skill's content budget, including for sibling declarations.
export function studioOwnership(root: string, boundary: string, pack?: StudioSource) {
  const source = pack?.root ?? boundary;
  const refused = new PackdeckError("could not verify which files belong to this skill");
  const local = (file: string) => path.relative(source, file).split(path.sep).join("/");
  const folder = local(root);
  if (folder === ".." || folder.startsWith("../") || path.isAbsolute(folder) || !routeLeaf(root, boundary)?.isDirectory()) throw refused;
  const subpath = pack?.subpath ?? "";
  if (subpath && (local(path.resolve(source, subpath)) !== subpath || (folder !== subpath && !folder.startsWith(`${subpath}/`)))) throw refused;
  const sourceTops = [subpath];
  const seen = new Map<string, fs.BigIntStats | null>();
  const configs = new Map<string, string>();
  let remaining = 128 * 1024;
  const config = (file: string) => {
    if (seen.has(file)) return;
    // Every folder passed is asked for each manifest, so the limit grows with their list: a pack does not stop fitting
    // because Packdeck learned another agent's manifest.
    if (seen.size >= 512 * MANIFESTS.length) throw refused;
    const stat = routeLeaf(file, boundary);
    seen.set(file, stat);
    if (!stat && missingPlainly(file, boundary)) return;
    if (!stat?.isFile() || stat.nlink !== 1n || stat.size > remaining) throw refused;
    const bytes = Buffer.alloc(Number(stat.size) + 1);
    const count = readPlain(file, boundary, stat, (fd) => fs.readSync(fd, bytes, 0, bytes.length, null));
    if (count !== bytes.length - 1) throw refused;
    remaining -= count;
    const text = bytes.toString("utf8", 0, count);
    if (path.basename(file) === "plugin.json") {
      let manifest: unknown;
      try { manifest = JSON.parse(text); } catch { throw refused; }
      if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) throw refused;
    }
    configs.set(local(file), text);
  };
  const ancestors = new Set<string>();
  for (let at = path.resolve(root), depth = 0; ; at = path.dirname(at)) {
    if (++depth > 64) throw refused;
    ancestors.add(at);
    // Older Git packs stored the source folder only as a suffix of their id. Apply
    // exclusions at every matching ancestor rather than guessing where the repo name ends.
    if (pack?.subpath === undefined && pack?.gitId?.endsWith(`/${local(at)}`)) sourceTops.push(local(at));
    for (const file of [...MANIFESTS, "hooks/hooks.json", ".mcp.json", "mcp.json", "mcp_config.json", ".lsp.json", "hooks.json"]) config(path.join(at, file));
    if (at === path.resolve(source)) break;
  }
  const targets = declaredPartTargets(configs);
  let entries = 0;
  const reader = new class extends PackReader {
    override read(file: string) {
      config(file);
      const text = configs.get(local(file));
      return text === undefined ? null : Buffer.from(text);
    }
    override list(dir: string) {
      const stat = routeLeaf(dir, boundary);
      if (!stat && missingPlainly(dir, boundary)) return [];
      if (!stat?.isDirectory() || local(dir).split("/").length > 64) throw refused;
      const prior = seen.get(dir);
      if (prior !== undefined && (!prior || !sameEntry(prior, stat))) throw refused;
      seen.set(dir, stat);
      const listing = fs.opendirSync(dir);
      const children: fs.Dirent[] = [];
      try {
        if (!sameEntry(stat, routeLeaf(dir, boundary))) throw refused;
        for (let item = listing.readSync(); item; item = listing.readSync()) {
          if (++entries > 512 || item.isSymbolicLink()) throw refused;
          children.push(item);
        }
      } finally { listing.closeSync(); }
      return children;
    }
    // Ownership is decided from every declaration, so a folder that refuses listing stops the check instead of being
    // named and skipped as an ordinary pack inventory does.
    override listFolder(dir: string) {
      return this.list(dir);
    }
  }(source);
  const named = new Set<string>();
  const inspect = (base: string, skills: string[], skillsOnly: boolean) => {
    const files = skills.map((dir) => path.relative(base, path.join(dir, "SKILL.md")).split(path.sep).join("/"));
    const parts = readPluginParts("studio", base, source, reader, files, skillsOnly, {
      declarationsOnly: true, declares: () => false, takes: () => true,
    });
    for (const file of [...parts.skills, ...parts.commands, ...parts.agents]) {
      if (!file.written || file.unreadable.length) throw refused;
    }
    for (const file of parts.declarations) targets.add(local(path.join(base, file)));
    for (const part of [...parts.hooks, ...parts.servers]) {
      for (const file of part.named) named.add(local(path.join(base, file)));
    }
  };
  // Only an enclosing root can name a file here. Group declarations by their own
  // nearest manifest, including loose ancestor skills whose own folder is their root.
  const plugin = pluginRootOf(source, root, reader);
  const groups = new Map<string, string[]>();
  if (plugin) groups.set(plugin, []);
  // Installed trees have no saved declaration inventory. Only an enclosing plugin
  // can give sibling skills a common launch root, so never walk unrelated installs.
  const installedSkills = () => {
    const skills = new Set<string>();
    let outer: string | undefined;
    for (const dir of ancestors) {
      if (MANIFESTS.some((name) => configs.has(local(path.join(dir, name))))) {
        groups.set(dir, []);
        outer = dir;
      }
      if (dir !== root && reader.read(path.join(dir, "SKILL.md"))) skills.add(dir);
    }
    const visit = (dir: string) => {
      for (const entry of reader.list(dir)) {
        if (entry.isDirectory()) visit(path.join(dir, entry.name));
        else if (entry.name === "SKILL.md") skills.add(dir);
      }
    };
    if (outer) {
      if (pack?.held?.some((dir) => dir === outer || dir.startsWith(outer + path.sep))) throw refused;
      visit(outer);
    }
    return skills;
  };
  for (const dir of pack?.skills ?? installedSkills()) {
    if (dir === root || (!plugin && !ancestors.has(dir))) continue;
    const base = pluginRootOf(source, dir, reader);
    if (base && ancestors.has(base)) {
      if (!groups.has(base)) groups.set(base, []);
      groups.get(base)!.push(dir);
    } else if (!base && ancestors.has(dir)) inspect(dir, [dir], true);
  }
  for (const [base, skills] of groups) inspect(base, skills, false);
  const entryPoint = (text: string) => {
    const file = path.join(root, "SKILL.md");
    configs.set(local(file), text);
    seen.set(file, routeLeaf(file, boundary));
    inspect(plugin ?? root, [root], true);
  };
  const choices = [{ code: "selected", folder }];
  const owns = (file: string, directory: boolean) => {
    const relative = local(file);
    if (partConfigName(path.basename(file))) return false;
    for (let at = relative; ; at = path.posix.dirname(at)) {
      if (targets.has(at) || (named.has(at) && file !== path.join(root, "SKILL.md"))) return false;
      if (at === ".") break;
    }
    if (directory && ["SKILL.md", ...MANIFESTS].some((entry) => routeLeaf(path.join(file, entry), boundary))) return false;
    return sourceTops.every((top) => skillFileOf(choices, directory ? `${relative}/` : relative, ["selected"], targets, pack?.standalone, top));
  };
  const verify = () => {
    for (const [file, stat] of seen) if (stat ? !sameEntry(stat, routeLeaf(file, boundary)) : !missingPlainly(file, boundary)) throw refused;
  };
  return { owns, verify, entryPoint };
}

function importRecord(draft: ImportDraft, dir: string, target: string) {
  const sourceFiles = path.join(dir, "files");
  const files = path.join(target, "files");
  const selected = draft.choices.filter((choice) => draft.selection!.includes(choice.code));
  const selectedRoot = path.resolve(sourceFiles, draft.subpath);
  const folders = selected.map((choice) => path.relative(selectedRoot, path.resolve(sourceFiles, choice.folder)));
  const described = describePack(sourceFiles, draft.packId, draft.source, draft.publicSource ? draft.packId.split("/")[0] : draft.packId, draft.commit, draft.branch, draft.defaultBranch, folders, draft.subpath || null);
  // Only a plugin that brings parts may join a profile whole without a skill.
  return { ...described, ...(draft.refKind ? { refKind: draft.refKind } : {}), ...(draft.version && draft.version !== draft.commit ? { version: draft.version } : {}), ...(draft.provenance ? { provenance: draft.provenance } : {}), skills: selected.map((choice) => ({ packId: draft.packId, name: choice.name, author: choice.author, directory: path.join(files, choice.folder) })), libraryOnly: draft.choices.length === 0 && (draft.pluginParts?.kept.length ?? 0) === 0 };
}

export function confirmImport(home: string, id: string, roots: () => Iterable<string>, folderRoots?: WholeFolderRoots) {
  const draft = read(home, id);
  if (!draft.selection) throw new PackdeckError("validate the draft first", "REFUSED");
  const { draft: valid, retained: keptParts } = validated(home, id, { selection: draft.selection });
  if (valid.checks!.blocked) throw new PackdeckError(`fix or drop the blockers first: ${describeBlockers(valid.checks!)}`, "REFUSED");
  const dir = directory(home, id);
  const sourceFiles = path.join(dir, "files");
  ensureHome(home);
  checkImportSlot(home, valid.packId, roots, "locked");
  const target = packDir(home, valid.packId);
  // Pack IDs come from links, so the saved pack is checked to land directly inside the library.
  if (path.dirname(target) !== path.join(home, "library")) throw new PackdeckError("invalid pack id", "INVALID_USAGE");
  const existingBefore = assertCanImportDraft(home, valid);
  const restoreBinding = existingBefore ? bindLostCopySlot(home, existingBefore) : null;
  const selected = valid.choices.filter((choice) => valid.selection!.includes(choice.code));
  const pack: import("./types.ts").PackRecord = importRecord(valid, dir, target);
  const temporary = fs.mkdtempSync(path.join(path.resolve(home), ".publish-"));
  try {
    const output = path.join(temporary, "files");
    fs.mkdirSync(output);
    const unselected = new Set(leftOut(valid, valid.selection!).map((folder) => path.resolve(sourceFiles, folder)));
    for (const choice of selected) {
      const from = path.resolve(sourceFiles, choice.folder);
      if (from !== sourceFiles && !from.startsWith(sourceFiles + path.sep)) throw new PackdeckError("skill is outside the source", "REFUSED");
      const to = path.resolve(output, choice.folder);
      if (to !== output && !to.startsWith(output + path.sep)) throw new PackdeckError("skill is outside the source", "REFUSED");
      fs.mkdirSync(path.dirname(to), { recursive: true });
      fs.cpSync(from, to, { recursive: true, filter: (entry) => entry === from || (path.basename(entry).toLowerCase() !== ".git" && !unselected.has(path.resolve(entry))) });
    }
    if (valid.license) fs.copyFileSync(path.join(sourceFiles, valid.license), path.join(output, valid.license));
    for (const relative of keptParts) {
      const to = path.join(output, relative);
      fs.mkdirSync(path.dirname(to), { recursive: true });
      fs.copyFileSync(path.join(sourceFiles, relative), to);
    }
    if (valid.choices.length === 0) {
      for (const manifest of valid.manifests) {
        const targetManifest = path.join(output, manifest);
        fs.mkdirSync(path.dirname(targetManifest), { recursive: true });
        fs.copyFileSync(path.join(sourceFiles, manifest), targetManifest);
      }
    }
    if (treeHash(sourceFiles) !== valid.hash) throw new PackdeckError("preview changed; stage again", "CONFLICT");
    if (valid.originalHash !== null && treeHash(valid.source) !== valid.originalHash) throw new PackdeckError("source changed; stage again", "CONFLICT");
    const gitTrees = selected.flatMap(({ folder, gitTree }) => gitTree ? [{
      folder, sha: gitTree,
      ...([...unselected].some((left) => insideSource(left, path.resolve(sourceFiles, folder))) ? { filtered: true as const } : {}),
    }] : []);
    pack.refresh = {
      kind: valid.parserSource ? "parser" : "import", digest: writeDigest(output), entry: valid.catalogEntry,
      ...(valid.gitRemote ? { gitRemote: valid.gitRemote } : {}),
      ...(gitTrees.length > 0 ? { gitTrees } : {}),
    };
    atomicWrite(path.join(temporary, "pack.json"), JSON.stringify(pack, null, 2) + "\n");
    checkPackSlot(home, valid.packId);
    const existing = assertCanImportDraft(home, valid);
    if (restoreBinding) {
      if (!existing) throw new PackdeckError(`${valid.packId} changed while staging; try again`, "CONFLICT");
      assertRestoredSkills(home, restoreBinding.record, selected, output, valid.choices);
      commitRecoveredPack(home, valid.packId, temporary, restoreBinding, () => assertProfilesCompatibleWithPack(home, pack, folderRoots));
    } else {
      if (existing) throw new PackdeckError(`${valid.packId} changed while staging; try again`, "CONFLICT");
      assertProfilesCompatibleWithPack(home, pack, folderRoots);
      replacePluginPath(target, temporary);
    }
  } finally {
    removeTree(temporary, true);
  }
  try {
    replacePluginPath(dir);
    return pack;
  } catch {
    if (pluginWriteActive()) throw new PackdeckError(`the draft ${id} could not be consumed`);
    return { ...pack, cleanupWarning: `Saved; cancel draft ${id} to remove its scratch` };
  }
}

export function cancelImport(home: string, id: string) {
  const dir = directory(home, id);
  if (fs.existsSync(path.join(dir, "running"))) {
    if (!runningAlive(dir)) {
      removeTree(dir, true);
      return { cancelled: true };
    }
    try {
      fs.writeFileSync(path.join(dir, "cancel"), "");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      return { cancelled: true };
    }
    if (fs.existsSync(path.join(dir, "running"))) return { cancelling: true };
  }
  removeTree(dir, true);
  return { cancelled: true };
}
