import fs from "node:fs";
import path from "node:path";
import { scanAgents } from "./agents.ts";
import { approvedNow, loadApprovals, type Approval } from "./approvals.ts";
import { AGENT_ROOTS, HOOK_ROOTS, normalizeHookEvent } from "./dedupe.ts";
import { frontMatterText, readFrontMatter, SKILL_MD_BYTES } from "./front-matter.ts";
import { HARNESSES, reloadLine } from "./harness-registry.ts";
import { buildInstalledInventory, normalizePath } from "./harness-state.ts";
import { harnessReports } from "./harnesses.ts";
import { parseJsonOrJsonc, scanHooks } from "./hooks.ts";
import { packFilesRoot, reachedThroughLink } from "./paths.ts";
import { packParts, type ExecPart, type Inventory, type PluginParts, type TextPart } from "./plugin-parts.ts";
import { discoverSkills } from "./skills.ts";
import { isSkillMember, loadPacks, loadProfiles, loadQuarantine, loadSwitches, profileSkills, rootSkills } from "./store.ts";
import type { AgentRecord, HarnessId, Homes, HookRecord, PackRecord, Profile, SkillRecord, SkillSwitch } from "./types.ts";

export type LoadoutItemKind = "skill" | "hook" | "agent" | "mcp" | "command";
export type LoadoutScope = "workspace" | "installed" | "profile" | "policy";
export type LoadoutResolution = "active" | "shadowed" | "duplicate" | "disabled" | "needs-approval" | "refused";

export const WORKSPACE_OVERRIDE_DIRS = [
  ".claude",
  ".agents",
  ".cursor",
  ".github/skills",
  ".opencode",
] as const;

export const TOKEN_METHOD =
  "Estimated as ceil(UTF-8 bytes / 4) for session-loaded description text (approximate; actual tokenizer varies by model).";

const MAX_READ_BYTES = 1024 * 1024;
const SKIP_DIRS = new Set([".git", "node_modules", ".trash", ".staging"]);
const KINDS: LoadoutItemKind[] = ["skill", "hook", "agent", "mcp", "command"];

// Workspace directory precedence per harness (matching HARNESSES.reads order for repo-local overrides).
const WORKSPACE_PRECEDENCE: Record<HarnessId, readonly string[]> = {
  claude: [".claude"],
  codex: [".agents"],
  antigravity: [".agents"],
  grok: [".agents", ".claude", ".cursor"],
  pi: [".agents"],
  copilot: [".github/skills", ".agents"],
  kimi: [".agents", ".claude"],
  opencode: [".opencode", ".agents"],
  cursor: [".cursor"],
};

function workspacePrecedenceRank(harness: HarnessId, relDir: string): number {
  const order = WORKSPACE_PRECEDENCE[harness];
  const idx = order ? order.indexOf(relDir) : -1;
  return 10 + (idx >= 0 ? idx : 5);
}

// Workspace directory -> harnesses that load from it, in registry order.
const WORKSPACE_SKILL_READERS: Record<(typeof WORKSPACE_OVERRIDE_DIRS)[number], HarnessId[]> = {
  ".claude": ["claude", "grok", "kimi"],
  ".agents": ["codex", "antigravity", "grok", "pi", "copilot", "kimi", "opencode"],
  ".cursor": ["cursor", "grok"],
  ".github/skills": ["copilot"],
  ".opencode": ["opencode"],
};

const WORKSPACE_AGENT_READERS: Record<string, HarnessId[]> = {
  ".claude": ["claude", "grok"],
  ".cursor": ["cursor", "grok"],
  ".opencode": ["opencode"],
  ".agents": ["codex", "grok", "opencode"],
};

const WORKSPACE_COMMAND_READERS: Record<string, HarnessId[]> = {
  ".claude": ["claude", "grok"],
  ".cursor": ["cursor", "grok"],
  ".opencode": ["opencode"],
};

const WORKSPACE_HOOK_READERS: Record<string, HarnessId[]> = {
  ".claude": ["claude", "grok"],
  ".cursor": ["cursor", "grok"],
  ".opencode": ["opencode"],
};

const WORKSPACE_MCP_READERS: Record<string, HarnessId[]> = {
  ".claude": ["claude", "grok"],
  ".cursor": ["cursor", "grok"],
  ".opencode": ["opencode"],
};

export interface RawLoadoutEntry {
  id: string;
  identityKey: string;
  kind: LoadoutItemKind;
  name: string;
  scope: LoadoutScope;
  sourceLabel: string;
  sourcePath: string;
  rootId: string;
  precedenceRank: number;
  eligible: boolean;
  ineligibleResolution?: "disabled" | "needs-approval" | "refused";
  statusDetail?: string;
  descriptionBytes: number;
  descriptionTokens: number;
  totalFileBytes: number;
  totalFileTokens: number;
  costSource: string;
  event?: string;
  matcher?: string;
  agentKind?: "agent" | "persona";
  profileName?: string;
  packId?: string;
  transport?: string;
  commandSummary?: string;
  reloadStatus: string;
}

export interface LoadoutEntry {
  id: string;
  kind: LoadoutItemKind;
  name: string;
  scope: LoadoutScope;
  sourceLabel: string;
  sourcePath: string;
  rootId: string;
  precedenceRank: number;
  resolution: LoadoutResolution;
  winnerId?: string;
  winnerReason?: string;
  shadowedBy?: string;
  statusDetail?: string;
  descriptionBytes: number;
  descriptionTokens: number;
  totalFileBytes: number;
  totalFileTokens: number;
  costSource: string;
  event?: string;
  matcher?: string;
  agentKind?: "agent" | "persona";
  profileName?: string;
  packId?: string;
  transport?: string;
  commandSummary?: string;
  reloadStatus: string;
  activeOnSession: boolean;
}

export interface LoadoutKindTotals {
  loaded: number;
  active: number;
  shadowed: number;
  duplicate: number;
  disabled: number;
  needsApproval: number;
  refused: number;
  descriptionBytes: number;
  descriptionTokens: number;
  totalFileBytes: number;
  totalFileTokens: number;
}

export interface LoadoutTotals extends LoadoutKindTotals {
  byKind: Record<LoadoutItemKind, LoadoutKindTotals>;
}

export interface LoadoutProfileImpact {
  name: string;
  currentlyOn: boolean;
  deltaLoadedCount: number;
  deltaDescriptionBytes: number;
  deltaDescriptionTokens: number;
  deltaTotalFileBytes: number;
  deltaTotalFileTokens: number;
  projectedLoadedCount: number;
  projectedDescriptionBytes: number;
  projectedDescriptionTokens: number;
  addedItems: number;
  removedItems: number;
  newlyShadowed: number;
  unshadowed: number;
}

export interface AgentLoadout {
  harness: HarnessId;
  label: string;
  short: string;
  display: string;
  folderFound: boolean;
  paused: boolean;
  reload: string;
  reloadStatus: "active" | "pending" | "paused" | "not-detected";
  reloadDetail: string;
  reads: string[];
  workspaceDirsRead: string[];
  entries: LoadoutEntry[];
  totals: LoadoutTotals;
  profileImpacts: LoadoutProfileImpact[];
}

export interface LoadoutWarning {
  path?: string;
  scope: "workspace" | "user" | "library";
  message: string;
}

export interface LoadoutReport {
  generatedAt: string;
  readOnly: true;
  tokenMethod: string;
  workspace: {
    path: string;
    exists: boolean;
    detectedDirs: string[];
    warnings: LoadoutWarning[];
  } | null;
  agents: AgentLoadout[];
  profiles: Array<{ name: string; on: boolean; memberCount: number }>;
  warnings: LoadoutWarning[];
  summary: {
    totalAgents: number;
    detectedAgents: number;
    totalLoadedItems: number;
    totalDescriptionBytes: number;
    totalDescriptionTokens: number;
    totalShadowed: number;
    totalDuplicates: number;
  };
}

export interface ComputeLoadoutOptions {
  workspaceDir?: string;
  pendingReloads?: string[];
  // Optional pre-loaded data for fast tests or reusing existing reads; never mutates anything.
  installedSkills?: SkillRecord[];
  hooks?: HookRecord[];
  agents?: AgentRecord[];
}

