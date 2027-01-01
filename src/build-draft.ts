import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { attachReview, describeBlockers } from "./checks.ts";
import { AGENTS } from "./compatibility.ts";
import { cleanExpiredDrafts, DRAFT_LIFETIME_MS, withSend } from "./draft-lifecycle.ts";
import { agentLabels, AMBIGUOUS_PATH, ambiguousPathIn, assertNoCredential, filesText, findingsText, finishRequest, restoreCleanedLines, safePathLabel, shareFiles, type DraftRequest, type SharedFile } from "./draft-requests.ts";
import { describeTree, directory, keptPartKinds, listTree, studioOwnership, partFilesOf, runChecks, skillFileOf, treeHash, withMods, type ImportDraft } from "./import-draft.ts";
import { lineDiff, type DiffRow } from "./line-diff.ts";
import { packDir, routeLeaf, sameEntry } from "./paths.ts";
import { MANIFESTS } from "./plugin-parts.ts";
import { pluginEffects } from "./plugins.ts";
import { getPrompt, promptVersions } from "./prompts.ts";
import { checkReplyPaths, FILES_REPLY_LIMITS, parseFilesReply, parseReplyText, type FilesReply } from "./replies.ts";
import { removeTree } from "./remove-tree.ts";
import { frontmatter, frontmatterBlock } from "./skills.ts";
import { checkPackSlot, describePack, fileStep, loadPacks, loadSettings, PackdeckError } from "./store.ts";
import { atomicWrite } from "./transaction.ts";
import type { AgentId, PackRecord } from "./types.ts";

export type BuildKind = "skill" | "plugin";

export const BUILT_SOURCE = "built with AI";
export const BUILT_AUTHOR = "Built with AI";
const COPY_SOURCE = "local copy";
const COPY_AUTHOR = "Local copy";
export const REQUEST_CHARS = 4096;

export interface BuildPreview extends ImportDraft {
  name: string;
  description: string;
  // Every file of this preview with its size on disk, as the review shows them. A draft validated before this was
  // kept has none.
  files?: { path: string; bytes: number }[];
}

export interface BuildDraft {
  kind: "build";
  id: string;
  request: string;
  agents: AgentId[];
  buildKind: BuildKind;
  expires: number;
  prompts: Record<string, number>;
  // Replies validated so far: the first build reply and each fix reply.
  rounds: number;
  preview: BuildPreview | null;
  // One record per Send whose reply this draft took, kept in the same write as the reply.
  sends?: unknown[];
  // True once the draft was staged or a reply validated through the packdeck command, which Packdeck cannot tell
  // apart from an agent even inside a terminal. It never goes back to false, so files an agent wrote are always saved
  // by a person.
  agentMade?: boolean;
  // Set when the draft is a copy of an existing skill that Improve or Fork started from: the original's files as
  // they were copied, so the diff always compares against what the person improved, even if the original changes.
  improvedFrom?: ImprovedFrom;
}

export interface ImprovedFrom {
  mode: "improve" | "fork";
  name: string;
  pack: string;
  // Each file of the original, by path inside its skill folder.
  files: Record<string, string>;
  initialHash?: string;
  // The last reply to change the preview away from the local copy. Reviews and identical replies leave it alone.
  contentReply?: { prompt: string; version: number; send?: AiSend; requestSha256?: string };
}

// Who started a step: agent true when it may have come from an agent, as every step through the packdeck command may.
export interface DraftMaker {
  agent?: boolean;
  // A revise reply must be marked "fix": true, so it can only rewrite the skill files the request showed and never
  // replace the name or a plugin's unseen parts through the whole-build path.
  marked?: boolean;
  reviewedRevise?: { sha256: string; version: number };
}

// Saving an agent-made build draft needs a person: the desktop app's Save, or, when the app's Settings allow it, a
// name typed into an interactive terminal. Every caller says so explicitly; leaving it out refuses.
export interface PersonConfirmation {
  person?: boolean;
  // How the person said yes; a typed name counts only while agentDraftSave is "typed-name".
  via?: "app" | "typed-name";
  // The preview hash the person was shown; given, confirm saves only that preview, so files validated after it
  // was shown are never saved under the person's yes.
  hash?: string;
}

export function agentMadeRefusal(mode: "app" | "typed-name"): string {
  return mode === "typed-name"
    ? "an agent made this draft, so a person saves it: review it in the Packdeck desktop app, or run packdeck confirm in your own terminal and type the draft's name"
    : "an agent made this draft, so a person saves it with Save in the Packdeck desktop app; to save from your own terminal instead, allow it in the app's Settings";
}

export type BuiltWithAi = NonNullable<PackRecord["builtWithAi"]>;
type AiSend = NonNullable<BuiltWithAi["aiSends"]>[number];

const SKILL_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

function promptFor(kind: BuildKind): "build-skill" | "build-plugin" {
  return kind === "skill" ? "build-skill" : "build-plugin";
}

export function builtPackId(name: string): string {
  return `built:${name}`;
}

