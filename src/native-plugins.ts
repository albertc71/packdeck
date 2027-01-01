// Strictly read-only scanner for installed third-party native agent plugins across
// Claude Code, Codex, Grok Build, and Antigravity. Never invokes any agent CLI or
// writes any file. Config files are parsed locally to locate plugins and MCP server
// names; credentials, tokens, env values, headers, commands, args, and URLs are never
// returned or shown.
import { isUtf8 } from "node:buffer";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { parse as parseToml } from "smol-toml";
import { AGENT_PLUGIN_MCP_FILE, AGENT_PLUGIN_SCHEMA_1_0, AGENT_PLUGIN_SCHEMA_PREFIX, agentPluginMcpSchema } from "./agent-plugin-format.ts";
import { closedBy, outermostClosed, type ClosedFolder } from "./closed-folders.ts";
import { givenHarnesses } from "./copy-switches.ts";
import { agentName } from "./harness-registry.ts";
import { antigravityRefusedEntries, antigravityRepeatedKeyLabels, parseAntigravityConfig } from "./harness-state.ts";
import { exceedsCodexJsonDepth } from "./hook-blocking.ts";
import { jsonObjectEntries, wellFormedJsonStrings } from "./json-edit.ts";
import { pluginMods, type Mod, type PluginFolder } from "./mods.ts";
import { insideRoot, isPluginSlug, resolveHarnessHomes, sameEntry } from "./paths.ts";
import { resolveLinks, spellOut, stepsBack } from "./resolve-links.ts";
import { isGone } from "./skills.ts";
import { loadPacks, readProfiles, readState } from "./store.ts";
import { assignmentValue, tomlTableHeaders } from "./toml-edit.ts";
import type { AgentId, Homes, KeptByPlugin, PackRecord, Profile, SkillSwitch, StateFile } from "./types.ts";

export type NativePluginAgent = AgentId;
export type NativePluginState = "on" | "off" | "unknown";
export type NativePluginOrigin = "third-party" | "packdeck-generated" | "unknown";

export interface NativePluginParts {
  skills: string[];
  hooks: { count: number; events: string[] };
  agents: string[];
  commands: string[];
  // Server names only: env, headers, args, commands, and URLs are intentionally never exposed.
  mcpServers: string[];
  other: Array<{ kind: string; count: number }>;
}

export interface NativePluginOverlap {
  profile: string;
  profileOn: boolean;
  kind: "takeover" | "plugin-id" | "skill" | "agent" | "hook";
  name: string;
  packId?: string;
}

export interface NativePluginScopeEntry {
  scope: string;
  installPath: string;
  version?: string;
  projectPath?: string;
}

export interface NativePluginUnopenedFolder {
  // Relative folder path inside the plugin using "/" separators, or "." for the plugin folder itself.
  folder: string;
  path: string;
  code: string;
}

export interface NativePluginRecord {
  id: string;
  agent: NativePluginAgent;
  agentLabel: string;
  pluginId: string;
  name: string;
  marketplace?: string;
  version?: string;
  description?: string;
  origin: NativePluginOrigin;
  packdeckTakeover?: boolean;
  packdeckPackId?: string;
  state: NativePluginState;
  stateDetail: string;
  source: string;
  installPath: string | null;
  scopes: NativePluginScopeEntry[];
  parts: NativePluginParts;
  overlaps: NativePluginOverlap[];
  warnings: string[];
  unopenedFolders?: NativePluginUnopenedFolder[];
  installationUnknown?: true;
  // Claude Code only, and only for a plugin that declares one or may: the mods of each installed copy.
  mods?: NativeMod[];
}

export interface NativeMod extends Mod {
  installPath: string;
}

interface PluginDiscovery {
  warnings: string[];
  incomplete?: true;
  // The warnings that say a mod may be somewhere Packdeck does not look.
  unseenMods?: string[];
}

// Hears of each folder whose refusal one of unseenMods describes, beside that warning.
type ClosedModFolder = (folder: ClosedFolder, warning: string) => void;

export interface NativePluginReport extends PluginDiscovery {
  readOnly: true;
  plugins: NativePluginRecord[];
  summary: {
    total: number;
    thirdParty: number;
    packdeckGenerated: number;
    unknownOrigin?: number;
    on: number;
    off: number;
    unknown: number;
    overlapping: number;
    warnings: number;
    byAgent: Record<NativePluginAgent, number>;
  };
}

export const MAX_JSON_BYTES = 256 * 1024;
const MAX_TOML_BYTES = 512 * 1024;
const MAX_DIR_ENTRIES = 500;

const AGENT_LABELS: Record<NativePluginAgent, string> = {
  claude: "Claude Code",
  codex: "Codex",
  grok: agentName("grok"),
  antigravity: "Antigravity",
};

const EMPTY_PARTS = (): NativePluginParts => ({
  skills: [],
  hooks: { count: 0, events: [] },
  agents: [],
  commands: [],
  mcpServers: [],
  other: [],
});

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function normalizeKeyPath(target: string): string {
  const resolved = path.resolve(target).replaceAll("\\", "/").replace(/\/+$/, "");
  return process.platform === "win32" || process.platform === "darwin" ? resolved.toLowerCase() : resolved;
}

function safeRealPath(target: string): string | null {
  try {
    return resolveLinks(target);
  } catch {
    return null;
  }
}

function safeLstat(target: string): fs.BigIntStats | null {
  try {
    return fs.lstatSync(target, { bigint: true });
  } catch {
    return null;
  }
}

type LstatProbe =
  | { ok: true; stat: fs.BigIntStats }
  | { ok: false; gone: true; code: string }
  | { ok: false; gone: false; error: NodeJS.ErrnoException };

function probeLstat(target: string): LstatProbe {
  try {
    return { ok: true, stat: fs.lstatSync(target, { bigint: true }) };
  } catch (error) {
    const err = error as NodeJS.ErrnoException;
    if (isGone(err) || err.code === "ELOOP") return { ok: false, gone: true, code: errorCode(err) };
    return { ok: false, gone: false, error: err };
  }
}

const errorCode = (error: Pick<NodeJS.ErrnoException, "code">): string => error.code ?? "error";

function errorReason(error: Pick<NodeJS.ErrnoException, "code">): string {
  const code = errorCode(error);
  return code === "EACCES" || code === "EPERM" ? `permission denied, ${code}` : code;
}

function unopenedWarningText(folder: string, error: NodeJS.ErrnoException, pathLabel?: string): string {
  const target = folder === "." ? (pathLabel ? `plugin folder ${pathLabel}` : "plugin folder") : `${folder}/`;
  return `Could not open ${target} (${errorReason(error)}); anything inside it is missing here`;
}

type UnopenedRecorder = (folder: string, error: NodeJS.ErrnoException) => void;

type PluginPathResolution =
  | { status: "inside"; realPath: string }
  | { status: "outside" }
  | { status: "gone"; code: string }
  | { status: "closed"; folder: string; error: NodeJS.ErrnoException };

const MAX_SYMLINK_HOPS = 40;

type BoundaryRoot = { raw: string; real: string };

function boundaryRoots(paths: string[]): BoundaryRoot[] {
  return paths.flatMap((raw) => {
    const real = safeRealPath(raw);
    return real ? [{ raw: path.resolve(raw), real }] : [];
  });
}

// Distinguishes a symlink escaping allowed roots (even into a closed outside folder) from a closed folder inside them.
function resolveWithinRoots(target: string, roots: BoundaryRoot[]): PluginPathResolution {
  if (roots.length === 0) return { status: "outside" };
  const resolvedTarget = path.resolve(target);
  const realList = roots.map((r) => r.real);
  const matchRoot = (candidate: string): { root: BoundaryRoot; rel: string } | null => {
    for (const root of roots) {
      if (insideRoot(candidate, [root.real])) return { root, rel: path.relative(root.real, candidate) };
      if (insideRoot(candidate, [root.raw])) return { root, rel: path.relative(root.raw, candidate) };
    }
    return null;
  };

  const initial = matchRoot(resolvedTarget);
  if (!initial) return { status: "outside" };

  let refusal: NodeJS.ErrnoException;
  try {
    const real = resolveLinks(target);
    return insideRoot(real, realList) ? { status: "inside", realPath: real } : { status: "outside" };
  } catch (error) {
    refusal = error as NodeJS.ErrnoException;
    if (refusal.code === "ELOOP") return { status: "gone", code: "ELOOP" };
  }

  let queue = initial.rel ? initial.rel.split(path.sep).filter(Boolean) : [];
  let cur = initial.root.real;
  let hops = 0;
  while (queue.length > 0) {
    const seg = queue.shift()!;
    const next = path.join(cur, seg);
    const probe = probeLstat(next);
    if (!probe.ok) {
      return probe.gone ? { status: "gone", code: probe.code } : { status: "closed", folder: cur, error: probe.error };
    }
    if (probe.stat.isSymbolicLink()) {
      hops += 1;
      if (hops > MAX_SYMLINK_HOPS) return { status: "gone", code: "ELOOP" };
      let linkRaw: string;
      try {
        linkRaw = fs.readlinkSync(next);
      } catch (error) {
        const err = error as NodeJS.ErrnoException;
        return isGone(err) || err.code === "ELOOP" ? { status: "gone", code: errorCode(err) } : { status: "closed", folder: cur, error: err };
      }
      const led = spellOut(cur, linkRaw);
      // Nothing tells where a link leads once the system cannot step back on its way, only why the system does not open it.
      if (stepsBack(led)) return isGone(refusal) ? { status: "gone", code: errorCode(refusal) } : { status: "closed", folder: next, error: refusal };
      const matched = matchRoot(led);
      if (!matched) return { status: "outside" };
      queue = [...(matched.rel ? matched.rel.split(path.sep).filter(Boolean) : []), ...queue];
      cur = matched.root.real;
      continue;
    }
    cur = next;
  }
  // The walk diagnoses escapes and closed folders but can drop a trailing slash that made the
  // lookup fail. Never read a normalized substitute for the path the system refused.
  return isGone(refusal) ? { status: "gone", code: errorCode(refusal) }
    : { status: "closed", folder: path.dirname(target), error: refusal };
}

export function resolveWithinPlugin(target: string, installPath: string, realRoot: string): PluginPathResolution {
  return resolveWithinRoots(target, [{ raw: path.resolve(installPath), real: realRoot }]);
}

function grokPathOrder(a: string, b: string): number {
  return Buffer.compare(Buffer.from(a), Buffer.from(b));
}

function readPluginDir(
  dir: string,
  recordUnopened: UnopenedRecorder,
  ordered = (entries: fs.Dirent[]) => entries.sort((a, b) => a.name.localeCompare(b.name)),
): fs.Dirent[] | null {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (error) {
    const err = error as NodeJS.ErrnoException;
    if (!isGone(err) && err.code !== "ELOOP") recordUnopened(dir, err);
    return null;
  }
  // A folder without search permission (e.g. 0o444) can be listed on POSIX, but entries inside it cannot be entered or read.
  const closed = closedBy(dir);
  if (closed && closed.code !== "ELOOP") {
    recordUnopened(dir, closed);
    return null;
  }
  return ordered(entries).slice(0, MAX_DIR_ENTRIES);
}

// A failure before we know a plugin's name belongs to the scan, not to a made-up plugin record.
function discoveryFolders(agent: NativePluginAgent, home: string, scan: PluginDiscovery, closedFolder?: ClosedModFolder) {
  const label = AGENT_LABELS[agent];
  const blocked = new Set<string>();
  const skipped = new Map<string, string>();
  const folderWarnings = new Map<string, string>();
  const record = (folder: string, error: NodeJS.ErrnoException, blocksLookup = true) => {
    if (blocked.has(folder) || isGone(error) || error.code === "ELOOP") return;
    if (blocksLookup) blocked.add(folder);
    scan.incomplete = true;
    const warning = `${label}: Could not open plugins folder ${folder} (${errorReason(error)})`;
    scan.warnings.push(warning);
    closedFolder?.({ path: folder, error }, warning);
  };

  const homeProbe = probeLstat(home);
  if (!homeProbe.ok) {
    if (!homeProbe.gone) record(path.join(home, "plugins"), homeProbe.error);
    return null;
  }

  function inside(folder: string, boundaries: string[], outside?: string): boolean {
    const roots = boundaryRoots(boundaries);
    if (!roots.length) return false;
    const resolved = resolveWithinRoots(folder, roots);
    if (resolved.status === "outside" && outside) {
      blocked.add(folder);
      scan.incomplete = true;
      if (!folderWarnings.has(folder)) folderWarnings.set(folder, outside);
      scan.warnings.push(`${label}: ${outside}`);
    }
    if (resolved.status === "closed") record(folder, resolved.error);
    return resolved.status === "inside";
  }

  // A folder can deny listing but still let us read a known catalog or cache by name, or allow listing yet
  // deny the lookup. Report either refusal without discarding a reachable catalog or cache.
  function hasChild(child: string, boundaries: string[], outside: string): boolean {
    const folder = path.dirname(child);
    if (!inside(folder, boundaries, outside)) return false;
    const probe = probeLstat(child);
    if (!probe.ok && !probe.gone) {
      record(folder, probe.error);
      return false;
    }
    try {
      fs.opendirSync(folder).closeSync();
    } catch (error) {
      record(folder, error as NodeJS.ErrnoException, false);
    }
    return probe.ok;
  }

  // The first Grok entry after which a folder may be hidden or cut off.
  let unsureAfter: string | undefined;
  function directPlugins(folder: string, home: string, outside: string): Map<string, string> {
    const found = new Map<string, string>();
    if (!inside(folder, [home], outside)) return found;
    const boundary = safeRealPath(folder);
    // Apply each agent's precedence before the cap so a later copy cannot displace the winner.
    const entries = readPluginDir(folder, record, (all) => {
      if (agent === "grok") return all.sort((a, b) => grokPathOrder(a.name, b.name));
      const candidates = all.filter((entry) => {
        if (!entry.isDirectory() && !entry.isSymbolicLink()) return false;
        if (!entry.name.startsWith(".")) return true;
        skipped.set(entry.name, "Could not check this plugin folder");
        return false;
      });
      const ordered = antigravityOrder(candidates, (entry) => entry.name);
      if (candidates.length > MAX_DIR_ENTRIES) {
        const detail = `Only the first ${MAX_DIR_ENTRIES} plugin folders were checked; some plugins may be missing`;
        scan.incomplete = true;
        folderWarnings.set(folder, detail);
        for (const entry of ordered.slice(MAX_DIR_ENTRIES)) skipped.set(entry.name, detail);
        scan.warnings.push(`${label}: ${detail}`);
      }
      return ordered;
    }) ?? [];
    for (const entry of entries) {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
      const plugin = path.join(folder, entry.name);
      let target: string | undefined;
      try {
        target = resolveLinks(plugin);
      } catch (error) {
        // A broken link cannot supply a plugin, unlike a directory we are not allowed to inspect.
        if (isGone(error) || (error as NodeJS.ErrnoException).code === "ELOOP") continue;
      }
      if (!target || !boundary || !insideRoot(target, [boundary])) {
        if (agent === "grok") unsureAfter ??= entry.name;
        const reason = agent === "antigravity" && (!target || !boundary) ? "could not resolve plugin folder" : "skipped plugin symlink outside plugins/";
        skipped.set(entry.name, `${reason}: ${entry.name}`);
        scan.warnings.push(`${label}: ${reason}: ${entry.name}`);
        continue;
      }
      if (agent === "grok" && entry.isSymbolicLink() && safeLstat(target)?.isDirectory() === false) continue;
      found.set(entry.name, plugin);
    }
    if (agent === "grok") unsureAfter ??= entries[MAX_DIR_ENTRIES - 1]?.name;
    return found;
  }

  return { hasChild, inside, directPlugins, record, blocked, skipped, folderWarnings, get unsureAfter() { return unsureAfter; } };
}

function createUnopenedTracker(installPath: string, realRoot: string) {
  const byKey = new Map<string, NativePluginUnopenedFolder & { warning: string }>();

  const relativeFolder = (folder: string): string => {
    const resolved = path.resolve(folder);
    const base = insideRoot(resolved, [realRoot]) ? realRoot : path.resolve(installPath);
    const rel = path.relative(base, resolved).replaceAll("\\", "/").replace(/\/+$/, "");
    return !rel || rel === "." ? "." : rel;
  };

  const record: UnopenedRecorder = (folder, error) => {
    if (isGone(error) || error.code === "ELOOP") return;
    const rel = relativeFolder(folder);
    if (byKey.has(rel)) return;
    const displayPath = rel === "." ? installPath : path.join(installPath, ...rel.split("/"));
    byKey.set(rel, { folder: rel, path: displayPath, code: errorCode(error), warning: unopenedWarningText(rel, error) });
  };

  const finalize = (): Array<NativePluginUnopenedFolder & { warning: string }> => {
    const all = [...byKey.values()];
    const kept = all.filter((item) => {
      if (item.folder === ".") return true;
      if (byKey.has(".")) return false;
      return !all.some((other) => other.folder !== "." && other.folder !== item.folder && item.folder.startsWith(`${other.folder}/`));
    });
    return kept.sort((a, b) => a.folder.localeCompare(b.folder));
  };

  return { record, finalize, has: (folder: string) => byKey.has(relativeFolder(folder)) };
}

