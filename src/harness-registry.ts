import type { HarnessId } from "./types.ts";

// One entry per harness Packdeck knows. `reads` lists, in the harness's own precedence order, every skill root it
// loads skills from; a root two harnesses both read (such as ~/.agents/skills) holds one copy that both load.
// `configRoots` are the roots whose skills the harness switches through its own settings, without moving a
// shared folder. Only the packaged registry supplies settings editors, profile installers or commands.
export interface HarnessSpec {
  id: HarnessId;
  label: string;
  short: string;
  display: string;
  // Names the agent had before, which every search still finds. The id and saved data keep the first one.
  oldNames?: string[];
  // The old name shown under the current one, for an agent people may still know only by it.
  formerly?: string;
  manifest?: boolean;
  mark?: string;
  logo?: string;
  reload: string;
  profile: "claude-marketplace" | "codex-marketplace" | "installed-settings" | "grok-copy" | "none";
  restore: "journal" | "journal-and-copies" | "quarantine";
  settings?: { home: "claude" | "codex" | "gemini" | "grok" | "pi"; file: string };
  hooks?: string[];
  agents?: string[];
  // The coding harnesses Infinitary runs. The Grok Build desktop app and custom folders are Packdeck's own.
  infinitary: boolean;
  command?: string;
  reads: string[];
  configRoots: string[];
  // Skills in its roots the harness never loads: any inside a hidden folder, and, in a root named here, any whose own
  // folder has one of these names.
  passesOver?: { hidden: true; named: Record<string, readonly string[]> };
  // True when the harness loads every same-named skill its roots hold, not only the first root's.
  loadsEveryCopy?: boolean;
  // The roots only this harness reads: finding one on this computer shows the harness has been used here.
  own: string[];
}

const folders = { profile: "none", restore: "quarantine", reload: "start a new session" } as const;

export const HARNESSES: HarnessSpec[] = [
  { ...folders, id: "claude", label: "Claude Code", short: "Claude", display: "Claude Code", mark: "claude",
    profile: "claude-marketplace", restore: "journal", reload: "run /reload-plugins", settings: { home: "claude", file: "settings.json" },
    infinitary: true, command: "claude", reads: ["claude"], configRoots: ["claude"], own: ["claude"] },
  { ...folders, id: "codex", label: "Codex", short: "Codex", display: "Codex", mark: "codex",
    profile: "codex-marketplace", restore: "journal-and-copies", settings: { home: "codex", file: "config.toml" },
    infinitary: true, command: "codex", reads: ["agents", "codex"], configRoots: ["agents", "codex"], own: ["codex"] },
  { ...folders, id: "antigravity", label: "Antigravity", short: "Antigravity", display: "Antigravity", mark: "antigravity",
    profile: "installed-settings", restore: "journal-and-copies", reload: "start a new conversation", settings: { home: "gemini", file: "skills.json" },
    infinitary: true, command: "agy", reads: ["agents", "gemini"], configRoots: ["gemini"], own: ["gemini"] },
  { ...folders, id: "gemini-cli", label: "Gemini CLI", short: "Gemini CLI", display: "Gemini CLI",
    infinitary: false, reads: [], configRoots: [], own: [] },
  { ...folders, id: "grok", label: "Grok Build terminal", short: "Grok Build terminal", display: "Grok Build terminal", mark: "grok",
    oldNames: ["Grok Build CLI"],
    profile: "grok-copy", restore: "journal-and-copies", settings: { home: "grok", file: "config.toml" },
    infinitary: true, command: "grok", reads: ["grok", "agents", "claude", "cursor"], configRoots: ["grok", "agents", "claude", "cursor"], own: ["grok"] },
  { ...folders, id: "pi", label: "Pi", short: "Pi", display: "Pi", mark: "pi",
    restore: "journal", settings: { home: "pi", file: "settings.json" },
    infinitary: true, command: "pi", reads: ["pi", "agents"], configRoots: ["pi", "agents"], own: ["pi"] },
  { ...folders, id: "copilot", label: "GitHub Copilot CLI", short: "Copilot", display: "GitHub Copilot CLI", mark: "copilot",
    infinitary: true, command: "copilot", reads: ["copilot", "agents"], configRoots: [], own: ["copilot"] },
  { ...folders, id: "kimi", label: "Kimi Code CLI", short: "Kimi", display: "Kimi Code CLI", mark: "kimi",
    infinitary: true, command: "kimi", reads: ["kimi", "kimi-code", "config-agents", "agents", "claude", "codex"], configRoots: [], own: ["kimi", "kimi-code", "config-agents"] },
  { ...folders, id: "opencode", label: "OpenCode", short: "OpenCode", display: "OpenCode", mark: "opencode",
    infinitary: true, command: "opencode", reads: ["opencode", "agents"], configRoots: [], own: ["opencode"] },
  // The app's own setting, Include Third-Party Plugins, Skills, and Other Configs, stops it reading the claude, codex and
  // grok roots. It is on by default and Packdeck cannot see it, so it is taken as on. passesOver is the list in 3.35.11, the
  // misspelled name included.
  { ...folders, id: "cursor", label: "Grok Build desktop", short: "Grok Build desktop", display: "Grok Build desktop", mark: "cursor",
    oldNames: ["Cursor"], formerly: "Cursor", loadsEveryCopy: true,
    passesOver: { hidden: true, named: { codex: ["imagegen", "openai-docs", "opneai-docs", "plugin-creator", "skill-creator", "skill-installer"] } },
    infinitary: false, reads: ["cursor", "claude", "codex", "grok", "agents", "cursor-system"], configRoots: [], own: ["cursor", "cursor-system"] },
  { ...folders, id: "custom", label: "Custom folders", short: "Custom", display: "Custom folders", mark: "custom",
    infinitary: false, reads: [], configRoots: [], own: [] },
];

export function reloadLine(spec: HarnessSpec): string {
  return `${spec.display}: ${spec.reload}`;
}

export function harnessSpec(id: HarnessId): HarnessSpec | undefined {
  return HARNESSES.find((spec) => spec.id === id);
}

export function agentName(id: HarnessId): string {
  return harnessSpec(id)?.display ?? id;
}

// The earlier names of these agents, for a list whose search text already holds the names they have now.
export const oldAgentNames = (ids: readonly string[]): string[] => ids.flatMap((id) => harnessSpec(id)?.oldNames ?? []);

// An agent asked for by its whole id or any whole name it has or had, in any case.
export function isAgentNamed(id: HarnessId, asked: string): boolean {
  const spec = harnessSpec(id);
  const names = spec ? [spec.id, spec.label, spec.short, spec.display, ...(spec.oldNames ?? [])] : [id];
  return names.some((name) => name.toLowerCase() === asked.toLowerCase());
}

// relativePath is the skill's folder inside the root, with either separator.
export function loadsSkillAt(id: HarnessId, rootId: string, relativePath: string): boolean {
  const over = harnessSpec(id)?.passesOver;
  if (!over) return true;
  const parts = relativePath.split(/[\\/]/).filter((part) => part && part !== ".");
  return !parts.some((part) => part.startsWith(".")) && !over.named[rootId]?.includes(parts.at(-1) ?? "");
}

// Harnesses that load skills from a root, in registry order.
export function readersOfRoot(rootId: string): HarnessId[] {
  return HARNESSES.filter((spec) => spec.reads.includes(rootId)).map((spec) => spec.id);
}

// Harnesses that can switch a skill of a root off through their own settings.
export function configReadersOfRoot(rootId: string): HarnessId[] {
  return HARNESSES.filter((spec) => spec.configRoots.includes(rootId)).map((spec) => spec.id);
}
