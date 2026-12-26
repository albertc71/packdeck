import fs from "node:fs";
import path from "node:path";
import { whileShowing } from "./closed-folders.ts";
import { computeLoadout, entryTextFile, type AgentLoadout, type LoadoutEntry, type LoadoutWarning } from "./loadout.ts";
import { frontMatterText, readFrontMatter, SKILL_MD_BYTES } from "./front-matter.ts";
import { auditSettingsReader, readCodexSkillDescriptions } from "./harness-state.ts";
import { parseJsonOrJsonc } from "./hooks.ts";
import { createMcpAuditContext, redactMcpArgs, redactMcpUrl, scanMcpServers, type McpAuditContext } from "./mcp.ts";
import { packFilesRoot, pluginSlug, readPlain, routeLeaf, skillLinkName } from "./paths.ts";
import { packParts } from "./plugin-parts.ts";
import { packageRunnersAllowed } from "./store.ts";
import type { HarnessId, Homes, McpServerRecord } from "./types.ts";

// Codex's 32 KiB project_doc_max_bytes limits instruction files, not the skill catalog.
const SKILL_LISTING_LIMITS: Partial<Record<HarnessId, { perSkillChars: number; budgetPercent: number }>> = {
  claude: { perSkillChars: 1536, budgetPercent: 1 },
  codex: { perSkillChars: 1024, budgetPercent: 2 },
};
const DEFAULT_CLAUDE_WINDOW_TOKENS = 200_000;
const DEFAULT_CODEX_BUDGET_CHARS = 8000;
const CHARS_PER_TOKEN = 4;
// The loadout reads workspace configs up to this size, so a server it lists is classified from the same bytes.
const CONFIG_READ_BYTES = 1024 * 1024;

// Broad services such as databases are not grouped: two servers may be the only routes to different data.
const MCP_CAPABILITY_GROUPS: ReadonlyArray<{ id: string; label: string; words: readonly string[] }> = [
  { id: "browser", label: "Browser control", words: ["playwright", "puppeteer", "chrome devtools", "browsermcp", "browserbase", "selenium", "stagehand", "browser use"] },
  { id: "web-search", label: "Web search", words: ["brave search", "tavily", "exa", "perplexity", "serper", "searxng", "duckduckgo"] },
  { id: "library-docs", label: "Library documentation lookup", words: ["context7", "deepwiki", "ref tools", "docs mcp"] },
  { id: "memory", label: "Agent memory", words: ["memory", "mem0", "openmemory", "knowledge graph"] },
  { id: "filesystem", label: "File system access", words: ["filesystem", "desktop commander"] },
];

export interface SkippedSkillFolder {
  harness: HarnessId;
  display: string;
  rootId: string;
  folder: string;
  skills: string[];
  skillCount: number;
  readBy: string[];
}

export interface ClippedDescription {
  harness: HarnessId;
  display: string;
  skill: string;
  source: string;
  chars: number;
  capChars: number;
  effect: string;
}

export interface ListingBudget {
  harness: HarnessId;
  display: string;
  totalChars: number;
  budgetChars: number;
  overBy: number;
  budgetBasis: string;
  largest: Array<{ skill: string; chars: number }>;
}

export interface BundledSkills {
  server: string;
  serverId: string;
  config: string;
  skills: string[];
}

export interface CompetingServers {
  harness: HarnessId;
  display: string;
  group: string;
  label: string;
  servers: Array<{ name: string; source: string }>;
}

export interface BlindSpotAudit {
  generatedAt: string;
  readOnly: true;
  workspace: string | null;
  contextWindowTokens: number | null;
  skippedFolders: SkippedSkillFolder[];
  clippedDescriptions: ClippedDescription[];
  listingBudgets: ListingBudget[];
  bundledSkills: BundledSkills[];
  competingServers: CompetingServers[];
  notes: string[];
  warnings: LoadoutWarning[];
  summary: { skippedFolders: number; clippedDescriptions: number; listingsOverBudget: number; bundledServers: number; competingGroups: number };
}

export interface BlindSpotOptions {
  workspaceDir?: string;
  contextWindowTokens?: number;
}

