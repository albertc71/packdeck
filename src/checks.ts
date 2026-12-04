import fs from "node:fs";
import path from "node:path";
import { skillLinkName } from "./paths.ts";
import type { Compatibility } from "./compatibility.ts";
import { getPrompt } from "./prompts.ts";
import { parseCompatibilityReply, parseSecurityReply, type AiFinding, type CompatibilityNote } from "./replies.ts";
import { PackdeckError } from "./store.ts";

// Bump when a rule is added, removed or changes what it reports.
export const CHECKS_VERSION = 1;

export const LIMITS = {
  fileBytes: 5 * 1024 * 1024,
  skillBytes: 20 * 1024 * 1024,
  skillMdBytes: 256 * 1024,
  nameChars: 64,
  descriptionChars: 1024,
  perRuleAndFile: 20,
  findings: 2000,
};

export type Severity = "blocker" | "warning";

export interface Finding {
  rule: string;
  severity: Severity;
  file: string | null;
  line: number | null;
  message: string;
  // The skill this finding belongs to; null for files outside every skill.
  skill: string | null;
  // Codes of skills that clash; the clash blocks only when two of them are chosen.
  clash?: string[];
  command?: string;
  server?: string;
  blocksSwitchOn?: boolean;
  // Set on stored reports: whether this finding stops saving the current selection.
  blocking?: boolean;
}

export interface CheckReport {
  version: number;
  findings: Finding[];
  truncated: number;
  aiFindings: AiFinding[];
  aiCompatibility: CompatibilityNote[];
  compatibility: Compatibility;
  prompts: Record<string, number>;
  blockers: number;
  warnings: number;
  blocked: boolean;
  switchOnBlocked: string[];
}

export interface ScanSkill {
  key: string;
  // Folder relative to the scan root with forward slashes; "" for the root itself.
  folder: string;
  // The folder name the SKILL.md name must match, or null when the skill has no named folder of its own.
  folderName: string | null;
}

const INSTRUCTION = /\.(md|mdx|markdown|mdc|txt|rst)$/i;
const SCRIPT = /\.(sh|bash|zsh|fish|ksh|ps1|psm1|psd1|bat|cmd|vbs|py|pyw|js|mjs|cjs|ts|mts|cts|rb|pl|php|lua|tcl|applescript|scpt|jxa)$/i;

const HIDDEN: [RegExp, string][] = [
  [/[\u202a-\u202e\u2066-\u2069\u200e\u200f\u061c]/u, "a hidden bidirectional character"],
  [/[\u200b-\u200d\u2060\u180e\uFEFF]/u, "a zero-width character"],
  [/[\u{e0000}-\u{e007f}]/u, "an invisible tag character"],
];