function insideBoundary(target: string, boundary: string | string[]): boolean {
  const realTarget = safeRealPath(target);
  if (!realTarget) return false;
  const list = Array.isArray(boundary) ? boundary : [boundary];
  const realBoundaries = list.map((b) => safeRealPath(b)).filter((b): b is string => b !== null);
  if (realBoundaries.length === 0) return false;
  return insideRoot(realTarget, realBoundaries);
}

function settingsReadReason(error: Pick<NodeJS.ErrnoException, "code">): string {
  switch (error.code) {
    case "ENOENT": return "target not found, ENOENT";
    case "ENOTDIR": return "part of the target path is not a folder, ENOTDIR";
    case "ELOOP": return "too many symbolic links, ELOOP";
    default: return errorReason(error);
  }
}

// A failed lookup can still reach a known outside folder. Walk back to a canonical parent and follow any
// unresolved link there for the diagnosis only; a partial path must never authorize a content read.
function failedSettingsLinkLeadsOutside(file: string, roots: string[]): boolean {
  const separator = process.platform === "win32" ? /[\\/]/ : "/";
  let unresolved = file;
  for (let hops = 0; hops < MAX_SYMLINK_HOPS; hops++) {
    let first = unresolved;
    while (true) {
      const parent = path.dirname(first);
      if (parent === first) return false;
      let realParent: string;
      try { realParent = fs.realpathSync.native(parent); }
      catch { first = parent; continue; }

      const tail = unresolved.slice(first.length);
      let dest: string;
      try { dest = fs.readlinkSync(first); }
      catch {
        // A remaining `..` may return to an allowed folder, but cannot be resolved across an unknown entry.
        const remaining = path.basename(first) + tail;
        if (remaining.split(separator).includes("..")) return false;
        return !insideRoot(realParent, roots) && !insideRoot(path.resolve(realParent, remaining), roots);
      }
      const prefix = realParent.endsWith(path.sep) ? realParent : realParent + path.sep;
      const next = (path.isAbsolute(dest) ? dest : prefix + dest) + tail;
      // A trailing separator makes readlink follow the folder link. Drop empty segments but leave `..` for realpath.
      const root = path.parse(next).root;
      unresolved = root + next.slice(root.length).split(separator).filter(Boolean).join(path.sep);
      break;
    }
  }
  return false;
}

function linkedSettingsPath(file: string, boundary: string | string[], warnings: string[], label: string): string | null {
  const roots = (Array.isArray(boundary) ? boundary : [boundary]).flatMap((folder) => {
    try { return [fs.realpathSync.native(folder)]; } catch { return []; }
  });
  const outside = () => warnings.push(`Skipped symlink outside boundary: ${label}`);
  try {
    const realPath = fs.realpathSync.native(file);
    if (insideRoot(realPath, roots)) return realPath;
    if (roots.length > 0) outside();
    else warnings.push(`Could not read ${label} (could not resolve the allowed folders)`);
  } catch (error) {
    if (roots.length > 0 && failedSettingsLinkLeadsOutside(file, roots)) outside();
    else warnings.push(`Could not read ${label} (${settingsReadReason(error as NodeJS.ErrnoException)})`);
  }
  return null;
}

function safeReadBytes(file: string, boundary: string | string[], maxBytes: number, warnings: string[], label: string, source?: "agent-settings"): Buffer | null {
  const stat = safeLstat(file);
  if (!stat) return null;
  const linkedSetting = source === "agent-settings" && stat.isSymbolicLink();
  let target = file;
  if (linkedSetting) {
    const resolved = linkedSettingsPath(file, boundary, warnings, label);
    if (!resolved) return null;
    target = resolved;
  } else if (!insideBoundary(file, boundary)) {
    warnings.push(`Skipped ${stat.isSymbolicLink() ? "symlink" : "path"} outside boundary: ${label}`);
    return null;
  }
  try {
    const fileStat = fs.statSync(target);
    if (!fileStat.isFile()) {
      if (source === "agent-settings") {
        warnings.push(`Could not read ${label} (${linkedSetting ? "target is not a regular file" : "not a regular file"})`);
      }
      return null;
    }
    if (fileStat.size > maxBytes) {
      warnings.push(`Skipped oversized file (${fileStat.size} bytes): ${label}`);
      return null;
    }
    return fs.readFileSync(target);
  } catch (error) {
    const reason = linkedSetting ? ` (${settingsReadReason(error as NodeJS.ErrnoException)})` : "";
    warnings.push(`Could not read ${label}${reason}`);
    return null;
  }
}

function safeReadJson(file: string, boundary: string | string[], warnings: string[], label: string, source?: "agent-settings", parse?: (text: string) => string): Record<string, unknown> | null {
  const bytes = safeReadBytes(file, boundary, MAX_JSON_BYTES, warnings, label, source);
  const text = bytes?.toString("utf8");
  return text === undefined ? null : parseJsonRecord(parse ? parse(text) : text, warnings, label);
}

function parseJsonRecord(text: string, warnings: string[], label: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(text);
    if (!isRecord(parsed)) {
      warnings.push(`Expected a JSON object in ${label}`);
      return null;
    }
    return parsed;
  } catch {
    warnings.push(`Invalid JSON in ${label}`);
    return null;
  }
}

function safeReadText(file: string, boundary: string | string[], maxBytes: number, warnings: string[], label: string, source?: "agent-settings"): string | null {
  return safeReadBytes(file, boundary, maxBytes, warnings, label, source)?.toString("utf8") ?? null;
}

function readAgentSettings<T>(
  agent: NativePluginAgent,
  scan: PluginDiscovery,
  read: (warnings: string[]) => T | null,
): { value: T | null; unread: boolean } {
  const warnings: string[] = [];
  const value = read(warnings);
  const unread = warnings.length > 0;
  if (unread) {
    scan.incomplete = true;
    scan.warnings.push(...warnings.map((w) => `${AGENT_LABELS[agent]}: ${w}`));
  }
  return { value, unread };
}

function safeString(value: unknown, maxLen = 200): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  return trimmed.length > maxLen ? `${trimmed.slice(0, maxLen)}…` : trimmed;
}

function parsePluginRef(id: string): { name: string; marketplace?: string } {
  const at = id.lastIndexOf("@");
  if (at > 0 && at < id.length - 1) {
    return { name: id.slice(0, at), marketplace: id.slice(at + 1) };
  }
  return { name: id };
}

function parseTomlPluginTables(toml: string): Map<string, { enabled?: boolean }> {
  const map = new Map<string, { enabled?: boolean }>();
  for (const header of tomlTableHeaders(toml)) {
    const quoted = /^\[plugins\."([^"]+)"\]$/.exec(header);
    const literal = quoted ? null : /^\[plugins\.'([^']+)'\]$/.exec(header);
    const bare = quoted || literal ? null : /^\[plugins\.([A-Za-z0-9_-]+)\]$/.exec(header);
    const pluginId = quoted?.[1] ?? literal?.[1] ?? bare?.[1];
    if (!pluginId) continue;
    const rawEnabled = assignmentValue(toml, header, "enabled");
    const enabled = rawEnabled === "true" ? true : rawEnabled === "false" ? false : undefined;
    map.set(pluginId, { enabled });
  }
  return map;
}

function countHooksObject(value: unknown, events: Set<string>): number {
  if (!isRecord(value)) return 0;
  const container = isRecord(value.hooks) ? value.hooks : value;
  let total = 0;
  for (const [event, entries] of Object.entries(container)) {
    // "modules" lists a hooks file's mods beside its events.
    if (event === "description" || event === "version" || event === "modules") continue;
    if (Array.isArray(entries)) {
      if (entries.length > 0) events.add(event);
      for (const entry of entries) {
        if (isRecord(entry) && Array.isArray(entry.hooks)) {
          total += entry.hooks.length;
        } else {
          total += 1;
        }
      }
    } else if (isRecord(entries)) {
      events.add(event);
      total += 1;
    }
  }
  return total;
}

function collectMcpNames(value: unknown, target: Set<string>): void {
  if (!isRecord(value)) return;
  const container = isRecord(value.mcpServers)
    ? value.mcpServers
    : isRecord(value.servers)
      ? value.servers
      : value;
  for (const key of Object.keys(container)) {
    if (key === "$schema" || key === "version" || key === "description") continue;
    if (isRecord(container[key]) || container[key] === true || container[key] === false) {
      target.add(key);
    }
  }
}

const MANIFEST_ORDER = [".claude-plugin/plugin.json", "plugin.json"];
// MANIFEST_PATHS in xai-grok-agent/src/plugins/manifest.rs (xai-org/grok-build): Grok Build uses the first of these that
// is a file and reads no other manifest, so a plugin with only a Codex manifest goes by its folder's name.
const GROK_MANIFEST_ORDER = ["plugin.json", ".grok-plugin/plugin.json", ".claude-plugin/plugin.json"];
// Checked with agy 1.6.4 (plugin validate and the skills a new session offers): Antigravity uses these three in order and
// ignores .claude-plugin, .codex-plugin, .grok-plugin and .cursor-plugin. The first entry with the file's name decides:
// when it is a folder or a link to nothing, agy loads nothing from the plugin, although plugin list still shows it.
export const ANTIGRAVITY_MANIFEST_ORDER = [".antigravity-plugin/plugin.json", ".gemini-plugin/plugin.json", "plugin.json"] as const;
// DISCOVERABLE_PLUGIN_MANIFEST_PATHS in codex-rs/exec-server-protocol/src/protocol.rs (openai/codex) and
// find_plugin_manifest_path in codex-rs/utils/plugins/src/plugin_namespace.rs, checked with codex-cli 0.180.0.
const CODEX_LEGACY_MANIFEST_ORDER = [".codex-plugin/plugin.json", ".claude-plugin/plugin.json", ".cursor-plugin/plugin.json"];
const CODEX_SUPPORTED_AGENT_PLUGIN_SCHEMAS = new Set([AGENT_PLUGIN_SCHEMA_1_0]);

// Grok deserializes a typed manifest and author, but accepts repeated unknown fields and arbitrary server JSON.
const GROK_FIELDS = new Set(["name", "version", "description", "author", "homepage", "repository", "license", "keywords",
  "skills", "commands", "agents", "hooks", "mcpServers", "lspServers"]);
const GROK_AUTHOR_FIELDS = new Set(["name", "email", "url"]);

function validGrokFields(text: string, fields = GROK_FIELDS): boolean {
  const seen = new Set<string>();
  for (const { key, span } of jsonObjectEntries(text)) {
    if (!key.isWellFormed()) return false;
    if (!fields.has(key)) continue;
    if (seen.has(key)) return false;
    seen.add(key);
    if (key === "author" && text[span.valueStart] === "{") {
      if (!validGrokFields(text.slice(span.valueStart, span.valueEnd), GROK_AUTHOR_FIELDS)) return false;
    } else if (!wellFormedJsonStrings(text, span)) return false;
  }
  return true;
}

// The JSON agy 1.6.4 takes beyond the standard (checked on 1.6.6 for mcp_config.json and mcp.json): closed comments
// (a line comment by a newline), one trailing comma after a value, null for an empty file, and a leading byte order
// mark except in mcp.json. Text it refuses stays invalid here.
export function antigravityJson(text: string, allowBom = true): string {
  const out: string[] = [];
  let before = "";
  let last = "";
  let lastAt = -1;
  for (let at = allowBom && text.startsWith("\uFEFF") ? 1 : 0; at < text.length;) {
    let end = at + 1;
    if (text[at] === "/" && (text[end] === "/" || text[end] === "*")) {
      const close = text[end] === "/" ? "\n" : "*/";
      const closedAt = text.indexOf(close, at + 2);
      if (closedAt < 0) return text;
      out.push(" ");
      at = closedAt + close.length;
      continue;
    }
    if (text[at] === '"') {
      while (end < text.length && text[end] !== '"') end += text[end] === "\\" ? 2 : 1;
      end += 1;
    }
    const token = text.slice(at, end);
    if ((token === "}" || token === "]") && last === "," && !["{", "[", ","].includes(before)) out[lastAt] = "";
    if (!" \t\r\n".includes(token)) [before, last, lastAt] = [last, token, out.length];
    out.push(token);
    at = end;
  }
  const json = out.join("");
  return /^[ \t\r\n]*null[ \t\r\n]*$/.test(json) ? "{}" : json;
}

export function parseAntigravityJsonText(text: string, allowBom = true): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(antigravityJson(text, allowBom));
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

// The fields whose wrong type makes agy 1.6.4 skip the whole plugin. It takes any value in every other field.
export function antigravityManifestFault(manifest: Record<string, unknown>): string | null {
  const isText = (value: unknown) => value === null || typeof value === "string";
  const isTexts = (value: unknown) => value === null || (Array.isArray(value) && value.every(isText));
  const accepts: Record<string, (value: unknown) => boolean> = {
    name: isText, version: isText, description: isText, displayName: isText, display_name: isText, logo: isText,
    disabled: (value) => value === null || typeof value === "boolean",
    skills: (value) => isText(value) || isTexts(value),
    suggestedPrompts: isTexts, suggested_prompts: isTexts,
  };
  const wrong = Object.keys(accepts).find((field) => Object.hasOwn(manifest, field) && !accepts[field](manifest[field]));
  if (wrong) return `wrong type of value in "${wrong}"`;
  const schema = manifest.$schema;
  return typeof schema === "string" && schema.startsWith(AGENT_PLUGIN_SCHEMA_PREFIX) && schema.endsWith("/plugin.schema.json")
    && !agentPluginMcpSchema(manifest) ? "unsupported Agent Plugins version" : null;
}

