import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { yamlNotes, toolNotes } from "./compatibility-notes.ts";
import { readFrontMatter, frontMatterText, SKILL_MD_BYTES } from "./front-matter.ts";
import { AGENT_ROOTS } from "./dedupe.ts";
import { HARNESSES, harnessReports } from "./harnesses.ts";
import { readRawInstalledMcpEntries, type RawMcpEntry } from "./mcp.ts";
import { installedCommandRoots, resolveHarnessHomes } from "./paths.ts";
import { resolveLinks } from "./resolve-links.ts";
import type { HarnessId, Homes, McpDriftRecord, SkillDriftRecord, SkillRoot, SnapshotDrift } from "./types.ts";

export type DoctorKind = "secret" | "broken-link" | "drift" | "overlap" | "yaml" | "tool-name" | "unreadable" | "limit";
export type DoctorSeverity = "error" | "warning" | "info";

export interface DoctorFinding {
  kind: DoctorKind;
  severity: DoctorSeverity;
  // Never holds a configuration value: only names, paths and scores.
  message: string;
  harnesses?: string[];
  file?: string;
  line?: number;
  server?: string;
  // The project folder whose own settings in ~/.claude.json hold the server.
  project?: string;
  field?: string;
  skills?: string[];
  similarity?: number;
}

export interface DoctorReport {
  readOnly: true;
  findings: DoctorFinding[];
  scanned: { mcpServers: number; skills: number; linkFolders: number };
  summary: { error: number; warning: number; info: number };
}

export const DEFAULT_OVERLAP_THRESHOLD = 0.6;
// Overlap compares every pair; past this many skills the check is skipped and says so.
const MAX_OVERLAP_SKILLS = 1500;
// Drift compares whole SKILL.md files; a larger one is named as not checked.
const MAX_SKILL_FILE_BYTES = 8 * 1024 * 1024;

// A value that only points at another place: ${VAR}, $VAR, {env:VAR}, %VAR%, or a COPILOT_MCP_ secret name as
// GitHub Copilot's settings name their secrets, with an optional scheme word before it.
const REFERENCE_PART = /\$\{[^}]*\}|\$[A-Za-z_][A-Za-z0-9_]*|\{env:[^}]*\}|\{\{[^}]*\}\}|%[A-Za-z_][A-Za-z0-9_]*%|\bCOPILOT_MCP_[A-Za-z0-9_]+/g;
const SCHEME_WORDS = /^(?:bearer|basic|token)\s+/i;
const SENSITIVE_NAME = /(?:api[-_]?key|access[-_]?key|token|secret|passw(?:or)?d|passphrase|credential|private[-_]?key|session[-_]?key|cookie|authorization|(?:^|[-_])(?:auth|key|pat|pwd)(?:[-_]|$))/i;
const SENSITIVE_CAMEL = /[a-z](?:Key|Auth|Pat)$/;
// Names that hold where or how much, not the credential itself: TOKEN_URL, AUTH_TYPE, MAX_OUTPUT_TOKENS, keyFile.
const NOT_A_SECRET_NAME = /[-_](?:file|path|dir|url|uri|host|port|name|id|region|endpoint|var|env|type|header|count|limit|tokens|ttl|timeout|mode|method|scheme|provider|scopes?|strategy|enabled|required|version)$/i;
const NOT_A_SECRET_CAMEL = /[a-z](?:File|Path|Dir|Url|Uri|Host|Port|Name|Id|Region|Endpoint|EnvVar|Var|Type|Header|Count|Limit|Tokens|Timeout|Mode|Method|Scheme|Provider|Scopes?|Strategy|Enabled|Required|Version)$/;
// Containers whose values name environment variables rather than hold credentials (Codex env_http_headers, env_vars).
const REFERENCE_CONTAINERS = /^(?:env_http_headers|env_vars)$/i;
// Shapes that are credentials wherever they appear.
const TOKEN_SHAPES: RegExp[] = [
  /\bsk-(?=[A-Za-z0-9_-]*[0-9])(?=[A-Za-z0-9_-]*[A-Z])[A-Za-z0-9_-]{20,}/,
  /\b[sr]k_(?:live|test)_[A-Za-z0-9]{16,}/,
  /\bgh[pousr]_[A-Za-z0-9]{20,}/,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/,
  /\bglpat-[A-Za-z0-9_-]{20,}/,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/,
  /\bhf_[A-Za-z0-9]{30,}/,
  /\bnpm_[A-Za-z0-9]{30,}/,
  /\bxai-[A-Za-z0-9]{20,}/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bAIza[0-9A-Za-z_-]{30,}/,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
];
// Words that name a setting's state rather than hold a credential.
const PLAIN_WORDS = /^(?:true|false|null|none|undefined|default|on|off|yes|no|[0-9]{1,8})$/i;
const MAX_DEPTH = 6;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isReference(value: string): boolean {
  const rest = value.trim().replace(SCHEME_WORDS, "").replace(REFERENCE_PART, "");
  return !/[A-Za-z0-9]/.test(rest);
}