export function estimateTokens(utf8Bytes: number): number {
  if (utf8Bytes <= 0 || !Number.isFinite(utf8Bytes)) return 0;
  return Math.ceil(utf8Bytes / 4);
}

export function textCost(text: string): { bytes: number; tokens: number } {
  const bytes = Buffer.byteLength(text, "utf8");
  return { bytes, tokens: estimateTokens(bytes) };
}

function cmpCode(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

const SCOPE_ORDER: Record<LoadoutScope, number> = {
  policy: 0,
  workspace: 1,
  installed: 2,
  profile: 3,
};

const KIND_ORDER: Record<LoadoutItemKind, number> = {
  skill: 0,
  hook: 1,
  agent: 2,
  mcp: 3,
  command: 4,
};

function emptyKindTotals(): LoadoutKindTotals {
  return {
    loaded: 0,
    active: 0,
    shadowed: 0,
    duplicate: 0,
    disabled: 0,
    needsApproval: 0,
    refused: 0,
    descriptionBytes: 0,
    descriptionTokens: 0,
    totalFileBytes: 0,
    totalFileTokens: 0,
  };
}

export function summarizeLoadoutEntries(entries: readonly LoadoutEntry[]): LoadoutTotals {
  const byKind: Record<LoadoutItemKind, LoadoutKindTotals> = {
    skill: emptyKindTotals(),
    hook: emptyKindTotals(),
    agent: emptyKindTotals(),
    mcp: emptyKindTotals(),
    command: emptyKindTotals(),
  };
  const overall = emptyKindTotals();
  for (const entry of entries) {
    const bucket = byKind[entry.kind];
    if (entry.resolution === "active") {
      bucket.active++;
      bucket.loaded++;
      overall.active++;
      overall.loaded++;
    } else if (entry.resolution === "duplicate") {
      bucket.duplicate++;
      bucket.loaded++;
      overall.duplicate++;
      overall.loaded++;
    } else if (entry.resolution === "shadowed") {
      bucket.shadowed++;
      overall.shadowed++;
    } else if (entry.resolution === "disabled") {
      bucket.disabled++;
      overall.disabled++;
    } else if (entry.resolution === "needs-approval") {
      bucket.needsApproval++;
      overall.needsApproval++;
    } else if (entry.resolution === "refused") {
      bucket.refused++;
      overall.refused++;
    }
    if (entry.activeOnSession) {
      bucket.descriptionBytes += entry.descriptionBytes;
      bucket.descriptionTokens += entry.descriptionTokens;
      bucket.totalFileBytes += entry.totalFileBytes;
      bucket.totalFileTokens += entry.totalFileTokens;
      overall.descriptionBytes += entry.descriptionBytes;
      overall.descriptionTokens += entry.descriptionTokens;
      overall.totalFileBytes += entry.totalFileBytes;
      overall.totalFileTokens += entry.totalFileTokens;
    }
  }
  return { ...overall, byKind };
}

function compareRawCandidates(a: RawLoadoutEntry, b: RawLoadoutEntry): number {
  return (
    a.precedenceRank - b.precedenceRank ||
    SCOPE_ORDER[a.scope] - SCOPE_ORDER[b.scope] ||
    cmpCode(a.rootId, b.rootId) ||
    cmpCode(a.sourcePath, b.sourcePath) ||
    cmpCode(a.id, b.id)
  );
}

// Pure, order-independent winner resolution. Ineligible entries (disabled, needs-approval, refused)
// never load and never shadow eligible entries. Among eligible entries sharing an identityKey,
// strictly lower precedenceRank wins and higher ranks are shadowed; equal precedenceRank entries
// both remain loaded with subsequent ones flagged as duplicate so collisions are visible.
export function resolveLoadoutEntries(rawEntries: readonly RawLoadoutEntry[]): LoadoutEntry[] {
  const byKey = new Map<string, RawLoadoutEntry[]>();
  for (const item of rawEntries) {
    const group = byKey.get(item.identityKey);
    if (group) group.push(item);
    else byKey.set(item.identityKey, [item]);
  }

  const resolved: LoadoutEntry[] = [];
  for (const group of byKey.values()) {
    const eligible = group.filter((item) => item.eligible).sort(compareRawCandidates);
    const ineligible = group.filter((item) => !item.eligible).sort(compareRawCandidates);
    const winner = eligible[0];

    if (winner) {
      resolved.push(toResolvedEntry(winner, "active", true));
      for (let i = 1; i < eligible.length; i++) {
        const candidate = eligible[i];
        if (candidate.precedenceRank === winner.precedenceRank) {
          resolved.push(
            toResolvedEntry(candidate, "duplicate", true, {
              winnerId: winner.id,
              shadowedBy: winner.sourceLabel,
              winnerReason: `Same precedence as ${winner.sourceLabel}; both can load`,
            }),
          );
        } else {
          resolved.push(
            toResolvedEntry(candidate, "shadowed", false, {
              winnerId: winner.id,
              shadowedBy: winner.sourceLabel,
              winnerReason: `Overridden by higher-precedence ${winner.sourceLabel}`,
            }),
          );
        }
      }
    }

    for (const candidate of ineligible) {
      const resolution = candidate.ineligibleResolution ?? "disabled";
      resolved.push(toResolvedEntry(candidate, resolution, false));
    }
  }

  resolved.sort(
    (a, b) =>
      KIND_ORDER[a.kind] - KIND_ORDER[b.kind] ||
      resolutionOrder(a.resolution) - resolutionOrder(b.resolution) ||
      cmpCode(a.name.toLowerCase(), b.name.toLowerCase()) ||
      a.precedenceRank - b.precedenceRank ||
      cmpCode(a.sourcePath, b.sourcePath) ||
      cmpCode(a.id, b.id),
  );
  return resolved;
}

function resolutionOrder(resolution: LoadoutResolution): number {
  switch (resolution) {
    case "active": return 0;
    case "duplicate": return 1;
    case "shadowed": return 2;
    case "needs-approval": return 3;
    case "refused": return 4;
    case "disabled": return 5;
  }
}

function toResolvedEntry(
  raw: RawLoadoutEntry,
  resolution: LoadoutResolution,
  activeOnSession: boolean,
  extra?: { winnerId?: string; shadowedBy?: string; winnerReason?: string },
): LoadoutEntry {
  return {
    id: raw.id,
    kind: raw.kind,
    name: raw.name,
    scope: raw.scope,
    sourceLabel: raw.sourceLabel,
    sourcePath: raw.sourcePath,
    rootId: raw.rootId,
    precedenceRank: raw.precedenceRank,
    resolution,
    ...(extra?.winnerId ? { winnerId: extra.winnerId } : {}),
    ...(extra?.shadowedBy ? { shadowedBy: extra.shadowedBy } : {}),
    ...(extra?.winnerReason ? { winnerReason: extra.winnerReason } : {}),
    ...(raw.statusDetail ? { statusDetail: raw.statusDetail } : {}),
    descriptionBytes: raw.descriptionBytes,
    descriptionTokens: raw.descriptionTokens,
    totalFileBytes: raw.totalFileBytes,
    totalFileTokens: raw.totalFileTokens,
    costSource: raw.costSource,
    ...(raw.event ? { event: raw.event } : {}),
    ...(raw.matcher ? { matcher: raw.matcher } : {}),
    ...(raw.agentKind ? { agentKind: raw.agentKind } : {}),
    ...(raw.profileName ? { profileName: raw.profileName } : {}),
    ...(raw.packId ? { packId: raw.packId } : {}),
    ...(raw.transport ? { transport: raw.transport } : {}),
    ...(raw.commandSummary ? { commandSummary: raw.commandSummary } : {}),
    reloadStatus: raw.reloadStatus,
    activeOnSession,
  };
}

function computeImpact(
  profileName: string,
  currentlyOn: boolean,
  baseline: readonly LoadoutEntry[],
  baselineTotals: LoadoutTotals,
  projected: readonly LoadoutEntry[],
  projectedTotals: LoadoutTotals,
): LoadoutProfileImpact {
  const baseById = new Map(baseline.map((entry) => [entry.id, entry]));
  const projById = new Map(projected.map((entry) => [entry.id, entry]));
  let addedItems = 0;
  let removedItems = 0;
  let newlyShadowed = 0;
  let unshadowed = 0;

  for (const [id, proj] of projById) {
    const prev = baseById.get(id);
    if (!prev) {
      if (proj.activeOnSession) addedItems++;
      continue;
    }
    if (!prev.activeOnSession && proj.activeOnSession) {
      if (prev.resolution === "shadowed") unshadowed++;
      else addedItems++;
    } else if (prev.activeOnSession && !proj.activeOnSession) {
      if (proj.resolution === "shadowed") newlyShadowed++;
      else removedItems++;
    }
  }
  for (const [id, prev] of baseById) {
    if (!projById.has(id) && prev.activeOnSession) removedItems++;
  }

  return {
    name: profileName,
    currentlyOn,
    deltaLoadedCount: projectedTotals.loaded - baselineTotals.loaded,
    deltaDescriptionBytes: projectedTotals.descriptionBytes - baselineTotals.descriptionBytes,
    deltaDescriptionTokens: projectedTotals.descriptionTokens - baselineTotals.descriptionTokens,
    deltaTotalFileBytes: projectedTotals.totalFileBytes - baselineTotals.totalFileBytes,
    deltaTotalFileTokens: projectedTotals.totalFileTokens - baselineTotals.totalFileTokens,
    projectedLoadedCount: projectedTotals.loaded,
    projectedDescriptionBytes: projectedTotals.descriptionBytes,
    projectedDescriptionTokens: projectedTotals.descriptionTokens,
    addedItems,
    removedItems,
    newlyShadowed,
    unshadowed,
  };
}

function safeReadUtf8(filePath: string, maxBytes = MAX_READ_BYTES, warnings?: LoadoutWarning[], scope: LoadoutWarning["scope"] = "user"): { text: string; size: number } | null {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return null;
    if (stat.size > maxBytes) {
      const fd = fs.openSync(filePath, "r");
      try {
        const buf = Buffer.alloc(maxBytes);
        const bytesRead = fs.readSync(fd, buf, 0, maxBytes, 0);
        return { text: buf.subarray(0, bytesRead).toString("utf8"), size: stat.size };
      } finally {
        fs.closeSync(fd);
      }
    }
    const buf = fs.readFileSync(filePath);
    return { text: buf.toString("utf8"), size: buf.byteLength };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOENT" && code !== "ENOTDIR") {
      warnings?.push({ path: filePath, scope, message: `Could not read ${path.basename(filePath)}: ${code ?? String(error)}` });
    }
    return null;
  }
}