function read(home: string, id: string): BuildDraft {
  let draft: BuildDraft;
  try {
    draft = JSON.parse(fs.readFileSync(path.join(directory(home, id), "draft.json"), "utf8")) as BuildDraft;
  } catch {
    throw new PackdeckError("no such build draft");
  }
  if (draft.kind !== "build") throw new PackdeckError("no such build draft");
  return draft;
}

function readCurrent(home: string, id: string): BuildDraft {
  const draft = read(home, id);
  if (Date.now() > draft.expires) throw new PackdeckError("build draft expired; stage it again");
  return draft;
}

function save(home: string, draft: BuildDraft): void {
  fileStep("save the draft", () => atomicWrite(path.join(directory(home, draft.id), "draft.json"), JSON.stringify(draft)));
}

export function stageBuild(home: string, text: string, agents: string[], kind: string, made: DraftMaker = {}): BuildDraft {
  if (typeof text !== "string" || !text.trim()) throw new PackdeckError("say what the skill or plugin should do");
  if (text.length > REQUEST_CHARS) throw new PackdeckError("request is too long");
  assertNoCredential(text, "the request");
  if (ambiguousPathIn(text)) throw new PackdeckError(`the request ${AMBIGUOUS_PATH}`);
  if (kind !== "skill" && kind !== "plugin") throw new PackdeckError("--kind needs skill or plugin");
  if (!Array.isArray(agents) || agents.some((agent) => typeof agent !== "string")) throw new PackdeckError("agents must be a list of agent names");
  const known = AGENTS.map((agent) => agent.id);
  const chosen = agents.length === 0 ? known : agents;
  const unknown = chosen.find((agent) => !known.includes(agent as AgentId));
  if (unknown !== undefined) throw new PackdeckError(`unknown agent ${unknown}; agents: ${known.join(", ")}`);
  cleanExpiredDrafts(home);
  const id = randomUUID();
  const draft: BuildDraft = {
    kind: "build",
    id,
    request: text,
    agents: known.filter((agent) => chosen.includes(agent)),
    buildKind: kind,
    expires: Date.now() + DRAFT_LIFETIME_MS,
    prompts: promptVersions([promptFor(kind), "fix-findings", "revise", "security-review", "compatibility-review"], pluginEffects(home).prompts),
    rounds: 0,
    preview: null,
    ...(made.agent === true ? { agentMade: true } : {}),
  };
  fileStep("make the draft folder", () => fs.mkdirSync(directory(home, id), { recursive: true }));
  save(home, draft);
  return draft;
}

// Improve and Fork copy an existing skill into a build draft under a new name, so the original is never written:
// the copy is checked like any reply, revised by asking an AI, compared with the original line by line, and saved as
// a new local pack. The copy must carry every file of the skill, since a fix or revise reply replaces them all.
export function stageImprove(home: string, source: { directory: string; boundary?: string; sourceRoot?: import("./import-draft.ts").StudioSource; name: string; pack: string }, mode: "improve" | "fork", newName?: string): BuildDraft {
  if (mode !== "improve" && mode !== "fork") throw new PackdeckError("improve needs improve or fork");
  const name = (newName ?? `${source.name}-${mode === "fork" ? "fork" : "improved"}`).trim();
  if (name.length > 64 || !SKILL_NAME.test(name)) throw new PackdeckError("the copy's name must be 1 to 64 lowercase letters, digits and single hyphens");
  if (loadPacks(home).some((pack) => pack.id === builtPackId(name))) throw new PackdeckError(`the library already has a pack built with AI named ${name}; choose another name`);
  const { shared, omitted } = copyFiles(source.directory, source.boundary ?? source.directory, source.sourceRoot);
  if (omitted.length > 0) throw new PackdeckError(`a copy must carry every file of the skill; ${safePathLabel(home, omitted[0].path)} cannot be shared (${omitted[0].reason})`);
  const skillMd = shared.find((file) => file.path === "SKILL.md");
  if (!skillMd) throw new PackdeckError("the skill has no SKILL.md at its top");
  const description = frontmatter(skillMd.text, "description");
  const block = frontmatterBlock(skillMd.text);
  if (!block || description === null || frontmatter(skillMd.text, "name") === null) throw new PackdeckError("SKILL.md needs front matter with a name and a description");
  const renamed = block.replace(/^name[ \t]*:.*$/m, `name: ${name}`) + skillMd.text.slice(block.length);
  if (frontmatter(renamed, "name") !== name) throw new PackdeckError("SKILL.md's name could not be renamed for the copy");
  const label = `${mode === "fork" ? "Fork" : "Improve"} ${source.name}`;
  const draft = stageBuild(home, label, [], "skill");
  try {
    save(home, { ...draft, improvedFrom: { mode, name: source.name, pack: source.pack, files: Object.fromEntries(shared.map((file) => [file.path, file.text])) } });
    const files = shared.map((file) => ({ path: `${name}/${file.path}`, text: file.path === "SKILL.md" ? renamed : file.text }));
    return validateBuild(home, draft.id, { name, description: description.slice(0, 1024), files });
  } catch (error) {
    try { cancelBuild(home, draft.id); } catch { /* the draft's own expiry removes it */ }
    throw error;
  }
}

