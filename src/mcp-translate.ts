import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { ApplyOptions } from "./apply.ts";
import { programKind, setsStartupEnv } from "./checks.ts";
import { couldNotOpen, emptiedAgentFolders, insideClosed, outermostClosed, refuseLeftOut } from "./closed-folders.ts";
import { HARNESSES, reloadLine } from "./harness-registry.ts";
import { geminiCliFound, isFolder } from "./harnesses.ts";
import { assertUnambiguousMcpJson, insertMcpJson, loadStashedMcp, mcpArgsHideValues, mcpReaders, redactMcpUrl, removeMcpJson, resolveSafeMcpFile } from "./mcp.ts";
import { insideRoot, readPlain, resolveHarnessHomes, sameEntry } from "./paths.ts";
import { checkWriteRoute, replacePluginPath, withPluginWrites } from "./plugin-writes.ts";
import { reviewInstalledServerLaunch } from "./plugin-parts.ts";
import { whileLinksSettle } from "./settings-staging.ts";
import { cliCodeOf, packageRunnersAllowed, PackdeckError } from "./store.ts";
import { formatTomlKey, tomlMcpNameTaken, tomlMcpServerDefinition, tomlStatements } from "./toml-edit.ts";
import { atomicWrite, atomicWriteSettings } from "./transaction.ts";
import type { RestoreRun } from "./restore-plan.ts";

