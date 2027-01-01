import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { applyAfterMove, type ApplyOptions } from "./apply.ts";
import { AGENTS, PACKDECK_WRITES_FOR, RULES } from "./compatibility.ts";
import { commandPublications } from "./command-publication.ts";
import { closedFolderCliCode, couldNotOpen, folderEntries, leftOutItem } from "./closed-folders.ts";
import { codexCopy, type DedupeWarning } from "./dedupe.ts";
import { frontMatterText } from "./front-matter.ts";
import { agentName, HARNESSES, reloadLine } from "./harness-registry.ts";
import { buildInstalledInventory, codexPluginSkillFile, codexPluginSkillName } from "./harness-state.ts";
import type { LoadoutWarning } from "./loadout.ts";
import { entityAllowRoots, harnessesForRoot, insideRoot, installedCommandRoots, linkPlaces, packFilesRoot, pluginSlug, resolveInstalledCommandFile, safeReadPlainBytes, sameSpelling } from "./paths.ts";
import { COMMAND_SKILL_FILE_RE, COMMANDS_RECORD, gateFrontMatter, isSafeRelativeCommandPath, packParts, readCommandRecord, type Inventory } from "./plugin-parts.ts";
import { assertEntityRestoreRoute, quarantineEntity, restoreQuarantinedEntity } from "./quarantine.ts";
import { resolveLinks } from "./resolve-links.ts";
import type { DiscoverOptions } from "./skills.ts";
import { isWholePackMember, loadEntityQuarantine, loadPacks, packageRunnersAllowed, PackdeckError, PROFILES_FILE, readProfiles } from "./store.ts";
import type {
  ApplyReport,
  CommandSkillCollision,
  EntityQuarantineEntry,
  HarnessEntityState,
  HarnessId,
  Homes,
  PackRecord,
  Profile,
  SlashCommandRecord,
} from "./types.ts";

const MAX_COMMAND_BYTES = 1024 * 1024;

