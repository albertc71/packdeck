import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { approvedNow, loadApprovals } from "./approvals.ts";
import { libraryCommandId } from "./commands.ts";
import { isMarketplaceEntryName, parseLink, type LinkSource } from "./link-source.ts";
import { packFilesRoot, pluginSlug } from "./paths.ts";
import { canonical, couldNotRead, lostWith, namedFilesDigests, onePerPlace, packParts, readUnderAnyManifest, unreadConfigHides, unreadFor, unreadManifestAdds, unreadMayBe, unreadMayHold, unsearchedFolders, unsearchedHides, within, type ExecPart, type PartKind, type PluginParts, type TextPart, type UnreadConfig, type UnreadPart, type UnreadSettings } from "./plugin-parts.ts";
import { frontmatter } from "./skills.ts";
import {
  PackdeckError,
  assertUniqueNames,
  availableMembers,
  missingHeldNames,
  loadHeldNames,
  tagWholeFolderSkills,
  wholeFolderUnopenedMap,
  type HeldNames,
  type NamedSkill,
  type WholeFolderCache,
  type WholeFolderRoots,
  loadPacks,
  loadProfiles,
  loadTags,
  normalizeTags,
  packageRunnersAllowed,
  saveProfiles,
  saveTags,
  withoutGoneSkills,
} from "./store.ts";
import type { Homes, PackRecord, Profile, ProfileMember, ProfileMemberKind, SkillRecord } from "./types.ts";

export const PORTABLE_PROFILE_FORMAT = "packdeck-profiles";
export const PORTABLE_PROFILE_VERSION = 1;

export interface PortableSkillSummary {
  name: string;
  relativePath?: string;
}

export interface PortablePartSummary {
  id: string;
  kind: "hook" | "server";
  root: string;
  config: string;
  key: string;
  label: string;
  // null when the exporting computer could not read the pack files the part names; unreadable then says which.
  hash: string | null;
  unreadable?: string;
  refused: boolean;
  // A hook or server declared in the front matter of a slash command, subagent or skill file rather than in a config
  // file of its own; such a server never takes a name another pack's server has.
  embedded?: true;
}

export type PortableUnreadKind = "hook" | "server";

export interface PortableUnreadConfig {
  place: string;
  is: "config" | "manifest" | "folder";
  kinds: PortableUnreadKind[];
  reason: string;
}

export interface PortablePackSource {
  id: string;
  source: string | null;
  sourceKind: "github" | "git" | "local";
  sourceSubpath?: string;
  commit: string | null;
  branch: string | null;
  defaultBranch: string | null;
  author: string;
  version?: string;
  libraryOnly?: boolean;
  skills: PortableSkillSummary[];
  parts: PortablePartSummary[];
  // The folders, relative to the pack's files, the exporting computer could not list while looking for plugins and
  // their commands and subagents: a plugin or part in one of them is not among parts.
  unsearched?: string[];
  // The manifests, configs and closed folders, relative to the pack's files, the exporting computer could not read or
  // use while reading hooks and tool servers: parts that need one of them are not among parts.
  unread?: PortableUnreadConfig[];
}

export interface PortableProfileMember {
  packId: string;
  kind: ProfileMemberKind;
  skillName?: string;
  relativePath?: string;
  memberId?: string;
  memberName?: string;
}

export interface PortableProfile {
  name: string;
  members: PortableProfileMember[];
}

export interface PortableProfileOmitted {
  installedPackCount: number;
  installedMembers: number;
  localPackSources: string[];
  localTagKeys: number;
  localTagValues: number;
}

export interface PortableProfileBundle {
  format: typeof PORTABLE_PROFILE_FORMAT;
  version: typeof PORTABLE_PROFILE_VERSION;
  packs: PortablePackSource[];
  profiles: PortableProfile[];
  tags: Record<string, string[]>;
  excluded: {
    approvals: true;
    pluginHistory: true;
    state: true;
    codeViews: true;
    localPaths: true;
    accounts: true;
  };
  omitted?: PortableProfileOmitted;
}

export interface ExportProfilesOptions {
  profiles?: string[];
  homes?: Partial<Homes>;
  accountsHome?: string;
}

export interface ExportProfilesResult {
  bundle: PortableProfileBundle;
  json: string;
  digest: string;
  // Notices of what the export may leave out and why, for the person exporting; the bundle carries only pack-relative unsearched folders and unread settings entries, never these messages.
  warnings: string[];
}

export type ImportMode = "merge" | "replace";

export interface MissingPackPreview {
  id: string;
  source: string | null;
  sourceKind: "github" | "git" | "local";
  commit: string | null;
  branch: string | null;
  author: string;
  referencedByProfiles: string[];
  reason: "not-installed" | "local-source-omitted";
}

export interface CommitDiffPreview {
  id: string;
  exportedCommit: string | null;
  localCommit: string | null;
  exportedBranch: string | null;
  localBranch: string | null;
}

export interface SkillDiffPreview {
  packId: string;
  missingLocally: string[];
  extraLocally: string[];
}

export interface PartHashDiff {
  id: string;
  kind: "hook" | "server";
  label: string;
  config: string;
  exportedHash: string;
  localHash: string;
}

export interface PartNotCompared {
  id: string;
  kind: "hook" | "server";
  label: string;
  config: string;
  reason: string;
}

export interface PartDiffPreview {
  packId: string;
  missingLocally: string[];
  extraLocally: string[];
  changedHash: PartHashDiff[];
  notCompared: PartNotCompared[];
}

export type ExecutablePartLocalStatus =
  | "pack-missing"
  | "not-searched"
  | "not-read"
  | "needs-yes"
  | "changed"
  | "refused"
  | "already-approved-locally";

export interface ExecutablePartPreview {
  id: string;
  packId: string;
  kind: "hook" | "server";
  label: string;
  config: string;
  key: string;
  exportedHash: string | null;
  localHash: string | null;
  localStatus: ExecutablePartLocalStatus;
  refusedReason: string | null;
  requiresFreshApproval: boolean;
}

export interface ProfileImportEntryPreview {
  name: string;
  action: "create" | "update" | "unchanged";
  existingOn: boolean;
  blockReason?: "active" | "plugin-id" | "clash";
  blockDetail?: string;
  membersAdded: number;
  membersRemoved: number;
  missingPackRefs: string[];
  missingSkillRefs: string[];
  // Hooks, subagents, MCP servers and slash commands the profile names that this computer's copy of their pack does not
  // hold, so turning the profile on here brings nothing for them; the profile keeps them as the bundle chose them.
  missingPartRefs: string[];
  // Those this computer did not find but could not rule out, because it could not list a folder of the pack that may
  // hold them; incompleteSearches or unreadFiles names the folder.
  uncheckedPartRefs: string[];
  // Those this computer did not find but could not rule out, because it could not read or use a file or folder of the
  // pack that may be them, hold them or declare them, a link included; unreadFiles names it.
  unreadPartRefs: string[];
}

// Two or more packs of one profile that each bring a slash command, subagent or MCP server by the same name. Turning the
// profile on keeps the part of the pack it reads first, and an exported profile does not carry the order its packs had,
// so the person importing picks the pack that goes first.
export interface PackChoice {
  // The same for one profile, one set of packs, the names they share and which of those packs wait, so Apply takes a
  // pick only for the choice the preview showed.
  id: string;
  profile: string;
  // In the order the profile reads them without a pick.
  packs: string[];
  // What the packs bring by the same name, such as "slash command review" or "MCP server issues".
  names: string[];
  // The packs whose part for some of these names cannot load on this computer yet: an MCP server waits for a yes here,
  // and a pack this computer lacks waits to be added. A pick still puts such a pack first. Until its server has a yes,
  // the next pack whose part loads keeps the name; a profile naming a pack this computer lacks cannot be turned on.
  waiting: Array<{ pack: string; names: string[]; until: "yes" | "pack" }>;
}

export interface ProfileImportPreview {
  format: typeof PORTABLE_PROFILE_FORMAT;
  version: typeof PORTABLE_PROFILE_VERSION;
  mode: ImportMode;
  digest: string;
  missingPacks: MissingPackPreview[];
  commitDifferences: CommitDiffPreview[];
  skillDifferences: SkillDiffPreview[];
  partDifferences: PartDiffPreview[];
  executablePartsNeedingApproval: ExecutablePartPreview[];
  profiles: ProfileImportEntryPreview[];
  tags: {
    keysToAdd: number;
    keysToUpdate: number;
    tagCount: number;
  };
  blockedProfiles: string[];
  // Apply needs one of its packs picked for each.
  packChoices: PackChoice[];
  // A pack either computer could not search whole for plugins, one notice each, which Apply repeats in its effects.
  incompleteSearches: string[];
  // A settings file, manifest or front matter file either computer could not read or use while reading a pack's parts,
  // and each file or linked folder here that may be or hold a picked slash command or subagent, one notice each, which
  // Apply repeats in its effects.
  unreadFiles: string[];
  warnings: string[];
  canApply: boolean;
  excluded: PortableProfileBundle["excluded"];
}

export interface ImportProfilesResult {
  applied: boolean;
  mode: ImportMode;
  digest: string;
  createdProfiles: string[];
  updatedProfiles: string[];
  unchangedProfiles: string[];
  updatedTagKeys: number;
  preview: ProfileImportPreview;
  effects: string[];
}

const ALLOWED_TOP_KEYS = new Set(["format", "version", "packs", "profiles", "tags", "excluded", "omitted"]);
const ALLOWED_PACK_KEYS = new Set(["id", "source", "sourceKind", "sourceSubpath", "commit", "branch", "defaultBranch", "author", "version", "libraryOnly", "skills", "parts", "unsearched", "unread"]);
const ALLOWED_SKILL_KEYS = new Set(["name", "relativePath"]);
const ALLOWED_PART_KEYS = new Set(["id", "kind", "root", "config", "key", "label", "hash", "unreadable", "refused", "embedded"]);
const ALLOWED_UNREAD_KEYS = new Set(["place", "is", "kinds", "reason"]);
const ALLOWED_PROFILE_KEYS = new Set(["name", "members"]);
const ALLOWED_MEMBER_KEYS = new Set(["packId", "kind", "skillName", "relativePath", "memberId", "memberName"]);
const ALLOWED_OMITTED_KEYS = new Set(["installedPackCount", "installedMembers", "localPackSources", "localTagKeys", "localTagValues"]);

const FORBIDDEN_TOP_KEY_HINT = /approvals|history|state|code[-_]?views|accounts?|credentials?|tokens?|secrets?|switches|quarantine|settings/i;
const SENSITIVE_MARKER_RE = /(?:^|[\\/._:-])(?:approvals\.json|plugin-history\.json|state\.json|\.code-views|accounts\.json|credentials\.json)(?:$|[\\/._:-])/i;
const SHA256_RE = /^[0-9a-f]{64}$/;
const SHA_OR_NULL_RE = /^[0-9a-f]{7,64}$/i;

