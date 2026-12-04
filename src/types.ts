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
  // Codex installs Packdeck started whose outcome it has not yet seen, each with the mark its copy of the plugin
  // carries; see settlePendingInstalls.
  codexPending?: { id: string; mark: string }[];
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
  // held: a file the command may read, removed once the command and everything it started have stopped, however
  // that happens. It stays if the command never started.
  run(command: string, args: string[], held?: string): CommandResult;
}
