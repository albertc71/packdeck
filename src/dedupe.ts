import { isUtf8 } from "node:buffer";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { agentPluginHooksSchema } from "./agent-plugin-format.ts";
import { approvedNow, loadApprovals, type Approval } from "./approvals.ts";
import { codexAcceptsHooksJsonText } from "./codex-hooks.ts";
import {
  grokCursorFlatFileAccepted,
  grokRunsCursorFlatEntry,
  isCursorShadowedByEarlierGrokJson,
  readGrokAllowManagedHooksOnly,
  readGrokCursorHookEntries,
  stripUtf8Bom,
} from "./grok-cursor-hooks.ts";
import { COPY_HARNESSES, givenHarnesses } from "./copy-switches.ts";
import { frontMatterText, readFrontMatter, SKILL_MD_BYTES } from "./front-matter.ts";
import { HARNESSES, agentName, harnessSpec, loadsSkillAt } from "./harness-registry.ts";
import { closedBy, couldNotOpen, folderEntries, isLeftOut, isShowing, leavingOut, noteSkippedWhileShowing, outermostClosed, whileShowing, type ClosedFolder } from "./closed-folders.ts";
import { isOpenFolder, withPresentAgents } from "./harnesses.ts";
import { antigravityExcludes, antigravityRefusedEntries, buildInstalledInventory, isExactExcludeMatch, normalizePath, readAntigravitySettings, readJsonSettings, skillKey, unknownSetting, type SettingsReader } from "./harness-state.ts";
import { normalizeHookEvent } from "./hook-blocking.ts";
import { plainlyQuoted, readHookHome, unknownHome, withoutComments, type HomeReading, type HookHome } from "./hook-home.ts";
import { antigravityPluginStates, type AntigravityPluginInspection, type AntigravityPluginState, resolveManifestSubpath, resolveWithinPlugin } from "./native-plugins.ts";
import { insideRoot, insideSource, isPluginSlug, linkedTargets, lstatOrAbsent, packFilesRoot, pluginSlug, readRegularBytes, readRegularText, resolveHarnessHomes, skillLinkName, skillNameKey } from "./paths.ts";
import { ANTIGRAVITY_EVENTS, antigravityHookGrouped, askedProgram, CODEX_EVENTS, COMMAND_SKILL_FILE_RE, COMMANDS_RECORD, firstLineProgram, gateFrontMatter, installedAt, isSafeRelativeCommandPath, packParts, PARTS_RECORD, PLAIN_WORD, readCommandRecord, ROOT_WORD, targetEntry, withoutQuestion, type Inventory } from "./plugin-parts.ts";
import type { PlannedFile, PlannedSkills } from "./planned-skills.ts";
import { parkedNames } from "./plugin-writes.ts";
import { profileOwnFile } from "./quarantine.ts";
import { resolveLinks } from "./resolve-links.ts";
import { DISK, type FolderView } from "./returned-skills.ts";
import { discoverSkills, isGone, linksBefore, type DiscoverOptions } from "./skills.ts";
import { collectingSettingsErrors, type inventorySkills, entrySettingsText, isWholePackMember, loadEntityQuarantine, loadPacks, loadProfiles, loadSettings, loadState, packageRunnersAllowed, PackdeckError, pluginSkills, readableQuarantine, readingLibrary, readSwitches, settingsRead, unreadInLibrary, unreadSetting, SWITCHES_FILE, PROFILES_FILE, readProfiles, readState, STATE_FILE } from "./store.ts";
import { inStorePackage, spawnSyncOutsidePackage } from "./store-package.ts";
import { assignmentValue, hasDottedTableConflict, parseTomlHookLayout, readTomlTableBooleans, tomlStringArrayItems, type TomlHookLayout } from "./toml-edit.ts";
import type { EntityQuarantineEntry, GrokDedupeMode, HarnessId, Homes, InstalledCopy, PackRecord, Profile, QuarantineEntry, SkillRecord, SkillSwitch, StateFile } from "./types.ts";

export type DedupeKind = "skill" | "hook" | "agent";
export type CopyHarness = (typeof COPY_HARNESSES)[number];

export interface CanonicalIdentity {
  realPath: string | null;
  sha256: string;
  // Beside the identity of the script a hook starts, the identity of the words that start it.
  asWritten?: string;
  // The name of the file one of the person's own hooks starts.
  fileName?: string;
  // A settings hook that starts that script directly, by its full path and with nothing beside the command that could
  // change whether or where it runs, so it runs whenever the agent's shell finds the program its first line names.
  starts?: true;
  // For a script a plugin starts through a program: what a settings hook that starts the same script directly is compared
  // by. A plugin can still run a script from a removed pack, so its own bytes and pinned program must identify it.
  startedDirectly?: string;
  isSymlink: boolean;
  symlinkTarget?: string;
}

export interface HookMeta {
  event: string;
  matcher: string;
  hookType: string;
  target: string;
}

export interface DedupeItem {
  id: string;
  kind: DedupeKind;
  name: string;
  root: string;
  sourceKind: "root" | "profile";
  profileName?: string;
  slug?: string;
  partId?: string;
  skillKey?: string;
  // The published skill whose front matter declares this hook, which runs only while that skill is in use.
  declaredBySkill?: string;
  path: string;
  identity: CanonicalIdentity;
  // What Claude Code alone compares this hook by, where its shell reads a path that the other agents' shells may not.
  claudeIdentity?: CanonicalIdentity;
  disabledIn?: HarnessId[];
  targetHarnesses?: HarnessId[];
  hookMeta?: HookMeta;
  // For a pack hook that can ask for its script's program first: that program, the identity of a settings hook that
  // starts the same script directly, and the plain command as each agent's file holds it.
  asks?: { program: string; startedDirectly: string; plain: Partial<Record<CopyHarness, string>> };
  // A hook in a published plugin that asks first, compared and named by the command that follows the question.
  asksFirst?: true;
}

export type DedupeWarningCode =
  | "broken-symlink"
  | "symlink-cycle"
  | "unreadable-path"
  | "executable-extension"
  | "grok-compat-agents"
  | "grok-compat-drift"
  | "grok-foreign-plugin"
  | "toml-dotted-compat"
  | "claude-fallback-plugin"
  | "name-collision";

export interface DedupeWarning {
  code: DedupeWarningCode;
  harness?: HarnessId;
  path?: string;
  fixable?: true;
  message: string;
  // The settings the next write turns off, such as compat.cursor.agents.
  settings?: string[];
  // True when dedupe --fix's applied.effects already names this closed folder in plain words.
  inEffects?: true;
}

export interface DedupeOverlap {
  classification: "shadowed" | "active-duplicate" | "symlink-alias";
  harness: HarnessId;
  kind: DedupeKind;
  name: string;
  items: [DedupeItem, DedupeItem];
  fixable?: true;
  sameContent: boolean;
  sameRealPath: boolean;
  detail: string;
  // Set only in the panel snapshot on a skill overlap that packdeck dedupe --fix removes.
  removable?: true;
}

export interface DedupeApplyPreview {
  nextSettings: SettingsReader;
  antigravityMayLoad(slug: string): boolean;
  folders: PlannedSkills;
  // The agents' folders this fix passes over, such as a closed one.
  leftOut: ClosedFolder[];
}

export interface DedupeOmission {
  harness: HarnessId;
  kind: DedupeKind;
  name: string;
  profileName: string;
  slug: string;
  partId?: string;
  skillKey?: string;
  coveredBy: string;
  reason: string;
}

// A profile's hook that stays in the plugin but runs for this agent only where the agent does not find program, since
// coveredBy, a hook in the agent's settings, starts the same script wherever it does.
export interface DedupeStandby extends Omit<DedupeOmission, "skillKey" | "partId"> {
  partId: string;
  program: string;
}

export interface GrokCompatCategories {
  skills: boolean;
  agents: boolean;
  hooks: boolean;
}

export interface GrokCompatState {
  claude: GrokCompatCategories;
  cursor: GrokCompatCategories;
  dottedConflict: boolean;
}

export interface HarnessDedupeSelection {
  harness: HarnessId;
  reads: { skills: string[]; hooks: string[]; agents: string[] };
  activeItems: DedupeItem[];
  emittedProfileItems: DedupeItem[];
  // The skills in the plugins on disk (for Codex, the copy Codex installed), which can still hold switched-off skills
  // when an older Packdeck wrote the plugin without applying library switches or when codex plugin add failed.
  publishedSkills?: string[];
  shadowed: DedupeOverlap[];
  activeDuplicates: DedupeOverlap[];
  symlinkAliases: DedupeOverlap[];
  omissions: DedupeOmission[];
  standbys: DedupeStandby[];
  warnings: DedupeWarning[];
}

export interface GrokFallbackStatus {
  slug: string;
  sources: Array<"profile" | "recorded" | "claude-enabled" | "claude-installed">;
  desired: "enabled" | "disabled";
  inGrokEnabled: boolean;
  inGrokDisabled: boolean;
  foreign?: boolean;
  leaked: boolean;
  fixable?: true;
}

export interface GrokInspectVerification {
  available: boolean;
  grokVersion?: string;
  error?: string;
  duplicateSkills: Array<{ name: string; sources: string[]; collidesWith?: string }>;
  duplicateHooks: Array<{ event: string; matcher: string; target: string; sources: string[] }>;
  duplicateAgents: Array<{ name: string; sources: string[] }>;
  leakedClaudePlugins: string[];
  clean: boolean;
}

export interface DedupeReport {
  grokMode: GrokDedupeMode;
  clean: boolean;
  zeroActiveDuplicates: boolean;
  harnesses: HarnessDedupeSelection[];
  activeDuplicates: DedupeOverlap[];
  shadowed: DedupeOverlap[];
  symlinkAliases: DedupeOverlap[];
  omissions: DedupeOmission[];
  // Only the fallbacks the agents load. Each harness's selection plans the next write, which can differ after a failed install.
  standbys: DedupeStandby[];
  grokFallbacks: GrokFallbackStatus[];
  warnings: DedupeWarning[];
  grokInspect?: GrokInspectVerification;
}

export interface ProfilePluginDedupe {
  omitSkills: Map<string, Set<CopyHarness>>;
  omitHooks: Map<string, Set<CopyHarness>>;
  askHooks: Map<string, Set<CopyHarness>>;
  omitAgents: Map<string, Set<CopyHarness>>;
}

export interface ApplyDedupePlan {
  bySlug: Map<string, ProfilePluginDedupe>;
  // Source file or folder (and any linked target) of the installed copy that caused an omission or standby, keyed by slug, harness, kind and key.
  coveredAt?: Map<string, string[]>;
  grokMode: GrokDedupeMode;
  claudePdSlugs: Set<string>;
  omissions: DedupeOmission[];
  warnings: DedupeWarning[];
  notices: string[];
  installed: InstalledCopy[];
}

export const SKIP_DIRS = new Set([".git", "node_modules", ".trash", ".staging"]);
const MAX_DIR_FILES = 5_000;
const MAX_DIR_BYTES = 32 * 1024 * 1024;
const MAX_FILE_BYTES = 4 * 1024 * 1024;

export const GROK_COMPAT_SECTIONS = ["compat.claude", "compat.cursor"] as const;
export const GROK_COMPAT_KEYS = ["skills", "agents", "hooks"] as const;

// Hook and agent roots per harness. Skill roots come directly from HARNESSES in harness-registry.ts.
export const HOOK_ROOTS: Record<string, string[]> = {
  grok: ["grok", "claude", "cursor"],
  claude: ["claude"],
  codex: ["codex"],
  antigravity: ["gemini"],
  cursor: ["cursor"],
  copilot: ["copilot"],
  kimi: ["kimi", "kimi-code"],
  pi: ["pi"],
  opencode: ["opencode"],
};

export const AGENT_ROOTS: Record<string, string[]> = {
  grok: ["grok", "claude"],
  claude: ["claude"],
  codex: ["codex"],
  antigravity: ["gemini"],
  cursor: ["cursor"],
  copilot: ["copilot"],
  kimi: ["kimi", "kimi-code"],
  pi: ["pi"],
  opencode: ["opencode"],
};

function hashField(hash: ReturnType<typeof createHash>, bytes: Uint8Array): void {
  hash.update(`${bytes.byteLength}:`).update(bytes);
}

function hashText(hash: ReturnType<typeof createHash>, value: string): void {
  hashField(hash, Buffer.from(value, "utf8"));
}

// resolveLinks and the planned view each return paths that are already absolute and normal, so only the letter case Windows
// ignores is left to settle. Every pair of items is compared: resolving them here again would repeat that thousands of
// times, and follow links on disk that the writer is about to replace.
function sameRealPath(left: string | null, right: string | null): boolean {
  if (!left || !right) return false;
  return left === right || (process.platform === "win32" && left.toLowerCase() === right.toLowerCase());
}

type RootScan = { items: DedupeItem[]; warnings: DedupeWarning[]; grokCompat: GrokCompatState };
type FolderHash = { files: string; sha256: string };
type SharedReads = { scans: Map<string, RootScan>; last: Map<string, FolderHash>; next: Map<string, FolderHash> };
let sharedReads: SharedReads | null = null;

// For showing the library only. One rebuild asks for the same scan for hooks, tool servers and the duplicate check, so
// they share it, and a skill folder is hashed again only when a file in it changed since the rebuild before. Apply,
// approvals and every other write run outside during, so they never use what is kept here; the check after apply's own
// write has createSwitchReads.
export function createSharedReads() {
  let hashes = new Map<string, FolderHash>();
  return {
    // work is synchronous, so nothing else in this process runs while the reads are shared.
    // partial is for work that does not meet every folder: what it did not meet stays for the next whole rebuild.
    during<T>(work: () => T, { partial = false }: { partial?: boolean } = {}): T {
      const outer = sharedReads;
      const reads: SharedReads = { scans: new Map(), last: hashes, next: new Map() };
      sharedReads = reads;
      try {
        const result = whileShowing(work);
        // Only folders a whole rebuild met are kept, so nothing is held for a folder that is gone.
        hashes = partial ? new Map([...hashes, ...reads.next]) : reads.next;
        return result;
      } finally {
        sharedReads = outer;
      }
    },
    forget(): void {
      hashes = new Map();
    },
  };
}

type SwitchReads = { known: Map<string, FolderHash>; reuse: boolean };
let switchReads: SwitchReads | null = null;

// For one switch only, made afresh by each apply. The plan before the write reads every skill and notes what it read;
// the check after the write reuses a note only while every file and folder of that skill is the one the plan saw. Undo,
// restore and a check made after a set has committed ask for none of it, so they read every skill themselves.
export function createSwitchReads() {
  const known = new Map<string, FolderHash>();
  const within = <T>(reuse: boolean, work: () => T): T => {
    const outer = switchReads;
    switchReads = { known, reuse };
    try {
      return work();
    } finally {
      switchReads = outer;
    }
  };
  return {
    plan: <T>(work: () => T): T => within(false, work),
    check: <T>(work: () => T): T => within(true, work),
  };
}

// A file changed again within one tick of its file system's clock keeps the same times; the coarsest tick is 2 s.
const SETTLED_NS = 2_000_000_000n;

// One line per file and folder of a skill, or null when a change to one could go unseen: see SETTLED_NS, and a file
// system that keeps no change time or file number.
function treeSignature(entries: ReadonlyArray<{ rel: string; stat: fs.BigIntStats }>): string | null {
  const settled = BigInt(Date.now()) * 1_000_000n - SETTLED_NS;
  const lines: string[] = [];
  for (const { rel, stat } of entries) {
    if (stat.ino === 0n || stat.ctimeNs <= 0n || stat.ctimeNs > settled) return null;
    lines.push(JSON.stringify([stat.isDirectory(), rel, `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`]));
  }
  return lines.sort().join("\n");
}

// The signature of a skill's folders as looked at in the walk and of its files as they are now, or null when there is none.
function noteOf(folders: { rel: string; stat: fs.BigIntStats }[] | null, files: ReadonlyArray<{ rel: string; real: string }>): string | null {
  if (folders === null) return null;
  try {
    const looks = files.map(({ rel, real }) => ({ rel, stat: fs.lstatSync(real, { bigint: true }) }));
    return looks.every(({ stat }) => stat.isFile()) ? treeSignature([...folders, ...looks]) : null;
  } catch {
    // The read that follows names the file it could not open.
    return null;
  }
}

// Changes whenever a file is added, removed, replaced or written, or null when that cannot be told: a file changed too
// recently, or a file system that keeps no change time. The change time is what an edit cannot hide by restoring the
// size and the modified time.
function filesSignature(files: ReadonlyArray<{ rel: string; real: string }>): string | null {
  const settled = BigInt(Date.now()) * 1_000_000n - SETTLED_NS;
  const lines: string[] = [];
  try {
    for (const { rel, real } of files) {
      const stat = fs.statSync(real, { bigint: true });
      if (stat.ctimeNs <= 0n || stat.ctimeNs > settled) return null;
      lines.push(JSON.stringify([rel, real]), `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`);
    }
  } catch {
    // The read that follows names the file it could not open.
    return null;
  }
  return lines.join("\n");
}

// A file a hook starts directly may be a copy of a pack's script, which its bytes tell, or an installed program, which
// its path tells: one file can be many programs, and Packdeck writes a program by the path it found. Two of the person's
// own hooks need the same file name too: pyenv writes one shim under every program's name, some of which end in .py, so
// neither the bytes nor an ending tells two programs from two copies of one script. A copy the person renamed goes unmarked.
export function sameContent(left: CanonicalIdentity, right: CanonicalIdentity): boolean {
  const twoNames = left.fileName !== undefined && right.fileName !== undefined && left.fileName !== right.fileName;
  return !twoNames && (left.sha256 === right.sha256 || (left.asWritten ?? left.sha256) === (right.asWritten ?? right.sha256));
}

const identityIn = (harness: HarnessId, item: DedupeItem) => (harness === "claude" ? item.claudeIdentity : undefined) ?? item.identity;

function sameContentIn(harness: HarnessId, left: DedupeItem, right: DedupeItem): boolean {
  return sameContent(identityIn(harness, left), identityIn(harness, right));
}

export { normalizeHookEvent };

// What a clash calls a pack's hook. The hook's record carries the same name, so the app can find the hook a clash is about.
export function hookClashName(hook: { event?: string; matcher?: string; command: string }): string {
  return `${normalizeHookEvent(hook.event ?? "")}:${(hook.matcher ?? "").trim() || "*"}:${hook.command.trim()}`;
}

// Agents read "*" and no matcher alike, as every tool. A saved hook reference keeps the two apart.
export function comparableMatcher(matcher: string): string {
  return matcher.trim() === "*" ? "" : matcher.trim();
}

// Splits a POSIX-style command line into words while joining adjacent quoted/unquoted segments
// (such as `"$PLUGIN_ROOT"'/parts/abc/guard.sh'` emitted by posixCommand).
// In a POSIX command a carriage return belongs to the word, even immediately before a line feed.
export function splitShellWords(command: string, options?: { posixBlanks?: boolean }): string[] {
  return quotedShellWords(command, options).map(unquoteShellWord);
}

function shellWord(options?: { posixBlanks?: boolean }): RegExp {
  return options?.posixBlanks ? /(?:(?:"[^"]*"|'[^']*'|[^ \t\n"'])+)/g : /(?:(?:"[^"]*"|'[^']*'|[^\s"'])+)/g;
}

export function quotedShellWords(command: string, options?: { posixBlanks?: boolean }): string[] {
  return command.match(shellWord(options)) ?? [];
}

export function unquoteShellWord(word: string): string {
  return word.replace(/"([^"]*)"|'([^']*)'/g, (_, dq, sq) => dq ?? sq ?? "");
}

// True when a POSIX shell rejects the command for an unclosed single or double quote.
function hasUnclosedPosixQuote(command: string): boolean {
  let quote: "'" | '"' | null = null;
  let wordStart = true;
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i];
    if (quote === "'") {
      if (ch === "'") quote = null;
    } else if (quote === '"') {
      if (ch === '"') quote = null;
      else if (ch === "\\") i += 1;
    } else if (ch === "\\") {
      // A backslash before a newline joins the surrounding words without starting a new one.
      if (command[i + 1] !== "\n") wordStart = false;
      i += 1;
    } else if (wordStart && ch === "#") {
      const end = command.indexOf("\n", i);
      if (end < 0) break;
      i = end;
      wordStart = true;
    } else if (ch === "'" || ch === '"') {
      quote = ch;
      wordStart = false;
    } else {
      wordStart = ch === " " || ch === "\t" || ch === "\n" || ch === ";" || ch === "|" || ch === "&" || ch === "(" || ch === ")" || ch === "<" || ch === ">";
    }
  }
  return quote !== null;
}

// A word as unquoteShellWord gives it, with a \0 before each character that sh may read as more than text, so '*.ts' and
// *.ts compare as two words. Packdeck cannot tell what sh makes of one: it depends on the folder the hook starts in, the
// accounts on the computer or a variable. bash also expands {a,b} and {1..3}, and is sh on macOS and some Linux systems.
// The bash 3.2 of macOS expands ~ after a : in name=a:~/b too, and bash in its own mode, as Git Bash runs, also in name=~/b.
function markedShellWord(word: string, bash = false): string {
  const value = /^[A-Za-z_]\w*(?:\[[^]*?\])?\+?=/.exec(word)?.[0].length ?? Infinity;
  const marked = word.replace(/"([^"]*)"|'([^']*)'|[^"']/gu, (char, double: string | undefined, single: string | undefined, at: number) => {
    if (double !== undefined) return double.replace(/\$(?=[\w@*#?$!{([-])|`/g, "\0$&");
    if (single !== undefined) return single;
    // A $ that names nothing is text, and so is a # or ~ in the middle of a word. A quote before the next / keeps a ~ as
    // text, except that after name= the quote has to come before the next : too.
    const opening = at === 0 ? /^(?:#|~[^"'/]*(?:\/|$))/ : (bash && at === value) || (at > value && word[at - 1] === ":") ? /^~[^"'/:]*(?:[/:]|$)/ : null;
    const text = char === "$" ? !/^\$[\w@*#?$!{(["'-]/.test(word.slice(at)) : "~#".includes(char) && !opening?.test(word.slice(at));
    return text ? char : `\0${char}`;
  });
  // [] and [!] hold nothing to match, and no [ reaches past a slash. {}, {a} and ${a} list nothing.
  const matches = marked.split("/").some((part) => /\0\[(?:\0[!^]|(?!\0[!^]))\0?[^\0]([^]*)/.exec(part)?.[1].includes("\0]"));
  const braced = /(?<!\0\$)\0\{(?!\0\})([^]*)\0\}/.exec(marked.slice(0, marked.lastIndexOf("\0}") + 2))?.[1] ?? "";
  const lists = /\0,|\0[-+\w]\0\.\0\.\0[-+\w]/.test(braced);
  const syntax = `~#*?;&|<>()$\`${matches ? "[]!^-:.=" : ""}${lists ? "{},." : ""}`;
  return marked.replace(/\0([^])/gu, (mark, char: string) => (syntax.includes(char) ? mark : char));
}

const SHELL_KEYWORDS = new Set([
  "if",
  "then",
  "else",
  "elif",
  "fi",
  "for",
  "while",
  "until",
  "do",
  "done",
  "case",
  "esac",
  "eval",
  "export",
  "source",
  "cd",
  "set",
  "unset",
  "exec",
  "{",
  "(",
]);

function hasShellSyntax(
  rawCommand: string,
  platform: NodeJS.Platform,
  comparing: boolean,
): boolean {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < rawCommand.length; i += 1) {
    const ch = rawCommand[i];
    if (inSingle) {
      if (ch === "'") inSingle = false;
      continue;
    }
    if (inDouble) {
      if (ch === '"') {
        inDouble = false;
      } else if (ch === "\\") {
        // splitShellWords does not unescape backslashes inside double quotes. Test Hook hands every POSIX line that has one
        // to the shell, and plainlyQuoted leaves none in a line that is compared.
        if (rawCommand[i + 1] === '"' || platform !== "win32") return true;
      } else if (ch === "`" || ch === "\n" || ch === "\r") {
        return true;
      } else if (platform === "win32" && ch === "%") {
        return true;
      } else if (ch === "$" && rawCommand[i + 1] === "(") {
        return true;
      } else if (ch === "$") {
        const rest = rawCommand.slice(i);
        if (!/^\$(?:\{(?:CLAUDE_|GROK_|CURSOR_)?PLUGIN_ROOT\}|(?:CLAUDE_|GROK_|CURSOR_)?PLUGIN_ROOT(?![A-Za-z0-9_]))/.test(rest)) {
          return true;
        }
      }
      continue;
    }
    if (ch === "\\") {
      // POSIX backslashes escape the following character (spaces, quotes, metacharacters), which splitShellWords cannot parse.
      if (platform !== "win32" || rawCommand[i + 1] === '"') return true;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      continue;
    }
    if (
      ch === "|" || ch === "&" || ch === ";" || ch === ">" || ch === "<" || ch === "`"
      || ch === "\n" || ch === "\r" || ch === "*" || ch === "?" || ch === "[" || ch === "]"
      || ch === "(" || ch === ")" || ch === "{" || ch === "}"
    ) {
      return true;
    }
    if (ch === "#" && (i === 0 || (comparing && platform !== "win32" ? /[ \t]/ : /\s/).test(rawCommand[i - 1]))) {
      return true;
    }
    if (platform === "win32" && (ch === "%" || ch === "^" || ch === "!")) {
      return true;
    }
    if (ch === "$") {
      const rest = rawCommand.slice(i);
      if (rest.startsWith("$(")) return true;
      if (!/^\$(?:\{(?:CLAUDE_|GROK_|CURSOR_)?PLUGIN_ROOT\}|(?:CLAUDE_|GROK_|CURSOR_)?PLUGIN_ROOT(?![A-Za-z0-9_]))/.test(rest)) {
        return true;
      }
    }
  }
  if (inSingle || inDouble) return true;
  const words = splitShellWords(rawCommand, { posixBlanks: platform !== "win32" });
  if (words.length === 0) return true;
  if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(words[0])) return true;
  if (SHELL_KEYWORDS.has(words[0])) return true;
  return false;
}

export function needsShellExecution(rawCommand: string, platform: NodeJS.Platform = process.platform): boolean {
  return hasShellSyntax(rawCommand, platform, false);
}