function isLiteralSecretValue(value: string): boolean {
  const text = value.trim();
  return text !== "" && !isReference(text) && !PLAIN_WORDS.test(text) && !looksLikePath(text);
}

export function looksLikePath(value: string): boolean {
  return /^(?:~?[\\/]|(?:\.\.?[\\/])|[A-Za-z]:[\\/])/.test(value.trim());
}

export function hasTokenShape(value: string): boolean {
  return TOKEN_SHAPES.some((shape) => shape.test(value));
}

export function sensitiveName(name: string): boolean {
  if (NOT_A_SECRET_NAME.test(name) || NOT_A_SECRET_CAMEL.test(name)) return false;
  return SENSITIVE_NAME.test(name) || SENSITIVE_CAMEL.test(name);
}

// A name as it may be shown: a name that is itself shaped like a credential, or is not a plain name, is withheld,
// so a key written where its name belongs is not printed either.
export function shownName(name: string): string {
  return /^[\p{L}\p{N} _.@/:+-]{1,80}$/u.test(name) && !hasTokenShape(name) ? name : "(name withheld)";
}

// The name a command-line word gives before its value (--token=…, Authorization: …), when that part is a plain name.
function argumentName(arg: string, separator: string): string | null {
  const at = arg.indexOf(separator);
  if (at <= 0) return null;
  const name = arg.slice(0, at).trim();
  return /^-{0,2}[A-Za-z][A-Za-z0-9_.-]{0,63}$/.test(name) && !hasTokenShape(name) ? name : null;
}

// Credentials inside an address: a password, or a query value named like a credential or shaped like one. Each is
// returned as words for a label, never with the value.
function addressCredentials(value: string): string[] {
  if (!/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(value.trim())) return [];
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    return [];
  }
  const found: string[] = [];
  let password = url.password;
  try {
    password = decodeURIComponent(password);
  } catch {
    // Kept as written; it is judged, never shown.
  }
  if (password && !isReference(password)) found.push("password in address");
  for (const [name, query] of url.searchParams) {
    if ((sensitiveName(name) && isLiteralSecretValue(query)) || hasTokenShape(query)) found.push(`query ${shownName(name)}`);
  }
  return found;
}

// What makes one command-line word a credential, as words for its label ("" for a bare token): a credential-named flag
// before it, NAME=value, Name: value, an address, or a token shape. The part after a flag such as --env= or --header=
// is read the same way once.
function argumentCredentials(arg: string, flagBefore: string | null, nested = false): string[] {
  const address = addressCredentials(arg);
  if (address.length) return address;
  if (flagBefore && sensitiveName(flagBefore.replace(/^--?/, "")) && !arg.startsWith("-") && isLiteralSecretValue(arg)) return [`value of ${flagBefore}`];
  const assigned = argumentName(arg, "=");
  if (assigned) {
    const rest = arg.slice(arg.indexOf("=") + 1);
    if (sensitiveName(assigned.replace(/^--?/, ""))) return isLiteralSecretValue(rest) ? [assigned] : [];
    const inner = nested ? [] : argumentCredentials(rest, null, true);
    if (inner.length) return inner.map((words) => (words ? `${words} in ${assigned}` : assigned));
  }
  const header = argumentName(arg, ":");
  if (header && sensitiveName(header) && isLiteralSecretValue(arg.slice(arg.indexOf(":") + 1))) return [`${header} header`];
  return hasTokenShape(arg) ? [""] : [];
}

