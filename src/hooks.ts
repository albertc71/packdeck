import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { loadApprovals, saveApprovals, type Approval } from "./approvals.ts";
import {
  activeCopies,
  applyAfterHookSwitch,
  publicationHome,
  placesOf,
  checkNativeHook,
  grokCustodyOf,
  journalHasPointer,
  piExtensionMatches,
  sameCustody,
  settingsPlace,
  settingsReloads,
  switchNativeHooks,
  type ApplyOptions,
  type NativeHook,
} from "./apply.ts";
import { programKind } from "./checks.ts";
import { codexAcceptsHooksJson } from "./codex-hooks.ts";
import { publicHookRecord } from "./hook-env.ts";
import { closedBy, closedFolderCliCode, couldNotOpen, folderEntries, isLeftOut, isShowing, leftOutAt, leftOutItem, leftOutSwitch, outermostClosed, refuseLeftOut, reportClosedEntry, type ClosedFolder } from "./closed-folders.ts";
import { parseHookBackground, parseHookOnFailure } from "./hook-blocking.ts";
import { COPY_HARNESSES } from "./copy-switches.ts";
import {
  antigravityGroupRejection,
  antigravityRuns,
  cannotCheckPlugins,
  canonicalHookIdentity,
  codexRuns,
  comparableHookIdentity,
  comparableMatcher,
  enabledAntigravityGroup,
  firstLineGives,
  grokJsonHookNames,
  grokPolicyFiles,
  grokTomlHookNames,
  hookClashName,
  isInterpreterName,
  loadedPlugins,
  normalizeHookEvent,
  pluginHooks,
  pluginSkillHooks,
  readGrokCompatState,
  readGrokDisabledHooksState,
  homeWrittenOut,
  localScriptPlace,
  qualifyPackHookWords,
  quotedShellWords,
  resolveLocalScriptBytesFromTokens,
  sameContent,
  splitShellWords,
  unquoteShellWord,
  writtenHookIdentity,
  type CanonicalIdentity,
  type DedupeItem,
  type DedupeWarning,
  type CopyHarness,
  type HarnessDedupeSelection,
} from "./dedupe.ts";
import { agentName, HARNESSES, reloadLine } from "./harness-registry.ts";
import { normalizePath, readAntigravitySettings, type SettingsReader } from "./harness-state.ts";
import { isOpenFolder } from "./harnesses.ts";
import { isPlainFile, readHookHome, readShHome, unknownHome, type HomeReader, type HomeReading } from "./hook-home.ts";
import { isRecord, MAX_SCAN_FILE_BYTES, parseJsonOrJsonc } from "./hook-settings.ts";
import { HOOK_MATCHER_MAX } from "./hook-trigger-preview.ts";
import { antigravityPluginStates, type AntigravityPluginState } from "./native-plugins.ts";
import { entityAllowRoots, insideRoot, linkPlaces, packFilesRoot, resolveHarnessHomes, sameSavedFile, sameSpelling, skillLinkName } from "./paths.ts";
import { ANTIGRAVITY_EVENTS, antigravityHookGrouped, antigravityMatcher, askedProgram, CODEX_EVENTS, DECLARATION_FILES, gateFrontMatter, MANIFESTS, packParts, packPreToolUseHasWrongCase, PARTS_RECORD, ROOT_WORD, SOURCE_LIMITS, targetEntry, type ExecPart, type Inventory } from "./plugin-parts.ts";
import { checkedMove, runAllOrNone, type QuarantineEntityInput, type SwitchStep } from "./quarantine.ts";
import { resolveLinks } from "./resolve-links.ts";
import { scriptWordIndex } from "./script-word.ts";
import { isGone, type DiscoverOptions } from "./skills.ts";
import { cliCodeOf, combineCliErrorCodes, isWholePackMember, loadEntityQuarantine, loadPacks, nothingSwitched, packageRunnersAllowed, PackdeckError, readingLibrary, readProfiles, readState, settingsRead, unreadInLibrary, unreadSetting, visible, type CliErrorCode } from "./store.ts";
import { extractTomlHookDeclaration, parseTomlHookLayout, parseTomlHooks, readTomlTopLevel, reinsertStashedTomlHook, removeParsedTomlHook, stashedTomlHookText, tomlStatements, type ParsedTomlHook, type RemovedTomlHook, type TomlHookOrderBounds } from "./toml-edit.ts";
import { assertPlainWritableSettingsTarget } from "./settings-access.ts";
import { atomicWrite, atomicWriteSettings } from "./transaction.ts";
import type {
  AntigravityHookFileRejection,
  ApplyReport,
  EntityStateStatus,
  EntityToggleMode,
  HarnessEntityState,
  HarnessId,
  Homes,
  HookFailureAction,
  HookKind,
  HookRecord,
  Profile,
  StashedHookEntry,
  StateFile,
} from "./types.ts";
import { exclusiveOwner, type RestoreRun } from "./restore-plan.ts";

export { parseJsonOrJsonc } from "./hook-settings.ts";

function harnessReloadLine(harness: HarnessId): string | null {
  const spec = HARNESSES.find((item) => item.id === harness);
  return spec ? reloadLine(spec) : null;
}

const DISPLAY_EVENTS: Record<string, string> = {
  pretooluse: "PreToolUse",
  posttooluse: "PostToolUse",
  posttoolusefailure: "PostToolUseFailure",
  sessionstart: "SessionStart",
  sessionend: "SessionEnd",
  userpromptsubmit: "UserPromptSubmit",
  stop: "Stop",
  subagentstart: "SubagentStart",
  subagentstop: "SubagentStop",
  precompact: "PreCompact",
  notification: "Notification",
  preinvocation: "PreInvocation",
  postinvocation: "PostInvocation",
  permissionrequest: "PermissionRequest",
  beforetool: "PreToolUse",
  aftertool: "PostToolUse",
};

export function displayHookEvent(rawEvent: string): string {
  const norm = normalizeHookEvent(rawEvent);
  return DISPLAY_EVENTS[norm] ?? rawEvent;
}

const STASH_FILE = "disabled-hooks.json";
const STANDALONE_SCRIPT_EXTS = new Set([".sh", ".bash", ".zsh", ".py", ".js", ".mjs", ".cjs", ".ts", ".ps1", ".cmd", ".bat"]);
const EXTENSION_FILE = /\.(?:ts|[cm]?js)$/i;

function sha256Text(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function sha256Buffer(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function safeRealPath(target: string): string | null {
  try {
    return resolveLinks(target);
  } catch {
    return null;
  }
}

function readScanBytes(filePath: string): Buffer {
  const stat = fs.statSync(filePath);
  if (!stat.isFile()) throw new Error("not a regular file");
  if (stat.size > MAX_SCAN_FILE_BYTES) throw new Error(`exceeds the ${MAX_SCAN_FILE_BYTES} byte scan limit`);
  return fs.readFileSync(filePath);
}

function readScanText(filePath: string): string {
  return readScanBytes(filePath).toString("utf8");
}

function safeReadBytes(filePath: string): Buffer | null {
  try {
    return readScanBytes(filePath);
  } catch {
    return null;
  }
}

function safeReadText(filePath: string, settings = false): string | null {
  try {
    return readScanText(filePath);
  } catch (error) {
    if (settings && !isGone(error)) unreadSetting(filePath, error);
    return null;
  }
}


function detectIndent(text: string): string {
  const match = /\r?\n([ \t]+)"/.exec(text);
  return match?.[1] ?? "  ";
}

function detectNewline(text: string): string {
  return text.includes("\r\n") ? "\r\n" : "\n";
}

function stringifyJsonMatching(value: unknown, referenceText: string): string {
  const indent = detectIndent(referenceText);
  const newline = detectNewline(referenceText);
  const rendered = JSON.stringify(value, null, indent);
  const normalized = newline === "\r\n" ? rendered.replace(/\n/g, "\r\n") : rendered;
  return normalized + newline;
}

function parseEnvRecord(value: unknown): Record<string, string> | undefined {
  if (!isRecord(value)) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(value)) {
    if (typeof v === "string") out[k] = v;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function parseHost(url: string | undefined): string | null {
  if (!url) return null;
  try {
    return new URL(url).host || null;
  } catch {
    return null;
  }
}

function isDedicatedHooksJson(sourceFile: string): boolean {
  return path.basename(sourceFile).toLowerCase() === "hooks.json" ||
    path.basename(path.dirname(sourceFile)).toLowerCase() === "hooks";
}

export function readClaudeUserEnvValue(claudeHome: string, key: string): { value?: string; warning?: string } {
  const file = path.join(claudeHome, "settings.json");
  try {
    const settings: unknown = JSON.parse(readScanText(file));
    if (!isRecord(settings)) throw new SyntaxError("expected a JSON object");
    const env = settings.env;
    const value = isRecord(env) && Object.hasOwn(env, key) ? env[key] : undefined;
    return typeof value === "string" ? { value } : {};
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return {};
    return { warning: unreadSetting(file, error) };
  }
}

function readPiExtensionExclusions(piHome: string): string[] {
  const settingsFile = path.join(piHome, "settings.json");
  const text = safeReadText(settingsFile, true);
  if (!text) return [];
  try {
    const parsed = JSON.parse(text) as { extensions?: unknown };
    if (!Array.isArray(parsed.extensions)) return [];
    return parsed.extensions.filter((item): item is string => typeof item === "string" && item.startsWith("-"));
  } catch (error) {
    unreadSetting(settingsFile, error);
    return [];
  }
}

function readAllowManagedHooksOnly(homes: Homes, { skipLeftOut = false } = {}): boolean | null {
  let unknown = false;
  for (const file of grokPolicyFiles(homes)) {
    if (skipLeftOut && isLeftOut(file)) continue;
    const text = safeReadText(file, true);
    if (text && settingsRead(file, () => managedHooksOnly(text), () => false)) return true;
    if (unreadInLibrary(file)) unknown = true;
  }
  return unknown ? null : false;
}

function managedHooksOnly(text: string): boolean {
  for (const stmt of tomlStatements(text)) {
    if ("header" in stmt || !stmt.keys || stmt.keys.length === 0) continue;
    const lastKey = stmt.keys[stmt.keys.length - 1];
    if (lastKey !== "allow_managed_hooks_only" && lastKey !== "allowManagedHooksOnly") continue;
    const lineEnd = text.indexOf("\n", stmt.valueStart);
    const rawLine = text.slice(stmt.valueStart, lineEnd < 0 ? text.length : lineEnd);
    if (rawLine.replace(/#.*$/, "").trim() === "true") return true;
  }
  return false;
}

function isSignedUserRequirements(grokHome: string, reqFile: string, text: string): boolean | null {
  if (fs.existsSync(`${reqFile}.sig`)) return true;
  const cacheFile = path.join(grokHome, "managed_config_cache.json");
  const cacheText = safeReadText(cacheFile);
  if (cacheText) {
    try {
      const parsed = JSON.parse(cacheText) as Record<string, unknown>;
      if (parsed.signature || parsed.signed || parsed.requirementsSignature) return true;
    } catch {
      // Malformed managed_config_cache.json provides no signature proof.
    }
  }
  const top = settingsRead(reqFile, () => readTomlTopLevel(text), () => null);
  return top && (top.enforced === true || top.signed === true);
}

export interface LegacyHookRef {
  legacyId: string;
  legacyTagKey?: string;
  legacyMatcher: string;
}

const legacyHookRefs = new WeakMap<HookRecord, LegacyHookRef>();
const refusedCodexHooks = new WeakSet<HookRecord>();

export function legacyHookRefOf(hook: HookRecord): LegacyHookRef | undefined {
  return legacyHookRefs.get(hook);
}

export function isRefusedCodexHook(hook: HookRecord): boolean {
  return refusedCodexHooks.has(hook);
}

const hookStateErrorCodes = new WeakMap<HarnessEntityState, CliErrorCode>();

function markHookState(state: HarnessEntityState, code: CliErrorCode): HarnessEntityState {
  hookStateErrorCodes.set(state, code);
  return state;
}

function missingHookError(hooks: readonly HookRecord[], id: string): PackdeckError {
  const displaced = hooks.filter((item) => legacyHookRefs.get(item)?.legacyId === id);
  if (displaced.length === 1) {
    return new PackdeckError(
      `hook ${id} changed ID to ${displaced[0].id} after its group matcher was restored; refresh the hook list and use ${displaced[0].id}`,
      "CONFLICT",
    );
  }
  if (displaced.length > 1) {
    return new PackdeckError(
      `hook ${id} is an old ID whose group matcher changed; refresh the hook list and select the intended hook`,
      "CONFLICT",
    );
  }
  return new PackdeckError(`no hook found with id ${id}`, "NOT_FOUND");
}

function makeStableInlineId(
  rootId: string,
  fileName: string,
  rawEvent: string,
  shortHash: string,
  seen: Map<string, number>,
  reservedIds?: ReadonlySet<string>,
): string {
  const base = `${rootId}:${fileName}:${rawEvent}:${shortHash}`;
  let count = seen.get(base) ?? 0;
  let candidate = count === 0 ? base : `${base}:${count}`;
  while (reservedIds?.has(candidate)) {
    count += 1;
    candidate = `${base}:${count}`;
  }
  seen.set(base, count + 1);
  return candidate;
}

// listed is the hook's own list of words, for one written with separate arguments. Its command has them joined, so where a
// path holds a space the joined text names another file, which is never read. sha256 then follows the script the list
// names, while idHash, which the hook's id is built from, leaves the script out: that is the id such a hook has always had
// with no file at the shorter path, and older tags and CLI references hold it.
function buildHookIdentity(
  event: string,
  matcher: string,
  kind: HookKind,
  command: string | undefined,
  url: string | undefined,
  baseDir: string,
  listed: readonly string[] | undefined,
): { sha256: string; idHash: string; argv?: string[] } {
  const target = command ?? url ?? "";
  const joined = kind === "command" ? splitShellWords(target.trim()) : [];
  const cut = kind === "command" && listed !== undefined && localScriptPlace(joined, baseDir)?.file !== localScriptPlace(listed, baseDir)?.file;
  const script = resolveLocalScriptBytesFromTokens(cut ? listed : joined, baseDir);
  const hashOf = (read: typeof script) => canonicalHookIdentity(event, matcher, kind, target, null, read?.bytes ?? null, read?.args ?? "").sha256;
  const sha256 = hashOf(script);
  const argv = command ? splitShellWords(command) : undefined;
  return { sha256, idHash: cut ? hashOf(null) : sha256, ...(argv && argv.length > 0 ? { argv } : {}) };
}

// Read from the pack's own words, since the installed command names a folder only a written plugin has. The root goes
// into each word after the split, since a library path can hold a space.
function packHookFingerprint(hook: ExecPart, matcher: string, kind: HookKind, root: string): string {
  const rooted = (text: string) => text.replaceAll(ROOT_WORD, () => root);
  const script = kind === "command" ? resolveLocalScriptBytesFromTokens(splitShellWords(hook.command).map(rooted), null) : null;
  return canonicalHookIdentity(hook.event ?? "", matcher, kind, rooted(hook.command), null, script?.bytes ?? null, script?.args ?? "").sha256;
}

const isHookFile = (hook: HookRecord) => hook.storage === "standalone-file" || hook.storage === "extension";

// What the list compares hooks by, as packdeck dedupe does. A hook's sha256 is not it: that tells one program under two
// spellings apart, and keeps doing so because older tags and CLI references hold the id built from it. For hooks grouped
// by each agent's tool names the matcher is already accounted for. Hooks in installed plugin copies are not in those groups.
function comparedBy(hook: HookRecord, part: ExecPart | undefined, home: HomeReading, matcher = ""): CanonicalIdentity {
  if (isHookFile(hook)) return { realPath: null, sha256: hook.sha256, isSymlink: false };
  // The pack's own words, since the installed command names a folder only a written plugin has.
  const rooted = (text: string) => text.replaceAll(ROOT_WORD, () => hook.pluginRoot!);
  const target = part ? rooted(part.command) : hook.command ?? hook.url ?? "";
  const argv = hook.kind !== "command" ? null : part ? (part.launch ?? splitShellWords(part.command)).map(rooted) : hook.explicitArgv ? hook.argv! : null;
  return writtenHookIdentity(
    { event: hook.rawEvent ?? hook.event, matcher, hookType: hook.kind, target, argv },
    part ? null : path.dirname(hook.sourceFile),
    { anyLauncher: true, within: part && hook.pluginRoot, pinnedProgram: part?.program, home },
  );
}

const KNOWN_HOOK_HANDLER_FIELDS = new Set([
  "type",
  "command",
  "prompt",
  "args",
  "url",
  "timeout",
  "onFailure",
  "failClosed",
  "fail_closed",
  "env",
  "headers",
  "allowedEnvVars",
  "statusMessage",
  "async",
  "asyncRewake",
  "shell",
  "model",
  "description",
]);
const KNOWN_HOOK_GROUP_FIELDS = new Set(["matcher", "hooks"]);
const SUPPORTED_HOOK_TYPES = new Set(["command", "http", "prompt", "agent"]);

function collectGroupHookConditions(
  group: Record<string, unknown>,
  flatEntry: boolean,
): string[] {
  const out: string[] = [];
  if (group.matcher !== undefined && typeof group.matcher !== "string") {
    out.push("non-string matcher");
  } else if (typeof group.matcher === "string" && group.matcher.length > HOOK_MATCHER_MAX) {
    out.push(`matcher exceeds ${HOOK_MATCHER_MAX} characters`);
  }
  if (!flatEntry) {
    for (const key of Object.keys(group)) {
      if (!KNOWN_HOOK_GROUP_FIELDS.has(key)) out.push(`group field "${key}"`);
    }
  }
  return out;
}

function collectHandlerHookConditions(
  handler: Record<string, unknown>,
  flatEntry: boolean,
  includeOnce: boolean,
): string[] {
  const out: string[] = [];
  if (handler.type !== undefined) {
    if (typeof handler.type !== "string") {
      out.push("non-string handler type");
    } else if (!SUPPORTED_HOOK_TYPES.has(handler.type.toLowerCase())) {
      out.push(`handler type "${handler.type}"`);
    }
  }
  if (handler.if !== undefined) {
    if (typeof handler.if === "string" && handler.if.trim()) {
      const value = handler.if.trim();
      out.push(`if: ${value.length > 80 ? `${value.slice(0, 77)}...` : value}`);
    } else {
      out.push("if condition");
    }
  }
  if (includeOnce && handler.once !== undefined) {
    out.push("once condition");
  }
  for (const key of Object.keys(handler)) {
    if (key === "if" || key === "once" || KNOWN_HOOK_HANDLER_FIELDS.has(key)) continue;
    if (flatEntry && key === "matcher") continue;
    out.push(`handler field "${key}"`);
  }
  return out;
}

function extractHookTimeout(record: Record<string, unknown>, copilot = false): number | undefined {
  // Copilot documents timeoutSec as primary and timeout as an alias used only when timeoutSec is absent.
  if (copilot && Object.hasOwn(record, "timeoutSec") && record.timeoutSec !== undefined) {
    return typeof record.timeoutSec === "number" && Number.isFinite(record.timeoutSec) && record.timeoutSec > 0
      ? record.timeoutSec
      : undefined;
  }
  return typeof record.timeout === "number" && Number.isFinite(record.timeout) && record.timeout > 0
    ? record.timeout
    : undefined;
}

function extractHookDetails(
  record: Record<string, unknown>,
  options: { copilot?: boolean } = {},
): {
  kind: HookKind;
  command?: string;
  argv?: string[];
  explicitArgv?: boolean;
  prompt?: true;
  shell?: string;
  [unknownHome]?: true;
  url?: string;
  timeout?: number;
  failClosed?: boolean;
  onFailure?: HookFailureAction;
  async?: boolean;
  asyncRewake?: boolean;
  env?: Record<string, string>;
} | null {
  const rawType = typeof record.type === "string" ? record.type.toLowerCase() : "";
  const url = typeof record.url === "string" ? record.url : undefined;
  const command = typeof record.command === "string"
    ? record.command
    : typeof record.prompt === "string"
      ? record.prompt
      : undefined;
  if (!command && !url) return null;
  const kind: HookKind = rawType === "http" || (!rawType && url)
    ? "http"
    : rawType === "prompt"
      ? "prompt"
      : "command";
  const explicitArgs = Array.isArray(record.args)
    ? record.args.filter((item): item is string => typeof item === "string")
    : undefined;
  const fullCommand = command && explicitArgs && explicitArgs.length > 0
    ? [command, ...explicitArgs].join(" ")
    : command;
  const timeout = extractHookTimeout(record, options.copilot === true);
  const failClosed = typeof record.failClosed === "boolean"
    ? record.failClosed
    : typeof record.fail_closed === "boolean"
      ? record.fail_closed
      : undefined;
  const onFailure = parseHookOnFailure(record.onFailure);
  const prompt = Boolean(command && (rawType === "agent" || typeof record.command !== "string"));
  const bg = parseHookBackground(record, prompt ? "prompt" : kind);
  const env = parseEnvRecord(record.env);
  const uncertain = (record.shell !== undefined && typeof record.shell !== "string")
    || (record.env !== undefined && (!isRecord(record.env) || record.env.HOME !== env?.HOME));
  return {
    kind,
    ...(uncertain ? { [unknownHome]: true } : {}),
    ...(fullCommand !== undefined ? { command: fullCommand } : {}),
    ...(explicitArgs && command ? { argv: [command, ...explicitArgs], explicitArgv: true } : {}),
    ...(prompt ? { prompt: true } : {}),
    ...(typeof record.shell === "string" ? { shell: record.shell } : {}),
    ...(url !== undefined ? { url } : {}),
    ...(timeout !== undefined ? { timeout } : {}),
    ...(failClosed !== undefined ? { failClosed } : {}),
    ...(onFailure !== undefined ? { onFailure } : {}),
    ...bg,
    ...(env ? { env } : {}),
  };
}

export function loadStashedHooks(home: string): StashedHookEntry[] {
  const file = path.join(home, STASH_FILE);
  if (!fs.existsSync(file)) return [];
  try {
    const raw = JSON.parse(fs.readFileSync(file, "utf8")) as unknown;
    return Array.isArray(raw) ? (raw as StashedHookEntry[]) : [];
  } catch {
    return [];
  }
}

// Write-side read distinguishing absence (ENOENT -> []) from unreadable, symlinked, non-file, or malformed
// disabled-hooks.json so a transient read error or corrupt record never silently overwrites unrelated backups.
function readStashedHooksStrict(home: string): StashedHookEntry[] {
  const file = path.join(home, STASH_FILE);
  let stat: fs.Stats | undefined;
  try {
    stat = fs.lstatSync(file, { throwIfNoEntry: false });
  } catch (error) {
    if (isGone(error)) return [];
    throw new PackdeckError(`cannot inspect ${file}: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!stat) return [];
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new PackdeckError(`${file} is not a regular file; refusing to overwrite stashed hooks`, "REFUSED");
  }
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (error) {
    throw new PackdeckError(`cannot read ${file}: ${error instanceof Error ? error.message : String(error)}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    throw new PackdeckError(`${file} is not valid JSON; refusing to overwrite stashed hooks`);
  }
  if (!Array.isArray(parsed)) {
    throw new PackdeckError(`${file} has an unexpected format; refusing to overwrite stashed hooks`);
  }
  return parsed as StashedHookEntry[];
}

export function saveStashedHooks(home: string, entries: StashedHookEntry[]): void {
  const file = path.join(home, STASH_FILE);
  fs.mkdirSync(home, { recursive: true });
  atomicWrite(file, `${JSON.stringify(entries, null, 2)}\n`);
}

function sameHookPayload(candidate: unknown, expected: Record<string, unknown>): boolean {
  return JSON.stringify(candidate) === JSON.stringify(expected);
}

function removeInlineJsonHook(
  beforeText: string,
  sourceFile: string,
  hook: HookRecord,
): {
  afterText: string;
  entryJson: Record<string, unknown>;
  groupConditions: string[];
  removedGroup: boolean;
  removedEvent: boolean;
  removedHooksContainer: boolean;
} {
  const parsed = parseJsonOrJsonc(beforeText);
  if (!parsed || !isRecord(parsed.value)) {
    throw new PackdeckError(`${sourceFile} is not a valid JSON object; Packdeck did not edit it`);
  }
  if (parsed.hasComments) {
    throw new PackdeckError(`${sourceFile} contains JSONC comments that Packdeck will not overwrite; edit it manually`, "REFUSED");
  }
  const doc = structuredClone(parsed.value) as Record<string, unknown>;
  if (!isRecord(doc.hooks)) {
    throw new PackdeckError(`${sourceFile} has no hooks object; rescan hooks and try again`, "CONFLICT");
  }
  const rawEvent = hook.rawEvent ?? hook.event;
  const eventList = doc.hooks[rawEvent];
  if (!Array.isArray(eventList)) {
    throw new PackdeckError(`${sourceFile} no longer contains hook event ${rawEvent}; rescan hooks and try again`, "CONFLICT");
  }
  const groupIndex = hook.groupIndex ?? 0;
  const hookIndex = hook.hookIndex ?? 0;
  let removedGroup = false;
  let removedEvent = false;
  let removedHooksContainer = false;
  let entryJson: Record<string, unknown>;
  let groupConditions: string[] = [];

  if (hook.flatEntry) {
    const target = eventList[groupIndex];
    if (!isRecord(target)) {
      throw new PackdeckError(`${sourceFile} changed before Packdeck could disable ${hook.name}; rescan hooks and try again`, "CONFLICT");
    }
    entryJson = structuredClone(target);
    if (hook.rootId === "claude") groupConditions = collectGroupHookConditions(target, true);
    eventList.splice(groupIndex, 1);
    removedGroup = true;
  } else {
    const group = eventList[groupIndex];
    if (!isRecord(group) || !Array.isArray(group.hooks)) {
      throw new PackdeckError(`${sourceFile} changed before Packdeck could disable ${hook.name}; rescan hooks and try again`, "CONFLICT");
    }
    const target = group.hooks[hookIndex];
    if (!isRecord(target)) {
      throw new PackdeckError(`${sourceFile} changed before Packdeck could disable ${hook.name}; rescan hooks and try again`, "CONFLICT");
    }
    entryJson = structuredClone(target);
    if (hook.rootId === "claude") groupConditions = collectGroupHookConditions(group, false);
    group.hooks.splice(hookIndex, 1);
    if (group.hooks.length === 0) {
      eventList.splice(groupIndex, 1);
      removedGroup = true;
    }
  }

  if (eventList.length === 0) {
    delete doc.hooks[rawEvent];
    removedEvent = true;
  }
  if (Object.keys(doc.hooks).length === 0 && !isDedicatedHooksJson(sourceFile)) {
    delete doc.hooks;
    removedHooksContainer = true;
  }

  const afterText = stringifyJsonMatching(doc, beforeText);
  return { afterText, entryJson, groupConditions, removedGroup, removedEvent, removedHooksContainer };
}

interface HookPositionMutation {
  event: string;
  groupIndex: number;
  hookIndex: number;
  groupChanged: boolean;
  flatEntry?: boolean;
}

const INLINE_HOOK_ID_PARTS = /^(.+):([0-9a-f]{8})(?::(\d+))?$/;

interface PeerSlotCoord {
  gi: number;
  hi: number;
  flatEntry?: boolean;
}

function stashedEntryTargetIdentity(entry: StashedHookEntry): { prefix: string; liveHash: string; targetOcc: number } | null {
  const match = INLINE_HOOK_ID_PARTS.exec(entry.id);
  if (!match) return null;
  const tomlText = entry.format === "toml" && entry.hookSnapshot.kind === "command" ? stashedTomlHookText(entry) : null;
  const tomlHook = tomlText ? parseTomlHooks(tomlText)[0] : undefined;
  const tomlMeta = tomlHook ? tomlHookType(tomlHook) : undefined;
  const stashedKind: HookKind = entry.hookSnapshot.kind === "command" && tomlMeta?.kind === "prompt"
    ? "prompt"
    : entry.hookSnapshot.kind;
  const identity = buildHookIdentity(
    entry.event,
    entry.matcher,
    stashedKind,
    entry.hookSnapshot.command,
    entry.hookSnapshot.url,
    path.dirname(entry.sourceFile),
    entry.hookSnapshot.explicitArgv ? entry.hookSnapshot.argv : undefined,
  );
  return {
    prefix: match[1],
    liveHash: identity.idHash.slice(0, 8),
    targetOcc: match[3] ? Number(match[3]) : 0,
  };
}

// Reserve each stashed hook under both its saved ID and its current on-disk script hash at the same occurrence slot,
// so editing a shared script while a sibling is off never shifts another live copy into that stashed hook's slot.
function stashedReservedIds(entries: readonly StashedHookEntry[], extra?: StashedHookEntry): Set<string> {
  const reserved = new Set<string>();
  const add = (entry: StashedHookEntry) => {
    reserved.add(entry.id);
    const target = stashedEntryTargetIdentity(entry);
    if (!target) return;
    const liveId = target.targetOcc === 0
      ? `${target.prefix}:${target.liveHash}`
      : `${target.prefix}:${target.liveHash}:${target.targetOcc}`;
    reserved.add(liveId);
  };
  for (const entry of entries) add(entry);
  if (extra) add(extra);
  return reserved;
}

function jsonPeerOrderBounds(
  eventList: readonly unknown[],
  entry: StashedHookEntry,
  otherStashedForFile: readonly StashedHookEntry[],
): { prevPeer?: PeerSlotCoord; nextPeer?: PeerSlotCoord } {
  const target = stashedEntryTargetIdentity(entry);
  if (!target) return {};
  const baseDir = path.dirname(entry.sourceFile);
  const copilot = entry.rootId === "copilot";
  const targetBase = `${target.prefix}:${target.liveHash}`;
  const reservedIds = stashedReservedIds(otherStashedForFile, entry);
  let seenCount = 0;
  let prevPeer: PeerSlotCoord | undefined;
  let nextPeer: PeerSlotCoord | undefined;

  const visit = (matcher: string, rec: Record<string, unknown>, gi: number, hi: number, flatEntry: boolean) => {
    const details = extractHookDetails(rec, { copilot });
    if (!details) return;
    const identity = buildHookIdentity(
      entry.event,
      matcher,
      details.kind,
      details.command,
      details.url,
      baseDir,
      details.explicitArgv ? details.argv : undefined,
    );
    if (identity.idHash.slice(0, 8) !== target.liveHash) return;
    let occ = seenCount;
    while (reservedIds.has(occ === 0 ? targetBase : `${targetBase}:${occ}`)) occ += 1;
    seenCount = occ + 1;
    if (occ < target.targetOcc) {
      prevPeer = { gi, hi, flatEntry };
    } else if (!nextPeer) {
      nextPeer = { gi, hi, flatEntry };
    }
  };

  for (let gi = 0; gi < eventList.length; gi += 1) {
    const group = eventList[gi];
    if (!isRecord(group)) continue;
    const matcher = typeof group.matcher === "string" ? group.matcher : "";
    if (Array.isArray(group.hooks)) {
      for (let hi = 0; hi < group.hooks.length; hi += 1) {
        const rec = group.hooks[hi];
        if (isRecord(rec)) visit(matcher, rec, gi, hi, false);
      }
    } else {
      visit(matcher, group, gi, 0, true);
    }
  }
  return { prevPeer, nextPeer };
}

function tomlPeerOrderBounds(
  currentText: string,
  entry: StashedHookEntry,
  otherStashedForFile: readonly StashedHookEntry[],
): { orderBounds: TomlHookOrderBounds; prevPeer?: PeerSlotCoord; nextPeer?: PeerSlotCoord } {
  const target = stashedEntryTargetIdentity(entry);
  if (!target || !currentText.trim()) return { orderBounds: {} };
  const layout = parseTomlHookLayout(currentText);
  if (layout.hooks.length === 0) return { orderBounds: {} };
  const baseDir = path.dirname(entry.sourceFile);
  const targetBase = `${target.prefix}:${target.liveHash}`;
  const reservedIds = stashedReservedIds(otherStashedForFile, entry);
  const trackLegacy = (entry.rootId === "grok" || entry.rootId === "grok-system") && layout.hooks.some((item) => item.legacyLostMatcher);
  let seenCount = 0;
  let prevHookIndex: number | undefined;
  let nextHookIndex: number | undefined;

  for (let i = 0; i < layout.hooks.length; i += 1) {
    const item = layout.hooks[i];
    if (item.event !== entry.event) continue;
    const meta = tomlHookIdentityMeta(item, baseDir);
    const idHash = trackLegacy && item.legacyLostMatcher
      ? buildHookIdentity(item.event, "", meta.kind, meta.fullCommand, item.url, baseDir, meta.listed).idHash.slice(0, 8)
      : meta.identity.idHash.slice(0, 8);
    if (idHash !== target.liveHash) continue;
    let occ = seenCount;
    while (reservedIds.has(occ === 0 ? targetBase : `${targetBase}:${occ}`)) occ += 1;
    seenCount = occ + 1;
    if (occ < target.targetOcc) {
      prevHookIndex = i;
    } else if (nextHookIndex === undefined) {
      nextHookIndex = i;
    }
  }
  const prevItem = prevHookIndex !== undefined ? layout.hooks[prevHookIndex] : undefined;
  const nextItem = nextHookIndex !== undefined ? layout.hooks[nextHookIndex] : undefined;
  return {
    orderBounds: {
      ...(prevHookIndex !== undefined ? { prevHookIndex } : {}),
      ...(nextHookIndex !== undefined ? { nextHookIndex } : {}),
    },
    ...(prevItem ? { prevPeer: { gi: prevItem.groupIndex, hi: prevItem.rawHookIndex ?? prevItem.hookIndex } } : {}),
    ...(nextItem ? { nextPeer: { gi: nextItem.groupIndex, hi: nextItem.rawHookIndex ?? nextItem.hookIndex } } : {}),
  };
}

function mutationSatisfiesPeerOrder(
  mutation: HookPositionMutation,
  prevPeer?: PeerSlotCoord,
  nextPeer?: PeerSlotCoord,
): boolean {
  if (prevPeer) {
    const afterPrev = mutation.groupChanged
      ? prevPeer.gi < mutation.groupIndex
      : prevPeer.gi < mutation.groupIndex || (prevPeer.gi === mutation.groupIndex && prevPeer.hi < mutation.hookIndex);
    if (!afterPrev) return false;
  }
  if (nextPeer) {
    const beforeNext = mutation.groupChanged
      ? mutation.groupIndex <= nextPeer.gi
      : mutation.groupIndex < nextPeer.gi || (mutation.groupIndex === nextPeer.gi && mutation.hookIndex <= nextPeer.hi);
    if (!beforeNext) return false;
  }
  return true;
}

function reinsertInlineJsonHook(
  currentText: string,
  entry: StashedHookEntry,
  otherStashedForFile: readonly StashedHookEntry[] = [],
): { text: string; mutation: HookPositionMutation } {
  if (!entry.entryJson) {
    throw new PackdeckError(`stashed hook ${entry.id} is missing its saved JSON entry`);
  }
  const parsed = currentText.trim() === "" ? { value: {}, hasComments: false } : parseJsonOrJsonc(currentText);
  if (!parsed || !isRecord(parsed.value)) {
    throw new PackdeckError(`${entry.sourceFile} is not valid JSON, so Packdeck could not restore ${entry.id}`);
  }
  if (parsed.hasComments) {
    throw new PackdeckError(`${entry.sourceFile} contains JSONC comments that Packdeck cannot rewrite losslessly; edit the file by hand to restore ${entry.id}`, "REFUSED");
  }
  const doc = structuredClone(parsed.value) as Record<string, unknown>;
  if (doc.hooks === undefined) doc.hooks = {};
  if (!isRecord(doc.hooks)) {
    throw new PackdeckError(`${entry.sourceFile} hooks field is not an object, so Packdeck could not restore ${entry.id}`);
  }
  if (doc.hooks[entry.event] === undefined) doc.hooks[entry.event] = [];
  const eventList = doc.hooks[entry.event];
  if (!Array.isArray(eventList)) {
    throw new PackdeckError(`${entry.sourceFile} hooks.${entry.event} is not an array, so Packdeck could not restore ${entry.id}`);
  }

  const { prevPeer, nextPeer } = jsonPeerOrderBounds(eventList, entry, otherStashedForFile);
  const minExistGi = prevPeer ? prevPeer.gi : 0;
  const maxExistGi = nextPeer ? nextPeer.gi : eventList.length - 1;
  const minNewGi = prevPeer ? prevPeer.gi + 1 : 0;
  const maxNewGi = nextPeer ? nextPeer.gi : eventList.length;
  const mustStayInSameGroup = Boolean(prevPeer && nextPeer && prevPeer.gi === nextPeer.gi);

  const payload = structuredClone(entry.entryJson);
  let mutation: HookPositionMutation;
  if (entry.flatEntry) {
    if (minNewGi <= maxNewGi) {
      const idx = Math.max(minNewGi, Math.min(entry.groupIndex ?? eventList.length, maxNewGi));
      eventList.splice(idx, 0, payload);
      mutation = { event: entry.event, groupIndex: idx, hookIndex: 0, groupChanged: true, flatEntry: true };
    } else {
      const hostGroup = eventList[prevPeer!.gi] as Record<string, unknown>;
      if (Object.hasOwn(payload, "matcher")) delete payload.matcher;
      const idx = nextPeer!.hi;
      (hostGroup.hooks as unknown[]).splice(idx, 0, payload);
      mutation = { event: entry.event, groupIndex: prevPeer!.gi, hookIndex: idx, groupChanged: false };
    }
  } else {
    const normalizedMatcher = entry.matcher ?? "";
    const groupIdx = entry.groupIndex ?? eventList.length;
    const matchesMatcher = (candidate: unknown): candidate is Record<string, unknown> =>
      isRecord(candidate) &&
      Array.isArray(candidate.hooks) &&
      ((typeof candidate.matcher === "string" ? candidate.matcher : "") === normalizedMatcher);

    let targetGroup: Record<string, unknown> | null = null;
    let targetGroupIndex = -1;
    if (!entry.removedGroup || mustStayInSameGroup) {
      if (
        groupIdx >= minExistGi &&
        groupIdx <= maxExistGi &&
        groupIdx >= 0 &&
        groupIdx < eventList.length &&
        matchesMatcher(eventList[groupIdx])
      ) {
        targetGroup = eventList[groupIdx] as Record<string, unknown>;
        targetGroupIndex = groupIdx;
      } else {
        let bestIdx = -1;
        let bestDist = Infinity;
        for (let gi = Math.max(0, minExistGi); gi <= Math.min(eventList.length - 1, maxExistGi); gi += 1) {
          if (!matchesMatcher(eventList[gi])) continue;
          const dist = Math.abs(gi - groupIdx);
          if (dist < bestDist) {
            bestDist = dist;
            bestIdx = gi;
          }
        }
        if (bestIdx >= 0) {
          targetGroup = eventList[bestIdx] as Record<string, unknown>;
          targetGroupIndex = bestIdx;
        } else if (mustStayInSameGroup) {
          const same = eventList[prevPeer!.gi];
          if (isRecord(same) && Array.isArray(same.hooks)) {
            targetGroup = same;
            targetGroupIndex = prevPeer!.gi;
          }
        }
      }
    }

    if (targetGroup) {
      const hooksArr = targetGroup.hooks as unknown[];
      const minHi = prevPeer && prevPeer.gi === targetGroupIndex ? prevPeer.hi + 1 : 0;
      const maxHi = nextPeer && nextPeer.gi === targetGroupIndex ? nextPeer.hi : hooksArr.length;
      const idx = Math.max(minHi, Math.min(entry.hookIndex ?? hooksArr.length, maxHi));
      hooksArr.splice(idx, 0, payload);
      mutation = { event: entry.event, groupIndex: targetGroupIndex, hookIndex: idx, groupChanged: false };
    } else {
      const newGroup: Record<string, unknown> = {
        ...(normalizedMatcher ? { matcher: normalizedMatcher } : {}),
        hooks: [payload],
      };
      const idx = Math.max(minNewGi, Math.min(groupIdx, maxNewGi));
      eventList.splice(idx, 0, newGroup);
      mutation = { event: entry.event, groupIndex: idx, hookIndex: 0, groupChanged: true };
    }
  }

  return { text: stringifyJsonMatching(doc, currentText || "{\n}\n"), mutation };
}

function removeInlineTomlHook(beforeText: string, hook: HookRecord): RemovedTomlHook {
  const parsed = parseTomlHooks(beforeText);
  const rawEvent = hook.rawEvent ?? hook.event;
  const target = parsed.find(
    (item) =>
      item.event === rawEvent &&
      item.groupIndex === (hook.groupIndex ?? 0) &&
      item.hookIndex === (hook.hookIndex ?? 0),
  ) ?? parsed.find(
    (item) =>
      item.event.toLowerCase() === rawEvent.toLowerCase() &&
      item.groupIndex === (hook.groupIndex ?? 0) &&
      item.hookIndex === (hook.hookIndex ?? 0),
  ) ?? parsed.find(
    (item) =>
      item.event.toLowerCase() === rawEvent.toLowerCase() &&
      (item.matcher ?? "") === (hook.matcher ?? "") &&
      (item.command ?? item.url ?? "") === (hook.command ?? hook.url ?? ""),
  );
  if (!target) {
    throw new PackdeckError(`${hook.sourceFile} no longer contains TOML hook ${hook.name}; rescan hooks and try again`, "CONFLICT");
  }
  if (!target.canSpliceBlock) {
    throw new PackdeckError(`${hook.sourceFile} defines ${hook.name} in a TOML form that cannot be spliced safely`, "REFUSED");
  }
  return removeParsedTomlHook(beforeText, target);
}

function reinsertInlineTomlHook(
  currentText: string,
  entry: StashedHookEntry,
  otherStashedForFile: readonly StashedHookEntry[] = [],
): { text: string; mutation: HookPositionMutation } {
  try {
    const { orderBounds } = tomlPeerOrderBounds(currentText, entry, otherStashedForFile);
    return reinsertStashedTomlHook(currentText, entry, orderBounds);
  } catch (error) {
    throw new PackdeckError(error instanceof Error ? error.message : String(error));
  }
}

function assertNoPartedGroupRejoined(beforeText: string, afterText: string, mutation: HookPositionMutation, place: string): void {
  const beforeHooks = parseTomlHookLayout(beforeText).hooks;
  if (!beforeHooks.some((item) => item.legacyLostMatcher)) return;
  const afterHooks = parseTomlHookLayout(afterText).hooks;
  for (const item of beforeHooks) {
    if (!item.legacyLostMatcher) continue;
    const rawIndex = item.rawHookIndex ?? item.hookIndex;
    const removed =
      mutation.event === item.event &&
      mutation.groupIndex === item.groupIndex &&
      (mutation.groupChanged || rawIndex === mutation.hookIndex);
    if (removed) continue;
    const nextGroupIndex = mutation.groupChanged && mutation.event === item.event && mutation.groupIndex < item.groupIndex
      ? item.groupIndex - 1
      : item.groupIndex;
    const nextHookIndex = !mutation.groupChanged && mutation.event === item.event && mutation.groupIndex === item.groupIndex && mutation.hookIndex < rawIndex
      ? item.hookIndex - 1
      : item.hookIndex;
    const staysParted = afterHooks.some(
      (candidate) =>
        candidate.legacyLostMatcher &&
        candidate.event === item.event &&
        candidate.groupIndex === nextGroupIndex &&
        candidate.hookIndex === nextHookIndex &&
        candidate.matcher === item.matcher,
    );
    if (!staysParted) {
      throw new PackdeckError(
        `switching off this hook would rejoin the separated Grok Build ${item.event} (${item.matcher}) hook to its group header and change saved hook IDs; edit ${place} by hand`,
        "REFUSED",
      );
    }
  }
}

// The text of a settings file without one hook, and the record that can put it back. place is the file's resolved path.
function takeHookOut(hook: HookRecord, place: string, beforeText: string): { text: string; entry: StashedHookEntry; mutation: HookPositionMutation } {
  if (hook.storage !== "inline-json" && hook.storage !== "inline-toml") {
    throw new PackdeckError(`hook ${hook.id} is not an inline JSON or TOML hook`, "REFUSED");
  }
  const json = hook.storage === "inline-json" ? removeInlineJsonHook(beforeText, place, hook) : null;
  const toml = json ? null : removeInlineTomlHook(beforeText, hook);
  const text = (json ?? toml!).afterText;
  const mutation: HookPositionMutation = json
    ? {
        event: hook.rawEvent ?? hook.event,
        groupIndex: hook.groupIndex ?? 0,
        hookIndex: hook.hookIndex ?? 0,
        groupChanged: json.removedGroup,
        ...(hook.flatEntry ? { flatEntry: true } : {}),
      }
    : toml!.mutation;
  if (toml && (hook.rootId === "grok" || hook.rootId === "grok-system")) {
    assertNoPartedGroupRejoined(beforeText, text, mutation, place);
  }
  return {
    text,
    mutation,
    entry: {
      id: hook.id,
      harness: hook.harnesses[0] ?? (json ? "claude" : "kimi"),
      harnesses: [...hook.harnesses],
      rootId: hook.rootId,
      sourceFile: place,
      format: json ? "json" : "toml",
      event: hook.rawEvent ?? hook.event,
      matcher: hook.matcher,
      ...(json ? { entryJson: json.entryJson } : {}),
      groupIndex: hook.groupIndex,
      hookIndex: hook.hookIndex,
      ...(hook.grokHookName ? { grokHookName: hook.grokHookName } : {}),
      ...(json
        ? { removedGroup: json.removedGroup, removedEvent: json.removedEvent, removedHooksContainer: json.removedHooksContainer }
        : {
            ...(toml!.tomlBlock !== undefined ? { tomlBlock: toml!.tomlBlock } : {}),
            ...(toml!.tomlInlineItem !== undefined ? { tomlInlineItem: toml!.tomlInlineItem } : {}),
            ...(toml!.tomlGroupHeader !== undefined ? { tomlGroupHeader: toml!.tomlGroupHeader } : {}),
            ...(toml!.tomlItemIndex !== undefined ? { tomlItemIndex: toml!.tomlItemIndex } : {}),
            tomlSplice: toml!.tomlSplice,
            ...(toml!.removedGroup !== undefined ? { removedGroup: toml!.removedGroup } : {}),
            ...(toml!.removedEvent !== undefined ? { removedEvent: toml!.removedEvent } : {}),
          }),
      ...(json && hook.flatEntry ? { flatEntry: true } : {}),
      beforeFileSha256: sha256Text(beforeText),
      afterFileSha256: sha256Text(text),
      beforeFileText: beforeText,
      stashedAt: new Date().toISOString(),
      hookSnapshot: {
        name: hook.name,
        kind: hook.kind,
        ...(hook.command !== undefined ? { command: hook.command } : {}),
        ...(hook.argv !== undefined ? { argv: hook.argv } : {}),
        ...(hook.explicitArgv ? { explicitArgv: true } : {}),
        ...(hook.prompt ? { prompt: true } : {}),
        ...(hook.url !== undefined ? { url: hook.url } : {}),
        ...(hook.timeout !== undefined ? { timeout: hook.timeout } : {}),
        ...(hook.failClosed !== undefined ? { failClosed: hook.failClosed } : {}),
        ...(hook.onFailure !== undefined ? { onFailure: hook.onFailure } : {}),
        ...(hook.async ? { async: true } : {}),
        ...(hook.asyncRewake ? { asyncRewake: true } : {}),
        ...(hook.env !== undefined ? { env: hook.env } : {}),
        // Persist only group-level facts entryJson cannot recover; handler conditions are re-derived on scan.
        ...(json?.groupConditions.length ? { groupConditions: json.groupConditions } : {}),
      },
    },
  };
}

// The text of a settings file with one stashed hook back in it. Refuses to insert a duplicate copy when the live
// file already holds all expected occurrences of this hook (for example after a failed stash drop or unreadable undo).
function putHookBack(
  entry: StashedHookEntry,
  currentText: string | null,
  otherStashedForFile: readonly StashedHookEntry[] = [],
): { text: string; mutation: HookPositionMutation } {
  assertEntryNotAlreadyLive(entry, currentText, otherStashedForFile);
  if (currentText !== null && sha256Text(currentText) === entry.afterFileSha256 && entry.beforeFileText !== undefined) {
    const fastMutation: HookPositionMutation = {
      event: entry.event,
      groupIndex: entry.groupIndex ?? 0,
      hookIndex: entry.format === "toml" ? (entry.tomlItemIndex ?? entry.hookIndex ?? 0) : (entry.hookIndex ?? 0),
      groupChanged: Boolean(entry.removedGroup || entry.flatEntry || (entry.format === "toml" && entry.tomlSplice === "block")),
      ...(entry.flatEntry ? { flatEntry: true } : {}),
    };
    let fastOk = true;
    if (entry.format === "json") {
      const parsed = currentText.trim() === "" ? { value: {}, hasComments: false } : parseJsonOrJsonc(currentText);
      const hooksObj = parsed && isRecord(parsed.value) && isRecord(parsed.value.hooks) ? parsed.value.hooks : null;
      const eventList = hooksObj && Array.isArray(hooksObj[entry.event]) ? hooksObj[entry.event] as unknown[] : [];
      const { prevPeer, nextPeer } = jsonPeerOrderBounds(eventList, entry, otherStashedForFile);
      fastOk = mutationSatisfiesPeerOrder(fastMutation, prevPeer, nextPeer);
    } else {
      const { prevPeer, nextPeer } = tomlPeerOrderBounds(currentText, entry, otherStashedForFile);
      fastOk = mutationSatisfiesPeerOrder(fastMutation, prevPeer, nextPeer);
    }
    if (fastOk) {
      return { text: entry.beforeFileText, mutation: fastMutation };
    }
  }
  if (entry.format === "json") return reinsertInlineJsonHook(currentText ?? "", entry, otherStashedForFile);
  return reinsertInlineTomlHook(currentText ?? "", entry, otherStashedForFile);
}

// One positional edit step in a settings file, retained so inverse/reapply rollback can re-check live Grok lines.
interface StashSwitchStep {
  entryId: string;
  before: string | null;
  after: string;
  mutation: HookPositionMutation;
  savedDisabledLines: string[];
}

// The hooks one settings file is switched by, in one write however many they are. place is where sourceFile leads, and
// text what it held and will hold, null for no file.
interface StashSwitch {
  sourceFile: string;
  place: string;
  text: [before: string | null, after: string | null];
  entries: StashedHookEntry[];
  enabled: boolean;
  grokGuard?: GrokGuardSnapshot;
  steps: StashSwitchStep[];
}

function createdEntryIdentity(stat: fs.BigIntStats, kind: "dir" | "file"): string | null {
  const rightKind = kind === "dir" ? stat.isDirectory() : stat.isFile();
  return rightKind && stat.ino !== 0n && stat.birthtimeNs !== 0n
    ? `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`
    : null;
}

function canonicalJsonValue(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJsonValue).join(",")}]`;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJsonValue(record[k])}`).join(",")}}`;
}

// Hashes the complete effective payload of a JSON or TOML hook (including HTTP headers, env, prompt, and group
// metadata) so recovery identity distinguishes different requests without exposing header values.
function jsonHandlerPayloadDigest(group: Record<string, unknown>, handler: unknown): string {
  const groupMeta: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(group)) {
    if (k === "hooks") continue;
    if (k === "matcher" && (v === "" || v === undefined)) continue;
    groupMeta[k] = v;
  }
  return sha256Text(canonicalJsonValue({ group: groupMeta, handler }));
}

function tomlItemPayloadDigest(item: ParsedTomlHook): string {
  const mapEntries = (m?: ReadonlyMap<string, unknown>) =>
    m ? [...m.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)) : null;
  return sha256Text(canonicalJsonValue({
    style: item.style,
    event: item.event.toLowerCase(),
    matcher: item.matcher ?? "",
    type: item.type ?? "command",
    command: item.command ?? null,
    args: item.args ?? null,
    url: item.url ?? null,
    timeout: item.timeout ?? null,
    failClosed: item.failClosed ?? null,
    enforced: item.enforced ?? null,
    name: item.name ?? null,
    env: item.env ?? null,
    headers: item.headers ?? null,
    grouped: item.grouped ? { group: mapEntries(item.grouped.group), hook: mapEntries(item.grouped.hook) } : null,
  }));
}

interface SettingsOccurrence {
  posKey: string;
  sig: string;
  rawEvent: string;
  groupIndex: number;
  hookIndex: number;
  flatEntry: boolean;
}

interface PositionedOccurrenceOwner {
  occ: SettingsOccurrence;
  entryId: string | null;
  savedLines: readonly string[];
}

// Extracts ordered positioned hook occurrences from a JSON/JSONC or TOML settings file so recovery reconciliation
// matches each occurrence by position and complete payload rather than unordered counts.
function extractSettingsOccurrences(format: "json" | "toml", text: string | null): SettingsOccurrence[] | null {
  const out: SettingsOccurrence[] = [];
  if (text === null || text.trim() === "") return out;
  if (format === "json") {
    const parsed = parseJsonOrJsonc(text);
    if (!parsed || !isRecord(parsed.value)) return null;
    const hooksObj = parsed.value.hooks;
    if (hooksObj === undefined) return out;
    if (!isRecord(hooksObj)) return null;
    for (const [rawEvent, list] of Object.entries(hooksObj)) {
      if (!Array.isArray(list)) continue;
      for (let gi = 0; gi < list.length; gi += 1) {
        const group = list[gi];
        if (!isRecord(group)) continue;
        if (Array.isArray(group.hooks)) {
          for (let hi = 0; hi < group.hooks.length; hi += 1) {
            const handler = group.hooks[hi];
            out.push({
              posKey: `${rawEvent}\0${gi}\0${hi}\0grouped`,
              sig: `json-grouped\0${rawEvent}\0${jsonHandlerPayloadDigest(group, handler)}`,
              rawEvent,
              groupIndex: gi,
              hookIndex: hi,
              flatEntry: false,
            });
          }
        } else {
          out.push({
            posKey: `${rawEvent}\0${gi}\0${0}\0flat`,
            sig: `json-flat\0${rawEvent}\0${sha256Text(canonicalJsonValue(group))}`,
            rawEvent,
            groupIndex: gi,
            hookIndex: 0,
            flatEntry: true,
          });
        }
      }
    }
    return out;
  }
  let layout: ReturnType<typeof parseTomlHookLayout>;
  try {
    layout = parseTomlHookLayout(text);
  } catch {
    return null;
  }
  for (const item of layout.hooks) {
    const hi = item.rawHookIndex ?? item.hookIndex;
    out.push({
      posKey: `${item.event.toLowerCase()}\0${item.groupIndex}\0${hi}\0grouped`,
      sig: `toml\0${tomlItemPayloadDigest(item)}`,
      rawEvent: item.event,
      groupIndex: item.groupIndex,
      hookIndex: hi,
      flatEntry: false,
    });
  }
  return out;
}

function entryPositionKey(entry: StashedHookEntry): string {
  const eventKey = entry.format === "toml" ? entry.event.toLowerCase() : entry.event;
  const gi = entry.groupIndex ?? 0;
  const hi = entry.format === "toml" ? (entry.tomlItemIndex ?? entry.hookIndex ?? 0) : (entry.hookIndex ?? 0);
  const kind = entry.flatEntry ? "flat" : "grouped";
  return `${eventKey}\0${gi}\0${hi}\0${kind}`;
}

function entryExpectedCount(entry: StashedHookEntry, sig: string): number {
  if (entry.expectedOccurrenceCount !== undefined) return entry.expectedOccurrenceCount;
  if (entry.beforeFileText !== undefined) {
    const beforeOccs = extractSettingsOccurrences(entry.format, entry.beforeFileText);
    if (beforeOccs) return beforeOccs.filter((o) => o.sig === sig).length;
  }
  return 1;
}

function entryOccurrenceSignature(entry: StashedHookEntry): string | null {
  if (entry.beforeFileText !== undefined) {
    const beforeOccs = extractSettingsOccurrences(entry.format, entry.beforeFileText);
    if (beforeOccs) {
      const exact = beforeOccs.find((o) => o.posKey === entryPositionKey(entry));
      if (exact) return exact.sig;
    }
  }
  if (entry.format === "json" && entry.entryJson) {
    if (entry.flatEntry) return `json-flat\0${entry.event}\0${sha256Text(canonicalJsonValue(entry.entryJson))}`;
    return `json-grouped\0${entry.event}\0${jsonHandlerPayloadDigest(entry.matcher ? { matcher: entry.matcher } : {}, entry.entryJson)}`;
  }
  return null;
}

function attachExpectedOccurrenceCount(
  entry: StashedHookEntry,
  beforeText: string,
  existingStash: readonly StashedHookEntry[],
  priorBatchEntries: readonly StashedHookEntry[] = [],
): void {
  const sig = entryOccurrenceSignature(entry);
  if (!sig) return;
  const beforeOccs = extractSettingsOccurrences(entry.format, beforeText);
  if (!beforeOccs) return;
  const liveBefore = beforeOccs.filter((o) => o.sig === sig).length;
  const targetFile = sameSpelling(path.resolve(entry.sourceFile));
  const seen = new Set<string>([entry.id]);
  let alreadyStashed = 0;
  for (const item of [...existingStash, ...priorBatchEntries]) {
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    if (sameSpelling(path.resolve(item.sourceFile)) !== targetFile) continue;
    if (entryOccurrenceSignature(item) === sig) alreadyStashed += 1;
  }
  entry.expectedOccurrenceCount = liveBefore + alreadyStashed;
}

function assertEntryNotAlreadyLive(
  entry: StashedHookEntry,
  currentText: string | null,
  otherStashedForFile: readonly StashedHookEntry[],
): void {
  if (currentText === null) return;
  const sig = entryOccurrenceSignature(entry);
  if (!sig) return;
  const currentOccs = extractSettingsOccurrences(entry.format, currentText);
  if (!currentOccs) return;
  const liveMatches = currentOccs.filter((o) => o.sig === sig);
  const liveCount = liveMatches.length;
  if (liveCount === 0) return;

  const targetFile = sameSpelling(path.resolve(entry.sourceFile));
  const sameSigOthers = otherStashedForFile.filter(
    (item) => item.id !== entry.id && sameSpelling(path.resolve(item.sourceFile)) === targetFile && entryOccurrenceSignature(item) === sig,
  );
  let maxExpected = entryExpectedCount(entry, sig);
  for (const other of sameSigOthers) {
    maxExpected = Math.max(maxExpected, entryExpectedCount(other, sig));
  }
  if (liveCount >= maxExpected) {
    throw new PackdeckError(`${entry.sourceFile} already contains ${entry.hookSnapshot.name}; refusing to insert a duplicate copy`, "CONFLICT");
  }
  // When live plus stashed copies exceed maxExpected, at least one stashed entry is a stale copy of an already-live
  // occurrence (e.g. after a failed stash drop or unreadable undo). Allow genuinely missing sibling slots while
  // blocking the already-live copy when exact file state or slot position identifies it.
  if (liveCount + 1 + sameSigOthers.length > maxExpected) {
    const currentSha = sha256Text(currentText);
    if (entry.afterFileSha256 && currentSha === entry.afterFileSha256) return;
    const trimmedCurrent = currentText.trim();
    const matchesBefore = (item: StashedHookEntry) =>
      item.beforeFileText !== undefined && (item.beforeFileText === currentText || item.beforeFileText.trim() === trimmedCurrent);
    if (matchesBefore(entry) && sameSigOthers.some((other) => !matchesBefore(other))) {
      throw new PackdeckError(`${entry.sourceFile} already contains ${entry.hookSnapshot.name}; refusing to insert a duplicate copy`, "CONFLICT");
    }
    const livePosKeys = new Set(liveMatches.map((o) => o.posKey));
    if (livePosKeys.has(entryPositionKey(entry)) && sameSigOthers.some((other) => !livePosKeys.has(entryPositionKey(other)))) {
      throw new PackdeckError(`${entry.sourceFile} already contains ${entry.hookSnapshot.name}; refusing to insert a duplicate copy`, "CONFLICT");
    }
  }
}

function stepInsertedPosKey(format: "json" | "toml", mutation: HookPositionMutation): string {
  const eventKey = format === "toml" ? mutation.event.toLowerCase() : mutation.event;
  const kind = mutation.flatEntry ? "flat" : "grouped";
  return `${eventKey}\0${mutation.groupIndex}\0${mutation.hookIndex}\0${kind}`;
}

// Replay each addition step to obtain each occurrence's final coordinates and owner in the final file text, so both
// disk reconciliation and live disabled-hooks capture read the hook's actual final slot even when later LIFO steps
// inserted ahead of earlier ones.
function buildFinalPositionedOwners(
  format: "json" | "toml" | undefined,
  steps: readonly StashSwitchStep[],
  enabled: boolean,
): { finalText: string; owners: PositionedOccurrenceOwner[] } | null {
  if (!format || steps.length === 0) return null;
  const addingSteps = enabled
    ? steps
    : [...steps].reverse().map((s) => ({ ...s, before: s.after, after: s.before ?? "" }));
  const initialOccs = extractSettingsOccurrences(format, addingSteps[0].before);
  if (!initialOccs) return null;
  let owners: PositionedOccurrenceOwner[] =
    initialOccs.map((occ) => ({ occ, entryId: null, savedLines: [] }));
  for (const step of addingSteps) {
    const afterOccs = extractSettingsOccurrences(format, step.after);
    if (!afterOccs || afterOccs.length !== owners.length + 1) return null;
    const targetPos = stepInsertedPosKey(format, step.mutation);
    let insertedIdx = afterOccs.findIndex((o) => o.posKey === targetPos);
    if (insertedIdx === -1) {
      let prefix = 0;
      while (prefix < owners.length && owners[prefix].occ.sig === afterOccs[prefix].sig) prefix += 1;
      insertedIdx = prefix;
    }
    const nextOwners: PositionedOccurrenceOwner[] = [];
    for (let i = 0; i < afterOccs.length; i += 1) {
      if (i < insertedIdx) nextOwners.push({ ...owners[i], occ: afterOccs[i] });
      else if (i === insertedIdx) nextOwners.push({ occ: afterOccs[i], entryId: step.entryId, savedLines: step.savedDisabledLines });
      else nextOwners.push({ ...owners[i - 1], occ: afterOccs[i] });
    }
    owners = nextOwners;
  }
  const finalText = addingSteps[addingSteps.length - 1]?.after;
  if (!finalText) return null;
  return { finalText, owners };
}

function reconcileMissingStashIds(
  format: "json" | "toml" | undefined,
  place: string,
  expectedText: string | null,
  steps: readonly StashSwitchStep[],
  enabled: boolean,
  allEntryIds: ReadonlySet<string>,
): Set<string> {
  if (expectedText === null) return new Set(allEntryIds);
  let diskText: string;
  try {
    const stat = fs.lstatSync(place, { throwIfNoEntry: false });
    if (!stat || !stat.isFile()) return new Set(allEntryIds);
    diskText = fs.readFileSync(place, "utf8");
  } catch {
    return new Set(allEntryIds);
  }
  if (diskText === expectedText) return new Set();
  if (!format) return new Set(allEntryIds);
  const built = buildFinalPositionedOwners(format, steps, enabled);
  const diskOccs = extractSettingsOccurrences(format, diskText);
  if (!built || !diskOccs) return new Set(allEntryIds);
  const { owners } = built;

  // Pass 1: exact positioned + payload match against live disk occurrences.
  const diskUsed = new Array<boolean>(diskOccs.length).fill(false);
  const ownerMatched = new Array<boolean>(owners.length).fill(false);
  const diskByPosSig = new Map<string, number[]>();
  for (let i = 0; i < diskOccs.length; i += 1) {
    const key = `${diskOccs[i].posKey}\0${diskOccs[i].sig}`;
    let bucket = diskByPosSig.get(key);
    if (!bucket) { bucket = []; diskByPosSig.set(key, bucket); }
    bucket.push(i);
  }
  for (let i = 0; i < owners.length; i += 1) {
    const key = `${owners[i].occ.posKey}\0${owners[i].occ.sig}`;
    const bucket = diskByPosSig.get(key);
    if (bucket && bucket.length > 0) {
      diskUsed[bucket.shift()!] = true;
      ownerMatched[i] = true;
    }
  }

  // Pass 2: shifted payload match for remaining unmatched disk occurrences, preserving pre-existing entries first
  // and keeping protected duplicate entries (those with saved disabled-hooks lines) over unprotected ones.
  for (let d = 0; d < diskOccs.length; d += 1) {
    if (diskUsed[d]) continue;
    const sig = diskOccs[d].sig;
    let pick = -1;
    for (let i = 0; i < owners.length; i += 1) {
      if (!ownerMatched[i] && owners[i].entryId === null && owners[i].occ.sig === sig) { pick = i; break; }
    }
    if (pick === -1) {
      for (let i = 0; i < owners.length; i += 1) {
        if (!ownerMatched[i] && owners[i].entryId !== null && owners[i].savedLines.length === 0 && owners[i].occ.sig === sig) { pick = i; break; }
      }
    }
    if (pick === -1) {
      for (let i = 0; i < owners.length; i += 1) {
        if (!ownerMatched[i] && owners[i].entryId !== null && owners[i].occ.sig === sig) { pick = i; break; }
      }
    }
    if (pick !== -1) {
      diskUsed[d] = true;
      ownerMatched[pick] = true;
    }
  }

  const missing = new Set<string>();
  for (let i = 0; i < owners.length; i += 1) {
    if (!ownerMatched[i] && owners[i].entryId !== null) missing.add(owners[i].entryId!);
  }
  return missing;
}

function captureLiveCoveringLinesForMissing(
  format: "json" | "toml" | undefined,
  grokGuard: GrokGuardSnapshot | undefined,
  sourceFile: string,
  place: string,
  steps: readonly StashSwitchStep[],
  enabled: boolean,
  missingIds: ReadonlySet<string>,
): Map<string, string[]> {
  const covered = new Map<string, string[]>();
  if (!grokGuard || missingIds.size === 0 || steps.length === 0) return covered;
  try {
    const compatNow = readGrokCompatHooksState(grokGuard.homes);
    const created = fs.lstatSync(place, { throwIfNoEntry: false }) ? undefined : new Set([place]);
    const resolved = lookupGrokGuardTarget(grokGuard.homes, sourceFile, compatNow, created);
    if (!resolved.target) return covered;
    const dis = readGrokDisabledHooksState(grokGuard.homes.grok, grokGuard.homes.userHome);
    if (dis.unreadable || dis.names.size === 0) return covered;
    const readers = resolved.target.kind === "json" ? [resolved.target.reader] : resolved.target.readers;
    const built = buildFinalPositionedOwners(format, steps, enabled);
    if (!built) return covered;
    const { finalText, owners } = built;
    const readerSlots = readers
      .map((reader) => ({ reader, slots: extractGrokReaderSlots(reader, finalText) }))
      .filter((item): item is { reader: GrokJsonReader | GrokTomlReader; slots: GrokHookSlot[] } => item.slots !== null);
    for (const owner of owners) {
      if (!owner.entryId || !missingIds.has(owner.entryId) || owner.occ.flatEntry) continue;
      const lines: string[] = [];
      for (const { reader, slots } of readerSlots) {
        const match = slots.find(
          (s) =>
            (reader.kind === "toml" ? s.rawEvent.toLowerCase() === owner.occ.rawEvent.toLowerCase() : s.rawEvent === owner.occ.rawEvent) &&
            s.groupIndex === owner.occ.groupIndex &&
            s.hookIndex === owner.occ.hookIndex,
        );
        if (match && dis.names.has(match.grokName)) lines.push(match.grokName);
      }
      if (lines.length > 0) {
        covered.set(owner.entryId, [...new Set([...(covered.get(owner.entryId) ?? []), ...lines])]);
      }
    }
  } catch {
    // Best-effort supplemental capture when the settings file was externally modified or deleted.
  }
  return covered;
}

type RestoredFiles = Map<string, { previous: string; current: string }>;
type HookUndo = (restored?: RestoredFiles) => void;

// Writes the file and the records of its stashed hooks using one checked transition forward and backward. When
// removing hooks from settings, the up-to-date stash record (including any newly covering disabled-hooks lines) is
// secured before touching settings and confirmed intact alongside settings and Grok state at publication; failed
// undo and compensation reconcile live occurrences so missing commands stay recoverable without duplicating live ones.
function writeStashSwitch(home: string, { sourceFile, place, text, entries, enabled, grokGuard, steps }: StashSwitch, allowRoots: string[], beforeWrite?: (file: string) => void): HookUndo {
  const createdDirs: Array<{ path: string; identity: string | null }> = [];
  let previousIdentity: string | null = null;
  let publishedFile: { path: string; identity: string | null; created: boolean } | null = null;
  const format = entries[0]?.format;
  const file = path.join(home, STASH_FILE);
  const recorded = fs.existsSync(file);
  const entryIds = new Set(entries.map(({ id }) => id));
  const initialStash = readStashedHooksStrict(home);
  const initialOrder = initialStash.map(({ id }) => id);
  const ownOriginal = initialStash.filter(({ id }) => entryIds.has(id));
  const existingSavedMap = new Map<string, string[]>(
    (enabled ? (ownOriginal.length > 0 ? ownOriginal : entries) : entries).map((e) => [e.id, savedGrokDisabledLines(e)]),
  );

  const save = (records: StashedHookEntry[]) => {
    if (recorded || records.length) saveStashedHooks(home, records);
    else fs.rmSync(file, { force: true });
  };
  const mergeCovered = (list: StashedHookEntry[], covered?: ReadonlyMap<string, string[]>): StashedHookEntry[] => {
    if (!covered || covered.size === 0) return list;
    return list.map((entry) => {
      const extra = covered.get(entry.id);
      if (!extra || extra.length === 0) return entry;
      const merged = [...new Set([...savedGrokDisabledLines(entry), ...extra])];
      return {
        ...entry,
        grokDisabledLine: merged[0],
        ...(merged.length > 1 ? { grokDisabledLines: merged } : {}),
      };
    });
  };
  const expectedRecoveryEntries = (covered?: ReadonlyMap<string, string[]>, onlyIds?: ReadonlySet<string>): StashedHookEntry[] => {
    const sourceList = enabled ? (ownOriginal.length > 0 ? ownOriginal : entries) : entries;
    const filtered = onlyIds ? sourceList.filter((item) => onlyIds.has(item.id)) : sourceList;
    return mergeCovered(filtered, covered);
  };
  const assertRecoveryBackupIntact = (expected: readonly StashedHookEntry[], live = readStashedHooksStrict(home)) => {
    const byId = new Map<string, StashedHookEntry | null>();
    for (const item of live) byId.set(item.id, byId.has(item.id) ? null : item);
    for (const want of expected) {
      const got = byId.get(want.id);
      if (!got || canonicalJsonValue(got) !== canonicalJsonValue(want)) {
        throw new PackdeckError(`${file} no longer holds the saved recovery record for ${want.id}; nothing was written`, "CONFLICT");
      }
    }
  };
  const hasNewCovered = (beforeCovered: ReadonlyMap<string, string[]>, afterCovered: ReadonlyMap<string, string[]>): boolean => {
    for (const [id, lines] of afterCovered) {
      const prev = new Set(beforeCovered.get(id) ?? []);
      if (lines.some((line) => !prev.has(line))) return true;
    }
    return false;
  };
  // Update only this step's own stash entries against the live strict stash read so a refused sibling undo or
  // transient read failure never overwrites unrelated backups, preserving original relative entry order on undo.
  const addOwnEntries = (covered: ReadonlyMap<string, string[]>, alreadyInStash: boolean, onlyIds?: ReadonlySet<string>) => {
    const live = readStashedHooksStrict(home);
    // Undoing an enable can reclaim only the slots it emptied. Compensation after a failed drop still owns its backup.
    if (enabled && !alreadyInStash && (ownOriginal.length !== entries.length || live.some(({ id }) => entryIds.has(id)))) {
      throw new PackdeckError(`${file} changed while Packdeck was switching hooks; cannot safely undo ${path.basename(place)}`, "CONFLICT");
    }
    const base = live.filter((item) => !entryIds.has(item.id));
    const toInsert = expectedRecoveryEntries(covered, onlyIds);
    if (!enabled) {
      const raised = new Map<string, number>();
      for (const entry of toInsert) {
        if (entry.expectedOccurrenceCount === undefined) continue;
        const sig = entryOccurrenceSignature(entry);
        if (!sig) continue;
        const key = `${sameSpelling(path.resolve(entry.sourceFile))}\0${sig}`;
        raised.set(key, Math.max(raised.get(key) ?? 0, entry.expectedOccurrenceCount));
      }
      const updatedBase = raised.size === 0
        ? base
        : base.map((item) => {
            const sig = entryOccurrenceSignature(item);
            if (!sig) return item;
            const target = raised.get(`${sameSpelling(path.resolve(item.sourceFile))}\0${sig}`);
            if (target === undefined || (item.expectedOccurrenceCount ?? 0) >= target) return item;
            return { ...item, expectedOccurrenceCount: target };
          });
      save([...updatedBase, ...toInsert]);
      return;
    }
    const next = [...base];
    const rank = new Map(initialOrder.map((id, idx) => [id, idx]));
    for (const entry of toInsert) {
      const myRank = rank.get(entry.id);
      if (myRank === undefined) {
        next.push(entry);
        continue;
      }
      const insertAt = next.findIndex((item) => {
        const r = rank.get(item.id);
        return r !== undefined && r > myRank;
      });
      if (insertAt === -1) next.push(entry);
      else next.splice(insertAt, 0, entry);
    }
    save(next);
  };
  const dropOwnEntries = (expected?: readonly StashedHookEntry[]) => {
    const live = readStashedHooksStrict(home);
    if (expected) assertRecoveryBackupIntact(expected, live);
    if (!live.some((item) => entryIds.has(item.id))) return;
    save(live.filter((item) => !entryIds.has(item.id)));
  };

  const cleanupCreatedDirs = (): string[] => {
    const problems: string[] = [];
    while (createdDirs.length > 0) {
      const { path: dir, identity } = createdDirs.pop()!;
      let stat: fs.BigIntStats | undefined;
      try {
        stat = fs.lstatSync(dir, { bigint: true, throwIfNoEntry: false });
      } catch (error) {
        problems.push(`could not inspect ${dir}: ${error instanceof Error ? error.message : String(error)}`);
        continue;
      }
      if (!stat) continue;
      const nowId = createdEntryIdentity(stat, "dir");
      if (!identity) {
        problems.push(`could not verify ${dir} is the directory Packdeck created`);
        continue;
      }
      if (!nowId || nowId !== identity) {
        problems.push(`${dir} was replaced after Packdeck created it`);
        continue;
      }
      if (grokGuard) {
        try {
          assertRemovingDirDoesNotChangeDisabledHooks(grokGuard, dir);
        } catch (error) {
          problems.push(error instanceof Error ? error.message : String(error));
          continue;
        }
      }
      try {
        fs.rmdirSync(dir);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "ENOENT") continue;
        problems.push(`could not remove created directory ${dir} (${code ?? (error instanceof Error ? error.message : String(error))})`);
      }
    }
    return problems;
  };

  const assertPublishedOwned = () => {
    for (const { path: dir, identity } of createdDirs) {
      let stat: fs.BigIntStats | undefined;
      try {
        stat = fs.lstatSync(dir, { bigint: true, throwIfNoEntry: false });
      } catch (error) {
        throw new PackdeckError(`could not inspect ${dir}: ${error instanceof Error ? error.message : String(error)}; ${place} was left untouched`);
      }
      if (!identity) {
        throw new PackdeckError(`could not verify ${dir} is the directory Packdeck created; ${place} was left untouched`, "CONFLICT");
      }
      if (!stat) {
        throw new PackdeckError(`${dir} is no longer present after Packdeck created it; ${place} was left untouched`, "CONFLICT");
      }
      if (createdEntryIdentity(stat, "dir") !== identity) {
        throw new PackdeckError(`${dir} was replaced after Packdeck created it; ${place} was left untouched`, "CONFLICT");
      }
    }
    if (publishedFile) {
      const verb = publishedFile.created ? "created" : "wrote";
      let stat: fs.BigIntStats | undefined;
      try {
        stat = fs.lstatSync(publishedFile.path, { bigint: true, throwIfNoEntry: false });
      } catch (error) {
        throw new PackdeckError(`could not inspect ${publishedFile.path}: ${error instanceof Error ? error.message : String(error)}; it was left untouched`);
      }
      if (!publishedFile.identity) {
        throw new PackdeckError(`could not verify ${publishedFile.path} is the file Packdeck ${verb}; it was left untouched`, "CONFLICT");
      }
      if (!stat) {
        throw new PackdeckError(`${publishedFile.path} is no longer present after Packdeck ${verb} it; it was left untouched`, "CONFLICT");
      }
      if (!sameSavedFile(publishedFile.identity, createdEntryIdentity(stat, "file"))) {
        throw new PackdeckError(`${publishedFile.path} was replaced after Packdeck ${verb} it; it was left untouched`, "CONFLICT");
      }
    }
  };

  const assertSourceUnchanged = (expectedBefore: string | null, isRollback: boolean) => {
    if (isRollback) assertPublishedOwned();
    if (settingsPlace(sourceFile, allowRoots) !== place) {
      throw new PackdeckError(`${path.basename(place)} moved while Packdeck was reading it; nothing was written`, "CONFLICT");
    }
    const now = fs.existsSync(place) ? fs.readFileSync(place, "utf8") : null;
    if (now !== expectedBefore) {
      throw new PackdeckError(`${path.basename(place)} changed while Packdeck was reading it; nothing was written`, "CONFLICT");
    }
  };

  const prepareGuard = (direction: "forward" | "inverse" | "reapply"): { guard: GrokGuardSnapshot | undefined; covered: Map<string, string[]> } => {
    const covered = new Map<string, string[]>();
    if (direction === "forward") return { guard: grokGuard, covered };
    if (!grokGuard || steps.length === 0) return { guard: undefined, covered };
    const replayEnabled = direction === "inverse" ? !enabled : enabled;
    const orderedSteps = direction === "inverse" ? [...steps].reverse() : steps;
    const trackedLines = replayEnabled ? orderedSteps.flatMap((s) => s.savedDisabledLines) : [];
    const liveSnapshot = captureGrokGuardSnapshot(grokGuard.homes, sourceFile, trackedLines);
    for (const step of orderedSteps) {
      const fromText = direction === "inverse" ? step.after : step.before;
      const toText = direction === "inverse" ? step.before : step.after;
      const { grokDisabledLines } = assertGrokDisabledHooksUnshifted(
        liveSnapshot,
        fromText,
        toText,
        replayEnabled,
        step.mutation,
        replayEnabled ? step.savedDisabledLines : [],
      );
      if (!replayEnabled && grokDisabledLines && grokDisabledLines.length > 0) {
        covered.set(step.entryId, [...new Set([...(covered.get(step.entryId) ?? []), ...grokDisabledLines])]);
      }
    }
    return { guard: liveSnapshot, covered };
  };

  const commitSettingsWrite = (
    fromText: string | null,
    toText: string | null,
    guard: GrokGuardSnapshot | undefined,
    isRollback: boolean,
    expectedBackup?: readonly StashedHookEntry[],
    onBackupConflict?: () => void,
  ) => {
    let preWriteStates: GrokReaderStates | undefined;
    let preWriteTexts: Map<string, string | null> | undefined;
    const checkUnchanged = () => {
      if (expectedBackup) {
        try {
          assertRecoveryBackupIntact(expectedBackup);
        } catch (error) {
          onBackupConflict?.();
          throw error;
        }
      }
      assertSourceUnchanged(fromText, isRollback);
      if (guard) confirmGrokGuardUnchanged(guard, preWriteStates, preWriteTexts);
    };
    if (toText === null) {
      checkUnchanged();
      fs.rmSync(place);
      publishedFile = null;
      return;
    }
    if (!isRollback && guard?.createdPlaces?.size) {
      const compatPre = readGrokCompatHooksState(guard.homes);
      preWriteStates = discoverGrokReaderStates(guard.homes, compatPre);
      preWriteTexts = new Map<string, string | null>();
      for (const table of preWriteStates.tables) {
        for (const r of table.json) {
          if (!preWriteTexts.has(r.realPath)) preWriteTexts.set(r.realPath, safeReadText(r.realPath));
        }
      }
      for (const r of preWriteStates.tables[0].toml) {
        if (!preWriteTexts.has(r.realPath)) preWriteTexts.set(r.realPath, safeReadText(r.realPath));
      }
    }
    const toCreate: string[] = [];
    for (let dir = path.dirname(place); ; dir = path.dirname(dir)) {
      if (fs.lstatSync(dir, { throwIfNoEntry: false })) break;
      toCreate.push(dir);
      const parent = path.dirname(dir);
      if (parent === dir) break;
    }
    if (toCreate.length > 0) checkUnchanged();
    toCreate.reverse();
    try {
      for (const dir of toCreate) {
        try {
          fs.mkdirSync(dir);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "EEXIST") continue;
          throw error;
        }
        const stat = fs.lstatSync(dir, { bigint: true });
        createdDirs.push({ path: dir, identity: createdEntryIdentity(stat, "dir") });
      }
      let publishedStat: fs.BigIntStats | undefined;
      atomicWriteSettings(place, toText, {
        confirm: checkUnchanged,
        onPublishedStat: (stat, prior) => {
          publishedStat = stat;
          if (!isRollback && prior) previousIdentity = createdEntryIdentity(prior, "file");
        },
      });
      publishedFile = {
        path: place,
        identity: publishedStat ? createdEntryIdentity(publishedStat, "file") : null,
        created: fromText === null,
      };
    } catch (error) {
      const problems = cleanupCreatedDirs();
      if (problems.length > 0 && error instanceof Error) {
        error.message += `; ${problems.join("; ")}`;
      }
      throw error;
    }
  };

  const baselineStashEntries = () => expectedRecoveryEntries(undefined);

  const reconcileStashAfterFailedRemoval = (
    error: unknown,
    expectedText: string | null,
    stashWritten: boolean,
    expectedPriorBackup: readonly StashedHookEntry[] | undefined,
    covered: ReadonlyMap<string, string[]> | undefined,
  ) => {
    const missingIds = reconcileMissingStashIds(format, place, expectedText, steps, enabled, entryIds);
    const mergedCovered = new Map<string, string[]>(covered ?? []);
    if (missingIds.size > 0) {
      const liveCovered = captureLiveCoveringLinesForMissing(format, grokGuard, sourceFile, place, steps, enabled, missingIds);
      for (const [id, lines] of liveCovered) {
        mergedCovered.set(id, [...new Set([...(mergedCovered.get(id) ?? []), ...lines])]);
      }
    }
    const needsProtUpdate = hasNewCovered(covered ?? existingSavedMap, mergedCovered);
    try {
      if (stashWritten && expectedPriorBackup) {
        assertRecoveryBackupIntact(expectedPriorBackup);
      }
      if (missingIds.size === 0) {
        if (stashWritten) dropOwnEntries();
      } else if (!stashWritten || missingIds.size < entryIds.size || needsProtUpdate) {
        addOwnEntries(mergedCovered, stashWritten, missingIds);
        if (error instanceof Error) error.message += "; kept stashed record";
      } else if (error instanceof Error) {
        error.message += "; kept stashed record";
      }
    } catch (stashError) {
      if (error instanceof Error) {
        error.message += `; could not reconcile stashed hook record: ${stashError instanceof Error ? stashError.message : String(stashError)}`;
      }
    }
  };

  const transition = (
    removingFromSettings: boolean,
    fromText: string | null,
    toText: string | null,
    direction: "forward" | "inverse" | "reapply",
    alreadyInStash: boolean,
  ) => {
    const isRollback = direction !== "forward";
    if (removingFromSettings) {
      if (isRollback && toText === null) {
        let placeStat: fs.BigIntStats | undefined;
        try {
          placeStat = fs.lstatSync(place, { bigint: true, throwIfNoEntry: false });
        } catch (error) {
          if (!isGone(error)) throw error;
        }
        if (!placeStat) {
          publishedFile = null;
          if (alreadyInStash) assertRecoveryBackupIntact(baselineStashEntries());
          const liveCovered = captureLiveCoveringLinesForMissing(format, grokGuard, sourceFile, place, steps, enabled, entryIds);
          if (!alreadyInStash || hasNewCovered(existingSavedMap, liveCovered)) addOwnEntries(liveCovered, alreadyInStash);
          return;
        }
      }
      if (isRollback) {
        try {
          assertSourceUnchanged(fromText, true);
        } catch (error) {
          reconcileStashAfterFailedRemoval(error, fromText, alreadyInStash, alreadyInStash ? baselineStashEntries() : undefined, undefined);
          throw error;
        }
      }
      let guard: GrokGuardSnapshot | undefined;
      let covered: Map<string, string[]>;
      try {
        ({ guard, covered } = prepareGuard(direction));
      } catch (error) {
        if (isRollback) reconcileStashAfterFailedRemoval(error, fromText, alreadyInStash, alreadyInStash ? baselineStashEntries() : undefined, undefined);
        throw error;
      }
      const expectedBackup = expectedRecoveryEntries(covered);
      if (alreadyInStash) assertRecoveryBackupIntact(baselineStashEntries());
      const needsStashWrite = !alreadyInStash || hasNewCovered(existingSavedMap, covered);
      if (needsStashWrite) addOwnEntries(covered, alreadyInStash);
      assertRecoveryBackupIntact(expectedBackup);
      let backupConflict = false;
      try {
        commitSettingsWrite(fromText, toText, guard, isRollback, expectedBackup, () => { backupConflict = true; });
      } catch (error) {
        if (!backupConflict) {
          if (direction === "forward") {
            try {
              assertRecoveryBackupIntact(expectedBackup);
              dropOwnEntries();
            } catch (dropError) {
              if (error instanceof Error) {
                error.message += `; could not revert stashed hook record: ${dropError instanceof Error ? dropError.message : String(dropError)}`;
              }
            }
          } else {
            reconcileStashAfterFailedRemoval(error, fromText, alreadyInStash || needsStashWrite, expectedBackup, covered);
          }
        }
        throw error;
      }
      return;
    }

    if (isRollback) assertSourceUnchanged(fromText, true);
    const { guard } = prepareGuard(direction);
    const expectedBackup = direction === "inverse" ? entries : undefined;
    commitSettingsWrite(fromText, toText, guard, isRollback, expectedBackup);
    try {
      dropOwnEntries(expectedBackup);
    } catch (error) {
      const rollbackDirection: "inverse" | "reapply" = direction === "forward" ? "inverse" : "reapply";
      let rollbackFailed = false;
      try {
        transition(true, toText, fromText, rollbackDirection, true);
      } catch (rollbackError) {
        rollbackFailed = true;
        if (error instanceof Error) {
          error.message += `; rollback failed: ${rollbackError instanceof Error ? rollbackError.message : String(rollbackError)}`;
        }
      }
      if (!rollbackFailed) {
        const problems = cleanupCreatedDirs();
        if (problems.length > 0 && error instanceof Error) {
          error.message += `; ${problems.join("; ")}`;
        }
      }
      throw error;
    }
  };

  beforeWrite?.(place);
  transition(!enabled, text[0], text[1], "forward", false);
  return (restored) => {
    // An atomic undo publishes a new file even when it restores the exact bytes. Follow only a successful
    // sibling's replacement of this step's own publication, never a fresh stat of a possibly replaced path.
    const sibling = restored?.get(place);
    if (publishedFile && sameSavedFile(sibling?.previous, publishedFile.identity)) publishedFile.identity = sibling!.current;
    transition(enabled, text[1], text[0], "inverse", false);
    const problems = cleanupCreatedDirs();
    if (problems.length > 0) throw new PackdeckError(problems.join("; "));
    if (previousIdentity && publishedFile?.identity) {
      restored?.set(place, { previous: previousIdentity, current: publishedFile.identity });
    }
  };
}

function tomlHookType(item: Pick<ParsedTomlHook, "type" | "command" | "url">): { kind: HookKind; prompt?: true } {
  const rawType = item.type.toLowerCase();
  const kind: HookKind = rawType === "http" || (!rawType && item.url)
    ? "http"
    : rawType === "prompt"
      ? "prompt"
      : "command";
  return { kind, ...(item.command && rawType === "agent" ? { prompt: true as const } : {}) };
}

function tomlHookIdentityMeta(item: ParsedTomlHook, baseDir: string): {
  kind: HookKind;
  prompt?: true;
  fullCommand: string | undefined;
  listed: string[] | undefined;
  identity: ReturnType<typeof buildHookIdentity>;
} {
  const { kind, prompt } = tomlHookType(item);
  const fullCommand = item.command && item.args && item.args.length > 0
    ? [item.command, ...item.args].join(" ")
    : item.command;
  const listed = item.command && item.args ? [item.command, ...item.args] : undefined;
  const identity = buildHookIdentity(item.event, item.matcher, kind, fullCommand, item.url, baseDir, listed);
  return { kind, ...(prompt ? { prompt } : {}), fullCommand, listed, identity };
}

// Grok Build 2.0.15 reads ~/.claude and ~/.cursor under the user's home regardless of CLAUDE_CONFIG_DIR.
function grokCompatHookDirs(homes: Homes): { claude: string; cursor: string } {
  const { userHome } = resolveHarnessHomes(homes);
  return {
    claude: path.join(userHome, ".claude"),
    cursor: path.join(userHome, ".cursor"),
  };
}

interface GrokCompatHooks {
  claude: boolean;
  cursor: boolean;
  unreadable?: string;
}

function toGrokCompatHooks(
  grokConfig: string,
  grokCompat: ReturnType<typeof readGrokCompatState>,
  warnings: readonly DedupeWarning[],
): GrokCompatHooks {
  const unreadable = warnings[0]?.message ?? (unreadInLibrary(grokConfig) ? `${grokConfig} could not be read` : undefined);
  if (unreadable) return { claude: true, cursor: true, unreadable };
  return { claude: grokCompat.claude.hooks, cursor: grokCompat.cursor.hooks };
}

function readGrokDisabledForRun(homes: Homes, run?: RestoreRun): { names: Set<string>; unreadable?: string } {
  const disabledFile = path.join(homes.grok, "disabled-hooks");
  const disabledHeld = run?.dry ? run.held(disabledFile) : undefined;
  return disabledHeld === undefined
    ? readGrokDisabledHooksState(homes.grok, homes.userHome)
    : readGrokDisabledHooksState(homes.grok, homes.userHome, run!.exists(disabledFile) ? disabledHeld : null);
}

function readGrokCompatHooksState(homes: Homes, run?: RestoreRun): GrokCompatHooks {
  const grokConfig = path.join(homes.grok, "config.toml");
  const warnings: DedupeWarning[] = [];
  if (run?.dry) {
    const held = run.held(grokConfig);
    if (held !== undefined) {
      if (!run.exists(grokConfig)) return { claude: true, cursor: true };
      try {
        return toGrokCompatHooks(grokConfig, readGrokCompatState(grokConfig, warnings, homes.userHome, () => held), warnings);
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        return { claude: true, cursor: true, unreadable: `${grokConfig} could not be read (${detail})` };
      }
    }
  }
  if (isLeftOut(grokConfig)) return { claude: true, cursor: true };
  try {
    const lstat = fs.lstatSync(grokConfig, { throwIfNoEntry: false });
    if (!lstat) return { claude: true, cursor: true };
  } catch (error) {
    if (isGone(error)) return { claude: true, cursor: true };
    const code = (error as NodeJS.ErrnoException).code ?? (error instanceof Error ? error.message : String(error));
    return { claude: true, cursor: true, unreadable: `${grokConfig} could not be read (${code})` };
  }
  try {
    return toGrokCompatHooks(grokConfig, readGrokCompatState(grokConfig, warnings, homes.userHome), warnings);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return { claude: true, cursor: true, unreadable: `${grokConfig} could not be read (${detail})` };
  }
}

function grokCompatHooksFromScan(
  homes: Homes,
  grokCompat: ReturnType<typeof readGrokCompatState>,
  warnings: readonly DedupeWarning[],
): GrokCompatHooks {
  return toGrokCompatHooks(path.join(homes.grok, "config.toml"), grokCompat, warnings);
}

type GrokPathResult =
  | { status: "ok"; realPath: string }
  | { status: "missing" }
  | { status: "unreadable"; error: string };

interface VirtualRestoreOverlay {
  exactFiles: Set<string>;
  exactDirs: Set<string>;
  foldedFiles: Map<string, string>;
  foldedDirs: Map<string, string>;
  ambiguousFiles: Map<string, string>;
  ambiguousDirs: Map<string, string>;
  removedDirs?: Set<string>;
}

const isPlatformPathSep = (ch: string): boolean => ch === "/" || (process.platform === "win32" && ch === "\\");
const splitPlatformPath = (p: string): string[] =>
  (process.platform === "win32" ? p.split(/[\\/]+/) : p.split("/")).filter(Boolean);
const hasPlatformTrailingSep = (p: string): boolean => p.length > 0 && isPlatformPathSep(p[p.length - 1]);

// Inspects non-symlink entries inside dir itself (never sibling links in its parent) so a case-sensitive folder with
// a differently cased symlink alias is never misread as case-insensitive and case-folding folders on any platform are
// detected from observed lookup behavior; empty folders stay unknown rather than guessing from the OS.
function dirCaseSensitivity(dir: string): "case-sensitive" | "case-insensitive" | "unknown" {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return "unknown";
  }
  const entryNames = new Set(entries.map((entry) => entry.name));
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    const toggled = entry.name.replace(/[A-Za-z]/, (ch) => (ch === ch.toLowerCase() ? ch.toUpperCase() : ch.toLowerCase()));
    if (toggled === entry.name) continue;
    if (entryNames.has(toggled)) return "case-sensitive";
    const origPath = path.join(dir, entry.name);
    const toggledPath = path.join(dir, toggled);
    let toggledStat: fs.BigIntStats | undefined;
    try {
      toggledStat = fs.lstatSync(toggledPath, { bigint: true, throwIfNoEntry: false });
    } catch {
      return "unknown";
    }
    if (!toggledStat) return "case-sensitive";
    if (toggledStat.isSymbolicLink()) continue;
    try {
      const origStat = fs.lstatSync(origPath, { bigint: true });
      if (origStat.dev === toggledStat.dev && origStat.ino === toggledStat.ino) {
        if (origStat.ino !== 0n || fs.realpathSync.native(toggledPath) === fs.realpathSync.native(origPath)) {
          return "case-insensitive";
        }
      }
    } catch {
      return "unknown";
    }
    return "unknown";
  }
  return "unknown";
}

function buildVirtualRestoreOverlay(createdPlaces?: ReadonlySet<string>): VirtualRestoreOverlay | null {
  if (!createdPlaces || createdPlaces.size === 0) return null;
  const exactFiles = new Set<string>();
  const exactDirs = new Set<string>();
  const foldedFiles = new Map<string, string>();
  const foldedDirs = new Map<string, string>();
  const ambiguousFiles = new Map<string, string>();
  const ambiguousDirs = new Map<string, string>();
  const realDirCache = new Map<string, string | null>();
  const modeCache = new Map<string, "case-sensitive" | "case-insensitive" | "unknown">();
  for (const place of createdPlaces) {
    const resolved = path.resolve(place);
    exactFiles.add(resolved);
    const missingAncestors: string[] = [];
    let existingAncestor: string | null = null;
    for (let dir = path.dirname(resolved); ; dir = path.dirname(dir)) {
      if (realDirCache.has(dir)) {
        const cached = realDirCache.get(dir)!;
        if (cached !== null) {
          existingAncestor = cached;
          break;
        }
        missingAncestors.push(dir);
        exactDirs.add(dir);
        const parent = path.dirname(dir);
        if (parent === dir) break;
        continue;
      }
      const parent = path.dirname(dir);
      try {
        existingAncestor = fs.realpathSync.native(dir);
        realDirCache.set(dir, existingAncestor);
        break;
      } catch (error) {
        if (!isGone(error) || parent === dir) break;
        realDirCache.set(dir, null);
        missingAncestors.push(dir);
        exactDirs.add(dir);
      }
    }
    let mode: "case-sensitive" | "case-insensitive" | "unknown";
    if (!existingAncestor) {
      mode = "unknown";
    } else if (modeCache.has(existingAncestor)) {
      mode = modeCache.get(existingAncestor)!;
    } else {
      mode = dirCaseSensitivity(existingAncestor);
      modeCache.set(existingAncestor, mode);
    }
    if (mode === "case-insensitive" || mode === "unknown") {
      const fold = (p: string) => p.normalize("NFC").toLowerCase();
      const targetFiles = mode === "case-insensitive" ? foldedFiles : ambiguousFiles;
      const targetDirs = mode === "case-insensitive" ? foldedDirs : ambiguousDirs;
      targetFiles.set(fold(resolved), resolved);
      for (const dir of missingAncestors) targetDirs.set(fold(dir), dir);
    }
  }
  return { exactFiles, exactDirs, foldedFiles, foldedDirs, ambiguousFiles, ambiguousDirs };
}

function buildRemovedDirOverlay(dir: string): VirtualRestoreOverlay {
  let key: string;
  try {
    key = fs.realpathSync.native(dir);
  } catch {
    key = path.resolve(dir);
  }
  return {
    exactFiles: new Set(),
    exactDirs: new Set(),
    foldedFiles: new Map(),
    foldedDirs: new Map(),
    ambiguousFiles: new Map(),
    ambiguousDirs: new Map(),
    removedDirs: new Set([key]),
  };
}

function formatResolveError(file: string, error: unknown): string {
  const code = (error as NodeJS.ErrnoException).code ?? (error instanceof Error ? error.message : String(error));
  return `${file} could not be resolved (${code})`;
}

// Resolves a Grok reader path with OS canonicalization so broken links never shadow live files and symlinks
// containing ".." follow hops in OS order. Missing destinations are considered only when Restore will create them
// (overlay), walking strictly against existing entries plus those planned files and parent directories using platform
// separators and volume case sensitivity without stepping across a missing directory.
function resolveGrokPath(file: string, overlay: VirtualRestoreOverlay | null): GrokPathResult {
  if (!overlay?.removedDirs?.size) {
    try {
      return { status: "ok", realPath: fs.realpathSync.native(file) };
    } catch (error) {
      if (!isGone(error)) return { status: "unreadable", error: formatResolveError(file, error) };
      if (!overlay) return { status: "missing" };
    }
  }

  const resolved = path.resolve(file);
  const root = path.parse(resolved).root;
  let current = root;
  let currentIsFile = false;
  const queue = splitPlatformPath(resolved.slice(root.length));
  if (queue.length > 0 && hasPlatformTrailingSep(file)) queue.push(".");

  for (let links = 0; queue.length > 0;) {
    if (currentIsFile) return { status: "missing" };
    const seg = queue.shift()!;
    if (seg === ".") continue;
    if (seg === "..") {
      current = path.dirname(current);
      continue;
    }
    const next = path.join(current, seg);
    let info: fs.Stats | undefined;
    try {
      info = fs.lstatSync(next, { throwIfNoEntry: false });
    } catch (error) {
      if (isGone(error)) return { status: "missing" };
      return { status: "unreadable", error: formatResolveError(file, error) };
    }
    if (info) {
      if (info.isSymbolicLink()) {
        if (++links > 40) return { status: "unreadable", error: `${file} could not be resolved (ELOOP)` };
        let linkTarget: string;
        try {
          linkTarget = fs.readlinkSync(next);
        } catch (error) {
          if (isGone(error)) return { status: "missing" };
          return { status: "unreadable", error: formatResolveError(file, error) };
        }
        if (!linkTarget) return { status: "missing" };
        const trailingSlash = hasPlatformTrailingSep(linkTarget);
        let parts: string[];
        if (path.isAbsolute(linkTarget)) {
          const linkRoot = path.parse(linkTarget).root;
          current = linkRoot;
          currentIsFile = false;
          parts = splitPlatformPath(linkTarget.slice(linkRoot.length));
        } else {
          parts = splitPlatformPath(linkTarget);
        }
        if (trailingSlash) parts.push(".");
        queue.unshift(...parts);
        continue;
      }
      try {
        current = fs.realpathSync.native(next);
      } catch (error) {
        if (isGone(error)) return { status: "missing" };
        return { status: "unreadable", error: formatResolveError(file, error) };
      }
      if (overlay?.removedDirs?.has(current)) return { status: "missing" };
      currentIsFile = !info.isDirectory();
      continue;
    }
    if (!overlay) return { status: "missing" };
    if (overlay.exactDirs.has(next)) {
      current = next;
      currentIsFile = false;
      continue;
    }
    if (overlay.exactFiles.has(next)) {
      current = next;
      currentIsFile = true;
      continue;
    }
    if (overlay.foldedDirs.size > 0 || overlay.foldedFiles.size > 0 || overlay.ambiguousDirs.size > 0 || overlay.ambiguousFiles.size > 0) {
      const folded = next.normalize("NFC").toLowerCase();
      const virtualDir = overlay.foldedDirs.get(folded);
      if (virtualDir !== undefined) {
        current = virtualDir;
        currentIsFile = false;
        continue;
      }
      const virtualFile = overlay.foldedFiles.get(folded);
      if (virtualFile !== undefined) {
        current = virtualFile;
        currentIsFile = true;
        continue;
      }
      const ambiguous = overlay.ambiguousDirs.get(folded) ?? overlay.ambiguousFiles.get(folded);
      if (ambiguous !== undefined) {
        return {
          status: "unreadable",
          error: `${file} differs only in letter case from ${ambiguous} and volume case sensitivity could not be verified`,
        };
      }
    }
    return { status: "missing" };
  }
  return { status: "ok", realPath: current };
}

interface GrokReaderError {
  file: string;
  prefixFilter: string;
  message: string;
}

type GrokJsonReader = {
  kind: "json";
  file: string;
  realPath: string;
  stem: string;
  prefix: string;
  errorCountBefore: number;
};

type GrokTomlReader = {
  kind: "toml";
  realPath: string;
  prefix: "user:" | "requirements/user:";
};

interface GrokReaderTable {
  json: GrokJsonReader[];
  toml: GrokTomlReader[];
  jsonErrors: GrokReaderError[];
  tomlErrors: GrokReaderError[];
}

interface GrokReaderStates {
  tables: GrokReaderTable[];
  overlay: VirtualRestoreOverlay | null;
  pathCache: Map<string, GrokPathResult>;
}

const ALL_GROK_COMPAT_FLAG_STATES: ReadonlyArray<{ claude: boolean; cursor: boolean }> = [
  { claude: true, cursor: true },
  { claude: true, cursor: false },
  { claude: false, cursor: true },
  { claude: false, cursor: false },
];

// Single ordered lookup of the hook files Grok Build 2.0.15 loads for a compat-flag state:
// TOML files (config.toml, requirements.toml) are read independently without shadowing; JSON files deduplicate by
// OS canonical path in load order (~/.grok/hooks/*.json sorted, ~/.claude/settings.json, settings.local.json,
// ~/.cursor/hooks.json). Only reachable paths (or missing Restore destinations in createdPlaces) enter the list.
function discoverGrokReaders(
  homes: Homes,
  flags: { claude: boolean; cursor: boolean },
  createdPlaces: ReadonlySet<string> | undefined,
  overlay: VirtualRestoreOverlay | null,
  cache?: Map<string, GrokPathResult>,
): GrokReaderTable {
  const resolve = (file: string): GrokPathResult => {
    const cached = cache?.get(file);
    if (cached) return cached;
    const result = resolveGrokPath(file, overlay);
    cache?.set(file, result);
    return result;
  };

  const toml: GrokTomlReader[] = [];
  const tomlErrors: GrokReaderError[] = [];
  for (const [file, prefix] of [
    [path.join(homes.grok, "config.toml"), "user:"],
    [path.join(homes.grok, "requirements.toml"), "requirements/user:"],
  ] as const) {
    if (isLeftOut(file)) continue;
    const res = resolve(file);
    if (res.status === "ok") toml.push({ kind: "toml", realPath: res.realPath, prefix });
    else if (res.status === "unreadable") tomlErrors.push({ file, prefixFilter: prefix, message: res.error });
  }

  const json: GrokJsonReader[] = [];
  const jsonErrors: GrokReaderError[] = [];
  const grokHooksPath = path.join(homes.grok, "hooks");
  const grokJsonNamesSet = new Set<string>();
  const grokHooksDir: GrokPathResult = isLeftOut(grokHooksPath) ? { status: "missing" } : resolve(grokHooksPath);
  if (grokHooksDir.status === "unreadable") {
    jsonErrors.push({ file: grokHooksPath, prefixFilter: "global/", message: grokHooksDir.error });
  } else if (grokHooksDir.status === "ok") {
    try {
      for (const entry of fs.readdirSync(grokHooksDir.realPath, { withFileTypes: true })) {
        if (entry.name.toLowerCase().endsWith(".json")) grokJsonNamesSet.add(entry.name);
      }
    } catch (error) {
      if (!isGone(error)) {
        const code = (error as NodeJS.ErrnoException).code ?? (error instanceof Error ? error.message : String(error));
        jsonErrors.push({ file: grokHooksPath, prefixFilter: "global/", message: `${grokHooksPath} could not be read (${code})` });
      }
    }
    if (createdPlaces && createdPlaces.size > 0) {
      for (const place of createdPlaces) {
        if (path.extname(place).toLowerCase() !== ".json") continue;
        const parentRes = resolve(path.dirname(place));
        if (parentRes.status === "ok" && parentRes.realPath === grokHooksDir.realPath) {
          grokJsonNamesSet.add(path.basename(place));
        }
      }
    }
  }

  const candidates: Array<{ file: string; stem: string }> = [...grokJsonNamesSet]
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
    .map((name) => ({ file: path.join(grokHooksPath, name), stem: name.slice(0, -".json".length) }));
  const compatDirs = grokCompatHookDirs(homes);
  if (flags.claude) {
    candidates.push(
      { file: path.join(compatDirs.claude, "settings.json"), stem: "settings" },
      { file: path.join(compatDirs.claude, "settings.local.json"), stem: "settings.local" },
    );
  }
  if (flags.cursor) {
    candidates.push({ file: path.join(compatDirs.cursor, "hooks.json"), stem: "hooks" });
  }

  const seenRealPaths = new Set<string>();
  for (const candidate of candidates) {
    if (isLeftOut(candidate.file)) continue;
    const prefix = `global/${candidate.stem}:`;
    const res = resolve(candidate.file);
    if (res.status === "missing") continue;
    if (res.status === "unreadable") {
      jsonErrors.push({ file: candidate.file, prefixFilter: prefix, message: res.error });
      continue;
    }
    if (seenRealPaths.has(res.realPath)) continue;
    seenRealPaths.add(res.realPath);
    json.push({
      kind: "json",
      file: candidate.file,
      realPath: res.realPath,
      stem: candidate.stem,
      prefix,
      errorCountBefore: jsonErrors.length,
    });
  }

  return { json, toml, jsonErrors, tomlErrors };
}

function discoverGrokReaderStates(
  homes: Homes,
  compatHooks: GrokCompatHooks,
  createdPlaces?: ReadonlySet<string>,
  overlay = buildVirtualRestoreOverlay(createdPlaces),
  cache = new Map<string, GrokPathResult>(),
): GrokReaderStates {
  const flagList = compatHooks.unreadable
    ? ALL_GROK_COMPAT_FLAG_STATES
    : [{ claude: compatHooks.claude, cursor: compatHooks.cursor }];
  return {
    tables: flagList.map((flags) => discoverGrokReaders(homes, flags, createdPlaces, overlay, cache)),
    overlay,
    pathCache: cache,
  };
}

type GrokGuardTarget =
  | { kind: "json"; reader: GrokJsonReader }
  | { kind: "toml"; readers: GrokTomlReader[] };

interface GrokGuardResolution {
  target: GrokGuardTarget | null;
  readerErrors: GrokReaderError[];
  configError?: string;
  candidatePrefixes: string[];
}

interface GrokBatchPlan {
  compatHooks: GrokCompatHooks;
  createdPlaces: ReadonlySet<string>;
  beforeStates: GrokReaderStates;
  plannedStates: GrokReaderStates;
  disabledNames: ReadonlySet<string>;
  preflightOffOccurrences: ReadonlySet<string>;
}

interface GrokGuardSnapshot {
  homes: Homes;
  sourceFile: string;
  compatHooks: GrokCompatHooks;
  createdPlaces?: ReadonlySet<string>;
  excludedPlaces?: ReadonlySet<string>;
  beforeStates?: GrokReaderStates;
  preflightOffOccurrences?: ReadonlySet<string>;
  batchChecks?: ReadonlyArray<{ guard: GrokGuardSnapshot; expectedTarget: GrokGuardTarget | null; previousTarget?: GrokGuardTarget | null }>;
  target: GrokGuardTarget | null;
  trackedLines: string[];
  disabledFile: string;
  disabledNames: Set<string>;
  disabledLines: string[];
}

function savedGrokDisabledLines(entry: Pick<StashedHookEntry, "grokDisabledLine" | "grokDisabledLines">): string[] {
  if (entry.grokDisabledLines && entry.grokDisabledLines.length > 0) return entry.grokDisabledLines;
  return entry.grokDisabledLine ? [entry.grokDisabledLine] : [];
}

function grokTargetPrefixes(target: GrokGuardTarget | null): readonly string[] {
  if (!target) return [];
  return target.kind === "json" ? [target.reader.prefix] : target.readers.map((r) => r.prefix);
}

function grokTargetKey(target: GrokGuardTarget | null): string {
  if (!target) return "";
  return target.kind === "json" ? `json:${target.reader.prefix}` : `toml:${target.readers.map((r) => r.prefix).join(",")}`;
}

function dedupeReaderErrors(errors: readonly GrokReaderError[]): GrokReaderError[] {
  const seen = new Set<string>();
  const out: GrokReaderError[] = [];
  for (const err of errors) {
    const key = `${err.file}\0${err.prefixFilter}\0${err.message}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(err);
  }
  return out;
}

function lookupGrokGuardTarget(
  homes: Homes,
  sourceFile: string,
  compatHooks: GrokCompatHooks,
  createdPlaces?: ReadonlySet<string>,
  plannedStates?: GrokReaderStates,
): GrokGuardResolution {
  const overlay = plannedStates ? plannedStates.overlay : buildVirtualRestoreOverlay(createdPlaces);
  const cache = plannedStates ? plannedStates.pathCache : new Map<string, GrokPathResult>();
  let targetRes = cache.get(sourceFile);
  if (!targetRes) {
    targetRes = resolveGrokPath(sourceFile, overlay);
    cache.set(sourceFile, targetRes);
  }
  if (targetRes.status === "unreadable") {
    return {
      target: null,
      readerErrors: [{ file: sourceFile, prefixFilter: "global/", message: targetRes.error }],
      candidatePrefixes: [],
    };
  }
  if (targetRes.status === "missing") {
    return { target: null, readerErrors: [], candidatePrefixes: [] };
  }
  const targetKey = targetRes.realPath;
  const { tables } = plannedStates ?? discoverGrokReaderStates(homes, compatHooks, createdPlaces, overlay, cache);

  const matchedToml = tables[0].toml.filter((r) => r.realPath === targetKey);
  if (matchedToml.length > 0) {
    return {
      target: { kind: "toml", readers: matchedToml },
      readerErrors: tables[0].tomlErrors,
      candidatePrefixes: matchedToml.map((r) => r.prefix),
    };
  }

  const matchedByPrefix = new Map<string, GrokJsonReader>();
  const relevantErrors: GrokReaderError[] = [];
  let sawMiss = false;
  for (const table of tables) {
    const match = table.json.find((r) => r.realPath === targetKey) ?? null;
    if (match) {
      matchedByPrefix.set(match.prefix, match);
      relevantErrors.push(...table.jsonErrors.slice(0, match.errorCountBefore));
    } else {
      sawMiss = true;
      relevantErrors.push(...table.jsonErrors);
    }
  }
  const readerErrors = dedupeReaderErrors(relevantErrors);

  if (matchedByPrefix.size === 0) {
    return { target: null, readerErrors, candidatePrefixes: [] };
  }
  const matched = [...matchedByPrefix.values()];
  const ambiguousConfig = Boolean(compatHooks.unreadable && (matched.length > 1 || sawMiss));
  return {
    target: { kind: "json", reader: matched[0] },
    readerErrors,
    ...(ambiguousConfig ? { configError: compatHooks.unreadable } : {}),
    candidatePrefixes: matched.map((r) => r.prefix),
  };
}

interface GrokHookSlot {
  grokName: string;
  rawEvent: string;
  groupIndex: number;
  hookIndex: number;
  validHookIndex: number;
  matcher: string;
  kind: HookKind;
  command?: string;
  argv?: string[];
  explicitArgv?: boolean;
  prompt?: boolean;
  shell?: string;
  url?: string;
  timeout?: number;
  failClosed?: boolean;
  env?: Record<string, string>;
  payloadDigest?: string;
  label: string;
}

function extractGrokReaderSlots(
  reader: { kind: "json"; stem: string } | { kind: "toml"; prefix: "user:" | "requirements/user:" },
  text: string | null,
): GrokHookSlot[] | null {
  if (text === null) return [];
  if (reader.kind === "json") {
    const parsed = parseJsonOrJsonc(text);
    if (!parsed || !isRecord(parsed.value)) return null;
    if (!isRecord(parsed.value.hooks)) return [];
    const names = grokJsonHookNames(parsed.value.hooks, reader.stem);
    const out: GrokHookSlot[] = [];
    for (const [rawEvent, groups] of Object.entries(parsed.value.hooks)) {
      if (!Array.isArray(groups)) continue;
      for (let gi = 0; gi < groups.length; gi += 1) {
        const group = groups[gi];
        if (!isRecord(group) || !Array.isArray(group.hooks)) continue;
        const matcher = typeof group.matcher === "string" ? group.matcher : "";
        for (let hi = 0; hi < group.hooks.length; hi += 1) {
          const rec = group.hooks[hi];
          const details = isRecord(rec) ? extractHookDetails(rec) : null;
          if (!details) continue;
          const grokName = names.get(`${rawEvent}\0${gi}\0${hi}`);
          if (!grokName) continue;
          out.push({
            grokName,
            rawEvent,
            groupIndex: gi,
            hookIndex: hi,
            validHookIndex: hi,
            matcher,
            kind: details.kind,
            ...(details.command !== undefined ? { command: details.command } : {}),
            ...(details.explicitArgv ? { argv: details.argv, explicitArgv: true } : {}),
            ...(details.prompt ? { prompt: true } : {}),
            ...(details.shell !== undefined ? { shell: details.shell } : {}),
            ...(details.url !== undefined ? { url: details.url } : {}),
            ...(details.timeout !== undefined ? { timeout: details.timeout } : {}),
            ...(details.failClosed !== undefined ? { failClosed: details.failClosed } : {}),
            ...(details.env ? { env: details.env } : {}),
            payloadDigest: jsonHandlerPayloadDigest(group, rec),
            label: details.command ?? details.url ?? "another hook",
          });
        }
      }
    }
    return out;
  }

  let layout: ReturnType<typeof parseTomlHookLayout>;
  try {
    layout = parseTomlHookLayout(text);
  } catch {
    return null;
  }
  const names = grokTomlHookNames(layout, reader.prefix.slice(0, -1));
  const out: GrokHookSlot[] = [];
  for (let i = 0; i < layout.hooks.length; i += 1) {
    const item = layout.hooks[i];
    const grokName = names.get(i);
    if (!grokName) continue;
    const { kind, prompt } = tomlHookType(item);
    const fullCommand = item.command && item.args && item.args.length > 0 ? [item.command, ...item.args].join(" ") : item.command;
    const listed = item.command && item.args ? [item.command, ...item.args] : undefined;
    out.push({
      grokName,
      rawEvent: item.event,
      groupIndex: item.groupIndex,
      hookIndex: item.rawHookIndex ?? item.hookIndex,
      validHookIndex: item.hookIndex,
      matcher: item.matcher,
      kind,
      ...(fullCommand !== undefined ? { command: fullCommand } : {}),
      ...(listed ? { argv: listed, explicitArgv: true } : {}),
      ...(prompt ? { prompt: true } : {}),
      ...(item.url !== undefined ? { url: item.url } : {}),
      ...(item.timeout !== undefined ? { timeout: item.timeout } : {}),
      ...(item.failClosed !== undefined ? { failClosed: item.failClosed } : {}),
      ...(item.env ? { env: item.env } : {}),
      payloadDigest: tomlItemPayloadDigest(item),
      label: fullCommand ?? item.url ?? "another hook",
    });
  }
  return out;
}

function sameGrokHookSlot(slot: GrokHookSlot, hook: HookRecord): boolean {
  const slotArgv = slot.explicitArgv ? slot.argv : undefined;
  const hookArgv = hook.explicitArgv ? hook.argv : undefined;
  return (
    slot.rawEvent === (hook.rawEvent ?? hook.event) &&
    slot.groupIndex === hook.groupIndex &&
    slot.validHookIndex === hook.hookIndex &&
    slot.matcher === hook.matcher &&
    slot.kind === hook.kind &&
    slot.command === hook.command &&
    slot.url === hook.url &&
    Boolean(slot.prompt) === Boolean(hook.prompt) &&
    slot.shell === hook.shell &&
    slot.timeout === hook.timeout &&
    slot.failClosed === hook.failClosed &&
    Boolean(slot.explicitArgv) === Boolean(hook.explicitArgv) &&
    JSON.stringify(slotArgv) === JSON.stringify(hookArgv) &&
    JSON.stringify(slot.env) === JSON.stringify(hook.env)
  );
}

interface PlannedStashEdit {
  after: string | null;
  mutations: HookPositionMutation[];
  created: boolean;
}

function plannedCreatedPlaces(planned?: ReadonlyMap<string, PlannedStashEdit>): ReadonlySet<string> | undefined {
  if (!planned) return undefined;
  const created = new Set<string>();
  for (const [place, edit] of planned) {
    if (edit.created) created.add(place);
  }
  return created.size > 0 ? created : undefined;
}

// Grok Build assigns global/settings, global/settings.local, and global/hooks to both its own hooks folder and
// Claude Code / Cursor compat files. Removing a line from disabled-hooks is unsafe whenever any other active reader
// in the shared reader table (across all possible compat states if config.toml is unreadable) uses the same prefix
// and holds a matching slot, or an unreadable path for that prefix makes collisions uncertain.
function grokNativeCollisionReason(
  homes: Homes,
  compatHooks: GrokCompatHooks,
  ownFile: string,
  stem: string,
  grokHookName: string,
  opts?: {
    planned?: ReadonlyMap<string, PlannedStashEdit>;
    readerStates?: GrokReaderStates;
    ownRealPath?: string;
  },
): { message: string; code: CliErrorCode } | null {
  const prefix = `global/${stem}:`;
  const createdPlaces = plannedCreatedPlaces(opts?.planned);
  const overlay = buildVirtualRestoreOverlay(createdPlaces);
  let ownRealPath = opts?.ownRealPath;
  if (ownRealPath === undefined) {
    const ownRes = resolveGrokPath(ownFile, overlay);
    ownRealPath = ownRes.status === "ok" ? ownRes.realPath : undefined;
  }
  const states = opts?.readerStates ?? discoverGrokReaderStates(homes, compatHooks, createdPlaces, overlay);
  const checkedReaders = new Set<string>();

  for (const table of states.tables) {
    for (const reader of table.json) {
      if (reader.prefix !== prefix) continue;
      if (ownRealPath !== undefined && reader.realPath === ownRealPath) continue;
      const dedupeKey = `${reader.realPath}\0${reader.file}`;
      if (checkedReaders.has(dedupeKey)) continue;
      checkedReaders.add(dedupeKey);

      const formatCollision = (unreadable: boolean): { message: string; code: CliErrorCode } => (
        compatHooks.unreadable
          ? {
              message: `${compatHooks.unreadable}, so Packdeck cannot tell whether ${grokHookName} in ~/.grok/disabled-hooks also matches a hook in ${reader.file}; edit ~/.grok/disabled-hooks by hand to avoid changing both`,
              code: "RUNTIME_ERROR",
            }
          : {
              message: `Disabled by ${grokHookName} in ~/.grok/disabled-hooks, which also matches a hook in ${reader.file}; edit ~/.grok/disabled-hooks by hand to avoid changing both`,
              code: unreadable ? "RUNTIME_ERROR" : "REFUSED",
            }
      );
      if (opts?.planned?.has(reader.realPath)) {
        const after = opts.planned.get(reader.realPath)!.after;
        if (after === null) continue;
        const slots = extractGrokReaderSlots(reader, after);
        if (slots === null) return formatCollision(true);
        if (slots.some((s) => s.grokName === grokHookName)) return formatCollision(false);
        continue;
      }
      const text = safeReadText(reader.file);
      if (text === null) return formatCollision(true);
      const slots = extractGrokReaderSlots(reader, text);
      if (slots === null) return formatCollision(true);
      if (slots.some((s) => s.grokName === grokHookName)) return formatCollision(false);
    }
    for (const err of table.jsonErrors) {
      if (err.prefixFilter === "global/" || err.prefixFilter === prefix) {
        return {
          message: `${err.message}, so Packdeck cannot tell whether ${grokHookName} in ~/.grok/disabled-hooks also matches a hook in ${err.file}; edit ~/.grok/disabled-hooks by hand to avoid changing both`,
          code: "RUNTIME_ERROR",
        };
      }
    }
  }
  return null;
}

// Verifies that removing grokHookName from ~/.grok/disabled-hooks still targets only the requested hook (neither
// shifted onto another hook nor colliding with another effective Grok reader) under planned batch or final disk state.
function grokDisabledLineSafetyReason(
  homes: Homes,
  hook: HookRecord,
  grokHookName: string,
  opts?: {
    planned?: ReadonlyMap<string, PlannedStashEdit>;
    expectedSourceText?: string | null;
  },
): { message: string; code: CliErrorCode } | null {
  const compatHooks = readGrokCompatHooksState(homes);
  const hookLabel = hook.command ?? hook.url ?? hook.name;

  if (opts?.expectedSourceText !== undefined) {
    let info: fs.Stats | undefined;
    try {
      info = fs.lstatSync(hook.sourceFile, { throwIfNoEntry: false });
    } catch {
      return { message: `${hook.sourceFile} could not be read, so Packdeck cannot check whether removing ${grokHookName} from ~/.grok/disabled-hooks would change another hook`, code: "RUNTIME_ERROR" };
    }
    const currentText = info ? safeReadText(hook.sourceFile) : null;
    if (currentText !== opts.expectedSourceText) {
      return { message: `${hook.sourceFile} changed while Packdeck was preparing to update ~/.grok/disabled-hooks; rescan hooks and try again`, code: "CONFLICT" };
    }
  }

  // Use lastIndexOf because POSIX ~/.grok/hooks/<stem>.json stems may contain colons (e.g. team:local.json),
  // while the canonical event/index suffix never contains a colon.
  const colon = grokHookName.lastIndexOf(":");
  const prefix = colon >= 0 ? grokHookName.slice(0, colon) : "";
  const isToml = prefix === "user" || prefix === "requirements/user";
  const isJson = prefix.startsWith("global/");
  if (!isToml && !isJson) return null;

  const createdPlaces = plannedCreatedPlaces(opts?.planned);
  const ownRes = resolveGrokPath(hook.sourceFile, buildVirtualRestoreOverlay(createdPlaces));
  if (ownRes.status === "missing") {
    return { message: `${grokHookName} in ~/.grok/disabled-hooks no longer matches ${hookLabel} in ${hook.sourceFile}; rescan hooks and try again`, code: "CONFLICT" };
  }
  if (ownRes.status === "unreadable") {
    return { message: `${ownRes.error}, so Packdeck cannot check whether removing ${grokHookName} from ~/.grok/disabled-hooks would change another hook`, code: "RUNTIME_ERROR" };
  }

  const plannedEdit = opts?.planned?.get(ownRes.realPath);
  if (plannedEdit && plannedEdit.mutations.length > 0 && hook.groupIndex !== undefined && hook.hookIndex !== undefined) {
    const rawEvent = hook.rawEvent ?? hook.event;
    const rawHiMatch = isToml ? /\.hooks\[(\d+)\]$/.exec(grokHookName) : null;
    const startHi = rawHiMatch ? Number(rawHiMatch[1]) : hook.hookIndex;
    let gi = hook.groupIndex;
    let hi = startHi;
    for (const mutation of plannedEdit.mutations) {
      if (mutation.event !== rawEvent) continue;
      if (mutation.groupChanged) {
        if (gi >= mutation.groupIndex) gi += 1;
      } else if (gi === mutation.groupIndex && hi >= mutation.hookIndex) {
        hi += 1;
      }
    }
    if (gi !== hook.groupIndex || hi !== startHi) {
      return { message: `${grokHookName} in ~/.grok/disabled-hooks would no longer match ${hookLabel} in ${hook.sourceFile} after this batch's edit; switch them separately or edit ~/.grok/disabled-hooks by hand`, code: "REFUSED" };
    }
  }

  let ownText: string | null;
  if (plannedEdit) {
    if (plannedEdit.after === null) {
      return { message: `${grokHookName} in ~/.grok/disabled-hooks no longer matches ${hookLabel} in ${hook.sourceFile}; rescan hooks and try again`, code: "CONFLICT" };
    }
    ownText = plannedEdit.after;
  } else {
    ownText = safeReadText(hook.sourceFile);
    if (ownText === null) {
      return { message: `${hook.sourceFile} could not be read, so Packdeck cannot check whether removing ${grokHookName} from ~/.grok/disabled-hooks would change another hook`, code: "RUNTIME_ERROR" };
    }
  }

  const stem = isJson ? prefix.slice("global/".length) : "";
  const slots = extractGrokReaderSlots(
    isJson ? { kind: "json", stem } : { kind: "toml", prefix: `${prefix}:` as "user:" | "requirements/user:" },
    ownText,
  );
  if (slots === null) {
    return { message: `${hook.sourceFile} could not be parsed, so Packdeck cannot check whether removing ${grokHookName} from ~/.grok/disabled-hooks would change another hook`, code: "RUNTIME_ERROR" };
  }
  const occupants = slots.filter((s) => s.grokName === grokHookName);
  if (occupants.length > 1) {
    return { message: `Disabled by ${grokHookName} in ~/.grok/disabled-hooks, which also matches another hook in ${hook.sourceFile}; edit ~/.grok/disabled-hooks by hand to avoid changing both`, code: "REFUSED" };
  }
  if (occupants.length === 0) {
    return { message: `${grokHookName} in ~/.grok/disabled-hooks no longer matches ${hookLabel} in ${hook.sourceFile}; rescan hooks and try again`, code: "CONFLICT" };
  }
  if (!sameGrokHookSlot(occupants[0], hook)) {
    return { message: `${grokHookName} in ~/.grok/disabled-hooks now matches ${occupants[0].label} in ${hook.sourceFile} instead of ${hookLabel}; rescan hooks and try again`, code: "CONFLICT" };
  }

  if (!isJson) return null;
  return grokNativeCollisionReason(homes, compatHooks, hook.sourceFile, stem, grokHookName, {
    planned: opts?.planned,
    ownRealPath: ownRes.realPath,
  });
}

function grokSlotOccurrenceKey(slot: GrokHookSlot): string {
  return JSON.stringify([
    slot.rawEvent,
    slot.groupIndex,
    slot.hookIndex,
    slot.validHookIndex,
    slot.matcher ?? null,
    slot.kind,
    slot.command ?? null,
    slot.url ?? null,
    Boolean(slot.prompt),
    slot.shell ?? null,
    slot.timeout ?? null,
    slot.failClosed ?? null,
    slot.explicitArgv ? (slot.argv ?? null) : null,
    slot.env ? canonicalJsonValue(slot.env) : null,
    slot.payloadDigest ?? null,
  ]);
}

function recordDisabledOccurrences(
  out: Set<string>,
  tableIndex: number,
  reader: GrokJsonReader | GrokTomlReader,
  text: string | null,
  disabledNames: ReadonlySet<string>,
): void {
  if (text === null || disabledNames.size === 0) return;
  if (![...disabledNames].some((name) => name.startsWith(reader.prefix))) return;
  const slots = extractGrokReaderSlots(reader, text);
  if (!slots) return;
  for (const slot of slots) {
    if (disabledNames.has(slot.grokName)) {
      out.add(`${tableIndex}\0${reader.realPath}\0${reader.prefix}\0${slot.grokName}\0${grokSlotOccurrenceKey(slot)}`);
    }
  }
}

// Captures the exact disabled hook occurrences present before Restore starts so directory cleanup distinguishes
// genuine reinstatement of an already-disabled occurrence from newly disabling a different or added command.
function capturePreflightOffOccurrences(
  states: GrokReaderStates | undefined,
  disabledNames: ReadonlySet<string>,
): Set<string> {
  const out = new Set<string>();
  if (!states || disabledNames.size === 0) return out;
  for (let k = 0; k < states.tables.length; k += 1) {
    const table = states.tables[k];
    for (const reader of table.json) {
      if (![...disabledNames].some((name) => name.startsWith(reader.prefix))) continue;
      recordDisabledOccurrences(out, k, reader, safeReadText(reader.realPath), disabledNames);
    }
    if (k === 0) {
      for (const reader of table.toml) {
        if (![...disabledNames].some((name) => name.startsWith(reader.prefix))) continue;
        recordDisabledOccurrences(out, 0, reader, safeReadText(reader.realPath), disabledNames);
      }
    }
  }
  return out;
}

// Creating missing parent directories during Restore (such as ~/.cursor) can make a previously-broken symlink
// reachable and change which prefix Grok uses for another existing file (such as ~/.claude/settings.json). Compare
// actual outgoing and incoming occurrences across every affected file, refusing before mkdir/write or keeping a
// directory on cleanup if any non-reinstated disabled occurrence would change.
function assertRestoreDoesNotRedirectOtherReaders(
  homes: Homes,
  compatHooks: GrokCompatHooks,
  disabledFile: string,
  beforeStates: GrokReaderStates,
  afterStates: GrokReaderStates,
  sourceFile: string,
  excludedPlaces: ReadonlySet<string>,
  opts?: {
    preflightOffOccurrences?: ReadonlySet<string>;
    preWriteTexts?: ReadonlyMap<string, string | null>;
    action?: "restoring" | "removing";
    run?: RestoreRun;
  },
): void {
  const action = opts?.action ?? "restoring";
  const preflightOffOccurrences = opts?.preflightOffOccurrences;
  const preWriteTexts = opts?.preWriteTexts;
  const createdRealPaths = new Set<string>();
  for (const place of excludedPlaces) {
    let res = afterStates.pathCache.get(place);
    if (!res) {
      res = resolveGrokPath(place, afterStates.overlay);
      afterStates.pathCache.set(place, res);
    }
    createdRealPaths.add(res.status === "ok" ? res.realPath : path.resolve(place));
  }
  let loadedDisabled: { names: Set<string>; unreadable?: string } | undefined;
  const getDisabled = () => (loadedDisabled ??= readGrokDisabledForRun(homes, opts?.run));

  const tableCount = Math.min(beforeStates.tables.length, afterStates.tables.length);
  for (let k = 0; k < tableCount; k += 1) {
    const beforeTable = beforeStates.tables[k];
    const afterTable = afterStates.tables[k];

    const beforeErrKeys = new Set(beforeTable.jsonErrors.map((e) => `${e.file}\0${e.prefixFilter}\0${e.message}`));
    for (const err of afterTable.jsonErrors) {
      if (beforeErrKeys.has(`${err.file}\0${err.prefixFilter}\0${err.message}`)) continue;
      const dis = getDisabled();
      if (dis.unreadable) {
        throw new PackdeckError(`${disabledFile} could not be read (${dis.unreadable}); nothing was written`);
      }
      if ([...dis.names].some((name) => name.startsWith(err.prefixFilter))) {
        throw new PackdeckError(`${err.message}, so Packdeck cannot check whether ${action} ${sourceFile} would change a disabled hook; nothing was written`);
      }
    }

    const beforeJsonByReal = new Map(beforeTable.json.map((r) => [r.realPath, r]));
    const afterJsonByReal = new Map(afterTable.json.map((r) => [r.realPath, r]));
    const allJsonReal = new Set([...beforeJsonByReal.keys(), ...afterJsonByReal.keys()]);
    for (const rp of allJsonReal) {
      if (createdRealPaths.has(rp)) continue;
      const beforeReader = beforeJsonByReal.get(rp) ?? null;
      const afterReader = afterJsonByReal.get(rp) ?? null;
      if (beforeReader?.prefix === afterReader?.prefix) continue;
      const dis = getDisabled();
      if (dis.unreadable) {
        throw new PackdeckError(`${disabledFile} could not be read (${dis.unreadable}); nothing was written`);
      }
      const prefixes = [beforeReader?.prefix, afterReader?.prefix].filter((p): p is string => Boolean(p));
      if (![...dis.names].some((name) => prefixes.some((p) => name.startsWith(p)))) continue;
      if (compatHooks.unreadable) {
        throw new PackdeckError(`${compatHooks.unreadable}, so Packdeck cannot tell whether ${action} ${sourceFile} would change which Grok Build reader applies to ${rp}; nothing was written`);
      }
      const text = safeReadText(rp);
      if (text === null) {
        throw new PackdeckError(`${rp} could not be read, so Packdeck cannot check whether ${action} ${sourceFile} would change a disabled hook in ${rp}; nothing was written`);
      }
      const beforeSlots = beforeReader ? extractGrokReaderSlots(beforeReader, text) : [];
      const afterSlots = afterReader ? extractGrokReaderSlots(afterReader, text) : [];
      if (beforeSlots === null || afterSlots === null) {
        throw new PackdeckError(`${rp} could not be parsed, so Packdeck cannot check whether ${action} ${sourceFile} would change a disabled hook in ${rp}; nothing was written`);
      }
      const beforeByPos = new Map(beforeSlots.map((s) => [`${s.rawEvent}\0${s.groupIndex}\0${s.hookIndex}`, s]));
      const afterByPos = new Map(afterSlots.map((s) => [`${s.rawEvent}\0${s.groupIndex}\0${s.hookIndex}`, s]));
      const allPos = new Set([...beforeByPos.keys(), ...afterByPos.keys()]);
      const unmasked: Array<{ grokName: string; label: string; pos: string; occKey: string }> = [];
      const newlyDisabled: Array<{ grokName: string; label: string; pos: string; occKey: string }> = [];
      for (const pos of allPos) {
        const b = beforeByPos.get(pos);
        const a = afterByPos.get(pos);
        const wasOff = b !== undefined && dis.names.has(b.grokName);
        const nowOff = a !== undefined && dis.names.has(a.grokName);
        if (wasOff === nowOff) continue;
        if (wasOff && b) unmasked.push({ grokName: b.grokName, label: b.label, pos, occKey: grokSlotOccurrenceKey(b) });
        else if (nowOff && a) {
          const slotKey = grokSlotOccurrenceKey(a);
          const occKey = `${k}\0${rp}\0${afterReader?.prefix ?? ""}\0${a.grokName}\0${slotKey}`;
          if (!preflightOffOccurrences?.has(occKey)) newlyDisabled.push({ grokName: a.grokName, label: a.label, pos, occKey: slotKey });
        }
      }
      if (unmasked.length > 0 || newlyDisabled.length > 0) {
        if (preWriteTexts && preWriteTexts.has(rp) && preWriteTexts.get(rp) !== text) {
          const prevText = preWriteTexts.get(rp) ?? null;
          const prevSlots = beforeReader ? extractGrokReaderSlots(beforeReader, prevText) : [];
          const prevKeys = new Set((prevSlots ?? []).map((s) => `${s.rawEvent}\0${s.groupIndex}\0${s.hookIndex}\0${grokSlotOccurrenceKey(s)}`));
          const changedAfterMkdir = [...unmasked, ...newlyDisabled].some(({ pos, occKey }) => !prevKeys.has(`${pos}\0${occKey}`));
          if (changedAfterMkdir) {
            throw new PackdeckError(`${rp} changed while Packdeck was staging ${sourceFile}, so Packdeck cannot confirm its Grok Build disabled hooks; nothing was written`, "CONFLICT");
          }
        }
        const affected = [...new Set([...unmasked, ...newlyDisabled].map(({ grokName }) => grokName))];
        const unmaskedLabels = [...new Set(unmasked.map(({ label }) => label))];
        const newlyLabels = [...new Set(newlyDisabled.map(({ label }) => label))];
        const shiftDetail =
          unmaskedLabels.length > 0 && newlyLabels.length > 0
            ? `shifting off ${unmaskedLabels.join(", ")} and onto ${newlyLabels.join(", ")}`
            : unmaskedLabels.length > 0
              ? `shifting off ${unmaskedLabels.join(", ")}`
              : `shifting onto ${newlyLabels.join(", ")}`;
        const pronoun = affected.length === 1 ? "it" : "them";
        const advice = action === "removing"
          ? (unmasked.length > 0
              ? `kept ${sourceFile} so the disabled hook stays off in Grok Build`
              : `kept ${sourceFile} so another hook does not go off in Grok Build`)
          : `leave ${pronoun} in ${disabledFile} and keep the hook stashed to keep the disabled hook off in Grok Build`;
        throw new PackdeckError(`${disabledFile} holds ${affected.length === 1 ? "entry" : "entries"} ${affected.join(", ")}, and ${action} ${sourceFile} would change ${rp} from ${beforeReader?.prefix ?? "unloaded"} to ${afterReader?.prefix ?? "unloaded"}, ${shiftDetail}; ${advice}`, "REFUSED");
      }
    }

    if (k === 0) {
      const beforeTomlErrKeys = new Set(beforeTable.tomlErrors.map((e) => `${e.file}\0${e.prefixFilter}\0${e.message}`));
      for (const err of afterTable.tomlErrors) {
        if (beforeTomlErrKeys.has(`${err.file}\0${err.prefixFilter}\0${err.message}`)) continue;
        const dis = getDisabled();
        if (dis.unreadable) {
          throw new PackdeckError(`${disabledFile} could not be read (${dis.unreadable}); nothing was written`);
        }
        if ([...dis.names].some((name) => name.startsWith(err.prefixFilter))) {
          throw new PackdeckError(`${err.message}, so Packdeck cannot check whether ${action} ${sourceFile} would change a disabled hook; nothing was written`);
        }
      }
      const beforeTomlByReal = new Map<string, Map<string, GrokTomlReader>>();
      const afterTomlByReal = new Map<string, Map<string, GrokTomlReader>>();
      for (const r of beforeTable.toml) {
        let m = beforeTomlByReal.get(r.realPath);
        if (!m) { m = new Map(); beforeTomlByReal.set(r.realPath, m); }
        m.set(r.prefix, r);
      }
      for (const r of afterTable.toml) {
        let m = afterTomlByReal.get(r.realPath);
        if (!m) { m = new Map(); afterTomlByReal.set(r.realPath, m); }
        m.set(r.prefix, r);
      }
      const allTomlReal = new Set([...beforeTomlByReal.keys(), ...afterTomlByReal.keys()]);
      for (const rp of allTomlReal) {
        if (createdRealPaths.has(rp)) continue;
        const bMap = beforeTomlByReal.get(rp) ?? new Map<string, GrokTomlReader>();
        const aMap = afterTomlByReal.get(rp) ?? new Map<string, GrokTomlReader>();
        const changedReaders: Array<{ reader: GrokTomlReader; added: boolean }> = [];
        for (const [p, r] of aMap) if (!bMap.has(p)) changedReaders.push({ reader: r, added: true });
        for (const [p, r] of bMap) if (!aMap.has(p)) changedReaders.push({ reader: r, added: false });
        if (changedReaders.length === 0) continue;
        const dis = getDisabled();
        if (dis.unreadable) {
          throw new PackdeckError(`${disabledFile} could not be read (${dis.unreadable}); nothing was written`);
        }
        const relevant = changedReaders.filter(({ reader }) => [...dis.names].some((name) => name.startsWith(reader.prefix)));
        if (relevant.length === 0) continue;
        const text = safeReadText(rp);
        if (text === null) {
          throw new PackdeckError(`${rp} could not be read, so Packdeck cannot check whether ${action} ${sourceFile} would change a disabled hook in ${rp}; nothing was written`);
        }
        for (const { reader, added } of relevant) {
          const slots = extractGrokReaderSlots(reader, text);
          if (slots === null) {
            throw new PackdeckError(`${rp} could not be parsed, so Packdeck cannot check whether ${action} ${sourceFile} would change a disabled hook in ${rp}; nothing was written`);
          }
          const hits = slots.filter((s) => {
            if (!dis.names.has(s.grokName)) return false;
            if (!added) return true;
            const occKey = `0\0${rp}\0${reader.prefix}\0${s.grokName}\0${grokSlotOccurrenceKey(s)}`;
            return !preflightOffOccurrences?.has(occKey);
          });
          if (hits.length > 0) {
            if (preWriteTexts && preWriteTexts.has(rp) && preWriteTexts.get(rp) !== text) {
              const prevSlots = extractGrokReaderSlots(reader, preWriteTexts.get(rp) ?? null);
              const prevKeys = new Set((prevSlots ?? []).map((s) => `${s.rawEvent}\0${s.groupIndex}\0${s.hookIndex}\0${grokSlotOccurrenceKey(s)}`));
              const changedAfterMkdir = hits.some((s) => !prevKeys.has(`${s.rawEvent}\0${s.groupIndex}\0${s.hookIndex}\0${grokSlotOccurrenceKey(s)}`));
              if (changedAfterMkdir) {
                throw new PackdeckError(`${rp} changed while Packdeck was staging ${sourceFile}, so Packdeck cannot confirm its Grok Build disabled hooks; nothing was written`, "CONFLICT");
              }
            }
            const affected = [...new Set(hits.map((s) => s.grokName))];
            const labels = [...new Set(hits.map((s) => s.label))];
            const pronoun = affected.length === 1 ? "it" : "them";
            const advice = action === "removing"
              ? (added
                  ? `kept ${sourceFile} so another hook does not go off in Grok Build`
                  : `kept ${sourceFile} so the disabled hook stays off in Grok Build`)
              : `leave ${pronoun} in ${disabledFile} and keep the hook stashed to keep the disabled hook off in Grok Build`;
            throw new PackdeckError(`${disabledFile} holds ${affected.length === 1 ? "entry" : "entries"} ${affected.join(", ")}, and ${action} ${sourceFile} would change ${reader.prefix} on ${rp} affecting ${labels.join(", ")}; ${advice}`, "REFUSED");
          }
        }
      }
    }
  }
}

function assertRemovingDirDoesNotChangeDisabledHooks(grokGuard: GrokGuardSnapshot, dir: string): void {
  const compatNow = readGrokCompatHooksState(grokGuard.homes);
  const beforeStates = discoverGrokReaderStates(grokGuard.homes, compatNow);
  const afterStates = discoverGrokReaderStates(grokGuard.homes, compatNow, undefined, buildRemovedDirOverlay(dir));
  assertRestoreDoesNotRedirectOtherReaders(grokGuard.homes, compatNow, grokGuard.disabledFile, beforeStates, afterStates, dir, new Set(), {
    preflightOffOccurrences: grokGuard.preflightOffOccurrences,
    action: "removing",
  });
}

function assertGrokReaderCertainty(
  resolved: GrokGuardResolution,
  disabledState: { names: Set<string>; unreadable?: string },
  disabledFile: string,
  sourceFile: string,
  trackedLines: readonly string[],
): void {
  if (resolved.readerErrors.length === 0 && !resolved.configError) return;
  if (disabledState.unreadable) {
    throw new PackdeckError(`${disabledFile} could not be read (${disabledState.unreadable}); nothing was written`);
  }
  const hasStandingTracked = trackedLines.some((line) => disabledState.names.has(line));
  for (const err of resolved.readerErrors) {
    const matchesDisabled = [...disabledState.names].some((name) => name.startsWith(err.prefixFilter));
    if (matchesDisabled || hasStandingTracked) {
      throw new PackdeckError(`${err.message}, so Packdeck cannot check whether editing ${sourceFile} would shift a disabled hook; nothing was written`);
    }
  }
  if (resolved.configError) {
    const hasCandidateLine = [...disabledState.names].some((name) => resolved.candidatePrefixes.some((p) => name.startsWith(p)));
    if (hasCandidateLine || hasStandingTracked) {
      throw new PackdeckError(`${resolved.configError}, so Packdeck cannot tell which Grok Build reader applies to ${sourceFile}; nothing was written`);
    }
  }
}

// Captures the effective Grok reader, compat settings, and relevant ~/.grok/disabled-hooks entries once before
// editing so preflight and write-time confirmation compare against the same state.
function captureGrokGuardSnapshot(
  homes: Homes | undefined,
  sourceFile: string,
  trackedLines: readonly string[] = [],
  createdPlacesOrPlan?: ReadonlySet<string> | GrokBatchPlan,
  run?: RestoreRun,
): GrokGuardSnapshot | undefined {
  if (!homes) return undefined;
  const isPlan = createdPlacesOrPlan !== undefined && "plannedStates" in createdPlacesOrPlan;
  const compatHooks = isPlan ? createdPlacesOrPlan.compatHooks : readGrokCompatHooksState(homes, run);
  const createdPlaces = isPlan ? createdPlacesOrPlan.createdPlaces : createdPlacesOrPlan;
  const disabledFile = path.join(homes.grok, "disabled-hooks");
  let beforeStates: GrokReaderStates | undefined = isPlan ? createdPlacesOrPlan.beforeStates : undefined;
  let plannedStates: GrokReaderStates | undefined = isPlan ? createdPlacesOrPlan.plannedStates : undefined;
  if (!isPlan && createdPlaces && createdPlaces.size > 0) {
    beforeStates = discoverGrokReaderStates(homes, compatHooks);
    plannedStates = discoverGrokReaderStates(homes, compatHooks, createdPlaces);
    assertRestoreDoesNotRedirectOtherReaders(homes, compatHooks, disabledFile, beforeStates, plannedStates, sourceFile, createdPlaces, run ? { run } : undefined);
  }
  const resolved = lookupGrokGuardTarget(homes, sourceFile, compatHooks, createdPlaces, plannedStates);
  const uniqueTracked = [...new Set(trackedLines)].sort();
  if (!resolved.target && resolved.readerErrors.length === 0 && !resolved.configError) {
    const disabledNames = isPlan
      ? new Set(createdPlacesOrPlan.disabledNames)
      : createdPlaces && createdPlaces.size > 0
        ? readGrokDisabledForRun(homes, run).names
        : new Set<string>();
    const preflightOffOccurrences = isPlan
      ? createdPlacesOrPlan.preflightOffOccurrences
      : createdPlaces && createdPlaces.size > 0
        ? capturePreflightOffOccurrences(beforeStates, disabledNames)
        : undefined;
    return { homes, sourceFile, compatHooks, createdPlaces, beforeStates, preflightOffOccurrences, target: null, trackedLines: uniqueTracked, disabledFile, disabledNames, disabledLines: [] };
  }
  const disabledState = readGrokDisabledForRun(homes, run);
  assertGrokReaderCertainty(resolved, disabledState, disabledFile, sourceFile, uniqueTracked);
  const preflightOffOccurrences = isPlan
    ? createdPlacesOrPlan.preflightOffOccurrences
    : createdPlaces && createdPlaces.size > 0
      ? capturePreflightOffOccurrences(beforeStates, disabledState.names)
      : undefined;
  if (!resolved.target) {
    return { homes, sourceFile, compatHooks, createdPlaces, beforeStates, preflightOffOccurrences, target: null, trackedLines: uniqueTracked, disabledFile, disabledNames: disabledState.names, disabledLines: [] };
  }
  if (disabledState.unreadable) {
    throw new PackdeckError(`${disabledFile} could not be read (${disabledState.unreadable}), so Packdeck cannot check whether editing ${sourceFile} would shift a disabled hook`);
  }
  const prefixes = grokTargetPrefixes(resolved.target);
  const trackedSet = new Set(uniqueTracked);
  const disabledLines = [...disabledState.names]
    .filter((name) => prefixes.some((p) => name.startsWith(p)) || trackedSet.has(name))
    .sort();
  return { homes, sourceFile, compatHooks, createdPlaces, beforeStates, preflightOffOccurrences, target: resolved.target, trackedLines: uniqueTracked, disabledFile, disabledNames: disabledState.names, disabledLines };
}

// A reader prefix rename (e.g., global/hooks: <-> global/link-cursor:) is harmless only when ~/.grok/disabled-hooks
// is readable, neither target has unresolved reader/config errors, and the exact set of disabled hook occurrences
// in afterText is identical under both the intermediate and final readers (with standing saved lines still blocking
// non-JSON transitions).
function isReaderMismatchHarmless(
  guard: GrokGuardSnapshot,
  resolved: GrokGuardResolution,
  disabledState: { names: Set<string>; unreadable?: string },
  afterText: string | null,
): boolean {
  if (disabledState.unreadable || resolved.readerErrors.length > 0 || resolved.configError) return false;
  const bothJson = guard.target?.kind === "json" && resolved.target?.kind === "json";
  if (!bothJson && guard.trackedLines.some((line) => disabledState.names.has(line))) return false;
  if (afterText === null) return false;
  const offPositions = (target: GrokGuardTarget | null): Set<string> | null => {
    if (!target) return new Set();
    const readers = target.kind === "json" ? [target.reader] : target.readers;
    const off = new Set<string>();
    for (const reader of readers) {
      const slots = extractGrokReaderSlots(reader, afterText);
      if (slots === null) return null;
      for (const slot of slots) {
        if (disabledState.names.has(slot.grokName)) {
          off.add(`${slot.rawEvent}\0${slot.groupIndex}\0${slot.hookIndex}`);
        }
      }
    }
    if (target.kind === "toml" && off.size > 0) return null;
    return off;
  };
  const plannedOff = offPositions(guard.target);
  const currentOff = offPositions(resolved.target);
  if (!plannedOff || !currentOff || plannedOff.size !== currentOff.size) return false;
  for (const pos of plannedOff) {
    if (!currentOff.has(pos)) return false;
  }
  return true;
}

function confirmGrokGuardUnchanged(
  snapshot: GrokGuardSnapshot,
  preMkdirStates?: GrokReaderStates,
  preWriteTexts?: ReadonlyMap<string, string | null>,
): void {
  const compatNow = readGrokCompatHooksState(snapshot.homes);
  const compatDiffers = (expected: GrokCompatHooks) =>
    compatNow.claude !== expected.claude ||
    compatNow.cursor !== expected.cursor ||
    compatNow.unreadable !== expected.unreadable;
  const createdPlaces = snapshot.createdPlaces;
  const excludedPlaces = snapshot.excludedPlaces ?? createdPlaces;
  const checks = snapshot.batchChecks ?? [{ guard: snapshot, expectedTarget: snapshot.target }];
  let plannedStatesNow: GrokReaderStates | undefined;
  if ((createdPlaces && createdPlaces.size > 0) || (excludedPlaces && excludedPlaces.size > 0)) {
    if (compatDiffers(snapshot.compatHooks)) {
      throw new PackdeckError(`config.toml changed while Packdeck was reading it; nothing was written`, "CONFLICT");
    }
    plannedStatesNow = discoverGrokReaderStates(snapshot.homes, compatNow, createdPlaces);
    const beforeStates = snapshot.beforeStates ?? discoverGrokReaderStates(snapshot.homes, compatNow);
    const excluded = excludedPlaces ?? createdPlaces!;
    assertRestoreDoesNotRedirectOtherReaders(
      snapshot.homes,
      compatNow,
      snapshot.disabledFile,
      beforeStates,
      plannedStatesNow,
      snapshot.sourceFile,
      excluded,
      preWriteTexts ? { preWriteTexts } : undefined,
    );
    if (preMkdirStates && preMkdirStates !== beforeStates) {
      assertRestoreDoesNotRedirectOtherReaders(
        snapshot.homes,
        compatNow,
        snapshot.disabledFile,
        preMkdirStates,
        plannedStatesNow,
        snapshot.sourceFile,
        createdPlaces ?? excluded,
        preWriteTexts ? { preWriteTexts } : undefined,
      );
    }
  } else if (checks.length > 1) {
    plannedStatesNow = discoverGrokReaderStates(snapshot.homes, compatNow);
  }
  let disabledStateNow: { names: Set<string>; unreadable?: string } | undefined;
  const getDisabledNow = () => (disabledStateNow ??= readGrokDisabledHooksState(snapshot.homes.grok, snapshot.homes.userHome));
  for (const { guard, expectedTarget, previousTarget } of checks) {
    const resolvedNow = lookupGrokGuardTarget(guard.homes, guard.sourceFile, compatNow, createdPlaces, plannedStatesNow);
    if (resolvedNow.readerErrors.length > 0 || resolvedNow.configError) {
      assertGrokReaderCertainty(resolvedNow, getDisabledNow(), guard.disabledFile, guard.sourceFile, guard.trackedLines);
    }
    if (grokTargetKey(resolvedNow.target) !== grokTargetKey(expectedTarget)) {
      if (compatDiffers(guard.compatHooks)) {
        throw new PackdeckError(`config.toml changed while Packdeck was reading it; nothing was written`, "CONFLICT");
      }
      throw new PackdeckError(`${path.basename(guard.sourceFile)} readers changed while Packdeck was reading it; nothing was written`, "CONFLICT");
    }
    const outgoingTarget = preMkdirStates
      ? lookupGrokGuardTarget(guard.homes, guard.sourceFile, compatNow, undefined, preMkdirStates).target
      : null;
    const prefixes = [
      ...new Set([
        ...grokTargetPrefixes(guard.target),
        ...grokTargetPrefixes(expectedTarget),
        ...grokTargetPrefixes(previousTarget ?? null),
        ...grokTargetPrefixes(outgoingTarget),
      ]),
    ];
    if (prefixes.length === 0) continue;
    const dis = getDisabledNow();
    if (dis.unreadable) {
      throw new PackdeckError(`${guard.disabledFile} could not be read (${dis.unreadable}); nothing was written`);
    }
    const trackedSet = new Set(guard.trackedLines);
    const linesAtPreflight = [...guard.disabledNames]
      .filter((name) => prefixes.some((p) => name.startsWith(p)) || trackedSet.has(name))
      .sort();
    const linesNow = [...dis.names]
      .filter((name) => prefixes.some((p) => name.startsWith(p)) || trackedSet.has(name))
      .sort();
    if (linesNow.length !== linesAtPreflight.length || linesNow.some((line, index) => line !== linesAtPreflight[index])) {
      throw new PackdeckError(`${path.basename(guard.disabledFile)} changed while Packdeck was reading it; nothing was written`, "CONFLICT");
    }
  }
}

// Editing a file whose effective Grok Build reader is ~/.grok/hooks/<stem>.json, ~/.grok/config.toml,
// ~/.grok/requirements.toml, or ~/.claude / ~/.cursor shifts positional handler indices after the edit. Refuse before
// writing if an existing entry in ~/.grok/disabled-hooks would change which hooks are off in Grok Build or keep a
// newly restored hook disabled; when switching off a hook already covered by one or more lines with no shifted
// neighbors, return every covering line so restoring it later refuses if any standing line would leave an occurrence
// uncovered under its effective reader.
function assertGrokDisabledHooksUnshifted(
  snapshot: GrokGuardSnapshot | undefined,
  beforeText: string | null,
  afterText: string | null,
  enabled: boolean,
  mutation: HookPositionMutation,
  savedDisabledLines: readonly string[] = [],
): { grokDisabledLines?: string[] } {
  if (!snapshot || !snapshot.target) return {};
  const { target, sourceFile, disabledFile, disabledNames } = snapshot;
  const prefixes = grokTargetPrefixes(target);
  const hasPrefixLines = snapshot.disabledLines.some((line) => prefixes.some((p) => line.startsWith(p)));
  const standingSaved = savedDisabledLines.filter((line) => disabledNames.has(line));
  if (!hasPrefixLines && !(enabled && standingSaved.length > 0)) return {};

  const readers: Array<{ kind: "json"; stem: string; prefix: string } | { kind: "toml"; prefix: "user:" | "requirements/user:" }> =
    target.kind === "json" ? [target.reader] : target.readers;

  const editedBeforeLines: string[] = [];
  const unmasked: Array<{ grokName: string; label: string }> = [];
  const newlyDisabledNeighbors: Array<{ grokName: string; label: string }> = [];
  const restoredByPrefix = new Map<string, string>();

  for (const reader of readers) {
    const readerHasLines = snapshot.disabledLines.some((line) => line.startsWith(reader.prefix));
    const beforeSlots = readerHasLines ? (extractGrokReaderSlots(reader, beforeText) ?? []) : [];
    const afterSlots = readerHasLines || (enabled && standingSaved.length > 0) ? (extractGrokReaderSlots(reader, afterText) ?? []) : [];
    const afterByPos = new Map(afterSlots.map((slot) => [`${slot.rawEvent}\0${slot.groupIndex}\0${slot.hookIndex}`, slot]));

    for (const slot of beforeSlots) {
      if (!enabled && !mutation.flatEntry && slot.rawEvent === mutation.event && slot.groupIndex === mutation.groupIndex && slot.hookIndex === mutation.hookIndex) {
        if (disabledNames.has(slot.grokName) && !editedBeforeLines.includes(slot.grokName)) editedBeforeLines.push(slot.grokName);
        continue;
      }
      let afterGi = slot.groupIndex;
      let afterHi = slot.hookIndex;
      if (slot.rawEvent === mutation.event) {
        if (enabled) {
          if (mutation.groupChanged) {
            if (slot.groupIndex >= mutation.groupIndex) afterGi = slot.groupIndex + 1;
          } else if (slot.groupIndex === mutation.groupIndex && slot.hookIndex >= mutation.hookIndex) {
            afterHi = slot.hookIndex + 1;
          }
        } else if (mutation.groupChanged) {
          if (slot.groupIndex > mutation.groupIndex) afterGi = slot.groupIndex - 1;
        } else if (slot.groupIndex === mutation.groupIndex && slot.hookIndex > mutation.hookIndex) {
          afterHi = slot.hookIndex - 1;
        }
      }
      const afterSlot = afterByPos.get(`${slot.rawEvent}\0${afterGi}\0${afterHi}`);
      const wasOff = disabledNames.has(slot.grokName);
      const nowOff = afterSlot !== undefined && disabledNames.has(afterSlot.grokName);
      if (wasOff === nowOff) continue;
      if (wasOff) unmasked.push({ grokName: slot.grokName, label: slot.label });
      else if (afterSlot) newlyDisabledNeighbors.push({ grokName: afterSlot.grokName, label: slot.label });
    }

    if (enabled && !mutation.flatEntry) {
      const restoredName = afterByPos.get(`${mutation.event}\0${mutation.groupIndex}\0${mutation.hookIndex}`)?.grokName;
      if (restoredName) restoredByPrefix.set(reader.prefix, restoredName);
    }
  }

  if (unmasked.length > 0 || newlyDisabledNeighbors.length > 0) {
    const affected = [...new Set([...unmasked, ...newlyDisabledNeighbors].map(({ grokName }) => grokName))];
    const unmaskedLabels = [...new Set(unmasked.map(({ label }) => label))];
    const neighborLabels = [...new Set(newlyDisabledNeighbors.map(({ label }) => label))];
    const shiftDetail =
      unmaskedLabels.length > 0 && neighborLabels.length > 0
        ? `shift off ${unmaskedLabels.join(", ")} and onto ${neighborLabels.join(", ")}`
        : unmaskedLabels.length > 0
          ? `shift off ${unmaskedLabels.join(", ")}`
          : `shift onto ${neighborLabels.join(", ")}`;
    const pronoun = affected.length === 1 ? "it" : "them";
    throw new PackdeckError(`${disabledFile} holds positional ${affected.length === 1 ? "entry" : "entries"} ${affected.join(", ")}, which editing ${sourceFile} would ${shiftDetail}; leave ${pronoun} in ${disabledFile} to keep the disabled hook off in Grok Build, or remove ${pronoun} first only if you want any hook covered by ${pronoun} enabled in Grok Build`, "REFUSED");
  }

  if (enabled && !mutation.flatEntry) {
    const coveredPrefixes = new Set<string>();
    for (const savedLine of standingSaved) {
      const colon = savedLine.lastIndexOf(":");
      const savedPrefix = colon >= 0 ? savedLine.slice(0, colon + 1) : "";
      if (restoredByPrefix.has(savedPrefix)) {
        const restoredName = restoredByPrefix.get(savedPrefix)!;
        if (!disabledNames.has(restoredName)) {
          throw new PackdeckError(`${disabledFile} still holds ${savedLine}, which kept this hook off in Grok Build, but restoring it to ${sourceFile} would place it at ${restoredName} where Grok Build would run it; leave it stashed and keep ${savedLine} in ${disabledFile} to keep it off in Grok Build, or remove ${savedLine} first only if you want any hook covered by it enabled in Grok Build`, "REFUSED");
        }
        coveredPrefixes.add(savedPrefix);
      } else {
        const uncovered = [...restoredByPrefix.values()].find((name) => !disabledNames.has(name));
        if (restoredByPrefix.size === 0 || uncovered) {
          throw new PackdeckError(`${disabledFile} still holds ${savedLine}, which kept this hook off in Grok Build, but restoring it to ${sourceFile} would place it at ${uncovered ?? "another position"} where Grok Build would run it; leave it stashed and keep ${savedLine} in ${disabledFile} to keep it off in Grok Build, or remove ${savedLine} first only if you want any hook covered by it enabled in Grok Build`, "REFUSED");
        }
        for (const prefix of restoredByPrefix.keys()) coveredPrefixes.add(prefix);
      }
    }
    const unexpectedOff = [...restoredByPrefix.entries()]
      .filter(([prefix, name]) => !coveredPrefixes.has(prefix) && disabledNames.has(name))
      .map(([, name]) => name);
    if (unexpectedOff.length > 0) {
      const pronoun = unexpectedOff.length === 1 ? "it" : "them";
      throw new PackdeckError(`${disabledFile} holds ${unexpectedOff.join(", ")}, which would keep the restored hook disabled in ${sourceFile}; leave ${unexpectedOff.join(", ")} in ${disabledFile} to keep anything sharing that line off in Grok Build, or remove ${pronoun} first only if you want any hook covered by ${pronoun} enabled in Grok Build`, "REFUSED");
    }
  }

  return editedBeforeLines.length > 0 ? { grokDisabledLines: editedBeforeLines } : {};
}

function stashInlineHookWithUndo(
  home: string,
  hook: HookRecord,
  allowRoots: string[],
  beforeWrite?: (file: string) => void,
  homes?: Homes,
): { entry: StashedHookEntry; undo: HookUndo } {
  const place = settingsPlace(hook.sourceFile, allowRoots);
  if (!fs.existsSync(place)) {
    throw new PackdeckError(`${hook.sourceFile} no longer exists; rescan hooks and try again`, "CONFLICT");
  }
  const beforeText = fs.readFileSync(place, "utf8");
  const existingStash = readStashedHooksStrict(home);
  const grokGuard = captureGrokGuardSnapshot(homes, hook.sourceFile);
  const { text, entry, mutation } = takeHookOut(hook, place, beforeText);
  attachExpectedOccurrenceCount(entry, beforeText, existingStash);
  const { grokDisabledLines } = assertGrokDisabledHooksUnshifted(grokGuard, beforeText, text, false, mutation);
  if (grokDisabledLines && grokDisabledLines.length > 0) {
    entry.grokDisabledLine = grokDisabledLines[0];
    if (grokDisabledLines.length > 1) entry.grokDisabledLines = grokDisabledLines;
  }
  const undo = writeStashSwitch(
    home,
    {
      sourceFile: hook.sourceFile,
      place,
      text: [beforeText, text],
      entries: [entry],
      enabled: false,
      grokGuard,
      steps: [{ entryId: entry.id, before: beforeText, after: text, mutation, savedDisabledLines: savedGrokDisabledLines(entry) }],
    },
    allowRoots,
    beforeWrite,
  );
  return { entry, undo };
}

export function stashInlineHook(
  home: string,
  hook: HookRecord,
  allowRoots: string[],
  beforeWrite?: (file: string) => void,
  homes?: Homes,
): StashedHookEntry {
  return stashInlineHookWithUndo(home, hook, allowRoots, beforeWrite, homes).entry;
}

function unstashInlineHookWithUndo(
  home: string,
  id: string,
  allowRoots: string[],
  beforeWrite?: (file: string) => void,
  homes?: Homes,
  run?: RestoreRun,
): { entry: StashedHookEntry; undo: HookUndo } {
  const allStashed = readStashedHooksStrict(home);
  const entry = allStashed.find((item) => item.id === id);
  if (!entry) throw new PackdeckError(`no stashed hook found for ${id}`, "NOT_FOUND");

  refuseLeftOut(entry.sourceFile);
  const place = settingsPlace(entry.sourceFile, allowRoots);
  const existed = run?.exists(place) ?? fs.existsSync(place);
  const currentText = existed ? run?.held(place) ?? fs.readFileSync(place, "utf8") : null;
  const createdPlaces = currentText === null ? new Set([place]) : undefined;
  const savedLines = savedGrokDisabledLines(entry);
  const grokGuard = captureGrokGuardSnapshot(homes, entry.sourceFile, savedLines, createdPlaces, run);
  const { text: nextText, mutation } = putHookBack(entry, currentText, allStashed);
  assertGrokDisabledHooksUnshifted(grokGuard, currentText, nextText, true, mutation, savedLines);
  if (run?.dry) {
    run.leftOut(place, nextText);
    return { entry, undo: () => {} };
  }
  const undo = writeStashSwitch(
    home,
    {
      sourceFile: entry.sourceFile,
      place,
      text: [currentText, nextText],
      entries: [entry],
      enabled: true,
      grokGuard,
      steps: [{ entryId: entry.id, before: currentText, after: nextText, mutation, savedDisabledLines: savedLines }],
    },
    allowRoots,
    beforeWrite,
  );
  return { entry, undo };
}

export function unstashInlineHook(
  home: string,
  id: string,
  allowRoots: string[],
  beforeWrite?: (file: string) => void,
  homes?: Homes,
  run?: RestoreRun,
): StashedHookEntry {
  return unstashInlineHookWithUndo(home, id, allowRoots, beforeWrite, homes, run).entry;
}

export function restoreAllStashedHooks(
  home: string,
  homes: Homes,
  allowRoots: string[],
  beforeWrite?: (file: string) => void,
  run?: RestoreRun,
): { restored: number; effects: string[]; notices: string[] } {
  const scopedAgent = run?.scope.kind === "agent" ? run.scope.agent : null;
  let entries: StashedHookEntry[];
  try {
    const stashed = readStashedHooksStrict(home);
    const readBy = scopedAgent !== null && stashed.length ? hookReaders(homes, home) : [];
    entries = stashed.filter((entry) => scopedAgent === null || exclusiveOwner(entry, hookReadersAt(readBy, entry.sourceFile)) === scopedAgent);
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    run?.note("kept", "stashed hooks", path.join(home, STASH_FILE), msg);
    return { restored: 0, effects: [], notices: [`Packdeck could not restore stashed hooks: ${msg}`] };
  }
  if (entries.length === 0) return { restored: 0, effects: [], notices: [] };
  let restored = 0;
  const changedFiles: string[] = [];
  const notices: string[] = [];
  const touchedHarnesses = new Set<HarnessId>();
  // Restore LIFO so sequential stashes on the same file hit the exact byte-for-byte fast path.
  for (const entry of [...entries].reverse()) {
    const name = `hook ${entry.hookSnapshot.name}`;
    try {
      unstashInlineHook(home, entry.id, allowRoots, beforeWrite, homes, run);
      run?.note("returned", name, entry.sourceFile);
      run?.dropRecord(entry.sourceFile);
      restored += 1;
      changedFiles.push(entry.sourceFile);
      for (const h of entry.harnesses?.length ? entry.harnesses : [entry.harness]) {
        touchedHarnesses.add(h);
      }
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      notices.push(`Packdeck could not restore stashed hook ${entry.hookSnapshot.name} in ${entry.sourceFile}: ${msg}`);
      run?.note("kept", name, entry.sourceFile, msg);
    }
  }
  const effects = [
    ...new Set([
      ...settingsReloads(homes, changedFiles),
      ...[...touchedHarnesses].map(harnessReloadLine).filter((line): line is string => line !== null),
    ]),
  ];
  return { restored, effects, notices };
}

function unknownPolicy(): HarnessEntityState {
  return markHookState({ harness: "grok", status: "read-only", canToggle: false, mode: "read-only", detail: "Packdeck could not read the hook policy." }, "RUNTIME_ERROR");
}

function scanStandardJsonHookFile(
  filePath: string,
  opts: {
    rootId: string;
    packId: string;
    harnesses: HarnessId[];
    mayReadGrok?: ClosedFolder;
    storage: "inline-json" | "standalone-file";
    grokStem?: string;
    grokDisabledState?: { names: Set<string>; unreadable?: string };
    grokDisabledFile?: string;
    grokCompatHooks?: GrokCompatHooks;
    getGrokReaderStates?: () => GrokReaderStates;
    homes?: Homes;
    state: StateFile;
    stateError?: string;
    allowManagedOnly?: boolean | null;
    relativeBase: string;
    seenIds: Map<string, number>;
    reservedIds?: ReadonlySet<string>;
    records: HookRecord[] | FoundCommands;
    parsed?: NonNullable<ReturnType<typeof parseJsonOrJsonc>>;
  },
): void {
  noteReaders(opts.records, filePath, opts.harnesses, false, opts.mayReadGrok);
  const settings = opts.rootId === "claude" && opts.storage === "inline-json";
  const text = opts.parsed ? null : safeReadText(filePath, settings);
  const parsed = opts.parsed ?? (text ? parseJsonOrJsonc(text) : null);
  if (settings && !parsed && text?.trim()) unreadSetting(filePath, new SyntaxError());
  if (!parsed || !isRecord(parsed.value)) return;
  const doc = parsed.value;
  if (!isRecord(doc.hooks)) return;

  const baseDir = path.dirname(filePath);
  const fileName = path.basename(filePath);
  const relPath = path.relative(opts.relativeBase, filePath).split(path.sep).join("/") || fileName;
  const grokNames = opts.grokStem ? grokJsonHookNames(doc.hooks, opts.grokStem) : null;
  // SubagentStop and SubagentEnd in the same file number apart yet share subagent_stop[i].hooks[j].
  const grokNameCounts = new Map<string, number>();
  if (grokNames) {
    for (const name of grokNames.values()) grokNameCounts.set(name, (grokNameCounts.get(name) ?? 0) + 1);
  }

  // Keep JSON hook files consistently on inline-json/stash so toggling one hook never collides across files
  // or drifts by position, while still recognizing hooks already disabled in ~/.grok/disabled-hooks.
  const effectiveStorage = "inline-json" as const;
  const effectiveMode: EntityToggleMode = parsed.hasComments ? "read-only" : "stash";

  for (const [rawEvent, groups] of Object.entries(doc.hooks)) {
    if (!Array.isArray(groups)) continue;
    const normEvent = displayHookEvent(rawEvent);
    for (let groupIndex = 0; groupIndex < groups.length; groupIndex += 1) {
      const group = groups[groupIndex];
      if (!isRecord(group)) continue;
      const matcher = typeof group.matcher === "string" ? group.matcher : "";
      const innerList: Array<{ rec: Record<string, unknown>; hookIndex: number; flatEntry: boolean }> = Array.isArray(group.hooks)
        ? group.hooks
            .map((rec, hookIndex) => (isRecord(rec) ? { rec, hookIndex, flatEntry: false } : null))
            .filter((item): item is { rec: Record<string, unknown>; hookIndex: number; flatEntry: boolean } => item !== null)
        : [{ rec: group, hookIndex: 0, flatEntry: true }];

      for (const { rec, hookIndex, flatEntry } of innerList) {
        const details = extractHookDetails(rec, { copilot: opts.rootId === "copilot" });
        if (!details) continue;
        if (!Array.isArray(opts.records)) {
          opts.records.inSettings.push({ ...details, sourceFile: filePath });
          continue;
        }
        // Apply Claude Code's field sets only to Claude Code configs; `once` is ignored in settings files.
        const unsupportedConditions = opts.rootId === "claude"
          ? [...collectGroupHookConditions(group, flatEntry), ...collectHandlerHookConditions(rec, flatEntry, false)]
          : [];
        const identity = buildHookIdentity(rawEvent, matcher, details.kind, details.command, details.url, baseDir, details.explicitArgv ? details.argv : undefined);
        const grokHookName = !flatEntry && grokNames ? grokNames.get(`${rawEvent}\0${groupIndex}\0${hookIndex}`) : undefined;
        const id = makeStableInlineId(opts.rootId, relPath, rawEvent, identity.idHash.slice(0, 8), opts.seenIds, opts.reservedIds);
        const name = `${normEvent}:${matcher || "*"}:${(details.command ?? details.url ?? "").trim()}`;
        const states: HarnessEntityState[] = opts.harnesses.map((harness) => {
          if (harness === "grok" && opts.grokStem) {
            if (opts.allowManagedOnly === null) return unknownPolicy();
            if (opts.allowManagedOnly) {
              return {
                harness,
                status: "off-external",
                detail: "Suppressed by allow_managed_hooks_only",
                canToggle: false,
                mode: "read-only",
              };
            }
            if (opts.grokDisabledState?.unreadable) {
              return markHookState({
                harness,
                status: "read-only",
                detail: `${opts.grokDisabledFile} could not be read (${opts.grokDisabledState.unreadable}), so Packdeck cannot tell which hooks are off`,
                canToggle: false,
                mode: "read-only",
              }, "RUNTIME_ERROR");
            }
            const disabledByExact = Boolean(grokHookName && opts.grokDisabledState?.names.has(grokHookName));
            if (disabledByExact && grokHookName) {
              if (opts.stateError) {
                return markHookState({
                  harness,
                  status: "read-only",
                  knownOff: true,
                  detail: `Disabled by ${grokHookName} in ~/.grok/disabled-hooks; Packdeck cannot tell whether it switched this hook off: ${opts.stateError}`,
                  canToggle: false,
                  mode: "read-only",
                }, "RUNTIME_ERROR");
              }
              const byPackdeck = opts.grokDisabledFile
                ? journalHasPointer(opts.state, opts.grokDisabledFile, `line:${encodeURIComponent(grokHookName)}`, "present")
                : false;
              const status: EntityStateStatus = byPackdeck ? "off-packdeck" : "off-external";
              const sharedInFile = (grokNameCounts.get(grokHookName) ?? 0) > 1;
              const collision = opts.homes && opts.grokCompatHooks
                ? grokNativeCollisionReason(opts.homes, opts.grokCompatHooks, filePath, opts.grokStem, grokHookName, {
                    readerStates: opts.getGrokReaderStates?.(),
                  })
                : null;
              if (sharedInFile || collision) {
                return markHookState({
                  harness,
                  status,
                  detail: sharedInFile
                    ? `Disabled by ${grokHookName} in ~/.grok/disabled-hooks, which also matches another hook in ${filePath}; edit ~/.grok/disabled-hooks by hand to avoid changing both`
                    : collision!.message,
                  canToggle: false,
                  mode: "read-only",
                }, sharedInFile ? "REFUSED" : collision!.code);
              }
              return {
                harness,
                status,
                canToggle: true,
                mode: "disabled-hooks",
              };
            }
          }
          if (parsed.hasComments) {
            return {
              harness,
              status: "on",
              detail: "JSONC file contains comments that Packdeck will not overwrite; edit manually",
              canToggle: false,
              mode: "read-only",
            };
          }
          return {
            harness,
            status: "on",
            canToggle: true,
            mode: effectiveMode,
          };
        });
        opts.records.push({
          id,
          name,
          ...details,
          storage: effectiveStorage,
          sourceKind: "installed",
          rootId: opts.rootId,
          packId: opts.packId,
          event: normEvent,
          rawEvent,
          matcher,
          ...(!details.argv && identity.argv ? { argv: identity.argv } : {}),
          ...(details.url !== undefined ? { host: parseHost(details.url) } : {}),
          ...(grokHookName ? { grokHookName } : {}),
          groupIndex,
          hookIndex,
          ...(flatEntry ? { flatEntry: true } : {}),
          sourceFile: filePath,
          relativePath: relPath,
          harnesses: opts.harnesses,
          states,
          ...(unsupportedConditions.length > 0 ? { unsupportedConditions } : {}),
          sha256: identity.sha256,
          duplicateStatus: { status: "unique" },
        });
      }
    }
  }
}

// An installed plugin uses the same event groups as settings. Loadout needs the actual handlers, not the
// group names or the list of parts that an older version recorded when it generated the plugin.
export function* antigravityGroupHooks(groupVal: Record<string, unknown>) {
  for (const [rawEvent, eventVal] of Object.entries(groupVal)) {
    if (rawEvent === "enabled" || !Array.isArray(eventVal)) continue;
    const normEvent = displayHookEvent(rawEvent);
    for (let groupIndex = 0; groupIndex < eventVal.length; groupIndex += 1) {
      const item = eventVal[groupIndex];
      if (!isRecord(item)) continue;
      const matcher = typeof item.matcher === "string" ? item.matcher : "";
      const innerList: Array<{ rec: Record<string, unknown>; hookIndex: number; flatEntry: boolean }> = Array.isArray(item.hooks)
        ? item.hooks
            .map((rec, hookIndex) => (isRecord(rec) ? { rec, hookIndex, flatEntry: false } : null))
            .filter((x): x is { rec: Record<string, unknown>; hookIndex: number; flatEntry: boolean } => x !== null)
        : [{ rec: item, hookIndex: 0, flatEntry: true }];
      for (const { rec, hookIndex, flatEntry } of innerList) {
        const details = extractHookDetails(rec);
        if (!details) continue;
        yield { rawEvent, normEvent, matcher, groupIndex, hookIndex, flatEntry, details };
      }
    }
  }
}

type AntigravityRejectionReader = (rejection: AntigravityHookFileRejection) => void;
function scanAntigravityHooksJson(
  filePath: string,
  geminiHome: string,
  state: StateFile,
  seenIds: Map<string, number>,
  reservedIds: ReadonlySet<string>,
  records: HookRecord[] | FoundCommands,
  reject?: AntigravityRejectionReader,
  stateError?: string,
): void {
  noteReaders(records, filePath, ["antigravity"]);
  const text = safeReadText(filePath);
  if (text === null) return;
  let parsed: ReturnType<typeof parseJsonOrJsonc>;
  let invalidJson = false;
  try {
    parsed = { value: JSON.parse(text), hasComments: false };
  } catch {
    // Keep readable declarations inspectable without treating comments or a trailing comma as accepted JSON.
    parsed = parseJsonOrJsonc(text);
    invalidJson = true;
  }
  if (reject) {
    const value = parsed?.value;
    const reason = invalidJson ? (parsed ? "Use valid JSON without comments or trailing commas" : "The file contains invalid JSON")
      : isRecord(value) ? antigravityGroupRejection(value)
        : value === null ? undefined : "Use a JSON object with named hook groups";
    if (reason) reject({ file: filePath, reason });
  }
  if (!parsed || !isRecord(parsed.value)) return;
  const doc = parsed.value;
  // Fall back to standard hooks object format if top-level "hooks" is an event map rather than a named group.
  if (isRecord(doc.hooks) && Object.keys(doc).length === 1 && !("enabled" in doc.hooks)) {
    scanStandardJsonHookFile(filePath, {
      rootId: "gemini",
      packId: "installed:gemini",
      harnesses: ["antigravity"],
      storage: "inline-json",
      state,
      relativeBase: geminiHome,
      seenIds,
      reservedIds,
      records,
      parsed,
    });
    return;
  }

  const baseDir = path.dirname(filePath);
  const relPath = path.relative(geminiHome, filePath).split(path.sep).join("/") || "hooks.json";
  for (const [groupName, groupVal] of Object.entries(doc)) {
    if (!isRecord(groupVal)) continue;
    const enabled = groupVal.enabled !== false;
    const unknownOwner = !enabled && stateError !== undefined;
    const byPackdeck = !enabled && !unknownOwner && journalHasPointer(state, filePath, `jsonu:${encodeURIComponent(groupName)}/enabled`, "false");
    const status: EntityStateStatus = enabled ? "on" : unknownOwner ? "read-only" : byPackdeck ? "off-packdeck" : "off-external";
    for (const { rawEvent, normEvent, matcher, groupIndex, hookIndex, flatEntry, details } of antigravityGroupHooks(groupVal)) {
      if (!Array.isArray(records)) {
        records.inSettings.push({ ...details, sourceFile: filePath });
        continue;
      }
      const identity = buildHookIdentity(rawEvent, matcher, details.kind, details.command, details.url, baseDir, details.explicitArgv ? details.argv : undefined);
      const id = makeStableInlineId(
        "antigravity",
        groupName,
        rawEvent,
        identity.idHash.slice(0, 8),
        seenIds,
      );
      const name = `${groupName} (${normEvent}:${matcher || "*"})`;
      records.push({
        id,
        name,
        ...details,
        storage: "inline-json",
        sourceKind: "installed",
        rootId: "gemini",
        packId: "installed:gemini",
        event: normEvent,
        rawEvent,
        matcher,
        ...(!details.argv && identity.argv ? { argv: identity.argv } : {}),
        ...(details.url !== undefined ? { host: parseHost(details.url) } : {}),
        groupName,
        groupIndex,
        hookIndex,
        ...(flatEntry ? { flatEntry: true } : {}),
        sourceFile: filePath,
        relativePath: relPath,
        harnesses: ["antigravity"],
        states: [
          markHookState({
            harness: "antigravity",
            status,
            ...(unknownOwner
              ? { knownOff: true as const, detail: `Disabled in hooks.json; Packdeck cannot tell whether it switched this hook off: ${stateError}`, canToggle: false, mode: "read-only" as const }
              : parsed.hasComments
                ? { detail: "JSONC file has comments; edit by hand to preserve them", canToggle: false, mode: "read-only" as const }
                : { canToggle: true, mode: "config" as const }),
          }, unknownOwner ? "RUNTIME_ERROR" : "REFUSED"),
        ],
        sha256: identity.sha256,
        duplicateStatus: { status: "unique" },
      });
    }
  }
}

function scanTomlHookFile(
  homes: Homes,
  filePath: string,
  opts: {
    rootId: string;
    packId: string;
    harness: HarnessId;
    relativeBase: string;
    grokDisabledPrefix?: "user" | "managed" | "requirements/user";
    grokDisabledState?: { names: Set<string>; unreadable?: string };
    grokDisabledFile?: string;
    suppressedByManagedOnly?: boolean;
    readOnlyReason?: string;
    state: StateFile;
    stateError?: string;
    enforced?: boolean;
    policyReason?: string;
    allowManagedOnly?: boolean | null;
    seenIds: Map<string, number>;
    reservedIds?: ReadonlySet<string>;
    records: HookRecord[] | FoundCommands;
  },
): void {
  noteReaders(opts.records, filePath, [opts.harness]);
  const text = safeReadText(filePath, true);
  if (!text) return;
  const layout = settingsRead(filePath, () => parseTomlHookLayout(text, homes.userHome), () => ({ hooks: [], groups: [], eventArrays: [] }));
  const parsed = layout.hooks;
  if (parsed.length === 0) return;
  const grokNames = opts.grokDisabledPrefix ? grokTomlHookNames(layout, opts.grokDisabledPrefix) : null;
  const grokNameCounts = new Map<string, number>();
  if (grokNames) {
    for (const name of grokNames.values()) grokNameCounts.set(name, (grokNameCounts.get(name) ?? 0) + 1);
  }
  const baseDir = path.dirname(filePath);
  const fileName = path.basename(filePath);
  const relPath = path.relative(opts.relativeBase, filePath).split(path.sep).join("/") || fileName;

  const trackLegacy = opts.harness === "grok" && Array.isArray(opts.records) && parsed.some((item) => item.legacyLostMatcher);
  const legacyIds: string[] = [];
  const legacySeen = new Map<string, number>();
  const currentSeen = new Map<string, number>();
  const reservedForDisplaced = trackLegacy ? new Set(opts.reservedIds ?? []) : null;
  const itemMeta: Array<ReturnType<typeof tomlHookIdentityMeta>> = [];

  if (trackLegacy && reservedForDisplaced) {
    for (let i = 0; i < parsed.length; i += 1) {
      const item = parsed[i];
      const meta = tomlHookIdentityMeta(item, baseDir);
      itemMeta[i] = meta;
      const legacyIdentity = item.legacyLostMatcher
        ? buildHookIdentity(item.event, "", meta.kind, meta.fullCommand, item.url, baseDir, meta.listed)
        : meta.identity;
      const legacyId = makeStableInlineId(opts.rootId, relPath, item.event, legacyIdentity.idHash.slice(0, 8), legacySeen, opts.reservedIds);
      legacyIds[i] = legacyId;
      // Reserve every pre-fix ID (kept and displaced) so matcher restoration never moves an ID onto another declaration.
      reservedForDisplaced.add(legacyId);
    }
  }

  for (let i = 0; i < parsed.length; i += 1) {
    const item = parsed[i];
    if (opts.harness === "codex" && item.style !== "grok-event-table") continue;
    const computed = itemMeta[i];
    const { kind, prompt } = computed ?? tomlHookType(item);
    const fullCommand = computed
      ? computed.fullCommand
      : item.command && item.args && item.args.length > 0
        ? [item.command, ...item.args].join(" ")
        : item.command;
    const listed = computed ? computed.listed : (item.command && item.args ? [item.command, ...item.args] : undefined);
    if (!Array.isArray(opts.records)) {
      opts.records.inSettings.push({ kind, command: fullCommand, ...(prompt ? { prompt: true } : {}), env: item.env, [unknownHome]: item[unknownHome], ...(listed ? { argv: listed, explicitArgv: true } : {}), sourceFile: filePath });
      continue;
    }
    const identity = computed ? computed.identity : buildHookIdentity(item.event, item.matcher, kind, fullCommand, item.url, baseDir, listed);
    const normEvent = displayHookEvent(item.event);
    const grokHookName = grokNames?.get(i);
    const itemEnforced = Boolean(opts.enforced || (opts.harness !== "codex" && item.enforced));
    const reason = opts.policyReason ?? (item.enforced ? "Enforced by policy configuration; cannot be disabled" : undefined);
    const id = trackLegacy && reservedForDisplaced
      ? (item.legacyLostMatcher
          ? makeStableInlineId(opts.rootId, relPath, item.event, identity.idHash.slice(0, 8), currentSeen, reservedForDisplaced)
          : legacyIds[i])
      : makeStableInlineId(opts.rootId, relPath, item.event, identity.idHash.slice(0, 8), opts.seenIds, opts.reservedIds);
    if (trackLegacy && reservedForDisplaced && item.legacyLostMatcher) {
      reservedForDisplaced.add(id);
    }
    const name = `${normEvent}:${item.matcher || "*"}:${(fullCommand ?? item.url ?? "").trim()}`;

    let state: HarnessEntityState;
    if (itemEnforced) {
      state = {
        harness: opts.harness,
        status: "enforced",
        ...(reason ? { detail: reason } : {}),
        canToggle: false,
        mode: "read-only",
      };
    } else if (opts.allowManagedOnly === null) {
      state = unknownPolicy();
    } else if (opts.harness === "codex") {
      state = {
        harness: "codex",
        status: "read-only",
        detail: "Defined in config.toml; edit it there",
        canToggle: false,
        mode: "read-only",
      };
    } else if (opts.suppressedByManagedOnly && opts.allowManagedOnly) {
      state = {
        harness: "grok",
        status: "off-external",
        detail: "Suppressed by allow_managed_hooks_only",
        canToggle: false,
        mode: "read-only",
      };
    } else if (opts.readOnlyReason) {
      const disabledByExact = Boolean(grokHookName && opts.grokDisabledState?.names.has(grokHookName));
      state = {
        harness: opts.harness,
        status: disabledByExact ? "off-external" : "on",
        detail: disabledByExact && grokHookName
          ? `Disabled by ${grokHookName} in ~/.grok/disabled-hooks; ${opts.readOnlyReason}`
          : opts.readOnlyReason,
        canToggle: false,
        mode: "read-only",
      };
    } else if (opts.grokDisabledPrefix && opts.grokDisabledState?.unreadable) {
      state = markHookState({
        harness: opts.harness,
        status: "read-only",
        detail: `${opts.grokDisabledFile} could not be read (${opts.grokDisabledState.unreadable}), so Packdeck cannot tell which hooks are off`,
        canToggle: false,
        mode: "read-only",
      }, "RUNTIME_ERROR");
    } else if (grokHookName && opts.grokDisabledState?.names.has(grokHookName)) {
      if (opts.stateError) {
        state = markHookState({
          harness: opts.harness,
          status: "read-only",
          knownOff: true,
          detail: `Disabled by ${grokHookName} in ~/.grok/disabled-hooks; Packdeck cannot tell whether it switched this hook off: ${opts.stateError}`,
          canToggle: false,
          mode: "read-only",
        }, "RUNTIME_ERROR");
      } else {
        const byPackdeck = opts.grokDisabledFile
          ? journalHasPointer(opts.state, opts.grokDisabledFile, `line:${encodeURIComponent(grokHookName)}`, "present")
          : false;
        const status: EntityStateStatus = byPackdeck ? "off-packdeck" : "off-external";
        if ((grokNameCounts.get(grokHookName) ?? 0) > 1) {
          state = {
            harness: opts.harness,
            status,
            detail: `Disabled by ${grokHookName} in ~/.grok/disabled-hooks, which also matches another hook in ${filePath}; edit ~/.grok/disabled-hooks by hand to avoid changing both`,
            canToggle: false,
            mode: "read-only",
          };
        } else {
          state = {
            harness: opts.harness,
            status,
            canToggle: true,
            mode: "disabled-hooks",
          };
        }
      }
    } else {
      state = {
        harness: opts.harness,
        status: "on",
        ...(item.canSpliceBlock ? {} : { detail: "Defined in a TOML form Packdeck cannot splice safely; edit by hand" }),
        canToggle: item.canSpliceBlock,
        mode: item.canSpliceBlock ? "stash" : "read-only",
      };
    }

    const record: HookRecord = {
      id,
      name,
      kind,
      storage: itemEnforced ? "policy" : "inline-toml",
      sourceKind: itemEnforced ? "policy" : "installed",
      rootId: opts.rootId,
      packId: opts.packId,
      event: normEvent,
      rawEvent: item.event,
      matcher: item.matcher,
      ...(fullCommand !== undefined ? { command: fullCommand } : {}),
      ...(listed ? { argv: listed, explicitArgv: true } : identity.argv ? { argv: identity.argv } : {}),
      ...(prompt ? { prompt: true } : {}),
      ...(item.url !== undefined ? { url: item.url, host: parseHost(item.url) } : {}),
      ...(item.timeout !== undefined ? { timeout: item.timeout } : {}),
      ...(item.failClosed !== undefined ? { failClosed: item.failClosed } : {}),
      ...(item.onFailure !== undefined ? { onFailure: item.onFailure } : {}),
      ...(item.async ? { async: true } : {}),
      ...(item.asyncRewake ? { asyncRewake: true } : {}),
      ...(item.env ? { env: item.env } : {}),
      ...(item[unknownHome] ? { [unknownHome]: true } : {}),
      ...(grokHookName ? { grokHookName } : {}),
      groupIndex: item.groupIndex,
      hookIndex: item.hookIndex,
      sourceFile: filePath,
      relativePath: relPath,
      harnesses: [opts.harness],
      states: [state],
      ...(itemEnforced ? { enforced: true, ...(reason ? { policyReason: reason } : {}) } : {}),
      sha256: identity.sha256,
      duplicateStatus: { status: "unique" },
    };
    if (trackLegacy && item.legacyLostMatcher) {
      legacyHookRefs.set(record, { legacyId: legacyIds[i], legacyMatcher: "" });
    }
    opts.records.push(record);
  }
  if (trackLegacy) {
    for (const [key, count] of legacySeen) {
      opts.seenIds.set(key, Math.max(opts.seenIds.get(key) ?? 0, count));
    }
    for (const [key, count] of currentSeen) {
      opts.seenIds.set(key, Math.max(opts.seenIds.get(key) ?? 0, count));
    }
  }
}

function scanStandaloneHookDirectory(
  dir: string,
  opts: {
    rootId: string;
    packId: string;
    harnesses: HarnessId[];
    mayReadGrok?: ClosedFolder;
    relativeBase: string;
    grokDir?: boolean;
    grokDisabledState?: { names: Set<string>; unreadable?: string };
    grokDisabledFile?: string;
    grokCompatHooks?: GrokCompatHooks;
    getGrokReaderStates?: () => GrokReaderStates;
    homes?: Homes;
    state: StateFile;
    stateError?: string;
    allowManagedOnly?: boolean | null;
    seenIds: Map<string, number>;
    reservedIds?: ReadonlySet<string>;
    records: HookRecord[] | FoundCommands;
    unopened: DiscoverOptions["unopened"];
  },
): void {
  noteReaders(opts.records, dir, opts.harnesses, true, opts.mayReadGrok);
  for (const entry of folderEntries(dir, opts.unopened)) {
    if (entry.name.startsWith(".")) continue;
    const full = path.join(dir, entry.name);
    let stat: fs.Stats;
    try {
      stat = fs.statSync(full);
    } catch {
      continue;
    }
    if (!stat.isFile()) continue;
    const ext = path.extname(entry.name).toLowerCase();
    if (ext === ".json") {
      const stem = entry.name.slice(0, -ext.length);
      scanStandardJsonHookFile(full, {
        rootId: opts.rootId,
        packId: opts.packId,
        harnesses: opts.harnesses,
        mayReadGrok: opts.mayReadGrok,
        storage: "standalone-file",
        ...(opts.grokDir
          ? {
              grokStem: stem,
              grokDisabledState: opts.grokDisabledState,
              grokDisabledFile: opts.grokDisabledFile,
              grokCompatHooks: opts.grokCompatHooks,
              getGrokReaderStates: opts.getGrokReaderStates,
              homes: opts.homes,
              allowManagedOnly: opts.allowManagedOnly,
            }
          : {}),
        state: opts.state,
        stateError: opts.stateError,
        relativeBase: opts.relativeBase,
        seenIds: opts.seenIds,
        reservedIds: opts.reservedIds,
        records: opts.records,
      });
      continue;
    }
    if (!STANDALONE_SCRIPT_EXTS.has(ext)) continue;
    if (stat.size > MAX_SCAN_FILE_BYTES) continue;
    if (!Array.isArray(opts.records)) {
      opts.records.scriptFiles.push(full);
      continue;
    }
    let bytes: Buffer;
    try {
      bytes = fs.readFileSync(full);
    } catch {
      continue;
    }
    const relPath = path.relative(opts.relativeBase, full).split(path.sep).join("/");
    const hash = sha256Buffer(bytes);
    opts.records.push({
      id: `${opts.rootId}:file:${relPath}`,
      name: entry.name,
      kind: "command",
      storage: "standalone-file",
      sourceKind: "installed",
      rootId: opts.rootId,
      packId: opts.packId,
      event: "HookScript",
      matcher: "*",
      command: full,
      argv: [full],
      sourceFile: full,
      relativePath: relPath,
      harnesses: opts.harnesses,
      states: opts.harnesses.map((harness) => ({
        harness,
        status: "on",
        canToggle: true,
        mode: "quarantine",
      })),
      sha256: hash,
      duplicateStatus: { status: "unique" },
    });
  }
}

function scanPiExtensions(piHome: string, state: StateFile, records: HookRecord[] | FoundCommands, unopened: DiscoverOptions["unopened"], stateError?: string): void {
  const extDir = path.join(piHome, "extensions");
  noteReaders(records, extDir, ["pi"], true);
  const entries = folderEntries(extDir, unopened);
  if (entries.length === 0) return;
  const exclusions = readPiExtensionExclusions(piHome);
  const piSettingsFile = path.join(piHome, "settings.json");
  const addExt = (targetPath: string, displayName: string): void => {
    if (!Array.isArray(records)) return;
    let bytes: Buffer;
    try {
      const stat = fs.statSync(targetPath);
      if (!stat.isFile() || stat.size > MAX_SCAN_FILE_BYTES) return;
      bytes = fs.readFileSync(targetPath);
    } catch {
      return;
    }
    const relPath = path.relative(extDir, targetPath).split(path.sep).join("/");
    const matchedExcl = exclusions.find((entry) => piExtensionMatches(entry, targetPath, piHome));
    const disabled = matchedExcl !== undefined;
    const unknownOwner = disabled && stateError !== undefined;
    const byPackdeck = disabled && !unknownOwner && journalHasPointer(state, piSettingsFile, `jarrayu:extensions/${encodeURIComponent(matchedExcl)}`, "present", true);
    const status: EntityStateStatus = disabled ? (unknownOwner ? "read-only" : byPackdeck ? "off-packdeck" : "off-external") : "on";
    records.push({
      id: `pi:ext:${relPath}`,
      name: displayName,
      kind: "extension",
      storage: "extension",
      sourceKind: "installed",
      rootId: "pi",
      packId: "installed:pi",
      event: "Extension",
      matcher: "*",
      sourceFile: targetPath,
      relativePath: path.relative(piHome, targetPath).split(path.sep).join("/"),
      harnesses: ["pi"],
      states: [unreadInLibrary(piSettingsFile)
        ? markHookState({ harness: "pi", status: "read-only", canToggle: false, mode: "config", detail: "Packdeck could not read this agent’s settings." }, "RUNTIME_ERROR")
        : unknownOwner
          ? markHookState({ harness: "pi", status: "read-only", knownOff: true, canToggle: false, mode: "config", detail: `Disabled in settings.json; Packdeck cannot tell whether it switched this extension off: ${stateError}` }, "RUNTIME_ERROR")
          : { harness: "pi", status, canToggle: true, mode: "config" }],
      sha256: sha256Buffer(bytes),
      duplicateStatus: { status: "unique" },
    });
  };

  for (const entry of entries) {
    if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
    const full = path.join(extDir, entry.name);
    reportClosedEntry(extDir, entry, EXTENSION_FILE, unopened);
    let stat: fs.Stats;
    try {
      stat = fs.statSync(full);
    } catch {
      continue;
    }
    if (stat.isFile() && EXTENSION_FILE.test(entry.name)) {
      addExt(full, entry.name);
      continue;
    }
    if (stat.isDirectory()) {
      const pkgFile = path.join(full, "package.json");
      noteReaders(records, pkgFile, ["pi"]);
      let handledByPkg = false;
      const pkgText = safeReadText(pkgFile);
      if (pkgText) {
        try {
          const pkg = JSON.parse(pkgText) as { name?: string; pi?: { extensions?: unknown } };
          if (Array.isArray(pkg.pi?.extensions)) {
            for (const rel of pkg.pi.extensions) {
              if (typeof rel !== "string") continue;
              const resolved = path.resolve(full, rel);
              if (!insideRoot(resolved, [full])) continue;
              noteReaders(records, resolved, ["pi"]);
              if (fs.existsSync(resolved)) {
                addExt(resolved, pkg.name ? `${pkg.name} (${path.basename(resolved)})` : `${entry.name}/${path.basename(resolved)}`);
                handledByPkg = true;
                continue;
              }
              const closed = unopened && outermostClosed(path.dirname(resolved));
              if (closed) unopened(closed.path, closed.error);
            }
          }
        } catch {
          // Ignore malformed package.json and fall back to index.ts / index.js.
        }
      }
      if (!handledByPkg) {
        for (const candidate of ["index.ts", "index.js"]) {
          const idx = path.join(full, candidate);
          noteReaders(records, idx, ["pi"]);
          if (fs.existsSync(idx)) {
            addExt(idx, entry.name);
            break;
          }
        }
      }
    }
  }
}

function scanOpenCodePlugins(opencodeHome: string, records: HookRecord[] | FoundCommands, unopened: DiscoverOptions["unopened"]): void {
  const pluginDir = path.join(opencodeHome, "plugins");
  noteReaders(records, pluginDir, ["opencode"], true);
  for (const entry of folderEntries(pluginDir, unopened)) {
    if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
    const full = path.join(pluginDir, entry.name);
    reportClosedEntry(pluginDir, entry, EXTENSION_FILE, unopened);
    let stat: fs.Stats;
    try {
      stat = fs.statSync(full);
    } catch {
      continue;
    }
    let sourceFile = full;
    if (stat.isDirectory()) {
      const idx = ["index.ts", "index.js"].map((f) => path.join(full, f)).find((f) => {
        noteReaders(records, f, ["opencode"]);
        return fs.existsSync(f);
      });
      if (!idx) continue;
      sourceFile = idx;
    } else if (!EXTENSION_FILE.test(entry.name)) {
      continue;
    }
    if (!Array.isArray(records)) continue;
    let bytes: Buffer;
    try {
      const fileStat = fs.statSync(sourceFile);
      if (!fileStat.isFile() || fileStat.size > MAX_SCAN_FILE_BYTES) continue;
      bytes = fs.readFileSync(sourceFile);
    } catch {
      continue;
    }
    const relPath = path.relative(pluginDir, full).split(path.sep).join("/");
    records.push({
      id: `opencode:plugin:${relPath}`,
      name: entry.name,
      kind: "extension",
      storage: "extension",
      sourceKind: "installed",
      rootId: "opencode",
      packId: "installed:opencode",
      event: "Plugin",
      matcher: "*",
      sourceFile: full,
      relativePath: path.relative(opencodeHome, full).split(path.sep).join("/"),
      harnesses: ["opencode"],
      states: [
        {
          harness: "opencode",
          status: "on",
          canToggle: true,
          mode: "quarantine",
        },
      ],
      sha256: sha256Buffer(bytes),
      duplicateStatus: { status: "unique" },
    });
  }
}

interface HookDedupePlan {
  harnesses: readonly HarnessDedupeSelection[];
  installsInCodex: boolean;
}

interface LoadedPackHooks {
  closedSkills: Map<string, NodeJS.ErrnoException>;
  uncheckedSkills: Set<string>;
  // An older or missing pack cannot tell which settings hook a hidden declaration would match.
  unknownSkillHook: boolean;
  loaded: Map<string, { harness: HarnessId; slug: string; standsBy?: string }[]>;
  // A missing hook is only known to be left out once the profile's hook file has been inspected.
  inspected: Map<HarnessId, Set<string>>;
  // Only loads that depend on profiles are uncertain. A withdrawn hook also needs a matching retained copy.
  unread: Map<string, HarnessId[]>;
  // Hooks that run unconditionally in a loaded plugin copy, even if their pack has since changed or gone.
  held: Map<HarnessId, { slug: string; folder: string; profile?: Profile; skillFolder?: string; identity: CanonicalIdentity; stale?: boolean; canReplace: (plan: HookDedupePlan) => boolean }[]>;
}

function pluginJson(file: string): Record<string, unknown> {
  const value = parseJsonOrJsonc(safeReadText(file) ?? "")?.value;
  return isRecord(value) ? value : {};
}

function libraryHookIdentity(record: HookRecord, part: ExecPart, harness: HarnessId): CanonicalIdentity | null {
  if (harness === "antigravity" && (!part.event || !ANTIGRAVITY_EVENTS.has(part.event))) return null;
  if ((harness === "claude" || harness === "grok") && packPreToolUseHasWrongCase(part)) return null;
  const matcher = harness === "antigravity" ? antigravityMatcher(record.matcher) : record.matcher;
  if (typeof matcher !== "string") return null;
  return comparedBy(record, part, null, harness === "antigravity" && !antigravityHookGrouped(part.event) ? "" : matcher);
}

function takeMatchingHook(remaining: DedupeItem[], expected: CanonicalIdentity, asks = false): boolean {
  const at = remaining.findIndex((item) => Boolean(item.asksFirst) === asks && sameContent(item.identity, expected));
  if (at < 0) return false;
  remaining.splice(at, 1);
  return true;
}

// The agents that load a plugin holding each approved pack hook, plus every hook each loaded plugin currently holds.
// A yes alone loads nothing: a profile leaves out a hook for an agent that already has it from its settings, and a
// skill's hook together with the skill. Two hooks with the same words give the same text, so each text found is counted
// once, in the order the profile wrote its parts.
function loadedPackHooks(
  home: string,
  homes: Homes,
  hooks: ReadonlyMap<string, { part: ExecPart; skill?: string }>,
  declared: ReadonlyMap<string, { part: ExecPart; record: HookRecord; skill?: string }>,
  audited: ReturnType<typeof activeCopies>,
  portableHooks: (folder: string, read: () => DedupeItem[]) => DedupeItem[],
  unopenedPlugins: DiscoverOptions["unopened"],
): LoadedPackHooks {
  const loaded: LoadedPackHooks["loaded"] = new Map();
  const inspected: LoadedPackHooks["inspected"] = new Map();
  const held: LoadedPackHooks["held"] = new Map();
  const closedSkills: LoadedPackHooks["closedSkills"] = new Map();
  const uncheckedSkills = new Set<string>();
  let unknownSkillHook = false;
  const unread: LoadedPackHooks["unread"] = new Map();
  const { profiles, error } = readProfiles(home);
  const retained = new Map<string, CopyHarness>();
  if (error) {
    const agents = COPY_HARNESSES.filter((harness) => harness !== "antigravity" && !homes.inactiveAgents?.includes(harness));
    for (const id of hooks.keys()) unread.set(id, agents);
    // The audit gives us folders, not proof of a load. Claude Code ignores its cache, and Antigravity's own switches decide independently.
    for (const { id, reader, where, claude } of audited) {
      if (claude || !reader || reader === "antigravity" || hooks.has(id) || !declared.has(id)) continue;
      const harness = agents.find((agent) => agent === reader);
      if (harness) retained.set(where, harness);
    }
  }
  const antigravityEvents = new Set([...ANTIGRAVITY_EVENTS].map(normalizeHookEvent));
  const readPlainJson = (file: string): { state: "missing" } | { state: "invalid" } | { state: "ok"; value: Record<string, unknown> } => {
    try {
      const stat = fs.lstatSync(file);
      if (!stat.isFile() || stat.size > MAX_SCAN_FILE_BYTES) return { state: "invalid" };
      const parsed = parseJsonOrJsonc(fs.readFileSync(file, "utf8"))?.value;
      return isRecord(parsed) ? { state: "ok", value: parsed } : { state: "invalid" };
    } catch (error) {
      return isGone(error) ? { state: "missing" } : { state: "invalid" };
    }
  };
  // Codex reads the hooks path its manifest names, or falls back to hooks/hooks.json when hooks is absent
  // (docs/plugin-parts.md). Unreadable, malformed or escaping routes return undefined so we keep Duplicate load.
  const codexHooks = (dir: string, slug: string) => {
    const rootReal = safeRealPath(dir);
    if (!rootReal) return undefined;
    const manifestPath = path.join(dir, ".codex-plugin", "plugin.json");
    const manifest = readPlainJson(manifestPath);
    if (manifest.state !== "ok" || manifest.value.name !== slug) return undefined;
    const manifestReal = safeRealPath(manifestPath);
    if (!manifestReal || !insideRoot(manifestReal, [rootReal])) return undefined;
    const route = manifest.value.hooks;
    if (route !== undefined && typeof route !== "string") return undefined;
    const hooksFile = path.resolve(dir, route ?? "hooks/hooks.json");
    if (!insideRoot(hooksFile, [dir])) return undefined;
    const declared = readPlainJson(hooksFile);
    if (declared.state === "missing") return route === undefined ? { file: hooksFile, config: {} } : undefined;
    if (declared.state !== "ok") return undefined;
    const hooksReal = safeRealPath(hooksFile);
    if (!hooksReal || !insideRoot(hooksReal, [rootReal])) return undefined;
    if (declared.value.hooks === undefined) return route === undefined ? { file: hooksFile, config: {} } : undefined;
    if (!isRecord(declared.value.hooks)) return undefined;
    return { file: hooksFile, config: declared.value };
  };
  // Antigravity can load an installed copy even when every profile is off or deleted, or when profiles.json cannot be read.
  const antigravity = error
    ? loadedPlugins(home, homes, [], undefined, unopenedPlugins, unopenedPlugins, "hooks").plugins.filter((plugin) => plugin.harness === "antigravity")
    : [];
  const plugins = error
    ? [
      ...[...retained].map(([folder, harness]) => ({
        folder, harness, installedInCodex: harness === "codex", profile: undefined, manifest: undefined,
        // A Codex cache entry is a version folder under the plugin name.
        slug: path.basename(harness === "codex" ? path.dirname(folder) : folder),
      })),
      ...antigravity,
    ]
    : loadedPlugins(home, homes, profiles, undefined, unopenedPlugins, unopenedPlugins, "hooks").plugins;
  for (const { harness, folder, slug, profile, installedInCodex, manifest: loadedManifest } of plugins) {
    // Checking ownership can read the whole plugin. Do it once per folder, only for a possible fix.
    let owned: boolean | undefined;
    const canReplace = (plan: HookDedupePlan) => {
      if (harness === "antigravity") return false;
      if (installedInCodex) return plan.installsInCodex;
      if (harness !== "grok") return true;
      if (owned === undefined) {
        const { custody, recorded } = grokCustodyOf(home, folder);
        owned = sameCustody(custody, recorded);
      }
      return owned;
    };
    const form = harness === "grok" ? "claude" : harness;
    const config = DECLARATION_FILES.find((item) => item.kind === "hook" && item.form === form)!.file;
    const installed = installedInCodex ? codexHooks(folder, slug) : undefined;
    const hooksFile = installed?.file ?? path.join(folder, config);
    const hookFile = installed ? { state: "ok" as const, value: installed.config } : readPlainJson(hooksFile);
    const configJson = hookFile.state === "ok" ? hookFile.value : pluginJson(hooksFile);
    const partsFile = path.join(folder, PARTS_RECORD);
    const partRecord = readPlainJson(partsFile);
    const written = (partRecord.state === "ok" ? partRecord.value : pluginJson(partsFile)).parts;
    // Claude Code alone reads hooks from a published skill's front matter; skip walking skills when the plugin recorded no parts.
    const inSkills = harness === "claude" && Array.isArray(written) && written.length > 0;
    // Codex's manifest says where its hooks are, and Claude Code's where its skills are.
    const manifestFolder = installedInCodex ? ".codex-plugin" : inSkills ? ".claude-plugin" : undefined;
    const manifestClosed = manifestFolder && outermostClosed(path.join(folder, manifestFolder));
    for (const closed of [outermostClosed(path.dirname(hooksFile)), manifestClosed]) if (closed) unopenedPlugins?.(closed.path, closed.error);
    if ((!installedInCodex || installed) && !manifestClosed && hookFile.state !== "invalid" &&
        (harness === "antigravity" || configJson.hooks === undefined || isRecord(configJson.hooks)) &&
        (partRecord.state === "missing" || (partRecord.state === "ok" && Array.isArray(written)))) {
      const slugs = inspected.get(harness) ?? new Set<string>();
      slugs.add(slug);
      inspected.set(harness, slugs);
    }
    // Only Antigravity's form of hooks.json depends on the manifest Antigravity selected.
    const manifest = harness === "antigravity" ? (loadedManifest ?? null) : null;
    const pluginItems = pluginHooks(configJson, manifest, hooksFile, folder, harness, slug, true);
    const hidden: string[] = [];
    if (inSkills) {
      // A caller that neither only shows nor hears of closed folders may be about to write, so it stops there by name.
      if (manifestClosed && !isShowing() && !unopenedPlugins) throw cannotCheckPlugins(harness, manifestClosed);
      // The audit can still identify a retained hook when the manifest directory cannot be opened.
      const skillManifest = manifestClosed ? null : pluginJson(path.join(folder, ".claude-plugin", "plugin.json"));
      pluginItems.push(...pluginSkillHooks(folder, slug, true, skillManifest, (closed) => {
        closedSkills.set(closed.path, closed.error);
        hidden.push(closed.path);
      }));
    }
    const loadKnown = !error || harness === "antigravity";
    if (loadKnown && pluginItems.length) {
      // Only call a copy old when both selected routes are known and the replacement no longer runs this hook unconditionally.
      const next = path.join(home, "generated", "marketplace", "plugins", slug);
      const offered = installed && codexHooks(next, slug);
      const plain = offered && pluginHooks(offered.config, null, offered.file, next, "codex", slug, true).filter((item) => !item.asksFirst);
      const copies = held.get(harness) ?? [];
      for (const { identity, asksFirst, hookMeta, declaredBySkill, path: file } of pluginItems) {
        // A fallback cannot run beside the matching direct start. Counting it would mark the settings hook as running
        // twice even after the plugin installed the replacement.
        if (asksFirst || (harness === "antigravity" && !antigravityEvents.has(hookMeta!.event))) continue;
        const skillFolder = declaredBySkill ? path.basename(path.dirname(file)) : undefined;
        copies.push({ slug, folder, profile, skillFolder, identity, canReplace, stale: plain !== undefined && !plain.some((other) => sameContent(identity, other.identity)) });
      }
      if (copies.length) held.set(harness, copies);
    }
    if (!Array.isArray(written) || (!hooks.size && !declared.size && !hidden.length)) continue;
    const uncounted = new Map<string, Map<string, string[]>>();
    const eventsIn = (file: string) => {
      const known = uncounted.get(file);
      if (known) return known;
      const full = path.join(folder, file);
      const value = file === config ? configJson : { hooks: gateFrontMatter(Buffer.from(safeReadText(full) ?? ""))?.values.get("hooks") };
      const events = isRecord(value.hooks) ? value.hooks : {};
      const read = new Map(Object.entries(events).map(([key, groups]): [string, string[]] => [key, Array.isArray(groups) ? groups.map((group) => JSON.stringify(group)) : []]));
      uncounted.set(file, read);
      return read;
    };
    // Claude Code alone reads skill hooks, in skills/ when every agent gets the skill and claude-skills/ otherwise.
    const skillFiles = (name?: string) => harness === "claude" && name ? ["skills", "claude-skills"].map((root) => `${root}/${name}/SKILL.md`) : [];
    const mayBeHidden = (name?: string) => {
      if (!hidden.length || !name) return false;
      // A skill is published in only one of the two roots. A readable copy rules out the closed sibling.
      const files = skillFiles(name).map((file) => path.join(folder, file));
      return files.some((file) => insideRoot(file, hidden)) &&
        !files.some((file) => !insideRoot(file, hidden) && safeReadText(file) !== null);
    };
    const remaining = form === "antigravity" && configJson.$schema !== undefined
      ? portableHooks(folder, () => pluginItems)
      : pluginItems.filter((item) => !item.asksFirst);
    const stillActive: string[] = [];
    for (const row of written) {
      if (!isRecord(row) || typeof row.id !== "string") continue;
      const hook = hooks.get(row.id);
      if (!hook || row.hash !== hook.part.hash) {
        const current = declared.get(row.id);
        if (hidden.length && row.id.startsWith("hook-") && (!current || mayBeHidden(current.skill))) {
          unknownSkillHook = true;
          uncheckedSkills.add(row.id);
        }
        if (current) stillActive.push(row.id);
        continue;
      }
      const holds = (asks = false) => {
        if (form === "antigravity") {
          // Antigravity's native file names each hook by its id and accepts the event in any letter case.
          // A file with $schema is read only as Agent Plugins format through pluginItems against the selected manifest.
          if (configJson.$schema === undefined) {
            const group = configJson[hook.part.id];
            return enabledAntigravityGroup(group) && Object.keys(group).some((event) => event.toLowerCase() === hook.part.event?.toLowerCase());
          }
          const entry = declared.get(hook.part.id);
          const expected = entry ? libraryHookIdentity(entry.record, entry.part, harness) : null;
          return expected !== null && takeMatchingHook(remaining, expected, asks);
        }
        const entry = targetEntry(hook.part, form, asks);
        if ("reason" in entry) return false;
        const text = JSON.stringify({ ...(entry.matcher !== undefined ? { matcher: entry.matcher } : {}), hooks: [entry.entry] });
        const files = hook.part.inText ? skillFiles(hook.skill) : [config];
        return files.some((file) => {
          const groups = eventsIn(file).get(hook.part.event ?? "") ?? [];
          const at = groups.indexOf(text);
          if (at >= 0) groups.splice(at, 1);
          return at >= 0;
        });
      };
      const program = askedProgram(hook.part);
      const plain = holds();
      if (plain || (program && holds(true))) {
        if (loadKnown) loaded.set(hook.part.id, [...(loaded.get(hook.part.id) ?? []), { harness, slug, ...(plain ? {} : { standsBy: program! }) }]);
        if (plain && form !== "antigravity") {
          const entry = declared.get(hook.part.id);
          const expected = entry ? libraryHookIdentity(entry.record, entry.part, harness) : null;
          if (expected) takeMatchingHook(remaining, expected);
        }
      } else if (mayBeHidden(hook.skill)) {
        // Denied listing need not prevent a read by name. Only a missing match is uncertain.
        uncheckedSkills.add(hook.part.id);
      }
    }
    // A still-active row can run the pack's current hook only if an unconsumed entry in the copy still matches it.
    for (const id of stillActive) {
      if (unread.get(id)?.includes(harness) || loaded.get(id)?.some((copy) => copy.harness === harness && copy.slug === slug && !copy.standsBy)) continue;
      const entry = declared.get(id)!;
      const expected = libraryHookIdentity(entry.record, entry.part, harness);
      if (!expected) continue;
      if (form === "antigravity" && configJson.$schema === undefined) {
        if (enabledAntigravityGroup(configJson[id]) && pluginHooks({ [id]: configJson[id] }, manifest, hooksFile, folder, "antigravity", slug, true).some(({ identity, asksFirst }) => !asksFirst && sameContent(identity, expected))) {
          loaded.set(id, [...(loaded.get(id) ?? []), { harness, slug }]);
        }
        continue;
      }
      if (!takeMatchingHook(remaining, expected)) continue;
      if (loadKnown) loaded.set(id, [...(loaded.get(id) ?? []), { harness, slug }]);
      else unread.set(id, [...(unread.get(id) ?? []), harness]);
    }
  }
  return { loaded, inspected, held, unread, closedSkills, uncheckedSkills, unknownSkillHook };
}

export const LIBRARY_HOOK_HARNESSES: readonly HarnessId[] = ["claude", "codex", "antigravity", "grok"];

// Returns each hook as its pack declares it and what the agents load of them.
function scanLibraryHooks(homes: Homes, home: string, records: HookRecord[], readSettings?: SettingsReader, unopenedPlugins?: DiscoverOptions["unopened"]): LoadedPackHooks & { parts: Map<string, ExecPart> } {
  const declared = new Map<string, ExecPart>();
  const declaredEntries = new Map<string, { part: ExecPart; record: HookRecord; skill?: string }>();
  const approved = new Map<string, { part: ExecPart; skill?: string }>();
  const packs = loadPacks(home);
  const approvals = loadApprovals(home);
  const inventory: Inventory = new Map();
  const audited = activeCopies(home, homes, approvals, inventory, undefined, readSettings).filter((item) => !item.kept);

  const allowPackageRunners = packageRunnersAllowed(home);
  for (const pack of packs) {
    const filesRoot = packFilesRoot(home, pack.id);
    for (const parts of packParts(filesRoot, pack, inventory, { allowPackageRunners })) {
      for (const hook of parts.hooks) {
        const prior = approvals.find((item) => item.id === hook.id);
        const on = Boolean(prior && prior.hash === hook.hash && !hook.refused);
        const { activeIn, activeFor, oldCopies } = placesOf(audited, hook.id);
        const withoutCopies = prior ? "changed" : "needs-yes";
        const approvalStatus: HookRecord["approvalStatus"] = hook.refused
          ? "refused"
          : on
            ? "allowed"
            : activeIn.length > 0
              ? "still-active"
              : withoutCopies;

        const claudeTarget = targetEntry(hook, "claude");
        const entry = "reason" in claudeTarget ? null : claudeTarget;
        const kind: HookKind = hook.host ? "http" : "command";
        const command = kind === "command"
          ? (typeof entry?.entry.command === "string" ? entry.entry.command : hook.command)
          : undefined;
        const url = kind === "http"
          ? (typeof entry?.entry.url === "string" ? entry.entry.url : hook.command)
          : undefined;
        const normEvent = displayHookEvent(hook.event ?? "Hook");
        const matcher = entry?.matcher ?? hook.matcher ?? "";
        const argv = hook.launch ?? (command ? splitShellWords(command) : []);
        const declaredIn = path.resolve(parts.root, hook.config);
        const skill = hook.inText && pack.skills.find((item) => path.resolve(item.directory, "SKILL.md") === declaredIn);
        const entryInPack = { part: hook, ...(skill ? { skill: skillLinkName(skill.name) } : {}) };
        if (on) approved.set(hook.id, entryInPack);
        const harnesses = [...LIBRARY_HOOK_HARNESSES];
        const files = hook.named.length > 0 ? [...hook.named] : [...hook.support.keys()];
        const unsupportedConditions = [
          ...(hook.matcherIssue === "non-string" ? ["non-string matcher"] : []),
          ...(hook.matcherIssue === "too-long" ? [`matcher exceeds ${HOOK_MATCHER_MAX} characters`] : []),
          ...collectHandlerHookConditions(hook.entry, true, true),
        ];

        const entryFailClosed = typeof hook.entry.failClosed === "boolean"
          ? hook.entry.failClosed
          : typeof hook.entry.fail_closed === "boolean"
            ? hook.entry.fail_closed
            : undefined;
        const entryOnFailure = parseHookOnFailure(hook.entry.onFailure);
        const entryBg = parseHookBackground(hook.entry, kind);

        const record: HookRecord = {
          id: hook.id,
          name: hook.label,
          kind,
          storage: "library-part",
          sourceKind: "library",
          rootId: `library:${pack.id}`,
          packId: pack.id,
          partId: hook.id,
          event: normEvent,
          rawEvent: hook.event,
          matcher,
          ...(command !== undefined ? { command } : {}),
          clashName: hookClashName(hook),
          ...(hook.launch || argv.length > 0 ? { argv } : {}),
          ...(url !== undefined ? { url, host: hook.host } : {}),
          ...(entryFailClosed !== undefined ? { failClosed: entryFailClosed } : {}),
          ...(entryOnFailure !== undefined ? { onFailure: entryOnFailure } : {}),
          ...entryBg,
          sourceFile: path.join(parts.root, hook.config),
          relativePath: hook.config,
          pluginRoot: parts.root,
          harnesses,
          states: harnesses.map((harness) => {
            const status = approvalStatus === "still-active" && !activeFor.includes(harness) ? withoutCopies : approvalStatus;
            return {
              harness,
              status,
              ...(hook.refused ? { detail: hook.refused } : status === "changed" ? { detail: "Hash changed since last approval; re-approval required" } : {}),
              canToggle: !hook.refused,
              mode: "approval",
            };
          }),
          approvalHash: hook.hash,
          approvalStatus,
          ...(oldCopies.length > 0 ? { oldCopies } : {}),
          refused: hook.refused,
          ...(files.length > 0 ? { files } : {}),
          ...(unsupportedConditions.length > 0 ? { unsupportedConditions: [...new Set(unsupportedConditions)] } : {}),
          sha256: packHookFingerprint(hook, matcher, kind, parts.root),
          duplicateStatus: { status: "unique" },
        };
        declared.set(hook.id, hook);
        declaredEntries.set(hook.id, { ...entryInPack, record });
        records.push(record);
      }
    }
  }
  // Portable hooks have no pack ids. The audit can reach the same copy through a different spelling of the agent home.
  const unclaimed = new Map<string, DedupeItem[]>();
  const portableHooks = (folder: string, read: () => DedupeItem[]) => {
    const key = normalizePath(safeRealPath(folder) ?? folder);
    if (!unclaimed.has(key)) unclaimed.set(key, read());
    return unclaimed.get(key)!;
  };
  const copies = loadedPackHooks(home, homes, approved, declaredEntries, audited, portableHooks, unopenedPlugins);
  const { loaded } = copies;
  // The audit can find an older hash or a profile's former name. Check the switches and script at that copy, not at the current name.
  const files = new Map<string, Record<string, unknown>>();
  const auditedJson = (file: string, read = pluginJson) => {
    if (!files.has(file)) files.set(file, read(file));
    return files.get(file)!;
  };
  const userHome = resolveHarnessHomes(homes).userHome;
  const antigravityHomes = new Map<string, Map<string, AntigravityPluginState>>();
  const antigravityState = (agentHome: string, slug: string) => {
    let states = antigravityHomes.get(agentHome);
    if (!states) {
      const config = path.join(agentHome, "config.json");
      if (readingLibrary()) auditedJson(config, readAntigravitySettings);
      states = antigravityPluginStates(agentHome, userHome, {
        extraConfigUnread: readingLibrary() && unreadInLibrary(config),
      }).states;
      antigravityHomes.set(agentHome, states);
    }
    return states.get(slug);
  };
  for (const { id, where, reader } of audited) {
    if (reader !== "antigravity" || !declaredEntries.has(id) || approved.has(id)) continue;
    const slug = path.basename(where);
    if (loaded.get(id)?.some((copy) => copy.harness === "antigravity" && copy.slug === slug)) continue;
    const agentHome = path.dirname(path.dirname(where));
    const copyState = antigravityState(agentHome, slug);
    if (copyState?.state !== "on") continue;
    const hooksFile = path.join(where, "hooks.json");
    const groups = auditedJson(hooksFile);
    const nativeFile = groups.$schema === undefined;
    if (nativeFile && !enabledAntigravityGroup(groups[id])) continue;
    const declaredHooks = nativeFile ? { [id]: groups[id] } : groups;
    const entry = declaredEntries.get(id)!;
    const expected = libraryHookIdentity(entry.record, entry.part, "antigravity");
    if (!expected) continue;
    const read = () => pluginHooks(declaredHooks, copyState.manifest, hooksFile, where, "antigravity", slug, true);
    const remaining = nativeFile ? read() : portableHooks(where, read);
    if (takeMatchingHook(remaining, expected)) loaded.set(id, [...(loaded.get(id) ?? []), { harness: "antigravity", slug }]);
  }
  return { parts: declared, ...copies };
}

function appendQuarantinedAndStashedHooks(home: string, records: HookRecord[]): void {
  const existingIds = new Set(records.map((item) => item.id));

  for (const entry of loadEntityQuarantine(home)) {
    if (entry.entityKind !== "hook") continue;
    if (existingIds.has(entry.id)) continue;
    const harnesses: HarnessId[] = entry.harnesses?.length
      ? [...entry.harnesses]
      : entry.harness
        ? [entry.harness]
        : ["claude"];
    records.push({
      id: entry.id,
      name: entry.name,
      kind: entry.metadata?.hookKind ?? "command",
      storage: "standalone-file",
      sourceKind: "installed",
      rootId: entry.rootId,
      packId: entry.packId,
      event: entry.metadata?.event ?? "HookScript",
      matcher: entry.metadata?.matcher ?? "*",
      ...(entry.metadata?.command !== undefined ? { command: entry.metadata.command } : {}),
      ...(entry.metadata?.argv !== undefined ? { argv: entry.metadata.argv } : {}),
      ...(entry.metadata?.url !== undefined ? { url: entry.metadata.url, host: parseHost(entry.metadata.url) } : {}),
      ...(entry.metadata?.timeout !== undefined ? { timeout: entry.metadata.timeout } : {}),
      ...(entry.metadata?.failClosed !== undefined ? { failClosed: entry.metadata.failClosed } : {}),
      ...(entry.metadata?.onFailure !== undefined ? { onFailure: entry.metadata.onFailure } : {}),
      ...(entry.metadata?.async ? { async: true } : {}),
      ...(entry.metadata?.asyncRewake ? { asyncRewake: true } : {}),
      sourceFile: entry.originalPath,
      relativePath: entry.relativePath,
      harnesses,
      states: harnesses.map((harness) => ({
        harness,
        status: "quarantined",
        detail: "Disabled via lossless quarantine",
        canToggle: true,
        mode: "quarantine",
      })),
      quarantined: true,
      sha256: entry.sha256,
      duplicateStatus: { status: "unique" },
    });
    existingIds.add(entry.id);
  }

  for (const entry of loadStashedHooks(home)) {
    const normEvent = displayHookEvent(entry.event);
    const identity = buildHookIdentity(
      entry.event,
      entry.matcher,
      entry.hookSnapshot.kind,
      entry.hookSnapshot.command,
      entry.hookSnapshot.url,
      path.dirname(entry.sourceFile),
      entry.hookSnapshot.explicitArgv ? entry.hookSnapshot.argv : undefined,
    );
    const harnesses: HarnessId[] = entry.harnesses?.length ? [...entry.harnesses] : [entry.harness];
    const unsupportedConditions = entry.rootId === "claude" && entry.format === "json"
      ? [...new Set([
          ...(entry.hookSnapshot.groupConditions ?? []),
          ...(entry.entryJson ? collectHandlerHookConditions(entry.entryJson, Boolean(entry.flatEntry), false) : []),
        ])]
      : [];
    // Older stashed Copilot entries saved only timeout in hookSnapshot, so re-read timeoutSec from entryJson when present.
    const stashedTimeout = entry.entryJson && entry.rootId === "copilot"
      ? extractHookTimeout(entry.entryJson, true)
      : entry.hookSnapshot.timeout;
    const tomlText = stashedTomlHookText(entry);
    const tomlHook = tomlText ? parseTomlHooks(tomlText)[0] : undefined;
    const tomlMeta = tomlHook ? tomlHookType(tomlHook) : undefined;
    // Older stashed entries omitted prompt from hookSnapshot and matched TOML type === "prompt" case-sensitively.
    const stashedKind: HookKind = entry.hookSnapshot.kind === "command" && tomlMeta?.kind === "prompt"
      ? "prompt"
      : entry.hookSnapshot.kind;
    const stashedPrompt = entry.hookSnapshot.prompt === true
      || Boolean(entry.entryJson && extractHookDetails(entry.entryJson)?.prompt)
      || Boolean(tomlMeta?.prompt);
    const onFailure = entry.hookSnapshot.onFailure
      ?? (entry.entryJson ? parseHookOnFailure(entry.entryJson.onFailure) : undefined)
      ?? tomlHook?.onFailure;
    const bgSource: Record<string, unknown> = entry.hookSnapshot.async !== undefined || entry.hookSnapshot.asyncRewake !== undefined
      ? entry.hookSnapshot
      : entry.entryJson ?? (tomlHook ? { async: tomlHook.async, asyncRewake: tomlHook.asyncRewake } : {});
    const bg = parseHookBackground(bgSource, stashedPrompt ? "prompt" : stashedKind);
    records.push({
      id: entry.id,
      name: entry.hookSnapshot.name,
      kind: stashedKind,
      storage: entry.format === "toml" ? "inline-toml" : "inline-json",
      sourceKind: "installed",
      rootId: entry.rootId,
      packId: `installed:${entry.rootId}`,
      event: normEvent,
      rawEvent: entry.event,
      matcher: entry.matcher,
      ...(entry.hookSnapshot.command !== undefined ? { command: entry.hookSnapshot.command } : {}),
      ...(entry.hookSnapshot.argv !== undefined ? { argv: entry.hookSnapshot.argv } : {}),
      ...(entry.hookSnapshot.explicitArgv ? { explicitArgv: true } : {}),
      ...(stashedPrompt ? { prompt: true } : {}),
      ...(typeof entry.entryJson?.shell === "string" ? { shell: entry.entryJson.shell } : {}),
      ...(entry.hookSnapshot.url !== undefined ? { url: entry.hookSnapshot.url, host: parseHost(entry.hookSnapshot.url) } : {}),
      ...(stashedTimeout !== undefined ? { timeout: stashedTimeout } : {}),
      ...(entry.hookSnapshot.failClosed !== undefined ? { failClosed: entry.hookSnapshot.failClosed } : {}),
      ...(onFailure !== undefined ? { onFailure } : {}),
      ...bg,
      ...(entry.hookSnapshot.env !== undefined ? { env: entry.hookSnapshot.env } : {}),
      ...(entry.groupIndex !== undefined ? { groupIndex: entry.groupIndex } : {}),
      ...(entry.hookIndex !== undefined ? { hookIndex: entry.hookIndex } : {}),
      ...(entry.grokHookName ? { grokHookName: entry.grokHookName } : {}),
      ...(entry.flatEntry ? { flatEntry: true } : {}),
      sourceFile: entry.sourceFile,
      relativePath: path.basename(entry.sourceFile),
      harnesses,
      states: harnesses.map((harness) => ({
        harness,
        status: "stashed",
        detail: "Disabled in Packdeck reversible stash",
        canToggle: true,
        mode: "stash",
      })),
      stashed: true,
      ...(unsupportedConditions.length > 0 ? { unsupportedConditions } : {}),
      sha256: identity.sha256,
      duplicateStatus: { status: "unique" },
    });
    existingIds.add(entry.id);
  }
}

function annotateHookDuplicates(records: HookRecord[], { parts, loaded, held, unread, uncheckedSkills, unknownSkillHook }: ReturnType<typeof scanLibraryHooks>, homes: Homes, plan?: HookDedupePlan): void {
  const isActiveStatus = (status: EntityStateStatus) =>
    status === "on" || status === "allowed" || status === "enforced" || status === "still-active";
  const isActive = (hook: HookRecord) => hook.states.some((s) => isActiveStatus(s.status));
  // A yes alone runs nothing, and a still-active copy runs the pack's current hook only while that loaded copy still holds it.
  // Two profiles can each hold a copy, and one that does not stand by runs whatever the other does.
  const copiesIn = (hook: HookRecord, harness: HarnessId) => (loaded.get(hook.id) ?? []).filter((copy) => copy.harness === harness);
  // Antigravity and Codex ignore a settings hook whose event name they do not take; Codex also ignores flat entries
  // without a hooks list, and refuses its entire hooks.json when any part fails to parse, though a row's switch says on.
  const takes: Partial<Record<HarnessId, (hook: HookRecord) => boolean>> = {
    antigravity: (hook) => antigravityRuns(hook.rawEvent ?? hook.event),
    codex: (hook) => !refusedCodexHooks.has(hook) && codexRuns(hook.rawEvent ?? hook.event, hook.flatEntry),
  };
  const readIn = (hook: HookRecord) =>
    hook.states.filter((s) => isHookFile(hook) || parts.has(hook.id) || takes[s.harness]?.(hook) !== false);
  const runsIn = (hook: HookRecord) =>
    readIn(hook).filter((s) => {
      if (s.status === "allowed" || s.status === "still-active") return copiesIn(hook, s.harness).some((copy) => !copy.standsBy);
      return isActiveStatus(s.status);
    }).map((s) => s.harness);
  const mayRunIn = (hook: HookRecord) => hook.states.filter((s) =>
    (s.status === "allowed" || s.status === "still-active") && unread.get(hook.id)?.includes(s.harness)).map((s) => s.harness);
  const active = records.filter(isActive);
  const oldCodexCopies = (held.get("codex") ?? []).filter((copy) => copy.stale);
  // Many loaded entries can share one plugin folder. Reuse the digest across both comparisons in this scan only.
  const emitted = new Map<HookRecord, Map<string, string>>();
  // A file passed to a program is an argument, not a script identified by its bytes. The library row's
  // emitted command already quotes each word and includes the pack alias. Expand it in this copy only.
  const matchesEmitted = (row: HookRecord, copy: { folder: string; identity: CanonicalIdentity }) => {
    const part = parts.get(row.id);
    if (!part?.launch || !row.command?.includes(ROOT_WORD)) return false;
    const folders = emitted.get(row) ?? new Map<string, string>();
    const known = folders.get(copy.folder);
    if (known !== undefined) return copy.identity.sha256 === known;
    const expand = (word: string) => word.replaceAll(ROOT_WORD, () => copy.folder);
    const event = row.rawEvent ?? row.event, target = expand(row.command);
    const at = part.entryPoints.length ? 0 : 1;
    const script = part.launch[at];
    const bytes = script?.startsWith(`${ROOT_WORD}/`) ? part.support.get(script.slice(ROOT_WORD.length + 1)) : undefined;
    const runsScript = at === 0 || isInterpreterName(part.launch[0]) ||
      (process.platform !== "win32" && part.program && firstLineGives(part.program, bytes));
    // A script can change at the same path after a failed update or stay identical under a new name.
    // Its bytes and published arguments decide, independently of the spelling of the command.
    const digest = bytes && runsScript
      ? comparableHookIdentity(event, row.matcher, row.kind, target, null, bytes, "", qualifyPackHookWords(part.launch.slice(at + 1), part.alias).map(expand)).sha256
      : comparableHookIdentity(event, row.matcher, row.kind, target).sha256;
    folders.set(copy.folder, digest);
    emitted.set(row, folders);
    return copy.identity.sha256 === digest;
  };
  // Three agents read a hook in a way of their own. Claude Code may read a path in its settings unlike Grok Build, which
  // loads those hooks too. Codex and Antigravity lack some events, and there a pack's hook on one matches nothing, though
  // the agent's settings may name it. Antigravity also names tools differently, so there a pack's hook has the matcher
  // Packdeck writes for Antigravity, which is none outside the tool events, and matches nothing where Packdeck has no
  // tool name to write.
  type Reading = "everywhere" | "claude" | "codex" | "antigravity";
  const readingOf = (harness: HarnessId): Reading => (harness === "claude" || harness === "codex" || harness === "antigravity" ? harness : "everywhere");
  const eventsIn: Partial<Record<Reading, ReadonlySet<string>>> = { codex: CODEX_EVENTS, antigravity: ANTIGRAVITY_EVENTS };
  const readingsOf = (hook: HookRecord) => [...new Set(readIn(hook).map((s) => readingOf(s.harness)))];
  // Only hooks that share an event and a matcher can be the same, so group the rows before reading their scripts again.
  const placeOf = (hook: HookRecord, reading: Reading) => {
    if (isHookFile(hook)) return JSON.stringify([reading]);
    const part = parts.get(hook.id);
    if (part && eventsIn[reading]?.has(part.event ?? "") === false) return null;
    if (part && (reading === "claude" || reading === "everywhere") && packPreToolUseHasWrongCase(part)) return null;
    const matcher = part && reading === "antigravity" ? antigravityMatcher(hook.matcher) : hook.matcher;
    if (typeof matcher !== "string") return null;
    return JSON.stringify([reading, normalizeHookEvent(hook.rawEvent ?? hook.event), part && reading === "antigravity" && !antigravityHookGrouped(part.event) ? "" : comparableMatcher(matcher)]);
  };
  const byPlace = new Map<string, HookRecord[]>();
  const hookHome = readHookHome(homes);
  const compared = new Map<HookRecord, { everywhere: CanonicalIdentity; claude: CanonicalIdentity }>();
  const read = (hook: HookRecord, reading: Reading): CanonicalIdentity => {
    let known = compared.get(hook);
    if (!known) {
      const { everywhere, claude } = hookHome(hook);
      const part = parts.get(hook.id);
      const identity = comparedBy(hook, part, everywhere);
      known = { everywhere: identity, claude: hook.rootId === "claude" && claude !== everywhere ? comparedBy(hook, part, claude) : identity };
      compared.set(hook, known);
    }
    return reading === "claude" ? known.claude : known.everywhere;
  };
  const byRealPath = new Map<string, HookRecord[]>();

  for (const hook of active) {
    for (const reading of readingsOf(hook)) {
      const place = placeOf(hook, reading);
      if (place) byPlace.set(place, [...(byPlace.get(place) ?? []), hook]);
    }
    if (isHookFile(hook)) {
      const rp = safeRealPath(hook.sourceFile);
      if (rp) {
        const key = normalizePath(rp);
        const rpList = byRealPath.get(key) ?? [];
        rpList.push(hook);
        byRealPath.set(key, rpList);
      }
    }
  }

  for (const hook of records) {
    if (!isActive(hook)) {
      hook.duplicateStatus = { status: "unique" };
      continue;
    }
    if (isHookFile(hook)) {
      const rp = safeRealPath(hook.sourceFile);
      const rpGroup = rp ? byRealPath.get(normalizePath(rp)) : undefined;
      if (rpGroup && rpGroup.length > 1) {
        const other = rpGroup.find((h) => h.id !== hook.id);
        const harnesses = [...new Set(rpGroup.flatMap((h) => h.harnesses))];
        hook.duplicateStatus = {
          status: "symlink-alias",
          harnesses,
          detail: other ? `Resolves to the same file as ${other.name} (${other.rootId})` : undefined,
        };
        continue;
      }
    }

    const same = new Map(readingsOf(hook).map((reading) => {
      const beside = byPlace.get(placeOf(hook, reading) ?? "") ?? [];
      return [reading, beside.filter((other) => other.id !== hook.id && sameContent(read(hook, reading), read(other, reading)))];
    }));
    const hookIds = [...new Set([...same.values()].flat().map((other) => other.id))];
    const matching = (harness: HarnessId, agents: typeof runsIn) =>
      same.get(readingOf(harness))!.filter((other) => agents(other).includes(harness)).map((other) => other.rootId);
    const matchingCopies = (harness: HarnessId) => {
      const copies = held.get(harness);
      if (!copies) return [];
      const { everywhere, claude } = hookHome(hook);
      const home = harness === "claude" && hook.rootId === "claude" ? claude : everywhere;
      const own = comparedBy(hook, parts.get(hook.id), home, hook.matcher);
      return copies.filter((copy) => sameContent(own, copy.identity) || matchesEmitted(hook, copy));
    };
    const loadedFrom = (harness: HarnessId): string[] => {
      const from = matching(harness, runsIn);
      // Only name plugin copies as a fallback for personal hooks. A pack row already represents its own copies.
      if (from.length > 0 || hook.sourceKind === "library") return from;
      return matchingCopies(harness).map(({ slug }) => `${agentName(harness)}'s copy of ${slug}`);
    };
    const alsoIn = (mine: HarnessId[], possible?: typeof runsIn) => {
      const found = mine.map((harness) => ({ harness, from: possible ? matching(harness, possible) : loadedFrom(harness) })).filter(({ from }) => from.length > 0);
      return { harnesses: found.map(({ harness }) => harness), from: [...new Set(found.flatMap(({ from }) => from))].join(", ") };
    };
    const running = runsIn(hook), may = mayRunIn(hook);
    const twice = alsoIn(running);
    // hookIds combines matches across agents. Only a copy that contributes to this agent's warning can clear a load.
    if (plan && twice.harnesses.some((harness) => {
      const selection = plan.harnesses.find((entry) => entry.harness === harness);
      if (!selection || harness === "antigravity") return false;
      const copies = matchingCopies(harness);
      if (!copies.length) return false;
      // A setting can name the generated file without matching any path in the library.
      const reading = readingOf(harness);
      const peers = [hook, ...same.get(reading)!];
      const candidates = byPlace.get(placeOf(hook, reading) ?? "") ?? [];
      const byId = new Map(candidates.map((row) => [row.id, row]));
      // Changing which part supplies a start need not remove it. Count each matching start once in its own
      // profile, excluding future standbys even when the installed copy still runs unconditionally.
      const futureHooks = selection.emittedProfileItems.flatMap((item) => {
        const row = item.kind === "hook" && item.partId && byId.get(item.partId);
        return row && !selection.standbys.some(({ slug, partId }) => slug === item.slug && partId === item.partId)
          ? [{ row, slug: item.slug }] : [];
      });
      const futureSkillHooks = candidates.flatMap((row) => {
        if (row.approvalStatus !== "allowed" || !parts.get(row.id)?.inText) return [];
        const skillKey = path.dirname(path.resolve(row.sourceFile));
        return selection.emittedProfileItems.flatMap((item) =>
          item.kind === "skill" && item.skillKey === skillKey
            ? [{ row, slug: item.slug, skillFolder: skillLinkName(item.name) }]
            : [],
        );
      });
      return copies.some((copy) => {
        const matches = (row: HookRecord) => peers.includes(row) || matchesEmitted(row, copy);
        // Only a whole pack writes hooks back into a skill. Another skill in the same plugin can keep
        // the same hook even when a personal copy displaces this one.
        if (copy.skillFolder) {
          const at = futureSkillHooks.findIndex((future) =>
            future.slug === copy.slug &&
            future.skillFolder === copy.skillFolder &&
            matches(future.row) &&
            Boolean(copy.profile?.members.some((member) => member.packId === future.row.packId && isWholePackMember(member))),
          );
          if (at >= 0) {
            futureSkillHooks.splice(at, 1);
            return false;
          }
          return copy.canReplace(plan);
        }
        const at = futureHooks.findIndex((future) => future.slug === copy.slug && matches(future.row));
        if (at < 0) return copy.canReplace(plan);
        futureHooks.splice(at, 1);
        return false;
      });
    })) hook.canDeduplicate = true;
    const idle = hook.states.filter((s) => s.status === "allowed" && !running.includes(s.harness)).map((s) => s.harness);
    const program = idle.flatMap((harness) => copiesIn(hook, harness)).find((copy) => copy.standsBy)?.standsBy;
    const standby = alsoIn(idle.filter((harness) => copiesIn(hook, harness).length > 0));
    const perhaps = may.length > 0 ? alsoIn(may, (other) => [...runsIn(other), ...mayRunIn(other)]) : alsoIn(running, mayRunIn);
    const elsewhere = alsoIn(idle.filter((harness) => copiesIn(hook, harness).length === 0));
    const unchecked = running.includes("claude")
      ? same.get("claude")?.some((other) => uncheckedSkills.has(other.id)) || (unknownSkillHook && hook.sourceKind !== "library" && !isHookFile(hook))
      : uncheckedSkills.has(hook.id);
    // Unread profiles already leave a second run open, and opening the skill's folder alone would not settle that.
    if (unchecked && !twice.harnesses.length && !perhaps.harnesses.length) {
      hook.duplicateStatus = {
        status: "check-incomplete", harnesses: ["claude"], hookIds,
        detail: "Packdeck could not check whether Claude Code loads this hook from a skill in a profile plugin.",
      };
      continue;
    }
    hook.duplicateStatus = twice.harnesses.length > 0
      ? { status: "active-duplicate", harnesses: twice.harnesses, hookIds, detail: `Also active from ${twice.from} in ${twice.harnesses.join(", ")}` }
      : standby.harnesses.length > 0
        ? { status: "standby-duplicate", harnesses: standby.harnesses, hookIds, detail: `Stands by in ${standby.harnesses.join(", ")}, where the same hook is already active from ${standby.from}: runs only if the agent cannot find ${program}` }
        : perhaps.harnesses.length > 0
          ? { status: "possible-duplicate", harnesses: perhaps.harnesses, hookIds, detail: `Packdeck could not read your profiles to tell whether both this hook and the same one from ${perhaps.from} run in ${perhaps.harnesses.join(", ")}` }
          : elsewhere.harnesses.length > 0
            ? { status: "inactive-duplicate", harnesses: elsewhere.harnesses, hookIds, detail: `Not loaded in ${elsewhere.harnesses.join(", ")}, where the same hook is already active from ${elsewhere.from}` }
            : { status: "unique" };
    if (oldCodexCopies.length && twice.harnesses.includes("codex")) {
      const identity = comparedBy(hook, parts.get(hook.id), hookHome(hook).everywhere, hook.matcher);
      const oldSlugs = [...new Set(oldCodexCopies.filter((copy) => sameContent(copy.identity, identity)).map((copy) => copy.slug))];
      if (!oldSlugs.length) continue;
      hook.duplicateStatus.codexCopies = oldSlugs;
      // When the pack is gone, loadedFrom already names the installed copies on the remaining row.
      if (hook.sourceKind === "library" || same.get(readingOf("codex"))?.some((other) => runsIn(other).includes("codex"))) {
        const others = twice.harnesses.filter((id) => id !== "codex");
        const copies = oldSlugs.length === 1 ? `copy of ${oldSlugs[0]}` : `copies of ${oldSlugs.join(", ")}`;
        hook.duplicateStatus.detail = `Codex still loads this hook from its installed ${copies}, which can duplicate another active copy.`
          + (others.length ? ` Also duplicated in ${others.map(agentName).join(", ")}.` : "");
      }
    }
  }
}

// Keep the id used by switches and saved references. Its hash drops quotes and joins arguments, so it cannot tell
// which spelling of a command was tagged. Hash the full declaration without storing its text. Grok rows keep
// relativePath as their source so tags saved before Grok hooks moved to hash-based ids stay attached.
function settingsTagBase(hook: HookRecord, matcher: string): string {
  const isGrok = hook.rootId === "grok" || hook.rootId === "grok-system";
  // makeStableInlineId keeps the original file and event even in the stash, where relativePath is only a basename.
  const stripped = hook.id.replace(/:[0-9a-f]{8}(?::\d+)?$/, "");
  const source = isGrok && hook.rawEvent && stripped.startsWith(`${hook.rootId}:`) && stripped.endsWith(`:${hook.rawEvent}`)
    ? stripped.slice(hook.rootId.length + 1, -(hook.rawEvent.length + 1))
    : isGrok
      ? hook.relativePath
      : stripped;
  return sha256Text(JSON.stringify([
    hook.rootId, source, hook.groupName, hook.rawEvent, matcher, hook.shell,
    hook.kind, hook.command, hook.explicitArgv ? hook.argv : null, hook.url,
  ]));
}

function assignSettingsTagKeys(records: HookRecord[]): void {
  const entries: Array<{
    hook: HookRecord;
    ref?: LegacyHookRef;
    legacyBase: string;
    currentBase: string;
    keptTagKey?: string;
  }> = [];
  const legacyCopies = new Map<string, typeof entries>();
  for (const hook of records) {
    if (hook.storage !== "inline-json" && hook.storage !== "inline-toml" && hook.storage !== "policy") continue;
    const isGrok = hook.rootId === "grok" || hook.rootId === "grok-system";
    if (hook.kind !== "command" && !isGrok) continue;
    const ref = legacyHookRefs.get(hook);
    const currentBase = settingsTagBase(hook, hook.matcher);
    const legacyBase = ref ? settingsTagBase(hook, ref.legacyMatcher) : currentBase;
    const entry = { hook, ref, legacyBase, currentBase };
    entries.push(entry);
    const group = legacyCopies.get(legacyBase) ?? [];
    group.push(entry);
    legacyCopies.set(legacyBase, group);
  }
  // Stashed rows come last in the scan but keep their old occurrence numbers. Count only identical declarations,
  // so inserting a different command with the same legacy hash cannot displace a tag.
  const occurrence = (id: string) => Number(/:[0-9a-f]{8}:(\d+)$/.exec(id)?.[1] ?? 0);
  const reservedTagKeys = new Set<string>();
  for (const [legacyBase, group] of legacyCopies) {
    group.sort((a, b) => occurrence(a.ref?.legacyId ?? a.hook.id) - occurrence(b.ref?.legacyId ?? b.hook.id));
    group.forEach((entry, index) => {
      const slotKey = `hook:settings:${legacyBase}:${index}`;
      reservedTagKeys.add(slotKey);
      if (entry.ref) entry.ref.legacyTagKey = slotKey;
      else entry.keptTagKey = slotKey;
    });
  }
  const nextSlot = new Map<string, number>();
  for (const entry of entries) {
    if (!entry.ref) {
      entry.hook.tagKey = entry.keptTagKey;
      continue;
    }
    let idx = nextSlot.get(entry.currentBase) ?? 0;
    let candidate = `hook:settings:${entry.currentBase}:${idx}`;
    while (reservedTagKeys.has(candidate)) {
      idx += 1;
      candidate = `hook:settings:${entry.currentBase}:${idx}`;
    }
    nextSlot.set(entry.currentBase, idx + 1);
    reservedTagKeys.add(candidate);
    entry.hook.tagKey = candidate;
  }
}

export type UnopenedHookPlugin = (folder: string, error: NodeJS.ErrnoException, contents?: "skills") => void;

type HookScanOptions = Pick<DiscoverOptions, "unopened"> & {
  unopenedPlugins?: UnopenedHookPlugin;
  readSettings?: SettingsReader;
  rejectedAntigravityFile?: AntigravityRejectionReader;
};

// unopened hears of each folder of hooks, or folder inside one that holds a hook, that Packdeck cannot look inside.
// unopenedPlugins hears of an agent's plugins folder, or a profile's plugin, that could not be checked for the hooks an
// agent loads from it. The duplicate check asks about the same folders, so whoever shows that check too names them from
// there.
function scanHookInventory(homes: Homes, home: string, { unopened, unopenedPlugins, readSettings, rejectedAntigravityFile }: HookScanOptions) {
  let rejected: AntigravityHookFileRejection | undefined;
  const records = scanInstalledHooks(homes, home, [], unopened, (issue) => { rejected = issue; });
  if (rejected) {
    const { file, reason } = rejected;
    rejectedAntigravityFile?.(rejected);
    const full = `Antigravity did not load ${file}: ${reason}`;
    // Keep the full diagnosis once at file level so a huge group name is not copied into every row.
    const detail = full.length <= 240
      ? full
      : `Antigravity did not load ${file.length <= 160 ? file : "this file"}; see the file warning for the full reason.`;
    for (const hook of records) {
      if (hook.sourceFile !== file) continue;
      for (const reading of hook.states) {
        if (reading.harness !== "antigravity") continue;
        if (reading.status === "on") reading.status = "not-loaded";
        reading.canToggle = false;
        reading.mode = "read-only";
        reading.detail = detail;
      }
    }
  }
  // Plugin discovery's third argument describes a parent folder, not the kind of hooks being checked.
  const library = scanLibraryHooks(homes, home, records, readSettings, unopenedPlugins && ((folder, error) => unopenedPlugins(folder, error)));
  appendQuarantinedAndStashedHooks(home, records);
  return { records, library };
}

export function scanHooks(homes: Homes, home: string, options?: HookScanOptions): HookRecord[] {
  return readHooks(homes, home, options)();
}

export function readHooks(homes: Homes, home: string, options: HookScanOptions = {}) {
  const { records, library } = scanHookInventory(homes, home, options);
  for (const [folder, error] of library.closedSkills) options.unopenedPlugins?.(folder, error, "skills");
  assignSettingsTagKeys(records);
  return (plan?: HookDedupePlan): HookRecord[] => {
    annotateHookDuplicates(records, library, homes, plan);
    return records;
  };
}

export function scanLoadoutHooks(homes: Homes, home: string, options: HookScanOptions) {
  const { records, library: { loaded, inspected } } = scanHookInventory(homes, home, options);
  return { records, loaded, inspected };
}

// The commands found in the agents' settings, taken where a scan would otherwise read and hash each script to build its
// record. The live watcher asks around every refresh, and needs only where the scripts are.
type FoundCommand = Pick<HookRecord, "kind" | "command" | "argv" | "explicitArgv" | "prompt" | "shell" | "env" | typeof unknownHome | "stashed" | "sourceFile">;
class FoundCommands {
  readonly inSettings: FoundCommand[] = [];
  readonly scriptFiles: string[] = [];
  readonly readBy?: HookReaders[];

  constructor(readBy?: HookReaders[]) {
    this.readBy = readBy;
  }
}

// The agents that read one settings or extension file, or a folder whose entries are hooks, now, whether or not it is there.
// places: what they go through to open the file, or the folder and each link in it. folder: where the folder really is,
// since a hook that is switched off is no longer an entry in it.
interface HookReaders {
  agents: HarnessId[];
  places: string[];
  folder?: string;
  mayReadGrok?: ClosedFolder;
}

function noteReaders(records: HookRecord[] | FoundCommands, at: string, agents: HarnessId[], folder = false, mayReadGrok?: ClosedFolder): void {
  if (Array.isArray(records) || !records.readBy) return;
  const places = linkPlaces(at);
  const entry: HookReaders = folder
    ? { agents, places: [...places, ...linksIn(at).flatMap(linkPlaces)], folder: places.at(-1) }
    : { agents, places };
  if (mayReadGrok) entry.mayReadGrok = mayReadGrok;
  records.readBy.push(entry);
}

export function hookReaders(homes: Homes, home: string): HookReaders[] {
  const readBy: HookReaders[] = [];
  scanInstalledHooks(homes, home, new FoundCommands(readBy));
  return readBy;
}

function hookFileEntries(readBy: HookReaders[], file: string): HookReaders[] {
  const hookFolder = sameSpelling(linkPlaces(path.dirname(file)).at(-1)!);
  const place = path.join(hookFolder, sameSpelling(path.basename(file)));
  return readBy.filter(({ places, folder }) => {
    return (folder !== undefined && sameSpelling(folder) === hookFolder) || places.some((at) => insideRoot(sameSpelling(at), [place]));
  });
}

export function hookReadersAt(readBy: HookReaders[], file: string): Set<HarnessId> {
  return new Set(hookFileEntries(readBy, file).flatMap(({ agents }) => agents));
}

const hookAgentList = new Intl.ListFormat("en-GB");

export interface HookSharedReaders {
  id: string;
  name: string;
  sourceFile: string;
  requestedHarness: HarnessId;
  readers: HarnessId[];
  // Set when an earlier batch step changes this item's live readers (exposing or shadowing a reader), so preflight
  // verifies the starting set while execution verifies the disclosed write-time set.
  initialReaders?: HarnessId[];
}

export type HookSwitchMode =
  | "named"
  | { askShared: true; confirmedReaders?: readonly HarnessId[] };

export interface HookBatchItem {
  id: string;
  enabled: boolean;
  harness?: HarnessId;
  approvalHash?: string;
  confirmedReaders?: readonly HarnessId[];
  confirmedInitialReaders?: readonly HarnessId[];
}

function sameReaders(readers: readonly HarnessId[], confirmed?: readonly HarnessId[]): boolean {
  if (!confirmed) return false;
  const expected = new Set(readers);
  const seen = new Set(confirmed);
  return seen.size === expected.size && [...expected].every((agent) => seen.has(agent));
}

// The readers of this hook's file or folder, or null when the switch changes nothing or holds for harness alone. Looked up
// live: a saved record only names readers from when the hook was switched off, and a link can lead another agent to the
// same file. An agent's own off list, such as Antigravity's enabled or Grok Build's disabled-hooks, holds for that agent
// alone.
function hookFileReaders(readBy: HookReaders[], hook: HookRecord, enabled: boolean, harness: HarnessId): HookReaders[] | null {
  const state = hook.states.find((item) => item.harness === harness);
  if (!state || (state.mode !== "stash" && state.mode !== "quarantine")) return null;
  if (enabled !== Boolean(hook.stashed || hook.quarantined)) return null;
  return hookFileEntries(readBy, hook.sourceFile);
}

// Which agents the app must name before it switches this hook for harness, or null when no other agent reads it.
// A left-out Grok Build counts too: its files can come back, and the switch would then have changed the hook for it unasked.
function sharedHookReaders(readBy: HookReaders[], hook: HookRecord, enabled: boolean, harness: HarnessId): HarnessId[] | null {
  const agents = [...new Set((hookFileReaders(readBy, hook, enabled, harness) ?? []).flatMap(({ agents }) => agents))];
  return agents.every((agent) => agent === harness) ? null : agents;
}

function sharedHookHarness(readBy: HookReaders[], hook: HookRecord, enabled: boolean, harness: HarnessId): string | null {
  const matching = hookFileReaders(readBy, hook, enabled, harness);
  if (!matching) return null;
  const agents = new Set(matching.flatMap(({ agents, mayReadGrok }) => (mayReadGrok ? agents.filter((agent) => agent !== "grok") : agents)));
  if (![...agents].every((agent) => agent === harness)) {
    return `hook ${hook.id} comes from ${hook.sourceFile}, which ${hookAgentList.format(agents)} read${agents.size === 1 ? "s" : ""}, so it cannot be switched for ${harness} alone`;
  }
  const mayReadGrok = matching.find((entry) => entry.mayReadGrok)?.mayReadGrok;
  if (mayReadGrok && harness !== "grok") {
    return `hook ${hook.id} comes from ${hook.sourceFile}, which ${agentName("grok")} may also read (${couldNotOpen(mayReadGrok)}), so it cannot be switched for ${harness} alone`;
  }
  return null;
}

function linksIn(folder: string): string[] {
  try {
    return fs.readdirSync(folder, { withFileTypes: true }).filter((entry) => entry.isSymbolicLink() && !entry.name.startsWith(".")).map(({ name }) => path.join(folder, name));
  } catch {
    return [];
  }
}

// What a refresh looks up for the hooks in the agents' settings and those Packdeck took out of them, to tell equal hooks
// apart, and what the open hook's screen reads again. scripts: each file one would start, whether or not it is there.
// markers: the plugin manifests that, by being there, decide where that screen looks for one named without a full path.
// programFolders: where a program named by its full path is, whose links are resolved. shells: the files that tell whether
// Git Bash is there to start Claude Code's hooks on Windows.
export function hookReads(homes: Homes, home: string): { scripts: string[]; markers: string[]; programFolders: string[]; shells: string[] } {
  const found = new FoundCommands();
  scanInstalledHooks(homes, home, found);
  const takenOut = loadStashedHooks(home).map(({ sourceFile, hookSnapshot }): FoundCommand => ({ ...hookSnapshot, sourceFile, stashed: true }));
  const scripts = new Set(found.scriptFiles);
  const markers = new Set<string>();
  const programFolders = new Set<string>();
  const shells = new Set<string>();
  // Git Bash home expansion emits forward slashes on Windows; swap separators without collapsing ".." past links.
  const onHost = (file: string) => (process.platform === "win32" ? file.replaceAll("/", "\\") : file);
  const hookHome = readHookHome(homes, (file) => { shells.add(onHost(file)); return isPlainFile(file); });
  const blanks = { posixBlanks: process.platform !== "win32" };
  // One settings file can hold many hooks, and what is around it is looked up once for all of them.
  const around = oncePerFile(manifestsAround);
  const realOf = oncePerFile((file) => safeRealPath(file) ?? file);
  const roots = shownSourceRoots(homes, home);
  const shownHome = homeInShownCommand(homes);
  for (const hook of [...found.inSettings, ...takenOut]) {
    if (hook.kind !== "command" || hook.command === undefined) continue;
    // The hook list and the lookup of overlaps each split a one-line command in their own way.
    const { everywhere, claude } = hookHome(hook);
    const ways = hook.explicitArgv && hook.argv ? [hook.argv] : [
      splitShellWords(hook.command.trim()),
      ...[null, everywhere, claude].map((reader) => splitShellWords(homeWrittenOut(hook.command!, reader, blanks), blanks)),
    ];
    for (const words of ways) {
      const script = localScriptPlace(words, path.dirname(hook.sourceFile));
      if (script) scripts.add(onHost(script.file));
      if (words.length > 0 && path.isAbsolute(words[0])) programFolders.add(onHost(path.dirname(words[0])));
    }
    for (const word of Object.values(shownScriptWords(hook, shownHome))) {
      const file = path.isAbsolute(word) ? onHost(word) : path.resolve(shownScriptBase(hook, realOf, around), word);
      // The screen refuses a file outside the agents' folders, such as the installed node a command names by its path.
      if (!fs.existsSync(file) || insideRoot(realOf(file), roots)) scripts.add(file);
      if (!path.isAbsolute(word) && process.platform !== "win32") for (const manifest of around(hook.sourceFile).lookedFor) markers.add(manifest);
    }
  }
  return { scripts: [...scripts], markers: [...markers], programFolders: [...programFolders], shells: [...shells] };
}

function scanInstalledHooks(homes: Homes, home: string, records: HookRecord[], unopened: DiscoverOptions["unopened"], reject?: AntigravityRejectionReader): HookRecord[];
function scanInstalledHooks(homes: Homes, home: string, records: FoundCommands): FoundCommands;
function scanInstalledHooks(homes: Homes, home: string, records: HookRecord[] | FoundCommands, unopened?: DiscoverOptions["unopened"], reject?: AntigravityRejectionReader): HookRecord[] | FoundCommands {
  const seenIds = new Map<string, number>();
  const reservedIds = Array.isArray(records) ? stashedReservedIds(loadStashedHooks(home)) : new Set<string>();
  const resolved = resolveHarnessHomes(homes);
  const { state, error: stateError } = Array.isArray(records) ? readState(home) : { state: { version: 1, files: {}, takeovers: [] } as StateFile, error: undefined };
  const grokDisabledFile = path.join(homes.grok, "disabled-hooks");
  const homeScope = homes.userHome ?? "";
  const grokDisabledState = readGrokDisabledHooksState(homes.grok, homeScope);
  const grokCompatWarnings: DedupeWarning[] = [];
  const grokCompat = readGrokCompatState(path.join(homes.grok, "config.toml"), grokCompatWarnings, homeScope);
  const grokCompatHooks = grokCompatHooksFromScan(homes, grokCompat, grokCompatWarnings);
  let cachedGrokReaderStates: GrokReaderStates | undefined;
  const getGrokReaderStates = () => (cachedGrokReaderStates ??= discoverGrokReaderStates(homes, grokCompatHooks));
  const forReaders = !Array.isArray(records) && records.readBy !== undefined;
  const allowManagedOnly = readAllowManagedHooksOnly(homes, { skipLeftOut: forReaders });
  // Count a left-out ~/.grok (emptied, lost or closed) as a possible reader of Claude Code and Cursor hooks in
  // hookReaders alone so its returning files keep those hooks, without adding Grok states or skipping
  // Grok policy files during scanHooks.
  const grokLeftOut = forReaders ? leftOutAt(homes.grok) : undefined;
  const grokExists = Boolean(grokLeftOut) || isOpenFolder(homes.grok);
  // The live watcher doesn't need plugin records.
  const wantsReaders = Array.isArray(records) || records.readBy !== undefined;

  const claudeHarnesses: HarnessId[] = grokExists && grokCompat.claude.hooks && allowManagedOnly === false
    ? ["claude", "grok"]
    : ["claude"];
  const claudeMayReadGrok = grokLeftOut && claudeHarnesses.includes("grok") ? grokLeftOut : undefined;
  for (const name of ["settings.json", "settings.local.json"]) {
    scanStandardJsonHookFile(path.join(homes.claude, name), {
      rootId: "claude",
      packId: "installed:claude",
      harnesses: claudeHarnesses,
      mayReadGrok: claudeMayReadGrok,
      storage: "inline-json",
      state,
      relativeBase: homes.claude,
      seenIds,
      reservedIds,
      records,
    });
  }

  if (homes.grokSystem) {
    scanTomlHookFile(homes, path.join(homes.grokSystem, "requirements.toml"), {
      rootId: "grok-system",
      packId: "policy:grok-system",
      harness: "grok",
      relativeBase: homes.grokSystem,
      state,
      enforced: true,
      policyReason: "Enforced by system requirements.toml; cannot be disabled",
      seenIds,
      records,
    });
    scanTomlHookFile(homes, path.join(homes.grokSystem, "managed_config.toml"), {
      rootId: "grok-system",
      packId: "policy:grok-system",
      harness: "grok",
      relativeBase: homes.grokSystem,
      state,
      enforced: true,
      policyReason: "Enforced by system managed_config.toml; cannot be disabled",
      seenIds,
      records,
    });
  }

  const userReqFile = path.join(homes.grok, "requirements.toml");
  noteReaders(records, userReqFile, ["grok"]);
  const userReqText = safeReadText(userReqFile, true);
  if (userReqText) {
    const signed = isSignedUserRequirements(homes.grok, userReqFile, userReqText);
    scanTomlHookFile(homes, userReqFile, {
      rootId: "grok",
      packId: signed ? "policy:grok" : "installed:grok",
      harness: "grok",
      relativeBase: homes.grok,
      ...(signed === false ? { grokDisabledPrefix: "requirements/user" as const, grokDisabledState, grokDisabledFile } : {}),
      state,
      stateError,
      enforced: signed === true,
      ...(signed === null ? { allowManagedOnly: null } : {}),
      ...(signed ? { policyReason: "Enforced by signed requirements.toml; cannot be disabled" } : {}),
      seenIds,
      reservedIds,
      records,
    });
  }

  // ~/.grok/managed_config.toml is synced from the organization server and checked against a signature;
  // never rewrite it.
  scanTomlHookFile(homes, path.join(homes.grok, "managed_config.toml"), {
    rootId: "grok",
    packId: "installed:grok",
    harness: "grok",
    relativeBase: homes.grok,
    grokDisabledPrefix: "managed",
    grokDisabledState,
    grokDisabledFile,
    readOnlyReason: "Managed by your organization in ~/.grok/managed_config.toml; Packdeck does not edit this file because sync or signature checks can revert or reject changes",
    state,
    seenIds,
    reservedIds,
    records,
  });

  scanTomlHookFile(homes, path.join(homes.grok, "config.toml"), {
    rootId: "grok",
    packId: "installed:grok",
    harness: "grok",
    relativeBase: homes.grok,
    grokDisabledPrefix: "user",
    grokDisabledState,
    grokDisabledFile,
    suppressedByManagedOnly: true,
    state,
    stateError,
    allowManagedOnly,
    seenIds,
    reservedIds,
    records,
  });

  scanStandaloneHookDirectory(path.join(homes.grok, "hooks"), {
    rootId: "grok",
    packId: "installed:grok",
    harnesses: ["grok"],
    relativeBase: homes.grok,
    grokDir: true,
    grokDisabledState,
    grokDisabledFile,
    grokCompatHooks,
    getGrokReaderStates,
    homes,
    state,
    stateError,
    allowManagedOnly,
    seenIds,
    reservedIds,
    records,
    unopened,
  });

  const codexHooksFile = path.join(homes.codex, "hooks.json");
  const codexHooksBytes = Array.isArray(records) ? safeReadBytes(codexHooksFile) : null;
  const codexParsed = codexHooksBytes ? parseJsonOrJsonc(codexHooksBytes.toString("utf8")) : null;
  const codexBefore = Array.isArray(records) ? records.length : 0;
  scanStandardJsonHookFile(codexHooksFile, {
    rootId: "codex",
    packId: "installed:codex",
    harnesses: ["codex"],
    storage: "inline-json",
    state,
    relativeBase: homes.codex,
    seenIds,
    reservedIds,
    records,
    ...(codexParsed ? { parsed: codexParsed } : {}),
  });
  if (Array.isArray(records) && records.length > codexBefore && (!codexHooksBytes || !codexAcceptsHooksJson(codexHooksBytes))) {
    for (let i = codexBefore; i < records.length; i += 1) refusedCodexHooks.add(records[i]);
  }
  scanTomlHookFile(homes, path.join(homes.codex, "config.toml"), {
    rootId: "codex",
    packId: "installed:codex",
    harness: "codex",
    relativeBase: homes.codex,
    state,
    seenIds,
    reservedIds,
    records,
  });
  scanStandaloneHookDirectory(path.join(homes.codex, "hooks"), {
    rootId: "codex",
    packId: "installed:codex",
    harnesses: ["codex"],
    relativeBase: homes.codex,
    state,
    seenIds,
    reservedIds,
    records,
    unopened,
  });

  // Antigravity does not discover hooks in the sibling hooks/ directory.
  scanAntigravityHooksJson(path.join(homes.gemini, "hooks.json"), homes.gemini, state, seenIds, reservedIds, records, reject, stateError);

  if (wantsReaders) scanPiExtensions(resolved.pi, state, records, unopened, stateError);

  scanStandardJsonHookFile(path.join(resolved.copilot, "hooks.json"), {
    rootId: "copilot",
    packId: "installed:copilot",
    harnesses: ["copilot"],
    storage: "inline-json",
    state,
    relativeBase: resolved.copilot,
    seenIds,
    reservedIds,
    records,
  });
  scanStandaloneHookDirectory(path.join(resolved.copilot, "hooks"), {
    rootId: "copilot",
    packId: "installed:copilot",
    harnesses: ["copilot"],
    relativeBase: resolved.copilot,
    state,
    seenIds,
    reservedIds,
    records,
    unopened,
  });

  for (const [rootId, dir] of [
    ["kimi", resolved.kimi],
    ["kimi-code", resolved.kimiCode],
  ] as const) {
    scanTomlHookFile(homes, path.join(dir, "config.toml"), {
      rootId,
      packId: `installed:${rootId}`,
      harness: "kimi",
      relativeBase: dir,
      state,
      seenIds,
      reservedIds,
      records,
    });
    scanStandaloneHookDirectory(path.join(dir, "hooks"), {
      rootId,
      packId: `installed:${rootId}`,
      harnesses: ["kimi"],
      relativeBase: dir,
      state,
      seenIds,
      reservedIds,
      records,
      unopened,
    });
  }

  for (const name of ["opencode.json", "opencode.jsonc"]) {
    scanStandardJsonHookFile(path.join(resolved.opencode, name), {
      rootId: "opencode",
      packId: "installed:opencode",
      harnesses: ["opencode"],
      storage: "inline-json",
      state,
      relativeBase: resolved.opencode,
      seenIds,
      reservedIds,
      records,
    });
  }
  if (wantsReaders) scanOpenCodePlugins(resolved.opencode, records, unopened);

  const cursorHarnesses: HarnessId[] = grokExists && grokCompat.cursor.hooks && allowManagedOnly === false
    ? ["cursor", "grok"]
    : ["cursor"];
  const cursorMayReadGrok = grokLeftOut && cursorHarnesses.includes("grok") ? grokLeftOut : undefined;
  scanStandardJsonHookFile(path.join(resolved.cursor, "hooks.json"), {
    rootId: "cursor",
    packId: "installed:cursor",
    harnesses: cursorHarnesses,
    mayReadGrok: cursorMayReadGrok,
    storage: "inline-json",
    state,
    relativeBase: resolved.cursor,
    seenIds,
    reservedIds,
    records,
  });
  scanStandaloneHookDirectory(path.join(resolved.cursor, "hooks"), {
    rootId: "cursor",
    packId: "installed:cursor",
    harnesses: cursorHarnesses,
    mayReadGrok: cursorMayReadGrok,
    relativeBase: resolved.cursor,
    state,
    seenIds,
    reservedIds,
    records,
    unopened,
  });

  if (unopened) {
    // Neither folder lists a hook here. The first usually holds the scripts that Claude Code's settings start, which are
    // only opened by name, and the duplicate check lists the second.
    const scripts = path.join(homes.claude, "hooks");
    const error = closedBy(scripts);
    if (error) unopened(scripts, error);
    folderEntries(path.join(resolved.opencode, "hooks"), unopened);
  }

  return records;
}

export interface HookToggleResult {
  hook: HookRecord;
  undoHarness?: HarnessId;
  changed: boolean;
  effects: string[];
  notices: string[];
  // What the agents' own programs answered when this switch published the saved profiles again.
  commands?: ApplyReport["commands"];
  // Present when a single-agent switch in the app would affect another agent and needs explicit confirmation first.
  needsConfirmation?: HookSharedReaders;
}

export interface HooksToggleManyResult {
  hooks: HookRecord[];
  changed: boolean;
  changedTargets: { id: string; harness?: HarnessId; enabled: boolean }[];
  effects: string[];
  notices: string[];
  commands?: ApplyReport["commands"];
  needsConfirmation?: HookSharedReaders[];
  // Beside needsConfirmation: the items the confirmed switch will pass over, so the person is not told they will switch.
  leftOut?: HookLeftOut[];
}

export interface HookLeftOut {
  id: string;
  harness?: HarnessId;
  why: string;
}

export function toggleHook(
  home: string,
  options: ApplyOptions,
  id: string,
  enabled: boolean,
  harness?: HarnessId,
  libraryOps?: {
    allowPart: (partId: string, hash: string) => { effects: string[] };
    denyPart: (partId: string) => { effects: string[] };
    approvalHash?: string;
  },
  mode?: HookSwitchMode,
): HookToggleResult {
  const destination = publicationHome(home);
  const result = switchHook(destination, options, id, enabled, harness, libraryOps, mode);
  return {
    ...result,
    hook: publicHookRecord(result.hook),
    ...(ownHookSwitched(result) && destination.current() ? withProfiles(home, options, result.effects) : {}),
  };
}

// A pack's hook is switched by its yes, which writes the profiles itself.
const ownHookSwitched = ({ changed, hook }: HookToggleResult) => changed && hook.sourceKind !== "library";

const legacySharedRestore = (hook: HookRecord, enabled: boolean) => enabled && hook.rootId === "agents" && (hook.stashed || hook.quarantined);
const sharedRestoreNotice = ({ id, sourceFile }: HookRecord) =>
  `Restored hook ${visible(JSON.stringify(id))} to ${visible(JSON.stringify(sourceFile))}. It is not listed as an active hook.`;

function withProfiles(home: string, options: ApplyOptions, effects: string[]): Pick<HookToggleResult, "effects" | "commands"> {
  const after = applyAfterHookSwitch(home, options);
  return { effects: [...new Set([...effects, ...after.effects])], commands: after.commands };
}

const libraryHookHarness = (id: string, harness: HarnessId) => `library hook ${id} has one yes for every agent, so it cannot be switched for ${harness} alone`;
const libraryHookNeedsYes = ({ id, approvalHash }: HookRecord) =>
  `library hook ${id} requires explicit hash-bound approval (hash ${approvalHash}); approve it in a terminal with packdeck parts allow ${id} or via packdeck.part.allow`;

function nativeHook(hook: HookRecord, harness: HarnessId): NativeHook {
  if (hook.groupName && harness === "antigravity") return { agent: harness, name: hook.groupName };
  if (hook.grokHookName && harness === "grok") return { agent: harness, name: hook.grokHookName };
  if (harness === "pi" && hook.storage === "extension") return { agent: harness, name: hook.sourceFile };
  throw new PackdeckError(`unsupported native toggle for hook ${hook.id}`, "REFUSED");
}

function hookMove(hook: HookRecord): QuarantineEntityInput {
  return {
    entityKind: "hook",
    id: hook.id,
    harness: hook.harnesses[0],
    harnesses: [...hook.harnesses],
    rootId: hook.rootId,
    packId: hook.packId,
    relativePath: hook.relativePath,
    name: hook.name,
    targetPath: hook.sourceFile,
    metadata: {
      hookKind: hook.kind,
      event: hook.event,
      matcher: hook.matcher,
      command: hook.command,
      argv: hook.argv,
      url: hook.url,
      timeout: hook.timeout,
      failClosed: hook.failClosed,
      ...(hook.onFailure !== undefined ? { onFailure: hook.onFailure } : {}),
      ...(hook.async ? { async: true } : {}),
      ...(hook.asyncRewake ? { asyncRewake: true } : {}),
    },
  };
}

function switchHook(
  destination: ReturnType<typeof publicationHome>,
  options: ApplyOptions,
  id: string,
  enabled: boolean,
  harness?: HarnessId,
  libraryOps?: {
    allowPart: (partId: string, hash: string) => { effects: string[] };
    denyPart: (partId: string) => { effects: string[] };
    approvalHash?: string;
  },
  // "named" refuses a shared single-agent switch for the CLI; askShared returns needsConfirmation for the app until
  // every current reader is confirmed. The app's main switch omits mode and switches for all reading agents directly.
  mode?: HookSwitchMode,
  step?: { onUndo?: (undo: HookUndo) => void; onShared?: (shared: HookSharedReaders) => void },
): HookToggleResult {
  destination.check();
  const home = destination.configured;
  const readBack = () => scanHooks(options.homes, destination.forRead()).find((item) => item.id === id);
  const closed = leftOutSwitch(options.homes, id, harness);
  if (closed) throw new PackdeckError(`${couldNotOpen(closed)}, so it cannot switch ${leftOutItem(options.homes, id) ? "the hooks in it" : `hooks for ${agentName("grok")}`}`, closedFolderCliCode(closed));
  const hooks = scanHooks(options.homes, home);
  const hook = hooks.find((item) => item.id === id);
  if (!hook) throw missingHookError(hooks, id);

  if (hook.enforced) {
    throw new PackdeckError(
      hook.policyReason ?? `hook ${hook.name} is enforced by policy and cannot be toggled`,
      "REFUSED",
    );
  }

  // Library hooks enforce PACK-37 hash-bound approvals strictly.
  if (hook.sourceKind === "library") {
    // A library hook has one hash-bound yes across all agents; passing over a named agent would change every agent.
    if (harness !== undefined) {
      throw new PackdeckError(`${libraryHookHarness(hook.id, harness)}; nothing was changed`, "REFUSED");
    }
    if (enabled) {
      if (hook.refused) {
        throw new PackdeckError(`the ${hook.name} cannot be switched on: ${hook.refused}`, "REFUSED");
      }
      if (hook.approvalStatus === "allowed") {
        return { hook, changed: false, effects: [], notices: [] };
      }
      if (!libraryOps?.approvalHash) {
        throw new PackdeckError(libraryHookNeedsYes(hook), "REFUSED");
      }
      if (libraryOps.approvalHash !== hook.approvalHash) {
        throw new PackdeckError(
          `library hook ${hook.id} hash mismatch (expected ${hook.approvalHash}); list hooks again before approving`,
          "CONFLICT",
        );
      }
      const res = libraryOps.allowPart(hook.id, libraryOps.approvalHash);
      const refreshed = readBack() ?? hook;
      return { hook: refreshed, changed: true, effects: res.effects, notices: [] };
    }
    const hasStandingApproval = loadApprovals(home).some((approval) => approval.id === hook.id);
    if (!hasStandingApproval && hook.approvalStatus !== "allowed" && hook.approvalStatus !== "changed" && hook.approvalStatus !== "still-active") {
      return { hook, changed: false, effects: [], notices: [] };
    }
    if (!libraryOps) {
      throw new PackdeckError(`cannot revoke library hook ${hook.id} without library approval handler`, "REFUSED");
    }
    const res = libraryOps.denyPart(hook.id);
    const refreshed = readBack() ?? hook;
    return { hook: refreshed, changed: true, effects: res.effects, notices: [] };
  }

  const targetState = harness
    ? hook.states.find((s) => s.harness === harness)
    : hook.states[0];
  if (!targetState) {
    throw new PackdeckError(`hook ${hook.id} does not apply to harness ${harness}`, "REFUSED");
  }
  if (!targetState.canToggle || targetState.mode === "read-only") {
    throw new PackdeckError(
      targetState.detail ?? `hook ${hook.name} cannot be toggled for ${targetState.harness}`,
      hookStateErrorCodes.get(targetState) ?? "REFUSED",
    );
  }
  if (harness && mode) {
    const readBy = hookReaders(options.homes, home);
    if (mode === "named") {
      const shared = sharedHookHarness(readBy, hook, enabled, harness);
      if (shared) throw new PackdeckError(`${shared}; nothing was changed`, "REFUSED");
    } else {
      const readers = sharedHookReaders(readBy, hook, enabled, harness);
      if (readers) {
        const shared: HookSharedReaders = {
          id: hook.id,
          name: hook.name,
          sourceFile: hook.sourceFile,
          requestedHarness: harness,
          readers,
        };
        if (!sameReaders(readers, mode.confirmedReaders)) {
          return { hook, changed: false, effects: [], notices: [], needsConfirmation: shared };
        }
        step?.onShared?.(shared);
      }
    }
  }

  const allowRoots = options.allowRoots;
  let changed = false;
  let effects: string[] = [];
  const notices: string[] = [];

  if (targetState.mode === "config" || targetState.mode === "disabled-hooks") {
    const own = nativeHook(hook, targetState.harness);
    const expectedSourceText = enabled && own.agent === "grok" ? safeReadText(hook.sourceFile) : undefined;
    const confirmNative = enabled && own.agent === "grok"
      ? (agent: NativeHook["agent"]) => {
          if (agent !== "grok") return;
          const unsafe = grokDisabledLineSafetyReason(options.homes, hook, own.name, { expectedSourceText });
          if (unsafe) throw new PackdeckError(unsafe.message, unsafe.code);
        }
      : undefined;
    ({ changed, effects } = switchNativeHooks(home, options, [own], enabled, confirmNative));
  } else if (targetState.mode === "quarantine") {
    const move = checkedMove(home, hookMove(hook), { enabled, quarantined: hook.quarantined }, allowRoots);
    if (!move) return { hook, changed: false, effects: [], notices: [] };
    const undo = move();
    if (undo) step?.onUndo?.(undo);
    changed = true;
    effects = [...new Set(hook.harnesses.map(harnessReloadLine).filter((line): line is string => line !== null))];
  } else if (targetState.mode === "stash") {
    if (enabled) {
      if (!hook.stashed) {
        return { hook, changed: false, effects: [], notices: [] };
      }
      const { undo } = unstashInlineHookWithUndo(home, hook.id, allowRoots, options.beforeWrite, options.homes);
      step?.onUndo?.(undo);
      changed = true;
      effects = [...new Set(hook.harnesses.map(harnessReloadLine).filter((line): line is string => line !== null))];
    } else {
      if (hook.stashed) {
        return { hook, changed: false, effects: [], notices: [] };
      }
      const { undo } = stashInlineHookWithUndo(home, hook, allowRoots, options.beforeWrite, options.homes);
      step?.onUndo?.(undo);
      changed = true;
      effects = [...new Set(hook.harnesses.map(harnessReloadLine).filter((line): line is string => line !== null))];
    }
  }

  const refreshed = readBack();
  if (!refreshed && changed && legacySharedRestore(hook, enabled)) {
    const { stashed, quarantined, ...restored } = hook;
    return {
      hook: { ...restored, harnesses: [], states: [] },
      changed,
      effects: [],
      notices: [sharedRestoreNotice(hook)],
    };
  }
  const current = refreshed ?? hook;
  // Only a switch that works the same way reverses this one. An agent can put a hook back into a file it no longer reads,
  // or whose hooks it has its own off list for.
  const reversing = current.states.filter((state) => state.mode === targetState.mode && state.canToggle);
  const undoHarness = (reversing.find((state) => state.harness === harness) ?? reversing[0])?.harness;
  return { hook: current, changed, effects, notices, undoHarness };
}

export function toggleHooksMany(
  home: string,
  options: ApplyOptions,
  items: HookBatchItem[],
  libraryOps?: {
    allowPart: (partId: string, hash: string) => { effects: string[] };
    denyPart: (partId: string) => { effects: string[] };
  },
  mode?: { askShared: true },
): HooksToggleManyResult {
  const destination = publicationHome(home);
  const open: HookBatchItem[] = [];
  const leftOut: HookLeftOut[] = [];
  for (const item of items) {
    const closed = leftOutSwitch(options.homes, item.id, item.harness);
    if (closed) leftOut.push({ id: item.id, harness: item.harness, why: couldNotOpen(closed) });
    else open.push(item);
  }
  const targets = open.length ? open : items;
  const collectShared = (hooks: HookRecord[]) => {
    const readBy = hookReaders(options.homes, destination.forRead());
    const shared: HookSharedReaders[] = [];
    let needsAsk = false;
    for (let index = 0; index < targets.length; index += 1) {
      const item = targets[index]!;
      if (item.harness === undefined) continue;
      const hook = hooks.find((candidate) => candidate.id === item.id);
      if (!hook || hook.enforced || hook.sourceKind === "library") continue;
      const targetState = hook.states.find((state) => state.harness === item.harness);
      if (!targetState || !targetState.canToggle || targetState.mode === "read-only") continue;
      const readers = sharedHookReaders(readBy, hook, item.enabled, item.harness);
      // Compare each item's current starting readers against its confirmed starting set: a mid-batch reader change
      // carries confirmedInitialReaders, while any starting-reader mismatch re-prompts before earlier hooks mutate as
      // long as a shared target remains.
      const starting: HarnessId[] = readers ?? [item.harness];
      const expected = index > 0 && item.confirmedInitialReaders !== undefined
        ? item.confirmedInitialReaders
        : item.confirmedReaders;
      if (readers || item.confirmedReaders !== undefined || item.confirmedInitialReaders !== undefined) {
        if (item.confirmedReaders === undefined || !sameReaders(starting, expected)) {
          needsAsk = true;
        }
      }
      if (readers) {
        shared.push({
          id: hook.id,
          name: hook.name,
          sourceFile: hook.sourceFile,
          requestedHarness: item.harness,
          readers,
        });
      }
    }
    return { shared, needsAsk };
  };
  // Refuse a single-agent switch on any pack hook before mutating earlier items, so a batch naming one changes nothing.
  if (items.some((item) => item.harness !== undefined)) {
    const hooks = scanHooks(options.homes, home);
    for (const item of items) {
      if (item.harness === undefined) continue;
      const hook = hooks.find((candidate) => candidate.id === item.id);
      if (hook?.sourceKind === "library") {
        throw new PackdeckError(`${libraryHookHarness(hook.id, item.harness)}; nothing was changed`, "REFUSED");
      }
    }
    // Check shared readers across the whole batch before mutating any earlier single-agent item. With every item left out
    // there is nothing to confirm, and the switch below refuses, naming the folder.
    if (mode?.askShared && open.length) {
      const { shared, needsAsk } = collectShared(hooks);
      if (needsAsk && shared.length > 0) {
        return { hooks: hooks.map(publicHookRecord), changed: false, changedTargets: [], effects: [], notices: [], needsConfirmation: shared, leftOut };
      }
    }
  }
  const done: HookToggleResult[] = [];
  const switched: Array<{ result: HookToggleResult; undo?: HookUndo }> = [];
  const observed: HookSharedReaders[] = [];
  const settle = () => {
    const effects = [...new Set(done.flatMap((item) => item.effects))];
    const settled: Pick<HookToggleResult, "effects" | "commands"> = done.some(ownHookSwitched) && destination.current() ? withProfiles(home, options, effects) : { effects };
    return { ...settled, notices: [...new Set(done.flatMap((item) => item.notices))] };
  };
  try {
    for (const item of targets) {
      const itemMode = mode?.askShared && item.harness !== undefined
        ? { askShared: true as const, ...(item.confirmedReaders !== undefined ? { confirmedReaders: item.confirmedReaders } : {}) }
        : undefined;
      let stepUndo: HookUndo | undefined;
      let stepShared: HookSharedReaders | undefined;
      const res = switchHook(
        destination,
        options,
        item.id,
        item.enabled,
        item.harness,
        libraryOps ? { ...libraryOps, ...(item.approvalHash ? { approvalHash: item.approvalHash } : {}) } : undefined,
        itemMode,
        mode?.askShared
          ? {
              onUndo: (undo) => { stepUndo = undo; },
              onShared: (shared) => { stepShared = shared; },
            }
          : undefined,
      );
      if (res.needsConfirmation) {
        // An earlier switch in this batch (e.g. a Pi index.ts/index.js fallback gaining or losing a reader) or an
        // outside change altered the live readers before this write. Reverse earlier switches with their checked undo
        // closures so hand edits stay intact.
        const stuck: string[] = [];
        const remaining: HookToggleResult[] = [];
        const restoredFiles: RestoredFiles = new Map();
        for (const prev of [...switched].reverse()) {
          if (!prev.result.changed) continue;
          if (!prev.undo) {
            stuck.push(`${prev.result.hook.name} (${prev.result.hook.sourceFile}: no exact undo available)`);
            remaining.push(prev.result);
            continue;
          }
          try {
            destination.check();
            prev.undo(restoredFiles);
          } catch (failure) {
            const why = failure instanceof Error ? failure.message : String(failure);
            stuck.push(`${prev.result.hook.name} (${why})`);
            remaining.push(prev.result);
          }
        }
        if (stuck.length > 0) {
          done.length = 0;
          done.push(...remaining.reverse());
          const names = hookAgentList.format(res.needsConfirmation.readers);
          throw new PackdeckError(
            `Stopped before switching ${res.needsConfirmation.name} (${res.needsConfirmation.sourceFile}) because ${names} now read${res.needsConfirmation.readers.length === 1 ? "s" : ""} it; could not safely undo earlier switch${stuck.length === 1 ? "" : "es"}: ${stuck.reverse().join("; ")}`,
            "CONFLICT",
          );
        }
        const restored = scanHooks(options.homes, destination.forRead());
        const keyOf = (id: string, harness: HarnessId) => `${id}\0${harness}`;
        const atRest = new Map(collectShared(restored).shared.map((entry) => [keyOf(entry.id, entry.requestedHarness), entry]));
        const nextByKey = new Map(atRest);
        // Keep the actual readers observed at each write in readers and the restored-disk starting readers in
        // initialReaders so both newly exposed and shadowed mid-batch fallbacks complete without relaxing either check.
        for (const seen of [...observed, res.needsConfirmation]) {
          const key = keyOf(seen.id, seen.requestedHarness);
          const starting: HarnessId[] = atRest.get(key)?.readers ?? [seen.requestedHarness];
          nextByKey.set(key, sameReaders(starting, seen.readers) ? (atRest.get(key) ?? seen) : { ...seen, initialReaders: starting });
        }
        const nextShared = [...new Set(items.flatMap((batchItem) => (batchItem.harness !== undefined ? [keyOf(batchItem.id, batchItem.harness)] : [])))]
          .map((key) => nextByKey.get(key))
          .filter((entry): entry is HookSharedReaders => entry !== undefined);
        return { hooks: restored.map(publicHookRecord), changed: false, changedTargets: [], effects: [], notices: [], needsConfirmation: nextShared, leftOut };
      }
      done.push(res);
      if (mode?.askShared) {
        switched.push({ result: res, undo: stepUndo });
        if (stepShared) observed.push(stepShared);
      }
    }
  } catch (error) {
    // The hooks switched before this one stay switched, so the profiles must match them, and no report follows to say what
    // those switches left to do.
    const { effects, notices, commands = [] } = settle();
    const said = [...effects, ...notices, ...commands.filter(({ code }) => code !== 0).map(({ command, stderr, stdout }) => `${command} failed: ${stderr || stdout}`)];
    if (said.length > 0 && error instanceof Error) error.message += `; ${said.join("; ")}`;
    throw error;
  }
  const settled = settle();
  const changedTargets = done.flatMap((result, index) => {
    if (!ownHookSwitched(result) || !result.undoHarness) return [];
    const { id, enabled } = targets[index]!;
    return [{ id, harness: result.undoHarness, enabled }];
  });
  return { hooks: scanHooks(options.homes, destination.forRead()).map(publicHookRecord), changed: done.some((item) => item.changed), changedTargets, ...settled };
}

// Takes these hooks out of one settings file or puts them back, in an order that keeps the place each of the others is
// recorded at: out from the last to the first, and back in from the one taken out last. refuse is told each that cannot be.
function stashSwitchOf(
  home: string,
  place: string,
  text: string | null,
  hooks: HookRecord[],
  enabled: boolean,
  refuse: (id: string, error: unknown) => void,
  homes?: Homes,
  batchPlan?: GrokBatchPlan,
): StashSwitch {
  const entries: StashedHookEntry[] = [];
  const steps: StashSwitchStep[] = [];
  let next = text;
  const allStashed = readStashedHooksStrict(home);
  const stashedEntries = enabled
    ? allStashed.filter(({ id }) => hooks.some((hook) => hook.id === id)).reverse()
    : [];
  const trackedLines = stashedEntries.flatMap(savedGrokDisabledLines);
  let grokGuard: GrokGuardSnapshot | undefined;
  let guardError: unknown;
  try {
    grokGuard = captureGrokGuardSnapshot(homes, hooks[0].sourceFile, trackedLines, batchPlan);
  } catch (error) {
    guardError = error;
  }
  if (enabled) {
    const processedIds = new Set<string>();
    for (const entry of stashedEntries) {
      try {
        if (guardError) throw guardError;
        const remainingStashed = allStashed.filter((item) => !processedIds.has(item.id));
        const restored = putHookBack(entry, next, remainingStashed);
        const savedLines = savedGrokDisabledLines(entry);
        assertGrokDisabledHooksUnshifted(grokGuard, next, restored.text, true, restored.mutation, savedLines);
        steps.push({ entryId: entry.id, before: next, after: restored.text, mutation: restored.mutation, savedDisabledLines: savedLines });
        next = restored.text;
        entries.push(entry);
        processedIds.add(entry.id);
      } catch (error) {
        refuse(entry.id, error);
      }
    }
  } else {
    // Two agents whose folders are linked list one entry under two ids, and taking it out twice would take its neighbor.
    const taken = new Map<string, string>();
    const at = ({ rawEvent, event, groupIndex = 0, hookIndex = 0 }: HookRecord) => JSON.stringify([rawEvent ?? event, groupIndex, hookIndex]);
    const eventRank = new Map<string, number>();
    if (text && hooks[0]?.storage === "inline-json") {
      const parsed = parseJsonOrJsonc(text);
      if (parsed && isRecord(parsed.value) && isRecord(parsed.value.hooks)) {
        Object.keys(parsed.value.hooks).forEach((key, index) => eventRank.set(key, index));
      }
    }
    const rankOf = (hook: HookRecord) => eventRank.get(hook.rawEvent ?? hook.event) ?? -1;
    const order = (a: HookRecord, b: HookRecord) =>
      rankOf(b) - rankOf(a) || (b.groupIndex ?? 0) - (a.groupIndex ?? 0) || (b.hookIndex ?? 0) - (a.hookIndex ?? 0);
    for (const hook of [...hooks].sort(order)) {
      try {
        const same = taken.get(at(hook));
        if (same) throw new PackdeckError(`it is the same entry of ${place} as ${same}; name only one of them`, "REFUSED");
        taken.set(at(hook), hook.id);
        if (guardError) throw guardError;
        const out = takeHookOut(hook, place, next ?? "");
        attachExpectedOccurrenceCount(out.entry, next ?? "", allStashed, entries);
        const { grokDisabledLines } = assertGrokDisabledHooksUnshifted(grokGuard, next, out.text, false, out.mutation);
        if (grokDisabledLines && grokDisabledLines.length > 0) {
          out.entry.grokDisabledLine = grokDisabledLines[0];
          if (grokDisabledLines.length > 1) out.entry.grokDisabledLines = grokDisabledLines;
        }
        steps.push({ entryId: out.entry.id, before: next, after: out.text, mutation: out.mutation, savedDisabledLines: savedGrokDisabledLines(out.entry) });
        next = out.text;
        entries.push(out.entry);
      } catch (error) {
        refuse(hook.id, error);
      }
    }
  }
  return { sourceFile: hooks[0].sourceFile, place, text: [text, next], entries, enabled, grokGuard, steps };
}

// Throws when the list shows a hook as on only because the file that would switch it off could not be read.
function checkNativeHookIsOn(_hook: HookRecord, { agent }: NativeHook, homes: Homes): void {
  if (agent === "pi") {
    const file = path.join(resolveHarnessHomes(homes).pi, "settings.json");
    if (fs.statSync(file, { throwIfNoEntry: false })) JSON.parse(fs.readFileSync(file, "utf8"));
  }
}

// Unlike a selection in the app, a command names every id it expects the exit status to cover. Check them all under the
// write lock before switching even the first one. refreshCopies writes the plugins and the agents' copies again without
// the pack hooks whose yes was taken back; it never throws.
export function switchNamedHooks(
  home: string,
  options: ApplyOptions,
  ids: string[],
  enabled: boolean,
  harness: HarnessId | undefined,
  refreshCopies: (kept: Approval[], withdrawn: Approval[], destination: ReturnType<typeof publicationHome>) => { effects: string[] },
): { hooks: HookRecord[]; changed: boolean; effects: string[]; notices: string[]; commands?: ApplyReport["commands"] } {
  const destination = publicationHome(home);
  const hooks = scanHooks(options.homes, home);
  const approvals = loadApprovals(destination.base);
  const { allowRoots } = options;
  const reasons: string[] = [];
  const codes: Array<CliErrorCode | undefined> = [];
  const moves: SwitchStep[] = [];
  const native: Array<{ id: string; hook: NativeHook; record: HookRecord; expectedSourceText?: string | null }> = [];
  const inline = new Map<string, { text: string | null; hooks: HookRecord[] }>();
  const withdrawn = new Set<string>();
  const moved: HookRecord[] = [];
  const readBy = harness ? hookReaders(options.homes, home) : [];
  const refuse = (id: string, error: unknown, fallback?: CliErrorCode) => {
    reasons.push(`${id} cannot be switched${harness ? ` for ${harness}` : ""}: ${error instanceof Error ? error.message : String(error)}`);
    codes.push(cliCodeOf(error) ?? fallback);
  };
  for (const id of new Set(ids)) {
    const closed = leftOutSwitch(options.homes, id, harness);
    if (closed) {
      refuse(id, couldNotOpen(closed), closedFolderCliCode(closed));
      continue;
    }
    const hook = hooks.find((item) => item.id === id);
    if (!hook) {
      const missing = missingHookError(hooks, id);
      reasons.push(missing.message);
      codes.push(missing.cliCode);
      continue;
    }
    if (hook.sourceKind === "library") {
      // A pack's hook is switched by its yes, and a command here never gives one: that takes the hash the person was shown.
      if (harness) {
        reasons.push(libraryHookHarness(id, harness));
        codes.push("REFUSED");
      } else if (enabled && hook.refused) refuse(id, hook.refused, "REFUSED");
      else if (enabled && hook.approvalStatus !== "allowed") {
        reasons.push(libraryHookNeedsYes(hook));
        codes.push("REFUSED");
      } else if (!enabled && approvals.some((approval) => approval.id === id)) withdrawn.add(id);
      else if (!enabled && hook.approvalStatus === "still-active") refuse(id, `no yes recorded for ${id}`, "REFUSED");
      continue;
    }
    const state = harness ? hook.states.find((item) => item.harness === harness) : hook.states[0];
    if (!state) {
      reasons.push(harness ? `${id} is not loaded by ${harness}` : `no agent Packdeck found on this computer reads ${id}`);
      codes.push("REFUSED");
      continue;
    }
    try {
      const on = state.status === "on";
      if (!state.canToggle || state.mode === "read-only") {
        if (enabled ? on : state.status === "off-external" || state.status === "off-packdeck") continue;
        throw new PackdeckError(state.detail ?? "Packdeck cannot switch it", hookStateErrorCodes.get(state) ?? "REFUSED");
      }
      const shared = harness && sharedHookHarness(readBy, hook, enabled, harness);
      if (shared) {
        reasons.push(shared);
        codes.push("REFUSED");
        continue;
      }
      if (state.mode === "quarantine") {
        const run = checkedMove(home, hookMove(hook), { enabled, quarantined: hook.quarantined }, allowRoots);
        if (!run) continue;
        moves.push({ id, run });
        moved.push(hook);
      } else if (state.mode === "stash") {
        if (enabled !== Boolean(hook.stashed)) continue;
        if (enabled) refuseLeftOut(hook.sourceFile);
        const place = settingsPlace(hook.sourceFile, allowRoots);
        const info = fs.lstatSync(place, { throwIfNoEntry: false });
        if (!info && !enabled) throw new PackdeckError(`${hook.sourceFile} no longer exists; rescan hooks and try again`, "CONFLICT");
        assertPlainWritableSettingsTarget(place, info);
        const file = inline.get(place) ?? { text: info ? fs.readFileSync(place, "utf8") : null, hooks: [] };
        file.hooks.push(hook);
        inline.set(place, file);
        moved.push(hook);
      } else {
        const own = nativeHook(hook, state.harness);
        if (enabled) checkNativeHookIsOn(hook, own, options.homes);
        if (enabled === on) continue;
        checkNativeHook(home, options, own, enabled);
        native.push({
          id,
          hook: own,
          record: hook,
          ...(enabled && own.agent === "grok" ? { expectedSourceText: safeReadText(hook.sourceFile) } : {}),
        });
      }
    } catch (error) {
      refuse(id, error);
    }
  }
  const batchCreated = enabled
    ? new Set([...inline.entries()].filter(([, { text }]) => text === null).map(([place]) => place))
    : undefined;
  const batchCreatedPlaces = batchCreated && batchCreated.size > 0 ? batchCreated : undefined;
  const batchPlan: GrokBatchPlan | undefined = batchCreatedPlaces
    ? (() => {
        const compatHooks = readGrokCompatHooksState(options.homes);
        const beforeStates = discoverGrokReaderStates(options.homes, compatHooks);
        const plannedStates = discoverGrokReaderStates(options.homes, compatHooks, batchCreatedPlaces);
        const disabledNames = readGrokDisabledHooksState(options.homes.grok, options.homes.userHome).names;
        const preflightOffOccurrences = capturePreflightOffOccurrences(beforeStates, disabledNames);
        return { compatHooks, createdPlaces: batchCreatedPlaces, beforeStates, plannedStates, disabledNames, preflightOffOccurrences };
      })()
    : undefined;
  // Evaluate every file in the batch against the complete planned reader table so a combined restore is not refused
  // by a partial single-file view, then isolate attribution only when a redirection failure occurs.
  const stash = [...inline].map(([place, { text, hooks }]) =>
    stashSwitchOf(home, place, text, hooks, enabled, refuse, options.homes, batchPlan),
  );
  if (batchPlan) {
    const disabledFile = path.join(options.homes.grok, "disabled-hooks");
    const restoringFiles = stash.filter((file) => file.text[0] === null);
    const idsOf = (file: StashSwitch) =>
      file.entries.length > 0 ? file.entries.map(({ id }) => id) : (inline.get(file.place)?.hooks.map(({ id }) => id) ?? []);
    const combinedIds = restoringFiles.flatMap(idsOf);
    const combinedSources = restoringFiles.map((file) => file.sourceFile).join(", ");
    try {
      assertRestoreDoesNotRedirectOtherReaders(
        options.homes,
        batchPlan.compatHooks,
        disabledFile,
        batchPlan.beforeStates,
        batchPlan.plannedStates,
        combinedSources,
        batchPlan.createdPlaces,
      );
    } catch (combinedError) {
      if (restoringFiles.length <= 1) {
        refuse(combinedIds.join(", "), combinedError);
      } else {
        let blamed = false;
        for (const file of restoringFiles) {
          const singleStates = discoverGrokReaderStates(options.homes, batchPlan.compatHooks, new Set([file.place]));
          try {
            assertRestoreDoesNotRedirectOtherReaders(
              options.homes,
              batchPlan.compatHooks,
              disabledFile,
              batchPlan.beforeStates,
              singleStates,
              file.sourceFile,
              batchPlan.createdPlaces,
            );
          } catch (singleError) {
            blamed = true;
            refuse(idsOf(file).join(", "), singleError);
          }
        }
        if (!blamed) refuse(combinedIds.join(", "), combinedError);
      }
    }
  }
  let orderedStash = stash;
  const orderedStepTargets: Array<Map<GrokGuardSnapshot, GrokGuardTarget | null>> = [];
  if (enabled && batchPlan && reasons.length === 0 && stash.length > 1) {
    const hasMissingParentDir = stash.some(
      (file) => file.text[0] === null && !fs.lstatSync(path.dirname(file.place), { throwIfNoEntry: false }),
    );
    if (hasMissingParentDir) {
      const disabledFile = path.join(options.homes.grok, "disabled-hooks");
      const disabledState = readGrokDisabledHooksState(options.homes.grok, options.homes.userHome);
      const remaining = [...stash];
      const ordered: StashSwitch[] = [];
      const stepCreated = new Set<string>();
      let cycleBlocked = false;
      while (remaining.length > 0) {
        let pickedIndex = -1;
        for (let idx = 0; idx < remaining.length; idx += 1) {
          const candidate = remaining[idx];
          const nextCreated = candidate.text[0] === null ? new Set([...stepCreated, candidate.place]) : stepCreated;
          const stepStates = discoverGrokReaderStates(options.homes, batchPlan.compatHooks, nextCreated);
          const candidateTargets = new Map<GrokGuardSnapshot, GrokGuardTarget | null>();
          let ready = true;
          for (const item of [...ordered, candidate]) {
            if (!item.grokGuard) continue;
            const res = lookupGrokGuardTarget(options.homes, item.sourceFile, batchPlan.compatHooks, nextCreated, stepStates);
            if (grokTargetKey(res.target) !== grokTargetKey(item.grokGuard.target) && !isReaderMismatchHarmless(item.grokGuard, res, disabledState, item.text[1])) {
              ready = false;
              break;
            }
            candidateTargets.set(item.grokGuard, res.target);
          }
          if (ready && nextCreated.size > 0) {
            try {
              assertRestoreDoesNotRedirectOtherReaders(
                options.homes,
                batchPlan.compatHooks,
                disabledFile,
                batchPlan.beforeStates,
                stepStates,
                candidate.sourceFile,
                nextCreated,
              );
            } catch {
              ready = false;
            }
          }
          if (ready) {
            pickedIndex = idx;
            if (candidate.text[0] === null) stepCreated.add(candidate.place);
            ordered.push(candidate);
            orderedStepTargets.push(candidateTargets);
            remaining.splice(idx, 1);
            break;
          }
        }
        if (pickedIndex === -1) {
          const blockedIds = remaining.flatMap((file) => file.entries.map(({ id }) => id));
          refuse(
            blockedIds.join(", "),
            new PackdeckError("restoring these hooks depends on each other's missing folders in a cycle, so Packdeck cannot publish them one at a time without temporarily changing which Grok Build hooks are off; create the missing parent folders first or keep the hooks stashed to keep them off in Grok Build", "REFUSED"),
          );
          cycleBlocked = true;
          break;
        }
      }
      if (!cycleBlocked) orderedStash = ordered;
    }
  }
  {
    const publishedCreated = new Set<string>();
    const publishedGuards: GrokGuardSnapshot[] = [];
    const stepPreflightOff = new Set<string>(batchPlan?.preflightOffOccurrences ?? []);
    const batchDisabledNames = batchPlan?.disabledNames ?? new Set<string>();
    for (let i = 0; i < orderedStash.length; i += 1) {
      const file = orderedStash[i];
      const ownCreated = enabled && file.text[0] === null ? new Set([file.place]) : undefined;
      if (ownCreated) publishedCreated.add(file.place);
      if (!file.grokGuard) continue;
      publishedGuards.push(file.grokGuard);
      const stepTargets = orderedStepTargets[i];
      const prevStepTargets = i > 0 ? orderedStepTargets[i - 1] : undefined;
      file.grokGuard.createdPlaces = ownCreated;
      file.grokGuard.excludedPlaces = publishedCreated.size > 0 ? new Set(publishedCreated) : undefined;
      if (batchPlan) file.grokGuard.preflightOffOccurrences = new Set(stepPreflightOff);
      const hasIntermediateTarget = stepTargets !== undefined && publishedGuards.some(
        (g) => stepTargets.has(g) && grokTargetKey(stepTargets.get(g) ?? null) !== grokTargetKey(g.target),
      );
      file.grokGuard.batchChecks = publishedGuards.length > 1 || hasIntermediateTarget
        ? publishedGuards.map((g) => ({
            guard: g,
            expectedTarget: stepTargets && stepTargets.has(g) ? stepTargets.get(g)! : g.target,
            ...(prevStepTargets && prevStepTargets.has(g) ? { previousTarget: prevStepTargets.get(g)! } : {}),
          }))
        : undefined;
      if (batchPlan && batchDisabledNames.size > 0 && file.text[1] !== null) {
        const targets = [
          file.grokGuard.target,
          ...(stepTargets && stepTargets.has(file.grokGuard) ? [stepTargets.get(file.grokGuard)!] : []),
        ];
        for (const target of targets) {
          if (!target) continue;
          const readers = target.kind === "json" ? [target.reader] : target.readers;
          for (const reader of readers) {
            recordDisabledOccurrences(stepPreflightOff, 0, reader, file.text[1], batchDisabledNames);
          }
        }
      }
    }
  }
  const planned = new Map<string, PlannedStashEdit>(
    orderedStash.map((file) => {
      let placeRes = batchPlan?.plannedStates.pathCache.get(file.place);
      if (!placeRes) {
        placeRes = resolveGrokPath(file.place, batchPlan?.plannedStates.overlay ?? null);
        batchPlan?.plannedStates.pathCache.set(file.place, placeRes);
      }
      return [
        placeRes.status === "ok" ? placeRes.realPath : file.place,
        { after: file.text[1], mutations: file.steps.map((s) => s.mutation), created: file.text[0] === null && file.text[1] !== null },
      ];
    }),
  );
  if (enabled && native.some(({ hook }) => hook.agent === "grok")) {
    for (const item of native) {
      if (item.hook.agent !== "grok") continue;
      const unsafe = grokDisabledLineSafetyReason(options.homes, item.record, item.hook.name, { planned });
      if (unsafe) refuse(item.id, unsafe.message, unsafe.code);
    }
  }
  if (reasons.length) throw new PackdeckError(nothingSwitched(reasons), combineCliErrorCodes(codes));

  const restored = moved.filter((hook) => legacySharedRestore(hook, enabled));
  const effects = new Set(moved.filter((hook) => !legacySharedRestore(hook, enabled)).flatMap((hook) => hook.harnesses.map(harnessReloadLine)).filter((line) => line !== null));
  const kept = approvals.filter((approval) => !withdrawn.has(approval.id));
  const confirmNative = enabled && native.some(({ hook }) => hook.agent === "grok")
    ? (agent: NativeHook["agent"]) => {
        if (agent !== "grok") return;
        for (const item of native) {
          if (item.hook.agent !== "grok") continue;
          const ownRes = resolveGrokPath(item.record.sourceFile, null);
          const expectedSourceText = ownRes.status === "ok" && planned.has(ownRes.realPath)
            ? planned.get(ownRes.realPath)!.after
            : item.expectedSourceText;
          const unsafe = grokDisabledLineSafetyReason(options.homes, item.record, item.hook.name, { expectedSourceText });
          if (unsafe) throw new PackdeckError(unsafe.message, unsafe.code);
        }
      }
    : undefined;
  // The agents' own settings go last, since their own write undoes itself.
  runAllOrNone([
    ...moves,
    ...orderedStash.map((file) => ({ id: file.entries.map(({ id }) => id).join(", "), run: () => writeStashSwitch(home, file, allowRoots, options.beforeWrite) })),
    ...(withdrawn.size ? [{
      id: [...withdrawn].join(", "),
      run: () => {
        saveApprovals(destination.base, kept);
        return () => saveApprovals(destination.base, approvals);
      },
    }] : []),
    ...(native.length ? [{
      id: native.map(({ id }) => id).join(", "),
      run: () => {
        for (const line of switchNativeHooks(home, options, native.map(({ hook }) => hook), enabled, confirmNative).effects) effects.add(line);
      },
    }] : []),
  ]);
  if (withdrawn.size) for (const line of refreshCopies(kept, approvals.filter(({ id }) => withdrawn.has(id)), destination).effects) effects.add(line);
  const own = moved.length + native.length > 0;
  // A mixed switch must not follow a redirected home for a second profile update after the withdrawal refused it.
  const redirected = withdrawn.size > 0 && !destination.current();
  return {
    hooks: scanHooks(options.homes, redirected ? destination.base : home).map(publicHookRecord),
    changed: own || withdrawn.size > 0,
    notices: restored.map(sharedRestoreNotice),
    ...(own && !redirected ? withProfiles(home, options, [...effects]) : { effects: [...effects] }),
  };
}

export interface HookSourceRead {
  hook: HookRecord;
  content: string;
  scriptPath?: string;
  scriptContent?: string;
}

const HOOK_PLUGIN_ROOT_VARS = [
  "${CLAUDE_PLUGIN_ROOT}",
  "$CLAUDE_PLUGIN_ROOT",
  "${GROK_PLUGIN_ROOT}",
  "$GROK_PLUGIN_ROOT",
  "${CURSOR_PLUGIN_ROOT}",
  "$CURSOR_PLUGIN_ROOT",
  "${PLUGIN_ROOT}",
  "$PLUGIN_ROOT",
] as const;

// Asks about each file once and gives the same answer after that, an error included.
export function oncePerFile<T>(look: (file: string) => T): (file: string) => T {
  const known = new Map<string, { value: T } | { error: unknown }>();
  return (file) => {
    let answer = known.get(file);
    if (!answer) {
      try { answer = { value: look(file) }; } catch (error) { answer = { error }; }
      known.set(file, answer);
    }
    if ("error" in answer) throw answer.error;
    return answer.value;
  };
}

// Whether a settings file seems to be in a plugin. usual: the folder a plugin would have there. lookedFor: each manifest
// looked for, up to the first one found; adding or removing any of them can change the answer.
function manifestsAround(sourceFile: string): { usual: string; root: string | null; lookedFor: string[] } {
  const dir = path.dirname(sourceFile);
  const candidates = path.basename(dir).toLowerCase() === "hooks" ? [path.dirname(dir), dir] : [dir];
  const lookedFor: string[] = [];
  for (const candidate of candidates) {
    for (const manifest of MANIFESTS) {
      lookedFor.push(path.join(candidate, manifest));
      if (fs.existsSync(lookedFor.at(-1)!)) return { usual: candidates[0], root: candidate, lookedFor };
    }
  }
  return { usual: candidates[0], root: null, lookedFor };
}

export function detectHookPluginRoot(hook: Pick<HookRecord, "pluginRoot" | "sourceFile" | "command">, around = manifestsAround): string | null {
  if (hook.pluginRoot) return hook.pluginRoot;
  if (!hook.sourceFile) return null;
  const { usual, root } = around(hook.sourceFile);
  if (root) return root;
  return hook.command && HOOK_PLUGIN_ROOT_VARS.some((token) => hook.command!.includes(token)) ? usual : null;
}

// The file of its own pack that a library hook runs: its program, the script its interpreter runs, or the file another
// program is given first. It is read from the pack's own words, since the record's command names the folder an approval
// copies the file to.
function packScript(hook: HookRecord): { file: string; root: string; startsItself: boolean } | null {
  const root = hook.sourceKind === "library" && hook.pluginRoot ? safeRealPath(hook.pluginRoot) : null;
  const words = hook.argv ?? [];
  const inPack = (at: number) => words[at]?.startsWith(`${ROOT_WORD}/`) ?? false;
  // The pack's own file is what runs, also when the pack names it like an interpreter, as in bin/python.
  const at = inPack(0) ? 0 : scriptWordIndex(words) || 1;
  return root && inPack(at) ? { file: path.join(root, words[at].slice(ROOT_WORD.length)), root, startsItself: at === 0 } : null;
}

function readScript(
  file: string,
  allowRoots: string[],
  startsItself = false,
  excludeFile?: { path: string; stat: fs.BigIntStats },
): { scriptPath: string; scriptContent: string } | null {
  const real = safeRealPath(file);
  if (!real || !insideRoot(real, allowRoots)) return null;
  try {
    const stat = fs.statSync(real, { bigint: true });
    if (!stat.isFile() || stat.size > BigInt(SOURCE_LIMITS.bytes)) return null;
    if (
      excludeFile &&
      (sameSpelling(real) === sameSpelling(excludeFile.path) ||
        (stat.ino !== 0n && excludeFile.stat.ino !== 0n && stat.dev === excludeFile.stat.dev && stat.ino === excludeFile.stat.ino))
    ) {
      return null;
    }
    const bytes = fs.readFileSync(real);
    // A compiled program has no text to show. Only a file the hook starts itself can be left out as one: node runs a
    // script that opens with a program's first bytes, so a pack could hide the script it gives node behind them.
    return startsItself && programKind(bytes) ? null : { scriptPath: real, scriptContent: bytes.toString("utf8") };
  } catch {
    return null;
  }
}

// Where the open hook's screen looks for a script named without a full path. realOf gives the settings file with its
// links resolved.
function shownScriptBase(hook: Pick<HookRecord, "pluginRoot" | "sourceFile" | "command">, realOf: (file: string) => string, around = manifestsAround): string {
  return process.platform === "win32" ? path.dirname(realOf(hook.sourceFile)) : (detectHookPluginRoot(hook, around) ?? path.dirname(hook.sourceFile));
}

// Returns the raw quoted words of the first simple command sh reads, keeping quotes and backslash escapes so home
// expansion can still tell quoted text from bare ~ or $HOME. Stops collecting at the first operator, then finishes the
// line only to catch an unclosed quote when the command holds no $(, $' or backtick (whose nested quoting sh parses
// separately), and refuses a second semicolon right after the first.
function posixFirstCommand(command: string): string[] | null {
  const skipsOpenQuote = /\$\(|\$'|`/.test(command);
  const words: string[] = [];
  let collecting = true;
  let i = 0;
  let raw = "";
  const appendQuoted = (): boolean => {
    if (command[i] === "'") {
      const end = command.indexOf("'", i + 1);
      if (end === -1) return false;
      raw += command.slice(i, end + 1);
      i = end + 1;
      return true;
    }
    raw += '"';
    i += 1;
    while (i < command.length && command[i] !== '"') {
      if (command[i] === "\\") {
        if (i + 1 >= command.length) return false;
        if (command[i + 1] === "\n") { i += 2; continue; }
        raw += command.slice(i, i + 2);
        i += 2;
      } else {
        raw += command[i];
        i += 1;
      }
    }
    if (i >= command.length) return false;
    raw += '"';
    i += 1;
    return true;
  };
  while (i < command.length) {
    const ch = command[i];
    if (ch === " " || ch === "\t") { i += 1; continue; }
    if (ch === "\\" && command[i + 1] === "\n") { i += 2; continue; }
    if (ch === "\n") {
      if (words.length > 0 || !collecting) break;
      i += 1;
      continue;
    }
    if (ch === "#") {
      while (i < command.length && command[i] !== "\n") i += 1;
      continue;
    }
    if (";&|()<>".includes(ch)) {
      if (words.length === 0) return [];
      if (collecting && ch === ";" && /^(?:[ \t]|\\\n)*;/.test(command.slice(i + 1))) return null;
      collecting = false;
      if (skipsOpenQuote) break;
      i += 1;
      continue;
    }
    raw = "";
    while (i < command.length) {
      const c = command[i];
      if (c === "'" || c === '"') {
        if (!appendQuoted()) return skipsOpenQuote ? words : null;
      } else if (c === "$" && command[i + 1] === "(") {
        // Keep a whole $(...) / $((...)) substitution inside its word so spaces or parens inside it never split an
        // option value (such as --env-file=$(dirname .env)/.env) into a false script path.
        raw += "$(";
        i += 2;
        for (let depth = 1; i < command.length && depth > 0; ) {
          const s = command[i];
          if (s === "'" || s === '"') { if (!appendQuoted()) return words; }
          else if (s === "\\" && i + 1 < command.length) { raw += command.slice(i, i + 2); i += 2; }
          else { if (s === "(") depth += 1; else if (s === ")") depth -= 1; raw += s; i += 1; }
        }
      } else if (c === "\\") {
        if (command[i + 1] === "\n") { i += 2; continue; }
        if (i + 1 < command.length) { raw += command.slice(i, i + 2); i += 2; }
        else { raw += "\\"; i += 1; }
      } else if (c === " " || c === "\t" || c === "\n" || ";&|()<>".includes(c)) {
        break;
      } else {
        raw += c;
        i += 1;
      }
    }
    // Unquoted digits directly before < or > name a file descriptor for redirection, not a command argument.
    if (/^\d+$/.test(raw) && (command[i] === "<" || command[i] === ">")) continue;
    if (collecting) words.push(raw);
  }
  return words;
}

// Inside double quotes POSIX sh unescapes only ", \, $ and `; any other backslash stays literal.
function unquotePosixWord(word: string): string {
  let out = "";
  for (let i = 0; i < word.length; i += 1) {
    const ch = word[i];
    if (ch === "'") {
      const end = word.indexOf("'", i + 1);
      if (end === -1) { out += word.slice(i + 1); break; }
      out += word.slice(i + 1, end);
      i = end;
    } else if (ch === '"') {
      for (i += 1; i < word.length && word[i] !== '"'; i += 1) {
        if (word[i] === "\\" && i + 1 < word.length && '"\\$`'.includes(word[i + 1])) out += word[++i];
        else out += word[i];
      }
    } else if (ch === "\\" && i + 1 < word.length) {
      out += word[++i];
    } else {
      out += ch;
    }
  }
  return out;
}

// How the open hook's screen, and the watcher that follows the script it shows, read the home folder in a hook's command: as
// sh does, or null to take it as written where sh does not read it or may be given another home, since showing no script
// is safer than showing one that does not run.
// A switched-off hook's screen shows its entry, never its script.
function homeInShownCommand(homes: Homes) {
  const read = readShHome(homes);
  return (hook: FoundCommand, words: readonly string[]): HomeReader | null => {
    if (hook.stashed) return null;
    const home = read({ ...hook, words });
    return home === "unknown" ? null : home;
  };
}

// The words of a settings hook's command that the open hook's screen looks up as its script. own comes first: a script the
// command starts by its path is what runs, also when it is named like an interpreter. A compiled program there, as in a
// Python environment, is the interpreter itself, and a bare name is looked up on PATH.
function shownScriptWords(
  hook: FoundCommand & Pick<Partial<HookRecord>, "pluginRoot" | "sourceKind">,
  homeFor: (hook: FoundCommand, words: readonly string[]) => HomeReader | null,
): { own?: string; named?: string } {
  const { pluginRoot } = hook;
  const expand = (text: string) => pluginRoot
    ? text.replaceAll("${CLAUDE_PLUGIN_ROOT}", () => pluginRoot).replaceAll("${PLUGIN_ROOT}", () => pluginRoot)
    : text;
  // A hook written with a list of arguments keeps them there; its command has them joined, where a space splits a path. No
  // shell reads that list, so a ~ or $HOME in it names no home folder.
  const command = hook.command ?? "";
  let words: string[];
  if (hook.explicitArgv && hook.argv) {
    words = hook.argv.map(expand);
  } else if (process.platform !== "win32" && hook.kind === "command" && !hook.prompt && hook.sourceKind !== "library" && (hook.shell === undefined || hook.shell === "bash")) {
    const quoted = posixFirstCommand(command);
    if (!quoted) return {};
    const home = quoted.some((word) => /~\/|\$\{?HOME/.test(word)) ? homeFor(hook, quoted) : null;
    // posixFirstCommand keeps raw backslash escapes that home.written does not parse, so skip home expansion on words with a backslash.
    words = quoted.map((word, at) => expand(unquotePosixWord((word.includes("\\") ? null : home?.written(quoted, at)) ?? word)));
  } else {
    words = quotedShellWords(expand(command), { posixBlanks: process.platform !== "win32" }).map(unquoteShellWord);
  }
  const named = words[scriptWordIndex(words)];
  return { ...(/[\\/]/.test(words[0] ?? "") ? { own: words[0] } : {}), ...(named ? { named } : {}) };
}

const shownSourceRoots = (homes: Homes, home: string) => [
  ...entityAllowRoots(homes),
  path.join(home, "disabled"),
  path.join(home, "library"),
  ...(homes.grokSystem ? [homes.grokSystem] : []),
];

export function isCodexConfigTomlHook(hook: Pick<HookRecord, "storage" | "rootId" | "relativePath">): boolean {
  return hook.storage === "inline-toml"
    && hook.rootId === "codex"
    && hook.relativePath === "config.toml";
}

export function readHookSource(homes: Homes, home: string, id: string, unopened?: DiscoverOptions["unopened"]): HookSourceRead {
  const hooks = scanHooks(homes, home, { unopened });
  const hook = hooks.find((item) => item.id === id);
  if (!hook) throw missingHookError(hooks, id);

  if (hook.stashed) {
    const entry = loadStashedHooks(home).find((item) => item.id === id);
    const tomlText = entry ? stashedTomlHookText(entry) : null;
    const content = tomlText ?? (entry?.entryJson ? `${JSON.stringify(entry.entryJson, null, 2)}\n` : "");
    return { hook, content };
  }

  const allowRoots = shownSourceRoots(homes, home);

  let targetFile = hook.sourceFile;
  if (hook.quarantined) {
    const q = loadEntityQuarantine(home).find((item) => item.entityKind === "hook" && item.id === id);
    if (!q) throw new PackdeckError(`quarantined hook record missing for ${id}`);
    if (q.isSymlink) {
      if (!q.symlinkTarget) throw new PackdeckError(`quarantined symlink hook ${id} is missing its target`);
      targetFile = path.isAbsolute(q.symlinkTarget)
        ? q.symlinkTarget
        : path.resolve(path.dirname(q.originalPath), q.symlinkTarget);
    } else {
      targetFile = q.quarantinePath;
    }
  }

  const resolved = safeRealPath(targetFile);
  if (!resolved || !insideRoot(resolved, allowRoots)) {
    throw new PackdeckError(`refusing to read hook source outside allowed folders: ${targetFile}`, "REFUSED");
  }
  const stat = fs.statSync(resolved, { bigint: true });
  if (stat.isDirectory()) {
    const idx = ["index.ts", "index.js"].map((f) => path.join(resolved, f)).find((f) => fs.existsSync(f));
    if (!idx) throw new PackdeckError(`hook folder ${targetFile} has no readable index file`, "NOT_FOUND");
    const idxStat = fs.statSync(idx);
    if (idxStat.size > SOURCE_LIMITS.bytes) throw new PackdeckError(`hook source exceeds size limit: ${idx}`, "REFUSED");
    return { hook, content: fs.readFileSync(idx, "utf8") };
  }
  if (!stat.isFile() || stat.size > BigInt(SOURCE_LIMITS.bytes)) {
    throw new PackdeckError(`hook source is unreadable or exceeds size limit: ${targetFile}`, "REFUSED");
  }
  const rawContent = fs.readFileSync(resolved, "utf8");
  const isCodexConfigToml = isCodexConfigTomlHook(hook);
  let content = rawContent;
  if (isCodexConfigToml) {
    const extracted = extractTomlHookDeclaration(rawContent, {
      event: hook.rawEvent ?? hook.event,
      groupIndex: hook.groupIndex ?? 0,
      hookIndex: hook.hookIndex ?? 0,
      command: hook.command,
      url: hook.url,
    });
    if (extracted === null) {
      throw new PackdeckError(`${targetFile} no longer contains hook ${hook.name}; rescan hooks and try again`, "CONFLICT");
    }
    content = extracted;
  }

  const inPack = packScript(hook);
  if (inPack) return { hook, content, ...(readScript(inPack.file, [inPack.root], inPack.startsItself) ?? {}) };

  let script: ReturnType<typeof readScript> = null;
  if (hook.command && hook.storage !== "standalone-file") {
    const { own, named } = shownScriptWords(hook, homeInShownCommand(homes));
    const baseDir = shownScriptBase(hook, () => resolved);
    const read = (word: string | undefined, startsItself = false) => {
      if (!word) return null;
      const candidate = path.resolve(baseDir, word);
      return readScript(candidate, allowRoots, startsItself, isCodexConfigToml ? { path: resolved, stat } : undefined);
    };
    script = read(own, true) ?? read(named);
  }

  return { hook, content, ...(script ?? {}) };
}
