import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { commandLine, hookWords, launchOf, LIMITS, setsStartupEnv } from "./checks.ts";
import { frontMatterText } from "./front-matter.ts";
import { reachedThroughLink } from "./paths.ts";
import type { PackRecord } from "./types.ts";

// A plugin's commands, subagents, hooks and tool servers, read from Packdeck's own copy of a pack. Nothing here runs
// what it reads. Paths are relative to the plugin root and use forward slashes.

export const ROOT_WORD = "${CLAUDE_PLUGIN_ROOT}";
// Stands for the plugin root while a hook command is read, so it reads as one plain word.
const ROOT_MARK = "packdeck-plugin-root";

const MANIFESTS = [".claude-plugin/plugin.json", "plugin.json", ".codex-plugin/plugin.json", ".cursor-plugin/plugin.json"];
const SUPPORT_LIMITS = { files: 1000, bytes: 20 * 1024 * 1024 };

export interface TextPart {
  kind: "command" | "agent";
  packId: string;
  // Path under the commands or agents folder it was found in, such as git/commit.md.
  name: string;
  file: string;
  bytes: Buffer;
}

export interface ExecPart {
  id: string;
  packId: string;
  kind: "hook" | "server";
  // The config that declares it, relative to the plugin root, and where in it: a server's name, or a hook's event,
  // group and place.
  config: string;
  key: string;
  label: string;
  // The command exactly as the config gives it, or a remote server's address.
  command: string;
  host: string | null;
  // The entry Packdeck writes, as the config gives it.
  entry: Record<string, unknown>;
  event?: string;
  matcher?: string;
  // Files from the pack the part runs or reads, relative to the plugin root, with the bytes that were hashed.
  support: Map<string, Buffer>;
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

// Reads a regular file inside within, reached through no link and within the size limit, or null.
function readInside(file: string, within: string): Buffer | null {
  if (reachedThroughLink(file, within)) return null;
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.size > LIMITS.fileBytes) return null;
    return fs.readFileSync(file);
  } catch {
    return null;
  }
}

function isPlainFolder(folder: string, within: string): boolean {
  if (reachedThroughLink(folder, within)) return false;
  try {
    return fs.lstatSync(folder).isDirectory();
  } catch {
    return false;
  }
}

// The folder of the nearest plugin manifest at or above a skill, inside the pack's files; a manifest in a dot folder
// such as .claude-plugin belongs to the folder above it.
export function pluginRootOf(filesRoot: string, start: string): string | null {
  const base = path.resolve(filesRoot);
  let current = path.resolve(start);
  if (current !== base && !current.startsWith(base + path.sep)) return null;
  while (true) {
    if (MANIFESTS.some((manifest) => readInside(path.join(current, manifest), base) !== null)) return current;
    if (current === base) return null;
    current = path.dirname(current);
  }
}

export function pluginRoots(filesRoot: string, starts: string[]): string[] {
  return [...new Set(starts.map((start) => pluginRootOf(filesRoot, start)).filter((root): root is string => root !== null))].sort();
}

