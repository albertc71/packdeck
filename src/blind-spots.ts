import fs from "node:fs";
import path from "node:path";
import { computeLoadout, type AgentLoadout, type LoadoutEntry, type LoadoutWarning } from "./loadout.ts";
import { frontMatterText, readFrontMatter, SKILL_MD_BYTES } from "./front-matter.ts";
import { scanMcpServers } from "./mcp.ts";
import { packFilesRoot, routeLeaf } from "./paths.ts";
import type { HarnessId, Homes, McpServerRecord } from "./types.ts";

// Codex's 32 KiB project_doc_max_bytes limits instruction files, not the skill catalog.
const SKILL_LISTING_LIMITS: Partial<Record<HarnessId, { perSkillChars: number; budgetPercent: number }>> = {
  claude: { perSkillChars: 1536, budgetPercent: 1 },
  codex: { perSkillChars: 1024, budgetPercent: 2 },
};
const DEFAULT_CLAUDE_WINDOW_TOKENS = 200_000;
const DEFAULT_CODEX_BUDGET_CHARS = 8000;
const CHARS_PER_TOKEN = 4;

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

function skillFileText(dir: string): string | null {
  const file = path.join(dir, "SKILL.md");
  let fd: number | undefined;
  try {
    if (!fs.statSync(file).isFile()) return null;
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > SKILL_MD_BYTES) return null;
    const buffer = Buffer.alloc(stat.size);
    return buffer.toString("utf8", 0, fs.readSync(fd, buffer));
  } catch {
    return null;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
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
  const sources = new Map<string, { entry: LoadoutEntry; readers: Set<HarnessId> }>();
  const detected = new Map(agents.filter((agent) => agent.folderFound && !agent.paused).map((agent) => [agent.harness, agent.display]));
  for (const agent of agents) {
    for (const entry of skillEntries(agent)) {
      if (entry.scope !== "installed" && entry.scope !== "workspace") continue;
      const key = `${entry.rootId}\0${entry.sourcePath}`;
      const found = sources.get(key) ?? { entry, readers: new Set<HarnessId>() };
      found.readers.add(agent.harness);
      sources.set(key, found);
    }
  }
  const findings = new Map<string, SkippedSkillFolder>();
  for (const agent of agents) {
    if (!detected.has(agent.harness) || agent.harness === "custom") continue;
    // A disabled copy does not replace a skill the agent misses, but proves its own folder is recognized.
    const seen = new Set(skillEntries(agent).filter((entry) => entry.activeOnSession).map((entry) => entry.name.toLowerCase()));
    for (const { entry, readers } of sources.values()) {
      if (readers.has(agent.harness) || seen.has(entry.name.toLowerCase())) continue;
      const readBy = [...readers].flatMap((harness) => detected.get(harness) ?? []);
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

function findClipping(agents: AgentLoadout[], contextWindowTokens: number | undefined): { clipped: ClippedDescription[]; budgets: ListingBudget[] } {
  const clipped: ClippedDescription[] = [];
  const budgets: ListingBudget[] = [];
  for (const agent of agents) {
    const limits = SKILL_LISTING_LIMITS[agent.harness];
    if (!limits || !agent.folderFound || agent.paused) continue;
    let total = 0;
    const sizes: Array<{ skill: string; chars: number }> = [];
    for (const entry of skillEntries(agent)) {
      if (!entry.activeOnSession) continue;
      const text = skillFileText(entry.sourcePath);
      if (text === null) continue;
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
      const listed = Math.min(chars, limits.perSkillChars) + charLength(entry.name);
      total += listed;
      sizes.push({ skill: entry.name, chars: listed });
    }
    const tokens = contextWindowTokens ?? (agent.harness === "claude" ? DEFAULT_CLAUDE_WINDOW_TOKENS : undefined);
    const budgetChars = tokens === undefined ? DEFAULT_CODEX_BUDGET_CHARS : Math.max(1, Math.floor(tokens / 100 * limits.budgetPercent)) * CHARS_PER_TOKEN;
    if (total > budgetChars) {
      budgets.push({
        harness: agent.harness,
        display: agent.display,
        totalChars: total,
        budgetChars,
        overBy: total - budgetChars,
        budgetBasis: tokens === undefined
          ? "Codex fallback when the context window is unknown"
          : `${limits.budgetPercent}% of ${contextWindowTokens === undefined ? "an assumed" : "a"} ${tokens}-token window at about ${CHARS_PER_TOKEN} characters per token`,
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

function findCompeting(agents: AgentLoadout[], records: McpServerRecord[]): CompetingServers[] {
  const libraryParts = new Map(records.filter((record) => record.sourceKind === "library")
    .map((record) => [`${record.packId}/${record.sourceFile}\0${record.name}`, record]));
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
    const names = new Set<string>();
    const parts = new Set<string>();
    for (const entry of agent.entries) {
      if (entry.kind !== "mcp" || !entry.activeOnSession) continue;
      const name = entry.name.toLowerCase();
      if (entry.scope === "workspace" && !names.has(name)) {
        names.add(name);
        add(entry.name, entry.sourceLabel, `${entry.name} ${entry.commandSummary ?? ""}`);
      } else if (entry.scope === "profile") {
        const record = libraryParts.get(`${entry.sourcePath}\0${entry.name}`);
        if (record && !parts.has(record.id)) {
          parts.add(record.id);
          add(record.name, entry.sourceLabel, recordText(record));
        }
      }
    }
    for (const record of records) {
      if (record.sourceKind !== "installed" || !record.harnesses.includes(agent.harness) || !record.enabled || record.stashed) continue;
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

const PLUGIN_CONFIG_FILES = new Set([".mcp.json", "mcp.json", "plugin.json"]);

function skillsShippedWith(configFile: string, packRoot: string): string[] {
  if (!PLUGIN_CONFIG_FILES.has(path.basename(configFile))) return [];
  let folder = path.dirname(configFile);
  if (path.basename(folder) === ".claude-plugin" || path.basename(folder) === ".codex-plugin") folder = path.dirname(folder);
  const skillsDir = path.join(folder, "skills");
  if (!routeLeaf(skillsDir, packRoot)?.isDirectory()) return [];
  let dirs: fs.Dirent[];
  try {
    dirs = fs.readdirSync(skillsDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const names: string[] = [];
  for (const dir of dirs) {
    const skillDir = path.join(skillsDir, dir.name);
    if (!dir.isDirectory() || !routeLeaf(path.join(skillDir, "SKILL.md"), packRoot)?.isFile()) continue;
    const text = skillFileText(skillDir);
    if (text === null) continue;
    names.push(frontMatterText(readFrontMatter(text), "name") ?? dir.name);
  }
  return names.sort();
}

function findBundled(home: string, records: McpServerRecord[]): BundledSkills[] {
  const out: BundledSkills[] = [];
  for (const record of records) {
    // An installed settings file can sit beside personal skills without owning any of them.
    if (record.sourceKind !== "library") continue;
    const root = packFilesRoot(home, record.packId);
    const skills = skillsShippedWith(path.join(root, record.sourceFile), root);
    if (skills.length > 0) out.push({ server: record.name, serverId: record.id, config: `${record.packId}/${record.sourceFile}`, skills });
  }
  return out.sort((a, b) => a.server.localeCompare(b.server) || a.serverId.localeCompare(b.serverId));
}

export function computeBlindSpots(homes: Homes, home: string, options: BlindSpotOptions = {}): BlindSpotAudit {
  const loadout = computeLoadout(homes, home, options.workspaceDir ? { workspaceDir: options.workspaceDir } : {});
  const records = scanMcpServers(homes, home);
  const skippedFolders = findSkippedFolders(loadout.agents, homes);
  const { clipped, budgets } = findClipping(loadout.agents, options.contextWindowTokens);
  const bundledSkills = findBundled(home, records);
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
      "Skills shipped beside an MCP configuration belong to the plugin. A server's live skill list (Claude Code 2.1.331+) is unknown: this audit never connects to or starts a server.",
      "Claude Code and Codex use default limits here. Listing estimates count known names and description text, not paths, formatting, or settings overrides.",
      "Server overlap is inferred from recognized names and launch metadata, not advertised tools or connection status.",
      "A skill counts as skipped only when a detected agent neither reads its folder nor loads a skill of that name elsewhere.",
    ],
    warnings: loadout.warnings,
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
