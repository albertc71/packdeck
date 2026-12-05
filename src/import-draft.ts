import { execFile, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { insideSource, packDir, skillLinkName } from "./paths.ts";
import { describePack, loadPacks, PackdeckError } from "./store.ts";
import { atomicWrite, withWriteLock } from "./transaction.ts";
import { removeTree } from "./remove-tree.ts";
import { cleanExpiredDrafts, DRAFT_LIFETIME_MS, runningAlive } from "./draft-lifecycle.ts";
import { attachReview, buildReport, clashFindings, describeBlockers, scanTree, type CheckReport } from "./checks.ts";
import { compatibilityFor } from "./compatibility.ts";
import { promptVersions } from "./prompts.ts";
import { shareFiles } from "./draft-requests.ts";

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
  defaultBranch: string | null;
  subpath: string;
  expires: number;
  license: string | null;
  licenseExcerpt: string | null;
  ignored: string[];
  manifests: string[];
  links: string[];
  hash: string;
  choices: { code: string; name: string; folder: string; author: string }[];
  selection: string[] | null;
  prompts: Record<string, number>;
  checks: CheckReport | null;
  // Set on a build preview: Save keeps every file, so a blocker in any file stops saving.
  keepsAll?: true;
  // Set on a build preview: the draft's folder holding this preview's files. Each validated reply gets its own.
  filesFolder?: string;
}

function scanDraft(home: string, draft: ImportDraft) {
  const files = path.join(directory(home, draft.id), draft.filesFolder ?? "files");
  const skills = draft.choices.map((choice) => ({ key: choice.code, folder: choice.folder, folderName: choice.folder ? path.posix.basename(choice.folder) : null }));
  const manifests = draft.manifests.map((manifest) => manifest.replaceAll("\\", "/"));
  return { files, manifests, scan: scanTree(files, skills, { links: draft.links, parts: { under: draft.subpath, also: manifests } }) };
}

// The files the checks read as plugin parts, by the same rules, so a request can leave them out before reading any.
export function partFilesOf(home: string, draft: ImportDraft): Set<string> {
  return new Set(scanDraft(home, draft).scan.partFiles);
}

export function runChecks(home: string, draft: ImportDraft): CheckReport {
  const { files, manifests, scan } = scanDraft(home, draft);
  const library = loadPacks(home).flatMap((pack) => pack.skills.map((skill) => ({ name: skill.name, packId: pack.id })));
  // Confirm always copies the license, and copies the manifests when the source has no skills.
  const kept = draft.keepsAll
    ? new Set(listTree(files))
    : new Set([...(draft.license ? [draft.license] : []), ...(draft.choices.length === 0 ? manifests : [])]);
  return buildReport({
    scan,
    extra: clashFindings(draft.choices, library),
    selection: draft.selection,
    allSkills: draft.choices.map((choice) => choice.code),
    kept,
    compatibility: compatibilityFor([...(draft.choices.length > 0 ? ["skills"] : []), ...scan.parts]),
    prompts: draft.prompts ?? {},
    previous: draft.checks,
  });
}

export function directory(home: string, id: string): string {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id)) throw new PackdeckError("invalid draft id");
  // Resolved, so the prefix checks on paths under it hold when the Packdeck home is given as a relative path.
  return path.resolve(home, "drafts", id);
}