// A copy replaces the whole skill on revision. Refuse incomplete inventories instead of silently dropping files.
function copyFiles(root: string, boundary: string, source?: import("./import-draft.ts").StudioSource) {
  const rejected = new PackdeckError("a copy must carry every file of the skill; the source is linked, unreadable, too large or changed");
  const observed = new Map<string, fs.BigIntStats>();
  const files: string[] = [];
  let bytes = 0, entries = 0;
  const visit = (folder: string, depth: number, owner: ReturnType<typeof studioOwnership>) => {
    const before = routeLeaf(folder, boundary);
    if (!before?.isDirectory() || depth > 32) throw rejected;
    observed.set(folder, before);
    const dir = fs.opendirSync(folder);
    try {
      if (!sameEntry(before, routeLeaf(folder, boundary))) throw rejected;
      for (let entry = dir.readSync(); entry; entry = dir.readSync()) {
        if (entry.name === ".git") continue;
        if (++entries > 512 || entry.name.includes("\\")) throw rejected;
        const full = path.join(folder, entry.name);
        if (entry.isSymbolicLink()) throw rejected;
        if (!owner.owns(full, entry.isDirectory())) continue;
        if (entry.isDirectory()) { visit(full, depth + 1, owner); continue; }
        const seen = routeLeaf(full, boundary);
        if (!seen?.isFile() || seen.nlink !== 1n || seen.size > FILES_REPLY_LIMITS.fileBytes || files.length >= FILES_REPLY_LIMITS.files) throw rejected;
        bytes += Number(seen.size);
        if (bytes > FILES_REPLY_LIMITS.totalBytes) throw rejected;
        observed.set(full, seen);
        files.push(path.relative(root, full).split(path.sep).join("/"));
      }
    } finally { dir.closeSync(); }
  };
  try {
    const owner = studioOwnership(root, boundary, source);
    visit(root, 0, owner);
    const result = shareFiles(root, files, { boundary, observed, owner });
    owner.verify();
    for (const [file, seen] of observed) if (!sameEntry(seen, routeLeaf(file, boundary))) throw rejected;
    return result;
  } catch { throw rejected; }
}

export type ImproveDiff = {
  name: string;
  // The preview this comparison describes; Save is offered only while it is the preview on screen.
  hash: string;
  from: { name: string; pack: string; mode: "improve" | "fork" };
  files: Array<{
    path: string; status: "same" | "changed" | "added" | "removed"; rows: DiffRow[] | null;
    // The file differs, yet no line does: only its line endings or final line break changed.
    endingsOnly?: boolean;
    // For a file too long to compare line by line: both sides whole, so no change is out of sight.
    sides?: { before: string; after: string };
  }>;
};

// The copy compared with the original it was made from, file by file. A file the copy dropped shows as removed, and
// one it added as added; rows is null for a file too long to compare line by line.
export function improveDiff(home: string, id: string, hash?: string): ImproveDiff {
  const draft = readCurrent(home, id);
  if (!draft.improvedFrom) throw new PackdeckError("this draft is not a copy of a skill");
  const preview = currentPreview(home, draft);
  if (hash !== undefined && hash !== preview.hash) throw new PackdeckError("the draft changed after it was shown; compare it again");
  const root = filesOf(home, preview);
  const prefix = `${preview.name}/`;
  const after = new Map(listTree(root).filter((file) => file.startsWith(prefix)).map((file) => [file.slice(prefix.length), fs.readFileSync(path.join(root, ...file.split("/")), "utf8")]));
  const before = new Map(Object.entries(draft.improvedFrom.files));
  const files = [...new Set([...before.keys(), ...after.keys()])].sort().map((file) => {
    const left = before.get(file);
    const right = after.get(file);
    const status = left === undefined ? "added" : right === undefined ? "removed" : left === right ? "same" : "changed";
    const rows = status === "same" ? [] : lineDiff(left ?? "", right ?? "");
    return {
      path: file, status: status as ImproveDiff["files"][number]["status"], rows,
      ...(status === "changed" && rows !== null && rows.every((row) => row.kind === "same") ? { endingsOnly: true } : {}),
      ...(rows === null ? { sides: { before: left ?? "", after: right ?? "" } } : {}),
    };
  });
  return { name: preview.name, hash: preview.hash, from: { name: draft.improvedFrom.name, pack: draft.improvedFrom.pack, mode: draft.improvedFrom.mode }, files };
}

export function inspectBuild(home: string, id: string): BuildDraft {
  return read(home, id);
}

export function buildRequest(home: string, id: string): DraftRequest {
  const draft = readCurrent(home, id);
  return finishRequest(home, id, "build", promptFor(draft.buildKind), { request: draft.request, agents: agentLabels(draft.agents) }, [], [], replyHint(id));
}

