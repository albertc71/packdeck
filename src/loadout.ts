import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { AGENT_PLUGIN_MCP_FILE, agentPluginMcpSchema } from "./agent-plugin-format.ts";
import { scanAgents } from "./agents.ts";
import { antigravitySwitchPreview, profileFilePreview } from "./apply.ts";
import { approvedNow, loadApprovals, type Approval } from "./approvals.ts";
import { commandPublications, projectedCommands, type ProfileCommand } from "./command-publication.ts";
import { givenHarnesses } from "./copy-switches.ts";
import { AGENT_ROOTS, antigravityCopyHooks, antigravityPluginSetting, antigravityRuns, buildApplyDedupePlan, codexRuns, comparableHookIdentity, formerAntigravityCopies, homeWrittenOut, HOOK_ROOTS, isInterpreterName, normalizeLauncher, qualifyPackHookWords, type DedupeWarning } from "./dedupe.ts";
import { frontMatterText, readFrontMatter, SKILL_MD_BYTES } from "./front-matter.ts";
import { agentName, HARNESSES, harnessSpec, isAgentNamed, loadsSkillAt, reloadLine } from "./harness-registry.ts";
import { antigravityExcludes, antigravityRefusedEntries, auditSettingsReader, buildInstalledInventory, CODEX_DESCRIPTION_CHARS, CODEX_OMITS_DESCRIPTIONS, codexPluginSkillFile, codexPluginSkillName, isExactExcludeMatch, parseAntigravityConfig, profileCopiesHeldOff, readCodexSkillDescriptions } from "./harness-state.ts";
import { readHookHome, type HomeReading, type HookHome } from "./hook-home.ts";
import { installedCommandFiles } from "./commands.ts";
import { closedAgentFolders, closedBy, emptiedAgentFolders, insideClosed, whileShowing, type ClosedFolder } from "./closed-folders.ts";
import { harnessReports } from "./harnesses.ts";
import { antigravityGroupHooks, isCodexConfigTomlHook, parseJsonOrJsonc, scanLoadoutHooks } from "./hooks.ts";
import { ANTIGRAVITY_MANIFEST_ORDER, antigravityLoadKey, antigravityManifestFault, antigravityPluginsRefusalMessage, antigravityPluginState, parseAntigravityJsonText, type AntigravityManifestStatus } from "./native-plugins.ts";
import { insideSource, missingPlainly, packFilesRoot, pluginSlug, reachedThroughLink, routeLeaf } from "./paths.ts";
import { antigravityHookGrouped, antigravityMatcher, askedProgram, folderSource, gateFrontMatter, isPackInterpreter, packParts, targetEntry, type ExecPart, type Inventory, type PayloadSource, type PluginParts, type Target } from "./plugin-parts.ts";
import { resolveLinks } from "./resolve-links.ts";
import { isSkillMember, isWholePackMember, loadPacks, loadQuarantine, loadSettings, loadState, profileSkills, readSwitches, recordedName, rootSkills, SWITCHES_FILE, PROFILES_FILE, readProfiles, readState, STATE_FILE } from "./store.ts";
import { skillTextFile } from "./skills.ts";
import type { HarnessId, Homes, PackRecord, Profile, SkillRecord, StateFile } from "./types.ts";

export type LoadoutItemKind = "skill" | "hook" | "agent" | "mcp" | "command";
export type LoadoutScope = "workspace" | "installed" | "profile" | "policy";
export type LoadoutResolution = "active" | "shadowed" | "duplicate" | "comparison" | "left-out" | "disabled" | "needs-approval" | "refused";
export type LoadoutCostKind = "prompt-description" | "config-metadata";

export const WORKSPACE_OVERRIDE_DIRS = [
  ".claude",
  ".agents",
  ".cursor",
  ".github/skills",
  ".opencode",
  ".codex",
  ".grok",
] as const;

export const TOKEN_METHOD =
  "Prompt estimates use ceil(UTF-8 bytes / 4) of the name and description each agent lists for a skill, subagent or command; Codex lists a skill's name and SKILL.md location, and its description only when its settings turn that on. Hooks and MCP servers are counted as config-only metadata.";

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
  cursor: [".cursor", ".claude", ".codex", ".grok", ".agents"],
};

const WORKSPACE_SKILL_READERS: Record<(typeof WORKSPACE_OVERRIDE_DIRS)[number], HarnessId[]> = {
  ".claude": ["claude", "grok", "kimi", "cursor"],
  ".agents": ["codex", "antigravity", "grok", "pi", "copilot", "kimi", "opencode", "cursor"],
  ".cursor": ["cursor", "grok"],
  ".github/skills": ["copilot"],
  ".opencode": ["opencode"],
  // Only the reader seen loading a project's skills from these is listed.
  ".codex": ["cursor"],
  ".grok": ["cursor"],
};

const WORKSPACE_CONFIG_READERS: Record<string, HarnessId[]> = {
  ".claude": ["claude", "grok"],
  ".cursor": ["cursor", "grok"],
  ".opencode": ["opencode"],
};

const WORKSPACE_AGENT_READERS: Record<string, HarnessId[]> = {
  ...WORKSPACE_CONFIG_READERS,
  ".agents": ["codex", "grok", "opencode"],
};

// Claude Code's published precedence loads personal ~/.claude/skills ahead of project .claude/skills.
function workspaceSkillRank(harness: HarnessId, relDir: string): number {
  const order = WORKSPACE_PRECEDENCE[harness];
  const idx = order ? order.indexOf(relDir) : -1;
  const offset = idx >= 0 ? idx : 5;
  return harness === "claude" ? 25 + offset : 10 + offset;
}

function installedSkillRank(harness: HarnessId, rootIndex: number): number {
  return harness === "claude" ? 15 + rootIndex : 20 + rootIndex;
}

function besideOthers(harness: HarnessId, directory: string): { loadsBeside?: string } {
  if (!harnessSpec(harness)?.loadsEveryCopy) return {};
  try {
    return { loadsBeside: resolveLinks(directory) };
  } catch {
    return { loadsBeside: directory };
  }
}

function workspaceConfigRank(harness: HarnessId, relDir: string): number {
  const order = WORKSPACE_PRECEDENCE[harness];
  const idx = order ? order.indexOf(relDir) : -1;
  return 10 + (idx >= 0 ? idx : 5);
}

export interface RawLoadoutEntry {
  id: string;
  identityKey: string;
  kind: LoadoutItemKind;
  name: string;
  scope: LoadoutScope;
  sourceLabel: string;
  sourcePath: string;
  textFile?: string;
  rootId: string;
  precedenceRank: number;
  // For a skill of a profile, its place among the skills the profile holds.
  profileOrder?: number;
  eligible: boolean;
  ineligibleResolution?: "comparison" | "left-out" | "disabled" | "needs-approval" | "refused";
  statusDetail?: string;
  contentHash?: string;
  // Set for an agent that loads every same-named copy: the folder's real place, since one reached twice loads once.
  loadsBeside?: string;
  costKind: LoadoutCostKind;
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
  // Where a switched-off skill's SKILL.md led while the skill was on, as in SkillRecord.
  textFile?: string;
  rootId: string;
  precedenceRank: number;
  resolution: LoadoutResolution;
  match?: { id: string; sourceLabel: string };
  winnerId?: string;
  winnerReason?: string;
  shadowedBy?: string;
  statusDetail?: string;
  costKind: LoadoutCostKind;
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

// The file that holds a listed skill's text.
export function entryTextFile(entry: LoadoutEntry): string {
  return skillTextFile({ directory: entry.sourcePath, textFile: entry.textFile });
}

export interface LoadoutKindTotals {
  loaded: number;
  active: number;
  shadowed: number;
  duplicate: number;
  comparison: number;
  leftOut: number;
  disabled: number;
  needsApproval: number;
  refused: number;
  descriptionBytes: number;
  descriptionTokens: number;
  configOnlyBytes: number;
  configOnlyTokens: number;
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
  folderClosed?: true;
  folderEmptied?: true;
  paused: boolean;
  reload: string;
  reloadStatus: "active" | "pending" | "paused" | "closed" | "emptied" | "not-detected";
  reloadDetail: string;
  // Codex lists its skills without their descriptions unless its settings turn them on.
  descriptionsOmitted?: true;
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
  // Set for an agent's own folder that was found empty rather than closed.
  emptied?: true;
}

export interface LoadoutReport {
  generatedAt: string;
  readOnly: true;
  tokenMethod: string;
  workspace: {
    path: string;
    exists: boolean;
    detectedDirs: string[];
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
    totalConfigOnlyBytes: number;
    totalConfigOnlyTokens: number;
    totalShadowed: number;
    totalDuplicates: number;
  };
}

export interface ComputeLoadoutOptions {
  workspaceDir?: string;
  pendingReloads?: string[];
}

export function estimateTokens(utf8Bytes: number): number {
  if (utf8Bytes <= 0 || !Number.isFinite(utf8Bytes)) return 0;
  return Math.ceil(utf8Bytes / 4);
}

export function textCost(text: string): { bytes: number; tokens: number } {
  const bytes = Buffer.byteLength(text, "utf8");
  return { bytes, tokens: estimateTokens(bytes) };
}

function sha256Text(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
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
    comparison: 0,
    leftOut: 0,
    disabled: 0,
    needsApproval: 0,
    refused: 0,
    descriptionBytes: 0,
    descriptionTokens: 0,
    configOnlyBytes: 0,
    configOnlyTokens: 0,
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
    } else if (entry.resolution === "comparison") {
      bucket.comparison++;
      overall.comparison++;
    } else if (entry.resolution === "shadowed") {
      bucket.shadowed++;
      overall.shadowed++;
    } else if (entry.resolution === "left-out") {
      bucket.leftOut++;
      overall.leftOut++;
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
      if (entry.costKind === "prompt-description") {
        bucket.descriptionBytes += entry.descriptionBytes;
        bucket.descriptionTokens += entry.descriptionTokens;
        overall.descriptionBytes += entry.descriptionBytes;
        overall.descriptionTokens += entry.descriptionTokens;
      } else {
        bucket.configOnlyBytes += entry.descriptionBytes;
        bucket.configOnlyTokens += entry.descriptionTokens;
        overall.configOnlyBytes += entry.descriptionBytes;
        overall.configOnlyTokens += entry.descriptionTokens;
      }
      bucket.totalFileBytes += entry.totalFileBytes;
      bucket.totalFileTokens += entry.totalFileTokens;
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
    (a.profileOrder ?? 0) - (b.profileOrder ?? 0) ||
    cmpCode(a.sourcePath, b.sourcePath) ||
    cmpCode(a.id, b.id)
  );
}