// Reads at most maxBytes, as the loadout does, so a long SKILL.md is still measured by its front matter.
export function readHead(file: string, maxBytes: number): string | null {
  let fd: number | undefined;
  try {
    if (!fs.statSync(file).isFile()) return null;
    // Without O_NONBLOCK, a file swapped for a FIFO after the check above would block the audit; Windows has no such flag.
    fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0));
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) return null;
    const buffer = Buffer.alloc(Math.min(stat.size, maxBytes));
    let filled = 0;
    while (filled < buffer.length) {
      const read = fs.readSync(fd, buffer, filled, buffer.length - filled, filled);
      if (read === 0) break;
      filled += read;
    }
    return buffer.toString("utf8", 0, filled);
  } catch {
    return null;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function skillFileText(dir: string): string | null {
  return readHead(path.join(dir, "SKILL.md"), SKILL_MD_BYTES);
}

function charLength(text: string): number {
  return Array.from(text).length;
}

function skillEntries(agent: AgentLoadout): LoadoutEntry[] {
  return agent.entries.filter((entry) => entry.kind === "skill");
}

function folderOf(rootId: string, rootPaths: Map<string, string>): string {
  if (!rootId.startsWith("ws:")) return rootPaths.get(rootId) ?? rootId;
  const dir = rootId.slice(3);
  return dir === ".github/skills" ? dir : `${dir}/skills`;
}

function findSkippedFolders(agents: AgentLoadout[], homes: Homes): SkippedSkillFolder[] {
  const rootPaths = new Map(homes.skillRoots.map((root) => [root.id, root.path]));
  const sources = new Map<string, { entry: LoadoutEntry; readers: Set<HarnessId>; enabledFor: Set<HarnessId> }>();
  const detected = new Map(agents.filter((agent) => agent.folderFound && !agent.paused).map((agent) => [agent.harness, agent.display]));
  for (const agent of agents) {
    for (const entry of skillEntries(agent)) {
      if (entry.scope !== "installed" && entry.scope !== "workspace") continue;
      const key = `${entry.rootId}\0${entry.sourcePath}`;
      const found = sources.get(key) ?? { entry, readers: new Set<HarnessId>(), enabledFor: new Set<HarnessId>() };
      found.readers.add(agent.harness);
      if (entry.resolution !== "disabled") found.enabledFor.add(agent.harness);
      sources.set(key, found);
    }
  }
  const findings = new Map<string, SkippedSkillFolder>();
  for (const agent of agents) {
    if (!detected.has(agent.harness) || agent.harness === "custom") continue;
    // A disabled copy does not replace a skill the agent misses, but proves its own folder is recognized.
    const seen = new Set(skillEntries(agent).filter((entry) => entry.activeOnSession).map((entry) => entry.name.toLowerCase()));
    for (const { entry, readers, enabledFor } of sources.values()) {
      if (readers.has(agent.harness) || seen.has(entry.name.toLowerCase())) continue;
      // A quarantined skill is off for every reader, and one switched off in every detected reader was put away on purpose.
      const detectedReaders = [...readers].filter((harness) => detected.has(harness));
      if (enabledFor.size === 0 || (detectedReaders.length > 0 && !detectedReaders.some((harness) => enabledFor.has(harness)))) continue;
      const readBy = detectedReaders.filter((harness) => enabledFor.has(harness)).map((harness) => detected.get(harness)!);
      const key = `${agent.harness}\0${entry.rootId}`;
      const found = findings.get(key) ?? {
        harness: agent.harness,
        display: agent.display,
        rootId: entry.rootId,
        folder: folderOf(entry.rootId, rootPaths),
        skills: [],
        skillCount: 0,
        readBy: [],
      };
      found.skills.push(entry.name);
      found.skillCount += 1;
      for (const reader of readBy) if (!found.readBy.includes(reader)) found.readBy.push(reader);
      findings.set(key, found);
    }
  }
  return [...findings.values()]
    .map((item) => ({ ...item, skills: item.skills.sort(), readBy: item.readBy.sort() }))
    .sort((a, b) => a.display.localeCompare(b.display) || a.rootId.localeCompare(b.rootId));
}

const FALLBACK_CODEX_PLUGIN_VERSION = "0.0.0-h000000000000";

interface CodexProfilePluginInfo {
  version: string;
  cacheRoot: string | null;
  generatedRoot: string;
}

function readCodexProfilePluginInfo(
  slug: string,
  homes: Pick<Homes, "codex">,
  home: string,
  cache: Map<string, CodexProfilePluginInfo>,
): CodexProfilePluginInfo {
  const existing = cache.get(slug);
  if (existing) return existing;
  const cachePluginDir = path.join(homes.codex, "plugins", "cache", "packdeck", slug);
  const generatedRoot = path.join(home, "generated", "marketplace", "plugins", slug);
  let version = FALLBACK_CODEX_PLUGIN_VERSION;
  let cacheRoot: string | null = null;
  try {
    const versions = fs.readdirSync(cachePluginDir, { withFileTypes: true })
      .filter((entry) => !entry.name.startsWith(".") && (entry.isDirectory() || entry.isSymbolicLink()))
      .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" }));
    if (versions.length > 0) {
      version = versions[versions.length - 1].name;
      cacheRoot = path.join(cachePluginDir, version);
    }
  } catch {
    // A generated plugin can be present before Codex has cached it.
  }
  if (cacheRoot === null) {
    const manifest = path.join(generatedRoot, ".codex-plugin", "plugin.json");
    const leaf = routeLeaf(manifest, home);
    if (leaf?.isFile() && leaf.size <= 65536n) {
      try {
        const bytes = Buffer.alloc(Number(leaf.size));
        const size = readPlain(manifest, home, leaf, (fd) => fs.readSync(fd, bytes));
        const parsed = JSON.parse(bytes.toString("utf8", 0, size)) as { version?: unknown };
        if (typeof parsed?.version === "string" && /^\d+\.\d+\.\d+(?:-[a-z0-9.-]+)?$/i.test(parsed.version)) version = parsed.version;
      } catch {
        version = FALLBACK_CODEX_PLUGIN_VERSION;
      }
    }
  }
  const info: CodexProfilePluginInfo = { version, cacheRoot, generatedRoot };
  cache.set(slug, info);
  return info;
}

function codexProfileSkillSubfolder(info: CodexProfilePluginInfo, folderName: string): "skills" | "codex-skills" {
  for (const base of [info.cacheRoot, info.generatedRoot]) {
    if (!base) continue;
    for (const sub of ["codex-skills", "skills"] as const) {
      if (fs.existsSync(path.join(base, sub, folderName, "SKILL.md"))) return sub;
    }
  }
  return "skills";
}

// The SKILL.md path Codex puts in its initial skill list for a skill. Profile skills load from Codex's plugin cache
// (<codex>/plugins/cache/packdeck/<slug>/<version>/<skills|codex-skills>/<name>/SKILL.md) rather than Packdeck's library
// or quarantine folders.
function codexListedLocation(
  entry: Pick<LoadoutEntry, "scope" | "profileName" | "sourcePath" | "name">,
  homes: Pick<Homes, "codex">,
  home: string,
  profileCache: Map<string, CodexProfilePluginInfo>,
): string {
  if (entry.scope === "profile" && entry.profileName) {
    const slug = pluginSlug(entry.profileName);
    const folderName = skillLinkName(entry.name);
    const info = readCodexProfilePluginInfo(slug, homes, home, profileCache);
    const subfolder = codexProfileSkillSubfolder(info, folderName);
    return path.join(homes.codex, "plugins", "cache", "packdeck", slug, info.version, subfolder, folderName, "SKILL.md");
  }
  return path.join(entry.sourcePath, "SKILL.md");
}

function findClipping(
  agents: AgentLoadout[],
  homes: Homes,
  home: string,
  contextWindowTokens: number | undefined,
  codexShowsDescriptions: boolean,
): { clipped: ClippedDescription[]; budgets: ListingBudget[] } {
  const clipped: ClippedDescription[] = [];
  const budgets: ListingBudget[] = [];
  const profileCache = new Map<string, CodexProfilePluginInfo>();
  for (const agent of agents) {
    const limits = SKILL_LISTING_LIMITS[agent.harness];
    if (!limits || !agent.folderFound || agent.paused) continue;
    const omitDescriptions = agent.harness === "codex" && !codexShowsDescriptions;
    let total = 0;
    const sizes: Array<{ skill: string; chars: number }> = [];
    for (const entry of skillEntries(agent)) {
      if (!entry.activeOnSession) continue;
      const text = readHead(entryTextFile(entry), SKILL_MD_BYTES);
      if (text === null) continue;
      const locationChars = agent.harness === "codex" ? charLength(codexListedLocation(entry, homes, home, profileCache)) : 0;
      let descriptionChars = 0;
      if (!omitDescriptions) {
        const matter = readFrontMatter(text);
        const disabled = matter.fields.get("disable-model-invocation");
        if (agent.harness === "claude" && disabled && !disabled.text && disabled.value === "true") continue;
        let description = frontMatterText(matter, "description") ?? "";
        if (agent.harness === "claude") {
          const whenToUse = frontMatterText(matter, "when_to_use");
          if (whenToUse) description = [description, whenToUse].filter(Boolean).join(" ");
        }
        const chars = charLength(description);
        if (chars > limits.perSkillChars) {
          clipped.push({ harness: agent.harness, display: agent.display, skill: entry.name, source: entry.sourceLabel, chars, capChars: limits.perSkillChars, effect: "past the default per-skill cap" });
        }
        descriptionChars = Math.min(chars, limits.perSkillChars);
      }
      const listed = descriptionChars + charLength(entry.name) + locationChars;
      total += listed;
      sizes.push({ skill: entry.name, chars: listed });
    }
    const tokens = contextWindowTokens ?? (agent.harness === "claude" ? DEFAULT_CLAUDE_WINDOW_TOKENS : undefined);
    const budgetChars = tokens === undefined ? DEFAULT_CODEX_BUDGET_CHARS : Math.max(1, Math.floor(tokens / 100 * limits.budgetPercent)) * CHARS_PER_TOKEN;
    if (total > budgetChars) {
      const baseBasis = tokens === undefined
        ? "Codex fallback when the context window is unknown"
        : `${limits.budgetPercent}% of ${contextWindowTokens === undefined ? "an assumed" : "a"} ${tokens}-token window at about ${CHARS_PER_TOKEN} characters per token`;
      const codexDetail = agent.harness === "codex"
        ? (omitDescriptions ? "; names and locations only" : "; descriptions enabled in Codex config.toml")
        : "";
      budgets.push({
        harness: agent.harness,
        display: agent.display,
        totalChars: total,
        budgetChars,
        overBy: total - budgetChars,
        budgetBasis: `${baseBasis}${codexDetail}`,
        largest: sizes.sort((a, b) => b.chars - a.chars || a.skill.localeCompare(b.skill)).slice(0, 5),
      });
    }
  }
  const order = (a: { display: string }, b: { display: string }) => a.display.localeCompare(b.display);
  return {
    clipped: clipped.sort((a, b) => order(a, b) || b.chars - a.chars || a.skill.localeCompare(b.skill)),
    budgets: budgets.sort(order),
  };
}

function words(text: string): string {
  return ` ${text.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim()} `;
}

function groupOf(text: string): (typeof MCP_CAPABILITY_GROUPS)[number] | null {
  const haystack = words(text);
  return MCP_CAPABILITY_GROUPS.find((group) => group.words.some((word) => haystack.includes(` ${word} `))) ?? null;
}

function recordText(record: McpServerRecord): string {
  return [record.name, record.command, ...(record.args ?? []), record.host].filter(Boolean).join(" ");
}

// The loadout keeps only an argument count, and a generically named server is told apart by its package or address.
function workspaceServerText(entry: LoadoutEntry): string {
  const fallback = `${entry.name} ${entry.commandSummary ?? ""}`;
  const text = readHead(entry.sourcePath, CONFIG_READ_BYTES);
  const parsed = text === null ? null : parseJsonOrJsonc(text);
  const config = parsed?.value;
  if (!config || typeof config !== "object" || Array.isArray(config)) return fallback;
  const record = config as Record<string, unknown>;
  const container = record.mcpServers ?? record.mcp;
  const raw = container && typeof container === "object" && !Array.isArray(container) ? (container as Record<string, unknown>)[entry.name] : undefined;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return fallback;
  const server = raw as Record<string, unknown>;
  // OpenCode gives the program and its arguments as one list.
  const launch: unknown[] = Array.isArray(server.command)
    ? server.command
    : [server.command, ...(Array.isArray(server.args) ? server.args : [])];
  const words = launch.filter((word): word is string => typeof word === "string");
  const address = [server.url, server.serverUrl, server.httpUrl].find((value): value is string => typeof value === "string");
  return [entry.name, ...(words.length > 0 ? [path.basename(words[0]), ...(redactMcpArgs(words.slice(1)) ?? [])] : []), address ? redactMcpUrl(address).host : null]
    .filter(Boolean)
    .join(" ");
}

function findCompeting(agents: AgentLoadout[], records: McpServerRecord[]): CompetingServers[] {
  const library = records.filter((record) => record.sourceKind === "library");
  const findings: CompetingServers[] = [];
  for (const agent of agents) {
    if (!agent.folderFound || agent.paused) continue;
    const groups = new Map<string, { label: string; servers: CompetingServers["servers"] }>();
    const add = (name: string, source: string, metadata: string) => {
      const group = groupOf(metadata);
      if (!group) return;
      const found = groups.get(group.id) ?? { label: group.label, servers: [] };
      found.servers.push({ name, source });
      groups.set(group.id, found);
    };
    // A project server replaces a user server of the same name, so the user one is not loaded beside it.
    const names = new Set<string>();
    // Library servers the loadout placed for this agent, active or not; the inventory adds only the ones it left out.
    const placed = new Set<string>();
    const counted = new Set<string>();
    for (const entry of agent.entries) {
      if (entry.kind !== "mcp") continue;
      const record = entry.scope === "profile" ? library.find((item) => entry.id.endsWith(`:mcp:${agent.harness}:${item.id}`)) : undefined;
      if (record) placed.add(record.id);
      if (!entry.activeOnSession) continue;
      if (entry.scope === "workspace") {
        const name = entry.name.toLowerCase();
        if (names.has(name)) continue;
        names.add(name);
        add(entry.name, entry.sourceLabel, workspaceServerText(entry));
      } else if (record && !counted.has(record.id)) {
        counted.add(record.id);
        add(record.name, entry.sourceLabel, recordText(record));
      }
    }
    for (const record of records) {
      if (!record.harnesses.includes(agent.harness)) continue;
      if (record.sourceKind === "library") {
        // The loadout places only whole-pack servers for Claude Code, Codex and Antigravity; Grok Build and single-server
        // members reach the agent only through the generated plugin the inventory checks.
        if (placed.has(record.id) || !record.activeInProfiles?.length) continue;
        add(record.name, `${record.packId}/${path.posix.join(record.rootId, record.config ?? record.sourceFile)}`, recordText(record));
        continue;
      }
      if (!record.enabled || record.stashed) continue;
      const name = record.name.toLowerCase();
      if (names.has(name)) continue;
      names.add(name);
      add(record.name, record.sourceFile, recordText(record));
    }
    for (const [id, group] of groups) {
      if (group.servers.length < 2) continue;
      findings.push({
        harness: agent.harness,
        display: agent.display,
        group: id,
        label: group.label,
        servers: group.servers.sort((a, b) => a.name.localeCompare(b.name) || a.source.localeCompare(b.source)),
      });
    }
  }
  return findings.sort((a, b) => a.display.localeCompare(b.display) || a.group.localeCompare(b.group));
}

// A plugin's skills and tool servers are the ones the MCP inventory reads from the same plugin root.
function findBundled(home: string, ctx: McpAuditContext): BundledSkills[] {
  const out: BundledSkills[] = [];
  const policy = { allowPackageRunners: packageRunnersAllowed(home) };
  for (const pack of ctx.packs) {
    const filesRoot = packFilesRoot(home, pack.id);
    for (const group of packParts(filesRoot, pack, ctx.inventory, policy)) {
      if (group.servers.length === 0 || group.skills.length === 0) continue;
      const skills = group.skills.map((skill) => {
        const dir = path.resolve(group.root, path.dirname(skill.file));
        const text = skillFileText(dir);
        return (text === null ? undefined : frontMatterText(readFrontMatter(text), "name")) ?? path.basename(dir);
      }).sort();
      const root = path.relative(filesRoot, group.root).split(path.sep).join("/") || ".";
      for (const server of group.servers) {
        out.push({ server: server.key, serverId: server.id, config: `${pack.id}/${path.posix.join(root, server.config)}`, skills });
      }
    }
  }
  return out.sort((a, b) => a.server.localeCompare(b.server) || a.serverId.localeCompare(b.serverId));
}

export function computeBlindSpots(homes: Homes, home: string, options: BlindSpotOptions = {}): BlindSpotAudit {
  return whileShowing(() => audit(homes, home, options));
}

function audit(homes: Homes, home: string, options: BlindSpotOptions): BlindSpotAudit {
  const readSettings = auditSettingsReader(homes);
  const loadout = computeLoadout(homes, home, { workspaceDir: options.workspaceDir, readSettings });
  const mcp = createMcpAuditContext(homes, home, readSettings);
  const skippedFolders = findSkippedFolders(loadout.agents, homes);
  const codexAgent = loadout.agents.find((agent) => agent.harness === "codex");
  const codexSetting = codexAgent && codexAgent.folderFound && !codexAgent.paused
    ? readCodexSkillDescriptions(homes.codex)
    : { showDescriptions: false };
  const warnings = [...loadout.warnings];
  if (codexSetting.warning) warnings.push({ ...codexSetting.warning, scope: "user" });
  const records = scanMcpServers(homes, home, mcp, (file) => {
    if (codexSetting.warning?.path !== file) warnings.push({ path: file, scope: "user", message: "Could not parse tool server settings" });
  });
  const { clipped, budgets } = findClipping(loadout.agents, homes, home, options.contextWindowTokens, codexSetting.showDescriptions);
  const bundledSkills = findBundled(home, mcp);
  const competingServers = findCompeting(loadout.agents, records);
  return {
    generatedAt: new Date().toISOString(),
    readOnly: true,
    workspace: loadout.workspace?.path ?? null,
    contextWindowTokens: options.contextWindowTokens ?? null,
    skippedFolders,
    clippedDescriptions: clipped,
    listingBudgets: budgets,
    bundledSkills,
    competingServers,
    notes: [
      "Skills listed with a server ship in the same plugin. A server's live skill list (Claude Code 2.1.331+) is unknown: this audit never connects to or starts a server.",
      "Claude Code and Codex use default limits here. Claude Code's listing estimate counts known names and descriptions, not formatting or settings overrides. Codex omits skill descriptions by default, so its estimate counts names and SKILL.md locations unless [features] omit_skill_descriptions = false is set in Codex config.toml; root path aliasing, formatting, and other custom settings can change the actual listing.",
      "Server overlap is inferred from recognized names and launch metadata, not advertised tools or connection status.",
      "A skill counts as skipped only when a detected agent neither reads its folder nor loads a skill of that name elsewhere.",
    ],
    warnings,
    summary: {
      skippedFolders: skippedFolders.length,
      clippedDescriptions: clipped.length,
      listingsOverBudget: budgets.length,
      bundledServers: bundledSkills.length,
      competingGroups: competingServers.length,
    },
  };
}

export function formatBlindSpotsText(audit: BlindSpotAudit): string {
  const lines: string[] = ["Blind-spot audit (read-only; nothing was changed and no server or agent was started)"];
  if (audit.workspace) lines.push(`Workspace: ${audit.workspace}`);
  lines.push("", `Skill folders an agent skips: ${audit.skippedFolders.length}`);
  for (const item of audit.skippedFolders) {
    const shown = item.skills.slice(0, 5).join(", ") + (item.skills.length > 5 ? `, and ${item.skills.length - 5} more` : "");
    const readers = item.readBy.length ? item.readBy.join(", ") : "no detected agent";
    lines.push(`  ${item.display} does not read ${item.folder} (${item.skillCount}: ${shown}); recognized by ${readers}`);
  }
  lines.push("", `Descriptions past an agent's cap: ${audit.clippedDescriptions.length}`);
  for (const item of audit.clippedDescriptions) {
    lines.push(`  ${item.display}: ${item.skill} is ${item.chars} characters, cap ${item.capChars}; ${item.effect} (${item.source})`);
  }
  lines.push("", `Skill lists estimated over budget: ${audit.listingBudgets.length}`);
  for (const item of audit.listingBudgets) {
    lines.push(`  ${item.display}: ${item.totalChars} characters against ${item.budgetChars} (${item.budgetBasis}); largest ${item.largest.map((l) => `${l.skill} ${l.chars}`).join(", ")}`);
  }
  lines.push("", `Tool servers shipped with skills: ${audit.bundledSkills.length}`);
  for (const item of audit.bundledSkills) lines.push(`  ${item.server} (${item.config}): ${item.skills.join(", ")}`);
  lines.push("", `Competing tool servers: ${audit.competingServers.length}`);
  for (const item of audit.competingServers) {
    lines.push(`  ${item.display}: ${item.servers.length} active ${item.label.toLowerCase()} servers: ${item.servers.map((s) => s.name).join(", ")}`);
  }
  if (audit.warnings.length) lines.push("", "Scan warnings:", ...audit.warnings.map((warning) => `  ${warning.path ? `${warning.path}: ` : ""}${warning.message}`));
  lines.push("", ...audit.notes.map((note) => `Note: ${note}`));
  return lines.join("\n");
}