// Locale-independent code-unit sort so serialized exports are identical across OSes and locales.
export function compareText(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function normalizePathForMatch(raw: string): string {
  return raw.replace(/\\/g, "/").replace(/\/+$/, "");
}

function collectMachinePaths(home: string, homes?: Partial<Homes>, accountsHome?: string): string[] {
  const candidates = new Set<string>();
  const add = (value: string | undefined) => {
    if (!value || typeof value !== "string") return;
    const trimmed = value.trim();
    if (trimmed.length < 2) return;
    const normalized = normalizePathForMatch(trimmed);
    if (normalized.length >= 2) candidates.add(normalized);
    const resolved = normalizePathForMatch(path.resolve(trimmed));
    if (resolved.length >= 2) candidates.add(resolved);
  };
  add(home);
  add(os.homedir());
  add(accountsHome);
  if (homes) {
    add(homes.userHome);
    add(homes.packdeck);
    add(homes.claude);
    add(homes.codex);
    add(homes.gemini);
    add(homes.grok);
    add(homes.grokSystem);
    add(homes.pi);
    add(homes.copilot);
    add(homes.kimi);
    add(homes.kimiCode);
    add(homes.opencode);
    add(homes.cursor);
    add(homes.agents);
    for (const root of homes.skillRoots ?? []) add(root.path);
  }
  return [...candidates];
}

function containsMachinePath(value: string, machinePaths: readonly string[]): boolean {
  const normalized = normalizePathForMatch(value);
  const lower = normalized.toLowerCase();
  for (const machinePath of machinePaths) {
    const mpLower = machinePath.toLowerCase();
    if (lower === mpLower) return true;
    if (lower.includes(`${mpLower}/`)) return true;
    // Require a minimum length so short paths do not match inside unrelated words.
    if (mpLower.length >= 6 && lower.includes(mpLower)) return true;
  }
  return false;
}

export function isLocalMachinePath(value: string, machinePaths: readonly string[] = []): boolean {
  const trimmed = value.trim();
  if (!trimmed) return false;
  if (/^file:/i.test(trimmed)) return true;
  if (/^~(?:[\\/]|$)/.test(trimmed)) return true;
  if (/^[a-zA-Z]:[\\/]/.test(trimmed)) return true;
  if (/^\\\\[^\\]/.test(trimmed)) return true;
  if (trimmed.startsWith("/")) return true;
  if (/(?:^|[\s"'=(])(?:\/(?:home|Users|root|tmp|private|var|opt|etc|mnt|media|Volumes)\/|[a-zA-Z]:\\|\\\\[A-Za-z0-9._-]+\\)/i.test(trimmed)) {
    return true;
  }
  if (containsMachinePath(trimmed, machinePaths)) return true;
  return false;
}

function containsSensitiveMarker(value: string): boolean {
  return SENSITIVE_MARKER_RE.test(value);
}

// Why a file was not read is a sentence that can name a file, so each of its words is checked. Other exported text keeps
// the check older versions wrote and accept.
function reasonNamesLocalState(reason: string): boolean {
  return reason.split(/\s+/).some(containsSensitiveMarker);
}

function isUnsafePortableText(value: string, machinePaths: readonly string[]): boolean {
  return isLocalMachinePath(value, machinePaths) || containsSensitiveMarker(value);
}

// A pack folder or settings file whose name an export does not share is written as these words, and an import that
// reads them assumes it could hide any of the pack's parts of its kinds.
const UNSHARED_FOLDER = "a folder whose name is not shared";
const UNSHARED_FILE = "a file whose name is not shared";

// Why a bundle cannot carry this pack folder name, or null. Export writes UNSHARED_FOLDER for a name with a problem and
// import refuses one, so every folder name an export writes is one an import takes back.
function portableFolderProblem(folder: string, machinePaths: readonly string[] = []): string | null {
  if (folder === "") return "must not be empty";
  if (isLocalMachinePath(folder, machinePaths)) return "must not contain a local machine path";
  if (containsSensitiveMarker(folder)) return "must not reference local-only state files";
  return null;
}

const GITHUB_SHORTHAND_RE = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)(?:@([A-Za-z0-9_.:/-]+))?$/;

function portableLinkFragment(url: URL, machinePaths: readonly string[]): string {
  if (url.protocol !== "https:" || !url.hash) return "";
  let link: LinkSource;
  try {
    link = parseLink(url.href);
  } catch (error) {
    if (!(error instanceof PackdeckError)) throw error;
    return "";
  }
  if (link.kind === "marketplace") {
    const entry = url.hash.slice(url.hash.lastIndexOf("#") + 1);
    return isMarketplaceEntryName(entry) && !isUnsafePortableText(entry, machinePaths) ? `#${entry}` : "";
  }
  if (link.kind !== "archive" && link.kind !== "well-known") return "";
  const { skill } = link;
  if (skill && (skill === "." || skill === ".." || isUnsafePortableText(skill, machinePaths))) return "";
  const pieces: string[] = [];
  if (link.kind === "archive" && link.sha256) pieces.push(`sha256=${link.sha256}`);
  if (skill) pieces.push(`@${skill}`);
  return pieces.length ? `#${pieces.join("&")}` : "";
}

function githubSelectorLink(owner: string, repo: string, at: string): string {
  // 0.3.0 accepts only full links with a selector. Keep slash-bearing refs inside one
  // path segment: a tree link could resolve a shorter ref followed by a folder.
  const base = `https://github.com/${owner}/${repo}@`;
  const selector = encodeURIComponent(at);
  // A tag can end in an archive extension. Escape the last dot so Add link treats it as Git.
  return parseLink(base + selector).kind === "archive" ? base + selector.replace(/\.([^.]+)$/, "%2E$1") : base + selector;
}

export function sanitizeRemoteSource(
  raw: string,
  machinePaths: readonly string[] = [],
): { source: string; sourceKind: "github" | "git" } | null {
  const trimmed = raw.trim();
  if (!trimmed || isUnsafePortableText(trimmed, machinePaths)) return null;

  const urlText = /^github\.com\/[^/]+\/[^/]/i.test(trimmed) ? `https://${trimmed}` : trimmed;
  if (/^(?:https?|git|ssh):\/\//i.test(urlText)) {
    let parsed: URL;
    try {
      parsed = new URL(urlText);
    } catch {
      return null;
    }
    if (parsed.protocol === "file:") return null;
    // Strip embedded credentials, queries, and unrecognized hash tokens so secrets never leave this computer.
    parsed.username = "";
    parsed.password = "";
    parsed.search = "";
    const preservedHash = portableLinkFragment(parsed, machinePaths);
    parsed.hash = "";
    const cleanedBase = parsed.toString().replace(/\/+$/, "");
    const cleaned = `${cleanedBase}${preservedHash}`;
    if (!cleanedBase || isUnsafePortableText(cleaned, machinePaths)) return null;
    const isGithub = parsed.hostname.toLowerCase() === "github.com";
    return { source: cleaned, sourceKind: isGithub ? "github" : "git" };
  }

  // SCP-style git remote (e.g. git@github.com:owner/repo.git); disallow arbitrary user:pass prefixes.
  const scp = trimmed.match(/^git@([A-Za-z0-9.-]+):([A-Za-z0-9._~/-]+)$/);
  if (scp) {
    const cleaned = `git@${scp[1]}:${scp[2].replace(/\/+$/, "")}`;
    if (isUnsafePortableText(cleaned, machinePaths)) return null;
    return { source: cleaned, sourceKind: scp[1].toLowerCase() === "github.com" ? "github" : "git" };
  }

  // Nothing here chose what a saved shorthand fetched: a query, a trailing slash, or the "#" part an older pack can hold.
  const beforeSuffix = trimmed.split(/[?#]/, 1)[0];
  const shorthand = GITHUB_SHORTHAND_RE.exec(beforeSuffix.includes("@") ? beforeSuffix : beforeSuffix.replace(/\/+$/, ""));
  if (shorthand) {
    const [, owner, repo, at] = shorthand;
    if (owner === "." || owner === ".." || repo === "." || repo === "..") return null;
    if (at !== undefined) {
      if (
        at.startsWith("-") ||
        at.split("/").some((part) => !part || part === "." || part === "..") ||
        isUnsafePortableText(at, machinePaths)
      ) {
        return null;
      }
    }
    return { source: at === undefined ? `${owner}/${repo}` : githubSelectorLink(owner, repo, at), sourceKind: "github" };
  }

  return null;
}

function isInstalledPackId(id: string): boolean {
  return id.startsWith("installed:");
}

// A library hook or MCP server is tagged by its part id, which holds no colon, and a library subagent or slash command by
// its library: id. An installed one is tagged by the agent folder or settings it sits in, which no other computer shares.
function isInstalledTagKey(key: string): boolean {
  if (/^(?:hook|mcp|agent):/.test(key)) return key.split(":").length > 2 && !key.startsWith("agent:library:");
  if (key.startsWith("command:")) return !key.startsWith("command:library:");
  return key.startsWith("installed:");
}

function normalizeRelativePosix(value: string | undefined, machinePaths: readonly string[]): string | undefined {
  if (!value) return undefined;
  const normalized = value.replace(/\\/g, "/").replace(/^\.\//, "");
  if (!normalized || normalized.startsWith("/") || normalized.split("/").includes("..")) return undefined;
  if (isUnsafePortableText(normalized, machinePaths)) return undefined;
  return normalized;
}

function sortTagsCanonical(tags: readonly string[]): string[] {
  // Sort by code unit before case-insensitive deduplication so the winning casing never depends on input order.
  const ordered = [...tags]
    .filter((item): item is string => typeof item === "string")
    .map((item) => item.trim())
    .filter(Boolean)
    .sort((a, b) => compareText(a.toLowerCase(), b.toLowerCase()) || compareText(a, b));
  return normalizeTags(ordered);
}

function canonicalMemberKey(member: PortableProfileMember): string {
  return JSON.stringify([
    member.packId,
    member.kind,
    member.skillName ?? "",
    member.relativePath ?? "",
    member.memberId ?? "",
    member.memberName ?? "",
  ]);
}

function normalizeMember(member: ProfileMember, machinePaths: readonly string[]): PortableProfileMember {
  const kind: ProfileMemberKind = member.kind ?? "skill";
  const rel = normalizeRelativePosix(member.relativePath, machinePaths);
  const memberId = member.memberId && !isUnsafePortableText(member.memberId, machinePaths) ? member.memberId : undefined;
  const memberName = member.memberName && !isUnsafePortableText(member.memberName, machinePaths) ? member.memberName : undefined;
  return {
    packId: member.packId,
    kind,
    ...(member.skillName !== undefined ? { skillName: member.skillName } : {}),
    ...(rel !== undefined ? { relativePath: rel } : {}),
    ...(memberId !== undefined ? { memberId } : {}),
    ...(memberName !== undefined ? { memberName } : {}),
  };
}

function sortMembers(members: PortableProfileMember[]): PortableProfileMember[] {
  const dedup = new Map<string, PortableProfileMember>();
  for (const member of members) {
    dedup.set(canonicalMemberKey(member), member);
  }
  return [...dedup.values()].sort((a, b) => compareText(canonicalMemberKey(a), canonicalMemberKey(b)));
}

interface PackPartsRead {
  parts: ExecPart[];
  // Slash commands and subagents, each with the plugin root it was found under, relative to the pack's files.
  texts: Array<{ root: string; part: TextPart }>;
  // The slash commands and subagents whose own file could not be read or used, under the same roots, each with that file
  // as a preview names it.
  unreadTexts: Array<{ root: string; part: UnreadPart; found: UnreadConfig }>;
  // Its linked folders of slash commands or subagents. They hold no settings, so a bundle does not carry them and they
  // stay out of unreadConfigs.
  linkedFolders: UnreadConfig[];
  unsearched: string[];
  // Every unreadable file or closed folder that may declare one of the pack's parts, front matter files included.
  unreadConfigs: UnreadSettings[];
}

// Export reads parts under the default rules, so a bundle never depends on this computer's package-runner setting;
// the import preview reads this computer's parts under its own setting, as the parts list does.
function safePackParts(home: string, pack: PackRecord, allowPackageRunners = false): PackPartsRead {
  const none: PackPartsRead = { parts: [], texts: [], unreadTexts: [], linkedFolders: [], unsearched: [], unreadConfigs: [] };
  if (pack.origin === "installed" || pack.libraryOnly || isInstalledPackId(pack.id)) return none;
  try {
    const filesRoot = packFilesRoot(home, pack.id);
    const read = packParts(filesRoot, pack, undefined, { allowPackageRunners });
    // A closed folder is named once, not again for each front matter file it hides.
    const closed = read.unreadConfigs.filter((found) => found.is === "folder");
    const outsideClosed = (found: UnreadConfig) => !closed.some((folder) => within(found.place, folder.place));
    const underRoot = <Part>(partsOf: (group: PluginParts) => Part[]) => read.flatMap((group) => {
      const root = path.relative(filesRoot, group.root).split(path.sep).join("/") || ".";
      return partsOf(group).map((part) => ({ root, part }));
    });
    return {
      parts: read.flatMap((group) => [...group.hooks, ...group.servers]),
      texts: underRoot((group) => [...group.commands, ...group.agents]),
      unreadTexts: underRoot((group) => group.unread)
        .map(({ root, part }) => ({ root, part, found: { place: path.posix.join(root, part.file), is: "config" as const, kinds: [part.kind], error: part.error } }))
        .filter(({ found }) => outsideClosed(found) && unreadOutsideUnsearched([found], read.unsearched).length > 0),
      linkedFolders: read.unreadConfigs.filter((found) => found.is === "part-folder"),
      unsearched: read.unsearched,
      unreadConfigs: onePerPlace([...read.unreadConfigs, ...read.flatMap((group) => group.unreadTexts).filter(outsideClosed)].filter((found): found is UnreadSettings => found.is !== "part-folder")),
    };
  } catch {
    return none;
  }
}

// Whether a slash command or subagent member picks a command or subagent a pack holds, matched as turning the profile
// on matches it in src/apply.ts. A subagent file that could not be read or used has no bytes, and goes by its
// file's name.
function commandPicked(member: PortableProfileMember, root: string, part: Pick<TextPart, "name" | "file">): boolean {
  return member.memberId
    ? member.memberId === libraryCommandId(member.packId, root, part.file)
    : member.memberName?.toLowerCase() === part.name.replace(/\.md$/i, "").toLowerCase();
}

function agentPicked(member: PortableProfileMember, part: Pick<TextPart, "name"> & { bytes?: Buffer }): boolean {
  const agentName = (part.bytes && frontmatter(part.bytes.toString("utf8"), "name")) ?? part.name.replace(/\.md$/i, "");
  return member.memberId === `library:${member.packId}:agent:${part.name}` ||
    member.memberId === part.name ||
    member.memberName?.toLowerCase() === agentName.toLowerCase();
}

function textPicked(member: PortableProfileMember, { root, part }: { root: string; part: TextPart | UnreadPart }): boolean {
  if (member.kind !== part.kind) return false;
  return part.kind === "command" ? commandPicked(member, root, part) : agentPicked(member, part);
}

// Whether this computer's copy of a pack holds the part a hook, subagent, MCP server or slash command member names.
function memberFound(member: PortableProfileMember, read: PackPartsRead): boolean {
  if (member.kind === "hook" || member.kind === "mcp") {
    const kind = member.kind === "hook" ? "hook" : "server";
    return read.parts.some((part) => part.kind === kind && part.id === member.memberId);
  }
  if (member.kind === "command" || member.kind === "agent") return read.texts.some((text) => textPicked(member, text));
  return true;
}

// Where in a pack's files a member's part sits, when the bundle says: a hook or MCP server by the part the exporting
// computer listed, a slash command by its id. A subagent's id names no folder.
function memberPlace(member: PortableProfileMember, exported: PortablePackSource | undefined): { root: string; config: string } | null {
  if (member.kind === "hook" || member.kind === "mcp") {
    const listed = exported?.parts.find((part) => part.id === member.memberId);
    return listed ? { root: listed.root, config: listed.config } : null;
  }
  const prefix = `library:${member.packId}:`;
  if (member.kind === "command" && member.memberId?.startsWith(prefix)) {
    const rest = member.memberId.slice(prefix.length);
    const split = rest.indexOf(":");
    if (split > 0) return { root: rest.slice(0, split), config: rest.slice(split + 1) };
  }
  return null;
}

const MEMBER_KIND_WORDS: Record<ProfileMemberKind, string> = {
  skill: "skill",
  hook: "hook",
  agent: "subagent",
  mcp: "MCP server",
  command: "slash command",
};

// A preview names a member by its kind and the name it keeps. A hook keeps the label Parts gives it, which already says
// it is a hook; a hook a bundle carries without one goes by the label of the part the bundle lists.
function memberLabel(member: PortableProfileMember, exported: PortablePackSource | undefined): string {
  if (member.kind === "hook") {
    const listed = member.memberId === undefined ? undefined : exported?.parts.find((part) => part.id === member.memberId);
    const label = member.memberName ?? listed?.label;
    if (label) return `${member.packId} ${label}`;
  }
  return `${member.packId} ${MEMBER_KIND_WORDS[member.kind]} ${member.memberName ?? member.memberId ?? "with no name"}`;
}

function isWholeMember(member: ProfileMember): boolean {
  return member.skillName === undefined && (member.kind === undefined || member.kind === "skill");
}

interface NameHolder {
  packId: string;
  whole: boolean;
  // Whether this pack's part would load now if no pack before it brought the name: an MCP server not yet approved here
  // competes once approved, so it holds its place in the order but wins nothing yet.
  loadsNow: boolean;
}

// Each slash command, subagent or MCP server name a profile's packs bring, with the packs that bring one in the order
// turning the profile on reads them: whole packs first, then the packs it picks single parts from, each in the order
// its members first name it; the first pack whose part can load keeps the name (src/apply.ts). Only parts the writer can
// load count: a server declared in a command's or subagent's front matter never claims a name, nor does a command or
// subagent whose front matter Packdeck does not read. A pack this computer lacks counts with what the bundle says it
// brings: the MCP servers its export lists, and the slash commands and subagents the profile picks by name.
function nameHolders(
  members: readonly ProfileMember[],
  packMap: ReadonlyMap<string, PackRecord>,
  readLocal: (pack: PackRecord) => PackPartsRead,
  approvals: ReturnType<typeof loadApprovals>,
  exportedPackMap: ReadonlyMap<string, PortablePackSource>,
): Map<string, { name: string; holders: NameHolder[] }> {
  const whole = new Set(members.filter(isWholeMember).map((member) => member.packId));
  const order = [...new Set([...whole, ...members.filter((member) => member.kind !== undefined && member.kind !== "skill").map((member) => member.packId)])];
  const names = new Map<string, { name: string; holders: NameHolder[] }>();
  const bring = (key: string, name: string, holder: NameHolder) => {
    const held = names.get(key) ?? { name, holders: [] };
    // One pack can declare a name twice; the writer loads the first declaration it may, so the pack's part loads if
    // any of them does.
    const same = held.holders.find((item) => item.packId === holder.packId);
    if (same) same.loadsNow ||= holder.loadsNow;
    else held.holders.push(holder);
    names.set(key, held);
  };
  const commandKey = (name: string) => `command\0${name.toLowerCase()}`;
  const agentKey = (file: string) => `agent\0${file.toLowerCase()}`;
  for (const packId of order) {
    if (isInstalledPackId(packId)) continue;
    const isWhole = whole.has(packId);
    const named = members.filter((member) => member.packId === packId).map(localMemberToPortable);
    const pack = packMap.get(packId);
    if (pack) {
      const read = readLocal(pack);
      for (const part of read.parts) {
        // A refused server can never get a yes for these bytes, so it never holds a name.
        if (part.kind !== "server" || part.inText || part.refused !== null) continue;
        if (isWhole || named.some((member) => member.kind === "mcp" && member.memberId === part.id)) {
          bring(`server\0${part.key.toLowerCase()}`, `MCP server ${part.key}`, { packId, whole: isWhole, loadsNow: approvedNow(approvals, part) });
        }
      }
      for (const { root, part } of read.texts) {
        if (!part.written) continue;
        const picked = isWhole || named.some((member) => member.kind === part.kind && (part.kind === "command" ? commandPicked(member, root, part) : agentPicked(member, part)));
        if (!picked) continue;
        const shown = part.name.replace(/\.md$/i, "");
        if (part.kind === "command") bring(commandKey(part.name), `slash command ${shown}`, { packId, whole: isWhole, loadsNow: true });
        else bring(agentKey(part.name), `subagent ${shown}`, { packId, whole: isWhole, loadsNow: true });
      }
      continue;
    }
    for (const part of exportedPackMap.get(packId)?.parts ?? []) {
      // The exporting computer's refusal can rest on its own settings, such as whether package runners may run, so an
      // absent pack's server holds its name until this computer reads the pack.
      if (part.kind !== "server" || part.embedded) continue;
      if (isWhole || named.some((member) => member.kind === "mcp" && member.memberId === part.id)) {
        bring(`server\0${part.key.toLowerCase()}`, `MCP server ${part.key}`, { packId, whole: isWhole, loadsNow: false });
      }
    }
    for (const member of named) {
      if (member.kind === "command" && member.memberName) {
        bring(commandKey(`${member.memberName}.md`), `slash command ${member.memberName}`, { packId, whole: isWhole, loadsNow: false });
      }
      const agentPrefix = `library:${packId}:agent:`;
      if (member.kind === "agent" && member.memberId?.startsWith(agentPrefix)) {
        const file = member.memberId.slice(agentPrefix.length);
        bring(agentKey(file), `subagent ${file.replace(/\.md$/i, "")}`, { packId, whole: isWhole, loadsNow: false });
      }
    }
  }
  return names;
}

// The pack choices a profile saved with these members needs on this computer, and the pairs of packs whose order it
// keeps. Member order cannot put a pack a profile picks single parts from before a whole pack, so packs compete only
// with packs of their own kind, and packs it picks single parts from compete only while no whole pack's part loads. A
// set is asked about where the bundle names one of its packs. In any other set the pack that loads the name now stays
// ahead of each other pack of the set whose part could load in its place, so an import never changes which pack loads a
// part it did not ask about, while packs whose part cannot load now stay free to move for a pick: the import keeps what
// loads now, and a server that later gets a yes here loads in the order the profile then has. Names one set of packs
// brings share a choice, since one order of those packs decides them all, and a choice's id covers its names and which
// of its packs wait, so a pick made for some names, or while a pack waited, is never taken for a name or a wait the
// preview did not show.
function packChoicesFor(
  profile: string,
  members: readonly ProfileMember[],
  bundlePackIds: ReadonlySet<string>,
  packMap: ReadonlyMap<string, PackRecord>,
  readLocal: (pack: PackRecord) => PackPartsRead,
  approvals: ReturnType<typeof loadApprovals>,
  exportedPackMap: ReadonlyMap<string, PortablePackSource>,
): { choices: PackChoice[]; keep: Array<[string, string]>; keys: Map<string, string> } {
  const asked = new Map<string, { packs: string[]; names: string[]; waiting: Map<string, string[]> }>();
  const keep: Array<[string, string]> = [];
  // Each name a choice shows, with the key nameHolders keeps it under, which the pack order does not change.
  const keys = new Map<string, string>();
  for (const [key, { name, holders }] of nameHolders(members, packMap, readLocal, approvals, exportedPackMap)) {
    const wholeHolders = holders.filter((holder) => holder.whole);
    const sets = [wholeHolders, wholeHolders.some((holder) => holder.loadsNow) ? [] : holders.filter((holder) => !holder.whole)];
    for (const set of sets) {
      if (set.length < 2) continue;
      const packs = set.map((holder) => holder.packId);
      if (!packs.some((packId) => bundlePackIds.has(packId))) {
        const winner = set.find((holder) => holder.loadsNow);
        if (winner) for (const holder of set) if (holder !== winner && holder.loadsNow) keep.push([winner.packId, holder.packId]);
        continue;
      }
      const packSet = JSON.stringify([...packs].sort(compareText));
      const choice = asked.get(packSet) ?? { packs, names: [], waiting: new Map<string, string[]>() };
      if (!choice.names.includes(name)) choice.names.push(name);
      for (const holder of set) if (!holder.loadsNow) choice.waiting.set(holder.packId, [...(choice.waiting.get(holder.packId) ?? []), name]);
      asked.set(packSet, choice);
      keys.set(name, key);
    }
  }
  const choices = [...asked.values()].map(({ packs, names, waiting }) => {
    const sorted = [...names].sort(compareText);
    const waits = packs.filter((packId) => waiting.has(packId)).map((packId) => ({
      pack: packId,
      names: [...waiting.get(packId)!].sort(compareText),
      until: packMap.has(packId) ? "yes" as const : "pack" as const,
    }));
    const shownWaits = [...waits].sort((a, b) => compareText(a.pack, b.pack));
    return {
      id: sha256(JSON.stringify([profile, [...packs].sort(compareText), sorted, shownWaits])).slice(0, 12),
      profile,
      packs,
      names: sorted,
      waiting: waits,
    };
  });
  return { choices: choices.sort((a, b) => compareText(a.names[0], b.names[0])), keep, keys };
}

// Puts each picked pack before the other packs of its choice, and the first of each kept pair before the second, moving
// a pack forward only to just before the first pack it must go before, so packs nothing orders keep their order.
function orderForPicks(
  profile: string,
  members: ProfileMember[],
  picks: ReadonlyArray<{ pack: string; over: readonly string[] }>,
  keep: ReadonlyArray<readonly [string, string]> = [],
): ProfileMember[] {
  if (picks.length === 0) return members;
  const packs = [...new Set(members.map((member) => member.packId))];
  // For each pack, the packs that must go before it, and whether a pick or a kept order says so.
  const before = new Map<string, Map<string, "pick" | "keep">>();
  const must = (first: string, then: string, why: "pick" | "keep") => {
    const firsts = before.get(then) ?? new Map<string, "pick" | "keep">();
    if (!firsts.has(first) || why === "pick") firsts.set(first, why);
    before.set(then, firsts);
  };
  for (const pick of picks) for (const other of pick.over) must(pick.pack, other, "pick");
  for (const [first, then] of keep) must(first, then, "keep");
  const placed: string[] = [];
  const placing: string[] = [];
  const place = (packId: string) => {
    if (placed.includes(packId)) return;
    if (placing.includes(packId)) {
      // placing holds each pack after the one that must go after it, so the cycle reads backwards.
      const cycle = [packId, ...placing.slice(placing.indexOf(packId) + 1).reverse(), packId];
      const kept = cycle.slice(1).some((then, index) => before.get(then)?.get(cycle[index]) === "keep");
      throw new PackdeckError(`the packs picked for ${profile} cannot all go first: a profile reads each pack once, and the picks${kept ? `, with the order ${profile} already reads packs in for parts this import does not ask about,` : ""} put ${cycle.join(" before ")}`, "CONFLICT");
    }
    placing.push(packId);
    for (const first of packs) if (before.get(packId)?.has(first)) place(first);
    placing.pop();
    placed.push(packId);
  };
  for (const packId of packs) place(packId);
  return [...members].sort((a, b) => placed.indexOf(a.packId) - placed.indexOf(b.packId));
}

export type PortableDigest = { hash: string } | { unreadable: string };

// Machine-independent digests of a pack's executable parts, keyed by part id: each part's declaration and the pack
// files its command names, read whether or not this computer can switch it on. They leave out every local verdict -
// where node or python lives, whether package runners are allowed, which files run directly - so identical pack bytes
// match across computers. A part whose named files cannot be read gets no digest, since hashing the failure would show
// it as matching or changed. Local approval checks still bind strictly to ExecPart.hash.
export function portablePartDigests(parts: readonly ExecPart[], filesRoot: string): Map<string, PortableDigest> {
  const named = namedFilesDigests(filesRoot, parts);
  const digests = new Map<string, PortableDigest>();
  for (const part of parts) {
    const files = named.get(part.id)!;
    if ("unreadable" in files) {
      digests.set(part.id, { unreadable: files.unreadable });
      continue;
    }
    const hash = createHash("sha256");
    const root = part.root.replace(/\\/g, "/");
    const config = part.config.replace(/\\/g, "/");
    for (const item of [part.packId, root, part.kind, config, part.key, canonical(part.entry), files.digest]) {
      hash.update(`${item}\0`);
    }
    digests.set(part.id, { hash: hash.digest("hex") });
  }
  return digests;
}

function classifyLocalPart(part: ExecPart, localApprovals: ReturnType<typeof loadApprovals>): ExecutablePartLocalStatus {
  if (part.refused !== null) return "refused";
  if (approvedNow(localApprovals, part)) return "already-approved-locally";
  return localApprovals.some((item) => item.id === part.id) ? "changed" : "needs-yes";
}

function resolvableSkillClashError(
  profileName: string,
  members: ProfileMember[],
  localPackMap: ReadonlyMap<string, PackRecord>,
  held: HeldNames[],
  folderRoots?: WholeFolderRoots,
): string | null {
  const packs = [...localPackMap.values()];
  const profileStub: Profile = { name: profileName, members, on: false };
  const cache: WholeFolderCache = new Map();
  const unopenedWhole = wholeFolderUnopenedMap(profileStub, packs, folderRoots, cache);
  // A whole folder with no library record keeps its names without calling them gone, since only the record is missing;
  // an unopened whole folder keeps its names while naming the folder Packdeck could not open.
  const keptByPack = new Map<string, NamedSkill[]>();
  for (const skill of missingHeldNames(profileStub, packs, held, folderRoots, cache)) {
    const list = keptByPack.get(skill.packId) ?? [];
    list.push(skill.unopened
      ? { name: skill.name, packId: skill.packId, unopened: skill.unopened }
      : localPackMap.has(skill.packId)
        ? { name: skill.name, packId: skill.packId, folder: skill.folder }
        : { name: skill.name, packId: skill.packId });
    keptByPack.set(skill.packId, list);
  }
  const skills: NamedSkill[] = [];
  for (const member of members) {
    if (member.kind !== undefined && member.kind !== "skill") continue;
    const installed = isInstalledPackId(member.packId);
    const pack = localPackMap.get(member.packId);
    // An added Agent's folder marked libraryOnly still lists the safe skills it can read.
    const readablePack = pack && (!pack.libraryOnly || Boolean(pack.manifestHome)) ? pack : undefined;
    if (member.skillName === undefined) {
      if (readablePack) skills.push(...tagWholeFolderSkills(readablePack.skills, packs, unopenedWhole, folderRoots));
      // Emit kept names where the profile's whole folder sits so clash messages name the profile's existing spelling first.
      if (installed) {
        const kept = keptByPack.get(member.packId);
        if (kept) {
          skills.push(...kept);
          keptByPack.delete(member.packId);
        }
      }
      continue;
    }
    if (readablePack) {
      const memberRel = member.relativePath?.replace(/\\/g, "/");
      const matches = readablePack.skills.filter(
        (skill) => skill.name === member.skillName && (!memberRel || (skill.relativePath ?? "").replace(/\\/g, "/") === memberRel),
      );
      if (matches.length > 0) {
        skills.push(matches[0]);
        continue;
      }
    }
    // An installed skill the profile names keeps its name while it is gone, its folder is unavailable or its record is lost.
    if (installed) skills.push({ name: member.skillName, packId: member.packId });
  }
  try {
    assertUniqueNames(skills, profileName);
    return null;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

function buildPortablePart(part: ExecPart, digest: PortableDigest, machinePaths: readonly string[]): PortablePartSummary | null {
  if (
    isUnsafePortableText(part.id, machinePaths) ||
    isUnsafePortableText(part.config, machinePaths) ||
    isUnsafePortableText(part.root, machinePaths) ||
    isUnsafePortableText(part.key, machinePaths) ||
    isUnsafePortableText(part.label, machinePaths)
  ) {
    return null;
  }
  return {
    id: part.id,
    kind: part.kind,
    root: part.root.replace(/\\/g, "/"),
    config: part.config.replace(/\\/g, "/"),
    key: part.key,
    label: part.label,
    ...("hash" in digest
      ? { hash: digest.hash }
      : { hash: null, unreadable: isUnsafePortableText(digest.unreadable, machinePaths) ? "its pack files could not be read" : digest.unreadable }),
    refused: part.refused !== null,
    ...(part.inText ? { embedded: true as const } : {}),
  };
}

function sortParts(parts: PortablePartSummary[]): PortablePartSummary[] {
  return [...parts].sort((a, b) =>
    compareText(a.kind, b.kind) ||
    compareText(a.root, b.root) ||
    compareText(a.config, b.config) ||
    compareText(a.key, b.key) ||
    compareText(a.id, b.id),
  );
}

const UNREAD_KINDS: readonly PortableUnreadKind[] = ["hook", "server"];

// OS read errors inside a folder already recorded in unsearched are explained by that folder's own notice, so keeping
// them out of unread avoids reporting one closed folder twice.
function unreadOutsideUnsearched<T extends UnreadConfig>(configs: readonly T[], unsearched: readonly string[]): T[] {
  return configs.filter((found) => !(typeof found.error !== "string" && unsearched.some((folder) => within(found.place, folder))));
}

function sanitizeUnreadReason(error: unknown, machinePaths: readonly string[]): string {
  const code = typeof error === "string" ? null : (error as NodeJS.ErrnoException | null | undefined)?.code;
  const raw = (typeof error === "string" ? error : typeof code === "string" && code.trim() !== "" ? code : String(error)).trim();
  if (!raw) return "could not be read";
  if (!isLocalMachinePath(raw, machinePaths) && !reasonNamesLocalState(raw)) return raw;
  if (/^its folder .+ is a link, which Packdeck does not follow$/.test(raw)) {
    return "its folder is a link, which Packdeck does not follow";
  }
  return "could not be read";
}

function sortUnread(entries: readonly PortableUnreadConfig[]): PortableUnreadConfig[] {
  const merged = new Map<string, PortableUnreadConfig>();
  for (const entry of entries) {
    const key = JSON.stringify([entry.place, entry.is, entry.reason]);
    const existing = merged.get(key);
    const kinds = UNREAD_KINDS.filter((kind) => entry.kinds.includes(kind) || existing?.kinds.includes(kind));
    merged.set(key, { place: entry.place, is: entry.is, kinds, reason: entry.reason });
  }
  return [...merged.values()].sort((a, b) =>
    compareText(a.place, b.place) ||
    compareText(a.is, b.is) ||
    compareText(a.reason, b.reason),
  );
}

function toPortableUnread(
  configs: readonly UnreadSettings[],
  unsearched: readonly string[],
  machinePaths: readonly string[],
): PortableUnreadConfig[] {
  const execConfigs = unreadFor(unreadOutsideUnsearched(configs, unsearched), (kind) => kind === "hook" || kind === "server");
  return sortUnread(execConfigs.map((found) => ({
    place: portableFolderProblem(found.place, machinePaths) === null ? found.place : (found.is === "folder" ? UNSHARED_FOLDER : UNSHARED_FILE),
    is: found.is,
    kinds: UNREAD_KINDS.filter((kind) => found.kinds.includes(kind)),
    reason: sanitizeUnreadReason(found.error, machinePaths),
  })));
}

function sortSkills(skills: PortableSkillSummary[]): PortableSkillSummary[] {
  const dedup = new Map<string, PortableSkillSummary>();
  for (const skill of skills) {
    dedup.set(JSON.stringify([skill.name, skill.relativePath ?? ""]), skill);
  }
  return [...dedup.values()].sort((a, b) =>
    compareText(a.name, b.name) || compareText(a.relativePath ?? "", b.relativePath ?? ""),
  );
}

// A hook, subagent, MCP server or slash command is tagged by its id behind its kind. A library hook's or MCP server's id
// is its part id, a digest that names no pack, so it is matched against the included packs' parts and the selected
// members; every other id starts with its pack id or with library: and its pack id.
function tagMatchesPack(key: string, packIds: ReadonlySet<string>, partIds: ReadonlySet<string>): boolean {
  const kind = /^(?:hook|agent|mcp|command):/.exec(key);
  const stripped = kind ? key.slice(kind[0].length) : key;
  if (kind && partIds.has(stripped)) return true;
  for (const packId of packIds) {
    if (stripped === packId || stripped.startsWith(`${packId}:`) || stripped.startsWith(`library:${packId}:`)) return true;
  }
  return false;
}

function excludedFlags(): PortableProfileBundle["excluded"] {
  return {
    approvals: true,
    pluginHistory: true,
    state: true,
    codeViews: true,
    localPaths: true,
    accounts: true,
  };
}

function buildOmitted(input: PortableProfileOmitted): PortableProfileOmitted | undefined {
  const localPackSources = [...new Set(input.localPackSources)].sort(compareText);
  if (
    input.installedPackCount === 0 &&
    input.installedMembers === 0 &&
    localPackSources.length === 0 &&
    input.localTagKeys === 0 &&
    input.localTagValues === 0
  ) {
    return undefined;
  }
  return {
    installedPackCount: input.installedPackCount,
    installedMembers: input.installedMembers,
    localPackSources,
    localTagKeys: input.localTagKeys,
    localTagValues: input.localTagValues,
  };
}

function loadRawTags(home: string): Record<string, string[]> {
  let text: string;
  try {
    text = fs.readFileSync(path.join(home, "tags.json"), "utf8");
  } catch (error) {
    if (["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) return {};
    throw error;
  }
  const saved = JSON.parse(text) as Record<string, unknown>;
  if (!saved || typeof saved !== "object" || Array.isArray(saved)) return {};
  const out: Record<string, string[]> = {};
  for (const [rawKey, rawValue] of Object.entries(saved)) {
    const key = rawKey.trim();
    if (!key || !Array.isArray(rawValue)) continue;
    const strings = rawValue.filter((item): item is string => typeof item === "string");
    if (strings.length > 0) out[key] = strings;
  }
  return out;
}

// Strict allowlist export: reads only library pack metadata, profiles, tags, and pack part hashes.
// Never reads approvals.json, plugin-history.json, state.json, .code-views, settings.json, or accounts.
export function exportPortableProfiles(
  home: string,
  options: ExportProfilesOptions = {},
): ExportProfilesResult {
  const machinePaths = collectMachinePaths(home, options.homes, options.accountsHome);
  const allPacks = loadPacks(home);
  const allProfiles = loadProfiles(home);
  const allTags = loadRawTags(home);

  const selectedNames = options.profiles?.length ? new Set(options.profiles) : null;
  if (selectedNames) {
    for (const name of selectedNames) {
      if (!allProfiles.some((profile) => profile.name === name)) {
        throw new PackdeckError(`no profile ${name}`, "NOT_FOUND");
      }
    }
  }

  const chosenProfiles = selectedNames
    ? allProfiles.filter((profile) => selectedNames.has(profile.name))
    : allProfiles;

  let installedMembers = 0;
  const portableProfiles: PortableProfile[] = chosenProfiles
    .map((profile) => {
      const members: PortableProfileMember[] = [];
      for (const rawMember of profile.members) {
        if (isInstalledPackId(rawMember.packId) || isUnsafePortableText(rawMember.packId, machinePaths)) {
          installedMembers += 1;
          continue;
        }
        const normalized = normalizeMember(rawMember, machinePaths);
        members.push(normalized);
      }
      return {
        name: profile.name,
        members: sortMembers(members),
      };
    })
    .sort((a, b) => compareText(a.name, b.name));

  const referencedPackIds = new Set(portableProfiles.flatMap((profile) => profile.members.map((member) => member.packId)));

  let installedPackCount = 0;
  const localPackSources: string[] = [];
  const portablePacks: PortablePackSource[] = [];
  const warnings: string[] = [];
  const includedPartIds = new Set(
    portableProfiles.flatMap((profile) =>
      profile.members.flatMap((member) => ((member.kind === "hook" || member.kind === "mcp") && member.memberId ? [member.memberId] : [])),
    ),
  );

  for (const pack of allPacks) {
    if (pack.origin === "installed" || isInstalledPackId(pack.id)) {
      if (!selectedNames || referencedPackIds.has(pack.id)) installedPackCount += 1;
      continue;
    }
    if (selectedNames && !referencedPackIds.has(pack.id)) continue;
    if (isUnsafePortableText(pack.id, machinePaths)) continue;

    const sanitized = sanitizeRemoteSource(pack.source, machinePaths);
    const source = sanitized ? sanitized.source : null;
    const sourceKind: PortablePackSource["sourceKind"] = sanitized ? sanitized.sourceKind : "local";
    if (!sanitized) localPackSources.push(pack.id);

    const subpath = normalizeRelativePosix(pack.sourceSubpath, machinePaths);
    const author = isUnsafePortableText(pack.author ?? "", machinePaths) ? "" : (pack.author ?? "");
    const version = pack.version && !isUnsafePortableText(pack.version, machinePaths) ? pack.version : undefined;

    const skills = sortSkills(
      pack.skills
        .filter((skill) => !isUnsafePortableText(skill.name, machinePaths))
        .map((skill) => {
          const relativePath = normalizeRelativePosix(skill.relativePath, machinePaths);
          return {
            name: skill.name,
            ...(relativePath !== undefined ? { relativePath } : {}),
          };
        }),
    );

    const packPartsRead = safePackParts(home, pack);
    for (const part of packPartsRead.parts) includedPartIds.add(part.id);
    const digests = portablePartDigests(packPartsRead.parts, packFilesRoot(home, pack.id));
    const parts = sortParts(
      packPartsRead.parts
        .map((part) => buildPortablePart(part, digests.get(part.id)!, machinePaths))
        .filter((part): part is PortablePartSummary => part !== null),
    );
    const unsearched = [...new Set(packPartsRead.unsearched.map((folder) => (portableFolderProblem(folder, machinePaths) === null ? folder : UNSHARED_FOLDER)))].sort(compareText);
    const unread = toPortableUnread(packPartsRead.unreadConfigs, packPartsRead.unsearched, machinePaths);
    if (packPartsRead.unsearched.length > 0) warnings.push(`A plugin or part in ${pack.id} may be left out of this export; this computer ${unsearchedFolders(packPartsRead.unsearched)}.`);
    // A bundle never lists commands or subagents. It takes a hook's or tool server's tags by the part's id, so with only
    // some profiles exported it can miss the tags of one that was not read.
    for (const found of unreadFor(packPartsRead.unreadConfigs, (kind) => kind === "hook" || kind === "server")) {
      warnings.push(`This export leaves out ${lostWith(found)} from ${pack.id}${selectedNames ? ", and may leave out their tags" : ""}; this computer ${couldNotRead(found)}.`);
    }

    portablePacks.push({
      id: pack.id,
      source,
      sourceKind,
      ...(subpath !== undefined ? { sourceSubpath: subpath } : {}),
      commit: pack.commit ?? null,
      branch: pack.branch && !isUnsafePortableText(pack.branch, machinePaths) ? pack.branch : null,
      defaultBranch: pack.defaultBranch && !isUnsafePortableText(pack.defaultBranch, machinePaths) ? pack.defaultBranch : null,
      author,
      ...(version !== undefined ? { version } : {}),
      ...(pack.libraryOnly ? { libraryOnly: true } : {}),
      skills,
      parts,
      ...(unsearched.length > 0 ? { unsearched } : {}),
      ...(unread.length > 0 ? { unread } : {}),
    });
  }

  // 0.3.0 refuses a whole file whose pack holds a field it does not know, such as unread.
  if (portablePacks.some((pack) => pack.unread)) {
    warnings.push("Packdeck 0.3.0 and older cannot import this export. To make one they can import, fix each file or folder named here and export again.");
  }

  portablePacks.sort((a, b) => compareText(a.id, b.id));
  const includedPackIds = new Set([...portablePacks.map((pack) => pack.id), ...referencedPackIds]);

  let localTagKeys = 0;
  let localTagValues = 0;
  const portableTags: Record<string, string[]> = {};
  for (const key of Object.keys(allTags).sort(compareText)) {
    if (isInstalledTagKey(key) || isUnsafePortableText(key, machinePaths)) {
      localTagKeys += 1;
      continue;
    }
    if (selectedNames && !tagMatchesPack(key, includedPackIds, includedPartIds)) continue;
    const rawValues = allTags[key] ?? [];
    const safeValues = rawValues.filter((value) => {
      if (isUnsafePortableText(value, machinePaths)) {
        localTagValues += 1;
        return false;
      }
      return true;
    });
    const sorted = sortTagsCanonical(safeValues);
    if (sorted.length > 0) portableTags[key] = sorted;
  }

  const omitted = buildOmitted({
    installedPackCount,
    installedMembers,
    localPackSources,
    localTagKeys,
    localTagValues,
  });

  const bundle: PortableProfileBundle = {
    format: PORTABLE_PROFILE_FORMAT,
    version: PORTABLE_PROFILE_VERSION,
    packs: portablePacks,
    profiles: portableProfiles,
    tags: portableTags,
    excluded: excludedFlags(),
    ...(omitted ? { omitted } : {}),
  };

  const json = JSON.stringify(bundle, null, 2) + "\n";
  return { bundle, json, digest: sha256(json), warnings };
}

function asPlainObject(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new PackdeckError(`${label} must be a JSON object`, "INVALID_USAGE");
  }
  return value as Record<string, unknown>;
}

function rejectUnknownKeys(obj: Record<string, unknown>, allowed: ReadonlySet<string>, label: string): void {
  const unknown = Object.keys(obj).filter((key) => !allowed.has(key));
  if (unknown.length === 0) return;
  const sensitive = unknown.filter((key) => FORBIDDEN_TOP_KEY_HINT.test(key));
  if (sensitive.length > 0) {
    throw new PackdeckError(`${label} must not include local-only fields: ${sensitive.join(", ")}`, "INVALID_USAGE");
  }
  throw new PackdeckError(`${label} contains unexpected fields: ${unknown.join(", ")}`, "INVALID_USAGE");
}

function expectString(value: unknown, label: string): string {
  if (typeof value !== "string") throw new PackdeckError(`${label} must be a string`, "INVALID_USAGE");
  return value;
}

function expectOptionalString(value: unknown, label: string): string | undefined {
  if (value === undefined) return undefined;
  return expectString(value, label);
}

function expectNullableString(value: unknown, label: string): string | null {
  if (value === null || value === undefined) return null;
  return expectString(value, label);
}

function assertPortableText(value: string, label: string): void {
  if (isLocalMachinePath(value)) {
    throw new PackdeckError(`${label} must not contain a local machine path`, "INVALID_USAGE");
  }
  if (containsSensitiveMarker(value)) {
    throw new PackdeckError(`${label} must not reference local-only state files`, "INVALID_USAGE");
  }
}

function canonicalizeBundle(bundle: PortableProfileBundle): PortableProfileBundle {
  const packs = [...bundle.packs]
    .map((pack) => ({
      id: pack.id,
      source: pack.source,
      sourceKind: pack.sourceKind,
      ...(pack.sourceSubpath !== undefined ? { sourceSubpath: pack.sourceSubpath } : {}),
      commit: pack.commit,
      branch: pack.branch,
      defaultBranch: pack.defaultBranch,
      author: pack.author,
      ...(pack.version !== undefined ? { version: pack.version } : {}),
      ...(pack.libraryOnly ? { libraryOnly: true } : {}),
      skills: sortSkills(pack.skills),
      parts: sortParts(pack.parts),
      ...(pack.unsearched !== undefined ? { unsearched: [...pack.unsearched].sort(compareText) } : {}),
      ...(pack.unread !== undefined ? { unread: sortUnread(pack.unread) } : {}),
    }))
    .sort((a, b) => compareText(a.id, b.id));

  const profiles = [...bundle.profiles]
    .map((profile) => ({
      name: profile.name,
      members: sortMembers(profile.members),
    }))
    .sort((a, b) => compareText(a.name, b.name));

  const tags: Record<string, string[]> = {};
  for (const key of Object.keys(bundle.tags).sort(compareText)) {
    const sorted = sortTagsCanonical(bundle.tags[key] ?? []);
    if (sorted.length > 0) tags[key] = sorted;
  }

  return {
    format: PORTABLE_PROFILE_FORMAT,
    version: PORTABLE_PROFILE_VERSION,
    packs,
    profiles,
    tags,
    excluded: excludedFlags(),
    ...(bundle.omitted ? { omitted: buildOmitted(bundle.omitted) } : {}),
  };
}

export function parsePortableProfileBundle(input: string | unknown): PortableProfileBundle {
  let raw: unknown = input;
  if (typeof input === "string") {
    try {
      raw = JSON.parse(input);
    } catch {
      throw new PackdeckError("profile import file is not valid JSON", "INVALID_USAGE");
    }
  }
  const obj = asPlainObject(raw, "profile bundle");
  rejectUnknownKeys(obj, ALLOWED_TOP_KEYS, "profile bundle");
  if (obj.format !== PORTABLE_PROFILE_FORMAT) {
    throw new PackdeckError(`expected format "${PORTABLE_PROFILE_FORMAT}"`, "INVALID_USAGE");
  }
  if (obj.version !== PORTABLE_PROFILE_VERSION) {
    throw new PackdeckError(`unsupported portable profile version: ${String(obj.version)}`, "INVALID_USAGE");
  }

  if (!Array.isArray(obj.packs)) throw new PackdeckError("profile bundle packs must be a list", "INVALID_USAGE");
  if (!Array.isArray(obj.profiles)) throw new PackdeckError("profile bundle profiles must be a list", "INVALID_USAGE");
  const rawTags = asPlainObject(obj.tags, "profile bundle tags");

  const seenPacks = new Set<string>();
  const packs: PortablePackSource[] = obj.packs.map((entry, idx) => {
    const item = asPlainObject(entry, `packs[${idx}]`);
    rejectUnknownKeys(item, ALLOWED_PACK_KEYS, `packs[${idx}]`);
    const id = expectString(item.id, `packs[${idx}].id`).trim();
    if (!id) throw new PackdeckError(`packs[${idx}].id must not be empty`, "INVALID_USAGE");
    if (seenPacks.has(id)) throw new PackdeckError(`duplicate pack in bundle: ${id}`, "INVALID_USAGE");
    seenPacks.add(id);
    assertPortableText(id, `packs[${idx}].id`);
    if (isInstalledPackId(id)) throw new PackdeckError(`packs[${idx}].id names what one computer has installed, which a portable profile cannot carry`, "INVALID_USAGE");

    const sourceKind = item.sourceKind;
    if (sourceKind !== "github" && sourceKind !== "git" && sourceKind !== "local") {
      throw new PackdeckError(`packs[${idx}].sourceKind must be github, git, or local`, "INVALID_USAGE");
    }
    const rawSource = expectNullableString(item.source, `packs[${idx}].source`);
    let source: string | null = null;
    if (rawSource !== null) {
      assertPortableText(rawSource, `packs[${idx}].source`);
      const sanitized = sanitizeRemoteSource(rawSource);
      if (!sanitized) throw new PackdeckError(`packs[${idx}].source is not a valid remote source`, "INVALID_USAGE");
      source = sanitized.source;
    } else if (sourceKind !== "local") {
      throw new PackdeckError(`packs[${idx}].source is required for ${sourceKind} packs`, "INVALID_USAGE");
    }

    const commit = expectNullableString(item.commit, `packs[${idx}].commit`);
    if (commit !== null && !SHA_OR_NULL_RE.test(commit)) {
      throw new PackdeckError(`packs[${idx}].commit must be a git commit SHA or null`, "INVALID_USAGE");
    }
    const branch = expectNullableString(item.branch, `packs[${idx}].branch`);
    if (branch !== null) assertPortableText(branch, `packs[${idx}].branch`);
    const defaultBranch = expectNullableString(item.defaultBranch, `packs[${idx}].defaultBranch`);
    if (defaultBranch !== null) assertPortableText(defaultBranch, `packs[${idx}].defaultBranch`);
    const author = expectString(item.author ?? "", `packs[${idx}].author`);
    if (author) assertPortableText(author, `packs[${idx}].author`);
    const sourceSubpath = expectOptionalString(item.sourceSubpath, `packs[${idx}].sourceSubpath`);
    if (sourceSubpath !== undefined) assertPortableText(sourceSubpath, `packs[${idx}].sourceSubpath`);
    const version = expectOptionalString(item.version, `packs[${idx}].version`);
    if (version !== undefined) assertPortableText(version, `packs[${idx}].version`);
    if (item.libraryOnly !== undefined && typeof item.libraryOnly !== "boolean") {
      throw new PackdeckError(`packs[${idx}].libraryOnly must be a boolean`, "INVALID_USAGE");
    }

    if (!Array.isArray(item.skills)) throw new PackdeckError(`packs[${idx}].skills must be a list`, "INVALID_USAGE");
    const skills: PortableSkillSummary[] = item.skills.map((rawSkill, sIdx) => {
      const skill = asPlainObject(rawSkill, `packs[${idx}].skills[${sIdx}]`);
      rejectUnknownKeys(skill, ALLOWED_SKILL_KEYS, `packs[${idx}].skills[${sIdx}]`);
      const name = expectString(skill.name, `packs[${idx}].skills[${sIdx}].name`).trim();
      if (!name) throw new PackdeckError(`packs[${idx}].skills[${sIdx}].name must not be empty`, "INVALID_USAGE");
      assertPortableText(name, `packs[${idx}].skills[${sIdx}].name`);
      const relativePath = expectOptionalString(skill.relativePath, `packs[${idx}].skills[${sIdx}].relativePath`);
      if (relativePath !== undefined) assertPortableText(relativePath, `packs[${idx}].skills[${sIdx}].relativePath`);
      return { name, ...(relativePath !== undefined ? { relativePath } : {}) };
    });

    if (!Array.isArray(item.parts)) throw new PackdeckError(`packs[${idx}].parts must be a list`, "INVALID_USAGE");
    const parts: PortablePartSummary[] = item.parts.map((rawPart, pIdx) => {
      const part = asPlainObject(rawPart, `packs[${idx}].parts[${pIdx}]`);
      rejectUnknownKeys(part, ALLOWED_PART_KEYS, `packs[${idx}].parts[${pIdx}]`);
      const partId = expectString(part.id, `packs[${idx}].parts[${pIdx}].id`);
      const kind = part.kind;
      if (kind !== "hook" && kind !== "server") {
        throw new PackdeckError(`packs[${idx}].parts[${pIdx}].kind must be hook or server`, "INVALID_USAGE");
      }
      const root = expectString(part.root, `packs[${idx}].parts[${pIdx}].root`);
      const config = expectString(part.config, `packs[${idx}].parts[${pIdx}].config`);
      const key = expectString(part.key, `packs[${idx}].parts[${pIdx}].key`);
      const label = expectString(part.label, `packs[${idx}].parts[${pIdx}].label`);
      let hash: string | null;
      let unreadable: string | undefined;
      if (part.hash === null) {
        hash = null;
        unreadable = expectString(part.unreadable, `packs[${idx}].parts[${pIdx}].unreadable`);
        if (!unreadable.trim()) throw new PackdeckError(`packs[${idx}].parts[${pIdx}].unreadable must not be empty`, "INVALID_USAGE");
        assertPortableText(unreadable, `packs[${idx}].parts[${pIdx}].unreadable`);
      } else {
        hash = expectString(part.hash, `packs[${idx}].parts[${pIdx}].hash`);
        if (!SHA256_RE.test(hash)) {
          throw new PackdeckError(`packs[${idx}].parts[${pIdx}].hash must be a 64-character hex SHA-256`, "INVALID_USAGE");
        }
        if (part.unreadable !== undefined) {
          throw new PackdeckError(`packs[${idx}].parts[${pIdx}].unreadable is allowed only when hash is null`, "INVALID_USAGE");
        }
      }
      if (typeof part.refused !== "boolean") {
        throw new PackdeckError(`packs[${idx}].parts[${pIdx}].refused must be a boolean`, "INVALID_USAGE");
      }
      if (part.embedded !== undefined && part.embedded !== true) {
        throw new PackdeckError(`packs[${idx}].parts[${pIdx}].embedded may only be true`, "INVALID_USAGE");
      }
      for (const [field, val] of [["id", partId], ["root", root], ["config", config], ["key", key], ["label", label]] as const) {
        assertPortableText(val, `packs[${idx}].parts[${pIdx}].${field}`);
      }
      return { id: partId, kind, root, config, key, label, hash, ...(unreadable !== undefined ? { unreadable } : {}), refused: part.refused, ...(part.embedded ? { embedded: true as const } : {}) };
    });

    let unsearched: string[] | undefined;
    if (item.unsearched !== undefined) {
      if (!Array.isArray(item.unsearched) || item.unsearched.length === 0) throw new PackdeckError(`packs[${idx}].unsearched must be a list of folders`, "INVALID_USAGE");
      unsearched = item.unsearched.map((folder, fIdx) => {
        const text = expectString(folder, `packs[${idx}].unsearched[${fIdx}]`);
        const problem = portableFolderProblem(text);
        if (problem) throw new PackdeckError(`packs[${idx}].unsearched[${fIdx}] ${problem}`, "INVALID_USAGE");
        return text;
      });
    }

    let unread: PortableUnreadConfig[] | undefined;
    if (item.unread !== undefined) {
      if (!Array.isArray(item.unread) || item.unread.length === 0) throw new PackdeckError(`packs[${idx}].unread must be a list of unreadable files`, "INVALID_USAGE");
      unread = item.unread.map((rawUnread, uIdx) => {
        const entry = asPlainObject(rawUnread, `packs[${idx}].unread[${uIdx}]`);
        rejectUnknownKeys(entry, ALLOWED_UNREAD_KEYS, `packs[${idx}].unread[${uIdx}]`);
        const place = expectString(entry.place, `packs[${idx}].unread[${uIdx}].place`);
        const problem = portableFolderProblem(place);
        if (problem) throw new PackdeckError(`packs[${idx}].unread[${uIdx}].place ${problem}`, "INVALID_USAGE");
        const is = entry.is;
        if (is !== "config" && is !== "manifest" && is !== "folder") {
          throw new PackdeckError(`packs[${idx}].unread[${uIdx}].is must be config, manifest, or folder`, "INVALID_USAGE");
        }
        if (!Array.isArray(entry.kinds) || entry.kinds.length === 0) {
          throw new PackdeckError(`packs[${idx}].unread[${uIdx}].kinds must be a list of hook or server`, "INVALID_USAGE");
        }
        const kinds: PortableUnreadKind[] = entry.kinds.map((kind, kIdx) => {
          if (kind !== "hook" && kind !== "server") {
            throw new PackdeckError(`packs[${idx}].unread[${uIdx}].kinds[${kIdx}] must be hook or server`, "INVALID_USAGE");
          }
          return kind;
        });
        const reason = expectString(entry.reason, `packs[${idx}].unread[${uIdx}].reason`);
        if (!reason.trim()) throw new PackdeckError(`packs[${idx}].unread[${uIdx}].reason must not be empty`, "INVALID_USAGE");
        if (isLocalMachinePath(reason)) throw new PackdeckError(`packs[${idx}].unread[${uIdx}].reason must not contain a local machine path`, "INVALID_USAGE");
        if (reasonNamesLocalState(reason)) throw new PackdeckError(`packs[${idx}].unread[${uIdx}].reason must not reference local-only state files`, "INVALID_USAGE");
        return { place, is, kinds, reason };
      });
    }

    return {
      id,
      source,
      sourceKind,
      ...(sourceSubpath !== undefined ? { sourceSubpath } : {}),
      commit,
      branch,
      defaultBranch,
      author,
      ...(version !== undefined ? { version } : {}),
      ...(item.libraryOnly ? { libraryOnly: true } : {}),
      skills,
      parts,
      ...(unsearched !== undefined ? { unsearched } : {}),
      ...(unread !== undefined ? { unread } : {}),
    };
  });

  const seenProfiles = new Set<string>();
  const seenSlugs = new Map<string, string>();
  const profiles: PortableProfile[] = obj.profiles.map((entry, idx) => {
    const item = asPlainObject(entry, `profiles[${idx}]`);
    rejectUnknownKeys(item, ALLOWED_PROFILE_KEYS, `profiles[${idx}]`);
    const name = expectString(item.name, `profiles[${idx}].name`).trim();
    if (!name) throw new PackdeckError(`profiles[${idx}].name must not be empty`, "INVALID_USAGE");
    if (seenProfiles.has(name)) throw new PackdeckError(`duplicate profile in bundle: ${name}`, "INVALID_USAGE");
    const slug = pluginSlug(name);
    const colliding = seenSlugs.get(slug);
    if (colliding) throw new PackdeckError(`profile ${name} uses the same plugin as ${colliding}`, "INVALID_USAGE");
    seenProfiles.add(name);
    seenSlugs.set(slug, name);

    if (!Array.isArray(item.members)) throw new PackdeckError(`profiles[${idx}].members must be a list`, "INVALID_USAGE");
    const members: PortableProfileMember[] = item.members.map((rawMember, mIdx) => {
      const member = asPlainObject(rawMember, `profiles[${idx}].members[${mIdx}]`);
      rejectUnknownKeys(member, ALLOWED_MEMBER_KEYS, `profiles[${idx}].members[${mIdx}]`);
      const packId = expectString(member.packId, `profiles[${idx}].members[${mIdx}].packId`).trim();
      if (!packId) throw new PackdeckError(`profiles[${idx}].members[${mIdx}].packId must not be empty`, "INVALID_USAGE");
      assertPortableText(packId, `profiles[${idx}].members[${mIdx}].packId`);
      // Export leaves out what is installed in an agent's own folders; a member naming it would turn on whatever the
      // importing computer keeps under that name.
      if (isInstalledPackId(packId)) {
        throw new PackdeckError(`profiles[${idx}].members[${mIdx}].packId names what one computer has installed, which a portable profile cannot carry`, "INVALID_USAGE");
      }
      const kind = member.kind;
      if (kind !== "skill" && kind !== "hook" && kind !== "agent" && kind !== "mcp" && kind !== "command") {
        throw new PackdeckError(`profiles[${idx}].members[${mIdx}].kind must be skill, hook, agent, mcp, or command`, "INVALID_USAGE");
      }
      const skillName = expectOptionalString(member.skillName, `profiles[${idx}].members[${mIdx}].skillName`);
      const relativePath = expectOptionalString(member.relativePath, `profiles[${idx}].members[${mIdx}].relativePath`);
      const memberId = expectOptionalString(member.memberId, `profiles[${idx}].members[${mIdx}].memberId`);
      const memberName = expectOptionalString(member.memberName, `profiles[${idx}].members[${mIdx}].memberName`);
      if (skillName !== undefined) assertPortableText(skillName, `profiles[${idx}].members[${mIdx}].skillName`);
      if (relativePath !== undefined) assertPortableText(relativePath, `profiles[${idx}].members[${mIdx}].relativePath`);
      if (memberId !== undefined) assertPortableText(memberId, `profiles[${idx}].members[${mIdx}].memberId`);
      if (memberName !== undefined) assertPortableText(memberName, `profiles[${idx}].members[${mIdx}].memberName`);
      return {
        packId,
        kind,
        ...(skillName !== undefined ? { skillName } : {}),
        ...(relativePath !== undefined ? { relativePath } : {}),
        ...(memberId !== undefined ? { memberId } : {}),
        ...(memberName !== undefined ? { memberName } : {}),
      };
    });
    return { name, members };
  });

  const tags: Record<string, string[]> = {};
  for (const [rawKey, rawValue] of Object.entries(rawTags)) {
    const key = rawKey.trim();
    if (!key) throw new PackdeckError("profile bundle tags cannot contain empty keys", "INVALID_USAGE");
    assertPortableText(key, `tags[${key}]`);
    if (!Array.isArray(rawValue)) throw new PackdeckError(`tags[${key}] must be a list of strings`, "INVALID_USAGE");
    const list = rawValue.map((item, idx) => {
      const value = expectString(item, `tags[${key}][${idx}]`);
      assertPortableText(value, `tags[${key}][${idx}]`);
      return value;
    });
    const sorted = sortTagsCanonical(list);
    if (sorted.length > 0) tags[key] = sorted;
  }

  if (obj.excluded !== undefined) {
    const rawExcluded = asPlainObject(obj.excluded, "profile bundle excluded");
    const requiredFlags = ["approvals", "pluginHistory", "state", "codeViews", "localPaths", "accounts"] as const;
    rejectUnknownKeys(rawExcluded, new Set<string>(requiredFlags), "profile bundle excluded");
    for (const flag of requiredFlags) {
      if (rawExcluded[flag] !== true) {
        throw new PackdeckError(`profile bundle excluded.${flag} must be true`, "INVALID_USAGE");
      }
    }
  }

  let omitted: PortableProfileOmitted | undefined;
  if (obj.omitted !== undefined) {
    const rawOmitted = asPlainObject(obj.omitted, "profile bundle omitted");
    rejectUnknownKeys(rawOmitted, ALLOWED_OMITTED_KEYS, "profile bundle omitted");
    const nonNegativeInt = (value: unknown, label: string): number => {
      if (value === undefined) return 0;
      if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
        throw new PackdeckError(`${label} must be a non-negative integer`, "INVALID_USAGE");
      }
      return value;
    };
    omitted = {
      installedPackCount: nonNegativeInt(rawOmitted.installedPackCount, "omitted.installedPackCount"),
      installedMembers: nonNegativeInt(rawOmitted.installedMembers, "omitted.installedMembers"),
      localPackSources: Array.isArray(rawOmitted.localPackSources)
        ? rawOmitted.localPackSources.map((id, idx) => {
            const text = expectString(id, `omitted.localPackSources[${idx}]`);
            assertPortableText(text, `omitted.localPackSources[${idx}]`);
            return text;
          })
        : [],
      localTagKeys: nonNegativeInt(rawOmitted.localTagKeys, "omitted.localTagKeys"),
      localTagValues: nonNegativeInt(rawOmitted.localTagValues, "omitted.localTagValues"),
    };
  }

  return canonicalizeBundle({
    format: PORTABLE_PROFILE_FORMAT,
    version: PORTABLE_PROFILE_VERSION,
    packs,
    profiles,
    tags,
    excluded: excludedFlags(),
    ...(omitted ? { omitted } : {}),
  });
}

function bundleDigest(bundle: PortableProfileBundle): string {
  return sha256(JSON.stringify(canonicalizeBundle(bundle), null, 2) + "\n");
}

function localMemberToPortable(member: ProfileMember): PortableProfileMember {
  return {
    packId: member.packId,
    kind: member.kind ?? "skill",
    ...(member.skillName !== undefined ? { skillName: member.skillName } : {}),
    ...(member.relativePath !== undefined ? { relativePath: member.relativePath } : {}),
    ...(member.memberId !== undefined ? { memberId: member.memberId } : {}),
    ...(member.memberName !== undefined ? { memberName: member.memberName } : {}),
  };
}

function portableMemberToLocal(member: PortableProfileMember): ProfileMember {
  return {
    packId: member.packId,
    ...(member.kind !== "skill" ? { kind: member.kind } : {}),
    ...(member.skillName !== undefined ? { skillName: member.skillName } : {}),
    ...(member.relativePath !== undefined ? { relativePath: member.relativePath } : {}),
    ...(member.memberId !== undefined ? { memberId: member.memberId } : {}),
    ...(member.memberName !== undefined ? { memberName: member.memberName } : {}),
  };
}

function skillSignature(skill: { name: string; relativePath?: string }): string {
  return skill.relativePath ? `${skill.name} (${skill.relativePath})` : skill.name;
}

function mergeMembers(existing: ProfileMember[], incoming: PortableProfileMember[], mode: ImportMode): {
  next: ProfileMember[];
  added: number;
  removed: number;
} {
  const existingKeys = new Set(existing.map((m) => canonicalMemberKey(localMemberToPortable(m))));
  const incomingKeys = new Set(incoming.map((m) => canonicalMemberKey(m)));
  if (mode === "replace") {
    const added = [...incomingKeys].filter((key) => !existingKeys.has(key)).length;
    const removed = [...existingKeys].filter((key) => !incomingKeys.has(key)).length;
    return {
      next: sortMembers(incoming).map(portableMemberToLocal),
      added,
      removed,
    };
  }
  const merged = [...existing];
  let added = 0;
  for (const member of sortMembers(incoming)) {
    const key = canonicalMemberKey(member);
    if (!existingKeys.has(key)) {
      existingKeys.add(key);
      merged.push(portableMemberToLocal(member));
      added += 1;
    }
  }
  return { next: merged, added, removed: 0 };
}

// What a saved profile names that this computer lacks. Switching skips these members only while the profile is off, so
// turning it on here fails naming them until they are added. An installed skill that is gone is not among them: the
// profile turns on without it.
function lackedHere(profile: Profile, packs: PackRecord[]): string[] {
  const present = withoutGoneSkills(profile, packs);
  const skipped = new Set(availableMembers(present, packs, true).members);
  const lacked = availableMembers(present, packs).members.filter((member) => !skipped.has(member));
  return [...new Set(lacked.map((member) =>
    member.skillName !== undefined && packs.some((pack) => pack.id === member.packId) ? `${member.packId} skill ${member.skillName}` : member.packId))].sort(compareText);
}

// What Apply reads from the preview's reading of this computer: for each profile the pairs of packs whose order it
// keeps and the key of each name its pack choices show, and which pack loads the name under each key, or null for none,
// once a profile's members are saved. A name shows one pack's spelling, which a new pack order can change, so Apply
// finds what loads by key.
interface ImportReading {
  kept: Map<string, Array<[string, string]>>;
  keys: Map<string, Map<string, string>>;
  loading?: (members: readonly ProfileMember[]) => Map<string, string | null>;
}

function computeImportPreview(
  home: string,
  bundle: PortableProfileBundle,
  mode: ImportMode,
  reading?: ImportReading,
  folderRoots?: WholeFolderRoots,
): ProfileImportPreview {
  const digest = bundleDigest(bundle);
  const localPacks = loadPacks(home);
  const localPackMap = new Map(localPacks.map((pack) => [pack.id, pack]));
  const localProfiles = loadProfiles(home);
  const localProfileMap = new Map(localProfiles.map((profile) => [profile.name, profile]));
  const localTags = loadTags(home);
  const localApprovals = loadApprovals(home);
  const allowPackageRunners = packageRunnersAllowed(home);

  const referencedBy = new Map<string, Set<string>>();
  for (const profile of bundle.profiles) {
    for (const member of profile.members) {
      const set = referencedBy.get(member.packId) ?? new Set<string>();
      set.add(profile.name);
      referencedBy.set(member.packId, set);
    }
  }

  const localReads = new Map<string, PackPartsRead>();
  const readLocal = (pack: PackRecord): PackPartsRead => {
    const known = localReads.get(pack.id);
    if (known) return known;
    const read = safePackParts(home, pack, allowPackageRunners);
    localReads.set(pack.id, read);
    return read;
  };
  const exportedPackMap = new Map(bundle.packs.map((pack) => [pack.id, pack]));
  if (reading) {
    reading.loading = (members) => new Map([...nameHolders(members, localPackMap, readLocal, localApprovals, exportedPackMap)]
      .map(([key, { holders }]) => [key, holders.find((holder) => holder.loadsNow)?.packId ?? null]));
  }

  const missingPacks: MissingPackPreview[] = [];
  const commitDifferences: CommitDiffPreview[] = [];
  const skillDifferences: SkillDiffPreview[] = [];
  const partDifferences: PartDiffPreview[] = [];
  const executablePartsNeedingApproval: ExecutablePartPreview[] = [];
  const incompleteSearches: string[] = [];
  const exportingUnreadByPack = new Map<string, string[]>();
  // The files and folders this computer could not read that are or may hold a part some profile picks, each with that
  // part's kind.
  const localUnreadPicks = new Map<string, UnreadConfig[]>();
  const seenMissing = new Set<string>();
  const capitalize = (text: string) => (text ? text[0].toUpperCase() + text.slice(1) : text);
  const unreadNotice = (
    packId: string,
    found: UnreadConfig,
    side: "exporting" | "local",
    installed: boolean,
  ): string => {
    const verb = side === "exporting" && !installed ? "may be missing from this bundle" : "could not be compared";
    const who = side === "exporting" ? "the exporting computer" : "this computer";
    return `${capitalize(lostWith(found))} from ${packId} ${verb}; ${who} ${couldNotRead(found)}`;
  };

  for (const pack of bundle.packs) {
    if (pack.unsearched) incompleteSearches.push(`A plugin or part in ${pack.id} may be missing from this bundle; the exporting computer ${unsearchedFolders(pack.unsearched)}`);
    const localPack = localPackMap.get(pack.id);
    if (pack.unread) {
      exportingUnreadByPack.set(
        pack.id,
        pack.unread.map((found) => unreadNotice(pack.id, { ...found, error: found.reason }, "exporting", Boolean(localPack))),
      );
    }
    if (!localPack) {
      seenMissing.add(pack.id);
      missingPacks.push({
        id: pack.id,
        source: pack.source,
        sourceKind: pack.sourceKind,
        commit: pack.commit,
        branch: pack.branch,
        author: pack.author,
        referencedByProfiles: [...(referencedBy.get(pack.id) ?? [])].sort(compareText),
        reason: pack.sourceKind === "local" || pack.source === null ? "local-source-omitted" : "not-installed",
      });
      for (const part of pack.parts) {
        executablePartsNeedingApproval.push({
          id: part.id,
          packId: pack.id,
          kind: part.kind,
          label: part.label,
          config: part.config,
          key: part.key,
          exportedHash: part.hash,
          localHash: null,
          localStatus: "pack-missing",
          refusedReason: part.refused ? "Refused at export under Packdeck's default rules, with package runners off; this computer checks it once the pack is added" : null,
          requiresFreshApproval: true,
        });
      }
      continue;
    }

    if ((pack.commit ?? null) !== (localPack.commit ?? null)) {
      commitDifferences.push({
        id: pack.id,
        exportedCommit: pack.commit ?? null,
        localCommit: localPack.commit ?? null,
        exportedBranch: pack.branch ?? null,
        localBranch: localPack.branch ?? null,
      });
    }

    const exportedSkillKeys = new Map(pack.skills.map((skill) => [skillSignature(skill), skill]));
    const localSkillKeys = new Map(
      localPack.skills.map((skill) => {
        const summary = {
          name: skill.name,
          ...(skill.relativePath ? { relativePath: skill.relativePath.replace(/\\/g, "/") } : {}),
        };
        return [skillSignature(summary), summary];
      }),
    );
    const missingLocally = [...exportedSkillKeys.keys()].filter((k) => !localSkillKeys.has(k)).sort(compareText);
    const extraLocally = [...localSkillKeys.keys()].filter((k) => !exportedSkillKeys.has(k)).sort(compareText);
    if (missingLocally.length > 0 || extraLocally.length > 0) {
      skillDifferences.push({ packId: pack.id, missingLocally, extraLocally });
    }

    const localRead = readLocal(localPack);
    const localParts = localRead.parts;
    const localDigests = portablePartDigests(localParts, packFilesRoot(home, localPack.id));
    const localHashOf = (part: ExecPart): string | null => {
      const digest = localDigests.get(part.id)!;
      return "hash" in digest ? digest.hash : null;
    };
    const exportedPartMap = new Map(pack.parts.map((part) => [part.id, part]));
    const localPartMap = new Map(localParts.map((part) => [part.id, part]));

    if (localRead.unsearched.length > 0) incompleteSearches.push(`A plugin or part in ${pack.id} may not have been compared; this computer ${unsearchedFolders(localRead.unsearched)}`);
    const localUnreadExec = unreadFor(unreadOutsideUnsearched(localRead.unreadConfigs, localRead.unsearched), (kind) => kind === "hook" || kind === "server");
    const packUnread = (pack.unread ?? []).map((found) => ({ ...found, error: found.reason }));
    // A side that could not list a folder or read a settings file of the pack may hold parts there it could not read,
    // so a part only the other side holds is not compared, rather than called missing or extra, when that folder or
    // file could hide it there, or when the side that holds it lists it only because it could not read a manifest.
    const hiders = (folders: readonly string[] | undefined, part: { root: string; config: string }) =>
      (folders ?? []).filter((folder) => folder === UNSHARED_FOLDER || unsearchedHides(folder, part.root, part.config));
    type Shape = { kind: ExecPart["kind"]; root: string; config: string; embedded?: true };
    const unreadHiders = (configs: readonly UnreadSettings[], part: Shape) =>
      configs.filter((found) =>
        found.kinds.includes(part.kind) &&
        (found.place === UNSHARED_FILE || found.place === UNSHARED_FOLDER || unreadConfigHides(found, part.kind, part.root, part.config)));
    // The manifests that the side listing a part could not read, when the part may be listed only because of that.
    const unreadAdders = (configs: readonly UnreadSettings[], part: Shape) =>
      configs.filter((found) =>
        found.is === "manifest" && found.place === UNSHARED_FILE
          ? found.kinds.includes(part.kind) && (part.embedded === true || !readUnderAnyManifest(part.config, false))
          : unreadManifestAdds(found, part.kind, part.root, part.config, part.embedded === true));
    const hiddenHere = (part: PortablePartSummary): { reason: string; status: "not-searched" | "not-read" } | null => {
      const folders = hiders(localRead.unsearched, part);
      const unread = unreadHiders(localUnreadExec, part);
      const adders = unreadAdders(packUnread, part);
      const reasons = [
        ...(folders.length > 0 ? [`this computer ${unsearchedFolders(folders)}`] : []),
        ...unread.map((found) => `this computer ${couldNotRead(found)}`),
        ...adders.map((found) => `the exporting computer ${couldNotRead(found)}`),
      ];
      if (reasons.length === 0) return null;
      const status =
        folders.length > 0 || (adders.length === 0 && unread.length > 0 && unread.every((found) => found.is === "folder" && typeof found.error !== "string"))
          ? "not-searched"
          : "not-read";
      return { reason: reasons.join("; "), status };
    };
    const hiddenThere = (part: ExecPart): string | null => {
      const shape = { kind: part.kind, root: part.root, config: part.config, ...(part.inText ? { embedded: true as const } : {}) };
      const folders = hiders(pack.unsearched, part);
      const unread = unreadHiders(packUnread, shape);
      const adders = unreadAdders(localUnreadExec, shape);
      const reasons = [
        ...(folders.length > 0 ? [`the exporting computer ${unsearchedFolders(folders)}`] : []),
        ...unread.map((found) => `the exporting computer ${couldNotRead(found)}`),
        ...adders.map((found) => `this computer ${couldNotRead(found)}`),
      ];
      return reasons.length > 0 ? reasons.join("; ") : null;
    };
    const onlyExported = [...exportedPartMap.keys()].filter((id) => !localPartMap.has(id)).sort(compareText);
    const onlyLocal = [...localPartMap.keys()].filter((id) => !exportedPartMap.has(id)).sort(compareText);
    const missingParts = onlyExported.filter((id) => hiddenHere(exportedPartMap.get(id)!) === null);
    const extraParts = onlyLocal.filter((id) => hiddenThere(localPartMap.get(id)!) === null);
    const changedHash: PartHashDiff[] = [];
    const notCompared: PartNotCompared[] = [];

    for (const part of pack.parts) {
      const localPart = localPartMap.get(part.id);
      if (!localPart) {
        const hidden = hiddenHere(part);
        if (hidden) notCompared.push({ id: part.id, kind: part.kind, label: part.label, config: part.config, reason: hidden.reason });
        executablePartsNeedingApproval.push({
          id: part.id,
          packId: pack.id,
          kind: part.kind,
          label: part.label,
          config: part.config,
          key: part.key,
          exportedHash: part.hash,
          localHash: null,
          localStatus: hidden ? hidden.status : "pack-missing",
          refusedReason: hidden?.reason ?? "part missing from local pack copy",
          requiresFreshApproval: true,
        });
        continue;
      }
      const localDigest = localDigests.get(localPart.id)!;
      const localHash = localHashOf(localPart);
      const unread = [
        ...("unreadable" in localDigest ? [`this computer could not read its pack files: ${localDigest.unreadable}`] : []),
        ...(part.hash === null ? [`the exporting computer could not read its pack files: ${part.unreadable ?? "no reason given"}`] : []),
      ];
      if (unread.length > 0) {
        notCompared.push({ id: part.id, kind: part.kind, label: localPart.label, config: localPart.config, reason: unread.join("; ") });
      } else if (part.hash !== null && localHash !== null && localHash !== part.hash) {
        changedHash.push({
          id: part.id,
          kind: part.kind,
          label: localPart.label,
          config: localPart.config,
          exportedHash: part.hash,
          localHash,
        });
      }
      const localStatus = classifyLocalPart(localPart, localApprovals);
      executablePartsNeedingApproval.push({
        id: localPart.id,
        packId: pack.id,
        kind: localPart.kind,
        label: localPart.label,
        config: localPart.config,
        key: localPart.key,
        exportedHash: part.hash,
        localHash,
        localStatus,
        refusedReason: localPart.refused,
        requiresFreshApproval: localStatus !== "already-approved-locally",
      });
    }

    for (const extraId of onlyLocal) {
      const localPart = localPartMap.get(extraId)!;
      const unsearchedThere = hiddenThere(localPart);
      if (unsearchedThere) notCompared.push({ id: localPart.id, kind: localPart.kind, label: localPart.label, config: localPart.config, reason: unsearchedThere });
      const localHash = localHashOf(localPart);
      const localStatus = classifyLocalPart(localPart, localApprovals);
      executablePartsNeedingApproval.push({
        id: localPart.id,
        packId: pack.id,
        kind: localPart.kind,
        label: localPart.label,
        config: localPart.config,
        key: localPart.key,
        exportedHash: null,
        localHash,
        localStatus,
        refusedReason: localPart.refused,
        requiresFreshApproval: localStatus !== "already-approved-locally",
      });
    }

    if (missingParts.length > 0 || extraParts.length > 0 || changedHash.length > 0 || notCompared.length > 0) {
      partDifferences.push({
        packId: pack.id,
        missingLocally: missingParts,
        extraLocally: extraParts,
        changedHash,
        notCompared,
      });
    }
  }

  // Members can also reference a pack that was not listed in bundle.packs.
  for (const [packId, names] of [...referencedBy.entries()].sort((a, b) => compareText(a[0], b[0]))) {
    if (localPackMap.has(packId) || seenMissing.has(packId)) continue;
    seenMissing.add(packId);
    missingPacks.push({
      id: packId,
      source: null,
      sourceKind: "local",
      commit: null,
      branch: null,
      author: "",
      referencedByProfiles: [...names].sort(compareText),
      reason: "not-installed",
    });
  }

  const held = loadHeldNames(home);
  const profiles: ProfileImportEntryPreview[] = [];
  const blockedProfiles: string[] = [];
  const packChoices: PackChoice[] = [];
  for (const incoming of bundle.profiles) {
    const bundlePackIds = new Set(incoming.members.map((member) => member.packId));
    const existing = localProfileMap.get(incoming.name);
    const missingPackRefs = [...new Set(incoming.members.map((m) => m.packId).filter((id) => !localPackMap.has(id)))].sort(compareText);
    const missingSkillRefs = [...new Set(
      incoming.members
        .filter((m) => m.kind === "skill" && m.skillName)
        .filter((m) => {
          const localPack = localPackMap.get(m.packId);
          return localPack
            ? !localPack.skills.some(
                (s) => s.name === m.skillName && (!m.relativePath || (s.relativePath ?? "").replace(/\\/g, "/") === m.relativePath),
              )
            : false;
        })
        .map((m) => `${m.packId}:${m.skillName}`),
    )].sort(compareText);
    const missingPartRefs = new Set<string>();
    const uncheckedPartRefs = new Set<string>();
    const unreadPartRefs = new Set<string>();
    for (const member of incoming.members) {
      if (member.kind === "skill") continue;
      const localPack = localPackMap.get(member.packId);
      if (!localPack) continue;
      const read = readLocal(localPack);
      if (memberFound(member, read)) continue;
      const exported = exportedPackMap.get(member.packId);
      const place = memberPlace(member, exported);
      const label = memberLabel(member, exported);
      const kind: PartKind = member.kind === "mcp" ? "server" : member.kind;
      const texts = read.unreadTexts.filter(({ part }) => part.kind === kind);
      // The picked command's or subagent's own file: it is there, so no closed folder or other file is to blame.
      const own = texts.filter((text) => textPicked(member, text));
      const hiding: UnreadConfig[] = own.length > 0 ? own.map(({ found }) => found) : [
        ...unreadOutsideUnsearched(read.unreadConfigs, read.unsearched).filter((found) =>
          found.kinds.includes(kind) &&
          (place === null || unreadConfigHides(found, kind, place.root, place.config))),
        ...read.linkedFolders.filter((found) => unreadMayHold(found, kind, member.packId, member.memberId)),
        ...texts.filter(({ part }) => unreadMayBe(part, member)).map(({ found }) => found),
      ];
      if (hiding.length > 0) localUnreadPicks.set(member.packId, [...(localUnreadPicks.get(member.packId) ?? []), ...hiding.map((found) => ({ ...found, kinds: [kind] }))]);
      const unlisted = own.length === 0 && read.unsearched.some((folder) => place === null || unsearchedHides(folder, place.root, place.config));
      if (unlisted || (hiding.length > 0 && hiding.every((found) => found.is === "folder" && typeof found.error !== "string"))) uncheckedPartRefs.add(label);
      else if (hiding.length > 0) unreadPartRefs.add(label);
      else missingPartRefs.add(label);
    }
    const partRefs = {
      missingPartRefs: [...missingPartRefs].sort(compareText),
      uncheckedPartRefs: [...uncheckedPartRefs].sort(compareText),
      unreadPartRefs: [...unreadPartRefs].sort(compareText),
    };

    if (!existing) {
      const slugOwner = localProfiles.find((profile) => pluginSlug(profile.name) === pluginSlug(incoming.name));
      const created = sortMembers(incoming.members).map(portableMemberToLocal);
      const asked = packChoicesFor(incoming.name, created, bundlePackIds, localPackMap, readLocal, localApprovals, exportedPackMap);
      packChoices.push(...asked.choices);
      reading?.kept.set(incoming.name, asked.keep);
      reading?.keys.set(incoming.name, asked.keys);
      // A new profile holds nothing from this computer's folders, so it keeps no names of theirs.
      const clash = resolvableSkillClashError(incoming.name, created, localPackMap, []);
      const blockReason: ProfileImportEntryPreview["blockReason"] = slugOwner ? "plugin-id" : clash ? "clash" : undefined;
      const blockDetail = slugOwner
        ? `${incoming.name} uses the same plugin as ${slugOwner.name}`
        : clash ?? undefined;
      if (blockReason) blockedProfiles.push(incoming.name);
      profiles.push({
        name: incoming.name,
        action: "create",
        existingOn: false,
        ...(blockReason ? { blockReason, blockDetail } : {}),
        membersAdded: incoming.members.length,
        membersRemoved: 0,
        missingPackRefs,
        missingSkillRefs,
        ...partRefs,
      });
      continue;
    }

    const merged = mergeMembers(existing.members, incoming.members, mode);
    const action = merged.added === 0 && merged.removed === 0 ? "unchanged" : "update";
    // A profile the bundle leaves as it is still gets its choices while it is off, since a pack this computer lacked at
    // an earlier import may have brought a name since; an active one keeps the order it loads with.
    if (action === "update" || !existing.on) {
      const asked = packChoicesFor(incoming.name, merged.next, bundlePackIds, localPackMap, readLocal, localApprovals, exportedPackMap);
      packChoices.push(...asked.choices);
      reading?.kept.set(incoming.name, asked.keep);
      reading?.keys.set(incoming.name, asked.keys);
    }
    const clash = action === "update" ? resolvableSkillClashError(incoming.name, merged.next, localPackMap, held, folderRoots) : null;
    const isActiveUpdate = existing.on && action === "update";
    const blockReason: ProfileImportEntryPreview["blockReason"] = isActiveUpdate ? "active" : clash ? "clash" : undefined;
    const blockDetail = isActiveUpdate
      ? `turn off active profile ${incoming.name} before importing changes`
      : clash ?? undefined;
    if (blockReason) blockedProfiles.push(incoming.name);
    profiles.push({
      name: incoming.name,
      action,
      existingOn: existing.on,
      ...(blockReason ? { blockReason, blockDetail } : {}),
      membersAdded: merged.added,
      membersRemoved: merged.removed,
      missingPackRefs,
      missingSkillRefs,
      ...partRefs,
    });
  }

  let keysToAdd = 0;
  let keysToUpdate = 0;
  let tagCount = 0;
  for (const [key, incomingTags] of Object.entries(bundle.tags)) {
    const existing = localTags[key];
    tagCount += incomingTags.length;
    if (!existing) {
      keysToAdd += 1;
    } else {
      const next = mode === "replace"
        ? sortTagsCanonical(incomingTags)
        : sortTagsCanonical([...existing, ...incomingTags]);
      if (JSON.stringify(next) !== JSON.stringify(sortTagsCanonical(existing))) {
        keysToUpdate += 1;
      }
    }
  }

  const unreadFiles: string[] = [];
  const bundlePackSet = new Set(bundle.packs.map((pack) => pack.id));
  const unreadPackIds = [...new Set([...bundlePackSet, ...localUnreadPicks.keys()])].sort(compareText);
  for (const packId of unreadPackIds) {
    unreadFiles.push(...(exportingUnreadByPack.get(packId) ?? []));
    const localPack = localPackMap.get(packId);
    if (!localPack) continue;
    const read = readLocal(localPack);
    const compared = bundlePackSet.has(packId)
      ? unreadFor(unreadOutsideUnsearched(read.unreadConfigs, read.unsearched), (kind) => kind === "hook" || kind === "server")
      : [];
    for (const found of onePerPlace([...compared, ...(localUnreadPicks.get(packId) ?? [])])) {
      unreadFiles.push(unreadNotice(packId, found, "local", true));
    }
  }

  const warnings: string[] = [
    "Packdeck never auto-fetches missing packs and never auto-approves executable parts.",
  ];
  if (missingPacks.length > 0) {
    warnings.push(`${missingPacks.length} pack(s) are not installed on this computer and will not be fetched automatically.`);
  }
  const freshNeeded = executablePartsNeedingApproval.filter((part) => part.requiresFreshApproval).length;
  if (freshNeeded > 0) {
    warnings.push(`${freshNeeded} executable part(s) require fresh local exact-byte approval on this computer before they can run.`);
  }
  for (const notice of incompleteSearches) warnings.push(`${notice}.`);
  for (const notice of unreadFiles) warnings.push(`${notice}.`);
  for (const entry of profiles) {
    if (entry.blockReason === "clash" && entry.blockDetail) warnings.push(entry.blockDetail);
  }
  if (packChoices.length > 0) {
    warnings.push(`Pick the pack that goes first for ${packChoices.length} set(s) of packs before importing: they bring a slash command, subagent or MCP server by the same name, and a profile uses the part of the pack it reads first.`);
  }
  const activeBlocked = profiles.filter((p) => p.blockReason === "active").map((p) => p.name);
  const slugBlocked = profiles.filter((p) => p.blockReason === "plugin-id").map((p) => p.name);
  if (activeBlocked.length > 0) {
    warnings.push(`Turn off active profile(s) before importing changes into them: ${activeBlocked.join(", ")}.`);
  }
  if (slugBlocked.length > 0) {
    warnings.push(`Profile name(s) conflict with an existing profile's plugin id: ${slugBlocked.join(", ")}.`);
  }

  return {
    format: PORTABLE_PROFILE_FORMAT,
    version: PORTABLE_PROFILE_VERSION,
    mode,
    digest,
    missingPacks,
    commitDifferences,
    skillDifferences,
    partDifferences,
    executablePartsNeedingApproval,
    profiles,
    tags: { keysToAdd, keysToUpdate, tagCount },
    blockedProfiles,
    packChoices,
    incompleteSearches,
    unreadFiles,
    warnings,
    canApply: blockedProfiles.length === 0,
    excluded: excludedFlags(),
  };
}

export function previewPortableProfileImport(
  home: string,
  input: string | unknown,
  options: { mode?: ImportMode; homes?: WholeFolderRoots } = {},
): ProfileImportPreview {
  const mode: ImportMode = options.mode === "replace" ? "replace" : "merge";
  const bundle = parsePortableProfileBundle(input);
  return computeImportPreview(home, bundle, mode, undefined, options.homes);
}

// Imports only profile memberships (always off for newly created profiles) and normalized tags.
// Never fetches packs, never writes approvals.json, and never activates profiles or agent settings.
export function applyPortableProfileImport(
  home: string,
  input: string | unknown,
  options: { mode?: ImportMode; digest?: string; picks?: Record<string, string>; homes?: WholeFolderRoots } = {},
): ImportProfilesResult {
  const mode: ImportMode = options.mode === "replace" ? "replace" : "merge";
  const bundle = parsePortableProfileBundle(input);
  const reading: ImportReading = { kept: new Map(), keys: new Map() };
  const preview = computeImportPreview(home, bundle, mode, reading, options.homes);

  if (options.digest !== undefined && options.digest !== preview.digest) {
    throw new PackdeckError("profile import bundle changed since the preview was shown; preview it again", "CONFLICT");
  }
  if (!preview.canApply) {
    const clash = preview.profiles.find((p) => p.blockReason === "clash" && p.blockDetail);
    if (clash) throw new PackdeckError(clash.blockDetail!, "CONFLICT");
    const activeBlocked = preview.profiles.filter((p) => p.blockReason === "active").map((p) => p.name);
    if (activeBlocked.length > 0) {
      throw new PackdeckError(`turn off active profile(s) before importing changes: ${activeBlocked.join(", ")}`, "REFUSED");
    }
    const slugBlocked = preview.profiles.filter((p) => p.blockReason === "plugin-id").map((p) => p.name);
    throw new PackdeckError(`profile name(s) conflict with an existing profile's plugin id: ${slugBlocked.join(", ")}`, "CONFLICT");
  }
  const picks = options.picks ?? {};
  for (const id of Object.keys(picks)) {
    if (!preview.packChoices.some((choice) => choice.id === id)) throw new PackdeckError(`this import has no pack choice ${id}; preview it again`, "INVALID_USAGE");
  }
  const describeChoice = (choice: PackChoice) => `${choice.profile} (${choice.names.join(", ")}: ${choice.packs.join(" or ")})`;
  const unpicked = preview.packChoices.filter((choice) => picks[choice.id] === undefined);
  if (unpicked.length > 0) throw new PackdeckError(`pick the pack that goes first before importing: ${unpicked.map(describeChoice).join("; ")}`, "REFUSED");
  for (const choice of preview.packChoices) {
    if (!choice.packs.includes(picks[choice.id])) throw new PackdeckError(`${picks[choice.id]} is not one of the packs to pick from for ${describeChoice(choice)}`, "INVALID_USAGE");
  }
  const ordered = (name: string, members: ProfileMember[]) =>
    orderForPicks(name, members, preview.packChoices.filter((choice) => choice.profile === name).map((choice) => ({
      pack: picks[choice.id],
      over: choice.packs.filter((packId) => packId !== picks[choice.id]),
    })), reading.kept.get(name));

  const profiles = loadProfiles(home);
  const packs = loadPacks(home);
  const createdProfiles: string[] = [];
  const updatedProfiles: string[] = [];
  const unchangedProfiles: string[] = [];

  for (const incoming of bundle.profiles) {
    const existing = profiles.find((profile) => profile.name === incoming.name);
    if (!existing) {
      const taken = profiles.find((profile) => pluginSlug(profile.name) === pluginSlug(incoming.name));
      if (taken) throw new PackdeckError(`${incoming.name} uses the same plugin as ${taken.name}`, "CONFLICT");
      const created: Profile = {
        name: incoming.name,
        members: ordered(incoming.name, sortMembers(incoming.members).map(portableMemberToLocal)),
        on: false,
      };
      profiles.push(created);
      createdProfiles.push(incoming.name);
      continue;
    }
    const merged = mergeMembers(existing.members, incoming.members, mode);
    const next = existing.on ? merged.next : ordered(incoming.name, merged.next);
    if (merged.added === 0 && merged.removed === 0 && next.every((member, index) => member === merged.next[index])) {
      unchangedProfiles.push(incoming.name);
      continue;
    }
    existing.members = next;
    updatedProfiles.push(incoming.name);
  }

  if (createdProfiles.length > 0 || updatedProfiles.length > 0) {
    saveProfiles(home, profiles);
  }

  const currentTags = loadTags(home);
  let updatedTagKeys = 0;
  for (const [key, incomingTags] of Object.entries(bundle.tags)) {
    const existing = currentTags[key];
    const next = mode === "replace" || !existing
      ? sortTagsCanonical(incomingTags)
      : sortTagsCanonical([...existing, ...incomingTags]);
    if (!existing || JSON.stringify(next) !== JSON.stringify(sortTagsCanonical(existing))) {
      currentTags[key] = next;
      updatedTagKeys += 1;
    }
  }
  if (updatedTagKeys > 0) {
    saveTags(home, currentTags);
  }

  const effects: string[] = [];
  if (createdProfiles.length > 0) effects.push(`Created ${createdProfiles.length} profile(s) (off): ${createdProfiles.join(", ")}`);
  if (updatedProfiles.length > 0) effects.push(`Updated ${updatedProfiles.length} profile(s): ${updatedProfiles.join(", ")}`);
  if (updatedTagKeys > 0) effects.push(`Updated tags for ${updatedTagKeys} item(s)`);
  for (const choice of preview.packChoices) {
    const picked = picks[choice.id];
    // A pick that leaves an unchanged profile's order as it was writes nothing, and the line says so.
    const already = unchangedProfiles.includes(choice.profile) ? "already " : "";
    const waits = choice.waiting.find((item) => item.pack === picked);
    if (!waits) {
      effects.push(`${choice.profile} ${already}uses ${picked} first for ${choice.names.join(", ")}`);
      continue;
    }
    // The saved order puts the pick first, but its part cannot load yet. A profile naming a pack this computer
    // lacks, the picked pack among them when it waits for the pack, or a skill its library pack lacks here, cannot be
    // turned on at all until that is added, so only a profile that can be turned on has a pack that loads the part meanwhile.
    const saved = profiles.find((profile) => profile.name === choice.profile)!;
    const lacked = lackedHere(saved, packs);
    const reads = `${choice.profile} ${already}reads ${picked} first for ${choice.names.join(", ")}`;
    if (lacked.length > 0) {
      const servers = waits.names.filter((name) => name.startsWith(`${MEMBER_KIND_WORDS.mcp} `));
      const yes = servers.length > 0 ? `, and then ${picked}'s ${servers.join(", ")} loads once it has a yes on this computer` : "";
      effects.push(`${reads}: ${choice.profile} cannot be turned on until ${lacked.join(", ")} ${lacked.length === 1 ? "is" : "are"} on this computer${yes}`);
      continue;
    }
    const loads = reading.loading!(saved.members);
    const keys = reading.keys.get(choice.profile)!;
    const meanwhile = waits.names.map((name) => `${loads.get(keys.get(name)!) ?? "no pack"} loads ${name}`).join(", ");
    effects.push(`${reads}: its ${waits.names.join(", ")} loads once it has a yes on this computer, and until then ${meanwhile}`);
  }
  if (preview.missingPacks.length > 0) effects.push(`Not fetched (${preview.missingPacks.length} missing pack(s)): ${preview.missingPacks.map((p) => p.id).join(", ")}`);
  const freshNeeded = preview.executablePartsNeedingApproval.filter((part) => part.requiresFreshApproval).length;
  if (freshNeeded > 0) effects.push(`Not approved (${freshNeeded} executable part(s) need fresh local exact-byte approval)`);
  effects.push(...preview.incompleteSearches, ...preview.unreadFiles);

  return {
    applied: createdProfiles.length > 0 || updatedProfiles.length > 0 || updatedTagKeys > 0,
    mode,
    digest: preview.digest,
    createdProfiles,
    updatedProfiles,
    unchangedProfiles,
    updatedTagKeys,
    preview,
    effects,
  };
}