// Whether a POSIX shell reads a word, quotes removed, as splitShellWords gives it: outside quotes only the characters
// Packdeck's emitter leaves unquoted, so no escape, variable or ~, and inside double quotes no variable and no
// backslash before `, ", \ or a line end.
function literalShellWord(word: string): boolean {
  for (const [, double, , bare] of word.matchAll(/"([^"]*)"|'([^']*)'|([^"']+)/g)) {
    if ((bare !== undefined && !PLAIN_WORD.test(bare)) || (double !== undefined && /\$|\\([`"\\\n]|$)/.test(double))) return false;
  }
  return true;
}

function normalizeHookTarget(hookType: string, target: string): string {
  const collapsed = target.trim().replace(/\s+/g, " ");
  if (hookType !== "command" || !collapsed) return collapsed;
  const tokens = splitShellWords(collapsed);
  if (tokens.length === 0) return collapsed;
  // Packdeck's hook emitter resolves bare commands on PATH to their full executable path; normalize
  // bare program names the same way so a user hook like "echo hi" matches "/usr/bin/echo hi".
  const first = tokens[0];
  const resolved = !first.includes("/") && !first.includes("\\") ? installedAt(first) : null;
  const normalizedFirst = resolved ?? first;
  return [normalizedFirst, ...tokens.slice(1)].join(" ");
}

// The words of a hook command as a POSIX shell gives them, spaces inside quotes and the bounds between words kept, with
// the program path in the forward-slash spelling Packdeck's emitter writes on Windows, which reads either separator.
// Null unless the whole command is literal: shell syntax such as a glob, a variable or an escape gives words that cannot
// be read from here, so the hook is compared as written. A shell splits words only at spaces and tabs, so any other
// space outside quotes, such as a no-break space, stays inside a written word, which the literal check then refuses.
function windowsComparisonWords(target: string): string | null {
  const written = target.match(/(?:"[^"]*"|'[^']*'|[^ \t"'])+/g);
  if (!written || needsShellExecution(target, "win32") || !written.every(literalShellWord)) return null;
  const [first, ...rest] = splitShellWords(target.trim());
  return JSON.stringify([normalizeProgramPath(first), ...rest]);
}

// The words of a POSIX hook command when the shell passes every word literally without expansion,
// preserving argument boundaries, mid-word # after non-blank whitespace, and U+00A0 for emission deduplication.
function posixComparisonWords(target: string): string | null {
  if (hasShellSyntax(target, "linux", true)) return null;
  const written = quotedShellWords(target, { posixBlanks: true });
  if (!written.length || written.some((word) => markedShellWord(word).includes("\0"))) return null;
  const [first, ...rest] = splitShellWords(target, { posixBlanks: true });
  return JSON.stringify([normalizeProgramPath(first), ...rest]);
}

// The words of any other POSIX hook command, with what sh reads in them left marked.
function posixWrittenWords(target: string): string {
  const [first = "", ...rest] = quotedShellWords(target, { posixBlanks: true }).map((word) => markedShellWord(word));
  return JSON.stringify([normalizeProgramPath(first), ...rest]);
}

// The links of a program's folder are followed, since /bin and /usr/bin are one folder on many systems, but not the
// program's own link, since one file can be many programs told apart by the name that starts it. Windows paths are only
// respelled: looking up a share that is away can take minutes there.
function normalizeProgramPath(token: string): string {
  const resolved = !token.includes("/") && !token.includes("\\") ? installedAt(token) : null;
  const program = resolved ?? token;
  if (process.platform === "win32") return program.replaceAll("\\", "/");
  if (!path.isAbsolute(program)) return program;
  try {
    return path.join(resolveLinks(path.dirname(program)), path.basename(program));
  } catch {
    return program;
  }
}

export function normalizeLauncher(launcher: readonly string[] | null | undefined): string[] {
  if (!launcher || launcher.length === 0) return [];
  return [normalizeProgramPath(launcher[0]), ...launcher.slice(1)];
}

// The writer gives each pack root its own parts folder. Keep that distinction in arguments without
// tying the comparison to the absolute plugin path or any one agent's spelling of the plugin root.
export function qualifyPackHookWords(words: readonly string[], alias: string): string[] {
  return words.map((word) => word.replaceAll(ROOT_WORD, `${ROOT_WORD}/parts/${alias}`));
}

function explicitComparisonWords(argv: readonly string[]): string {
  const [first, ...rest] = argv;
  return JSON.stringify([normalizeProgramPath(first), ...rest]);
}

// Installed hook ids are built from this identity. CLI references and older tags depend on its spelling of a program path.
export function canonicalHookIdentity(
  event: string,
  matcher: string,
  hookType: string,
  target: string,
  realPath: string | null = null,
  scriptBytes?: Buffer | null,
  scriptArgs = "",
): CanonicalIdentity {
  return hookIdentity(false, event, matcher, hookType, target, realPath, scriptBytes, scriptArgs);
}

// The identity deduplication compares hooks by, preserving Windows separator equivalence and POSIX argument boundaries.
export function comparableHookIdentity(
  event: string,
  matcher: string,
  hookType: string,
  target: string,
  realPath: string | null = null,
  scriptBytes?: Buffer | null,
  scriptArgs = "",
  scriptArgv?: readonly string[] | null,
  commandArgv?: readonly string[] | null,
  scriptLauncher?: readonly string[] | null,
): CanonicalIdentity {
  return hookIdentity(true, event, matcher, hookType, target, realPath, scriptBytes, scriptArgs, scriptArgv, commandArgv, scriptLauncher);
}

function hookIdentity(
  comparable: boolean,
  event: string,
  matcher: string,
  hookType: string,
  target: string,
  realPath: string | null = null,
  scriptBytes?: Buffer | null,
  scriptArgs = "",
  scriptArgv?: readonly string[] | null,
  commandArgv?: readonly string[] | null,
  scriptLauncher?: readonly string[] | null,
): CanonicalIdentity {
  const normEvent = normalizeHookEvent(event);
  const normMatcher = comparable ? comparableMatcher(matcher) : matcher.trim();
  const normType = (hookType || "command").trim().toLowerCase();
  // The readers below follow no backslash. homeWrittenOut has respelled those in most lines, and this leaves such a line as
  // it is, but Loadout gives a line as it is written when it knows no home folder.
  const posixTarget = comparable && normType === "command" && process.platform !== "win32" ? plainlyQuoted(target, true) : null;
  const words =
    comparable && normType === "command"
      ? commandArgv && commandArgv.length > 0
        ? explicitComparisonWords(commandArgv)
        : posixTarget === null
          ? windowsComparisonWords(target)
          : posixComparisonWords(posixTarget)
      : null;
  const digest = (bytes: Buffer | null | undefined): string => {
    const hash = createHash("sha256");
    hashText(hash, "packdeck-hook-v1");
    hashText(hash, normEvent);
    hashText(hash, normMatcher);
    hashText(hash, normType);
    if (bytes) {
      hashText(hash, "script-bytes");
      hashField(hash, bytes);
      if (comparable && scriptArgv) {
        if (scriptLauncher !== undefined && scriptLauncher !== null) {
          hashText(hash, "launcher");
          hashText(hash, JSON.stringify(scriptLauncher));
        }
        hashText(hash, "argv");
        hashText(hash, JSON.stringify(scriptArgv));
      } else {
        hashText(hash, scriptArgs.trim().replace(/\s+/g, " "));
      }
    } else if (words) {
      hashText(hash, "words");
      hashText(hash, words);
    } else {
      hashText(hash, "target");
      hashText(hash, posixTarget === null ? normalizeHookTarget(normType, target) : posixWrittenWords(posixTarget));
    }
    return hash.digest("hex");
  };
  return { realPath, sha256: digest(scriptBytes), ...(scriptBytes && words ? { asWritten: digest(null) } : {}), isSymlink: false };
}

function fileDigest(bytes: Buffer): string {
  const hash = createHash("sha256");
  hashText(hash, "packdeck-file-v1");
  hashField(hash, bytes);
  return hash.digest("hex");
}

export function canonicalFileIdentity(
  filePath: string,
  warnings: DedupeWarning[],
  harness?: HarnessId,
): CanonicalIdentity | null {
  let isSymlink = false;
  let symlinkTarget: string | undefined;
  let realPath: string | null = null;
  try {
    const lstat = fs.lstatSync(filePath);
    isSymlink = lstat.isSymbolicLink();
    realPath = resolveLinks(filePath);
    if (isSymlink) symlinkTarget = realPath;
    const stat = fs.statSync(realPath);
    if (!stat.isFile()) {
      pushWarningOnce(warnings, { code: "unreadable-path", harness, path: filePath, message: `${filePath} is not a regular file` });
      return null;
    }
    if (stat.size > MAX_FILE_BYTES) {
      pushWarningOnce(warnings, { code: "unreadable-path", harness, path: filePath, message: `${filePath} exceeds the deduplication file size limit` });
      return null;
    }
    return { realPath, sha256: fileDigest(fs.readFileSync(realPath)), isSymlink, ...(symlinkTarget ? { symlinkTarget } : {}) };
  } catch (error) {
    pushLinkWarning(warnings, filePath, error, harness, isSymlink);
    return null;
  }
}

function skillDigest<T extends { rel: string }>(files: T[], read: (item: T, remaining: number) => PlannedFile | null, tooLarge?: () => void): string | null {
  const hash = createHash("sha256");
  hashText(hash, "packdeck-skill-v1");
  let totalBytes = 0;
  let chunk: Buffer | undefined;
  for (const item of files) {
    const source = read(item, MAX_DIR_BYTES - totalBytes);
    if (!source) return null;
    const size = "size" in source ? source.size : source.bytes.length;
    totalBytes += size;
    if (totalBytes > MAX_DIR_BYTES) {
      tooLarge?.();
      return null;
    }
    hashText(hash, item.rel);
    if ("bytes" in source) hashField(hash, source.bytes);
    else {
      hash.update(`${size}:`);
      streamPlainFile(source.from, size, chunk ??= Buffer.allocUnsafe(65_536), (slice) => hash.update(slice));
    }
  }
  return hash.digest("hex");
}

export function canonicalSkillIdentity(
  directory: string,
  warnings: DedupeWarning[],
  harness?: HarnessId,
  baseRoot?: string,
  // Where a link in a folder a switch moved led before it.
  ledTo: (file: string) => string = (file) => file,
  boundary?: string,
  planned?: PlannedSkills,
): CanonicalIdentity | null {
  const view = planned ?? DISK;
  let isSymlink = false;
  let symlinkTarget: string | undefined;
  let realRoot: string;
  try {
    if (baseRoot) {
      const base = path.resolve(baseRoot);
      const full = path.resolve(directory);
      const rel = path.relative(base, full);
      const steps = rel && !rel.startsWith("..") && !path.isAbsolute(rel) ? rel.split(path.sep).filter(Boolean) : [];
      let current = base;
      for (const step of steps) {
        current = path.join(current, step);
        if (view.isLink(current)) {
          isSymlink = true;
          break;
        }
      }
    } else if (view.isLink(directory)) {
      isSymlink = true;
    }
    realRoot = view.real(directory);
    if (boundary !== undefined && !insideRoot(realRoot, [boundary])) {
      pushWarningOnce(warnings, { code: "unreadable-path", harness, path: directory, message: `${directory} links outside the plugin copy` });
      return null;
    }
    if (isSymlink) symlinkTarget = realRoot;
    if (!view.stat(realRoot).isDirectory()) {
      pushWarningOnce(warnings, { code: "unreadable-path", harness, path: directory, message: `${directory} is not a directory` });
      return null;
    }
  } catch (error) {
    if (planned) throw error;
    pushLinkWarning(warnings, directory, error, harness, isSymlink);
    return null;
  }

  const files: Array<{ rel: string; real: string; full: string; isSymlink: boolean }> = [];
  const activeAncestors = new Set<string>([normalizePath(realRoot)]);
  let incomplete = false;
  const parked = parkedNames();
  // Null once the skill is reached through a link, holds one or has a folder that cannot be listed: it is then read in full.
  let looks: { rel: string; stat: fs.BigIntStats }[] | null = !planned && switchReads && !isSymlink && realRoot === path.resolve(directory) ? [] : null;

  const walk = (dir: string, prefix: string): void => {
    if (incomplete) return;
    let entries: ReturnType<FolderView["list"]>;
    try {
      // Looked at before it is listed, so an entry added after the listing changes what the next look sees.
      looks?.push({ rel: prefix, stat: fs.lstatSync(dir, { bigint: true }) });
      entries = view.list(dir);
    } catch (error) {
      if (planned) throw error;
      looks = null;
      if (boundary !== undefined) incomplete = true;
      pushWarningOnce(warnings, { code: "unreadable-path", harness, path: dir, message: `${dir} could not be listed (${(error as NodeJS.ErrnoException)?.code ?? "error"})` });
      return;
    }
    for (const entry of entries) {
      if (incomplete) return;
      if (SKIP_DIRS.has(entry.name) || parked.has(entry.name)) continue;
      const full = path.join(dir, entry.name);
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        const key = normalizePath(full);
        activeAncestors.add(key);
        walk(full, rel);
        activeAncestors.delete(key);
      } else if (entry.isFile()) {
        files.push({ rel, real: full, full, isSymlink: false });
        if (files.length > MAX_DIR_FILES) {
          incomplete = true;
          pushWarningOnce(warnings, { code: "unreadable-path", harness, path: directory, message: `${directory} exceeds the deduplication file count limit` });
          return;
        }
      } else if (entry.isSymbolicLink()) {
        looks = null;
        let target: string;
        let stat: ReturnType<FolderView["stat"]>;
        try {
          target = view.real(ledTo(full));
          if (boundary !== undefined && !insideRoot(target, [boundary])) {
            pushWarningOnce(warnings, { code: "unreadable-path", harness, path: full, message: `${full} links outside the plugin copy` });
            continue;
          }
          stat = view.stat(target);
        } catch (error) {
          if (planned && !isGone(error) && (error as NodeJS.ErrnoException).code !== "ELOOP") throw error;
          if (boundary !== undefined) incomplete = true;
          pushLinkWarning(warnings, full, error, harness);
          continue;
        }
        if (stat.isDirectory()) {
          const key = normalizePath(target);
          if (activeAncestors.has(key)) {
            pushWarningOnce(warnings, { code: "symlink-cycle", harness, path: full, message: `${full} forms a symbolic link cycle` });
            continue;
          }
          activeAncestors.add(key);
          walk(target, rel);
          activeAncestors.delete(key);
        } else if (stat.isFile()) {
          files.push({ rel, real: target, full, isSymlink: true });
          if (files.length > MAX_DIR_FILES) {
            incomplete = true;
            pushWarningOnce(warnings, { code: "unreadable-path", harness, path: directory, message: `${directory} exceeds the deduplication file count limit` });
            return;
          }
        }
      }
    }
  };

  walk(realRoot, "");
  // A closed folder, or one whose SKILL.md is a link that leads nowhere, shows no SKILL.md here. Two such skills can look
  // the same though they differ, and a profile would then be written without one of them and not say so.
  if (incomplete || !files.some((file) => file.rel === "SKILL.md")) return null;

  files.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
  // Taken before the files are read, so a write during the read leaves a signature the next look does not match.
  const noted = noteOf(looks, files);
  const previous = noted === null || !switchReads?.reuse ? undefined : switchReads.known.get(realRoot);
  if (previous && previous.files === noted) return { realPath: realRoot, sha256: previous.sha256, isSymlink };
  // A disk signature can cover a linked skill too, but only if every file in its resolved walk is still on disk.
  const signature = sharedReads && !files.some(({ real }) => planned?.replaces(real)) ? filesSignature(files) : null;
  const known = signature === null ? undefined : sharedReads?.next.get(realRoot) ?? sharedReads?.last.get(realRoot);
  if (known && known.files === signature) {
    sharedReads?.next.set(realRoot, known);
    return { realPath: realRoot, sha256: known.sha256, isSymlink, ...(symlinkTarget ? { symlinkTarget } : {}) };
  }
  const sha256 = skillDigest(files, (item) => {
    try {
      return planned?.file(item.real) ?? { bytes: fs.readFileSync(item.real) };
    } catch (error) {
      if (planned) throw error;
      pushLinkWarning(warnings, item.full, error, harness, item.isSymlink);
      return null;
    }
  }, () => pushWarningOnce(warnings, { code: "unreadable-path", harness, path: directory, message: `${directory} exceeds the deduplication total byte limit` }));
  if (!sha256) return null;
  if (signature !== null) sharedReads?.next.set(realRoot, { files: signature, sha256 });
  if (noted !== null && switchReads && !switchReads.reuse) switchReads.known.set(realRoot, { files: noted, sha256 });
  return {
    realPath: realRoot,
    sha256,
    isSymlink,
    ...(symlinkTarget ? { symlinkTarget } : {}),
  };
}

// Splits a bare TOML scalar line (such as "true # keep") into its trimmed scalar value and trailing comment suffix.
export function tomlScalarParts(raw: string): { value: string; suffix: string } {
  const match = /^([^#\r\n]*?)([ \t]*#[^\r\n]*)?$/.exec(raw.trimEnd());
  return { value: (match?.[1] ?? raw).trim(), suffix: match?.[2] ?? "" };
}

// Grok Build enables Claude and Cursor compatibility by default unless config.toml sets a flag to false
// (via [compat.claude]/[compat.cursor] tables, dotted keys, or inline tables, respecting TOML key boundaries).
function readGrokCompatStateFromText(text: string): GrokCompatState {
  const base: GrokCompatState = {
    claude: { skills: true, agents: true, hooks: true },
    cursor: { skills: true, agents: true, hooks: true },
    dottedConflict: false,
  };
  if (!text) return base;
  base.dottedConflict = hasDottedGrokCompat(text);

  const resolve = (map: Record<string, boolean>): GrokCompatCategories => {
    const enabled = map.enabled ?? true;
    return {
      skills: enabled && (map.skills ?? true),
      agents: enabled && (map.agents ?? true),
      hooks: enabled && (map.hooks ?? true),
    };
  };

  return {
    claude: resolve(readTomlTableBooleans(text, ["compat", "claude"], false, true)),
    cursor: resolve(readTomlTableBooleans(text, ["compat", "cursor"], false, true)),
    dottedConflict: base.dottedConflict,
  };
}

// The installed scan and every saved profile that holds a file each read it, and one line about it is enough.
function pushWarningOnce(warnings: DedupeWarning[] | undefined, warning: DedupeWarning): void {
  if (!warnings) return;
  if (warnings.some((existing) => existing.code === warning.code && existing.path === warning.path && existing.message === warning.message)) return;
  warnings.push(warning);
}

// Only a link whose target does not exist (ENOENT or ENOTDIR) is broken; any other error, such as EACCES or ELOOP,
// means the target could not be read.
function pushLinkWarning(
  warnings: DedupeWarning[] | undefined,
  target: string,
  error: unknown,
  harness?: HarnessId,
  isSymlink = true,
): void {
  const broken = isSymlink && isGone(error);
  const code = (error as NodeJS.ErrnoException)?.code;
  pushWarningOnce(warnings, {
    code: broken ? "broken-symlink" : "unreadable-path",
    harness,
    path: target,
    message: broken ? `${target} is a broken symbolic link` : `${target} could not be read (${code ?? "error"})`,
  });
}

function switchedOffSkills(home: string, warnings: DedupeWarning[]): QuarantineEntry[] {
  return readableQuarantine(home, (record, error) => pushWarningOnce(warnings, {
    code: "unreadable-path",
    path: record,
    message: `${record} could not be read (${error.message}), so skills were compared as if Packdeck had moved none of their folders`,
  }));
}

function lstatIf(target: string): fs.Stats | undefined {
  if (isLeftOut(target)) return undefined;
  try {
    return fs.lstatSync(target, { throwIfNoEntry: false });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOTDIR" || isShowing()) return undefined;
    throw error;
  }
}

export function grokPolicyFiles(homes: Homes): string[] {
  return [
    path.join(homes.grok, "config.toml"),
    path.join(homes.grok, "managed_config.toml"),
    path.join(homes.grok, "requirements.toml"),
    ...(homes.grokSystem
      ? [
          path.join(homes.grokSystem, "requirements.toml"),
          path.join(homes.grokSystem, "managed_config.toml"),
        ]
      : []),
  ];
}

function readGrokConfigText(grokConfigPath: string, warnings?: DedupeWarning[], _within?: string, readSettings?: SettingsReader): string {
  const lstat = lstatIf(grokConfigPath);
  if (!lstat) return readSettings?.(grokConfigPath) ?? "";
  try {
    const stat = fs.statSync(grokConfigPath);
    if (!stat.isFile()) {
      unreadSetting(grokConfigPath, new Error("not a regular file"));
      pushWarningOnce(warnings, { code: "unreadable-path", harness: "grok", path: grokConfigPath, message: `${grokConfigPath} is not a regular file` });
      return "";
    }
    return readSettings ? readSettings(grokConfigPath) : readRegularText(grokConfigPath);
  } catch (error) {
    unreadSetting(grokConfigPath, error);
    pushLinkWarning(warnings, grokConfigPath, error, "grok", lstat.isSymbolicLink());
    return "";
  }
}

export function readGrokCompatState(grokConfigPath: string, warnings?: DedupeWarning[], within?: string, readSettings?: SettingsReader): GrokCompatState {
  const text = readGrokConfigText(grokConfigPath, warnings, within, readSettings);
  const unknown = () => ({
    claude: { skills: false, agents: false, hooks: false },
    cursor: { skills: false, agents: false, hooks: false },
    dottedConflict: false,
  });
  if (!text && unreadInLibrary(grokConfigPath)) return unknown();
  return settingsRead(grokConfigPath, () => readGrokCompatStateFromText(text), unknown);
}

// A dotted key (claude.skills = false under [compat]), inline table ([compat] claude = { ... } or compat = { ... }),
// array-of-tables ([[compat.claude]]), or duplicate [compat.claude]/[compat.cursor] header cannot be safely edited
// by appending or mutating a plain [compat.claude]/[compat.cursor] table header in TOML.
export function hasDottedGrokCompat(text: string): boolean {
  return hasDottedTableConflict(text, ["compat", "claude"]) || hasDottedTableConflict(text, ["compat", "cursor"]);
}

export function harnessReads(
  harness: HarnessId,
  grokMode: GrokDedupeMode,
  grokCompat?: GrokCompatState,
): { skills: string[]; hooks: string[]; agents: string[] } {
  const spec = HARNESSES.find((item) => item.id === harness);
  const rawSkills = [...(spec?.reads ?? [])];
  const rawHooks = [...(HOOK_ROOTS[harness] ?? [])];
  const rawAgents = [...(AGENT_ROOTS[harness] ?? [])];
  if (harness !== "grok") {
    return { skills: rawSkills, hooks: rawHooks, agents: rawAgents };
  }
  const compat = grokCompat ?? {
    claude: { skills: grokMode !== "disable-compat", agents: grokMode !== "disable-compat", hooks: grokMode !== "disable-compat" },
    cursor: { skills: grokMode !== "disable-compat", agents: grokMode !== "disable-compat", hooks: grokMode !== "disable-compat" },
    dottedConflict: false,
  };
  const skills = rawSkills.filter((root) => (root !== "claude" || compat.claude.skills) && (root !== "cursor" || compat.cursor.skills));
  const hooks = rawHooks.filter((root) => (root !== "claude" || compat.claude.hooks) && (root !== "cursor" || compat.cursor.hooks));
  // Grok 2.0.15 still discovers ~/.claude/agents even when [compat.claude] agents = false, so keep "claude"
  // visible when omitting duplicate plugin agents for Grok.
  const agents = rawAgents;
  return { skills, hooks, agents };
}

// Pure Layer 2 selector: classifies standalone overlaps and decides which profile items must be omitted
// for one harness so no active root item or earlier profile item is ever emitted twice.
export function selectHarnessDedupe(
  harness: HarnessId,
  grokMode: GrokDedupeMode,
  rootItems: readonly DedupeItem[],
  profileItems: readonly DedupeItem[],
  grokCompat?: GrokCompatState,
): HarnessDedupeSelection {
  return selectHarnessDedupeInternal(harness, grokMode, rootItems, profileItems, grokCompat).selection;
}

function selectHarnessDedupeInternal(
  harness: HarnessId,
  grokMode: GrokDedupeMode,
  rootItems: readonly DedupeItem[],
  profileItems: readonly DedupeItem[],
  grokCompat?: GrokCompatState,
): { selection: HarnessDedupeSelection; covers: Map<DedupeOmission | DedupeStandby, DedupeItem> } {
  const reads = harnessReads(harness, grokMode, grokCompat);
  const activeItems: DedupeItem[] = [];
  const emittedProfileItems: DedupeItem[] = [];
  const shadowed: DedupeOverlap[] = [];
  const activeDuplicates: DedupeOverlap[] = [];
  const symlinkAliases: DedupeOverlap[] = [];
  const omissions: DedupeOmission[] = [];
  const standbys: DedupeStandby[] = [];
  const warnings: DedupeWarning[] = [];
  const covers = new Map<DedupeOmission | DedupeStandby, DedupeItem>();

  const everyCopy = harnessSpec(harness)?.loadsEveryCopy;

  const rootOrderFor = (kind: DedupeKind): string[] =>
    kind === "skill" ? reads.skills : kind === "hook" ? reads.hooks : reads.agents;

  for (const kind of ["skill", "hook", "agent"] as const) {
    const order = rootOrderFor(kind);
    const activeForKind: DedupeItem[] = [];

    for (const rootId of order) {
      const candidates = rootItems.filter(
        (item) => item.kind === kind && item.root === rootId && !item.disabledIn?.includes(harness),
      );
      for (const item of candidates) {
        if (kind === "hook") {
          // Hooks combine across all visible roots: a matching entry in two roots runs twice.
          for (const prior of activeForKind) {
            const realMatch = sameRealPath(prior.identity.realPath, item.identity.realPath);
            const contentMatch = sameContentIn(harness, prior, item);
            if (realMatch) {
              symlinkAliases.push({
                classification: "symlink-alias",
                harness,
                kind,
                name: item.name,
                items: [prior, item],
                sameContent: contentMatch,
                sameRealPath: true,
                detail: `${item.path} and ${prior.path} resolve to the same hook target`,
              });
            }
            if (realMatch || contentMatch) {
              activeDuplicates.push({
                classification: "active-duplicate",
                harness,
                kind,
                name: item.name,
                items: [prior, item],
                sameContent: contentMatch,
                sameRealPath: realMatch,
                detail: `Hook ${item.name} is active in both ${prior.root} and ${item.root} for ${harness} (2x hook execution)`,
              });
            }
          }
          activeForKind.push(item);
          continue;
        }

        // Skills and agents follow standalone precedence: a higher-precedence root shadows the same name.
        const realPrior = activeForKind.find((prior) => sameRealPath(prior.identity.realPath, item.identity.realPath));
        const namePrior = activeForKind.find((prior) => prior.name.toLowerCase() === item.name.toLowerCase());
        const contentPrior = activeForKind.find((prior) => prior.identity.sha256 === item.identity.sha256);

        if (realPrior) {
          symlinkAliases.push({
            classification: "symlink-alias",
            harness,
            kind,
            name: item.name,
            items: [realPrior, item],
            sameContent: realPrior.identity.sha256 === item.identity.sha256,
            sameRealPath: true,
            detail: `${item.path} and ${realPrior.path} resolve to the same path`,
          });
        }

        if (everyCopy && kind === "skill") {
          // Folders that resolve to one place load once; any other copy loads as well, whatever holds its name already.
          if (realPrior) continue;
          if (namePrior) {
            activeDuplicates.push({
              classification: "active-duplicate",
              harness,
              kind,
              name: item.name,
              items: [namePrior, item],
              sameContent: namePrior.identity.sha256 === item.identity.sha256,
              sameRealPath: false,
              detail: `${agentName(harness)} loads every copy of a skill: ${item.name} loads from ${namePrior.root} and from ${item.root}`,
            });
            activeForKind.push(item);
            continue;
          }
        }

        if (namePrior) {
          const sameReal = sameRealPath(namePrior.identity.realPath, item.identity.realPath);
          shadowed.push({
            classification: "shadowed",
            harness,
            kind,
            name: item.name,
            items: [namePrior, item],
            sameContent: namePrior.identity.sha256 === item.identity.sha256,
            sameRealPath: sameReal,
            detail: `${namePrior.root} shadows ${sameReal ? "symlinked " : ""}${item.root} for ${kind} ${item.name} in ${harness}`,
          });
          continue;
        }

        if (realPrior) {
          activeDuplicates.push({
            classification: "active-duplicate",
            harness,
            kind,
            name: item.name,
            items: [realPrior, item],
            sameContent: true,
            sameRealPath: true,
            detail: `Symlinked ${kind} ${item.name} in ${item.root} aliases ${realPrior.name} in ${realPrior.root} and loads under both names in ${harness}`,
          });
          activeForKind.push(item);
          continue;
        }

        if (contentPrior) {
          activeDuplicates.push({
            classification: "active-duplicate",
            harness,
            kind,
            name: item.name,
            items: [contentPrior, item],
            sameContent: true,
            sameRealPath: false,
            detail: `${kind} ${item.name} in ${item.root} has identical content to ${contentPrior.name} in ${contentPrior.root} and loads twice in ${harness}`,
          });
        }
        activeForKind.push(item);
      }
    }

    activeItems.push(...activeForKind);

    const emittedForKind: DedupeItem[] = [];
    const profileCandidates = profileItems.filter(
      (item) => item.kind === kind && (!item.targetHarnesses || item.targetHarnesses.includes(harness)),
    );
    for (const item of profileCandidates) {
      const sameIdentity = (prior: DedupeItem) =>
        sameRealPath(prior.identity.realPath, item.identity.realPath) || sameContentIn(harness, prior, item);
      const rootCover = activeForKind.find(sameIdentity);
      // The writer gives an agent one skill of a name from a profile, the first it holds, and names each other one with
      // where both are from. An omission here would keep a later one from the writer, so it is passed on even when it reads
      // the same, and it covers no copy of itself. Two links to one skill are one skill, which no renaming could tell apart.
      const holder = kind === "skill" && !rootCover
        ? emittedForKind.find((prior) => prior.slug === item.slug && skillNameKey(prior.name) === skillNameKey(item.name))
        : undefined;
      if (holder && !sameRealPath(holder.identity.realPath, item.identity.realPath)) continue;
      const sameProfileCover = !rootCover
        ? emittedForKind.find((prior) => prior.slug === item.slug && sameIdentity(prior))
        : undefined;
      const identical = rootCover ?? sameProfileCover;
      if (identical) {
        const omission: DedupeOmission = {
          harness,
          kind,
          name: item.name,
          profileName: item.profileName ?? "",
          slug: item.slug ?? "",
          ...(item.partId ? { partId: item.partId } : {}),
          ...(item.skillKey ? { skillKey: item.skillKey } : {}),
          coveredBy: identical.id,
          reason: identical.sourceKind === "root"
            ? `${harness} already loads identical ${kind} ${identical.name} from ${identical.root}`
            : `${harness} already receives identical ${kind} ${identical.name} in profile ${identical.profileName ?? identical.root}`,
        };
        omissions.push(omission);
        if (identical.sourceKind === "root") covers.set(omission, identical);
        continue;
      }

      const { asks } = item;
      const started = asks?.plain[harness as CopyHarness] === undefined ? undefined : activeForKind.find((prior) => {
        const identity = identityIn(harness, prior);
        return identity.starts && identity.sha256 === asks.startedDirectly;
      });
      if (asks && started) {
        const standby: DedupeStandby = {
          harness,
          kind,
          name: item.name,
          profileName: item.profileName ?? "",
          slug: item.slug ?? "",
          partId: item.partId!,
          coveredBy: started.id,
          program: asks.program,
          reason: `${harness} starts the same script from ${started.root} wherever it finds ${asks.program}`,
        };
        standbys.push(standby);
        if (started.sourceKind === "root") covers.set(standby, started);
      }

      // Separate enabled profiles stay faithful to their own members (Packdeck surfaces profile overlap
      // via clashes). What is written for an agent is not always loaded there, so runDedupeCheck keeps such a
      // pair of skills or agents only where the agent loads both plugins, and reads hooks from the plugins.
      const otherProfileMatch = emittedForKind.find((prior) => prior.slug !== item.slug && sameIdentity(prior));
      if (otherProfileMatch) {
        const realMatch = sameRealPath(otherProfileMatch.identity.realPath, item.identity.realPath);
        activeDuplicates.push({
          classification: "active-duplicate",
          harness,
          kind,
          name: item.name,
          items: [otherProfileMatch, item],
          sameContent: sameContent(otherProfileMatch.identity, item.identity),
          sameRealPath: realMatch,
          detail: `Profile ${item.profileName ?? item.slug ?? ""} emits the same ${kind} ${item.name} as profile ${otherProfileMatch.profileName ?? otherProfileMatch.slug ?? ""} for ${harness}`,
        });
      }

      if (kind !== "hook") {
        const differentNameCollision = activeForKind.find(
          (prior) => prior.name.toLowerCase() === item.name.toLowerCase(),
        );
        if (differentNameCollision) {
          warnings.push({
            code: "name-collision",
            harness,
            path: item.path,
            message: `${harness}: ${kind} ${item.name} in profile ${item.profileName ?? item.slug ?? ""} has different content from ${differentNameCollision.root} (${differentNameCollision.path}); both will be visible under qualified names`,
          });
        }
      }
      emittedForKind.push(item);
      emittedProfileItems.push(item);
    }
  }

  return {
    selection: {
      harness,
      reads,
      activeItems,
      emittedProfileItems,
      shadowed,
      activeDuplicates,
      symlinkAliases,
      omissions,
      standbys,
      warnings,
    },
    covers,
  };
}

export interface GrokPdGuardInput {
  profiles: readonly { slug: string; on: boolean }[];
  recordedSlugs: readonly string[];
  claudeEnabledPdSlugs: readonly string[];
  foreignGrokSlugs: readonly string[];
  currentlyEnabledInGrok?: readonly string[];
}

// Pure Layer 4 planner: ensures every active Packdeck profile and every Claude-enabled pd-* slug
// (excluding foreign unmanaged Grok folders) has an explicit enabled or disabled decision in Grok.
export function planGrokPdGuard(input: GrokPdGuardInput): Map<string, boolean> {
  const result = new Map<string, boolean>();
  const foreign = new Set(input.foreignGrokSlugs);
  // A copy Packdeck set aside is on record too, under a name that is no plugin's.
  const recorded = new Set(input.recordedSlugs.filter(isPluginSlug));
  const claudePd = new Set(input.claudeEnabledPdSlugs.filter(isPluginSlug));
  const currentEnabled = new Set(input.currentlyEnabledInGrok ?? []);

  for (const profile of input.profiles) {
    if (foreign.has(profile.slug)) continue;
    if (profile.on) {
      result.set(profile.slug, true);
    } else if (recorded.has(profile.slug) || claudePd.has(profile.slug) || currentEnabled.has(profile.slug)) {
      result.set(profile.slug, false);
    }
  }
  for (const slug of recorded) {
    if (!result.has(slug) && !foreign.has(slug)) result.set(slug, false);
  }
  for (const slug of claudePd) {
    if (!result.has(slug) && !foreign.has(slug)) result.set(slug, false);
  }
  return result;
}

// Reads all pd-* plugin slugs that Claude Code currently enables or installs, so Grok cannot fall through to them.
export function readClaudePdPlugins(claudeHome: string): { enabled: Set<string>; installed: Set<string> } {
  const enabled = new Set<string>();
  const installed = new Set<string>();
  const explicitlyFalse = new Set<string>();

  for (const settingsFile of [path.join(claudeHome, "settings.json"), path.join(claudeHome, "settings.local.json")]) {
    if (!readingLibrary() && !fs.existsSync(settingsFile)) continue;
    try {
      const parsed: Record<string, unknown> = readingLibrary() ? readJsonSettings(settingsFile) : JSON.parse(readRegularText(settingsFile));
      // Local settings can override the main file, so an earlier enablement cannot survive an unreadable override.
      if (unreadInLibrary(settingsFile)) enabled.clear();
      if (parsed?.enabledPlugins && typeof parsed.enabledPlugins === "object") {
        for (const [id, value] of Object.entries(parsed.enabledPlugins)) {
          const slug = id.split("@")[0];
          if (!isPluginSlug(slug)) continue;
          if (value === true) {
            enabled.add(slug);
            explicitlyFalse.delete(slug);
          } else if (value === false) {
            enabled.delete(slug);
            explicitlyFalse.add(slug);
          }
        }
      }
    } catch {
      // Unreadable Claude settings are surfaced as a warning during scanRootItems.
    }
  }

  const installedFile = path.join(claudeHome, "plugins", "installed_plugins.json");
  if (fs.existsSync(installedFile)) {
    try {
      const parsed = JSON.parse(readRegularText(installedFile)) as { plugins?: Record<string, unknown> };
      if (parsed?.plugins && typeof parsed.plugins === "object") {
        for (const id of Object.keys(parsed.plugins)) {
          const slug = id.split("@")[0];
          if (!isPluginSlug(slug)) continue;
          if (!explicitlyFalse.has(slug)) installed.add(slug);
        }
      }
    } catch {
      // Malformed installed_plugins.json leaves no installed pd-* guesses.
    }
  }

  return { enabled, installed };
}

const HOOK_INTERPRETERS = new Set(["sh", "bash", "zsh", "node", "python", "python3", "pwsh", "powershell"]);

export function interpreterName(token: string): string | null {
  const base = path.basename(token).toLowerCase().replace(/\.(?:exe|cmd|bat)$/i, "");
  return HOOK_INTERPRETERS.has(base) ? base : null;
}

export function isInterpreterName(token: string): boolean {
  return interpreterName(token) !== null;
}

function readJsonSafe(
  filePath: string,
  warnings: DedupeWarning[],
  harness?: HarnessId,
  within?: string,
  planned?: PlannedSkills,
  opts?: { strictUtf8?: boolean; stripBom?: boolean; accept?: (text: string, parsed: Record<string, unknown>) => boolean; onBytes?: (bytes: Buffer) => void },
): Record<string, unknown> | null {
  const lstat = planned ? undefined : within !== undefined ? lstatIf(filePath) : fs.lstatSync(filePath, { throwIfNoEntry: false });
  if (!planned && !lstat) return null;
  let text: string;
  try {
    const source = planned?.textAt(filePath) ?? filePath;
    if (opts?.strictUtf8) {
      const bytes = typeof source === "string" ? readRegularBytes(source) : source;
      if (!isUtf8(bytes)) {
        pushWarningOnce(warnings, { code: "unreadable-path", harness, path: filePath, message: `${filePath} is not valid UTF-8` });
        return null;
      }
      opts.onBytes?.(bytes);
      text = bytes.toString("utf8");
    } else {
      text = typeof source === "string" ? readRegularText(source) : source.toString("utf8");
    }
  } catch (error) {
    if (planned && !isGone(error)) throw error;
    if (lstat) pushLinkWarning(warnings, filePath, error, harness, lstat.isSymbolicLink());
    return null;
  }
  if (opts?.stripBom) text = stripUtf8Bom(text);
  try {
    const raw = JSON.parse(text);
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    const obj = raw as Record<string, unknown>;
    if (opts?.accept && !opts.accept(text, obj)) return null;
    return obj;
  } catch (error) {
    pushWarningOnce(warnings, { code: "unreadable-path", harness, path: filePath, message: `${filePath} is not valid JSON (${(error as Error).message})` });
    return null;
  }
}

function extractHooksFromObject(
  obj: Record<string, unknown>,
  rootId: string,
  filePath: string,
  items: DedupeItem[],
  baseDir: string,
  hookHome?: HookHome,
  pluginRoot?: string,
  fromPlugin = pluginRoot !== undefined,
  anyLauncher = false,
  readScript?: ScriptReader,
  onItem?: (item: DedupeItem, info: { event: string; flatEntry: boolean; entry: Record<string, unknown> }) => void,
): void {
  const hooksVal = obj.hooks;
  if (!hooksVal || typeof hooksVal !== "object" || Array.isArray(hooksVal)) return;
  let index = 0;
  const pushHook = (event: string, matcher: string, record: Record<string, unknown>, flatEntry: boolean, group?: Record<string, unknown>): void => {
    const hookType = typeof record.type === "string" ? record.type : typeof record.url === "string" ? "http" : "command";
    const command = typeof record.command === "string" ? record.command : undefined;
    const explicitArgs = Array.isArray(record.args)
      ? record.args.filter((item): item is string => typeof item === "string")
      : undefined;
    const written = command !== undefined
      ? (explicitArgs && explicitArgs.length > 0 ? [command, ...explicitArgs].join(" ") : command)
      : typeof record.url === "string"
        ? record.url
        : "";
    const rawTarget = fromPlugin ? withoutQuestion(written) : written;
    if (!rawTarget) return;
    const expandRoot = (value: string): string =>
      pluginRoot
        ? value
            .replaceAll("${CLAUDE_PLUGIN_ROOT}", () => pluginRoot)
            .replaceAll("${PLUGIN_ROOT}", () => pluginRoot)
            .replace(/\$PLUGIN_ROOT(?![A-Za-z0-9_])/g, () => pluginRoot)
        : value;
    const expandedTarget = expandRoot(rawTarget);
    const explicitArgv = hookType === "command" && command !== undefined && explicitArgs !== undefined
      ? [expandRoot(command), ...explicitArgs.map(expandRoot)]
      : null;
    const within = fromPlugin ? pluginRoot : undefined;
    const plain = group !== undefined && alwaysRuns(Object.entries(group), Object.entries(record));
    const identityWith = (home?: HomeReading) => writtenHookIdentity({ event, matcher, hookType, target: expandedTarget, argv: explicitArgv }, baseDir, { within, anyLauncher, home, plain, readScript });
    const reading = hookHome?.({ command, sourceFile: filePath, env: record.env, shell: record.shell, explicitArgv: explicitArgv !== null });
    const everywhere = reading?.everywhere, claude = rootId === "claude" ? reading?.claude : null;
    const identity = identityWith(everywhere);
    const name = `${normalizeHookEvent(event)}:${matcher || "*"}:${rawTarget.trim()}`;
    const item: DedupeItem = {
      id: `root:${rootId}:hook:${index++}:${identity.sha256.slice(0, 12)}`,
      kind: "hook",
      name,
      root: rootId,
      sourceKind: "root",
      path: filePath,
      identity,
      ...(claude && claude !== everywhere ? { claudeIdentity: identityWith(claude) } : {}),
      ...(rawTarget !== written ? { asksFirst: true } : {}),
      hookMeta: { event: normalizeHookEvent(event), matcher: matcher.trim(), hookType, target: rawTarget.trim() },
    };
    onItem?.(item, { event, flatEntry, entry: flatEntry ? record : (group ?? record) });
    items.push(item);
  };
  for (const [event, value] of Object.entries(hooksVal as Record<string, unknown>)) {
    const groups = Array.isArray(value) ? value : [];
    for (const entry of groups) {
      if (!entry || typeof entry !== "object") continue;
      const rec = entry as Record<string, unknown>;
      const matcher = typeof rec.matcher === "string" ? rec.matcher : "";
      if (Array.isArray(rec.hooks)) {
        for (const inner of rec.hooks) {
          if (inner && typeof inner === "object") pushHook(event, matcher, inner as Record<string, unknown>, false, rec);
        }
      } else if (typeof rec.command === "string" || typeof rec.url === "string") {
        pushHook(event, matcher, rec, true);
      }
    }
  }
}

function antigravityGroup(group: unknown): group is Record<string, unknown> {
  return !!group && typeof group === "object" && !Array.isArray(group);
}

export function enabledAntigravityGroup(group: unknown): group is Record<string, unknown> {
  return antigravityGroup(group) && group.enabled !== false;
}

// The events agy plugin validate 1.6.4 names for hooks.json, in Antigravity's own form and in the Agent Plugins 1.1.0 form.
// Antigravity ignores a hook on any other, so it runs from no place.
// A session of agy 1.6.4 took a name in its own form in any letter case and one in an Agent Plugins file only as spelled
// here. Neither took one with "_", "-" or a space, so normalizeHookEvent, which drops the first two, cannot decide this.
const ANTIGRAVITY_EVENTS_BY_LOWER = new Map([...ANTIGRAVITY_EVENTS].map((event) => [event.toLowerCase(), event]));
const AGENT_PLUGIN_RUNS = new Set(["SessionStart", "UserPromptSubmit", "PreToolUse", "PostToolUse", "Stop"]);

export function antigravityRuns(event: string): boolean {
  return ANTIGRAVITY_EVENTS_BY_LOWER.has(event.toLowerCase());
}

function antigravityField(record: unknown, field: string): unknown {
  if (!antigravityGroup(record)) return undefined;
  // Go decodes these scalar fields case-insensitively and leaves the previous value alone on null.
  return Object.entries(record).findLast(([key, value]) => key.toLowerCase() === field && value !== null)?.[1];
}

function antigravityCommandRejection(handler: unknown, at: string, flat = false): string | undefined {
  const type = antigravityField(handler, "type");
  if (type === "http") return `${at}: HTTP hooks are not supported`;
  if (type != null && type !== "" && type !== "command") return undefined;
  const command = antigravityField(handler, "command");
  if (typeof command === "string" && command !== "") return undefined;
  if (command !== undefined && typeof command !== "string") return `${at}: command must be a string`;
  return flat ? `${at}: put a command directly in the entry, not inside a hooks list` : `${at}: a command is required`;
}

// In agy 1.6.5 a malformed supported handler rejects the whole file, even inside a disabled group.
// This detects confirmed rejections, not every setting the agent might validate or every hook that can run.
export function antigravityGroupRejection(doc: Record<string, unknown>): string | undefined {
  for (const [name, group] of Object.entries(doc)) {
    const at = JSON.stringify(name);
    if (Array.isArray(group)) return `${at}: put the event inside a named hook group`;
    if (!antigravityGroup(group)) continue;
    const enabled = antigravityField(group, "enabled");
    if (enabled != null && typeof enabled !== "boolean") return `${at}: enabled must be true or false`;
    for (const [event, entries] of Object.entries(group)) {
      const canonical = ANTIGRAVITY_EVENTS_BY_LOWER.get(event.toLowerCase());
      if (!canonical || !Array.isArray(entries)) continue;
      const grouped = antigravityHookGrouped(canonical);
      for (const [i, entry] of entries.entries()) {
        const slot = `${at} ${event}[${i}]`;
        const handlers = antigravityField(entry, "hooks");
        if (grouped && Array.isArray(handlers)) {
          for (const [j, handler] of handlers.entries()) {
            const reason = antigravityCommandRejection(handler, `${slot}.hooks[${j}]`);
            if (reason) return reason;
          }
        } else if (!grouped) {
          const reason = antigravityCommandRejection(entry, slot, Array.isArray(handlers));
          if (reason) return reason;
        }
      }
    }
  }
  return undefined;
}

// Codex 0.180.0 lists a hook in its hooks.json only inside a group ({ matcher?, hooks: [...] }) on one of its own
// events, spelled exactly so, and ignores flat entries and any other event name.
export function codexRuns(event: string, flatEntry = false): boolean {
  return !flatEntry && CODEX_EVENTS.has(event);
}

function runHooks(group: object, runs: (event: string, flat?: boolean) => boolean): Record<string, unknown> {
  return Object.fromEntries(Object.entries(group).flatMap(([event, value]) =>
    !runs(event) ? [] : [[event, Array.isArray(value) ? value.filter((entry) => runs(event, !Array.isArray((entry as { hooks?: unknown } | null)?.hooks))) : value]]));
}

// agy plugin validate 1.6.4 reads a hooks.json with a $schema only as an Agent Plugins file whose plugin.json declares
// the same version, and then only its "hooks" map, where "enabled" is an event it ignores and turns nothing off. It skips
// the file with any other $schema, even Antigravity's own.
export function antigravityCopyHooks(declared: Record<string, unknown>, manifest: Record<string, unknown> | null) {
  if (declared.$schema === undefined) {
    return Object.values(declared).filter(antigravityGroup).map((group) => ({
      enabled: enabledAntigravityGroup(group), events: runHooks(group, antigravityRuns),
    }));
  }
  if (declared.$schema !== agentPluginHooksSchema(manifest ?? {})) return [];
  const events = runHooks(Object(declared.hooks), (event) => AGENT_PLUGIN_RUNS.has(event));
  return [{ enabled: true, events }];
}

// Antigravity keeps a separate event map under each hook id. The other plugins share one under "hooks".
export function pluginHooks(
  declared: Record<string, unknown>, manifest: Record<string, unknown> | null, file: string, pluginRoot: string, harness: CopyHarness, slug: string, anyLauncher = false, readScript?: ScriptReader,
): DedupeItem[] {
  const items: DedupeItem[] = [];
  const groups = harness === "antigravity" ? antigravityCopyHooks(declared, manifest) : [{ enabled: true, events: declared.hooks }];
  for (const { enabled, events } of groups) {
    if (enabled) extractHooksFromObject({ hooks: events }, `published:${slug}`, file, items, path.dirname(file), undefined, pluginRoot, true, anyLauncher, readScript);
  }
  return items;
}

function boundedFolderView(realRoot: string, warn: (place: string) => void): FolderView {
  const checked = (place: string): string => {
    const real = resolveLinks(place);
    if (!insideRoot(real, [realRoot])) {
      warn(place);
      throw Object.assign(new Error(`EACCES: path outside plugin copy, '${place}'`), { code: "EACCES" });
    }
    return real;
  };
  return {
    real: checked,
    list: (place) => fs.readdirSync(checked(place), { withFileTypes: true }),
    stat: (place) => fs.statSync(checked(place)),
    isLink: (place) => fs.lstatSync(place).isSymbolicLink(),
    textAt: checked,
  };
}

interface PublishedBoundary {
  root: string;
  realRoot: string;
  current: boolean;
  warnings: DedupeWarning[];
  harness: HarnessId;
  unopenedPlugin?: UnopenedPlugin;
  manifestWarnings: Set<DedupeWarning>;
}

function publishedManifestPath(boundary: PublishedBoundary, rel: string): string | undefined {
  if (rel.includes("\0")) {
    pushWarningOnce(boundary.warnings, { code: "unreadable-path", harness: boundary.harness, path: boundary.root, message: `Skipped an invalid path in the manifest of ${boundary.root}` });
    return undefined;
  }
  const checked = resolveManifestSubpath(boundary.root, rel, boundary.realRoot);
  if (checked.status === "inside") return checked.full;
  if (checked.status === "gone") {
    pathInsidePlugin(checked.full, checked, boundary.warnings, boundary.harness);
    return undefined;
  }
  // The scan of a current copy names the closed folder itself, as it does in every other agent's copy.
  if (checked.status === "closed" && boundary.current) return checked.full;
  // The diagnostic retains the manifest spelling. It may not be a native path, or even an allowed route.
  const at = path.resolve(boundary.root, rel);
  const warning: DedupeWarning = {
    code: "unreadable-path",
    harness: boundary.harness,
    path: at,
    message: checked.status === "closed"
      ? `${at} could not be opened (${checked.error.code ?? "error"})`
      : `${rel} points outside ${boundary.root}`,
  };
  pushWarningOnce(boundary.warnings, warning);
  boundary.manifestWarnings.add(warning);
  if (checked.status === "closed") boundary.unopenedPlugin?.(checked.folder, checked.error);
  return undefined;
}

function publishedSkillRoots(manifest: Record<string, unknown> | null): string[] {
  const rawSkillRoots = manifest?.skills;
  return typeof rawSkillRoots === "string"
    ? [rawSkillRoots]
    : Array.isArray(rawSkillRoots)
      ? rawSkillRoots.filter((entry): entry is string => typeof entry === "string")
      : ["./skills/"];
}

function publishedSkillDirs(
  pluginDir: string,
  manifest: Record<string, unknown> | null,
  slug: string,
  boundary?: PublishedBoundary,
  unopened?: (closed: ClosedFolder) => void,
  planned?: PlannedSkills,
) {
  const skillRoots = publishedSkillRoots(manifest);
  const seen = new Set<string>();
  const found: Array<{ absRoot: string; skill: ReturnType<typeof discoverSkills>[number] }> = [];
  const escaped = new Set<string>();
  const view = boundary
    ? boundedFolderView(boundary.realRoot, (place) => {
        escaped.add(place);
        pushWarningOnce(boundary.warnings, { code: "unreadable-path", harness: boundary.harness, path: place, message: `${place} links outside ${pluginDir}` });
      })
    : planned;
  for (const relRoot of skillRoots) {
    const absRoot = boundary ? publishedManifestPath(boundary, relRoot) : path.resolve(pluginDir, relRoot);
    if (absRoot === undefined || (!boundary && !insideRoot(absRoot, [pluginDir]))) continue;
    try {
      const met: ClosedFolder[] = [];
      const skills = discoverSkills(absRoot, `published:${slug}`, `published:${slug}`, true, undefined, {
        keepUnreadable: true,
        ...(view ? { view } : {}),
        ...(boundary ? {
          unopened: (place: string, error: NodeJS.ErrnoException) => {
            if (escaped.has(place)) return;
            if (boundary.current) {
              met.push({ path: place, error });
              return;
            }
            pushWarningOnce(boundary.warnings, {
              code: "unreadable-path",
              harness: boundary.harness,
              path: place,
              message: `${place} could not be opened (${error.code ?? "error"})`,
            });
          },
        } : { unopened: planned ? failPreviewScan : (folder: string, error: NodeJS.ErrnoException) => met.push({ path: folder, error }) }),
      });
      // The identity check reports a closed folder inside a skill we found. Only missing skills need a warning here.
      for (const folder of met) {
        if (!skills.some((skill) => insideSource(folder.path, skill.directory))) unopened?.(outermostClosed(folder.path) ?? folder);
      }
      for (const skill of skills) {
        if (planned && skill.unreadable) throw new Error(`Cannot preview ${skill.directory}`);
        if (boundary) {
          if (skill.unreadable) {
            const file = path.join(skill.directory, "SKILL.md");
            if (!escaped.has(file)) {
              pushWarningOnce(boundary.warnings, {
                code: "unreadable-path",
                harness: boundary.harness,
                path: file,
                message: `${file} could not be read (${skill.unreadable})`,
              });
            }
            continue;
          }
          const checkedSkill = resolveWithinPlugin(skill.directory, boundary.root, boundary.realRoot);
          if (!pathInsidePlugin(skill.directory, checkedSkill, boundary.warnings, boundary.harness)) continue;
        }
        const resolved = normalizePath(skill.directory);
        if (seen.has(resolved)) continue;
        seen.add(resolved);
        found.push({ absRoot, skill });
      }
    } catch (error) {
      if (boundary) {
        pushWarningOnce(boundary.warnings, { code: "unreadable-path", harness: boundary.harness, path: absRoot, message: `${absRoot} could not be read (${(error as NodeJS.ErrnoException).code ?? "error"})` });
        continue;
      }
      throw error;
    }
  }
  return found;
}

function readSkillHooksFile(file: string): Buffer | null {
  try {
    return fs.readFileSync(file);
  } catch {
    return null;
  }
}

function skillHookDeclarations(bytes: Buffer, file: string, pluginDir: string, slug: string, anyLauncher = false, readScript?: ScriptReader): DedupeItem[] {
  const items: DedupeItem[] = [];
  const hooks = gateFrontMatter(bytes)?.values.get("hooks");
  extractHooksFromObject({ hooks }, `published:${slug}`, file, items, path.dirname(file), undefined, pluginDir, true, anyLauncher, readScript);
  return items;
}

// Claude Code alone reads the hooks a published skill's front matter declares.
export function pluginSkillHooks(
  pluginDir: string, slug: string, anyLauncher = false, manifest?: Record<string, unknown> | null,
  unopened?: (closed: ClosedFolder) => void,
): DedupeItem[] {
  const resolvedManifest = manifest !== undefined ? manifest : readJsonSafe(path.join(pluginDir, ".claude-plugin/plugin.json"), [], "claude");
  const items: DedupeItem[] = [];
  for (const { skill } of publishedSkillDirs(pluginDir, resolvedManifest, slug, undefined, unopened)) {
    const file = path.join(skill.directory, "SKILL.md");
    const bytes = skill.unreadable ? null : readSkillHooksFile(file);
    if (!bytes) {
      // A folder can list SKILL.md yet deny entry. A closed file alone is not a closed folder.
      if (unopened) {
        const closed = outermostClosed(skill.directory);
        if (closed) unopened(closed);
      }
      continue;
    }
    for (const hook of skillHookDeclarations(bytes, file, pluginDir, slug, anyLauncher)) {
      hook.declaredBySkill = skill.name;
      items.push(hook);
    }
  }
  return items;
}

type LocalScript = { bytes: Buffer; args: string; argv: string[]; launcher: string[]; file: string; fileName?: string };
// Where a hook's words would start a local script, whether or not a file is there.
// baseDir is null for words that start only an installed program or a full path, where a bare name is never a file.
// within is the folder of the plugin that holds the hook, whose hooks start its own scripts or installed programs.
export function localScriptPlace(
  tokens: readonly string[],
  baseDir: string | null,
  within?: string,
): { file: string; scriptIndex: number } | null {
  const scriptIndex = tokens.length >= 2 && isInterpreterName(tokens[0]) ? 1 : 0;
  const candidate = tokens[scriptIndex];
  if (!candidate || candidate.startsWith("-") || candidate.includes("${")) return null;
  if (baseDir === null && !path.isAbsolute(candidate)) return null;
  const file = baseDir === null || path.isAbsolute(candidate) ? candidate : path.resolve(baseDir, candidate);
  return within !== undefined && !insideRoot(file, [within]) ? null : { file, scriptIndex };
}

type ScriptReader = (file: string) => Buffer | undefined;

function localScriptBytes(file: string): Buffer | undefined {
  const stat = fs.statSync(file);
  return stat.isFile() && stat.size <= MAX_FILE_BYTES ? fs.readFileSync(file) : undefined;
}

export function resolveLocalScriptBytesFromTokens(
  tokens: readonly string[],
  baseDir: string | null,
  within?: string,
  readScript: ScriptReader = localScriptBytes,
): LocalScript | null {
  const place = localScriptPlace(tokens, baseDir, within);
  if (!place) return null;
  try {
    const bytes = readScript(place.file);
    if (!bytes || bytes.length > MAX_FILE_BYTES) return null;
    const argv = tokens.slice(place.scriptIndex + 1);
    const launcher = place.scriptIndex === 1 ? normalizeLauncher([tokens[0]]) : [];
    const name = path.basename(place.file);
    return { bytes, args: argv.join(" "), argv, launcher, file: tokens[place.scriptIndex], fileName: within !== undefined ? undefined : process.platform === "win32" ? name.toLowerCase() : name };
  } catch {
    return null;
  }
}

// When a hook command directly invokes a readable script file (e.g. "sh /path/to/hook.sh" or "/path/to/hook.sh"),
// read its bytes and preserve trailing arguments so copied plugin scripts match without conflating different flags. posix
// says that the shell reads the line as sh does, so its arguments are marked where it reads more than text in them, and
// bash that it is bash in its own mode.
export function resolveLocalScriptBytes(
  command: string,
  baseDir: string | null,
  options?: { posixBlanks?: boolean; within?: string; posix?: boolean; bash?: boolean; readScript?: ScriptReader },
): LocalScript | null {
  // In POSIX mode, avoid .trim() so leading or trailing non-blank spaces such as U+00A0 stay part of their argument.
  const written = quotedShellWords(options?.posixBlanks ? command : command.trim(), options);
  const script = resolveLocalScriptBytesFromTokens(written.map(unquoteShellWord), baseDir, options?.within, options?.readScript);
  return script && options?.posix ? { ...script, argv: written.slice(written.length - script.argv.length).map((word) => markedShellWord(word, options.bash)) } : script;
}

// The command with its backslashes spelled plainly and each home folder it names written out, so a hook that uses either
// compares as one that gives the same text in single quotes does, and as a pack's hook, whose words Packdeck writes out
// when it reads them. The live watcher finds the scripts to follow in the same text, or it would miss one the comparison
// reads.
export function homeWrittenOut(command: string, home: HomeReading | undefined, options?: { posixBlanks?: boolean }): string {
  if (!home || home === "unknown") return plainlyQuoted(command, !home && process.platform !== "win32");
  const plain = plainlyQuoted(options?.posixBlanks ? withoutComments(command) ?? command : command, home.posix);
  const words = quotedShellWords(plain, options);
  let at = 0;
  return plain.replace(shellWord(options), (word) => home.written(words, at++) ?? word);
}

// The keys of a settings hook and of the group it stands in that change neither whether an agent runs it nor where its
// shell looks for a program, each with the values every agent takes. An agent skips a hook with another value or without
// a type, any other key could be a condition, a shell or an environment, and Codex starts a hook without its args. The
// pack's copy must not stand by for a hook that may stay silent.
const isText = (value: unknown) => typeof value === "string";
const PLAIN_LABELS = { name: isText, description: isText };
const PLAIN_GROUP: Record<string, (value: unknown) => boolean> = { ...PLAIN_LABELS, matcher: isText, hooks: Array.isArray };
const PLAIN_HOOK: Record<string, (value: unknown) => boolean> = { ...PLAIN_LABELS, type: (value) => value === "command", command: isText, statusMessage: isText, timeout: (value) => Number.isInteger(value) && Number(value) > 0 };
function alwaysRuns(group: Iterable<[string, unknown]>, hook: Iterable<[string, unknown]>): boolean {
  const keys = [...hook];
  const only = (entries: Iterable<[string, unknown]>, plain: typeof PLAIN_HOOK) => [...entries].every(([key, value]) => Object.hasOwn(plain, key) && plain[key](value));
  return keys.some(([key]) => key === "type") && only(group, PLAIN_GROUP) && only(keys, PLAIN_HOOK);
}

function canStart(file: string): boolean {
  try {
    fs.accessSync(file, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

// Packdeck pins the program a plugin's script starts through, even one outside the list of known interpreters. Only where
// the script's first line agrees with that program does a direct start of the script run the same.
export function firstLineGives(program: string, bytes: Buffer | undefined): boolean {
  const name = firstLineProgram(bytes);
  return name !== null && (name === path.basename(program) || (path.isAbsolute(name) && normalizeProgramPath(name) === normalizeProgramPath(program)));
}

// What a hook in a settings or plugin file is compared by. The Hooks list compares by it too, so the list and the report
// agree; anyLauncher is for the list alone, which counts one script as one hook whichever program starts it.
export function writtenHookIdentity(
  hook: { event: string; matcher: string; hookType: string; target: string; argv: readonly string[] | null },
  baseDir: string | null,
  options?: { within?: string; pinnedProgram?: string | null; anyLauncher?: boolean; home?: HomeReading; plain?: boolean; readScript?: ScriptReader },
): CanonicalIdentity {
  if (hook.hookType === "command" && !hook.argv?.length && process.platform !== "win32" && hasUnclosedPosixQuote(hook.target)) {
    // Give an unclosed POSIX quote its own hook type so it never matches a valid hook and skips normalizeHookTarget's word split.
    return comparableHookIdentity(hook.event, hook.matcher, "unclosed command", hook.target);
  }
  const reader = options?.home && options.home !== "unknown" ? options.home : null;
  const posixBlanks = process.platform !== "win32", posix = reader?.posix ?? (options?.home !== "unknown" && posixBlanks);
  const target = hook.hookType === "command" ? homeWrittenOut(hook.target, options?.home, { posixBlanks }) : hook.target;
  const script = hook.hookType !== "command" || options?.home === "unknown"
    ? null
    : hook.argv
      ? resolveLocalScriptBytesFromTokens(hook.argv, baseDir, options?.within, options?.readScript)
      : resolveLocalScriptBytes(target, baseDir, { posixBlanks, within: options?.within, posix, bash: reader?.bash, readScript: options?.readScript });
  const identity = comparableHookIdentity(
    hook.event,
    hook.matcher,
    hook.hookType,
    target,
    null,
    script?.bytes ?? null,
    script?.args ?? "",
    script?.argv ?? null,
    hook.argv,
    options?.anyLauncher ? null : script?.launcher ?? null,
  );
  if (options?.within && hook.hookType === "command" && script?.launcher.length !== 0 && process.platform !== "win32") {
    // A pack names the program its published copy pins by path. Only the first-line check needs that path;
    // if it disagrees, the original command and argument boundaries still identify the hook.
    const written = hook.argv ? null : quotedShellWords(target, { posixBlanks: true });
    const [named, file] = hook.argv ?? written!.map(unquoteShellWord);
    const argv = hook.argv ? hook.argv.slice(2) : written!.slice(2).map((word) => markedShellWord(word));
    const program = options.pinnedProgram ?? named;
    // Only Antigravity's copy names its script from the plugin's folder, where its hooks.json stands. The others keep
    // theirs in hooks/ and run from the folder the agent works in, so a relative path there leads to no known file.
    const from = baseDir === options.within ? baseDir : null;
    if (program && file && path.isAbsolute(program) && (from !== null || path.isAbsolute(file))) {
      const bytes = script?.bytes ?? resolveLocalScriptBytesFromTokens([file], from, options.within, options.readScript)?.bytes;
      if (firstLineGives(program, bytes)) {
        const direct = comparableHookIdentity(hook.event, hook.matcher, hook.hookType, target, null, bytes, argv.join(" "), argv, null, options.anyLauncher ? null : []);
        if (options.anyLauncher) return direct;
        identity.startedDirectly = direct.sha256;
      }
    }
  }
  // A relative path is read from whatever folder the agent works in, not from the settings' own, and words the shell
  // still changes may start another script or give it other arguments.
  const starts = options?.plain && !options.readScript && script?.launcher.length === 0 && path.isAbsolute(script.file) && process.platform !== "win32" && posixComparisonWords(target) !== null && canStart(script.file);
  return {
    ...identity,
    ...(script?.fileName === undefined ? {} : { fileName: script.fileName }),
    ...(starts ? { starts } : {}),
  };
}

// Each folder of the person's own subagents that is compared with what a profile publishes.
function subagentFolders(homes: Homes): Array<{ folder: string; rootId: string; harness: HarnessId }> {
  const { grok, claude, codex, gemini, cursor, copilot, kimi, kimiCode, opencode, pi } = resolveHarnessHomes(homes);
  return [
    { folder: path.join(grok, "agents"), rootId: "grok", harness: "grok" },
    { folder: path.join(grok, "personas"), rootId: "grok", harness: "grok" },
    { folder: path.join(claude, "agents"), rootId: "claude", harness: "claude" },
    { folder: path.join(codex, "agents"), rootId: "codex", harness: "codex" },
    { folder: path.join(gemini, "agents"), rootId: "gemini", harness: "antigravity" },
    { folder: path.join(cursor, "agents"), rootId: "cursor", harness: "cursor" },
    { folder: path.join(copilot, "agents"), rootId: "copilot", harness: "copilot" },
    { folder: path.join(kimi, "agents"), rootId: "kimi", harness: "kimi" },
    { folder: path.join(kimiCode, "agents"), rootId: "kimi-code", harness: "kimi" },
    { folder: path.join(opencode, "agents"), rootId: "opencode", harness: "opencode" },
    { folder: path.join(opencode, "agent"), rootId: "opencode", harness: "opencode" },
    { folder: path.join(pi, "agents"), rootId: "pi", harness: "pi" },
  ];
}

const SUBAGENT_FILE = /\.(?:md|toml)$/i;

function leadsToFolder(link: string): boolean {
  try {
    return fs.statSync(link).isDirectory();
  } catch {
    return false;
  }
}

// The folders of subagents Packdeck cannot look inside, and the closed folders inside the others. A subagent can be a
// folder that holds agent.md, so either kind stops the comparison every switch makes unless it is left out.
export function closedSubagentFolders(homes: Homes): ClosedFolder[] {
  // Let the comparison report ELOOP on the link itself: there is no folder to reopen.
  const closedAt = (folder: string): ClosedFolder[] => {
    const error = closedBy(folder);
    return error && error.code !== "ELOOP" ? [{ path: folder, error }] : [];
  };
  return subagentFolders(homes).flatMap(({ folder }) => {
    const closed = closedAt(folder);
    if (closed.length) return closed;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(folder, { withFileTypes: true });
    } catch {
      return []; // Missing, a link that leads nowhere, or a folder whose listing alone is refused, which the comparison names itself.
    }
    return entries.flatMap((entry) => {
      const at = path.join(folder, entry.name);
      // A link named like a subagent's file, into a place that cannot be opened, is taken for one to a file.
      const isFolder = entry.isDirectory() || (entry.isSymbolicLink() && (!SUBAGENT_FILE.test(entry.name) || leadsToFolder(at)));
      return SKIP_DIRS.has(entry.name) || !isFolder ? [] : closedAt(at);
    });
  });
}

function pathInsidePlugin(
  file: string,
  checked: ReturnType<typeof resolveWithinPlugin>,
  warnings: DedupeWarning[],
  harness?: HarnessId,
): checked is { status: "inside"; realPath: string } {
  if (checked.status === "inside") return true;
  if (checked.status === "gone") {
    // Native discovery treats a missing file and a dangling link alike. Deduplicate must name the latter.
    try {
      if (fs.lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink()) fs.statSync(file);
    } catch (error) {
      pushLinkWarning(warnings, file, error, harness);
    }
    return false;
  }
  pushWarningOnce(warnings, {
    code: "unreadable-path", harness, path: file,
    message: checked.status === "outside" ? `${file} links outside the plugin copy` : `${file} could not be opened (${checked.error.code ?? "error"})`,
  });
  return false;
}

function scanAgentDirectory(
  dir: string,
  rootId: string,
  items: DedupeItem[],
  warnings: DedupeWarning[],
  harness?: HarnessId,
  within?: string,
  boundary?: { root: string; realRoot: string },
  // A write must not take a closed folder for empty. A published copy is only checked for duplicates.
  passOver = isShowing(),
): void {
  const checkBound = (target: string) => !boundary ||
    pathInsidePlugin(target, resolveWithinPlugin(target, boundary.root, boundary.realRoot), warnings, harness);
  if (!checkBound(dir)) return;
  const dirLstat = within !== undefined ? lstatIf(dir) : fs.lstatSync(dir, { throwIfNoEntry: false });
  if (!dirLstat) return;
  if (dirLstat.isSymbolicLink()) {
    try {
      fs.statSync(dir);
    } catch (error) {
      pushLinkWarning(warnings, dir, error, harness);
      if (!isGone(error) && (error as NodeJS.ErrnoException).code !== "ELOOP") {
        noteSkippedWhileShowing(dir, error as NodeJS.ErrnoException);
      }
      return;
    }
  }
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (error) {
    pushWarningOnce(warnings, { code: "unreadable-path", harness, path: dir, message: `${dir} could not be listed (${(error as NodeJS.ErrnoException)?.code ?? "error"})` });
    if (!isGone(error)) noteSkippedWhileShowing(dir, error as NodeJS.ErrnoException);
    return;
  }
  const dirClosed = isShowing() ? closedBy(dir) : undefined;
  if (dirClosed) {
    pushWarningOnce(warnings, { code: "unreadable-path", harness, path: dir, message: `${dir} could not be opened (${dirClosed.code ?? "error"})` });
    noteSkippedWhileShowing(dir, dirClosed);
    return;
  }
  const scanNestedAgent = (parent: string, fallbackName: string): void => {
    const nested = path.join(parent, "agent.md");
    if (!checkBound(nested)) return;
    try {
      if (fs.lstatSync(nested, { throwIfNoEntry: false }) === undefined) return;
    } catch (error) {
      if (!boundary && !passOver) throw error;
      pushWarningOnce(warnings, { code: "unreadable-path", harness, path: parent, message: `${parent} could not be opened (${(error as NodeJS.ErrnoException).code ?? "error"})` });
      noteSkippedWhileShowing(parent, error as NodeJS.ErrnoException);
      return;
    }
    const identity = canonicalFileIdentity(nested, warnings, harness);
    if (!identity) return;
    const name = readAgentName(nested, fallbackName);
    items.push({ id: `root:${rootId}:agent:${name}`, kind: "agent", name, root: rootId, sourceKind: "root", path: nested, identity });
  };
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (SKIP_DIRS.has(entry.name) || isLeftOut(full)) continue;
    if (entry.isDirectory()) {
      if (!checkBound(full)) continue;
      scanNestedAgent(full, entry.name);
      continue;
    }
    if (entry.isSymbolicLink()) {
      if (!checkBound(full)) continue;
      try {
        const stat = fs.statSync(full);
        if (stat.isDirectory()) {
          scanNestedAgent(full, entry.name);
          continue;
        }
      } catch (error) {
        pushLinkWarning(warnings, full, error, harness);
        if (!isGone(error) && (error as NodeJS.ErrnoException).code !== "ELOOP") {
          noteSkippedWhileShowing(full, error as NodeJS.ErrnoException);
        }
        continue;
      }
    }
    if (!SUBAGENT_FILE.test(entry.name)) continue;
    if (!checkBound(full)) continue;
    const identity = canonicalFileIdentity(full, warnings, harness);
    if (!identity) continue;
    const fallbackName = entry.name.replace(SUBAGENT_FILE, "");
    const name = entry.name.endsWith(".md") ? readAgentName(full, fallbackName) : fallbackName;
    items.push({ id: `root:${rootId}:agent:${name}`, kind: "agent", name, root: rootId, sourceKind: "root", path: full, identity });
  }
}

function readAgentName(filePath: string, fallback: string): string {
  try {
    const text = fs.readFileSync(filePath, "utf8").slice(0, SKILL_MD_BYTES);
    const matter = readFrontMatter(text);
    return frontMatterText(matter, "name") ?? fallback;
  } catch {
    return fallback;
  }
}

function scanBrokenLinksInRoot(rootPath: string, warnings: DedupeWarning[], harness?: HarnessId, _within?: string): void {
  let rootLstat: fs.Stats | undefined;
  try {
    rootLstat = lstatIf(rootPath);
  } catch (error) {
    warnings.push({ code: "unreadable-path", harness, path: rootPath, message: `${rootPath} could not be listed (${(error as NodeJS.ErrnoException)?.code ?? "error"})` });
  }
  if (!rootLstat) return;
  if (rootLstat.isSymbolicLink()) {
    try {
      fs.statSync(rootPath);
    } catch (error) {
      pushLinkWarning(warnings, rootPath, error, harness);
      return;
    }
  }
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(rootPath, { withFileTypes: true });
  } catch (error) {
    warnings.push({ code: "unreadable-path", harness, path: rootPath, message: `${rootPath} could not be listed (${(error as NodeJS.ErrnoException)?.code ?? "error"})` });
    return;
  }
  for (const entry of entries) {
    if (!entry.isSymbolicLink()) continue;
    const full = path.join(rootPath, entry.name);
    try {
      fs.statSync(full);
    } catch (error) {
      pushLinkWarning(warnings, full, error, harness);
    }
  }
}

function checkExecutableExtensions(dir: string, harness: HarnessId, warnings: DedupeWarning[]): void {
  if (!fs.existsSync(dir)) return;
  try {
    const entries = fs.readdirSync(dir).filter((name) => !name.startsWith("."));
    if (entries.length > 0) {
      warnings.push({
        code: "executable-extension",
        harness,
        path: dir,
        message: `${dir} holds ${entries.length} executable ${harness} extension(s) whose runtime hooks cannot be statically verified for duplicates`,
      });
    }
  } catch (error) {
    warnings.push({ code: "unreadable-path", harness, path: dir, message: `${dir} could not be listed (${(error as NodeJS.ErrnoException)?.code ?? "error"})` });
  }
}

// Grok Build 2.0.15 maps these 54 event spellings to 15 canonical snake_case names in disabled-hooks.
const GROK_EVENT_CANONICAL: Record<string, string> = {
  session_start: "session_start",
  SessionStart: "session_start",
  sessionStart: "session_start",
  user_prompt_submit: "user_prompt_submit",
  UserPromptSubmit: "user_prompt_submit",
  beforeSubmitPrompt: "user_prompt_submit",
  pre_tool_use: "pre_tool_use",
  PreToolUse: "pre_tool_use",
  preToolUse: "pre_tool_use",
  beforeShellExecution: "pre_tool_use",
  beforeMCPExecution: "pre_tool_use",
  beforeReadFile: "pre_tool_use",
  post_tool_use: "post_tool_use",
  PostToolUse: "post_tool_use",
  postToolUse: "post_tool_use",
  afterShellExecution: "post_tool_use",
  afterMCPExecution: "post_tool_use",
  afterFileEdit: "post_tool_use",
  afterAgentResponse: "post_tool_use",
  afterAgentThought: "post_tool_use",
  post_tool_use_failure: "post_tool_use_failure",
  PostToolUseFailure: "post_tool_use_failure",
  postToolUseFailure: "post_tool_use_failure",
  stop: "stop",
  Stop: "stop",
  stop_failure: "stop_failure",
  StopFailure: "stop_failure",
  stopFailure: "stop_failure",
  stop_cancelled: "stop_cancelled",
  StopCancelled: "stop_cancelled",
  stopCancelled: "stop_cancelled",
  notification: "notification",
  Notification: "notification",
  permission_denied: "permission_denied",
  PermissionDenied: "permission_denied",
  permissionDenied: "permission_denied",
  subagent_start: "subagent_start",
  SubagentStart: "subagent_start",
  subagentStart: "subagent_start",
  subagent_stop: "subagent_stop",
  SubagentStop: "subagent_stop",
  subagentStop: "subagent_stop",
  subagent_end: "subagent_stop",
  SubagentEnd: "subagent_stop",
  subagentEnd: "subagent_stop",
  pre_compact: "pre_compact",
  PreCompact: "pre_compact",
  preCompact: "pre_compact",
  post_compact: "post_compact",
  PostCompact: "post_compact",
  postCompact: "post_compact",
  session_end: "session_end",
  SessionEnd: "session_end",
  sessionEnd: "session_end",
};

// Grok Build numbers SubagentEnd groups apart from SubagentStop groups although both print subagent_stop.
const GROK_SUBAGENT_END_SPELLINGS = new Set(["subagent_end", "SubagentEnd", "subagentEnd"]);

export function grokEventSpec(rawEvent: string): { canonical: string; bucket: string } | null {
  if (!Object.hasOwn(GROK_EVENT_CANONICAL, rawEvent)) return null;
  const canonical = GROK_EVENT_CANONICAL[rawEvent];
  return { canonical, bucket: GROK_SUBAGENT_END_SPELLINGS.has(rawEvent) ? "subagent_end" : canonical };
}

// Grok Build 2.0.15 deserializes every object entry in a JSON event array as a hook group (even a flat entry
// without a hooks array) and numbers groups per canonical event bucket in file key order, keeping raw array
// indices inside each group's hooks array.
export function grokJsonHookNames(hooksObj: Record<string, unknown>, stem: string): Map<string, string> {
  const out = new Map<string, string>();
  const mergedGroups = new Map<string, number>();
  for (const [rawEvent, groups] of Object.entries(hooksObj)) {
    if (!Array.isArray(groups)) continue;
    const spec = grokEventSpec(rawEvent);
    if (!spec) continue;
    for (let gi = 0; gi < groups.length; gi += 1) {
      const group = groups[gi];
      if (!group || typeof group !== "object" || Array.isArray(group)) continue;
      const mergedGi = mergedGroups.get(spec.bucket) ?? 0;
      mergedGroups.set(spec.bucket, mergedGi + 1);
      const rec = group as Record<string, unknown>;
      if (!Array.isArray(rec.hooks)) continue;
      for (let hi = 0; hi < rec.hooks.length; hi += 1) {
        out.set(`${rawEvent}\0${gi}\0${hi}`, `global/${stem}:${spec.canonical}[${mergedGi}].hooks[${hi}]`);
      }
    }
  }
  return out;
}

// Canonical disabled-hooks names (indexed by position in layout.hooks) for Grok Build TOML hook files
// (user: for config.toml, managed: for managed_config.toml, requirements/user: for unsigned requirements.toml).
// TOML collects every [[hooks.<Event>]] under its key in first-seen key order; mirror that before assigning bucket indices.
export function grokTomlHookNames(layout: TomlHookLayout, prefix: string): Map<number, string> {
  const out = new Map<number, string>();
  const mergedGroups = new Map<string, number>();
  const groupAssigned = new Map<number, { canonical: string; mergedGi: number }>();
  const byEvent = new Map<string, number[]>();
  for (let i = 0; i < layout.groups.length; i += 1) {
    const g = layout.groups[i];
    if (g.kind === "direct") continue;
    const list = byEvent.get(g.event) ?? [];
    list.push(i);
    byEvent.set(g.event, list);
  }
  for (const [rawEvent, groupIndices] of byEvent) {
    const spec = grokEventSpec(rawEvent);
    if (!spec) continue;
    for (const gi of groupIndices) {
      const mergedGi = mergedGroups.get(spec.bucket) ?? 0;
      mergedGroups.set(spec.bucket, mergedGi + 1);
      groupAssigned.set(gi, { canonical: spec.canonical, mergedGi });
    }
  }
  for (let i = 0; i < layout.hooks.length; i += 1) {
    const h = layout.hooks[i];
    if (h.groupOrderIndex === undefined) continue;
    const assigned = groupAssigned.get(h.groupOrderIndex);
    if (!assigned) continue;
    const hi = h.rawHookIndex ?? h.hookIndex;
    out.set(i, `${prefix}:${assigned.canonical}[${assigned.mergedGi}].hooks[${hi}]`);
  }
  return out;
}

export function readGrokDisabledHooksState(grokHome: string, within?: string, simulated?: string | null): { names: Set<string>; unreadable?: string } {
  const names = new Set<string>();
  const addLines = (text: string) => {
    for (const raw of text.split(/\r?\n/)) {
      const trimmed = raw.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      names.add(trimmed);
    }
    return { names };
  };
  if (simulated === null) return { names };
  if (simulated !== undefined) return addLines(simulated);
  const file = path.join(grokHome, "disabled-hooks");
  try {
    const stat = lstatOrAbsent(file, within);
    if (!stat) return { names };
    if (!stat.isFile()) return { names, unreadable: "not a plain file" };
    return addLines(fs.readFileSync(file, "utf8"));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    return { names, unreadable: code ?? (error instanceof Error ? error.message : String(error)) };
  }
}

export function readGrokDisabledHookNames(grokHome: string, within?: string): Set<string> {
  return readGrokDisabledHooksState(grokHome, within).names;
}

export function isGrokHookDisabled(disabledSet: ReadonlySet<string>, grokHookName: string): boolean {
  return disabledSet.has(grokHookName);
}

export function readGrokSubagentTogglesFromFile(grokConfigPath: string, warnings?: DedupeWarning[], within?: string): Record<string, boolean> {
  const text = readGrokConfigText(grokConfigPath, warnings, within);
  return text ? settingsRead(grokConfigPath, () => readTomlTableBooleans(text, ["subagents", "toggle"]), () => ({})) : {};
}

function extractAntigravityHooksFromObject(
  obj: Record<string, unknown>,
  rootId: string,
  filePath: string,
  items: DedupeItem[],
  baseDir: string,
  hookHome?: HookHome,
): void {
  if (
    obj.hooks &&
    typeof obj.hooks === "object" &&
    !Array.isArray(obj.hooks) &&
    Object.keys(obj).length === 1 &&
    !("enabled" in (obj.hooks as Record<string, unknown>))
  ) {
    extractHooksFromObject({ hooks: runHooks(obj.hooks, antigravityRuns) }, rootId, filePath, items, baseDir, hookHome);
    return;
  }
  for (const [groupName, group] of Object.entries(obj)) {
    if (!enabledAntigravityGroup(group)) continue;
    const before = items.length;
    extractHooksFromObject({ hooks: runHooks(group, antigravityRuns) }, rootId, filePath, items, baseDir, hookHome);
    for (let i = before; i < items.length; i++) {
      items[i].id = `root:${rootId}:hook:${groupName}:${i - before}:${items[i].identity.sha256.slice(0, 12)}`;
    }
  }
}

function extractTomlHooks(
  homes: Homes,
  text: string,
  rootId: string,
  filePath: string,
  items: DedupeItem[],
  baseDir: string,
  hookHome?: HookHome,
  disabledGrokNames?: ReadonlySet<string>,
  grokPrefix?: string,
): void {
  const layout = settingsRead(filePath, () => parseTomlHookLayout(text, homes.userHome), () => ({ hooks: [], groups: [], eventArrays: [] }));
  const grokNames = disabledGrokNames && grokPrefix ? grokTomlHookNames(layout, grokPrefix) : null;
  let idx = 0;
  for (let i = 0; i < layout.hooks.length; i += 1) {
    const parsed = layout.hooks[i];
    const grokName = grokNames?.get(i);
    if (disabledGrokNames && grokName && isGrokHookDisabled(disabledGrokNames, grokName)) continue;
    const rawTarget = parsed.command
      ? (parsed.args?.length ? `${parsed.command} ${parsed.args.join(" ")}` : parsed.command)
      : (parsed.url ?? "");
    if (!rawTarget) continue;
    const explicitArgv = parsed.type === "command" && parsed.command && parsed.args !== undefined
      ? [parsed.command, ...parsed.args]
      : null;
    const home = hookHome?.({ command: parsed.command, sourceFile: filePath, [unknownHome]: parsed[unknownHome], env: parsed.env, explicitArgv: explicitArgv !== null }).everywhere;
    const identity = writtenHookIdentity({ event: parsed.event, matcher: parsed.matcher, hookType: parsed.type, target: rawTarget, argv: explicitArgv }, baseDir, { home, plain: parsed.grouped !== undefined && alwaysRuns(parsed.grouped.group, parsed.grouped.hook) });
    const name = `${normalizeHookEvent(parsed.event)}:${parsed.matcher || "*"}:${rawTarget.trim()}`;
    items.push({
      id: `root:${rootId}:hook:toml:${idx++}:${identity.sha256.slice(0, 12)}`,
      kind: "hook",
      name,
      root: rootId,
      sourceKind: "root",
      path: filePath,
      identity,
      hookMeta: { event: normalizeHookEvent(parsed.event), matcher: parsed.matcher.trim(), hookType: parsed.type, target: rawTarget.trim() },
    });
  }
}

// The agents whose own folder a switch leaves out. Such an agent is there, unlike one that is paused or not installed, so a
// plugin is still written for it to load once its folder opens.
const agentsLeftOut = (homes: Homes): CopyHarness[] => COPY_HARNESSES.filter((harness) => {
  const settings = harnessSpec(harness)?.settings;
  return settings !== undefined && isLeftOut(homes[settings.home] ?? "");
});

// Any folder on the way to the copy may be closed, and so may one a link on that way leads into. A copy that can be reached
// but not read is not out of sight: the scan names its file, and the agent gets the profile's copy.
function outOfSight(copy: InstalledCopy): boolean {
  if (isLeftOut(copy.path)) return true;
  try {
    fs.accessSync(copy.path);
    return false;
  } catch (error) {
    return !isGone(error);
  }
}

// Where the skills and subagents were that Packdeck moved away to switch them off.
function movedAway(home: string): string[] {
  let subagents: EntityQuarantineEntry[] = [];
  try {
    subagents = loadEntityQuarantine(home);
  } catch {
    // A damaged record must not stop Restore, as with the record of skills.
  }
  return [...readableQuarantine(home), ...subagents].map((entry) => entry.originalPath);
}

// What still counts of the copies on record: each copy that is out of sight and that Packdeck has not moved away since,
// and of any other only that an agent whose own folder is left out loaded it. Everything else can be read again.
export function copiesOutOfSight(home: string, homes: Homes, recorded: readonly InstalledCopy[] = []): InstalledCopy[] {
  if (recorded.length === 0) return [];
  const closed = agentsLeftOut(homes);
  const moved = movedAway(home);
  return recorded.flatMap((copy) => {
    if (moved.some((place) => insideSource(copy.path, place) || insideSource(copy.realPath, place))) return [];
    const loadedBy = outOfSight(copy) ? copy.loadedBy : copy.loadedBy.filter((agent) => closed.includes(agent));
    return loadedBy.length ? [{ ...copy, loadedBy }] : [];
  });
}

// Undo puts back the saved settings of open agents only. A copy left out belongs to the latest scan, as does a closed
// agent's choice to load (or not load) a copy in a shared folder that Undo can still see.
export function copiesAfterUndo(home: string, homes: Homes, saved: InstalledCopy[] = [], current: InstalledCopy[] = []): InstalledCopy[] {
  const closed = agentsLeftOut(homes);
  const key = (copy: InstalledCopy) => `${copy.kind}\0${copy.path}`;
  const kept = new Map(copiesOutOfSight(home, homes, current).map((copy) => [key(copy), copy]));
  const restored = saved.flatMap((copy) => {
    if (outOfSight(copy)) return [];
    if (!closed.length) return [copy];
    const latest = kept.get(key(copy));
    kept.delete(key(copy));
    const loadedBy = [...copy.loadedBy.filter((agent) => !closed.includes(agent)), ...latest?.loadedBy ?? []];
    return loadedBy.length ? [{ ...latest ?? copy, loadedBy }] : [];
  });
  return [...restored, ...kept.values()];
}

// Apply checks duplicates against pending settings; the audits supply bounded reads of the current Codex config.
export function scanRootItems(homes: Homes, home: string, grokMode: GrokDedupeMode, readSettings?: SettingsReader, recorded: readonly InstalledCopy[] = []): RootScan {
  if (!sharedReads || readSettings || recorded.length) return readRootItems(homes, home, grokMode, readSettings, recorded);
  const key = JSON.stringify([homes, home, grokMode]);
  let scan = sharedReads.scans.get(key);
  if (!scan) sharedReads.scans.set(key, scan = readRootItems(homes, home, grokMode));
  // Callers add their own warnings to the list they get.
  return { ...scan, items: [...scan.items], warnings: [...scan.warnings] };
}

function recordedSkill(homes: Homes, copy: InstalledCopy): SkillRecord[] {
  const root = copy.kind === "skill" && homes.skillRoots.find((item) => item.id === copy.root);
  if (!root) return [];
  const relativePath = path.relative(root.path, copy.path).split(path.sep).join("/") || ".";
  return [{ packId: `installed:${root.id}`, name: copy.name, author: "", directory: copy.path, symlinkTarget: copy.realPath, rootId: root.id, relativePath, folderName: path.basename(copy.path), harnesses: root.harnesses }];
}

const recordedIdentity = (copy: InstalledCopy): CanonicalIdentity => ({ realPath: copy.realPath, sha256: copy.sha256, isSymlink: false });

function skillDisabledIn(view: ReturnType<typeof buildInstalledInventory>[number]): HarnessId[] {
  const passedOver = HARNESSES.filter((spec) => !loadsSkillAt(spec.id, view.rootId, view.relativePath)).map((spec) => spec.id);
  return [
    ...passedOver,
    ...view.states
      .filter((state) => state.status === "off-packdeck" || state.status === "off-external" || state.status === "quarantined" || unknownSetting(state))
      .map((state) => state.harness),
  ];
}

// An incomplete preview cannot say a duplicate disappeared. Only the ordinary Library scan can fall back.
function failPreviewScan(_directory: string, error: NodeJS.ErrnoException): never { throw error; }

function scanRootSkills(homes: Homes, home: string, warnings: DedupeWarning[], readSettings?: SettingsReader, unseen: readonly InstalledCopy[] = [], planned?: PlannedSkills): DedupeItem[] {
  const items: DedupeItem[] = [];
  const foundSkills = homes.skillRoots.flatMap((root) => {
    if (planned && isLeftOut(root.path)) return [];
    if (!planned) scanBrokenLinksInRoot(root.path, warnings, root.harnesses?.[0], homes.userHome ?? "");
    return discoverSkills(root.path, `installed:${root.id}`, root.id, true, undefined, {
      rootId: root.id,
      systemRoot: root.system,
      harnesses: root.harnesses,
      keepUnreadable: true,
      view: planned,
      unopened: planned ? failPreviewScan : undefined,
    });
  });
  const keyOf = (skill: SkillRecord) => skillKey(skill.packId, skill.relativePath ?? path.basename(skill.directory));
  const unseenSkills = new Map(unseen.flatMap((copy) => recordedSkill(homes, copy).map((skill) => [keyOf(skill), { copy, skill }] as const)));
  // A folder that opened meanwhile can be read here, and what it holds now counts rather than the record.
  for (const skill of foundSkills) if (!skill.unreadable) unseenSkills.delete(keyOf(skill));
  const discoveredSkills = [...foundSkills.filter((skill) => !unseenSkills.has(keyOf(skill))), ...[...unseenSkills.values()].map(({ skill }) => skill)];
  if (discoveredSkills.length > 0) {
    try {
      const inventory = buildInstalledInventory(homes, home, discoveredSkills, undefined, readSettings, planned);
      for (const view of inventory) {
        if (view.quarantined) continue;
        if (view.unreadable) {
          if (planned) throw new Error(`Cannot preview ${view.directory}`);
          const file = path.join(view.directory, "SKILL.md");
          pushWarningOnce(warnings, { code: "unreadable-path", harness: view.harnesses[0], path: file, message: `${file} could not be read (${view.unreadable})` });
          continue;
        }
        const rootSpec = homes.skillRoots.find((r) => r.id === view.rootId);
        const copy = unseenSkills.get(view.key)?.copy;
        const id = `root:${view.rootId}:skill:${view.relativePath}`;
        const identity = copy ? recordedIdentity(copy) : canonicalSkillIdentity(view.directory, warnings, view.harnesses[0], rootSpec?.path, undefined, undefined, planned);
        if (!identity && planned) throw new Error(`Cannot preview ${view.directory}`);
        if (!identity) continue;
        const disabledIn = skillDisabledIn(view);
        items.push({
          id,
          kind: "skill",
          name: view.name,
          root: view.rootId,
          sourceKind: "root",
          path: view.directory,
          identity,
          ...(disabledIn.length ? { disabledIn } : {}),
        });
      }
    } catch (error) {
      if (planned) throw error;
      // Unreadable or unsupported harness settings must warn rather than aborting apply for unrelated harnesses.
      warnings.push({
        code: "unreadable-path",
        message: `Could not read all harness skill settings (${(error as Error).message}); deduplication checked discovered skill folders directly`,
      });
      const quarantined = new Set(switchedOffSkills(home, warnings).map((entry) => `${entry.packId}\0${entry.relativePath}`));
      for (const skill of discoveredSkills) {
        const rel = skill.relativePath ?? path.basename(skill.directory);
        if (quarantined.has(`${skill.packId}\0${rel}`)) continue;
        const rootId = skill.rootId ?? skill.packId.replace(/^installed:/, "");
        const rootSpec = homes.skillRoots.find((r) => r.id === rootId);
        const copy = unseenSkills.get(keyOf(skill))?.copy;
        const id = `root:${rootId}:skill:${rel}`;
        const identity = copy ? recordedIdentity(copy) : canonicalSkillIdentity(skill.directory, warnings, rootSpec?.harnesses?.[0], rootSpec?.path, undefined, undefined, planned);
        if (!identity) continue;
        items.push({
          id,
          kind: "skill",
          name: skill.name,
          root: rootId,
          sourceKind: "root",
          path: skill.directory,
          identity,
        });
      }
    }
  }
  return items;
}

function readRootItems(homes: Homes, home: string, grokMode: GrokDedupeMode, readSettings?: SettingsReader, recorded: readonly InstalledCopy[] = []): RootScan {
  const unseen = recorded.filter(outOfSight);
  const items: DedupeItem[] = [];
  const warnings: DedupeWarning[] = [];
  const homeScope = homes.userHome ?? "";
  const hookHome = readHookHome(homes);
  const grokConfig = path.join(homes.grok, "config.toml");
  const grokCompat = readGrokCompatState(grokConfig, warnings, homeScope, readSettings);
  if (grokCompat.dottedConflict) {
    warnings.push({
      code: "toml-dotted-compat",
      harness: "grok",
      path: grokConfig,
      message: `${grokConfig} defines compat.claude or compat.cursor with dotted keys; Packdeck leaves dotted compat entries untouched`,
    });
  }

  items.push(...scanRootSkills(homes, home, warnings, readSettings, unseen));

  const resolvedHomes = resolveHarnessHomes(homes);
  const grokDisabledHooks = readGrokDisabledHookNames(homes.grok, homeScope);
  const grokSubagentToggles = readGrokSubagentTogglesFromFile(grokConfig, warnings, homeScope);

  // 2. User-root hooks across supported harnesses.
  const grokHooksDir = path.join(homes.grok, "hooks");
  if (fs.existsSync(grokHooksDir)) {
    try {
      for (const entry of fs.readdirSync(grokHooksDir, { withFileTypes: true })) {
        if (!entry.name.endsWith(".json")) continue;
        const full = path.join(grokHooksDir, entry.name);
        const parsed = readJsonSafe(full, warnings, "grok");
        if (!parsed) continue;
        const stem = entry.name.replace(/\.json$/i, "");
        const before = items.length;
        extractHooksFromObject(parsed, "grok", full, items, grokHooksDir, hookHome);
        // Filter out individual handlers disabled in ~/.grok/disabled-hooks using Grok Build's canonical event names.
        if (grokDisabledHooks.size > 0 && parsed.hooks && typeof parsed.hooks === "object" && !Array.isArray(parsed.hooks)) {
          const grokNames = grokJsonHookNames(parsed.hooks as Record<string, unknown>, stem);
          const disabledIndices = new Set<number>();
          let cursor = 0;
          for (const [ev, val] of Object.entries(parsed.hooks as Record<string, unknown>)) {
            const groups = Array.isArray(val) ? val : [];
            for (let gi = 0; gi < groups.length; gi += 1) {
              const g = groups[gi];
              if (!g || typeof g !== "object") continue;
              const rec = g as Record<string, unknown>;
              const list = Array.isArray(rec.hooks) ? rec.hooks : (typeof rec.command === "string" || typeof rec.url === "string" ? [rec] : []);
              for (let hi = 0; hi < list.length; hi += 1) {
                const h = list[hi];
                if (!h || typeof h !== "object") continue;
                const hr = h as Record<string, unknown>;
                const rawTarget = typeof hr.command === "string" ? hr.command : typeof hr.url === "string" ? hr.url : "";
                if (!rawTarget) continue;
                const grokName = Array.isArray(rec.hooks) ? grokNames.get(`${ev}\0${gi}\0${hi}`) : undefined;
                if (grokName && isGrokHookDisabled(grokDisabledHooks, grokName)) disabledIndices.add(cursor);
                cursor += 1;
              }
            }
          }
          if (disabledIndices.size > 0) {
            const kept = items.slice(before).filter((_, idx) => !disabledIndices.has(idx));
            items.splice(before, items.length - before, ...kept);
          }
        }
      }
    } catch (error) {
      warnings.push({ code: "unreadable-path", harness: "grok", path: grokHooksDir, message: `${grokHooksDir} could not be listed (${(error as NodeJS.ErrnoException)?.code ?? "error"})` });
    }
  }
  const grokConfigText = readGrokConfigText(grokConfig, undefined, homeScope);
  if (grokConfigText) extractTomlHooks(homes, grokConfigText, "grok", grokConfig, items, homes.grok, hookHome, grokDisabledHooks, "user");

  for (const file of [path.join(homes.claude, "settings.json"), path.join(homes.claude, "settings.local.json")]) {
    const parsed = readJsonSafe(file, warnings, "claude", homeScope);
    if (parsed) extractHooksFromObject(parsed, "claude", file, items, homes.claude, hookHome);
  }
  const cursorHooks = path.join(resolvedHomes.cursor, "hooks.json");
  let cursorBytes: Buffer | undefined;
  const cursorParsed = readJsonSafe(cursorHooks, warnings, "cursor", homeScope, undefined, {
    strictUtf8: true,
    stripBom: true,
    onBytes: (bytes) => { cursorBytes = bytes; },
  });
  if (cursorParsed) {
    const grokAllowManagedOnly = readGrokAllowManagedHooksOnly(homes, { readSettings });
    const grokCursorFlatFeature = grokCompat.cursor.hooks && grokAllowManagedOnly === false
      ? readGrokCursorHookEntries(homes, { readSettings })
      : false;
    const cursorShadowed = grokCompat.cursor.hooks && grokAllowManagedOnly === false
      && isCursorShadowedByEarlierGrokJson(homes, cursorHooks, grokCompat.claude.hooks);
    const cursorFlatFileAccepted = grokCursorFlatFeature === true && !cursorShadowed
      && cursorBytes !== undefined && grokCursorFlatFileAccepted(cursorBytes, cursorHooks);
    extractHooksFromObject(
      cursorParsed,
      "cursor",
      cursorHooks,
      items,
      path.dirname(cursorHooks),
      hookHome,
      undefined,
      false,
      false,
      undefined,
      (item, { event, flatEntry, entry }) => {
        const grokRuns = grokCompat.cursor.hooks && grokAllowManagedOnly === false && (
          flatEntry
            ? grokCursorFlatFeature === true && grokRunsCursorFlatEntry(event, entry, cursorFlatFileAccepted)
            : grokEventSpec(event) !== null
        );
        if (!grokRuns) item.disabledIn = [...(item.disabledIn ?? []), "grok"];
      },
    );
  }

  const codexHooks = path.join(homes.codex, "hooks.json");
  const codexParsed = readJsonSafe(codexHooks, warnings, "codex", homeScope, undefined, { strictUtf8: true, accept: codexAcceptsHooksJsonText });
  if (codexParsed) extractHooksFromObject({ hooks: runHooks(Object(codexParsed.hooks), codexRuns) }, "codex", codexHooks, items, homes.codex, hookHome);

  const geminiHooks = path.join(homes.gemini, "hooks.json");
  const geminiParsed = readJsonSafe(geminiHooks, warnings, "antigravity", homeScope, undefined, { accept: (_text, parsed) => !antigravityGroupRejection(parsed) });
  if (geminiParsed) extractAntigravityHooksFromObject(geminiParsed, "gemini", geminiHooks, items, homes.gemini, hookHome);

  for (const [rootId, dir, harness] of [
    ["copilot", path.join(resolvedHomes.copilot, "hooks"), "copilot"],
    ["kimi", path.join(resolvedHomes.kimi, "hooks"), "kimi"],
    ["kimi-code", path.join(resolvedHomes.kimiCode, "hooks"), "kimi"],
    ["opencode", path.join(resolvedHomes.opencode, "hooks"), "opencode"],
  ] as const) {
    if (!fs.existsSync(dir)) continue;
    try {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (!entry.name.endsWith(".json")) continue;
        const full = path.join(dir, entry.name);
        const parsed = readJsonSafe(full, warnings, harness);
        if (parsed) extractHooksFromObject(parsed, rootId, full, items, dir, hookHome);
      }
    } catch (error) {
      warnings.push({ code: "unreadable-path", harness, path: dir, message: `${dir} could not be listed (${(error as NodeJS.ErrnoException)?.code ?? "error"})` });
    }
  }
  for (const [rootId, configFile] of [
    ["kimi", path.join(resolvedHomes.kimi, "config.toml")],
    ["kimi-code", path.join(resolvedHomes.kimiCode, "config.toml")],
  ] as const) {
    if (!fs.existsSync(configFile)) continue;
    try {
      const stat = fs.statSync(configFile);
      if (stat.isFile()) extractTomlHooks(homes, fs.readFileSync(configFile, "utf8"), rootId, configFile, items, path.dirname(configFile), hookHome);
    } catch (error) {
      warnings.push({ code: "unreadable-path", harness: "kimi", path: configFile, message: `${configFile} could not be read (${(error as NodeJS.ErrnoException)?.code ?? "error"})` });
    }
  }

  // Executable extension directories cannot be statically verified for duplicate hooks.
  checkExecutableExtensions(path.join(resolvedHomes.pi, "extensions"), "pi", warnings);
  checkExecutableExtensions(path.join(resolvedHomes.opencode, "plugins"), "opencode", warnings);

  // A standalone hook is not evidence of a duplicate load when policy may suppress it.
  if (grokPolicyFiles(homes).some(unreadInLibrary)) {
    for (const item of items) if (item.kind === "hook") item.disabledIn = [...(item.disabledIn ?? []), "grok"];
  }

  // 3. User-root agents across supported harnesses.
  const agentsStart = items.length;
  const agentRoots = subagentFolders(homes);
  for (const { folder, rootId, harness } of agentRoots) scanAgentDirectory(folder, rootId, items, warnings, harness, homeScope);
  const foundAgents = new Set(items.slice(agentsStart).map((item) => item.path));
  for (const copy of unseen) {
    if (copy.kind !== "agent" || foundAgents.has(copy.path)) continue;
    // If only one subagent's directory is closed, the profile may be its only usable copy. Check the root the agent
    // reads, not the target of a link inside it.
    const root = agentRoots.find(({ folder, rootId }) => rootId === copy.root && insideSource(copy.path, folder));
    if (!root || !(isLeftOut(root.folder) || closedBy(root.folder))) continue;
    items.push({ id: `root:${copy.root}:agent:${copy.name}`, kind: "agent", name: copy.name, root: copy.root, sourceKind: "root", path: copy.path, identity: recordedIdentity(copy) });
  }

  // Mark agents explicitly disabled in Grok's [subagents.toggle] so they are not flagged as active duplicates in Grok.
  for (let i = agentsStart; i < items.length; i += 1) {
    const item = items[i];
    if (item.kind !== "agent") continue;
    const disabled = (item.root === "grok" || item.root === "claude") && grokSubagentToggles[item.name] === false;
    if (disabled || unreadInLibrary(grokConfig)) {
      item.disabledIn = [...(item.disabledIn ?? []), "grok"];
    }
  }

  if (grokMode === "disable-compat" && items.some((item) => item.kind === "agent" && item.root === "claude")) {
    warnings.push({
      code: "grok-compat-agents",
      harness: "grok",
      path: path.join(homes.claude, "agents"),
      message: `${agentName("grok")} may still load ~/.claude/agents even when [compat.claude] agents = false; Packdeck omits matching plugin agents for it`,
    });
  }

  return { items, warnings, grokCompat };
}

export function buildProfileItems(
  home: string,
  profiles: readonly Profile[],
  packs: readonly PackRecord[],
  approvals: readonly Approval[],
  switches: readonly SkillSwitch[],
  inventory: Inventory,
  warnings: DedupeWarning[],
  includeInactive = false,
  homes?: Homes,
  skillsOf: typeof inventorySkills = pluginSkills,
  // Receives the hooks written back into each skill, apart from the items a selection works on: the writer keeps such a
  // hook with its skill whatever the settings hold, so a selection could only claim to leave it out.
  skillHooks?: DedupeItem[],
): DedupeItem[] {
  const items: DedupeItem[] = [];
  const packsById = new Map(packs.map((pack) => [pack.id, pack]));
  const ledTo = linksBefore(switchedOffSkills(home, warnings));
  const given = givenHarnesses(packs, switches);

  for (const rawProfile of profiles) {
    if (!includeInactive && !rawProfile.on) continue;
    // Filter unavailable or library-only members during deduplication scans so restore, off, and activeCopies never fail here;
    // turning a profile on refuses a missing pack or library-only member itself, and writing one names each gone skill.
    const profile = {
      ...rawProfile,
      members: rawProfile.members.filter((member) => {
        if (member.kind === "hook" || member.kind === "agent" || member.kind === "mcp" || member.kind === "command") return true;
        const pack = packsById.get(member.packId);
        if (!pack || pack.libraryOnly) return false;
        return !member.skillName || pack.skills.some((skill) =>
          skill.name === member.skillName && (!member.relativePath || skill.relativePath === member.relativePath));
      }),
    };
    const skills = skillsOf(profile, [...packs]);
    if (!skills) continue;
    const slug = pluginSlug(profile.name);
    const seenSkills = new Set<string>();

    for (const skill of skills) {
      const key = path.resolve(skill.directory);
      if (seenSkills.has(key)) continue;
      seenSkills.add(key);
      const harnesses: HarnessId[] = [...given(skill)];
      if (harnesses.length === 0) continue;
      const identity = canonicalSkillIdentity(skill.directory, warnings, undefined, undefined, ledTo);
      if (!identity) continue;
      items.push({
        id: `profile:${slug}:skill:${skill.packId}:${skillLinkName(skill.name)}`,
        kind: "skill",
        name: skill.name,
        root: `profile:${slug}`,
        sourceKind: "profile",
        profileName: profile.name,
        slug,
        skillKey: key,
        path: skill.directory,
        identity,
        targetHarnesses: harnesses,
      });
    }

    const wholePackIds = new Set(
      profile.members.filter(isWholePackMember).map((m) => m.packId),
    );
    const selectedHookIds = new Set(
      profile.members.filter((m) => m.kind === "hook" && m.memberId).map((m) => m.memberId!),
    );
    const selectedAgentMembers = profile.members.filter((m) => m.kind === "agent");
    const candidatePackIds = [
      ...new Set([
        ...wholePackIds,
        ...profile.members
          .filter((m) => (m.kind === "hook" || m.kind === "agent") && !m.packId.startsWith("installed:"))
          .map((m) => m.packId),
      ]),
    ];

    const seenAgents = new Set<string>();
    const seenHooks = new Set<string>();
    for (const packId of candidatePackIds) {
      const pack = packsById.get(packId);
      if (!pack || pack.libraryOnly) continue;
      const isWhole = wholePackIds.has(packId);
      const roots = packParts(packFilesRoot(home, pack.id), pack, inventory, { allowPackageRunners: packageRunnersAllowed(home) });
      for (const parts of roots) {
        for (const hook of parts.hooks) {
          if (!isWhole && !selectedHookIds.has(hook.id)) continue;
          if (seenHooks.has(hook.id)) continue;
          if ((hook.inText && !(skillHooks && isWhole)) || !approvedNow([...approvals], hook)) continue;
          seenHooks.add(hook.id);
          const claudeResult = targetEntry(hook, "claude");
          const grokResult = targetEntry(hook, "grok");
          const agyResult = targetEntry(hook, "antigravity");
          const claudeEntry = "reason" in claudeResult ? null : claudeResult;
          const grokEntry = "reason" in grokResult ? null : grokResult;
          const agyEntry = "reason" in agyResult ? null : agyResult;
          // A wrong-case spelling that an agent ignores cannot cover the accepted event for that agent.
          const sharedEntry = claudeEntry ?? grokEntry;
          if (!sharedEntry && !agyEntry) continue;
          // Direct executables sit in entryPoints at launch[0]; interpreter-launched pack scripts leave
          // entryPoints empty in src/plugin-parts.ts and place the script in named/support at launch[1].
          let scriptBytes: Buffer | null = null;
          let scriptArgv: string[] | null = null;
          let scriptLauncher: string[] | null = null;
          if (hook.entryPoints.length === 1) {
            scriptBytes = hook.support.get(hook.entryPoints[0]) ?? null;
            scriptArgv = hook.launch ? qualifyPackHookWords(hook.launch.slice(1), hook.alias) : null;
            scriptLauncher = normalizeLauncher(hook.runWith);
          } else if (hook.launch && hook.launch.length >= 2 && isInterpreterName(hook.launch[0]) && hook.named.length > 0) {
            const argPath = hook.launch[1].replace(/^\$\{CLAUDE_PLUGIN_ROOT\}\/?/, "").replaceAll("\\", "/");
            const matched = hook.named.find((rel) => rel === argPath) ?? hook.named[0];
            scriptBytes = hook.support.get(matched) ?? null;
            scriptArgv = qualifyPackHookWords(hook.launch.slice(2), hook.alias);
            scriptLauncher = normalizeLauncher([hook.program ?? hook.launch[0]]);
          }
          // The program Packdeck writes before the pack's own script, whether the pack names it or its first line does.
          const [pinned, [file = "", ...argv]] = hook.runWith ? [hook.runWith[0], hook.launch ?? []] : [hook.program, hook.launch?.slice(1) ?? []];
          const startedBytes = file.startsWith(`${ROOT_WORD}/`) ? hook.support.get(path.posix.normalize(file.slice(ROOT_WORD.length).replace(/^\/+/, ""))) : undefined;
          const directArgv = pinned !== null && firstLineGives(pinned, startedBytes) ? qualifyPackHookWords(argv, hook.alias) : null;
          const addHookItem = (
            id: string,
            entry: { entry: Record<string, unknown>; matcher?: string },
            matcher: string,
            targetHarnesses: HarnessId[],
            ask = false,
          ) => {
            const hookType = typeof entry.entry.type === "string" ? entry.entry.type : hook.host ? "http" : "command";
            const target = typeof entry.entry.command === "string"
              ? entry.entry.command
              : typeof entry.entry.url === "string"
                ? entry.entry.url
                : hook.command;
            const identity = comparableHookIdentity(
              hook.event ?? "",
              matcher,
              hookType,
              homeWrittenOut(target, null),
              null,
              scriptBytes,
              "",
              scriptArgv,
              null,
              scriptLauncher,
            );
            const normEvent = normalizeHookEvent(hook.event ?? "");
            const normMatcher = matcher.trim();
            const normTarget = target.trim();
            const startedDirectly = directArgv ? comparableHookIdentity(hook.event ?? "", matcher, hookType, target, null, startedBytes, "", directArgv, null, []).sha256 : undefined;
            const program = ask ? askedProgram(hook) : null;
            const inCodex = program ? targetEntry(hook, "codex") : null;
            const codexCommand = inCodex && !("reason" in inCodex) ? String(inCodex.entry.command) : undefined;
            (hook.inText ? skillHooks! : items).push({
              id,
              kind: "hook",
              name: `${normEvent}:${normMatcher || "*"}:${normTarget}`,
              root: `profile:${slug}`,
              sourceKind: "profile",
              profileName: profile.name,
              slug,
              partId: hook.id,
              ...(hook.inText ? { skillKey: path.dirname(path.resolve(parts.root, hook.config)) } : {}),
              path: path.join(parts.root, hook.config),
              identity: { ...identity, ...(startedDirectly ? { startedDirectly } : {}) },
              targetHarnesses,
              hookMeta: { event: normEvent, matcher: normMatcher, hookType, target: normTarget },
              ...(program && startedDirectly ? {
                asks: {
                  program,
                  startedDirectly,
                  plain: {
                    ...(targetHarnesses.includes("claude") ? { claude: target } : {}),
                    ...(targetHarnesses.includes("grok") ? { grok: target } : {}),
                    ...(targetHarnesses.includes("codex") && codexCommand ? { codex: codexCommand } : {}),
                  },
                },
              } : {}),
            });
          };
          if (sharedEntry) {
            const sharedTargets: HarnessId[] = [];
            if (claudeEntry) sharedTargets.push("claude");
            if (!hook.inText && codexRuns(hook.event ?? "")) sharedTargets.push("codex");
            if (grokEntry) sharedTargets.push("grok");
            addHookItem(
              `profile:${slug}:hook:${hook.id}`,
              sharedEntry,
              sharedEntry.matcher ?? "",
              sharedTargets,
              !hook.inText,
            );
          }
          // Antigravity's hooks.json holds only what targetEntry writes there, with Antigravity's tool names and no
          // matcher outside grouped tool events, so hooks Packdeck leaves out for Antigravity never produce omissions.
          if (agyEntry) {
            addHookItem(
              `profile:${slug}:hook:antigravity:${hook.id}`,
              agyEntry,
              agyEntry.matcher ?? "",
              ["antigravity"],
            );
          }
        }
        for (const agent of parts.agents) {
          const agentName = readAgentNameFromBytes(agent.bytes, agent.name.replace(/\.md$/i, ""));
          const matchedMember = selectedAgentMembers.some(
            (m) =>
              m.packId === packId &&
              (m.memberId === `library:${packId}:agent:${agent.name}` ||
                m.memberId === agent.name ||
                m.memberName?.toLowerCase() === agentName.toLowerCase()),
          );
          if (!isWhole && !matchedMember) continue;
          // Match writeProfilePlugin's first-wins claim so a shadowed second pack's agent cannot omit the first's.
          const claimKey = agent.name.toLowerCase();
          if (seenAgents.has(claimKey)) continue;
          seenAgents.add(claimKey);
          items.push({
            id: `profile:${slug}:agent:${agent.name}`,
            kind: "agent",
            name: agentName,
            root: `profile:${slug}`,
            sourceKind: "profile",
            profileName: profile.name,
            slug,
            partId: agent.name,
            path: path.join(parts.root, agent.file),
            identity: { realPath: null, sha256: fileDigest(agent.bytes), isSymlink: false },
            targetHarnesses: ["claude", "antigravity", "grok"],
          });
        }
      }
    }

    // Read from the same file writeProfilePlugin publishes, which is in Packdeck's disabled folder while one is switched off.
    if (homes) {
      for (const member of selectedAgentMembers) {
        if (!member.packId.startsWith("installed:") || !member.relativePath) continue;
        const resolved = profileOwnFile("agent", home, homes, member.packId, member.relativePath);
        if (!("file" in resolved)) continue;
        const identity = canonicalFileIdentity(resolved.file, warnings);
        if (!identity) continue;
        const fallbackName = path.basename(resolved.file).replace(/\.(?:agent\.md|md)$/i, "");
        const agentName = member.memberName ?? readAgentName(resolved.file, fallbackName);
        const partName = `${skillLinkName(agentName)}.md`;
        const claimKey = partName.toLowerCase();
        if (seenAgents.has(claimKey)) continue;
        seenAgents.add(claimKey);
        items.push({
          id: `profile:${slug}:agent:${member.memberId ?? partName}`,
          kind: "agent",
          name: agentName,
          root: `profile:${slug}`,
          sourceKind: "profile",
          profileName: profile.name,
          slug,
          partId: partName,
          path: resolved.file,
          identity,
          targetHarnesses: ["claude", "antigravity", "grok"],
        });
      }
    }
  }

  return items;
}

function readAgentNameFromBytes(bytes: Buffer, fallback: string): string {
  const matter = readFrontMatter(bytes.subarray(0, SKILL_MD_BYTES).toString("utf8"));
  return frontMatterText(matter, "name") ?? fallback;
}

export function buildApplyDedupePlan(
  home: string,
  homes: Homes,
  profiles: readonly Profile[],
  packs: readonly PackRecord[],
  approvals: readonly Approval[],
  inventory: Inventory,
  switches: readonly SkillSwitch[],
  grokMode: GrokDedupeMode,
  readSettings?: SettingsReader,
  skillsOf: typeof inventorySkills = pluginSkills,
  state = loadState(home),
  trackCovered = false,
): ApplyDedupePlan {
  const closed = agentsLeftOut(homes);
  const recorded = copiesOutOfSight(home, homes, state.installedCopies);
  const { items: scanned, warnings, grokCompat } = scanRootItems(homes, home, grokMode, readSettings, recorded);
  const loadedThen = new Map(recorded.map((copy) => [`${copy.kind}\0${copy.path}`, copy.loadedBy]));
  // The settings of an agent whose own folder is left out cannot say what it switched off, so only what it loaded by the
  // record counts for it: two copies of a skill are better than none.
  const rootItems = scanned.map((item) => {
    const unknown = closed.filter((harness) => !loadedThen.get(`${item.kind}\0${item.path}`)?.includes(harness));
    return unknown.length ? { ...item, disabledIn: [...(item.disabledIn ?? []), ...unknown] } : item;
  });
  // Deduplicate inactive profiles too so generated plugin layouts stay consistent across off(), restore(), and activeCopies().
  const profileItems = buildProfileItems(home, profiles, packs, approvals, switches, inventory, warnings, true, homes, skillsOf);
  const activeSlugs = new Set(profiles.filter((profile) => profile.on).map((profile) => pluginSlug(profile.name)));
  const bySlug = new Map<string, ProfilePluginDedupe>();
  const coveredAt = trackCovered ? new Map<string, string[]>() : undefined;
  const coveredCache = trackCovered ? new Map<DedupeItem, string[]>() : undefined;
  const coveredPathsFor = (covers: Map<DedupeOmission | DedupeStandby, DedupeItem>, entry: DedupeOmission | DedupeStandby): string[] | undefined => {
    if (!coveredCache) return undefined;
    const source = covers.get(entry);
    if (!source) return undefined;
    const cached = coveredCache.get(source);
    if (cached) return cached;
    const paths = [source.path, ...linkedTargets(source.path, source.kind === "skill" ? path.join(source.path, "SKILL.md") : source.path, source.identity.realPath ?? undefined)];
    coveredCache.set(source, paths);
    return paths;
  };
  const omissions: DedupeOmission[] = [];
  const notices: string[] = [];

  const ensureSlug = (slug: string): ProfilePluginDedupe => {
    let entry = bySlug.get(slug);
    if (!entry) {
      entry = { omitSkills: new Map(), omitHooks: new Map(), askHooks: new Map(), omitAgents: new Map() };
      bySlug.set(slug, entry);
    }
    return entry;
  };

  const planned = COPY_HARNESSES.filter((harness) => closed.includes(harness) || !homes.inactiveAgents?.includes(harness));
  for (const harness of planned) {
    const { selection, covers } = selectHarnessDedupeInternal(harness, grokMode, rootItems, profileItems, grokCompat);
    for (const warning of selection.warnings) {
      if (warning.code !== "name-collision" || [...activeSlugs].some((slug) => warning.message.includes(`profile ${profiles.find((p) => pluginSlug(p.name) === slug)?.name ?? slug}`))) {
        warnings.push(warning);
      }
    }
    for (const omission of selection.omissions) {
      const bucket = ensureSlug(omission.slug);
      if (omission.kind === "skill" && omission.skillKey) {
        const set = bucket.omitSkills.get(omission.skillKey) ?? new Set<CopyHarness>();
        set.add(harness);
        bucket.omitSkills.set(omission.skillKey, set);
        const paths = coveredPathsFor(covers, omission);
        if (paths) coveredAt!.set(`${omission.slug}\0${harness}\0skill\0${omission.skillKey}`, paths);
      } else if (omission.kind === "hook" && omission.partId) {
        const set = bucket.omitHooks.get(omission.partId) ?? new Set<CopyHarness>();
        set.add(harness);
        bucket.omitHooks.set(omission.partId, set);
        const paths = coveredPathsFor(covers, omission);
        if (paths) coveredAt!.set(`${omission.slug}\0${harness}\0hook\0${omission.partId}`, paths);
      } else if (omission.kind === "agent" && omission.partId) {
        const set = bucket.omitAgents.get(omission.partId) ?? new Set<CopyHarness>();
        set.add(harness);
        bucket.omitAgents.set(omission.partId, set);
        const paths = coveredPathsFor(covers, omission);
        if (paths) coveredAt!.set(`${omission.slug}\0${harness}\0agent\0${omission.partId}`, paths);
      }
      if (activeSlugs.has(omission.slug)) {
        omissions.push(omission);
        notices.push(`${omission.profileName}: omitted ${omission.kind} ${omission.name} for ${harness} (${omission.reason})`);
      }
    }
    for (const standby of selection.standbys) {
      const { askHooks } = ensureSlug(standby.slug);
      askHooks.set(standby.partId, new Set([...(askHooks.get(standby.partId) ?? []), harness]));
      const paths = coveredPathsFor(covers, standby);
      if (paths) coveredAt!.set(`${standby.slug}\0${harness}\0standby\0${standby.partId}`, paths);
      if (activeSlugs.has(standby.slug)) notices.push(`${standby.profileName}: hook ${standby.name} runs for ${harness} only where it cannot find ${standby.program} (${standby.reason})`);
    }
  }

  // Always inspect Claude's enabledPlugins even if Claude is paused in Packdeck, because Grok still reads it.
  const claudePd = readClaudePdPlugins(homes.claude);
  const claudePdSlugs = new Set<string>([...claudePd.enabled, ...claudePd.installed]);

  for (const warning of warnings) {
    // The switch names a folder it leaves out once itself.
    if (warning.path !== undefined && isLeftOut(warning.path)) continue;
    if (warning.code === "broken-symlink" || warning.code === "symlink-cycle" || warning.code === "unreadable-path" || warning.code === "toml-dotted-compat" || warning.code === "name-collision") {
      notices.push(`Dedupe warning: ${warning.message}`);
    }
  }

  const installed = rootItems.flatMap((item): InstalledCopy[] => {
    const { kind, name, root, path: at, identity } = item;
    if (kind === "hook" || !identity.realPath) return [];
    const loadedBy = planned.filter((harness) => {
      const reads = harnessReads(harness, grokMode, grokCompat);
      return (kind === "skill" ? reads.skills : reads.agents).includes(root) && !item.disabledIn?.includes(harness);
    });
    return loadedBy.length ? [{ kind, name, root, path: at, realPath: identity.realPath, sha256: identity.sha256, loadedBy }] : [];
  });

  return { bySlug, ...(coveredAt ? { coveredAt } : {}), grokMode, claudePdSlugs, omissions, warnings, notices, installed };
}

// What stops a check or a write that has to know what an agent's plugins folder, or one profile's plugin in it, holds. It
// keeps the system's code, by which a caller can still tell a closed folder from a file in its place.
export function cannotCheckPlugins(harness: HarnessId, folder: ClosedFolder, outcome = ""): PackdeckError {
  const message = `${couldNotOpen(folder)}, so it cannot check what ${agentName(harness)} loads from there${outcome}. Once you can open that folder, try again.`;
  return Object.assign(new PackdeckError(message), { code: folder.error.code });
}

// While only showing, a folder can also be reported that the fix would leave alone, such as the one that hides a recorded
// plugin of a profile that is off.
const stopAt = (harness: HarnessId, outcome?: string): UnopenedGrokFolder => (folder, error, blocksFix) => {
  if (blocksFix) throw cannotCheckPlugins(harness, { path: folder, error }, outcome);
};

function resolveGrokPluginsDir(grokHome: string): string {
  const raw = path.join(grokHome, "plugins");
  try {
    return resolveLinks(raw);
  } catch {
    return path.resolve(raw);
  }
}

// blocksFix is false for a folder the duplicate fix leaves alone.
export type UnopenedGrokFolder = (folder: string, error: NodeJS.ErrnoException, blocksFix: boolean) => void;

export function evaluateGrokFallbacks(
  homes: Homes,
  profiles: readonly Profile[],
  recordedSlugs: readonly string[],
  warnings?: DedupeWarning[],
  unopened?: UnopenedGrokFolder,
): GrokFallbackStatus[] {
  const homeScope = homes.userHome ?? "";
  if (!isOpenFolder(homes.grok) || homes.inactiveAgents?.includes("grok")) return [];
  const grokConfig = path.join(homes.grok, "config.toml");
  const text = readGrokConfigText(grokConfig, warnings, homeScope);
  const safeArray = (table: string, key: string): Set<string> => {
    try {
      return new Set(tomlStringArrayItems(text, table, key).map((item) => item.value));
    } catch (error) {
      unreadSetting(grokConfig, error);
      warnings?.push({ code: "unreadable-path", harness: "grok", path: grokConfig, message: `Could not parse [${table}].${key} in ${grokConfig} (${(error as Error).message})` });
      return new Set();
    }
  };
  const grokEnabled = safeArray("plugins", "enabled");
  const grokDisabled = safeArray("plugins", "disabled");
  const settingsUnknown = unreadInLibrary(grokConfig);
  const claudePd = readClaudePdPlugins(homes.claude);
  const unknownOverrides = ["settings.json", "settings.local.json"].some((name) => unreadInLibrary(path.join(homes.claude, name)));

  const recordedSet = new Set(recordedSlugs.filter(isPluginSlug));
  const sourcesBySlug = new Map<string, Set<GrokFallbackStatus["sources"][number]>>();
  const addSource = (slug: string, source: GrokFallbackStatus["sources"][number]) => {
    const set = sourcesBySlug.get(slug) ?? new Set();
    set.add(source);
    sourcesBySlug.set(slug, set);
  };
  const activeProfileSlugs = new Set<string>();
  for (const profile of profiles) {
    const slug = pluginSlug(profile.name);
    addSource(slug, "profile");
    if (profile.on) activeProfileSlugs.add(slug);
  }
  for (const slug of recordedSet) addSource(slug, "recorded");
  for (const slug of claudePd.enabled) addSource(slug, "claude-enabled");
  for (const slug of claudePd.installed) addSource(slug, "claude-installed");

  const grokPluginsDir = resolveGrokPluginsDir(homes.grok);
  // Whether something lies under a plugin's name. While only showing, or for a caller that hears of it through unopened, a
  // folder that keeps Packdeck from telling is named and the answer is undefined; anywhere else the work stops, because a
  // write has to know whose plugin it would touch.
  const lookUp = (slug: string, blocksFix: boolean): boolean | undefined => {
    try {
      return fs.lstatSync(path.join(grokPluginsDir, slug), { throwIfNoEntry: false }) !== undefined;
    } catch (error) {
      const folder = { path: path.join(homes.grok, "plugins"), error: error as NodeJS.ErrnoException };
      if (!isShowing() && !unopened) throw cannotCheckPlugins("grok", folder);
      unopened?.(folder.path, folder.error, blocksFix);
      return undefined;
    }
  };
  const out: GrokFallbackStatus[] = [];
  for (const [slug, sources] of [...sourcesBySlug].sort(([a], [b]) => a.localeCompare(b))) {
    const desired = activeProfileSlugs.has(slug) ? "enabled" : "disabled";
    const inGrokEnabled = grokEnabled.has(slug);
    const inGrokDisabled = grokDisabled.has(slug);
    // A recorded plugin is Packdeck's own, so it is looked for only to name a folder that hides it: while showing, and for
    // a caller that hears of such a folder and whose answer the plugin of a profile that is on is part of.
    const recorded = recordedSet.has(slug);
    const checkOnFix = !recorded || desired === "enabled";
    const found = recorded && !isShowing() && !(unopened && checkOnFix) ? true : lookUp(slug, checkOnFix);
    const foreign = !recorded && found === true;
    // An unmanaged folder remains a confirmed finding, independent of the fallback lists.
    if (settingsUnknown && !foreign) continue;
    const claudeCouldLeak = sources.has("claude-enabled") || (!unknownOverrides && sources.has("claude-installed"));
    // One that could not be looked up may be someone else's, so it is not called a leak that the fix would end.
    const leaked = (recorded || found === false) && (
      (desired === "disabled" && claudeCouldLeak && !inGrokDisabled) ||
      (inGrokEnabled && inGrokDisabled) ||
      (desired === "disabled" && inGrokEnabled)
    );
    out.push({ slug, sources: [...sources], desired, inGrokEnabled, inGrokDisabled, ...(foreign ? { foreign: true } : {}), leaked });
  }
  return out;
}

export function verifyGrokInspect(
  homes: Homes,
  options?: { grokBin?: string; timeoutMs?: number },
): GrokInspectVerification {
  const bin = options?.grokBin ?? "grok";
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-grok-inspect-"));
  try {
    const workDir = path.join(scratch, "cwd");
    const leaderSock = path.join(scratch, "leader.sock");
    fs.mkdirSync(workDir, { recursive: true });
    const userHome = homes.userHome ?? path.dirname(homes.claude);
    const hookHome = readHookHome(homes);
    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH,
      ...(process.platform === "win32"
        ? {
            SystemRoot: process.env.SystemRoot,
            WINDIR: process.env.WINDIR,
            COMSPEC: process.env.COMSPEC,
            PATHEXT: process.env.PATHEXT,
            TEMP: process.env.TEMP ?? os.tmpdir(),
            TMP: process.env.TMP ?? os.tmpdir(),
            APPDATA: process.env.APPDATA,
            LOCALAPPDATA: process.env.LOCALAPPDATA,
            SYSTEMDRIVE: process.env.SYSTEMDRIVE,
          }
        : {}),
      HOME: userHome,
      USERPROFILE: userHome,
      GROK_HOME: homes.grok,
      CLAUDE_CONFIG_DIR: homes.claude,
      CODEX_HOME: homes.codex,
      XDG_CONFIG_HOME: path.join(userHome, ".config"),
    };
    const isWindowsCmdShim = process.platform === "win32" && /\.(?:cmd|bat)$/i.test(bin);
    const command = isWindowsCmdShim ? (process.env.COMSPEC || "cmd.exe") : bin;
    const args = isWindowsCmdShim
      ? ["/d", "/c", bin, "inspect", "--json", "--leader-socket", leaderSock]
      : ["inspect", "--json", "--leader-socket", leaderSock];
    const timeout = options?.timeoutMs ?? 15_000;
    // The Store package runs grok outside itself, or the new folders grok makes would be redirected.
    const res = inStorePackage()
      ? spawnSyncOutsidePackage(command, args, { cwd: workDir, env, timeout })
      : spawnSync(command, args, { cwd: workDir, env, encoding: "utf8", timeout });
    if (res.error) {
      const code = (res.error as NodeJS.ErrnoException).code;
      return {
        available: false,
        error: code === "ENOENT" ? "grok CLI is not installed on PATH" : res.error.message,
        duplicateSkills: [],
        duplicateHooks: [],
        duplicateAgents: [],
        leakedClaudePlugins: [],
        clean: false,
      };
    }
    if (res.status !== 0) {
      return {
        available: false,
        error: (res.stderr || res.stdout || `grok inspect exited with ${res.status}`).trim(),
        duplicateSkills: [],
        duplicateHooks: [],
        duplicateAgents: [],
        leakedClaudePlugins: [],
        clean: false,
      };
    }
    const parsed = JSON.parse(res.stdout) as {
      grokVersion?: string;
      skills?: Array<{ name: string; disabled?: boolean; compatibilityStatus?: string; collidesWith?: string; source?: { type?: string; plugin_name?: string; path?: string } }>;
      hooks?: Array<{ event?: string; matcher?: string | null; hookType?: string; target?: string; disabled?: boolean; compatibilityStatus?: string; source?: { type?: string; plugin_name?: string; path?: string } }>;
      agents?: Array<{ name: string; disabled?: boolean; source?: { type?: string; plugin_name?: string; path?: string } }>;
      plugins?: Array<{ name: string; enabled?: boolean; path?: string }>;
    };

    const disabledSkillNames = new Set(
      (parsed.skills ?? [])
        .filter((s) => Boolean(s.disabled || s.compatibilityStatus === "disabled"))
        .map((s) => s.name.toLowerCase()),
    );
    const activeSkills = (parsed.skills ?? []).filter((s) => !s.disabled && s.compatibilityStatus !== "disabled");
    const skillsByName = new Map<string, Array<{ source: string; collidesWith?: string }>>();
    for (const skill of activeSkills) {
      const key = skill.name.toLowerCase();
      const label = skill.source?.plugin_name ? `plugin:${skill.source.plugin_name}` : `${skill.source?.type ?? "user"}:${skill.source?.path ?? ""}`;
      const list = skillsByName.get(key) ?? [];
      list.push({ source: label, collidesWith: skill.collidesWith });
      skillsByName.set(key, list);
    }
    const duplicateSkills: GrokInspectVerification["duplicateSkills"] = [];
    for (const [name, list] of skillsByName) {
      // Grok inspect reports collidesWith against disabled compat entries too; ignore a collision
      // when only one active skill carries that name and the colliding entry is disabled.
      const realCollision = list.find((item) => {
        if (!item.collidesWith) return false;
        const target = item.collidesWith.toLowerCase();
        if (target === name) return list.length > 1 || !disabledSkillNames.has(name);
        return (skillsByName.get(target)?.length ?? 0) > 0 || !disabledSkillNames.has(target);
      });
      if (list.length > 1 || realCollision) {
        duplicateSkills.push({
          name,
          sources: list.map((item) => item.source),
          ...(realCollision?.collidesWith ? { collidesWith: realCollision.collidesWith } : {}),
        });
      }
    }

    const pluginPathsByName = new Map<string, string>();
    for (const plugin of parsed.plugins ?? []) {
      if (plugin.name && plugin.path) pluginPathsByName.set(plugin.name, plugin.path);
    }

    const activeHooks = (parsed.hooks ?? []).filter((h) => !h.disabled && h.compatibilityStatus !== "disabled");
    const expandedHooks: Array<{ event: string; matcher: string; target: string; identity: CanonicalIdentity; source: string }> = [];
    for (const hook of activeHooks) {
      if (hook.hookType === "file" && hook.target && fs.existsSync(hook.target)) {
        const pluginLabel = hook.source?.plugin_name ? `plugin:${hook.source.plugin_name}` : `file:${hook.target}`;
        const pluginRoot = (hook.source?.plugin_name && pluginPathsByName.get(hook.source.plugin_name))
          || (path.basename(path.dirname(hook.target)) === "hooks" ? path.dirname(path.dirname(hook.target)) : path.dirname(hook.target));
        try {
          const fileObj = JSON.parse(fs.readFileSync(hook.target, "utf8")) as Record<string, unknown>;
          const tempItems: DedupeItem[] = [];
          extractHooksFromObject(fileObj, pluginLabel, hook.target, tempItems, path.dirname(hook.target), hookHome, pluginRoot, Boolean(hook.source?.plugin_name));
          for (const item of tempItems) {
            if (item.hookMeta) {
              expandedHooks.push({
                event: item.hookMeta.event,
                matcher: item.hookMeta.matcher,
                target: item.hookMeta.target,
                identity: item.identity,
                source: pluginLabel,
              });
            }
          }
        } catch {
          // Leave unparseable plugin hook file unexpanded.
        }
        continue;
      }
      if (hook.target) {
        const label = hook.source?.plugin_name ? `plugin:${hook.source.plugin_name}` : `${hook.source?.type ?? "user"}:${hook.source?.path ?? ""}`;
        const hookType = (hook.hookType ?? "command").trim().toLowerCase();
        const baseDir = hook.source?.path ? (fs.existsSync(hook.source.path) && fs.statSync(hook.source.path).isDirectory() ? hook.source.path : path.dirname(hook.source.path)) : userHome;
        const home = hookHome({ command: hook.target, sourceFile: hook.source?.path ?? "" }).everywhere;
        const identity = writtenHookIdentity({ event: hook.event ?? "", matcher: hook.matcher ?? "", hookType, target: hook.target, argv: null }, baseDir, { home });
        expandedHooks.push({
          event: normalizeHookEvent(hook.event ?? ""),
          matcher: (hook.matcher ?? "").trim(),
          target: hook.target.trim().replace(/\s+/g, " "),
          identity,
          source: label,
        });
      }
    }
    const distinctHooks: Array<{ identity: CanonicalIdentity; listed: GrokInspectVerification["duplicateHooks"][number] }> = [];
    for (const { identity, source, ...hook } of expandedHooks) {
      const existing = distinctHooks.find((item) => sameContent(item.identity, identity));
      if (existing) existing.listed.sources.push(source);
      else distinctHooks.push({ identity, listed: { ...hook, sources: [source] } });
    }
    const duplicateHooks = distinctHooks.map((item) => item.listed).filter((entry) => entry.sources.length > 1);

    const activeAgents = (parsed.agents ?? []).filter((a) => !a.disabled && a.source?.type !== "builtin");
    const agentsByBaseName = new Map<string, string[]>();
    for (const agent of activeAgents) {
      const baseName = agent.source?.plugin_name && agent.name.startsWith(`${agent.source.plugin_name}:`)
        ? agent.name.slice(agent.source.plugin_name.length + 1).toLowerCase()
        : agent.name.toLowerCase();
      const label = agent.source?.plugin_name ? `plugin:${agent.source.plugin_name}` : `${agent.source?.type ?? "user"}:${agent.source?.path ?? ""}`;
      const list = agentsByBaseName.get(baseName) ?? [];
      list.push(label);
      agentsByBaseName.set(baseName, list);
    }
    const duplicateAgents = [...agentsByBaseName]
      .filter(([, sources]) => sources.length > 1)
      .map(([name, sources]) => ({ name, sources }));

    const rawClaudePlugins = path.join(homes.claude, "plugins");
    const claudePluginsRoot = normalizePath(fs.existsSync(rawClaudePlugins) ? resolveLinks(rawClaudePlugins) : rawClaudePlugins);
    const isUnderClaudePlugins = (pluginPath: string): boolean => {
      const resolved = normalizePath(fs.existsSync(pluginPath) ? resolveLinks(pluginPath) : pluginPath);
      const rel = path.relative(claudePluginsRoot, resolved);
      return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
    };
    const leakedClaudePlugins = (parsed.plugins ?? [])
      .filter((plugin) => plugin.enabled && isPluginSlug(plugin.name) && plugin.path && isUnderClaudePlugins(plugin.path))
      .map((plugin) => plugin.name);

    const clean =
      duplicateSkills.length === 0 &&
      duplicateHooks.length === 0 &&
      duplicateAgents.length === 0 &&
      leakedClaudePlugins.length === 0;

    return {
      available: true,
      grokVersion: parsed.grokVersion,
      duplicateSkills,
      duplicateHooks,
      duplicateAgents,
      leakedClaudePlugins,
      clean,
    };
  } catch (error) {
    return {
      available: false,
      error: (error as Error).message,
      duplicateSkills: [],
      duplicateHooks: [],
      duplicateAgents: [],
      leakedClaudePlugins: [],
      clean: false,
    };
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

// Hears of a folder that keeps Packdeck from a profile's plugin. above is true when that folder is no one plugin's, such as
// ~/.codex/plugins, so that other plugins lie in it too.
export type UnopenedPlugin = (folder: string, error: NodeJS.ErrnoException, above?: boolean) => void;

// Names the closed folder that hides copy, a profile's plugin that an agent may load from its own folders. Nothing stops
// there: Packdeck writes no such copy, so the check warns and every switch goes on. Whoever shows an agent's closed home
// names that folder itself.
function tellOfHiddenCopy(harness: "codex" | "antigravity", agentHome: string, copy: string, hidden: ClosedFolder, warnings?: DedupeWarning[], unopenedPlugin?: UnopenedPlugin): void {
  if (closedBy(agentHome)) return;
  pushWarningOnce(warnings, { code: "unreadable-path", harness, path: hidden.path, message: `${hidden.path} could not be read (${hidden.error.code ?? "error"})` });
  unopenedPlugin?.(hidden.path, hidden.error, hidden.path !== copy);
}

// The copy of a profile's plugin that Codex runs, or undefined when it holds none. Codex 0.179 and 0.180 pick it this
// way: only a plain folder with a version's name counts, one named local comes first, and otherwise the highest version.
// Every version Packdeck writes starts 0.0.0-h, and Codex orders those as text.
export function codexVersion(entries: ReturnType<FolderView["list"]>): string | undefined {
  const versions = entries.filter((entry) => entry.isDirectory() && /^[\w.+-]+$/.test(entry.name)).map((entry) => entry.name).sort();
  return versions.includes("local") ? "local" : versions.at(-1);
}

// When a closed folder hides the copy, that folder is named and whoever asked goes by Packdeck's own folder.
export function codexCopy(codexHome: string, slug: string, warnings?: DedupeWarning[], unopenedPlugin?: UnopenedPlugin, view: FolderView = DISK): string | undefined {
  const cache = path.join(codexHome, "plugins", "cache", "packdeck", slug);
  try {
    const version = codexVersion(view.list(cache));
    if (version === undefined) return undefined;
    const copy = path.join(cache, version);
    // A folder that can be listed but not entered still gives its names, and nothing in it can be read.
    view.isLink(copy);
    return copy;
  } catch (error) {
    if (view !== DISK && !isGone(error)) throw error;
    // A folder that can only be entered is not closed to a name in it, but nothing tells which version Codex runs.
    if (!isGone(error)) tellOfHiddenCopy("codex", codexHome, cache, outermostClosed(cache) ?? { path: cache, error: error as NodeJS.ErrnoException }, warnings, unopenedPlugin);
    return undefined;
  }
}

export function antigravityPluginEnabled(plugins: unknown, slug: string): boolean {
  if (antigravityRefusedEntries(plugins).length > 0) return true;
  return (plugins as Record<string, { enabled?: unknown }> | null | undefined)?.[slug]?.enabled !== false;
}

interface LoadedPlugin {
  harness: CopyHarness;
  // Missing for a copy Antigravity keeps under the name of a profile since renamed or deleted.
  profile?: Profile;
  slug: string;
  folder: string;
  installedInCodex: boolean;
  manifest?: Record<string, unknown> | null;
}

// What Deduplicate can act on in place: refresh a plugin copy, switch off a copy it does not replace, update Grok's
// fallback list or disable-compat keys, or leave the entry alone.
export type DedupeChangeTarget =
  | { kind: "copy"; harness: CopyHarness; slug: string; profile?: Profile; installedInCodex: boolean }
  | { kind: "grok-fallback"; slug: string }
  | { kind: "grok-compat" };

type RenderedCopy = {
  files: ReadonlyMap<string, Buffer>;
  helpers: ReadonlyMap<string, { folder: string; from: string }>;
  readHelper: (from: string, remaining: number) => Buffer;
};
type CopyChange = "settings" | "disable" | { preview: () => RenderedCopy } | undefined;
export type DedupeCopyChange = (target: DedupeChangeTarget) => CopyChange;

function probeAntigravityEntry(
  target: string,
  kind: "dir" | "file",
  reportAt: string,
  warnings?: DedupeWarning[],
): boolean {
  try {
    const stat = fs.statSync(target);
    return kind === "dir" ? stat.isDirectory() : stat.isFile();
  } catch (error) {
    if (!isGone(error)) {
      pushWarningOnce(warnings, {
        code: "unreadable-path",
        harness: "antigravity",
        path: reportAt,
        message: `${reportAt} could not be read (${(error as NodeJS.ErrnoException).code ?? "error"})`,
      });
    }
    return false;
  }
}

// The copies Antigravity holds under a name no profile has now. Another plugin's name can start with pd- too, so one of
// three things must tie the copy to Packdeck. Its own list of parts is often the only one left: removing a pack takes the
// generated plugin away, and a copy the person installed has no record. A closed copy hides that list, so dedupe warns on any
// closed pd-* copy it cannot inspect, while a caller watching unopened folders hears of it only when that folder itself is
// closed and one of the other two ties it to Packdeck. The hook readers need only copies with hooks.json. Dedupe and
// Loadout also need hookless copies, but Loadout must not follow links to establish a tie.
export function formerAntigravityCopies(
  home: string,
  gemini: string,
  current: ReadonlySet<string>,
  recorded: readonly string[],
  warnings?: DedupeWarning[],
  onClosed?: (slug: string, folder: string, error: NodeJS.ErrnoException) => void,
  parts: "hooks" | "all" | "plain" = "hooks",
): { slug: string; folder: string }[] {
  const root = path.join(gemini, "plugins");
  const generated = path.join(home, "generated", "marketplace", "plugins");
  try {
    // The record names each copy by where its folder really is, so a home reached through a link is resolved first.
    const place = fs.realpathSync.native(root);
    const slugs = fs.readdirSync(root).filter((slug) => isPluginSlug(slug) && !current.has(slug)).sort();
    // A folder without search permission can still be listed while nothing inside it can be opened.
    const closed = closedBy(root);
    if (closed) {
      if (!closedBy(gemini)) {
        pushWarningOnce(warnings, { code: "unreadable-path", harness: "antigravity", path: root, message: `${root} could not be listed (${closed.code ?? "error"})` });
      }
      return [];
    }
    const known = new Set(recorded.map(normalizePath));
    const found: { slug: string; folder: string }[] = [];
    for (const slug of slugs) {
      const folder = path.join(root, slug);
      if (parts === "plain") {
        try {
          if (fs.lstatSync(folder).isSymbolicLink()) {
            const tiedOutside = known.has(normalizePath(path.join(place, slug)))
              || probeAntigravityEntry(path.join(generated, slug), "dir", path.join(generated, slug), warnings);
            if (tiedOutside) found.push({ slug, folder });
            continue;
          }
        } catch (error) {
          if (!isGone(error)) {
            pushWarningOnce(warnings, {
              code: "unreadable-path",
              harness: "antigravity",
              path: folder,
              message: `${folder} could not be read (${(error as NodeJS.ErrnoException).code ?? "error"})`,
            });
          }
          continue;
        }
      }
      if (!probeAntigravityEntry(folder, "dir", folder, warnings)) continue;
      if (parts !== "plain" && !probeAntigravityEntry(path.join(folder, "hooks.json"), "file", folder, warnings)) {
        // Reuse the probe's warning above and report only when this folder itself is closed and tied outside it.
        const error = closedBy(folder);
        if (error && onClosed && !closedBy(root) && (known.has(normalizePath(path.join(place, slug))) || probeAntigravityEntry(path.join(generated, slug), "dir", path.join(generated, slug), warnings))) {
          onClosed(slug, folder, error);
        }
        if (error || parts === "hooks") continue;
      }
      const hasPlainPartsRecord = (marker: string): boolean => {
        try {
          const stat = fs.lstatSync(marker);
          if (stat.isSymbolicLink()) {
            pushWarningOnce(warnings, {
              code: "unreadable-path",
              harness: "antigravity",
              path: marker,
              message: `${marker} skipped because it is a symbolic link`,
            });
            return false;
          }
          return stat.isFile();
        } catch (error) {
          if (!isGone(error)) {
            pushWarningOnce(warnings, {
              code: "unreadable-path",
              harness: "antigravity",
              path: folder,
              message: `${folder} could not be read (${(error as NodeJS.ErrnoException).code ?? "error"})`,
            });
          }
          return false;
        }
      };
      const tied = known.has(normalizePath(path.join(place, slug)))
        || probeAntigravityEntry(path.join(generated, slug), "dir", path.join(generated, slug), warnings)
        || (parts !== "plain"
          ? probeAntigravityEntry(path.join(folder, PARTS_RECORD), "file", folder, warnings)
          : hasPlainPartsRecord(path.join(folder, PARTS_RECORD)));
      if (tied) found.push({ slug, folder });
    }
    return found;
  } catch (error) {
    // Whoever shows a closed Antigravity home names that folder itself.
    if (!isGone(error) && !closedBy(gemini)) {
      pushWarningOnce(warnings, { code: "unreadable-path", harness: "antigravity", path: root, message: `${root} could not be listed (${(error as NodeJS.ErrnoException).code ?? "error"})` });
    }
    return [];
  }
}

// When ~/.gemini/config/plugins itself cannot be entered, only a saved profile, the install record or a generated plugin can
// name a copy Antigravity may still load from it. When it can still be listed, check its own names against the record or
// generated directory by name, and fall back to outside names only when listing fails. One name suffices to report it once.
function hiddenAntigravitySlug(
  root: string,
  generated: string,
  current: ReadonlySet<string>,
  recorded: readonly string[],
  enabled: (slug: string) => boolean,
): string | undefined {
  const saved = [...current].find(enabled);
  if (saved) return saved;
  const former = (slug: string) => isPluginSlug(slug) && !current.has(slug) && enabled(slug);
  let place: string;
  try { place = normalizePath(fs.realpathSync.native(root)); } catch { place = normalizePath(root); }
  const known = new Set(recorded.map(normalizePath).filter((file) => path.dirname(file) === place).map((file) => path.basename(file)));
  try {
    return fs.readdirSync(root).filter(former).sort()
      .find((slug) => known.has(slug) || probeAntigravityEntry(path.join(generated, slug), "dir", path.join(generated, slug)));
  } catch {
    const generatedNames = folderEntries(generated, undefined).filter((entry) => entry.isDirectory()).map((entry) => entry.name);
    return [...known, ...generatedNames].find(former);
  }
}

// The plugin folders each agent loads for the profiles. Claude Code is given Packdeck's own. Codex runs the copy it
// installed, which falls behind Packdeck's own when an install fails, so its copy counts wherever it holds one. Grok Build
// loads the copy in its plugins folder unless its config disables it. Packdeck delivers no plugin to Antigravity, so what
// it writes for Antigravity runs nowhere: only a copy installed there earlier counts, and only while Antigravity accepts
// its manifest, no earlier loaded plugin shares its name and Antigravity's config allows it (needing { enabled: true }
// when the manifest sets disabled: true), not the profile's switch. Such a copy stays under its old name when its
// profile is renamed or deleted, and still counts while those same rules load it. unopenedCopies holds each folder that
// hides whether Antigravity loads a current profile's copy. No such copy is in plugins, so a check that may write has to
// stop at those folders.
export function loadedPlugins(
  home: string,
  homes: Homes,
  profiles: readonly Profile[],
  warnings?: DedupeWarning[],
  unopened?: UnopenedGrokFolder,
  unopenedPlugin?: UnopenedPlugin,
  formerParts: "hooks" | "all" = "all",
  afterApply?: (inspection: AntigravityPluginInspection) => Map<string, AntigravityPluginState>,
): { plugins: LoadedPlugin[]; grokFallbacks: GrokFallbackStatus[]; unopenedCopies: ClosedFolder[] } {
  const grokPluginsDir = resolveGrokPluginsDir(homes.grok);
  const { state, error: stateError } = readState(home);
  // Only state.json tells Packdeck's folders from someone else's. While it cannot be read, each folder there by a profile's
  // name counts, since Grok Build loads it whoever put it there.
  const recordedGrokSlugs = stateError
    ? profiles.map((profile) => pluginSlug(profile.name)).filter((slug) => fs.existsSync(path.join(grokPluginsDir, slug)))
    : Object.keys(state.grokPlugins ?? {})
      .filter((dest) => normalizePath(path.dirname(dest)) === normalizePath(grokPluginsDir))
      .map((dest) => path.basename(dest));
  const grokFallbacks = evaluateGrokFallbacks(homes, profiles, recordedGrokSlugs, warnings, unopened);
  const inGrok = new Set(grokFallbacks.filter((item) => !item.inGrokDisabled && (item.inGrokEnabled || item.sources.includes("recorded"))).map((item) => item.slug));
  const agy: AntigravityPluginInspection | null = (() => {
    if (homes.inactiveAgents?.includes("antigravity")) return null;
    const userHome = resolveHarnessHomes(homes).userHome;
    const config = path.join(homes.gemini, "config.json");
    // Retain Library's settingsError notice while keeping the native 256 KiB, boundary and JSON rules authoritative.
    if (readingLibrary()) readAntigravitySettings(config);
    return antigravityPluginStates(homes.gemini, userHome, {
      extraConfigUnread: readingLibrary() && unreadInLibrary(config),
    });
  })();
  const projected = agy && afterApply?.(agy);
  const unopenedCopies: ClosedFolder[] = [];
  const noteAntigravityNotLoaded = (entry: AntigravityPluginState | undefined, folder: string, slug: string, former = false) => {
    const closed = entry?.state === "unknown" && entry.folder ? entry.unopenedFolders.flatMap((item) => closedAt(item.path) ?? []) : [];
    for (const item of closed) unopenedPlugin?.(item.path, item.error);
    if (closed.length && !former) {
      unopenedCopies.push(...closed);
      return;
    }
    if (entry?.unusableManifest && !former) {
      const reason = entry.manifestStatus === "rejected" ? "does not hold a JSON object" : "could not be read";
      pushWarningOnce(warnings, { code: "unreadable-path", harness: "antigravity", path: entry.unusableManifest, message: `${entry.unusableManifest} ${reason}` });
      return;
    }
    if (entry?.state === "unknown" && entry.folder) {
      pushWarningOnce(warnings, { code: "unreadable-path", harness: "antigravity", path: folder, message: `${folder}: ${entry.stateDetail}` });
      return;
    }
    const skipped = agy?.catalog.skippedPlugins.get(slug);
    if (skipped) {
      pushWarningOnce(warnings, { code: "unreadable-path", harness: "antigravity", path: folder, message: `${folder}: ${skipped}` });
    }
  };
  const generated = path.join(home, "generated", "marketplace", "plugins");
  const places: Record<Exclude<CopyHarness, "antigravity">, { root: string; loads: (slug: string, on: boolean) => boolean }> = {
    claude: { root: generated, loads: (_, on) => on },
    codex: { root: generated, loads: (_, on) => on },
    grok: { root: grokPluginsDir, loads: (slug, on) => on && inGrok.has(slug) },
  };
  const plugins: LoadedPlugin[] = COPY_HARNESSES
    .filter((harness) => !homes.inactiveAgents?.includes(harness))
    .flatMap((harness) => profiles.flatMap((profile): LoadedPlugin[] => {
      const slug = pluginSlug(profile.name);
      if (harness === "antigravity") {
        const current = agy?.states.get(slug);
        const entry = current?.state === "off" ? projected?.get(slug) ?? current : current;
        const folder = entry?.folder ?? path.join(homes.gemini, "plugins", slug);
        if (entry?.state === "on") return [{ harness, profile, slug, folder, installedInCodex: false, manifest: entry.manifest }];
        noteAntigravityNotLoaded(entry, folder, slug);
        return [];
      }
      if (!places[harness].loads(slug, profile.on)) return [];
      const installed = harness === "codex" ? codexCopy(homes.codex, slug, warnings, unopenedPlugin) : undefined;
      const folder = installed ?? path.join(places[harness].root, slug);
      return fs.existsSync(folder) ? [{ harness, profile, slug, folder, installedInCodex: installed !== undefined }] : [];
    }));
  if (!homes.inactiveAgents?.includes("antigravity")) {
    const current = new Set(profiles.map(({ name }) => pluginSlug(name)));
    const enabled = (slug: string) => agy?.states.get(slug)?.state !== "off";
    const root = path.join(homes.gemini, "plugins");
    const denied = closedBy(root);
    const recorded = Object.keys(state.antigravityCopies ?? {});
    const hidden = denied ? hiddenAntigravitySlug(root, generated, current, recorded, enabled) : undefined;
    // If a known enabled plugin cannot be looked up, listing for older copies would only warn again for the same folder.
    if (denied && hidden) {
      tellOfHiddenCopy("antigravity", homes.gemini, path.join(root, hidden), { path: root, error: denied }, warnings, unopenedPlugin);
      return { plugins, grokFallbacks, unopenedCopies };
    }
    const onClosed = unopenedPlugin && ((slug: string, folder: string, error: NodeJS.ErrnoException) => {
      if (enabled(slug)) unopenedPlugin(folder, error);
    });
    for (const { slug, folder } of formerAntigravityCopies(home, homes.gemini, current, recorded, warnings, onClosed, formerParts)) {
      const entry = agy?.states.get(slug);
      for (const message of entry?.warnings ?? []) {
        pushWarningOnce(warnings, { code: "unreadable-path", harness: "antigravity", path: folder, message: message.includes(slug) ? message : `${slug}: ${message}` });
      }
      if (entry?.state === "on") plugins.push({ harness: "antigravity", slug, folder, installedInCodex: false, manifest: entry.manifest });
      else noteAntigravityNotLoaded(entry, folder, slug, true);
    }
    if (agy?.catalog.pluginsDirWarning && !closedBy(homes.gemini)) {
      const pluginsDir = path.join(homes.gemini, "plugins");
      if (!warnings?.some((warning) => warning.path === pluginsDir)) {
        pushWarningOnce(warnings, { code: "unreadable-path", harness: "antigravity", path: pluginsDir, message: `${pluginsDir}: ${agy.catalog.pluginsDirWarning}` });
      }
    }
  }
  return { plugins, grokFallbacks, unopenedCopies };
}

function pluginHooksFile(pluginDir: string, harness: CopyHarness, manifest: Record<string, unknown> | null, manifestUnread = false): string {
  const relative = harness === "antigravity" ? "hooks.json"
    : harness === "codex" && manifestUnread ? "hooks/codex-hooks.json"
    : harness === "codex" && typeof manifest?.hooks === "string" ? manifest.hooks : "hooks/hooks.json";
  return path.resolve(pluginDir, relative);
}

function publishedHooks(
  file: string, manifest: Record<string, unknown> | null, pluginDir: string, harness: CopyHarness, slug: string, warnings: DedupeWarning[], profile?: Profile,
): DedupeItem[] {
  const parsed = readJsonSafe(file, warnings, harness);
  return parsed ? pluginHooks(parsed, manifest, file, pluginDir, harness, slug).map((hook) => ({ ...hook, sourceKind: "profile", profileName: profile?.name, slug, targetHarnesses: [harness] })) : [];
}

// Compare the actual output slot, not the source: the publisher renders subagent tools, filters skill text and
// turns commands into skills. A file kept for another agent alone does not keep this duplicate.
function keepsPublishedFile(
  { files, helpers, readHelper }: RenderedCopy, copy: LoadedPlugin, item: DedupeItem, published: DedupeItem[], projectedHooks: Map<string, DedupeItem[]>,
): boolean {
  const inCopy = (file: string) => path.relative(copy.folder, file).split(path.sep).join("/");
  const relative = inCopy(item.path);
  const manifestFile = copy.harness === "codex" ? ".codex-plugin/plugin.json" : copy.harness === "claude" ? ".claude-plugin/plugin.json" : "plugin.json";
  const manifest = JSON.parse(files.get(manifestFile)!.toString("utf8"));
  if (item.kind === "agent") {
    if (Array.isArray(manifest.agents) && !manifest.agents.includes(`./${relative}`)) return false;
    const bytes = files.get(relative);
    return !!bytes && fileDigest(bytes) === item.identity.sha256;
  }
  const pluginHook = item.kind === "hook" && item.declaredBySkill === undefined;
  if (pluginHook) {
    if (pluginHooksFile(copy.folder, copy.harness, manifest) !== item.path) return false;
  } else if (!publishedSkillRoots(manifest).some((root) => relative.startsWith(path.posix.join(root, "/")))) return false;
  if (item.kind === "hook") {
    // Expand the agent's own spelling at this copy's path, but never consult the old copy for a proposed script.
    let hooks = projectedHooks.get(item.path);
    if (!hooks) {
      const read = (file: string, limit: number) => {
        const helper = helpers.get(file);
        return helper && files.has(`${helper.folder}/SKILL.md`) ? readHelper(helper.from, limit) : files.get(file);
      };
      const bytes = read(relative, MAX_DIR_BYTES);
      if (!bytes) return false;
      const script = (file: string) => read(inCopy(file), MAX_FILE_BYTES);
      hooks = pluginHook
        ? pluginHooks(JSON.parse(bytes.toString("utf8")), manifest, item.path, copy.folder, copy.harness, copy.slug, false, script)
        : skillHookDeclarations(bytes, item.path, copy.folder, copy.slug, false, script);
      projectedHooks.set(item.path, hooks);
    }
    const matches = (hook: DedupeItem) => hook.root === item.root && hook.path === item.path &&
      hook.asksFirst === item.asksFirst && hook.name === item.name && hook.identity.sha256 === item.identity.sha256;
    return hooks.filter(matches).length >= published.filter(matches).length;
  }
  // Discovery descends into a selected skill. A nested SKILL.md and its siblings are helpers of the parent.
  const prefix = `${relative}/`;
  const parts: { rel: string; source: Buffer | string }[] = [];
  for (const [file, bytes] of files) {
    if (file.startsWith(prefix)) parts.push({ rel: file.slice(prefix.length), source: bytes });
  }
  for (const [file, helper] of helpers) {
    if (!file.startsWith(prefix) || !files.has(`${helper.folder}/SKILL.md`)) continue;
    const rel = file.slice(prefix.length);
    if (!rel.split("/").some((part) => SKIP_DIRS.has(part))) parts.push({ rel, source: helper.from });
  }
  if (!parts.some(({ rel }) => rel === "SKILL.md")) return false;
  parts.sort((a, b) => a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0);
  return skillDigest(parts, ({ source }, remaining) => ({ bytes: typeof source === "string" ? readHelper(source, remaining) : source })) === item.identity.sha256;
}

function scanPublishedPluginForHarness(
  pluginDir: string,
  profile: Profile | undefined,
  slug: string,
  harness: CopyHarness,
  warnings: DedupeWarning[],
  options: { manifest?: Record<string, unknown> | null; unopenedPlugin?: UnopenedPlugin; planned?: PlannedSkills } = {},
): DedupeItem[] {
  const { planned } = options;
  if (!planned && !fs.existsSync(pluginDir)) return [];
  const hasEntry = (place: string) => {
    if (!planned) return fs.lstatSync(place, { throwIfNoEntry: false }) !== undefined;
    try { planned.isLink(place); return true; }
    catch (error) { if (!isGone(error)) throw error; return false; }
  };
  const items: DedupeItem[] = [];
  const known = warnings.length;
  const enforceBoundary = harness === "antigravity";
  let realRoot: string | undefined;
  if (enforceBoundary) {
    try {
      realRoot = resolveLinks(pluginDir);
    } catch (error) {
      pushLinkWarning(warnings, pluginDir, error, harness, false);
      return [];
    }
  }
  const boundary = enforceBoundary && realRoot ? {
    root: pluginDir, realRoot, current: Boolean(profile), warnings, harness,
    unopenedPlugin: options.unopenedPlugin, manifestWarnings: new Set<DedupeWarning>(),
  } : undefined;
  const manifestRel = harness === "codex"
    ? ".codex-plugin/plugin.json"
    : harness === "antigravity"
      ? "plugin.json"
      : harness === "grok" && hasEntry(path.join(pluginDir, "plugin.json"))
        ? "plugin.json"
        : ".claude-plugin/plugin.json";
  const manifestPath = path.join(pluginDir, manifestRel);
  const rootManifest = options.manifest !== undefined ? options.manifest : readJsonSafe(manifestPath, warnings, harness, undefined, planned);
  // Without a manifest an agent loads the plugin's usual folders. One that is there but cannot be read may have left some of
  // what they hold out for this agent, so taking it as absent would report those as loaded.
  const manifestUnread = options.manifest === undefined && rootManifest === null && hasEntry(manifestPath);
  // Packdeck keeps what it gives only some agents apart: a skill in a folder named after the agent, a command written as a
  // skill in command-skills/, which Grok Build may not have been given, and Codex's hooks in a file of their own. Only the
  // subagents share one folder, so there the manifest alone tells which were left out.
  const itemsManifest = manifestUnread
    ? { skills: ["./skills/", `./${harness}-skills/`, ...(harness === "codex" ? ["./command-skills/"] : [])] }
    : rootManifest;
  if (manifestUnread && !warnings.some((warning) => warning.path === manifestPath)) {
    pushWarningOnce(warnings, { code: "unreadable-path", harness, path: manifestPath, message: `${manifestPath} does not hold a JSON object` });
  }

  // 1. Published skills from the harness's manifest roots.
  const uncheckable = (closed: ClosedFolder) =>
    pushWarningOnce(warnings, { code: "unreadable-path", harness, path: closed.path, message: `${couldNotOpen(closed)}, so it cannot check which skills ${agentName(harness)} loads from there` });
  for (const { absRoot, skill } of publishedSkillDirs(pluginDir, itemsManifest, slug, boundary, uncheckable, planned)) {
    const identity = canonicalSkillIdentity(skill.directory, warnings, harness, absRoot, undefined, boundary?.realRoot, planned);
    if (!identity && planned) throw new Error(`Cannot preview ${skill.directory}`);
    if (!identity) continue;
    items.push({
      id: `published:${slug}:skill:${skill.name}`,
      kind: "skill",
      name: skill.name,
      root: `published:${slug}`,
      sourceKind: "profile",
      profileName: profile?.name,
      slug,
      path: skill.directory,
      identity,
      targetHarnesses: [harness],
    });
  }
  if (planned) return items;
  if (harness === "claude") {
    for (const hook of pluginSkillHooks(pluginDir, slug, false, itemsManifest)) {
      items.push({ ...hook, sourceKind: "profile", profileName: profile?.name, slug, targetHarnesses: [harness] });
    }
  }

  // 2. A portable hooks file needs the selected manifest's schema, even when a different manifest is at the root.
  const hooksFile = pluginHooksFile(pluginDir, harness, rootManifest, manifestUnread);
  // A current copy's hooks.json may link out of the copy, since Antigravity follows it. A folder under a former name need not
  // be Packdeck's, so nothing outside it is read.
  const hooksBoundary = profile ? undefined : boundary;
  if (!hooksBoundary || pathInsidePlugin(hooksFile, resolveWithinPlugin(hooksFile, hooksBoundary.root, hooksBoundary.realRoot), warnings, harness)) {
    items.push(...publishedHooks(hooksFile, rootManifest, pluginDir, harness, slug, warnings, profile));
  }

  // 3. Published agents for harnesses that read plugin agents. Grok Build's own copy holds only what it loads, so its
  // manifest leaves none out.
  if (harness === "antigravity" || harness === "grok" || (harness === "claude" && !manifestUnread)) {
    const rawAgents = (harness === "claude" || harness === "antigravity") && Array.isArray(rootManifest?.agents)
      ? rootManifest.agents.filter((entry): entry is string => typeof entry === "string")
      : null;
    if (rawAgents !== null) {
      for (const relAgent of rawAgents) {
        const agentPath = boundary ? publishedManifestPath(boundary, relAgent) : path.resolve(pluginDir, relAgent);
        if (agentPath === undefined) continue;
        try {
          if (fs.lstatSync(agentPath, { throwIfNoEntry: false }) === undefined) continue;
        } catch (error) {
          pushWarningOnce(warnings, { code: "unreadable-path", harness, path: agentPath, message: `${agentPath} could not be read (${(error as NodeJS.ErrnoException).code ?? "error"})` });
          continue;
        }
        const identity = canonicalFileIdentity(agentPath, warnings, harness);
        if (!identity) continue;
        const fallbackName = path.basename(agentPath).replace(/\.md$/i, "");
        const name = readAgentName(agentPath, fallbackName);
        items.push({
          id: `published:${slug}:agent:${name}`,
          kind: "agent",
          name,
          root: `published:${slug}`,
          sourceKind: "profile",
          profileName: profile?.name,
          slug,
          path: agentPath,
          identity,
          targetHarnesses: [harness],
        });
      }
    } else {
      const before = items.length;
      scanAgentDirectory(
        path.join(pluginDir, "agents"),
        `published:${slug}`,
        items,
        warnings,
        harness,
        undefined,
        boundary ? { root: boundary.root, realRoot: boundary.realRoot } : undefined,
        true,
      );
      for (let i = before; i < items.length; i++) {
        items[i].sourceKind = "profile";
        items[i].profileName = profile?.name;
        items[i].slug = slug;
        items[i].targetHarnesses = [harness];
      }
    }
  }

  if (options.unopenedPlugin) {
    for (const warning of warnings.slice(known)) {
      if (boundary?.manifestWarnings.has(warning)) continue;
      const at = warning.path;
      const closed = at === undefined ? undefined : closedAt(at, at === hooksFile ? hooksBoundary : boundary);
      if (closed) options.unopenedPlugin(closed.path, closed.error);
    }
  }
  return items;
}

// A command written as a skill for Codex or Antigravity can share a switched-off skill's name, and it is not that skill.
// Each copy's own record tells them apart, so one copy cannot hide a sibling copy's skill.
function profileSkillsInPlugin(
  folder: string,
  harness: CopyHarness,
  items: readonly DedupeItem[],
  warnings: DedupeWarning[],
  { bounded, planned }: { bounded?: boolean; planned?: PlannedSkills } = {},
): DedupeItem[] {
  const commandsFile = path.join(folder, COMMANDS_RECORD);
  let commands: unknown[] | undefined;
  if (bounded) {
    try {
      // Match routeLeaf's prefix walk against the resolved root while keeping the displayed folder for item matching.
      const realRoot = resolveLinks(folder);
      const record = readCommandRecord(path.join(realRoot, COMMANDS_RECORD), realRoot);
      if (record.status === "unreadable") {
        pushWarningOnce(warnings, {
          code: "unreadable-path",
          harness,
          path: commandsFile,
          message: `${commandsFile} could not be read (${record.reason})`,
        });
      }
      commands = record.status === "ok" ? record.commands : undefined;
    } catch (error) {
      pushLinkWarning(warnings, folder, error, harness, false);
    }
  } else {
    const parsed = readJsonSafe(commandsFile, [], harness, undefined, planned);
    commands = Array.isArray(parsed?.commands) ? parsed.commands : undefined;
  }
  const commandSkills = new Set<string>();
  for (const item of commands ?? []) {
    const skillFile = (item as { skillFile?: unknown } | null)?.skillFile;
    if (!isSafeRelativeCommandPath(skillFile) || !COMMAND_SKILL_FILE_RE.test(skillFile)) continue;
    commandSkills.add(normalizePath(path.join(folder, path.dirname(skillFile))));
  }
  return items.filter((item) => item.kind === "skill" && path.basename(path.dirname(item.path)) !== "command-skills" && !commandSkills.has(normalizePath(item.path)));
}

// Profile pairs refer to the saved skill. The writer names its folder from that record, even if the
// header now spells the name differently. Match the same case-insensitive folder key the writer uses.
function profileLoad(harness: HarnessId, item: DedupeItem): string {
  const name = item.skillKey ? item.name : path.basename(item.path);
  return `${harness}:${item.slug}:${skillNameKey(name)}`;
}

function publishedTwinDetail(harness: CopyHarness, twin: DedupeItem, pub: DedupeItem, installedInCodex: boolean, writtenAgain: boolean, fixable?: boolean, fixableSlug?: string): string {
  const what = `${pub.kind} ${pub.name}`;
  const blocked = fixable === false;
  if (pub.declaredBySkill) return `Skill ${pub.declaredBySkill} in published plugin ${pub.slug} ${writtenAgain ? "declares" : "still declares"} ${what}, which ${harness} also loads from ${twin.root}, so it runs twice while the skill is in use; ${writtenAgain || blocked ? "Packdeck leaves both in place" : "run packdeck dedupe --fix to regenerate"}`;
  if (twin.sourceKind === "root") {
    if (writtenAgain && harness !== "antigravity") return `${installedInCodex ? `The copy of ${pub.slug} installed in Codex` : `Published plugin ${pub.slug}`} carries ${what}, which ${harness} also loads from ${twin.root}; Packdeck leaves both in place`;
    if (installedInCodex) return `The copy of ${pub.slug} installed in Codex still carries ${what} while Codex also loads it from ${twin.root}; ${blocked ? "Packdeck leaves that copy in place" : "run packdeck dedupe --fix to install the plugin again"}`;
    if (harness === "antigravity") return `The copy of ${pub.slug} installed in Antigravity still carries ${what} while Antigravity also loads it from ${twin.root}; ${fixableSlug ? `click Deduplicate to switch off ${fixableSlug} in Antigravity` : "Packdeck leaves that copy in place"}`;
    return `Published plugin ${pub.slug} still carries ${what} for ${harness} while ${harness} also loads it from ${twin.root}; ${blocked ? "Packdeck leaves that copy in place" : "run packdeck dedupe --fix to regenerate"}`;
  }
  if (harness === "antigravity") return `The copy of ${pub.slug} installed in Antigravity carries ${what}, which Antigravity also loads from ${twin.root}; ${fixableSlug ? `click Deduplicate to switch off ${fixableSlug} in Antigravity` : "Packdeck leaves both in place"}`;
  return twin.slug === pub.slug
    ? `Published plugin ${pub.slug} carries ${what} twice for ${harness}; ${blocked ? "Packdeck leaves both in place" : "run packdeck dedupe --fix to regenerate"}`
    : `Profile ${pub.profileName ?? pub.slug} emits the same ${what} as profile ${twin.profileName ?? twin.slug} for ${harness}`;
}

// The closed folder that made a read of a plugin fail, or undefined when the error has another cause.
function closedAround(error: unknown): ClosedFolder | undefined {
  const { path: at } = error as NodeJS.ErrnoException;
  return at === undefined ? undefined : outermostClosed(at);
}

// The closed folder a warning about something in a plugin is due to, or undefined when only a file could not be read, or a
// link leads back to itself. outermostClosed passes over a folder that refuses its listing alone.
function closedAt(at: string, boundary?: { root: string; realRoot: string }): ClosedFolder | undefined {
  // A former copy can warn about a route it rejected. Never list that route to explain the warning.
  if (boundary) {
    const checked = resolveWithinPlugin(at, boundary.root, boundary.realRoot);
    if (checked.status === "closed") return { path: checked.folder, error: checked.error };
    if (checked.status !== "inside") return undefined;
    at = checked.realPath;
  }
  const closed = outermostClosed(at);
  if (closed) return closed.error.code === "ELOOP" ? undefined : closed;
  try {
    fs.readdirSync(at);
    return undefined;
  } catch (error) {
    return isGone(error) ? undefined : { path: at, error: error as NodeJS.ErrnoException };
  }
}

// For the duplicate fix, before it writes anything: the check after it stops at a closed folder in a plugin an agent loads,
// and by then the agents' files would have changed. The fix can make Antigravity's settings too large to read, which can
// bring in a closed copy they switch off now. It writes Packdeck's own generated folders again, which opens a closed one,
// and the check passes over the copy installed in Codex and one kept for a former profile, so none of these stops it here.
// Any other error is that check's, since the fix may mend it.
export function assertPluginsOpen(home: string, registered: Homes, preview: typeof import("./apply.ts").antigravitySwitchPreview): void {
  const homes = whileShowing(() => withPresentAgents(registered));
  const profiles = loadProfiles(home);
  const afterApply = (agy: AntigravityPluginInspection) => {
    const mayReveal = profiles.some((profile) => agy.states.get(pluginSlug(profile.name))?.state === "off");
    return mayReveal && !agy.configUnread ? preview(home, homes.gemini, loadPacks(home), agy)(profiles) : agy.states;
  };
  const outcome = " and changed nothing";
  const { plugins, unopenedCopies } = loadedPlugins(home, homes, profiles, undefined, stopAt("grok", outcome), undefined, "all", afterApply);
  if (unopenedCopies.length) throw cannotCheckPlugins("antigravity", unopenedCopies[0], outcome);
  for (const { harness, folder, profile, slug, manifest } of plugins) {
    if (!profile || (harness !== "grok" && harness !== "antigravity")) continue;
    try {
      scanPublishedPluginForHarness(folder, profile, slug, harness, [], { manifest });
    } catch (error) {
      const closed = closedAround(error);
      if (closed) throw cannotCheckPlugins(harness, closed, outcome);
    }
  }
}

const OPEN_PLAIN_FILE = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);

// Streams a regular file without following symlinks or blocking on a pipe, verifying its exact size.
export function streamPlainFile(
  filePath: string,
  expectedSize: number,
  chunk: Buffer,
  onChunk: (slice: Buffer) => void,
): void {
  const fd = fs.openSync(filePath, OPEN_PLAIN_FILE);
  try {
    const stat = fs.fstatSync(fd, { bigint: true });
    if (!stat.isFile() || stat.size !== BigInt(expectedSize)) {
      throw new Error(`${filePath} changed during preview read`);
    }
    let remaining = expectedSize;
    while (remaining > 0) {
      const n = fs.readSync(fd, chunk, 0, Math.min(chunk.length, remaining), null);
      if (n === 0) throw new Error(`${filePath} ended early during preview read`);
      onChunk(chunk.subarray(0, n));
      remaining -= n;
    }
  } finally {
    fs.closeSync(fd);
  }
}

// The selector reports only the first matching partner. A new partner or a change of rank can hide a pair
// even when both entries remain. Check the original entries and commit the marks only after every scan succeeds.
function markRemovableSkillOverlaps(
  home: string,
  registered: Homes,
  homes: Homes,
  grokMode: GrokDedupeMode,
  publishedBefore: ReadonlySet<string>,
  antigravitySkills: ReadonlyMap<LoadedPlugin, DedupeItem[]>,
  plugins: readonly LoadedPlugin[],
  harnesses: readonly HarnessDedupeSelection[],
  preview: DedupeApplyPreview,
): void {
  const warnings: DedupeWarning[] = [];
  const nextRootSkills = scanRootSkills(registered, home, warnings, preview.nextSettings, [], preview.folders);
  const nextGrokCompat = harnesses.some(({ harness }) => harness === "grok")
    ? readGrokCompatStateFromText(preview.nextSettings(path.join(homes.grok, "config.toml")))
    : undefined;

  const toMark: DedupeOverlap[] = [];
  for (const selection of harnesses) {
    const before = [
      ...selection.activeDuplicates,
      ...selection.shadowed,
      ...selection.symlinkAliases,
    ].filter((overlap) => overlap.kind === "skill");
    if (before.length === 0) continue;

    // The writer plans all omissions before changing any link target. Selecting profiles against nextRootSkills
    // here would predict the second click. Read each profile from the files this click will actually leave.
    const nextSelection = selectHarnessDedupe(selection.harness, grokMode, nextRootSkills, [], nextGrokCompat);
    const active = new Map(nextSelection.activeItems.map((item) => [item.id, item]));
    const visible = new Map(active);
    for (const { items: [, other] } of [...nextSelection.shadowed, ...nextSelection.symlinkAliases]) {
      visible.set(other.id, other);
    }

    // Published skills match the installed copy by its contents in the same planned view, even through a link.
    // A nested skill can also be published separately, so each matching copy can account for only one load.
    const published = new Map<string, { names: Map<string, number>; remaining: number; unmatched: DedupeOverlap[] }>();
    const profilePairs = new Set<string>();
    const installedTwins = new Set<string>();
    for (const { items } of before) {
      const needed = items[0].sourceKind === "profile" ? profilePairs : installedTwins;
      for (const item of items) if (item.slug) needed.add(item.slug);
    }
    const publishedAfter = new Set<string>();
    for (const plugin of plugins) {
      const { harness: copyHarness, slug } = plugin;
      if (copyHarness !== selection.harness || (!profilePairs.has(slug) && !installedTwins.has(slug))) continue;
      if (copyHarness === "antigravity" && !preview.antigravityMayLoad(slug)) continue;
      const folder = plugin.installedInCodex ? codexCopy(homes.codex, slug, warnings, undefined, preview.folders) : plugin.folder;
      if (!folder) continue;
      // The fix writes no file in Antigravity's copies, and nothing outside a copy was read for its skills.
      const items = antigravitySkills.get(plugin)
        ?? scanPublishedPluginForHarness(folder, plugin.profile, slug, copyHarness, warnings, { planned: preview.folders });
      if (profilePairs.has(slug)) {
        for (const item of profileSkillsInPlugin(folder, copyHarness, items, warnings, { planned: preview.folders })) publishedAfter.add(profileLoad(copyHarness, item));
      }
      if (!installedTwins.has(slug)) continue;
      for (const pub of items) {
        const key = `${slug}:${pub.identity.sha256}`;
        const copies = published.get(key) ?? { names: new Map<string, number>(), remaining: 0, unmatched: [] };
        copies.names.set(pub.name, (copies.names.get(pub.name) ?? 0) + 1);
        copies.remaining++;
        published.set(key, copies);
      }
    }

    for (const overlap of before) {
      const [first, other] = overlap.items;
      // The fix looks at nothing in a folder it passes over, so a load from there is not known to go.
      if (overlap.items.some((item) => isLeftOut(item.path))) continue;
      if (first.sourceKind === "profile") {
        const pair = overlap.items.map((item) => profileLoad(selection.harness, item));
        if (pair.every((key) => publishedBefore.has(key)) && pair.some((key) => !publishedAfter.has(key))) toMark.push(overlap);
        continue;
      }
      // A newly shadowed copy stops loading, but can still account for a shadow or alias already shown.
      const roots = overlap.classification === "active-duplicate" ? active : visible;
      const original = roots.get(first.id);
      if (other.sourceKind === "root") {
        const partner = roots.get(other.id);
        if (original && partner && (original.name.toLowerCase() === partner.name.toLowerCase()
          || sameRealPath(original.identity.realPath, partner.identity.realPath) || sameContentIn(selection.harness, original, partner))) continue;
        toMark.push(overlap);
        continue;
      }
      const copies = original && other.slug && published.get(`${other.slug}:${original.identity.sha256}`);
      if (!copies) {
        toMark.push(overlap);
        continue;
      }
      const count = copies.names.get(other.name);
      if (count) {
        copies.names.set(other.name, count - 1);
        copies.remaining--;
      } else copies.unmatched.push(overlap);
    }
    // Two nameless files can match under different folder names. Reserve the surviving names first so a
    // removed sibling cannot take their copies. A rename alone still leaves the same number of loads.
    for (const { unmatched, remaining } of published.values()) toMark.push(...unmatched.slice(remaining));
  }

  for (const overlap of toMark) overlap.removable = true;
}

export function runDedupeCheck(
  home: string,
  registered: Homes,
  // While showing, unopened hears of Grok Build's plugins folder and unopenedPlugin of a profile's plugin, a folder in it or
  // one above it, that could not be looked inside. A check that does not only show stops there instead, except at the copy
  // installed in Codex, one kept for a former profile, a folder above Codex's or Antigravity's copy, or a folder of skills
  // or subagents in any copy. It warns about those and goes on.
  options?: { verifyGrok?: boolean; grokBin?: string; unopened?: UnopenedGrokFolder; unopenedPlugin?: UnopenedPlugin; copyChange?: DedupeCopyChange; previewFix?: () => DedupeApplyPreview | null },
): DedupeReport {
  // A skill folder that cannot be opened must not stop a report that writes nothing. Only this look passes over it: the
  // scan below names it, and still stops at an agent's own closed folder unless the caller is showing.
  const homes = whileShowing(() => withPresentAgents(registered));
  const settings = loadSettings(home);
  const grokMode: GrokDedupeMode = settings.grokDedupeMode ?? "smart-omission";
  const { profiles, error: profilesError } = readProfiles(home);
  const packs = loadPacks(home);
  const approvals = loadApprovals(home);
  const { switches, error: switchesError } = readSwitches(home);
  const { state, error: stateError } = readState(home);
  const inventory: Inventory = new Map();

  // The scan takes every agent, as the panel's hook and server checks do: they share one scan only while they ask for it
  // with the same homes, and an absent agent has no settings that could change what it finds.
  const { items: rootItems, warnings, grokCompat } = scanRootItems(registered, home, grokMode);
  for (const [file, error] of [[PROFILES_FILE, profilesError], [SWITCHES_FILE, switchesError], [STATE_FILE, stateError]] as const) {
    if (error) warnings.push({ code: "unreadable-path", path: path.join(home, file), message: error });
  }
  const skillHooks: DedupeItem[] = [];
  const profileItems = buildProfileItems(home, profiles, packs, approvals, switches, inventory, warnings, false, homes, pluginSkills, skillHooks);

  const loaded = loadedPlugins(home, homes, profiles, warnings, isShowing() ? options?.unopened : stopAt("grok"), isShowing() ? options?.unopenedPlugin : undefined);
  const { plugins, unopenedCopies } = loaded;
  if (unopenedCopies.length && !isShowing()) throw cannotCheckPlugins("antigravity", unopenedCopies[0]);
  // The profiles say which Grok Build folders should be on and state.json which are Packdeck's. Without either, a folder of
  // Packdeck's would be called someone else's, or one that should be on a leak.
  const grokFallbacks = profilesError || stateError ? [] : loaded.grokFallbacks;
  const copyChange = options?.copyChange;
  const changeCache = new Map<string, CopyChange>();
  const changeFor: DedupeCopyChange = (target) => {
    if (!copyChange) return undefined;
    const key = target.kind === "copy" ? `copy:${target.harness}:${target.slug}` : target.kind === "grok-fallback" ? `grok-fallback:${target.slug}` : "grok-compat";
    // Library can show partial results, but the fix cannot take an unreadable setting for an empty one.
    if (!changeCache.has(key)) changeCache.set(key, collectingSettingsErrors(undefined, () => copyChange(target)));
    return changeCache.get(key);
  };
  const publishedBefore = new Set<string>();
  const antigravitySkills = new Map<LoadedPlugin, DedupeItem[]>();

  const harnesses: HarnessDedupeSelection[] = [];
  const activeDuplicates: DedupeOverlap[] = [];
  const shadowed: DedupeOverlap[] = [];
  const symlinkAliases: DedupeOverlap[] = [];
  const omissions: DedupeOmission[] = [];
  const standbys: DedupeStandby[] = [];

  for (const spec of HARNESSES) {
    if (spec.id === "custom" || homes.inactiveAgents?.includes(spec.id)) continue;
    const selection = selectHarnessDedupe(spec.id, grokMode, rootItems, profileItems, grokCompat);

    // Inspect actually-published plugin folders on disk so stale pre-apply duplicates are surfaced before --fix.
    if ((COPY_HARNESSES as readonly string[]).includes(spec.id)) {
      const copyHarness = spec.id as CopyHarness;
      const mine = plugins.filter(({ harness }) => harness === copyHarness);
      const loadsBoth = (items: readonly DedupeItem[]) => items.every((item) => mine.some(({ slug }) => slug === item.slug));
      selection.activeDuplicates = selection.activeDuplicates.filter(({ kind, items }) =>
        items.some((item) => item.sourceKind === "root") || (kind !== "hook" && loadsBoth(items)));
      const publishedSkillItems: DedupeItem[] = [];
      const rawPublishedItems = mine.flatMap((plugin) => {
        const { folder, profile, slug, installedInCodex, manifest: loadedManifest } = plugin;
        try {
          const isFormerAgy = !profile && copyHarness === "antigravity";
          const unopenedPlugin = isShowing() ? options?.unopenedPlugin : undefined;
          const items = scanPublishedPluginForHarness(folder, profile, slug, copyHarness, warnings, { manifest: loadedManifest, unopenedPlugin });
          publishedSkillItems.push(...profileSkillsInPlugin(folder, copyHarness, items, warnings, { bounded: isFormerAgy }));
          if (copyHarness === "antigravity") antigravitySkills.set(plugin, items.filter((item) => item.kind === "skill"));
          return items;
        } catch (error) {
          const { code } = error as NodeJS.ErrnoException;
          const closed = closedAround(error);
          if (closed && isShowing()) options?.unopenedPlugin?.(closed.path, closed.error);
          if (installedInCodex && code !== undefined) {
            pushWarningOnce(warnings, { code: "unreadable-path", harness: copyHarness, path: folder, message: `${folder} could not be read (${code})` });
            return [];
          }
          if (!closed) throw error;
          if (!isShowing()) throw cannotCheckPlugins(copyHarness, closed);
          return [];
        }
      });
      let agyExcludesUnread = false;
      const agyExcludes = copyHarness === "antigravity" && rawPublishedItems.some((item) => item.kind === "skill")
        ? antigravityExcludes(homes, entrySettingsText, (message) => {
            agyExcludesUnread = true;
            pushWarningOnce(warnings, {
              code: "unreadable-path",
              harness: "antigravity",
              path: path.join(homes.gemini, "skills.json"),
              message,
            });
          })
        : [];
      const excludedSkill = (item: DedupeItem) =>
        item.kind === "skill" && (agyExcludesUnread || agyExcludes.some((entry) => isExactExcludeMatch(entry, path.basename(item.path))));
      const filterAgySkills = copyHarness === "antigravity" && (agyExcludesUnread || agyExcludes.length > 0);
      const publishedItems = filterAgySkills ? rawPublishedItems.filter((item) => !excludedSkill(item)) : rawPublishedItems;
      const loadedSkills = filterAgySkills ? publishedSkillItems.filter((item) => !excludedSkill(item)) : publishedSkillItems;
      selection.publishedSkills = loadedSkills.map((item) => item.name);
      if (options?.previewFix) for (const item of loadedSkills) publishedBefore.add(profileLoad(copyHarness, item));
      const loadedHooks: DedupeItem[] = [];
      const projectedHooks = new Map<string, DedupeItem[]>();
      const startsSame = (hook: DedupeItem, item: DedupeItem) => sameContentIn(copyHarness, item, hook) ||
        (hook.identity.startedDirectly !== undefined && !hook.asksFirst && identityIn(copyHarness, item).sha256 === hook.identity.startedDirectly);
      // A pack file that a program is given has one path in the library and another in the plugin, so there only the words agree.
      const sameWords = ({ hookMeta: one }: DedupeItem, { hookMeta: other }: DedupeItem) => one!.event === other!.event && one!.hookType === other!.hookType &&
        one!.target === other!.target && comparableMatcher(one!.matcher) === comparableMatcher(other!.matcher);
      // What --fix writes back into the skills it keeps, each with the skill's folder in the plugin.
      const writtenBack = skillHooks.flatMap((hook) => {
        const skill = selection.emittedProfileItems.find((item) => item.kind === "skill" && item.slug === hook.slug && item.skillKey === hook.skillKey);
        return skill ? [{ hook, folder: skillLinkName(skill.name) }] : [];
      });
      // A skill's own hooks come last and never join loadedHooks: they run while their skill is in use, beside every
      // hook that always runs but not beside another skill's.
      for (const pub of [...publishedItems.filter((item) => !item.declaredBySkill), ...publishedItems.filter((item) => item.declaredBySkill)]) {
        // A copy written before the settings started the same script does not ask first yet, so both run. One that asks
        // never runs beside that settings hook, only beside another plugin's copy where the agent lacks the program.
        const source = pub.kind === "hook" && !pub.declaredBySkill
          ? profileItems.find(({ slug, asks, hookMeta }) => slug === pub.slug && asks?.plain[copyHarness] === pub.hookMeta!.target && hookMeta!.event === pub.hookMeta!.event && hookMeta!.matcher === pub.hookMeta!.matcher)
          : undefined;
        const installed = mine.some(({ slug, installedInCodex }) => installedInCodex && slug === pub.slug);
        const planned = source && (!installed || source.asks?.startedDirectly === pub.identity.startedDirectly)
          ? selection.standbys.find(({ slug, partId }) => slug === source.slug && partId === source.partId) : undefined;
        if (planned && pub.asksFirst) standbys.push(planned);
        const standby = pub.asksFirst ? undefined : planned;
        // Like the Hooks list, this counts a settings hook with a condition or an option that may keep it from running.
        // Only a copy that would stand by for it needs to know that it always runs.
        const matches = (item: DedupeItem) => startsSame(pub, item) || item.id === standby?.coveredBy;
        const rootMatch = selection.activeItems.find(
          (active) => active.kind === pub.kind && (sameRealPath(active.identity.realPath, pub.identity.realPath) || matches(active)),
        );
        // Two plugins that hold one pack's hook write it alike, though a pack file among its words has two paths.
        const loadedMatch = pub.kind === "hook"
          ? loadedHooks.find((prior) => sameContent(prior.identity, pub.identity) || prior.name === pub.name)
          : undefined;
        if (pub.kind === "hook" && !pub.declaredBySkill) loadedHooks.push(pub);
        const twin = rootMatch ?? loadedMatch;
        if (!twin) continue;
        const { startedDirectly } = pub.identity;
        let writtenAgain: boolean;
        if (pub.declaredBySkill) {
          // The folder keeps the name the library has for the skill, while its text may give another one by now.
          const holder = path.basename(path.dirname(pub.path));
          const at = writtenBack.findIndex(({ hook, folder }) => hook.slug === pub.slug && folder === holder && (rootMatch
            ? startsSame(hook, rootMatch)
            // A copy in a plugin stays only if that one is written again too.
            : (sameContentIn(copyHarness, hook, pub) || sameWords(hook, pub)) && selection.emittedProfileItems.some((item) => sameContentIn(copyHarness, item, hook))));
          writtenAgain = at >= 0;
          // A skill can declare one hook twice, and one written back keeps only one of the two.
          if (writtenAgain) writtenBack.splice(at, 1);
        } else {
          // Regenerating the plugin writes the same start again unless the pack's hook will stand by or is no longer written.
          writtenAgain = startedDirectly !== undefined && !standby && selection.emittedProfileItems.some((item) =>
            item.slug === pub.slug && item.identity.startedDirectly === startedDirectly &&
            !selection.standbys.some(({ slug, partId }) => slug === item.slug && partId === item.partId));
        }
        const copyWouldChange = (item: DedupeItem): boolean => {
          const copy = mine.find(({ slug }) => slug === item.slug);
          if (!copy) return false;
          const change = changeFor({ kind: "copy", harness: copyHarness, slug: copy.slug, profile: copy.profile, installedInCodex: copy.installedInCodex });
          if (change === "disable") return true;
          if (!change || change === "settings") return false;
          try {
            return collectingSettingsErrors(undefined, () => !keepsPublishedFile(change.preview(), copy, item, publishedItems, projectedHooks));
          } catch {
            return false;
          }
        };
        const pubFixes = options?.copyChange ? copyWouldChange(pub) : false;
        const twinFixes = options?.copyChange && !rootMatch && !pubFixes ? copyWouldChange(twin) : false;
        const fixable = options?.copyChange ? (pubFixes || twinFixes) : undefined;
        const fixableSlug = pubFixes ? pub.slug : twinFixes ? twin.slug : undefined;
        selection.activeDuplicates.push({
          classification: "active-duplicate",
          harness: copyHarness,
          kind: pub.kind,
          name: pub.name,
          items: [twin, pub],
          ...(fixable ? { fixable: true } : {}),
          sameContent: matches(twin),
          sameRealPath: sameRealPath(twin.identity.realPath, pub.identity.realPath),
          detail: publishedTwinDetail(copyHarness, twin, pub, installed, writtenAgain && !fixable, fixable, fixableSlug),
        });
      }
    }

    harnesses.push(selection);
    activeDuplicates.push(...selection.activeDuplicates);
    shadowed.push(...selection.shadowed);
    symlinkAliases.push(...selection.symlinkAliases);
    omissions.push(...selection.omissions);
    warnings.push(...selection.warnings);
  }

  if (options?.previewFix && [...activeDuplicates, ...shadowed, ...symlinkAliases].some((overlap) => overlap.kind === "skill")) {
    try {
      collectingSettingsErrors(undefined, () => {
        const preview = options.previewFix!();
        if (preview) {
          leavingOut(preview.leftOut, () => markRemovableSkillOverlaps(home, registered, homes, grokMode, publishedBefore, antigravitySkills, plugins, harnesses, preview));
        }
      });
    } catch {
      // Any preview or post-state evaluation failure withholds all offers atomically while preserving original warnings.
    }
  }

  for (const fallback of grokFallbacks) {
    if (fallback.foreign) {
      warnings.push({
        code: "grok-foreign-plugin",
        harness: "grok",
        path: path.join(homes.grok, "plugins", fallback.slug),
        message: `${agentName("grok")} has an unmanaged plugin folder for ${fallback.slug}; Packdeck left it and its toggle untouched`,
      });
    } else if (fallback.leaked) {
      const fixable = options?.copyChange ? changeFor({ kind: "grok-fallback", slug: fallback.slug }) === "settings" : undefined;
      if (fixable) fallback.fixable = true;
      warnings.push({
        code: "claude-fallback-plugin",
        harness: "grok",
        ...(fixable ? { fixable: true } : {}),
        message: fixable === false
          ? `${agentName("grok")} can fall through to Claude Code plugin ${fallback.slug}; Packdeck leaves its setting in ~/.grok/config.toml in place`
          : `${agentName("grok")} can fall through to Claude Code plugin ${fallback.slug}; run packdeck dedupe --fix to explicitly disable it in ~/.grok/config.toml`,
      });
    }
  }

  // Surface un-applied disable-compat drift in Grok config.toml while respecting deliberate user hand-edits.
  const grokConfig = path.join(homes.grok, "config.toml");
  if (!stateError && grokMode === "disable-compat" && isOpenFolder(homes.grok) && !homes.inactiveAgents?.includes("grok") && !grokCompat.dottedConflict && !unreadInLibrary(grokConfig)) {
    const configText = readGrokConfigText(grokConfig);
    // The journal names a file by its folder's real path, which still leads to it after the file itself is deleted.
    const journalPlace = (target: string): string => {
      const file = path.resolve(target);
      try {
        return normalizePath(path.join(fs.realpathSync.native(path.dirname(file)), path.basename(file)));
      } catch {
        return normalizePath(file);
      }
    };
    const place = journalPlace(grokConfig);
    const book = Object.values(state.files ?? {}).find((item) => journalPlace(item.path) === place);
    const missingDisable: string[] = [];
    for (const section of GROK_COMPAT_SECTIONS) {
      const header = `[${section}]`;
      for (const key of GROK_COMPAT_KEYS) {
        const current = settingsRead(grokConfig, () => assignmentValue(configText, header, key), () => undefined);
        if (current === undefined) continue;
        const val = current === "absent" ? "absent" : tomlScalarParts(current).value;
        if (val === "false") continue;
        const pointer = `toml-key:${header}/${key}`;
        const journaled = book?.entries.find((entry) => entry.pointer === pointer);
        if (journaled && journaled.wrote !== undefined && current !== journaled.wrote) continue;
        missingDisable.push(`${section}.${key}`);
      }
    }
    if (missingDisable.length > 0 && !unreadInLibrary(grokConfig)) {
      const disablesRoot = (kind: DedupeKind, root: string) =>
        (kind === "skill" || kind === "hook") &&
        (root === "claude" || root === "cursor") &&
        missingDisable.includes(`compat.${root}.${kind === "skill" ? "skills" : "hooks"}`);
      const changesDuplicate = activeDuplicates.some((overlap) =>
        overlap.harness === "grok" &&
        overlap.items.some((item) => item.sourceKind === "root" && disablesRoot(overlap.kind, item.root)));
      const canWrite = options?.copyChange ? changeFor({ kind: "grok-compat" }) === "settings" : undefined;
      const fixable = options?.copyChange ? Boolean(canWrite && changesDuplicate) : undefined;
      warnings.push({
        code: "grok-compat-drift",
        harness: "grok",
        path: grokConfig,
        ...(fixable ? { fixable: true } : {}),
        message: canWrite === false
          ? `~/.grok/config.toml has not yet applied grokDedupeMode=disable-compat for ${missingDisable.join(", ")}; Packdeck leaves ~/.grok/config.toml as it is`
          : fixable === false
            ? `~/.grok/config.toml has not yet applied grokDedupeMode=disable-compat for ${missingDisable.join(", ")}; no listed duplicate depends on it`
            : `~/.grok/config.toml has not yet applied grokDedupeMode=disable-compat for ${missingDisable.join(", ")}; run packdeck dedupe --fix`,
        settings: missingDisable,
      });
    }
  }

  let grokInspect: GrokInspectVerification | undefined;
  if (options?.verifyGrok) {
    grokInspect = verifyGrokInspect(homes, { grokBin: options.grokBin });
  }

  const hasFallbackLeaks = grokFallbacks.some((item) => item.leaked);
  const zeroActiveDuplicates =
    activeDuplicates.length === 0 &&
    !hasFallbackLeaks &&
    (grokInspect === undefined || (grokInspect.available && grokInspect.clean));
  const clean = zeroActiveDuplicates && warnings.length === 0;

  return {
    grokMode,
    clean,
    zeroActiveDuplicates,
    harnesses,
    activeDuplicates,
    shadowed,
    symlinkAliases,
    omissions,
    standbys,
    grokFallbacks,
    warnings,
    ...(grokInspect ? { grokInspect } : {}),
  };
}