function argvFields(argv: string[], label: string): string[] {
  return argv.flatMap((arg, index) => {
    const previous = index > 0 ? argv[index - 1] : "";
    const flagBefore = /^--?[A-Za-z][\w-]{0,63}$/.test(previous) ? previous : null;
    return argumentCredentials(arg, flagBefore).map((words) => (words ? `${label}[${index}] (${words})` : `${label}[${index}]`));
  });
}

// Names of the fields holding a literal credential, anywhere in one server's settings. A field is named, its value
// never leaves this function.
export function plaintextSecretFields(entry: Record<string, unknown>): string[] {
  const fields: string[] = [];
  const visit = (value: unknown, key: string, label: string, depth: number): void => {
    if (depth > MAX_DEPTH) return;
    if (typeof value === "string") {
      const address = addressCredentials(value);
      if (address.length) fields.push(...address.map((words) => `${label} (${words})`));
      else if (hasTokenShape(value) || (sensitiveName(key) && isLiteralSecretValue(value))) fields.push(label);
      return;
    }
    if (Array.isArray(value)) {
      // A list named like a credential (api_keys, tokens) holds credentials; any other list of words is read as a
      // command line.
      const strings = value.filter((item): item is string => typeof item === "string");
      if (strings.length === value.length && !sensitiveName(key)) fields.push(...argvFields(strings, label));
      else value.forEach((item, index) => visit(item, key, `${label}[${index}]`, depth + 1));
      return;
    }
    if (!isRecord(value)) return;
    for (const [name, inner] of Object.entries(value)) {
      if (REFERENCE_CONTAINERS.test(name)) continue;
      const at = label ? `${label}.${shownName(name)}` : shownName(name);
      if (hasTokenShape(name)) fields.push(at);
      visit(inner, name, at, depth + 1);
    }
  };
  visit(entry, "", "", 0);
  return [...new Set(fields)];
}

interface Normal {
  command?: string;
  args: string[];
  url?: string;
  envKeys: string[];
  headerKeys: string[];
}

function normalize(entry: Record<string, unknown>): Normal {
  const list = (value: unknown): string[] => (Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : []);
  const argv = Array.isArray(entry.command) ? list(entry.command) : typeof entry.command === "string" ? [entry.command, ...list(entry.args)] : list(entry.args);
  const url = [entry.url, entry.httpUrl, entry.serverUrl].find((item): item is string => typeof item === "string");
  const keys = (...values: unknown[]): string[] => values.flatMap((value) => (isRecord(value) ? Object.keys(value) : []));
  // Codex names the same settings its own way: env_vars lists passed-through variables, env_http_headers maps a header
  // to the variable holding it, and bearer_token_env_var (or bearer_token) sends an Authorization header.
  const bearer = typeof entry.bearer_token_env_var === "string" || typeof entry.bearer_token === "string" ? ["Authorization"] : [];
  // Header names are compared as HTTP reads them, without case.
  const headers = [...keys(entry.headers, entry.http_headers, entry.env_http_headers), ...bearer].map((name) => name.toLowerCase());
  return {
    ...(argv.length ? { command: argv[0] } : {}),
    args: argv.slice(1),
    ...(url ? { url: stripAddress(url) } : {}),
    envKeys: [...new Set([...keys(entry.env, entry.environment), ...list(entry.env_vars)])].sort(),
    headerKeys: [...new Set(headers)].sort(),
  };
}

// Drops credentials from an address so drift never compares, or shows, them.
function stripAddress(value: string): string {
  try {
    const url = new URL(value);
    url.username = "";
    url.password = "";
    for (const key of [...url.searchParams.keys()]) if (sensitiveName(key)) url.searchParams.delete(key);
    return url.toString();
  } catch {
    return "(unparsed address)";
  }
}

function differingFields(items: Normal[]): string[] {
  const fields: string[] = [];
  const same = (read: (item: Normal) => string): boolean => new Set(items.map(read)).size === 1;
  if (!same((item) => item.command ?? "")) fields.push("command");
  if (!same((item) => JSON.stringify(item.args))) fields.push("args");
  if (!same((item) => item.url ?? "")) fields.push("url");
  if (!same((item) => item.envKeys.join("\0"))) fields.push("env names");
  if (!same((item) => item.headerKeys.join("\0"))) fields.push("header names");
  return fields;
}