function skillCosts(skillFile: string, fallbackName: string, warnings: LoadoutWarning[], scope: LoadoutWarning["scope"]): {
  name: string;
  descriptionBytes: number;
  descriptionTokens: number;
  totalFileBytes: number;
  totalFileTokens: number;
  costSource: string;
} {
  const read = safeReadUtf8(skillFile, SKILL_MD_BYTES, warnings, scope);
  if (!read) {
    const desc = textCost(fallbackName);
    return {
      name: fallbackName,
      descriptionBytes: desc.bytes,
      descriptionTokens: desc.tokens,
      totalFileBytes: desc.bytes,
      totalFileTokens: desc.tokens,
      costSource: "name only (SKILL.md unreadable)",
    };
  }
  const matter = readFrontMatter(read.text);
  const name = frontMatterText(matter, "name") ?? fallbackName;
  const description = frontMatterText(matter, "description");
  const descText = description ? `${name}: ${description}` : name;
  const desc = textCost(descText);
  return {
    name,
    descriptionBytes: desc.bytes,
    descriptionTokens: desc.tokens,
    totalFileBytes: read.size,
    totalFileTokens: estimateTokens(read.size),
    costSource: description ? "name + description" : "name only",
  };
}

function markdownPartCosts(text: string, size: number, fallbackName: string): {
  name: string;
  descriptionBytes: number;
  descriptionTokens: number;
  totalFileBytes: number;
  totalFileTokens: number;
  costSource: string;
} {
  const matter = readFrontMatter(text);
  const name = frontMatterText(matter, "name") ?? fallbackName;
  const description = frontMatterText(matter, "description");
  const model = frontMatterText(matter, "model");
  let bodyFirstLine = "";
  if (!description) {
    const stripped = text.replace(/^\uFEFF?---[ \t]*\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/, "");
    bodyFirstLine = stripped.split(/\r?\n/).map((line) => line.replace(/^#+\s*/, "").trim()).find(Boolean) ?? "";
  }
  const summary = description || bodyFirstLine;
  const parts = [summary ? `${name}: ${summary}` : name, model ? `model: ${model}` : ""].filter(Boolean);
  const desc = textCost(parts.join(" "));
  return {
    name,
    descriptionBytes: desc.bytes,
    descriptionTokens: desc.tokens,
    totalFileBytes: size,
    totalFileTokens: estimateTokens(size),
    costSource: description ? "name + description" : bodyFirstLine ? "name + first line" : "name only",
  };
}

function redactUrlForDisplay(raw: string): string {
  try {
    const parsed = new URL(raw);
    return `${parsed.protocol}//${parsed.host}${parsed.pathname}`;
  } catch {
    return "remote URL";
  }
}

function redactMcpMetadata(
  name: string,
  entry: Record<string, unknown>,
  fallbackHost?: string | null,
): { transport: string; summary: string; costText: string; redactedBytes: number } {
  const urlRaw = typeof entry.url === "string" ? entry.url
    : typeof entry.serverUrl === "string" ? entry.serverUrl
    : typeof entry.httpUrl === "string" ? entry.httpUrl
    : null;
  const hasCommand = typeof entry.command === "string" && entry.command.trim().length > 0;
  const transport = typeof entry.type === "string" && entry.type.trim()
    ? entry.type.trim()
    : hasCommand ? "stdio" : urlRaw || fallbackHost ? "http" : "unknown";
  const envCount = entry.env && typeof entry.env === "object" && !Array.isArray(entry.env) ? Object.keys(entry.env).length : 0;
  const headerObj = entry.headers ?? entry.http_headers;
  const headerCount = headerObj && typeof headerObj === "object" && !Array.isArray(headerObj) ? Object.keys(headerObj).length : 0;
  const details: string[] = [];
  if (hasCommand) {
    const base = path.basename(String(entry.command).trim());
    const argCount = Array.isArray(entry.args) ? entry.args.length : 0;
    details.push(argCount > 0 ? `${base} (${argCount} args)` : base);
  } else if (urlRaw) {
    details.push(redactUrlForDisplay(urlRaw));
  } else if (fallbackHost) {
    details.push(fallbackHost);
  }
  if (envCount > 0) details.push(`${envCount} env redacted`);
  if (headerCount > 0) details.push(`${headerCount} header redacted`);
  const summary = details.join(" · ") || transport;
  const safeObj = {
    name,
    transport,
    ...(hasCommand ? { command: path.basename(String(entry.command).trim()), argCount: Array.isArray(entry.args) ? entry.args.length : 0 } : {}),
    ...(urlRaw ? { url: redactUrlForDisplay(urlRaw) } : {}),
    ...(envCount > 0 ? { envVars: envCount } : {}),
    ...(headerCount > 0 ? { headers: headerCount } : {}),
  };
  const redactedJson = JSON.stringify(safeObj);
  return {
    transport,
    summary,
    costText: `${name} (${transport}): ${summary}`,
    redactedBytes: Buffer.byteLength(redactedJson, "utf8"),
  };
}

function hookSafeSummary(hook: { kind: string; event: string; matcher?: string; command?: string; url?: string; host?: string | null; argv?: string[] }): string {
  if (hook.kind === "http") {
    const target = hook.host || (hook.url ? redactUrlForDisplay(hook.url) : "http");
    return `${hook.event}${hook.matcher ? ` [${hook.matcher}]` : ""} http -> ${target}`;
  }
  const cmd = hook.command ? path.basename(hook.command.split(/\s+/)[0] ?? hook.command) : hook.argv?.[0] ? path.basename(hook.argv[0]) : hook.kind;
  return `${hook.event}${hook.matcher ? ` [${hook.matcher}]` : ""} ${cmd}`;
}

function hookIdentityKey(event: string, matcher: string | undefined, kind: string, target: string): string {
  const normEvent = normalizeHookEvent(event || "hook");
  const normMatcher = (matcher ?? "").trim().toLowerCase();
  const normTarget = target.trim().replace(/\s+/g, " ").toLowerCase();
  return `hook:${normEvent}:${normMatcher}:${kind}:${normTarget}`;
}

function walkMarkdownFiles(dir: string, warnings: LoadoutWarning[], scope: LoadoutWarning["scope"], baseDir = dir): Array<{ file: string; rel: string }> {
  const out: Array<{ file: string; rel: string }> = [];
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => cmpCode(a.name, b.name));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOENT" && code !== "ENOTDIR") {
      warnings.push({ path: dir, scope, message: `Could not list ${path.basename(dir)}: ${code ?? String(error)}` });
    }
    return out;
  }
  for (const entry of entries) {
    if (entry.name.startsWith(".") || SKIP_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (reachedThroughLink(full, baseDir)) continue;
    if (entry.isDirectory()) {
      out.push(...walkMarkdownFiles(full, warnings, scope, baseDir));
    } else if (entry.isFile() && entry.name.toLowerCase().endsWith(".md")) {
      out.push({ file: full, rel: path.relative(baseDir, full).split(path.sep).join("/") });
    }
  }
  return out;
}

