import fs from "node:fs";
import path from "node:path";
import { skillLinkName } from "./paths.ts";
import type { Compatibility, PartKind } from "./compatibility.ts";
import { readFrontMatter, type FrontMatterField } from "./front-matter.ts";
import { getPrompt } from "./prompts.ts";
import { parseCompatibilityReply, parseSecurityReply, reviewReply, type AiFinding, type CompatibilityNote } from "./replies.ts";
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
  // The nested skill a reference points into; the finding stops saving only while that skill is left out.
  needs?: string;
  command?: string;
  server?: string;
  blocksSwitchOn?: boolean;
  // The launch goes through a shell or script Packdeck cannot read.
  unverified?: boolean;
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

// Start offset of each line, so a match's line number is a binary search rather than a count from the start.
function lineStarts(text: string): number[] {
  const starts = [0];
  for (let at = text.indexOf("\n"); at !== -1; at = text.indexOf("\n", at + 1)) starts.push(at + 1);
  return starts;
}

function lineAt(starts: number[], index: number): number {
  let low = 0;
  let high = starts.length - 1;
  while (low < high) {
    const middle = (low + high + 1) >> 1;
    if (starts[middle] <= index) low = middle;
    else high = middle - 1;
  }
  return low + 1;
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

function broadTools(field: FrontMatterField): string[] {
  const tokens = field.list ?? field.value.match(/[A-Za-z_][\w.*-]*(?:\([^)]*\))?|\*/g) ?? [];
  return tokens.filter((token) => /^(?:\*|all|(?:Bash|PowerShell|Shell|Terminal|run_shell_command|shell)(?:\(\s*\*?(?::\s*\*)?\s*\))?|mcp__\*.*|mcp__[\w-]+__\*)$/i.test(token.trim()));
}

const SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh", "fish", "cmd", "pwsh", "powershell"]);
const OPAQUE_SCRIPT = /\.(?:sh|bash|bat|cmd|ps1|psm1)$/i;

