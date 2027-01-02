import { createHash, randomBytes } from "node:crypto";
import { AGENT_PLUGIN_MCP_FILE, agentPluginMcpSchema } from "./agent-plugin-format.ts";
import fs from "node:fs";
import path from "node:path";
import { checkOptInRunner, commandLine, hookWords, launchOf, LIMITS, OPT_IN_RUNNERS, programKind, setsRunnerEnv, setsStartupEnv } from "./checks.ts";
import { PackdeckError } from "./errors.ts";
import { frontMatterText, readFrontMatter } from "./front-matter.ts";
import { shellHome } from "./hook-home.ts";
import { HOOK_MATCHER_MAX } from "./hook-trigger-preview.ts";
import { missingPlainly, reachedThroughLink, routeLeaf, safeReadPlainBytes } from "./paths.ts";
import { isGone, isLink } from "./skills.ts";
import { DEEPEST, WIDEST, beyondLimits, readBlockValue } from "./yaml-block.ts";
import type { PackRecord, UnreadPackFile } from "./types.ts";

// A plugin's commands, subagents, hooks and tool servers, read from Packdeck's own copy of a pack. Nothing here runs
// what it reads. Paths are relative to the plugin root and use forward slashes.

export const ROOT_WORD = "${CLAUDE_PLUGIN_ROOT}";
// Stands for the plugin root while a launch is read, so it reads as one plain word. It is new each run, so no word a
// pack writes, however its quotes join, can pass for it: only a plugin root Packdeck put there reads as one.
const ROOT_MARK = `packdeck-plugin-root-${randomBytes(16).toString("hex")}`;
// A launch word names a file through the plugin root once, at its start or after an option's equals sign, and the
// root is followed by a folder separator or nothing, so the path Packdeck checks is the path the agent is given.
function rootReference(token: string): boolean {
  const at = token.indexOf(ROOT_MARK);
  const after = token[at + ROOT_MARK.length];
  return at === token.lastIndexOf(ROOT_MARK) && /^(?:[^=]*=)?$/.test(token.slice(0, at)) && (after === undefined || after === "/" || after === "\\");
}

// A word naming a file through the plugin root, spelled as the one relative path Packdeck checks and copies, so every
// agent is given that path rather than the pack's own spelling of it, such as a backslash, which a POSIX system reads
// as part of a name. A word Packdeck cannot resolve stays as it is, and the launch check refuses it.
function canonicalRoot(token: string): string {
  if (!token.includes(ROOT_MARK) || !rootReference(token)) return token;
  const at = token.indexOf(ROOT_MARK);
  const relative = underRoot(token.slice(at + ROOT_MARK.length).replace(/^[\\/]+/, ""));
  return relative === null || relative === "." ? token : `${token.slice(0, at)}${ROOT_MARK}/${relative}`;
}

// The first one that can be read says what a plugin holds, so a new agent's manifest goes last: a pack that also has one
// of the others is then read as it was before.
export const MANIFESTS = [".claude-plugin/plugin.json", "plugin.json", ".codex-plugin/plugin.json", ".cursor-plugin/plugin.json", ".grok-plugin/plugin.json"];
// Every hook and tool server of one plugin root together brings at most this much from the pack.
export const SUPPORT_LIMITS = { files: 1000, bytes: 20 * 1024 * 1024 };
// A copy of a generated plugin is read up to this much: a pack's own files are imported under the same limits.
export const SOURCE_LIMITS = { files: 10000, bytes: 100 * 1024 * 1024 };
// Front matter keys with which Claude Code runs programs for a command, a subagent or a skill.
const EMBEDDED_KEYS = ["hooks", "mcpServers"];
// Programs that run the code their next word names. Packdeck switches one on only when that word is a file in the
// pack, since then the code is part of what the person agrees to; an option or inline code first is refused.
const INTERPRETERS = new Set(["node", "nodejs", "bun", "python", "python3", "py", "pythonw", "ruby", "perl", "php", "sh", "bash", "dash", "zsh", "ksh", "pwsh", "powershell", "tsx", "ts-node", "lua", "rscript", "osascript", "cscript", "wscript"]);
// Programs that download and run packages, images or modules through their own subcommands, whatever words follow.
const FETCHERS = new Set(["npm", "pnpm", "yarn", "uv", "pip", "pip3", "pipx", "poetry", "cargo", "go", "deno", "gem", "bundle", "bundler", "dotnet", "docker", "podman", "nix", "brew", "conda", "mamba", "mvn", "gradle"]);
// Programs that start another program named later in their words, whose own options Packdeck does not read.
const WRAPPERS = new Set(["env", "exec", "command", "nohup", "time", "nice", "sudo", "doas", "call", "start", "xargs", "cmd", "fish"]);
// Claude Code hook event names are plain words; anything else is not written, so it cannot reach an object's
// inherited keys.
const EVENT_NAME = /^[A-Z][A-Za-z]{0,63}$/;

// A command, subagent or skill file and the hooks and tool servers its own front matter declares. Each declaration
// is a part of its own that needs its own yes; Packdeck writes the file without them and puts back only the ones with
// a current yes, in the same file, so each runs where it was declared.
export interface TextFile {
  // Relative to the plugin root.
  file: string;
  // The file without the front matter keys that declare hooks or tool servers, or null when its front matter is in a
  // form Packdeck does not read, so it could declare parts Packdeck cannot see.
  written: Buffer | null;
  // The keys taken out.
  embedded: string[];
  // Keys whose value Packdeck could not read, so none of its declarations can be offered.
  unreadable: string[];
  // Tool servers a subagent names by name only, which start nothing of their own and are written back as they are.
  references: string[];
  // Whether its tool servers were given as a list, the subagent form, rather than a map.
  serverList: boolean;
}

export interface TextPart extends TextFile {
  kind: "command" | "agent";
  packId: string;
  // Path under the commands or agents folder it was found in, such as git/commit.md.
  name: string;
  bytes: Buffer;
}

export interface ExecPart {
  id: string;
  packId: string;
  kind: "hook" | "server";
  // The plugin root inside the pack, relative to the pack's files, "." for the top.
  root: string;
  // Where the part's files go inside a generated plugin: hex only, so it is the same word in every shell.
  alias: string;
  // The config that declares it, relative to the plugin root, and where in it: a server's name, or a hook's event,
  // group and place.
  config: string;
  key: string;
  label: string;
  // The command exactly as the config gives it, or a remote server's address.
  command: string;
  // The program and each argument as the config gives them, or null for a remote server.
  launch: string[] | null;
  // Where the installed program it starts was found, which is what Packdeck writes in its place, or null when it
  // starts a file in the pack or is a remote server.
  program: string | null;
  // The installed program that runs a file of the pack whose first line looks its program up through env, or on
  // Windows any first line, with the option that line gives, found when the part was read and written before the file, so the agent runs the very program agreed to rather than whichever
  // the agent's own PATH reaches first; null otherwise.
  runWith: string[] | null;
  host: string | null;
  // The entry as the config gives it.
  entry: Record<string, unknown>;
  event?: string;
  matcher?: string;
  matcherIssue?: "non-string" | "too-long";
  // Files from the pack the part runs or reads, relative to the plugin root, with the bytes that were hashed.
  support: Map<string, Buffer>;
  // Support files the agent starts directly, which keep their execute permission.
  entryPoints: string[];
  // The files or folders of the pack its command names under the plugin root, relative to it, whether or not Packdeck
  // can switch it on: what it runs, never what sits beside that.
  named: string[];
  hash: string;
  // Why Packdeck will never switch it on, or null.
  refused: string | null;
  // Set when the part is a direct invocation of an opt-in package runner (npx, uvx, bunx, pnpm dlx, pipx run),
  // whether currently refused or permitted, so turning the setting off can withdraw its approval reliably.
  packageRunner?: string;
  // Set when the part is declared in a command, subagent or skill's front matter, which config names.
  inText?: true;
  // Set when it is declared in front matter no agent reads it from; refused then says why.
  ignored?: true;
  // Which of the tool servers sharing its name in one file it is, counting from 1; key is still the name it was given.
  occurrence?: number;
}

export interface PluginParts {
  root: string;
  commands: TextPart[];
  agents: TextPart[];
  // The pack's skills under this root, with what their front matter declares.
  skills: TextFile[];
  hooks: ExecPart[];
  servers: ExecPart[];
  // The manifests, configs, commands and subagents that declare parts, without the files the hooks and tool
  // servers run, so a caller keeping only some declarations can keep only their support.
  declarations: string[];
  // Folders of commands or subagents, relative to the pack's files, that refused listing. Their readable neighbours
  // are still read, so only what such a folder holds is left out, and the caller names it.
  unlisted: UnlistedFolder[];
  // Commands and subagents that are there but could not be read or used, for the caller to name.
  unread: UnreadPart[];
  // Manifests and configs that are there but could not be read or used, for the caller to name.
  unreadConfigs: UnreadConfig[];
  // The SKILL.md, command and subagent files that are there but could not be read, as configs of the hooks and tool
  // servers their front matter may declare. They stay out of unreadConfigs, whose callers name such files elsewhere.
  unreadTexts: UnreadConfig[];
}

// name and file are what the part's TextPart would have.
export type UnreadPart = { kind: TextPart["kind"]; name: string; file: string; error: unknown };

type UnlistedFolder = { folder: string; kind: TextPart["kind"] };

export type PartKind = TextPart["kind"] | ExecPart["kind"];
const PART_KINDS: readonly PartKind[] = ["command", "agent", "hook", "server"];

// place is relative to the pack's files. In a closed folder Packdeck cannot tell whether a manifest is there, so that
// folder stands for every manifest and config it may hold. A part-folder is a linked commands or agents folder, or a
// linked folder inside or leading to one. kinds are the parts a plugin can lose with it. error is the system's own, or
// for a file or folder Packdeck does not use, the reason in words. The words hold no path outside the pack.
export type UnreadConfig = { place: string; is: "config" | "manifest" | "folder" | "part-folder"; kinds: readonly PartKind[]; error: unknown };
// Those that may take a hook or tool server with them.
export type UnreadSettings = UnreadConfig & { is: Exclude<UnreadConfig["is"], "part-folder"> };

export const PART_WORDS: Record<PartKind, string> = { command: "command", agent: "subagent", hook: "hook", server: "tool server" };
const wordList = new Intl.ListFormat("en-GB");
const plurals = (kinds: readonly PartKind[]): string => wordList.format(kinds.map((kind) => `${PART_WORDS[kind]}s`));
const codeOf = (error: unknown): string => (error as NodeJS.ErrnoException)?.code ?? String(error);

// The words every notice of such a file or folder shares: what may be lost with it, and why it was not read.
export function lostWith({ place, is, kinds }: Pick<UnreadConfig, "place" | "is" | "kinds">): string {
  const source = is === "config" ? `declared in ${place}` : is === "manifest" ? `that need ${place}` : is === "part-folder" ? `in ${place}` : "of any plugin in a closed folder";
  return `any ${plurals(kinds)} ${source}`;
}
export const couldNotRead = ({ place, error }: Pick<UnreadConfig, "place" | "error">): string => `could not read ${place} (${codeOf(error)})`;

// The files among these that may hold parts of the kinds wanted, each with those kinds alone.
export const unreadFor = <T extends UnreadConfig>(configs: readonly T[], wanted: (kind: PartKind) => boolean): T[] =>
  configs.map((found) => ({ ...found, kinds: found.kinds.filter(wanted) })).filter(({ kinds }) => kinds.length > 0);

// Whether a file that gave no bytes may be a picked part that was not found. A subagent picked by name may have that name
// in its front matter, so any subagent file may be it. A command is picked by its path or its file's name, so another
// command's file never is.
export const unreadMayBe = (part: Pick<UnreadPart, "kind">, member: { kind?: string; memberName?: string }): boolean =>
  part.kind === "agent" && member.kind === "agent" && Boolean(member.memberName);

// Whether an entry in unreadConfigs or unreadFiles may hold a picked library member of this kind. A command's
// libraryCommandId names its exact plugin root and file path, so a linked or closed folder of commands elsewhere in the
// pack cannot hold it.
export function unreadMayHold(found: Pick<UnreadConfig, "place" | "kinds"> & Pick<UnreadPackFile, "is">, kind: PartKind, packId: string, memberId?: string): boolean {
  if (!found.kinds.includes(kind)) return false;
  if (found.is !== "part-folder" || kind !== "command" || !memberId) return true;
  const prefix = `library:${packId}:`;
  if (!memberId.startsWith(prefix)) return true;
  const rest = memberId.slice(prefix.length);
  const split = rest.indexOf(":");
  if (split < 0) return true;
  const root = rest.slice(0, split);
  const file = rest.slice(split + 1);
  const target = root === "." ? file : `${root}/${file}`;
  return found.place === "." || target === found.place || target.startsWith(`${found.place}/`);
}

// One entry for each place: one file can declare both hooks and tool servers, one linked folder can be declared for both
// commands and subagents, and one closed folder can hide several files.
export function onePerPlace<T extends UnreadConfig>(configs: readonly T[]): T[] {
  const byPlace = new Map<string, T>();
  for (const found of configs) {
    const prior = byPlace.get(found.place);
    const kinds = prior?.kinds ?? [];
    byPlace.set(found.place, { ...found, is: prior?.is === "folder" ? "folder" : found.is, kinds: PART_KINDS.filter((kind) => kinds.includes(kind) || found.kinds.includes(kind)) });
  }
  return [...byPlace.values()];
}

// What one unread file or folder of a pack keeps out of a list, and why, narrowed to the kinds that list shows.
export function unreadPackFileReason({ file, is, kinds, name, code, unlisted }: UnreadPackFile, wanted: readonly PartKind[] = kinds): string {
  const shown = kinds.filter((kind) => wanted.includes(kind));
  if (unlisted) return `any ${plurals(shown)} in the folder ${file} cannot be shown; Packdeck could not list it (${code})`;
  const lost = is === "part" ? `the ${PART_WORDS[kinds[0]]} ${name}` : lostWith({ place: file, is, kinds: shown });
  return `${lost} cannot be shown; Packdeck ${couldNotRead({ place: file, error: code })}`;
}

function posix(value: string): string {
  return value.replaceAll("\\", "/");
}

// Whether a path is a folder or sits in it, both relative to the pack's files.
export function within(inner: string, folder: string): boolean {
  return folder === "." || inner === folder || inner.startsWith(`${folder}/`);
}

function sha256(value: Buffer | string): string {
  return createHash("sha256").update(value).digest("hex");
}

// The bytes a pack read gives are kept and shared by every part, plugin and copy check that holds them, so each buffer
// is hashed once.
const digests = new WeakMap<Buffer, string>();
export function digestOf(bytes: Buffer): string {
  let digest = digests.get(bytes);
  if (digest === undefined) {
    digest = sha256(bytes);
    digests.set(bytes, digest);
  }
  return digest;
}

const NOT_FOLLOWED = "is a link, which Packdeck does not follow";

// Reads a pack's files as they are spelled on disk. A path counts only when each folder on its way holds an entry
// spelled exactly as the path spells it and none is a link, so another spelling of a file on a volume that ignores
// case never reaches it. Each file and folder is read once, however many parts name it.
// step runs before each folder listing and new file read, so a staged import's cancel and time limit stop the walk.
export class PackReader {
  readonly filesRoot: string;
  private names = new Map<string, Set<string> | null>();
  // Why a folder in names has no listing, by its full path.
  private refused = new Map<string, unknown>();
  private bytes = new Map<string, Buffer | null>();
  // Why read gave null for a file that may well be there, by its full path.
  readonly unread = new Map<string, unknown>();
  // For a file in unread that sits in a folder that cannot be entered, that folder.
  private closed = new Map<string, string>();
  // For a file read does not follow a link to, that link: the file itself or a folder on its way.
  private links = new Map<string, string>();
  private tooLarge = new Set<string>();
  // Why listFolder gave null, by the folder's full path.
  private unlisted = new Map<string, unknown>();
  private step: () => void;

  constructor(filesRoot: string, step: () => void = () => {}) {
    this.filesRoot = path.resolve(filesRoot);
    this.step = step;
  }

  // The caller's cancel and time limit check, run before work that touches no file, such as judging a declaration.
  checkpoint(): void {
    this.step();
  }

  private entries(folder: string): Set<string> | null {
    if (!this.names.has(folder)) {
      this.step();
      try {
        this.names.set(folder, new Set(fs.readdirSync(folder)));
      } catch (error) {
        this.names.set(folder, null);
        this.refused.set(folder, error);
      }
    }
    return this.names.get(folder)!;
  }

  exact(target: string): boolean {
    const full = path.resolve(target);
    if (full === this.filesRoot) return true;
    if (!full.startsWith(this.filesRoot + path.sep) || reachedThroughLink(full, this.filesRoot)) return false;
    let current = this.filesRoot;
    for (const step of full.slice(this.filesRoot.length + 1).split(path.sep)) {
      if (!this.entries(current)?.has(step)) return false;
      current = path.join(current, step);
    }
    return true;
  }

  // Why exact sees nothing at target though a file or folder is or may be there: a folder on the way cannot be entered, or
  // refuses the listing that shows how target is spelled. Null for one that is gone, is a link or is reached through one.
  private outOfReach(target: string, kind: "isFile" | "isDirectory"): unknown {
    const full = path.resolve(target);
    let blocked: unknown = null;
    let entered = this.filesRoot;
    const leaf = routeLeaf(full, this.filesRoot, (place, stat) => {
      entered = place;
      if (stat?.isSymbolicLink()) this.links.set(full, place);
    }, (error) => { blocked = error; });
    if (blocked) {
      if (!["EACCES", "EPERM"].includes((blocked as NodeJS.ErrnoException).code ?? "")) return null;
      this.closed.set(full, entered);
      return blocked;
    }
    if (!leaf?.[kind]()) return null;
    return [...this.refused].find(([folder]) => full.startsWith(folder + path.sep))?.[1] ?? null;
  }

  // A regular file within the size limit, or null.
  read(file: string): Buffer | null {
    const full = path.resolve(file);
    if (!this.bytes.has(full)) {
      this.step();
      let found: Buffer | null = null;
      let failed: unknown = null;
      if (this.exact(full)) {
        try {
          const stat = fs.lstatSync(full);
          if (stat.isFile() && stat.size <= LIMITS.fileBytes) found = fs.readFileSync(full);
          else if (stat.isFile()) this.tooLarge.add(full);
        } catch (error) {
          if (!isGone(error)) failed = error;
        }
      } else failed = this.outOfReach(full, "isFile");
      if (failed) this.unread.set(full, failed);
      this.bytes.set(full, found);
    }
    return this.bytes.get(full)!;
  }