// Pure, order-independent resolution aligned with selectHarnessDedupe in src/dedupe.ts:
// - Ineligible entries never load and never shadow eligible entries.
// - Enabled hooks combine across roots; a profile comparison can match one without adding another loaded hook.
// - Skills/agents: higher-precedence non-profile roots shadow same-name lower-precedence roots.
//   A profile copy sharing a name with a non-profile winner is shadowed only when content matches
//   (dedupe omits identical copies); different-content profile copies both load as duplicate.
// - An agent that loads every copy has no shadowed skills: each folder in a different place loads.
// - Of the skills of one name in one profile, only the first that would load does: apply.ts leaves the others out.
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
      const loadedPlaces = new Set([winner.loadsBeside]);
      const fromProfile = new Map<string, RawLoadoutEntry>();
      if (winner.profileOrder !== undefined) fromProfile.set(winner.rootId, winner);
      for (let i = 1; i < eligible.length; i++) {
        const candidate = eligible[i];
        if (candidate.loadsBeside !== undefined) {
          if (loadedPlaces.has(candidate.loadsBeside)) {
            resolved.push(
              toResolvedEntry(candidate, "shadowed", false, {
                winnerId: winner.id,
                shadowedBy: winner.sourceLabel,
                winnerReason: "Links to a folder already loaded, which loads once",
              }),
            );
          } else {
            loadedPlaces.add(candidate.loadsBeside);
            const winnerReason = `This agent loads every copy, so it loads beside ${winner.sourceLabel}`;
            resolved.push(toResolvedEntry({ ...candidate, statusDetail: winnerReason }, "duplicate", true, { winnerId: winner.id, winnerReason }));
          }
          continue;
        }
        const first = candidate.profileOrder === undefined ? undefined : fromProfile.get(candidate.rootId);
        if (first) {
          resolved.push(
            toResolvedEntry(candidate, "shadowed", false, {
              winnerId: first.id,
              shadowedBy: first.sourceLabel,
              winnerReason: `Left out of the profile; ${first.sourceLabel} already has that name`,
            }),
          );
          continue;
        }
        if (candidate.kind === "command" && candidate.scope === "profile") {
          // The files establish a shared command name, not which one the agent would run.
          resolved.push(toResolvedEntry(candidate, "duplicate", true, { winnerReason: `Same command name as ${winner.sourceLabel}` }));
          continue;
        }
        if (winner.kind === "hook") {
          const runs = eligible.length === 2 ? "runs twice" : `runs ${eligible.length} times`;
          resolved.push(
            toResolvedEntry(candidate, "duplicate", true, {
              winnerId: winner.id,
              shadowedBy: winner.sourceLabel,
              winnerReason: candidate.rootId === "gemini"
                ? `Matches ${winner.sourceLabel}. Both hooks may run.`
                : `Matches ${winner.sourceLabel} (${runs})`,
            }),
          );
          continue;
        }
        const profileVsNonProfileDiffers =
          candidate.scope === "profile" &&
          winner.scope !== "profile" &&
          Boolean(candidate.contentHash && winner.contentHash && candidate.contentHash !== winner.contentHash);

        if (candidate.precedenceRank === winner.precedenceRank || profileVsNonProfileDiffers) {
          if (candidate.profileOrder !== undefined) fromProfile.set(candidate.rootId, candidate);
          resolved.push(
            toResolvedEntry(candidate, "duplicate", true, {
              winnerId: winner.id,
              shadowedBy: winner.sourceLabel,
              winnerReason: profileVsNonProfileDiffers
                ? `Different content from ${winner.sourceLabel}; both can load`
                : `Same precedence as ${winner.sourceLabel}; both can load`,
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

    // Prefer an installed match. Without one, compare later declarations with the first compatible profile hook,
    // never a disabled settings group or a hook that still needs approval.
    let comparisonTarget = winner;
    for (const candidate of ineligible) {
      const entry = toResolvedEntry(candidate, candidate.ineligibleResolution ?? "disabled", false);
      if (entry.resolution === "comparison") {
        if (comparisonTarget) entry.match = { id: comparisonTarget.id, sourceLabel: comparisonTarget.sourceLabel };
        const match = comparisonTarget ? `Matches ${comparisonTarget.sourceLabel}. ` : "";
        entry.statusDetail = `${match}Packdeck does not install this hook.`;
        comparisonTarget ??= candidate;
      }
      resolved.push(entry);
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
    case "left-out": return 3;
    case "needs-approval": return 4;
    case "refused": return 5;
    case "disabled": return 6;
    case "comparison": return 7;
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
    ...(raw.textFile ? { textFile: raw.textFile } : {}),
    rootId: raw.rootId,
    precedenceRank: raw.precedenceRank,
    resolution,
    ...(extra?.winnerId ? { winnerId: extra.winnerId } : {}),
    ...(extra?.shadowedBy ? { shadowedBy: extra.shadowedBy } : {}),
    ...(extra?.winnerReason ? { winnerReason: extra.winnerReason } : {}),
    ...(raw.statusDetail ? { statusDetail: raw.statusDetail } : {}),
    costKind: raw.costKind,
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

export function computeProfileImpact(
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

function safeReadUtf8(
  filePath: string,
  maxBytes = MAX_READ_BYTES,
  warnings?: LoadoutWarning[],
  scope: LoadoutWarning["scope"] = "user",
  missing?: () => void,
): { text: string; size: number } | null {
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
    if (code === "ENOENT") missing?.();
    if (code !== "ENOENT" && code !== "ENOTDIR") {
      warnings?.push({ path: filePath, scope, message: `Could not read ${path.basename(filePath)}: ${code ?? String(error)}` });
    }
    return null;
  }
}

interface SkillCostInfo {
  name: string;
  description: string | null;
  contentHash: string;
  descriptionBytes: number;
  descriptionTokens: number;
  totalFileBytes: number;
  totalFileTokens: number;
  costSource: string;
  unreadable?: boolean;
}

function skillCostInfo(read: { text: string; size: number } | null, fallbackName: string): SkillCostInfo {
  if (!read) {
    const desc = textCost(fallbackName);
    return {
      name: fallbackName,
      description: null,
      contentHash: sha256Text(fallbackName),
      descriptionBytes: desc.bytes,
      descriptionTokens: desc.tokens,
      totalFileBytes: desc.bytes,
      totalFileTokens: desc.tokens,
      costSource: "name only (SKILL.md unreadable)",
      unreadable: true,
    };
  }
  const matter = readFrontMatter(read.text);
  const name = frontMatterText(matter, "name") ?? fallbackName;
  const description = frontMatterText(matter, "description");
  const descText = description ? `${name}: ${description}` : name;
  const desc = textCost(descText);
  return {
    name,
    description,
    contentHash: sha256Text(read.text),
    descriptionBytes: desc.bytes,
    descriptionTokens: desc.tokens,
    totalFileBytes: read.size,
    totalFileTokens: estimateTokens(read.size),
    costSource: description ? "name + description" : "name only",
  };
}

function makeSkillCostReader(warnings: LoadoutWarning[]) {
  const cache = new Map<string, SkillCostInfo>();
  return (skillFile: string, fallbackName: string, scope: LoadoutWarning["scope"]): SkillCostInfo => {
    const key = path.resolve(skillFile);
    const cached = cache.get(key);
    if (cached) return cached;
    const read = safeReadUtf8(key, SKILL_MD_BYTES, warnings, scope);
    const info = skillCostInfo(read, fallbackName);
    cache.set(key, info);
    return info;
  };
}

type PromptCost = Pick<SkillCostInfo, "descriptionBytes" | "descriptionTokens" | "costSource">;

// What Codex lists for a skill, and where, in place of the name and description other agents list.
interface CodexListing {
  inFolder(skill: ListedSkill, folder: string): PromptCost;
  inProfile(skill: ListedSkill, profileName: string, commandFolder?: string): PromptCost;
}
type ListedSkill = Pick<SkillCostInfo, "name" | "description" | "unreadable">;

function codexListing(homes: Homes, home: string, showDescriptions: boolean): CodexListing {
  const cost = ({ name, description, unreadable }: ListedSkill, file: string): PromptCost => {
    const shown = showDescriptions && description ? Array.from(description).slice(0, CODEX_DESCRIPTION_CHARS).join("") : "";
    const { bytes, tokens } = textCost(name + file + shown);
    return {
      descriptionBytes: bytes,
      descriptionTokens: tokens,
      costSource: `name + location${shown ? " + description" : ""}${unreadable ? " (SKILL.md unreadable)" : ""}`,
    };
  };
  return {
    inFolder: (skill, folder) => cost(skill, path.join(folder, "SKILL.md")),
    inProfile: (skill, profileName, commandFolder) =>
      cost({ ...skill, name: codexPluginSkillName(profileName, skill.name) }, codexPluginSkillFile(homes, home, profileName, skill.name, commandFolder)),
  };
}

function markdownPartCosts(text: string, size: number, fallbackName: string): SkillCostInfo {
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
    description,
    contentHash: sha256Text(text),
    descriptionBytes: desc.bytes,
    descriptionTokens: desc.tokens,
    totalFileBytes: size,
    totalFileTokens: estimateTokens(size),
    costSource: description ? "name + description" : bodyFirstLine ? "name + first line" : "name only",
  };
}

// Keep only scheme and host: API keys and tokens can be embedded in URL paths as well as query strings.
function redactUrlOrigin(raw: string): string {
  try {
    const parsed = new URL(raw);
    return `${parsed.protocol}//${parsed.host}`;
  } catch {
    return "remote URL";
  }
}

const SAFE_MCP_EXECUTABLE = /^[A-Za-z0-9_][A-Za-z0-9._+-]{0,63}$/;

// MCP configs can put inline flags, credentials or env assignments into command; take only an unambiguous executable
// token before extracting a basename, and hide option-only, URL-like or ambiguous spaced inputs behind "command".
function safeMcpCommandName(command: string): string {
  let rest = command.trim();
  while (ENV_ASSIGN_PREFIX.test(rest)) rest = rest.replace(ENV_ASSIGN_PREFIX, "");
  if (!rest) return "command";
  let token: string;
  if (rest[0] === '"' || rest[0] === "'") {
    const match = rest.match(/^(?:"([^"]+)"|'([^']+)')(?:\s|$)/);
    if (!match) return "command";
    token = match[1] ?? match[2] ?? "";
  } else if (!/\s/.test(rest)) {
    token = rest;
  } else {
    const match = rest.match(/^(\S+)\s+([\s\S]*)$/);
    if (!match) return "command";
    const [, first, tail] = match;
    // Unquoted whitespace is unambiguous only when the first token is a known interpreter or what follows clearly
    // opens an option or quoted argument; otherwise a spaced path is indistinguishable from a path plus argument.
    const firstBase = path.win32.basename(first);
    if (!isInterpreterName(firstBase) && !/^(?:--?[A-Za-z0-9]|["'])/.test(tail)) return "command";
    token = first;
  }
  if (!token || token.startsWith("-") || /[\\/]$/.test(token) || /[=?#@"'`\r\n\t]/.test(token)) return "command";
  if (/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(token)) return "command";
  // Allow a colon only in a Windows drive prefix (such as C:\...); reject host:port, credentials or key:value forms.
  if (token.replace(/^[A-Za-z]:(?=[\\/])/, "").includes(":")) return "command";
  const base = path.win32.basename(token);
  return SAFE_MCP_EXECUTABLE.test(base) ? base : "command";
}

function redactMcpMetadata(
  name: string,
  entry: Record<string, unknown>,
  fallbackHost?: string | null,
): { transport: string; summary: string; redactedBytes: number } {
  const urlRaw = typeof entry.url === "string" ? entry.url
    : typeof entry.serverUrl === "string" ? entry.serverUrl
    : typeof entry.httpUrl === "string" ? entry.httpUrl
    : null;
  const hasCommand = typeof entry.command === "string" && entry.command.trim().length > 0;
  const safeCommand = hasCommand ? safeMcpCommandName(String(entry.command)) : null;
  const transport = typeof entry.type === "string" && entry.type.trim()
    ? entry.type.trim()
    : hasCommand ? "stdio" : urlRaw || fallbackHost ? "http" : "unknown";
  const envCount = entry.env && typeof entry.env === "object" && !Array.isArray(entry.env) ? Object.keys(entry.env).length : 0;
  const headerObj = entry.headers ?? entry.http_headers;
  const headerCount = headerObj && typeof headerObj === "object" && !Array.isArray(headerObj) ? Object.keys(headerObj).length : 0;
  const details: string[] = [];
  if (safeCommand) {
    const argCount = Array.isArray(entry.args) ? entry.args.length : 0;
    details.push(argCount > 0 ? `${safeCommand} (${argCount} args)` : safeCommand);
  } else if (urlRaw) {
    details.push(redactUrlOrigin(urlRaw));
  } else if (fallbackHost) {
    details.push(fallbackHost);
  }
  if (envCount > 0) details.push(`${envCount} env redacted`);
  if (headerCount > 0) details.push(`${headerCount} header redacted`);
  const summary = details.join(" · ") || transport;
  const safeObj = {
    name,
    transport,
    ...(safeCommand ? { command: safeCommand, argCount: Array.isArray(entry.args) ? entry.args.length : 0 } : {}),
    ...(urlRaw ? { origin: redactUrlOrigin(urlRaw) } : {}),
    ...(envCount > 0 ? { envVars: envCount } : {}),
    ...(headerCount > 0 ? { headers: headerCount } : {}),
  };
  return {
    transport,
    summary,
    redactedBytes: Buffer.byteLength(JSON.stringify(safeObj), "utf8"),
  };
}

const ENV_ASSIGN_PREFIX = /^[A-Za-z_][A-Za-z0-9_]*=(?:"(?:\\.|[^"])*"|'[^']*'|\S*)(?:\s+|$)/;

function extractHookCommandTarget(command: string): string {
  let rest = command.trim();
  while (ENV_ASSIGN_PREFIX.test(rest)) {
    rest = rest.replace(ENV_ASSIGN_PREFIX, "");
  }
  if (!rest) return "env";
  const match = rest.match(/^(?:"([^"]+)"|'([^']+)'|(\S+))/);
  const token = match?.[1] ?? match?.[2] ?? match?.[3] ?? rest;
  return path.basename(token);
}

// A program given with its own list of arguments is one path that no shell splits, so its spaces belong to it. An agent
// that does not know the list runs the same text as a line, so text that reads as one keeps to its first word: what
// follows may be an argument with a secret in it. It reads as a line when it names no folder, when any word opens with a
// quote or sets a variable, or when a later word starts an option, a path or an address.
const READS_AS_LINE = /^[^\\/]*$|(?:^|\s)(?:["']|[a-z_]\w*=)|\s(?:--?\w|[~$]|\.{0,2}[\\/]|[a-z]+:[\\/])/i;

function listedProgramTarget(program: string): string {
  if (READS_AS_LINE.test(program)) return extractHookCommandTarget(program);
  // The Windows form also splits at /, so a project's settings written on Windows show no folder on another system.
  const name = path.win32.basename(program);
  // Words after an interpreter are a line too, when it opens the text or its last path part. A full interpreter path
  // before a relative script path, such as /usr/bin/python3 hooks/check.py word, is still taken as one path and shows
  // check.py word: it reads the same as a program in a folder with a space.
  const interpreted = [program, name].map((text) => text.split(/\s+/)).find(([word, ...more]) => more.length > 0 && !/[\\/]/.test(word) && isInterpreterName(word));
  return interpreted ? interpreted[0] : name;
}

function safeHookDisplay(hook: { kind: string; event: string; matcher?: string; command?: string; url?: string; host?: string | null; argv?: string[]; explicitArgv?: boolean }): { name: string; summary: string } {
  let target: string;
  if (hook.kind === "http") {
    target = hook.host || (hook.url ? redactUrlOrigin(hook.url) : "http");
  } else if (hook.kind === "command" && hook.explicitArgv && hook.argv?.[0]) {
    target = listedProgramTarget(hook.argv[0].trim());
  } else if (hook.command) {
    target = extractHookCommandTarget(hook.command);
  } else if (hook.argv?.length) {
    const firstProgram = hook.argv.find((tok) => !/^[A-Za-z_][A-Za-z0-9_]*=/.test(tok));
    target = firstProgram ? path.basename(firstProgram) : "env";
  } else {
    target = hook.kind;
  }
  const name = `${hook.event}${hook.matcher ? ` (${hook.matcher})` : ""} · ${target}`;
  const summary = hook.kind === "http"
    ? `${hook.event}${hook.matcher ? ` [${hook.matcher}]` : ""} http -> ${target}`
    : `${hook.event}${hook.matcher ? ` [${hook.matcher}]` : ""} ${target}`;
  return { name, summary };
}

function formatIgnoredEvent(event: string): string {
  // HTML collapses leading, trailing, repeated and control whitespace, so quote names where spaces would vanish.
  return event === "" || /^\s|\s$|\s{2,}|[^\S ]/.test(event) ? JSON.stringify(event) : event;
}

function installedHookFields(hook: Parameters<typeof safeHookDisplay>[0], sourcePath: string, homeReading: HomeReading | undefined) {
  const display = safeHookDisplay(hook);
  const safeBytes = Buffer.byteLength(display.summary, "utf8");
  const target = hook.command ?? (hook.url ? redactUrlOrigin(hook.url) : sourcePath);
  return {
    identityKey: hookIdentityKey(hook.event, hook.matcher, hook.kind, target, {
      argv: hook.explicitArgv ? hook.argv : undefined,
      home: hook.kind === "command" && hook.command !== undefined ? homeReading : undefined,
    }),
    kind: "hook" as const,
    name: display.name,
    sourcePath,
    event: hook.event,
    ...(hook.matcher ? { matcher: hook.matcher } : {}),
    commandSummary: display.summary,
    costKind: "config-metadata" as const,
    descriptionBytes: safeBytes,
    descriptionTokens: estimateTokens(safeBytes),
    totalFileBytes: safeBytes,
    totalFileTokens: estimateTokens(safeBytes),
    costSource: "config-only (command args and URL path redacted)",
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

type AntigravityConfig = NonNullable<ReturnType<typeof parseAntigravityConfig>>;

// Only a missing settings file establishes the default. The hook reader also accepts JSONC, which cannot establish
// the native plugin state for skills, subagents and servers.
function readAntigravityCopyConfig(file: string, warnings: LoadoutWarning[]): (AntigravityConfig & { hooksOnly?: boolean }) | null {
  let missing = false;
  const read = safeReadUtf8(file, MAX_READ_BYTES, undefined, "user", () => { missing = true; });
  if (missing) return { settings: {} };
  if (read && read.size <= MAX_READ_BYTES) {
    try {
      const parsed = parseAntigravityConfig(read.text);
      if (parsed) return parsed;
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      const settings = parseJsonOrJsonc(read.text)?.value;
      if (isRecord(settings)) {
        warnings.push({ scope: "user", path: file, message: "Could not verify installed skills, subagents or tool servers: invalid JSON in config.json" });
        return { settings, hooksOnly: true };
      }
    }
  }
  warnings.push({ scope: "user", path: file, message: "Could not check Antigravity plugin settings" });
  return null;
}

function normalizeCopySubpath(rel: string): string | null {
  const normalized = path.posix.normalize(rel.replaceAll("\\", "/")).replace(/(.)\/+$/, "$1");
  if (!normalized || normalized === ".." || normalized.startsWith("../") || path.isAbsolute(normalized) || /^[A-Za-z]:/.test(normalized)) {
    return null;
  }
  return normalized;
}

// Antigravity skips a subagent whose tools are not a YAML list (such as Claude Code's comma list) or whose
// mcpServers names a tool server (docs/plugin-parts.md).
function antigravityAgentSkipped(buf: Buffer, text: string): boolean {
  const matter = readFrontMatter(text);
  if (!matter.present) return false;
  const tools = matter.fields.get("tools");
  if (tools && tools.list === null && !(tools.value.trim() === "" && tools.text) && !/^(?:null|~)$/i.test(tools.value.trim())) {
    return true;
  }
  const mcp = matter.fields.get("mcpServers");
  if (mcp) {
    if (mcp.list !== null) {
      if (mcp.list.length > 0) return true;
    } else {
      const gated = gateFrontMatter(buf);
      if (!gated) return true;
      const val = gated.values.get("mcpServers");
      if (val === undefined) return true;
      if (Array.isArray(val) && val.length > 0) return true;
      if (isRecord(val) && Object.keys(val).length > 0) return true;
      if (typeof val === "string" && val.trim() !== "") return true;
    }
  }
  return false;
}

// Antigravity reaches remote tool servers only as streamable HTTP, never SSE, and requires either a usable stdio
// command or an HTTP(S) URL (docs/plugin-parts.md).
function antigravityServerUsable(entry: Record<string, unknown>): boolean {
  const rawType = entry.type;
  if (rawType !== undefined && typeof rawType !== "string") return false;
  const type = typeof rawType === "string" ? rawType.trim().toLowerCase() : undefined;
  if (type === "sse") return false;
  if (type !== undefined && type !== "stdio" && type !== "http" && type !== "streamable-http" && type !== "streamable_http") {
    return false;
  }
  const hasCommand = typeof entry.command === "string" && entry.command.trim().length > 0;
  if (hasCommand) {
    if (type !== undefined && type !== "stdio") return false;
    if (entry.args !== undefined && !(Array.isArray(entry.args) && entry.args.every((arg) => typeof arg === "string"))) return false;
    return true;
  }
  if (type === "stdio") return false;
  const urlRaw = typeof entry.url === "string" ? entry.url.trim()
    : typeof entry.serverUrl === "string" ? entry.serverUrl.trim()
    : typeof entry.httpUrl === "string" ? entry.httpUrl.trim()
    : "";
  if (!urlRaw) return false;
  try {
    const parsed = new URL(urlRaw);
    return (parsed.protocol === "http:" || parsed.protocol === "https:") && parsed.host.length > 0;
  } catch {
    return false;
  }
}

interface InspectedAntigravityManifest {
  manifest: Record<string, unknown> | null;
  status: AntigravityManifestStatus;
  fault: string | null;
  relFile: string | null;
  unreadableDirs: string[];
  parseError?: boolean;
  unreadable?: boolean;
}

// Uses the same manifest order, case-insensitive lookup, JSONC/null parser and field fault rules as native-plugins.ts,
// bounded through the copy's shared folderSource.
function inspectAntigravityManifestSource(source: PayloadSource): InspectedAntigravityManifest {
  let settled: AntigravityManifestStatus | undefined;
  const unreadableDirs: string[] = [];
  for (const rel of ANTIGRAVITY_MANIFEST_ORDER) {
    const slash = rel.indexOf("/");
    const dir = slash >= 0 ? rel.slice(0, slash) : ".";
    const entries = source.list(dir);
    if (entries === null) continue;
    if (entries === "unreadable") {
      settled ??= "unknown";
      unreadableDirs.push(dir);
      continue;
    }
    const matches = entries.filter((entry) => entry.name.toLowerCase() === "plugin.json").sort((a, b) => cmpCode(a.name, b.name));
    const chosen = matches[0];
    if (!chosen) continue;
    const relFile = dir === "." ? chosen.name : `${dir}/${chosen.name}`;
    if (chosen.folder) return { manifest: null, status: settled ?? "rejected", fault: null, relFile, unreadableDirs };
    const bytes = source.read(relFile);
    if (bytes === null) continue;
    if (bytes === "unreadable" || bytes.length > MAX_READ_BYTES) {
      return { manifest: null, status: "unknown", fault: null, relFile, unreadableDirs, unreadable: true };
    }
    const manifest = parseAntigravityJsonText(bytes.toString("utf8"), true);
    if (!manifest) return { manifest: null, status: settled ?? "rejected", fault: null, relFile, unreadableDirs, parseError: true };
    const fault = antigravityManifestFault(manifest);
    return { manifest, status: settled ?? (fault ? "rejected" : "checked"), fault, relFile, unreadableDirs };
  }
  return { manifest: null, status: settled ?? "checked", fault: null, relFile: null, unreadableDirs };
}

function readSourceJson(
  source: PayloadSource,
  rel: string,
  displayPath: string,
  warnings: LoadoutWarning[],
  what: string,
  limitHit: () => boolean,
  parse: (text: string) => unknown = (text) => parseJsonOrJsonc(text)?.value,
): Record<string, unknown> | null | "missing" {
  const bytes = source.read(rel);
  if (bytes === null) return "missing";
  if (bytes === "unreadable" || bytes.length > MAX_READ_BYTES) {
    if (!limitHit()) warnings.push({ scope: "user", path: displayPath, message: `Could not check ${what}` });
    return null;
  }
  const value = parse(bytes.toString("utf8"));
  if (isRecord(value)) return value;
  warnings.push({ scope: "user", path: displayPath, message: `Could not check ${what}` });
  return null;
}

// The installed copy can outlive a switch, rename or deletion, or hold different parts from the generated plugin. Read
// its own files once outside profile projections, even for an off, renamed or deleted profile, and never substitute the
// generated plugin.
function antigravityCopies(
  home: string,
  gemini: string,
  packs: PackRecord[],
  profiles: Profile[],
  reloadStatus: string,
  warnings: LoadoutWarning[],
  hookHome: HookHome,
  excludedSkills: readonly string[],
) {
  let state: StateFile | null = null;
  try {
    state = loadState(home);
  } catch (error) {
    warnings.push({
      path: path.join(home, "state.json"),
      scope: "library",
      message: `Could not read state.json: ${error instanceof Error ? error.message : String(error)}`,
    });
  }
  const pushWarningOnce = (warning: LoadoutWarning) => {
    if (warning.path && warnings.some((existing) => existing.path === warning.path)) return;
    warnings.push(warning);
  };

  let realGemini: string;
  try {
    realGemini = fs.realpathSync.native(gemini);
  } catch {
    return () => [];
  }
  const pluginsDir = path.join(realGemini, "plugins");
  const displayPluginsDir = path.join(gemini, "plugins");
  let pluginsErr: unknown;
  const pluginsStat = routeLeaf(pluginsDir, realGemini, undefined, (error) => { pluginsErr = error; });
  if (!pluginsStat) {
    const code = (pluginsErr as NodeJS.ErrnoException | undefined)?.code;
    if ((code === "ENOENT" || code === "ENOTDIR") && missingPlainly(pluginsDir, realGemini)) return () => [];
    if (!pluginsErr) {
      pushWarningOnce({ scope: "user", path: displayPluginsDir, message: "Skipped Antigravity plugins folder reached through a link" });
    } else {
      pushWarningOnce({ scope: "user", path: displayPluginsDir, message: `Could not inspect plugins: ${code ?? String(pluginsErr)}` });
    }
    return () => [];
  }
  if (!pluginsStat.isDirectory()) return () => [];

  const pluginsClosed = closedBy(pluginsDir);
  if (pluginsClosed) {
    pushWarningOnce({ scope: "user", path: displayPluginsDir, message: `Could not be listed (${pluginsClosed.code ?? "error"})` });
    return () => [];
  }
  let dirNames: string[];
  try {
    dirNames = fs.readdirSync(pluginsDir);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOENT" && code !== "ENOTDIR") {
      pushWarningOnce({ scope: "user", path: displayPluginsDir, message: `Could not be listed (${code ?? "error"})` });
    }
    return () => [];
  }

  const current = new Set(profiles.map((profile) => pluginSlug(profile.name)));
  const copyWarnings: DedupeWarning[] = [];
  const former = formerAntigravityCopies(home, gemini, current, Object.keys(state?.antigravityCopies ?? {}), copyWarnings, undefined, "plain");
  for (const warning of copyWarnings) {
    // scanHooks already names a tied, enabled closed former copy under its plugins-folder warning.
    if (warning.path && warnings.some((existing) => existing.path === warning.path)) continue;
    const scope: LoadoutWarning["scope"] = warning.path && insideSource(warning.path, home) ? "library" : "user";
    // Loadout prints warning.path before warning.message, so drop the repeated path prefix from dedupe warnings.
    const raw = warning.path && warning.message.startsWith(`${warning.path} `)
      ? warning.message.slice(warning.path.length + 1)
      : warning.message;
    const message = raw ? raw[0].toUpperCase() + raw.slice(1) : raw;
    warnings.push({ ...(warning.path ? { path: warning.path } : {}), scope, message });
  }
  const profileSlugs = new Set([...current, ...former.map(({ slug }) => slug)]);
  if (!dirNames.some((slug) => profileSlugs.has(slug))) return () => [];

  interface Contender {
    slug: string;
    manifest: Record<string, unknown> | null;
    manifestStatus: AntigravityManifestStatus;
  }
  const contenders: Contender[] = [];
  const items: { slug: string; isHook: boolean; hookEnabled?: boolean; entry: RawLoadoutEntry }[] = [];
  const configFile = path.join(gemini, "config.json");
  let plugins: Record<string, unknown> | undefined;
  let repeated: AntigravityConfig["repeated"];
  let hooksOnly = false;
  let refusal: string | undefined;

  // Evaluate every folder in Antigravity's URL-escaped load order so earlier non-profile plugins claiming the same
  // manifest name block later profile copies, and switch projections can recompute the winner.
  const orderedFolders = [...dirNames]
    .map((slug) => ({ slug, key: antigravityLoadKey(slug) }))
    .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));

  for (const { slug } of orderedFolders) {
    const isProfileCopy = profileSlugs.has(slug);
    const copyDir = path.join(pluginsDir, slug);
    const displayCopyDir = path.join(gemini, "plugins", slug);
    let copyErr: unknown;
    const copyStat = routeLeaf(copyDir, pluginsDir, undefined, (error) => { copyErr = error; });
    if (!copyStat) {
      if (isProfileCopy) {
        const code = (copyErr as NodeJS.ErrnoException | undefined)?.code;
        if (!copyErr) {
          pushWarningOnce({ scope: "user", path: displayCopyDir, message: "Skipped Antigravity plugin reached through a link" });
        } else if (code !== "ENOENT" && code !== "ENOTDIR") {
          pushWarningOnce({ scope: "user", path: displayCopyDir, message: `Could not inspect Antigravity plugin ${slug}: ${code ?? String(copyErr)}` });
        }
      }
      continue;
    }
    if (!copyStat.isDirectory()) continue;

    const copyClosed = closedBy(copyDir);
    if (copyClosed && copyClosed.code !== "ELOOP") {
      if (isProfileCopy) {
        pushWarningOnce({ scope: "user", path: displayCopyDir, message: `Could not be read (${copyClosed.code ?? "error"})` });
      }
      continue;
    }

    if (!plugins) {
      const config = readAntigravityCopyConfig(configFile, warnings);
      if (!config) break;
      repeated = config.repeated;
      hooksOnly = !!config.hooksOnly;
      const entries = config.settings.plugins;
      if (!repeated?.fields.has("plugins") && entries !== undefined && !isRecord(entries)) {
        warnings.push({ scope: "user", path: configFile, message: "Could not read Antigravity plugin settings" });
        break;
      }
      plugins = isRecord(entries) ? entries : {};
      const refused = repeated?.fields.has("plugins") ? [] : antigravityRefusedEntries(plugins);
      if (refused.length || repeated) refusal = antigravityPluginsRefusalMessage(refused, repeated);
    }
    const rawSetting = Object.hasOwn(plugins, slug) ? plugins[slug] : undefined;
    if (isProfileCopy && refusal) pushWarningOnce({ scope: "user", path: configFile, message: refusal });
    let limitHit = false;
    const source = folderSource(copyDir, () => {
      if (limitHit) return;
      limitHit = true;
      if (isProfileCopy) {
        warnings.push({ scope: "user", path: displayCopyDir, message: "Stopped reading Antigravity plugin copy at the 10,000-file or 100 MB limit" });
      }
    });
    const manifestInfo = inspectAntigravityManifestSource(source);
    if (isProfileCopy && !limitHit) {
      for (const relDir of manifestInfo.unreadableDirs) {
        const target = relDir === "." ? displayCopyDir : path.join(displayCopyDir, relDir);
        pushWarningOnce({ scope: "user", path: target, message: "Could not read Antigravity plugin manifest directory" });
      }
      if (manifestInfo.relFile && (manifestInfo.parseError || manifestInfo.unreadable)) {
        pushWarningOnce({ scope: "user", path: path.join(displayCopyDir, manifestInfo.relFile), message: "Could not check Antigravity plugin manifest" });
      }
    }
    contenders.push({
      slug,
      manifest: manifestInfo.manifest,
      manifestStatus: manifestInfo.status,
    });
    if (!isProfileCopy) continue;

    const labelFor = (relPath: string): string => (relPath === "." ? `gemini/plugins/${slug}` : `gemini/plugins/${slug}/${relPath}`);
    const copyRootId = `gemini:plugin:${slug}`;

    // Hook rows keep their existing manifest-independent and per-entry setting behavior while skills, subagents and
    // servers below follow Antigravity's manifest and whole-map config.json rules.
    const hooksDisplay = path.join(displayCopyDir, "hooks.json");
    const groups = readSourceJson(source, "hooks.json", hooksDisplay, warnings, "Antigravity plugin hooks", () => limitHit);
    if (groups && groups !== "missing") {
      const hookEnabled = antigravityPluginSetting(rawSetting);
      const hookGroups = antigravityCopyHooks(groups, manifestInfo.manifest);
      if (hookEnabled === undefined) {
        if (hookGroups.some(({ events }) => !antigravityGroupHooks(events).next().done)) {
          warnings.push({ scope: "user", path: configFile, message: `Skipped hooks for ${slug}: unknown Antigravity plugin setting` });
        }
      } else {
        let index = 0;
        for (const group of hookGroups) {
          const reason = group.enabled ? undefined : "Hook group disabled in hooks.json";
          for (const { normEvent, matcher, details } of antigravityGroupHooks(group.events)) {
            const entry: RawLoadoutEntry = {
              ...installedHookFields({ ...details, event: normEvent, matcher }, hooksDisplay, hookHome({ ...details, sourceFile: hooksDisplay }).everywhere),
              id: `hook:antigravity:plugin:${slug}:${index++}`,
              scope: "installed",
              sourceLabel: `gemini/plugins/${slug}/hooks.json`,
              rootId: "gemini",
              packId: "installed:gemini",
              precedenceRank: 30,
              eligible: !reason,
              ...(reason ? { ineligibleResolution: "disabled" as const, statusDetail: reason } : {}),
              reloadStatus,
            };
            items.push({ slug, isHook: true, hookEnabled, entry });
          }
        }
      }
    }

    // Antigravity only loads skills, subagents and tool servers from a folder with an accepted manifest.
    if (hooksOnly || manifestInfo.status !== "checked" || !manifestInfo.manifest || manifestInfo.fault || limitHit) continue;
    const manifest = manifestInfo.manifest;

    // Antigravity loads both skills and translated command skills from manifest.skills (default ./skills/), never commands/.
    const rawSkillRoots = manifest.skills;
    const skillRoots = typeof rawSkillRoots === "string"
      ? [rawSkillRoots]
      : Array.isArray(rawSkillRoots)
        ? rawSkillRoots.filter((entry): entry is string => typeof entry === "string")
        : ["./skills/"];
    const seenSkillWalk = new Set<string>();
    const walkCopySkills = (dirRel: string): void => {
      if (limitHit) return;
      const spelledDir = source.spell?.(dirRel) ?? dirRel;
      if (source.unchecked?.(dirRel) || seenSkillWalk.has(spelledDir)) return;
      seenSkillWalk.add(spelledDir);
      const dirEntries = source.list(dirRel);
      if (dirEntries === null) return;
      if (dirEntries === "unreadable") {
        if (!limitHit) {
          const target = dirRel === "." ? displayCopyDir : path.join(displayCopyDir, dirRel);
          pushWarningOnce({ scope: "user", path: target, message: "Could not read Antigravity plugin skills directory" });
        }
        return;
      }
      const skillEntry = dirEntries.find((entry) => !entry.folder && entry.name === "SKILL.md");
      if (skillEntry) {
        const skillRel = dirRel === "." ? "SKILL.md" : `${dirRel}/SKILL.md`;
        const bytes = source.read(skillRel);
        const skillDisplay = path.join(displayCopyDir, skillRel);
        const folderName = dirRel === "." ? slug : path.posix.basename(dirRel);
        let read: { text: string; size: number } | null = null;
        if (bytes instanceof Buffer) {
          read = { text: bytes.subarray(0, SKILL_MD_BYTES).toString("utf8"), size: bytes.length };
        } else if (!limitHit && bytes !== null) {
          pushWarningOnce({ scope: "user", path: skillDisplay, message: "Could not read SKILL.md" });
        }
        const costs = skillCostInfo(read, folderName);
        const excluded = excludedSkills.some((pattern) => isExactExcludeMatch(pattern, folderName));
        const reason = costs.unreadable ? "SKILL.md could not be read" : excluded ? "Excluded in Antigravity skills.json" : undefined;
        items.push({
          slug,
          isHook: false,
          entry: {
            id: `installed:antigravity:plugin:${slug}:skill:${spelledDir}`,
            identityKey: `skill:${costs.name.toLowerCase()}`,
            kind: "skill",
            name: costs.name,
            scope: "installed",
            sourceLabel: labelFor(spelledDir),
            sourcePath: dirRel === "." ? displayCopyDir : path.join(displayCopyDir, dirRel),
            rootId: copyRootId,
            packId: "installed:gemini",
            precedenceRank: 30,
            eligible: !reason,
            ...(reason ? { ineligibleResolution: "disabled" as const, statusDetail: reason } : {}),
            contentHash: costs.contentHash,
            costKind: "prompt-description",
            descriptionBytes: costs.descriptionBytes,
            descriptionTokens: costs.descriptionTokens,
            totalFileBytes: costs.totalFileBytes,
            totalFileTokens: costs.totalFileTokens,
            costSource: costs.costSource,
            reloadStatus,
          },
        });
        return;
      }
      for (const child of dirEntries) {
        if (limitHit) return;
        if (!child.folder || child.name.startsWith(".") || SKIP_DIRS.has(child.name)) continue;
        walkCopySkills(dirRel === "." ? child.name : `${dirRel}/${child.name}`);
      }
    };
    for (const relRoot of skillRoots) {
      if (limitHit) break;
      const normalized = normalizeCopySubpath(relRoot);
      if (normalized) walkCopySkills(normalized);
    }

    const rawAgents = manifest.agents;
    const agentEntries = typeof rawAgents === "string"
      ? [rawAgents]
      : Array.isArray(rawAgents)
        ? rawAgents.filter((entry): entry is string => typeof entry === "string")
        : ["./agents/"];
    const seenAgentFiles = new Set<string>();
    const addCopyAgent = (fileRel: string, fallbackName: string): void => {
      if (limitHit) return;
      const spelled = source.spell?.(fileRel) ?? fileRel;
      if (source.unchecked?.(fileRel) || seenAgentFiles.has(spelled)) return;
      seenAgentFiles.add(spelled);
      const bytes = source.read(fileRel);
      if (bytes === null) return;
      if (bytes === "unreadable" || bytes.length > MAX_READ_BYTES) {
        if (!limitHit) {
          pushWarningOnce({ scope: "user", path: path.join(displayCopyDir, fileRel), message: "Could not read Antigravity plugin subagent" });
        }
        return;
      }
      const text = bytes.toString("utf8");
      if (antigravityAgentSkipped(bytes, text)) return;
      const costs = markdownPartCosts(text, bytes.length, fallbackName);
      items.push({
        slug,
        isHook: false,
        entry: {
          id: `installed:antigravity:plugin:${slug}:agent:${spelled}`,
          identityKey: `agent:${costs.name.toLowerCase()}`,
          kind: "agent",
          name: costs.name,
          scope: "installed",
          sourceLabel: labelFor(spelled),
          sourcePath: path.join(displayCopyDir, fileRel),
          rootId: copyRootId,
          packId: "installed:gemini",
          precedenceRank: 30,
          eligible: true,
          contentHash: costs.contentHash,
          agentKind: "agent",
          costKind: "prompt-description",
          descriptionBytes: costs.descriptionBytes,
          descriptionTokens: costs.descriptionTokens,
          totalFileBytes: costs.totalFileBytes,
          totalFileTokens: costs.totalFileTokens,
          costSource: costs.costSource,
          reloadStatus,
        },
      });
    };
    const seenAgentDirs = new Set<string>();
    const scanCopyAgentDir = (dirRel: string): void => {
      if (limitHit) return;
      const spelledDir = source.spell?.(dirRel) ?? dirRel;
      if (source.unchecked?.(dirRel) || seenAgentDirs.has(spelledDir)) return;
      seenAgentDirs.add(spelledDir);
      const dirEntries = source.list(dirRel);
      if (dirEntries === null) return;
      if (dirEntries === "unreadable") {
        if (!limitHit) {
          const target = dirRel === "." ? displayCopyDir : path.join(displayCopyDir, dirRel);
          pushWarningOnce({ scope: "user", path: target, message: "Could not read Antigravity plugin subagents directory" });
        }
        return;
      }
      for (const child of dirEntries) {
        if (limitHit) return;
        if (child.name.startsWith(".") || SKIP_DIRS.has(child.name)) continue;
        const childRel = dirRel === "." ? child.name : `${dirRel}/${child.name}`;
        if (child.folder) {
          addCopyAgent(`${childRel}/agent.md`, child.name);
        } else if (child.name.toLowerCase().endsWith(".md")) {
          addCopyAgent(childRel, child.name.replace(/\.md$/i, ""));
        }
      }
    };
    for (const relAgent of agentEntries) {
      if (limitHit) break;
      const normalized = normalizeCopySubpath(relAgent);
      if (!normalized) continue;
      if (normalized.toLowerCase().endsWith(".md")) {
        const base = path.posix.basename(normalized);
        const parent = path.posix.dirname(normalized);
        const fallback = base.toLowerCase() === "agent.md" && parent !== "." ? path.posix.basename(parent) : base.replace(/\.md$/i, "");
        addCopyAgent(normalized, fallback);
      } else {
        scanCopyAgentDir(normalized);
      }
    }

    // Follow agy's validator boundary: a portable Agent Plugins manifest selects only mcp.json (no leading BOM),
    // while a legacy manifest selects only mcp_config.json (leading BOM allowed). Never combine both files.
    const portableMcpSchema = agentPluginMcpSchema(manifest);
    const serverFile = portableMcpSchema ? AGENT_PLUGIN_MCP_FILE : "mcp_config.json";
    if (!limitHit) {
      const serverDisplay = path.join(displayCopyDir, serverFile);
      const doc = readSourceJson(
        source,
        serverFile,
        serverDisplay,
        warnings,
        "Antigravity plugin tool servers",
        () => limitHit,
        (text) => parseAntigravityJsonText(text, !portableMcpSchema),
      );
      if (doc && doc !== "missing" && (portableMcpSchema === null || doc.$schema === undefined || doc.$schema === portableMcpSchema)) {
        const servers = isRecord(doc.mcpServers) ? doc.mcpServers : null;
        if (servers) {
          const seenServers = new Set<string>();
          for (const [serverName, rawVal] of Object.entries(servers).sort(([a], [b]) => cmpCode(a, b))) {
            if (!isRecord(rawVal) || !antigravityServerUsable(rawVal)) continue;
            const key = serverName.toLowerCase();
            const serverDisabled = rawVal.disabled === true || rawVal.enabled === false;
            if (!serverDisabled) {
              if (seenServers.has(key)) continue;
              seenServers.add(key);
            }
            const meta = redactMcpMetadata(serverName, rawVal);
            items.push({
              slug,
              isHook: false,
              entry: {
                id: `installed:antigravity:plugin:${slug}:mcp:${serverFile}:${serverName}`,
                identityKey: `mcp:${key}`,
                kind: "mcp",
                name: serverName,
                scope: "installed",
                sourceLabel: labelFor(serverFile),
                sourcePath: serverDisplay,
                rootId: copyRootId,
                packId: "installed:gemini",
                precedenceRank: 30,
                eligible: !serverDisabled,
                ...(serverDisabled ? { ineligibleResolution: "disabled" as const, statusDetail: `Server disabled in ${serverFile}` } : {}),
                transport: meta.transport,
                commandSummary: meta.summary,
                costKind: "config-metadata",
                descriptionBytes: meta.redactedBytes,
                descriptionTokens: estimateTokens(meta.redactedBytes),
                totalFileBytes: meta.redactedBytes,
                totalFileTokens: estimateTokens(meta.redactedBytes),
                costSource: "config-only (env, headers, and URL path redacted)",
                reloadStatus,
              },
            });
          }
        }
      }
    }
  }

  if (!plugins || !items.length) return () => [];
  const previewSlugs = new Set([...contenders.map((contender) => contender.slug), ...Object.keys(plugins)]);
  const preview = state && previewSlugs.size ? antigravitySwitchPreview(home, gemini, packs, plugins, previewSlugs) : null;
  return (flipped?: Profile[]): RawLoadoutEntry[] => {
    const desired = flipped && preview?.(flipped);
    const effectivePlugins: Record<string, unknown> = desired ? { ...plugins } : plugins;
    if (desired) {
      for (const [slug, projected] of desired) {
        if (projected !== undefined) effectivePlugins[slug] = { enabled: projected };
      }
    }
    // A switch replaces an entire plugin entry. That can remove a repeated enabled key, but not a repeated
    // plugin id, settings field or key in an entry that Packdeck leaves untouched.
    const mapRepeated = repeated?.fields.has("plugins");
    const stillRepeated = repeated && (repeated.fields.size || repeated.pluginIds.size
      || [...repeated.enabledIn].some((id) => desired?.get(id) === undefined)) ? repeated : undefined;
    const effectiveRefused = mapRepeated ? [] : antigravityRefusedEntries(effectivePlugins);
    const ignored = effectiveRefused.length || stillRepeated ? antigravityPluginsRefusalMessage(effectiveRefused, stillRepeated) : undefined;
    const loadedNames = new Set<string>();
    const states = new Map<string, { state: "on" | "off" | "unknown"; detail: string }>();
    for (const contender of contenders) {
      const entry = Object.hasOwn(effectivePlugins, contender.slug) ? effectivePlugins[contender.slug] : undefined;
      const evaluated = antigravityPluginState({
        pluginId: contender.slug,
        hasFolder: true,
        manifest: contender.manifest,
        manifestStatus: contender.manifestStatus,
        entry,
        ignored: entry !== undefined || mapRepeated ? ignored : undefined,
        loadedNames,
      });
      states.set(contender.slug, {
        state: evaluated.state,
        detail: evaluated.detail === "Disabled in config.json plugins" ? "Plugin disabled in config.json" : evaluated.detail,
      });
    }
    return items.map(({ slug, isHook, hookEnabled, entry }) => {
      if (isHook) {
        return (desired?.get(slug) ?? hookEnabled) ? entry : {
          ...entry, eligible: false, ineligibleResolution: "disabled", statusDetail: "Plugin disabled in config.json",
        };
      }
      const evaluated = states.get(slug);
      return evaluated?.state === "on" ? entry : {
        ...entry,
        eligible: false,
        ineligibleResolution: "disabled",
        statusDetail: evaluated?.detail ?? "Plugin disabled in config.json",
      };
    });
  };
}

interface HookCommandIdentity {
  home?: HomeReading;
  argv?: readonly string[] | null;
  scriptBytes?: Buffer | null;
  scriptArgv?: readonly string[] | null;
  scriptLauncher?: readonly string[] | null;
}

// Only pack scripts contribute file bytes. Reading installed programs would conflate distinct commands that
// happen to have the same contents. Explicit argument lists already hold the words the agent passes.
function hookIdentityKey(
  event: string,
  matcher: string | undefined,
  kind: string,
  target: string,
  command: HookCommandIdentity = {},
): string {
  // Even without a home reference, a shell command needs its backslashes interpreted. A standalone file does not.
  const expanded = !command.argv && command.home !== undefined && (kind || "command").trim().toLowerCase() === "command"
    ? homeWrittenOut(target, command.home, { posixBlanks: process.platform !== "win32" })
    : target;
  const { sha256 } = comparableHookIdentity(
    event || "hook",
    matcher ?? "",
    kind,
    expanded,
    null,
    command.scriptBytes,
    "",
    command.scriptArgv,
    command.argv,
    command.scriptLauncher,
  );
  return `hook:${sha256}`;
}

function packHookCommand(hookPart: ExecPart): HookCommandIdentity {
  const launch = hookPart.launch;
  if (!launch || launch.length === 0) return {};
  const scriptAt = hookPart.entryPoints.length === 1 ? 0 : launch.length >= 2 && isPackInterpreter(launch[0]) ? 1 : -1;
  const scriptBytes = scriptAt >= 0 && hookPart.named[0] ? hookPart.support.get(hookPart.named[0]) ?? null : null;
  if (scriptBytes !== null) {
    return {
      scriptBytes,
      scriptArgv: qualifyPackHookWords(launch.slice(scriptAt + 1), hookPart.alias),
      scriptLauncher: normalizeLauncher(scriptAt === 0 ? hookPart.runWith : [launch[0]]),
    };
  }
  return { argv: qualifyPackHookWords(launch, hookPart.alias) };
}

function walkFilesWithWarnings(
  dir: string,
  predicate: (name: string) => boolean,
  warnings: LoadoutWarning[],
  scope: LoadoutWarning["scope"],
  baseDir = dir,
): Array<{ file: string; rel: string }> {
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
      out.push(...walkFilesWithWarnings(full, predicate, warnings, scope, baseDir));
    } else if (entry.isFile() && predicate(entry.name)) {
      out.push({ file: full, rel: path.relative(baseDir, full).split(path.sep).join("/") });
    }
  }
  return out;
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

function safeStatDir(target: string, warnings: LoadoutWarning[], scope: LoadoutWarning["scope"]): "dir" | "missing" | "not-dir" | "error" {
  try {
    return fs.statSync(target).isDirectory() ? "dir" : "not-dir";
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return "missing";
    if (code === "ENOTDIR") return "not-dir";
    warnings.push({ path: target, scope, message: `Could not inspect ${path.basename(target)}: ${code ?? String(error)}` });
    return "error";
  }
}

interface WorkspaceScan {
  path: string;
  exists: boolean;
  detectedDirs: string[];
  warnings: LoadoutWarning[];
  entriesByHarness: Map<HarnessId, RawLoadoutEntry[]>;
  dirsByHarness: Map<HarnessId, Set<string>>;
}

function scanWorkspaceOverrides(
  workspaceDir: string,
  readSkillCost: ReturnType<typeof makeSkillCostReader>,
  hookHome: HookHome,
  codex: CodexListing,
): WorkspaceScan {
  const warnings: LoadoutWarning[] = [];
  const entriesByHarness = new Map<HarnessId, RawLoadoutEntry[]>();
  const dirsByHarness = new Map<HarnessId, Set<string>>();
  const detectedDirs: string[] = [];
  const resolved = path.resolve(workspaceDir);

  const rootKind = safeStatDir(resolved, warnings, "workspace");
  if (rootKind !== "dir") {
    if (rootKind === "missing") {
      warnings.push({ path: resolved, scope: "workspace", message: "Workspace folder does not exist" });
    } else if (rootKind === "not-dir") {
      warnings.push({ path: resolved, scope: "workspace", message: "Workspace path is not a folder" });
    }
    return { path: resolved, exists: false, detectedDirs, warnings, entriesByHarness, dirsByHarness };
  }

  for (const relDir of WORKSPACE_OVERRIDE_DIRS) {
    const fullDir = path.join(resolved, ...relDir.split("/"));
    if (safeStatDir(fullDir, warnings, "workspace") !== "dir") continue;
    detectedDirs.push(relDir);

    const skillDir = relDir === ".github/skills" ? fullDir : path.join(fullDir, "skills");
    if (safeStatDir(skillDir, warnings, "workspace") === "dir") {
      const readers = WORKSPACE_SKILL_READERS[relDir];
      for (const h of readers) addDir(dirsByHarness, h, relDir);
      const skillFiles = walkFilesWithWarnings(skillDir, (n) => n === "SKILL.md", warnings, "workspace");
      for (const found of skillFiles) {
        const dir = path.dirname(found.file);
        const rel = path.relative(skillDir, dir).split(path.sep).join("/") || ".";
        const fallback = path.basename(dir);
        const costs = readSkillCost(found.file, fallback, "workspace");
        for (const harness of readers) {
          if (!loadsSkillAt(harness, relDir.slice(1), rel)) continue;
          pushToMap(entriesByHarness, harness, {
            id: `ws:${harness}:skill:${relDir}:${rel}`,
            identityKey: `skill:${costs.name.toLowerCase()}`,
            kind: "skill",
            name: costs.name,
            scope: "workspace",
            sourceLabel: `${relDir === ".github/skills" ? ".github/skills" : `${relDir}/skills`}/${rel}`,
            sourcePath: dir,
            rootId: `ws:${relDir}`,
            precedenceRank: workspaceSkillRank(harness, relDir),
            // No agent loads a SKILL.md it cannot read, and the folder's name must not stand in for another copy's.
            eligible: !costs.unreadable,
            ...(costs.unreadable ? { ineligibleResolution: "disabled" as const, statusDetail: "SKILL.md could not be read" } : {}),
            contentHash: costs.contentHash,
            ...besideOthers(harness, dir),
            costKind: "prompt-description",
            descriptionBytes: costs.descriptionBytes,
            descriptionTokens: costs.descriptionTokens,
            totalFileBytes: costs.totalFileBytes,
            totalFileTokens: costs.totalFileTokens,
            costSource: costs.costSource,
            ...(harness === "codex" ? codex.inFolder(costs, dir) : {}),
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
        if (safeStatDir(agentDir, warnings, "workspace") !== "dir") continue;
        for (const h of agentReaders) addDir(dirsByHarness, h, relDir);
        for (const item of walkFilesWithWarnings(agentDir, (n) => n.toLowerCase().endsWith(".md"), warnings, "workspace")) {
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
              precedenceRank: workspaceConfigRank(harness, relDir),
              eligible: true,
              contentHash: costs.contentHash,
              agentKind: "agent",
              costKind: "prompt-description",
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

    const cmdReaders = WORKSPACE_CONFIG_READERS[relDir];
    if (cmdReaders) {
      const cmdSubdirs = relDir === ".opencode" ? ["commands", "command"] : ["commands"];
      for (const sub of cmdSubdirs) {
        const cmdDir = path.join(fullDir, sub);
        if (safeStatDir(cmdDir, warnings, "workspace") !== "dir") continue;
        for (const h of cmdReaders) addDir(dirsByHarness, h, relDir);
        for (const item of walkFilesWithWarnings(cmdDir, (n) => n.toLowerCase().endsWith(".md"), warnings, "workspace")) {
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
              precedenceRank: workspaceConfigRank(harness, relDir),
              eligible: true,
              contentHash: costs.contentHash,
              costKind: "prompt-description",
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
        if (!parsed) {
          warnings.push({ path: filePath, scope: "workspace", message: `Could not parse ${relDir}/${hf} as JSON` });
          continue;
        }
        const obj = parsed.value && typeof parsed.value === "object" && !Array.isArray(parsed.value)
          ? (parsed.value as Record<string, unknown>)
          : null;
        const hooksObj = obj?.hooks && typeof obj.hooks === "object" && !Array.isArray(obj.hooks)
          ? (obj.hooks as Record<string, unknown>)
          : relDir === ".cursor" && obj ? obj : null;
        if (!hooksObj) continue;
        for (const h of cmdReaders) addDir(dirsByHarness, h, relDir);
        const rank = hf === "settings.local.json" ? 9 : workspaceConfigRank("claude", relDir);
        addWorkspaceHooksFromObject(hooksObj, relDir, hf, filePath, rank, cmdReaders, entriesByHarness, hookHome);
      }

      // Claude Code reads project MCP servers from repo-root .mcp.json (handled below), not .claude/mcp.json.
      const mcpCandidates = relDir === ".opencode"
        ? [{ file: "opencode.json", key: "mcp" }, { file: "opencode.jsonc", key: "mcp" }]
        : relDir === ".cursor"
          ? [{ file: "mcp.json", key: "mcpServers" }]
          : [];
      for (const cand of mcpCandidates) {
        const filePath = path.join(fullDir, cand.file);
        const read = safeReadUtf8(filePath, MAX_READ_BYTES, warnings, "workspace");
        if (!read) continue;
        const parsed = parseJsonOrJsonc(read.text);
        if (!parsed) {
          warnings.push({ path: filePath, scope: "workspace", message: `Could not parse ${relDir}/${cand.file} as JSON` });
          continue;
        }
        const obj = parsed.value && typeof parsed.value === "object" && !Array.isArray(parsed.value)
          ? (parsed.value as Record<string, unknown>)
          : null;
        const servers = obj?.[cand.key] && typeof obj[cand.key] === "object" && !Array.isArray(obj[cand.key])
          ? (obj[cand.key] as Record<string, unknown>)
          : null;
        if (!servers) continue;
        for (const h of cmdReaders) addDir(dirsByHarness, h, relDir);
        for (const [name, rawVal] of Object.entries(servers)) {
          if (!rawVal || typeof rawVal !== "object" || Array.isArray(rawVal)) continue;
          const meta = redactMcpMetadata(name, rawVal as Record<string, unknown>);
          for (const harness of cmdReaders) {
            pushToMap(entriesByHarness, harness, {
              id: `ws:${harness}:mcp:${relDir}:${cand.file}:${name}`,
              identityKey: `mcp:${name.toLowerCase()}`,
              kind: "mcp",
              name,
              scope: "workspace",
              sourceLabel: `${relDir}/${cand.file}`,
              sourcePath: filePath,
              rootId: `ws:${relDir}`,
              precedenceRank: workspaceConfigRank(harness, relDir),
              eligible: true,
              transport: meta.transport,
              commandSummary: meta.summary,
              costKind: "config-metadata",
              descriptionBytes: meta.redactedBytes,
              descriptionTokens: estimateTokens(meta.redactedBytes),
              totalFileBytes: meta.redactedBytes,
              totalFileTokens: estimateTokens(meta.redactedBytes),
              costSource: "config-only (env, headers, and URL path redacted)",
              reloadStatus: "Workspace override (next session)",
            });
          }
        }
      }
    }
  }

  // Claude Code (and Grok Build) read project MCP servers from repo-root .mcp.json.
  const rootMcp = path.join(resolved, ".mcp.json");
  const rootMcpRead = safeReadUtf8(rootMcp, MAX_READ_BYTES, warnings, "workspace");
  if (rootMcpRead) {
    const parsed = parseJsonOrJsonc(rootMcpRead.text);
    if (!parsed) {
      warnings.push({ path: rootMcp, scope: "workspace", message: "Could not parse .mcp.json as JSON" });
    } else {
      const obj = parsed.value && typeof parsed.value === "object" && !Array.isArray(parsed.value)
        ? (parsed.value as Record<string, unknown>)
        : null;
      const servers = obj?.mcpServers && typeof obj.mcpServers === "object" && !Array.isArray(obj.mcpServers)
        ? (obj.mcpServers as Record<string, unknown>)
        : null;
      if (servers) {
        for (const [name, rawVal] of Object.entries(servers)) {
          if (!rawVal || typeof rawVal !== "object" || Array.isArray(rawVal)) continue;
          const meta = redactMcpMetadata(name, rawVal as Record<string, unknown>);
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
              costKind: "config-metadata",
              descriptionBytes: meta.redactedBytes,
              descriptionTokens: estimateTokens(meta.redactedBytes),
              totalFileBytes: meta.redactedBytes,
              totalFileTokens: estimateTokens(meta.redactedBytes),
              costSource: "config-only (env, headers, and URL path redacted)",
              reloadStatus: "Workspace override (next session)",
            });
          }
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
  hookHome: HookHome,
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
        const rawType = typeof h.type === "string" ? h.type.trim().toLowerCase() : "";
        const kind = rawType || (typeof h.url === "string" ? "http" : "command");
        const command = typeof h.command === "string" ? h.command : undefined;
        const url = typeof h.url === "string" ? h.url : undefined;
        if (!command && !url) return;
        const argv = command && Array.isArray(h.args)
          ? [command, ...h.args.filter((arg): arg is string => typeof arg === "string")]
          : undefined;
        const display = safeHookDisplay({ kind, event, matcher, command, url, ...(argv ? { argv, explicitArgv: true } : {}) });
        const target = command ?? (url ? redactUrlOrigin(url) : "");
        const safeJson = JSON.stringify({ event, ...(matcher ? { matcher } : {}), kind, target: url ? redactUrlOrigin(url) : path.basename((command ?? "").split(/\s+/)[0] ?? "") });
        const safeBytes = Buffer.byteLength(safeJson, "utf8");
        const { claude, everywhere } = hookHome({ command, sourceFile: filePath, shell: h.shell, env: h.env, explicitArgv: !!argv });
        for (const harness of readers) {
          const reading = harness === "claude" && relDir === ".claude" ? claude : everywhere;
          pushToMap(entriesByHarness, harness, {
            id: `ws:${harness}:hook:${relDir}:${fileName}:${event}:${gIdx}:${hIdx}`,
            identityKey: hookIdentityKey(event, matcher, kind, target, { argv, home: command !== undefined ? reading : undefined }),
            kind: "hook",
            name: display.name,
            scope: "workspace",
            sourceLabel: `${relDir}/${fileName}`,
            sourcePath: filePath,
            rootId: `ws:${relDir}`,
            precedenceRank,
            eligible: true,
            event,
            ...(matcher ? { matcher } : {}),
            commandSummary: display.summary,
            costKind: "config-metadata",
            descriptionBytes: safeBytes,
            descriptionTokens: estimateTokens(safeBytes),
            totalFileBytes: safeBytes,
            totalFileTokens: estimateTokens(safeBytes),
            costSource: "config-only (command args and URL path redacted)",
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

function partTargetsHarness(part: ExecPart, harness: HarnessId): boolean {
  if (part.inText) return harness === "claude";
  if (part.kind === "server") {
    if (harness !== "claude" && harness !== "codex") return false;
    return !("reason" in targetEntry(part, harness as Target));
  }
  if (part.kind === "hook") {
    if (harness === "grok") return !("reason" in targetEntry(part, "claude"));
    if (harness !== "claude" && harness !== "codex" && harness !== "antigravity") return false;
    return !("reason" in targetEntry(part, harness as Target));
  }
  return false;
}

interface ProfilePartSelection {
  wholePackIds: Set<string>;
  selectedHookIds: Set<string>;
  selectedAgentMembers: Profile["members"];
  candidatePackIds: string[];
}

// Mirror apply.ts: whole-pack members bring all parts; single-skill members bring only their skill;
// explicit kind:"hook" / kind:"agent" members bring only that hook or agent.
function profilePartSelection(profile: Profile): ProfilePartSelection {
  const wholePackIds = new Set(
    profile.members
      .filter((member) => member.skillName === undefined && isSkillMember(member))
      .map((member) => member.packId),
  );
  const selectedHookIds = new Set(
    profile.members
      .filter((member) => member.kind === "hook" && member.memberId)
      .map((member) => member.memberId!),
  );
  const selectedAgentMembers = profile.members.filter((member) => member.kind === "agent");
  const candidatePackIds = [
    ...new Set([
      ...wholePackIds,
      ...profile.members
        .filter((member) => (member.kind === "hook" || member.kind === "agent") && !member.packId.startsWith("installed:"))
        .map((member) => member.packId),
    ]),
  ];
  return { wholePackIds, selectedHookIds, selectedAgentMembers, candidatePackIds };
}

type ProfileHookUse = "left-out" | "not-confirmed" | { standsBy: string };
type ProfileHookReader = (slug: string, part: ExecPart) => ProfileHookUse | undefined;

type CommandEntries = Map<string, Omit<RawLoadoutEntry, "reloadStatus">[]>;
function buildProfileEntriesForHarness(
  harness: HarnessId,
  profiles: readonly Profile[],
  commands: CommandEntries,
  packsById: Map<string, PackRecord>,
  partsByPack: Map<string, PluginParts[]>,
  given: ReturnType<typeof givenHarnesses>,
  heldOff: ReturnType<typeof profileCopiesHeldOff>,
  approvals: Approval[],
  reloadText: string,
  readSkillCost: ReturnType<typeof makeSkillCostReader>,
  codex: CodexListing,
  warnings: LoadoutWarning[],
  hookUse?: ProfileHookReader,
): { entries: RawLoadoutEntry[]; claimedPartIds: Set<string> } {
  const claimedPartIds = new Set<string>();
  if (!harnessSupportsProfiles(harness)) return { entries: [], claimedPartIds };
  const out: RawLoadoutEntry[] = [];
  const packs = [...packsById.values()];

  for (const profile of profiles) {
    if (!profile.on) continue;

    if (harness !== "antigravity") {
      for (const command of commands.get(profile.name) ?? []) out.push({ ...command, reloadStatus: reloadText });

      // 1. Skills from profile members. Packdeck delivers no profile plugin to Antigravity; installed copies count below.
      let skills: SkillRecord[] = [];
      try {
        skills = profileSkills(profile, packs);
      } catch (error) {
        warnings.push({
          scope: "library",
          message: `Profile "${profile.name}": ${error instanceof Error ? error.message : String(error)}`,
        });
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
      const listedSkillDirs = new Set<string>();
      for (const skill of skills) {
        const dirKey = path.resolve(skill.directory);
        if (listedSkillDirs.has(dirKey)) continue;
        listedSkillDirs.add(dirKey);
        const rel = skill.relativePath ?? path.basename(skill.directory);
        const costs = readSkillCost(skillTextFile(skill), skill.name, "library");
        const switchedOff = !(given(skill) as readonly HarnessId[]).includes(harness);
        const heldBack = switchedOff ? "Switched off in Packdeck" : costs.unreadable ? "SKILL.md could not be read"
          : heldOff(harness, skill.name) ? "Switched off in the agent's own settings" : null;
        out.push({
          id: `profile:${profile.name}:skill:${skill.packId}:${rel}`,
          identityKey: `skill:${costs.name.toLowerCase()}`,
          kind: "skill",
          name: costs.name,
          scope: "profile",
          sourceLabel: `profile:${profile.name} (${skill.packId})`,
          sourcePath: skill.directory,
          ...(skill.textFile ? { textFile: skill.textFile } : {}),
          rootId: `profile:${profile.name}`,
          precedenceRank: 40,
          profileOrder: listedSkillDirs.size,
          eligible: !heldBack,
          ...(heldBack ? { ineligibleResolution: "disabled" as const, statusDetail: heldBack } : {}),
          contentHash: costs.contentHash,
          profileName: profile.name,
          packId: skill.packId,
          costKind: "prompt-description",
          descriptionBytes: costs.descriptionBytes,
          descriptionTokens: costs.descriptionTokens,
          totalFileBytes: costs.totalFileBytes,
          totalFileTokens: costs.totalFileTokens,
          costSource: costs.costSource,
          ...(harness === "codex" ? codex.inProfile(costs, profile.name) : {}),
          reloadStatus: reloadText,
        });
      }
    }

    // 2. Parts contributed by whole-pack members or explicit kind:"hook"/kind:"agent" members,
    // filtered by target agent and deduplicated by apply.ts's per-profile name claims.
    const takenServer = new Set<string>();
    const takenAgent = new Set<string>();
    const sel = profilePartSelection(profile);
    for (const packId of sel.candidatePackIds) {
      const isWhole = sel.wholePackIds.has(packId);
      const pluginParts = partsByPack.get(packId) ?? [];
      for (const group of pluginParts) {
        for (const server of group.servers) {
          if (!isWhole) continue;
          if (!partTargetsHarness(server, harness)) continue;
          const approved = approvedNow(approvals, server);
          if (approved && !server.inText) {
            const key = server.key.toLowerCase();
            if (takenServer.has(key)) continue;
            takenServer.add(key);
          }
          claimedPartIds.add(server.id);
          out.push(execPartToMcpEntry(server, harness, profile.name, packId, approvals, reloadText));
        }
        for (const hookPart of group.hooks) {
          if (!isWhole && !sel.selectedHookIds.has(hookPart.id)) continue;
          if (!partTargetsHarness(hookPart, harness)) continue;
          claimedPartIds.add(hookPart.id);
          const row = execPartToHookEntry(hookPart, harness, profile.name, packId, approvals, reloadText);
          const use = row.eligible ? hookUse?.(pluginSlug(profile.name), hookPart) : undefined;
          if (use === "left-out") out.push({ ...row, eligible: false, ineligibleResolution: "left-out" });
          else if (use === "not-confirmed") out.push({ ...row, eligible: false, statusDetail: "No loaded profile copy confirmed" });
          else if (use) out.push({ ...row, identityKey: row.id, statusDetail: `Runs only if the agent cannot find ${use.standsBy}` });
          else out.push(row);
        }
        if (harness === "claude" || harness === "grok") {
          for (const agentPart of group.agents) {
            const text = agentPart.bytes.toString("utf8");
            const fallbackName = path.basename(agentPart.name).replace(/\.md$/i, "");
            const costs = markdownPartCosts(text, agentPart.bytes.byteLength, fallbackName);
            const selected = isWhole || sel.selectedAgentMembers.some(
              (member) =>
                member.packId === packId &&
                (member.memberId === `library:${packId}:agent:${agentPart.name}` ||
                  member.memberId === agentPart.name ||
                  member.memberName?.toLowerCase() === costs.name.toLowerCase()),
            );
            if (!selected) continue;
            const agentKey = agentPart.name.toLowerCase();
            if (takenAgent.has(agentKey)) continue;
            takenAgent.add(agentKey);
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
              contentHash: costs.contentHash,
              agentKind: "agent",
              profileName: profile.name,
              packId,
              costKind: "prompt-description",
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
  }

  return { entries: out, claimedPartIds };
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
    costKind: "config-metadata",
    descriptionBytes: meta.redactedBytes,
    descriptionTokens: estimateTokens(meta.redactedBytes),
    totalFileBytes: meta.redactedBytes,
    totalFileTokens: estimateTokens(meta.redactedBytes),
    costSource: "config-only (env, headers, and URL path redacted)",
    reloadStatus: reloadText,
  };
}

// Packdeck writes Antigravity's grouped tool events under Antigravity's own tool names and its other events as bare
// entries without a matcher, matching src/apply.ts and src/dedupe.ts.
function hookMatcherForHarness(hookPart: ExecPart, harness: HarnessId): string | undefined {
  if (harness !== "antigravity") return hookPart.matcher;
  if (!antigravityHookGrouped(hookPart.event)) return undefined;
  const translated = antigravityMatcher(hookPart.matcher);
  if (translated === null) return hookPart.matcher;
  return translated || undefined;
}

function execPartToHookEntry(
  hookPart: ExecPart,
  harness: HarnessId,
  profileName: string | undefined,
  packId: string,
  approvals: Approval[],
  reloadText: string,
): RawLoadoutEntry {
  const isApproved = approvedNow(approvals, hookPart);
  const isRefused = hookPart.refused !== null;
  const kind = hookPart.host ? "http" : "command";
  const matcher = hookMatcherForHarness(hookPart, harness);
  const display = safeHookDisplay({
    kind,
    event: hookPart.event ?? "Hook",
    matcher,
    command: hookPart.host ? undefined : hookPart.command,
    url: hookPart.host ? `https://${hookPart.host}` : undefined,
    host: hookPart.host,
  });
  const safeBytes = Buffer.byteLength(display.summary, "utf8");
  const target = hookPart.host ?? hookPart.command;
  return {
    id: `${profileName ? `profile:${profileName}` : `lib:${packId}`}:hook:${harness}:${hookPart.id}`,
    identityKey: hookIdentityKey(
      hookPart.event ?? "Hook",
      matcher,
      kind,
      target,
      kind === "command" ? packHookCommand(hookPart) : undefined,
    ),
    kind: "hook",
    name: display.name,
    scope: "profile",
    sourceLabel: profileName ? `profile:${profileName} (${packId})` : `library:${packId}`,
    sourcePath: `${packId}/${hookPart.config}`,
    rootId: profileName ? `profile:${profileName}` : `library:${packId}`,
    precedenceRank: 40,
    eligible: !isRefused && isApproved && harness !== "antigravity",
    ...(isRefused
      ? { ineligibleResolution: "refused" as const, statusDetail: `Refused: ${hookPart.refused}` }
      : !isApproved
        ? { ineligibleResolution: "needs-approval" as const, statusDetail: harness === "antigravity" ? "Needs exact-byte approval" : "Needs exact-byte approval before loading" }
        : harness === "antigravity"
          ? { ineligibleResolution: "comparison" as const }
          : {}),
    event: hookPart.event,
    ...(matcher ? { matcher } : {}),
    commandSummary: display.summary,
    ...(profileName ? { profileName } : {}),
    packId,
    costKind: "config-metadata",
    descriptionBytes: safeBytes,
    descriptionTokens: estimateTokens(safeBytes),
    totalFileBytes: safeBytes,
    totalFileTokens: estimateTokens(safeBytes),
    costSource: "config-only (command args and URL path redacted)",
    reloadStatus: reloadText,
  };
}

function profileCommandEntry(cmd: ProfileCommand, harness: HarnessId, profileName: string, codex: CodexListing): Omit<RawLoadoutEntry, "reloadStatus"> {
  const { packId } = cmd;
  const cmdName = cmd.name.replace(/\.md$/i, "").split("/").join(":");
  const text = cmd.bytes.toString("utf8");
  const costs = markdownPartCosts(text, cmd.bytes.byteLength, cmdName);
  return {
    id: `profile:${profileName}:command:${harness}:${cmd.name}`,
    identityKey: `command:${cmdName.toLowerCase()}`,
    kind: "command",
    name: cmdName,
    scope: "profile",
    sourceLabel: `profile:${profileName} (${packId})`,
    sourcePath: `${packId}/${cmd.file}`,
    rootId: `profile:${profileName}`,
    precedenceRank: 40,
    eligible: true,
    contentHash: costs.contentHash,
    profileName,
    packId,
    costKind: "prompt-description",
    descriptionBytes: costs.descriptionBytes,
    descriptionTokens: costs.descriptionTokens,
    totalFileBytes: costs.totalFileBytes,
    totalFileTokens: costs.totalFileTokens,
    costSource: costs.costSource,
    ...(harness === "codex" ? codex.inProfile(costs, profileName, cmd.file.split("/")[0]) : {}),
  };
}

// Strictly local, read-only calculation of every coding agent's effective session loadout and context cost.
export function computeLoadout(homes: Homes, home: string, options: ComputeLoadoutOptions = {}): LoadoutReport {
  const emptied = emptiedAgentFolders(home, homes, { showing: true });
  return whileShowing(() => readLoadout(homes, home, options, emptied), emptied);
}

// The part of Node's message that holds the path is cut: blind-spots and the loadout print a warning's path first and
// would show it twice, and the trigger test leaves its own path out when the message already holds it.
const withoutPath = (error: Error): string => error.message.split(", ")[0];

function readLoadout(homes: Homes, home: string, options: ComputeLoadoutOptions, emptied: ClosedFolder[]): LoadoutReport {
  const closed = [...closedAgentFolders(homes), ...emptied];
  const warnings: LoadoutWarning[] = closed.map((folder) => folder.emptied
    ? { path: folder.path, scope: "user", message: "Found an agent's folder empty, though Packdeck changed something in it before", emptied: true }
    : { path: folder.path, scope: "user", message: `Could not open an agent's folder: ${withoutPath(folder.error)}` });
  // Two agents can share a folder, which is named once.
  const unopened = (what: string) => (folder: string, error: NodeJS.ErrnoException) => {
    if (insideClosed(closed, folder) || warnings.some((warning) => warning.path === folder)) return;
    warnings.push({ path: folder, scope: "user", message: `Could not open ${what}: ${withoutPath(error)}` });
  };
  const readSkillCost = makeSkillCostReader(warnings);
  const codexSetting = readCodexSkillDescriptions(homes.codex);
  if (codexSetting.warning && !insideClosed(closed, codexSetting.warning.path)) warnings.push({ ...codexSetting.warning, scope: "user" });
  const codex = codexListing(homes, home, codexSetting.showDescriptions);
  const readSettings = auditSettingsReader(homes);
  const paused = new Set(homes.inactiveAgents ?? []);
  const pendingSet = new Set(options.pendingReloads ?? []);
  const reports = harnessReports(homes);
  const packs = loadPacks(home);
  const packsById = new Map(packs.map((p) => [p.id, p]));
  const { profiles, error: profilesError } = readProfiles(home);
  const { switches, error: switchesError } = readSwitches(home);
  for (const [file, error] of [[PROFILES_FILE, profilesError], [SWITCHES_FILE, switchesError], [STATE_FILE, readState(home).error]] as const) {
    if (error) warnings.push({ path: path.join(home, file), scope: "library", message: error });
  }
  const given = givenHarnesses(packs, switches);
  const heldOff = profileCopiesHeldOff(homes);
  let approvals: Approval[] = [];
  try {
    approvals = loadApprovals(home);
  } catch (error) {
    warnings.push({ scope: "library", message: `Could not read approvals.json: ${error instanceof Error ? error.message : String(error)}` });
  }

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
  const installedSkills: SkillRecord[] = [];
  for (const root of homes.skillRoots) {
    try {
      installedSkills.push(...rootSkills(root, quarantine, {
        knownName: recordedName(home, root),
        unopened: unopened(`a folder in ${root.id} skills`),
      }));
    } catch (error) {
      warnings.push({ path: root.path, scope: "user", message: `Could not scan ${root.id} skills: ${error instanceof Error ? error.message : String(error)}` });
    }
  }
  const installedInventory = buildInstalledInventory(homes, home, installedSkills, undefined, readSettings);
  let hookScan: ReturnType<typeof scanLoadoutHooks> | undefined;
  try {
    hookScan = scanLoadoutHooks(homes, home, { unopened: unopened("a hook folder"), unopenedPlugins: unopened("a plugins folder"), readSettings });
  } catch (error) {
    warnings.push({ scope: "user", message: `Could not scan hooks: ${error instanceof Error ? error.message : String(error)}` });
  }
  // Apply deduplicates each profile against agent settings and its own members, even when the profile is off.
  // The same plan can answer each toggle preview, but cannot say what an already published copy holds today.
  let plannedHooks: ReturnType<typeof buildApplyDedupePlan>["bySlug"] | undefined;
  if (profiles.length && approvals.length && [...partsByPack.values()].some((groups) => groups.some((group) => group.hooks.length))) {
    try {
      plannedHooks = buildApplyDedupePlan(home, homes, profiles, packs, approvals, inventory, switches, loadSettings(home).grokDedupeMode ?? "smart-omission", readSettings).bySlug;
    } catch (error) {
      warnings.push({ scope: "library", message: `Could not check what Apply would leave out: ${error instanceof Error ? error.message : String(error)}` });
    }
  }
  let subagents: ReturnType<typeof scanAgents> = [];
  try {
    subagents = scanAgents(homes, home, { unopened: unopened("a subagent folder") });
  } catch (error) {
    warnings.push({ scope: "user", message: `Could not scan subagents: ${error instanceof Error ? error.message : String(error)}` });
  }
  // The loadout counts no installed command, so this only names the folders of commands that could not be opened.
  installedCommandFiles(homes, unopened("a command folder"));

  const hookHome = readHookHome(homes);
  const workspace = options.workspaceDir ? scanWorkspaceOverrides(options.workspaceDir, readSkillCost, hookHome, codex) : null;
  if (workspace) warnings.push(...workspace.warnings);

  // An already-on profile contributes only copies we can see. Draft just the profiles a preview could
  // switch on, so flipping another switch cannot make a missing publication reappear in the totals.
  const publications = commandPublications(homes, home, packs);
  const projected = projectedCommands(homes);
  const commandsByAgent = new Map<HarnessId, CommandEntries>();
  let preview: ReturnType<typeof profileFilePreview> | undefined;
  for (const profile of profiles) {
    const receive = (agent: HarnessId, cmd: ProfileCommand) => {
      let byProfile = commandsByAgent.get(agent);
      if (!byProfile) commandsByAgent.set(agent, byProfile = new Map());
      let entries = byProfile.get(profile.name);
      if (!entries) byProfile.set(profile.name, entries = []);
      entries.push(profileCommandEntry(cmd, agent, profile.name, codex));
    };
    if (profile.on) {
      const uncertain = new Set<HarnessId>();
      publications(profile, receive, (agent) => uncertain.add(agent));
      if (uncertain.size) warnings.push({ scope: "library", message: `Could not verify command publication for ${profile.name} on ${[...uncertain].map(agentName).join(", ")}` });
    } else if (profile.members.some((m) => m.kind === "command" || (isWholePackMember(m) && partsByPack.get(m.packId)?.some((g) => g.commands.length)))) {
      try {
        preview ??= profileFilePreview(home, homes, profiles, packs, approvals, inventory, switches, readSettings);
        projected(profile, preview(profile), receive);
      } catch {
        warnings.push({ scope: "library", message: `Could not preview the commands in ${profile.name}` });
      }
    }
  }

  const agents: AgentLoadout[] = [];
  for (const report of reports) {
    const harness = report.id;
    const isPaused = paused.has(harness);
    const pendingReload = pendingSet.has(report.display) || pendingSet.has(reloadLine(HARNESSES.find((s) => s.id === harness)!));
    const reloadStatus: AgentLoadout["reloadStatus"] = report.folderClosed
      ? report.emptiedFolders ? "emptied" : "closed"
      : isPaused
        ? "paused"
        : pendingReload
          ? "pending"
          : report.folderFound
            ? "active"
            : "not-detected";
    const reloadDetail = report.folderClosed
      ? `Packdeck ${report.emptiedFolders ? "found this agent's folder empty" : "could not open this agent's folder"}, so what it loads is unknown`
      : isPaused
        ? "Paused in Plugins"
        : pendingReload
          ? `Pending: ${report.reload}`
          : report.folderFound
            ? `Ready (${report.reload} after changes)`
            : "Agent folder not detected on this computer";

    const baseRaw: RawLoadoutEntry[] = [];

    if (workspace) {
      const wsEntries = workspace.entriesByHarness.get(harness);
      if (wsEntries) baseRaw.push(...wsEntries);
    }

    // Installed skills in harness precedence order (Claude Code personal outranks project .claude/skills).
    const readIds = report.roots.map((r) => r.id);
    const rootOrder = new Map<string, number>(readIds.map((r, idx) => [r, idx]));
    for (const skill of installedInventory) {
      const state = skill.states.find((s) => s.harness === harness);
      if (!state) continue;
      const rootIdx = rootOrder.get(skill.rootId) ?? 5;
      const costs = readSkillCost(skillTextFile(skill), skill.name, "user");
      const eligible = !skill.unreadable && (state.status === "on" || state.status === "custom-external" || (state.status === "read-only" && !skill.quarantined));
      baseRaw.push({
        id: `installed:${harness}:skill:${skill.key}`,
        identityKey: `skill:${costs.name.toLowerCase()}`,
        kind: "skill",
        name: costs.name,
        scope: "installed",
        sourceLabel: `${skill.rootId === "agents" ? "~/.agents/skills" : skill.rootId}/${skill.relativePath}`,
        sourcePath: skill.directory,
        ...(skill.textFile ? { textFile: skill.textFile } : {}),
        rootId: skill.rootId,
        precedenceRank: installedSkillRank(harness, rootIdx),
        eligible,
        ...(!eligible ? { ineligibleResolution: "disabled" as const, statusDetail: state.detail ?? state.status } : state.detail ? { statusDetail: state.detail } : {}),
        contentHash: costs.contentHash,
        ...besideOthers(harness, skill.directory),
        costKind: "prompt-description",
        descriptionBytes: costs.descriptionBytes,
        descriptionTokens: costs.descriptionTokens,
        totalFileBytes: costs.totalFileBytes,
        totalFileTokens: costs.totalFileTokens,
        costSource: costs.costSource,
        ...(harness === "codex" ? codex.inFolder(costs, skill.directory) : {}),
        reloadStatus: reloadDetail,
      });
    }

    // Policy and installed hooks only — library hooks live in profile entries so flipping a profile moves them.
    const hookOrder = new Map((HOOK_ROOTS[harness] ?? []).map((r, idx) => [r, idx]));
    for (const hook of hookScan?.records ?? []) {
      if (hook.sourceKind === "library") continue;
      const state = hook.states.find((s) => s.harness === harness);
      if (!state && !hook.harnesses.includes(harness)) continue;
      const rank = hook.enforced ? 0 : 20 + (hookOrder.get(hook.rootId) ?? 5);
      // Antigravity and Codex ignore a settings hook whose event name they do not take; Antigravity can still run
      // UserPromptSubmit from an Agent Plugins copy, handled in antigravityCopies below.
      const writtenEvent = hook.rawEvent ?? hook.event;
      const ignored =
        !hook.enforced &&
        ((harness === "antigravity" && hook.storage === "inline-json" && !antigravityRuns(writtenEvent)) ||
          (harness === "codex" &&
            (hook.storage === "inline-json" || isCodexConfigTomlHook(hook)) &&
            !codexRuns(writtenEvent)));
      const eligible = hook.enforced ? true : (!ignored && !hook.quarantined && !hook.stashed && (state?.status === "on" || (isCodexConfigTomlHook(hook) && state?.status === "read-only")));
      const statusDetail = hook.enforced
        ? (hook.policyReason ?? "Enforced by policy")
        : (state?.detail ?? (!eligible ? (hook.quarantined ? "Quarantined" : hook.stashed ? "Stashed" : "Off") : undefined));
      const ignoredDetail = ignored && (harness === "antigravity" || (!hook.quarantined && !hook.stashed))
        ? harness === "codex"
          ? `Codex ignores ${formatIgnoredEvent(writtenEvent)} in settings`
          : `Antigravity ignores ${writtenEvent} in settings`
        : undefined;
      const { claude, everywhere } = hookHome(hook);
      const reading = harness === "claude" && hook.rootId === "claude" ? claude : everywhere;
      baseRaw.push({
        ...installedHookFields(
          ignored ? { ...hook, event: writtenEvent } : hook,
          hook.sourceFile,
          hook.storage === "standalone-file" ? undefined : reading,
        ),
        id: `hook:${harness}:${hook.id}`,
        scope: hook.enforced ? "policy" : "installed",
        sourceLabel: hook.enforced ? "policy" : `${hook.rootId}/${hook.relativePath}`,
        rootId: hook.rootId,
        precedenceRank: rank,
        eligible,
        ...(!eligible ? { ineligibleResolution: "disabled" as const } : {}),
        ...(ignoredDetail ? { statusDetail: ignoredDetail } : statusDetail ? { statusDetail } : {}),
        packId: hook.packId,
        reloadStatus: reloadDetail,
      });
    }
    const copyEntries = harness === "antigravity" && !report.folderClosed && !isPaused
      ? antigravityCopies(home, homes.gemini, packs, profiles, reloadDetail, warnings, hookHome, antigravityExcludes(homes, readSettings))
      : () => [];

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
        contentHash: read ? sha256Text(read.text) : agent.sha256,
        agentKind: agent.agentKind,
        packId: agent.packId,
        costKind: "prompt-description",
        descriptionBytes: desc.bytes,
        descriptionTokens: desc.tokens,
        totalFileBytes: fileSize,
        totalFileTokens: estimateTokens(fileSize),
        costSource: agent.description ? "name + description" : "name only",
        reloadStatus: reloadDetail,
      });
    }

    // Surface unapproved/refused library MCP servers and hooks not claimed by an active profile (0 loaded cost).
    const unclaimedLibParts = (claimed: Set<string>): RawLoadoutEntry[] => {
      if (!harnessSupportsProfiles(harness)) return [];
      const list: RawLoadoutEntry[] = [];
      for (const [packId, pluginParts] of partsByPack) {
        for (const group of pluginParts) {
          for (const server of group.servers) {
            if (claimed.has(server.id) || !partTargetsHarness(server, harness)) continue;
            if (server.refused === null && approvedNow(approvals, server)) continue;
            list.push(execPartToMcpEntry(server, harness, undefined, packId, approvals, reloadDetail));
          }
          for (const hookPart of group.hooks) {
            if (claimed.has(hookPart.id) || !partTargetsHarness(hookPart, harness)) continue;
            if (hookPart.refused === null && approvedNow(approvals, hookPart)) continue;
            list.push(execPartToHookEntry(hookPart, harness, undefined, packId, approvals, reloadDetail));
          }
        }
      }
      return list;
    };

    // Antigravity is not given the generated plugin; its profile rows still describe the offered hook form.
    const delivered = harness === "claude" || harness === "codex" || harness === "grok";
    const observedHook: ProfileHookReader | undefined = delivered ? (slug, part) => {
      const copy = hookScan?.loaded.get(part.id)?.find((item) => item.harness === harness && item.slug === slug);
      if (copy) return copy.standsBy ? { standsBy: copy.standsBy } : undefined;
      return hookScan?.inspected.get(harness)?.has(slug) ? "left-out" : "not-confirmed";
    } : undefined;
    const projectedHook: ProfileHookReader | undefined = delivered ? (slug, part) => {
      if (isPaused || (harness === "grok" && !report.folderFound)) return "not-confirmed";
      if (!plannedHooks) return observedHook?.(slug, part);
      const plan = plannedHooks.get(slug);
      if (plan?.omitHooks.get(part.id)?.has(harness)) return "left-out";
      const standsBy = plan?.askHooks.get(part.id)?.has(harness) && askedProgram(part);
      return standsBy ? { standsBy } : undefined;
    } : undefined;
    const commands: CommandEntries = report.folderFound && !isPaused ? commandsByAgent.get(harness) ?? new Map() : new Map();
    const current = buildProfileEntriesForHarness(harness, profiles, commands, packsById, partsByPack, given, heldOff, approvals, reloadDetail, readSkillCost, codex, warnings, observedHook);
    // A closed folder holds the settings that decide what its agent loads, also from ~/.agents, a project or a profile that
    // is on, so nothing is listed for that agent.
    const entries = report.folderClosed ? [] : resolveLoadoutEntries([...baseRaw, ...copyEntries(), ...unclaimedLibParts(current.claimedPartIds), ...current.entries]);
    const totals = summarizeLoadoutEntries(entries);

    // What-if preview: flip one profile at a time and re-run resolution including library hooks.
    const profileImpacts: LoadoutProfileImpact[] = !report.folderClosed && harnessSupportsProfiles(harness)
      ? profiles.map((profile) => {
          const flippedProfiles = profiles.map((p) => (p.name === profile.name ? { ...p, on: !p.on } : p));
          const flipped = buildProfileEntriesForHarness(harness, flippedProfiles, commands, packsById, partsByPack, given, heldOff, approvals, reloadDetail, readSkillCost, codex, [], projectedHook);
          const projected = resolveLoadoutEntries([...baseRaw, ...copyEntries(flippedProfiles), ...unclaimedLibParts(flipped.claimedPartIds), ...flipped.entries]);
          const projectedTotals = summarizeLoadoutEntries(projected);
          return computeProfileImpact(profile.name, profile.on, entries, totals, projected, projectedTotals);
        })
      : [];

    agents.push({
      harness,
      label: report.label,
      short: report.short,
      display: report.display,
      folderFound: report.folderFound,
      ...(report.folderClosed ? { folderClosed: true as const } : {}),
      ...(report.emptiedFolders ? { folderEmptied: true as const } : {}),
      paused: isPaused,
      reload: report.reload,
      reloadStatus,
      reloadDetail,
      ...(harness === "codex" && !report.folderClosed && !codexSetting.showDescriptions ? { descriptionsOmitted: true as const } : {}),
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
    totalConfigOnlyBytes: agents.reduce((sum, a) => sum + a.totals.configOnlyBytes, 0),
    totalConfigOnlyTokens: agents.reduce((sum, a) => sum + a.totals.configOnlyTokens, 0),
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
    ? report.agents.filter((a) => isAgentNamed(a.harness, agentFilter))
    : report.agents.filter((a) => a.folderFound || a.folderClosed || a.totals.loaded > 0 || a.workspaceDirsRead.length > 0 || a.entries.length > 0);
  if (agents.length === 0) {
    lines.push("No matching agents with detected folders or loaded items.");
    return lines.join("\n");
  }
  for (const agent of agents) {
    lines.push("");
    if (agent.folderClosed) {
      lines.push(`${agent.display} [${agent.reloadStatus}] — ${agent.reloadDetail}`);
      continue;
    }
    const cfg = agent.totals.configOnlyBytes > 0 ? ` · config-only ${agent.totals.configOnlyBytes} B` : "";
    lines.push(`${agent.display} [${agent.reloadStatus}] — ${agent.totals.loaded} loaded, ~${agent.totals.descriptionTokens} tok (${agent.totals.descriptionBytes} B prompt)${cfg}`);
    if (agent.totals.shadowed || agent.totals.duplicate || agent.totals.leftOut || agent.totals.needsApproval || agent.totals.refused) {
      const leftOut = agent.totals.leftOut ? `, left out: ${agent.totals.leftOut}` : "";
      lines.push(`  shadowed: ${agent.totals.shadowed}, duplicates: ${agent.totals.duplicate}${leftOut}, needs-approval: ${agent.totals.needsApproval}, refused: ${agent.totals.refused}`);
    }
    const kindSummary = KINDS.map((k) => {
      const b = agent.totals.byKind[k];
      if (!b.loaded && !b.shadowed && !b.leftOut && !b.needsApproval && !b.refused) return null;
      return k === "mcp" || k === "hook"
        ? `${k}: ${b.loaded} (${b.configOnlyBytes} B config)`
        : `${k}: ${b.loaded} (~${b.descriptionTokens} tok)`;
    }).filter(Boolean);
    if (kindSummary.length) lines.push(`  by kind: ${kindSummary.join(" · ")}`);
    if (agent.descriptionsOmitted && agent.totals.byKind.skill.loaded > 0) lines.push(`  skills: ${CODEX_OMITS_DESCRIPTIONS}`);
    for (const entry of agent.entries) {
      const tag = entry.resolution === "active" ? "ON" : entry.resolution === "left-out" ? "LEFT OUT" : entry.resolution.toUpperCase();
      if (entry.resolution === "comparison") {
        lines.push(`  [${tag}] ${entry.kind} ${entry.name} — ${entry.sourceLabel}. ${entry.statusDetail}`);
        continue;
      }
      const extra = agent.harness !== "antigravity" && entry.kind === "hook" && entry.winnerReason ? ` · ${entry.winnerReason}`
        : entry.shadowedBy ? ` (winner: ${entry.shadowedBy})` : entry.statusDetail ? ` (${entry.statusDetail})` : "";
      const cost = entry.costKind === "config-metadata"
        ? `${entry.descriptionBytes} B config-only`
        : `~${entry.descriptionTokens} tok (${entry.descriptionBytes} B)`;
      lines.push(`  [${tag}] ${entry.kind} ${entry.name} — ${cost} · ${entry.sourceLabel}${extra}`);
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
