import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { attachReview, describeBlockers } from "./checks.ts";
import { AGENTS } from "./compatibility.ts";
import { cleanExpiredDrafts, DRAFT_LIFETIME_MS } from "./draft-lifecycle.ts";
import { agentLabels, assertNoCredential, filesText, findingsText, finishRequest, shareFiles, type DraftRequest } from "./draft-requests.ts";
import { describeTree, directory, listTree, runChecks, skillFileOf, treeHash, type ImportDraft } from "./import-draft.ts";
import { packDir } from "./paths.ts";
import { getPrompt, promptVersions } from "./prompts.ts";
import { FILES_REPLY_LIMITS, parseFilesReply, parseReplyText, type FilesReply } from "./replies.ts";
import { removeTree } from "./remove-tree.ts";
import { describePack, loadPacks, PackdeckError } from "./store.ts";
import { atomicWrite } from "./transaction.ts";
import type { AgentId, PackRecord } from "./types.ts";

export type BuildKind = "skill" | "plugin";

export const BUILT_SOURCE = "built with AI";
export const BUILT_AUTHOR = "Built with AI";
export const REQUEST_CHARS = 4096;

export interface BuildPreview extends ImportDraft {
  name: string;
  description: string;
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
}

export type BuiltWithAi = NonNullable<PackRecord["builtWithAi"]>;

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
  atomicWrite(path.join(directory(home, draft.id), "draft.json"), JSON.stringify(draft));
}

export function stageBuild(home: string, text: string, agents: string[], kind: string): BuildDraft {
  if (typeof text !== "string" || !text.trim()) throw new PackdeckError("say what the skill or plugin should do");
  if (text.length > REQUEST_CHARS) throw new PackdeckError("request is too long");
  assertNoCredential(text, "the request");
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
    prompts: promptVersions([promptFor(kind), "fix-findings", "security-review", "compatibility-review"]),
    rounds: 0,
    preview: null,
  };
  fs.mkdirSync(directory(home, id), { recursive: true });
  save(home, draft);
  return draft;
}

export function inspectBuild(home: string, id: string): BuildDraft {
  return read(home, id);
}

export function buildRequest(home: string, id: string): DraftRequest {
  const draft = readCurrent(home, id);
  return finishRequest(home, id, "build", promptFor(draft.buildKind), { request: draft.request, agents: agentLabels(draft.agents) }, [], [], replyHint(id));
}

export function fixRequest(home: string, id: string): DraftRequest {
  const draft = readCurrent(home, id);
  if (!draft.preview) throw new PackdeckError("validate a reply before asking for fixes");
  const preview = currentPreview(home, draft);
  if (!preview.checks || preview.checks.findings.length === 0) throw new PackdeckError("the checks found nothing to fix");
  const files = filesOf(home, preview);
  const { shared, omitted } = shareFiles(files, listTree(files));
  // A fix reply replaces every file, so a file left out of the request would be lost.
  if (omitted.length > 0) throw new PackdeckError(`a fix request must carry every file; ${omitted[0].path} cannot be shared (${omitted[0].reason})`);
  return finishRequest(home, id, "fix", "fix-findings", { findings: findingsText(preview.checks), files: filesText(shared) }, shared, omitted, replyHint(id));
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
  for (const file of reply.files) {
    // A lone surrogate cannot be written as a file name; the file system would store a different name.
    if (LONE_SURROGATE.test(file.path)) throw new PackdeckError("invalid reply: a file path is not UTF-8 text");
    // Packdeck's scans and hashes skip .git folders, so a file there would be saved unchecked.
    if (file.path.split("/").some((part) => part.toLowerCase() === ".git")) throw new PackdeckError(`invalid reply: ${file.path} is inside a .git folder`);
    if (file.text.includes("\0")) throw new PackdeckError(`invalid reply: ${file.path} is not text`);
    if (LONE_SURROGATE.test(file.text)) throw new PackdeckError(`invalid reply: ${file.path} is not UTF-8 text`);
  }
  if (kind === "skill") {
    const outside = reply.files.find((file) => !file.path.startsWith(`${reply.name}/`));
    if (outside) throw new PackdeckError(`invalid reply: ${outside.path} is outside the skill folder ${reply.name}/`);
    if (!reply.files.some((file) => file.path === `${reply.name}/SKILL.md`)) throw new PackdeckError(`invalid reply: a skill needs ${reply.name}/SKILL.md`);
  }
}

