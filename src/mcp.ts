import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { activeCopies, discoverTakeovers, settingsPlace, type ApplyOptions } from "./apply.ts";
import { approvedNow, loadApprovals } from "./approvals.ts";
import { libraryCommandId } from "./commands.ts";
import { PACKDECK_WRITES, PACKDECK_WRITES_IN_TEXT } from "./compatibility.ts";
import { HARNESSES, reloadLine } from "./harness-registry.ts";
import { isSensitiveEnvVar } from "./hook-runner.ts";
import { parseJsonOrJsonc } from "./hooks.ts";
import { insideRoot, packFilesRoot, pluginSlug, resolveHarnessHomes } from "./paths.ts";
import { packParts, shownEntries, type ExecPart, type Inventory } from "./plugin-parts.ts";
import { isWholePackMember, loadPacks, loadProfiles, PackdeckError } from "./store.ts";
import { findAssignments, findTables, formatTomlKey, parseTomlMcpServers } from "./toml-edit.ts";
import { atomicWrite } from "./transaction.ts";
import type {
  DuplicateStatus,
  HarnessEntityState,
  HarnessId,
  Homes,
  McpServerRecord,
  McpStorageKind,
  McpTransportKind,
  StashedMcpEntry,
} from "./types.ts";

export const HIDDEN_VALUE = "(value hidden)";
const STASH_FILE = "disabled-mcp.json";
const MAX_SCAN_FILE_BYTES = 2 * 1024 * 1024;
const MAX_STASH_FILE_BYTES = 8 * 1024 * 1024;

const SENSITIVE_ARG_FLAG_RE = /^--?(?:api[-_]?key|apikey|token|access[-_]?token|auth[-_]?token|bearer|secret|client[-_]?secret|password|passwd|passphrase|auth|authorization|credential|private[-_]?key|session[-_]?key|cookie)$/i;
const SENSITIVE_QUERY_KEY_RE = /(?:key|token|secret|pass|auth|sig|signature|credential|session|bearer|cookie|jwt)/i;

