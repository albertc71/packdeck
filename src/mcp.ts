import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { activeCopies, discoverTakeovers, settingsPlace, type ApplyOptions } from "./apply.ts";
import { approvedNow, loadApprovals } from "./approvals.ts";
import { PACKDECK_WRITES, PACKDECK_WRITES_IN_TEXT } from "./compatibility.ts";
import { HARNESSES, reloadLine } from "./harness-registry.ts";
import { isSensitiveEnvVar } from "./hook-runner.ts";
import { parseJsonOrJsonc } from "./hooks.ts";
import { setJsonKey } from "./json-edit.ts";
import { insideRoot, packFilesRoot, resolveHarnessHomes } from "./paths.ts";
import { packParts, shownEntries, type ExecPart, type Inventory } from "./plugin-parts.ts";
import { loadPacks, PackdeckError } from "./store.ts";
import { assignmentValue, formatTomlKey, parseTomlMcpServers, removeAssignment, upsertTable } from "./toml-edit.ts";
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
  atomicWrite(filePath, content);
  if (process.platform !== "win32") {
    try {
      fs.chmodSync(filePath, 0o600);
    } catch {
      // Best-effort permission tightening on POSIX platforms that support chmod.
    }
  }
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

// Redacts sensitive values in CLI arguments without mutating non-secret flags such as --stdio or --readonly.
export function redactMcpArg(arg: string, prevArg?: string): string {
  if (prevArg && SENSITIVE_ARG_FLAG_RE.test(prevArg)) return HIDDEN_VALUE;
  const eqAt = arg.indexOf("=");
  if (eqAt > 0) {
    const left = arg.slice(0, eqAt);
    if (SENSITIVE_ARG_FLAG_RE.test(left) || isSensitiveEnvVar(left)) {
      return `${left}=${HIDDEN_VALUE}`;
    }
    if (left.includes("://") || arg.slice(eqAt + 1).includes("://")) {
      return `${left}=${redactMcpUrl(arg.slice(eqAt + 1)).url}`;
    }
  }
  const colonAt = arg.indexOf(":");
  if (/^authorization$/i.test(arg.slice(0, colonAt)) || /^x-api-key$/i.test(arg.slice(0, colonAt))) {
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
    const hadAuth = Boolean(parsed.username || parsed.password);
    if (hadAuth) {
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
    const stripped = raw.replace(/\/\/[^/@\s]+@/g, "//hidden@");
    return { url: stripped, host: null };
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

function redactCommandString(command: string): string {
  const parts = command.trim().split(/\s+/).filter(Boolean);
  if (parts.length <= 1) return command.includes("://") ? redactMcpUrl(command).url : command;
  return [parts[0], ...(redactMcpArgs(parts.slice(1)) ?? [])].join(" ");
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

export function loadStashedMcp(home: string): StashedMcpEntry[] {
  const raw = safeReadText(stashFilePath(home));
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as { version?: number; entries?: unknown };
    return Array.isArray(parsed?.entries) ? (parsed.entries as StashedMcpEntry[]) : [];
  } catch {
    return [];
  }
}

export function saveStashedMcp(home: string, entries: StashedMcpEntry[]): void {
  writeSecretFile(stashFilePath(home), JSON.stringify({ version: 1, entries }, null, 2) + "\n");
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
    command = cmdArr[0];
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

  // Compute deterministic SHA-256 of the raw server config definition without executing or probing anything.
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
    ...(meta.stashed ? { stashed: true } : {}),
    ...(meta.readOnlyReason ? { readOnlyReason: meta.readOnlyReason } : {}),
    sha256,
    duplicateStatus: { status: "unique" },
  };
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
    {
      idPrefix: "claude-json",
      rootId: "claude",
      packId: "installed:claude",
      harnesses: ["claude"],
      filePath: claudeJsonPath(homes),
      relativePath: ".claude.json",
      containerKey: "mcpServers",
      storage: "json-mcp-servers",
    },
    {
      idPrefix: "claude-settings",
      rootId: "claude",
      packId: "installed:claude",
      harnesses: ["claude"],
      filePath: path.join(resolved.claude, "settings.json"),
      relativePath: "settings.json",
      containerKey: "mcpServers",
      storage: "json-mcp-servers",
    },
    {
      idPrefix: "cursor",
      rootId: "cursor",
      packId: "installed:cursor",
      harnesses: ["cursor"],
      filePath: path.join(resolved.cursor, "mcp.json"),
      relativePath: "mcp.json",
      containerKey: "mcpServers",
      storage: "json-mcp-servers",
    },
    {
      idPrefix: "gemini",
      rootId: "gemini",
      packId: "installed:gemini",
      harnesses: ["antigravity"],
      filePath: path.join(resolved.gemini, "mcp_config.json"),
      relativePath: "mcp_config.json",
      containerKey: "mcpServers",
      storage: "json-mcp-servers",
    },
    {
      idPrefix: "opencode",
      rootId: "opencode",
      packId: "installed:opencode",
      harnesses: ["opencode"],
      filePath: path.join(resolved.opencode, "opencode.json"),
      relativePath: "opencode.json",
      containerKey: "mcp",
      storage: "json-opencode",
      opencodeStyle: true,
    },
    {
      idPrefix: "opencode-jsonc",
      rootId: "opencode",
      packId: "installed:opencode",
      harnesses: ["opencode"],
      filePath: path.join(resolved.opencode, "opencode.jsonc"),
      relativePath: "opencode.jsonc",
      containerKey: "mcp",
      storage: "json-opencode",
      opencodeStyle: true,
    },
    {
      idPrefix: "copilot",
      rootId: "copilot",
      packId: "installed:copilot",
      harnesses: ["copilot"],
      filePath: path.join(resolved.copilot, "mcp-config.json"),
      relativePath: "mcp-config.json",
      containerKey: "mcpServers",
      storage: "json-mcp-servers",
    },
    {
      idPrefix: "copilot-mcp",
      rootId: "copilot",
      packId: "installed:copilot",
      harnesses: ["copilot"],
      filePath: path.join(resolved.copilot, "mcp.json"),
      relativePath: "mcp.json",
      containerKey: "mcpServers",
      storage: "json-mcp-servers",
    },
    {
      idPrefix: "pi",
      rootId: "pi",
      packId: "installed:pi",
      harnesses: ["pi"],
      filePath: path.join(resolved.pi, "mcp.json"),
      relativePath: "mcp.json",
      containerKey: "mcpServers",
      storage: "json-mcp-servers",
    },
    {
      idPrefix: "pi-settings",
      rootId: "pi",
      packId: "installed:pi",
      harnesses: ["pi"],
      filePath: path.join(resolved.pi, "settings.json"),
      relativePath: "settings.json",
      containerKey: "mcpServers",
      storage: "json-mcp-servers",
    },
  ];
}

function libraryServerRecord(
  part: ExecPart,
  approvals: ReturnType<typeof loadApprovals>,
  active: { id: string; where: string }[],
  native: { agent: string; pluginId: string }[],
): McpServerRecord {
  const agreed = approvals.some((approval) => approval.id === part.id);
  const activeIn = active.filter((item) => item.id === part.id).map((item) => item.where);
  const approvalStatus: NonNullable<McpServerRecord["approvalStatus"]> =
    activeIn.length > 0
      ? "still-active"
      : part.refused
        ? "refused"
        : approvedNow(approvals, part)
          ? "allowed"
          : agreed
            ? "changed"
            : "needs-yes";
  const urlInfo = part.host !== null || /^https?:\/\//i.test(part.command) ? redactMcpUrl(part.command) : { url: undefined, host: part.host };
  const command = urlInfo.url ? undefined : redactCommandString(part.command);
  const args = part.launch && part.launch.length > 1 ? redactMcpArgs(part.launch.slice(1)) : undefined;
  const envInfo = redactMcpMap(part.entry.env);
  const headerInfo = redactMcpMap(part.entry.headers ?? part.entry.http_headers);
  const transport = detectTransport(part.entry, urlInfo.url, command);
  const harnesses: HarnessId[] = ["claude", "codex", "grok"];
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
    ...(part.refused ? {} : { writes: shownEntries(part) }),
    files: [...part.support.keys()],
    ...(native.length > 0 ? { nativePlugins: native } : {}),
    ...(activeIn.length > 0 ? { activeIn } : {}),
    ...(part.inText ? { declaredIn: part.config } : {}),
    loadedBy: part.ignored ? [] : part.inText ? PACKDECK_WRITES_IN_TEXT : PACKDECK_WRITES.server,
    sourceFile: part.config,
    relativePath: part.config,
    harnesses,
    states,
    enabled: approvalStatus === "allowed" || approvalStatus === "still-active",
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
      const bothEnabled = current.enabled && others.some((other) => other.enabled && other.harnesses.some((h) => current.harnesses.includes(h)));
      if (sameReal) {
        current.duplicateStatus = {
          status: "symlink-alias",
          harnesses: overlappingHarnesses,
          detail: `Also reached through a linked config file (${others.map((o) => o.relativePath).join(", ")})`,
        };
      } else if (bothEnabled && overlappingHarnesses.length > 0) {
        current.duplicateStatus = {
          status: "active-duplicate",
          harnesses: overlappingHarnesses,
          detail: `Active in ${group.length} sources for overlapping agents (${others.map((o) => `${o.harnesses.join("/")}: ${o.relativePath}`).join("; ")})`,
        };
      } else {
        const otherHarnesses = [...new Set(others.flatMap((o) => o.harnesses))];
        current.duplicateStatus = {
          status: "shadowed",
          harnesses: overlappingHarnesses.length ? overlappingHarnesses : otherHarnesses,
          detail: `Same server name also appears in ${others.map((o) => `${o.packId}/${o.relativePath}`).join(", ")}`,
        };
      }
    }
  }
}