function sha256Buffer(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function harnessReloadLine(harness: HarnessId): string | null {
  const spec = HARNESSES.find((item) => item.id === harness);
  return spec ? reloadLine(spec) : null;
}

function safeRealPath(target: string): string | null {
  try {
    return resolveLinks(target);
  } catch {
    return null;
  }
}

export function libraryCommandId(packId: string, root: string, fileName: string): string {
  const cleanRoot = root.replaceAll("\\", "/") || ".";
  const cleanFile = fileName.replaceAll("\\", "/");
  return `library:${packId}:${cleanRoot}:${cleanFile}`;
}

const libraryCommandTargets = AGENTS.filter(({ id }) =>
  PACKDECK_WRITES_FOR[id].includes("commands") && RULES[id].commands.support === "loads",
);

export const LIBRARY_COMMAND_HARNESSES: readonly HarnessId[] = libraryCommandTargets.map(({ id }) => id);

function managedCommandQuarantine(home: string, roots: ReturnType<typeof installedCommandRoots>): EntityQuarantineEntry[] {
  return loadEntityQuarantine(home).filter((entry) => entry.entityKind === "command" && roots.some((spec) =>
    entry.rootId === spec.rootId && entry.packId === spec.packId && entry.id.startsWith(`${spec.rootId}:command:`) &&
    entry.relativePath.startsWith(`${spec.folderName}/`),
  ));
}

function extractDescription(text: string): string | undefined {
  const fm = frontMatterText(text, "description");
  if (fm && fm.trim()) return fm.trim();
  const clean = text.replace(/^\uFEFF/, "");
  const lines = clean.split(/\r?\n/);
  const end = lines[0]?.trim() === "---" ? lines.findIndex((line, index) => index > 0 && /^(?:---|\.\.\.)\s*$/.test(line)) : -1;
  const body = end > 0 ? lines.slice(end + 1) : lines;
  const first = body.map((line) => line.replace(/^#+\s*/, "").trim()).find(Boolean);
  return first ? first.slice(0, 180) : undefined;
}

function commandDisplayName(relUnderCommands: string): { name: string; slashName: string } {
  const noExt = relUnderCommands.replace(/\.md$/i, "").replaceAll("\\", "/");
  const segments = noExt.split("/").filter(Boolean);
  const name = segments.join("/");
  const slashName = `/${segments.join(":")}`;
  return { name, slashName };
}

function canonicalCollisionKeys(commandName: string): string[] {
  const lower = commandName.toLowerCase();
  const leaf = lower.split("/").at(-1) ?? lower;
  const flat = lower.replaceAll("/", "-");
  return [...new Set([lower, leaf, flat])];
}

function walkCommandFiles(dir: string, base: string, out: Array<{ full: string; rel: string; isSymlink: boolean; symlinkTarget?: string }>, unopened: DiscoverOptions["unopened"]): void {
  let dirStat: fs.Stats | undefined;
  try {
    dirStat = fs.lstatSync(dir, { throwIfNoEntry: false });
  } catch {
    return;
  }
  if (!dirStat || dirStat.isSymbolicLink() || !dirStat.isDirectory()) return;
  for (const entry of folderEntries(dir, unopened)) {
    const full = path.join(dir, entry.name);
    let stat: fs.Stats | undefined;
    try {
      stat = fs.lstatSync(full, { throwIfNoEntry: false });
    } catch {
      continue;
    }
    if (!stat) continue;
    if (stat.isSymbolicLink()) {
      let target: string | undefined;
      try {
        target = fs.readlinkSync(full);
      } catch {
        target = undefined;
      }
      if (entry.name.toLowerCase().endsWith(".md")) {
        out.push({ full, rel: path.relative(base, full).split(path.sep).join("/"), isSymlink: true, symlinkTarget: target });
      }
      continue;
    }
    if (stat.isDirectory()) {
      walkCommandFiles(full, base, out, unopened);
      continue;
    }
    if (stat.isFile() && entry.name.toLowerCase().endsWith(".md")) {
      out.push({ full, rel: path.relative(base, full).split(path.sep).join("/"), isSymlink: false });
    }
  }
}

// A link in another agent's command folder can be dangling only because this file is in quarantine.
export function commandReaders(homes: Homes) {
  const place = (file: string) => sameSpelling(linkPlaces(file).at(-1)!);
  const roots = installedCommandRoots(homes).map(({ harness, folder }) => {
    const files: Parameters<typeof walkCommandFiles>[2] = [];
    walkCommandFiles(folder, folder, files, undefined);
    const aliases = new Set(files.filter((entry) => entry.isSymlink).map((entry) => place(entry.full)));
    return { harness, folder: place(folder), aliases };
  });
  return (file: string) => {
    const target = place(file);
    return new Set(roots.filter(({ folder, aliases }) => insideRoot(target, [folder]) || aliases.has(target)).map(({ harness }) => harness));
  };
}

function collectSkillsForCollisions(homes: Homes, home: string): Array<{ name: string; packId: string; harnesses: HarnessId[] }> {
  const out: Array<{ name: string; packId: string; harnesses: HarnessId[] }> = [];
  const packs = loadPacks(home);
  const installedSkills = packs.filter((p) => p.id.startsWith("installed:")).flatMap((p) => p.skills);
  try {
    const installed = buildInstalledInventory(homes, home, installedSkills);
    for (const skill of installed) {
      out.push({ name: skill.name, packId: skill.packId, harnesses: skill.harnesses });
    }
  } catch {
    for (const skill of installedSkills) {
      const rootId = skill.rootId ?? skill.packId.slice("installed:".length);
      out.push({ name: skill.name, packId: skill.packId, harnesses: skill.harnesses ?? harnessesForRoot(rootId) });
    }
  }
  for (const pack of packs) {
    if (pack.id.startsWith("installed:")) continue;
    for (const skill of pack.skills) {
      out.push({ name: skill.name, packId: pack.id, harnesses: ["claude", "codex", "grok", "antigravity"] });
    }
  }
  return out;
}

type Delivery = { agent: HarnessId; name: string };

function assignDuplicateAndCollisionStatuses(commands: SlashCommandRecord[], deliveries: Map<string, Delivery[]>, homes: Homes, home: string): void {
  const byName = new Map<string, SlashCommandRecord[]>();
  // A profile can change an installed filename or flatten a command path into a skill name.
  // Count each delivered name, not the source row that supplies it.
  const key = ({ agent, name }: Delivery) => `${agent}\0${name.toLowerCase()}`;
  const counts = new Map<string, number>();
  for (const cmd of commands) {
    const name = cmd.name.toLowerCase();
    const list = byName.get(name) ?? [];
    list.push(cmd);
    byName.set(name, list);
    const copies = deliveries.get(cmd.id) ?? [];
    if (cmd.sourceKind === "installed" && !cmd.quarantined && cmd.sha256) {
      for (const agent of cmd.harnesses) copies.push({ agent, name: cmd.slashName });
    }
    deliveries.set(cmd.id, copies);
    for (const copy of copies) counts.set(key(copy), (counts.get(key(copy)) ?? 0) + 1);
  }
  for (const group of byName.values()) {
    const realPaths = group.map((item) => (item.sourceKind === "installed" && !item.isSymlink ? safeRealPath(item.sourceFile) : null));
    for (let i = 0; i < group.length; i++) {
      const current = group[i];
      const others = group.filter((_, idx) => idx !== i);
      const sameReal =
        realPaths[i] !== null &&
        others.some((other) => other.sourceKind === "installed" && !other.isSymlink && safeRealPath(other.sourceFile) === realPaths[i] && other.rootId !== current.rootId);
      const repeated = deliveries.get(current.id)!.filter((copy) => counts.get(key(copy))! > 1);
      const overlappingLive = [...new Set(repeated.map(({ agent }) => agent))].sort();
      const overlapping = [...new Set(others.flatMap((o) => o.harnesses.filter((h) => current.harnesses.includes(h))))];
      if (others.length && (sameReal || current.isSymlink)) {
        current.duplicateStatus = {
          status: "symlink-alias",
          harnesses: overlapping,
          detail: `Also reached through a symbolic link (${others.map((o) => o.relativePath).join(", ")})`,
        };
      } else if (overlappingLive.length > 0) {
        current.duplicateStatus = {
          status: "active-duplicate",
          harnesses: overlappingLive,
          detail: [...new Set(repeated.map((copy) => copy.name))].map((name) => {
            const agents = overlappingLive.filter((agent) => repeated.some((copy) => copy.name === name && copy.agent === agent));
            return `Duplicate ${name} on ${agents.map(agentName).join(", ")}.`;
          }).join(" "),
        };
      } else if (others.length) {
        current.duplicateStatus = {
          status: "shadowed",
          detail: `Same command name also appears in ${others.map((o) => `${o.packId} (${o.relativePath})`).join(", ")}`,
        };
      }
    }
  }

  const skills = collectSkillsForCollisions(homes, home);
  const skillsByKey = new Map<string, Array<{ name: string; packId: string; harnesses: HarnessId[] }>>();
  for (const skill of skills) {
    const k = skill.name.toLowerCase();
    const list = skillsByKey.get(k) ?? [];
    list.push(skill);
    skillsByKey.set(k, list);
  }
  for (const cmd of commands) {
    const keys = canonicalCollisionKeys(cmd.name);
    let collision: CommandSkillCollision | undefined;
    for (const key of keys) {
      const matchingSkills = skillsByKey.get(key);
      if (!matchingSkills?.length) continue;
      const sameHarnessSkill = matchingSkills.find((s) => s.harnesses.some((h) => cmd.harnesses.includes(h)));
      const picked = sameHarnessSkill ?? matchingSkills[0];
      const shared = picked.harnesses.filter((h) => cmd.harnesses.includes(h));
      collision = {
        skillName: picked.name,
        packId: picked.packId,
        harnesses: shared.length ? shared : picked.harnesses,
        detail: shared.length
          ? `Shares name "${picked.name}" with a skill in ${picked.packId} (${shared.join(", ")})`
          : `Shares name "${picked.name}" with skill ${picked.packId}/${picked.name}`,
      };
      break;
    }
    if (collision) cmd.skillCollision = collision;
  }
}

const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

interface EmittedCommandRecord {
  id: string;
  file: string;
  sha256: string;
  skillFile?: string;
  skillSha256?: string;
}

interface EmittedCommandsIndex {
  byProfile: Map<string, EmittedCommandRecord[]>;
  unavailable: Set<string>;
}

function hasCommandOutputDir(pluginDir: string): boolean {
  for (const sub of ["commands", "command-skills", "codex-skills", "antigravity-skills"]) {
    try {
      if (fs.lstatSync(path.join(pluginDir, sub), { throwIfNoEntry: false })) return true;
    } catch {
      return true;
    }
  }
  return false;
}

function buildEmittedCommandsIndex(home: string, profiles: Profile[]): EmittedCommandsIndex {
  const byProfile = new Map<string, EmittedCommandRecord[]>();
  const unavailable = new Set<string>();
  const generatedRoot = path.join(home, "generated");
  for (const p of profiles) {
    if (!p.on) continue;
    try {
      const pluginDir = path.join(generatedRoot, "marketplace", "plugins", pluginSlug(p.name));
      const recPath = path.join(pluginDir, COMMANDS_RECORD);
      const record = readCommandRecord(recPath, generatedRoot);
      if (record.status === "missing") {
        if (p.members.some((m) => m.kind === "command") || hasCommandOutputDir(pluginDir)) {
          unavailable.add(p.name);
        } else {
          byProfile.set(p.name, []);
        }
        continue;
      }
      if (record.status !== "ok") {
        unavailable.add(p.name);
        continue;
      }
      const valid: EmittedCommandRecord[] = [];
      let hadInvalidRow = false;
      for (const item of record.commands) {
        if (!item || typeof item !== "object") {
          hadInvalidRow = true;
          continue;
        }
        const rec = item as Partial<EmittedCommandRecord>;
        if (typeof rec.id !== "string" || !rec.id || !isSafeRelativeCommandPath(rec.file) || typeof rec.sha256 !== "string" || !SHA256_HEX_RE.test(rec.sha256)) {
          hadInvalidRow = true;
          continue;
        }
        const hasSkillFile = rec.skillFile !== undefined;
        const hasSkillSha = rec.skillSha256 !== undefined;
        const skillValid =
          (!hasSkillFile && !hasSkillSha) ||
          (isSafeRelativeCommandPath(rec.skillFile) && COMMAND_SKILL_FILE_RE.test(rec.skillFile) && typeof rec.skillSha256 === "string" && SHA256_HEX_RE.test(rec.skillSha256));
        if (!skillValid) {
          hadInvalidRow = true;
        }
        valid.push({
          id: rec.id,
          file: rec.file,
          sha256: rec.sha256,
          ...(skillValid && hasSkillFile && hasSkillSha ? { skillFile: rec.skillFile, skillSha256: rec.skillSha256 } : {}),
        });
      }
      if (hadInvalidRow) unavailable.add(p.name);
      byProfile.set(p.name, valid);
    } catch {
      unavailable.add(p.name);
    }
  }
  return { byProfile, unavailable };
}

export interface CodexCommandSkill {
  name: string;
  sourceLabel: string;
  // The SKILL.md path Codex lists for it.
  location: string;
  text: string;
}

// The skills Codex loads for the commands of the profiles that are on. Codex 0.180 lists two for most commands: the one
// Packdeck publishes, and source-command-<name>, which Codex makes from the same command file when it installs the plugin.
// Each file is read only when its skill is taken, so the texts of a long list are never all in memory.
export function* codexCommandSkills(homes: Homes, home: string, unread: LoadoutWarning[]): IterableIterator<CodexCommandSkill> {
  const read = (scope: LoadoutWarning["scope"], file: string, boundary: string, skill: Omit<CodexCommandSkill, "text">): CodexCommandSkill[] => {
    const bytes = safeReadPlainBytes(file, boundary, MAX_COMMAND_BYTES);
    if (bytes) return [{ ...skill, text: bytes.toString("utf8") }];
    unread.push({ path: file, scope, message: `Could not read SKILL.md, so ${skill.name} is not counted for Codex` });
    return [];
  };
  const { profiles: saved, error } = readProfiles(home);
  if (error) {
    const file = path.join(home, PROFILES_FILE);
    if (!unread.some((warning) => warning.path === file)) unread.push({ path: file, scope: "library", message: error });
    return;
  }
  const profiles = saved.filter((profile) => profile.on);
  const index = buildEmittedCommandsIndex(home, profiles);
  for (const { name: profileName } of profiles) {
    const slug = pluginSlug(profileName);
    const pluginDir = path.join(home, "generated", "marketplace", "plugins", slug);
    const record = path.join(pluginDir, COMMANDS_RECORD);
    // The index also doubts a profile that published no command at all, which has none of these.
    if (index.unavailable.has(profileName) && [record, path.join(pluginDir, "commands"), path.join(pluginDir, "command-skills")].some(mayExist)) {
      unread.push({ path: record, scope: "library", message: `Could not read which commands the profile ${profileName} published, so commands may be missing from Codex's total` });
    }
    for (const { skillFile } of index.byProfile.get(profileName) ?? []) {
      if (!skillFile || skillFile.startsWith("antigravity-skills/")) continue;
      const name = skillFile.split("/")[1];
      yield* read("library", path.join(pluginDir, skillFile), pluginDir, {
        name: codexPluginSkillName(profileName, name),
        sourceLabel: `profile:${profileName} (command)`,
        location: codexPluginSkillFile(homes, home, profileName, name, skillFile.split("/")[0]),
      });
    }
    const warnings: DedupeWarning[] = [];
    const copy = codexCopy(homes.codex, slug, warnings);
    // The message opens with the path, which whoever prints a warning puts before it. A closed copy may be named already,
    // for the hooks Codex loads from it.
    unread.push(...warnings.filter(({ path: at }) => !unread.some((warning) => warning.path === at))
      .map(({ path: at, message }) => ({ path: at, scope: "user" as const, message: message.replace(`${at} `, "") })));
    if (copy === undefined) continue;
    const made = path.join(copy, ".codex-plugin", "migrated-command-skills");
    const unopened = (folder: string, error: NodeJS.ErrnoException) => {
      unread.push({ path: folder, scope: "user", message: `Could not list the skills Codex made from commands: ${error.code ?? error.message}` });
    };
    for (const entry of folderEntries(made, unopened)) {
      if (!entry.isDirectory()) continue;
      const file = path.join(made, entry.name, "SKILL.md");
      yield* read("user", file, copy, { name: codexPluginSkillName(profileName, entry.name), sourceLabel: `profile:${profileName} (made by Codex from a command)`, location: file });
    }
  }
}

function mayExist(place: string): boolean {
  try {
    return fs.lstatSync(place, { throwIfNoEntry: false }) !== undefined;
  } catch {
    return true;
  }
}

function publicationUnknownNote(unavailableProfiles: string[]): string | undefined {
  return unavailableProfiles.length > 0
    ? `Publication status unverified for ${unavailableProfiles.join("; ")}. A copy may still be active.`
    : undefined;
}

function joinDetails(...parts: Array<string | undefined>): string | undefined {
  const kept = parts.filter((part): part is string => Boolean(part));
  return kept.length > 0 ? kept.join(" ") : undefined;
}

function libraryCommandStates(unavailableProfiles: string[]): HarnessEntityState[] {
  const detail = joinDetails("Manage through a profile", publicationUnknownNote(unavailableProfiles));
  return libraryCommandTargets.map(({ id }) => ({
    harness: id, status: "read-only", canToggle: false, mode: "read-only", detail,
  }));
}

// A re-created file shares the command ID with its backup, but the publication contains only the gated bytes.
type Conflict = { backup?: string; live?: string };
function conflictHashes(home: string, entry: EntityQuarantineEntry, live: Buffer | null): Conflict {
  const backup = safeReadPlainBytes(entry.quarantinePath, path.join(home, "disabled"), MAX_COMMAND_BYTES);
  const hash = (bytes: Buffer | null) => {
    const gated = bytes && gateFrontMatter(bytes);
    return gated ? sha256Buffer(gated.bytes) : undefined;
  };
  return { backup: backup && sha256Buffer(backup) === entry.sha256 ? hash(backup) : undefined, live: hash(live) };
}

function commandActivity(homes: Homes, home: string, profiles: Profile[], packs: PackRecord[]) {
  const deliveries = new Map<string, Delivery[]>();
  const read = commandPublications(homes, home, packs);
  const publications = profiles.filter((p) => p.on).map((profile) => {
    const active = new Map<string, Map<HarnessId, { hash: string; name: string }>>();
    const unverified = new Map<string | undefined, HarnessId[]>();
    read(profile, (agent, { id, commandHash, name }) => {
      let copies = active.get(id);
      if (!copies) active.set(id, copies = new Map());
      copies.set(agent, { hash: commandHash, name: commandDisplayName(name).slashName });
    }, (agent, id) => unverified.set(id, [...unverified.get(id) ?? [], agent]));
    return { profile, active, unverified };
  });
  const activity = (id: string, packId: string, recordId = id, conflict?: Conflict) => {
    const activeProfiles: string[] = [];
    const agents = new Set<HarnessId>();
    const unavailableProfiles: string[] = [];
    for (const { profile, active, unverified } of publications) {
      const uncertain = new Set(unverified.get(id));
      for (const [agent, { hash, name }] of active.get(id) ?? []) {
        if (conflict) {
          if (!hash || (hash !== conflict.backup && hash !== conflict.live)) {
            uncertain.add(agent);
            continue;
          }
          if ((recordId !== id) !== (hash === conflict.backup)) continue;
        }
        if (!activeProfiles.includes(profile.name)) activeProfiles.push(profile.name);
        agents.add(agent);
        deliveries.set(recordId, [...deliveries.get(recordId) ?? [], { agent, name }]);
      }
      if (profile.members.some((m) => isWholePackMember(m) ? m.packId === packId : m.kind === "command" && m.memberId === id)) {
        for (const agent of unverified.get(undefined) ?? []) uncertain.add(agent);
      }
      if (uncertain.size) unavailableProfiles.push(`${profile.name} (${[...uncertain].map(agentName).join(", ")})`);
    }
    return { activeProfiles, activeHarnesses: [...agents].sort(), unavailableProfiles };
  };
  return { activity, deliveries };
}

const QUARANTINE_CONFLICT_LIVE_DETAIL =
  "Conflict: a quarantined backup also exists for this command path; both files are kept until resolved";
const QUARANTINE_CONFLICT_BACKUP_DETAIL =
  "Conflict: a new command file was recreated at the original path; both files are kept until resolved";

type CommandDestinationState = { status: "absent" | "occupied" | "unverified"; reason?: string };

// No-follow occupancy check: separates absent, occupied (including dangling symlinks), and unsafe/unreadable routes.
// When a quarantine entry is provided, also runs the exact restore guard covering ancestors above the harness home.
function installedCommandDestinationState(homes: Homes, id: string, entry?: EntityQuarantineEntry): CommandDestinationState {
  const baseId = id.endsWith("#quarantined") ? id.slice(0, -"#quarantined".length) : id;
  const spec = installedCommandRoots(homes).find((s) => baseId.startsWith(`${s.rootId}:command:`));
  if (!spec) return { status: "unverified", reason: "command source root is unknown" };
  const relUnderCommands = baseId.slice(`${spec.rootId}:command:`.length);
  if (!relUnderCommands || relUnderCommands.includes("\0") || path.isAbsolute(relUnderCommands)) {
    return { status: "unverified", reason: "command path is invalid" };
  }
  const segments = relUnderCommands.split(/[\\/]/);
  if (segments.some((seg) => seg === "" || seg === "." || seg === "..")) {
    return { status: "unverified", reason: "command path contains invalid segments" };
  }
  try {
    const homeStat = fs.lstatSync(spec.relativeBase, { throwIfNoEntry: false });
    if (homeStat && (homeStat.isSymbolicLink() || !homeStat.isDirectory())) {
      return { status: "unverified", reason: "harness home is linked or not a plain folder" };
    }
    if (homeStat) {
      const rootStat = fs.lstatSync(spec.folder, { throwIfNoEntry: false });
      if (rootStat && (rootStat.isSymbolicLink() || !rootStat.isDirectory())) {
        return { status: "unverified", reason: "command folder is linked or not a plain folder" };
      }
      if (rootStat) {
        let current = spec.folder;
        let stoppedEarly = false;
        for (let i = 0; i < segments.length - 1; i++) {
          current = path.join(current, segments[i]);
          const dirStat = fs.lstatSync(current, { throwIfNoEntry: false });
          if (!dirStat) {
            stoppedEarly = true;
            break;
          }
          if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
            return { status: "unverified", reason: `parent folder ${segments[i]} is linked or not a plain folder` };
          }
        }
        if (!stoppedEarly) {
          const candidate = path.join(current, segments[segments.length - 1]);
          if (fs.lstatSync(candidate, { throwIfNoEntry: false }) !== undefined) {
            return { status: "occupied" };
          }
        }
      }
    }
    if (entry) {
      assertEntityRestoreRoute(entry, entityAllowRoots(homes));
      if (fs.lstatSync(entry.originalPath, { throwIfNoEntry: false }) !== undefined) {
        return { status: "occupied" };
      }
    }
    return { status: "absent" };
  } catch (err) {
    return { status: "unverified", reason: err instanceof Error ? err.message : String(err) };
  }
}

function commandQuarantineState(homes: Homes, home: string, id: string): CommandDestinationState | null {
  const baseId = id.endsWith("#quarantined") ? id.slice(0, -"#quarantined".length) : id;
  const entry = managedCommandQuarantine(home, installedCommandRoots(homes)).find((item) => item.id === baseId);
  if (!entry) return null;
  return installedCommandDestinationState(homes, baseId, entry);
}

// The command files in each agent's folder of commands. unopened hears of each such folder, or folder inside one, that
// Packdeck cannot look inside.
export function installedCommandFiles(homes: Homes, unopened?: DiscoverOptions["unopened"]) {
  return installedCommandRoots(homes).flatMap((spec) => {
    // Anchor safety checks at the harness home so a symlinked harness home itself is never walked.
    try {
      const homeStat = fs.lstatSync(spec.relativeBase, { throwIfNoEntry: false });
      if (!homeStat || homeStat.isSymbolicLink() || !homeStat.isDirectory()) return [];
    } catch {
      return [];
    }
    const found: Array<{ full: string; rel: string; isSymlink: boolean; symlinkTarget?: string }> = [];
    walkCommandFiles(spec.folder, spec.folder, found, unopened);
    return [{ spec, found }];
  });
}

export function scanCommands(homes: Homes, home: string, { unopened }: Pick<DiscoverOptions, "unopened"> = {}): SlashCommandRecord[] {
  const records: SlashCommandRecord[] = [];
  const roots = installedCommandRoots(homes);
  const quarantined = managedCommandQuarantine(home, roots);
  // The first of two with one id is the one a switch finds.
  const backups = new Map(quarantined.toReversed().map((entry) => [entry.id, entry]));
  const conflicts = new Map<string, Conflict>();
  const packs = loadPacks(home);
  const { activity, deliveries } = commandActivity(homes, home, readProfiles(home).profiles, packs);

  for (const { spec, found } of installedCommandFiles(homes, unopened)) {
    for (const file of found) {
      const { name, slashName } = commandDisplayName(file.rel);
      const id = `${spec.rootId}:command:${file.rel}`;
      const backup = backups.get(id);
      const relFromHome = path.relative(spec.relativeBase, file.full).split(path.sep).join("/");
      let bytes: Buffer | null = null;
      let description: string | undefined;
      let readError: string | undefined;
      if (!file.isSymlink) {
        bytes = safeReadPlainBytes(file.full, spec.relativeBase, MAX_COMMAND_BYTES);
        if (bytes) description = extractDescription(bytes.toString("utf8"));
        else readError = "Command file is unreadable, linked, or too large; metadata only";
      }
      if (backup) conflicts.set(id, conflictHashes(home, backup, bytes));
      const emitted = activity(id, spec.packId, id, conflicts.get(id));
      const activeInProfiles = emitted.activeProfiles;
      const pubUnknownNote = publicationUnknownNote(emitted.unavailableProfiles);
      const primaryDetail = file.isSymlink
        ? "Symbolic link metadata only; Packdeck does not read its target"
        : backup
          ? QUARANTINE_CONFLICT_LIVE_DETAIL
          : readError;
      const detail = joinDetails(primaryDetail, pubUnknownNote);
      const states: HarnessEntityState[] = [
        {
          harness: spec.harness,
          status: "on",
          canToggle: !file.isSymlink && !backup,
          mode: file.isSymlink ? "read-only" : "quarantine",
          ...(detail ? { detail } : {}),
        },
      ];
      records.push({
        id,
        name,
        slashName,
        ...(description ? { description } : {}),
        storage: "standalone-md",
        sourceKind: "installed",
        rootId: spec.rootId,
        packId: spec.packId,
        relativePath: relFromHome,
        sourceFile: file.full,
        ...(file.isSymlink ? { isSymlink: true, symlinkTarget: file.symlinkTarget } : {}),
        ...(activeInProfiles.length > 0 ? { activeInProfiles, activeHarnesses: emitted.activeHarnesses } : {}),
        harnesses: [spec.harness],
        states,
        quarantined: false,
        sha256: bytes ? sha256Buffer(bytes) : "",
        duplicateStatus: { status: "unique" },
      });
    }
  }

  for (const entry of quarantined) {
    const spec = roots.find((s) => s.rootId === entry.rootId);
    if (!spec) continue;
    const subRel = entry.relativePath.replace(/^(?:commands|prompts)\//, "");
    const { name, slashName } = commandDisplayName(subRel);
    const harnesses = [spec.harness];
    const destState = installedCommandDestinationState(homes, entry.id, entry);
    const hasLiveConflict = conflicts.has(entry.id) || destState.status === "occupied";
    const isRouteUnverified = !hasLiveConflict && destState.status === "unverified";
    const recordId = hasLiveConflict ? `${entry.id}#quarantined` : entry.id;
    const emitted = activity(entry.id, entry.packId, recordId, conflicts.get(entry.id));
    const activeInProfiles = emitted.activeProfiles;
    const pubUnknownNote = publicationUnknownNote(emitted.unavailableProfiles);
    const primaryDetail = hasLiveConflict
      ? QUARANTINE_CONFLICT_BACKUP_DETAIL
      : isRouteUnverified
        ? `Cannot verify restore route: ${destState.reason ?? "ancestor is linked or unreadable"}`
        : activeInProfiles.length > 0
          ? `Standalone file quarantined; generated copy remains active in profile(s): ${activeInProfiles.join(", ")}`
          : undefined;
    const backupDetail = joinDetails(primaryDetail, pubUnknownNote)
      ?? "Moved to Packdeck quarantine; toggle on or run Restore to put back exact bytes";
    records.push({
      id: recordId,
      name,
      slashName,
      ...(entry.metadata?.description ? { description: entry.metadata.description } : {}),
      storage: "standalone-md",
      sourceKind: "installed",
      rootId: entry.rootId,
      packId: entry.packId,
      relativePath: entry.relativePath,
      sourceFile: entry.originalPath,
      ...(entry.isSymlink ? { isSymlink: true, symlinkTarget: entry.symlinkTarget } : {}),
      ...(activeInProfiles.length > 0 ? { activeInProfiles, activeHarnesses: emitted.activeHarnesses } : {}),
      harnesses,
      states: harnesses.map((harness) => ({
        harness,
        status: "quarantined",
        canToggle: !hasLiveConflict && !isRouteUnverified,
        mode: "quarantine",
        detail: backupDetail,
      })),
      quarantined: true,
      sha256: entry.sha256,
      duplicateStatus: { status: "unique" },
    });
  }

  const allowPackageRunners = packageRunnersAllowed(home);
  const inventory: Inventory = new Map();
  for (const pack of packs) {
    const filesRoot = packFilesRoot(home, pack.id);
    for (const parts of packParts(filesRoot, pack, inventory, { allowPackageRunners })) {
      const root = path.relative(filesRoot, parts.root).split(path.sep).join("/") || ".";
      for (const cmd of parts.commands) {
        const { name, slashName } = commandDisplayName(cmd.name);
        const description = extractDescription(cmd.bytes.toString("utf8"));
        const id = libraryCommandId(pack.id, root, cmd.file);
        const emitted = activity(id, pack.id);
        const activeInProfiles = emitted.activeProfiles;
        records.push({
          id,
          name,
          slashName,
          ...(description ? { description } : {}),
          storage: "library-part",
          sourceKind: "library",
          rootId: root,
          packId: pack.id,
          relativePath: cmd.file,
          sourceFile: path.join(parts.root, cmd.file),
          harnesses: libraryCommandTargets.map(({ id }) => id),
          states: libraryCommandStates(emitted.unavailableProfiles),
          quarantined: false,
          sha256: sha256Buffer(cmd.bytes),
          duplicateStatus: { status: "unique" },
          loadedBy: libraryCommandTargets.map(({ label }) => label),
          ...(activeInProfiles.length > 0 ? { activeInProfiles, activeHarnesses: emitted.activeHarnesses } : {}),
          ...(cmd.written === null ? { notWritten: "its front matter is in a form Packdeck does not read" } : {}),
          ...(cmd.unreadable.length > 0 ? { leftOut: cmd.unreadable } : {}),
        });
      }
    }
  }

  records.sort((a, b) => a.name.localeCompare(b.name) || a.sourceKind.localeCompare(b.sourceKind) || a.id.localeCompare(b.id));
  assignDuplicateAndCollisionStatuses(records, deliveries, homes, home);
  return records;
}

export interface CommandToggleResult {
  command: SlashCommandRecord;
  changed: boolean;
  effects: string[];
  // The agents' own commands that writing the saved profiles ran.
  commands: ApplyReport["commands"];
}

type CommandSwitch = Omit<CommandToggleResult, "commands">;

export interface CommandSourceRead {
  command: SlashCommandRecord;
  content: string;
}

export function toggleCommand(
  home: string,
  options: ApplyOptions,
  id: string,
  enabled: boolean,
): CommandToggleResult {
  const { results: [result], effects, commands } = withProfiles(home, options, [switchCommand(home, options, id, enabled)]);
  return { ...result, effects, commands };
}

// Publishes the saved profiles again once after these switches when one of them holds a command that moved, then reads each
// command back as that left it. Nothing else a profile publishes depends on where a command's file is.
function withProfiles(home: string, options: ApplyOptions, switched: CommandSwitch[]): { results: CommandSwitch[]; effects: string[]; commands: ApplyReport["commands"] } {
  const moved = new Set(switched.filter((item) => item.changed).map((item) => item.command.id));
  if (moved.size === 0) return { results: switched, effects: [], commands: [] };
  const { report, unwritten } = applyAfterMove(home, options, undefined, (profile) => profile.members.some((member) => member.kind === "command" && moved.has(member.memberId!)));
  const now = new Map(scanCommands(options.homes, home).map((command) => [command.id, command]));
  const results = switched.map((item) => {
    const command = now.get(item.command.id) ?? item.command;
    const kept = item.changed && command.quarantined ? command.activeInProfiles ?? [] : [];
    return { ...item, command, effects: [...item.effects, ...(kept.length > 0 ? [`Standalone file quarantined; generated copy remains active in profile(s): ${kept.join(", ")}`] : [])] };
  });
  const effects = [...new Set([...results.flatMap((item) => item.effects), ...(report?.effects ?? []), ...(unwritten ? [unwritten] : [])])];
  return { results, effects, commands: report?.commands ?? [] };
}

function switchCommand(
  home: string,
  options: ApplyOptions,
  id: string,
  enabled: boolean,
): CommandSwitch {
  const qState = commandQuarantineState(options.homes, home, id);
  const closed = leftOutItem(options.homes, id);
  if (closed) throw new PackdeckError(`${couldNotOpen(closed)}, so it cannot switch the slash commands in it`, closedFolderCliCode(closed));
  if (id.endsWith("#quarantined") || qState?.status === "occupied" || (enabled && qState?.status === "unverified")) {
    const baseId = id.endsWith("#quarantined") ? id.slice(0, -"#quarantined".length) : id;
    const baseState = commandQuarantineState(options.homes, home, baseId);
    if (baseState?.status === "occupied") {
      throw new PackdeckError(
        `cannot toggle command ${id}: ${id.endsWith("#quarantined") ? QUARANTINE_CONFLICT_BACKUP_DETAIL : QUARANTINE_CONFLICT_LIVE_DETAIL}`,
        "CONFLICT",
      );
    }
    if (enabled && baseState?.status === "unverified") {
      throw new PackdeckError(
        `cannot restore command ${id}: cannot verify restore route (${baseState.reason ?? "ancestor is linked or unreadable"})`,
        "REFUSED",
      );
    }
  }
  const target = scanCommands(options.homes, home).find((item) => item.id === id);
  if (!target) throw new PackdeckError(`no slash command found: ${id}`, "NOT_FOUND");
  if (target.sourceKind !== "installed") {
    throw new PackdeckError(`library command ${target.slashName} is managed through profiles, not direct toggling`, "REFUSED");
  }
  if (target.isSymlink && !target.quarantined) {
    throw new PackdeckError(`cannot toggle linked command ${target.slashName}: Packdeck leaves symbolic links untouched`, "REFUSED");
  }

  const allowRoots = [...new Set([...options.allowRoots, ...entityAllowRoots(options.homes)])];
  if (!enabled) {
    if (target.quarantined) return { command: target, changed: false, effects: [] };
    if (loadEntityQuarantine(home).some((item) => item.entityKind === "command" && item.id === target.id)) {
      throw new PackdeckError(`cannot disable ${target.slashName}: a quarantined backup already exists at that path; restore or remove the conflict first`, "CONFLICT");
    }
    quarantineEntity(
      home,
      {
        entityKind: "command",
        harness: target.harnesses[0],
        harnesses: target.harnesses,
        id: target.id,
        rootId: target.rootId,
        packId: target.packId,
        relativePath: target.relativePath,
        name: target.name,
        targetPath: target.sourceFile,
        metadata: {
          ...(target.description ? { description: target.description } : {}),
        },
      },
      allowRoots,
    );
  } else {
    if (!target.quarantined) return { command: target, changed: false, effects: [] };
    const entry = loadEntityQuarantine(home).find((item) => item.entityKind === "command" && item.id === target.id);
    if (!entry) throw new PackdeckError(`no quarantined command record found for ${target.id}`, "NOT_FOUND");
    restoreQuarantinedEntity(home, entry, allowRoots);
  }

  const reload = target.harnesses.map(harnessReloadLine).filter((line): line is string => Boolean(line));
  return { command: target, changed: true, effects: [...new Set(reload)] };
}

export function toggleCommandsMany(
  home: string,
  options: ApplyOptions,
  items: Array<{ id: string; enabled: boolean }>,
): { results: CommandSwitch[]; effects: string[]; errors: Array<{ id: string; error: string }>; commands: ApplyReport["commands"] } {
  const switched: CommandSwitch[] = [];
  const errors: Array<{ id: string; error: string }> = [];
  for (const item of items) {
    try {
      switched.push(switchCommand(home, options, item.id, item.enabled));
    } catch (error) {
      errors.push({ id: item.id, error: error instanceof Error ? error.message : String(error) });
    }
  }
  return { ...withProfiles(home, options, switched), errors };
}

export function readCommandSource(homes: Homes, home: string, id: string): CommandSourceRead {
  // The inventory owns publication and duplicate status. A lookup by id alone cannot tell if another
  // installed file or pack gives the same command to one of these agents.
  const command = scanCommands(homes, home).find((item) => item.id === id);
  const spec = installedCommandRoots(homes).find((s) => id.startsWith(`${s.rootId}:command:`));
  let bytes: Buffer | null = null;
  if (command?.sourceKind === "library") {
    bytes = safeReadPlainBytes(command.sourceFile, packFilesRoot(home, command.packId), MAX_COMMAND_BYTES);
  } else if (spec && command?.quarantined) {
    const original = id.replace(/#quarantined$/, "");
    const entry = managedCommandQuarantine(home, [spec]).find((item) => item.id === original);
    if (entry) bytes = safeReadPlainBytes(entry.quarantinePath, path.join(home, "disabled"), MAX_COMMAND_BYTES);
  } else if (spec && !id.endsWith("#quarantined")) {
    const relative = `${spec.folderName}/${id.slice(`${spec.rootId}:command:`.length)}`;
    const resolved = resolveInstalledCommandFile(homes, spec.packId, relative, entityAllowRoots(homes));
    if (!resolved) {
      if (commandQuarantineState(homes, home, id)?.status === "occupied") {
        throw new PackdeckError(`command ${id}: ${QUARANTINE_CONFLICT_LIVE_DETAIL} (recreated path is linked or not a plain markdown file)`, "CONFLICT");
      }
      throw new PackdeckError(`command ${id} is outside allowed command folders, linked, or not a plain markdown file`, "REFUSED");
    }
    bytes = safeReadPlainBytes(resolved.file, spec.relativeBase, MAX_COMMAND_BYTES);
  }
  if (!command) throw new PackdeckError(`no slash command found: ${id}`, "NOT_FOUND");
  if (!bytes) throw new PackdeckError(`command ${id} is missing, linked, or too large to preview`, "REFUSED");
  if (sha256Buffer(bytes) !== command.sha256) throw new PackdeckError(`command ${id} changed while it was being read`, "CONFLICT");
  return { command, content: bytes.toString("utf8") };
}
