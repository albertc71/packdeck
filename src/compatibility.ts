import type { AgentId } from "./types.ts";

// Bump when a rule below changes, so a stored draft says which rules it was judged by.
export const COMPATIBILITY_VERSION = 2;

export type PartKind = "skills" | "commands" | "agents" | "hooks" | "mcpServers" | "lspServers";
export type Support = "loads" | "as-skill" | "desktop-only" | "unconfirmed" | "no";

interface Rule {
  support: Support;
  runsCode?: boolean;
  note?: string;
}

export const PART_KINDS: PartKind[] = ["skills", "commands", "agents", "hooks", "mcpServers", "lspServers"];

export const AGENTS: { id: AgentId; label: string; manifest: string }[] = [
  { id: "claude", label: "Claude Code", manifest: "Reads .claude-plugin/plugin.json." },
  { id: "codex", label: "Codex", manifest: "Reads .codex-plugin/plugin.json before a root plugin.json." },
  { id: "antigravity", label: "Antigravity", manifest: "Reads a root plugin.json, agents/, hooks.json and mcp_config.json." },
  { id: "grok", label: "Grok Build", manifest: "Loads Claude Code plugins; its own plugin manifest path is unconfirmed." },
];

// Sources: Agent Skills specification and each agent's plugin documentation, read 2026-12-04; Antigravity's rows
// and Codex's manifest order as agy plugin validate 1.5 and codex 0.174 read a plugin.
// "unconfirmed" marks what the documentation does not settle; it is never treated as loading.
export const RULES: Record<AgentId, Record<PartKind, Rule>> = {
  claude: {
    skills: { support: "loads" },
    commands: { support: "loads" },
    agents: { support: "loads" },
    hooks: { support: "loads", runsCode: true },
    mcpServers: { support: "loads", runsCode: true },
    lspServers: { support: "loads", runsCode: true },
  },
  codex: {
    skills: { support: "loads" },
    commands: { support: "as-skill", note: "Codex deprecated custom prompts; a command can be offered as a skill." },
    agents: { support: "no", note: "Codex plugins do not document subagents." },
    hooks: { support: "desktop-only", runsCode: true, note: "Codex runs plugin hooks in the desktop app only." },
    mcpServers: { support: "loads", runsCode: true },
    lspServers: { support: "no" },
  },
  antigravity: {
    skills: { support: "loads" },
    commands: { support: "as-skill", note: "Antigravity plugins have no commands; its plugin install turns each command into a skill." },
    agents: { support: "loads" },
    hooks: { support: "loads", runsCode: true, note: "Antigravity reads hooks only from hooks.json at the plugin root, with its own tool names." },
    mcpServers: { support: "loads", runsCode: true, note: "Antigravity reads tool servers only from mcp_config.json." },
    lspServers: { support: "no" },
  },
  grok: {
    skills: { support: "loads" },
    commands: { support: "unconfirmed", note: "Grok Build reads a commands folder, not plugin commands." },
    agents: { support: "loads" },
    hooks: { support: "loads", runsCode: true },
    mcpServers: { support: "loads", runsCode: true },
    lspServers: { support: "loads", runsCode: true },
  },
};

// What Packdeck itself switches on, through a profile that holds the whole pack: hooks and tool servers only after a
// person's yes to each. Language servers are listed but left alone.
export const PACKDECK_SWITCHES: PartKind[] = ["skills", "commands", "agents", "hooks", "mcpServers"];

// Which agents load each part Packdeck writes into a profile's plugin. Antigravity's hooks and tool servers use its
// own files and names, so Packdeck does not write them for it.
export const PACKDECK_WRITES: Record<"command" | "agent" | "hook" | "server", string[]> = {
  command: ["Claude Code", "Codex as a skill", "Antigravity as a skill when it installs the plugin"],
  agent: ["Claude Code", "Antigravity"],
  hook: ["Claude Code", "Codex desktop app"],
  server: ["Claude Code", "Codex"],
};

export interface AgentFit {
  agent: AgentId;
  label: string;
  manifest: string;
  parts: { part: PartKind; support: Support; runsCode: boolean; note?: string }[];
  works: "yes" | "partial" | "no";
}

export interface Compatibility {
  version: number;
  parts: PartKind[];
  packdeckSwitches: PartKind[];
  agents: AgentFit[];
}

export function compatibilityFor(present: Iterable<string>): Compatibility {
  const wanted = new Set(present);
  const parts = PART_KINDS.filter((part) => wanted.has(part));
  return {
    version: COMPATIBILITY_VERSION,
    parts,
    packdeckSwitches: PACKDECK_SWITCHES.filter((part) => wanted.has(part)),
    agents: AGENTS.map(({ id, label, manifest }) => {
      const rows = parts.map((part) => {
        const rule = RULES[id][part];
        return { part, support: rule.support, runsCode: Boolean(rule.runsCode), ...(rule.note ? { note: rule.note } : {}) };
      });
      const loaded = rows.filter((row) => row.support === "loads" || row.support === "as-skill").length;
      const works = rows.length === 0 ? "no" : loaded === rows.length ? "yes" : loaded === 0 ? "no" : "partial";
      return { agent: id, label, manifest, parts: rows, works };
    }),
  };
}