function sha256Text(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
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
    return fs.realpathSync(target);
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

function normalizePath(target: string): string {
  const resolved = path.resolve(target);
  return process.platform === "win32" || process.platform === "darwin" ? resolved.toLowerCase() : resolved;
}

// Permits writes either inside allowRoots (via settingsPlace) OR strictly to the single user ~/.claude.json file
// without opening the entire userHome directory as an allow root.
export function resolveSafeMcpFile(sourceFile: string, homes: Homes, allowRoots: string[]): string {
  const target = path.resolve(sourceFile);
  const claudeJson = path.resolve(claudeJsonPath(homes));
  if (normalizePath(target) === normalizePath(claudeJson)) {
    const resolved = resolveHarnessHomes(homes);
    const parentStat = fs.lstatSync(resolved.userHome, { throwIfNoEntry: false });
    if (!parentStat || parentStat.isSymbolicLink() || !parentStat.isDirectory()) {
      throw new PackdeckError(`refusing to edit ${target}: parent home folder is missing or a symbolic link`);
    }
    const leafStat = fs.lstatSync(target, { throwIfNoEntry: false });
    if (leafStat?.isSymbolicLink()) {
      throw new PackdeckError(`refusing to edit ${target}: it is a symbolic link`);
    }
    if (leafStat && !leafStat.isFile()) {
      throw new PackdeckError(`refusing to edit ${target}: it is not a regular file`);
    }
    return target;
  }
  if (!insideRoot(target, allowRoots)) {
    throw new PackdeckError(`refusing to edit MCP config outside allowed roots: ${target}`);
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
    if (normalizePath(nowPlace) !== normalizePath(place)) {
      throw new PackdeckError(`${path.basename(place)} moved while Packdeck was reading it; nothing was written`);
    }
    const nowStat = fs.lstatSync(place, { bigint: true, throwIfNoEntry: false });
    if (!sameFileIdentity(expectedStat, nowStat)) {
      throw new PackdeckError(`${path.basename(place)} was replaced while Packdeck was reading it; nothing was written`);
    }
    const nowText = fs.readFileSync(place, "utf8");
    if (nowText !== expectedText) {
      throw new PackdeckError(`${path.basename(place)} changed while Packdeck was reading it; nothing was written`);
    }
  };
  beforeWrite?.(place);
  check();
  if (nextText === expectedText) return;
  const preserveMode = process.platform === "win32" ? undefined : Number(expectedStat.mode & 0o777n);
  atomicWrite(place, nextText, check, undefined, preserveMode);
}

export function redactMcpArg(arg: string, prevArg?: string): string {
  if (prevArg && SENSITIVE_ARG_FLAG_RE.test(prevArg)) return HIDDEN_VALUE;
  const eqAt = arg.indexOf("=");
  if (eqAt > 0) {
    const left = arg.slice(0, eqAt);
    if (SENSITIVE_ARG_FLAG_RE.test(left) || isSensitiveEnvVar(left)) {
      return `${left}=${HIDDEN_VALUE}`;
    }
    if (arg.slice(eqAt + 1).includes("://")) {
      return `${left}=${redactMcpUrl(arg.slice(eqAt + 1)).url}`;
    }
  }
  const colonAt = arg.indexOf(":");
  if (colonAt > 0 && (/^authorization$/i.test(arg.slice(0, colonAt)) || /^x-api-key$/i.test(arg.slice(0, colonAt)))) {
    return `${arg.slice(0, colonAt)}: ${HIDDEN_VALUE}`;
  }
  if (arg.includes("://")) {
    return redactMcpUrl(arg).url;
  }
  return arg;
}

export function redactMcpArgs(args: string[] | undefined): string[] | undefined {
  if (!args) return undefined;
  return args.map((arg, index) => redactMcpArg(arg, index > 0 ? args[index - 1] : undefined));
}

export function redactMcpUrl(raw: string): { url: string; host: string | null } {
  try {
    const parsed = new URL(raw);
    if (parsed.username || parsed.password) {
      parsed.username = "hidden";
      parsed.password = "hidden";
    }
    for (const key of [...parsed.searchParams.keys()]) {
      if (SENSITIVE_QUERY_KEY_RE.test(key)) {
        parsed.searchParams.set(key, HIDDEN_VALUE);
      }
    }
    return { url: parsed.toString(), host: parsed.host || null };
  } catch {
    // Fail closed when a URL cannot be parsed cleanly so embedded credentials or tokens never leak.
    return { url: "(unparsed address hidden)", host: null };
  }
}

export function redactMcpMap(value: unknown): { keys: string[]; redacted: Record<string, string> } {
  if (!isRecord(value)) return { keys: [], redacted: {} };
  const keys = Object.keys(value).sort();
  const redacted: Record<string, string> = {};
  for (const key of keys) {
    redacted[key] = HIDDEN_VALUE;
  }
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
    } else if (k === "url" || k === "serverUrl") {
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

// Distinguish missing (ENOENT -> []) from unreadable, linked, oversized, or corrupt stash records so backups are never dropped.
export function loadStashedMcp(home: string): StashedMcpEntry[] {
  const stashPath = stashFilePath(home);
  const stat = fs.lstatSync(stashPath, { throwIfNoEntry: false });
  if (!stat) return [];
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new PackdeckError(`MCP ownership record ${stashPath} is not a regular file; refusing to modify MCP configs`);
  }
  if (stat.size > MAX_STASH_FILE_BYTES) {
    throw new PackdeckError(`MCP ownership record ${stashPath} exceeds ${MAX_STASH_FILE_BYTES} bytes; refusing to overwrite`);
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
  if (!isRecord(parsed) || !Array.isArray(parsed.entries)) {
    throw new PackdeckError(`MCP ownership record ${stashPath} has an unexpected format; refusing to overwrite backups`);
  }
  return parsed.entries as StashedMcpEntry[];
}

export function saveStashedMcp(home: string, entries: StashedMcpEntry[]): void {
  const stashPath = stashFilePath(home);
  const serialized = JSON.stringify({ version: 1, entries }, null, 2) + "\n";
  if (Buffer.byteLength(serialized, "utf8") > MAX_STASH_FILE_BYTES) {
    throw new PackdeckError(`MCP ownership record would exceed ${MAX_STASH_FILE_BYTES} bytes; refusing to write an unreadable backup`);
  }
  writeSecretFile(stashPath, serialized);
  const readBack = loadStashedMcp(home);
  if (readBack.length !== entries.length) {
    throw new PackdeckError(`MCP ownership record readback failed (${readBack.length} vs ${entries.length})`);
  }
}

function sortKeysDeep(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeysDeep);
  if (!isRecord(value)) return value;
  const out: Record<string, unknown> = {};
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
  const rawUrl = typeof entry.url === "string" ? entry.url : typeof entry.serverUrl === "string" ? entry.serverUrl : undefined;
  const urlInfo = rawUrl ? redactMcpUrl(rawUrl) : { url: undefined, host: null };
  const transport = detectTransport(entry, rawUrl, command);
  const envInfo = redactMcpMap(meta.opencodeStyle ? entry.environment : entry.env);
  const headersRaw = entry.headers ?? entry.http_headers;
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

function jsonMcpSources(homes: Homes): JsonMcpSource[] {
  const resolved = resolveHarnessHomes(homes);
  return [
    { idPrefix: "claude-json", rootId: "claude", packId: "installed:claude", harnesses: ["claude"], filePath: claudeJsonPath(homes), relativePath: ".claude.json", containerKey: "mcpServers", storage: "json-mcp-servers" },
    { idPrefix: "claude-settings", rootId: "claude", packId: "installed:claude", harnesses: ["claude"], filePath: path.join(resolved.claude, "settings.json"), relativePath: "settings.json", containerKey: "mcpServers", storage: "json-mcp-servers" },
    { idPrefix: "cursor", rootId: "cursor", packId: "installed:cursor", harnesses: ["cursor"], filePath: path.join(resolved.cursor, "mcp.json"), relativePath: "mcp.json", containerKey: "mcpServers", storage: "json-mcp-servers" },
    { idPrefix: "gemini", rootId: "gemini", packId: "installed:gemini", harnesses: ["antigravity"], filePath: path.join(resolved.gemini, "mcp_config.json"), relativePath: "mcp_config.json", containerKey: "mcpServers", storage: "json-mcp-servers" },
    { idPrefix: "opencode", rootId: "opencode", packId: "installed:opencode", harnesses: ["opencode"], filePath: path.join(resolved.opencode, "opencode.json"), relativePath: "opencode.json", containerKey: "mcp", storage: "json-opencode", opencodeStyle: true },
    { idPrefix: "opencode-jsonc", rootId: "opencode", packId: "installed:opencode", harnesses: ["opencode"], filePath: path.join(resolved.opencode, "opencode.jsonc"), relativePath: "opencode.jsonc", containerKey: "mcp", storage: "json-opencode", opencodeStyle: true },
    { idPrefix: "copilot", rootId: "copilot", packId: "installed:copilot", harnesses: ["copilot"], filePath: path.join(resolved.copilot, "mcp-config.json"), relativePath: "mcp-config.json", containerKey: "mcpServers", storage: "json-mcp-servers" },
    { idPrefix: "copilot-mcp", rootId: "copilot", packId: "installed:copilot", harnesses: ["copilot"], filePath: path.join(resolved.copilot, "mcp.json"), relativePath: "mcp.json", containerKey: "mcpServers", storage: "json-mcp-servers" },
    { idPrefix: "pi", rootId: "pi", packId: "installed:pi", harnesses: ["pi"], filePath: path.join(resolved.pi, "mcp.json"), relativePath: "mcp.json", containerKey: "mcpServers", storage: "json-mcp-servers" },
    { idPrefix: "pi-settings", rootId: "pi", packId: "installed:pi", harnesses: ["pi"], filePath: path.join(resolved.pi, "settings.json"), relativePath: "settings.json", containerKey: "mcpServers", storage: "json-mcp-servers" },
  ];
}

function activeProfilesForServer(profiles: ReturnType<typeof loadProfiles>, part: ExecPart): string[] {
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

function generatedProfilesForServer(home: string, profiles: ReturnType<typeof loadProfiles>, part: ExecPart): { activeProfiles: string[]; compatibleHarnesses: HarnessId[] } {
  const activeProfiles: string[] = [];
  const harnesses = new Set<HarnessId>();
  for (const profileName of activeProfilesForServer(profiles, part)) {
    const dir = path.join(home, "generated", "marketplace", "plugins", pluginSlug(profileName));
    const claudeFile = safeReadText(path.join(dir, ".mcp.json"));
    const codexFile = safeReadText(path.join(dir, "codex-mcp.json"));
    let foundAny = false;
    if (claudeFile) {
      const parsed = parseJsonOrJsonc(claudeFile);
      if (parsed && isRecord(parsed.value) && isRecord(parsed.value.mcpServers) && Object.prototype.hasOwnProperty.call(parsed.value.mcpServers, part.key)) {
        foundAny = true;
        harnesses.add("claude");
        harnesses.add("grok");
      }
    }
    if (codexFile) {
      const parsed = parseJsonOrJsonc(codexFile);
      if (parsed && isRecord(parsed.value) && isRecord(parsed.value.mcpServers) && Object.prototype.hasOwnProperty.call(parsed.value.mcpServers, part.key)) {
        foundAny = true;
        harnesses.add("codex");
      }
    }
    if (foundAny) activeProfiles.push(profileName);
  }
  return { activeProfiles, compatibleHarnesses: [...harnesses] };
}

function libraryServerRecord(
  home: string,
  part: ExecPart,
  approvals: ReturnType<typeof loadApprovals>,
  active: { id: string; where: string }[],
  native: { agent: string; pluginId: string }[],
  profiles: ReturnType<typeof loadProfiles>,
): McpServerRecord {
  const agreed = approvals.some((approval) => approval.id === part.id);
  const activeIn = active.filter((item) => item.id === part.id).map((item) => item.where);
  const isApproved = approvedNow(approvals, part);
  const approvalStatus: NonNullable<McpServerRecord["approvalStatus"]> =
    activeIn.length > 0
      ? "still-active"
      : part.refused
        ? "refused"
        : isApproved
          ? "allowed"
          : agreed
            ? "changed"
            : "needs-yes";
  const emitted = isApproved && !part.refused ? generatedProfilesForServer(home, profiles, part) : { activeProfiles: [], compatibleHarnesses: [] };
  const activeInProfiles = emitted.activeProfiles;
  const effectiveActive = activeIn.length > 0 || activeInProfiles.length > 0;
  const urlInfo = part.host !== null || /^https?:\/\//i.test(part.command) ? redactMcpUrl(part.command) : { url: undefined, host: part.host };
  const command = urlInfo.url ? undefined : redactCommandString(part.command);
  const args = part.launch && part.launch.length > 1 ? redactMcpArgs(part.launch.slice(1)) : undefined;
  const envInfo = redactMcpMap(part.entry.env);
  const headerInfo = redactMcpMap(part.entry.headers ?? part.entry.http_headers);
  const transport = detectTransport(part.entry, urlInfo.url, command);
  const harnesses: HarnessId[] = emitted.compatibleHarnesses.length > 0 ? emitted.compatibleHarnesses : ["claude", "codex", "grok"];
  const rawWrites = part.refused ? undefined : shownEntries(part);
  const redactedWrites = rawWrites
    ? Object.fromEntries(Object.entries(rawWrites).map(([agent, entry]) => [agent, redactShownEntry(entry)]))
    : undefined;
  const states: HarnessEntityState[] = harnesses.map((harness) => ({
    harness,
    status: approvalStatus,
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
    host: urlInfo.host ?? part.host,
    ...(envInfo.keys.length > 0 ? { envKeys: envInfo.keys, env: envInfo.redacted } : {}),
    ...(headerInfo.keys.length > 0 ? { headerKeys: headerInfo.keys, headers: headerInfo.redacted } : {}),
    ...(redactedWrites ? { writes: redactedWrites } : {}),
    files: [...part.support.keys()],
    ...(native.length > 0 ? { nativePlugins: native } : {}),
    ...(activeIn.length > 0 ? { activeIn } : {}),
    ...(activeInProfiles.length > 0 ? { activeInProfiles } : {}),
    effectiveActive,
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
    const realPaths = group.map((item) => (item.sourceKind === "installed" ? safeRealPath(item.sourceFile) : null));
    for (let i = 0; i < group.length; i++) {
      const current = group[i];
      const others = group.filter((_, idx) => idx !== i);
      const sameReal = realPaths[i] !== null && others.some((other) => other.sourceKind === "installed" && safeRealPath(other.sourceFile) === realPaths[i] && other.rootId !== current.rootId);
      const overlappingHarnesses = [...new Set(
        others.flatMap((other) => other.harnesses.filter((h) => current.harnesses.includes(h))),
      )];
      // Only count copies an overlapping agent can actually load (installed enabled, or library actively deployed).
      const currentLive = current.effectiveActive === true;
      const otherLive = others.some((other) => other.effectiveActive === true && other.harnesses.some((h) => current.harnesses.includes(h)));
      if (sameReal) {
        current.duplicateStatus = {
          status: "symlink-alias",
          harnesses: overlappingHarnesses,
          detail: `Also reached through a linked config file (${others.map((o) => o.relativePath).join(", ")})`,
        };
      } else if (currentLive && otherLive && overlappingHarnesses.length > 0) {
        current.duplicateStatus = {
          status: "active-duplicate",
          harnesses: overlappingHarnesses,
          detail: `Active in ${group.filter((g) => g.effectiveActive).length} sources for overlapping agents (${others.filter((o) => o.effectiveActive).map((o) => `${o.harnesses.join("/")}: ${o.relativePath}`).join("; ")})`,
        };
      } else {
        const otherHarnesses = [...new Set(others.flatMap((o) => o.harnesses))];
        const approvedInactive = current.sourceKind === "library" && current.approvalStatus === "allowed" && !currentLive;
        current.duplicateStatus = {
          status: "shadowed",
          harnesses: overlappingHarnesses.length ? overlappingHarnesses : otherHarnesses,
          detail: approvedInactive
            ? `Approved in library (not active in any running profile); same name also appears in ${others.map((o) => `${o.packId}/${o.relativePath}`).join(", ")}`
            : `Same server name also appears in ${others.map((o) => `${o.packId}/${o.relativePath}`).join(", ")}`,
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
  declaredIn?: string;
  loadedBy?: string[];
  activeIn?: string[];
  keptIn?: string[];
  notWritten?: string;
  leftOut?: string[];
}

export interface McpAuditContext {
  packs: ReturnType<typeof loadPacks>;
  profiles: ReturnType<typeof loadProfiles>;
  approvals: ReturnType<typeof loadApprovals>;
  inventory: Inventory;
  audited: ReturnType<typeof activeCopies>;
  takeovers: ReturnType<typeof discoverTakeovers>;
}

export function createMcpAuditContext(homes: Homes, home: string): McpAuditContext {
  const packs = loadPacks(home);
  const profiles = loadProfiles(home);
  const approvals = loadApprovals(home);
  const inventory: Inventory = new Map();
  const audited = activeCopies(home, homes, approvals, inventory);
  const takeovers = discoverTakeovers({ ...homes, inactiveAgents: [] }, packs);
  return { packs, profiles, approvals, inventory, audited, takeovers };
}

export function scanMcpAndPartSummaries(
  homes: Homes,
  home: string,
  ctx?: McpAuditContext,
  includeSummaries = true,
): { mcpServers: McpServerRecord[]; partSummaries: RedactedPartSummary[] } {
  const audit = ctx ?? createMcpAuditContext(homes, home);
  const records: McpServerRecord[] = [];
  const partSummaries: RedactedPartSummary[] = [];
  const resolved = resolveHarnessHomes(homes);
  const stashed = loadStashedMcp(home);
  const stashedById = new Map(stashed.map((item) => [item.id, item]));
  const seenIds = new Set<string>();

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
          readOnlyReason,
          opencodeStyle: source.opencodeStyle,
        }),
      );
    }
  }

  const tomlSources: Array<{ idPrefix: string; rootId: string; packId: string; harness: HarnessId; filePath: string }> = [
    { idPrefix: "codex", rootId: "codex", packId: "installed:codex", harness: "codex", filePath: path.join(resolved.codex, "config.toml") },
    { idPrefix: "grok", rootId: "grok", packId: "installed:grok", harness: "grok", filePath: path.join(resolved.grok, "config.toml") },
  ];
  for (const source of tomlSources) {
    const raw = safeReadText(source.filePath);
    if (!raw) continue;
    const parsed = parseTomlMcpServers(raw);
    for (const server of parsed) {
      const id = `${source.idPrefix}:mcp:${server.name}`;
      seenIds.add(id);
      const enabled = server.enabled !== false;
      const stashedEntry = stashedById.get(id);
      records.push(
        makeRedactedRecordFromEntry(server.rawValues, {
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
          readOnlyReason: server.canEditEnabled ? undefined : server.readOnlyReason,
        }),
      );
    }
  }

  for (const entry of stashed) {
    if (seenIds.has(entry.id) || entry.action !== "stash") continue;
    const harnesses = entry.harnesses?.length ? entry.harnesses : [entry.harness];
    const snap = entry.serverSnapshot;
    const envRedacted = snap.envKeys?.length ? Object.fromEntries(snap.envKeys.map((k) => [k, HIDDEN_VALUE])) : undefined;
    const headerRedacted = snap.headerKeys?.length ? Object.fromEntries(snap.headerKeys.map((k) => [k, HIDDEN_VALUE])) : undefined;
    const relativePath = path.basename(entry.sourceFile) === ".claude.json" ? ".claude.json" : path.basename(entry.sourceFile);
    records.push({
      id: entry.id,
      name: snap.name,
      transport: snap.transport,
      storage: entry.format === "toml" ? "toml-mcp-servers" : "json-mcp-servers",
      sourceKind: "installed",
      rootId: entry.rootId,
      packId: `installed:${entry.rootId}`,
      ...(snap.command !== undefined ? { command: snap.command } : {}),
      ...(snap.args !== undefined ? { args: snap.args } : {}),
      ...(snap.url !== undefined ? { url: snap.url } : {}),
      host: snap.host ?? null,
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
        detail: "Disabled by Packdeck; toggle on or run Restore to put back exact bytes",
      })),
      enabled: false,
      effectiveActive: false,
      stashed: true,
      sha256: sha256Text(JSON.stringify(sortKeysDeep(snap))),
      duplicateStatus: { status: "unique" },
    });
  }

  const active = audit.audited.filter((item) => !item.kept);
  const listed = new Set<string>();
  for (const pack of audit.packs) {
    const filesRoot = packFilesRoot(home, pack.id);
    const native = audit.takeovers.filter((item) => item.packId === pack.id).map(({ agent, pluginId }) => ({ agent, pluginId }));
    for (const parts of packParts(filesRoot, pack, audit.inventory)) {
      const root = path.relative(filesRoot, parts.root).split(path.sep).join("/") || ".";
      for (const server of parts.servers) {
        listed.add(server.id);
        const rec = libraryServerRecord(home, server, audit.approvals, active, native, audit.profiles);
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
            ...(server.inText ? { declaredIn: server.config } : {}),
            ...(rec.activeIn ? { activeIn: rec.activeIn } : {}),
            loadedBy: rec.loadedBy,
          });
        }
      }
      if (!includeSummaries) continue;
      for (const hook of parts.hooks) {
        listed.add(hook.id);
        const agreed = audit.approvals.some((a) => a.id === hook.id);
        const activeIn = active.filter((item) => item.id === hook.id).map((item) => item.where);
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
          ...(hook.inText ? { declaredIn: hook.config } : {}),
          ...(activeIn.length > 0 ? { activeIn } : {}),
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
    const unknown = new Map<string, string[]>();
    for (const { id, where } of active) {
      if (listed.has(id)) continue;
      unknown.set(id, [...(unknown.get(id) ?? []), where]);
    }
    for (const [id, activeIn] of unknown) {
      partSummaries.push({ id, kind: "unknown", status: "still-active", activeIn });
    }
    for (const item of audit.audited) {
      if (!item.kept) continue;
      partSummaries.push({ id: item.id, kind: "kept", status: "kept", keptIn: [item.where] });
    }
  }

  records.sort((a, b) => a.name.localeCompare(b.name) || a.sourceKind.localeCompare(b.sourceKind) || a.id.localeCompare(b.id));
  assignDuplicateStatuses(records);
  return { mcpServers: records, partSummaries };
}