function words(text: string): string[] {
  return (text.match(/"[^"]*"|'[^']*'|\S+/g) ?? []).map((word) => word.replace(/^(["'])(.*)\1$/, "$2"));
}

function programName(token: string): string {
  return path.basename(posix(token)).toLowerCase().replace(/\.(?:cmd|exe|bat|ps1)$/, "");
}

// Classifies a launch by its program and subcommand, never by its other arguments. A shell or env wrapper is
// followed into the command it runs; a script file, a variable or an encoded command cannot be read, so it is unverified.
function classifyLaunch(tokens: string[], depth = 0): { runner: string | null; unverified: boolean } {
  if (tokens.length === 0 || depth > 4) return { runner: null, unverified: true };
  const name = programName(tokens[0]);
  const rest = tokens.slice(1);
  if (RUNNERS.has(name)) return { runner: name, unverified: false };
  const pair = RUNNER_PAIRS.find(([first]) => first === name);
  if (pair) {
    const subcommand = rest.find((token) => !token.startsWith("-"))?.toLowerCase();
    return { runner: subcommand && pair[1].includes(subcommand) ? `${name} ${subcommand}` : null, unverified: false };
  }
  if (name === "env") {
    let at = 0;
    while (at < rest.length && (rest[at].startsWith("-") || /^[A-Za-z_]\w*=/.test(rest[at]))) at++;
    return classifyLaunch(rest.slice(at), depth + 1);
  }
  if (SHELLS.has(name)) {
    const inline = rest.findIndex((token) => /^(?:-[a-z]*c|\/[ck]|-command)$/i.test(token));
    const script = inline < 0 ? "" : rest.slice(inline + 1).join(" ").replaceAll("${CLAUDE_PLUGIN_ROOT}", "plugin-root");
    if (!script.trim() || /[`$%]/.test(script)) return { runner: null, unverified: true };
    let unverified = false;
    for (const part of script.split(/&&|\|\||[;|&\r\n]/)) {
      const inner = words(part);
      if (inner.length === 0) continue;
      const found = classifyLaunch(inner, depth + 1);
      if (found.runner) return found;
      unverified ||= found.unverified;
    }
    return { runner: null, unverified };
  }
  return { runner: null, unverified: OPAQUE_SCRIPT.test(tokens[0]) };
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
      else if (entry.isFile()) found.push({ relative, absolute, size: fs.lstatSync(absolute).size, link: false });
    }
  };
  visit(root);
  return found;
}

// True when the root is a link, or is reached from `within` through a linked folder.
function linkOnTheWay(root: string, within: string | undefined): boolean {
  if (fs.lstatSync(root).isSymbolicLink()) return true;
  if (!within) return false;
  const steps = path.relative(path.resolve(within), path.resolve(root)).split(path.sep).filter(Boolean);
  if (steps[0] === "..") return true;
  let current = path.resolve(within);
  for (const step of steps) {
    current = path.join(current, step);
    if (fs.lstatSync(current).isSymbolicLink()) return true;
  }
  return false;
}

function owner(relative: string, skills: ScanSkill[]): ScanSkill | null {
  let best: ScanSkill | null = null;
  for (const skill of skills) {
    const inside = skill.folder === "" || relative === skill.folder || relative.startsWith(skill.folder + "/");
    if (inside && (!best || skill.folder.length > best.folder.length)) best = skill;
  }
  return best;
}

interface Sink {
  add(finding: Finding): void;
}

export class Collector implements Sink {
  findings: Finding[] = [];
  truncated = 0;
  // Kept apart from findings, so no display cap can drop a switch-on restriction or a part.
  switchOnBlocked = new Set<string>();
  parts = new Set<PartKind>();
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

export interface ScanResult {
  findings: Finding[];
  truncated: number;
  switchOnBlocked: string[];
  parts: PartKind[];
}

export interface ScanOptions {
  // Paths Git recorded as links, which a checkout writes as plain files.
  links?: string[];
  // Plugin manifests and configs are read from files under `under` and from the manifests in `also`.
  parts?: { under: string; also: string[] };
  // Shared by several scans that make one report, so they share one budget.
  out?: Collector;
  // Put before every file label when several roots make one report.
  prefix?: string;
  // The folder the root must sit in without passing through a link.
  within?: string;
}

const UTF8 = new TextDecoder("utf-8", { fatal: true });

// Scans a tree without running anything in it. Each file is read once, only when it is a regular file within
// the size limit; plugin configs are parsed from those same reads. A finding names its file, line and skill
// when it has one.
export function scanTree(root: string, skills: ScanSkill[], options: ScanOptions = {}): ScanResult {
  const out = options.out ?? new Collector();
  const prefix = options.prefix ?? "";
  const label = (file: string) => (file === "." ? prefix.replace(/\/$/, "") || "." : prefix + file);
  const sink: Sink = { add: (finding) => out.add(prefix && finding.file !== null ? { ...finding, file: label(finding.file) } : finding) };
  const skillOf = (relative: string) => owner(relative, skills)?.key ?? null;
  const rootLinked = linkOnTheWay(root, options.within);
  const files = rootLinked ? [] : walk(root);
  const links = new Set([...(options.links ?? []).map(posix), ...files.filter((file) => file.link).map((file) => file.relative)]);
  if (rootLinked) links.add(".");
  for (const link of links) {
    sink.add({ rule: "link", severity: "blocker", file: link, line: null, message: "Links are not allowed; the file could point anywhere on this computer.", skill: skillOf(link) });
  }
  const texts = new Map<string, string>();
  const skillBytes = new Map<string, number>();
  for (const file of files) {
    if (file.link) continue;
    const skill = skillOf(file.relative);
    if (skill) skillBytes.set(skill, (skillBytes.get(skill) ?? 0) + file.size);
    const base = path.posix.basename(file.relative);
    const isSkillMd = base === "SKILL.md";
    if (file.size > LIMITS.fileBytes) {
      sink.add({ rule: "oversize", severity: "blocker", file: file.relative, line: null, message: `The file is ${file.size} bytes; the limit is ${LIMITS.fileBytes}.`, skill });
      continue;
    }
    if (isSkillMd && file.size > LIMITS.skillMdBytes) {
      sink.add({ rule: "oversize", severity: "blocker", file: file.relative, line: null, message: `SKILL.md is ${file.size} bytes; the limit is ${LIMITS.skillMdBytes}.`, skill });
    }
    const bytes = fs.readFileSync(file.absolute);
    const program = programKind(bytes);
    if (program) {
      sink.add({ rule: "program-file", severity: "blocker", file: file.relative, line: null, message: `The file is ${program}.`, skill });
      continue;
    }
    const instruction = INSTRUCTION.test(base);
    let text: string | null = null;
    if (instruction) {
      try {
        text = bytes.includes(0) ? null : UTF8.decode(bytes);
      } catch {
        text = null;
      }
      if (text === null) {
        sink.add({ rule: "unreadable", severity: "blocker", file: file.relative, line: null, message: "The file is named as Markdown or text but is not UTF-8 text, so its instructions cannot be checked.", skill });
        continue;
      }
    } else if (!bytes.subarray(0, 8192).includes(0)) {
      text = bytes.toString("utf8");
    }
    const shebang = text !== null && text.startsWith("#!");
    if (SCRIPT.test(base) || shebang) {
      sink.add({ rule: "script", severity: "warning", file: file.relative, line: shebang ? 1 : null, message: "The file is a script an agent could run.", skill });
    }
    if (text === null) continue;
    if (base.toLowerCase().endsWith(".json")) texts.set(file.relative, text);
    scanText(sink, file.relative, text, instruction, skill, skills);
    if (isSkillMd) checkSkillMd(sink, file.relative, text, skills.find((item) => item.key === skill && (item.folder === "" ? file.relative === "SKILL.md" : file.relative === `${item.folder}/SKILL.md`)) ?? null);
  }
  for (const [skill, total] of skillBytes) {
    if (total > LIMITS.skillBytes) sink.add({ rule: "oversize", severity: "blocker", file: skills.find((item) => item.key === skill)!.folder || ".", line: null, message: `The skill holds ${total} bytes; the limit is ${LIMITS.skillBytes}.`, skill });
  }
  scanPluginParts(sink, out, texts, files.filter((file) => !file.link).map((file) => file.relative), skillOf, options.parts);
  return { findings: out.findings, truncated: out.truncated, switchOnBlocked: [...out.switchOnBlocked], parts: [...out.parts] };
}

// Local files an instruction relies on: Markdown link and image targets, HTML src and href values, and an
// inline-code file path that starts with ../ (any other ../ in prose or a shell command is a working-folder path).
const REFERENCE = /\]\(\s*<?([^\s)>]+)|\b(?:src|href)\s*=\s*["']([^"']+)|`((?:\.\.[\\/])+[\w./\\-]*\w\.\w+)`/g;

function localTarget(named: string): string | null {
  if (/^(?:[a-z][a-z0-9+.-]*:|#|\/|\\|\{\{)/i.test(named)) return null;
  const bare = named.replace(/[?#].*$/, "");
  if (!bare) return null;
  try {
    return posix(decodeURIComponent(bare));
  } catch {
    return posix(bare);
  }
}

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

function scanText(out: Sink, relative: string, text: string, instruction: boolean, skill: string | null, skills: ScanSkill[]): void {
  const lines = text.split("\n");
  const own = skills.find((item) => item.key === skill) ?? null;
  const prerequisiteLines = new Set<number>();
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    const at = index + 1;
    if (instruction) {
      const visible = index === 0 && line.charCodeAt(0) === 0xfeff ? line.slice(1) : line;
      for (const [pattern, label] of HIDDEN) {
        const match = pattern.exec(visible);
        if (match) out.add({ rule: "hidden-character", severity: "blocker", file: relative, line: at, message: `Line ${at} holds ${label} (${codePoint(match[0])}) that changes what a reader sees.`, skill });
      }
      const bypass = APPROVAL_BYPASS.exec(line);
      if (bypass) out.add({ rule: "approval-bypass", severity: "warning", file: relative, line: at, message: `Wording tells an agent to skip approval or hide what it does: "${around(line, bypass)}"`, skill });
      if (own) {
        for (const reference of line.matchAll(REFERENCE)) {
          const named = reference[1] ?? reference[2] ?? reference[3];
          const local = localTarget(named);
          if (local === null) continue;
          const target = path.posix.normalize(path.posix.join(path.posix.dirname(relative), local));
          const inside = own.folder === "" ? target !== ".." && !target.startsWith("../") : target === own.folder || target.startsWith(own.folder + "/");
          if (!inside) {
            out.add({ rule: "outside-skill", severity: "blocker", file: relative, line: at, message: `Line ${at} refers to ${named}, which is outside the skill and is not saved with it.`, skill });
            continue;
          }
          const holder = owner(target, skills);
          if (holder && holder.key !== own.key) {
            out.add({ rule: "outside-skill", severity: "blocker", file: relative, line: at, message: `Line ${at} refers to ${named}, which belongs to the skill in ${holder.folder} and is saved only when that skill is chosen too.`, skill, needs: holder.key });
          }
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
    const starts = lineStarts(text);
    for (const comment of text.matchAll(/<!--([\s\S]*?)(?:-->|$)/g)) {
      const at = lineAt(starts, comment.index!);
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

function checkSkillMd(out: Sink, relative: string, text: string, skill: ScanSkill | null): void {
  const key = skill?.key ?? null;
  const front = readFrontMatter(text);
  const add = (rule: string, line: number | null, message: string) => out.add({ rule, severity: "blocker", file: relative, line, message, skill: key });
  if (!front.present) {
    add("skill-frontmatter", 1, "SKILL.md must start with front matter holding name and description.");
    return;
  }
  const name = front.fields.get("name");
  if (!name || !name.value) add("skill-name", name?.line ?? 1, "SKILL.md needs a name.");
  else if (!name.text) add("skill-name", name.line, "The name must be text, not a list, mapping, number or true/false.");
  else {
    const length = [...name.value].length;
    if (length > LIMITS.nameChars) add("skill-name", name.line, `The name is ${length} characters; the limit is ${LIMITS.nameChars}.`);
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name.value)) add("skill-name", name.line, `The name "${excerpt(name.value)}" may hold only lowercase letters, digits and single hyphens, and cannot start or end with a hyphen.`);
    if (skill?.folderName && name.value !== skill.folderName) add("skill-name", name.line, `The name "${excerpt(name.value)}" must match its folder "${skill.folderName}".`);
  }
  const description = front.fields.get("description");
  if (description && !description.text) add("skill-description", description.line, "The description must be text, not a list, mapping, number or true/false.");
  else if (!description || !description.value.trim()) add("skill-description", description?.line ?? 1, "SKILL.md needs a description.");
  else {
    const length = [...description.value].length;
    if (length > LIMITS.descriptionChars) add("skill-description", description.line, `The description is ${length} characters; the limit is ${LIMITS.descriptionChars}.`);
  }
}

const PART_FILES = new Set([".mcp.json", "mcp.json", "mcp_config.json", ".lsp.json", "hooks.json", "plugin.json"]);
// Configs a plugin loads from its root without naming them in plugin.json.
const CONVENTIONAL: [string, "hooks" | "mcpServers" | "lspServers"][] = [[".mcp.json", "mcpServers"], [".lsp.json", "lspServers"], ["hooks/hooks.json", "hooks"]];
const HOOK_LIMITS = { depth: 12, nodes: 5000 };

type ConfigKind = "hooks" | "mcpServers" | "lspServers" | "any";

function scanPluginParts(sink: Sink, out: Collector, texts: Map<string, string>, inventory: string[], skillOf: (relative: string) => string | null, scope: ScanOptions["parts"]): void {
  const seen = new Set<string>();
  const resolve = (base: string, item: string) => path.posix.normalize(path.posix.join(base === "." ? "" : base, posix(item).replace(/^\$\{CLAUDE_PLUGIN_ROOT\}\/?/, "")));
  const holdsFiles = (target: string) => target !== ".." && !target.startsWith("../") && inventory.some((file) => file === target || file.startsWith(target === "." ? "" : target + "/"));
  const visit = (relative: string, kind: ConfigKind) => {
    if (seen.has(relative)) return;
    seen.add(relative);
    const text = texts.get(relative);
    if (text === undefined) return;
    let value: unknown;
    try {
      value = JSON.parse(text);
    } catch {
      return;
    }
    if (!value || typeof value !== "object" || Array.isArray(value)) return;
    const record = value as Record<string, unknown>;
    const base = path.posix.basename(relative);
    const folder = path.posix.dirname(relative);
    const pluginRoot = path.posix.basename(folder).startsWith(".") ? path.posix.dirname(folder) : folder;
    const starts = lineStarts(text);
    const lineFor = (needle: string) => {
      const at = text.indexOf(JSON.stringify(needle));
      return at < 0 ? null : lineAt(starts, at);
    };
    const follow = (declared: unknown, as: Exclude<ConfigKind, "any">) => {
      for (const item of Array.isArray(declared) ? declared : [declared]) {
        if (typeof item === "string" && item.trim()) visit(resolve(pluginRoot, item), as);
        else if (item && typeof item === "object") {
          if (as === "hooks") hooksIn(item, relative, lineFor);
          else serversIn(item as Record<string, unknown>, relative, as, lineFor);
        }
      }
    };
    if (kind === "any" && base === "plugin.json") {
      for (const part of ["commands", "agents"] as const) {
        const declared = record[part];
        const inline = Boolean(declared) && typeof declared === "object" && !Array.isArray(declared) && Object.keys(declared as object).length > 0;
        const named = (Array.isArray(declared) ? declared : [declared]).filter((item): item is string => typeof item === "string" && item.trim() !== "").map((item) => resolve(pluginRoot, item));
        if (inline || [...named, resolve(pluginRoot, part)].some(holdsFiles)) out.parts.add(part);
      }
      if (record.hooks) follow(record.hooks, "hooks");
      if (record.mcpServers) follow(record.mcpServers, "mcpServers");
      if (record.lspServers) follow(record.lspServers, "lspServers");
      for (const [file, as] of CONVENTIONAL) visit(resolve(pluginRoot, file), as);
      return;
    }
    const as = kind !== "any" ? kind : base === "hooks.json" ? "hooks" : base === ".lsp.json" ? "lspServers" : "mcpServers";
    if (as === "hooks") hooksIn(record.hooks ?? record, relative, lineFor);
    else serversIn((record[as] ?? (as === "mcpServers" ? record.servers : undefined) ?? record) as Record<string, unknown>, relative, as, lineFor);
  };
  const hooksIn = (value: unknown, relative: string, lineFor: (needle: string) => number | null) => {
    let nodes = 0;
    let stopped = false;
    const walkHooks = (node: unknown, trail: string[], depth: number) => {
      if (depth > HOOK_LIMITS.depth || ++nodes > HOOK_LIMITS.nodes) {
        if (!stopped) out.truncated++;
        stopped = true;
        return;
      }
      if (Array.isArray(node)) node.forEach((item) => walkHooks(item, trail, depth + 1));
      else if (node && typeof node === "object") {
        const record = node as Record<string, unknown>;
        const label = [trail[0], typeof record.matcher === "string" && record.matcher ? `matching ${record.matcher}` : ""].filter(Boolean).join(" ");
        if (typeof record.command === "string" && record.command.trim()) {
          out.parts.add("hooks");
          sink.add({ rule: "hook", severity: "warning", file: relative, line: lineFor(record.command), message: `A hook${label ? ` on ${label}` : ""} runs this command on its own: ${record.command}`, skill: skillOf(relative), command: record.command });
        } else if (typeof record.url === "string" && record.url.trim()) {
          out.parts.add("hooks");
          sink.add({ rule: "hook", severity: "warning", file: relative, line: lineFor(record.url), message: `A hook${label ? ` on ${label}` : ""} sends data to ${record.url}`, skill: skillOf(relative), command: record.url });
        }
        for (const [key, child] of Object.entries(record)) if (key !== "command" && key !== "url") walkHooks(child, trail.length === 0 ? [key] : trail, depth + 1);
      }
    };
    walkHooks(value, [], 0);
  };
  const serversIn = (value: Record<string, unknown>, relative: string, kind: "mcpServers" | "lspServers", lineFor: (needle: string) => number | null) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return;
    const what = kind === "mcpServers" ? "tool server" : "language server";
    for (const [name, server] of Object.entries(value)) {
      if (!server || typeof server !== "object" || Array.isArray(server)) continue;
      const record = server as Record<string, unknown>;
      if (typeof record.command === "string" && record.command.trim()) {
        const args = Array.isArray(record.args) ? record.args.map(String) : [];
        const command = commandLine(record.command, record.args);
        // A command with no args may hold the whole line; a program path with spaces always comes with args or alone.
        const launch = classifyLaunch(args.length === 0 && /\s/.test(record.command.trim()) ? words(record.command) : [record.command, ...args]);
        const restricted = Boolean(launch.runner) || launch.unverified;
        out.parts.add(kind);
        if (restricted) out.switchOnBlocked.add(name);
        sink.add({
          rule: "tool-server",
          severity: "warning",
          file: relative,
          line: lineFor(record.command),
          message: launch.runner
            ? `The ${what} ${name} starts through the package runner ${launch.runner}, which downloads code each time; Packdeck will not switch it on: ${command}`
            : launch.unverified
              ? `The ${what} ${name} starts through a shell or script Packdeck cannot read, so it cannot rule out a package runner and will not switch it on: ${command}`
              : `The ${what} ${name} starts this program: ${command}`,
          skill: skillOf(relative),
          command,
          server: name,
          ...(restricted ? { blocksSwitchOn: true } : {}),
          ...(launch.unverified ? { unverified: true } : {}),
        });
      } else if (typeof record.url === "string" || typeof record.serverUrl === "string" || typeof record.httpUrl === "string") {
        const url = String(record.url ?? record.serverUrl ?? record.httpUrl);
        out.parts.add(kind);
        sink.add({ rule: "tool-server", severity: "warning", file: relative, line: lineFor(url), message: `The ${what} ${name} connects to ${url}`, skill: skillOf(relative), command: url, server: name });
      }
    }
  };
  const under = scope?.under ? posix(scope.under).replace(/\/+$/, "") : "";
  const entries = [...texts.keys()].filter((file) => PART_FILES.has(path.posix.basename(file)) && (!under || file === under || file.startsWith(under + "/")));
  for (const file of [...new Set([...entries, ...(scope?.also ?? []).map(posix)])].sort()) visit(file, "any");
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

// A blocker stops saving when Save keeps its file, when it belongs to a chosen skill, or when two chosen skills clash.
// A reference into a nested skill stops saving only while that nested skill is left out.
export function blocking(finding: Finding, selection: string[] | null, allSkills: string[], kept: ReadonlySet<string>): boolean {
  if (finding.severity !== "blocker") return false;
  const chosen = selection ?? allSkills;
  if (finding.clash) return finding.clash.filter((code) => chosen.includes(code)).length >= 2;
  if (finding.file !== null && kept.has(finding.file)) return true;
  if (finding.skill) return chosen.includes(finding.skill) && !(finding.needs && chosen.includes(finding.needs));
  return false;
}

export function describeBlockers(report: CheckReport): string {
  return report.findings
    .filter((finding) => finding.blocking)
    .slice(0, 5)
    .map((finding) => `${finding.rule}${finding.file ? ` in ${finding.file}${finding.line ? `:${finding.line}` : ""}` : ""}`)
    .join("; ");
}

export interface ReportInput {
  scan: ScanResult;
  extra: Finding[];
  selection: string[] | null;
  allSkills: string[];
  // Files Save keeps whatever the selection: a blocker in one of them always stops saving.
  kept: ReadonlySet<string>;
  compatibility: Compatibility;
  prompts: Record<string, number>;
  // AI findings already on the draft are carried over untouched; built-in findings are always recomputed.
  previous: CheckReport | null | undefined;
}

export function buildReport(input: ReportInput): CheckReport {
  const chosen = input.selection ?? input.allSkills;
  const findings = [...input.scan.findings, ...input.extra].map((finding) => ({ ...finding, blocking: blocking(finding, input.selection, input.allSkills, input.kept) }));
  const blockers = findings.filter((finding) => finding.blocking).length;
  return {
    version: CHECKS_VERSION,
    findings,
    truncated: input.scan.truncated,
    aiFindings: input.previous?.aiFindings ?? [],
    aiCompatibility: input.previous?.aiCompatibility ?? [],
    compatibility: input.compatibility,
    prompts: input.prompts,
    blockers,
    warnings: findings.filter((finding) => finding.severity === "warning" && (!finding.skill || chosen.includes(finding.skill))).length,
    blocked: blockers > 0,
    switchOnBlocked: input.scan.switchOnBlocked,
  };
}

export const AI_FINDINGS_LIMIT = 1000;

// AI review only ever adds advisory findings: it cannot touch, remove or downgrade built-in ones, and never changes blocked.
// Every caller's reply passes the same byte cap here, whether it arrives as text, bytes or a parsed object.
export function attachReview(report: CheckReport, review: "security" | "compatibility", reply: unknown): CheckReport {
  const prompt = getPrompt(review === "security" ? "security-review" : "compatibility-review");
  const value = reviewReply(reply);
  const parsed = review === "security" ? { ...parseSecurityReply(value, prompt.version), agents: null } : parseCompatibilityReply(value, prompt.version);
  const aiFindings = [...report.aiFindings, ...parsed.findings];
  if (aiFindings.length > AI_FINDINGS_LIMIT) throw new PackdeckError(`a draft keeps at most ${AI_FINDINGS_LIMIT} AI findings; stage it again`);
  return { ...report, aiFindings, aiCompatibility: parsed.agents ?? report.aiCompatibility };
}
