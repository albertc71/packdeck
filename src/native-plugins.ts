// Strictly read-only scanner for installed third-party native agent plugins across
// Claude Code, Codex, Grok Build, and Antigravity. Never invokes any agent CLI or
// writes any file. Config files are parsed locally to locate plugins and MCP server
// names; credentials, tokens, env values, headers, commands, args, and URLs are never
// returned or shown.
import fs from "node:fs";
import path from "node:path";
import { givenHarnesses } from "./copy-switches.ts";
import { agentName } from "./harness-registry.ts";
import { insideRoot, isPluginSlug, resolveHarnessHomes } from "./paths.ts";
import { loadPacks, loadProfiles, loadState } from "./store.ts";
import { assignmentValue, tomlStringArrayItems, tomlTableHeaders } from "./toml-edit.ts";
import type { AgentId, Homes, KeptByPlugin, PackRecord, Profile, SkillSwitch, StateFile } from "./types.ts";

export type NativePluginAgent = AgentId;
export type NativePluginState = "on" | "off" | "unknown";
export type NativePluginOrigin = "third-party" | "packdeck-generated";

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
}

export interface NativePluginReport {
  readOnly: true;
  plugins: NativePluginRecord[];
  summary: {
    total: number;
    thirdParty: number;
    packdeckGenerated: number;
    on: number;
    off: number;
    unknown: number;
    overlapping: number;
    warnings: number;
    byAgent: Record<NativePluginAgent, number>;
  };
  warnings: string[];
}

const MAX_JSON_BYTES = 256 * 1024;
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
    return fs.realpathSync(target);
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

function safeReadDir(dir: string): fs.Dirent[] {
  try {
    return fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)).slice(0, MAX_DIR_ENTRIES);
  } catch {
    return [];
  }
}

function insideBoundary(target: string, boundary: string | string[]): boolean {
  const realTarget = safeRealPath(target);
  if (!realTarget) return false;
  const list = Array.isArray(boundary) ? boundary : [boundary];
  const realBoundaries = list.map((b) => safeRealPath(b)).filter((b): b is string => b !== null);
  if (realBoundaries.length === 0) return false;
  return insideRoot(realTarget, realBoundaries);
}

function safeReadText(file: string, boundary: string | string[], maxBytes: number, warnings: string[], label: string): string | null {
  const stat = safeLstat(file);
  if (!stat) return null;
  if (stat.isSymbolicLink() && !insideBoundary(file, boundary)) {
    warnings.push(`Skipped symlink outside boundary: ${label}`);
    return null;
  }
  if (!insideBoundary(file, boundary)) {
    warnings.push(`Skipped path outside boundary: ${label}`);
    return null;
  }
  try {
    const fileStat = fs.statSync(file);
    if (!fileStat.isFile()) return null;
    if (fileStat.size > maxBytes) {
      warnings.push(`Skipped oversized file (${fileStat.size} bytes): ${label}`);
      return null;
    }
    return fs.readFileSync(file, "utf8");
  } catch {
    warnings.push(`Could not read ${label}`);
    return null;
  }
}

