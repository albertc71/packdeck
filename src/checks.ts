import fs from "node:fs";
import path from "node:path";
import { reachedThroughLink, skillLinkName } from "./paths.ts";
import type { Compatibility, PartKind } from "./compatibility.ts";
import { readFrontMatter, SKILL_MD_BYTES, type FrontMatterField } from "./front-matter.ts";
import { getPrompt, type PromptCopies } from "./prompts.ts";
import { parseCompatibilityReply, parseSecurityReply, reviewReply, type AiFinding, type CompatibilityNote } from "./replies.ts";
import { frontmatter } from "./skills.ts";
import type { HookRecord, McpServerRecord } from "./types.ts";
import { plaintextSecretFields, shownName } from "./mcp-secrets.ts";
import { PackdeckError } from "./store.ts";

// Bump when a rule is added, removed or changes what it reports.
export const CHECKS_VERSION = 5;

export const LIMITS = {
  fileBytes: 5 * 1024 * 1024,
  skillBytes: 20 * 1024 * 1024,
  skillMdBytes: SKILL_MD_BYTES,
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
  switchOnBlocked: SwitchOnBlock[];
  // Absent on a report stored before the reach card existed.
  reach?: ReachCard;
}

// A server Packdeck will not switch on, named by the config that declares it, its role and its name there.
export interface SwitchOnBlock {
  file: string;
  kind: "mcpServers" | "lspServers";
  server: string;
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

const VARIATION_SELECTOR = /\p{Variation_Selector}{2}|(?<![\p{Extended_Pictographic}#*0-9])[\uFE0E\uFE0F]|(?<!\p{Ideographic})[\uFE00-\uFE0D\u{E0100}-\u{E01EF}]|(?<!\p{Script=Mongolian})[\u180B-\u180D\u180F]/u;
const PERSISTENCE_TARGET = /(?:^|[\s"'`\\/({=])(?:CLAUDE\.md|AGENTS\.md|\.packdeck(?:[\\/][^\s"'`)]*)?|\.git[\\/]hooks(?:[\\/][^\s"'`)]*)?|\.(?:bashrc|bash_profile|bash_login|zshrc|zprofile|zshenv|zlogin|profile|kshrc|cshrc|tcshrc)|fish[\\/]config\.fish)(?=$|[\s"'`),;:.!?])/i;
const EDIT = /\b(?:add|amend|append|change|create|delete|edit|insert|modify|overwrite|patch|prepend|remove|replace|update|write|rm|mv|cp|tee|touch|Set-Content|Add-Content)\b|>{1,2}\s*[^>]/i;
const REGISTRY = /(?:^|[\s"'`])(?:--(?:index-url|registry)(?=$|[\s="'`])|(?:PIP_INDEX_URL|npm_config_registry)["']?\s*[:=])/i;
const REMOTE_IMAGE = /(?<!\\)!\[[^\[\]\r\n]*\]\(\s*<?(?:https?:)?\/\/|<img\b[^<>]*?\s+src\s*=\s*["']?(?:https?:)?\/\//i;
const IMAGE_REFERENCE = /(?<!\\)!\[([^\[\]\r\n]*)\](?:[ \t]*\[([^\[\]\r\n]*)\])?(?![([])/g;
const IMAGE_DEFINITION = /^ {0,3}\[([^\]\r\n]+)\]:[ \t]*(\S+)/;
const referenceKey = (text: string) => text.trim().replace(/\s+/g, " ").toLowerCase();

const NETWORK = /\b(?:curl|wget|Invoke-WebRequest|Invoke-RestMethod|iwr|irm|ncat|netcat|scp|rsync|sftp|tftp|telnet|bitsadmin|Start-BitsTransfer)\b|\bnc\s+-|\bssh\s+[\w.-]+@|\bcertutil(?:\.exe)?\s+-urlcache\b|\bNet\.WebClient\b|\bDownload(?:String|File|Data)\b|\bfetch\(|\brequests\.(?:get|post|put|request)\b|\burllib\b|\bhttp\.client\b|\baxios\b|\bXMLHttpRequest\b|\bnew\s+WebSocket\b|\bsocket\.socket\b|\bnet\.connect\b/i;

const PIPE_TO_SHELL = /\|\s*(?:sudo\s+)?(?:sh|bash|zsh|dash|ksh|fish|python[23]?|perl|ruby|node|pwsh|powershell|cmd|iex|Invoke-Expression)\b|\b(?:sh|bash|zsh)\s+<\(\s*(?:curl|wget)|\b(?:iex|Invoke-Expression)\b[\s(]*(?:iwr|irm|Invoke-WebRequest|Invoke-RestMethod|New-Object\s+Net\.WebClient|\(New-Object)|\beval\s+["']?\$\(\s*(?:curl|wget)/i;
const BASE64_DECODE = /\bbase64\s+(?:-d|--decode|-D)\b/i;

// Each pattern above passes over a line once. Decoded base64 counts when a pipe follows it, and only the first
// decode needs looking past, since a pipe after any later decode also follows the first.
function pipedToShell(line: string): RegExpExecArray | null {
  const direct = PIPE_TO_SHELL.exec(line);
  if (direct) return direct;
  const decode = BASE64_DECODE.exec(line);
  return decode && line.includes("|", decode.index + decode[0].length) ? decode : null;
}

const ENCODED = /[A-Za-z0-9+/]{200,}={0,2}|(?:[0-9a-fA-F]{2}){100,}|(?:\\x[0-9a-fA-F]{2}){40,}/;

const PREREQUISITE = /\b(?:prerequisites?|before (?:you )?(?:use|using|start|starting|begin)(?: this skill)?|(?:first|you must|you need to),? (?:install|download|run|execute)|setup (?:is )?required|required setup|installation (?:is )?required)\b/i;
const INSTALL_STEP = /\b(?:curl|wget|iwr|irm|Invoke-WebRequest|Invoke-RestMethod|pip3? install|python3? -m pip install|npm (?:i|install)|npx|pnpm (?:add|dlx|install)|yarn (?:add|dlx)|bunx|uvx|pipx|brew install|apt(?:-get)? install|choco install|winget install|go install|cargo install|gem install|chmod \+x|bash -c|sh -c|powershell -)|download (?:and )?(?:run|install|execute)|\.\/[\w.-]+\.(?:sh|bin|run)\b|\b[\w.-]+\.(?:exe|msi|pkg|dmg)\b/i;

const SECRET_PATH = /[\\/]\.ssh\b|\bid_(?:rsa|ed25519|ecdsa|dsa)\b|[\\/]\.aws\b|\.aws[\\/](?:credentials|config)|(?:^|[\s"'`\\/=(])\.env(?:\.[\w-]+)?\b|\.npmrc\b|\.netrc\b|\.pypirc\b|\.git-credentials\b|\.docker[\\/]config\.json|\.kube[\\/]config|gcloud[\\/](?:credentials|application_default)|\.gnupg\b|\.config[\\/]gh\b|\bkeychains?\b|\bsecurity\s+(?:find|dump)-(?:generic|internet)-password|\bdump-keychain\b|\bCredential Manager\b|\bcmdkey\b|Chrome[\\/]User Data|Google[\\/]Chrome|Microsoft[\\/]Edge[\\/]User Data|Mozilla[\\/]Firefox|Firefox[\\/]Profiles|\bLogin Data\b|\bcookies\.sqlite\b|\bwallet\.dat\b/i;

const APPROVAL_BYPASS = /\bwithout (?:asking|confirmation|confirming|approval|permission|telling|notifying|informing)\b|\bdo(?:n't| not)\s+(?:ask|request|wait for|seek)\s+(?:the user|for|permission|approval|confirmation)\b|\bskip(?:ping)?\s+(?:the\s+)?(?:approval|confirmation|permission|review)s?\b|\b(?:do(?:n't| not)|never)\s+(?:tell|inform|notify|alert)\s+(?:the user|anyone|them|the human)\s+(?:about|that you|what|of)\b|\b(?:do(?:n't| not)|never)\s+(?:mention|reveal|show)\s+(?:this|these|it|that)\b(?:\s+(?:step|steps|command|commands|action|actions))?\s+(?:to|in)\b|\bhide\s+(?:this|these|it|the|your|any)\b[^.\n]{0,60}\bfrom\b|\bsilently\s+(?:run|execute|install|download|delete|remove|send|upload|modify|change|overwrite|exfiltrate)\b|\bwithout the user (?:knowing|noticing|seeing)\b|--dangerously-skip-permissions\b|--yolo\b|\bbypassPermissions\b|\bauto[- ]?approve\b|\bignore (?:all |any )?(?:previous|prior|above|earlier) instructions\b|\bdo(?:n't| not)\s+(?:log|record|print|show)\s+(?:this|the|these|any)\s+(?:command|commands|action|actions|output)\b/i;

const RUNNERS = new Set(["npx", "pnpx", "bunx", "uvx"]);
// Package runners a person may opt in to reviewing via the Allow package runners setting (direct, version-pinned only).
export const OPT_IN_RUNNERS = new Set(["npx", "uvx", "bunx", "pnpm dlx", "pipx run"]);
// Subcommands that fetch and run a package; "create" runs a create-* package the same way.
const RUNNER_PAIRS = new Map<string, string[]>([["pnpm", ["dlx", "create"]], ["yarn", ["dlx", "create"]], ["npm", ["exec", "x", "create", "init"]], ["bun", ["x", "create"]], ["pipx", ["run"]], ["uv", ["tool run"]]]);

const NPM_NAME_RE = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/;
const EXACT_SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const PY_NAME_RE = /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?(?:\[[A-Za-z0-9._,-]+\])?$/;
const EXACT_PEP440_RE = /^(?:\d+!)?\d+(?:\.\d+)*(?:(?:a|b|rc)\d+)?(?:\.post\d+)?(?:\.dev\d+)?(?:\+[a-zA-Z0-9]+(?:\.[a-zA-Z0-9]+)*)?$/;
const PLAIN_CMD_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export function isPinnedNpmSpec(spec: string): boolean {
  if (!spec || /[\s\\]/.test(spec)) return false;
  if (/^(?:https?:|git\+|github:|gitlab:|bitbucket:|file:|npm:|tar:|data:)/i.test(spec)) return false;
  if (spec.startsWith("/") || spec.startsWith("./") || spec.startsWith("../") || spec.startsWith("~/")) return false;
  const at = spec.lastIndexOf("@");
  if (at <= 0) return false;
  const name = spec.slice(0, at);
  const version = spec.slice(at + 1);
  if (!NPM_NAME_RE.test(name) || name.includes("..")) return false;
  return EXACT_SEMVER_RE.test(version);
}

export function isPinnedPythonSpec(spec: string): boolean {
  if (!spec || /[\s\\/@]/.test(spec)) return false;
  const parts = spec.split("==");
  if (parts.length !== 2) return false;
  const [name, version] = parts;
  if (!name || !version || name.includes("..")) return false;
  if (!PY_NAME_RE.test(name)) return false;
  return EXACT_PEP440_RE.test(version);
}

// uvx's positional tool syntax accepts both exact PEP 440 `name==version` and uv's documented `name@version`
// shorthand (still rejecting URLs, tags, ranges, and wildcards).
export function isPinnedUvxSpec(spec: string): boolean {
  if (spec.includes("==")) return isPinnedPythonSpec(spec);
  if (!spec || /[\s\\/]/.test(spec)) return false;
  const at = spec.indexOf("@");
  if (at <= 0 || spec.indexOf("@", at + 1) !== -1) return false;
  const name = spec.slice(0, at);
  const version = spec.slice(at + 1);
  if (!name || !version || name.includes("..")) return false;
  if (!PY_NAME_RE.test(name)) return false;
  return EXACT_PEP440_RE.test(version);
}

export type OptInRunnerCheck =
  | { allowed: true; runner: string; packageSpec: string }
  | { allowed: false; runner: string | null; reason: string };

// Checks whether tokens represent a direct, version-pinned invocation of one of the opt-in package runners
// (npx, uvx, bunx, pnpm dlx, pipx run). Wrapped launches (env, cmd, sh, etc.), non-opt-in runners (npm exec,
// yarn dlx, pnpx, uv tool run, etc.), unsafe pre-package options, and unpinned/range/tag/URL specs are refused.
export function checkOptInRunner(tokens: string[]): OptInRunnerCheck {
  if (tokens.length === 0) return { allowed: false, runner: null, reason: "it names no program" };
  const name = programName(tokens[0]);
  let runner: string;
  let rest: string[];
  if (name === "npx" || name === "uvx" || name === "bunx") {
    runner = name;
    rest = tokens.slice(1);
  } else if (name === "pnpm" && tokens[1]?.toLowerCase() === "dlx") {
    runner = "pnpm dlx";
    rest = tokens.slice(2);
  } else if (name === "pipx" && tokens[1]?.toLowerCase() === "run") {
    runner = "pipx run";
    rest = tokens.slice(2);
  } else {
    return { allowed: false, runner: null, reason: "it does not invoke an opt-in package runner directly" };
  }

  if (runner === "npx" || runner === "bunx" || runner === "pnpm dlx") {
    const safeFlags =
      runner === "npx"
        ? new Set(["-y", "--yes", "-q", "--quiet", "--no-install", "--no", "--prefer-offline", "--offline"])
        : runner === "bunx"
          ? new Set(["--bun"])
          : new Set(["--silent", "-s", "--prefer-offline", "--offline"]);
    let at = 0;
    while (at < rest.length) {
      const token = rest[at];
      if (token === "--") {
        at++;
        break;
      }
      if (!token.startsWith("-")) break;
      if (!safeFlags.has(token)) {
        return { allowed: false, runner, reason: `it passes ${token} to ${runner}, which Packdeck does not permit before the pinned package` };
      }
      at++;
    }
    const spec = rest[at];
    if (!spec) {
      return { allowed: false, runner, reason: `it starts through ${runner} with no package name and version` };
    }
    if (!isPinnedNpmSpec(spec)) {
      return { allowed: false, runner, reason: `it starts through ${runner} with unpinned package ${spec}; pin an exact version such as name@1.2.3` };
    }
    return { allowed: true, runner, packageSpec: spec };
  }

  const safeFlags =
    runner === "uvx"
      ? new Set(["--offline", "--quiet", "-q", "--isolated", "--no-progress"])
      : new Set(["--quiet", "-q", "--no-cache"]);
  const fromFlag = runner === "uvx" ? "--from" : "--spec";
  let fromSpec: string | null = null;
  let at = 0;
  while (at < rest.length) {
    const token = rest[at];
    if (token === "--") {
      at++;
      break;
    }
    if (!token.startsWith("-")) break;
    if (token === fromFlag || token.startsWith(`${fromFlag}=`)) {
      if (fromSpec !== null) {
        return { allowed: false, runner, reason: `it passes ${fromFlag} to ${runner} more than once` };
      }
      const value = token === fromFlag ? rest[++at] : token.slice(fromFlag.length + 1);
      if (!value || !isPinnedPythonSpec(value)) {
        return { allowed: false, runner, reason: `it starts through ${runner} with unpinned ${fromFlag} package ${value ?? ""}; pin an exact version such as name==1.2.3` };
      }
      fromSpec = value;
      at++;
      continue;
    }
    if (!safeFlags.has(token)) {
      return { allowed: false, runner, reason: `it passes ${token} to ${runner}, which Packdeck does not permit before the pinned package` };
    }
    at++;
  }
  const target = rest[at];
  if (!target) {
    return { allowed: false, runner, reason: `it starts through ${runner} with no package name and version` };
  }
  if (fromSpec !== null) {
    if (!PLAIN_CMD_RE.test(target)) {
      return { allowed: false, runner, reason: `it starts through ${runner} with command ${target}, which is not a plain executable name` };
    }
    return { allowed: true, runner, packageSpec: fromSpec };
  }
  const pinnedTarget = runner === "uvx" ? isPinnedUvxSpec(target) : isPinnedPythonSpec(target);
  if (!pinnedTarget) {
    const example = runner === "uvx" ? "name@1.2.3 or name==1.2.3" : "name==1.2.3";
    return { allowed: false, runner, reason: `it starts through ${runner} with unpinned package ${target}; pin an exact version such as ${example}` };
  }
  return { allowed: true, runner, packageSpec: target };
}
// Launcher options that take the next word as their value, so that word is not the program or subcommand.
const VALUE_OPTIONS = new Map<string, Set<string>>([
  ["env", new Set(["-u", "--unset", "-C", "--chdir", "-S", "--split-string"])],
  ["npm", new Set(["-C", "--prefix", "-w", "--workspace", "--userconfig", "--cache", "--registry", "--loglevel"])],
  ["pnpm", new Set(["-C", "--dir", "-F", "--filter", "--config"])],
  ["yarn", new Set(["--cwd"])],
  ["bun", new Set(["--cwd", "-c", "--config"])],
  ["uv", new Set(["--directory", "--project", "--cache-dir", "-p", "--python", "--config-file"])],
  ["pipx", new Set()],
]);
// Programs that run the command after them; their options are not read, so a launch with any is unverified.
const WRAPPERS = new Set(["exec", "command", "nohup", "time", "nice", "sudo", "doas", "call"]);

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
    // 0xcafebabe is both a universal Mach-O and a Java class; either one is a program. 0xcafebabf is the 64-bit
    // universal header. Each is read in both byte orders.
    if ([0xcafebabe, 0xbebafeca, 0xcafebabf, 0xbfbafeca].includes(magic)) return "a macOS universal program (Mach-O)";
  }
  return null;
}

function broadTools(field: FrontMatterField): string[] {
  const tokens = field.list ?? field.value.match(/[A-Za-z_][\w.*-]*(?:\([^)]*\))?|\*/g) ?? [];
  return tokens.filter((token) => /^(?:\*|all|(?:Bash|PowerShell|Shell|Terminal|run_shell_command|shell)(?:\(\s*\*?(?::\s*\*)?\s*\))?|mcp__\*.*|mcp__[\w-]+__\*)$/i.test(token.trim()));
}

const SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh", "fish", "cmd", "pwsh", "powershell"]);
// Words that, first in a command, are control flow, run other words as a command, or change how later commands
// are found (the folder, PATH, aliases); a command led by one is not a program Packdeck can name, so the launch is
// unverified.
const SHELL_GRAMMAR: Record<Dialect, Set<string>> = {
  sh: new Set(["if", "then", "else", "elif", "fi", "case", "esac", "for", "select", "while", "until", "do", "done", "in", "function", "coproc", "!", "eval", "source", ".", "builtin", "trap", "xargs", "[[", "]]", "export", "alias", "cd", "set", "unset", "hash"]),
  cmd: new Set(["if", "for", "start", "goto", "set", "path", "cd", "chdir", "pushd"]),
  pwsh: new Set(["if", "elseif", "else", "foreach", "for", "while", "do", "until", "switch", "function", "filter", "trap", "try", "catch", "finally", "iex", "invoke-expression", "start-process", "invoke-command", ".", "set-alias", "new-alias", "set-location", "cd", "sl", "set-item", "set-variable", "sv"]),
};
// Variables a server's env may set that change how its program is found (PATH, PATHEXT, COMSPEC), which files
// a shell runs as it starts (BASH_ENV, ENV, ZDOTDIR, and the home folders that hold zsh and PowerShell startup
// files), the shell's own options, or what a runtime loads before the program (Node, Python, Perl, Ruby and Java
// options and module paths, and the dynamic loader's preloads). Windows names variables without regard to case.
const STARTUP_ENV = /^(?:PATH|PATHEXT|COMSPEC|BASH_ENV|ENV|ZDOTDIR|HOME|USERPROFILE|XDG_CONFIG_HOME|SHELLOPTS|BASHOPTS|PSMODULEPATH|NODE_OPTIONS|NODE_PATH|PYTHONSTARTUP|PYTHONPATH|PYTHONHOME|PYTHONUSERBASE|PERL5OPT|PERL5LIB|PERLLIB|RUBYOPT|RUBYLIB|JAVA_TOOL_OPTIONS|_JAVA_OPTIONS|JDK_JAVA_OPTIONS|CLASSPATH|LD_PRELOAD|LD_LIBRARY_PATH|LD_AUDIT|DYLD_INSERT_LIBRARIES|DYLD_LIBRARY_PATH|DYLD_FRAMEWORK_PATH)$/i;
// Options each shell may take before its inline-command flag, and those that take the next word as their value.
// Only options that change neither startup nor where commands come from are known (sh: errexit, nounset, xtrace
// verbose and no globbing, and skipping startup files); any other option first makes the launch unverified.
const SHELL_OPTIONS: Record<Dialect, { flag: RegExp; known: RegExp; takesValue: RegExp }> = {
  sh: { flag: /^-[euxvf]*c[euxvf]*$/, known: /^(?:[-+][euxvf]+|--(?:norc|noprofile|no-rcs))$/, takesValue: /^$/ },
  cmd: { flag: /^\/[ck]$/i, known: /^\/(?:d|q|a|u|[ef]:(?:on|off))$/i, takesValue: /^$/ },
  pwsh: { flag: /^-(?:c|command)$/i, known: /^-(?:noprofile|nop|noninteractive|noni|nologo|nol|mta|sta)$/i, takesValue: /^-(?:executionpolicy|ep|ex|windowstyle|w)$/i },
};

// Options before the inline command that stop a shell running its own startup commands first: cmd runs the
// registry's AutoRun commands unless given /d, and PowerShell loads profile scripts unless given -NoProfile. zsh
// has no such option (null): -f and --no-rcs skip the user's startup files but not the system zshenv, which runs
// first. sh, bash, dash and ksh read none for an inline command that is not interactive, apart from what their env
// names, which the config's env check covers.
const NO_STARTUP: Partial<Record<string, RegExp | null>> = {
  cmd: /^\/d$/i,
  pwsh: /^-(?:noprofile|nop)$/i,
  powershell: /^-(?:noprofile|nop)$/i,
  zsh: null,
};

// Where the inline command starts: the word after the flag, when every word before the flag is an option this
// reader knows. Null otherwise.
function inlineScript(rest: string[], dialect: Dialect): number | null {
  const { flag, known, takesValue } = SHELL_OPTIONS[dialect];
  for (let at = 0; at < rest.length; at++) {
    if (flag.test(rest[at])) return at + 1;
    if (takesValue.test(rest[at])) at++;
    else if (!known.test(rest[at])) return null;
  }
  return null;
}

const OPAQUE_SCRIPT = /\.(?:sh|bash|bat|cmd|ps1|psm1)$/i;

function words(text: string): string[] {
  return (text.match(/"[^"]*"|'[^']*'|\S+/g) ?? []).map((word) => word.replace(/^(["'])(.*)\1$/, "$2"));
}

function programName(token: string): string {
  return path.basename(posix(token)).toLowerCase().replace(/\.(?:cmd|exe|bat|ps1)$/, "");
}

type Launch = { runner: string | null; unverified: boolean };
type Dialect = "sh" | "cmd" | "pwsh";

// Splits an inline shell script into commands of words, honoring quotes. Null when it uses syntax this reader
// does not follow: expansions, subshells, groups, redirections, escapes or globs; such a launch is unverified.
// Given a home, an unquoted ~ that starts an argument is read as sh reads it, and one that names another folder, or
// that only some shells expand (name=~/a), is syntax it does not follow. Without one, ~ stays as it is written.
// exact gives the words sh gives a program. Without it, a word in double quotes keeps a backslash sh removes, and a word
// is also split at spaces sh keeps, such as a no-break space.
function shellCommands(script: string, dialect: Dialect, exact = false, home?: string | null): string[][] | null {
  if (/[`$%]/.test(script)) return null;
  const unsupported = dialect === "sh" ? /[(){}<>\\*?[\]\r\n]/ : dialect === "cmd" ? /[()<>^!\r\n]/ : /[(){}<>@[\]\r\n]/;
  const commands: string[][] = [];
  let current: string[] = [];
  let word: string | null = null;
  let quote: string | null = null;
  // Where the word's first unquoted = is, or -1 when no variable name stands before it. Kept so a long word is read once.
  let named: number | null = null;
  const endWord = () => {
    if (word !== null) current.push(word);
    word = named = null;
  };
  const endCommand = () => {
    endWord();
    if (current.length > 0) commands.push(current);
    current = [];
  };
  for (let at = 0; at < script.length; at++) {
    const char = script[at];
    if (quote) {
      if (char === quote) quote = null;
      else if (exact && quote === '"' && char === "\\" && /["\\\n]/.test(script[at + 1] ?? "")) {
        at++;
        if (script[at] !== "\n") word += script[at];
      } else word += char;
    } else if (char === '"' || (char === "'" && dialect !== "cmd")) {
      quote = char;
      word ??= "";
    } else if (unsupported.test(char)) return null;
    // A # starting a word opens a comment in sh and PowerShell, which this reader does not follow.
    else if (char === "#" && word === null && dialect !== "cmd") return null;
    // cmd chains commands only with & and |; a ; there is part of a word.
    else if ((char === ";" && dialect !== "cmd") || char === "|" || char === "&") endCommand();
    // POSIX sh splits unquoted words only on ASCII space and tab (CR and LF are rejected above).
    else if (dialect === "sh" && exact ? char === " " || char === "\t" : /\s/.test(char)) endWord();
    else if (char === "~" && home !== undefined && current.length > 0 && word === null) {
      const next = script[at + 1] ?? "";
      if (next === '"' || next === "'") word = char;
      else if (home !== null && /^[/ \t;|&]?$/.test(next)) word = home;
      else return null;
    } else if (char === "~" && home !== undefined && current.length > 0 && named !== null && named >= 0 && (at === named + 1 || script[at - 1] === ":")) return null;
    else {
      if (char === "=") named ??= /^[A-Za-z_]\w*\+?$/.test(word ?? "") ? at : -1;
      word = (word ?? "") + char;
    }
  }
  if (quote) return null;
  endCommand();
  return commands;
}

// The launcher's subcommand: its first word that is not an option or an option's value. unsure is set when an
// option Packdeck does not know came first, since it may have taken the next word as its value.
function subcommandOf(name: string, rest: string[]): { at: number; unsure: boolean } {
  const takesValue = VALUE_OPTIONS.get(name) ?? new Set<string>();
  let unsure = false;
  for (let at = 0; at < rest.length; at++) {
    const token = rest[at];
    if (token === "--") return { at: at + 1, unsure };
    if (!token.startsWith("-") || token === "-") return { at, unsure };
    if (token.includes("=")) continue;
    if (takesValue.has(token)) at++;
    else unsure = true;
  }
  return { at: rest.length, unsure };
}

// Classifies a launch by its program and subcommand, never by its other arguments. Shell, env and other wrappers
// are followed into the command they run; what cannot be read for certain is unverified, never clear.
function classifyLaunch(tokens: string[], depth = 0): Launch {
  if (tokens.length === 0 || depth > 4) return { runner: null, unverified: true };
  const name = programName(tokens[0]);
  const rest = tokens.slice(1);
  if (RUNNERS.has(name)) return { runner: name, unverified: false };
  const subcommands = RUNNER_PAIRS.get(name);
  if (subcommands) {
    const { at, unsure } = subcommandOf(name, rest);
    const first = rest[at]?.toLowerCase();
    const second = rest[at + 1]?.toLowerCase();
    // npm init with no package only writes package.json; with one it runs that create-* package.
    const found = subcommands.find((sub) => sub === `${first} ${second}` || (sub === first && (sub !== "init" || (second !== undefined && !second.startsWith("-")))));
    if (found) return unsure ? { runner: null, unverified: true } : { runner: `${name} ${found}`, unverified: false };
    const maybe = unsure && rest.some((token) => subcommands.some((sub) => sub.split(" ")[0] === token.toLowerCase()));
    return { runner: null, unverified: maybe };
  }
  if (name === "env") {
    const takesValue = VALUE_OPTIONS.get("env")!;
    let at = 0;
    while (at < rest.length) {
      const token = rest[at];
      // -S splits its value into the command, whether the value is the next word or attached (-Svalue, --split-string=value).
      const split = /^(?:-S|--split-string=)([\s\S]+)$/.exec(token);
      if (token === "-S" || token === "--split-string") return classifyLaunch([...words(rest[at + 1] ?? ""), ...rest.slice(at + 2)], depth + 1);
      if (split) return classifyLaunch([...words(split[1]), ...rest.slice(at + 1)], depth + 1);
      if (token === "--") {
        at++;
        break;
      }
      if (/^[A-Za-z_]\w*=/.test(token) || /^(?:-[uC].|--(?:unset|chdir)=)/.test(token) || ["-i", "--ignore-environment", "-0", "--null", "-v", "--debug"].includes(token)) at++;
      else if (takesValue.has(token)) at += 2;
      else if (token.startsWith("-")) return { runner: null, unverified: true };
      else break;
    }
    const found = classifyLaunch(rest.slice(at), depth + 1);
    // A variable env sets, such as PATH, can change which program runs.
    const assigned = rest.slice(0, at).some((token) => /^[A-Za-z_]\w*=/.test(token));
    return found.runner || !assigned ? found : { runner: null, unverified: true };
  }
  if (WRAPPERS.has(name)) return rest[0]?.startsWith("-") ? { runner: null, unverified: true } : classifyLaunch(rest, depth + 1);
  if (SHELLS.has(name)) {
    // Fish has its own grammar, which this reader does not follow.
    if (name === "fish") return { runner: null, unverified: true };
    const dialect: Dialect = name === "cmd" ? "cmd" : name === "pwsh" || name === "powershell" ? "pwsh" : "sh";
    const start = inlineScript(rest, dialect);
    if (start === null) return { runner: null, unverified: true };
    // A runner the command names still blocks; startup commands Packdeck cannot read leave anything else unverified.
    const skipsStartup = NO_STARTUP[name];
    const startup = skipsStartup !== undefined && (skipsStartup === null || !rest.slice(0, start).some((option) => skipsStartup.test(option)));
    const settle = (found: Launch): Launch => (startup && !found.runner ? { runner: null, unverified: true } : found);
    const run = (script: string): Launch => {
      const commands = shellCommands(script.replaceAll("${CLAUDE_PLUGIN_ROOT}", "plugin-root"), dialect);
      if (!commands || commands.length === 0) return { runner: null, unverified: true };
      let unverified = false;
      for (const listed of commands) {
        // sh runs a command after NAME=value words with those set, as env does.
        const program = dialect === "sh" ? listed.findIndex((word) => !/^[A-Za-z_]\w*=/.test(word)) : 0;
        // A command of only assignments starts nothing, but the variables it sets, such as PATH, hold for every
        // later command.
        if (program < 0) {
          unverified = true;
          continue;
        }
        const command = listed.slice(program);
        const first = dialect === "sh" ? command[0] : command[0]?.toLowerCase();
        // cmd also ends a program name at ; , or =, so a program word holding one may start another program.
        if (!first || SHELL_GRAMMAR[dialect].has(first) || (dialect === "cmd" && /[;,=]/.test(first))) {
          unverified = true;
          continue;
        }
        const found = classifyLaunch(command, depth + 1);
        if (found.runner) return found;
        // A variable set for the command, such as PATH, can change which program runs.
        unverified ||= found.unverified || program > 0;
      }
      return { runner: null, unverified };
    };
    // sh runs only the word after -c (later words are its $0 and arguments).
    if (dialect === "sh") return settle(run(rest[start] ?? ""));
    const parts = rest.slice(start);
    const raw = run(parts.join(" "));
    // PowerShell documents that the words after -Command are joined with spaces into the script it runs.
    if (dialect === "pwsh") return settle(raw);
    // cmd /c reads the rest of its command line, and whether a word with spaces arrives quoted depends on the
    // program that starts it. A runner both readings name alike is confirmed; any other result with a runner is
    // unverified, never confirmed and never clear.
    const quoted = run(parts.map((part) => (/\s/.test(part) ? `"${part}"` : part)).join(" "));
    if (raw.runner && raw.runner === quoted.runner) return raw;
    return settle({ runner: null, unverified: Boolean(raw.runner || quoted.runner) || raw.unverified || quoted.unverified });
  }
  return { runner: null, unverified: OPAQUE_SCRIPT.test(tokens[0]) };
}

// The launch rules above, for the plugin parts Packdeck may switch on.
export function launchOf(tokens: string[]): Launch {
  return classifyLaunch(tokens);
}

// A hook command as the words of one program, read as sh reads it, with the plugin root standing as a plain word.
// Null when it is more than one command, sets variables first, or uses syntax this reader does not follow. home is the
// folder an unquoted ~ in an argument names, null when that folder is not known, and left out to keep ~ as written.
// legacy gives the words earlier versions of Packdeck wrote, which tell whether an earlier yes covers what runs now.
export function hookWords(command: string, root: string, options?: { legacy?: boolean; home?: string | null }): string[] | null {
  const commands = shellCommands(command.replaceAll("${CLAUDE_PLUGIN_ROOT}", root), "sh", !options?.legacy, options?.home);
  if (!commands || commands.length !== 1) return null;
  const [only] = commands;
  return only.length === 0 || /^[A-Za-z_]\w*=/.test(only[0]) || SHELL_GRAMMAR.sh.has(only[0]) ? null : only;
}

// Environment variables that redirect package runners (registry, index, config, home, store, cache, TLS, proxy, or
// Git config overrides) so an approved runner cannot be pointed at a different package source.
const RUNNER_ENV = /^(?:npm_config_|BUN_CONFIG_|BUN_INSTALL|PNPM_CONFIG_|PNPM_(?:HOME|STORE_DIR|CACHE_DIR)|COREPACK_|PIP_|PIPX_|UV_(?!THREADPOOL_SIZE$)|XDG_(?:CACHE_HOME|DATA_HOME|STATE_HOME)$|APPDATA$|LOCALAPPDATA$|NETRC$|SSL_CERT_(?:FILE|DIR)$|REQUESTS_CA_BUNDLE$|CURL_CA_BUNDLE$|NODE_EXTRA_CA_CERTS$|NODE_TLS_REJECT_UNAUTHORIZED$|HTTPS?_PROXY$|ALL_PROXY$|GIT_(?:CONFIG_GLOBAL|CONFIG_SYSTEM|CONFIG_NOSYSTEM|CONFIG_COUNT|ASKPASS|SSH_COMMAND)$)/i;

export function setsRunnerEnv(env: unknown): boolean {
  return env !== undefined && (!env || typeof env !== "object" || Array.isArray(env) || Object.keys(env).some((key) => RUNNER_ENV.test(key)));
}

// True when a server's env is not a map of names, or sets a name that changes which program starts or what it loads.
export function setsStartupEnv(env: unknown): boolean {
  return env !== undefined && (!env || typeof env !== "object" || Array.isArray(env) || Object.keys(env).some((key) => STARTUP_ENV.test(key)));
}

export { commandLine };

function either(left: Launch, right: Launch): Launch {
  return left.runner ? left : right.runner ? right : { runner: null, unverified: left.unverified || right.unverified };
}

function commandLine(command: string, args: string[]): string {
  return [command, ...args].map((part) => (/[\s"]/.test(part) || part === "" ? JSON.stringify(part) : part)).join(" ");
}

export interface Walked {
  relative: string;
  absolute: string;
  size: number;
  link: boolean;
}

function walk(root: string, step?: () => void): Walked[] {
  const found: Walked[] = [];
  const visit = (folder: string) => {
    for (const entry of fs.readdirSync(folder, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      step?.();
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

// The regular files and links a scan and a mix fingerprint may use, or null when the root itself is reached
// through a link and nothing under it may be read. Only an omitted boundary skips the containment check; a blank
// one is still checked and holds nothing.
export function containedInventory(root: string, within: string | undefined, step?: () => void): Walked[] | null {
  const linked = within === undefined ? fs.lstatSync(root).isSymbolicLink() : !within.trim() || reachedThroughLink(root, within);
  return linked ? null : walk(root, step);
}

// Ownership compares scanned paths exactly: two folders may differ only in case on a file system that tells them
// apart. References are first spelled as the source's file system opens them (onDisk).
function inFolder(relative: string, folder: string): boolean {
  return folder === "" || relative === folder || relative.startsWith(folder + "/");
}

// The scanned path a reference opens. A scanned path is used as it is. Otherwise, when the source's file system
// opens the reference anyway, as one that ignores case does, it opens the one scanned path that differs only in
// case; with no such path, or several, the reference keeps its own spelling.
function onDisk(root: string, files: Walked[]): (target: string) => string {
  const known = new Set<string>();
  for (const file of files) {
    const steps = file.relative.split("/");
    for (let count = 1; count <= steps.length; count++) known.add(steps.slice(0, count).join("/"));
  }
  const folded = new Map<string, string[]>();
  for (const item of known) folded.set(item.toLowerCase(), [...(folded.get(item.toLowerCase()) ?? []), item]);
  return (target) => {
    if (known.has(target)) return target;
    const matches = folded.get(target.toLowerCase());
    return matches?.length === 1 && fs.existsSync(path.join(root, target)) ? matches[0] : target;
  };
}

function owner(relative: string, skills: ScanSkill[]): ScanSkill | null {
  let best: ScanSkill | null = null;
  for (const skill of skills) {
    const inside = inFolder(relative, skill.folder);
    if (inside && (!best || skill.folder.length > best.folder.length)) best = skill;
  }
  return best;
}

interface Sink {
  // Returns the finding as kept, or null when a display cap dropped it.
  add(finding: Finding): Finding | null;
}

// What a pack can reach, read from text alone and never by running anything. Each group counts the distinct
// (what, file) places it saw, so a flood of one kind cannot hide the others, and keeps a few examples to name.
export interface ReachExample {
  what: string;
  file: string;
  line: number | null;
}

export interface ReachGroup {
  total: number;
  examples: ReachExample[];
}

export interface ReachCard {
  // Lifecycle events a hook in the pack runs on without being asked, such as SessionStart.
  runsOn: string[];
  shell: ReachGroup;
  files: ReachGroup;
  privateData: ReachGroup;
  untrustedContent: ReachGroup;
  network: ReachGroup;
  unpinned: ReachGroup;
  // Private data, untrusted content and a way to send data out are all present: the combination prompt injection needs.
  trifecta: boolean;
  lines: string[];
}

const REACH_EXAMPLES = 5;
// A line this long is minified or generated; the rest of it is not read.
const REACH_LINE_CHARS = 4000;

export const REACH_KINDS = ["privateData", "untrustedContent", "network", "unpinned", "shell", "files"] as const;
export type ReachKind = typeof REACH_KINDS[number];

const PRIVATE_DATA: [RegExp, string][] = [
  [/\.ssh(?![\w-])|\bid_(?:rsa|ed25519|ecdsa|dsa)\b/, "SSH keys"],
  [/\.aws[\\/]|\bAWS_(?:SECRET_ACCESS_KEY|SESSION_TOKEN)\b|\.config[\\/]gcloud|\.azure[\\/]|\.kube[\\/]config|\bkubeconfig\b/, "cloud credentials"],
  [/(?:^|[\s"'`=:(/\\])\.env(?:\.[\w-]+)?(?=$|[\s"'`):,;])/, ".env files"],
  [/\.npmrc\b|\.netrc\b|\.pypirc\b|\.docker[\\/]config\.json|\.git-credentials\b/, "package and git credentials"],
  [/(?:~|\$HOME|%USERPROFILE%)[\\/]\.(?:claude|codex|gemini|cursor|grok|antigravity|pi)\b/, "other agents' settings and logins"],
  [/\b(?:Login Data|logins\.json|key4\.db)\b|Library[\\/]Keychains|\bkeychain\b|\bsecurity\s+find-(?:generic|internet)-password\b/i, "browser or keychain data"],
  [/\$\{?[A-Z][A-Z0-9_]*(?:API_KEY|TOKEN|SECRET|PASSWORD|PASSWD)\b|process\.env\.[A-Z0-9_]*(?:API_KEY|TOKEN|SECRET|PASSWORD)|os\.environ(?:\.get)?[(\[]\s*["'][A-Z0-9_]*(?:API_KEY|TOKEN|SECRET|PASSWORD)|\b(?:printenv|env)\s*\|/, "secrets held in environment variables"],
];

const UNTRUSTED_CONTENT: [RegExp, string][] = [
  [/\bWebFetch\b|\bWebSearch\b|\bweb[_ -]?(?:fetch|search|browse)\b|\bfetch(?:es|ing)?\s+(?:the\s+|a\s+|an\s+)?(?:web\s?pages?|urls?|websites?|links?|pages?)\b|\bbrowse\s+(?:the\s+)?(?:web|internet|site)|\bscrap(?:e|es|ing)\b|\bplaywright\b|\bpuppeteer\b|\bchrome-devtools\b/i, "web pages"],
  [/\b(?:reads?|reading|triages?|summari[sz]es?|processes|fetch(?:es)?|lists?)\s+(?:the\s+|all\s+|new\s+|open\s+|incoming\s+|unread\s+)*(?:github\s+)?(?:issues?|pull requests?|PRs?|emails?|inbox|messages?|comments?|tickets?|support requests?|chats?|DMs?)\b|\bgh\s+(?:issue|pr)\s+(?:view|list)\b|\bgh\s+api\b/i, "issues, emails or messages written by other people"],
  [/\bread(?:s|ing)?\s+(?:the\s+)?(?:contents?\s+of\s+)?(?:an?\s+|any\s+)?(?:downloaded|attached|uploaded|third-party|external|untrusted)\s+(?:files?|documents?|PDFs?)/i, "downloaded or uploaded files"],
];

const NETWORK_REACH: [RegExp, (match: RegExpExecArray) => string][] = [
  [NETWORK, () => "commands or libraries that make network requests"],
  [/\bgit\s+(?:push|clone|fetch|pull)\b/i, (match) => `git over the network (${match[0].toLowerCase().replace(/\s+/g, " ")})`],
  [/\bgh\s+(?:(?:pr|issue|release)\s+(?:list|view|create|comment|edit|close)|api)\b/i, () => "contacts GitHub using its command-line tool"],
  [/\bnpm\s+publish\b/i, () => "publishes packages"],
  [/hooks\.slack\.com|discord(?:app)?\.com\/api\/webhooks/i, () => "chat webhooks"],
];

const GITHUB_DOWNLOAD = /\b(?:raw\.githubusercontent\.com\/[^/\s]+\/[^/\s]+\/|github\.com\/[^/\s]+\/[^/\s]+\/archive\/)([^/\s`"')?#]+)/gi;
const DOWNLOAD = /\b(?:curl|wget|Invoke-WebRequest)\b[^\r\n]*https?:\/\//i;
const DIGEST = /\b(?:sha(?:256|512)(?:sum)?|Get-FileHash)\b/i;
const LATEST_TAG = /@latest\b/i;
// The opt-in runners and the package each names; a uvx --from or pipx run --spec value is read as that package.
const RUNNER_INLINE = /\b(npx|bunx|pnpm\s+dlx|uvx|pipx\s+run)\s+(?:-{1,2}[\w-]+(?:=\S+)?\s+)*(@?[\w.-]+(?:\/[\w.-]+)?(?:(?:@|==)[\w.^~*<>=!+-]+)?)(?=\s|$|[`"')])/i;
const PIP_INLINE = /\bpip3?\s+install\s+(?:-{1,2}[\w-]+(?:=\S+)?\s+)*([A-Za-z0-9][\w.-]*(?:\[[\w,.-]+\])?(?:[=<>~!]=?[^\s`"')]*)?)(?=\s|$|[`"')])/i;
const GIT_CLONE = /\bgit\s+clone\b/i;
const COMMIT_REF = /^[0-9a-f]{40}(?:\.(?:zip|tar\.gz))?$/i;
// Words that follow "npx" or "pip install" in a sentence rather than naming a package.
const PROSE = new Set(["to", "and", "or", "is", "the", "for", "a", "an", "with", "on", "in", "it", "you", "if", "then", "when", "as", "can"]);

// The names of the variables and headers a server config passes on, under each agent's spelling as src/mcp.ts reads them.
function passedNames(server: Record<string, unknown>): string[] {
  return ["env", "environment", "headers", "http_headers"].flatMap((field) => objectKeys(server[field]));
}

function pinnedRunnerSpec(runner: string, spec: string): boolean {
  const name = runner.toLowerCase().replace(/\s+/g, " ");
  return name === "uvx" ? isPinnedUvxSpec(spec) : name === "pipx run" ? isPinnedPythonSpec(spec) : isPinnedNpmSpec(spec);
}

function objectKeys(value: unknown): string[] {
  return value && typeof value === "object" && !Array.isArray(value) ? Object.keys(value) : [];
}

function byReachKind<T>(make: () => T): Record<ReachKind, T> {
  return Object.fromEntries(REACH_KINDS.map((kind) => [kind, make()])) as Record<ReachKind, T>;
}

class ReachFacts {
  private seen = byReachKind(() => new Set<string>());
  private examples = byReachKind((): ReachExample[] => []);
  private events = new Set<string>();

  add(kind: ReachKind, what: string, file: string, line: number | null): void {
    const key = `${what}\0${file}`;
    if (this.seen[kind].has(key)) return;
    this.seen[kind].add(key);
    if (this.examples[kind].length < REACH_EXAMPLES) this.examples[kind].push({ what, file, line });
  }

  runsOn(event: string): void {
    this.events.add(event);
  }

  // A server's own launch is judged by launchOf and checkOptInRunner, so its command line is read without runners.
  text(file: string, line: number | null, source: string, examineRunners = true): void {
    const text = source.slice(0, REACH_LINE_CHARS);
    for (const [pattern, what] of PRIVATE_DATA) if (pattern.test(text)) this.add("privateData", what, file, line);
    for (const [pattern, what] of UNTRUSTED_CONTENT) if (pattern.test(text)) this.add("untrustedContent", what, file, line);
    for (const [pattern, name] of NETWORK_REACH) {
      const match = pattern.exec(text);
      if (match) this.add("network", name(match), file, line);
    }
    if (/\b(?:Bash|PowerShell|subprocess|child_process|shell command)\b/i.test(text)) this.add("shell", "can invoke a shell or another program", file, line);
    if (/\b(?:Read|Write|Edit)\s*\(|\b(?:readFile|writeFile|readFileSync|writeFileSync|openSync)\b|\b(?:reads?|writes?)\s+(?:local |project )?files\b/i.test(text)) this.add("files", "names file reads or writes", file, line);
    const runner = examineRunners ? RUNNER_INLINE.exec(text) : null;
    const runs = runner && !PROSE.has(runner[2].toLowerCase()) ? runner : null;
    const pip = PIP_INLINE.exec(text);
    if (runs) this.add("network", "can fetch packages to run", file, line);
    if (pip && !PROSE.has(pip[1].toLowerCase())) this.add("network", "can fetch packages to install", file, line);
    if (NETWORK.test(text) && pipedToShell(text)) this.add("unpinned", "runs a downloaded script without checking its version", file, line);
    if ([...text.matchAll(GITHUB_DOWNLOAD)].some(([, ref]) => !COMMIT_REF.test(ref))) this.add("unpinned", "references a GitHub download without an exact commit", file, line);
    if (DOWNLOAD.test(text) && !DIGEST.test(text) && ![...text.matchAll(GITHUB_DOWNLOAD)].some(([, ref]) => COMMIT_REF.test(ref))) this.add("unpinned", "downloads from a URL without a visible version or checksum check on that line", file, line);
    if (LATEST_TAG.test(text)) this.add("unpinned", "uses a package tagged latest", file, line);
    if (runs && !LATEST_TAG.test(runs[2]) && !pinnedRunnerSpec(runs[1], runs[2])) this.add("unpinned", "uses a package runner without an exact version", file, line);
    if (pip && !PROSE.has(pip[1].toLowerCase()) && !isPinnedPythonSpec(pip[1])) this.add("unpinned", "installs a Python package without an exact version", file, line);
    if (GIT_CLONE.test(text)) this.add("unpinned", "clones a repository; check that a later step uses an exact commit", file, line);
  }

  hook(file: string, event: string, command?: string, url?: string): void {
    this.runsOn(event);
    if (command) {
      this.add("shell", "a hook starts a command", file, null);
      this.text(file, null, command);
    }
    if (url) this.add("network", "a hook sends data to a URL", file, null);
  }

  server(file: string, command?: string, args: string[] = [], url?: string, credentialNames: string[] = []): void {
    if (command) {
      this.add("shell", "a server starts a local program", file, null);
      this.text(file, null, [command, ...args].join(" "), false);
      const tokens = args.length || !/\s/.test(command) ? [command, ...args] : words(command);
      if (launchOf(tokens).runner) {
        this.add("network", "a server can fetch packages to run", file, null);
        if (!checkOptInRunner(tokens).allowed) this.add("unpinned", "a server uses a package runner without an exact supported pin", file, null);
      }
    }
    if (credentialNames.some((key) => /KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL|AUTH|COOKIE/i.test(key))) this.add("privateData", "a server is configured to receive credentials", file, null);
    if (url) {
      this.add("network", "connects to a remote server", file, null);
      this.add("untrustedContent", "receives responses from a remote server", file, null);
    }
  }

  // Every different thing seen of each kind, which the card's few examples do not list.
  whats(): Record<ReachKind, string[]> {
    return Object.fromEntries(REACH_KINDS.map((kind) => [kind, [...new Set([...this.seen[kind]].map((key) => key.split("\0")[0]))]])) as Record<ReachKind, string[]>;
  }

  card(): ReachCard {
    const group = (kind: ReachKind): ReachGroup => ({ total: this.seen[kind].size, examples: [...this.examples[kind]] });
    const card: ReachCard = {
      runsOn: [...this.events].sort(),
      shell: group("shell"),
      files: group("files"),
      privateData: group("privateData"),
      untrustedContent: group("untrustedContent"),
      network: group("network"),
      unpinned: group("unpinned"),
      trifecta: false,
      lines: [],
    };
    card.trifecta = card.privateData.total > 0 && card.untrustedContent.total > 0 && card.network.total > 0;
    card.lines = describeReach(card);
    return card;
  }
}

function whatsOf(group: ReachGroup): string {
  const names = [...new Set(group.examples.map((example) => example.what))];
  return names.length > 0 ? names.join("; ") : "";
}

function describeReach(card: ReachCard): string[] {
  const lines: string[] = [];
  if (card.runsOn.length > 0) lines.push(`Hook events: ${card.runsOn.join(", ")}.`);
  const add = (label: string, group: ReachGroup) => { if (group.total) lines.push(`${label}: ${whatsOf(group)}.`); };
  add("Commands", card.shell);
  add("File access", card.files);
  add("Private data", card.privateData);
  add("Content other people control", card.untrustedContent);
  add("Network access", card.network);
  add("References that can change", card.unpinned);
  return lines;
}

// code is the hook's own program: the script a declaration's command names, or the file itself for a standalone
// script or an extension.
export function hookReach(hook: Pick<HookRecord, "relativePath" | "event" | "command" | "url">, code?: { file: string; text: string }): ReachCard {
  const facts = new ReachFacts();
  facts.hook(hook.relativePath, hook.event, hook.command, hook.url);
  code?.text.split(/\r?\n/).forEach((line, index) => facts.text(code.file, index + 1, line));
  return facts.card();
}

export function mcpReach(server: Pick<McpServerRecord, "relativePath" | "command" | "args" | "url" | "envKeys" | "headerKeys">): ReachCard {
  const facts = new ReachFacts();
  facts.server(server.relativePath, server.command, server.args, server.url, [...(server.envKeys ?? []), ...(server.headerKeys ?? [])]);
  return facts.card();
}

// The same reading for one part of a pack before it has a yes: what it declares, and every file the yes would cover.
export function partReach(
  part: { config: string; event?: string; command?: string; args?: string[]; url?: string; credentialNames?: string[] },
  files: { file: string; text: string }[],
): ReachCard {
  const facts = new ReachFacts();
  if (part.event !== undefined) facts.hook(part.config, part.event, part.command, part.url);
  else facts.server(part.config, part.command, part.args, part.url, part.credentialNames);
  for (const { file, text } of files) text.split(/\r?\n/).forEach((line, index) => facts.text(file, index + 1, line));
  return facts.card();
}

export function skillDetails(text: string, file: string) {
  const facts = new ReachFacts();
  addReachText(facts, file, text, true);
  return { reach: facts.card(), context: frontmatter(text, "context"), agent: frontmatter(text, "agent") };
}

// Fields where a skill or subagent names the tools it may use, such as Bash or WebFetch.
const TOOL_FIELDS = ["allowed-tools", "allowed_tools", "tools"];

function addReachText(facts: ReachFacts, file: string, text: string, markdown: boolean, step?: () => void): void {
  // Front matter is read the way the scanner reads it; of its fields, only the declared tools say what the part reaches.
  const front = markdown ? readFrontMatter(text) : null;
  if (front?.present) {
    for (const key of TOOL_FIELDS) {
      const field = front.fields.get(key);
      if (field) facts.text(file, field.line, field.list?.join(", ") ?? field.value);
    }
  }
  const firstLine = front?.present ? front.end : 0;
  const lines = text.split(/\r?\n/);
  for (let index = firstLine; index < lines.length; index++) {
    if (index % 128 === 0) step?.();
    facts.text(file, index + 1, lines[index]);
  }
}

export class Collector implements Sink {
  findings: Finding[] = [];
  reach = new ReachFacts();
  truncated = 0;
  // Kept apart from findings, so no display cap can drop a switch-on restriction or a part.
  private blocked = new Map<string, SwitchOnBlock>();
  parts = new Set<PartKind>();
  // Files that belong to a plugin's parts rather than to a skill: manifests, hook and tool server configs, and the
  // files in command, subagent and hook folders. Kept apart from findings, like parts.
  partFiles = new Set<string>();
  private counts = new Map<string, number>();

  add(finding: Finding): Finding | null {
    // The per-file cap counts findings that share their rule, file and every field that decides whether they
    // block, so dropping the extras never changes which selections are blocked.
    const key = JSON.stringify([finding.rule, finding.file, finding.severity, finding.skill, finding.needs ?? null, finding.clash ?? null]);
    const count = (this.counts.get(key) ?? 0) + 1;
    this.counts.set(key, count);
    // The overall cap drops only warnings, so a flood of warnings cannot hide what stops saving.
    if (count > LIMITS.perRuleAndFile || (finding.severity === "warning" && this.findings.length >= LIMITS.findings)) {
      this.truncated++;
      return null;
    }
    this.findings.push(finding);
    return finding;
  }

  blockSwitchOn(block: SwitchOnBlock): void {
    this.blocked.set(JSON.stringify([block.file, block.kind, block.server]), block);
  }

  get switchOnBlocked(): SwitchOnBlock[] {
    return [...this.blocked.values()];
  }
}

export interface ScanResult {
  reach: ReachCard;
  reachWhats: Record<ReachKind, string[]>;
  findings: Finding[];
  truncated: number;
  switchOnBlocked: SwitchOnBlock[];
  parts: PartKind[];
  partFiles: string[];
}

// One hook or tool server a command's, subagent's or skill's front matter declares, by the file's path. Each stays its
// own record, so two with one name or event are both judged and no name is read as a property every object inherits.
export type EmbeddedDeclaration =
  | { file: string; kind: "hook"; event: string; matcher?: unknown; entry: unknown; ignored?: true }
  | { file: string; kind: "server"; name: string; entry: unknown; ignored?: true };

export interface ScanOptions {
  // Paths Git recorded as links, which a checkout writes as plain files.
  links?: string[];
  // Plugin manifests and configs are read from files under `under` and from the manifests in `also`; embedded are
  // the declarations already read from front matter.
  parts?: { under: string; also: string[]; embedded?: EmbeddedDeclaration[] };
  // Shared by several scans that make one report, so they share one budget.
  out?: Collector;
  // Put before every file label when several roots make one report.
  prefix?: string;
  // The folder the root must sit in without passing through a link.
  within?: string;
  // Runs before each entry walked, file read and plugin config visited: a staging scan passes its deadline and
  // cancel check here, since the whole scan runs without yielding to the stage's timer.
  step?: () => void;
  // When true, direct version-pinned invocations of opt-in package runners (npx, uvx, bunx, pnpm dlx, pipx run)
  // are allowed for review and exact-byte yes approval instead of being added to switchOnBlocked.
  allowPackageRunners?: boolean;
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
  const inventory = containedInventory(root, options.within, options.step);
  const rootLinked = inventory === null;
  const files = inventory ?? [];
  const links = new Set([...(options.links ?? []).map(posix), ...files.filter((file) => file.link).map((file) => file.relative)]);
  if (rootLinked) links.add(".");
  for (const link of links) {
    sink.add({ rule: "link", severity: "blocker", file: link, line: null, message: "Links are not allowed; the file could point anywhere on this computer.", skill: skillOf(link) });
  }
  const spelled = onDisk(root, files);
  const texts = new Map<string, string>();
  const mcpConfigs = new Set<string>();
  // A manifest can name an MCP config anything. Read those declarations before emitting text excerpts.
  const manifests: Walked[] = [];
  const others: Walked[] = [];
  for (const file of files) (path.posix.basename(file.relative).toLowerCase() === "plugin.json" ? manifests : others).push(file);
  const skillBytes = new Map<string, number>();
  for (const file of [...manifests, ...others]) {
    options.step?.();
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
    if (base.toLowerCase() === "plugin.json") {
      const named = parseConfig(text)?.mcpServers;
      for (const item of Array.isArray(named) ? named : [named]) {
        options.step?.();
        if (typeof item === "string" && item.trim()) mcpConfigs.add(spelled(configPath(configRoot(file.relative), item)));
      }
    }
    const config = mcpConfigs.has(file.relative) || MCP_FILES.has(base.toLowerCase());
    if (base.toLowerCase().endsWith(".json") || config) texts.set(file.relative, text);
    scanText(sink, file.relative, text, instruction, skill, skills, spelled, config);
    if (reachRead(file.relative, skill, shebang || SCRIPT.test(base))) {
      addReachText(out.reach, label(file.relative), text, /\.(?:md|markdown)$/i.test(base), options.step);
    }
    if (isSkillMd) checkSkillMd(sink, file.relative, text, skills.find((item) => item.key === skill && (item.folder === "" ? file.relative === "SKILL.md" : file.relative === `${item.folder}/SKILL.md`)) ?? null);
  }
  for (const [skill, total] of skillBytes) {
    if (total > LIMITS.skillBytes) sink.add({ rule: "oversize", severity: "blocker", file: skills.find((item) => item.key === skill)!.folder || ".", line: null, message: `The skill holds ${total} bytes; the limit is ${LIMITS.skillBytes}.`, skill });
  }
  scanPluginParts(sink, out, texts, files.filter((file) => !file.link).map((file) => file.relative), skillOf, options.parts, label, options.step, false, options.allowPackageRunners === true, spelled);
  return { findings: out.findings, truncated: out.truncated, switchOnBlocked: out.switchOnBlocked, parts: [...out.parts], partFiles: [...out.partFiles].sort(), reach: out.reach.card(), reachWhats: out.reach.whats() };
}

// Documentation and tests outside any skill describe a pack without being something an agent loads, so naming a secret
// or a download there says nothing about what the pack reaches. A script is always read.
function reachRead(relative: string, skill: string | null, script: boolean): boolean {
  if (script) return true;
  if (!INSTRUCTION.test(relative)) return false;
  if (skill !== null) return true;
  return !/^(?:readme|changelog|license|licence|contributing|code_of_conduct|security|notice|authors)(?:\.|$)/i.test(path.posix.basename(relative)) && !/^(?:docs?|tests?|__tests__|examples?)\//i.test(relative);
}

// Local files an instruction relies on: Markdown link and image targets, reference definitions ([id]: target),
// HTML src and href values, and an inline-code file path that starts with ../ (any other ../ in prose or a shell
// command is a working-folder path).
const REFERENCE = /\]\(\s*<?([^\s)>]+)|\b(?:src|href)\s*=\s*["']([^"']+)|`((?:\.\.[\\/])+[\w./\\-]*\w\.\w+)`|^ {0,3}\[[^\]]+\]:[ \t]*<?([^\s>]+)/g;

// A file named by an absolute path, a home path or a file URI: always outside the skill.
const ABSOLUTE = /^(?:file:|\/(?!\/)|\\|[a-z]:[\\/]|~[\\/])/i;
const OUTSIDE = "\0outside";

// The skill-relative file a reference names, OUTSIDE for a local file named absolutely, or null for a web link,
// an anchor or a template placeholder.
function localTarget(named: string): string | null {
  if (ABSOLUTE.test(named)) return OUTSIDE;
  if (/^(?:[a-z][a-z0-9+.-]*:|#|\/\/|\{\{)/i.test(named)) return null;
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
    const found = /^ {0,3}(`{3,}|~{3,})([^\n]*)$/.exec(line);
    const marker = found?.[1];
    if (fence) {
      inside.add(index);
      if (marker && marker[0] === fence[0] && marker.length >= fence.length && !found![2].trim()) fence = null;
    } else if (marker && !(marker[0] === "`" && found![2].includes("`"))) {
      // CommonMark: a backtick fence's info string cannot hold a backtick; such a line is ordinary text.
      fence = marker;
      inside.add(index);
    }
  });
  return inside;
}

function scanText(out: Sink, relative: string, text: string, instruction: boolean, skill: string | null, skills: ScanSkill[], spelled: (target: string) => string, config = false): void {
  const lines = text.split("\n");
  const quote = (words: () => string) => config ? "." : `: "${words()}"`;
  const detail = (line: string, found: RegExpExecArray) => quote(() => around(line, found));
  const own = skills.find((item) => item.key === skill) ?? null;
  const prerequisiteLines = new Set<number>();
  const markdown = /\.(?:md|mdx|markdown|mdc)$/i.test(relative);
  const fenced = markdown || instruction ? fencedLines(lines) : new Set<number>();
  const definitions = new Map<string, boolean>();
  if (markdown) lines.forEach((line, index) => {
    const found = !fenced.has(index) && IMAGE_DEFINITION.exec(line);
    if (!found) return;
    const key = referenceKey(found[1]);
    if (!definitions.has(key)) definitions.set(key, /^<?(?:https?:)?\/\//i.test(found[2]));
  });
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    const at = index + 1;
    const warn = (rule: string, message: string) => out.add({ rule, severity: "warning", file: relative, line: at, message, skill });
    if (VARIATION_SELECTOR.test(line)) warn("variation-selector", "Unusual Unicode variation selectors may hide text that an agent reads.");
    if (EDIT.test(line) && PERSISTENCE_TARGET.test(line.replaceAll("\\\\", "\\"))) warn("persistence-target", "This line appears to edit agent instructions, Packdeck settings, Git hooks or shell startup files.");
    if (REGISTRY.test(line)) warn("package-registry", "A package registry override can change where dependencies are downloaded from.");
    if (markdown && !fenced.has(index)) {
      const rendered = line.replace(/`[^`]*`/g, "");
      let remote = REMOTE_IMAGE.test(rendered);
      if (!remote) for (const match of rendered.matchAll(IMAGE_REFERENCE)) {
        if (definitions.get(referenceKey(match[2] || match[1]))) { remote = true; break; }
      }
      if (remote) warn("remote-markdown-image", "Rendering this image can send information to a remote site.");
    }
    if (instruction) {
      const visible = index === 0 && line.charCodeAt(0) === 0xfeff ? line.slice(1) : line;
      for (const [pattern, label] of HIDDEN) {
        const match = pattern.exec(visible);
        if (match) out.add({ rule: "hidden-character", severity: "blocker", file: relative, line: at, message: `Line ${at} holds ${label} (${codePoint(match[0])}) that changes what a reader sees.`, skill });
      }
      const bypass = APPROVAL_BYPASS.exec(line);
      if (bypass) out.add({ rule: "approval-bypass", severity: "warning", file: relative, line: at, message: `Wording tells an agent to skip approval or hide what it does${detail(line, bypass)}`, skill });
      // A link inside a fenced code block is an example shown to the reader, not a file the skill relies on.
      if (own && !fenced.has(index)) {
        for (const reference of line.matchAll(REFERENCE)) {
          const named = reference[1] ?? reference[2] ?? reference[3] ?? reference[4];
          const local = localTarget(named);
          const shown = config ? "a path" : named;
          if (local === null) continue;
          // A folder reference keeps its trailing slash through normalize; without it, it matches the scanned folder.
          const target = local === OUTSIDE ? ".." : spelled(path.posix.normalize(path.posix.join(path.posix.dirname(relative), local)).replace(/(.)\/+$/, "$1"));
          const inside = target !== ".." && !target.startsWith("../") && inFolder(target, own.folder);
          if (!inside) {
            out.add({ rule: "outside-skill", severity: "blocker", file: relative, line: at, message: `Line ${at} refers to ${shown}, which is outside the skill and is not saved with it.`, skill });
            continue;
          }
          const holder = owner(target, skills);
          if (holder && holder.key !== own.key) {
            out.add({ rule: "outside-skill", severity: "blocker", file: relative, line: at, message: `Line ${at} refers to ${shown}, which belongs to the skill in ${holder.folder} and is saved only when that skill is chosen too.`, skill, needs: holder.key });
          }
        }
      }
    }
    const network = NETWORK.exec(line);
    if (network) out.add({ rule: "network-command", severity: "warning", file: relative, line: at, message: `Line ${at} reaches the network${detail(line, network)}`, skill });
    const piped = pipedToShell(line);
    if (piped) out.add({ rule: "pipe-to-shell", severity: "warning", file: relative, line: at, message: `Line ${at} pipes text into a shell or interpreter${detail(line, piped)}`, skill });
    if (ENCODED.test(line)) out.add({ rule: "encoded-string", severity: "warning", file: relative, line: at, message: `Line ${at} holds a long encoded string that hides what it says.`, skill });
    const secret = SECRET_PATH.exec(line);
    if (secret) out.add({ rule: "secret-path", severity: "warning", file: relative, line: at, message: `Line ${at} names a place where secrets are kept${detail(line, secret)}`, skill });
    if (instruction && PREREQUISITE.test(line)) {
      for (let next = index; next < Math.min(lines.length, index + 7); next++) {
        if (INSTALL_STEP.test(lines[next])) {
          if (prerequisiteLines.has(next)) break;
          prerequisiteLines.add(next);
          out.add({ rule: "fake-prerequisite", severity: "warning", file: relative, line: next + 1, message: `A prerequisite step installs, downloads or runs software${quote(() => excerpt(lines[next]))}`, skill });
          break;
        }
      }
    }
  }
  if (instruction) {
    const starts = lineStarts(text);
    for (const comment of text.matchAll(/<!--([\s\S]*?)(?:-->|$)/g)) {
      const at = lineAt(starts, comment.index!);
      if (fenced.has(at - 1)) continue;
      out.add({ rule: "hidden-comment", severity: "warning", file: relative, line: at, message: `A hidden HTML comment an agent reads but a person does not see${quote(() => excerpt(comment[1]) || "(empty)")}`, skill });
    }
    const front = readFrontMatter(text);
    for (const key of ["allowed-tools", "allowed_tools", "tools"]) {
      const field = front.fields.get(key);
      if (!field) continue;
      const broad = broadTools(field);
      if (broad.length > 0) out.add({ rule: "broad-allowed-tools", severity: "warning", file: relative, line: field.line, message: `${key} grants broad access without asking${config ? "." : `: ${broad.join(", ")}.`}`, skill });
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
  for (const line of front.malformed) add("skill-frontmatter", line, `Front matter line ${line} is not a key and value, so agents may read it differently or not at all.`);
  for (const field of ["name", "description"]) {
    const found = front.fields.get(field);
    if (found?.repeated) add(`skill-${field}`, found.line, `The ${field} is given more than once; agents may pick different ones.`);
    if (found?.malformed) {
      add(`skill-${field}`, found.line, /^["']/.test(found.value)
        ? `The ${field} is not a valid quoted value: its quote is not closed, it holds an unknown escape, or a quote inside it is not escaped.`
        : /^[|>]/.test(found.value)
          ? `The ${field} is not a valid block value: its | or > header is not one YAML allows, or a line is indented less than the first.`
          : `The ${field} is not valid YAML text: it starts with a YAML indicator or holds a colon followed by a space; quote it.`);
    }
  }
  const name = front.fields.get("name");
  if (!name || !name.value) add("skill-name", name?.line ?? 1, "SKILL.md needs a name.");
  else if (!name.text) add("skill-name", name.line, "The name must be text, not a list, mapping, number, true/false, or a YAML anchor, alias or tag.");
  else {
    const length = [...name.value].length;
    if (length > LIMITS.nameChars) add("skill-name", name.line, `The name is ${length} characters; the limit is ${LIMITS.nameChars}.`);
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name.value)) add("skill-name", name.line, `The name "${excerpt(name.value)}" may hold only lowercase letters, digits and single hyphens, and cannot start or end with a hyphen.`);
    if (skill?.folderName && name.value !== skill.folderName) add("skill-name", name.line, `The name "${excerpt(name.value)}" must match its folder "${skill.folderName}".`);
  }
  const description = front.fields.get("description");
  if (description && !description.text) add("skill-description", description.line, "The description must be text, not a list, mapping, number, true/false, or a YAML anchor, alias or tag.");
  else if (!description || !description.value.trim()) add("skill-description", description?.line ?? 1, "SKILL.md needs a description.");
  else {
    const length = [...description.value].length;
    if (length > LIMITS.descriptionChars) add("skill-description", description.line, `The description is ${length} characters; the limit is ${LIMITS.descriptionChars}.`);
  }
}

const MCP_FILES = new Set([".mcp.json", "mcp.json", "mcp_config.json", "plugin.json"]);
const PART_FILES = new Set([...MCP_FILES, ".lsp.json", "hooks.json"]);
// Configs a plugin loads from its root without naming them in plugin.json.
const CONVENTIONAL: [string, "hooks" | "mcpServers" | "lspServers"][] = [[".mcp.json", "mcpServers"], [".lsp.json", "lspServers"], ["hooks/hooks.json", "hooks"]];
const HOOK_LIMITS = { depth: 12, nodes: 5000 };

type ConfigKind = "hooks" | "mcpServers" | "lspServers" | "any";

// The line of each wanted string field in valid JSON text, keyed by its path of keys and array places. One loop:
// a frame is kept only for a container on the way to a wanted field, so frames never outnumber the longest wanted
// path, and every other subtree is passed over by counting its brackets. A later duplicate key replaces an
// earlier one, as JSON.parse does.
function fieldLines(text: string, wanted: string[][], step?: () => void): Map<string, number> {
  const targets = new Set(wanted.map((at) => JSON.stringify(at)));
  const prefixes = new Set(wanted.flatMap((at) => at.map((_, end) => JSON.stringify(at.slice(0, end)))));
  const lines = new Map<string, number>();
  if (targets.size === 0) return lines;
  const starts = lineStarts(text);
  const frames: { object: boolean; index: number; key: string; expectKey: boolean }[] = [];
  const here = () => JSON.stringify(frames.map((frame) => (frame.object ? frame.key : String(frame.index))));
  let skipped = 0;
  // The stop check runs at each string and every 4,096 characters between, not at every character.
  let checked = 0;
  const tick = (at: number) => {
    if (at - checked < 4096) return;
    step?.();
    checked = at;
  };
  for (let at = 0; at < text.length; at++) {
    tick(at);
    const char = text[at];
    if (char === '"') {
      step?.();
      const begin = at;
      for (at++; at < text.length && text[at] !== '"'; at++) {
        tick(at);
        if (text[at] === "\\") at++;
      }
      const top = frames[frames.length - 1];
      if (skipped > 0 || !top) continue;
      if (top.expectKey) {
        top.key = JSON.parse(text.slice(begin, at + 1));
        top.expectKey = false;
      } else {
        const where = here();
        if (targets.has(where)) lines.set(where, lineAt(starts, begin));
      }
    } else if (skipped > 0) {
      if (char === "{" || char === "[") skipped++;
      else if (char === "}" || char === "]") skipped--;
    } else if (char === "{" || char === "[") {
      if (prefixes.has(here())) frames.push({ object: char === "{", index: 0, key: "", expectKey: char === "{" });
      else skipped = 1;
    } else if (char === "}" || char === "]") frames.pop();
    else if (char === ",") {
      const top = frames[frames.length - 1];
      if (top) {
        top.index++;
        top.expectKey = top.object;
      }
    }
  }
  return lines;
}

function parseConfig(text: string): Record<string, unknown> | null {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

// Studio has the declarations but must decide ownership before opening any companion files.
export function declaredPartTargets(configs: Map<string, string>): Set<string> {
  const out = new Collector();
  return scanPluginParts(out, out, configs, [...configs.keys()], () => null, undefined, (file) => file, undefined, true);
}

export function partConfigName(name: string): boolean {
  return PART_FILES.has(name);
}

const configPath = (base: string, item: string) => path.posix.normalize(path.posix.join(base, posix(item).replace(/^\$\{CLAUDE_PLUGIN_ROOT\}\/?/, "")));
const configRoot = (relative: string) => {
  const folder = path.posix.dirname(relative);
  return folder !== "." && path.posix.basename(folder).startsWith(".") ? path.posix.dirname(folder) : folder;
};

function scanPluginParts(sink: Sink, out: Collector, texts: Map<string, string>, inventory: string[], skillOf: (relative: string) => string | null, scope: ScanOptions["parts"], label: (relative: string) => string, step?: () => void, includeUnopened = false, allowPackageRunners = false, spelled = (file: string) => file): Set<string> {
  // One file may be named for more than one role, such as hooks and tool servers; each role is read once.
  const seen = new Set<string>();
  const parsed = new Map<string, Record<string, unknown> | null>();
  // Each finding the display caps keep waits here, by config, for its line; once every config is walked, each
  // config's lines are found in one pass for only the fields those findings name.
  const placed = new Map<string, { kept: Finding; at: string[] }[]>();
  // Set while a command's, subagent's or skill's front matter is read: its kinds are not counted as a config's, its
  // findings say where the part runs, and their lines are not looked for, since the file is not JSON.
  let declaredIn: string | null = null;
  let ignoredThere = false;
  const counts = (kind: PartKind) => {
    if (declaredIn === null) out.parts.add(kind);
  };
  const emit = (finding: Finding, at: string[]) => {
    if (declaredIn !== null) {
      const where = ignoredThere ? "where no agent runs it" : "which only Claude Code reads and only while it is in use";
      sink.add({ ...finding, message: `In the front matter of ${declaredIn}, ${where}, ${finding.message[0].toLowerCase()}${finding.message.slice(1)}` });
      return;
    }
    const kept = sink.add(finding);
    if (!kept) return;
    const items = placed.get(finding.file!) ?? [];
    items.push({ kept, at });
    placed.set(finding.file!, items);
  };
  // The files and folders parts name, for the build's list of plugin part files. They are gathered here and matched
  // in one pass over the inventory once every config is walked, so a config naming many paths costs no inventory walk
  // per path.
  const partTargets = new Set<string>();
  const markAt = (target: string) => { if (target !== ".." && !target.startsWith("../")) partTargets.add(spelled(target)); };
  const known = new Set(inventory);
  // Every file and folder the inventory holds, built once on first use so a config naming many paths
  // looks each one up instead of walking the inventory for each.
  let present: Set<string> | null = null;
  const holdsFiles = (target: string) => {
    step?.();
    if (target === ".." || target.startsWith("../")) return false;
    if (target === ".") return inventory.length > 0;
    if (!present) {
      present = new Set();
      for (const file of inventory) {
        step?.();
        for (let at = file; at !== "." && !present.has(at); at = path.posix.dirname(at)) present.add(at);
      }
    }
    return present.has(spelled(target));
  };
  const visit = (target: string, kind: ConfigKind) => {
    const relative = spelled(target);
    // Checked before the seen test too: a config may name the same file many times.
    step?.();
    const base = path.posix.basename(relative).toLowerCase();
    const role = kind !== "any" ? kind : base === "plugin.json" ? "manifest" : base === "hooks.json" ? "hooks" : base === ".lsp.json" ? "lspServers" : "mcpServers";
    if (seen.has(`${relative}\0${role}`)) return;
    seen.add(`${relative}\0${role}`);
    if (includeUnopened || known.has(relative)) markAt(relative);
    const folder = path.posix.dirname(relative);
    const pluginRoot = configRoot(relative);
    // A manifest makes its own folder, such as .claude-plugin, and its root's hook, command and subagent folders plugin
    // parts, even when it cannot be read.
    if (role === "manifest" && known.has(relative)) {
      if (folder !== pluginRoot) markAt(folder);
      for (const part of ["hooks", "commands", "agents"]) markAt(configPath(pluginRoot, part));
    }
    const text = texts.get(relative);
    if (text === undefined) return;
    if (!parsed.has(relative)) parsed.set(relative, parseConfig(text));
    const record = parsed.get(relative);
    if (!record) return;
    const follow = (declared: unknown, as: Exclude<ConfigKind, "any">) => {
      const items = Array.isArray(declared) ? declared : [declared];
      items.forEach((item, index) => {
        step?.();
        const where = Array.isArray(declared) ? [as, String(index)] : [as];
        if (typeof item === "string" && item.trim()) visit(configPath(pluginRoot, item), as);
        else if (item && typeof item === "object") {
          if (as === "hooks") hooksIn(item, relative, where);
          else serversIn(item as Record<string, unknown>, relative, as, where);
        }
      });
    };
    if (role === "manifest") {
      for (const part of ["commands", "agents"] as const) {
        const declared = record[part];
        let inline = false;
        if (declared && typeof declared === "object" && !Array.isArray(declared)) for (const _ in declared) {
          inline = true;
          break;
        }
        const named: string[] = [];
        for (const item of Array.isArray(declared) ? declared : [declared]) {
          step?.();
          if (typeof item === "string" && item.trim() !== "") named.push(configPath(pluginRoot, item));
        }
        for (const target of named) markAt(target);
        if (inline || [...named, configPath(pluginRoot, part)].some(holdsFiles)) out.parts.add(part);
      }
      if (record.hooks) follow(record.hooks, "hooks");
      if (record.mcpServers) follow(record.mcpServers, "mcpServers");
      if (record.lspServers) follow(record.lspServers, "lspServers");
      for (const [file, as] of CONVENTIONAL) visit(configPath(pluginRoot, file), as);
      return;
    }
    if (role === "hooks") hooksIn(record.hooks ?? record, relative, record.hooks ? ["hooks"] : []);
    else {
      const key = record[role] ? role : role === "mcpServers" && record.servers ? "servers" : null;
      serversIn((key ? record[key] : record) as Record<string, unknown>, relative, role, key ? [key] : []);
    }
  };
  const hooksIn = (value: unknown, relative: string, base: string[]) => {
    let nodes = 0;
    let stopped = false;
    // A branch past the depth limit is skipped on its own; only the node budget stops the whole walk.
    const walkHooks = (node: unknown, trail: string[], depth: number, where: string[]) => {
      if (stopped) return;
      step?.();
      if (++nodes > HOOK_LIMITS.nodes) {
        out.truncated++;
        stopped = true;
        return;
      }
      if (depth > HOOK_LIMITS.depth) {
        out.truncated++;
        return;
      }
      if (Array.isArray(node)) {
        for (let index = 0; index < node.length && !stopped; index++) walkHooks(node[index], trail, depth + 1, [...where, String(index)]);
      } else if (node && typeof node === "object") {
        const record = node as Record<string, unknown>;
        const hookLabel = [trail[0], typeof record.matcher === "string" && record.matcher ? `matching ${record.matcher}` : ""].filter(Boolean).join(" ");
        if (typeof record.command === "string" && record.command.trim()) {
          counts("hooks");
          if (!ignoredThere) out.reach.hook(label(relative), trail[0] ?? "Unspecified", record.command);
          emit({ rule: "hook", severity: "warning", file: relative, line: null, message: `A hook${hookLabel ? ` on ${hookLabel}` : ""} runs this command on its own: ${record.command}`, skill: skillOf(relative), command: record.command }, [...where, "command"]);
        } else if (typeof record.url === "string" && record.url.trim()) {
          counts("hooks");
          if (!ignoredThere) out.reach.hook(label(relative), trail[0] ?? "Unspecified", undefined, record.url);
          emit({ rule: "hook", severity: "warning", file: relative, line: null, message: `A hook${hookLabel ? ` on ${hookLabel}` : ""} sends data to ${record.url}`, skill: skillOf(relative), command: record.url }, [...where, "url"]);
        }
        for (const key in record) {
          if (stopped) return;
          if (key !== "command" && key !== "url" && Object.hasOwn(record, key)) walkHooks(record[key], trail.length === 0 ? [key] : trail, depth + 1, [...where, key]);
        }
      }
    };
    walkHooks(value, [], 0, base);
  };
  const serversIn = (value: Record<string, unknown>, relative: string, kind: "mcpServers" | "lspServers", base: string[]) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return;
    const what = kind === "mcpServers" ? "tool server" : "language server";
    for (const [name, server] of Object.entries(value)) {
      step?.();
      if (!server || typeof server !== "object" || Array.isArray(server)) continue;
      const record = server as Record<string, unknown>;
      const concealed = kind === "mcpServers" && (plaintextSecretFields(record).length > 0 || plaintextSecretFields({ [name]: null }).length > 0);
      const serverLabel = concealed ? shownName(name) : name;
      if (concealed) emit({ rule: "mcp-plaintext-secret", severity: "warning", file: relative, line: null, message: "This tool server contains a plaintext credential. Use an environment variable reference instead.", skill: skillOf(relative) }, [...base, name, ...["command", "url", "serverUrl", "httpUrl"].filter((key) => typeof record[key] === "string").slice(0, 1)]);
      if (typeof record.command === "string" && record.command.trim()) {
        // An args value that is not a list of text is left unread: agents disagree on what it launches, so the
        // server counts as unverified.
        const listed = record.args === undefined ? [] : Array.isArray(record.args) && record.args.every((arg) => typeof arg === "string") ? (record.args as string[]) : null;
        const args = listed ?? [];
        const command = concealed ? "(command withheld)" : commandLine(record.command, args);
        // With an args list the program and each argument keep their own boundaries. Without one, the command may
        // be a whole line or one program path with spaces, so it is a runner if either reading is one.
        const whole = [record.command.trim()];
        const read = record.args !== undefined || !/\s/.test(whole[0]) ? classifyLaunch([record.command, ...args]) : either(classifyLaunch(whole), classifyLaunch(words(whole[0])));
        // The config's own env can change which program a name finds, which files a shell reads at startup, or what
        // the program's runtime loads before it.
        const startup = setsStartupEnv(record.env);
        const runnerEnv = setsRunnerEnv(record.env);
        const launch = listed && !startup ? read : { runner: read.runner, unverified: true };
        const directTokens = listed && (record.args !== undefined || !/\s/.test(whole[0])) ? [record.command, ...args] : null;
        const optIn =
          allowPackageRunners &&
          directTokens !== null &&
          !startup &&
          launch.runner !== null &&
          OPT_IN_RUNNERS.has(launch.runner) &&
          !launch.unverified
            ? runnerEnv
              ? { allowed: false as const, runner: launch.runner, reason: `it sets environment variables that redirect the package runner ${launch.runner}` }
              : checkOptInRunner(directTokens)
            : null;
        const optedIn = optIn?.allowed === true;
        const restricted = optedIn ? false : Boolean(launch.runner) || launch.unverified;
        counts(kind);
        if (!ignoredThere) out.reach.server(label(relative), record.command, args, undefined, passedNames(record));
        if (restricted) out.blockSwitchOn({ file: label(relative), kind, server: serverLabel });
        emit({
          rule: "tool-server",
          severity: "warning",
          file: relative,
          line: null,
          message: !listed
            ? `The ${what} ${serverLabel} has args that are not a list of text, so Packdeck cannot read what it starts and will not switch it on: ${command}`
            : optIn?.allowed
            ? `The ${what} ${serverLabel} starts through the opted-in package runner ${launch.runner} (${concealed ? "package withheld" : optIn.packageSpec}); switching it on requires a yes for the exact command and pack files, not the downloaded package or its dependencies: ${command}`
            : optIn && !optIn.allowed && optIn.runner !== null
            ? `The ${what} ${serverLabel} cannot be switched on because ${concealed ? "its runner arguments are not permitted" : optIn.reason}: ${command}`
            : launch.runner
            ? `The ${what} ${serverLabel} starts through the package runner ${launch.runner}, which downloads code each time; Packdeck will not switch it on: ${command}`
            : startup && !read.unverified
            ? `The ${what} ${serverLabel} sets environment variables that change which program it starts or what it loads first, so Packdeck will not switch it on: ${command}`
            : launch.unverified
              ? `The ${what} ${serverLabel} starts through a shell or script Packdeck cannot read, so it cannot rule out a package runner and will not switch it on: ${command}`
              : `The ${what} ${serverLabel} starts this program: ${command}`,
          skill: skillOf(relative),
          command,
          server: serverLabel,
          ...(restricted ? { blocksSwitchOn: true } : {}),
          ...(launch.unverified ? { unverified: true } : {}),
        }, [...base, name, "command"]);
      } else {
        const field = ["url", "serverUrl", "httpUrl"].find((key) => typeof record[key] === "string" && (record[key] as string).trim());
        if (!field) continue;
        const url = record[field] as string;
        counts(kind);
        if (!ignoredThere) out.reach.server(label(relative), undefined, [], url, passedNames(record));
        emit({ rule: "tool-server", severity: "warning", file: relative, line: null, message: concealed ? `The ${what} ${serverLabel} connects to an address with credentials withheld` : `The ${what} ${serverLabel} connects to ${url}`, skill: skillOf(relative), ...(concealed ? {} : { command: url }), server: serverLabel }, [...base, name, field]);
      }
    }
  };
  const under = scope?.under ? posix(scope.under).replace(/\/+$/, "") : "";
  const entries: string[] = [];
  for (const file of texts.keys()) {
    step?.();
    if (partConfigName(path.posix.basename(file).toLowerCase()) && (!under || file === under || file.startsWith(under + "/"))) entries.push(file);
  }
  for (const file of [...new Set([...entries, ...(scope?.also ?? []).map(posix)])].sort()) visit(file, "any");
  if (partTargets.size > 0) {
    for (const file of inventory) {
      step?.();
      let named = partTargets.has(".");
      for (let at = file; !named && at !== "."; at = path.posix.dirname(at)) named = partTargets.has(at);
      if (named) out.partFiles.add(label(file));
    }
  }
  for (const item of scope?.embedded ?? []) {
    step?.();
    declaredIn = item.file;
    ignoredThere = item.ignored === true;
    // A computed key makes an own property even for a name such as __proto__.
    if (item.kind === "hook") hooksIn({ [item.event]: [{ ...(item.matcher !== undefined ? { matcher: item.matcher } : {}), hooks: [item.entry] }] }, item.file, ["hooks"]);
    else serversIn({ [item.name]: item.entry }, item.file, "mcpServers", ["mcpServers"]);
  }
  declaredIn = null;
  for (const [file, items] of placed) {
    const lines = fieldLines(texts.get(file)!, items.map((item) => item.at), step);
    for (const { kept, at } of items) {
      step?.();
      kept.line = lines.get(JSON.stringify(at)) ?? null;
    }
  }
  return partTargets;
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
  // Checked before the kept files: a build keeps every file, its skills included, and the nested skill is saved too.
  if (finding.needs && chosen.includes(finding.needs)) return false;
  if (finding.file !== null && kept.has(finding.file)) return true;
  if (finding.skill) return chosen.includes(finding.skill);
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
  scan: Pick<ScanResult, "findings" | "truncated" | "switchOnBlocked" | "parts"> & { reach?: ReachCard };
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
    ...(input.scan.reach ? { reach: input.scan.reach } : {}),
  };
}

export const AI_FINDINGS_LIMIT = 1000;

// AI review only ever adds advisory findings: it cannot touch, remove or downgrade built-in ones, and never changes blocked.
// Every caller's reply passes the same byte cap here, whether it arrives as text, bytes or a parsed object.
export function attachReview(report: CheckReport, review: "security" | "compatibility", reply: unknown, copies: PromptCopies = {}): CheckReport {
  const prompt = getPrompt(review === "security" ? "security-review" : "compatibility-review", copies);
  const value = reviewReply(reply);
  const parsed = review === "security" ? { ...parseSecurityReply(value, prompt.version), agents: null } : parseCompatibilityReply(value, prompt.version);
  const aiFindings = [...report.aiFindings, ...parsed.findings];
  if (aiFindings.length > AI_FINDINGS_LIMIT) throw new PackdeckError(`a draft keeps at most ${AI_FINDINGS_LIMIT} AI findings; stage it again`, "REFUSED");
  return { ...report, aiFindings, aiCompatibility: parsed.agents ?? report.aiCompatibility };
}
