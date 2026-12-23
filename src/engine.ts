import { updatePack } from "./update-pack.ts";
import { codeViews, viewsAllowed, withdrawViews, type CodeRun } from "./code-views.ts";
import { answersAs, binding, chooseRoute, chooseSource, packagedWorker, purposeOf, type Invoke } from "./code-contracts.ts";
import { readRecords, restoreSwitches, switchOwner } from "./harness-switch.ts";
import { hasProfileFiles, removeProfileFiles } from "./codex-profile-file.ts";
import { blockedCodeOf, isWindowAgent, markBlockedCode, profileWindow, type ProfileWindow } from "./profile-window.ts";
import { spawn, spawnSync, type SpawnSyncReturns, type SpawnSyncOptionsWithStringEncoding } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { setImmediate as yieldTurn } from "node:timers/promises";
import { needsPreview, switchClashes } from "./profile-preview-rule.ts";
import { forgetPreviewed, markPreviewed, previewedUnchanged, profileScope } from "./profile-previews.ts";
import { antigravitySwitchPreview, GROK_EFFECT, publicationHome, publicationPacks, profileOmissions, savedPluginPublished, savedPluginUnsafe, activeCopies, activeLine, allProfileClashes, placesOf, removeOrphanPlugins, unlistedParts, apply, applyAfterMove, clashes, codexSkillAvailability, dedupeCopyChange, draftDedupeFix, previewDedupeApply, switchOffCodexSkill, grokClosedRecorded, grokCopies, grokCustodyOf, grokRecordOf, grokUndoUnopened, isGrokSettingsFile, confirmUndoAntigravitySettings, discoverTakeovers, finishRestore, grokSkillsOff, keepStoppedWrite, settingsReloads, profileOutcome, profileSettingsChecker, pluginOutput, refreshAfterWithdrawal, refreshUndoPlugins, refreshWithdrawnGrokCopies, restore, safeUndoAgentSettings, safeUndoGrokSettings, stillActive, undoNativeOwnership, watchAgentFolders, writeProfilePlugins, writtenSkillOffs, type ApplyOptions, type GrokPluginOverrides, type PluginWrites } from "./apply.ts";
import { assertCommandsStopped, newCommandRecord, recordOrigin, removeCommandRecord } from "./command-records.ts";
import { jobLauncher, launcherEnv, POWERSHELL_LIMITED, powershellLimitedNote, quoteWindowsArgument } from "./windows-job.ts";
import { isSavedCopy } from "./copy-switches.ts";
import { changedSkills, checkSkillUndo, installedStates, libraryStates, skillUndoKey } from "./skill-batch-undo.ts";
import { assertPluginsOpen, closedSubagentFolders, runDedupeCheck, type DedupeReport, type DedupeWarning, type UnopenedPlugin } from "./dedupe.ts";
import {
  listBindingViews,
  prepareBindingProfileDelete,
  prepareBindingProfileRename,
  removeBinding,
  resolveBindingReadOnly,
  saveBindings,
  setBinding,
  toBindingView,
  type BindingView,
} from "./bindings.ts";
import { computeSnapshotDrift } from "./doctor.ts";
import { computeHealth, type HealthReport } from "./health.ts";
import { computeTriggerTest } from "./trigger-test.ts";
import { computeBlindSpots, type BlindSpotOptions } from "./blind-spots.ts";
import { closedAgentFolders, closedFolderCliCode, closedSkillFolders, closedWhileShowing, couldNotOpen, emptiedAgentFolders, foldersToLeaveOut, insideClosed, isLeftOut, isShowing, leavingOut, leftOutAt, whileShowing, type ClosedFolder } from "./closed-folders.ts";
import { computeLoadout, type LoadoutReport } from "./loadout.ts";
import { configHarnessesForRoot, defaultHomes, entityAllowRoots, envValue, harnessRootForInstalledPack, harnessesForRoot, homesFromEnv, libraryRoot, linkPlaces, packDir, packFilesRoot, pathsOverlap, pluginSlug, readPlain, resolvedPlace, resolveHarnessHomes, resolveInstalledAgentFile, resolveInstalledCommandFile, routeLeaf, sameEntry, skillLinkName, skillNameKey, skillRootMeta, underResolved, withCustomSkillRoots } from "./paths.ts";
import { antigravityExcludes, buildInstalledInventory, normalizePath, type InstalledSkillView } from "./harness-state.ts";
import { agentRegistry, prepareLogos } from "./agent-plugins.ts";
import { HARNESSES, agentName, reloadLine } from "./harness-registry.ts";
import { absentAgents, harnessReports, unreadableGeminiCliFiles, withPresentAgents } from "./harnesses.ts";
import { crewBadge, crewScanner, crewSource, crewState, infinitaryDataFolder, readCrewSkills } from "./infinitary-crew.ts";
import { desktopSavedCopies, renewSavedCopyEffects } from "./saved-copies.ts";
import { copyHoldsFolders } from "./skill-folder.ts";
import { CREW_ID, CREW_LABEL, CREW_RELOAD, CREW_ROOTS, type CrewBadge, type CrewConfig, type CrewCopy } from "./crew-reader-contract.ts";
import { checkQuarantineRestore, isStrictDescendant, orderQuarantineRestores, pruneQuarantinedAncestors, quarantineSkill, restoreAllQuarantined, restoreAllQuarantinedEntities, restoreQuarantinedSkill, skillQuarantinePaths, SkillStaysOnError, switchRoutes, undoMergedRestore, type MergeRestoreUndo } from "./quarantine.ts";
import { publicHookRecord } from "./hook-env.ts";
import { hookReaders, hookReadersAt, isCodexConfigTomlHook, legacyHookRefOf, LIBRARY_HOOK_HARNESSES, displayHookEvent, loadStashedHooks, readHooks, readHookSource, restoreAllStashedHooks, scanHooks, switchNamedHooks, toggleHook, toggleHooksMany, type HookBatchItem, type HookSourceRead, type HookSwitchMode, type HookToggleResult, type HooksToggleManyResult, type UnopenedHookPlugin } from "./hooks.ts";
import { hookGuardrails, previewHookGuardrails, previewHookTest, removeHookGuardrail, runHookTest, saveHookGuardrail, verifyHookGuardrails, type HookGuardrailInput, type HookRunOptions, type HookTestOptions, type HookTestPreview, type HookTestResult } from "./hook-runner.ts";
import { agentReaders, agentReadersAt, LIBRARY_AGENT_HARNESSES, markRemovableAgentLoads, readAgentSource, scanAgents, toggleAgent, toggleAgentsMany, type AgentSourceRead, type AgentSwitch, type AgentToggleResult } from "./agents.ts";
import { scanNativePlugins, skillsKeptByPlugins, type NativePluginReport } from "./native-plugins.ts";
import { scanInstructionsAndRules, type InstructionsDriftReport } from "./instructions-drift.ts";
import { LIBRARY_SERVER_HARNESSES, createMcpAuditContext, loadStashedMcp, mcpReaders, readMcpServerSource, redactMcpUrl, restoreAllStashedMcpServers, scanMcpAndPartSummaries, scanMcpServers, shownLaunch, toggleMcpServer, toggleMcpServersMany, type McpSourceRead, type McpToggleResult } from "./mcp.ts";
import { applyMcpTranslation, previewMcpTranslation, restoreMcpTranslations, translatedAgents } from "./mcp-translate.ts";
import { commandReaders, LIBRARY_COMMAND_HARNESSES, libraryCommandId, readCommandSource, scanCommands, toggleCommand, toggleCommandsMany, type CommandSourceRead, type CommandToggleResult } from "./commands.ts";
import {
  buildTerminalLaunchPreview,
  executeTerminalLaunch,
  getTerminalEnvironment,
  getTerminalHarnessSpec,
  normalizeTerminalHarnessId,
  PROFILE_TERMINAL_HARNESS_IDS,
  type TerminalDetectOptions,
  type TerminalEnvironment,
  type TerminalHarnessId,
  type TerminalLaunchPreview,
  type TerminalLaunchPreviewInput,
  type TerminalLaunchResult,
  type TerminalLaunchRunInput,
  type TerminalSpawnFn,
  type TerminalTestTarget,
  type TerminalTestTargetInfo,
} from "./terminal-launch.ts";
import { approvedNow, declinedNow, dropRefusals, loadApprovals, loadRefusals, saveApprovals, saveRefusals, type Approval } from "./approvals.ts";
import { pickShown, type PackReview, type ReviewPart, type ShownPart } from "./pack-review.ts";
import { partReach } from "./checks.ts";
import { PACKDECK_WRITES, PACKDECK_WRITES_IN_TEXT } from "./compatibility.ts";
import { MOD_LEFT_OUT } from "./mod-words.ts";
import { modsBesideParts, packMods, type ListedMod } from "./mods.ts";
import { SKILL_MD_BYTES } from "./front-matter.ts";
import { gateFrontMatter, packParts, shownEntries, SOURCE_LIMITS, unlistedFolder, unreadMayBe, unreadMayHold, unreadPackFileReason, type ExecPart, type Inventory, type PartKind, type UnreadPart } from "./plugin-parts.ts";
import { fingerprint, frontmatter, isGone, linkedInsideDetail, linkedParentDetail, linksBefore, listSkillFiles, readHead, readSkillFile, readSkillText, skillTextFile, unopenedInsideDetail, unreadableDetail, type DiscoverOptions } from "./skills.ts";
import {
  parseSource,
  cliCodeOf,
  combineCliErrorCodes,
  commandLimit,
  CommandStillRunning,
  PackdeckError,
  type CliErrorCode,
  nothingSwitched,
  addPackAtomic,
  checkImportSlot,
  checkPackSlot,
  packStorage,
  removeCopy,
  retireInventory,
  assertCanAdd,
  assertUniqueNames,
  availableMembers,
  ensureHome,
  fileStep,
  goneSkills,
  unopenedFolderForHeldName,
  wholeFolderStatus,
  inventoryOf,
  loadHeldNames,
  isSkillMember,
  isWholePackMember,
  librarySkills,
  loadPack,
  loadPacks,
  loadProfiles,
  loadProfilesFile,
  readProfiles,
  profilesVersion,
  loadEntityQuarantine,
  loadQuarantine,
  loadSettings,
  loadState,
  loadSwitches,
  readState,
  readSwitches,
  loadSwitchReceipts,
  appendSwitchReceipt,
  loadTags,
  lostMembers,
  normalizeTags,
  packageRunnersAllowed,
  saveSettings,
  saveTags,
  saveTagsYielding,
  presentSkills,
  keepsName,
  scanRoot,
  releaseHeldName,
  settleHeldNames,
  profileSkills,
  readableQuarantine,
  recordedName,
  rootSkills,
  saveProfiles,
  writeProfiles,
  saveSwitches,
  scanInstalled,
  collectingSettingsErrors,
  type LibraryReads,
  sourceWithVersion,
  LinkedSkillKept,
  StopNotConfirmed,
  withoutGoneSkills,
  type PackdeckSettings,
  type SwitchReceiptKind,
} from "./store.ts";
import type { AgentId, AgentKind, AgentRecord, AntigravityHookFileRejection, ApplyReport, AskPerson, Clash, GrokDedupeMode, OnText, HarnessId, HarnessSkillState, Homes, HookRecord, KeptByPlugin, McpServerRecord, PackRecord, Profile, ProfileMember, ProfileMemberKind, EntityQuarantineEntry, QuarantineEntry, SavedCopy, SkillRecord, SkillRoot, SkillSwitch, SlashCommandRecord, UnreadPackFile } from "./types.ts";
import { atomicWrite, LOCK_WARNING, lockedWriteHome, withWriteLock, withWriteLockYielding } from "./transaction.ts";
import { assertMixCurrent, cancelMix, checkMix, confirmMix, inspectMix, stageMix, validateMix } from "./mix-draft.ts";
import { cancelImport, checkImport, confirmImport, inspectImport, listTree, previewImport, reviewFilesOfImport, stageFolder, stageImport, validateImport } from "./import-draft.ts";
import { buildRequest, cancelBuild, checkBuild, confirmBuild, fixRequest, improveDiff, inspectBuild, reviewFilesOfBuild, reviseRequest, stageBuild, stageImprove, validateBuild, type DraftMaker, type PersonConfirmation } from "./build-draft.ts";
import { AskRequestChanged, CONVERSATION_LIMITS, conversationRouteUses, converseRequest, decideSuggestion, deleteConversation, forgetConversation, keepExchange, listConversations, parseConverseReply, readConversation, requireConversationSpace, type ConverseInput, type ConverseTarget } from "./conversation.ts";
import { discoverOrganizerSkills, inventoryPause, keepOrganizerReply, libraryListing, ORGANIZER_LIMITS, organizerRequest, organizerRouteUses, parseOrganizerReply, recheckOrganizerBatch, retainedOrganizerReply, type OrganizerReply, type OrganizerRequest, type OrganizerSkill } from "./organizer.ts";
import { addBuiltinPack, builtinPackStatus, isBuiltinSource, PACKDECK_TOOLS_ID } from "./builtin-packs.ts";
import { changePlanRequest, decidePlan, keepPlanExchange, parseChangePlanReply, readPlan, undoPlan, type ChangePlanAnswer, type ChangePlanInput } from "./change-plan.ts";
import { agentLabels, assertNoCredential, filesText, findingsText, finishRequest, type DraftRequest } from "./draft-requests.ts";
import { compatibilityFor } from "./compatibility.ts";
import { getPrompt, listPrompts, renderPrompt } from "./prompts.ts";
import { accountsHomeFromEnv, isRoute, openAccounts, type AccountStore } from "./accounts.ts";
import { connectCodex, connectGrok, stopReason, type Endpoints, type SignInOptions } from "./sign-in.ts";
import { createRunner } from "./ai-runner.ts";
import { applyChangeSet, checkChangeSet, describeHistory, isOff, linkSourceId, listAll, loadPlugins, mutedReport, parseChangeSet, pluginEffects, undoNewest, type Applied, type ChangeSet, type Checked, type Host, type Library, type Operation, type Plugin } from "./plugins.ts";
import { createShownChecks } from "./shown-checks.ts";
import { assertPersonApply, assertStageRoom, closeStaged, decideStaged, listStaged, readStaged, stageSet, undoStaged } from "./staged-sets.ts";
import { onChangedWhileWaiting, onWithdrawnRecovery, digestWithModes, readDigest, writeDigest, releasePluginRecovery, peekRecoveryNotes, takeRecoveryNotes, pluginRecoveryPending, waitingRecord } from "./plugin-writes.ts";
import { digest, type Target } from "./snapshot.ts";
import { parseLink } from "./link-source.ts";
import { ANTIGRAVITY_SENDS, findAgy, type AgyProgram, type BuildFolder, type SendPurpose } from "./antigravity.ts";
import { installedClaude, type ClaudeProgram } from "./claude-code.ts";
import { FILES_REPLY_LIMITS, parseReplyText, PASTED_DRAFT_BYTES, REVIEW_REPLY_LIMITS } from "./replies.ts";
import { guardedNetwork, type NetworkOptions } from "./net-guard.ts";
import { addMessage, closeThread, createThread, deleteThread, ensureThread, listDrafts, readThread } from "./threads.ts";
import { applyPortableProfileImport, exportPortableProfiles, previewPortableProfileImport, type ExportProfilesResult, type ImportMode, type ImportProfilesResult, type ProfileImportPreview } from "./profile-sync.ts";
import { appendRestoreOther, exclusiveOwner, journalAgents, normalizeRestoreScope, pathOwnerAgent, quarantineOwnerAgent, rootOwnerAgent, RestoreChanged, RestoreRun, withRestoreDetail, type RestoreLeftoverDetail, type RestorePlan, type RestoreScope, type RestoreUntouched } from "./restore-plan.ts";
import { RESTORED_SETTINGS } from "./restore-leftovers.ts";

export interface EngineOptions extends ApplyOptions {
  home: string;
  // Packdeck's own sign-ins; without it the Codex and Grok Build routes are off.
  accountsHome?: string;
  crewEnv?: NodeJS.ProcessEnv;
  endpoints?: Endpoints;
  // The installed Claude Code a Send runs; without it the Claude Code route is off.
  claude?: ClaudeProgram;
  // The installed Antigravity program; without it the Antigravity route is off.
  agy?: () => AgyProgram | null;
  // How imports reach the internet; tests hand in a local transport, everything else uses the real one.
  network?: NetworkOptions;
  // Loads the isolated worker that runs approved code; without it code routes and source parsers are off.
  worker?: () => Promise<Invoke>;
  // Set when the homes come from Packdeck's settings: the homes and writable places those settings give.
  settingsRoots?: (settings: PackdeckSettings) => Pick<ApplyOptions, "homes" | "allowRoots">;
}

export interface SendRecord {
  route: string;
  model: string;
  // The prompt Packdeck added to the request: the system prompt, or for Antigravity the text after it.
  prompt: { id: "send" | "send-agent"; version: number; sha256: string };
  request: { prompt: { id: string; version: number }; sha256: string };
  replySha256: string;
  usage: Record<string, number> | null;
  sentAt: number;
}

// Where a running Send is: checking its route and sign-in, sent and waiting for the reply, or checking the reply as a
// pasted one would be.
export type SendStage = "starting" | "waiting" | "checking";

// Removals apply to the tags a skill already has, then additions join what stays, so a tag both added and removed
// in one batch is kept.
function mergeTags(existing: string[], add: string[], remove: Set<string> = new Set()): string[] {
  return normalizeTags([...existing.filter((item) => !remove.has(item.toLowerCase())), ...add]);
}

const rawHooksForSnapshot = new WeakMap<HookRecord[], HookRecord[]>();

function hookTagBindings(hooks: HookRecord[]): Map<string, string> {
  const keys = new Map<string, string>();
  const idCounts = new Map<string, number>();
  const tagKeyCounts = new Map<string, number>();
  const legacyIdCounts = new Map<string, number>();
  const legacyTagKeyCounts = new Map<string, number>();
  for (const hook of hooks) {
    idCounts.set(hook.id, (idCounts.get(hook.id) ?? 0) + 1);
    if (hook.tagKey) tagKeyCounts.set(hook.tagKey, (tagKeyCounts.get(hook.tagKey) ?? 0) + 1);
    const ref = legacyHookRefOf(hook);
    if (ref) {
      legacyIdCounts.set(ref.legacyId, (legacyIdCounts.get(ref.legacyId) ?? 0) + 1);
      if (ref.legacyTagKey) legacyTagKeyCounts.set(ref.legacyTagKey, (legacyTagKeyCounts.get(ref.legacyTagKey) ?? 0) + 1);
    }
  }
  for (const hook of hooks) {
    if (!hook.tagKey) continue;
    keys.set(`hook:${hook.id}`, hook.tagKey);
    const ref = legacyHookRefOf(hook);
    if (!ref) continue;
    if ((idCounts.get(ref.legacyId) ?? 0) === 0 && (legacyIdCounts.get(ref.legacyId) ?? 0) === 1) {
      keys.set(`hook:${ref.legacyId}`, hook.tagKey);
    }
    if (ref.legacyTagKey && (tagKeyCounts.get(ref.legacyTagKey) ?? 0) === 0 && (legacyTagKeyCounts.get(ref.legacyTagKey) ?? 0) === 1) {
      keys.set(ref.legacyTagKey, hook.tagKey);
    }
  }
  return keys;
}

function hasBindableHookTags(tags: Record<string, string[]>, hooks: HookRecord[]): boolean {
  for (const legacy of hookTagBindings(hooks).keys()) {
    if (tags[legacy]) return true;
  }
  return false;
}

// An older tag holds only the id (or a pre-fix parted matcher's reserved slot), so keep the association visible at the
// first matching scan. Never fall back to that key on later reads: a different command can take an unreserved id, and
// deleting a recovered key prevents a cleared tag from returning.
function bindHookTags(tags: Record<string, string[]>, hooks: HookRecord[]): Map<string, string> {
  const keys = hookTagBindings(hooks);
  for (const [legacy, tagKey] of keys) {
    if (!tags[legacy]) continue;
    tags[tagKey] = mergeTags(tags[tagKey] ?? [], tags[legacy]);
    delete tags[legacy];
  }
  return keys;
}

function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

// The JSON file a draft lives in: a mix is one file, a staged import has a folder.
function draftFile(home: string, id: string): string | null {
  if (!/^[0-9a-f-]{36}$/.test(id)) throw new PackdeckError("invalid draft id", "INVALID_USAGE");
  for (const file of [path.join(home, "drafts", `${id}.json`), path.join(home, "drafts", id, "draft.json")]) {
    if (fs.existsSync(file)) return file;
  }
  return null;
}

export type CurrentStateOmissionReason =
  | "installed-mcp"
  | "installed-hook"
  | "policy-hook"
  | "per-agent-switch"
  | "duplicate-skill-name"
  | "unsupported-subagent"
  | "unsupported-command"
  | "unapproved-part"
  | "unreadable-skill"
  | "gone-skill"
  | "lost-pack"
  | "unopened-folder"
  | "emptied-folder"
  | "missing-folder";

export interface CurrentStateIncludedItem {
  kind: ProfileMemberKind;
  packId: string;
  name: string;
  sourceKind: "installed" | "library";
  member: ProfileMember;
}

export interface CurrentStateOmittedItem {
  reason: CurrentStateOmissionReason;
  kind: ProfileMemberKind | "override" | "folder";
  name: string;
  detail: string;
}

export interface CurrentStateProfilePreview {
  digest: string;
  included: CurrentStateIncludedItem[];
  omitted: CurrentStateOmittedItem[];
  members: ProfileMember[];
  counts: {
    skills: number;
    hooks: number;
    agents: number;
    mcp: number;
    commands: number;
    omitted: number;
  };
  note: string;
}

// A function, since the modules these come from can load after this one in an import cycle.
const libraryHarnesses = (): Record<PartKind, readonly HarnessId[]> => ({
  command: LIBRARY_COMMAND_HARNESSES,
  agent: LIBRARY_AGENT_HARNESSES,
  hook: LIBRARY_HOOK_HARNESSES,
  server: LIBRARY_SERVER_HARNESSES,
});

export function openEngine(options: EngineOptions) {
  // The CLI and the desktop app both open the engine here, before any draft step: a failure names the step and its
  // system code, never the home folder's path.
  fileStep("set up the Packdeck folder", () => ensureHome(options.home));
  const initial = options;
  const baseHomes = initial.homes;
  options = { ...initial };
  const registry = (base = baseHomes, images = false, home = options.home) => configuredAgentRegistry(base, home, images);
  const currentHomes = (home = options.home): Homes => {
    try { return registry(baseHomes, false, home).homes; }
    catch { return options.homes; }
  };
  const reservedRoots = (home = options.home) => registry(baseHomes, false, home).reserved;
  const effectiveHomes = (home = options.home) => {
    const { homes, all } = registry(baseHomes, false, home);
    return {
      homes,
      allowRoots: [...initial.allowRoots, ...all.filter((root) => root.manifest || root.custom).map((root) => root.path)],
    };
  };
  const refreshAgents = (home = options.home) => {
    const current = effectiveHomes(home);
    options.homes = current.homes;
    options.allowRoots = current.allowRoots;
  };
  refreshAgents();
  const nameOf = (id: HarnessId): string => registry().specs.find((spec) => spec.id === id)?.display ?? agentName(id);
  // An agent's own closed folder already covers the subagents, skills folders and Gemini CLI marker files in it, so it alone is named.
  const closedFolders = (homes?: Homes, restoring = false, home = options.home) => {
    const effective = homes ?? registry(baseHomes, false, home).homes;
    const agents = foldersToLeaveOut(home, effective, restoring);
    return {
      agents,
      subagents: closedSubagentFolders(effective).filter((folder) => !insideClosed(agents, folder.path)),
      skills: closedSkillFolders(effective, agents),
      geminiCliFiles: unreadableGeminiCliFiles(effective).filter((file) => !insideClosed(agents, file.path)),
    };
  };
  const restoredWhat = (scope: RestoreScope): string => scope.kind === "switched-off"
    ? "Returned switched-off items"
    : scope.kind === "agent" ? `Restored ${nameOf(scope.agent)}` : RESTORED_SETTINGS;
  const skillRootOwner = (root: SkillRoot): HarnessId | null =>
    rootOwnerAgent(root.id) ?? (root.manifest && root.harnesses?.length === 1 ? root.harnesses[0] : null);
  const relevantFolder = (scope: RestoreScope, folder: ClosedFolder) => scope.kind === "all" ||
    (scope.kind === "agent" && (
      pathOwnerAgent(folder.path, options.homes) === scope.agent ||
      options.homes.skillRoots.some((root) => !root.custom && skillRootOwner(root) === scope.agent && insideClosed([folder], root.path))
    ));
  // Only All agents takes back the yes for local code views.
  const noteBefore = (run: RestoreRun, views: boolean, closed: ClosedFolder[]) => {
    if (run.scope.kind === "all" && views) run.note("permission", "your yes for local code views");
    if (run.scope.kind === "switched-off") return;
    for (const folder of closed) {
      if (relevantFolder(run.scope, folder)) {
        run.note("kept", "agent folder", folder.path, couldNotOpen(folder));
      }
    }
  };
  const runRestoreDry = (views: boolean, scope: RestoreScope): RestoreRun => {
    const run = new RestoreRun(true, scope);
    leavingClosed((closed) => {
      noteBefore(run, views, closed);
      return engine.restore(false, run);
    }, (notices) => notices, undefined, undefined, closedFolders(options.homes, true));
    return run;
  };
  const entityReaders = (homes: Homes) => {
    let commands: ReturnType<typeof commandReaders> | undefined;
    let hooks: ReturnType<typeof hookReaders> | undefined;
    let agents: ReturnType<typeof agentReaders> | undefined;
    return ({ entityKind, originalPath, isDirectory }: Pick<EntityQuarantineEntry, "entityKind" | "originalPath" | "isDirectory">) => {
      if (entityKind === "hook") return hookReadersAt(hooks ??= hookReaders(homes, options.home), originalPath);
      if (entityKind === "agent") return agentReadersAt(agents ??= agentReaders(homes), originalPath, isDirectory);
      return (commands ??= commandReaders(homes))(originalPath);
    };
  };
  // Undo goes through the batch switch even for one row. Check the whole selection before the first write:
  // several switches can edit one file, and a later inverse may depend on an earlier one in that file.
  // The keys are worked out inside the switch too, which leaves out the folders Packdeck cannot open. Outside it, Grok
  // Build's closed folder would stop the reading of who loads a hook or subagent, and none would get an Undo.
  type Entity = HookRecord | AgentRecord | McpServerRecord | SlashCommandRecord;
  type EntityKind = EntityQuarantineEntry["entityKind"] | "mcp";
  const undoKeys = (kind: EntityKind, rows: Entity[]) => {
    const keys: Record<string, string> = {};
    if (!rows.length) return keys;
    const readers = entityReaders(options.homes);
    let servers: ReturnType<typeof mcpReaders> | undefined;
    const sources = new Map<string, string>();
    for (const row of rows) {
      if (row.sourceKind !== "installed") continue;
      const file = ("quarantineTarget" in row && row.quarantineTarget) || row.sourceFile;
      const folder = file !== row.sourceFile;
      try {
        const current = kind === "mcp" ? (servers ??= mcpReaders(options.homes))(file) : readers({ entityKind: kind, originalPath: file, isDirectory: folder });
        const states = row.states.map(({ harness, status, mode, canToggle }) => [harness, status, mode, canToggle]);
        // A hook's command fingerprint omits settings such as its timeout. A subagent can move as a
        // whole folder, including files beside agent.md. Neither may take newer contents with it.
        if (!row.sha256) continue;
        if ((folder || kind === "hook") && !("quarantined" in row && row.quarantined) && !sources.has(file)) {
          sources.set(file, writeDigest(file));
        }
        const identity = [linkPlaces(file), row.sha256, sources.get(file), states, [...current].sort()];
        keys[row.id] = createHash("sha256").update(JSON.stringify(identity)).digest("hex");
      } catch {
        // An unreadable target cannot be offered or accepted for Undo, but the original switch still stands.
        continue;
      }
    }
    return keys;
  };
  const changedRows = <T extends { id: string }>(rows: T[], targets: { id: string }[] = []) => {
    const changed = new Set(targets.map(({ id }) => id));
    return rows.filter((row) => changed.has(row.id));
  };
  const checkUndo = (kind: EntityKind, items: { id: string; expect?: string }[], scan: () => Entity[]) => {
    const held = items.filter((item) => item.expect !== undefined);
    if (!held.length) return;
    const ids = new Set(held.map((item) => item.id));
    const keys = undoKeys(kind, scan().filter((row) => ids.has(row.id)));
    for (const { id, expect } of held) {
      if (keys[id] !== expect) throw new PackdeckError(`Cannot undo ${id}: the item or its readers changed since the switch`, "CONFLICT");
    }
  };
  const candidateRestoreAgents = (homes: Homes): HarnessId[] => {
    const found = new Set<HarnessId>();
    const { all } = registry();
    const add = (id: HarnessId | null | undefined) => { if (id && id !== "custom") found.add(id); };
    try {
      const state = loadState(options.home);
      for (const journal of Object.values(state.files)) journalAgents(journal, homes, state).forEach(add);
      if (Object.keys(state.grokPlugins ?? {}).length > 0) add("grok");
      if (Object.keys(state.antigravityCopies ?? {}).length > 0) add("antigravity");
      for (const claude of new Set([homes.claude, ...(state.agentHomes?.claude ?? [])])) {
        if (fs.existsSync(path.join(claude, "plugins", "installed_plugins.json")) || fs.existsSync(path.join(claude, "plugins", "known_marketplaces.json"))) {
          add("claude");
        }
      }
    } catch { /* reported by the plan itself if unreadable */ }
    try {
      for (const entry of loadQuarantine(options.home)) add(quarantineOwnerAgent(entry, all));
    } catch { /* ignore */ }
    try {
      const readers = entityReaders(homes);
      for (const entry of loadEntityQuarantine(options.home)) add(exclusiveOwner(entry, readers(entry)));
    } catch { /* The quarantine step reports an unreadable record. */ }
    try {
      const entries = loadStashedHooks(options.home);
      const readers = entries.length ? hookReaders(homes, options.home) : [];
      for (const entry of entries) add(exclusiveOwner(entry, hookReadersAt(readers, entry.sourceFile)));
    } catch { /* The hook step reports an unreadable record. */ }
    let servers: ReturnType<typeof mcpReaders> | undefined;
    const serverReaders = (file: string) => (servers ??= mcpReaders(homes))(file);
    try {
      for (const entry of loadStashedMcp(options.home)) add(exclusiveOwner(entry, serverReaders(entry.sourceFile)));
    } catch { /* The server step reports an unreadable record. */ }
    try {
      translatedAgents(options.home, homes, serverReaders).forEach(add);
    } catch { /* The translation step names an unreadable journal. */ }
    try {
      for (const entry of readRecords(options.home)) add(switchOwner(entry, baseHomes));
    } catch { /* The settings switch step names an unreadable journal. */ }
    try {
      for (const entry of loadSwitches(options.home)) switchReaders(entry).forEach(add);
    } catch { /* Restore refuses an unreadable switch record. */ }
    try {
      if (hasProfileFiles(options.home)) add("codex");
    } catch { /* The profile file step reports an unreadable record. */ }
    try {
      for (const folder of foldersToLeaveOut(options.home, homes, true)) add(pathOwnerAgent(folder.path, homes));
    } catch { /* ignore */ }
    const ids = new Set([...HARNESSES.map((spec) => spec.id), ...(homes.agentNames?.keys() ?? [])]);
    return [...ids].filter((id) => found.has(id));
  };
  const untouchedSummary = (scope: RestoreScope, views: boolean, agents: HarnessId[]): RestoreUntouched | undefined => {
    if (scope.kind === "all") return undefined;
    let activeProfiles: string[] = [];
    let approvals = 0;
    let otherSettings = false;
    try { activeProfiles = loadProfiles(options.home).filter((profile) => profile.on).map((profile) => profile.name); } catch { /* ignore */ }
    try { approvals = loadApprovals(options.home).length; } catch { /* ignore */ }
    if (scope.kind === "switched-off") {
      try { if (Object.keys(loadState(options.home).files).length > 0) otherSettings = true; } catch { /* ignore */ }
      try {
        if (translatedAgents(options.home, options.homes).length || readRecords(options.home).length || loadSwitches(options.home).length || hasProfileFiles(options.home)) otherSettings = true;
      } catch { otherSettings = true; }
    }
    return {
      otherAgents: scope.kind === "agent" && agents.some((id) => id !== scope.agent),
      otherSettings,
      activeProfiles,
      approvals,
      codeViews: views,
    };
  };
  // The chooser and untouched summary are display only. Neither belongs in the two locked freshness checks.
  const selectedRestore = (views: boolean, scope?: RestoreScope) => {
    refreshAgents();
    return runRestoreDry(views, normalizeRestoreScope(scope, options.homes.agentNames));
  };
  const listRestore = (views: boolean, scope?: RestoreScope): RestorePlan => {
    const run = selectedRestore(views, scope);
    const normalized = run.scope;
    const agents = candidateRestoreAgents(options.homes).filter((agent) => {
      if (normalized.kind === "agent" && agent === normalized.agent) return run.changes.length > 0;
      try {
        return runRestoreDry(views, { kind: "agent", agent }).changes.length > 0;
      } catch {
        return false;
      }
    });
    return run.plan({ agents, untouched: untouchedSummary(normalized, views, agents) });
  };
  const resolvedHome = fs.realpathSync.native(options.home);
  onWithdrawnRecovery(resolvedHome, (withheld) => {
    const { agents, subagents, skills, geminiCliFiles } = closedFolders(options.homes);
    return leavingOut([...agents, ...subagents, ...skills, ...geminiCliFiles], () => refreshAfterWithdrawal(resolvedHome, options, withheld, options.home));
  }, (file) => pluginOutput(resolvedHome, options, file), path.join(resolvedHome, "generated", "marketplace", "plugins"), (folder, name, saved) => savedPluginPublished(resolvedHome, saved, name, folder), (folder, name, saved, withdrawn) => savedPluginUnsafe(resolvedHome, saved, name, folder, withdrawn));
  onChangedWhileWaiting(resolvedHome, (book) => {
    const agents = foldersToLeaveOut(resolvedHome, options.homes);
    return leavingOut([...agents, ...closedSkillFolders(options.homes, agents)], () => keepStoppedWrite(resolvedHome, options, book));
  });
  const promptCopies = () => pluginEffects(options.home).prompts;
  // The person's own copies of the texts a Send adds to a request are shown with it, and its sha256 covers them, so a
  // Send carries no text the person was not shown. Only some requests may go to Antigravity, which takes its own text.
  const seal = <T extends { prompt: { id: string; text: string }; sha256: string }>(request: T): T & { sendSystem?: ReturnType<typeof getPrompt>; sendAgent?: ReturnType<typeof getPrompt> } => {
    const copies = promptCopies();
    const copy = (id: "send" | "send-agent") => {
      if (copies[id] === undefined) return undefined;
      const prompt = getPrompt(id, copies);
      assertNoCredential(prompt.text, `your copy of the ${id} prompt`);
      return prompt;
    };
    const sendSystem = copy("send");
    const sendAgent = ANTIGRAVITY_SENDS.some((allowed) => allowed.prompt === request.prompt.id) ? copy("send-agent") : undefined;
    if (!sendSystem && !sendAgent) return request;
    const shown = sendAgent ? [sendSystem?.text ?? null, request.prompt.text, sendAgent.text] : [sendSystem!.text, request.prompt.text];
    return { ...request, ...(sendSystem ? { sendSystem } : {}), ...(sendAgent ? { sendAgent } : {}), sha256: sha256(JSON.stringify(shown)) };
  };
  const assertOn = (id: string, what: string) => {
    if (isOff(options.home, id)) throw new PackdeckError(`${what} is switched off in Plugins; switch ${id} on to use it`, "REFUSED");
  };
  // A link is read as the kind of source it is; a link that does not parse is left for the import to refuse in its own words.
  const assertLinkSourceOn = (source: string) => {
    let id: string;
    try {
      id = linkSourceId(parseLink(source));
    } catch {
      return;
    }
    assertOn(`link-source:${id}`, `Links from this kind of source`);
  };
  let accounts: AccountStore | undefined;
  const accountStore = (): AccountStore => {
    if (!options.accountsHome) throw new PackdeckError("no Packdeck accounts folder is set");
    accounts ??= openAccounts(options.accountsHome, options.home);
    return accounts;
  };
  // Ask conversations live inside the accounts folder: private to this account and never in the library.
  const transcripts = () => accountStore().privateFiles("conversations");
  // Reads take the lock changes take: a save replaces the file, and a read that checked the one before would
  // refuse it as changed after its check.
  const withTranscripts = <T>(operation: (files: ReturnType<typeof transcripts>) => Promise<T>, signal?: AbortSignal) => {
    const files = transcripts();
    return files.locked(signal, () => operation(files));
  };
  // Name and folder exclusions can reach skills outside the listed roots; moving a shared folder can change other
  // harnesses. Only Codex's path-based setting can be promised as a single-skill change.
  const checkedSwitch = (key: string, name: string, observed?: fs.BigIntStats) => {
    const root = options.homes.skillRoots.find((item) => key.startsWith(`installed:${item.id}:`));
    if (!root || root.system) return undefined;
    const packId = `installed:${root.id}`;
    if (!(root.harnesses ?? harnessesForRoot(root.id)).includes("codex") || !configHarnessesForRoot(packId).includes("codex") || !(root.configHarnesses ?? ["codex"]).includes("codex")) return undefined;
    const relativePath = key.slice(packId.length + 1);
    if (!relativePath || relativePath === "." || /^\.system(?:\/|$)/.test(relativePath)) return undefined;
    const skillMd = path.join(root.path, relativePath, "SKILL.md");
    const file = routeLeaf(skillMd, root.path);
    if (!file?.isFile() || file.ino === 0n || file.nlink !== 1n || (observed && !sameEntry(observed, file))) return undefined;
    const identity = JSON.stringify(["codex-path", key, name, skillMd, String(file.dev), String(file.ino), String(file.ctimeNs), String(file.mtimeNs)]);
    return { id: `s-${sha256(identity).slice(0, 24)}`, skillMd, entry: { packId, name, relativePath, harness: "codex" as const, enabled: false }, location: `${root.id}: ${relativePath}` };
  };
  const switchOffTarget = (skill: OrganizerSkill, observed: fs.BigIntStats, codexSkillIsOn: (file: string) => boolean): ConverseTarget | undefined => {
    if (skill.installed?.harness !== "codex") return undefined;
    const checked = checkedSwitch(skill.key, skill.name, observed);
    if (!checked || !codexSkillIsOn(checked.skillMd)) return undefined;
    return { id: checked.id, name: skill.name, key: skill.key, harness: "codex", location: checked.location };
  };
  const installedOrganizerSkill = (root: Homes["skillRoots"][number], relativePath: string, tags: ReturnType<typeof loadTags>, held?: QuarantineEntry): OrganizerSkill | undefined => {
    const components = relativePath.split("/");
    if (relativePath !== "." && components.some((part) => !part || part === "." || part === ".." || (process.platform === "win32" && part.includes("\\")))) return undefined;
    const packId = `installed:${root.id}`;
    const key = `${packId}:${relativePath}`;
    const harnesses = root.harnesses ?? harnessesForRoot(root.id);
    const configured = (root.configHarnesses ?? configHarnessesForRoot(packId)).filter((harness) => harnesses.includes(harness));
    const harness = configured.length === 1 ? configured[0] : harnesses.length === 1 ? harnesses[0] : undefined;
    const directory = path.join(root.path, ...components);
    if (routeLeaf(path.join(directory, "SKILL.md"), root.path)?.isFile()) {
      const installed = harness && !root.system && relativePath !== "." && !/^\.system(?:\/|$)/.test(relativePath) ? { packId, relativePath, harness } : undefined;
      return { key, name: path.basename(directory), harnesses, directory, boundary: root.path, tags: tags[key] ?? [], installed };
    }
    if (!held || held.isSymlink || held.rootId !== root.id) return undefined;
    const disabled = path.join(options.home, "disabled");
    const { primary, nested } = skillQuarantinePaths(options.home, root.id, relativePath);
    const place = held.quarantinePath === primary || held.quarantinePath === nested ? held.quarantinePath : undefined;
    if (!place || !routeLeaf(place, disabled)?.isDirectory()) return undefined;
    return { key, name: held.name, harnesses, directory: place, boundary: disabled, tags: tags[key] ?? [] };
  };
  // Several --skills roots can each register ".". Preserve legacy tag keys, but give every
  // colliding folder a separate, read-only address that a normal relative path cannot spell.
  const addressed = (pack: PackRecord) => {
    const counts = new Map<string, number>();
    for (const skill of pack.skills) {
      const key = skill.relativePath ?? skill.name;
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    return pack.skills.map((skill) => {
      if (counts.get(skill.relativePath ?? skill.name) === 1) return skill;
      const folder = path.relative(packFilesRoot(options.home, pack.id), skill.directory).split(path.sep).join("/");
      return { ...skill, studioKey: `${pack.id}:/${folder}` };
    });
  };
  const findSkill = (packId: string, name: string, relativePath?: string, studioKey?: string): SkillRecord => {
    const requested = (item: SkillRecord) => item.name === name && (!relativePath || item.relativePath === relativePath);
    const pack = loadPack(options.home, packId, requested);
    if (!pack) throw new PackdeckError(`unknown pack ${packId}`, "NOT_FOUND");
    const matches = addressed(pack).filter((item) => requested(item)
      && (studioKey === undefined || item.studioKey === studioKey));
    if (!matches.length) throw new PackdeckError(`no skill ${name} in ${packId}`, "NOT_FOUND");
    if (matches.length > 1) throw new PackdeckError(`more than one skill ${name} in ${packId}; choose a folder`, "INVALID_USAGE");
    return matches[0];
  };
  const catalog = () => {
    const tags = loadTags(options.home);
    const quarantine = new Map(loadQuarantine(options.home).map((item) => [`${item.packId}:${item.relativePath}`, item]));
    const library = path.resolve(libraryRoot(options.home));
    const localSkills = (pack: PackRecord): OrganizerSkill[] => {
      if (pack.origin === "installed" || pack.id.startsWith("installed:")) return [];
      const sourceRoot = {
        root: packFilesRoot(options.home, pack.id), standalone: pack.builtWithAi?.kind === "skill", skills: pack.skills.map((s) => s.directory),
        subpath: pack.sourceSubpath, gitId: pack.commit ? pack.id : undefined,
      };
      return addressed(pack).map((skill) => {
        const key = skill.studioKey ?? `${pack.id}:${skill.relativePath ?? skill.name}`;
        return { key, name: skill.name, harnesses: [], directory: skill.directory, boundary: library, sourceRoot, auditOnly: !!skill.studioKey, tags: tags[key] ?? [] };
      });
    };
    const examined = new Map<string, PackRecord | null>();
    const fromPack = (directory: string) => {
      const file = path.join(directory, "pack.json");
      const seen = routeLeaf(file, library);
      if (!seen?.isFile() || seen.nlink !== 1n) return null;
      return readPlain(file, library, seen, (fd) => JSON.parse(fs.readFileSync(fd, "utf8")) as PackRecord | null);
    };
    const locals = async (pause: () => Promise<void>) => {
      const expanded: OrganizerSkill[] = [];
      if (!routeLeaf(library, library)?.isDirectory()) return expanded;
      const dir = fs.opendirSync(library);
      try {
        for (let entry = dir.readSync(); entry; entry = dir.readSync()) {
          await pause();
          if (!entry.isDirectory()) continue;
          const pack = fromPack(path.join(library, entry.name));
          if (pack) expanded.push(...localSkills(pack));
        }
      } finally { dir.closeSync(); }
      return expanded;
    };
    const resolve = (key: string) => {
      if (key.startsWith("installed:")) {
        const root = options.homes.skillRoots.find((item) => key.startsWith(`installed:${item.id}:`));
        return root && installedOrganizerSkill(root, key.slice(`installed:${root.id}:`.length), tags, quarantine.get(key));
      }
      // Pack IDs and relative paths may contain a colon. Require exactly one stored key to match.
      let found: OrganizerSkill | undefined;
      for (let cut = key.indexOf(":"); cut > 0; cut = key.indexOf(":", cut + 1)) {
        const id = key.slice(0, cut);
        if ((process.platform === "win32" && id.includes("\\")) || id.includes("\0")) continue;
        const directory = path.resolve(packDir(options.home, id));
        if (path.dirname(directory) !== library) continue;
        if (!examined.has(directory)) examined.set(directory, fromPack(directory));
        const pack = examined.get(directory);
        if (pack?.id !== id) continue;
        for (const skill of localSkills(pack)) {
          if (skill.key !== key) continue;
          if (found) return undefined;
          found = skill;
        }
      }
      return found;
    };
    const forSharing = (key: string) => {
      const skill = resolve(key);
      if (!skill?.boundary || !key.startsWith("installed:")) return skill;
      // A held skill has lost its enclosing declarations. Keep it in the local audit,
      // but never turn the remaining files into a standalone attachment or draft.
      if (quarantine.has(key)) throw new AskRequestChanged("restore the quarantined skill before sharing it");
      const held = [...quarantine.values()].filter((entry) => key.startsWith(`${entry.packId}:`)).map((entry) => entry.originalPath);
      return { ...skill, sourceRoot: { root: skill.boundary, standalone: false, held } };
    };
    return { tags, quarantine, locals, resolve, forSharing };
  };
  const organizerSkills = async (pause: () => Promise<void>) => {
    const index = catalog();
    const skills = new Map<string, OrganizerSkill>();
    const incompleteRoots: string[] = [];
    for (const root of options.homes.skillRoots) {
      const { results, incomplete } = await discoverOrganizerSkills(root.path, pause);
      if (incomplete) incompleteRoots.push(root.id);
      for (const item of results) {
        await pause();
        const skill = installedOrganizerSkill(root, item.relativePath, index.tags);
        if (skill) skills.set(skill.key, skill);
      }
    }
    for (const key of index.quarantine.keys()) {
      await pause();
      if (skills.has(key)) continue;
      const skill = index.resolve(key);
      if (skill) skills.set(key, skill);
    }
    for (const skill of await index.locals(pause)) if (!skills.has(skill.key)) skills.set(skill.key, skill);
    return { skills: [...skills.values()], incompleteRoots };
  };
  const requestFrom = async (files: ReturnType<typeof transcripts>, input: ConverseInput, signal?: AbortSignal) => {
    const pause = inventoryPause(signal);
    const attached = input.attachment === undefined ? undefined : catalog().forSharing(input.attachment);
    if (input.attachment !== undefined && !attached?.boundary) throw new AskRequestChanged("the attached skill is no longer in the library; choose it again");
    const attachment = attached?.boundary ? { directory: attached.directory, boundary: attached.boundary, sourceRoot: attached.sourceRoot } : undefined;
    const codexSkillIsOn = input.library ? codexSkillAvailability(options) : () => false;
    const listing = input.library ? await libraryListing(options.home, (await organizerSkills(pause)).skills, CONVERSATION_LIMITS.libraryNames, pause) : null;
    const names = listing?.map(({ line, skill, file }) => ({ line, target: switchOffTarget(skill, file, codexSkillIsOn) })) ?? null;
    if (signal?.aborted) throw stopReason(signal, "Send cancelled");
    const request = seal(await converseRequest(files, options.home, input.conversation, input.text, names, attachment, pause, signal, promptCopies()));
    const observed = attached && listing?.find(({ skill }) => skill.key === attached.key)?.file;
    if (attachment && observed && !sameEntry(observed, routeLeaf(path.join(attachment.directory, "SKILL.md"), attachment.boundary))) {
      throw new AskRequestChanged("the attached skill changed while building the request; read a new request");
    }
    return request;
  };
  const planRequestFrom = async (files: ReturnType<typeof transcripts>, input: ChangePlanInput, signal?: AbortSignal) => {
    const plugins = listAll(options.home, pluginLibrary());
    if (signal?.aborted) throw stopReason(signal, "Send cancelled");
    return seal(await changePlanRequest(files, options.home, input, plugins, signal, promptCopies()));
  };
  const checkPlan = (set: ChangeSet) => checkSet(set);
  // An Agent logo link in a reply is fetched once, as the Plugins view prepares a set, and the conversation keeps the
  // fetched image (or a letter tile when the fetch fails), so a later check or Apply never reaches the link again.
  // A Send cancelled during the fetch stops there, keeping nothing, rather than keeping letter tiles for its links.
  const withLogos = async (answer: ChangePlanAnswer, signal?: AbortSignal): Promise<ChangePlanAnswer> => {
    if (!answer.set) return answer;
    const set = await prepareLogos(answer.set, options.network, signal);
    if (signal?.aborted) throw stopReason(signal, "Send cancelled");
    return { ...answer, set };
  };
  const organizerPreviews = new Map<string, OrganizerRequest>();
  const organizerPreviewKey = (page: number, snapshot: string, digest: string) => `${page}:${snapshot}:${digest}`;
  const organizerStale = (next: string) => new PackdeckError(`the library changed since the request was shown; ${next}`, "CONFLICT");
  const recheckOrganizer = async (page: number, snapshot: string, digest: string, next: string, signal?: AbortSignal) => {
    const pause = inventoryPause(signal);
    const request = organizerPreviews.get(organizerPreviewKey(page, snapshot, digest));
    if (!request) throw organizerStale(next);
    const index = catalog();
    const selected: OrganizerSkill[] = [];
    for (const key of request.keys) {
      await pause();
      const skill = index.resolve(key);
      if (!skill) throw organizerStale(next);
      selected.push(skill);
    }
    const copies = promptCopies();
    const batch = await recheckOrganizerBatch(options.home, selected, page, signal, copies);
    if (!batch || seal(batch).sha256 !== digest || batch.snapshot !== snapshot) throw organizerStale(next);
    const matches = (latest: ReturnType<typeof catalog>, skill: OrganizerSkill) => {
      const now = latest.resolve(skill.key);
      return !!now && now.directory === skill.directory && now.boundary === skill.boundary && JSON.stringify(now.tags) === JSON.stringify(skill.tags);
    };
    const latest = catalog();
    for (const skill of selected) {
      await pause();
      if (!matches(latest, skill)) throw organizerStale(next);
    }
    if (signal?.aborted) throw stopReason(signal, "Send cancelled");
    const settle = async () => {
      if (signal) {
        // An immediate can run before the next poll. The second gives a queued Cancel a poll turn.
        await yieldTurn();
        await yieldTurn();
        if (signal.aborted) throw stopReason(signal, "Send cancelled");
      }
      if (!await batch.currentYielding()) throw organizerStale(next);
    };
    const confirm = () => {
      if (signal?.aborted) throw stopReason(signal, "Send cancelled");
      const index = catalog();
      if (promptCopies().organize?.version !== copies.organize?.version || seal(batch).sha256 !== digest || selected.some((skill) => !matches(index, skill)) || !batch.current()) throw organizerStale(next);
    };
    return { request, confirm, settle };
  };
  // A write that finished keeps its result when the lock cannot be released afterwards; recoveryNotices says so once.
  let lockWarningPending = false;
  const warnOnRelease = <T,>(result: T): T => {
    lockWarningPending = true;
    return result;
  };
  const keepOrganizer = (review: Awaited<ReturnType<typeof recheckOrganizer>>, reply: OrganizerReply, used?: { route: string; at: number }) =>
    withWriteLockYielding(options.home, () => {
      const { page, snapshot, sha256 } = review.request;
      return keepOrganizerReply(options.home, organizerPreviewKey(page, snapshot, sha256), review.request.ids, reply, used, review.confirm, review.settle);
    }, warnOnRelease);
  // Opened only by the routes that keep a Packdeck sign-in or folder: Claude Code answers on its own sign-in,
  // whatever the state of Packdeck's accounts folder.
  const runner = () => createRunner({ accounts: () => (options.accountsHome ? accountStore() : null), endpoints: options.endpoints, claude: options.claude, agy: options.agy });
  // A draft step's file system failure is named by the step and the system's error code, never by a path: a draft's
  // paths and the library's may hold names a request never shows. A step that finished keeps its result when
  // releasing the write lock fails afterwards, with the trouble reported beside it.
  const draftStep = <T>(operation: string, run: () => T): T => fileStep(operation, () => withWriteLock(options.home, run, (result) => withLockWarning(result)));
  const code = codeViews(options.home, () => options.homes);
  const worker = async () => {
    if (!options.worker) throw new PackdeckError("Code off: the packaged worker is unavailable", "REFUSED");
    return options.worker();
  };
  // Starts an effect of approved code under the library lock, the authority withdrawal writes under too, so nothing
  // starts after a withdrawal has returned. The lock is released once the effect has started, never held across it.
  const whileApproved = <T,>(run: CodeRun, check: () => void, effect: () => T): T => fileStep("use the code plugin", () => withWriteLock(options.home, () => {
    run.verify();
    check();
    return { started: effect() };
  }, (result) => result)).started;
  const takeLock = lockedFor(options.home, () => { lockWarningPending = true; });
  const locked = <T>(run: () => T, onTrouble?: (error: unknown) => void, beforeRecovery?: () => void) => takeLock(() => {
    refreshAgents(lockedWriteHome() ?? options.home);
    return run();
  }, onTrouble, beforeRecovery);
  // A caller with an old hook reference can still set or batch-edit its tags. The panel sends the key of the
  // displayed declaration directly, so a settings change between display and save cannot redirect the edit. An older tag
  // no snapshot has bound yet is bound before either edit, or the next snapshot would bring back what the edit cleared.
  const tagKeys = (keys: string[], tags: Record<string, string[]>) => {
    if (!keys.some((key) => key.startsWith("hook:"))) return keys;
    const bound = bindHookTags(tags, scanHooks(options.homes, options.home));
    return keys.map((key) => bound.get(key) ?? key);
  };
  const shownDraft = <T,>(result: T): T => mutedReport(result, pluginEffects(options.home).off);
  // A pasted reply and a sent one meet these same steps; only a Send passes the record the draft keeps of it.
  const checkDraft = (id: string, review?: { kind: "security" | "compatibility"; reply: unknown }, send?: SendRecord) => {
    if (review !== undefined && (review === null || typeof review !== "object" || (review.kind !== "security" && review.kind !== "compatibility"))) throw new PackdeckError("--review needs security or compatibility", "INVALID_USAGE");
    const kind = draftKind(options.home, id);
    if (kind === "build") return checkBuild(options.home, id, review, send);
    return kind === "import" ? checkImport(options.home, id, review, send) : checkMix(options.home, options.homes.skillRoots, id, review);
  };
  // A build reply arrives as text or bytes and is parsed strictly within its own cap; a selection reply is small.
  const validateReply = (id: string, draft: unknown, send?: SendRecord, made: DraftMaker = {}) => {
    const kind = draftKind(options.home, id);
    if (kind === "build") return validateBuild(options.home, id, draft, send, made);
    const raw = typeof draft === "string" || Buffer.isBuffer(draft) ? draft : undefined;
    if (raw !== undefined && Buffer.byteLength(raw) > PASTED_DRAFT_BYTES) throw new PackdeckError("draft is too large", "INVALID_USAGE");
    const value = raw !== undefined ? parseReplyText(raw, PASTED_DRAFT_BYTES) : draft;
    return kind === "import" ? validateImport(options.home, id, value) : validateMix(options.home, options.homes.skillRoots, id, value, send);
  };
  const quarantineEntryAt = (base: string, entry: QuarantineEntry): QuarantineEntry => {
    const mapped = underResolved(options.home, base, entry.quarantinePath);
    return mapped === null ? entry : { ...entry, quarantinePath: mapped };
  };
  const ownedQuarantineEntry = (base: string, entry: QuarantineEntry): QuarantineEntry => {
    const mapped = underResolved(options.home, base, entry.quarantinePath)
      ?? underResolved(base, base, entry.quarantinePath);
    const disabledRoot = path.join(base, "disabled");
    const inDisabled = mapped === null ? null : underResolved(disabledRoot, disabledRoot, mapped, base);
    if (inDisabled === null || inDisabled === disabledRoot) {
      throw new PackdeckError(`quarantined skill copy ${entry.quarantinePath} does not belong to this Packdeck library`, "REFUSED");
    }
    return { ...entry, quarantinePath: inDisabled };
  };
  // What a change set may name besides the built-in parts, read fresh for every check.
  const pluginLibrary = (
    saved?: ReturnType<typeof readSwitches>,
    savedProfiles?: Profile[],
    destination?: ReturnType<typeof publicationHome>,
  ): Library => {
    const base = destination?.base ?? resolvedPlace(options.home);
    const home = destination?.base ?? options.home;
    const switchState = saved ?? { switches: loadSwitches(home) };
    const rawQuarantine = loadQuarantine(home);
    const quarantine = base === null ? rawQuarantine : rawQuarantine.map((entry) => quarantineEntryAt(base, entry));
    const { switches } = switchState;
    const packs = loadPacks(home);
    const profiles = savedProfiles ?? loadProfiles(home);
    const approvals = loadApprovals(home);
    const byId = new Map(packs.map((pack) => [pack.id, pack]));
    return {
      homes: baseHomes, held: quarantine,
      packs,
      profiles,
      heldNames: loadHeldNames(home, profiles),
      quarantined: new Set(quarantine.map((entry) => entry.packId)),
      switched: new Set(switches.filter((item) => !isSavedCopy(byId.get(item.packId), item.name)).map((item) => item.packId)),
      approved: approvals.reduce((map, approval) => map.set(approval.packId, [...(map.get(approval.packId) ?? []), approval.id]), new Map<string, string[]>()),
      withdrawFirst: loadSettings(home).withdrawBeforeRemoval !== "off",
      off: new Set([...switches.filter((item) => !item.enabled && !item.harness), ...quarantine].map((item) => `${item.packId}\0${item.name}`)),
      offKnown: switchState.error === undefined,
      draft: (id) => (findDraftKind(home, id) === "import" ? previewImport(home, id, options.home) : "there is no such import draft; stage the link in AI Studio or with packdeck stage import first"),
      checkProfileSettings: profileSettingsChecker(options.home, options, switches),
      profileOutcome: (homes, profiles, worldPacks) => profileOutcome(options.home, options, homes, profiles, worldPacks, approvals, switches),
      profileClashes: (profiles, packs) => clashes(options.home, profiles, switches, packs),
      checkQuarantine: (id, only) => {
        if (base === null) throw new PackdeckError(`${options.home} is reached through a link or could not be checked`, "REFUSED");
        const held = orderQuarantineRestores(
          quarantine
            .filter((entry) => entry.packId === id && (!only || only.includes(entry.id)))
            .map((entry) => ownedQuarantineEntry(base, entry)),
        );
        return held.map((entry) => {
          const checked = checkQuarantineRestore(entry, options.allowRoots, true, quarantine);
          const nestedIn = held
            .filter((other) => other.id !== entry.id && !other.isSymlink && isStrictDescendant(entry.originalPath, other.originalPath) && (other.heldInside ?? []).some((rel) => normalizePath(path.resolve(other.originalPath, ...rel.split("/"))) === normalizePath(entry.originalPath)))
            .map((other) => path.resolve(other.originalPath));
          return nestedIn.length ? { ...checked, nestedIn } : checked;
        });
      },
      // Removing a pack first copies each of its files for Undo, so there one that cannot be read refuses the set.
      packStamp: (id, removed) => {
        const stampHome = base ?? options.home;
        const folder = packDir(stampHome, id);
        if (removed) return digest(folder);
        const pack = byId.get(id);
        const skills = pack?.skills ?? [];
        // A scan rewrites this list whenever any skill in the agent's folder comes, goes or closes; profileOutcome binds the
        // skills of it that a profile holds.
        if (pack?.origin === "installed") return sha256(JSON.stringify({ ...pack, skills: [] }));
        // The places a profile's writer opens by name, so below a folder that refuses its listing the stamp still covers them.
        return readDigest(folder, [
          path.join(folder, "pack.json"),
          packFilesRoot(stampHome, id),
          ...skills.map((skill) => path.join(base === null ? skill.directory : underResolved(options.home, base, skill.directory) ?? skill.directory, "SKILL.md")),
        ]);
      },
    };
  };
  const pluginTargets = (base: string, operations: Operation[], touchesSettings: boolean, checkedTargets: { files: Map<string, "codex" | "antigravity" | undefined>; grokCopies: Set<string> }): Target[] => {
    const targets = new Map<string, Target>();
    const add = (file: string, extra: Omit<Target, "path"> = {}) => targets.set(file, { path: file, ...extra });
    const quarantine = loadQuarantine(base).map((entry) => quarantineEntryAt(base, entry));
    for (const op of operations) {
      if (op.op === "add-member" || op.op === "remove-member" || ((op.op === "add" || op.op === "remove" || op.op === "switch") && op.id.startsWith("profile:"))) {
        add(path.join(base, "profiles.json"));
        add(path.join(base, "held-names.json"));
      }
      else if ((op.op === "add" || op.op === "remove") && op.id.startsWith("pack:")) {
        const packId = op.id.slice("pack:".length);
        const existing = op.op === "remove" && loadPack(base, packId);
        const slot = packDir(base, packId);
        const storage = existing ? packStorage(base, publicationPacks(base, options.home, [existing])[0]) : undefined;
        add(existing && storage !== "copy" ? path.join(slot, "pack.json") : slot, { pack: packId });
        if (op.op === "add") add(path.join(base, "drafts", op.draft!));
        else {
          add(path.join(base, "approvals.json"), { undo: false });
          if (loadSwitches(base).some((item) => item.packId === packId)) add(path.join(base, "switches.json"));
          const packHeld = quarantine
            .filter((item) => item.packId === packId)
            .map((entry) => ownedQuarantineEntry(base, entry));
          for (const entry of packHeld) {
            add(path.join(base, "disabled", "manifest.json"));
            // Tracking an outer folder already tracks every nested skill restored inside it, avoiding overlapping Undo targets.
            if (!packHeld.some((other) => other.id !== entry.id && !other.isSymlink && isStrictDescendant(entry.originalPath, other.originalPath))) {
              add(entry.originalPath, { allowsLink: entry.isSymlink });
            }
            add(entry.quarantinePath);
          }
        }
      }
    }
    if (touchesSettings) {
      add(path.join(base, "state.json"), { journal: true });
      add(path.join(base, "generated"), { consent: true });
      add(path.join(base, "backups"), { backups: true });
      // Bind target capture directly to the exact resolved paths checked under the lock so a transient home disappearance
      // or redirect between Check and Apply cannot drop Undo targets or let an uncaptured destination be written.
      for (const [file, agentSettings] of checkedTargets.files) add(file, agentSettings ? { agentSettings, settingsFile: true } : { settingsFile: true });
      for (const dest of checkedTargets.grokCopies) add(dest, { grokCopy: true });
    }
    return [...targets.values()];
  };
  const createProfileAt = (home: string, name: string): Profile => {
    const profiles = loadProfiles(home);
    if (profiles.some((profile) => profile.name === name)) throw new PackdeckError(`${name} already exists`, "CONFLICT");
    const taken = profiles.find((profile) => pluginSlug(profile.name) === pluginSlug(name));
    if (taken) throw new PackdeckError(`${name} uses the same plugin as ${taken.name}`, "CONFLICT");
    const profile = { name, members: [], on: false };
    profiles.push(profile);
    saveProfiles(home, profiles);
    return profile;
  };
  const deleteProfileAt = (home: string, name: string): void => {
    const { profiles, version: beforeProfiles } = loadProfilesFile(home);
    const profile = profiles.find((item) => item.name === name);
    if (!profile) throw new PackdeckError(`no profile ${name}`, "NOT_FOUND");
    if (profile.on) throw new PackdeckError(`turn off ${name} before deleting it`, "REFUSED");
    const bindingPlan = prepareBindingProfileDelete(home, name);
    const remaining = profiles.filter((item) => item !== profile);
    writeProfiles(home, remaining);
    if (bindingPlan.changed) {
      try {
        saveBindings(home, bindingPlan.next);
      } catch (error) {
        if (beforeProfiles !== null) atomicWrite(path.join(home, "profiles.json"), beforeProfiles);
        throw error;
      }
    }
    settleHeldNames(home, remaining);
  };
  const removePackAt = (home: string, packId: string): string[] => {
    const pack = loadPacks(home).find((item) => item.id === packId);
    if (!pack) throw new PackdeckError(`unknown pack ${packId}`, "NOT_FOUND");
    const used = loadProfiles(home).find((profile) => profile.members.some((member) => member.packId === packId));
    if (used) throw new PackdeckError(`remove ${packId} from profile ${used.name} first`, "REFUSED");
    const switches = loadSwitches(home);
    const ownSwitches = switches.filter((item) => item.packId === packId);
    if (ownSwitches.some((item) => !isSavedCopy(pack, item.name))) throw new PackdeckError(`restore settings before removing ${packId}`, "REFUSED");
    const inventory = packStorage(home, publicationPacks(home, options.home, [pack])[0]) === "inventory";
    checkPackSlot(home, packId, inventory);
    const target = path.resolve(packDir(home, packId));
    if (path.dirname(target) !== path.resolve(home, "library")) throw new PackdeckError("invalid library pack path", "INVALID_USAGE");
    if (ownSwitches.length) saveSwitches(home, switches.filter((item) => item.packId !== packId));
    const standing = loadApprovals(home);
    const approvals = standing.filter((approval) => approval.packId !== packId);
    dropRefusals(home, (refusal) => refusal.packId === packId);
    const effects: string[] = [];
    if (approvals.length !== standing.length) {
      saveApprovals(home, approvals);
      effects.push(...removeOrphanPlugins(home));
    }
    if (inventory) retireInventory(home, packId);
    else removeCopy(home, packId);
    const removedNames = [...new Set(pack.skills.map((skill) => skill.name))];
    const staleCopies = desktopSavedCopies(home, options.homes, loadProfiles(home)).flatMap((copy) =>
      renewSavedCopyEffects(copy, removedNames.filter((name) => copyHoldsFolders(copy.behind, copy.names, name))));
    return [...effects, ...stillActive(home, options.homes, approvals), ...staleCopies];
  };
  const addProfileMembers = (name: string, items: ProfileMember[], checkedHomes?: Homes, destination = publicationHome(options.home)): { profile: Profile; report: ApplyReport | null } => {
    const { base } = destination;
    const profiles = loadProfiles(base);
    const profile = profiles.find((item) => item.name === name);
    if (!profile) throw new PackdeckError(`no profile ${name}`, "NOT_FOUND");
    const held = [...profile.members];
    for (const item of items) {
      const resolved = resolveProfileMemberInput(options, item);
      if (!hasProfileMember(profile, resolved)) appendProfileMember(profile, resolved);
    }
    const packs = loadPacks(base);
    assertCanAdd({ ...profile, members: held }, profile.members.slice(held.length), packs, loadHeldNames(base), options.homes);
    let report: ApplyReport | null = null;
    if (profile.on) report = apply(options.home, options, { profiles, plugins: { base }, ...(checkedHomes ? { checkedHomes } : {}) });
    else {
      const effects = goneSkills(profile, packs);
      if (effects.length > 0) report = { clashes: [], effects, commands: [] };
    }
    saveProfiles(base, profiles);
    return { profile, report };
  };
  const removeProfileMember = (
    name: string,
    packId: string,
    skillName?: string,
    member?: { kind?: ProfileMemberKind; memberId?: string; memberName?: string },
    checkedHomes?: Homes,
    destination = publicationHome(options.home),
  ): { profile: Profile; report: ApplyReport | null } => {
    const { base } = destination;
    const profiles = loadProfiles(base);
    const profile = profiles.find((item) => item.name === name);
    if (!profile) throw new PackdeckError(`no profile ${name}`, "NOT_FOUND");
    const matchMember = (item: ProfileMember) => {
      if (member?.kind === "hook" || member?.kind === "agent" || member?.kind === "mcp" || member?.kind === "command") {
        if (item.kind !== member.kind) return false;
        if (packId && item.packId !== packId) return false;
        if (member.memberId) return item.memberId === member.memberId;
        if (member.memberName) return item.memberName?.toLowerCase() === member.memberName.toLowerCase();
        return true;
      }
      return (item.kind === undefined || item.kind === "skill") && item.packId === packId && item.skillName === skillName;
    };
    let index = -1;
    if ((member?.kind === "command" || member?.kind === "mcp") && !member.memberId && member.memberName) {
      const exactIdx = profile.members.findIndex((item) =>
        item.kind === member.kind && (!packId || item.packId === packId) && item.memberId === member.memberName,
      );
      if (exactIdx >= 0) {
        index = exactIdx;
      } else {
        const matches = profile.members.map((item, idx) => (matchMember(item) ? idx : -1)).filter((idx) => idx >= 0);
        if (matches.length > 1) {
          const ids = matches.map((idx) => profile.members[idx].memberId ?? profile.members[idx].packId).join(", ");
          throw new PackdeckError(`multiple ${member.kind} members match "${member.memberName}" in profile ${name}: ${ids}; pass an exact member id`, "INVALID_USAGE");
        }
        index = matches[0] ?? -1;
      }
    } else {
      index = profile.members.findIndex(matchMember);
    }
    // A skill gone from a folder the profile holds whole has no member of its own, only its kept name.
    if (index < 0 && skillName !== undefined && (member?.kind ?? "skill") === "skill" && keepsName(base, name, packId, skillName)) {
      const held = loadHeldNames(base);
      const packs = loadPacks(base);
      const blocked = unopenedFolderForHeldName(profile, packs, held, skillName, options.homes);
      if (blocked) {
        throw new PackdeckError(`${couldNotOpen(blocked)}, so ${name} cannot give up the name ${skillName} until the folder opens`, closedFolderCliCode(blocked));
      }
      // The folder's record may predate the skill's going, and only a name the folder no longer has can be let go.
      const key = skillNameKey(skillName);
      const heldForProfile = held.filter((entry) => entry.profile === name && entry.names.some((item) => skillNameKey(item) === key));
      const referenced = new Set(profiles.flatMap((item) => item.members.map((itemMember) => itemMember.packId)));
      const quarantine = loadQuarantine(base);
      let metUnopened: ClosedFolder | undefined;
      for (const entry of heldForProfile) {
        const root = options.homes.skillRoots.find((item) => `installed:${item.id}` === entry.packId);
        if (root) scanRoot(base, root, referenced, quarantine, { unopened: (folder, error) => { if (!isGone(error)) metUnopened ??= { path: folder, error }; } });
      }
      if (metUnopened) {
        throw new PackdeckError(`${couldNotOpen(metUnopened)}, so ${name} cannot give up the name ${skillName} until the folder opens`, closedFolderCliCode(metUnopened));
      }
      const folder = releaseHeldName(base, profile, packId, skillName, options.homes);
      if (folder !== null) {
        const effects = [`${name} no longer keeps the name ${skillName}. A skill of that name put back in ${folder} is part of the profile again`];
        return { profile, report: { clashes: [], effects, commands: [] } };
      }
    }
    if (index < 0) throw new PackdeckError(`profile ${name} does not contain that member`, "NOT_FOUND");
    profile.members.splice(index, 1);
    const report = apply(options.home, options, {
      profiles,
      plugins: { base },
      ...(checkedHomes ? { checkedHomes } : {}),
      ...(skillName === undefined ? {} : { removedSkillNames: [skillName] }),
    });
    saveProfiles(base, profiles);
    return { profile, report };
  };
  // Undo asks only after it has put the plugin list back, so its plugins suit the agents that list names and, as in a switch,
  // only those found on this computer.
  const undoneHomes = (home = options.home) => withPresentAgents(effectiveHomes(home).homes);
  const pluginHost = (destination: ReturnType<typeof publicationHome>): Host => {
    const { base } = destination;
    return {
      targets: (operations, touchesSettings, checkedTargets) => pluginTargets(base, operations, touchesSettings, checkedTargets),
      profiles: () => loadProfiles(base),
      useAgents: (homes) => { options.homes = homes; },
      createProfile: (name) => void createProfileAt(base, name),
      removeProfile: (name) => deleteProfileAt(base, name),
      addMember: (name, member, checkedHomes) => addProfileMembers(name, [member], checkedHomes, destination).report,
      // removeFromProfile applies the profiles even for one that is off, which regenerates plugin files and journals nothing
      // an off profile needs. A set removes a member of an off profile with the profiles file alone, as adding one does.
      removeMember: (name, packId, skillName, checkedHomes) => {
        const profiles = loadProfiles(base);
        const profile = profiles.find((item) => item.name === name);
        if (profile && !profile.on) {
          const index = profile.members.findIndex((member) => isSkillMember(member) && member.packId === packId && member.skillName === skillName);
          if (index < 0) throw new PackdeckError(`profile ${name} does not contain that member`, "NOT_FOUND");
          profile.members.splice(index, 1);
          saveProfiles(base, profiles);
          return null;
        }
        return removeProfileMember(name, packId, skillName, undefined, checkedHomes, destination).report;
      },
      switchProfile: (name, on, checkedHomes) => setProfile(options, name, on, checkedHomes, destination),
      restoreQuarantined: (packId, reviewed, only) => {
        const all = loadQuarantine(base).map((entry) => quarantineEntryAt(base, entry));
        const held = orderQuarantineRestores(
          all
            .filter((entry) => entry.packId === packId && (!only || only.includes(entry.id)))
            .map((entry) => ownedQuarantineEntry(base, entry)),
        );
        if (held.length !== reviewed.length || held.some((entry, i) => checkQuarantineRestore(entry, options.allowRoots, true, all).stamp !== reviewed[i])) {
          throw new PackdeckError("the checked quarantine restores changed; review the set again", "CONFLICT");
        }
        for (const [i, entry] of held.entries()) restoreQuarantinedSkill(base, entry, options.allowRoots, reviewed[i])?.clear();
      },
      removePack: (packId) => removePackAt(base, packId),
      confirmDraft: (draftId) => {
        const saved = confirmImport(base, draftId, () => reservedRoots(base), currentHomes(base), options.home) as { cleanupWarning?: string };
        return saved.cleanupWarning ? [saved.cleanupWarning] : [];
      },
      refreshUndoPlugins: (output, grokHooks) => refreshUndoPlugins(base, output, false, undefined, undoneHomes(base), undefined, grokHooks, undefined, options.home),
      grokCopies: () => grokCopies(base, undoneHomes(base), options.home),
      grokCustody: (dest) => grokCustodyOf(base, dest),
      grokRecord: (dest) => grokRecordOf(base, dest),
      grokUndoUnopened: (dest, afterAbsent) => grokUndoUnopened(base, dest, afterAbsent),
      grokClosedRecorded: () => grokClosedRecorded(base),
      isGrokSettings: (file) => isGrokSettingsFile(base, undoneHomes(base), file),
      undoOwnership: (reverting, heldGrok) => undoNativeOwnership(base, reverting, () => undoneHomes(base), heldGrok),
      safeUndoAgentSettings: (agent, file, text) => safeUndoAgentSettings(base, undoneHomes(base), agent, file, text),
      safeUndoGrokSettings: (file, text, heldGrokPaths) => safeUndoGrokSettings(base, file, text, heldGrokPaths),
      confirmUndoAntigravitySettings: (file, text) => confirmUndoAntigravitySettings(base, file, text),
      undoTrouble: (removed, restored, profiles, existingQuarantine, existingSwitches) => {
        // A legacy copy can have an installed: ID. Its whole folder comes back, not just
        // inventory metadata, so check the encoded name against today's reservations.
        for (const [packId, target] of restored) {
          if (path.resolve(target) === path.resolve(packDir(base, packId))) {
            checkImportSlot(base, path.basename(target), () => reservedRoots(base), "locked");
          }
        }
        for (const packId of removed) {
          if (loadSwitches(base).some((item) => item.packId === packId && !existingSwitches.has(JSON.stringify(item)))) return `${packId} has switches in agent settings made since; use Restore settings first`;
          if (loadQuarantine(base).some((item) => item.packId === packId && !existingQuarantine.has(item.id))) return `${packId} has a quarantined skill; put it back first`;
          if (loadApprovals(base).some((item) => item.packId === packId)) return `${packId} has a yes for hooks or tool servers given since; take it back first`;
        }
        const going = new Set(removed);
        // When the set left profiles.json alone, today's profiles are the ones that stay.
        const staying = profiles === undefined ? loadProfiles(base) : profiles === null ? [] : ((JSON.parse(profiles) as Profile[] | null) ?? []);
        const present = new Set([...loadPacks(base).map((pack) => pack.id).filter((id) => !going.has(id)), ...restored.keys()]);
        for (const profile of staying) {
          const missing = profile.members.find((member) => !((member.kind === "agent" || member.kind === "command") && member.packId.startsWith("installed:")) && !present.has(member.packId));
          if (missing) return going.has(missing.packId) ? `profile ${profile.name} now holds ${missing.packId}; remove it from the profile first` : `profile ${profile.name} would hold ${missing.packId}, which is no longer in the library`;
        }
        return null;
      },
      // Undo has taken effect by now, so a folder that closed meanwhile is left out of these lines instead of failing it.
      notices: (files, coveredClosed) => {
        const agents = foldersToLeaveOut(base, options.homes);
        return leavingOut([...agents, ...closedSkillFolders(options.homes, agents)], () => [
          ...settingsReloads(options.homes, files),
          "Agent commands the set ran are not run backwards; reload or reinstall in an agent that still shows the change",
          ...stillActive(base, undoneHomes(base), loadApprovals(base), undefined, undefined, false, [], [], undefined, coveredClosed),
        ]);
      },
    };
  };
  const crewEnv = options.crewEnv ?? process.env;
  const crewHome = baseHomes.userHome ?? os.homedir();
  const crewConfig = (): CrewConfig | undefined => {
    try { return loadPlugins(options.home).plugins.find((plugin) => plugin.id === CREW_ID); }
    catch { return undefined; }
  };
  const crewReading = () => {
    const config = crewConfig();
    const state = crewState(config, crewHome, crewEnv);
    const scan = crewScanner(crewHome);
    const skills = state === "on" ? scan() : new Map<string, CrewCopy>();
    return { state, skills, scan, source: crewSource(config) };
  };
  const crewSwitchEffects = (before: Map<string, CrewCopy>, after: Map<string, CrewCopy>, names: string[]) => {
    const lines = [...new Set(names)].flatMap((name) => {
      const was = before.get(name), now = after.get(name);
      if (!was && !now) return [];
      if (!now) return [`Infinitary's crew no longer reads ${name}.`];
      if (was?.dir !== now.dir) return [`Infinitary's crew now reads the copy of ${name} in ${now.folder}.`];
      return [`Infinitary's crew still reads ${name} from ${now.folder}.`];
    });
    return lines.length ? [...lines, CREW_RELOAD] : [];
  };
  const desktopCopies = (profiles: Profile[]) => desktopSavedCopies(options.home, options.homes, profiles);
  const desktopCopyEffects = (off: string[], copies: readonly SavedCopy[]) => off.length
    ? copies.flatMap((copy) => renewSavedCopyEffects(copy, [...new Set(off)].filter((name) => copyHoldsFolders(copy.behind, copy.names, name))))
    : [];
  const libraryReaders = () => {
    const readers = configHarnessesForRoot("library");
    const active = readers.filter((id) => !options.homes.inactiveAgents?.includes(id));
    if (!active.length) throw new PackdeckError("no Agent is switched on for library skills", "REFUSED");
    return { active, paused: readers.filter((id) => !active.includes(id)) };
  };
  const switchReaders = (item: SkillSwitch) => item.harness ? [item.harness] : configHarnessesForRoot(item.packId);
  const otherReaders = (item: SkillSwitch, released: Set<string>) => switchReaders(item)
    .filter((id) => !released.has(id)).map((harness) => ({ ...item, harness }));
  // What stays of a saved off that a switch on or Restore takes back: one for each agent whose folder is left out, as its
  // settings still hold it. A library switch is saved for every reader, so one made while the folder was closed is on record
  // though it never reached those settings, and goes.
  const stillOff = (packs: PackRecord[]) => {
    const shut = new Set(HARNESSES.filter(({ settings }) => {
      const home = settings && options.homes[settings.home];
      return home && leftOutAt(home);
    }).map((spec) => spec.id));
    if (!shut.size) return () => [];
    const written = writtenSkillOffs(options.home, options.homes, packs);
    return (item: SkillSwitch): SkillSwitch[] => item.enabled ? [] : configHarnessesForRoot(item.packId)
      .filter((id) => shut.has(id) && (!item.harness || item.harness === id))
      .map((harness) => ({ ...item, harness })).filter(written);
  };
  // The library's half of a switch: the saved switches it leaves in place, and the ones it sets.
  type LibraryChange = { remaining: SkillSwitch[]; selected: SkillSwitch[] };
  // A blanket exclusion belongs to paused readers too. Split it before replacing only active switches.
  const libraryChange = (packs: PackRecord[], replace: (item: SkillSwitch) => boolean, changes: SkillSwitch[]): LibraryChange => {
    const { active, paused } = libraryReaders();
    const kept = changes.some((change) => change.enabled) ? stillOff(packs) : () => [];
    const remaining = loadSwitches(options.home).flatMap((item) => {
      if (!replace(item)) return [item];
      const off = paused.filter((id) => !item.harness || item.harness === id).map((harness) => ({ ...item, harness }));
      return [...off, ...kept(item).filter(({ harness }) => active.includes(harness!))];
    });
    return { remaining, selected: paused.length ? changes.flatMap((change) => active.map((harness) => ({ ...change, harness }))) : changes };
  };
  const switchLibrary = (packs: PackRecord[], replace: (item: SkillSwitch) => boolean, changes: SkillSwitch[]) => {
    const { remaining, selected } = libraryChange(packs, replace, changes);
    const crew = crewReading();
    const off = changes.filter((change) => !change.enabled).map((change) => change.name);
    const copiesBefore = off.length ? desktopCopies(readProfiles(options.home).profiles) : [];
    const result = applySwitches(packs, remaining, selected);
    if (crew.state === "on") result.effects.push(...crewSwitchEffects(crew.skills, readCrewSkills(crewHome), changes.map((change) => skillLinkName(change.name))));
    result.effects.push(...desktopCopyEffects(off, copiesBefore));
    return result;
  };
  const assertSendRoute = (agent: string) => {
    const route = ({ codex: "codex", grok: "grok", claude: "claude-code", antigravity: "antigravity" } as Record<string, string>)[agent];
    if (route !== undefined) assertOn(`route:${route}`, `Send through ${agent}`);
  };
  const copySwitch = (packs: PackRecord[]) => {
    const byId = new Map(packs.filter((pack) => pack.disabledOnSave?.length).map((pack) => [pack.id, pack]));
    return ({ packId, name }: SkillSwitch) => isSavedCopy(byId.get(packId), name);
  };
  // apply() filters out absent agents, so a skill switch writes only found agents' settings and names only their reload
  // steps. A library switch is still kept for every reader, so an agent installed later gets it with its first profile switch.
  const applySwitches = (
    packs: PackRecord[],
    remaining: SkillSwitch[],
    selected: SkillSwitch[],
    plugins?: PluginWrites,
    settled?: () => void,
  ) => {
    const switches = [...remaining, ...selected];
    const isCopy = copySwitch(packs);
    return apply(options.home, options, {
      switches, selectedSwitches: selected, keepSwitches: switches.filter((item) => !item.enabled || isCopy(item)), plugins, settled,
    });
  };
  // The request a Send would carry for these options, rendered again.
  const sendRequest = (id: string, text: string | undefined, ask: { fix?: boolean; revise?: boolean; review?: "security" | "compatibility" }) => {
    const kind = draftKind(options.home, id);
    const request = engine.draftRequest(id, text, ask) as { prompt?: { id: string; version: number; text: string }; sha256?: string; revision?: string; sendSystem?: ReturnType<typeof getPrompt>; sendAgent?: ReturnType<typeof getPrompt> };
    if (!request.prompt || !request.sha256) throw new PackdeckError("this draft's request has no prompt to send; copy its choices instead", "INVALID_USAGE");
    return { kind, prompt: request.prompt, system: request.sendSystem ?? getPrompt("send"), agentText: request.sendAgent ?? getPrompt("send-agent"), sha256: request.sha256, revision: request.revision };
  };
  const routed = async (id: string, input: { route: string; text?: string; fix?: boolean; review?: "security" | "compatibility"; signal?: AbortSignal }) => {
    const request = draftStep("make the request", () => sendRequest(id, input.text, { fix: input.fix, review: input.review }));
    const { run, backend, model } = await chooseRoute(code, input.route, purposeOf(request.prompt.id), await worker(), input.signal ?? new AbortController().signal);
    assertOn(`route:${backend}`, `Send through ${backend}`);
    const shown = {
      plugin: { id: run.scope.id, version: run.scope.version, sha256: run.scope.digest },
      agent: backend === "claude-code" ? "claude" : "codex", backend, model, request: request.sha256,
      destination: binding(["packdeck route v1", id, request.sha256, run.scope, run.generation, backend, model]),
    };
    return { run, shown };
  };
  const parsedSource = async (link: string, parser: string, signal?: AbortSignal) => {
    const chosen = await chooseSource(code, parser, link, await worker(), signal ?? new AbortController().signal);
    const kind = linkSourceId(chosen.parsed);
    assertOn(`link-source:${kind}`, "Links from this kind of source");
    const shown = {
      plugin: { id: chosen.run.scope.id, version: chosen.run.scope.version, sha256: chosen.run.scope.digest },
      link: chosen.link, source: chosen.source, host: chosen.host, pin: chosen.pin, kind,
      destination: binding(["packdeck source v1", chosen.link, chosen.run.scope, chosen.run.generation, chosen.source, chosen.pin]),
    };
    return { ...chosen, kind, shown };
  };
  // Fetches the source a parser named, under its approval: every lookup, request and connection starts only while
  // the parser and the source kind stay on, and the draft is kept only if they still are.
  const stageParsed = async (link: string, input: { parser: string; destination: string; signal?: AbortSignal }, started?: (id: string) => void) => {
    const chosen = await parsedSource(link, input.parser, input.signal);
    if (chosen.shown.destination !== input.destination) throw new PackdeckError("the parser's source differs from the one shown; read it again and fetch the destination it shows now", "CONFLICT");
    const approval = new AbortController();
    const refuse = (error: unknown) => approval.abort(error instanceof PackdeckError ? error : new PackdeckError((error as Error).message));
    const cancel = () => refuse(new PackdeckError("import cancelled"));
    const allow = <T,>(start: () => T): T => {
      try { return whileApproved(chosen.run, () => assertOn(`link-source:${chosen.kind}`, "Links from this kind of source"), start); }
      catch (error) { refuse(error); throw error; }
    };
    const unwatch = chosen.run.watch(() => refuse(new PackdeckError("import stopped: the source parser's approval changed")));
    input.signal?.addEventListener("abort", cancel, { once: true });
    try {
      if (input.signal?.aborted) throw new PackdeckError("import cancelled");
      return await stageImport(options.home, chosen.source, started, {
        network: guardedNetwork(options.network ?? {}, allow),
        chosen: { parsed: chosen.parsed, origin: `https://${chosen.host}`, signal: approval.signal, commit: (save) => allow(save) },
      });
    } finally {
      unwatch();
      input.signal?.removeEventListener("abort", cancel);
    }
  };
  // Name each folder or Gemini CLI file a switch or Restore skips so that the receipt records it too.
  type Outcome = (once: string) => string;
  const kept = "it changed nothing there and kept its record of what it wrote there.";
  const switchAgain: Outcome = (once) => `${kept} ${once}, switch again.`;
  // For what asking again would not repeat: a second press of one switch turns it back, and a second Undo takes back the
  // set before.
  const nextSwitch: Outcome = (once) => `${kept} ${once}, your next profile switch brings it up to date.`;
  type Skip = { folder: ClosedFolder; line: string };
  const leavingClosed = <T,>(
    run: (closed: ClosedFolder[], skips: Skip[]) => T,
    name: (result: T, lines: string[]) => T,
    outcome = switchAgain,
    subagentOutcome = outcome,
    { agents, subagents, skills, geminiCliFiles } = closedFolders(),
    fileOutcome = "it changed nothing for Gemini CLI.",
    report: (folder: ClosedFolder) => boolean = () => true,
  ) => {
    const closed = [...agents, ...subagents, ...skills];
    if (!closed.length && !geminiCliFiles.length) return run(closed, []);
    const line = (folder: ClosedFolder, said: Outcome) => {
      if (folder.emptied) return `${couldNotOpen(folder)}, so ${said("Once its files are back")} If you emptied it yourself, put any file in it first.`;
      if (folder.missing) return `${couldNotOpen(folder)}, so ${said("Once that folder is back")} If you removed it yourself, make it again with any file in it first.`;
      return `${couldNotOpen(folder)}, so ${said("Once you can open that folder")}${folder.record ? ` If it will not come back, move ${folder.record} elsewhere, and Packdeck goes on without it.` : ""}`;
    };
    const skips: Skip[] = [
      ...agents.map((folder) => ({ folder, line: line(folder, outcome) })),
      ...subagents.map((folder) => ({ folder, line: line(folder, subagentOutcome) })),
      ...skills.map((folder) => ({ folder, line: line(folder, subagentOutcome) })),
      ...geminiCliFiles.map((folder) => ({ folder, line: `${couldNotOpen(folder)}, so ${fileOutcome}` })),
    ];
    const result = leavingOut([...closed, ...geminiCliFiles], () => run(closed, skips));
    // A scoped Restore learns only while it runs whether it needed a folder it skipped.
    return name(result, skips.filter(({ folder }) => report(folder)).map(({ line }) => line));
  };
  const named = <T extends { effects: string[] },>(report: T, lines: string[]): T => ({ ...report, effects: [...report.effects, ...lines] });
  const switching = <T extends { effects: string[] },>(run: () => T, outcome?: Outcome): T => leavingClosed(run, named, outcome);
  // A pack's list is looked at as the library is, so a folder or settings file of an agent that cannot be read stops
  // neither the list nor a refusal. Writing the parts an agent is given still refuses as any switch does.
  const reading = <T,>(work: () => T): T => whileShowing(() => collectingSettingsErrors({ errors: new Map(), closed: closedAgentFolders(registry().homes) }, work));
  // Turning package runners off leaves out only a folder that is gone, replaced, emptied or a missing linked Grok folder,
  // plus a closed built-in skills folder inside an open agent folder: a closed agent home still stops the work by name.
  // A yes cannot be taken back twice, so the line says what refreshes a pack's part instead.
  const besideLost = <T extends { effects: string[] },>(run: () => T): T => {
    const homes = registry().homes;
    const allAgents = foldersToLeaveOut(options.home, homes);
    return leavingClosed(run, named,
      (once) => `it changed nothing there and kept its record of what it wrote there. ${once}, switch again or, for a pack's hook or tool server, switch its profile off and on.`,
      undefined, {
        agents: allAgents.filter((folder) => folder.record || folder.emptied || folder.missing),
        subagents: [],
        skills: closedSkillFolders(homes, allAgents),
        geminiCliFiles: [],
      });
  };
  // The folders are named in the change's own report. A change without one wrote no agent's files.
  const changingProfile = <T extends { report: ApplyReport | null },>(run: () => T, outcome = nextSwitch): T =>
    leavingClosed(run, (result, lines) => (result.report ? { ...result, report: named(result.report, lines) } : result), outcome);
  // Only a pure profile switch may skip an unreadable Gemini CLI marker. A set that edits the library still
  // needs to check the file, even while it leaves out an unrelated agent's closed folder.
  const foldersForSet = (set: ChangeSet, home = options.home) => {
    const closed = closedFolders(undefined, false, home);
    const onlySwitches = set.operations.every((op) => op.op === "switch" && op.id.startsWith("profile:"));
    return onlySwitches ? closed : { ...closed, geminiCliFiles: [] };
  };
  const shownChecks = createShownChecks();
  const checkSet = (set: ChangeSet): Checked => {
    refreshAgents();
    const check = () => checkChangeSet(set, loadPlugins(options.home).plugins, pluginLibrary(), shownChecks);
    return leavingClosed(check, (checked, lines) => ({ ...checked, note: [checked.note, ...lines].filter(Boolean).join("\n") }),
      (once) => `this changes nothing there and keeps its record of what it wrote there. ${once}, switch again.`,
      undefined, foldersForSet(set),
      "this changes nothing for Gemini CLI.");
  };
  // Bind locked writes to the physical library that holds .write-lock and refuse any redirect before the callback runs.
  const lockedDestination = () => {
    const destination = publicationHome(options.home, lockedWriteHome());
    destination.check();
    return destination;
  };
  const applySet = (set: ChangeSet, digest?: string, watch = (run: () => Applied) => run(), destination = lockedDestination()): Applied => {
    const apply = () => applyChangeSet(options.home, pluginHost(destination), set, pluginLibrary(undefined, undefined, destination), digest, shownChecks, undefined, destination);
    try { return watch(() => leavingClosed(apply, named, undefined, undefined, foldersForSet(set, destination.base))); }
    finally { refreshAgents(destination.base); }
  };
  const undoSet = (id?: string, destination = lockedDestination()) => {
    try { return switching(() => undoNewest(options.home, pluginHost(destination), id, destination), nextSwitch); }
    finally { refreshAgents(destination.base); }
  };
  // A switch asked for only inside a folder left out has nothing else to go on with.
  const closedRoot = (packId: string) => {
    const root = options.homes.skillRoots.find((item) => `installed:${item.id}` === packId);
    return root && leftOutAt(root.path);
  };
  const assertOpen = (packId: string) => {
    const folder = closedRoot(packId);
    if (folder) throw new PackdeckError(`${couldNotOpen(folder)}, so it cannot switch the skills in it`, closedFolderCliCode(folder));
  };
  const leftOutFolders = () => {
    const agents = foldersToLeaveOut(options.home, options.homes);
    return [...agents, ...closedSkillFolders(options.homes, agents)].filter((folder) => isLeftOut(folder.path));
  };
  const unseen = () => leftOutFolders().map((folder) => `; ${couldNotOpen(folder)}`).join("");
  const unseenCode = (fallback: CliErrorCode): CliErrorCode => {
    const folders = leftOutFolders();
    return folders.length ? combineCliErrorCodes(folders.map(closedFolderCliCode)) : fallback;
  };
  const notFound = (harness: HarnessId) => {
    const spec = HARNESSES.find((item) => item.id === harness);
    const display = spec?.display ?? harness;
    const home = spec?.settings && options.homes[spec.settings.home];
    const folder = [...(home ? [home] : []), ...options.homes.skillRoots.filter((root) => spec?.own.includes(root.id)).map((root) => root.path)].map(leftOutAt).find(Boolean);
    if (folder) return new PackdeckError(`${couldNotOpen(folder)}, so it does not switch skills for ${display}`, closedFolderCliCode(folder));
    return new PackdeckError(`Packdeck found no ${display} folder on this computer, so it does not switch skills for ${display}`, "REFUSED");
  };
  const switchedOffInPlugins = (harness: HarnessId) => new PackdeckError(`agent:${harness} is switched off in Plugins`, "REFUSED");
  // Said before any skill is looked for: a mistyped agent reads no skill, so the refusal would blame the skill's name.
  const assertSwitchesFor = (harness: HarnessId) => {
    const missing = absentAgents(options.homes);
    const known = registry().specs.filter((spec) => spec.reads.length).map((spec) => spec.id);
    // Skills in a folder the person added are listed for "custom", which the registry leaves out as it is no agent.
    if (harness !== "custom" && !known.includes(harness)) {
      const usable = known.filter((id) => !missing.has(id) && !options.homes.inactiveAgents?.includes(id));
      throw new PackdeckError(`no agent Packdeck can switch skills for is called ${harness}; agents here: ${usable.join(", ") || "none"}`, "INVALID_USAGE");
    }
    if (options.homes.inactiveAgents?.includes(harness)) throw switchedOffInPlugins(harness);
    if (missing.has(harness)) throw notFound(harness);
  };
  const noReader = (name: string) => new PackdeckError(`no agent Packdeck found on this computer reads ${name}, so there is nothing to switch${unseen()}`, unseenCode("REFUSED"));
  // Why a skill's own folder stays in place, when what stops one of these agents' switch is a linked folder it lies in, a
  // closed folder inside it or a link in it that leads to another skill.
  const heldBy = (item: InstalledSkillView, states = item.states) => {
    const detail = linkedParentDetail(item) ?? unopenedInsideDetail(item) ?? linkedInsideDetail(item);
    return detail && states.some((state) => !state.canToggle && state.detail === detail) ? detail : undefined;
  };
  // A system skill's folder never moves, so an agent that switches skills by moving folders always loads it, though its
  // state there is read-only.
  const isAsAsked = (item: InstalledSkillView, state: HarnessSkillState, enabled: boolean) => enabled
    ? state.status === "on" || state.status === "custom-external" || (state.status === "read-only" && item.system && !item.unreadable && !skillRootMeta(item).configHarnesses.includes(state.harness))
    : state.status === "off-packdeck" || state.status === "off-external" || state.status === "quarantined";
  const refusal = (state: HarnessSkillState | undefined, reason: string, unreadable = false) =>
    unreadable ? new PackdeckError(reason, "RUNTIME_ERROR")
      : state?.offAnyway ? new LinkedSkillKept(`${reason}. ${state.offAnyway}`) : new PackdeckError(reason, "REFUSED");
  const notSwitched = (name: string, states: HarnessSkillState[]) => {
    const lines: string[] = [];
    for (const detail of new Set(states.map((state) => state.detail))) {
      const agents = new Set(states.filter((state) => state.detail === detail).map((state) => registry().specs.find((spec) => spec.id === state.harness)?.display ?? state.harness));
      lines.push(`${name} was not switched for ${nameList.format(agents)}: ${(detail ?? "read-only").replace(/\.$/, "")}.`);
    }
    return lines;
  };
  // Quarantined skills mask external config locks (such as Grok's ignore list) until the folder is put back.
  const restoredLeft = (restored: InstalledSkillView[]) => {
    if (!restored.length) return [];
    const keys = new Set(restored.map((item) => item.key));
    const fresh = loadPacks(options.home).filter((pack) => pack.id.startsWith("installed:")).flatMap((pack) => pack.skills);
    const byName = new Map<string, HarnessSkillState[]>();
    for (const item of buildInstalledInventory(options.homes, options.home, fresh, absentAgents(options.homes))) {
      if (!keys.has(item.key)) continue;
      const states = item.states.filter((state) => !isAsAsked(item, state, true));
      if (states.length) byName.set(item.name, [...(byName.get(item.name) ?? []), ...states]);
    }
    return [...byName].flatMap(([name, states]) => notSwitched(name, states));
  };
  const refuseNotSwitched = (name: string, states: HarnessSkillState[], unreadable = false) => {
    const reason = notSwitched(name, states).map((line) => line.replace(/\.$/, "")).join("; ");
    if (unreadable) return new PackdeckError(reason, "RUNTIME_ERROR");
    const warnings = [...new Set(states.flatMap((state) => state.offAnyway ? [state.offAnyway] : []))];
    return warnings.length ? new LinkedSkillKept(`${reason}. ${warnings.join(" ")}`) : new PackdeckError(reason, "REFUSED");
  };
  // Filter to states not yet as asked: offAnyway only sits on an "on" state, so switching on never wraps the refusal in
  // LinkedSkillKept or blames an already-on link when another agent keeps the skill off.
  const readOnly = (item: InstalledSkillView, enabled: boolean) => {
    const left = item.states.filter((state) => !isAsAsked(item, state, enabled));
    if (left.length) return refuseNotSwitched(item.name, left, Boolean(item.unreadable));
    return refusal(item.states.find((state) => state.offAnyway), heldBy(item) ?? item.states[0]?.detail ?? `${item.name} is read-only`, Boolean(item.unreadable));
  };
  // anyway says that the person asked for this switch knowing what offAnyway says. No switch of a whole pack or of
  // every skill passes it.
  const switchable = (state: HarnessSkillState, enabled: boolean, anyway = false) => state.canToggle || (anyway && !enabled && Boolean(state.offAnyway));
  // One line for each skill a switch of several leaves out because its file could not be read, or leaves on for an agent
  // because its folder lies in a linked one, holds one that could not be opened or links to another skill.
  const leftOut = (asked: Array<{ item: InstalledSkillView; states?: HarnessSkillState[] }>, enabled: boolean) => [...new Set(asked.flatMap(({ item, states }) => {
    const detail = item.unreadable ? unreadableDetail(item) : enabled ? undefined : heldBy(item, states);
    return detail ? [`${detail}.`] : [];
  }))];
  const nameList = new Intl.ListFormat("en-GB");
  const noSkill = (name: string, pack?: string, at?: string) => `no skill ${name}${pack ? ` in ${pack}` : ""}${at ? ` at ${at}` : ""}`;
  type NamedSwitch = { names: string[]; pack?: string; path?: string; harness?: HarnessId | "all"; enabled: boolean };
  const oneAgent = (input: NamedSwitch) => input.harness === "all" ? undefined : input.harness;
  const namedItems = (inventory: InstalledSkillView[], input: NamedSwitch) => {
    if (!input.names.length || input.names.includes("")) throw new PackdeckError("skill needs a name", "INVALID_USAGE");
    const agent = oneAgent(input);
    if (agent) assertSwitchesFor(agent);
    if (input.pack) assertOpen(input.pack);
    return inventory.filter((item) =>
      input.names.includes(item.name) && (!input.pack || item.packId === input.pack) && (!input.path || item.relativePath === input.path));
  };
  // A name that would not be switched as asked stops the whole switch before anything changes: whoever reads the exit
  // status takes every name as switched, and a word left over, such as the codex in tidy codex, can mean the switch was
  // meant for one agent and not for all. ops are the switches about to be made, so what they leave out is what stays as
  // it was. Where no agent is named and some can switch a skill, those are switched; the lines returned name the others.
  const checkNamed = (items: InstalledSkillView[], input: NamedSwitch, ops: Array<{ packId: string; relativePath: string; harness?: HarnessId }>) => {
    const agent = oneAgent(input);
    // A closed folder explains nothing about an agent that never reads it.
    const read = items.filter((item) => !agent || item.harnesses.includes(agent));
    // Names that pick out only skills in closed folders leave nothing to go on with, as one such skill does.
    if (input.names.every((name) => read.some((item) => item.name === name)) && read.every((item) => closedRoot(item.packId))) assertOpen(read[0].packId);
    const library = loadPacks(options.home).filter((pack) => !pack.id.startsWith("installed:") && (!input.pack || pack.id === input.pack)).flatMap((pack) => pack.skills);
    const lines: string[] = [];
    const warnings: string[] = [];
    const codes: CliErrorCode[] = [];
    let unmatched = false;
    const reasons = [...new Set(input.names)].flatMap((name) => {
      const inLibrary = library.filter((skill) => skill.name === name);
      const alsoIn = new Set(inLibrary.filter((skill) => (!agent || skillRootMeta(skill).harnesses.includes(agent)) && (!input.path || skill.relativePath === input.path)).map((skill) => skill.packId));
      const listed = items.filter((item) => item.name === name);
      const copies = listed.filter((item) => !closedRoot(item.packId));
      // The closed folder each copy is in, undefined for one in an open folder.
      const folders = read.filter((item) => item.name === name).map((item) => closedRoot(item.packId));
      // Packdeck moved this one out of a folder that is closed now: it is off already and cannot be put back until that folder opens.
      const folder = !alsoIn.size && folders.every(Boolean) && folders[0];
      if (folder) {
        if (!input.enabled) return [];
        codes.push(closedFolderCliCode(folder));
        return `${name} cannot be switched${agent ? ` for ${agent}` : ""}: ${couldNotOpen(folder)}`;
      }
      const asked = copies.flatMap((item) => item.states.filter((state) => !agent || state.harness === agent).map((state) => ({ item, state })));
      // A folder Packdeck moved can be put back even when no agent found here reads it.
      if (!asked.length && (agent || !input.enabled || !copies.some((item) => item.quarantined))) {
        unmatched = true;
        if (listed.length && !folders.length) {
          codes.push("REFUSED");
          return `${name} is not loaded by ${agent}`;
        }
        if (copies.length && !agent) {
          codes.push("REFUSED");
          return `no agent Packdeck found on this computer reads ${name}`;
        }
        if (inLibrary.length) {
          codes.push("REFUSED");
          return `${name} is a library skill, switched only by itself and without --harness all`;
        }
        codes.push("NOT_FOUND");
        return noSkill(name, input.pack, input.path);
      }
      const left = asked.filter(({ item, state }) => !isAsAsked(item, state, input.enabled)
        && !ops.some((op) => op.packId === item.packId && op.relativePath === item.relativePath && (!op.harness || op.harness === state.harness)));
      if (left.some(({ item, state }) => item.system && state.canToggle)) {
        codes.push("REFUSED");
        return `${name} is a system skill, switched off only by itself or with --harness`;
      }
      const stops: string[] = [];
      if (left.length && (agent || left.length === asked.length)) {
        const hasUnreadable = left.some(({ item }) => Boolean(item.unreadable));
        if (!agent && !alsoIn.size && input.names.length === 1) {
          throw refuseNotSwitched(name, left.map(({ state }) => state), hasUnreadable);
        }
        if (left.every(({ state }) => state.offAnyway)) warnings.push([...new Set(left.map(({ state }) => state.offAnyway))].join(" "));
        codes.push(hasUnreadable ? "RUNTIME_ERROR" : "REFUSED");
        stops.push(`${name} cannot be switched${agent ? ` for ${agent}` : ""}: ${left[0].state.detail}`);
      }
      if (alsoIn.size) {
        const installed = [...new Set(copies.map((item) => item.packId))].join(" or ");
        codes.push("REFUSED");
        stops.push(`${name} is also a library skill in ${[...alsoIn].join(" and ")}, switched only by itself and without --harness all (add --pack ${installed} for the installed copy alone)`);
      }
      if (stops.length) return stops;
      lines.push(...notSwitched(name, left.map(({ state }) => state)));
      return [];
    });
    const unseenText = unmatched ? unseen() : "";
    if (unseenText) codes.push(unseenCode("RUNTIME_ERROR"));
    const refused = nothingSwitched(reasons, unseenText);
    // Only when --anyway would let the whole switch through is it offered, with what it does to each of these skills. Any
    // other reason, such as a library copy of the same skill, makes reasons the longer list.
    if (reasons.length && warnings.length === reasons.length) throw new LinkedSkillKept(`${refused}. ${warnings.join(" ")}`);
    if (reasons.length) throw new PackdeckError(refused, combineCliErrorCodes(codes));
    return lines;
  };
  // The skill folders in the plugin of each profile that is on, by the agent that loads them from there: Claude Code and
  // Codex take theirs from Packdeck's own copy, and Grok Build terminal has one in its own folder. A folder that cannot be
  // read holds none, as a switch must not stop for it here. Two skills can have one folder there, as lint:sql and lint-sql
  // do, and the first that is on gets it. Its text says which it holds, or has no name when that skill has its own folder's.
  // Only when it can still be several are all its files read, to tell whether it holds the same one.
  const inPlugins = (skills: SkillRecord[], missing: ReadonlySet<HarnessId>) => loadProfiles(options.home).filter(({ on }) => on).flatMap(({ name, members }) => {
    const slug = pluginSlug(name), own = path.join(options.home, "generated", "marketplace", "plugins", slug);
    const held = skills.filter(({ packId }) => members.some((member) => member.packId === packId));
    const look = (directory: string, folder: string) => {
      let name: string | null = null, files = "";
      try { name = frontmatter(readHead(path.join(directory, "SKILL.md"), SKILL_MD_BYTES), "name"); } catch {}
      const sharing = held.filter((skill) => skillLinkName(skill.name) === folder);
      const unnamed = sharing.filter((skill) => [skill.directory, skill.relativePath ?? ""].some((place) => path.basename(place) === skill.name));
      const those = name ? sharing.filter((skill) => skill.name === name) : unnamed.length > 0 ? unnamed : sharing;
      if (those.length > 1) try { files = digestWithModes(directory); } catch {}
      return { folder, names: those.length > 0 ? [...new Set(those.map((skill) => skill.name))] : [name ?? folder], files };
    };
    // Claude Code and Codex share a folder of Packdeck's own copy, which is looked at once.
    const seen = new Map<string, ReturnType<typeof look>>();
    const holds = (directory: string, folder: string) => {
      const found = seen.get(directory) ?? look(directory, folder);
      seen.set(directory, found);
      return found;
    };
    const copies: Array<[HarnessId, string]> = [["claude", own], ["codex", own], ["grok", path.join(options.homes.grok, "plugins", slug)]];
    return copies.filter(([harness]) => !missing.has(harness)).flatMap(([harness, copy]) => ["skills", `${harness}-skills`].flatMap((root) => {
      let folders: string[] = [];
      try { folders = fs.readdirSync(path.join(copy, root)); } catch {}
      return folders.filter((folder) => fs.existsSync(path.join(copy, root, folder, "SKILL.md"))).map((folder) => ({ slug, harness, ...holds(path.join(copy, root, folder), folder) }));
    }));
  });
  // Which agents load each of these skills and what Packdeck's own records say of it, as the files are now. The skill is
  // looked for in its agent's folder and in each agent's settings without asking the record of a move: when an undo fails,
  // that record can say the opposite of where the folder is.
  const standing = (skills: SkillRecord[], missing: ReadonlySet<HarnessId>) => {
    const { switches } = readSwitches(options.home), moved = loadQuarantine(options.home);
    const placed = skills.map((skill) => {
      const root = skill.packId.startsWith("installed:") && options.homes.skillRoots.find(({ id }) => id === skillRootMeta(skill).rootId);
      return root ? { ...skill, directory: path.join(root.path, skill.relativePath ?? path.basename(skill.directory)) } : skill;
    });
    return buildInstalledInventory(options.homes, options.home, placed, missing, undefined, undefined, []).map(({ packId, name, directory, relativePath, states }) => {
      const readers = fs.existsSync(path.join(directory, "SKILL.md")) ? states.filter(({ status }) => !status.startsWith("off-")) : [];
      const saved = packId.startsWith("installed:") ? [] : switches.filter((item) => item.packId === packId && item.name === name);
      return {
        name, quarantined: moved.some((entry) => entry.packId === packId && entry.relativePath === relativePath),
        saved: saved.map(({ harness, enabled }) => ({ harness, enabled })), readers: readers.map(({ harness }) => harness),
      };
    });
  };
  // The selection and the move share the first lookup. Later inventory checks can veto a switch,
  // but cannot substitute a new folder for the one the switch selected.
  const switchLookup = () => {
    const routes = switchRoutes();
    const skills = scanInstalled(options.homes, options.home, { observeDirectory: routes.observe });
    const missing = absentAgents(options.homes);
    return { routes, skills, inventory: () => buildInstalledInventory(options.homes, options.home, skills, missing) };
  };
  const windowFor = (name: string, agent: TerminalHarnessId, cwd: string, write: boolean): ProfileWindow => {
    if (!isWindowAgent(agent)) throw new PackdeckError("Packdeck can open a profile in Claude Code or Codex only.", "INVALID_USAGE");
    const profile = loadProfiles(options.home).find((item) => item.name === name);
    if (!profile) throw new PackdeckError(`no profile ${name}`, "NOT_FOUND");
    assertCanTurnOn(options.home, profile);
    const { agents, subagents, skills, geminiCliFiles } = closedFolders(options.homes);
    const own = agents.find((folder) => insideClosed([folder], options.homes[agent]));
    // Answered rather than thrown, so the dialog keeps its choice of agent when only this one's folder is left out.
    if (own) {
      const blocked = `${couldNotOpen(own)}, so it opened no window there.${own.emptied ? " Once its files are back, open it again. If you emptied it yourself, put any file in it first." : ""}`;
      return markBlockedCode({ profile: name, agent, argv: [], env: [], outside: [], blocked, notices: [] }, closedFolderCliCode(own));
    }
    // Beside another agent's folder it goes on as a switch does: the plugin both load keeps what was found there before.
    const opened = leavingOut([...agents, ...subagents, ...skills, ...geminiCliFiles], () => profileWindow(options.home, options, { name, agent, cwd, write }));
    const skippedSkills = skills.map((folder) => `${couldNotOpen(folder)}, so Packdeck could not switch off personal skills there.`);
    return skippedSkills.length ? { ...opened, notices: [...opened.notices, ...skippedSkills] } : opened;
  };
  const resolveTerminalLaunchTarget = (
    target: TerminalTestTarget,
  ): {
    targetInfo: TerminalTestTargetInfo;
    inactiveHintForHarness: (harnessId: TerminalHarnessId) => string | null;
    profileCommand?: (harness: TerminalHarnessId, cwd: string) => ProfileWindow;
  } => {
    if (!target || (target.kind !== "skill" && target.kind !== "agent" && target.kind !== "profile")) {
      throw new PackdeckError("terminal launch target must be a skill, an agent or a profile", "INVALID_USAGE");
    }
    if (target.kind === "profile") {
      const profile = loadProfiles(options.home).find((item) => item.name === target.name);
      if (!profile) throw new PackdeckError(`no profile ${target.name}`, "NOT_FOUND");
      return {
        targetInfo: { kind: "profile", id: profile.name, name: profile.name, harnesses: [...PROFILE_TERMINAL_HARNESS_IDS] },
        inactiveHintForHarness: () => null,
        profileCommand: (harness, cwd) => windowFor(profile.name, harness, cwd, false),
      };
    }
    if (target.kind === "agent") {
      if (typeof target.id !== "string" || !target.id.trim()) {
        throw new PackdeckError("agent target needs an agent id");
      }
      const found = scanAgents(options.homes, options.home).find((item) => item.id === target.id);
      if (!found) throw new PackdeckError(`no agent found: ${target.id}`, "NOT_FOUND");
      const activeProfiles = found.sourceKind === "library" ? loadProfiles(options.home).filter((p) => p.on) : [];
      return {
        targetInfo: {
          kind: "agent",
          id: found.id,
          name: found.name,
          packId: found.packId,
          relativePath: found.relativePath,
          agentKind: found.agentKind,
          ...(found.description ? { description: found.description } : {}),
          harnesses: found.harnesses,
        },
        inactiveHintForHarness: (harnessId) => {
          const label = getTerminalHarnessSpec(harnessId).label;
          if (found.quarantined) return "This agent is currently quarantined; re-enable it so the CLI can load it.";
          if (found.sourceKind === "library") {
            const inActive = activeProfiles.some((p) =>
              p.members.some(
                (m) =>
                  (isWholePackMember(m) && m.packId === found.packId) ||
                  (m.kind === "agent" && (m.memberId === found.id || (m.packId === found.packId && m.memberName === found.name))),
              ),
            );
            if (!inActive) {
              return `This library agent is not in an active profile; turn on a profile holding it so ${label} can load it.`;
            }
            return null;
          }
          const st = found.states.find((item) => item.harness === harnessId);
          if (
            st &&
            st.status !== "on" &&
            st.status !== "read-only" &&
            st.status !== "enforced" &&
            st.status !== "allowed" &&
            st.status !== "still-active"
          ) {
            return `This agent is currently off for ${label}; switch it on so the CLI can load it.`;
          }
          if (found.sourceKind === "installed" && !found.harnesses.includes(harnessId)) {
            return `This agent is installed under ${found.harnesses.join(", ")}, not ${label}.`;
          }
          return null;
        },
      };
    }

    if (typeof target.packId !== "string" || !target.packId.trim() || typeof target.name !== "string" || !target.name.trim()) {
      throw new PackdeckError("skill target needs a packId and skill name", "INVALID_USAGE");
    }
    const unopened: ClosedFolder[] = [];
    const installedMatch = engine.installed(undefined, (folder, error) => {
      if (!unopened.some((item) => item.path === folder)) unopened.push({ path: folder, error });
    }).find(
      (item) =>
        item.packId === target.packId &&
        item.name === target.name &&
        (!target.relativePath || item.relativePath === target.relativePath),
    );
    if (installedMatch) {
      return {
        targetInfo: {
          kind: "skill",
          id: installedMatch.key,
          name: installedMatch.name,
          packId: installedMatch.packId,
          relativePath: installedMatch.relativePath,
          harnesses: installedMatch.harnesses,
        },
        inactiveHintForHarness: (harnessId) => {
          const label = getTerminalHarnessSpec(harnessId).label;
          if (installedMatch.quarantined) return "This skill is currently quarantined; re-enable it so the CLI can load it.";
          if (installedMatch.unreadable) return `${unreadableDetail(installedMatch)}.`;
          const st = installedMatch.states.find((item) => item.harness === harnessId);
          if (st && st.status !== "on" && st.status !== "custom-external") {
            return `This skill is currently off for ${label}; switch it on so the CLI can load it.`;
          }
          if (!installedMatch.harnesses.includes(harnessId)) {
            return `This skill is installed under ${installedMatch.harnesses.join(", ")}, not ${label}.`;
          }
          return null;
        },
      };
    }

    const closedAgents = closedAgentFolders(options.homes);
    const unseen = [...closedAgents, ...unopened.filter((folder) => !insideClosed(closedAgents, folder.path))]
      .map((folder) => `; ${couldNotOpen(folder)}`).join("");
    if (target.packId.startsWith("installed:")) {
      throw new PackdeckError(`no skill found: ${target.name} in ${target.packId}${unseen}`);
    }
    const pack = loadPacks(options.home).find((item) => item.id === target.packId);
    const skill = pack?.skills.find(
      (item) =>
        item.name === target.name &&
        (!target.relativePath || item.relativePath === target.relativePath) &&
        (!target.studioKey || item.studioKey === target.studioKey),
    );
    if (!pack || !skill) {
      throw new PackdeckError(`no skill found: ${target.name} in ${target.packId}${unseen}`, "NOT_FOUND");
    }
    const skillHarnesses = skillRootMeta({
      packId: pack.id,
      ...(skill.relativePath ? { relativePath: skill.relativePath } : {}),
      ...(skill.harnesses?.length ? { harnesses: skill.harnesses } : {}),
    }).harnesses;
    const activeProfiles = loadProfiles(options.home).filter((p) => p.on);
    const switches = loadSwitches(options.home);
    return {
      targetInfo: {
        kind: "skill",
        id: `${pack.id}:${skill.relativePath ?? skill.name}`,
        name: skill.name,
        packId: pack.id,
        ...(skill.relativePath ? { relativePath: skill.relativePath } : {}),
        harnesses: skillHarnesses,
      },
      inactiveHintForHarness: (harnessId) => {
        const label = getTerminalHarnessSpec(harnessId).label;
        const switchedOff = switches.some(
          (sw) =>
            sw.packId === pack.id &&
            sw.name === skill.name &&
            sw.enabled === false &&
            (!sw.harness || sw.harness === harnessId) &&
            (!sw.relativePath || sw.relativePath === skill.relativePath),
        );
        if (switchedOff) return `This skill is switched off for ${label}; turn it on so the CLI can load it.`;
        const inActive = activeProfiles.some((p) =>
          p.members.some((m) => isSkillMember(m) && m.packId === pack.id && (!m.skillName || m.skillName === skill.name)),
        );
        if (!inActive) {
          return `This library skill is not in an active profile; turn on a profile holding it so ${label} can load it.`;
        }
        return null;
      },
    };
  };
  const engine = {
    codePlugins: () => code.list(),
    agentToolsStatus: (packs?: PackRecord[]) => builtinPackStatus(options.home, PACKDECK_TOOLS_ID, packs),
    add(source: string, skillFolders: string[] = []): PackRecord & { ignoredLinkPart?: string } {
      if (isBuiltinSource(source)) {
        if (skillFolders.length > 0) throw new PackdeckError("a built-in pack is added whole; it takes no --skills", "INVALID_USAGE");
        return addBuiltinPack(options.home, source);
      }
      const parsed = parseSource(source);
      assertOn(`link-source:${parsed.local === null ? "github" : "folder"}`, "Links from this kind of source");
      checkImportSlot(options.home, parsed.id, reservedRoots, "locked");
      // Once classified as remote, stripping an ignored # fragment must not re-match a local folder of the bare name.
      const sourceOptions = parsed.local === null ? { remoteOnly: true } : undefined;
      const { source: chosen, ignoredLinkPart } = sourceOptions
        ? sourceWithVersion(options.home, source, sourceOptions)
        : { source, ignoredLinkPart: undefined };
      const pack = addPackAtomic(options.home, chosen, skillFolders, sourceOptions, options.homes);
      return ignoredLinkPart === undefined ? pack : { ...pack, ignoredLinkPart };
    },
    stageMix(name: string, profiles: string[]) {
      return shownDraft(stageMix(options.home, options.homes.skillRoots, name, profiles));
    },
    // The source a parser plugin names for a link, shown before anything is fetched.
    async sourceChoice(link: string, parser: string, signal?: AbortSignal) {
      return (await parsedSource(link, parser, signal)).shown;
    },
    // With code, the link goes to that parser and only the source shown for destination is fetched.
    stageImport(source: string, started?: (id: string) => void, entry?: string, code?: { parser: string; destination: string; signal?: AbortSignal }) {
      if (code) {
        if (entry !== undefined) throw new PackdeckError("--entry is only for marketplace links", "INVALID_USAGE");
        return stageParsed(source, code, started).then(shownDraft);
      }
      assertLinkSourceOn(source);
      return stageImport(options.home, source, started, { ...(entry === undefined ? {} : { entry }), ...(options.network ? { network: options.network } : {}) }).then(shownDraft);
    },
    stageFolder(source: string, started?: (id: string) => void) {
      assertOn("link-source:folder", "Local folders");
      return shownDraft(stageFolder(options.home, source, started));
    },
    stageBuild(text: string, agents: string[], kind: string, made: DraftMaker = {}) {
      const off = pluginEffects(options.home).off;
      // A value that is not a list reaches stageBuild unchanged, which refuses it.
      if (!Array.isArray(agents)) return stageBuild(options.home, text, agents, kind, made);
      const named = agents;
      const switchedOff = named.find((agent) => off.has(`agent:${agent}`));
      if (switchedOff !== undefined) throw new PackdeckError(`${switchedOff} is switched off in Plugins; switch agent:${switchedOff} on to build for it`, "REFUSED");
      // No agent named means every agent that is on.
      const chosen = named.length === 0 ? HARNESSES.filter((spec) => spec.profile !== "none" && !off.has(`agent:${spec.id}`)).map((spec) => spec.id) : named;
      if (named.length === 0 && chosen.length === 0) throw new PackdeckError("every agent is switched off in Plugins", "REFUSED");
      return stageBuild(options.home, text, chosen, kind, made);
    },
    // Resolve the exact catalog key without running the link-following installed scan.
    stageImprove(input: { pack: string; skill: string; studioKey?: string; relativePath?: string; mode: "improve" | "fork"; name?: string }) {
      const installed = input.pack.startsWith("installed:");
      if (installed && input.studioKey !== undefined) throw new PackdeckError("choose the installed skill again");
      const selected = installed ? undefined : findSkill(input.pack, input.skill, input.relativePath, input.studioKey);
      const key = selected?.studioKey ?? `${input.pack}:${input.relativePath ?? selected?.relativePath ?? input.skill}`;
      const found = catalog().forSharing(key);
      if (!found?.boundary) throw new PackdeckError("a copy must carry every file of the skill; choose a plain skill folder again");
      return stageImprove(options.home, { directory: found.directory, boundary: found.boundary, sourceRoot: found.sourceRoot, name: input.skill, pack: input.pack }, input.mode, input.name);
    },
    improveDiff(id: string, hash?: string) {
      return improveDiff(options.home, id, hash);
    },
    async organizerRequest(page = 0) {
      const pause = inventoryPause();
      const { skills, incompleteRoots } = await organizerSkills(pause);
      const request = seal(await organizerRequest(options.home, skills, page, incompleteRoots, pause, promptCopies()));
      // Only the exact shown selection is revalidated. Page numbers themselves are not a catalogue identity.
      organizerPreviews.set(organizerPreviewKey(page, request.snapshot, request.sha256), request);
      if (organizerPreviews.size > 32) organizerPreviews.delete(organizerPreviews.keys().next().value!);
      try {
        return { ...request, reply: retainedOrganizerReply(options.home, organizerPreviewKey(page, request.snapshot, request.sha256), request.ids) };
      } catch {
        return { ...request, reply: null, replyWarning: "Packdeck could not verify the saved reply for this batch. You can check a fresh reply." };
      }
    },
    async organizerCheck(raw: unknown, sha256: string, page: number, snapshot: string) {
      const review = await recheckOrganizer(page, snapshot, sha256, "read the new request and paste the reply to it");
      if (review.request.skills === 0) throw new PackdeckError("there are no skills to tag in this batch", "REFUSED");
      const reply = parseOrganizerReply(raw, review.request.ids);
      await keepOrganizer(review, reply);
      return reply;
    },
    organizerRouteUses: () => organizerRouteUses(options.home),
    // Sends the request that was shown for this sha256 and reads the reply; nothing is changed until the person
    // applies the tags they pick.
    async organizerSend(input: { agent: string; sha256: string; snapshot: string; page?: number; model?: string; signal?: AbortSignal; timeoutMs?: number; onStage?: (stage: SendStage) => void; onReply?: (text: string) => void }) {
      assertSendRoute(input.agent);
      const backend = runner().backend(input.agent);
      if (!/^[0-9a-f]{64}$/.test(input.sha256)) throw new PackdeckError("send needs the sha256 of the request that was shown", "INVALID_USAGE");
      const shown = async (signal = input.signal) => {
        const review = await recheckOrganizer(input.page ?? 0, input.snapshot, input.sha256, "read the new request and send it", signal);
        if (review.request.skills === 0) throw new PackdeckError("there are no skills to send; the offline audit is all this library has", "REFUSED");
        return review;
      };
      const { request } = await shown();
      const system = request.sendSystem ?? getPrompt("send");
      input.onStage?.("starting");
      const result = await backend.send({
        system: system.text, request: request.prompt.text, model: input.model, signal: input.signal, timeoutMs: input.timeoutMs,
        maxOutputBytes: REVIEW_REPLY_LIMITS.replyBytes,
        beforeCall: async (signal) => {
          const { confirm } = await shown(signal);
          assertSendRoute(input.agent);
          confirm();
          input.onStage?.("waiting");
        },
      });
      input.onReply?.(result.text);
      input.onStage?.("checking");
      // Refuse a changed selection before interpreting even a malformed reply.
      const review = await shown();
      const reply = parseOrganizerReply(result.text, request.ids);
      const send = { route: result.route, model: result.model, request: { prompt: { id: request.prompt.id, version: request.prompt.version }, sha256: input.sha256 }, replySha256: sha256(result.text), usage: result.usage, sentAt: Date.now() };
      const warning = await keepOrganizer(review, reply, { route: send.route, at: send.sentAt });
      return { reply, send, audit: request.audit, warning };
    },
    // Ask: a private conversation that remembers. The request is the conversation so far plus the new question, shown
    // whole; a Send or a pasted reply keeps the question and the answer together, and nothing in an answer runs.
    conversations: {
      list: () => withTranscripts((files) => listConversations(files)),
      routeUses: async () => !options.accountsHome || !fs.existsSync(path.join(options.accountsHome, "conversations"))
        ? [] : withTranscripts(conversationRouteUses),
      get: (id: string) => withTranscripts((files) => readConversation(files, id)),
      forget: (id: string) => forgetConversation(transcripts(), id),
      remove: (id: string) => deleteConversation(transcripts(), id),
    },
    converseRequest(input: ConverseInput, signal?: AbortSignal) {
      return withTranscripts((files) => requestFrom(files, input, signal), signal);
    },
    // A pasted answer is accepted only for the request that was shown, so the kept exchange is the one the person read.
    converseReply(input: ConverseInput & { sha256: string; reply: unknown }) {
      return withTranscripts(async (files) => {
        const request = await requestFrom(files, input);
        if (request.sha256 !== input.sha256) throw new AskRequestChanged("the conversation changed since the request was shown; read the new request and paste its reply");
        return keepExchange(files, input.conversation, input.text, parseConverseReply(input.reply, request.targets), { sha256: request.sha256, promptVersion: request.prompt.version });
      });
    },
    async converseSend(input: ConverseInput & { agent: string; sha256: string; model?: string; signal?: AbortSignal; timeoutMs?: number; onStage?: (stage: SendStage) => void }) {
      assertSendRoute(input.agent);
      const backend = runner().backend(input.agent);
      if (!/^[0-9a-f]{64}$/.test(input.sha256)) throw new PackdeckError("send needs the sha256 of the request that was shown", "INVALID_USAGE");
      const asShown = (request: Awaited<ReturnType<typeof requestFrom>>) => {
        if (request.sha256 !== input.sha256) throw new AskRequestChanged("the conversation changed since the request was shown; read the new request and send it");
        return request;
      };
      const shown = (signal = input.signal) => withTranscripts(async (files) => {
        const request = asShown(await requestFrom(files, input, signal));
        if (input.conversation === null) await requireConversationSpace(files, signal);
        return request;
      }, signal);
      const request = await shown();
      const system = request.sendSystem ?? getPrompt("send");
      input.onStage?.("starting");
      const result = await backend.send({
        system: system.text, request: request.prompt.text, model: input.model, signal: input.signal, timeoutMs: input.timeoutMs,
        maxOutputBytes: CONVERSATION_LIMITS.replyBytes,
        beforeCall: async (signal) => { await shown(signal); assertSendRoute(input.agent); input.onStage?.("waiting"); },
      });
      input.onStage?.("checking");
      // A malformed answer must not leave a stale request copyable.
      const conversation = await withTranscripts(async (files) => {
        const current = asShown(await requestFrom(files, input, input.signal));
        const answer = parseConverseReply(result.text, current.targets);
        return keepExchange(files, input.conversation, input.text, answer, { sha256: request.sha256, promptVersion: request.prompt.version, route: result.route }, input.signal);
      }, input.signal);
      return { conversation, route: result.route, model: result.model };
    },
    // Ask Packdeck: the same private conversations, with change-plan requests. A reply's change set is checked as the
    // plugin list checks any set, and nothing changes until the person presses Apply on the set they were shown.
    changePlanRequest(input: ChangePlanInput, signal?: AbortSignal) {
      return withTranscripts((files) => planRequestFrom(files, input, signal), signal);
    },
    async changePlanReply(input: ChangePlanInput & { sha256: string; reply: unknown }) {
      const raw = typeof input.reply === "string" ? input.reply : JSON.stringify(input.reply) ?? "";
      const asShown = async (files: ReturnType<typeof transcripts>) => {
        const request = await planRequestFrom(files, input);
        if (request.sha256 !== input.sha256) throw new AskRequestChanged("the conversation or the plugin list changed since the request was shown; read the new request and paste its reply");
        return request;
      };
      // The shown request is confirmed before a logo link in the reply is fetched, and again before the answer is kept;
      // the fetch itself runs outside the lock.
      const answer = await withLogos(await withTranscripts(async (files) => { await asShown(files); return parseChangePlanReply(raw); }));
      return withTranscripts(async (files) => {
        const request = await asShown(files);
        return keepPlanExchange(files, input.conversation, input.text, answer, raw, answer.set && checkPlan(answer.set), { sha256: request.sha256, promptVersion: request.prompt.version });
      });
    },
    async changePlanSend(input: ChangePlanInput & { agent: string; sha256: string; model?: string; signal?: AbortSignal; timeoutMs?: number; onStage?: (stage: SendStage) => void }) {
      assertSendRoute(input.agent);
      const backend = runner().backend(input.agent);
      if (!/^[0-9a-f]{64}$/.test(input.sha256)) throw new PackdeckError("send needs the sha256 of the request that was shown", "INVALID_USAGE");
      const asShown = (request: Awaited<ReturnType<typeof planRequestFrom>>) => {
        if (request.sha256 !== input.sha256) throw new AskRequestChanged("the conversation or the plugin list changed since the request was shown; read the new request and send it");
        return request;
      };
      const shown = (signal = input.signal) => withTranscripts(async (files) => {
        const request = asShown(await planRequestFrom(files, input, signal));
        if (input.conversation === null) await requireConversationSpace(files, signal);
        return request;
      }, signal);
      const request = await shown();
      const system = request.sendSystem ?? getPrompt("send");
      input.onStage?.("starting");
      // One call with no tools: the route only answers, and Packdeck acts on the person's press alone.
      const result = await backend.send({
        system: system.text, request: request.prompt.text, model: input.model, signal: input.signal, timeoutMs: input.timeoutMs,
        maxOutputBytes: CONVERSATION_LIMITS.replyBytes,
        beforeCall: async (signal) => { await shown(signal); assertSendRoute(input.agent); input.onStage?.("waiting"); },
      });
      input.onStage?.("checking");
      await shown();
      const answer = await withLogos(parseChangePlanReply(result.text), input.signal);
      const conversation = await withTranscripts(async (files) => {
        const current = asShown(await planRequestFrom(files, input, input.signal));
        return keepPlanExchange(files, input.conversation, input.text, answer, result.text, answer.set && checkPlan(answer.set), { sha256: current.sha256, promptVersion: current.prompt.version, route: result.route }, input.signal);
      }, input.signal);
      return { conversation, route: result.route, model: result.model };
    },
    // The check as it reads now, for the change card; its digest is what Apply binds to.
    changePlanCheck: async (input: { conversation: string; message: number }) => checkPlan((await withTranscripts((files) => readPlan(files, input.conversation, input.message))).set),
    changePlanDecide(input: { conversation: string; message: number; decision: "apply" | "discard"; digest?: string }) {
      if (input.decision === "apply" && (typeof input.digest !== "string" || !/^[0-9a-f]{64}$/.test(input.digest))) throw new PackdeckError("Apply needs the digest of the check that was shown");
      return withTranscripts((files) => decidePlan(files, options.home, input, (set, watched) => locked(() => applySet(set, input.digest, watched))));
    },
    changePlanUndo(input: { conversation: string; message: number }) {
      return withTranscripts((files) => undoPlan(files, input, (history) => locked(() => undoSet(history))));
    },
    async converseSuggestion(input: Parameters<typeof decideSuggestion>[1]) {
      const check = (target: ConverseTarget) => {
        const current = checkedSwitch(target.key, target.name);
        if (target.harness !== "codex" || !current || current.id !== target.id) throw new PackdeckError("the suggested skill changed; ask about it again");
        return current;
      };
      const prepare = (target: ConverseTarget) => {
        const { skillMd } = check(target);
        if (!codexSkillAvailability(options)(skillMd)) throw new PackdeckError("the suggested skill is off or its Codex setting could not be checked");
        return () => withWriteLock(options.home, () => {
          const { skillMd, entry } = check(target);
          return switching(() => switchOffCodexSkill(options.home, options, skillMd, entry, () => { check(target); }));
        }, withLockWarning);
      };
      let result: Awaited<ReturnType<typeof decideSuggestion<ReturnType<typeof switchOffCodexSkill>>>> | undefined;
      try {
        return await withTranscripts(async (files) => result = await decideSuggestion(files, input, prepare));
      } catch (error) {
        if (!result) throw error;
        const warning = "Packdeck could not release the conversation lock after handling the choice.";
        return { ...result, warning: [result.warning, warning].filter(Boolean).join(" ") };
      }
    },
    // Adds the tags a person picked, each to a skill of the request they reviewed, in one write: a refused pick
    // leaves every tag as it was. A library that changed since the request was shown is refused.
    async organizerApply(picks: Array<{ key: string; add: string[] }>, sha256: string, page: number, snapshot: string) {
      if (!Array.isArray(picks) || picks.length === 0) throw new PackdeckError("pick at least one tag to add", "INVALID_USAGE");
      const next = "read the new request and check the reply again";
      const { request, confirm, settle } = await recheckOrganizer(page, snapshot, sha256, next);
      const reviewed = new Set(request.keys);
      const merged = new Map<string, string[]>();
      for (const pick of picks) {
        if (!pick || typeof pick.key !== "string" || pick.key.trim() !== pick.key || !reviewed.has(pick.key)) throw new PackdeckError("a picked skill is not in the request that was reviewed", "REFUSED");
        if (!Array.isArray(pick.add) || pick.add.some((tag) => typeof tag !== "string" || !new RegExp(`^[a-z0-9][a-z0-9-]{0,${ORGANIZER_LIMITS.tagChars - 1}}$`).test(tag))) throw new PackdeckError("tags are lowercase letters, digits and hyphens", "INVALID_USAGE");
        merged.set(pick.key, [...(merged.get(pick.key) ?? []), ...pick.add]);
      }
      return withWriteLockYielding(options.home, async () => {
        const current = loadTags(options.home);
        const before = JSON.stringify(current);
        for (const [key, add] of merged) {
          const updated = mergeTags(current[key] ?? [], add);
          if (updated.length - (current[key] ?? []).length > ORGANIZER_LIMITS.tagsPerSkill) throw new PackdeckError(`a skill takes at most ${ORGANIZER_LIMITS.tagsPerSkill} new tags in one Apply`, "REFUSED");
          current[key] = updated;
        }
        await saveTagsYielding(options.home, current, () => {
          if (JSON.stringify(loadTags(options.home)) !== before) throw organizerStale(next);
          confirm();
        }, settle);
        return { applied: merged.size, allTags: loadTags(options.home) };
      }, warnOnRelease);
    },
    // The desktop app's threads, kept beside the drafts until the person deletes them. A thread records the steps
    // taken on its draft, so its writes never throw: a full disk or a refused write loses that line of the record
    // but leaves the step's own result, and a started import still answers with its id.
    threads: {
      list: () => listDrafts(options.home),
      get: (id: string) => readThread(options.home, id),
      create: (id: string, kind: Parameters<typeof createThread>[2], title: string) => record(() => createThread(options.home, id, kind, title)),
      ensure: (id: string) => record(() => ensureThread(options.home, id)),
      add: (id: string, message: Parameters<typeof addMessage>[2]) => record(() => addMessage(options.home, id, message)),
      close: (id: string, how: Parameters<typeof closeThread>[2], text: string) => record(() => closeThread(options.home, id, how, text)),
      remove: (id: string) => deleteThread(options.home, id),
    },
    inspectDraft(id: string) {
      const kind = draftKind(options.home, id);
      const draft = kind === "build" ? inspectBuild(options.home, id) : kind === "import" ? inspectImport(options.home, id) : inspectMix(options.home, id);
      return shownDraft(draft);
    },
    // A build draft's request is its build prompt; fix, revise and review ask for files back or findings about them.
    // Every one is returned whole, so the person sees each byte before copying it.
    draftRequest(id: string, text?: string, ask: { fix?: boolean; revise?: boolean; review?: "security" | "compatibility" } = {}): unknown {
      const kind = draftKind(options.home, id);
      if (ask.fix && ask.review) throw new PackdeckError("ask for fixes or a review, not both", "INVALID_USAGE");
      if (ask.revise) {
        if (ask.fix || ask.review) throw new PackdeckError("a revise request asks for neither fixes nor a review", "INVALID_USAGE");
        if (kind !== "build") throw new PackdeckError("revise requests are for build drafts", "INVALID_USAGE");
        const request = reviseRequest(options.home, id, text ?? "");
        return { ...seal(request), revision: (engine.inspectDraft(id) as { preview?: { hash?: string } }).preview?.hash };
      }
      if (ask.review !== undefined && ask.review !== "security" && ask.review !== "compatibility") throw new PackdeckError("--review needs security or compatibility", "INVALID_USAGE");
      if ((ask.fix || ask.review) && text !== undefined) throw new PackdeckError("fix and review requests take no --text", "INVALID_USAGE");
      if (ask.review) return seal(reviewRequest(options.home, id, kind, ask.review));
      if (ask.fix) {
        if (kind !== "build") throw new PackdeckError("fix requests are for build drafts", "INVALID_USAGE");
        return seal(fixRequest(options.home, id));
      }
      if (kind === "build") {
        if (text !== undefined) throw new PackdeckError("a build draft keeps the text given when it was staged", "INVALID_USAGE");
        return seal(buildRequest(options.home, id));
      }
      if (text === undefined || text === "") throw new PackdeckError("request needs --text", "INVALID_USAGE");
      if (text.length > 4096) throw new PackdeckError("request is too long", "INVALID_USAGE");
      assertNoCredential(text, "the request");
      const draft = kind === "import" ? inspectImport(options.home, id) : inspectMix(options.home, id);
      if (!("choices" in draft)) throw new PackdeckError("import is still running", "REFUSED");
      const publicSource = draft.kind === "import" && "publicSource" in draft && draft.publicSource;
      const choices = draft.choices.map((choice) => {
        if ("name" in choice) return { code: choice.code, label: publicSource ? choice.name : `Skill ${choice.code}` };
        const { packId, skillName } = choice.member;
        const label = skillName ? `Single skill ${skillName} (${packId})` : `Whole pack ${packId}`;
        // Folder and skill names can contain line breaks, but the mix prompt reserves one line per code.
        return { code: choice.code, label: label.replace(/[\p{Cc}\u2028\u2029]/gu, " ") };
      });
      // The sha256 binds a Send to exactly this text: send renders it again and refuses any other.
      const prompt = draft.kind === "mix" ? renderPrompt("mix", { request: text, choices: choices.map((choice) => `${choice.code}: ${choice.label}`).join("\n") }, promptCopies()) : null;
      // A request built by finishRequest is screened there; this one is built here.
      if (prompt) assertNoCredential(prompt.text, "the request");
      const selection = { request: text, choices, response: { selection: ["selection codes"] } };
      return prompt ? seal({ ...selection, prompt, sha256: sha256(prompt.text) }) : selection;
    },
    check(id: string, review?: { kind: "security" | "compatibility"; reply: unknown }) {
      return shownDraft(checkDraft(id, review));
    },
    prompts(id?: string) {
      return id ? getPrompt(id, promptCopies()) : listPrompts(promptCopies());
    },
    // The digest covers only what the prompt shows; the local revision also catches changes to unseen files.
    // Compare both with the render made inside the lock that applies the reply.
    validateDraft(id: string, draft: unknown, made: Omit<DraftMaker, "reviewedRevise"> = {}, shown?: { request: unknown; revision?: unknown; text?: string }) {
      if (shown === undefined) return shownDraft(validateReply(id, draft, undefined, made));
      const now = engine.draftRequest(id, shown.text, { revise: true }) as DraftRequest;
      if (typeof shown.request !== "string" || typeof shown.revision !== "string" || now.sha256 !== shown.request || now.revision !== shown.revision) throw new PackdeckError("the skill changed since the request was shown; read the new request and paste the reply to it", "CONFLICT");
      return shownDraft(validateReply(id, draft, undefined, { ...made, reviewedRevise: { sha256: now.sha256, version: now.prompt.version } }));
    },
    confirmDraft(id: string, confirmation: PersonConfirmation = {}) {
      const kind = draftKind(options.home, id);
      if (kind === "build") return confirmBuild(options.home, id, confirmation);
      return kind === "import" ? confirmImport(options.home, id, reservedRoots, currentHomes()) : confirmMix(options.home, options.homes.skillRoots, id);
    },
    // The reader's view of a staged draft: its files as staged, read as text. Only a listed file is read, so a name
    // cannot reach outside the draft; links are never listed or followed.
    readDraft(id: string, file?: string): { files: string[]; text?: string } {
      const kind = draftKind(options.home, id);
      if (kind === "mix") throw new PackdeckError("a mix draft's skills are already in the library", "REFUSED");
      const staged = kind === "build" ? inspectBuild(options.home, id).preview : inspectImport(options.home, id);
      if (!staged || !("hash" in staged)) throw new PackdeckError(kind === "build" ? "check a reply first" : "import is still running", "REFUSED");
      const folder = staged.filesFolder ?? "files";
      if (folder !== "files" && !/^rev-[0-9a-f-]{36}$/.test(folder)) throw new PackdeckError("preview changed; check the reply again", "CONFLICT");
      const root = path.join(options.home, "drafts", id, folder);
      const files = listTree(root);
      if (file === undefined) return { files };
      if (!files.includes(file)) throw new PackdeckError(`no file ${file}`, "NOT_FOUND");
      return { files, text: readSkillFile(root, file) };
    },
    cancelDraft(id: string) {
      const kind = findDraftKind(options.home, id);
      if (kind === null) return { cancelled: true };
      if (kind === "build") return cancelBuild(options.home, id);
      return kind === "import" ? cancelImport(options.home, id) : cancelMix(options.home, id);
    },
    async routes(signal?: AbortSignal) {
      const off = pluginEffects(options.home).off;
      return (await runner().routes(signal)).map((route) => (off.has(`route:${route.route}`) ? { ...route, state: "off" as const, note: `Switched off in Plugins; switch route:${route.route} on to Send through it` } : route));
    },
    accounts() {
      return accountStore().list();
    },
    async disconnect(id: string) {
      return accountStore().remove(id);
    },
    connect(route: string, signIn: SignInOptions) {
      if (route === "antigravity") throw new PackdeckError("Packdeck does not sign in to Antigravity; run agy in a terminal and sign in there", "REFUSED");
      if (!isRoute(route)) throw new PackdeckError("account connect needs codex or grok", "INVALID_USAGE");
      const store = accountStore();
      store.check();
      const withEndpoints = { ...signIn, endpoints: signIn.endpoints ?? options.endpoints };
      return route === "codex" ? connectCodex(store, withEndpoints) : connectGrok(store, withEndpoints);
    },
    // What a code route chooses for this request. Running it makes no call anywhere; Send takes its destination.
    async routeChoice(id: string, input: { route: string; text?: string; fix?: boolean; review?: "security" | "compatibility"; signal?: AbortSignal }) {
      return (await routed(id, input)).shown;
    },
    // A Send replaces only the copy and paste: the text sent is the one packdeck request showed for this sha256 and
    // these request options, and the reply goes through the same validate or check step as a pasted reply. The
    // library lock is held only to read the request and to apply the reply, never across the call, so cancel can
    // remove the draft while it runs. A code route's choice takes the place of the agent and model, and its approval
    // is held again as the call starts and before the reply is applied.
    async send(id: string, input: { agent?: string; route?: string; destination?: string; sha256: string; revision?: string; text?: string; fix?: boolean; revise?: boolean; review?: "security" | "compatibility"; model?: string; signal?: AbortSignal; timeoutMs?: number; made?: DraftMaker; onStage?: (stage: SendStage) => void; onReply?: (text: string) => void; onText?: OnText; onCap?: (replyBytes: number) => void; onPermission?: AskPerson }) {
      if (!/^[0-9a-f]{64}$/.test(input.sha256)) throw new PackdeckError("--request needs the sha256 that packdeck request showed", "INVALID_USAGE");
      let chosen: Awaited<ReturnType<typeof routed>> | undefined;
      if (input.route !== undefined) {
        if (input.agent !== undefined || input.model !== undefined) throw new PackdeckError("a code route chooses the backend and model; leave out --agent and --model", "INVALID_USAGE");
        if (input.revise) throw new PackdeckError("a code route takes only build, fix, review and mix requests", "REFUSED");
        input.onStage?.("starting");
        chosen = await routed(id, { route: input.route, text: input.text, fix: input.fix, review: input.review, signal: input.signal }).catch((error) => {
          throw input.signal?.aborted ? new PackdeckError("Send cancelled") : error;
        });
      } else if (input.destination !== undefined) throw new PackdeckError("--destination goes with --route", "INVALID_USAGE");
      const agent = chosen?.shown.agent ?? input.agent ?? "";
      const routeOn = () => assertSendRoute(agent);
      routeOn();
      const backend = runner().backend(agent);
      const ask = { fix: input.fix, revise: input.revise, review: input.review };
      const shown = () => {
        const request = sendRequest(id, input.text, ask);
        if (request.sha256 !== input.sha256) throw new PackdeckError("the request differs from the one shown for that sha256; run packdeck request again with the same options, read it, and send its sha256", "CONFLICT");
        if (input.revise && request.revision !== input.revision) throw new PackdeckError("the skill changed since the request was shown; read the new request and send it", "CONFLICT");
        // The route chose for the request as it stood before the worker ran, so that one is the only one its choice covers.
        if (chosen && (chosen.shown.request !== request.sha256 || input.destination !== chosen.shown.destination)) throw new PackdeckError("the route's choice differs from the one shown; read it again and send the destination it shows now", "CONFLICT");
        return request;
      };
      // A draft that would refuse any reply is refused before any allowance is spent: when the Send starts and again
      // just before the call, after any wait for the sign-in. Making a build or import draft's request refuses it
      // once the draft expired or was cancelled, and a fix or review request also once the preview it was made from
      // changed; a mix is held to its library here.
      const fresh = () => {
        const request = shown();
        if (request.kind === "mix") assertMixCurrent(options.home, options.homes.skillRoots, id);
        return request;
      };
      const current = () => draftStep("make the request", fresh);
      const { kind, prompt, system, agentText } = current();
      // Antigravity runs as its own agent, so it takes no system prompt from Packdeck, only a text after the request.
      const added = agent === "antigravity" ? agentText : system;
      let purpose: SendPurpose | undefined;
      let build: BuildFolder | undefined;
      if (agent === "antigravity") {
        const draft = engine.inspectDraft(id) as { buildKind?: "skill" | "plugin"; improvedFrom?: unknown; preview?: { name: string; description: string } | null };
        purpose = { prompt: prompt.id, draft: kind, copied: draft.improvedFrom !== undefined };
        if (kind === "build" && draft.buildKind) build = { kind: draft.buildKind, ...(input.fix && draft.preview ? { fix: { name: draft.preview.name, description: draft.preview.description } } : {}) };
      }
      // A revise reply is held to the marked fix path on every route.
      const maker: DraftMaker = input.revise ? { ...input.made, marked: true } : input.made ?? {};
      // Each reply is held to its paste step's own size while it streams.
      const maxOutputBytes = input.review ? REVIEW_REPLY_LIMITS.replyBytes : kind === "build" ? FILES_REPLY_LIMITS.replyBytes : PASTED_DRAFT_BYTES;
      input.onCap?.(maxOutputBytes);
      const controller = new AbortController();
      const forward = () => controller.abort();
      input.signal?.addEventListener("abort", forward, { once: true });
      if (input.signal?.aborted) controller.abort();
      const watch = setInterval(() => { if (!draftFile(options.home, id)) controller.abort(); }, 200);
      let withdrawn = false;
      const unwatch = chosen?.run.watch(() => { withdrawn = true; controller.abort(); });
      // Every name counts: a stream may open as another model and finish naming none.
      const checkModel = chosen && ((name: string) => {
        // The provider's own name for it is left out: its words reach the thread's history.
        if (!answersAs(chosen.shown.model, name)) throw new PackdeckError(`another model answered, not the ${chosen.shown.model} the route chose. Nothing was applied.`);
      });
      let result;
      input.onStage?.("starting");
      try {
        result = await backend.send({ system: system.text, request: prompt.text, purpose, build, instruction: added.text, onPermission: input.onPermission, model: chosen?.shown.model ?? input.model, signal: controller.signal, timeoutMs: input.timeoutMs, maxOutputBytes, checkModel, onText: input.onText, beforeCall: () => {
          // Switched off while the Send waited for a sign-in still stops it before anything is spent.
          routeOn();
          current();
          input.onStage?.("waiting");
        }, ...(chosen ? { dispatch: <T,>(start: () => T) => whileApproved(chosen.run, () => { routeOn(); fresh(); }, start) } : {}) });
      } catch (error) {
        if (!(error instanceof StopNotConfirmed) && !draftFile(options.home, id)) throw new PackdeckError("Send cancelled: the draft was cancelled");
        if (!(error instanceof StopNotConfirmed) && withdrawn) throw new PackdeckError("Send stopped: the route plugin's approval changed. Nothing was applied.");
        throw error;
      } finally {
        clearInterval(watch);
        unwatch?.();
        input.signal?.removeEventListener("abort", forward);
      }
      const reply = result.text;
      checkModel?.(result.model);
      // A routed reply is handed on only once it may be applied, so a late one reaches no history.
      if (!chosen) input.onReply?.(reply);
      input.onStage?.("checking");
      const record = (): SendRecord => ({
        route: result.route,
        model: result.model,
        prompt: { id: agent === "antigravity" ? "send-agent" : "send", version: added.version, sha256: sha256(added.text) },
        request: { prompt: { id: prompt.id, version: prompt.version }, sha256: input.sha256 },
        replySha256: sha256(reply),
        usage: result.usage,
        sentAt: Date.now(),
      });
      // The request is shown again first, so a reply only lands on the draft as it stood when it was asked for.
      const applying = () => {
        if (!draftFile(options.home, id)) throw new PackdeckError("Send cancelled: the draft was cancelled");
        chosen?.run.verify();
        if (chosen) routeOn();
        shown();
        if (chosen) input.onReply?.(reply);
      };
      if (input.review) {
        const review = input.review;
        return draftStep("check the draft", () => {
          applying();
          const send = record();
          return shownDraft({ check: checkDraft(id, { kind: review, reply }, send), send });
        });
      }
      return draftStep("validate the reply", () => {
        applying();
        const send = record();
        return shownDraft({ draft: validateReply(id, reply, send, maker), send });
      });
    },
    list() {
      const packs = loadPacks(options.home).map((pack) => pack.origin === "installed" ? pack : { ...pack, skills: addressed(pack) });
      return { packs, skills: packs.flatMap((pack) => pack.skills) };
    },
    scan(unopened?: DiscoverOptions["unopened"]) {
      return scanInstalled(options.homes, options.home, { unopened });
    },
    createProfile(name: string): Profile {
      return createProfileAt(options.home, name);
    },
    renameProfile(name: string, nextName: string): Profile {
      const { profiles, version: beforeProfiles } = loadProfilesFile(options.home);
      const profile = profiles.find((item) => item.name === name);
      if (!profile) throw new PackdeckError(`no profile ${name}`, "NOT_FOUND");
      if (profile.on) throw new PackdeckError(`turn off ${name} before renaming it`, "REFUSED");
      const trimmed = validateProfileName(profiles, nextName, profile);
      const bindingPlan = prepareBindingProfileRename(options.home, name, trimmed);
      profile.name = trimmed;
      writeProfiles(options.home, profiles);
      if (bindingPlan.changed) {
        try {
          saveBindings(options.home, bindingPlan.next);
        } catch (error) {
          if (beforeProfiles !== null) atomicWrite(path.join(options.home, "profiles.json"), beforeProfiles);
          throw error;
        }
      }
      // Only now, so a refused rename leaves the kept names as they were.
      settleHeldNames(options.home, profiles, { from: name, to: trimmed });
      return profile;
    },
    duplicateProfile(name: string, nextName: string): Profile {
      const profiles = loadProfiles(options.home);
      const original = profiles.find((item) => item.name === name);
      if (!original) throw new PackdeckError(`no profile ${name}`, "NOT_FOUND");
      const trimmed = validateProfileName(profiles, nextName);
      const profile = { ...structuredClone(original), name: trimmed, on: false };
      profiles.push(profile);
      saveProfiles(options.home, profiles, undefined, { from: name, to: trimmed });
      return profile;
    },
    deleteProfile(name: string): void {
      deleteProfileAt(options.home, name);
    },
    bindings(): BindingView[] {
      return listBindingViews(options.home, loadProfiles(options.home));
    },
    bindFolder(directory: string, profileName: string) {
      const profiles = loadProfiles(options.home);
      const result = setBinding(options.home, directory, profileName, profiles);
      return {
        binding: toBindingView(result.binding, profiles),
        previousProfile: result.previousProfile,
        bindings: listBindingViews(options.home, profiles),
      };
    },
    unbindFolder(directory: string) {
      const profiles = loadProfiles(options.home);
      const result = removeBinding(options.home, directory);
      return {
        removed: result.removed,
        bindings: listBindingViews(options.home, profiles),
      };
    },
    resolveBinding(directory: string) {
      return resolveBindingReadOnly(options.home, loadProfiles(options.home), directory);
    },
    previewCurrentStateProfile(resolved = effectiveHomes(), skippedDetails?: string[]): CurrentStateProfilePreview {
      const { homes, allowRoots } = resolved;
      const profiles = loadProfiles(options.home);
      const packs = loadPacks(options.home);
      const switches = loadSwitches(options.home);
      const quarantine = loadQuarantine(options.home);
      const leftOut = foldersToLeaveOut(options.home, homes);
      const emptied = leftOut.filter((folder) => folder.emptied);
      const unopened = new Map<string, ClosedFolder>(leftOut.map((folder) => [folder.path, folder]));
      const onUnopened: DiscoverOptions["unopened"] = (folder, error) => {
        if (!insideClosed(leftOut, folder) && !unopened.has(folder)) unopened.set(folder, { path: folder, error });
      };
      const library: LibraryReads = { errors: new Map<string, string>(), closed: leftOut };
      const withheld = (target?: string) => {
        if (!target) return false;
        if (isLeftOut(target)) return true;
        try { return isLeftOut(fs.realpathSync(target)); } catch { return false; }
      };
      const { installedRaw, installedInventory, allHooks, allAgents, allMcp, allCommands } = leavingOut(leftOut, () =>
        whileShowing(() => collectingSettingsErrors(library, () => {
          const missing = absentAgents(homes);
          // Read-only scan: rootSkills inspects folders without writing pack.json or retiring inventories.
          const installedRaw = homes.skillRoots
            .filter((root) => !withheld(root.path))
            .flatMap((root) => rootSkills(root, quarantine, { knownName: recordedName(options.home, root), unopened: onUnopened }))
            .filter((skill) => !withheld(skill.directory) && !withheld(skillTextFile(skill)));
          const installedInventory = buildInstalledInventory(homes, options.home, installedRaw, missing);
          const allHooks = scanHooks(homes, options.home, { unopened: onUnopened })
            .filter((hook) => hook.sourceKind === "library" || !withheld(hook.sourceFile));
          const allAgents = scanAgents(homes, options.home, { unopened: onUnopened })
            .filter((agent) => agent.sourceKind === "library" || (!withheld(agent.sourceFile) && !withheld(agent.originalPath)));
          const allMcp = scanMcpServers(homes, options.home)
            .filter((srv) => srv.sourceKind === "library" || !withheld(srv.sourceFile));
          const allCommands = scanCommands(homes, options.home, { unopened: onUnopened })
            .filter((cmd) => cmd.sourceKind === "library" || !withheld(cmd.sourceFile));
          return { installedRaw, installedInventory, allHooks, allAgents, allMcp, allCommands };
        }), emptied),
      );
      if (library.errors.size > 0) throw new PackdeckError([...library.errors.values()].join("\n"));

      const included: CurrentStateIncludedItem[] = [];
      const omitted: CurrentStateOmittedItem[] = [];
      const claimedSkillLinks = new Map<string, { packId: string; name: string; relativePath?: string }>();
      const seenMembers = new Set<string>();
      const memberKey = (m: ProfileMember) => JSON.stringify([m.kind ?? "skill", m.packId, m.skillName ?? "", m.relativePath ?? "", m.memberId ?? ""]);
      const addIncluded = (item: CurrentStateIncludedItem) => {
        const key = memberKey(item.member);
        if (seenMembers.has(key)) return;
        seenMembers.add(key);
        included.push(item);
      };

      const activeProfiles = profiles.filter((p) => p.on);
      // A pack's record is as old as the last scan, so this one tells which skills went since. It reads no custom folder
      // taken off the list, whose record stands, nor an added Agent's folder that cannot be used, whose record then lists none.
      const scannedIds = new Set(homes.skillRoots.map((root) => `installed:${root.id}`));
      // A record lost with the library is written again by the next scan, so the skills found now stand in for it.
      const scannedPacks = [
        ...packs.map((pack) =>
          scannedIds.has(pack.id) ? { ...pack, skills: installedRaw.filter((skill) => skill.packId === pack.id) } : pack),
        ...homes.skillRoots.filter((root) => !packs.some((pack) => pack.id === `installed:${root.id}`))
          .map((root) => inventoryOf(root, installedRaw.filter((skill) => skill.packId === `installed:${root.id}`))),
      ];
      const activeWholePackIds = new Set<string>();
      const activeHookIds = new Set<string>();
      const activeMcpIds = new Set<string>();
      const activeAgentMembers: ProfileMember[] = [];
      const activeCommandMembers: ProfileMember[] = [];
      const activeLibrarySkills: Array<{ packId: string; name: string; relativePath?: string }> = [];
      const goneFolders = new Set<string>();

      const librarySkillGloballyOff = (packId: string, skillName: string, relativePath?: string) =>
        switches.some((sw) =>
          sw.packId === packId &&
          sw.name === skillName &&
          sw.harness === undefined &&
          !sw.enabled &&
          (!sw.relativePath || !relativePath || sw.relativePath === relativePath),
        );

      for (const profile of activeProfiles) {
        for (const member of profile.members) {
          if (isWholePackMember(member)) activeWholePackIds.add(member.packId);
          else if (member.kind === "hook" && member.memberId) activeHookIds.add(member.memberId);
          else if (member.kind === "mcp" && member.memberId) activeMcpIds.add(member.memberId);
          else if (member.kind === "agent") activeAgentMembers.push(member);
          else if (member.kind === "command") activeCommandMembers.push(member);
        }
        let skills: SkillRecord[] = [];
        try { skills = librarySkills(profile, packs); } catch { skills = []; }
        for (const skill of skills) {
          if (skill.system || librarySkillGloballyOff(skill.packId, skill.name, skill.relativePath)) continue;
          activeLibrarySkills.push({ packId: skill.packId, name: skill.name, relativePath: skill.relativePath });
        }
        presentSkills(profile, scannedPacks, (what, _pack, them, folder, name = what) => {
          goneFolders.add(path.resolve(folder));
          omitted.push({ reason: "gone-skill", kind: "skill", name, detail: `${profile.name} holds ${them}, but Packdeck could not find or open ${them} in ${folder}.` });
        });
        for (const member of lostMembers(profile, scannedPacks)) {
          const name = member.skillName ?? member.memberName ?? member.memberId;
          omitted.push({
            reason: "lost-pack",
            kind: member.kind ?? "skill",
            name: name ?? member.packId,
            detail: name === undefined
              ? `${profile.name} holds this pack, but Packdeck could not find or open it in the library.`
              : `${profile.name} holds it from ${member.packId}, but Packdeck could not find or open that pack in the library.`,
          });
        }
      }

      activeLibrarySkills.sort((a, b) =>
        a.packId.localeCompare(b.packId) || a.name.localeCompare(b.name) || (a.relativePath ?? "").localeCompare(b.relativePath ?? ""),
      );
      for (const skill of activeLibrarySkills) {
        const nameKey = skillNameKey(skill.name);
        const existing = claimedSkillLinks.get(nameKey);
        if (existing) {
          if (existing.packId === skill.packId && existing.name === skill.name && existing.relativePath === skill.relativePath) continue;
          omitted.push({
            reason: "duplicate-skill-name",
            kind: "skill",
            name: skill.name,
            detail: `Skipped copy from ${skill.packId}; ${existing.name} from ${existing.packId} already uses link name ${skillLinkName(existing.name)}.`,
          });
          continue;
        }
        claimedSkillLinks.set(nameKey, skill);
        addIncluded({
          kind: "skill",
          packId: skill.packId,
          name: skill.name,
          sourceKind: "library",
          member: skill.relativePath
            ? { packId: skill.packId, skillName: skill.name, relativePath: skill.relativePath }
            : { packId: skill.packId, skillName: skill.name },
        });
      }

      const sortedInstalled = [...installedInventory].sort((a, b) =>
        a.packId.localeCompare(b.packId) || a.relativePath.localeCompare(b.relativePath) || a.name.localeCompare(b.name),
      );
      for (const item of sortedInstalled) {
        if (item.system || item.quarantined) continue;
        if (item.unreadable) {
          omitted.push({ reason: "unreadable-skill", kind: "skill", name: item.name, detail: `${unreadableDetail(item)}.` });
          continue;
        }
        const onStates = item.states.filter((s) => s.status === "on" || s.status === "custom-external");
        const offStates = item.states.filter((s) => s.status === "off-packdeck" || s.status === "off-external" || s.status === "quarantined");
        if (onStates.length === 0) continue;
        if (offStates.length > 0) {
          omitted.push({
            reason: "per-agent-switch",
            kind: "override",
            name: item.name,
            detail: `On for ${onStates.map((s) => s.harness).join(", ")} and off for ${offStates.map((s) => s.harness).join(", ")}; profiles do not store per-agent overrides.`,
          });
        }
        const nameKey = skillNameKey(item.name);
        const existing = claimedSkillLinks.get(nameKey);
        if (existing) {
          if (existing.packId === item.packId && existing.relativePath === item.relativePath) continue;
          omitted.push({
            reason: "duplicate-skill-name",
            kind: "skill",
            name: item.name,
            detail: `Skipped installed copy in ${item.packId}; ${existing.name} from ${existing.packId} already uses link name ${skillLinkName(existing.name)}.`,
          });
          continue;
        }
        claimedSkillLinks.set(nameKey, { packId: item.packId, name: item.name, relativePath: item.relativePath });
        addIncluded({
          kind: "skill",
          packId: item.packId,
          name: item.name,
          sourceKind: "installed",
          member: { packId: item.packId, skillName: item.name, relativePath: item.relativePath },
        });
      }

      for (const sw of [...switches].filter((entry) => entry.harness !== undefined).sort((a, b) =>
        a.packId.localeCompare(b.packId) || a.name.localeCompare(b.name) || (a.harness ?? "").localeCompare(b.harness ?? ""),
      )) {
        omitted.push({
          reason: "per-agent-switch",
          kind: "override",
          name: sw.name,
          detail: `Per-agent switch for ${sw.harness} (${sw.enabled ? "on" : "off"}) in ${sw.packId} stays in switches.json.`,
        });
      }

      for (const hook of [...allHooks].sort((a, b) => a.id.localeCompare(b.id))) {
        if (hook.sourceKind === "policy") {
          omitted.push({
            reason: "policy-hook",
            kind: "hook",
            name: hook.name,
            detail: "Policy-enforced hook is managed outside profiles.",
          });
          continue;
        }
        const checked = profileHookMember(hook);
        if (!checked.ok) {
          const readOnlyCodex = isCodexConfigTomlHook(hook) && hook.states.every((s) => s.status === "read-only");
          if (!hook.quarantined && !hook.stashed && (hook.states.some((s) => s.status === "on") || readOnlyCodex)) {
            omitted.push({
              reason: "installed-hook",
              kind: "hook",
              name: hook.name,
              detail: readOnlyCodex
                ? "Read-only installed hook stays local; edit it in its config file."
                : "Installed hook stays local; toggle it directly in Hooks.",
            });
          }
          continue;
        }
        const activeInProfile = activeWholePackIds.has(hook.packId) || activeHookIds.has(hook.id);
        if (!activeInProfile) continue;
        if (hook.approvalStatus === "allowed") {
          addIncluded({
            kind: "hook",
            packId: hook.packId,
            name: hook.name,
            sourceKind: "library",
            member: checked.member,
          });
        } else {
          omitted.push({
            reason: "unapproved-part",
            kind: "hook",
            name: hook.name,
            detail: `Library hook in ${hook.packId} is not approved and will not run without exact-byte approval.`,
          });
        }
      }

      for (const srv of [...allMcp].sort((a, b) => a.id.localeCompare(b.id))) {
        if (srv.sourceKind === "installed") {
          if (!srv.stashed && srv.states.some((s) => s.status === "on")) {
            omitted.push({
              reason: "installed-mcp",
              kind: "mcp",
              name: srv.name,
              detail: "Installed MCP server stays local so user credentials never enter profiles.",
            });
          }
          continue;
        }
        const activeInProfile = activeWholePackIds.has(srv.packId) || activeMcpIds.has(srv.id);
        if (!activeInProfile) continue;
        const checked = profileMcpMember(srv);
        if (checked.ok && srv.approvalStatus === "allowed") {
          addIncluded({
            kind: "mcp",
            packId: srv.packId,
            name: srv.name,
            sourceKind: "library",
            member: checked.member,
          });
        } else {
          omitted.push({
            reason: "unapproved-part",
            kind: "mcp",
            name: srv.name,
            detail: checked.ok ? `Library MCP server in ${srv.packId} is not approved and stays excluded.` : checked.error,
          });
        }
      }

      const claimedAgents = new Set<string>();
      for (const agent of [...allAgents].sort((a, b) => a.id.localeCompare(b.id))) {
        if (agent.sourceKind === "library") {
          const activeInProfile = activeWholePackIds.has(agent.packId) || activeAgentMembers.some((m) =>
            m.memberId === agent.id || (m.packId === agent.packId && m.memberName?.toLowerCase() === agent.name.toLowerCase()),
          );
          if (!activeInProfile) continue;
          const key = agent.name.toLowerCase();
          if (claimedAgents.has(key)) continue;
          const checked = profileAgentMember(agent, homes, allowRoots);
          if (!checked.ok) continue;
          claimedAgents.add(key);
          addIncluded({
            kind: "agent",
            packId: agent.packId,
            name: agent.name,
            sourceKind: "library",
            member: checked.member,
          });
          continue;
        }
        if (agent.quarantined || !agent.states.some((s) => s.status === "on")) continue;
        const checked = profileAgentMember(agent, homes, allowRoots);
        if (!checked.ok) {
          omitted.push({
            reason: "unsupported-subagent",
            kind: "agent",
            name: agent.name,
            detail: "Only plain Markdown subagent files inside agent folders can join a profile; inline or linked subagents stay local.",
          });
          continue;
        }
        const key = agent.name.toLowerCase();
        if (claimedAgents.has(key)) {
          omitted.push({
            reason: "unsupported-subagent",
            kind: "agent",
            name: agent.name,
            detail: `Skipped duplicate subagent ${agent.name} from ${agent.packId}.`,
          });
          continue;
        }
        claimedAgents.add(key);
        addIncluded({
          kind: "agent",
          packId: agent.packId,
          name: agent.name,
          sourceKind: "installed",
          member: checked.member,
        });
      }

      const claimedCommands = new Set<string>();
      for (const cmd of [...allCommands].sort((a, b) => a.id.localeCompare(b.id))) {
        if (cmd.sourceKind === "library") {
          const activeInProfile = activeWholePackIds.has(cmd.packId) || activeCommandMembers.some((m) =>
            m.memberId === cmd.id || (m.packId === cmd.packId && m.memberName?.toLowerCase() === cmd.name.toLowerCase()),
          );
          if (!activeInProfile) continue;
          const key = cmd.name.toLowerCase();
          if (claimedCommands.has(key)) continue;
          const checked = profileCommandMember(cmd, homes, allowRoots);
          if (!checked.ok) continue;
          claimedCommands.add(key);
          addIncluded({
            kind: "command",
            packId: cmd.packId,
            name: cmd.name,
            sourceKind: "library",
            member: checked.member,
          });
          continue;
        }
        if (cmd.quarantined || !cmd.states.some((s) => s.status === "on")) continue;
        const checked = profileCommandMember(cmd, homes, allowRoots);
        if (!checked.ok) {
          omitted.push({
            reason: "unsupported-command",
            kind: "command",
            name: cmd.name,
            detail: "Linked or non-Markdown command files cannot join a profile and stay local.",
          });
          continue;
        }
        const key = cmd.name.toLowerCase();
        if (claimedCommands.has(key)) {
          omitted.push({
            reason: "unsupported-command",
            kind: "command",
            name: cmd.name,
            detail: `Skipped duplicate command ${cmd.name} from ${cmd.packId}.`,
          });
          continue;
        }
        claimedCommands.add(key);
        addIncluded({
          kind: "command",
          packId: cmd.packId,
          name: cmd.name,
          sourceKind: "installed",
          member: checked.member,
        });
      }

      const leftOutPaths = new Set(leftOut.map((folder) => path.resolve(folder.path)));
      const sortedUnopened = [...unopened.values()].sort((a, b) => a.path.localeCompare(b.path));
      const folderDetail = (folder: ClosedFolder) => folder.emptied
        ? `${couldNotOpen(folder)}, so anything it held is not included in this profile.`
        : `${couldNotOpen(folder)}, so anything inside it is not included in this profile.`;
      for (const folder of sortedUnopened) {
        const detail = folderDetail(folder);
        skippedDetails?.push(detail);
        // An active profile's missing skill already names its own closed skill folder once via presentSkills.
        if (!leftOutPaths.has(path.resolve(folder.path)) && goneFolders.has(path.resolve(folder.path))) continue;
        omitted.push({
          reason: folder.emptied ? "emptied-folder" : folder.missing ? "missing-folder" : "unopened-folder",
          kind: "folder",
          name: folder.path,
          detail,
        });
      }

      const members = included.map((item) => item.member);
      const digest = createHash("sha256").update(JSON.stringify({ members, omitted })).digest("hex");
      return {
        digest,
        included,
        omitted,
        members,
        counts: {
          skills: included.filter((item) => item.kind === "skill").length,
          hooks: included.filter((item) => item.kind === "hook").length,
          agents: included.filter((item) => item.kind === "agent").length,
          mcp: included.filter((item) => item.kind === "mcp").length,
          commands: included.filter((item) => item.kind === "command").length,
          omitted: omitted.length,
        },
        note: "Starts off without changing agent settings. Turning this profile off later removes Packdeck's generated plugin while keeping your original agent folders.",
      };
    },
    saveCurrentStateProfile(name: string, digest: string): { profile: Profile; preview: CurrentStateProfilePreview; effects: string[] } {
      if (typeof digest !== "string" || !/^[0-9a-f]{64}$/.test(digest)) {
        throw new PackdeckError("packdeck.profile.capture.save requires the exact 64-character digest returned by packdeck.profile.capture.preview");
      }
      const profiles = loadProfiles(options.home);
      const trimmed = validateProfileName(profiles, name);

      const resolved = effectiveHomes();
      const skippedDetails: string[] = [];
      const preview = engine.previewCurrentStateProfile(resolved, skippedDetails);
      if (digest !== preview.digest) {
        throw new PackdeckError(skippedDetails.length
          ? `Your current setup changed since this preview was generated; review the updated preview before saving. ${skippedDetails.join(" ")}`
          : "Your current setup changed since this preview was generated; review the updated preview before saving.");
      }
      if (preview.members.length === 0) {
        throw new PackdeckError(skippedDetails.length
          ? `No supported active items were found to save in a profile. ${skippedDetails.join(" ")}`
          : "No supported active items were found to save in a profile.");
      }
      const neededInstalled = new Set(
        preview.members
          .filter((member) => isSkillMember(member) && member.packId.startsWith("installed:"))
          .map((member) => member.packId),
      );
      if (neededInstalled.size > 0) {
        const referenced = new Set([...profiles.flatMap((profile) => profile.members.map((member) => member.packId)), ...neededInstalled]);
        const quarantine = loadQuarantine(options.home);
        // Scan only open skill roots that contributed skills here; whole unavailable roots stay untouched by the save
        // itself (a partially closed contributing root or a later snapshot/scan can still update its inventory).
        leavingOut(foldersToLeaveOut(options.home, resolved.homes), () => {
          for (const root of resolved.homes.skillRoots) {
            if (neededInstalled.has(`installed:${root.id}`)) scanRoot(options.home, root, referenced, quarantine);
          }
        });
      }
      const profile: Profile = { name: trimmed, members: preview.members, on: false };
      assertUniqueNames(profileSkills(profile, loadPacks(options.home)), trimmed);
      profiles.push(profile);
      saveProfiles(options.home, profiles);
      return { profile, preview, effects: skippedDetails };
    },
    exportProfiles(opts?: { profiles?: string[] }): ExportProfilesResult {
      return exportPortableProfiles(options.home, {
        ...(opts?.profiles ? { profiles: opts.profiles } : {}),
        homes: registry().homes,
        ...(options.accountsHome ? { accountsHome: options.accountsHome } : {}),
      });
    },
    previewProfileImport(input: string | unknown, opts?: { mode?: ImportMode }): ProfileImportPreview {
      return previewPortableProfileImport(options.home, input, { ...opts, homes: currentHomes() });
    },
    importProfiles(input: string | unknown, opts?: { mode?: ImportMode; digest?: string; picks?: Record<string, string> }): ImportProfilesResult {
      return applyPortableProfileImport(options.home, input, { ...opts, homes: options.homes });
    },
    addToProfile(
      name: string,
      packId: string,
      skillName?: string,
      relativePath?: string,
      member?: { kind?: ProfileMemberKind; memberId?: string; memberName?: string },
    ): { profile: Profile; report: ApplyReport | null } {
      return addProfileMembers(name, [{ ...member, packId, skillName, relativePath }]);
    },
    addManyToProfile(
      name: string,
      items: ProfileMember[],
    ): { profile: Profile; report: ApplyReport | null } {
      return addProfileMembers(name, items);
    },
    removeFromProfile(
      name: string,
      packId: string,
      skillName?: string,
      member?: { kind?: ProfileMemberKind; memberId?: string; memberName?: string },
    ): { profile: Profile; report: ApplyReport | null } {
      return removeProfileMember(name, packId, skillName, member);
    },
    // Returns notices for generated plugins it removed or left, and for agent copies that still hold one of its hooks or
    // tool servers.
    removePack(packId: string): string[] {
      return removePackAt(options.home, packId);
    },
    on(name: string): ApplyReport {
      return setProfile(options, name, true);
    },
    off(name: string): ApplyReport {
      return setProfile(options, name, false);
    },
    allProfilesOff(): ApplyReport {
      const { base } = publicationHome(options.home);
      const profiles = loadProfiles(base);
      for (const profile of profiles) profile.on = false;
      const report = apply(options.home, options, { profiles, plugins: { base }, profileSwitch: true });
      saveProfiles(base, profiles);
      return report;
    },
    useProfile(name: string, opts: { exclusive?: boolean } = {}): {
      profile: string;
      activated: boolean;
      deactivated: string[];
      report: ApplyReport;
    } {
      const exclusive = opts.exclusive !== false;
      const { base } = publicationHome(options.home);
      const profiles = loadProfiles(base);
      const target = profiles.find((item) => item.name === name);
      if (!target) throw new PackdeckError(`no profile ${name}`, "NOT_FOUND");
      assertCanTurnOn(base, target);
      const activated = !target.on;
      const deactivated: string[] = [];
      target.on = true;
      if (exclusive) {
        for (const profile of profiles) {
          if (profile !== target && profile.on) {
            deactivated.push(profile.name);
            profile.on = false;
          }
        }
      }
      const report = apply(options.home, options, { profiles, plugins: { base }, profileSwitch: true });
      saveProfiles(base, profiles);
      return { profile: target.name, activated, deactivated, report };
    },
    packSwitch(packId: string, enabled: boolean): ApplyReport {
      assertOpen(packId);
      const packs = loadPacks(options.home);
      const pack = packs.find((item) => item.id === packId);
      if (!pack) throw new PackdeckError(`unknown pack ${packId}`, "NOT_FOUND");
      if (pack.id.startsWith("installed:")) {
        const lookup = switchLookup();
        const inventory = lookup.inventory().filter((item) => item.packId === packId);
        const left = leftOut(inventory.filter((item) => item.states.length && (enabled || !item.system)).map((item) => ({ item })), enabled);
        const targets = inventory.filter((item) => {
          if (!enabled && item.system) return false;
          if (enabled && !item.states.length && item.quarantined) return true;
          return item.states.some((s) =>
            s.canToggle && (enabled
              ? s.status === "off-packdeck" || s.status === "off-external" || s.status === "quarantined" || s.status === "on-elsewhere"
              : s.status === "on" || s.status === "custom-external"),
          );
        });
        if (targets.length === 0) return { clashes: clashes(options.home), effects: left, commands: [] };
        const report = engine.toggleInstalledMany({
          items: targets.map((item) => ({ packId: item.packId, relativePath: item.relativePath, harness: "all" })),
          enabled,
        }, lookup);
        return { ...report, effects: [...new Set([...report.effects, ...left])] };
      }
      if (pack.libraryOnly) throw new PackdeckError(`${packId} is available in the library only`, "REFUSED");
      const changed = pack.skills
        .filter((s) => enabled || !s.system)
        .map((s) => ({ name: s.name, packId, enabled }));
      return switchLibrary(packs, (item) => item.packId === packId, changed);
    },
    allPacksOff(): ApplyReport {
      const packs = loadPacks(options.home);
      const libraryPacks = packs.filter((p) => !p.id.startsWith("installed:") && !p.libraryOnly);
      if (libraryPacks.some((p) => p.skills.length)) libraryReaders();
      const libraryOff = libraryPacks.flatMap((p) =>
        p.skills.filter((s) => !s.system).map((s) => ({ name: s.name, packId: p.id, enabled: false })),
      );
      const libraryPackIds = new Set(libraryPacks.map((p) => p.id));
      const library = libraryOff.length > 0 ? libraryChange(packs, (item) => libraryPackIds.has(item.packId), libraryOff) : undefined;
      const lookup = switchLookup();
      const inventory = lookup.inventory();
      const installedItems = inventory
        .filter((item) => !item.system && item.states.some((s) => s.canToggle && (s.status === "on" || s.status === "custom-external")))
        .map((item) => ({ packId: item.packId, relativePath: item.relativePath, harness: "all" as const }));
      const left = leftOut(inventory.filter((item) => item.states.length && !item.system).map((item) => ({ item })), false);
      const report = installedItems.length > 0 || library
        ? engine.toggleInstalledMany({ items: installedItems, enabled: false }, lookup, undefined, library)
        : { clashes: clashes(options.home), effects: [], commands: [] };
      return { ...report, effects: [...new Set([...report.effects, ...left])] };
    },
    skillSwitch(name: string, enabled: boolean, packId?: string, opts?: { harness?: HarnessId; path?: string; anyway?: boolean }): ApplyReport {
      if (opts?.harness) assertSwitchesFor(opts.harness);
      const packs = loadPacks(options.home);
      const named = packs.flatMap((pack) => pack.skills)
        .filter((skill) => {
          if (skill.name !== name) return false;
          if (packId && skill.packId !== packId) return false;
          if (opts?.path && skill.relativePath !== opts.path) return false;
          return true;
        });
      if (named.length === 0) {
        if (packId) assertOpen(packId);
        throw new PackdeckError(`${noSkill(name, packId, opts?.path)}${unseen()}`, unseenCode("NOT_FOUND"));
      }
      const read = opts?.harness ? named.filter((skill) => skillRootMeta(skill).harnesses.includes(opts.harness!)) : named;
      if (read.length === 0) throw new PackdeckError(`${name} is not loaded by ${opts!.harness}${unseen()}`, unseenCode("REFUSED"));
      // One in a closed folder cannot be compared with the others or switched, so it is asked for only when it is the only one.
      const open = read.filter((skill) => !closedRoot(skill.packId));
      const skills = open.length ? open : read;
      if (!open.length) assertOpen(skills[0].packId);
      const lookup = skills.some((skill) => skill.packId.startsWith("installed:")) ? switchLookup() : undefined;
      if (!packId && new Set(skills.map((skill) => skill.directory)).size > 1 && new Set(skills.map((skill) => fileHash(skill))).size > 1) {
        throw new PackdeckError(`${name} names more than one skill; pass --pack`, "INVALID_USAGE");
      }
      if (opts?.harness) {
        return engine.skillSwitchMany(
          skills.map((skill) => ({
            packId: skill.packId,
            relativePath: skill.relativePath,
            name: skill.name,
            harness: opts.harness,
            enabled,
            anyway: opts.anyway,
          })),
          lookup,
        );
      }
      const installedTargets = skills.filter((skill) => skill.packId.startsWith("installed:"));
      const libraryTargets = skills.filter((skill) => !skill.packId.startsWith("installed:"));
      const libraryPackIds = new Set(libraryTargets.map((skill) => skill.packId));
      const ours = (item: SkillSwitch) => item.name === name && libraryPackIds.has(item.packId);
      const changes = [...libraryPackIds].map((id) => ({ name, packId: id, enabled }));
      const items = installedTargets.map((skill) => ({
        packId: skill.packId,
        relativePath: skill.relativePath ?? path.basename(skill.directory),
        harness: "all" as const,
      }));
      if (changes.length === 0 && items.length === 1) return engine.toggleInstalledSkill({ ...items[0], enabled, anyway: opts?.anyway }, lookup);
      const report = items.length > 0
        ? engine.toggleInstalledMany({ items, enabled, anyway: opts?.anyway }, lookup, name, changes.length > 0 ? libraryChange(packs, ours, changes) : undefined)
        : switchLibrary(packs, ours, changes);
      if (changes.length === 0) return report;
      if (enabled && !absentAgents(options.homes).has("grok")) {
        const off = grokSkillsOff(options.home, options);
        const match = off.find((entry) => !entry.packdeck && (entry.name === name || entry.name === skillLinkName(name)));
        if (match) {
          report.effects.push(...notSwitched(name, [{
            harness: "grok",
            status: match.ownershipUnknown ? "read-only" : "off-external",
            detail: match.ownershipUnknown ? "Disabled in ~/.grok/config.toml; Packdeck could not read state.json to tell whether it wrote that entry" : "Disabled in ~/.grok/config.toml",
            canToggle: false,
          }]));
        }
      }
      return { ...report, effects: [...new Set(report.effects)] };
    },
    skillSwitchMany(targets: Array<{ expect?: string; packId: string; relativePath?: string; name: string; harness?: HarnessId; enabled: boolean; anyway?: boolean }>, lookup = switchLookup(), library?: LibraryChange): ApplyReport {
      const { skills: allSkills, routes } = lookup;
      const packs = loadPacks(options.home);
      const allPackSkills = packs.flatMap((pack) => pack.skills);
      const quarantineEntries = loadQuarantine(options.home);
      const missing = absentAgents(options.homes);

      let inventory: ReturnType<typeof engine.installed> | undefined;
      const configOps: SkillSwitch[] = [];
      const switched = new Set<string>();
      const quarantineOps: Array<{ skill: SkillRecord; harness?: HarnessId; enabled: boolean; readers?: HarnessId[]; anyway?: boolean; originalPath?: string }> = [];
      const chosen = new Set(library?.selected.map(({ packId, name }) => `${packId}:${name}`));
      const asked = new Set(allPackSkills.filter((skill) => chosen.has(`${skill.packId}:${skill.name}`)));

      for (const target of targets) {
        assertOpen(target.packId);
        const matches = allPackSkills.filter(
          (skill) => skill.packId === target.packId && skill.name === target.name && (!target.relativePath || skill.relativePath === target.relativePath),
        );
        if (matches.length === 0) throw new PackdeckError(`no skill ${target.name} in ${target.packId}`, "NOT_FOUND");
        for (const skill of matches) {
          asked.add(skill);
          const harness = target.harness;
          const rel = skill.relativePath ?? path.basename(skill.directory);
          const { harnesses, configHarnesses } = skillRootMeta(skill);
          const installed = skill.packId.startsWith("installed:");
          // An installed skill is switched only for the agents found here; a library switch is kept for every reader and
          // written only for found ones when its settings are applied.
          const found = installed ? harnesses.filter((id) => !missing.has(id)) : harnesses;
          const allowedConfig = configHarnesses.filter((id) => !options.homes.inactiveAgents?.includes(id) && (!installed || !missing.has(id)));
          if (harness && options.homes.inactiveAgents?.includes(harness)) throw switchedOffInPlugins(harness);
          if (harness && missing.has(harness)) throw notFound(harness);
          if (!installed && !allowedConfig.length) throw new PackdeckError("no Agent is switched on for library skills", "REFUSED");
          if (harness && !harnesses.includes(harness)) {
            throw new PackdeckError(`${skill.name} in ${skill.packId} is not loaded by ${harness}`, "REFUSED");
          }
          // Every route that switches an installed skill for one harness ends here, so the inventory's read-only
          // decision is enforced once, where the switch is executed.
          // Without a harness, the ones whose settings the switch writes are checked.
          if (skill.packId.startsWith("installed:")) {
            inventory ??= engine.installed();
            const entry = inventory.find((item) => item.packId === skill.packId && item.relativePath === rel);
            const states = entry?.states ?? [];
            const recordSwitched = (state: HarnessSkillState | undefined) => {
              const isOn = state?.status === "on" || state?.status === "custom-external";
              if (state && isOn !== target.enabled) switched.add(`${skill.packId}:${rel}`);
            };
            if (harness) {
              const state = states.find((s) => s.harness === harness);
              if (state && !switchable(state, target.enabled, target.anyway)) {
                if (target.enabled && entry && isAsAsked(entry, state, true)) continue;
                throw refusal(state, state.detail ?? `${skill.name} is read-only for ${harness}`, Boolean(entry?.unreadable));
              }
              if (allowedConfig.includes(harness)) recordSwitched(state);
            } else {
              for (const checked of allowedConfig) {
                const state = states.find((s) => s.harness === checked);
                if (state && !switchable(state, target.enabled, target.anyway)) throw refusal(state, state.detail ?? `${skill.name} is read-only for ${checked}`, Boolean(entry?.unreadable));
                recordSwitched(state);
              }
            }
          }
          const quarantinedEntry = quarantineEntries.find((e) => e.packId === skill.packId && e.relativePath === rel);
          if (target.enabled && quarantinedEntry) {
            quarantineOps.push({ skill, enabled: true, originalPath: quarantinedEntry.originalPath });
            const toEnableConfig = harness
              ? (allowedConfig.includes(harness) ? [harness] : [])
              : allowedConfig;
            for (const cfgHarness of toEnableConfig) {
              configOps.push({
                packId: skill.packId,
                name: skill.name,
                ...(skill.relativePath ? { relativePath: skill.relativePath } : {}),
                harness: cfgHarness,
                enabled: true,
              });
            }
            continue;
          }
          // Switching a folder back on puts it where it was, whoever reads it; anything else needs a found reader.
          if (installed && !found.length) throw noReader(skill.name);
          const usesConfig = harness ? allowedConfig.includes(harness) : allowedConfig.length > 0;
          if (usesConfig) {
            const split = !harness && allowedConfig.length < configHarnesses.length;
            for (const reader of split ? allowedConfig : [harness]) configOps.push({
              packId: skill.packId,
              name: skill.name,
              ...(skill.relativePath ? { relativePath: skill.relativePath } : {}),
              ...(reader ? { harness: reader } : {}),
              enabled: target.enabled,
            });
          } else {
            quarantineOps.push({ skill, harness: harness ?? found[0], enabled: target.enabled, readers: harness ? [harness] : found, anyway: target.anyway });
          }
        }
      }

      const crew = crewReading();
      const appliedQuarantine: Array<{ entry: QuarantineEntry; action: "quarantine" | "restore"; mergeUndo?: MergeRestoreUndo }> = [];
      // By folder: the agents that asked for it to be moved away and still load it, and why it stayed.
      const staysOn = new Map<string, { name: string; why: string; readers: HarnessId[] }>();
      let leftOn: string[] = [];
      let desktopOff: string[] = [];
      let copiesBefore: SavedCopy[] = [];
      let report: ApplyReport = { clashes: clashes(options.home), effects: [], commands: [] };
      // Settings cannot be written without this file, nor while an agent command may still run, so either stops the switch
      // before any folder is moved.
      if (configOps.length > 0 || library) {
        loadState(options.home);
        assertCommandsStopped(options.home, { readOnly: true });
      }
      // A folder is put back around the skills already in it, so those move too and a failure can leave them elsewhere.
      const around = quarantineOps.flatMap((op) => (op.enabled && op.originalPath ? [op.originalPath] : []));
      for (const skill of allPackSkills) if (around.some((folder) => isStrictDescendant(skill.directory, folder))) asked.add(skill);
      // A switch writes the saved settings of every other skill too, and a profile's plugin whole, so a failure can leave any
      // of those switched, or a skill in a plugin that did not hold it before.
      const watched = [...new Set([...asked, ...allPackSkills])];
      const standings = () => ({ skills: standing(watched, missing), plugins: inPlugins(watched, missing) });
      const before = standings();
      let rescanned = false;
      // Restore outer skills before skills inside them using their live originalPath (not quarantinePath or symlinkTarget)
      // so each folder moves back whole, and rollback re-quarantines inner skills first.
      const orderedRestores = orderQuarantineRestores(
        quarantineOps.filter((op) => op.enabled).map((op) => ({ op, originalPath: op.originalPath ?? op.skill.directory })),
      ).map(({ op }) => op);
      let restoreIndex = 0;
      const orderedQuarantineOps = quarantineOps.map((op) => (op.enabled ? orderedRestores[restoreIndex++] : op));
      const { base } = publicationHome(options.home);
      const changed = new Set<string>();
      let settled = false;
      const clearing: Array<() => void> = [];
      try {
        for (const op of orderedQuarantineOps) {
          const rel = op.skill.relativePath ?? path.basename(op.skill.directory);
          if (!op.enabled) {
            const stayed = staysOn.get(op.skill.directory);
            if (stayed) {
              stayed.readers.push(...(op.readers ?? []));
              continue;
            }
            const existing = loadQuarantine(options.home).find((e) => e.packId === op.skill.packId && e.relativePath === rel);
            if (!existing) {
              try {
                const entry = quarantineSkill(options.home, op.skill, allSkills, options.allowRoots, op.harness, routes, op.anyway);
                appliedQuarantine.push({ entry, action: "quarantine" });
              } catch (error) {
                if (!(error instanceof SkillStaysOnError)) throw error;
                staysOn.set(op.skill.directory, { name: op.skill.name, why: error.message, readers: [...(op.readers ?? [])] });
              }
            }
          } else {
            const existing = loadQuarantine(options.home).find((e) => e.packId === op.skill.packId && e.relativePath === rel);
            if (existing) {
              const mergeUndo = restoreQuarantinedSkill(options.home, existing, options.allowRoots);
              if (mergeUndo) {
                clearing.push(mergeUndo.clear);
                routes.replaced(existing.originalPath);
              } else routes.observe(existing.originalPath);
              appliedQuarantine.push({ entry: existing, action: "restore", ...(mergeUndo ? { mergeUndo } : {}) });
            }
          }
        }

        leftOn = [...staysOn.values()].map(({ name, why, readers }) =>
          `${name} stays on for ${nameList.format(new Set(readers.map((id) => registry().specs.find((spec) => spec.id === id)?.display ?? id)))}: ${why}`);
        if (leftOn.length > 0 && configOps.length === 0 && !library && appliedQuarantine.length === 0) throw new SkillStaysOnError(...leftOn);

        // Before any profile is written, which reads each skill from the place this record names.
        if (quarantineOps.length > 0) {
          rescanned = true;
          scanInstalled(options.homes, options.home);
        }

        desktopOff = [...configOps.filter((op) => !op.enabled).map((op) => op.name),
          ...appliedQuarantine.filter((op) => op.action === "quarantine").map((op) => op.entry.name),
          ...(library?.selected ?? []).filter((item) => !item.enabled).map((item) => item.name)];
        if (desktopOff.length) copiesBefore = desktopCopies(readProfiles(options.home).profiles);

        if (configOps.length > 0 || library) {
          const existingSwitches = library?.remaining ?? loadSwitches(options.home);
          const isCopy = copySwitch(packs);
          const matchesOp = (item: SkillSwitch, op: SkillSwitch) => {
            if (item.packId !== op.packId || item.name !== op.name) return false;
            if (isCopy(op)) return !op.harness || item.harness === op.harness;
            if (op.enabled) {
              return (!item.relativePath || !op.relativePath || item.relativePath === op.relativePath) &&
                (!item.harness || !op.harness || item.harness === op.harness);
            }
            return (item.relativePath ?? "") === (op.relativePath ?? "") && (item.harness ?? "") === (op.harness ?? "");
          };
          const remaining: SkillSwitch[] = [];
          const kept = stillOff(packs);
          for (const item of existingSwitches) {
            const matched = configOps.filter((op) => matchesOp(item, op));
            if (matched.length === 0) {
              remaining.push(item);
              continue;
            }
            if (!item.harness && !item.enabled && matched.some((op) => op.enabled && op.harness)) {
              const enabledHarnesses = new Set(matched.filter((op) => op.enabled && op.harness).map((op) => op.harness!));
              remaining.push(...otherReaders(item, enabledHarnesses));
            }
            remaining.push(...kept(item).filter(({ harness }) => matched.some((op) => op.enabled && (!op.harness || op.harness === harness))));
          }
          report = applySwitches(packs, remaining, [...configOps, ...(library?.selected ?? [])], { base, changed }, () => { settled = true; });
        } else if (appliedQuarantine.length > 0) {
          const after = applyAfterMove(options.home, options);
          report = after.report ?? report;
          if (after.unwritten) report.effects.push(after.unwritten);
        }
        settled = true;
        while (clearing.length > 0) clearing.shift()!();
      } catch (error) {
        const rollbackErrors: unknown[] = [];
        if (!settled) for (const done of [...appliedQuarantine].reverse()) {
          try {
            if (done.action === "quarantine") {
              const { originalPath, name, isSymlink, symlinkTarget, relativeTarget, quarantinePath } = done.entry;
              try {
                routes.confirm(originalPath, name, "parents");
              } catch (cause) {
                const kept = isSymlink ? `The link at ${originalPath} still needs restoring to ${relativeTarget ?? symlinkTarget}.` : `The folder is at ${quarantinePath}.`;
                throw new PackdeckError(`${name} stays switched off because Packdeck could not verify its parent folders. ${kept}`, { cause });
              }
              restoreQuarantinedSkill(base, done.entry, options.allowRoots)?.clear();
            } else if (done.mergeUndo) {
              undoMergedRestore(base, done.entry, done.mergeUndo, routes);
            } else {
              quarantineSkill(base, {
                packId: done.entry.packId,
                name: done.entry.name,
                author: "already on this computer",
                directory: done.entry.originalPath,
                rootId: done.entry.rootId,
                relativePath: done.entry.relativePath,
                isSymlink: done.entry.isSymlink,
                symlinkTarget: done.entry.symlinkTarget,
              }, allSkills, options.allowRoots, done.entry.harness, routes);
              pruneQuarantinedAncestors(base, done.entry.originalPath);
            }
          } catch (rollbackError) {
            rollbackErrors.push(rollbackError);
          }
        }
        const failures = [error, ...rollbackErrors];
        while (settled && clearing.length > 0) {
          try {
            clearing.shift()!();
          } catch (left) {
            failures.push(left);
          }
        }
        if (rescanned && !settled) {
          const leftOut: string[] = [];
          try {
            // apply() wrote the profiles back while the folders were still moved. Like apply(), only for the agents found.
            const agents = foldersToLeaveOut(base, options.homes);
            leavingOut([...agents, ...closedSkillFolders(options.homes, agents)], () => {
              scanInstalled(options.homes, base);
              writeProfilePlugins(base, loadApprovals(base), undefined, undefined, undefined, withPresentAgents(options.homes), { only: changed, leftOut });
            });
          } catch (rebuildError) {
            failures.push(rebuildError);
          }
          failures.push(...leftOut.filter((line) => !failures.some((e) => String(e).includes(line))));
        }
        // Read back from the files: a skill can stay switched in a folder or in an agent's settings, whichever undo failed.
        let now: typeof before | undefined;
        try {
          now = standings();
        } catch (readError) {
          failures.push(readError);
        }
        const kept = before.skills.map((was, index) => ({ was, is: now?.skills[index] })).filter(({ was, is }, index) => now ? !isDeepStrictEqual(was, is) : index < asked.size);
        const missingFrom = (some: typeof before.plugins, all: typeof before.plugins) => some.filter((one) => !all.some((other) => isDeepStrictEqual(one, other)));
        const moved = now ? [...missingFrom(before.plugins, now.plugins), ...missingFrom(now.plugins, before.plugins)] : [];
        const held = nameList.format(new Set([...kept.map(({ was }) => was.name), ...moved.flatMap(({ names }) => names)]));
        if (failures.length === 1 && !settled && !held) throw error;
        const reloads = registry().specs.filter((spec) => !options.homes.inactiveAgents?.includes(spec.id) && (moved.some(({ harness }) => harness === spec.id) ||
          kept.some(({ was, is }) => is && is.readers.includes(spec.id) !== was.readers.includes(spec.id)))).map(reloadLine);
        const details = `${rollbackErrors.length > 0 ? "Toggle failed and quarantine rollback had errors: " : ""}${failures.map((e) => (e instanceof Error ? e.message : String(e))).join("; ")}`;
        const lines = settled
          ? [`The switch went through${held && ` for ${held}`}, but Packdeck could not finish after it: ${details}`, ...leftOn]
          : [details, ...(held ? [`Packdeck could not ${now ? "switch" : "check whether it switched"} ${held} back`] : [])];
        throw new AggregateError(failures, [...lines, ...reloads].map((line) => line.replace(/\.$/, "")).join(". "),
          { cause: failures.length === 1 && error instanceof Error ? error.cause ?? error : error });
      }

      // With every folder open, a skill another one links to is not moved.
      const moved = appliedQuarantine.filter(({ entry, action }) => action === "quarantine" && !entry.isSymlink).map(({ entry }) => entry.name);
      if (moved.length) {
        const [folders, them, it] = moved.length === 1 ? ["its folder", "it", "it"] : ["their folders", "them", "the skill"];
        report.effects.push(...leftOutFolders().map((folder) => `Packdeck moved ${moved.join(", ")} out of ${folders} and could not check ${folder.path} for a link to ${them}; such a link leads nowhere until you switch ${it} back on`));
      }

      if (quarantineOps.length > 0) {
        // Prune empty shell folders only after the switch commits, so rollback never sees a removed parent.
        for (const done of appliedQuarantine) {
          if (done.action === "quarantine") pruneQuarantinedAncestors(options.home, done.entry.originalPath);
        }
        const touched = new Set(appliedQuarantine.map((op) => op.entry.rootId));
        for (const spec of registry().specs) {
          if (spec.reads.some((id) => touched.has(id)) && !options.homes.inactiveAgents?.includes(spec.id) && !missing.has(spec.id) && !report.effects.includes(reloadLine(spec))) report.effects.push(reloadLine(spec));
        }
        report.effects.push(...leftOn.map((line) => `${line}.`));
        for (const { entry } of appliedQuarantine) switched.add(`${entry.packId}:${entry.relativePath}`);
      }
      if (switched.size > 0) report.switched = [...switched];
      if (crew.state === "on") {
        const touched = [...configOps.flatMap((op) => [op.name, skillLinkName(op.name), ...(op.relativePath ? [path.basename(op.relativePath)] : [])]),
          ...appliedQuarantine.map((op) => path.basename(op.entry.originalPath)), ...(library?.selected ?? []).map((item) => skillLinkName(item.name))];
        report.effects.push(...crewSwitchEffects(crew.skills, readCrewSkills(crewHome), touched));
      }
      report.effects.push(...desktopCopyEffects(desktopOff, copiesBefore));
      return report;
    },
    crewHarness() {
      const { state, source, skills } = crewReading();
      let folderFound = false;
      try { folderFound = fs.statSync(infinitaryDataFolder(crewHome, crewEnv)).isDirectory(); } catch { /* not found */ }
      return {
        id: CREW_ID.slice(6), label: CREW_LABEL, state, source, folderFound,
        roots: CREW_ROOTS,
        ...(state === "on" ? { skillCount: skills.size, pluginCount: new Set([...skills.values()].flatMap((skill) => skill.plugin ? [skill.plugin.id] : [])).size } : {}),
      };
    },
    crewPanel(installed: InstalledSkillView[], packs: PackRecord[]) {
      const { state, source, skills, scan } = crewReading();
      const badges: Record<string, CrewBadge> = Object.create(null);
      if (state === "hidden") return { state, source, badges };
      const labels = new Map(registry().specs.map((spec) => [spec.id, spec.label]));
      const moves = (s: HarnessSkillState) => (s.canToggle || s.offAnyway) && s.mode === "quarantine" && s.status === "on";
      for (const item of installed) {
        const name = item.folderName;
        const winner = skills.get(name);
        const badge = crewBadge(state, winner, name, crewHome, item.quarantined ? undefined : item.directory)!;
        const off = item.states.filter((s) => s.mode === "config" && (s.status === "off-packdeck" || s.status === "off-external"));
        if (winner && off.length) badge.warning = `Off for ${off.map(({ harness }) => labels.get(harness) ?? harness).join(", ")}, but Infinitary's crew still reads ${name} from ${winner.folder}.`;
        badges[item.key] = badge;
        if (winner && path.resolve(winner.dir) === path.resolve(item.directory) && item.states.some(moves) && !scan(new Set([path.resolve(winner.dir)])).has(name)) {
          for (const s of item.states) if (moves(s)) {
            if (s.offAnyway) s.offAnyway += ` It goes off for ${CREW_LABEL} too.`;
            else s.detail = s.detail?.startsWith("Moves shared folder") ? `${s.detail}, ${CREW_LABEL}` : `Moves shared folder; also turns off ${CREW_LABEL}`;
          }
        }
      }
      const profileSkillsRead = new Map<string, string>();
      for (const profile of skills.size ? readProfiles(options.home).profiles.filter((profile) => profile.on) : []) {
        let members;
        // The skill the profile's plugin has under each name: the first it holds that can be read.
        const first = new Map<string, SkillRecord>();
        try {
          members = librarySkills(profile, packs);
          for (const skill of profileSkills(availableMembers(profile, packs, true), packs)) if (!skill.unreadable && !first.has(skillNameKey(skill.name))) first.set(skillNameKey(skill.name), skill);
        } catch { continue; } // A stale profile cannot identify its published copy.
        for (const skill of members) {
          if (first.get(skillNameKey(skill.name)) !== skill) continue;
          const winner = skills.get(skillLinkName(skill.name));
          if (winner?.plugin?.id === `${pluginSlug(profile.name)}@packdeck`) profileSkillsRead.set(`${skill.packId}:${skill.relativePath ?? skill.name}`, profile.name);
        }
      }
      for (const pack of packs) if (!pack.id.startsWith("installed:")) for (const skill of pack.skills) {
        const key = `${pack.id}:${skill.relativePath ?? skill.name}`;
        const profile = profileSkillsRead.get(key);
        const name = skillLinkName(skill.name);
        const badge = crewBadge(state, skills.get(name), name, crewHome)!;
        badges[key] = profile ? { ...badge, text: `Infinitary crew: reads it through ${profile}` } : badge;
      }
      return { state, source, badges };
    },
    profileOmissions: (profile: Profile, present: Set<HarnessId>) => profileOmissions(options.home, profile, present),
    savedCopies: desktopCopies,
    closedAgentFolders() {
      return closedAgentFolders(registry().homes);
    },
    closedSkillFolders() {
      const homes = registry().homes;
      return closedSkillFolders(homes, closedAgentFolders(homes));
    },
    emptiedAgentFolders() {
      return emptiedAgentFolders(options.home, registry().homes, { showing: true });
    },
    harnesses() {
      const { homes, all, specs } = registry(baseHomes, true);
      return harnessReports({ ...homes, skillRoots: all }, specs);
    },
    installed(filters?: { harness?: string; status?: string }, unopened?: DiscoverOptions["unopened"], library?: LibraryReads): InstalledSkillView[] {
      const skills = scanInstalled(options.homes, options.home, { unopened });
      // Only a caller told which folders could not be opened goes on without them.
      let items = collectingSettingsErrors(library, () => {
        const absent = unopened ? whileShowing(() => absentAgents(options.homes), library ? library.closed.filter((folder) => folder.emptied) : engine.emptiedAgentFolders()) : absentAgents(options.homes);
        return buildInstalledInventory(options.homes, options.home, skills, absent);
      });
      if (filters?.harness && filters.harness !== "all") {
        items = items.filter((item) => item.harnesses.includes(filters.harness as HarnessId));
      }
      if (filters?.status && filters.status !== "all") {
        items = items.filter((item) => {
          const relevant = filters.harness && filters.harness !== "all"
            ? item.states.filter((s) => s.harness === filters.harness)
            : item.states;
          const oneAgent = Boolean(filters.harness && filters.harness !== "all");
          if (filters.status === "on") return relevant.some((s) => s.status === "on" || (oneAgent && s.status === "on-elsewhere"));
          // A moved folder is itself off, including when no agent Packdeck found reads it. One agent may still load the
          // skill from another folder, so it is asked for its own state.
          if (filters.status === "off") return !oneAgent && item.quarantined || relevant.some((s) => s.status === "off-packdeck" || s.status === "off-external" || s.status === "quarantined");
          if (filters.status === "external-off") return relevant.some((s) => s.status === "off-external");
          return true;
        });
      }
      return items;
    },
    toggleInstalledSkill(input: { packId: string; relativePath: string; harness?: HarnessId | "all"; enabled: boolean; anyway?: boolean }, lookup = switchLookup()): ApplyReport {
      assertOpen(input.packId);
      const items = lookup.inventory();
      const item = items.find((entry) => entry.packId === input.packId && entry.relativePath === input.relativePath);
      if (!item) throw new PackdeckError(`no installed skill at ${input.packId}:${input.relativePath}`, "NOT_FOUND");
      if (input.harness && input.harness !== "all") {
        const state = item.states.find((s) => s.harness === input.harness);
        if (!state && absentAgents(options.homes).has(input.harness)) throw notFound(input.harness);
        if (!state) throw new PackdeckError(`${item.name} is not loaded by ${input.harness}`, "REFUSED");
        return engine.skillSwitchMany([{ packId: item.packId, relativePath: item.relativePath, name: item.name, harness: input.harness, enabled: input.enabled, anyway: input.anyway }], lookup);
      }
      const toggleable = item.states.filter((s) => switchable(s, input.enabled, input.anyway));
      if (!item.states.length && item.quarantined && input.enabled) {
        return engine.skillSwitchMany([{ packId: item.packId, relativePath: item.relativePath, name: item.name, enabled: true }], lookup);
      }
      if (!item.states.length) throw noReader(item.name);
      if (toggleable.length === 0 && !(input.enabled && item.states.every((s) => isAsAsked(item, s, true)))) throw readOnly(item, input.enabled);
      const report = engine.skillSwitchMany(
        toggleable.map((s) => ({ packId: item.packId, relativePath: item.relativePath, name: item.name, harness: s.harness, enabled: input.enabled, anyway: input.anyway })),
        lookup,
      );
      const left = item.quarantined && input.enabled
        ? restoredLeft([item])
        : notSwitched(item.name, item.states.filter((s) => !toggleable.includes(s) && !isAsAsked(item, s, input.enabled)));
      return { ...report, effects: [...new Set([...report.effects, ...left])] };
    },
    toggleInstalledMany(input:
      | { items: Array<{ expect?: string; packId: string; relativePath: string; harness?: HarnessId | "all" }>; enabled: boolean; anyway?: boolean }
      | { names: string[]; pack?: string; path?: string; harness?: HarnessId | "all"; enabled: boolean; anyway?: boolean },
      lookup = switchLookup(),
      singleName?: string,
      library?: LibraryChange,
    ): ApplyReport {
      const inventory = lookup.inventory();
      // Resolve command-line names here too: a separate inventory request would lose the first folder identities.
      const named = "names" in input ? namedItems(inventory, input) : [];
      const requested = "items" in input ? input.items : named.map(({ packId, relativePath }) => ({ packId, relativePath, harness: input.harness }));
      // A skill moved out of a folder that is closed now is still listed, so it can be asked for beside others.
      const items = requested.filter((item) => !closedRoot(item.packId));
      const missing = absentAgents(options.homes);
      for (const req of items) if (req.harness && req.harness !== "all" && missing.has(req.harness)) throw notFound(req.harness);
      const ops: Array<{ packId: string; relativePath: string; name: string; harness?: HarnessId; enabled: boolean; anyway?: boolean }> = [];
      const asked: Array<{ item: InstalledSkillView; states: HarnessSkillState[] }> = [];
      const restored: InstalledSkillView[] = [];
      const reportRestored = input.enabled && (("names" in input && !oneAgent(input)) || Boolean(singleName));
      for (const req of items) {
        const item = inventory.find((entry) => entry.packId === req.packId && entry.relativePath === req.relativePath);
        if (!item) continue;
        if (!input.enabled && item.system && !req.harness) continue;
        if (reportRestored && item.quarantined && (!req.harness || req.harness === "all")) restored.push(item);
        if (!item.states.length && item.quarantined && input.enabled && (!req.harness || req.harness === "all")) {
          ops.push({ packId: item.packId, relativePath: item.relativePath, name: item.name, enabled: true });
          continue;
        }
        const states = req.harness && req.harness !== "all" ? item.states.filter((s) => s.harness === req.harness) : item.states;
        if (states.length) asked.push({ item, states: states.filter((s) => !switchable(s, input.enabled, input.anyway)) });
        for (const s of states) if (switchable(s, input.enabled, input.anyway)) {
          ops.push({ packId: item.packId, relativePath: item.relativePath, name: item.name, harness: s.harness, enabled: input.enabled, anyway: input.anyway });
        }
      }
      const blocked = singleName ? asked.flatMap(({ item, states }) => states.filter((s) => !isAsAsked(item, s, input.enabled))) : [];
      const left = "names" in input
        ? checkNamed(named, input, ops)
        : singleName
          ? notSwitched(singleName, blocked)
          : leftOut(asked, input.enabled);
      if (ops.length === 0) {
        // checkNamed has stopped a name that no agent can switch, so one that comes this far is as asked for each that can.
        if ("items" in input && !library && requested.length === 1 && items[0]?.harness === "all") {
          const single = inventory.find((entry) => entry.packId === items[0].packId && entry.relativePath === items[0].relativePath);
          if (single && !single.states.length) throw noReader(single.name);
          if (single && !(input.enabled && single.states.every((s) => isAsAsked(single, s, true)))) throw readOnly(single, input.enabled);
        }
        if (singleName && !library && blocked.length) {
          const hasUnreadable = asked.some(({ item, states }) => Boolean(item.unreadable) && states.some((s) => !isAsAsked(item, s, input.enabled)));
          throw refuseNotSwitched(singleName, blocked, hasUnreadable);
        }
        if (!library) return { clashes: clashes(options.home), effects: left, commands: [] };
      }
      let report: ApplyReport;
      try {
        report = engine.skillSwitchMany(ops, lookup, library);
      } catch (error) {
        // One skill asked for by name stays an error. The rest is reported: the app's selection has library skills to
        // switch after these.
        if (!(error instanceof SkillStaysOnError) || ("names" in input && requested.length === 1)) throw error;
        report = { clashes: clashes(options.home), effects: error.reasons.map((reason) => `${reason}.`), commands: [] };
      }
      return { ...report, effects: [...new Set([...report.effects, ...left, ...restoredLeft(restored)])] };
    },
    addCustomSkillRoot(folderPath: string) {
      const resolved = path.resolve(folderPath);
      if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
        throw new PackdeckError(`Folder does not exist: ${folderPath}`, "NOT_FOUND");
      }
      const existingRoots = [
        options.home,
        options.homes.claude,
        options.homes.codex,
        options.homes.gemini,
        options.homes.grok,
        ...(options.homes.pi ? [options.homes.pi] : []),
        ...registry().all.map((r) => path.resolve(r.path)),
      ];
      if (existingRoots.some((root) => pathsOverlap(resolved, root))) {
        throw new PackdeckError(`Custom folder overlaps an existing Packdeck or agent folder: ${resolved}`, "CONFLICT");
      }
      const current = loadSettings(options.home);
      const existing = current.customSkillRoots ?? [];
      const slug = path.basename(resolved).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "folder";
      let id = `custom-${slug}`;
      let n = 2;
      while (options.homes.skillRoots.some((r) => r.id === id) || existing.some((r) => r.id === id)) {
        id = `custom-${slug}-${n++}`;
      }
      checkPackSlot(options.home, `installed:${id}`, true, resolved);
      const next = [...existing, { id, path: resolved }];
      saveSettings(options.home, { ...current, customSkillRoots: next });
      baseHomes.skillRoots.push({ id, path: resolved, harnesses: ["custom"], configHarnesses: [], custom: true });
      refreshAgents();
      return engine.scan();
    },
    removeCustomSkillRoot(id: string) {
      if (loadQuarantine(options.home).some((entry) => entry.rootId === id)) {
        throw new PackdeckError(`Restore quarantined skills in ${id} before removing the folder`, "REFUSED");
      }
      const current = loadSettings(options.home);
      const existing = current.customSkillRoots ?? [];
      const next = existing.filter((r) => r.id !== id);
      saveSettings(options.home, { ...current, customSkillRoots: next });
      baseHomes.skillRoots = baseHomes.skillRoots.filter((r) => r.id !== id || !r.custom);
      refreshAgents();
      return engine.scan();
    },
    read(packId: string, skillName: string, file?: string, relativePath?: string, studioKey?: string): { files: string[]; text?: string } {
      const skill = findSkill(packId, skillName, relativePath, studioKey);
      const files = listSkillFiles(skill.directory);
      // Checked before a linked SKILL.md is added: no link in an added Agent's folders is read.
      if (file && packId.startsWith("installed:agent-") && !files.includes(file)) throw new PackdeckError("not a plain file in the Agent skill", "REFUSED");
      // The list passes over links, and a SKILL.md can be one. One that leads nowhere is listed too, so that reading it says so.
      if (!files.includes("SKILL.md") && fs.lstatSync(path.join(skill.directory, "SKILL.md"), { throwIfNoEntry: false })?.isSymbolicLink()) {
        files.push("SKILL.md");
        files.sort();
      }
      if (!file) return { files };
      return { files, text: readSkillFile(skill.directory, file, linksBefore(readableQuarantine(options.home))) };
    },
    status() {
      const settings = loadSettings(options.home);
      const { profiles, error: profilesError } = readProfiles(options.home);
      const { switches, error: switchesError } = readSwitches(options.home);
      const { error: stateError } = readState(options.home);
      const held = loadHeldNames(options.home, profiles);
      const hasWhole = profiles.some((profile) => profile.members.some((member) => isWholePackMember(member) && member.packId.startsWith("installed:")));
      const packs = held.length > 0 || hasWhole ? loadPacks(options.home) : [];
      const { goneNames, unopenedWholeFolders } = hasWhole ? wholeFolderStatus(profiles, packs, held, currentHomes()) : { goneNames: [], unopenedWholeFolders: [] };
      return {
        profiles,
        ...(profilesError ? { profilesError } : {}),
        // Skills gone from a folder a profile holds whole, whose names it still keeps.
        goneNames,
        // Whole installed folders held by a profile that Packdeck could not open, so their kept names stay taken.
        unopenedWholeFolders,
        clashes: clashes(options.home, profiles, switches),
        switches,
        ...(switchesError ? { switchesError } : {}),
        ...(stateError ? { stateError } : {}),
        tags: loadTags(options.home),
        singleSkillSwitch: settings.singleSkillSwitch,
        ...(settings.packUpdates ? { packUpdates: settings.packUpdates } : {}),
        batchLibrarySwitch: settings.batchLibrarySwitch ?? "on",
        customSkillRoots: settings.customSkillRoots ?? [],
        agentDraftSave: settings.agentDraftSave ?? "app",
        withdrawBeforeRemoval: settings.withdrawBeforeRemoval ?? "on",
        askPanel: settings.askPanel ?? "dock",
        liveReply: settings.liveReply ?? "thread",
        loadoutView: settings.loadoutView ?? "off",
        packageRunners: settings.packageRunners ?? "off",
        grokDedupeMode: settings.grokDedupeMode ?? "smart-omission",
      };
    },
    grokDedupeMode(): GrokDedupeMode {
      return loadSettings(options.home).grokDedupeMode ?? "smart-omission";
    },
    setGrokDedupeMode(mode: GrokDedupeMode): ApplyReport {
      if (mode !== "smart-omission" && mode !== "disable-compat") {
        throw new PackdeckError("grok-dedupe needs smart-omission or disable-compat", "INVALID_USAGE");
      }
      return locked(() => {
        const { base } = publicationHome(options.home);
        const before = loadSettings(base);
        saveSettings(base, { ...before, grokDedupeMode: mode });
        try {
          return leavingClosed(() => apply(options.home, options, { plugins: { base } }), named,
            (once) => `it saved the setting but changed nothing there. ${once}, run packdeck dedupe --fix.`);
        } catch (error) {
          saveSettings(base, before);
          throw error;
        }
      });
    },
    dedupe(opts?: { fix?: boolean; verifyGrok?: boolean; grokBin?: string; unopened?: DiscoverOptions["unopened"]; unopenedPlugin?: UnopenedPlugin; forecastFix?: boolean }): DedupeReport & { applied?: ApplyReport; fixRefused?: boolean } {
      const current = { ...options, ...effectiveHomes() };
      let fix: ReturnType<typeof draftDedupeFix> | undefined;
      if (opts?.forecastFix) {
        try {
          // The Library reads a file it cannot parse as an empty one, but the fix stops there.
          fix = collectingSettingsErrors(undefined, () => leavingClosed(() => draftDedupeFix(options.home, current), (drafted) => drafted));
        } catch { /* Any refusal hides the button everywhere; a run of the fix is what names it. */ }
      }
      const copyChange = opts?.forecastFix ? dedupeCopyChange(fix) : undefined;
      const check = (homes: Homes) => runDedupeCheck(options.home, homes, {
        verifyGrok: opts?.verifyGrok,
        grokBin: opts?.grokBin,
        unopened: opts?.unopened,
        unopenedPlugin: opts?.unopenedPlugin,
        copyChange,
        previewFix: fix && (() => previewDedupeApply(options.home, current, fix)),
      });
      // The desktop snapshot already names unopened folders and shares its scan with the rest of the Library.
      // A standalone report needs its own warnings, not a clean bill of health for a partial scan; runDedupeCheck leaves
      // out absent agents, including any whose own folder is closed, while leavingOut skips the closed folders themselves.
      // Only actually closed folders belong here: a gone or replaced recovery folder is not unreadable.
      if (!opts?.fix && !isShowing()) {
        const homes = registry().homes;
        const agents = closedAgentFolders(homes);
        const subagents = closedSubagentFolders(homes).filter((folder) => !insideClosed(agents, folder.path));
        const closed = [...agents, ...subagents];
        if (closed.length) {
          const report = leavingOut(closed, () => check(homes));
          for (const folder of closed) report.warnings.push({
            code: "unreadable-path", path: folder.path, message: `${folder.path} could not be read (${folder.error.code ?? "error"})`,
          });
          return { ...report, clean: false };
        }
      }
      if (!opts?.fix) return { ...check(registry().homes), ...(opts?.forecastFix ? { fixRefused: !fix } : {}) };
      let left: ClosedFolder[] = [];
      const applied = locked(() => leavingClosed((closed) => {
        left = closed;
        assertPluginsOpen(options.home, registry().homes, antigravitySwitchPreview);
        return apply(options.home, options);
      }, named, (once) => `it changed nothing there and kept its record of what it wrote there. ${once}, run packdeck dedupe --fix again.`));
      // Only the folders the fix named are left out, so one that closed since then stops the check by name. The writer
      // can omit recorded duplicates for a closed agent, but the report cannot check what that agent currently loads.
      const report = leavingOut(left, () => check(registry().homes));
      const warnings = applied.effects.length
        ? report.warnings.map((warn) => closedPluginWarningCovered(warn, applied.effects) ? { ...warn, inEffects: true as const } : warn)
        : report.warnings;
      return { ...report, warnings, applied };
    },
    loadout(opts?: { workspaceDir?: string; pendingReloads?: string[] }): LoadoutReport {
      const expanded = auditWorkspace(opts?.workspaceDir, os.homedir());
      return computeLoadout(registry().homes, options.home, {
        ...(expanded ? { workspaceDir: expanded } : {}),
        ...(opts?.pendingReloads?.length ? { pendingReloads: opts.pendingReloads } : {}),
      });
    },
    grokSkillsOff() {
      return grokSkillsOff(options.home, options);
    },
    antigravityExcludes() {
      return antigravityExcludes(options.homes);
    },
    agentDraftSave(): "app" | "typed-name" {
      return loadSettings(options.home).agentDraftSave ?? "app";
    },
    setAgentDraftSave(mode: "app" | "typed-name"): { agentDraftSave: "app" | "typed-name" } {
      if (mode !== "app" && mode !== "typed-name") throw new PackdeckError("agent draft saving needs app or typed-name", "INVALID_USAGE");
      saveSettings(options.home, { ...loadSettings(options.home), agentDraftSave: mode });
      return { agentDraftSave: mode };
    },
    setLiveReply(place: "thread" | "tab"): { liveReply: "thread" | "tab" } {
      if (place !== "thread" && place !== "tab") throw new PackdeckError("the live reply place needs thread or tab", "INVALID_USAGE");
      saveSettings(options.home, { ...loadSettings(options.home), liveReply: place });
      return { liveReply: place };
    },
    setLoadoutView(enabled: boolean): { loadoutView: "on" | "off" } {
      const loadoutView = enabled ? "on" : "off";
      saveSettings(options.home, { ...loadSettings(options.home), loadoutView });
      return { loadoutView };
    },
    setPackUpdates(enabled: boolean) {
      return locked(() => {
        const packUpdates = enabled === true ? "on" : "off";
        saveSettings(options.home, { ...loadSettings(options.home), packUpdates });
        return { packUpdates };
      });
    },
    // Without approved, a pack whose files would differ is left alone and its review is returned.
    update(id: string, approved?: string) {
      return updatePack(options.home, id, locked, reservedRoots, (source, kind) => {
        if (kind === "link") assertLinkSourceOn(source);
        else assertOn(`link-source:${kind}`, "Links from this kind of source");
      }, options.network, () => options.homes, approved);
    },
    setBatchLibrarySwitch(enabled: boolean): { batchLibrarySwitch: "on" | "off" } {
      const before = loadSettings(options.home);
      const next = enabled ? "on" : "off";
      saveSettings(options.home, { ...before, batchLibrarySwitch: next });
      return { batchLibrarySwitch: next };
    },
    setAskPanel(place: "dock" | "studio"): { askPanel: "dock" | "studio" } {
      if (place !== "dock" && place !== "studio") throw new PackdeckError("Ask Packdeck opens as dock or studio", "INVALID_USAGE");
      saveSettings(options.home, { ...loadSettings(options.home), askPanel: place });
      return { askPanel: place };
    },
    setWithdrawBeforeRemoval(enabled: boolean): { withdrawBeforeRemoval: "on" | "off" } {
      const next = enabled ? "on" : "off";
      saveSettings(options.home, { ...loadSettings(options.home), withdrawBeforeRemoval: next });
      return { withdrawBeforeRemoval: next };
    },
    setPackageRunners(enabled: boolean): (ApplyReport | { effects: string[] }) & { packageRunners: "on" | "off" } {
      const next = enabled === true ? "on" : "off";
      const destination = publicationHome(options.home);
      const { base } = destination;
      saveSettings(base, { ...loadSettings(base), packageRunners: next });
      if (next === "on") return { packageRunners: next, effects: [] };
      const approvals = loadApprovals(base);
      const runnerPartIds = new Set<string>();
      for (const pack of publicationPacks(base, options.home)) {
        for (const rootParts of packParts(packFilesRoot(base, pack.id), pack, undefined, { allowPackageRunners: false })) {
          for (const part of [...rootParts.hooks, ...rootParts.servers]) {
            if (part.packageRunner !== undefined) runnerPartIds.add(part.id);
          }
        }
      }
      const removed = approvals.filter((approval) => runnerPartIds.has(approval.id));
      if (removed.length === 0) return { packageRunners: next, effects: [] };
      const kept = approvals.filter((approval) => !runnerPartIds.has(approval.id));
      const removedPackIds = new Set(removed.map((approval) => approval.packId));
      const removedIds = new Set(removed.map((approval) => approval.id));
      // The setting is already saved, so profiles that cannot be read are named by the refresh below.
      const holds = readProfiles(base).profiles.some((profile) =>
        profile.on &&
        profile.members.some((member) =>
          (removedPackIds.has(member.packId) && isWholePackMember(member)) ||
          ((member.kind === "hook" || member.kind === "mcp") && member.memberId !== undefined && removedIds.has(member.memberId)),
        ),
      );
      saveApprovals(base, kept);
      const refreshed = besideLost(() => refreshWithdrawnApprovals(
        options,
        destination,
        kept,
        holds,
        `Packdeck turned off package runners and withdrew ${removed.length} approval(s), but could not refresh the agents' copies`,
      ));
      return { packageRunners: next, ...refreshed };
    },
    bindSettingsHookTags(hooks: HookRecord[], tags: Record<string, string[]>) {
      if (!Object.keys(tags).some((key) => key.startsWith("hook:"))) return tags;
      const sourceHooks = rawHooksForSnapshot.get(hooks) ?? hooks;
      if (!hasBindableHookTags(tags, sourceHooks)) return tags;
      return locked(() => {
        const current = loadTags(options.home);
        const freshHooks = scanHooks(options.homes, options.home);
        if (!hasBindableHookTags(current, freshHooks)) return current;
        bindHookTags(current, freshHooks);
        saveTags(options.home, current);
        return current;
      });
    },
    setTags(key: string, tags: string[]) {
      if (!key || key.trim() !== key) throw new PackdeckError("invalid skill key", "INVALID_USAGE");
      if (!Array.isArray(tags)) throw new PackdeckError("tags must be a list", "INVALID_USAGE");
      const current = loadTags(options.home);
      const [k] = tagKeys([key], current);
      const normalized = normalizeTags(tags);
      if (normalized.length > 0) current[k] = normalized;
      else delete current[k];
      saveTags(options.home, current);
      const allTags = loadTags(options.home);
      return { key: k, tags: allTags[k] ?? [], allTags };
    },
    batchTags(keys: string[], ops: { add?: string[]; remove?: string[]; set?: string[] }) {
      if (!Array.isArray(keys)) throw new PackdeckError("keys must be a list", "INVALID_USAGE");
      if (keys.some((key) => typeof key !== "string" || !key || key.trim() !== key)) throw new PackdeckError("invalid skill key", "INVALID_USAGE");
      if (keys.length === 0) throw new PackdeckError("select at least one skill", "INVALID_USAGE");
      const current = loadTags(options.home);
      const uniqueKeys = [...new Set(tagKeys(keys, current))];
      if (ops.set !== undefined) {
        if (!Array.isArray(ops.set)) throw new PackdeckError("tags must be a list", "INVALID_USAGE");
        const normalized = normalizeTags(ops.set);
        for (const k of uniqueKeys) {
          if (normalized.length > 0) current[k] = normalized;
          else delete current[k];
        }
      } else {
        const toAdd = normalizeTags(ops.add ?? []);
        const toRemove = new Set(normalizeTags(ops.remove ?? []).map((item) => item.toLowerCase()));
        for (const k of uniqueKeys) {
          const next = mergeTags(current[k] ?? [], toAdd, toRemove);
          if (next.length > 0) current[k] = next;
          else delete current[k];
        }
      }
      saveTags(options.home, current);
      return { keys: uniqueKeys, updated: uniqueKeys.length, allTags: loadTags(options.home) };
    },
    setSingleSkillSwitch(enabled: boolean): ApplyReport {
      const { base } = publicationHome(options.home);
      const before = loadSettings(base);
      const next = enabled ? "on" : "off";
      saveSettings(base, { ...before, singleSkillSwitch: next });
      try {
        return leavingClosed(
          () => apply(options.home, options, { plugins: { base } }),
          named,
          (once) => `it saved the setting, changed nothing there and kept its record of what it wrote there. ${once}, your next profile switch brings it up to date.`,
        );
      } catch (error) {
        saveSettings(base, before);
        throw error;
      }
    },
    fingerprint() {
      return fingerprint(registry().homes.skillRoots);
    },
    readPanelHooks(
      unopened: DiscoverOptions["unopened"],
      rejectedAntigravityFile?: (issue: AntigravityHookFileRejection) => void,
    ) {
      const finish = readHooks(options.homes, options.home, { unopened, rejectedAntigravityFile });
      return (harnesses?: DedupeReport["harnesses"]) => {
        const all = finish(harnesses && {
          harnesses,
          // Without agent commands the generated plugin changes but Codex's cache does not.
          installsInCodex: Boolean(options.registerWithCli && options.runner) && harnesses.some(({ harness }) => harness === "codex"),
        });
        const mapped = all.map(publicHookRecord);
        rawHooksForSnapshot.set(mapped, all);
        return mapped;
      };
    },
    hooks(
      filters?: { harness?: HarnessId; sourceKind?: HookRecord["sourceKind"]; event?: string },
      unopened?: DiscoverOptions["unopened"],
      rejectedAntigravityFile?: (issue: AntigravityHookFileRejection) => void,
      unopenedPlugins?: UnopenedHookPlugin,
    ): HookRecord[] {
      const all = scanHooks(options.homes, options.home, { unopened, unopenedPlugins, rejectedAntigravityFile });
      if (!filters) return all.map(publicHookRecord);
      return all.filter((item) => {
        if (filters.harness && !item.harnesses.includes(filters.harness)) return false;
        if (filters.sourceKind && item.sourceKind !== filters.sourceKind) return false;
        if (filters.event && item.event.toLowerCase() !== filters.event.toLowerCase()) return false;
        return true;
      }).map(publicHookRecord);
    },
    readHook(id: string, unopened?: DiscoverOptions["unopened"]): HookSourceRead {
      return readHookSource(options.homes, options.home, id, unopened);
    },
    previewHookTest(id: string, hookOptions: HookTestOptions = {}): HookTestPreview {
      return previewHookTest(options.homes, options.home, id, {
        ...hookOptions,
        baseEnv: hookOptions.baseEnv ?? options.crewEnv,
      });
    },
    runHookTest(id: string, hookOptions: HookRunOptions = {}): Promise<HookTestResult> {
      return runHookTest(options.homes, options.home, id, {
        ...hookOptions,
        baseEnv: hookOptions.baseEnv ?? options.crewEnv,
      });
    },
    hookGuardrails(id: string, unopened?: DiscoverOptions["unopened"]) {
      return hookGuardrails(options.homes, options.home, id, unopened);
    },
    saveHookGuardrail(id: string, input: HookGuardrailInput) {
      return draftStep("save a hook guardrail", () => saveHookGuardrail(options.homes, options.home, id, input, options.crewEnv));
    },
    removeHookGuardrail(id: string, caseId: string) {
      return draftStep("remove a hook guardrail", () => {
        removeHookGuardrail(options.homes, options.home, id, caseId);
        return { removed: true };
      });
    },
    previewHookGuardrails(id: string) {
      return previewHookGuardrails(options.homes, options.home, id, options.crewEnv);
    },
    verifyHookGuardrails(id: string, previewHash: string, signal?: AbortSignal) {
      return verifyHookGuardrails(options.homes, options.home, id, previewHash, signal, options.crewEnv);
    },
    toggleHook(id: string, enabled: boolean, harness?: HarnessId, approvalHash?: string, mode?: HookSwitchMode): HookToggleResult {
      return toggleHook(options.home, options, id, enabled, harness, {
        allowPart: (partId, hash) => engine.allowPart(partId, hash),
        denyPart: (partId) => engine.denyPart(partId),
        ...(approvalHash ? { approvalHash } : {}),
      }, mode);
    },
    toggleHooksMany(items: (HookBatchItem & { expect?: string })[], mode?: { askShared: true }): HooksToggleManyResult {
      return toggleHooksMany(options.home, options, items, {
        allowPart: (partId, hash) => engine.allowPart(partId, hash),
        denyPart: (partId) => engine.denyPart(partId),
      }, mode);
    },
    // Several hooks a command names: all are switched, or none.
    switchNamedHooks(ids: string[], enabled: boolean, harness?: HarnessId) {
      return switchNamedHooks(options.home, options, ids, enabled, harness, (kept, withdrawn, destination) =>
        refreshWithdrawnApprovals(options, destination, kept, holdsParts(readProfiles(destination.base).profiles, withdrawn), "Packdeck took the yeses back, but could not refresh the agents' copies"));
    },
    readPanelAgents(unopened: DiscoverOptions["unopened"]) {
      const records = scanAgents(options.homes, options.home, { unopened });
      return (warnings: DedupeReport["warnings"] = []): AgentRecord[] => {
        markRemovableAgentLoads(records, warnings);
        return records;
      };
    },
    agents(filters?: { harness?: HarnessId; sourceKind?: AgentRecord["sourceKind"]; agentKind?: AgentRecord["agentKind"] }, unopened?: DiscoverOptions["unopened"]): AgentRecord[] {
      const all = scanAgents(options.homes, options.home, { unopened });
      if (!filters) return all;
      return all.filter((item) => {
        if (filters.harness && !item.harnesses.includes(filters.harness)) return false;
        if (filters.sourceKind && item.sourceKind !== filters.sourceKind) return false;
        if (filters.agentKind && item.agentKind !== filters.agentKind) return false;
        return true;
      });
    },
    readAgent(id: string, unopened?: DiscoverOptions["unopened"]): AgentSourceRead {
      return readAgentSource(options.homes, options.home, id, unopened);
    },
    toggleAgent(id: string, enabled: boolean, harness?: HarnessId, mode?: "named", told?: HarnessId[]): AgentToggleResult {
      return toggleAgent(options.home, options, id, enabled, harness, mode, told);
    },
    toggleAgentsMany(items: Array<AgentSwitch & { expect?: string }>, mode?: "named") {
      return toggleAgentsMany(options.home, options, items, mode);
    },
    skillsKeptByPlugins(): KeptByPlugin[] {
      const packs = loadPacks(options.home);
      // The window asks for this, and only a plugin's origin comes from state.json, so a damaged one changes nothing here.
      return skillsKeptByPlugins(options.homes, packs, readSwitches(options.home).switches, discoverTakeovers(options.homes, packs), readState(options.home).state);
    },
    nativePlugins(): NativePluginReport {
      return scanNativePlugins(options.homes, options.home);
    },
    instructions(): InstructionsDriftReport {
      return scanInstructionsAndRules(options.homes);
    },
    previewMcpTranslation(bytes: Buffer) {
      return previewMcpTranslation(bytes, options);
    },
    applyMcpTranslation(bytes: Buffer, approved: string) {
      return applyMcpTranslation(bytes, approved, options);
    },
    mcpSnapshot() {
      const ctx = createMcpAuditContext(options.homes, options.home);
      return scanMcpAndPartSummaries(options.homes, options.home, ctx);
    },
    snapshotDrift(installed: InstalledSkillView[]) {
      return computeSnapshotDrift(registry().homes, installed);
    },
    health(only: { folders?: boolean } = {}): HealthReport {
      return computeHealth(options.homes, options.home, only);
    },
    mcpServers(filters?: { harness?: HarnessId; sourceKind?: McpServerRecord["sourceKind"]; transport?: McpServerRecord["transport"] }): McpServerRecord[] {
      const all = scanMcpServers(options.homes, options.home);
      if (!filters) return all;
      return all.filter((item) => {
        if (filters.harness && !item.harnesses.includes(filters.harness)) return false;
        if (filters.sourceKind && item.sourceKind !== filters.sourceKind) return false;
        if (filters.transport && item.transport !== filters.transport) return false;
        return true;
      });
    },
    readMcpServer(id: string): McpSourceRead {
      return readMcpServerSource(options.homes, options.home, id);
    },
    toggleMcpServer(id: string, enabled: boolean, harness?: HarnessId, approvalHash?: string): McpToggleResult {
      return toggleMcpServer(options.home, options, id, enabled, harness, {
        allowPart: (partId, hash) => engine.allowPart(partId, hash),
        denyPart: (partId) => engine.denyPart(partId),
        ...(approvalHash ? { approvalHash } : {}),
      });
    },
    toggleMcpServersMany(items: Array<{ id: string; expect?: string; enabled: boolean; harness?: HarnessId; approvalHash?: string }>) {
      return toggleMcpServersMany(options.home, options, items, {
        allowPart: (partId, hash) => engine.allowPart(partId, hash),
        denyPart: (partId) => engine.denyPart(partId),
      });
    },
    commands(filters?: { harness?: HarnessId; sourceKind?: SlashCommandRecord["sourceKind"] }, unopened?: DiscoverOptions["unopened"]): SlashCommandRecord[] {
      const all = scanCommands(options.homes, options.home, { unopened });
      if (!filters) return all;
      return all.filter((item) => {
        if (filters.harness && !item.harnesses.includes(filters.harness)) return false;
        if (filters.sourceKind && item.sourceKind !== filters.sourceKind) return false;
        return true;
      });
    },
    // The files and folders that keep parts of one kind out of its list, for the same filters that list takes.
    unreadPackFiles(filters: { kind: PartKind; harness?: HarnessId; sourceKind?: "installed" | "library" | "policy"; agentKind?: AgentKind }): UnreadPackFile[] {
      if (filters.sourceKind && filters.sourceKind !== "library") return [];
      if (filters.agentKind && filters.agentKind !== "agent") return [];
      if (filters.harness && !libraryHarnesses()[filters.kind].includes(filters.harness)) return [];
      const allowPackageRunners = packageRunnersAllowed(options.home);
      return loadPacks(options.home)
        .flatMap((pack) => packParts(packFilesRoot(options.home, pack.id), pack, undefined, { allowPackageRunners }).unreadFiles)
        .filter((item) => item.kinds.includes(filters.kind));
    },
    readCommand(id: string): CommandSourceRead {
      return readCommandSource(options.homes, options.home, id);
    },
    toggleCommand(id: string, enabled: boolean): CommandToggleResult {
      return toggleCommand(options.home, options, id, enabled);
    },
    toggleCommandsMany(items: Array<{ id: string; expect?: string; enabled: boolean }>) {
      return toggleCommandsMany(options.home, options, items);
    },
    terminalEnvironment(detectOpts: TerminalDetectOptions = {}): TerminalEnvironment {
      return getTerminalEnvironment({ env: crewEnv, ...detectOpts });
    },
    previewTerminalLaunch(
      input: TerminalLaunchPreviewInput,
      detectOpts: TerminalDetectOptions = {},
    ): TerminalLaunchPreview {
      if (!input || typeof input !== "object") throw new PackdeckError("terminal launch preview needs a target", "INVALID_USAGE");
      const resolved = resolveTerminalLaunchTarget(input.target);
      return buildTerminalLaunchPreview({
        env: crewEnv,
        ...detectOpts,
        targetInfo: resolved.targetInfo,
        inactiveHintForHarness: resolved.inactiveHintForHarness,
        profileCommand: resolved.profileCommand,
        ...(input.harness !== undefined ? { harness: input.harness } : {}),
        ...(input.cwd !== undefined ? { cwd: input.cwd } : {}),
        ...(input.prompt !== undefined ? { prompt: input.prompt } : {}),
        ...(input.command !== undefined ? { command: input.command } : {}),
        ...(input.terminalId !== undefined ? { terminalId: input.terminalId } : {}),
      });
    },
    // Writes the files a profile terminal's command reads, so the command then runs as previewed. A refusal writes nothing.
    prepareProfileTerminal(name: string, harness: string, cwd: string): void {
      const agent = normalizeTerminalHarnessId(harness);
      if (!agent) throw new PackdeckError("Packdeck can open a profile in Claude Code or Codex only.", "INVALID_USAGE");
      const result = windowFor(name, agent, cwd, true);
      if (result.blocked) throw new PackdeckError(result.blocked, blockedCodeOf(result) ?? "REFUSED");
    },
    async launchTerminalTest(
      input: TerminalLaunchRunInput,
      runOpts: TerminalDetectOptions & { spawnFn?: TerminalSpawnFn } = {},
    ): Promise<TerminalLaunchResult> {
      if (!input || typeof input !== "object") throw new PackdeckError("terminal launch needs a target", "INVALID_USAGE");
      const resolved = resolveTerminalLaunchTarget(input.target);
      return await executeTerminalLaunch({
        env: crewEnv,
        ...runOpts,
        targetInfo: resolved.targetInfo,
        inactiveHintForHarness: resolved.inactiveHintForHarness,
        profileCommand: resolved.profileCommand,
        confirmed: input.confirmed,
        previewHash: input.previewHash,
        ...(input.harness !== undefined ? { harness: input.harness } : {}),
        ...(input.cwd !== undefined ? { cwd: input.cwd } : {}),
        ...(input.prompt !== undefined ? { prompt: input.prompt } : {}),
        ...(input.command !== undefined ? { command: input.command } : {}),
        ...(input.terminalId !== undefined ? { terminalId: input.terminalId } : {}),
      });
    },
    // The Claude Code mods of one library pack, or with no id those of every library pack and installed plugin.
    // unseen says where one may be that Packdeck does not look, with the folder when it could not open one.
    mods(filters: { packId?: string; harness?: HarnessId; sourceKind?: HookRecord["sourceKind"] } = {}): { mods: ListedMod[]; unseen: { warning: string; folder?: ClosedFolder }[] } {
      if (filters.harness && filters.harness !== "claude") return { mods: [], unseen: [] };
      const { packId, sourceKind } = filters;
      const library: ListedMod[] = sourceKind && sourceKind !== "library" ? [] : loadPacks(options.home)
        .filter((pack) => packId === undefined || pack.id === packId)
        // One pack is asked for after an add or update, whose answer names nothing else that could not be read.
        .flatMap((pack) => (packId === undefined ? modsBesideParts : packMods)(packFilesRoot(options.home, pack.id), pack));
      if (packId !== undefined || (sourceKind && sourceKind !== "installed")) return { mods: library, unseen: [] };
      const folders = new Map<string, ClosedFolder>();
      const report = scanNativePlugins(options.homes, options.home, (folder, warning) => folders.set(warning, folder));
      const installed = report.plugins.flatMap((plugin) => (plugin.mods ?? []).map((mod) => ({ ...mod, pluginId: plugin.pluginId, state: plugin.state })));
      // A caller that only shows names a closed ~/.claude itself, so the folders in it are not named again.
      return { mods: [...installed, ...library], unseen: closedWhileShowing(options.homes.claude) ? [] : (report.unseenMods ?? []).map((warning) => ({ warning, folder: folders.get(warning) })) };
    },
    // Every plugin part of the library's packs, or of the packs and individual hooks or agents one profile holds, with what each needs to run.
    parts(profileName?: string, opts?: { summary?: boolean }) {
      const packs = loadPacks(options.home);
      let chosen = packs;
      let profileFilter: {
        wholePackIds: Set<string>;
        selectedHookIds: Set<string>;
        selectedMcpIds: Set<string>;
        selectedAgents: ProfileMember[];
        selectedCommands: ProfileMember[];
        members: ProfileMember[];
      } | null = null;
      if (profileName !== undefined) {
        const profile = loadProfiles(options.home).find((item) => item.name === profileName);
        if (!profile) throw new PackdeckError(`no profile ${profileName}`, "NOT_FOUND");
        const wholePackIds = new Set(profile.members.filter(isWholePackMember).map((member) => member.packId));
        const selectedHookIds = new Set(profile.members.filter((member) => member.kind === "hook" && member.memberId).map((member) => member.memberId!));
        const selectedMcpIds = new Set(profile.members.filter((member) => member.kind === "mcp" && member.memberId).map((member) => member.memberId!));
        const selectedAgents = profile.members.filter((member) => member.kind === "agent");
        const selectedCommands = profile.members.filter((member) => member.kind === "command");
        const candidatePackIds = new Set([
          ...wholePackIds,
          ...profile.members
            .filter((member) => (member.kind === "hook" || member.kind === "agent" || member.kind === "mcp" || member.kind === "command") && !member.packId.startsWith("installed:"))
            .map((member) => member.packId),
        ]);
        chosen = packs.filter((pack) => candidatePackIds.has(pack.id));
        profileFilter = { wholePackIds, selectedHookIds, selectedMcpIds, selectedAgents, selectedCommands, members: profile.members };
      }
      const approvals = loadApprovals(options.home);
      const inventory: Inventory = new Map();
      const audited = activeCopies(options.home, options.homes, approvals, inventory);
      const active = audited.filter((item) => !item.kept);
      // Pausing Packdeck’s editor does not turn off a separately installed native plugin.
      const takeovers = discoverTakeovers({ ...options.homes, inactiveAgents: [] }, packs);
      const listed = new Set<string>();
      const allowPackageRunners = packageRunnersAllowed(options.home);
      // The picked commands and subagents the list shows, or names as ones it cannot show.
      const met = new Set<ProfileMember>();
      const picks = (members: ProfileMember[], matches: (member: ProfileMember) => boolean): boolean => {
        const picked = members.filter(matches);
        for (const member of picked) met.add(member);
        return picked.length > 0;
      };
      const rows = chosen.flatMap((pack) => {
        const filesRoot = packFilesRoot(options.home, pack.id);
        // An agent can run the pack's own installed plugin, parts included, without any yes given here.
        const native = takeovers.filter((item) => item.packId === pack.id).map(({ agent, pluginId }) => ({ agent, pluginId }));
        const isWhole = !profileFilter || profileFilter.wholePackIds.has(pack.id);
        const read = packParts(filesRoot, pack, inventory, { allowPackageRunners });
        const rootOf = (root: string) => path.relative(filesRoot, root).split(path.sep).join("/") || ".";
        const stem = (name: string) => name.replace(/\.md$/i, "");
        const picksCommand = (root: string, part: { name: string; file: string }) => (member: ProfileMember) =>
          member.packId === pack.id &&
          (member.memberId ? member.memberId === libraryCommandId(pack.id, root, part.file) : member.memberName?.toLowerCase() === stem(part.name).toLowerCase());
        const picksAgent = (file: string, agentName: string) => (member: ProfileMember) =>
          member.packId === pack.id &&
          (member.memberId === `library:${pack.id}:agent:${file}` || member.memberId === file || member.memberName?.toLowerCase() === agentName.toLowerCase());
        // The members that pick the command or subagent in a file that gave no bytes, which goes by its file's name.
        const pickedUnread = (root: string, part: UnreadPart): ProfileMember[] =>
          part.kind === "command" ? profileFilter!.selectedCommands.filter(picksCommand(rootOf(root), part)) : profileFilter!.selectedAgents.filter(picksAgent(part.name, stem(part.name)));
        const partRows = read.flatMap((parts) => {
          const root = rootOf(parts.root);
          const hooks = isWhole ? parts.hooks : parts.hooks.filter((part) => profileFilter!.selectedHookIds.has(part.id));
          const servers = isWhole ? parts.servers : parts.servers.filter((part) => profileFilter!.selectedMcpIds.has(part.id));
          const commands = isWhole ? parts.commands : parts.commands.filter((part) => picks(profileFilter!.selectedCommands, picksCommand(root, part)));
          const agents = isWhole
            ? parts.agents
            : parts.agents.filter((part) => picks(profileFilter!.selectedAgents, picksAgent(part.name, frontmatter(part.bytes.toString("utf8"), "name") ?? stem(part.name))));
          if (!isWhole) for (const part of parts.unread) for (const member of pickedUnread(parts.root, part)) met.add(member);
          for (const part of [...hooks, ...servers]) listed.add(part.id);
          const text = [...commands, ...agents].map((part) => ({
            kind: part.kind,
            packId: pack.id,
            root,
            name: part.name,
            file: part.file,
            // Declarations Packdeck can read are listed as hooks and tool servers of their own; the rest are left out.
            ...(part.written === null ? { notWritten: "its front matter is in a form Packdeck does not read" } : part.unreadable.length > 0 ? { leftOut: part.unreadable } : {}),
            loadedBy: PACKDECK_WRITES[part.kind],
          }));
          return [...text, ...[...hooks, ...servers].map((part) => describePart(part, approvals, active, native, opts?.summary === true))];
        });
        // Any other file or folder it could not read is listed too, unless every part picked that it may hold is shown, or
        // named as one the list cannot show. A folder it could not list may hold a plugin it cannot show, so the folder is
        // listed in its place.
        const missing = profileFilter?.members.filter((member) => member.packId === pack.id && !met.has(member) && !listed.has(member.memberId ?? "")) ?? [];
        const lost = read.unreadFiles.filter(({ is }) => is !== "part").flatMap((found) => {
          const kinds = found.kinds.filter((kind) => isWhole || missing.some((member) => (member.kind === "mcp" ? "server" : member.kind) === kind && unreadMayHold({ ...found, place: found.file }, kind, pack.id, member.memberId)));
          return kinds.length > 0 ? [{ found, kinds }] : [];
        });
        const unsearched = lost.filter(({ found }) => found.unlisted).map(({ found: { file } }) => ({ kind: "unsearched" as const, packId: pack.id, folder: file, reason: `${unlistedFolder(file)}, so what it holds cannot be shown` }));
        const unread = lost.filter(({ found }) => !found.unlisted).map(({ found, kinds }) => ({
          ...(found.is === "folder" || found.is === "part-folder" ? { kind: "unsearched" as const, packId: pack.id, folder: found.file } : { kind: "unread" as const, packId: pack.id, file: found.file }),
          reason: unreadPackFileReason(found, kinds),
        }));
        // A picked command or subagent under a manifest it could not read stays missing, since that manifest hides it too,
        // but its own file is known, so no other file may be it.
        const known = new Set(isWhole ? [] : read.unreadParts.flatMap(({ root, part }) => pickedUnread(root, part)));
        const unreadTexts = [...new Set(read.unreadParts
          .filter(({ root, part }) => isWhole || pickedUnread(root, part).length > 0 || missing.some((member) => !known.has(member) && unreadMayBe(part, member)))
          .map(({ found }) => found))]
          .map((found) => ({ kind: "unread" as const, packId: pack.id, file: found.file, reason: unreadPackFileReason(found) }));
        return [...partRows, ...unsearched, ...unread, ...unreadTexts];
      });
      // A copy can still hold a part whose pack or entry is gone, or one Packdeck cannot name; each is listed too, so
      // nothing an agent may run is missing from the list. A profile's list names only copies of that profile's plugin, and
      // a closed folder of copies, which may hold one.
      const slug = profileName === undefined ? null : pluginSlug(profileName);
      const unknown = unlistedParts(active.filter(({ id, where, copy, unopened, closed }) => !listed.has(id) && (slug === null || ((unopened || closed) && copy === undefined) || where.split(/[\\/]/).includes(slug))));
      // What is at a generated plugin's staging name is no copy agents load: it is listed as kept, with the
      // profile whose plugin that name is for.
      const kept = audited.filter((item) => item.kept && (slug === null || item.slug === slug));
      // A skill picked alone brings its pack's mod no more than the whole pack does, so every pack the profile takes from counts.
      // The app's summary has no rows for mods, matching the part summaries its snapshot carries.
      const mods = (opts?.summary ? [] : packs)
        .filter((pack) => !profileFilter || profileFilter.members.some((member) => member.packId === pack.id))
        .flatMap((pack) => modsBesideParts(packFilesRoot(options.home, pack.id), pack))
        .map((mod) => ({ kind: "mod" as const, ...mod, leftOut: MOD_LEFT_OUT }));
      return [...rows, ...mods, ...unknown, ...kept.map(({ id, where, unchecked }) => ({ id, kind: "kept" as const, status: "kept" as const, keptIn: [where], ...(unchecked ? { unchecked: true } : {}) }))];
    },
    // Records a person's yes to one hook or tool server, for the exact hash they were shown.
    allowPart(id: string, hash: string): ApplyReport | { effects: string[] } {
      const part = findPart(options.home, id);
      if (part.refused) throw new PackdeckError(`the ${part.label} cannot be switched on: ${part.refused}`, "REFUSED");
      if (part.hash !== hash) throw new PackdeckError(`the ${part.label} changed since it was shown; list it again`, "CONFLICT");
      const approvals = loadApprovals(options.home).filter((approval) => approval.id !== id);
      approvals.push(yesFor(part, new Date().toISOString()));
      const report = reapply(options, part.packId, approvals);
      dropRefusals(options.home, (refusal) => refusal.id === id);
      return report;
    },
    // One pack's whole list waiting for a yes, with what each part runs.
    packReview(packId: string): PackReview {
      return reading(() => packReview(options, packId));
    },
    // One yes for the picked parts of the list the person was shown, all recorded in one write.
    allowPack(packId: string, shown: ShownPart[], picked: string[]): ApplyReport | { effects: string[] } {
      const chosen = pickShown(reading(() => waitingParts(options, packId)).rows.map((row) => row.part), shown, picked);
      const at = new Date().toISOString();
      const approvals = loadApprovals(options.home).filter((approval) => !chosen.some((part) => part.id === approval.id));
      const report = reapply(options, packId, [...approvals, ...chosen.map((part) => yesFor(part, at))]);
      dropRefusals(options.home, (refusal) => chosen.some((part) => part.id === refusal.id));
      return report;
    },
    refusePack(packId: string, shown: ShownPart[], picked: string[]): { effects: string[] } {
      const chosen = pickShown(reading(() => waitingParts(options, packId)).rows.map((row) => row.part), shown, picked);
      const at = new Date().toISOString();
      const standing = loadRefusals(options.home).filter((refusal) => !chosen.some((part) => part.id === refusal.id));
      saveRefusals(options.home, [...standing, ...chosen.map((part) => ({ id: part.id, packId, hash: part.hash, at }))]);
      return { effects: [] };
    },
    denyPart(id: string): ApplyReport | { effects: string[] } {
      const destination = publicationHome(options.home);
      const approvals = loadApprovals(destination.base);
      const found = approvals.find((approval) => approval.id === id);
      if (!found) {
        // A yes an interrupted write took out of the ledger is not there to deny, yet finishing that write would bring it
        // back: deny keeps it from returning, for this one id only.
        if (releasePluginRecovery(destination.base, path.join(destination.base, "approvals.json"), [id])) {
          return { effects: [`${id} was taken out of the yes record by a write that was interrupted; Packdeck will not give it back when that write is finished`] };
        }
        throw new PackdeckError(`no yes recorded for ${id}`, "NOT_FOUND");
      }
      return reapply(options, found.packId, approvals.filter((approval) => approval.id !== id), destination);
    },
    // Returns notices for agent copies that still hold a hook or tool server. Quarantined skill folders go back after
    // the settings and plugins; a failure in any step after the settings and plugins keeps their notices beside it.
    // The plugin list and its change sets. Reading and checking take no lock; apply and undo run in the locked wrappers below.
    plugins: {
      list: () => listAll(options.home, pluginLibrary(readSwitches(options.home), readProfiles(options.home).profiles)),
      prepare: (set: unknown) => prepareLogos(parseChangeSet(set), options.network),
      check: (set: unknown) => checkSet(parseChangeSet(set)),
      // What is switched off, without reading the library.
      off: () => [...pluginEffects(options.home).off],
      // digest, when given, is the one the person was shown; id, when given, is the History entry they pressed Undo on.
      apply: (set: unknown, digest?: string) => applySet(parseChangeSet(set), digest),
      history: () => describeHistory(options.home),
      undo: undoSet,
    },
    // Sets a coding agent staged with packdeck plugins stage. Staging and reading take no lock; Apply, Discard and Undo
    // hold it for the whole step, so two presses never apply one set twice.
    stagedSets: {
      async stage(file: { name: string; text: string }) {
        assertStageRoom(options.home, file.text);
        let value: unknown;
        try { value = JSON.parse(file.text); }
        catch { throw new PackdeckError("the change set file is not valid JSON", "INVALID_USAGE"); }
        const set = await prepareLogos(parseChangeSet(value), options.network);
        return stageSet(options.home, { name: file.name, file: file.text, set, checked: checkSet(set) });
      },
      list: () => listStaged(options.home),
      // The check as it reads now, for the change card; its digest is what Apply binds to.
      check: (input: { id: string }) => checkSet(readStaged(options.home, input.id).set),
      decide(input: { id: string; decision: "apply" | "discard"; digest?: string; person?: boolean }) {
        assertPersonApply(input);
        if (input.decision === "apply" && (typeof input.digest !== "string" || !/^[0-9a-f]{64}$/.test(input.digest))) throw new PackdeckError("Apply needs the digest of the check that was shown");
        return locked(() => {
          const destination = lockedDestination();
          return decideStaged(destination.base, input, (set) => applySet(set, input.digest, undefined, destination));
        });
      },
      undo: (input: { id: string }) => locked(() => {
        const destination = lockedDestination();
        return undoStaged(destination.base, input, (history) => undoSet(history, destination));
      }),
      close: (input: { id: string }) => closeStaged(options.home, input),
    },
    // The CLI and desktop drain plugin recovery notes and lock-release warnings even for results without an effects list.
    recoveryNotices(): string[] {
      const notes = takeRecoveryNotes(options.home).map(recoveryLine);
      if (lockWarningPending) notes.push(LOCK_WARNING);
      lockWarningPending = false;
      // Said once, also for the code-view locks this engine takes: the plugin list and a route's or link parser's choice.
      for (const note of code.notices()) if (!notes.includes(note)) notes.push(note);
      return notes;
    },
    // With run.dry this changes nothing and only tells run what it would do.
    restore(includeReloads = false, run?: RestoreRun, reloadsOut?: string[]): string[] {
      const dry = run?.dry === true;
      const scope = run?.scope ?? { kind: "all" as const };
      const reloads: string[] = [];
      const switchedAgents = new Set<string>();
      // An engine opened from settings takes its homes and the places it may write from the settings Restore reads
      // under the lock; one opened with its own homes keeps exactly those.
      let current: ApplyOptions = options;
      // Harness switches are put back first: they depend on nothing else here, so a later refusal cannot strand them.
      const switched = scope.kind === "switched-off" ? [] : restoreSwitches(options.home, switchedAgents, run, baseHomes);
      // A profile file is Codex's, so only All agents and Codex alone take it.
      if (scope.kind === "all" || (scope.kind === "agent" && scope.agent === "codex")) switched.push(...removeProfileFiles(options.home, options.allowRoots, run));
      const cleaned = restored(() => restore(options.home, (settings) => {
        if (options.settingsRoots) {
          const base = options.settingsRoots(settings);
          const { homes, all } = registry(base.homes);
          current = { ...options, homes, allowRoots: [...base.allowRoots, ...all.filter((root) => root.manifest).map((root) => root.path)] };
        }
        return { ...current, restoreReloads: reloads };
      }, run), switched);
      const { profiles, version } = cleaned;
      const notices = [...switched, ...cleaned.notices];
      const failedLines: string[] = [];
      try {
        if (scope.kind === "all") {
          // The profiles are switched off only while the file still holds the very profiles Restore checked and cleaned
          // from; otherwise the cleanup above stands and the rest is said to be undone. The check runs once the switched-off
          // profiles are written aside, just before they replace the file, so only an edit landing between that read and
          // the replacement itself can still be lost.
          const partial = (why: string) => new PackdeckError(`every yes for hooks and tool servers was taken back, but Restore did not switch the profiles off or put quarantined folders back: ${why}`);
          if (!dry) saveProfiles(options.home, profiles.map((profile) => ({ ...profile, on: false })), () => {
            // The file itself is compared, not what it reads as, so a profiles file removed since is not written back.
            let now: string | null;
            try {
              now = profilesVersion(options.home);
            } catch (error) {
              throw partial(`Packdeck could not read its profiles again (${(error as NodeJS.ErrnoException).code ?? (error instanceof Error ? error.message : String(error))})`);
            }
            if (now !== version) throw partial("its profiles changed while Restore ran");
          });
          for (const profile of profiles) if (profile.on) run?.note("profile", profile.name);
        }
        if (scope.kind !== "switched-off") {
          const packs = loadPacks(options.home);
          const isCopy = copySwitch(packs);
          const kept = stillOff(packs);
          const existing = loadSwitches(options.home);
          const next = existing.flatMap((item) => {
            if (isCopy(item)) return [item];
            const readers = switchReaders(item);
            const held = kept(item);
            const released = new Set(readers.filter((id) => (scope.kind === "all" || scope.agent === id) && !held.some((off) => off.harness === id)));
            if (!released.size) return scope.kind === "all" ? held : [item];
            for (const id of released) run?.note("switch", `${item.relativePath ?? item.name} in ${item.packId} for ${nameOf(id)}`);
            return scope.kind === "all" ? held : otherReaders(item, released);
          });
          if (!dry && (scope.kind === "all" || JSON.stringify(next) !== JSON.stringify(existing))) saveSwitches(options.home, next);
        }
        const result = restoreAllQuarantined(options.home, current.allowRoots, run, scope.kind === "agent" ? registry().all : undefined);
        // A later step can fail before the final blocked-skill error is built.
        for (const { entry, error } of result.failed) {
          const waiting = isLeftOut(entry.originalPath);
          const line = waiting ? `Packdeck did not put back ${entry.name}, which stays switched off: ${error}` : `${entry.name} (${error})`;
          (waiting ? notices : failedLines).push(line);
          run?.leftover({ kind: waiting ? "waiting-skill" : "blocked-skill", folder: entry.originalPath, name: entry.name, reason: error }, line);
        }
        // The profiles were cleaned before the folders went back, so a folder, or a file in one, was named where it no longer is.
        // A place that goes on another way is a neighbour that may not have gone back, such as "changelog (EN)", so an error
        // code counts only with the words the notice has after it.
        const placeEnds = (rest: string) => rest.startsWith(path.sep) || /^ \(E[A-Z0-9]+\)\. The next /.test(rest);
        for (const [at, line] of notices.entries()) {
          const next = result.restored.reduce((text, entry) => text.split(entry.quarantinePath).reduce((said, rest) => said + (placeEnds(rest) ? entry.originalPath : entry.quarantinePath) + rest), line);
          notices[at] = next;
          run?.rewriteNotice(line, next);
        }
        if (result.restored.length > 0 && !dry) {
          try {
            // The next switch writes the profiles from the places this record names.
            scanInstalled(current.homes, options.home);
          } catch (error) {
            notices.push(`Packdeck could not scan the skill folders again: ${error instanceof Error ? error.message : String(error)}`);
          }
        }
        const stashedResult = restoreAllStashedHooks(options.home, current.homes, current.allowRoots, options.beforeWrite, run);
        notices.push(...stashedResult.notices);
        if (includeReloads && stashedResult.effects.length > 0) reloads.push(...stashedResult.effects);
        try {
          const stashedMcpResult = restoreAllStashedMcpServers(options.home, current.homes, current.allowRoots, options.beforeWrite, run);
          notices.push(...stashedMcpResult.notices);
          if (includeReloads && stashedMcpResult.effects.length > 0) reloads.push(...stashedMcpResult.effects);
        } catch (err) {
          run?.note("kept", "switched-off tool servers", undefined, (err as Error).message);
          notices.push(`Packdeck could not restore stashed MCP servers: ${err instanceof Error ? err.message : String(err)}`);
        }
        if (scope.kind !== "switched-off") {
          try {
            const translated = restoreMcpTranslations({ ...current, home: options.home }, run);
            notices.push(...translated.notices);
            if (includeReloads) reloads.push(...translated.effects);
          } catch (err) {
            run?.note("kept", "translated tool servers", undefined, (err as Error).message);
            notices.push(`Packdeck could not restore translated MCP servers: ${err instanceof Error ? err.message : String(err)}`);
          }
          try {
            finishRestore(options.home, current, run);
          } catch (err) {
            run?.note("kept", "the last bytes of your agents' settings", undefined, (err as Error).message);
            notices.push(`Packdeck could not put back the last bytes of your agents' settings: ${err instanceof Error ? err.message : String(err)}`);
          }
        }
        const entityResult = restoreAllQuarantinedEntities(options.home, current.allowRoots, run, entityReaders(current.homes));
        if (includeReloads && entityResult.restored.length > 0) {
          for (const spec of registry(current.homes).specs) {
            if (entityResult.restored.some((item) => item.harnesses?.includes(spec.id) || item.harness === spec.id || spec.reads.includes(item.rootId))) {
              reloads.push(reloadLine(spec));
            }
          }
        }
        if (entityResult.failed.length > 0) {
          for (const item of entityResult.failed) {
            const line = `Packdeck could not restore quarantined ${item.entry.entityKind} ${item.entry.name} (${item.error})`;
            notices.push(line);
            run?.leftover({
              kind: "blocked-entity",
              folder: item.entry.originalPath,
              name: `${item.entry.entityKind} ${item.entry.name}`,
              reason: item.error,
              ...(item.entry.isDirectory ? {} : { isFile: true }),
            }, line);
          }
        }
        if (includeReloads && (result.restored.length || switchedAgents.size)) {
          for (const spec of registry(current.homes).specs) {
            if ((spec.manifest && (switchedAgents.has(`agent:${spec.id}`) || switchedAgents.has(spec.display))) || result.restored.some(({ rootId }) => spec.reads.includes(rootId))) reloads.push(reloadLine(spec));
          }
        }
      } catch (error) {
        if ((failedLines.length || notices.length) && error instanceof Error) {
          const prior = "detail" in error ? (error as { detail?: RestoreLeftoverDetail }).detail : undefined;
          const headline = prior?.headline ?? error.message;
          error.message += `; ${[...failedLines, ...notices].join("; ")}`;
          const combined = [...(prior?.details ?? []), ...failedLines, ...notices];
          withRestoreDetail(error, run?.leftovers(combined, headline, new Set([GROK_EFFECT])));
        }
        throw error;
      }
      if (failedLines.length > 0 && !dry) {
        const error = new PackdeckError(`${restoredWhat(scope)}, but ${failedLines.length} quarantined folder(s) stayed in disabled: ${failedLines.join("; ")}${notices.length > 0 ? `; ${notices.join("; ")}` : ""}`);
        throw withRestoreDetail(error, run?.leftovers([...failedLines, ...notices], undefined, new Set([GROK_EFFECT])));
      }
      if (reloadsOut) reloadsOut.push(...reloads);
      return includeReloads ? [...new Set([...reloads, ...notices])] : notices;
    },
  };
  // Whether a skill the profile uses declares hooks or tool servers in its own front matter, or hides that in a form
  // Packdeck does not read. Commands and subagents are left out: no agent runs what theirs declare.
  const declaresParts = (profile: Profile): boolean => profileSkills(profile, loadPacks(options.home)).some((skill) => {
    const gated = gateFrontMatter(readSkillText(skill));
    if (!gated || gated.removed.length > 0) return true;
    let unopened = false;
    const files = listSkillFiles(skill.directory, undefined, () => { unopened = true; });
    if (unopened) return true;
    for (const file of files) {
      if (file === "SKILL.md" || path.posix.basename(file).toLowerCase() !== "skill.md") continue;
      const target = path.join(skill.directory, file);
      const fd = fs.openSync(target, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
      let raw: Buffer;
      try {
        const stat = fs.fstatSync(fd);
        if (!stat.isFile() || stat.size > SOURCE_LIMITS.bytes) return true;
        raw = fs.readFileSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      const nested = gateFrontMatter(raw);
      if (!nested || nested.removed.length > 0) return true;
    }
    return false;
  });
  const switchesWithoutPreview = (name: string, enabled: boolean, exclusive: boolean): boolean => {
    try {
      const { profiles, clashes: active, switches, singleSkillSwitch } = engine.status();
      const { partSummaries, stashError } = engine.mcpSnapshot();
      const potential = !exclusive && enabled ? allProfileClashes(options.home, profiles, switches) : [];
      const relevantClashes = switchClashes(profiles, [{ name, enabled }], potential, active, exclusive);
      const quiet = (profile: Profile | undefined) => {
        return profile !== undefined && !declaresParts(profile) && !needsPreview({ confirmed: previewedUnchanged(options.home, profile.name, options.homes, options.allowRoots), profile, clashes: relevantClashes, parts: partSummaries, partsUnknown: stashError !== undefined, singleSkillSwitch, exclusive });
      };
      return quiet(profiles.find((profile) => profile.name === name))
        && (!exclusive || profiles.every((other) => other.name === name || !other.on || quiet(other)));
    } catch {
      return false;
    }
  };
  const switchOn = (name: string): ApplyReport => {
    const report = switching(() => engine.on(name));
    recordDirectReceipt(options.home, "profile", `Switch profile ${name} on`, report.effects, `Switch ${name} off to reverse, or use Restore agent settings (All agents also clears approvals).`);
    return report;
  };
  const switchOff = (name: string): ApplyReport => {
    const report = switching(() => engine.off(name));
    recordDirectReceipt(options.home, "profile", `Switch profile ${name} off`, report.effects, `Switch ${name} back on, or use Restore agent settings.`);
    return report;
  };
  const use = (name: string, opts?: { exclusive?: boolean }) => {
    const exclusive = opts?.exclusive !== false;
    const result = changingProfile(() => engine.useProfile(name, opts), switchAgain);
    const action = exclusive ? `Use profile ${name}` : `Use profile ${name} (stacked)`;
    const recovery = result.deactivated.length
      ? `Turn ${result.deactivated.join(", ")} back on to restore the previous stack, or use Restore agent settings.`
      : `Switch ${name} off to reverse, or use Restore agent settings.`;
    recordDirectReceipt(options.home, "profile", action, result.report.effects, recovery);
    return result;
  };
  return {
    ...engine,
    add: (...args: Parameters<typeof engine.add>) => locked(() => engine.add(...args)),
    scan: (...args: Parameters<typeof engine.scan>) => locked(() => engine.scan(...args)),
    createProfile: (...args: Parameters<typeof engine.createProfile>) => locked(() => engine.createProfile(...args)),
    renameProfile: (...args: Parameters<typeof engine.renameProfile>) => locked(() => {
      const renamed = engine.renameProfile(...args);
      forgetPreviewed(options.home, args[0]);
      return renamed;
    }),
    duplicateProfile: (...args: Parameters<typeof engine.duplicateProfile>) => locked(() => engine.duplicateProfile(...args)),
    deleteProfile: (...args: Parameters<typeof engine.deleteProfile>) => locked(() => {
      engine.deleteProfile(...args);
      forgetPreviewed(options.home, args[0]);
    }),
    allClashes: (profiles?: Profile[], skillSwitches?: SkillSwitch[]): Clash[] => {
      const list = profiles ?? loadProfiles(options.home);
      const sw = skillSwitches ?? readSwitches(options.home).switches;
      return allProfileClashes(options.home, list, sw);
    },
    profileScope: (name: string) => profileScope(options.home, name, options.homes, options.allowRoots),
    markProfilePreviewed: (name: string, scope: string) => locked(() => markPreviewed(options.home, name, scope)),
    // The tray's switch while no window is open. The check and the switch share one lock, so no change made with
    // Packdeck can land between them; whatever cannot be read needs the preview.
    switchPreviewed: ({ name, enabled, exclusive }: { name: string; enabled: boolean; exclusive: boolean }): { switched: false } | { switched: true; report: ApplyReport } => locked(() => {
      if (!switchesWithoutPreview(name, enabled, exclusive)) return { switched: false };
      return { switched: true, report: exclusive ? use(name, { exclusive }).report : enabled ? switchOn(name) : switchOff(name) };
    }),
    bindFolder: (...args: Parameters<typeof engine.bindFolder>) => locked(() => engine.bindFolder(...args)),
    unbindFolder: (...args: Parameters<typeof engine.unbindFolder>) => locked(() => engine.unbindFolder(...args)),
    previewCurrentStateProfile: () => engine.previewCurrentStateProfile(),
    saveCurrentStateProfile: (...args: Parameters<typeof engine.saveCurrentStateProfile>) => locked(() => engine.saveCurrentStateProfile(...args)),
    importProfiles: (...args: Parameters<typeof engine.importProfiles>) => locked(() => engine.importProfiles(...args)),
    addToProfile: (...args: Parameters<typeof engine.addToProfile>) => locked(() => changingProfile(() => engine.addToProfile(...args))),
    addManyToProfile: (...args: Parameters<typeof engine.addManyToProfile>) => locked(() => changingProfile(() => engine.addManyToProfile(...args))),
    setTags: (...args: Parameters<typeof engine.setTags>) => locked(() => engine.setTags(...args)),
    batchTags: (...args: Parameters<typeof engine.batchTags>) => locked(() => engine.batchTags(...args)),
    removeFromProfile: (...args: Parameters<typeof engine.removeFromProfile>) => locked(() => changingProfile(() => engine.removeFromProfile(...args))),
    removePack: (...args: Parameters<typeof engine.removePack>) => locked(() => engine.removePack(...args)),
    switchReceipts: () => loadSwitchReceipts(options.home),
    on: (name: string) => locked(() => switchOn(name)),
    off: (name: string) => locked(() => switchOff(name)),
    allProfilesOff: () => locked(() => {
      const report = switching(() => engine.allProfilesOff());
      recordDirectReceipt(options.home, "profile", "Turn off all profiles", report.effects, "Turn individual profiles back on, or use Restore agent settings.");
      return report;
    }),
    useProfile: (...args: Parameters<typeof engine.useProfile>) => locked(() => use(...args)),
    packSwitch: (...args: Parameters<typeof engine.packSwitch>) => locked(() => {
      const report = switching(() => engine.packSwitch(...args));
      const [packId, on] = args;
      recordDirectReceipt(options.home, "pack", `Switch pack ${packId} ${on ? "on" : "off"}`, report.effects, `Switch ${packId} ${on ? "off" : "on"} to reverse, or use Restore agent settings.`);
      return report;
    }),
    allPacksOff: () => locked(() => {
      const report = switching(() => engine.allPacksOff());
      recordDirectReceipt(options.home, "skill", "Turn off all skills", report.effects, "Turn skills back on individually, or use Restore agent settings.");
      return report;
    }),
    skillSwitch: (...args: Parameters<typeof engine.skillSwitch>) => locked(() => {
      const report = switching(() => engine.skillSwitch(...args));
      const [name, on, packId, opts] = args;
      const scope = [packId ? `in ${packId}` : "", opts?.harness ? `for ${opts.harness}` : ""].filter(Boolean).join(" ");
      recordDirectReceipt(options.home, "skill", `Switch skill ${name}${scope ? ` ${scope}` : ""} ${on ? "on" : "off"}`, report.effects, `Switch ${name} ${on ? "off" : "on"} to reverse, or use Restore agent settings.`);
      return report;
    }),
    skillSwitchMany: (input: Parameters<typeof engine.skillSwitchMany>[0], forUndo = false) => locked(() => {
      const report = switching(() => {
        if (!forUndo && !input.some((item) => item.expect !== undefined)) return engine.skillSwitchMany(input);
        const packs = loadPacks(options.home);
        const read = () => libraryStates(packs, loadSwitches(options.home), options.homes.inactiveAgents);
        const before = read();
        const skills = packs.flatMap((pack) => pack.skills);
        checkSkillUndo(input, before, skills);
        const result = engine.skillSwitchMany(input);
        const after = read();
        const changed = changedSkills<typeof input[number]>(input, (item) => item.enabled, before, after);
        return { ...result, changedSkills: changed.flatMap((item) => {
          const expect = skillUndoKey(item, after(item), skills);
          return expect ? [{ ...item, expect }] : [];
        }) };
      });
      const action = input.length === 1
        ? `Switch skill ${input[0].name}${input[0].harness ? ` for ${input[0].harness}` : ""} ${input[0].enabled ? "on" : "off"}`
        : `Switch ${input.length} skills`;
      recordDirectReceipt(options.home, "skill", action, report.effects, "Toggle those skills back, or use Restore agent settings.");
      return report;
    }),
    installed: (...args: Parameters<typeof engine.installed>) => locked(() => engine.installed(...args)),
    toggleInstalledSkill: (...args: Parameters<typeof engine.toggleInstalledSkill>) => locked(() => {
      const report = switching(() => engine.toggleInstalledSkill(...args));
      const [input] = args;
      const target = input.harness && input.harness !== "all" ? ` for ${input.harness}` : "";
      recordDirectReceipt(options.home, "skill", `Switch installed skill ${input.relativePath}${target} ${input.enabled ? "on" : "off"}`, report.effects, "Toggle the skill back, or use Restore agent settings.");
      return report;
    }),
    toggleInstalledMany: (input: Parameters<typeof engine.toggleInstalledMany>[0], forUndo = false) => locked(() => {
      const report = switching(() => {
        if (!("items" in input) || (!forUndo && !input.items.some((item) => item.expect !== undefined))) return engine.toggleInstalledMany(input);
        const lookup = switchLookup();
        const inventory = lookup.inventory();
        const before = installedStates(inventory);
        checkSkillUndo(input.items, before, inventory);
        const result = engine.toggleInstalledMany(input, lookup);
        const now = engine.installed();
        const after = installedStates(now);
        const changed = changedSkills(input.items, () => input.enabled, before, after);
        return { ...result, changedSkills: changed.flatMap((item) => {
          const expect = skillUndoKey(item, after(item), now);
          return expect ? [{ ...item, expect }] : [];
        }) };
      });
      const count = "items" in input ? input.items.length : input.names.length;
      recordDirectReceipt(options.home, "skill", `Switch ${count} installed skill${count === 1 ? "" : "s"} ${input.enabled ? "on" : "off"}`, report.effects, "Toggle those skills back, or use Restore agent settings.");
      return report;
    }),
    addCustomSkillRoot: (...args: Parameters<typeof engine.addCustomSkillRoot>) => locked(() => engine.addCustomSkillRoot(...args)),
    removeCustomSkillRoot: (...args: Parameters<typeof engine.removeCustomSkillRoot>) => locked(() => engine.removeCustomSkillRoot(...args)),
    prepareProfileTerminal: (...args: Parameters<typeof engine.prepareProfileTerminal>) => locked(() => engine.prepareProfileTerminal(...args)),
    launchTerminalTest: async (...args: Parameters<typeof engine.launchTerminalTest>) => {
      const [input, runOpts] = args;
      if (input?.target?.kind === "profile" && input.confirmed) {
        const preview = engine.previewTerminalLaunch(input, runOpts);
        // Nothing is written for a launch that is about to be refused.
        if (preview.canLaunch && preview.previewHash === input.previewHash) {
          locked(() => engine.prepareProfileTerminal(preview.profile!.name, preview.harness.id, preview.cwd));
        }
      }
      return engine.launchTerminalTest(...args);
    },
    setSingleSkillSwitch: (...args: Parameters<typeof engine.setSingleSkillSwitch>) => locked(() => engine.setSingleSkillSwitch(...args)),
    setBatchLibrarySwitch: (...args: Parameters<typeof engine.setBatchLibrarySwitch>) => locked(() => engine.setBatchLibrarySwitch(...args)),
    setPackageRunners: (...args: Parameters<typeof engine.setPackageRunners>) => locked(() => engine.setPackageRunners(...args)),
    setAskPanel: (...args: Parameters<typeof engine.setAskPanel>) => locked(() => engine.setAskPanel(...args)),
    agentName: nameOf,
    restorePlan: (scope?: RestoreScope): RestorePlan => listRestore(viewsAllowed(options.home), scope),
    // expect is the sha256 of a list the person was shown: when Restore would now do anything else, it puts nothing back and names what it had already done.
    // done is told what this Restore did, in the list's words; leftovers receives any leftover folders or files on normal completion.
    restore: (includeReloads = false, held: { expect?: string; scope?: RestoreScope; done?: (plan: RestorePlan) => void; leftovers?: (detail: RestoreLeftoverDetail) => void } = {}) => {
      const scope = normalizeRestoreScope(held.scope, held.scope?.kind === "agent" ? registry().homes.agentNames : undefined);
      const full = scope.kind === "all";
      let trouble: string | null = null;
      let stopping = "";
      let withdrawal = "";
      let notices: string[];
      const run = new RestoreRun(false, scope, restoredWhat(scope));
      const report = (folder: ClosedFolder) => relevantFolder(scope, folder) ||
        run.changes.some((change) => change.group === "kept" && change.file && insideClosed([folder], change.file));
      const reloadsOut: string[] = [];
      let views = false;
      const asListed = (done: () => string[] = () => []) => {
        if (held.expect !== undefined && selectedRestore(views, scope).plan().sha256 !== held.expect) throw new RestoreChanged(done());
      };
      // What an interrupted write still owes, which finishing it changes. A record that cannot be read is left to the
      // recovery that follows to report.
      const owed = () => {
        try {
          return { pending: pluginRecoveryPending(options.home), waiting: waitingRecord(options.home) };
        } catch {
          return { pending: false, waiting: null };
        }
      };
      let before = { pending: false, waiting: null as string | null };
      try {
        notices = locked(() => {
          // Finishing an interrupted write may have changed what Restore finds.
          asListed(() => [
            ...(full && views && !withdrawal ? ["took back your yes for local code views"] : []),
            ...(before.pending || owed().waiting !== before.waiting ? [trouble === null ? "finished an interrupted plugin write" : "tried to finish an interrupted plugin write"] : []),
          ]);
          const result = leavingClosed((closed, skips) => {
            noteBefore(run, views, closed);
            const recorded = new Set<ClosedFolder>();
            const recordSkipped = () => {
              for (const { folder, line } of skips) {
                if (recorded.has(folder) || !closed.includes(folder) || !report(folder)) continue;
                recorded.add(folder);
                run.leftover({ kind: "kept", folder: folder.path, reason: "Restore skipped this folder. See Full details for how to try again." }, line);
              }
            };
            // The first reason recorded for a folder is the one shown, so this goes before Restore names what is inside it.
            recordSkipped();
            try {
              const notices = engine.restore(includeReloads, run, reloadsOut);
              recordSkipped();
              return notices;
            } catch (error) {
              recordSkipped();
              if (recorded.size && error instanceof Error) {
                const prior = (error as { detail?: RestoreLeftoverDetail }).detail;
                const lines = skips.filter(({ folder }) => report(folder)).map(({ line }) => line);
                withRestoreDetail(error, run.leftovers([...(prior?.details ?? []), ...lines], prior ? (prior.customHeadline ? prior.headline : undefined) : error.message, new Set([GROK_EFFECT])));
              }
              throw error;
            }
          }, (notices, lines) => [...notices, ...lines],
            (once) => `it restored nothing there and kept its record of what it wrote there; hooks and tool servers there may still run. ${once}, run Restore again.`,
            (once) => `it restored nothing there and kept its record of what it wrote there. ${once}, run Restore again.`,
            closedFolders(options.homes, true),
            "it restored nothing for Gemini CLI.",
            report);
          const receiptLabel = scope.kind === "switched-off"
            ? "Return switched-off items"
            : scope.kind === "agent"
              ? `Restore ${nameOf(scope.agent)}`
              : "Restore agent settings";
          const receiptRecovery = scope.kind === "all"
            ? "Your library stays intact; turn profiles back on and re-approve any hooks or MCP servers you want active."
            : "Your library, active profiles, and SHA-256 approvals stay intact.";
          recordDirectReceipt(options.home, "restore", receiptLabel, result, receiptRecovery);
          return result;
        }, (error) => { trouble = error instanceof Error ? error.message : String(error); }, () => {
          views = viewsAllowed(options.home);
          // Check before recovery, including before All agents takes back the yes for code views.
          asListed();
          before = owed();
          if (full) {
            try { stopping = withdrawViews(options.home); }
            catch (error) { withdrawal = (error as Error).message; }
          }
        });
      } catch (error) {
        if (withdrawal) {
          const wrapped = new PackdeckError(`${withdrawal} ${(error as Error).message}`, { cause: error });
          const prior = error instanceof Error && "detail" in error ? (error as { detail?: RestoreLeftoverDetail }).detail : undefined;
          if (prior) withRestoreDetail(wrapped, { ...prior, headline: `${withdrawal} ${prior.headline}`, customHeadline: true });
          throw wrapped;
        }
        throw error;
      } finally {
        held.done?.(run.plan());
      }
      if (withdrawal) {
        const extra = [...notices, ...(trouble ? [trouble] : [])];
        const error = new PackdeckError([withdrawal, ...extra].filter(Boolean).join(" "));
        throw extra.length > 0 ? withRestoreDetail(error, run.leftovers(extra, withdrawal, new Set([GROK_EFFECT]))) : error;
      }
      if (stopping) notices.push(stopping);
      const finalNotices = trouble === null ? notices : [...notices, `Packdeck could not finish an interrupted plugin write first, so it kept its recovery copies for a later write: ${trouble}`];
      if (held.leftovers) {
        const reloadSet = new Set(reloadsOut);
        const leftoverLines = finalNotices.filter((line) => !reloadSet.has(line));
        const detail = run.leftovers(leftoverLines, undefined, new Set([GROK_EFFECT]));
        if (detail && detail.folders.length > 0) held.leftovers(detail);
      }
      return finalNotices;
    },
    stageMix: (...args: Parameters<typeof engine.stageMix>) => draftStep("stage the mix", () => engine.stageMix(...args)),
    stageFolder: (...args: Parameters<typeof engine.stageFolder>) => draftStep("stage the folder", () => engine.stageFolder(...args)),
    stageBuild: (...args: Parameters<typeof engine.stageBuild>) => draftStep("stage the build", () => engine.stageBuild(...args)),
    stageImprove: (...args: Parameters<typeof engine.stageImprove>) => draftStep("copy the skill", () => engine.stageImprove(...args)),
    improveDiff: (...args: Parameters<typeof engine.improveDiff>) => draftStep("compare the copy", () => engine.improveDiff(...args)),
    inspectDraft: (...args: Parameters<typeof engine.inspectDraft>) => draftStep("read the draft", () => engine.inspectDraft(...args)),
    readDraft: (...args: Parameters<typeof engine.readDraft>) => fileStep("read the draft's files", () => engine.readDraft(...args)),
    draftRequest: (...args: Parameters<typeof engine.draftRequest>) => draftStep("make the request", () => engine.draftRequest(...args)),
    validateDraft: (...args: Parameters<typeof engine.validateDraft>) => draftStep("validate the reply", () => engine.validateDraft(...args)),
    confirmDraft: (...args: Parameters<typeof engine.confirmDraft>) => draftStep("save the draft as a pack", () => engine.confirmDraft(...args)),
    cancelDraft: (...args: Parameters<typeof engine.cancelDraft>) => draftStep("cancel the draft", () => engine.cancelDraft(...args)),
    check: (...args: Parameters<typeof engine.check>) => draftStep("check the draft", () => engine.check(...args)),
    plugins: {
      ...engine.plugins,
      apply: (...args: Parameters<typeof engine.plugins.apply>) => locked(() => engine.plugins.apply(...args)),
      undo: (...args: Parameters<typeof engine.plugins.undo>) => locked(() => engine.plugins.undo(...args)),
    },
    allowPart: (...args: Parameters<typeof engine.allowPart>) => locked(() => switching(() => engine.allowPart(...args), nextSwitch)),
    allowPack: (...args: Parameters<typeof engine.allowPack>) => locked(() => switching(() => engine.allowPack(...args), nextSwitch)),
    refusePack: (...args: Parameters<typeof engine.refusePack>) => locked(() => engine.refusePack(...args)),
    denyPart: (...args: Parameters<typeof engine.denyPart>) => {
      let trouble: string | null = null;
      const result = locked(() => switching(() => engine.denyPart(...args), nextSwitch), (error) => { trouble = error instanceof Error ? error.message : String(error); });
      return trouble === null ? result : { ...result, effects: [...result.effects, `Packdeck could not finish an interrupted plugin write first, so it kept its recovery copies for a later write: ${trouble}`] };
    },
    toggleHook: (...args: Parameters<typeof engine.toggleHook>) => locked(() => {
      const { base } = publicationHome(options.home);
      const result = switching(() => {
        const done = engine.toggleHook(...args);
        return { ...done, undoKeys: undoKeys("hook", done.changed && done.undoHarness ? [done.hook] : []) };
      }, nextSwitch);
      if (result.needsConfirmation) return { ...result, effects: [] };
      const [id, on, harness] = args;
      const action = result.notices.length ? "Restore shared hook" : `Switch hook ${id}${harness ? ` for ${harness}` : ""} ${on ? "on" : "off"}`;
      recordHookSwitchReceipt(base, action, result, "Toggle the hook back, or use Restore agent settings (All agents also clears approvals).");
      return result;
    }),
    toggleHooksMany: (...args: Parameters<typeof engine.toggleHooksMany>) => locked(() => {
      const { base } = publicationHome(options.home);
      const result = switching(() => {
        checkUndo("hook", args[0], () => engine.hooks());
        const done = engine.toggleHooksMany(...args);
        return { ...done, undoKeys: undoKeys("hook", changedRows(done.hooks, done.changedTargets)) };
      });
      if (result.needsConfirmation) return { ...result, effects: [] };
      recordHookSwitchReceipt(base, `Switch ${args[0].length} hook${args[0].length === 1 ? "" : "s"}`, result, "Toggle those hooks back, or use Restore agent settings (All agents also clears approvals).");
      return result;
    }),
    switchNamedHooks: (...args: Parameters<typeof engine.switchNamedHooks>) => locked(() => {
      const { base } = publicationHome(options.home);
      const result = switching(() => engine.switchNamedHooks(...args));
      recordHookSwitchReceipt(base, `Switch ${args[0].length} hooks`, result, "Toggle those hooks back, or use Restore agent settings (All agents also clears approvals).");
      return result;
    }),
    toggleAgent: (...args: Parameters<typeof engine.toggleAgent>) => locked(() => {
      const result = switching(() => {
        const done = engine.toggleAgent(...args);
        return { ...done, undoKeys: undoKeys("agent", done.changed && done.undoHarness ? [done.agent] : []) };
      }, nextSwitch);
      if (result.shared) return { ...result, effects: [] };
      const [id, on, harness, , told = harness ? [harness] : []] = args;
      recordDirectReceipt(options.home, "subagent", `Switch subagent ${id}${told.length ? ` for ${told.join(", ")}` : ""} ${on ? "on" : "off"}`, result.effects, "Toggle the subagent back, or use Restore agent settings.");
      return result;
    }),
    toggleAgentsMany: (...args: Parameters<typeof engine.toggleAgentsMany>) => locked(() => {
      const result = switching(() => {
        checkUndo("agent", args[0], () => engine.agents());
        const done = engine.toggleAgentsMany(...args);
        return { ...done, undoKeys: undoKeys("agent", changedRows(done.agents, done.changedTargets)) };
      });
      if (result.shared) return { ...result, effects: [] };
      recordDirectReceipt(options.home, "subagent", `Switch ${args[0].length} subagent${args[0].length === 1 ? "" : "s"}`, result.effects, "Toggle those subagents back, or use Restore agent settings.");
      return result;
    }),
    applyMcpTranslation: (...args: Parameters<typeof engine.applyMcpTranslation>) => locked(() => engine.applyMcpTranslation(...args)),
    toggleMcpServer: (...args: Parameters<typeof engine.toggleMcpServer>) => locked(() => {
      const { base } = publicationHome(options.home);
      const result = switching(() => {
        const done = engine.toggleMcpServer(...args);
        return { ...done, undoKeys: undoKeys("mcp", done.changed ? [done.mcp] : []) };
      }, nextSwitch);
      const [id, on, harness] = args;
      recordDirectReceipt(base, "mcp", `Switch MCP server ${id}${harness ? ` for ${harness}` : ""} ${on ? "on" : "off"}`, result.effects, "Toggle the MCP server back, or use Restore agent settings (All agents also clears approvals).");
      return result;
    }),
    toggleMcpServersMany: (...args: Parameters<typeof engine.toggleMcpServersMany>) => locked(() => {
      const { base } = publicationHome(options.home);
      const result = switching(() => {
        checkUndo("mcp", args[0], () => engine.mcpServers());
        const done = engine.toggleMcpServersMany(...args);
        return { ...done, undoKeys: undoKeys("mcp", done.results.filter((item) => item.changed).map((item) => item.mcp)) };
      });
      recordDirectReceipt(base, "mcp", `Switch ${args[0].length} MCP server${args[0].length === 1 ? "" : "s"}`, result.effects, "Toggle those MCP servers back, or use Restore agent settings (All agents also clears approvals).");
      return result;
    }),
    toggleCommand: (...args: Parameters<typeof engine.toggleCommand>) => locked(() => {
      const result = switching(() => {
        const done = engine.toggleCommand(...args);
        return { ...done, undoKeys: undoKeys("command", done.changed ? [done.command] : []) };
      }, nextSwitch);
      const [id, on] = args;
      recordDirectReceipt(options.home, "command", `Switch command ${id} ${on ? "on" : "off"}`, result.effects, "Toggle the command back, or use Restore agent settings.");
      return result;
    }),
    toggleCommandsMany: (...args: Parameters<typeof engine.toggleCommandsMany>) => locked(() => {
      const result = switching(() => {
        checkUndo("command", args[0], () => engine.commands());
        const done = engine.toggleCommandsMany(...args);
        return { ...done, undoKeys: undoKeys("command", done.results.filter((item) => item.changed).map((item) => item.command)) };
      });
      recordDirectReceipt(options.home, "command", `Switch ${args[0].length} command${args[0].length === 1 ? "" : "s"}`, result.effects, "Toggle those commands back, or use Restore agent settings.");
      return result;
    }),
  };
}

function recordHookSwitchReceipt(home: string, action: string, result: Pick<HookToggleResult, "effects" | "notices">, recovery: string): void {
  recordDirectReceipt(home, "hook", action, [...result.effects, ...result.notices], result.notices.length
    ? "A restored shared hook is no longer listed. Only hooks still listed can be switched back."
    : recovery);
}

function recordDirectReceipt(home: string, kind: SwitchReceiptKind, action: string, effects: readonly string[], recovery: string): void {
  const summary = effects.length > 0 ? [...effects] : ["No agent settings files changed."];
  record(() => appendSwitchReceipt(home, { kind, action, summary, recovery }));
}

// A refusal after the harness switches still says what Restore could not put back there.
function restored<T>(run: () => T, said: string[]): T {
  try { return run(); }
  catch (error) {
    if (said.length > 0 && error instanceof Error) {
      error.message += `; ${said.join("; ")}`;
      const prior = "detail" in error ? (error as { detail?: RestoreLeftoverDetail }).detail : undefined;
      if (prior) withRestoreDetail(error, appendRestoreOther(prior, said));
    }
    throw error;
  }
}

function record(write: () => unknown): void {
  try { write(); } catch { /* see engine.threads: a thread write never changes a step's result */ }
}

// Runs an operation under the write lock and says beside its result what the recovery it ran left as it was: appended to
// effects or notices when the result has them, to the message when the operation refuses, and otherwise kept for the next
// operation that can say it. A recovery that could not finish is reported through onRecoveryTrouble instead.
// A kept location is a fact of its own, true whether or not the recovery that made it went on to finish.
const kept = (note: string) => note.startsWith("Packdeck kept ");
const recoveryLine = (note: string) => (kept(note) ? note : `Packdeck finished an interrupted plugin write. ${note}`);
function lockedFor(home: string, warnOnRelease: () => void) {
  return <T>(run: () => T, onRecoveryTrouble?: (error: unknown) => void, beforeRecovery?: () => void): T => {
    let result: T;
    let lockedHome = home;
    try {
      result = withWriteLock(home, run, (finished) => {
        warnOnRelease();
        return finished;
      }, onRecoveryTrouble, (lockHome) => {
        lockedHome = lockHome;
        beforeRecovery?.();
      });
    } catch (error) {
      const said = takeRecoveryNotes(lockedHome);
      if (said.length > 0 && error instanceof Error) {
        const extra = said.map((note) => (kept(note) ? note : `After finishing an interrupted plugin write: ${note}`));
        error.message = `${error.message}. ${extra.join(". ")}`;
        const prior = "detail" in error ? (error as { detail?: RestoreLeftoverDetail }).detail : undefined;
        if (prior) withRestoreDetail(error, appendRestoreOther(prior, extra));
      }
      throw error;
    }
    const lines = peekRecoveryNotes(lockedHome).map(recoveryLine);
    // Notices ride only on a result made of lines, never on records such as a scan or an installed list; any other result
    // leaves them for recoveryNotices, which each command reports itself.
    const carry = (result as { effects?: unknown })?.effects;
    const lineList = (value: unknown): value is string[] => Array.isArray(value) && value.length > 0 && value.every((item) => typeof item === "string");
    if (lines.length === 0 || !(lineList(result) || Array.isArray(carry))) return result;
    takeRecoveryNotes(lockedHome);
    return lineList(result) ? ([...(result as string[]), ...lines] as T) : ({ ...result, effects: [...(carry as string[]), ...lines] } as T);
  };
}

function withLockWarning<T>(result: T): T {
  if (result === null || typeof result !== "object" || Array.isArray(result)) return result;
  const earlier = (result as { cleanupWarning?: unknown }).cleanupWarning;
  return { ...result, cleanupWarning: typeof earlier === "string" ? `${earlier}. ${LOCK_WARNING}` : LOCK_WARNING };
}

// Imports and builds keep a folder with draft.json (an import also while it is fetching); a mix keeps one file.
// Null when there is no such draft, such as one cancelled, saved or expired.
function findDraftKind(home: string, id: string): "import" | "build" | "mix" | null {
  if (!/^[0-9a-f-]{36}$/.test(id)) throw new PackdeckError("invalid draft id", "INVALID_USAGE");
  const folder = path.join(home, "drafts", id);
  if (fs.existsSync(path.join(folder, "running"))) return "import";
  try {
    return JSON.parse(fs.readFileSync(path.join(folder, "draft.json"), "utf8")).kind === "build" ? "build" : "import";
  } catch {
    if (fs.existsSync(path.join(folder, "draft.json"))) return "import";
    return fs.existsSync(path.join(home, "drafts", `${id}.json`)) ? "mix" : null;
  }
}

function draftKind(home: string, id: string): "import" | "build" | "mix" {
  const kind = findDraftKind(home, id);
  if (kind === null) throw new PackdeckError("no such draft", "NOT_FOUND");
  return kind;
}

// Reviews share only the chosen skills' files, shown whole, with Packdeck's current findings about those files
// and nothing earlier. Other plugin parts stay on this computer, so the compatibility table sent covers skills only.
function reviewRequest(home: string, id: string, kind: "import" | "build" | "mix", review: "security" | "compatibility"): DraftRequest {
  if (kind === "mix") throw new PackdeckError("review requests are for imports and builds", "INVALID_USAGE");
  const found = kind === "build" ? reviewFilesOfBuild(home, id) : reviewFilesOfImport(home, id);
  const checks = "preview" in found ? found.preview.checks : found.draft.checks;
  const agents: AgentId[] = "preview" in found ? found.draft.agents : ["claude", "codex", "antigravity", "grok"];
  if (found.shared.length === 0) throw new PackdeckError("no skill file in this draft can be shared for review", "REFUSED");
  const reply = `Save the reply, unchanged, as a JSON file and run packdeck check ${id} --review ${review} --reply <file>.`;
  // A folder import's source is a folder on this computer, which its files may name.
  const folders = "preview" in found || found.draft.publicSource ? [] : [found.draft.source];
  if (review === "security") return finishRequest(home, id, "security", "security-review", { findings: findingsText(checks, found.shared.map((file) => file.path)), files: filesText(found.shared) }, found.shared, found.omitted, reply, folders);
  const compatibility = JSON.stringify(compatibilityFor(["skills"]), null, 2);
  return finishRequest(home, id, "compatibility", "compatibility-review", { agents: agentLabels(agents), compatibility, files: filesText(found.shared) }, found.shared, found.omitted, reply, folders);
}

function configuredAgentRegistry(base: Homes, home: string, images = false) {
  let records: Plugin[];
  try { records = loadPlugins(home).plugins; }
  catch { records = []; } // A broken plugin list must not prevent Restore or scanning the built-ins.
  return agentRegistry(base, records, images);
}

function auditWorkspace(dir: string | undefined, userHome: string): string {
  const raw = typeof dir === "string" ? dir.trim() : "";
  if (raw.includes("\0")) throw new PackdeckError("workspace path cannot contain a null byte", "INVALID_USAGE");
  return raw === "~" ? userHome : /^~[\\/]/.test(raw) ? path.join(userHome, raw.slice(2)) : raw;
}

// Opening the regular engine creates library directories, even for a command that never switches anything.
export function blindSpotsFromEnv(opts: BlindSpotOptions, env: NodeJS.ProcessEnv = process.env) {
  const base = homesFromEnv(env);
  const { customSkillRoots } = loadSettings(base.packdeck);
  const homes = configuredAgentRegistry(withCustomSkillRoots(base, customSkillRoots ?? []), base.packdeck).homes;
  const workspaceDir = auditWorkspace(opts.workspaceDir, base.userHome ?? os.homedir());
  return computeBlindSpots(homes, base.packdeck, { workspaceDir, contextWindowTokens: opts.contextWindowTokens });
}

export function triggerTestFromEnv(request: string, opts: { agent?: string; expect?: string }, env: NodeJS.ProcessEnv = process.env) {
  const base = homesFromEnv(env);
  const { customSkillRoots } = loadSettings(base.packdeck);
  const homes = configuredAgentRegistry(withCustomSkillRoots(base, customSkillRoots ?? []), base.packdeck).homes;
  return computeTriggerTest(homes, base.packdeck, request, opts);
}

// worker is where approved code runs; the default is the one npm run build:runner makes in this checkout.
export function engineFromEnv(env: NodeJS.ProcessEnv = process.env, network?: NetworkOptions, worker = packagedWorker(path.resolve(import.meta.dirname, "../desktop/dist-runner")), platform: NodeJS.Platform = process.platform) {
  commandLimit(env, platform);
  const baseHomes = homesFromEnv(env, undefined, platform);
  let settings: ReturnType<typeof loadSettings>;
  try {
    settings = loadSettings(baseHomes.packdeck);
  } catch {
    return settingsUnread(env, baseHomes.packdeck, network, worker, platform);
  }
  return openEngine(envOptions(env, baseHomes, settings, network, worker, platform));
}

// The engine options the environment and the settings give. settingsRoots keeps the homes before the settings' own
// skill folders are added, so Restore can add the folders the settings name when it reads them under its lock.
export function envOptions(env: NodeJS.ProcessEnv, baseHomes: Homes, settings: PackdeckSettings, network: NetworkOptions | undefined, worker: () => Promise<Invoke>, platform: NodeJS.Platform = process.platform): EngineOptions {
  const allowRootsOf = (homes: Homes) => [...new Set([...entityAllowRoots(homes), ...homes.skillRoots.map((root) => root.path)])];
  const homes = withCustomSkillRoots(baseHomes, settings.customSkillRoots ?? []);
  const registerWithCli = envValue(env, "PACKDECK_REGISTER_CLI", platform) !== "0";
  return {
    home: homes.packdeck,
    crewEnv: env,
    accountsHome: accountsHomeFromEnv(env, platform),
    // The same Claude home Packdeck's claude plugin commands use: the person's own, or PACKDECK_CLAUDE_HOME's.
    claude: installedClaude(env, envValue(env, "PACKDECK_CLAUDE_HOME", platform) ? path.resolve(homes.claude) : undefined),
    agy: () => findAgy(env),
    homes,
    allowRoots: allowRootsOf(homes),
    settingsRoots: (current) => {
      const now = withCustomSkillRoots(baseHomes, current.customSkillRoots ?? []);
      return { homes: now, allowRoots: allowRootsOf(now) };
    },
    registerWithCli,
    runner: registerWithCli ? commandRunner(env, homes, platform) : undefined,
    ...(network ? { network } : {}),
    worker,
  };
}

// Settings that cannot be read are never taken as defaults: without them Packdeck cannot know every folder it may
// have changed. Each step stops on the read error, except Restore: under the write lock and once no agent
// command Packdeck started is running, it takes back every yes for All agents only, then reads the
// settings and either cleans within the folders they name or says what it did not do. Each other step reads the
// settings again, so once the file is repaired the next step opens Packdeck as usual without a restart.
// Packdeck opened that way is kept: work it started, such as an import and its thread notes, Cancel and the quit's
// stop, goes on with it even if the file becomes unreadable again, as it does in a worker that opened as usual,
// whose own steps read the settings when they need them.
function settingsUnread(env: NodeJS.ProcessEnv, home: string, network: NetworkOptions | undefined, worker: () => Promise<Invoke>, platform: NodeJS.Platform = process.platform): ReturnType<typeof openEngine> {
  let engine: ReturnType<typeof openEngine> | undefined;
  const opened = () => {
    if (engine) return engine;
    const settings = loadSettings(home);
    return (engine = openEngine(envOptions(env, homesFromEnv(env, undefined, platform), settings, network, worker, platform)));
  };
  // Opened with no skill folders of the settings' own: Restore takes the ones it may write from its own read.
  const forRestore = () => engine ?? openEngine(envOptions(env, homesFromEnv(env, undefined, platform), { singleSkillSwitch: "off" }, network, worker, platform));
  const restore: ReturnType<typeof openEngine>["restore"] = (includeReloads, held) => forRestore().restore(includeReloads, held);
  const restorePlan: ReturnType<typeof openEngine>["restorePlan"] = (scope) => forRestore().restorePlan(scope);
  // A member that is an object, such as threads, is the opened engine's own, so its methods keep their shape.
  const member = (key: PropertyKey) => {
    const found = opened();
    const value = (found as unknown as Record<PropertyKey, unknown>)[key];
    return typeof value === "function" ? (...args: unknown[]) => (value as (...args: unknown[]) => unknown).apply(found, args) : value;
  };
  // "then" stays unset so the engine is never taken for a promise.
  return new Proxy({} as ReturnType<typeof openEngine>, { get: (_target, key) => (key === "restore" ? restore : key === "restorePlan" ? restorePlan : key === "then" ? undefined : member(key)) });
}

function pause(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

type Limit = ReturnType<typeof commandLimit>;
type Result = { code: number; stdout: string; stderr: string };

function resultOf(command: string, run: SpawnSyncReturns<string>): Result {
  const code = (run.error as NodeJS.ErrnoException | undefined)?.code;
  return {
    code: typeof run.status === "number" ? run.status : 1,
    stdout: run.stdout ?? "",
    stderr: run.stderr || (run.error ? `spawnSync ${command} ${code ?? run.error.message}` : ""),
  };
}

function timedOut(command: string, stdout: string): Result {
  return { code: 1, stdout, stderr: `spawnSync ${command} ETIMEDOUT` };
}

// On macOS and Linux the command leads its own process group, so it can be stopped with everything it started.
// A terminal's Ctrl+C reaches only Packdeck's process group. So while Packdeck holds the command, including
// while it waits for programs the command left running, a watcher outside that group sends the group the same
// interrupt if Packdeck stops. The watcher starts first, so the command records its group in a file for it.
// A program can ignore the interrupt - a noninteractive shell starts background programs that way - so after a
// grace period the watcher kills the group. Once the group is empty it removes the command's record, if the record
// still holds only what Packdeck wrote. It acts only on a record that
// still shows it is the one Packdeck gave it, a folder reached through no link, and on a group file Packdeck's
// command wrote.
const watchParent = [
  'parent=$1; record=$2; origin=$3',
  'mine() { [ -d "$record" ] && [ ! -h "$record" ] && [ ! -h "${record%/*}" ] && [ -f "$record/origin" ] && [ ! -h "$record/origin" ] && [ "$(cat "$record/origin")" = "$origin" ]; }',
  // ours LIST: the record holds exactly LIST, then "origin", and is mine.
  'ours() { [ "$(ls -A "$record" | tr "\\n" ,)" = "$1origin," ] && mine; }',
  'while kill -0 "$parent" 2>/dev/null; do sleep 0.2; done',
  'mine || exit',
  // Packdeck may have stopped before the command published its group. The command starts only once it has, so
  // moving the record away claims it: if no group file is in it then, the command never starts.
  '[ -s "$record/group" ] || sleep 1',
  'if [ ! -s "$record/group" ]; then',
  '  mv "$record" "$record-claimed" 2>/dev/null || exit',
  '  record=$record-claimed',
  '  [ -e "$record/group" ] || { ours "" && rm -f "$record/origin" && rmdir "$record"; exit; }',
  '  n=0; while [ ! -s "$record/group" ] && [ $n -lt 50 ]; do sleep 0.1; n=$((n + 1)); done',
  '  [ -s "$record/group" ] || exit',
  'fi',
  // A group the watcher cannot read or recognise cannot be stopped or checked, so its record stays.
  'mine && [ -f "$record/group" ] && [ ! -h "$record/group" ] || exit',
  'leader=$(cat "$record/group") || exit',
  // Group 1 would reach every process the watcher may signal.
  'case $leader in ""|0*|*[!0-9]*|1|???????????*) exit;; esac',
  '[ "$leader" -le 2147483647 ] || exit',
  'group=-$leader',
  // dash's kill reads "-INT --" as a number, so signals are named with -s.
  'kill -s INT -- "$group" 2>/dev/null',
  'waited=0',
  'while kill -s 0 -- "$group" 2>/dev/null; do',
  // Five seconds after the interrupt the group is killed; ten seconds after that the record stays, unconfirmed.
  '  [ $waited -eq 25 ] && kill -s KILL -- "$group" 2>/dev/null',
  '  [ $waited -eq 75 ] && exit',
  '  sleep 0.2; waited=$((waited + 1))',
  'done',
  // kill also fails for a group it may not signal, so only a process list without the group shows it is gone.
  'groups=$(ps -A -o pgid=) || exit',
  'for each in $groups; do [ "$each" = "$leader" ] && exit; done',
  'ours group, && [ -f "$record/group" ] && [ ! -h "$record/group" ] || exit',
  'rm -f "$record/group" "$record/origin" && rmdir "$record"',
].join("\n");
const recordGroup = 'printf %s "$$" > "$0" && exec "$@"';

function runInGroup(command: string, args: string[], env: NodeJS.ProcessEnv, limit: Limit, home: string, records: string): Result {
  const deadline = Date.now() + limit.timeout;
  const record = newCommandRecord(records);
  const watcher = spawn("/bin/sh", ["-c", watchParent, "packdeck", String(process.pid), record, recordOrigin(record)], { detached: true, stdio: "ignore" });
  // A watcher that fails to start reports it here, after Packdeck has already refused to run the command.
  watcher.on("error", () => {});
  watcher.unref();
  const stopped = () => {
    watcher.kill();
    removeCommandRecord(record);
  };
  if (!watcher.pid) {
    stopped();
    throw new PackdeckError(`Could not start ${command}: /bin/sh did not start`);
  }
  const options: SpawnSyncOptionsWithStringEncoding & { detached: boolean } = {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env,
    detached: true,
    ...limit,
  };
  const run = spawnSync("/bin/sh", ["-c", recordGroup, path.join(record, "group"), command, ...args], options);
  // However the run ended - the command finished, hit the time limit or wrote too much output - programs it
  // started may still be in its group and could write the agent's settings. They get what is left of the limit.
  // If emptyGroup cannot confirm the group stopped it throws, and the watcher and record stay for a later Packdeck.
  const finished = run.pid > 1 ? emptyGroup(run.pid, deadline, command, home) : true;
  stopped();
  return finished ? resultOf(command, run) : timedOut(command, run.stdout ?? "");
}

// Waits until the group is empty and says whether it emptied by the deadline; at the deadline it kills the group.
function emptyGroup(leader: number, deadline: number, command: string, home: string): boolean {
  // Only ESRCH shows the group is gone; a group Packdeck may not signal, or any other failure, is not confirmed.
  const exists = () => {
    try {
      process.kill(-leader, 0);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
      if ((error as NodeJS.ErrnoException).code === "EPERM") return true;
      throw new CommandStillRunning(command, home);
    }
  };
  let killedAt = 0;
  while (exists()) {
    if (!killedAt && Date.now() >= deadline) {
      try {
        process.kill(-leader, "SIGKILL");
      } catch (error) {
        // ESRCH: the group emptied just now. Anything else leaves it unconfirmed.
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw new CommandStillRunning(command, home);
      }
      killedAt = Date.now();
    }
    if (killedAt && Date.now() - killedAt >= 10_000) throw new CommandStillRunning(command, home);
    pause(50);
  }
  return !killedAt;
}

export { quoteWindowsArgument };

function isFile(file: string): boolean {
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

// Finds the command on PATH as Windows starts programs, and gives the command line that starts it.
function windowsCommandLine(command: string, args: string[], env: NodeJS.ProcessEnv): string {
  const pathKey = Object.keys(env).find((key) => key.toUpperCase() === "PATH");
  for (const dir of (pathKey ? env[pathKey] ?? "" : "").split(";").filter(Boolean)) {
    for (const extension of [".com", ".exe"]) {
      const file = path.join(dir, command + extension);
      if (isFile(file)) return [file, ...args].map(quoteWindowsArgument).join(" ");
    }
  }
  // The npm Windows launcher is a command script, not an executable. Only fixed plugin arguments reach it.
  if (command === "codex" && args.every((arg) => /^[a-z0-9@-]+$/.test(arg))) {
    const cmd = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "cmd.exe");
    return [cmd, "/d", "/c", "codex.cmd", ...args].map(quoteWindowsArgument).join(" ");
  }
  // Not on PATH: Windows searches its own folders too, and the launcher reports a command it cannot find.
  return [command, ...args].map(quoteWindowsArgument).join(" ");
}

function runInJob(command: string, args: string[], env: NodeJS.ProcessEnv, limit: Limit, home: string, records: string): Result {
  const childEnv = launcherEnv(env);
  const line = windowsCommandLine(command, args, childEnv);
  const record = newCommandRecord(records);
  const name = `Local\\packdeck-${randomUUID()}`;
  try {
    fs.writeFileSync(path.join(record, "job"), name);
  } catch (error) {
    removeCommandRecord(record);
    throw error;
  }
  const result = path.join(record, "result");
  const launcher = jobLauncher(childEnv, { line, limitMs: limit.timeout, name, result });
  const run = spawnSync(launcher.file, launcher.args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: launcher.env,
    // The launcher keeps the time limit; this one only ends a launcher that never answers.
    timeout: limit.timeout + 60_000,
    killSignal: limit.killSignal,
  });
  let outcome = "not-started";
  // A launcher that never started ran nothing. Otherwise only the launcher's written result confirms the job
  // emptied: a launcher that was stopped, for running too long or writing too much output, or that ended abruptly,
  // can leave an exit status without confirming it.
  if (run.pid) {
    try {
      outcome = fs.readFileSync(result, "utf8");
    } catch {
      outcome = "";
    }
  }
  if (!["exited", "stopped", "not-started", POWERSHELL_LIMITED].includes(outcome)) throw new CommandStillRunning(command, home);
  removeCommandRecord(record);
  if (outcome === POWERSHELL_LIMITED) return { code: 1, stdout: "", stderr: `Packdeck did not run ${command}: ${powershellLimitedNote()}` };
  return outcome === "stopped" ? timedOut(command, run.stdout ?? "") : resultOf(command, run);
}

// Windows keeps only one of two variables whose names differ only in case, so every spelling of an overridden
// or stripped variable is removed before the canonical uppercase key is set.
function replaceEnv(env: NodeJS.ProcessEnv, native: string, value: string, alsoStrip: readonly string[] = []): NodeJS.ProcessEnv {
  const drop = new Set([native, ...alsoStrip].map((name) => name.toUpperCase()));
  const kept = Object.fromEntries(Object.entries(env).filter(([name]) => !drop.has(name.toUpperCase())));
  return { ...kept, [native]: value };
}

export function commandEnv(env: NodeJS.ProcessEnv, homes: Homes, command: string, home?: string, platform: NodeJS.Platform = process.platform): NodeJS.ProcessEnv {
  if (command === "codex" && home) return replaceEnv(env, "CODEX_HOME", home);
  if (command === "claude") {
    // Stripping CLAUDE_SECURESTORAGE_CONFIG_DIR keeps a custom Claude home from reading credentials from another
    // Claude home, matching claudeEnv in src/claude-code.ts.
    return envValue(env, "PACKDECK_CLAUDE_HOME", platform)
      ? replaceEnv(env, "CLAUDE_CONFIG_DIR", path.resolve(homes.claude), ["CLAUDE_SECURESTORAGE_CONFIG_DIR"])
      : env;
  }
  if (command === "codex") {
    return envValue(env, "PACKDECK_CODEX_HOME", platform)
      ? replaceEnv(env, "CODEX_HOME", path.resolve(homes.codex))
      : env;
  }
  return env;
}

export function commandRunner(env: NodeJS.ProcessEnv, homes: Homes, platform: NodeJS.Platform = process.platform) {
  // The folder each agent's command writes its settings in.
  const agentHomes = new Map([["claude", homes.claude], ["codex", homes.codex]]);
  return {
    run(command: string, args: string[], home?: string): Result {
      if (command === "agy") {
        return { code: 1, stdout: "", stderr: "Packdeck did not run agy: it does not change what Antigravity has installed; installed copies may remain active" };
      }
      const run = process.platform === "win32" ? runInJob : runInGroup;
      // A Codex command given the home Packdeck checked is pointed at that place, so a home spelling that leads
      // elsewhere by now cannot send it to another home, and a command left running is known by that place.
      const agentEnv = commandEnv(env, homes, command, home, platform);
      return run(command, args, agentEnv, commandLimit(env, platform), (command === "codex" && home) || (agentHomes.get(command) ?? homes.gemini), homes.packdeck);
    },
  };
}

// Writing a profile leaves an added Agent's unavailable folder out, so that one already on blocks no other switch. Turning
// one on publishes nothing from such a folder: it is refused here.
function assertCanTurnOn(home: string, profile: Profile): void {
  const packs = loadPacks(home);
  profileSkills(withoutGoneSkills(profile, packs), packs);
}

function setProfile(options: EngineOptions, name: string, on: boolean, checkedHomes?: Homes, destination = publicationHome(options.home)): ApplyReport {
  const { base } = destination;
  const profiles = loadProfiles(base);
  const profile = profiles.find((item) => item.name === name);
  if (!profile) throw new PackdeckError(`no profile ${name}`, "NOT_FOUND");
  if (on) assertCanTurnOn(base, profile);
  profile.on = on;
  const report = apply(options.home, options, { profiles, plugins: { base }, ...(checkedHomes ? { checkedHomes } : {}), profileSwitch: true });
  saveProfiles(base, profiles);
  return report;
}

function describePart(part: ExecPart, approvals: Approval[], active: { id: string; where: string; claude?: true }[], native: { agent: string; pluginId: string }[], summary = false) {
  const agreed = approvals.some((approval) => approval.id === part.id);
  const { activeIn, oldCopies } = placesOf(active, part.id);
  // A copy an agent still loads outranks every other state: the part can run there whatever else this says.
  const status = activeIn.length > 0 ? "still-active" : part.refused ? "refused" : approvedNow(approvals, part) ? "allowed" : agreed ? "changed" : "needs-yes";
  return {
    id: part.id,
    kind: part.kind,
    packId: part.packId,
    root: part.root,
    label: part.label,
    config: part.config,
    ...(summary ? {} : { command: part.command }),
    ...(!summary && part.launch ? { launch: part.launch } : {}),
    ...(!summary && part.program ? { program: part.program } : {}),
    ...(!summary && part.runWith ? { runWith: part.runWith } : {}),
    ...(!summary && !part.refused ? { writes: shownEntries(part) } : {}),
    ...(part.host !== null ? { host: part.host } : {}),
    files: [...part.support.keys()],
    hash: part.hash,
    status,
    ...(part.refused ? { refused: part.refused } : {}),
    ...(activeIn.length > 0 ? { activeIn } : {}),
    ...(oldCopies.length > 0 ? { oldCopies } : {}),
    ...(native.length > 0 ? { nativePlugins: native } : {}),
    ...(part.inText ? { declaredIn: part.config } : {}),
    loadedBy: part.ignored ? [] : part.inText ? PACKDECK_WRITES_IN_TEXT : PACKDECK_WRITES[part.kind],
  };
}

function yesFor(part: ExecPart, at: string): Approval {
  return { id: part.id, packId: part.packId, kind: part.kind, config: part.config, key: part.key, hash: part.hash, command: part.command, at };
}

// The parts of one pack that are on its list for a yes: those waiting for one and not refused by the person, and those
// Packdeck refuses, which are listed with their reason. No other pack's part can be on it.
function waitingParts(options: EngineOptions, packId: string, inventory: Inventory = new Map()) {
  const packs = loadPacks(options.home);
  const pack = packs.find((item) => item.id === packId);
  if (!pack) throw new PackdeckError(`no pack ${packId}`);
  const approvals = loadApprovals(options.home);
  const refusals = loadRefusals(options.home);
  const active = activeCopies(options.home, options.homes, approvals, inventory).filter((item) => !item.kept);
  const read = packParts(packFilesRoot(options.home, pack.id), pack, inventory, { allowPackageRunners: packageRunnersAllowed(options.home) });
  const rows = read.flatMap((parts) => [...parts.hooks, ...parts.servers]).flatMap((part) => {
    const { status } = describePart(part, approvals, active, [], true);
    const listed = status === "refused" || ((status === "needs-yes" || status === "changed") && !declinedNow(refusals, part));
    return listed ? [{ part, changed: status === "changed" }] : [];
  });
  return { rows, read, packs };
}

function reviewPart(part: ExecPart, changed: boolean): ReviewPart {
  // A hook that sends to an address instead of running a command has that address as its command.
  const address = part.kind === "hook" && typeof part.entry.command !== "string" && typeof part.entry.url === "string" ? part.entry.url : null;
  const launch = part.kind === "server" ? shownLaunch(part) : address !== null ? { url: redactMcpUrl(address).url } : { command: part.command };
  const files = [...part.support].map(([file, bytes]) => ({ file, text: bytes.toString("utf8") }));
  const name = part.kind === "hook" ? displayHookEvent(part.event ?? "Hook") : part.key;
  return {
    id: part.id,
    kind: part.kind,
    hash: part.hash,
    refused: part.refused,
    changed,
    name,
    ...(part.matcher ? { matcher: part.matcher } : {}),
    ...launch,
    // A refused part has no bytes read for a yes, so it lists the files it names.
    files: files.length ? files.map(({ file }) => file) : [...new Set(part.named)],
    reach: partReach({ config: part.config, ...(part.kind === "hook" ? { event: name } : {}), ...launch, credentialNames: [...("envKeys" in launch ? launch.envKeys ?? [] : []), ...("headerKeys" in launch ? launch.headerKeys ?? [] : [])] }, files),
  };
}

function packReview(options: EngineOptions, packId: string): PackReview {
  const { rows, read, packs } = waitingParts(options, packId);
  const parts = rows.map(({ part, changed }) => reviewPart(part, changed));
  const unread = read.unreadFiles.flatMap((found) => {
    const kinds = found.kinds.filter((kind) => kind === "hook" || kind === "server");
    return kinds.length > 0 ? [{ file: found.file, reason: unreadPackFileReason(found, kinds) }] : [];
  });
  const ownPlugins = discoverTakeovers({ ...options.homes, inactiveAgents: [] }, packs).filter((item) => item.packId === packId).map(({ agent, pluginId }) => ({ agent, pluginId }));
  return { packId, parts, unread, ownPlugins };
}

function findPart(home: string, id: string): ExecPart {
  const allowPackageRunners = packageRunnersAllowed(home);
  for (const pack of loadPacks(home)) {
    for (const parts of packParts(packFilesRoot(home, pack.id), pack, undefined, { allowPackageRunners })) {
      const found = [...parts.hooks, ...parts.servers].find((part) => part.id === id);
      if (found) return found;
    }
  }
  throw new PackdeckError(`no hook or tool server ${id}`, "NOT_FOUND");
}

// Whether a profile that is on may hold hooks or tool servers of these packs.
function holdsParts(profiles: Profile[], packs: Array<{ packId: string }>): boolean {
  return profiles.some((profile) => profile.on && profile.members.some((member) =>
    packs.some(({ packId }) => member.packId === packId) && (isWholePackMember(member) || member.kind === "hook" || member.kind === "mcp")));
}

// A yes given is saved before any plugin holding it is written, so it is on record whenever an agent can run the part.
// When writing fails part way, an installer may already have left a copy holding the part, so the plugins and the
// agents' copies are first put back without it, and the yes is withdrawn only when no copy still holds the part;
// otherwise it stays recorded and the copies holding it are named. A yes taken back is withdrawn on record first, so a
// failure on the way can never bring the part back with a later switch, and the copies still holding it are named.
function reapply(options: EngineOptions, packId: string, approvals: Approval[], destination = publicationHome(options.home)): ApplyReport | { effects: string[] } {
  const { base, current } = destination;
  const previous = loadApprovals(base);
  const grants = approvals.some((approval) => !previous.some((item) => item.id === approval.id && item.hash === approval.hash));
  const inventory: Inventory = new Map();
  const message = (error: unknown) => (error instanceof Error ? error.message : String(error));
  if (grants) {
    // Every plugin is written from the saved profiles and switches, and the agents' copies are recorded in state.json, so
    // all three are read before the yes is saved: a yes saved first could stay on record after a refusal that nothing
    // about the part caused.
    const holds = holdsParts(loadProfiles(base), [{ packId }]);
    loadSwitches(base);
    loadState(base);
    const changed = new Set<string>();
    const lostMeanwhile = watchAgentFolders(base, options);
    saveApprovals(base, approvals);
    try {
      if (holds) return apply(options.home, options, { approvals, plugins: { base, changed } });
      const effects = writeProfilePlugins(options.home, approvals, inventory, undefined, undefined, options.homes, { base, changed });
      return { effects: [...effects, ...stillActive(base, options.homes, approvals, inventory)] };
    } catch (error) {
      const problems: string[] = [];
      const leftOut: string[] = [];
      let outOfReach: string[] = [];
      try {
        const { folders, copies } = lostMeanwhile();
        outOfReach = copies.map((copy) => `the copy at ${copy}, which Packdeck could not reach`);
        // An agent's folder that closed during the write would stop this too, and leave the part in the other agents' plugins.
        const agents = foldersToLeaveOut(base, options.homes);
        leavingOut([...agents, ...closedSkillFolders(options.homes, agents), ...folders], () => {
          const plugins = { base, only: changed, leftOut };
          // If the marketplace name moved, it is no longer safe to register it. Rebuild locally and audit any copies
          // still holding the part before withdrawing its approval.
          if (holds && current()) apply(options.home, options, { approvals: previous, plugins });
          else writeProfilePlugins(base, previous, undefined, undefined, undefined, options.homes, plugins);
        });
      } catch (reconcileError) {
        problems.push(`the plugins could not all be put back without it: ${message(reconcileError)}`);
      }
      problems.push(...leftOut.filter((line) => ![message(error), ...problems].some((said) => said.includes(line))));
      // Only the copies that hold a part because of this yes keep it; a copy that was already stale says nothing here,
      // and one that cannot be checked may hold it, so it keeps the yes too. A kept staging name is no copy an
      // agent loads, so it holds no yes back however its two observations here differ.
      let held: string[];
      try {
        const before = new Set(activeCopies(base, options.homes, approvals).map(activeLine));
        held = activeCopies(base, options.homes, previous).filter((item) => !item.kept && (item.unverified || !before.has(activeLine(item)))).map(activeLine);
      } catch (auditError) {
        held = [`the agents' copies could not be checked: ${message(auditError)}`];
      }
      held.push(...outOfReach);
      if (held.length === 0) saveApprovals(base, previous);
      else problems.push(`the yes stays recorded while these copies hold it: ${held.join("; ")}`);
      if (problems.length > 0 && error instanceof Error) error.message += `; ${problems.join("; ")}`;
      throw error;
    }
  }
  // Profiles that cannot be read never keep a yes on record: it is taken back first, and the refresh names them.
  saveApprovals(base, approvals);
  return refreshWithdrawnApprovals(options, destination, approvals, holdsParts(readProfiles(base).profiles, [{ packId }]), "Packdeck took the yes back, but could not refresh the agents' copies", inventory);
}

// Writes the plugins and the agents' copies again after yeses were taken back on record. It never throws: the yeses are
// gone either way, so a failure is told among the effects.
function refreshWithdrawnApprovals(
  options: EngineOptions,
  destination: ReturnType<typeof publicationHome>,
  approvals: Approval[],
  holds: boolean,
  failPrefix: string,
  inventory: Inventory = new Map(),
): ApplyReport | { effects: string[] } {
  const message = (error: unknown) => (error instanceof Error ? error.message : String(error));
  const { base, configured } = destination;
  let effects: string[] = [];
  try {
    const orphans = removeOrphanPlugins(base);
    effects = [...orphans];
    const { state, error } = readState(base);
    const writtenSlugs = new Set<string>();
    const grokOverrides = new Map<string, GrokPluginOverrides>();
    const savedCopiesBefore = holds ? desktopSavedCopies(base, options.homes, readProfiles(base).profiles) : undefined;
    effects.push(...writeProfilePlugins(configured, approvals, inventory, undefined, undefined, options.homes, { base, withdrawalState: state }, grokOverrides, writtenSlugs));
    // The last record write may have reported a moved link only as a warning. Never register that new marketplace.
    destination.check();
    if (error !== undefined) throw new PackdeckError(error);
    if (holds) {
      const report = apply(configured, options, { approvals, plugins: { base }, savedCopiesBefore });
      return { ...report, effects: [...orphans, ...report.effects] };
    }
    effects.push(...refreshWithdrawnGrokCopies(base, options, writtenSlugs, grokOverrides));
  } catch (error) {
    return { effects: [...effects, `${failPrefix}: ${message(error)}`, ...stillActive(base, options.homes, approvals)] };
  }
  return { effects: [...effects, ...stillActive(base, options.homes, approvals, inventory)] };
}

function fileHash(skill: SkillRecord): string {
  if (skill.unreadable) return skill.directory;
  try {
    return readSkillText(skill).toString("utf8");
  } catch {
    return skill.directory;
  }
}

function validateProfileName(profiles: readonly Profile[], rawName: string, ignore?: Profile): string {
  const trimmed = rawName.trim();
  if (!trimmed) throw new PackdeckError("Enter a profile name.", "INVALID_USAGE");
  if (trimmed.length > 100 || /[\u0000-\u001f]/.test(trimmed)) throw new PackdeckError(`${trimmed} is not a profile name`, "INVALID_USAGE");
  if (profiles.some((item) => item !== ignore && item.name === trimmed)) throw new PackdeckError(`${trimmed} already exists`, "CONFLICT");
  const taken = profiles.find((item) => item !== ignore && pluginSlug(item.name) === pluginSlug(trimmed));
  if (taken) throw new PackdeckError(`${trimmed} uses the same plugin as ${taken.name}`, "CONFLICT");
  return trimmed;
}

type MemberEligibility = { ok: true; member: ProfileMember } | { ok: false; error: string };

function profileHookMember(found: HookRecord): MemberEligibility {
  if (found.sourceKind !== "library") {
    return { ok: false, error: `only library pack hooks can be added to a profile; toggle installed hook ${found.id} with packdeck hooks` };
  }
  return { ok: true, member: { packId: found.packId, kind: "hook", memberId: found.id, memberName: found.name } };
}

function profileMcpMember(found: McpServerRecord): MemberEligibility {
  if (found.sourceKind !== "library") {
    return { ok: false, error: `only library pack MCP servers can be added to a profile so user credentials stay local; toggle installed server ${found.id} directly` };
  }
  if (found.declaredIn) {
    return { ok: false, error: `embedded MCP server ${found.id} is refused: ${found.refused ?? "agents do not start tool servers declared in front matter"}` };
  }
  return { ok: true, member: { packId: found.packId, kind: "mcp", memberId: found.id, memberName: found.name } };
}

function profileAgentMember(found: AgentRecord, homes: Homes, allowRoots: string[]): MemberEligibility {
  if (found.sourceKind === "installed") {
    if (found.agentKind !== "agent" || found.id.startsWith("codex:inline-agent:") || !found.sourceFile.toLowerCase().endsWith(".md")) {
      return { ok: false, error: `only plain markdown subagent files can be added to a profile; ${found.id} cannot be packaged` };
    }
    if (found.quarantined) {
      return { ok: false, error: `agent ${found.id} is quarantined; re-enable it before adding it to a profile` };
    }
    const harnessRoot = harnessRootForInstalledPack(homes, found.packId);
    const relPath = harnessRoot ? path.relative(harnessRoot, found.sourceFile).split(path.sep).join("/") : "";
    if (!resolveInstalledAgentFile(homes, found.packId, relPath, allowRoots)) {
      return { ok: false, error: `agent ${found.id} is outside allowed agent folders, linked, or not a plain markdown file` };
    }
    return {
      ok: true,
      member: { packId: found.packId, kind: "agent", memberId: found.id, memberName: found.name, relativePath: relPath },
    };
  }
  return { ok: true, member: { packId: found.packId, kind: "agent", memberId: found.id, memberName: found.name } };
}

function profileCommandMember(found: SlashCommandRecord, homes: Homes, allowRoots: string[]): MemberEligibility {
  if (found.sourceKind === "installed") {
    if (found.quarantined) {
      return { ok: false, error: `command ${found.id} is quarantined; re-enable it before adding it to a profile` };
    }
    const harnessRoot = harnessRootForInstalledPack(homes, found.packId);
    const relPath = harnessRoot ? path.relative(harnessRoot, found.sourceFile).split(path.sep).join("/") : "";
    if (!resolveInstalledCommandFile(homes, found.packId, relPath, allowRoots)) {
      return { ok: false, error: `command ${found.id} is outside allowed command folders, linked, or not a plain markdown file` };
    }
    return {
      ok: true,
      member: { packId: found.packId, kind: "command", memberId: found.id, memberName: found.name, relativePath: relPath },
    };
  }
  return { ok: true, member: { packId: found.packId, kind: "command", memberId: found.id, memberName: found.name } };
}

function resolveProfileMemberInput(
  options: EngineOptions,
  item: { packId: string; skillName?: string; relativePath?: string; kind?: ProfileMemberKind; memberId?: string; memberName?: string },
): ProfileMember {
  if (item.kind === "hook") {
    const query = item.memberId ?? item.memberName ?? item.packId;
    const hooks = scanHooks(options.homes, options.home);
    let found = hooks.find((hook) => item.memberId && hook.id === item.memberId && (!item.packId || hook.packId === item.packId));
    if (!found && item.packId && item.memberName) {
      const matches = hooks.filter((hook) => hook.packId === item.packId && hook.name.toLowerCase() === item.memberName!.toLowerCase());
      if (matches.length > 1) {
        throw new PackdeckError(`multiple hooks match "${item.memberName}" in ${item.packId}: ${matches.map((m) => m.id).join(", ")}; pass an exact hook id`, "INVALID_USAGE");
      }
      found = matches[0];
    }
    if (!found && !item.packId && item.memberName) {
      const matches = hooks.filter((hook) => hook.name.toLowerCase() === item.memberName!.toLowerCase());
      if (matches.length > 1) {
        throw new PackdeckError(`multiple hooks match "${item.memberName}": ${matches.map((m) => m.id).join(", ")}; pass --pack or an exact hook id`, "INVALID_USAGE");
      }
      found = matches[0];
    }
    if (!found && !item.memberId && !item.memberName && item.packId) {
      found = hooks.find((hook) => hook.id === item.packId);
    }
    if (!found) throw new PackdeckError(`no hook found: ${query}`, "NOT_FOUND");
    const checked = profileHookMember(found);
    if (!checked.ok) throw new PackdeckError(checked.error, "REFUSED");
    return checked.member;
  }
  if (item.kind === "agent") {
    const query = item.memberId ?? item.memberName ?? item.packId;
    const agents = scanAgents(options.homes, options.home);
    let found = agents.find((agent) => item.memberId && agent.id === item.memberId && (!item.packId || agent.packId === item.packId));
    if (!found && item.packId && item.memberName) {
      const matches = agents.filter((agent) => agent.packId === item.packId && agent.name.toLowerCase() === item.memberName!.toLowerCase());
      if (matches.length > 1) {
        throw new PackdeckError(`multiple agents match "${item.memberName}" in ${item.packId}: ${matches.map((m) => m.id).join(", ")}; pass an exact agent id`, "INVALID_USAGE");
      }
      found = matches[0];
    }
    if (!found && !item.packId && item.memberName) {
      const matches = agents.filter((agent) => agent.name.toLowerCase() === item.memberName!.toLowerCase());
      if (matches.length > 1) {
        throw new PackdeckError(`multiple agents match "${item.memberName}": ${matches.map((m) => m.id).join(", ")}; pass --pack or an exact agent id`, "INVALID_USAGE");
      }
      found = matches[0];
    }
    if (!found && !item.memberId && !item.memberName && item.packId) {
      found = agents.find((agent) => agent.id === item.packId);
    }
    if (!found) throw new PackdeckError(`no agent found: ${query}`, "NOT_FOUND");
    const checked = profileAgentMember(found, options.homes, options.allowRoots);
    if (!checked.ok) throw new PackdeckError(checked.error, "REFUSED");
    return checked.member;
  }
  if (item.kind === "mcp") {
    const query = item.memberId ?? item.memberName ?? item.packId;
    const servers = scanMcpServers(options.homes, options.home);
    let found = item.memberId
      ? servers.find((srv) => srv.id === item.memberId && (!item.packId || srv.packId === item.packId))
      : undefined;
    if (!found && !item.memberId && item.memberName) {
      found = servers.find((srv) => srv.id === item.memberName && (!item.packId || srv.packId === item.packId));
    }
    if (!found && !item.memberId && item.packId && item.memberName) {
      const matches = servers.filter((srv) => srv.packId === item.packId && srv.name.toLowerCase() === item.memberName!.toLowerCase());
      if (matches.length > 1) {
        throw new PackdeckError(`multiple MCP servers match "${item.memberName}" in ${item.packId}: ${matches.map((m) => m.id).join(", ")}; pass an exact server id`, "INVALID_USAGE");
      }
      found = matches[0];
    }
    if (!found && !item.memberId && !item.packId && item.memberName) {
      const matches = servers.filter((srv) => srv.name.toLowerCase() === item.memberName!.toLowerCase());
      if (matches.length > 1) {
        throw new PackdeckError(`multiple MCP servers match "${item.memberName}": ${matches.map((m) => m.id).join(", ")}; pass --pack or an exact server id`, "INVALID_USAGE");
      }
      found = matches[0];
    }
    if (!found && !item.memberId && !item.memberName && item.packId) {
      found = servers.find((srv) => srv.id === item.packId);
    }
    if (!found) throw new PackdeckError(`no MCP server found: ${query}`, "NOT_FOUND");
    const checked = profileMcpMember(found);
    if (!checked.ok) throw new PackdeckError(checked.error, "REFUSED");
    return checked.member;
  }
  if (item.kind === "command") {
    const query = item.memberId ?? item.memberName ?? item.packId;
    const commands = scanCommands(options.homes, options.home);
    let found = item.memberId
      ? commands.find((cmd) => cmd.id === item.memberId && (!item.packId || cmd.packId === item.packId))
      : undefined;
    if (!found && !item.memberId && item.memberName) {
      found = commands.find((cmd) => cmd.id === item.memberName && (!item.packId || cmd.packId === item.packId));
    }
    if (!found && !item.memberId && item.packId && item.memberName) {
      const matches = commands.filter((cmd) => cmd.packId === item.packId && cmd.name.toLowerCase() === item.memberName!.toLowerCase());
      if (matches.length > 1) {
        throw new PackdeckError(`multiple commands match "${item.memberName}" in ${item.packId}: ${matches.map((m) => m.id).join(", ")}; pass an exact command id`, "INVALID_USAGE");
      }
      found = matches[0];
    }
    if (!found && !item.memberId && !item.packId && item.memberName) {
      const matches = commands.filter((cmd) => cmd.name.toLowerCase() === item.memberName!.toLowerCase());
      if (matches.length > 1) {
        throw new PackdeckError(`multiple commands match "${item.memberName}": ${matches.map((m) => m.id).join(", ")}; pass --pack or an exact command id`, "INVALID_USAGE");
      }
      found = matches[0];
    }
    if (!found && !item.memberId && !item.memberName && item.packId) {
      found = commands.find((cmd) => cmd.id === item.packId);
    }
    if (!found) throw new PackdeckError(`no slash command found: ${query}`, "NOT_FOUND");
    const checked = profileCommandMember(found, options.homes, options.allowRoots);
    if (!checked.ok) throw new PackdeckError(checked.error, "REFUSED");
    return checked.member;
  }
  return item.skillName === undefined
    ? { packId: item.packId }
    : item.relativePath === undefined
      ? { packId: item.packId, skillName: item.skillName }
      : { packId: item.packId, skillName: item.skillName, relativePath: item.relativePath };
}

function hasProfileMember(profile: Profile, item: ProfileMember): boolean {
  if (item.kind === "hook" || item.kind === "agent" || item.kind === "mcp" || item.kind === "command") {
    return profile.members.some((m) => {
      if (m.kind !== item.kind) return false;
      if (item.memberId) return m.memberId === item.memberId;
      return m.packId === item.packId && item.memberName !== undefined && m.memberName === item.memberName;
    });
  }
  if (item.skillName === undefined) {
    return profile.members.some(
      (m) => (m.kind === undefined || m.kind === "skill") && m.packId === item.packId && m.skillName === undefined,
    );
  }
  return profile.members.some(
    (m) =>
      (m.kind === undefined || m.kind === "skill") &&
      m.packId === item.packId &&
      (m.skillName === undefined || m.skillName === item.skillName),
  );
}

function appendProfileMember(profile: Profile, item: ProfileMember): void {
  if (item.kind === "hook" || item.kind === "agent" || item.kind === "mcp" || item.kind === "command") {
    profile.members.push({
      packId: item.packId,
      kind: item.kind,
      ...(item.memberId !== undefined ? { memberId: item.memberId } : {}),
      ...(item.memberName !== undefined ? { memberName: item.memberName } : {}),
      ...(item.relativePath !== undefined ? { relativePath: item.relativePath } : {}),
    });
    return;
  }
  profile.members.push(
    item.skillName === undefined
      ? { packId: item.packId }
      : item.relativePath === undefined
        ? { packId: item.packId, skillName: item.skillName }
        : { packId: item.packId, skillName: item.skillName, relativePath: item.relativePath },
  );
}

// Whether dedupe --fix's applied.effects already names this closed Antigravity, Codex or Claude Code plugins or cache
// folder in plain words (resolving linked agent homes so both CLI and desktop app agree).
function closedPluginWarningCovered(warn: DedupeWarning, effects: readonly string[]): boolean {
  if (warn.code !== "unreadable-path" || !warn.path) return false;
  if (!warn.message.startsWith(`${warn.path} could not be read (`) && !warn.message.startsWith(`${warn.path} could not be listed (`)) return false;
  const places = [warn.path];
  try {
    const real = fs.realpathSync.native(warn.path);
    if (real !== warn.path) places.push(real);
  } catch {
    try {
      const realParent = fs.realpathSync.native(path.dirname(warn.path));
      const joined = path.join(realParent, path.basename(warn.path));
      if (joined !== warn.path) places.push(joined);
    } catch {}
  }
  return places.some((place) => effects.some((line) =>
    ((line.startsWith(`Packdeck could not open ${place} (`) || line.startsWith(`Packdeck could not open ${place}, `))
      && (line.includes(", so it changed nothing there and left Antigravity's settings for unchecked profile plugins")
        || line.includes(", so it changed nothing there and could not check ")))
    || ((line.startsWith(`Packdeck could not list ${place} (`) || line.startsWith(`Packdeck could not list ${place}, `))
      && line.includes(", so it could not check all of "))
  ));
}

export type { Homes };