// Read-only rendering of a build request before staging, so typing or inspecting what leaves writes no draft to disk.
export function previewBuildRequest(home: string, text: string, agents: string[], kind: string): DraftRequest {
  if (typeof text !== "string" || !text.trim()) throw new PackdeckError("say what the skill or plugin should do");
  if (text.length > REQUEST_CHARS) throw new PackdeckError("request is too long");
  assertNoCredential(text, "the request");
  if (ambiguousPathIn(text)) throw new PackdeckError(`the request ${AMBIGUOUS_PATH}`);
  if (kind !== "skill" && kind !== "plugin") throw new PackdeckError("--kind needs skill or plugin");
  if (!Array.isArray(agents) || agents.some((agent) => typeof agent !== "string")) throw new PackdeckError("agents must be a list of agent names");
  const known = AGENTS.map((agent) => agent.id);
  const chosen = agents.length === 0 ? known : agents;
  const unknown = chosen.find((agent) => !known.includes(agent as AgentId));
  if (unknown !== undefined) throw new PackdeckError(`unknown agent ${unknown}; agents: ${known.join(", ")}`);
  const ordered = known.filter((agent) => chosen.includes(agent));
  return finishRequest(home, "preview", "build", promptFor(kind), { request: text, agents: agentLabels(ordered) }, [], [], "");
}

// A fix request carries the skill files only, as the file-sharing answer allows, with the findings about them. A
// plugin's other parts, such as its manifest, hooks, commands and subagents, stay on this computer, and validate
// keeps them as they are when the fix reply comes back.
export function fixRequest(home: string, id: string): DraftRequest {
  return fixPreflight(home, readCurrent(home, id)).request;
}

// A revise request carries the same skill files as a fix request with the person's follow-up words instead of the
// findings, and its reply takes the same shape and the same path back in.
export function reviseRequest(home: string, id: string, text: string): DraftRequest {
  if (typeof text !== "string" || !text.trim()) throw new PackdeckError("say what to change");
  if (text.length > REQUEST_CHARS) throw new PackdeckError("request is too long");
  assertNoCredential(text, "the request");
  if (ambiguousPathIn(text)) throw new PackdeckError(`the request ${AMBIGUOUS_PATH}`);
  return fixPreflight(home, readCurrent(home, id), text).request;
}

// The one read-only path to a fix or revise request, which a marked reply also takes: a reply that answers either
// request is refused whenever the revise request would be, so it never replaces files a request could not show as
// they are. The files it read are returned with the request, so a marked reply is compared with the very text the
// request showed. Given words, it renders the revise request, which needs no findings; a marked reply is read with
// words too, since it may answer either request.
function fixPreflight(home: string, draft: BuildDraft, words?: string): { request: DraftRequest; shared: SharedFile[] } {
  if (!draft.preview) throw new PackdeckError("validate a reply before asking for fixes");
  const preview = currentPreview(home, draft);
  const { files, shareable } = skillFilesOfBuild(home, draft, preview);
  const { shared, omitted } = shareFiles(files, shareable);
  // A fix reply replaces every skill file, so a skill file the request cannot share would be lost.
  if (omitted.length > 0) throw new PackdeckError(`a fix request must carry every skill file; ${safePathLabel(home, omitted[0].path)} cannot be shared (${omitted[0].reason})`);
  const sharedPaths = shared.map((file) => file.path);
  const sharedSkills = preview.choices.filter((choice) => sharedPaths.includes(choice.folder ? `${choice.folder}/SKILL.md` : "SKILL.md")).map((choice) => choice.code);
  if (words !== undefined) {
    return { request: finishRequest(home, draft.id, "revise", "revise", { name: preview.name, request: words, files: filesText(shared) }, shared, omitted, replyHint(draft.id)), shared };
  }
  const findings = findingsText(preview.checks, sharedPaths, sharedSkills);
  if (findings === "[]") throw new PackdeckError(preview.checks && preview.checks.findings.length > 0 ? "the checks found nothing to fix in the skill files; change the plugin's other parts on this computer" : "the checks found nothing to fix");
  return { request: finishRequest(home, draft.id, "fix", "fix-findings", { name: preview.name, findings, files: filesText(shared) }, shared, omitted, replyHint(draft.id)), shared };
}

// The preview's files a request may share: the skill files, never a part the checks read as a plugin part.
function skillFilesOfBuild(home: string, draft: BuildDraft, preview: BuildPreview): { files: string; all: string[]; shareable: string[]; parts: Set<string>; standalone: boolean } {
  const files = filesOf(home, preview);
  const parts = partFilesOf(home, preview);
  const skills = preview.choices.map((choice) => choice.code);
  const all = listTree(files);
  const standalone = draft.buildKind === "skill";
  return { files, all, shareable: all.filter((relative) => skillFileOf(preview.choices, relative, skills, parts, standalone)), parts, standalone };
}