export function scanMcpServers(homes: Homes, home: string): McpServerRecord[] {
  const records: McpServerRecord[] = [];
  const resolved = resolveHarnessHomes(homes);
  const stashed = loadStashedMcp(home);
  const stashedById = new Map(stashed.map((item) => [item.id, item]));
  const seenIds = new Set<string>();

  // 1. JSON user MCP configs.
  for (const source of jsonMcpSources(homes)) {
    const raw = safeReadText(source.filePath);
    if (!raw) continue;
    const parsed = parseJsonOrJsonc(raw);
    if (!parsed || !isRecord(parsed.value)) continue;
    const container = parsed.value[source.containerKey];
    if (!isRecord(container)) continue;
    const readOnlyReason = parsed.hasComments ? "JSONC file contains comments; left read-only to preserve formatting" : undefined;

    for (const [serverKey, rawEntry] of Object.entries(container)) {
      if (!isRecord(rawEntry)) continue;
      const id = `${source.idPrefix}:mcp:${serverKey}`;
      seenIds.add(id);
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

  // 2. TOML user MCP configs (~/.codex/config.toml, ~/.grok/config.toml).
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

  // 3. Re-surface stashed entries that were removed from their source JSON config so users can toggle them back on.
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
      stashed: true,
      sha256: sha256Text(JSON.stringify(sortKeysDeep(snap))),
      duplicateStatus: { status: "unique" },
    });
  }

  // 4. Library pack MCP servers (via packParts, keeping exact SHA-256 hash & approval state).
  const packs = loadPacks(home);
  const approvals = loadApprovals(home);
  const inventory: Inventory = new Map();
  const active = activeCopies(home, homes, approvals, inventory).filter((item) => !item.kept);
  const takeovers = discoverTakeovers({ ...homes, inactiveAgents: [] }, packs);
  for (const pack of packs) {
    const filesRoot = packFilesRoot(home, pack.id);
    const native = takeovers.filter((item) => item.packId === pack.id).map(({ agent, pluginId }) => ({ agent, pluginId }));
    for (const parts of packParts(filesRoot, pack, inventory)) {
      for (const server of parts.servers) {
        records.push(libraryServerRecord(server, approvals, active, native));
      }
    }
  }

  // Sort deterministically: library servers needing approval first, then installed alphabetically.
  records.sort((a, b) => a.name.localeCompare(b.name) || a.sourceKind.localeCompare(b.sourceKind) || a.id.localeCompare(b.id));
  assignDuplicateStatuses(records);
  return records;
}

