import type { ClosedFolder } from "./closed-folders.ts";
import type { unknownHome } from "./hook-home.ts";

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
  // The system's error code when an installed skill's SKILL.md could not be read. name is then the last one recorded,
  // or the folder's.
  unreadable?: string;
  // The folders inside an installed skill's own folder, or linked from there, that could not be opened. Packdeck then does
  // not move that folder.
  unopenedInside?: UnopenedFolder[];
  // Where a switched-off skill's SKILL.md led while the skill was on. Set only by rootSkills, and only when it is a link
  // in a folder the switch moved, or one that leads nowhere since the switch removed the link to its folder.
  textFile?: string;
  // Another skill lies in an installed skill's own folder, though the scan may list that one only under a path outside the
  // folder. Packdeck then never moves the folder.
  holdsSkill?: boolean;
  // Set when none lies there but a link in the folder leads to another skill: that one's folder, as the scan lists it.
  // Packdeck then moves the folder only when the person asks for that skill anyway.
  linksToSkill?: string;
  // The linked folder an installed skill lies in: its skills folder, one above that, or one between that and the skill.
  // Packdeck then never moves the skill, since the link can lead to a folder that others use too.
  linkedParent?: string;
}

// A folder Packdeck could not look inside, with the system's error code.
export interface UnopenedFolder {
  path: string;
  code: string;
  // An agent's own folder, such as ~/.claude, rather than a folder inside one.
  agentFolder?: true;
  // Such a folder that opens but holds nothing, though Packdeck has something in it on record.
  emptied?: true;
  // A folder of subagents, such as ~/.claude/agents, or one inside it.
  subagentFolder?: true;
  // A folder of hooks, such as ~/.grok/hooks or ~/.pi/agent/extensions, or one inside it.
  hookFolder?: true;
  // A folder of commands, such as ~/.claude/commands, or one inside it.
  commandFolder?: true;
  // An agent's plugins folder that Packdeck looks in for the profiles' plugins, such as ~/.grok/plugins, or a folder in it
  // above them, such as ~/.codex/plugins/cache.
  pluginFolder?: true;
  // No switch has to look in that plugins folder, so none refuses beside it. One may refuse beside ~/.grok/plugins.
  switchesGoOn?: true;
  // The folder of one profile's plugin that an agent loads, such as ~/.grok/plugins/pd-daily, or one inside it.
  profilePlugin?: true;
}

export type GitRefKind = "branch" | "tag" | "commit";

// A library pack's manifest, config, command or subagent file, or folder, that Packdeck could not read or use.
export interface UnreadPackFile {
  packId: string;
  // Relative to the pack's files folder (forward slashes), such as ".claude-plugin/plugin.json" or "commands/deploy.md".
  file: string;
  // Full path on disk inside Packdeck's library copy of the pack.
  path: string;
  // A part is a command or subagent file, and a part-folder one that holds such files; a folder may hold a whole plugin.
  is: "config" | "manifest" | "part" | "folder" | "part-folder";
  // Which kinds of parts cannot be shown because of this file or folder.
  kinds: Array<"command" | "agent" | "hook" | "server">;
  // For an unreadable command or subagent file, its name relative to its commands or agents folder.
  name?: string;
  // System error code (such as "EACCES") or why Packdeck did not use the file.
  code: string;
  // True when a folder refused listing rather than refusing a file read.
  unlisted?: true;
}