// A fix reply, marked "fix": true as the fix prompt asks, answers a fix request: it keeps the checked preview's name
// and writes only skill files of that preview, new ones inside a skill's folder included. Every other file of the
// preview, such as a plugin's manifest, hooks, commands and subagents, is kept byte for byte, and so is each line of
// a skill file the request showed with a local path cleaned that the reply hands back unchanged. A reply without the
// mark replaces the whole preview, so it must be a whole skill or plugin.
function fixReplyFiles(home: string, draft: BuildDraft, reply: FilesReply): { written: FilesReply["files"]; kept: FilesReply["files"] } {
  if (!draft.preview) throw new PackdeckError("invalid reply: a fix reply needs a checked preview; validate a whole reply first");
  if (draft.preview.name !== reply.name) throw new PackdeckError(`invalid reply: a fix reply keeps the name ${draft.preview.name}`);
  let shown: SharedFile[];
  try {
    shown = fixPreflight(home, draft, "").shared;
  } catch (error) {
    throw error instanceof PackdeckError ? new PackdeckError(`invalid reply: ${error.message}`) : error;
  }
  const preview = currentPreview(home, draft);
  const { files, all, shareable, parts, standalone } = skillFilesOfBuild(home, draft, preview);
  const left = all.filter((relative) => !shareable.includes(relative));
  const leftFolded = new Set(left.map((relative) => relative.toLowerCase()));
  const skills = preview.choices.map((choice) => choice.code);
  reply.files.forEach((file, index) => {
    if (leftFolded.has(file.path.toLowerCase()) || !skillFileOf(preview.choices, file.path, skills, parts, standalone)) {
      throw new PackdeckError(`invalid reply: a fix reply writes only skill files, and files[${index}] is not one`);
    }
  });
  const text = (relative: string) => fs.readFileSync(path.join(files, ...relative.split("/")), "utf8");
  return {
    written: reply.files.map((file) => {
      const original = shown.find((item) => item.path === file.path);
      return original ? { ...file, text: restoreCleanedLines(original.text, file.text, home) } : file;
    }),
    kept: left.map((relative) => ({ path: relative, text: text(relative) })),
  };
}
function replyHint(id: string): string {
  return `Save the reply, unchanged, as a JSON file and run packdeck validate ${id} --draft <file>.`;
}

function replyValue(raw: unknown): unknown {
  if (typeof raw === "string" || Buffer.isBuffer(raw)) return parseReplyText(raw, FILES_REPLY_LIMITS.replyBytes);
  let text: string | undefined;
  try { text = JSON.stringify(raw); } catch { text = undefined; }
  if (text === undefined) throw new PackdeckError("invalid reply: not a single JSON object");
  return parseReplyText(text, FILES_REPLY_LIMITS.replyBytes);
}

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const REVISION = /^rev-[0-9a-f-]{36}$/;

function checkReply(reply: FilesReply, kind: BuildKind): void {
  if (!SKILL_NAME.test(reply.name)) throw new PackdeckError("invalid reply: name must be lowercase letters, digits and single hyphens");
  // A refusal names a file by its place in the reply, never by its path, which may hold what a request never shows.
  reply.files.forEach((file, index) => {
    // A lone surrogate cannot be written as a file name; the file system would store a different name.
    if (LONE_SURROGATE.test(file.path)) throw new PackdeckError(`invalid reply: files[${index}] has a path that is not UTF-8 text`);
    // Packdeck's scans and hashes skip .git folders, so a file there would be saved unchecked.
    if (file.path.split("/").some((part) => part.toLowerCase() === ".git")) throw new PackdeckError(`invalid reply: files[${index}] is inside a .git folder`);
    if (file.text.includes("\0")) throw new PackdeckError(`invalid reply: files[${index}] is not text`);
    if (LONE_SURROGATE.test(file.text)) throw new PackdeckError(`invalid reply: files[${index}] is not UTF-8 text`);
  });
  if (kind === "skill") {
    const outside = reply.files.findIndex((file) => !file.path.startsWith(`${reply.name}/`));
    if (outside >= 0) throw new PackdeckError(`invalid reply: files[${outside}] is outside the skill folder that name gives`);
    if (!reply.files.some((file) => file.path === `${reply.name}/SKILL.md`)) throw new PackdeckError("invalid reply: a skill needs a SKILL.md in the folder its name gives");
  }
}

// A file system may refuse a name the path rules allow, such as one too long for it; the refusal names the file by
// its label and the system's error code, never by the path the error message holds.
function writeFiles(folder: string, files: FilesReply["files"], label: (index: number) => string): void {
  const root = path.resolve(folder);
  for (const [index, file] of files.entries()) {
    const target = path.resolve(root, ...file.path.split("/"));
    if (!target.startsWith(root + path.sep)) throw new PackdeckError(`invalid reply: ${label(index)} is outside the draft`);
    try {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, file.text, { encoding: "utf8", flag: "wx" });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      throw new PackdeckError(`invalid reply: this computer cannot write ${label(index)}${typeof code === "string" && /^[A-Z0-9_]+$/.test(code) ? ` (${code})` : ""}`);
    }
  }
}

// A skill reply holds exactly the one skill it names; a plugin reply has a plugin manifest at its top.
function checkKind(preview: ImportDraft, reply: FilesReply, kind: BuildKind): void {
  if (kind === "skill") {
    if (preview.choices.length !== 1 || preview.choices[0].folder !== reply.name) throw new PackdeckError("invalid reply: a skill reply must hold exactly one skill, in the folder its name gives");
    return;
  }
  if (!preview.manifests.some((manifest) => MANIFESTS.includes(manifest.replaceAll("\\", "/")))) throw new PackdeckError("invalid reply: a plugin reply needs .claude-plugin/plugin.json");
}

// The draft folder that holds a preview's files: a revision folder, or files for a draft saved before them.
function filesOf(home: string, preview: ImportDraft): string {
  const folder = preview.filesFolder ?? "files";
  if (folder !== "files" && !REVISION.test(folder)) throw new PackdeckError("preview changed; validate the reply again");
  return path.join(directory(home, preview.id), folder);
}