// agy 1.6.4 goes through plugin folders by their URL-escaped path, so review-1.0/ comes before review/.
export function antigravityLoadKey(folder: string): string {
  return `${encodeURI(folder.toWellFormed()).replace(/[!#'()*?]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`)}/`;
}

export type AntigravityManifestStatus = ManifestStatus;
type ManifestStatus = "checked" | "rejected" | "unknown";

type ManifestReading = {
  manifest: Record<string, unknown> | null;
  status?: ManifestStatus;
  relativePath?: string;
  // The manifest that settles the status, which a later one can follow with display metadata.
  decidingFile?: string;
  codexHooks?: unknown;
};

const isOptionalText = (value: unknown): boolean => value === undefined || value === null || typeof value === "string";
const isOptionalStringArray = (value: unknown): boolean =>
  value === undefined || (Array.isArray(value) && value.every((item) => typeof item === "string"));

const CODEX_LEGACY_INTERFACE_TEXT_FIELDS = [
  "displayName", "shortDescription", "longDescription", "developerName", "category",
  "websiteUrl", "websiteURL", "privacyPolicyUrl", "privacyPolicyURL", "termsOfServiceUrl", "termsOfServiceURL",
  "brandColor", "composerIcon", "logo", "logoDark",
] as const;

const CODEX_AGENT_AUTHOR_FIELDS = new Set(["name", "email", "url"]);

function isValidCodexAgentPluginName(name: string): boolean {
  return name.length > 0 && name.length <= 64 && !name.includes("--") && !name.includes("..")
    && /^[a-z0-9][a-z0-9.-]*[a-z0-9]$|^[a-z0-9]$/.test(name);
}

// Mirrors RawAgentPluginManifest and parse_agent_plugin_manifest_uri in Codex 0.180.0.
function isValidCodexAgentPluginManifest(manifest: Record<string, unknown>): boolean {
  if (typeof manifest.name !== "string" || !isValidCodexAgentPluginName(manifest.name)) return false;
  for (const field of ["version", "description", "homepage", "repository", "license"] as const) {
    if (manifest[field] !== undefined && typeof manifest[field] !== "string") return false;
  }
  if (!isOptionalStringArray(manifest.keywords)) return false;
  if (manifest.author !== undefined) {
    if (!isRecord(manifest.author)) return false;
    for (const [key, value] of Object.entries(manifest.author)) {
      if (!CODEX_AGENT_AUTHOR_FIELDS.has(key) || typeof value !== "string") return false;
    }
  }
  return true;
}

// Mirrors RawPluginManifest in Codex 0.180.0 (serde default/Option rules; unknown fields allowed).
function isValidCodexLegacyManifest(manifest: Record<string, unknown>): boolean {
  if (manifest.name !== undefined && typeof manifest.name !== "string") return false;
  if (!isOptionalText(manifest.version) || !isOptionalText(manifest.description) || !isOptionalText(manifest.apps)) return false;
  if (!isOptionalStringArray(manifest.keywords)) return false;
  if (manifest.interface !== undefined && manifest.interface !== null) {
    if (!isRecord(manifest.interface)) return false;
    for (const stem of ["website", "privacyPolicy", "termsOfService"]) {
      if (Object.hasOwn(manifest.interface, `${stem}Url`) && Object.hasOwn(manifest.interface, `${stem}URL`)) return false;
    }
    for (const field of CODEX_LEGACY_INTERFACE_TEXT_FIELDS) {
      if (!isOptionalText(manifest.interface[field])) return false;
    }
    if (!isOptionalStringArray(manifest.interface.capabilities) || !isOptionalStringArray(manifest.interface.screenshots)) return false;
  }
  return true;
}

// The last valid u64 and the first invalid one round to the same Number. Preserve integer tokens for the
// warning check only, after the depth check: JSON.parse with a reviver traverses the entire tree recursively.
function codexHookNumber(_key: string, value: unknown, context?: { source?: string }): unknown {
  if (typeof value !== "number") return value;
  const token = context?.source;
  return token && /^\d{1,20}$/.test(token) ? BigInt(token) : value;
}

const isOptionalU64 = (value: unknown): boolean =>
  value === undefined || value === null || (typeof value === "bigint" && value >= 0n && value < 2n ** 64n);
const isOptionalFailurePolicy = (value: unknown): boolean =>
  value === undefined || value === null || value === "continue" || value === "block";

function isValidCodexTomlValue(value: unknown): boolean {
  if (typeof value === "string" || typeof value === "boolean") return true;
  // Codex rejects only unsigned integers outside TOML's signed range. serde_json represents
  // larger-than-u64 tokens and decimal or exponent tokens as floats, not unsigned integers.
  if (typeof value === "bigint") return value < 2n ** 63n || value >= 2n ** 64n;
  if (typeof value === "number") return Number.isFinite(value);
  if (Array.isArray(value)) return value.every(isValidCodexTomlValue);
  if (isRecord(value)) return Object.values(value).every(isValidCodexTomlValue);
  return false;
}

function isValidCodexHookHandler(value: unknown): boolean {
  if (!isRecord(value) || typeof value.type !== "string") return false;
  if (value.type === "prompt" || value.type === "agent") return true;
  if (value.type === "command") {
    if (typeof value.command !== "string") return false;
    if (Object.hasOwn(value, "commandWindows") && Object.hasOwn(value, "command_windows")) return false;
    if (!isOptionalText(value.commandWindows) || !isOptionalText(value.command_windows)) return false;
    if (!isOptionalU64(value.timeout) || !isOptionalU64(value.additionalContextLimit)) return false;
    if (value.async !== undefined && typeof value.async !== "boolean") return false;
    if (value.includeWorkspaceRoots !== undefined && typeof value.includeWorkspaceRoots !== "boolean") return false;
    return isOptionalText(value.statusMessage) && isOptionalFailurePolicy(value.onFailure);
  }
  if (value.type === "mcp_tool") {
    if (typeof value.server !== "string" || typeof value.tool !== "string") return false;
    if (value.input !== undefined && (!isRecord(value.input) || !Object.values(value.input).every(isValidCodexTomlValue))) return false;
    if (!isOptionalU64(value.timeout) || !isOptionalU64(value.additionalContextLimit)) return false;
    if (value.includeWorkspaceRoots !== undefined && typeof value.includeWorkspaceRoots !== "boolean") return false;
    return isOptionalText(value.statusMessage) && isOptionalFailurePolicy(value.onFailure);
  }
  return false;
}

const CODEX_HOOK_EVENT_KEYS = [
  "PreModelRequest", "PostModelRequest", "PreToolUse", "PermissionRequest", "PostToolUse", "PreCompact", "PostCompact",
  "SessionStart", "SessionEnd", "UserPromptSubmit", "SubagentStart", "SubagentStop", "Stop", "Interrupt",
] as const;

// Mirrors HooksFile (deny_unknown_fields) and HookEventsToml in Codex 0.180.0.
function isValidCodexHooksFile(value: unknown): boolean {
  if (!isRecord(value)) return false;
  for (const key of Object.keys(value)) {
    if (key !== "description" && key !== "hooks") return false;
  }
  if (!isOptionalText(value.description)) return false;
  if (value.hooks === undefined) return true;
  if (!isRecord(value.hooks)) return false;
  for (const event of CODEX_HOOK_EVENT_KEYS) {
    const groups = value.hooks[event];
    if (groups === undefined) continue;
    if (!Array.isArray(groups)) return false;
    for (const group of groups) {
      if (!isRecord(group) || !isOptionalText(group.matcher)) return false;
      if (group.hooks !== undefined && (!Array.isArray(group.hooks) || !group.hooks.every(isValidCodexHookHandler))) return false;
    }
  }
  return true;
}

export function antigravityPluginsRefusalMessage(
  refused: readonly string[],
  repeated?: NonNullable<ReturnType<typeof parseAntigravityConfig>>["repeated"],
): string {
  const ignoredParts: string[] = [];
  if (refused.length > 0) {
    const more = refused.length > 1 ? ` and ${refused.length - 1} more` : "";
    ignoredParts.push(`an invalid value for "${safeString(refused[0], 100) ?? ""}"${more}`);
  }
  if (repeated) {
    const labels = antigravityRepeatedKeyLabels(repeated, (id) => `"${safeString(id, 100) ?? ""}"`);
    const more = labels.length > 1 ? ` and ${labels.length - 1} more` : "";
    ignoredParts.push(`a repeated key (${labels[0]}${more})`);
  }
  return `Antigravity ignores every entry in config.json plugins because of ${ignoredParts.join(" and ")}`;
}

export function antigravityPluginState(opts: {
  pluginId: string;
  hasFolder: boolean;
  manifest: Record<string, unknown> | null;
  manifestStatus: ManifestStatus | undefined;
  entry: unknown;
  ignored?: string;
  configUnread?: boolean;
  configHasJson?: boolean;
  pluginsDirUnchecked?: boolean;
  installationUnknown?: boolean;
  loadedNames: Set<string>;
}): { state: NativePluginState; detail: string } {
  const {
    pluginId, hasFolder, manifest, manifestStatus, entry, ignored, configUnread, configHasJson,
    pluginsDirUnchecked, installationUnknown, loadedNames,
  } = opts;
  const enabled = !ignored && isRecord(entry) ? entry.enabled : undefined;
  let stateKind: NativePluginState = "unknown";
  let stateDetail: string;
  const fault = manifest && manifestStatus === "checked" ? antigravityManifestFault(manifest) : null;
  if (manifestStatus === "checked" && !manifest) {
    stateKind = "off";
    stateDetail = "No Antigravity plugin manifest in this folder";
  } else if (manifestStatus === "rejected" || fault) {
    stateKind = "off";
    stateDetail = `Antigravity rejects this plugin manifest${fault ? ` (${fault})` : ""}`;
  } else if (configUnread) {
    stateDetail = configHasJson ? "Could not read config.json plugins" : "Could not read config.json";
  } else if (enabled === false) {
    stateKind = "off";
    stateDetail = "Disabled in config.json plugins";
  } else if (!hasFolder) {
    if (installationUnknown) {
      stateDetail = ignored ?? (pluginsDirUnchecked ? "Could not check plugins folder" : "Could not check this plugin folder");
    } else {
      stateKind = "off";
      stateDetail = "No matching folder in plugins/";
    }
  } else if (enabled === true) {
    stateKind = "on";
    stateDetail = "Enabled in config.json plugins";
  } else {
    stateKind = "on";
    stateDetail = ignored ? `On by default. ${ignored}` : "Present in plugins folder (no explicit disable in config.json)";
  }
  if (hasFolder && stateKind === "on") {
    const loadedName = typeof manifest?.name === "string" && manifest.name ? manifest.name : pluginId;
    if (manifestStatus !== "checked") {
      stateKind = "unknown";
      stateDetail = "Could not verify the plugin manifest or folder";
    } else if (manifest?.disabled === true && enabled !== true) {
      stateKind = "off";
      stateDetail = `Disabled in the plugin's own manifest${ignored ? `. ${ignored}` : ""}`;
    } else if (loadedNames.has(loadedName)) {
      stateKind = "off";
      stateDetail = "Antigravity uses an earlier copy of this plugin";
    } else {
      loadedNames.add(loadedName);
    }
  }
  return { state: stateKind, detail: stateDetail };
}

function inspectCodexManifest(
  root: string,
  realRoot: string,
  warnings: string[],
  recordUnopened: UnopenedRecorder,
): ManifestReading {
  const checkEntry = (
    target: string,
    parent: string,
    kind: "file" | "dir",
    outsideWarning: string,
  ): "found" | "absent" | "stop" => {
    const probe = probeLstat(target);
    if (!probe.ok) {
      if (probe.gone) return "absent";
      recordUnopened(parent, probe.error);
      return "stop";
    }
    if (probe.stat.isSymbolicLink()) {
      const resolved = resolveWithinPlugin(target, root, realRoot);
      if (resolved.status === "closed") recordUnopened(resolved.folder, resolved.error);
      else if (resolved.status === "outside") warnings.push(outsideWarning);
      return "stop";
    }
    return (kind === "file" ? probe.stat.isFile() : probe.stat.isDirectory()) ? "found" : "stop";
  };

  const rootFile = path.join(root, "plugin.json");
  const rootStatus = checkEntry(rootFile, root, "file", "Skipped symlink outside boundary: plugin.json");
  if (rootStatus === "stop") return { manifest: null, status: "rejected" };
  if (rootStatus === "found") {
    const text = safeReadText(rootFile, realRoot, MAX_JSON_BYTES, warnings, "plugin.json");
    if (text !== null) {
      try {
        const parsed: unknown = JSON.parse(text);
        if (isRecord(parsed) && typeof parsed.$schema === "string") {
          if (CODEX_SUPPORTED_AGENT_PLUGIN_SCHEMAS.has(parsed.$schema)) {
            const codexExtension = isRecord(parsed.extensions) && isRecord(parsed.extensions["com.openai"])
              ? parsed.extensions["com.openai"]
              : undefined;
            const accepted = !exceedsCodexJsonDepth(parsed) && isValidCodexAgentPluginManifest(parsed)
              && (!codexExtension || isValidCodexLegacyManifest(codexExtension));
            // Codex drops skills, hooks and mcpServers from Agent Plugins root plugin.json (AGENT_PLUGIN_FIELDS);
            // retain extensions["com.openai"].hooks solely to warn on unreadable declared hook files.
            return {
              manifest: {
                $schema: parsed.$schema,
                ...(parsed.name !== undefined ? { name: parsed.name } : {}),
                ...(parsed.version !== undefined ? { version: parsed.version } : {}),
                ...(parsed.description !== undefined ? { description: parsed.description } : {}),
              },
              status: accepted ? "checked" : "rejected",
              ...(accepted && codexExtension ? { codexHooks: codexExtension.hooks } : {}),
            };
          }
          if (parsed.$schema.startsWith(AGENT_PLUGIN_SCHEMA_PREFIX)) {
            warnings.push(`Unsupported Agent Plugins schema in plugin.json: ${parsed.$schema}`);
            return { manifest: null, status: "rejected" };
          }
        }
      } catch {
        // Codex treats non-JSON or non-Agent-Plugins root plugin.json as unrelated and falls through.
      }
    }
  }

  for (const rel of CODEX_LEGACY_MANIFEST_ORDER) {
    const [dir, fileName] = rel.split("/");
    const dirPath = path.join(root, dir);
    const dirStatus = checkEntry(dirPath, root, "dir", `Skipped ${dir}/ symlink outside plugin root`);
    if (dirStatus === "absent") continue;
    if (dirStatus === "stop") return { manifest: null, status: "rejected" };

    const filePath = path.join(dirPath, fileName);
    const fileStatus = checkEntry(filePath, dirPath, "file", `Skipped symlink outside boundary: ${rel}`);
    if (fileStatus === "absent") continue;
    if (fileStatus === "stop") return { manifest: null, status: "rejected" };
    const text = safeReadText(filePath, realRoot, MAX_JSON_BYTES, warnings, rel);
    if (text === null) return { manifest: null, status: "rejected" };
    const legacy = parseJsonRecord(text, warnings, rel);
    if (!legacy) return { manifest: null, status: "rejected" };
    const accepted = !exceedsCodexJsonDepth(legacy) && isValidCodexLegacyManifest(legacy);
    // Codex loads the Agent Plugins format from a root plugin.json alone, so a $schema here must not bring in mcp.json.
    delete legacy.$schema;
    if (!accepted) return { manifest: legacy, status: "rejected" };
    const codexHooks = isRecord(legacy.hooks) || Array.isArray(legacy.hooks)
      ? JSON.parse(text, codexHookNumber).hooks : legacy.hooks;
    return { manifest: legacy, status: "checked", codexHooks };
  }
  return { manifest: null, status: "checked" };
}

function inspectManifestAt(
  root: string,
  realRoot: string,
  warnings: string[],
  recordUnopened: UnopenedRecorder,
  order: readonly string[],
): ManifestReading {
  const antigravity = order === ANTIGRAVITY_MANIFEST_ORDER;
  // A later manifest can still supply display metadata, but an earlier one we skipped, or one Antigravity stops at, settles
  // whether the agent loads the plugin.
  let settled: ManifestStatus | undefined;
  let decidingFile: string | undefined;
  const candidates = order.map((rel) => {
    const [first, ...rest] = rel.split("/");
    return { dir: rest.length > 0 ? first : undefined, file: path.join(root, first, ...rest), rel };
  });
  for (const candidate of candidates) {
    if (candidate.dir) {
      const dirPath = path.join(root, candidate.dir);
      const dirProbe = probeLstat(dirPath);
      if (!dirProbe.ok) {
        if (!dirProbe.gone) settled ??= "unknown";
        continue;
      }
      const dirResolved = resolveWithinPlugin(dirPath, root, realRoot);
      if (dirResolved.status === "closed") {
        settled ??= "unknown";
        recordUnopened(dirResolved.folder, dirResolved.error);
        continue;
      }
      if (dirResolved.status === "outside") {
        settled ??= "unknown";
        warnings.push(`Skipped ${candidate.dir}/ symlink outside plugin root`);
        continue;
      }
      if (dirResolved.status !== "inside") continue;
    }
    if (antigravity) {
      // agy matches the file's name in any letter case, also on a disk that tells the cases apart.
      const folder = path.dirname(candidate.file);
      try {
        const name = fs.readdirSync(folder).filter((entry) => entry.toLowerCase() === "plugin.json").sort()[0];
        if (!name) continue;
        candidate.file = path.join(folder, name);
        candidate.rel = candidate.dir ? `${candidate.dir}/${name}` : name;
      } catch (error) {
        if (!isGone(error)) {
          settled ??= "unknown";
          recordUnopened(folder, error as NodeJS.ErrnoException);
        }
        continue;
      }
    }
    const fileProbe = probeLstat(candidate.file);
    if (!fileProbe.ok) {
      if (!fileProbe.gone) {
        settled ??= "unknown";
        if (candidate.dir) recordUnopened(path.dirname(candidate.file), fileProbe.error);
      }
      continue;
    }
    if (!settled) decidingFile = candidate.file;
    const resolved = resolveWithinPlugin(candidate.file, root, realRoot);
    if (resolved.status === "closed" || resolved.status === "outside") settled ??= "unknown";
    if (resolved.status === "closed") {
      recordUnopened(resolved.folder, resolved.error);
      continue;
    }
    if (resolved.status !== "inside") {
      if (resolved.status === "outside") warnings.push(`Skipped symlink outside boundary: ${candidate.rel}`);
      else if (antigravity) settled ??= "rejected";
      continue;
    }
    const found = safeLstat(resolved.realPath);
    if (found && !found.isFile()) {
      if (antigravity) settled ??= "rejected";
      continue;
    }
    const bytes = safeReadBytes(candidate.file, realRoot, MAX_JSON_BYTES, warnings, candidate.rel);
    if (!bytes) return { manifest: null, status: settled ?? "unknown", relativePath: candidate.rel, decidingFile };
    const text = bytes.toString("utf8");
    let manifest = parseJsonRecord(antigravity ? antigravityJson(text) : text, warnings, candidate.rel);
    if (manifest && order === GROK_MANIFEST_ORDER && (!isUtf8(bytes) || !validGrokFields(text))) {
      warnings.push(`Invalid text or duplicate field in ${candidate.rel}`);
      manifest = null;
    }
    return { manifest, status: settled ?? (manifest ? "checked" : "rejected"), relativePath: candidate.rel, decidingFile };
  }
  return { manifest: null, status: settled ?? "checked", decidingFile };
}