interface WorkspaceScan {
  path: string;
  exists: boolean;
  detectedDirs: string[];
  warnings: LoadoutWarning[];
  entriesByHarness: Map<HarnessId, RawLoadoutEntry[]>;
  dirsByHarness: Map<HarnessId, Set<string>>;
}

function pushToMap<K, V>(map: Map<K, V[]>, key: K, value: V): void {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}

function addDir(map: Map<HarnessId, Set<string>>, harness: HarnessId, dir: string): void {
  const set = map.get(harness);
  if (set) set.add(dir);
  else map.set(harness, new Set([dir]));
}

function safeIsDir(target: string): boolean {
  try {
    return fs.statSync(target).isDirectory();
  } catch {
    return false;
  }
}

function scanWorkspaceOverrides(workspaceDir: string): WorkspaceScan {
  const warnings: LoadoutWarning[] = [];
  const entriesByHarness = new Map<HarnessId, RawLoadoutEntry[]>();
  const dirsByHarness = new Map<HarnessId, Set<string>>();
  const detectedDirs: string[] = [];
  const resolved = path.resolve(workspaceDir);

  if (!safeIsDir(resolved)) {
    warnings.push({
      path: resolved,
      scope: "workspace",
      message: fs.existsSync(resolved)
        ? "Workspace path is not a folder"
        : "Workspace folder does not exist",
    });
    return { path: resolved, exists: false, detectedDirs, warnings, entriesByHarness, dirsByHarness };
  }

  for (const relDir of WORKSPACE_OVERRIDE_DIRS) {
    const fullDir = path.join(resolved, ...relDir.split("/"));
    if (!safeIsDir(fullDir)) continue;
    detectedDirs.push(relDir);

    const skillDir = relDir === ".github/skills" ? fullDir : path.join(fullDir, "skills");
    if (safeIsDir(skillDir)) {
      const skills = discoverSkills(skillDir, `workspace:${relDir}`, "workspace", false);
      const readers = WORKSPACE_SKILL_READERS[relDir];
      for (const h of readers) addDir(dirsByHarness, h, relDir);
      for (const skill of skills) {
        const rel = skill.relativePath ?? path.basename(skill.directory);
        const costs = skillCosts(path.join(skill.directory, "SKILL.md"), skill.name, warnings, "workspace");
        for (const harness of readers) {
          pushToMap(entriesByHarness, harness, {
            id: `ws:${harness}:skill:${relDir}:${rel}`,
            identityKey: `skill:${costs.name.toLowerCase()}`,
            kind: "skill",
            name: costs.name,
            scope: "workspace",
            sourceLabel: `${relDir === ".github/skills" ? ".github/skills" : `${relDir}/skills`}/${rel}`,
            sourcePath: skill.directory,
            rootId: `ws:${relDir}`,
            precedenceRank: workspacePrecedenceRank(harness, relDir),
            eligible: true,
            descriptionBytes: costs.descriptionBytes,
            descriptionTokens: costs.descriptionTokens,
            totalFileBytes: costs.totalFileBytes,
            totalFileTokens: costs.totalFileTokens,
            costSource: costs.costSource,
            reloadStatus: "Workspace override (next session)",
          });
        }
      }
    }

    const agentReaders = WORKSPACE_AGENT_READERS[relDir];
    if (agentReaders) {
      const agentSubdirs = relDir === ".opencode" ? ["agents", "agent"] : ["agents"];
      for (const sub of agentSubdirs) {
        const agentDir = path.join(fullDir, sub);
        if (!safeIsDir(agentDir)) continue;
        for (const h of agentReaders) addDir(dirsByHarness, h, relDir);
        for (const item of walkMarkdownFiles(agentDir, warnings, "workspace")) {
          const read = safeReadUtf8(item.file, MAX_READ_BYTES, warnings, "workspace");
          if (!read) continue;
          const fallbackName = path.basename(item.rel).replace(/\.md$/i, "");
          const costs = markdownPartCosts(read.text, read.size, fallbackName);
          for (const harness of agentReaders) {
            pushToMap(entriesByHarness, harness, {
              id: `ws:${harness}:agent:${relDir}:${sub}/${item.rel}`,
              identityKey: `agent:${costs.name.toLowerCase()}`,
              kind: "agent",
              name: costs.name,
              scope: "workspace",
              sourceLabel: `${relDir}/${sub}/${item.rel}`,
              sourcePath: item.file,
              rootId: `ws:${relDir}`,
              precedenceRank: workspacePrecedenceRank(harness, relDir),
              eligible: true,
              agentKind: "agent",
              descriptionBytes: costs.descriptionBytes,
              descriptionTokens: costs.descriptionTokens,
              totalFileBytes: costs.totalFileBytes,
              totalFileTokens: costs.totalFileTokens,
              costSource: costs.costSource,
              reloadStatus: "Workspace override (next session)",
            });
          }
        }
      }
    }

    const cmdReaders = WORKSPACE_COMMAND_READERS[relDir];
    if (cmdReaders) {
      const cmdSubdirs = relDir === ".opencode" ? ["commands", "command"] : ["commands"];
      for (const sub of cmdSubdirs) {
        const cmdDir = path.join(fullDir, sub);
        if (!safeIsDir(cmdDir)) continue;
        for (const h of cmdReaders) addDir(dirsByHarness, h, relDir);
        for (const item of walkMarkdownFiles(cmdDir, warnings, "workspace")) {
          const read = safeReadUtf8(item.file, MAX_READ_BYTES, warnings, "workspace");
          if (!read) continue;
          const cmdName = item.rel.replace(/\.md$/i, "").split("/").join(":");
          const costs = markdownPartCosts(read.text, read.size, cmdName);
          for (const harness of cmdReaders) {
            pushToMap(entriesByHarness, harness, {
              id: `ws:${harness}:command:${relDir}:${sub}/${item.rel}`,
              identityKey: `command:${cmdName.toLowerCase()}`,
              kind: "command",
              name: cmdName,
              scope: "workspace",
              sourceLabel: `${relDir}/${sub}/${item.rel}`,
              sourcePath: item.file,
              rootId: `ws:${relDir}`,
              precedenceRank: workspacePrecedenceRank(harness, relDir),
              eligible: true,
              descriptionBytes: costs.descriptionBytes,
              descriptionTokens: costs.descriptionTokens,
              totalFileBytes: costs.totalFileBytes,
              totalFileTokens: costs.totalFileTokens,
              costSource: costs.costSource,
              reloadStatus: "Workspace override (next session)",
            });
          }
        }
      }
    }

    const hookReaders = WORKSPACE_HOOK_READERS[relDir];
    if (hookReaders) {
      const hookFiles = relDir === ".claude"
        ? ["settings.json", "settings.local.json"]
        : relDir === ".cursor"
          ? ["hooks.json"]
          : [];
      for (const hf of hookFiles) {
        const filePath = path.join(fullDir, hf);
        const read = safeReadUtf8(filePath, MAX_READ_BYTES, warnings, "workspace");
        if (!read) continue;
        const parsed = parseJsonOrJsonc(read.text);
        const obj = parsed?.value && typeof parsed.value === "object" && !Array.isArray(parsed.value)
          ? (parsed.value as Record<string, unknown>)
          : null;
        const hooksObj = obj?.hooks && typeof obj.hooks === "object" && !Array.isArray(obj.hooks)
          ? (obj.hooks as Record<string, unknown>)
          : relDir === ".cursor" && obj ? obj : null;
        if (!hooksObj) continue;
        for (const h of hookReaders) addDir(dirsByHarness, h, relDir);
        const rank = hf === "settings.local.json" ? 9 : 10;
        addWorkspaceHooksFromObject(hooksObj, relDir, hf, filePath, rank, hookReaders, entriesByHarness);
      }
    }

    const mcpReaders = WORKSPACE_MCP_READERS[relDir];
    if (mcpReaders) {
      const mcpCandidates = relDir === ".opencode"
        ? [{ file: "opencode.json", key: "mcp" }, { file: "opencode.jsonc", key: "mcp" }]
        : [{ file: "mcp.json", key: "mcpServers" }];
      for (const cand of mcpCandidates) {
        const filePath = path.join(fullDir, cand.file);
        const read = safeReadUtf8(filePath, MAX_READ_BYTES, warnings, "workspace");
        if (!read) continue;
        const parsed = parseJsonOrJsonc(read.text);
        const obj = parsed?.value && typeof parsed.value === "object" && !Array.isArray(parsed.value)
          ? (parsed.value as Record<string, unknown>)
          : null;
        const servers = obj?.[cand.key] && typeof obj[cand.key] === "object" && !Array.isArray(obj[cand.key])
          ? (obj[cand.key] as Record<string, unknown>)
          : null;
        if (!servers) continue;
        for (const h of mcpReaders) addDir(dirsByHarness, h, relDir);
        for (const [name, rawVal] of Object.entries(servers)) {
          if (!rawVal || typeof rawVal !== "object" || Array.isArray(rawVal)) continue;
          const meta = redactMcpMetadata(name, rawVal as Record<string, unknown>);
          const desc = textCost(meta.costText);
          for (const harness of mcpReaders) {
            pushToMap(entriesByHarness, harness, {
              id: `ws:${harness}:mcp:${relDir}:${cand.file}:${name}`,
              identityKey: `mcp:${name.toLowerCase()}`,
              kind: "mcp",
              name,
              scope: "workspace",
              sourceLabel: `${relDir}/${cand.file}`,
              sourcePath: filePath,
              rootId: `ws:${relDir}`,
              precedenceRank: workspacePrecedenceRank(harness, relDir),
              eligible: true,
              transport: meta.transport,
              commandSummary: meta.summary,
              descriptionBytes: desc.bytes,
              descriptionTokens: desc.tokens,
              totalFileBytes: meta.redactedBytes,
              totalFileTokens: estimateTokens(meta.redactedBytes),
              costSource: "MCP config metadata (env/headers redacted)",
              reloadStatus: "Workspace override (next session)",
            });
          }
        }
      }
    }
  }

  // Also preview repo-root .mcp.json read-only when present (Claude Code / Grok Build).
  const rootMcp = path.join(resolved, ".mcp.json");
  const rootMcpRead = safeReadUtf8(rootMcp, MAX_READ_BYTES, warnings, "workspace");
  if (rootMcpRead) {
    const parsed = parseJsonOrJsonc(rootMcpRead.text);
    const obj = parsed?.value && typeof parsed.value === "object" && !Array.isArray(parsed.value)
      ? (parsed.value as Record<string, unknown>)
      : null;
    const servers = obj?.mcpServers && typeof obj.mcpServers === "object" && !Array.isArray(obj.mcpServers)
      ? (obj.mcpServers as Record<string, unknown>)
      : null;
    if (servers) {
      for (const [name, rawVal] of Object.entries(servers)) {
        if (!rawVal || typeof rawVal !== "object" || Array.isArray(rawVal)) continue;
        const meta = redactMcpMetadata(name, rawVal as Record<string, unknown>);
        const desc = textCost(meta.costText);
        for (const harness of ["claude", "grok"]) {
          pushToMap(entriesByHarness, harness, {
            id: `ws:${harness}:mcp:root:.mcp.json:${name}`,
            identityKey: `mcp:${name.toLowerCase()}`,
            kind: "mcp",
            name,
            scope: "workspace",
            sourceLabel: ".mcp.json",
            sourcePath: rootMcp,
            rootId: "ws:.mcp.json",
            precedenceRank: 10,
            eligible: true,
            transport: meta.transport,
            commandSummary: meta.summary,
            descriptionBytes: desc.bytes,
            descriptionTokens: desc.tokens,
            totalFileBytes: meta.redactedBytes,
            totalFileTokens: estimateTokens(meta.redactedBytes),
            costSource: "MCP config metadata (env/headers redacted)",
            reloadStatus: "Workspace override (next session)",
          });
        }
      }
    }
  }

  return { path: resolved, exists: true, detectedDirs, warnings, entriesByHarness, dirsByHarness };
}