export function scanMcpServers(homes: Homes, home: string, ctx?: McpAuditContext): McpServerRecord[] {
  return scanMcpAndPartSummaries(homes, home, ctx, false).mcpServers;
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

function setPropertyInObjectJsonc(text: string, objectPath: string[], key: string, value: unknown | undefined): string {
  const object = findObjectSpanJsonc(text, objectPath);
  if (!object) throw new PackdeckError(`missing ${objectPath.join(".")}`);
  const existing = findPropertyInObjectJsonc(text, object, key);
  if (value === undefined) {
    if (!existing) return text;
    return removeSpanForProperty(text, existing).afterText;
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
    // If no trailing comma exists, attach the comma right after the last value so intervening comments stay intact.
    const insertAt = hasTrailingComma ? afterLast + 1 : last.valueEnd;
    const prefix = hasTrailingComma ? "" : ",";
    next = text.slice(0, insertAt) + prefix + line + text.slice(insertAt);
  }
  assertValidJsonc(next);
  return next;
}

function removeSpanForProperty(
  text: string,
  prop: { keyStart: number; valueStart: number; valueEnd: number },
): { afterText: string; delta: { start: number; removed: string; replaced: string } } {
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
      return { afterText, delta: { start, removed, replaced: keptComment } };
    }
    end = after + 1;
    let lineStart = start;
    while (lineStart > 0 && (text[lineStart - 1] === " " || text[lineStart - 1] === "\t")) lineStart--;
    if (lineStart > 0 && text[lineStart - 1] === "\n") {
      start = lineStart - 1;
      if (start > 0 && text[start - 1] === "\r") start--;
    }
  } else {
    // Scan backwards past whitespace AND comments to find a preceding comma without deleting comments!
    let cursor = start;
    while (cursor > 0) {
      let back = cursor - 1;
      while (back >= 0 && /\s/.test(text[back])) back--;
      if (back >= 1 && text[back] === "/" && text[back - 1] === "*") {
        const open = text.lastIndexOf("/*", back - 2);
        if (open >= 0) {
          cursor = open;
          continue;
        }
      }
      if (back >= 0 && text[back] === ",") {
        const keptBetween = text.slice(back + 1, prop.keyStart);
        if (keptBetween.includes("//") || keptBetween.includes("/*")) {
          const removed = text.slice(back, prop.valueEnd);
          const afterText = text.slice(0, back) + keptBetween + text.slice(prop.valueEnd);
          assertValidJsonc(afterText);
          return { afterText, delta: { start: back, removed, replaced: keptBetween } };
        }
        start = back;
        break;
      }
      // Check if a preceding line ends with a line comment after a comma.
      const nlPos = text.lastIndexOf("\n", back);
      const lineStart = nlPos < 0 ? 0 : nlPos + 1;
      const line = text.slice(lineStart, back + 1);
      if (line.trimStart().startsWith("//")) {
        cursor = lineStart;
        continue;
      }
      let ls = prop.keyStart;
      while (ls > 0 && (text[ls - 1] === " " || text[ls - 1] === "\t")) ls--;
      if (ls > 0 && text[ls - 1] === "\n") {
        start = ls - 1;
        if (start > 0 && text[start - 1] === "\r") start--;
      }
      break;
    }
  }
  const removed = text.slice(start, end);
  const afterText = text.slice(0, start) + text.slice(end);
  assertValidJsonc(afterText);
  return { afterText, delta: { start, removed, replaced: "" } };
}