// Folders a validate left behind when it was stopped before or after saving draft.json, and a draft.json copy a save
// stopped before renaming. False when any of them is still there; the next validate tries again.
function removeLeftovers(dir: string, keep: string | null): boolean {
  let removed = true;
  for (const entry of fs.readdirSync(dir)) {
    if (entry === keep || !(entry === "files" || REVISION.test(entry) || /^(?:incoming|retired)-/.test(entry) || /^\.draft\.json\..+\.tmp$/.test(entry))) continue;
    // Packdeck wrote everything here, so a folder that will not go was closed by someone else. removeTree would open it.
    try { fs.rmSync(path.join(dir, entry), { recursive: true, force: true }); } catch { removed = false; }
  }
  return removed;
}

// Each reply is written into a new revision folder and checked there. Saving draft.json is the one step that makes
// it the preview, so until then the earlier preview, its files and findings stay as they were: a refused reply,
// a failed save or a stopped validate leaves the draft as it stood.
function sentPrompt(send: unknown): { id: string; version: number } | null {
  const prompt = (send as { request?: { prompt?: { id?: unknown; version?: unknown } } } | undefined)?.request?.prompt;
  return typeof prompt?.id === "string" && typeof prompt.version === "number" ? { id: prompt.id, version: prompt.version } : null;
}

export function validateBuild(home: string, id: string, raw: unknown, send?: unknown, made: DraftMaker = {}): BuildDraft {
  const draft = readCurrent(home, id);
  const reply = parseFilesReply(replyValue(raw));
  if (made.marked === true && reply.fix !== true) throw new PackdeckError('invalid reply: a revise reply must be marked "fix": true and keep the skill\'s name');
  checkReply(reply, draft.buildKind);
  const packId = builtPackId(reply.name);
  if (loadPacks(home).some((pack) => pack.id === packId)) throw new PackdeckError("the library already has a pack built with AI under the reply's name");
  // A Send names the prompt version its request was rendered with, which may be newer than the one recorded at
  // staging; the saved pack records the version a verified reply was asked with, and a pasted reply keeps the staged one.
  const asked = sentPrompt(send);
  const prompts = asked ? { ...draft.prompts, [asked.id]: asked.version } : draft.prompts;
  const dir = directory(home, id);
  const { written, kept } = reply.fix ? fixReplyFiles(home, draft, reply) : { written: reply.files, kept: [] };
  const merged = [...written, ...kept];
  const label = (index: number) => (index < reply.files.length ? `files[${index}]` : "a kept part of the plugin");
  // The kept parts and the reply's files must keep the path rules together, on every file system.
  checkReplyPaths(merged, label);
  // A fix reply's restored lines can make a file larger than the reply that was parsed, so the caps hold here on
  // the files as written.
  merged.forEach((file, index) => {
    if (Buffer.byteLength(file.text, "utf8") > FILES_REPLY_LIMITS.fileBytes) throw new PackdeckError(`invalid reply: ${label(index)} is over ${FILES_REPLY_LIMITS.fileBytes} bytes once the lines the request cleaned are restored`);
  });
  if (merged.length > FILES_REPLY_LIMITS.files) throw new PackdeckError(`invalid reply: with the plugin's other parts kept, the build would hold more than ${FILES_REPLY_LIMITS.files} files`);
  if (merged.reduce((total, file) => total + Buffer.byteLength(file.text, "utf8"), 0) > FILES_REPLY_LIMITS.totalBytes) throw new PackdeckError(`invalid reply: with the plugin's other parts kept, the build would hold more than ${FILES_REPLY_LIMITS.totalBytes} bytes`);
  const folder = `rev-${randomUUID()}`;
  const files = path.join(dir, folder);
  fileStep("make the draft's scratch folder", () => fs.mkdirSync(files));
  let saved = false;
  let result: BuildDraft;
  try {
    writeFiles(files, merged, label);
    // A file system that changes names, such as one storing another Unicode form, would save other names than
    // the ones checked and shown.
    const written = buildInventory(files);
    const wanted = merged.map((file) => file.path).sort();
    if (written.length !== wanted.length || written.some((name, index) => name !== wanted[index])) throw new PackdeckError("invalid reply: this computer cannot keep every file name as written");
    const preview = describeTree(home, id, BUILT_SOURCE, false, null, packId, BUILT_AUTHOR, null, null, null, "", undefined, folder);
    checkKind(preview, reply, draft.buildKind);
    preview.filesFolder = folder;
    preview.keepsAll = true;
    preview.selection = preview.choices.map((choice) => choice.code);
    preview.prompts = prompts;
    preview.checks = runChecks(home, preview);
    withMods(home, preview);
    // A skill file the reply adds must not become a plugin part, such as a hooks file the kept manifest names.
    if (reply.fix) {
      const keptPaths = new Set(kept.map((file) => file.path));
      const newParts = partFilesOf(home, preview);
      const added = reply.files.findIndex((file) => newParts.has(file.path) && !keptPaths.has(file.path));
      if (added >= 0) throw new PackdeckError(`invalid reply: a fix reply writes only skill files, and files[${added}] is a part of the plugin`);
    }
    const listed = written.map((name) => ({ path: name, bytes: fs.statSync(path.join(files, ...name.split("/"))).size }));
    const improvedFrom = copyAttribution(draft, preview.hash, reply, made, send);
    if (improvedFrom && !improvedFrom.contentReply) Object.assign(preview, { source: COPY_SOURCE, author: COPY_AUTHOR });
    result = { ...draft, prompts, ...(improvedFrom ? { improvedFrom } : {}), preview: { ...preview, name: reply.name, description: reply.description, files: listed }, rounds: draft.rounds + 1, ...withSend(draft, send), ...(draft.agentMade === true || made.agent === true ? { agentMade: true } : {}) };
    save(home, result);
    saved = true;
  } finally {
    // A folder left behind is removed by the next validate, so a failed removal never hides why this one stopped.
    if (!saved) try { removeTree(files, true); } catch { /* left for the next validate */ }
  }
  // Leftovers, the earlier preview among them, are removed only once the new preview is saved, so a refused reply,
  // whatever step refuses it, leaves the draft folder as it was. The saved reply is then the preview: trouble
  // removing them is reported beside it, as confirm reports its own, never as a refusal, and the saved record is
  // returned as written rather than read again.
  let removed = false;
  try { removed = removeLeftovers(dir, folder); } catch { /* reported beside the saved result below */ }
  return removed ? result : { ...result, cleanupWarning: "Saved; the next validate tries again to remove what an earlier one left in the draft's scratch" } as BuildDraft;
}

