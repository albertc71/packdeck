import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { readFrontMatter, frontMatterText, SKILL_MD_BYTES } from "./front-matter.ts";
import { readRawInstalledMcpEntries, type RawMcpEntry } from "./mcp.ts";
import { resolveHarnessHomes } from "./paths.ts";
import { discoverSkills } from "./skills.ts";
import type { HarnessId, Homes } from "./types.ts";

export type DoctorKind = "secret" | "broken-link" | "drift" | "overlap" | "unreadable" | "limit";
export type DoctorSeverity = "error" | "warning" | "info";

export interface DoctorFinding {
  kind: DoctorKind;
  severity: DoctorSeverity;
  // Never holds a configuration value: only names, paths and scores.
  message: string;
  harnesses?: string[];
  file?: string;
  server?: string;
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

function looksLikePath(value: string): boolean {
  return /^(?:[~.]?[\\/]|[A-Za-z]:[\\/])/.test(value.trim());
}

function hasTokenShape(value: string): boolean {
  return TOKEN_SHAPES.some((shape) => shape.test(value));
}

function sensitiveName(name: string): boolean {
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

// Credentials inside an address: a password, or a query value named like a credential or shaped like one.
function addressFields(value: string, label: string): string[] {
  if (!/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(value.trim())) return [];
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    return [];
  }
  const fields: string[] = [];
  let password = url.password;
  try {
    password = decodeURIComponent(password);
  } catch {
    // Kept as written; it is judged, never shown.
  }
  if (password && !isReference(password)) fields.push(`${label} (password in address)`);
  for (const [name, query] of url.searchParams) {
    if ((sensitiveName(name) && isLiteralSecretValue(query)) || hasTokenShape(query)) fields.push(`${label} (query ${shownName(name)})`);
  }
  return fields;
}

function argvFields(argv: string[], label: string): string[] {
  const fields: string[] = [];
  argv.forEach((arg, index) => {
    const at = `${label}[${index}]`;
    const previous = index > 0 ? argv[index - 1] : "";
    const flagName = /^--?[A-Za-z][\w-]{0,63}$/.test(previous) ? previous : null;
    const assigned = argumentName(arg, "=");
    const header = argumentName(arg, ":");
    const address = addressFields(arg, at);
    if (address.length) fields.push(...address);
    else if (flagName && sensitiveName(flagName.replace(/^--?/, "")) && !arg.startsWith("-") && isLiteralSecretValue(arg)) fields.push(`${at} (value of ${flagName})`);
    else if (assigned && sensitiveName(assigned.replace(/^--?/, "")) && isLiteralSecretValue(arg.slice(arg.indexOf("=") + 1))) fields.push(`${at} (${assigned})`);
    else if (header && sensitiveName(header) && isLiteralSecretValue(arg.slice(arg.indexOf(":") + 1))) fields.push(`${at} (${header} header)`);
    else if (hasTokenShape(arg)) fields.push(at);
  });
  return fields;
}

// Names of the fields holding a literal credential, anywhere in one server's settings. A field is named, its value
// never leaves this function.
export function plaintextSecretFields(entry: Record<string, unknown>): string[] {
  const fields: string[] = [];
  const visit = (value: unknown, key: string, label: string, depth: number): void => {
    if (depth > MAX_DEPTH) return;
    if (typeof value === "string") {
      const address = addressFields(value, label);
      if (address.length) fields.push(...address);
      else if (hasTokenShape(value) || (sensitiveName(key) && isLiteralSecretValue(value))) fields.push(label);
      return;
    }
    if (Array.isArray(value)) {
      const strings = value.filter((item): item is string => typeof item === "string");
      if (strings.length === value.length) fields.push(...argvFields(strings, label));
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
  const keys = (...values: unknown[]): string[] => [...new Set(values.flatMap((value) => (isRecord(value) ? Object.keys(value) : [])))].sort();
  return {
    ...(argv.length ? { command: argv[0] } : {}),
    args: argv.slice(1),
    ...(url ? { url: stripAddress(url) } : {}),
    envKeys: keys(entry.env, entry.environment),
    headerKeys: keys(entry.headers, entry.http_headers),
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

function shown(homes: Homes, file: string): string {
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
        field,
      });
    }
  }
  return findings;
}

function mcpDriftFindings(entries: RawMcpEntry[]): DoctorFinding[] {
  const byName = new Map<string, Map<HarnessId, { file: string; normal: Normal }>>();
  for (const item of entries) {
    if (item.project) continue;
    const perHarness = byName.get(item.name) ?? new Map();
    for (const harness of item.harnesses) {
      if (!perHarness.has(harness)) perHarness.set(harness, { file: item.file, normal: normalize(item.entry) });
    }
    byName.set(item.name, perHarness);
  }
  const findings: DoctorFinding[] = [];
  for (const [name, perHarness] of [...byName].sort(([a], [b]) => a.localeCompare(b))) {
    if (perHarness.size < 2) continue;
    const fields = differingFields([...perHarness.values()].map((item) => item.normal));
    if (fields.length === 0) continue;
    const harnesses = [...perHarness.keys()].sort();
    findings.push({
      kind: "drift",
      severity: "warning",
      message: `MCP server ${shownName(name)} is defined differently in ${harnesses.join(", ")}: ${fields.join(", ")} differ`,
      harnesses,
      server: shownName(name),
      field: fields.join(", "),
    });
  }
  return findings;
}

interface FoundSkill {
  name: string;
  directory: string;
  real: string;
  rootId: string;
  harnesses: string[];
  description: string;
  sha256: string;
}

function realPath(target: string): string | null {
  try {
    return fs.realpathSync(target);
  } catch {
    return null;
  }
}

function readSkills(homes: Homes): { skills: FoundSkill[]; unreadable: string[] } {
  const skills: FoundSkill[] = [];
  const unreadable: string[] = [];
  const byReal = new Map<string, FoundSkill>();
  for (const root of homes.skillRoots) {
    if (root.system) continue;
    let found;
    try {
      found = discoverSkills(root.path, `doctor:${root.id}`, "", true);
    } catch {
      unreadable.push(root.path);
      continue;
    }
    for (const skill of found) {
      const real = realPath(skill.directory);
      if (real === null) {
        unreadable.push(path.join(skill.directory, "SKILL.md"));
        continue;
      }
      const existing = byReal.get(real);
      if (existing) {
        for (const harness of root.harnesses ?? []) if (!existing.harnesses.includes(harness)) existing.harnesses.push(harness);
        continue;
      }
      let bytes: Buffer;
      try {
        const file = path.join(real, "SKILL.md");
        if (fs.statSync(file).size > MAX_SKILL_FILE_BYTES) throw new Error("too large to compare");
        bytes = fs.readFileSync(file);
      } catch {
        unreadable.push(path.join(skill.directory, "SKILL.md"));
        continue;
      }
      const text = bytes.toString("utf8").slice(0, SKILL_MD_BYTES);
      const entry: FoundSkill = {
        name: skill.name,
        directory: skill.directory,
        real,
        rootId: root.id,
        harnesses: [...(root.harnesses ?? [])],
        description: frontMatterText(readFrontMatter(text), "description") ?? "",
        sha256: createHash("sha256").update(bytes).digest("hex"),
      };
      byReal.set(real, entry);
      skills.push(entry);
    }
  }
  return { skills, unreadable };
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

const STOPWORDS = new Set(("a an and are as at be but by for from has have if in into is it its of on or that the their then there these this to use used uses using was when which while will with you your not can any all also should must may more most other such than only")
  .split(" "));

function tokens(text: string): Set<string> {
  const out = new Set<string>();
  for (const part of text.toLowerCase().match(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]|[\p{L}\p{N}]+/gu) ?? []) {
    if (/^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]$/u.test(part)) out.add(part);
    else if (part.length > 2 && !STOPWORDS.has(part)) out.add(part);
  }
  return out;
}