function assertJsoncEditable(text: string, containerPath: string[], serverKey?: string): void {
  const rootSpan = findObjectSpanJsonc(text, []);
  if (!rootSpan) throw new PackdeckError("top-level JSON/JSONC value is not an editable object");
  if (hasDuplicateKeysInObjectJsonc(text, rootSpan)) {
    throw new PackdeckError("top-level config contains duplicate keys; refusing to edit");
  }
  const containerSpan = findObjectSpanJsonc(text, containerPath);
  if (!containerSpan) throw new PackdeckError(`missing ${containerPath.join(".")} object`);
  if (hasDuplicateKeysInObjectJsonc(text, containerSpan)) {
    throw new PackdeckError(`${containerPath.join(".")} contains duplicate keys; refusing to edit`);
  }
  if (serverKey !== undefined) {
    const entrySpan = findObjectSpanJsonc(text, [...containerPath, serverKey]);
    if (entrySpan && hasDuplicateKeysInObjectJsonc(text, entrySpan)) {
      throw new PackdeckError(`server "${serverKey}" contains duplicate keys; refusing to edit`);
    }
  }
}

function removeJsonPropertyWithDelta(
  text: string,
  containerPath: string[],
  key: string,
): { afterText: string; delta: { start: number; removed: string; replaced: string }; entryValue: unknown } {
  assertJsoncEditable(text, containerPath, key);
  const object = findObjectSpanJsonc(text, containerPath)!;
  const prop = findPropertyInObjectJsonc(text, object, key);
  if (!prop) throw new PackdeckError(`MCP server "${key}" was not found in ${containerPath.join(".")}`);
  const parsedProp = parseJsonOrJsonc(text.slice(prop.valueStart, prop.valueEnd));
  if (!parsedProp) throw new PackdeckError(`MCP server "${key}" could not be parsed cleanly`);
  const { afterText, delta } = removeSpanForProperty(text, prop);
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
  if (!object) throw new PackdeckError(`MCP server "${key}" was not found`);
  const existing = findPropertyInObjectJsonc(text, object, "enabled");
  const prevParsed = existing ? parseJsonOrJsonc(text.slice(existing.valueStart, existing.valueEnd)) : null;
  const previousEnabled = {
    existed: Boolean(existing),
    value: typeof prevParsed?.value === "boolean" ? prevParsed.value : null,
  };
  const afterText = setPropertyInObjectJsonc(text, objPath, "enabled", nextEnabled);
  const delta = computeMinimalDelta(text, afterText);
  return { afterText, delta, previousEnabled };
}