export function shown(homes: Homes, file: string): string {
  const base = homes.userHome;
  if (base) {
    const relative = path.relative(base, file);
    if (relative && !relative.startsWith("..") && !path.isAbsolute(relative)) return `~/${relative.split(path.sep).join("/")}`;
  }
  return file;
}

function secretFindings(homes: Homes, entries: RawMcpEntry[]): DoctorFinding[] {
  const findings: DoctorFinding[] = [];
  for (const item of entries) {
    for (const field of plaintextSecretFields(item.entry)) {
      findings.push({
        kind: "secret",
        severity: "error",
        message: `MCP server ${shownName(item.name)}${item.project ? ` (project ${item.project})` : ""} holds a literal credential in ${field}; use an environment variable reference instead`,
        harnesses: item.harnesses,
        file: shown(homes, item.file),
        server: shownName(item.name),
        ...(item.project ? { project: item.project } : {}),
        field,
      });
    }
  }
  return findings;
}

function computeMcpDriftRecords(entries: readonly RawMcpEntry[]): McpDriftRecord[] {
  const byName = new Map<string, Map<HarnessId, Normal>>();
  for (const item of entries) {
    if (item.project) continue;
    const perHarness = byName.get(item.name) ?? new Map();
    for (const harness of item.harnesses) {
      if (!perHarness.has(harness)) perHarness.set(harness, normalize(item.entry));
    }
    byName.set(item.name, perHarness);
  }
  const out: McpDriftRecord[] = [];
  for (const [name, perHarness] of [...byName].sort(([a], [b]) => a.localeCompare(b))) {
    if (perHarness.size < 2) continue;
    const fields = differingFields([...perHarness.values()]);
    if (fields.length === 0) continue;
    out.push({
      server: shownName(name),
      harnesses: [...perHarness.keys()].sort(),
      fields,
    });
  }
  return out;
}

function mcpDriftFindings(entries: RawMcpEntry[]): DoctorFinding[] {
  return computeMcpDriftRecords(entries).map((drift) => ({
    kind: "drift",
    severity: "warning",
    message: `MCP server ${drift.server} is defined differently in ${drift.harnesses.join(", ")}: ${drift.fields.join(", ")} differ`,
    harnesses: drift.harnesses,
    server: drift.server,
    field: drift.fields.join(", "),
  }));
}

// Hashes SKILL.md only when two or more installed copies share a name across distinct roots, keeping unique-skill snapshots read-free.
export function computeInstalledSkillDrift(
  installed: readonly { name: string; rootId: string; directory: string; harnesses: HarnessId[]; isSymlink?: boolean; quarantined?: boolean }[],
): SkillDriftRecord[] {
  const byName = new Map<string, Array<{ rootId: string; directory: string; harnesses: HarnessId[]; isSymlink?: boolean }>>();
  for (const item of installed) {
    if (item.quarantined) continue;
    const list = byName.get(item.name) ?? [];
    list.push(item);
    byName.set(item.name, list);
  }
  const out: SkillDriftRecord[] = [];
  for (const [skill, copies] of [...byName].sort(([a], [b]) => a.localeCompare(b))) {
    const distinctRoots = [...new Set(copies.map((copy) => copy.rootId))].sort();
    if (distinctRoots.length < 2) continue;
    const hashes = new Set<string>();
    const harnesses = new Set<HarnessId>();
    const roots = new Set<string>();
    for (const copy of copies) {
      if (copy.isSymlink) continue;
      const skillFile = path.join(copy.directory, "SKILL.md");
      try {
        const stat = fs.lstatSync(skillFile);
        if (stat.isSymbolicLink() || !stat.isFile() || stat.size > MAX_SKILL_FILE_BYTES) continue;
        hashes.add(createHash("sha256").update(fs.readFileSync(skillFile)).digest("hex"));
        roots.add(copy.rootId);
        for (const harness of copy.harnesses) harnesses.add(harness);
      } catch {
        // Unreadable or removed files are skipped silently here; packdeck doctor reports them explicitly.
      }
    }
    if (hashes.size > 1 && roots.size > 1) {
      out.push({
        skill,
        harnesses: [...harnesses].sort(),
        roots: [...roots].sort(),
      });
    }
  }
  return out;
}