export interface PackRecord {
  manifestHome?: string;
  id: string;
  // Repository-relative source selected by the import, before individual skill choices.
  sourceSubpath?: string;
  refresh?: {
    kind: "add" | "import" | "parser";
    digest: string;
    folders?: string[];
    entry?: string;
    // A staged copy can omit nested skills even though Git includes them in the parent's tree.
    gitTrees?: { folder: string; sha: string; filtered?: true }[];
  };
  source: string;
  author: string;
  commit: string | null;
  branch: string | null;
  // Distinguishes a branch, tag or commit when the same name can exist in more than one namespace.
  refKind?: GitRefKind;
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

export type ProfileMemberKind = "skill" | "hook" | "agent" | "mcp" | "command";

export interface ProfileMember {
  packId: string;
  skillName?: string;
  relativePath?: string;
  kind?: ProfileMemberKind;
  memberId?: string;
  memberName?: string;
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

// A library skill switched off for an agent whose own installed plugin still gives it.
export interface KeptByPlugin {
  harness: AgentId;
  pluginId: string;
  packId: string;
  name: string;
}

// A profile's plugin as the Grok Build desktop app loads it, from Claude Code's saved copy.
export interface SavedCopy {
  profile: string;
  // Folder names.
  skills: string[];
  // Skills the copy still holds that Claude Code's plugin no longer does, and the commands that bring the copy up to date.
  behind: string[];
  refresh: string[];
  // Declared SKILL.md names for folders whose name differs from the folder name.
  names?: Record<string, string>;
}

// on-elsewhere is a copy Packdeck moved away while the agent still loads a same-named one from another folder.
export type HarnessSkillStateKind = "on" | "off-packdeck" | "off-external" | "custom-external" | "quarantined" | "on-elsewhere" | "read-only";

export interface HarnessSkillState {
  harness: HarnessId;
  status: HarnessSkillStateKind;
  detail?: string;
  canToggle: boolean;
  mode?: "config" | "quarantine";
  // Set when Packdeck leaves the skill on but the person may switch it off anyway: what that does, to show them first.
  offAnyway?: string;
}

export type EntityToggleMode = "config" | "disabled-hooks" | "quarantine" | "stash" | "approval" | "read-only";

export type EntityStateStatus =
  | "on"
  | "off-packdeck"
  | "off-external"
  | "quarantined"
  | "stashed"
  | "enforced"
  | "needs-yes"
  | "allowed"
  | "changed"
  | "refused"
  | "still-active"
  | "not-loaded"
  | "read-only";

export interface HarnessEntityState {
  harness: HarnessId;
  status: EntityStateStatus;
  // Read-only can mean the setting itself is unreadable, or just that the journal cannot say who switched it off.
  knownOff?: true;
  detail?: string;
  canToggle: boolean;
  mode: EntityToggleMode;
}

// inactive-duplicate marks an approved pack hook no plugin loads for the agents that already run the same hook,
// standby-duplicate one that their plugins hold but that runs only where the agent cannot find its script's program, and
// possible-duplicate marks a match whose load depends on unreadable profiles, including a matching copy left after withdrawal.
// A check-incomplete hook may run twice: Packdeck could not read a skill in Claude Code's copy.
export type DuplicateStatusKind = "unique" | "check-incomplete" | "active-duplicate" | "standby-duplicate" | "inactive-duplicate" | "possible-duplicate" | "shadowed" | "symlink-alias";

export interface DuplicateStatus {
  status: DuplicateStatusKind;
  harnesses?: HarnessId[];
  // The ids of the other active hooks that are the same as this one, compared the way each of its agents reads a hook.
  // Some agents read hooks alike, so an id can be a hook that none of this one's agents loads. Their sha256 can differ,
  // since it keeps the way each hook spells its program, its script and its matcher.
  hookIds?: string[];
  // The installed Codex plugins that still load this hook while their replacements do not.
  codexCopies?: string[];
  detail?: string;
}

export type HookKind = "command" | "http" | "extension" | "prompt";
export type HookStorageKind = "inline-json" | "inline-toml" | "standalone-file" | "extension" | "library-part" | "policy";
export type HookFailureAction = "block" | "continue";

export interface AntigravityHookFileRejection {
  file: string;
  reason: string;
}

export interface HookRecord {
  id: string;
  // Settings commands can share a saved id across edits that change their arguments.
  tagKey?: string;
  name: string;
  kind: HookKind;
  storage: HookStorageKind;
  sourceKind: "installed" | "library" | "policy";
  rootId: string;
  packId: string;
  partId?: string;
  event: string;
  rawEvent?: string;
  matcher: string;
  command?: string;
  // Set on a pack's hook. It holds the command as the pack writes it, where command starts the program by its full path.
  clashName?: string;
  argv?: string[];
  explicitArgv?: boolean;
  // Set when command holds the text a hook gives a model, which no shell reads.
  prompt?: true;
  // The shell the hook's own entry asks for.
  shell?: string;
  [unknownHome]?: true;
  url?: string;
  host?: string | null;
  timeout?: number;
  failClosed?: boolean;
  onFailure?: HookFailureAction;
  async?: boolean;
  asyncRewake?: boolean;
  env?: Record<string, string>;
  groupName?: string;
  grokHookName?: string;
  groupIndex?: number;
  hookIndex?: number;
  flatEntry?: boolean;
  sourceFile: string;
  relativePath: string;
  pluginRoot?: string;
  harnesses: HarnessId[];
  states: HarnessEntityState[];
  enforced?: boolean;
  policyReason?: string;
  approvalHash?: string;
  approvalStatus?: "needs-yes" | "allowed" | "changed" | "refused" | "still-active";
  // Each copy in Claude Code's cache that still holds the part without a current yes; Packdeck does not count one as active.
  oldCopies?: string[];
  refused?: string | null;
  files?: string[];
  quarantined?: boolean;
  stashed?: boolean;
  unsupportedConditions?: string[];
  sha256: string;
  duplicateStatus: DuplicateStatus;
  // Only the panel snapshot supplies the planned omissions and standby changes.
  canDeduplicate?: boolean;
}

export interface StashedHookEntry {
  id: string;
  harness: HarnessId;
  harnesses?: HarnessId[];
  rootId: string;
  sourceFile: string;
  format: "json" | "toml";
  event: string;
  matcher: string;
  entryJson?: Record<string, unknown>;
  groupIndex?: number;
  hookIndex?: number;
  removedGroup?: boolean;
  removedEvent?: boolean;
  removedHooksContainer?: boolean;
  flatEntry?: boolean;
  grokHookName?: string;
  grokDisabledLine?: string;
  grokDisabledLines?: string[];
  expectedOccurrenceCount?: number;
  tomlBlock?: string;
  tomlInlineItem?: string;
  tomlGroupHeader?: string;
  tomlItemIndex?: number;
  tomlSplice?: "block" | "inline-array" | "nested-table" | "table-array";
  beforeFileSha256: string;
  afterFileSha256: string;
  beforeFileText?: string;
  stashedAt: string;
  hookSnapshot: {
    name: string;
    kind: HookKind;
    command?: string;
    argv?: string[];
    explicitArgv?: boolean;
    prompt?: true;
    url?: string;
    timeout?: number;
    failClosed?: boolean;
    onFailure?: HookFailureAction;
    async?: boolean;
    asyncRewake?: boolean;
    env?: Record<string, string>;
    groupConditions?: string[];
  };
}

export type AgentKind = "agent" | "persona";

export interface AgentRecord {
  id: string;
  name: string;
  agentKind: AgentKind;
  sourceKind: "installed" | "library";
  rootId: string;
  packId: string;
  partId?: string;
  relativePath: string;
  description?: string;
  model?: string;
  tools?: string[];
  frontmatter?: Record<string, unknown>;
  sourceFile: string;
  originalPath?: string;
  quarantineTarget?: string;
  isSymlink?: boolean;
  symlinkTarget?: string;
  harnesses: HarnessId[];
  states: HarnessEntityState[];
  quarantined: boolean;
  sha256: string;
  duplicateStatus: DuplicateStatus;
  // Only the panel snapshot includes the pending settings needed to offer this action.
  canDeduplicate?: boolean;
}

export interface EntityQuarantineEntry {
  entityKind: "hook" | "agent" | "command";
  harness?: HarnessId;
  harnesses?: HarnessId[];
  id: string;
  rootId: string;
  packId: string;
  relativePath: string;
  name: string;
  originalPath: string;
  quarantinePath: string;
  isDirectory: boolean;
  isSymlink: boolean;
  symlinkTarget?: string;
  relativeTarget?: string;
  sha256: string;
  metadata?: {
    agentKind?: AgentKind;
    hookKind?: HookKind;
    event?: string;
    matcher?: string;
    command?: string;
    argv?: string[];
    explicitArgv?: boolean;
    url?: string;
    timeout?: number;
    failClosed?: boolean;
    onFailure?: HookFailureAction;
    async?: boolean;
    asyncRewake?: boolean;
    description?: string;
    model?: string;
    tools?: string[];
  };
}

export type McpTransportKind = "stdio" | "http" | "sse" | "unknown";
export type McpStorageKind = "json-mcp-servers" | "json-opencode" | "toml-mcp-servers" | "library-part";
export type McpToggleAction = "stash" | "set-enabled";

export interface McpServerRecord {
  id: string;
  name: string;
  transport: McpTransportKind;
  storage: McpStorageKind;
  sourceKind: "installed" | "library";
  rootId: string;
  packId: string;
  partId?: string;
  config?: string;
  command?: string;
  args?: string[];
  url?: string;
  host?: string | null;
  envKeys?: string[];
  headerKeys?: string[];
  env?: Record<string, string>;
  headers?: Record<string, string>;
  writes?: Record<string, Record<string, unknown>>;
  files?: string[];
  nativePlugins?: Array<{ agent: string; pluginId: string }>;
  activeIn?: string[];
  activeInProfiles?: string[];
  effectiveActive?: boolean;
  // Set on an approved library server while profiles.json cannot be read: whether a profile runs it is then not known.
  profilesUnread?: true;
  declaredIn?: string;
  loadedBy?: string[];
  sourceFile: string;
  relativePath: string;
  harnesses: HarnessId[];
  states: HarnessEntityState[];
  enabled?: boolean;
  stashed?: boolean;
  approvalHash?: string;
  approvalStatus?: "needs-yes" | "allowed" | "changed" | "refused" | "still-active";
  // Each copy in Claude Code's cache that still holds the part without a current yes; Packdeck does not count one as active.
  oldCopies?: string[];
  refused?: string | null;
  sha256: string;
  duplicateStatus: DuplicateStatus;
  readOnlyReason?: string;
}

export interface StashedMcpEntry {
  id: string;
  harness: HarnessId;
  harnesses?: HarnessId[];
  rootId: string;
  sourceFile: string;
  format: "json" | "toml";
  containerPath: string[];
  serverKey: string;
  action: McpToggleAction;
  // Minimal byte delta for exact-byte restore without copying unrelated config keys (such as credentials in ~/.claude.json).
  delta?: {
    start: number;
    removed: string;
    replaced: string;
    valueOffset?: number;
    valueLength?: number;
  };
  // Semantic fallback when unrelated parts of the file changed after Packdeck edited it.
  entryValue?: unknown;
  tomlBlock?: string;
  previousEnabled?: { existed: boolean; value: boolean | null };
  beforeFileSha256: string;
  afterFileSha256: string;
  stashedAt: string;
  // Redacted metadata only — never secret env/header values.
  serverSnapshot: {
    name: string;
    transport: McpTransportKind;
    command?: string;
    args?: string[];
    url?: string;
    host?: string | null;
    envKeys?: string[];
    headerKeys?: string[];
    // Secret-free SHA-256 of the full server entry with Packdeck's owned `enabled` flag omitted.
    definitionHash?: string;
  };
}

export type CommandStorageKind = "standalone-md" | "library-part";

export interface CommandSkillCollision {
  skillName: string;
  packId: string;
  harnesses: HarnessId[];
  detail: string;
}

export interface SlashCommandRecord {
  id: string;
  name: string;
  slashName: string;
  description?: string;
  storage: CommandStorageKind;
  sourceKind: "installed" | "library";
  rootId: string;
  packId: string;
  relativePath: string;
  sourceFile: string;
  isSymlink?: boolean;
  symlinkTarget?: string;
  harnesses: HarnessId[];
  states: HarnessEntityState[];
  quarantined: boolean;
  sha256: string;
  duplicateStatus: DuplicateStatus;
  skillCollision?: CommandSkillCollision;
  loadedBy?: string[];
  activeInProfiles?: string[];
  activeHarnesses?: HarnessId[];
  notWritten?: string;
  leftOut?: string[];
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
  // The text of a link written relative to its own folder, where symlinkTarget holds the full path it led to. A record
  // saved before Packdeck kept the text has only the full path.
  relativeTarget?: string;
  sha256: string;
  // POSIX paths relative to originalPath of inner skills already quarantined when this folder moved,
  // so restoring this folder after one of them comes back can merge around only Packdeck's own entries.
  heldInside?: string[];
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
  // The digest of a TOML file's last table before that same first change, and the line endings after it, since an edit can
  // add a final line ending the file never had.
  original?: { lastTable: string; ending: string };
  codexInstalls?: string[];
  // The identity of each owned plugin's cached copy, as Codex left it after Packdeck's install succeeded.
  codexCopies?: Record<string, string>;
  // Which agent's settings folder this journal belongs to, kept even after its last entry is undone.
  agent?: "claude" | "codex" | "antigravity" | "grok" | "pi";
}

export interface StateFile {
  version: 1;
  files: Record<string, FileJournal>;
  takeovers: { agent: AgentId; pluginId: string; packId: string }[];
  // Each Antigravity copy of a generated plugin, by its folder's full path, as Packdeck's install left it: the folder's
  // identity and its content hash. A bare hash, as earlier versions kept, proves no ownership.
  antigravityCopies?: Record<string, string | { identity: string; hash: string }>;
  // Every Codex, Antigravity, Grok Build and Claude Code home Packdeck has written plugins for, so copies there are still checked when the
  // library is opened with other homes.
  agentHomes?: { codex: string[]; gemini: string[]; grok?: string[]; claude?: string[] };
  // Each Grok Build plugin folder Packdeck published, by its full path, as its publish left it. A folder not recorded
  // here, or one that no longer matches, is not Packdeck's to replace or remove.
  grokPlugins?: Record<string, { identity: string; hash: string }>;
  installedCopies?: InstalledCopy[];
}

// A skill or subagent in an agent's own folder, as the last switch that could open the folder left it. While the folder is
// closed, a plugin written again goes by this, so an agent that has the copy itself is not given a second one. A hook has
// no record: its command can hold a secret, and one that runs twice is better than one that never runs.
export interface InstalledCopy {
  kind: "skill" | "agent";
  name: string;
  root: string;
  path: string;
  realPath: string;
  sha256: string;
  // An agent's own settings can switch a copy off for it, and they are closed together with its folder.
  loadedBy: AgentId[];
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
  // On Windows, the variables Packdeck was started with that decide the shell and the home folder Claude Code gives a hook.
  windowsEnv?: Record<string, string>;
  inactiveAgents?: string[];
  agentNames?: Map<HarnessId, string>;
  packdeck: string;
  claude: string;
  codex: string;
  gemini: string;
  geminiCli?: string;
  grok: string;
  // System policy directory for Grok enforced hooks (defaults to /etc/grok on Unix; overrideable in tests).
  grokSystem?: string;
  // The Pi agent folder; its settings.json switches Pi's skills and extensions.
  pi?: string;
  copilot?: string;
  kimi?: string;
  kimiCode?: string;
  opencode?: string;
  cursor?: string;
  agents?: string;
  skillRoots: SkillRoot[];
  // The folders that hold what an added agent's manifest names, when Packdeck could not use that manifest. One of them
  // may be closed, so they are only for closedAgentFolders to name, never for scanning or a write.
  unresolvedParents?: string[];
  // Lazy per-root access-failure check for active added agents whose manifest could not be resolved.
  // Called only for a held whole root missing both its library inventory and an active skillRoot;
  // never exposed to scanning, Restore or paused agents.
  unopenedAgentRoot?: (rootId: string) => ClosedFolder | undefined;
}

export interface McpDriftRecord {
  server: string;
  harnesses: HarnessId[];
  fields: string[];
}

export interface SkillDriftRecord {
  skill: string;
  harnesses: HarnessId[];
  roots: string[];
}

export interface SnapshotDrift {
  mcp: McpDriftRecord[];
  skills: SkillDriftRecord[];
}

export interface Clash {
  name: string;
  profiles: string[];
  kind?: ProfileMemberKind;
}

export interface ApplyReport {
  clashes: Clash[];
  effects: string[];
  commands: Array<CommandResult & { command: string }>;
  // The agents' own skills, as packId:relativePath, that this switch changed for at least one agent. One that already was as
  // asked, or whose folder could not be moved, is not named.
  switched?: string[];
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
