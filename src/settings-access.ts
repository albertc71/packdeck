import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const POSIX = process.platform !== "win32";
export const ACL_HELPER_TIMEOUT_MS = 5_000;

export interface SettingsAccess {
  uid?: number;
  gid?: number;
  mode?: number;
  // Canonical extended access rules:
  // - Linux: numeric POSIX ACL text when extended, or null when confirmed plain (minimal 3-entry POSIX mode)
  // - macOS: normalized ls -led ACL text when extended, or null when confirmed plain
  // - Windows: exact full DACL SDDL string from icacls /save (never collapsed to null)
  acl: string | null;
  // Windows file owner string (e.g. DOMAIN\User); undefined on POSIX.
  winOwner?: string;
}

export interface OwnedFileHandle {
  identity: fs.BigIntStats;
  parentStat: fs.BigIntStats;
  parentReal: string;
  cleanup: (checkFolder?: () => void) => void;
}

export function assertPlainWritableSettingsTarget(file: string, stat: fs.Stats | fs.BigIntStats | undefined): void {
  if (!stat) return;
  if (!stat.isFile()) throw new Error(`${file} is not a plain settings file`);
  if (Number(stat.nlink) > 1) throw new Error(`${file} has another hard link, so Packdeck cannot replace it without breaking the link`);
  // rename(2) checks only parent directory write permission on POSIX, so enforce the target file's own write permission first.
  fs.accessSync(file, fs.constants.W_OK);
}