  // Why a file that is or may be there gives no bytes, or null. A link is left to linkFault.
  fault(file: string): unknown {
    const full = path.resolve(file);
    return this.unread.get(full) ?? (this.tooLarge.has(full) ? `it is larger than ${LIMITS.fileBytes / 1024 / 1024} MB` : null);
  }

  // The link itself, not its destination: two files behind the same linked folder can share one warning.
  linkOnWay(file: string): string | undefined {
    return this.links.get(path.resolve(file));
  }

  // Why Packdeck does not follow a link to full, inside or leading to the plugin at root; null when no link is on its way
  // or a linked folder leads to one without it.
  linkFault(root: string, full: string): string | null {
    const resolved = path.resolve(full);
    const link = this.links.get(resolved);
    if (!link) return null;
    if (link === resolved) return `it ${NOT_FOLLOWED}`;
    // A linked folder may lead to one without this file or folder. One that leads nowhere is named only inside the plugin,
    // since above it the whole plugin is gone.
    if (leadsNowhere(resolved) && !(leadsNowhere(link) && link.startsWith(path.resolve(root) + path.sep))) return null;
    return `${link === this.filesRoot ? "the pack's files folder" : `its folder ${posix(path.relative(this.filesRoot, link))}`} ${NOT_FOLLOWED}`;
  }

  // Why Packdeck does not use the manifest or config at full, of the plugin at root; null when it is used or is not there.
  private unused(root: string, full: string): unknown {
    const bytes = this.read(full);
    if (bytes) return objectFault(bytes);
    return this.fault(full) ?? this.linkFault(root, full);
  }

  // The manifest or config at file, of the plugin at root, as one to name when it is or may be there but gives nothing.
  unreadConfig(root: string, file: string, kinds: readonly PartKind[]): UnreadConfig | null {
    const full = path.resolve(root, file);
    const error = this.unused(root, full);
    if (!error) return null;
    const closed = this.closed.get(full);
    const hidden = closed !== undefined && !closed.startsWith(path.resolve(root) + path.sep);
    const place = posix(path.relative(this.filesRoot, hidden ? closed : full)) || ".";
    return hidden ? { place, is: "folder", kinds: PART_KINDS, error } : { place, is: MANIFESTS.includes(file) ? "manifest" : "config", kinds, error };
  }

  // A file's length, found without reading it, or null where read would give null. A length does not promise that
  // read gives the bytes: a file this user may not open still has one.
  size(file: string): number | null {
    const full = path.resolve(file);
    const known = this.bytes.get(full);
    if (known !== undefined) return known?.length ?? null;
    this.step();
    if (!this.exact(full)) return null;
    try {
      const stat = fs.lstatSync(full);
      return stat.isFile() && stat.size <= LIMITS.fileBytes ? stat.size : null;
    } catch {
      return null;
    }
  }

  folder(target: string): boolean {
    if (!this.exact(target)) return false;
    try {
      return fs.lstatSync(target).isDirectory();
    } catch {
      return false;
    }
  }

  list(folder: string): fs.Dirent[] {
    this.step();
    return this.folder(folder) ? fs.readdirSync(folder, { withFileTypes: true }).sort(byName) : [];
  }

  // As list, but null for a plain folder that refuses listing or cannot be reached, so the caller can name it instead of
  // failing whole. A reader that guards list overrides this too.
  listFolder(folder: string): fs.Dirent[] | null {
    this.step();
    if (!this.folder(folder)) {
      const error = this.outOfReach(folder, "isDirectory");
      if (error) this.unlisted.set(path.resolve(folder), error);
      return error ? null : [];
    }
    try {
      return fs.readdirSync(folder, { withFileTypes: true }).sort(byName);
    } catch (error) {
      this.unlisted.set(path.resolve(folder), error);
      return null;
    }
  }

  // Why the folder at place, relative to the pack's files, gave no listing.
  unlistedError(place: string): unknown {
    return this.unlisted.get(path.resolve(this.filesRoot, place));
  }

  executable(file: string): boolean {
    if (process.platform === "win32") return true;
    try {
      return (fs.lstatSync(file).mode & 0o111) !== 0;
    } catch {
      return false;
    }
  }
}

// The folder of the nearest plugin manifest at or above a skill, inside the pack's files; a manifest in a dot folder
// such as .claude-plugin belongs to the folder above it. counts says whether a manifest, by its full path, is one the
// pack will hold, so a caller saving only part of the files finds the root the saved pack has.
export function pluginRootOf(filesRoot: string, start: string, reader = new PackReader(filesRoot), counts: (manifest: string) => boolean = () => true): string | null {
  const base = reader.filesRoot;
  let current = path.resolve(start);
  if (current !== base && !current.startsWith(base + path.sep)) return null;
  while (true) {
    if (MANIFESTS.some((manifest) => reader.read(path.join(current, manifest)) !== null && counts(path.join(current, manifest)))) return current;
    if (current === base) return null;
    current = path.dirname(current);
  }
}

export function pluginRoots(filesRoot: string, starts: string[], reader = new PackReader(filesRoot)): string[] {
  return [...new Set(starts.map((start) => pluginRootOf(filesRoot, start, reader)).filter((root): root is string => root !== null))].sort();
}

