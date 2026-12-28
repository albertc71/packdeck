import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { activeCopies, discoverTakeovers, placesOf, publicationHome, unlistedParts, settingsPlace, type ApplyOptions } from "./apply.ts";
import { approvedNow, declinedNow, loadApprovals, loadRefusals } from "./approvals.ts";
import { closedFolderCliCode, couldNotOpen, leftOutAt, refuseLeftOut } from "./closed-folders.ts";
import { libraryCommandId } from "./commands.ts";
import { PACKDECK_WRITES, PACKDECK_WRITES_IN_TEXT } from "./compatibility.ts";
import { HARNESSES, reloadLine } from "./harness-registry.ts";
import type { SettingsReader } from "./harness-state.ts";
import { isSensitiveEnvVar } from "./hook-runner.ts";
import { parseJsonOrJsonc } from "./hooks.ts";
import { insideRoot, linkPlaces, sameSpelling, packFilesRoot, pluginSlug, readPlain, resolveHarnessHomes } from "./paths.ts";
import { packParts, PARTS_RECORD, shownEntries, targetEntry, type ExecPart, type Inventory } from "./plugin-parts.ts";
import { resolveLinks } from "./resolve-links.ts";
import { isWholePackMember, loadPacks, packageRunnersAllowed, PackdeckError, readProfiles, settingsRead } from "./store.ts";
import { findAssignments, formatTomlKey, parseTomlMcpServers, readTomlMcpServerTrees, tomlMcpServerDefinition, tomlStatements } from "./toml-edit.ts";
import { atomicWrite, atomicWriteSettings } from "./transaction.ts";
import type {
  DuplicateStatus,
  HarnessEntityState,
  HarnessId,
  Homes,
  McpServerRecord,
  McpStorageKind,
  McpTransportKind,
  Profile,
  StashedMcpEntry,
  UnreadPackFile,
} from "./types.ts";
import { exclusiveOwner, rootOwnerAgent, type RestoreRun } from "./restore-plan.ts";

export const HIDDEN_VALUE = "(value hidden)";
const STASH_FILE = "disabled-mcp.json";
export const MAX_SCAN_FILE_BYTES = 2 * 1024 * 1024;
// .claude.json keeps every project's history beside its servers, so a read-only audit allows far more.
export const RAW_MCP_FILE_BYTES = 64 * 1024 * 1024;
const MAX_STASH_FILE_BYTES = 8 * 1024 * 1024;

const SENSITIVE_ARG_FLAG_RE = /^--?(?:api[-_]?key|apikey|token|access[-_]?token|auth[-_]?token|bearer|secret|client[-_]?secret|password|passwd|passphrase|auth|authorization|credential|private[-_]?key|session[-_]?key|cookie)$/i;
const SENSITIVE_QUERY_KEY_RE = /(?:key|token|secret|pass|auth|sig|signature|credential|session|bearer|cookie|jwt)/i;