// Uses doctor's own raw MCP entry comparison so the matrix and packdeck doctor share one drift definition.
export function computeSnapshotDrift(
  homes: Homes,
  installed: readonly { name: string; rootId: string; directory: string; harnesses: HarnessId[]; isSymlink?: boolean; quarantined?: boolean }[],
): SnapshotDrift {
  return {
    mcp: computeMcpDriftRecords(readRawInstalledMcpEntries(homes).entries),
    skills: computeInstalledSkillDrift(installed),
  };
}

interface FoundSkill {
  name: string;
  directory: string;
  rootId: string;
  harnesses: string[];
  description: string;
  sha256: string;
}

// Never descended into: version control, installed packages and Packdeck's own working folders.
const SKIP = new Set([".git", "node_modules", ".trash", ".staging"]);

// Folders other than skill roots whose entries a harness follows by name: agents, commands, prompts, hooks. readers
// names the harnesses whose subagents or commands the folder's Markdown files are; without it only links are checked.
function linkFolders(homes: Homes): { folder: string; readers?: string[] }[] {
  const resolved = resolveHarnessHomes(homes);
  const agentHomes: [string, string][] = [["claude", resolved.claude], ["codex", resolved.codex], ["gemini", resolved.gemini], ["grok", resolved.grok], ["pi", resolved.pi], ["copilot", resolved.copilot], ["kimi", resolved.kimi], ["kimi-code", resolved.kimiCode], ["cursor", resolved.cursor], ["opencode", resolved.opencode]];
  const agentReaders = (rootId: string): string[] => Object.keys(AGENT_ROOTS).filter((harness) => AGENT_ROOTS[harness].includes(rootId));
  const readersOf = new Map<string, string[]>([
    ...agentHomes.map(([rootId, home]): [string, string[]] => [path.join(home, "agents"), agentReaders(rootId)]),
    [path.join(resolved.opencode, "agent"), ["opencode"]],
    ...installedCommandRoots(homes).map((root): [string, string[]] => [root.folder, [root.harness]]),
  ]);
  const folders = [
    ...[...agentHomes.map(([, home]) => home), resolved.agents].flatMap((home) => ["agents", "commands", "hooks"].map((name) => path.join(home, name))),
    path.join(resolved.grok, "personas"),
    path.join(resolved.opencode, "agent"),
    ...installedCommandRoots(homes).map((root) => root.folder),
  ];
  return folders.map((folder) => ({ folder, readers: readersOf.get(folder) }));
}

// One SKILL.md, subagent or command file, with the harnesses that read it. Its notes are worked out as it is read, so
// the scan holds no file's text.
interface InstructionText {
  file: string;
  harnesses: string[];
  yaml: ReturnType<typeof yamlNotes>;
  tools: ReturnType<typeof toolNotes>;
}

interface Scan {
  skills: FoundSkill[];
  texts: InstructionText[];
  links: DoctorFinding[];
  unreadable: string[];
  folders: number;
}

const isMarkdown = (name: string): boolean => name.toLowerCase().endsWith(".md");

