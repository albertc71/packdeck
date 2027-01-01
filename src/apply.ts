import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { assertCommandsStopped } from "./command-records.ts";
import { libraryCommandId } from "./commands.ts";
import { COPY_HARNESSES, givenHarnesses, isSavedCopy } from "./copy-switches.ts";
import { antigravityPluginEnabled, assertPluginsOpen, buildApplyDedupePlan, cannotCheckPlugins, copiesAfterUndo, copiesOutOfSight, createSwitchReads, GROK_COMPAT_KEYS, GROK_COMPAT_SECTIONS, hasDottedGrokCompat, hookClashName, planGrokPdGuard, readClaudePdPlugins, streamPlainFile, tomlScalarParts, type ApplyDedupePlan, type DedupeApplyPreview, type DedupeCopyChange, type DedupeOmission, type ProfilePluginDedupe } from "./dedupe.ts";
import { withPlannedPlugins, type PlannedFile, type PluginPlan } from "./planned-skills.ts";
import { editJsonStringArray, setJsonKey } from "./json-edit.ts";
import { approvedNow, APPROVALS_FILE, loadApprovals, readApprovals, loadRefusals, saveApprovals, dropRefusals, type Approval, type ApprovalsRead, type Refusal } from "./approvals.ts";
import { blockedByPlainFile, configHarnessesForRoot, entityAllowRoots, insideRoot, installedAgentPlace, installedCommandPlace, isPluginSlug, linkedTargets, missingPlainly, packFilesRoot, pluginSlug, reachedThroughLink, readPlain, readRegularText, resolvedPlace, resolveHarnessHomes, routeLeaf, type RouteWatch, indexFolderSpellings, sameFolderSpelledPlainly, skillLinkName, skillNameKey } from "./paths.ts";
import { HARNESSES, reloadLine, type HarnessSpec } from "./harness-registry.ts";
import { closedBy, closedFolderCliCode, closedSkillFolders, couldNotOpen, emptiedAgentFolders, foldersToLeaveOut, isLeftOut, leavingOut, leftOutAt, placesBesideJournals, refuseLeftOut, unopenedParent, whileShowing, type ClosedFolder } from "./closed-folders.ts";
import { absentAgents, blockedSettingsAgents, isFolder, readersOfRoot, withPresentAgents } from "./harnesses.ts";
import { antigravityConfigFaults, antigravityRepeatedKeyLabels, normalizePath, parseAntigravityConfig, readAntigravitySettings, readGrokDisabled, type SettingsReader } from "./harness-state.ts";
import { modLeftOut, modsBesideParts } from "./mods.ts";
import { antigravityHookGrouped, byName, COMMANDS_RECORD, commandSkill, literal, MANIFESTS, declareIn, eachEntry, filesSource, folderSource, SOURCE_LIMITS, gateFrontMatter, lostWith, packParts, PART_WORDS, PARTS_RECORD, readPayload, targetEntry, toolsAsList, unexpectedPayload, unreadMayBe, unreadMayHold, unsearchedFolders, type HookTarget, type Inventory, type Payload, type Target, type TextFile } from "./plugin-parts.ts";
import { discoverSkills, frontmatter, isGone, listSkillFiles, readSkillText, skillTextFile } from "./skills.ts";
import { CommandStillRunning, PackdeckError, availableMembers, collectingSettingsErrors, inventorySkills, isSkillMember, isWholePackMember, loadPacks, loadProfiles, loadQuarantine, loadSettings, loadState, packageRunnersAllowed, packStorage, presentSkills, readProfiles, readSwitches, loadSwitches, pluginSkills, recordedName, removeTree, saveState, saveSwitches, scanInstalled, settingsRead, settingsText, skillPlace, skillRealFolder, loadProfilesFile, readState, STATE_FILE, type LeaveOut, type PackdeckSettings } from "./store.ts";
import { claudeInstalls, forgetInstall, forgetInstalls, installsDone, rememberInstall } from "./agent-installs.ts";
import { afterPluginCommit, changeForUndo, checkWriteRoute, ensurePluginDirectory, heldFile, heldFolder, isPluginTracked, keepWithWrite, leavePluginCopy, pluginExpectedDigest, pluginWriteActive, preparePluginCopy, refuseWaiting, replacePluginPath, writeDigest, writeNode } from "./plugin-writes.ts";
import { CODEX_KEY, journalView, rebindCodexJournalUpdate, type JournalView } from "./plugins.ts";
import { ownFileText } from "./profile-previews.ts";
import { PATH_REFUSED, profileOwnFile } from "./quarantine.ts";
import { antigravityPluginStates, MAX_JSON_BYTES, skillsKeptByPlugins, type AntigravityPluginInspection } from "./native-plugins.ts";
import { assertPlainWritableSettingsTarget, type SettingsAccess } from "./settings-access.ts";
import { whileLinksSettle } from "./settings-staging.ts";
import { atomicRemoveSettings, atomicWrite, atomicWriteSettings } from "./transaction.ts";
import { assignmentValue, CodexSkillConfigError, editTomlStringArray, findTables, hasDottedTableConflict, removeAssignment, replaceAssignmentValue, skillsConfigValue, tableExists, tableIsBare, tableIsEmpty, arrayIsBare, tomlArrayValueItems, tomlKeyExists, tomlStringArrayItems, tomlTableHeaders, upsertSkillsConfig, upsertTable } from "./toml-edit.ts";
import type { AgentId, ApplyReport, Clash, CommandRunner, FileJournal, GrokDedupeMode, HarnessId, Homes, InstalledCopy, PackRecord, Profile, ProfileMember, SavedCopy, SkillRecord, SkillSwitch, StateFile } from "./types.ts";
import { desktopSavedCopies, newlyBehindSavedCopyEffects } from "./saved-copies.ts";
import { agentName } from "./harness-registry.ts";
import { outermostClosed } from "./closed-folders.ts";
import { briefly } from "./restore-leftovers.ts";
import { journalAgents, journalOwnerAgent, settingsNames, restoreScopeCliArgs, withRestoreDetail, type RestoreLeftoverDetail, type RestoreLeftoverEntry, type RestoreLeftoverObserved, type RestoreRun } from "./restore-plan.ts";
import { resolveLinks } from "./resolve-links.ts";

const GROK_NAME = agentName("grok");

const active = (homes: Homes, spec: HarnessSpec) => !homes.inactiveAgents?.includes(spec.id);

function withoutBlockedHomes(homes: Homes): Homes {
  const blocked = [...blockedSettingsAgents(homes)];
  if (!blocked.length) return homes;
  return { ...homes, inactiveAgents: [...new Set([...(homes.inactiveAgents ?? []), ...blocked])] };
}
const profileAgents = HARNESSES.filter((spec) => spec.profile !== "none" && spec.profile !== "grok-copy");
export const EFFECTS = profileAgents.map(reloadLine);
export const GROK_EFFECT = reloadLine(HARNESSES.find((spec) => spec.profile === "grok-copy")!);

// Match committed paths, not the list of editors that were invited to reconcile settings.
export function settingsReloads(homes: Homes, files: string[]): string[] {
  if (!files.length) return [];
  const changed = new Set(files);
  const resolved = resolveHarnessHomes(homes);
  return HARNESSES.filter(({ settings }) => {
    if (!settings) return false;
    const folder = resolved[settings.home];
    const names = settingsNames(settings.home, settings.file);
    return names.some((name) => changed.has(copyKey(path.join(folder, name))));
  }).map(reloadLine);
}

const writes = Symbol("agent settings writes");
// confirm is the check the write passed just before it, run again before the write is undone, so rollback writes a
// file only where the write itself would have. journal is Packdeck's record of the file as it stood with this write, kept
// when the write cannot be undone; a write without one leaves the file to the record from before the switch.
type SettingsWrite = { file: string; before: string | null; after: string | null; confirm?: () => void; access?: SettingsAccess; journal?: FileJournal };

export interface ApplyOptions {
  [writes]?: SettingsWrite[];
  restoreReloads?: string[];
  homes: Homes;
  allowRoots: string[];
  beforeWrite?: (file: string) => void;
  registerWithCli?: boolean;
  runner?: CommandRunner;
}

export function clashes(home: string, profiles = loadProfiles(home), switches = loadSwitches(home), packs = loadPacks(home), includeOff = false): Clash[] {
  const packsById = new Map(packs.map((pack) => [pack.id, pack]));
  const given = givenHarnesses(packs, switches);
  const { approvals } = readApprovals(home);
  const inventory: Inventory = new Map();
  const names = new Map<string, string[]>();
  const hookHolders = new Map<string, { name: string; profiles: string[] }>();
  const agentHolders = new Map<string, { name: string; profiles: string[] }>();
  const mcpHolders = new Map<string, { name: string; profiles: string[] }>();
  const commandHolders = new Map<string, { name: string; profiles: string[] }>();
  const recordHolder = (map: Map<string, { name: string; profiles: string[] }>, key: string, displayName: string, profileName: string) => {
    const entry = map.get(key) ?? { name: displayName, profiles: [] };
    if (!entry.profiles.includes(profileName)) entry.profiles.push(profileName);
    map.set(key, entry);
  };
  for (const profile of profiles) {
    if (!profile.on && !includeOff) continue;
    // The app reads this to open, so a skill whose folder is gone or closed must not throw here and hide every screen.
    // It still counts under its recorded name for as long as an agent would get it back: the profile holds it, and loads
    // it again when it is back.
    const kept = availableMembers(profile, packs);
    const avail = availableMembers(kept, packs, true);
    const gone = kept.members.flatMap((member) =>
      isSkillMember(member) && member.skillName && !avail.members.includes(member) ? [{ packId: member.packId, name: member.skillName, relativePath: member.relativePath }] : []);
    const skills = inventorySkills(avail, packs);
    if (!skills) continue;
    for (const skill of [...skills, ...gone]) {
      if (given(skill).length === 0) continue;
      const holders = names.get(skill.name) ?? [];
      if (!holders.includes(profile.name)) holders.push(profile.name);
      names.set(skill.name, holders);
    }

    const wholePackIds = new Set(
      avail.members
        .filter((member) => member.skillName === undefined && (member.kind === undefined || member.kind === "skill"))
        .map((member) => member.packId),
    );
    const hookMembers = avail.members.filter((member) => member.kind === "hook");
    const agentMembers = avail.members.filter((member) => member.kind === "agent");
    const mcpMembers = avail.members.filter((member) => member.kind === "mcp");
    const commandMembers = avail.members.filter((member) => member.kind === "command");
    const candidatePackIds = [
      ...new Set([
        ...wholePackIds,
        ...[...hookMembers, ...agentMembers, ...mcpMembers, ...commandMembers]
          .filter((member) => !member.packId.startsWith("installed:"))
          .map((member) => member.packId),
      ]),
    ];

    const matchedHookIds = new Set<string>();
    for (const packId of candidatePackIds) {
      const pack = packsById.get(packId);
      if (!pack || pack.libraryOnly) continue;
      const isWhole = wholePackIds.has(packId);
      const packRoot = packFilesRoot(home, pack.id);
      for (const parts of packParts(packRoot, pack, inventory, { allowPackageRunners: packageRunnersAllowed(home) })) {
        const rootRel = path.relative(packRoot, parts.root).split(path.sep).join("/") || ".";
        for (const hook of parts.hooks) {
          if (hook.inText) continue;
          const explicitlyPicked = hookMembers.some((member) => member.packId === packId && member.memberId === hook.id);
          if (!isWhole && !explicitlyPicked) continue;
          if (!explicitlyPicked && !approvedNow(approvals, hook)) continue;
          matchedHookIds.add(hook.id);
          const displayName = hookClashName(hook);
          recordHolder(hookHolders, displayName.toLowerCase(), displayName, profile.name);
        }
        for (const agent of parts.agents) {
          const agentName = frontmatter(agent.bytes.toString("utf8"), "name") ?? agent.name.replace(/\.md$/i, "");
          const explicitlyPicked = agentMembers.some(
            (member) =>
              member.packId === packId &&
              (member.memberId === `library:${packId}:agent:${agent.name}` ||
                member.memberId === agent.name ||
                member.memberName?.toLowerCase() === agentName.toLowerCase()),
          );
          if (!isWhole && !explicitlyPicked) continue;
          recordHolder(agentHolders, agentName.toLowerCase(), agentName, profile.name);
        }
        for (const server of parts.servers) {
          if (server.inText) continue;
          const explicitlyPicked = mcpMembers.some((member) => member.packId === packId && member.memberId === server.id);
          if (!isWhole && !explicitlyPicked) continue;
          if (!explicitlyPicked && !approvedNow(approvals, server)) continue;
          recordHolder(mcpHolders, server.key.toLowerCase(), server.key, profile.name);
        }
        for (const command of parts.commands) {
          const cmdName = command.name.replace(/\.md$/i, "");
          const cmdId = libraryCommandId(packId, rootRel, command.file);
          const explicitlyPicked = commandMembers.some(
            (member) =>
              member.packId === packId &&
              (member.memberId ? member.memberId === cmdId : member.memberName?.toLowerCase() === cmdName.toLowerCase()),
          );
          if (!isWhole && !explicitlyPicked) continue;
          recordHolder(commandHolders, cmdName.toLowerCase(), cmdName, profile.name);
        }
      }
    }
    for (const member of hookMembers) {
      if (member.memberId && matchedHookIds.has(member.memberId)) continue;
      const displayName = member.memberName ?? member.memberId ?? member.packId;
      recordHolder(hookHolders, displayName.toLowerCase(), displayName, profile.name);
    }
    for (const member of agentMembers) {
      if (!member.packId.startsWith("installed:")) continue;
      const fallback = path.basename(member.relativePath ?? member.memberId ?? member.packId).replace(/\.(?:agent\.md|md|toml)$/i, "");
      const displayName = member.memberName ?? fallback;
      recordHolder(agentHolders, displayName.toLowerCase(), displayName, profile.name);
    }
    for (const member of commandMembers) {
      if (!member.packId.startsWith("installed:")) continue;
      const fallback = path.basename(member.relativePath ?? member.memberId ?? member.packId).replace(/\.md$/i, "");
      const displayName = member.memberName ?? fallback;
      recordHolder(commandHolders, displayName.toLowerCase(), displayName, profile.name);
    }
  }
  return [
    ...[...names.entries()]
      .filter(([, holders]) => holders.length > 1)
      .map(([name, profiles]) => ({ name, profiles })),
    ...[...hookHolders.values()]
      .filter(({ profiles: holders }) => holders.length > 1)
      .map(({ name, profiles: holders }) => ({ name, profiles: holders, kind: "hook" as const })),
    ...[...agentHolders.values()]
      .filter(({ profiles: holders }) => holders.length > 1)
      .map(({ name, profiles: holders }) => ({ name, profiles: holders, kind: "agent" as const })),
    ...[...mcpHolders.values()]
      .filter(({ profiles: holders }) => holders.length > 1)
      .map(({ name, profiles: holders }) => ({ name, profiles: holders, kind: "mcp" as const })),
    ...[...commandHolders.values()]
      .filter(({ profiles: holders }) => holders.length > 1)
      .map(({ name, profiles: holders }) => ({ name, profiles: holders, kind: "command" as const })),
  ];
}

// Clashes across every profile as if all were on, so previews can project a switch's clashes before writing anything.
export function allProfileClashes(home: string, profiles = loadProfiles(home), switches = loadSwitches(home)): Clash[] {
  if (profiles.length < 2) return [];
  return clashes(home, profiles, switches, loadPacks(home), true);
}

function codexSkillSettings(options: ApplyOptions): string {
  const file = path.join(options.homes.codex, "config.toml");
  assertGrokSettingsProtected(options, [file]);
  return file;
}

export function codexSkillAvailability(options: ApplyOptions): (skillMd: string) => boolean {
  try {
    const place = settingsPlace(codexSkillSettings(options), options.allowRoots);
    const text = fs.existsSync(place) ? fs.readFileSync(place, "utf8") : "";
    return (skillMd) => {
      try { return skillsConfigValue(text, skillMd) !== "false"; }
      catch { return false; }
    };
  } catch {
    return () => false;
  }
}

// Ask approves one settings entry, and with every profile off that entry is all it writes. A profile that is on follows
// each switch at once, so the press then applies the switches as the Skills page does.
export function switchOffCodexSkill(home: string, options: ApplyOptions, skillMd: string, entry: SkillSwitch, verifyTarget: () => void): ApplyReport {
  assertCommandsStopped(home);
  const file = codexSkillSettings(options);
  const switches = [...loadSwitches(home).filter((other) => other.packId !== entry.packId || other.relativePath !== entry.relativePath || other.name !== entry.name || other.harness !== "codex"), entry];
  if (loadProfiles(home).some((profile) => profile.on)) {
    if (!codexSkillAvailability(options)(skillMd)) throw new PackdeckError("the suggested skill is off or its Codex setting could not be checked");
    // Ask names a skill as its file does now, and apply() writes a setting only for a skill recorded under that name.
    if (!scanInstalled(options.homes, home).some((skill) => skill.packId === entry.packId && skill.relativePath === entry.relativePath && skill.name === entry.name)) {
      throw new PackdeckError(`no skill ${entry.name} is recorded at ${entry.relativePath} in ${entry.packId}, so Ask cannot switch it off; use its switch in Skills`);
    }
    // The plugins are written in between, so the skill is checked again right before its setting is.
    const beforeWrite = (written: string) => {
      options.beforeWrite?.(written);
      if (written === file) verifyTarget();
    };
    return apply(home, { ...options, beforeWrite }, { switches, selectedSwitches: [entry], keepSwitches: switches });
  }
  refuseLeftOut(file);
  const state = loadState(home);
  const report = { clashes: clashes(home), effects: ["Codex: start a new session"], commands: [] };
  return settingsTransaction(home, options, (writeOptions) => {
    // No profile is written here, which would record the agents' own copies again. The setting reaches a link to the skill too.
    rememberCopies(state, (state.installedCopies ?? []).map((copy) => [copy.path, copy.realPath].includes(path.dirname(skillMd)) ? { ...copy, loadedBy: copy.loadedBy.filter((agent) => agent !== "codex") } : copy));
    editOwned(home, state, file, writeOptions, (text, place) => {
      if (skillsConfigValue(text, skillMd) === "false") throw new PackdeckError("the suggested skill is already switched off in Codex");
      return rememberSkillsConfig(state, place, text, skillMd, false);
    }, verifyTarget, undefined, undefined, undefined, "codex");
    saveSwitches(home, switches);
    return report;
  });
}

// Writes the saved profiles again after a switch moved a skill's folder, a subagent's file or a command's file. A move
// changes which agents load a skill or subagent themselves, and so which copies a profile needs, and a command switched on
// again may be one a profile had to leave out; report is null when no profile is touched, which touches tells of a move
// that only some profiles can notice. The move stands on its own, so profiles that cannot be read or written are named in
// unwritten and do not undo it.
export function applyAfterMove(home: string, options: ApplyOptions, agentsOff?: SwitchedOffAgent[], touches: (profile: Profile) => boolean = () => true): { report: ApplyReport | null; unwritten: string | null } {
  try {
    return { report: loadProfiles(home).some(touches) ? apply(home, options, { agentsOff }) : null, unwritten: null };
  } catch (error) {
    return { report: null, unwritten: `The switch went through, but Packdeck could not write the saved profiles again: ${errorMessage(error)}` };
  }
}

// What a terminal that loads one profile needs: the profile's generated plugin as it is with only that profile on, and
// which plugins the agent turns on for it. It writes only Packdeck's own marketplace, never an agent's settings or
// copies, and with write false nothing at all.
export function windowPlugin(home: string, rawOptions: ApplyOptions, name: string, agent: "claude" | "codex", write: boolean): {
  slug: string;
  marketplace: string;
  profile: Profile;
  packs: PackRecord[];
  enabled: Map<string, boolean>;
  omissions: DedupeOmission[];
  // Whether Codex holds the copy of this plugin that it would have to load; Claude Code loads the plugin where it is.
  installed: boolean;
  notices: string[];
} {
  const destination = publicationHome(home);
  const base = destination.base;
  assertCommandsStopped(base, { readOnly: !write });
  const options: ApplyOptions = { ...rawOptions, homes: withPresentAgents(rawOptions.homes) };
  const profiles = loadProfiles(base);
  const variant = profiles.map((item) => ({ ...item, on: item.name === name }));
  const profile = variant.find((item) => item.name === name);
  if (!profile) throw new PackdeckError(`no profile ${name}`, "NOT_FOUND");
  const packs = publicationPacks(base, home, loadPacks(base));
  const state = loadState(base);
  if (write) checkProfileOwnership(base, options, profiles, state);
  const approvals = loadApprovals(base);
  const switches = loadSwitches(base);
  const inventory: Inventory = new Map();
  const settings = loadSettings(base);
  const dedupePlan = createSwitchReads().plan(() => buildApplyDedupePlan(base, options.homes, variant, packs, approvals, inventory, switches, settings.grokDedupeMode ?? "smart-omission"));
  const slug = pluginSlug(profile.name);
  // Agent settings name the configured marketplace; the files are written to the library it resolves to.
  const marketplace = path.join(home, "generated", "marketplace");
  if (write) {
    destination.check();
    assertPlainGeneratedMarketplace(base, [profile]);
    writeMarketplace(base, profiles, packs);
  }
  const preview: { unchangedManifest?: string } | undefined = write ? undefined : {};
  const notices = writeProfilePlugin(base, profile, packs, approvals, inventory, preview, undefined, undefined, destination, undefined, switches, undefined, dedupePlan.bySlug.get(slug), undefined, options.homes, options.allowRoots, undefined, true);
  const takeovers = discoverTakeovers(options.homes, packs, readIf, settingsEdit);
  const enabled = desiredPlugins(agent, variant, takeovers, settings.singleSkillSwitch === "on");
  let installed = true;
  const id = `${slug}@packdeck`;
  if (agent === "codex" && enabled.get(id)) {
    const place = placeIf(path.join(options.homes.codex, "config.toml"), options.allowRoots);
    const book = place === null ? undefined : state.files[bookKey(place)];
    // Codex's copy is current only when the published plugin is what a write would make now: an edit to a profile that
    // is off, or to a pack's files, publishes nothing.
    installed = !!book && codexCopyCurrent(place!, book, id, marketplace, () => preview?.unchangedManifest);
  }
  return { slug, marketplace, profile, packs, enabled, omissions: dedupePlan.omissions.filter((item) => item.slug === slug), installed, notices };
}

type SwitchedOffAgent = { id: string; name: string };

// For a change that may have to be put back: changed receives the name of each generated plugin the change makes different.
// Putting it back is then given those as only, so every other plugin keeps a skill whose folder is away by then, and
// leftOut receives a line for each thing a plugin that is written goes without.
export type PluginWrites = { base?: string; changed?: Set<string>; only?: ReadonlySet<string>; leftOut?: string[] };

// Agent settings name the configured marketplace. All writes, including rollback of earlier profiles, belong to
// the same physical library even if that name is redirected between two writes.
export function publicationHome(configured: string, base = resolvedPlace(configured)) {
  if (base === null) throw new PackdeckError(`${configured} is reached through a link or could not be checked`, "REFUSED");
  const current = () => resolvedPlace(configured) === base;
  const check = () => {
    if (!current()) throw new PackdeckError(`${configured} is reached through a link or moved while Packdeck was writing it`, "REFUSED");
  };
  // A completed switch still needs its result after a refusal, but never from the replacement library.
  const forRead = () => current() ? configured : base;
  return { base, configured, current, check, forRead };
}

// Saved copies name the configured library. Discover their manifests and read their skills from the same pinned
// tree, even when rollback starts after the link moved. Installed skills belong to their own roots instead.
export function publicationPacks(home: string, configured: string, packs = loadPacks(home)): PackRecord[] {
  if (home === configured) return packs;
  return packs.map((pack) => {
    if (pack.manifestHome || packStorage(home, pack) !== "copy") return pack;
    const from = packFilesRoot(configured, pack.id);
    const to = packFilesRoot(home, pack.id);
    return { ...pack, skills: pack.skills.map((skill) => ({
      ...skill, directory: underResolved(from, to, skill.directory) ?? skill.directory,
    })) };
  });
}

export function apply(
  configured: string,
  rawOptions: ApplyOptions,
  pending?: { profiles?: Profile[]; switches?: SkillSwitch[]; selectedSwitches?: SkillSwitch[]; keepSwitches?: SkillSwitch[]; approvals?: Approval[]; checkedHomes?: Homes; agentsOff?: SwitchedOffAgent[]; plugins?: PluginWrites; profileSwitch?: boolean; removedSkillNames?: string[]; savedCopiesBefore?: SavedCopy[] },
): ApplyReport {
  const destination = publicationHome(configured, pending?.plugins?.base);
  const home = destination.base;
  assertCommandsStopped(home);
  const assertCheckedAgents = () => {
    if (!pending?.checkedHomes) return;
    const expected = new Set(pending.checkedHomes.inactiveAgents ?? []);
    const actual = new Set(withPresentAgents(rawOptions.homes).inactiveAgents ?? []);
    if (HARNESSES.some((spec) => spec.settings && expected.has(spec.id) !== actual.has(spec.id))) {
      throw new PackdeckError("the installed agent folders changed during Apply; review this set again", "CONFLICT");
    }
  };
  assertCheckedAgents();
  const options: ApplyOptions = { ...rawOptions, homes: pending?.checkedHomes ?? withPresentAgents(rawOptions.homes) };
  const profiles = pending?.profiles ?? loadProfiles(home);
  const switches = pending?.switches ?? loadSwitches(home);
  const storedPacks = loadPacks(home);
  const packs = publicationPacks(home, configured, storedPacks);
  let beforeJournal: JournalView | null = null;
  if (!pluginWriteActive()) {
    try { beforeJournal = journalView(path.join(home, "state.json")); }
    catch { beforeJournal = null; }
  }
  const state = loadState(home);
  // Read before the switch is worked out, which reads the agents' folders too: one emptied meanwhile held something when it
  // began.
  const held = readHeld(options, state);
  // Where each of those folders led then. A link may be pointed at another folder at any time in the switch.
  const places = new Map(settingsFolders(options.homes).map(({ agent, folder }) => [agent, resolvedPlace(folder)]));
  // A switch leaves a folder it found emptied out before it comes here. Any other change stops, as at a closed folder, and so
  // does a switch whose folder was emptied since.
  const emptied = emptiedAgentFolders(home, options.homes).find((folder) => !isLeftOut(folder.path));
  if (emptied) throw new PackdeckError(`${couldNotOpen(emptied)}, so it stopped and kept its record of what it wrote there. Try again once its files are back. If you emptied it yourself, put any file in it first`, closedFolderCliCode(emptied));
  checkProfileOwnership(home, options, profiles, state);
  rememberHomes(state, options.homes);
  // The yeses to write with are passed here by a switch, which has already saved them: a yes given is on record before
  // an agent can run its part, and a yes taken back is withdrawn before any plugin leaves it.
  const approvals = pending?.approvals ?? loadApprovals(home);
  const inventory: Inventory = new Map();
  const settings = loadSettings(home);
  const singleSkillSwitch = settings.singleSkillSwitch === "on";
  const grokDedupeMode: GrokDedupeMode = settings.grokDedupeMode ?? "smart-omission";
  // The plugins are written before the settings, and leave a skill out only for an agent that loads it itself once both are.
  const nextSettings = settingsAfterSwitches(home, options, state, storedPacks, switches, grokDedupeMode);
  const reads = createSwitchReads();
  const dedupePlan = reads.plan(() => buildApplyDedupePlan(home, options.homes, profiles, packs, approvals, inventory, switches, grokDedupeMode, nextSettings));
  const grokOverrides = new Map<string, GrokPluginOverrides>();
  const subagents: SubagentReaders = new Map();
  const reloads = new Set<string>();
  const { changed: changedPlugins = new Set<string>(), only, leftOut } = pending?.plugins ?? {};
  let codexPlace = "";
  let claudePlace = "";
  const marketplace = path.join(configured, "generated", "marketplace");
  let notices: string[];
  // A foreign copy protects its settings; once found foreign, it stays protected throughout this switch.
  const foreignNotices: string[] = [];
  const seenForeignNotices = new Set<string>();
  const closedReported = new Set<string>();
  // Grok Build plugin folders this switch changed, put back when it fails, and what it left alone.
  const grok: GrokChanges = { notices: [], changed: false, undo: [], settle: [], stages: [], only, held: held.get("grok") };
  const foreign = new Set<string>();
  // Keep the Antigravity home's original place for copy checks and settings writes.
  const gemini = placeKey(options.homes.gemini);
  const mayChange = (slug: string) => {
    if (foreign.has(slug)) return false;
    const refusal = foreignAntigravityCopy(options.homes.gemini, gemini, state, slug);
    if (refusal) {
      foreign.add(slug);
      if (!seenForeignNotices.has(refusal.notice)) {
        seenForeignNotices.add(refusal.notice);
        if (!refusal.closedFolder || rememberClosed(closedReported, refusal.closedFolder)) foreignNotices.push(refusal.notice);
      }
    }
    return refusal === null;
  };
  if (!options.homes.inactiveAgents?.includes("antigravity")) for (const profile of profiles) mayChange(pluginSlug(profile.name));
  destination.check();
  // A recorded change set tracks the configured paths, not aliases of them.
  if (pluginWriteActive()) checkWriteRoute(path.join(marketplace, ".claude-plugin", "marketplace.json"));
  if (!pluginWriteActive()) {
    assertPlainGeneratedMarketplace(home, profiles.filter((profile) => only?.has(pluginSlug(profile.name)) !== false));
  }
  const copiesBefore = only ? null : (pending?.savedCopiesBefore ?? desktopSavedCopies(home, options.homes, profiles));
  let writtenFiles = new Set<string>();
  try {
    // Inside the rollback: when one plugin or the settings cannot be written, each plugin already changed is written again
    // from the saved profiles and yeses.
    writeMarketplace(home, profiles, packs);
    notices = [
      ...profiles.flatMap((profile) => {
        const slug = pluginSlug(profile.name);
        const dry = only?.has(slug) === false;
        return writeProfilePlugin(home, profile, packs, approvals, inventory, dry ? new Map() : undefined, undefined, undefined, destination, undefined, switches, changedPlugins, dedupePlan.bySlug.get(slug), grokOverrides, options.homes, options.allowRoots, leftOut && !dry ? { notices: leftOut, places: [] } : undefined, true, subagents);
      }),
      ...dedupePlan.notices,
    ];
    destination.check();
    settingsTransaction(home, options, (writeOptions) => {
      const previousTakeovers = state.takeovers;
      state.takeovers = keepLeftOutTakeovers(previousTakeovers, discoverTakeovers(options.homes, packs, readIf, settingsEdit), options.homes);
      rememberCopies(state, dedupePlan.installed);
      const edit: EditAgentSettings = (file, mutate, confirm, agent) => {
        if (!agent) return editOwned(home, state, file, writeOptions, mutate, confirm);
        const own = held.get(agent)!;
        try {
          const place = editOwned(home, state, file, writeOptions, mutate, confirm, agent, undefined, own);
          // The next of the same agent's settings files misses this one too, in a folder that held nothing before. A link to
          // such a folder may lead to another one by now, which is then the one that can lose this file.
          own.push(file);
          places.set(agent, path.dirname(place));
          return place;
        } catch (error) {
          // Files lost while one is being replaced fail that step by whatever it asks first, such as the file's access rules.
          // existsSync, not isFolder, which throws for a folder that closes meanwhile and would replace the error told here.
          // A link pointed at another folder since has files missing there too, though the folder it led to lost none.
          const lost = lostFiles(options, agent, own, file);
          if (!lost || errorMessage(error).includes(lost) || !fs.existsSync(path.dirname(file)) || resolvedPlace(path.dirname(file)) !== places.get(agent)) throw error;
          throw new PackdeckError(`${lost}. ${errorMessage(error)}`, { cause: error });
        }
      };
      releasePlugins(edit, writeOptions.homes, state, profiles, state.takeovers, previousTakeovers, singleSkillSwitch, mayChange, notices);
      ({ codexPlace, claudePlace } = writeAgentSettings(home, edit, writeOptions, state, profiles, storedPacks, marketplace, state.takeovers, switches, singleSkillSwitch, mayChange, grok, notices, pending?.selectedSwitches, grokDedupeMode, dedupePlan.claudePdSlugs, grokOverrides, (settings, id) => forgetInstall(home, id, settings), pending?.profileSwitch));
      assertCheckedAgents();
      rememberHomes(state, options.homes);
      saveState(home, state);
      destination.check();
      if (pending?.keepSwitches) saveSwitches(home, pending.keepSwitches);
      writtenFiles = new Set(writeOptions[writes]!.map(({ file }) => bookKey(file)));
      for (const line of settingsReloads(options.homes, writeOptions[writes]!.map(({ file }) => file))) reloads.add(line);
    });
  } catch (error) {
    // A folder this switch published, replaced or took away goes back as it was; one changed since is left alone.
    const noticesBefore = grok.notices.length;
    for (const undo of grok.undo.reverse()) {
      try {
        const left = undo();
        if (left) grok.notices.push(left);
      } catch (undoError) {
        grok.notices.push(`Packdeck could not put back a ${GROK_NAME} plugin folder: ${errorMessage(undoError)}`);
      }
    }
    // What rollback could not put back is part of the failure, since no report follows it.
    const retained = [...grok.stages, ...grok.notices.slice(noticesBefore)];
    if (pluginWriteActive()) throw error;
    try {
      plainLibrary(home);
      // The settings rollback put back the record from before the switch, which knows nothing of a folder left as it is.
      const record = loadState(home);
      if (!isDeepStrictEqual(record.grokPlugins ?? {}, state.grokPlugins ?? {})) saveState(home, { ...record, grokPlugins: state.grokPlugins });
      const saved = loadProfiles(home);
      const savedApprovals = loadApprovals(home);
      const savedSwitches = loadSwitches(home);
      const closed = foldersToLeaveOut(home, options.homes).filter((folder) => !isLeftOut(folder.path));
      leavingOut(closed, () => {
        const savedDedupe = buildApplyDedupePlan(home, options.homes, saved, packs, savedApprovals, new Map(), savedSwitches, loadSettings(home).grokDedupeMode ?? "smart-omission");
        const check = plainLibrary(home);
        const rebuild = saved.filter((profile) => {
          const slug = pluginSlug(profile.name);
          // Written while a folder is away, a plugin loses the skills kept there, so one the switch never changed stays as
          // it is. A write that failed between taking the old plugin away and placing the new one leaves none.
          const place = path.join(home, "generated", "marketplace", "plugins", slug);
          check(place);
          return changedPlugins.has(slug) || !pathExists(place);
        });
        assertPlainGeneratedMarketplace(home, rebuild);
        writeMarketplace(home, saved, packs);
        for (const profile of rebuild) {
          const slug = pluginSlug(profile.name);
          writeProfilePlugin(home, profile, packs, savedApprovals, new Map(), undefined, undefined, undefined, home, undefined, savedSwitches, undefined, savedDedupe.bySlug.get(slug), undefined, options.homes, options.allowRoots, { notices: retained, places: [] });
        }
      });
    } catch (rebuildError) {
      const left = retained.length > 0 ? `. ${retained.join(". ")}` : "";
      throw new AggregateError([error, rebuildError], `Could not restore generated profiles: ${errorMessage(error)}; ${errorMessage(rebuildError)}${left}`);
    }
    if (retained.length > 0) throw new PackdeckError(`${errorMessage(error)}. ${retained.join(". ")}`);
    throw error;
  }
  for (const settle of grok.settle) {
    try {
      const left = settle();
      if (left) grok.notices.push(left);
    } catch (settleError) {
      grok.notices.push(`Packdeck could not remove a ${GROK_NAME} plugin folder it set aside: ${errorMessage(settleError)}`);
    }
  }
  if (grok.settle.length > 0) saveState(home, state);
  if (beforeJournal?.state) rebindCodexJournalUpdate(home, beforeJournal, state, writtenFiles);
  if (changedPlugins.size) {
    for (const spec of profileAgents) {
      if (spec.id !== "claude" && spec.id !== "codex") continue;
      const enabled = desiredPlugins(spec.id, profiles, state.takeovers, singleSkillSwitch);
      if ([...changedPlugins].some((name) => enabled.get(`${name}@packdeck`))) reloads.add(reloadLine(spec));
    }
  }
  if (grok.changed) reloads.add(GROK_EFFECT);
  const steps = HARNESSES.filter((spec) => active(options.homes, spec) && reloads.has(reloadLine(spec))).map(reloadLine);
  const still = profiles.filter((profile) => profile.on).flatMap((profile) => (pending?.agentsOff ?? []).flatMap(({ id, name }) => {
    const slug = pluginSlug(profile.name);
    // Packdeck does not replace a Grok Build plugin folder it did not publish, so Grok Build may have no copy of this one.
    const given = HARNESSES.filter((spec) => active(options.homes, spec) && subagents.get(`${slug}/${id}`)?.includes(spec.id) &&
      (spec.id !== "grok" || Object.keys(state.grokPlugins ?? {}).some((folder) => path.basename(folder) === slug)));
    return given.length > 0 ? [`${profile.name}: still gives ${given.map((spec) => spec.display).join(" and ")} the subagent ${name}; switch the profile off or take the subagent out of it to stop that`] : [];
  }));
  // A switch of a few skills names only what it reaches; any other write names every skill an agent still has this way.
  const keptSkills = new Map<string, { agent: string; pluginId: string; names: Set<string> }>();
  for (const { harness, pluginId, name } of skillsKeptByPlugins(options.homes, packs, pending?.selectedSwitches ?? switches, state.takeovers, state)) {
    const agent = HARNESSES.find((spec) => spec.id === harness)!.display;
    const entry = keptSkills.get(`${harness}/${pluginId}`) ?? { agent, pluginId, names: new Set<string>() };
    keptSkills.set(`${harness}/${pluginId}`, { ...entry, names: entry.names.add(name) });
  }
  const kept = [...keptSkills.values()].map(({ agent, pluginId, names }) =>
    `${agent} still has ${new Intl.ListFormat("en").format([...names].sort())} from its own plugin ${pluginId}: Packdeck switches an installed plugin only as a whole`);
  const report: ApplyReport = { clashes: clashes(home, profiles, switches, packs), effects: [...steps, ...notices, ...foreignNotices, ...grok.notices, ...still, ...kept], commands: [] };
  const seenEffects = new Set(report.effects);
  const addEffect = (line: string) => {
    if (seenEffects.has(line)) return;
    seenEffects.add(line);
    report.effects.push(line);
  };
  const audit = (final = false) => {
    const lines = final
      ? stillActive(home, withPresentAgents(rawOptions.homes), readApprovals(home), undefined, loadProfiles(home), false, [], [], undefined, closedReported)
      : reads.check(() => stillActive(home, options.homes, approvals, inventory, profiles, false, [], [], undefined, closedReported));
    for (const line of lines) addEffect(line);
  };
  const { runner } = options;
  if (options.registerWithCli && runner) {
    const journal = path.join(home, "state.json");
    const deferred = pluginWriteActive();
    let expected = `f:${digest(JSON.stringify(state, null, 2) + "\n")}`;
    const guard = () => {
      checkWriteRoute(journal);
      if (writeDigest(journal) !== expected) throw new PackdeckError("the settings journal changed outside Packdeck during agent registration", "CONFLICT");
    };
    const save = () => {
      const text = JSON.stringify(state, null, 2) + "\n";
      atomicWrite(journal, text, deferred ? guard : undefined);
      expected = `f:${digest(text)}`;
    };
    // A set can switch readers again before the deferred callback runs. Re-enabling alone
    // must not register a plugin for an editor that did not participate in this write.
    const writtenFor = profileAgents.filter((spec) => active(options.homes, spec));
    const claudeReady = () =>
      !withPresentAgents(rawOptions.homes).inactiveAgents?.includes("claude") &&
      isFolder(rawOptions.homes.claude) &&
      (!claudePlace || (placeIf(path.join(rawOptions.homes.claude, "settings.json"), options.allowRoots) === claudePlace && isFolder(path.dirname(claudePlace))));
    const codexReady = () =>
      !rawOptions.homes.inactiveAgents?.includes("codex") &&
      (codexPlace
        ? isFolder(path.dirname(codexPlace)) && placeIf(codexPlace, options.allowRoots) === codexPlace
        : !withPresentAgents(rawOptions.homes).inactiveAgents?.includes("codex") && isFolder(rawOptions.homes.codex));
    const register = () => {
      destination.check();
      if (deferred) guard();
      const written = new Set(profiles.map((profile) => JSON.stringify(profile)));
      const ready = deferred ? loadProfiles(home).filter((profile) => written.has(JSON.stringify(profile))) : profiles;
      for (const spec of [...writtenFor].reverse()) {
        if (spec.profile === "codex-marketplace") {
          if (!codexReady()) continue;
          report.commands.push(...registerCodex(home, codexPlace, state, runner, ready, singleSkillSwitch, notices, options.allowRoots, marketplace, save, closedReported));
        }
        if (spec.profile === "claude-marketplace") {
          if (!claudeReady()) continue;
          report.commands.push(...registerClaude(home, claudePlace, state.takeovers, runner, ready, singleSkillSwitch, notices, options, marketplace, claudeReady));
        }
      }
      rememberHomes(state, withPresentAgents(rawOptions.homes));
      if (!deferred) save();
    };
    // Native commands are not part of the reversible write set. Use the last settings write's generated profiles, not
    // the transient states the operations passed through on the way to committing History.
    const runRegistration = () => {
      const firstNotice = notices.length;
      const firstForeign = foreignNotices.length;
      try { register(); }
      finally {
        for (const line of notices.slice(firstNotice)) addEffect(line);
        for (const line of foreignNotices.slice(firstForeign)) addEffect(line);
      }
    };
    if (!afterPluginCommit("register agents", () => { runRegistration(); audit(true); })) runRegistration();
    if (!deferred) audit();
  } else audit();
  if (copiesBefore !== null) {
    const known = [...storedPacks.flatMap((pack) => pack.skills.map((skill) => skill.name)), ...(pending?.removedSkillNames ?? [])];
    for (const line of newlyBehindSavedCopyEffects(copiesBefore, desktopSavedCopies(home, options.homes, profiles), known)) addEffect(line);
  }
  return report;
}

type ClosedPluginNotice =
  | { agent: "antigravity" | "codex" | "claude"; code?: string; listing?: false }
  | { agent?: "codex" | "claude"; code?: string; listing: true };

// The outermost plain folder from within down to folder that Packdeck cannot look inside, or undefined when the route
// is missing, hits a link or non-folder first, or can be entered all the way.
function closedOnRoute(folder: string, within: string): ClosedFolder | undefined {
  let candidate: string | undefined;
  let stopError: unknown;
  const leaf = routeLeaf(
    folder,
    within,
    (place, stat) => {
      candidate = stat && !stat.isSymbolicLink() && stat.isDirectory() ? place : undefined;
    },
    (error) => { stopError = error; },
  );
  if (candidate === undefined) return undefined;
  if (leaf === null && (!stopError || isGone(stopError))) return undefined;
  const error = closedBy(candidate);
  return error ? { path: candidate, error } : undefined;
}

const rememberClosed = (reported: Set<string>, folder: string): boolean => {
  const key = path.resolve(folder);
  if (reported.has(key)) return false;
  reported.add(key);
  return true;
};

const alreadyNamed = (item: { where: string; closed?: ClosedPluginNotice; unopened?: true }, reported?: ReadonlySet<string>): boolean =>
  Boolean((item.closed || item.unopened) && reported?.has(path.resolve(item.where)));

function closedAntigravityPluginsNotice(where: string, code?: string): string {
  const tag = code ? ` (${code})` : "";
  return `Packdeck could not open ${where}${tag}, so it changed nothing there and left Antigravity's settings for unchecked profile plugins as they are; any copy there may still run hooks or tool servers`;
}

// The command that repeats this Restore. Without its scope it would restore every agent and take back every yes.
const restoreCommand = (run?: RestoreRun): string => ["packdeck restore", ...restoreScopeCliArgs(run?.scope)].join(" ");

function closedCodexRestoreNotice(folder: ClosedFolder, run?: RestoreRun): string {
  const code = folder.error.code ? ` (${folder.error.code})` : "";
  return `Packdeck could not open ${folder.path}${code}, so it changed nothing there and left the unchecked profile copies' Codex settings and records as they are; any copy there may still hold hooks or tool servers, and a later ${restoreCommand(run)} removes them only once Packdeck can open that folder and each copy is still the one Packdeck installed`;
}

function closedClaudeRestoreNotice(folder: ClosedFolder, run?: RestoreRun): string {
  const line = closedActiveLine({ where: folder.path, closed: { agent: "claude", ...(folder.error.code ? { code: folder.error.code } : {}) } });
  return `${line}; Claude Code may still list Packdeck's plugins or marketplace; run ${restoreCommand(run)} again once Packdeck can open that folder`;
}

function closedActiveLine(item: { where: string; closed: ClosedPluginNotice }): string {
  const code = item.closed.code ? ` (${item.closed.code})` : "";
  if (item.closed.listing) {
    if (item.closed.agent === "codex") {
      return `Packdeck could not list ${item.where}${code}, so it could not check all of Codex's plugin copies; any copy there may still hold hooks or tool servers`;
    }
    if (item.closed.agent === "claude") {
      return `Packdeck could not list ${item.where}${code}, so it could not check all of Claude Code's plugin copies`;
    }
    return `Packdeck could not list ${item.where}${code}, so Packdeck does not know what it holds`;
  }
  if (item.closed.agent === "antigravity") return closedAntigravityPluginsNotice(item.where, item.closed.code);
  if (item.closed.agent === "codex") {
    return `Packdeck could not open ${item.where}${code}, so it changed nothing there and could not check Codex's plugin copies; any copy there may still hold hooks or tool servers`;
  }
  return `Packdeck could not open ${item.where}${code}, so it changed nothing there and could not check Claude Code's plugin copies`;
}

// Notices naming each agent copy that still holds a hook or tool server without a current yes.
// A switch, removal or deny has already taken effect when this runs, so an audit that fails is named beside that
// result rather than hiding it.
// unverified names generated plugins Restore left at their names because it could not verify them: what they hold is
// named, never with advice to remove or reinstall them. unfinished names each folder Restore began to change and did
// not finish - a generated plugin it stopped in, or the whole generated plugins folder when it stopped before it had
// looked at every plugin there - so nothing in it is said to be left as it was, and each is named whether or not the
// audit finds anything in it.

export function stillActive(home: string, homes: Homes, approvals: Approval[] | ApprovalsRead, inventory: Inventory = new Map(), profiles?: Profile[], restoring = false, unverified: string[] = [], unfinished: string[] = [], run?: RestoreRun, skipClosed?: ReadonlySet<string>): string[] {
  const unfinishedLines = unfinished.map((folder) => {
    const line = `Packdeck did not finish rewriting or checking ${folder}; parts of it may have been changed and it may still hold hooks or tool servers`;
    run?.leftover({ kind: "unfinished", folder }, line);
    return line;
  });
  try {
    const items = activeCopies(home, homes, approvals, inventory, profiles, undefined, run);
    if (!restoring) {
      const unnamed = items.filter((item) => !alreadyNamed(item, skipClosed));
      // Compared with nothing, all a copy holds looks wrong, an approved part included, so such copies are only said not
      // to be checked; a part on a copy's own list without a yes is a row of its own and is still named.
      const uncompared = new Map<string, Set<string>>();
      for (const { copy, uncompared: reason } of unnamed) if (copy !== undefined && reason !== undefined) uncompared.set(reason, (uncompared.get(reason) ?? new Set()).add(copy));
      return [
        ...unnamed.filter((item) => item.uncompared === undefined).map(activeLine),
        ...[...uncompared].map(([reason, copies]) => `Packdeck could not fully check ${[...copies].join(", ")}: ${reason}`),
      ];
    }
    return [...restoreLines(items, unverified, unfinished, run, skipClosed), ...unfinishedLines];
  } catch (error) {
    // The audit failed, so no previously recorded cache or copy folder may be marked safe to remove.
    run?.markAuditFailed();
    // The generated plugins Restore left are named without the audit, which is what failed.
    return [
      `the agents' copies could not be checked: ${errorMessage(error)}`,
      ...unverified.map((folder) => {
        const line = `Packdeck left ${folder} as it is, since it could not verify it as what Packdeck published there; it may still hold hooks or tool servers`;
        run?.leftover({ kind: "unverified", folder }, line);
        return line;
      }),
      ...unfinishedLines,
    ];
  }
}

// What Restore says about audited copies and the generated plugins it left or did not finish.
export function restoreLines(items: ReturnType<typeof activeCopies>, unverified: string[], unfinished: string[], run?: RestoreRun, coveredClosed?: ReadonlySet<string>): string[] {
  const refused = unverified.length ? indexFolderSpellings(unverified) : undefined;
  const partial = unfinished.length ? indexFolderSpellings(unfinished) : undefined;
  const placeIn = (item: { where: string; copy?: string }, compare: typeof refused): "in" | "maybe" | "out" => {
    if (!compare) return "out";
    let answer: "maybe" | "out" = "out";
    for (const place of [item.copy, item.where]) {
      if (place === undefined) continue;
      for (let at = path.resolve(place); ; at = path.dirname(at)) {
        const one = compare(at);
        if (one === "same") return "in";
        if (one === "unchecked") answer = "maybe";
        if (path.dirname(at) === at) break;
      }
    }
    return answer;
  };
  const placed = new Map(items.map((item) => [item, { unfinished: placeIn(item, partial), left: placeIn(item, refused) }]));
  const settled = (item: (typeof items)[number]) => placed.get(item)!.unfinished === "out" && placed.get(item)!.left === "out";
  // A copy with a row that could not be read is not told to be removed on the strength of its readable rows; rows
  // belong to the copy the audit found them in.
  const groupOf = (item: { where: string; copy?: string }) => {
    const folder = item.copy ?? item.where;
    return run?.copyName(folder) ?? folder;
  };
  const unreadable = new Set(items.filter((item) => item.unverified).map(groupOf));
  // Likewise a copy with a row in, or perhaps in, a generated plugin Restore left or did not finish gets no removal
  // advice on any row: each row is placed on its own, so one look that failed can place a copy's rows apart.
  const held = new Set(items.filter((item) => !settled(item)).map(groupOf));
  // Reading a part is not proof of custody. Claude also reads the generated tree directly, where
  // even a folder unrelated to any profile may contain hooks or servers of the person's own.
  const protectedCopies = new Set(items.filter((item) => item.antigravity || (item.reader && !item.claude)
    || (item.claude && (!item.copy || !isClaudeProfileVersion(item.copy)))).map(groupOf));
  const lines = items.filter((item) => !alreadyNamed(item, coveredClosed)).map((item) => {
    const folder = groupOf(item);
    const emit = (kind: RestoreLeftoverEntry["kind"], line: string, observed?: RestoreLeftoverObserved) => {
      run?.leftover({ kind, folder, ...(observed ? { observed } : {}) }, line);
      return line;
    };
    if (item.unopened) return emit("unverified", unopenedLine(item));
    if (item.closed) {
      const line = closedActiveLine({ where: item.where, closed: item.closed });
      if (item.closed.listing) {
        run?.leftover({ kind: "kept", folder, reason: `${briefly(line, item.where, path.sep === "\\" ? "\\" : "/")}.` }, line);
        return line;
      }
      return emit("unverified", line);
    }
    if (item.unverified) return emit("unverified", `${item.id} at ${item.where} could not be checked, so Packdeck does not know what it holds`);
    if (item.kept) return emit("kept", keptLine(item));
    const { unfinished: partly, left } = placed.get(item)!;
    if (partly === "in" && left !== "in") return emit("unfinished", `${item.id} is still in ${item.where}; Packdeck did not finish rewriting the generated plugin it is in, so it gives no advice for it`);
    if (partly === "maybe" && left !== "in") return emit("unfinished", `${item.id} is still in ${item.where}; Packdeck could not tell whether that is in a generated plugin it did not finish rewriting, so it gives no advice for it`);
    if (left === "in") return emit("unverified", `${item.id} is still in ${item.where}; Packdeck left that generated plugin as it is, since it could not verify it as the plugin Packdeck published there`);
    if (left === "maybe") return emit("unverified", `${item.id} is still in ${item.where}; Packdeck could not tell whether that is a generated plugin it left as it is, so it gives no advice for it`);
    if (item.antigravity) return emit("antigravity-copy", activeLine(item), item.observed);
    if (item.reader === "grok") return emit("grok-plugin", `${item.id} is still in ${item.where}; ${GROK_NAME} may still use it`);
    if (unreadable.has(folder) || held.has(folder) || protectedCopies.has(folder)) return emit("unverified", `${item.id} is still in ${item.where}`);
    return emit("removable-copy", run?.scope.kind === "agent" ? `${item.id} is still in ${item.where}; remove that copy to take it out` : bareLine(item), item.observed);
  });
  return lines;
}

const digest = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");

// copyDigest's error when the file to copy could not be read, which its caller can go on without. A copy that could not be
// written, such as on a full disk, keeps its own error and stops the write.
class SourceUnread extends Error {
  code?: string;
  constructor(cause: unknown) {
    super(errorMessage(cause), { cause });
    this.code = (cause as NodeJS.ErrnoException).code;
  }
}

function readingSource<T>(read: () => T): T {
  try {
    return read();
  } catch (error) {
    throw new SourceUnread(error);
  }
}

// Copies a file in chunks and takes its digest from those bytes as they are written, so nothing is read a second time.
// What a plugin's copied files add up to is charged to budget, and past the verification limit the file is still copied
// but is given a digest no real file has, so Restore refuses a plugin it could not verify under its own limit.
// exact, when given, receives the file's real digest and length whatever the limit. create, when given, opens the copy
// in place of the default open, which writes over a file already there.
export function copyDigest(from: string, to: string, budget: { bytes: number }, beforeOpen?: () => void, exact?: { sum: string; len: number }, create?: () => number): string {
  const hash = createHash("sha256");
  const whole = createHash("sha256");
  let length = 0;
  const chunk = Buffer.alloc(1 << 16);
  let over = false;
  const named = readingSource(() => fs.lstatSync(from, { bigint: true }));
  if (!named.isFile()) throw new PackdeckError(`${from} is not a plain file, so Packdeck did not copy it`, "REFUSED");
  const input = readingSource(() => fs.openSync(from, OPEN_PLAIN));
  const next = () => readingSource(() => fs.readSync(input, chunk, 0, chunk.length, null));
  try {
    const opened = fs.fstatSync(input, { bigint: true });
    if (!opened.isFile() || opened.ino !== named.ino || opened.dev !== named.dev) throw new PackdeckError(`${from} changed while it was opened, so Packdeck did not copy it`, "CONFLICT");
    beforeOpen?.();
    const output = create ? create() : fs.openSync(to, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC | (fs.constants.O_NOFOLLOW ?? 0), 0o666);
    try {
      fs.fchmodSync(output, fs.fstatSync(input).mode & 0o7777);
      for (let n = next(); n > 0; n = next()) {
        for (let done = 0; done < n; ) done += fs.writeSync(output, chunk, done, n - done);
        budget.bytes += n;
        length += n;
        if (exact) whole.update(chunk.subarray(0, n));
        if (budget.bytes > SOURCE_LIMITS.bytes) over = true;
        else hash.update(chunk.subarray(0, n));
      }
    } finally {
      fs.closeSync(output);
    }
  } finally {
    fs.closeSync(input);
  }
  if (exact) {
    exact.sum = whole.digest("hex");
    exact.len = length;
  }
  return over ? "over the verification limit" : hash.digest("hex");
}

// What is at the name a write builds a generated plugin under is no copy agents load, so no one is told to remove it;
// it is named by that name alone, since Packdeck does not look at what it is. One Packdeck could not compare
// with the writer's spelling may be such a name, and is said to be one it could not check; that mark is apart from the
// unverified one of a copy the audit could not read, so it never holds a yes back or changes Restore's advice.
const keptLine = ({ id, where, unchecked }: { id: string; where: string; unchecked?: true }) =>
  unchecked
    ? `${where} may be ${id}, which Packdeck could not check; Packdeck kept what is there as it is and did not check it, so it may still hold hooks or tool servers`
    : `${where} is ${id}; Packdeck kept what is there as it is and did not check it, so it may still hold hooks or tool servers`;

const unopenedLine = ({ where }: { where: string }) => `Packdeck could not check ${where}, since it cannot open it; it may still hold hooks or tool servers`;

const bareLine = (item: { id: string; where: string; kept?: true; unchecked?: true }) => item.kept ? keptLine(item) : `${item.id} is still in ${item.where}; Packdeck has no verified plugin to replace that copy with, so remove it to take it out`;

// A settings file Restore could not read is named apart from what became of the yeses, which it saw to before reading
// anything else, and so is all the cleanup it then left: without the file Restore cannot know which plugins and copies it
// may change. A Restore of less than everything keeps the yeses, so yeses is null and only the file is named.
const unreadSettings = (yeses: string | null, what: string, error: unknown) => {
  const why = `Packdeck could not read ${what} (${(error as NodeJS.ErrnoException).code ?? errorMessage(error)})`;
  return new PackdeckError(yeses === null
    ? `${why}, so Restore stopped. Your hook and tool server approvals are unchanged.`
    : `${yeses} ${why}; Packdeck did not check or clean its generated plugins or the agents' copies and settings`);
};

export const activeLine = (item: { id: string; where: string; kept?: true; unchecked?: true; unverified?: true; unopened?: true; unlisted?: true; antigravity?: true; claude?: true; closed?: ClosedPluginNotice }) => item.kept ? keptLine(item) : item.unopened ? unopenedLine(item) : item.closed ? closedActiveLine({ where: item.where, closed: item.closed }) : item.unlisted ? `Packdeck did not check ${item.id}` : item.antigravity ? item.unverified ? `${item.id} at ${item.where} could not be checked, so Packdeck does not know what it holds` : `${item.id} is still in ${item.where}; Antigravity may still use it` : item.claude ? `${item.id} is still in ${item.where}; remove that copy, or uninstall the plugin in Claude Code and install it again, to take it out` : `${item.id} is still in ${item.where}; remove that copy or reinstall the plugin there to take it out`;

// Returns notices for agent copies that still hold a hook or tool server, the profiles Restore checked and worked
// from, which the caller holds its own later steps to, and what became of the yeses, for an error of those steps to
// open with. optionsFor gives the homes and the places Restore may write from the settings it reads under the lock,
// never from the ones read when Packdeck opened.
export function restore(home: string, optionsFor: (settings: PackdeckSettings) => ApplyOptions, run?: RestoreRun): { notices: string[]; profiles: Profile[]; version: string | null; yeses: string | null } {
  const listing = run?.dry === true;
  const scope = run?.scope ?? { kind: "all" as const };
  assertCommandsStopped(home, { readOnly: listing });
  if (scope.kind === "switched-off") {
    let settings: PackdeckSettings;
    try {
      settings = loadSettings(home);
    } catch (error) {
      if (listing) throw new PackdeckError(`Packdeck could not read its settings (${(error as NodeJS.ErrnoException).code ?? errorMessage(error)}), so it cannot list what Restore would do`);
      throw unreadSettings(null, "its settings", error);
    }
    optionsFor(settings);
    return { notices: [], profiles: [], version: null, yeses: null };
  }
  // Resolve Packdeck's home before publishing so a redirected home is not used as a source.
  const homePlace = placeKey(home);
  // Only a full Restore withdraws every yes on record first, so neither a failure on the way nor another record that cannot
  // be read can bring a part back with a later switch. Single-agent restores keep shared approvals and generated plugins
  // intact for the other agents. Only that record is read before, to name what is taken back, and no trouble reading it
  // stops Restore: it stays as it is, so its yeses can apply again once it is repaired, and the plugins are written
  // without any yes. Claude Code loads Packdeck's plugins where they are, so every hook and tool server leaves them next.
  // Both touch only Packdeck's own home, so they come before the Grok refusals, which stop only the agents' settings and
  // copies.
  const approved = scope.kind === "all" ? readApprovals(home) : null;
  const refused = run && approved ? loadRefusals(home) : [];
  const unread = listing || approved === null ? undefined : saveApprovals(home, [], "all");
  if (!listing && approved) dropRefusals(home, () => true);
  // The parts are named last: naming them reads the pack records, and a read before the cleanup's own would take the
  // failure the cleanup stops on and reports.
  try {
    return cleanAfterWithdrawal(home, homePlace, optionsFor, unread, run);
  } finally {
    if (run && approved) noteTakenBack(home, run, approved, refused);
  }
}

// unread is what saveApprovals returned for a record of the yeses it could not read. A listing saves nothing, and what it
// returns beside its list is not shown.
function cleanAfterWithdrawal(home: string, homePlace: string, optionsFor: (settings: PackdeckSettings) => ApplyOptions, unread: ReturnType<typeof saveApprovals>, run?: RestoreRun): ReturnType<typeof restore> {
  const listing = run?.dry === true;
  const scopedAgent = run?.scope.kind === "agent" ? run.scope.agent : null;
  const became = unread && (unread.recorded ? `every yes for hooks and tool servers will be taken back once approvals.json reads again (${unread.error})` : `no yes for hooks and tool servers was taken back (${unread.error})`);
  // null when the yeses stay as they are, in a Restore of less than everything.
  const yeses = scopedAgent !== null ? null : became === undefined ? "every yes for hooks and tool servers was taken back, but" : `${became}, and`;
  // Every file the cleanup depends on is read now, under the write lock, so a file that became unreadable after
  // Packdeck opened is found before anything else is changed.
  const read = <T>(what: string, load: () => T): T => {
    try {
      return load();
    } catch (error) {
      if (listing) throw new PackdeckError(`Packdeck could not read ${what} (${(error as NodeJS.ErrnoException).code ?? errorMessage(error)}), so it cannot list what Restore would do`);
      throw unreadSettings(yeses, what, error);
    }
  };
  const options = optionsFor(read("its settings", () => loadSettings(home)));
  // The profiles read here are the ones the rewrite and the audit work from, so neither reads them a second time.
  const { profiles, version } = read("its profiles", () => loadProfilesFile(home));
  const state = read("its record of the agent settings it changed", () => {
    const loaded = loadState(home);
    assertJournalOriginals(home, loaded);
    return loaded;
  });
  read("its skill switches", () => loadSwitches(home));
  const inventory: Inventory = new Map();
  const kept = new Map<string, Map<string, Buffer | string>>();
  // Generated plugins left at their names because Packdeck could not verify them as the plugins it published; the audits
  // name what they still hold without telling anyone to remove them.
  const unverified: string[] = [];
  // Generated plugins Restore began to change and then refused to go on with; never said to be left as they were.
  const unfinished: string[] = [];
  const unrouted: string[] = [];
  // Filled by cleanAll as it goes, so a later failure still carries what it had already observed.
  const cleaned: string[] = [];
  const closedReported = new Set<string>();
  // Nothing is written through a link or a home that moved: the generated plugins would be changed where they are not.
  const plugins = path.join(homePlace, "generated", "marketplace", "plugins");
  // False until the rewrite has looked at every generated plugin: a failure before then may leave some plugins changed
  // and others never checked, so the folder is named as not finished, never with advice to remove what is in it.
  let rewritten = false;
  try {
    if (!listing && scopedAgent === null) forgetInstalls(home);
    // Each plugin folder, and each place in it or in Packdeck's record that Restore reads or changes, checked where it is
    // used. null when the route is plain; otherwise the cause restore names: a moved home, or a link or an unreadable route.
    // seen receives, for every place a walk that accepted the route passed, what it found there or that it found it missing.
    const allows = (slug: string, place?: string, seen?: RouteSeen): RouteCause | null => {
      const now = resolvedPlace(home);
      if (now === null) return "unchecked";
      if (now !== homePlace) return "moved";
      const watch: RouteWatch | undefined = seen && ((where, stat) => {
        const one = stat ?? "absent";
        const list = seen.places?.get(where);
        if (list) list.push(one);
        else seen.places?.set(where, [one]);
      });
      const plain = (target: string) => missingPlainly(target, homePlace, watch) || routeLeaf(target, homePlace, watch) !== null;
      return [path.join(plugins, slug), ...(place === undefined ? [] : [place])].every(plain) ? null : "link";
    };
    const absent = (slug: string) => resolvedPlace(home) === homePlace && missingPlainly(path.join(plugins, slug), homePlace);
    const orphanUnverified: string[] = [];
    const inScope = (journal: FileJournal) => scopedAgent === null || journalOwnerAgent(journal, options.homes, state) === scopedAgent;
    const skipped: string[] = [];
    if (scopedAgent === null) {
      try {
        // First, since it reads no pack: a pack that cannot be read stops the rewrite of the plugins still in use.
        unrouted.push(...removeOrphanPlugins(homePlace, profiles, allows, run, orphanUnverified));
        writeProfilePlugins(homePlace, [], inventory, kept, { allows, absent, skipped, unverified, unfinished, notices: unrouted, profiles, rehearse: listing }, options.homes);
        rewritten = true;
      } finally {
        // Kept through a failing rewrite too, so no exit says the generated plugins are clean after a skipped one. Each
        // plugin named says why Packdeck stopped and, for one it had begun to change, what it had changed and what not.
        if (skipped.length > 0) {
          const line = `Packdeck did not finish rewriting its generated plugins ${skipped.join(", ")}; ${unread === undefined ? "every yes was taken back, but " : ""}they may still hold hooks or tool servers`;
          unrouted.push(line);
          run?.coverNotice(line);
        }
        for (const folder of unverified) {
          run?.note("kept", `Packdeck's own plugin ${path.basename(folder)}`, folder, "Packdeck cannot verify it as what it published, so it may still hold hooks or tool servers");
          run?.leftover({ kind: "unverified", folder });
        }
        const known = new Set(unverified);
        for (const folder of new Set(orphanUnverified)) if (!known.has(folder)) unverified.push(folder);
      }
    } else {
      rewritten = true;
    }
    if (Object.values(state.files).filter(inScope).some((journal) => journal.entries.some((entry) => entry.pointer.startsWith("tarray:")))) {
      if (listing) throw new PackdeckError("Grok settings restore is unavailable until it can protect concurrent edits, so Restore would put no settings back", "REFUSED");
      if (yeses === null) throw new PackdeckError("Grok settings restore is unavailable until it can protect concurrent edits; no settings were restored", "REFUSED");
      const withdrawal = became === undefined ? "while every yes was taken back" : `and ${became}`;
      const base = `Grok settings restore is unavailable until it can protect concurrent edits; no settings were restored, ${withdrawal}`;
      const error = new PackdeckError(`${base}${unrouted.length > 0 ? `; ${unrouted.join("; ")}` : `${unread === undefined ? " and" : ";"} Packdeck's generated plugins hold no hooks or tool servers`}`);
      throw unrouted.length > 0 ? withRestoreDetail(error, run?.leftovers(unrouted, base)) : error;
    }
    // Only the settings files restore will write are checked against Grok's: one it leaves alone, such as one behind
    // a link that leads nowhere, is named by restore.
    // Grok's own journal is what the check protects, so it is left out; any other journal that leads to Grok's file is not.
    assertGrokSettingsProtected(options, Object.values(state.files).filter((journal) => inScope(journal) && !grokOwnJournal(journal, options)).map((journal) => journal.path).filter((file) => restoreTrouble(file, options.allowRoots) === null));
    const notices = [...unrouted, ...cleanAll(home, homePlace, options, state, inventory, kept, cleaned, unverified, profiles, unfinished, run, closedReported)];
    if (unread !== undefined) notices.unshift(unread.recorded
      ? `Packdeck took back no yes for hooks and tool servers yet: ${unread.error}. Once the file reads again, Packdeck finishes a write that was interrupted and takes back every yes`
      : `Packdeck took back no yes for hooks and tool servers: ${unread.error}. Once the file reads again, a hook or tool server with a yes in it comes back with the next switch of a profile that holds it`);
    return { notices, profiles, version, yeses };
  } catch (error) {
    if (listing) throw error;
    const left = retainedCopies(home, options, new Map(), profiles, unverified, rewritten ? unfinished : [...unfinished, plugins], run, closedReported);
    const prior = error instanceof Error && "detail" in error ? (error as { detail?: RestoreLeftoverDetail }).detail : undefined;
    let headline = prior?.headline ?? (error instanceof Error ? error.message : undefined);
    if (error instanceof Error) {
      const seen = new Set<string>();
      const append: string[] = [];
      for (const line of [...unrouted, ...cleaned]) {
        if (!error.message.includes(line) && !seen.has(line)) {
          seen.add(line);
          append.push(line);
        }
      }
      for (const line of left) {
        if (!seen.has(line)) {
          seen.add(line);
          append.push(line);
        }
      }
      if (append.length > 0) error.message += `; ${append.join("; ")}`;
      // In a full Restore the yeses came before anything that could fail, and a failure says what became of them apart from the cleanup it stopped.
      const told = (text: string) => /every yes|no yes for hooks/.test(text);
      if (yeses !== null && !told(error.message)) {
        error.message = `${yeses} Restore stopped before it finished: ${error.message}`;
        if (headline !== undefined && !told(headline)) headline = `${yeses} Restore stopped before it finished: ${headline}`;
      }
      if (append.length > 0 || prior !== undefined) {
        const combined = [...(prior?.details ?? []), ...append];
        withRestoreDetail(error, run?.leftovers(combined, headline, new Set([GROK_EFFECT])));
      }
    }
    throw error;
  }
}

// Every yes Restore takes back and every refusal it forgets, named as the hook or tool server it was given for. Without the
// record of yeses, the parts leave the plugins unnamed and that record is left as it is.
function noteTakenBack(home: string, run: RestoreRun, { approvals, error }: ApprovalsRead, refusals: Refusal[]): void {
  if (error !== undefined) {
    run.note("part", "every hook and tool server you allowed");
    run.note("kept", "your yeses for hooks and tool servers", path.join(home, APPROVALS_FILE), error);
  }
  let packs: PackRecord[] = [];
  try { packs = loadPacks(home); } catch { /* each answer is then named by its record alone */ }
  const read = new Map<string, Map<string, string>>();
  const labelOf = (packId: string, id: string): string | undefined => {
    let labels = read.get(packId);
    if (!labels) {
      labels = new Map();
      const pack = packs.find((item) => item.id === packId);
      try {
        if (pack) for (const root of packParts(packFilesRoot(home, pack.id), pack, undefined, { allowPackageRunners: false })) for (const part of [...root.hooks, ...root.servers]) labels.set(part.id, part.label);
      } catch { /* a pack that cannot be read is named by its record */ }
      read.set(packId, labels);
    }
    return labels.get(id);
  };
  for (const approval of approvals) {
    run.cover("yes", approval.id, approval.packId, approval.hash);
    run.note("part", `${labelOf(approval.packId, approval.id) ?? `${approval.kind === "hook" ? "hook" : "tool server"} ${approval.command}`} from ${approval.packId}`);
  }
  for (const { id, packId, hash } of refusals) {
    run.cover("no", id, packId, hash);
    run.note("removed", `your refusal of ${labelOf(packId, id) ?? "a hook or tool server"} from ${packId} (${id}, SHA-256 ${hash.slice(0, 12)})`);
  }
}

const EDITED_SINCE = "you changed it after Packdeck wrote it";

// The name a person finds the entry by in its file, or null for a table or list that only holds other entries.
function entryName(pointer: string): string | null {
  const colon = pointer.indexOf(":");
  const kind = pointer.slice(0, colon);
  const body = pointer.slice(colon + 1);
  const slash = body.lastIndexOf("/");
  const decoded = (text: string) => kind.endsWith("u") ? decodeURIComponent(text) : text;
  if (kind === "toml-present" || kind === "tarr-key") return null;
  if (kind === "toml-key" || kind === "toml-keyu") return `${body.slice(0, slash)} ${decoded(body.slice(slash + 1))}`;
  if (kind === "skill") return `skill ${body}`;
  if (kind === "tarr-raw") return body.replace("/", ".");
  if (kind === "tarr") return `${body.slice(0, body.indexOf("/"))}: ${body.slice(body.indexOf("/") + 1)}`;
  if (kind === "jarray" || kind === "jarrayu") return `${body.slice(0, slash).split("/").join(".")}: ${decoded(body.slice(slash + 1))}`;
  if (kind === "json" || kind === "jsonu") return body.split("/").filter(Boolean).map(decoded).join(".");
  if (kind === "line") return decodeURIComponent(body);
  return body;
}

// What undoing one journal entry did to its file, or why it left the entry: had and has are the text before and after.
function noteEntry(run: RestoreRun, file: string, entry: FileJournal["entries"][number], journal: FileJournal["entries"], had: string, has: string): void {
  // An object or table that other entries sit in is named by them.
  const name = journal.some((other) => other.pointer.startsWith(`${entry.pointer}/`)) ? null : entryName(entry.pointer);
  if (name === null) return;
  const { pointer, before, wrote } = entry;
  const json = /^jsonu?:/.test(pointer);
  // Describing a step never stops it: Restore leaves some entries in a file that is no longer valid JSON and goes on.
  const unreadable = Symbol("unreadable");
  const valueIn = (text: string): unknown => {
    const parts = pointer.slice(pointer.indexOf(":") + 1).split("/").filter(Boolean).map((part) => pointer.startsWith("jsonu:") ? decodeURIComponent(part) : part);
    const key = parts.pop() as string;
    try {
      return jsonValue(text, parts, key);
    } catch {
      return unreadable;
    }
  };
  if (had !== has) {
    const gone = json ? valueIn(had) : undefined;
    // A container Packdeck added goes once it is empty; what it held is named by its own entry.
    if (json && before === "absent" && (sameJson(gone, {}) || sameJson(gone, []))) return;
    run.note(before === "absent" ? "removed" : "returned", name, file);
    if (json && before === "absent" && valueIn(has) !== undefined) run.note("kept", name, file, EDITED_SINCE);
    return;
  }
  if (wrote === undefined) return;
  if (json) {
    const now = valueIn(has);
    if (now === unreadable) run.note("kept", name, file, "the file is not valid JSON");
    else if (now !== undefined && !sameJson(now, JSON.parse(wrote)) && !(before !== "absent" && sameJson(now, JSON.parse(before)))) run.note("kept", name, file, EDITED_SINCE);
    return;
  }
  if (/^toml-keyu?:/.test(pointer)) {
    const body = pointer.slice(pointer.indexOf(":") + 1);
    const slash = body.lastIndexOf("/");
    const key = body.slice(slash + 1);
    const now = assignmentValue(has, body.slice(0, slash), pointer.startsWith("toml-keyu:") ? decodeURIComponent(key) : key);
    if (now !== "absent" && now !== wrote && now !== before) run.note("kept", name, file, EDITED_SINCE);
  }
}

function cleanAll(home: string, homePlace: string, options: ApplyOptions, state: StateFile, inventory: Inventory, written: Map<string, Map<string, Buffer | string>>, notices: string[], unverified: string[] = [], profiles?: Profile[], unfinished: string[] = [], run?: RestoreRun, closedReported = new Set<string>()): string[] {
  const scopedAgent = run?.scope.kind === "agent" ? run.scope.agent : null;
  let grokTouched = false;
  const changedFiles: string[] = [];
  // What the writer just kept on purpose, a named reference to a server declared elsewhere, is read from the files it
  // wrote and not from the disk after; a copy holding exactly that is clean, and a copy holding anything else, a
  // changed or moved reference included, is not. An absent or unreadable entry excuses nothing in the copy audit.
  const baseline = new Map<string, { expected: Payload; problem: string | null }>();
  const keptFor = (slug: string) => {
    let kept = baseline.get(slug);
    if (!kept) {
      const files = written.get(slug);
      const read = files ? readPayload(filesSource(new Map([...files].filter((entry): entry is [string, Buffer] => Buffer.isBuffer(entry[1]))))) : null;
      const problem = !read ? `Packdeck wrote no generated plugin ${slug}` : read.unreadable.length > 0 ? `Packdeck could not read ${read.unreadable.map((item) => item.file).join(", ")} as it wrote ${slug}` : null;
      const references = read && !problem ? read.declarations.filter((item) => item.reference) : [];
      kept = { expected: { declarations: references, files: new Map(), unreadable: [] }, problem };
      baseline.set(slug, kept);
    }
    return kept;
  };
  const holding = (copy: string, slug: string) => unexpectedPayload(readPayload(folderSource(copy)), keptFor(slug).expected, true);
  const noteClosed = (folder: string, notice: string): boolean => {
    if (!rememberClosed(closedReported, folder)) return false;
    notices.push(notice);
    return true;
  };
  const noteAntigravityDenied = (refusal: AntigravityRefusal, slug: string) => {
    const folder = refusal.closedFolder;
    if (!folder || !noteClosed(folder, refusal.notice)) return;
    const inCopy = insideRoot(folder, [refusal.copy]);
    run?.note("kept", inCopy ? `Antigravity's copy of ${slug}` : "Antigravity's plugins folder", folder,
      inCopy ? "Packdeck cannot open it, so the affected Antigravity plugin settings are left as they are and it may still hold hooks or tool servers" : refusal.notice);
    run?.leftover({ kind: "unverified", folder: inCopy ? refusal.copy : folder }, refusal.notice);
  };
  // Check each retained copy under the Antigravity home's place as Restore starts.
  const gemini = placeKey(options.homes.gemini);
  for (const profile of (scopedAgent !== null && scopedAgent !== "antigravity") || blockedByPlainFile(options.homes.gemini, options.homes.userHome ?? "") || isLeftOut(options.homes.gemini) ? [] : (profiles ?? loadProfiles(home))) {
    const slug = pluginSlug(profile.name);
    const leftCopy = (line: string) => {
      notices.push(line);
      run?.note("kept", `Antigravity's copy of ${slug}`, path.join(options.homes.gemini, "plugins", slug), "it may still run hooks or tool servers");
      run?.leftover({ kind: "antigravity-copy", folder: path.join(gemini, "plugins", slug) }, line);
    };
    // Read only a copy whose route has no link; name one that cannot be checked without following it.
    const copy = plainCopy(options.homes.gemini, gemini, slug);
    const present = copy === null
      ? []
      : scopedAgent === null
        ? holding(copy, slug)
        : (() => {
            const read = readPayload(folderSource(copy));
            return [...read.declarations, ...read.unreadable];
          })();
    if (copy !== null && present.length === 0) continue;
    // Compare the generated plugin with what the writer wrote, and stamp the retained copy on both sides of the read.
    // The plugin is read only on the route the writer wrote it by: Packdeck's home still where it was when restore began
    // and nothing from there down to the plugin a link. The folder is stamped before and after each walk, so a file
    // changed while it was read is no clean source, and the route is checked again after the last stamp.
    const publication = path.join(homePlace, "generated", "marketplace", "plugins", slug);
    const published = publication;
    // One look at the plugin's route, which also gives the identity of the folder that very look accepted: null with no
    // refusal when the leaf has no identity to compare.
    const publicationLook = (): { why: string | null; identity: string | null } => {
      const now = resolvedPlace(home);
      const refused = (why: string) => ({ why: `Packdeck's plugin ${slug} was not read: ${why}`, identity: null });
      if (now === null) return refused("its home could not be resolved");
      if (now !== homePlace) return refused("its home has moved");
      const leaf = routeLeaf(publication, homePlace);
      if (leaf === null) return refused("it is reached through a link or its route could not be checked");
      return { why: null, identity: identityOfStat(leaf) };
    };
    const publicationLink = (): string | null => publicationLook().why;
    let sourceRoot: string | null = null;
    const sourceProblem = (): string | null => {
      const kept = keptFor(slug);
      if (kept.problem) return kept.problem;
      const linked = publicationLink();
      if (linked) return linked;
      const before = copyStamp(published);
      sourceRoot = before === null ? null : rootOfStamp(before);
      const found = sourceFindings();
      const after = copyStamp(published);
      return found ?? publicationLink() ?? (before !== null && before === after ? null : `Packdeck's plugin ${slug} changed or could not be listed whole while it was read`);
    };
    const sourceFindings = (): string | null => {
      const want = written.get(slug)!;
      const fresh = folderSource(published);
      const seen = new Set<string>();
      const found: string[] = [];
      const walk = (relative: string): boolean => {
        const names = fresh.list(relative);
        if (names === null || names === "unreadable") return false;
        for (const { name, folder } of names) {
          const file = relative === "." ? name : `${relative}/${name}`;
          if (folder) {
            if (!walk(file)) found.push(`${file} cannot be read`);
            continue;
          }
          seen.add(file);
          const expected = want.get(file);
          const now = fresh.read(file);
          if (expected === undefined) found.push(`${file} is not a file Packdeck wrote`);
          else if (!Buffer.isBuffer(now)) found.push(`${file} cannot be read`);
          else if (Buffer.isBuffer(expected) ? !now.equals(expected) : digest(now) !== expected) found.push(`${file} is not as Packdeck wrote it`);
        }
        return true;
      };
      if (!walk(".")) found.push("the plugin folder cannot be read");
      for (const file of want.keys()) if (!seen.has(file)) found.push(`${file} is missing`);
      return found.length > 0 ? `Packdeck's generated plugin ${slug} differs from what it wrote: ${found.join(", ")}` : null;
    };
    const stamped = copy === null ? null : copyStamp(copy);
    let problem = copy === null || scopedAgent !== null ? null : sourceProblem();
    const refusal = foreignAntigravityCopy(options.homes.gemini, gemini, state, slug);
    if (refusal) {
      if (refusal.closedFolder) noteAntigravityDenied(refusal, slug);
      else leftCopy(refusal.notice);
    }
    if (copy === null || refusal) continue;
    // A copy that has gone since it was read has nothing left to report.
    if (!fs.existsSync(copy) && missingPlainly(copy, path.join(gemini, "plugins"))) continue;
    if (scopedAgent === null) problem ??= sourceProblem();
    // Stamp the copy after the source read and check its route on both sides, so a redirected ancestor is not followed.
    // A copy that is not there is told apart from one whose route cannot be checked: only the second is left unchecked.
    // What the last unchecked look observed, for the notice that names it.
    let fault = "";
    const route = (): "plain" | "absent" | "unchecked" => {
      const checked = checkedCopy(options.homes.gemini, gemini, slug);
      if ("copy" in checked) return "plain";
      if (checked.absent) return "absent";
      fault = checked.fault;
      return "unchecked";
    };
    // The resolved parent and leaf identity must agree on both sides of the route check.
    const observe = (): { state: "plain"; identity: string; key: string } | { state: "absent" | "unchecked" | "unreadable" | "changed" } => {
      const first = route();
      if (first !== "plain") return { state: first };
      const parent = resolvedPlace(path.dirname(copy));
      const identity = rootIdentity(copy);
      const second = route();
      if (second !== "plain") return { state: second };
      // The leaf is read again after the last route look, so a different plain folder that arrived under the same key
      // between them is not taken for the one first seen.
      const later = rootIdentity(copy);
      const parentLater = resolvedPlace(path.dirname(copy));
      if (parent === null || parentLater === null || identity === null) return { state: "unreadable" };
      if (later === null) return { state: route() === "absent" ? "absent" : "unreadable" };
      return later === identity && parentLater === parent ? { state: "plain", identity: later, key: path.join(parent, path.basename(copy)) } : { state: "changed" };
    };
    const before = route();
    const last = before === "plain" ? copyStamp(copy) : null;
    const after = route();
    if (before === "unchecked" || after === "unchecked") {
      leftCopy(`Antigravity's copy at ${copy} could not be checked, since ${fault}, so Packdeck left it as it is; it may still run hooks or tool servers`);
      continue;
    }
    // Seen absent on a route that is plain after the copy was looked at: finished cleanup.
    if (after === "absent") continue;
    if (stamped === null || last === null) {
      leftCopy(`Antigravity's copy at ${copy} could not be read to confirm it is the one Packdeck installed, so Packdeck left it as it is; it may still run hooks or tool servers`);
      continue;
    }
    if (last !== stamped) {
      leftCopy(`Antigravity's copy at ${copy} is not the one Packdeck installed, so Packdeck left it as it is; it may still run hooks or tool servers`);
      continue;
    }
    // The copy and the plugin are each still the very folder that was stamped, and the plugin's route is looked at once more:
    // by lstat alone, so no plugin read follows the last stamp.
    const look = observe();
    if (look.state === "absent") continue;
    if (look.state !== "plain" || look.identity !== rootOfStamp(last)) {
      leftCopy(look.state === "unchecked"
        ? `Antigravity's copy at ${copy} could not be checked, since ${fault}, so Packdeck left it as it is; it may still run hooks or tool servers`
        : look.state === "unreadable"
          ? `Antigravity's copy at ${copy} could not be read, so Packdeck left it as it is; it may still run hooks or tool servers`
          : `Antigravity's copy at ${copy} is not the one Packdeck installed, so Packdeck left it as it is; it may still run hooks or tool servers`);
      continue;
    }
    // Read only when nothing refused the source before: one look at its route that also gives the identity of the folder
    // that look accepted, which is compared with the one stamped.
    const sourceIdentityProblem = (): string | null => {
      const look = publicationLook();
      if (look.why) return look.why;
      const nowRoot = look.identity;
      if (nowRoot === null || sourceRoot === null) return `Packdeck's plugin ${slug} could not be read to confirm it is the one that was read`;
      return nowRoot === sourceRoot ? null : `Packdeck's plugin ${slug} was replaced after it was read`;
    };
    if (scopedAgent === null) problem ??= sourceIdentityProblem();
    if (problem) {
      leftCopy(`Antigravity's copy at ${copy} still holds ${present.map((item) => item.file).join(", ")}; Packdeck did not run agy or replace it. ${problem}`);
      continue;
    }
    leftCopy(`Antigravity's copy at ${copy} still holds hooks or tool servers; Packdeck did not run agy or replace it`);
  }
  const declaring = () => Object.values(state.files).filter((journal) => journal.entries.some((entry) => entry.pointer === CLAUDE_MARKETPLACE)).map((journal) => path.dirname(journal.path));
  // Read before the journals below are cleared: they are the only record of the profile plugins this library switched.
  const claudePlugins = recordedClaudePlugins(state);
  // Claude Code's home now is looked at without a record too: the entry outlives it when a Restore could not take it out,
  // or was run by Packdeck 0.3.0 or earlier.
  const claudeHomes = new Set([placeKey(options.homes.claude), ...declaring(), ...claudePlugins.keys()]);
  const cleanSettings = (writeOptions: ApplyOptions) => {
    let touchedState = false;
    // Restore may switch one of an agent's own copies on or off, and only the next switch reads them all again.
    if (scopedAgent === null) {
      rememberCopies(state, copiesOutOfSight(home, options.homes, state.installedCopies));
      if (!run?.dry) saveState(home, state);
    }
    const places = placesBesideJournals(home);
    const moved: StateFile["files"] = {};
    for (const [key, journal] of Object.entries(state.files)) {
      if (scopedAgent !== null && journalOwnerAgent(journal, options.homes, state) !== scopedAgent) {
        if (journalAgents(journal, options.homes, state).includes(scopedAgent)) {
          const why = "Packdeck could not match this settings file to just one agent";
          run?.note("kept", "agent settings", journal.path, why);
          notices.push(`Packdeck left ${journal.path} as it is: ${why}`);
        }
        moved[key] = journal;
        continue;
      }
      touchedState = true;
      // The caller names the folder once for everything in it.
      const out = leftOutAt(journal.path);
      if (out) {
        run?.note("kept", "its settings", journal.path, couldNotOpen(out));
        moved[key] = journal;
        continue;
      }
      const trouble = restoreTrouble(journal.path, options.allowRoots);
      if (trouble) {
        run?.note("kept", "its settings", journal.path, trouble);
        notices.push(trouble);
        moved[key] = journal;
        continue;
      }
      const deferred = journal.codexInstalls?.length ? restoreCodex(home, writeOptions, state, journal, notices, run, closedReported) : [];
      // An install whose copy could not be checked stays on record, with the settings entries kept for it, so a later
      // restore can finish once its route is plain again.
      const retry = journal.codexInstalls?.length ? journal : null;
      const left: typeof journal.entries = [];
      if (!(run?.exists(journal.path) ?? fs.existsSync(journal.path))) {
        if (retry) moved[key] = { ...retry, entries: [] };
        continue;
      }
      // A journal holding Codex installs is Codex's by its own verified record, whatever the Codex home leads to now.
      // Recovery uses the original contracts, including Agents later removed from the scan list.
      const ownsCopies = (profile: HarnessSpec["profile"]) => HARNESSES.some((spec) => {
        if (spec.restore !== "journal-and-copies" || spec.profile !== profile || !spec.settings) return false;
        const folder = options.homes[spec.settings.home];
        return folder !== undefined && sameFile(journal.path, path.join(folder, spec.settings.file));
      });
      const codexJournal = journal.codexInstalls !== undefined || ownsCopies("codex-marketplace");
      const kept = codexJournal ? keptCodexTables(path.dirname(journal.path), journal, deferred, run) : [];
      const antigravityHome = isAntigravityConfig(journal.path) ? path.dirname(journal.path) : null;
      const read = run?.held(journal.path) ?? fs.readFileSync(journal.path, "utf8");
      const { bom, body: readBody } = antigravityHome ? stripAntigravityBom(read) : { bom: "", body: read };
      let next = readBody;
      const undone: string[] = [];
      const listRestored = new Set<string>();
      // A plugin's activation in Grok's settings is undone only while the folder at its name is still the one Packdeck
      // published or is gone; one that is another folder keeps its setting, and so does the list holding it.
      const grokJournal = ownsCopies("grok-copy");
      const foreign = new Set<string>();
      if (grokJournal) {
        for (const entry of journal.entries) {
          const slug = /^tarr:plugins\.(?:enabled|disabled)\/(.+)$/.exec(entry.pointer)?.[1];
          const refused = slug === undefined ? null : foreignGrokFolder(options, state, slug);
          if (slug !== undefined && refused) {
            foreign.add(slug);
            run?.note("kept", `Grok Build plugin ${slug}`, journal.path, refused.notice);
            if (refused.folder) run?.leftover({ kind: "grok-plugin", folder: refused.folder }, refused.notice);
            notices.push(refused.notice);
          }
        }
      }
      // Per list: which have an item of a foreign folder, and which have nothing else. A list with no foreign item is
      // restored whole from its snapshot as usual; one with only foreign items is untouched by this pass, so its snapshot
      // stays; one with both no longer matches its snapshot once the other items are undone, so the snapshot goes.
      const deferredWhole = new Set<string>();
      const deferredSome = new Set<string>();
      if (grokJournal) {
        const items = new Map<string, boolean>();
        for (const entry of journal.entries) {
          const m = /^tarr:(plugins\.(?:enabled|disabled))\/(.+)$/.exec(entry.pointer);
          if (!m) continue;
          items.set(m[1], (items.get(m[1]) ?? true) && foreign.has(m[2]));
          if (foreign.has(m[2])) deferredSome.add(m[1]);
        }
        for (const [list, all] of items) if (all) deferredWhole.add(list);
      }
      // An earlier version's leftover in Grok's [skills].disabled is not undone, in the settings of Grok's home now or
      // of one Grok's home has moved from, so an entry the person wrote there since stays.
      for (const entry of [...withoutGrokLeftovers(journal.entries)].reverse()) {
        const snapshotOf = entry.pointer.startsWith("tarr-raw:") ? entry.pointer.slice("tarr-raw:".length).replace("/", ".") : null;
        const wholeList = snapshotOf !== null && !deferredSome.has(snapshotOf);
        if (grokJournal && foreign.size > 0 && !wholeList && /^(?:tarr(?:-raw|-key)?:plugins[./]|toml-present:\[plugins\]$)/.test(entry.pointer)) {
          const slug = /^tarr:plugins\.(?:enabled|disabled)\/(.+)$/.exec(entry.pointer)?.[1];
          // A plugin's own entries stay on record, so a later restore can finish once its folder is Packdeck's or gone.
          if (snapshotOf !== null && deferredWhole.has(snapshotOf)) {
            left.unshift(entry);
            continue;
          }
          if (slug !== undefined && foreign.has(slug)) left.unshift(entry);
          if (slug === undefined ? snapshotOf !== null : foreign.has(slug)) continue;
        }
        if (kept.some((header) => entry.pointer === `toml-present:${header}` || entry.pointer.startsWith(`toml-key:${header}/`))) {
          left.unshift(entry);
          continue;
        }
        if (antigravityHome) {
          // Children are undone first. Keep the container Packdeck created until its last deferred child is gone.
          if (entry.pointer === "json:plugins" && left.length > 0) {
            left.unshift(entry);
            continue;
          }
          const plugin = /^json:plugins\/([^/]+)$/.exec(entry.pointer)?.[1];
          if (plugin) {
            const refusal = foreignAntigravityCopy(antigravityHome, antigravityHome, state, plugin);
            if (refusal) {
              if (refusal.closedFolder) {
                noteAntigravityDenied(refusal, plugin);
                run?.note("kept", `Antigravity plugin ${plugin}`, journal.path, "its copy could not be checked, so Packdeck leaves it and its settings");
              } else {
                run?.note("kept", `Antigravity plugin ${plugin}`, journal.path, refusal.notice);
                notices.push(refusal.notice);
                run?.leftover({ kind: "antigravity-copy", folder: refusal.copy }, refusal.notice);
              }
              if (refusal.status === "unchecked") {
                // Only reinstating a previous value replaces the whole object. Guard that retry against intervening edits.
                left.unshift(entry.before === "absent" ? entry : { ...entry, restoreIfUnchanged: true });
              }
              continue;
            }
            if (entry.restoreIfUnchanged && entry.wrote !== undefined && JSON.stringify(jsonValue(next, ["plugins"], plugin)) !== entry.wrote) {
              run?.note("kept", `plugins.${plugin}`, journal.path, EDITED_SINCE);
              continue;
            }
            undone.push(plugin);
          }
        }
        const list = tomlArrayOf(entry.pointer);
        // A list put back whole from its snapshot needs no item-by-item reversal over it.
        if (list !== null && listRestored.has(list)) continue;
        if (entry.pointer.startsWith("tarr-raw:")) {
          const [section, key] = entry.pointer.slice("tarr-raw:".length).split("/");
          if (assignmentValue(next, `[${section}]`, key) === entry.wrote) listRestored.add(`${section}/${key}`);
        }
        try {
          const had = next;
          next = undoEntry(next, entry.pointer, entry.before, entry.wrote);
          if (run) noteEntry(run, journal.path, entry, journal.entries, had, next);
        } catch (error) {
          if (!(error instanceof CodexSkillConfigError) || !entry.pointer.startsWith("skill:")) throw error;
          left.unshift(entry);
          const notice = unverifiedCodexSkill(entry.pointer.slice("skill:".length), error);
          run?.note("kept", `skill ${entry.pointer.slice("skill:".length)}`, journal.path, notice);
          notices.push(notice);
        }
        // The record of a table or list Packdeck made stays only while that table or list is still there to take out.
        if (grokJournal && foreign.size > 0) {
          const made = /^tarr-key:plugins\/(.+)$/.exec(entry.pointer)?.[1];
          if (made !== undefined ? tomlKeyExists(next, "plugins", made) : entry.pointer === "toml-present:[plugins]" && tableExists(next, "[plugins]")) left.unshift(entry);
        }
      }
      // Another record's entry is still in the file, or goes back into it below, so the file stays a valid JSON object
      // when it started empty, and what it was before Packdeck stays known for finishRestore.
      const undoneText = bom + next;
      const shared = places.some((file) => sameFile(file, journal.path));
      const earlier = withoutPackdeck(journal, undoneText, options);
      const original = shared && (earlier === null || (jsonFileEmpty(next) && !earlier.trim())) ? undoneText : earlier;
      if (grokJournal && original !== read) grokTouched = true;
      const grokSlugs = grokJournal
        ? journal.entries.flatMap((entry) => {
            const slug = /^tarr:plugins\.(?:enabled|disabled)\/(.+)$/.exec(entry.pointer)?.[1];
            return slug !== undefined && !foreign.has(slug) ? [slug] : [];
          })
        : [];
      const confirmRestore = () => {
        confirmAntigravity(path.dirname(journal.path), state, undone);
        confirmGrokRestore(options, state, grokSlugs);
      };
      if (original === null) run?.note("removed", "the whole file, which Packdeck created", journal.path);
      else if (original !== read && !run?.changes.some((change) => change.file === journal.path && change.group !== "kept")) run?.note("removed", "what Packdeck added", journal.path);
      // A listing has not saved what is left of this record, so finishRestore is told which files wait for it.
      if (shared && !retry && left.length === 0) run?.waitFor(journal.path);
      if (run?.dry) run.leftOut(journal.path, original);
      else if (original === null) commitRemove(journal.path, journal.path, writeOptions, read, confirmRestore);
      else commitWrite(journal.path, journal.path, original, writeOptions, read, confirmRestore);
      if (retry || left.length > 0 || shared) moved[key] = { ...journal, entries: left };
    }
    changedFiles.push(...(writeOptions[writes] ?? []).map(({ file }) => file));
    state.files = moved;
    if (!run?.dry && (scopedAgent === null || touchedState)) saveState(home, state);
  };
  if (run?.dry) cleanSettings(options);
  else settingsTransaction(home, options, cleanSettings);
  // Settings Restore could not reach still declare the marketplace, and Claude Code would list it again from them.
  // Their journals stay, so a Restore that reaches them later uninstalls and names their plugins too.
  if (scopedAgent === null || scopedAgent === "claude") {
    for (const claude of [...declaring(), ...recordedClaudePlugins(state).keys()]) claudeHomes.delete(claude);
    for (const claude of claudeHomes) {
      if (isLeftOut(claude)) continue;
      // Both of Claude Code's lists and its copies are in this folder, so while it is closed one line stands for all three.
      const shut = closedOnRoute(path.join(claude, "plugins"), claude);
      if (shut) {
        const notice = closedClaudeRestoreNotice(shut, run);
        noteClosed(shut.path, notice);
        run?.note("kept", "Claude Code's plugins folder", shut.path, notice);
        run?.leftover({ kind: "unverified", folder: shut.path }, notice);
        continue;
      }
      // Before the marketplace entry goes, since that entry is what shows the plugins came from this library's folder.
      notices.push(...uninstallClaudePlugins(home, options, claude, claudePlugins.get(claude) ?? new Set(), run));
      const notice = unlistClaudeMarketplace(home, options, claude, run);
      if (notice) {
        const list = path.join(claude, "plugins", "known_marketplaces.json");
        run?.note("kept", "packdeck marketplace", list, notice.replace(` ${list}`, ""));
        notices.push(notice);
      }
    }
  }
  // Each plugin folder Packdeck published for Grok Build goes only while it is still exactly what Packdeck left there.
  let grokStateChanged = false;
  if (scopedAgent === null || scopedAgent === "grok") {
    for (const dest of Object.keys(state.grokPlugins ?? {})) {
      // Keep the custody record while a plain file temporarily blocks the path so a later Restore can still clean it up once the folder returns.
      if (blockedByPlainFile(path.dirname(dest)) || isLeftOut(dest)) continue;
      const existed = pathExists(dest);
      const taken = removeGrokPlugin(options, state, dest, undefined, run?.dry);
      if (taken.notice) {
        run?.note("kept", `Grok Build plugin ${path.basename(dest)}`, dest, taken.notice);
        run?.leftover({ kind: "grok-plugin", folder: taken.place ?? dest }, taken.notice);
        notices.push(taken.notice);
      }
      if (taken.gone) {
        grokStateChanged = true;
        if (existed) {
          run?.note("removed", `Grok Build plugin ${path.basename(dest)}`, dest);
          grokTouched = true;
        }
      }
    }
  }
  if (options.restoreReloads) options.restoreReloads.push(...settingsReloads(options.homes, changedFiles));
  if (grokTouched) notices.push(GROK_EFFECT);
  // The audit reads the plugins and copies as they are, which a listing has not cleaned.
  if (run?.dry) return notices;
  if (scopedAgent === null || grokStateChanged) saveState(home, state);
  // A copy named above also appears among the still active ones; each line is said once.
  return [...new Set([...notices, ...retainedCopies(home, options, inventory, profiles, unverified, unfinished, run, closedReported)])];
}

// Inspects retained agent copies as if no parts were approved, without changing the shared approval ledger. One-agent
// Restore inspects only that agent's, and an agent no profile reaches has none.
function retainedCopies(home: string, options: ApplyOptions, inventory: Inventory, profiles: Profile[] | undefined, unverified: string[], unfinished: string[], run?: RestoreRun, closedReported?: Set<string>): string[] {
  const agent = run?.scope.kind === "agent" ? run.scope.agent : null;
  if (agent !== null && !HARNESSES.some((spec) => spec.id === agent && spec.profile !== "none")) return [];
  return stillActive(home, options.homes, [], inventory, profiles, true, unverified, unfinished, run, closedReported);
}

const LAST_ENDINGS = /(?:\r?\n)*$/;
const ONLY_LINE_ENDINGS = /^(?:\r?\n)*$/;

function isEmptyOriginal(file: string, value: string): boolean {
  let body = value;
  if (isAntigravityConfig(file)) {
    try { body = unwrapAntigravityConfig(value).body; } catch { return false; }
  }
  return !body.trim() || jsonFileEmpty(body);
}

// Guards Restore from appending stray text or settings from a damaged state.json journal while keeping legitimate
// line endings, blank-file bytes, and older records that omit original or emptyOriginal.
function assertJournalOriginals(home: string, state: StateFile): void {
  const record = path.join(home, "state.json");
  for (const book of Object.values(state.files)) {
    if (book.original !== undefined && !ONLY_LINE_ENDINGS.test(book.original.ending)) {
      throw new PackdeckError(`${record} has damaged saved line endings for ${book.path}; fix that record before running Restore again`);
    }
    if (book.emptyOriginal !== undefined && !isEmptyOriginal(book.path, book.emptyOriginal)) {
      throw new PackdeckError(`${record} has damaged saved empty-file bytes for ${book.path}; fix that record before running Restore again`);
    }
  }
}

// The last table of a TOML file, or all of a file without one, whatever line endings follow it. The whole table counts,
// since two entries can have the same header, as Codex's skills do, or the same last line, such as args = []. Lines that
// switch a tool server on or off are left out, as Restore can switch one back after the journals are undone.
const lastTableDigest = (text: string) => {
  const header = [...tomlTableHeaders(text)].at(-1);
  const table = text.slice(header === undefined ? 0 : findTables(text, header).at(-1)!.start);
  return digest(table.replace(LAST_ENDINGS, "").replace(/^[ \t]*enabled[ \t]*=[ \t]*(?:true|false)\b.*$/gm, "").replace(/(?:\r?\n)+/g, "\n").trimEnd());
};

// What a settings file is without Packdeck, given next, its text with Packdeck's entries undone: null for a file Packdeck
// created that holds nothing of anyone else's, and otherwise the bytes from before Packdeck wherever they are still known.
function withoutPackdeck(book: FileJournal, next: string, options: ApplyOptions): string | null {
  // TOML edits can add a missing final line ending. JSON edits leave it alone.
  if (!book.created && book.path.endsWith(".toml")) {
    if (book.original) {
      if (lastTableDigest(next) === book.original.lastTable) next = next.replace(LAST_ENDINGS, "") + book.original.ending;
    } else if (book.backup && fs.existsSync(book.backup)) {
      // A journal from an earlier version has only the first backup, which may have a different ending from the file at
      // the start of this cycle.
      const first = fs.readFileSync(book.backup, "utf8");
      if (next.replace(LAST_ENDINGS, "") === first.replace(LAST_ENDINGS, "")) next = first;
    }
  }
  // A blank JSON file becomes an object on first write. Restore its bytes only if no settings remain.
  const emptyJson = (text: string) => jsonFileEmpty(isAntigravityConfig(book.path) ? stripAntigravityBom(text).body : text);
  if (book.emptyOriginal !== undefined && emptyJson(next)) next = book.emptyOriginal;
  const blank = emptyJson(next) || (!next.trim() && [path.join(options.homes.codex, "config.toml"), grokConfigFile(options), path.join(options.homes.grok, "disabled-hooks")].some((file) => sameFile(book.path, file)));
  return book.created && blank ? null : next;
}

// Restore undoes each of Packdeck's records on its own, and one settings file can hold entries of several, such as a
// profile's tables and a translated tool server. The journals are undone first, so a file that still held another
// record's entry then gets its earlier bytes back here, or is removed, once no record names it.
export function finishRestore(home: string, options: ApplyOptions, run?: RestoreRun): void {
  const scopedAgent = run?.scope.kind === "agent" ? run.scope.agent : null;
  const state = loadState(home);
  assertJournalOriginals(home, state);
  // A listing leaves every record on disk, so it takes away those it would have dropped.
  const places = run?.dry ? run.recordsLeft(placesBesideJournals(home)) : placesBesideJournals(home);
  const finished = Object.entries(state.files).filter(([, book]) => (scopedAgent === null || journalOwnerAgent(book, options.homes, state) === scopedAgent)
    && (run?.dry ? run.waitsFor(book.path) : book.entries.length === 0 && !book.codexInstalls?.length) && !isLeftOut(book.path)
    && restoreTrouble(book.path, options.allowRoots) === null && !places.some((file) => sameFile(file, book.path)));
  if (finished.length === 0) return;
  const removing = (file: string) => run?.note("removed", "the whole file, which Packdeck created", file);
  if (run?.dry) {
    for (const [, book] of finished) {
      if (!run.exists(book.path)) continue;
      if (withoutPackdeck(book, run.held(book.path) ?? fs.readFileSync(book.path, "utf8"), options) === null) removing(book.path);
    }
    return;
  }
  settingsTransaction(home, options, (writeOptions) => {
    for (const [key, book] of finished) {
      delete state.files[key];
      if (!fs.existsSync(book.path)) continue;
      const read = fs.readFileSync(book.path, "utf8");
      const original = withoutPackdeck(book, read, options);
      if (original === null) {
        commitRemove(book.path, book.path, writeOptions, read);
        removing(book.path);
      } else commitWrite(book.path, book.path, original, writeOptions, read);
    }
    saveState(home, state);
  });
}

// The profile plugins the settings journals hold, by the Claude Code home whose settings switched them.
function recordedClaudePlugins(state: StateFile): Map<string, Set<string>> {
  const homes = new Map<string, Set<string>>();
  for (const journal of Object.values(state.files)) {
    for (const { pointer } of journal.entries) {
      const id = pointer.startsWith("json:enabledPlugins/") ? pointer.slice("json:enabledPlugins/".length) : "";
      if (!isClaudeProfilePlugin(id)) continue;
      const claude = path.dirname(journal.path);
      homes.set(claude, (homes.get(claude) ?? new Set()).add(id));
    }
  }
  return homes;
}

const isClaudeProfilePlugin = (id: string) => id.endsWith("@packdeck") && isPluginSlug(id.slice(0, -"@packdeck".length));
const profileVersion = "0.0.0";
// A directory in the cache is not necessarily a plugin, even under a valid profile name.
const isClaudeProfileVersion = (folder: string) => isPluginSlug(path.basename(path.dirname(folder))) && path.basename(folder) === profileVersion;

const withClaudeHome = (options: ApplyOptions, claude: string) =>
  placeKey(path.join(options.homes.userHome ?? os.homedir(), ".claude")) === claude ? "" : ` with CLAUDE_CONFIG_DIR set to ${claude}`;

// Uninstalls the profile plugins this library recorded for a Claude Code home, and returns lines for what stays. Nothing
// here throws: the settings are already restored and on record, and no plugin command may undo that.
// It runs after the settings are restored, since Claude Code lays out settings.json anew when it uninstalls a plugin the
// file still names, and leaves the file alone when it does not. --keep-data keeps what the plugin saved.
function uninstallClaudePlugins(home: string, options: ApplyOptions, claude: string, recorded: Set<string>, run?: RestoreRun): string[] {
  const file = path.join(claude, "plugins", "installed_plugins.json");
  const reachable = options.registerWithCli && placeKey(options.homes.claude) === claude ? options.runner : undefined;
  let failure = "";
  try {
    const atUser = (id: string) => (claudePluginEntries(file).get(id) ?? []).some((entry) => isRecord(entry) && entry.scope === "user");
    const listing = new Set<string>();
    for (const id of recorded) {
      if (!reachable || !atUser(id) || !releasedClaudePlugin(home, claude, id, run)) continue;
      if (run?.dry) {
        run.note("removed", `Claude Code plugin ${id}`, file);
        listing.add(id);
        continue;
      }
      let said: string;
      try {
        const result = reachable.run("claude", ["plugin", "uninstall", id, "--scope", "user", "--keep-data"]);
        said = result.stderr.trim() || result.stdout.trim();
      } catch (error) {
        said = error instanceof CommandStillRunning ? "the command may still be running" : errorMessage(error);
      }
      // Claude Code's list decides, not the exit code. The first failure ends it, since each further command could take
      // the whole time limit too.
      if (atUser(id)) {
        failure = `, since uninstalling ${id} failed${said ? ` (${said.replace(/\s+/g, " ").slice(0, 200)})` : ""}`;
        break;
      }
      run?.note("removed", `Claude Code plugin ${id}`, file);
    }
    const listed = claudePluginEntries(file);
    for (const id of listing) {
      const others = (listed.get(id) ?? []).filter((entry) => !isRecord(entry) || entry.scope !== "user");
      if (others.length > 0) listed.set(id, others);
      else listed.delete(id);
    }
    const left = [...listed].filter(([id]) => isClaudeProfilePlugin(id));
    if (left.length > 0) {
      // Claude Code finds a project's install only when it runs in that project's folder.
      const commands = new Map<string, Set<string>>([["", new Set()]]);
      for (const [id, entries] of left) {
        for (const entry of entries) {
          const { scope, projectPath } = isRecord(entry) ? entry : {};
          const own = scope === "project" || scope === "local" ? scope : "user";
          const folder = own === "user" ? "" : typeof projectPath === "string" ? projectPath : "the project's folder";
          commands.set(folder, (commands.get(folder) ?? new Set()).add(`claude plugin uninstall ${id} --scope ${own} --keep-data`));
        }
      }
      const steps = [...commands].filter(([, run]) => run.size > 0).map(([folder, run]) => `${folder ? `in ${folder}, ` : ""}run ${[...run].join("; ")}`);
      const line = `Claude Code still lists ${left.map(([id]) => id).join(", ")}${failure}; to take ${left.length === 1 ? "it" : "them"} out${withClaudeHome(options, claude)}, ${steps.join(", then ")}`;
      const ids = left.map(([id]) => id).join(", ");
      run?.note("kept", `Claude Code ${left.length === 1 ? "plugin" : "plugins"} ${ids}`, file, line.replace(ids, left.length === 1 ? "it" : "them"));
      return [line];
    }
    const copies = path.join(claude, "plugins", "cache", "packdeck");
    // The check of the agents' copies names a cache folder that is closed or cannot be listed.
    if (listed.size > 0 || closedBy(copies)) return [];
    try {
      if (!isFolder(copies) || fs.readdirSync(copies).length === 0) return [];
    } catch (error) {
      if (["EACCES", "EPERM"].includes((error as NodeJS.ErrnoException).code ?? "")) return [];
      throw error;
    }
    const line = `Claude Code clears old plugin copies only while it has a plugin installed, and it has none, so Packdeck's copies stay in ${copies}; you can delete that folder`;
    run?.leftover({ kind: "claude-cache", folder: copies, advice: line }, line);
    return [line];
  } catch (error) {
    const line = `Packdeck could not read ${file} or the plugin copies beside it (${errorMessage(error)}), so Claude Code may still list Packdeck's plugins; repair that file, then run ${restoreCommand(run)} again to have them named`;
    run?.note("kept", "Claude Code's plugin list", file, line);
    return [line];
  }
}

// Whether Claude Code still leads packdeck to this library's folder and its restored settings no longer name the plugin.
// A file that cannot be read shows neither, so the plugin is left and named.
function releasedClaudePlugin(home: string, claude: string, id: string, run?: RestoreRun): boolean {
  try {
    const folder = packdeckFolder(readIf(path.join(claude, "plugins", "known_marketplaces.json")), []);
    return folder !== null && placeKey(folder) === placeKey(path.join(home, "generated", "marketplace"))
      && jsonValue(run?.held(path.join(claude, "settings.json")) ?? readIf(path.join(claude, "settings.json")), ["enabledPlugins"], id) === undefined;
  } catch {
    return false;
  }
}

// What Claude Code's own list holds for each installed plugin, one entry per scope; empty when there is no list.
function claudePluginEntries(file: string): Map<string, unknown[]> {
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (error) {
    if (["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) return new Map();
    throw error;
  }
  const value: unknown = JSON.parse(text);
  const plugins = isRecord(value) ? value.plugins ?? {} : null;
  if (!isRecord(plugins)) throw new PackdeckError("it is not a list of plugins");
  return new Map(Object.entries(plugins).map(([id, entries]): [string, unknown[]] => [id, Array.isArray(entries) ? entries : [entries]]).filter(([, entries]) => entries.length > 0));
}

// Takes this library's marketplace out of the list Claude Code keeps for itself, and returns a line for one that
// stays or would come back. Claude Code adds the entry when Packdeck runs `claude plugin marketplace add`, and at a
// session start that finds the marketplace in settings.json, and never takes it out by itself.
// Edited here rather than with `claude plugin marketplace remove`, which also deletes what the marketplace's plugins
// saved and changes the settings of the project it runs in, and cannot run while agent commands are off. It runs after
// the settings are restored and on record, so a list that cannot be changed never undoes them.
function unlistClaudeMarketplace(home: string, options: ApplyOptions, claude: string, run?: RestoreRun): string | null {
  const file = path.join(claude, "plugins", "known_marketplaces.json");
  const settings = path.join(claude, "settings.json");
  const own = placeKey(path.join(home, "generated", "marketplace"));
  const remove = `to take it out, run claude plugin marketplace remove packdeck${withClaudeHome(options, claude)}, which also uninstalls that marketplace's plugins and deletes what they saved`;
  let reading = settings;
  let declared: string | null;
  let text: string;
  let listed: string | null;
  try {
    declared = packdeckFolder(run?.held(settings) ?? readIf(settings), ["extraKnownMarketplaces"]);
    reading = file;
    text = readIf(file);
    listed = packdeckFolder(text, []);
  } catch (error) {
    return `Packdeck could not read ${reading} (${errorMessage(error)}), so Claude Code's marketplace list may still name Packdeck's folder; repair that file, then run ${restoreCommand(run)} again`;
  }
  // Settings that named this library's folder before Packdeck's first change name it again after a Restore.
  const stays = declared !== null && placeKey(declared) === own;
  if (listed === null) {
    // Claude Code's command refuses a marketplace its list does not hold yet.
    return stays ? `Claude Code's settings ${settings} still name this library's folder, so Claude Code will add it to its marketplace list ${file}; to prevent that, take packdeck out of extraKnownMarketplaces in the settings` : null;
  }
  if (placeKey(listed) !== own) {
    return `Packdeck left the packdeck entry in Claude Code's marketplace list ${file}, since it points to ${listed} and not to this library's folder; ${remove}`;
  }
  if (stays) {
    return `Packdeck left its entry in Claude Code's marketplace list ${file}, since Claude Code's settings ${settings} still name this library's folder and would bring it back; ${remove}`;
  }
  try {
    const place = settingsPlace(file, options.allowRoots);
    if (run?.dry) {
      run.note("removed", "packdeck marketplace", file);
      return null;
    }
    options.beforeWrite?.(file);
    atomicWriteSettings(place, setJsonKey(text, [], "packdeck", undefined), {
      confirm: () => {
        samePlace(file, place, options);
        if (fs.readFileSync(place, "utf8") !== text) throw new PackdeckError("it changed while Packdeck was reading it", "CONFLICT");
      },
    });
    run?.note("removed", "packdeck marketplace", file);
    return null;
  } catch (error) {
    return `Packdeck could not take its entry out of Claude Code's marketplace list ${file} (${errorMessage(error)}); ${remove}`;
  }
}

// The folder a packdeck marketplace in Claude Code's JSON points to, or null when there is none.
function packdeckFolder(text: string, keyPath: string[]): string | null {
  const entry = jsonValue(text, keyPath, "packdeck");
  const source = isRecord(entry) && isRecord(entry.source) ? entry.source : {};
  return source.source === "directory" && typeof source.path === "string" ? source.path : null;
}

function foreignGrokFolder(options: ApplyOptions, state: StateFile, slug: string): { notice: string; folder?: string } | null {
  const checked = grokPluginsFolder(options);
  // A route that cannot be read says nothing about the folder, so the setting stays as it is.
  if ("refusal" in checked) return { notice: `Packdeck left ${slug} as ${GROK_NAME} has it in config.toml: ${checked.refusal}` };
  const dest = path.join(checked.folder, slug);
  if (!pathExists(dest)) return null;
  const recorded = state.grokPlugins?.[copyKey(dest)];
  if (sameCustody(antigravityCopy(dest), recorded ?? null)) return null;
  const unopened = unopenedGrokCopy(dest, recorded);
  if (unopened) return { notice: leftUnopened(unopened, slug, "run Restore"), folder: closedPlace(unopened, dest) };
  return { notice: `Packdeck left ${slug} as ${GROK_NAME} has it in config.toml: the folder at ${dest} is not one Packdeck published`, folder: dest };
}

// Why restore writes nothing at the place Packdeck recorded for a settings file, or null when it can write there. A
// file reached now through a link that was not there when Packdeck wrote it, or that is now a link itself, is another
// file; one still in place but outside the agent homes Packdeck uses now needs its home given again. Either way the
// journal is kept for a later restore.
function restoreTrouble(file: string, roots: string[]): string | null {
  const gone = `${file} is no longer where Packdeck wrote it, so Packdeck restored nothing there; put it back and run restore again`;
  // Below a plain file, lstat fails with ENOTDIR on Linux and macOS but finds no entry on Windows, where the settings
  // file would pass for one the person deleted and its journal would be dropped.
  if (blockedByPlainFile(path.dirname(file))) return gone;
  if (placeIf(file, roots) === file) return null;
  if (placeIf(file, [file]) === file) return `${file} is not in an agent home Packdeck uses now, so Packdeck restored nothing there; run restore again with ${path.dirname(file)} set as that agent's home`;
  return gone;
}

type SettingsDestination = { file: string; agent?: "codex" | "antigravity" };

export function profileSettingsFiles(homes: Homes): SettingsDestination[] {
  const effective = withoutBlockedHomes(homes);
  return profileAgents.filter((spec) => active(effective, spec)).flatMap((spec): SettingsDestination[] => {
    const { home, file } = spec.settings!;
    const primary = path.join(homes[home]!, file);
    if (spec.profile === "installed-settings") return [{ file: path.join(homes.gemini, "config.json"), agent: "antigravity" }, { file: primary }];
    if (spec.profile === "codex-marketplace") return [{ file: primary, agent: "codex" }];
    return [{ file: primary }];
  });
}

// Edits settings in memory only: texts keeps each file's text under its place, and read gives it to whoever asks next.
function draftSettings(options: ApplyOptions, texts = new Map<string, string>(), readSettings: SettingsReader = readIf): { read: SettingsReader; edit: EditAgentSettings } {
  const read: SettingsReader = (file) => texts.get(bookKey(file)) ?? readSettings(file);
  return {
    read,
    edit: (file, mutate) => {
      const place = settingsPlace(file, options.allowRoots);
      // readSettings can know a file by its home's own spelling, which a linked home does not share with its place.
      texts.set(bookKey(place), settingsEdit(file, () => mutate(read(file), place)));
      return place;
    },
  };
}

// The agents' settings with these skill switches in them, made by the code that writes them, with nothing written. It is
// given no profile or published plugin, whose settings do not change which skills an agent loads from its own folders.
function settingsAfterSwitches(home: string, options: ApplyOptions, state: StateFile, packs: PackRecord[], switches: SkillSwitch[], grokMode: GrokDedupeMode, texts = new Map<string, string>(), readSettings?: SettingsReader): SettingsReader {
  const { read, edit } = draftSettings(options, texts, readSettings);
  const draft: EditAgentSettings = (file, mutate) => {
    try { return edit(file, mutate); }
    // The write that follows meets the same text with the same edit, so it refuses the file and puts the plugins back.
    catch { return file; }
  };
  writeAgentSettings(home, draft, options, { ...structuredClone(state), grokPlugins: {} }, [], packs, path.join(home, "generated", "marketplace"), [], switches, false, () => false, undefined, [], undefined, grokMode, new Set());
  return read;
}

// The change-set checker can preview several edits before any are written. Keep the simulated texts and journal
// together so a later operation reads what an earlier one would have written, never a file made by Check.
export function profileSettingsChecker(home: string, base: ApplyOptions, switches: SkillSwitch[]) {
  let journal: StateFile | undefined;
  let texts = new Map<string, string>();
  return (homes: Homes, profiles: Profile[], packs: PackRecord[]): { files: Array<{ path: string; agentSettings?: "codex" | "antigravity" }>; grokCopies: string[] } => {
    const options = { ...base, homes: withoutBlockedHomes(homes) };
    assertCommandsStopped(home, { readOnly: true });
    for (const { file } of profileSettingsFiles(options.homes)) settingsPlace(file, options.allowRoots);
    const state = journal === undefined ? loadState(home) : structuredClone(journal);
    checkProfileOwnership(home, options, profiles, state);
    const draft = new Map(texts);
    const destinations = new Map<string, "codex" | "antigravity" | undefined>();
    const { read, edit: draftEdit } = draftSettings(options, draft);
    const edit: EditAgentSettings = (file, mutate, confirm, agent) => {
      const place = draftEdit(file, mutate);
      confirm?.(place);
      const agentSettings = agent === "codex" ? "codex" : agent === "antigravity" && path.basename(place) === "config.json" ? "antigravity" : undefined;
      if (!destinations.has(place) || agentSettings) destinations.set(place, agentSettings);
      return place;
    };
    const previousTakeovers = state.takeovers;
    state.takeovers = keepLeftOutTakeovers(previousTakeovers, discoverTakeovers(options.homes, packs, read, settingsEdit), options.homes);
    const single = loadSettings(home).singleSkillSwitch === "on";
    const gemini = placeKey(options.homes.gemini);
    const mayChange = (slug: string) => foreignAntigravityCopy(options.homes.gemini, gemini, state, slug) === null;
    releasePlugins(edit, options.homes, state, profiles, state.takeovers, previousTakeovers, single, mayChange);
    writeAgentSettings(home, edit, options, state, profiles, packs, path.join(home, "generated", "marketplace"), state.takeovers, switches, single, mayChange);
    const grokCopies = !options.homes.inactiveAgents?.includes("grok") && isFolder(options.homes.grok)
      ? grokPluginTargets(options, state, profiles.map((profile) => profile.name))
      : [];
    journal = state;
    texts = draft;
    return { files: [...destinations].map(([file, agentSettings]) => ({ path: file, ...(agentSettings ? { agentSettings } : {}) })), grokCopies };
  };
}

// The agent settings the duplicate fix would write, with nothing written. Throws where one of its checks or settings edits
// would stop it, which rolls the whole fix back and not only the part for that agent. It does not build the plugins
// apply() writes, so it misses a plugin folder that is read-only.
export function draftDedupeFix(configured: string, base: ApplyOptions) {
  const { base: home } = publicationHome(configured);
  const options = { ...base, homes: withPresentAgents(base.homes) };
  const { homes } = options;
  const profiles = loadProfiles(home);
  const storedPacks = loadPacks(home);
  const packs = publicationPacks(home, configured, storedPacks);
  const switches = loadSwitches(home);
  const settings = loadSettings(home);
  const grokMode: GrokDedupeMode = settings.grokDedupeMode ?? "smart-omission";
  const singleSkillSwitch = settings.singleSkillSwitch === "on";
  const approvals = loadApprovals(home);
  const before = loadState(home);
  const state = structuredClone(before);
  assertPluginsOpen(configured, base.homes, antigravitySwitchPreview);
  assertCommandsStopped(home, { readOnly: true });
  checkProfileOwnership(home, options, profiles, state);
  assertPlainGeneratedMarketplace(home, profiles);
  // Describing a profile looks up each pack it holds, which is where the plugin writer stops at a missing one.
  for (const profile of profiles) {
    const present = writable(profile, packs);
    describe(present.profile, present.packs);
  }
  const marketplace = path.join(configured, "generated", "marketplace");
  const gemini = placeKey(homes.gemini);
  const mayChange = (slug: string) => foreignAntigravityCopy(homes.gemini, gemini, state, slug) === null;
  const codexFile = path.join(homes.codex, "config.toml");
  // A pipe put where a settings file was must not stall the Library.
  const { read, edit: draft } = draftSettings(options, new Map(), (file) => file === codexFile
    ? readCodexSettings(settingsPlace(file, options.allowRoots), options.allowRoots).text
    : fs.existsSync(file) ? readRegularText(file) : "");
  const edit: EditAgentSettings = (file, mutate, confirm) => {
    const place = draft(file, (text, at) => {
      const next = mutate(text, at);
      // commitWrite leaves identical files alone. A creation or replacement needs room to stage beside the file,
      // or to create the missing folders first, even when the file itself is writable.
      const prior = fs.lstatSync(at, { throwIfNoEntry: false });
      if (!prior || next !== text) {
        assertPlainWritableSettingsTarget(at, prior);
        let folder = path.dirname(at);
        while (!prior && path.dirname(folder) !== folder && !fs.statSync(folder, { throwIfNoEntry: false })) folder = path.dirname(folder);
        fs.accessSync(folder, fs.constants.W_OK | fs.constants.X_OK);
      }
      return next;
    });
    confirm?.(place);
    return place;
  };
  const switched = new Set<string>();
  const previousTakeovers = state.takeovers;
  state.takeovers = keepLeftOutTakeovers(previousTakeovers, discoverTakeovers(homes, packs, read, settingsEdit), homes);
  releasePlugins(edit, homes, state, profiles, state.takeovers, previousTakeovers, singleSkillSwitch, mayChange);
  const { codexPlace } = writeAgentSettings(home, edit, options, state, profiles, storedPacks, marketplace, state.takeovers, switches, singleSkillSwitch, mayChange,
    undefined, [], undefined, grokMode, undefined, undefined, (place, id) => switched.add(`${place}\0${id}`));
  const antigravityPlugins: unknown = homes.inactiveAgents?.includes("antigravity") ? undefined
    : readAntigravitySettings(path.join(homes.gemini, "config.json"), read).plugins;
  return { home, options, before, state, profiles, storedPacks, packs, switches, approvals, grokMode, singleSkillSwitch, marketplace, mayChange, read, switched, codexPlace, antigravityPlugins };
}

// Read-only preview of the files the drafted fix would leave, used by the panel snapshot to decide which skill duplicate
// warnings offer Deduplicate. Home and the other panels go by the same draft, so one refusal withholds every offer.
export function previewDedupeApply(configured: string, base: ApplyOptions, fix: ReturnType<typeof draftDedupeFix>): DedupeApplyPreview | null {
  // A folder can close after the draft was made, and the fix would then pass it over too.
  const agents = foldersToLeaveOut(configured, base.homes);
  const closed = [...agents, ...closedSkillFolders(base.homes, agents)];
  return collectingSettingsErrors(undefined, () => leavingOut(closed, () => {
    const homes = whileShowing(() => withPresentAgents(base.homes));
    const options: ApplyOptions = { ...base, homes };
    const { home, before, state, profiles, packs, switches, approvals, grokMode, singleSkillSwitch, marketplace, switched, codexPlace } = fix;
    const destination = publicationHome(configured);
    const read: SettingsReader = (file) => isLeftOut(file) ? "" : fix.read(file);
    if (emptiedAgentFolders(home, homes).some((folder) => !isLeftOut(folder.path))) return null;
    // The draft looks up the packs of skills only. writeProfilePlugin also stops at an active profile's hook, subagent,
    // command or tool server whose pack is missing, which rolls the whole fix back.
    for (const profile of profiles) {
      const present = writable(profile, packs);
      if (present.profile.on && present.profile.members.some(({ packId }) =>
        !packId.startsWith("installed:") && !present.packs.some((pack) => pack.id === packId))) return null;
    }

    type ProjectedBase = {
      dryManifest: Buffer;
      entries: Map<string, PlannedFile>;
      modes: Map<string, number>;
      topDirs: Set<string>;
      grokSourceWithinBudget: boolean;
      grokOverrides?: GrokPluginOverrides;
    };
    let sharedPlan: { plan: ApplyDedupePlan; inventory: Inventory; grokOverrides: Map<string, GrokPluginOverrides> } | undefined;
    const ensurePlan = () => {
      if (sharedPlan) return sharedPlan;
      return collectingSettingsErrors(undefined, () => leavingOut(closed, () => {
        const inventory: Inventory = new Map();
        const plan = buildApplyDedupePlan(home, options.homes, profiles, packs, approvals, inventory, switches, grokMode, read);
        sharedPlan = { plan, inventory, grokOverrides: new Map<string, GrokPluginOverrides>() };
        return sharedPlan;
      }));
    };
    const baseBySlug = new Map<string, ProjectedBase>();
    const projectBase = (slug: string): ProjectedBase => {
      const cached = baseBySlug.get(slug);
      if (cached) return cached;
      const result = collectingSettingsErrors(undefined, () => leavingOut(closed, () => {
        const shared = ensurePlan();
        const profile = profiles.find((p) => pluginSlug(p.name) === slug);
        if (!profile) throw new PackdeckError(`unknown profile ${slug}`, "NOT_FOUND");
        const dry = new Map<string, Buffer>();
        const unread = { notices: [] as string[], places: [] as string[], helpers: new Map<string, RestoreHelper>(), modes: new Map<string, number>() };
        writeProfilePlugin(
          home,
          profile,
          packs,
          approvals,
          shared.inventory,
          dry,
          undefined,
          undefined,
          destination,
          undefined,
          switches,
          undefined,
          shared.plan.bySlug.get(slug),
          shared.grokOverrides,
          options.homes,
          options.allowRoots,
          unread,
        );
        const entries = new Map<string, PlannedFile>();
        const modes = new Map<string, number>(unread.modes);
        const topDirs = new Set<string>(["skills"]);
        const uniquePaths = new Set<string>([".", "skills"]);
        const addPath = (rel: string) => {
          uniquePaths.add(rel);
          const slash = rel.indexOf("/");
          if (slash > 0) topDirs.add(rel.slice(0, slash));
          for (let i = rel.indexOf("/"); i >= 0; i = rel.indexOf("/", i + 1)) uniquePaths.add(rel.slice(0, i));
        };
        let totalBytes = 0;
        for (const [rel, bytes] of dry) {
          // Only an actual read of this manifest needs to hash the whole plugin. All three copies share it.
          entries.set(rel, rel === CODEX_MANIFEST ? { get bytes() { return codexChangeInfo(slug).manifest; } } : { bytes });
          addPath(rel);
          // Dry mode writes Codex manifest version "0.0.0" while real publication writes "0.0.0-h" + 12 hex chars (+14 bytes).
          totalBytes += rel === CODEX_MANIFEST ? bytes.byteLength + 14 : bytes.byteLength;
        }
        for (const [rel, helper] of unread.helpers) {
          let fd: number;
          try {
            fd = fs.openSync(helper.from, OPEN_PLAIN);
          } catch (error) {
            const code = (error as NodeJS.ErrnoException).code;
            if (code === "ENOENT" || code === "EACCES" || code === "EPERM" || code === "ELOOP" || code === "EISDIR" || code === "ENOTDIR") continue;
            throw error;
          }
          try {
            const stat = fs.fstatSync(fd, { bigint: true });
            if (!stat.isFile()) continue;
            const size = Number(stat.size);
            entries.set(rel, { from: helper.from, size });
            modes.set(rel, Number(stat.mode & 0o7777n));
            addPath(rel);
            totalBytes += size;
          } finally {
            fs.closeSync(fd);
          }
        }
        const dryManifest = dry.get(CODEX_MANIFEST);
        if (!dryManifest) throw new PackdeckError(`Missing Codex manifest for ${slug}`);
        const grokSourceWithinBudget = uniquePaths.size <= SOURCE_LIMITS.files && totalBytes <= SOURCE_LIMITS.bytes;
        return {
          entries,
          dryManifest,
          modes,
          topDirs,
          grokSourceWithinBudget,
          grokOverrides: shared.grokOverrides.get(slug),
        };
      }));
      baseBySlug.set(slug, result);
      return result;
    };

    type CodexChange = { codexVersion: string; manifest: Buffer; differs: boolean };
    const codexChangeCache = new Map<string, CodexChange>();
    const codexChangeInfo = (slug: string): CodexChange => {
      const cached = codexChangeCache.get(slug);
      if (cached) return cached;
      const base = projectBase(slug);
      const sortedNames = [...base.entries.keys()].sort((one, other) => (one < other ? -1 : one > other ? 1 : 0));
      const versionHash = createHash("sha256");
      const sums = new Map<string, string>();
      const chunk = Buffer.allocUnsafe(65_536);
      for (const fileName of sortedNames) {
        if (fileName === CODEX_MANIFEST) continue;
        const entry = base.entries.get(fileName)!;
        const includeInVersion = !fileName.split("/").some((part) => part === ".git" || part === "node_modules");
        if ("bytes" in entry) {
          if (includeInVersion) versionHash.update(`${fileName}\0${entry.bytes.length}\0`).update(entry.bytes);
          sums.set(fileName, digest(entry.bytes));
        } else {
          if (includeInVersion) versionHash.update(`${fileName}\0${entry.size}\0`);
          const fileHash = createHash("sha256");
          streamPlainFile(entry.from, entry.size, chunk, (slice) => {
            if (includeInVersion) versionHash.update(slice);
            fileHash.update(slice);
          });
          sums.set(fileName, fileHash.digest("hex"));
        }
      }
      const codexVersion = `0.0.0-h${versionHash.digest("hex").slice(0, 12)}`;
      const parsed = JSON.parse(base.dryManifest.toString("utf8")) as Record<string, unknown>;
      parsed.version = codexVersion;
      const manifest = Buffer.from(JSON.stringify(parsed, null, 2) + "\n");
      sums.set(CODEX_MANIFEST, digest(manifest));
      let previous: Published | null;
      try { previous = loadPublished(home, slug, plainUnder(home)); }
      catch { previous = null; }
      const prevFiles = previous?.files;
      const generatedDir = path.join(home, "generated", "marketplace", "plugins", slug);
      const differs = !prevFiles || prevFiles.size !== sums.size
        || [...sums].some(([fileName, sum]) => prevFiles.get(fileName)?.find(isWrote)?.sum !== sum)
        || !sameExpectedModes(generatedDir, base.modes);
      const info = { codexVersion, manifest, differs };
      codexChangeCache.set(slug, info);
      return info;
    };

    const grokFolder = !options.homes.inactiveAgents?.includes("grok") ? grokPluginsFolder(options) : { refusal: "inactive" };
    const grokCustodyCache = new Map<string, boolean>();
    const canReplaceGrok = (folder: string, slug: string): boolean => {
      if ("refusal" in grokFolder) return false;
      const key = copyKey(folder);
      let ok = grokCustodyCache.get(key);
      if (ok === undefined) {
        if (path.dirname(key) !== grokFolder.folder) ok = false;
        else if (!pathExists(folder)) ok = true;
        else if (pathIsLink(folder) || !fs.lstatSync(folder).isDirectory()) ok = false;
        else ok = sameCustody(antigravityCopy(folder), before.grokPlugins?.[key] ?? null);
        grokCustodyCache.set(key, ok);
      }
      if (!ok) return false;
      return projectBase(slug).grokSourceWithinBudget;
    };

    // The draft's ownership check already stops at a Codex copy Packdeck cannot verify.
    const installsInCodex = Boolean(options.registerWithCli && options.runner) && !options.homes.inactiveAgents?.includes("codex");
    const codexDesired = desiredPlugins("codex", profiles, state.takeovers, singleSkillSwitch);
    const codexMarketplaceOk = codexPlace !== "" && marketplaceAsWritten(read(codexPlace), marketplace);
    const codexDone = codexPlace !== "" ? installsDone(home, codexPlace) : new Set<string>();
    const codexBook = codexPlace !== "" ? (before.files[bookKey(codexPlace)] ?? before.files[codexPlace]) : undefined;
    const codexDir = codexPlace !== "" ? path.dirname(codexPlace) : "";
    const canUpdateCodexCache = (slug: string): boolean => {
      const id = `${slug}@packdeck`;
      if (!installsInCodex || codexDesired.get(id) !== true || !codexMarketplaceOk) return false;
      if (codexCopyProblem(codexBook, codexDir, id)) return false;
      if (!codexDone.has(id) || switched.has(`${codexPlace}\0${id}`)) return true;
      if (installedCodexCopy(codexBook, codexDir, id) === null) return true;
      const { codexVersion, differs } = codexChangeInfo(slug);
      if (differs) return true;
      return !codexHoldsVersion(codexBook, codexDir, id, codexVersion);
    };

    const agyConfigPath = path.join(options.homes.gemini, "config.json");
    let agyAfter: AntigravityPluginInspection["states"] | undefined;
    // A copy that cannot be checked under the new settings may still load, so only one known to be off counts as gone.
    const antigravityMayLoad = (slug: string): boolean => {
      if (!agyAfter) {
        const agy = antigravityPluginStates(options.homes.gemini, resolveHarnessHomes(options.homes).userHome);
        const text = read(agyConfigPath);
        agyAfter = text === (agy.configText ?? "") ? agy.states : antigravityStatesWith(agy, text);
      }
      return agyAfter.get(slug)?.state !== "off";
    };

    const grokPhysicalFiles = (slug: string): ReadonlyMap<string, PlannedFile> => {
      const base = projectBase(slug);
      const out = new Map<string, PlannedFile>();
      for (const [rawRel, entry] of base.entries) {
        const rel = path.posix.normalize(rawRel.replaceAll("\\", "/")).replace(/^\.\//, "");
        const slash = rel.indexOf("/");
        if (slash > 0 && GROK_SKIP_TOP_DIRS.has(rel.slice(0, slash))) continue;
        if (base.grokOverrides?.omitFiles?.has(rel)) continue;
        if (rel === "hooks/hooks.json" && base.grokOverrides?.hooksJson === null) continue;
        if (GROK_MANIFEST_FILES.has(rel) && "bytes" in entry) {
          out.set(rel, { bytes: projectedGrokManifest(entry.bytes, base.topDirs) });
        } else if (rel === "hooks/hooks.json" && Buffer.isBuffer(base.grokOverrides?.hooksJson)) {
          out.set(rel, { bytes: base.grokOverrides.hooksJson });
        } else {
          out.set(rel, entry);
        }
      }
      for (const [file, bytes] of base.grokOverrides?.extraFiles ?? []) {
        if (!out.has(file)) out.set(file, { bytes });
      }
      return out;
    };

    // Only the parent of a publication is resolved, since the entry itself may be missing until the fix writes it.
    const plans = new Map<string, PluginPlan>();
    for (const profile of profiles) {
      const slug = pluginSlug(profile.name);
      plans.set(copyKey(path.join(marketplace, "plugins", slug)), () => projectBase(slug).entries);
      if (!("refusal" in grokFolder)) {
        const dest = path.join(grokFolder.folder, slug);
        plans.set(copyKey(dest), () => {
          if (!canReplaceGrok(dest, slug)) return undefined;
          return profile.on ? grokPhysicalFiles(slug) : null;
        });
      }
      if (codexDir && installsInCodex) {
        const cache = path.join(codexDir, "plugins", "cache", "packdeck", slug);
        plans.set(copyKey(cache), () => {
          if (!canUpdateCodexCache(slug)) return undefined;
          const { codexVersion } = codexChangeInfo(slug);
          return new Map([...projectBase(slug).entries].map(([name, file]) => [codexVersion + "/" + name, file]));
        });
      }
    }
    return { nextSettings: read, antigravityMayLoad, folders: withPlannedPlugins(plans), leftOut: closed };
  }));
}

// A competing copy can sit inside a different member. Neither its text nor its helpers belong in that member's files.
function pluginContents(profile: Profile, packs: PackRecord[]) {
  const ambiguousSkills: { name: string; packId: string; folders: string[] }[] = [];
  const excluded = new Set<string>();
  const held = pluginSkills(profile, packs, (name, packId, folders, copies) => {
    ambiguousSkills.push({ name, packId, folders });
    for (const copy of copies) excluded.add(skillRealFolder(copy));
  });
  return { held, ambiguousSkills, excluded };
}

export interface ProfileOutcome {
  // The installed skills each profile's plugin is written from, or why they could not be told. files names what would be
  // copied; shownAt is only for telling a change, since two folders can hold the same skill.
  // own is the same for the person's own subagents and commands a profile holds, each read from the agent's folder.
  skills: {
    profile: string;
    skills: { packId: string; name: string; files: string; shownAt: string; shownTargets?: string[] }[];
    own: { kind: "subagent" | "command"; packId: string; at: string; name: string; files: string; shownAt?: string; shownTargets?: string[] }[];
    ambiguousSkills?: ReturnType<typeof pluginContents>["ambiguousSkills"];
    trouble?: string;
  }[];
  // What a profile's plugin leaves out for an agent that loads a copy of its own.
  omitted: { profile: string; agent: string; kind: "skill" | "hook" | "agent"; name: string; shownAt?: string; shownTargets?: string[] }[];
  // The hook stays in the plugin in both cases, but the fallback writes a different command.
  standby?: { profile: string; agent: string; hook: string; shownAt?: string; shownTargets?: string[] }[];
  // The lines the saved skill switches would put in an agent's settings file or take out of it.
  switched: { file: string; put: string[]; taken: string[] }[];
}

export const UNREAD_SKILL = "unreadable";

// Names what writeProfilePlugin would copy of an installed skill: SKILL.md's text, wherever that file leads, and each
// other file it can read with its permissions, since a script keeps its own.
function skillFilesDigest(skill: SkillRecord, excluded: ReadonlySet<string>): string {
  const hash = createHash("sha256");
  try { hash.update(digest(readSkillText(skill))); }
  catch { return UNREAD_SKILL; }
  for (const file of listSkillFiles(skill.directory, undefined, undefined, excluded)) {
    if (file === "SKILL.md") continue;
    let copied: ReturnType<typeof readPackFile>;
    try { copied = readPackFile(path.join(skill.directory, file)); }
    catch { continue; }
    hash.update(`\0${file}\0${copied.mode}\0${digest(copied.bytes)}`);
  }
  return hash.digest("hex");
}

function linesOnlyIn(text: string, other: string): string[] {
  const left = new Map<string, number>();
  for (const line of other.split(/\r?\n/)) left.set(line, (left.get(line) ?? 0) + 1);
  return text.split(/\r?\n/).filter((line) => {
    const count = left.get(line) ?? 0;
    if (count > 0) left.set(line, count - 1);
    return count === 0;
  });
}

// What a switch would make of these profiles, worked out by the code that writes them, with nothing written. A change-set
// check binds this instead of a scan's list of an agent's folder, which also changes with skills no profile holds.
export function profileOutcome(home: string, base: ApplyOptions, homes: Homes, profiles: Profile[], packs: PackRecord[], approvals: Approval[], switches: SkillSwitch[]): ProfileOutcome {
  const installed = new Set(packs.filter((pack) => pack.origin === "installed").map((pack) => pack.id));
  const contents = new Map<string, string>();
  const names = new Map<string, string>();
  const skills = profiles.map((profile): ProfileOutcome["skills"][number] => {
    try {
      const present = writable(profile, packs);
      const { held, ambiguousSkills, excluded } = pluginContents(present.profile, present.packs);
      // Other profiles can publish the same parent without this profile's exclusions.
      const cache = excluded.size ? new Map<string, string>() : contents;
      for (const skill of held) names.set(path.resolve(skill.directory), skill.name);
      return { profile: profile.name, ambiguousSkills, skills: held.filter((skill) => installed.has(skill.packId)).map((skill) => {
        const files = cache.get(skill.directory) ?? skillFilesDigest(skill, excluded);
        cache.set(skill.directory, files);
        const shownTargets = linkedTargets(skill.directory, skillTextFile(skill), skill.symlinkTarget);
        return { packId: skill.packId, name: skill.name, files, shownAt: skill.directory, ...(shownTargets.length ? { shownTargets } : {}) };
      }), own: present.profile.members.flatMap(({ kind, packId, relativePath: at, memberName }) => {
        if (!((kind === "agent" || kind === "command") && at && packId.startsWith("installed:"))) return [];
        const shownAt = (kind === "agent" ? installedAgentPlace : installedCommandPlace)(homes, packId, at, base.allowRoots)?.file;
        const shownTargets = shownAt ? linkedTargets(shownAt, shownAt) : [];
        return [{ kind: kind === "agent" ? "subagent" as const : kind, packId, at, name: memberName ?? at, files: ownFileText(kind, home, homes, packId, at, base.allowRoots), ...(shownAt ? { shownAt } : {}), ...(shownTargets.length ? { shownTargets } : {}) }];
      }) };
    } catch (error) { return { profile: profile.name, skills: [], own: [], trouble: errorMessage(error) }; }
  });
  const options = { ...base, homes };
  const state = loadState(home);
  const mode: GrokDedupeMode = loadSettings(home).grokDedupeMode ?? "smart-omission";
  const [on, off] = [new Map<string, string>(), new Map<string, string>()];
  const next = settingsAfterSwitches(home, options, state, packs, switches, mode, on);
  // Both texts start from the same file, so what an agent wrote in it meanwhile is in neither list. Only a file one of them
  // edits is read: a settings place nothing would write may hold a folder.
  if (switches.length) settingsAfterSwitches(home, options, state, packs, [], mode, off);
  const switched = !switches.length ? [] : [...new Set([...on.keys(), ...off.keys()])].sort().flatMap((file) => {
    const [withThem, without] = [on, off].map((texts) => texts.get(file) ?? readIf(file));
    const [put, taken] = [linesOnlyIn(withThem, without), linesOnlyIn(without, withThem)];
    return put.length || taken.length ? [{ file, put, taken }] : [];
  });
  const omitted: ProfileOutcome["omitted"] = [];
  const standby: NonNullable<ProfileOutcome["standby"]> = [];
  // A profile whose skills could not be told stops the switch itself, with that reason.
  if (skills.some(({ trouble }) => trouble !== undefined)) return { skills, omitted, switched };
  const { bySlug, coveredAt } = buildApplyDedupePlan(home, homes, profiles, packs, approvals, new Map(), switches, mode, next, undefined, undefined, true);
  for (const profile of profiles) {
    const slug = pluginSlug(profile.name);
    const plan = bySlug.get(slug);
    if (!plan) continue;
    for (const [hook, agents] of plan.askHooks) for (const agent of agents) {
      const [shownAt, ...shownTargets] = coveredAt?.get(`${slug}\0${agent}\0standby\0${hook}`) ?? [];
      standby.push({ profile: profile.name, agent, hook, ...(shownAt ? { shownAt } : {}), ...(shownTargets.length ? { shownTargets } : {}) });
    }
    for (const [kind, found] of [["skill", plan.omitSkills], ["hook", plan.omitHooks], ["agent", plan.omitAgents]] as const) {
      for (const [key, agents] of found) for (const agent of agents) {
        const [shownAt, ...shownTargets] = coveredAt?.get(`${slug}\0${agent}\0${kind}\0${key}`) ?? [];
        omitted.push({ profile: profile.name, agent, kind, name: names.get(key) ?? key, ...(shownAt ? { shownAt } : {}), ...(shownTargets.length ? { shownTargets } : {}) });
      }
    }
  }
  const order = (item: ProfileOutcome["omitted"][number]) => JSON.stringify([item.profile, item.agent, item.kind, item.name]);
  return { skills, omitted: omitted.sort((a, b) => (order(a) < order(b) ? -1 : 1)), ...(standby.length ? { standby } : {}), switched };
}

export function checkProfileOwnership(home: string, options: ApplyOptions, profiles: Profile[], state = loadState(home)): void {
  const effectiveHomes = withoutBlockedHomes(options.homes);
  assertGrokSettingsProtected(options, [
    ...(effectiveHomes.pi && !effectiveHomes.inactiveAgents?.includes("pi") ? [path.join(effectiveHomes.pi, "settings.json")] : []),
    ...profileSettingsFiles(effectiveHomes).map(({ file }) => file),
  ]);
  if (!effectiveHomes.inactiveAgents?.includes("codex")) assertCodexCopiesOwned(options, state, bookKey(path.join(effectiveHomes.codex, "config.toml")), profiles);
}

export function assertGrokSettingsProtected(options: ApplyOptions, files: string[]): void {
  if (files.length === 0) return;
  const identity = (file: string): string => {
    let current = path.resolve(file);
    const rest: string[] = [];
    while (true) {
      try {
        const resolved = path.join(resolveLinks(current), ...rest);
        return process.platform === "win32" ? resolved.toLowerCase() : resolved;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        let existing: fs.Stats | undefined;
        try {
          existing = fs.lstatSync(current);
        } catch (linkError) {
          if ((linkError as NodeJS.ErrnoException).code !== "ENOENT") throw linkError;
        }
        if (existing?.isSymbolicLink()) throw new PackdeckError("Grok settings are protected; an agent settings link cannot be resolved", "REFUSED");
        if (existing || path.dirname(current) === current) throw error;
        rest.unshift(path.basename(current));
        current = path.dirname(current);
      }
    }
  };
  const stat = (file: string) => {
    try {
      return fs.statSync(file, { bigint: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
  };
  // Grok's own file cannot be looked at in a folder left out. A link that leads there fails to resolve, and a hard link
  // to it shows only as a second name.
  const leftOutGrok = leftOutAt(options.homes.grok);
  if (leftOutGrok) {
    for (const file of files) {
      identity(file);
      if ((stat(file)?.nlink ?? 1n) > 1n) throw new PackdeckError(`Grok settings are protected; ${file} has a second name on disk. ${couldNotOpen(leftOutGrok)}, so it cannot check that it is not Grok's settings file`, "REFUSED");
    }
    return;
  }
  try {
    const grokHome = fs.statSync(options.homes.grok, { throwIfNoEntry: false });
    if (grokHome && !grokHome.isDirectory()) {
      for (const file of files) identity(file);
      return;
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOTDIR") {
      for (const file of files) identity(file);
      return;
    }
    throw error;
  }
  const grokFile = path.join(options.homes.grok, "config.toml");
  const grok = identity(grokFile);
  const grokStat = stat(grokFile);
  if (files.some((file) => {
    if (identity(file) === grok) return true;
    const other = stat(file);
    if (!grokStat || !other) return false;
    if (grokStat.ino === 0n || other.ino === 0n) throw new PackdeckError("Cannot verify Grok settings file identity");
    return grokStat.dev === other.dev && grokStat.ino === other.ino;
  })) {
    throw new PackdeckError("Grok settings are protected; another agent uses the same settings file", "REFUSED");
  }
}

function settingsTransaction<T>(home: string, options: ApplyOptions, action: (writeOptions: ApplyOptions) => T): T {
  const journal = path.join(home, "state.json");
  const previousState = fs.existsSync(journal) ? fs.readFileSync(journal, "utf8") : null;
  const transaction: SettingsWrite[] = [];
  try {
    return action({ ...options, [writes]: transaction });
  } catch (error) {
    if (pluginWriteActive()) throw error;
    const failures: unknown[] = [];
    // Each file that stays as the switch wrote it, with the record of what it holds.
    const left = new Map<string, FileJournal | undefined>();
    // A command still running may write its agent's files during the rollback, so those files stay as they are.
    // Written places are resolved, so the command's home is compared as it resolves too.
    const busy = error instanceof CommandStillRunning ? placeKey(error.home) : null;
    for (const write of transaction.reverse()) {
      // An earlier write can only be undone from the text a later one replaced.
      if (left.has(write.file)) continue;
      if (busy && insideRoot(write.file, [busy])) {
        left.set(write.file, write.journal);
        continue;
      }
      try {
        const checkRollback = () => {
          if (placeIf(write.file, options.allowRoots) !== write.file) throw new PackdeckError(`${path.basename(write.file)} is no longer at ${path.dirname(write.file)}, so it was not put back`, "CONFLICT");
          write.confirm?.();
          const current = fs.existsSync(write.file) ? fs.readFileSync(write.file, "utf8") : null;
          if (current !== write.after) throw new PackdeckError(`${path.basename(write.file)} changed before rollback`, "CONFLICT");
        };
        if (write.before === null) {
          checkRollback();
          const prior = fs.lstatSync(write.file, { throwIfNoEntry: false });
          if (prior) {
            assertPlainWritableSettingsTarget(write.file, prior);
            fs.rmSync(write.file);
          }
        } else {
          checkRollback();
          atomicWriteSettings(write.file, write.before, {
            confirm: checkRollback,
            ...(write.after === null ? { restoreAccess: write.access } : { expectedAccess: write.access }),
          });
        }
      } catch (rollbackError) {
        failures.push(rollbackError);
        left.set(write.file, write.journal);
      }
    }
    // Restore takes back only the entries whose recorded value a file still holds. So a file put back gets its earlier
    // record back with it, whatever became of the others, and a file left as it is keeps the record of that text.
    const kept = [...left.values()].flatMap((book) => book ?? []);
    if (previousState === null && kept.length === 0) fs.rmSync(journal, { force: true });
    else {
      // A Codex plugin restore already removed, or found gone, stays no longer Packdeck's: a copy in Codex's cache
      // later is not one Packdeck installed.
      const now = loadState(home);
      const restored: StateFile = previousState === null ? { version: 1, files: {}, takeovers: [] } : JSON.parse(previousState);
      for (const [file, book] of Object.entries(restored.files)) {
        if (book.codexInstalls) book.codexInstalls = book.codexInstalls.filter((id) => now.files[file]?.codexInstalls?.includes(id));
        if (book.codexCopies) book.codexCopies = Object.fromEntries((book.codexInstalls ?? []).flatMap((id) => (now.files[file]?.codexCopies?.[id] ? [[id, now.files[file].codexCopies![id]]] : [])));
      }
      for (const book of kept) restored.files[book.path] = book;
      if (kept.length > 0) restored.agentHomes = now.agentHomes;
      if (left.size > 0) rememberCopies(restored, loadedBothWays(restored.installedCopies, now.installedCopies));
      saveState(home, restored);
    }
    const files = [...left.keys()].join(", ");
    if (failures.length) {
      throw new AggregateError([error, ...failures], `Agent settings could not be fully rolled back: ${[error, ...failures].map(errorMessage).join("; ")}. Still as this change wrote it: ${files}. Switch again or run Restore once Packdeck can open and change it`);
    }
    if (left.size) (error as Error).message += `; Packdeck did not roll back ${files}`;
    throw error;
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// Every writer already holds the resolved library, so a link at or above the configured home still switches. A library
// that no longer resolves to itself is refused here, never followed.
function plainLibrary(base: string): (place: string) => void {
  publicationHome(base, base).check();
  return plainUnder(base);
}

function ensurePlainDirectory(base: string, check: (place: string) => void, segments: readonly string[]): void {
  if (!fs.lstatSync(base, { throwIfNoEntry: false })) fs.mkdirSync(base, { recursive: true });
  let current = base;
  for (const segment of segments) {
    current = path.join(current, segment);
    check(current);
    if (fs.lstatSync(current, { throwIfNoEntry: false }) !== undefined) continue;
    try {
      fs.mkdirSync(current);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    check(current);
  }
}

function writePlainMarketplaceFile(base: string, check: (place: string) => void, segments: readonly string[], text: string): void {
  const parent = path.join(base, ...segments.slice(0, -1));
  const file = path.join(base, ...segments);
  const checkFolder = () => {
    check(parent);
  };
  const confirm = () => {
    check(file);
  };
  confirm();
  atomicWrite(file, text, confirm, checkFolder);
}

function assertPlainGeneratedMarketplace(base: string, profiles: readonly Profile[]): void {
  const check = plainLibrary(base);
  check(path.join(base, "generated", "marketplace", ".claude-plugin", "marketplace.json"));
  check(path.join(base, "generated", "marketplace", ".agents", "plugins", "marketplace.json"));
  check(path.join(base, "generated", "marketplace", "plugins"));
  for (const profile of profiles) {
    const slug = pluginSlug(profile.name);
    check(path.join(base, "generated", "marketplace", "plugins", slug));
    check(path.join(base, "generated", "marketplace", "plugins", `${slug}.next`));
  }
}

function writeMarketplace(home: string, profiles: Profile[], packs: PackRecord[]): void {
  const directory = path.join(home, "generated", "marketplace");
  const claudeDir = path.join(directory, ".claude-plugin");
  const codexDir = path.join(directory, ".agents", "plugins");
  const claudeManifest = path.join(claudeDir, "marketplace.json");
  const codexManifest = path.join(codexDir, "marketplace.json");
  const plugins = profiles.map((profile) => {
    const present = writable(profile, packs);
    return { name: pluginSlug(profile.name), description: describe(present.profile, present.packs) };
  });
  const claudeText = JSON.stringify(
    {
      name: "packdeck",
      owner: { name: "Packdeck" },
      plugins: plugins.map((item) => ({ name: item.name, source: `./plugins/${item.name}`, description: item.description })),
    },
    null,
    2,
  ) + "\n";
  const codexText = JSON.stringify(
    {
      name: "packdeck",
      interface: { displayName: "Packdeck" },
      plugins: plugins.map((item) => ({
        name: item.name,
        source: { source: "local", path: `./plugins/${item.name}` },
        policy: { installation: "AVAILABLE", authentication: "ON_INSTALL", products: ["CODEX"] },
        category: "Developer Tools",
      })),
    },
    null,
    2,
  ) + "\n";
  if (pluginWriteActive()) {
    ensurePluginDirectory(claudeDir);
    ensurePluginDirectory(codexDir);
    atomicWrite(claudeManifest, claudeText);
    atomicWrite(codexManifest, codexText);
    return;
  }
  const check = plainLibrary(home);
  const claudeDirSegments = ["generated", "marketplace", ".claude-plugin"] as const;
  const codexDirSegments = ["generated", "marketplace", ".agents", "plugins"] as const;
  const claudeManifestSegments = [...claudeDirSegments, "marketplace.json"] as const;
  const codexManifestSegments = [...codexDirSegments, "marketplace.json"] as const;
  ensurePlainDirectory(home, check, claudeDirSegments);
  ensurePlainDirectory(home, check, codexDirSegments);
  writePlainMarketplaceFile(home, check, claudeManifestSegments, claudeText);
  writePlainMarketplaceFile(home, check, codexManifestSegments, codexText);
}

// Codex's own hook and tool server files in a generated plugin, which its manifest names so Codex never reads
// hooks/hooks.json or .mcp.json, which hold the Claude Code forms.
const CODEX_HOOKS = "hooks/codex-hooks.json";
const CODEX_SERVERS = "codex-mcp.json";

// What a profile's plugin is written from. Every switch and Restore writes every profile, so an installed skill that is
// gone, or an added Agent's folder that cannot be used, is left out here and told to leaveOut instead of failing them all;
// turning a profile on is what refuses such a folder.
function writable(profile: Profile, packs: PackRecord[], leaveOut?: LeaveOut): { profile: Profile; packs: PackRecord[] } {
  const present = presentSkills(profile, packs, leaveOut);
  return profile.on ? present : { ...present, profile: availableMembers(present.profile, present.packs, true) };
}

const PROFILE_TEXT_FILE = /^(?:(?:commands|agents|command-skills)\/|(?:(?:claude|codex|antigravity|grok)-)?skills\/[^/]+\/SKILL\.md$)/;

// Case-insensitive so case-variant skill.md files on case-insensitive volumes cannot bypass front-matter gating.
function isSkillMdFile(relative: string): boolean {
  return path.posix.basename(relative.replaceAll("\\", "/")).toLowerCase() === "skill.md";
}

const SKILL_ROOT_FOLDERS = new Set(["skills", "claude-skills", "codex-skills", "antigravity-skills", "grok-skills"]);

function isNestedSkillPath(relative: string): boolean {
  const parts = relative.split("/");
  return parts.length >= 4 && SKILL_ROOT_FOLDERS.has(parts[0]) && isSkillMdFile(parts[parts.length - 1]);
}

export type GrokPluginOverrides = {
  hooksJson?: Buffer | null;
  omitFiles?: Set<string>;
  extraFiles?: Map<string, Buffer>;
};

// Keyed by a plugin's name, a slash and a profile member's id. Codex loads no plugin's subagents, and Packdeck gives
// Antigravity no profile's plugin, so neither is ever listed.
type SubagentReaders = Map<string, string[]>;

// When switches are unreadable, withoutSwitches also withholds skills missing from the published copy. Those
// omissions retain their original reason rather than becoming indistinguishable from identical copies.
type WriteDedupe = ProfilePluginDedupe & { previousOmissions?: Map<string, SkillOmission> };

type RestoreHelper = { folder: string; from: string; skill: SkillRecord };
type RestoreNestedSkill = { folder: string; from: string; file: string; skill: SkillRecord };
type NestedSkillRead =
  | { kind: "ok"; bytes: Buffer; mode: number; removed: string[] }
  | { kind: "malformed" }
  | { kind: "over-budget" }
  | { kind: "unread"; cause: unknown };

// Reads and front-matter-filters a nested SKILL.md at most once per resolved source path across a write, sharing its
// filtered Buffer and bounding aggregate buffered bytes across distinct nested files.
function readNestedSkillFile(
  source: string,
  budget: { remaining: number },
  cache: Map<string, NestedSkillRead>,
): NestedSkillRead {
  const key = path.resolve(source);
  const cached = cache.get(key);
  if (cached !== undefined) return cached;
  let loaded: PackFile;
  try {
    loaded = readPackFile(source, { remaining: budget.remaining })!;
  } catch (error) {
    if (error instanceof OverBudget) {
      const result: NestedSkillRead = { kind: "over-budget" };
      cache.set(key, result);
      return result;
    }
    if (error instanceof SourceUnread) {
      const result: NestedSkillRead = { kind: "unread", cause: error.cause };
      cache.set(key, result);
      return result;
    }
    throw error;
  }
  const gated = gateFrontMatter(loaded.bytes);
  if (!gated) {
    const result: NestedSkillRead = { kind: "malformed" };
    cache.set(key, result);
    return result;
  }
  budget.remaining = Math.max(0, budget.remaining - gated.bytes.length);
  const result: NestedSkillRead = { kind: "ok", bytes: gated.bytes, mode: loaded.mode, removed: gated.removed };
  cache.set(key, result);
  return result;
}

const NESTED_DECLARATIONS_NOTICE = "nested skill files do not carry hooks or tool servers";
const NESTED_MALFORMED_REASON = "its front matter is in a form Packdeck does not read, so it could declare hooks or tool servers Packdeck cannot see";
const NESTED_OVER_BUDGET_REASON = "reading it would exceed this plugin's remaining nested skill file check limit";
function unreadReason(failed: Map<string, unknown>, off = ""): string {
  const files = [...failed].map(([file, error]) => `${file} (${(error as NodeJS.ErrnoException).code ?? errorMessage(error)})`);
  return `${off}Packdeck could not read ${files.join(", ")}. The next skill or profile switch tries ${files.length === 1 ? "it" : "them"} again`;
}
function unreadSkillFilesWhat(skill: SkillRecord, count: number): string {
  return `${count === 1 ? "a file" : `${count} files`} of the skill ${skill.name}`;
}

export function publishedCommandName(subRel: string): string {
  return `${subRel.split("/").map((seg) => skillLinkName(seg.replace(/\.md$/i, ""))).join("/")}.md`;
}

// One folder serves every agent, and each reads its own manifest and the folders it knows: Claude Code reads
// .claude-plugin/plugin.json with commands/, agents/, hooks/hooks.json and .mcp.json; Codex reads
// .codex-plugin/plugin.json, whose skills list adds command-skills/, whose hooks entry names hooks/codex-hooks.json and
// whose mcpServers entry names codex-mcp.json; Antigravity reads plugin.json, agents/, hooks.json and mcp_config.json,
// and turns commands/ into skills when it installs the plugin. Returns notices for parts left out.
// A preview never stages or writes files. For an install check it compares the complete entries, helpers included,
// since any difference forgets a successful install. A dry map takes each file other than skill helpers
// by its place in the plugin instead, which is what a copy of this plugin may hold, and skillFolders, when given,
// receives the folder of each skill it would hold. unread, when given, receives the notice of each skill left out because
// it is gone or because another has its name, of each skill, file or folder of a skill, subagent or command left out
// because it could not be read, of each link skipped in a skill, of each pack manifest, config, command, subagent or
// linked command or subagent folder that could not be read or used, and of each of the person's own subagents and
// commands left out while it is switched off; in places, the place
// in the plugin of each unreadable file or folder of a skill it still holds; in helpers, by its place in the plugin, each
// readable plain helper file of a skill it still holds; in nestedSkills, each nested SKILL.md for Restore to inspect only
// when published; in modes, the permissions of each file it would write; and in switchedOff, by its place in the plugin,
// each file made from a switched-off subagent or command, with its name. Only previewDedupeApply gives modes, and only
// Restore gives nestedSkills and switchedOff.
// With keepUnchanged given, which only apply() and windowPlugin() give, a published plugin that already is what this write would make stays
// as it is, its record included. apply() runs for switches, yeses given or taken back and settings and profile edits.
// subagentsOut, when given, receives the agents that load each of the person's own subagents the plugin holds.
function writeProfilePlugin(home: string, profile: Profile, packs: PackRecord[], approvals: Approval[], inventory: Inventory = new Map(), preview?: Map<string, Buffer> | { unchangedManifest?: string }, kept?: Map<string, Buffer | string>, skillFolders?: Set<string>, destination: string | ReturnType<typeof publicationHome> = home, replacing?: { digest: string; node: string | null }, switches = loadSwitches(home), changedPlugins?: Set<string>, dedupe?: WriteDedupe, grokOverridesOut?: Map<string, GrokPluginOverrides>, homes?: Homes, allowRoots?: string[], unread?: { notices: string[]; places: string[]; switchedOff?: Map<string, string>; helpers?: Map<string, RestoreHelper>; nestedSkills?: Map<string, RestoreNestedSkill>; modes?: Map<string, number> }, keepUnchanged = false, subagentsOut?: SubagentReaders): string[] {
  const dry = preview instanceof Map ? preview : undefined;
  const notices: string[] = [];
  const leaveOut = (what: string, from: string | null, why: string, inRestore = true) => {
    const line = `${profile.name}: left out ${what}${from === null ? "" : ` from ${from}`}; ${why}`;
    notices.push(line);
    if (inRestore) unread?.notices.push(line);
  };
  // Read from every pack, also one that cannot be opened now, since a switch saved for its skill can reach another pack's.
  const given = givenHarnesses(packs, switches);
  ({ profile, packs } = writable(profile, packs, (what, pack, them, folder) =>
    leaveOut(what, pack.id, `Packdeck could not find or open ${them} in ${folder}. The first switch after Packdeck finds ${them} there again adds ${them} back`)));
  const name = pluginSlug(profile.name);
  const { base: targetRoot, configured: output, check: checkOutput } = typeof destination === "string"
    ? publicationHome(destination, destination) : destination;
  const directory = path.join(output, "generated", "marketplace", "plugins", name);
  const targetDirectory = path.join(targetRoot, "generated", "marketplace", "plugins", name);
  // The plugin is built beside the one agents load and put in its place only once whole, so a failure on the way
  // leaves the earlier plugin as it was.
  let staging = `${targetDirectory}.next`;
  // A set never clears an earlier write's folder at that name: its recovery compares the whole generated folder.
  let stagingMade = false;
  const plainCheck = preview || pluginWriteActive() ? null : plainUnder(targetRoot);
  const checkPlainDirectory = () => {
    plainCheck?.(targetDirectory);
  };
  const checkPlainStaging = () => {
    plainCheck?.(staging);
  };
  // What the writer wrote, for Packdeck's record of what it published: each file's digest and length, every folder those
  // files and the skills folder sit in, and each file as the handle its create returned shows it, so a later Restore
  // changes or removes only the very files Packdeck created; see restorePlugin.
  const staged: Staged = { files: new Map(), dirs: new Set(["skills"]) };
  const madeFiles = new Map<string, Made>();
  // The staging folder, held open from just after it is made until its record is kept, so the folder the record names
  // is the one published.
  let held: number | null = null;
  const createFile = (relative: string, place: string, mode: number): number => {
    const fd = fs.openSync(place, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW ?? 0), mode);
    madeFiles.set(relative, madeOf(fs.fstatSync(fd, { bigint: true })));
    return fd;
  };
  try {
    if (!preview) {
      checkOutput();
      if (plainCheck === null) ensurePluginDirectory(path.dirname(targetDirectory));
      else {
        checkPlainDirectory();
        ensurePlainDirectory(targetRoot, plainCheck, ["generated", "marketplace", "plugins"]);
        checkPlainStaging();
        removeTree(staging, true);
      }
    }
    const entries: PluginEntry[] = [];
    const write = (relative: string, bytes: Buffer | string, mode = 0o644) => {
      // What restore holds a replacement to: the manifests, which say where an agent is sent, and the commands, subagents
      // and skills, which a restore keeps with the references in them, by their text; any other file by its digest.
      if (MANIFESTS.includes(relative) || PROFILE_TEXT_FILE.test(relative)) kept?.set(relative, Buffer.from(bytes));
      else kept?.set(relative, digest(bytes));
      const buffer = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
      if (dry) {
        dry.set(relative, buffer);
        unread?.modes?.set(relative, mode);
      }
      else entries.push({ name: relative, bytes: buffer, mode });
    };
    const captured = { bytes: 0 };
    const put = (entry: PluginEntry) => {
      if ("from" in entry && entry.unread.has(entry.from)) return;
      checkPlainStaging();
      const target = path.join(staging, ...entry.name.split("/"));
      fs.mkdirSync(path.dirname(target), { recursive: true });
      if ("from" in entry) {
        // The record holds the file's true digest and length; the copy audit's own limit only shapes what is kept.
        const exact = { sum: "", len: 0 };
        try {
          const sum = copyDigest(entry.from, target, captured, undefined, exact, () => createFile(entry.name, target, 0o666));
          kept?.set(entry.name, sum);
        } catch (error) {
          if (!(error instanceof SourceUnread)) throw error;
          entry.unread.set(entry.from, error);
          // A read can fail part way, and Restore refuses a plugin that holds a file or folder its record does not list.
          checkPlainStaging();
          fs.rmSync(target, { force: true });
          for (let dir = path.posix.dirname(entry.name); dir !== "." && !staged.dirs.has(dir); dir = path.posix.dirname(dir)) fs.rmdirSync(path.join(staging, dir));
          return;
        }
        recordStaged(staged, entry.name, exact);
        return;
      }
      const openMode = entry.mode === null ? 0o666 : (entry.mode & 0o777) | 0o200;
      const fd = createFile(entry.name, target, openMode);
      try {
        writeAll(fd, entry.bytes);
        if (entry.mode !== null) fs.fchmodSync(fd, entry.mode);
      } finally {
        fs.closeSync(fd);
      }
      recordStaged(staged, entry.name, { sum: digest(entry.bytes), len: entry.bytes.length });
    };
    const taken = { command: new Map<string, string>(), agent: new Map<string, string>(), commandSkill: new Map<string, string>(), server: new Map<string, string>() };
    // Maps keep source-given event and server names as plain keys, never an object's inherited ones.
    const hooks = new Map<string, unknown[]>();
    const grokHooks = new Map<string, unknown[]>();
    const codexHooks = new Map<string, unknown[]>();
    const servers = new Map<string, unknown>();
    const codexServers = new Map<string, unknown>();
    const antigravityHooks = new Map<string, unknown>();
    const antigravityServers = new Map<string, unknown>();
    let grokHookDiffers = false;
    const grokOmitFiles = new Set<string>();
    const grokExtraFiles = new Map<string, Buffer>();
    // What each command, subagent or skill file gets back of the hooks and tool servers its front matter declares,
    // by the file's full path.
    const inText = new Map<string, { hooks: Map<string, unknown[]>; servers: Map<string, unknown> }>();
    const written: { id: string; hash: string }[] = [];
    const writtenCommands: { id: string; file: string; sha256: string; skillFile?: string; skillSha256?: string }[] = [];
    // Each part file to write, with the bytes read and hashed in this pass, never a later read of the pack. A file
    // several parts bring is written once, executable when any of them starts it directly.
    const partFiles = new Map<string, { bytes: Buffer; executable: boolean }>();
    const walked = new WeakSet<Map<string, Buffer>>();
    const addGroup = (into: Map<string, unknown[]>, event: string, group: unknown) => {
      const list = into.get(event);
      if (list) list.push(group);
      else into.set(event, [group]);
    };
    const group = (written: { entry: Record<string, unknown>; matcher?: string }) => ({ ...(written.matcher !== undefined ? { matcher: written.matcher } : {}), hooks: [written.entry] });
    // Whole packs contribute all their approved hooks, tool servers, commands and subagents. Individual
    // kind: "hook" and kind: "agent" members contribute only the selected hook (if hash-approved) or agent.
    const wholePackIds = new Set(
      profile.members
        .filter((member) => member.skillName === undefined && (member.kind === undefined || member.kind === "skill"))
        .map((member) => member.packId),
    );
    const selectedHookIds = new Set(
      profile.members.filter((member) => member.kind === "hook" && member.memberId).map((member) => member.memberId!),
    );
    const selectedMcpIds = new Set(
      profile.members.filter((member) => member.kind === "mcp" && member.memberId).map((member) => member.memberId!),
    );
    const selectedAgentMembers = profile.members.filter((member) => member.kind === "agent");
    const selectedCommandMembers = profile.members.filter((member) => member.kind === "command");
    const candidatePackIds = [
      ...new Set([
        ...wholePackIds,
        ...profile.members
          .filter((member) => (member.kind === "hook" || member.kind === "agent" || member.kind === "mcp" || member.kind === "command") && !member.packId.startsWith("installed:"))
          .map((member) => member.packId),
      ]),
    ];
    const partSources = candidatePackIds
      .map((packId) => {
        const pack = packs.find((item) => item.id === packId);
        if (!pack && profile.on) throw new PackdeckError(`unknown pack ${packId}`, "NOT_FOUND");
        return pack;
      })
      .filter((pack): pack is PackRecord => Boolean(pack))
      .map((pack) => {
        const filesRoot = packFilesRoot(home, pack.id);
        return { pack, filesRoot, isWhole: wholePackIds.has(pack.id), roots: packParts(filesRoot, pack, inventory, { allowPackageRunners: packageRunnersAllowed(home) }) };
      });
    const whole = partSources.filter((entry) => entry.isWhole);
    for (const { pack, roots } of partSources) {
      if (roots.unsearched.length === 0) continue;
      const line = `${profile.name}: a plugin or part in ${pack.id} may be left out; Packdeck ${unsearchedFolders(roots.unsearched)}`;
      notices.push(line);
      unread?.notices.push(line);
    }
    // A skill or part picked alone brings its pack's mod no more than the whole pack does.
    for (const pack of packs) {
      if (!profile.members.some((member) => member.packId === pack.id)) continue;
      for (const mod of modsBesideParts(packFilesRoot(home, pack.id), pack, inventory)) {
        const { what, why } = modLeftOut(mod);
        leaveOut(what, pack.id, why, false);
      }
    }
    for (const { pack, isWhole, roots } of partSources) {
      for (const parts of roots) {
        for (const part of [...parts.hooks, ...parts.servers]) {
          if (!isWhole) {
            const picked = (part.kind === "hook" && selectedHookIds.has(part.id)) || (part.kind === "server" && selectedMcpIds.has(part.id));
            if (!picked) continue;
            if (part.kind === "server" && part.inText) {
              notices.push(`${profile.name}: left out the embedded ${part.label} from ${pack.id}; ${part.refused ?? "front-matter tool servers are refused and never started by Packdeck"}`);
              continue;
            }
            if (!approvedNow(approvals, part)) {
              notices.push(`${profile.name}: left out the ${part.label} from ${pack.id}; approve its current hash before it can run`);
              continue;
            }
          }
          if (!approvedNow(approvals, part)) continue;
          if (part.kind === "server" && !part.inText) {
            const holder = taken.server.get(part.key.toLowerCase());
            if (holder !== undefined) {
              notices.push(`${profile.name}: left out the tool server ${part.key} from ${pack.id}; ${holder} already has that name`);
              continue;
            }
            taken.server.set(part.key.toLowerCase(), pack.id);
          }
          // Parts from one root share their files, so each set of them is walked once and later parts only mark what
          // they start directly.
          if (!walked.has(part.support)) {
            walked.add(part.support);
            for (const [file, bytes] of part.support) {
              const key = `parts/${part.alias}/${file}`;
              if (!partFiles.has(key)) partFiles.set(key, { bytes, executable: false });
            }
          }
          for (const file of part.entryPoints) partFiles.get(`parts/${part.alias}/${file}`)!.executable = true;
          written.push({ id: part.id, hash: part.hash });
          const forAgent = (target: HookTarget, into: (entry: { entry: Record<string, unknown>; matcher?: string }) => void, asks = false): boolean => {
            const result = targetEntry(part, target, asks);
            if ("reason" in result) {
              const name = target === "claude" ? "Claude Code" : target === "grok" ? GROK_NAME : target === "codex" ? "Codex" : "Antigravity";
              if (!part.inText || target === "claude") notices.push(`${name}: left out the ${part.label} from ${pack.id}; ${result.reason}`);
              return false;
            }
            into(result);
            return true;
          };
          if (part.inText) {
            const file = path.resolve(parts.root, part.config);
            const held = inText.get(file) ?? { hooks: new Map(), servers: new Map() };
            inText.set(file, held);
            forAgent("claude", (result) => (part.kind === "server" ? held.servers.set(part.key, result.entry) : addGroup(held.hooks, part.event!, group(result))));
            continue;
          }
          if (part.kind === "server") {
            forAgent("claude", (result) => servers.set(part.key, result.entry));
            forAgent("codex", (result) => codexServers.set(part.key, result.entry));
            forAgent("antigravity", (result) => antigravityServers.set(part.key, result.entry));
            continue;
          }
          const omittedHooks = dedupe?.omitHooks.get(part.id);
          const wantClaudeHook = !omittedHooks?.has("claude");
          const wantGrokHook = !omittedHooks?.has("grok");
          const asking = dedupe?.askHooks.get(part.id);
          const claudeAsks = asking?.has("claude") ?? false, grokAsks = asking?.has("grok") ?? false;
          const wroteClaude = wantClaudeHook && forAgent("claude", (result) => addGroup(hooks, part.event!, group(result)), claudeAsks);
          const wroteGrok = wantGrokHook && forAgent("grok", (result) => addGroup(grokHooks, part.event!, group(result)), grokAsks);
          if (wroteClaude !== wroteGrok || (wroteClaude && claudeAsks !== grokAsks)) grokHookDiffers = true;
          if (!omittedHooks?.has("codex")) forAgent("codex", (result) => addGroup(codexHooks, part.event!, group(result)), asking?.has("codex"));
          if (!omittedHooks?.has("antigravity")) forAgent("antigravity", (result) => {
            const grouped = antigravityHookGrouped(part.event);
            antigravityHooks.set(part.id, { [part.event!]: grouped ? [group(result)] : [result.entry] });
          });
        }
      }
    }
    for (const [file, { bytes, executable }] of partFiles) write(file, bytes, executable ? 0o755 : 0o644);
    // A command, subagent or skill file is written without the hooks and tool servers its front matter declares, and
    // with each of them that has a current yes put back in the same file; a file Packdeck cannot read that way is left
    // out whole, since it could declare parts Packdeck cannot see.
    // Antigravity skips a whole subagent whose front matter names a tool server declared elsewhere, and Claude Code
    // ignores the tool servers a plugin's subagent names, so a subagent is written without those names.
    const textFor = (text: TextFile | null, root: string | null, bytes: Buffer, what: string, from: string, keepReferences = true, off = ""): Buffer | null => {
      const checked = text ?? (() => {
        const gated = gateFrontMatter(bytes);
        if (gated && gated.removed.length > 0) notices.push(`${profile.name}: left out the ${gated.removed.join(" and ")} that ${what} from ${from} declares in its front matter; they come only with the whole pack`);
        return gated && { written: gated.bytes, embedded: gated.removed, unreadable: [], references: [], serverList: false, file: "" };
      })();
      if (!checked?.written) {
        leaveOut(what, from, `${off}its front matter is in a form Packdeck does not read, so it could declare hooks or tool servers Packdeck cannot see`, off !== "");
        return null;
      }
      if (checked.unreadable.length > 0) notices.push(`${profile.name}: left out the ${checked.unreadable.join(" and ")} that ${what} from ${from} declares in its front matter, in a form Packdeck does not read`);
      const held = text && root ? inText.get(path.resolve(root, text.file)) : undefined;
      const declarations: Record<string, unknown> = {};
      if (held && held.hooks.size > 0) declarations.hooks = Object.fromEntries(held.hooks);
      const references = keepReferences ? checked.references : [];
      if (!keepReferences && checked.references.length > 0) notices.push(`${profile.name}: left out the tool server names ${what} from ${from} lists in its front matter; Claude Code ignores a plugin subagent's tool servers and Antigravity skips a subagent that names one`);
      if (checked.serverList && (references.length > 0 || (held && held.servers.size > 0))) {
        declarations.mcpServers = [...references, ...[...(held?.servers ?? new Map<string, unknown>())].map(([key, entry]) => ({ [key]: entry }))];
      } else if (held && held.servers.size > 0) declarations.mcpServers = Object.fromEntries(held.servers);
      const result = declareIn(checked.written, declarations);
      if (!result) {
        notices.push(`${profile.name}: left out the hooks and tool servers ${what} from ${from} declares; Packdeck could not write them back so it reads them the same way`);
        return checked.written;
      }
      return result;
    };
    // Every skill or profile switch and Restore works through every profile, so refusing a file that cannot be read would
    // block them all.
    const leaveOutUnread = (what: string, from: string, failed: Map<string, unknown>, off = "") => {
      leaveOut(what, from, unreadReason(failed, off));
    };
    // Each skill's files that could not be read, by full path. A real write finds unread nested SKILL.md files while
    // filtering them, and other helper read failures once it compares or copies the files.
    const unreadFiles: { skill: SkillRecord; failed: Map<string, unknown>; closed: Map<string, unknown> }[] = [];
    const leaveOutUnreadFiles = () => {
      for (const { skill, failed, closed } of unreadFiles) {
        if (failed.size > 0) leaveOutUnread(unreadSkillFilesWhat(skill, failed.size), skill.packId, failed);
        if (closed.size > 0) leaveOutUnread(`${closed.has(skill.directory) ? "the files beside SKILL.md" : closed.size === 1 ? "a folder" : `${closed.size} folders`} of the skill ${skill.name}`, skill.packId, closed);
      }
    };
    // Each skill file is matched to its pack's reading of it, by full path.
    const skillTexts = new Map<string, { text: TextFile; root: string }>();
    for (const { roots } of whole) for (const parts of roots) for (const text of parts.skills) skillTexts.set(path.resolve(parts.root, text.file), { text, root: parts.root });
    // A later scan cannot recover which source lost a name, or whether an unreadable file has since been repaired.
    // An identical copy covered by dedupe still counts toward coverage, but an agent excluded by a switch does not.
    const omissions = new Map<string, SkillOmission>();
    const omit = (skill: SkillRecord, missing: readonly HarnessId[], reason: SkillOmission["reason"]) => {
      const { packId, name, directory } = skill;
      const prior = omissions.get(directory);
      omissions.set(directory, { packId, name, directory, eligible: prior?.eligible ?? given(skill),
        missing: prior ? [...new Set([...prior.missing, ...missing])] : missing, reason });
    };
    // A profile can list one pack twice; each skill folder is written once, since every file in the plugin is created afresh.
    const listed = new Set<string>();
    const { held: selected, ambiguousSkills, excluded } = pluginContents(profile, packs);
    for (const { name, packId, folders } of ambiguousSkills) {
      leaveOut(`the skill ${name}`, packId, `the copies in ${folders.join(" and ")} differ. The profile keeps the skill by name`);
    }
    const skills = selected.flatMap<{ skill: SkillRecord; harnesses: readonly (typeof COPY_HARNESSES)[number][]; text: Buffer }>((skill) => {
      const key = path.resolve(skill.directory);
      if (listed.has(key)) return [];
      listed.add(key);
      const baseHarnesses = given(skill);
      const omitted = dedupe?.omitSkills.get(key);
      const prior = dedupe?.previousOmissions?.get(skill.directory);
      if (prior && prior.packId === skill.packId && prior.name === skill.name) omissions.set(skill.directory, prior);
      const harnesses = omitted?.size ? baseHarnesses.filter((harness) => !omitted.has(harness)) : baseHarnesses;
      if (harnesses.length === 0) return [];
      const file = skillTextFile(skill);
      let bytes: Buffer;
      try {
        bytes = readSkillText(skill);
      } catch (error) {
        // The last published copy is not kept either: it could hold a hook or tool server whose yes was taken back since.
        omit(skill, harnesses, "unreadable");
        leaveOutUnread(`the skill ${skill.name}`, skill.packId, new Map([[file, error]]));
        return [];
      }
      const known = skillTexts.get(path.resolve(file));
      const text = textFor(known?.text ?? null, known?.root ?? null, bytes, `the skill ${skill.name}`, skill.packId);
      if (!text) omit(skill, harnesses, "front-matter");
      return text ? [{ skill, harnesses, text }] : [];
    });
    // Agent installers and skill discovery can skip junctions, even when the source directory is readable.
    const scoped = new Set<Target | "grok">();
    const scopedSkillRoot = (harness: Target | "grok") => {
      scoped.add(harness);
      return `${harness}-skills`;
    };
    const skillNames = new Map(COPY_HARNESSES.map((harness) => [harness, new Map<string, SkillRecord>()]));
    const nestedBudget = { remaining: SOURCE_LIMITS.bytes };
    const nestedCache = new Map<string, NestedSkillRead>();
    for (const { skill, text, harnesses: offered } of skills) {
      // A profile gives an agent one skill of a name, the first it holds. Adding refuses a second, but one that appears
      // in a folder the profile holds whole is first met here, and every switch writes every profile, so throwing would
      // block them all.
      const name = skillNameKey(skill.name);
      const holders = new Map<SkillRecord, HarnessId[]>();
      const harnesses = offered.filter((harness) => {
        const holder = skillNames.get(harness)!.get(name);
        if (holder) holders.set(holder, [...(holders.get(holder) ?? []), harness]);
        else skillNames.get(harness)!.set(name, skill);
        return !holder;
      });
      if (holders.size) omit(skill, [...holders.values()].flat(), "same-name");
      for (const [holder, without] of holders) {
        let from = skillPlace(skill, holder);
        if (without.length < COPY_HARNESSES.length) {
          // Restore gives the homes with agents this computer lacks among them. It must not stop at a closed agent folder
          // for the sake of these words.
          const here = homes && whileShowing(() => withPresentAgents(homes));
          const agents = HARNESSES.filter((spec) => without.includes(spec.id) && (!here || active(here, spec))).map((spec) => spec.display);
          if (agents.length === 0) continue;
          from += ` for ${agents.join(", ").replace(/, ([^,]+)$/, " and $1")}`;
        }
        leaveOut(`the skill ${skill.name}`, from, `the skill ${holder.name} from ${skillPlace(holder, skill)} already has that name. To load both, rename one of them`);
      }
      if (harnesses.length === 0) continue;
      // All agents can scan the conventional skills/ folder. A scoped copy must live outside it.
      const roots = harnesses.length === COPY_HARNESSES.length ? ["skills"] : harnesses.map(scopedSkillRoot);
      const links: string[] = [];
      const closed = new Map<string, unknown>();
      const files = dry && !unread ? [] : listSkillFiles(skill.directory, links, (folder, error) => closed.set(folder, error), excluded);
      // The list passes over links, and a SKILL.md can be one. Its text was read above, through the link, and is what is written.
      if (!files.includes("SKILL.md")) files.push("SKILL.md");
      const leftOut = links.filter((link) => link !== "SKILL.md").sort();
      if (leftOut.length > 0) leaveOut(`${leftOut.join(", ")} of the skill ${skill.name}`, skill.packId, `${leftOut.length === 1 ? "it is a link" : "they are links"}, and in a skill's folder Packdeck follows no link but SKILL.md`);
      const failed = new Map<string, unknown>();
      unreadFiles.push({ skill, failed, closed });
      // Nested SKILL.md files are filtered like top-level skill files and never receive approved hooks here: when the
      // profile holds the whole pack, the nested skill gets its own top-level folder subject to its own switches, dedupe
      // and name claims. Restore defers reading nested SKILL.md files until it knows which ones exist on disk.
      const nestedFiles = new Map<string, { bytes: Buffer; mode: number }>();
      const deferredNested: string[] = [];
      const omittedNested = new Set<string>();
      const readableHelpers: string[] = [];
      for (const file of files) {
        if (file === "SKILL.md") continue;
        const source = path.join(skill.directory, file);
        if (isSkillMdFile(file)) {
          if (dry && unread?.nestedSkills) {
            deferredNested.push(file);
            continue;
          }
          const read = readNestedSkillFile(source, nestedBudget, nestedCache);
          if (read.kind === "over-budget") {
            omittedNested.add(file);
            leaveOut(`${file} of the skill ${skill.name}`, skill.packId, NESTED_OVER_BUDGET_REASON);
          } else if (read.kind === "unread") {
            omittedNested.add(file);
            failed.set(source, read.cause);
          } else if (read.kind === "malformed") {
            omittedNested.add(file);
            leaveOut(`${file} of the skill ${skill.name}`, skill.packId, NESTED_MALFORMED_REASON);
          } else {
            if (read.removed.length > 0) {
              notices.push(`${profile.name}: left out the ${read.removed.join(" and ")} that ${file} of the skill ${skill.name} from ${skill.packId} declares in its front matter; ${NESTED_DECLARATIONS_NOTICE}`);
            }
            nestedFiles.set(file, { bytes: read.bytes, mode: read.mode });
          }
          continue;
        }
        if (dry) {
          try {
            fs.closeSync(fs.openSync(source, OPEN_PLAIN));
            readableHelpers.push(file);
          } catch (error) {
            failed.set(source, error);
          }
        }
      }
      for (const root of roots) {
        const folder = `${root}/${skillLinkName(skill.name)}`;
        if (dry) {
          dry.set(`${folder}/SKILL.md`, text);
          unread?.modes?.set(`${folder}/SKILL.md`, 0o666 & ~process.umask());
          if (unread?.nestedSkills) {
            for (const file of deferredNested) {
              const rel = file.split(path.sep).join("/");
              unread.nestedSkills.set(`${folder}/${rel}`, { folder, from: path.join(skill.directory, file), file: rel, skill });
            }
          } else if (unread?.helpers) {
            // Home and a skill's panel compare what the agent would load, not the unfiltered declarations in the pack.
            for (const [file, nested] of nestedFiles) {
              const at = `${folder}/${file.split(path.sep).join("/")}`;
              dry.set(at, nested.bytes);
              unread.modes?.set(at, nested.mode);
            }
          }
          skillFolders?.add(folder);
          if (unread?.helpers) {
            for (const file of readableHelpers) {
              const relativeName = `${folder}/${file.split(path.sep).join("/")}`;
              unread.helpers.set(relativeName, { folder, from: path.join(skill.directory, file), skill });
            }
          }
          continue;
        }
        kept?.set(`${folder}/SKILL.md`, text);
        // Filtered nested SKILL.md files carry no kept references, so a digest suffices for source verification.
        for (const [file, nested] of nestedFiles) {
          kept?.set(`${folder}/${file.split(path.sep).join("/")}`, digest(nested.bytes));
        }
        for (const file of files) {
          if (omittedNested.has(file)) continue;
          const relativeName = `${folder}/${file.split(path.sep).join("/")}`;
          if (file === "SKILL.md") {
            entries.push({ name: relativeName, bytes: text, mode: null });
          } else {
            const nested = nestedFiles.get(file);
            entries.push(nested !== undefined ? { name: relativeName, bytes: nested.bytes, mode: nested.mode } : { name: relativeName, from: path.join(skill.directory, file), unread: failed });
          }
        }
      }
      for (const source of [...failed.keys(), ...closed.keys()]) {
        const place = path.relative(skill.directory, source).split(path.sep).join("/");
        for (const root of roots) unread?.places.push(path.posix.join(root, skillLinkName(skill.name), place));
      }
      for (const file of omittedNested) {
        if (failed.has(path.join(skill.directory, file))) continue;
        const place = file.split(path.sep).join("/");
        for (const root of roots) unread?.places.push(path.posix.join(root, skillLinkName(skill.name), place));
      }
    }
    let sharedCommandSkills = false;
    const claudeKeptAgents: string[] = [];
    let claudeOmittedAnyAgent = false;
    const antigravityKeptAgents: string[] = [];
    let antigravityOmittedAnyAgent = false;
    // The picked commands and subagents found in their packs, readable or not.
    const met = new Set<ProfileMember>();
    const picks = (members: ProfileMember[], matches: (member: ProfileMember) => boolean): boolean => {
      const picked = members.filter(matches);
      for (const member of picked) met.add(member);
      return picked.length > 0;
    };
    for (const { pack, filesRoot, isWhole, roots } of partSources) {
      for (const parts of roots) {
        const rootRel = path.relative(filesRoot, parts.root).split(path.sep).join("/") || ".";
        const claim = (kind: keyof typeof taken, key: string, what: string): boolean => {
          const holder = taken[kind].get(key.toLowerCase());
          if (holder !== undefined) {
            notices.push(`${profile.name}: left out ${what} from ${pack.id}; ${holder} already has that name`);
            return false;
          }
          taken[kind].set(key.toLowerCase(), pack.id);
          return true;
        };
        const commandSelected = (part: { name: string; file: string }) => isWhole || picks(
          selectedCommandMembers,
          (member) =>
            member.packId === pack.id &&
            (member.memberId
              ? member.memberId === libraryCommandId(pack.id, rootRel, part.file)
              : member.memberName?.toLowerCase() === part.name.replace(/\.md$/i, "").toLowerCase()),
        );
        const agentSelected = (part: { name: string }, agentName: string) => isWhole || picks(
          selectedAgentMembers,
          (member) =>
            member.packId === pack.id &&
            (member.memberId === `library:${pack.id}:agent:${part.name}` ||
              member.memberId === part.name ||
              member.memberName?.toLowerCase() === agentName.toLowerCase()),
        );
        for (const part of parts.unread) {
          const selected = part.kind === "command" ? commandSelected(part) : agentSelected(part, part.name.replace(/\.md$/i, ""));
          if (selected) leaveOutUnread(`the ${part.kind === "command" ? "command" : "subagent"} ${part.name}`, pack.id, new Map([[path.join(parts.root, part.file), part.error]]));
        }
        for (const found of parts.commands) {
          if (!commandSelected(found)) continue;
          const cmdId = libraryCommandId(pack.id, rootRel, found.file);
          const bytes = textFor(found, parts.root, found.bytes, `the command ${found.name}`, pack.id);
          if (!bytes) continue;
          const published = claim("command", found.name, `the command ${found.name}`);
          let cmdRec: { id: string; file: string; sha256: string; skillFile?: string; skillSha256?: string } | null = null;
          if (published) {
            const fileRel = `commands/${found.name}`;
            write(fileRel, bytes);
            cmdRec = { id: cmdId, file: fileRel, sha256: digest(bytes) };
            writtenCommands.push(cmdRec);
          }
          // Codex reads no hooks or tool servers from a skill's front matter, so its command skill has none.
          const offered = commandSkill({ ...found, bytes: found.written! });
          // Codex 26.1201 turns a plugin command that no skill covers into a skill named source-command-<name>, while
          // agy 1.5.25 installs no such command; a command that lost its name to another pack is in neither, as claim says.
          if (!offered && published) {
            notices.push(`Antigravity: left out the command ${found.name} from ${pack.id}; its name cannot be a skill name`);
            notices.push(`Codex: Packdeck wrote no skill for the command ${found.name} from ${pack.id}, as its name cannot be a skill name; Codex may offer it as a skill it makes itself`);
          }
          if (!offered) continue;
          const codexShadow = skillNames.get("codex")!.has(offered.name);
          const agyShadow = skillNames.get("antigravity")!.has(offered.name);
          if (codexShadow || agyShadow) {
            const who = codexShadow && agyShadow ? "Codex and Antigravity" : codexShadow ? "Codex" : "Antigravity";
            notices.push(`${who}: left out the command ${found.name} from ${pack.id}; a skill in ${profile.name} has the name ${offered.name}`);
          }
          if (codexShadow && agyShadow || !claim("commandSkill", offered.name, `the command skill ${offered.name}`)) continue;
          const root = codexShadow ? scopedSkillRoot("antigravity") : agyShadow ? scopedSkillRoot("codex") : "command-skills";
          if (root === "command-skills") sharedCommandSkills = true;
          const skillRel = `${root}/${offered.name}/SKILL.md`;
          write(skillRel, offered.text);
          if (cmdRec) { cmdRec.skillFile = skillRel; cmdRec.skillSha256 = digest(offered.text); }
        }
        for (const part of parts.agents) {
          const agentName = frontmatter(part.bytes.toString("utf8"), "name") ?? part.name.replace(/\.md$/i, "");
          if (!agentSelected(part, agentName)) continue;
          const bytes = textFor(part, parts.root, part.bytes, `the subagent ${part.name}`, pack.id, false);
          if (!bytes || !claim("agent", part.name, `the subagent ${part.name}`)) continue;
          const rendered = toolsAsList(bytes);
          const omitted = dedupe?.omitAgents.get(part.name);
          const forClaude = !omitted?.has("claude");
          const forAntigravity = !omitted?.has("antigravity");
          const forGrok = !omitted?.has("grok");
          if (forClaude || forAntigravity) {
            write(`agents/${part.name}`, rendered);
            if (forClaude) claudeKeptAgents.push(`./agents/${part.name}`);
            else claudeOmittedAnyAgent = true;
            if (forAntigravity) antigravityKeptAgents.push(`./agents/${part.name}`);
            else antigravityOmittedAnyAgent = true;
            if (!forGrok) grokOmitFiles.add(`agents/${part.name}`);
          } else if (forGrok) {
            grokExtraFiles.set(`agents/${part.name}`, rendered);
          }
        }
      }
      if (isWhole) {
        for (const found of roots.unreadConfigs) leaveOutUnread(lostWith(found), pack.id, new Map([[path.join(filesRoot, found.place), found.error]]));
        continue;
      }
      const ids = new Set(roots.flatMap((parts) => [...parts.hooks, ...parts.servers].map((part) => part.id)));
      for (const member of profile.members) {
        const kind = member.kind === "mcp" ? "server" : member.kind;
        if (member.packId !== pack.id || !kind || kind === "skill" || met.has(member) || (member.memberId && ids.has(member.memberId))) continue;
        const failed = new Map([
          ...roots.unreadConfigs.filter((found) => unreadMayHold(found, kind, pack.id, member.memberId)).map((found) => [path.join(filesRoot, found.place), found.error] as const),
          ...roots.flatMap((parts) => parts.unread.filter((part) => unreadMayBe(part, member)).map((part) => [path.join(parts.root, part.file), part.error] as const)),
        ]);
        // A hook's name already says that it is one.
        const what = kind === "hook" && member.memberName ? member.memberName : `${PART_WORDS[kind]} ${member.memberName ?? member.memberId}`;
        if (failed.size > 0) leaveOutUnread(`the ${what}`, pack.id, failed);
      }
    }
    // Only Restore collects switchedOff and tries to put the file back next. A rollback collects notices too, but
    // leaves the file switched off.
    const switchedOff = (own: { movedSha256?: string }) => own.movedSha256 !== undefined ? `it ${unread?.switchedOff ? "was" : "is"} switched off, and ` : "";
    for (const member of selectedAgentMembers) {
      if (!member.packId.startsWith("installed:") || !member.relativePath) continue;
      const what = `the subagent ${member.memberName ?? member.relativePath}`;
      const resolved: ReturnType<typeof profileOwnFile> = homes ? profileOwnFile("agent", home, homes, member.packId, member.relativePath, allowRoots) : { why: PATH_REFUSED.agent };
      if ("unread" in resolved) {
        leaveOutUnread(what, member.packId, resolved.unread, resolved.off);
        continue;
      }
      if ("why" in resolved) {
        leaveOut(what, null, resolved.why, resolved.maybeOff === true);
        continue;
      }
      const off = switchedOff(resolved);
      const stat = fs.lstatSync(resolved.file, { throwIfNoEntry: false });
      if (!stat || stat.isSymbolicLink() || !stat.isFile() || stat.size > SOURCE_LIMITS.bytes) {
        leaveOut(what, null, `${off}its file is missing, linked, or too large`, off !== "");
        continue;
      }
      let rawBytes: Buffer;
      try {
        rawBytes = fs.readFileSync(resolved.file);
      } catch (error) {
        leaveOutUnread(what, member.packId, new Map([[resolved.file, error]]), off);
        continue;
      }
      const fallbackName = path.basename(resolved.file).replace(/\.(?:agent\.md|md)$/i, "");
      const agentName = member.memberName ?? frontmatter(rawBytes.toString("utf8"), "name") ?? fallbackName;
      const partName = `${skillLinkName(agentName)}.md`;
      const holder = taken.agent.get(partName.toLowerCase());
      if (holder !== undefined) {
        leaveOut(`the subagent ${partName}`, member.packId, `${off}${holder} already has that name`, off !== "");
        continue;
      }
      const bytes = textFor(null, null, rawBytes, `the subagent ${partName}`, member.packId, false, off);
      if (!bytes) continue;
      taken.agent.set(partName.toLowerCase(), member.packId);
      if (off) unread?.switchedOff?.set(`agents/${partName}`, what);
      const rendered = toolsAsList(bytes);
      const omitted = dedupe?.omitAgents.get(partName);
      const forClaude = !omitted?.has("claude");
      const forAntigravity = !omitted?.has("antigravity");
      const forGrok = !omitted?.has("grok");
      subagentsOut?.set(`${name}/${member.memberId}`, [...(forClaude ? ["claude"] : []), ...(forGrok ? ["grok"] : [])]);
      if (forClaude || forAntigravity) {
        write(`agents/${partName}`, rendered);
        if (forClaude) claudeKeptAgents.push(`./agents/${partName}`);
        else claudeOmittedAnyAgent = true;
        if (forAntigravity) antigravityKeptAgents.push(`./agents/${partName}`);
        else antigravityOmittedAnyAgent = true;
        if (!forGrok) grokOmitFiles.add(`agents/${partName}`);
      } else if (forGrok) {
        grokExtraFiles.set(`agents/${partName}`, rendered);
      }
    }
    for (const member of selectedCommandMembers) {
      if (!member.packId.startsWith("installed:") || !member.relativePath) continue;
      const what = `the command ${member.memberName ?? member.relativePath}`;
      const resolved: ReturnType<typeof profileOwnFile> = homes ? profileOwnFile("command", home, homes, member.packId, member.relativePath, allowRoots) : { why: PATH_REFUSED.command };
      if ("unread" in resolved) {
        leaveOutUnread(what, member.packId, resolved.unread, resolved.off);
        continue;
      }
      if ("why" in resolved) {
        leaveOut(what, null, resolved.why, resolved.maybeOff === true);
        continue;
      }
      const off = switchedOff(resolved);
      const leaf = routeLeaf(resolved.file, resolved.root);
      if (!leaf || !leaf.isFile() || leaf.size > BigInt(SOURCE_LIMITS.bytes)) {
        leaveOut(what, null, `${off}its file is missing, linked, or too large`, off !== "");
        continue;
      }
      let rawBytes: Buffer;
      try {
        rawBytes = readPlain(resolved.file, resolved.root, leaf, (fd) => fs.readFileSync(fd));
      } catch (error) {
        leaveOutUnread(what, member.packId, new Map([[resolved.file, error]]), off);
        continue;
      }
      if (off && digest(rawBytes) !== resolved.movedSha256) {
        leaveOut(what, null, `${off}its file at ${resolved.file} does not match Packdeck's record of what it moved`);
        continue;
      }
      const subRel = member.relativePath.replaceAll("\\", "/").replace(/^(?:commands|prompts)\//, "");
      const cmdName = subRel.replace(/\.md$/i, "");
      const partName = publishedCommandName(subRel);
      const bytes = textFor(null, null, rawBytes, `the command ${cmdName}`, member.packId, false, off);
      if (!bytes) continue;
      if (taken.command.has(partName.toLowerCase())) {
        leaveOut(`the command ${cmdName}`, member.packId, `${off}${taken.command.get(partName.toLowerCase())} already has that name`, off !== "");
        continue;
      }
      taken.command.set(partName.toLowerCase(), member.packId);
      const fileRel = `commands/${partName}`;
      write(fileRel, bytes);
      if (off) for (const file of [fileRel, COMMANDS_RECORD]) unread?.switchedOff?.set(file, what);
      const cmdRec: { id: string; file: string; sha256: string; skillFile?: string; skillSha256?: string } = { id: member.memberId ?? member.packId, file: fileRel, sha256: digest(bytes) };
      writtenCommands.push(cmdRec);
      const offered = commandSkill({ file: fileRel, written: bytes, embedded: [], unreadable: [], references: [], serverList: false, kind: "command", packId: member.packId, name: partName, bytes });
      if (offered && !skillNames.get("codex")!.has(offered.name) && !skillNames.get("antigravity")!.has(offered.name) && !taken.commandSkill.has(offered.name.toLowerCase())) {
        taken.commandSkill.set(offered.name.toLowerCase(), member.packId);
        sharedCommandSkills = true;
        const skillRel = `command-skills/${offered.name}/SKILL.md`;
        write(skillRel, offered.text);
        if (off) unread?.switchedOff?.set(skillRel, what);
        cmdRec.skillFile = skillRel;
        cmdRec.skillSha256 = digest(offered.text);
      }
    }
    if (hooks.size > 0) write("hooks/hooks.json", JSON.stringify({ hooks: Object.fromEntries(hooks) }, null, 2) + "\n");
    if (grokHookDiffers) {
      if (grokHooks.size > 0) {
        const bytes = Buffer.from(JSON.stringify({ hooks: Object.fromEntries(grokHooks) }, null, 2) + "\n");
        if (hooks.size === 0) grokExtraFiles.set("hooks/hooks.json", bytes);
        else grokOverridesOut?.set(name, { hooksJson: bytes, ...(grokOmitFiles.size ? { omitFiles: grokOmitFiles } : {}), ...(grokExtraFiles.size ? { extraFiles: grokExtraFiles } : {}) });
      } else if (hooks.size > 0) {
        grokOverridesOut?.set(name, { hooksJson: null, ...(grokOmitFiles.size ? { omitFiles: grokOmitFiles } : {}), ...(grokExtraFiles.size ? { extraFiles: grokExtraFiles } : {}) });
      }
    }
    if (!grokOverridesOut?.has(name) && (grokOmitFiles.size > 0 || grokExtraFiles.size > 0)) {
      grokOverridesOut?.set(name, { ...(grokOmitFiles.size ? { omitFiles: grokOmitFiles } : {}), ...(grokExtraFiles.size ? { extraFiles: grokExtraFiles } : {}) });
    }
    if (servers.size > 0) write(".mcp.json", JSON.stringify({ mcpServers: Object.fromEntries(servers) }, null, 2) + "\n");
    // Codex would read hooks/hooks.json and .mcp.json without its manifest naming its own files, where it substitutes no
    // plugin root in a server and takes an SSE address as streamable HTTP; its own files hold each part in the form it
    // runs. Its manifest names a file whenever Claude Code's exists, so Codex never falls back to Claude Code's.
    const writeCodexHooks = hooks.size > 0 || codexHooks.size > 0;
    if (writeCodexHooks) write(CODEX_HOOKS, JSON.stringify({ hooks: Object.fromEntries(codexHooks) }, null, 2) + "\n");
    if (servers.size > 0) write(CODEX_SERVERS, JSON.stringify({ mcpServers: Object.fromEntries(codexServers) }, null, 2) + "\n");
    if (antigravityHooks.size > 0) write("hooks.json", JSON.stringify(Object.fromEntries(antigravityHooks), null, 2) + "\n");
    if (antigravityServers.size > 0) write("mcp_config.json", JSON.stringify({ mcpServers: Object.fromEntries(antigravityServers) }, null, 2) + "\n");
    if (written.length > 0) write(PARTS_RECORD, JSON.stringify({ parts: written }, null, 2) + "\n");
    if (writtenCommands.length > 0) write(COMMANDS_RECORD, JSON.stringify({ commands: writtenCommands }, null, 2) + "\n");
    const skillPaths = (harness: Target) => {
      const paths = ["./skills/"];
      if (scoped.has(harness)) paths.push(`./${harness}-skills/`);
      if (harness !== "claude" && sharedCommandSkills) paths.push("./command-skills/");
      return paths.length === 1 ? paths[0] : paths;
    };
    const manifest = { name, version: profileVersion, description: describe(profile, packs) };
    write(".claude-plugin/plugin.json", JSON.stringify({ ...manifest, skills: skillPaths("claude"), ...(claudeOmittedAnyAgent ? { agents: claudeKeptAgents } : {}) }, null, 2) + "\n");
    // Codex and Antigravity load commands only as skills. Claude Code loads the commands themselves.
    write("plugin.json", JSON.stringify({ ...manifest, skills: skillPaths("antigravity"), ...(antigravityOmittedAnyAgent ? { agents: antigravityKeptAgents } : {}) }, null, 2) + "\n");
    // Codex keeps its own copy of a plugin and replaces it only for a new version, so the version follows the content.
    const codexManifest = (hash?: string) => JSON.stringify({ ...manifest, version: hash === undefined ? manifest.version : `0.0.0-h${hash.slice(0, 12)}`, skills: skillPaths("codex"), ...(writeCodexHooks ? { hooks: `./${CODEX_HOOKS}` } : {}), ...(servers.size > 0 ? { mcpServers: `./${CODEX_SERVERS}` } : {}) }, null, 2) + "\n";
    if (preview) {
      if (preview instanceof Map) write(CODEX_MANIFEST, codexManifest());
      else {
        let manifest: string | undefined;
        const same = alreadyPublished(output, targetRoot, name, entries, "install", (hash) => {
          manifest = codexManifest(hash);
          return Buffer.from(manifest);
        });
        if (same) preview.unchangedManifest = manifest;
      }
      leaveOutUnreadFiles();
      return notices;
    }
    const leftOut = [...omissions.values()];
    if (keepUnchanged && alreadyPublished(output, targetRoot, name, entries, leftOut, (hash) => Buffer.from(codexManifest(hash)))) {
      leaveOutUnreadFiles();
      return notices;
    }
    checkOutput();
    if (pluginWriteActive()) staging = fs.mkdtempSync(path.join(targetRoot, ".publish-"));
    else {
      checkPlainStaging();
      fs.mkdirSync(staging);
    }
    stagingMade = true;
    checkPlainStaging();
    held = holdFolder(staging, fs.lstatSync(staging, { bigint: true }))?.handle ?? null;
    fs.mkdirSync(path.join(staging, "skills"));
    for (const entry of entries) put(entry);
    leaveOutUnreadFiles();
    write(CODEX_MANIFEST, codexManifest(contentHash(staging)));
    put(entries.at(-1)!);
    // A marketplace plugin can gain skills without changing either agent's settings, and one that is off is still installed
    // in Claude Code, so both kinds are compared.
    let previous: Published | null;
    try { previous = loadPublished(targetRoot, name, plainUnder(targetRoot)); }
    catch { previous = null; } // A missing comparison must not block publication or hide its reload step.
    const files = previous?.files;
    const differs = !files || files.size !== staged.files.size || [...staged.files].some(([file, entry]) => files.get(file)?.find(isWrote)?.sum !== entry.sum) || !sameModes(staging, targetDirectory, staged.files.keys());
    const confirmPublish = () => {
      checkOutput();
      checkPlainDirectory();
      checkPlainStaging();
    };
    confirmPublish();
    if (differs) changedPlugins?.add(name);
    // Before the new files are live, so a stop right after they are leaves every install of them still to be asked for.
    if (differs && targetRoot === resolvedPlace(home)) forgetInstall(targetRoot, `${name}@packdeck`);
    if (!pluginWriteActive()) removeTree(targetDirectory, true);
    replacePluginPath(targetDirectory, staging, {
      ...(replacing === undefined ? {} : { expected: replacing.digest, expectedNode: replacing.node }),
      ...(plainCheck === null ? {} : { confirm: confirmPublish }),
    });
    stagingMade = false;
    // A record is kept only for what is shown to be published: the name now leads to the very folder held since just after
    // it was made, and that folder holds exactly the files Packdeck created in it, each with the bytes it wrote, and only
    // the folders those files sit in, so what the record vouches for is Packdeck's whatever the folder itself is. Each
    // folder is kept in the record as the one found there. Without a record, a later Restore leaves this plugin as it is,
    // which is said.
    try {
      checkOutput();
      const check = plainUnder(targetRoot);
      if (held === null) throw new PackdeckError(`${directory} could not be held open as it was made`);
      const holds = fs.fstatSync(held, { bigint: true });
      const files = new Map([...staged.files].map(([file, entry]): [string, Wrote[]] => [file, [{ ...entry, made: madeFiles.get(file)! }]]));
      const folders = new Map<string, Made>();
      checkPublished(targetDirectory, { instance: null, files, dirs: new Map([...staged.dirs].map((dir): [string, DirAlternative[]] => [dir, [null]])) }, check, new Map(), [], folders);
      check(targetDirectory);
      const there = fs.lstatSync(targetDirectory, { bigint: true, throwIfNoEntry: false });
      const root = folders.get(targetDirectory);
      if (there === undefined || root === undefined || !there.isDirectory() || there.ino === 0n || !isMade(madeOf(holds), there) || !isMade(root, holds)) throw new PackdeckError(`${directory} is not the folder Packdeck made`);
      const dirs = new Map([...staged.dirs].map((dir): [string, DirAlternative[]] => [dir, [folders.get(path.join(targetDirectory, ...dir.split("/")))!]]));
      savePublished(targetRoot, name, { files, dirs, leftOut }, { held }, check);
    } catch (error) {
      if (pluginWriteActive()) throw error;
      notices.push(`Packdeck's generated plugin ${name}: Packdeck could not keep its record of what it published there (${errorMessage(error)}), so a later Restore will leave this plugin as it is`);
    }
  } catch (error) {
    // The staging folder is closed before it is cleared, as some systems keep a folder still open under its name.
    if (held !== null) fs.closeSync(held);
    held = null;
    let cleanup: string | undefined;
    if (stagingMade) {
      try {
        checkPlainStaging();
        removeTree(staging, true);
      } catch (failed) {
        cleanup = `its staging folder could not be cleaned: ${errorMessage(failed)}`;
      }
    }
    const message = error instanceof Error ? error.message : String(error);
    throw new PackdeckError(`${name} was not written: ${message}${cleanup === undefined ? "" : `; ${cleanup}`}`);
  } finally {
    if (held !== null) fs.closeSync(held);
  }
  return notices;
}

// The record of a published plugin holds no file modes, and an agent's copy keeps the ones it was installed with.
function sameModes(one: string, other: string, files: Iterable<string>): boolean {
  try {
    for (const file of files) {
      const parts = file.split("/");
      if (fs.lstatSync(path.join(one, ...parts)).mode !== fs.lstatSync(path.join(other, ...parts)).mode) return false;
    }
    return true;
  } catch {
    return false;
  }
}

function sameExpectedModes(directory: string, modes: ReadonlyMap<string, number>): boolean {
  try {
    for (const [file, mode] of modes) {
      const stat = fs.lstatSync(path.join(directory, ...file.split("/")), { bigint: true });
      if (!stat.isFile() || (stat.mode & 0o7777n) !== permissionsOf(mode)) return false;
    }
    return true;
  } catch {
    return false;
  }
}

const CODEX_MANIFEST = ".codex-plugin/plugin.json";

// One file a generated plugin is to hold: bytes with the permissions to set, null leaving those the create gives, or the
// pack's file to copy with its own permissions. One listed in unread, with the error, could not be read and is left out.
type PluginEntry = { name: string } & ({ bytes: Buffer; mode: number | null } | { from: string; unread: Map<string, unknown> });

// Skipping publication requires the recorded folder, exactly its files and directories, and the original identities,
// bytes and permissions. A pack file we cannot read counts as omitted so it does not force a rewrite on every switch.
// For install invalidation only, compare the proposed files with recorded digests and live file modes. That comparison
// does not verify the published bytes, folder identity or extra entries and cannot authorize skipping publication.
function alreadyPublished(output: string, base: string, name: string, entries: readonly PluginEntry[], leftOut: SkillOmission[] | "install", codexManifest: (hash: string) => Buffer): boolean {
  try {
    const directory = path.join(base, "generated", "marketplace", "plugins", name);
    const check = plainUnder(base);
    const record = loadPublished(base, name, check);
    const folder = fs.lstatSync(directory, { bigint: true, throwIfNoEntry: false });
    if (record === null || folder === undefined) return false;
    // Replacing the generated folder alone does not invalidate an install. Only changed file bytes or modes do.
    if (leftOut !== "install" && (!sameInstance(record.instance, folder) || !isDeepStrictEqual(record.leftOut ?? [], leftOut))) return false;
    const mask = ~process.umask();
    const wanted: Staged = { files: new Map(), dirs: new Set(["skills"]) };
    const modes = new Map<string, number>();
    const recorded = (relative: string, bytes: Buffer, mode: number): boolean => {
      const entry = { sum: digest(bytes), len: bytes.length };
      recordStaged(wanted, relative, entry);
      modes.set(relative, mode);
      const alternatives = record.files.get(relative);
      if (leftOut === "install") return alternatives?.find(isWrote)?.sum === entry.sum;
      const only = alternatives?.length === 1 ? alternatives[0] : null;
      return only !== null && isWrote(only) && only.sum === entry.sum && only.len === entry.len;
    };
    const version = createHash("sha256");
    for (const entry of [...entries].sort((one, other) => (one.name < other.name ? -1 : one.name > other.name ? 1 : 0))) {
      let bytes: Buffer;
      let mode: number;
      if ("from" in entry) {
        if (entry.unread.has(entry.from)) continue;
        try {
          ({ bytes, mode } = readPackFile(entry.from));
        } catch (error) {
          if (!(error instanceof SourceUnread)) throw error;
          entry.unread.set(entry.from, error);
          continue;
        }
      } else {
        bytes = entry.bytes;
        mode = entry.mode ?? 0o666 & mask;
      }
      // Follows contentHash, which reads the version from a staged plugin.
      if (!entry.name.split("/").some((part) => part === ".git" || part === "node_modules")) version.update(`${entry.name}\0${bytes.length}\0`).update(bytes);
      if (!recorded(entry.name, bytes, mode)) return false;
    }
    if (!recorded(CODEX_MANIFEST, codexManifest(version.digest("hex")), 0o644)) return false;
    if (wanted.files.size !== record.files.size) return false;
    if (leftOut === "install") {
      for (const [relative, mode] of modes) {
        const stat = fs.lstatSync(path.join(directory, ...relative.split("/")), { bigint: true });
        if (!stat.isFile() || (stat.mode & 0o7777n) !== permissionsOf(mode)) return false;
      }
      return true;
    }
    if (wanted.dirs.size !== record.dirs.size || [...wanted.dirs].some((dir) => !isSteadyDir(record.dirs.get(dir)))) return false;
    const observed = new Map<string, string>();
    if (checkPublished(directory, record, check, observed, []).size !== wanted.files.size) return false;
    // A set stages a plugin in a folder made for its owner alone, any other write in a plain new folder.
    const rootModes = [0o700, 0o777].map((mode) => permissionsOf(mode & mask));
    for (const [place, before] of observed) {
      const stat = fs.lstatSync(place, { bigint: true });
      if (mark(stat) !== before) return false;
      const relative = path.relative(directory, place).split(path.sep).join("/");
      const mode = stat.mode & 0o7777n;
      if (relative === "" ? !rootModes.includes(mode) : mode !== permissionsOf(modes.get(relative) ?? 0o777 & mask)) return false;
      // A second name for a published file could change it without its folder showing it.
      if (stat.isFile() && stat.nlink !== 1n) return false;
    }
    return resolvedPlace(output) === base;
  } catch {
    return false;
  }
}

type PackFile = { bytes: Buffer; mode: number };
type CompareHelper = { remaining: number; published?: Wrote; mode?: bigint };
// Restore has already verified the published bytes. Compare a possible match in chunks, and keep only replacements
// in memory. Both passes use the same handle and explicit offsets, so a changed file is copied from its first byte.
function readPackFile(from: string): PackFile;
function readPackFile(from: string, compare: CompareHelper): PackFile | null;
function readPackFile(from: string, compare?: CompareHelper): PackFile | null {
  const named = readingSource(() => fs.lstatSync(from, { bigint: true }));
  const fd = readingSource(() => fs.openSync(from, OPEN_PLAIN));
  try {
    const opened = readingSource(() => fs.fstatSync(fd, { bigint: true }));
    if (!named.isFile() || !opened.isFile() || opened.ino !== named.ino || opened.dev !== named.dev) {
      const error = new PackdeckError(`${from} is not a plain file`, "REFUSED");
      throw compare ? new SourceUnread(error) : error;
    }
    const mode = Number(opened.mode & 0o7777n);
    if (!compare) return { bytes: readingSource(() => fs.readFileSync(fd)), mode };
    if (opened.size > BigInt(compare.remaining)) throw new OverBudget(`${from} holds more than Packdeck checks`);
    const length = Number(opened.size);
    const read = (buffer: Buffer, hash?: ReturnType<typeof createHash>) => readingSource(() => {
      for (let at = 0; at < length; ) {
        const n = fs.readSync(fd, buffer, hash ? 0 : at, Math.min(buffer.length, length - at), at);
        if (!n) throw new PackdeckError(`${from} changed while it was read`, "CONFLICT");
        hash?.update(buffer.subarray(0, n));
        at += n;
      }
      if (mark(fs.fstatSync(fd, { bigint: true })) !== mark(opened)) throw new PackdeckError(`${from} changed while it was read`, "CONFLICT");
    });
    if (compare.published?.len === length && compare.mode === permissionsOf(mode)) {
      const hash = createHash("sha256");
      read(Buffer.alloc(Math.min(length, 1 << 16)), hash);
      if (hash.digest("hex") === compare.published.sum) return null;
    }
    const bytes = Buffer.alloc(length);
    read(bytes);
    return { bytes, mode };
  } finally {
    fs.closeSync(fd);
  }
}

// A file as the handle its create returned showed it: its volume, file number and creation time.
type Made = { dev: bigint; ino: bigint; birth: bigint };
const madeOf = (stat: fs.BigIntStats): Made => ({ dev: stat.dev, ino: stat.ino, birth: stat.birthtimeNs });
// A rename can change a file's creation time on Windows, but not a folder's; see sameSavedFile.
const isMade = (made: Made, stat: fs.BigIntStats | undefined) => stat !== undefined && stat.dev === made.dev && stat.ino === made.ino &&
  (stat.birthtimeNs === made.birth || (process.platform === "win32" && stat.isFile()));

function writeAll(fd: number, bytes: Buffer): void {
  for (let done = 0; done < bytes.length; ) done += fs.writeSync(fd, bytes, done, bytes.length - done, done);
}

// The folders a route check saw at each place it looked at, found there or found missing.
type RouteSeen = { places?: Map<string, (fs.BigIntStats | "absent")[]> };
type RouteCheck = (place?: string, seen?: RouteSeen) => RouteCause | null;

// What one route check saw at a place: absent when every walk found it missing, the identity when every walk saw the same
// usable folder, and null otherwise, so a walk that saw another folder is never outweighed by one that did not.
function folderOf(looks: (fs.BigIntStats | "absent")[]): "absent" | string | null {
  if (looks.length > 0 && looks.every((one) => one === "absent")) return "absent";
  const identities = looks.map((one) => (one !== "absent" && one.isDirectory() && one.ino !== 0n ? `${one.dev}:${one.ino}` : null));
  return identities.length > 0 && identities.every((one) => one !== null && one === identities[0]) ? identities[0] : null;
}

// Restore's rewrite of a generated plugin, made in the plugin's own folder rather than by publishing a new one, since no
// call on any system Packdeck runs on makes a folder and hands back that very folder, so a new folder can never be shown
// to be the one Packdeck made. The plugin is changed only when it is the very folder Packdeck's record says it published
// at the name, still holds exactly the files that record lists, each the file Packdeck created there, and nothing more.
// Then each file the plugin no longer has is removed, and each one whose text changes is replaced by a file Packdeck
// creates beside it, each only while the name still leads to the very file checked, and Codex's manifest, whose version
// follows the content, is replaced last. The changes are one file at a time, not one step: the record is kept before them
// with each name that is changing listed as either what it was or what it becomes, and again after, so a Restore stopped
// part way leaves a plugin the next Restore can check and finish. For a skill copy already published in the plugin, its
// helper files and subfolders are updated to match the skill's current readable plain files; other additions wait for the
// next switch and are named. Anything that cannot be checked is left as it is.
function restorePlugin(home: string, profile: Profile, packs: PackRecord[], inventory: Inventory, kept: Map<string, Buffer | string> | undefined, route: RouteCheck, switches?: SkillSwitch[], dedupe?: ProfilePluginDedupe, homes?: Homes, rehearse = false): string[] {
  const name = pluginSlug(profile.name);
  const directory = path.join(home, "generated", "marketplace", "plugins", name);
  const look = (place?: string): RouteSeen => {
    const seen: RouteSeen = { places: new Map() };
    const cause = route(place, seen);
    if (cause !== null) throw new RouteChanged(name, cause);
    return seen;
  };
  const check = (place: string) => void look(place);
  const placeOf = (file: string) => path.join(directory, ...file.split("/"));
  // What Packdeck would write for this profile now, with no yes, and which skill folders and helper files it would write.
  const target = new Map<string, Buffer>();
  const skillFolders = new Set<string>();
  const notices: string[] = [];
  const helpers = new Map<string, RestoreHelper>();
  const nestedSkills = new Map<string, RestoreNestedSkill>();
  const unread = { notices, places: [] as string[], switchedOff: new Map<string, string>(), helpers, nestedSkills };
  writeProfilePlugin(home, { ...profile, on: false }, packs, [], inventory, target, undefined, skillFolders, home, undefined, switches, undefined, dedupe, undefined, homes, undefined, unread);
  const sight = look(directory).places?.get(path.resolve(directory)) ?? [];
  const seenFolder = folderOf(sight);
  if (seenFolder === null || seenFolder === "absent") throw new RouteChanged(name, "held");
  const held = holdFolder(directory, sight[0]);
  if (held === null) throw new RouteChanged(name, "held");
  let changed = false;
  // Whether the record on disk is still one this Restore read or wrote, so it lists what is in the plugin.
  let recordKept = true;
  // What a stopped Restore names: each change made, each still to make, and each file left as it was found.
  const made: string[] = [];
  const todo = new Set<string>();
  let leftNotice: string | undefined;
  try {
    if (folderOf(look(directory).places?.get(path.resolve(directory)) ?? []) !== held.identity) throw new RouteChanged(name, "held");
    const recordSeen: RecordSeen = { parent: "", record: "" };
    const record = loadPublished(home, name, check, recordSeen);
    const holds = fs.fstatSync(held.handle, { bigint: true });
    if (record === null || !sameInstance(record.instance, holds)) throw new RouteChanged(name, "foreign");
    const observed = new Map<string, string>();
    const leftovers: string[] = [];
    // Each folder of the plugin as the full check found it, by its place, the plugin's own folder included.
    const folders = new Map<string, Made>();
    const fileModes = new Map<string, bigint>();
    let actual: Map<string, Wrote>;
    try {
      actual = checkPublished(directory, record, check, observed, leftovers, folders, fileModes);
    } catch (error) {
      if (error instanceof RouteChanged) throw error;
      if (error instanceof OverBudget) throw new RouteChanged(name, "budget");
      throw new RouteChanged(name, "foreign");
    }
    const root = folders.get(directory);
    if (root === undefined || !isMade(root, holds)) throw new RouteChanged(name, "held");
    // A place is used only while every folder from it up to the plugin's own is still the very folder the full check
    // found there, each looked at under check; the plugin's own folder is the one held.
    const inFolder = (place: string) => {
      check(place);
      for (let folder = path.dirname(place); ; folder = path.dirname(folder)) {
        const verified = folders.get(folder);
        const stat = fs.lstatSync(folder, { bigint: true, throwIfNoEntry: false });
        if (verified === undefined || stat === undefined || !stat.isDirectory() || !isMade(verified, stat)) throw new RouteChanged(name, "foreign");
        if (folder === directory) return;
      }
    };
    // The file at a place, only while it is still the very file named by made, as the full check or the create last saw it;
    // anything else is refused, never taken in its place.
    const stillAt = (place: string, file: Made): fs.BigIntStats => {
      inFolder(place);
      return versionAt(place, file);
    };
    // The same, for a place whose folders were just checked.
    const versionAt = (place: string, file: Made): fs.BigIntStats => {
      const stat = fs.lstatSync(place, { bigint: true, throwIfNoEntry: false });
      if (stat === undefined || !stat.isFile() || !isMade(file, stat) || mark(stat) !== observed.get(place)) throw new RouteChanged(name, "foreign");
      return stat;
    };
    // A file that is gone or no longer the one recorded when it is read again is a plugin changed since it was checked.
    const verifiedRead = <T>(read: () => T): T => {
      try {
        return read();
      } catch (error) {
        if (error instanceof RouteChanged) throw error;
        throw new RouteChanged(name, "foreign");
      }
    };
    // A skill gained since publication waits for the next switch, including all its helpers.
    const liveSkillFolders = new Set([...skillFolders].filter((folder) => actual.has(`${folder}/SKILL.md`)));
    const skillFolderOf = (file: string) => file.split("/", 2).join("/");
    // Any SKILL.md (top-level or nested) belongs to the security cleanup phase rather than optional helper updates.
    const isSkillHelper = (file: string) => skillFolders.has(skillFolderOf(file)) && !target.has(file) && !isSkillMdFile(file);
    type Replacement = { bytes: Buffer; mode?: number };
    const cleanRemove: string[] = [];
    const cleanReplace = new Map<string, Replacement>();
    const helperRemove: string[] = [];
    const helperReplace = new Map<string, Replacement>();
    const helperAdd = new Map<string, Replacement>();
    const liveHelperEntries = [...helpers].filter(([, entry]) => liveSkillFolders.has(entry.folder));
    let helpersOverLimit = liveHelperEntries.length > OWNERSHIP_LIMITS.entries;
    let remaining = OWNERSHIP_LIMITS.bytes;
    const unreadHelpers = new Map<SkillRecord, Map<string, unknown>>();
    for (const [file, entry] of liveHelperEntries) {
      if (helpersOverLimit) break;
      const published = actual.get(file);
      try {
        const helper = readPackFile(entry.from, { remaining, published, mode: fileModes.get(file) });
        remaining -= helper === null ? published!.len : helper.bytes.length;
        if (helper !== null) (published ? helperReplace : helperAdd).set(file, helper);
      } catch (error) {
        if (error instanceof OverBudget) {
          helpersOverLimit = true;
          break;
        }
        if (!(error instanceof SourceUnread)) throw error;
        const failed = unreadHelpers.get(entry.skill) ?? new Map<string, unknown>();
        failed.set(entry.from, error.cause);
        unreadHelpers.set(entry.skill, failed);
        unread.places.push(file);
        helpers.delete(file);
      }
    }
    for (const [skill, failed] of unreadHelpers) {
      notices.push(`${profile.name}: left out ${unreadSkillFilesWhat(skill, failed.size)} from ${skill.packId}; ${unreadReason(failed)}`);
    }
    // Read and filter only nested SKILL.md files already published on disk; gained ones are never added by Restore, so
    // they are only checked for readability without buffering their bytes.
    const nestedBudget = { remaining: SOURCE_LIMITS.bytes };
    const nestedCache = new Map<string, NestedSkillRead>();
    const nestedModes = new Map<string, number>();
    const gainedNested: string[] = [];
    const unreadNested = new Map<SkillRecord, Map<string, unknown>>();
    const notedNested = new Set<string>();
    const noteNestedOnce = (entry: RestoreNestedSkill, line: string) => {
      const key = `${entry.skill.directory}\0${entry.file}`;
      if (notedNested.has(key)) return;
      notedNested.add(key);
      notices.push(line);
    };
    for (const [file, entry] of nestedSkills) {
      if (!actual.has(file)) {
        try {
          fs.closeSync(fs.openSync(entry.from, OPEN_PLAIN));
          gainedNested.push(file);
        } catch (error) {
          const failed = unreadNested.get(entry.skill) ?? new Map<string, unknown>();
          failed.set(entry.from, error);
          unreadNested.set(entry.skill, failed);
        }
        continue;
      }
      const read = readNestedSkillFile(entry.from, nestedBudget, nestedCache);
      if (read.kind === "over-budget") {
        noteNestedOnce(entry, `${profile.name}: left out ${entry.file} of the skill ${entry.skill.name} from ${entry.skill.packId}; ${NESTED_OVER_BUDGET_REASON}`);
        unread.places.push(file);
      } else if (read.kind === "unread") {
        const failed = unreadNested.get(entry.skill) ?? new Map<string, unknown>();
        failed.set(entry.from, read.cause);
        unreadNested.set(entry.skill, failed);
        unread.places.push(file);
      } else if (read.kind === "malformed") {
        noteNestedOnce(entry, `${profile.name}: left out ${entry.file} of the skill ${entry.skill.name} from ${entry.skill.packId}; ${NESTED_MALFORMED_REASON}`);
        unread.places.push(file);
      } else {
        if (read.removed.length > 0) {
          noteNestedOnce(entry, `${profile.name}: left out the ${read.removed.join(" and ")} that ${entry.file} of the skill ${entry.skill.name} from ${entry.skill.packId} declares in its front matter; ${NESTED_DECLARATIONS_NOTICE}`);
        }
        target.set(file, read.bytes);
        nestedModes.set(file, read.mode);
      }
    }
    for (const [skill, failed] of unreadNested) {
      notices.push(`${profile.name}: left out ${unreadSkillFilesWhat(skill, failed.size)} from ${skill.packId}; ${unreadReason(failed)}`);
    }
    for (const [file, wrote] of actual) {
      if (file === CODEX_MANIFEST) continue;
      const want = target.get(file);
      if (want !== undefined) {
        const wantMode = nestedModes.get(file);
        if (want.length !== wrote.len || digest(want) !== wrote.sum || (wantMode !== undefined && permissionsOf(wantMode) !== fileModes.get(file))) {
          cleanReplace.set(file, wantMode !== undefined ? { bytes: want, mode: wantMode } : { bytes: want });
        }
      } else if (!isSkillHelper(file) || unread.places.some((place) => file === place || file.startsWith(`${place}/`))) {
        // Unreadable files must go even if the helper update cannot fit.
        cleanRemove.push(file);
      } else if (liveSkillFolders.has(skillFolderOf(file)) && !helpers.has(file)) {
        helperRemove.push(file);
      }
    }
    const added = [...[...target.keys()].filter((file) => file !== CODEX_MANIFEST && !actual.has(file)), ...gainedNested];
    // From here the record says what is there: each name with the file found there alone, and each file left by a stopped
    // Restore still as one Packdeck may have made.
    // Each folder present on disk with the very folder the full check found there.
    const dirs = new Map<string, DirAlternative[]>();
    for (const dir of record.dirs.keys()) {
      const made = folders.get(placeOf(dir));
      if (made !== undefined) dirs.set(dir, [made]);
    }
    const underLiveSkill = (dir: string) => dir !== skillFolderOf(dir) && liveSkillFolders.has(skillFolderOf(dir));
    // Subfolders containing a kept nested SKILL.md, a live helper, or an unverified earlier Restore file must stay.
    const needed = new Set<string>();
    for (const file of [...helpers.keys(), ...leftovers, ...[...actual.keys()].filter((file) => target.has(file))]) {
      for (let slash = file.lastIndexOf("/"); slash > 0; slash = file.lastIndexOf("/", slash - 1)) {
        const dir = file.slice(0, slash);
        if (!underLiveSkill(dir)) break;
        needed.add(dir);
      }
    }
    const removeDirs = [...dirs.keys()].filter((dir) => underLiveSkill(dir) && !needed.has(dir)).sort().reverse();
    const addDirs = [...needed].filter((dir) => !dirs.has(dir)).sort();
    const now: Published = { ...record, files: new Map<string, (Wrote | null | "maybe")[]>([...[...actual].map(([file, wrote]): [string, Wrote[]] => [file, [wrote]]), ...leftovers.map((file): [string, "maybe"[]] => [file, ["maybe"]])]), dirs };
    if (leftovers.length > 0) {
      leftNotice = `Packdeck's generated plugin ${name}: Restore left ${leftovers.join(", ")} as ${leftovers.length === 1 ? "it is, a file" : "they are, files"} an earlier Restore was stopped from recording, so Packdeck cannot show ${leftovers.length === 1 ? "it is" : "they are"} its own`;
      notices.push(leftNotice);
    }
    // Each save goes only into the folder the record was read from and over the record as read, or as this Restore last
    // wrote it. A record that is not that one is a refusal of this plugin alone, so the other plugins are still rewritten;
    // a save that fails for any other reason stops Restore.
    const save = () => {
      try {
        savePublished(home, name, now, { instance: record.instance }, check, recordSeen);
      } catch (error) {
        // A save that failed may have stopped before or after its record took the name, so the record on disk is no longer
        // one this Restore can say lists its changes; the failure itself is kept as the cause. One refused leaves a record
        // Packdeck did not write.
        recordKept = false;
        if (!(error instanceof PackdeckError) || error instanceof RouteChanged) throw error;
        const refused = new RouteChanged(name, "record");
        refused.cleanup = error.message;
        throw refused;
      }
    };
    const codexTarget = target.get(CODEX_MANIFEST);
    // Every record this Restore may leave, should it be stopped at any point, is one the next Restore reads and checks: the
    // largest of them lists every fresh name and every changing name with both what it was and what it becomes, Codex's
    // manifest included, at the most a record's numbers can take. A Restore stopped after it made a file at a fresh name but
    // before it recorded which file leaves that name to every later Restore, which makes one more beside it, and one stopped
    // after it recorded the file but before it put it in place leaves a file this Restore removes, kept in the record until
    // it is gone. So each changing file is given room for two fresh names, less those earlier Restores already left for it,
    // recorded or not, and never less than its own: after one stopped Restore the next still fits. Past the reader's limits
    // the helper update waits for the next switch, or the plugin is refused if even cleaning it cannot fit.
    const most = 10n ** 20n - 1n;
    const placeholderMade: Made = { dev: most, ino: most, birth: most };
    const placeholder = (len: number): Wrote => ({ sum: "f".repeat(64), len, made: placeholderMade });
    // Fresh names earlier Restores left, by the file each was to replace, counted in one pass.
    const earlierFor = new Map<string, number>();
    for (const left of [...leftovers, ...actual.keys()]) {
      const fresh = /^(.+)\.[0-9a-f]{16}\.restore$/.exec(left);
      if (fresh !== null) earlierFor.set(fresh[1], (earlierFor.get(fresh[1]) ?? 0) + 1);
    }
    const fitsRecord = (removals: string[], lengths: Map<string, number>, changingDirs: string[] = []): boolean => {
      const largest: Published = { ...now, files: new Map(now.files), dirs: new Map(dirs) };
      for (const dir of changingDirs) largest.dirs.set(dir, [placeholderMade, "absent"]);
      for (const file of removals) largest.files.set(file, [actual.get(file)!, null]);
      for (const [file, len] of lengths) {
        const earlier = earlierFor.get(file) ?? 0;
        for (let slot = 0; slot < Math.max(1, 2 - earlier); slot += 1) largest.files.set(`${file}.${String(slot).padStart(16, "f")}.restore`, [placeholder(len), null]);
        largest.files.set(file, [largest.files.get(file)?.find(isWrote) ?? null, placeholder(len)]);
      }
      let bytes = 0;
      for (const alternatives of largest.files.values()) bytes += Math.max(0, ...alternatives.map((one) => (isWrote(one) ? one.len : 0)));
      return largest.files.size + largest.dirs.size <= OWNERSHIP_LIMITS.entries && bytes <= OWNERSHIP_LIMITS.bytes && Buffer.byteLength(recordText(largest, record.instance)) <= RECORD_LIMIT;
    };
    const lengthsOf = (changes: Map<string, Replacement>) => new Map([...changes].map(([file, item]): [string, number] => [file, item.bytes.length]));
    // Codex's manifest differs from the one a dry write gives only in its version, which grows by at most a few letters.
    const cleanLengths = lengthsOf(cleanReplace);
    if (codexTarget !== undefined) cleanLengths.set(CODEX_MANIFEST, codexTarget.length + 64);
    // Counting all changes together bounds every intermediate record, even when a file and a folder trade names.
    const updateHelpers = !helpersOverLimit && fitsRecord(
      [...cleanRemove, ...helperRemove],
      new Map([...cleanLengths, ...lengthsOf(helperReplace), ...lengthsOf(helperAdd)]),
      [...removeDirs, ...addDirs],
    );
    if (!updateHelpers && !fitsRecord(cleanRemove, cleanLengths)) throw new RouteChanged(name, "budget");
    for (const file of [...cleanRemove, ...cleanReplace.keys()]) todo.add(file);
    if (updateHelpers) {
      for (const file of [...helperRemove, ...helperReplace.keys(), ...helperAdd.keys()]) todo.add(file);
      for (const dir of [...removeDirs, ...addDirs]) todo.add(`${dir}/`);
    } else {
      notices.push(`Packdeck's generated plugin ${name}: Restore kept the published helper files apart from unreadable ones because updating them would exceed Packdeck's check limit. The next switch writes them`);
    }
    // Every entry still as the full check saw it, just before anything is changed.
    if (!unchangedSince(observed, check)) throw new RouteChanged(name, "foreign");
    if (rehearse) {
      // The copies the agents hold are compared with what the plugin would hold, as after a Restore.
      for (const [file, bytes] of target) kept?.set(file, nestedModes.has(file) ? digest(bytes) : bytes);
      return notices;
    }
    // One change of files: each removal, and each replacement written first under a fresh name beside its file. The fresh
    // names are kept in the record before any is created, so a Restore stopped before it records which file it made at one
    // leaves the next Restore a file it knows to leave alone, not one that makes the whole plugin unknown. All of the
    // changes are kept in the record as changing before the first is made, and as made once all are.
    const change = (removals: string[], replacements: Map<string, Replacement>) => {
      const names = new Map([...replacements.keys()].map((file) => [file, `${file}.${randomBytes(8).toString("hex")}.restore`]));
      for (const temp of names.values()) now.files.set(temp, ["maybe"]);
      try {
        save();
      } catch (error) {
        for (const temp of names.values()) now.files.delete(temp);
        throw error;
      }
      // Each fresh file from the moment it is created: the file the create made, once its handle saw it, and its version once
      // it was read back after the handle closed as the very bytes and permissions written, as that handle last saw it. A
      // fresh file without both is one cleanup cannot show is the file Packdeck wrote, so it is left and named.
      const temps = new Map<string, { temp: string; made?: Made; closing?: string }>();
      // Each fresh file taken as the one written, with what Packdeck wrote to it and its handle's last look.
      const written = new Map<string, { temp: string; wrote: Wrote; bytes: Buffer; last: fs.BigIntStats; mode: number }>();
      try {
        for (const [file, { bytes, mode: explicitMode }] of replacements) {
          const temp = names.get(file)!;
          const place = placeOf(temp);
          // A replacement keeps the permissions of the very file it replaces, unless a skill helper sets its source permissions.
          const was = actual.get(file);
          const mode = explicitMode !== undefined ? explicitMode : was === undefined ? 0o644 : Number(stillAt(placeOf(file), was.made).mode & 0o777n);
          inFolder(place);
          const openMode = explicitMode !== undefined ? (mode & 0o777) | 0o200 : mode;
          const fd = fs.openSync(place, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW ?? 0), openMode);
          const fresh: { temp: string; made?: Made; closing?: string } = { temp };
          temps.set(file, fresh);
          let last: fs.BigIntStats;
          try {
            fresh.made = madeOf(fs.fstatSync(fd, { bigint: true }));
            writeAll(fd, bytes);
            fs.fchmodSync(fd, mode);
            last = fs.fstatSync(fd, { bigint: true });
          } finally {
            fs.closeSync(fd);
          }
          // The fresh file is taken as the one written only when its name leads to the very file the create made, holding the
          // very bytes written, as the handle last saw it after the write.
          const version = writtenVersion(place, fresh.made, last, bytes, mode, inFolder);
          if (version === null || version !== mark(last)) throw new RouteChanged(name, "foreign");
          fresh.closing = version;
          observed.set(place, version);
          written.set(file, { temp, wrote: { sum: digest(bytes), len: bytes.length, made: fresh.made }, bytes, last, mode });
        }
        for (const [file, { temp, wrote }] of written) {
          now.files.set(temp, [wrote, null]);
          now.files.set(file, [...(actual.has(file) ? [actual.get(file)!] : [null]), wrote]);
        }
        for (const file of removals) now.files.set(file, [actual.get(file)!, null]);
        save();
        // From here what is in the plugin is no longer what it was, even before the first file is removed or replaced.
        changed = true;
      } catch (error) {
        // The record on disk lists the plugin as it was and the fresh names as ones that may hold a file, so the files made
        // there are removed again, each only while it is the one made, in the folder checked; one that cannot be is named,
        // and is left by a later Restore, which cannot take it for its own.
        for (const [file] of temps) now.files.set(file, actual.has(file) ? [actual.get(file)!] : []);
        for (const file of removals) now.files.set(file, [actual.get(file)!]);
        // A fresh file is removed only while it is the version read back as the one written; one that is not, or
        // that could not be looked at, is left as an entry Packdeck cannot show is its own, apart from one it could not remove.
        const own: string[] = [];
        const unchecked: string[] = [];
        for (const [file, { temp, made, closing }] of temps) {
          now.files.set(temp, ["maybe"]);
          if (now.files.get(file)?.length === 0) now.files.delete(file);
          const place = placeOf(temp);
          let verified = false;
          try {
            inFolder(place);
            const stat = fs.lstatSync(place, { bigint: true, throwIfNoEntry: false });
            if (stat === undefined) continue;
            verified = stat.isFile() && made !== undefined && isMade(made, stat) && closing !== undefined && mark(stat) === closing;
            if (!verified) unchecked.push(temp);
            else fs.unlinkSync(place);
          } catch {
            (verified ? own : unchecked).push(temp);
          }
        }
        const said = [
          ...(own.length > 0 ? [`Packdeck left ${own.join(", ")} in it, which it made there but could not remove`] : []),
          ...(unchecked.length > 0 ? [`Packdeck left ${unchecked.join(", ")} in it as ${unchecked.length === 1 ? "it is, an entry" : "they are, entries"} it could not show to be the ${unchecked.length === 1 ? "file" : "files"} it made there`] : []),
        ];
        if (said.length > 0 && error instanceof Error) {
          // What a later Restore does with these is left to that Restore's own checks, so only what is left is said.
          const whole = said.join("; ");
          // A refused record already says what it left of its own, which is kept beside these.
          if (error instanceof RouteChanged) {
            error.cleanup = error.cleanup === undefined ? whole : `${error.cleanup}; ${whole}`;
            error.changed = true;
          }
          else error.message += `; ${whole}`;
        }
        throw error;
      }
      for (const file of removals) {
        const place = placeOf(file);
        stillAt(place, actual.get(file)!.made);
        fs.unlinkSync(place);
        changed = true;
        made.push(`removed ${file}`);
        todo.delete(file);
        now.files.delete(file);
        actual.delete(file);
        observed.delete(place);
      }
      for (const [file, { temp, wrote, bytes, last, mode }] of written) {
        const place = placeOf(file);
        // The folders both names are in are checked first, so the last looks before the move are at the two files alone: the
        // file that is to take the name, then what the name holds now. A change in the moment between those looks and the
        // move is not seen; this is not a lock.
        inFolder(placeOf(temp));
        inFolder(place);
        versionAt(placeOf(temp), wrote.made);
        const was = actual.get(file);
        if (was !== undefined) versionAt(place, was.made);
        else if (fs.lstatSync(place, { throwIfNoEntry: false }) !== undefined) throw new RouteChanged(name, "foreign");
        fs.renameSync(placeOf(temp), place);
        changed = true;
        made.push(`${was === undefined ? "wrote" : "replaced"} ${file}`);
        todo.delete(file);
        now.files.delete(temp);
        now.files.set(file, [wrote]);
        actual.set(file, wrote);
        observed.delete(placeOf(temp));
        // Some volumes change a file's change time as it is renamed, so it is read back again under its own name, as the very
        // bytes and permissions written.
        const moved = writtenVersion(place, wrote.made, last, bytes, mode, inFolder);
        if (moved === null) throw new RouteChanged(name, "foreign");
        observed.set(place, moved);
      }
      save();
    };
    const changeHelpers = () => {
      if (helperRemove.length > 0 || helperReplace.size > 0) change(helperRemove, helperReplace);
      if (removeDirs.length > 0) {
        for (const dir of removeDirs) now.dirs.set(dir, [folders.get(placeOf(dir))!, "absent"]);
        save();
        for (const dir of removeDirs) {
          const place = placeOf(dir);
          const verified = folders.get(place)!;
          inFolder(place);
          const stat = fs.lstatSync(place, { bigint: true, throwIfNoEntry: false });
          if (stat === undefined || !stat.isDirectory() || !isMade(verified, stat)) throw new RouteChanged(name, "foreign");
          try {
            fs.rmdirSync(place);
          } catch (error) {
            if (["ENOTEMPTY", "EEXIST", "ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) throw new RouteChanged(name, "foreign");
            throw error;
          }
          changed = true;
          made.push(`removed ${dir}/`);
          todo.delete(`${dir}/`);
          now.dirs.delete(dir);
          folders.delete(place);
          observed.delete(place);
        }
        save();
      }
      if (addDirs.length > 0) {
        for (const dir of addDirs) now.dirs.set(dir, ["absent", null]);
        save();
        for (const dir of addDirs) {
          const place = placeOf(dir);
          inFolder(place);
          if (fs.lstatSync(place, { throwIfNoEntry: false }) !== undefined) throw new RouteChanged(name, "foreign");
          try {
            fs.mkdirSync(place);
          } catch (error) {
            if (["EEXIST", "ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) throw new RouteChanged(name, "foreign");
            throw error;
          }
          changed = true;
          made.push(`created ${dir}/`);
          todo.delete(`${dir}/`);
          inFolder(place);
          const stat = fs.lstatSync(place, { bigint: true, throwIfNoEntry: false });
          if (stat === undefined || !stat.isDirectory() || stat.ino === 0n) throw new RouteChanged(name, "foreign");
          if (fs.readdirSync(place).length !== 0) throw new RouteChanged(name, "foreign");
          const created = madeOf(stat);
          const after = fs.lstatSync(place, { bigint: true, throwIfNoEntry: false });
          if (after === undefined || !after.isDirectory() || !isMade(created, after)) throw new RouteChanged(name, "foreign");
          folders.set(place, created);
          observed.set(place, mark(after));
          now.dirs.set(dir, [created]);
        }
        save();
      }
      if (helperAdd.size > 0) change([], helperAdd);
    };
    // A helper write must not prevent cleaning this plugin, later profiles or the agents' settings. Only continue
    // while the route is still trusted and the last saved record accounts for any partial changes.
    if (cleanRemove.length > 0 || cleanReplace.size > 0) change(cleanRemove, cleanReplace);
    if (updateHelpers) {
      try {
        changeHelpers();
      } catch (error) {
        if (error instanceof RouteChanged || !recordKept) throw error;
        notices.push(`Packdeck's generated plugin ${name}: Restore could not finish updating the skill helper files: ${errorMessage(error)}. The next switch writes them`);
      }
    }
    // Codex's manifest last, with the version over everything else as it now stands, each file read as the very file the
    // record lists in the folders checked.
    if (codexTarget !== undefined) {
      const manifest = JSON.parse(codexTarget.toString("utf8")) as Record<string, unknown>;
      const bytes = Buffer.from(JSON.stringify({ ...manifest, version: `0.0.0-h${verifiedRead(() => versionOver(directory, actual, inFolder)).slice(0, 12)}` }, null, 2) + "\n");
      const before = actual.get(CODEX_MANIFEST);
      if (before === undefined || before.len !== bytes.length || before.sum !== digest(bytes)) {
        todo.add(CODEX_MANIFEST);
        change([], new Map([[CODEX_MANIFEST, { bytes }]]));
      }
    }
    const notAdded = (files: string[], why: string) => {
      if (files.length > 0) notices.push(`Packdeck's generated plugin ${name}: Restore did not add ${files.length === 1 ? "the file" : "the files"} ${files.join(", ")}, ${why}`);
    };
    notAdded(added.filter((file) => !unread.switchedOff.has(file)), "which this profile gained since the plugin was published; the next switch writes them");
    for (const what of new Set(unread.switchedOff.values())) notAdded(added.filter((file) => unread.switchedOff.get(file) === what), `since the published plugin was already without ${what}, which was switched off; the next skill or profile switch writes ${what} into it`);
    if (kept) {
      let copied = 0;
      for (const [file, wrote] of [...actual].sort(([one], [other]) => (one < other ? -1 : one > other ? 1 : 0))) {
        const text = MANIFESTS.includes(file) || PROFILE_TEXT_FILE.test(file);
        const bytes = file === CODEX_MANIFEST ? verifiedRead(() => readChecked(placeOf(file), wrote, inFolder)) : target.get(file);
        if (text && bytes !== undefined) kept.set(file, bytes);
        else if (isSkillHelper(file)) {
          copied += wrote.len;
          kept.set(file, copied > SOURCE_LIMITS.bytes ? "over the verification limit" : wrote.sum);
        } else kept.set(file, wrote.sum);
      }
    }
  } catch (error) {
    // A stopped Restore says what it had already changed apart from what it had not, and still names the files it left. What
    // it changed it knows; whether the record and the plugin still agree once it stopped, and so whether a later Restore can
    // finish the plugin, only that later Restore's own check finds out, so that is said as not known, never promised.
    if (error instanceof Error) {
      const record = recordKept
        ? "; the record Packdeck last saved lists those changes, and whether a later Restore can finish the plugin is not known until that Restore checks it"
        : "; Packdeck could not confirm that its record on disk lists those changes, so whether a later Restore can finish the plugin is not known until that Restore checks it";
      const said = [
        ...(changed ? [`Packdeck had already ${made.length > 0 ? made.join(", ") : "written its replacements beside the files they replace"} in it${todo.size > 0 ? ` and had not yet changed ${[...todo].join(", ")}` : ""}${record}`] : []),
        ...(leftNotice === undefined ? [] : [leftNotice]),
      ];
      if (said.length > 0) {
        if (error instanceof RouteChanged) {
          error.cleanup = [...said, ...(error.cleanup === undefined ? [] : [error.cleanup])].join("; ");
          if (changed) error.changed = true;
        }
        else error.message += `; ${name}: ${said.join("; ")}`;
      }
    }
    throw error;
  } finally {
    fs.closeSync(held.handle);
  }
  return notices;
}

// A command and its Codex translation can survive independently. Match just the requested files to the
// publication, rather than losing both agents when the other one's file has changed.
export function publishedPluginReader(home: string, slug: string) {
  const base = resolvedPlace(home);
  if (base === null) throw new PackdeckError(`${home} is reached through a link or could not be checked`, "REFUSED");
  const folder = path.join(base, "generated", "marketplace", "plugins", slug);
  const checkBase = plainUnder(base);
  const check = (place: string) => {
    if (resolvedPlace(home) !== base) throw new PackdeckError(`${home} is reached through a link or could not be checked`, "REFUSED");
    checkBase(place);
  };
  const record = loadPublished(base, slug, check);
  const stat = routeLeaf(folder, base);
  if (resolvedPlace(home) !== base) throw new PackdeckError(`${home} is reached through a link or could not be checked`, "REFUSED");
  if (!record || !stat || !sameInstance(record.instance, stat)) throw new PackdeckError(`Cannot verify the published plugin ${slug}`);
  return (file: string): Buffer | undefined => {
    const versions = record.files.get(file);
    if (!versions) return undefined;
    const [wrote] = versions;
    if (versions.length !== 1 || !isWrote(wrote) || wrote.len > SOURCE_LIMITS.bytes) throw new PackdeckError(`Cannot verify ${file} in ${slug}`);
    return readChecked(path.join(folder, file), wrote, check);
  };
}

export type ProfileFilePreview = { files: Map<string, Buffer>; enabled: (agent: "claude" | "codex" | "grok") => boolean };

// Use the publisher's name claims, command selection and skill exclusions for a switch preview, without publishing it.
export function profileFilePreview(home: string, homes: Homes, profiles: Profile[], packs: PackRecord[], approvals: Approval[], inventory: Inventory, switches: SkillSwitch[], readSettings?: SettingsReader) {
  const settings = loadSettings(home);
  const mode = settings.grokDedupeMode ?? "smart-omission";
  const options = { homes: withoutBlockedHomes(homes), allowRoots: entityAllowRoots(homes) };
  const state = loadState(home);
  const next = settingsAfterSwitches(home, options, state, packs, switches, mode, undefined, readSettings);
  const { bySlug, claudePdSlugs } = buildApplyDedupePlan(home, homes, profiles, packs, approvals, inventory, switches, mode, next);
  const takeovers = discoverTakeovers(options.homes, packs, readSettings);
  // Grok decides each on slug independently. Audit existing folders once, not once per candidate switch.
  const grok = !options.homes.inactiveAgents?.includes("grok") && isFolder(homes.grok)
    ? draftGrokEnabled(options, state, profiles.map((p) => ({ ...p, on: true })), claudePdSlugs)
    : new Map<string, boolean>();
  return (profile: Profile): ProfileFilePreview => {
    const files = new Map<string, Buffer>();
    const slug = pluginSlug(profile.name);
    const on = { ...profile, on: true };
    const switched = profiles.map((p) => p.name === profile.name ? on : p);
    writeProfilePlugin(home, on, packs, approvals, inventory, files, undefined, undefined, home, undefined, switches, undefined, bySlug.get(slug), undefined, homes, options.allowRoots);
    const enabled: ProfileFilePreview["enabled"] = (agent) => {
      if (options.homes.inactiveAgents?.includes(agent)) return false;
      if (agent === "grok") return grok.get(slug) === true;
      return desiredPlugins(agent, switched, takeovers, settings.singleSkillSwitch === "on").get(`${slug}@packdeck`) === true;
    };
    return { files, enabled };
  };
}

// A file's bytes, read only as the very file the record lists and only when they are what it says. The bytes returned are
// the very bytes whose digest was checked, read once, from a version of the file the handle saw unchanged before and after
// the read, and the name still leads to that version after they are read; a change to it after that look is not seen.
function readChecked(place: string, wrote: Wrote, check: (place: string) => unknown): Buffer {
  const refused = () => new PackdeckError(`${place} is not the file Packdeck's record lists`);
  check(place);
  const fd = fs.openSync(place, OPEN_PLAIN);
  try {
    const opened = fs.fstatSync(fd, { bigint: true });
    if (!opened.isFile() || !isMade(wrote.made, opened) || opened.size !== BigInt(wrote.len)) throw refused();
    check(place);
    // One byte more than the record lists, so a file that grew is seen.
    const bytes = Buffer.alloc(wrote.len + 1);
    let got = 0;
    for (let n = fs.readSync(fd, bytes, 0, bytes.length, 0); n > 0 && got + n <= wrote.len; n = got < bytes.length ? fs.readSync(fd, bytes, got, bytes.length - got, got) : 0) got += n;
    if (got !== wrote.len || digest(bytes.subarray(0, got)) !== wrote.sum) throw refused();
    check(place);
    const after = fs.lstatSync(place, { bigint: true, throwIfNoEntry: false });
    if (mark(fs.fstatSync(fd, { bigint: true })) !== mark(opened) || after === undefined || !after.isFile() || !isMade(wrote.made, after) || mark(after) !== mark(opened)) throw refused();
    return bytes.subarray(0, wrote.len);
  } finally {
    fs.closeSync(fd);
  }
}

// The version Codex's manifest names, over every other file of a plugin in name order, as the writer takes it over its
// staged plugin: each file's name, length and bytes, read as the very file the record lists.
function versionOver(directory: string, files: Map<string, Wrote>, check: (place: string) => unknown): string {
  const hash = createHash("sha256");
  for (const [file, wrote] of [...files].sort(([one], [other]) => (one < other ? -1 : one > other ? 1 : 0))) {
    if (file === CODEX_MANIFEST || /(?:^|\/)(?:\.git|node_modules)\//.test(file)) continue;
    hash.update(`${file}\0${wrote.len}\0`).update(readChecked(path.join(directory, ...file.split("/")), wrote, check));
  }
  return hash.digest("hex");
}

// A folder's number tells it apart from a folder made later only while the folder is held open: some volumes give a folder
// made just after one is deleted the deleted folder's number, but a folder still open keeps its number. So the number
// relied on is read here from the open handle, which the caller keeps and must see again at the name in an accepted look
// before trusting it. A folder swapped in between the caller's look and this open can carry the look's number too, so its
// creation and change times must also be the ones that look saw: a folder made since then has later ones, unless both
// fall within one tick of the volume's clock, which no check short of a lock can tell apart. null when it cannot be opened
// or does not match, so the caller leaves the name as it is. Nonblocking and not following a link, so a FIFO or link put at
// the name is refused rather than waited on or followed.
function holdFolder(place: string, saw: fs.BigIntStats | "absent" | undefined): { handle: number; identity: string } | null {
  if (saw === undefined || saw === "absent") return null;
  let handle: number;
  try {
    handle = fs.openSync(place, fs.constants.O_RDONLY | (fs.constants.O_DIRECTORY ?? 0) | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
  } catch {
    return null;
  }
  try {
    const seen = fs.fstatSync(handle, { bigint: true });
    if (seen.isDirectory() && seen.ino !== 0n && seen.dev === saw.dev && seen.ino === saw.ino && seen.birthtimeNs === saw.birthtimeNs && seen.ctimeNs === saw.ctimeNs) return { handle, identity: `${seen.dev}:${seen.ino}` };
  } catch {
    // Not checked, so not held.
  }
  fs.closeSync(handle);
  return null;
}

// Why Restore left a generated plugin as it is: its way from Packdeck's home is a link or could not be checked, the home
// moved, or the folder at its name could not be held, or verified, as the plugin Packdeck's record says it published there,
// or that record changed since Restore read it.
type RouteCause = "link" | "moved" | "unchecked" | "held" | "foreign" | "budget" | "record";
const ROUTE_CAUSES: Record<RouteCause, string> = {
  link: "reached through a link or its route could not be checked",
  moved: "Packdeck's home has moved",
  unchecked: "Packdeck's home could not be resolved",
  held: "the folder at its name could not be held open as the one Packdeck looked at",
  foreign: "the folder at its name does not match Packdeck's record of the plugin it published there",
  budget: "the folder at its name holds more than Packdeck checks before it changes a plugin",
  record: "Packdeck's record of the plugin it published there is not the one Restore read, or is no longer in the folder it was read from",
};
class RouteChanged extends PackdeckError {
  readonly slug: string;
  readonly cause: RouteCause;
  cleanup?: string;
  // True once Restore had changed the plugin's folder before it refused, so the plugin is not said to be left as it was.
  changed = false;
  constructor(slug: string, cause: RouteCause = "link") {
    super(`${slug} was not written: ${ROUTE_CAUSES[cause]}`);
    this.slug = slug;
    this.cause = cause;
  }
}

// Which agents each skill in a profile's generated plugin goes to while the saved switches cannot be read, error saying why:
// the ones that had it in the plugin Packdeck's record says it published last, so a plugin written again for a yes taken
// back does not bring a switched-off skill back. unknown is the error when Packdeck cannot work that out: the profile holds a
// saved copy, whose agents only the switches choose, there is no record (which unrecorded says), or a recorded skill file
// cannot be matched back to one skill in the profile.
function withoutSwitches(home: string, profile: Profile | undefined, packs: PackRecord[], error: string | undefined, plan: ProfilePluginDedupe | undefined, inventory?: Inventory): { dedupe?: WriteDedupe; unknown?: string; unrecorded?: true } {
  if (profile === undefined || error === undefined) return { dedupe: plan };
  const active = profile.on ? profile : availableMembers(profile, packs, true);
  const skills: SkillRecord[] = [];
  const seenDirs = new Set<string>();
  for (const skill of pluginSkills(active, packs)) {
    const key = path.resolve(skill.directory);
    if (seenDirs.has(key)) continue;
    seenDirs.add(key);
    skills.push(skill);
  }
  if (skills.length === 0) return { dedupe: plan };
  if (skills.some((skill) => isSavedCopy(packs.find((pack) => pack.id === skill.packId), skill.name))) return { unknown: error };
  const slug = pluginSlug(profile.name);
  const base = resolvedPlace(home);
  if (base === null) return { unknown: error, unrecorded: true };
  let record: Published | null = null;
  try { record = loadPublished(base, slug, plainUnder(base)); } catch { /* A record that cannot be reached is none. */ }
  if (record === null) return { unknown: error, unrecorded: true };
  const { files } = record;
  const wroteAt = (rel: string): Wrote[] => (files.get(rel) ?? []).filter(isWrote);

  // Translated command-skills can sit in codex-skills/ or antigravity-skills/ under a switched-off skill's name.
  // Verify the plugin's command record against the published digest so only Packdeck's own list is trusted.
  let commandSkillFiles: Set<string> | null = null;
  const commandRecordWrote = wroteAt(COMMANDS_RECORD);
  if (commandRecordWrote.length === 0) {
    commandSkillFiles = new Set();
  } else {
    try {
      const recordFile = path.join(base, "generated", "marketplace", "plugins", slug, COMMANDS_RECORD);
      const seen = fs.lstatSync(recordFile, { bigint: true, throwIfNoEntry: false });
      if (seen?.isFile() && seen.size <= BigInt(RECORD_LIMIT)) {
        const bytes = readPlain(recordFile, base, seen, (fd) => fs.readFileSync(fd));
        if (commandRecordWrote.some((one) => one.sum === digest(bytes))) {
          const parsed = JSON.parse(bytes.toString("utf8")) as { commands?: unknown };
          if (Array.isArray(parsed.commands)) {
            commandSkillFiles = new Set(parsed.commands.flatMap((item) =>
              item && typeof item === "object" && typeof (item as { skillFile?: unknown }).skillFile === "string"
                ? [(item as { skillFile: string }).skillFile]
                : []));
          }
        }
      }
    } catch { /* Withheld or unreadable plugin folder; fall back to matching offered command-skill digests below. */ }
  }

  let commandSumsCache: Map<string, Set<string>> | null = null;
  const commandSums = (): Map<string, Set<string>> => {
    if (commandSumsCache !== null) return commandSumsCache;
    commandSumsCache = new Map();
    const wholePackIds = new Set(active.members.filter(isWholePackMember).map((member) => member.packId));
    const selectedCommandMembers = active.members.filter((member) => member.kind === "command");
    const candidatePackIds = [...new Set([...wholePackIds, ...selectedCommandMembers.filter((member) => !member.packId.startsWith("installed:")).map((member) => member.packId)])];
    const allowPackageRunners = packageRunnersAllowed(home);
    const inv = inventory ?? new Map();
    for (const packId of candidatePackIds) {
      const pack = packs.find((item) => item.id === packId);
      if (!pack) continue;
      const filesRoot = packFilesRoot(home, pack.id);
      const isWhole = wholePackIds.has(pack.id);
      for (const parts of packParts(filesRoot, pack, inv, { allowPackageRunners })) {
        const rootRel = path.relative(filesRoot, parts.root).split(path.sep).join("/") || ".";
        for (const found of parts.commands) {
          const selected = isWhole || selectedCommandMembers.some((member) =>
            member.packId === pack.id && (member.memberId
              ? member.memberId === libraryCommandId(pack.id, rootRel, found.file)
              : member.memberName?.toLowerCase() === found.name.replace(/\.md$/i, "").toLowerCase()));
          if (!selected || !found.written) continue;
          const offered = commandSkill({ ...found, bytes: found.written });
          if (!offered) continue;
          const set = commandSumsCache.get(offered.name) ?? new Set<string>();
          set.add(digest(offered.text));
          commandSumsCache.set(offered.name, set);
        }
      }
    }
    return commandSumsCache;
  };

  const skillSumsCache = new Map<string, Set<string> | null>();
  const skillSums = (skill: SkillRecord): Set<string> | null => {
    const key = path.resolve(skill.directory);
    if (skillSumsCache.has(key)) return skillSumsCache.get(key)!;
    try {
      const raw = readSkillText(skill);
      const sums = new Set([digest(raw)]);
      const gated = gateFrontMatter(raw);
      if (gated) sums.add(digest(gated.bytes));
      skillSumsCache.set(key, sums);
      return sums;
    } catch {
      skillSumsCache.set(key, null);
      return null;
    }
  };

  // Keep dedupe omissions already planned for this profile so damaged switches never re-introduce shadowed copies.
  const omitSkills = new Map([...(plan?.omitSkills ?? [])].map(([key, set]) => [key, new Set(set)]));
  const omitFor = (skill: SkillRecord, harness: (typeof COPY_HARNESSES)[number]) => {
    const key = path.resolve(skill.directory);
    const set = omitSkills.get(key) ?? new Set<(typeof COPY_HARNESSES)[number]>();
    set.add(harness);
    omitSkills.set(key, set);
  };

  const byLink = new Map<string, SkillRecord[]>();
  for (const skill of skills) {
    const fold = skillLinkName(skill.name).toLowerCase();
    const group = byLink.get(fold) ?? [];
    group.push(skill);
    byLink.set(fold, group);
  }

  for (const [fold, group] of byLink) {
    const kept = new Map(group.map((skill) => [path.resolve(skill.directory), new Set<(typeof COPY_HARNESSES)[number]>()]));
    const links = [...new Set(group.map((skill) => skillLinkName(skill.name)))];
    for (const harness of COPY_HARNESSES) {
      for (const link of links) {
        const candidates = group.filter((skill) => skillLinkName(skill.name) === link);
        for (const folder of ["skills", `${harness}-skills`]) {
          const rel = `${folder}/${link}/SKILL.md`;
          const entries = wroteAt(rel);
          if (entries.length === 0) continue;
          const scopedCommandSlot = folder !== "skills" && (harness === "codex" || harness === "antigravity");
          if (scopedCommandSlot) {
            if (commandSkillFiles !== null) {
              if (commandSkillFiles.has(rel)) continue;
            } else {
              const cmdDigests = commandSums().get(link.toLowerCase());
              const isCmd = cmdDigests !== undefined && entries.some((one) => cmdDigests.has(one.sum));
              const matchingSkills = candidates.filter((skill) => {
                const sums = skillSums(skill);
                return sums !== null && entries.some((one) => sums.has(one.sum));
              });
              if (isCmd && matchingSkills.length === 0) continue;
              if (isCmd || matchingSkills.length !== 1) return { unknown: error };
              kept.get(path.resolve(matchingSkills[0].directory))!.add(harness);
              continue;
            }
          }
          if (group.length === 1) {
            kept.get(path.resolve(candidates[0].directory))!.add(harness);
            continue;
          }
          const matching = candidates.filter((skill) => {
            const sums = skillSums(skill);
            return sums !== null && entries.some((one) => sums.has(one.sum));
          });
          if (matching.length !== 1) return { unknown: error };
          kept.get(path.resolve(matching[0].directory))!.add(harness);
        }
      }
    }
    for (const skill of group) {
      const had = kept.get(path.resolve(skill.directory))!;
      for (const harness of COPY_HARNESSES) if (!had.has(harness)) omitFor(skill, harness);
    }
    if (group.length > 1) {
      // Of two copies in one folder root the writer keeps the first, which need not be the one published.
      const claimedRoots = new Set<string>();
      for (const skill of group) {
        const omitted = omitSkills.get(path.resolve(skill.directory));
        const finalHarnesses = COPY_HARNESSES.filter((harness) => !omitted?.has(harness));
        if (finalHarnesses.length === 0) continue;
        const roots = finalHarnesses.length === COPY_HARNESSES.length ? ["skills"] : finalHarnesses.map((h) => `${h}-skills`);
        for (const root of roots) {
          const slot = `${root}/${fold}`;
          if (claimedRoots.has(slot)) return { unknown: error };
          claimedRoots.add(slot);
        }
      }
    }
  }
  const previousOmissions = new Map(record.leftOut?.map((item) => [item.directory, item]));
  return { dedupe: { omitHooks: new Map(), askHooks: new Map(), omitAgents: new Map(), ...plan, omitSkills, previousOmissions } };
}

// Rewrites each generated plugin already written with these yeses, without touching agent settings.
// Saved switches that cannot be read do not keep a part whose yes was taken back in a plugin: every plugin they do not
// decide is still rewritten, and the others are left and named. Restore, which reads them before it writes, stops instead.
// kept, which only restore asks for, receives per plugin name every file the plugin was written with: the text of its
// manifests, commands, subagents and skill instructions, and the digest of every other file.
// With route given, which only restore gives, with no yes, each plugin is changed in place by restorePlugin; a plugin
// whose route is not plain, or that Packdeck cannot verify as the one it published, is skipped and its name put in
// skipped, and the others are still changed. With notices given there, each plugin's notices go into it as that plugin is
// done, so a later plugin's failure does not lose them. writes is for a change that may be put back, never beside a route.
// Only withdrawal can rebuild without the installed-copy history: leaving an unapproved hook in a generated plugin would still let an agent run it.
export function writeProfilePlugins(configured: string, approvals: Approval[], inventory: Inventory = new Map(), kept?: Map<string, Map<string, Buffer | string>>, route?: { allows: (slug: string, place?: string, seen?: RouteSeen) => RouteCause | null; absent: (slug: string) => boolean; skipped: string[]; unverified?: string[]; unfinished?: string[]; notices?: string[]; profiles?: Profile[]; rehearse?: boolean }, homes?: Homes, writes?: PluginWrites & { withdrawalState?: StateFile }, grokOverridesOut?: Map<string, GrokPluginOverrides>, writtenSlugs?: Set<string>): string[] {
  const destination = publicationHome(configured, route ? configured : writes?.base);
  const home = destination.base;
  const packs = publicationPacks(home, homes?.packdeck ?? configured);
  const { switches, error }: ReturnType<typeof readSwitches> = route ? { switches: loadSwitches(home) } : readSwitches(home);
  const profileList = route?.profiles ?? loadProfiles(home);
  const grokMode: GrokDedupeMode = loadSettings(home).grokDedupeMode ?? "smart-omission";
  const dedupePlan = homes ? buildApplyDedupePlan(home, homes, profileList, packs, approvals, inventory, switches, grokMode, undefined, undefined, route ? undefined : writes?.withdrawalState) : null;
  const plugins = path.join(home, "generated", "marketplace", "plugins");
  // Withdrawals and hook switches (no change to put back) still rewrite every plain plugin and leave each linked one
  // named; grants and rollbacks (changed or only given) refuse immediately before writing any plugin.
  const keepGoing = !route && !pluginWriteActive() && writes?.changed === undefined && writes?.only === undefined;
  let plain: ((place: string) => void) | null = null;
  if (!route && !pluginWriteActive()) {
    try {
      plain = plainLibrary(home);
      plain(plugins);
    } catch (routeError) {
      if (!keepGoing) throw routeError;
      return [`Packdeck left ${plugins} as it is: ${errorMessage(routeError)}`];
    }
  }
  const skippedLinks = new Map<string, string>();
  // Under a route, only a plugin confirmed absent on a plain route is left out: a dangling link, an unreadable path or
  // a missing leaf below a link is checked, and skipped by name when it is not plain, never taken for a plugin that was
  // never written.
  const targets = profileList.filter((profile) => {
    const slug = pluginSlug(profile.name);
    if (!route) {
      if (writes?.only?.has(slug) === false) return false;
      if (plain !== null) {
        const place = path.join(plugins, slug);
        try {
          plain(place);
          if (!pathExists(place)) return false;
          plain(`${place}.next`);
          return true;
        } catch (routeError) {
          if (!keepGoing) throw routeError;
          skippedLinks.set(slug, errorMessage(routeError));
          return true;
        }
      }
      return fs.existsSync(path.join(plugins, slug));
    }
    return !route.absent(slug);
  });
  const copiesBefore = !route && homes && writes?.only === undefined ? desktopSavedCopies(home, homes, profileList) : null;
  const effects = targets.flatMap((profile) => {
      const slug = pluginSlug(profile.name);
      const linkProblem = skippedLinks.get(slug);
      if (linkProblem !== undefined) return [`Packdeck left ${path.join(plugins, slug)} as it is: ${linkProblem}`];
      const refused = route?.allows(slug) ?? null;
      if (route && refused !== null) {
        route.unverified?.push(path.join(home, "generated", "marketplace", "plugins", slug));
        route.skipped.push(`${slug} (${ROUTE_CAUSES[refused]})`);
        return [];
      }
      const { dedupe, unknown } = withoutSwitches(home, profile, packs, error, dedupePlan?.bySlug.get(slug), inventory);
      if (unknown !== undefined) return [`Packdeck left ${path.join(home, "generated", "marketplace", "plugins", slug)} as it is: ${unknown}`];
      const files = kept ? new Map<string, Buffer | string>() : undefined;
      if (files) kept?.set(slug, files);
      try {
        if (route) {
          const said = restorePlugin(home, profile, packs, inventory, files, (place, seen) => route.allows(slug, place, seen), switches, dedupe, homes, route.rehearse);
          if (!route.notices) return said;
          route.notices.push(...said);
          return [];
        }
        const said = writeProfilePlugin(home, profile, packs, approvals, inventory, undefined, files, undefined, destination, undefined, switches, writes?.changed, dedupe, grokOverridesOut, homes, undefined, writes?.leftOut && { notices: writes.leftOut, places: [] });
        writtenSlugs?.add(slug);
        return said;
      } catch (error) {
        // Any other failure stops the rewrite part way through this plugin; Restore then names the whole generated
        // plugins folder as not finished, so this plugin is not said to be left as it was.
        if (!(route && error instanceof RouteChanged)) throw error;
        (error.changed ? route.unfinished : route.unverified)?.push(path.join(home, "generated", "marketplace", "plugins", slug));
        kept?.delete(slug);
        route.skipped.push(`${slug} (${ROUTE_CAUSES[error.cause]}${error.cleanup === undefined ? "" : `; ${error.cleanup}`})`);
        return [];
      }
    });
  if (copiesBefore !== null) {
    effects.push(...newlyBehindSavedCopyEffects(
      copiesBefore,
      desktopSavedCopies(home, homes!, profileList),
      packs.flatMap((pack) => pack.skills.map((skill) => skill.name)),
    ));
  }
  return effects;
}

// Writes the saved profiles again after a switch of a person's own hook. An agent that loads a hook from its own settings
// gets no second copy of it from a profile, so that switch changes what the profiles' plugins hold. The switch stands on
// its own: profiles that cannot be written do not undo it, and a line in effects says so. With no profile on, only the
// plugins are written, since apply() would put Packdeck's marketplace into the settings of someone who never switched a
// profile on.
export function applyAfterHookSwitch(home: string, options: ApplyOptions): Pick<ApplyReport, "effects" | "commands"> {
  try {
    const profiles = loadProfiles(home);
    if (profiles.length === 0) return { effects: [], commands: [] };
    const approvals = loadApprovals(home);
    // Only a yes puts a pack's hook in a plugin, so without one no plugin changes.
    if (approvals.length === 0) return { effects: [], commands: [] };
    if (profiles.some((profile) => profile.on)) return apply(home, options);
    const inventory: Inventory = new Map();
    return { effects: [...writeProfilePlugins(home, approvals, inventory, undefined, undefined, options.homes), ...stillActive(home, options.homes, approvals, inventory)], commands: [] };
  } catch (error) {
    return { effects: [`The switch went through, but Packdeck could not write the saved profiles again: ${errorMessage(error)}`], commands: [] };
  }
}

// Takes away each generated plugin whose profile was deleted or renamed. Nothing writes such a plugin again, and Claude
// Code runs the hooks it holds once a person turns it on there, whatever yeses stand. Called when a yes is taken back and
// by Restore, never by a switch. Returns a line for each plugin removed or left. A failure is named and does not stop the
// caller, except inside a change set, which has to roll back a removal it began. A file added to a plugin while it is
// checked is seen by one more look just before the plugin moves; like Restore's, that look is not a lock.
export function removeOrphanPlugins(home: string, profiles: Profile[] = loadProfiles(home), allows?: (slug: string, place: string) => RouteCause | null, run?: RestoreRun, unverified?: string[]): string[] {
  const base = placeKey(home);
  const plugins = path.join(base, "generated", "marketplace", "plugins");
  const plain = plainUnder(base);
  const route = (slug: string, place: string): RouteCause | null => {
    if (allows) return allows(slug, place);
    try {
      plain(place);
      return null;
    } catch {
      return "link";
    }
  };
  let names: string[];
  try {
    const cause = route("", plugins);
    if (cause !== null) throw new RouteChanged("", cause);
    names = fs.readdirSync(plugins);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    const why = error instanceof RouteChanged ? ROUTE_CAUSES[error.cause] : errorMessage(error);
    run?.note("kept", "plugins of deleted or renamed profiles", plugins, why);
    const line = `Packdeck did not look for plugins of deleted profiles in ${plugins}: ${why}`;
    if (!run?.dry) {
      unverified?.push(plugins);
      run?.leftover({ kind: "unverified", folder: plugins }, line);
    }
    return [line];
  }
  const used = new Set(profiles.map((profile) => pluginSlug(profile.name)));
  const orphans = names.filter((name) => isPluginSlug(name) && !used.has(name));
  if (orphans.length === 0) return [];
  const named = (slug: string) => `Packdeck's plugin ${slug}, left from a deleted or renamed profile`;
  const removing = (slug: string) => run?.note("removed", named(slug), path.join(plugins, slug));
  const keeping = (slug: string, why: string) => run?.note("kept", named(slug), path.join(plugins, slug), `${why}, so it may still hold hooks or tool servers`);
  const leftLine = (slug: string, cause: RouteCause) => {
    const folder = path.join(plugins, slug);
    keeping(slug, ROUTE_CAUSES[cause]);
    const line = `Packdeck left ${folder} as it is: no profile uses it any more, but ${ROUTE_CAUSES[cause]}, so it may still hold hooks or tool servers`;
    if (!run?.dry) {
      unverified?.push(folder);
      run?.leftover({ kind: "unverified", folder }, line);
    }
    return line;
  };
  if (run?.dry) {
    return orphans.flatMap((slug) => {
      const cause = orphanTrouble(base, slug, path.join(plugins, slug), (place) => {
        const refused = route(slug, place);
        if (refused !== null) throw new RouteChanged(slug, refused);
      }, new Map());
      if (cause !== null) return [leftLine(slug, cause)];
      removing(slug);
      return [];
    });
  }
  return changeForUndo(base, path.join(base, "generated"), () => orphans.map((slug) => {
    const folder = path.join(plugins, slug);
    const left = (cause: RouteCause) => leftLine(slug, cause);
    const check = (place: string) => {
      const refused = route(slug, place);
      if (refused !== null) throw new RouteChanged(slug, refused);
    };
    const observed = new Map<string, string>();
    const cause = orphanTrouble(base, slug, folder, check, observed);
    if (cause !== null) return left(cause);
    const confirm = () => {
      if (!unchangedSince(observed, check)) throw new RouteChanged(slug, "foreign");
    };
    if (pluginWriteActive()) {
      replacePluginPath(folder, undefined, { confirm });
      replacePluginPath(publishedRecord(base, slug));
    } else {
      // Moved out of the marketplace in one step: a folder deleted in place and stopped part way no longer matches its
      // record, so no later run would take the rest.
      const aside = path.join(base, "generated", `.${slug}.removed-${randomBytes(6).toString("hex")}`);
      try {
        confirm();
        fs.renameSync(folder, aside);
      } catch (error) {
        if (error instanceof RouteChanged) return left(error.cause);
        keeping(slug, `Packdeck could not remove it (${errorMessage(error)})`);
        const line = `Packdeck could not remove ${folder}, which no profile uses any more (${errorMessage(error)}), so it may still hold hooks or tool servers`;
        unverified?.push(folder);
        run?.leftover({ kind: "unverified", folder }, line);
        return line;
      }
      try {
        replacePluginPath(publishedRecord(base, slug));
        removeTree(aside, true);
      } catch (error) {
        removing(slug);
        const line = `Packdeck took ${folder}, which no profile uses any more, out of its marketplace but could not delete all of it (${errorMessage(error)}); what is left is in ${aside}, where no agent looks for plugins`;
        run?.leftover({ kind: "unverified", folder: aside }, line);
        return line;
      }
    }
    removing(slug);
    return `Packdeck removed ${folder}, the plugin it generated for a profile that was deleted or renamed`;
  }));
}

// Whether a path is a plugin output an agent may load: a generated plugin's folder, or a folder in Grok Build's plugins.
export function pluginOutput(home: string, options: ApplyOptions, file: string): boolean {
  const place = path.resolve(file);
  if (path.dirname(place) === path.join(home, "generated", "marketplace", "plugins")) return true;
  const grok = grokPluginsFolder(options);
  return !("refusal" in grok) && path.dirname(place) === grok.folder;
}

// Maps a path spelled beneath root onto base (root's resolved directory), without following any link below root.
function underResolved(root: string, base: string, place: string): string | null {
  const fullRoot = path.resolve(root);
  const fullPlace = path.resolve(place);
  if (fullPlace === fullRoot) return base;
  const sep = fullRoot.endsWith(path.sep) ? fullRoot : fullRoot + path.sep;
  if (!fullPlace.startsWith(sep)) return null;
  return path.join(base, fullPlace.slice(sep.length));
}

function savedAsWritten(home: string, saved: string, slug: string, folder: string): boolean {
  const homeBase = resolvedPlace(home);
  if (homeBase === null) return false;
  const savedPath = underResolved(home, homeBase, saved) ?? underResolved(homeBase, homeBase, saved);
  if (savedPath === null) return false;
  const folderPath = underResolved(saved, savedPath, folder);
  if (folderPath === null) return false;
  return publishedAsWritten(homeBase, slug, folderPath, plainUnder(homeBase), savedPath) && resolvedPlace(home) === homeBase;
}

// Whether a plugin folder in a saved copy of the generated folder is one Packdeck published: the very folder its record in that
// copy names, with the contents the record lists. Anything else there is not Packdeck's to take out.
export function savedPluginPublished(home: string, saved: string, slug: string, folder: string): boolean {
  return savedAsWritten(home, saved, slug, folder);
}

// Whether a saved plugin folder Packdeck cannot vouch for still lists a part that has no standing yes: it is then kept off every
// live path rather than put back, since nothing shows its payload is the one that was approved.
export function savedPluginUnsafe(home: string, saved: string, slug: string, folder: string, withdrawn: string[] | "all" = []): boolean {
  if (savedAsWritten(home, saved, slug, folder)) return false;
  try {
    const source = folderSource(folder);
    const record = source.read(PARTS_RECORD);
    // A manifest alone is inert, so the empty-payload route comparison (which names every manifest as pointing elsewhere)
    // is not applied: only an unreadable place, a hook or tool server declaration, or a file under parts/ is payload. A command
    // or skill file a manifest routes to, with no executable declaration, is not itself payload.
    const payload = () => {
      const read = readPayload(source);
      return read.unreadable.length > 0 || read.declarations.length > 0 || read.files.size > 0;
    };
    // Without a parts list, any hook or tool server in the folder is unverified payload.
    if (record === null) return payload();
    if (record === "unreadable") return true;
    const { parts } = JSON.parse(record.toString("utf8")) as { parts?: { id: string; hash: string }[] };
    if (!Array.isArray(parts)) return true;
    // The yeses standing now, less the ones the interrupted write's record says were taken back, even if the ledger was not written.
    const standing = new Set(loadApprovals(home).filter(({ id }) => withdrawn !== "all" && !withdrawn.includes(id)).map(({ id, hash }) => `${id}\0${hash}`));
    if (!parts.every((part) => standing.has(`${part.id}\0${part.hash}`))) return true;
    // A parts list says which yeses the plugin was made from, not that its hooks and tool servers are still those: an edited
    // folder with executable content stays unverified. A bare manifest has none.
    return payload();
  } catch { return true; }
}

// After a rollback finished with yeses withdrawn meanwhile, the plugin outputs it did not put back are made again from the
// yeses that stand, and the rest are checked, before the recovery record is cleared. It runs inside the recovery's own
// recorded write. A generated plugin that was not withheld is touched only when its published record names that very folder
// with the contents the record lists, and a Grok Build folder is copied only from a generated plugin that pass positively
// built or verified, with the contents it saw; anything else is left as it is and named in what it returns.
export function refreshAfterWithdrawal(home: string, options: ApplyOptions, withheld: string[] = []): string[] {
  const homeBase = resolvedPlace(home);
  if (homeBase === null) return [`Packdeck left its generated plugins as they are: ${home} is reached through a link or could not be checked`];
  const plugins = path.join(homeBase, "generated", "marketplace", "plugins");
  const { profiles, error: profilesError } = readProfiles(home);
  const packs = loadPacks(home);
  const approvals = loadApprovals(home);
  const { switches, error } = readSwitches(home);
  const left: string[] = [];
  const inventory: Inventory = new Map();
  const grokMode: GrokDedupeMode = loadSettings(home).grokDedupeMode ?? "smart-omission";
  const history = readState(home);
  const dedupePlan = buildApplyDedupePlan(home, options.homes, profiles, packs, approvals, inventory, switches, grokMode, undefined, undefined, history.state);
  const grokOverrides = new Map<string, GrokPluginOverrides>();
  for (const file of withheld) {
    const mapped = underResolved(home, homeBase, file) ?? underResolved(homeBase, homeBase, file);
    if (mapped === null || path.dirname(mapped) !== plugins) continue;
    // The slot was emptied by recovery; whatever is there now is not Packdeck's to replace.
    if (fs.lstatSync(mapped, { throwIfNoEntry: false }) !== undefined) {
      left.push(`Packdeck left ${file} as it is: something else is there now`);
      continue;
    }
    const slug = path.basename(mapped);
    const profile = profiles.find((item) => pluginSlug(item.name) === slug);
    const { dedupe, unknown = profilesError } = withoutSwitches(home, profile, packs, error, dedupePlan.bySlug.get(slug), inventory);
    if (unknown !== undefined) left.push(`Packdeck left ${file} out: ${unknown}, and the next switch writes it again`);
    else if (profile) writeProfilePlugin(home, profile, packs, approvals, inventory, undefined, undefined, undefined, homeBase, { digest: "-", node: null }, switches, undefined, dedupe, grokOverrides, options.homes, options.allowRoots);
  }
  const verified = new Map<string, string>();
  left.push(...refreshUndoPlugins(home, homeBase, true, verified, options.homes, grokOverrides, undefined, history.state).filter((effect) => effect.startsWith("Packdeck left ")));
  // Never use the fallback to publish an agent's copy. Recheck ownership against state.json after the rebuild.
  if (history.error !== undefined) return [...left, `Packdeck left the agents' copies as they are: ${history.error}`];
  if (!isFolder(options.homes.grok)) return left;
  const { state, error: stateError } = readState(home);
  // Which Grok Build folders are Packdeck's is known only from the profiles and state.json.
  const unowned = profilesError ?? stateError;
  if (unowned !== undefined) return [...left, `Packdeck left ${GROK_NAME}'s plugin folders as they are: ${unowned}`];
  const changes: GrokChanges = { notices: [], changed: false, undo: [], settle: [], stages: [] };
  const checked = grokPluginsFolder(options);
  if ("refusal" in checked) return [...left, `Packdeck left ${GROK_NAME}'s plugin folders as they are: ${checked.refusal}`];
  const gone = new Set(withheld.map((file) => path.resolve(file)));
  for (const profile of profiles) {
    const slug = pluginSlug(profile.name);
    const dest = path.join(checked.folder, slug);
    if (!profile.on || !(pathExists(dest) || gone.has(dest))) continue;
    const hash = verified.get(slug);
    if (hash === undefined) {
      left.push(`Packdeck left the ${GROK_NAME} folder for ${slug} as it is: its generated plugin was not verified as Packdeck's`);
      continue;
    }
    const refused = publishGrokPlugin(home, options, state, slug, changes, hash, grokOverrides.get(slug));
    if (refused) left.push(refused);
  }
  if (changes.changed) saveState(home, state);
  return [...left, ...changes.notices, ...changes.stages];
}

// Undo prepares the saved tree outside the marketplace. Its executable payload is compared to the output that today's
// approvals permit, even when no ledger entry changed during the set. With managedOnly, which only recovery gives, a plugin
// that saved profiles or switches it cannot read decide is left and named; Undo refuses instead, before it changes anything.
export function refreshUndoPlugins(home: string, output: string, managedOnly = false, verified?: Map<string, string>, homes?: Homes, grokOverridesOut = new Map<string, GrokPluginOverrides>(), grokHooks?: Map<string, Buffer | null>, withdrawalState?: StateFile): string[] {
  const outputBase = resolvedPlace(output);
  const plugins = path.join(outputBase ?? output, "generated", "marketplace", "plugins");
  if (outputBase === null) {
    const error = new PackdeckError(`${plugins} is reached through a link or could not be checked`, "REFUSED");
    if (!managedOnly) throw error;
    return [`Packdeck left ${plugins} as it is: ${errorMessage(error)}`];
  }
  const base = outputBase;
  if (missingPlainly(plugins, base)) return [];
  const check = plainUnder(base);
  try {
    check(plugins);
  } catch (error) {
    if (!managedOnly) throw error;
    return [`Packdeck left ${plugins} as it is: ${errorMessage(error)}`];
  }
  const { profiles: profileList, error: profilesError }: ReturnType<typeof readProfiles> = managedOnly ? readProfiles(home) : { profiles: loadProfiles(home) };
  const profiles = new Map(profileList.map((profile) => [pluginSlug(profile.name), profile]));
  const packs = loadPacks(home);
  const approvals = loadApprovals(home);
  const { switches, error }: ReturnType<typeof readSwitches> = managedOnly ? readSwitches(home) : { switches: loadSwitches(home) };
  const standing = new Set(approvals.map(({ id, hash }) => `${id}\0${hash}`));
  const inventory: Inventory = new Map();
  const grokMode: GrokDedupeMode = loadSettings(home).grokDedupeMode ?? "smart-omission";
  const dedupePlan = homes ? buildApplyDedupePlan(home, homes, profileList, packs, approvals, inventory, switches, grokMode, undefined, undefined, managedOnly ? withdrawalState : undefined) : null;
  const effects: string[] = [];
  for (const slot of fs.readdirSync(plugins, { withFileTypes: true })) {
    if (/\.(?:next|previous)$/.test(slot.name)) continue;
    if (!slot.isDirectory()) {
      if (!managedOnly) throw new PackdeckError(`Undo could not verify the saved plugin ${slot.name}`);
      effects.push(`Packdeck left ${path.join(plugins, slot.name)} as it is: it is not a plugin folder`);
      continue;
    }
    const folder = path.join(plugins, slot.name);
    const profile = profiles.get(slot.name);
    // Custody comes before any deep read of the folder, so one that is not Packdeck's, even an unreadable one, is left alone.
    if (managedOnly && !publishedAsWritten(base, slot.name, folder, check)) {
      effects.push(`Packdeck left ${folder} as it is: nothing shows Packdeck wrote it`);
      continue;
    }
    const { dedupe, unknown = profilesError } = withoutSwitches(home, profile, packs, error, dedupePlan?.bySlug.get(slot.name), inventory);
    if (unknown !== undefined) {
      effects.push(`Packdeck left ${folder} as it is: ${unknown}`);
      continue;
    }
    // The bytes this pass checks are the bytes a rebuild replaces: a change in between refuses the replacement.
    let seen: { digest: string; node: string | null } | undefined;
    if (managedOnly) {
      try {
        seen = { digest: writeDigest(folder), node: writeNode(folder) };
        // Custody was decided before this read, so it must still hold for the bytes and folder this read saw.
        if (!publishedAsWritten(base, slot.name, folder, check) || writeDigest(folder) !== seen.digest || writeNode(folder) !== seen.node) {
          effects.push(`Packdeck left ${folder} as it is: it changed while it was checked`);
          continue;
        }
      } catch (error) {
        effects.push(`Packdeck left ${folder} as it is: ${errorMessage(error)}`);
        continue;
      }
    }
    const expected = new Map<string, Buffer>();
    if (profile) writeProfilePlugin(home, profile, packs, approvals, inventory, expected, undefined, undefined, home, undefined, switches, undefined, dedupe, grokOverridesOut, homes);
    if (grokHooks && profile?.on && dedupe && [...dedupe.askHooks.values(), ...dedupe.omitHooks.values()].some((agents) => agents.has("grok"))) {
      // Grok Build can read different hooks than Claude Code even when both get the same generated plugin.
      const overrides = grokOverridesOut.get(slot.name);
      const hooks = "hooks/hooks.json";
      grokHooks.set(slot.name, overrides?.hooksJson !== undefined ? overrides.hooksJson : overrides?.extraFiles?.get(hooks) ?? expected.get(hooks) ?? null);
    }
    const source = folderSource(folder);
    const record = source.read(PARTS_RECORD);
    let recorded = record === null;
    if (record && record !== "unreadable") {
      try {
        const { parts } = JSON.parse(record.toString("utf8")) as { parts?: { id: string; hash: string }[] };
        recorded = Array.isArray(parts) && parts.every((part) => standing.has(`${part.id}\0${part.hash}`));
      } catch { recorded = false; }
    }
    // The folder as it stood before its payload was read: the copy made for Grok Build is bound to this observation, so a change
    // after the payload check is never taken as a new baseline.
    let observed: { digest: string; node: string | null } | undefined = seen;
    if (observed === undefined) { try { observed = { digest: writeDigest(folder), node: writeNode(folder) }; } catch { observed = undefined; } }
    const unchanged = (from: { digest: string; node: string | null }) => writeDigest(folder) === from.digest && writeNode(folder) === from.node
      && (!managedOnly || publishedAsWritten(base, slot.name, folder, check));
    // The contents this pass checked or wrote, which a Grok Build copy must still match when it is made.
    const verify = (rebuilt: boolean) => {
      try {
        let basis = observed;
        if (rebuilt) {
          // A rebuilt folder must hold what the transaction wrote, as it tracked it, not whatever a fresh read finds. The
          // digest the write recorded for it is the only source: a fresh scan would accept whatever is there now.
          const wrote = pluginExpectedDigest(folder);
          basis = { digest: writeDigest(folder), node: writeNode(folder) };
          if (basis.digest !== wrote) return;
        }
        if (basis === undefined || !unchanged(basis)) return;
        const hash = wholeCopyHash(folder);
        // The hash handed to the Grok Build copy is of bytes and a folder that did not move while it was taken.
        if (hash !== null && unchanged(basis)) verified?.set(slot.name, hash);
      } catch { /* a folder that cannot be read twice is not verified, so no copy is made from it */ }
    };
    // Packdeck lays a plugin out for the agents switched on when it writes it, which need not be the ones on now. That excuses
    // its layout only: a hook left out now because an agent runs the person's own copy does not come back.
    const now = readPayload(filesSource(expected));
    // Consent covers both forms of a command. Undo must still rewrite generated hook files when a current personal
    // direct start requires a standby guard that is missing or still plain in the saved copy.
    const sameHooks = (file: string) => {
      const want = expected.get(file);
      const saved = source.read(file);
      return want === undefined ? saved === null : Buffer.isBuffer(saved) && want.equals(saved);
    };
    const needsStandby = Boolean(dedupe) && (
      ([...dedupe!.askHooks.values()].some((agents) => agents.has("codex")) && !sameHooks(CODEX_HOOKS)) ||
      ([...dedupe!.askHooks.values()].some((agents) => agents.has("claude")) && !sameHooks("hooks/hooks.json"))
    );
    if (recorded && !needsStandby && unexpectedPayload(readPayload(source), now, false, { layouts: "plugin", whole: now, idle: false }).length === 0) {
      verify(false);
      continue;
    }
    if (!profile) {
      replacePluginPath(folder, undefined, seen === undefined ? {} : { expected: seen.digest, expectedNode: seen.node });
      replacePluginPath(publishedRecord(base, slot.name));
      effects.push(`Left out the saved plugin ${slot.name}: its profile no longer exists and its hook or tool-server content could not be verified`);
    } else {
      effects.push(`Rebuilt ${profile.name}'s plugin using only current approvals`, ...writeProfilePlugin(home, profile, packs, approvals, inventory, undefined, undefined, undefined, base, seen, switches, undefined, dedupe, grokOverridesOut, homes));
      verify(true);
    }
  }
  return effects;
}

// Refreshes verified, Packdeck-owned Grok Build copies for active profiles that hold nested skill declarations or
// unreadable nested front matter after an approval withdrawal that did not run apply(). Leaves unaffected, unowned,
// closed, missing, or redirected Grok copies alone, settles only committed replacements, and names every leftover on
// partial failure without restoring revoked content.
export function refreshWithdrawnGrokCopies(
  home: string,
  options: ApplyOptions,
  writtenSlugs: ReadonlySet<string>,
  grokOverrides: ReadonlyMap<string, GrokPluginOverrides>,
): string[] {
  if (writtenSlugs.size === 0 || options.homes.inactiveAgents?.includes("grok") || isLeftOut(options.homes.grok) || !isFolder(options.homes.grok)) return [];
  const state = loadState(home);
  if (!state.grokPlugins || Object.keys(state.grokPlugins).length === 0) return [];
  const checked = grokPluginsFolder(options);
  if ("refusal" in checked || isLeftOut(checked.folder)) return [];
  const profiles = loadProfiles(home);
  const check = plainUnder(home);
  const effects: string[] = [];
  let anyChanged = false;
  const trySaveState = (): unknown | null => {
    try {
      saveState(home, state);
      return null;
    } catch (error) {
      return error;
    }
  };
  for (const profile of profiles) {
    if (!profile.on) continue;
    const slug = pluginSlug(profile.name);
    if (!writtenSlugs.has(slug)) continue;
    const dest = path.join(checked.folder, slug);
    let recorded: Custody | undefined;
    let hash: string | null = null;
    try {
      if (isLeftOut(dest)) continue;
      recorded = state.grokPlugins?.[copyKey(dest)];
      if (!recorded || !pathExists(dest) || !isPlainGrokFolder(options, dest)) continue;
      let hasNestedPayload = false;
      const current = antigravityCopy(dest, (file, bytes) => {
        if (hasNestedPayload || !isNestedSkillPath(file)) return;
        const gated = gateFrontMatter(bytes);
        if (!gated || gated.removed.length > 0) hasNestedPayload = true;
      });
      if (!sameCustody(current, recorded) || !hasNestedPayload) continue;
      const source = path.join(home, "generated", "marketplace", "plugins", slug);
      if (!publishedAsWritten(home, slug, source, check)) continue;
      hash = wholeCopyHash(source);
      if (hash === null || !publishedAsWritten(home, slug, source, check)) continue;
    } catch (error) {
      effects.push(`Packdeck could not check ${slug} for ${GROK_NAME}: ${errorMessage(error)}`);
      continue;
    }
    const perProfile: GrokChanges = { notices: [], changed: false, undo: [], settle: [], stages: [] };
    const beforeKeys = new Set(Object.keys(state.grokPlugins ?? {}));
    let refused: string | null = null;
    let failed: unknown = null;
    try {
      refused = publishGrokPlugin(
        home, options, state, slug, perProfile, hash, grokOverrides.get(slug),
        { dest, custody: recorded },
      );
    } catch (error) {
      failed = error;
    }
    if (refused) {
      effects.push(refused, ...perProfile.notices, ...perProfile.stages);
      continue;
    }
    if (failed !== null) {
      if (perProfile.changed) anyChanged = true;
      const saveErr = trySaveState();
      const addedFolders = Object.keys(state.grokPlugins ?? {}).filter((key) => !beforeKeys.has(key));
      effects.push(`Packdeck could not finish refreshing ${slug} for ${GROK_NAME}: ${errorMessage(failed)}`);
      effects.push(...perProfile.stages, ...perProfile.notices);
      if (saveErr !== null) {
        const extra = addedFolders.length > 0 ? ` (${addedFolders.join(", ")})` : "";
        effects.push(`Packdeck could not update its ${GROK_NAME} ownership record after the failed refresh of ${dest}${extra}: ${errorMessage(saveErr)}`);
      }
      continue;
    }
    if (!perProfile.changed) continue;
    anyChanged = true;
    const firstSaveErr = trySaveState();
    for (const settle of perProfile.settle) {
      const left = settle();
      if (left) perProfile.notices.push(left);
    }
    const saveErr = perProfile.settle.length > 0 || firstSaveErr !== null ? trySaveState() : null;
    if (saveErr !== null) {
      effects.push(`Packdeck refreshed ${dest} for ${GROK_NAME}, but could not update its ownership record: ${errorMessage(saveErr)}`);
    }
    effects.push(...perProfile.notices, ...perProfile.stages);
  }
  if (anyChanged) effects.push(GROK_EFFECT);
  return effects;
}

// Each copy of a generated plugin an agent may load that holds a hook or tool server beyond what Packdeck writes for
// its profile now - one without a current yes for the part as the pack holds it today, which also covers a part whose
// files changed since, or one in another place or more times than Packdeck writes it - or whose list of parts cannot be
// read. A hook with a yes that Packdeck leaves out now, because an agent runs the person's own copy, counts only in a copy
// an agent runs. The copies are Packdeck's own folder, Codex's and Claude Code's cached versions and Antigravity's
// installed copy. They are looked for under every name Packdeck has used, not only the plugins written now, and a place
// that cannot be read is named.
// Each copy holding a hook or tool server without a current yes, and each that cannot be checked, marked unverified.
// written holds the profiles a switch has just written when they are not saved yet.
// reader, on a row for a part, is the agent that loads the folder holding it.
// unopened marks the one row for a file or folder in a copy, or a plain folder on the way to copies, that cannot be opened.
// Each copy or part looked for in there would be a row of its own, there or not, and a copy may be Packdeck's own with only
// its permissions wrong. A row for a parent folder above profile slugs names no copy.
// Without the saved switches, a copy for a profile they decide is unverified and everything it holds is named; every other
// profile is audited in full. Without the saved profiles that goes for every copy. A row found by comparing a copy with
// nothing, since what Packdeck writes there could not be worked out, holds the reason in uncompared. Without state.json,
// only the homes in use now are looked in, and one row, marked unlisted, says so. Without the saved yeses, a part has a
// row of its own only when no yes could allow it - it is refused, or the pack no longer holds it as the copy does - and
// every other hook or tool server found holds the reason in uncompared.
export function activeCopies(home: string, homes: Homes, saved: Approval[] | ApprovalsRead, inventory: Inventory = new Map(), written?: Profile[], readSettings?: SettingsReader, restore?: RestoreRun): { id: string; where: string; copy?: string; unverified?: true; unopened?: true; uncompared?: string; unlisted?: true; kept?: true; unchecked?: true; slug?: string; antigravity?: true; claude?: true; reader?: HarnessId; observed?: RestoreLeftoverObserved; closed?: ClosedPluginNotice }[] {
  const { approvals, error: approvalsError }: ApprovalsRead = Array.isArray(saved) ? { approvals: saved } : saved;
  const only = restore?.scope.kind === "agent" ? restore.scope.agent : undefined;
  const found: ReturnType<typeof activeCopies> = [];
  let marking: "antigravity" | "claude" | undefined;
  const mark = <T>(agent: "antigravity" | "claude", read: () => T): T => {
    const outer = marking;
    marking = agent;
    const start = found.length;
    try {
      const result = read();
      for (const item of found.slice(start)) item[agent] = true;
      return result;
    } finally {
      marking = outer;
    }
  };
  const unopened = new Map<string, (typeof found)[number]>();
  const nameUnopened = (closed: ClosedFolder, copy?: string, agent: { antigravity?: true; claude?: true } = marking ? { [marking]: true as const } : {}) => {
    const existing = unopened.get(closed.path);
    if (existing) {
      if (!agent.claude) delete existing.claude;
      if (copy === undefined) delete existing.copy;
      return;
    }
    const row: (typeof found)[number] = { id: "a file or folder Packdeck cannot open", where: closed.path, ...(copy === undefined ? {} : { copy }), unverified: true, unopened: true, ...agent };
    unopened.set(closed.path, row);
    found.push(row);
  };
  const reportDenied = (folder: string, error: unknown, forSlug = false): boolean => {
    const closed = deniedFolder(folder, error);
    if (closed === undefined) return false;
    nameUnopened(closed, forSlug && insideRoot(closed.path, [folder]) ? folder : undefined);
    return true;
  };
  // A folder of copies reached through a link from its agent's home is not followed, as no copy in it is, and one
  // missing counts as holding none only when the folders on the way to it were seen plainly.
  const linked = (folder: string, within: string, forSlug = false) => {
    if (missingPlainly(folder, within)) return false;
    let error: unknown;
    if (routeLeaf(folder, within, undefined, (err) => { error = err; }) !== null) return false;
    if (reportDenied(folder, error, forSlug)) return true;
    found.push({ id: fs.existsSync(folder) ? "copies Packdeck does not follow, since they are reached through a link" : "copies Packdeck cannot check, since a folder on the way to them is a link or cannot be read", where: folder, unverified: true });
    return true;
  };
  // A generated plugin's staging name, and the name earlier versions of Packdeck moved a replaced plugin aside to, are
  // named as kept, never audited as copies agents load: no agent loads either.
  const SET_ASIDE: Record<string, string> = {
    ".previous": "the name earlier versions of Packdeck moved a replaced generated plugin aside to",
    ".next": "the name a write builds a generated plugin under before putting it in place",
  };
  const reserved = (spelling: string) => {
    const suffix = Object.keys(SET_ASIDE).find((end) => spelling.endsWith(end) && isPluginSlug(spelling.slice(0, -end.length)));
    return suffix === undefined ? undefined : { suffix, slug: spelling.slice(0, -suffix.length) };
  };
  // The writer reaches these names by their lowercase spelling, so an entry spelled otherwise is one of them when that
  // spelling leads to the very same entry, as on a volume that treats letter case as the same name; another entry, or
  // none, at the lowercase spelling means it is not. Only an entry the listing of a checked folder gave is compared, and
  // a comparison that fails, or one between looks that give no file identity (an inode of 0), is answered as unchecked,
  // so such a name is never audited as a copy.
  const asideOf = (folder: string, name: string): { suffix: string; slug: string; unchecked?: true } | undefined => {
    const literal = reserved(name);
    if (literal !== undefined || name.toLowerCase() === name) return literal;
    const folded = reserved(name.toLowerCase());
    if (folded === undefined) return undefined;
    try {
      const entry = fs.lstatSync(path.join(folder, name), { bigint: true });
      const written = fs.lstatSync(path.join(folder, name.toLowerCase()), { bigint: true, throwIfNoEntry: false });
      if (written === undefined) return undefined;
      if (entry.ino === 0n || written.ino === 0n) return { ...folded, unchecked: true };
      return entry.dev === written.dev && entry.ino === written.ino ? folded : undefined;
    } catch {
      return { ...folded, unchecked: true };
    }
  };
  const closedCache = (folder: string, within: string, agent: "codex" | "claude", copy?: string) => {
    const closed = closedOnRoute(folder, within);
    if (!closed) return false;
    found.push({
      id: "copies Packdeck cannot check, since the folder could not be opened",
      where: closed.path,
      ...(copy === undefined ? {} : { copy }),
      unverified: true,
      ...(agent === "claude" ? { claude: true as const } : {}),
      closed: { agent, ...(closed.error.code ? { code: closed.error.code } : {}) },
    });
    return true;
  };
  // keep, given for the generated folder only, takes those names out of the listing as kept rows.
  const children = (folder: string, within: string, keep = false, claudeCache?: string, agent?: "codex" | "claude", blocked?: Set<string>, copy?: string) => {
    if (agent && closedCache(folder, within, agent, copy)) {
      blocked?.add(folder);
      return [];
    }
    if (linked(folder, within)) return [];
    try {
      const entries: fs.Dirent[] = [];
      // Read under the same limit as a copy, so a folder of copies cannot make the audit read without end.
      if (!eachEntry(folder, (entry) => entries.push(entry) <= SOURCE_LIMITS.files)) {
        found.push({ id: `copies Packdeck does not list, since there are more than ${SOURCE_LIMITS.files}`, where: folder, unverified: true });
        return undefined;
      }
      entries.sort(byName);
      if (keep) {
        const named = entries.map((entry) => ({ entry, aside: asideOf(folder, entry.name) }));
        for (const { entry, aside } of named) {
          if (aside !== undefined) found.push({ id: SET_ASIDE[aside.suffix], where: path.join(folder, entry.name), kept: true, slug: aside.slug, ...(aside.unchecked ? { unchecked: true as const } : {}) });
        }
        entries.splice(0, entries.length, ...named.filter(({ aside }) => aside === undefined).map(({ entry }) => entry));
      }
      for (const entry of entries) {
        const where = path.join(folder, entry.name);
        if (!entry.isDirectory() && !entry.isFile()) {
          found.push({ id: "a copy Packdeck does not follow, since it is a link", where, unverified: true });
        } else if (restore && claudeCache) {
          if (entry.isDirectory() && folder === claudeCache && isPluginSlug(entry.name)) continue;
          const copy = entry.isDirectory() && folder !== claudeCache && isClaudeProfileVersion(where);
          restore.cacheEntry(claudeCache, copy ? { kind: "removable-copy", folder: where }
            : { kind: "kept", folder: where, isFile: entry.isFile(), reason: "Packdeck could not match this to a profile plugin. Keep it as it is." });
        }
      }
      return entries.filter((entry) => entry.isDirectory()).map((entry) => path.join(folder, entry.name));
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT") return [];
      if (agent || !reportDenied(folder, error)) {
        const closed = isPermissionError(error) ? { closed: { ...(agent ? { agent } : {}), code, listing: true as const } } : {};
        found.push({ id: "copies Packdeck cannot list", where: folder, ...(copy === undefined ? {} : { copy }), unverified: true, ...closed });
      }
      return undefined;
    }
  };
  const there = (folder: string, within: string, forSlug = false) => {
    if (linked(folder, within, forSlug)) return false;
    try {
      fs.lstatSync(folder);
      return true;
    } catch (error) {
      if (!reportDenied(folder, error, forSlug) && (error as NodeJS.ErrnoException).code !== "ENOENT") {
        found.push({ id: "copies Packdeck cannot list", where: folder, unverified: true });
      }
      return false;
    }
  };
  const inGrok = (folder: string, within: string) => {
    const plugins = path.dirname(folder);
    const closed = reachedThroughLink(plugins, within) ? undefined : outermostClosed(plugins);
    if (closed === undefined) return there(folder, within, true);
    nameUnopened(closed);
    return false;
  };
  const homeBase = placeKey(home);
  const generated = path.join(homeBase, "generated", "marketplace", "plugins");
  const { profiles, error: profilesError }: ReturnType<typeof readProfiles> = written ? { profiles: written } : readProfiles(home);
  // Restore says a folder can be deleted only after a complete audit, so there an unread record fails the audit.
  const { state, error: stateError }: ReturnType<typeof readState> = restore ? { state: loadState(home) } : readState(home);
  if (stateError !== undefined) found.push({ id: `copies in an agent home used before, which it cannot look for (${stateError})`, where: path.join(home, STATE_FILE), unverified: true, unlisted: true });
  // Every Codex, Antigravity, Grok Build and Claude Code home a plugin went to, since the library may be opened with other homes later. The
  // earlier ones are the places they were when written to, taken as they are rather than looked up again.
  const known = (now: string, before: string[] = []) => {
    const kept = new Map<string, string>();
    if (!blockedByPlainFile(now, homes.userHome ?? "") && !isLeftOut(now)) {
      const place = placeKey(now);
      kept.set(place, place);
    }
    for (const item of before) {
      if (kept.has(item) || isLeftOut(item)) continue;
      // A saved home now reached through a link that was not on its way then is another place: what is there is named,
      // not read as that home's copies.
      if (resolvedPlace(item) !== item) {
        found.push({ id: "copies Packdeck cannot check, since a folder on the way to this agent home Packdeck wrote to is now a link or cannot be read", where: item, unverified: true });
        continue;
      }
      if (blockedByPlainFile(item)) continue;
      kept.set(item, item);
    }
    return [...kept.values()];
  };
  const checking = (id: HarnessId) => only === undefined || only === id;
  const codexHomes = checking("codex") ? known(homes.codex, state.agentHomes?.codex) : [];
  const geminiHomes = checking("antigravity") ? mark("antigravity", () => known(homes.gemini, state.agentHomes?.gemini)) : [];
  const grokHomes = checking("grok") ? known(homes.grok, state.agentHomes?.grok) : [];
  const claudeHomes = checking("claude") ? mark("claude", () => known(homes.claude, state.agentHomes?.claude)) : [];
  const caches = [...codexHomes.map((agentHome) => ({ agentHome, claude: false })), ...claudeHomes.map((agentHome) => ({ agentHome, claude: true }))]
    .map((item) => ({ ...item, cache: path.join(item.agentHome, "plugins", "cache", "packdeck") }));
  const blockedCaches = new Set<string>();
  const cached = ({ agentHome, claude, cache }: (typeof caches)[number], folder: string, blocked?: Set<string>, copy?: string) =>
    claude ? mark("claude", () => children(folder, agentHome, false, cache, "claude", blocked, copy)) : children(folder, agentHome, false, undefined, "codex", blocked, copy);
  // Only the plain folders the checked listing of the generated plugins gave are read there under a name of the staging
  // form; another place may hold that name, as an agent's cache does, without the generated folder being looked at.
  const listedGenerated = new Set((only === undefined ? children(generated, homeBase, true) : undefined)?.map((folder) => path.basename(folder)));
  // A complete listing supplies the spelling on disk. If the cache cannot be listed, it may still
  // be searchable: probe known names through the same link checks without dropping its warning.
  const listedCaches = caches.map((item) => {
    const dirs = cached(item, item.cache, blockedCaches);
    return { ...item, names: dirs && new Set(dirs.map((folder) => path.basename(folder))) };
  });
  const slugs = new Set([
    ...listedGenerated,
    ...profiles.map((profile) => pluginSlug(profile.name)),
    ...Object.keys(state.antigravityCopies ?? {}).map((copy) => path.basename(copy)),
    ...Object.keys(state.grokPlugins ?? {}).map((copy) => path.basename(copy)).filter(isPluginSlug),
    ...listedCaches.flatMap((item) => item.names ? [...item.names] : []),
  ]);
  const blockedGemini = new Set<string>();
  if (slugs.size > 0) {
    for (const geminiHome of geminiHomes) {
      const closed = closedOnRoute(path.join(geminiHome, "plugins"), geminiHome);
      if (!closed) continue;
      blockedGemini.add(geminiHome);
      found.push({
        id: "copies Packdeck cannot check, since the folder could not be opened",
        where: closed.path,
        unverified: true,
        antigravity: true,
        closed: { agent: "antigravity", ...(closed.error.code ? { code: closed.error.code } : {}) },
      });
    }
  }
  const packs = publicationPacks(home, homes.packdeck);
  const { switches, error: switchesError } = readSwitches(home);
  const grokMode: GrokDedupeMode = loadSettings(home).grokDedupeMode ?? "smart-omission";
  // An audit can skip an off profile that still cannot be listed after ambiguous names are left out.
  // Reuse the state checked above: the strict read for writes would abort the audit before it could return the warning.
  const dedupePlan = buildApplyDedupePlan(home, homes, profiles, packs, approvals, inventory, switches, grokMode, readSettings, inventorySkills, state);
  const eligible = new Set<string>();
  const agreed = new Set<string>();
  for (const pack of packs) {
    for (const parts of packParts(packFilesRoot(home, pack.id), pack, inventory, { allowPackageRunners: packageRunnersAllowed(home) })) {
      for (const part of [...parts.hooks, ...parts.servers]) {
        if (approvalsError === undefined ? !approvedNow(approvals, part) : part.refused !== null) continue;
        eligible.add(`${part.id}\0${part.hash}`);
        agreed.add(part.id);
      }
    }
  }
  const copiesById = new Map<string, string>();
  for (const slug of [...slugs].sort()) {
    const profile = profiles.find((item) => pluginSlug(item.name) === slug);
    const payloads = (dedupe?: ProfilePluginDedupe) => {
      const files = new Map<string, Buffer>();
      const grokOverrides = new Map<string, GrokPluginOverrides>();
      const skillFolders = new Set<string>();
      if (profile) writeProfilePlugin(home, profile, packs, approvals, inventory, files, undefined, skillFolders, home, undefined, switches, undefined, dedupe, grokOverrides, homes);
      const plugin = readPayload(filesSource(files));
      if (files.size === 0) return { plugin, grok: plugin };
      const grokFiles = grokPreviewFiles(files, skillFolders, grokOverrides.get(slug));
      return { plugin, grok: readPayload(filesSource(grokFiles)) };
    };
    // When what Packdeck writes cannot be worked out, a copy may hold nothing at all, so everything in it is named.
    const nothing = readPayload(filesSource(new Map()));
    let expected = { plugin: nothing, grok: nothing };
    let whole = expected;
    let unsure: (typeof found)[number] | undefined;
    let unrecorded = false;
    let uncompared: string | undefined;
    try {
      const { dedupe, unknown = profilesError, unrecorded: missing } = withoutSwitches(home, profile, packs, switchesError, dedupePlan.bySlug.get(slug), inventory);
      unrecorded = missing === true;
      if (unknown !== undefined) throw new PackdeckError(unknown);
      const now = payloads(dedupe);
      whole = dedupe?.omitHooks.size ? payloads({ ...dedupe, omitHooks: new Map() }) : now;
      expected = now;
    } catch (error) {
      uncompared = errorMessage(error);
      unsure = { id: `what Packdeck writes for ${profile?.name ?? slug}, which it cannot work out (${uncompared})`, where: path.join(generated, slug), unverified: true, uncompared };
    }
    if (profile) uncompared ??= approvalsError;
    // Claude Code keeps the copy its first install made while the plugin stays on, so that copy's manifest falls behind on
    // any change of skills. Only the hooks, tool servers and part files the copy
    // holds are compared, those its manifest leads to included.
    const expectedClaude = { ...expected.plugin, routes: undefined };
    const folders: { folder: string; reader: HarnessId; moved: boolean; grok?: boolean; claude?: boolean }[] = [];
    // Claude Code 2.1.354 ran a hook, and 2.1.356 started a tool server, straight from Packdeck's own folder; Codex and
    // Grok Build load copies of their own.
    if (only === undefined && (reserved(slug.toLowerCase()) === undefined || listedGenerated.has(slug)) && there(path.join(generated, slug), homeBase, true)) folders.push({ folder: path.join(generated, slug), reader: "claude", moved: false });
    for (const item of listedCaches) {
      if (blockedCaches.has(item.cache)) continue;
      if (restore && item.names && !item.names.has(slug)) continue;
      for (const folder of cached(item, path.join(item.cache, slug), undefined, path.join(item.cache, slug)) ?? []) {
        folders.push({ folder, reader: item.claude ? "claude" : "codex", moved: false, claude: item.claude });
      }
    }
    // Antigravity's install turns a Claude Code plugin's commands into skills of its own, moving their text, so its copy's
    // front matter is matched by text alone.
    for (const geminiHome of geminiHomes) if (!blockedGemini.has(geminiHome) && mark("antigravity", () => there(path.join(geminiHome, "plugins", slug), geminiHome, true))) folders.push({ folder: path.join(geminiHome, "plugins", slug), reader: "antigravity", moved: true });
    // Grok Build loads a plugin folder of its own plugins folder and runs the hooks and tool servers in it.
    for (const grokHome of grokHomes) if (inGrok(path.join(grokHome, "plugins", slug), grokHome)) folders.push({ folder: path.join(grokHome, "plugins", slug), reader: "grok", moved: false, grok: true });
    // A copy Packdeck recorded is audited where it was put, which a plugins folder reached through an allowed link, or a
    // home no longer in use, makes another place than the ones above.
    for (const recorded of checking("grok") ? Object.keys(state.grokPlugins ?? {}) : []) {
      if (path.basename(recorded) !== slug || isLeftOut(recorded) || folders.some(({ folder }) => placeKey(folder) === recorded)) continue;
      // The route is checked from the Grok home down, so a link anywhere on the way is named, not followed.
      const within = grokHomes.find((grokHome) => insideRoot(recorded, [grokHome]));
      // With no Grok home to anchor the route, a link higher up could lead anywhere, so the copy is named, not audited.
      if (within === undefined) {
        if (!blockedByPlainFile(path.dirname(recorded)) && pathExists(recorded)) found.push({ id: `a ${GROK_NAME} plugin copy in a home Packdeck cannot verify`, where: recorded, unverified: true });
        continue;
      }
      if (inGrok(recorded, within)) folders.push({ folder: recorded, reader: "grok", moved: false, grok: true });
    }
    // A profile that was never written has no record either, and no copy to name.
    if (unsure !== undefined && !((unrecorded || only !== undefined) && folders.length === 0)) found.push(unsure);
    for (const { folder, reader, moved, grok: isGrok, claude } of folders) {
      // Different agents can supply different spellings of one copy. Check both routes before
      // sharing advice, but audit each spelling against its own profile and retain each notice.
      if (restore && !restore.dry) {
        const id = folderId(routeLeaf(folder, folder) ?? undefined);
        if (id !== null) {
          const first = copiesById.get(id);
          if (!first) copiesById.set(id, folder);
          else if (first !== folder && sameFolderSpelledPlainly(folder, first) && sameFolderSpelledPlainly(first, folder)) restore.copyAliases.set(folder, first);
        }
      }
      const agent = moved ? { antigravity: true as const } : claude ? { claude: true as const } : {};
      // What the copy holds is checked whatever its list says, since an agent runs the files, not the list.
      const source = folderSource(folder);
      const copy = readPayload(source);
      const unreadable = new Set(copy.unreadable.map((item) => `${item.what}\0${item.file}`));
      const closedParts = new Map<string, ClosedFolder | undefined>();
      const closedFor = (file: string): ClosedFolder | undefined => {
        if (!closedParts.has(file)) closedParts.set(file, closedPart(folder, file));
        return closedParts.get(file);
      };
      const unread = (row: { id: string; where: string }, file: string) => {
        const closed = closedFor(file);
        if (closed === undefined) found.push({ ...row, copy: folder, reader, unverified: true, ...agent });
        else nameUnopened(closed, insideRoot(closed.path, [folder]) ? folder : closed.path, agent);
      };
      for (const { what, file, observed } of unexpectedPayload(copy, isGrok ? expected.grok : claude ? expectedClaude : expected.plugin, moved, { layouts: isGrok ? "grok" : "plugin", whole: isGrok ? whole.grok : whole.plugin, idle: claude === true || profile?.on !== true, yesKept: only !== undefined, closed: (file) => closedFor(file) !== undefined })) {
        const row = { id: what, where: path.join(folder, file) };
        if (unreadable.has(`${what}\0${file}`)) unread(row, file);
        else found.push({ ...row, copy: folder, reader, ...agent, ...(observed ? { observed } : {}), ...(uncompared !== undefined ? { uncompared } : {}) });
      }
      const record = source.read(PARTS_RECORD);
      if (record === null) continue;
      let parts: unknown;
      try {
        parts = record === "unreadable" ? null : (JSON.parse(record.toString("utf8")) as { parts?: unknown }).parts;
      } catch {
        parts = null;
      }
      if (!Array.isArray(parts) || !parts.every((part) => part && typeof part.id === "string" && typeof part.hash === "string")) {
        unread({ id: "unreadable list of hooks and tool servers", where: folder }, PARTS_RECORD);
        continue;
      }
      for (const part of parts as { id: string; hash: string }[]) {
        // A changed part with a new yes is allowed, though Claude Code's copy still has its old bytes: those are named above
        // by file, since a row under the part's id would say the part itself has no yes until that copy is gone.
        if (eligible.has(`${part.id}\0${part.hash}`) || (claude && agreed.has(part.id))) continue;
        found.push({ id: part.id, where: folder, copy: folder, reader, ...agent });
      }
    }
  }
  return found;
}

// Where the audited copies hold one part, and the agents that load the ones it is active in. Packdeck gives a copy in
// Claude Code's cache apart, as an old copy, and never counts it as active: Claude Code 2.1.354 ran a hook from Packdeck's
// own folder and none from that copy once the yes was taken back, and 2.1.356 did the same with a tool server. Earlier
// versions were not checked.
export function placesOf(audited: { id: string; where: string; claude?: true; reader?: HarnessId }[], id: string): { activeIn: string[]; activeFor: HarnessId[]; oldCopies: string[] } {
  const held = audited.filter((item) => item.id === id);
  const active = held.filter((item) => !item.claude);
  return { activeIn: active.map((item) => item.where), activeFor: active.flatMap((item) => item.reader ?? []), oldCopies: held.filter((item) => item.claude).map((item) => item.where) };
}

// A row for each thing the copies hold that no listed part accounts for, still active only where a copy other than one in
// Claude Code's cache holds it. Copy-level rows from comparing against nothing, or without the yeses, are dropped so
// approved parts are not blamed; gap rows with no copy stay without status or activeIn.
export function unlistedParts(audited: { id: string; where: string; copy?: string; uncompared?: string; unlisted?: true; claude?: true }[]) {
  const checked = audited.filter((item) => item.copy === undefined || item.uncompared === undefined);
  return [...new Set(checked.map((item) => item.id))].map((id) => {
    const rows = checked.filter((item) => item.id === id);
    if (rows.every((item) => item.uncompared !== undefined || item.unlisted === true)) {
      return { id, kind: "unknown" as const };
    }
    const { activeIn, oldCopies } = placesOf(rows, id);
    return { id, kind: "unknown" as const, ...(activeIn.length > 0 ? { status: "still-active" as const, activeIn } : {}), ...(oldCopies.length > 0 ? { oldCopies } : {}) };
  });
}

// Only settings that would actually change need an ownership check. This includes settings absent from one side.
function antigravitySettingsChanges(before: string, after: string): [string, unknown][] {
  const plugins = (text: string) => {
    const value = jsonValue(unwrapAntigravityConfig(text).body, [], "plugins");
    return new Map(value && typeof value === "object" && !Array.isArray(value) ? Object.entries(value) : []);
  };
  const was = plugins(before);
  const next = plugins(after);
  return [...new Set([...was.keys(), ...next.keys()])]
    .filter((slug) => JSON.stringify(was.get(slug)) !== JSON.stringify(next.get(slug)))
    .map((slug) => [slug, was.get(slug)]);
}

const undoSettingsText = (file: string) => fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";

export function confirmUndoAntigravitySettings(home: string, file: string, text: string): void {
  const changed = antigravitySettingsChanges(undoSettingsText(file), text);
  if (changed.length > 0) confirmAntigravity(path.dirname(file), loadState(home), changed.map(([slug]) => slug));
}

// Undo neither switches a foreign copy nor turns on a cached copy that the consent audit cannot clear.
export function safeUndoAgentSettings(home: string, homes: Homes, agent: "codex" | "antigravity", file: string, text: string): { text: string; held: string[]; journal?: FileJournal; denied?: string[] } {
  const place = path.dirname(file);
  const cache = path.join(place, ...(agent === "codex" ? ["plugins", "cache", "packdeck"] : ["plugins"]));
  const held: string[] = [];
  const seenHeld = new Set<string>();
  const closedReported = new Set<string>();
  const active = undoSettingsText(file);
  const { bom, body: textBody } = agent === "antigravity" ? unwrapAntigravityConfig(text) : { bom: "", body: text };
  const activeBody = agent === "antigravity" ? unwrapAntigravityConfig(active).body : active;
  let next = textBody;
  let journal: FileJournal | undefined;
  if (agent === "antigravity") {
    const state = loadState(home);
    const kept = new Set<string>();
    for (const [slug, value] of antigravitySettingsChanges(active, text)) {
      const refusal = foreignAntigravityCopy(place, place, state, slug);
      if (!refusal) continue;
      if (value !== undefined && jsonValue(next, [], "plugins") === undefined) next = setJsonKey(next, [], "plugins", {});
      if (value !== undefined || jsonValue(next, [], "plugins") !== undefined) next = setJsonKey(next, ["plugins"], slug, value);
      if (!seenHeld.has(refusal.notice)) {
        seenHeld.add(refusal.notice);
        if (!refusal.closedFolder || rememberClosed(closedReported, refusal.closedFolder)) held.push(refusal.notice);
      }
      kept.add(`json:plugins/${slug}`);
    }
    // Restore must still recognise the settings Packdeck wrote but could not safely put back now.
    const book = state.files[bookKey(file)];
    const entries = book?.entries.filter(({ pointer }) => kept.has(pointer) || (kept.size > 0 && pointer === "json:plugins"));
    if (entries?.length) journal = { ...book, entries: entries.map((entry) => ({ ...entry, undoHeld: true })) };
  }
  // An unverified ancestor folder covering cache (such as closed ~/.codex/plugins) leaves every copy under cache unchecked.
  const coversCache = (item: { where: string; copy?: string; unverified?: true }) =>
    Boolean(item.unverified && item.copy === undefined && insideRoot(cache, [item.where]));
  const stale = activeCopies(home, homes, loadApprovals(home)).filter((item) => !item.kept && (insideRoot(item.copy ?? item.where, [cache]) || coversCache(item)));
  const denied = [...closedReported];
  if (!stale.length) return { text: bom + next, held, journal, denied };
  const unchecked = stale.some((item) => coversCache(item) || path.relative(cache, item.copy ?? item.where) === "");
  const ids = new Set(stale.map((item) => path.relative(cache, item.copy ?? item.where).split(path.sep)[0]));
  for (const slug of loadProfiles(home).map((profile) => pluginSlug(profile.name))) {
    if (!unchecked && !ids.has(slug)) continue;
    if (agent === "codex") {
      const table = `[plugins."${slug}@packdeck"]`;
      if (assignmentValue(next, table, "enabled") !== "true" || assignmentValue(activeBody, table, "enabled") === "true") continue;
      next = upsertTable(next, table, { enabled: "false" });
    } else {
      if (jsonValue(next, ["plugins", slug], "enabled") !== true || jsonValue(activeBody, ["plugins", slug], "enabled") === true) continue;
      next = setJsonKey(next, ["plugins", slug], "enabled", false);
    }
    held.push(`${agent === "codex" ? "Codex" : "Antigravity"}: left ${slug} off because its installed copy still holds withdrawn parts or could not be checked`);
  }
  return { text: bom + next, held, journal, denied };
}

export function isGrokSettingsFile(home: string, homes: Homes, file: string): boolean {
  if (sameFile(file, path.join(homes.grok, "config.toml"))) return true;
  return (loadState(home).agentHomes?.grok ?? []).some((place) => sameFile(file, path.join(place, "config.toml")));
}

// Undo leaves a closed Grok Build plugin's setting in config.toml untouched while reverting every other Grok plugin and
// setting, keeping the held plugin's journal entries (and matching raw list snapshot) so Restore and later Undos stay exact.
export function safeUndoGrokSettings(
  home: string,
  file: string,
  text: string,
  heldGrokPaths: ReadonlySet<string>,
): { text: string; held: boolean; journal?: FileJournal } {
  const active = undoSettingsText(file);
  const itemsOf = (source: string, key: "enabled" | "disabled") => tomlStringArrayItems(source, "plugins", key);
  const setOf = (source: string, key: "enabled" | "disabled") => new Set(itemsOf(source, key).map(({ value }) => value));
  const activeEnabled = setOf(active, "enabled");
  const targetEnabled = setOf(text, "enabled");
  const activeDisabled = setOf(active, "disabled");
  const targetDisabled = setOf(text, "disabled");
  const changedSlugs = new Set<string>();
  for (const slug of new Set([...activeEnabled, ...targetEnabled])) if (activeEnabled.has(slug) !== targetEnabled.has(slug)) changedSlugs.add(slug);
  for (const slug of new Set([...activeDisabled, ...targetDisabled])) if (activeDisabled.has(slug) !== targetDisabled.has(slug)) changedSlugs.add(slug);

  const state = loadState(home);
  const grokHome = path.dirname(file);
  const pluginsDir = path.join(grokHome, "plugins");
  const pluginsRoot = placeKey(pluginsDir);
  const inThisPlugins = (dest: string) => {
    const parent = path.dirname(dest);
    return sameFile(parent, pluginsDir) || placeKey(parent) === pluginsRoot;
  };
  const heldSlugs = new Set([...heldGrokPaths].filter(inThisPlugins).map((dest) => path.basename(dest)));
  const held = new Set([...changedSlugs].filter((slug) => heldSlugs.has(slug)));
  if (held.size === 0) return { text, held: false };

  const book = state.files[bookKey(file)];
  let result = text;
  const heldKeys = new Set<"enabled" | "disabled">();
  const heldPointers = new Set<string>();
  for (const key of ["enabled", "disabled"] as const) {
    const inActive = key === "enabled" ? activeEnabled : activeDisabled;
    const inTarget = key === "enabled" ? targetEnabled : targetDisabled;
    const add: string[] = [];
    const remove: string[] = [];
    for (const slug of held) {
      if (inActive.has(slug) === inTarget.has(slug)) continue;
      heldKeys.add(key);
      heldPointers.add(`tarr:plugins.${key}/${slug}`);
      if (inActive.has(slug)) add.push(slug);
      else remove.push(slug);
    }
    if (add.length === 0 && remove.length === 0) continue;
    const existing = itemsOf(result, key);
    const activeItems = itemsOf(active, key);
    const literal = existing.length > 0
      ? existing.every((item) => item.literal)
      : activeItems.length > 0 && activeItems.every((item) => item.literal);
    result = editTomlStringArray(result, "plugins", key, add.map((value) => ({ value, literal })), remove);
    const keyBefore = book?.entries.find((entry) => entry.pointer === `tarr-key:plugins/${key}`)?.before;
    if (keyBefore === "absent" && tomlKeyExists(result, "plugins", key) && arrayIsBare(result, "plugins", key)) {
      result = removeAssignment(result, "[plugins]", key);
    }
  }
  const tableBefore = book?.entries.find((entry) => entry.pointer === "toml-present:[plugins]")?.before;
  if (tableBefore === "absent" && tableIsBare(result, "[plugins]")) {
    result = upsertTable(result, "[plugins]", null);
  }

  let journal: FileJournal | undefined;
  if (book) {
    const entries = book.entries.flatMap((entry) => {
      if (heldPointers.has(entry.pointer)) return [{ ...entry, undoHeld: true as const }];
      const madeKey = /^tarr-key:plugins\/(enabled|disabled)$/.exec(entry.pointer)?.[1] as "enabled" | "disabled" | undefined;
      if (madeKey && heldKeys.has(madeKey) && tomlKeyExists(result, "plugins", madeKey)) {
        return [{ ...entry, undoHeld: true as const }];
      }
      if (entry.pointer === "toml-present:[plugins]" && tableExists(result, "[plugins]")) {
        return [{ ...entry, undoHeld: true as const }];
      }
      const rawKey = /^tarr-raw:plugins\/(enabled|disabled)$/.exec(entry.pointer)?.[1] as "enabled" | "disabled" | undefined;
      if (rawKey && heldKeys.has(rawKey)) {
        const wrote = entry.wrote === assignmentValue(active, "[plugins]", rawKey)
          ? assignmentValue(result, "[plugins]", rawKey)
          : entry.wrote;
        return [{ ...entry, wrote, undoHeld: true as const }];
      }
      return [];
    });
    if (entries.length > 0) journal = { ...book, entries };
  }
  return { text: result, held: true, journal };
}

// What the writer put in a staged plugin: each file's digest and length, and every folder those files and the skills folder
// sit in.
type Staged = { files: Map<string, { sum: string; len: number }>; dirs: Set<string> };

const OPEN_PLAIN = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);

// Packdeck's record of what it published under a generated plugin's name: the published folder itself, every file with
// its length, digest and the file Packdeck created there, and every folder, empty ones included. It is kept apart from the
// plugins, in Packdeck's home, so that a folder at a plugin's name is taken as the plugin Packdeck published only when it
// is that very folder and agrees with this record, never on its own word. A file Restore is changing is listed with each
// thing its name may hold, null for nothing, so a Restore stopped part way leaves a record that still says what is there.
const publishedRecord = (home: string, slug: string) => path.join(home, "generated", "published", `${slug}.json`);
const RECORD_LIMIT = 16 << 20;
// The most a plugin may hold for Packdeck to check it as its own before changing it, whatever its record says, so one large
// or crowded plugin cannot hold up Restore's other plugins.
export const OWNERSHIP_LIMITS = { entries: 40_000, bytes: 400 * 1024 * 1024 };
class OverBudget extends PackdeckError {}

// The published folder as the record names it: its volume, file number and creation time. A folder made at the name later
// can be given the same file number on some volumes once this one is gone, but not the same creation time, since the record
// keeps a creation time only once the volume's clock was seen to pass it while this folder was still held open, before it
// could have been replaced; see savePublished.
type Instance = { dev: string; ino: string; birth: string };
type SkillOmission = Pick<SkillRecord, "packId" | "name" | "directory"> & {
  eligible: readonly HarnessId[];
  missing: readonly HarnessId[];
  reason: "unreadable" | "front-matter" | "same-name";
};

function isSkillOmission(item: Partial<SkillOmission> | null): item is SkillOmission {
  const agents = (ids: unknown) => Array.isArray(ids) && ids.length <= COPY_HARNESSES.length && ids.every((id) => COPY_HARNESSES.includes(id));
  return typeof item?.packId === "string" && typeof item.name === "string" && typeof item.directory === "string" &&
    agents(item.eligible) && agents(item.missing) && ["unreadable", "front-matter", "same-name"].includes(item.reason ?? "");
}

export function profileOmissions(home: string, profile: Profile, present: Set<HarnessId>) {
  if (!profile.on) return [];
  const base = resolvedPlace(home);
  if (base === null) return [];
  let record: Published | null;
  try {
    record = loadPublished(base, pluginSlug(profile.name), plainUnder(base));
  } catch {
    // An inaccessible record cannot identify the source of a published skill.
    return [];
  }
  return (record?.leftOut ?? []).flatMap(({ packId, name, directory, eligible, missing, reason }) => {
    const agents = eligible.filter((id) => !present.size || present.has(id));
    const without = agents.filter((id) => missing.includes(id));
    // The panel matches an omission to the directory in the saved pack, not the resolved path used to publish it.
    const saved = underResolved(packFilesRoot(base, packId), packFilesRoot(home, packId), directory) ?? directory;
    return without.length ? [{ packId, name, directory: saved, reason, missing: without, all: without.length === agents.length }] : [];
  });
}

type Wrote = { sum: string; len: number; made: Made };
// "maybe" is a name Restore kept before it created a file there: the name may hold nothing, or a file Packdeck made but
// was stopped before it could record which file that is, so it can show neither that the file is its own nor that it is not.
// Each folder is listed as the alternatives its name may hold: the verified folder found there, null for an older
// record or a skill subfolder Restore is creating, or "absent" while Restore adds or removes a skill subfolder.
type DirAlternative = Made | null | "absent";
type Published = { instance: Instance | null; leftOut?: SkillOmission[]; files: Map<string, (Wrote | null | "maybe")[]>; dirs: Map<string, DirAlternative[]> };
const isSteadyDir = (alternatives: readonly DirAlternative[] | undefined): boolean =>
  alternatives !== undefined && alternatives.length === 1 && alternatives[0] !== null && alternatives[0] !== "absent";
// The record's folder and the record file as Packdeck last saw them, so a record is put in place only over the very record
// Packdeck read or wrote last, in the folder it read it from.
type RecordSeen = { parent: string; record: string };
const isWrote = (one: Wrote | null | "maybe"): one is Wrote => one !== null && one !== "maybe";
const sameInstance = (instance: Instance | null, stat: fs.BigIntStats) =>
  instance !== null && stat.isDirectory() && stat.birthtimeNs !== 0n && instance.dev === String(stat.dev) && instance.ino === String(stat.ino) && instance.birth === String(stat.birthtimeNs);

// A check that a place is reached from Packdeck's home, as it resolves now, without a link, for a write made without
// restore's route check; it throws otherwise.
function plainUnder(home: string): (place: string) => void {
  const base = resolvedPlace(home);
  return (place) => {
    if (base === null || !(missingPlainly(place, base) || routeLeaf(place, base) !== null)) throw new PackdeckError(`${place} is reached through a link or could not be checked`, "REFUSED");
  };
}

// Whether the folder is the very one Packdeck's record for the plugin names, holding what that record lists.
function publishedAsWritten(home: string, slug: string, folder: string, check: (place: string) => void, generated?: string): boolean {
  try {
    const record = loadPublished(home, slug, check, undefined, generated);
    const stat = fs.lstatSync(folder, { bigint: true, throwIfNoEntry: false });
    if (record === null || stat === undefined || !sameInstance(record.instance, stat)) return false;
    checkPublished(folder, record, check, new Map(), []);
    return true;
  } catch {
    return false;
  }
}

// Why the folder at the plugin name of a deleted profile cannot be taken as what Packdeck published there, or null when it
// can. Names and bytes decide, not the identities the record also lists: a change set puts a copy in place of the whole
// generated folder, and a plugin no profile writes again keeps the copy's identities. Removing a folder that holds exactly
// the bytes Packdeck wrote loses nothing else. Fills observed as checkPublished does.
function orphanTrouble(home: string, slug: string, folder: string, check: (place: string) => void, observed: Map<string, string>): RouteCause | null {
  try {
    const record = loadPublished(home, slug, check);
    if (record === null) return "foreign";
    const files: Published["files"] = new Map();
    for (const [name, alternatives] of record.files) {
      const stat = fs.lstatSync(path.join(folder, ...name.split("/")), { bigint: true, throwIfNoEntry: false });
      // A Restore stopped part way lists what a name held beside what it was to hold.
      files.set(name, stat === undefined ? alternatives : alternatives.filter((one) => !isWrote(one) || BigInt(one.len) === stat.size).map((one) => (isWrote(one) ? { ...one, made: madeOf(stat) } : one)));
    }
    const unknown: string[] = [];
    const dirs: Published["dirs"] = new Map([...record.dirs].map(([dir, alternatives]): [string, DirAlternative[]] => [dir, alternatives.includes("absent") ? [null, "absent"] : [null]]));
    checkPublished(folder, { instance: null, files, dirs }, check, observed, unknown);
    return unknown.length === 0 ? null : "foreign";
  } catch (error) {
    return error instanceof RouteChanged ? error.cause : error instanceof OverBudget ? "budget" : "foreign";
  }
}

// The record's text, the same for every record with the same content.
function recordText(record: Omit<Published, "instance">, instance: Instance | null): string {
  const made = (one: Made) => ({ dev: String(one.dev), ino: String(one.ino), birth: String(one.birth) });
  const dirOne = (one: DirAlternative) => (one === null || one === "absent" ? one : made(one));
  const byName = <T>(entries: Iterable<[string, T]>) => [...entries].sort(([one], [other]) => (one < other ? -1 : one > other ? 1 : 0));
  return (
    JSON.stringify({
      folder: instance,
      ...(record.leftOut?.length ? { leftOut: record.leftOut } : {}),
      files: byName(record.files).map(([file, alternatives]) => [file, alternatives.map((one) => (isWrote(one) ? { sum: one.sum, len: one.len, made: made(one.made) } : one))]),
      dirs: byName(record.dirs).map(([dir, alternatives]) => [dir, alternatives.length === 1 && alternatives[0] !== "absent" ? dirOne(alternatives[0]) : alternatives.map(dirOne)]),
    }) + "\n"
  );
}

// A folder by its volume and file number, or null when the look gives no usable number.
const folderId = (stat: fs.BigIntStats | undefined) => (stat !== undefined && stat.isDirectory() && stat.ino !== 0n ? `${stat.dev}:${stat.ino}` : null);

// folder is either the published folder's open handle, still held, so no folder can have taken its name and number yet, or
// the instance an earlier record named. Every place is checked before it is used; the record is written whole under a fresh
// name of its own, created only, and put in place by one rename, so a record is never read half written and nothing else
// is written over. With seen given, the record is put in place only in the very folder, and over the very record, Packdeck
// read or wrote last, and seen is then moved on to the record just written; a record changed by anything else since is
// left as it is. A fresh record that cannot be put in place is removed again only while it is the file Packdeck created as
// its handle last saw it once the whole record was written.
function savePublished(home: string, slug: string, record: Omit<Published, "instance">, folder: { held: number | null } | { instance: Instance | null }, check: (place: string) => unknown, seen?: RecordSeen): void {
  const place = publishedRecord(home, slug);
  const parent = path.dirname(place);
  const inParent = (at: string) => {
    check(at);
    const id = folderId(fs.lstatSync(parent, { bigint: true, throwIfNoEntry: false }));
    if (id === null || (seen !== undefined && id !== seen.parent)) throw new PackdeckError(`${parent} is not the folder Packdeck keeps its records in`);
  };
  // A save over a record read is made only in the folder it was read from, so that folder is never made again.
  if (seen === undefined) {
    check(parent);
    if (pluginWriteActive()) ensurePluginDirectory(parent);
    else {
      try {
        fs.mkdirSync(parent);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
    }
  }
  inParent(parent);
  const folderStat = "held" in folder && folder.held !== null ? fs.fstatSync(folder.held, { bigint: true }) : null;
  const instance: Instance | null = "instance" in folder ? folder.instance : folderStat && folderStat.isDirectory() && folderStat.birthtimeNs !== 0n ? { dev: String(folderStat.dev), ino: String(folderStat.ino), birth: String(folderStat.birthtimeNs) } : null;
  const next = preparePluginCopy(`${place}.${randomBytes(8).toString("hex")}.next`, [instance, null].map((made) => heldFile(recordText(record, made))));
  inParent(next);
  // On POSIX the record's mode is owner-only within the process's mask, set on the handle rather than left to the create,
  // since a folder's inherited default access list can take the place of the mask there. It gives group and others no
  // access, and the owner read and write within the mask, whatever owner access an inherited list would have given. On
  // Windows the mode sets only whether the file may be written, and who may read it follows the folder's own access rules.
  // The record is held to this mode, not to what a look at it shows, which a change before that look would already carry.
  const perm = 0o600 & ~process.umask();
  const fd = fs.openSync(next, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW ?? 0), perm);
  // The fresh record as its handle last saw it once the whole record was written to it, and those bytes. Only that version
  // is put in place, taken as the record saved, or removed again; anything else at its name is left and named.
  let created: Made | undefined;
  let closing: fs.BigIntStats | undefined;
  let written: Buffer = Buffer.alloc(0);
  // The fresh record's version once it was read back as those bytes.
  let verified: string | undefined;
  let committed = false;
  try {
    try {
      fs.fchmodSync(fd, perm);
      created = madeOf(fs.fstatSync(fd, { bigint: true }));
      const writeWhole = (bytes: Buffer) => {
        fs.ftruncateSync(fd, 0);
        writeAll(fd, bytes);
        written = bytes;
      };
      const bytes = Buffer.from(recordText(record, instance));
      writeWhole(bytes);
      // A new folder's creation time is kept only once the record's own write time, on the same volume's clock, comes after
      // it while the folder is still held; until it does, the record is written again, for at most a few seconds, since a
      // coarse clock can keep both in one tick. A creation time the clock was not seen to pass is not kept, and a later
      // Restore leaves the plugin as it is.
      if (folderStat !== null && instance !== null) {
        const until = Date.now() + 3000;
        let stamped = fs.fstatSync(fd, { bigint: true });
        while (stamped.dev === folderStat.dev && stamped.mtimeNs <= folderStat.birthtimeNs && Date.now() < until) {
          writeWhole(bytes);
          stamped = fs.fstatSync(fd, { bigint: true });
        }
        if (stamped.dev !== folderStat.dev || stamped.mtimeNs <= folderStat.birthtimeNs) writeWhole(Buffer.from(recordText(record, null)));
      }
      closing = fs.fstatSync(fd, { bigint: true });
    } finally {
      try {
        fs.closeSync(fd);
      } catch (error) {
        // A record whose close failed may not hold what its handle saw, so it is not taken as written.
        closing = undefined;
        throw error;
      }
    }
    if (created === undefined || closing === undefined) throw new PackdeckError(`${next} is no longer the record Packdeck wrote`);
    // The fresh record is read back before it replaces the record there, and is put in place, or removed again, only as the
    // version that holds the very bytes written, as its handle last saw it.
    const ready = writtenVersion(next, created, closing, written, perm, inParent);
    if (ready === null || ready !== mark(closing)) throw new PackdeckError(`${next} is no longer the record Packdeck wrote`);
    verified = ready;
    // At the move the folder both names are in is checked first, then both sides are looked at, one straight after the other
    // with nothing else between: the fresh record as the version read back, then the record there as the one read or last
    // written. A path can only be looked at and then moved, not held while it moves, so a change in the moment between the
    // last look and the move is not seen; the fresh record is read back again at its name after it, so a change to it there is.
    inParent(next);
    inParent(place);
    const moving = fs.lstatSync(next, { bigint: true, throwIfNoEntry: false });
    if (moving === undefined || !moving.isFile() || !isMade(created, moving) || mark(moving) !== verified) throw new PackdeckError(`${next} is no longer the record Packdeck wrote`);
    const there = fs.lstatSync(place, { bigint: true, throwIfNoEntry: false });
    if (seen !== undefined ? there === undefined || mark(there) !== seen.record : there !== undefined && !there.isFile()) throw new PackdeckError(`${place} is not the record Packdeck read`);
    replacePluginPath(place, next);
    committed = true;
    // Some volumes change a file's change time as it is renamed, so the record is read back again under its own name: it is
    // taken as saved, and the next save held to it, only as the very file written, with the very bytes and permissions
    // written, seen unchanged across the read and still at its name.
    const kept = writtenVersion(place, created, closing, written, perm, inParent);
    if (kept === null) throw new PackdeckError(`${place} is not the record Packdeck wrote`);
    if (seen !== undefined) seen.record = kept;
  } catch (error) {
    if (!committed && error instanceof Error) {
      let removed = false;
      try {
        inParent(next);
        const left = fs.lstatSync(next, { bigint: true, throwIfNoEntry: false });
        if (left === undefined) removed = true;
        else if (left.isFile() && created !== undefined && isMade(created, left) && verified !== undefined && mark(left) === verified) {
          fs.unlinkSync(next);
          removed = true;
        // Another file, or this one changed since its handle last saw it, is left even with the very bytes written.
        } else if ((created !== undefined && !(left.isFile() && isMade(created, left))) || (closing !== undefined && mark(left) !== mark(closing))) leavePluginCopy(next);
      } catch {
        // Named below.
      }
      // A set's recovery removes a record it can show is this one, and names any other itself.
      if (!removed && !pluginWriteActive()) error.message += `; Packdeck left ${next} as it is, the record it began there, which it could not show is still the one it wrote`;
    }
    throw error;
  }
}

// The permissions a file given perm reads back with. Windows keeps only whether a file may be written, and reports either
// 0o666 or 0o444 whatever else perm asked for.
function permissionsOf(perm: number): bigint {
  return BigInt(process.platform === "win32" ? (perm & 0o200 ? 0o666 : 0o444) : perm & 0o7777);
}

// The version of the file at place, read whole without following a link, when it is the file created, holding the bytes
// written, with the permissions Packdeck gave it, and the size and write time its handle last saw; null when it is anything
// else. The permissions are held to perm, not to the handle's last look, which a change before that look would already show.
// A failure to read it for another reason than what is at the name is thrown, not taken as a different file.
function writtenVersion(place: string, created: Made, closing: fs.BigIntStats, written: Buffer, perm: number, check: (place: string) => unknown): string | null {
  check(place);
  let fd: number;
  try {
    fd = fs.openSync(place, OPEN_PLAIN);
  } catch (error) {
    if (["ENOENT", "ENOTDIR", "EISDIR", "ELOOP", "EMLINK"].includes((error as NodeJS.ErrnoException).code ?? "")) return null;
    throw error;
  }
  try {
    const opened = fs.fstatSync(fd, { bigint: true });
    if (!opened.isFile() || !isMade(created, opened) || (opened.mode & 0o7777n) !== permissionsOf(perm) || opened.mode !== closing.mode || opened.size !== closing.size || opened.mtimeNs !== closing.mtimeNs || opened.size !== BigInt(written.length)) return null;
    check(place);
    // One byte more than was written, so a record that grew is seen.
    const bytes = Buffer.alloc(written.length + 1);
    let got = 0;
    for (let n = fs.readSync(fd, bytes, 0, bytes.length, 0); n > 0 && got + n <= written.length; n = got < bytes.length ? fs.readSync(fd, bytes, got, bytes.length - got, got) : 0) got += n;
    if (got !== written.length || !bytes.subarray(0, got).equals(written)) return null;
    if (mark(fs.fstatSync(fd, { bigint: true })) !== mark(opened)) return null;
    check(place);
    const named = fs.lstatSync(place, { bigint: true, throwIfNoEntry: false });
    return named !== undefined && named.isFile() && mark(named) === mark(opened) ? mark(opened) : null;
  } finally {
    fs.closeSync(fd);
  }
}

// null when there is no record, it cannot be read as one, or it is larger than Packdeck reads, so nothing is taken as
// published. The record is read only on a checked route, and only as the very file the check after its open saw there.
// seen, when given, receives the record's folder and the record file as read, and a record whose folder or file gives no
// usable file number is not taken, since a later save could not be bound to it.
function loadPublished(home: string, slug: string, check: (place: string) => unknown, seen?: RecordSeen, generated?: string): Published | null {
  const place = generated === undefined ? publishedRecord(home, slug) : path.join(generated, "published", `${slug}.json`);
  let text: string;
  check(place);
  let fd: number;
  try {
    fd = fs.openSync(place, OPEN_PLAIN);
  } catch {
    return null;
  }
  try {
    const stat = fs.fstatSync(fd, { bigint: true });
    if (!stat.isFile() || stat.size > BigInt(RECORD_LIMIT)) return null;
    check(place);
    const parent = folderId(fs.lstatSync(path.dirname(place), { bigint: true, throwIfNoEntry: false }));
    const chunks: Buffer[] = [];
    let got = 0;
    const chunk = Buffer.alloc(1 << 16);
    for (let n = fs.readSync(fd, chunk, 0, chunk.length, got); n > 0; n = fs.readSync(fd, chunk, 0, chunk.length, got)) {
      got += n;
      if (got > RECORD_LIMIT) return null;
      chunks.push(Buffer.from(chunk.subarray(0, n)));
    }
    // The bytes read are the version the handle saw before and after they were read, and the name still leads to that very
    // version, so the mark kept for a later save is the record's as read.
    check(place);
    const named = fs.lstatSync(place, { bigint: true, throwIfNoEntry: false });
    if (mark(fs.fstatSync(fd, { bigint: true })) !== mark(stat) || named === undefined || !named.isFile() || mark(named) !== mark(stat) || named.size !== BigInt(got)) return null;
    if (seen !== undefined) {
      if (parent === null || named.ino === 0n || folderId(fs.lstatSync(path.dirname(place), { bigint: true, throwIfNoEntry: false })) !== parent) return null;
      seen.parent = parent;
      seen.record = mark(named);
    }
    text = Buffer.concat(chunks).toString("utf8");
  } catch (error) {
    if (error instanceof RouteChanged) throw error;
    return null;
  } finally {
    fs.closeSync(fd);
  }
  try {
    const record = JSON.parse(text) as { folder?: unknown; files?: unknown; dirs?: unknown; leftOut?: unknown };
    if (!Array.isArray(record.files) || !Array.isArray(record.dirs)) return null;
    const number = (value: unknown) => (typeof value === "string" && /^\d+$/.test(value) ? BigInt(value) : null);
    const madeIn = (value: unknown): Made | null => {
      const one = value as Record<string, unknown> | null | undefined;
      const [dev, ino, birth] = [number(one?.dev), number(one?.ino), number(one?.birth)];
      return dev === null || ino === null || birth === null ? null : { dev, ino, birth };
    };
    const folder = record.folder as Record<string, unknown> | null | undefined;
    const instance = folder && number(folder.dev) !== null && number(folder.ino) !== null && number(folder.birth) !== null ? { dev: String(folder.dev), ino: String(folder.ino), birth: String(folder.birth) } : null;
    const files = new Map<string, (Wrote | null | "maybe")[]>();
    for (const entry of record.files as unknown[]) {
      if (!Array.isArray(entry) || typeof entry[0] !== "string" || !Array.isArray(entry[1]) || entry[1].length === 0) return null;
      const alternatives: (Wrote | null | "maybe")[] = [];
      for (const one of entry[1] as unknown[]) {
        if (one === null || one === "maybe") {
          alternatives.push(one);
          continue;
        }
        const { sum, len, made } = one as { sum?: unknown; len?: unknown; made?: unknown };
        const created = madeIn(made);
        if (typeof sum !== "string" || typeof len !== "number" || !Number.isSafeInteger(len) || len < 0 || created === null) return null;
        alternatives.push({ sum, len, made: created });
      }
      files.set(entry[0], alternatives);
    }
    // A folder is listed with the folder found there when the record was verified, by its name alone in a record
    // written before folders were, or as an array of alternatives while Restore adds or removes a skill subfolder.
    const dirOne = (value: unknown): DirAlternative | undefined => (value === null || value === "absent" ? value : madeIn(value) ?? undefined);
    const dirs = new Map<string, DirAlternative[]>();
    for (const entry of record.dirs as unknown[]) {
      if (typeof entry === "string") dirs.set(entry, [null]);
      else if (Array.isArray(entry) && typeof entry[0] === "string") {
        if (Array.isArray(entry[1])) {
          if (entry[1].length === 0) return null;
          const alternatives: DirAlternative[] = [];
          for (const one of entry[1] as unknown[]) {
            const parsed = dirOne(one);
            if (parsed === undefined) return null;
            alternatives.push(parsed);
          }
          dirs.set(entry[0], alternatives);
        } else {
          const parsed = dirOne(entry[1]);
          if (parsed === undefined || parsed === "absent") return null;
          dirs.set(entry[0], [parsed]);
        }
      } else return null;
    }
    const leftOut = Array.isArray(record.leftOut) ? record.leftOut.filter(isSkillOmission) : [];
    return { instance, files, dirs, leftOut };
  } catch {
    return null;
  }
}

function recordStaged(staged: Staged, relative: string, entry: { sum: string; len: number }): void {
  staged.files.set(relative, entry);
  for (let slash = relative.lastIndexOf("/"); slash > 0; slash = relative.lastIndexOf("/", slash - 1)) staged.dirs.add(relative.slice(0, slash));
}

// What one look at an entry shows of it that a change to it, or to what a folder lists, also changes.
const mark = (stat: fs.BigIntStats) => `${stat.dev}:${stat.ino}:${stat.mode}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;

// Whether every entry a walk observed is still as it saw it, each looked at again under check: a file changed, added to or
// removed from a folder changes that folder's or that file's mark. The work is one look per entry the walk was bounded to.
// A change within one tick of the volume's clock of the walk's own look is not seen, and neither is one after this look.
function unchangedSince(observed: Map<string, string>, check: (place: string) => unknown): boolean {
  for (const [place, before] of observed) {
    check(place);
    const now = fs.lstatSync(place, { bigint: true, throwIfNoEntry: false });
    if (now === undefined || mark(now) !== before) return false;
  }
  return true;
}

// Whether a published plugin holds exactly what Packdeck's record lists: every folder recorded and no other, and every file
// recorded and no other, each the very file Packdeck created there, of the length and bytes recorded, read under check;
// a name the record says may hold nothing may be missing. A plain file at a "maybe" name that is none of the files recorded
// there is neither read nor counted as the plugin's: its name goes in leftovers. Returns what each file found is, by name,
// and fills observed with the mark of every entry as the walk last saw it, the folder itself included. Whatever the record
// says, the walk lists, reads and allocates no more than OWNERSHIP_LIMITS, and stops with OverBudget past them. A folder the
// record lists with the folder found there must be that very folder; folders, when given, receives each folder found by
// its place, the plugin's own folder included.
function checkPublished(directory: string, record: Published, check: (place: string) => unknown, observed: Map<string, string>, leftovers: string[], folders?: Map<string, Made>, fileModes?: Map<string, bigint>): Map<string, Wrote> {
  let total = 0;
  for (const alternatives of record.files.values()) total += Math.max(0, ...alternatives.map((one) => (isWrote(one) ? one.len : 0)));
  const entries = record.files.size + record.dirs.size;
  if (entries > OWNERSHIP_LIMITS.entries || total > OWNERSHIP_LIMITS.bytes) throw new OverBudget(`${directory} holds more than Packdeck checks`);
  const found: { name: string; place: string; stat: fs.BigIntStats }[] = [];
  const foundDirs = new Set<string>();
  let seen = 0;
  const list = (folder: string, relative: string) => {
    check(folder);
    const stream = fs.opendirSync(folder);
    try {
      for (let entry = stream.readSync(); entry !== null; entry = stream.readSync()) {
        if (++seen > entries) throw new PackdeckError(`${folder} holds more than Packdeck published there`);
        const place = path.join(folder, entry.name);
        check(place);
        const stat = fs.lstatSync(place, { bigint: true });
        const name = relative === "" ? entry.name : `${relative}/${entry.name}`;
        if (stat.isDirectory()) {
          const alternatives = record.dirs.get(name);
          if (alternatives === undefined || stat.ino === 0n || !alternatives.some((one) => one === null || (one !== "absent" && isMade(one, stat)))) {
            throw new PackdeckError(`${place} is not a folder Packdeck made there`);
          }
          observed.set(place, mark(stat));
          folders?.set(place, madeOf(stat));
          foundDirs.add(name);
          list(place, name);
        } else if (stat.isFile()) {
          if (!record.files.get(name)?.some((one) => one !== null)) throw new PackdeckError(`${place} is not a file Packdeck wrote there`);
          observed.set(place, mark(stat));
          found.push({ name, place, stat });
        } else throw new PackdeckError(`${place} is a link or not a plain file`, "REFUSED");
      }
    } finally {
      stream.closeSync();
    }
  };
  check(directory);
  const root = fs.lstatSync(directory, { bigint: true });
  if (!root.isDirectory() || root.ino === 0n) throw new PackdeckError(`${directory} is not a folder Packdeck can tell apart`);
  observed.set(directory, mark(root));
  folders?.set(directory, madeOf(root));
  list(directory, "");
  for (const [name, alternatives] of record.dirs) {
    if (!foundDirs.has(name) && !alternatives.includes("absent")) throw new PackdeckError(`${directory} lacks a folder Packdeck made there`);
  }
  const present = new Set(found.map(({ name }) => name));
  for (const [name, alternatives] of record.files) if (!present.has(name) && !alternatives.some((one) => one === null || one === "maybe")) throw new PackdeckError(`${directory} lacks ${name}, which Packdeck wrote there`);
  const actual = new Map<string, Wrote>();
  const chunk = Buffer.alloc(1 << 16);
  let read = 0;
  for (const { name, place, stat } of found) {
    const alternatives = record.files.get(name)!;
    if (!alternatives.some((one) => isWrote(one) && isMade(one.made, stat))) {
      if (!alternatives.includes("maybe")) throw new PackdeckError(`${place} is not the file Packdeck created there`);
      leftovers.push(name);
      continue;
    }
    check(place);
    const fd = fs.openSync(place, OPEN_PLAIN);
    try {
      const opened = fs.fstatSync(fd, { bigint: true });
      if (!opened.isFile() || opened.dev !== stat.dev || opened.ino !== stat.ino) throw new PackdeckError(`${place} is not the file that was listed`);
      const wrote = alternatives.find((one): one is Wrote => isWrote(one) && isMade(one.made, opened));
      if (wrote === undefined) throw new PackdeckError(`${place} is not the file Packdeck created there`);
      if (opened.size !== BigInt(wrote.len)) throw new PackdeckError(`${place} is not the length Packdeck wrote`);
      check(place);
      const each = createHash("sha256");
      let got = 0;
      for (let n = fs.readSync(fd, chunk, 0, Math.min(chunk.length, wrote.len + 1 - got), got); n > 0; n = fs.readSync(fd, chunk, 0, Math.min(chunk.length, wrote.len + 1 - got), got)) {
        each.update(chunk.subarray(0, n));
        got += n;
        read += n;
        if (read > OWNERSHIP_LIMITS.bytes) throw new OverBudget(`${directory} holds more than Packdeck checks`);
        if (got > wrote.len) break;
      }
      if (got !== wrote.len || each.digest("hex") !== wrote.sum) throw new PackdeckError(`${place} differs from what Packdeck wrote`);
      // The bytes hashed are the version the handle saw before and after they were read, and the name still leads to that
      // very version, so the mark every later change is held to is the one whose bytes were checked.
      check(place);
      const version = mark(opened);
      const after = fs.lstatSync(place, { bigint: true });
      if (mark(fs.fstatSync(fd, { bigint: true })) !== version || !after.isFile() || !isMade(wrote.made, after) || mark(after) !== version) throw new PackdeckError(`${place} changed while it was read`, "CONFLICT");
      observed.set(place, version);
      actual.set(name, wrote);
      fileModes?.set(name, opened.mode & 0o7777n);
    } finally {
      fs.closeSync(fd);
    }
  }
  return actual;
}

// The version of a staged plugin: every file by its relative name and bytes. A link, an entry that is neither plain file
// nor folder, a listing that fails or a read that does not find the very file listed is refused, never skipped, so the
// version cannot name a plugin that holds something it did not hash.
function contentHash(directory: string): string {
  const hash = createHash("sha256");
  const files: { name: string; identity: string }[] = [];
  const list = (folder: string, relative: string) => {
    const stream = fs.opendirSync(folder);
    try {
      for (let entry = stream.readSync(); entry !== null; entry = stream.readSync()) {
        if (entry.name === ".git" || entry.name === "node_modules") continue;
        const place = path.join(folder, entry.name);
        const stat = fs.lstatSync(place, { bigint: true });
        const name = relative === "" ? entry.name : `${relative}/${entry.name}`;
        if (stat.isDirectory()) list(place, name);
        else if (stat.isFile()) files.push({ name, identity: `${stat.dev}:${stat.ino}` });
        else throw new PackdeckError(`${place} is a link or not a plain file, so the plugin's version was not read`, "REFUSED");
      }
    } finally {
      stream.closeSync();
    }
  };
  list(directory, "");
  for (const { name, identity } of files.sort((one, other) => (one.name < other.name ? -1 : one.name > other.name ? 1 : 0))) {
    const place = path.join(directory, ...name.split("/"));
    const fd = fs.openSync(place, OPEN_PLAIN);
    try {
      const opened = fs.fstatSync(fd, { bigint: true });
      if (!opened.isFile() || `${opened.dev}:${opened.ino}` !== identity) throw new PackdeckError(`${place} is not the file that was listed, so the plugin's version was not read`);
      const bytes = fs.readFileSync(fd);
      hash.update(`${name}\0${bytes.length}\0`).update(bytes);
    } finally {
      fs.closeSync(fd);
    }
  }
  return hash.digest("hex");
}

type EditAgentSettings = (file: string, mutate: (text: string, place: string) => string, confirm?: (place: string) => void, agent?: HarnessId) => string;

// Keep takeover records for left-out agents so an unavailable folder does not lose them while open agents update.
function keepLeftOutTakeovers(previous: StateFile["takeovers"], found: StateFile["takeovers"], homes: Homes): StateFile["takeovers"] {
  const homeOf = (agent: AgentId) => (agent === "claude" ? homes.claude : agent === "codex" ? homes.codex : homes.gemini);
  return [
    ...found,
    ...previous.filter((item) => isLeftOut(homeOf(item.agent)) && !found.some((other) => other.agent === item.agent && other.pluginId === item.pluginId)),
  ];
}

// Releases any journaled installed-plugin takeover that current profiles and single-skill-switch no longer manage,
// including one left behind in a folder that was unavailable when the setting or profile changed.
function releasePlugins(
  edit: EditAgentSettings,
  homes: Homes,
  state: StateFile,
  profiles: Profile[],
  takeovers: StateFile["takeovers"],
  previousTakeovers: StateFile["takeovers"],
  singleSkillSwitch: boolean,
  mayChange: (slug: string) => boolean,
  notices?: string[],
): void {
  const candidates = [
    ...takeovers,
    ...previousTakeovers.filter((item) => !takeovers.some((other) => other.agent === item.agent && other.pluginId === item.pluginId)),
  ];
  for (const taken of candidates) {
    if (homes.inactiveAgents?.includes(taken.agent)) continue;
    const after = desiredPlugins(taken.agent, profiles, takeovers, singleSkillSwitch);
    if (after.has(taken.pluginId)) continue;
    const file = taken.agent === "claude" ? path.join(homes.claude, "settings.json")
      : taken.agent === "codex" ? path.join(homes.codex, "config.toml")
      : taken.agent === "antigravity" ? path.join(homes.gemini, "config.json") : null;
    if (!file) continue;
    const id = taken.agent === "antigravity" ? taken.pluginId.split("@")[0] : taken.pluginId;
    if (taken.agent === "antigravity" && !mayChange(id)) continue;
    const pointer = taken.agent === "claude" ? `json:enabledPlugins/${id}`
      : taken.agent === "codex" ? `toml-key:[plugins."${id}"]/enabled` : `json:plugins/${id}`;
    const book = state.files[bookKey(file)];
    const entry = book?.entries.find((item) => item.pointer === pointer);
    if (!entry) continue;
    let restored = false;
    let leftAlone: "unverified" | "changed" | null = null;
    let targetPlace = file;
    edit(file, (raw, place) => {
      const run = (text: string) => {
        targetPlace = place;
        // The entry undone is the one recorded for the file about to be written.
        if (place !== book.path) return text;
        if (entry.wrote === undefined) {
          leftAlone = "unverified";
          return text;
        }
        if (pointer.startsWith("json:")) {
          const parts = pointer.slice(5).split("/");
          const key = parts.pop()!;
          if (jsonBefore(text, parts, key) !== entry.wrote) {
            leftAlone = "changed";
            return text;
          }
        } else if (pointer.startsWith("toml-key:")) {
          const body = pointer.slice("toml-key:".length);
          const slash = body.lastIndexOf("/");
          const header = body.slice(0, slash);
          const key = body.slice(slash + 1);
          if (assignmentValue(text, header, key) !== entry.wrote) {
            leftAlone = "changed";
            return text;
          }
        }
        restored = true;
        return undoEntry(text, entry.pointer, entry.before, entry.wrote);
      };
      return taken.agent === "antigravity" ? editAntigravityConfig(raw, run) : run(raw);
    }, taken.agent === "antigravity" ? (place) => { if (restored) confirmAntigravity(path.dirname(place), state, [id]); } : undefined, taken.agent);
    if (leftAlone) {
      // Drop the declined takeover entry from the journal so a later Restore does not overwrite the hand-edited or unverified key.
      book.entries = book.entries.filter((item) => item !== entry);
      if (taken.agent === "codex") {
        book.entries = book.entries.filter((item) => !(item.pointer === `toml-present:[plugins."${id}"]` && item.before === "absent"));
      }
      notices?.push(
        leftAlone === "unverified"
          ? `Packdeck left ${taken.pluginId} alone in ${targetPlace} because its record does not name the value Packdeck last wrote there.`
          : `Packdeck left ${taken.pluginId} alone in ${targetPlace} because it changed since Packdeck wrote it.`,
      );
      continue;
    }
    if (!restored) continue;
    book.entries = book.entries.filter((item) => item !== entry);
    if (taken.agent === "codex") {
      const table = book.entries.find((item) => item.pointer === `toml-present:[plugins."${id}"]`);
      if (table && table.before === "absent") {
        edit(file, (text, place) => (place === book.path ? undoEntry(text, table.pointer, table.before) : text), undefined, taken.agent);
        book.entries = book.entries.filter((item) => item !== table);
      }
    }
  }
}

// Grok Build. Packdeck publishes each profile's plugin to $GROK_HOME/plugins/<slug>/ itself and edits
// $GROK_HOME/config.toml; it never runs `grok plugin install`, `enable` or `disable`. A folder there is Packdeck's only
// while a record made when Packdeck published it still matches the folder, so one a person put there, or changed after, is
// left as it is. Inactive Claude-enabled pd-* slugs are explicitly added to [plugins].disabled so Grok never falls
// through to Claude Code's enabledPlugins, and buildApplyDedupePlan omits overlapping skills, hooks, and agents per harness.
export const grokConfigFile = (options: ApplyOptions): string => path.join(options.homes.grok, "config.toml");

// A journal for Grok's config.toml holding only the entries Packdeck's Grok edits make.
function grokOwnJournal(journal: FileJournal, options: ApplyOptions): boolean {
  return sameFile(journal.path, grokConfigFile(options)) && journal.entries.every((entry) => /^(?:tarr:|tarr-key:|tarr-raw:|toml-present:\[(?:plugins|skills|compat\.claude|compat\.cursor|subagents\.toggle)\]$|toml-key:\[compat\.(?:claude|cursor)\]\/(?:skills|agents|hooks)$|toml-keyu?:\[subagents\.toggle\]\/.+$)/.test(entry.pointer));
}

function copyPlainTree(from: string, to: string): void {
  fs.mkdirSync(to);
  for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
    const source = path.join(from, entry.name);
    if (entry.isDirectory()) copyPlainTree(source, path.join(to, entry.name));
    else if (entry.isFile()) fs.copyFileSync(source, path.join(to, entry.name));
    else throw new PackdeckError(`${source} is not a plain file or folder, so it was not copied`, "REFUSED");
  }
}

// What a switch changed in Grok's plugins folder. Each closure is registered the moment its move has happened, so a
// later failure can reverse exactly that move: undo puts a folder back when the switch fails, settle drops what was
// kept aside once it has not. Both give back a line for anything they had to leave. only is the one in PluginWrites: a copy
// already there of any other plugin stays.
type GrokChanges = { stages: string[]; notices: string[]; changed: boolean; undo: Array<() => string | null>; settle: Array<() => string | null>; only?: ReadonlySet<string>; held?: string[] };

// What was in each agent's folder a switch writes settings in when it began: each name in it, and in Grok's each copy on
// record. A drive that drops out can leave the folder open but empty, just as it looks before Packdeck's first switch.
// Writing afresh there would replace the record Restore needs once the files are back.
function readHeld(options: ApplyOptions, state: StateFile): Map<HarnessId, string[]> {
  return new Map(settingsFolders(options.homes).map(({ agent, folder }) => {
    let names: string[];
    try {
      names = fs.readdirSync(folder);
    } catch {
      // A folder that is not there yet holds nothing, and one that cannot be opened is refused where the switch reaches it.
      return [agent, []];
    }
    const copies = agent !== "grok" ? [] : Object.keys(state.grokPlugins ?? {}).filter((copy) => insideRoot(copy, [placeKey(folder)]) && pathExists(copy));
    return [agent, [...names.map((name) => path.join(folder, name)), ...copies]];
  }));
}

// Each agent's folder a switch writes settings in, with the settings files it writes there.
function settingsFolders(homes: Homes): { agent: HarnessId; folder: string; files: string[] }[] {
  return HARNESSES.flatMap(({ id: agent, settings }) => {
    const folder = settings && homes[settings.home];
    return folder ? [{ agent, folder, files: [...(agent === "antigravity" ? ["config.json"] : []), settings.file].map((name) => path.join(folder, name)) }] : [];
  });
}

// What shows that an agent's folder lost its files, or undefined when nothing does. Something else may have been put in the
// emptied folder since, so each of files is looked for by itself as well.
function goneFrom(held: string[], files: string[]): string | undefined {
  return files.find((file) => held.includes(file) && !pathExists(file)) ?? (held.some(pathExists) ? undefined : held[0]);
}

// Why the switch stops at file when its agent's folder lost its files, or undefined when it did not.
function lostFiles(options: ApplyOptions, agent: HarnessId, held: string[], file: string): string | undefined {
  const { folder, files } = settingsFolders(options.homes).find((item) => item.agent === agent)!;
  const gone = goneFrom(held, [file, ...files]);
  return gone && `${gone} went missing during this switch, so Packdeck stopped it. Check that ${agentName(agent)}'s folder ${folder} has its files again, then switch again`;
}

// Asked before the switch takes file for one that was never there.
function assertHeld(options: ApplyOptions, agent: HarnessId, held: string[], file: string): void {
  const lost = lostFiles(options, agent, held, file);
  if (lost) throw new PackdeckError(lost);
}

// For a switch that is put back by another one: called before the first, and what it returns once that has failed. folders are
// the agents' folders that lost their files meanwhile, to be left out of the second, which would find them empty as it begins
// and set them up afresh. copies are the plugins the failed switch published in Grok's, which are out of reach with it.
export function watchAgentFolders(home: string, options: ApplyOptions): () => { folders: ClosedFolder[]; copies: string[] } {
  const before = loadState(home);
  const held = readHeld(options, before);
  const earlier = new Set(Object.values(before.grokPlugins ?? {}).map(({ hash }) => hash));
  return () => {
    const recorded = Object.entries(loadState(home).grokPlugins ?? {});
    const folders = settingsFolders(options.homes).flatMap(({ agent, folder, files }): ClosedFolder[] => {
      const gone = goneFrom(held.get(agent) ?? [], agent === "grok" ? [...files, ...recorded.map(([copy]) => copy)] : files);
      return gone === undefined ? [] : [{ path: folder, error: Object.assign(new Error(`${gone} went missing`), { code: "ENOENT" }) }];
    });
    const copies = !folders.some((folder) => folder.path === options.homes.grok) ? []
      : recorded.filter(([copy, { hash }]) => isPluginSlug(path.basename(copy)) && !earlier.has(hash) && !pathExists(copy)).map(([copy]) => copy);
    return { folders, copies };
  };
}

type Custody = { identity: string; hash: string };
// Called at each move of a folder Packdeck published, with the place it has then, so whatever a switch cannot finish or
// put back is still on record for a later switch or Restore to take away.
function recordGrok(state: StateFile, place: string, custody: Custody | null): void {
  const { [place]: _gone, ...rest } = state.grokPlugins ?? {};
  state.grokPlugins = custody ? { ...rest, [place]: custody } : rest;
}

// Why a move in Grok's plugins folder cannot be undone or finished now. Asked first, because the copies in a folder that
// went away would be taken for gone.
function grokUnreachable(folder: string): string | null {
  try {
    return isFolder(folder) ? null : `${folder} is no longer there`;
  } catch (error) {
    return `${folder} could not be opened (${(error as NodeJS.ErrnoException).code ?? errorMessage(error)})`;
  }
}

// Takes away the earlier copy a switch set aside, once the switch has succeeded.
function dropGrokAside(state: StateFile, folder: string, aside: string, custody: Custody): string | null {
  const observed = antigravityCopy(aside);
  const ours = sameCustody(observed, custody);
  if (ours) removeTree(aside, true);
  // Asked last, since a copy in a folder that went away meanwhile is taken for removed.
  const unreachable = grokUnreachable(folder);
  if (unreachable) return `Packdeck left ${aside}: ${unreachable}`;
  // Retain the expected custody when an existing aside cannot be read, so a later Restore can still verify and remove it.
  if (!ours && observed === null && pathExists(aside)) {
    const unopened = unopenedGrokCopy(aside, custody);
    return unopened ? leftUnopened(unopened, path.basename(aside), "run Restore") : `Packdeck left ${aside}: it could not be read to confirm it is the earlier copy it set aside`;
  }
  recordGrok(state, aside, null);
  return ours ? null : `Packdeck left ${aside}: it is no longer the earlier copy it set aside`;
}
export const sameCustody = (a: Custody | null, b: Custody | null): boolean => a !== null && b !== null && a.identity === b.identity && a.hash === b.hash;

function pathExists(target: string): boolean {
  try {
    fs.lstatSync(target);
    return true;
  } catch (error) {
    // Only a name that is not there is absent; one that cannot be read is unchecked, so it counts as taken.
    const code = (error as NodeJS.ErrnoException).code;
    return code !== "ENOENT";
  }
}

// The first part of a file or folder, by name, that cannot be opened, if there is one within left entries. Links are not
// followed.
function unopenedIn(folder: string, left: number = SOURCE_LIMITS.files): ClosedFolder | undefined {
  let at = folder;
  const open = (target: string): void => {
    at = target;
    const stat = fs.lstatSync(target);
    if (stat.isFile()) fs.closeSync(fs.openSync(target, OPEN_PLAIN));
    if (!stat.isDirectory()) return;
    const names: string[] = [];
    const listed = eachEntry(target, (entry) => {
      if (left <= 0) return false;
      left -= 1;
      names.push(entry.name);
      return true;
    });
    // Without search permission a folder still lists, and an empty one has no name inside that would fail to open.
    const error = listed && names.length === 0 ? closedBy(target) : undefined;
    if (error) throw error;
    for (const name of names.sort()) open(path.join(target, name));
  };
  try {
    open(folder);
    return undefined;
  } catch (error) {
    if (isGone(error)) return undefined;
    return outermostClosed(at) ?? { path: at, error: error as NodeJS.ErrnoException };
  }
}

const isPermissionError = (error: unknown): boolean => ["EACCES", "EPERM"].includes((error as NodeJS.ErrnoException)?.code ?? "");

function deniedFolder(target: string, error: unknown): ClosedFolder | undefined {
  if (!isPermissionError(error)) return undefined;
  const closed = outermostClosed(target);
  return closed && isPermissionError(closed.error) ? closed : { path: target, error: error as NodeJS.ErrnoException };
}

// The file or folder in a copy whose permissions keep one part of that copy from being read, if any do. A part that is a
// link, is reached through one or is outside the copy is unread for that alone, and what is there may be somebody else's.
// Only the part itself is tried, not what is in it, which would read past the limit the copy was read under.
function closedPart(copy: string, file: string): ClosedFolder | undefined {
  const part = path.join(copy, file);
  let stopped = false;
  if (routeLeaf(part, copy, undefined, () => { stopped = true; }) === null && !stopped) return undefined;
  const closed = unopenedIn(part, 0);
  return closed && isPermissionError(closed.error) ? closed : undefined;
}

// The part of a folder Packdeck published for Grok Build that cannot be opened, so that a message can name it. Only the
// words depend on this, since a folder that cannot be read whole never passes sameCustody. A folder seen to be another one
// than Packdeck recorded is not Packdeck's, closed or not; with the plugins folder closed, nothing tells which one it is, or
// that one is there at all.
function unopenedGrokCopy(dest: string, recorded: Custody | undefined): ClosedFolder | undefined {
  try {
    if (antigravityIdentity(fs.lstatSync(dest, { bigint: true })) !== recorded?.identity) return undefined;
  } catch { /* unopenedIn names what keeps it from being looked at. */ }
  return unopenedIn(dest);
}

// The folder Restore's summary names for a copy it could not open. The audit names a copy for whatever is closed in it, so
// this does too. A closed folder above it hides whether the copy is there at all, so only that folder is named.
const closedPlace = (closed: ClosedFolder, dest: string): string => insideRoot(closed.path, [dest]) ? dest : closed.path;

const leftUnopened = (closed: ClosedFolder, slug: string, retry: "switch" | "run Restore"): string =>
  `${couldNotOpen(closed)}, so it left ${slug} in ${GROK_NAME} as it is. Once you can open it, ${retry} again.`;

// Grok's plugins folder as it leads now, or why Packdeck may not write there: it has to stay inside Grok's own home as
// well as the folders Packdeck writes to, so a link cannot send a publish or a removal into another root.
function grokPluginsFolder(options: ApplyOptions): { folder: string } | { refusal: string } {
  const plugins = path.join(options.homes.grok, "plugins");
  const folder = resolvedPlace(plugins);
  if (folder === null) return { refusal: `${plugins} is a link that leads nowhere or cannot be read` };
  if (!insideRoot(folder, [placeKey(options.homes.grok)])) return { refusal: `${plugins} is a link to ${folder}, outside ${GROK_NAME}'s own folder` };
  if (!insideRoot(folder, options.allowRoots.map(placeKey))) return { refusal: `${plugins} is a link to ${folder}, outside the folders Packdeck writes to` };
  // A missing folder is fine, but a file where a folder should be, in it or above it, is not a verified route.
  try {
    if (!fs.statSync(folder).isDirectory()) return { refusal: `${folder} is not a folder` };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") return { refusal: `${folder} cannot be checked: ${errorMessage(error)}` };
  }
  return { folder };
}

// Whether dest, a name taken in Grok's plugins folder, is a plain folder. With that folder closed nobody can tell whose
// plugin it is, so a write stops there.
function isPlainGrokFolder(options: ApplyOptions, dest: string): boolean {
  try {
    return fs.lstatSync(dest).isDirectory();
  } catch (error) {
    if (isGone(error)) throw error;
    throw cannotCheckPlugins("grok", { path: path.join(options.homes.grok, "plugins"), error: error as NodeJS.ErrnoException });
  }
}

function grokPreviewFiles(files: Map<string, Buffer>, skillFolders: Set<string>, overrides?: GrokPluginOverrides): Map<string, Buffer> {
  const grokFiles = new Map<string, Buffer>();
  const scopedGrok = [...skillFolders].some((dir) => dir.startsWith("grok-skills/"));
  const scopedManifest = scopedGrok || [...skillFolders].some((dir) => dir.startsWith("claude-skills/") || dir.startsWith("antigravity-skills/"));
  for (const [file, bytes] of files) {
    if ([...GROK_SKIP_TOP_DIRS].some((dir) => file.startsWith(`${dir}/`))) continue;
    if (overrides?.omitFiles?.has(file)) continue;
    if (file === "hooks/hooks.json" && overrides?.hooksJson === null) continue;
    if (GROK_MANIFEST_FILES.has(file) && (scopedManifest || hasManifestAgents(bytes))) {
      grokFiles.set(file, grokSkillsManifest(bytes, scopedGrok));
    } else if (file === "hooks/hooks.json" && Buffer.isBuffer(overrides?.hooksJson)) {
      grokFiles.set(file, overrides.hooksJson);
    } else {
      grokFiles.set(file, bytes);
    }
  }
  for (const [file, bytes] of overrides?.extraFiles ?? []) grokFiles.set(file, bytes);
  return grokFiles;
}

// What the drafted fix would do to one listed load. A refused fix changes none of them.
export function dedupeCopyChange(fix: ReturnType<typeof draftDedupeFix> | undefined): DedupeCopyChange {
  if (!fix) return () => undefined;
  const { home, options, before, state, profiles, storedPacks, packs, switches, grokMode, singleSkillSwitch, marketplace, mayChange, read, switched, codexPlace, antigravityPlugins } = fix;
  const { homes } = options;
  const approvals = loadApprovals(home);
  const grokReady = (slug?: string) => !homes.inactiveAgents?.includes("grok") && isFolder(homes.grok) &&
    (slug === undefined || foreignGrokFolder(options, state, slug) === null);
  const inventory: Inventory = new Map();
  let plan: ReturnType<typeof buildApplyDedupePlan> | undefined;
  const forSlug = (slug: string) => {
    plan ??= buildApplyDedupePlan(home, homes, profiles, packs, approvals, inventory, switches, grokMode,
      settingsAfterSwitches(home, options, before, storedPacks, switches, grokMode));
    return plan.bySlug.get(slug);
  };
  const previews = new Map<string, { files: Map<string, Buffer>; grok: Map<string, Buffer>; helpers: Map<string, RestoreHelper> }>();
  const rendered = (profile: Profile, slug: string) => {
    const known = previews.get(slug);
    if (known) return known;
    const files = new Map<string, Buffer>();
    const folders = new Set<string>();
    const overrides = new Map<string, GrokPluginOverrides>();
    const helpers = new Map<string, RestoreHelper>();
    writeProfilePlugin(home, profile, packs, approvals, inventory, files, undefined, folders, home, undefined, switches,
      undefined, forSlug(slug), overrides, homes, options.allowRoots, { notices: [], places: [], helpers });
    const result = { files, grok: grokPreviewFiles(files, folders, overrides.get(slug)), helpers };
    previews.set(slug, result);
    return result;
  };
  return (target) => {
    if (target.kind === "grok-compat") return grokReady() ? "settings" : undefined;
    if (target.kind === "grok-fallback") return grokReady(target.slug) ? "settings" : undefined;
    const { harness, slug, profile, installedInCodex } = target;
    if (harness === "antigravity") {
      // A native plugin can replace even an active profile's copy. A refused entry invalidates every switch.
      if (!profile || homes.inactiveAgents?.includes("antigravity")) return;
      if (mayChange(slug) && !antigravityPluginEnabled(antigravityPlugins, slug)) return "disable";
      return;
    }
    if (!profile || (harness === "grok" && !grokReady(slug))) return;
    if (installedInCodex) {
      if (!options.registerWithCli || !options.runner || !codexPlace || !isFolder(homes.codex)) return;
      const id = `${slug}@packdeck`;
      if (desiredPlugins("codex", profiles, state.takeovers, singleSkillSwitch).get(id) !== true) return;
      const book = state.files[bookKey(codexPlace)];
      if (!book || codexCopyProblem(book, path.dirname(codexPlace), id)) return;
      try {
        if (!marketplaceAsWritten(read(codexPlace), marketplace)) return;
        // Only a switch or a change to the generated files invalidates an otherwise current install.
        if (!switched.has(`${codexPlace}\0${id}`) && codexInstallCurrent(home, codexPlace, book, id, marketplace, () => {
          const preview: { unchangedManifest?: string } = {};
          writeProfilePlugin(home, profile, packs, approvals, inventory, preview, undefined, undefined, home, undefined, switches, undefined, forSlug(slug), undefined, homes, options.allowRoots);
          return preview.unchangedManifest;
        })) return;
      } catch {
        return;
      }
    }
    return { preview: () => {
      const { files, grok, helpers } = rendered(profile, slug);
      return { files: harness === "grok" ? grok : files, helpers, readHelper: (from, remaining) => readPackFile(from, { remaining })!.bytes };
    } };
  };
}

export function grokCustodyOf(home: string, dest: string): { key: string; custody: Custody | null; recorded: Custody | null } {
  const key = copyKey(dest);
  return { key, custody: pathExists(dest) ? antigravityCopy(dest) : null, recorded: loadState(home).grokPlugins?.[key] ?? null };
}

export function grokRecordOf(home: string, dest: string): { key: string; recorded: boolean } {
  const key = copyKey(dest);
  return { key, recorded: loadState(home).grokPlugins?.[key] !== undefined };
}

// Whether a Grok Build plugin folder Undo would touch cannot be opened while still matching Packdeck's ownership record
// (or while ~/.grok/plugins itself cannot be opened). A folder replaced with another identity stays unowned, even if closed.
export function grokUndoUnopened(home: string, dest: string, afterAbsent = false): { key: string; closed: ClosedFolder } | undefined {
  const key = copyKey(dest);
  if (afterAbsent) {
    try {
      if (fs.lstatSync(dest, { throwIfNoEntry: false }) !== undefined) return undefined;
    } catch {
      // Parent denies traversal (0000/0400); unopenedParent names it below.
    }
    const closed = unopenedParent(dest);
    return closed ? { key, closed } : undefined;
  }
  const recorded = loadState(home).grokPlugins?.[key];
  if (!recorded) return undefined;
  let closed: ClosedFolder | undefined;
  try {
    if (antigravityIdentity(fs.lstatSync(dest, { bigint: true })) !== recorded.identity) return undefined;
  } catch {
    closed = unopenedParent(dest);
    return closed ? { key, closed } : undefined;
  }
  closed = unopenedParent(dest) ?? unopenedIn(dest);
  return closed ? { key, closed } : undefined;
}

// Recorded Grok Build plugin folders that still match Packdeck's ownership record but cannot be opened (including
// folders that deny listing). Folders already left out with ~/.grok are skipped.
export function grokClosedRecorded(home: string): Array<{ dest: string; key: string; closed: ClosedFolder }> {
  const found: Array<{ dest: string; key: string; closed: ClosedFolder }> = [];
  for (const dest of Object.keys(loadState(home).grokPlugins ?? {}).sort()) {
    if (isLeftOut(dest)) continue;
    const unopened = grokUndoUnopened(home, dest, false);
    if (unopened) found.push({ dest, ...unopened });
  }
  return found;
}

// The Grok Build plugin folders a profile change can publish or take away: one per profile, and every one Packdeck
// published. What is there already is a target only while it is still that folder, by the check every write makes: a switch
// leaves anything else as it is, so Undo needs no copy of it, and an edit of a person's own plugin never blocks Undo.
export function grokPluginTargets(options: ApplyOptions, state: StateFile, profileNames: string[]): string[] {
  const checked = grokPluginsFolder(options);
  if ("refusal" in checked) return [];
  const dests = new Set(profileNames.map((name) => path.join(checked.folder, pluginSlug(name))));
  for (const recorded of Object.keys(state.grokPlugins ?? {})) if (path.dirname(recorded) === checked.folder) dests.add(recorded);
  return [...dests].filter((dest) => !pathExists(dest) || sameCustody(antigravityCopy(dest), state.grokPlugins?.[copyKey(dest)] ?? null));
}

// Throws when dest no longer lies where the checked plugins folder put it, or, given what it should hold, is no longer
// that very folder with those very contents.
function assertGrokDest(options: ApplyOptions, dest: string, expect?: Custody): void {
  const checked = grokPluginsFolder(options);
  if ("refusal" in checked || path.dirname(dest) !== checked.folder) throw new PackdeckError(`${GROK_NAME}'s plugins folder changed while ${dest} was being switched`, "CONFLICT");
  if (expect !== undefined && !sameCustody(antigravityCopy(dest), expect)) throw new PackdeckError(`${dest} changed while it was being switched for ${GROK_NAME}`, "CONFLICT");
}

// Grok Build prefers root plugin.json over .claude-plugin/plugin.json when both exist, so both manifests
// in Grok's plugin copy receive Grok's projected skills roots and drop other harnesses' agent-list overrides.
const GROK_MANIFEST_FILES = new Set([".claude-plugin/plugin.json", "plugin.json"]);

function hasManifestAgents(bytes: Buffer): boolean {
  if (!bytes.includes(Buffer.from('"agents"'))) return false;
  try {
    const parsed = JSON.parse(bytes.toString("utf8")) as Record<string, unknown>;
    return Boolean(parsed && typeof parsed === "object" && Object.prototype.hasOwnProperty.call(parsed, "agents"));
  } catch {
    return false;
  }
}

function grokSkillsManifest(bytes: Buffer, scoped: boolean): Buffer {
  try {
    const manifest = JSON.parse(bytes.toString("utf8"));
    if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) return bytes;
    manifest.skills = scoped ? ["./skills/", "./grok-skills/"] : "./skills/";
    // Grok's copy already filters its agents/ directory directly, so drop any harness-specific agent list override.
    if ("agents" in manifest) delete manifest.agents;
    return Buffer.from(JSON.stringify(manifest, null, 2) + "\n");
  } catch {
    return bytes;
  }
}

function projectedGrokManifest(bytes: Buffer, topDirs: ReadonlySet<string>): Buffer {
  const scopedGrok = topDirs.has("grok-skills");
  const scopedManifest = scopedGrok || topDirs.has("claude-skills") || topDirs.has("antigravity-skills");
  return scopedManifest || hasManifestAgents(bytes) ? grokSkillsManifest(bytes, scopedGrok) : bytes;
}

const GROK_SKIP_TOP_DIRS = new Set(["claude-skills", "codex-skills", "antigravity-skills"]);

function grokExtraEntriesIn(relative: string, extraFiles?: Map<string, Buffer>): Array<{ name: string; folder: boolean; bytes?: Buffer }> {
  if (!extraFiles || extraFiles.size === 0) return [];
  const prefix = relative === "." ? "" : `${relative}/`;
  const found = new Map<string, { name: string; folder: boolean; bytes?: Buffer }>();
  for (const [file, bytes] of extraFiles) {
    if (!file.startsWith(prefix)) continue;
    const rest = file.slice(prefix.length);
    const slash = rest.indexOf("/");
    if (slash < 0) {
      found.set(rest, { name: rest, folder: false, bytes });
    } else {
      const dir = rest.slice(0, slash);
      if (!found.has(dir)) found.set(dir, { name: dir, folder: true });
    }
  }
  return [...found.values()];
}

function copyTreeInto(from: string, to: string, grok?: GrokProjection, relative = "."): void {
  const diskEntries = fs.existsSync(from) ? fs.readdirSync(from, { withFileTypes: true }) : [];
  const seenNames = new Set<string>();
  for (const entry of diskEntries) {
    const child = relative === "." ? entry.name : `${relative}/${entry.name}`;
    if (grok && relative === "." && entry.isDirectory() && GROK_SKIP_TOP_DIRS.has(entry.name)) continue;
    seenNames.add(entry.name);
    const source = path.join(from, entry.name);
    if (entry.isDirectory()) {
      fs.mkdirSync(path.join(to, entry.name));
      grok?.made?.add(child);
      copyTreeInto(source, path.join(to, entry.name), grok, child);
    } else if (entry.isFile()) {
      if (grok?.overrides?.omitFiles?.has(child)) continue;
      if (child === "hooks/hooks.json" && grok?.overrides?.hooksJson === null) continue;
      const projectedManifest = grok?.manifests?.get(source);
      if (projectedManifest) {
        fs.writeFileSync(path.join(to, entry.name), projectedManifest, { flag: "wx" });
      } else if (child === "hooks/hooks.json" && Buffer.isBuffer(grok?.overrides?.hooksJson)) {
        fs.writeFileSync(path.join(to, entry.name), grok.overrides.hooksJson, { flag: "wx" });
      } else {
        fs.copyFileSync(source, path.join(to, entry.name));
      }
      grok?.made?.add(child);
    } else throw new PackdeckError(`${source} is not a plain file or folder, so it was not copied`, "REFUSED");
  }
  for (const extra of grokExtraEntriesIn(relative, grok?.overrides?.extraFiles)) {
    if (seenNames.has(extra.name)) continue;
    const child = relative === "." ? extra.name : `${relative}/${extra.name}`;
    if (extra.folder) {
      fs.mkdirSync(path.join(to, extra.name));
      grok?.made?.add(child);
      copyTreeInto(path.join(from, extra.name), path.join(to, extra.name), grok, child);
    } else if (extra.bytes) {
      fs.writeFileSync(path.join(to, extra.name), extra.bytes, { flag: "wx" });
      grok?.made?.add(child);
    }
  }
}

// Writes Grok Build's copy of a generated plugin at a new folder, as a switch would publish it from the profiles, yeses and
// agents' own skills as they stand now. Returns the hash that copy has in Packdeck's record of the folders it owns.
export function grokCopies(home: string, agents: Homes): (source: string, to: string) => string {
  // Packdeck leaves the folder alone while Grok Build is switched off, so the copy it holds was made while it was on.
  const homes = { ...agents, inactiveAgents: agents.inactiveAgents?.filter((id) => id !== "grok") };
  const profiles = loadProfiles(home);
  const packs = loadPacks(home);
  const approvals = loadApprovals(home);
  const switches = loadSwitches(home);
  const inventory: Inventory = new Map();
  const plan = buildApplyDedupePlan(home, homes, profiles, packs, approvals, inventory, switches, loadSettings(home).grokDedupeMode ?? "smart-omission");
  const overrides = new Map<string, GrokPluginOverrides>();
  for (const profile of profiles) {
    const slug = pluginSlug(profile.name);
    writeProfilePlugin(home, profile, packs, approvals, inventory, new Map(), undefined, undefined, home, undefined, switches, undefined, plan.bySlug.get(slug), overrides, homes);
  }
  return (source, to) => {
    const own = overrides.get(path.basename(source));
    const grok: GrokProjection = { hash: createHash("sha256"), holds: [], ...(own ? { overrides: own } : {}) };
    if (wholeCopyHash(source, grok) === null) throw new PackdeckError(`${source} could not be read whole, or holds a link`);
    preparePluginCopy(to, [heldFolder(), ...grok.holds]);
    fs.mkdirSync(to);
    copyTreeInto(source, to, grok);
    return grok.hash.digest("hex");
  };
}

// null when the plugin is published and owned; otherwise the reason Packdeck published nothing. Only a folder a record
// made when Packdeck published it still matches is replaced: one a person put there, even with the same bytes, stays.
function publishGrokPlugin(home: string, options: ApplyOptions, state: StateFile, slug: string, changes: GrokChanges, expectedHash?: string, overrides?: GrokPluginOverrides, replaceOnly?: { dest: string; custody: Custody }): string | null {
  const source = path.join(home, "generated", "marketplace", "plugins", slug);
  const grok: GrokProjection = { hash: createHash("sha256"), holds: [], ...(overrides ? { overrides } : {}) };
  const sourceHash = wholeCopyHash(source, grok);
  if (expectedHash !== undefined && sourceHash !== expectedHash) return `Packdeck did not publish ${slug} for ${GROK_NAME}: its generated plugin changed after it was verified`;
  if (sourceHash === null) return `Packdeck did not publish ${slug} for ${GROK_NAME}: its generated plugin could not be read whole, or holds a link`;
  const publishedHash = grok.hash.digest("hex");
  const checked = grokPluginsFolder(options);
  if ("refusal" in checked) return `Packdeck did not publish ${slug} for ${GROK_NAME}: ${checked.refusal}`;
  const folder = checked.folder;
  const dest = path.join(folder, slug);
  if (replaceOnly && dest !== replaceOnly.dest) return `Packdeck did not refresh ${slug} for ${GROK_NAME}: ${GROK_NAME}'s plugins folder moved from ${replaceOnly.dest} to ${dest}`;
  const key = copyKey(dest);
  let before: Custody | null = null;
  let observed: { digest: string; node: string | null } = { digest: "-", node: null };
  if (pathExists(dest)) {
    if (!isPlainGrokFolder(options, dest)) return `${GROK_NAME} has ${dest}, which is not a plain folder Packdeck made, so Packdeck left it and did not switch ${slug} for ${GROK_NAME}`;
    before = antigravityCopy(dest);
    const recorded = state.grokPlugins?.[key];
    if (!sameCustody(before, recorded ?? null)) {
      const unopened = unopenedGrokCopy(dest, recorded);
      if (unopened) return leftUnopened(unopened, slug, "switch");
      return `${GROK_NAME} already has a plugin at ${dest} that Packdeck did not publish, so Packdeck left it and did not switch ${slug} for ${GROK_NAME}`;
    }
    if (replaceOnly && !sameCustody(before, replaceOnly.custody)) return `Packdeck left ${dest} as it is: it changed while Packdeck checked it`;
    // Read only once custody is established, so an outside folder is never read through; the write inside a set replaces only this.
    observed = { digest: writeDigest(dest), node: writeNode(dest) };
    if (before!.hash === publishedHash || changes.only?.has(slug) === false) return null;
  } else {
    if (replaceOnly) return `Packdeck did not refresh ${slug} for ${GROK_NAME}: ${dest} is no longer there`;
    assertHeld(options, "grok", changes.held ?? [], key);
  }
  if (!isPluginTracked(dest)) throw new PackdeckError(`${dest} was not captured for this change set; review this set again`, "CONFLICT");
  if (!isFolder(options.homes.grok)) return `Packdeck did not publish ${slug} for ${GROK_NAME}: ${options.homes.grok} is no longer a folder`;
  try {
    if (!isFolder(folder)) {
      if (pluginWriteActive()) {
        if (!isFolder(path.dirname(folder))) return `Packdeck did not publish ${slug} for ${GROK_NAME}: ${path.dirname(folder)} is no longer a folder`;
        ensurePluginDirectory(folder);
      } else fs.mkdirSync(folder);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST" || !isFolder(folder)) {
      return `Packdeck did not publish ${slug} for ${GROK_NAME}: ${folder} cannot be made (${(error as NodeJS.ErrnoException).code ?? errorMessage(error)})`;
    }
  }
  const stage = preparePluginCopy(path.join(folder, `.${slug}.packdeck-${randomBytes(6).toString("hex")}`), [heldFolder(), ...grok.holds]);
  const aside = `${stage}.old`;
  // mkdir without recursion fails on an existing name, so the folder under the staging name is the one made here.
  fs.mkdirSync(stage);
  const madeId = antigravityCopy(stage)?.identity;
  const made = new Set<string>();
  let staged: Custody | null = null;
  let placed = false;
  try {
    copyTreeInto(source, stage, { ...grok, made });
    const copied = antigravityCopy(stage);
    if (!copied || copied.identity !== madeId || copied.hash !== publishedHash) throw new PackdeckError(`the copy of ${slug} for ${GROK_NAME} did not match the generated plugin`);
    staged = copied;
    assertGrokDest(options, dest, before ?? undefined);
    const previous = state.grokPlugins?.[key];
    let moved = false;
    // Inside a plugin set the set's own recovery parks the earlier folder and puts it back, so a later refusal or a
    // History write that fails leaves every Grok folder as it was; the undo and settle steps below are for a plain switch.
    const inSet = pluginWriteActive();
    if (!inSet) changes.undo.push(() => {
      if (!placed && !moved) return null;
      const earlier = placed && moved ? `, so the earlier copy stays at ${aside}` : "";
      const unreachable = grokUnreachable(folder);
      if (unreachable) return `Packdeck left ${placed ? dest : aside}: ${unreachable}${earlier}`;
      if (pathExists(dest)) {
        if (!placed) return `Packdeck left ${dest}: something else is there, so the earlier copy stays at ${aside}`;
        if (!sameCustody(antigravityCopy(dest), staged)) return `Packdeck left ${dest}: it is no longer the plugin this switch published${earlier}`;
        removeTree(dest, true);
        recordGrok(state, key, null);
      }
      if (moved) {
        if (pathExists(dest) || !sameCustody(antigravityCopy(aside), before)) return `Packdeck left ${aside}: it could not be put back at ${dest}`;
        fs.renameSync(aside, dest);
        recordGrok(state, aside, null);
      }
      recordGrok(state, key, previous ?? null);
      return null;
    });
    let asideReplaced: Custody | null = null;
    if (inSet) {
      replacePluginPath(dest, stage, { expected: observed.digest, expectedNode: observed.node });
      placed = true;
    } else {
      recordGrok(state, stage, staged);
      if (before) {
        asideReplaced = before;
        fs.renameSync(dest, aside);
        moved = true;
        if (replaceOnly) changes.changed = true;
        recordGrok(state, key, null);
        recordGrok(state, aside, asideReplaced);
      }
      try {
        fs.renameSync(stage, dest);
        placed = true;
        recordGrok(state, stage, null);
      } catch (renameError) {
        if (moved && !placed && replaceOnly) changes.notices.push(`Packdeck left the earlier copy at ${aside}`);
        throw renameError;
      }
    }
    recordGrok(state, key, staged);
    const installed = antigravityCopy(dest);
    if (!sameCustody(installed, staged)) {
      if (replaceOnly) {
        // Keep the expected staged custody on a transient read failure so Restore can still remove it once readable;
        // drop custody only when a different folder was positively observed at dest.
        if (installed !== null) recordGrok(state, key, null);
        if (asideReplaced) changes.notices.push(`Packdeck left the earlier copy at ${aside}`);
      }
      throw new PackdeckError(
        installed === null
          ? `the folder at ${dest} could not be verified as the copy of ${slug} Packdeck staged`
          : `the folder at ${dest} is not the copy of ${slug} Packdeck staged`,
      );
    }
    changes.changed = true;
    if (asideReplaced) {
      const settledAside = asideReplaced;
      changes.settle.push(replaceOnly ? () => {
        try {
          return dropGrokAside(state, folder, aside, settledAside);
        } catch (settleError) {
          return `Packdeck could not remove the earlier ${GROK_NAME} plugin folder at ${aside}: ${errorMessage(settleError)}`;
        }
      } : () => dropGrokAside(state, folder, aside, settledAside));
    }
    return null;
  } catch (error) {
    // The move took the stage from its name, but in a folder that closed since it would seem to be there still. The undo
    // step answers for the placed copy.
    if (placed) throw error;
    // Only a stage whose identity and contents are the recorded ones is deleted; one whose contents cannot be shown to be
    // Packdeck's, a half-made copy included, is left and named.
    const now = antigravityCopy(stage);
    const ours = staged !== null && now !== null && now.identity === madeId && sameCustody(now, staged);
    const unreachable = ours ? null : grokUnreachable(folder);
    if (unreachable || pathExists(stage)) {
      // A set's recovery removes a half-made copy it can show is this one. One that was whole, or is another folder, was changed;
      // in a folder that closed neither can be seen, so recovery looks once it opens.
      if (!ours && !unreachable && (staged !== null || now?.identity !== madeId)) leavePluginCopy(stage);
      if (unreachable && staged === null && madeId !== undefined) {
        // Nothing in it can be read now, so what the copy had made goes on record, for Restore to compare it with.
        const half: GrokProjection = { ...grok, hash: createHash("sha256"), holds: [], made };
        if (wholeCopyHash(source, half) === sourceHash) staged = { identity: madeId, hash: half.hash.digest("hex") };
      }
      if (ours) removeTree(stage, true);
      else changes.stages.push(`Packdeck left ${stage}: ${(staged && unreachable) ?? "it could not be shown to be the copy Packdeck staged"}`);
      recordGrok(state, stage, unreachable ? staged : null);
    }
    throw error;
  }
}

// What removing a Grok plugin folder found: gone when a folder Packdeck published is now taken away or was already
// gone, a notice when it left one, neither when Packdeck never published one there. place is the folder the notice is about
// when that is not the plugin's own.
type Taken = { gone: boolean; notice?: string; place?: string };

// Takes away a folder Packdeck published, only while it is still the one it recorded. A folder it did not publish is
// named and left, never counted as taken. With changes the folder is set aside until the switch succeeds, so a failed
// switch puts it back.
function removeGrokPlugin(options: ApplyOptions, state: StateFile, dest: string, changes?: GrokChanges, rehearse = false): Taken {
  const key = copyKey(dest);
  const recorded = state.grokPlugins?.[key];
  if (!recorded) {
    return pathExists(dest) ? { gone: false, notice: `${GROK_NAME} has ${dest}, which Packdeck did not publish, so Packdeck left it and did not change its setting` } : { gone: false };
  }
  // Whether the folder is gone is only known on a route that has been checked, so that comes first.
  const checked = grokPluginsFolder(options);
  if ("refusal" in checked || path.dirname(dest) !== checked.folder) return { gone: false, notice: `Packdeck left ${dest}: the folder holding it now leads outside ${GROK_NAME}'s own folder or the folders Packdeck writes to, or cannot be checked` };
  if (!pathExists(dest)) {
    assertHeld(options, "grok", changes?.held ?? [], key);
    recordGrok(state, key, null);
    return { gone: true };
  }
  if (!sameCustody(antigravityCopy(dest), recorded)) {
    const unopened = unopenedGrokCopy(dest, recorded);
    if (unopened) return { gone: false, notice: leftUnopened(unopened, path.basename(dest), changes ? "switch" : "run Restore"), place: closedPlace(unopened, dest) };
    return { gone: false, notice: `Packdeck left ${dest} in ${GROK_NAME}'s plugins: it is no longer exactly what Packdeck published there` };
  }
  assertGrokDest(options, dest, recorded);
  if (rehearse) return { gone: true };
  if (changes && !isPluginTracked(dest)) throw new PackdeckError(`${dest} was not captured for this change set; review this set again`, "CONFLICT");
  if (changes && pluginWriteActive()) {
    replacePluginPath(dest, undefined, { expected: writeDigest(dest) });
    changes.changed = true;
  } else if (changes) {
    const aside = path.join(checked.folder, `.${path.basename(dest)}.packdeck-${randomBytes(6).toString("hex")}.old`);
    fs.renameSync(dest, aside);
    changes.changed = true;
    recordGrok(state, aside, recorded);
    changes.undo.push(() => {
      const unreachable = grokUnreachable(checked.folder);
      if (unreachable) return `Packdeck left ${aside}: ${unreachable}`;
      if (pathExists(dest) || !sameCustody(antigravityCopy(aside), recorded)) return `Packdeck left ${aside}: it could not be put back at ${dest}`;
      fs.renameSync(aside, dest);
      recordGrok(state, aside, null);
      recordGrok(state, key, recorded);
      return null;
    });
    changes.settle.push(() => dropGrokAside(state, checked.folder, aside, recorded));
  } else removeTree(dest, true);
  recordGrok(state, key, null);
  return { gone: true };
}

function pathIsLink(target: string): boolean {
  try {
    return fs.lstatSync(target).isSymbolicLink();
  } catch {
    return false;
  }
}

function readCurrentGrokEnabled(options: ApplyOptions): string[] {
  const file = grokConfigFile(options);
  try {
    if (!fs.existsSync(file) || !fs.statSync(file).isFile()) return [];
    const text = readRegularText(file);
    return tomlStringArrayItems(text, "plugins", "enabled").map((item) => item.value);
  } catch {
    return [];
  }
}

// Publishes or takes away each profile's plugin for Grok Build and returns which slugs Packdeck now lists as enabled or
// disabled, with the notices for those it left alone; a folder it left is never given a setting. A profile Packdeck no
// longer has loses its folder too, and any Claude-enabled pd-* slug not enabled here is explicitly disabled so Grok
// cannot fall through to Claude Code's enabledPlugins.
function syncGrokPlugins(
  home: string,
  options: ApplyOptions,
  state: StateFile,
  profiles: Profile[],
  changes: GrokChanges,
  claudePdSlugs: ReadonlySet<string> = new Set(),
  grokOverrides?: ReadonlyMap<string, GrokPluginOverrides>,
): { enabled: Map<string, boolean>; notices: string[] } {
  const checked = grokPluginsFolder(options);
  if ("refusal" in checked) {
    return { enabled: new Map(), notices: [`Packdeck left ${GROK_NAME}'s plugin folders as they are: ${checked.refusal}`] };
  }
  const notices: string[] = [];
  const slugs = new Set(profiles.map((profile) => pluginSlug(profile.name)));
  const folder = checked.folder;
  const foreignSlugs: string[] = [];
  // Read before this switch moves anything, so a copy it sets aside below is not taken for one an earlier switch left.
  const recordedBefore = Object.keys(state.grokPlugins ?? {}).filter((recorded) => path.dirname(recorded) === folder);
  const recordedSlugs = recordedBefore.map((recorded) => path.basename(recorded));

  // Nothing tells which plugins lie in a closed folder, so it is named once instead of each name looked for there. A profile
  // that is on has to be written there, which stops the switch in publishGrokPlugin.
  const closed = outermostClosed(folder);
  if (closed && slugs.size + recordedSlugs.length + claudePdSlugs.size > 0 && !profiles.some((profile) => profile.on)) {
    return { enabled: new Map(), notices: [`${couldNotOpen(closed)}, so it left ${GROK_NAME}'s plugins and their settings as they are. Once you can open it, switch again.`] };
  }

  for (const profile of profiles) {
    const slug = pluginSlug(profile.name);
    if (profile.on) {
      const refusal = publishGrokPlugin(home, options, state, slug, changes, undefined, grokOverrides?.get(slug));
      if (refusal) {
        notices.push(refusal);
        foreignSlugs.push(slug);
      }
    } else {
      const taken = removeGrokPlugin(options, state, path.join(folder, slug), changes);
      if (taken.notice) {
        notices.push(taken.notice);
        foreignSlugs.push(slug);
      }
    }
  }
  for (const recorded of recordedBefore) {
    if (slugs.has(path.basename(recorded))) continue;
    const taken = removeGrokPlugin(options, state, recorded, changes);
    if (taken.notice) {
      notices.push(taken.notice);
      foreignSlugs.push(path.basename(recorded));
    }
  }
  for (const slug of claudePdSlugs) {
    if (slugs.has(slug) || recordedSlugs.includes(slug)) continue;
    const dest = path.join(folder, slug);
    if (pathExists(dest)) {
      notices.push(`${GROK_NAME} has ${dest}, which Packdeck did not publish, so Packdeck left it and did not change its setting`);
      foreignSlugs.push(slug);
    }
  }
  const enabled = planGrokPdGuard({
    profiles: profiles.map((profile) => ({ slug: pluginSlug(profile.name), on: profile.on })),
    recordedSlugs,
    claudeEnabledPdSlugs: [...claudePdSlugs],
    foreignGrokSlugs: foreignSlugs,
    currentlyEnabledInGrok: readCurrentGrokEnabled(options),
  });
  return { enabled, notices };
}

// Adds and removes items of a Grok config array, journaling what was there before Packdeck so restore puts it back.
function rememberTomlArray(state: StateFile, file: string, text: string, section: string, key: string, add: string[], remove: string[]): string {
  const header = `[${section}]`;
  const book = journal(state, file);
  // Read before this edit adds its own items: when the snapshot was dropped while items of this list are still on record, the list holds what Packdeck left undone,
  // so a snapshot taken now would pass it off as the original.
  const itemsOnRecord = book.entries.some((entry) => entry.pointer.startsWith(`tarr:${section}.${key}/`));
  const keyPointer = `tarr-key:${section}/${key}`;
  const items = tomlStringArrayItems(text, section, key);
  const held = (item: string) => items.some(({ value }) => value === item);
  const literal = items.length > 0 && items.every((item) => item.literal);
  const edited = editTomlStringArray(text, section, key, add.map((value) => ({ value, literal })), remove);
  // Whether Packdeck made the list is what was recorded when it first did, else whether it is there now.
  const keyBefore = book.entries.find((entry) => entry.pointer === keyPointer)?.before ?? (tomlKeyExists(text, section, key) ? "present" : "absent");
  // A list Packdeck made and has emptied again is taken out rather than left as an empty one.
  const result = keyBefore === "absent" && tomlKeyExists(edited, section, key) && arrayIsBare(edited, section, key) ? removeAssignment(edited, header, key) : edited;
  // An edit that changes nothing leaves no entry, so restore never touches what Packdeck did not change: a table or list
  // is journaled only when this edit made it, an item only when this edit added or removed it.
  if (result === text) return result;
  if (!tableExists(text, header) && tableExists(result, header)) remember(state, file, `toml-present:${header}`, "absent");
  if (!tomlKeyExists(text, section, key) && tomlKeyExists(result, section, key)) remember(state, file, keyPointer, "absent");
  for (const item of add) if (!held(item)) remember(state, file, `tarr:${section}.${key}/${item}`, "absent");
  for (const item of remove) if (held(item)) remember(state, file, `tarr:${section}.${key}/${item}`, "present");
  // The list as written before Packdeck and as Packdeck last left it. Restore puts the first back byte for byte while the
  // list is still the second; it is kept last in the journal so it is undone before the per-item entries.
  const rawPointer = `tarr-raw:${section}/${key}`;
  const first = book.entries.find((entry) => entry.pointer === rawPointer);
  book.entries = book.entries.filter((entry) => entry !== first);
  // A list changed by someone between two switches is no longer what Packdeck last left, so restore must not put the
  // earlier snapshot over it: only Packdeck's own items are taken out then.
  const untouched = first === undefined ? !itemsOnRecord : first.wrote === assignmentValue(text, header, key);
  book.entries.push({ pointer: rawPointer, before: first?.before ?? assignmentValue(text, header, key), wrote: untouched ? assignmentValue(result, header, key) : DIVERGED_LIST });
  return result;
}

const DIVERGED_LIST = " changed since Packdeck wrote it";

// "section/key" of the list a tarr: or tarr-key: entry belongs to, or null for any other entry.
function tomlArrayOf(pointer: string): string | null {
  if (pointer.startsWith("tarr-key:")) return pointer.slice("tarr-key:".length);
  if (!pointer.startsWith("tarr:")) return null;
  const body = pointer.slice("tarr:".length);
  const slash = body.indexOf("/");
  const dot = body.lastIndexOf(".", slash);
  return `${body.slice(0, dot)}/${body.slice(dot + 1, slash)}`;
}

function undoTomlArray(text: string, pointer: string, before: string): string {
  if (pointer.startsWith("tarr-key:")) {
    const [section, key] = pointer.slice("tarr-key:".length).split("/");
    if (before === "absent" && tomlKeyExists(text, section, key) && arrayIsBare(text, section, key)) return removeAssignment(text, `[${section}]`, key);
    return text;
  }
  const body = pointer.slice("tarr:".length);
  const slash = body.indexOf("/");
  const dot = body.lastIndexOf(".", slash);
  const section = body.slice(0, dot);
  const key = body.slice(dot + 1, slash);
  const item = body.slice(slash + 1);
  return before === "absent"
    ? editTomlStringArray(text, section, key, [], [item])
    : editTomlStringArray(text, section, key, [{ value: item, literal: false }], []);
}

// The pointer of an item in Grok's [skills].disabled; the skill's name follows it whole, line breaks included.
const GROK_SKILL_OFF = "tarr:skills.disabled/";

// A journal's entries without those left over from an earlier version in Grok's [skills].disabled: an entry Packdeck's
// switch added where the name was not listed, which those versions kept after their own switch on took the name out
// (grokSettings now drops it then). An entry whose name the list as Packdeck last wrote it leaves out is no longer
// Packdeck's. That list stays known through a hand edit since, and is lost only once a later Packdeck switch found the
// list unlike that write and recorded it so; a leftover cannot then be told from Packdeck's own entry, and stays.
function withoutGrokLeftovers(entries: FileJournal["entries"]): FileJournal["entries"] {
  const last = entries.find((entry) => entry.pointer === "tarr-raw:skills/disabled")?.wrote;
  if (last === undefined || last === DIVERGED_LIST) return entries;
  const listed = new Set(tomlArrayValueItems(last));
  return entries.filter((entry) => !(entry.before === "absent" && entry.pointer.startsWith(GROK_SKILL_OFF) && !listed.has(entry.pointer.slice(GROK_SKILL_OFF.length))));
}

// The names Packdeck's switch added to Grok's [skills].disabled where they were not listed. Read from entries without
// leftovers, these are the entries no switch on has found out of the list since (grokSettings).
function ownGrokNames(entries: FileJournal["entries"]): Set<string> {
  return new Set(entries.flatMap((entry) => (entry.before === "absent" && entry.pointer.startsWith(GROK_SKILL_OFF) ? [entry.pointer.slice(GROK_SKILL_OFF.length)] : [])));
}

// The names Grok Build's settings switch off, read now. packdeck is true for an entry that switching a library skill on
// takes out again (grokSettings): Packdeck's own entry in disabled, while no ignore entry also keeps the name off.
export function grokSkillsOff(home: string, options: ApplyOptions): Array<{ name: string; packdeck: boolean; ownershipUnknown?: true }> {
  if (options.homes.inactiveAgents?.includes("grok")) return [];
  const file = grokConfigFile(options);
  const { disabled, ignored } = readGrokDisabled(file);
  const { state, error: stateError } = readState(home);
  const book = Object.values(state.files).find((journal) => sameFile(journal.path, file));
  const own = ownGrokNames(withoutGrokLeftovers(book?.entries ?? []));
  const off = new Map<string, boolean>();
  for (const value of disabled) off.set(value, own.has(value));
  // An ignore entry keeps its name off whatever disabled lists, so switching the skill on cannot turn it back on.
  for (const name of ignored) off.set(name, false);
  return [...off].map(([name, packdeck]) => ({
    name,
    packdeck: stateError ? false : packdeck,
    ...(stateError && !ignored.has(name) ? { ownershipUnknown: true as const } : {}),
  }));
}

function hasJournaledGrokCompat(state: StateFile, file: string): boolean {
  const book = Object.values(state.files).find((item) => sameFile(item.path, file));
  return Boolean(book?.entries.some((entry) => /^toml-(?:present|key):\[compat\.(?:claude|cursor)\]/.test(entry.pointer)));
}

function applyGrokCompatMode(state: StateFile, place: string, text: string, mode: GrokDedupeMode): string {
  const book = journal(state, place);
  let next = text;
  if (mode === "disable-compat") {
    if (hasDottedGrokCompat(next)) return next;
    for (const section of GROK_COMPAT_SECTIONS) {
      const header = `[${section}]`;
      const existed = tableExists(next, header);
      let touchedSection = false;
      for (const key of GROK_COMPAT_KEYS) {
        const pointer = `toml-key:${header}/${key}`;
        const current = assignmentValue(next, header, key);
        const existing = book.entries.find((entry) => entry.pointer === pointer);
        // Leave hand-edited keys untouched (and keep existing.wrote intact so restore skips them too).
        if (existing && existing.wrote !== undefined && current !== existing.wrote) continue;
        const parsed = current === "absent" ? null : tomlScalarParts(current);
        if (parsed?.value === "false") continue;
        if (!existed && !touchedSection) remember(state, place, `toml-present:${header}`, "absent");
        touchedSection = true;
        const writtenValue = parsed ? `false${parsed.suffix}` : "false";
        remember(state, place, pointer, current, writtenValue);
        next = current === "absent"
          ? upsertTable(next, header, { [key]: "false" })
          : replaceAssignmentValue(next, section, key, writtenValue);
      }
    }
    return next;
  }
  // Switching back to smart-omission undoes only Packdeck's own compat entries, preserving hand edits.
  const compatEntries = book.entries.filter((entry) => /^toml-(?:present|key):\[compat\.(?:claude|cursor)\]/.test(entry.pointer));
  if (compatEntries.length === 0) return next;
  for (const entry of [...compatEntries].reverse()) {
    next = undoEntry(next, entry.pointer, entry.before, entry.wrote);
  }
  book.entries = book.entries.filter((entry) => !/^toml-(?:present|key):\[compat\.(?:claude|cursor)\]/.test(entry.pointer));
  return next;
}

// Without changes, only the settings text is drafted (a whole-set Check): no folder is read or written.
function grokSettings(
  edit: EditAgentSettings,
  state: StateFile,
  options: ApplyOptions,
  enabled: Map<string, boolean>,
  wanted: { off: string[]; on: string[]; library: string[] },
  changes?: GrokChanges,
  grokMode: GrokDedupeMode = "smart-omission",
): void {
  const needsCompat = grokMode === "disable-compat" || hasJournaledGrokCompat(state, grokConfigFile(options));
  if (enabled.size === 0 && wanted.off.length === 0 && wanted.on.length === 0 && !needsCompat) return;
  edit(grokConfigFile(options), (text, place) => {
    // Leftovers go before this edit can mark the list changed, after which they could no longer be told from
    // Packdeck's own entries.
    const book = journal(state, place);
    book.entries = withoutGrokLeftovers(book.entries);
    const own = ownGrokNames(book.entries);
    // A name Packdeck's own switch put in the list may be taken out again; one already there, or put there by the
    // person, stays for a library skill, whose switch has no say over it.
    const skills = { off: wanted.off, on: wanted.on.filter((name) => !wanted.library.includes(name) || own.has(name)) };
    let next = text;
    for (const [slug, on] of enabled) {
      next = rememberTomlArray(state, place, next, "plugins", "enabled", on ? [slug] : [], on ? [] : [slug]);
      next = rememberTomlArray(state, place, next, "plugins", "disabled", on ? [] : [slug], on ? [slug] : []);
    }
    if (skills.off.length > 0 || skills.on.length > 0) next = rememberTomlArray(state, place, next, "skills", "disabled", skills.off, skills.on);
    next = applyGrokCompatMode(state, place, next, grokMode);
    // A name switched on is out of the list now, taken out here or already by the person, so no entry of Packdeck's is
    // left and its record goes: an entry the person writes for that name later is theirs, which neither a later switch
    // nor restore takes out.
    const gone = new Set(skills.on.map((name) => `${GROK_SKILL_OFF}${name}`));
    const kept = book.entries.filter((entry) => !(entry.before === "absent" && gone.has(entry.pointer)));
    if (kept.length < book.entries.length) {
      book.entries = kept;
      // An entry the person took out leaves the list unlike Packdeck's last write, and this edit may write nothing to
      // mark it so; putting the same entry back would make the list match that write again, and restore would then put
      // the earlier list over the person's entry. Taken out here, the snapshot already holds this edit's list.
      const snapshot = kept.find((entry) => entry.pointer === "tarr-raw:skills/disabled");
      if (snapshot && snapshot.wrote !== assignmentValue(next, "[skills]", "disabled")) snapshot.wrote = DIVERGED_LIST;
    }
    if (changes && next !== text) changes.changed = true;
    return next;
  }, changes ? () => confirmGrokFolders(options, state, enabled) : undefined, "grok");
}

// Run just before Grok's settings are written, and again before they are undone: each plugin the settings name is still
// the folder Packdeck published, or is gone when the settings say it is off, on the route checked for the folders.
// At Restore's commit: a folder that is still Packdeck's or gone may have its setting undone; one that changed since the
// entries were read keeps it.
function confirmGrokRestore(options: ApplyOptions, state: StateFile, slugs: string[]): void {
  if (slugs.length === 0) return;
  const checked = grokPluginsFolder(options);
  if ("refusal" in checked) throw new PackdeckError(`${GROK_NAME}'s plugins folder changed while its settings were being restored: ${checked.refusal}`, "CONFLICT");
  for (const slug of new Set(slugs)) {
    const dest = path.join(checked.folder, slug);
    if (pathExists(dest) && !sameCustody(antigravityCopy(dest), state.grokPlugins?.[copyKey(dest)] ?? null)) {
      throw new PackdeckError(`${dest} changed while ${GROK_NAME}'s settings were being restored, so they were not changed`, "CONFLICT");
    }
  }
}

function confirmGrokFolders(options: ApplyOptions, state: StateFile, enabled: Map<string, boolean>): void {
  if (enabled.size === 0) return;
  const checked = grokPluginsFolder(options);
  if ("refusal" in checked) throw new PackdeckError(`${GROK_NAME}'s plugins folder changed while its settings were being written: ${checked.refusal}`, "CONFLICT");
  for (const [slug, on] of enabled) {
    const dest = path.join(checked.folder, slug);
    const ok = on ? sameCustody(antigravityCopy(dest), state.grokPlugins?.[copyKey(dest)] ?? null) : !pathExists(dest);
    if (!ok) throw new PackdeckError(`${dest} changed while ${GROK_NAME}'s settings were being written, so they were not changed`, "CONFLICT");
  }
}

// The slugs syncGrokPlugins would list as enabled or disabled if every publish and removal went through.
// The listing a switch would give each profile's plugin, decided from the same route and ownership rules publishGrokPlugin
// and removeGrokPlugin apply, by reading only: a folder they would leave alone is given no setting here either.
function draftGrokEnabled(options: ApplyOptions, state: StateFile, profiles: Profile[], claudePdSlugs: ReadonlySet<string> = new Set()): Map<string, boolean> {
  const checked = grokPluginsFolder(options);
  if ("refusal" in checked) return new Map();
  // With every profile off, syncGrokPlugins passes a closed folder by instead of stopping there.
  if (!profiles.some((profile) => profile.on) && outermostClosed(checked.folder)) return new Map();
  const foreignSlugs: string[] = [];
  const recordedSlugs: string[] = [];
  for (const recorded of Object.keys(state.grokPlugins ?? {})) {
    if (path.dirname(recorded) === checked.folder && isPluginSlug(path.basename(recorded))) recordedSlugs.push(path.basename(recorded));
  }
  const slugs = new Set([...profiles.map((profile) => pluginSlug(profile.name)), ...recordedSlugs, ...claudePdSlugs]);
  for (const slug of slugs) {
    const dest = path.join(checked.folder, slug);
    const recorded = state.grokPlugins?.[copyKey(dest)] ?? null;
    if (pathExists(dest) && (!isPlainGrokFolder(options, dest) || !sameCustody(antigravityCopy(dest), recorded))) {
      foreignSlugs.push(slug);
    }
  }
  return planGrokPdGuard({
    profiles: profiles.map((profile) => ({ slug: pluginSlug(profile.name), on: profile.on })),
    recordedSlugs,
    claudeEnabledPdSlugs: [...claudePdSlugs],
    foreignGrokSlugs: foreignSlugs,
    currentlyEnabledInGrok: readCurrentGrokEnabled(options),
  });
}

function piSkillEntries(text: string): string[] {
  try {
    const list = (JSON.parse(text) as { skills?: unknown }).skills;
    return Array.isArray(list) ? list.filter((item): item is string => typeof item === "string") : [];
  } catch {
    return [];
  }
}

function unverifiedCodexSkill(skillMd: string, error: CodexSkillConfigError): string {
  return `Packdeck did not change the Codex setting for ${skillMd}: ${error.message}`;
}

function antigravityIgnoredNotice(text: string, wrote: boolean): string | undefined {
  const { refused, repeated } = antigravityConfigFaults(text);
  const quote = (id: string) => literal(JSON.stringify(id.length > 100 ? `${id.slice(0, 100)}…` : id));
  const list = (names: string[]) => new Intl.ListFormat("en").format(names.length > 3 ? [...names.slice(0, 3), `${names.length - 3} more`] : names);
  const fixes: string[] = [];
  if (refused.length > 0) {
    fixes.push(`Under plugins, correct the invalid ${refused.length === 1 ? "value" : "values"} for ${list(refused.map(quote))}.`);
  }
  if (repeated) {
    const keys = antigravityRepeatedKeyLabels(repeated, quote);
    fixes.push(`Keep only one copy of ${keys.length === 1 ? "the repeated key" : "each repeated key:"} ${list(keys)}.`);
  }
  if (fixes.length === 0) return undefined;
  const subject = wrote
    ? "Antigravity ignores the plugin settings Packdeck wrote to config.json."
    : "Antigravity ignores the plugin settings in config.json.";
  return [subject, ...fixes].join(" ");
}

function writeAgentSettings(
  home: string,
  edit: EditAgentSettings,
  options: ApplyOptions,
  state: StateFile,
  profiles: Profile[],
  packs: PackRecord[],
  marketplace: string,
  takeovers: StateFile["takeovers"],
  switches: SkillSwitch[],
  singleSkillSwitch: boolean,
  mayChange: (slug: string) => boolean,
  // Absent when a whole-set check only drafts the settings: Grok Build publishes plugin folders on disk, which a check never does.
  grok?: GrokChanges,
  notices: string[] = [],
  selectedSwitches?: SkillSwitch[],
  grokMode: GrokDedupeMode = loadSettings(home).grokDedupeMode ?? "smart-omission",
  claudePdSlugs?: ReadonlySet<string>,
  grokOverrides?: ReadonlyMap<string, GrokPluginOverrides>,
  switched?: (settings: string, id: string) => void,
  profileSwitch = false,
): { codexPlace: string; claudePlace: string } {
  const routed = routeSwitches(home, switches, packs, options.homes);
  const selected = selectedSwitches ? routeSwitches(home, selectedSwitches, packs, options.homes) : routed;
  const selectedCodex = selectedSwitches && new Set(selected.codex.map(({ skillMd }) => skillMd));

  let codexPlace = "";
  let claudePlace = "";
  const editors: Record<NonNullable<HarnessSpec["settings"]>["home"], (file: string) => void> = {
    claude: (file) => {
      claudePlace = edit(file, (text, place) => {
        let next = rememberClaudeMarketplace(state, place, text, marketplace);
        for (const [id, enabled] of desiredPlugins("claude", profiles, takeovers, singleSkillSwitch)) {
          if (jsonBefore(text, ["enabledPlugins"], id) !== String(enabled)) switched?.(place, id);
          next = rememberJsonKey(state, place, next, ["enabledPlugins"], id, enabled);
        }
        for (const name of routed.claude.off) next = rememberJsonKey(state, place, next, ["skillOverrides"], name, "off");
        for (const name of routed.claude.on) next = restoreClaudeOverride(state, place, next, name);
        return next;
      }, undefined, "claude");
    },
    codex: (file) => {
      codexPlace = edit(file, (text, place) => {
        let next = rememberTomlTable(state, place, text, CODEX_MARKETPLACE, codexMarketplace(marketplace));
        for (const [id, enabled] of desiredPlugins("codex", profiles, takeovers, singleSkillSwitch)) {
          if (assignmentValue(text, `[plugins."${id}"]`, "enabled") !== String(enabled)) switched?.(place, id);
          next = rememberTomlTable(state, place, next, `[plugins."${id}"]`, { enabled: enabled ? "true" : "false" });
        }
        for (const { skillMd, enabled } of routed.codex) {
          try {
            next = enabled ? restoreCodexSkillConfig(state, place, next, skillMd) : rememberSkillsConfig(state, place, next, skillMd, false);
          } catch (error) {
            // An unrelated action need not end because an older switch's setting can no longer be identified.
            if (!(error instanceof CodexSkillConfigError) || selectedCodex?.has(skillMd)) throw error;
            notices.push(unverifiedCodexSkill(skillMd, error));
          }
        }
        return next;
      }, (place) => assertCodexCopiesOwned(options, state, place, profiles), "codex");
    },
    gemini: (file) => {
      const changed: string[] = [];
      let ignored: string | undefined;
      edit(path.join(options.homes.gemini, "config.json"), (text, place) => {
        const next = antigravitySettings(text, place, state, desiredPlugins("antigravity", profiles, takeovers, singleSkillSwitch), mayChange, changed);
        const wrote = next !== text;
        // Check the text being written so fixing the only refused entry clears the warning. Only changed text claims
        // Packdeck wrote config.json; repeated profile switches keep a neutral warning, and unchanged reconciliations skip it.
        ignored = changed.length > 0 && (wrote || profileSwitch) ? antigravityIgnoredNotice(next, wrote) : undefined;
        return next;
      }, (place) => confirmAntigravity(path.dirname(place), state, changed), "antigravity");
      if (ignored) notices.push(ignored);

      if (routed.antigravity.off.length > 0 || routed.antigravity.on.length > 0) {
        edit(file, (text, place) => {
          let next = text.trim() === "" ? "{}\n" : text;
          next = rememberJsonArray(state, place, next, [], "exclude", routed.antigravity.off, routed.antigravity.on);
          for (const folder of routed.antigravity.on) {
            const book = state.files[place];
            if (book) {
              book.entries = book.entries.filter((entry) => !(entry.pointer === `jarray:exclude/${folder}` && entry.before === "absent"));
            }
          }
          if (routed.antigravity.off.length === 0 && jsonArray(next, [], "exclude").length === 0) {
            const book = state.files[place];
            const excludeEntry = book?.entries.find((entry) => entry.pointer === "json:exclude");
            if (excludeEntry?.before === "absent") {
              next = setJsonKey(next, [], "exclude", undefined);
              book!.entries = book!.entries.filter((entry) => entry !== excludeEntry);
            }
          }
          return next;
        }, undefined, "antigravity");
      }
    },
    pi: (file) => {
      // Pi switches a skill off with a "-<folder>" entry in its settings.json skills list.
      if (routed.pi.off.length > 0 || routed.pi.on.length > 0) {
        edit(file, (text, place) => {
          // The reader matches a folder however its entry is spelled, so switching on removes the spelling it matched.
          const entries = piSkillEntries(text);
          const spelled = (dir: string) => entries.filter((entry) => entry.startsWith("-") && normalizePath(entry.slice(1)) === normalizePath(dir));
          const add = routed.pi.off.filter((dir) => spelled(dir).length === 0).map((dir) => `-${dir}`);
          const remove = routed.pi.on.flatMap((dir) => [`-${dir}`, ...spelled(dir)]);
          return rememberJsonArray(state, place, text, [], "skills", add, [...new Set(remove)], true);
        }, undefined, "pi");
      }
    },
    grok: () => {
      // Grok Build takes part once its home exists; before then only a skill the person switched for Grok itself, never a
      // library switch, creates its folder and config.
      const grokHere = isFolder(options.homes.grok);
      const grokWanted = grokHere
        ? routed.grok
        : { ...routed.grok, off: routed.grok.off.filter((name) => !routed.grok.library.includes(name)), on: routed.grok.on.filter((name) => !routed.grok.library.includes(name)) };
      if (grokHere || grokWanted.off.length > 0 || grokWanted.on.length > 0) {
        const effectiveClaudePd = claudePdSlugs ?? (() => {
          const read = readClaudePdPlugins(options.homes.claude);
          return new Set<string>([...read.enabled, ...read.installed]);
        })();
        // A whole-set Check has no changes to keep: it drafts Grok's settings text from what a publish or removal would list.
        const synced = !grokHere ? { enabled: new Map<string, boolean>(), notices: [] as string[] }
          : grok ? syncGrokPlugins(home, options, state, profiles, grok, effectiveClaudePd, grokOverrides) : { enabled: draftGrokEnabled(options, state, profiles, effectiveClaudePd), notices: [] as string[] };
        grok?.notices.push(...synced.notices);
        grokSettings(edit, state, options, synced.enabled, grokWanted, grok, grokHere ? grokMode : "smart-omission");
        if (grok && selected.grok.held.length > 0) {
          // Read once the settings are written: a name they switch off is off, whoever listed it.
          const off = new Set(grokSkillsOff(home, options).map(({ name }) => name));
          grok.notices.push(...selected.grok.held.filter((name) => !off.has(name)).map((name) =>
            `${GROK_NAME} still has a skill named ${name}: another skill with that name is in a folder ${GROK_NAME} reads, and ${GROK_NAME}'s switch is by name, so Packdeck left that one on`));
        }
      }
    },
  };
  for (const spec of HARNESSES) {
    if (!spec.settings || !active(options.homes, spec)) continue;
    const { home: key, file } = spec.settings;
    const directory = options.homes[key];
    if (directory) editors[key](path.join(directory, file));
  }
  return { codexPlace, claudePlace };
}

// The pack a profile holds whole when that is all it holds, however many times it is listed.
function onlyWholePack(profile: Profile): string | null {
  const members = new Set(profile.members.map((member) => `${member.kind ?? "skill"}\0${member.packId}\0${member.skillName ?? ""}\0${member.memberId ?? ""}`));
  const [first] = profile.members;
  return members.size === 1 && first !== undefined && isWholePackMember(first) ? first.packId : null;
}

function desiredPlugins(
  agent: AgentId,
  profiles: Profile[],
  takeovers: StateFile["takeovers"],
  singleSkillSwitch: boolean,
): Map<string, boolean> {
  const desired = new Map<string, boolean>();
  const qualified = (slug: string) => (agent === "antigravity" ? slug : `${slug}@packdeck`);
  const wholeOn = new Set(profiles.filter((profile) => profile.on).map(onlyWholePack).filter((packId) => packId !== null));
  for (const profile of profiles) {
    const generated = qualified(pluginSlug(profile.name));
    const whole = onlyWholePack(profile);
    const takeover = whole !== null ? takeovers.find((item) => item.agent === agent && item.packId === whole) : undefined;
    desired.set(generated, profile.on && !takeover);
  }
  // single-skill-switch chooses this. Off, the default, switches an installed plugin only for a whole-pack member. On, any skill from that pack does, and the plugin stays off unless a whole-pack profile is on.
  const switchedPackIds = new Set(
    profiles.flatMap((profile) =>
      profile.members
        .filter((member) => isSkillMember(member) && (singleSkillSwitch || member.skillName === undefined))
        .map((member) => member.packId),
    ),
  );
  for (const taken of takeovers) {
    if (taken.agent !== agent || !switchedPackIds.has(taken.packId)) continue;
    desired.set(taken.pluginId, wholeOn.has(taken.packId));
  }
  return desired;
}

function takeoverPack(packs: PackRecord[], pluginId: string): PackRecord | undefined {
  const name = pluginId.split("@")[0];
  const matches = packs.filter((item) => !item.id.startsWith("installed:") && pluginMatches(item, pluginId));
  // A pack whose id is the plugin name wins over a repository that merely contains that plugin.
  return matches.find((item) => item.id === name || item.id.endsWith(`/${name}`)) ?? matches[0];
}

const isAntigravityConfig = (file: string): boolean => path.basename(file) === "config.json";

function stripAntigravityBom(text: string): { bom: string; body: string } {
  return text.startsWith("\uFEFF") ? { bom: "\uFEFF", body: text.slice(1) } : { bom: "", body: text };
}

// agy 1.6.6 accepts one leading UTF-8 BOM in config.json, never a second mark or whitespace before it.
function unwrapAntigravityConfig(text: string): { bom: string; body: string } {
  const parts = stripAntigravityBom(text);
  if (/^\s*\uFEFF/.test(parts.body)) JSON.parse(parts.body);
  return parts;
}

function editAntigravityConfig(text: string, edit: (body: string) => string): string {
  const { bom, body } = unwrapAntigravityConfig(text);
  return bom + edit(body);
}

function antigravitySettings(text: string, place: string, state: StateFile, desired: Map<string, boolean>, mayChange: (slug: string) => boolean, changed: string[] = []): string {
  return editAntigravityConfig(text, (body) => {
    let next = body.trim() === "" ? "{}\n" : body;
    for (const [id, enabled] of desired) {
      const slug = id.split("@")[0];
      if (!mayChange(slug)) continue;
      changed.push(slug);
      next = rememberJsonKey(state, place, next, ["plugins"], slug, { enabled });
    }
    return next;
  });
}

function antigravityStatesWith(agy: AntigravityPluginInspection, text: string): AntigravityPluginInspection["states"] {
  if (Buffer.byteLength(text) > MAX_JSON_BYTES) return agy.catalog.resolve(null, true).states;
  return agy.catalog.resolve(parseAntigravityConfig(text), false).states;
}

// A sibling edit can move the whole file across the native size limit. Draft every write against the original text:
// replacing a key leaves surrounding whitespace and any later occurrence of that key intact.
export function antigravitySwitchPreview(home: string, gemini: string, packs: PackRecord[], agy: AntigravityPluginInspection) {
  const file = placeIf(path.join(gemini, "config.json"), [gemini]);
  if (!file) return () => agy.states;
  const text = agy.configText ?? "";
  const plugins = agy.config?.settings.plugins ?? {};
  if ((!agy.config && text.trim()) || !isRecord(plugins)) return () => agy.states;
  const takeovers: StateFile["takeovers"] = [];
  for (const pluginId of Object.keys(plugins)) {
    const pack = takeoverPack(packs, pluginId);
    if (pack) takeovers.push({ agent: "antigravity", pluginId, packId: pack.id });
  }
  const { state, error } = readState(home);
  // Apply refuses every settings write while state.json cannot be read.
  if (error) return () => agy.states;
  const place = path.dirname(file);
  const single = loadSettings(home).singleSkillSwitch === "on";
  // Loadout tries one flip per profile. Check each destination's identity and contents only once across all flips.
  const managed = new Map<string, boolean>();
  const mayChange = (slug: string) => {
    if (!managed.has(slug)) managed.set(slug, foreignAntigravityCopy(gemini, place, state, slug) === null);
    return managed.get(slug)!;
  };
  return (profiles: Profile[]) => {
    const desired = desiredPlugins("antigravity", profiles, takeovers, single);
    let next: string;
    try {
      next = antigravitySettings(text, file, { ...state, files: {} }, desired, mayChange);
    } catch {
      // A repeated plugins key can parse as an object but refuse the edit at its first occurrence. Apply then rolls back.
      return agy.states;
    }
    return antigravityStatesWith(agy, next);
  };
}

export function discoverTakeovers(
  homes: Homes,
  packs: PackRecord[],
  read = settingsText,
  checkSettings = settingsRead,
): StateFile["takeovers"] {
  const found: StateFile["takeovers"] = [];
  const add = (agent: AgentId, pluginId: string) => {
    const pack = takeoverPack(packs, pluginId);
    if (!pack || found.some((item) => item.agent === agent && item.pluginId === pluginId)) return;
    found.push({ agent, pluginId, packId: pack.id });
  };
  const keys = (file: string, key: string, check = checkSettings) => check(file, () => {
    const raw = read(file);
    const text = isAntigravityConfig(file) ? unwrapAntigravityConfig(raw).body : raw;
    if (!text.trim()) return [];
    const parsed = JSON.parse(text);
    if (parsed === null) throw new Error("expected a JSON object");
    return Object.keys(parsed[key] ?? {});
  }, () => []);
  if (!homes.inactiveAgents?.includes("claude")) {
    for (const id of keys(path.join(homes.claude, "settings.json"), "enabledPlugins")) add("claude", id);
    // Packdeck never writes Claude Code's installed_plugins.json, even during a switch.
    for (const id of keys(path.join(homes.claude, "plugins", "installed_plugins.json"), "plugins", settingsRead)) add("claude", id);
  }
  if (!homes.inactiveAgents?.includes("codex")) {
    const file = path.join(homes.codex, "config.toml");
    // The iterator decodes quoted headers lazily, so reading the text alone can miss a parse failure.
    for (const header of settingsRead(file, () => [...tomlTableHeaders(read(file))], () => [])) {
      const match = /^\[plugins\."([^"]+)"\]$/.exec(header);
      if (match) add("codex", match[1]);
    }
  }
  if (!homes.inactiveAgents?.includes("antigravity")) for (const id of keys(path.join(homes.gemini, "config.json"), "plugins")) add("antigravity", id);
  return found;
}

function pluginMatches(pack: PackRecord, pluginId: string): boolean {
  const name = pluginId.split("@")[0];
  return pack.installedPluginNames.includes(name) || pack.id === name || pack.id.endsWith(`/${name}`);
}

const CLAUDE_MARKETPLACE = "json:extraKnownMarketplaces/packdeck";

function rememberClaudeMarketplace(state: StateFile, file: string, text: string, marketplace: string): string {
  return rememberJsonKey(state, file, text, ["extraKnownMarketplaces"], "packdeck", { source: { source: "directory", path: marketplace } });
}

function settingsEdit<T>(file: string, edit: () => T): T {
  try { return edit(); }
  catch (error) {
    if (error instanceof PackdeckError) throw error;
    throw new PackdeckError(`${path.basename(file)} was not written: ${errorMessage(error)}`);
  }
}

const JOURNAL_AGENTS = new Set<FileJournal["agent"]>(["claude", "codex", "antigravity", "grok", "pi"]);

function editOwned(
  home: string,
  state: StateFile,
  file: string,
  options: ApplyOptions,
  mutate: (text: string, place: string) => string,
  confirm?: (place: string) => void,
  agent?: HarnessId,
  removeIf?: (next: string, place: string) => boolean,
  // What the agent's folder held when the switch began, for a switch.
  held?: string[],
  owner: FileJournal["agent"] = JOURNAL_AGENTS.has(agent as FileJournal["agent"]) ? agent as FileJournal["agent"] : undefined,
  finalConfirm?: (place: string) => void,
): string {
  // mutate and confirm are given the place read here, so the journal it records to and the Antigravity copies it
  // checks belong to the file written, not to the home's spelling.
  const place = settingsPlace(file, options.allowRoots);
  const dir = path.dirname(place);
  const hadDir = isFolder(dir);
  const checkPresent = () => {
    if ((agent && absentAgents(options.homes).has(agent)) || (hadDir && !isFolder(dir))) {
      throw new PackdeckError(`${path.basename(place)} was not written because ${dir} is no longer there`, "CONFLICT");
    }
    if (!isPluginTracked(place)) {
      throw new PackdeckError(`${path.basename(place)} was not captured for this change set; review this set again`, "CONFLICT");
    }
    if (agent && held) assertHeld(options, agent, held, file);
  };
  checkPresent();
  const existed = fs.existsSync(place);
  const first = existed ? fs.readFileSync(place, "utf8") : "";
  const next = settingsEdit(file, () => mutate(first, place));
  if (existed && removeIf?.(next, place)) {
    commitRemove(file, place, options, first, confirm && (() => confirm(place)), checkPresent, owner, finalConfirm && (() => finalConfirm(place)));
    saveState(home, state);
    return place;
  }
  // Restore removes a file Packdeck created once nothing but Packdeck's entries was in it, so a file that was not
  // there before is marked created rather than backed up.
  if (existed) backupFirst(home, state, place, first, options);
  else markCreated(state, place);
  if (owner) journal(state, place).agent ??= owner;
  const write = commitWrite(file, place, next, options, existed ? first : null, confirm && (() => confirm(place)), checkPresent, !hadDir, owner, finalConfirm && (() => finalConfirm(place)));
  if (write) keepWithWrite(place, write.journal = structuredClone(journal(state, place)));
  saveState(home, state);
  return place;
}

// A settings file's journal is kept under the place the file system gives it when Packdeck writes it, so a switch
// through another spelling of its home, such as another letter case or a link, adds to the one journal holding what
// the file was before Packdeck. Saved places are never looked up again: a link later pointed elsewhere neither sends
// restore to another file nor lends one file's record to another.
const bookKey = (file: string): string => copyKey(file);

// Match the resolved folder and filename settingsPlace writes to, without re-resolving saved book paths
// (so a folder later replaced by a link cannot lend its record to another file) and refusing a symlinked
// settings file (which settingsPlace never writes through). Only an entry whose last recorded write matches
// expectedWrote counts, so enabling an externally disabled item never claims a later manual switch-off;
// allowLegacySameSpelling keeps the old same-spelling match only for pre-upgrade entries written without wrote.
export function journalHasPointer(
  state: StateFile,
  filePath: string,
  pointer: string,
  expectedWrote: string | ((wrote: string | undefined) => boolean),
  allowLegacySameSpelling = false,
): boolean {
  const file = path.resolve(filePath);
  const place = placeIf(file, [path.dirname(file)]);
  if (place === null) return false;
  const target = normalizePath(place);
  const sameSpelling = target === normalizePath(file);
  const matches = typeof expectedWrote === "function"
    ? expectedWrote
    : (wrote: string | undefined) => wrote === expectedWrote;
  for (const book of Object.values(state.files)) {
    if (normalizePath(book.path) !== target) continue;
    if (book.entries.some((entry) => entry.pointer === pointer && (
      matches(entry.wrote) || (allowLegacySameSpelling && sameSpelling && entry.wrote === undefined)
    ))) {
      return true;
    }
  }
  return false;
}

// Where a settings write lands: the file's folder as the file system resolves it, and its own name. It must be inside
// one of Packdeck's homes as they resolve, and the file there must not itself be a link, so the place checked is the
// place written, whatever spelling led to it.
export function settingsPlace(file: string, roots: string[]): string {
  const folder = resolvedPlace(path.dirname(file));
  if (folder === null) throw new PackdeckError(`${file} cannot be reached, since a folder on the way to it is a link that leads nowhere or cannot be read`);
  const place = path.join(folder, path.basename(file));
  if (!insideRoot(place, roots.map(placeKey))) throw new PackdeckError(`refusing to write outside Packdeck's homes: ${file}`, "REFUSED");
  const existing = fs.lstatSync(place, { throwIfNoEntry: false });
  if (existing?.isSymbolicLink()) throw new PackdeckError(`${place} is a link, and Packdeck writes no agent settings through a link`, "REFUSED");
  if (existing && !existing.isFile()) throw new PackdeckError(`${place} is not a plain settings file`, "REFUSED");
  return place;
}

function placeIf(file: string, roots: string[]): string | null {
  try {
    return settingsPlace(file, roots);
  } catch {
    return null;
  }
}

// Checked again just before each write, removal and undo, after the work since the place was first found.
function samePlace(file: string, place: string, options: ApplyOptions): void {
  if (placeIf(file, options.allowRoots) !== place) throw new PackdeckError(`${path.basename(place)} is no longer at ${path.dirname(place)}; nothing was written there`, "CONFLICT");
}

function backupFirst(home: string, state: StateFile, given: string, original: string, options: ApplyOptions): void {
  const file = bookKey(given);
  const journal = state.files[file] ?? { path: file, backup: null, created: false, entries: [] };
  if (!journal.created && !journal.backup) {
    const backup = path.join(home, "backups", `${path.basename(file)}.${createHash("sha256").update(file).digest("hex")}`);
    // A switch pins its backup to the physical library, but its allowed roots can still name the configured link.
    if (!insideRoot(backup, options.allowRoots) && !insideRoot(backup, options.allowRoots.map(placeKey))) {
      throw new PackdeckError(`refusing to write outside Packdeck's homes: ${backup}`, "REFUSED");
    }
    ensurePluginDirectory(path.dirname(backup));
    if (!fs.existsSync(backup)) {
      if (pluginWriteActive()) atomicWrite(backup, original);
      else fs.writeFileSync(backup, original);
    }
    journal.backup = backup;
    if (isEmptyOriginal(file, original)) journal.emptyOriginal = original;
    if (file.endsWith(".toml")) journal.original = { lastTable: lastTableDigest(original), ending: LAST_ENDINGS.exec(original)![0] };
  }
  state.files[file] = journal;
}

// Removes a settings file Packdeck created without writing an intermediate empty file first.
function commitRemove(
  file: string,
  place: string,
  options: ApplyOptions,
  read: string,
  confirm?: () => void,
  checkPresent?: () => void,
  owner?: FileJournal["agent"],
  finalConfirm?: () => void,
): void {
  options.beforeWrite?.(file);
  const checkRead = () => {
    samePlace(file, place, options);
    checkPresent?.();
    confirm?.();
    samePlace(file, place, options);
    checkPresent?.();
    const current = fs.existsSync(place) ? fs.readFileSync(place, "utf8") : null;
    if (current !== read) throw new PackdeckError(`${path.basename(file)} changed while Packdeck was reading it; ${path.basename(file)} was not removed`, "CONFLICT");
    finalConfirm?.();
  };
  const access = atomicRemoveSettings(place, { confirm: checkRead, owner });
  options[writes]?.push({ file: place, before: read, after: null, confirm, access });
}

// Every settings write goes through here, to place, the settings place read was taken from. confirm checks again what
// the write depends on, after all the work before it; then file must still land at place and is read once more just
// before it is written, so an edit made since read was taken, by a person or another program, even during that check,
// stops the write rather than being lost, and so does a link that now leads elsewhere.
function commitWrite(
  file: string,
  place: string,
  text: string,
  options: ApplyOptions,
  read: string | null,
  confirm?: () => void,
  checkPresent?: () => void,
  allowCreateDir = true,
  owner?: FileJournal["agent"],
  finalConfirm?: () => void,
): SettingsWrite | undefined {
  options.beforeWrite?.(file);
  refuseWaiting(place);
  samePlace(file, place, options);
  checkPresent?.();
  confirm?.();
  samePlace(file, place, options);
  checkPresent?.();
  const checkRead = () => {
    samePlace(file, place, options);
    checkPresent?.();
    const before = fs.existsSync(place) ? fs.readFileSync(place, "utf8") : null;
    if (before !== read) throw new PackdeckError(`${path.basename(file)} changed while Packdeck was reading it; ${path.basename(file)} was not written`, "CONFLICT");
  };
  checkRead();
  if (read === text) return undefined;
  if (allowCreateDir) ensurePluginDirectory(path.dirname(place));
  // finalConfirm runs only inside the forward publication check after staging and ACL checks, never on rollback.
  const checkFinal = finalConfirm ? () => { checkRead(); finalConfirm(); } : checkRead;
  const access = atomicWriteSettings(place, text, { confirm: checkFinal, owner });
  const write: SettingsWrite = { file: place, before: read, after: text, confirm, access };
  options[writes]?.push(write);
  return write;
}

function markCreated(state: StateFile, given: string): void {
  const file = bookKey(given);
  const journal = state.files[file] ?? { path: file, backup: null, created: true, entries: [] };
  journal.created = true;
  state.files[file] = journal;
}

function journal(state: StateFile, given: string): StateFile["files"][string] {
  const file = bookKey(given);
  const current = state.files[file] ?? { path: file, backup: null, created: false, entries: [] };
  state.files[file] = current;
  return current;
}

function remember(state: StateFile, file: string, pointer: string, before: string, wrote?: string): string {
  const book = journal(state, file);
  const existing = book.entries.find((entry) => entry.pointer === pointer);
  if (!existing) {
    book.entries.push({ pointer, before, wrote });
    return before;
  }
  // The first value is the one from before Packdeck. Later switches only replace what Packdeck last wrote.
  if (wrote !== undefined) {
    existing.wrote = wrote;
    delete existing.undoHeld;
    delete existing.restoreIfUnchanged;
  }
  return existing.before;
}

function rememberJsonKey(
  state: StateFile,
  file: string,
  text: string,
  keyPath: string[],
  key: string,
  value: unknown,
): string {
  let next = text.trim() === "" ? "{}\n" : text;
  const built: string[] = [];
  for (const segment of keyPath) {
    if (jsonBefore(next, built, segment) === "absent") {
      remember(state, file, `json:${[...built, segment].join("/")}`, "absent", "{}");
      next = setJsonKey(next, built, segment, {});
    }
    built.push(segment);
  }
  const before = jsonBefore(next, keyPath, key);
  remember(state, file, `json:${[...keyPath, key].join("/")}`, before, value === undefined ? undefined : JSON.stringify(value));
  return setJsonKey(next, keyPath, key, value);
}

function rememberJsonArray(
  state: StateFile,
  file: string,
  text: string,
  keyPath: string[],
  key: string,
  add: string[],
  remove: string[],
  // Items that hold a slash, such as a folder path, are journaled percent-encoded, as jarrayu.
  encoded = false,
  // Only callers that read write direction back (Pi extensions) record wrote, keeping skill journals
  // byte-stable across no-op replays so prior profile Undo snapshots stay valid.
  recordWrote = false,
): string {
  let next = text.trim() === "" ? "{}\n" : text;
  const built: string[] = [];
  for (const segment of keyPath) {
    if (jsonBefore(next, built, segment) === "absent") {
      remember(state, file, `json:${[...built, segment].join("/")}`, "absent", "{}");
      next = setJsonKey(next, built, segment, {});
    }
    built.push(segment);
  }
  if (jsonBefore(next, keyPath, key) === "absent") {
    remember(state, file, `json:${[...keyPath, key].join("/")}`, "absent", "[]");
    next = setJsonKey(next, keyPath, key, []);
  }
  const current = jsonArray(next, keyPath, key);
  const pointerOf = (item: string): string =>
    `${encoded ? "jarrayu" : "jarray"}:${[...keyPath, key].join("/")}/${encoded ? encodeURIComponent(item) : item}`;
  if (recordWrote) {
    for (const item of remove) {
      remember(state, file, pointerOf(item), current.includes(item) ? "present" : "absent", "absent");
    }
    for (const item of add) {
      remember(state, file, pointerOf(item), current.includes(item) ? "present" : "absent", "present");
    }
  } else {
    for (const item of [...add, ...remove]) {
      remember(state, file, pointerOf(item), current.includes(item) ? "present" : "absent");
    }
  }
  return editJsonStringArray(next, keyPath, key, add, remove);
}

function rememberTomlTable(
  state: StateFile,
  file: string,
  text: string,
  header: string,
  assignments: Record<string, string>,
): string {
  const present = tableExists(text, header);
  remember(state, file, `toml-present:${header}`, present ? "present" : "absent");
  const next = upsertTable(text, header, assignments);
  for (const key of Object.keys(assignments)) {
    remember(
      state,
      file,
      `toml-key:${header}/${key}`,
      present ? assignmentValue(text, header, key) : "absent",
      assignmentValue(next, header, key),
    );
  }
  return next;
}

function rememberSkillsConfig(state: StateFile, file: string, text: string, skillPath: string, enabled: boolean): string {
  remember(state, file, `skill:${skillPath}`, skillsConfigValue(text, skillPath));
  return upsertSkillsConfig(text, skillPath, enabled);
}

function undoEntry(text: string, pointer: string, before: string, wrote?: string): string {
  if (pointer.startsWith("toml-present:")) {
    const header = pointer.slice("toml-present:".length);
    if (before === "absent" && tableIsBare(text, header)) return upsertTable(text, header, null);
    return text;
  }
  if (pointer.startsWith("toml-key:") || pointer.startsWith("toml-keyu:")) {
    const encoded = pointer.startsWith("toml-keyu:");
    const body = pointer.slice(pointer.indexOf(":") + 1);
    const slash = body.lastIndexOf("/");
    const header = body.slice(0, slash);
    const key = encoded ? decodeURIComponent(body.slice(slash + 1)) : body.slice(slash + 1);
    if (wrote !== undefined && assignmentValue(text, header, key) !== wrote) return text;
    if (before === "absent") return removeAssignment(text, header, key);
    if (header.startsWith("[") && header.endsWith("]") && assignmentValue(text, header, key) !== "absent") {
      return replaceAssignmentValue(text, header.slice(1, -1), key, before);
    }
    return upsertTable(text, header, { [key]: before });
  }
  if (pointer.startsWith("toml:")) {
    const header = pointer.slice("toml:".length);
    if (before === "absent") return upsertTable(text, header, null);
    return upsertTable(text, header, { enabled: before });
  }
  if (pointer.startsWith("skill:")) {
    const skillPath = pointer.slice("skill:".length);
    if (before === "absent") return upsertSkillsConfig(text, skillPath, null);
    return upsertSkillsConfig(text, skillPath, before === "true");
  }
  if (pointer.startsWith("tarr-raw:")) {
    const [section, key] = pointer.slice("tarr-raw:".length).split("/");
    if (assignmentValue(text, `[${section}]`, key) !== wrote) return text;
    return before === "absent" ? removeAssignment(text, `[${section}]`, key) : replaceAssignmentValue(text, section, key, before);
  }
  if (pointer.startsWith("tarr:") || pointer.startsWith("tarr-key:")) return undoTomlArray(text, pointer, before);
  if (pointer.startsWith("jarray:") || pointer.startsWith("jarrayu:")) {
    const body = pointer.slice(pointer.indexOf(":") + 1);
    const slash = body.lastIndexOf("/");
    const parts = body.slice(0, slash).split("/");
    const item = pointer.startsWith("jarrayu:") ? decodeURIComponent(body.slice(slash + 1)) : body.slice(slash + 1);
    const key = parts.pop() as string;
    if (before === "absent") return editJsonStringArray(text, parts, key, [], [item]);
    return editJsonStringArray(text, parts, key, [item], []);
  }
  if (pointer.startsWith("json:") || pointer.startsWith("jsonu:")) {
    const encoded = pointer.startsWith("jsonu:");
    const rawParts = pointer.slice(pointer.indexOf(":") + 1).split("/").filter(Boolean);
    const parts = encoded ? rawParts.map((part) => decodeURIComponent(part)) : rawParts;
    const key = parts.pop() as string;
    if (before === "absent") return undoAbsentJson(text, parts, key, wrote);
    if (encoded && wrote !== undefined && jsonBefore(text, parts, key) !== wrote) return text;
    return setJsonKey(text, parts, key, JSON.parse(before) as unknown);
  }
  if (pointer.startsWith("line:")) {
    const item = decodeURIComponent(pointer.slice("line:".length));
    const present = text.split(/\r?\n/).some((line) => line.trim() === item);
    if (wrote !== undefined && (present ? "present" : "absent") !== wrote) return text;
    if (before === "absent") return editPlainLineList(text, [], [item]);
    return editPlainLineList(text, [item], []);
  }
  return text;
}

function jsonBefore(text: string, keyPath: string[], key: string): string {
  if (text.trim() === "") return "absent";
  try {
    let cursor: unknown = JSON.parse(text);
    for (const segment of keyPath) {
      if (!cursor || typeof cursor !== "object" || !(segment in (cursor as object))) return "absent";
      cursor = (cursor as Record<string, unknown>)[segment];
    }
    if (!cursor || typeof cursor !== "object" || !(key in (cursor as object))) return "absent";
    return JSON.stringify((cursor as Record<string, unknown>)[key]);
  } catch {
    return "absent";
  }
}

function jsonArray(text: string, keyPath: string[], key: string): string[] {
  const raw = jsonBefore(text, keyPath, key);
  if (raw === "absent") return [];
  const value = JSON.parse(raw) as unknown;
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

// A copy Packdeck cannot check is never absent: it counts as there, and as not Packdeck's.
function hasCodexVersion(home: string, slug: string): boolean {
  return codexVersions(home, slug) !== "";
}

// A Codex plugin from Packdeck's marketplace that restore leaves in Codex's cache, because it is not Packdeck's, stays
// installed only with its own settings table and the marketplace it came from, so restore keeps both as they are now.
// deferred names the installs restore left on record because their copy could not be checked: their settings are kept
// by that one decision, never by looking at the copy again.
function keptCodexTables(codex: string, book: FileJournal, deferred: string[], run?: RestoreRun): string[] {
  const plugins = book.entries
    .map((entry) => /^toml-present:(\[plugins\."([^"@]+)@packdeck"\])$/.exec(entry.pointer))
    .filter((match): match is RegExpExecArray => Boolean(match) && (deferred.includes(`${match![2]}@packdeck`) || (!run?.removes(codexCache(codex, match![2])) && hasCodexVersion(codex, match![2]))))
    .map((match) => match[1]);
  return plugins.length ? [...plugins, "[marketplaces.packdeck]"] : [];
}

// Names each version directory Codex keeps for a plugin with the identity of the directory itself, so a copy put back
// under the same name after the original was deleted does not read as the original. A file system that reports no
// inode or no birth time cannot tell a new directory from the original, so such a copy has no identity (null) and is
// never Packdeck's. The cache is read only on a route Packdeck can check, by the copy audit's rule: home, a Codex
// home's place, must still be that place, and nothing from it down to each version folder may be a link. Otherwise
// the copy is UNCHECKED, which is neither absent nor Packdeck's, and keeps an install on record for a later retry.
// Codex may leave the profile directory after removing its version directory, so a folder without one is absent; only
// a profile folder missing on a plain route is absent too. One that is there but cannot be listed, such as a file in
// its place, and a version entry that is not a plain folder when looked at itself, are unchecked.
const UNCHECKED = Symbol("unchecked");
const codexCache = (home: string, slug: string) => path.join(home, "plugins", "cache", "packdeck", slug);
type CodexVersionsResult = { value: string | null | typeof UNCHECKED; denied?: ClosedFolder };
function readCodexVersions(home: string, slug: string): CodexVersionsResult {
  const cache = codexCache(home, slug);
  if (resolvedPlace(home) !== home) return { value: UNCHECKED };
  if (missingPlainly(cache, home)) return { value: "" };
  let routeError: unknown;
  if (routeLeaf(cache, home, undefined, (error) => { routeError = error; }) === null) {
    const denied = deniedFolder(cache, routeError);
    return denied ? { value: UNCHECKED, denied } : { value: UNCHECKED };
  }
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(cache, { withFileTypes: true });
  } catch (error) {
    const denied = deniedFolder(cache, error);
    return denied ? { value: UNCHECKED, denied } : { value: UNCHECKED };
  }
  if (entries.some((entry) => !entry.isDirectory() && !entry.isFile())) {
    const denied = deniedFolder(cache, closedBy(cache));
    return denied ? { value: UNCHECKED, denied } : { value: UNCHECKED };
  }
  const versions: string[] = [];
  for (const entry of entries.filter((item) => item.isDirectory())) {
    let stat: fs.BigIntStats;
    const child = path.join(cache, entry.name);
    try {
      stat = fs.lstatSync(child, { bigint: true });
    } catch (error) {
      const denied = deniedFolder(child, error);
      return denied ? { value: UNCHECKED, denied } : { value: UNCHECKED };
    }
    if (!stat.isDirectory()) return { value: UNCHECKED };
    if (stat.ino === 0n || stat.birthtimeNs === 0n) return { value: null };
    versions.push(`${entry.name}/${stat.dev}/${stat.ino}/${stat.birthtimeNs}`);
  }
  return { value: versions.sort().join(",") };
}
const codexVersions = (home: string, slug: string): string | null | typeof UNCHECKED => readCodexVersions(home, slug).value;

function antigravityIdentity(stat: fs.BigIntStats): string | null {
  return stat.isDirectory() && stat.ino !== 0n && stat.birthtimeNs !== 0n ? `${stat.dev}/${stat.ino}/${stat.birthtimeNs}` : null;
}

// A copy put back by hand with the same bytes is another folder, so it is not Packdeck's.
function antigravityCopy(copy: string, onFile?: (relative: string, bytes: Buffer) => void): { identity: string; hash: string } | null {
  try {
    const identity = antigravityIdentity(fs.lstatSync(copy, { bigint: true }));
    if (identity === null) return null;
    const hash = wholeCopyHash(copy, undefined, onFile);
    return hash === null ? null : { identity, hash };
  } catch {
    return null;
  }
}

// Every folder and file in a copy, read as the copy audit reads it, or null when any of it is a link, is not a plain
// file or folder, cannot be read or goes past the audit's limits: such a copy cannot be shown to be unchanged.
type GrokProjection = {
  hash: ReturnType<typeof createHash>;
  holds: string[];
  overrides?: GrokPluginOverrides;
  manifests?: Map<string, Buffer>;
  // What the copy has made so far. A digest taken with it covers only that much, which is what a copy that stopped
  // partway holds.
  made?: Set<string>;
};

function projectFolder(grok: GrokProjection, child: string): void {
  grok.hash.update(`${child}/\0`);
  grok.holds.push(heldFolder(child));
}

function projectFile(grok: GrokProjection, child: string, bytes: Buffer): void {
  grok.hash.update(`${child}\0${bytes.length}\0`).update(bytes);
  grok.holds.push(heldFile(bytes, child));
}

// Both digests must cover the same read, even when the destination needs a scoped manifest or per-harness overrides.
function wholeCopyHash(copy: string, grok?: GrokProjection, onFile?: (relative: string, bytes: Buffer) => void): string | null {
  let topDirs = new Set<string>();
  const source = folderSource(copy);
  const hash = createHash("sha256");
  const publish = (child: string, bytes?: Buffer): void => {
    if (!grok || (grok.made && !grok.made.has(child))) return;
    if (bytes) projectFile(grok, child, bytes);
    else projectFolder(grok, child);
  };
  const visitGrokExtra = (relative: string): void => {
    if (!grok) return;
    const extras = grokExtraEntriesIn(relative, grok.overrides?.extraFiles).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const extra of extras) {
      const child = relative === "." ? extra.name : `${relative}/${extra.name}`;
      if (extra.folder) {
        publish(child);
        visitGrokExtra(child);
      } else if (extra.bytes) publish(child, extra.bytes);
    }
  };
  const visit = (relative: string): boolean => {
    const entries = source.list(relative);
    if (!Array.isArray(entries)) return false;
    if (grok && relative === ".") {
      topDirs = new Set(entries.filter((e) => e.folder).map((e) => e.name));
    }
    const diskByName = new Map(entries.map((entry) => [entry.name, entry]));
    const extraEntries = grok ? grokExtraEntriesIn(relative, grok.overrides?.extraFiles).filter((e) => !diskByName.has(e.name)) : [];
    const combinedNames = [...new Set([...entries.map((e) => e.name), ...extraEntries.map((e) => e.name)])].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const extraByName = new Map(extraEntries.map((entry) => [entry.name, entry]));
    for (const name of combinedNames) {
      const child = relative === "." ? name : `${relative}/${name}`;
      const disk = diskByName.get(name);
      if (!disk) {
        const extra = extraByName.get(name)!;
        if (extra.folder) {
          publish(child);
          visitGrokExtra(child);
        } else if (extra.bytes) publish(child, extra.bytes);
        continue;
      }
      if (disk.folder) {
        const skipGrokDir = Boolean(grok && relative === "." && GROK_SKIP_TOP_DIRS.has(name));
        hash.update(`${child}/\0`);
        if (!skipGrokDir) publish(child);
        if (skipGrokDir) {
          // Hash source-only folders into sourceHash without advancing grok.hash.
          const visitSourceOnly = (rel: string): boolean => {
            const sub = source.list(rel);
            if (!Array.isArray(sub)) return false;
            for (const entry of [...sub].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
              const nextChild = `${rel}/${entry.name}`;
              if (entry.folder) {
                hash.update(`${nextChild}/\0`);
                if (!visitSourceOnly(nextChild)) return false;
              } else {
                const subBytes = source.read(nextChild);
                if (subBytes === null || subBytes === "unreadable") return false;
                hash.update(`${nextChild}\0${subBytes.length}\0`).update(subBytes);
              }
            }
            return true;
          };
          if (!visitSourceOnly(child)) return false;
        } else if (!visit(child)) return false;
        continue;
      }
      const bytes = source.read(child);
      if (bytes === null || bytes === "unreadable") return false;
      hash.update(`${child}\0${bytes.length}\0`).update(bytes);
      onFile?.(child, bytes);
      if (grok) {
        if (grok.overrides?.omitFiles?.has(child)) continue;
        if (child === "hooks/hooks.json" && grok.overrides?.hooksJson === null) continue;
        let published = bytes;
        if (GROK_MANIFEST_FILES.has(child)) {
          const rewritten = projectedGrokManifest(bytes, topDirs);
          if (!rewritten.equals(bytes)) {
            published = rewritten;
            grok.manifests ??= new Map();
            grok.manifests.set(path.join(copy, ...child.split("/")), published);
          }
        } else if (child === "hooks/hooks.json" && Buffer.isBuffer(grok.overrides?.hooksJson)) {
          published = grok.overrides.hooksJson;
        }
        publish(child, published);
      }
    }
    return true;
  };
  return visit(".") ? hash.digest("hex") : null;
}

const placeKey = (target: string): string => resolvedPlace(target) ?? path.resolve(target);

// A copy is keyed by its Antigravity home's place and its own name, so the key is the same however the home is spelled
// and whether or not the copy is there.
const copyKey = (copy: string) => path.join(placeKey(path.dirname(copy)), path.basename(copy));

// Puts back on record what a settings file still holds of a stopped change set, whose own record went with the rest of the set.
export function keepStoppedWrite(home: string, options: ApplyOptions, book: FileJournal): void {
  const state = loadState(home);
  // The set's own backup of the file was undone with it.
  state.files[book.path] = { ...book, backup: book.backup && fs.existsSync(book.backup) ? book.backup : null };
  rememberHomes(state, options.homes);
  saveState(home, state);
}

// Each home is kept as the place it is once it is there, so a link later pointed elsewhere still leaves its copies
// audited; one not made yet is recorded by a later call, after the writes and commands that make it.
function rememberHomes(state: StateFile, homes: Homes): void {
  const add = (list: string[] = [], item: string) => (!isFolder(item) || list.includes(placeKey(item)) ? list : [...list, placeKey(item)]);
  state.agentHomes = { codex: add(state.agentHomes?.codex, homes.codex), gemini: add(state.agentHomes?.gemini, homes.gemini), grok: add(state.agentHomes?.grok, homes.grok), claude: add(state.agentHomes?.claude, homes.claude) };
}

function rememberCopies(state: StateFile, installed: InstalledCopy[]): void {
  if (installed.length > 0) state.installedCopies = installed;
  else delete state.installedCopies;
}

// Settings a rollback had to leave as the change wrote them can have a copy off that was on before, or the reverse for
// settings the change never reached. So an agent counts as loading a copy only if it did before and would have after.
function loadedBothWays(before: InstalledCopy[] = [], after: InstalledCopy[] = []): InstalledCopy[] {
  const loaders = new Map(after.map((copy) => [`${copy.kind}\0${copy.path}`, copy.loadedBy]));
  return before.map((copy) => ({ ...copy, loadedBy: copy.loadedBy.filter((agent) => loaders.get(`${copy.kind}\0${copy.path}`)?.includes(agent)) }));
}

// Two spellings of one file, such as a relative and an absolute path, by the identity the file system gives it.
function sameFile(a: string, b: string): boolean {
  try {
    const first = fs.statSync(a, { bigint: true });
    const second = fs.statSync(b, { bigint: true });
    if (first.ino === 0n) return path.resolve(a) === path.resolve(b);
    return first.dev === second.dev && first.ino === second.ino;
  } catch {
    return path.resolve(a) === path.resolve(b);
  }
}

type AntigravityRefusal = { status: "unchecked" | "foreign"; copy: string; notice: string; closedFolder?: string };

// A generated plugin name may also name an existing native plugin. Protect its setting unless its copy still matches
// Packdeck's historical ownership record, and refuse a redirected home before any settings write.
function foreignAntigravityCopy(configured: string, home: string, state: StateFile, slug: string): AntigravityRefusal | null {
  // The copy is looked at from the home's place down, by the rule the audit reads copies by: a link on the way, even
  // one leading to a copy Packdeck installed, leaves it unchecked. The home itself is checked for every name, a native
  // plugin's too, so a takeover or release never switches a plugin in another home; only the ownership rule below is
  // for names a profile plugin can have.
  const plugins = path.join(home, "plugins");
  const copy = path.join(plugins, slug);
  const refuse = (status: "unchecked" | "foreign", reason: string) => ({
    status, copy,
    notice: `Antigravity's copy at ${copy} ${reason}, so Packdeck left it as it is; it may still run hooks or tool servers`,
  });
  const deny = (closed: ClosedFolder): AntigravityRefusal => ({
    status: "unchecked",
    copy,
    closedFolder: closed.path,
    notice: `Packdeck could not check ${closed.path}, since it cannot open it; the affected Antigravity plugin settings were left as they are, and it may still hold hooks or tool servers`,
  });
  const homeFault = antigravityHomeFault(configured, home);
  if (homeFault !== null) return refuse("unchecked", `could not be checked, since ${homeFault}`);
  if (!isPluginSlug(slug)) return null;
  let stat: fs.BigIntStats;
  try {
    stat = fs.lstatSync(copy, { bigint: true });
  } catch (error) {
    // No copy, so nothing to leave alone, only when the plugins folder on the way was seen plainly.
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" && missingPlainly(copy, plugins)) return null;
    const closed = closedOnRoute(plugins, home);
    if (closed) return { status: "unchecked", copy, closedFolder: closed.path, notice: closedAntigravityPluginsNotice(closed.path, closed.error.code) };
    if (reachedThroughLink(copy, home)) return refuse("unchecked", "could not be checked, since a folder on the way to it is a link or could not be checked");
    return refuse("unchecked", `could not be checked (${code ?? errorMessage(error)})`);
  }
  if (reachedThroughLink(copy, home)) return refuse("unchecked", "could not be checked, since a folder on the way to it is a link or could not be checked");
  const recorded = state.antigravityCopies?.[copyKey(copy)];
  if (recorded && typeof recorded === "object") {
    const now = antigravityCopy(copy);
    const { identity, hash } = recorded as { identity?: unknown; hash?: unknown };
    if (now === null) {
      if (antigravityIdentity(stat) === identity) {
        const closed = unopenedIn(copy);
        if (closed && isPermissionError(closed.error)) return deny(closed);
      }
      return refuse("unchecked", "could not be read to confirm it is the one Packdeck installed");
    }
    if (now.identity === identity && now.hash === hash) return null;
  }
  return refuse("foreign", "is not the one Packdeck installed");
}

// A copy's folders and files as one string, by identity, size and change time, without opening any file; null when it
// cannot be listed whole, holds a link or a file that is neither plain file nor folder, or is not there.
// A folder's identity by lstat, the same plain folder while it is equal.
function identityOfStat(entry: fs.BigIntStats): string | null {
  // No inode or birth time gives no identity to compare, as the ownership read holds too.
  return entry.isDirectory() && entry.ino !== 0n && entry.birthtimeNs !== 0n ? `${entry.dev}:${entry.ino}:${entry.birthtimeNs}` : null;
}

function rootIdentity(target: string): string | null {
  try {
    const entry = fs.lstatSync(target, { bigint: true });
    // No inode or birth time gives no identity to compare, as the ownership read holds too.
    return identityOfStat(entry);
  } catch {
    return null;
  }
}

// The identity of the folder a stamp begins with, in rootIdentity's form.
const rootOfStamp = (stamp: string | null): string | null => {
  const fields = stamp?.split("\n")[0].split("\0");
  return fields && fields.length > 4 ? `${fields[2]}:${fields[3]}:${fields[4]}` : null;
};

function copyStamp(copy: string): string | null {
  const lines: string[] = [];
  const stat = (target: string, name: string): boolean => {
    const entry = fs.lstatSync(target, { bigint: true });
    if (!entry.isFile() && !entry.isDirectory()) return false;
    lines.push(`${name}\0${entry.isDirectory() ? "d" : "f"}\0${entry.dev}\0${entry.ino}\0${entry.birthtimeNs}\0${entry.mtimeNs}\0${entry.ctimeNs}\0${entry.size}`);
    return lines.length <= SOURCE_LIMITS.files;
  };
  const walk = (folder: string, relative: string): boolean => {
    const names: { name: string; folder: boolean }[] = [];
    if (!eachEntry(folder, (entry) => names.push({ name: entry.name, folder: entry.isDirectory() }) <= SOURCE_LIMITS.files)) return false;
    for (const { name, folder: isFolder } of names.sort((one, other) => (one.name < other.name ? -1 : 1))) {
      const target = path.join(folder, name);
      const label = relative === "" ? name : `${relative}/${name}`;
      if (!stat(target, label) || (isFolder && !walk(target, label))) return false;
    }
    return true;
  };
  try {
    return stat(copy, ".") && walk(copy, "") ? lines.join("\n") : null;
  } catch {
    return null;
  }
}

// The copy of slug under place, the Antigravity home's place found as the step began, while geminiHome still leads
// there and nothing from place down to the copy is a link; null otherwise, and when the copy is not there.
function plainCopy(geminiHome: string, place: string, slug: string): string | null {
  const checked = checkedCopy(geminiHome, place, slug);
  return "copy" in checked ? checked.copy : null;
}

// The same look as plainCopy, keeping what it observed when the copy cannot be taken as plain: the home could not be
// resolved, it leads elsewhere, or a folder on the way is a link or could not be checked.
// absent says the same look saw the copy missing on a plain route.
function checkedCopy(geminiHome: string, place: string, slug: string): { copy: string } | { fault: string; absent: boolean } {
  const copy = path.join(place, "plugins", slug);
  const fault = antigravityHomeFault(geminiHome, place);
  if (fault !== null) return { fault, absent: false };
  return reachedThroughLink(copy, place) ? { fault: "a folder on the way to it is a link or could not be checked", absent: missingPlainly(copy, path.join(place, "plugins")) } : { copy };
}

// What was observed of the Antigravity home when it does not resolve to the place found as the step began.
function antigravityHomeFault(configured: string, place: string): string | null {
  const now = resolvedPlace(configured);
  if (now === null) return "the way to the Antigravity home could not be resolved";
  return now === place ? null : "the Antigravity home now leads elsewhere";
}

// Checks each copy whose setting is about to be written once more, after the work since it was first checked, so a
// copy replaced meanwhile keeps its setting as it is: nothing in the file is written. geminiHome is the settings
// file's own folder, already checked to be the place written.
function confirmAntigravity(geminiHome: string, state: StateFile, slugs: string[]): void {
  const refusal = slugs.map((slug) => foreignAntigravityCopy(geminiHome, geminiHome, state, slug)).find((item) => item !== null);
  if (refusal) {
    throw new PackdeckError(`${refusal.notice}; Antigravity's settings were not written`, "REFUSED");
  }
}

function ownsAntigravityCopy(recorded: unknown, copy: string): boolean {
  if (!recorded || typeof recorded !== "object") return false;
  const now = antigravityCopy(copy);
  const { identity, hash } = recorded as { identity?: unknown; hash?: unknown };
  return Boolean(now && now.identity === identity && now.hash === hash);
}

// A Codex plugin is Packdeck's only while Codex's cache holds the very copy it held when Codex reported Packdeck's own
// install succeeded. A copy removed and installed again by hand under the same name, or one Packdeck never saw, is
// not one Packdeck can verify it installed, and is left alone.
// With agent commands on, a switch changes nothing while the Codex home holds a copy of a profile's plugin this library
// cannot verify it installed. place is a Codex settings file's place: checked as a switch starts, and again at the
// place Codex's settings are about to be written, which is where Codex then runs, should the home lead elsewhere by then.
function assertCodexCopiesOwned(options: ApplyOptions, state: StateFile, place: string, profiles: Profile[]): void {
  if (!options.registerWithCli || !options.runner) return;
  const codex = path.dirname(place);
  for (const profile of profiles) {
    const slug = pluginSlug(profile.name);
    const id = `${slug}@packdeck`;
    const problem = codexCopyProblem(state.files[place], codex, id);
    if (problem) {
      throw new PackdeckError(problem.denied
        ? `Packdeck could not check ${problem.denied.path}, since it cannot open it, so Packdeck switches nothing with agent commands on while it stays closed; packdeck restore puts back Packdeck's other changes, or try again once you can open it so Packdeck can check it`
        : `Codex plugin ${id} is installed, but this Packdeck library cannot verify it installed that copy, so Packdeck switches nothing with agent commands on while it stays; ${codexChoices(codex, id)}`);
    }
  }
}

// A copy is there and not the one Packdeck's install left, from one reading of the cache: a copy Packdeck cannot check
// is there and not Packdeck's. denied is set when only file permissions kept the cache from being checked.
function codexCopyProblem(book: FileJournal | undefined, codex: string, id: string): { denied?: ClosedFolder } | null {
  const { value: copy, denied } = readCodexVersions(codex, id.split("@")[0]);
  if (copy === "") return null;
  const recorded = book?.codexCopies?.[id];
  if (book?.codexInstalls?.includes(id) && recorded && copy === recorded) return null;
  return denied ? { denied } : {};
}

// Restore keeps a previously verified record when it cannot inspect the cache. Undo must keep that same record
// and its backup for retry; it never promotes a different or previously unverified copy.
export function undoNativeOwnership(home: string, reverting: ReadonlySet<string>, undoneHomes: () => Homes, heldGrok: ReadonlySet<string> = new Set()) {
  const current = loadState(home);
  const files: StateFile["files"] = {};
  const codexWrote: Record<string, Record<string, { before: string; wrote: string }>> = {};
  for (const [file, book] of Object.entries(current.files)) {
    // Undo leaves a file in a folder left out as it is, so everything on record about it still holds, and an older set
    // undone once the folder opens may not reach the file either.
    if (isLeftOut(file)) {
      files[file] = { ...book, entries: book.entries.map((entry) => ({ ...entry, undoHeld: true })) };
      continue;
    }
    const codexCopies: Record<string, string> = {};
    for (const id of book.codexInstalls ?? []) {
      const expected = book.codexCopies?.[id];
      if (!expected) continue;
      const copy = codexVersions(path.dirname(book.path), id.split("@")[0]);
      if (copy === UNCHECKED || copy === expected) codexCopies[id] = expected;
    }
    const codexInstalls = Object.keys(codexCopies);
    // An older set may restore the journal without restoring the settings file. Only settings that Undo
    // explicitly held still need their Restore entries carried over in that case.
    const entries = reverting.has(path.resolve(book.path)) ? [] : book.entries.filter((entry) => entry.undoHeld === true);
    if (!reverting.has(path.resolve(book.path)) && (book.agent === undefined || book.agent === "codex")) {
      const recorded: Record<string, { before: string; wrote: string }> = {};
      for (const entry of book.entries) {
        if (CODEX_KEY.test(entry.pointer) && entry.wrote !== undefined) {
          recorded[entry.pointer] = { before: entry.before, wrote: entry.wrote };
        }
      }
      if (Object.keys(recorded).length > 0) codexWrote[file] = recorded;
    }
    if (codexInstalls.length > 0) files[file] = { ...book, entries, codexCopies, codexInstalls };
    else if (entries.length > 0) files[file] = { ...book, entries };
  }
  // Every recorded copy still there, or that cannot be checked.
  const kept = (copies: NonNullable<StateFile["antigravityCopies"]> = {}) => Object.fromEntries(Object.entries(copies).filter((copy): copy is [string, Custody] => {
    const [folder, recorded] = copy;
    if (!recorded || typeof recorded !== "object" || typeof recorded.identity !== "string" || typeof recorded.hash !== "string") return false;
    if (isLeftOut(folder) || heldGrok.has(folder)) return true;
    const home = path.dirname(path.dirname(folder));
    if (resolvedPlace(home) !== home) return true;
    if (missingPlainly(folder, home)) return false;
    const stat = routeLeaf(folder, home);
    if (stat === null) return true;
    if (!stat.isDirectory()) return false;
    const identity = antigravityIdentity(stat);
    if (identity !== null && identity !== recorded.identity) return false;
    const seen = antigravityCopy(folder);
    return seen === null || (seen.identity === recorded.identity && seen.hash === recorded.hash);
  }));
  const antigravityCopies = kept(current.antigravityCopies);
  // Undo binds the Grok Build folders it puts back itself. One it leaves can be from a newer set, undone while its folder
  // was closed, so the older journal may not name it.
  const grokPlugins = Object.fromEntries(Object.entries(kept(current.grokPlugins)).filter(([folder]) => !reverting.has(folder)));
  // Native copies outlive Undo. Keep auditing homes where a copy may remain, including ones Packdeck does not own.
  const mayHoldCopies = (agentHome: string, agent: "codex" | "claude" | "antigravity") => {
    // An absent cache at a redirected home says nothing about the place Packdeck recorded.
    if (isLeftOut(agentHome) || resolvedPlace(agentHome) !== agentHome) return true;
    const folder = path.join(agentHome, "plugins", ...(agent === "antigravity" ? [] : ["cache", "packdeck"]));
    if (missingPlainly(folder, agentHome)) return false;
    if (reachedThroughLink(folder, agentHome)) return true;
    let remaining = SOURCE_LIMITS.files;
    try {
      // Codex and Claude Code each have a separate cache for Packdeck. Antigravity shares its directory with unrelated plugins.
      return !eachEntry(folder, (entry) => remaining-- > 0 && agent === "antigravity" && !isPluginSlug(entry.name.toLowerCase()));
    } catch { return true; }
  };
  const codex = (current.agentHomes?.codex ?? []).filter((place) => mayHoldCopies(place, "codex"));
  const gemini = (current.agentHomes?.gemini ?? []).filter((place) => mayHoldCopies(place, "antigravity"));
  const claude = (current.agentHomes?.claude ?? []).filter((place) => mayHoldCopies(place, "claude"));
  const grok = (current.agentHomes?.grok ?? []).filter((place) => isLeftOut(place) || Object.keys(grokPlugins).some((folder) => insideRoot(folder, [place])));
  // Only after the plugin list is back do we know the homes to use for the restored journal.
  const restoreCopies = (saved: StateFile) => rememberCopies(saved, copiesAfterUndo(home, undoneHomes(), saved.installedCopies, current.installedCopies));
  return { files, antigravityCopies, grokPlugins, restoreCopies, ...(Object.keys(codexWrote).length ? { codexWrote } : {}), ...(codex.length || gemini.length || claude.length || grok.length ? { agentHomes: { codex, gemini, claude, grok } } : {}) };
}

const CODEX_MARKETPLACE = "[marketplaces.packdeck]";
const codexMarketplace = (marketplace: string) => ({
  source_type: '"local"',
  source: JSON.stringify(path.resolve(marketplace).replaceAll("\\", "/")),
});

// Codex installs a plugin from the marketplace its settings name, so add is sent only while Packdeck's marketplace table
// is exactly as the switch wrote it: one table, only its two assignments, no tables under it. Other settings may change.
function marketplaceAsWritten(text: string, marketplace: string): boolean {
  const headers = [...tomlTableHeaders(text)];
  if (headers.filter((header) => header === CODEX_MARKETPLACE).length !== 1) return false;
  if (headers.some((header) => header.startsWith("[marketplaces.packdeck.") || header.startsWith("[[marketplaces.packdeck"))) return false;
  let rest = text;
  for (const [key, value] of Object.entries(codexMarketplace(marketplace))) {
    if (assignmentValue(rest, CODEX_MARKETPLACE, key) !== value) return false;
    rest = removeAssignment(rest, CODEX_MARKETPLACE, key);
  }
  return tableIsEmpty(rest, CODEX_MARKETPLACE);
}

// Codex's settings as one reading found them: the text, and the file and version it was read from, so a later look at
// the place can tell that file still there unchanged without reading it again.
interface CodexSettings {
  text: string;
  version: string | null;
}

// Which file a settings place holds and its version: an edit changes the size or a time, and a file put in its place,
// even with the same bytes, is another file.
function settingsVersion(stat: fs.BigIntStats): string {
  return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
}

// The settings place, confirmed, and the version of the plain file it holds now, or null when nothing is there.
function codexSettingsVersion(place: string, roots: string[]): string | null {
  if (placeIf(place, roots) !== place) throw new PackdeckError(`${path.basename(place)} is no longer at ${path.dirname(place)}; nothing was read there`, "CONFLICT");
  let named: fs.BigIntStats;
  try {
    named = fs.lstatSync(place, { bigint: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  if (!named.isFile()) throw new PackdeckError(`${place} is not a plain file; nothing was read there`, "REFUSED");
  return settingsVersion(named);
}

// Codex's settings are opened only once their place is confirmed and only as a plain file, and the text is read from
// the file actually opened, which must be the plain file the place held when it was looked at; a file moved in or
// linked there in between is refused, not read. The version is taken from the opened file before it is read, so a
// write while it is read shows as a later version. The open neither follows a link nor waits on a pipe where the
// system offers those flags.
function readCodexSettings(place: string, roots: string[]): CodexSettings {
  const found = codexSettingsVersion(place, roots);
  if (found === null) return { text: "", version: null };
  const descriptor = fs.openSync(place, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
  try {
    const opened = fs.fstatSync(descriptor, { bigint: true });
    const version = settingsVersion(opened);
    if (!opened.isFile() || version.split(":").slice(0, 2).join(":") !== found.split(":").slice(0, 2).join(":")) throw new PackdeckError(`${place} was replaced as Packdeck opened it; nothing was read there`, "CONFLICT");
    return { text: fs.readFileSync(descriptor, "utf8"), version };
  } finally {
    fs.closeSync(descriptor);
  }
}

// Codex's cache holds one version of the plugin, matching version, in the very copy its install left. Codex
// runs that copy, not the generated plugin, so another version or a second one beside it needs the install.
function codexHoldsVersion(book: FileJournal | undefined, codex: string, id: string, version: string): boolean {
  const copy = installedCodexCopy(book, codex, id);
  return copy !== null && copy.startsWith(`${version}/`);
}

// The one copy in Codex's cache when it is the very copy Packdeck's install left, or null.
function installedCodexCopy(book: FileJournal | undefined, codex: string, id: string): string | null {
  const copy = codexVersions(codex, id.split("@")[0]);
  return typeof copy === "string" && copy !== "" && !copy.includes(",") && book?.codexInstalls?.includes(id) && book.codexCopies?.[id] === copy ? copy : null;
}

function codexInstallCurrent(home: string, place: string, book: FileJournal, id: string, marketplace: string, preview?: () => string | undefined): boolean {
  return installsDone(home, place).has(id) && codexCopyCurrent(place, book, id, marketplace, preview);
}

// Whether Codex's cache holds that version, whatever a later switch would install again.
function codexCopyCurrent(place: string, book: FileJournal, id: string, marketplace: string, preview?: () => string | undefined): boolean {
  if (installedCodexCopy(book, path.dirname(place), id) === null) return false;
  const manifest = preview?.();
  if (preview && !manifest) return false;
  try {
    const { version } = JSON.parse(manifest ?? fs.readFileSync(path.join(marketplace, "plugins", id.split("@")[0], ...CODEX_MANIFEST.split("/")), "utf8")) as { version?: unknown };
    return typeof version === "string" && codexHoldsVersion(book, path.dirname(place), id, version);
  } catch {
    return false;
  }
}

// place is where this switch wrote Codex's settings: Codex runs there, and its copies there are checked and recorded,
// however the Codex home is spelled or leads by now.
function registerCodex(
  home: string,
  place: string,
  state: StateFile,
  runner: CommandRunner,
  profiles: Profile[],
  singleSkillSwitch: boolean,
  notices: string[],
  roots: string[],
  marketplace: string,
  save: () => void,
  closedReported: Set<string>,
): ApplyReport["commands"] {
  const desired = desiredPlugins("codex", profiles, state.takeovers, singleSkillSwitch);
  const book = state.files[place] ?? (state.files[place] = { path: place, backup: null, created: false, entries: [], agent: "codex" });
  book.agent ??= "codex";
  const verified = path.dirname(place);
  const commands: ApplyReport["commands"] = [];
  const noteCodexProblem = (slug: string, id: string, problem: { denied?: ClosedFolder }) => {
    if (problem.denied) {
      if (!rememberClosed(closedReported, problem.denied.path)) return;
      const what = path.resolve(problem.denied.path) === path.resolve(codexCache(verified, slug)) ? id : "Codex plugins";
      notices.push(`Packdeck could not check ${problem.denied.path}, since it cannot open it; Packdeck did not install ${what} over it, and it may still hold hooks or tool servers`);
    } else {
      notices.push(`Codex plugin ${id} is installed, but this Packdeck library cannot verify it installed that copy, so Packdeck did not install over it; ${codexChoices(verified, id)}`);
    }
  };
  for (const profile of profiles) {
    const slug = pluginSlug(profile.name);
    const id = `${slug}@packdeck`;
    // Codex enables a plugin on install. Off profiles use the settings switch without reinstalling.
    if (desired.get(id) !== true) continue;
    // The settings are read, the cache is checked, and the settings are read again: they must still name Packdeck's
    // marketplace as written, while other settings may change before that last reading. The cache is checked once more
    // after it, so a copy put there during any reading is not installed over, and last the settings place must still
    // hold the very file and version that last reading read, so the marketplace add uses is the one checked. The steps
    // from the last reading on are repeated together, so they keep this order. A change after that, before Codex reads
    // its settings, is outside what Packdeck can see. The settings were already written by now, so settings Packdeck
    // cannot read stop only this install, never the switch.
    const reading = () => {
      try {
        return readCodexSettings(place, roots);
      } catch {
        return null;
      }
    };
    const first = reading();
    const asWritten = first !== null && marketplaceAsWritten(first.text, marketplace);
    if (asWritten && codexInstallCurrent(home, place, book, id, marketplace)) continue;
    const firstProblem = codexCopyProblem(book, verified, id);
    if (firstProblem) {
      noteCodexProblem(slug, id, firstProblem);
      continue;
    }
    let lastProblem: ReturnType<typeof codexCopyProblem> = null;
    let unchanged = true;
    try {
      whileLinksSettle([place], [fs.lstatSync(place, { bigint: true, throwIfNoEntry: false })], () => {
        const last = reading();
        lastProblem = codexCopyProblem(book, verified, id);
        if (!lastProblem && (last === null || !marketplaceAsWritten(last.text, marketplace) || codexSettingsVersion(place, roots) !== last.version)) throw new PackdeckError(`${place} changed`, "CONFLICT");
      });
    } catch {
      unchanged = false;
    }
    if (lastProblem) {
      noteCodexProblem(slug, id, lastProblem);
      continue;
    }
    if (placeIf(place, roots) !== place) {
      notices.push(`Codex: did not install ${id}, since Codex's settings file is no longer at ${place} as Packdeck wrote it`);
      continue;
    }
    if (!asWritten) {
      notices.push(`Codex: did not install ${id}, since Packdeck's marketplace settings in ${place} could not be read or changed after Packdeck wrote them; switch to the profile again to write them anew`);
      continue;
    }
    if (!unchanged) {
      notices.push(`Codex: did not install ${id}, since Packdeck's marketplace settings in ${place} changed while Packdeck was checking its copy; switch to the profile again`);
      continue;
    }
    const args = ["plugin", "add", id];
    // Before the command, so one that fails or is cut short is asked for again whatever the records then show.
    forgetInstall(home, id, place);
    const result = runner.run("codex", args, verified);
    commands.push({ command: ["codex", ...args].join(" "), ...result });
    // An install is Packdeck's only once Codex reports it succeeded. One whose outcome Packdeck did not see, because
    // the command failed, timed out or could not be confirmed stopped, or Packdeck itself was stopped, may have put
    // the plugin in Codex's cache, but so may an install by hand from the same marketplace, and nothing in the copy
    // tells them apart. Such a plugin is left alone, and a later switch refuses it as a copy Packdeck cannot verify.
    if (result.code === 0) {
      const { value: copy, denied } = readCodexVersions(verified, slug);
      if (typeof copy === "string" && copy) {
        if (!book.codexInstalls?.includes(id)) book.codexInstalls = [...(book.codexInstalls ?? []), id];
        book.codexCopies = { ...book.codexCopies, [id]: copy };
        save();
        rememberInstall(home, place, id);
      } else {
        if (copy !== UNCHECKED && book.codexInstalls?.includes(id)) {
          forgetCodexInstall(book, id);
          save();
        }
        if (denied) {
          if (rememberClosed(closedReported, denied.path)) notices.push(`Codex: installed ${id}, but Packdeck could not check ${denied.path}, since it cannot open it, so Packdeck could not record that copy and switches nothing with agent commands on while it stays closed; it may still hold hooks or tool servers, and once you can open it, try again so Packdeck can check it`);
        } else {
          // An empty listing means Codex left no cached copy at all, which a later switch does not refuse; null means a
          // copy is there but this file system gives it no lasting identity, and UNCHECKED that Packdeck could not read it,
          // both of which a later switch refuses.
          const why =
            copy === null
              ? "this file system gives it no lasting identity"
              : "Packdeck could not check it, since the Codex home now leads elsewhere, a folder on the way to it is a link, or its folder in Codex's cache cannot be read";
          notices.push(
            copy !== ""
              ? `Codex: installed ${id}, but Packdeck has no way to recognise that copy later, since ${why}, so Packdeck does not manage it and switches nothing with agent commands on while it stays; ${codexChoices(verified, id)}`
              : `Codex: reported installing ${id}, but Packdeck found no copy of it in the Codex home ${verified}, so Packdeck does not manage it and packdeck restore will not uninstall it`,
          );
        }
      }
    }
  }
  return commands;
}

// A codex command run by hand uses the terminal's own CODEX_HOME or Codex's default, which need not be the home
// Packdeck manages through PACKDECK_CODEX_HOME, so the advice names the home Packdeck used. Restore, which the refusal
// does not block, is the way to undo Packdeck's other changes while keeping the copy.
function codexChoices(codex: string, id: string): string {
  return `packdeck restore puts back Packdeck's other changes and leaves the copy installed, or, to let Packdeck switch again, you can remove it with codex plugin remove ${id} run with CODEX_HOME set to ${path.resolve(codex)}`;
}

// Each install's copy is looked at once, and that one reading decides it. Returns the installs left on record because
// their copy could not be checked, so their settings are kept for a later restore; a closed plugins or cache folder is
// named once in notices, while other unchecked installs are named individually.
function restoreCodex(home: string, options: ApplyOptions, state: StateFile, book: StateFile["files"][string], notices: string[], run: RestoreRun | undefined, closedReported: Set<string>): string[] {
  if (placeIf(book.path, options.allowRoots) !== book.path || book.path !== copyKey(path.join(options.homes.codex, "config.toml"))) {
    throw new PackdeckError("restore needs the Codex home Packdeck installed into", "REFUSED");
  }
  const codex = path.dirname(book.path);
  const installs = book.codexInstalls ?? [];
  const closed = installs.length ? closedOnRoute(path.join(codex, "plugins", "cache", "packdeck"), codex) : undefined;
  if (closed) {
    const notice = closedCodexRestoreNotice(closed, run);
    if (rememberClosed(closedReported, closed.path)) {
      notices.push(notice);
      run?.note("kept", closed.path === path.join(codex, "plugins") ? "Codex's plugins folder" : "Codex's plugin cache folder", closed.path, notice);
      run?.leftover({ kind: "unverified", folder: closed.path }, notice);
    }
    for (const id of installs) run?.note("kept", `Codex plugin ${id}`, book.path, "its copy could not be checked, so Packdeck leaves it and its settings");
    return [...installs];
  }
  const deferred: string[] = [];
  for (const id of installs) {
    const slug = id.split("@")[0];
    const { value: copy, denied } = readCodexVersions(codex, slug);
    if (copy === UNCHECKED) {
      deferred.push(id);
      if (denied) {
        if (rememberClosed(closedReported, denied.path)) {
          const line = `Packdeck could not check ${denied.path}, since it cannot open it; the affected Codex plugin settings were left as they are, and it may still hold hooks or tool servers`;
          notices.push(line);
          const label = insideRoot(denied.path, [codexCache(codex, slug)]) ? `Codex's copy of ${id}` : "Codex's plugin cache folder";
          run?.note("kept", label, denied.path, "Packdeck cannot open it, so the affected Codex plugin settings are left as they are and it may still hold hooks or tool servers");
          run?.leftover({ kind: "unverified", folder: closedPlace(denied, codexCache(codex, slug)) }, line);
        }
        run?.note("kept", `Codex plugin ${id}`, book.path, "left as it is while its copy cannot be opened");
      } else {
        run?.note("kept", `Codex plugin ${id}`, book.path, "its copy could not be checked, so Packdeck leaves it and its settings");
        const line = `Codex's copy of ${id} could not be checked, since the Codex home now leads elsewhere, a folder on the way to it is a link, or its folder in Codex's cache cannot be read, so Packdeck left it and its Codex settings as they are; a later ${restoreCommand(run)} removes it only once Packdeck can read it in the Codex home ${codex} and it is still the copy Packdeck installed`;
        notices.push(line);
        run?.leftover({ kind: "unverified", folder: codexCache(codex, slug) }, line);
      }
      continue;
    }
    const original = book.codexCopies?.[id];
    if (original && copy === original) {
      if (!options.registerWithCli || !options.runner) {
        throw new PackdeckError("restore needs plugin commands to remove installed Codex plugins", "REFUSED");
      }
      const header = `[plugins."${id}"]`;
      const current = run?.held(book.path) ?? readCodexSettings(book.path, options.allowRoots).text;
      const childPrefix = `${header.slice(0, -1)}.`;
      const hasChildTable = [...tomlTableHeaders(current)].some((name) => name.startsWith(childPrefix) || name.startsWith(`[${childPrefix}`));
      // Codex's uninstall removes the entire plugin table, not just Packdeck's enabled flag.
      if (hasChildTable || !tableIsEmpty(removeAssignment(current, header, "enabled"), header)) {
        throw new PackdeckError(`restore would remove other Codex settings for ${id}`, "REFUSED");
      }
      if (run?.dry) {
        run.note("removed", `Codex plugin ${id}`, book.path);
        run.leftOut(book.path, upsertTable(current, header, null));
        run.leftOut(codexCache(codex, slug), null);
        forgetCodexInstall(book, id);
        continue;
      }
      // Packdeck gives up the install before Codex may delete it: if Packdeck stops or fails before it sees the
      // outcome, a copy found later may be one installed by hand, so it is left alone. Only a removal never sent, or
      // one that failed and left every version directory of the original copy in place, gives the install back.
      const giveBack = () => {
        book.codexInstalls = [...(book.codexInstalls ?? []), id];
        book.codexCopies = { ...book.codexCopies, [id]: original };
        saveState(home, state);
      };
      retireCodexInstall(home, state, book, id);
      // Checked again after the record is saved, just before Codex is sent the removal: the settings are read again and
      // their text must be the text that decided, so an edit made since is not removed with the plugin; the copy is then
      // looked at, after that reading, and last the settings place must still hold the very file and version that
      // reading read, at the place Codex runs from. A change meanwhile sends nothing and keeps the install for a later
      // restore; a change after these checks, before Codex acts, is outside what Packdeck can see.
      try {
        whileLinksSettle([book.path], [fs.lstatSync(book.path, { bigint: true, throwIfNoEntry: false })], () => {
          const last = readCodexSettings(book.path, options.allowRoots);
          if (last.text !== current) throw new PackdeckError(`config.toml changed while Packdeck was reading it; Codex's copy of ${id} was not removed`, "CONFLICT");
          if (codexVersions(codex, slug) !== original) throw new PackdeckError(`Codex's copy of ${id} changed while Packdeck was checking it; it was not removed`, "CONFLICT");
          if (codexSettingsVersion(book.path, options.allowRoots) !== last.version) throw new PackdeckError(`config.toml changed while Packdeck was reading it; Codex's copy of ${id} was not removed`, "CONFLICT");
          samePlace(book.path, book.path, options);
        });
      } catch (error) {
        giveBack();
        throw error;
      }
      const result = options.runner.run("codex", ["plugin", "remove", id], codex);
      const after = fs.existsSync(book.path) ? fs.readFileSync(book.path, "utf8") : null;
      if (result.code === 0) options.restoreReloads?.push("Codex: start a new session");
      if (after !== current) options[writes]?.push({ file: book.path, before: current, after });
      if (result.code !== 0) {
        if (codexVersions(codex, slug) === original) giveBack();
        throw new PackdeckError(`Codex could not remove ${id}: ${result.stderr || result.stdout}`);
      }
      run?.note("removed", `Codex plugin ${id}`, book.path);
    // Gone, or not the copy Packdeck's install left: no longer Packdeck's, and any copy there is left alone.
    } else {
      if (copy !== "") {
        run?.note("kept", `Codex plugin ${id}`, book.path, "its copy is not the one Packdeck installed");
        run?.leftover({ kind: "kept", folder: codexCache(codex, slug), reason: "Codex's copy does not match Packdeck's install record." });
      }
      if (run?.dry) forgetCodexInstall(book, id);
      else retireCodexInstall(home, state, book, id);
    }
  }
  return deferred;
}

function forgetCodexInstall(book: FileJournal, id: string): void {
  book.codexInstalls = book.codexInstalls?.filter((item) => item !== id);
  if (book.codexCopies) delete book.codexCopies[id];
}

function retireCodexInstall(home: string, state: StateFile, book: FileJournal, id: string): void {
  forgetCodexInstall(book, id);
  saveState(home, state);
}

// place is where this switch wrote Claude Code's settings. Those settings alone turn a plugin on and off, so the only
// commands are the ones that install a profile's plugin, on or off, when this switch or Claude Code's records call for it.
function registerClaude(
  home: string,
  place: string,
  takeovers: StateFile["takeovers"],
  runner: CommandRunner,
  profiles: Profile[],
  singleSkillSwitch: boolean,
  notices: string[],
  options: ApplyOptions,
  marketplace: string,
  stillPresent: () => boolean,
): ApplyReport["commands"] {
  const installed = claudeInstalls(options.homes.claude, marketplace);
  const done = installsDone(home, place);
  const slugs = profiles.map((profile) => pluginSlug(profile.name)).filter((slug) => !done.has(`${slug}@packdeck`) || !installed(slug));
  if (slugs.length === 0) return [];
  const desired = desiredPlugins("claude", profiles, takeovers, singleSkillSwitch);
  const commands: ApplyReport["commands"] = [];
  const run = (args: string[]) => {
    const result = runner.run("claude", args);
    commands.push({ command: ["claude", ...args].join(" "), ...result });
    return result.code === 0;
  };
  let written: string | null = null;
  try { written = fs.readFileSync(place, "utf8"); } catch { /* Then only the on or off setting is put back below. */ }
  // Before the first command: adding the marketplace alone can put right the record that called for these installs.
  for (const slug of slugs) forgetInstall(home, `${slug}@packdeck`, place);
  run(["plugin", "marketplace", "add", marketplace, "--scope", "user"]);
  for (const slug of slugs) {
    if (!stillPresent()) break;
    const id = `${slug}@packdeck`;
    const succeeded = run(["plugin", "install", slug, "--marketplace", marketplace, "--scope", "user", "-y"]);
    // Claude Code turns a plugin on as it installs it, and lays the whole file out anew. When that is all it changed, the
    // text this switch wrote goes back, since Undo refuses a settings file with any other bytes.
    const wanted = desired.get(id) === true;
    try {
      const text = fs.readFileSync(place, "utf8");
      const next = jsonBefore(text, ["enabledPlugins"], id) === String(wanted) ? text : setJsonKey(text, ["enabledPlugins"], id, wanted);
      commitWrite(place, place, written !== null && isDeepStrictEqual(JSON.parse(next), JSON.parse(written)) ? written : next, options, text, undefined, undefined, false);
    } catch (error) {
      notices.push(`Claude Code: ${id} may be ${wanted ? "off" : "on"}, though its profile is ${wanted ? "on" : "off"}, since Packdeck could not set it again after the install (${errorMessage(error)}); switch any skill or profile to write it anew`);
    }
    if (succeeded) rememberInstall(home, place, id);
  }
  return commands;
}

// A skill of that name in a folder Grok Build reads that Packdeck does not manage: Grok's switch is by name, so it would
// switch that one off too.
// Grok switches by skill name, so a skill another folder it reads holds under that name, by its folder or by the name in
// its SKILL.md, would go off with it.
// The folders are read now, not from the last scan, since a skill added since would go off with this one.
// Each Grok-read root is read once per call, however many library skills the call switches.
function unmanagedGrokSkills(home: string, homes: Homes): (name: string) => boolean {
  const roots = homes.skillRoots.filter((root) => readersOfRoot(root.id).includes("grok"));
  const names = new Set<string | undefined>();
  for (const root of roots) {
    const skills = discoverSkills(root.path, `installed:${root.id}`, "", true, undefined, { keepUnreadable: true, knownName: recordedName(home, root) });
    for (const skill of skills) names.add(skill.name).add(skill.folderName);
  }
  return (name) => names.has(name) || roots.some((root) => fs.existsSync(path.join(root.path, name)));
}

function routeSwitches(home: string, switches: SkillSwitch[], packs: PackRecord[], homes: Homes): {
  claude: { off: string[]; on: string[] };
  codex: Array<{ skillMd: string; enabled: boolean }>;
  antigravity: { off: string[]; on: string[] };
  grok: { off: string[]; on: string[]; held: string[]; library: string[] };
  pi: { off: string[]; on: string[] };
} {
  const heldGrok = new Set<string>();
  let unmanagedGrokSkill: ((name: string) => boolean) | undefined;
  const libraryGrok = new Set<string>();
  const grokStates = new Map<string, boolean>();
  const piStates = new Map<string, boolean>();
  const claudeStates = new Map<string, boolean>();
  const codexMap = new Map<string, boolean>();
  const agyStates = new Map<string, boolean>();

  const packsById = new Map(packs.map((pack) => [pack.id, pack]));
  // Codex and Pi switch a skill by its folder. One moved away goes back to the place it had, so its setting names that.
  let movedFrom: Map<string, string> | undefined;
  const folderOf = (record: SkillRecord) => {
    movedFrom ??= new Map(loadQuarantine(home).map((entry) => [`${entry.packId}\0${entry.relativePath}`, entry.originalPath]));
    return movedFrom.get(`${record.packId}\0${record.relativePath}`) ?? record.directory;
  };
  for (const sw of switches) {
    const pack = packsById.get(sw.packId);
    if (isSavedCopy(pack, sw.name)) continue;
    const allowed = configHarnessesForRoot(sw.packId).filter((id) => !homes.inactiveAgents?.includes(id));
    const library = !sw.packId.startsWith("installed:");
    const targets: HarnessId[] = sw.harness ? (allowed.includes(sw.harness) ? [sw.harness] : []) : allowed;
    const records = (pack?.skills ?? []).filter((item) => item.name === sw.name && (!sw.relativePath || item.relativePath === sw.relativePath));
    // A scan lists a folder only under the first path it meets, so a link that this same switch put back can leave a skill
    // switched on with it out of the list. The setting that keeps it off still names its own path.
    if (pack && !library && sw.enabled && sw.relativePath && !pack.skills.some((item) => item.relativePath === sw.relativePath)) {
      records.push({ packId: sw.packId, name: sw.name, author: pack.author, relativePath: sw.relativePath, directory: path.join(pack.source, sw.relativePath) });
    }

    if (targets.includes("claude")) {
      const prev = claudeStates.get(sw.name);
      claudeStates.set(sw.name, prev === undefined ? sw.enabled : prev && sw.enabled);
    }

    if (targets.includes("codex")) {
      for (const record of records) {
        const skillMd = path.join(folderOf(record), "SKILL.md");
        const prev = codexMap.get(skillMd);
        codexMap.set(skillMd, prev === undefined ? sw.enabled : prev && sw.enabled);
      }
    }

    if (targets.includes("grok") && library) libraryGrok.add(sw.name);
    if (targets.includes("grok") && library && !sw.enabled && (unmanagedGrokSkill ??= unmanagedGrokSkills(home, homes))(sw.name)) heldGrok.add(sw.name);
    else if (targets.includes("grok")) {
      const prev = grokStates.get(sw.name);
      grokStates.set(sw.name, prev === undefined ? sw.enabled : prev && sw.enabled);
    }

    if (targets.includes("pi")) {
      for (const record of records) {
        const folder = folderOf(record);
        const prev = piStates.get(folder);
        piStates.set(folder, prev === undefined ? sw.enabled : prev && sw.enabled);
      }
    }

    if (targets.includes("antigravity")) {
      for (const record of records) {
        const folder = record.folderName ?? path.basename(record.directory);
        const prev = agyStates.get(folder);
        agyStates.set(folder, prev === undefined ? sw.enabled : prev && sw.enabled);
      }
    }
  }

  return {
    claude: {
      off: [...claudeStates.entries()].filter(([, enabled]) => !enabled).map(([name]) => name),
      on: [...claudeStates.entries()].filter(([, enabled]) => enabled).map(([name]) => name),
    },
    codex: [...codexMap.entries()].map(([skillMd, enabled]) => ({ skillMd, enabled })),
    antigravity: {
      off: [...agyStates.entries()].filter(([, enabled]) => !enabled).map(([folder]) => folder),
      on: [...agyStates.entries()].filter(([, enabled]) => enabled).map(([folder]) => folder),
    },
    grok: {
      off: [...grokStates.entries()].filter(([, enabled]) => !enabled).map(([name]) => name),
      on: [...grokStates.entries()].filter(([, enabled]) => enabled).map(([name]) => name),
      held: [...heldGrok],
      library: [...libraryGrok],
    },
    pi: {
      off: [...piStates.entries()].filter(([, enabled]) => !enabled).map(([dir]) => dir),
      on: [...piStates.entries()].filter(([, enabled]) => enabled).map(([dir]) => dir),
    },
  };
}

// Tells whether Packdeck's record of the settings it wrote holds a skill's off for one agent, whose settings may be in a
// folder that cannot be opened. An installed skill is looked up by the place its agent reads it from: the list of skills
// names another once Packdeck has moved it, and none after a scan while its folder is closed.
export function writtenSkillOffs(home: string, homes: Homes, packs: PackRecord[]): (off: SkillSwitch) => boolean {
  const written = new Set(Object.values(loadState(home).files).flatMap((book) => book.entries.map((entry) => entry.pointer)));
  return ({ packId, name, relativePath, harness }) => {
    const pack = packs.find((item) => item.id === packId);
    if (isSavedCopy(pack, name)) return false;
    if (harness === "claude") return written.has(`json:skillOverrides/${name}`);
    if (harness === "grok") return written.has(`${GROK_SKILL_OFF}${name}`);
    const root = homes.skillRoots.find((item) => `installed:${item.id}` === packId);
    const folders = root && relativePath ? [path.join(root.path, relativePath)]
      : (pack?.skills ?? []).filter((skill) => skill.name === name && (!relativePath || skill.relativePath === relativePath)).map((skill) => skill.directory);
    return folders.some((folder) => written.has(
      harness === "codex" ? `skill:${path.join(folder, "SKILL.md")}`
        : harness === "pi" ? `jarrayu:skills/${encodeURIComponent(`-${folder}`)}`
        : `jarray:exclude/${path.basename(folder)}`));
  };
}

function restoreClaudeOverride(state: StateFile, file: string, text: string, name: string): string {
  const book = state.files[file];
  const pointer = `json:skillOverrides/${name}`;
  const entry = book?.entries.find((item) => item.pointer === pointer);
  let next = text;
  if (entry) {
    if (entry.before === '"off"') {
      return setJsonKey(next, ["skillOverrides"], name, undefined);
    }
    if (entry.before === "absent") {
      next = undoAbsentJson(next, ["skillOverrides"], name, entry.wrote);
    } else {
      next = setJsonKey(next, ["skillOverrides"], name, JSON.parse(entry.before) as unknown);
    }
    book!.entries = book!.entries.filter((item) => item !== entry);
    const parent = book!.entries.find((item) => item.pointer === "json:skillOverrides");
    if (parent?.before === "absent" && jsonAbsentCanDelete(next, [], "skillOverrides")) {
      next = setJsonKey(next, [], "skillOverrides", undefined);
      book!.entries = book!.entries.filter((item) => item !== parent);
    }
    return next;
  }
  if (jsonValue(next, ["skillOverrides"], name) === "off") {
    return rememberJsonKey(state, file, next, ["skillOverrides"], name, undefined);
  }
  return next;
}

function restoreCodexSkillConfig(state: StateFile, file: string, text: string, skillMd: string): string {
  const book = state.files[file];
  const pointer = `skill:${skillMd}`;
  const entry = book?.entries.find((item) => item.pointer === pointer);
  if (entry) {
    if (entry.before === "false") {
      return upsertSkillsConfig(text, skillMd, null);
    }
    const next = entry.before === "absent" ? upsertSkillsConfig(text, skillMd, null) : upsertSkillsConfig(text, skillMd, entry.before === "true");
    book!.entries = book!.entries.filter((item) => item !== entry);
    return next;
  }
  const current = skillsConfigValue(text, skillMd);
  if (current !== "absent") {
    remember(state, file, pointer, current);
    return upsertSkillsConfig(text, skillMd, null);
  }
  return text;
}

function undoAbsentJson(text: string, keyPath: string[], key: string, wrote?: string): string {
  if (wrote === undefined) {
    if (!jsonAbsentCanDelete(text, keyPath, key)) return text;
    return setJsonKey(text, keyPath, key, undefined);
  }
  const current = jsonValue(text, keyPath, key);
  if (current === undefined) return text;
  const expected = JSON.parse(wrote) as unknown;
  if (sameJson(current, expected)) return setJsonKey(text, keyPath, key, undefined);
  if (isRecord(current) && isRecord(expected)) {
    let next = text;
    for (const child of Object.keys(expected)) {
      if (sameJson(current[child], expected[child])) next = setJsonKey(next, [...keyPath, key], child, undefined);
    }
    if (jsonAbsentCanDelete(next, keyPath, key)) return setJsonKey(next, keyPath, key, undefined);
    return next;
  }
  return text;
}

function jsonValue(text: string, keyPath: string[], key: string): unknown {
  if (text.trim() === "") return undefined;
  let cursor: unknown = JSON.parse(text);
  for (const segment of keyPath) {
    if (!isRecord(cursor) || !(segment in cursor)) return undefined;
    cursor = cursor[segment];
  }
  if (!isRecord(cursor) || !(key in cursor)) return undefined;
  return cursor[key];
}

function jsonFileEmpty(text: string): boolean {
  try {
    const parsed = JSON.parse(text) as unknown;
    return isRecord(parsed) && Object.keys(parsed).length === 0;
  } catch {
    return false;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function sameJson(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

function jsonAbsentCanDelete(text: string, keyPath: string[], key: string): boolean {
  if (text.trim() === "") return true;
  try {
    let cursor: unknown = JSON.parse(text);
    for (const segment of keyPath) {
      if (!cursor || typeof cursor !== "object" || !(segment in (cursor as object))) return true;
      cursor = (cursor as Record<string, unknown>)[segment];
    }
    if (!cursor || typeof cursor !== "object" || !(key in (cursor as object))) return true;
    const value = (cursor as Record<string, unknown>)[key];
    if (Array.isArray(value)) return value.length === 0;
    if (value && typeof value === "object") return Object.keys(value).length === 0;
    return true;
  } catch {
    return false;
  }
}

function describe(profile: Profile, packs: PackRecord[]): string {
  return `Packdeck profile ${profile.name}: ${pluginSkills(profile, packs).map((skill) => skill.name).join(", ")}`;
}

function readIf(file: string): string {
  return fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
}

function editPlainLineList(text: string, add: string[], remove: string[]): string {
  const newline = text.includes("\r\n") ? "\r\n" : "\n";
  const removeSet = new Set(remove);
  let lines = text === "" ? [] : text.split(/\r?\n/);
  const hadTrailingNewline = text.endsWith("\n");
  if (hadTrailingNewline && lines[lines.length - 1] === "") lines.pop();
  if (removeSet.size > 0) {
    lines = lines.filter((line) => !removeSet.has(line.trim()));
  }
  const existing = new Set(lines.map((line) => line.trim()));
  for (const item of add) {
    if (!existing.has(item)) {
      lines.push(item);
      existing.add(item);
    }
  }
  if (lines.length === 0) return "";
  return lines.join(newline) + newline;
}

export function piExtensionMatches(entry: string, targetPath: string, piHome: string): boolean {
  const raw = entry.startsWith("-") ? entry.slice(1) : entry;
  const resolvedEntry = !path.isAbsolute(raw) && !raw.startsWith("~") ? path.resolve(piHome, raw) : raw;
  const entryNorm = normalizePath(resolvedEntry);
  if (entryNorm === normalizePath(targetPath)) return true;
  const extDir = path.join(piHome, "extensions");
  const parentDir = path.dirname(targetPath);
  if (normalizePath(parentDir) !== normalizePath(extDir) && insideRoot(parentDir, [extDir])) {
    if (entryNorm === normalizePath(parentDir)) return true;
  }
  return false;
}

// A hook its agent can switch off itself, by the name that agent gives it: a group of Antigravity's hooks.json, a line of
// Grok's disabled-hooks or the path of a Pi extension.
export interface NativeHook { agent: "antigravity" | "grok" | "pi"; name: string }

type NativeHookEdit = (state: StateFile, text: string, place: string, name: string, enabled: boolean, homes: Homes) => string;

// Each edit is journaled so packdeck restore puts back the exact original state.
const NATIVE_HOOKS: Record<NativeHook["agent"], { file: (homes: Homes) => string; edit: NativeHookEdit }> = {
  antigravity: {
    file: (homes) => path.join(homes.gemini, "hooks.json"),
    edit(state, text, place, groupName, enabled) {
      if (text.trim() === "") throw new PackdeckError(`Antigravity hooks.json does not contain hook group ${groupName}`);
      const parsed = JSON.parse(text) as unknown;
      if (!isRecord(parsed) || !isRecord(parsed[groupName])) {
        throw new PackdeckError(`Antigravity hooks.json does not contain hook group ${groupName}`);
      }
      const pointer = `jsonu:${encodeURIComponent(groupName)}/enabled`;
      const current = jsonBefore(text, [groupName], "enabled");
      if ((current !== "false") === enabled) return text;
      if (!enabled) {
        remember(state, place, pointer, current, "false");
        return setJsonKey(text, [groupName], "enabled", false);
      }
      const book = journal(state, place);
      const existing = book.entries.find((entry) => entry.pointer === pointer);
      if (existing && existing.before === "absent") {
        book.entries = book.entries.filter((entry) => entry !== existing);
        return setJsonKey(text, [groupName], "enabled", undefined);
      }
      remember(state, place, pointer, current, "true");
      return setJsonKey(text, [groupName], "enabled", true);
    },
  },
  grok: {
    file: (homes) => path.join(homes.grok, "disabled-hooks"),
    edit(state, text, place, grokHookName, enabled) {
      if (!grokHookName || /[\r\n]/.test(grokHookName)) throw new PackdeckError(`invalid Grok hook name: ${grokHookName}`);
      const present = text.split(/\r?\n/).some((line) => line.trim() === grokHookName);
      if (present !== enabled) return text;
      const pointer = `line:${encodeURIComponent(grokHookName)}`;
      const [before, after] = present ? ["present", "absent"] : ["absent", "present"];
      const book = journal(state, place);
      const existing = book.entries.find((entry) => entry.pointer === pointer);
      if (existing && existing.before === after) book.entries = book.entries.filter((entry) => entry !== existing);
      else remember(state, place, pointer, before, after);
      return editPlainLineList(text, enabled ? [] : [grokHookName], enabled ? [grokHookName] : []);
    },
  },
  pi: {
    file: (homes) => path.join(resolveHarnessHomes(homes).pi, "settings.json"),
    edit(state, text, place, extensionPath, enabled, homes) {
      if (text.trim() !== "") {
        const parsed = JSON.parse(text) as unknown;
        if (!isRecord(parsed)) throw new PackdeckError("Pi settings.json is not a JSON object");
        if (parsed.extensions !== undefined && !Array.isArray(parsed.extensions)) {
          throw new PackdeckError("Pi settings.json extensions field is not an array");
        }
      }
      // An extension is switched off as Pi's skills are, by an entry of its path after a "-".
      const piHome = resolveHarnessHomes(homes).pi;
      const spelled = jsonArray(text, [], "extensions").filter((entry) => entry.startsWith("-") && piExtensionMatches(entry, extensionPath, piHome));
      if ((spelled.length === 0) === enabled) return text;
      const own = `-${extensionPath}`;
      return rememberJsonArray(state, place, text, [], "extensions", enabled ? [] : [own], enabled ? [...new Set([own, ...spelled])] : [], true, true);
    },
  },
};

// Throws where switchNativeHooks would refuse this hook, and writes nothing.
export function checkNativeHook(home: string, options: ApplyOptions, { agent, name }: NativeHook, enabled: boolean): void {
  const { file, edit } = NATIVE_HOOKS[agent];
  assertGrokSettingsProtected(options, [file(options.homes)]);
  const place = draftSettings(options).edit(file(options.homes), (text, at) => edit(loadState(home), text, at, name, enabled, options.homes));
  assertPlainWritableSettingsTarget(place, fs.lstatSync(place, { throwIfNoEntry: false }));
}

// All of a file's hooks go in one write and all the files in one transaction, so a failure or a hand edit made meanwhile
// refuses them together and cannot leave some switched.
export function switchNativeHooks(
  home: string,
  options: ApplyOptions,
  hooks: NativeHook[],
  enabled: boolean,
  confirmWrite?: (agent: NativeHook["agent"]) => void,
): { changed: boolean; effects: string[] } {
  const agents = [...new Set(hooks.map(({ agent }) => agent))];
  assertGrokSettingsProtected(options, agents.map((agent) => NATIVE_HOOKS[agent].file(options.homes)));
  return settingsTransaction(home, options, (writeOptions) => {
    const state = loadState(home);
    const effects = new Set<string>();
    let any = false;
    for (const agent of agents) {
      const { file, edit } = NATIVE_HOOKS[agent];
      let changed = false;
      let removed = false;
      const place = editOwned(home, state, file(options.homes), writeOptions, (text, at) => {
        const next = hooks.filter((hook) => hook.agent === agent).reduce((so, { name }) => edit(state, so, at, name, enabled, options.homes), text);
        changed = next !== text;
        return next;
      }, undefined, undefined, (next, at) => {
        const book = state.files[bookKey(at)];
        removed = agent === "grok" && changed && enabled && Boolean(book?.created) && book!.entries.length === 0 && !next.trim();
        return removed;
      }, undefined, agent, confirmWrite ? () => {
        if (changed) confirmWrite(agent);
      } : undefined);
      if (removed) {
        delete state.files[bookKey(place)];
        saveState(home, state);
      }
      if (!changed) continue;
      any = true;
      for (const line of agent === "grok" ? [GROK_EFFECT] : settingsReloads(options.homes, [place])) effects.add(line);
    }
    return { changed: any, effects: [...effects] };
  });
}

export function checkGrokSubagentToggle(agentName: string, text?: string): void {
  if (!agentName || /[\r\n]/.test(agentName)) {
    throw new PackdeckError(`invalid Grok subagent name: ${agentName}`);
  }
  if (text && hasDottedTableConflict(text, ["subagents", "toggle"])) {
    throw new PackdeckError(`${GROK_NAME} config.toml defines [subagents.toggle] in a form Packdeck cannot safely edit; edit config.toml manually`, "REFUSED");
  }
}

// Native Grok Build subagent toggles: edits [subagents.toggle] in ~/.grok/config.toml, refusing dotted
// or inline-table conflicts and journaling every edit for packdeck restore. All of them go in one write, so a
// hand edit made meanwhile refuses them together and cannot leave some switched.
export function editGrokSubagentToggles(
  home: string,
  options: ApplyOptions,
  toggles: Array<{ name: string; enabled: boolean }>,
): { changed: boolean; effects: string[] } {
  for (const { name } of toggles) checkGrokSubagentToggle(name);
  const file = grokConfigFile(options);
  return settingsTransaction(home, options, (writeOptions) => {
    const state = loadState(home);
    let changed = false;
    const toggled = (text: string, resolved: string, agentName: string, enabled: boolean): string => {
      checkGrokSubagentToggle(agentName, text);
      const header = "[subagents.toggle]";
      const section = "subagents.toggle";
      const pointer = `toml-keyu:${header}/${encodeURIComponent(agentName)}`;
      const current = assignmentValue(text, header, agentName);
      const parsed = current === "absent" ? null : tomlScalarParts(current);
      const currentEnabled = parsed?.value !== "false";
      if (currentEnabled === enabled) return text;
      const book = journal(state, resolved);
      const existing = book.entries.find((entry) => entry.pointer === pointer);
      if (!enabled) {
        if (!tableExists(text, header)) remember(state, resolved, `toml-present:${header}`, "absent");
        const writtenValue = parsed ? `false${parsed.suffix}` : "false";
        remember(state, resolved, pointer, current, writtenValue);
        return current === "absent"
          ? upsertTable(text, header, { [agentName]: "false" })
          : replaceAssignmentValue(text, section, agentName, writtenValue);
      }
      if (existing && existing.before === "absent") {
        let next = removeAssignment(text, header, agentName);
        book.entries = book.entries.filter((entry) => entry !== existing);
        const tableEntry = book.entries.find((entry) => entry.pointer === `toml-present:${header}`);
        if (tableEntry?.before === "absent" && tableIsBare(next, header)) {
          next = upsertTable(next, header, null);
          book.entries = book.entries.filter((entry) => entry !== tableEntry);
        }
        return next;
      }
      if (!tableExists(text, header)) remember(state, resolved, `toml-present:${header}`, "absent");
      const writtenValue = parsed ? `true${parsed.suffix}` : "true";
      remember(state, resolved, pointer, current, writtenValue);
      return current === "absent"
        ? upsertTable(text, header, { [agentName]: "true" })
        : replaceAssignmentValue(text, section, agentName, writtenValue);
    };
    editOwned(home, state, file, writeOptions, (text, resolved) => {
      const next = toggles.reduce((so, { name, enabled }) => toggled(so, resolved, name, enabled), text);
      changed = next !== text;
      return next;
    }, undefined, undefined, undefined, undefined, "grok");
    return { changed, effects: changed ? [GROK_EFFECT] : [] };
  });
}