function addWorkspaceHooksFromObject(
  hooksObj: Record<string, unknown>,
  relDir: string,
  fileName: string,
  filePath: string,
  precedenceRank: number,
  readers: HarnessId[],
  entriesByHarness: Map<HarnessId, RawLoadoutEntry[]>,
): void {
  for (const [event, value] of Object.entries(hooksObj)) {
    if (!Array.isArray(value)) continue;
    value.forEach((group, gIdx) => {
      if (!group || typeof group !== "object" || Array.isArray(group)) return;
      const g = group as Record<string, unknown>;
      const matcher = typeof g.matcher === "string" ? g.matcher : undefined;
      const hookList = Array.isArray(g.hooks) ? g.hooks : [g];
      hookList.forEach((item, hIdx) => {
        if (!item || typeof item !== "object" || Array.isArray(item)) return;
        const h = item as Record<string, unknown>;
        const kind = typeof h.type === "string" ? h.type : typeof h.url === "string" ? "http" : "command";
        const command = typeof h.command === "string" ? h.command : undefined;
        const url = typeof h.url === "string" ? h.url : undefined;
        if (!command && !url) return;
        const summary = hookSafeSummary({ kind, event, matcher, command, url });
        const desc = textCost(summary);
        const target = command ?? (url ? redactUrlForDisplay(url) : "");
        const safeJson = JSON.stringify({ event, ...(matcher ? { matcher } : {}), kind, target: url ? redactUrlForDisplay(url) : path.basename((command ?? "").split(/\s+/)[0] ?? "") });
        const safeBytes = Buffer.byteLength(safeJson, "utf8");
        for (const harness of readers) {
          pushToMap(entriesByHarness, harness, {
            id: `ws:${harness}:hook:${relDir}:${fileName}:${event}:${gIdx}:${hIdx}`,
            identityKey: hookIdentityKey(event, matcher, kind, target),
            kind: "hook",
            name: `${event}${matcher ? ` (${matcher})` : ""}`,
            scope: "workspace",
            sourceLabel: `${relDir}/${fileName}`,
            sourcePath: filePath,
            rootId: `ws:${relDir}`,
            precedenceRank,
            eligible: true,
            event,
            ...(matcher ? { matcher } : {}),
            commandSummary: summary,
            descriptionBytes: desc.bytes,
            descriptionTokens: desc.tokens,
            totalFileBytes: safeBytes,
            totalFileTokens: estimateTokens(safeBytes),
            costSource: "hook declaration (redacted)",
            reloadStatus: "Workspace override (next session)",
          });
        }
      });
    });
  }
}

function harnessSupportsProfiles(harnessId: HarnessId): boolean {
  const spec = HARNESSES.find((item) => item.id === harnessId);
  return Boolean(spec && spec.profile !== "none");
}