export function resolveManifestSubpath(
  root: string,
  rel: string,
  realRoot: string,
  convention: "portable" | "native" = "portable",
): (PluginPathResolution & { full: string }) | { status: "invalid" } {
  const native = convention === "native";
  const normalized = native ? path.normalize(rel) : path.posix.normalize(rel.replaceAll("\\", "/"));
  if (path.isAbsolute(normalized) || ((!native || process.platform === "win32") && /^[A-Za-z]:/.test(normalized))) {
    return { status: "invalid" };
  }
  // Portable directory declarations can refer to the plugin root as "./", but never via a leading parent component.
  if (!native && (!normalized || normalized === "." || normalized === ".." || normalized.startsWith("../"))) {
    return { status: "invalid" };
  }
  const full = native ? path.resolve(root, normalized) : path.resolve(root, ...normalized.split("/"));
  if ((native && full === path.resolve(root)) || !insideRoot(full, [root])) return { status: "invalid" };
  return { ...resolveWithinPlugin(full, root, realRoot), full };
}

// A plugin folder Packdeck could not look in is named as one that may declare a mod.
function unseenCopy(plugin: string, installPath: string, problem: string): NativeMod {
  return { plugin, declaredIn: ".", installPath, problem, unknown: true };
}

function claudeMods(installPath: string, realRoot: string, name: string): NativeMod[] {
  // A file inside the plugin, why one may be there though Packdeck cannot read it, or null when none is.
  const find = (relative: string): { file: string; size: number } | { fault: string } | null => {
    const resolved = resolveWithinPlugin(path.join(installPath, relative), installPath, realRoot);
    if (resolved.status === "gone") return null;
    if (resolved.status === "outside") return { fault: "it leads outside the plugin folder" };
    if (resolved.status === "closed") return { fault: errorReason(resolved.error) };
    try {
      const stat = fs.statSync(resolved.realPath);
      return stat.isFile() ? { file: resolved.realPath, size: stat.size } : null;
    } catch (error) {
      return isGone(error) ? null : { fault: errorReason(error as NodeJS.ErrnoException) };
    }
  };
  const folder: PluginFolder = {
    config(relative) {
      const found = find(relative);
      if (!found || "fault" in found) return found;
      if (found.size > MAX_JSON_BYTES) return { fault: `it is larger than ${MAX_JSON_BYTES / 1024} KB` };
      try {
        return { text: fs.readFileSync(found.file, "utf8") };
      } catch (error) {
        return { fault: errorReason(error as NodeJS.ErrnoException) };
      }
    },
    moduleFault(relative) {
      const found = find(relative);
      return !found ? "there is no such file" : "fault" in found ? found.fault : null;
    },
  };
  return pluginMods(folder, name).map((mod) => ({ ...mod, installPath }));
}

// Codex and Claude reject parent components before normalization, even if the resulting path would stay inside.
function isDotRelativeConfigPath(value: string): boolean {
  const relative = value.startsWith("./") ? value.slice(2) : "";
  const windows = process.platform === "win32";
  return relative !== "" && !relative.includes("\0") && !path.isAbsolute(relative) && !(windows && /^[A-Za-z]:/.test(relative))
    && !relative.split(windows ? /[\\/]/ : "/").includes("..");
}

function inspectPluginDirectory(
  agent: NativePluginAgent,
  installPath: string,
  warnings: string[],
  // modsFor asks for the plugin's Claude Code mods, naming the plugin when its manifest does not.
  options: {
    preloadedManifest?: ManifestReading;
    initialUnopened?: Array<{ folder: string; error: NodeJS.ErrnoException }>;
    modsFor?: string;
    stateOnly?: boolean;
  } = {},
): { mods?: NativeMod[]; manifest: Record<string, unknown> | null; parts: NativePluginParts; unopenedFolders: NativePluginUnopenedFolder[]; realRoot?: string; manifestStatus?: ManifestStatus; manifestFile?: string; grokConvention?: string | null } {
  const unseen = (problem: string) => (options.modsFor === undefined ? {} : { mods: [unseenCopy(options.modsFor, installPath, problem)] });
  const rootProbe = probeLstat(installPath);
  if (!rootProbe.ok) {
    if (rootProbe.gone) {
      warnings.push("Plugin folder is missing on disk");
      return { manifest: options.preloadedManifest?.manifest ?? null, parts: EMPTY_PARTS(), unopenedFolders: [] };
    }
    const code = errorCode(rootProbe.error);
    warnings.push(unopenedWarningText(".", rootProbe.error, installPath));
    return { ...unseen(errorReason(rootProbe.error)), manifest: options.preloadedManifest?.manifest ?? null, parts: EMPTY_PARTS(), unopenedFolders: [{ folder: ".", path: installPath, code }] };
  }
  const realRoot = safeRealPath(installPath);
  if (!realRoot) {
    warnings.push("Skipped plugin folder outside allowed boundary");
    return { ...unseen("it cannot be followed to a folder"), manifest: options.preloadedManifest?.manifest ?? null, parts: EMPTY_PARTS(), unopenedFolders: [] };
  }

  const tracker = createUnopenedTracker(installPath, realRoot);
  for (const item of options.initialUnopened ?? []) tracker.record(item.folder, item.error);

  // Stop at a closed or unlistable plugin root so child lookups inside it do not emit partial parts or extra errors.
  const rootClosed = closedBy(installPath);
  if (rootClosed && rootClosed.code !== "ELOOP") {
    tracker.record(installPath, rootClosed);
  }
  if (tracker.has(installPath)) {
    const finalized = tracker.finalize();
    for (const item of finalized) warnings.push(item.warning);
    return {
      ...unseen(rootClosed ? errorReason(rootClosed) : "read error"),
      manifest: options.preloadedManifest?.manifest ?? null,
      parts: EMPTY_PARTS(),
      unopenedFolders: finalized.map(({ folder, path: at, code }) => ({ folder, path: at, code })),
      realRoot,
      manifestStatus: "unknown",
    };
  }

  const reading: ManifestReading = options.preloadedManifest ?? (agent === "codex"
    ? inspectCodexManifest(installPath, realRoot, warnings, tracker.record)
    : inspectManifestAt(installPath, realRoot, warnings, tracker.record,
      agent === "antigravity" ? ANTIGRAVITY_MANIFEST_ORDER : agent === "grok" ? GROK_MANIFEST_ORDER : MANIFEST_ORDER));
  const { manifest, status } = reading;
  const mods = options.modsFor === undefined ? [] : claudeMods(installPath, realRoot, options.modsFor);
  const declared = mods.filter((mod) => !mod.unknown).length;
  const grokConvention = agent === "grok" && !manifest && status === "checked"
    ? grokConventionName(realRoot, path.basename(installPath)) : null;
  const parts = options.stateOnly ? EMPTY_PARTS() : inspectPluginParts(installPath, realRoot, agent, reading, warnings, tracker, declared, grokConvention);

  const finalized = tracker.finalize();
  for (const item of finalized) warnings.push(item.warning);
  return {
    ...(mods.length > 0 ? { mods } : {}),
    manifest,
    parts,
    realRoot,
    ...(status && { manifestStatus: status }),
    manifestFile: reading.decidingFile,
    grokConvention,
    unopenedFolders: finalized.map(({ folder, path: at, code }) => ({ folder, path: at, code })),
  };
}

const MONITORED_CONFIGS = new Set([".mcp.json", "mcp_config.json", "codex-mcp.json", "hooks/hooks.json", "hooks.json", ".lsp.json"]);

function inspectPluginParts(
  installPath: string,
  realRoot: string,
  agent: NativePluginAgent,
  { manifest, status, relativePath, codexHooks }: ManifestReading,
  warnings: string[],
  tracker: ReturnType<typeof createUnopenedTracker>,
  declaredMods: number,
  grokConvention: string | null | undefined,
): NativePluginParts {
  const parts = EMPTY_PARTS();
  // A hook or language-server declaration can select a server filename and vice versa. Collect paths at selection
  // time, then diagnose each entry once, even if another component already tried to read it.
  const watched = new Set<string>();
  const configLabel = (entry: string) => {
    const normalized = path.normalize(entry).split(path.sep).join("/");
    // Codex joins the non-empty, non-dot components. A valid override need not name a monitored file.
    return agent === "codex" ? normalized.replace(/\/$/, "") : normalized;
  };
  const watch = (entry: string) => {
    if (agent === "codex" && status !== "checked") return;
    const rel = configLabel(entry);
    const key = rel.toLowerCase();
    if (!MONITORED_CONFIGS.has(key) || watched.has(key)) return;
    if (key === "hooks/hooks.json" && !hooksDirInside) return;
    if (rel !== key) {
      // Case sensitivity can vary by directory. Compare the entries, not the targets of two different links.
      if (key === "hooks/hooks.json" && !rel.startsWith("hooks/")) {
        const parent = safeLstat(hooksDir);
        if (!parent || !sameEntry(parent, safeLstat(path.join(installPath, path.dirname(rel))))) return;
      }
      const canonical = safeLstat(path.join(installPath, key));
      if (!canonical || !sameEntry(canonical, safeLstat(path.join(installPath, rel)))) return;
    }
    watched.add(key);
  };
  const probes = new Map<string, LstatProbe>();
  const probeConfig = (file: string) => {
    const probe = probeLstat(file);
    probes.set(file, probe);
    return probe;
  };
  const recordConfigError = (rel: string, { folder, error }: Extract<PluginPathResolution, { status: "closed" }>) => {
    // An overlong link target is diagnosed below, not as an unreadable parent that hides other folder errors.
    if (error.code === "ENAMETOOLONG" && MONITORED_CONFIGS.has(configLabel(rel).toLowerCase())) return;
    tracker.record(folder, error);
  };
  const readPluginJson = (file: string, rel: string, seen?: Set<string>, parse?: (text: string) => string): Record<string, unknown> | null => {
    const resolved = resolveWithinPlugin(file, installPath, realRoot);
    if (resolved.status === "closed") {
      recordConfigError(rel, resolved);
      return null;
    }
    if (resolved.status === "gone") return null;
    if (resolved.status === "outside") {
      const stat = safeLstat(file);
      warnings.push(stat?.isSymbolicLink() ? `Skipped symlink outside boundary: ${rel}` : `Skipped path outside boundary: ${rel}`);
      return null;
    }
    seen?.add(normalizeKeyPath(resolved.realPath));
    return safeReadJson(file, realRoot, warnings, rel, undefined, parse);
  };

  const collectMarkdownParts = (folders: readonly string[], partKind: "agent" | "command"): string[] => {
    const names = new Set<string>();
    for (const folder of folders) {
      const dir = path.join(installPath, folder);
      if (!probeLstat(dir).ok) continue;
      const dirResolved = resolveWithinPlugin(dir, installPath, realRoot);
      if (dirResolved.status === "outside") {
        warnings.push(`Skipped ${folder}/ symlink outside plugin root`);
        continue;
      }
      if (dirResolved.status === "closed") {
        tracker.record(dirResolved.folder, dirResolved.error);
        continue;
      }
      if (dirResolved.status !== "inside") continue;
      const entries = readPluginDir(dir, tracker.record);
      if (!entries) continue;
      for (const entry of entries) {
        if (entry.name.startsWith(".") || !entry.name.toLowerCase().endsWith(".md")) continue;
        const file = path.join(dir, entry.name);
        const fileResolved = resolveWithinPlugin(file, installPath, realRoot);
        if (fileResolved.status === "outside") {
          warnings.push(`Skipped ${partKind} symlink outside plugin root: ${entry.name}`);
          continue;
        }
        if (fileResolved.status === "closed") {
          tracker.record(fileResolved.folder, fileResolved.error);
          continue;
        }
        if (fileResolved.status !== "inside") continue;
        names.add(entry.name.replace(/\.md$/i, ""));
      }
    }
    return [...names].sort((a, b) => a.localeCompare(b));
  };

  const skillSet = new Set<string>();
  const declaredSkills = typeof manifest?.skills === "string"
    ? [manifest.skills]
    : Array.isArray(manifest?.skills)
      ? manifest.skills.filter((item): item is string => typeof item === "string")
      : [];
  const skillDirs: string[] = [];
  const seenSkillDirs = new Set<string>();
  const addSkillDir = (dir: string, realPath: string) => {
    const key = normalizeKeyPath(realPath);
    if (seenSkillDirs.has(key)) return;
    seenSkillDirs.add(key);
    skillDirs.push(dir);
  };
  const defaultSkills = path.join(installPath, "skills");
  if (probeLstat(defaultSkills).ok) {
    const resolved = resolveWithinPlugin(defaultSkills, installPath, realRoot);
    if (resolved.status === "inside") addSkillDir(defaultSkills, resolved.realPath);
    else if (resolved.status === "closed") tracker.record(resolved.folder, resolved.error);
    else if (resolved.status === "outside") warnings.push("Skipped symlinked skills folder outside plugin root");
  }
  for (const entry of declaredSkills) {
    const resolved = resolveManifestSubpath(installPath, entry, realRoot);
    if (resolved.status === "inside") {
      addSkillDir(resolved.full, resolved.realPath);
    } else if (resolved.status === "closed") {
      tracker.record(resolved.folder, resolved.error);
    } else {
      warnings.push(`Skipped unsafe skill path in manifest: ${entry}`);
    }
  }
  for (const dir of skillDirs) {
    const directSkill = path.join(dir, "SKILL.md");
    const directProbe = probeLstat(directSkill);
    if (!directProbe.ok && !directProbe.gone) {
      tracker.record(dir, directProbe.error);
      continue;
    }
    if (directProbe.ok) {
      const resolved = resolveWithinPlugin(directSkill, installPath, realRoot);
      if (resolved.status === "inside") {
        skillSet.add(path.basename(dir));
        continue;
      }
      if (resolved.status === "closed") {
        tracker.record(resolved.folder, resolved.error);
        continue;
      }
    }
    const entries = readPluginDir(dir, tracker.record);
    if (!entries) continue;
    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue;
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
      const skillDir = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) {
        const resolved = resolveWithinPlugin(skillDir, installPath, realRoot);
        if (resolved.status === "outside") {
          warnings.push(`Skipped skill symlink outside plugin root: ${entry.name}`);
          continue;
        }
        if (resolved.status === "closed") {
          tracker.record(resolved.folder, resolved.error);
          continue;
        }
        if (resolved.status === "gone") continue;
      }
      const skillMd = path.join(skillDir, "SKILL.md");
      const mdProbe = probeLstat(skillMd);
      if (!mdProbe.ok) {
        if (!mdProbe.gone) tracker.record(skillDir, mdProbe.error);
        continue;
      }
      const mdResolved = resolveWithinPlugin(skillMd, installPath, realRoot);
      if (mdResolved.status === "inside") {
        skillSet.add(entry.name);
      } else if (mdResolved.status === "closed") {
        tracker.record(mdResolved.folder, mdResolved.error);
      }
    }
  }
  const rootSkill = path.join(installPath, "SKILL.md");
  if (skillSet.size === 0 && probeLstat(rootSkill).ok) {
    const resolved = resolveWithinPlugin(rootSkill, installPath, realRoot);
    if (resolved.status === "inside") {
      const fallbackName = safeString(manifest?.name, 100) ?? path.basename(installPath);
      skillSet.add(fallbackName);
    } else if (resolved.status === "closed") {
      tracker.record(resolved.folder, resolved.error);
    }
  }
  parts.skills = [...skillSet].sort((a, b) => a.localeCompare(b));

  parts.agents = collectMarkdownParts(["agents", "agent"], "agent");
  parts.commands = collectMarkdownParts(["commands"], "command");

  const hookEvents = new Set<string>();
  let hookCount = 0;
  let listsModules = false;
  const countHooksFile = (parsed: Record<string, unknown>) => {
    listsModules ||= Object.hasOwn(parsed, "modules");
    return countHooksObject(parsed, hookEvents);
  };
  const seenHookFiles = new Set<string>();
  const hooksDir = path.join(installPath, "hooks");
  let hooksDirInside = false;
  if (probeLstat(hooksDir).ok) {
    const hooksDirResolved = resolveWithinPlugin(hooksDir, installPath, realRoot);
    if (hooksDirResolved.status === "outside") {
      warnings.push("Skipped hooks/ symlink outside plugin root");
    } else if (hooksDirResolved.status === "closed") {
      tracker.record(hooksDirResolved.folder, hooksDirResolved.error);
    } else if (hooksDirResolved.status === "inside") {
      hooksDirInside = true;
      const hooksJsonFile = path.join(hooksDir, "hooks.json");
      const hooksJsonProbe = probeConfig(hooksJsonFile);
      if (!hooksJsonProbe.ok) {
        if (!hooksJsonProbe.gone) tracker.record(hooksDir, hooksJsonProbe.error);
      } else {
        const parsed = readPluginJson(hooksJsonFile, "hooks/hooks.json", seenHookFiles);
        if (parsed) hookCount += countHooksFile(parsed);
      }
    }
  }
  const rootHooksJson = path.join(installPath, "hooks.json");
  if (probeConfig(rootHooksJson).ok) {
    const parsed = readPluginJson(rootHooksJson, "hooks.json", seenHookFiles);
    if (parsed) hookCount += countHooksFile(parsed);
  }
  if (manifest?.hooks) {
    if (isRecord(manifest.hooks)) {
      hookCount += countHooksObject(manifest.hooks, hookEvents);
    } else if (typeof manifest.hooks === "string" && !manifest.hooks.includes("\0")) {
      const resolved = resolveManifestSubpath(installPath, manifest.hooks, realRoot);
      if (resolved.status === "closed") {
        recordConfigError(manifest.hooks, resolved);
      } else if (resolved.status === "inside") {
        // Deduplicate by resolved path rather than filename suffix so custom-hooks/hooks.json is still read.
        const key = normalizeKeyPath(resolved.realPath);
        if (!seenHookFiles.has(key)) {
          seenHookFiles.add(key);
          const parsed = safeReadJson(resolved.realPath, realRoot, warnings, manifest.hooks);
          if (parsed) hookCount += countHooksFile(parsed);
        }
      }
    }
  }
  // Script files beside a mod are its module and what that imports, not hooks of their own.
  if (hookCount === 0 && declaredMods === 0 && !listsModules && hooksDirInside && !tracker.has(hooksDir)) {
    const entries = readPluginDir(hooksDir, tracker.record);
    if (entries) {
      const scriptFiles = entries.filter(
        (entry) => !entry.name.startsWith(".") && entry.name !== "hooks.json" && (entry.isFile() || entry.isSymbolicLink()),
      );
      if (scriptFiles.length > 0) hookCount = scriptFiles.length;
    }
  }
  parts.hooks = { count: hookCount, events: [...hookEvents].sort((a, b) => a.localeCompare(b)) };

  // Extract MCP server names ONLY — never env values, headers, args, commands, or URLs.
  const mcpNames = new Set<string>();
  const seenMcpFiles = new Set<string>();
  const readDefaultMcp = (rel: string, parse?: (text: string) => string) => {
    const file = path.join(installPath, rel);
    watch(rel);
    if (probeConfig(file).ok) collectMcpNames(readPluginJson(file, rel, seenMcpFiles, parse), mcpNames);
  };
  const readDeclaredMcp = (declaration: unknown) => {
    if (isRecord(declaration)) {
      collectMcpNames(declaration, mcpNames);
    } else if (typeof declaration === "string") {
      watch(declaration);
      const resolved = resolveManifestSubpath(installPath, declaration, realRoot, "native");
      if (resolved.status === "closed") {
        recordConfigError(declaration, resolved);
      } else if (resolved.status === "inside") {
        const key = normalizeKeyPath(resolved.realPath);
        if (seenMcpFiles.has(key)) return;
        seenMcpFiles.add(key);
        collectMcpNames(safeReadJson(resolved.realPath, realRoot, warnings, declaration), mcpNames);
      }
    }
  };

  const acceptedAntigravity = agent === "antigravity" && manifest !== null && status === "checked" && !antigravityManifestFault(manifest);
  const portableSchema = manifest && (agent === "codex" || acceptedAntigravity) ? agentPluginMcpSchema(manifest) : null;
  if (acceptedAntigravity) watch("hooks.json");
  if (agent === "codex" && manifest && status === "checked") {
    // Portable plugins must opt into hooks via the OpenAI extension; only legacy plugins have a default file.
    const paths = Array.isArray(codexHooks) ? codexHooks : [codexHooks];
    const declaredHooks = paths.every((item) => typeof item === "string") ? paths.filter(isDotRelativeConfigPath) : [];
    if (declaredHooks.length) declaredHooks.forEach(watch);
    else if (!portableSchema && (!paths.length || !paths.every(isValidCodexHooksFile))) watch("hooks/hooks.json");
  }
  if (portableSchema) {
    // agy validates the declared format even when its session feature flag would select the legacy one. Packdeck cannot
    // see that flag, so follow the validator rather than combining files that do not load together.
    const file = path.join(installPath, AGENT_PLUGIN_MCP_FILE);
    if (probeLstat(file).ok) {
      const exact = agent === "codex";
      // Codex checks the link itself, whereas agy checks what it points to. A broken link needs a warning either way.
      const target = exact ? { status: "inside" as const, realPath: file } : resolveWithinPlugin(file, installPath, realRoot);
      if (target.status === "gone" || (target.status === "inside" && !safeLstat(target.realPath)?.isFile())) {
        warnings.push(`Skipped ${AGENT_PLUGIN_MCP_FILE}: it is not a regular file`);
      } else {
        const parsed = readPluginJson(file, AGENT_PLUGIN_MCP_FILE, undefined, acceptedAntigravity ? (text) => antigravityJson(text, false) : undefined);
        const fits = parsed && isRecord(parsed.mcpServers)
          && (parsed.$schema === portableSchema || (!exact && parsed.$schema === undefined))
          && (!exact || Object.keys(parsed).every((key) => key === "$schema" || key === "mcpServers"));
        if (fits) collectMcpNames(parsed, mcpNames);
        else if (parsed) warnings.push(`Skipped ${AGENT_PLUGIN_MCP_FILE}: it does not fit ${portableSchema}`);
      }
    }
  } else if (acceptedAntigravity) {
    readDefaultMcp("mcp_config.json", antigravityJson);
  } else if (agent === "codex" && manifest) {
    // An invalid legacy declaration falls back to .mcp.json; a valid path overrides it even if the file is missing.
    const declared = manifest.mcpServers;
    if (isRecord(declared) || (typeof declared === "string" && isDotRelativeConfigPath(declared))) readDeclaredMcp(declared);
    else readDefaultMcp(".mcp.json");
  } else if (agent === "grok" && status === "checked" && (manifest ? validGrokManifest(manifest) : grokConvention)) {
    for (const [entry, fallback] of [[manifest?.hooks, "hooks/hooks.json"], [manifest?.lspServers, ".lsp.json"]] as const) {
      if (entry == null) watch(fallback);
      else if (typeof entry === "string") watch(entry);
    }
    // Grok replaces the default for a path, but merges it with inline servers.
    if (typeof manifest?.mcpServers !== "string") readDefaultMcp(".mcp.json");
    readDeclaredMcp(manifest?.mcpServers);
  } else if (agent === "claude") {
    if (status !== "rejected" || relativePath !== ".claude-plugin/plugin.json") {
      readDefaultMcp(".mcp.json");
      watch("hooks/hooks.json");
      watch(".lsp.json");
    }
    if (relativePath === ".claude-plugin/plugin.json" && status === "checked" && manifest) {
      for (const field of [manifest.hooks, manifest.lspServers]) {
        for (const entry of Array.isArray(field) ? field : [field]) {
          if (typeof entry === "string" && isDotRelativeConfigPath(entry)) watch(entry);
        }
      }
    }
    // A root plugin.json can supply display metadata, but Claude only loads declarations from its own manifest.
    if (relativePath !== "plugin.json") {
      const declared = manifest?.mcpServers;
      for (const entry of Array.isArray(declared) ? declared : [declared]) {
        // Bundles and URLs aren't local JSON declarations and may require execution or a download to inspect.
        if (typeof entry !== "string" || (entry.endsWith(".json") && isDotRelativeConfigPath(entry)
          && (process.platform === "win32" || !entry.includes("\\")))) readDeclaredMcp(entry);
      }
    }
  }
  parts.mcpServers = [...mcpNames].sort((a, b) => a.localeCompare(b));

  const other: Array<{ kind: string; count: number }> = [];
  for (const [dirName, kind] of [
    ["rules", "rules"],
    ["output-styles", "output-styles"],
    ["themes", "themes"],
    ["workflows", "workflows"],
    ["monitors", "monitors"],
  ] as const) {
    const dir = path.join(installPath, dirName);
    if (!probeLstat(dir).ok) continue;
    const dirResolved = resolveWithinPlugin(dir, installPath, realRoot);
    if (dirResolved.status === "closed") {
      tracker.record(dirResolved.folder, dirResolved.error);
      continue;
    }
    if (dirResolved.status !== "inside") continue;
    const entries = readPluginDir(dir, tracker.record);
    if (!entries) continue;
    const count = entries.filter((entry) => !entry.name.startsWith(".")).length;
    if (count > 0) other.push({ kind, count });
  }
  const lspFile = path.join(installPath, ".lsp.json");
  if (probeConfig(lspFile).ok) {
    const parsed = readPluginJson(lspFile, ".lsp.json");
    const lspNames = new Set<string>();
    if (parsed) collectMcpNames(parsed, lspNames);
    if (lspNames.size > 0) other.push({ kind: "lsp-servers", count: lspNames.size });
  }
  for (const rel of watched) {
    const file = path.join(installPath, rel);
    const scanned = probes.get(file);
    const entry = scanned ?? probeLstat(file);
    if (!entry.ok || entry.stat.isFile()) continue;
    if (!entry.stat.isSymbolicLink()) {
      warnings.push(`Could not read ${rel} (not a regular file)`);
      continue;
    }
    const target = resolveWithinPlugin(file, installPath, realRoot);
    if (target.status === "gone" || (target.status === "closed" && target.error.code === "ENAMETOOLONG")) {
      warnings.push(`Could not read ${rel} (${settingsReadReason(target.status === "gone" ? target : target.error)})`);
    } else if (target.status === "inside" && !safeLstat(target.realPath)?.isFile()) {
      warnings.push(`Could not read ${rel} (target is not a regular file)`);
    } else if (target.status === "outside" && !scanned) {
      warnings.push(`Skipped symlink outside boundary: ${rel}`);
    }
  }
  if (declaredMods > 0) other.push({ kind: "mod", count: declaredMods });
  parts.other = other.sort((a, b) => a.kind.localeCompare(b.kind));

  return parts;
}