// Every file of a build, .git folders included, in one sorted list. The root must be a real folder, not a link or
// junction, and anything but a file or a folder holding files is refused: a reply writes only files, so an empty
// folder or a link was added after the checks. The shared hash, scans and file list skip .git folders, which a
// reply can never hold, so a build's files must list the same here as there: otherwise something was added after
// the checks and would be saved unchecked.
function buildInventory(root: string): string[] {
  const changed = () => new PackdeckError("preview changed; validate the reply again");
  let stat: fs.Stats;
  try { stat = fs.lstatSync(root); } catch { throw changed(); }
  if (!stat.isDirectory()) throw changed();
  const found: string[] = [];
  const visit = (folder: string) => {
    const before = found.length;
    for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
      const file = path.join(folder, entry.name);
      if (entry.isDirectory()) visit(file);
      else if (entry.isFile()) found.push(path.relative(root, file).replaceAll("\\", "/"));
      else throw changed();
    }
    if (found.length === before && folder !== root) throw changed();
  };
  visit(root);
  return found.sort();
}

function assertChecked(folder: string, hash: string): string[] {
  const all = buildInventory(folder);
  const listed = listTree(folder).sort();
  if (all.length !== listed.length || all.some((name, index) => name !== listed[index]) || treeHash(folder) !== hash) throw new PackdeckError("preview changed; validate the reply again");
  return all;
}

function currentPreview(home: string, draft: BuildDraft): BuildPreview {
  if (!draft.preview) throw new PackdeckError("validate a reply first");
  assertChecked(filesOf(home, draft.preview), draft.preview.hash);
  return draft.preview;
}

export function checkBuild(home: string, id: string, review?: { kind: "security" | "compatibility"; reply: unknown }, send?: unknown) {
  const draft = readCurrent(home, id);
  const preview = currentPreview(home, draft);
  let checks = runChecks(home, preview);
  if (review) checks = attachReview(checks, review.kind, review.reply, pluginEffects(home).prompts);
  preview.checks = checks;
  save(home, { ...draft, ...withSend(draft, send) });
  return { id, kind: "build" as const, selection: preview.selection, ...checks };
}

// A review shares skill files only, as the file-sharing answer allows; a plugin's other parts stay on this computer.
export function reviewFilesOfBuild(home: string, id: string) {
  const draft = readCurrent(home, id);
  const preview = currentPreview(home, draft);
  const { files, shareable } = skillFilesOfBuild(home, draft, preview);
  return { draft, preview, ...shareFiles(files, shareable) };
}

function aiSend(item: unknown): AiSend | undefined {
  const send = item as { route?: string; model?: string; request?: { sha256?: string }; replySha256?: string } | undefined;
  if (typeof send?.route !== "string" || typeof send.request?.sha256 !== "string" || typeof send.replySha256 !== "string") return undefined;
  return { route: send.route, ...(typeof send.model === "string" ? { model: send.model } : {}), requestSha256: send.request.sha256, replySha256: send.replySha256 };
}

function copyAttribution(draft: BuildDraft, hash: string, reply: FilesReply, made: DraftMaker, sent: unknown): ImprovedFrom | undefined {
  if (!draft.improvedFrom) return undefined;
  const { contentReply, ...copy } = draft.improvedFrom;
  if (!draft.preview) return { ...copy, initialHash: hash };
  if (copy.initialHash === hash) return copy;
  if (draft.preview.hash === hash) return draft.improvedFrom;
  const send = aiSend(sent);
  const sentPrompt = (sent as { request?: { prompt?: { id: string; version: number } } } | undefined)?.request?.prompt;
  const prompt = sentPrompt?.id ?? (made.marked ? "revise" : reply.fix ? "fix-findings" : promptFor(draft.buildKind));
  const version = sentPrompt?.version ?? made.reviewedRevise?.version ?? draft.prompts[prompt] ?? getPrompt(prompt).version;
  return { ...copy, contentReply: { prompt, version, ...(send ? { send } : made.reviewedRevise ? { requestSha256: made.reviewedRevise.sha256 } : {}) } };
}

