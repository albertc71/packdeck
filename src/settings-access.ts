import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Capture the real host OS at module load so tests overriding process.platform for path rules still invoke this host's OS tools.
const HOST_PLATFORM = process.platform;
const POSIX = HOST_PLATFORM !== "win32";
export const ACL_HELPER_TIMEOUT_MS = HOST_PLATFORM === "win32" ? 15_000 : 5_000;

export interface SettingsAccess {
  uid?: number;
  gid?: number;
  mode?: number;
  // Linux: numeric POSIX ACL text or null when confirmed plain.
  // macOS: normalized ls -led ACL text or null when confirmed plain.
  // Windows: exact full DACL SDDL (D:..., never collapsed to null).
  acl: string | null;
  // Windows owner SID or well-known SDDL alias (e.g. S-1-5-21-...-1001 or LA); undefined on POSIX.
  winOwner?: string;
}

// A file or its access rules are not what Packdeck expects there, as opposed to a check that could not be made, such as one whose
// tool timed out.
export class ChangedOutside extends Error {}

export interface OwnedFileHandle {
  identity: fs.BigIntStats;
  parentStat: fs.BigIntStats;
  parentReal: string;
  cleanup: (checkFolder?: () => void) => void;
}

export interface DarwinAclInfo {
  canonical: string | null;
  explicitRules: string[];
  inheritedRules: string[];
  hasAllowRule: boolean;
  extended: boolean;
}

export type DarwinApplyPlan =
  | { action: "noop" | "refuse" }
  | { action: "insert-explicit" | "reset-then-insert"; rules: string[] };

export function assertPlainWritableSettingsTarget(file: string, stat: fs.Stats | fs.BigIntStats | undefined, links = 1): void {
  if (!stat) return;
  if (!stat.isFile()) throw new ChangedOutside(`${file} is not a plain settings file`);
  if (Number(stat.nlink) > links) throw new ChangedOutside(`${file} has another hard link, so Packdeck cannot replace it without breaking the link`);
  // rename(2) checks only parent directory write permission on POSIX, so enforce the target file's own write permission first.
  fs.accessSync(file, fs.constants.W_OK);
}

export function sameParentDirectory(parent: string, before: fs.BigIntStats | undefined, parentRealBefore: string | undefined): boolean {
  const now = fs.statSync(parent, { bigint: true, throwIfNoEntry: false });
  if (!before || !now?.isDirectory() || !parentRealBefore) return false;
  let real: string;
  try { real = fs.realpathSync.native(parent); } catch { return false; }
  const sameReal = HOST_PLATFORM === "win32" ? real.toLowerCase() === parentRealBefore.toLowerCase() : real === parentRealBefore;
  return sameReal && (before.ino === 0n || (now.dev === before.dev && now.ino === before.ino));
}

export function assertOwnedTemp(
  targetPath: string,
  expected: fs.BigIntStats,
  message: string,
  options: { expectZero?: boolean; checkMetadata?: boolean; links?: 1n | 2n } = {},
): fs.BigIntStats {
  const now = fs.lstatSync(targetPath, { bigint: true, throwIfNoEntry: false });
  const sameInode = !now || expected.ino === 0n || (now.dev === expected.dev && now.ino === expected.ino && now.birthtimeNs === expected.birthtimeNs);
  const metaOk = !options.checkMetadata || (
    now !== undefined && now.size === expected.size &&
    (!POSIX || (now.uid === expected.uid && now.gid === expected.gid && (now.mode & 0o777n) === (expected.mode & 0o777n) && now.ctimeNs === expected.ctimeNs))
  );
  if (!now || !now.isFile() || now.nlink !== (options.links ?? 1n) || !sameInode || (options.expectZero && now.size !== 0n) || !metaOk) throw new Error(message);
  return now;
}

export const settingsCopyOwners = (creator = process.getuid?.(), preserved?: number): number[] =>
  [creator, preserved].filter((uid): uid is number => uid !== undefined);

export function settingsOwnersForFingerprint(owners: number[], exact: boolean, size: number): number[] | undefined {
  // Only the creating owner can have a pre-write blank; access is restored after the bytes are written.
  return exact ? owners : size === 0 ? owners.slice(0, 1) : undefined;
}