function packMatchesPluginId(pack: PackRecord, pluginId: string): boolean {
  const { name } = parsePluginRef(pluginId);
  return pack.installedPluginNames.includes(name) || pack.id === name || pack.id.endsWith(`/${name}`);
}

export function computePluginProfileOverlaps(
  plugin: Pick<NativePluginRecord, "agent" | "pluginId" | "name" | "parts" | "origin">,
  profiles: Profile[],
  packs: PackRecord[],
  takeovers: StateFile["takeovers"],
): { overlaps: NativePluginOverlap[]; packdeckTakeover: boolean; packdeckPackId?: string } {
  const overlaps: NativePluginOverlap[] = [];
  const seen = new Set<string>();
  const add = (entry: NativePluginOverlap) => {
    const key = `${entry.profile}\0${entry.kind}\0${entry.name.toLowerCase()}\0${entry.packId ?? ""}`;
    if (seen.has(key)) return;
    seen.add(key);
    overlaps.push(entry);
  };

  const packsById = new Map(packs.map((pack) => [pack.id, pack]));
  const takeover = takeovers.find((item) => item.agent === plugin.agent && item.pluginId === plugin.pluginId);
  const pluginSkillSet = new Map(plugin.parts.skills.map((s) => [s.toLowerCase(), s]));
  const pluginAgentSet = new Map(plugin.parts.agents.map((a) => [a.toLowerCase(), a]));

  for (const profile of profiles) {
    if (takeover) {
      const hasTakeoverPack = profile.members.some((m) => m.packId === takeover.packId);
      if (hasTakeoverPack) {
        add({ profile: profile.name, profileOn: profile.on, kind: "takeover", name: plugin.pluginId, packId: takeover.packId });
      }
    }
    if (plugin.origin === "packdeck-generated") continue;
    for (const member of profile.members) {
      const pack = packsById.get(member.packId);
      if (pack && !pack.id.startsWith("installed:") && packMatchesPluginId(pack, plugin.pluginId)) {
        add({ profile: profile.name, profileOn: profile.on, kind: "plugin-id", name: plugin.name, packId: pack.id });
      }
      if (!member.kind || member.kind === "skill") {
        if (member.skillName) {
          const hit = pluginSkillSet.get(member.skillName.toLowerCase());
          if (hit) add({ profile: profile.name, profileOn: profile.on, kind: "skill", name: hit, packId: member.packId });
        } else if (pack) {
          for (const skill of pack.skills) {
            const hit = pluginSkillSet.get(skill.name.toLowerCase());
            if (hit) add({ profile: profile.name, profileOn: profile.on, kind: "skill", name: hit, packId: member.packId });
          }
        }
      } else if (member.kind === "agent" && member.memberName) {
        const hit = pluginAgentSet.get(member.memberName.toLowerCase());
        if (hit) add({ profile: profile.name, profileOn: profile.on, kind: "agent", name: hit, packId: member.packId });
      }
    }
  }

  overlaps.sort((a, b) =>
    a.profile.localeCompare(b.profile)
    || a.kind.localeCompare(b.kind)
    || a.name.localeCompare(b.name)
    || (a.packId ?? "").localeCompare(b.packId ?? ""),
  );

  return {
    overlaps,
    packdeckTakeover: Boolean(takeover),
    ...(takeover ? { packdeckPackId: takeover.packId } : {}),
  };
}