// Walks every skill root and link folder, each folder once per walk by its real path, following links into folders.
// It reports links that lead nowhere, names each folder, SKILL.md, subagent or command file it cannot
// read, and reads each file once.
function scanFolders(homes: Homes): Scan {
  const scan: Scan = { skills: [], texts: [], links: [], unreadable: [], folders: 0 };
  const byReal = new Map<string, FoundSkill>();
  const textByReal = new Map<string, InstructionText>();
  // A place reached through two roots is reported once, by where it really is.
  const said = new Set<string>();
  const once = (key: string): boolean => !said.has(key) && Boolean(said.add(key));
  const code = (error: unknown): string | undefined => (error as NodeJS.ErrnoException).code;
  const gone = (error: unknown): boolean => code(error) === "ENOENT" || code(error) === "ENOTDIR";
  const unreadable = (shownPath: string, key: string): void => {
    if (once(`unreadable:${key}`)) scan.unreadable.push(shownPath);
  };
  const broken = (link: string, key: string, error: unknown): void => {
    const why = gone(error) ? "points to something that is gone" : code(error) === "ELOOP" ? "loops back on itself" : null;
    if (why === null) return unreadable(link, key);
    if (!once(`link:${key}`)) return;
    let target = "";
    try {
      target = fs.readlinkSync(link);
    } catch {
      // The link was removed while reading.
    }
    scan.links.push({ kind: "broken-link", severity: "warning", message: `${shown(homes, link)} is a link that ${why}${target ? `, pointing to ${target}` : ""}`, file: shown(homes, link) });
  };
  const addReaders = (harnesses: string[], readers: readonly string[]): void => {
    for (const harness of readers) if (!harnesses.includes(harness)) harnesses.push(harness);
  };
  const readText = (file: string, key: string, readers: readonly string[]): Buffer | null => {
    const existing = textByReal.get(key);
    if (existing) {
      addReaders(existing.harnesses, readers);
      return null;
    }
    let bytes: Buffer;
    try {
      if (fs.statSync(file).size > MAX_SKILL_FILE_BYTES) throw new Error("too large to compare");
      bytes = fs.readFileSync(file);
    } catch {
      unreadable(file, key);
      return null;
    }
    const text = bytes.toString("utf8");
    const entry: InstructionText = { file, harnesses: [...readers], yaml: yamlNotes(text), tools: toolNotes(text) };
    textByReal.set(key, entry);
    scan.texts.push(entry);
    return bytes;
  };
  const readSkill = (file: string, folderReal: string, root: SkillRoot): void => {
    const existing = byReal.get(folderReal);
    if (existing) addReaders(existing.harnesses, root.harnesses ?? []);
    const bytes = readText(file, path.join(folderReal, "SKILL.md"), root.harnesses ?? []);
    if (!bytes) return;
    const matter = readFrontMatter(bytes.toString("utf8").slice(0, SKILL_MD_BYTES));
    const skill: FoundSkill = {
      name: frontMatterText(matter, "name") ?? path.basename(path.dirname(file)),
      directory: path.dirname(file),
      rootId: root.id,
      harnesses: [...(root.harnesses ?? [])],
      description: frontMatterText(matter, "description") ?? "",
      sha256: createHash("sha256").update(bytes).digest("hex"),
    };
    byReal.set(folderReal, skill);
    scan.skills.push(skill);
  };
  const walk = (start: string, root: SkillRoot | null, readers?: string[]): void => {
    let stat: fs.Stats;
    let real: string;
    try {
      stat = fs.lstatSync(start);
    } catch (error) {
      if (!gone(error)) unreadable(start, path.resolve(start));
      return;
    }
    try {
      if (!fs.statSync(start).isDirectory()) return;
      real = resolveLinks(start);
    } catch (error) {
      if (stat.isSymbolicLink()) broken(start, path.resolve(start), error);
      else if (!gone(error)) unreadable(start, path.resolve(start));
      return;
    }
    scan.folders += 1;
    const visited = new Set<string>();
    const visit = (folder: string, folderReal: string): void => {
      if (visited.has(folderReal)) return;
      visited.add(folderReal);
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(folder, { withFileTypes: true });
      } catch (error) {
        if (!gone(error)) unreadable(folder, folderReal);
        return;
      }
      for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
        // A root's .system folder holds the skills its agent bundles, which the skill list also treats as the agent's own.
        if (SKIP.has(entry.name) || (root && folder === start && entry.name === ".system")) continue;
        const full = path.join(folder, entry.name);
        const key = path.join(folderReal, entry.name);
        if (entry.isDirectory()) visit(full, key);
        else if (entry.isFile()) {
          if (root && entry.name === "SKILL.md") readSkill(full, folderReal, root);
          else if (readers && isMarkdown(entry.name)) readText(full, key, readers);
        } else if (entry.isSymbolicLink()) {
          try {
            const target = fs.statSync(full);
            if (target.isDirectory()) visit(full, resolveLinks(full));
            else if (root && target.isFile() && entry.name === "SKILL.md") readSkill(full, folderReal, root);
            else if (readers && target.isFile() && isMarkdown(entry.name)) readText(full, resolveLinks(full), readers);
          } catch (error) {
            broken(full, key, error);
          }
        }
      }
    };
    visit(start, real);
  };
  const roots = homes.skillRoots.filter((root) => !root.system);
  const walked = new Set<string>();
  for (const root of roots) {
    walked.add(path.resolve(root.path));
    walk(root.path, root);
  }
  for (const { folder, readers } of linkFolders(homes)) {
    if (walked.has(path.resolve(folder))) continue;
    walked.add(path.resolve(folder));
    walk(folder, null, readers);
  }
  return scan;
}