function parseObject(bytes: Buffer): Record<string, unknown> | null {
  try {
    const value = JSON.parse(bytes.toString("utf8")) as unknown;
    return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

// Why parseObject gives null for these bytes, or null when it does not. The parser's own message is not used: it can quote
// the file, and a tool server's config can hold a token.
function objectFault(bytes: Buffer): string | null {
  if (parseObject(bytes)) return null;
  try {
    JSON.parse(bytes.toString("utf8"));
    return "its JSON is not an object";
  } catch {
    return "its JSON is broken";
  }
}

function leadsNowhere(place: string): boolean {
  try {
    fs.statSync(place);
    return false;
  } catch (error) {
    return isGone(error) || (error as NodeJS.ErrnoException).code === "ELOOP";
  }
}

// What a link leads to: a folder, another kind of entry such as a plain file, or unknown when it leads nowhere, loops
// or cannot be checked.
function linkTarget(place: string): "dir" | "other" | "unknown" {
  try {
    return fs.statSync(place).isDirectory() ? "dir" : "other";
  } catch {
    return "unknown";
  }
}

function leadsTo(place: string, file: string): boolean {
  try {
    return fs.realpathSync.native(place) === fs.realpathSync.native(file);
  } catch {
    return false;
  }
}

// A path a manifest names, relative to the plugin root, or null when it leaves the root.
function underRoot(item: string): string | null {
  const relative = path.posix.normalize(posix(item).replace(/^\$\{CLAUDE_PLUGIN_ROOT\}\/?/, "").replace(/^\.\//, ""));
  if (relative === "." || relative === "") return ".";
  if (relative === ".." || relative.startsWith("../") || path.posix.isAbsolute(relative) || /^[A-Za-z]:/.test(relative)) return null;
  return relative;
}

function listed(value: unknown): string[] {
  return (Array.isArray(value) ? value : [value]).filter((item): item is string => typeof item === "string" && item.trim() !== "");
}

// A Markdown file as Packdeck writes it for an agent: its front matter without the keys that make an agent run
// programs, and the rest as it is; removed names the keys taken out. Every top-level line must be a plain key, so a
// form an agent's YAML reader could turn into such a key where Packdeck sees none - a flow mapping, a merge key, an
// escaped or explicit key - makes it null, and the file is written for no agent. A key runs to the next line that
// starts at column 0 with anything but a list dash, and the result is read again so nothing it still finds is written.
export function gateFrontMatter(bytes: Buffer, checkpoint?: () => void): { bytes: Buffer; removed: string[]; values: Map<string, unknown> } | null {
  const text = bytes.toString("utf8");
  const lines = text.split(/(?<=\n)/);
  // Every pass over the lines checks for a stop every 1024 lines, so a long front matter cannot carry the scan past one.
  let scanned = 0;
  const tick = () => {
    if (checkpoint && ++scanned % 1024 === 0) checkpoint();
  };
  const plain = (line: string) => {
    tick();
    return line.replace(/\r?\n$/, "");
  };
  if (plain(lines[0]?.replace(/^﻿/, "") ?? "").trim() !== "---") {
    // Front matter must open the file; one opened after blank lines is refused rather than guessed about.
    return lines.find((line) => plain(line).trim() !== "")?.replace(/^﻿/, "").trim() === "---" ? null : { bytes, removed: [], values: new Map() };
  }
  // A YAML reader breaks a line at a lone CR too, so a key after one would be a key this LF split never sees.
  let loneCr = false;
  const end = lines.findIndex((line, index) => {
    if (/\r(?!\n)/.test(line)) loneCr = true;
    return index > 0 && /^(?:---|\.\.\.)\s*$/.test(plain(line));
  });
  if (end < 0 || loneCr) return null;
  const continues = (line: string) => {
    tick();
    return /^[ \t]/.test(line) || /^-(?:[ \t]|$)/.test(plain(line)) || plain(line).trim() === "";
  };
  const kept: string[] = [lines[0]];
  const removed = new Set<string>();
  // Each removed key's value as readBlockValue reads it; undefined when it is in a form Packdeck does not read.
  const values = new Map<string, unknown>();
  let keyed = false;
  for (let index = 1; index < end; index++) {
    const blank = plain(lines[index]).trim() === "" || /^[ \t]*#/.test(lines[index]);
    // An indented or list line before the first key would make the whole block an indented mapping or a list, whose
    // keys Packdeck does not read here.
    if (!keyed && !blank && continues(lines[index])) return null;
    if (continues(lines[index]) || lines[index].startsWith("#")) {
      kept.push(lines[index]);
      continue;
    }
    keyed = true;
    const match = /^(?:([A-Za-z0-9_-]+)|"([A-Za-z0-9_-]+)"|'([A-Za-z0-9_-]+)')[ \t]*:(?:[ \t]|$)/.exec(plain(lines[index]));
    if (!match) return null;
    const key = match[1] ?? match[2] ?? match[3];
    if (!EMBEDDED_KEYS.includes(key)) {
      kept.push(lines[index]);
      continue;
    }
    if (removed.has(key)) return null;
    removed.add(key);
    const body: string[] = [];
    while (index + 1 < end && continues(lines[index + 1])) body.push(lines[++index]);
    values.set(key, readBlockValue(plain(lines[index - body.length]).slice(match[0].length), body, checkpoint));
  }
  const result = Buffer.from([...kept, ...lines.slice(end)].join(""), "utf8");
  const fields = readFrontMatter(result.toString("utf8")).fields;
  return EMBEDDED_KEYS.some((key) => fields.has(key)) ? null : { bytes: result, removed: [...removed], values };
}

// Shows a word from a pack as a terminal cannot redraw it: control, direction and invisible characters become
// \u{...} escapes.
export function literal(value: string): string {
  return value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, (character) => `\\u{${character.codePointAt(0)!.toString(16)}}`);
}

function programName(token: string): string {
  return path.basename(posix(token)).toLowerCase().replace(/\.(?:cmd|exe|bat|ps1|com)$/, "");
}

// Whether a command's first word names an interpreter whose next word must be a file in the pack (judgeLaunch).
export function isPackInterpreter(token: string): boolean {
  return INTERPRETERS.has(programName(token));
}

const WINDOWS_PROGRAM = "a Windows program (PE)";
// Windows starts a file as a program only by these extensions; any other, a batch file included, it hands to the
// program its type names, whatever the file's first bytes.
const WINDOWS_STARTS = /\.(?:exe|com)$/i;

// Whether Windows starts a file as a program of its own: a .exe or .com name and a program header, read as the pack
// checks read program files.
function windowsProgram(file: string): boolean {
  if (!WINDOWS_STARTS.test(file)) return false;
  try {
    const handle = fs.openSync(file, "r");
    try {
      const head = Buffer.alloc(4096);
      return programKind(head.subarray(0, fs.readSync(handle, head, 0, head.length, 0))) === WINDOWS_PROGRAM;
    } finally {
      fs.closeSync(handle);
    }
  } catch {
    return false;
  }
}

// Where an already installed program is: an absolute path to a file, or a bare name found on PATH as the system would
// start it. A relative path depends on the folder the agent starts in, so it is neither. Packdeck writes the path it
// found, so the agent starts the program that was checked rather than whatever its own PATH finds first.
export function installedAt(word: string, env: NodeJS.ProcessEnv = process.env): string | null {
  // macOS and Linux start only a file this account may execute, and a shell's lookup passes over any other on PATH.
  const isFile = (file: string) => {
    try {
      if (process.platform !== "win32") fs.accessSync(file, fs.constants.X_OK);
      return fs.statSync(file).isFile();
    } catch {
      return false;
    }
  };
  if (path.isAbsolute(word)) return isFile(word) ? path.resolve(word) : null;
  if (/[\\/]/.test(word)) return null;
  const pathKey = Object.keys(env).find((key) => key.toUpperCase() === "PATH");
  const folders = (pathKey ? env[pathKey] ?? "" : "").split(path.delimiter).filter((folder) => path.isAbsolute(folder));
  // Windows starts a bare name only through one of its program extensions, given or added.
  const known = (env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean);
  const extensions = process.platform !== "win32" || known.some((extension) => word.toUpperCase().endsWith(extension.toUpperCase())) ? [""] : known;
  for (const folder of folders) {
    for (const extension of extensions) {
      const file = path.join(folder, word + extension);
      if (isFile(file)) return file;
    }
  }
  return null;
}

// JSON with object keys sorted, so one declaration always reads as the same text.
export function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

// occurrence tells apart tool servers that share a name in one file. Their ids carry it as a word of their own, so no
// declaration's name, whatever it holds, can give another declaration's id.
export function partId(packId: string, root: string, kind: ExecPart["kind"], config: string, key: string, occurrence?: number): string {
  if (occurrence !== undefined) return `${kind}-${occurrence}-${sha256(JSON.stringify([packId, root, kind, config, key, occurrence])).slice(0, 12)}`;
  return `${kind}-${sha256([packId, root, kind, config, key].join("\0")).slice(0, 12)}`;
}

// Everything the hook and tool server parts of one plugin root read, shared so each file is read and counted once.
interface RootContext {
  packId: string;
  root: string;
  rootName: string;
  alias: string;
  reader: PackReader;
  seen: Set<string>;
  bytes: number;
  // Each folder's files, or why they cannot be taken, each unit's digest and each set of units' files, worked out once
  // for the root.
  listings: Map<string, string[] | string>;
  digests: Map<string, string>;
  sets: Map<string, { files: Map<string, Buffer>; units: string[] } | string>;
  keeps: Keeps;
  allowPackageRunners: boolean;
  unlisted: UnlistedFolder[];
}

export interface PartPolicy {
  allowPackageRunners?: boolean;
}

// What a caller keeps of a root, by paths relative to it: a part whose declaring file it does not keep brings no files,
// and a file it does not keep is neither read nor counted, and a part that names one to run is refused, so a part or
// folder left out cannot spend the root's limit and leave a kept part without its files.
export interface Keeps {
  declarationsOnly?: boolean;
  declares: (config: string) => boolean;
  takes: (file: string) => boolean;
}
const KEEP_ALL: Keeps = { declares: () => true, takes: () => true };

// Judges a program word: a file inside the plugin root, an installed program, or neither.
function locate(word: string, context: RootContext): { inside: string } | { installed: string } | null {
  if (word.startsWith(ROOT_MARK)) {
    const relative = underRoot(word.slice(ROOT_MARK.length).replace(/^[\\/]+/, ""));
    return relative && relative !== "." && context.keeps.takes(relative) && context.reader.read(path.join(context.root, relative)) ? { inside: relative } : null;
  }
  const found = installedAt(word);
  return found ? { installed: found } : null;
}

// What a file the agent starts directly runs first: the program its first line names, which must pass the same rules
// as a program named in the config.
// The program found is returned so the yes covers it too, and pinned when the line finds it through env. Windows has
// no such paths, and an agent's POSIX shell there maps them itself, so Windows finds the program by its name on PATH
// and always pins it.
function interpreterLine(bytes: Buffer): { refused: string } | { program: string | null; options?: string[]; pinned?: true } {
  const first = bytes.subarray(0, 512).toString("utf8").split(/\r?\n/)[0];
  if (!first.startsWith("#!")) return { program: null };
  const words = first.slice(2).trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return { refused: "its first line names no program" };
  let at = 0;
  if (programName(words[0]) === "env") {
    if (words.length !== 2 || words[1].startsWith("-")) return { refused: `its first line starts ${words.join(" ")}, which Packdeck does not follow` };
    at = 1;
  } else if (words.length > 2 || (words[1] !== undefined && !/^-[A-Za-z]$/.test(words[1]))) return { refused: `its first line starts ${words.join(" ")}, which Packdeck does not follow` };
  const name = programName(words[at]);
  if (launchOf(words.slice(at)).runner || FETCHERS.has(name) || WRAPPERS.has(name)) return { refused: `its first line starts ${words[at]}, which can run code Packdeck cannot see` };
  const windows = process.platform === "win32";
  // Windows has no /bin or /usr/bin, and an agent's POSIX shell there maps such a path itself, so a POSIX path is
  // found by its name on PATH; a Windows path, on a drive or a network share, names its program exactly.
  const found = installedAt(windows && !/^(?:[A-Za-z]:[\\/]|\\\\|\/\/)/.test(words[at]) ? name : words[at]);
  if (found && windows && !windowsProgram(found)) return { refused: `its first line starts ${words[at]}, which is ${found}, not a Windows program Packdeck can check` };
  return found ? { program: found, options: words.slice(at + 1), ...(at === 1 || windows ? { pinned: true as const } : {}) } : { refused: `its first line starts ${words[at]}, which is not installed on this computer` };
}

// One launch policy for hooks and tool servers: the program the agent starts, and the code that program runs, must
// each be either a file in the pack, which the person's yes covers byte for byte, or an installed program that runs
// no code Packdeck cannot see. Package runners, programs that fetch code, wrappers and inline code are refused.
// program is the installed program written in place of the first word; interpreter is the one a directly run file's
// first line names, and runWith that one again when it is written before the file. All go into the part's hash.
type Judged = { refused: string | null; named: string[]; entryPoints: string[]; program: string | null; interpreter?: string | null; runWith?: string[] | null; packageRunner?: string };

// The files or folders of the pack a command's words name under the plugin root, relative to it.
const namedUnderRoot = (tokens: string[]) =>
  tokens
    .filter((token) => token.includes(ROOT_MARK))
    .map((token) => underRoot(token.slice(token.indexOf(ROOT_MARK) + ROOT_MARK.length).replace(/^[\\/]+/, "")))
    .filter((item): item is string => item !== null && item !== ".");

function judgeLaunch(tokens: string[], context: RootContext, serverEnv?: unknown): Judged {
  const references = tokens.filter((token) => token.includes(ROOT_MARK));
  const named = namedUnderRoot(tokens);
  const refuse = (refused: string): Judged => ({ refused, named, entryPoints: [], program: null });
  if (context.keeps.declarationsOnly) return refuse("only declaration paths were requested");
  const unresolved = references.find((token) => {
    if (!rootReference(token)) return true;
    const relative = underRoot(token.slice(token.indexOf(ROOT_MARK) + ROOT_MARK.length).replace(/^[\\/]+/, ""));
    // A file or folder the caller does not keep is not there once the pack is saved.
    if (relative === null || relative === "." || !context.keeps.takes(relative)) return true;
    const file = path.join(context.root, relative);
    return !context.reader.read(file) && !context.reader.folder(file);
  });
  if (unresolved !== undefined) return refuse(`it names ${unresolved.replaceAll(ROOT_MARK, ROOT_WORD)}, which is not one file or folder in the pack`);
  const sanitized = tokens.map((token) => token.replaceAll(ROOT_MARK, "plugin-root"));
  const launch = launchOf(sanitized);
  const directOptIn = launch.runner && OPT_IN_RUNNERS.has(launch.runner) ? checkOptInRunner(sanitized) : null;
  const packageRunner = directOptIn?.runner ?? undefined;
  const refuseRunner = (refused: string): Judged => ({ refused, named, entryPoints: [], program: null, ...(packageRunner ? { packageRunner } : {}) });
  if (launch.runner) {
    if (!context.allowPackageRunners || !directOptIn || directOptIn.runner === null) {
      return refuseRunner(`it starts through the package runner ${launch.runner}, which downloads code each time`);
    }
    if (!directOptIn.allowed) {
      return refuseRunner(directOptIn.reason);
    }
    if (setsRunnerEnv(serverEnv)) {
      return refuseRunner(`it sets environment variables that redirect the package runner ${launch.runner}`);
    }
  }
  const program = locate(tokens[0], context);
  if (!program) return refuseRunner(`it runs ${tokens[0].replaceAll(ROOT_MARK, ROOT_WORD)}, which is neither inside the pack nor installed on this computer`);
  if ("inside" in program) {
    const file = path.join(context.root, program.inside);
    if (!context.reader.executable(file)) return refuse(`it runs ${program.inside} directly, which is not marked executable`);
    const bytes = context.reader.read(file)!;
    const first = interpreterLine(bytes);
    if ("refused" in first) return refuse(first.refused);
    // Windows starts a file without a first line by its type, through whichever program the agent's shell picks, so
    // only a program file of its own is started that way.
    if (process.platform === "win32" && first.program === null && !(WINDOWS_STARTS.test(program.inside) && programKind(bytes) === WINDOWS_PROGRAM)) return refuse(`it runs ${program.inside} directly, which Windows would start by its file type rather than a program Packdeck can check`);
    return { refused: null, named, entryPoints: [program.inside], program: null, interpreter: first.program, runWith: first.pinned ? [first.program!, ...(first.options ?? [])] : null };
  }
  // Packdeck writes the path it found, which Windows starts only as a program of its own; a batch file would run
  // through cmd, which reads its words again.
  if (process.platform === "win32" && !windowsProgram(program.installed)) return refuseRunner(`it runs ${tokens[0]}, which is ${program.installed}, not a Windows program Packdeck can check`);
  const name = programName(tokens[0]);
  const optedInRunner = context.allowPackageRunners && directOptIn?.allowed === true;
  if (FETCHERS.has(name) && !optedInRunner) return refuse(`it starts through ${name}, which can download and run code`);
  if (WRAPPERS.has(name)) return refuse(`it starts through ${name}; Packdeck switches on a part only when it names its program directly`);
  if (INTERPRETERS.has(name)) {
    const script = tokens[1] === undefined ? null : locate(tokens[1], context);
    if (!script || !("inside" in script)) return refuse(`it runs ${name} with code that is not a file in the pack, such as an option or inline code`);
    return { refused: null, named, entryPoints: [], program: program.installed };
  }
  if (launch.unverified) return refuse("it starts through a shell or script Packdeck cannot read, so Packdeck cannot rule out a package runner");
  return { refused: null, named, entryPoints: [], program: program.installed, ...(optedInRunner && packageRunner ? { packageRunner } : {}) };
}

// The real programs each opt-in package runner's name may lead to: the runner itself, or the multi-call program that
// acts as the runner when started by the runner's name.
const RUNNER_PROGRAMS = new Map([["npx", ["npx"]], ["uvx", ["uvx", "uv"]], ["bunx", ["bunx", "bun"]], ["pnpm dlx", ["pnpm"]], ["pipx run", ["pipx"]]]);

// path is the word settings start the server by; file is the real program file behind it.
export function reviewInstalledServerLaunch(words: string[], env: Record<string, string>, allowPackageRunners: boolean): { path: string; file: string } {
  const reader = new PackReader(process.cwd());
  const context: RootContext = { packId: "", root: reader.filesRoot, rootName: ".", alias: "", reader, seen: new Set(), bytes: 0, listings: new Map(), digests: new Map(), sets: new Map(), keeps: KEEP_ALL, allowPackageRunners, unlisted: [] };
  const checked = judgeLaunch(words, context, env);
  if (checked.refused || !checked.program) throw new PackdeckError(checked.refused ?? "the server does not name an installed program", "REFUSED");
  const file = fs.realpathSync.native(checked.program);
  if (checked.packageRunner) {
    // bun acts as bunx only when started by that name, so settings keep the runner's name; a link from that name to a
    // shell, env or interpreter is not the runner, whatever it is called.
    if (!RUNNER_PROGRAMS.get(checked.packageRunner)?.includes(programName(file))) throw new PackdeckError(`it starts ${words[0]}, which is ${file}, not the package runner ${checked.packageRunner}`, "REFUSED");
    return { path: checked.program, file };
  }
  // Judge the real name too: an alias must not turn a blocked interpreter or wrapper into an installed server.
  const resolved = judgeLaunch([file, ...words.slice(1)], context, env);
  if (resolved.refused) throw new PackdeckError(resolved.refused, "REFUSED");
  return { path: file, file };
}

// The files a part brings with it: each file it names under the plugin root, and when that file sits in a folder below
// the root, the whole folder, since a script may load what sits beside it. Each such unit - a folder, or a file at the
// root - is read, counted against the root's limit and digested once, however many parts name it, and parts naming
// the same units share one set of files.
function supportFiles(named: string[], context: RootContext): { files: Map<string, Buffer>; units: string[] } | string {
  const units = [...new Set(named.map((relative) => (path.posix.dirname(relative) === "." ? relative : `${path.posix.dirname(relative)}/`)))].sort();
  const key = units.join("\0");
  const known = context.sets.get(key);
  if (known !== undefined) return known;
  const result = gatherUnits(units, context);
  context.sets.set(key, result);
  return result;
}

const TOO_MANY = "the files its plugin's hooks and tool servers bring are too many or too large";
export const unlistedFolder = (folder: string): string => `${folder} is a folder in the pack that could not be listed`;
// The words every notice of a search for plugin manifests that could not list some folders ends with.
export const unsearchedFolders = (folders: readonly string[]): string => `could not list ${folders.join(", ")} while looking for plugins and their parts`;
const spent = (context: RootContext): boolean => context.seen.size > SUPPORT_LIMITS.files || context.bytes > SUPPORT_LIMITS.bytes;

function gatherUnits(units: string[], context: RootContext): { files: Map<string, Buffer>; units: string[] } | string {
  const files = new Map<string, Buffer>();
  // A file counts against the root's limit once it is read, so one that cannot be read spends nothing. Its length is
  // checked first: the file that would cross the limit is refused unread and closes the root, since reading it to
  // learn whether it can be read is the work the limit is there to stop. Once the root is closed, no part opens a new
  // file or folder, and only answers already worked out are reused.
  const add = (relative: string): string | null => {
    if (files.has(relative) || !context.keeps.takes(relative)) return null;
    if (spent(context)) return TOO_MANY;
    const full = path.join(context.root, relative);
    const fresh = !context.seen.has(relative);
    if (fresh) {
      const size = context.reader.size(full);
      if (size === null) return `${relative} is not a regular file in the pack`;
      if (context.seen.size + 1 > SUPPORT_LIMITS.files || context.bytes + size > SUPPORT_LIMITS.bytes) {
        context.seen.add(relative);
        context.bytes += size;
        return TOO_MANY;
      }
    }
    const read = context.reader.read(full);
    if (!read) return `${relative} is not a regular file in the pack`;
    if (fresh) {
      context.seen.add(relative);
      // What was read, which differs from the length checked above only when the file changed in between.
      context.bytes += read.length;
      if (spent(context)) return TOO_MANY;
    }
    files.set(relative, read);
    return null;
  };
  const listing = (folder: string): string[] | string => {
    const known = context.listings.get(folder);
    if (known !== undefined) return known;
    if (spent(context)) return TOO_MANY;
    const found: string[] = [];
    const visit = (current: string): string | null => {
      // A folder that refuses listing refuses only the parts that bring it; every other part of the pack is still read.
      const entries = context.reader.listFolder(path.join(context.root, current));
      if (entries === null) return unlistedFolder(current);
      for (const entry of entries) {
        const relativeEntry = `${current}/${entry.name}`;
        if (!context.keeps.takes(relativeEntry)) continue;
        if (entry.isSymbolicLink()) return `${relativeEntry} is a link`;
        if (entry.isDirectory()) {
          const problem = visit(relativeEntry);
          if (problem) return problem;
        } else if (entry.isFile()) found.push(relativeEntry);
        else return `${relativeEntry} is not a regular file`;
        if (found.length > SUPPORT_LIMITS.files) return TOO_MANY;
      }
      return null;
    };
    const result = context.reader.folder(path.join(context.root, folder)) ? visit(folder) ?? found : `${folder} is not a plain folder in the pack`;
    context.listings.set(folder, result);
    return result;
  };
  for (const unit of units) {
    const members = unit.endsWith("/") ? listing(unit.slice(0, -1)) : [unit];
    if (typeof members === "string") return members;
    for (const member of members) {
      const problem = add(member);
      if (problem) return problem;
    }
  }
  return { files, units };
}

// One unit's digest: each file's path and bytes, worked out once for the root.
function unitDigest(unit: string, files: Map<string, Buffer>, context: RootContext): string {
  let digest = context.digests.get(unit);
  if (digest === undefined) {
    const hash = createHash("sha256");
    const members = [...files.keys()].filter((file) => (unit.endsWith("/") ? file.startsWith(unit) : file === unit)).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    for (const file of members) hash.update(`${file}\0${digestOf(files.get(file)!)}\0`);
    digest = hash.digest("hex");
    context.digests.set(unit, digest);
  }
  return digest;
}

export type NamedFilesReading = { digest: string } | { unreadable: string };

// The pack files each part's command names, digested by path and bytes whether or not this computer can switch the
// part on: a refused part brings no support files, so its hash alone cannot tell two copies of the same pack bytes
// apart from an edited one. One reader serves the pack and each plugin root spends one budget, as the parts reader
// does, taking parts in id order so two computers holding the same parts spend it alike. Keyed by part id. A file or
// folder that cannot be taken gives the reason in place of a digest.
export function namedFilesDigests(filesRoot: string, parts: readonly ExecPart[], reader = new PackReader(filesRoot)): Map<string, NamedFilesReading> {
  const roots = new Map<string, RootContext>();
  const readings = new Map<string, NamedFilesReading>();
  for (const part of [...parts].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))) {
    let context = roots.get(part.root);
    if (!context) {
      context = { packId: part.packId, root: path.join(filesRoot, part.root), rootName: part.root, alias: part.alias, reader, seen: new Set(), bytes: 0, listings: new Map(), digests: new Map(), sets: new Map(), keeps: KEEP_ALL, allowPackageRunners: false, unlisted: [] };
      roots.set(part.root, context);
    }
    readings.set(part.id, namedFilesReading(part, context));
  }
  return readings;
}

function namedFilesReading(part: ExecPart, context: RootContext): NamedFilesReading {
  const files = supportFiles(part.named, context);
  if (typeof files === "string") return { unreadable: files };
  const hash = createHash("sha256");
  for (const unit of files.units) hash.update(`${unit}\0${unitDigest(unit, files.files, context)}\0`);
  return { digest: hash.digest("hex") };
}

// A part's hash covers its own declaration - its event and matcher or its name, and its entry - the installed programs
// Packdeck found for it, which are what it writes and what runs, the files it brings and which of them run directly,
// so an edit to another entry in the same config leaves its yes standing and a program found elsewhere asks again.
// When POSIX blank parsing or a ~ written out as the home folder changes a hook's effective launch words from what
// earlier versions wrote, the hash also binds those launch words so only affected hooks ask for a fresh yes.
function hashOf(context: RootContext, part: { kind: string; config: string; key: string; launch: string[] | null }, declared: unknown, judged: Judged, support: { files: Map<string, Buffer>; units: string[] } | null, includeLaunch = false): string {
  const hash = createHash("sha256");
  for (const item of [context.packId, context.rootName, part.kind, part.config, part.key, canonical(declared), judged.program ?? "", judged.interpreter ?? ""]) hash.update(`${item}\0`);
  if (includeLaunch && part.launch) hash.update(`launch\0${canonical(part.launch)}\0`);
  for (const unit of support?.units ?? []) hash.update(`${unit}\0${unitDigest(unit, support!.files, context)}\0`);
  for (const file of [...judged.entryPoints].sort()) hash.update(`x\0${file}\0`);
  return hash.digest("hex");
}

// words are the words its files are named by, when they are not just those it shows; they carry the root mark.
function finish(context: RootContext, part: Omit<ExecPart, "support" | "entryPoints" | "hash" | "refused" | "program" | "runWith" | "named">, declared: unknown, judged: Judged, words?: string[], includeLaunch = false): ExecPart {
  const support = judged.refused ? null : context.keeps.declares(part.config) ? supportFiles(judged.named, context) : { files: new Map<string, Buffer>(), units: [] };
  const refused = typeof support === "string" ? support : judged.refused;
  const kept = support && typeof support !== "string" ? support : null;
  const settled: Judged = refused ? { ...judged, refused, entryPoints: [], program: null, interpreter: null, runWith: null } : judged;
  return { ...part, program: settled.program, runWith: settled.runWith ?? null, ...(judged.packageRunner ? { packageRunner: judged.packageRunner } : {}), support: kept?.files ?? new Map(), entryPoints: settled.entryPoints, named: namedUnderRoot(words ?? part.launch?.map((token) => token.replaceAll(ROOT_WORD, ROOT_MARK)) ?? []), hash: hashOf(context, part, declared, settled, kept, includeLaunch), refused };
}

const refusedAs = (refused: string): Judged => ({ refused, named: [], entryPoints: [], program: null });
// A hook or tool server nested deeper or wider than Packdeck reads is found before anything else looks into it, and
// refused on its own, its neighbours in the same file untouched; its hash takes this word in place of its declaration,
// since walking it for the hash could run out of stack.
const NESTED = "nested too deep or too wide";
const nestedTooDeep = refusedAs(`it nests lists or maps more than ${DEEPEST} deep or holds more than ${WIDEST} values in one, more than Packdeck reads`);
// The longest matcher Packdeck reads. One it writes names a few tools; a longer one is refused, in listing and in the copy
// audit alike, so a matcher repeated for every hook of its group cannot multiply into work or memory.
const MATCHER_MAX = HOOK_MATCHER_MAX;
// The fields Packdeck reads and writes for a hook; another, such as Codex's commandWindows or a shell choice, could
// change what runs, so a hook setting one is refused rather than written without it.
const HOOK_FIELDS = new Set(["type", "command", "timeout"]);
const URL_FIELDS = ["url", "serverUrl", "httpUrl"];
const TRANSPORTS = new Set(["stdio", "http", "sse"]);
// The fields Packdeck reads and writes for a tool server; headers come as headers, or as http_headers in Codex's own
// form. Any other field could change how an agent starts or reaches the server, such as a command that makes its
// headers, and Packdeck would not write it, so the server would not run as it was shown.
const SERVER_FIELDS = new Set(["type", "command", "args", "env", "cwd", ...URL_FIELDS, "headers", "http_headers"]);

function portableServer(source: Record<string, unknown>): { entry: Record<string, unknown>; refusal?: string } {
  const entry = { ...source };
  const refusal = (reason: string) => ({ entry, refusal: reason });
  if (beyondLimits(source)) return { entry: source };
  if (entry.type === "stdio") {
    if (typeof entry.command !== "string" || !entry.command.trim() || /[\p{Cc}\p{Cf}${}]/u.test(entry.command) ||
      (!entry.command.startsWith("./") && /[\\/]/.test(entry.command))) return refusal("the Agent Plugins command must be a bare program or a path starting with ./ inside the plugin");
    if (entry.cwd !== undefined || Object.hasOwn(entry, "extensions") ||
      (Array.isArray(entry.args) && entry.args.some((arg) => typeof arg === "string" && arg.replaceAll("${PLUGIN_ROOT}", "").includes("${"))) ||
      (entry.env && typeof entry.env === "object" && Object.entries(entry.env).some(([key, value]) =>
        /^PLUGIN_(?:ROOT|DATA)$/i.test(key) || (typeof value === "string" && value.includes("${"))))) {
      return refusal("this Agent Plugins entry needs a working directory, reserved plugin environment, substitution or extension that Packdeck cannot project");
    }
    if (entry.command.startsWith("./")) entry.command = `${ROOT_WORD}/${entry.command.slice(2)}`;
    if (Array.isArray(entry.args)) entry.args = entry.args.map((arg) => typeof arg === "string" ? arg.replaceAll("${PLUGIN_ROOT}", ROOT_WORD) : arg);
    return { entry };
  }
  if (entry.type !== "streamable-http" && entry.type !== "sse") return refusal("the Agent Plugins MCP transport is not recognised");
  if (entry.type === "streamable-http") entry.type = "http";
  try {
    const url = new URL(typeof entry.url === "string" ? entry.url : "");
    const loopback = url.hostname === "localhost" || url.hostname === "[::1]" || /^127\./.test(url.hostname);
    if (!(url.protocol === "https:" || (url.protocol === "http:" && loopback)) || url.username || url.password || url.hash || /[$\{\}]/.test(String(entry.url))) throw new Error();
  } catch { return refusal("the Agent Plugins MCP address must be HTTPS or loopback HTTP without credentials, placeholders or a fragment"); }
  const names = new Set<string>();
  if (entry.headers && typeof entry.headers === "object" && Object.entries(entry.headers).some(([key, value]) => {
    const name = key.toLowerCase();
    if (names.has(name) || /auth|cookie|secret|token|api[-_]?key/.test(name) || typeof value !== "string" || /[$\{\}\r\n]/.test(value)) return true;
    names.add(name);
    return false;
  })) return refusal("Agent Plugins headers must not embed credentials, placeholders or repeated header names");
  return { entry };
}

// occurrence is set when one file lists several tool servers of this name: an agent knows a tool server by its name and
// runs only one of them, so each is shown as it is declared and refused, with an id of its own for its record.
function serverPart(context: RootContext, config: string, name: string, server: Record<string, unknown>, occurrence?: number, standard?: { bytes: string[]; refusal?: string }): ExecPart {
  context.reader.checkpoint();
  const key = name;
  const base = { id: partId(context.packId, context.rootName, "server", config, key, occurrence), packId: context.packId, kind: "server" as const, root: context.rootName, alias: context.alias, config, key, label: `tool server ${name}`, entry: server, ...(occurrence !== undefined ? { occurrence } : {}) };
  const nested = beyondLimits(server, () => context.reader.checkpoint());
  const declared = { name, server: nested ? NESTED : server, ...(standard ? { standard: standard.bytes } : {}) };
  const conflict = standard?.refusal ? refusedAs(standard.refusal) : occurrence === undefined ? null : refusedAs(`another tool server in ${config} is also named ${name}, and an agent runs only one tool server of a name`);
  // Every word of its program and arguments that is text, up to as many arguments as Packdeck reads, names the files it
  // runs, also when another argument or field keeps it from being shown or switched on.
  const words = [server.command, ...(Array.isArray(server.args) ? server.args.slice(0, WIDEST) : [])]
    .filter((word): word is string => typeof word === "string")
    .map((word) => canonicalRoot(word.replaceAll(ROOT_WORD, ROOT_MARK)));
  const done = (part: Parameters<typeof finish>[1], judged: Judged) => finish(context, part, declared, conflict ?? judged, words);
  const urls = URL_FIELDS.filter((field) => server[field] !== undefined);
  const url = urls.length > 0 && typeof server[urls[0]] === "string" ? (server[urls[0]] as string) : null;
  if (nested) {
    // What sits at the top of the declaration is still shown as read, but nothing inside it is judged or looked up, so
    // the refusal is all it can bring.
    const program = typeof server.command === "string" && server.command.trim() ? server.command : null;
    const args = Array.isArray(server.args) && server.args.length <= WIDEST && server.args.every((arg) => typeof arg === "string") ? (server.args as string[]) : null;
    const words = program ? [program, ...(args ?? [])].map((token) => canonicalRoot(token.replaceAll(ROOT_WORD, ROOT_MARK))) : null;
    let host: string | null = null;
    if (!program && url) {
      try {
        host = new URL(url).host;
      } catch {
        host = null;
      }
    }
    const shown = program ? { command: args ? commandLine(program, args) : program, launch: args && words ? words.map((token) => token.replaceAll(ROOT_MARK, ROOT_WORD)) : null } : { command: url ?? "", launch: null };
    return done({ ...base, ...shown, host }, nestedTooDeep);
  }
  context.reader.checkpoint();
  const type = server.type;
  const others = Object.keys(server).filter((field) => !SERVER_FIELDS.has(field));
  const headers = server.headers ?? server.http_headers;
  // One way to reach the server, which Packdeck writes in each agent's own fields; a declaration that names two, or
  // a transport Packdeck does not write, is refused rather than written in a form an agent could read either way.
  const transport =
    others.length > 0 ? `it sets ${others.map((field) => literal(field)).join(" and ")}, which Packdeck does not write, so the server would not run as shown`
    : server.headers !== undefined && server.http_headers !== undefined ? "it names its headers twice"
    : server.command !== undefined && headers !== undefined ? "it gives headers but starts a program"
    : server.command === undefined && (server.args !== undefined || server.env !== undefined) ? "it gives a program's args or environment but names no program"
    : type !== undefined && typeof type !== "string" ? "its type is not text"
    : type !== undefined && !TRANSPORTS.has(type) ? `its type ${literal(type)} is not one Packdeck writes`
    : server.command !== undefined && urls.length > 0 ? "it names both a program and an address"
    : urls.length > 1 ? "it names its address in more than one field"
    : server.command !== undefined && type !== undefined && type !== "stdio" ? `its type is ${type} but it names a program`
    : server.command === undefined && type === "stdio" ? "its type is stdio but it names no program"
    : null;
  if (typeof server.command !== "string" || !server.command.trim()) {
    let host: string | null = null;
    let refused: string | null = transport ?? (url ? null : "it names neither a program nor an address");
    if (url && !refused) {
      try {
        const parsed = new URL(url);
        if (parsed.protocol !== "https:" && parsed.protocol !== "http:") refused = "its address is not a web address";
        host = parsed.host;
      } catch {
        refused = "its address cannot be read";
      }
    }
    if (!refused && headers !== undefined && (!headers || typeof headers !== "object" || Array.isArray(headers) || Object.values(headers).some((value) => typeof value !== "string"))) {
      refused = "its headers are not a map of text";
    }
    return done({ ...base, command: url ?? "", launch: null, host }, refused ? refusedAs(refused) : { refused: null, named: [], entryPoints: [], program: null });
  }
  const args = server.args === undefined ? [] : Array.isArray(server.args) && server.args.every((arg) => typeof arg === "string") ? (server.args as string[]) : null;
  const command = commandLine(server.command, args ?? []);
  const tokens = [server.command, ...(args ?? [])].map((token) => canonicalRoot(token.replaceAll(ROOT_WORD, ROOT_MARK)));
  const part = { ...base, command, launch: tokens.map((token) => token.replaceAll(ROOT_MARK, ROOT_WORD)), host: null };
  if (transport) return done(part, refusedAs(transport));
  if (!args) return done(part, refusedAs("its args are not a list of text, so Packdeck cannot read what it starts"));
  if (setsStartupEnv(server.env) || (server.env !== undefined && Object.values(server.env as object).some((value) => typeof value !== "string"))) {
    return done(part, refusedAs("it sets environment variables that change which program it starts or what it loads first, or that are not text"));
  }
  if (server.cwd !== undefined) return done(part, refusedAs("it sets the folder it starts in, which changes which files its words name"));
  // A conflict refuses it before its launch is judged, so nothing is looked up for a server that is never offered.
  return done(part, conflict ?? judgeLaunch(tokens, context, server.env));
}

function hookParts(context: RootContext, config: string, value: unknown): ExecPart[] {
  if (!value || typeof value !== "object" || Array.isArray(value)) return [];
  const parts: ExecPart[] = [];
  // A hook is known by its event, matcher and entry rather than its place, so adding or removing another hook keeps
  // its yes; identical hooks are told apart by their order among themselves, so each still needs its own yes.
  const occurrences = new Map<string, number>();
  const home = shellHome();
  // Each entry, read or passed over as unreadable, checks for a stop first, so a run of entries it cannot read cannot
  // carry the walk past a stop.
  for (const [event, groups] of Object.entries(value as Record<string, unknown>)) {
    context.reader.checkpoint();
    if (!Array.isArray(groups)) continue;
    groups.forEach((group) => {
      context.reader.checkpoint();
      if (!group || typeof group !== "object" || Array.isArray(group)) return;
      const record = group as Record<string, unknown>;
      const oddMatcher = record.matcher !== undefined && typeof record.matcher !== "string";
      // A matcher longer than Packdeck reads is classified here, once for its group, before any hook of the group is
      // hashed, labelled or serialized, so a long matcher repeated across many hooks costs no work per hook; such hooks
      // are known by event and order, and none carries the matcher.
      const longMatcher = typeof record.matcher === "string" && record.matcher.length > MATCHER_MAX;
      const matcher = typeof record.matcher === "string" && !longMatcher ? record.matcher : undefined;
      if (!Array.isArray(record.hooks)) return;
      record.hooks.forEach((hook) => {
        context.reader.checkpoint();
        if (!hook || typeof hook !== "object" || Array.isArray(hook)) return;
        const entry = hook as Record<string, unknown>;
        // A hook nested too deep to read is known by its event and order alone.
        const nested = beyondLimits(entry, () => context.reader.checkpoint());
        const declaration = nested ? `${event}/nested` : longMatcher ? `${event}/long-matcher` : `${event}/${sha256(canonical({ matcher: matcher ?? null, entry })).slice(0, 16)}`;
        const seen = occurrences.get(declaration) ?? 0;
        occurrences.set(declaration, seen + 1);
        const key = `${declaration}/${seen}`;
        const label = `hook on ${event}${matcher ? ` matching ${matcher}` : ""}`;
        const command = typeof entry.command === "string" ? entry.command : typeof entry.url === "string" ? entry.url : "";
        const tokens = typeof entry.command === "string" ? hookWords(entry.command, ROOT_MARK, { home })?.map(canonicalRoot) ?? null : null;
        const legacyTokens =
          tokens !== null && typeof entry.command === "string" && /[^\S \t\r\n]|[~\\]/.test(entry.command)
            ? hookWords(entry.command, ROOT_MARK, { legacy: true })?.map(canonicalRoot) ?? null
            : tokens;
        const launchChanged =
          tokens !== null &&
          (legacyTokens === null || tokens.length !== legacyTokens.length || tokens.some((token, index) => token !== legacyTokens[index]));
        const matcherIssue = oddMatcher ? ("non-string" as const) : longMatcher ? ("too-long" as const) : undefined;
        const base = { id: partId(context.packId, context.rootName, "hook", config, key), packId: context.packId, kind: "hook" as const, root: context.rootName, alias: context.alias, config, key, label, entry, event, ...(matcher !== undefined ? { matcher } : {}), ...(matcherIssue ? { matcherIssue } : {}), command, launch: tokens?.map((token) => token.replaceAll(ROOT_MARK, ROOT_WORD)) ?? null, host: null };
        let judged: Judged;
        if (nested) judged = nestedTooDeep;
        else if (!EVENT_NAME.test(event)) judged = refusedAs("its event is not a plain event name");
        else if (oddMatcher) judged = refusedAs("its matcher is not text, so Packdeck cannot tell which tools it runs for");
        else if (longMatcher) judged = refusedAs(`its matcher is longer than ${MATCHER_MAX} characters, longer than Packdeck reads`);
        else if (entry.type !== "command" || typeof entry.command !== "string" || !entry.command.trim()) judged = refusedAs(`it is a ${typeof entry.type === "string" ? literal(entry.type) : "untyped"} hook; Packdeck switches on only command hooks`);
        else if (entry.timeout !== undefined && !(typeof entry.timeout === "number" && entry.timeout > 0)) judged = refusedAs("its timeout is not a number of seconds");
        else if (Object.keys(entry).some((field) => !HOOK_FIELDS.has(field))) judged = refusedAs(`it sets ${Object.keys(entry).filter((field) => !HOOK_FIELDS.has(field)).map(literal).join(", ")}, which Packdeck does not write, so the hook would not run as shown`);
        else if (!tokens && home === null && hookWords(entry.command, ROOT_MARK, { home: "/" })) judged = refusedAs("its command names your home folder with ~, and Packdeck cannot tell which folder that is on this computer");
        else if (!tokens) judged = refusedAs("its command uses shell syntax Packdeck does not follow, such as several commands, variables, redirections, ~name or name=~/folder");
        else judged = judgeLaunch(tokens, context);
        parts.push(finish(context, base, { event, ...(matcher !== undefined ? { matcher } : {}), entry: nested ? NESTED : entry }, judged, undefined, launchChanged));
      });
    });
  }
  return parts;
}

// Why no agent runs a hook or tool server declared in this kind of file's front matter, or null when Claude Code does.
// Claude Code, the only agent that reads such declarations, runs the hooks a plugin skill declares while the skill is
// in use. It ignores the hooks and tool servers a plugin subagent declares, as its documentation says of plugin
// subagents, and it ran no hook a plugin command declared and started no tool server a skill declared when tried with
// Claude Code 2.1.336. Those are refused, so no yes is asked for a part nothing would run.
export function frontMatterIgnored(holder: "command" | "agent" | "skill", kind: ExecPart["kind"]): string | null {
  if (holder === "agent") return "Claude Code ignores the hooks and tool servers a plugin's subagent declares in its front matter, and no other agent reads them";
  if (holder === "command") return "Claude Code runs no hooks or tool servers a plugin's command declares in its front matter, and no other agent reads them";
  return kind === "server" ? "Claude Code starts no tool servers a skill declares in its front matter, and no other agent reads them" : null;
}

// The hooks and tool servers a file's front matter declares, as parts of their own, and what is written back as is.
function textFile(context: RootContext, file: string, bytes: Buffer, found: ExecPart[], holder: "command" | "agent" | "skill"): TextFile {
  const gated = gateFrontMatter(bytes, () => context.reader.checkpoint());
  const unreadable: string[] = [];
  const references: string[] = [];
  let serverList = false;
  const mark = (part: ExecPart): ExecPart => {
    const ignored = frontMatterIgnored(holder, part.kind);
    return { ...part, inText: true, label: `${part.label} in ${file}`, ...(ignored ? { refused: part.refused ?? ignored, ignored: true as const } : {}) };
  };
  if (gated) {
    if (gated.values.has("hooks")) {
      const value = gated.values.get("hooks");
      if (!value || typeof value !== "object" || Array.isArray(value)) unreadable.push("hooks");
      else found.push(...hookParts(context, file, value).map(mark));
    }
    if (gated.values.has("mcpServers")) {
      const value = gated.values.get("mcpServers");
      const add = (name: string, server: unknown, occurrence?: number) => {
        context.reader.checkpoint();
        if (server && typeof server === "object" && !Array.isArray(server)) found.push(mark(serverPart(context, file, name, server as Record<string, unknown>, occurrence)));
        else unreadable.push("mcpServers");
      };
      if (Array.isArray(value)) {
        serverList = true;
        // Each item is read once, with a check for a stop before it; the servers are then judged knowing how many share
        // each name, and taking each, readable or not, checks for a stop first.
        const servers: { name: string; server: unknown; at: number }[] = [];
        const named = new Map<string, number>();
        for (const item of value) {
          context.reader.checkpoint();
          const names = item && typeof item === "object" && !Array.isArray(item) ? Object.keys(item) : null;
          if (typeof item === "string") references.push(item);
          else if (names?.length === 1) {
            const at = (named.get(names[0]) ?? 0) + 1;
            named.set(names[0], at);
            servers.push({ name: names[0], server: (item as Record<string, unknown>)[names[0]], at });
          } else unreadable.push("mcpServers");
        }
        for (const { name, server, at } of servers) add(name, server, named.get(name)! > 1 ? at : undefined);
      } else if (value && typeof value === "object") for (const [name, server] of Object.entries(value)) add(name, server);
      else unreadable.push("mcpServers");
    }
  }
  return { file, written: gated?.bytes ?? null, embedded: gated?.removed ?? [], unreadable: [...new Set(unreadable)], references, serverList };
}

// The file as written for Claude Code: the declarations given, each as one line of JSON, which YAML reads as the same
// value, placed before the front matter's end. Null when Packdeck's own reader does not read the result back as
// exactly those declarations and the rest of the file unchanged, so nothing is written an agent could read otherwise.
export function declareIn(written: Buffer, declarations: Record<string, unknown>): Buffer | null {
  const keys = Object.keys(declarations);
  if (keys.length === 0) return written;
  const lines = written.toString("utf8").split(/(?<=\n)/);
  const end = lines.findIndex((line, index) => index > 0 && /^(?:---|\.\.\.)\s*$/.test(line.replace(/\r?\n$/, "")));
  if (end < 0) return null;
  const newline = lines[0].endsWith("\r\n") ? "\r\n" : "\n";
  const added = keys.map((key) => `${key}: ${JSON.stringify(declarations[key])}${newline}`);
  const result = Buffer.from([...lines.slice(0, end), ...added, ...lines.slice(end)].join(""), "utf8");
  const read = gateFrontMatter(result);
  if (!read || read.removed.length !== keys.length || keys.some((key) => canonical(read.values.get(key)) !== canonical(declarations[key]))) return null;
  return read.bytes.equals(written) ? result : null;
}

const FOLDER_OF: Record<TextPart["kind"], string> = { command: "commands", agent: "agents" };

function textParts(kind: "command" | "agent", context: RootContext, declared: unknown, inText: ExecPart[], unread: UnreadPart[], unreadConfigs: UnreadConfig[]): TextPart[] {
  const stripSlash = (item: string) => (item === "." ? "." : item.replace(/\/+$/, ""));
  const places = [...new Set([...listed(declared).map(underRoot).filter((item): item is string => item !== null).map(stripSlash), FOLDER_OF[kind]])];
  const parts = new Map<string, TextPart>();
  const failed = new Map<string, UnreadPart>();
  const plainFolders: string[] = [];
  const deferredFolderLinks: { target: string; error: string }[] = [];
  const errorOf = (file: string) => context.reader.fault(path.resolve(context.root, file));
  const noteFolderLink = (target: string, error: string) => {
    const relRoot = posix(path.relative(context.root, target)) || ".";
    if (!context.keeps.takes(relRoot)) return;
    const place = posix(path.relative(context.reader.filesRoot, target)) || ".";
    if (unreadConfigs.some((item) => item.place === place && item.is === "part-folder" && item.kinds.includes(kind))) return;
    unreadConfigs.push({ place, is: "part-folder", kinds: [kind], error });
  };
  const noteFileLink = (name: string, file: string, error: string) => {
    if (!context.keeps.takes(file) || failed.has(file)) return;
    failed.set(file, { kind, name, file, error });
  };
  for (const place of places) {
    const start = path.join(context.root, place);
    const found: { name: string; file: string }[] = [];
    let handledLink = false;
    if (place.endsWith(".md")) {
      if (context.reader.read(start) || errorOf(place)) found.push({ name: path.posix.basename(place), file: place });
      else {
        const linked = context.reader.linkFault(context.root, start);
        if (linked) {
          handledLink = true;
          if (linkTarget(start) === "dir") deferredFolderLinks.push({ target: start, error: linked });
          else noteFileLink(path.posix.basename(place), place, linked);
        }
      }
    }
    if (!handledLink && found.length === 0) {
      const visit = (current: string) => {
        const entries = context.reader.listFolder(current);
        if (entries === null) {
          context.unlisted.push({ folder: posix(path.relative(context.reader.filesRoot, current)) || ".", kind });
          return;
        }
        const linked = context.reader.linkFault(context.root, current);
        if (linked) {
          if (current === start) deferredFolderLinks.push({ target: current, error: linked });
          else noteFolderLink(current, linked);
          return;
        }
        if (current === start && context.reader.folder(current)) plainFolders.push(current);
        for (const entry of entries) {
          const full = path.join(current, entry.name);
          if (entry.isDirectory()) visit(full);
          else if (entry.isFile() && entry.name.endsWith(".md")) found.push({ name: posix(path.relative(start, full)), file: posix(path.relative(context.root, full)) });
          else if (entry.isSymbolicLink()) {
            const target = linkTarget(full);
            if (target === "dir") noteFolderLink(full, `it ${NOT_FOLLOWED}`);
            else if (entry.name.endsWith(".md")) noteFileLink(posix(path.relative(start, full)), posix(path.relative(context.root, full)), `it ${NOT_FOLLOWED}`);
            else if (target === "unknown") noteFolderLink(full, `it ${NOT_FOLLOWED}`);
          }
        }
      };
      visit(start);
    }
    for (const { name, file } of found) {
      const bytes = context.reader.read(path.join(context.root, file));
      const error = errorOf(file);
      if (error && !failed.has(file)) failed.set(file, { kind, name, file, error });
      if (!bytes || parts.has(file)) continue;
      parts.set(file, { kind, packId: context.packId, name, bytes, ...textFile(context, file, bytes, inText, kind) });
    }
  }
  // Checked after every place is visited so a linked manifest-declared folder pointing at the plain default folder, or at
  // a later plain declared folder, is recognized as taking nothing away regardless of declaration order.
  for (const { target, error } of deferredFolderLinks) {
    if (!plainFolders.some((plain) => leadsTo(target, plain))) noteFolderLink(target, error);
  }
  unread.push(...failed.values());
  return [...parts.values()];
}

function rootContext(packId: string, root: string, reader: PackReader, keeps: Keeps, allowPackageRunners: boolean): RootContext {
  const rootName = posix(path.relative(reader.filesRoot, path.resolve(root))) || ".";
  return { packId, root, rootName, alias: sha256(`${packId}\0${rootName}`).slice(0, 12), reader, seen: new Set(), bytes: 0, listings: new Map(), digests: new Map(), sets: new Map(), keeps, allowPackageRunners, unlisted: [] };
}

// skillFiles are the SKILL.md files of the pack's skills under this root, relative to it; skillsOnly reads only them,
// for skills under no plugin manifest, whose own folder stands as their root. A caller keeping only part of the root
// passes what it keeps.
export function readPluginParts(packId: string, root: string, filesRoot: string, reader = new PackReader(filesRoot), skillFiles: string[] = [], skillsOnly = false, keeps: Keeps = KEEP_ALL, allowPackageRunners = false): PluginParts {
  const context = rootContext(packId, root, reader, keeps, allowPackageRunners);
  // A manifest or config the caller does not keep is not there once the pack is saved, so it neither selects nor
  // declares anything.
  const readConfig = (relative: string | null): { bytes: Buffer; record: Record<string, unknown> } | null => {
    if (!relative || !keeps.takes(relative)) return null;
    const bytes = reader.read(path.join(root, relative));
    const parsed = bytes && parseObject(bytes);
    if (!bytes || !parsed) return null;
    return { bytes, record: parsed };
  };
  const inText: ExecPart[] = [];
  const unreadTexts: UnreadConfig[] = [];
  const noteUnreadText = (file: string) => {
    const found = reader.unread.has(path.resolve(root, file)) ? reader.unreadConfig(root, file, ["hook", "server"]) : null;
    if (found) unreadTexts.push(found);
  };
  const skills = skillFiles.flatMap((file) => {
    const bytes = reader.read(path.join(root, file));
    if (!bytes) noteUnreadText(file);
    return bytes ? [textFile(context, file, bytes, inText, "skill")] : [];
  });
  if (skillsOnly) return { root, commands: [], agents: [], skills, hooks: inText.filter((part) => part.kind === "hook"), servers: inText.filter((part) => part.kind === "server"), declarations: [], unlisted: [], unread: [], unreadConfigs: [], unreadTexts };
  const manifestFile = MANIFESTS.find((file) => readConfig(file) !== null) ?? null;
  const record = manifestFile ? readConfig(manifestFile)!.record : {};
  const configs = new Set<string>(MANIFESTS.filter((file) => keeps.takes(file) && reader.read(path.join(root, file))));
  const unreadConfigs: UnreadConfig[] = [];
  const noteUnread = (relative: string, kinds: readonly PartKind[]) => {
    const found = keeps.takes(relative) ? reader.unreadConfig(root, relative, kinds) : null;
    if (found) unreadConfigs.push(found);
  };
  // Only the first manifest that can be read says what the plugin holds, so one after it takes nothing away, and neither
  // does a link to it.
  for (const file of manifestFile ? MANIFESTS.slice(0, MANIFESTS.indexOf(manifestFile)) : MANIFESTS) {
    if (!manifestFile || !leadsTo(path.join(root, file), path.join(root, manifestFile))) noteUnread(file, PART_KINDS);
  }
  const unread: UnreadPart[] = [];
  const commands = textParts("command", context, record.commands, inText, unread, unreadConfigs);
  const agents = textParts("agent", context, record.agents, inText, unread, unreadConfigs);
  for (const { file } of unread) noteUnreadText(file);
  const hooks: ExecPart[] = inText.filter((part) => part.kind === "hook");
  const servers: ExecPart[] = inText.filter((part) => part.kind === "server");
  const hookFiles = new Set<string>();
  const serverFiles = new Set<string>();
  const declaredHooks = record.hooks;
  if (declaredHooks && typeof declaredHooks === "object" && !Array.isArray(declaredHooks) && manifestFile) {
    const inline = declaredHooks as Record<string, unknown>;
    hooks.push(...hookParts(context, manifestFile, inline.hooks ?? inline));
  } else for (const item of listed(declaredHooks)) {
    const relative = underRoot(item);
    if (relative) hookFiles.add(relative);
  }
  hookFiles.add("hooks/hooks.json");
  for (const relative of hookFiles) {
    const config = readConfig(relative);
    if (config) {
      configs.add(relative);
      hooks.push(...hookParts(context, relative, config.record.hooks ?? config.record));
    } else noteUnread(relative, ["hook"]);
  }
  const portable = readConfig("plugin.json");
  const portableSchema = portable && agentPluginMcpSchema(portable.record);
  // Beside another manifest, plugin.json only says whether the tool servers in mcp.json count, and as a link to that
  // manifest it says so only when that one does.
  const portableServers = reader.exact(path.join(root, AGENT_PLUGIN_MCP_FILE)) || reader.unreadConfig(root, AGENT_PLUGIN_MCP_FILE, ["server"]);
  if (manifestFile === MANIFESTS[0] && portableServers && (agentPluginMcpSchema(record) || !leadsTo(path.join(root, "plugin.json"), path.join(root, manifestFile)))) noteUnread("plugin.json", ["server"]);
  const declaredServers = portableSchema && manifestFile === "plugin.json" ? undefined : record.mcpServers;
  const serversIn = (config: string, value: unknown) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return;
    for (const [name, server] of Object.entries(value as Record<string, unknown>)) {
      context.reader.checkpoint();
      if (server && typeof server === "object" && !Array.isArray(server)) servers.push(serverPart(context, config, name, server as Record<string, unknown>));
    }
  };
  if (declaredServers && typeof declaredServers === "object" && !Array.isArray(declaredServers) && manifestFile) {
    serversIn(manifestFile, declaredServers);
  } else for (const item of listed(declaredServers)) {
    const relative = underRoot(item);
    if (relative) serverFiles.add(relative);
  }
  if (!portableSchema || manifestFile !== "plugin.json") serverFiles.add(".mcp.json");
  if (portableSchema) serverFiles.delete(AGENT_PLUGIN_MCP_FILE);
  for (const relative of serverFiles) {
    const config = readConfig(relative);
    if (config) {
      configs.add(relative);
      serversIn(relative, config.record.mcpServers ?? config.record.servers ?? config.record);
    } else noteUnread(relative, ["server"]);
  }
  if (portable && portableSchema) {
    const config = readConfig(AGENT_PLUGIN_MCP_FILE);
    if (config) {
      configs.add(AGENT_PLUGIN_MCP_FILE);
      const map = config.record.mcpServers;
      if (map && typeof map === "object" && !Array.isArray(map)) {
        const compatible = config.record.$schema === portableSchema && Object.keys(config.record).every((key) => key === "$schema" || key === "mcpServers");
        for (const [name, server] of Object.entries(map)) {
          if (!server || typeof server !== "object" || Array.isArray(server)) continue;
          const { entry, refusal } = portableServer(server);
          servers.push(serverPart(context, AGENT_PLUGIN_MCP_FILE, name, entry, undefined, {
            bytes: [digestOf(portable.bytes), digestOf(config.bytes)],
            refusal: !compatible ? "the Agent Plugins MCP schema does not match its manifest or the file has unsupported fields" : refusal,
          }));
        }
      }
    } else noteUnread(AGENT_PLUGIN_MCP_FILE, ["server"]);
  }
  const declarations = [...new Set([...configs, ...commands.map((part) => part.file), ...agents.map((part) => part.file)])].sort();
  return { root, commands, agents, skills, hooks, servers, declarations, unlisted: context.unlisted, unread, unreadConfigs, unreadTexts };
}