// Inverse-document-frequency weighted Jaccard over description words: shared rare words count more than shared
// common ones, so two skills that both say "when working with files" do not match.
export function overlapFindings(skills: Pick<FoundSkill, "name" | "description" | "real">[], threshold: number): DoctorFinding[] {
  const sets = skills.map((skill) => tokens(skill.description));
  const frequency = new Map<string, number>();
  for (const set of sets) for (const word of set) frequency.set(word, (frequency.get(word) ?? 0) + 1);
  const weight = (word: string): number => Math.log(1 + skills.length / (frequency.get(word) ?? 1));
  const findings: DoctorFinding[] = [];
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
      findings.push({
        kind: "overlap",
        severity: "info",
        message: `Skills ${skills[left].name} and ${skills[right].name} have ${Math.round(similarity * 100)}% overlapping descriptions; an agent may pick the wrong one`,
        skills: [skills[left].name, skills[right].name],
        similarity: Math.round(similarity * 1000) / 1000,
      });
    }
  }
  return findings.sort((a, b) => (b.similarity ?? 0) - (a.similarity ?? 0) || a.message.localeCompare(b.message));
}

// Folders whose entries are single files or folders a harness follows by name.
function linkFolders(homes: Homes): string[] {
  const resolved = resolveHarnessHomes(homes);
  const folders = [
    ...homes.skillRoots.filter((root) => !root.system).map((root) => root.path),
    ...[resolved.claude, resolved.codex, resolved.gemini, resolved.grok, resolved.pi, resolved.copilot, resolved.cursor, resolved.opencode, resolved.agents]
      .flatMap((home) => ["agents", "commands", "hooks"].map((name) => path.join(home, name))),
  ];
  return [...new Set(folders)];
}