function replyProvenance(draft: BuildDraft): Pick<BuiltWithAi, "aiSends" | "localCopy" | "requestSha256"> {
  if (draft.improvedFrom) {
    const reply = draft.improvedFrom.contentReply;
    if (!reply) return { localCopy: true };
    return reply.send ? { aiSends: [reply.send] } : reply.requestSha256 ? { requestSha256: reply.requestSha256 } : {};
  }
  const sends = (draft.sends ?? []).map(aiSend).filter((send): send is AiSend => send !== undefined);
  return sends.length ? { aiSends: sends } : {};
}

export function confirmBuild(home: string, id: string, confirmation: PersonConfirmation = {}): PackRecord & { builtWithAi: BuiltWithAi } {
  const draft = readCurrent(home, id);
  // The preview comes first, so a draft with nothing validated yet says so to everyone, a person included.
  const preview = currentPreview(home, draft);
  if (draft.agentMade === true) {
    const mode = loadSettings(home).agentDraftSave ?? "app";
    if (confirmation.person !== true || (confirmation.via === "typed-name" && mode !== "typed-name")) throw new PackdeckError(agentMadeRefusal(mode));
  }
  if (confirmation.hash !== undefined && confirmation.hash !== preview.hash) throw new PackdeckError("the draft changed after it was shown; review it again");
  const checks = runChecks(home, preview);
  if (checks.blocked) throw new PackdeckError(`fix or drop the blockers first: ${describeBlockers(checks)}`);
  if (loadPacks(home).some((pack) => pack.id === preview.packId)) throw new PackdeckError(`the library already has a pack built with AI named ${preview.name}`);
  const dir = directory(home, id);
  const sourceFiles = filesOf(home, preview);
  const target = packDir(home, preview.packId);
  const prompt = getPrompt(promptFor(draft.buildKind), pluginEffects(home).prompts);
  const provenance = replyProvenance(draft);
  const reply = draft.improvedFrom?.contentReply;
  const builtWithAi: BuiltWithAi = {
    kind: draft.buildKind,
    agents: draft.agents,
    description: preview.description,
    prompt: reply?.prompt ?? prompt.id,
    promptVersion: reply?.version ?? draft.prompts[prompt.id] ?? prompt.version,
    rounds: draft.rounds,
    built: new Date().toISOString(),
    ...(draft.agentMade === true && !provenance.localCopy ? { agentMade: true } : {}),
    ...provenance,
    ...(draft.improvedFrom ? { improvedFrom: { name: draft.improvedFrom.name, pack: draft.improvedFrom.pack, mode: draft.improvedFrom.mode } } : {}),
  };
  const temporary = fs.mkdtempSync(path.join(path.resolve(home), ".publish-"));
  let pack: PackRecord & { builtWithAi: BuiltWithAi };
  try {
    const output = path.join(temporary, "files");
    // Only the checked files are written, as new files with this library's default permissions; nothing else of
    // the preview folder, such as its folders' or files' permissions, is carried over.
    fs.mkdirSync(output);
    for (const relative of assertChecked(sourceFiles, preview.hash)) {
      const target = path.join(output, ...relative.split("/"));
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, fs.readFileSync(path.join(sourceFiles, ...relative.split("/"))), { flag: "wx" });
    }
    assertChecked(output, preview.hash);
    const described = describePack(output, preview.packId, provenance.localCopy ? COPY_SOURCE : BUILT_SOURCE, provenance.localCopy ? COPY_AUTHOR : BUILT_AUTHOR, null, null, null, [], null);
    const files = path.join(target, "files");
    pack = {
      ...described,
      skills: described.skills.map((skill) => ({ ...skill, directory: path.join(files, path.relative(output, skill.directory)) })),
      // A plugin without skills joins profiles whole when it brings parts; a bare manifest stays in the library.
      libraryOnly: described.skills.length === 0 && keptPartKinds(home, preview).length === 0,
      ...(draft.improvedFrom ? { disabledOnSave: described.skills.map((skill) => skill.name) } : {}),
      builtWithAi,
    };
    atomicWrite(path.join(temporary, "pack.json"), JSON.stringify(pack, null, 2) + "\n");
    // Last before the rename. The name check above reads past any linked library or pack folder, so a link there,
    // made before the command or while the pack was staged, must not receive the pack.
    checkPackSlot(home, preview.packId);
    fs.renameSync(temporary, target);
  } finally {
    removeTree(temporary, true);
  }
  try {
    removeTree(dir, true);
    return pack;
  } catch {
    return { ...pack, cleanupWarning: `Saved; cancel draft ${id} to remove its scratch` } as typeof pack;
  }
}

export function cancelBuild(home: string, id: string) {
  read(home, id);
  removeTree(directory(home, id), true);
  return { cancelled: true };
}