function scanClaudePlugins(
  claudeHome: string,
  userHome: string,
  scan: PluginDiscovery,
  closedFolder?: ClosedModFolder,
): Omit<NativePluginRecord, "overlaps" | "packdeckTakeover" | "packdeckPackId">[] {
  const results: Omit<NativePluginRecord, "overlaps" | "packdeckTakeover" | "packdeckPackId">[] = [];
  const globalWarnings = scan.warnings;
  // What kept plugins from being listed kept their mods from being seen.
  const unlisted = (from: number) => {
    const lines = globalWarnings.slice(from).filter((line) => !scan.unseenMods?.includes(line));
    if (lines.length > 0) (scan.unseenMods ??= []).push(...lines);
  };
  const before = globalWarnings.length;
  const folders = discoveryFolders("claude", claudeHome, scan, closedFolder);
  if (!folders) {
    unlisted(before);
    return results;
  }

  const settingsBoundary = userHome ? [claudeHome, userHome] : [claudeHome];
  const settingsFile = path.join(claudeHome, "settings.json");
  const { value: settingsJson, unread: settingsUnread } = readAgentSettings("claude", scan, (warnings) => {
    const parsed = safeReadJson(settingsFile, settingsBoundary, warnings, "settings.json", "agent-settings");
    if (parsed && parsed.enabledPlugins !== undefined && !isRecord(parsed.enabledPlugins)) {
      warnings.push("settings.json has an unrecognized enabledPlugins field");
    }
    return parsed;
  });
  const enabledMap = isRecord(settingsJson?.enabledPlugins) ? settingsJson.enabledPlugins : {};
  const afterSettings = globalWarnings.length;
  const unreadSettingsDetail = settingsJson ? "Could not read settings.json enabledPlugins" : "Could not read settings.json";
  const extraMarketplaces = isRecord(settingsJson?.extraKnownMarketplaces) ? settingsJson.extraKnownMarketplaces : {};
  const hasPackdeckMarketplace = Object.hasOwn(extraMarketplaces, "packdeck");

  const pluginsDir = path.join(claudeHome, "plugins");
  const installedFile = path.join(pluginsDir, "installed_plugins.json");
  const installedPresent = folders.hasChild(installedFile, settingsBoundary, "skipped plugins symlink outside boundary");
  const { value: installedJson, unread: installedReadUnread } = installedPresent
    ? readAgentSettings("claude", scan, (warnings) =>
      safeReadJson(installedFile, settingsBoundary, warnings, "plugins/installed_plugins.json", "agent-settings"))
    : { value: null, unread: false };
  let installedUnread = folders.blocked.has(pluginsDir) || installedReadUnread;

  const catalogEntries = new Map<string, NativePluginScopeEntry[]>();
  if (installedJson) {
    const rawPlugins = isRecord(installedJson.plugins) ? installedJson.plugins : installedJson.version === 1 ? installedJson : null;
    if (rawPlugins) {
      for (const [id, raw] of Object.entries(rawPlugins)) {
        if (id === "version") continue;
        const list = Array.isArray(raw) ? raw : isRecord(raw) ? [raw] : [];
        const scopes: NativePluginScopeEntry[] = [];
        for (const entry of list) {
          if (!isRecord(entry)) continue;
          const installPath = safeString(entry.installPath, 1000);
          if (!installPath) continue;
          scopes.push({
            scope: safeString(entry.scope, 40) ?? "user",
            installPath,
            ...(safeString(entry.version, 64) ? { version: safeString(entry.version, 64) } : {}),
            ...(safeString(entry.projectPath, 1000) ? { projectPath: safeString(entry.projectPath, 1000) } : {}),
          });
        }
        if (scopes.length > 0) catalogEntries.set(id, scopes);
      }
    } else if (installedJson.plugins !== undefined) {
      installedUnread = true;
      scan.incomplete = true;
      globalWarnings.push("Claude Code: plugins/installed_plugins.json has an unrecognized plugins field");
    }
  }

  const remainingIds = new Set([...Object.keys(enabledMap), ...catalogEntries.keys()]);
  // A settings-only ID can supply a local plugin's state without implying a catalog install.
  const skillsDir = path.join(claudeHome, "skills");
  const unseenSkill = (words: string) => {
    const line = `Claude Code: ${words}, so Packdeck cannot tell whether it holds a mod`;
    globalWarnings.push(line);
    (scan.unseenMods ??= []).push(line);
    return line;
  };
  // Where no manifest could be seen, nothing says the folder is a plugin.
  const closedSkill = (name: string) => {
    const warning = unseenSkill(`skills/${name} cannot be looked into for a plugin manifest`);
    const closed = outermostClosed(path.join(skillsDir, name, ".claude-plugin"));
    if (closed) closedFolder?.(closed, warning);
  };
  // A plugin behind a link that leaves its folder is not read. Only that its manifest is there is looked at.
  const passedOver = (name: string) => {
    const manifest = probeLstat(path.join(skillsDir, name, ".claude-plugin", "plugin.json"));
    if (manifest.ok) unseenSkill(`skills/${name} is a plugin reached through a link that leaves its folder`);
    else if (!manifest.gone) closedSkill(name);
  };
  const searched = folders.inside(skillsDir, [claudeHome]);
  const entries = searched ? readPluginDir(skillsDir, folders.record) ?? [] : [];
  if (!searched && !folders.blocked.has(skillsDir)) {
    try {
      for (const name of fs.readdirSync(skillsDir).sort()) passedOver(name);
    } catch (error) {
      folders.record(skillsDir, error as NodeJS.ErrnoException);
    }
  }
  // Taken before the skills add warnings of their own.
  if (folders.blocked.size > 0 || installedUnread) unlisted(afterSettings);
  for (const entry of entries) {
    if (entry.name.startsWith(".") || (!entry.isDirectory() && !entry.isSymbolicLink())) continue;
    const folder = path.join(skillsDir, entry.name);
    if (entry.isSymbolicLink() && !insideBoundary(folder, skillsDir)) {
      globalWarnings.push(`Claude Code: skipped skills/${entry.name} symlink outside skills folder`);
      passedOver(entry.name);
      continue;
    }
    // A folder with its own SKILL.md is listed as a skill; it is also listed here when it holds a mod.
    const directSkillProbe = probeLstat(path.join(folder, "SKILL.md"));
    const isSkill = directSkillProbe.ok || !directSkillProbe.gone;
    const manifestDir = path.join(folder, ".claude-plugin");
    const manifestFile = path.join(manifestDir, "plugin.json");
    const manifestProbe = probeLstat(manifestFile);
    if (!manifestProbe.ok && manifestProbe.gone) continue;
    if (isSkill && !manifestProbe.ok) {
      closedSkill(entry.name);
      continue;
    }
    const folderReal = safeRealPath(folder);
    if (!folderReal) continue;
    const warnings: string[] = [];
    const reading: ManifestReading = { manifest: null, status: "unknown", relativePath: ".claude-plugin/plugin.json" };
    const initialUnopened: Array<{ folder: string; error: NodeJS.ErrnoException }> = [];
    if (manifestProbe.ok) {
      const fileResolved = resolveWithinPlugin(manifestFile, folder, folderReal);
      if (fileResolved.status === "closed") {
        initialUnopened.push({ folder: fileResolved.folder, error: fileResolved.error });
      } else if (fileResolved.status === "inside" || fileResolved.status === "outside") {
        const label = `skills/${entry.name}/${reading.relativePath}`;
        const boundary = fileResolved.status === "inside" ? folderReal : skillsDir;
        const text = safeReadText(manifestFile, boundary, MAX_JSON_BYTES, warnings, label);
        if (text !== null) {
          reading.manifest = parseJsonRecord(text, warnings, label);
          reading.status = reading.manifest ? "checked" : "rejected";
        }
      }
    } else {
      const dirResolved = resolveWithinPlugin(manifestDir, folder, folderReal);
      if (dirResolved.status === "inside") {
        initialUnopened.push({ folder: manifestDir, error: manifestProbe.error });
      } else if (dirResolved.status === "closed") {
        initialUnopened.push({ folder: dirResolved.folder, error: dirResolved.error });
      } else {
        continue;
      }
    }
    const { manifest } = reading;
    const manifestName = typeof manifest?.name === "string" ? manifest.name.trim() : "";
    const pluginId = `${manifestName || entry.name}@skills-dir`;
    if (catalogEntries.has(pluginId)) continue;
    const explicitSetting = Object.hasOwn(enabledMap, pluginId) ? enabledMap[pluginId] : undefined;
    let state: NativePluginState = "on";
    let stateDetail = "Enabled by presence in ~/.claude/skills";
    if (settingsUnread) {
      state = "unknown";
      stateDetail = unreadSettingsDetail;
    } else if (typeof explicitSetting === "boolean") {
      state = explicitSetting ? "on" : "off";
      stateDetail = explicitSetting ? "Enabled in settings.json enabledPlugins" : "Disabled in settings.json enabledPlugins";
    } else if (explicitSetting !== undefined) {
      warnings.push("Non-boolean value in settings.json enabledPlugins");
      state = "unknown";
      stateDetail = "Unrecognized enabledPlugins value";
    }
    const inspected = inspectPluginDirectory("claude", folder, warnings, { preloadedManifest: reading, initialUnopened, modsFor: entry.name });
    if (isSkill && !inspected.mods) continue;
    remainingIds.delete(pluginId);
    results.push({
      id: `claude:${pluginId}`,
      agent: "claude",
      agentLabel: AGENT_LABELS.claude,
      pluginId,
      name: safeString(manifestName, 100) ?? entry.name,
      marketplace: "skills-dir",
      ...(safeString(manifest?.version, 64) ? { version: safeString(manifest?.version, 64) } : {}),
      ...(safeString(manifest?.description, 240) ? { description: safeString(manifest?.description, 240) } : {}),
      origin: "third-party",
      state,
      stateDetail,
      source: "skills-dir",
      installPath: folder,
      scopes: [{ scope: "user", installPath: folder }],
      parts: inspected.parts,
      warnings,
      ...(inspected.unopenedFolders.length > 0 ? { unopenedFolders: inspected.unopenedFolders } : {}),
      ...(inspected.mods ? { mods: inspected.mods } : {}),
    });
  }

  const allowedInstallRoots = boundaryRoots([pluginsDir, ...settingsBoundary]);

  for (const pluginId of [...remainingIds].sort((a, b) => a.localeCompare(b))) {
    const warnings: string[] = [];
    const { name, marketplace } = parsePluginRef(pluginId);
    const scopes = catalogEntries.get(pluginId) ?? [];
    const primary = scopes.find((s) => s.scope === "user") ?? scopes[0] ?? null;
    const installPath = primary?.installPath ?? null;
    let manifest: Record<string, unknown> | null = null;
    let parts = EMPTY_PARTS();
    let unopenedFolders: NativePluginUnopenedFolder[] = [];
    const mods: NativeMod[] = [];
    if (installPath) {
      // Check allowed roots before reporting closed-folder errors so paths outside userHome are always refused.
      const resolvedInstall = resolveWithinRoots(installPath, allowedInstallRoots);
      if (resolvedInstall.status === "outside") {
        warnings.push("Skipped installPath outside user home directory");
        mods.push(unseenCopy(name, installPath, "it is outside your home folder, where Packdeck does not look"));
      } else if (resolvedInstall.status === "gone") {
        warnings.push("installPath recorded in installed_plugins.json does not exist on disk");
      } else if (resolvedInstall.status === "closed") {
        unopenedFolders = [{ folder: ".", path: installPath, code: errorCode(resolvedInstall.error) }];
        warnings.push(unopenedWarningText(".", resolvedInstall.error, installPath));
        mods.push(unseenCopy(name, installPath, errorReason(resolvedInstall.error)));
      } else {
        const inspected = inspectPluginDirectory("claude", installPath, warnings, { modsFor: name });
        manifest = inspected.manifest;
        parts = inspected.parts;
        unopenedFolders = inspected.unopenedFolders;
        mods.push(...inspected.mods ?? []);
      }
    } else if (Object.hasOwn(enabledMap, pluginId) && !installedUnread) {
      warnings.push("Listed in settings.json enabledPlugins without an installed_plugins.json entry");
    }
    // A project can hold another version than the one whose parts are listed, and its mod runs there.
    for (const other of new Set(scopes.map((scope) => scope.installPath))) {
      if (other === installPath) continue;
      const copy = resolveWithinRoots(other, allowedInstallRoots);
      if (copy.status === "inside") mods.push(...claudeMods(other, copy.realPath, name));
      else if (copy.status === "closed") mods.push(unseenCopy(name, other, errorReason(copy.error)));
      else if (copy.status === "outside") mods.push(unseenCopy(name, other, "it is outside your home folder, where Packdeck does not look"));
    }

    const explicitSetting = Object.hasOwn(enabledMap, pluginId) ? enabledMap[pluginId] : undefined;
    let state: NativePluginState = "unknown";
    let stateDetail = "Installed without an explicit enabledPlugins entry";
    if (settingsUnread) {
      stateDetail = unreadSettingsDetail;
    } else if (explicitSetting === true) {
      state = "on";
      stateDetail = "Enabled in settings.json enabledPlugins";
    } else if (explicitSetting === false) {
      state = "off";
      stateDetail = "Disabled in settings.json enabledPlugins";
    } else if (explicitSetting !== undefined) {
      warnings.push("Non-boolean value in settings.json enabledPlugins");
      stateDetail = "Unrecognized enabledPlugins value";
    } else if (manifest?.defaultEnabled === false) {
      state = "off";
      stateDetail = "Manifest defaultEnabled is false";
    }

    const origin: NativePluginOrigin =
      (marketplace === "packdeck" && isPluginSlug(name)) || (hasPackdeckMarketplace && marketplace === "packdeck")
        ? "packdeck-generated"
        : "third-party";

    results.push({
      id: `claude:${pluginId}`,
      agent: "claude",
      agentLabel: AGENT_LABELS.claude,
      pluginId,
      name: safeString(manifest?.name, 100) ?? name,
      ...(marketplace ? { marketplace } : {}),
      ...(primary?.version ?? safeString(manifest?.version, 64) ? { version: primary?.version ?? safeString(manifest?.version, 64) } : {}),
      ...(safeString(manifest?.description, 240) ? { description: safeString(manifest?.description, 240) } : {}),
      origin,
      state,
      stateDetail,
      source: installPath ? "installed_plugins.json" : "settings.json",
      installPath,
      ...(!installPath && installedUnread ? { installationUnknown: true as const } : {}),
      scopes,
      parts,
      warnings,
      ...(unopenedFolders.length > 0 ? { unopenedFolders } : {}),
      ...(mods.length > 0 ? { mods } : {}),
    });
  }

  return results;
}

function scanCodexPlugins(
  codexHome: string,
  userHome: string,
  state: StateFile,
  scan: PluginDiscovery,
  stateError?: string,
): Omit<NativePluginRecord, "overlaps" | "packdeckTakeover" | "packdeckPackId">[] {
  const results: Omit<NativePluginRecord, "overlaps" | "packdeckTakeover" | "packdeckPackId">[] = [];
  const folders = discoveryFolders("codex", codexHome, scan);
  if (!folders) return results;
  const globalWarnings = scan.warnings;

  const settingsBoundary = userHome ? [codexHome, userHome] : [codexHome];
  const configFile = path.join(codexHome, "config.toml");
  const { value: toml, unread: configUnread } = readAgentSettings("codex", scan, (warnings) =>
    safeReadText(configFile, settingsBoundary, MAX_TOML_BYTES, warnings, "config.toml", "agent-settings"));
  const configPlugins = toml ? parseTomlPluginTables(toml) : new Map<string, { enabled?: boolean }>();

  const ownedInstalls = new Set<string>();
  for (const journal of Object.values(state.files)) {
    for (const id of journal.codexInstalls ?? []) ownedInstalls.add(id);
  }

  const cachedMap = new Map<string, { marketplace?: string; pluginName: string; version?: string; installPath: string; versionsError?: NodeJS.ErrnoException }>();
  const pluginsDir = path.join(codexHome, "plugins");
  const cacheDir = path.join(pluginsDir, "cache");
  if (folders.hasChild(cacheDir, [codexHome], "skipped plugins symlink outside Codex home")) {
    if (folders.inside(cacheDir, [codexHome], "skipped plugins/cache symlink outside Codex home")) {
      for (const marketEntry of readPluginDir(cacheDir, folders.record) ?? []) {
        if (marketEntry.name.startsWith(".") || (!marketEntry.isDirectory() && !marketEntry.isSymbolicLink())) continue;
        const marketDir = path.join(cacheDir, marketEntry.name);
        if (!folders.inside(marketDir, [cacheDir], `skipped cache entry symlink outside cache: ${marketEntry.name}`)) continue;
        for (const pluginEntry of readPluginDir(marketDir, folders.record) ?? []) {
          if (pluginEntry.name.startsWith(".") || (!pluginEntry.isDirectory() && !pluginEntry.isSymbolicLink())) continue;
          const pluginDir = path.join(marketDir, pluginEntry.name);
          if (!insideBoundary(pluginDir, cacheDir)) {
            globalWarnings.push(`Codex: skipped plugin symlink outside cache: ${marketEntry.name}/${pluginEntry.name}`);
            continue;
          }
          // Codex stores cached plugins as plugins/cache/<marketplace>/<plugin>/<version>/
          const pluginId = `${pluginEntry.name}@${marketEntry.name}`;
          const pluginClosed = closedBy(pluginDir);
          if (pluginClosed && pluginClosed.code !== "ELOOP") {
            cachedMap.set(pluginId, { marketplace: marketEntry.name, pluginName: pluginEntry.name, installPath: pluginDir, versionsError: pluginClosed });
            continue;
          }
          const pluginReal = safeRealPath(pluginDir);
          const directManifestDirClosed = (dirName: string): boolean => {
            if (!pluginReal) return false;
            const dirPath = path.join(pluginDir, dirName);
            const probe = probeLstat(path.join(dirPath, "plugin.json"));
            if (probe.ok || probe.gone) return false;
            const resolved = resolveWithinPlugin(dirPath, pluginDir, pluginReal);
            return resolved.status === "inside" || resolved.status === "closed";
          };
          const directManifest =
            probeLstat(path.join(pluginDir, "plugin.json")).ok
            || probeLstat(path.join(pluginDir, ".codex-plugin", "plugin.json")).ok
            || probeLstat(path.join(pluginDir, ".claude-plugin", "plugin.json")).ok
            || probeLstat(path.join(pluginDir, ".cursor-plugin", "plugin.json")).ok
            || probeLstat(path.join(pluginDir, "SKILL.md")).ok
            || directManifestDirClosed(".codex-plugin")
            || directManifestDirClosed(".claude-plugin")
            || directManifestDirClosed(".cursor-plugin");
          if (directManifest) {
            cachedMap.set(pluginId, { marketplace: marketEntry.name, pluginName: pluginEntry.name, installPath: pluginDir });
            continue;
          }
          let versionsError: NodeJS.ErrnoException | undefined;
          let versionEntries: fs.Dirent[] = [];
          try {
            versionEntries = fs.readdirSync(pluginDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)).slice(0, MAX_DIR_ENTRIES);
          } catch (error) {
            const err = error as NodeJS.ErrnoException;
            if (!isGone(err) && err.code !== "ELOOP") versionsError = err;
          }
          const versions = versionEntries
            .filter((v) => !v.name.startsWith(".") && (v.isDirectory() || v.isSymbolicLink()))
            .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" }));
          if (versions.length === 0) {
            cachedMap.set(pluginId, { marketplace: marketEntry.name, pluginName: pluginEntry.name, installPath: pluginDir, ...(versionsError ? { versionsError } : {}) });
            continue;
          }
          const chosen = versions[versions.length - 1];
          const versionDir = path.join(pluginDir, chosen.name);
          if (!insideBoundary(versionDir, cacheDir)) {
            globalWarnings.push(`Codex: skipped version symlink outside cache: ${pluginId}/${chosen.name}`);
            continue;
          }
          cachedMap.set(pluginId, { marketplace: marketEntry.name, pluginName: pluginEntry.name, version: chosen.name, installPath: versionDir });
        }
      }
    }
  }

  const allIds = new Set<string>([...configPlugins.keys(), ...cachedMap.keys()]);
  for (const pluginId of [...allIds].sort((a, b) => a.localeCompare(b))) {
    const warnings: string[] = [];
    const configEntry = configPlugins.get(pluginId);
    const cached = cachedMap.get(pluginId);
    const { name, marketplace } = parsePluginRef(pluginId);
    let manifest: Record<string, unknown> | null = null;
    let parts = EMPTY_PARTS();
    let unopenedFolders: NativePluginUnopenedFolder[] = [];
    const installationUnknown = !cached && (folders.blocked.has(pluginsDir) || folders.blocked.has(cacheDir)
      || (marketplace && folders.blocked.has(path.join(cacheDir, marketplace))));
    if (cached) {
      const inspected = inspectPluginDirectory("codex", cached.installPath, warnings, {
        ...(cached.versionsError ? { initialUnopened: [{ folder: cached.installPath, error: cached.versionsError }] } : {}),
      });
      manifest = inspected.manifest;
      parts = inspected.parts;
      unopenedFolders = inspected.unopenedFolders;
    } else if (configEntry && !installationUnknown) {
      warnings.push("Configured in config.toml without a cached plugin folder");
    }

    let stateKind: NativePluginState = "unknown";
    let stateDetail = "Cached without an explicit config.toml entry";
    if (configUnread) {
      stateDetail = "Could not read config.toml";
    } else if (configEntry?.enabled === true) {
      stateKind = "on";
      stateDetail = "Enabled in config.toml";
    } else if (configEntry?.enabled === false) {
      stateKind = "off";
      stateDetail = "Disabled in config.toml";
    } else if (configEntry) {
      stateKind = "on";
      stateDetail = "Present in config.toml without enabled = false";
    }

    const origin: NativePluginOrigin =
      ownedInstalls.has(pluginId) || (marketplace === "packdeck" && isPluginSlug(name))
        ? "packdeck-generated"
        : stateError ? "unknown" : "third-party";

    results.push({
      id: `codex:${pluginId}`,
      agent: "codex",
      agentLabel: AGENT_LABELS.codex,
      pluginId,
      name: safeString(manifest?.name, 100) ?? cached?.pluginName ?? name,
      ...(marketplace ? { marketplace } : {}),
      ...(cached?.version ?? safeString(manifest?.version, 64) ? { version: cached?.version ?? safeString(manifest?.version, 64) } : {}),
      ...(safeString(manifest?.description, 240) ? { description: safeString(manifest?.description, 240) } : {}),
      origin,
      state: stateKind,
      stateDetail,
      source: cached ? "plugins/cache" : "config.toml",
      installPath: cached?.installPath ?? null,
      ...(installationUnknown ? { installationUnknown: true as const } : {}),
      scopes: cached ? [{ scope: "cache", installPath: cached.installPath, ...(cached.version ? { version: cached.version } : {}) }] : [],
      parts,
      warnings,
      ...(unopenedFolders.length > 0 ? { unopenedFolders } : {}),
    });
  }

  return results;
}

