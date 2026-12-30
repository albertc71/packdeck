import { agentName } from "./harness-registry.ts";
import type { AgentId } from "./types.ts";

// Bump when a rule below changes, so a stored draft says which rules it was judged by.
export const COMPATIBILITY_VERSION = 10;

export type PartKind = "skills" | "commands" | "agents" | "hooks" | "mcpServers" | "lspServers";
export type Support = "loads" | "as-skill" | "no";

interface Rule {
  support: Support;
  runsCode?: boolean;
  note?: string;
}

export const PART_KINDS: PartKind[] = ["skills", "commands", "agents", "hooks", "mcpServers", "lspServers"];

export const AGENTS: { id: AgentId; label: string; manifest: string }[] = [
  { id: "claude", label: "Claude Code", manifest: "Reads .claude-plugin/plugin.json." },
  { id: "codex", label: "Codex", manifest: "Uses the first manifest it finds: a root plugin.json with an Agent Plugins $schema, then .codex-plugin/plugin.json, then .claude-plugin/plugin.json, then .cursor-plugin/plugin.json. Ignores any other root plugin.json." },
  { id: "antigravity", label: "Antigravity", manifest: "Uses the first manifest it finds: .antigravity-plugin/plugin.json, then .gemini-plugin/plugin.json, then root plugin.json. Reads agents/, hooks.json and mcp_config.json from the plugin's top folder." },
  { id: "grok", label: agentName("grok"), manifest: "Uses the first manifest it finds: root plugin.json, then .grok-plugin/plugin.json, then .claude-plugin/plugin.json. Loads the Claude Code-compatible plugin Packdeck publishes to Grok Build's plugins folder." },
];

// Sources: Agent Skills specification and each agent's plugin documentation, read 2026-12-04; Antigravity's rows
// as agy plugin validate 1.5 reads a plugin. Codex's and Antigravity's manifest orders as codex-cli 0.180.0 and agy 1.6.4
// pick them.
// Grok Build's manifest order follows MANIFEST_PATHS in xai-grok-agent/src/plugins/manifest.rs (xai-org/grok-build), and
// its commands row the plugin parts listed in that repository's user guide (09-plugins.md), which grok 2.0.15 loads as
// slash commands; xAI's documentation site leaves commands out of its own list.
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
    hooks: { support: "loads", runsCode: true, note: "Codex runs a plugin hook, in its app and its command line, only after you review and trust it in Codex as well." },
    mcpServers: { support: "loads", runsCode: true, note: "Codex reads plugin tool servers from the file its manifest names, reaches a remote server only as streamable HTTP with http_headers, and gives a server no plugin root." },
    lspServers: { support: "no" },
  },
  antigravity: {
    skills: { support: "loads" },
    commands: { support: "as-skill", note: "Antigravity plugins have no commands; Packdeck gives it each command as a skill, as for Codex." },
    agents: { support: "loads", note: "Antigravity skips a subagent whose tools are a comma list, so Packdeck writes that list as a YAML list, which Claude Code reads the same; it also skips a subagent whose mcpServers names a server, so Packdeck leaves those names out." },
    hooks: { support: "loads", runsCode: true, note: "Antigravity reads hooks only from hooks.json at the plugin root, with its own tool names." },
    mcpServers: { support: "loads", runsCode: true, note: "Antigravity reads tool servers only from mcp_config.json, and reaches a remote server only as streamable HTTP." },
    lspServers: { support: "no" },
  },
  grok: {
    skills: { support: "loads" },
    commands: { support: "loads" },
    agents: { support: "loads" },
    hooks: { support: "loads", runsCode: true },
    mcpServers: { support: "loads", runsCode: true },
    lspServers: { support: "loads", runsCode: true },
  },
};

// What Packdeck itself switches on, through a profile that holds the whole pack: hooks and tool servers only after a
// person's yes to each. Language servers are listed but left alone.
export const PACKDECK_SWITCHES: PartKind[] = ["skills", "commands", "agents", "hooks", "mcpServers"];

// Which agents receive a profile plugin. Antigravity-compatible files remain in the generated plugin, but Packdeck
// does not publish that plugin to Antigravity. Grok Build receives the Claude Code plugin in its own folder.
export const PACKDECK_WRITES_FOR: Record<AgentId, PartKind[]> = {
  claude: ["skills", "commands", "agents", "hooks", "mcpServers"],
  codex: ["skills", "commands", "hooks", "mcpServers"],
  antigravity: [],
  grok: ["skills", "commands", "agents", "hooks", "mcpServers"],
};

const KIND_PART: Record<"command" | "agent" | "hook" | "server", PartKind> = { command: "commands", agent: "agents", hook: "hooks", server: "mcpServers" };

