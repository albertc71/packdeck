export type HarnessId = string;

export interface SkillRecord {
  packId: string;
  name: string;
  author: string;
  directory: string;
  rootId?: string;
  relativePath?: string;
  studioKey?: string;
  folderName?: string;
  isSymlink?: boolean;
  symlinkTarget?: string;
  system?: boolean;
  harnesses?: HarnessId[];
}

export interface PackRecord {
  manifestHome?: string;
  id: string;
  // Repository-relative source selected by the import, before individual skill choices.
  sourceSubpath?: string;
  refresh?: { kind: "add" | "import" | "parser"; digest: string; folders?: string[]; entry?: string };
  source: string;
  author: string;
  commit: string | null;
  branch: string | null;
  defaultBranch: string | null;
  skills: SkillRecord[];
  installedPluginNames: string[];
  libraryOnly?: boolean;
  // These skills default to off; their switches govern publication rather than editing harness overrides.
  disabledOnSave?: string[];
  // Set only by scanInstalled, for skills registered where they already are on this computer. Packdeck alone
  // writes pack.json, so a source cannot claim it.
  origin?: "installed";
  // Attribution kept when a build, Improve or Fork draft is saved.
  builtWithAi?: {
    kind: "skill" | "plugin";
    agents: AgentId[];
    description: string;
    prompt: string;
    promptVersion: number;
    rounds: number;
    built: string;
    // The person's own agent wrote the files through the packdeck command, and a person saved them.
    agentMade?: boolean;
    // One entry per Send whose reply the saved files came from: the route, the model and the digests of the request
    // and the reply.
    aiSends?: Array<{ route: string; model?: string; requestSha256: string; replySha256: string }>;
    // For a pasted Revise reply that wrote the saved copy, Packdeck knows the reviewed request, not the route.
    requestSha256?: string;
    // True when the saved files match the local copy Packdeck prepared before any AI changes.
    localCopy?: boolean;
    // Set when the pack is a copy of another skill that Improve or Fork started from.
    improvedFrom?: { name: string; pack: string; mode: "improve" | "fork" };
  };
  version?: string;
  provenance?: string;
}

export interface ProfileMember {
  packId: string;
  skillName?: string;
  relativePath?: string;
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
  harness?: HarnessId;
  relativePath?: string;
}

export type HarnessSkillStateKind = "on" | "off-packdeck" | "off-external" | "custom-external" | "quarantined" | "read-only";

export interface HarnessSkillState {
  harness: HarnessId;
  status: HarnessSkillStateKind;
  detail?: string;
  canToggle: boolean;
  mode?: "config" | "quarantine";
}

export interface QuarantineEntry {
  // Removing one reader of a shared folder must not turn another reader’s skills back on.
  harness?: HarnessId;
  id: string;
  rootId: string;
  packId: string;
  relativePath: string;
  name: string;
  originalPath: string;
  quarantinePath: string;
  isSymlink: boolean;
  symlinkTarget?: string;
  sha256: string;
}

export interface JournalEntry {
  pointer: string;
  before: string;
  wrote?: string;
  undoHeld?: true;
  restoreIfUnchanged?: true;
}

export interface FileJournal {
  path: string;
  backup: string | null;
  created: boolean;
  entries: JournalEntry[];
  // The bytes a file that held no settings (nothing, only whitespace or an empty object) had before Packdeck's first
  // change since the last restore. The backup file keeps the bytes from before Packdeck ever changed the file, so it
  // can be from an earlier on and restore.
  emptyOriginal?: string;
  codexInstalls?: string[];
  // The identity of each owned plugin's cached copy, as Codex left it after Packdeck's install succeeded.
  codexCopies?: Record<string, string>;
}

export interface StateFile {
  version: 1;
  files: Record<string, FileJournal>;
  takeovers: { agent: AgentId; pluginId: string; packId: string }[];
  // Each Antigravity copy of a generated plugin, by its folder's full path, as Packdeck's install left it: the folder's
  // identity and its content hash. A bare hash, as earlier versions kept, proves no ownership.
  antigravityCopies?: Record<string, string | { identity: string; hash: string }>;
  // Every Codex and Antigravity home Packdeck has written plugins for, so copies there are still checked when the
  // library is opened with other homes.
  agentHomes?: { codex: string[]; gemini: string[]; grok?: string[] };
  // Each Grok Build plugin folder Packdeck published, by its full path, as its publish left it. A folder not recorded
  // here, or one that no longer matches, is not Packdeck's to replace or remove.
  grokPlugins?: Record<string, { identity: string; hash: string }>;
}

export type AgentId = "claude" | "codex" | "antigravity" | "grok";
export type GrokDedupeMode = "smart-omission" | "disable-compat";

export interface SkillRoot {
  id: string;
  path: string;
  harnesses?: HarnessId[];
  configHarnesses?: HarnessId[];
  custom?: boolean;
  manifest?: boolean;
  manifestHome?: string;
  system?: boolean;
}

export interface Homes {
  userHome?: string;
  inactiveAgents?: string[];
  agentNames?: Map<HarnessId, string>;
  packdeck: string;
  claude: string;
  codex: string;
  gemini: string;
  grok: string;
  // The Pi agent folder; its settings.json switches Pi's skills.
  pi?: string;
  skillRoots: SkillRoot[];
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
  // home, when given, is the agent home Packdeck checked for this command: the command acts there.
  run(command: string, args: string[], home?: string): CommandResult;
}

// One permission question an agent asked during a Send, as the person is shown it.
export interface PermissionOption {
  id: string;
  name: string;
  // The protocol's kind, such as allow_once or reject_once.
  kind: string;
}

export interface PermissionAsk {
  title: string;
  kind: string;
  detail: string;
  options: PermissionOption[];
}

// Resolves with the id of the option the person chose, or null for none. The signal aborts once the Send no
// longer waits for the answer.
export type AskPerson = (ask: PermissionAsk, signal: AbortSignal) => Promise<string | null>;

// Text a Send's route has written so far, for showing while the Send runs. Display only: the reply that is checked
// and kept is the one the route returns when it finishes. thinking is what a route sends of the AI's own reasoning.
export type OnText = (text: string, kind: "reply" | "thinking") => void;