function sha256Text(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

// Single safe renderer projection for stashed MCP records so redaction rules apply to previously saved backups too.
function projectStashedMcpRecord(entry: StashedMcpEntry, detail?: string): McpServerRecord {
  const harnesses = entry.harnesses?.length ? entry.harnesses : [entry.harness];
  const snap = entry.serverSnapshot;
  const envRedacted = snap.envKeys?.length ? Object.fromEntries(snap.envKeys.map((k) => [k, HIDDEN_VALUE])) : undefined;
  const headerRedacted = snap.headerKeys?.length ? Object.fromEntries(snap.headerKeys.map((k) => [k, HIDDEN_VALUE])) : undefined;
  const relativePath = path.basename(entry.sourceFile) === ".claude.json" ? ".claude.json" : path.basename(entry.sourceFile);
  const safeUrl = snap.url !== undefined ? redactMcpUrl(snap.url) : undefined;
  const safeCommand = snap.command !== undefined ? redactCommandString(snap.command) : undefined;
  const safeArgs = snap.args !== undefined ? redactMcpArgs(snap.args) : undefined;
  return {
    id: entry.id,
    name: snap.name,
    transport: snap.transport,
    storage: entry.format === "toml" ? "toml-mcp-servers" : "json-mcp-servers",
    sourceKind: "installed",
    rootId: entry.rootId,
    packId: `installed:${entry.rootId}`,
    ...(safeCommand !== undefined ? { command: safeCommand } : {}),
    ...(safeArgs !== undefined ? { args: safeArgs } : {}),
    ...(safeUrl !== undefined ? { url: safeUrl.url } : {}),
    host: safeUrl ? safeUrl.host : null,
    ...(snap.envKeys?.length ? { envKeys: snap.envKeys, env: envRedacted } : {}),
    ...(snap.headerKeys?.length ? { headerKeys: snap.headerKeys, headers: headerRedacted } : {}),
    sourceFile: entry.sourceFile,
    relativePath,
    harnesses,
    states: harnesses.map((harness) => ({
      harness,
      status: "stashed",
      canToggle: true,
      mode: "stash",
      ...(detail ? { detail } : {}),
    })),
    enabled: false,
    effectiveActive: false,
    stashed: true,
    sha256: sha256Text(JSON.stringify(sortKeysDeep(snap))),
    duplicateStatus: { status: "unique" },
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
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

function safeReadText(filePath: string): string | null {
  try {
    const stat = fs.lstatSync(filePath);
    if (stat.isSymbolicLink() || !stat.isFile() || stat.size > MAX_SCAN_FILE_BYTES) return null;
    return fs.readFileSync(filePath, "utf8");
  } catch {
    return null;
  }
}

function writeSecretFile(filePath: string, content: string): void {
  // Pass mode 0o600 directly to preparedWrite so the temporary file is private from its first write.
  atomicWrite(filePath, content, undefined, undefined, process.platform === "win32" ? undefined : 0o600);
}

export function claudeJsonPath(homes: Homes): string {
  const resolved = resolveHarnessHomes(homes);
  return path.join(resolved.userHome, ".claude.json");
}

// Resolves parent directory aliases without following a symlink leaf and without lowercasing case-distinct paths.
function checkedLocation(target: string): string {
  const abs = path.resolve(target);
  const dir = path.dirname(abs);
  try {
    return path.join(fs.realpathSync.native(dir), path.basename(abs));
  } catch {
    return abs;
  }
}

// Permits writes either inside allowRoots (via settingsPlace) OR strictly to one of two single files, the user's
// ~/.claude.json and Gemini CLI's ~/.gemini/settings.json, without opening the user's home or the ~/.gemini folder that
// Antigravity's settings share as an allow root.
export function resolveSafeMcpFile(sourceFile: string, homes: Homes, allowRoots: string[]): string {
  const target = path.resolve(sourceFile);
  const resolved = resolveHarnessHomes(homes);
  for (const [single, parent] of [[claudeJsonPath(homes), resolved.userHome], [path.join(resolved.geminiCli, "settings.json"), resolved.geminiCli]]) {
    if (checkedLocation(target) !== checkedLocation(path.resolve(single))) continue;
    const parentStat = fs.lstatSync(parent, { throwIfNoEntry: false });
    if (!parentStat || parentStat.isSymbolicLink() || !parentStat.isDirectory()) {
      throw new PackdeckError(`refusing to edit ${target}: parent home folder is missing or a symbolic link`, "REFUSED");
    }
    const leafStat = fs.lstatSync(target, { throwIfNoEntry: false });
    if (leafStat?.isSymbolicLink()) {
      throw new PackdeckError(`refusing to edit ${target}: it is a symbolic link`, "REFUSED");
    }
    if (leafStat && !leafStat.isFile()) {
      throw new PackdeckError(`refusing to edit ${target}: it is not a regular file`, "REFUSED");
    }
    return checkedLocation(target);
  }
  return settingsPlace(target, allowRoots);
}

function sameFileIdentity(before: fs.BigIntStats, now: fs.BigIntStats | undefined): boolean {
  return Boolean(
    now &&
    !now.isSymbolicLink() &&
    now.isFile() &&
    before.ino !== 0n &&
    before.dev === now.dev &&
    before.ino === now.ino &&
    before.mode === now.mode,
  );
}

// Re-verifies path safety, inode identity, mode, and exact bytes right before atomic publication.
function guardedWriteMcpFile(
  sourceFile: string,
  place: string,
  homes: Homes,
  allowRoots: string[],
  expectedText: string,
  expectedStat: fs.BigIntStats,
  nextText: string,
  beforeWrite?: (file: string) => void,
): void {
  const check = () => {
    const nowPlace = resolveSafeMcpFile(sourceFile, homes, allowRoots);
    if (nowPlace !== place) {
      throw new PackdeckError(`${path.basename(place)} moved while Packdeck was reading it; nothing was written`, "CONFLICT");
    }
    const nowStat = fs.lstatSync(place, { bigint: true, throwIfNoEntry: false });
    if (!sameFileIdentity(expectedStat, nowStat)) {
      throw new PackdeckError(`${path.basename(place)} was replaced while Packdeck was reading it; nothing was written`, "CONFLICT");
    }
    const nowText = fs.readFileSync(place, "utf8");
    if (nowText !== expectedText) {
      throw new PackdeckError(`${path.basename(place)} changed while Packdeck was reading it; nothing was written`, "CONFLICT");
    }
  };
  beforeWrite?.(place);
  check();
  if (nextText === expectedText) return;
  atomicWriteSettings(place, nextText, { confirm: check });
}

function redactArg(arg: string, prevArg?: string): { text: string; hidden: boolean } {
  if (prevArg && SENSITIVE_ARG_FLAG_RE.test(prevArg)) return { text: HIDDEN_VALUE, hidden: true };
  const eqAt = arg.indexOf("=");
  if (eqAt > 0) {
    const left = arg.slice(0, eqAt);
    if (SENSITIVE_ARG_FLAG_RE.test(left) || isSensitiveEnvVar(left)) {
      return { text: `${left}=${HIDDEN_VALUE}`, hidden: true };
    }
    if (arg.slice(eqAt + 1).includes("://")) {
      const shown = redactMcpUrl(arg.slice(eqAt + 1));
      return { text: `${left}=${shown.url}`, hidden: shown.hidden };
    }
  }
  const colonAt = arg.indexOf(":");
  if (colonAt > 0 && (/^authorization$/i.test(arg.slice(0, colonAt)) || /^x-api-key$/i.test(arg.slice(0, colonAt)))) {
    return { text: `${arg.slice(0, colonAt)}: ${HIDDEN_VALUE}`, hidden: true };
  }
  if (arg.includes("://")) {
    const shown = redactMcpUrl(arg);
    return { text: shown.url, hidden: shown.hidden };
  }
  return { text: arg, hidden: false };
}

export function redactMcpArg(arg: string, prevArg?: string): string {
  return redactArg(arg, prevArg).text;
}

export function redactMcpArgs(args: string[] | undefined): string[] | undefined {
  if (!args) return undefined;
  return args.map((arg, index) => redactMcpArg(arg, index > 0 ? args[index - 1] : undefined));
}

// Whether showing these arguments hides any part of one: a credential, or an address that cannot be shown safely.
export function mcpArgsHideValues(args: string[]): boolean {
  return args.some((arg, index) => redactArg(arg, index > 0 ? args[index - 1] : undefined).hidden);
}

export function redactMcpUrl(raw: string): { url: string; host: string | null; hidden: boolean } {
  try {
    const parsed = new URL(raw);
    if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || !parsed.host) {
      return { url: "(unparsed address hidden)", host: null, hidden: true };
    }
    let hidden = false;
    if (parsed.username || parsed.password) {
      parsed.username = "hidden";
      parsed.password = "hidden";
      hidden = true;
    }
    for (const key of [...parsed.searchParams.keys()]) {
      if (SENSITIVE_QUERY_KEY_RE.test(key)) {
        parsed.searchParams.set(key, HIDDEN_VALUE);
        hidden = true;
      }
    }
    return { url: parsed.toString(), host: parsed.host, hidden };
  } catch {
    // Fail closed when a URL cannot be parsed cleanly so embedded credentials or tokens never leak.
    return { url: "(unparsed address hidden)", host: null, hidden: true };
  }
}

export function redactMcpMap(value: unknown): { keys: string[]; redacted: Record<string, string> } {
  if (!isRecord(value)) return { keys: [], redacted: {} };
  const keys = Object.keys(value).sort();
  // Object.fromEntries defines __proto__ as an own masked entry instead of invoking Object.prototype's setter.
  const redacted = Object.fromEntries(keys.map((key) => [key, HIDDEN_VALUE]));
  return { keys, redacted };
}

function tokenizeCommandPreserveBounds(command: string): string[] | null {
  const tokens: string[] = [];
  let i = 0;
  while (i < command.length) {
    while (i < command.length && /\s/.test(command[i])) i++;
    if (i >= command.length) break;
    let tok = "";
    while (i < command.length && !/\s/.test(command[i])) {
      const ch = command[i];
      if (ch === '"' || ch === "'") {
        const quote = ch;
        i++;
        while (i < command.length && command[i] !== quote) {
          if (quote === '"' && command[i] === "\\" && i + 1 < command.length) {
            tok += command[i + 1];
            i += 2;
          } else {
            tok += command[i];
            i++;
          }
        }
        if (i >= command.length) return null; // unbalanced quote
        i++;
      } else {
        tok += ch;
        i++;
      }
    }
    tokens.push(tok);
  }
  return tokens;
}

function redactCommandString(command: string): string {
  const trimmed = command.trim();
  if (!trimmed) return "";
  const parts = tokenizeCommandPreserveBounds(trimmed);
  if (parts === null) {
    if (trimmed.includes("://") || SENSITIVE_QUERY_KEY_RE.test(trimmed) || /(?:^|\s)--?[a-z]/i.test(trimmed)) {
      return HIDDEN_VALUE;
    }
    return trimmed;
  }
  if (parts.length <= 1) return parts[0].includes("://") ? redactMcpUrl(parts[0]).url : redactMcpArg(parts[0]);
  return [redactMcpArg(parts[0]), ...(redactMcpArgs(parts.slice(1)) ?? [])].join(" ");
}

// Single renderer-facing redaction projection for library `writes` entries (masks URLs, args, commands, env, headers).
export function redactShownEntry(raw: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (k === "env" || k === "headers" || k === "http_headers" || k === "environment") {
      out[k] = isRecord(v) ? redactMcpMap(v).redacted : HIDDEN_VALUE;
    } else if (k === "url" || k === "serverUrl" || k === "httpUrl") {
      out[k] = typeof v === "string" ? redactMcpUrl(v).url : v;
    } else if (k === "command") {
      if (typeof v === "string") out[k] = redactCommandString(v);
      else if (Array.isArray(v) && v.every((item) => typeof item === "string")) {
        out[k] = (v as string[]).map((arg, idx) => (idx === 0 ? redactCommandString(arg) : redactMcpArg(arg, (v as string[])[idx - 1])));
      } else out[k] = v;
    } else if (k === "args" && Array.isArray(v) && v.every((item) => typeof item === "string")) {
      out[k] = redactMcpArgs(v as string[]);
    } else {
      out[k] = v;
    }
  }
  return out;
}

function detectTransport(entry: Record<string, unknown>, url?: string, command?: string): McpTransportKind {
  const rawType = typeof entry.type === "string" ? entry.type.toLowerCase() : "";
  if (rawType === "sse") return "sse";
  if (rawType === "http" || rawType === "streamable-http" || rawType === "streamable_http" || rawType === "remote") return "http";
  if (rawType === "stdio" || rawType === "local") return "stdio";
  if (url) {
    return /\/sse(?:[/?#]|$)/i.test(url) ? "sse" : "http";
  }
  if (command) return "stdio";
  return "unknown";
}

function stashFilePath(home: string): string {
  return path.join(home, STASH_FILE);
}

const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const VALID_TRANSPORTS = new Set<string>(["stdio", "http", "sse", "unknown"]);
const isNonEmptyString = (v: unknown): v is string => typeof v === "string" && v.length > 0;
const isStringArray = (v: unknown): v is string[] => Array.isArray(v) && v.every((s) => typeof s === "string");

function isValidDelta(delta: unknown): delta is NonNullable<StashedMcpEntry["delta"]> {
  if (!isRecord(delta)) return false;
  if (!Number.isInteger(delta.start) || (delta.start as number) < 0) return false;
  if (typeof delta.removed !== "string" || typeof delta.replaced !== "string") return false;
  if (delta.valueOffset !== undefined) {
    if (!Number.isInteger(delta.valueOffset) || (delta.valueOffset as number) < 0 || (delta.valueOffset as number) > delta.removed.length) {
      return false;
    }
  }
  if (delta.valueLength !== undefined) {
    if (!Number.isInteger(delta.valueLength) || (delta.valueLength as number) < 0) return false;
    const off = typeof delta.valueOffset === "number" ? delta.valueOffset : 0;
    if (off + (delta.valueLength as number) > delta.removed.length) return false;
  }
  return true;
}

const TOML_INVALID_ENABLED_REASON = "enabled flag has an unsupported non-boolean value; left read-only";

function resolvedSourceFileForId(id: string, homes: Homes): string | null {
  const marker = ":mcp:";
  const at = id.indexOf(marker);
  if (at <= 0) return null;
  const prefix = id.slice(0, at);
  return [...tomlMcpSources(homes), ...jsonMcpSources(homes)].find((s) => s.idPrefix === prefix)?.filePath ?? null;
}

function assertStashMatchesResolvedSource(entry: StashedMcpEntry, homes: Homes, allowRoots: string[]): void {
  refuseLeftOut(entry.sourceFile);
  const expected = resolvedSourceFileForId(entry.id, homes);
  if (!expected) {
    throw new PackdeckError(`MCP ownership record ${entry.id} does not match any supported source; leaving file and stash untouched`, "REFUSED");
  }
  const checkedExpected = resolveSafeMcpFile(expected, homes, allowRoots);
  if (entry.sourceFile !== checkedExpected) {
    throw new PackdeckError(`MCP ownership record ${entry.id} points to ${entry.sourceFile} instead of configured source ${checkedExpected}; leaving file and stash untouched`, "REFUSED");
  }
}

const VALID_SOURCE_BINDINGS: Record<string, { rootId: string; format: "json" | "toml"; action: "stash" | "set-enabled"; container: string; basenames: string[] }> = {
  "codex": { rootId: "codex", format: "toml", action: "set-enabled", container: "mcp_servers", basenames: ["config.toml"] },
  "grok": { rootId: "grok", format: "toml", action: "set-enabled", container: "mcp_servers", basenames: ["config.toml"] },
  "opencode": { rootId: "opencode", format: "json", action: "set-enabled", container: "mcp", basenames: ["opencode.json"] },
  "opencode-jsonc": { rootId: "opencode", format: "json", action: "set-enabled", container: "mcp", basenames: ["opencode.jsonc"] },
  "claude-json": { rootId: "claude", format: "json", action: "stash", container: "mcpServers", basenames: [".claude.json"] },
  "claude-settings": { rootId: "claude", format: "json", action: "stash", container: "mcpServers", basenames: ["settings.json"] },
  "cursor": { rootId: "cursor", format: "json", action: "stash", container: "mcpServers", basenames: ["mcp.json"] },
  "gemini": { rootId: "gemini", format: "json", action: "stash", container: "mcpServers", basenames: ["mcp_config.json"] },
  "gemini-cli": { rootId: "gemini-cli", format: "json", action: "stash", container: "mcpServers", basenames: ["settings.json"] },
  "copilot": { rootId: "copilot", format: "json", action: "stash", container: "mcpServers", basenames: ["mcp-config.json"] },
  "copilot-mcp": { rootId: "copilot", format: "json", action: "stash", container: "mcpServers", basenames: ["mcp.json"] },
  "pi": { rootId: "pi", format: "json", action: "stash", container: "mcpServers", basenames: ["mcp.json"] },
  "pi-settings": { rootId: "pi", format: "json", action: "stash", container: "mcpServers", basenames: ["settings.json"] },
};

function isValidSourceBinding(entry: StashedMcpEntry): boolean {
  const marker = ":mcp:";
  const at = entry.id.indexOf(marker);
  if (at <= 0) return false;
  const prefix = entry.id.slice(0, at);
  const keyFromId = entry.id.slice(at + marker.length);
  const spec = VALID_SOURCE_BINDINGS[prefix];
  if (!spec) return false;
  if (keyFromId !== entry.serverKey) return false;
  if (entry.rootId !== spec.rootId) return false;
  if (entry.format !== spec.format) return false;
  if (entry.action !== spec.action) return false;
  if (entry.containerPath.join(".") !== spec.container) return false;
  if (!spec.basenames.includes(path.basename(entry.sourceFile))) return false;
  return true;
}

function isValidStashEntry(value: unknown): value is StashedMcpEntry {
  if (!isRecord(value)) return false;
  if (
    !isNonEmptyString(value.id) ||
    !isNonEmptyString(value.harness) ||
    !isNonEmptyString(value.rootId) ||
    !isNonEmptyString(value.sourceFile) ||
    !isNonEmptyString(value.serverKey) ||
    (value.action !== "stash" && value.action !== "set-enabled") ||
    (value.format !== "json" && value.format !== "toml") ||
    !Array.isArray(value.containerPath) ||
    value.containerPath.length === 0 ||
    !value.containerPath.every(isNonEmptyString) ||
    typeof value.beforeFileSha256 !== "string" ||
    !SHA256_HEX_RE.test(value.beforeFileSha256) ||
    typeof value.afterFileSha256 !== "string" ||
    !SHA256_HEX_RE.test(value.afterFileSha256) ||
    !isRecord(value.serverSnapshot) ||
    !isNonEmptyString(value.serverSnapshot.name) ||
    typeof value.serverSnapshot.transport !== "string" ||
    !VALID_TRANSPORTS.has(value.serverSnapshot.transport)
  ) {
    return false;
  }
  if (!isValidSourceBinding(value as unknown as StashedMcpEntry)) return false;
  if (value.harnesses !== undefined && (!Array.isArray(value.harnesses) || value.harnesses.length === 0 || !value.harnesses.every(isNonEmptyString))) {
    return false;
  }
  const snap = value.serverSnapshot;
  if (snap.command !== undefined && typeof snap.command !== "string") return false;
  if (snap.args !== undefined && !isStringArray(snap.args)) return false;
  if (snap.url !== undefined && typeof snap.url !== "string") return false;
  if (snap.host !== undefined && snap.host !== null && typeof snap.host !== "string") return false;
  if (snap.envKeys !== undefined && !isStringArray(snap.envKeys)) return false;
  if (snap.headerKeys !== undefined && !isStringArray(snap.headerKeys)) return false;
  if (snap.definitionHash !== undefined && (typeof snap.definitionHash !== "string" || !SHA256_HEX_RE.test(snap.definitionHash))) {
    return false;
  }
  if (value.delta !== undefined && !isValidDelta(value.delta)) return false;
  if (value.action === "stash") {
    if (value.format !== "json" || !isValidDelta(value.delta)) return false;
    if (value.entryValue !== undefined && !isRecord(value.entryValue)) return false;
    if (value.backup !== undefined && !isRecord(value.backup)) return false;
    try {
      const extracted = extractEntryValueFromStash(value as unknown as StashedMcpEntry);
      if (!isRecord(extracted)) return false;
    } catch {
      return false;
    }
  }
  if (value.action === "set-enabled") {
    if (!isValidDelta(value.delta)) return false;
    if (!isRecord(value.previousEnabled) || typeof value.previousEnabled.existed !== "boolean") return false;
    if (!value.previousEnabled.existed && value.previousEnabled.value !== null) return false;
    if (value.previousEnabled.existed && typeof value.previousEnabled.value !== "boolean") return false;
  } else if (value.previousEnabled !== undefined) {
    if (!isRecord(value.previousEnabled) || typeof value.previousEnabled.existed !== "boolean") return false;
    if (!value.previousEnabled.existed && value.previousEnabled.value !== null) return false;
    if (value.previousEnabled.existed && typeof value.previousEnabled.value !== "boolean") return false;
  }
  return true;
}

function validateStashEntries(entries: unknown[], label: string): StashedMcpEntry[] {
  const seen = new Set<string>();
  for (const entry of entries) {
    if (!isValidStashEntry(entry)) {
      throw new PackdeckError(`MCP ownership record ${label} contains an invalid entry; refusing to overwrite backups`, "REFUSED");
    }
    if (seen.has(entry.id)) {
      throw new PackdeckError(`MCP ownership record ${label} contains duplicate id "${entry.id}"; refusing to overwrite backups`, "REFUSED");
    }
    seen.add(entry.id);
  }
  return entries as StashedMcpEntry[];
}

// Distinguish missing (ENOENT -> []) from unreadable, linked, oversized, or corrupt stash records so backups are never dropped.
export function loadStashedMcp(home: string): StashedMcpEntry[] {
  const stashPath = stashFilePath(home);
  const stat = fs.lstatSync(stashPath, { throwIfNoEntry: false });
  if (!stat) return [];
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new PackdeckError(`MCP ownership record ${stashPath} is not a regular file; refusing to modify MCP configs`, "REFUSED");
  }
  if (stat.size > MAX_STASH_FILE_BYTES) {
    throw new PackdeckError(`MCP ownership record ${stashPath} exceeds ${MAX_STASH_FILE_BYTES} bytes; refusing to overwrite`, "REFUSED");
  }
  let raw: string;
  try {
    raw = fs.readFileSync(stashPath, "utf8");
  } catch (err) {
    throw new PackdeckError(`cannot read MCP ownership record ${stashPath}: ${err instanceof Error ? err.message : String(err)}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new PackdeckError(`MCP ownership record ${stashPath} is corrupted JSON; refusing to overwrite backups`);
  }
  if (!isRecord(parsed) || parsed.version !== 1 || !Array.isArray(parsed.entries)) {
    throw new PackdeckError(`MCP ownership record ${stashPath} has an unexpected format or version; refusing to overwrite backups`);
  }
  return validateStashEntries(parsed.entries, stashPath);
}

function safeLoadStashedMcpForScan(home: string): { entries: StashedMcpEntry[]; error?: string } {
  try {
    return { entries: loadStashedMcp(home) };
  } catch (err) {
    return { entries: [], error: err instanceof Error ? err.message : String(err) };
  }
}

export function saveStashedMcp(home: string, entries: StashedMcpEntry[]): void {
  const stashPath = stashFilePath(home);
  validateStashEntries(entries, stashPath);
  const serialized = JSON.stringify({ version: 1, entries }, null, 2) + "\n";
  if (Buffer.byteLength(serialized, "utf8") > MAX_STASH_FILE_BYTES) {
    throw new PackdeckError(`MCP ownership record would exceed ${MAX_STASH_FILE_BYTES} bytes; refusing to write an unreadable backup`, "REFUSED");
  }
  writeSecretFile(stashPath, serialized);
  const readBack = loadStashedMcp(home);
  if (JSON.stringify(readBack) !== JSON.stringify(entries)) {
    throw new PackdeckError("MCP ownership record readback did not match written entries");
  }
}

// Hash the full lexical TOML table body and all direct/nested subtables (with only the owned `enabled` assignment
// removed) so unrecognized keys and indented/quoted/spaced subtables are covered identically.
function tomlNonFlagDefinitionHash(text: string, serverName: string): string {
  const def = tomlMcpServerDefinition(text, serverName);
  if (!def || def.ambiguous) return "";
  return sha256Text(def.nonFlagCanonical);
}
function definitionHashFromRaw(rawEntry: Record<string, unknown>, omitEnabled = true): string {
  const copy: Record<string, unknown> = Object.create(null);
  for (const [k, v] of Object.entries(rawEntry)) {
    if (omitEnabled && k === "enabled") continue;
    copy[k] = v;
  }
  return sha256Text(JSON.stringify(sortKeysDeep(copy)));
}

function sortKeysDeep(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeysDeep);
  if (!isRecord(value)) return value;
  const out: Record<string, unknown> = Object.create(null);
  for (const key of Object.keys(value).sort()) {
    out[key] = sortKeysDeep(value[key]);
  }
  return out;
}

function makeRedactedRecordFromEntry(
  entry: Record<string, unknown>,
  meta: {
    id: string;
    name: string;
    storage: McpStorageKind;
    rootId: string;
    packId: string;
    sourceFile: string;
    relativePath: string;
    harnesses: HarnessId[];
    enabled: boolean;
    stashed?: boolean;
    readOnlyReason?: string;
    opencodeStyle?: boolean;
  },
): McpServerRecord {
  let command: string | undefined;
  let args: string[] | undefined;
  if (meta.opencodeStyle && Array.isArray(entry.command) && entry.command.every((v) => typeof v === "string")) {
    const cmdArr = entry.command as string[];
    command = cmdArr.length > 0 ? redactCommandString(cmdArr[0]) : undefined;
    args = redactMcpArgs(cmdArr.slice(1));
  } else {
    if (typeof entry.command === "string") {
      command = redactCommandString(entry.command);
    }
    if (Array.isArray(entry.args) && entry.args.every((v) => typeof v === "string")) {
      args = redactMcpArgs(entry.args as string[]);
    }
  }
  const rawUrl = typeof entry.url === "string" ? entry.url : typeof entry.serverUrl === "string" ? entry.serverUrl : typeof entry.httpUrl === "string" ? entry.httpUrl : undefined;
  const urlInfo = rawUrl ? redactMcpUrl(rawUrl) : { url: undefined, host: null };
  const transport = detectTransport(entry, rawUrl, command);
  const envInfo = redactMcpMap(meta.opencodeStyle ? entry.environment : entry.env);
  // TOML servers can populate both headers and http_headers; keep the union so dotted headers never shadow http_headers.
  const headersRaw = meta.storage === "toml-mcp-servers"
    ? (isRecord(entry.http_headers) && isRecord(entry.headers)
      ? { ...entry.http_headers, ...entry.headers }
      : isRecord(entry.http_headers) ? entry.http_headers : entry.headers)
    : (entry.headers ?? entry.http_headers);
  const headerInfo = redactMcpMap(headersRaw);
  const canToggle = !meta.readOnlyReason;
  const mode = meta.readOnlyReason
    ? ("read-only" as const)
    : meta.storage === "json-opencode" || meta.storage === "toml-mcp-servers"
      ? ("config" as const)
      : ("stash" as const);
  const status = meta.stashed ? ("stashed" as const) : meta.enabled ? ("on" as const) : ("off-packdeck" as const);
  const states: HarnessEntityState[] = meta.harnesses.map((harness) => ({
    harness,
    status: meta.readOnlyReason ? (meta.enabled ? "on" : "off-external") : status,
    canToggle,
    mode,
    ...(meta.readOnlyReason ? { detail: meta.readOnlyReason } : {}),
  }));

  const sha256 = sha256Text(JSON.stringify(sortKeysDeep(entry)));

  return {
    id: meta.id,
    name: meta.name,
    transport,
    storage: meta.storage,
    sourceKind: "installed",
    rootId: meta.rootId,
    packId: meta.packId,
    ...(command !== undefined ? { command } : {}),
    ...(args !== undefined ? { args } : {}),
    ...(urlInfo.url !== undefined ? { url: urlInfo.url } : {}),
    host: urlInfo.host,
    ...(envInfo.keys.length > 0 ? { envKeys: envInfo.keys, env: envInfo.redacted } : {}),
    ...(headerInfo.keys.length > 0 ? { headerKeys: headerInfo.keys, headers: headerInfo.redacted } : {}),
    sourceFile: meta.sourceFile,
    relativePath: meta.relativePath,
    harnesses: meta.harnesses,
    states,
    enabled: meta.enabled,
    effectiveActive: meta.enabled,
    ...(meta.stashed ? { stashed: true } : {}),
    ...(meta.readOnlyReason ? { readOnlyReason: meta.readOnlyReason } : {}),
    sha256,
    duplicateStatus: { status: "unique" },
  };
}

interface JsonMcpSource {
  idPrefix: string;
  rootId: string;
  packId: string;
  harnesses: HarnessId[];
  filePath: string;
  relativePath: string;
  containerKey: "mcpServers" | "mcp";
  storage: McpStorageKind;
  opencodeStyle?: boolean;
}

function tomlMcpSources(homes: Homes) {
  const resolved = resolveHarnessHomes(homes);
  return (["codex", "grok"] as const).map((harness) => ({
    idPrefix: harness, rootId: harness, packId: `installed:${harness}`, harness, filePath: path.join(resolved[harness], "config.toml"),
  }));
}

export function mcpReaders(homes: Homes) {
  const sources = [...jsonMcpSources(homes), ...tomlMcpSources(homes)];
  const byPlace = new Map<string, Set<HarnessId>>();
  const place = (file: string) => sameSpelling(linkPlaces(file).at(-1)!);
  for (const source of sources) {
    const file = place(source.filePath);
    const agents = byPlace.get(file) ?? new Set<HarnessId>();
    for (const id of "harnesses" in source ? source.harnesses : [source.harness]) agents.add(id);
    byPlace.set(file, agents);
  }
  return (file: string) => byPlace.get(place(file)) ?? new Set<HarnessId>();
}

function jsonMcpSources(homes: Homes): JsonMcpSource[] {
  const resolved = resolveHarnessHomes(homes);
  return [
    { idPrefix: "claude-json", rootId: "claude", packId: "installed:claude", harnesses: ["claude"], filePath: claudeJsonPath(homes), relativePath: ".claude.json", containerKey: "mcpServers", storage: "json-mcp-servers" },
    { idPrefix: "claude-settings", rootId: "claude", packId: "installed:claude", harnesses: ["claude"], filePath: path.join(resolved.claude, "settings.json"), relativePath: "settings.json", containerKey: "mcpServers", storage: "json-mcp-servers" },
    { idPrefix: "cursor", rootId: "cursor", packId: "installed:cursor", harnesses: ["cursor"], filePath: path.join(resolved.cursor, "mcp.json"), relativePath: "mcp.json", containerKey: "mcpServers", storage: "json-mcp-servers" },
    { idPrefix: "gemini", rootId: "gemini", packId: "installed:gemini", harnesses: ["antigravity"], filePath: path.join(resolved.gemini, "mcp_config.json"), relativePath: "mcp_config.json", containerKey: "mcpServers", storage: "json-mcp-servers" },
    { idPrefix: "gemini-cli", rootId: "gemini-cli", packId: "installed:gemini-cli", harnesses: ["gemini-cli"], filePath: path.join(resolved.geminiCli, "settings.json"), relativePath: "settings.json", containerKey: "mcpServers", storage: "json-mcp-servers" },
    { idPrefix: "opencode", rootId: "opencode", packId: "installed:opencode", harnesses: ["opencode"], filePath: path.join(resolved.opencode, "opencode.json"), relativePath: "opencode.json", containerKey: "mcp", storage: "json-opencode", opencodeStyle: true },
    { idPrefix: "opencode-jsonc", rootId: "opencode", packId: "installed:opencode", harnesses: ["opencode"], filePath: path.join(resolved.opencode, "opencode.jsonc"), relativePath: "opencode.jsonc", containerKey: "mcp", storage: "json-opencode", opencodeStyle: true },
    { idPrefix: "copilot", rootId: "copilot", packId: "installed:copilot", harnesses: ["copilot"], filePath: path.join(resolved.copilot, "mcp-config.json"), relativePath: "mcp-config.json", containerKey: "mcpServers", storage: "json-mcp-servers" },
    { idPrefix: "copilot-mcp", rootId: "copilot", packId: "installed:copilot", harnesses: ["copilot"], filePath: path.join(resolved.copilot, "mcp.json"), relativePath: "mcp.json", containerKey: "mcpServers", storage: "json-mcp-servers" },
    { idPrefix: "pi", rootId: "pi", packId: "installed:pi", harnesses: ["pi"], filePath: path.join(resolved.pi, "mcp.json"), relativePath: "mcp.json", containerKey: "mcpServers", storage: "json-mcp-servers" },
    { idPrefix: "pi-settings", rootId: "pi", packId: "installed:pi", harnesses: ["pi"], filePath: path.join(resolved.pi, "settings.json"), relativePath: "settings.json", containerKey: "mcpServers", storage: "json-mcp-servers" },
  ];
}

function activeProfilesForServer(profiles: Profile[], part: ExecPart): string[] {
  return profiles
    .filter((p) => p.on)
    .filter((p) =>
      p.members.some(
        (m) =>
          (isWholePackMember(m) && m.packId === part.packId) ||
          (m.kind === "mcp" && m.memberId === part.id),
      ),
    )
    .map((p) => p.name);
}

type GeneratedMcpIndex = Map<
  string,
  Array<{
    profileName: string;
    parts: Map<string, string>;
    claude: Record<string, unknown> | null;
    grok: Record<string, unknown> | null;
    codex: Record<string, unknown> | null;
  }>
>;

function parseMcpServersMap(raw: string | null): Record<string, unknown> | null {
  const p = raw ? parseJsonOrJsonc(raw) : null;
  return p && isRecord(p.value) && isRecord(p.value.mcpServers) ? (p.value.mcpServers as Record<string, unknown>) : null;
}

function buildGeneratedMcpIndex(home: string, homes: Homes, profiles: Profile[]): GeneratedMcpIndex {
  const index: GeneratedMcpIndex = new Map();
  const resolved = resolveHarnessHomes(homes);
  for (const profile of profiles) {
    if (!profile.on) continue;
    const slug = pluginSlug(profile.name);
    const dir = path.join(home, "generated", "marketplace", "plugins", slug);
    const claudeRaw = safeReadText(path.join(dir, ".mcp.json"));
    const codexRaw = safeReadText(path.join(dir, "codex-mcp.json"));
    const grokRaw = safeReadText(path.join(resolved.grok, "plugins", slug, ".mcp.json"));
    const partsRaw = safeReadText(path.join(dir, PARTS_RECORD));
    const partsMap = new Map<string, string>();
    if (partsRaw) {
      const parsedParts = parseJsonOrJsonc(partsRaw);
      if (parsedParts && isRecord(parsedParts.value) && Array.isArray(parsedParts.value.parts)) {
        for (const row of parsedParts.value.parts) {
          if (isRecord(row) && typeof row.id === "string" && typeof row.hash === "string") {
            partsMap.set(row.id, row.hash);
          }
        }
      }
    }
    const claudeServers = parseMcpServersMap(claudeRaw);
    const codexServers = parseMcpServersMap(codexRaw);
    const grokServers = parseMcpServersMap(grokRaw);
    const keys = new Set([...Object.keys(claudeServers ?? {}), ...Object.keys(codexServers ?? {}), ...Object.keys(grokServers ?? {})]);
    for (const key of keys) {
      const list = index.get(key) ?? [];
      list.push({
        profileName: profile.name,
        parts: partsMap,
        claude: claudeServers && isRecord(claudeServers[key]) ? (claudeServers[key] as Record<string, unknown>) : null,
        grok: grokServers && isRecord(grokServers[key]) ? (grokServers[key] as Record<string, unknown>) : null,
        codex: codexServers && isRecord(codexServers[key]) ? (codexServers[key] as Record<string, unknown>) : null,
      });
      index.set(key, list);
    }
  }
  return index;
}

function entryMatchesPart(emitted: Record<string, unknown>, part: ExecPart, target: "claude" | "codex"): boolean {
  const expected = targetEntry(part, target);
  if ("reason" in expected) return false;
  return JSON.stringify(sortKeysDeep(emitted)) === JSON.stringify(sortKeysDeep(expected.entry));
}

function generatedProfilesForServer(
  index: GeneratedMcpIndex,
  profiles: Profile[],
  part: ExecPart,
): { activeProfiles: string[]; compatibleHarnesses: HarnessId[] } {
  const activeProfiles: string[] = [];
  const harnesses = new Set<HarnessId>();
  const candidateNames = new Set(activeProfilesForServer(profiles, part));
  const entries = index.get(part.key) ?? [];
  for (const row of entries) {
    if (!candidateNames.has(row.profileName)) continue;
    // Match exact winning part id + hash from .packdeck-parts.json so identical same-name declarations never both claim active.
    if (row.parts.get(part.id) !== part.hash) continue;
    let foundAny = false;
    if (row.claude && entryMatchesPart(row.claude, part, "claude")) {
      foundAny = true;
      harnesses.add("claude");
    }
    if (row.grok && entryMatchesPart(row.grok, part, "claude")) {
      foundAny = true;
      harnesses.add("grok");
    }
    if (row.codex && entryMatchesPart(row.codex, part, "codex")) {
      foundAny = true;
      harnesses.add("codex");
    }
    if (foundAny) activeProfiles.push(row.profileName);
  }
  return { activeProfiles, compatibleHarnesses: [...harnesses] };
}

export const LIBRARY_SERVER_HARNESSES: readonly HarnessId[] = ["claude", "codex", "grok"];

// A pack server's command or address as a person may be shown it, with secret values hidden.
export function shownLaunch(part: ExecPart): { command?: string; args?: string[]; url?: string; host: string | null; envKeys: string[]; headerKeys: string[] } {
  // Select address vs command fields by the full declaration URL_FIELDS set (url, serverUrl, httpUrl).
  const rawUrl =
    typeof part.entry.url === "string"
      ? part.entry.url
      : typeof part.entry.serverUrl === "string"
        ? part.entry.serverUrl
        : typeof part.entry.httpUrl === "string"
          ? part.entry.httpUrl
          : undefined;
  const hasUrlDecl = rawUrl !== undefined || part.host !== null;
  const urlInfo = hasUrlDecl ? redactMcpUrl(rawUrl ?? part.command) : { url: undefined, host: null };
  const command = hasUrlDecl
    ? undefined
    : part.launch && part.launch.length > 0
      ? redactMcpArg(part.launch[0])
      : redactCommandString(part.command);
  const args = !hasUrlDecl && part.launch && part.launch.length > 1 ? redactMcpArgs(part.launch.slice(1)) : undefined;
  return {
    ...(command !== undefined ? { command } : {}),
    ...(args !== undefined ? { args } : {}),
    ...(urlInfo.url !== undefined ? { url: urlInfo.url } : {}),
    host: urlInfo.host ?? part.host,
    envKeys: redactMcpMap(part.entry.env).keys,
    headerKeys: redactMcpMap(part.entry.headers ?? part.entry.http_headers).keys,
  };
}

function libraryServerRecord(
  generatedIndex: GeneratedMcpIndex,
  part: ExecPart,
  approvals: ReturnType<typeof loadApprovals>,
  active: { id: string; where: string; claude?: true; reader?: HarnessId }[],
  native: { agent: string; pluginId: string }[],
  profiles: Profile[],
  profilesError: string | undefined,
): McpServerRecord {
  const agreed = approvals.some((approval) => approval.id === part.id);
  const { activeIn, activeFor, oldCopies } = placesOf(active, part.id);
  const isApproved = approvedNow(approvals, part);
  const withoutCopies = part.refused ? "refused" : isApproved ? "allowed" : agreed ? "changed" : "needs-yes";
  const approvalStatus: NonNullable<McpServerRecord["approvalStatus"]> = activeIn.length > 0 ? "still-active" : withoutCopies;
  const emitted = isApproved && !part.refused ? generatedProfilesForServer(generatedIndex, profiles, part) : { activeProfiles: [], compatibleHarnesses: [] };
  const activeInProfiles = emitted.activeProfiles;
  const effectiveActive = activeIn.length > 0 || activeInProfiles.length > 0;
  const launch = shownLaunch(part);
  const { command, args } = launch;
  const urlInfo = { url: launch.url, host: launch.host };
  const envInfo = redactMcpMap(part.entry.env);
  const headerInfo = redactMcpMap(part.entry.headers ?? part.entry.http_headers);
  const transport = detectTransport(part.entry, urlInfo.url, command);
  const written: readonly HarnessId[] = emitted.compatibleHarnesses.length > 0 ? emitted.compatibleHarnesses : LIBRARY_SERVER_HARNESSES;
  // Packdeck writes no pack's tool server for Antigravity, so Antigravity is listed only while a copy from an earlier
  // version of Packdeck still holds this one there.
  const harnesses = [...new Set([...written, ...activeFor])];
  const rawWrites = part.refused ? undefined : shownEntries(part);
  const redactedWrites = rawWrites
    ? Object.fromEntries(Object.entries(rawWrites).map(([agent, entry]) => [agent, redactShownEntry(entry)]))
    : undefined;
  const states: HarnessEntityState[] = harnesses.map((harness) => ({
    harness,
    status: activeFor.includes(harness) ? "still-active" : withoutCopies,
    canToggle: false,
    mode: "approval",
    ...(part.refused ? { detail: part.refused } : {}),
  }));
  return {
    id: part.id,
    name: part.key,
    transport,
    storage: "library-part",
    sourceKind: "library",
    rootId: part.root,
    packId: part.packId,
    partId: part.id,
    config: part.config,
    ...(command !== undefined ? { command } : {}),
    ...(args !== undefined ? { args } : {}),
    ...(urlInfo.url !== undefined ? { url: urlInfo.url } : {}),
    host: urlInfo.host,
    ...(envInfo.keys.length > 0 ? { envKeys: envInfo.keys, env: envInfo.redacted } : {}),
    ...(headerInfo.keys.length > 0 ? { headerKeys: headerInfo.keys, headers: headerInfo.redacted } : {}),
    ...(redactedWrites ? { writes: redactedWrites } : {}),
    files: [...part.support.keys()],
    ...(native.length > 0 ? { nativePlugins: native } : {}),
    ...(activeIn.length > 0 ? { activeIn } : {}),
    ...(oldCopies.length > 0 ? { oldCopies } : {}),
    ...(activeInProfiles.length > 0 ? { activeInProfiles } : {}),
    effectiveActive,
    ...(isApproved && !part.refused && profilesError !== undefined ? { profilesUnread: true as const } : {}),
    ...(part.inText ? { declaredIn: part.config } : {}),
    loadedBy: part.ignored ? [] : part.inText ? PACKDECK_WRITES_IN_TEXT : PACKDECK_WRITES.server,
    sourceFile: part.config,
    relativePath: part.config,
    harnesses,
    states,
    enabled: effectiveActive,
    approvalHash: part.hash,
    approvalStatus,
    refused: part.refused,
    sha256: part.hash,
    duplicateStatus: { status: "unique" },
  };
}

// The agents that load a record's server now: one held only by a copy without a current yes loads in the agents whose copy
// holds it, not in every agent listed beside it.
function loadingAgents(record: McpServerRecord): HarnessId[] {
  if (!record.effectiveActive) return [];
  if (record.approvalStatus !== "still-active" || record.activeInProfiles?.length) return record.harnesses;
  return record.states.filter((state) => state.status === "still-active").map((state) => state.harness);
}

function assignDuplicateStatuses(records: McpServerRecord[]): void {
  const byName = new Map<string, McpServerRecord[]>();
  for (const rec of records) {
    const key = rec.name.toLowerCase();
    const list = byName.get(key) ?? [];
    list.push(rec);
    byName.set(key, list);
  }
  for (const group of byName.values()) {
    if (group.length < 2) continue;
    const realPaths = new Map(group.map((item) => [item, item.sourceKind === "installed" ? safeRealPath(item.sourceFile) : null]));
    for (const current of group) {
      const others = group.filter((other) => other !== current);
      const currentReal = realPaths.get(current);
      const linkedOthers = currentReal
        ? others.filter((other) => realPaths.get(other) === currentReal && other.rootId !== current.rootId)
        : [];
      const loading = loadingAgents(current);
      // Installed servers ignore a pack known to be off. When the profiles cannot be read, its target
      // agents can still share the name, but that alone never counts as a duplicate load.
      const unusedPack = current.sourceKind === "library" && !current.effectiveActive;
      const targets = current.effectiveActive ? loading : current.harnesses;
      const sharedAgents = (other: McpServerRecord) => {
        const agents = unusedPack || other.sourceKind === "installed" || other.profilesUnread ? other.harnesses : loadingAgents(other);
        return agents.filter((h) => targets.includes(h));
      };
      const overlappingOthers = others.filter((other) => sharedAgents(other).length > 0);
      const loadedToo = others
        .map((other) => ({ file: other.relativePath, agents: loadingAgents(other).filter((h) => loading.includes(h)) }))
        .filter(({ agents }) => agents.length > 0);
      if (linkedOthers.length > 0) {
        current.duplicateStatus = {
          status: "symlink-alias",
          harnesses: [...new Set(linkedOthers.flatMap(sharedAgents))],
          detail: `Also reached through a linked config file (${linkedOthers.map((o) => o.relativePath).join(", ")})`,
        };
      } else if (loadedToo.length > 0) {
        current.duplicateStatus = {
          status: "active-duplicate",
          harnesses: [...new Set(loadedToo.flatMap(({ agents }) => agents))],
          detail: `Active in ${loadedToo.length + 1} sources for overlapping agents (${loadedToo.map(({ agents, file }) => `${agents.join("/")}: ${file}`).join("; ")})`,
        };
      } else if (overlappingOthers.length > 0) {
        const approvedInactive = unusedPack && current.approvalStatus === "allowed";
        const sources = overlappingOthers.map((o) => `${o.packId}/${o.relativePath}`).join(", ");
        const unread = overlappingOthers.some((other) => other.profilesUnread);
        current.duplicateStatus = {
          status: "shadowed",
          harnesses: [...new Set(overlappingOthers.flatMap(sharedAgents))],
          detail: approvedInactive
            ? `Approved in library (${current.profilesUnread ? "Packdeck could not read your profiles to tell whether it is active" : "not active in any running profile"}); same name also appears in ${sources}`
            : `Same server name also appears in ${sources}${unread ? "; Packdeck could not read your profiles to tell whether the pack's server is active" : ""}`,
        };
      }
    }
  }
}

export interface RedactedPartSummary {
  id?: string;
  kind: "hook" | "server" | "command" | "agent" | "unknown" | "kept";
  packId?: string;
  root?: string;
  label?: string;
  name?: string;
  file?: string;
  config?: string;
  host?: string | null;
  status?: "needs-yes" | "allowed" | "changed" | "refused" | "still-active" | "kept";
  refused?: string | null;
  hash?: string;
  // The person refused this hash on the pack's list, so Home no longer asks about it.
  declined?: true;
  declaredIn?: string;
  loadedBy?: string[];
  activeIn?: string[];
  oldCopies?: string[];
  keptIn?: string[];
  notWritten?: string;
  leftOut?: string[];
}

export interface McpAuditContext {
  packs: ReturnType<typeof loadPacks>;
  profiles: Profile[];
  profilesError?: string;
  approvals: ReturnType<typeof loadApprovals>;
  inventory: Inventory;
  audited: ReturnType<typeof activeCopies>;
  takeovers: ReturnType<typeof discoverTakeovers>;
}

export function createMcpAuditContext(homes: Homes, home: string, readSettings?: SettingsReader): McpAuditContext {
  const packs = loadPacks(home);
  const { profiles, error: profilesError } = readProfiles(home);
  const approvals = loadApprovals(home);
  const inventory: Inventory = new Map();
  const audited = activeCopies(home, homes, approvals, inventory, undefined, readSettings);
  const takeovers = discoverTakeovers({ ...homes, inactiveAgents: [] }, packs, readSettings);
  return { packs, profiles, profilesError, approvals, inventory, audited, takeovers };
}

type UnreadableMcpSettings = (file: string) => void;

export function scanMcpAndPartSummaries(
  homes: Homes,
  home: string,
  ctx?: McpAuditContext,
  includeSummaries = true,
  unreadableSettings?: UnreadableMcpSettings,
): { mcpServers: McpServerRecord[]; partSummaries: RedactedPartSummary[]; unreadPackFiles: UnreadPackFile[]; stashError?: string } {
  const audit = ctx ?? createMcpAuditContext(homes, home);
  const records: McpServerRecord[] = [];
  const partSummaries: RedactedPartSummary[] = [];
  const unreadPackFiles: UnreadPackFile[] = [];
  const stashRead = safeLoadStashedMcpForScan(home);
  const stashLockReason = stashRead.error
    ? "MCP ownership record is unreadable or invalid; switches are disabled until repaired"
    : undefined;
  const stashed = stashRead.entries;
  const stashedById = new Map(stashed.map((item) => [item.id, item]));
  const seenIds = new Set<string>();
  const generatedIndex = buildGeneratedMcpIndex(home, homes, audit.profiles);

  for (const source of jsonMcpSources(homes)) {
    const raw = safeReadText(source.filePath);
    if (!raw) continue;
    const parsed = parseJsonOrJsonc(raw);
    if (!parsed || !isRecord(parsed.value)) continue;
    const container = parsed.value[source.containerKey];
    if (!isRecord(container)) continue;

    let fileReadOnlyReason: string | undefined;
    let containerSpan: { open: number; close: number } | null = null;
    try {
      const rootSpan = findObjectSpanJsonc(raw, []);
      if (!rootSpan) fileReadOnlyReason = "top-level JSON/JSONC value is not an editable object";
      else if (hasDuplicateKeysInObjectJsonc(raw, rootSpan)) {
        fileReadOnlyReason = "top-level config contains duplicate keys; left read-only";
      } else {
        containerSpan = findObjectSpanJsonc(raw, [source.containerKey]);
        if (!containerSpan) fileReadOnlyReason = `${source.containerKey} is not an editable object`;
        else if (hasDuplicateKeysInObjectJsonc(raw, containerSpan)) {
          fileReadOnlyReason = `${source.containerKey} contains duplicate keys; left read-only`;
        }
      }
    } catch {
      fileReadOnlyReason = "JSON/JSONC structure could not be edited safely";
    }

    for (const [serverKey, rawEntry] of Object.entries(container)) {
      if (!isRecord(rawEntry)) continue;
      const id = `${source.idPrefix}:mcp:${serverKey}`;
      seenIds.add(id);
      let readOnlyReason = fileReadOnlyReason;
      if (!readOnlyReason && containerSpan) {
        try {
          const entrySpan = findObjectSpanJsonc(raw, [source.containerKey, serverKey]);
          if (entrySpan && hasDuplicateKeysInObjectJsonc(raw, entrySpan)) {
            readOnlyReason = `server "${serverKey}" contains duplicate keys; left read-only`;
          }
        } catch {
          readOnlyReason = `server "${serverKey}" could not be parsed safely`;
        }
      }
      const isDisabledFlag = source.opencodeStyle
        ? rawEntry.enabled === false
        : rawEntry.disabled === true || rawEntry.enabled === false;
      const hasStash = stashedById.has(id);
      const effectiveReadOnly =
        stashLockReason ??
        readOnlyReason ??
        (isDisabledFlag && !hasStash ? "Disabled externally; Packdeck did not disable it and will not overwrite it" : undefined);
      records.push(
        makeRedactedRecordFromEntry(rawEntry, {
          id,
          name: serverKey,
          storage: source.storage,
          rootId: source.rootId,
          packId: source.packId,
          sourceFile: source.filePath,
          relativePath: source.relativePath,
          harnesses: source.harnesses,
          enabled: !isDisabledFlag,
          stashed: hasStash && isDisabledFlag,
          readOnlyReason: effectiveReadOnly,
          opencodeStyle: source.opencodeStyle,
        }),
      );
    }
  }

  for (const source of tomlMcpSources(homes)) {
    const raw = safeReadText(source.filePath);
    if (!raw) continue;
    let parsed: ReturnType<typeof parseTomlMcpServers>;
    try {
      parsed = settingsRead(source.filePath, () => parseTomlMcpServers(raw), () => []);
    } catch (error) {
      if (!unreadableSettings) throw error;
      unreadableSettings(source.filePath);
      continue;
    }
    for (const server of parsed) {
      const id = `${source.idPrefix}:mcp:${server.name}`;
      seenIds.add(id);
      const enabled = server.enabled !== false;
      const stashedEntry = stashedById.get(id);
      const def = tomlMcpServerDefinition(raw, server.name);
      const invalidScalarEnabled = Boolean(def && def.hasEnabled && def.enabledRaw !== "true" && def.enabledRaw !== "false");
      const readOnlyReason = stashLockReason
        ?? (!server.canEditEnabled
          ? server.readOnlyReason
          : !def
            ? "TOML table could not be located lexically; left read-only"
            : def.ambiguous
              ? (def.ambiguousReason ?? "ambiguous TOML server definition; left read-only")
              : invalidScalarEnabled
                ? TOML_INVALID_ENABLED_REASON
                : !enabled && !stashedEntry
                  ? "Disabled externally; Packdeck did not disable it and will not overwrite it"
                  : undefined);
      const rec = makeRedactedRecordFromEntry(server.rawValues, {
        id,
        name: server.name,
        storage: "toml-mcp-servers",
        rootId: source.rootId,
        packId: source.packId,
        sourceFile: source.filePath,
        relativePath: "config.toml",
        harnesses: [source.harness],
        enabled,
        stashed: Boolean(stashedEntry && !enabled),
        readOnlyReason,
      });
      if (def) rec.sha256 = sha256Text(def.fullCanonical);
      records.push(rec);
    }
  }

  for (const entry of stashed) {
    if (seenIds.has(entry.id) || entry.action !== "stash") continue;
    records.push(projectStashedMcpRecord(entry, "Disabled by Packdeck; toggle on or run Restore to put back exact bytes"));
  }

  const active = audit.audited.filter((item) => !item.kept);
  const listed = new Set<string>();
  const allowPackageRunners = packageRunnersAllowed(home);
  const refusals = loadRefusals(home);
  for (const pack of audit.packs) {
    const filesRoot = packFilesRoot(home, pack.id);
    const native = audit.takeovers.filter((item) => item.packId === pack.id).map(({ agent, pluginId }) => ({ agent, pluginId }));
    const read = packParts(filesRoot, pack, audit.inventory, { allowPackageRunners });
    unreadPackFiles.push(...read.unreadFiles);
    for (const parts of read) {
      const root = path.relative(filesRoot, parts.root).split(path.sep).join("/") || ".";
      for (const server of parts.servers) {
        listed.add(server.id);
        const rec = libraryServerRecord(generatedIndex, server, audit.approvals, active, native, audit.profiles, audit.profilesError);
        records.push(rec);
        if (includeSummaries) {
          partSummaries.push({
            id: server.id,
            kind: "server",
            packId: pack.id,
            root,
            label: server.label,
            name: server.key,
            config: server.config,
            host: rec.host,
            status: rec.approvalStatus,
            refused: server.refused,
            hash: server.hash,
            ...(declinedNow(refusals, server) ? { declined: true as const } : {}),
            ...(server.inText ? { declaredIn: server.config } : {}),
            ...(rec.activeIn ? { activeIn: rec.activeIn } : {}),
            ...(rec.oldCopies ? { oldCopies: rec.oldCopies } : {}),
            loadedBy: rec.loadedBy,
          });
        }
      }
      if (!includeSummaries) continue;
      for (const hook of parts.hooks) {
        listed.add(hook.id);
        const agreed = audit.approvals.some((a) => a.id === hook.id);
        const { activeIn, oldCopies } = placesOf(active, hook.id);
        const status: RedactedPartSummary["status"] =
          activeIn.length > 0 ? "still-active" : hook.refused ? "refused" : approvedNow(audit.approvals, hook) ? "allowed" : agreed ? "changed" : "needs-yes";
        partSummaries.push({
          id: hook.id,
          kind: "hook",
          packId: pack.id,
          root,
          label: hook.label,
          name: hook.key,
          config: hook.config,
          status,
          refused: hook.refused,
          hash: hook.hash,
          ...(declinedNow(refusals, hook) ? { declined: true as const } : {}),
          ...(hook.inText ? { declaredIn: hook.config } : {}),
          ...(activeIn.length > 0 ? { activeIn } : {}),
          ...(oldCopies.length > 0 ? { oldCopies } : {}),
          loadedBy: hook.ignored ? [] : hook.inText ? PACKDECK_WRITES_IN_TEXT : PACKDECK_WRITES.hook,
        });
      }
      for (const cmd of parts.commands) {
        partSummaries.push({
          id: libraryCommandId(pack.id, root, cmd.file),
          kind: "command",
          packId: pack.id,
          root,
          name: cmd.name,
          file: cmd.file,
          loadedBy: PACKDECK_WRITES.command,
          ...(cmd.written === null ? { notWritten: "its front matter is in a form Packdeck does not read" } : cmd.unreadable.length > 0 ? { leftOut: cmd.unreadable } : {}),
        });
      }
      for (const agent of parts.agents) {
        partSummaries.push({
          id: `library:${pack.id}:${root}:${agent.file}`,
          kind: "agent",
          packId: pack.id,
          root,
          name: agent.name,
          file: agent.file,
          loadedBy: PACKDECK_WRITES.agent,
          ...(agent.written === null ? { notWritten: "its front matter is in a form Packdeck does not read" } : agent.unreadable.length > 0 ? { leftOut: agent.unreadable } : {}),
        });
      }
    }
  }

  if (includeSummaries) {
    partSummaries.push(...unlistedParts(active.filter((item) => !listed.has(item.id))));
    for (const item of audit.audited) {
      if (!item.kept) continue;
      partSummaries.push({ id: item.id, kind: "kept", status: "kept", keptIn: [item.where] });
    }
  }

  records.sort((a, b) => a.name.localeCompare(b.name) || a.sourceKind.localeCompare(b.sourceKind) || a.id.localeCompare(b.id));
  assignDuplicateStatuses(records);
  return { mcpServers: records, partSummaries, unreadPackFiles, ...(stashRead.error ? { stashError: stashRead.error } : {}) };
}

export interface RawMcpEntry {
  harnesses: HarnessId[];
  file: string;
  name: string;
  // A project-scoped entry in .claude.json; it names the project folder.
  project?: string;
  entry: Record<string, unknown>;
}

// The installed servers exactly as their files hold them, for a reader that must judge the literal values and
// never shows them. Reads only. Unlike the switching scan it reads a settings file through a link, as dotfile
// managers keep them, since nothing is written back. A file that is missing is skipped; one that is present but
// cannot be read or parsed is named in `unreadable`.
export function readRawInstalledMcpEntries(homes: Homes): { entries: RawMcpEntry[]; unreadable: string[] } {
  const entries: RawMcpEntry[] = [];
  const unreadable: string[] = [];
  // null when the file is missing; undefined when it is there, or cannot be looked at, but cannot be read as text.
  const read = (file: string): string | null | undefined => {
    try {
      fs.lstatSync(file);
    } catch (error) {
      return ["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "") ? null : undefined;
    }
    try {
      const stat = fs.statSync(file);
      if (!stat.isFile() || stat.size > RAW_MCP_FILE_BYTES) return undefined;
      return fs.readFileSync(file, "utf8");
    } catch {
      return undefined;
    }
  };
  for (const source of jsonMcpSources(homes)) {
    const raw = read(source.filePath);
    if (raw === null) continue;
    const parsed = raw === undefined ? null : parseJsonOrJsonc(raw);
    if (!parsed || !isRecord(parsed.value)) {
      unreadable.push(source.filePath);
      continue;
    }
    const collect = (container: unknown, project?: string): void => {
      if (!isRecord(container)) return;
      for (const [name, entry] of Object.entries(container)) {
        if (isRecord(entry)) entries.push({ harnesses: source.harnesses, file: source.filePath, name, ...(project ? { project } : {}), entry });
      }
    };
    collect(parsed.value[source.containerKey]);
    if (source.idPrefix === "claude-json" && isRecord(parsed.value.projects)) {
      for (const [project, settings] of Object.entries(parsed.value.projects)) {
        if (isRecord(settings)) collect(settings.mcpServers, project);
      }
    }
  }
  const resolved = resolveHarnessHomes(homes);
  for (const [harness, home] of [["codex", resolved.codex], ["grok", resolved.grok]] as const) {
    const file = path.join(home, "config.toml");
    const raw = read(file);
    if (raw === null) continue;
    let servers: ReturnType<typeof readTomlMcpServerTrees> = null;
    try {
      servers = raw === undefined ? null : readTomlMcpServerTrees(raw);
    } catch {
      // A header key with a bad escape throws while being read; the file is named as unread below.
    }
    if (!servers) {
      unreadable.push(file);
      continue;
    }
    for (const server of servers) entries.push({ harnesses: [harness], file, name: server.name, entry: server.values });
  }
  return { entries, unreadable };
}

export function scanMcpServers(homes: Homes, home: string, ctx?: McpAuditContext, unreadableSettings?: UnreadableMcpSettings): McpServerRecord[] {
  return scanMcpAndPartSummaries(homes, home, ctx, false, unreadableSettings).mcpServers;
}

// --- Comment- and trailing-comma-aware JSON/JSONC span helpers (preserves comments & unrelated bytes verbatim). ---

function skipSpaceAndComments(text: string, index: number): number {
  let i = index;
  while (i < text.length) {
    if (/\s/.test(text[i])) {
      i++;
      continue;
    }
    if (text[i] === "/" && text[i + 1] === "/") {
      i += 2;
      while (i < text.length && text[i] !== "\n") i++;
      continue;
    }
    if (text[i] === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      if (end < 0) throw new PackdeckError("unterminated JSONC block comment");
      i = end + 2;
      continue;
    }
    break;
  }
  return i;
}

function readJsonStringEnd(text: string, start: number): { value: string; end: number } {
  let index = start + 1;
  while (index < text.length) {
    const ch = text[index];
    if (ch === "\\") {
      index += 2;
      continue;
    }
    if (ch === '"') {
      const value = JSON.parse(text.slice(start, index + 1)) as string;
      return { value, end: index + 1 };
    }
    index++;
  }
  throw new PackdeckError("unterminated JSON string");
}

function matchingBracketJsonc(text: string, start: number, open: string, close: string): number {
  let depth = 0;
  let index = start;
  while (index < text.length) {
    const ch = text[index];
    if (ch === '"') {
      index = readJsonStringEnd(text, index).end;
      continue;
    }
    if (ch === "/" && text[index + 1] === "/") {
      index += 2;
      while (index < text.length && text[index] !== "\n") index++;
      continue;
    }
    if (ch === "/" && text[index + 1] === "*") {
      const end = text.indexOf("*/", index + 2);
      if (end < 0) throw new PackdeckError("unterminated JSONC block comment");
      index = end + 2;
      continue;
    }
    if (ch === open) depth++;
    else if (ch === close) {
      depth--;
      if (depth === 0) return index;
    }
    index++;
  }
  throw new PackdeckError(`unclosed ${open}`);
}

function skipJsoncValue(text: string, start: number): number {
  const ch = text[start];
  if (ch === '"') return readJsonStringEnd(text, start).end;
  if (ch === "{") return matchingBracketJsonc(text, start, "{", "}") + 1;
  if (ch === "[") return matchingBracketJsonc(text, start, "[", "]") + 1;
  let index = start;
  while (index < text.length && !/[\s,}\]/]/.test(text[index])) index++;
  return index;
}

function findObjectSpanJsonc(text: string, pathSegments: string[]): { open: number; close: number } | null {
  let index = skipSpaceAndComments(text, 0);
  if (text[index] !== "{") return null;
  let span = { open: index, close: matchingBracketJsonc(text, index, "{", "}") };
  for (const segment of pathSegments) {
    const prop = findPropertyInObjectJsonc(text, span, segment);
    if (!prop || text[prop.valueStart] !== "{") return null;
    span = { open: prop.valueStart, close: matchingBracketJsonc(text, prop.valueStart, "{", "}") };
  }
  return span;
}

function listPropertiesInObjectJsonc(
  text: string,
  object: { open: number; close: number },
): Array<{ key: string; keyStart: number; valueStart: number; valueEnd: number }> {
  const props: Array<{ key: string; keyStart: number; valueStart: number; valueEnd: number }> = [];
  let index = object.open + 1;
  while (index < object.close) {
    index = skipSpaceAndComments(text, index);
    if (index >= object.close || text[index] === "}") break;
    if (text[index] !== '"') throw new PackdeckError("expected JSON property key");
    const keyStart = index;
    const parsed = readJsonStringEnd(text, index);
    index = skipSpaceAndComments(text, parsed.end);
    if (text[index] !== ":") throw new PackdeckError("expected colon after JSON property key");
    const valueStart = skipSpaceAndComments(text, index + 1);
    const valueEnd = skipJsoncValue(text, valueStart);
    props.push({ key: parsed.value, keyStart, valueStart, valueEnd });
    index = skipSpaceAndComments(text, valueEnd);
    if (text[index] === ",") index++;
  }
  return props;
}

function hasDuplicateKeysInObjectJsonc(text: string, object: { open: number; close: number }): boolean {
  const seen = new Set<string>();
  for (const prop of listPropertiesInObjectJsonc(text, object)) {
    if (seen.has(prop.key)) return true;
    seen.add(prop.key);
  }
  return false;
}

function findPropertyInObjectJsonc(
  text: string,
  object: { open: number; close: number },
  key: string,
): { keyStart: number; valueStart: number; valueEnd: number } | null {
  const found = listPropertiesInObjectJsonc(text, object).find((p) => p.key === key);
  return found ?? null;
}

function assertValidJsonc(text: string): void {
  const parsed = parseJsonOrJsonc(text);
  if (!parsed || !isRecord(parsed.value)) {
    throw new PackdeckError("edited JSON/JSONC file did not validate");
  }
}

function endOfLineCommentsJsonc(text: string, from: number, limit: number): number {
  let i = from;
  let end = from;
  while (i < limit) {
    while (i < limit && (text[i] === " " || text[i] === "\t")) i++;
    if (i >= limit || text[i] === "\n" || text[i] === "\r") break;
    if (text[i] === "/" && text[i + 1] === "/") {
      i += 2;
      while (i < limit && text[i] !== "\n" && text[i] !== "\r") i++;
      end = i;
      break;
    }
    if (text[i] === "/" && text[i + 1] === "*") {
      const close = text.indexOf("*/", i + 2);
      if (close < 0 || close + 2 > limit) throw new PackdeckError("unterminated JSONC block comment");
      i = close + 2;
      end = i;
      continue;
    }
    break;
  }
  return end;
}

function setPropertyInObjectJsonc(text: string, objectPath: string[], key: string, value: unknown | undefined): string {
  const object = findObjectSpanJsonc(text, objectPath);
  if (!object) throw new PackdeckError(`missing ${objectPath.join(".")}`);
  const existing = findPropertyInObjectJsonc(text, object, key);
  if (value === undefined) {
    if (!existing) return text;
    return removeSpanForProperty(text, object, existing).afterText;
  }
  const rendered = JSON.stringify(value);
  if (existing) {
    const next = text.slice(0, existing.valueStart) + rendered + text.slice(existing.valueEnd);
    assertValidJsonc(next);
    return next;
  }
  const newline = text.match(/\r?\n/)?.[0] ?? "\n";
  const inner = text.slice(object.open + 1, object.close);
  const props = listPropertiesInObjectJsonc(text, object);
  const line = `${newline}  ${JSON.stringify(key)}: ${rendered}`;
  let next: string;
  if (props.length === 0) {
    // Preserve any comments inside an otherwise empty object by inserting before its closing brace.
    const hasComments = inner.includes("//") || inner.includes("/*");
    if (inner.includes("\n") || hasComments) {
      const insertAt = object.close;
      const prefix = inner.length > 0 && !inner.endsWith("\n") && !inner.endsWith(" ") ? " " : "";
      next = text.slice(0, insertAt) + prefix + `${JSON.stringify(key)}: ${rendered}${hasComments ? newline : ""}` + text.slice(insertAt);
    } else {
      next = text.slice(0, object.open + 1) + ` ${JSON.stringify(key)}: ${rendered} ` + text.slice(object.close);
    }
  } else {
    const last = props[props.length - 1];
    const afterLast = skipSpaceAndComments(text, last.valueEnd);
    const hasTrailingComma = text[afterLast] === ",";
    // Attach a missing comma directly after the last value, then insert the new line after any comment ending that line.
    const commaAt = hasTrailingComma ? afterLast + 1 : last.valueEnd;
    const insertAt = endOfLineCommentsJsonc(text, commaAt, object.close);
    next = hasTrailingComma
      ? text.slice(0, insertAt) + line + text.slice(insertAt)
      : text.slice(0, commaAt) + "," + text.slice(commaAt, insertAt) + line + text.slice(insertAt);
  }
  assertValidJsonc(next);
  return next;
}

function removeSpanForProperty(
  text: string,
  object: { open: number; close: number },
  prop: { keyStart: number; valueStart: number; valueEnd: number },
): { afterText: string; delta: { start: number; removed: string; replaced: string; valueOffset: number; valueLength: number } } {
  // Cut the line ending before the property only when nothing but spaces follows the removed span on its line;
  // otherwise trailing text (a closing brace, another property, or a note) would join a preceding // comment line.
  const lineCutBefore = (from: number, floor: number, afterRemoved: number): number => {
    let tail = afterRemoved;
    while (tail < text.length && (text[tail] === " " || text[tail] === "\t")) tail++;
    if (tail < text.length && text[tail] !== "\n" && text[tail] !== "\r") return from;
    let lineStart = from;
    while (lineStart > floor && (text[lineStart - 1] === " " || text[lineStart - 1] === "\t")) lineStart--;
    if (lineStart > floor && text[lineStart - 1] === "\n") {
      let cut = lineStart - 1;
      if (cut > floor && text[cut - 1] === "\r") cut--;
      return cut;
    }
    return from;
  };
  let start = prop.keyStart;
  let end = prop.valueEnd;
  const after = skipSpaceAndComments(text, end);
  if (text[after] === ",") {
    // If a comment sits between valueEnd and ',', keep the comment and remove only the trailing comma + property.
    if (after > end && (text.slice(end, after).includes("//") || text.slice(end, after).includes("/*"))) {
      const keptComment = text.slice(end, after);
      const removed = text.slice(start, after + 1);
      const afterText = text.slice(0, start) + keptComment + text.slice(after + 1);
      assertValidJsonc(afterText);
      return { afterText, delta: { start, removed, replaced: keptComment, valueOffset: prop.valueStart - start, valueLength: prop.valueEnd - prop.valueStart } };
    }
    end = after + 1;
    start = lineCutBefore(start, 0, end);
  } else {
    const props = listPropertiesInObjectJsonc(text, object);
    const index = props.findIndex((item) => item.keyStart === prop.keyStart);
    const prev = index > 0 ? props[index - 1] : null;
    const commaAt = prev ? skipSpaceAndComments(text, prev.valueEnd) : -1;
    if (commaAt >= 0 && text[commaAt] === ",") {
      const keptBetween = text.slice(commaAt + 1, prop.keyStart);
      if (keptBetween.includes("//") || keptBetween.includes("/*")) {
        const kept = text.slice(commaAt + 1, lineCutBefore(prop.keyStart, commaAt + 1, prop.valueEnd));
        const removed = text.slice(commaAt, prop.valueEnd);
        const afterText = text.slice(0, commaAt) + kept + text.slice(prop.valueEnd);
        assertValidJsonc(afterText);
        return {
          afterText,
          delta: {
            start: commaAt,
            removed,
            replaced: kept,
            valueOffset: prop.valueStart - commaAt,
            valueLength: prop.valueEnd - prop.valueStart,
          },
        };
      }
      start = commaAt;
    } else {
      start = lineCutBefore(prop.keyStart, 0, prop.valueEnd);
    }
  }
  const removed = text.slice(start, end);
  const afterText = text.slice(0, start) + text.slice(end);
  assertValidJsonc(afterText);
  return { afterText, delta: { start, removed, replaced: "", valueOffset: prop.valueStart - start, valueLength: prop.valueEnd - prop.valueStart } };
}

function assertJsoncEditable(text: string, containerPath: string[], serverKey?: string): void {
  const parsed = parseJsonOrJsonc(text);
  if (!parsed || !isRecord(parsed.value)) {
    throw new PackdeckError("top-level JSON/JSONC value is not an editable object");
  }
  const rootSpan = findObjectSpanJsonc(text, []);
  if (!rootSpan) throw new PackdeckError("top-level JSON/JSONC value is not an editable object");
  if (hasDuplicateKeysInObjectJsonc(text, rootSpan)) {
    throw new PackdeckError("top-level config contains duplicate keys; refusing to edit", "REFUSED");
  }
  if (containerPath.length > 0) {
    const containerSpan = findObjectSpanJsonc(text, containerPath);
    if (!containerSpan) {
      const parentSpan = findObjectSpanJsonc(text, containerPath.slice(0, -1));
      const existing = parentSpan ? findPropertyInObjectJsonc(text, parentSpan, containerPath[containerPath.length - 1]) : null;
      throw new PackdeckError(existing ? `${containerPath.join(".")} is not an object` : `missing ${containerPath.join(".")} object`);
    }
    if (hasDuplicateKeysInObjectJsonc(text, containerSpan)) {
      throw new PackdeckError(`${containerPath.join(".")} contains duplicate keys; refusing to edit`, "REFUSED");
    }
  }
  if (serverKey !== undefined) {
    const entrySpan = findObjectSpanJsonc(text, [...containerPath, serverKey]);
    if (entrySpan && hasDuplicateKeysInObjectJsonc(text, entrySpan)) {
      throw new PackdeckError(`server "${serverKey}" contains duplicate keys; refusing to edit`, "REFUSED");
    }
  }
}

export function assertUnambiguousMcpJson(text: string): void {
  assertJsoncEditable(text, []);
}

function assertNoDuplicateKeysRecursiveJsonc(text: string, span: { open: number; close: number }, label: string): void {
  if (hasDuplicateKeysInObjectJsonc(text, span)) {
    throw new PackdeckError(`${label} contains duplicate keys; refusing to read`);
  }
  for (const prop of listPropertiesInObjectJsonc(text, span)) {
    if (text[prop.valueStart] === "{") {
      assertNoDuplicateKeysRecursiveJsonc(text, { open: prop.valueStart, close: matchingBracketJsonc(text, prop.valueStart, "{", "}") }, `${label}.${prop.key}`);
    }
  }
}

export interface RawInstalledMcpSource {
  id: string;
  name: string;
  harnesses: HarnessId[];
  file: string;
  relativePath: string;
  storage: McpStorageKind;
  opencodeStyle: boolean;
  rawEntry: Record<string, unknown>;
  entrySha256: string;
}

function readPlainMcpFile(filePath: string): { text: string; sha256: string } | null {
  const folder = path.dirname(filePath);
  const parent = fs.lstatSync(folder, { bigint: true, throwIfNoEntry: false });
  if (!parent) return null;
  if (!parent.isDirectory() || parent.ino === 0n) {
    throw new PackdeckError(`cannot safely read ${path.basename(filePath)}: parent folder is not a regular directory`);
  }
  const stat = fs.lstatSync(filePath, { bigint: true, throwIfNoEntry: false });
  if (!stat) return null;
  if (stat.isSymbolicLink() || !stat.isFile() || stat.nlink !== 1n || stat.ino === 0n || stat.size > BigInt(MAX_SCAN_FILE_BYTES)) {
    throw new PackdeckError(`refusing to read ${path.basename(filePath)}: not a plain unlinked file within the size limit`);
  }
  const bytes = readPlain(filePath, folder, stat, (fd) => {
    const buffer = Buffer.alloc(Number(stat.size) + 1);
    let used = 0;
    for (let count; used < buffer.length && (count = fs.readSync(fd, buffer, used, buffer.length - used, null)) > 0;) used += count;
    if (BigInt(used) !== stat.size) throw new PackdeckError(`${path.basename(filePath)} changed while reading`);
    return buffer.subarray(0, used);
  });
  const text = bytes.toString("utf8");
  if (!Buffer.from(text).equals(bytes)) throw new PackdeckError(`${path.basename(filePath)} is not valid UTF-8`);
  return { text, sha256: sha256Text(text) };
}

function decodeTomlKeyToken(token: string): string {
  if (token.startsWith("'") && token.endsWith("'")) return token.slice(1, -1);
  if (token.startsWith('"') && token.endsWith('"')) {
    const escapes: Record<string, string> = { b: "\b", t: "\t", n: "\n", f: "\f", r: "\r", '"': '"', "\\": "\\" };
    return token.slice(1, -1).replace(/\\(?:(u[0-9A-Fa-f]{4}|U[0-9A-Fa-f]{8})|(.))/gs, (_all, hex: string | undefined, plain: string | undefined) => {
      if (hex !== undefined) {
        const code = Number.parseInt(hex.slice(1), 16);
        if (code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) throw new Error("invalid TOML escape");
        return String.fromCodePoint(code);
      }
      if (plain !== undefined && Object.hasOwn(escapes, plain)) return escapes[plain];
      throw new Error("invalid TOML escape");
    });
  }
  return token;
}

function hasDuplicateTomlMcpKeys(text: string, serverName: string): boolean {
  let header: string[] = [];
  const seen = new Map<string, Set<string>>();
  for (const statement of tomlStatements(text)) {
    if ("header" in statement) {
      const isArray = statement.header.startsWith("[[");
      const inner = statement.header.slice(isArray ? 2 : 1, isArray ? -2 : -1);
      header = Array.from(inner.matchAll(/(?:[A-Za-z0-9_-]+|"(?:\\.|[^"\\])*"|'[^']*')/g), ([token]) => decodeTomlKeyToken(token));
      continue;
    }
    if (!statement.keys) return true;
    const full = [...header, ...statement.keys];
    if (full[0] !== "mcp_servers" || full[1] !== serverName) continue;
    const parentKey = JSON.stringify(full.slice(0, -1));
    const leaf = full[full.length - 1];
    const bucket = seen.get(parentKey) ?? new Set<string>();
    if (bucket.has(leaf)) return true;
    bucket.add(leaf);
    seen.set(parentKey, bucket);
  }
  return false;
}

// Reads a single installed MCP server entry directly from its plain settings file without redacting values,
// strictly for server-side translation into src/mcp-translate.ts. Never return rawEntry over IPC.
export function readRawInstalledMcpSource(homes: Homes, id: string): RawInstalledMcpSource | null {
  const jsonSource = jsonMcpSources(homes).find((s) => id.startsWith(`${s.idPrefix}:mcp:`));
  if (jsonSource) {
    const serverKey = id.slice(`${jsonSource.idPrefix}:mcp:`.length);
    const read = readPlainMcpFile(jsonSource.filePath);
    if (!read) return null;
    const parsed = parseJsonOrJsonc(read.text);
    if (!parsed || !isRecord(parsed.value)) {
      throw new PackdeckError(`${jsonSource.relativePath} could not be parsed as a JSON object`);
    }
    assertJsoncEditable(read.text, [jsonSource.containerKey], serverKey);
    const entrySpan = findObjectSpanJsonc(read.text, [jsonSource.containerKey, serverKey]);
    if (!entrySpan) return null;
    assertNoDuplicateKeysRecursiveJsonc(read.text, entrySpan, serverKey);
    const container = parsed.value[jsonSource.containerKey];
    const rawEntry = isRecord(container) ? container[serverKey] : null;
    if (!isRecord(rawEntry)) return null;
    return {
      id,
      name: serverKey,
      harnesses: jsonSource.harnesses,
      file: jsonSource.filePath,
      relativePath: jsonSource.relativePath,
      storage: jsonSource.storage,
      opencodeStyle: Boolean(jsonSource.opencodeStyle),
      rawEntry,
      entrySha256: sha256Text(JSON.stringify(sortKeysDeep(rawEntry))),
    };
  }
  if (id.startsWith("codex:mcp:") || id.startsWith("grok:mcp:")) {
    const isCodex = id.startsWith("codex:mcp:");
    const harness: HarnessId = isCodex ? "codex" : "grok";
    const serverName = id.slice(isCodex ? "codex:mcp:".length : "grok:mcp:".length);
    const resolved = resolveHarnessHomes(homes);
    const file = path.join(isCodex ? resolved.codex : resolved.grok, "config.toml");
    const read = readPlainMcpFile(file);
    if (!read) return null;
    let def: ReturnType<typeof tomlMcpServerDefinition> = null;
    try {
      def = tomlMcpServerDefinition(read.text, serverName);
    } catch {
      throw new PackdeckError(`${harness} config.toml could not be parsed safely`);
    }
    if (def?.ambiguous) {
      throw new PackdeckError(`${harness} config.toml defines "${serverName}" ambiguously (${def.ambiguousReason ?? "cannot be read safely"})`);
    }
    let trees: ReturnType<typeof readTomlMcpServerTrees> = null;
    try {
      trees = readTomlMcpServerTrees(read.text);
    } catch {
      throw new PackdeckError(`${harness} config.toml could not be parsed safely`);
    }
    if (!trees) throw new PackdeckError(`${harness} config.toml could not be parsed safely`);
    const found = trees.find((item) => item.name === serverName);
    if (!found) return null;
    try {
      if (hasDuplicateTomlMcpKeys(read.text, serverName)) {
        throw new PackdeckError(`${harness} config.toml defines duplicate keys for "${serverName}"`);
      }
    } catch (error) {
      if (error instanceof PackdeckError) throw error;
      throw new PackdeckError(`${harness} config.toml could not be parsed safely`);
    }
    return {
      id,
      name: serverName,
      harnesses: [harness],
      file,
      relativePath: "config.toml",
      storage: "toml-mcp-servers",
      opencodeStyle: false,
      rawEntry: found.values,
      entrySha256: sha256Text(JSON.stringify(sortKeysDeep(found.values))),
    };
  }
  return null;
}

// The translator owns a single insertion, never a reserialization of the existing settings.
export function insertMcpJson(text: string, container: string, name: string, value: unknown): { at: number; added: string; scope: string[] } | null {
  const parsed = parseJsonOrJsonc(text);
  if (!parsed || !isRecord(parsed.value)) throw new PackdeckError("settings do not contain a JSON object");
  assertJsoncEditable(text, []);
  const hadContainer = Object.hasOwn(parsed.value, container);
  const scope = hadContainer ? [container] : [];
  assertJsoncEditable(text, scope);
  const object = findObjectSpanJsonc(text, scope)!;
  if (hadContainer && findPropertyInObjectJsonc(text, object, name)) return null;
  const key = hadContainer ? name : container;
  const payload = hadContainer ? value : { [name]: value };
  const newline = text.match(/\r?\n/)?.[0] ?? "\n";
  const added = `${newline}${hadContainer ? "    " : "  "}${JSON.stringify(key)}: ${JSON.stringify(payload)}${listPropertiesInObjectJsonc(text, object).length ? "," : ""}`;
  return { at: object.open + 1, added, scope };
}

export function removeMcpJson(text: string, container: string, name: string, added: string, createdContainer: boolean): string {
  assertValidJsonc(text);
  assertJsoncEditable(text, [container]);
  const ownerPath = [container];
  const owner = findObjectSpanJsonc(text, ownerPath)!;
  const part = findPropertyInObjectJsonc(text, owner, name);
  const generated = `{${added.replace(/,$/, "")}}`;
  const genRoot = findObjectSpanJsonc(generated, [])!;
  const genOwner = createdContainer ? findObjectSpanJsonc(generated, ownerPath)! : genRoot;
  const genPart = findPropertyInObjectJsonc(generated, genOwner, name)!;
  if (!part || text.slice(part.keyStart, part.valueEnd) !== generated.slice(genPart.keyStart, genPart.valueEnd)) {
    throw new PackdeckError("the translated server no longer matches the exact entry Packdeck wrote", "CONFLICT");
  }
  const outer = findPropertyInObjectJsonc(text, findObjectSpanJsonc(text, [])!, container)!;
  const genOuter = createdContainer ? findPropertyInObjectJsonc(generated, genRoot, container)! : null;
  const whole = genOuter && text.slice(outer.keyStart, outer.valueEnd) === generated.slice(genOuter.keyStart, genOuter.valueEnd);
  const position = (whole ? outer : part).keyStart - (added.length - added.trimStart().length);
  // Cutting exactly the added bytes leaves "a,}" once a person adds a key ahead of an entry Packdeck wrote last in its
  // object. The JSONC reader forgives that comma and strict JSON readers do not, so that cut falls to the span removal.
  const scope = whole ? [] : ownerPath;
  const dangling = (json: string) => {
    const last = listPropertiesInObjectJsonc(json, findObjectSpanJsonc(json, scope)!).at(-1);
    return last !== undefined && json[skipSpaceAndComments(json, last.valueEnd)] === ",";
  };
  if ((!createdContainer || whole) && position >= 0 && text.slice(position, position + added.length) === added) {
    const next = text.slice(0, position) + text.slice(position + added.length);
    if (parseJsonOrJsonc(next) && dangling(next) === dangling(text)) return next;
  }
  return removeSpanForProperty(text, whole ? findObjectSpanJsonc(text, [])! : owner, whole ? outer : part).afterText;
}

function removeJsonPropertyWithDelta(
  text: string,
  containerPath: string[],
  key: string,
): { afterText: string; delta: { start: number; removed: string; replaced: string; valueOffset: number; valueLength: number }; entryValue: unknown } {
  assertJsoncEditable(text, containerPath, key);
  const object = findObjectSpanJsonc(text, containerPath)!;
  const prop = findPropertyInObjectJsonc(text, object, key);
  if (!prop) throw new PackdeckError(`MCP server "${key}" was not found in ${containerPath.join(".")}`, "NOT_FOUND");
  const parsedProp = parseJsonOrJsonc(text.slice(prop.valueStart, prop.valueEnd));
  if (!parsedProp) throw new PackdeckError(`MCP server "${key}" could not be parsed cleanly`);
  const { afterText, delta } = removeSpanForProperty(text, object, prop);
  return { afterText, delta, entryValue: parsedProp.value };
}

function setJsonEnabledWithDelta(
  text: string,
  containerPath: string[],
  key: string,
  nextEnabled: boolean,
): { afterText: string; delta: { start: number; removed: string; replaced: string }; previousEnabled: { existed: boolean; value: boolean | null } } {
  assertJsoncEditable(text, containerPath, key);
  const objPath = [...containerPath, key];
  const object = findObjectSpanJsonc(text, objPath);
  if (!object) throw new PackdeckError(`MCP server "${key}" was not found`, "NOT_FOUND");
  const existing = findPropertyInObjectJsonc(text, object, "enabled");
  const prevParsed = existing ? parseJsonOrJsonc(text.slice(existing.valueStart, existing.valueEnd)) : null;
  if (existing && typeof prevParsed?.value !== "boolean") {
    throw new PackdeckError(`MCP server "${key}" has unsupported non-boolean enabled value; leaving it untouched`, "REFUSED");
  }
  const previousEnabled = {
    existed: Boolean(existing),
    value: typeof prevParsed?.value === "boolean" ? prevParsed.value : null,
  };
  const afterText = setPropertyInObjectJsonc(text, objPath, "enabled", nextEnabled);
  const delta = computeMinimalDelta(text, afterText);
  return { afterText, delta, previousEnabled };
}

// Lexical TOML [mcp_servers.<name>] `enabled` edit using src/toml-edit.ts spans so multiline values and quoted keys stay safe.
function tomlHeaderSpan(text: string, serverName: string): { headerEnd: number; bodyEnd: number } {
  const def = tomlMcpServerDefinition(text, serverName);
  if (!def) throw new PackdeckError(`table [mcp_servers.${formatTomlKey(serverName)}] was not found`, "NOT_FOUND");
  if (def.ambiguous) throw new PackdeckError(def.ambiguousReason ?? `ambiguous table [mcp_servers.${formatTomlKey(serverName)}] in TOML; refusing to edit`, "REFUSED");
  return { headerEnd: def.mainBlock.headerEnd, bodyEnd: def.mainBlock.end };
}

function editTomlEnabledOnly(
  text: string,
  header: string,
  serverName: string,
  nextEnabled: boolean | "remove",
): string {
  const span = tomlHeaderSpan(text, serverName);
  const body = text.slice(span.headerEnd, span.bodyEnd);
  const nl = text.includes("\r\n") ? "\r\n" : "\n";
  const matches = findAssignments(body, "enabled");
  if (matches.length > 1) {
    throw new PackdeckError(`duplicate "enabled" key in ${header}; refusing to edit`, "REFUSED");
  }
  const match = matches[0];
  let nextText: string;

  if (nextEnabled === "remove") {
    if (!match) return text;
    // Preserve any hand-added inline comment (which findAssignments includes in match.raw) when removing Packdeck's flag.
    const rawComment = /([ \t]*#[^\r\n]*)$/.exec(match.raw)?.[1]?.trimStart() ?? "";
    const trailing = /^[ \t]*(#[^\r\n]*)?(\r?\n|$)/.exec(body.slice(match.end));
    const end = match.end + (trailing?.[0].length ?? 0);
    const comment = rawComment || trailing?.[1] || "";
    const keptComment = comment ? `${match.indent}${comment}${trailing?.[2] ?? ""}` : "";
    const nextBody = body.slice(0, match.start) + keptComment + body.slice(end);
    nextText = text.slice(0, span.headerEnd) + nextBody + text.slice(span.bodyEnd);
  } else if (match) {
    const rawTrimmed = match.raw.trimEnd();
    const afterLine = body.slice(match.start, match.end);
    const eqAt = afterLine.indexOf("=");
    const prefix = afterLine.slice(0, eqAt + 1) + (afterLine[eqAt + 1] === " " || afterLine[eqAt + 1] === "\t" ? afterLine.slice(eqAt + 1).match(/^[ \t]*/)![0] : " ");
    const commentStart = rawTrimmed.search(/[ \t]*#/);
    const comment = commentStart >= 0 ? rawTrimmed.slice(commentStart) : "";
    const nextBody = body.slice(0, match.start) + `${prefix}${nextEnabled ? "true" : "false"}${comment}` + body.slice(match.end);
    nextText = text.slice(0, span.headerEnd) + nextBody + text.slice(span.bodyEnd);
  } else {
    // Handle header or final nonempty body lacking a trailing newline cleanly without altering earlier unrelated bytes.
    const needsLeadingNl = body.length === 0 ? !text.slice(0, span.headerEnd).endsWith("\n") && span.headerEnd === text.length : !text.slice(0, span.headerEnd).endsWith("\n");
    const trailingNewlineNeeded = body.length > 0 || span.bodyEnd < text.length || text.endsWith("\n");
    const insertion = `${needsLeadingNl ? nl : ""}enabled = ${nextEnabled ? "true" : "false"}${trailingNewlineNeeded ? nl : ""}`;
    nextText = text.slice(0, span.headerEnd) + insertion + body + text.slice(span.bodyEnd);
  }

  // Confirm the edit touched only this server's `enabled` value and left every other TOML server unchanged.
  const beforeServers = parseTomlMcpServers(text);
  const afterServers = parseTomlMcpServers(nextText);
  if (beforeServers.length !== afterServers.length) {
    throw new PackdeckError(`TOML edit for "${serverName}" changed server count; aborting`);
  }
  for (let i = 0; i < beforeServers.length; i++) {
    const b = beforeServers[i];
    const a = afterServers[i];
    if (b.name !== a.name) throw new PackdeckError(`TOML edit for "${serverName}" changed server order; aborting`);
    const bCopy = { ...b.rawValues };
    const aCopy = { ...a.rawValues };
    if (b.name === serverName) {
      delete bCopy.enabled;
      delete aCopy.enabled;
    }
    if (JSON.stringify(sortKeysDeep(bCopy)) !== JSON.stringify(sortKeysDeep(aCopy))) {
      throw new PackdeckError(`TOML edit for "${serverName}" modified unrelated fields; aborting`);
    }
  }
  return nextText;
}

function computeMinimalDelta(before: string, after: string): { start: number; removed: string; replaced: string } {
  let start = 0;
  const maxPrefix = Math.min(before.length, after.length);
  while (start < maxPrefix && before[start] === after[start]) start++;
  let endBefore = before.length;
  let endAfter = after.length;
  while (endBefore > start && endAfter > start && before[endBefore - 1] === after[endAfter - 1]) {
    endBefore--;
    endAfter--;
  }
  return {
    start,
    removed: before.slice(start, endBefore),
    replaced: after.slice(start, endAfter),
  };
}

function applyReverseDelta(currentText: string, delta: { start: number; removed: string; replaced: string }): string | null {
  if (delta.start < 0 || delta.start + delta.replaced.length > currentText.length) return null;
  if (currentText.slice(delta.start, delta.start + delta.replaced.length) !== delta.replaced) return null;
  return currentText.slice(0, delta.start) + delta.removed + currentText.slice(delta.start + delta.replaced.length);
}

export interface McpToggleResult {
  mcp: McpServerRecord;
  changed: boolean;
  effects: string[];
}

export interface McpSourceRead {
  mcp: McpServerRecord;
  content: string;
}

type McpPartActions = {
  allowPart?: (partId: string, hash: string) => { effects: string[] };
  denyPart?: (partId: string) => { effects: string[] };
  approvalHash?: string;
};

export function toggleMcpServer(
  home: string,
  options: ApplyOptions,
  id: string,
  enabled: boolean,
  harness?: HarnessId,
  partActions?: McpPartActions,
): McpToggleResult {
  const destination = publicationHome(home);
  const done = switchMcpServer(home, options, scanMcpServers(options.homes, home), id, enabled, harness, partActions);
  return done.changed ? asNowListed(done, id, scanMcpServers(options.homes, destination.forRead())) : done;
}

function asNowListed(done: McpToggleResult, id: string, servers: McpServerRecord[]): McpToggleResult {
  return { ...done, mcp: servers.find((item) => item.id === id) ?? done.mcp };
}

// The given servers only say where the entry is. The entry, the ownership record, the refusal and the approval are read
// again right before they are used, here or by the approval handler, so one look may serve a whole set. A changed result
// still holds the record from before the switch.
function switchMcpServer(home: string, options: ApplyOptions, servers: McpServerRecord[], id: string, enabled: boolean, harness?: HarnessId, partActions?: McpPartActions): McpToggleResult {
  // The look skips an agent whose folder is left out, along with its switched off servers.
  const source = resolvedSourceFileForId(id, options.homes);
  const closed = source && leftOutAt(source);
  if (closed) throw new PackdeckError(`${couldNotOpen(closed)}, so it cannot switch the MCP servers in it`, closedFolderCliCode(closed));
  const target = servers.find((item) => item.id === id);
  if (!target) throw new PackdeckError(`no MCP server found: ${id}`, "NOT_FOUND");
  // No server has a switch per agent: only its one entry, or a library server's one yes, can change. Passing over the
  // named agent would switch another agent's server.
  if (harness !== undefined && target.sourceKind === "library") {
    throw new PackdeckError(`library MCP server ${id} has one yes for every agent, so it cannot be switched for ${harness} alone; nothing was changed`, "REFUSED");
  }
  if (harness !== undefined && !target.harnesses.includes(harness)) {
    throw new PackdeckError(`MCP server ${id} is in the settings of ${target.harnesses.join(", ")}, not ${harness}; nothing was changed`, "REFUSED");
  }

  if (target.sourceKind === "library") {
    const partId = target.partId ?? target.id;
    if (enabled) {
      if (target.refused || target.approvalStatus === "refused") {
        throw new PackdeckError(`cannot approve refused MCP server ${target.name}: ${target.refused ?? "refused by safety policy"}`, "REFUSED");
      }
      const hash = partActions?.approvalHash;
      if (!hash || !/^[0-9a-f]{64}$/.test(hash)) {
        throw new PackdeckError(`approving library MCP server ${target.name} requires the exact 64-character SHA-256 hash`, "REFUSED");
      }
      if (!partActions?.allowPart) throw new PackdeckError("approval handler unavailable", "REFUSED");
      return { mcp: target, changed: true, effects: partActions.allowPart(partId, hash).effects };
    }
    if (!partActions?.denyPart) throw new PackdeckError("deny handler unavailable", "REFUSED");
    return { mcp: target, changed: true, effects: partActions.denyPart(partId).effects };
  }

  const stashedList = loadStashedMcp(home);
  const existingStash = stashedList.find((item) => item.id === target.id);
  if (existingStash) assertStashMatchesResolvedSource(existingStash, options.homes, options.allowRoots);
  const place = resolveSafeMcpFile(target.sourceFile, options.homes, options.allowRoots);

  const effects: string[] = [];
  if (!fs.existsSync(place)) {
    throw new PackdeckError(`${place} no longer exists; rescan MCP servers and try again`, "CONFLICT");
  }
  const beforeStat = fs.lstatSync(place, { bigint: true });
  if (beforeStat.isSymbolicLink() || !beforeStat.isFile()) {
    throw new PackdeckError(`${place} is not a regular file`, "REFUSED");
  }
  const beforeText = fs.readFileSync(place, "utf8");

  // Re-evaluate eligibility and server identity from the exact guarded read before mutating.
  const freshSnapshotFromRead = (raw: string): { enabled: boolean; record: McpServerRecord; rawEntry: Record<string, unknown>; fullHash: string; nonFlagHash: string } | null => {
    if (target.storage === "toml-mcp-servers") {
      const server = parseTomlMcpServers(raw).find((s) => s.name === target.name);
      if (!server) return null;
      if (!server.canEditEnabled) {
        throw new PackdeckError(`cannot toggle MCP server ${target.name}: ${server.readOnlyReason ?? "TOML entry is read-only"}`, "REFUSED");
      }
      const def = tomlMcpServerDefinition(raw, target.name);
      if (!def) return null;
      if (def.ambiguous) {
        throw new PackdeckError(`cannot toggle MCP server ${target.name}: ${def.ambiguousReason ?? "ambiguous TOML server definition"}`, "REFUSED");
      }
      const record = makeRedactedRecordFromEntry(server.rawValues, {
        id: target.id,
        name: target.name,
        storage: target.storage,
        rootId: target.rootId,
        packId: target.packId,
        sourceFile: place,
        relativePath: target.relativePath,
        harnesses: target.harnesses,
        enabled: server.enabled !== false,
      });
      const fullHash = sha256Text(def.fullCanonical);
      record.sha256 = fullHash;
      return { enabled: server.enabled !== false, record, rawEntry: server.rawValues, fullHash, nonFlagHash: sha256Text(def.nonFlagCanonical) };
    }
    const containerKey = target.storage === "json-opencode" ? "mcp" : "mcpServers";
    assertJsoncEditable(raw, []);
    const rootSpan = findObjectSpanJsonc(raw, [])!;
    if (
      enabled &&
      existingStash?.action === "stash" &&
      target.storage === "json-mcp-servers" &&
      !findPropertyInObjectJsonc(raw, rootSpan, containerKey)
    ) {
      return null;
    }
    assertJsoncEditable(raw, [containerKey], target.name);
    const parsed = parseJsonOrJsonc(raw);
    if (!parsed || !isRecord(parsed.value) || !isRecord(parsed.value[containerKey])) return null;
    const container = parsed.value[containerKey] as Record<string, unknown>;
    const rawEntry = Object.hasOwn(container, target.name) ? container[target.name] : undefined;
    if (!isRecord(rawEntry)) return null;
    const isDisabledFlag = target.storage === "json-opencode" ? rawEntry.enabled === false : rawEntry.disabled === true || rawEntry.enabled === false;
    const record = makeRedactedRecordFromEntry(rawEntry, {
      id: target.id,
      name: target.name,
      storage: target.storage,
      rootId: target.rootId,
      packId: target.packId,
      sourceFile: place,
      relativePath: target.relativePath,
      harnesses: target.harnesses,
      enabled: !isDisabledFlag,
      opencodeStyle: target.storage === "json-opencode",
    });
    return { enabled: !isDisabledFlag, record, rawEntry, fullHash: record.sha256, nonFlagHash: definitionHashFromRaw(rawEntry) };
  };

  const fresh = freshSnapshotFromRead(beforeText);
  if (enabled && fresh?.enabled && !existingStash) return { mcp: fresh.record, changed: false, effects: [] };
  if (!enabled) {
    if (existingStash) {
      throw new PackdeckError(`cannot disable MCP server "${target.name}": an unresolved ownership record already exists; restore it first`, "CONFLICT");
    }
    if (!fresh) throw new PackdeckError(`MCP server "${target.name}" is no longer present in ${place}; rescan and try again`, "CONFLICT");
    if (!fresh.enabled) return { mcp: fresh.record, changed: false, effects: [] };
    if (fresh.fullHash !== target.sha256) {
      throw new PackdeckError(`MCP server "${target.name}" changed since it was scanned; rescan and try again`, "CONFLICT");
    }
  }
  const activeTarget = fresh?.record ?? target;
  const activeDefHash = fresh?.nonFlagHash;
  let changed = !enabled;
  const restoreSettings = (outcome: RestoreOutcome) => {
    if (outcome.kind !== "write") effects.push(outcome.notice);
    else if (outcome.nextText !== beforeText) {
      guardedWriteMcpFile(target.sourceFile, place, options.homes, options.allowRoots, beforeText, beforeStat, outcome.nextText, options.beforeWrite);
      changed = true;
    }
  };

  if (target.storage === "toml-mcp-servers") {
    const header = `[mcp_servers.${formatTomlKey(target.name)}]`;
    if (!enabled) {
      const def = tomlMcpServerDefinition(beforeText, target.name);
      if (!def) throw new PackdeckError(`cannot toggle "${target.name}": expected exactly one ${header} table`, "REFUSED");
      if (def.ambiguous) throw new PackdeckError(def.ambiguousReason ?? `ambiguous ${header} table; refusing to edit`, "REFUSED");
      const rawPrevToken = def.hasEnabled ? (def.enabledRaw ?? "") : "absent";
      if (rawPrevToken !== "absent" && rawPrevToken !== "true" && rawPrevToken !== "false") {
        throw new PackdeckError(`MCP server "${target.name}": ${TOML_INVALID_ENABLED_REASON}`, "REFUSED");
      }
      const previousEnabled = {
        existed: def.hasEnabled,
        value: rawPrevToken === "true" ? true : rawPrevToken === "false" ? false : null,
      };
      const afterText = editTomlEnabledOnly(beforeText, header, target.name, false);
      const delta = computeMinimalDelta(beforeText, afterText);
      const entry: StashedMcpEntry = {
        id: target.id,
        harness: target.harnesses[0] ?? "codex",
        harnesses: [...target.harnesses],
        rootId: target.rootId,
        sourceFile: place,
        format: "toml",
        containerPath: ["mcp_servers"],
        serverKey: target.name,
        action: "set-enabled",
        delta,
        previousEnabled,
        beforeFileSha256: sha256Text(beforeText),
        afterFileSha256: sha256Text(afterText),
        stashedAt: new Date().toISOString(),
        serverSnapshot: makeServerSnapshot(activeTarget, activeDefHash),
      };
      saveStashedMcp(home, [...stashedList.filter((item) => item.id !== entry.id), entry]);
      try {
        guardedWriteMcpFile(target.sourceFile, place, options.homes, options.allowRoots, beforeText, beforeStat, afterText, options.beforeWrite);
      } catch (err) {
        saveStashedMcp(home, stashedList);
        throw err;
      }
      const reload = harnessReloadLine(entry.harness);
      if (reload) effects.push(reload);
    } else {
      if (!existingStash) {
        throw new PackdeckError(`MCP server ${target.name} is disabled externally; Packdeck did not disable it and will not overwrite it`, "REFUSED");
      }
      const outcome = restoreMcpInText(beforeText, existingStash, place, target.name, "toml");
      restoreSettings(outcome);
      saveStashedMcp(home, stashedList.filter((item) => item.id !== existingStash.id));
      const reload = harnessReloadLine(target.harnesses[0] ?? "codex");
      if (reload && changed) effects.push(reload);
    }
  } else if (target.storage === "json-opencode") {
    if (!enabled) {
      const edited = setJsonEnabledWithDelta(beforeText, ["mcp"], target.name, false);
      const entry: StashedMcpEntry = {
        id: target.id,
        harness: "opencode",
        harnesses: ["opencode"],
        rootId: target.rootId,
        sourceFile: place,
        format: "json",
        containerPath: ["mcp"],
        serverKey: target.name,
        action: "set-enabled",
        delta: edited.delta,
        previousEnabled: edited.previousEnabled,
        beforeFileSha256: sha256Text(beforeText),
        afterFileSha256: sha256Text(edited.afterText),
        stashedAt: new Date().toISOString(),
        serverSnapshot: makeServerSnapshot(activeTarget, activeDefHash),
      };
      saveStashedMcp(home, [...stashedList.filter((item) => item.id !== entry.id), entry]);
      try {
        guardedWriteMcpFile(target.sourceFile, place, options.homes, options.allowRoots, beforeText, beforeStat, edited.afterText, options.beforeWrite);
      } catch (err) {
        saveStashedMcp(home, stashedList);
        throw err;
      }
      const reload = harnessReloadLine("opencode");
      if (reload) effects.push(reload);
    } else {
      if (!existingStash) {
        throw new PackdeckError(`MCP server ${target.name} is disabled externally; Packdeck did not disable it and will not overwrite it`, "REFUSED");
      }
      const outcome = restoreMcpInText(beforeText, existingStash, place, target.name, "json-opencode");
      restoreSettings(outcome);
      saveStashedMcp(home, stashedList.filter((item) => item.id !== existingStash.id));
      const reload = harnessReloadLine("opencode");
      if (reload && changed) effects.push(reload);
    }
  } else {
    if (!enabled) {
      const edited = removeJsonPropertyWithDelta(beforeText, ["mcpServers"], target.name);
      // Store the entry only inside `delta` (no duplicate `entryValue`) to keep disabled-mcp.json compact.
      const entry: StashedMcpEntry = {
        id: target.id,
        harness: target.harnesses[0] ?? "claude",
        harnesses: [...target.harnesses],
        rootId: target.rootId,
        sourceFile: place,
        format: "json",
        containerPath: ["mcpServers"],
        serverKey: target.name,
        action: "stash",
        delta: edited.delta,
        beforeFileSha256: sha256Text(beforeText),
        afterFileSha256: sha256Text(edited.afterText),
        stashedAt: new Date().toISOString(),
        // Bind the entire removed JSON value (including any `enabled` property), unlike OpenCode's flag-only hash.
        serverSnapshot: makeServerSnapshot(activeTarget, definitionHashFromRaw(fresh!.rawEntry, false)),
      };
      saveStashedMcp(home, [...stashedList.filter((item) => item.id !== entry.id), entry]);
      try {
        guardedWriteMcpFile(target.sourceFile, place, options.homes, options.allowRoots, beforeText, beforeStat, edited.afterText, options.beforeWrite);
      } catch (err) {
        saveStashedMcp(home, stashedList);
        throw err;
      }
      const reload = harnessReloadLine(entry.harness);
      if (reload) effects.push(reload);
    } else {
      if (!existingStash) {
        throw new PackdeckError(`MCP server ${target.name} is disabled externally; Packdeck did not disable it and will not overwrite it`, "REFUSED");
      }
      const outcome = restoreMcpEntryInJson(beforeText, existingStash, place);
      restoreSettings(outcome);
      saveStashedMcp(home, stashedList.filter((item) => item.id !== existingStash.id));
      const reload = harnessReloadLine(existingStash.harness);
      if (reload && changed) effects.push(reload);
    }
  }

  return { mcp: activeTarget, changed, effects: [...new Set(effects)] };
}

function makeServerSnapshot(target: McpServerRecord, definitionHash?: string): StashedMcpEntry["serverSnapshot"] {
  return {
    name: target.name,
    transport: target.transport,
    ...(target.command !== undefined ? { command: target.command } : {}),
    ...(target.args !== undefined ? { args: target.args } : {}),
    ...(target.url !== undefined ? { url: target.url } : {}),
    host: target.host ?? null,
    ...(target.envKeys ? { envKeys: target.envKeys } : {}),
    ...(target.headerKeys ? { headerKeys: target.headerKeys } : {}),
    ...(definitionHash ? { definitionHash } : {}),
  };
}

type RestoreOutcome = { kind: "write"; nextText: string } | { kind: "drop-stale-stash"; notice: string };

function assertSameDestination(stash: StashedMcpEntry, place: string): void {
  if (stash.sourceFile !== place) {
    throw new PackdeckError(`destination changed (${place} vs recorded ${stash.sourceFile}); leaving file and stash untouched`, "REFUSED");
  }
}

function restoreMcpInText(
  currentText: string,
  stash: StashedMcpEntry,
  place: string,
  serverName: string,
  kind: "toml" | "json-opencode",
): RestoreOutcome {
  assertSameDestination(stash, place);
  const currentHash = sha256Text(currentText);
  if (currentHash === stash.beforeFileSha256) {
    return {
      kind: "drop-stale-stash",
      notice: `Cleared stale MCP stash for ${serverName}; ${path.basename(place)} still matched its pre-toggle bytes`,
    };
  }
  if (stash.delta && currentHash === stash.afterFileSha256) {
    const exact = applyReverseDelta(currentText, stash.delta);
    if (exact !== null && sha256Text(exact) === stash.beforeFileSha256) {
      return { kind: "write", nextText: exact };
    }
  }
  if (kind === "toml") {
    const header = `[mcp_servers.${formatTomlKey(serverName)}]`;
    const def = tomlMcpServerDefinition(currentText, serverName);
    if (!def) {
      throw new PackdeckError(`MCP server "${serverName}" table was removed or could not be parsed cleanly; leaving file untouched`, "REFUSED");
    }
    if (def.ambiguous) {
      throw new PackdeckError(`MCP server "${serverName}" table is ambiguous (${def.ambiguousReason}); leaving file untouched`, "REFUSED");
    }
    if (!def.hasEnabled || def.enabledRaw !== "false") {
      throw new PackdeckError(`MCP server "${serverName}" enabled flag was edited by hand; leaving it untouched`, "REFUSED");
    }
    if (!stash.serverSnapshot.definitionHash) {
      throw new PackdeckError(`MCP server "${serverName}" ownership record lacks a full definition hash; leaving file and stash untouched`, "REFUSED");
    }
    if (tomlNonFlagDefinitionHash(currentText, serverName) !== stash.serverSnapshot.definitionHash) {
      throw new PackdeckError(`MCP server "${serverName}" was replaced or edited (settings changed); leaving it untouched`, "REFUSED");
    }
    const parsed = parseTomlMcpServers(currentText).find((s) => s.name === serverName);
    if (!parsed) {
      throw new PackdeckError(`MCP server "${serverName}" could not be parsed cleanly; leaving it untouched`, "REFUSED");
    }
    if (stash.previousEnabled && !stash.previousEnabled.existed) {
      return { kind: "write", nextText: editTomlEnabledOnly(currentText, header, serverName, "remove") };
    }
    if (stash.previousEnabled?.value === false) {
      return { kind: "write", nextText: currentText };
    }
    if (stash.previousEnabled && stash.previousEnabled.value !== true) {
      throw new PackdeckError(`MCP server "${serverName}" had an unsupported previous enabled value; leaving it untouched`, "REFUSED");
    }
    return { kind: "write", nextText: editTomlEnabledOnly(currentText, header, serverName, true) };
  }
  // OpenCode JSON/JSONC: verify structure, enabled === false, AND matching server identity before reversing.
  assertJsoncEditable(currentText, ["mcp"], serverName);
  const span = findObjectSpanJsonc(currentText, ["mcp", serverName]);
  if (!span) {
    throw new PackdeckError(`MCP server "${serverName}" was removed from OpenCode config; leaving file untouched`, "REFUSED");
  }
  const existing = findPropertyInObjectJsonc(currentText, span, "enabled");
  const parsedVal = existing ? parseJsonOrJsonc(currentText.slice(existing.valueStart, existing.valueEnd)) : null;
  if (!existing || parsedVal?.value !== false) {
    throw new PackdeckError(`MCP server "${serverName}" enabled flag was edited by hand; leaving it untouched`, "REFUSED");
  }
  const parsedWhole = parseJsonOrJsonc(currentText);
  const rawEntry = parsedWhole && isRecord(parsedWhole.value) && isRecord(parsedWhole.value.mcp) ? parsedWhole.value.mcp[serverName] : null;
  if (!isRecord(rawEntry)) {
    throw new PackdeckError(`MCP server "${serverName}" could not be parsed cleanly; leaving it untouched`, "REFUSED");
  }
  if (!stash.serverSnapshot.definitionHash) {
    throw new PackdeckError(`MCP server "${serverName}" ownership record lacks a full definition hash; leaving file and stash untouched`, "REFUSED");
  }
  if (definitionHashFromRaw(rawEntry) !== stash.serverSnapshot.definitionHash) {
    throw new PackdeckError(`MCP server "${serverName}" was replaced or edited (settings changed); leaving it untouched`, "REFUSED");
  }
  if (stash.previousEnabled && !stash.previousEnabled.existed) {
    return { kind: "write", nextText: setPropertyInObjectJsonc(currentText, ["mcp", serverName], "enabled", undefined) };
  }
  if (stash.previousEnabled?.value === false) {
    return { kind: "write", nextText: currentText };
  }
  if (stash.previousEnabled && stash.previousEnabled.value !== true) {
    throw new PackdeckError(`MCP server "${serverName}" had an unsupported previous enabled value; leaving it untouched`, "REFUSED");
  }
  return { kind: "write", nextText: setPropertyInObjectJsonc(currentText, ["mcp", serverName], "enabled", true) };
}

function parseDeltaProperty(
  removed: string,
  expectedSpan?: { offset: number; length: number },
): { key: string; valueStart: number; valueEnd: number } | null {
  try {
    let i = skipSpaceAndComments(removed, 0);
    if (removed[i] === ",") i = skipSpaceAndComments(removed, i + 1);
    if (removed[i] !== '"') return null;
    const keySpan = readJsonStringEnd(removed, i);
    const key = JSON.parse(removed.slice(i, keySpan.end));
    if (typeof key !== "string") return null;
    const afterKey = skipSpaceAndComments(removed, keySpan.end);
    if (removed[afterKey] !== ":") return null;
    const valueStart = skipSpaceAndComments(removed, afterKey + 1);
    const valueEnd = skipJsoncValue(removed, valueStart);
    if (valueEnd <= valueStart) return null;
    if (expectedSpan && (valueStart !== expectedSpan.offset || valueEnd !== expectedSpan.offset + expectedSpan.length)) {
      return null;
    }
    let tail = skipSpaceAndComments(removed, valueEnd);
    if (removed[tail] === ",") tail = skipSpaceAndComments(removed, tail + 1);
    if (tail !== removed.length) return null;
    return { key, valueStart, valueEnd };
  } catch {
    return null;
  }
}

function parseDeltaEntryValue(stash: StashedMcpEntry, verifyKey = false): unknown {
  const delta = stash.delta;
  if (!delta?.removed) throw new PackdeckError(`stash record for ${stash.serverKey} is missing backup data`);
  const hasOffset = typeof delta.valueOffset === "number";
  const hasLength = typeof delta.valueLength === "number";
  if (verifyKey && hasOffset !== hasLength) {
    throw new PackdeckError(`stash record for ${stash.serverKey} has an incomplete value span; refusing to restore`, "REFUSED");
  }
  // Use the recorded lexical value span when present so quoted text inside preceding comments cannot mislead parsing.
  if (hasOffset && hasLength && delta.valueOffset! >= 0 && delta.valueOffset! + delta.valueLength! <= delta.removed.length) {
    if (verifyKey) {
      const prop = parseDeltaProperty(delta.removed, { offset: delta.valueOffset!, length: delta.valueLength! });
      if (!prop || prop.key !== stash.serverKey) {
        throw new PackdeckError(`stash record for ${stash.serverKey} does not match the recorded property name or value span; refusing to restore`, "REFUSED");
      }
    }
    const rawValue = delta.removed.slice(delta.valueOffset!, delta.valueOffset! + delta.valueLength!);
    const parsed = parseJsonOrJsonc(rawValue);
    if (!parsed) throw new PackdeckError(`could not parse backup for ${stash.serverKey} from recorded span`);
    return parsed.value;
  }
  const prop = parseDeltaProperty(delta.removed);
  if (!prop) throw new PackdeckError(`could not reconstruct backup for ${stash.serverKey} from delta`);
  if (verifyKey && prop.key !== stash.serverKey) {
    throw new PackdeckError(`stash record for ${stash.serverKey} does not match the recorded property name; refusing to restore`, "REFUSED");
  }
  const parsed = parseJsonOrJsonc(delta.removed.slice(prop.valueStart, prop.valueEnd));
  if (!parsed) throw new PackdeckError(`could not parse backup for ${stash.serverKey} from delta`);
  return parsed.value;
}

function extractEntryValueFromStash(stash: StashedMcpEntry, verifyKey = false): Record<string, unknown> {
  const fromDelta = stash.delta?.removed ? parseDeltaEntryValue(stash, verifyKey) : undefined;
  if (stash.entryValue !== undefined) {
    if (!isRecord(stash.entryValue)) {
      throw new PackdeckError(`stash record for ${stash.serverKey} has a non-object entryValue; refusing to restore`, "REFUSED");
    }
    if (fromDelta !== undefined && JSON.stringify(sortKeysDeep(stash.entryValue)) !== JSON.stringify(sortKeysDeep(fromDelta))) {
      throw new PackdeckError(`stash record for ${stash.serverKey} entryValue does not match its saved delta; refusing to restore`, "REFUSED");
    }
    return stash.entryValue;
  }
  if (!isRecord(fromDelta)) {
    throw new PackdeckError(`stash record for ${stash.serverKey} backup is not a server object; refusing to restore`, "REFUSED");
  }
  return fromDelta;
}

function restoreMcpEntryInJson(currentText: string, stash: StashedMcpEntry, place: string): RestoreOutcome {
  assertSameDestination(stash, place);
  const currentHash = sha256Text(currentText);
  if (currentHash === stash.beforeFileSha256) {
    return {
      kind: "drop-stale-stash",
      notice: `Cleared stale MCP stash for ${stash.serverKey}; ${path.basename(place)} still matched its pre-toggle bytes`,
    };
  }
  if (stash.delta && currentHash === stash.afterFileSha256) {
    const exact = applyReverseDelta(currentText, stash.delta);
    if (exact !== null && sha256Text(exact) === stash.beforeFileSha256) {
      assertValidJsonc(exact);
      return { kind: "write", nextText: exact };
    }
  }
  assertJsoncEditable(currentText, []);
  const root = findObjectSpanJsonc(currentText, [])!;
  const missingTopContainer =
    stash.containerPath.length === 1 && !findPropertyInObjectJsonc(currentText, root, stash.containerPath[0]);
  if (!missingTopContainer) {
    assertJsoncEditable(currentText, stash.containerPath);
    const object = findObjectSpanJsonc(currentText, stash.containerPath)!;
    const existing = findPropertyInObjectJsonc(currentText, object, stash.serverKey);
    if (existing) {
      throw new PackdeckError(`cannot restore ${stash.serverKey}: an entry with that name was added by hand in ${stash.sourceFile}`, "CONFLICT");
    }
  }
  const entryValue = extractEntryValueFromStash(stash, true);
  if (!stash.serverSnapshot.definitionHash) {
    throw new PackdeckError(`MCP server "${stash.serverKey}" ownership record lacks a full definition hash; leaving file and stash untouched`, "REFUSED");
  }
  if (definitionHashFromRaw(entryValue, false) !== stash.serverSnapshot.definitionHash) {
    throw new PackdeckError(`MCP server "${stash.serverKey}" backup does not match its recorded definition; leaving file and stash untouched`, "REFUSED");
  }
  if (missingTopContainer) {
    return {
      kind: "write",
      nextText: setPropertyInObjectJsonc(currentText, [], stash.containerPath[0], { [stash.serverKey]: entryValue }),
    };
  }
  return { kind: "write", nextText: setPropertyInObjectJsonc(currentText, stash.containerPath, stash.serverKey, entryValue) };
}

export function toggleMcpServersMany(
  home: string,
  options: ApplyOptions,
  items: Array<{ id: string; enabled: boolean; harness?: HarnessId; approvalHash?: string }>,
  partActions?: {
    allowPart?: (partId: string, hash: string) => { effects: string[] };
    denyPart?: (partId: string) => { effects: string[] };
  },
): { results: McpToggleResult[]; effects: string[]; errors: Array<{ id: string; error: string }> } {
  const destination = publicationHome(home);
  const results: McpToggleResult[] = [];
  const errors: Array<{ id: string; error: string }> = [];
  const asked = new Set<string>();
  let servers: McpServerRecord[] | undefined;
  for (const { id, enabled, harness, approvalHash } of items) {
    // A server named twice is looked at again: its first switch changed what the last look says, or found it out of date.
    if (asked.has(id)) {
      servers = undefined;
      asked.clear();
    }
    asked.add(id);
    try {
      destination.check();
      servers ??= scanMcpServers(options.homes, home);
      results.push(switchMcpServer(home, options, servers, id, enabled, harness, { ...partActions, ...(approvalHash ? { approvalHash } : {}) }));
    } catch (error) {
      errors.push({ id, error: error instanceof Error ? error.message : String(error) });
    }
  }
  let listed: McpServerRecord[] = [];
  try {
    if (results.some(({ changed }) => changed)) listed = scanMcpServers(options.homes, destination.forRead());
  } catch {
    // The files are already written, so a failed look must not report a switch as failed: each result keeps the record it holds.
  }
  return {
    results: results.map((done) => done.changed ? asNowListed(done, done.mcp.id, listed) : done),
    effects: [...new Set(results.flatMap(({ effects }) => effects))],
    errors,
  };
}

export function restoreAllStashedMcpServers(
  home: string,
  homes: Homes,
  allowRoots: string[],
  beforeWrite?: (file: string) => void,
  run?: RestoreRun,
): { restored: StashedMcpEntry[]; notices: string[]; effects: string[] } {
  const scopedAgent = run?.scope.kind === "agent" ? run.scope.agent : null;
  const entries = [...loadStashedMcp(home)].reverse().filter((entry) => scopedAgent === null || (rootOwnerAgent(entry.rootId) ?? entry.harness) === scopedAgent);
  const readers = scopedAgent !== null && entries.length ? mcpReaders(homes) : null;
  const restored: StashedMcpEntry[] = [];
  const notices: string[] = [];
  const effects: string[] = [];

  for (const entry of entries) {
    const name = `tool server ${entry.serverKey}`;
    const leave = (notice: string) => {
      notices.push(notice);
      run?.note("kept", name, entry.sourceFile, notice);
    };
    try {
      if (readers && exclusiveOwner(entry, readers(entry.sourceFile)) !== scopedAgent) {
        leave(`Packdeck left MCP server ${entry.serverKey} in ${entry.sourceFile} alone: the file does not belong to just this agent`);
        continue;
      }
      assertStashMatchesResolvedSource(entry, homes, allowRoots);
      const place = resolveSafeMcpFile(entry.sourceFile, homes, allowRoots);
      if (!(run?.exists(place) ?? fs.existsSync(place))) {
        leave(`Packdeck could not restore MCP server ${entry.serverKey}: ${place} no longer exists`);
        continue;
      }
      const beforeStat = fs.lstatSync(place, { bigint: true });
      if (beforeStat.isSymbolicLink() || !beforeStat.isFile()) {
        leave(`Packdeck could not restore MCP server ${entry.serverKey}: ${place} is not a regular file`);
        continue;
      }
      const currentText = run?.held(place) ?? fs.readFileSync(place, "utf8");
      const outcome =
        entry.action === "set-enabled"
          ? restoreMcpInText(currentText, entry, place, entry.serverKey, entry.format === "toml" ? "toml" : "json-opencode")
          : restoreMcpEntryInJson(currentText, entry, place);
      if (outcome.kind !== "write") leave(outcome.notice);
      else if (run?.dry) run.leftOut(place, outcome.nextText);
      else guardedWriteMcpFile(entry.sourceFile, place, homes, allowRoots, currentText, beforeStat, outcome.nextText, beforeWrite);
      if (!run?.dry) saveStashedMcp(home, loadStashedMcp(home).filter((item) => item.id !== entry.id));
      run?.dropRecord(entry.sourceFile);
      if (outcome.kind === "write") {
        run?.note("returned", name, entry.sourceFile);
        restored.push(entry);
        const reload = harnessReloadLine(entry.harness);
        if (reload) effects.push(reload);
      }
    } catch (error) {
      leave(`Packdeck could not restore MCP server ${entry.serverKey} in ${entry.sourceFile}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  return { restored, notices, effects: [...new Set(effects)] };
}

// Resolves the single selected MCP server directly from its config file or pack without running a full inventory scan.
export function readMcpServerSource(homes: Homes, home: string, id: string): McpSourceRead {
  let mcp: McpServerRecord | undefined;
  const jsonSource = jsonMcpSources(homes).find((s) => id.startsWith(`${s.idPrefix}:mcp:`));
  if (jsonSource) {
    const serverKey = id.slice(`${jsonSource.idPrefix}:mcp:`.length);
    const raw = safeReadText(jsonSource.filePath);
    if (raw) {
      const parsed = parseJsonOrJsonc(raw);
      const container = parsed && isRecord(parsed.value) ? parsed.value[jsonSource.containerKey] : null;
      const rawEntry = isRecord(container) ? container[serverKey] : null;
      if (isRecord(rawEntry)) {
        const isDisabledFlag = jsonSource.opencodeStyle ? rawEntry.enabled === false : rawEntry.disabled === true || rawEntry.enabled === false;
        mcp = makeRedactedRecordFromEntry(rawEntry, {
          id,
          name: serverKey,
          storage: jsonSource.storage,
          rootId: jsonSource.rootId,
          packId: jsonSource.packId,
          sourceFile: jsonSource.filePath,
          relativePath: jsonSource.relativePath,
          harnesses: jsonSource.harnesses,
          enabled: !isDisabledFlag,
          opencodeStyle: jsonSource.opencodeStyle,
        });
      }
    }
  }
  if (!mcp && (id.startsWith("codex:mcp:") || id.startsWith("grok:mcp:"))) {
    const isCodex = id.startsWith("codex:mcp:");
    const prefix = isCodex ? "codex:mcp:" : "grok:mcp:";
    const serverName = id.slice(prefix.length);
    const resolved = resolveHarnessHomes(homes);
    const filePath = path.join(isCodex ? resolved.codex : resolved.grok, "config.toml");
    const raw = safeReadText(filePath);
    if (raw) {
      const server = parseTomlMcpServers(raw).find((s) => s.name === serverName);
      if (server) {
        mcp = makeRedactedRecordFromEntry(server.rawValues, {
          id,
          name: server.name,
          storage: "toml-mcp-servers",
          rootId: isCodex ? "codex" : "grok",
          packId: isCodex ? "installed:codex" : "installed:grok",
          sourceFile: filePath,
          relativePath: "config.toml",
          harnesses: [isCodex ? "codex" : "grok"],
          enabled: server.enabled !== false,
          readOnlyReason: server.canEditEnabled ? undefined : server.readOnlyReason,
        });
      }
    }
  }
  if (!mcp) {
    // Check stashed entries directly without scanning all configs/packs.
    const stashEntry = safeLoadStashedMcpForScan(home).entries.find((item) => item.id === id && item.action === "stash");
    if (stashEntry) {
      mcp = projectStashedMcpRecord(stashEntry);
    }
  }
  if (!mcp) {
    // Check library packs directly and return as soon as the matching server part is found (skipping installed config scans).
    const packs = loadPacks(home);
    const { profiles, error: profilesError } = readProfiles(home);
    const approvals = loadApprovals(home);
    const generatedIndex = buildGeneratedMcpIndex(home, homes, profiles);
    const inventory: Inventory = new Map();
    const allowPackageRunners = packageRunnersAllowed(home);
    outer: for (const pack of packs) {
      const filesRoot = packFilesRoot(home, pack.id);
      for (const parts of packParts(filesRoot, pack, inventory, { allowPackageRunners })) {
        const found = parts.servers.find((s) => s.id === id);
        if (found) {
          mcp = libraryServerRecord(generatedIndex, found, approvals, [], [], profiles, profilesError);
          break outer;
        }
      }
    }
  }
  if (!mcp) throw new PackdeckError(`no MCP server found: ${id}`, "NOT_FOUND");
  const preview: Record<string, unknown> = {
    name: mcp.name,
    transport: mcp.transport,
    ...(mcp.command !== undefined ? { command: mcp.command } : {}),
    ...(mcp.args !== undefined ? { args: mcp.args } : {}),
    ...(mcp.url !== undefined ? { url: mcp.url } : {}),
    ...(mcp.host ? { host: mcp.host } : {}),
    ...(mcp.env ? { env: mcp.env } : {}),
    ...(mcp.headers ? { headers: mcp.headers } : {}),
  };
  return {
    mcp,
    content: JSON.stringify({ [mcp.name]: preview }, null, 2) + "\n",
  };
}