// The plugin roots of the manifests in a pack's files, for a plugin that brings parts and no skills. A manifest in a
// dot folder such as .claude-plugin belongs to the folder above it. A folder that refuses listing is added to
// unsearched, relative to the pack's files, since a plugin in it cannot be found; the rest of the pack is still
// searched, and a part that brings that folder is refused when its files are read. No link is followed, so each folder
// whose manifest may be behind one is added to linked.
export function manifestRoots(filesRoot: string, reader = new PackReader(filesRoot), unsearched: string[] = [], linked = new Set<string>()): string[] {
  const roots = new Set<string>();
  const pluginAt = (folder: string) => (path.basename(folder).startsWith(".") ? path.dirname(folder) : folder);
  const visit = (folder: string) => {
    const entries = reader.listFolder(folder);
    if (entries === null) {
      unsearched.push(posix(path.relative(reader.filesRoot, folder)) || ".");
      return;
    }
    for (const entry of entries) {
      const full = path.join(folder, entry.name);
      if (entry.isDirectory() && entry.name !== ".git") visit(full);
      else if (entry.isFile() && entry.name === "plugin.json" && MANIFESTS.some((manifest) => posix(full).endsWith(`/${manifest}`) || posix(full) === manifest)) {
        roots.add(pluginAt(folder));
      } else if (entry.isSymbolicLink()) linked.add(pluginAt(entry.name === "plugin.json" ? folder : full));
    }
  };
  visit(reader.filesRoot);
  if (isLink(reader.filesRoot)) linked.add(reader.filesRoot);
  return [...roots].sort();
}