export function cleanupOwnedFile(
  parent: string,
  targetPath: string,
  dirBefore: fs.BigIntStats | undefined,
  parentRealBefore: string | undefined,
  identity: fs.BigIntStats | undefined,
  checkFolder?: () => void,
  expectedOwners = settingsCopyOwners(),
  { expectEmpty = false }: { expectEmpty?: boolean } = {},
): boolean {
  // Verify parent folder identity and owned inode before unlinking so a moved folder or external collision never removes an unowned path.
  checkFolder?.();
  if (!sameParentDirectory(parent, dirBefore, parentRealBefore)) throw new Error("parent folder changed");
  const now = fs.lstatSync(targetPath, { bigint: true, throwIfNoEntry: false });
  if (!now) return false;
  if (!identity) throw new Error("temporary file ownership could not be verified");
  if (identity.ino !== 0n && (now.dev !== identity.dev || now.ino !== identity.ino || now.birthtimeNs !== identity.birthtimeNs)) throw new Error("temporary file was replaced");
  if (!now.isFile() || now.nlink !== 1n) throw new Error("temporary path is no longer an owned plain file");
  if (POSIX && expectedOwners.length && !expectedOwners.includes(Number(now.uid))) throw new Error("temporary file is no longer owned by the expected user");
  if (expectEmpty && now.size !== 0n) throw new ChangedOutside(`${targetPath} was edited before its settings claim was saved`);
  try {
    fs.unlinkSync(targetPath);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return false;
  }
}