function skillDriftFindings(skills: FoundSkill[]): DoctorFinding[] {
  const byName = new Map<string, FoundSkill[]>();
  for (const skill of skills) byName.set(skill.name, [...(byName.get(skill.name) ?? []), skill]);
  const findings: DoctorFinding[] = [];
  for (const [name, copies] of [...byName].sort(([a], [b]) => a.localeCompare(b))) {
    if (new Set(copies.map((copy) => copy.sha256)).size < 2) continue;
    const harnesses = [...new Set(copies.flatMap((copy) => copy.harnesses))].sort();
    findings.push({
      kind: "drift",
      severity: "warning",
      message: `Skill ${name} has ${copies.length} copies whose SKILL.md differs, in the roots ${copies.map((copy) => copy.rootId).join(", ")}`,
      harnesses,
      skills: [name],
    });
  }
  return findings;
}

const list = new Intl.ListFormat("en-GB");

// Notes on text one agent reads and another may not. They name the agents found on this computer that read the file;
// a tool-name note needs one of those agents to lack the tool.
function compatibilityFindings(homes: Homes, texts: InstructionText[]): DoctorFinding[] {
  const found = new Map<string, string>();
  for (const spec of HARNESSES) {
    try {
      for (const report of harnessReports(homes, [spec])) if (report.folderFound) found.set(report.id, report.display);
    } catch {
      // A folder of this agent cannot be looked at, such as a link loop; the scan above has named it.
    }
  }
  const findings: DoctorFinding[] = [];
  for (const { file, harnesses, yaml, tools } of texts) {
    const readers = harnesses.filter((harness) => found.has(harness)).sort();
    const where = shown(homes, file);
    for (const note of yaml) {
      findings.push({
        kind: "yaml",
        severity: "info",
        message: `${where} line ${note.line}: ${note.field === null ? "" : `${shownName(note.field)} `}${note.problem}${readers.length ? ` (read by ${list.format(readers.map((id) => found.get(id)!))})` : ""}`,
        harnesses: readers,
        file: where,
        line: note.line,
        ...(note.field === null ? {} : { field: shownName(note.field) }),
      });
    }
    for (const note of tools) {
      const lacking = note.lackedBy.filter((harness) => readers.includes(harness));
      if (lacking.length === 0) continue;
      findings.push({
        kind: "tool-name",
        severity: "info",
        message: `${where} line ${note.line}: names ${note.ownerLabel} tools (${note.tools.join(", ")}) that ${list.format(lacking.map((id) => found.get(id)!))} ${lacking.length === 1 ? "does" : "do"} not have under those names`,
        harnesses: lacking,
        file: where,
        line: note.line,
      });
    }
  }
  return findings;
}

const STOPWORDS = new Set(("a an and are as at be but by for from has have if in into is it its of on or that the their then there these this to use used uses using was when which while will with you your not can any all also should must may more most other such than only")
  .split(" "));

export function tokens(text: string, shortest = 3): Set<string> {
  const out = new Set<string>();
  for (const part of text.toLowerCase().match(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]|[\p{L}\p{N}]+/gu) ?? []) {
    if (/^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]$/u.test(part)) out.add(part);
    else if (part.length >= shortest && !STOPWORDS.has(part)) out.add(part);
  }
  return out;
}

