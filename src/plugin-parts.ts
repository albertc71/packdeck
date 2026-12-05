import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { commandLine, hookWords, launchOf, LIMITS, setsStartupEnv } from "./checks.ts";
import { frontMatterText, readFrontMatter } from "./front-matter.ts";
import { reachedThroughLink } from "./paths.ts";
import type { PackRecord } from "./types.ts";

// A plugin's commands, subagents, hooks and tool servers, read from Packdeck's own copy of a pack. Nothing here runs
// what it reads. Paths are relative to the plugin root and use forward slashes.

export const ROOT_WORD = "${CLAUDE_PLUGIN_ROOT}";
// Stands for the plugin root while a hook command is read, so it reads as one plain word.
const ROOT_MARK = "packdeck-plugin-root";

const MANIFESTS = [".claude-plugin/plugin.json", "plugin.json", ".codex-plugin/plugin.json", ".cursor-plugin/plugin.json"];
// Every hook and tool server of one plugin root together brings at most this much from the pack.
const SUPPORT_LIMITS = { files: 1000, bytes: 20 * 1024 * 1024 };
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

export interface TextPart {
  kind: "command" | "agent";
  packId: string;
  // Path under the commands or agents folder it was found in, such as git/commit.md.
  name: string;
  file: string;
  bytes: Buffer;
  // Front matter keys that declare hooks or tool servers. Such a file is written for no agent, since Packdeck cannot
  // read those declarations to ask about each.
  embedded: string[];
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
  // The program and each argument as the agent receives them, or null for a remote server.
  launch: string[] | null;
  host: string | null;
  // The entry as the config gives it.
  entry: Record<string, unknown>;
  event?: string;
  matcher?: string;
  // Files from the pack the part runs or reads, relative to the plugin root, with the bytes that were hashed.
  support: Map<string, Buffer>;
  // Support files the agent starts directly, which keep their execute permission.
  entryPoints: string[];
  hash: string;
  // Why Packdeck will never switch it on, or null.
  refused: string | null;
}

export interface PluginParts {
  root: string;
  commands: TextPart[];
  agents: TextPart[];
  hooks: ExecPart[];
  servers: ExecPart[];
  // Files Packdeck keeps for these parts, relative to the plugin root.
  files: string[];
}

function posix(value: string): string {
  return value.replaceAll("\\", "/");
}

function sha256(value: Buffer | string): string {
  return createHash("sha256").update(value).digest("hex");
}

// Reads a pack's files as they are spelled on disk. A path counts only when each folder on its way holds an entry
// spelled exactly as the path spells it and none is a link, so another spelling of a file on a volume that ignores
// case never reaches it. Each file and folder is read once, however many parts name it.
export class PackReader {
  readonly filesRoot: string;
  private names = new Map<string, Set<string> | null>();
  private bytes = new Map<string, Buffer | null>();

  constructor(filesRoot: string) {
    this.filesRoot = path.resolve(filesRoot);
  }

