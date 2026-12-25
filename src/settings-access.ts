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
  // Linux: numeric POSIX ACL text when extended, or null when confirmed plain.
  // macOS: normalized ls -led ACL text when extended, or null when confirmed plain.
  // Windows: exact full DACL SDDL from icacls /save (never collapsed to null).
  acl: string | null;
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

export function sameParentDirectory(parent: string, before: fs.BigIntStats | undefined, parentRealBefore: string | undefined): boolean {
  const now = fs.statSync(parent, { bigint: true, throwIfNoEntry: false });
  if (!before || !now?.isDirectory() || !parentRealBefore) return false;
  let real: string;
  try {
    real = fs.realpathSync.native(parent);
  } catch {
    return false;
  }
  const sameReal = process.platform === "win32" ? real.toLowerCase() === parentRealBefore.toLowerCase() : real === parentRealBefore;
  if (!sameReal) return false;
  return before.ino === 0n || (now.dev === before.dev && now.ino === before.ino);
}

export function assertOwnedTemp(
  targetPath: string,
  expected: fs.BigIntStats,
  message: string,
  options: { expectZero?: boolean; checkMetadata?: boolean } = {},
): fs.BigIntStats {
  const now = fs.lstatSync(targetPath, { bigint: true, throwIfNoEntry: false });
  const sameInode = !now || expected.ino === 0n || (now.dev === expected.dev && now.ino === expected.ino);
  const metaOk = !options.checkMetadata || (
    now !== undefined &&
    now.size === expected.size &&
    (!POSIX || (now.uid === expected.uid && now.gid === expected.gid && (now.mode & 0o777n) === (expected.mode & 0o777n) && now.ctimeNs === expected.ctimeNs))
  );
  if (!now || !now.isFile() || now.nlink !== 1n || !sameInode || (options.expectZero && now.size !== 0n) || !metaOk) {
    throw new Error(message);
  }
  return now;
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
  if (!sameParentDirectory(parent, dirBefore, parentRealBefore)) throw new Error("parent folder changed");
  const now = fs.lstatSync(targetPath, { bigint: true, throwIfNoEntry: false });
  if (!now) return;
  if (!identity) throw new Error("temporary file ownership could not be verified");
  if (identity.ino !== 0n && (now.dev !== identity.dev || now.ino !== identity.ino)) throw new Error("temporary file was replaced");
  if (!now.isFile() || now.nlink !== 1n) throw new Error("temporary path is no longer an owned plain file");
  if (POSIX && process.getuid && Number(now.uid) !== process.getuid()) throw new Error("temporary file is no longer owned by this user");
  fs.rmSync(targetPath, { force: true });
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

export function parseDarwinLsAcl(stdout: string): { canonical: string | null; explicitRules: string[]; hasAllowRule: boolean; extended: boolean } | null {
  const lines = stdout.split(/\r?\n/).filter((line) => line.length > 0);
  const modeToken = lines[0]?.trim().split(/\s+/)[0] ?? "";
  if (!/^-[rwxstST-]{9}[+@]?$/.test(modeToken)) return null;
  const rules = lines.slice(1).flatMap((line) => {
    const match = /^\s*\d+:\s+(.+)$/.exec(line);
    return match ? [match[1].trim()] : [];
  });
  if (!modeToken.endsWith("+") && rules.length === 0) {
    return { canonical: null, explicitRules: [], hasAllowRule: false, extended: false };
  }
  return {
    canonical: rules.join("\n"),
    explicitRules: rules.filter((rule) => !/\binherited\b/.test(rule)),
    hasAllowRule: rules.some((rule) => /\ballow\b/.test(rule)),
    extended: true,
  };
}

export function parseWindowsIcaclsSddl(content: string): { sddl: string; nontrivial: boolean } | null {
  const lines = content.replace(/^\uFEFF/, "").split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const sddl = lines[1];
  if (!sddl?.startsWith("D:")) return null;
  const protectedDacl = /^D:[^(\r\n]*P/.test(sddl);
  const hasExplicitAce = [...sddl.matchAll(/\(([^)]*)\)/g)].some((match) => !(match[1].split(";")[1] ?? "").includes("ID"));
  return { sddl, nontrivial: protectedDacl || hasExplicitAce };
}

export function isWindowsOwnerOnlyProtectedSddl(sddl: string, ownerSid: string): boolean {
  if (!/^D:[^(\r\n]*P/.test(sddl)) return false;
  const aces = [...sddl.matchAll(/\(([^)]*)\)/g)];
  return aces.length > 0 && aces.every((match) => {
    const fields = match[1].split(";");
    return fields.length >= 6 && fields[0] === "A" && fields[5].toUpperCase() === ownerSid.toUpperCase();
  });
}

export function parseWindowsDirOwner(stdout: string, basename: string): string | null {
  const target = basename.toLowerCase();
  for (const raw of stdout.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || !line.toLowerCase().endsWith(target)) continue;
    const beforeName = line.slice(0, line.length - basename.length).trimEnd();
    const match = /^\S+\s+\S+(?:\s+[AP]M)?\s+\d+\s+(.+)$/i.exec(beforeName);
    const owner = match?.[1].trim();
    // Reject truncated "..." owners so distinct truncated owners never compare equal.
    if (owner && owner.includes("\\") && !owner.startsWith("...") && !owner.endsWith("...")) return owner;
  }
  return null;
}