// --- Surgical JSON span helpers (keeps every unrelated byte intact and avoids copying unrelated keys). ---

function skipSpace(text: string, index: number): number {
  while (index < text.length && /\s/.test(text[index])) index++;
  return index;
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

function matchingBracket(text: string, start: number, open: string, close: string): number {
  let depth = 0;
  let index = start;
  while (index < text.length) {
    const ch = text[index];
    if (ch === '"') {
      index = readJsonStringEnd(text, index).end;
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

function skipJsonValue(text: string, start: number): number {
  const ch = text[start];
  if (ch === '"') return readJsonStringEnd(text, start).end;
  if (ch === "{") return matchingBracket(text, start, "{", "}") + 1;
  if (ch === "[") return matchingBracket(text, start, "[", "]") + 1;
  let index = start;
  while (index < text.length && !/[\s,}\]]/.test(text[index])) index++;
  return index;
}

function findObjectSpan(text: string, pathSegments: string[]): { open: number; close: number } | null {
  let index = skipSpace(text, 0);
  if (text[index] !== "{") return null;
  let span = { open: index, close: matchingBracket(text, index, "{", "}") };
  for (const segment of pathSegments) {
    const prop = findPropertyInObject(text, span, segment);
    if (!prop || text[prop.valueStart] !== "{") return null;
    span = { open: prop.valueStart, close: matchingBracket(text, prop.valueStart, "{", "}") };
  }
  return span;
}

function findPropertyInObject(
  text: string,
  object: { open: number; close: number },
  key: string,
): { keyStart: number; valueStart: number; valueEnd: number } | null {
  let index = object.open + 1;
  while (index < object.close) {
    index = skipSpace(text, index);
    if (index >= object.close || text[index] === "}") return null;
    if (text[index] !== '"') throw new PackdeckError("expected JSON property key");
    const keyStart = index;
    const parsed = readJsonStringEnd(text, index);
    index = skipSpace(text, parsed.end);
    if (text[index] !== ":") throw new PackdeckError("expected colon after JSON property key");
    const valueStart = skipSpace(text, index + 1);
    const valueEnd = skipJsonValue(text, valueStart);
    if (parsed.value === key) return { keyStart, valueStart, valueEnd };
    index = skipSpace(text, valueEnd);
    if (text[index] === ",") index++;
  }
  return null;
}

function removeJsonPropertyWithDelta(
  text: string,
  containerPath: string[],
  key: string,
): { afterText: string; delta: { start: number; removed: string; replaced: string }; entryValue: unknown } {
  const object = findObjectSpan(text, containerPath);
  if (!object) throw new PackdeckError(`missing ${containerPath.join(".")} object`);
  const prop = findPropertyInObject(text, object, key);
  if (!prop) throw new PackdeckError(`MCP server "${key}" was not found in ${containerPath.join(".")}`);
  const entryValue = JSON.parse(text.slice(prop.valueStart, prop.valueEnd)) as unknown;

  let start = prop.keyStart;
  let end = prop.valueEnd;
  const after = skipSpace(text, end);
  if (text[after] === ",") {
    end = after + 1;
    let lineStart = start;
    while (lineStart > 0 && (text[lineStart - 1] === " " || text[lineStart - 1] === "\t")) lineStart--;
    if (lineStart > 0 && text[lineStart - 1] === "\n") {
      start = lineStart - 1;
      if (start > 0 && text[start - 1] === "\r") start--;
    }
  } else {
    let before = start - 1;
    while (before >= 0 && /\s/.test(text[before])) before--;
    if (text[before] === ",") {
      start = before;
    } else {
      let lineStart = start;
      while (lineStart > 0 && (text[lineStart - 1] === " " || text[lineStart - 1] === "\t")) lineStart--;
      if (lineStart > 0 && text[lineStart - 1] === "\n") {
        start = lineStart - 1;
        if (start > 0 && text[start - 1] === "\r") start--;
      }
    }
  }
  const removed = text.slice(start, end);
  const afterText = text.slice(0, start) + text.slice(end);
  JSON.parse(afterText);
  return { afterText, delta: { start, removed, replaced: "" }, entryValue };
}

function setJsonEnabledWithDelta(
  text: string,
  containerPath: string[],
  key: string,
  nextEnabled: boolean,
): { afterText: string; delta: { start: number; removed: string; replaced: string }; previousEnabled: { existed: boolean; value: boolean | null } } {
  const objPath = [...containerPath, key];
  const object = findObjectSpan(text, objPath);
  if (!object) throw new PackdeckError(`MCP server "${key}" was not found`);
  const existing = findPropertyInObject(text, object, "enabled");
  const prevVal = existing ? (JSON.parse(text.slice(existing.valueStart, existing.valueEnd)) as unknown) : undefined;
  const previousEnabled = {
    existed: Boolean(existing),
    value: typeof prevVal === "boolean" ? prevVal : null,
  };
  const afterText = setJsonKey(text, objPath, "enabled", nextEnabled);
  const delta = computeMinimalDelta(text, afterText);
  return { afterText, delta, previousEnabled };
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

  // Library pack MCP server: strictly hash-bound Approve / Deny.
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
      if (!partActions?.allowPart) {
        throw new PackdeckError("approval handler unavailable");
      }
      const res = partActions.allowPart(partId, hash);
      const updated = scanMcpServers(options.homes, home).find((item) => item.id === id) ?? target;
      return { mcp: updated, changed: true, effects: res.effects };
    }
    if (!partActions?.denyPart) {
      throw new PackdeckError("deny handler unavailable");
    }
    const res = partActions.denyPart(partId);
    const updated = scanMcpServers(options.homes, home).find((item) => item.id === id) ?? target;
    return { mcp: updated, changed: true, effects: res.effects };
  }

  if (target.readOnlyReason) {
    throw new PackdeckError(`cannot toggle MCP server ${target.name}: ${target.readOnlyReason}`);
  }

  const place = resolveSafeMcpFile(target.sourceFile, options.homes, options.allowRoots);
  const stashedList = loadStashedMcp(home);
  const existingStash = stashedList.find((item) => item.id === target.id);

  // Already in requested state?
  if (enabled && target.enabled && !existingStash) {
    return { mcp: target, changed: false, effects: [] };
  }
  if (!enabled && !target.enabled) {
    return { mcp: target, changed: false, effects: [] };
  }

  const effects: string[] = [];
  if (target.storage === "toml-mcp-servers") {
    if (!fs.existsSync(place)) {
      throw new PackdeckError(`${place} no longer exists; rescan MCP servers and try again`);
    }
    const beforeText = fs.readFileSync(place, "utf8");
    const header = `[mcp_servers.${formatTomlKey(target.name)}]`;
    if (!enabled) {
      const rawPrev = assignmentValue(beforeText, header, "enabled");
      const previousEnabled = {
        existed: rawPrev !== "absent",
        value: rawPrev === "true" ? true : rawPrev === "false" ? false : null,
      };
      const afterText = upsertTable(beforeText, header, { enabled: "false" });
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
        serverSnapshot: {
          name: target.name,
          transport: target.transport,
          ...(target.command !== undefined ? { command: target.command } : {}),
          ...(target.args !== undefined ? { args: target.args } : {}),
          ...(target.url !== undefined ? { url: target.url } : {}),
          host: target.host ?? null,
          ...(target.envKeys ? { envKeys: target.envKeys } : {}),
          ...(target.headerKeys ? { headerKeys: target.headerKeys } : {}),
        },
      };
      saveStashedMcp(home, [...stashedList.filter((item) => item.id !== entry.id), entry]);
      try {
        options.beforeWrite?.(place);
        atomicWrite(place, afterText);
      } catch (err) {
        saveStashedMcp(home, stashedList);
        throw err;
      }
      const reload = harnessReloadLine(entry.harness);
      if (reload) effects.push(reload);
    } else {
      const afterText = restoreMcpInText(beforeText, existingStash, target.name, "toml");
      options.beforeWrite?.(place);
      atomicWrite(place, afterText);
      if (existingStash) {
        saveStashedMcp(home, stashedList.filter((item) => item.id !== existingStash.id));
      }
      const reload = harnessReloadLine(target.harnesses[0] ?? "codex");
      if (reload) effects.push(reload);
    }
  } else if (target.storage === "json-opencode") {
    if (!fs.existsSync(place)) {
      throw new PackdeckError(`${place} no longer exists; rescan MCP servers and try again`);
    }
    const beforeText = fs.readFileSync(place, "utf8");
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
        serverSnapshot: {
          name: target.name,
          transport: target.transport,
          ...(target.command !== undefined ? { command: target.command } : {}),
          ...(target.args !== undefined ? { args: target.args } : {}),
          ...(target.url !== undefined ? { url: target.url } : {}),
          host: target.host ?? null,
          ...(target.envKeys ? { envKeys: target.envKeys } : {}),
          ...(target.headerKeys ? { headerKeys: target.headerKeys } : {}),
        },
      };
      saveStashedMcp(home, [...stashedList.filter((item) => item.id !== entry.id), entry]);
      try {
        options.beforeWrite?.(place);
        atomicWrite(place, edited.afterText);
      } catch (err) {
        saveStashedMcp(home, stashedList);
        throw err;
      }
      const reload = harnessReloadLine("opencode");
      if (reload) effects.push(reload);
    } else {
      const afterText = restoreMcpInText(beforeText, existingStash, target.name, "json-opencode");
      options.beforeWrite?.(place);
      atomicWrite(place, afterText);
      if (existingStash) {
        saveStashedMcp(home, stashedList.filter((item) => item.id !== existingStash.id));
      }
      const reload = harnessReloadLine("opencode");
      if (reload) effects.push(reload);
    }
  } else {
    // json-mcp-servers: reversible surgical stash keeping ONLY the removed entry delta.
    if (!enabled) {
      if (!fs.existsSync(place)) {
        throw new PackdeckError(`${place} no longer exists; rescan MCP servers and try again`);
      }
      const beforeText = fs.readFileSync(place, "utf8");
      const edited = removeJsonPropertyWithDelta(beforeText, ["mcpServers"], target.name);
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
        entryValue: edited.entryValue,
        beforeFileSha256: sha256Text(beforeText),
        afterFileSha256: sha256Text(edited.afterText),
        stashedAt: new Date().toISOString(),
        serverSnapshot: {
          name: target.name,
          transport: target.transport,
          ...(target.command !== undefined ? { command: target.command } : {}),
          ...(target.args !== undefined ? { args: target.args } : {}),
          ...(target.url !== undefined ? { url: target.url } : {}),
          host: target.host ?? null,
          ...(target.envKeys ? { envKeys: target.envKeys } : {}),
          ...(target.headerKeys ? { headerKeys: target.headerKeys } : {}),
        },
      };
      saveStashedMcp(home, [...stashedList.filter((item) => item.id !== entry.id), entry]);
      try {
        options.beforeWrite?.(place);
        atomicWrite(place, edited.afterText);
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
      if (!fs.existsSync(place)) {
        throw new PackdeckError(`${place} no longer exists; cannot restore ${target.name}`);
      }
      const currentText = fs.readFileSync(place, "utf8");
      const afterText = restoreMcpEntryInJson(currentText, existingStash);
      options.beforeWrite?.(place);
      atomicWrite(place, afterText);
      saveStashedMcp(home, stashedList.filter((item) => item.id !== existingStash.id));
      const reload = harnessReloadLine(existingStash.harness);
      if (reload) effects.push(reload);
    }
  }

  const updated = scanMcpServers(options.homes, home).find((item) => item.id === id) ?? target;
  return { mcp: updated, changed: true, effects: [...new Set(effects)] };
}