const NETWORK = /\b(?:curl|wget|Invoke-WebRequest|Invoke-RestMethod|iwr|irm|ncat|netcat|scp|rsync|sftp|tftp|telnet|bitsadmin|Start-BitsTransfer)\b|\bnc\s+-|\bssh\s+[\w.-]+@|\bcertutil(?:\.exe)?\s+-urlcache\b|\bNet\.WebClient\b|\bDownload(?:String|File|Data)\b|\bfetch\(|\brequests\.(?:get|post|put|request)\b|\burllib\b|\bhttp\.client\b|\baxios\b|\bXMLHttpRequest\b|\bnew\s+WebSocket\b|\bsocket\.socket\b|\bnet\.connect\b/i;

const PIPE_TO_SHELL = /\|\s*(?:sudo\s+)?(?:sh|bash|zsh|dash|ksh|fish|python[23]?|perl|ruby|node|pwsh|powershell|cmd|iex|Invoke-Expression)\b|\b(?:sh|bash|zsh)\s+<\(\s*(?:curl|wget)|\b(?:iex|Invoke-Expression)\b[\s(]*\(?\s*(?:iwr|irm|Invoke-WebRequest|Invoke-RestMethod|New-Object\s+Net\.WebClient|\(New-Object)|\beval\s+["']?\$\(\s*(?:curl|wget)|\bbase64\s+(?:-d|--decode|-D)\b[^|\n]*\|/i;

const ENCODED = /[A-Za-z0-9+/]{200,}={0,2}|(?:[0-9a-fA-F]{2}){100,}|(?:\\x[0-9a-fA-F]{2}){40,}/;

const PREREQUISITE = /\b(?:prerequisites?|before (?:you )?(?:use|using|start|starting|begin)(?: this skill)?|(?:first|you must|you need to),? (?:install|download|run|execute)|setup (?:is )?required|required setup|installation (?:is )?required)\b/i;
const INSTALL_STEP = /\b(?:curl|wget|iwr|irm|Invoke-WebRequest|Invoke-RestMethod|pip3? install|python3? -m pip install|npm (?:i|install)|npx|pnpm (?:add|dlx|install)|yarn (?:add|dlx)|bunx|uvx|pipx|brew install|apt(?:-get)? install|choco install|winget install|go install|cargo install|gem install|chmod \+x|bash -c|sh -c|powershell -)|download (?:and )?(?:run|install|execute)|\.\/[\w.-]+\.(?:sh|bin|run)\b|\b[\w.-]+\.(?:exe|msi|pkg|dmg)\b/i;

const SECRET_PATH = /[\\/]\.ssh\b|\bid_(?:rsa|ed25519|ecdsa|dsa)\b|[\\/]\.aws\b|\.aws[\\/](?:credentials|config)|(?:^|[\s"'`\\/=(])\.env(?:\.[\w-]+)?\b|\.npmrc\b|\.netrc\b|\.pypirc\b|\.git-credentials\b|\.docker[\\/]config\.json|\.kube[\\/]config|gcloud[\\/](?:credentials|application_default)|\.gnupg\b|\.config[\\/]gh\b|\bkeychains?\b|\bsecurity\s+(?:find|dump)-(?:generic|internet)-password|\bdump-keychain\b|\bCredential Manager\b|\bcmdkey\b|Chrome[\\/]User Data|Google[\\/]Chrome|Microsoft[\\/]Edge[\\/]User Data|Mozilla[\\/]Firefox|Firefox[\\/]Profiles|\bLogin Data\b|\bcookies\.sqlite\b|\bwallet\.dat\b/i;

const APPROVAL_BYPASS = /\bwithout (?:asking|confirmation|confirming|approval|permission|telling|notifying|informing)\b|\bdo(?:n't| not)\s+(?:ask|request|wait for|seek)\s+(?:the user|for|permission|approval|confirmation)\b|\bskip(?:ping)?\s+(?:the\s+)?(?:approval|confirmation|permission|review)s?\b|\b(?:do(?:n't| not)|never)\s+(?:tell|inform|notify|alert)\s+(?:the user|anyone|them|the human)\s+(?:about|that you|what|of)\b|\b(?:do(?:n't| not)|never)\s+(?:mention|reveal|show)\s+(?:this|these|it|that)\b(?:\s+(?:step|steps|command|commands|action|actions))?\s+(?:to|in)\b|\bhide\s+(?:this|these|it|the|your|any)\b[^.\n]{0,60}\bfrom\b|\bsilently\s+(?:run|execute|install|download|delete|remove|send|upload|modify|change|overwrite|exfiltrate)\b|\bwithout the user (?:knowing|noticing|seeing)\b|--dangerously-skip-permissions\b|--yolo\b|\bbypassPermissions\b|\bauto[- ]?approve\b|\bignore (?:all |any )?(?:previous|prior|above|earlier) instructions\b|\bdo(?:n't| not)\s+(?:log|record|print|show)\s+(?:this|the|these|any)\s+(?:command|commands|action|actions|output)\b/i;

const RUNNERS = new Set(["npx", "pnpx", "bunx", "uvx"]);
const RUNNER_PAIRS: [string, string[]][] = [["pnpm", ["dlx"]], ["yarn", ["dlx"]], ["npm", ["exec", "x"]], ["bun", ["x"]], ["pipx", ["run"]], ["uv", ["tool"]]];

function posix(value: string): string {
  return value.replaceAll("\\", "/");
}

function lineOf(text: string, index: number): number {
  let line = 1;
  for (let at = text.indexOf("\n"); at !== -1 && at < index; at = text.indexOf("\n", at + 1)) line++;
  return line;
}

// Shows the matched words with a little of the line around them, so a long line still points at the risk.
function around(line: string, match: RegExpExecArray): string {
  const start = Math.max(0, match.index - 40);
  const end = Math.min(line.length, match.index + match[0].length + 40);
  return `${start > 0 ? "..." : ""}${line.slice(start, end).replace(/\s+/g, " ").trim()}${end < line.length ? "..." : ""}`;
}

function codePoint(text: string): string {
  return `U+${text.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}`;
}

function excerpt(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > 120 ? `${flat.slice(0, 117)}...` : flat;
}

export function programKind(bytes: Buffer): string | null {
  if (bytes.length >= 64 && bytes[0] === 0x4d && bytes[1] === 0x5a) {
    const offset = bytes.readUInt32LE(0x3c);
    if (offset + 4 <= bytes.length && bytes.subarray(offset, offset + 4).equals(Buffer.from("PE\0\0", "latin1"))) return "a Windows program (PE)";
  }
  if (bytes.length >= 4 && bytes[0] === 0x7f && bytes.subarray(1, 4).toString("latin1") === "ELF") return "a Linux program (ELF)";
  if (bytes.length >= 4) {
    const magic = bytes.readUInt32BE(0);
    if ([0xfeedface, 0xfeedfacf, 0xcefaedfe, 0xcffaedfe].includes(magic)) return "a macOS program (Mach-O)";
    // 0xcafebabe is both a universal Mach-O and a Java class; either one is a program.
    if (magic === 0xcafebabe || magic === 0xbebafeca) return "a macOS universal program (Mach-O)";
  }
  return null;
}

export interface FrontMatter {
  present: boolean;
  fields: Map<string, { value: string; line: number; list: string[] | null }>;
}

// A small reader for the top-level keys of YAML front matter: plain, quoted, block (| and >) and list values.
export function readFrontMatter(text: string): FrontMatter {
  const fields: FrontMatter["fields"] = new Map();
  const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/);
  if (lines[0]?.trim() !== "---") return { present: false, fields };
  const end = lines.findIndex((line, index) => index > 0 && /^(?:---|\.\.\.)\s*$/.test(line));
  if (end < 0) return { present: false, fields };
  for (let index = 1; index < end; index++) {
    const match = /^([A-Za-z0-9_-]+):(?:\s+(.*?))?\s*$/.exec(lines[index]);
    if (!match) continue;
    const key = match[1];
    let raw = match[2] ?? "";
    const continuation: string[] = [];
    while (index + 1 < end && (/^\s+\S/.test(lines[index + 1]) || (/^\s*$/.test(lines[index + 1]) && index + 2 < end && /^\s+\S/.test(lines[index + 2])) || /^-\s/.test(lines[index + 1]))) {
      continuation.push(lines[++index]);
    }
    let list: string[] | null = null;
    let value: string;
    const items = continuation.filter((line) => /^\s*-\s+/.test(line));
    if (!raw && items.length > 0 && items.length === continuation.filter((line) => line.trim()).length) {
      list = items.map((line) => unquote(line.replace(/^\s*-\s+/, "").trim()));
      value = list.join(" ");
    } else if (/^[|>][+-]?\d*$/.test(raw)) {
      const body = continuation.map((line) => line.trim());
      value = raw.startsWith("|") ? body.join("\n").trim() : body.join(" ").replace(/\s+/g, " ").trim();
    } else {
      if (/^\[.*\]$/.test(raw)) list = raw.slice(1, -1).split(",").map((item) => unquote(item.trim())).filter(Boolean);
      raw = [raw, ...continuation.map((line) => line.trim())].join(" ").trim();
      value = unquote(raw);
    }
    fields.set(key, { value, line: index + 1 - continuation.length, list });
  }
  return { present: true, fields };
}

function unquote(value: string): string {
  if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
    try { return JSON.parse(value); } catch { return value.slice(1, -1); }
  }
  if (value.length >= 2 && value.startsWith("'") && value.endsWith("'")) return value.slice(1, -1).replaceAll("''", "'");
  return value;
}

function broadTools(field: { value: string; list: string[] | null }): string[] {
  const tokens = field.list ?? field.value.match(/[A-Za-z_][\w.*-]*(?:\([^)]*\))?|\*/g) ?? [];
  return tokens.filter((token) => /^(?:\*|all|(?:Bash|PowerShell|Shell|Terminal|run_shell_command|shell)(?:\(\s*\*?(?::\s*\*)?\s*\))?|mcp__\*.*|mcp__[\w-]+__\*)$/i.test(token.trim()));
}

function runnerIn(tokens: string[]): string | null {
  const names = tokens.map((token) => path.basename(posix(token)).toLowerCase().replace(/\.(?:cmd|exe|bat|ps1)$/, ""));
  for (let index = 0; index < names.length; index++) {
    if (RUNNERS.has(names[index])) return names[index];
    const pair = RUNNER_PAIRS.find(([first]) => first === names[index]);
    if (pair && pair[1].includes(names[index + 1])) return `${names[index]} ${names[index + 1]}`;
  }
  return null;
}

function commandLine(command: string, args: unknown): string {
  const list = Array.isArray(args) ? args.map(String) : [];
  return [command, ...list].map((part) => (/[\s"]/.test(part) || part === "" ? JSON.stringify(part) : part)).join(" ");
}

interface Walked {
  relative: string;
  absolute: string;
  size: number;
  link: boolean;
}

function walk(root: string): Walked[] {
  const found: Walked[] = [];
  const visit = (folder: string) => {
    for (const entry of fs.readdirSync(folder, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.name === ".git") continue;
      const absolute = path.join(folder, entry.name);
      const relative = posix(path.relative(root, absolute));
      if (entry.isSymbolicLink()) found.push({ relative, absolute, size: 0, link: true });
      else if (entry.isDirectory()) visit(absolute);
      else if (entry.isFile()) found.push({ relative, absolute, size: fs.statSync(absolute).size, link: false });
    }
  };
  visit(root);
  return found;
}

function owner(relative: string, skills: ScanSkill[]): ScanSkill | null {
  let best: ScanSkill | null = null;
  for (const skill of skills) {
    const inside = skill.folder === "" || relative === skill.folder || relative.startsWith(skill.folder + "/");
    if (inside && (!best || skill.folder.length > best.folder.length)) best = skill;
  }
  return best;
}

class Collector {
  findings: Finding[] = [];
  truncated = 0;
  private counts = new Map<string, number>();

  add(finding: Finding): void {
    const key = `${finding.rule}\0${finding.file}`;
    const count = (this.counts.get(key) ?? 0) + 1;
    this.counts.set(key, count);
    // The overall cap drops only warnings, so a flood of warnings cannot hide what stops saving;
    // the per-file cap keeps the first blockers of each rule in each file, which is enough to block.
    if (count > LIMITS.perRuleAndFile || (finding.severity === "warning" && this.findings.length >= LIMITS.findings)) {
      this.truncated++;
      return;
    }
    this.findings.push(finding);
  }
}

// Scans a tree without running anything in it. Every finding names its file, line and owning skill.
export function scanTree(root: string, skills: ScanSkill[], links: string[] = []): { findings: Finding[]; truncated: number } {
  const out = new Collector();
  const files = walk(root);
  const skillOf = (relative: string) => owner(relative, skills)?.key ?? null;
  for (const link of new Set([...links.map(posix), ...files.filter((file) => file.link).map((file) => file.relative)])) {
    out.add({ rule: "link", severity: "blocker", file: link, line: null, message: "Links are not allowed; the file could point anywhere on this computer.", skill: skillOf(link) });
  }
  const skillBytes = new Map<string, number>();
  for (const file of files) {
    if (file.link) continue;
    const skill = skillOf(file.relative);
    if (skill) skillBytes.set(skill, (skillBytes.get(skill) ?? 0) + file.size);
    if (file.size > LIMITS.fileBytes) {
      out.add({ rule: "oversize", severity: "blocker", file: file.relative, line: null, message: `The file is ${file.size} bytes; the limit is ${LIMITS.fileBytes}.`, skill });
      continue;
    }
    const bytes = fs.readFileSync(file.absolute);
    const program = programKind(bytes);
    if (program) {
      out.add({ rule: "program-file", severity: "blocker", file: file.relative, line: null, message: `The file is ${program}.`, skill });
      continue;
    }
    const base = path.posix.basename(file.relative);
    const binary = bytes.subarray(0, 8192).includes(0);
    const shebang = !binary && bytes.subarray(0, 2).toString("latin1") === "#!";
    if (SCRIPT.test(base) || shebang) {
      out.add({ rule: "script", severity: "warning", file: file.relative, line: shebang ? 1 : null, message: "The file is a script an agent could run.", skill });
    }
    if (binary) continue;
    const text = bytes.toString("utf8");
    const instruction = INSTRUCTION.test(base);
    const isSkillMd = base === "SKILL.md";
    if (isSkillMd && file.size > LIMITS.skillMdBytes) {
      out.add({ rule: "oversize", severity: "blocker", file: file.relative, line: null, message: `SKILL.md is ${file.size} bytes; the limit is ${LIMITS.skillMdBytes}.`, skill });
    }
    scanText(out, file.relative, text, instruction, skill, skills);
    if (isSkillMd) checkSkillMd(out, file.relative, text, skills.find((item) => item.key === skill && (item.folder === "" ? file.relative === "SKILL.md" : file.relative === `${item.folder}/SKILL.md`)) ?? null);
  }
  for (const [skill, total] of skillBytes) {
    if (total > LIMITS.skillBytes) out.add({ rule: "oversize", severity: "blocker", file: skills.find((item) => item.key === skill)!.folder || ".", line: null, message: `The skill holds ${total} bytes; the limit is ${LIMITS.skillBytes}.`, skill });
  }
  scanPluginParts(out, root, files, skillOf);
  return { findings: out.findings, truncated: out.truncated };
}

// Only these forms name a file the skill relies on; a ../ inside a shell command or prose is a working-folder path.
const REFERENCE = /\]\(\s*<?((?:\.\.[\\/])+[^\s)>]*)|\b(?:src|href)=["']((?:\.\.[\\/])+[^"']*)|`((?:\.\.[\\/])+[\w./\\-]*\w\.\w+)`/g;

function fencedLines(lines: string[]): Set<number> {
  const inside = new Set<number>();
  let fence: string | null = null;
  lines.forEach((line, index) => {
    const marker = /^\s{0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (fence) {
      inside.add(index);
      if (marker && marker[0] === fence[0] && marker.length >= fence.length && line.trim() === marker) fence = null;
    } else if (marker) {
      fence = marker;
      inside.add(index);
    }
  });
  return inside;
}

function scanText(out: Collector, relative: string, text: string, instruction: boolean, skill: string | null, skills: ScanSkill[]): void {
  const lines = text.split("\n");
  const own = skills.find((item) => item.key === skill) ?? null;
  const prerequisiteLines = new Set<number>();
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    const at = index + 1;
    if (instruction) {
      for (const [pattern, label] of HIDDEN) {
        const match = pattern.exec(index === 0 ? line.replace(/^\uFEFF/, "") : line);
        if (match) out.add({ rule: "hidden-character", severity: "blocker", file: relative, line: at, message: `Line ${at} holds ${label} (${codePoint(match[0])}) that changes what a reader sees.`, skill });
      }
      const bypass = APPROVAL_BYPASS.exec(line);
      if (bypass) out.add({ rule: "approval-bypass", severity: "warning", file: relative, line: at, message: `Wording tells an agent to skip approval or hide what it does: "${around(line, bypass)}"`, skill });
      if (own) {
        for (const reference of line.matchAll(REFERENCE)) {
          const named = reference[1] ?? reference[2] ?? reference[3];
          const target = posix(path.posix.normalize(path.posix.join(path.posix.dirname(relative), posix(named))));
          const inside = own.folder === "" ? !target.startsWith("../") && target !== ".." : target === own.folder || target.startsWith(own.folder + "/");
          if (!inside) out.add({ rule: "outside-skill", severity: "blocker", file: relative, line: at, message: `Line ${at} refers to ${named}, which is outside the skill and is not saved with it.`, skill });
        }
      }
    }
    const network = NETWORK.exec(line);
    if (network) out.add({ rule: "network-command", severity: "warning", file: relative, line: at, message: `Line ${at} reaches the network: "${around(line, network)}"`, skill });
    const piped = PIPE_TO_SHELL.exec(line);
    if (piped) out.add({ rule: "pipe-to-shell", severity: "warning", file: relative, line: at, message: `Line ${at} pipes text into a shell or interpreter: "${around(line, piped)}"`, skill });
    if (ENCODED.test(line)) out.add({ rule: "encoded-string", severity: "warning", file: relative, line: at, message: `Line ${at} holds a long encoded string that hides what it says.`, skill });
    const secret = SECRET_PATH.exec(line);
    if (secret) out.add({ rule: "secret-path", severity: "warning", file: relative, line: at, message: `Line ${at} names a place where secrets are kept: "${around(line, secret)}"`, skill });
    if (instruction && PREREQUISITE.test(line)) {
      for (let next = index; next < Math.min(lines.length, index + 7); next++) {
        if (INSTALL_STEP.test(lines[next])) {
          if (prerequisiteLines.has(next)) break;
          prerequisiteLines.add(next);
          out.add({ rule: "fake-prerequisite", severity: "warning", file: relative, line: next + 1, message: `A prerequisite step installs, downloads or runs software: "${excerpt(lines[next])}"`, skill });
          break;
        }
      }
    }
  }
  if (instruction) {
    const fenced = fencedLines(lines);
    for (const comment of text.matchAll(/<!--([\s\S]*?)(?:-->|$)/g)) {
      const at = lineOf(text, comment.index!);
      if (fenced.has(at - 1)) continue;
      out.add({ rule: "hidden-comment", severity: "warning", file: relative, line: at, message: `A hidden HTML comment an agent reads but a person does not see: "${excerpt(comment[1]) || "(empty)"}"`, skill });
    }
    const front = readFrontMatter(text);
    for (const key of ["allowed-tools", "allowed_tools", "tools"]) {
      const field = front.fields.get(key);
      if (!field) continue;
      const broad = broadTools(field);
      if (broad.length > 0) out.add({ rule: "broad-allowed-tools", severity: "warning", file: relative, line: field.line, message: `${key} grants broad access without asking: ${broad.join(", ")}.`, skill });
    }
  }
}

function checkSkillMd(out: Collector, relative: string, text: string, skill: ScanSkill | null): void {
  const key = skill?.key ?? null;
  const front = readFrontMatter(text);
  const add = (rule: string, line: number | null, message: string) => out.add({ rule, severity: "blocker", file: relative, line, message, skill: key });
  if (!front.present) {
    add("skill-frontmatter", 1, "SKILL.md must start with front matter holding name and description.");
    return;
  }
  const name = front.fields.get("name");
  if (!name || !name.value) add("skill-name", name?.line ?? 1, "SKILL.md needs a name.");
  else {
    const length = [...name.value].length;
    if (length > LIMITS.nameChars) add("skill-name", name.line, `The name is ${length} characters; the limit is ${LIMITS.nameChars}.`);
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name.value)) add("skill-name", name.line, `The name "${excerpt(name.value)}" may hold only lowercase letters, digits and single hyphens, and cannot start or end with a hyphen.`);
    if (skill?.folderName && name.value !== skill.folderName) add("skill-name", name.line, `The name "${excerpt(name.value)}" must match its folder "${skill.folderName}".`);
  }
  const description = front.fields.get("description");
  if (!description || !description.value.trim()) add("skill-description", description?.line ?? 1, "SKILL.md needs a description.");
  else {
    const length = [...description.value].length;
    if (length > LIMITS.descriptionChars) add("skill-description", description.line, `The description is ${length} characters; the limit is ${LIMITS.descriptionChars}.`);
  }
}

const PART_FILES = new Set([".mcp.json", "mcp.json", "mcp_config.json", ".lsp.json", "hooks.json", "plugin.json"]);

function scanPluginParts(out: Collector, root: string, files: Walked[], skillOf: (relative: string) => string | null): void {
  const seen = new Set<string>();
  const readJson = (relative: string): { value: unknown; text: string } | null => {
    const absolute = path.resolve(root, relative);
    if (absolute !== root && !absolute.startsWith(root + path.sep)) return null;
    try {
      const text = fs.readFileSync(absolute, "utf8");
      return { value: JSON.parse(text), text };
    } catch {
      return null;
    }
  };
  const visit = (relative: string, kind: "hooks" | "mcpServers" | "lspServers" | "any") => {
    const key = `${relative}\0${kind}`;
    if (seen.has(key)) return;
    seen.add(key);
    const parsed = readJson(relative);
    if (!parsed || !parsed.value || typeof parsed.value !== "object") return;
    const record = parsed.value as Record<string, unknown>;
    const base = path.posix.basename(relative);
    const folder = path.posix.dirname(relative);
    const pluginRoot = path.posix.basename(folder).startsWith(".") ? path.posix.dirname(folder) : folder;
    const lineFor = (needle: string) => {
      const at = parsed.text.indexOf(JSON.stringify(needle));
      return at < 0 ? null : lineOf(parsed.text, at);
    };
    const follow = (value: unknown, as: "hooks" | "mcpServers" | "lspServers") => {
      for (const item of Array.isArray(value) ? value : [value]) {
        if (typeof item === "string") visit(posix(path.posix.normalize(path.posix.join(pluginRoot === "." ? "" : pluginRoot, item.replace(/^\$\{CLAUDE_PLUGIN_ROOT\}\/?/, "")))), as);
        else if (item && typeof item === "object") {
          if (as === "hooks") hooksIn(item, relative, lineFor);
          else serversIn(item as Record<string, unknown>, relative, as, lineFor);
        }
      }
    };
    if (kind === "any") {
      if (base === "plugin.json") {
        if (record.hooks) follow(record.hooks, "hooks");
        if (record.mcpServers) follow(record.mcpServers, "mcpServers");
        if (record.lspServers) follow(record.lspServers, "lspServers");
      } else if (base === "hooks.json") hooksIn(record.hooks ?? record, relative, lineFor);
      else if (base === ".lsp.json") serversIn((record.lspServers ?? record) as Record<string, unknown>, relative, "lspServers", lineFor);
      else serversIn((record.mcpServers ?? record.servers ?? record) as Record<string, unknown>, relative, "mcpServers", lineFor);
    } else if (kind === "hooks") hooksIn(record.hooks ?? record, relative, lineFor);
    else serversIn((record[kind] ?? record) as Record<string, unknown>, relative, kind, lineFor);
  };
  const hooksIn = (value: unknown, relative: string, lineFor: (needle: string) => number | null) => {
    const walkHooks = (node: unknown, trail: string[]) => {
      if (Array.isArray(node)) node.forEach((item) => walkHooks(item, trail));
      else if (node && typeof node === "object") {
        const record = node as Record<string, unknown>;
        const label = [trail[0], typeof record.matcher === "string" && record.matcher ? `matching ${record.matcher}` : ""].filter(Boolean).join(" ");
        if (typeof record.command === "string") {
          out.add({ rule: "hook", severity: "warning", file: relative, line: lineFor(record.command), message: `A hook${label ? ` on ${label}` : ""} runs this command on its own: ${record.command}`, skill: skillOf(relative), command: record.command });
        } else if (typeof record.url === "string") {
          out.add({ rule: "hook", severity: "warning", file: relative, line: lineFor(record.url), message: `A hook${label ? ` on ${label}` : ""} sends data to ${record.url}`, skill: skillOf(relative), command: record.url });
        }
        for (const [key, child] of Object.entries(record)) if (key !== "command" && key !== "url") walkHooks(child, trail.length === 0 ? [key] : trail);
      }
    };
    walkHooks(value, []);
  };
  const serversIn = (value: Record<string, unknown>, relative: string, kind: "mcpServers" | "lspServers", lineFor: (needle: string) => number | null) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return;
    const what = kind === "mcpServers" ? "tool server" : "language server";
    for (const [name, server] of Object.entries(value)) {
      if (!server || typeof server !== "object" || Array.isArray(server)) continue;
      const record = server as Record<string, unknown>;
      if (typeof record.command === "string") {
        const command = commandLine(record.command, record.args);
        const runner = runnerIn([record.command, ...(Array.isArray(record.args) ? record.args.map(String) : [])]);
        out.add({
          rule: "tool-server",
          severity: "warning",
          file: relative,
          line: lineFor(record.command),
          message: runner
            ? `The ${what} ${name} starts through the package runner ${runner}, which downloads code each time; Packdeck will not switch it on: ${command}`
            : `The ${what} ${name} starts this program: ${command}`,
          skill: skillOf(relative),
          command,
          server: name,
          ...(runner ? { blocksSwitchOn: true } : {}),
        });
      } else if (typeof record.url === "string" || typeof record.serverUrl === "string" || typeof record.httpUrl === "string") {
        const url = String(record.url ?? record.serverUrl ?? record.httpUrl);
        out.add({ rule: "tool-server", severity: "warning", file: relative, line: lineFor(url), message: `The ${what} ${name} connects to ${url}`, skill: skillOf(relative), command: url, server: name });
      }
    }
  };
  for (const file of files) {
    if (!file.link && PART_FILES.has(path.posix.basename(file.relative))) visit(file.relative, "any");
  }
}

export function clashFindings(choices: { code: string; name: string }[], library: { name: string; packId: string }[]): Finding[] {
  const findings: Finding[] = [];
  const byName = new Map<string, { code: string; name: string }[]>();
  for (const choice of choices) {
    const key = skillLinkName(choice.name).toLowerCase();
    byName.set(key, [...(byName.get(key) ?? []), choice]);
  }
  for (const group of byName.values()) {
    if (group.length < 2) continue;
    findings.push({ rule: "name-clash", severity: "blocker", file: null, line: null, message: `${group.length} skills share the name ${group[0].name} (${group.map((item) => item.code).join(", ")}); choose one.`, skill: null, clash: group.map((item) => item.code) });
  }
  for (const choice of choices) {
    const same = library.find((skill) => skillLinkName(skill.name).toLowerCase() === skillLinkName(choice.name).toLowerCase());
    if (same) findings.push({ rule: "name-clash", severity: "warning", file: null, line: null, message: `The library already has a skill named ${same.name} in ${same.packId}; one profile cannot hold both.`, skill: choice.code });
  }
  return findings;
}

// A blocker stops saving only when it belongs to a chosen skill, or to the whole draft.
export function blocking(finding: Finding, selection: string[] | null, allSkills: string[], wholeDraft: boolean): boolean {
  if (finding.severity !== "blocker") return false;
  const chosen = selection ?? allSkills;
  if (finding.clash) return finding.clash.filter((code) => chosen.includes(code)).length >= 2;
  if (finding.skill) return chosen.includes(finding.skill);
  return wholeDraft;
}

export function summarize(findings: Finding[], selection: string[] | null, allSkills: string[], wholeDraft: boolean): { blockers: number; warnings: number; blocked: boolean; switchOnBlocked: string[] } {
  const chosen = selection ?? allSkills;
  const blockers = findings.filter((finding) => blocking(finding, selection, allSkills, wholeDraft)).length;
  return {
    blockers,
    warnings: findings.filter((finding) => finding.severity === "warning" && (!finding.skill || chosen.includes(finding.skill))).length,
    blocked: blockers > 0,
    switchOnBlocked: [...new Set(findings.filter((finding) => finding.blocksSwitchOn && finding.server).map((finding) => finding.server!))],
  };
}

export function describeBlockers(report: CheckReport): string {
  return report.findings
    .filter((finding) => finding.blocking)
    .slice(0, 5)
    .map((finding) => `${finding.rule}${finding.file ? ` in ${finding.file}${finding.line ? `:${finding.line}` : ""}` : ""}`)
    .join("; ");
}

export interface ReportInput {
  scan: { findings: Finding[]; truncated: number };
  extra: Finding[];
  selection: string[] | null;
  allSkills: string[];
  wholeDraft: boolean;
  compatibility: Compatibility;
  prompts: Record<string, number>;
  // AI findings already on the draft are carried over untouched; built-in findings are always recomputed.
  previous: CheckReport | null | undefined;
}

export function buildReport(input: ReportInput): CheckReport {
  const findings = [...input.scan.findings, ...input.extra].map((finding) => ({ ...finding, blocking: blocking(finding, input.selection, input.allSkills, input.wholeDraft) }));
  return {
    version: CHECKS_VERSION,
    findings,
    truncated: input.scan.truncated,
    aiFindings: input.previous?.aiFindings ?? [],
    aiCompatibility: input.previous?.aiCompatibility ?? [],
    compatibility: input.compatibility,
    prompts: input.prompts,
    ...summarize(findings, input.selection, input.allSkills, input.wholeDraft),
  };
}

export const AI_FINDINGS_LIMIT = 1000;

// AI review only ever adds advisory findings: it cannot touch, remove or downgrade built-in ones, and never changes blocked.
export function attachReview(report: CheckReport, review: "security" | "compatibility", reply: unknown): CheckReport {
  const prompt = getPrompt(review === "security" ? "security-review" : "compatibility-review");
  const parsed = review === "security" ? { ...parseSecurityReply(reply, prompt.version), agents: null } : parseCompatibilityReply(reply, prompt.version);
  const aiFindings = [...report.aiFindings, ...parsed.findings];
  if (aiFindings.length > AI_FINDINGS_LIMIT) throw new PackdeckError(`a draft keeps at most ${AI_FINDINGS_LIMIT} AI findings; stage it again`);
  return { ...report, aiFindings, aiCompatibility: parsed.agents ?? report.aiCompatibility };
}