function buildProfileEntriesForHarness(
  harness: HarnessId,
  profiles: readonly Profile[],
  packsById: Map<string, PackRecord>,
  partsByPack: Map<string, PluginParts[]>,
  switches: readonly SkillSwitch[],
  approvals: Approval[],
  reloadText: string,
  warnings: LoadoutWarning[],
): RawLoadoutEntry[] {
  if (!harnessSupportsProfiles(harness)) return [];
  const out: RawLoadoutEntry[] = [];
  const packs = [...packsById.values()];
  const disabledBySwitch = (packId: string, name: string, rel?: string) =>
    switches.some(
      (sw) =>
        sw.packId === packId &&
        sw.name === name &&
        !sw.enabled &&
        (!sw.harness || sw.harness === harness) &&
        (!sw.relativePath || !rel || sw.relativePath === rel),
    );

  for (const profile of profiles) {
    if (!profile.on) continue;

    // 1. Skills from profile members
    let skills: SkillRecord[] = [];
    try {
      skills = profileSkills(profile, packs);
    } catch (error) {
      warnings.push({
        scope: "library",
        message: `Profile "${profile.name}": ${error instanceof Error ? error.message : String(error)}`,
      });
      // Continue reading individual valid members rather than dropping the whole profile.
      for (const member of profile.members) {
        if (!isSkillMember(member)) continue;
        const pack = packsById.get(member.packId);
        if (!pack || pack.libraryOnly) continue;
        const matches = member.skillName
          ? pack.skills.filter((s) => s.name === member.skillName && (!member.relativePath || s.relativePath === member.relativePath))
          : pack.skills;
        skills.push(...matches);
      }
    }
    for (const skill of skills) {
      const rel = skill.relativePath ?? path.basename(skill.directory);
      const costs = skillCosts(path.join(skill.directory, "SKILL.md"), skill.name, warnings, "library");
      const switchedOff = disabledBySwitch(skill.packId, skill.name, skill.relativePath);
      out.push({
        id: `profile:${profile.name}:skill:${skill.packId}:${rel}`,
        identityKey: `skill:${costs.name.toLowerCase()}`,
        kind: "skill",
        name: costs.name,
        scope: "profile",
        sourceLabel: `profile:${profile.name} (${skill.packId})`,
        sourcePath: skill.directory,
        rootId: `profile:${profile.name}`,
        precedenceRank: 40,
        eligible: !switchedOff,
        ...(!switchedOff ? {} : { ineligibleResolution: "disabled" as const, statusDetail: "Switched off in Packdeck" }),
        profileName: profile.name,
        packId: skill.packId,
        descriptionBytes: costs.descriptionBytes,
        descriptionTokens: costs.descriptionTokens,
        totalFileBytes: costs.totalFileBytes,
        totalFileTokens: costs.totalFileTokens,
        costSource: costs.costSource,
        reloadStatus: reloadText,
      });
    }

    // 2. Managed plugin parts (MCP servers, slash commands, subagents) carried by packs in this profile
    const profilePackIds = new Set<string>();
    for (const member of profile.members) {
      if (isSkillMember(member)) profilePackIds.add(member.packId);
    }
    for (const packId of profilePackIds) {
      const pluginParts = partsByPack.get(packId) ?? [];
      for (const group of pluginParts) {
        for (const server of group.servers) {
          out.push(execPartToMcpEntry(server, harness, profile.name, packId, approvals, reloadText));
        }
        for (const cmd of group.commands) {
          out.push(textPartToCommandEntry(cmd, harness, profile.name, packId, reloadText));
        }
        for (const agentPart of group.agents) {
          const text = agentPart.bytes.toString("utf8");
          const fallbackName = path.basename(agentPart.name).replace(/\.md$/i, "");
          const costs = markdownPartCosts(text, agentPart.bytes.byteLength, fallbackName);
          out.push({
            id: `profile:${profile.name}:agent:${packId}:${group.root}:${agentPart.name}`,
            identityKey: `agent:${costs.name.toLowerCase()}`,
            kind: "agent",
            name: costs.name,
            scope: "profile",
            sourceLabel: `profile:${profile.name} (${packId})`,
            sourcePath: `${packId}/${agentPart.file}`,
            rootId: `profile:${profile.name}`,
            precedenceRank: 40,
            eligible: true,
            agentKind: "agent",
            profileName: profile.name,
            packId,
            descriptionBytes: costs.descriptionBytes,
            descriptionTokens: costs.descriptionTokens,
            totalFileBytes: costs.totalFileBytes,
            totalFileTokens: costs.totalFileTokens,
            costSource: costs.costSource,
            reloadStatus: reloadText,
          });
        }
      }
    }
  }

  return out;
}

function execPartToMcpEntry(
  server: ExecPart,
  harness: HarnessId,
  profileName: string | undefined,
  packId: string,
  approvals: Approval[],
  reloadText: string,
): RawLoadoutEntry {
  const isApproved = approvedNow(approvals, server);
  const isRefused = server.refused !== null;
  const meta = redactMcpMetadata(server.key, server.entry, server.host);
  const desc = textCost(meta.costText);
  return {
    id: `${profileName ? `profile:${profileName}` : `lib:${packId}`}:mcp:${harness}:${server.id}`,
    identityKey: `mcp:${server.key.toLowerCase()}`,
    kind: "mcp",
    name: server.key,
    scope: "profile",
    sourceLabel: profileName ? `profile:${profileName} (${packId})` : `library:${packId}`,
    sourcePath: `${packId}/${server.config}`,
    rootId: profileName ? `profile:${profileName}` : `library:${packId}`,
    precedenceRank: 40,
    eligible: !isRefused && isApproved,
    ...(isRefused
      ? { ineligibleResolution: "refused" as const, statusDetail: `Refused: ${server.refused}` }
      : !isApproved
        ? { ineligibleResolution: "needs-approval" as const, statusDetail: "Needs exact-byte approval before loading" }
        : {}),
    ...(profileName ? { profileName } : {}),
    packId,
    transport: meta.transport,
    commandSummary: meta.summary,
    descriptionBytes: desc.bytes,
    descriptionTokens: desc.tokens,
    totalFileBytes: meta.redactedBytes,
    totalFileTokens: estimateTokens(meta.redactedBytes),
    costSource: "MCP config metadata (env/headers redacted)",
    reloadStatus: reloadText,
  };
}

function textPartToCommandEntry(
  cmd: TextPart,
  harness: HarnessId,
  profileName: string | undefined,
  packId: string,
  reloadText: string,
): RawLoadoutEntry {
  const cmdName = cmd.name.replace(/\.md$/i, "").split("/").join(":");
  const text = cmd.bytes.toString("utf8");
  const costs = markdownPartCosts(text, cmd.bytes.byteLength, cmdName);
  return {
    id: `${profileName ? `profile:${profileName}` : `lib:${packId}`}:command:${harness}:${cmd.name}`,
    identityKey: `command:${cmdName.toLowerCase()}`,
    kind: "command",
    name: cmdName,
    scope: "profile",
    sourceLabel: profileName ? `profile:${profileName} (${packId})` : `library:${packId}`,
    sourcePath: `${packId}/${cmd.file}`,
    rootId: profileName ? `profile:${profileName}` : `library:${packId}`,
    precedenceRank: 40,
    eligible: true,
    ...(profileName ? { profileName } : {}),
    packId,
    descriptionBytes: costs.descriptionBytes,
    descriptionTokens: costs.descriptionTokens,
    totalFileBytes: costs.totalFileBytes,
    totalFileTokens: costs.totalFileTokens,
    costSource: costs.costSource,
    reloadStatus: reloadText,
  };
}