function brokenLinkFindings(homes: Homes): { findings: DoctorFinding[]; folders: number } {
  const findings: DoctorFinding[] = [];
  let folders = 0;
  const report = (link: string, why: string): void => {
    let target = "";
    try {
      target = fs.readlinkSync(link);
    } catch {
      // The link was removed while reading.
    }
    findings.push({ kind: "broken-link", severity: "warning", message: `${shown(homes, link)} is a link that ${why}${target ? `, pointing to ${target}` : ""}`, file: shown(homes, link) });
  };
  // Reports a link that leads nowhere. True only when the path leads to a folder, whose SKILL.md is looked at next;
  // a plain file, or a folder without SKILL.md, is not a link and says nothing.
  const check = (entry: string): boolean => {
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(entry);
    } catch {
      return false;
    }
    if (!stat.isSymbolicLink()) return stat.isDirectory();
    try {
      return fs.statSync(entry).isDirectory();
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") report(entry, "points to something that is gone");
      else if (code === "ELOOP") report(entry, "loops back on itself");
      return false;
    }
  };
  for (const folder of linkFolders(homes)) {
    let names: string[];
    try {
      names = fs.readdirSync(folder);
    } catch {
      continue;
    }
    folders += 1;
    for (const name of names) {
      const entry = path.join(folder, name);
      if (check(entry)) check(path.join(entry, "SKILL.md"));
    }
  }
  return { findings, folders };
}

const RANK: Record<DoctorSeverity, number> = { error: 0, warning: 1, info: 2 };

// `unreadable` names files the caller could not read before the scan, such as Packdeck's own settings.
export function runDoctor(homes: Homes, options: { threshold?: number; unreadable?: string[] } = {}): DoctorReport {
  const threshold = options.threshold ?? DEFAULT_OVERLAP_THRESHOLD;
  const mcp = readRawInstalledMcpEntries(homes);
  const links = brokenLinkFindings(homes);
  const { skills, unreadable } = readSkills(homes);
  const findings: DoctorFinding[] = [
    ...secretFindings(homes, mcp.entries),
    ...links.findings,
    ...mcpDriftFindings(mcp.entries),
    ...skillDriftFindings(skills),
    ...[...(options.unreadable ?? []), ...mcp.unreadable, ...unreadable].map((file): DoctorFinding => ({ kind: "unreadable", severity: "warning", message: `${shown(homes, file)} could not be read, so it was not checked`, file: shown(homes, file) })),
  ];
  if (skills.length > MAX_OVERLAP_SKILLS) {
    findings.push({ kind: "limit", severity: "info", message: `Description overlap was skipped: ${skills.length} skills is more than the ${MAX_OVERLAP_SKILLS} it compares` });
  } else {
    findings.push(...overlapFindings(skills, threshold));
  }
  findings.sort((a, b) => RANK[a.severity] - RANK[b.severity]);
  const summary = { error: 0, warning: 0, info: 0 };
  for (const finding of findings) summary[finding.severity] += 1;
  return { readOnly: true, findings, scanned: { mcpServers: mcp.entries.length, skills: skills.length, linkFolders: links.folders }, summary };
}

export function formatDoctorText(report: DoctorReport): string {
  const lines = ["packdeck doctor (read-only: nothing was changed)"];
  for (const finding of report.findings) {
    lines.push(`${finding.severity.padEnd(7)} ${finding.kind.padEnd(11)} ${finding.message}${finding.file && finding.kind === "secret" ? ` [${finding.file}]` : ""}`);
  }
  const { error, warning, info } = report.summary;
  lines.push(error + warning + info === 0 ? "No problems found." : `${error} error${error === 1 ? "" : "s"}, ${warning} warning${warning === 1 ? "" : "s"}, ${info} note${info === 1 ? "" : "s"}`);
  lines.push(`Checked ${report.scanned.mcpServers} MCP server entries, ${report.scanned.skills} skills and ${report.scanned.linkFolders} folders for links.`);
  return lines.join("\n");
}