function restoreMcpInText(
  currentText: string,
  stash: StashedMcpEntry | undefined,
  serverName: string,
  kind: "toml" | "json-opencode",
): string {
  if (stash?.delta && sha256Text(currentText) === stash.afterFileSha256) {
    const exact = applyReverseDelta(currentText, stash.delta);
    if (exact !== null && sha256Text(exact) === stash.beforeFileSha256) {
      return exact;
    }
  }
  if (kind === "toml") {
    const header = `[mcp_servers.${formatTomlKey(serverName)}]`;
    if (stash?.previousEnabled && !stash.previousEnabled.existed) {
      const currentVal = assignmentValue(currentText, header, "enabled");
      if (currentVal !== "false") {
        throw new PackdeckError(`MCP server "${serverName}" enabled flag was edited by hand; leaving it untouched`);
      }
      return removeAssignment(currentText, header, "enabled");
    }
    if (stash?.previousEnabled?.value === false) {
      return upsertTable(currentText, header, { enabled: "false" });
    }
    return upsertTable(currentText, header, { enabled: "true" });
  }
  if (stash?.previousEnabled && !stash.previousEnabled.existed) {
    return setJsonKey(currentText, ["mcp", serverName], "enabled", undefined);
  }
  return setJsonKey(currentText, ["mcp", serverName], "enabled", stash?.previousEnabled?.value ?? true);
}