// Strictly local, read-only calculation of every coding agent's effective session loadout and context cost.
export function computeLoadout(homes: Homes, home: string, options: ComputeLoadoutOptions = {}): LoadoutReport {
  const warnings: LoadoutWarning[] = [];
  const paused = new Set(homes.inactiveAgents ?? []);
  const pendingSet = new Set(options.pendingReloads ?? []);
  const reports = harnessReports(homes);
  const packs = loadPacks(home);
  const packsById = new Map(packs.map((p) => [p.id, p]));
  const profiles = loadProfiles(home);
  const switches = loadSwitches(home);
  let approvals: Approval[] = [];
  try {
    approvals = loadApprovals(home);
  } catch (error) {
    warnings.push({ scope: "library", message: `Could not read approvals.json: ${error instanceof Error ? error.message : String(error)}` });
  }

  // Read library plugin parts once per pack (shared across harnesses and profile simulations).
  const inventory: Inventory = new Map();
  const partsByPack = new Map<string, PluginParts[]>();
  for (const pack of packs) {
    if (pack.origin === "installed" || pack.libraryOnly) continue;
    try {
      const filesRoot = packFilesRoot(home, pack.id);
      if (fs.existsSync(filesRoot)) {
        partsByPack.set(pack.id, packParts(filesRoot, pack, inventory));
      }
    } catch (error) {
      warnings.push({ scope: "library", message: `Could not inspect parts in ${pack.id}: ${error instanceof Error ? error.message : String(error)}` });
    }
  }

  const quarantine = loadQuarantine(home);
  const installedSkills = options.installedSkills ?? homes.skillRoots.flatMap((root) => rootSkills(root, quarantine));
  const installedInventory = buildInstalledInventory(homes, home, installedSkills);
  const hooks = options.hooks ?? scanHooks(homes, home);
  const subagents = options.agents ?? scanAgents(homes, home);

  const workspace = options.workspaceDir ? scanWorkspaceOverrides(options.workspaceDir) : null;
  if (workspace) warnings.push(...workspace.warnings);

  const activeProfilePackIds = new Set<string>();
  for (const profile of profiles) {
    if (!profile.on) continue;
    for (const member of profile.members) {
      if (isSkillMember(member)) activeProfilePackIds.add(member.packId);
    }
  }

  const agents: AgentLoadout[] = [];
  for (const report of reports) {
    const harness = report.id;
    const isPaused = paused.has(harness);
    const pendingReload = pendingSet.has(report.display) || pendingSet.has(reloadLine(HARNESSES.find((s) => s.id === harness)!));
    const reloadStatus: AgentLoadout["reloadStatus"] = isPaused
      ? "paused"
      : pendingReload
        ? "pending"
        : report.folderFound
          ? "active"
          : "not-detected";
    const reloadDetail = isPaused
      ? "Paused in Plugins"
      : pendingReload
        ? `Pending: ${report.reload}`
        : report.folderFound
          ? `Ready (${report.reload} after changes)`
          : "Agent folder not detected on this computer";

    const baseRaw: RawLoadoutEntry[] = [];

    // Workspace overrides (highest non-policy precedence)
    if (workspace) {
      const wsEntries = workspace.entriesByHarness.get(harness);
      if (wsEntries) baseRaw.push(...wsEntries);
    }

    // Installed skills in harness precedence order
    const readIds = report.roots.map((r) => r.id);
    const rootOrder = new Map<string, number>(readIds.map((r, idx) => [r, idx]));
    for (const skill of installedInventory) {
      const state = skill.states.find((s) => s.harness === harness);
      if (!state) continue;
      const rank = 20 + (rootOrder.get(skill.rootId) ?? 5);
      const costs = skillCosts(path.join(skill.directory, "SKILL.md"), skill.name, warnings, "user");
      const eligible = state.status === "on" || state.status === "custom-external" || (state.status === "read-only" && !skill.quarantined);
      baseRaw.push({
        id: `installed:${harness}:skill:${skill.key}`,
        identityKey: `skill:${costs.name.toLowerCase()}`,
        kind: "skill",
        name: costs.name,
        scope: "installed",
        sourceLabel: `${skill.rootId === "agents" ? "~/.agents/skills" : skill.rootId}/${skill.relativePath}`,
        sourcePath: skill.directory,
        rootId: skill.rootId,
        precedenceRank: rank,
        eligible,
        ...(!eligible ? { ineligibleResolution: "disabled" as const, statusDetail: state.detail ?? state.status } : state.detail ? { statusDetail: state.detail } : {}),
        descriptionBytes: costs.descriptionBytes,
        descriptionTokens: costs.descriptionTokens,
        totalFileBytes: costs.totalFileBytes,
        totalFileTokens: costs.totalFileTokens,
        costSource: costs.costSource,
        reloadStatus: reloadDetail,
      });
    }

    // Hooks (policy, installed, and library)
    const hookOrder = new Map((HOOK_ROOTS[harness] ?? []).map((r, idx) => [r, idx]));
    for (const hook of hooks) {
      const state = hook.states.find((s) => s.harness === harness);
      if (!state && !hook.harnesses.includes(harness)) continue;
      const isLibrary = hook.sourceKind === "library";
      if (isLibrary && !activeProfilePackIds.has(hook.packId)) {
        // Still surface unapproved/refused library hooks if they belong to a pack in the library and are relevant,
        // marked non-eligible so the user sees why they won't load.
        if (hook.approvalStatus === "allowed" || hook.approvalStatus === "still-active") continue;
      }
      const rank = hook.enforced ? 0 : isLibrary ? 40 : 20 + (hookOrder.get(hook.rootId) ?? 5);
      let eligible = false;
      let ineligibleResolution: RawLoadoutEntry["ineligibleResolution"] = "disabled";
      let statusDetail = state?.detail;
      if (hook.enforced) {
        eligible = true;
        statusDetail = hook.policyReason ?? "Enforced by policy";
      } else if (isLibrary) {
        if (hook.refused || hook.approvalStatus === "refused") {
          ineligibleResolution = "refused";
          statusDetail = hook.refused ? `Refused: ${hook.refused}` : "Refused by safety policy";
        } else if (hook.approvalStatus === "allowed" || hook.approvalStatus === "still-active") {
          eligible = activeProfilePackIds.has(hook.packId);
          statusDetail = eligible ? "Approved" : "Approved (pack not in an active profile)";
        } else {
          ineligibleResolution = "needs-approval";
          statusDetail = hook.approvalStatus === "changed" ? "Changed — re-approve exact bytes" : "Needs exact-byte approval";
        }
      } else {
        eligible = !hook.quarantined && !hook.stashed && state?.status === "on";
        if (!eligible && !statusDetail) statusDetail = hook.quarantined ? "Quarantined" : hook.stashed ? "Stashed" : "Off";
      }
      const summary = hookSafeSummary(hook);
      const desc = textCost(summary);
      const safeFileBytes = Buffer.byteLength(summary, "utf8");
      const target = hook.command ?? (hook.url ? redactUrlForDisplay(hook.url) : hook.sourceFile);
      baseRaw.push({
        id: `hook:${harness}:${hook.id}`,
        identityKey: hookIdentityKey(hook.event, hook.matcher, hook.kind, target),
        kind: "hook",
        name: hook.name,
        scope: hook.enforced ? "policy" : isLibrary ? "profile" : "installed",
        sourceLabel: hook.enforced ? "policy" : isLibrary ? `library:${hook.packId}` : `${hook.rootId}/${hook.relativePath}`,
        sourcePath: hook.sourceFile,
        rootId: hook.rootId,
        precedenceRank: rank,
        eligible,
        ...(!eligible ? { ineligibleResolution } : {}),
        ...(statusDetail ? { statusDetail } : {}),
        event: hook.event,
        ...(hook.matcher ? { matcher: hook.matcher } : {}),
        commandSummary: summary,
        packId: hook.packId,
        descriptionBytes: desc.bytes,
        descriptionTokens: desc.tokens,
        totalFileBytes: safeFileBytes,
        totalFileTokens: estimateTokens(safeFileBytes),
        costSource: "hook declaration (redacted)",
        reloadStatus: reloadDetail,
      });
    }

    // Installed subagents / personas
    const agentOrder = new Map((AGENT_ROOTS[harness] ?? []).map((r, idx) => [r, idx]));
    for (const agent of subagents) {
      if (agent.sourceKind !== "installed") continue;
      const state = agent.states.find((s) => s.harness === harness);
      if (!state && !agent.harnesses.includes(harness)) continue;
      const eligible = !agent.quarantined && (state?.status === "on" || !state);
      const read = safeReadUtf8(agent.sourceFile, MAX_READ_BYTES, warnings, "user");
      const descText = [agent.description ? `${agent.name}: ${agent.description}` : agent.name, agent.model ? `model: ${agent.model}` : ""].filter(Boolean).join(" ");
      const desc = textCost(descText);
      const fileSize = read?.size ?? desc.bytes;
      baseRaw.push({
        id: `installed:${harness}:agent:${agent.id}`,
        identityKey: `agent:${agent.name.toLowerCase()}`,
        kind: "agent",
        name: agent.name,
        scope: "installed",
        sourceLabel: `${agent.rootId}/${agent.relativePath}`,
        sourcePath: agent.sourceFile,
        rootId: agent.rootId,
        precedenceRank: 20 + (agentOrder.get(agent.rootId) ?? 5),
        eligible,
        ...(!eligible ? { ineligibleResolution: "disabled" as const, statusDetail: state?.detail ?? (agent.quarantined ? "Quarantined" : "Off") } : {}),
        agentKind: agent.agentKind,
        packId: agent.packId,
        descriptionBytes: desc.bytes,
        descriptionTokens: desc.tokens,
        totalFileBytes: fileSize,
        totalFileTokens: estimateTokens(fileSize),
        costSource: agent.description ? "name + description" : "name only",
        reloadStatus: reloadDetail,
      });
    }

    // Build ineligible library MCP server helper so baseline and profile projections never double-list the same unapproved/refused part.
    const unapprovedLibMcp = (activePackIds: Set<string>): RawLoadoutEntry[] => {
      if (!harnessSupportsProfiles(harness)) return [];
      const list: RawLoadoutEntry[] = [];
      for (const [packId, pluginParts] of partsByPack) {
        if (activePackIds.has(packId)) continue;
        for (const group of pluginParts) {
          for (const server of group.servers) {
            const isRefused = server.refused !== null;
            const isApproved = approvedNow(approvals, server);
            if (!isRefused && isApproved) continue;
            list.push(execPartToMcpEntry(server, harness, undefined, packId, approvals, reloadDetail));
          }
        }
      }
      return list;
    };

    const currentProfileRaw = buildProfileEntriesForHarness(harness, profiles, packsById, partsByPack, switches, approvals, reloadDetail, warnings);
    const entries = resolveLoadoutEntries([...baseRaw, ...unapprovedLibMcp(activeProfilePackIds), ...currentProfileRaw]);
    const totals = summarizeLoadoutEntries(entries);

    // Exact per-profile what-if simulation: flip one profile at a time and re-run winner resolution.
    const profileImpacts: LoadoutProfileImpact[] = harnessSupportsProfiles(harness)
      ? profiles.map((profile) => {
          const flippedProfiles = profiles.map((p) => (p.name === profile.name ? { ...p, on: !p.on } : p));
          const flippedPackIds = new Set<string>();
          for (const p of flippedProfiles) {
            if (!p.on) continue;
            for (const member of p.members) {
              if (isSkillMember(member)) flippedPackIds.add(member.packId);
            }
          }
          const flippedProfileRaw = buildProfileEntriesForHarness(harness, flippedProfiles, packsById, partsByPack, switches, approvals, reloadDetail, []);
          const projected = resolveLoadoutEntries([...baseRaw, ...unapprovedLibMcp(flippedPackIds), ...flippedProfileRaw]);
          const projectedTotals = summarizeLoadoutEntries(projected);
          return computeImpact(profile.name, profile.on, entries, totals, projected, projectedTotals);
        })
      : [];

    agents.push({
      harness,
      label: report.label,
      short: report.short,
      display: report.display,
      folderFound: report.folderFound,
      paused: isPaused,
      reload: report.reload,
      reloadStatus,
      reloadDetail,
      reads: readIds,
      workspaceDirsRead: [...(workspace?.dirsByHarness.get(harness) ?? [])].sort(),
      entries,
      totals,
      profileImpacts,
    });
  }

  const summary = {
    totalAgents: agents.length,
    detectedAgents: agents.filter((a) => a.folderFound).length,
    totalLoadedItems: agents.reduce((sum, a) => sum + a.totals.loaded, 0),
    totalDescriptionBytes: agents.reduce((sum, a) => sum + a.totals.descriptionBytes, 0),
    totalDescriptionTokens: agents.reduce((sum, a) => sum + a.totals.descriptionTokens, 0),
    totalShadowed: agents.reduce((sum, a) => sum + a.totals.shadowed, 0),
    totalDuplicates: agents.reduce((sum, a) => sum + a.totals.duplicate, 0),
  };

  return {
    generatedAt: new Date().toISOString(),
    readOnly: true,
    tokenMethod: TOKEN_METHOD,
    workspace: workspace
      ? {
          path: workspace.path,
          exists: workspace.exists,
          detectedDirs: workspace.detectedDirs,
          warnings: workspace.warnings,
        }
      : null,
    agents,
    profiles: profiles.map((p) => ({ name: p.name, on: p.on, memberCount: p.members.length })),
    warnings,
    summary,
  };
}