  private entries(folder: string): Set<string> | null {
    if (!this.names.has(folder)) {
      try {
        this.names.set(folder, new Set(fs.readdirSync(folder)));
      } catch {
        this.names.set(folder, null);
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

  // A regular file within the size limit, or null.
  read(file: string): Buffer | null {
    const full = path.resolve(file);
    if (!this.bytes.has(full)) {
      let found: Buffer | null = null;
      if (this.exact(full)) {
        try {
          const stat = fs.lstatSync(full);
          if (stat.isFile() && stat.size <= LIMITS.fileBytes) found = fs.readFileSync(full);
        } catch {
          found = null;
        }
      }
      this.bytes.set(full, found);
    }
    return this.bytes.get(full)!;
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
    return this.folder(folder) ? fs.readdirSync(folder, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)) : [];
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
// such as .claude-plugin belongs to the folder above it.
export function pluginRootOf(filesRoot: string, start: string, reader = new PackReader(filesRoot)): string | null {
  const base = reader.filesRoot;
  let current = path.resolve(start);
  if (current !== base && !current.startsWith(base + path.sep)) return null;
  while (true) {
    if (MANIFESTS.some((manifest) => reader.read(path.join(current, manifest)) !== null)) return current;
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

// The front matter keys of a Markdown file that make an agent run programs.
export function embeddedKeys(bytes: Buffer): string[] {
  const fields = readFrontMatter(bytes.toString("utf8")).fields;
  return EMBEDDED_KEYS.filter((key) => fields.has(key));
}

// A Markdown file's bytes with the front matter keys that make an agent run programs taken out, keeping the rest of
// the file as it is; null when the keys cannot be taken out cleanly. A key runs to the next line that starts at
// column 0 with anything but a list dash, which covers every continuation the front matter reader accepts, and the
// result is read again so nothing it still finds is written.
export function withoutEmbedded(bytes: Buffer): Buffer | null {
  const text = bytes.toString("utf8");
  const lines = text.split(/(?<=\n)/);
  const plain = (line: string) => line.replace(/\r?\n$/, "");
  if (plain(lines[0]?.replace(/^\uFEFF/, "") ?? "").trim() !== "---") return null;
  const end = lines.findIndex((line, index) => index > 0 && /^(?:---|\.\.\.)\s*$/.test(plain(line)));
  if (end < 0) return null;
  const kept: string[] = [lines[0]];
  for (let index = 1; index < end; index++) {
    const match = /^(?:"([^"\\]+)"|'([^']+)'|([A-Za-z0-9_-]+))\s*:/.exec(lines[index]);
    if (!match || !EMBEDDED_KEYS.includes(match[1] ?? match[2] ?? match[3])) {
      kept.push(lines[index]);
      continue;
    }
    while (index + 1 < end && !/^[^\s-]/.test(plain(lines[index + 1])) && !/^-[^\s]/.test(plain(lines[index + 1]))) index++;
  }
  const result = Buffer.from([...kept, ...lines.slice(end)].join(""), "utf8");
  return embeddedKeys(result).length === 0 ? result : null;
}

// Shows a word from a pack as a terminal cannot redraw it: control, direction and invisible characters become
// \u{...} escapes.
export function literal(value: string): string {
  return value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, (character) => `\\u{${character.codePointAt(0)!.toString(16)}}`);
}

function programName(token: string): string {
  return path.basename(posix(token)).toLowerCase().replace(/\.(?:cmd|exe|bat|ps1|com)$/, "");
}

// A program counts as already installed when it is an absolute path to a file, or a bare name found on PATH as the
// system would start it. A relative path depends on the folder the agent starts in, so it counts as neither.
export function installed(word: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const isFile = (file: string) => {
    try {
      return fs.statSync(file).isFile();
    } catch {
      return false;
    }
  };
  if (path.isAbsolute(word)) return isFile(word);
  if (/[\\/]/.test(word)) return false;
  const pathKey = Object.keys(env).find((key) => key.toUpperCase() === "PATH");
  const folders = (pathKey ? env[pathKey] ?? "" : "").split(path.delimiter).filter(Boolean);
  const extensions = process.platform === "win32" ? ["", ...(env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean)] : [""];
  return folders.some((folder) => extensions.some((extension) => isFile(path.join(folder, word + extension))));
}

export function partId(packId: string, root: string, kind: ExecPart["kind"], config: string, key: string): string {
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
  digests: Map<string, string>;
}

// Judges a program word: a file inside the plugin root, an installed program, or neither.
function locate(word: string, context: RootContext): { inside: string } | { installed: true } | null {
  if (word.startsWith(ROOT_MARK)) {
    const relative = underRoot(word.slice(ROOT_MARK.length).replace(/^[\\/]+/, ""));
    return relative && relative !== "." && context.reader.read(path.join(context.root, relative)) ? { inside: relative } : null;
  }
  return installed(word) ? { installed: true } : null;
}

// What a file the agent starts directly runs first: the program its first line names, which must pass the same rules
// as a program named in the config.
function interpreterLine(bytes: Buffer): string | null {
  const first = bytes.subarray(0, 512).toString("utf8").split(/\r?\n/)[0];
  if (!first.startsWith("#!")) return null;
  const words = first.slice(2).trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return "its first line names no program";
  let at = 0;
  if (programName(words[0]) === "env") {
    if (words.length !== 2 || words[1].startsWith("-")) return `its first line starts ${words.join(" ")}, which Packdeck does not follow`;
    at = 1;
  } else if (words.length > 2 || (words[1] !== undefined && !/^-[A-Za-z]$/.test(words[1]))) return `its first line starts ${words.join(" ")}, which Packdeck does not follow`;
  const name = programName(words[at]);
  if (launchOf(words.slice(at)).runner || FETCHERS.has(name) || WRAPPERS.has(name)) return `its first line starts ${words[at]}, which can run code Packdeck cannot see`;
  // A first line is read on macOS and Linux only, where the program must be installed there.
  if (process.platform !== "win32" && !installed(words[at])) return `its first line starts ${words[at]}, which is not installed on this computer`;
  return null;
}

// One launch policy for hooks and tool servers: the program the agent starts, and the code that program runs, must
// each be either a file in the pack, which the person's yes covers byte for byte, or an installed program that runs
// no code Packdeck cannot see. Package runners, programs that fetch code, wrappers and inline code are refused.
function judgeLaunch(tokens: string[], context: RootContext): { refused: string | null; named: string[]; entryPoints: string[] } {
  const named = tokens
    .filter((token) => token.includes(ROOT_MARK))
    .map((token) => underRoot(token.slice(token.indexOf(ROOT_MARK) + ROOT_MARK.length).replace(/^[\\/]+/, "")))
    .filter((item): item is string => item !== null && item !== ".");
  const refuse = (refused: string) => ({ refused, named, entryPoints: [] });
  const launch = launchOf(tokens.map((token) => token.replaceAll(ROOT_MARK, "plugin-root")));
  if (launch.runner) return refuse(`it starts through the package runner ${launch.runner}, which downloads code each time`);
  const program = locate(tokens[0], context);
  if (!program) return refuse(`it runs ${tokens[0].replaceAll(ROOT_MARK, ROOT_WORD)}, which is neither inside the pack nor installed on this computer`);
  if ("inside" in program) {
    const file = path.join(context.root, program.inside);
    if (!context.reader.executable(file)) return refuse(`it runs ${program.inside} directly, which is not marked executable`);
    const first = interpreterLine(context.reader.read(file)!);
    return first ? refuse(first) : { refused: null, named, entryPoints: [program.inside] };
  }
  const name = programName(tokens[0]);
  if (FETCHERS.has(name)) return refuse(`it starts through ${name}, which can download and run code`);
  if (WRAPPERS.has(name)) return refuse(`it starts through ${name}; Packdeck switches on a part only when it names its program directly`);
  if (INTERPRETERS.has(name)) {
    const script = tokens[1] === undefined ? null : locate(tokens[1], context);
    if (!script || !("inside" in script)) return refuse(`it runs ${name} with code that is not a file in the pack, such as an option or inline code`);
    return { refused: null, named, entryPoints: [] };
  }
  if (launch.unverified) return refuse("it starts through a shell or script Packdeck cannot read, so Packdeck cannot rule out a package runner");
  return { refused: null, named, entryPoints: [] };
}

// The files a part brings with it: each file it names under the plugin root, and when that file sits in a folder below
// the root, the whole folder, since a script may load what sits beside it. They count against the root's limit once.
function supportFiles(named: string[], context: RootContext): Map<string, Buffer> | string {
  const files = new Map<string, Buffer>();
  const add = (relative: string): string | null => {
    if (files.has(relative)) return null;
    const read = context.reader.read(path.join(context.root, relative));
    if (!read) return `${relative} is not a regular file in the pack`;
    if (!context.seen.has(relative)) {
      context.seen.add(relative);
      context.bytes += read.length;
    }
    if (context.seen.size > SUPPORT_LIMITS.files || context.bytes > SUPPORT_LIMITS.bytes) return "the files its plugin's hooks and tool servers bring are too many or too large";
    files.set(relative, read);
    return null;
  };
  for (const relative of named) {
    const folder = path.posix.dirname(relative);
    if (folder === ".") {
      const problem = add(relative);
      if (problem) return problem;
      continue;
    }
    if (!context.reader.folder(path.join(context.root, folder))) return `${folder} is not a plain folder in the pack`;
    const visit = (current: string): string | null => {
      for (const entry of context.reader.list(path.join(context.root, current))) {
        const relativeEntry = `${current}/${entry.name}`;
        if (entry.isSymbolicLink()) return `${relativeEntry} is a link`;
        const problem = entry.isDirectory() ? visit(relativeEntry) : entry.isFile() ? add(relativeEntry) : `${relativeEntry} is not a regular file`;
        if (problem) return problem;
      }
      return null;
    };
    const problem = visit(folder);
    if (problem) return problem;
  }
  return files;
}

function hashOf(context: RootContext, kind: string, config: string, key: string, support: Map<string, Buffer>, entryPoints: string[]): string {
  const hash = createHash("sha256");
  for (const item of [context.packId, context.rootName, kind, config, key, context.digests.get(config) ?? ""]) hash.update(`${item}\0`);
  for (const [file, bytes] of [...support.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    hash.update(`${file}\0${entryPoints.includes(file) ? "x" : "-"}\0${bytes.length}\0`).update(bytes);
  }
  return hash.digest("hex");
}

function finish(context: RootContext, part: Omit<ExecPart, "support" | "entryPoints" | "hash" | "refused">, judged: { refused: string | null; named: string[]; entryPoints: string[] }): ExecPart {
  const support = judged.refused ? new Map<string, Buffer>() : supportFiles(judged.named, context);
  const refused = typeof support === "string" ? support : judged.refused;
  const kept = typeof support === "string" ? new Map<string, Buffer>() : support;
  const entryPoints = refused ? [] : judged.entryPoints;
  return { ...part, support: kept, entryPoints, hash: hashOf(context, part.kind, part.config, part.key, kept, entryPoints), refused };
}

function serverPart(context: RootContext, config: string, name: string, server: Record<string, unknown>): ExecPart {
  const key = name;
  const base = { id: partId(context.packId, context.rootName, "server", config, key), packId: context.packId, kind: "server" as const, root: context.rootName, alias: context.alias, config, key, label: `tool server ${name}`, entry: server };
  const url = ["url", "serverUrl", "httpUrl"].map((field) => server[field]).find((value): value is string => typeof value === "string" && value.trim() !== "");
  if (typeof server.command !== "string" || !server.command.trim()) {
    let host: string | null = null;
    let refused: string | null = url ? null : "it names neither a program nor an address";
    if (url) {
      try {
        const parsed = new URL(url);
        if (parsed.protocol !== "https:" && parsed.protocol !== "http:") refused = "its address is not a web address";
        host = parsed.host;
      } catch {
        refused = "its address cannot be read";
      }
    }
    return finish(context, { ...base, command: url ?? "", launch: null, host }, { refused, named: [], entryPoints: [] });
  }
  const args = server.args === undefined ? [] : Array.isArray(server.args) && server.args.every((arg) => typeof arg === "string") ? (server.args as string[]) : null;
  const command = commandLine(server.command, args ?? []);
  const launch = [server.command, ...(args ?? [])];
  const part = { ...base, command, launch, host: null };
  if (!args) return finish(context, part, { refused: "its args are not a list of text, so Packdeck cannot read what it starts", named: [], entryPoints: [] });
  if (setsStartupEnv(server.env)) return finish(context, part, { refused: "it sets environment variables that change which program it starts or what it loads first", named: [], entryPoints: [] });
  if (server.cwd !== undefined) return finish(context, part, { refused: "it sets the folder it starts in, which changes which files its words name", named: [], entryPoints: [] });
  return finish(context, part, judgeLaunch(launch.map((token) => token.replaceAll(ROOT_WORD, ROOT_MARK)), context));
}

function hookParts(context: RootContext, config: string, value: unknown): ExecPart[] {
  if (!value || typeof value !== "object" || Array.isArray(value)) return [];
  const parts: ExecPart[] = [];
  for (const [event, groups] of Object.entries(value as Record<string, unknown>)) {
    if (!Array.isArray(groups)) continue;
    groups.forEach((group, groupIndex) => {
      if (!group || typeof group !== "object" || Array.isArray(group)) return;
      const record = group as Record<string, unknown>;
      const matcher = typeof record.matcher === "string" ? record.matcher : undefined;
      if (!Array.isArray(record.hooks)) return;
      record.hooks.forEach((hook, hookIndex) => {
        if (!hook || typeof hook !== "object" || Array.isArray(hook)) return;
        const entry = hook as Record<string, unknown>;
        const key = `${event}/${groupIndex}/${hookIndex}`;
        const label = `hook on ${event}${matcher ? ` matching ${matcher}` : ""}`;
        const command = typeof entry.command === "string" ? entry.command : typeof entry.url === "string" ? entry.url : "";
        const tokens = typeof entry.command === "string" ? hookWords(entry.command, ROOT_MARK) : null;
        const base = { id: partId(context.packId, context.rootName, "hook", config, key), packId: context.packId, kind: "hook" as const, root: context.rootName, alias: context.alias, config, key, label, entry, event, ...(matcher !== undefined ? { matcher } : {}), command, launch: tokens?.map((token) => token.replaceAll(ROOT_MARK, ROOT_WORD)) ?? null, host: null };
        let judged: { refused: string | null; named: string[]; entryPoints: string[] };
        if (!EVENT_NAME.test(event)) judged = { refused: "its event is not a plain event name", named: [], entryPoints: [] };
        else if (entry.type !== "command" || typeof entry.command !== "string" || !entry.command.trim()) judged = { refused: `it is a ${typeof entry.type === "string" ? entry.type : "untyped"} hook; Packdeck switches on only command hooks`, named: [], entryPoints: [] };
        else if (!tokens) judged = { refused: "its command uses shell syntax Packdeck does not follow, such as several commands, variables or redirections", named: [], entryPoints: [] };
        else judged = judgeLaunch(tokens, context);
        parts.push(finish(context, base, judged));
      });
    });
  }
  return parts;
}

function textParts(kind: "command" | "agent", context: RootContext, declared: unknown): TextPart[] {
  const folder = kind === "command" ? "commands" : "agents";
  const places = [...listed(declared).map(underRoot).filter((item): item is string => item !== null), folder];
  const parts = new Map<string, TextPart>();
  for (const place of places) {
    const start = path.join(context.root, place);
    const found: { name: string; file: string }[] = [];
    if (place.endsWith(".md") && context.reader.read(start)) found.push({ name: path.posix.basename(place), file: place });
    else {
      const visit = (current: string) => {
        for (const entry of context.reader.list(current)) {
          const full = path.join(current, entry.name);
          if (entry.isDirectory()) visit(full);
          else if (entry.isFile() && entry.name.endsWith(".md")) found.push({ name: posix(path.relative(start, full)), file: posix(path.relative(context.root, full)) });
        }
      };
      visit(start);
    }
    for (const { name, file } of found) {
      const bytes = context.reader.read(path.join(context.root, file));
      if (bytes && !parts.has(file)) parts.set(file, { kind, packId: context.packId, name, file, bytes, embedded: embeddedKeys(bytes) });
    }
  }
  return [...parts.values()];
}

export function readPluginParts(packId: string, root: string, filesRoot: string, reader = new PackReader(filesRoot)): PluginParts {
  const rootName = posix(path.relative(reader.filesRoot, path.resolve(root))) || ".";
  const context: RootContext = { packId, root, rootName, alias: sha256(`${packId}\0${rootName}`).slice(0, 12), reader, seen: new Set(), bytes: 0, digests: new Map() };
  const readConfig = (relative: string | null): { bytes: Buffer; record: Record<string, unknown> } | null => {
    if (!relative) return null;
    const bytes = reader.read(path.join(root, relative));
    const parsed = bytes && parseObject(bytes);
    if (!bytes || !parsed) return null;
    context.digests.set(relative, sha256(bytes));
    return { bytes, record: parsed };
  };
  const manifestFile = MANIFESTS.find((file) => readConfig(file) !== null) ?? null;
  const record = manifestFile ? readConfig(manifestFile)!.record : {};
  const configs = new Set<string>(MANIFESTS.filter((file) => reader.read(path.join(root, file))));
  const commands = textParts("command", context, record.commands);
  const agents = textParts("agent", context, record.agents);
  const hooks: ExecPart[] = [];
  const servers: ExecPart[] = [];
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
    }
  }
  const declaredServers = record.mcpServers;
  const serversIn = (config: string, value: unknown) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return;
    for (const [name, server] of Object.entries(value as Record<string, unknown>)) {
      if (server && typeof server === "object" && !Array.isArray(server)) servers.push(serverPart(context, config, name, server as Record<string, unknown>));
    }
  };
  if (declaredServers && typeof declaredServers === "object" && !Array.isArray(declaredServers) && manifestFile) {
    serversIn(manifestFile, declaredServers);
  } else for (const item of listed(declaredServers)) {
    const relative = underRoot(item);
    if (relative) serverFiles.add(relative);
  }
  serverFiles.add(".mcp.json");
  for (const relative of serverFiles) {
    const config = readConfig(relative);
    if (config) {
      configs.add(relative);
      serversIn(relative, config.record.mcpServers ?? config.record.servers ?? config.record);
    }
  }
  for (const part of [...hooks, ...servers]) for (const file of part.support.keys()) configs.add(file);
  const files = [...new Set([...configs, ...commands.map((part) => part.file), ...agents.map((part) => part.file)])].sort();
  return { root, commands, agents, hooks, servers, files };
}

// Every plugin part a pack holds, from the plugin roots above its skills in Packdeck's copy.
export function packParts(filesRoot: string, pack: PackRecord): PluginParts[] {
  if (pack.origin === "installed" || pack.libraryOnly) return [];
  const reader = new PackReader(filesRoot);
  return pluginRoots(filesRoot, pack.skills.map((skill) => skill.directory), reader).map((root) => readPluginParts(pack.id, root, filesRoot, reader));
}

// A command offered as a skill: its name from its path, its description from its front matter or first line.
export function commandSkill(part: TextPart): { name: string; text: string } | null {
  const name = part.name.replace(/\.md$/, "").split("/").join("-").toLowerCase();
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name) || name.length > LIMITS.nameChars) return null;
  const text = part.bytes.toString("utf8").replace(/^﻿/, "");
  const lines = text.split(/\r?\n/);
  const end = lines[0]?.trim() === "---" ? lines.findIndex((line, index) => index > 0 && /^(?:---|\.\.\.)\s*$/.test(line)) : -1;
  const body = end > 0 ? lines.slice(end + 1).join("\n") : text;
  const first = body.split(/\r?\n/).map((line) => line.replace(/^#+\s*/, "").trim()).find(Boolean);
  const described = (frontMatterText(text, "description") ?? first ?? `Run the ${name} command.`).replace(/\s+/g, " ");
  const description = [...described].slice(0, LIMITS.descriptionChars).join("");
  return { name, text: `---\nname: ${name}\ndescription: ${JSON.stringify(description)}\n---\n${body.replace(/^\r?\n/, "")}` };
}