export function samePathName(a: string, b: string): boolean {
  return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

export function sameParentDirectory(parent: string, before: fs.BigIntStats | undefined, parentRealBefore: string | undefined): boolean {
  const now = fs.lstatSync(parent, { bigint: true, throwIfNoEntry: false });
  if (!before || !now?.isDirectory()) return false;
  if (before.ino !== 0n) return now.dev === before.dev && now.ino === before.ino;
  if (!parentRealBefore) return false;
  return samePathName(fs.realpathSync.native(parent), parentRealBefore);
}

export function cleanupOwnedFile(
  parent: string,
  targetPath: string,
  dirBefore: fs.BigIntStats | undefined,
  parentRealBefore: string | undefined,
  identity: fs.BigIntStats | undefined,
  checkFolder?: () => void,
): void {
  // Verify parent folder identity and owned inode before unlinking so a moved folder or external collision never removes an unowned path.
  checkFolder?.();
  if (!sameParentDirectory(parent, dirBefore, parentRealBefore)) {
    throw new Error("parent folder changed");
  }
  const now = fs.lstatSync(targetPath, { bigint: true, throwIfNoEntry: false });
  if (!now) return;
  if (!identity) {
    throw new Error("temporary file ownership could not be verified");
  }
  if (identity.ino !== 0n && (now.dev !== identity.dev || now.ino !== identity.ino)) {
    throw new Error("temporary file was replaced");
  }
  if (!now.isFile() || now.nlink !== 1n) {
    throw new Error("temporary path is no longer an owned plain file");
  }
  if (POSIX && process.getuid && Number(now.uid) !== process.getuid()) {
    throw new Error("temporary file is no longer owned by this user");
  }
  fs.rmSync(targetPath, { force: true });
}

export function parseLinuxPosixAcl(stdout: string): { canonical: string; extended: boolean } | null {
  const entries: string[] = [];
  let hasUser = false;
  let hasGroup = false;
  let hasOther = false;
  let extended = false;
  for (const raw of stdout.split(/\r?\n/)) {
    const line = raw.replace(/\s+#.*$/, "").trim();
    if (!line || line.startsWith("#")) continue;
    if (line.startsWith("user::")) hasUser = true;
    else if (line.startsWith("group::")) hasGroup = true;
    else if (line.startsWith("other::")) hasOther = true;
    else if (line.startsWith("mask::") || /^(?:user|group):[^:]+:/.test(line)) extended = true;
    entries.push(line);
  }
  if (!hasUser || !hasGroup || !hasOther) return null;
  return { canonical: entries.join("\n"), extended };
}

// GNU coreutils ls prints 10 mode chars for a plain file, '.' for SELinux context with no ACL, and '+' when any ACL exists.
export function parseLinuxLsMarker(stdout: string): "plain" | "extended" | "unknown" {
  const line = stdout.split(/\r?\n/).map((entry) => entry.trim()).find(Boolean) ?? "";
  const token = line.split(/\s+/)[0] ?? "";
  if (/^-[rwxstST-]{9}\.?$/.test(token)) return "plain";
  if (/^-[rwxstST-]{9}\+$/.test(token)) return "extended";
  return "unknown";
}

export function parseDarwinLsAcl(
  stdout: string,
): { canonical: string | null; explicitRules: string[]; hasAllowRule: boolean; extended: boolean } | null {
  const lines = stdout.split(/\r?\n/).filter((line) => line.length > 0);
  if (lines.length === 0) return null;
  const modeToken = lines[0].trim().split(/\s+/)[0] ?? "";
  if (!modeToken.startsWith("-")) return null;
  const hasPlus = modeToken.endsWith("+");
  const rules: string[] = [];
  for (const line of lines.slice(1)) {
    const match = /^\s*\d+:\s+(.+)$/.exec(line);
    if (match) rules.push(match[1].trim());
  }
  if (!hasPlus && rules.length === 0) {
    return { canonical: null, explicitRules: [], hasAllowRule: false, extended: false };
  }
  const explicitRules = rules.filter((rule) => !/\binherited\b/.test(rule));
  const hasAllowRule = rules.some((rule) => /\ballow\b/.test(rule));
  return { canonical: rules.join("\n"), explicitRules, hasAllowRule, extended: true };
}

export function parseWindowsIcaclsSddl(content: string): { sddl: string; nontrivial: boolean } | null {
  const lines = content.replace(/^\uFEFF/, "").split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  if (lines.length < 2) return null;
  const sddl = lines[1];
  if (!sddl.startsWith("D:")) return null;
  const protectedDacl = /^D:[^(\r\n]*P/.test(sddl);
  let hasExplicitAce = false;
  for (const match of sddl.matchAll(/\(([^)]*)\)/g)) {
    const fields = match[1].split(";");
    const flags = fields[1] ?? "";
    if (!flags.includes("ID")) {
      hasExplicitAce = true;
      break;
    }
  }
  return { sddl, nontrivial: protectedDacl || hasExplicitAce };
}

export function isWindowsOwnerOnlyProtectedSddl(sddl: string, ownerSid: string): boolean {
  if (!/^D:[^(\r\n]*P/.test(sddl)) return false;
  const aces = [...sddl.matchAll(/\(([^)]*)\)/g)];
  if (aces.length === 0) return false;
  for (const match of aces) {
    const fields = match[1].split(";");
    if (fields.length < 6) return false;
    const type = fields[0];
    const sid = fields[5];
    if (type !== "A" || sid.toUpperCase() !== ownerSid.toUpperCase()) return false;
  }
  return true;
}

export function parseWindowsDirOwner(stdout: string, basename: string): string | null {
  const target = basename.toLowerCase();
  for (const raw of stdout.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || !line.toLowerCase().endsWith(target)) continue;
    const beforeName = line.slice(0, line.length - basename.length).trimEnd();
    const match = /\s(\S+\\\S+|\.\.\.|BUILTIN\\\S+|NT AUTHORITY\\\S+)$/i.exec(beforeName);
    if (match) return match[1].trim();
  }
  return null;
}

export function formatWindowsIcaclsRestore(basename: string, sddl: string): Buffer {
  return Buffer.from(`\uFEFF${basename}\r\n${sddl}\r\n`, "utf16le");
}

let cachedPathKey = "";
const resolvedTools = new Map<string, string | null>();
let cachedWindowsSid: string | null | undefined;

function resetToolCacheIfPathChanged(): void {
  const key = process.env.PATH ?? "";
  if (key !== cachedPathKey) {
    cachedPathKey = key;
    resolvedTools.clear();
  }
}

function runTool(toolKey: string, candidates: string[], args: string[], input?: string) {
  resetToolCacheIfPathChanged();
  const timeout = settingsAclOps.timeoutMs;
  const cached = resolvedTools.get(toolKey);
  if (cached === null) {
    const missing = Object.assign(new Error(`spawnSync ${toolKey} ENOENT`), { code: "ENOENT" });
    return { status: null, signal: null, stdout: "", stderr: "", error: missing };
  }
  const list = cached ? [cached] : candidates;
  let last: ReturnType<typeof spawnSync> | undefined;
  for (const command of list) {
    const result = spawnSync(command, args, { encoding: "utf8", timeout, ...(input !== undefined ? { input } : {}) });
    if ((result.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
      last = result;
      continue;
    }
    resolvedTools.set(toolKey, command);
    return result;
  }
  resolvedTools.set(toolKey, null);
  return last!;
}

function isTimeoutResult(result: { error?: Error; signal?: NodeJS.Signals | null }): boolean {
  return (result.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT" || result.signal === "SIGTERM";
}

function isUnsupportedAclOutput(stderr: string): boolean {
  return /operation not supported|not supported|enotsup|eopnotsupp/i.test(stderr);
}

function readLinuxLsFallback(file: string): string | null {
  const ls = runTool("ls", ["ls", "/usr/bin/ls", "/bin/ls"], ["-ld", "--", file]);
  if (isTimeoutResult(ls)) throw new Error(`Packdeck timed out checking access rules for ${file}`);
  if (ls.error || ls.status !== 0) {
    throw new Error(`Packdeck could not check custom access rules on ${file}`);
  }
  const marker = parseLinuxLsMarker(String(ls.stdout ?? ""));
  if (marker === "plain") return null;
  if (marker === "extended") {
    throw new Error(`${file} has custom access rules, and Packdeck needs getfacl and setfacl to preserve them`);
  }
  throw new Error(`Packdeck could not verify whether ${file} has custom access rules`);
}

function readLinuxAcl(file: string): string | null {
  const result = runTool("getfacl", ["getfacl", "/usr/bin/getfacl", "/bin/getfacl"], ["-P", "--absolute-names", "--numeric", "--omit-header", "--", file]);
  if (isTimeoutResult(result)) throw new Error(`Packdeck timed out reading access rules for ${file}`);
  const stderr = String(result.stderr ?? "").trim();
  if ((result.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT" || (result.status !== 0 && isUnsupportedAclOutput(stderr))) {
    return readLinuxLsFallback(file);
  }
  if (result.error || result.status !== 0) {
    const detail = stderr || (result.error ? result.error.message : `exit ${result.status}`);
    throw new Error(`Packdeck could not read access rules for ${file}: ${detail}`);
  }
  const parsed = parseLinuxPosixAcl(String(result.stdout ?? ""));
  if (!parsed) throw new Error(`Packdeck could not read access rules for ${file}`);
  return parsed.extended ? parsed.canonical : null;
}

function applyLinuxAcl(file: string, target: string, access: SettingsAccess): void {
  if (access.acl === null) {
    // Check once whether the parent directory's default ACL leaked onto target before applying plain POSIX mode bits.
    const currentAcl = settingsAclOps.readAcl(target);
    if (currentAcl !== null) {
      const clear = runTool("setfacl", ["setfacl", "/usr/bin/setfacl", "/bin/setfacl"], ["-P", "-b", "--", target]);
      if (isTimeoutResult(clear)) throw new Error(`Packdeck timed out clearing inherited access rules on replacement for ${file}`);
      if ((clear.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
        throw new Error(`Packdeck could not clear inherited access rules on replacement for ${file}; install setfacl or remove the directory default ACL`);
      }
      if (clear.error || clear.status !== 0) {
        const detail = String(clear.stderr ?? "").trim() || (clear.error ? clear.error.message : `exit ${clear.status}`);
        throw new Error(`Packdeck could not clear inherited access rules on replacement for ${file}: ${detail}`);
      }
      if (settingsAclOps.readAcl(target) !== null) {
        throw new Error(`Packdeck could not verify cleared access rules on replacement for ${file}`);
      }
    }
    if (access.mode !== undefined) {
      fs.chmodSync(target, access.mode);
      if ((fs.lstatSync(target).mode & 0o777) !== access.mode) {
        throw new Error(`Packdeck could not verify preserved permissions on ${file}`);
      }
    }
    return;
  }
  // Apply the complete POSIX ACL directly onto the 0o600 temp file so group bits never widen before the ACL mask applies.
  const apply = runTool("setfacl", ["setfacl", "/usr/bin/setfacl", "/bin/setfacl"], ["-P", "--set-file=-", "--", target], `${access.acl}\n`);
  if (isTimeoutResult(apply)) throw new Error(`Packdeck timed out preserving custom access rules on ${file}`);
  if ((apply.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
    throw new Error(`${file} has custom access rules, and Packdeck needs setfacl to preserve them`);
  }
  if (apply.error || apply.status !== 0) {
    const detail = String(apply.stderr ?? "").trim() || (apply.error ? apply.error.message : `exit ${apply.status}`);
    throw new Error(`Packdeck could not preserve custom access rules on ${file}: ${detail}`);
  }
  const afterAcl = settingsAclOps.readAcl(target);
  const afterMode = fs.lstatSync(target).mode & 0o777;
  if (afterAcl !== access.acl || (access.mode !== undefined && afterMode !== access.mode)) {
    throw new Error(`Packdeck could not verify preserved permissions, owner, or access rules on ${file}`);
  }
}

function readDarwinAcl(file: string): string | null {
  const result = runTool("ls", ["ls", "/bin/ls", "/usr/bin/ls"], ["-led", "--", file]);
  if (isTimeoutResult(result)) throw new Error(`Packdeck timed out reading access rules for ${file}`);
  if (result.error || result.status !== 0) {
    const detail = String(result.stderr ?? "").trim() || (result.error ? result.error.message : `exit ${result.status}`);
    throw new Error(`Packdeck could not read access rules for ${file}: ${detail}`);
  }
  const parsed = parseDarwinLsAcl(String(result.stdout ?? ""));
  if (!parsed) throw new Error(`Packdeck could not read access rules for ${file}`);
  return parsed.extended ? parsed.canonical : null;
}

function ensureDarwinPrivateStaging(sourceFile: string, target: string): void {
  const first = runTool("ls", ["ls", "/bin/ls", "/usr/bin/ls"], ["-led", "--", target]);
  if (isTimeoutResult(first)) throw new Error(`Packdeck timed out verifying private staging access for ${sourceFile}`);
  if (first.error || first.status !== 0) {
    throw new Error(`Packdeck could not verify private staging access for ${sourceFile}`);
  }
  let parsed = parseDarwinLsAcl(String(first.stdout ?? ""));
  if (!parsed) throw new Error(`Packdeck could not verify private staging access for ${sourceFile}`);
  if (parsed.extended) {
    const clear = runTool("chmod", ["chmod", "/bin/chmod", "/usr/bin/chmod"], ["-N", "--", target]);
    if (isTimeoutResult(clear)) throw new Error(`Packdeck timed out clearing staging access rules for ${sourceFile}`);
    const recheck = runTool("ls", ["ls", "/bin/ls", "/usr/bin/ls"], ["-led", "--", target]);
    if (isTimeoutResult(recheck) || recheck.error || recheck.status !== 0) {
      throw new Error(`Packdeck could not verify private staging access for ${sourceFile}`);
    }
    parsed = parseDarwinLsAcl(String(recheck.stdout ?? ""));
    if (!parsed || parsed.hasAllowRule) {
      throw new Error(`Packdeck could not ensure private staging access for ${sourceFile} because inherited allow rules apply to the folder`);
    }
  }
}

function applyDarwinAcl(file: string, target: string, access: SettingsAccess): void {
  const currentAcl = settingsAclOps.readAcl(target);
  if (currentAcl !== null) {
    const clear = runTool("chmod", ["chmod", "/bin/chmod", "/usr/bin/chmod"], ["-N", "--", target]);
    if (isTimeoutResult(clear) || clear.error || clear.status !== 0) {
      throw new Error(`Packdeck could not reset access rules on replacement for ${file}`);
    }
  }
  if (access.acl !== null) {
    const explicitRules = access.acl.split("\n").filter((rule) => rule.length > 0 && !/\binherited\b/.test(rule));
    if (explicitRules.length > 0) {
      const apply = runTool("chmod", ["chmod", "/bin/chmod", "/usr/bin/chmod"], ["-E", "--", target], `${explicitRules.join("\n")}\n`);
      if (isTimeoutResult(apply)) throw new Error(`Packdeck timed out preserving custom access rules on ${file}`);
      if (apply.error || apply.status !== 0) {
        const detail = String(apply.stderr ?? "").trim() || (apply.error ? apply.error.message : `exit ${apply.status}`);
        throw new Error(`Packdeck could not preserve custom access rules on ${file}: ${detail}`);
      }
    }
  }
  if (access.mode !== undefined) fs.chmodSync(target, access.mode);
  const afterAcl = settingsAclOps.readAcl(target);
  const afterMode = fs.lstatSync(target).mode & 0o777;
  if (afterAcl !== access.acl || (access.mode !== undefined && afterMode !== access.mode)) {
    throw new Error(`Packdeck could not verify preserved permissions, owner, or access rules on ${file}`);
  }
}

function icaclsCandidates(): string[] {
  const systemRoot = process.env.SystemRoot;
  return systemRoot ? [path.join(systemRoot, "System32", "icacls.exe"), "icacls.exe", "icacls"] : ["icacls.exe", "icacls"];
}

function whoamiCandidates(): string[] {
  const systemRoot = process.env.SystemRoot;
  return systemRoot ? [path.join(systemRoot, "System32", "whoami.exe"), "whoami.exe", "whoami"] : ["whoami.exe", "whoami"];
}

function cmdCandidates(): string[] {
  const systemRoot = process.env.SystemRoot;
  return systemRoot ? [path.join(systemRoot, "System32", "cmd.exe"), "cmd.exe", "cmd"] : ["cmd.exe", "cmd"];
}

function currentWindowsUserSid(): string {
  if (cachedWindowsSid) return cachedWindowsSid;
  const res = runTool("whoami", whoamiCandidates(), ["/user", "/fo", "csv", "/nh"]);
  if (isTimeoutResult(res) || res.error || res.status !== 0) {
    throw new Error("Packdeck could not determine the current Windows user SID for private staging");
  }
  const match = /"(S-1-[0-9-]+)"/i.exec(String(res.stdout ?? ""));
  if (!match) throw new Error("Packdeck could not parse the current Windows user SID for private staging");
  cachedWindowsSid = match[1];
  return cachedWindowsSid;
}

function readWindowsAcl(file: string): string {
  const saved = path.join(os.tmpdir(), `.packdeck-acl-${randomUUID()}.sddl`);
  try {
    const result = runTool("icacls", icaclsCandidates(), [file, "/save", saved]);
    if (isTimeoutResult(result)) throw new Error(`Packdeck timed out reading access rules for ${file}`);
    if (result.error || result.status !== 0) {
      const detail = String(result.stderr ?? result.stdout ?? "").trim() || (result.error ? result.error.message : `exit ${result.status}`);
      throw new Error(`Packdeck could not read access rules for ${file}: ${detail}`);
    }
    const content = fs.readFileSync(saved, "utf16le");
    const parsed = parseWindowsIcaclsSddl(content);
    if (!parsed) throw new Error(`Packdeck could not read access rules for ${file}`);
    // Return the exact full SDDL (never collapsing inherited-only DACLs to null) so different inherited grants are never treated as equal.
    return parsed.sddl;
  } finally {
    fs.rmSync(saved, { force: true });
  }
}

function readWindowsOwner(file: string): string {
  const result = runTool("cmd", cmdCandidates(), ["/d", "/c", "dir", "/q", "/-c", file]);
  if (isTimeoutResult(result)) throw new Error(`Packdeck timed out reading owner for ${file}`);
  if (result.error || result.status !== 0) {
    throw new Error(`Packdeck could not read owner for ${file}`);
  }
  const owner = parseWindowsDirOwner(String(result.stdout ?? ""), path.basename(file));
  if (!owner) throw new Error(`Packdeck could not read owner for ${file}`);
  return owner;
}

function ensureWindowsPrivateStaging(sourceFile: string, target: string): void {
  const sid = settingsAclOps.currentWindowsSid();
  const lock = runTool("icacls", icaclsCandidates(), [target, "/inheritance:r", "/grant:r", `*${sid}:(F)`]);
  if (isTimeoutResult(lock)) throw new Error(`Packdeck timed out locking private staging access for ${sourceFile}`);
  if (lock.error || lock.status !== 0) {
    throw new Error(`Packdeck could not lock private staging access for ${sourceFile}`);
  }
  const sddl = settingsAclOps.readAcl(target);
  if (!sddl || !isWindowsOwnerOnlyProtectedSddl(sddl, sid)) {
    throw new Error(`Packdeck could not verify private staging access for ${sourceFile}`);
  }
}

function applyWindowsAcl(file: string, target: string, access: SettingsAccess): void {
  if (access.winOwner !== undefined) {
    const targetOwner = settingsAclOps.readWindowsOwner(target);
    if (targetOwner.toLowerCase() !== access.winOwner.toLowerCase()) {
      throw new Error(`${file} belongs to another owner, so Packdeck cannot replace it while keeping its owner`);
    }
  }
  if (access.acl === null) {
    throw new Error(`Packdeck is missing saved access rules for ${file}`);
  }
  const saved = path.join(os.tmpdir(), `.packdeck-acl-${randomUUID()}.sddl`);
  try {
    fs.writeFileSync(saved, formatWindowsIcaclsRestore(path.basename(target), access.acl), { flag: "wx", mode: 0o600 });
    const result = runTool("icacls", icaclsCandidates(), [path.dirname(target), "/restore", saved]);
    if (isTimeoutResult(result)) throw new Error(`Packdeck timed out preserving custom access rules on ${file}`);
    if (result.error || result.status !== 0) {
      const detail = String(result.stderr ?? result.stdout ?? "").trim() || (result.error ? result.error.message : `exit ${result.status}`);
      throw new Error(`Packdeck could not preserve custom access rules on ${file}: ${detail}`);
    }
  } finally {
    fs.rmSync(saved, { force: true });
  }
  const afterSddl = settingsAclOps.readAcl(target);
  const afterOwner = access.winOwner !== undefined ? settingsAclOps.readWindowsOwner(target) : undefined;
  if (afterSddl !== access.acl || (access.winOwner !== undefined && afterOwner?.toLowerCase() !== access.winOwner.toLowerCase())) {
    throw new Error(`Packdeck could not verify preserved permissions, owner, or access rules on ${file}`);
  }
}

export const settingsAclOps = {
  timeoutMs: ACL_HELPER_TIMEOUT_MS,
  readAcl(file: string): string | null {
    if (process.platform === "linux") return readLinuxAcl(file);
    if (process.platform === "darwin") return readDarwinAcl(file);
    if (process.platform === "win32") return readWindowsAcl(file);
    return null;
  },
  readWindowsOwner(file: string): string {
    return readWindowsOwner(file);
  },
  currentWindowsSid(): string {
    return currentWindowsUserSid();
  },
  ensurePrivateStaging(sourceFile: string, target: string, identity: fs.BigIntStats): void {
    const now = fs.lstatSync(target, { bigint: true, throwIfNoEntry: false });
    if (!now || !now.isFile() || now.nlink !== 1n || now.size !== 0n || (identity.ino !== 0n && (now.dev !== identity.dev || now.ino !== identity.ino))) {
      throw new Error(`Packdeck could not verify private staging file for ${sourceFile}`);
    }
    if (process.platform === "linux") {
      // Mode 0o600 on Linux sets mask::--- and other::---, blocking all other principals even under a parent default ACL.
      if ((now.mode & 0o777n) !== 0o600n) {
        throw new Error(`Packdeck could not verify private 0o600 staging permissions for ${sourceFile}`);
      }
      return;
    }
    if (process.platform === "darwin") {
      if ((now.mode & 0o777n) !== 0o600n) {
        throw new Error(`Packdeck could not verify private 0o600 staging permissions for ${sourceFile}`);
      }
      ensureDarwinPrivateStaging(sourceFile, target);
      return;
    }
    if (process.platform === "win32") {
      ensureWindowsPrivateStaging(sourceFile, target);
    }
  },
  applyAcl(file: string, target: string, access: SettingsAccess): void {
    if (process.platform === "linux") {
      applyLinuxAcl(file, target, access);
      return;
    }
    if (process.platform === "darwin") {
      applyDarwinAcl(file, target, access);
      return;
    }
    if (process.platform === "win32") {
      applyWindowsAcl(file, target, access);
      return;
    }
    if (POSIX && access.mode !== undefined) fs.chmodSync(target, access.mode);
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
): OwnedFileHandle {
  const parent = path.dirname(targetPath);
  const parentStat = fs.lstatSync(parent, { bigint: true });
  const parentReal = fs.realpathSync.native(parent);
  const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW ?? 0);
  const fd = fs.openSync(targetPath, flags, 0o600);
  let identity: fs.BigIntStats;
  try {
    identity = fs.fstatSync(fd, { bigint: true });
    if (POSIX) fs.fchmodSync(fd, 0o600);
  } catch (error) {
    try { fs.closeSync(fd); } catch { /* report original error */ }
    throw error;
  }
  fs.closeSync(fd);

  const cleanup = (overrideCheckFolder?: () => void) => {
    cleanupOwnedFile(parent, targetPath, parentStat, parentReal, identity, overrideCheckFolder ?? checkFolder);
  };

  try {
    settingsAclOps.ensurePrivateStaging(sourceFile, targetPath, identity);
    const beforeWrite = fs.lstatSync(targetPath, { bigint: true, throwIfNoEntry: false });
    if (!beforeWrite || !beforeWrite.isFile() || beforeWrite.nlink !== 1n || beforeWrite.size !== 0n || (identity.ino !== 0n && (beforeWrite.dev !== identity.dev || beforeWrite.ino !== identity.ino))) {
      throw new Error(`Packdeck's private staging file for ${sourceFile} changed before writing bytes`);
    }
    if (writeVia === "path") {
      fs.writeFileSync(targetPath, contents, { flag: "r+", flush: true });
    } else {
      const writeFd = fs.openSync(targetPath, fs.constants.O_WRONLY | (fs.constants.O_NOFOLLOW ?? 0));
      try {
        const opened = fs.fstatSync(writeFd, { bigint: true });
        if (!opened.isFile() || opened.nlink !== 1n || (identity.ino !== 0n && (opened.dev !== identity.dev || opened.ino !== identity.ino))) {
          throw new Error(`Packdeck's private recovery file for ${sourceFile} changed before writing bytes`);
        }
        const buf = typeof contents === "string" ? Buffer.from(contents, "utf8") : contents;
        let offset = 0;
        while (offset < buf.length) {
          offset += fs.writeSync(writeFd, buf, offset, buf.length - offset);
        }
        fs.fsyncSync(writeFd);
      } finally {
        fs.closeSync(writeFd);
      }
    }
    const afterWrite = fs.lstatSync(targetPath, { bigint: true, throwIfNoEntry: false });
    if (!afterWrite || !afterWrite.isFile() || afterWrite.nlink !== 1n || (identity.ino !== 0n && (afterWrite.dev !== identity.dev || afterWrite.ino !== identity.ino))) {
      throw new Error(`Packdeck's private staging file for ${sourceFile} changed after writing bytes`);
    }
    return { identity, parentStat, parentReal, cleanup };
  } catch (error) {
    try {
      cleanup();
    } catch (cleanupError) {
      if (error instanceof Error) {
        error.message += `; ${path.basename(targetPath)} was left beside ${path.basename(sourceFile)}: ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`;
      }
    }
    throw error;
  }
}

export function captureSettingsAccess(file: string, stat: fs.Stats | fs.BigIntStats = fs.lstatSync(file)): SettingsAccess {
  const acl = settingsAclOps.readAcl(file);
  if (!POSIX) {
    const winOwner = process.platform === "win32" ? settingsAclOps.readWindowsOwner(file) : undefined;
    return { acl, ...(winOwner !== undefined ? { winOwner } : {}) };
  }
  return { uid: Number(stat.uid), gid: Number(stat.gid), mode: Number(stat.mode) & 0o777, acl };
}

function preserveOwner(file: string, target: string, access: SettingsAccess): void {
  if (!POSIX || access.uid === undefined || access.gid === undefined) return;
  const created = fs.lstatSync(target);
  if (access.uid === created.uid && access.gid === created.gid) return;
  if (access.uid !== created.uid) {
    try {
      fs.chownSync(target, access.uid, access.gid);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "EPERM" || code === "EACCES") {
        throw new Error(`${file} belongs to another user, so Packdeck cannot replace it while keeping its owner`);
      }
      throw error;
    }
  } else {
    try {
      fs.chownSync(target, -1, access.gid);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "EPERM" || code === "EACCES") {
        throw new Error(`${file} belongs to another group, so Packdeck cannot replace it while keeping its group`);
      }
      throw error;
    }
  }
  const after = fs.lstatSync(target);
  if (after.uid !== access.uid || after.gid !== access.gid) {
    throw new Error(`Packdeck could not verify preserved owner on ${file}`);
  }
}

export function settingsAccessEqual(left: SettingsAccess, right: SettingsAccess): boolean {
  const ownerEqual =
    left.winOwner === undefined && right.winOwner === undefined
      ? true
      : left.winOwner !== undefined && right.winOwner !== undefined && left.winOwner.toLowerCase() === right.winOwner.toLowerCase();
  return left.uid === right.uid && left.gid === right.gid && left.mode === right.mode && left.acl === right.acl && ownerEqual;
}

export function settingsAccessMatches(file: string, expected: SettingsAccess, stat = fs.lstatSync(file, { throwIfNoEntry: false })): boolean {
  if (!stat || !stat.isFile()) return false;
  const actual = captureSettingsAccess(file, stat);
  return settingsAccessEqual(actual, expected);
}

export function applySettingsAccess(file: string, target: string, access: SettingsAccess): void {
  preserveOwner(file, target, access);
  settingsAclOps.applyAcl(file, target, access);
}

export function verifySettingsAclExternal(file: string, expected: SettingsAccess): void {
  const acl = settingsAclOps.readAcl(file);
  if (acl !== expected.acl) {
    throw new Error(`${file} changed permissions, owner, or access rules while Packdeck was preparing to write it`);
  }
  if (process.platform === "win32" && expected.winOwner !== undefined) {
    const owner = settingsAclOps.readWindowsOwner(file);
    if (owner.toLowerCase() !== expected.winOwner.toLowerCase()) {
      throw new Error(`${file} changed permissions, owner, or access rules while Packdeck was preparing to write it`);
    }
  }
}

export function verifySettingsFastStat(
  file: string,
  expected: SettingsAccess,
  expectedStat: fs.BigIntStats | undefined,
  now: fs.BigIntStats | undefined,
): void {
  assertPlainWritableSettingsTarget(file, now);
  if (!now) throw new Error(`${file} disappeared while Packdeck was preparing to write it`);
  if (expectedStat && expectedStat.ino !== 0n && (now.dev !== expectedStat.dev || now.ino !== expectedStat.ino)) {
    throw new Error(`${file} was replaced while Packdeck was preparing to write it`);
  }
  if (POSIX) {
    if (Number(now.uid) !== expected.uid || Number(now.gid) !== expected.gid || (Number(now.mode) & 0o777) !== expected.mode) {
      throw new Error(`${file} changed permissions, owner, or access rules while Packdeck was preparing to write it`);
    }
    if (expectedStat && now.ctimeNs !== expectedStat.ctimeNs) {
      throw new Error(`${file} changed permissions, owner, or access rules while Packdeck was preparing to write it`);
    }
  }
}