function manifestOf(root: string, filesRoot: string): { file: string; record: Record<string, unknown> } | null {
  for (const manifest of MANIFESTS) {
    const bytes = readInside(path.join(root, manifest), filesRoot);
    const record = bytes && parseObject(bytes);
    if (record) return { file: manifest, record };
  }
  return null;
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

function markdownUnder(root: string, filesRoot: string, relative: string): { name: string; file: string }[] {
  const start = path.join(root, relative);
  if (readInside(start, filesRoot) && relative.endsWith(".md")) return [{ name: path.posix.basename(relative), file: relative }];
  if (!isPlainFolder(start, filesRoot)) return [];
  const found: { name: string; file: string }[] = [];
  const visit = (folder: string) => {
    for (const entry of fs.readdirSync(folder, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(folder, entry.name);
      if (entry.isDirectory() && !entry.isSymbolicLink()) visit(full);
      else if (entry.isFile() && entry.name.endsWith(".md")) found.push({ name: posix(path.relative(start, full)), file: posix(path.relative(root, full)) });
    }
  };
  visit(start);
  return found;
}

function textParts(kind: "command" | "agent", packId: string, root: string, filesRoot: string, declared: unknown): TextPart[] {
  const folder = kind === "command" ? "commands" : "agents";
  const places = [...listed(declared).map(underRoot).filter((item): item is string => item !== null), folder];
  const parts = new Map<string, TextPart>();
  for (const place of places) {
    for (const { name, file } of markdownUnder(root, filesRoot, place)) {
      const bytes = readInside(path.join(root, file), filesRoot);
      if (bytes && !parts.has(file)) parts.set(file, { kind, packId, name, file, bytes });
    }
  }
  return [...parts.values()];
}

export function partId(packId: string, kind: ExecPart["kind"], config: string, key: string): string {
  return `${kind}-${createHash("sha256").update([packId, kind, config, key].join("\0")).digest("hex").slice(0, 12)}`;
}

// Where a program word points: inside the plugin root (relative path), an installed program, or nowhere.
function locate(word: string, root: string, filesRoot: string): { inside: string } | { installed: true } | null {
  if (word.startsWith(ROOT_MARK)) {
    const relative = underRoot(word.slice(ROOT_MARK.length).replace(/^[\\/]+/, ""));
    return relative && relative !== "." && readInside(path.join(root, relative), filesRoot) ? { inside: relative } : null;
  }
  return installed(word) ? { installed: true } : null;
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

// The files a part brings with it: each file it names under the plugin root, and when that file sits in a folder below
// the root, the whole folder, since a script may load what sits beside it.
function supportFiles(named: string[], root: string, filesRoot: string): Map<string, Buffer> | string {
  const files = new Map<string, Buffer>();
  let bytes = 0;
  const add = (relative: string): string | null => {
    if (files.has(relative)) return null;
    const read = readInside(path.join(root, relative), filesRoot);
    if (!read) return `${relative} is not a regular file in the pack`;
    bytes += read.length;
    if (files.size >= SUPPORT_LIMITS.files || bytes > SUPPORT_LIMITS.bytes) return "the files it brings are too many or too large";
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
    if (!isPlainFolder(path.join(root, folder), filesRoot)) return `${folder} is not a plain folder in the pack`;
    const visit = (current: string): string | null => {
      for (const entry of fs.readdirSync(path.join(root, current), { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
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

function hashOf(packId: string, kind: string, config: string, configBytes: Buffer, key: string, support: Map<string, Buffer>): string {
  const hash = createHash("sha256");
  for (const item of [packId, kind, config, key]) hash.update(`${item}\0`);
  hash.update(`${configBytes.length}\0`).update(configBytes);
  for (const [file, bytes] of [...support.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) hash.update(`${file}\0${bytes.length}\0`).update(bytes);
  return hash.digest("hex");
}

// Judges one launch: the program and the files under the plugin root its words name. A hook may run a script from
// the pack, which Packdeck cannot read but hashes and shows; a tool server must start a program Packdeck can name, as
// the built-in checks require.
function judgeLaunch(kind: ExecPart["kind"], tokens: string[], root: string, filesRoot: string): { refused: string | null; named: string[] } {
  const named = tokens
    .filter((token) => token.includes(ROOT_MARK))
    .map((token) => underRoot(token.slice(token.indexOf(ROOT_MARK) + ROOT_MARK.length).replace(/^[\\/]+/, "")))
    .filter((item): item is string => item !== null && item !== ".");
  const launch = launchOf(tokens.map((token) => token.replaceAll(ROOT_MARK, "plugin-root")));
  if (launch.runner) return { refused: `it starts through the package runner ${launch.runner}, which downloads code each time`, named };
  const program = locate(tokens[0], root, filesRoot);
  if (!program) return { refused: `it runs ${tokens[0].replaceAll(ROOT_MARK, ROOT_WORD)}, which is neither inside the pack nor installed on this computer`, named };
  const runsPackFile = "inside" in program || (tokens[1]?.startsWith(ROOT_MARK) === true && locate(tokens[1], root, filesRoot) !== null);
  if (launch.unverified && !(kind === "hook" && runsPackFile)) return { refused: "it starts through a shell or script Packdeck cannot read, so Packdeck cannot rule out a package runner", named };
  return { refused: null, named };
}

function serverPart(packId: string, root: string, filesRoot: string, config: string, configBytes: Buffer, name: string, server: Record<string, unknown>): ExecPart {
  const key = name;
  const base = { id: partId(packId, "server", config, key), packId, kind: "server" as const, config, key, label: `tool server ${name}`, entry: server };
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
    const support = new Map<string, Buffer>();
    return { ...base, command: url ?? "", host, support, hash: hashOf(packId, "server", config, configBytes, key, support), refused };
  }
  const args = server.args === undefined ? [] : Array.isArray(server.args) && server.args.every((arg) => typeof arg === "string") ? (server.args as string[]) : null;
  const command = commandLine(server.command, args ?? []);
  let refused: string | null = null;
  let named: string[] = [];
  if (!args) refused = "its args are not a list of text, so Packdeck cannot read what it starts";
  else if (setsStartupEnv(server.env)) refused = "it sets environment variables that change which program it starts or what it loads first";
  else ({ refused, named } = judgeLaunch("server", [server.command, ...args].map((token) => token.replaceAll(ROOT_WORD, ROOT_MARK)), root, filesRoot));
  const support = refused ? new Map<string, Buffer>() : supportFiles(named, root, filesRoot);
  if (typeof support === "string") return { ...base, command, host: null, support: new Map(), hash: hashOf(packId, "server", config, configBytes, key, new Map()), refused: support };
  return { ...base, command, host: null, support, hash: hashOf(packId, "server", config, configBytes, key, support), refused };
}

function hookParts(packId: string, root: string, filesRoot: string, config: string, configBytes: Buffer, value: unknown): ExecPart[] {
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
        const base = { id: partId(packId, "hook", config, key), packId, kind: "hook" as const, config, key, label, entry, event, ...(matcher !== undefined ? { matcher } : {}), host: null };
        const command = typeof entry.command === "string" ? entry.command : typeof entry.url === "string" ? entry.url : "";
        let refused: string | null = null;
        let named: string[] = [];
        if (entry.type !== "command" || typeof entry.command !== "string" || !entry.command.trim()) refused = `it is a ${typeof entry.type === "string" ? entry.type : "untyped"} hook; Packdeck switches on only command hooks`;
        else {
          const tokens = hookWords(entry.command, ROOT_MARK);
          if (!tokens) refused = "its command uses shell syntax Packdeck does not follow, such as several commands, variables or redirections";
          else ({ refused, named } = judgeLaunch("hook", tokens, root, filesRoot));
        }
        const support = refused ? new Map<string, Buffer>() : supportFiles(named, root, filesRoot);
        const kept = typeof support === "string" ? new Map<string, Buffer>() : support;
        parts.push({ ...base, command, support: kept, hash: hashOf(packId, "hook", config, configBytes, key, kept), refused: typeof support === "string" ? support : refused });
      });
    });
  }
  return parts;
}

export function readPluginParts(packId: string, root: string, filesRoot: string): PluginParts {
  const manifest = manifestOf(root, filesRoot);
  const record = manifest?.record ?? {};
  const commands = textParts("command", packId, root, filesRoot, record.commands);
  const agents = textParts("agent", packId, root, filesRoot, record.agents);
  const hooks: ExecPart[] = [];
  const servers: ExecPart[] = [];
  const configs = new Set<string>(manifest ? MANIFESTS.filter((file) => readInside(path.join(root, file), filesRoot)) : []);
  const readConfig = (relative: string | null): { bytes: Buffer; record: Record<string, unknown> } | null => {
    if (!relative) return null;
    const bytes = readInside(path.join(root, relative), filesRoot);
    const parsed = bytes && parseObject(bytes);
    if (!bytes || !parsed) return null;
    configs.add(relative);
    return { bytes, record: parsed };
  };
  const hookFiles = new Set<string>();
  const serverFiles = new Set<string>();
  const declaredHooks = record.hooks;
  if (declaredHooks && typeof declaredHooks === "object" && !Array.isArray(declaredHooks) && manifest) {
    const inline = declaredHooks as Record<string, unknown>;
    hooks.push(...hookParts(packId, root, filesRoot, manifest.file, readInside(path.join(root, manifest.file), filesRoot)!, inline.hooks ?? inline));
  } else for (const item of listed(declaredHooks)) {
    const relative = underRoot(item);
    if (relative) hookFiles.add(relative);
  }
  hookFiles.add("hooks/hooks.json");
  for (const relative of hookFiles) {
    const config = readConfig(relative);
    if (config) hooks.push(...hookParts(packId, root, filesRoot, relative, config.bytes, config.record.hooks ?? config.record));
  }
  const declaredServers = record.mcpServers;
  const serversIn = (config: string, bytes: Buffer, value: unknown) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return;
    for (const [name, server] of Object.entries(value as Record<string, unknown>)) {
      if (server && typeof server === "object" && !Array.isArray(server)) servers.push(serverPart(packId, root, filesRoot, config, bytes, name, server as Record<string, unknown>));
    }
  };
  if (declaredServers && typeof declaredServers === "object" && !Array.isArray(declaredServers) && manifest) {
    serversIn(manifest.file, readInside(path.join(root, manifest.file), filesRoot)!, declaredServers);
  } else for (const item of listed(declaredServers)) {
    const relative = underRoot(item);
    if (relative) serverFiles.add(relative);
  }
  serverFiles.add(".mcp.json");
  for (const relative of serverFiles) {
    const config = readConfig(relative);
    if (config) serversIn(relative, config.bytes, config.record.mcpServers ?? config.record.servers ?? config.record);
  }
  for (const part of [...hooks, ...servers]) for (const file of part.support.keys()) configs.add(file);
  const files = [...new Set([...configs, ...commands.map((part) => part.file), ...agents.map((part) => part.file)])].sort();
  return { root, commands, agents, hooks, servers, files };
}

// Every plugin part a pack holds, from the plugin roots above its skills in Packdeck's copy.
export function packParts(filesRoot: string, pack: PackRecord): PluginParts[] {
  if (pack.origin === "installed" || pack.libraryOnly) return [];
  return pluginRoots(filesRoot, pack.skills.map((skill) => skill.directory)).map((root) => readPluginParts(pack.id, root, filesRoot));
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