// xai-grok-agent/src/plugins/manifest.rs: a malformed manifest rejects the plugin, rather than falling
// back to its directory. Unknown fields and inline hook and server definitions are allowed.
function validGrokManifest(manifest: Record<string, unknown>): boolean {
  const optionalText = (v: unknown) => v == null || typeof v === "string";
  const strings = (v: unknown) => Array.isArray(v) && v.every((item) => typeof item === "string");
  const { name, author, keywords } = manifest;
  return typeof name === "string" && /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/.test(name)
    && [manifest.version, manifest.description, manifest.homepage, manifest.repository, manifest.license].every(optionalText)
    && (author == null || (isRecord(author) && [author.name, author.email, author.url].every(optionalText)))
    && (keywords === undefined || strings(keywords))
    && [manifest.skills, manifest.commands, manifest.agents].every((value) => optionalText(value) || strings(value));
}

// In discovery.rs a component directory is enough without a manifest, even if it contains no files.
function grokConventionName(root: string, folder: string): string | null | undefined {
  const name = folder.replace(/[^a-zA-Z0-9-]/gu, "-").toLowerCase().replace(/^-+|-+$/g, "");
  if (!name || name.length > 64) return null;
  let skipped = false;
  const has = (relative: string, directory: boolean) => {
    const resolved = resolveManifestSubpath(root, relative, root);
    if (resolved.status === "closed" || resolved.status === "outside") skipped = true;
    if (resolved.status !== "inside") return false;
    const stat = safeLstat(resolved.realPath);
    return directory ? stat?.isDirectory() : stat?.isFile();
  };
  const found = ["skills", "commands", "agents"].some((dir) => has(dir, true))
    || [".mcp.json", ".lsp.json", "hooks/hooks.json"].some((file) => has(file, false));
  return found ? name : skipped ? undefined : null;
}

// Before import, Grok consults the user's own Claude settings, even when Packdeck manages Claude elsewhere.
// marketplace.rs strips marketplace suffixes and any false entry for a name wins.
function grokClaudeSettings({ userHome, claude }: ReturnType<typeof resolveHarnessHomes>, scan: PluginDiscovery): Map<string, boolean> | null {
  const settings = new Map<string, boolean>();
  if (!userHome) return settings;
  const warnings: string[] = [];
  const original = path.join(userHome, ".claude");
  const shared = path.relative(claude, original) === "";
  const label = shared ? "settings.json" : "~/.claude/settings.json";
  const bytes = safeReadBytes(path.join(original, "settings.json"), [original, userHome], MAX_JSON_BYTES, warnings, label, "agent-settings");
  if (!bytes) {
    for (const warning of warnings) {
      const message = `${shared ? AGENT_LABELS.claude : AGENT_LABELS.grok}: ${warning}`;
      if (!scan.warnings.includes(message)) scan.warnings.push(message);
    }
    if (warnings.length) scan.incomplete = true;
    return warnings.length ? null : settings;
  }
  if (!isUtf8(bytes)) return settings;
  const enabled = parseJsonRecord(bytes.toString("utf8"), warnings, "settings.json")?.enabledPlugins;
  if (isRecord(enabled)) {
    for (const [key, value] of Object.entries(enabled)) {
      const [name] = key.split("@", 1);
      if (name && typeof value === "boolean" && settings.get(name) !== false) settings.set(name, value);
    }
  }
  return settings;
}

export function grokSelectors(value: unknown) {
  const entries = new Set<string>();
  let dynamic = false;
  // Grok reads just the strings in each array. Its terminal environment is private and can differ from ours.
  if (Array.isArray(value)) {
    for (const item of value) {
      if (typeof item !== "string") continue;
      if (item.includes("$")) dynamic = true;
      else entries.add(item);
    }
  }
  return { entries, dynamic };
}