// Inverse-document-frequency weighted Jaccard over description words: shared rare words count more than shared
// common ones, so two skills that both say "when working with files" do not match. Copies of one skill with the same
// description count once, and each pair of names is reported once, at its closest match.
export function overlapFindings(found: Pick<FoundSkill, "name" | "description">[], threshold: number): DoctorFinding[] {
  const skills = [...new Map(found.map((skill) => [`${skill.name}\0${skill.description}`, skill])).values()];
  const sets = skills.map((skill) => tokens(skill.description));
  const frequency = new Map<string, number>();
  for (const set of sets) for (const word of set) frequency.set(word, (frequency.get(word) ?? 0) + 1);
  const weight = (word: string): number => Math.log(1 + skills.length / (frequency.get(word) ?? 1));
  const best = new Map<string, DoctorFinding>();
  for (let left = 0; left < skills.length; left += 1) {
    if (sets[left].size < 4) continue;
    for (let right = left + 1; right < skills.length; right += 1) {
      if (sets[right].size < 4 || skills[left].name === skills[right].name) continue;
      let shared = 0;
      let total = 0;
      for (const word of sets[left]) {
        const value = weight(word);
        total += value;
        if (sets[right].has(word)) shared += value;
      }
      for (const word of sets[right]) if (!sets[left].has(word)) total += weight(word);
      const similarity = total === 0 ? 0 : shared / total;
      if (similarity < threshold) continue;
      const names = [skills[left].name, skills[right].name].sort();
      const pair = names.join("\0");
      if ((best.get(pair)?.similarity ?? -1) >= Math.round(similarity * 1000) / 1000) continue;
      best.set(pair, {
        kind: "overlap",
        severity: "info",
        message: `Skills ${names[0]} and ${names[1]} have ${Math.round(similarity * 100)}% overlapping descriptions; an agent may pick the wrong one`,
        skills: names,
        similarity: Math.round(similarity * 1000) / 1000,
      });
    }
  }
  return [...best.values()].sort((a, b) => (b.similarity ?? 0) - (a.similarity ?? 0) || a.message.localeCompare(b.message));
}

const RANK: Record<DoctorSeverity, number> = { error: 0, warning: 1, info: 2 };

// `unreadable` names files the caller could not read before the scan, such as Packdeck's own settings. `folders: false`
// checks only the settings that hold tool servers: reading every skill, hook, agent and command folder and comparing
// each pair of descriptions takes seconds in a library of a thousand skills.
export function runDoctor(homes: Homes, options: { threshold?: number; unreadable?: string[]; folders?: boolean } = {}): DoctorReport {
  const threshold = options.threshold ?? DEFAULT_OVERLAP_THRESHOLD;
  const mcp = readRawInstalledMcpEntries(homes);
  const { skills, texts, links, unreadable, folders } = options.folders === false ? { skills: [], texts: [], links: [], unreadable: [], folders: 0 } : scanFolders(homes);
  const findings: DoctorFinding[] = [
    ...secretFindings(homes, mcp.entries),
    ...links,
    ...mcpDriftFindings(mcp.entries),
    ...skillDriftFindings(skills),
    ...[...(options.unreadable ?? []), ...mcp.unreadable, ...unreadable].map((file): DoctorFinding => ({ kind: "unreadable", severity: "warning", message: `${shown(homes, file)} could not be read, so it was not checked`, file: shown(homes, file) })),
  ];
  findings.push(...compatibilityFindings(homes, texts));
  if (skills.length > MAX_OVERLAP_SKILLS) {
    findings.push({ kind: "limit", severity: "info", message: `Description overlap was skipped: ${skills.length} skills is more than the ${MAX_OVERLAP_SKILLS} it compares` });
  } else {
    findings.push(...overlapFindings(skills, threshold));
  }
  findings.sort((a, b) => RANK[a.severity] - RANK[b.severity]);
  const summary = { error: 0, warning: 0, info: 0 };
  for (const finding of findings) summary[finding.severity] += 1;
  return { readOnly: true, findings, scanned: { mcpServers: mcp.entries.length, skills: skills.length, linkFolders: folders }, summary };
}

export function formatDoctorText(report: DoctorReport): string {
  const lines = ["packdeck doctor (read-only: nothing was changed)"];
  for (const finding of report.findings) {
    lines.push(`${finding.severity.padEnd(7)} ${finding.kind.padEnd(11)} ${finding.message}${finding.file && finding.kind === "secret" ? ` [${finding.file}]` : ""}`);
  }
  const { error, warning, info } = report.summary;
  const count = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;
  lines.push(error + warning + info === 0 ? "No problems found." : `${count(error, "error")}, ${count(warning, "warning")}, ${count(info, "note")}`);
  const { mcpServers, skills, linkFolders } = report.scanned;
  lines.push(`Checked ${count(mcpServers, "MCP server entry", "MCP server entries")}, ${count(skills, "skill")} and ${count(linkFolders, "folder")} for links.`);
  return lines.join("\n");
}