export function formatWindowsIcaclsRestore(basename: string, sddl: string): Buffer {
  return Buffer.from(`\uFEFF${basename}\r\n${sddl}\r\n`, "utf16le");
}

let cachedPathKey = "";
const resolvedTools = new Map<string, string | null>();
let cachedWindowsSid: string | undefined;

function winTool(exe: string): string[] {
  const base = exe.replace(/\.exe$/i, "");
  return process.env.SystemRoot ? [path.join(process.env.SystemRoot, "System32", exe), exe, base] : [exe, base];
}

function runTool(toolKey: string, candidates: string[], args: string[], input?: string) {
  const key = process.env.PATH ?? "";
  if (key !== cachedPathKey) {
    cachedPathKey = key;
    resolvedTools.clear();
  }
  const cached = resolvedTools.get(toolKey);
  if (cached === null) {
    return { status: null, signal: null, stdout: "", stderr: "", error: Object.assign(new Error(`spawnSync ${toolKey} ENOENT`), { code: "ENOENT" }) };
  }
  let last: ReturnType<typeof spawnSync> | undefined;
  for (const command of cached ? [cached] : candidates) {
    const result = spawnSync(command, args, { encoding: "utf8", timeout: settingsAclOps.timeoutMs, ...(input !== undefined ? { input } : {}) });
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

const isTimeout = (res: { error?: Error; signal?: NodeJS.Signals | null }) =>
  (res.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT" || res.signal === "SIGTERM";

function execTool(toolKey: string, candidates: string[], args: string[], action: string, file: string, input?: string): string {
  const res = runTool(toolKey, candidates, args, input);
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
    const stdout = execTool("ls", ["ls", "/usr/bin/ls", "/bin/ls"], ["-ld", "--", file], "checking access rules", file);
    const marker = parseLinuxLsMarker(stdout);
    if (marker === "plain") return null;
    if (marker === "extended") throw new Error(`${file} has custom access rules, and Packdeck needs getfacl and setfacl to preserve them`);
    throw new Error(`Packdeck could not verify whether ${file} has custom access rules`);
  }
  if (res.error || res.status !== 0) {
    const detail = stderr || (res.error ? res.error.message : `exit ${res.status}`);
    throw new Error(`Packdeck could not read access rules for ${file}: ${detail}`);
  }
  const parsed = parseLinuxPosixAcl(String(res.stdout ?? ""));
  if (!parsed) throw new Error(`Packdeck could not read access rules for ${file}`);
  return parsed.extended ? parsed.canonical : null;
}

function applyLinuxAcl(file: string, target: string, access: SettingsAccess): void {
  if (access.acl === null) {
    // Check once whether the parent directory's default ACL leaked onto target before applying plain POSIX mode bits.
    let hasInherited = false;
    try {
      hasInherited = settingsAclOps.readAcl(target) !== null;
    } catch (error) {
      if (error instanceof Error && /needs getfacl and setfacl/.test(error.message)) {
        throw new Error(`Packdeck could not clear inherited access rules on replacement for ${file}; install setfacl or remove the directory default ACL`);
      }
      throw error;
    }
    if (hasInherited) {
      const clear = runTool("setfacl", ["setfacl", "/usr/bin/setfacl", "/bin/setfacl"], ["-P", "-b", "--", target]);
      if (isTimeout(clear)) throw new Error(`Packdeck timed out clearing inherited access rules on replacement for ${file}`);
      if ((clear.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
        throw new Error(`Packdeck could not clear inherited access rules on replacement for ${file}; install setfacl or remove the directory default ACL`);
      }
      if (clear.error || clear.status !== 0) {
        const detail = String(clear.stderr ?? "").trim() || (clear.error ? clear.error.message : `exit ${clear.status}`);
        throw new Error(`Packdeck could not clear inherited access rules on replacement for ${file}: ${detail}`);
      }
      if (settingsAclOps.readAcl(target) !== null) throw new Error(`Packdeck could not verify cleared access rules on replacement for ${file}`);
    }
    if (access.mode !== undefined) {
      fs.chmodSync(target, access.mode);
      if ((fs.lstatSync(target).mode & 0o777) !== access.mode) throw new Error(`Packdeck could not verify preserved permissions on ${file}`);
    }
    return;
  }
  // Apply the complete POSIX ACL directly onto the 0o600 temp file so group bits never widen before the ACL mask applies.
  const apply = runTool("setfacl", ["setfacl", "/usr/bin/setfacl", "/bin/setfacl"], ["-P", "--set-file=-", "--", target], `${access.acl}\n`);
  if (isTimeout(apply)) throw new Error(`Packdeck timed out preserving custom access rules on ${file}`);
  if ((apply.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
    throw new Error(`${file} has custom access rules, and Packdeck needs setfacl to preserve them`);
  }
  if (apply.error || apply.status !== 0) {
    const detail = String(apply.stderr ?? "").trim() || (apply.error ? apply.error.message : `exit ${apply.status}`);
    throw new Error(`Packdeck could not preserve custom access rules on ${file}: ${detail}`);
  }
  if (settingsAclOps.readAcl(target) !== access.acl || (access.mode !== undefined && (fs.lstatSync(target).mode & 0o777) !== access.mode)) {
    throw new Error(`Packdeck could not verify preserved permissions, owner, or access rules on ${file}`);
  }
}

function readDarwinAcl(file: string): string | null {
  const parsed = parseDarwinLsAcl(execTool("ls", ["ls", "/bin/ls", "/usr/bin/ls"], ["-led", "--", file], "reading access rules", file));
  if (!parsed) throw new Error(`Packdeck could not read access rules for ${file}`);
  return parsed.extended ? parsed.canonical : null;
}

function ensureDarwinPrivateStaging(sourceFile: string, target: string): void {
  const probe = () => parseDarwinLsAcl(execTool("ls", ["ls", "/bin/ls", "/usr/bin/ls"], ["-led", "--", target], "verifying private staging access", sourceFile));
  let parsed = probe();
  if (!parsed) throw new Error(`Packdeck could not verify private staging access for ${sourceFile}`);
  if (parsed.extended) {
    const clear = runTool("chmod", ["chmod", "/bin/chmod", "/usr/bin/chmod"], ["-N", "--", target]);
    if (isTimeout(clear)) throw new Error(`Packdeck timed out clearing staging access rules for ${sourceFile}`);
    parsed = probe();
    if (!parsed || parsed.hasAllowRule) {
      throw new Error(`Packdeck could not ensure private staging access for ${sourceFile} because inherited allow rules apply to the folder`);
    }
  }
}

function applyDarwinAcl(file: string, target: string, access: SettingsAccess): void {
  if (settingsAclOps.readAcl(target) !== null) {
    execTool("chmod", ["chmod", "/bin/chmod", "/usr/bin/chmod"], ["-N", "--", target], "resetting access rules on replacement", file);
  }
  const explicitRules = access.acl ? access.acl.split("\n").filter((rule) => rule.length > 0 && !/\binherited\b/.test(rule)) : [];
  if (explicitRules.length > 0) {
    execTool("chmod", ["chmod", "/bin/chmod", "/usr/bin/chmod"], ["-E", "--", target], "preserving custom access rules", file, `${explicitRules.join("\n")}\n`);
  }
  if (access.mode !== undefined) fs.chmodSync(target, access.mode);
  if (settingsAclOps.readAcl(target) !== access.acl || (access.mode !== undefined && (fs.lstatSync(target).mode & 0o777) !== access.mode)) {
    throw new Error(`Packdeck could not verify preserved permissions, owner, or access rules on ${file}`);
  }
}

function currentWindowsUserSid(): string {
  if (cachedWindowsSid) return cachedWindowsSid;
  const stdout = execTool("whoami", winTool("whoami.exe"), ["/user", "/fo", "csv", "/nh"], "determining current user SID", "settings");
  const match = /"(S-1-[0-9-]+)"/i.exec(stdout);
  if (!match) throw new Error("Packdeck could not parse the current Windows user SID for private staging");
  return (cachedWindowsSid = match[1]);
}

function readWindowsAcl(file: string): string {
  const saved = path.join(os.tmpdir(), `.packdeck-acl-${randomUUID()}.sddl`);
  try {
    execTool("icacls", winTool("icacls.exe"), [file, "/save", saved], "reading access rules", file);
    const parsed = parseWindowsIcaclsSddl(fs.readFileSync(saved, "utf16le"));
    if (!parsed) throw new Error(`Packdeck could not read access rules for ${file}`);
    // Return exact full SDDL (never collapsing inherited-only DACLs to null) so different inherited grants never compare equal.
    return parsed.sddl;
  } finally {
    fs.rmSync(saved, { force: true });
  }
}

function readWindowsOwner(file: string): string {
  const stdout = execTool("cmd", winTool("cmd.exe"), ["/d", "/c", "dir", "/q", "/-c", file], "reading owner", file);
  const owner = parseWindowsDirOwner(stdout, path.basename(file));
  if (!owner) throw new Error(`Packdeck could not read owner for ${file}`);
  return owner;
}

function ensureWindowsPrivateStaging(sourceFile: string, target: string): void {
  const sid = settingsAclOps.currentWindowsSid();
  execTool("icacls", winTool("icacls.exe"), [target, "/inheritance:r", "/grant:r", `*${sid}:(F)`], "locking private staging access", sourceFile);
  const sddl = settingsAclOps.readAcl(target);
  if (!sddl || !isWindowsOwnerOnlyProtectedSddl(sddl, sid)) {
    throw new Error(`Packdeck could not verify private staging access for ${sourceFile}`);
  }
}

function applyWindowsAcl(file: string, target: string, access: SettingsAccess): void {
  if (access.winOwner !== undefined && settingsAclOps.readWindowsOwner(target).toLowerCase() !== access.winOwner.toLowerCase()) {
    throw new Error(`${file} belongs to another owner, so Packdeck cannot replace it while keeping its owner`);
  }
  if (access.acl === null) throw new Error(`Packdeck is missing saved access rules for ${file}`);
  const saved = path.join(os.tmpdir(), `.packdeck-acl-${randomUUID()}.sddl`);
  try {
    fs.writeFileSync(saved, formatWindowsIcaclsRestore(path.basename(target), access.acl), { flag: "wx", mode: 0o600 });
    execTool("icacls", winTool("icacls.exe"), [path.dirname(target), "/restore", saved], "preserving custom access rules", file);
  } finally {
    fs.rmSync(saved, { force: true });
  }
  const afterOwner = access.winOwner !== undefined ? settingsAclOps.readWindowsOwner(target) : undefined;
  if (settingsAclOps.readAcl(target) !== access.acl || (access.winOwner !== undefined && afterOwner?.toLowerCase() !== access.winOwner.toLowerCase())) {
    throw new Error(`Packdeck could not verify preserved permissions, owner, or access rules on ${file}`);
  }
}

export const settingsAclOps = {
  timeoutMs: ACL_HELPER_TIMEOUT_MS,
  readAcl: (file: string): string | null =>
    process.platform === "linux" ? readLinuxAcl(file) : process.platform === "darwin" ? readDarwinAcl(file) : process.platform === "win32" ? readWindowsAcl(file) : null,
  readWindowsOwner,
  currentWindowsSid: currentWindowsUserSid,
  ensurePrivateStaging(sourceFile: string, target: string, identity: fs.BigIntStats): void {
    const now = assertOwnedTemp(target, identity, `Packdeck could not verify private staging file for ${sourceFile}`, { expectZero: true });
    if (POSIX && (now.mode & 0o777n) !== 0o600n) {
      throw new Error(`Packdeck could not verify private 0o600 staging permissions for ${sourceFile}`);
    }
    if (process.platform === "darwin") ensureDarwinPrivateStaging(sourceFile, target);
    else if (process.platform === "win32") ensureWindowsPrivateStaging(sourceFile, target);
  },
  applyAcl(file: string, target: string, access: SettingsAccess): void {
    if (process.platform === "linux") applyLinuxAcl(file, target, access);
    else if (process.platform === "darwin") applyDarwinAcl(file, target, access);
    else if (process.platform === "win32") applyWindowsAcl(file, target, access);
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
): OwnedFileHandle {
  const parent = path.dirname(targetPath);
  const parentStat = fs.statSync(parent, { bigint: true });
  const parentReal = fs.realpathSync.native(parent);
  const fd = fs.openSync(targetPath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW ?? 0), 0o600);
  let identity: fs.BigIntStats | undefined;
  try {
    identity = fs.fstatSync(fd, { bigint: true });
    if (POSIX) fs.fchmodSync(fd, 0o600);
  } catch (error) {
    try { fs.closeSync(fd); } catch { /* report original error */ }
    if (identity) {
      try { cleanupOwnedFile(parent, targetPath, parentStat, parentReal, identity, checkFolder); } catch { /* report original error */ }
    }
    throw error;
  }
  fs.closeSync(fd);

  const cleanup = (overrideCheckFolder?: () => void) =>
    cleanupOwnedFile(parent, targetPath, parentStat, parentReal, identity, overrideCheckFolder ?? checkFolder);

  try {
    settingsAclOps.ensurePrivateStaging(sourceFile, targetPath, identity);
    assertOwnedTemp(targetPath, identity, `Packdeck's private staging file for ${sourceFile} changed before writing bytes`, { expectZero: true });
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
        for (let offset = 0; offset < buf.length; ) offset += fs.writeSync(writeFd, buf, offset, buf.length - offset);
        fs.fsyncSync(writeFd);
      } finally {
        fs.closeSync(writeFd);
      }
    }
    assertOwnedTemp(targetPath, identity, `Packdeck's private staging file for ${sourceFile} changed after writing bytes`);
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
  if (!POSIX) return { acl, ...(process.platform === "win32" ? { winOwner: settingsAclOps.readWindowsOwner(file) } : {}) };
  return { uid: Number(stat.uid), gid: Number(stat.gid), mode: Number(stat.mode) & 0o777, acl };
}

function preserveOwner(file: string, target: string, access: SettingsAccess): void {
  if (!POSIX || access.uid === undefined || access.gid === undefined) return;
  const created = fs.lstatSync(target);
  if (access.uid === created.uid && access.gid === created.gid) return;
  const diffUser = access.uid !== created.uid;
  try {
    fs.chownSync(target, diffUser ? access.uid : -1, access.gid);
  } catch (error) {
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
    (left.winOwner !== undefined && right.winOwner !== undefined && left.winOwner.toLowerCase() === right.winOwner.toLowerCase());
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
  if (process.platform === "win32" && expected.winOwner !== undefined && settingsAclOps.readWindowsOwner(file).toLowerCase() !== expected.winOwner.toLowerCase()) {
    throw new Error(`${file} changed permissions, owner, or access rules while Packdeck was preparing to write it`);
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
  if (POSIX && (
    Number(now.uid) !== expected.uid ||
    Number(now.gid) !== expected.gid ||
    (Number(now.mode) & 0o777) !== expected.mode ||
    (expectedStat !== undefined && now.ctimeNs !== expectedStat.ctimeNs)
  )) {
    throw new Error(`${file} changed permissions, owner, or access rules while Packdeck was preparing to write it`);
  }
}