function grokPluginSettings(homes: ReturnType<typeof resolveHarnessHomes>, scan: PluginDiscovery) {
  const { grok: grokHome, userHome } = homes;
  const file = path.join(grokHome, "config.toml");
  const boundary = userHome ? [grokHome, userHome] : [grokHome];
  const { value: parsedConfig, unread } = readAgentSettings("grok", scan, (warnings) => {
    const bytes = safeReadBytes(file, boundary, MAX_TOML_BYTES, warnings, "config.toml", "agent-settings");
    if (!bytes) return null;
    try {
      return parseToml(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    } catch {
      // Parser errors include source lines, which can contain secrets unrelated to the plugin settings.
      warnings.push("Could not read the plugin lists in config.toml");
      return null;
    }
  });
  const config = parsedConfig ?? {};
  const plugins = isRecord(config.plugins) ? config.plugins : {};
  const enabled = grokSelectors(plugins.enabled);
  const disabled = grokSelectors(plugins.disabled);
  const imported = isRecord(config.claude_compat) && config.claude_compat.imported === true;
  let claude: Map<string, boolean> | null | undefined;

  function status(name: string, id: string): [NativePluginState, string] {
    if (unread) return ["unknown", "Could not read config.toml"];
    if (disabled.entries.has(name) || disabled.entries.has(id)) return ["off", "Disabled in config.toml [plugins].disabled"];
    const byName = enabled.entries.has(name);
    // Grok merges Claude settings by name before resolving IDs. An ID alone doesn't suppress the fallback.
    if (!imported && !byName && claude === undefined) claude = grokClaudeSettings(homes, scan);
    if (!byName && claude === null) return ["unknown", "Could not check Claude Code’s user plugin settings"];
    const inherited = byName ? undefined : claude?.get(name);
    const variable = "A plugin setting in config.toml depends on the terminal environment";
    if (inherited === false) return enabled.dynamic ? ["unknown", variable] : ["off", "Disabled in Claude Code’s user settings before import"];
    if (byName || enabled.entries.has(id) || inherited) {
      if (disabled.dynamic) return ["unknown", variable];
      return ["on", inherited ? "Enabled in Claude Code’s user settings before import" : "Enabled in config.toml [plugins].enabled"];
    }
    return enabled.dynamic ? ["unknown", variable] : ["off", "Off by default. Not listed in config.toml [plugins].enabled"];
  }
  return { status, unread, disabled: disabled.entries, remaining: new Set([...disabled.entries, ...enabled.entries]) };
}

function scanGrokPlugins(
  homes: ReturnType<typeof resolveHarnessHomes>,
  state: StateFile,
  scan: PluginDiscovery,
  stateOnly = false,
  stateError?: string,
) {
  const results: Omit<NativePluginRecord, "overlaps" | "packdeckTakeover" | "packdeckPackId">[] = [];
  const grokHome = homes.grok;
  const roots = new Map<string, NativePluginState>();
  // Grok loads a folder through the first path that reaches it, so a link beside it can be the one in use.
  const stateOf = (folder: string) => roots.get(safeRealPath(folder) ?? "");
  const folders = discoveryFolders("grok", grokHome, scan);
  if (!folders) return { plugins: results, stateOf, canSupply: () => false };
  const { status, unread, disabled, remaining } = grokPluginSettings(homes, scan);
  const ownedGrok = new Set(Object.keys(state.grokPlugins ?? {}).map(normalizeKeyPath));
  const pluginsDir = path.join(grokHome, "plugins");
  const folderMap = folders.directPlugins(pluginsDir, grokHome, "skipped plugins symlink outside GROK_HOME");

  const names = new Map<string, string>();
  const isBefore = (earlier: string | undefined, pluginId: string) => earlier !== undefined && grokPathOrder(earlier, pluginId) < 0;
  // The empty name comes before every folder.
  let unsureAfter = unread || folders.blocked.has(pluginsDir) ? "" : folders.unsureAfter;
  for (const pluginId of new Set([...folderMap.keys(), ...remaining])) {
    const folder = folderMap.get(pluginId) ?? null;
    if (!folder && !remaining.has(pluginId)) continue;
    const warnings: string[] = [];
    let manifest: Record<string, unknown> | null = null;
    let parts = EMPTY_PARTS();
    let unopenedFolders: NativePluginUnopenedFolder[] = [];
    let name = pluginId;
    let stateKind: NativePluginState = "unknown";
    let stateDetail = "Could not check the plugin folder";
    if (folder) {
      const inspected = inspectPluginDirectory("grok", folder, warnings, { stateOnly });
      ({ manifest, parts, unopenedFolders } = inspected);
      // collect_plugin reserves the canonical path before validating the manifest or resolving name conflicts.
      const root = inspected.realRoot;
      const duplicate = root && roots.has(root);
      if (root && !duplicate) roots.set(root, "off");
      const convention = inspected.grokConvention;
      const uncertain = !root || inspected.manifestStatus === "unknown" || convention === undefined;
      if (pluginId.startsWith(".") && !manifest && !convention && !uncertain && !warnings.length) continue;
      name = safeString(manifest?.name, 100) ?? convention ?? pluginId;
      // PluginId::new hashes the canonical path exactly as the OS spells it, not the ownership key.
      const id = root ? `user/${createHash("sha256").update(root).digest("hex").slice(0, 8)}/${name}` : null;
      remaining.delete(name);
      if (id) remaining.delete(id);
      if (duplicate) {
        stateKind = "off";
        stateDetail = "Grok Build uses an earlier path to this folder";
      } else if (uncertain || !id) {
        if (!isBefore(unsureAfter, pluginId)) unsureAfter = pluginId;
        stateDetail = "Could not verify the plugin manifest or folder";
      } else if (manifest ? !validGrokManifest(manifest) : !convention) {
        stateKind = "off";
        stateDetail = manifest || inspected.manifestStatus === "rejected" ? "Grok Build rejects this plugin manifest" : "No Grok Build plugin found in this folder";
      } else if (names.has(name)) {
        stateKind = "off";
        stateDetail = "Grok Build uses an earlier copy of this plugin";
      } else {
        names.set(name, pluginId);
        [stateKind, stateDetail] = status(name, id);
        if (stateKind === "on" && isBefore(unsureAfter, pluginId)) {
          stateKind = "unknown";
          stateDetail = "Could not check whether an earlier folder supplies this plugin";
        }
      }
      if (root && !duplicate) roots.set(root, stateKind);
    } else {
      if (!folders.blocked.has(pluginsDir)) {
        stateDetail = "No matching plugin in $GROK_HOME/plugins";
        warnings.push("Referenced in config.toml without a matching plugin in $GROK_HOME/plugins");
      }
      if (disabled.has(pluginId)) {
        stateKind = "off";
        stateDetail = "Disabled in config.toml [plugins].disabled";
      }
    }

    const isOwned = folder ? ownedGrok.has(normalizeKeyPath(folder)) : false;
    if (!isOwned && isPluginSlug(pluginId)) {
      warnings.push(stateError
        ? `Matches Packdeck pd-* naming, but Packdeck could not check its state journal: ${stateError}`
        : "Matches Packdeck pd-* naming but is not recorded in Packdeck's state journal");
    }

    results.push({
      id: `grok:${pluginId}`,
      agent: "grok",
      agentLabel: AGENT_LABELS.grok,
      pluginId,
      name,
      ...(safeString(manifest?.version, 64) ? { version: safeString(manifest?.version, 64) } : {}),
      ...(safeString(manifest?.description, 240) ? { description: safeString(manifest?.description, 240) } : {}),
      origin: isOwned ? "packdeck-generated" : stateError ? "unknown" : "third-party",
      state: stateKind,
      stateDetail,
      source: folder ? "$GROK_HOME/plugins" : "config.toml",
      installPath: folder,
      ...(folders.blocked.has(pluginsDir) ? { installationUnknown: true as const } : {}),
      scopes: folder ? [{ scope: "user", installPath: folder }] : [],
      parts,
      warnings,
      ...(unopenedFolders.length > 0 ? { unopenedFolders } : {}),
    });
  }

  // Whether a folder with this name would give Grok its plugin, with no earlier folder that has the name or might.
  const canSupply = (name: string) => !isBefore(names.get(name), name) && !isBefore(unsureAfter, name);
  return { plugins: results, stateOf, canSupply };
}

// Which of its user plugins Grok Build uses. Every read of the commands asks, so it does not list what each contains.
export function grokPlugins(homes: Homes) {
  return scanGrokPlugins(resolveHarnessHomes(homes), { version: 1, files: {}, takeovers: [] }, { warnings: [] }, true);
}

type AntigravityConfig = NonNullable<ReturnType<typeof parseAntigravityConfig>>;

export interface AntigravityPluginState {
  pluginId: string;
  loadedName: string;
  folder: string | null;
  manifest: Record<string, unknown> | null;
  manifestStatus?: ManifestStatus;
  // The manifest that keeps this copy from loading, unless config.json switches the copy off anyway.
  unusableManifest?: string;
  installationUnknown: boolean;
  state: NativePluginState;
  stateDetail: string;
  warnings: string[];
  unopenedFolders: NativePluginUnopenedFolder[];
  parts: NativePluginParts;
}

interface AntigravityResolution {
  states: Map<string, AntigravityPluginState>;
  ignoredConfigWarning?: string;
}

interface AntigravityPluginCatalog {
  blockedPluginsDir: boolean;
  pluginsDirWarning?: string;
  skippedPlugins: Map<string, string>;
  resolve(config: AntigravityConfig | null, configUnread: boolean, options?: { includeConfigOnly?: boolean }): AntigravityResolution;
}

export interface AntigravityPluginInspection extends AntigravityResolution {
  catalog: AntigravityPluginCatalog;
  configText?: string;
  config: AntigravityConfig | null;
  configUnread: boolean;
  configWarnings: string[];
}

function readAntigravityConfig(geminiHome: string, userHome: string | undefined, scan: PluginDiscovery) {
  const settingsBoundary = userHome ? [geminiHome, userHome] : [geminiHome];
  const configFile = path.join(geminiHome, "config.json");
  const configWarnings: string[] = [];
  let configText: string | undefined;
  let invalid = false;
  const { value: config, unread } = readAgentSettings("antigravity", scan, (warnings) => {
    configText = safeReadText(configFile, settingsBoundary, MAX_JSON_BYTES, warnings, "config.json", "agent-settings") ?? undefined;
    let parsed: AntigravityConfig | null = null;
    if (configText !== undefined) {
      try {
        parsed = parseAntigravityConfig(configText);
        if (!parsed) warnings.push("Expected a JSON object in config.json");
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
        invalid = true;
        warnings.push("Invalid JSON in config.json");
      }
    }
    if (parsed && !parsed.repeated?.fields.has("plugins") && parsed.settings.plugins !== undefined && !isRecord(parsed.settings.plugins)) {
      warnings.push("config.json has an unrecognized plugins field");
    }
    configWarnings.push(...warnings);
    return parsed;
  });
  const repeated = configJson?.repeated;
  const mapRepeated = repeated?.fields.has("plugins") ?? false;
  const entries = configJson?.settings.plugins;
  const configPlugins = !mapRepeated && isRecord(entries) ? entries : {};
  const refused = antigravityRefusedEntries(configPlugins);
  const hasIgnored = refused.length > 0 || !!repeated;
  for (const key of repeated?.fields ?? []) {
    scan.warnings.push(`Antigravity: config.json repeats "${key}". Antigravity ignores every entry in config.json plugins until it is corrected`);
  }
  const ignored = antigravityPluginsRefusalMessage(refused, repeated);

function inspectAntigravityPluginFolders(
  geminiHome: string,
  folders: NonNullable<ReturnType<typeof discoveryFolders>>,
  options: { includeParts?: boolean } = {},
): AntigravityPluginCatalog {
  const pluginsDir = path.join(geminiHome, "plugins");
  const folderMap = folders.directPlugins(pluginsDir, geminiHome, "skipped plugins symlink outside Gemini config home");
  const blockedPluginsDir = folders.blocked.has(pluginsDir);
  const pluginsDirWarning = folders.folderWarnings.get(pluginsDir);
  const skippedPlugins = new Map(folders.skipped);
  const orderedFolders = [...folderMap.keys()];
  const scanned = new Map<string, {
    folder: string;
    manifest: Record<string, unknown> | null;
    manifestStatus?: ManifestStatus;
    manifestFile?: string;
    fault: string | null;
    parts: NativePluginParts;
    warnings: string[];
    unopenedFolders: NativePluginUnopenedFolder[];
  }>();
  for (const pluginId of orderedFolders) {
    const folder = folderMap.get(pluginId)!;
    const warnings: string[] = [];
    const folder = folderMap.get(pluginId) ?? null;
    const installationUnknown = pluginsDirUnchecked || skippedPlugins.has(pluginId);
    const entry = Object.hasOwn(configPlugins, pluginId) ? configPlugins[pluginId] : undefined;
    const entryIgnored = hasIgnored && (entry !== undefined || mapRepeated);
    let manifest: Record<string, unknown> | null = null;
    let parts = EMPTY_PARTS();
    let unopenedFolders: NativePluginUnopenedFolder[] = [];
    let manifestStatus: ManifestStatus | undefined;
    if (folder) {
      const inspected = inspectPluginDirectory("antigravity", folder, warnings, options);
      manifest = inspected.manifest;
      manifestStatus = inspected.manifestStatus;
      parts = inspected.parts;
      unopenedFolders = inspected.unopenedFolders;
    } else if (entry !== undefined && !installationUnknown) {
      warnings.push("Listed in config.json plugins without a folder in plugins/");
    }
    if (refused.includes(pluginId)) warnings.push("Invalid value in config.json plugins. Antigravity ignores every entry there until it is corrected");
    if (repeated?.pluginIds.has(pluginId)) {
      warnings.push("Repeated key in config.json plugins. Antigravity ignores every entry there until it is corrected");
    } else if (repeated?.enabledIn.has(pluginId)) {
      warnings.push('Repeated "enabled" key in config.json plugins. Antigravity ignores every entry there until it is corrected');
    }

    const { state: stateKind, detail: stateDetail } = antigravityPluginState({
      pluginId,
      hasFolder: Boolean(folder),
      manifest,
      manifestStatus,
      entry,
      ignored: entryIgnored ? ignored : undefined,
      configUnread,
      configHasJson: Boolean(configJson),
      pluginsDirUnchecked,
      installationUnknown,
      loadedNames,
    });

    evaluated.push({
      pluginId,
      folder,
      manifest: inspected.manifest,
      manifestStatus: inspected.manifestStatus,
      manifestFile: inspected.manifestFile,
      fault,
      parts: inspected.parts,
      warnings,
      unopenedFolders: inspected.unopenedFolders,
    });
  }

  return {
    blockedPluginsDir,
    pluginsDirWarning,
    skippedPlugins,
    resolve(config, configUnread, { includeConfigOnly = false } = {}) {
      const repeated = config?.repeated;
      const mapRepeated = repeated?.fields.has("plugins") ?? false;
      const entries = config?.settings.plugins;
      const configPlugins = !configUnread && !mapRepeated && isRecord(entries) ? entries : {};
      const refused = antigravityRefusedEntries(configPlugins);
      const ignored = antigravityIgnoredEntries(refused, repeated);
      const loadOrder = includeConfigOnly
        ? antigravityOrder([...new Set([...Object.keys(configPlugins), ...orderedFolders])], (id) => id)
        : orderedFolders;
      const loadedNames = new Set<string>();
      const resolved = new Map<string, AntigravityPluginState>();
      for (const pluginId of loadOrder) {
        const entry = scanned.get(pluginId);
        const folder = entry?.folder ?? null;
        const warnings = entry ? [...entry.warnings] : [];
        const rawEntry = Object.hasOwn(configPlugins, pluginId) ? configPlugins[pluginId] : undefined;
        const entryIgnored = ignored !== undefined && (rawEntry !== undefined || mapRepeated);
        const enabled = !entryIgnored && isRecord(rawEntry) ? rawEntry.enabled : undefined;
        const installationUnknown = blockedPluginsDir || skippedPlugins.has(pluginId);
        if (!folder && rawEntry !== undefined && !installationUnknown) {
          warnings.push("Listed in config.json plugins without a folder in plugins/");
        }
        if (refused.includes(pluginId)) {
          warnings.push("Invalid value in config.json plugins. Antigravity ignores every entry there until it is corrected");
        }
        if (repeated?.pluginIds.has(pluginId)) {
          warnings.push("Repeated key in config.json plugins. Antigravity ignores every entry there until it is corrected");
        } else if (repeated?.enabledIn.has(pluginId)) {
          warnings.push('Repeated "enabled" key in config.json plugins. Antigravity ignores every entry there until it is corrected');
        }
        const manifest = entry?.manifest ?? null;
        const manifestStatus = entry?.manifestStatus;
        const fault = entry?.fault ?? null;
        const loadedName = typeof manifest?.name === "string" && manifest.name ? manifest.name : pluginId;
        let stateKind: NativePluginState = "unknown";
        let stateDetail: string;
        if (manifestStatus === "checked" && !manifest) {
          stateKind = "off";
          stateDetail = "No Antigravity plugin manifest in this folder";
        } else if (manifestStatus === "rejected" || fault) {
          stateKind = "off";
          stateDetail = `Antigravity rejects this plugin manifest${fault ? ` (${fault})` : ""}`;
        } else if (configUnread) {
          stateDetail = config ? "Could not read config.json plugins" : "Could not read config.json";
        } else if (enabled === false) {
          stateKind = "off";
          stateDetail = "Disabled in config.json plugins";
        } else if (!folder) {
          if (installationUnknown) {
            stateDetail = entryIgnored ? ignored : blockedPluginsDir ? "Could not check plugins folder" : "Could not check this plugin folder";
          } else {
            stateKind = "off";
            stateDetail = "No matching folder in plugins/";
          }
        } else if (enabled === true) {
          stateKind = "on";
          stateDetail = "Enabled in config.json plugins";
        } else {
          stateKind = "on";
          stateDetail = entryIgnored ? `On by default. ${ignored}` : "Present in plugins folder (no explicit disable in config.json)";
        }
        if (folder && stateKind === "on") {
          if (manifestStatus !== "checked") {
            stateKind = "unknown";
            stateDetail = "Could not verify the plugin manifest or folder";
          } else if (manifest?.disabled === true && enabled !== true) {
            stateKind = "off";
            stateDetail = `Disabled in the plugin's own manifest${entryIgnored ? `. ${ignored}` : ""}`;
          } else if (loadedNames.has(loadedName)) {
            stateKind = "off";
            stateDetail = "Antigravity uses an earlier copy of this plugin";
          } else {
            loadedNames.add(loadedName);
          }
        }
        resolved.set(pluginId, {
          pluginId,
          loadedName,
          folder,
          manifest,
          manifestStatus,
          unusableManifest: manifestStatus !== "checked" && enabled !== false ? entry?.manifestFile : undefined,
          installationUnknown,
          state: stateKind,
          stateDetail,
          warnings,
          unopenedFolders: entry?.unopenedFolders ?? [],
          parts: entry?.parts ?? EMPTY_PARTS(),
        });
      }
      return { states: resolved, ignoredConfigWarning: ignored };
    },
  };
}

// Hook reports need the same load decision as Third-party plugins without inspecting unrelated plugin parts.
export function antigravityPluginStates(
  geminiHome: string,
  userHome?: string,
  options?: { extraConfigUnread?: boolean },
): AntigravityPluginInspection {
  const scan: PluginDiscovery = { warnings: [] };
  const folders = discoveryFolders("antigravity", geminiHome, scan);
  if (!folders) {
    return {
      catalog: {
        blockedPluginsDir: scan.warnings.length > 0,
        pluginsDirWarning: scan.warnings[0],
        skippedPlugins: new Map(),
        resolve: () => ({ states: new Map() }),
      },
      states: new Map(),
      config: null,
      configUnread: Boolean(options?.extraConfigUnread),
      configWarnings: [],
    };
  }
  const { config, unread, invalid, configWarnings, configText } = readAntigravityConfig(geminiHome, userHome, scan);
  const configUnread = unread || Boolean(options?.extraConfigUnread);
  const catalog = inspectAntigravityPluginFolders(geminiHome, folders);
  return {
    catalog,
    // agy 1.6.6 starts with its default settings when config.json is not valid JSON, so each copy follows its own manifest.
    ...catalog.resolve(config, configUnread && !invalid, { includeConfigOnly: catalog.blockedPluginsDir }),
    configText,
    config,
    configUnread,
    configWarnings,
  };
}

// Never runs agy; reads only plugin metadata files in the Antigravity config folder.
function scanAntigravityPlugins(
  geminiHome: string,
  userHome: string,
  state: StateFile,
  scan: PluginDiscovery,
  stateError?: string,
): Omit<NativePluginRecord, "overlaps" | "packdeckTakeover" | "packdeckPackId">[] {
  const results: Omit<NativePluginRecord, "overlaps" | "packdeckTakeover" | "packdeckPackId">[] = [];
  const folders = discoveryFolders("antigravity", geminiHome, scan);
  if (!folders) return results;

  const { config, unread: configUnread } = readAntigravityConfig(geminiHome, userHome, scan);
  const catalog = inspectAntigravityPluginFolders(geminiHome, folders, { includeParts: true });
  const ownedCopies = new Set(Object.keys(state.antigravityCopies ?? {}).map(normalizeKeyPath));
  const { states: resolved } = catalog.resolve(config, configUnread, { includeConfigOnly: true });

  for (const { pluginId, folder, manifest, state: stateKind, stateDetail, warnings, unopenedFolders, parts, installationUnknown } of resolved.values()) {
    const isOwned = folder ? ownedCopies.has(normalizeKeyPath(folder)) : false;
    const { name } = parsePluginRef(pluginId);

    results.push({
      id: `antigravity:${pluginId}`,
      agent: "antigravity",
      agentLabel: AGENT_LABELS.antigravity,
      pluginId,
      name: safeString(manifest?.name, 100) ?? name,
      ...(safeString(manifest?.version, 64) ? { version: safeString(manifest?.version, 64) } : {}),
      ...(safeString(manifest?.description, 240) ? { description: safeString(manifest?.description, 240) } : {}),
      origin: isOwned ? "packdeck-generated" : stateError ? "unknown" : "third-party",
      state: stateKind,
      stateDetail,
      source: folder ? "plugins/" : "config.json",
      installPath: folder,
      ...(installationUnknown ? { installationUnknown: true as const } : {}),
      scopes: folder ? [{ scope: "user", installPath: folder }] : [],
      parts,
      warnings,
      ...(unopenedFolders.length > 0 ? { unopenedFolders } : {}),
    });
  }

  return results;
}

export function scanNativePlugins(homes: Homes, packdeckHome = homes.packdeck, closedModFolder?: ClosedModFolder): NativePluginReport {
  const resolved = resolveHarnessHomes(homes);
  const warnings: string[] = [];

  let packs: PackRecord[] = [];
  const { profiles, error: profilesError } = readProfiles(packdeckHome);
  if (profilesError) warnings.push(`Could not load Packdeck profiles for overlap checks: ${profilesError}`);
  try { packs = loadPacks(packdeckHome); } catch { warnings.push("Could not load Packdeck library packs for overlap checks"); }
  const { state, error: stateError } = readState(packdeckHome);
  if (stateError) warnings.push(`Could not load Packdeck state journal for ownership checks: ${stateError}`);

  const discovery: PluginDiscovery = { warnings };
  const rawPlugins = [
    ...scanClaudePlugins(resolved.claude, resolved.userHome, discovery, closedModFolder),
    ...scanCodexPlugins(resolved.codex, resolved.userHome, state, discovery, stateError),
    ...scanGrokPlugins(resolved, state, discovery, false, stateError).plugins,
    ...scanAntigravityPlugins(resolved.gemini, resolved.userHome, state, discovery, stateError),
  ];

  const plugins: NativePluginRecord[] = rawPlugins.map((plugin) => {
    const overlapInfo = computePluginProfileOverlaps(plugin, profiles, packs, state.takeovers ?? []);
    return {
      ...plugin,
      overlaps: overlapInfo.overlaps,
      ...(overlapInfo.packdeckTakeover ? { packdeckTakeover: true } : {}),
      ...(overlapInfo.packdeckPackId ? { packdeckPackId: overlapInfo.packdeckPackId } : {}),
    };
  });

  const originRank = (origin: NativePluginOrigin) => origin === "third-party" ? 0 : origin === "unknown" ? 1 : 2;
  plugins.sort((a, b) =>
    a.agent.localeCompare(b.agent)
    || (originRank(a.origin) - originRank(b.origin))
    || a.pluginId.localeCompare(b.pluginId),
  );

  const byAgent: Record<NativePluginAgent, number> = { claude: 0, codex: 0, grok: 0, antigravity: 0 };
  let thirdParty = 0;
  let packdeckGenerated = 0;
  let unknownOrigin = 0;
  let on = 0;
  let off = 0;
  let unknown = 0;
  let overlapping = 0;
  let pluginWarnings = warnings.length;
  for (const plugin of plugins) {
    byAgent[plugin.agent] += 1;
    if (plugin.origin === "third-party") thirdParty += 1;
    else if (plugin.origin === "packdeck-generated") packdeckGenerated += 1;
    else unknownOrigin += 1;
    if (plugin.state === "on") on += 1;
    else if (plugin.state === "off") off += 1;
    else unknown += 1;
    if (plugin.overlaps.length > 0) overlapping += 1;
    pluginWarnings += plugin.warnings.length;
  }

  return {
    readOnly: true,
    ...discovery,
    plugins,
    summary: {
      total: plugins.length,
      thirdParty,
      packdeckGenerated,
      ...(unknownOrigin > 0 ? { unknownOrigin } : {}),
      on,
      off,
      unknown,
      overlapping,
      warnings: pluginWarnings,
      byAgent,
    },
  };
}

// The library skills a switch took from Claude Code or Codex that the agent loads all the same, because their pack is also
// installed there as the agent's own plugin and that plugin is on. Claude Code has no setting for one skill of a plugin, and
// Packdeck switches an installed plugin only as a whole, so it can only name them. Antigravity's setting goes by the skill's
// folder, whoever brings it.
export function skillsKeptByPlugins(homes: Homes, packs: PackRecord[], switches: SkillSwitch[], takeovers: StateFile["takeovers"], state: StateFile): KeptByPlugin[] {
  const taken = takeovers.filter(({ agent }) => (agent === "claude" || agent === "codex") && !homes.inactiveAgents?.includes(agent));
  if (taken.length === 0) return [];
  const given = givenHarnesses(packs, switches);
  const off = taken.flatMap(({ agent, pluginId, packId }) =>
    (packs.find((pack) => pack.id === packId)?.skills ?? []).filter((skill) => !given(skill).includes(agent)).map((skill) => ({ agent, pluginId, skill })));
  // The plugins' folders are read only once a switch leaves something to look for.
  if (off.length === 0) return [];
  const resolved = resolveHarnessHomes(homes);
  const wanted = new Set(off.map(({ agent }) => agent));
  const plugins = [
    ...(wanted.has("claude") ? scanClaudePlugins(resolved.claude, resolved.userHome, { warnings: [] }) : []),
    ...(wanted.has("codex") ? scanCodexPlugins(resolved.codex, resolved.userHome, state, { warnings: [] }) : []),
  ].filter((plugin) => plugin.state === "on");
  return off.flatMap(({ agent, pluginId, skill }) => {
    const folder = skill.folderName ?? path.basename(skill.directory);
    const kept = plugins.some((plugin) => plugin.agent === agent && plugin.pluginId === pluginId
      && plugin.parts.skills.some((name) => name === folder || name === skill.name));
    return kept ? [{ harness: agent, pluginId, packId: skill.packId, name: skill.name }] : [];
  });
}