// Lexical TOML [mcp_servers.<name>] `enabled` edit using src/toml-edit.ts spans so multiline values and quoted keys stay safe.
function tomlHeaderSpan(text: string, header: string): { headerEnd: number; bodyEnd: number } {
  const blocks = findTables(text, header);
  if (blocks.length === 0) throw new PackdeckError(`table ${header} was not found`);
  if (blocks.length > 1) throw new PackdeckError(`duplicate table ${header} in TOML; refusing to edit`);
  return { headerEnd: blocks[0].headerEnd, bodyEnd: blocks[0].end };
}

function editTomlEnabledOnly(
  text: string,
  header: string,
  serverName: string,
  nextEnabled: boolean | "remove",
): string {
  const span = tomlHeaderSpan(text, header);
  const body = text.slice(span.headerEnd, span.bodyEnd);
  const nl = text.includes("\r\n") ? "\r\n" : "\n";
  const matches = findAssignments(body, "enabled");
  if (matches.length > 1) {
    throw new PackdeckError(`duplicate "enabled" key in ${header}; refusing to edit`);
  }
  const match = matches[0];
  let nextText: string;

  if (nextEnabled === "remove") {
    if (!match) return text;
    const ending = /^[ \t]*(?:#[^\r\n]*)?\r?\n/.exec(body.slice(match.end))?.[0] ?? "";
    const end = match.end + ending.length;
    const nextBody = body.slice(0, match.start) + body.slice(end);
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

export function toggleMcpServer(
  home: string,
  options: ApplyOptions,
  id: string,
  enabled: boolean,
  _harness?: HarnessId,
  partActions?: {
    allowPart?: (partId: string, hash: string) => { effects: string[] };
    denyPart?: (partId: string) => { effects: string[] };
    approvalHash?: string;
  },
): McpToggleResult {
  const all = scanMcpServers(options.homes, home);
  const target = all.find((item) => item.id === id);
  if (!target) throw new PackdeckError(`no MCP server found: ${id}`);

  if (target.sourceKind === "library") {
    const partId = target.partId ?? target.id;
    if (enabled) {
      if (target.refused || target.approvalStatus === "refused") {
        throw new PackdeckError(`cannot approve refused MCP server ${target.name}: ${target.refused ?? "refused by safety policy"}`);
      }
      const hash = partActions?.approvalHash;
      if (!hash || !/^[0-9a-f]{64}$/.test(hash)) {
        throw new PackdeckError(`approving library MCP server ${target.name} requires the exact 64-character SHA-256 hash`);
      }
      if (!partActions?.allowPart) throw new PackdeckError("approval handler unavailable");
      const res = partActions.allowPart(partId, hash);
      const updated = scanMcpServers(options.homes, home).find((item) => item.id === id) ?? target;
      return { mcp: updated, changed: true, effects: res.effects };
    }
    if (!partActions?.denyPart) throw new PackdeckError("deny handler unavailable");
    const res = partActions.denyPart(partId);
    const updated = scanMcpServers(options.homes, home).find((item) => item.id === id) ?? target;
    return { mcp: updated, changed: true, effects: res.effects };
  }

  const place = resolveSafeMcpFile(target.sourceFile, options.homes, options.allowRoots);
  const stashedList = loadStashedMcp(home);
  const existingStash = stashedList.find((item) => item.id === target.id);

  const effects: string[] = [];
  if (!fs.existsSync(place)) {
    throw new PackdeckError(`${place} no longer exists; rescan MCP servers and try again`);
  }
  const beforeStat = fs.lstatSync(place, { bigint: true });
  if (beforeStat.isSymbolicLink() || !beforeStat.isFile()) {
    throw new PackdeckError(`${place} is not a regular file`);
  }
  const beforeText = fs.readFileSync(place, "utf8");

  // Re-evaluate eligibility and server identity from the exact guarded read before mutating.
  const freshSnapshotFromRead = (raw: string): { enabled: boolean; record: McpServerRecord } | null => {
    if (target.storage === "toml-mcp-servers") {
      const server = parseTomlMcpServers(raw).find((s) => s.name === target.name);
      if (!server) return null;
      if (!server.canEditEnabled) {
        throw new PackdeckError(`cannot toggle MCP server ${target.name}: ${server.readOnlyReason ?? "TOML entry is read-only"}`);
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
      return { enabled: server.enabled !== false, record };
    }
    const containerKey = target.storage === "json-opencode" ? "mcp" : "mcpServers";
    assertJsoncEditable(raw, [containerKey], target.name);
    const parsed = parseJsonOrJsonc(raw);
    if (!parsed || !isRecord(parsed.value) || !isRecord(parsed.value[containerKey])) return null;
    const rawEntry = (parsed.value[containerKey] as Record<string, unknown>)[target.name];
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
    return { enabled: !isDisabledFlag, record };
  };

  const fresh = freshSnapshotFromRead(beforeText);
  if (enabled && fresh?.enabled && !existingStash) return { mcp: fresh.record, changed: false, effects: [] };
  if (!enabled) {
    if (!fresh) throw new PackdeckError(`MCP server "${target.name}" is no longer present in ${place}; rescan and try again`);
    if (!fresh.enabled) return { mcp: fresh.record, changed: false, effects: [] };
  }
  const activeTarget = fresh?.record ?? target;

  if (target.storage === "toml-mcp-servers") {
    const header = `[mcp_servers.${formatTomlKey(target.name)}]`;
    if (!enabled) {
      const blocks = findTables(beforeText, header);
      if (blocks.length !== 1) throw new PackdeckError(`cannot toggle "${target.name}": expected exactly one ${header} table`);
      const prevMatches = findAssignments(beforeText.slice(blocks[0].headerEnd, blocks[0].end), "enabled");
      if (prevMatches.length > 1) throw new PackdeckError(`duplicate "enabled" key in ${header}; refusing to edit`);
      const rawPrev = prevMatches[0]?.raw.trim() ?? "absent";
      const previousEnabled = {
        existed: prevMatches.length === 1,
        value: rawPrev === "true" ? true : rawPrev === "false" ? false : null,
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
        serverSnapshot: makeServerSnapshot(activeTarget),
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
        throw new PackdeckError(`MCP server ${target.name} is disabled externally; Packdeck did not disable it and will not overwrite it`);
      }
      const outcome = restoreMcpInText(beforeText, existingStash, place, target.name, "toml");
      if (outcome.kind === "write") {
        guardedWriteMcpFile(target.sourceFile, place, options.homes, options.allowRoots, beforeText, beforeStat, outcome.nextText, options.beforeWrite);
      } else {
        effects.push(outcome.notice);
      }
      saveStashedMcp(home, stashedList.filter((item) => item.id !== existingStash.id));
      const reload = harnessReloadLine(target.harnesses[0] ?? "codex");
      if (reload && outcome.kind === "write") effects.push(reload);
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
        serverSnapshot: makeServerSnapshot(activeTarget),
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
        throw new PackdeckError(`MCP server ${target.name} is disabled externally; Packdeck did not disable it and will not overwrite it`);
      }
      const outcome = restoreMcpInText(beforeText, existingStash, place, target.name, "json-opencode");
      if (outcome.kind === "write") {
        guardedWriteMcpFile(target.sourceFile, place, options.homes, options.allowRoots, beforeText, beforeStat, outcome.nextText, options.beforeWrite);
      } else {
        effects.push(outcome.notice);
      }
      saveStashedMcp(home, stashedList.filter((item) => item.id !== existingStash.id));
      const reload = harnessReloadLine("opencode");
      if (reload && outcome.kind === "write") effects.push(reload);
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
        serverSnapshot: makeServerSnapshot(activeTarget),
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
        throw new PackdeckError(`MCP server ${target.name} is disabled externally; Packdeck did not disable it and will not overwrite it`);
      }
      const outcome = restoreMcpEntryInJson(beforeText, existingStash, place);
      if (outcome.kind === "write") {
        guardedWriteMcpFile(target.sourceFile, place, options.homes, options.allowRoots, beforeText, beforeStat, outcome.nextText, options.beforeWrite);
      } else {
        effects.push(outcome.notice);
      }
      saveStashedMcp(home, stashedList.filter((item) => item.id !== existingStash.id));
      const reload = harnessReloadLine(existingStash.harness);
      if (reload && outcome.kind === "write") effects.push(reload);
    }
  }

  const updated = scanMcpServers(options.homes, home).find((item) => item.id === id) ?? activeTarget;
  return { mcp: updated, changed: true, effects: [...new Set(effects)] };
}

function makeServerSnapshot(target: McpServerRecord): StashedMcpEntry["serverSnapshot"] {
  return {
    name: target.name,
    transport: target.transport,
    ...(target.command !== undefined ? { command: target.command } : {}),
    ...(target.args !== undefined ? { args: target.args } : {}),
    ...(target.url !== undefined ? { url: target.url } : {}),
    host: target.host ?? null,
    ...(target.envKeys ? { envKeys: target.envKeys } : {}),
    ...(target.headerKeys ? { headerKeys: target.headerKeys } : {}),
  };
}

function serverMatchesSnapshot(current: McpServerRecord, snap: StashedMcpEntry["serverSnapshot"]): boolean {
  if (current.name !== snap.name) return false;
  if (current.transport !== snap.transport) return false;
  if ((current.command ?? undefined) !== (snap.command ?? undefined)) return false;
  if (JSON.stringify(current.args ?? []) !== JSON.stringify(snap.args ?? [])) return false;
  if ((current.url ?? undefined) !== (snap.url ?? undefined)) return false;
  return true;
}

type RestoreOutcome = { kind: "write"; nextText: string } | { kind: "drop-stale-stash"; notice: string };

function assertSameDestination(stash: StashedMcpEntry, place: string): void {
  if (normalizePath(stash.sourceFile) !== normalizePath(place)) {
    throw new PackdeckError(`destination changed (${place} vs recorded ${stash.sourceFile}); leaving file and stash untouched`);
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
    const blocks = findTables(currentText, header);
    if (blocks.length !== 1) {
      throw new PackdeckError(`MCP server "${serverName}" table was removed or duplicated; leaving file untouched`);
    }
    const matches = findAssignments(currentText.slice(blocks[0].headerEnd, blocks[0].end), "enabled");
    if (matches.length !== 1 || matches[0].raw.trim() !== "false") {
      throw new PackdeckError(`MCP server "${serverName}" enabled flag was edited by hand; leaving it untouched`);
    }
    const parsed = parseTomlMcpServers(currentText).find((s) => s.name === serverName);
    if (!parsed) {
      throw new PackdeckError(`MCP server "${serverName}" could not be parsed cleanly; leaving it untouched`);
    }
    const curRec = makeRedactedRecordFromEntry(parsed.rawValues, {
      id: stash.id,
      name: serverName,
      storage: "toml-mcp-servers",
      rootId: stash.rootId,
      packId: `installed:${stash.rootId}`,
      sourceFile: place,
      relativePath: "config.toml",
      harnesses: stash.harnesses ?? [stash.harness],
      enabled: false,
    });
    if (!serverMatchesSnapshot(curRec, stash.serverSnapshot)) {
      throw new PackdeckError(`MCP server "${serverName}" was replaced with a different definition; leaving it untouched`);
    }
    if (stash.previousEnabled && !stash.previousEnabled.existed) {
      return { kind: "write", nextText: editTomlEnabledOnly(currentText, header, serverName, "remove") };
    }
    if (stash.previousEnabled?.value === false) {
      return { kind: "write", nextText: currentText };
    }
    return { kind: "write", nextText: editTomlEnabledOnly(currentText, header, serverName, true) };
  }
  // OpenCode JSON/JSONC: verify structure, enabled === false, AND matching server identity before reversing.
  assertJsoncEditable(currentText, ["mcp"], serverName);
  const span = findObjectSpanJsonc(currentText, ["mcp", serverName]);
  if (!span) {
    throw new PackdeckError(`MCP server "${serverName}" was removed from OpenCode config; leaving file untouched`);
  }
  const existing = findPropertyInObjectJsonc(currentText, span, "enabled");
  const parsedVal = existing ? parseJsonOrJsonc(currentText.slice(existing.valueStart, existing.valueEnd)) : null;
  if (!existing || parsedVal?.value !== false) {
    throw new PackdeckError(`MCP server "${serverName}" enabled flag was edited by hand; leaving it untouched`);
  }
  const parsedWhole = parseJsonOrJsonc(currentText);
  const rawEntry = parsedWhole && isRecord(parsedWhole.value) && isRecord(parsedWhole.value.mcp) ? parsedWhole.value.mcp[serverName] : null;
  if (!isRecord(rawEntry)) {
    throw new PackdeckError(`MCP server "${serverName}" could not be parsed cleanly; leaving it untouched`);
  }
  const curRec = makeRedactedRecordFromEntry(rawEntry, {
    id: stash.id,
    name: serverName,
    storage: "json-opencode",
    rootId: stash.rootId,
    packId: "installed:opencode",
    sourceFile: place,
    relativePath: path.basename(place),
    harnesses: ["opencode"],
    enabled: false,
    opencodeStyle: true,
  });
  if (!serverMatchesSnapshot(curRec, stash.serverSnapshot)) {
    throw new PackdeckError(`MCP server "${serverName}" was replaced with a different definition; leaving it untouched`);
  }
  if (stash.previousEnabled && !stash.previousEnabled.existed) {
    return { kind: "write", nextText: setPropertyInObjectJsonc(currentText, ["mcp", serverName], "enabled", undefined) };
  }
  if (stash.previousEnabled?.value === false) {
    return { kind: "write", nextText: currentText };
  }
  return { kind: "write", nextText: setPropertyInObjectJsonc(currentText, ["mcp", serverName], "enabled", stash.previousEnabled?.value ?? true) };
}

function extractEntryValueFromStash(stash: StashedMcpEntry): unknown {
  if (stash.entryValue !== undefined) return stash.entryValue;
  const removed = stash.delta?.removed;
  if (!removed) throw new PackdeckError(`stash record for ${stash.serverKey} is missing backup data`);
  const cleaned = removed.replace(/^[\s,]*/, "").replace(/[\s,]*$/, "");
  const colonAt = (() => {
    const start = cleaned.indexOf('"');
    if (start < 0) return -1;
    const keyEnd = readJsonStringEnd(cleaned, start).end;
    const afterKey = skipSpaceAndComments(cleaned, keyEnd);
    return cleaned[afterKey] === ":" ? afterKey : -1;
  })();
  if (colonAt < 0) throw new PackdeckError(`could not reconstruct backup for ${stash.serverKey} from delta`);
  const parsed = parseJsonOrJsonc(cleaned.slice(colonAt + 1));
  if (!parsed) throw new PackdeckError(`could not parse backup for ${stash.serverKey} from delta`);
  return parsed.value;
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
  assertJsoncEditable(currentText, stash.containerPath);
  const object = findObjectSpanJsonc(currentText, stash.containerPath);
  if (!object) {
    throw new PackdeckError(`cannot restore ${stash.serverKey}: ${stash.containerPath.join(".")} no longer exists in ${stash.sourceFile}`);
  }
  const existing = findPropertyInObjectJsonc(currentText, object, stash.serverKey);
  if (existing) {
    throw new PackdeckError(`cannot restore ${stash.serverKey}: an entry with that name was added by hand in ${stash.sourceFile}`);
  }
  const entryValue = extractEntryValueFromStash(stash);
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
  const results: McpToggleResult[] = [];
  const effects: string[] = [];
  const errors: Array<{ id: string; error: string }> = [];
  for (const item of items) {
    try {
      const res = toggleMcpServer(home, options, item.id, item.enabled, item.harness, {
        ...partActions,
        ...(item.approvalHash ? { approvalHash: item.approvalHash } : {}),
      });
      results.push(res);
      effects.push(...res.effects);
    } catch (error) {
      errors.push({ id: item.id, error: error instanceof Error ? error.message : String(error) });
    }
  }
  return { results, effects: [...new Set(effects)], errors };
}

export function restoreAllStashedMcpServers(
  home: string,
  homes: Homes,
  allowRoots: string[],
  beforeWrite?: (file: string) => void,
): { restored: StashedMcpEntry[]; notices: string[]; effects: string[] } {
  const entries = [...loadStashedMcp(home)].reverse();
  const restored: StashedMcpEntry[] = [];
  const notices: string[] = [];
  const effects: string[] = [];

  for (const entry of entries) {
    try {
      const place = resolveSafeMcpFile(entry.sourceFile, homes, allowRoots);
      if (!fs.existsSync(place)) {
        notices.push(`Packdeck could not restore MCP server ${entry.serverKey}: ${place} no longer exists`);
        continue;
      }
      const beforeStat = fs.lstatSync(place, { bigint: true });
      if (beforeStat.isSymbolicLink() || !beforeStat.isFile()) {
        notices.push(`Packdeck could not restore MCP server ${entry.serverKey}: ${place} is not a regular file`);
        continue;
      }
      const currentText = fs.readFileSync(place, "utf8");
      const outcome =
        entry.action === "set-enabled"
          ? restoreMcpInText(currentText, entry, place, entry.serverKey, entry.format === "toml" ? "toml" : "json-opencode")
          : restoreMcpEntryInJson(currentText, entry, place);
      if (outcome.kind === "write") {
        guardedWriteMcpFile(entry.sourceFile, place, homes, allowRoots, currentText, beforeStat, outcome.nextText, beforeWrite);
      } else {
        notices.push(outcome.notice);
      }
      const remaining = loadStashedMcp(home).filter((item) => item.id !== entry.id);
      saveStashedMcp(home, remaining);
      if (outcome.kind === "write") {
        restored.push(entry);
        const reload = harnessReloadLine(entry.harness);
        if (reload) effects.push(reload);
      }
    } catch (error) {
      notices.push(
        `Packdeck could not restore MCP server ${entry.serverKey} in ${entry.sourceFile}: ${error instanceof Error ? error.message : String(error)}`,
      );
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
    mcp = scanMcpServers(homes, home).find((item) => item.id === id);
  }
  if (!mcp) throw new PackdeckError(`no MCP server found: ${id}`);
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