const JOURNAL = "translated-mcp.json";
const SETTINGS_LIMIT = 2 * 1024 * 1024;
const MCP_SPEC_LIMIT = 32 * 1024;
const JOURNAL_LIMIT = 8 * 1024 * 1024;
export const SERVER_NAME = /^[a-zA-Z_][a-zA-Z0-9_-]{0,63}$/;
export const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const UNSAFE_TEXT = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}${}`]|%[A-Za-z_]\w*%/u;
const SECRET_ARG = /(?:^(?:bearer\s|--?headers?(?:=|$))|\b(?:gh[pousr]_|github_pat_|sk-[a-z0-9_-]{12}|xox[baprs]-|AKIA[A-Z0-9]{16}))/i;
const SHA256 = /^[0-9a-f]{64}$/;
type Options = ApplyOptions & { home: string };

const digest = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
const plainWord = (value: unknown): value is string => typeof value === "string" && !UNSAFE_TEXT.test(value) && Buffer.from(value).toString() === value;

type Server = { name: string } & (
  | { transport: "stdio"; command: string; args: string[]; envVars: string[] }
  | { transport: "http"; url: string; bearerTokenEnvVar?: string }
);

function serverSpec(bytes: Buffer): Server {
  if (bytes.length > MCP_SPEC_LIMIT) throw new PackdeckError("the MCP spec exceeds 32 KiB", "INVALID_USAGE");
  let data: unknown;
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    data = JSON.parse(text);
    assertUnambiguousMcpJson(text);
  } catch { throw new PackdeckError("the MCP spec must be a UTF-8 JSON object without duplicate fields", "INVALID_USAGE"); }
  if (!isRecord(data) || typeof data.name !== "string" || !SERVER_NAME.test(data.name) || Object.hasOwn(Object.prototype, data.name)) {
    throw new PackdeckError("the MCP spec needs a valid server name: a letter or underscore, then letters, digits, underscores or hyphens", "INVALID_USAGE");
  }
  const local = data.transport === "stdio";
  if (!local && data.transport !== "http") throw new PackdeckError("the MCP transport must be stdio or http (Streamable HTTP)", "INVALID_USAGE");
  const fields = local ? ["name", "transport", "command", "args", "envVars"] : ["name", "transport", "url", "bearerTokenEnvVar"];
  if (Object.keys(data).some((key) => !fields.includes(key))) {
    throw new PackdeckError("the MCP spec contains an unsupported field; supply environment variable names, never env or header values", "REFUSED");
  }
  if (data.transport === "stdio") {
    const args = data.args === undefined ? [] : data.args;
    const envVars = data.envVars === undefined ? [] : data.envVars;
    if (!plainWord(data.command) || !data.command.trim() || /^[~-]/.test(data.command)) throw new PackdeckError("stdio needs one installed program, without interpolation", "REFUSED");
    if (!Array.isArray(args) || args.length > 96 || !args.every(plainWord) || args.some((arg) => SECRET_ARG.test(arg)) || mcpArgsHideValues(args)) {
      throw new PackdeckError("stdio arguments must be plain text without substitutions or credential arguments; use envVars for names", "REFUSED");
    }
    if (!Array.isArray(envVars) || envVars.length > 64 || !envVars.every((key) => typeof key === "string" && ENV_NAME.test(key)) ||
      new Set(envVars.map((key) => key.toUpperCase())).size !== envVars.length || setsStartupEnv(Object.fromEntries(envVars.map((key) => [key, ""])))) {
      throw new PackdeckError("envVars must list unique environment variable names that do not change program startup", "REFUSED");
    }
    return { name: data.name, transport: "stdio", command: data.command, args, envVars };
  }
  const token = data.bearerTokenEnvVar;
  if (token !== undefined && (typeof token !== "string" || !ENV_NAME.test(token))) throw new PackdeckError("bearerTokenEnvVar must name an environment variable, not give a token", "REFUSED");
  try {
    if (!plainWord(data.url) || data.url.includes("\\") || data.url !== data.url.trim() || /\s/.test(data.url)) throw new Error();
    const url = new URL(data.url);
    const loopback = ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname);
    if (!(url.protocol === "https:" || (url.protocol === "http:" && loopback && !token)) || url.username || url.password || url.hash ||
      SECRET_ARG.test(url.pathname) || redactMcpUrl(data.url).url !== url.toString()) throw new Error();
    return { name: data.name, transport: "http", url: data.url, ...(token ? { bearerTokenEnvVar: token } : {}) };
  } catch {
    throw new PackdeckError("http needs an HTTPS URL without embedded credentials, secret parameters or fragments (HTTP is allowed only for unauthenticated loopback)", "REFUSED");
  }
}

export const TRANSLATION_HARNESSES = ["claude", "codex", "grok", "antigravity", "opencode", "gemini-cli"] as const;

type Target = { key: string; harness: string; file: string; folder: string; format: "toml" | "json" | "jsonc"; container: "mcpServers" | "mcp"; alternate?: string };

function targets(homes: ApplyOptions["homes"]): Target[] {
  const h = resolveHarnessHomes(homes);
  return [
    { key: "claude", harness: "claude", folder: h.claude, file: path.join(h.userHome, ".claude.json"), format: "json", container: "mcpServers", alternate: path.join(h.claude, "settings.json") },
    { key: "codex", harness: "codex", folder: h.codex, file: path.join(h.codex, "config.toml"), format: "toml", container: "mcpServers" },
    { key: "grok", harness: "grok", folder: h.grok, file: path.join(h.grok, "config.toml"), format: "toml", container: "mcpServers" },
    { key: "antigravity", harness: "antigravity", folder: h.gemini, file: path.join(h.gemini, "mcp_config.json"), format: "json", container: "mcpServers" },
    { key: "opencode-jsonc", harness: "opencode", folder: h.opencode, file: path.join(h.opencode, "opencode.jsonc"), format: "jsonc", container: "mcp", alternate: path.join(h.opencode, "opencode.json") },
    { key: "opencode-json", harness: "opencode", folder: h.opencode, file: path.join(h.opencode, "opencode.json"), format: "jsonc", container: "mcp" },
    { key: "gemini-cli", harness: "gemini-cli", folder: h.geminiCli, file: path.join(h.geminiCli, "settings.json"), format: "json", container: "mcpServers" },
  ];
}

// lstatSync, so a link where a settings file belongs is found and then refused by the read; a path under a file is not
// there, though lstatSync throws ENOTDIR for it even with throwIfNoEntry false.
function exists(file: string): boolean {
  try { return fs.lstatSync(file, { throwIfNoEntry: false }) !== undefined; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOTDIR") return false;
    throw error;
  }
}

function detected(target: Target, homes: ApplyOptions["homes"]): boolean {
  if (target.harness === "claude") return exists(target.file) || isFolder(target.folder);
  return target.harness === "gemini-cli" ? geminiCliFound(homes) : isFolder(target.folder);
}

function envReference(key: string): string {
  return "${" + key + "}";
}

function assignmentValue(value: unknown): string {
  if (isRecord(value)) return `{ ${Object.entries(value).map(([key, item]) => `${formatTomlKey(key)} = ${JSON.stringify(item)}`).join(", ")} }`;
  return JSON.stringify(value);
}

function nativeEntry(target: Target, spec: Server, program: string | null): Record<string, unknown> | null {
  const h = target.harness;
  if (spec.transport === "stdio") {
    if (spec.envVars.length && h === "antigravity") return null;
    const env = Object.fromEntries(spec.envVars.map((key) => [key, h === "opencode" ? `{env:${key}}` : envReference(key)]));
    const vars = spec.envVars.length > 0;
    if (h === "opencode") return { type: "local", command: [program, ...spec.args], ...(vars ? { environment: env } : {}) };
    return { ...(h === "claude" ? { type: "stdio" } : {}), command: program, args: spec.args,
      ...(vars ? (h === "codex" ? { env_vars: spec.envVars } : { env }) : {}) };
  }
  const token = spec.bearerTokenEnvVar;
  const url = spec.url;
  const headers = token ? { Authorization: `Bearer ${h === "opencode" ? `{env:${token}}` : envReference(token)}` } : undefined;
  if (h === "antigravity") return token ? null : { serverUrl: url };
  if (h === "codex" || h === "grok") return { url, ...(token ? { bearer_token_env_var: token } : {}) };
  if (h === "opencode") return { type: "remote", url, ...(headers ? { headers } : {}) };
  if (h === "gemini-cli") return { httpUrl: url, ...(headers ? { headers } : {}) };
  return { type: "http", url, ...(headers ? { headers } : {}) };
}

type Snapshot = { file: string; parent: fs.BigIntStats; stat?: fs.BigIntStats; text: string | null; sha256: string | null };

function read(file: string, limit: number): Snapshot {
  checkWriteRoute(file);
  const folder = path.dirname(file);
  const parent = fs.lstatSync(folder, { bigint: true });
  const stat = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
  if (!parent.isDirectory() || parent.ino === 0n) throw new PackdeckError("the settings folder cannot be identified safely");
  if (!stat) return { file, parent, text: null, sha256: null };
  if (!stat.isFile() || stat.nlink !== 1n || stat.ino === 0n || stat.size > limit) throw new PackdeckError("not a plain unlinked file within the size limit", "REFUSED");
  return whileLinksSettle([file], [stat], ([seen]) => ({ file, parent, stat: seen, ...readText(file, seen!) }));
}

export function readPlainFile(file: string, limit: number): string | null {
  const folder = path.dirname(file);
  const parent = fs.lstatSync(folder, { bigint: true, throwIfNoEntry: false });
  if (!parent) return null;
  if (!parent.isDirectory() || parent.ino === 0n) throw new PackdeckError("the settings folder cannot be identified safely");
  const stat = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
  if (!stat) return null;
  if (!stat.isFile() || stat.nlink !== 1n || stat.ino === 0n || stat.size > limit) throw new PackdeckError("not a plain unlinked file within the size limit");
  return readText(file, stat).text;
}

function readText(file: string, stat: fs.BigIntStats): { text: string; sha256: string } {
  const bytes = readPlain(file, path.dirname(file), stat, (fd) => {
    const buffer = Buffer.alloc(Number(stat.size) + 1);
    let used = 0;
    for (let count; used < buffer.length && (count = fs.readSync(fd, buffer, used, buffer.length - used, null)) > 0;) used += count;
    if (BigInt(used) !== stat.size) throw new PackdeckError("the file length changed during the read", "CONFLICT");
    return buffer.subarray(0, used);
  });
  const text = bytes.toString("utf8");
  if (!Buffer.from(text).equals(bytes)) throw new PackdeckError("not valid UTF-8");
  return { text, sha256: digest(bytes) };
}

// The spec is only read, so any folder may hold it, and that folder is read where it resolves; the spec itself must not
// be a link, so the bytes the preview's SHA-256 binds are the bytes of the file named.
export function readMcpSpec(file: string): Buffer {
  const named = path.resolve(file);
  const parent = path.dirname(named);
  const given = fs.statSync(parent, { throwIfNoEntry: false })?.isDirectory() ? path.join(fs.realpathSync.native(parent), path.basename(named)) : null;
  const stat = given === null ? undefined : fs.lstatSync(given, { bigint: true, throwIfNoEntry: false });
  if (given === null || !stat) throw new PackdeckError("the MCP spec file does not exist", "NOT_FOUND");
  if (!stat.isFile() || stat.size > BigInt(MCP_SPEC_LIMIT)) throw new PackdeckError("the MCP spec must be a plain file, not a link, of at most 32 KiB", "REFUSED");
  return Buffer.from(readText(given, stat).text);
}

function expected(before: Snapshot): [string, string] {
  return [before.file, before.sha256 === null ? "-" : `f:${before.sha256}`];
}

function confirm(before: Snapshot, limit: number): void {
  whileLinksSettle([before.file], [before.stat], ([seen]) => {
    const now = read(before.file, limit);
    if (now.parent.dev !== before.parent.dev || now.parent.ino !== before.parent.ino || now.sha256 !== before.sha256 ||
      (seen && !sameEntry(seen, now.stat ?? null))) {
      throw new PackdeckError(`${before.file} changed while Packdeck prepared the write; preview it again`, "CONFLICT");
    }
  });
}

function safeTarget(target: string, options: Options): string {
  const given = path.resolve(target);
  checkWriteRoute(given);
  const place = resolveSafeMcpFile(given, options.homes, options.allowRoots);
  if (insideRoot(place, [options.home]) || insideRoot(place, [fs.realpathSync.native(options.home)])) throw new PackdeckError("an MCP destination cannot be inside the Packdeck library", "REFUSED");
  if (place !== given && (process.platform !== "win32" || place.toLowerCase() !== given.toLowerCase())) throw new PackdeckError("the MCP destination resolves to another path", "REFUSED");
  return place;
}

type Added = { at: number; added: string; createdContainer: boolean };
function insertion(target: Target, spec: Server, native: Record<string, unknown>, text: string): Added | null {
  if (target.format !== "toml") {
    if (target.format === "json") {
      try { JSON.parse(text); } catch { throw new PackdeckError("settings are not valid JSON"); }
    }
    const edit = insertMcpJson(text, target.container, spec.name, native);
    return edit ? { at: edit.at, added: edit.added, createdContainer: edit.scope.length === 0 } : null;
  }
  if (tomlMcpNameTaken(text, spec.name)) return null;
  const eol = text.match(/\r?\n/)?.[0] ?? "\n";
  const header = `[mcp_servers.${formatTomlKey(spec.name)}]`;
  const prefix = text.length === 0 ? "" : (text.endsWith("\n") ? eol : eol + eol);
  const added = prefix + [header, ...Object.entries(native).map(([key, value]) => `${key} = ${assignmentValue(value)}`), ""].join(eol);
  const parsed = tomlMcpServerDefinition(text + added, spec.name);
  if (!parsed || parsed.ambiguous || parsed.mainBlock.start !== text.length + prefix.length) throw new PackdeckError("could not append a standalone MCP table to these TOML settings");
  return { at: text.length, added, createdContainer: false };
}

const withAdded = (text: string, edit: Added) => text.slice(0, edit.at) + edit.added + text.slice(edit.at);
const withoutAdded = (text: string, at: number, size: number) => text.slice(0, at) + text.slice(at + size);

type Owned = Added & { target: string; file: string; name: string; before: string | null; after: string; approval: string };
function loadJournal(home: string) {
  const snapshot = read(path.join(fs.realpathSync.native(home), JOURNAL), JOURNAL_LIMIT);
  if (snapshot.text === null) return { snapshot, entries: [] as Owned[] };
  const invalid = () => new PackdeckError("the translated MCP ownership journal is unreadable; leaving settings untouched");
  let data: unknown;
  try { data = JSON.parse(snapshot.text); } catch { throw invalid(); }
  if (!isRecord(data) || data.version !== 1 || !Array.isArray(data.entries)) throw invalid();
  const seen = new Set<string>();
  for (const item of data.entries) {
    if (!isRecord(item) || typeof item.target !== "string" || typeof item.file !== "string" || !path.isAbsolute(item.file) ||
      typeof item.name !== "string" || !SERVER_NAME.test(item.name) || typeof item.at !== "number" || !Number.isSafeInteger(item.at) || item.at < 0 ||
      typeof item.createdContainer !== "boolean" || typeof item.added !== "string" || !item.added || typeof item.after !== "string" || !SHA256.test(item.after) ||
      typeof item.approval !== "string" || !SHA256.test(item.approval) || (item.before !== null && (typeof item.before !== "string" || !SHA256.test(item.before)))) throw invalid();
    const key = JSON.stringify([item.file, item.name]);
    if (seen.has(key)) throw invalid();
    seen.add(key);
  }
  return { snapshot, entries: data.entries as Owned[] };
}

function saveJournal(snapshot: Snapshot, entries: Owned[]): void {
  const value = JSON.stringify({ version: 1, entries }) + "\n";
  if (Buffer.byteLength(value) > JOURNAL_LIMIT) throw new PackdeckError("the translated MCP journal would exceed its size limit", "REFUSED");
  atomicWrite(snapshot.file, value, () => confirm(snapshot, JOURNAL_LIMIT), () => checkWriteRoute(snapshot.file), 0o600);
}

function programDigest(program: string): string {
  const fd = fs.openSync(program, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
  try {
    const stat = fs.fstatSync(fd, { bigint: true });
    if (!stat.isFile() || stat.size > 256n * 1024n * 1024n) throw new PackdeckError("cannot check the installed MCP program bytes");
    const hash = createHash("sha256");
    const chunk = Buffer.alloc(64 * 1024);
    const first = fs.readSync(fd, chunk, 0, chunk.length, null);
    const kind = programKind(chunk.subarray(0, first));
    if (!kind) throw new PackdeckError("the standalone translator only starts a native executable; import script-based servers as a pack", "REFUSED");
    hash.update(chunk.subarray(0, first));
    for (let count; (count = fs.readSync(fd, chunk, 0, chunk.length, null)) > 0;) hash.update(chunk.subarray(0, count));
    if (!sameEntry(stat, fs.lstatSync(program, { bigint: true, throwIfNoEntry: false }) ?? null)) throw new PackdeckError("the installed MCP program changed during review; preview it again", "CONFLICT");
    return hash.digest("hex");
  } finally { fs.closeSync(fd); }
}

export type ReviewedProgram = { path: string; file: string; sha256: string };

export function reviewTranslationProgram(bytes: Buffer, options: Options): ReviewedProgram | null {
  const spec = serverSpec(bytes);
  if (spec.transport !== "stdio") return null;
  const launch = reviewInstalledServerLaunch([spec.command, ...spec.args], Object.fromEntries(spec.envVars.map((key) => [key, ""])), packageRunnersAllowed(options.home));
  if (!plainWord(launch.path) || !plainWord(launch.file)) throw new PackdeckError("the installed program path is not portable without interpolation");
  return { ...launch, sha256: programDigest(launch.file) };
}

function plan(bytes: Buffer, options: Options, onlyHarnesses?: readonly string[], preReviewedProgram?: ReviewedProgram | null) {
  const spec = serverSpec(bytes);
  const journal = loadJournal(options.home);
  const stashed = loadStashedMcp(options.home);
  let program: ReviewedProgram | null = null;
  if (spec.transport === "stdio") {
    if (preReviewedProgram !== undefined) {
      program = preReviewedProgram;
    } else {
      const launch = reviewInstalledServerLaunch([spec.command, ...spec.args], Object.fromEntries(spec.envVars.map((key) => [key, ""])), packageRunnersAllowed(options.home));
      if (!plainWord(launch.path) || !plainWord(launch.file)) throw new PackdeckError("the installed program path is not portable without interpolation", "REFUSED");
      program = { ...launch, sha256: programDigest(launch.file) };
    }
  }
  const changes: Array<{ target: Target; before: Snapshot; edit: Added; next: string }> = [];
  const skipped: Array<{ harness: string; reason: string }> = [];
  const found = targets(options.homes);
  const paths = new Set<string>();
  // A settings file made in one of these would hide that it is emptied from the next switch.
  const emptied = emptiedAgentFolders(options.home, options.homes);
  for (const target of found) {
    const { harness } = target;
    if (onlyHarnesses && !onlyHarnesses.includes(harness)) continue;
    const unavailable = outermostClosed(target.folder) ?? outermostClosed(path.dirname(target.file)) ?? emptied.find((folder) => insideClosed([folder], target.folder));
    if (target.key === "opencode-jsonc" && (unavailable || !exists(target.file))) continue;
    if (target.key === "opencode-json" && !unavailable && exists(found.find((item) => item.key === "opencode-jsonc")!.file)) continue;
    let reason = unavailable ? couldNotOpen(unavailable) : !detected(target, options.homes) ? "not detected" : options.homes.inactiveAgents?.includes(harness) ? "paused in Packdeck" : null;
    const entry = nativeEntry(target, spec, program?.path ?? null);
    if (!entry) reason ??= "no documented environment reference for this entry";
    if (stashed.some((item) => item.serverKey === spec.name && (item.harnesses ?? [item.harness]).includes(harness))) reason ??= "a same-name server is stashed";
    if (reason || !entry) { skipped.push({ harness, reason: reason! }); continue; }
    try {
      const file = safeTarget(target.file, options);
      const pathKey = process.platform === "linux" ? file : file.toLowerCase();
      if (paths.has(pathKey)) throw new PackdeckError("two harnesses use the same destination", "REFUSED");
      paths.add(pathKey);
      if (journal.entries.some((item) => item.file === file && item.name === spec.name)) {
        skipped.push({ harness, reason: "the journal already owns this name" });
        continue;
      }
      if (target.alternate && exists(target.alternate)) {
        const other = read(safeTarget(target.alternate, options), SETTINGS_LIMIT);
        if (other.text !== null && !insertion(target, spec, entry, other.text)) {
          skipped.push({ harness, reason: "a same-name server is already configured in another settings file" });
          continue;
        }
      }
      const before = read(file, SETTINGS_LIMIT);
      const text = before.text ?? (target.format === "toml" ? "" : "{}\n");
      const edit = insertion(target, spec, entry, text);
      if (!edit) { skipped.push({ harness, reason: "a same-name server is already configured or the container is defined inline" }); continue; }
      const next = withAdded(text, edit);
      if (Buffer.byteLength(next) > SETTINGS_LIMIT) throw new PackdeckError("the translated settings would exceed 2 MiB", "REFUSED");
      changes.push({ target, before, edit, next });
    } catch (error) {
      throw new PackdeckError(`${harness}: ${error instanceof Error ? error.message : String(error)}`, { cause: error, code: cliCodeOf(error) });
    }
  }
  const specSha256 = digest(bytes);
  const writes = changes.map(({ target, before, edit, next }) => ({ harness: target.harness, file: before.file,
    beforeSha256: before.sha256, afterSha256: digest(next), added: edit.added, createsFile: before.text === null }));
  const shown = { name: spec.name, specSha256, program, writes, skipped };
  return { journal, changes, preview: { ...shown, sha256: digest(JSON.stringify(shown)) } };
}

export function previewMcpTranslation(bytes: Buffer, options: Options, onlyHarnesses?: readonly string[], reviewedProgram?: ReviewedProgram | null) {
  return plan(bytes, options, onlyHarnesses, reviewedProgram).preview;
}

function publish(before: Snapshot, next: string | null, options: Options): void {
  const check = () => { safeTarget(before.file, options); confirm(before, SETTINGS_LIMIT); };
  options.beforeWrite?.(before.file);
  check();
  if (next === null) replacePluginPath(before.file, undefined, { expected: `f:${before.sha256}`, confirm: check });
  else atomicWriteSettings(before.file, next, { confirm: check, checkFolder: () => checkWriteRoute(before.file), createMode: process.platform === "win32" ? undefined : 0o600 });
}

export function applyMcpTranslation(bytes: Buffer, approved: string, options: Options, onlyHarnesses?: readonly string[], reviewedProgram?: ReviewedProgram | null) {
  if (!SHA256.test(approved)) throw new PackdeckError("MCP translation needs approval for the preview SHA-256", "REFUSED");
  const { journal, changes, preview } = plan(bytes, options, onlyHarnesses, reviewedProgram);
  if (preview.sha256 !== approved) throw new PackdeckError("the MCP translation changed; preview it again before applying", "CONFLICT");
  if (changes.length === 0) throw new PackdeckError("there are no writable destinations in this MCP preview", "REFUSED");
  return withPluginWrites(options.home, () => {
    const owned = changes.map(({ target, before, edit }, index) => ({ ...edit, target: target.key, file: before.file,
      name: preview.name, before: before.sha256, after: preview.writes[index].afterSha256, approval: approved }));
    saveJournal(journal.snapshot, [...journal.entries, ...owned]);
    if (preview.program && (fs.realpathSync.native(preview.program.path) !== preview.program.file || programDigest(preview.program.file) !== preview.program.sha256)) throw new PackdeckError("the installed MCP program changed; preview it again", "CONFLICT");
    for (const { before, next } of changes) publish(before, next, options);
    return preview;
  }, [expected(journal.snapshot), ...changes.map(({ before }) => expected(before))]);
}

function restoredText(text: string, item: Owned, target: Target, sha256: string): string | null {
  if (sha256 === item.after && text.slice(item.at, item.at + item.added.length) === item.added) {
    if (item.before === null) return null;
    const next = withoutAdded(text, item.at, item.added.length);
    if (digest(next) === item.before) return next;
  }
  if (target.format !== "toml") {
    if (target.format === "json") JSON.parse(text);
    const next = removeMcpJson(text, target.container, item.name, item.added, item.createdContainer);
    if (target.format === "json") JSON.parse(next);
    return next;
  }
  const body = item.added.replace(/^[\r\n]+/, "");
  const table = tomlMcpServerDefinition(text, item.name);
  const conflict = () => new PackdeckError("the translated TOML server no longer matches the exact entry Packdeck wrote", "CONFLICT");
  if (!table || table.ambiguous || !text.startsWith(body, table.mainBlock.start)) throw conflict();
  const tail = text.slice(table.mainBlock.start + body.length, table.mainBlock.end);
  if (JSON.parse(table.fullCanonical).subs.length > 0 || !tomlStatements(tail).next().done) throw conflict();
  // Packdeck starts its entry with a blank line, and first ends a last line that had no ending. An undo above can have
  // taken the blank line already, so a lone line ending right after text is that text's own. A later table may rely on
  // the one Packdeck added after a formerly unterminated last line.
  const prefix = item.added.length - body.length;
  const start = table.mainBlock.start - prefix;
  if (start >= 0 && text.startsWith(item.added, start)) {
    const right = start + item.added.length;
    const endsLine = /\n\r?\n/.test(item.added.slice(0, prefix));
    if (start === 0 || text[start - 1] === "\n" || (endsLine && (right === text.length || text[right] === "\n" || text.startsWith("\r\n", right)))) {
      return withoutAdded(text, start, item.added.length);
    }
  }
  return withoutAdded(text, table.mainBlock.start, body.length);
}

const onlyReader = (readers: Set<string>, agent: string) => readers.size === 1 && readers.has(agent);

export function translatedAgents(home: string, homes: ApplyOptions["homes"], readers?: ReturnType<typeof mcpReaders>) {
  const known = targets(homes);
  return loadJournal(home).entries.map((item) => {
    const agent = known.find((entry) => entry.key === item.target)?.harness;
    return agent && (!readers || onlyReader(readers(item.file), agent)) ? agent : undefined;
  });
}

export function restoreMcpTranslations(options: Options, run?: RestoreRun): { notices: string[]; effects: string[] } {
  const scopedAgent = run?.scope.kind === "agent" ? run.scope.agent : null;
  const notices: string[] = [];
  const effects = new Set<string>();
  const known = targets(options.homes);
  const initial = loadJournal(options.home);
  const readers = scopedAgent && initial.entries.length ? mcpReaders(options.homes) : null;
  for (const item of initial.entries.toReversed()) {
    const target = known.find((entry) => entry.key === item.target);
    if (scopedAgent !== null && target?.harness !== scopedAgent) continue;
    const name = `tool server ${item.name}`;
    try {
      // An agent whose folder is left out reads as absent, so its settings location would seem to have changed.
      refuseLeftOut(item.file);
      if (!target || safeTarget(target.file, options) !== item.file) throw new PackdeckError("the destination no longer matches the configured settings location", "CONFLICT");
      if (readers && !onlyReader(readers(item.file), target.harness)) throw new PackdeckError("the settings file does not belong to just this agent", "REFUSED");
      const before = read(item.file, SETTINGS_LIMIT);
      const held = run?.held(item.file);
      const text = run && !run.exists(item.file) ? null : (held ?? before.text);
      if (text === null) throw new PackdeckError("the settings file no longer exists", "CONFLICT");
      const next = restoredText(text, item, target, held === undefined ? before.sha256! : digest(text));
      if (run?.dry) run.leftOut(item.file, next);
      else {
        const current = loadJournal(options.home);
        withPluginWrites(options.home, () => {
          publish(before, next, options);
          saveJournal(current.snapshot, current.entries.filter((entry) => !(entry.file === item.file && entry.name === item.name)));
        }, [expected(before), expected(current.snapshot)]);
      }
      if (next === null) run?.note("removed", "the whole file, which Packdeck created", item.file);
      run?.note("part", name, item.file);
      run?.dropRecord(item.file);
      const spec = HARNESSES.find((entry) => entry.id === target.harness);
      if (spec) effects.add(reloadLine(spec));
    } catch (error) {
      notices.push(`Packdeck kept the ownership record for translated MCP server ${item.name} in ${item.file}: ${error instanceof Error ? error.message : String(error)}`);
      run?.note("kept", name, item.file, (error as Error).message);
    }
  }
  return { notices, effects: [...effects] };
}