function read(home: string, id: string): ImportDraft {
  try {
    return JSON.parse(fs.readFileSync(path.join(directory(home, id), "draft.json"), "utf8")) as ImportDraft;
  } catch {
    throw new PackdeckError("no such import draft");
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

function findManifests(root: string, selected: string): string[] {
  const found: string[] = [];
  function visit(folder: string) {
    for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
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
    for (const relative of ["plugin.json", ".claude-plugin/plugin.json", ".cursor-plugin/plugin.json", ".codex-plugin/plugin.json"]) {
      const file = path.join(current, relative);
      if (fs.existsSync(file) && fs.statSync(file).isFile()) found.push(path.relative(root, file));
    }
  }
  return [...new Set(found)].sort();
}

export function treeHash(root: string): string {
  const hash = createHash("sha256");
  let size = 0;
  let count = 0;
  function walk(folder: string) {
    for (const entry of fs.readdirSync(folder, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.name === ".git") continue;
      const file = path.join(folder, entry.name);
      if (entry.isSymbolicLink()) throw new PackdeckError("links are not allowed in an imported source");
      if (entry.isDirectory()) walk(file);
      else if (entry.isFile()) {
        const stat = fs.statSync(file);
        size += stat.size;
        if (++count > 10000 || size > 100 * 1024 * 1024) throw new PackdeckError("source is too large");
        const contents = fs.readFileSync(file);
        hash.update(path.relative(root, file).replaceAll("\\", "/") + "\0" + contents.length + "\0");
        hash.update(contents);
      } else throw new PackdeckError("unsupported source entry");
    }
  }
  walk(root);
  return hash.digest("hex");
}

export function describeTree(home: string, id: string, source: string, publicSource: boolean, originalHash: string | null, packId: string, fallback: string, commit: string | null, branch: string | null, defaultBranch: string | null, subpath: string, folder = "files"): ImportDraft {
  const files = path.join(directory(home, id), folder);
  const hash = treeHash(files);
  const selectedRoot = path.resolve(files, subpath);
  if (selectedRoot !== files && !selectedRoot.startsWith(files + path.sep)) throw new PackdeckError("source is outside the repository");
  if (!fs.existsSync(selectedRoot) || !fs.statSync(selectedRoot).isDirectory()) throw new PackdeckError("no such source folder");
  const described = describePack(files, packId, source, fallback, commit, branch, defaultBranch, [], subpath || null);
  const skills = described.skills;
  if (skills.length > 500 || skills.some((skill) => !skill.name.trim() || /[\u0000-\u001f\u007f]/.test(skill.name))) throw new PackdeckError("source has invalid or too many skill names");
  const manifests: string[] = [];
  const ignored = new Set<string>();
  for (const manifest of findManifests(files, selectedRoot)) {
    let parsed: Record<string, unknown>;
    try { parsed = JSON.parse(fs.readFileSync(path.join(files, manifest), "utf8")); } catch { continue; }
    if (!parsed || Array.isArray(parsed) || typeof parsed !== "object") continue;
    manifests.push(manifest);
    const parent = path.dirname(manifest);
    const pluginRoot = path.basename(parent).startsWith(".") ? path.dirname(parent) : parent;
    for (const name of ["commands", "agents", "hooks", "mcpServers", "lspServers"]) if (parsed[name]) ignored.add(name);
    for (const [relative, label] of [["commands", "commands"], ["agents", "agents"], ["hooks", "hooks"], [".mcp.json", "mcpServers"], [".lsp.json", "lspServers"]]) {
      if (fs.existsSync(path.join(files, pluginRoot, relative))) ignored.add(label);
    }
  }
  if (skills.length === 0 && manifests.length === 0) throw new PackdeckError("source has no skills or recognised plugin manifest");
  const author = described.author;
  if ([author, ...skills.map((skill) => skill.author)].some((label) => label.length > 120 || /[\u0000-\u001f\u007f]/.test(label))) throw new PackdeckError("source has invalid author labels");
  const license = fs.readdirSync(files).find((name) => /^licen[cs]e(?:\..*)?$/i.test(name) && fs.statSync(path.join(files, name)).isFile()) ?? null;
  const licenseExcerpt = license ? fs.readFileSync(path.join(files, license)).subarray(0, 1024).toString("utf8") : null;
  return { kind: "import", id, source, publicSource, originalHash, packId, author, commit, branch, defaultBranch, subpath, expires: Date.now() + DRAFT_LIFETIME_MS, license, licenseExcerpt, ignored: [...ignored], manifests, links: [], hash, choices: skills.map((skill, index) => ({ code: `S${index + 1}`, name: skill.name, folder: path.relative(files, skill.directory).replaceAll("\\", "/"), author: skill.author })), selection: null, prompts: promptVersions(["security-review", "compatibility-review"]), checks: null };
}

export async function stageImport(home: string, source: string, started?: (id: string) => void) {
  const match = /^https:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?(?:\/(tree|blob)\/(.+))?\/?$/.exec(source);
  if (!match || match[1] === "." || match[1] === ".." || match[2] === "." || match[2] === "..") throw new PackdeckError("enter a public GitHub repository link");
  fs.mkdirSync(home, { recursive: true });
  withWriteLock(home, () => cleanExpiredDrafts(home));
  const repository = `${match[1]}/${match[2]}`;
  const remote = `https://github.com/${repository}.git`;
  const id = randomUUID();
  const dir = directory(home, id);
  const files = path.join(dir, "files");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "running"), JSON.stringify({ pid: process.pid, started: Date.now() }));
  const controller = new AbortController();
  let watcher: fs.FSWatcher | undefined;
  try {
    watcher = fs.watch(dir, () => {
      if (fs.existsSync(path.join(dir, "cancel"))) controller.abort();
    });
    started?.(id);
    if (fs.existsSync(path.join(dir, "cancel"))) controller.abort();
    const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, TMP: process.env.TMP, HOME: dir, USERPROFILE: dir, GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never" };
    const options = { encoding: "utf8" as const, env, timeout: 120000, maxBuffer: 1024 * 1024, windowsHide: true, detached: process.platform !== "win32" };
    const git = (args: string[], cwd?: string, maxBuffer?: number) => new Promise<string>((resolve, reject) => {
      if (controller.signal.aborted) return reject(new PackdeckError("import cancelled"));
      const child = execFile("git", args, { ...options, cwd, maxBuffer: maxBuffer ?? options.maxBuffer }, (error, stdout) => {
        controller.signal.removeEventListener("abort", stop);
        if (controller.signal.aborted) reject(new PackdeckError("import cancelled"));
        else if (error) reject(error);
        else resolve(stdout);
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
      child.stdin?.end();
    });
    const head = await git(["-c", "credential.helper=", "ls-remote", "--symref", remote, "HEAD"]);
    const defaultBranch = head.match(/ref: refs\/heads\/([^\s]+)\s+HEAD/)?.[1] ?? null;
    let ref = "HEAD";
    let subpath = "";
    if (match[3]) {
      let requested: string;
      try { requested = decodeURIComponent(match[4]).replace(/\/+$/, ""); } catch { throw new PackdeckError("invalid GitHub link"); }
      const parts = requested.split("/");
      if (parts.some((part) => !part || part === "." || part === ".." || part.includes("\\") || part.includes("\0"))) throw new PackdeckError("invalid GitHub link path");
      const refs = await git(["-c", "credential.helper=", "ls-remote", "--heads", "--tags", remote]);
      const names = refs.split(/\r?\n/).map((line) => line.split("\t")[1]).filter((name): name is string => Boolean(name) && !name.endsWith("^{}"));
      let found = false;
      for (let length = parts.length; length > 0; length--) {
        const candidate = parts.slice(0, length).join("/");
        const fullRef = [`refs/heads/${candidate}`, `refs/tags/${candidate}`].find((name) => names.includes(name));
        if (fullRef) {
          ref = fullRef;
          subpath = parts.slice(length).join("/");
          found = true;
          break;
        }
      }
      if (!found && /^[0-9a-f]{7,40}$/i.test(parts[0])) {
        ref = parts[0];
        subpath = parts.slice(1).join("/");
        found = true;
      }
      if (!found || ref.startsWith("-")) throw new PackdeckError("no such GitHub revision");
      if (match[3] === "blob") {
        if (path.posix.basename(subpath).toLowerCase() !== "skill.md") throw new PackdeckError("a file link must name SKILL.md");
        subpath = path.posix.dirname(subpath);
        if (subpath === ".") subpath = "";
      }
    }
    const packId = subpath ? `${repository}/${subpath}` : repository;
    if (loadPacks(home).some((pack) => pack.id === packId)) throw new PackdeckError("pack already exists");
    fs.mkdirSync(files);
    await git(["init", "--quiet"], files);
    await git(["-c", "credential.helper=", "-c", "core.hooksPath=", "fetch", "--no-tags", "--depth", "1", remote, ref], files);
    await git(["-c", "core.hooksPath=", "-c", "core.symlinks=false", "-c", "core.longpaths=true", "checkout", "--detach", "FETCH_HEAD"], files);
    const commit = (await git(["rev-parse", "HEAD"], files)).trim();
    const tree = await git(["ls-tree", "-r", "-z", "HEAD"], files, 16 * 1024 * 1024);
    const links = tree.split("\0").filter((entry) => entry.startsWith("120000 ")).map((entry) => entry.slice(entry.indexOf("\t") + 1));
    removeTree(path.join(files, ".git"), true);
    const branch = ref === "HEAD" ? defaultBranch : ref.replace(/^refs\/(heads|tags)\//, "");
    const draft = describeTree(home, id, source, true, null, packId, match[1], commit, branch, defaultBranch, subpath);
    draft.links = links;
    draft.checks = runChecks(home, draft);
    if (controller.signal.aborted || fs.existsSync(path.join(dir, "cancel"))) throw new PackdeckError("import cancelled");
    save(home, draft);
    fs.rmSync(path.join(dir, "running"), { force: true });
    if (!fs.existsSync(dir) || fs.existsSync(path.join(dir, "cancel"))) throw new PackdeckError("import cancelled");
    return draft;
  } catch (error) {
    removeTree(dir, true);
    if (controller.signal.aborted) throw new PackdeckError("import cancelled");
    throw error;
  } finally {
    watcher?.close();
  }
}

export function stageFolder(home: string, source: string, started?: (id: string) => void) {
  cleanExpiredDrafts(home);
  const original = fs.realpathSync(source);
  if (!fs.statSync(original).isDirectory()) throw new PackdeckError("choose a folder");
  const homePath = fs.realpathSync(home);
  if (insideSource(homePath, original)) throw new PackdeckError("the library cannot be inside the source folder");
  const packId = path.basename(original);
  if (loadPacks(home).some((pack) => pack.id === packId)) throw new PackdeckError("pack already exists");
  const id = randomUUID();
  const dir = directory(home, id);
  fs.mkdirSync(dir, { recursive: true });
  try {
    fs.writeFileSync(path.join(dir, "running"), JSON.stringify({ pid: process.pid, started: Date.now() }));
    started?.(id);
    const before = treeHash(original);
    fs.cpSync(original, path.join(dir, "files"), { recursive: true, filter: (entry) => path.basename(entry) !== ".git" });
    if (treeHash(original) !== before) throw new PackdeckError("source changed; stage again");
    const draft = describeTree(home, id, original, false, before, packId, packId, null, null, null, "");
    if (draft.hash !== before) throw new PackdeckError("source changed; stage again");
    draft.checks = runChecks(home, draft);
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
  return read(home, id);
}

export function validateImport(home: string, id: string, value: unknown) {
  const dir = directory(home, id);
  if (fs.existsSync(path.join(dir, "running"))) {
    if (runningAlive(dir)) throw new PackdeckError("import is still running");
    removeTree(dir, true);
    throw new PackdeckError("import was interrupted; stage again");
  }
  const draft = read(home, id);
  if (Date.now() > draft.expires) throw new PackdeckError("preview expired; stage again");
  if (draft.originalHash !== null && treeHash(draft.source) !== draft.originalHash) throw new PackdeckError("source changed; stage again");
  if (treeHash(path.join(directory(home, id), "files")) !== draft.hash) throw new PackdeckError("preview changed; stage again");
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new PackdeckError("invalid draft");
  const input = value as Record<string, unknown>;
  if (Object.keys(input).some((key) => key !== "selection") || !Array.isArray(input.selection) || input.selection.length > draft.choices.length || input.selection.some((code) => typeof code !== "string")) throw new PackdeckError("invalid draft");
  const selection = input.selection as string[];
  if (new Set(selection).size !== selection.length || selection.some((code) => !draft.choices.some((choice) => choice.code === code))) throw new PackdeckError("invalid selection");
  if (draft.choices.length > 0 && selection.length === 0) throw new PackdeckError("select at least one skill");
  const selected = draft.choices.filter((choice) => selection.includes(choice.code));
  const files = path.join(directory(home, id), "files");
  const canonical = (relative: string) => {
    const resolved = fs.realpathSync(path.join(files, relative));
    return process.platform === "win32" ? resolved.toLowerCase() : resolved;
  };
  const links = draft.links.map(canonical);
  if (selected.some((choice) => {
    const folder = canonical(choice.folder);
    return links.some((link) => link === folder || link.startsWith(folder + path.sep));
  })) throw new PackdeckError("links are not allowed inside selected skills");
  const names = selected.map((choice) => skillLinkName(choice.name).toLowerCase());
  if (new Set(names).size !== names.length) throw new PackdeckError("selected skills have conflicting names");
  if (loadPacks(home).some((pack) => pack.id === draft.packId)) throw new PackdeckError("pack already exists");
  draft.selection = selection;
  draft.checks = runChecks(home, draft);
  save(home, draft);
  return draft;
}

export function checkImport(home: string, id: string, review?: { kind: "security" | "compatibility"; reply: unknown }) {
  const dir = directory(home, id);
  if (fs.existsSync(path.join(dir, "running"))) {
    if (runningAlive(dir)) throw new PackdeckError("import is still running");
    removeTree(dir, true);
    throw new PackdeckError("import was interrupted; stage again");
  }
  const draft = read(home, id);
  if (Date.now() > draft.expires) throw new PackdeckError("preview expired; stage again");
  if (treeHash(path.join(dir, "files")) !== draft.hash) throw new PackdeckError("preview changed; stage again");
  let checks = runChecks(home, draft);
  if (review) checks = attachReview(checks, review.kind, review.reply);
  draft.checks = checks;
  save(home, draft);
  return { id, kind: "import" as const, selection: draft.selection, ...checks };
}

// The files a review request may share: the skill files of the chosen skills (all of them before a selection),
// without the nested skills left out. The file-sharing answer allows skill files only, so a license, manifest or
// other plugin part stays on this computer.
export function reviewFilesOfImport(home: string, id: string) {
  const dir = directory(home, id);
  if (fs.existsSync(path.join(dir, "running"))) {
    if (runningAlive(dir)) throw new PackdeckError("import is still running");
    removeTree(dir, true);
    throw new PackdeckError("import was interrupted; stage again");
  }
  const draft = read(home, id);
  if (Date.now() > draft.expires) throw new PackdeckError("preview expired; stage again");
  const files = path.join(dir, "files");
  if (treeHash(files) !== draft.hash) throw new PackdeckError("preview changed; stage again");
  const chosen = draft.selection ?? draft.choices.map((choice) => choice.code);
  // Git writes a link as a plain file holding its target, a path that may name a place on the author's computer.
  const links = new Set((draft.links ?? []).map((link) => link.replaceAll("\\", "/")));
  const parts = partFilesOf(home, draft);
  const wanted = listTree(files).filter((relative) => !links.has(relative) && skillFileOf(draft.choices, relative, chosen, parts, false, draft.subpath));
  return { draft, skills: chosen, ...shareFiles(files, wanted) };
}

// Files at the top of a source that belong to the plugin or the repository rather than to a skill kept there, by
// convention, whether or not the checks found a manifest: licenses, plugin manifests, tool server settings, and
// commands, subagents and hooks. A plugin folder such as .claude-plugin belongs to its plugin wherever it sits.
const SOURCE_PART = /^(?:(?:licen[cs]e|copying|notice)(?:[.-][^/]*)?|plugin\.json|\.mcp\.json|\.lsp\.json)$|^(?:commands|agents|hooks)\//i;
const PLUGIN_FOLDER = /(?:^|\/)\.(?:claude|codex|cursor)-plugin(?:\/|$)/i;

// True when the file sits in a chosen skill's folder and is not a plugin part; a file of a nested skill belongs to
// that nested skill only. parts are the files the checks read as plugin parts (partFilesOf), wherever they sit; the
// conventional parts at the top stay out too, since a source without a manifest the checks can read still has them.
// They stay out before any skill owns them, so a SKILL.md inside commands/, agents/ or hooks/ does not bring that
// folder in. A skill build is known to hold one skill and nothing else, so standalone is true for it and its folder
// may be named commands, agents or hooks. root is the folder the source was imported from, such as a repository's
// subfolder, whose files keep their repository paths: the conventional parts sit at the top of that folder.
export function skillFileOf(choices: ImportDraft["choices"], relative: string, chosen: string[], parts: Set<string>, standalone = false, root = ""): boolean {
  const top = root.replaceAll("\\", "/").replace(/^\/+|\/+$/g, "");
  const local = top && relative.startsWith(`${top}/`) ? relative.slice(top.length + 1) : relative;
  if (parts.has(relative) || PLUGIN_FOLDER.test(relative) || (!standalone && SOURCE_PART.test(local))) return false;
  const inside = (folder: string) => folder === "" || relative === folder || relative.startsWith(folder + "/");
  const owner = choices.filter((choice) => inside(choice.folder)).sort((left, right) => right.folder.length - left.folder.length)[0];
  return owner !== undefined && chosen.includes(owner.code);
}

export function confirmImport(home: string, id: string) {
  const draft = read(home, id);
  if (!draft.selection) throw new PackdeckError("validate the draft first");
  const valid = validateImport(home, id, { selection: draft.selection });
  if (valid.checks!.blocked) throw new PackdeckError(`fix or drop the blockers first: ${describeBlockers(valid.checks!)}`);
  const dir = directory(home, id);
  const sourceFiles = path.join(dir, "files");
  const target = packDir(home, valid.packId);
  const files = path.join(target, "files");
  const selected = valid.choices.filter((choice) => valid.selection!.includes(choice.code));
  const selectedRoot = path.resolve(sourceFiles, valid.subpath);
  const folders = selected.map((choice) => path.relative(selectedRoot, path.resolve(sourceFiles, choice.folder)));
  const described = describePack(sourceFiles, valid.packId, valid.source, valid.publicSource ? valid.packId.split("/")[0] : valid.packId, valid.commit, valid.branch, valid.defaultBranch, folders, valid.subpath || null);
  const pack = { ...described, skills: selected.map((choice) => ({ packId: valid.packId, name: choice.name, author: choice.author, directory: path.join(files, choice.folder) })), libraryOnly: valid.choices.length === 0 };
  const temporary = fs.mkdtempSync(path.join(path.resolve(home), ".publish-"));
  try {
    const output = path.join(temporary, "files");
    fs.mkdirSync(output);
    const unselected = new Set(valid.choices.filter((choice) => !valid.selection!.includes(choice.code)).map((choice) => path.resolve(sourceFiles, choice.folder)));
    for (const choice of selected) {
      const from = path.resolve(sourceFiles, choice.folder);
      if (from !== sourceFiles && !from.startsWith(sourceFiles + path.sep)) throw new PackdeckError("skill is outside the source");
      const to = path.resolve(output, choice.folder);
      if (to !== output && !to.startsWith(output + path.sep)) throw new PackdeckError("skill is outside the source");
      fs.mkdirSync(path.dirname(to), { recursive: true });
      fs.cpSync(from, to, { recursive: true, filter: (entry) => entry === from || !unselected.has(path.resolve(entry)) });
    }
    if (valid.license) fs.copyFileSync(path.join(sourceFiles, valid.license), path.join(output, valid.license));
    if (valid.choices.length === 0) {
      for (const manifest of valid.manifests) {
        const targetManifest = path.join(output, manifest);
        fs.mkdirSync(path.dirname(targetManifest), { recursive: true });
        fs.copyFileSync(path.join(sourceFiles, manifest), targetManifest);
      }
    }
    if (treeHash(sourceFiles) !== valid.hash) throw new PackdeckError("preview changed; stage again");
    if (valid.originalHash !== null && treeHash(valid.source) !== valid.originalHash) throw new PackdeckError("source changed; stage again");
    atomicWrite(path.join(temporary, "pack.json"), JSON.stringify(pack, null, 2) + "\n");
    fs.renameSync(temporary, target);
  } finally {
    removeTree(temporary, true);
  }
  try {
    removeTree(dir, true);
    return pack;
  } catch {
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