function restoreMcpEntryInJson(currentText: string, stash: StashedMcpEntry): string {
  if (stash.delta && sha256Text(currentText) === stash.afterFileSha256) {
    const exact = applyReverseDelta(currentText, stash.delta);
    if (exact !== null && sha256Text(exact) === stash.beforeFileSha256) {
      JSON.parse(exact);
      return exact;
    }
  }
  // File changed outside Packdeck: only re-insert if the key is still absent, never overwrite a hand-edited entry!
  const object = findObjectSpan(currentText, stash.containerPath);
  if (!object) {
    throw new PackdeckError(`cannot restore ${stash.serverKey}: ${stash.containerPath.join(".")} no longer exists in ${stash.sourceFile}`);
  }
  const existing = findPropertyInObject(currentText, object, stash.serverKey);
  if (existing) {
    throw new PackdeckError(`cannot restore ${stash.serverKey}: an entry with that name was added by hand in ${stash.sourceFile}`);
  }
  return setJsonKey(currentText, stash.containerPath, stash.serverKey, stash.entryValue);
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
  // LIFO order lets sequential edits on the same file hit the exact byte-for-byte restore path.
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
      const currentText = fs.readFileSync(place, "utf8");
      const nextText =
        entry.action === "set-enabled"
          ? restoreMcpInText(currentText, entry, entry.serverKey, entry.format === "toml" ? "toml" : "json-opencode")
          : restoreMcpEntryInJson(currentText, entry);
      beforeWrite?.(place);
      atomicWrite(place, nextText);
      const remaining = loadStashedMcp(home).filter((item) => item.id !== entry.id);
      saveStashedMcp(home, remaining);
      restored.push(entry);
      const reload = harnessReloadLine(entry.harness);
      if (reload) effects.push(reload);
    } catch (error) {
      notices.push(
        `Packdeck could not restore MCP server ${entry.serverKey} in ${entry.sourceFile}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  return { restored, notices, effects: [...new Set(effects)] };
}

// Returns a redacted config preview for inspection; never executes/probes the server or leaks secret env/headers.
export function readMcpServerSource(homes: Homes, home: string, id: string): McpSourceRead {
  const mcp = scanMcpServers(homes, home).find((item) => item.id === id);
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