const MANIFEST_FOLDERS = MANIFESTS.filter((manifest) => manifest.includes("/")).map((manifest) => manifest.split("/")[0]);

// Whether a folder manifestRoots could not list may hide a part, all three relative to the pack's files: the search
// cannot find a plugin root at or under that folder, or one whose manifest folder it is, nor a config file in it. A
// part elsewhere in the pack is found whatever that folder holds.
export function unsearchedHides(folder: string, root: string, config: string): boolean {
  const at = posix(root);
  return within(at, folder) || within(path.posix.join(at, posix(config)), folder) || MANIFEST_FOLDERS.some((name) => folder === path.posix.join(at, name));
}

export type UnreadConfigScope = Pick<UnreadSettings, "place" | "is" | "kinds">;

function manifestRoot(place: string): string {
  const dir = path.posix.dirname(posix(place));
  return dir !== "." && MANIFEST_FOLDERS.includes(path.posix.basename(dir)) ? path.posix.dirname(dir) : dir;
}

function isPortableServerManifest(found: UnreadConfigScope): boolean {
  return found.is === "manifest" && found.kinds.length === 1 && found.kinds[0] === "server";
}

// Whether an unreadable manifest, config or closed folder may hide a part of this kind at root/config, all relative to
// the pack's files, from the side that could not read it. A config hides only parts declared in that file; a server-only
// plugin.json beside another manifest hides only mcp.json at that root; any other manifest hides the parts of its own
// plugin root, since without it the side finds no plugin there or reads a later manifest.
export function unreadConfigHides(found: UnreadConfigScope, kind: PartKind, root: string, config: string): boolean {
  if (!found.kinds.includes(kind)) return false;
  const place = posix(found.place);
  const at = posix(root);
  if (found.is === "folder") return unsearchedHides(place, at, config);
  if (found.is === "config") return path.posix.join(at, posix(config)) === place;
  return at === manifestRoot(place) && (!isPortableServerManifest(found) || posix(config) === AGENT_PLUGIN_MCP_FILE);
}

// Whether a plugin's config or front matter file is read whichever of its manifests Packdeck reads, so an unreadable one
// changes nothing about its parts. Only a portable plugin.json leaves .mcp.json unread.
export function readUnderAnyManifest(config: string, embedded: boolean, manifest?: string): boolean {
  const file = posix(config);
  if (embedded) return path.posix.basename(file) === "SKILL.md" || within(file, "commands") || within(file, "agents");
  return file === "hooks/hooks.json" || (file === ".mcp.json" && manifest !== "plugin.json");
}

// Whether a side lists a part at root/config only because it could not read this manifest, so the other side cannot be
// expected to list it: a later manifest of the same plugin declared it, or a front matter file took its plugin root from
// a manifest further up, or, for a skill's SKILL.md at its own root, from no manifest at all.
export function unreadManifestAdds(found: UnreadConfigScope, kind: PartKind, root: string, config: string, embedded: boolean): boolean {
  if (found.is !== "manifest" || !found.kinds.includes(kind) || isPortableServerManifest(found)) return false;
  const place = posix(found.place);
  const owner = manifestRoot(place);
  const at = posix(root);
  const file = posix(config);
  if (at === owner) return !readUnderAnyManifest(file, embedded, path.posix.relative(owner, place));
  if (!embedded) return false;
  return file === "SKILL.md" ? within(at, owner) : within(owner, at) && within(path.posix.join(at, file), owner);
}

// The parts each pack holds, read once for one operation, so a profile listing, a write of every profile's plugin and
// the check of each agent's copies read and digest a pack's files once rather than once per profile or copy. An
// operation makes a new one, so it never sees files from before it began.
export type Inventory = Map<string, PackParts>;

// A pack's parts by plugin root, with the folders Packdeck could not list while looking for plugin manifests or for a
// plugin's commands and subagents, and the manifests and configs it could not read or use, each once, so a caller can name
// them rather than leave out what they hold without a word.
export type PackParts = PluginParts[] & {
  unsearched: string[];
  unreadConfigs: UnreadConfig[];
  // Each command and subagent file that could not be read or used, under every plugin root that names it, also one whose
  // manifest cannot be read, with its entry in unreadFiles.
  unreadParts: Array<{ root: string; part: UnreadPart; found: UnreadPackFile }>;
  // All of the above and the skill files that may declare hooks, each once for the part lists.
  unreadFiles: UnreadPackFile[];
};

// Every plugin part a pack holds, from the plugin roots above its skills in Packdeck's copy, or from its manifests when
// it holds no skills.
export function packParts(filesRoot: string, pack: PackRecord, inventory?: Inventory, policy?: PartPolicy): PackParts {
  const allowPackageRunners = policy?.allowPackageRunners === true;
  const key = `${pack.id}\0${path.resolve(filesRoot)}\0${allowPackageRunners ? "1" : "0"}`;
  const known = inventory?.get(key);
  if (known) return known;
  const parts = readPackParts(filesRoot, pack, allowPackageRunners);
  inventory?.set(key, parts);
  return parts;
}

