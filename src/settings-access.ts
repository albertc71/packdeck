import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const POSIX = process.platform !== "win32";

export interface SettingsAccess {
  uid?: number;
  gid?: number;
  mode?: number;
  acl: string | null;
}

export function assertPlainWritableSettingsTarget(file: string, stat: fs.Stats | undefined): void {
  if (!stat) return;
  if (!stat.isFile()) throw new Error(`${file} is not a plain settings file`);
  if (stat.nlink > 1) throw new Error(`${file} has another hard link, so Packdeck cannot replace it without breaking the link`);
  // rename(2) checks only parent directory write permission on POSIX, so enforce the target file's own write permission first.
  fs.accessSync(file, fs.constants.W_OK);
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

export function parseDarwinLsAcl(stdout: string): { canonical: string | null; explicitRules: string[]; extended: boolean } | null {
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
    return { canonical: null, explicitRules: [], extended: false };
  }
  const explicitRules = rules.filter((rule) => !/\binherited\b/.test(rule));
  return { canonical: rules.join("\n"), explicitRules, extended: true };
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

export function formatWindowsIcaclsRestore(basename: string, sddl: string): Buffer {
  return Buffer.from(`\uFEFF${basename}\r\n${sddl}\r\n`, "utf16le");
}

function runTool(candidates: string[], args: string[], input?: string) {
  let last: ReturnType<typeof spawnSync> | undefined;
  for (const command of candidates) {
    const result = spawnSync(command, args, { encoding: "utf8", ...(input !== undefined ? { input } : {}) });
    if ((result.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
      last = result;
      continue;
    }
    return result;
  }
  return last!;
}

function readLinuxAcl(file: string): string | null {
  const result = runTool(["getfacl", "/usr/bin/getfacl", "/bin/getfacl"], ["-P", "--absolute-names", "--numeric", "--omit-header", "--", file]);
  if ((result.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
    const ls = runTool(["ls", "/usr/bin/ls", "/bin/ls"], ["-ld", "--", file]);
    if (ls.error || ls.status !== 0) {
      throw new Error(`Packdeck could not check custom access rules on ${file}`);
    }
    const modeToken = String(ls.stdout ?? "").trim().split(/\s+/)[0] ?? "";
    if (!modeToken.startsWith("-")) throw new Error(`${file} is not a plain settings file`);
    if (modeToken.endsWith("+")) {
      throw new Error(`${file} has custom access rules, and Packdeck needs getfacl and setfacl to preserve them`);
    }
    return null;
  }
  if (result.error || result.status !== 0) {
    const detail = String(result.stderr ?? "").trim() || (result.error ? result.error.message : `exit ${result.status}`);
    throw new Error(`Packdeck could not read access rules for ${file}: ${detail}`);
  }
  const parsed = parseLinuxPosixAcl(String(result.stdout ?? ""));
  if (!parsed) throw new Error(`Packdeck could not read access rules for ${file}`);
  return parsed.extended ? parsed.canonical : null;
}

function applyLinuxAcl(file: string, target: string, access: SettingsAccess): void {
  const currentAcl = settingsAclOps.readAcl(target);
  if (access.acl === null) {
    if (currentAcl !== null) {
      const clear = runTool(["setfacl", "/usr/bin/setfacl", "/bin/setfacl"], ["-P", "-b", "--", target]);
      if (clear.error || clear.status !== 0) {
        const detail = String(clear.stderr ?? "").trim() || (clear.error ? clear.error.message : `exit ${clear.status}`);
        throw new Error(`Packdeck could not clear inherited access rules on replacement for ${file}: ${detail}`);
      }
    }
    if (access.mode !== undefined) fs.chmodSync(target, access.mode);
    return;
  }
  // Apply the complete POSIX ACL directly onto the 0o600 temp file so group bits never widen before the ACL mask applies.
  const apply = runTool(["setfacl", "/usr/bin/setfacl", "/bin/setfacl"], ["-P", "--set-file=-", "--", target], `${access.acl}\n`);
  if ((apply.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
    throw new Error(`${file} has custom access rules, and Packdeck needs setfacl to preserve them`);
  }
  if (apply.error || apply.status !== 0) {
    const detail = String(apply.stderr ?? "").trim() || (apply.error ? apply.error.message : `exit ${apply.status}`);
    throw new Error(`Packdeck could not preserve custom access rules on ${file}: ${detail}`);
  }
}

function readDarwinAcl(file: string): string | null {
  const result = runTool(["ls", "/bin/ls", "/usr/bin/ls"], ["-led", "--", file]);
  if (result.error || result.status !== 0) {
    const detail = String(result.stderr ?? "").trim() || (result.error ? result.error.message : `exit ${result.status}`);
    throw new Error(`Packdeck could not read access rules for ${file}: ${detail}`);
  }
  const parsed = parseDarwinLsAcl(String(result.stdout ?? ""));
  if (!parsed) throw new Error(`Packdeck could not read access rules for ${file}`);
  return parsed.extended ? parsed.canonical : null;
}

function applyDarwinAcl(file: string, target: string, access: SettingsAccess): void {
  const currentAcl = settingsAclOps.readAcl(target);
  if (currentAcl !== null) {
    const clear = runTool(["chmod", "/bin/chmod", "/usr/bin/chmod"], ["-N", "--", target]);
    if (clear.error || clear.status !== 0) {
      throw new Error(`Packdeck could not reset access rules on replacement for ${file}`);
    }
  }
  if (access.acl !== null) {
    const explicitRules = access.acl.split("\n").filter((rule) => rule.length > 0 && !/\binherited\b/.test(rule));
    if (explicitRules.length > 0) {
      const apply = runTool(["chmod", "/bin/chmod", "/usr/bin/chmod"], ["-E", "--", target], `${explicitRules.join("\n")}\n`);
      if (apply.error || apply.status !== 0) {
        const detail = String(apply.stderr ?? "").trim() || (apply.error ? apply.error.message : `exit ${apply.status}`);
        throw new Error(`Packdeck could not preserve custom access rules on ${file}: ${detail}`);
      }
    }
  }
  if (access.mode !== undefined) fs.chmodSync(target, access.mode);
}

function icaclsCandidates(): string[] {
  const systemRoot = process.env.SystemRoot;
  return systemRoot ? [path.join(systemRoot, "System32", "icacls.exe"), "icacls.exe", "icacls"] : ["icacls.exe", "icacls"];
}

function readWindowsAcl(file: string): string | null {
  const saved = path.join(os.tmpdir(), `.packdeck-acl-${randomUUID()}.sddl`);
  try {
    const result = runTool(icaclsCandidates(), [file, "/save", saved]);
    if (result.error || result.status !== 0) {
      const detail = String(result.stderr ?? result.stdout ?? "").trim() || (result.error ? result.error.message : `exit ${result.status}`);
      throw new Error(`Packdeck could not read access rules for ${file}: ${detail}`);
    }
    const content = fs.readFileSync(saved, "utf16le");
    const parsed = parseWindowsIcaclsSddl(content);
    if (!parsed) throw new Error(`Packdeck could not read access rules for ${file}`);
    return parsed.nontrivial ? parsed.sddl : null;
  } finally {
    fs.rmSync(saved, { force: true });
  }
}

function applyWindowsAcl(file: string, target: string, access: SettingsAccess): void {
  if (access.acl === null) return;
  const saved = path.join(os.tmpdir(), `.packdeck-acl-${randomUUID()}.sddl`);
  try {
    fs.writeFileSync(saved, formatWindowsIcaclsRestore(path.basename(target), access.acl), { flag: "wx", mode: 0o600 });
    const result = runTool(icaclsCandidates(), [path.dirname(target), "/restore", saved]);
    if (result.error || result.status !== 0) {
      const detail = String(result.stderr ?? result.stdout ?? "").trim() || (result.error ? result.error.message : `exit ${result.status}`);
      throw new Error(`Packdeck could not preserve custom access rules on ${file}: ${detail}`);
    }
  } finally {
    fs.rmSync(saved, { force: true });
  }
}

export const settingsAclOps = {
  readAcl(file: string): string | null {
    if (process.platform === "linux") return readLinuxAcl(file);
    if (process.platform === "darwin") return readDarwinAcl(file);
    if (process.platform === "win32") return readWindowsAcl(file);
    return null;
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

export function captureSettingsAccess(file: string, stat = fs.lstatSync(file)): SettingsAccess {
  const acl = settingsAclOps.readAcl(file);
  if (!POSIX) return { acl };
  return { uid: stat.uid, gid: stat.gid, mode: stat.mode & 0o777, acl };
}

function groupBitsDifferFromOther(mode: number | undefined): boolean {
  if (mode === undefined) return false;
  return ((mode >> 3) & 7) !== (mode & 7);
}

function preserveOwner(file: string, target: string, access: SettingsAccess): SettingsAccess {
  if (!POSIX || access.uid === undefined || access.gid === undefined) return access;
  const created = fs.lstatSync(target);
  if (access.uid === created.uid && access.gid === created.gid) return access;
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
    return access;
  }
  try {
    fs.chownSync(target, -1, access.gid);
    return access;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EPERM" || code === "EACCES") {
      // Custom ACLs or group bits differing from other bits rely on group ownership for access control.
      if (access.acl !== null || groupBitsDifferFromOther(access.mode)) {
        throw new Error(`${file} belongs to another group, so Packdeck cannot replace it while keeping its group`);
      }
      return { ...access, gid: created.gid };
    }
    throw error;
  }
}

export function settingsAccessEqual(left: SettingsAccess, right: SettingsAccess): boolean {
  return left.uid === right.uid && left.gid === right.gid && left.mode === right.mode && left.acl === right.acl;
}

export function settingsAccessMatches(file: string, expected: SettingsAccess, stat = fs.lstatSync(file, { throwIfNoEntry: false })): boolean {
  if (!stat || !stat.isFile()) return false;
  const actual = captureSettingsAccess(file, stat);
  return settingsAccessEqual(actual, expected);
}

// Returns the effective access on target because a non-restricted foreign gid may fall back to the process's primary gid.
export function applySettingsAccess(file: string, target: string, access: SettingsAccess): SettingsAccess {
  const effective = preserveOwner(file, target, access);
  settingsAclOps.applyAcl(file, target, effective);
  if (!settingsAccessMatches(target, effective)) {
    throw new Error(`Packdeck could not verify preserved permissions, owner, or access rules on ${file}`);
  }
  return effective;
}

export function verifySettingsAccessUnchanged(file: string, expected: SettingsAccess, stat = fs.lstatSync(file, { throwIfNoEntry: false })): void {
  if (!stat || !stat.isFile() || !settingsAccessMatches(file, expected, stat)) {
    throw new Error(`${file} changed permissions, owner, or access rules while Packdeck was preparing to write it`);
  }
}