function writeFiles(folder: string, files: FilesReply["files"]): void {
  const root = path.resolve(folder);
  for (const file of files) {
    const target = path.resolve(root, ...file.path.split("/"));
    if (!target.startsWith(root + path.sep)) throw new PackdeckError(`invalid reply: ${file.path} is outside the draft`);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, file.text, { encoding: "utf8", flag: "wx" });
  }
}

// A skill reply holds exactly the one skill it names; a plugin reply has a plugin manifest at its top.
function checkKind(preview: ImportDraft, reply: FilesReply, kind: BuildKind): void {
  if (kind === "skill") {
    if (preview.choices.length !== 1 || preview.choices[0].folder !== reply.name) throw new PackdeckError(`invalid reply: a skill reply must hold exactly one skill, in ${reply.name}/`);
    return;
  }
  const top = new Set(["plugin.json", ".claude-plugin/plugin.json", ".codex-plugin/plugin.json", ".cursor-plugin/plugin.json"]);
  if (!preview.manifests.some((manifest) => top.has(manifest.replaceAll("\\", "/")))) throw new PackdeckError("invalid reply: a plugin reply needs .claude-plugin/plugin.json");
}

// The draft folder that holds a preview's files: a revision folder, or files for a draft saved before them.
function filesOf(home: string, preview: ImportDraft): string {
  const folder = preview.filesFolder ?? "files";
  if (folder !== "files" && !REVISION.test(folder)) throw new PackdeckError("preview changed; validate the reply again");
  return path.join(directory(home, preview.id), folder);
}

// Folders a validate left behind when it was stopped before or after saving draft.json, and a draft.json copy a save
// stopped before renaming.
function removeLeftovers(dir: string, keep: string | null): void {
  for (const entry of fs.readdirSync(dir)) {
    if (entry === keep || !(entry === "files" || REVISION.test(entry) || /^(?:incoming|retired)-/.test(entry) || /^\.draft\.json\..+\.tmp$/.test(entry))) continue;
    try { removeTree(path.join(dir, entry), true); } catch { /* the next validate tries again */ }
  }
}

// Each reply is written into a new revision folder and checked there. Saving draft.json is the one step that makes
// it the preview, so until then the earlier preview, its files and findings stay as they were: a refused reply,
// a failed save or a stopped validate leaves the draft as it stood.
export function validateBuild(home: string, id: string, raw: unknown): BuildDraft {
  const draft = readCurrent(home, id);
  const reply = parseFilesReply(replyValue(raw));
  checkReply(reply, draft.buildKind);
  const packId = builtPackId(reply.name);
  if (loadPacks(home).some((pack) => pack.id === packId)) throw new PackdeckError(`the library already has a pack built with AI named ${reply.name}`);
  const dir = directory(home, id);
  const earlier = draft.preview ? draft.preview.filesFolder ?? "files" : null;
  removeLeftovers(dir, earlier);
  const folder = `rev-${randomUUID()}`;
  const files = path.join(dir, folder);
  fs.mkdirSync(files);
  let saved = false;
  try {
    writeFiles(files, reply.files);
    // A file system that changes names, such as one storing another Unicode form, would save other names than
    // the ones checked and shown.
    const written = buildInventory(files);
    const wanted = reply.files.map((file) => file.path).sort();
    if (written.length !== wanted.length || written.some((name, index) => name !== wanted[index])) throw new PackdeckError("invalid reply: this computer cannot keep every file name as written");
    const preview = describeTree(home, id, BUILT_SOURCE, false, null, packId, BUILT_AUTHOR, null, null, null, "", folder);
    checkKind(preview, reply, draft.buildKind);
    preview.filesFolder = folder;
    preview.keepsAll = true;
    preview.selection = preview.choices.map((choice) => choice.code);
    preview.prompts = draft.prompts;
    preview.checks = runChecks(home, preview);
    save(home, { ...draft, preview: { ...preview, name: reply.name, description: reply.description }, rounds: draft.rounds + 1 });
    saved = true;
  } finally {
    if (!saved) removeTree(files, true);
  }
  if (earlier) removeLeftovers(dir, folder);
  return read(home, id);
}