// Which agents load each part Packdeck writes into a profile's plugin.
export const PACKDECK_WRITES: Record<"command" | "agent" | "hook" | "server", string[]> = Object.fromEntries(
  (Object.keys(KIND_PART) as (keyof typeof KIND_PART)[]).map((kind) => [
    kind,
    AGENTS.filter(({ id }) => PACKDECK_WRITES_FOR[id].includes(KIND_PART[kind])).map(({ id, label }) =>
      RULES[id][KIND_PART[kind]].support === "as-skill" ? `${label} as a skill`
      : id === "codex" && kind === "hook" ? `${label} for the events it names, once you also trust the hook in Codex`
      : label,
    ),
  ]),
) as Record<"command" | "agent" | "hook" | "server", string[]>;
// A hook a skill declares in its own front matter runs only while the skill is in use, and only in Claude Code, which
// reads it there; what a command or subagent declares there no agent runs (see frontMatterIgnored).
export const PACKDECK_WRITES_IN_TEXT = ["Claude Code, while the skill that declares it is in use"];
const IN_TEXT_NOTE = "Declared in a skill's front matter, so it runs only while that skill is in use.";
const IN_TEXT_ELSEWHERE = "reads no hooks or tool servers from a command's, subagent's or skill's front matter.";
const ALSO_IN_TEXT_NOTE = "Some are declared in a skill's front matter, so they run only while that skill is in use.";
const ALSO_IN_TEXT_ELSEWHERE = "loads those a config declares, but";

export interface AgentFit {
  agent: AgentId;
  label: string;
  manifest: string;
  // throughPackdeck: Packdeck writes this part for this agent; otherwise the agent loads it only from the pack
  // installed as its own plugin.
  parts: { part: PartKind; support: Support; runsCode: boolean; throughPackdeck: boolean; note?: string }[];
  works: "yes" | "partial" | "no";
  worksThroughPackdeck: "yes" | "partial" | "no";
}

export interface Compatibility {
  version: number;
  parts: PartKind[];
  packdeckSwitches: PartKind[];
  agents: AgentFit[];
}

// inText names kinds front matter declares that Claude Code runs (a skill's hooks); a kind no config declares too is
// shown as only Claude Code loads it, and a kind both declare keeps its config rule with a note on the front matter.
export function compatibilityFor(present: Iterable<string>, inText: Iterable<string> = []): Compatibility {
  const configs = new Set(present);
  const embedded = new Set(inText);
  const wanted = new Set([...configs, ...embedded]);
  const parts = PART_KINDS.filter((part) => wanted.has(part));
  return {
    version: COMPATIBILITY_VERSION,
    parts,
    packdeckSwitches: PACKDECK_SWITCHES.filter((part) => wanted.has(part)),
    agents: AGENTS.map(({ id, label, manifest }) => {
      const rows = parts.map((part) => {
        const rule: Rule = !configs.has(part)
          ? id === "claude" ? { ...RULES.claude[part], note: IN_TEXT_NOTE } : { support: "no", runsCode: true, note: `${label} ${IN_TEXT_ELSEWHERE}` }
          : !embedded.has(part) ? RULES[id][part]
          : { ...RULES[id][part], note: [RULES[id][part].note, id === "claude" ? ALSO_IN_TEXT_NOTE : `${label} ${ALSO_IN_TEXT_ELSEWHERE} ${IN_TEXT_ELSEWHERE}`].filter(Boolean).join(" ") };
        const loads = rule.support === "loads" || rule.support === "as-skill";
        return { part, support: rule.support, runsCode: Boolean(rule.runsCode), throughPackdeck: loads && PACKDECK_WRITES_FOR[id].includes(part), ...(rule.note ? { note: rule.note } : {}) };
      });
      // A kind both scopes declare counts as two, the config's and the front matter's, so an agent that loads only one
      // of them fits partly.
      const scopes = rows.flatMap((row) => {
        if (!configs.has(row.part) || !embedded.has(row.part)) return [row];
        const support = id === "claude" ? RULES.claude[row.part].support : "no";
        return [row, { support, throughPackdeck: support === "loads" && PACKDECK_WRITES_FOR[id].includes(row.part) }];
      });
      const fit = (count: number) => (scopes.length === 0 || count === 0 ? "no" : count === scopes.length ? "yes" : "partial");
      const works = fit(scopes.filter((row) => row.support === "loads" || row.support === "as-skill").length);
      return { agent: id, label, manifest, parts: rows, works, worksThroughPackdeck: fit(scopes.filter((row) => row.throughPackdeck).length) };
    }),
  };
}