export function formatLoadoutText(report: LoadoutReport, agentFilter?: string): string {
  const lines: string[] = [];
  lines.push(`Effective Loadout (read-only) — ${report.tokenMethod}`);
  if (report.workspace) {
    lines.push(`Workspace: ${report.workspace.path} (${report.workspace.detectedDirs.length ? report.workspace.detectedDirs.join(", ") : "no override folders found"})`);
  }
  const agents = agentFilter
    ? report.agents.filter((a) => a.harness === agentFilter || a.short.toLowerCase() === agentFilter.toLowerCase())
    : report.agents.filter((a) => a.folderFound || a.totals.loaded > 0 || a.workspaceDirsRead.length > 0 || a.entries.length > 0);
  if (agents.length === 0) {
    lines.push("No matching agents with detected folders or loaded items.");
    return lines.join("\n");
  }
  for (const agent of agents) {
    lines.push("");
    lines.push(`${agent.display} [${agent.reloadStatus}] — ${agent.totals.loaded} loaded, ~${agent.totals.descriptionTokens} tok (${agent.totals.descriptionBytes} B)`);
    if (agent.totals.shadowed || agent.totals.duplicate || agent.totals.needsApproval || agent.totals.refused) {
      lines.push(`  shadowed: ${agent.totals.shadowed}, duplicates: ${agent.totals.duplicate}, needs-approval: ${agent.totals.needsApproval}, refused: ${agent.totals.refused}`);
    }
    const kindSummary = KINDS.map((k) => {
      const b = agent.totals.byKind[k];
      return b.loaded || b.shadowed || b.needsApproval || b.refused ? `${k}: ${b.loaded} (~${b.descriptionTokens} tok)` : null;
    }).filter(Boolean);
    if (kindSummary.length) lines.push(`  by kind: ${kindSummary.join(" · ")}`);
    for (const entry of agent.entries) {
      const tag = entry.resolution === "active" ? "ON" : entry.resolution.toUpperCase();
      const extra = entry.shadowedBy ? ` (winner: ${entry.shadowedBy})` : entry.statusDetail ? ` (${entry.statusDetail})` : "";
      lines.push(`  [${tag}] ${entry.kind} ${entry.name} — ~${entry.descriptionTokens} tok (${entry.descriptionBytes} B) · ${entry.sourceLabel}${extra}`);
    }
    if (agent.profileImpacts.length) {
      lines.push("  profile toggle impact:");
      for (const imp of agent.profileImpacts) {
        const action = imp.currentlyOn ? "off" : "on";
        const sign = (n: number) => (n > 0 ? `+${n}` : `${n}`);
        lines.push(`    ${imp.name} (${imp.currentlyOn ? "on -> off" : "off -> on"}): ${sign(imp.deltaLoadedCount)} items, ${sign(imp.deltaDescriptionTokens)} tok (${sign(imp.deltaDescriptionBytes)} B) [${action}]`);
      }
    }
  }
  if (report.warnings.length) {
    lines.push("");
    lines.push("Warnings:");
    for (const w of report.warnings) lines.push(`  - ${w.path ? `${w.path}: ` : ""}${w.message}`);
  }
  return lines.join("\n");
}