// Every entry of a build's files, .git folders included, in one sorted list; anything but a file or folder is refused.
// The shared hash, scans and file list skip .git folders, which a reply can never hold, so a build's files must list
// the same here as there: otherwise something was added after the checks and would be saved unchecked.
function buildInventory(root: string): string[] {
  const found: string[] = [];
  const visit = (folder: string) => {
    for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
      const file = path.join(folder, entry.name);
      if (entry.isDirectory()) visit(file);
      else if (entry.isFile()) found.push(path.relative(root, file).replaceAll("\\", "/"));
      else throw new PackdeckError("preview changed; validate the reply again");
    }
  };
  visit(root);
  return found.sort();
}

function assertChecked(folder: string, hash: string): void {
  const listed = listTree(folder).sort();
  const all = buildInventory(folder);
  if (all.length !== listed.length || all.some((name, index) => name !== listed[index]) || treeHash(folder) !== hash) throw new PackdeckError("preview changed; validate the reply again");
}

function currentPreview(home: string, draft: BuildDraft): BuildPreview {
  if (!draft.preview) throw new PackdeckError("validate a reply first");
  assertChecked(filesOf(home, draft.preview), draft.preview.hash);
  return draft.preview;
}

export function checkBuild(home: string, id: string, review?: { kind: "security" | "compatibility"; reply: unknown }) {
  const draft = readCurrent(home, id);
  const preview = currentPreview(home, draft);
  let checks = runChecks(home, preview);
  if (review) checks = attachReview(checks, review.kind, review.reply);
  preview.checks = checks;
  save(home, draft);
  return { id, kind: "build" as const, selection: preview.selection, ...checks };
}

// A review shares skill files only, as the file-sharing answer allows; a plugin's other parts stay on this computer.
export function reviewFilesOfBuild(home: string, id: string) {
  const draft = readCurrent(home, id);
  const preview = currentPreview(home, draft);
  const files = filesOf(home, preview);
  const skills = preview.choices.map((choice) => choice.code);
  return { draft, preview, ...shareFiles(files, listTree(files).filter((relative) => skillFileOf(preview.choices, relative, skills))) };
}

export function confirmBuild(home: string, id: string): PackRecord & { builtWithAi: BuiltWithAi } {
  const draft = readCurrent(home, id);
  const preview = currentPreview(home, draft);
  const checks = runChecks(home, preview);
  if (checks.blocked) throw new PackdeckError(`fix or drop the blockers first: ${describeBlockers(checks)}`);
  if (loadPacks(home).some((pack) => pack.id === preview.packId)) throw new PackdeckError(`the library already has a pack built with AI named ${preview.name}`);
  const dir = directory(home, id);
  const sourceFiles = filesOf(home, preview);
  const target = packDir(home, preview.packId);
  const prompt = getPrompt(promptFor(draft.buildKind));
  const builtWithAi: BuiltWithAi = {
    kind: draft.buildKind,
    agents: draft.agents,
    description: preview.description,
    prompt: prompt.id,
    promptVersion: draft.prompts[prompt.id] ?? prompt.version,
    rounds: draft.rounds,
    built: new Date().toISOString(),
  };
  const temporary = fs.mkdtempSync(path.join(path.resolve(home), ".publish-"));
  let pack: PackRecord & { builtWithAi: BuiltWithAi };
  try {
    const output = path.join(temporary, "files");
    fs.cpSync(sourceFiles, output, { recursive: true });
    assertChecked(output, preview.hash);
    const described = describePack(output, preview.packId, BUILT_SOURCE, BUILT_AUTHOR, null, null, null, [], null);
    const files = path.join(target, "files");
    pack = {
      ...described,
      skills: described.skills.map((skill) => ({ ...skill, directory: path.join(files, path.relative(output, skill.directory)) })),
      libraryOnly: described.skills.length === 0,
      builtWithAi,
    };
    atomicWrite(path.join(temporary, "pack.json"), JSON.stringify(pack, null, 2) + "\n");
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
