export interface SkillRecord {
  packId: string;
  name: string;
  author: string;
  directory: string;
}

export interface PackRecord {
  id: string;
  source: string;
  author: string;
  commit: string | null;
  branch: string | null;
  defaultBranch: string | null;
  skills: SkillRecord[];
  installedPluginNames: string[];
  libraryOnly?: boolean;
  // Set only by scanInstalled, for skills registered where they already are on this computer. Packdeck alone
  // writes pack.json, so a source cannot claim it.
  origin?: "installed";
  // Set only when a build draft is confirmed: the pack's files were written by an AI from Packdeck's build prompt.
  builtWithAi?: {
    kind: "skill" | "plugin";
    agents: AgentId[];
    description: string;
    prompt: string;
    promptVersion: number;
    rounds: number;
    built: string;
  };
}

export interface ProfileMember {
  packId: string;
  skillName?: string;
}

export interface Profile {
  name: string;
  members: ProfileMember[];
  on: boolean;
}

export interface SkillSwitch {
  name: string;
  packId: string;
  enabled: boolean;
}

export interface JournalEntry {
  pointer: string;
  before: string;
  wrote?: string;
}

export interface FileJournal {
  path: string;
  backup: string | null;
  created: boolean;
  entries: JournalEntry[];
  codexInstalls?: string[];
  // The identity of each owned plugin's cached copy, as Codex left it after Packdeck's install succeeded.
  codexCopies?: Record<string, string>;
}

export interface StateFile {
  version: 1;
  files: Record<string, FileJournal>;
  takeovers: { agent: AgentId; pluginId: string; packId: string }[];
}

export type AgentId = "claude" | "codex" | "antigravity" | "grok";

export interface Homes {
  packdeck: string;
  claude: string;
  codex: string;
  gemini: string;
  grok: string;
  skillRoots: { id: string; path: string }[];
}

export interface Clash {
  name: string;
  profiles: string[];
}

export interface ApplyReport {
  clashes: Clash[];
  effects: string[];
  commands: Array<CommandResult & { command: string }>;
}

export interface CommandResult {
  code: number;
  stdout: string;
  stderr: string;
}

export interface CommandRunner {
  run(command: string, args: string[]): CommandResult;
}