function readPackParts(filesRoot: string, pack: PackRecord, allowPackageRunners: boolean): PackParts {
  const unsearched: string[] = [];
  if (pack.origin === "installed" || pack.libraryOnly) return Object.assign([], { unsearched, unreadConfigs: [], unreadParts: [], unreadFiles: [] });
  const reader = new PackReader(filesRoot);
  const linked = new Set<string>();
  const roots = pack.skills.length > 0 ? pluginRoots(filesRoot, pack.skills.map((skill) => skill.directory), reader) : manifestRoots(filesRoot, reader, unsearched, linked);
  // Each skill's SKILL.md is read with the plugin root above it, or with its own folder when no manifest is above it.
  const skillsAt = new Map<string, string[]>(roots.map((root) => [root, []]));
  const loose = new Set<string>();
  const unreadConfigs: UnreadConfig[] = [];
  const unmarkedParts: Array<{ root: string; part: UnreadPart }> = [];
  const unmarkedFolders: UnlistedFolder[] = [];
  // Kept out of unreadConfigs, from which a switch names what it leaves out: there the manifest stands for these.
  const unmarkedLinks: UnreadConfig[] = [];
  // A manifest that cannot be read, or that a link leads to, marks no plugin root, so neither it nor that plugin's own
  // configs, commands and subagents are met below.
  const noteUnmarked = (folder: string) => {
    const manifests = MANIFESTS.flatMap((file) => reader.unreadConfig(folder, file, PART_KINDS) ?? []);
    unreadConfigs.push(...manifests);
    if (!manifests.some((found) => found.is === "manifest")) return;
    unreadConfigs.push(...[reader.unreadConfig(folder, "hooks/hooks.json", ["hook"]) ?? [], reader.unreadConfig(folder, ".mcp.json", ["server"]) ?? []].flat());
    // With the plugin's whole folder behind a link, the manifest's entry already names that link.
    if (!reader.folder(folder)) return;
    const context = rootContext(pack.id, folder, reader, KEEP_ALL, allowPackageRunners);
    const unread: UnreadPart[] = [];
    for (const kind of ["command", "agent"] as const) textParts(kind, context, undefined, [], unread, unmarkedLinks);
    unmarkedParts.push(...unread.map((part) => ({ root: folder, part })));
    unmarkedFolders.push(...context.unlisted);
  };
  for (const folder of linked) if (!roots.includes(folder)) noteUnmarked(folder);
  // A pack without skills was added for a plugin, so with all its files behind a link that plugin is lost, also where its
  // files are too deep to be named.
  if (pack.skills.length === 0 && unreadConfigs.length === 0 && isLink(reader.filesRoot)) unreadConfigs.push({ place: ".", is: "folder", kinds: PART_KINDS, error: `it ${NOT_FOLLOWED}` });
  const passed = new Set<string>();
  for (const skill of pack.skills) {
    const root = pluginRootOf(filesRoot, skill.directory, reader);
    for (let folder = path.resolve(skill.directory); folder !== root && !passed.has(folder); folder = path.dirname(folder)) {
      passed.add(folder);
      noteUnmarked(folder);
      if (folder === reader.filesRoot) break;
    }
    if (root) skillsAt.get(root)?.push(posix(path.relative(root, path.join(skill.directory, "SKILL.md"))));
    else loose.add(path.resolve(skill.directory));
  }
  const parts = [
    ...roots.map((root) => readPluginParts(pack.id, root, filesRoot, reader, skillsAt.get(root) ?? [], false, KEEP_ALL, allowPackageRunners)),
    ...[...loose].sort().map((folder) => readPluginParts(pack.id, folder, filesRoot, reader, ["SKILL.md"], true, KEEP_ALL, allowPackageRunners)),
  ];
  const configs = onePerPlace([...unreadConfigs, ...parts.flatMap((group) => group.unreadConfigs)]);
  const fullPath = (place: string) => path.join(reader.filesRoot, place);
  // Only skill hooks run from front matter. A switch names the skill itself, so keep these warnings out of configs.
  // A failed folder listing need not hide a manifest. Omit the skill only if a manifest already names the same link.
  const namedLinks = new Set(configs
    .filter(({ is, kinds }) => is === "manifest" && kinds.includes("hook"))
    .map(({ place }) => reader.linkOnWay(fullPath(place))));
  const unreadSkills = pack.skills.flatMap(({ directory }) => {
    const file = path.join(directory, "SKILL.md");
    if (reader.read(file)) return []; // Never judge readable Markdown as a JSON config.
    const link = reader.linkOnWay(file);
    if (link && namedLinks.has(link)) return [];
    return reader.unreadConfig(directory, "SKILL.md", ["hook"]) ?? [];
  });
  const places = onePerPlace([...configs, ...unmarkedLinks, ...unreadSkills]);
  // Two plugins of one pack can name the same command or subagent file, which is one entry in every list.
  const partFiles = new Map<string, UnreadPackFile>();
  const unreadParts = [...parts.flatMap((group) => group.unread.map((part) => ({ root: group.root, part }))), ...unmarkedParts].map(({ root, part }) => {
    const file = posix(path.relative(reader.filesRoot, path.join(root, part.file)));
    const key = `${part.kind}\0${file}`;
    const found = partFiles.get(key) ?? { packId: pack.id, file, path: fullPath(file), is: "part" as const, kinds: [part.kind], name: part.name, code: codeOf(part.error) };
    partFiles.set(key, found);
    return { root, part, found };
  });
  // The search for manifests goes through every folder, so one it could not list may hold any kind of part.
  const closedFolders = new Map<string, Set<PartKind>>(unsearched.map((folder) => [folder, new Set(PART_KINDS)]));
  for (const { folder, kind } of [...parts.flatMap((group) => group.unlisted), ...unmarkedFolders]) {
    closedFolders.set(folder, (closedFolders.get(folder) ?? new Set<PartKind>()).add(kind));
  }
  const unreadFiles: UnreadPackFile[] = [
    ...places.map(({ place, is, kinds, error }) => ({ packId: pack.id, file: place, path: fullPath(place), is, kinds: [...kinds], code: codeOf(error) })),
    ...partFiles.values(),
    ...[...closedFolders].filter(([folder]) => !places.some(({ place }) => place === folder)).map(([folder, kinds]) => ({
      packId: pack.id, file: folder, path: fullPath(folder), is: kinds.has("hook") ? "folder" as const : "part-folder" as const, kinds: PART_KINDS.filter((kind) => kinds.has(kind)), code: codeOf(reader.unlistedError(folder)), unlisted: true as const,
    })),
  ].sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));
  // Finding manifests and reading a plugin's commands can both meet one folder that refuses listing; it is named once.
  return Object.assign(parts, {
    unsearched: [...new Set([...unsearched, ...parts.flatMap((group) => group.unlisted.map(({ folder }) => folder))])],
    unreadConfigs: configs,
    unreadParts,
    unreadFiles,
  });
}

export type Target = "claude" | "codex" | "antigravity";
export type HookTarget = Target | "grok";

// Events Claude Code documents for hooks (https://code.claude.com/docs/en/hooks); event names are case-sensitive.
export const CLAUDE_EVENTS: ReadonlySet<string> = new Set([
  "SessionStart", "Setup", "UserPromptSubmit", "UserPromptExpansion", "PreSkillShellCommand",
  "PreToolUse", "PermissionRequest", "PermissionDenied", "PostToolUse", "PostToolUseFailure",
  "PostToolBatch", "Notification", "MessageDisplay", "SubagentStart", "SubagentStop",
  "TaskCreated", "TaskCompleted", "Stop", "StopFailure", "Interrupt", "TeammateIdle",
  "InstructionsLoaded", "ConfigChange", "CwdChanged", "DirectoryAdded", "FileChanged",
  "WorktreeCreate", "WorktreeRemove", "PreCompact", "PostCompact", "PreModelSwitch",
  "PostModelSwitch", "Elicitation", "ElicitationResult", "SessionEnd",
]);
// PascalCase hook events and documented alias (SubagentEnd) that Grok Build terminal accepts
// (xai-org/grok-build xai-grok-hooks/src/event.rs). Its snake_case and camelCase aliases start with lowercase letters
// and stay refused by EVENT_NAME for pack hooks.
export const GROK_EVENTS: ReadonlySet<string> = new Set([
  "SessionStart", "UserPromptSubmit", "PreToolUse", "PostToolUse", "PostToolUseFailure",
  "PermissionDenied", "Stop", "StopFailure", "StopCancelled", "Notification",
  "SubagentStart", "SubagentStop", "SubagentEnd", "PreCompact", "PostCompact", "SessionEnd",
]);
const CLAUDE_EVENT_BY_LOWER = new Map([...CLAUDE_EVENTS].map((event) => [event.toLowerCase(), event]));
// Maps lowercased documented Grok Build event names and Cursor-compat aliases to the PascalCase pack event name Grok
// Build accepts (Grok Build accepts Cursor aliases only in exact camelCase, which EVENT_NAME refuses for pack hooks).
const GROK_EVENT_BY_LOWER = new Map<string, string>([
  ...[...GROK_EVENTS].map((event): [string, string] => [event.toLowerCase(), event]),
  ["beforesubmitprompt", "UserPromptSubmit"],
  ["beforeshellexecution", "PreToolUse"],
  ["beforemcpexecution", "PreToolUse"],
  ["beforereadfile", "PreToolUse"],
  ["aftershellexecution", "PostToolUse"],
  ["aftermcpexecution", "PostToolUse"],
  ["afterfileedit", "PostToolUse"],
  ["afteragentresponse", "PostToolUse"],
  ["afteragentthought", "PostToolUse"],
]);

// Antigravity's names for the Claude Code tools a hook matcher names, as agy plugin validate 1.5 gives them. A matcher
// that names anything else is not written for Antigravity, since it would match something else or nothing.
const ANTIGRAVITY_TOOLS: Record<string, string[]> = {
  Bash: ["run_command"],
  Edit: ["replace_file_content", "edit_file"],
  MultiEdit: ["multi_replace_file_content", "edit_file"],
  Write: ["write_to_file", "write_file"],
  Read: ["view_file", "read_file"],
  Grep: ["grep_search"],
  Glob: ["find_by_name"],
  WebFetch: ["read_url_content"],
  Task: ["invoke_subagent"],
};
// Events Antigravity runs hooks on, as agy plugin validate 1.6.4 names them for a hooks.json in Antigravity's own form.
// Google's plugins page names only four, without PreInvocation and PostInvocation.
export const ANTIGRAVITY_EVENTS: ReadonlySet<string> = new Set(["SessionStart", "PreInvocation", "PostInvocation", "Stop", "PreToolUse", "PostToolUse"]);
// Events Codex runs hooks on, as its hooks documentation lists them for command hooks.
export const CODEX_EVENTS: ReadonlySet<string> = new Set([
  "PreModelRequest", "PostModelRequest", "PreToolUse", "PermissionRequest", "PostToolUse", "PreCompact", "PostCompact",
  "SessionStart", "SessionEnd", "UserPromptSubmit", "SubagentStart", "SubagentStop", "Stop", "Interrupt",
]);

export function antigravityMatcher(matcher: string | undefined): string | null | undefined {
  if (matcher === undefined || matcher === "" || matcher === "*") return matcher;
  const names = matcher.split("|");
  if (!names.every((item) => Object.hasOwn(ANTIGRAVITY_TOOLS, item))) return null;
  return [...new Set(names.flatMap((item) => ANTIGRAVITY_TOOLS[item]))].join("|");
}

// Packdeck writes Antigravity's tool events grouped under a matcher and its other events as bare entries.
export function antigravityHookGrouped(event: string | undefined): boolean {
  return event === "PreToolUse" || event === "PostToolUse";
}