function safeReadJson(file: string, boundary: string | string[], warnings: string[], label: string): Record<string, unknown> | null {
  const text = safeReadText(file, boundary, MAX_JSON_BYTES, warnings, label);
  if (text === null) return null;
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

function safeReadToml(file: string, boundary: string | string[], warnings: string[], label: string): string | null {
  return safeReadText(file, boundary, MAX_TOML_BYTES, warnings, label);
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
    if (event === "description" || event === "version") continue;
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

function inspectManifestAt(root: string, boundary: string, warnings: string[]): Record<string, unknown> | null {
  const candidates = [
    path.join(root, ".claude-plugin", "plugin.json"),
    path.join(root, ".grok-plugin", "plugin.json"),
    path.join(root, ".codex-plugin", "plugin.json"),
    path.join(root, "plugin.json"),
  ];
  for (const candidate of candidates) {
    const stat = safeLstat(candidate);
    if (!stat) continue;
    const rel = path.relative(root, candidate).replaceAll("\\", "/");
    return safeReadJson(candidate, boundary, warnings, rel);
  }
  return null;
}

function safeRelativeSubpath(root: string, rel: string, boundary: string): string | null {
  const normalized = path.posix.normalize(rel.replaceAll("\\", "/"));
  if (!normalized || normalized === "." || normalized === ".." || normalized.startsWith("../") || path.isAbsolute(normalized) || /^[A-Za-z]:/.test(normalized)) {
    return null;
  }
  const full = path.resolve(root, ...normalized.split("/"));
  if (!insideRoot(full, [root])) return null;
  if (!insideBoundary(full, boundary)) return null;
  return full;
}

function inspectPluginParts(
  installPath: string,
  boundary: string,
  manifest: Record<string, unknown> | null,
  warnings: string[],
): NativePluginParts {
  const parts = EMPTY_PARTS();
  const rootStat = safeLstat(installPath);
  if (!rootStat) {
    warnings.push("Plugin folder is missing on disk");
    return parts;
  }
  if (!insideBoundary(installPath, boundary)) {
    warnings.push("Skipped plugin folder outside allowed boundary");
    return parts;
  }

  const skillSet = new Set<string>();
  const declaredSkills = typeof manifest?.skills === "string"
    ? [manifest.skills]
    : Array.isArray(manifest?.skills)
      ? manifest.skills.filter((item): item is string => typeof item === "string")
      : [];
  const skillDirs: string[] = [];
  const defaultSkills = path.join(installPath, "skills");
  if (safeLstat(defaultSkills)) skillDirs.push(defaultSkills);
  for (const entry of declaredSkills) {
    const resolved = safeRelativeSubpath(installPath, entry, boundary);
    if (resolved) skillDirs.push(resolved);
    else warnings.push(`Skipped unsafe skill path in manifest: ${entry}`);
  }
  for (const dir of skillDirs) {
    if (!insideBoundary(dir, boundary)) {
      warnings.push("Skipped symlinked skills folder outside plugin root");
      continue;
    }
    const directSkill = path.join(dir, "SKILL.md");
    if (safeLstat(directSkill) && insideBoundary(directSkill, boundary)) {
      skillSet.add(path.basename(dir));
      continue;
    }
    for (const entry of safeReadDir(dir)) {
      if (entry.name.startsWith(".")) continue;
      const skillDir = path.join(dir, entry.name);
      if (entry.isSymbolicLink() && !insideBoundary(skillDir, boundary)) {
        warnings.push(`Skipped skill symlink outside plugin root: ${entry.name}`);
        continue;
      }
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
      const skillMd = path.join(skillDir, "SKILL.md");
      if (safeLstat(skillMd) && insideBoundary(skillMd, boundary)) {
        skillSet.add(entry.name);
      }
    }
  }
  if (skillSet.size === 0 && safeLstat(path.join(installPath, "SKILL.md")) && insideBoundary(path.join(installPath, "SKILL.md"), boundary)) {
    const fallbackName = safeString(manifest?.name, 100) ?? path.basename(installPath);
    skillSet.add(fallbackName);
  }
  parts.skills = [...skillSet].sort((a, b) => a.localeCompare(b));

  const agentSet = new Set<string>();
  for (const folder of ["agents", "agent"]) {
    const dir = path.join(installPath, folder);
    if (!safeLstat(dir)) continue;
    if (!insideBoundary(dir, boundary)) {
      warnings.push(`Skipped ${folder}/ symlink outside plugin root`);
      continue;
    }
    for (const entry of safeReadDir(dir)) {
      if (entry.name.startsWith(".") || !entry.name.toLowerCase().endsWith(".md")) continue;
      const file = path.join(dir, entry.name);
      if (!insideBoundary(file, boundary)) {
        warnings.push(`Skipped agent symlink outside plugin root: ${entry.name}`);
        continue;
      }
      agentSet.add(entry.name.replace(/\.md$/i, ""));
    }
  }
  parts.agents = [...agentSet].sort((a, b) => a.localeCompare(b));

  const commandSet = new Set<string>();
  const commandsDir = path.join(installPath, "commands");
  if (safeLstat(commandsDir)) {
    if (!insideBoundary(commandsDir, boundary)) {
      warnings.push("Skipped commands/ symlink outside plugin root");
    } else {
      for (const entry of safeReadDir(commandsDir)) {
        if (entry.name.startsWith(".") || !entry.name.toLowerCase().endsWith(".md")) continue;
        const file = path.join(commandsDir, entry.name);
        if (!insideBoundary(file, boundary)) {
          warnings.push(`Skipped command symlink outside plugin root: ${entry.name}`);
          continue;
        }
        commandSet.add(entry.name.replace(/\.md$/i, ""));
      }
    }
  }
  parts.commands = [...commandSet].sort((a, b) => a.localeCompare(b));

  const hookEvents = new Set<string>();
  let hookCount = 0;
  for (const rel of ["hooks/hooks.json", "hooks.json"]) {
    const file = path.join(installPath, rel);
    if (!safeLstat(file)) continue;
    const parsed = safeReadJson(file, boundary, warnings, rel);
    if (parsed) hookCount += countHooksObject(parsed, hookEvents);
  }
  if (manifest?.hooks) {
    if (isRecord(manifest.hooks)) {
      hookCount += countHooksObject(manifest.hooks, hookEvents);
    } else if (typeof manifest.hooks === "string") {
      const target = safeRelativeSubpath(installPath, manifest.hooks, boundary);
      if (target && !target.endsWith("hooks/hooks.json") && !target.endsWith("hooks.json")) {
        const parsed = safeReadJson(target, boundary, warnings, manifest.hooks);
        if (parsed) hookCount += countHooksObject(parsed, hookEvents);
      }
    }
  }
  const hooksDir = path.join(installPath, "hooks");
  if (hookCount === 0 && safeLstat(hooksDir) && insideBoundary(hooksDir, boundary)) {
    const scriptFiles = safeReadDir(hooksDir).filter(
      (entry) => !entry.name.startsWith(".") && entry.name !== "hooks.json" && (entry.isFile() || entry.isSymbolicLink()),
    );
    if (scriptFiles.length > 0) hookCount = scriptFiles.length;
  }
  parts.hooks = { count: hookCount, events: [...hookEvents].sort((a, b) => a.localeCompare(b)) };

  // Extract MCP server names ONLY — never env values, headers, args, commands, or URLs.
  const mcpNames = new Set<string>();
  for (const rel of [".mcp.json", "mcp_config.json", "codex-mcp.json"]) {
    const file = path.join(installPath, rel);
    if (!safeLstat(file)) continue;
    const parsed = safeReadJson(file, boundary, warnings, rel);
    if (parsed) collectMcpNames(parsed, mcpNames);
  }
  if (manifest?.mcpServers) {
    if (isRecord(manifest.mcpServers)) {
      collectMcpNames(manifest.mcpServers, mcpNames);
    } else if (typeof manifest.mcpServers === "string") {
      const target = safeRelativeSubpath(installPath, manifest.mcpServers, boundary);
      if (target && !target.endsWith(".mcp.json") && !target.endsWith("mcp_config.json") && !target.endsWith("codex-mcp.json")) {
        const parsed = safeReadJson(target, boundary, warnings, manifest.mcpServers);
        if (parsed) collectMcpNames(parsed, mcpNames);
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
    if (!safeLstat(dir) || !insideBoundary(dir, boundary)) continue;
    const count = safeReadDir(dir).filter((entry) => !entry.name.startsWith(".")).length;
    if (count > 0) other.push({ kind, count });
  }
  const lspFile = path.join(installPath, ".lsp.json");
  if (safeLstat(lspFile)) {
    const parsed = safeReadJson(lspFile, boundary, warnings, ".lsp.json");
    const lspNames = new Set<string>();
    if (parsed) collectMcpNames(parsed, lspNames);
    if (lspNames.size > 0) other.push({ kind: "lsp-servers", count: lspNames.size });
  }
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
  globalWarnings: string[],
): Omit<NativePluginRecord, "overlaps" | "packdeckTakeover" | "packdeckPackId">[] {
  const results: Omit<NativePluginRecord, "overlaps" | "packdeckTakeover" | "packdeckPackId">[] = [];
  if (!safeLstat(claudeHome)) return results;

  const settingsBoundary = userHome ? [claudeHome, userHome] : [claudeHome];
  const settingsFile = path.join(claudeHome, "settings.json");
  const settingsWarnings: string[] = [];
  const settingsJson = safeLstat(settingsFile) ? safeReadJson(settingsFile, settingsBoundary, settingsWarnings, "settings.json") : null;
  globalWarnings.push(...settingsWarnings.map((w) => `Claude Code: ${w}`));
  const enabledMap = isRecord(settingsJson?.enabledPlugins) ? settingsJson.enabledPlugins : {};
  const extraMarketplaces = isRecord(settingsJson?.extraKnownMarketplaces) ? settingsJson.extraKnownMarketplaces : {};
  const hasPackdeckMarketplace = Object.hasOwn(extraMarketplaces, "packdeck");

  const installedFile = path.join(claudeHome, "plugins", "installed_plugins.json");
  const installedWarnings: string[] = [];
  const installedJson = safeLstat(installedFile) ? safeReadJson(installedFile, settingsBoundary, installedWarnings, "plugins/installed_plugins.json") : null;
  globalWarnings.push(...installedWarnings.map((w) => `Claude Code: ${w}`));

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
      globalWarnings.push("Claude Code: plugins/installed_plugins.json has an unrecognized plugins field");
    }
  }

  const allIds = new Set<string>([...Object.keys(enabledMap), ...catalogEntries.keys()]);
  const sortedIds = [...allIds].sort((a, b) => a.localeCompare(b));
  for (const pluginId of sortedIds) {
    const warnings: string[] = [];
    const { name, marketplace } = parsePluginRef(pluginId);
    const scopes = catalogEntries.get(pluginId) ?? [];
    const primary = scopes.find((s) => s.scope === "user") ?? scopes[0] ?? null;
    const installPath = primary?.installPath ?? null;
    let manifest: Record<string, unknown> | null = null;
    let parts = EMPTY_PARTS();
    if (installPath) {
      if (!safeLstat(installPath)) {
        warnings.push("installPath recorded in installed_plugins.json does not exist on disk");
      } else {
        const pluginsDir = path.join(claudeHome, "plugins");
        const allowedRoot = safeLstat(pluginsDir) && insideBoundary(installPath, pluginsDir)
          ? pluginsDir
          : insideBoundary(installPath, claudeHome)
            ? claudeHome
            : userHome && insideBoundary(installPath, userHome)
              ? userHome
              : null;
        if (!allowedRoot) {
          warnings.push("Skipped installPath outside user home directory");
        } else {
          manifest = inspectManifestAt(installPath, installPath, warnings);
          parts = inspectPluginParts(installPath, installPath, manifest, warnings);
        }
      }
    } else if (Object.hasOwn(enabledMap, pluginId)) {
      warnings.push("Listed in settings.json enabledPlugins without an installed_plugins.json entry");
    }

    const explicitSetting = Object.hasOwn(enabledMap, pluginId) ? enabledMap[pluginId] : undefined;
    let state: NativePluginState = "unknown";
    let stateDetail = "Installed without an explicit enabledPlugins entry";
    if (explicitSetting === true) {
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
      scopes,
      parts,
      warnings,
    });
  }

  // Also detect Claude skills-dir plugins (folders with .claude-plugin/plugin.json and no SKILL.md).
  const skillsDir = path.join(claudeHome, "skills");
  if (safeLstat(skillsDir) && insideBoundary(skillsDir, claudeHome)) {
    for (const entry of safeReadDir(skillsDir)) {
      if (entry.name.startsWith(".") || (!entry.isDirectory() && !entry.isSymbolicLink())) continue;
      const folder = path.join(skillsDir, entry.name);
      if (entry.isSymbolicLink() && !insideBoundary(folder, skillsDir)) {
        globalWarnings.push(`Claude Code: skipped skills/${entry.name} symlink outside skills folder`);
        continue;
      }
      if (safeLstat(path.join(folder, "SKILL.md"))) continue;
      const manifestFile = path.join(folder, ".claude-plugin", "plugin.json");
      if (!safeLstat(manifestFile)) continue;
      const warnings: string[] = [];
      const manifest = safeReadJson(manifestFile, skillsDir, warnings, `skills/${entry.name}/.claude-plugin/plugin.json`);
      const name = safeString(manifest?.name, 100) ?? entry.name;
      const pluginId = `${name}@skills-dir`;
      if (allIds.has(pluginId)) continue;
      const explicitSetting = Object.hasOwn(enabledMap, pluginId) ? enabledMap[pluginId] : undefined;
      const state: NativePluginState = explicitSetting === false ? "off" : "on";
      const stateDetail = explicitSetting === false
        ? "Disabled in settings.json enabledPlugins"
        : "Enabled by presence in ~/.claude/skills";
      const parts = inspectPluginParts(folder, folder, manifest, warnings);
      results.push({
        id: `claude:${pluginId}`,
        agent: "claude",
        agentLabel: AGENT_LABELS.claude,
        pluginId,
        name,
        marketplace: "skills-dir",
        ...(safeString(manifest?.version, 64) ? { version: safeString(manifest?.version, 64) } : {}),
        ...(safeString(manifest?.description, 240) ? { description: safeString(manifest?.description, 240) } : {}),
        origin: "third-party",
        state,
        stateDetail,
        source: "skills-dir",
        installPath: folder,
        scopes: [{ scope: "user", installPath: folder }],
        parts,
        warnings,
      });
    }
  }

  return results;
}

function scanCodexPlugins(
  codexHome: string,
  userHome: string,
  state: StateFile,
  globalWarnings: string[],
): Omit<NativePluginRecord, "overlaps" | "packdeckTakeover" | "packdeckPackId">[] {
  const results: Omit<NativePluginRecord, "overlaps" | "packdeckTakeover" | "packdeckPackId">[] = [];
  if (!safeLstat(codexHome)) return results;

  const settingsBoundary = userHome ? [codexHome, userHome] : [codexHome];
  const configFile = path.join(codexHome, "config.toml");
  const configWarnings: string[] = [];
  const toml = safeLstat(configFile) ? safeReadToml(configFile, settingsBoundary, configWarnings, "config.toml") : null;
  globalWarnings.push(...configWarnings.map((w) => `Codex: ${w}`));
  const configPlugins = toml ? parseTomlPluginTables(toml) : new Map<string, { enabled?: boolean }>();

  const ownedInstalls = new Set<string>();
  for (const journal of Object.values(state.files)) {
    for (const id of journal.codexInstalls ?? []) ownedInstalls.add(id);
  }

  const cachedMap = new Map<string, { marketplace?: string; pluginName: string; version?: string; installPath: string }>();
  const cacheDir = path.join(codexHome, "plugins", "cache");
  if (safeLstat(cacheDir)) {
    if (!insideBoundary(cacheDir, codexHome)) {
      globalWarnings.push("Codex: skipped plugins/cache symlink outside Codex home");
    } else {
      for (const marketEntry of safeReadDir(cacheDir)) {
        if (marketEntry.name.startsWith(".") || (!marketEntry.isDirectory() && !marketEntry.isSymbolicLink())) continue;
        const marketDir = path.join(cacheDir, marketEntry.name);
        if (!insideBoundary(marketDir, cacheDir)) {
          globalWarnings.push(`Codex: skipped cache entry symlink outside cache: ${marketEntry.name}`);
          continue;
        }
        for (const pluginEntry of safeReadDir(marketDir)) {
          if (pluginEntry.name.startsWith(".") || (!pluginEntry.isDirectory() && !pluginEntry.isSymbolicLink())) continue;
          const pluginDir = path.join(marketDir, pluginEntry.name);
          if (!insideBoundary(pluginDir, cacheDir)) {
            globalWarnings.push(`Codex: skipped plugin symlink outside cache: ${marketEntry.name}/${pluginEntry.name}`);
            continue;
          }
          // Codex stores cached plugins as plugins/cache/<marketplace>/<plugin>/<version>/
          const directManifest =
            safeLstat(path.join(pluginDir, "plugin.json"))
            || safeLstat(path.join(pluginDir, ".codex-plugin", "plugin.json"))
            || safeLstat(path.join(pluginDir, ".claude-plugin", "plugin.json"))
            || safeLstat(path.join(pluginDir, "SKILL.md"));
          const pluginId = `${pluginEntry.name}@${marketEntry.name}`;
          if (directManifest) {
            cachedMap.set(pluginId, { marketplace: marketEntry.name, pluginName: pluginEntry.name, installPath: pluginDir });
            continue;
          }
          const versions = safeReadDir(pluginDir)
            .filter((v) => !v.name.startsWith(".") && (v.isDirectory() || v.isSymbolicLink()))
            .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" }));
          if (versions.length === 0) {
            cachedMap.set(pluginId, { marketplace: marketEntry.name, pluginName: pluginEntry.name, installPath: pluginDir });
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
    if (cached) {
      manifest = inspectManifestAt(cached.installPath, cached.installPath, warnings);
      parts = inspectPluginParts(cached.installPath, cached.installPath, manifest, warnings);
    } else if (configEntry) {
      warnings.push("Configured in config.toml without a cached plugin folder");
    }

    let stateKind: NativePluginState = "unknown";
    let stateDetail = "Cached without an explicit config.toml entry";
    if (configEntry?.enabled === true) {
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
        : "third-party";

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
      scopes: cached ? [{ scope: "cache", installPath: cached.installPath, ...(cached.version ? { version: cached.version } : {}) }] : [],
      parts,
      warnings,
    });
  }

  return results;
}

function scanGrokPlugins(
  grokHome: string,
  userHome: string,
  state: StateFile,
  globalWarnings: string[],
): Omit<NativePluginRecord, "overlaps" | "packdeckTakeover" | "packdeckPackId">[] {
  const results: Omit<NativePluginRecord, "overlaps" | "packdeckTakeover" | "packdeckPackId">[] = [];
  if (!safeLstat(grokHome)) return results;

  const settingsBoundary = userHome ? [grokHome, userHome] : [grokHome];
  const configFile = path.join(grokHome, "config.toml");
  const configWarnings: string[] = [];
  const toml = safeLstat(configFile) ? safeReadToml(configFile, settingsBoundary, configWarnings, "config.toml") : null;
  globalWarnings.push(...configWarnings.map((w) => `${AGENT_LABELS.grok}: ${w}`));
  const configPlugins = toml ? parseTomlPluginTables(toml) : new Map<string, { enabled?: boolean }>();
  const disabledList = new Set(toml ? tomlStringArrayItems(toml, "plugins", "disabled").map((item) => item.value) : []);
  const enabledList = new Set(toml ? tomlStringArrayItems(toml, "plugins", "enabled").map((item) => item.value) : []);

  const ownedGrok = new Set(Object.keys(state.grokPlugins ?? {}).map(normalizeKeyPath));
  const pluginsDir = path.join(grokHome, "plugins");
  const folderMap = new Map<string, string>();
  if (safeLstat(pluginsDir)) {
    if (!insideBoundary(pluginsDir, grokHome)) {
      globalWarnings.push(`${AGENT_LABELS.grok}: skipped plugins symlink outside GROK_HOME`);
    } else {
      for (const entry of safeReadDir(pluginsDir)) {
        if (entry.name.startsWith(".") || (!entry.isDirectory() && !entry.isSymbolicLink())) continue;
        const folder = path.join(pluginsDir, entry.name);
        if (!insideBoundary(folder, pluginsDir)) {
          globalWarnings.push(`${AGENT_LABELS.grok}: skipped plugin symlink outside plugins/: ${entry.name}`);
          continue;
        }
        folderMap.set(entry.name, folder);
      }
    }
  }

  const allIds = new Set<string>([...folderMap.keys(), ...configPlugins.keys(), ...disabledList, ...enabledList]);
  for (const pluginId of [...allIds].sort((a, b) => a.localeCompare(b))) {
    const warnings: string[] = [];
    const folder = folderMap.get(pluginId) ?? null;
    const configEntry = configPlugins.get(pluginId);
    let manifest: Record<string, unknown> | null = null;
    let parts = EMPTY_PARTS();
    if (folder) {
      manifest = inspectManifestAt(folder, folder, warnings);
      parts = inspectPluginParts(folder, folder, manifest, warnings);
    } else {
      warnings.push("Referenced in config.toml without a folder in $GROK_HOME/plugins");
    }

    let stateKind: NativePluginState = "unknown";
    let stateDetail = "Listed in $GROK_HOME/plugins";
    if (disabledList.has(pluginId) || configEntry?.enabled === false) {
      stateKind = "off";
      stateDetail = disabledList.has(pluginId) ? "Disabled in config.toml [plugins].disabled" : "Disabled in config.toml";
    } else if (enabledList.has(pluginId) || configEntry?.enabled === true) {
      stateKind = "on";
      stateDetail = enabledList.has(pluginId) ? "Enabled in config.toml [plugins].enabled" : "Enabled in config.toml";
    } else if (folder) {
      stateKind = "on";
      stateDetail = "Present in $GROK_HOME/plugins (not disabled in config.toml)";
    }

    const isOwned = folder ? ownedGrok.has(normalizeKeyPath(folder)) : false;
    if (!isOwned && isPluginSlug(pluginId)) {
      warnings.push("Matches Packdeck pd-* naming but is not recorded in Packdeck's state journal");
    }

    results.push({
      id: `grok:${pluginId}`,
      agent: "grok",
      agentLabel: AGENT_LABELS.grok,
      pluginId,
      name: safeString(manifest?.name, 100) ?? pluginId,
      ...(safeString(manifest?.version, 64) ? { version: safeString(manifest?.version, 64) } : {}),
      ...(safeString(manifest?.description, 240) ? { description: safeString(manifest?.description, 240) } : {}),
      origin: isOwned ? "packdeck-generated" : "third-party",
      state: stateKind,
      stateDetail,
      source: folder ? "$GROK_HOME/plugins" : "config.toml",
      installPath: folder,
      scopes: folder ? [{ scope: "user", installPath: folder }] : [],
      parts,
      warnings,
    });
  }

  return results;
}

// Never runs agy; reads only plugin metadata files in the Antigravity config folder.
function scanAntigravityPlugins(
  geminiHome: string,
  userHome: string,
  state: StateFile,
  globalWarnings: string[],
): Omit<NativePluginRecord, "overlaps" | "packdeckTakeover" | "packdeckPackId">[] {
  const results: Omit<NativePluginRecord, "overlaps" | "packdeckTakeover" | "packdeckPackId">[] = [];
  if (!safeLstat(geminiHome)) return results;

  const settingsBoundary = userHome ? [geminiHome, userHome] : [geminiHome];
  const configFile = path.join(geminiHome, "config.json");
  const configWarnings: string[] = [];
  const configJson = safeLstat(configFile) ? safeReadJson(configFile, settingsBoundary, configWarnings, "config.json") : null;
  globalWarnings.push(...configWarnings.map((w) => `Antigravity: ${w}`));
  const configPlugins = isRecord(configJson?.plugins) ? configJson.plugins : {};

  const ownedCopies = new Set(Object.keys(state.antigravityCopies ?? {}).map(normalizeKeyPath));
  const pluginsDir = path.join(geminiHome, "plugins");
  const folderMap = new Map<string, string>();
  if (safeLstat(pluginsDir)) {
    if (!insideBoundary(pluginsDir, geminiHome)) {
      globalWarnings.push("Antigravity: skipped plugins symlink outside Gemini config home");
    } else {
      for (const entry of safeReadDir(pluginsDir)) {
        if (entry.name.startsWith(".") || (!entry.isDirectory() && !entry.isSymbolicLink())) continue;
        const folder = path.join(pluginsDir, entry.name);
        if (!insideBoundary(folder, pluginsDir)) {
          globalWarnings.push(`Antigravity: skipped plugin symlink outside plugins/: ${entry.name}`);
          continue;
        }
        folderMap.set(entry.name, folder);
      }
    }
  }

  const allIds = new Set<string>([...Object.keys(configPlugins), ...folderMap.keys()]);
  for (const pluginId of [...allIds].sort((a, b) => a.localeCompare(b))) {
    const warnings: string[] = [];
    const folder = folderMap.get(pluginId) ?? null;
    const rawSetting = Object.hasOwn(configPlugins, pluginId) ? configPlugins[pluginId] : undefined;
    let manifest: Record<string, unknown> | null = null;
    let parts = EMPTY_PARTS();
    if (folder) {
      manifest = inspectManifestAt(folder, folder, warnings);
      parts = inspectPluginParts(folder, folder, manifest, warnings);
    } else if (rawSetting !== undefined) {
      warnings.push("Listed in config.json plugins without a folder in plugins/");
    }

    let stateKind: NativePluginState = "unknown";
    let stateDetail = "Present in Antigravity plugins folder";
    if (rawSetting === true || (isRecord(rawSetting) && rawSetting.enabled === true)) {
      stateKind = "on";
      stateDetail = "Enabled in config.json plugins";
    } else if (rawSetting === false || (isRecord(rawSetting) && rawSetting.enabled === false)) {
      stateKind = "off";
      stateDetail = "Disabled in config.json plugins";
    } else if (rawSetting !== undefined && !isRecord(rawSetting)) {
      warnings.push("Unrecognized value in config.json plugins");
      stateDetail = "Unrecognized config.json plugins entry";
    } else if (folder) {
      stateKind = "on";
      stateDetail = "Present in plugins folder (no explicit disable in config.json)";
    }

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
      origin: isOwned ? "packdeck-generated" : "third-party",
      state: stateKind,
      stateDetail,
      source: folder ? "plugins/" : "config.json",
      installPath: folder,
      scopes: folder ? [{ scope: "user", installPath: folder }] : [],
      parts,
      warnings,
    });
  }

  return results;
}

export function scanNativePlugins(homes: Homes, packdeckHome = homes.packdeck): NativePluginReport {
  const resolved = resolveHarnessHomes(homes);
  const warnings: string[] = [];

  let profiles: Profile[] = [];
  let packs: PackRecord[] = [];
  let state: StateFile = { version: 1, files: {}, takeovers: [] };
  try { profiles = loadProfiles(packdeckHome); } catch { warnings.push("Could not load Packdeck profiles for overlap checks"); }
  try { packs = loadPacks(packdeckHome); } catch { warnings.push("Could not load Packdeck library packs for overlap checks"); }
  try { state = loadState(packdeckHome); } catch { warnings.push("Could not load Packdeck state journal for ownership checks"); }

  const rawPlugins = [
    ...scanClaudePlugins(resolved.claude, resolved.userHome, warnings),
    ...scanCodexPlugins(resolved.codex, resolved.userHome, state, warnings),
    ...scanGrokPlugins(resolved.grok, resolved.userHome, state, warnings),
    ...scanAntigravityPlugins(resolved.gemini, resolved.userHome, state, warnings),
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

  plugins.sort((a, b) =>
    a.agent.localeCompare(b.agent)
    || (a.origin === b.origin ? 0 : a.origin === "third-party" ? -1 : 1)
    || a.pluginId.localeCompare(b.pluginId),
  );

  const byAgent: Record<NativePluginAgent, number> = { claude: 0, codex: 0, grok: 0, antigravity: 0 };
  let thirdParty = 0;
  let packdeckGenerated = 0;
  let on = 0;
  let off = 0;
  let unknown = 0;
  let overlapping = 0;
  let pluginWarnings = warnings.length;
  for (const plugin of plugins) {
    byAgent[plugin.agent] += 1;
    if (plugin.origin === "third-party") thirdParty += 1;
    else packdeckGenerated += 1;
    if (plugin.state === "on") on += 1;
    else if (plugin.state === "off") off += 1;
    else unknown += 1;
    if (plugin.overlaps.length > 0) overlapping += 1;
    pluginWarnings += plugin.warnings.length;
  }

  return {
    readOnly: true,
    plugins,
    summary: {
      total: plugins.length,
      thirdParty,
      packdeckGenerated,
      on,
      off,
      unknown,
      overlapping,
      warnings: pluginWarnings,
      byAgent,
    },
    warnings,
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
    ...(wanted.has("claude") ? scanClaudePlugins(resolved.claude, resolved.userHome, []) : []),
    ...(wanted.has("codex") ? scanCodexPlugins(resolved.codex, resolved.userHome, state, []) : []),
  ].filter((plugin) => plugin.state === "on");
  return off.flatMap(({ agent, pluginId, skill }) => {
    const folder = skill.folderName ?? path.basename(skill.directory);
    const plugin = plugins.find((item) => item.agent === agent && item.pluginId === pluginId);
    return plugin?.parts.skills.some((name) => name === folder || name === skill.name) ? [{ harness: agent, pluginId, packId: skill.packId, name: skill.name }] : [];
  });
}