export function parseLinuxPosixAcl(stdout: string): { canonical: string; extended: boolean } | null {
  const entries: string[] = [];
  let hasUser = false, hasGroup = false, hasOther = false, extended = false;
  for (const raw of stdout.split(/\r?\n/)) {
    const line = raw.replace(/\s+#.*$/, "").trim();
    if (!line || line.startsWith("#")) continue;
    if (line.startsWith("user::")) hasUser = true;
    else if (line.startsWith("group::")) hasGroup = true;
    else if (line.startsWith("other::")) hasOther = true;
    else if (line.startsWith("mask::") || /^(?:user|group):[^:]+:/.test(line)) extended = true;
    entries.push(line);
  }
  return hasUser && hasGroup && hasOther ? { canonical: entries.join("\n"), extended } : null;
}

// GNU coreutils ls prints 10 mode chars for a plain file, '.' for SELinux context with no ACL, and '+' when any ACL exists.
export function parseLinuxLsMarker(stdout: string): "plain" | "extended" | "unknown" {
  const token = (stdout.split(/\r?\n/).map((line) => line.trim()).find(Boolean) ?? "").split(/\s+/)[0] ?? "";
  if (/^-[rwxstST-]{9}\.?$/.test(token)) return "plain";
  if (/^-[rwxstST-]{9}\+$/.test(token)) return "extended";
  return "unknown";
}

export function parseDarwinLsAcl(stdout: string): DarwinAclInfo | null {
  const lines = stdout.split(/\r?\n/).filter((line) => line.trim().length > 0);
  const modeToken = lines[0]?.trim().split(/\s+/)[0] ?? "";
  if (!/^-[rwxstST-]{9}[+@]?$/.test(modeToken)) return null;
  const rules: string[] = [], explicitRules: string[] = [], inheritedRules: string[] = [];
  let hasAllowRule = false;
  for (const line of lines.slice(1)) {
    const match = /^\s*\d+:\s+(\S+\s+(inherited\s+)?(allow|deny)\s+.+)$/.exec(line);
    if (!match) return null;
    const rule = match[1].trim();
    rules.push(rule);
    (match[2] ? inheritedRules : explicitRules).push(rule);
    if (match[3] === "allow") hasAllowRule = true;
  }
  if (modeToken.endsWith("+") && rules.length === 0) return null;
  return { canonical: rules.length ? rules.join("\n") : null, explicitRules, inheritedRules, hasAllowRule, extended: rules.length > 0 };
}

export function planDarwinAclApply(current: DarwinAclInfo, desiredAcl: string | null): DarwinApplyPlan {
  if (current.canonical === desiredAcl) return { action: "noop" };
  const desiredExplicit: string[] = [], desiredInherited: string[] = [];
  for (const rule of desiredAcl ? desiredAcl.split("\n").filter(Boolean) : []) {
    (/^\S+\s+inherited\s+(?:allow|deny)\s+/.test(rule) ? desiredInherited : desiredExplicit).push(rule);
  }
  const sameInherited = current.inheritedRules.length === desiredInherited.length && current.inheritedRules.every((r, i) => r === desiredInherited[i]);
  if (sameInherited && current.explicitRules.length === 0) return { action: "insert-explicit", rules: desiredExplicit };
  if (desiredInherited.length === 0) return { action: "reset-then-insert", rules: desiredExplicit };
  return { action: "refuse" };
}

export function sameWindowsPrincipal(left: string, right: string): boolean {
  const a = left.toUpperCase(), b = right.toUpperCase();
  if (a === b) return true;
  const alias = (sid: string) =>
    sid === "S-1-5-18" ? "SY" : sid === "S-1-5-19" ? "LS" : sid === "S-1-5-20" ? "NS" :
    sid === "S-1-5-32-544" ? "BA" : sid === "S-1-5-32-545" ? "BU" :
    /^S-1-5-21-[0-9-]+-500$/.test(sid) ? "LA" : /^S-1-5-21-[0-9-]+-501$/.test(sid) ? "LG" : null;
  return alias(a) === b || alias(b) === a;
}

function extractDaclSection(rest: string): string | null {
  if (!rest.startsWith("D:")) return null;
  let depth = 0, end = rest.length;
  for (let i = 2; i < rest.length; i++) {
    if (rest[i] === "(") depth++;
    else if (rest[i] === ")") { if (--depth < 0) return null; }
    else if (depth === 0 && rest[i] === "S" && rest[i + 1] === ":") { end = i; break; }
  }
  return depth === 0 ? rest.slice(0, end) : null;
}

// Extracts exact owner (SID or well-known SDDL alias) and DACL (D:..., without trailing SACL S:...) from Get-Acl SDDL.
export function parseWindowsSecuritySddl(sddl: string): { owner: string; dacl: string } | null {
  const head = /^O:(S-1-[0-9-]+|[A-Z]{2})(?:G:(?:S-1-[0-9-]+|[A-Z]{2}))?(D:.*)$/.exec(sddl.trim());
  const dacl = head ? extractDaclSection(head[2]) : null;
  return head && dacl ? { owner: head[1], dacl } : null;
}

export function parseWindowsIcaclsDacl(content: string): string | null {
  const lines = content.replace(/^\uFEFF/, "").split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  return lines[1] ? extractDaclSection(lines[1]) : null;
}

export function isWindowsOwnerOnlyProtectedSddl(sddl: string, ownerSid: string): boolean {
  const dacl = sddl.startsWith("O:") ? parseWindowsSecuritySddl(sddl)?.dacl : sddl.trim();
  if (!dacl || !/^D:[^(\r\n]*P/.test(dacl) || !/^D:[A-Z]*(?:\([^()]+\))+$/.test(dacl)) return false;
  return [...dacl.matchAll(/\(([^)]*)\)/g)].every((m) => {
    const f = m[1].split(";");
    return f.length === 6 && f[0] === "A" && sameWindowsPrincipal(f[5], ownerSid);
  });
}

export const formatWindowsIcaclsRestore = (basename: string, dacl: string): Buffer => Buffer.from(`\uFEFF${basename}\r\n${dacl}\r\n`, "utf16le");
export const windowsPrivateLockArgs = (target: string, sid: string): string[] => [target, "/inheritance:r", "/grant:r", `*${sid}:(F)`, "/L", "/q"];
export const windowsResetAclArgs = (target: string): string[] => [target, "/reset", "/L", "/q"];
export const windowsRestoreAclArgs = (parentDir: string, savedPath: string): string[] => [parentDir, "/restore", savedPath, "/L", "/q"];

// Mirrors src/accounts.ts: built-in Get-Acl works under Constrained Language Mode on every supported Node version
// without .ps1 files, .NET calls, or cmd.exe, and passes paths strictly through the environment.
export function windowsSecurityCommand(targets: string[]): { file: string; args: string[]; env: NodeJS.ProcessEnv } {
  const systemRoot = process.env.SystemRoot ?? "C:\\Windows";
  const script = "$ErrorActionPreference = 'Stop'; foreach ($target in $env:PACKDECK_SECURITY_PATHS -split \"`n\") { (Get-Acl -LiteralPath $target).Sddl }";
  return {
    file: path.join(systemRoot, "System32", "WindowsPowerShell\\v1.0\\powershell.exe"),
    args: ["-NoProfile", "-NonInteractive", "-Command", script],
    env: { SystemRoot: systemRoot, PACKDECK_SECURITY_PATHS: targets.join("\n") },
  };
}

let cachedPathKey = "";
const resolvedTools = new Map<string, string | null>();
let cachedWindowsSid: string | undefined;
let cachedWindowsCreatedOwner: string | undefined;

const winTool = (exe: string) => {
  const base = exe.replace(/\.exe$/i, "");
  return process.env.SystemRoot ? [path.join(process.env.SystemRoot, "System32", exe), exe, base] : [exe, base];
};

function runTool(toolKey: string, candidates: string[], args: string[], input?: string, env?: NodeJS.ProcessEnv) {
  const key = process.env.PATH ?? "";
  if (key !== cachedPathKey) { cachedPathKey = key; resolvedTools.clear(); }
  const cached = resolvedTools.get(toolKey);
  if (cached === null) {
    return { status: null, signal: null, stdout: "", stderr: "", error: Object.assign(new Error(`spawnSync ${toolKey} ENOENT`), { code: "ENOENT" }) };
  }
  let last: ReturnType<typeof spawnSync> | undefined;
  for (const command of cached ? [cached] : candidates) {
    const res = spawnSync(command, args, {
      encoding: "utf8",
      windowsHide: true,
      timeout: settingsAclOps.timeoutMs,
      ...(input !== undefined ? { input } : {}),
      ...(env !== undefined ? { env } : {}),
    });
    if ((res.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") { last = res; continue; }
    resolvedTools.set(toolKey, command);
    return res;
  }
  resolvedTools.set(toolKey, null);
  return last!;
}

const isTimeout = (res: { error?: Error; signal?: NodeJS.Signals | null }) =>
  (res.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT" || res.signal === "SIGTERM";

function execTool(toolKey: string, candidates: string[], args: string[], action: string, file: string, input?: string, env?: NodeJS.ProcessEnv): string {
  const res = runTool(toolKey, candidates, args, input, env);
  if (isTimeout(res)) throw new Error(`Packdeck timed out ${action} for ${file}`);
  if (res.error || res.status !== 0) {
    const detail = String(res.stderr ?? res.stdout ?? "").trim() || (res.error ? res.error.message : `exit ${res.status}`);
    throw new Error(`Packdeck could not ${action} for ${file}: ${detail}`);
  }
  return String(res.stdout ?? "");
}

function readLinuxAcl(file: string): string | null {
  const res = runTool("getfacl", ["getfacl", "/usr/bin/getfacl", "/bin/getfacl"], ["-P", "--absolute-names", "--numeric", "--omit-header", "--", file]);
  if (isTimeout(res)) throw new Error(`Packdeck timed out reading access rules for ${file}`);
  const stderr = String(res.stderr ?? "").trim();
  if ((res.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT" || (res.status !== 0 && /operation not supported|not supported|enotsup|eopnotsupp/i.test(stderr))) {
    const marker = parseLinuxLsMarker(execTool("ls", ["ls", "/usr/bin/ls", "/bin/ls"], ["-ld", "--", file], "checking access rules", file));
    if (marker === "plain") return null;
    if (marker === "extended") throw new Error(`${file} has custom access rules, and Packdeck needs getfacl and setfacl to preserve them`);
    throw new Error(`Packdeck could not verify whether ${file} has custom access rules`);
  }
  if (res.error || res.status !== 0) {
    throw new Error(`Packdeck could not read access rules for ${file}: ${stderr || (res.error ? res.error.message : `exit ${res.status}`)}`);
  }
  const parsed = parseLinuxPosixAcl(String(res.stdout ?? ""));
  if (!parsed) throw new Error(`Packdeck could not read access rules for ${file}`);
  return parsed.extended ? parsed.canonical : null;
}

function runSetfacl(args: string[], action: string, file: string, enoentMsg: string, input?: string): void {
  const res = runTool("setfacl", ["setfacl", "/usr/bin/setfacl", "/bin/setfacl"], args, input);
  if (isTimeout(res)) throw new Error(`Packdeck timed out ${action} ${file}`);
  if ((res.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") throw new Error(enoentMsg);
  if (res.error || res.status !== 0) {
    throw new Error(`Packdeck could not ${action} ${file}: ${String(res.stderr ?? "").trim() || (res.error ? res.error.message : `exit ${res.status}`)}`);
  }
}

function applyLinuxAcl(file: string, target: string, access: SettingsAccess): void {
  if (access.acl === null) {
    // Check once whether the parent directory's default ACL leaked onto target before applying plain POSIX mode bits.
    let hasInherited = false;
    try { hasInherited = settingsAclOps.readAcl(target) !== null; } catch (error) {
      if (error instanceof Error && /needs getfacl and setfacl/.test(error.message)) {
        throw new Error(`Packdeck could not clear inherited access rules on replacement for ${file}; install setfacl or remove the directory default ACL`);
      }
      throw error;
    }
    if (hasInherited) {
      runSetfacl(["-P", "-b", "--", target], "clearing inherited access rules on replacement for", file,
        `Packdeck could not clear inherited access rules on replacement for ${file}; install setfacl or remove the directory default ACL`);
      if (settingsAclOps.readAcl(target) !== null) throw new Error(`Packdeck could not verify cleared access rules on replacement for ${file}`);
    }
    if (access.mode !== undefined) {
      fs.chmodSync(target, access.mode);
      if ((fs.lstatSync(target).mode & 0o777) !== access.mode) throw new Error(`Packdeck could not verify preserved permissions on ${file}`);
    }
    return;
  }
  // Apply the complete POSIX ACL directly onto the 0o600 temp file so group bits never widen before the ACL mask applies.
  runSetfacl(["-P", "--set-file=-", "--", target], "preserving custom access rules on", file,
    `${file} has custom access rules, and Packdeck needs setfacl to preserve them`, `${access.acl}\n`);
  if (settingsAclOps.readAcl(target) !== access.acl || (access.mode !== undefined && (fs.lstatSync(target).mode & 0o777) !== access.mode)) {
    throw new Error(`Packdeck could not verify preserved permissions, owner, or access rules on ${file}`);
  }
}

function readDarwinParsed(file: string, action = "reading access rules", label = file): DarwinAclInfo {
  const parsed = parseDarwinLsAcl(execTool("ls", ["/bin/ls", "ls", "/usr/bin/ls"], ["-led", "--", file], action, label));
  if (!parsed) throw new Error(`Packdeck could not ${action} for ${label}`);
  return parsed;
}

function ensureDarwinPrivateStaging(sourceFile: string, target: string): void {
  // Inherited deny rules do not grant access to other users, so leave them intact instead of stripping them with chmod -N.
  if (!readDarwinParsed(target, "verifying private staging access", sourceFile).hasAllowRule) return;
  const clear = runTool("chmod", ["/bin/chmod", "chmod", "/usr/bin/chmod"], ["-N", path.resolve(target)]);
  if (isTimeout(clear)) throw new Error(`Packdeck timed out clearing staging access rules for ${sourceFile}`);
  if (readDarwinParsed(target, "verifying private staging access", sourceFile).hasAllowRule) {
    throw new Error(`Packdeck could not ensure private staging access for ${sourceFile} because inherited allow rules apply to the folder`);
  }
}

function applyDarwinAcl(file: string, target: string, access: SettingsAccess): void {
  const absTarget = path.resolve(target);
  const plan = planDarwinAclApply(readDarwinParsed(target, "reading access rules", file), access.acl);
  if (plan.action === "refuse") throw new Error(`Packdeck could not preserve inherited access rules on ${file}`);
  if (plan.action === "reset-then-insert") {
    execTool("chmod", ["/bin/chmod", "chmod", "/usr/bin/chmod"], ["-N", absTarget], "resetting access rules on replacement", file);
  }
  if (plan.action === "insert-explicit" || plan.action === "reset-then-insert") {
    // Use chmod +a# per explicit entry (with absolute path, no -- after mode operand) so inherited ACEs stay intact.
    for (let i = 0; i < plan.rules.length; i++) {
      execTool("chmod", ["/bin/chmod", "chmod", "/usr/bin/chmod"], ["+a#", String(i), plan.rules[i], absTarget], "preserving custom access rules", file);
    }
  }
  if (access.mode !== undefined) fs.chmodSync(target, access.mode);
  if (settingsAclOps.readAcl(target) !== access.acl || (access.mode !== undefined && (fs.lstatSync(target).mode & 0o777) !== access.mode)) {
    throw new Error(`Packdeck could not verify preserved permissions, owner, or access rules on ${file}`);
  }
}

function currentWindowsUserSid(): string {
  if (cachedWindowsSid) return cachedWindowsSid;
  const match = /"(S-1-[0-9-]+)"/i.exec(execTool("whoami", winTool("whoami.exe"), ["/user", "/fo", "csv", "/nh"], "determining current user SID", "settings"));
  if (!match) throw new Error("Packdeck could not parse the current Windows user SID for private staging");
  return (cachedWindowsSid = match[1]);
}

function readWindowsSecurityMany(targets: string[]): { owner: string; dacl: string }[] {
  const cmd = windowsSecurityCommand(targets);
  const stdout = execTool("powershell", [cmd.file], cmd.args, "reading access rules", targets[0] ?? "settings", undefined, cmd.env);
  const lines = stdout.split(/\r?\n/).map((line) => line.trim()).filter((line) => line.startsWith("O:"));
  if (lines.length !== targets.length) throw new Error(`Packdeck could not read access rules for ${targets[0] ?? "settings"}`);
  return lines.map((line, i) => {
    const parsed = parseWindowsSecuritySddl(line);
    if (!parsed) throw new Error(`Packdeck could not read access rules for ${targets[i]}`);
    return parsed;
  });
}

// Fast native icacls /save /L read for DACL-only checks (staging lock, reset verify, post-restore verify, final confirm)
// so brand-new files invoke zero PowerShell processes and existing files need Get-Acl only once for owner + DACL.
function readWindowsDaclIcacls(file: string): string {
  const saved = path.join(os.tmpdir(), `.packdeck-acl-${randomUUID()}.sddl`);
  try {
    execTool("icacls", winTool("icacls.exe"), [file, "/save", saved, "/L", "/q"], "reading access rules", file);
    const dacl = parseWindowsIcaclsDacl(fs.readFileSync(saved, "utf16le"));
    if (!dacl) throw new Error(`Packdeck could not read access rules for ${file}`);
    return dacl;
  } finally {
    fs.rmSync(saved, { force: true });
  }
}

function ensureWindowsPrivateStaging(sourceFile: string, target: string): void {
  const sid = settingsAclOps.currentWindowsSid();
  execTool("icacls", winTool("icacls.exe"), windowsPrivateLockArgs(target, sid), "locking private staging access", sourceFile);
  if (!isWindowsOwnerOnlyProtectedSddl(readWindowsDaclIcacls(target), sid)) {
    throw new Error(`Packdeck could not verify private staging access for ${sourceFile}`);
  }
}

function resetWindowsNewFileAcl(file: string, target: string): void {
  execTool("icacls", winTool("icacls.exe"), windowsResetAclArgs(target), "restoring default access rules", file);
  if (/^D:[^(\r\n]*P/.test(readWindowsDaclIcacls(target))) {
    throw new Error(`Packdeck could not verify default inherited access rules on new settings file ${file}`);
  }
}

function applyWindowsAcl(file: string, target: string, access: SettingsAccess): void {
  if (access.acl === null) throw new Error(`Packdeck is missing saved access rules for ${file}`);
  if (access.winOwner !== undefined) {
    cachedWindowsCreatedOwner ??= settingsAclOps.readWindowsSecurity([target])[0].owner;
    if (!sameWindowsPrincipal(cachedWindowsCreatedOwner, access.winOwner)) {
      throw new Error(`${file} belongs to another owner, so Packdeck cannot replace it while keeping its owner`);
    }
  }
  const saved = path.join(os.tmpdir(), `.packdeck-acl-${randomUUID()}.sddl`);
  try {
    fs.writeFileSync(saved, formatWindowsIcaclsRestore(path.basename(target), access.acl), { flag: "wx", mode: 0o600 });
    execTool("icacls", winTool("icacls.exe"), windowsRestoreAclArgs(path.dirname(target), saved), "preserving custom access rules", file);
  } finally {
    fs.rmSync(saved, { force: true });
  }
  if (readWindowsDaclIcacls(target) !== access.acl) {
    throw new Error(`Packdeck could not verify preserved permissions, owner, or access rules on ${file}`);
  }
}

export const settingsAclOps = {
  timeoutMs: ACL_HELPER_TIMEOUT_MS,
  readAcl: (file: string): string | null =>
    HOST_PLATFORM === "linux" ? readLinuxAcl(file) :
    HOST_PLATFORM === "darwin" ? readDarwinParsed(file).canonical :
    HOST_PLATFORM === "win32" ? readWindowsDaclIcacls(file) : null,
  readWindowsSecurity: readWindowsSecurityMany,
  currentWindowsSid: currentWindowsUserSid,
  resetNewFileAcl(file: string, target: string): void {
    if (HOST_PLATFORM === "win32") resetWindowsNewFileAcl(file, target);
  },
  ensurePrivateStaging(sourceFile: string, target: string, identity: fs.BigIntStats, links?: 1n | 2n): void {
    const now = assertOwnedTemp(target, identity, `Packdeck could not verify private staging file for ${sourceFile}`, { expectZero: true, links });
    if (POSIX && (now.mode & 0o777n) !== 0o600n) throw new Error(`Packdeck could not verify private 0o600 staging permissions for ${sourceFile}`);
    if (HOST_PLATFORM === "darwin") ensureDarwinPrivateStaging(sourceFile, target);
    else if (HOST_PLATFORM === "win32") ensureWindowsPrivateStaging(sourceFile, target);
  },
  applyAcl(file: string, target: string, access: SettingsAccess): void {
    if (HOST_PLATFORM === "linux") applyLinuxAcl(file, target, access);
    else if (HOST_PLATFORM === "darwin") applyDarwinAcl(file, target, access);
    else if (HOST_PLATFORM === "win32") applyWindowsAcl(file, target, access);
    else if (POSIX && access.mode !== undefined) fs.chmodSync(target, access.mode);
  },
};

// Exclusively creates an empty staging or recovery file, locks and verifies private access before any settings bytes
// are written, then writes and flushes the bytes while retaining ownership metadata for safe cleanup on failure.
export function createPrivateOwnedFile(
  sourceFile: string,
  targetPath: string,
  contents: string | Buffer,
  writeVia: "path" | "fd",
  checkFolder?: () => void,
  stage?: { anchor: string; expose: (owned: OwnedFileHandle) => boolean; cleanup: (checkFolder?: () => void) => void; conflictPath?: (error: unknown) => string },
): OwnedFileHandle {
  const parent = path.dirname(targetPath);
  const parentStat = fs.statSync(parent, { bigint: true });
  const parentReal = fs.realpathSync.native(parent);
  const fd = fs.openSync(stage?.anchor ?? targetPath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW ?? 0), 0o600);
  let owned: OwnedFileHandle | undefined;
  let linked = false;
  try {
    try {
      const identity = fs.fstatSync(fd, { bigint: true });
      const handle: OwnedFileHandle = {
        identity, parentStat, parentReal,
        cleanup(overrideCheckFolder) {
          if (stage) stage.cleanup(overrideCheckFolder ?? checkFolder);
          else cleanupOwnedFile(parent, targetPath, parentStat, parentReal, identity, overrideCheckFolder ?? checkFolder, settingsCopyOwners(Number(identity.uid)));
        },
      };
      owned = handle;
      linked = stage?.expose(handle) ?? false;
      if (POSIX) fs.fchmodSync(fd, 0o600);
    } catch (error) {
      try { fs.closeSync(fd); } catch { /* report original error */ }
      throw error;
    }
    fs.closeSync(fd);
    const { identity } = owned;
    const links = linked ? 2n : 1n;
    const writable = stage && !linked ? stage.anchor : targetPath;
    settingsAclOps.ensurePrivateStaging(sourceFile, writable, identity, links);
    assertOwnedTemp(writable, identity, `Packdeck's private staging file for ${sourceFile} changed before writing bytes`, { expectZero: true, links });
    if (stage && linked) assertOwnedTemp(stage.anchor, identity, `Packdeck's private witness for ${sourceFile} changed before writing bytes`, { expectZero: true, links });
    if (writeVia === "path") {
      fs.writeFileSync(writable, contents, { flag: "r+", flush: true });
    } else {
      const writeFd = fs.openSync(writable, fs.constants.O_WRONLY | (fs.constants.O_NOFOLLOW ?? 0));
      try {
        const opened = fs.fstatSync(writeFd, { bigint: true });
        if (!opened.isFile() || opened.nlink !== links || (identity.ino !== 0n && (opened.dev !== identity.dev || opened.ino !== identity.ino || opened.birthtimeNs !== identity.birthtimeNs))) {
          throw new Error(`Packdeck's private recovery file for ${sourceFile} changed before writing bytes`);
        }
        const buf = typeof contents === "string" ? Buffer.from(contents, "utf8") : contents;
        for (let offset = 0; offset < buf.length; ) offset += fs.writeSync(writeFd, buf, offset, buf.length - offset);
        fs.fsyncSync(writeFd);
      } finally { fs.closeSync(writeFd); }
    }
    assertOwnedTemp(writable, identity, `Packdeck's private staging file for ${sourceFile} changed after writing bytes`, { links });
    return owned;
  } catch (error) {
    try { owned?.cleanup(); } catch (cleanupError) {
      if (error instanceof Error) {
        const place = stage?.conflictPath?.(cleanupError) ?? (stage && !linked ? stage.anchor : targetPath);
        const kept = place === targetPath ? `${path.basename(targetPath)} was left beside ${path.basename(sourceFile)}` : `Packdeck kept ${place}`;
        error.message += `; ${kept}: ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`;
      }
    }
    throw error;
  }
}

export function captureSettingsAccess(file: string, stat: fs.Stats | fs.BigIntStats = fs.lstatSync(file)): SettingsAccess {
  if (HOST_PLATFORM === "win32") {
    const { owner, dacl } = settingsAclOps.readWindowsSecurity([file])[0];
    return { acl: dacl, winOwner: owner };
  }
  const acl = settingsAclOps.readAcl(file);
  return POSIX ? { uid: Number(stat.uid), gid: Number(stat.gid), mode: Number(stat.mode) & 0o777, acl } : { acl };
}

function preserveOwner(file: string, target: string, access: SettingsAccess): void {
  if (!POSIX || access.uid === undefined || access.gid === undefined) return;
  const created = fs.lstatSync(target);
  if (access.uid === created.uid && access.gid === created.gid) return;
  const diffUser = access.uid !== created.uid;
  try { fs.chownSync(target, diffUser ? access.uid : -1, access.gid); } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EPERM" || code === "EACCES") {
      throw new Error(`${file} belongs to another ${diffUser ? "user" : "group"}, so Packdeck cannot replace it while keeping its ${diffUser ? "owner" : "group"}`);
    }
    throw error;
  }
  const after = fs.lstatSync(target);
  if (after.uid !== access.uid || after.gid !== access.gid) throw new Error(`Packdeck could not verify preserved owner on ${file}`);
}

export function settingsAccessEqual(left: SettingsAccess, right: SettingsAccess): boolean {
  const ownerEqual = left.winOwner === right.winOwner ||
    (left.winOwner !== undefined && right.winOwner !== undefined && sameWindowsPrincipal(left.winOwner, right.winOwner));
  return left.uid === right.uid && left.gid === right.gid && left.mode === right.mode && left.acl === right.acl && ownerEqual;
}

export function applySettingsAccess(file: string, target: string, access: SettingsAccess): void {
  preserveOwner(file, target, access);
  settingsAclOps.applyAcl(file, target, access);
}

export function verifySettingsAclExternal(file: string, expected: SettingsAccess): void {
  if (settingsAclOps.readAcl(file) !== expected.acl) {
    throw new Error(`${file} changed permissions, owner, or access rules while Packdeck was preparing to write it`);
  }
}

// Durable recovery can run in a fresh process after a crash without a prior ctimeNs baseline, so Windows verifies
// both owner and DACL together in one batched Get-Acl call.
export function verifySettingsAclExternalMany(items: Array<{ file: string; expected: SettingsAccess; errorMessage: string; createError?: () => Error }>): void {
  if (items.length === 0) return;
  if (HOST_PLATFORM === "win32") {
    const results = settingsAclOps.readWindowsSecurity(items.map((item) => item.file));
    for (let i = 0; i < items.length; i++) {
      const { expected, errorMessage, createError } = items[i];
      if (results[i].dacl !== expected.acl || (expected.winOwner !== undefined && !sameWindowsPrincipal(results[i].owner, expected.winOwner))) {
        throw createError ? createError() : new ChangedOutside(errorMessage);
      }
    }
    return;
  }
  for (const { file, expected, errorMessage, createError } of items) {
    if (settingsAclOps.readAcl(file) !== expected.acl) throw createError ? createError() : new ChangedOutside(errorMessage);
  }
}

export function verifySettingsFastStat(
  file: string,
  expected: SettingsAccess,
  expectedStat: fs.BigIntStats | undefined,
  now: fs.BigIntStats | undefined,
  links = 1,
): void {
  assertPlainWritableSettingsTarget(file, now, links);
  if (!now) throw new ChangedOutside(`${file} disappeared while Packdeck was preparing to write it`);
  if (expectedStat && expectedStat.ino !== 0n && (now.dev !== expectedStat.dev || now.ino !== expectedStat.ino)) {
    throw new ChangedOutside(`${file} was replaced while Packdeck was preparing to write it`);
  }
  // NTFS ChangeTime (ctimeNs) updates on any Owner or DACL change, just as POSIX ctime updates on chmod/chown/setfacl.
  if (expectedStat !== undefined && now.ctimeNs !== expectedStat.ctimeNs) {
    throw new ChangedOutside(`${file} changed permissions, owner, or access rules while Packdeck was preparing to write it`);
  }
  if (POSIX && (Number(now.uid) !== expected.uid || Number(now.gid) !== expected.gid || (Number(now.mode) & 0o777) !== expected.mode)) {
    throw new ChangedOutside(`${file} changed permissions, owner, or access rules while Packdeck was preparing to write it`);
  }
}