// Characters a POSIX shell neither expands nor splits outside quotes, so a word of only these needs no quoting.
export const PLAIN_WORD = /^[A-Za-z0-9_./:@%+=,-]+$/;
const shellWord = (word: string) => (PLAIN_WORD.test(word) ? word : `'${word.replaceAll("'", `'\\''`)}'`);

// The program a hook's script asks env for, when the system starts that script the way Packdeck read it: Linux and macOS
// read a first line only up to a length, keep a carriage return in its last word, and split it at spaces and tabs alone.
// Only then does a settings hook that starts the script directly run wherever a shell finds the program. Null for any
// other hook, and on Windows, where the agent's own shell picks the program. The name needs no quoting.
export function envProgram(bytes: Buffer | undefined): string | null {
  if (!bytes || process.platform === "win32") return null;
  const head = bytes.subarray(0, 127).toString("latin1");
  const line = /^#![ \t]*((?:\/usr)?\/bin\/env)[ \t]+([\w/][\w.+/-]*)[ \t]*\n/.exec(head);
  return line && installedAt(line[1]) ? line[2] : null;
}

// The program the system runs a script with, when its first line gives that program by full path or through env, and no
// option that a start through the program alone would leave out.
export function firstLineProgram(bytes: Buffer | undefined): string | null {
  if (!bytes || process.platform === "win32") return null;
  return /^#![ \t]*(\/[\w.+/-]+)[ \t]*\n/.exec(bytes.subarray(0, 127).toString("latin1"))?.[1] ?? envProgram(bytes);
}

export function askedProgram(part: ExecPart): string | null {
  return part.kind === "hook" && part.runWith && part.entryPoints.length === 1 ? envProgram(part.support.get(part.entryPoints[0])) : null;
}

// Beside a settings hook that starts the same script directly, the pack's copy ends here when env finds the script's
// program, since the settings' copy runs then, and starts with the program Packdeck found when it does not. The question
// looks as env does, for a file that can run in each folder of PATH in turn, because a shell's own lookup also names a
// function, an alias, a builtin or a file that cannot run, and env starts none of those. PATH is split by hand since zsh
// leaves a variable in one piece, and in a subshell so that p and d never reach the hook.
const askingFor = (program: string): string =>
  program.includes("/")
    ? `[ -f ${program} ] && [ -x ${program} ] || `
    : `(p="\${PATH}:"; while [ "$p" ]; do d=\${p%%:*}; p=\${p#*:}; [ -f "\${d:-.}/${program}" ] && [ -x "\${d:-.}/${program}" ] && exit; done; exit 1) || `;

// A hook command without the question askingFor puts before it, or the same command when it asks nothing.
export function withoutQuestion(command: string): string {
  const program = /^(?:\[ -f |\(p=[^/]*\/)([\w/][\w.+/-]*)/.exec(command)?.[1];
  const question = program === undefined ? "" : askingFor(program);
  return command.startsWith(question) ? command.slice(question.length) : command;
}

export type Written = { entry: Record<string, unknown>; matcher?: string } | { reason: string };

// Returns why Claude Code or Grok Build terminal ignores a pack hook's event spelling when it is a wrong-case spelling
// of an event (or documented alias) that agent documents, or null for accepted spellings and unknown events.
export function packHookEventRejection(part: ExecPart, target: "claude" | "grok"): string | null {
  if (part.kind !== "hook" || !part.event) return null;
  if (part.inText && target === "grok") return "Grok Build terminal reads no hooks or tool servers from a command's, subagent's or skill's front matter";
  const event = part.event;
  if (target === "claude") {
    const expected = CLAUDE_EVENT_BY_LOWER.get(event.toLowerCase());
    return expected && expected !== event ? `event names are case-sensitive; use ${expected}` : null;
  }
  if (GROK_EVENTS.has(event)) return null;
  const expected = GROK_EVENT_BY_LOWER.get(event.toLowerCase());
  if (!expected) return null;
  return expected.toLowerCase() === event.toLowerCase()
    ? `event names are case-sensitive; use ${expected}`
    : `Grok Build ignores ${event}; use ${expected}`;
}

// The entry Packdeck writes for one agent, built from the words it checked rather than copied from the pack, with only
// the fields it checked and in that agent's own form, or why it is not written for that agent. The installed program
// is written where it was found and the plugin root rewritten to the part's folder; each hook word is quoted so a POSIX
// shell reads the words that were checked. Claude Code starts from ${CLAUDE_PLUGIN_ROOT}; Codex reads the plugin root
// from the environment it gives a hook and starts a server in the folder its cwd names; Antigravity runs hooks in the
// plugin folder and gives servers ${PLUGIN_ROOT}. Codex and Antigravity reach an address only as streamable HTTP
// (checked with codex exec 0.174 and agy plugin validate 1.5), so an SSE server is written for Claude Code alone; Codex
// reads headers as http_headers. asks writes a hook that has an askedProgram so that it asks for the program first.
export function targetEntry(part: ExecPart, target: HookTarget, asks = false, platform: NodeJS.Platform = process.platform): Written {
  const place = `parts/${part.alias}`;
  if (part.inText && target !== "claude") return { reason: `${target === "codex" ? "Codex" : target === "grok" ? "Grok Build terminal" : "Antigravity"} reads no hooks or tool servers from a command's, subagent's or skill's front matter` };
  if (target === "claude" || target === "grok") {
    const rejected = packHookEventRejection(part, target);
    if (rejected) return { reason: rejected };
  }
  const name = target === "codex" ? "Codex" : "Antigravity";
  if (part.launch === null) {
    const field = URL_FIELDS.find((item) => part.entry[item] !== undefined)!;
    const url = part.entry[field];
    const headers = part.entry.headers ?? part.entry.http_headers;
    if (target === "claude" || target === "grok") return { entry: { type: part.entry.type ?? "http", url, ...(headers !== undefined ? { headers } : {}) } };
    if (part.entry.type === "sse") return { reason: `${name} reaches an address only as streamable HTTP, and this server uses SSE` };
    return { entry: { url, ...(headers !== undefined ? { [target === "codex" ? "http_headers" : "headers"]: headers } : {}) } };
  }
  const words = part.runWith ? [...part.runWith, ...part.launch] : part.launch.map((word, index) => (index === 0 && part.program ? part.program : word));
  if (part.kind === "server") {
    const env = part.entry.env !== undefined ? { env: part.entry.env } : {};
    // Codex substitutes no variable in a server's words and gives it no plugin root, but reads a relative cwd from the
    // plugin's own folder (seen with codex exec 0.174), so a server that runs a file of the pack starts there.
    if (target === "codex") {
      // Which folder a relative program path is read from once cwd is set differs between systems.
      if (words[0].includes(ROOT_WORD)) return { reason: "it starts a file of the pack directly, and Codex gives a server no plugin root to start it from" };
      const inPack = words.some((word) => word.includes(ROOT_WORD));
      const placed = words.map((word) => word.replaceAll(ROOT_WORD, `./${place}`));
      return { entry: { command: placed[0], args: placed.slice(1), ...env, ...(inPack ? { cwd: "." } : {}) } };
    }
    const placed = words.map((word) => word.replaceAll(ROOT_WORD, `${target === "claude" || target === "grok" ? ROOT_WORD : "${PLUGIN_ROOT}"}/${place}`));
    return { entry: { command: placed[0], args: placed.slice(1), ...env } };
  }
  const timeout = part.entry.timeout !== undefined ? { timeout: part.entry.timeout } : {};
  const matcher = part.matcher !== undefined ? { matcher: part.matcher } : {};
  // Forward slashes keep a Windows program path one word in a POSIX shell.
  const spelled = words.map((word, index) => (index === 0 && (part.program || part.runWith) ? word.replaceAll("\\", "/") : word));
  if (target === "antigravity") {
    const translated = antigravityMatcher(part.matcher);
    if (!ANTIGRAVITY_EVENTS.has(part.event!)) return { reason: `Antigravity has no ${part.event} event` };
    if (translated === null) return { reason: "its matcher names tools Antigravity calls by other names" };
    const placed = spelled.map((word) => word.replaceAll(ROOT_WORD, `./${place}`));
    // Antigravity's hook shell is not documented, so a hook whose words need quoting is not written for it.
    if (!placed.every((word) => PLAIN_WORD.test(word))) return { reason: "its command has words that need quoting, and Packdeck does not know which shell Antigravity reads them with" };
    return { entry: { type: "command", command: placed.join(" "), ...timeout }, ...(translated && antigravityHookGrouped(part.event) ? { matcher: translated } : {}) };
  }
  const program = asks ? askedProgram(part) : null;
  const posixCommand = (root: string) =>
    (program ? askingFor(program) : "") + spelled
      .map((word) => (word === "" ? "''" : word.split(ROOT_WORD).map((piece, at) => (at > 0 ? `/${place}${piece}` : piece)).map((piece) => (piece === "" ? "" : shellWord(piece))).join(root)))
      .join(" ");
  if (target === "claude" || target === "grok") return { entry: { type: "command", command: posixCommand(`"${ROOT_WORD}"`), ...timeout }, ...matcher };
  if (!CODEX_EVENTS.has(part.event!)) return { reason: `Codex has no ${part.event} event` };
  // Codex runs a hook's command through a POSIX shell, and its commandWindows through PowerShell on Windows. Both read
  // the plugin root from the environment Codex gives the hook rather than from Codex's own text substitution, so the
  // root's spelling is never read as shell words. PowerShell ends a single-quoted word at any of four quote marks and
  // passes double quotes inside an argument differently between versions, so a word holding one is not written.
  if (spelled.some((word) => word.includes('"'))) return { reason: "its command has a double quote, which PowerShell passes on differently between versions" };
  // PowerShell puts double quotes around an argument that holds a space. Windows PowerShell doubles no backslash before
  // the closing one, so the program reads \" as a quote and takes the next words into the same argument; PowerShell 6 and
  // later doubles it. The plugin's folder can hold a space.
  if (platform === "win32" && spelled.some((word) => /\\$/.test(word) && (/\s/.test(word) || word.includes(ROOT_WORD)))) return { reason: "its command has an argument with a space that ends in a backslash, which PowerShell passes on differently between versions" };
  const quoted = (word: string) => `'${word.replace(/['‘’‚‛]/g, (mark) => mark + mark)}'`;
  // PowerShell before 7.3 leaves an empty argument out, so the ones after it move up, and passes '""' on as an empty one.
  // 7.3 and later pass '""' on as two quote marks unless this variable, which earlier versions do not read, says Legacy.
  const empty = platform === "win32" && spelled.includes("");
  const windows = spelled.map((word) => {
    if (empty && word === "") return `'""'`;
    if (!word.includes(ROOT_WORD)) return quoted(word);
    const pieces = word.split(ROOT_WORD).flatMap((piece, at) => [...(at > 0 ? ["$env:PLUGIN_ROOT", quoted(`/${place}`)] : []), ...(piece === "" ? [] : [quoted(piece)])]);
    return `(${pieces.join(" + ")})`;
  });
  return { entry: { type: "command", command: posixCommand('"$PLUGIN_ROOT"'), commandWindows: `${empty ? "$PSNativeCommandArgumentPassing = 'Legacy'; " : ""}& ${windows.join(" ")}`, ...timeout }, ...matcher };
}

// What a person is shown before a yes: for each agent, the entry written for it, with environment and header values
// hidden since they can hold keys, or why it is not written there.
export function shownEntries(part: ExecPart): Record<Target, Record<string, unknown>> {
  const hide = (value: unknown) => (value && typeof value === "object" ? Object.fromEntries(Object.keys(value).map((key) => [key, "(value hidden)"])) : value);
  const shown = (target: Target): Record<string, unknown> => {
    const written = targetEntry(part, target);
    if ("reason" in written) return { leftOut: written.reason };
    const entry = { ...written.entry };
    for (const key of ["env", "headers", "http_headers"]) if (entry[key] !== undefined) entry[key] = hide(entry[key]);
    return { ...(written.matcher !== undefined ? { matcher: written.matcher } : {}), ...entry };
  };
  return { claude: shown("claude"), codex: shown("codex"), antigravity: shown("antigravity") };
}

// The files through which each agent reads a generated plugin's hooks and tool servers, and whose form each holds.
export const DECLARATION_FILES: { file: string; form: Target; kind: ExecPart["kind"] }[] = [
  { file: "hooks/hooks.json", form: "claude", kind: "hook" },
  { file: ".mcp.json", form: "claude", kind: "server" },
  { file: "hooks/codex-hooks.json", form: "codex", kind: "hook" },
  { file: "codex-mcp.json", form: "codex", kind: "server" },
  { file: "hooks.json", form: "antigravity", kind: "hook" },
  { file: "mcp_config.json", form: "antigravity", kind: "server" },
];
// Folders whose Markdown files an agent reads as commands, subagents or skills, whose front matter can declare hooks
// and tool servers. Marketplace manifests omit grok-skills/, which Grok Build's projection routes as skills, so it is
// audited here too before any saved copy is reused.
const TEXT_FOLDERS = ["commands", "agents", "skills", "command-skills", "grok-skills"];
const ROUTE_KEYS = ["hooks", "mcpServers", "commands", "agents", "skills"];

// unverified is what the audit says of a declaration, or of a place where one would be, that it could not read, such as
// a hook or tool server too deep to read; the declarations beside it are still compared.
// reference marks a named reference to a tool server declared elsewhere, which holds no program of its own.
type Declaration = { kind: ExecPart["kind"]; name: string; text: string; unverified?: string; reference?: true };

const TOO_BIG = "nested too deep or too wide for Packdeck to read";
// A tool server Packdeck writes for a script of the pack starts through the script's interpreter and at most one option
// before the server's own arguments, so a copy's list may hold that many more than the source limit allows.
const audited = (value: unknown) => beyondLimits(value, () => {}, DEEPEST, WIDEST + 2);
const unverifiedAs = (kind: ExecPart["kind"], what: string): Declaration => ({ kind, name: "", text: "", unverified: what });
// Whether a hook asks first follows the agent's settings, which can change after a copy is written, and it starts the
// same program and script either way, so a yes to the hook covers both.
const withoutAsking = (form: Target, entry: unknown): unknown => {
  const command = form !== "antigravity" && entry && typeof entry === "object" ? (entry as Record<string, unknown>).command : undefined;
  return typeof command === "string" ? { ...(entry as Record<string, unknown>), command: withoutQuestion(command) } : entry;
};
// A matcher is classified once for its group, not once for each hook in it.
const hookDeclaration = (form: Target, event: string, matcher: unknown, entry: unknown): Declaration =>
  audited(entry) ? { kind: "hook", name: `hook on ${event}`, text: "", unverified: `a hook on ${event} ${TOO_BIG}` } : { kind: "hook", name: `hook on ${event}`, text: canonical({ form, kind: "hook", event, matcher: matcher ?? null, entry: withoutAsking(form, entry) }) };
const serverDeclaration = (form: Target, name: string, entry: unknown): Declaration =>
  audited(entry) ? { kind: "server", name: `tool server ${name}`, text: "", unverified: `a tool server ${name} ${TOO_BIG}` } : { kind: "server", name: `tool server ${name}`, text: canonical({ form, kind: "server", name, entry }) };

// Each hook and tool server a declaration value holds, or null when the whole value is not in a shape Packdeck writes,
// so where one declaration ends and the next begins cannot be told. An item or event whose own shape is not one
// Packdeck writes is reported as unverified in its place, and those beside it are still read.
function readDeclarations(form: Target, kind: ExecPart["kind"], value: unknown, inText: boolean): Declaration[] | null {
  const isMap = (item: unknown): item is Record<string, unknown> => !!item && typeof item === "object" && !Array.isArray(item);
  const out: Declaration[] = [];
  if (kind === "server") {
    const servers = inText ? value : isMap(value) ? value.mcpServers : null;
    if (Array.isArray(servers) && inText) {
      for (const item of servers) {
        // A named reference to a server declared elsewhere decides which server runs here, so it is compared by its name.
        if (typeof item === "string") {
          out.push({ kind: "server", name: `tool server reference ${item}`, text: canonical({ form, kind: "server", reference: item }), reference: true });
          continue;
        }
        if (!isMap(item) || Object.keys(item).length !== 1) {
          out.push(unverifiedAs("server", "a tool server list item Packdeck cannot read"));
          continue;
        }
        const [name, entry] = Object.entries(item)[0];
        out.push(serverDeclaration(form, name, entry));
      }
      return out;
    }
    if (!isMap(servers)) return null;
    for (const [name, entry] of Object.entries(servers)) out.push(serverDeclaration(form, name, entry));
    return out;
  }
  const groupsOf = (events: unknown, grouped: boolean): boolean => {
    if (!isMap(events)) return false;
    for (const [event, list] of Object.entries(events)) {
      if (!Array.isArray(list)) {
        out.push(unverifiedAs("hook", `the hooks on ${event} are not a list Packdeck can read`));
        continue;
      }
      for (const item of list) {
        if (isMap(item) && Array.isArray(item.hooks)) {
          // Packdeck writes a matcher as text or not at all; one in another shape, checked once here, leaves the group's
          // hooks uncompared and is reported once.
          if (item.matcher !== undefined && (typeof item.matcher !== "string" || item.matcher.length > MATCHER_MAX)) out.push(unverifiedAs("hook", `a group of hooks on ${event} with a matcher that is not text or is longer than Packdeck reads`));
          else for (const entry of item.hooks) out.push(hookDeclaration(form, event, item.matcher, entry));
        } else if (!grouped && isMap(item)) out.push(hookDeclaration(form, event, null, item));
        else out.push(unverifiedAs("hook", `a group of hooks on ${event} Packdeck cannot read`));
      }
    }
    return true;
  };
  if (form === "antigravity") {
    // Antigravity's file holds one map of events under each of its own keys; an event outside a group has no matcher.
    if (!isMap(value)) return null;
    for (const [section, events] of Object.entries(value)) if (!groupsOf(events, false)) out.push(unverifiedAs("hook", `the hooks under ${section} are not a map of events Packdeck can read`));
    return out;
  }
  const events = inText ? value : isMap(value) ? value.hooks : null;
  return groupsOf(events, true) ? out : null;
}

// A plugin's files as a payload check reads them: a folder on disk, or the files Packdeck would write, by their place in
// the plugin. null is a file or folder that is not there; "unreadable" one that is there but cannot be read.
export type PayloadSource = {
  read(relative: string): Buffer | null | "unreadable";
  list(relative: string): { name: string; folder: boolean }[] | null | "unreadable";
  // The one spelling of a path the source holds, so two names for one file or folder are read and matched as one.
  spell?(relative: string): string;
  // True for a path whose spelling was not looked up, so it may be another name for a place already counted.
  unchecked?(relative: string): boolean;
};

// Visits a folder's entries one at a time, stopping when visit answers false, so a folder past a limit is never read
// whole; false when it stopped. Entries come in the file system's own order, so callers sort what they keep by byName.
export const byName = (a: { name: string }, b: { name: string }) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
export function eachEntry(folder: string, visit: (entry: fs.Dirent) => boolean): boolean {
  const dir = fs.opendirSync(folder);
  try {
    for (let entry = dir.readSync(); entry !== null; entry = dir.readSync()) if (!visit(entry)) return false;
    return true;
  } finally {
    dir.closeSync();
  }
}

// One spelling of a path within a copy, so commands, ./commands and commands/ are one folder.
const samePath = (relative: string) => path.posix.normalize(relative).replace(/(.)\/+$/, "$1");

// A copy is read the way a pack is: never through a link, only plain files and folders, and no more of it than the
// limits a pack's own files are read under; anything else is unreadable, so it is named rather than trusted.
export function folderSource(folder: string, onLimit?: (kind: "files" | "bytes", relative: string) => void): PayloadSource {
  const budget = { files: SOURCE_LIMITS.files, bytes: SOURCE_LIMITS.bytes };
  // Each path counts once against the file limit, and each file's bytes once, whether it is met in a listing, a read
  // or both, and however often a manifest names it again.
  const counted = new Set<string>();
  const weighed = new Set<string>();
  const count = (relative: string) => {
    const key = samePath(relative);
    if (counted.has(key)) return true;
    if (budget.files === 0) {
      onLimit?.("files", relative);
      return false;
    }
    counted.add(key);
    budget.files -= 1;
    return true;
  };
  const look = (relative: string): fs.Stats | null | "unreadable" => {
    const target = path.join(folder, relative);
    let stats: fs.Stats;
    try {
      stats = fs.lstatSync(target);
    } catch (error) {
      // Absent only where the folders on the way were seen plainly; a link or an error there leaves it unknown.
      return (error as NodeJS.ErrnoException).code === "ENOENT" && missingPlainly(target, folder) && !reachedThroughLink(folder, path.dirname(folder)) ? null : "unreadable";
    }
    return reachedThroughLink(target, folder) || reachedThroughLink(folder, path.dirname(folder)) ? "unreadable" : stats;
  };
  // The spelling the file system keeps for a path, so on a volume that ignores letter case Commands and commands are one
  // folder to a reader that asks for paths by it, as readPayload does; it is asked for only once a path is found with no
  // link on the way, so it never leads outside the copy.
  // Looking up a spelling has a limit of its own, apart from the files counted, so a name spelled another way and the
  // file it names cost one place against the reading limit, not two.
  const spellings = new Map<string, string>();
  let probes = SOURCE_LIMITS.files;
  let base: string | null = null;
  const spell = (relative: string): string => {
    const plain = samePath(relative);
    const known = spellings.get(plain);
    if (known !== undefined) return known;
    let spelled = plain;
    // A path past the lookup limit keeps its own spelling unasked and is not remembered, so a reader that asks
    // `unchecked` does not take it for a place of its own and the names it skips cost no state.
    if (probes <= 0) {
      onLimit?.("files", plain);
      return plain;
    }
    probes -= 1;
    const stats = look(plain);
    if (stats !== null && stats !== "unreadable") {
      try {
        base ??= fs.realpathSync.native(folder);
        const real = path.relative(base, fs.realpathSync.native(path.join(folder, plain))).split(path.sep).join("/");
        if (real === "") spelled = ".";
        else if (!real.startsWith("..") && !path.isAbsolute(real)) spelled = real;
      } catch {
        // The path keeps its own spelling; reading it says whether it can be read.
      }
    }
    spellings.set(plain, spelled);
    return spelled;
  };
  // Each path is read or listed once, however often a manifest names it again, and later asks get the same answer.
  const reads = new Map<string, Buffer | null | "unreadable">();
  const lists = new Map<string, { name: string; folder: boolean }[] | null | "unreadable">();
  const once = <T>(known: Map<string, T>, relative: string, work: () => T): T => {
    const key = samePath(relative);
    if (!known.has(key)) known.set(key, work());
    return known.get(key)!;
  };
  return {
    spell,
    unchecked: (relative: string) => probes <= 0 && !spellings.has(samePath(relative)),
    // A path counts against the limit before the file system is asked about it, so a manifest naming more places than
    // the limit, there or not, costs no more than the limit in reads, as in spelling lookups.
    read: (relative) => once(reads, relative, () => {
      if (!count(relative)) return "unreadable";
      const stats = look(relative);
      if (stats === null || stats === "unreadable") return stats;
      const key = samePath(relative);
      if (!stats.isFile()) return "unreadable";
      if (!weighed.has(key) && stats.size > budget.bytes) {
        onLimit?.("bytes", relative);
        return "unreadable";
      }
      if (!weighed.has(key)) {
        weighed.add(key);
        budget.bytes -= stats.size;
      }
      try {
        return fs.readFileSync(path.join(folder, relative));
      } catch {
        return "unreadable";
      }
    }),
    list: (relative) => once(lists, relative, () => {
      if (!count(relative)) return "unreadable";
      const stats = look(relative);
      if (stats === null || stats === "unreadable") return stats;
      if (!stats.isDirectory()) return "unreadable";
      try {
        const entries: { name: string; folder: boolean }[] = [];
        const whole = eachEntry(path.join(folder, relative), (entry) => {
          entries.push({ name: entry.name, folder: entry.isDirectory() });
          return count(`${relative}/${entry.name}`);
        });
        return whole ? entries.sort(byName) : "unreadable";
      } catch {
        return "unreadable";
      }
    }),
  };
}

export function filesSource(files: Map<string, Buffer>): PayloadSource {
  const folders = new Map<string, Map<string, boolean>>();
  for (const file of files.keys()) {
    const pieces = file.split("/");
    for (let at = 1; at < pieces.length; at += 1) {
      const names = folders.get(pieces.slice(0, at).join("/")) ?? new Map<string, boolean>();
      names.set(pieces[at], (names.get(pieces[at]) ?? false) || at < pieces.length - 1);
      folders.set(pieces.slice(0, at).join("/"), names);
    }
  }
  return {
    read: (relative) => files.get(relative) ?? null,
    list: (relative) => {
      const names = folders.get(relative);
      return names ? [...names].map(([name, folder]) => ({ name, folder })) : null;
    },
  };
}

// Each hook and tool server a plugin declares, by the file declaring it, and the digest of each part file, with what
// cannot be read named instead.
export type Payload = {
  declarations: { name: string; file: string; text: string; inText: boolean; reference?: true }[];
  files: Map<string, string>;
  unreadable: { what: string; file: string }[];
  // Where each manifest sends its agent for hooks, tool servers, commands, subagents and skills.
  routes?: Map<string, string>;
};

export function readPayload(source: PayloadSource): Payload {
  const payload: Payload = { declarations: [], files: new Map(), unreadable: [], routes: new Map() };
  const spell = (relative: string) => source.spell?.(relative) ?? samePath(relative);
  const add = (declarations: Declaration[] | null, file: string, inText: boolean) => {
    if (declarations === null) payload.unreadable.push({ what: "hooks or tool servers Packdeck cannot read", file });
    else {
      for (const { name, text, unverified, reference } of declarations) {
        if (unverified) payload.unreadable.push({ what: unverified, file });
        else payload.declarations.push({ name, file, text, inText, ...(reference ? { reference } : {}) });
      }
    }
  };
  // An agent reads hooks and tool servers where a plugin manifest points it, as well as at the usual places, so each
  // manifest is followed: a declaration it holds is read as its own, and a file or folder it names is read too.
  // A place a manifest names again, in any spelling, is followed once: it is spelled, counted and read only the first time.
  const configs = new Map<string, { file: string; form: Target; kind: ExecPart["kind"] }>();
  const config = (item: { file: string; form: Target; kind: ExecPart["kind"] }) => {
    if (!configs.has(`${item.kind}\0${item.file}`)) configs.set(`${item.kind}\0${item.file}`, item);
  };
  for (const item of DECLARATION_FILES) config({ ...item, file: spell(item.file) });
  // The folders every plugin is read in are spelled before a manifest can use up the lookups, so a route naming one of
  // them in another spelling cannot leave the usual walk of it to an unlooked spelling that reads it a second time.
  const conventional = new Map([...TEXT_FOLDERS, "parts"].map((folder) => [folder, spell(folder)]));
  const named = new Set<string>();
  const routed = new Set<string>();
  const textPlaces: { key: string; place: string }[] = [];
  // A place counts against the limit a copy's files are read under once, by the spelling the disk holds, whichever route
  // or kind names it, so a route listing more places than Packdeck reads costs no work past that count; the places
  // before the limit are followed, and the route is named once for the rest.
  // Scanning costs less than a place, so each route has a limit of its own: a name repeated or spelled another way in
  // one list cannot use up what a route beside it is read with.
  let placed = SOURCE_LIMITS.files;
  const charged = new Set<string>();
  for (const manifest of MANIFESTS) {
    const bytes = source.read(manifest);
    if (bytes === null) continue;
    const record = bytes === "unreadable" ? null : parseObject(bytes);
    if (record === null) {
      payload.unreadable.push({ what: "a plugin manifest Packdeck cannot read", file: manifest });
      continue;
    }
    const form: Target = manifest.startsWith(".codex-plugin/") ? "codex" : "claude";
    // A route nested too deep to read is compared by a fixed word and named as one the audit could not check; the
    // manifest's other routes are compared as usual.
    const deep = new Set<string>();
    const routes = Object.fromEntries(ROUTE_KEYS.map((key) => {
      if (!beyondLimits(record[key])) return [key, record[key] ?? null];
      deep.add(key);
      payload.unreadable.push({ what: `a plugin manifest's ${key} ${TOO_BIG}`, file: manifest });
      return [key, NESTED];
    }));
    payload.routes!.set(manifest, canonical(routes));
    const places = (key: string, found: (relative: string) => void) => {
      const value = record[key];
      if (value === undefined) return;
      const items = Array.isArray(value) ? value : [value];
      // A route past what Packdeck reads is already named; the places in it that are plain text are still followed, so
      // the files they name are audited, each under the same limit on places as any other route.
      if (deep.has(key) && !Array.isArray(value)) return;
      // A route past its limits is named once, and the places in it already counted are still followed.
      let named1 = false;
      const over = () => {
        if (!named1) payload.unreadable.push({ what: `the ${key} route names more places than Packdeck reads`, file: manifest });
        named1 = true;
      };
      let scans = SOURCE_LIMITS.files * 10;
      for (const item of items) {
        if (scans <= 0) return over();
        scans -= 1;
        const relative = typeof item === "string" ? underRoot(item) : null;
        if (relative === null && deep.has(key)) continue;
        if (relative !== null && relative !== "." && named.has(`${key}\0${samePath(relative)}`)) continue;
        if (relative === null || relative === ".") {
          if (placed <= 0) {
            over();
            continue;
          }
          placed -= 1;
          payload.unreadable.push({ what: `a ${key} place Packdeck cannot follow`, file: manifest });
          continue;
        }
        const at = spell(relative);
        // A spelling not looked up may name a place already counted, so it is neither counted nor followed.
        if (source.unchecked?.(relative)) {
          over();
          continue;
        }
        if (!charged.has(at)) {
          if (placed <= 0) {
            over();
            continue;
          }
          placed -= 1;
          charged.add(at);
        }
        named.add(`${key}\0${samePath(relative)}`);
        found(at);
      }
    };
    for (const [key, kind] of [["hooks", "hook"], ["mcpServers", "server"]] as const) {
      const value = record[key];
      if (value && typeof value === "object" && !Array.isArray(value)) {
        const inline = value as Record<string, unknown>;
        add(readDeclarations(form, kind, kind === "hook" ? { hooks: inline.hooks ?? inline } : { mcpServers: value }, false), manifest, false);
      } else places(key, (file) => config({ file, form, kind }));
    }
    for (const key of ["commands", "agents", "skills"]) places(key, (place) => {
      if (!routed.has(`${key}\0${place}`)) textPlaces.push({ key, place });
      routed.add(`${key}\0${place}`);
    });
  }
  for (const { file, form, kind } of configs.values()) {
    const bytes = source.read(file);
    if (bytes === null) continue;
    const value = bytes === "unreadable" ? null : parseObject(bytes);
    add(value === null ? null : readDeclarations(form, kind, value, false), file, false);
  }
  // A folder is walked once for each kind of file it is read as, however many manifests name it or a folder above it.
  const walked = new Set<string>();
  const walk = (relative: string, kind: string, visit: (file: string) => void) => {
    const key = `${kind}\0${spell(relative)}`;
    if (walked.has(key)) return;
    walked.add(key);
    const entries = source.list(relative);
    if (entries === "unreadable") payload.unreadable.push({ what: "a folder Packdeck cannot read", file: relative });
    for (const entry of Array.isArray(entries) ? entries : []) {
      const child = `${relative}/${entry.name}`;
      if (entry.folder) walk(child, kind, visit);
      else visit(child);
    }
  };
  const visited = new Set<string>();
  const readText = (top: string) => (file: string) => {
      // Skill folders are read as skills through their SKILL.md alone; the other files in them are what a skill reads.
      if (top === "file" ? false : top === "skills" || top === "command-skills" ? path.posix.basename(file).toLowerCase() !== "skill.md" : !file.endsWith(".md")) return;
      if (visited.has(file)) return;
      visited.add(file);
      const bytes = source.read(file);
      const gated = bytes && bytes !== "unreadable" ? gateFrontMatter(bytes) : null;
      if (!gated) {
        payload.unreadable.push({ what: "front matter Packdeck cannot read", file });
        return;
      }
      if (gated.values.has("hooks")) add(readDeclarations("claude", "hook", gated.values.get("hooks"), true), file, true);
      if (gated.values.has("mcpServers")) add(readDeclarations("claude", "server", gated.values.get("mcpServers"), true), file, true);
  };
  const walkAs = (place: string, top: string) => walk(spell(place), top, readText(top));
  for (const top of TEXT_FOLDERS) {
    const kind = top === "grok-skills" ? "skills" : top;
    walk(conventional.get(top)!, kind, readText(kind));
  }
  // A place a manifest names is a folder of such files, or one file read whatever its name.
  for (const { key, place } of textPlaces) {
    // A place already walked as this kind of file, or a file already read, is not asked about again.
    if (walked.has(`${key}\0${place}`) || visited.has(place)) continue;
    if (Array.isArray(source.list(place))) walkAs(place, key);
    else if (source.read(place) !== null) readText("file")(place);
  }
  walk(conventional.get("parts")!, "parts", (file) => {
    const bytes = source.read(file);
    if (bytes === "unreadable") payload.unreadable.push({ what: "a part file Packdeck cannot read", file });
    else if (bytes !== null) payload.files.set(file, digestOf(bytes));
  });
  return payload;
}

// The skills routes Packdeck writes in each manifest, as the folders after skills/ in the order it lists them. Grok Build's
// copy of a plugin has its own form of the two manifests Grok Build reads, which never names a folder that copy leaves out.
type LayoutSet = "plugin" | "grok";
const SKILL_FOLDERS: Record<LayoutSet, Record<string, string[][]>> = (() => {
  const plugin = {
    ".claude-plugin/plugin.json": [[], ["./claude-skills/"]],
    "plugin.json": [[], ["./antigravity-skills/"], ["./command-skills/"], ["./antigravity-skills/", "./command-skills/"]],
    ".codex-plugin/plugin.json": [[], ["./codex-skills/"], ["./command-skills/"], ["./codex-skills/", "./command-skills/"]],
  };
  const grok = ["./grok-skills/"];
  return { plugin, grok: { ...plugin, ".claude-plugin/plugin.json": [[], grok], "plugin.json": [[], ["./command-skills/"], grok] } };
})();

// How a copy may differ from what Packdeck writes now and still be Packdeck's own. whole is what Packdeck would write were
// no hook left out because an agent already loads it from its own settings. idle marks a copy no agent runs, one of a
// profile that is off or in Claude Code's cache, which can stay behind what Packdeck writes. closed reports a path in
// the copy whose probe failed only for file permissions, so a closed empty hooks folder is not mistaken for a hook file.
// yesKept is set where the parts still have their yes and only this copy should be gone.
export type OwnLayouts = { layouts: LayoutSet; whole: Payload; idle: boolean; yesKept?: boolean; closed?: (file: string) => boolean };

const CODEX_MANIFEST = ".codex-plugin/plugin.json";

// Whether a manifest is one Packdeck could have written there itself with the tool servers and commands it writes now. A
// plugin leaves out each skill, subagent and hook an agent already loads from its own folders and settings, so a
// manifest's skills and agents routes, and whether Codex's names a hooks file, follow the agents' settings. A switch lays
// the plugins out before it changes those settings, Restore puts them back after it cleaned the plugins, and Codex keeps
// its copy of a profile that is off, so a manifest Packdeck wrote can hold the layout from before. The files these routes
// lead to are audited all the same.
function ownLayout(manifest: string, route: string, expected: string | undefined, own: OwnLayouts): boolean {
  if (expected === undefined) return false;
  if (route === expected) return true;
  const split = (routes: string) => {
    const { skills, agents, hooks, ...rest } = JSON.parse(routes) as Record<string, unknown>;
    return { skills: canonical(skills), agents, hooks: canonical(hooks), rest: canonical(rest) };
  };
  const held = split(route), now = split(expected), whole = split(own.whole.routes?.get(manifest) ?? expected);
  if (held.rest !== now.rest) return false;
  if (held.hooks !== now.hooks && held.hooks !== whole.hooks && !(manifest === CODEX_MANIFEST && held.hooks === "null")) return false;
  if (!SKILL_FOLDERS[own.layouts][manifest]?.some((folders) => held.skills === canonical(folders.length === 0 ? "./skills/" : ["./skills/", ...folders]))) return false;
  if (held.agents === null) return true;
  // Packdeck lists no subagents for Codex, which loads none from a plugin, or in Grok Build's copy, which holds only its own.
  if (manifest === CODEX_MANIFEST || own.layouts === "grok") return false;
  return Array.isArray(held.agents) && held.agents.every((item) => typeof item === "string" && /^\.\/agents\/.+\.md$/i.test(item) && item === `./${underRoot(item)}`);
}

// Whether a copy's Codex manifest names no hooks file while the copy holds one. Codex then reads hooks/hooks.json, which is
// Claude Code's, instead of its own. Packdeck leaves the name out only of a plugin with neither file, except in Grok
// Build's copy, which Codex does not read. Permission-only default probes are excluded because a closed empty hooks folder
// proves no hook file is there; that closed folder is reported on its own.
function leavesOutCodexHooks(manifest: string, route: string, copy: Payload, own: OwnLayouts): boolean {
  if (manifest !== CODEX_MANIFEST || own.layouts !== "plugin" || (JSON.parse(route) as { hooks: unknown }).hooks !== null) return false;
  return copy.declarations.some(({ file }) => /^hooks\/(?:codex-)?hooks\.json$/i.test(file))
    || copy.unreadable.some(({ file }) => /^hooks\/(?:codex-)?hooks\.json$/i.test(file) && !own.closed?.(file));
}

// Each hook, tool server or part file in a copy of a generated plugin beyond what Packdeck writes for that profile now,
// and each file in it Packdeck cannot read, by what it is and the file it is in. Each declaration is matched to one
// Packdeck writes in the same file, so a part agreed to in one place, or once, is not taken as agreed to in another or
// twice. textAnywhere matches front matter declarations by their text alone, for a copy whose installer moved its
// command and skill files; they still count once each. This reads what the copy holds, not its own list of parts, so a
// copy whose list is missing or wrong is still checked. own accepts a manifest that differs from the expected one only by
// another of Packdeck's own layouts, see ownLayout, and in an idle copy a hook with a yes that is left out now only for an
// agent that loads it itself. In a copy an agent runs, that hook runs twice, so it is named.
export function unexpectedPayload(copy: Payload, expected: Payload, textAnywhere = false, own?: OwnLayouts): { what: string; file: string; observed?: "manifest" | "parts" | "files" }[] {
  const found: ReturnType<typeof unexpectedPayload> = [...copy.unreadable];
  // A manifest can send an agent to another file than Packdeck's for the same parts, such as another agent's form, and
  // one taken away lets an agent fall back to another manifest or its usual places, so a copy's manifests must be the
  // ones Packdeck writes and route as Packdeck's do. A copy an installer moved keeps only the manifests that installer
  // keeps, so only those it holds are compared. The plain payload of nothing has no routes to keep to.
  if (expected.routes) {
    const manifests = new Set([...(textAnywhere ? [] : expected.routes.keys()), ...(copy.routes ?? new Map()).keys()]);
    for (const manifest of manifests) {
      const route = copy.routes?.get(manifest);
      if (route === undefined) {
        if (!copy.unreadable.some((item) => item.file === manifest)) found.push({ what: "a missing plugin manifest, so an agent looks elsewhere than Packdeck writes", file: manifest, observed: "manifest" });
      } else if (own ? !ownLayout(manifest, route, expected.routes.get(manifest), own) || leavesOutCodexHooks(manifest, route, copy, own) : expected.routes.get(manifest) !== route) found.push({ what: "a plugin manifest that points an agent elsewhere than Packdeck writes", file: manifest, observed: "manifest" });
    }
  }
  // A reference decides which server a command or subagent starts, so it is matched in the file that declares it even
  // where front matter declarations are otherwise matched by their text alone.
  const place = (item: Payload["declarations"][number]) => (textAnywhere && item.inText && !item.reference ? item.text : `${item.file}\0${item.text}`);
  const left = new Map<string, number>();
  for (const item of (own?.idle ? own.whole : expected).declarations) left.set(place(item), (left.get(place(item)) ?? 0) + 1);
  const known = new Set((own?.whole ?? expected).declarations.map((item) => item.text));
  for (const item of copy.declarations) {
    const count = left.get(place(item)) ?? 0;
    if (count > 0) left.set(place(item), count - 1);
    else {
      const knownText = known.has(item.text);
      found.push({
        what: `${item.name}${knownText ? " beyond what Packdeck writes there" : item.reference ? " that Packdeck does not write there" : own?.yesKept ? "" : " without a current yes"}`,
        file: item.file,
        ...(!knownText && !item.reference ? { observed: "parts" } : {}),
      });
    }
  }
  for (const [file, digest] of copy.files) if (expected.files.get(file) !== digest) found.push({ what: own?.yesKept ? "a plugin file" : "a file no part with a current yes brings", file, observed: "files" });
  return found;
}

// Whether any of these plugins brings a part Packdeck carries into a profile.
export function holdsParts(parts: PluginParts[]): boolean {
  return parts.some((item) => item.commands.length + item.agents.length + item.hooks.length + item.servers.length > 0);
}

// Lists each hook and tool server written into a generated plugin, so an agent's copy of it can be checked later.
export const PARTS_RECORD = ".packdeck-parts.json";

// Lists each command written into a generated plugin, with the file of the skill that offers it to Codex and Antigravity.
export const COMMANDS_RECORD = ".packdeck-commands.json";
const MAX_COMMANDS_RECORD_BYTES = 8 * 1024 * 1024;
// Every place a published command's skill can have, which says by its folder which agents load it.
export const COMMAND_SKILL_FILE_RE = /^(?:command|codex|antigravity)-skills\/[^/\\]+\/SKILL\.md$/;

export function isSafeRelativeCommandPath(rel: unknown): rel is string {
  if (typeof rel !== "string" || !rel || rel.includes("\0") || path.isAbsolute(rel)) return false;
  return !rel.split(/[\\/]/).some((seg) => seg === "" || seg === "." || seg === "..");
}

export type CommandRecordRead =
  | { status: "missing" }
  | { status: "ok"; commands: unknown[] }
  | { status: "unreadable"; reason: string };

// Reads a plugin's commands record without following symlinks or blocking on pipes.
export function readCommandRecord(file: string, boundary: string): CommandRecordRead {
  let stat: fs.Stats | undefined;
  try {
    stat = fs.lstatSync(file, { throwIfNoEntry: false });
  } catch (error) {
    return isGone(error) ? { status: "missing" } : { status: "unreadable", reason: (error as NodeJS.ErrnoException).code ?? "error" };
  }
  if (!stat) return { status: "missing" };
  if (stat.isSymbolicLink() || !stat.isFile() || stat.size > MAX_COMMANDS_RECORD_BYTES) {
    return { status: "unreadable", reason: stat.isSymbolicLink() ? "symlink" : !stat.isFile() ? "not a regular file" : "too large" };
  }
  const bytes = safeReadPlainBytes(file, boundary, MAX_COMMANDS_RECORD_BYTES);
  if (!bytes) return { status: "unreadable", reason: "unreadable or linked path" };
  try {
    const parsed = JSON.parse(bytes.toString("utf8")) as { commands?: unknown };
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || !Array.isArray(parsed.commands)) {
      return { status: "unreadable", reason: "invalid command record" };
    }
    return { status: "ok", commands: parsed.commands };
  } catch {
    return { status: "unreadable", reason: "invalid JSON" };
  }
}

export function commandSkillName(file: string): string | null {
  const name = file.replace(/\.md$/, "").split("/").join("-").toLowerCase();
  return /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name) && name.length <= LIMITS.nameChars ? name : null;
}

// A command offered as a skill: its name from its path, its description from its front matter or first line.
export function commandSkill(part: TextPart): { name: string; text: string } | null {
  const name = commandSkillName(part.name);
  if (!name) return null;
  const text = part.bytes.toString("utf8").replace(/^﻿/, "");
  const lines = text.split(/\r?\n/);
  const end = lines[0]?.trim() === "---" ? lines.findIndex((line, index) => index > 0 && /^(?:---|\.\.\.)\s*$/.test(line)) : -1;
  const body = end > 0 ? lines.slice(end + 1).join("\n") : text;
  const first = body.split(/\r?\n/).map((line) => line.replace(/^#+\s*/, "").trim()).find(Boolean);
  const described = (frontMatterText(text, "description") ?? first ?? `Run the ${name} command.`).replace(/\s+/g, " ");
  const description = [...described].slice(0, LIMITS.descriptionChars).join("");
  return { name, text: `---\nname: ${name}\ndescription: ${JSON.stringify(description)}\n---\n${body.replace(/^\r?\n/, "")}` };
}

// Antigravity's loader takes a subagent's tools only as a YAML list and skips the whole subagent when they are the
// comma list Claude Code also takes; Claude Code gives a subagent the same tools from either form. So a one-line comma
// list of plain tool names, quoted or not, is written as a list of the same names. Any other form is left as it is.
export function toolsAsList(bytes: Buffer): Buffer {
  const text = bytes.toString("utf8");
  const lines = text.split(/(?<=\n)/);
  if (lines[0]?.replace(/^﻿/, "").replace(/\r?\n$/, "").trim() !== "---") return bytes;
  const end = lines.findIndex((line, index) => index > 0 && /^(?:---|\.\.\.)[ \t]*\r?\n?$/.test(line));
  if (end < 0) return bytes;
  const at = lines.findIndex((line, index) => index > 0 && index < end && /^tools[ \t]*:/.test(line));
  if (at < 0) return bytes;
  // A value carried on indented lines below is not a one-line list.
  if (at + 1 < end && /^[ \t]|^-(?:[ \t]|\r?\n?$)/.test(lines[at + 1])) return bytes;
  const match = /^tools([ \t]*:[ \t]*)(.*?)[ \t]*(\r?\n)?$/.exec(lines[at])!;
  // A quoted list is the same names: the front matter reader takes the quotes off as Claude Code's YAML reader does.
  const value = /^["']/.test(match[2]) ? frontMatterText(text, "tools") : match[2];
  if (value === null) return bytes;
  const names = value.split(",").map((name) => name.trim());
  if (names.length === 0 || names.some((name) => !/^[A-Za-z0-9_*.-]+(?:\([^(),\r\n"'#]*\))?$/.test(name))) return bytes;
  lines[at] = `tools${match[1]}${JSON.stringify(names).replaceAll('","', '", "')}${match[3] ?? ""}`;
  return Buffer.from(lines.join(""), "utf8");
}
