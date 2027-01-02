import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { MessageChannel, receiveMessageOnPort, Worker } from "node:worker_threads";
import { readPlain } from "./paths.ts";
import type { CliErrorCode } from "./errors.ts";
import { nodeArgs, nodeWithFfi, powershellLimitedNote, withoutNodeVariables } from "./windows-job.ts";

// Capture the real host OS at module load so tests overriding process.platform for path rules still invoke this host's OS tools.
const HOST_PLATFORM = process.platform;
const POSIX = HOST_PLATFORM !== "win32";
export const ACL_HELPER_TIMEOUT_MS = HOST_PLATFORM === "win32" ? 15_000 : 5_000;
const WINDOWS_HELPER_IDLE_MS = 5_000;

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
export class ChangedOutside extends Error {
  readonly cliCode: CliErrorCode;
  constructor(message: string, code: CliErrorCode = "CONFLICT") {
    super(message);
    this.cliCode = code;
  }
}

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
  if (!stat.isFile()) throw new ChangedOutside(`${file} is not a plain settings file`, "REFUSED");
  if (Number(stat.nlink) > links) throw new ChangedOutside(`${file} has another hard link, so Packdeck cannot replace it without breaking the link`, "REFUSED");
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
  // On POSIX, only the creating owner can have a pre-write blank because ownership is restored after bytes land;
  // Windows verifies saved access rules while empty without changing file ownership.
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
  { expectEmpty = false, expected }: { expectEmpty?: boolean; expected?: string | Buffer } = {},
): boolean {
  // Verify parent folder identity and owned inode before unlinking so a moved folder or external collision never removes an unowned path.
  checkFolder?.();
  if (!sameParentDirectory(parent, dirBefore, parentRealBefore)) throw new Error("parent folder changed");
  const now = fs.lstatSync(targetPath, { bigint: true, throwIfNoEntry: false });
  if (!now) return false;
  if (!identity) throw new Error("temporary file ownership could not be verified");
  if (identity.ino !== 0n && (now.dev !== identity.dev || now.ino !== identity.ino || now.birthtimeNs !== identity.birthtimeNs)) throw new Error("temporary file was replaced");
  if (!now.isFile() || now.nlink !== 1n) throw new Error("temporary path is no longer an owned plain file");
  if (POSIX && expectedOwners.length && !expectedOwners.includes(Number(now.uid))) throw new Error("temporary file is no longer owned by this user");
  if (expectEmpty && now.size !== 0n) throw new ChangedOutside(`${targetPath} was edited before its settings claim was saved`);
  if (expected !== undefined) {
    const bytes = typeof expected === "string" ? Buffer.from(expected) : expected;
    if (now.size !== BigInt(bytes.length) || !readPlain(targetPath, targetPath, now, (fd) => fs.readFileSync(fd)).equals(bytes)) {
      throw new ChangedOutside(`Packdeck kept ${targetPath}, which changed before cleanup`);
    }
  }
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

export interface ParsedWindowsDacl {
  isNull: boolean;
  isProtected: boolean;
  aces: string[];
  explicitAces: string[];
  inheritedAces: string[];
  normalized: string;
}

export interface WindowsApplyDaclPlan {
  sddl: string;
  mode: "protected" | "unprotected";
  pureInherited: boolean;
}

export type WindowsSecurityBackendKind = "ffi" | "powershell";

export interface WindowsSecurityBackendCommand {
  kind: WindowsSecurityBackendKind;
  file: string;
  args: string[];
  env: NodeJS.ProcessEnv;
}

// Extracts exact owner (SID or well-known SDDL alias) and DACL (D:..., without trailing SACL S:...) from Windows SDDL.
export function parseWindowsSecuritySddl(sddl: string): { owner: string; dacl: string } | null {
  const head = /^O:(S-1-[0-9-]+|[A-Z]{2})(?:G:(?:S-1-[0-9-]+|[A-Z]{2}))?(D:.*)$/.exec(sddl.trim());
  const dacl = head ? extractDaclSection(head[2]) : null;
  return head && dacl ? { owner: head[1], dacl } : null;
}

export function splitWindowsSddlAces(acesText: string): string[] | null {
  const result: string[] = [];
  let i = 0;
  while (i < acesText.length) {
    if (acesText[i] !== "(") return null;
    const start = i;
    let depth = 0;
    for (; i < acesText.length; i++) {
      if (acesText[i] === "(") depth++;
      else if (acesText[i] === ")") {
        if (--depth === 0) { i++; break; }
      }
    }
    if (depth !== 0) return null;
    result.push(acesText.slice(start, i));
  }
  return result;
}

function parseWindowsSddlAceInherited(ace: string): boolean | null {
  if (ace.length < 7 || ace[0] !== "(" || ace[ace.length - 1] !== ")") return null;
  const inner = ace.slice(1, -1);
  // Conditional ACEs carry nested parentheses in their 7th field, so scan only top-level semicolons.
  const semis: number[] = [];
  let depth = 0;
  for (let i = 0; i < inner.length; i++) {
    if (inner[i] === "(") depth++;
    else if (inner[i] === ")") { if (--depth < 0) return null; }
    else if (depth === 0 && inner[i] === ";") {
      semis.push(i);
      if (semis.length === 5) break;
    }
  }
  if (semis.length < 5) return null;
  const aceType = inner.slice(0, semis[0]);
  const aceFlags = inner.slice(semis[0] + 1, semis[1]);
  const sidPart = inner.slice(semis[4] + 1);
  if (!/^(?:[A-Z]{1,2}|0x[0-9a-fA-F]+)$/.test(aceType) || !sidPart) return null;
  if (/^0x[0-9a-fA-F]+$/.test(aceFlags)) return (Number.parseInt(aceFlags, 16) & 0x10) !== 0;
  if (!/^(?:[A-Z]{2})*$/.test(aceFlags)) return null;
  for (let i = 0; i < aceFlags.length; i += 2) {
    if (aceFlags.slice(i, i + 2) === "ID") return true;
  }
  return false;
}

// NTFS can add AI/AR on restore. Keep P even for null DACLs: it controls whether future folder rules apply.
export function parseWindowsDacl(dacl: string): ParsedWindowsDacl | null {
  const trimmed = dacl.trim();
  if (!trimmed.startsWith("D:")) return null;
  const body = trimmed.slice(2);
  if (/^(?:P|AI|AR)*NO_ACCESS_CONTROL$/.test(body)) {
    const isProtected = body.includes("P");
    return { isNull: true, isProtected, aces: [], explicitAces: [], inheritedAces: [], normalized: isProtected ? "D:PNO_ACCESS_CONTROL" : "D:NO_ACCESS_CONTROL" };
  }
  const aceStart = body.indexOf("(");
  const flags = aceStart === -1 ? body : body.slice(0, aceStart);
  const acesText = aceStart === -1 ? "" : body.slice(aceStart);
  if (!/^(?:P|AI|AR)*$/.test(flags)) return null;
  const aces = splitWindowsSddlAces(acesText);
  if (!aces) return null;
  const explicitAces: string[] = [];
  const inheritedAces: string[] = [];
  for (const ace of aces) {
    const inherited = parseWindowsSddlAceInherited(ace);
    if (inherited === null) return null;
    (inherited ? inheritedAces : explicitAces).push(ace);
  }
  const isProtected = flags.includes("P");
  return {
    isNull: false,
    isProtected,
    aces,
    explicitAces,
    inheritedAces,
    normalized: `D:${isProtected ? "P" : ""}${aces.join("")}`,
  };
}

export function sameWindowsDacl(left: string, right: string): boolean {
  const a = parseWindowsDacl(left);
  const b = parseWindowsDacl(right);
  return a !== null && b !== null && a.normalized === b.normalized;
}

export function windowsApplyDaclPlan(desiredDacl: string): WindowsApplyDaclPlan | null {
  const parsed = parseWindowsDacl(desiredDacl);
  if (!parsed) return null;
  if (parsed.isNull || parsed.isProtected) {
    return { sddl: parsed.normalized, mode: parsed.isProtected ? "protected" : "unprotected", pureInherited: false };
  }
  // Strip inherited ACEs when restoring an unprotected DACL so Windows merges live parent inheritance cleanly;
  // read-back verification then refuses if the parent's current inheritable rules no longer match desiredDacl.
  return { sddl: `D:${parsed.explicitAces.join("")}`, mode: "unprotected", pureInherited: parsed.explicitAces.length === 0 };
}

export function windowsPrivateLockDacl(sid: string): string {
  if (!/^S-1-[0-9-]+$/i.test(sid)) throw new Error("Packdeck could not validate the current Windows user SID for private staging");
  return `D:P(A;;FA;;;${sid})`;
}

export function isWindowsOwnerOnlyProtectedSddl(sddl: string, ownerSid: string): boolean {
  const dacl = sddl.startsWith("O:") ? parseWindowsSecuritySddl(sddl)?.dacl : sddl.trim();
  const parsed = dacl ? parseWindowsDacl(dacl) : null;
  if (!parsed || parsed.isNull || !parsed.isProtected || parsed.aces.length === 0) return false;
  return parsed.aces.every((ace) => {
    if (ace.slice(1, -1).includes("(") || ace.slice(1, -1).includes(")")) return false;
    const f = ace.slice(1, -1).split(";");
    return f.length === 6 && f[0] === "A" && sameWindowsPrincipal(f[5], ownerSid);
  });
}

// Used only when node:ffi is unavailable and PowerShell is in Constrained Language Mode; omits /L because
// icacls /inheritance:r /L keeps SYSTEM and Administrators as explicit rules under non-AI parents such as .claude.
export const windowsPrivateLockArgs = (target: string, sid: string): string[] => [target, "/inheritance:r", "/grant:r", `*${sid}:(F)`, "/q"];
export const windowsResetAclArgs = (target: string): string[] => [target, "/reset", "/q"];

// Pure ASCII JSON so Windows PowerShell 5.1 reads Unicode paths accurately regardless of system code page.
export function encodeWindowsSecurityRequest(payload: Record<string, unknown>): string {
  return JSON.stringify(payload).replace(/[\u007f-\uffff]/g, (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

// Direct Win32 DACL helper for Node 26.1+ and the desktop app's bundled node.exe: opens handles with
// FILE_FLAG_OPEN_REPARSE_POINT so symlinks are refused untouched, writes only DACL_SECURITY_INFORMATION
// (requiring only WRITE_DAC, never SeSecurityPrivilege or SeRestorePrivilege), and works under PowerShell CLM.
const WINDOWS_FFI_SECURITY_SCRIPT = `const ffi = require("node:ffi");
const readline = require("node:readline");
if (!["x64", "arm64"].includes(process.arch)) process.exit(2);
const p = "pointer", u = "uint32", i = "int32";
const { functions: k } = ffi.dlopen("kernel32.dll", {
  CreateFileW: { return: p, arguments: [p, u, u, p, u, u, p] },
  GetFileInformationByHandle: { return: i, arguments: [p, p] },
  CloseHandle: { return: i, arguments: [p] },
  LocalFree: { return: p, arguments: [p] },
  GetLastError: { return: u, arguments: [] },
  FormatMessageW: { return: u, arguments: [u, p, u, u, p, u, p] },
});
const { functions: a } = ffi.dlopen("advapi32.dll", {
  GetSecurityInfo: { return: u, arguments: [p, u, u, p, p, p, p, p] },
  SetSecurityInfo: { return: u, arguments: [p, u, u, p, p, p, p] },
  ConvertSecurityDescriptorToStringSecurityDescriptorW: { return: i, arguments: [p, u, u, p, p] },
  ConvertStringSecurityDescriptorToSecurityDescriptorW: { return: i, arguments: [p, u, p, p] },
  GetSecurityDescriptorDacl: { return: i, arguments: [p, p, p, p] },
  GetSecurityDescriptorControl: { return: i, arguments: [p, p, p] },
});
const wide = (text) => Buffer.from(text + "\\0", "utf16le");
const winPath = (target) => target.length >= 248 && /^[A-Za-z]:\\\\/.test(target) && !target.startsWith("\\\\\\\\?\\\\") ? "\\\\\\\\?\\\\" + target : target;
const badHandle = (h) => h === null || h === 0n || BigInt.asUintN(64, h) === 0xffffffffffffffffn;
const winErr = (what, code = k.GetLastError()) => {
  const buf = Buffer.alloc(1024);
  const len = k.FormatMessageW(0x1200, null, code, 0, buf, 512, null);
  return new Error((len ? buf.toString("utf16le", 0, len * 2).trim() : what + " failed") + " (Windows error " + code + ")");
};
const openPlainFile = (target, access, expectedLinks) => {
  // FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE (7), OPEN_EXISTING (3), FILE_FLAG_OPEN_REPARSE_POINT (0x200000).
  const h = k.CreateFileW(wide(winPath(target)), access, 7, null, 3, 0x200000, null);
  if (badHandle(h)) throw winErr("CreateFileW");
  try {
    const info = Buffer.alloc(52);
    if (!k.GetFileInformationByHandle(h, info)) throw winErr("GetFileInformationByHandle");
    const attrs = info.readUInt32LE(0);
    const nlink = info.readUInt32LE(40);
    if ((attrs & 0x400) !== 0) throw new Error("target is a symbolic link or reparse point");
    if ((attrs & 0x10) !== 0) throw new Error("target is a directory");
    if (expectedLinks !== undefined && nlink !== expectedLinks) {
      throw new Error(nlink > expectedLinks ? "target has multiple hard links" : "target link count does not match expected staging links");
    }
    return h;
  } catch (err) {
    k.CloseHandle(h);
    throw err;
  }
};
const readHandleSddl = (h) => {
  const sdBuf = Buffer.alloc(8), daclBuf = Buffer.alloc(8);
  // SE_FILE_OBJECT (1), OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION (5).
  const rc = a.GetSecurityInfo(h, 1, 5, null, null, daclBuf, null, sdBuf);
  if (rc !== 0) throw winErr("GetSecurityInfo", rc);
  const sd = sdBuf.readBigUInt64LE(0);
  try {
    // A null pointer has no ACL to stringify. Read SE_DACL_PROTECTED directly and convert just the owner.
    let nullDacl = "";
    if (!daclBuf.readBigUInt64LE(0)) {
      const control = Buffer.alloc(2);
      if (!a.GetSecurityDescriptorControl(sd, control, Buffer.alloc(4))) throw winErr("GetSecurityDescriptorControl");
      const flags = control.readUInt16LE(0);
      if (!(flags & 4)) throw new Error("missing DACL in security descriptor");
      nullDacl = (flags & 0x1000) ? "D:PNO_ACCESS_CONTROL" : "D:NO_ACCESS_CONTROL";
    }
    const strPtrBuf = Buffer.alloc(8), strLenBuf = Buffer.alloc(4);
    if (!a.ConvertSecurityDescriptorToStringSecurityDescriptorW(sd, 1, nullDacl ? 1 : 5, strPtrBuf, strLenBuf)) {
      throw winErr("ConvertSecurityDescriptorToStringSecurityDescriptorW");
    }
    const strPtr = strPtrBuf.readBigUInt64LE(0);
    const chars = strLenBuf.readUInt32LE(0);
    try {
      if (!strPtr || chars === 0) throw new Error("empty security descriptor string");
      return Buffer.from(ffi.toBuffer(strPtr, chars * 2)).toString("utf16le").replace(/\\0+$/, "") + nullDacl;
    } finally {
      if (strPtr) k.LocalFree(strPtr);
    }
  } finally {
    if (sd) k.LocalFree(sd);
  }
};
const setHandleDacl = (h, sddl, mode) => {
  // DACL_SECURITY_INFORMATION with PROTECTED (0x80000000) or UNPROTECTED (0x20000000).
  const secInfo = mode === "protected" ? 0x80000004 : 0x20000004;
  if (sddl === "D:NO_ACCESS_CONTROL" || sddl === "D:PNO_ACCESS_CONTROL") {
    const rc = a.SetSecurityInfo(h, 1, secInfo, null, null, null, null);
    if (rc !== 0) throw winErr("SetSecurityInfo", rc);
    return;
  }
  const sdBuf = Buffer.alloc(8);
  if (!a.ConvertStringSecurityDescriptorToSecurityDescriptorW(wide(sddl), 1, sdBuf, null)) {
    throw winErr("ConvertStringSecurityDescriptorToSecurityDescriptorW");
  }
  const sd = sdBuf.readBigUInt64LE(0);
  try {
    const presentBuf = Buffer.alloc(4), daclPtrBuf = Buffer.alloc(8), defaultedBuf = Buffer.alloc(4);
    if (!a.GetSecurityDescriptorDacl(sd, presentBuf, daclPtrBuf, defaultedBuf) || !presentBuf.readInt32LE(0)) {
      throw new Error("missing DACL in security descriptor");
    }
    const daclPtr = daclPtrBuf.readBigUInt64LE(0);
    if (!daclPtr) throw new Error("unexpected null DACL");
    const rc = a.SetSecurityInfo(h, 1, secInfo, null, null, daclPtr, null);
    if (rc !== 0) throw winErr("SetSecurityInfo", rc);
  } finally {
    if (sd) k.LocalFree(sd);
  }
};
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  let req;
  try { req = JSON.parse(line); } catch (err) { process.stdout.write("ERR 0 " + String(err.message || err).replace(/[\\r\\n]+/g, " ") + "\\n"); return; }
  const id = Number(req.id) || 0;
  try {
    if (req.op === "read") {
      const out = [];
      for (const target of req.targets) {
        const h = openPlainFile(String(target), 0x20000);
        try { out.push(readHandleSddl(h)); } finally { k.CloseHandle(h); }
      }
      process.stdout.write("OK " + id + " " + out.join("\\t") + "\\n");
    } else if (req.op === "set") {
      const expectedLinks = req.links === undefined ? 1 : Number(req.links);
      if (expectedLinks !== 1 && expectedLinks !== 2) throw new Error("invalid expected link count");
      const h = openPlainFile(String(req.target), 0x60000, expectedLinks);
      try {
        setHandleDacl(h, String(req.sddl), String(req.mode));
        process.stdout.write("OK " + id + " " + readHandleSddl(h) + "\\n");
      } finally {
        k.CloseHandle(h);
      }
    } else {
      process.stdout.write("ERR " + id + " unknown op\\n");
    }
  } catch (err) {
    process.stdout.write("ERR " + id + " " + String(err && err.message ? err.message : err).replace(/[\\r\\n]+/g, " ").trim() + "\\n");
  }
});
rl.on("close", () => process.exit(0));
`;

// A PowerShell descriptor must report the same protection as Windows. Missing DACL text also fails closed
// in parseWindowsSecuritySddl rather than treating an omitted list as a grant to everyone.
const WINDOWS_PS_READ = `function Read-Security($target) {
  $acl = Get-Acl -LiteralPath $target
  $sddl = $acl.Sddl
  if ($sddl -match 'NO_ACCESS_CONTROL' -and $acl.AreAccessRulesProtected -ne ($sddl -match 'D:(?:AI|AR)*P')) {
    throw 'cannot verify null DACL protection'
  }
  $sddl
}`;

// Fallback for Node 22/24 without node:ffi: uses -InputFormat None with [Console]::In.ReadLine() so stdin streams
// line-by-line without waiting for EOF; under Constrained Language Mode it emits CLM and exits immediately so callers
// switch to CLM-safe one-shot Get-Acl reads and icacls (without /L) for locks, resets, and pure-inherited restores.
const WINDOWS_PS_SECURITY_SCRIPT = `$ErrorActionPreference = 'Stop'; $ProgressPreference = 'SilentlyContinue'; if ($ExecutionContext.SessionState.LanguageMode -ne 'FullLanguage') { 'CLM'; exit 0 }; ${WINDOWS_PS_READ}; [Console]::Out.WriteLine("READY"); [Console]::Out.Flush(); while ($null -ne ($line = [Console]::In.ReadLine())) { if ($line.Trim() -eq '') { continue }; $req = $line | ConvertFrom-Json; $id = $req.id; try { if ($req.op -eq 'read') { $out = @(); foreach ($target in $req.targets) { $t = [string]$target; $attrs = [System.IO.File]::GetAttributes($t); if (($attrs -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) { throw 'target is a symbolic link or reparse point' }; if (($attrs -band [System.IO.FileAttributes]::Directory) -ne 0) { throw 'target is a directory' }; $out += (Read-Security $t) }; [Console]::Out.WriteLine("OK $id " + ($out -join "\`t")) } elseif ($req.op -eq 'set') { $t = [string]$req.target; $attrs = [System.IO.File]::GetAttributes($t); if (($attrs -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) { throw 'target is a symbolic link or reparse point' }; if (($attrs -band [System.IO.FileAttributes]::Directory) -ne 0) { throw 'target is a directory' }; $acl = New-Object System.Security.AccessControl.FileSecurity; $acl.SetSecurityDescriptorSddlForm([string]$req.sddl, [System.Security.AccessControl.AccessControlSections]::Access); [System.IO.File]::SetAccessControl($t, $acl); [Console]::Out.WriteLine("OK $id " + (Read-Security $t)) } else { [Console]::Out.WriteLine("ERR $id unknown op") } } catch { $msg = ("$_" -replace "[\\r\\n]+", ' ').Trim(); [Console]::Out.WriteLine("ERR $id $msg") }; [Console]::Out.Flush() }`;

export function windowsSecurityBackendCommand(nodePath = nodeWithFfi()): WindowsSecurityBackendCommand {
  const systemRoot = process.env.SystemRoot ?? "C:\\Windows";
  if (nodePath) {
    return {
      kind: "ffi",
      file: nodePath,
      args: nodeArgs(WINDOWS_FFI_SECURITY_SCRIPT),
      env: { ...withoutNodeVariables(process.env), SystemRoot: systemRoot },
    };
  }
  return {
    kind: "powershell",
    file: path.join(systemRoot, "System32", "WindowsPowerShell\\v1.0\\powershell.exe"),
    args: ["-NoProfile", "-NonInteractive", "-InputFormat", "None", "-Command", WINDOWS_PS_SECURITY_SCRIPT],
    env: { SystemRoot: systemRoot },
  };
}

// One-shot CLM-safe Get-Acl reader used only when PowerShell reports Constrained Language Mode without node:ffi.
export function windowsSecurityClmReadCommand(targets: string[]): { file: string; args: string[]; env: NodeJS.ProcessEnv } {
  const systemRoot = process.env.SystemRoot ?? "C:\\Windows";
  const script = `${WINDOWS_PS_READ}; $ErrorActionPreference = 'Stop'; foreach ($target in $env:PACKDECK_SECURITY_PATHS -split "\`n") { Read-Security $target }`;
  return {
    file: path.join(systemRoot, "System32", "WindowsPowerShell\\v1.0\\powershell.exe"),
    args: ["-NoProfile", "-NonInteractive", "-Command", script],
    env: { SystemRoot: systemRoot, PACKDECK_SECURITY_PATHS: targets.join("\n") },
  };
}

let cachedPathKey = "";
const resolvedTools = new Map<string, string | null>();
let cachedWindowsSid: string | undefined;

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

type WindowsHelperReply = { ok: boolean; clm?: boolean; payload?: string; error?: string };

// Holds one warm Windows helper child inside an unref'd worker thread so synchronous settings writes avoid
// paying PowerShell/Node startup on every file while still enforcing per-call deadlines and killing any live child on exit.
const WINDOWS_HELPER_BRIDGE_SCRIPT = `const { parentPort, workerData } = require("node:worker_threads");
const { spawn } = require("node:child_process");
const { file, args, env, idleMs, ctrlBuf } = workerData;
const ctrl = new Int32Array(ctrlBuf);
let child = null;
let partial = "";
let pending = null;
let idleTimer = null;
function send(c) {
  if (Atomics.load(ctrl, 0) !== 0) return;
  if (workerData.powershell) {
    Atomics.store(pending.signal, 1, 1);
    Atomics.notify(pending.signal, 1, 1);
  }
  c.stdin.write(pending.line + "\\n");
  pending.line = null;
}
function finish(reply) {
  if (!pending) return;
  const p = pending;
  pending = null;
  p.port.postMessage(reply);
  Atomics.store(p.signal, 0, 1);
  Atomics.notify(p.signal, 0, 1);
  if (p.line !== null) {
    Atomics.store(p.signal, 1, 1);
    Atomics.notify(p.signal, 1, 1);
  }
  scheduleIdle();
}
function killChild(reason) {
  clearTimeout(idleTimer);
  idleTimer = null;
  const c = child;
  child = null;
  partial = "";
  Atomics.store(ctrl, 1, 0);
  if (c) {
    try { c.stdin.end(); } catch {}
    try { c.kill("SIGKILL"); } catch {}
  }
  if (pending) finish({ ok: false, error: reason || "helper exited" });
}
function scheduleIdle() {
  clearTimeout(idleTimer);
  if (!child || pending) return;
  idleTimer = setTimeout(() => killChild("idle"), idleMs);
  idleTimer.unref();
}
function ensureChild() {
  if (child) return child;
  if (Atomics.load(ctrl, 0) !== 0) return null;
  const c = spawn(file, args, { env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
  Atomics.store(ctrl, 1, c.pid || 0);
  if (Atomics.load(ctrl, 0) !== 0) {
    try { c.stdin.end(); } catch {}
    try { c.kill("SIGKILL"); } catch {}
    Atomics.store(ctrl, 1, 0);
    return null;
  }
  child = c;
  let stderr = "";
  c.stdout.setEncoding("utf8");
  c.stderr.setEncoding("utf8");
  c.stderr.on("data", (d) => { if (stderr.length < 4096) stderr += d; });
  c.stdout.on("data", (chunk) => {
    if (child !== c) return;
    const lines = (partial + chunk).split("\\n");
    partial = lines.pop();
    for (const raw of lines) {
      const line = raw.replace(/\\r$/, "");
      if (!line || !pending) continue;
      if (line === "CLM" && pending.line !== null) {
        finish({ ok: false, clm: true, payload: "" });
        killChild("clm");
        return;
      }
      if (pending.line !== null) {
        if (line !== "READY") { killChild("protocol mismatch before startup"); return; }
        send(c);
        continue;
      }
      const match = /^(OK|ERR) (\\d+)(?: (.*))?$/.exec(line);
      if (!match || Number(match[2]) !== pending.id) {
        killChild("protocol mismatch: " + line.slice(0, 200));
        return;
      }
      finish({ ok: match[1] === "OK", payload: match[3] || "" });
    }
  });
  c.on("error", (err) => {
    if (child === c) killChild(err.message);
    if (Atomics.load(ctrl, 0) !== 0) process.exit(0);
  });
  // PowerShell can exit before its CLM line reaches stdout. Retire the PID at exit but let the pipes drain.
  c.on("exit", () => {
    if (child === c) Atomics.store(ctrl, 1, 0);
  });
  c.on("close", (code, sig) => {
    if (child === c) killChild(stderr.trim() || ("exit " + (code ?? sig ?? "unknown")));
    if (Atomics.load(ctrl, 0) !== 0) process.exit(0);
  });
  c.stdin.on("error", (err) => {
    if (child === c && err.code !== "EPIPE" && err.code !== "ECONNRESET") killChild(err.message);
  });
  c.stdout.on("error", (err) => { if (child === c) killChild(err.message); });
  c.stderr.on("error", (err) => { if (child === c) killChild(err.message); });
  return c;
}
process.on("uncaughtException", (err) => killChild(err && err.message ? err.message : String(err)));
parentPort.on("message", (msg) => {
  if (msg.close) {
    const hadChild = Boolean(child);
    killChild("closed");
    if (!hadChild) process.exit(0);
    return;
  }
  clearTimeout(idleTimer);
  idleTimer = null;
  pending = msg;
  try {
    const starting = workerData.powershell && !child;
    const c = ensureChild();
    if (!c) { killChild("helper cancelled"); return; }
    if (!starting) send(c);
  } catch (err) {
    killChild(err && err.message ? err.message : String(err));
  }
});
`;

let activeWinBridge: { key: string; worker: Worker; ctrl: Int32Array } | undefined;
let winExitHookRegistered = false;
let winRequestSeq = 0;
let winPsClm = false;

function closeWindowsSecurityHelper(): void {
  const bridge = activeWinBridge;
  activeWinBridge = undefined;
  winPsClm = false;
  if (!bridge) return;
  // Sequentially consistent cancel flag pairs with ensureChild() so a spawn racing timeout cannot survive.
  Atomics.store(bridge.ctrl, 0, 1);
  const pid = Atomics.load(bridge.ctrl, 1);
  if (pid > 0) {
    try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ }
    Atomics.store(bridge.ctrl, 1, 0);
  }
  // Let the worker reap its exited child before terminating so POSIX does not keep a defunct zombie.
  try { bridge.worker.postMessage({ close: true }); } catch { /* worker already closing */ }
  setTimeout(() => { void bridge.worker.terminate(); }, 2_000).unref();
}

function runWindowsHelper(cmd: WindowsSecurityBackendCommand, payload: Record<string, unknown>, action: string, file: string): WindowsHelperReply {
  const id = ++winRequestSeq;
  const line = encodeWindowsSecurityRequest({ ...payload, id });
  const key = `${cmd.kind}:${cmd.file}:${cmd.env.SystemRoot ?? ""}`;
  if (activeWinBridge && activeWinBridge.key !== key) closeWindowsSecurityHelper();
  if (!activeWinBridge) {
    const ctrl = new Int32Array(new SharedArrayBuffer(8));
    const worker = new Worker(WINDOWS_HELPER_BRIDGE_SCRIPT, {
      eval: true,
      // A caller using --input-type=module must not change how the worker evaluates require().
      execArgv: ["--input-type=commonjs"],
      workerData: { file: cmd.file, args: cmd.args, env: cmd.env, powershell: cmd.kind === "powershell", idleMs: WINDOWS_HELPER_IDLE_MS, ctrlBuf: ctrl.buffer },
    });
    worker.unref();
    worker.on("error", () => { if (activeWinBridge?.worker === worker) closeWindowsSecurityHelper(); });
    worker.on("exit", () => { if (activeWinBridge?.worker === worker) activeWinBridge = undefined; });
    if (!winExitHookRegistered) {
      winExitHookRegistered = true;
      process.once("exit", () => closeWindowsSecurityHelper());
    }
    activeWinBridge = { key, worker, ctrl };
  }
  const bridge = activeWinBridge;
  // Separate words keep a delayed startup notification from waking the reply wait.
  const signal = new Int32Array(new SharedArrayBuffer(8));
  const { port1, port2 } = new MessageChannel();
  bridge.worker.postMessage({ id, line, signal, port: port2 }, [port2]);
  // A cold PowerShell, including one restarted after idle, has not received a request
  // until it signals readiness. A CLM reply or a launch error can go straight to done.
  if (cmd.kind === "powershell" && Atomics.wait(signal, 1, 0, settingsAclOps.startupTimeoutMs) === "timed-out") {
    port1.close();
    closeWindowsSecurityHelper();
    throw new Error(`Packdeck timed out starting PowerShell before ${action} for ${file}`);
  }
  const wait = Atomics.wait(signal, 0, 0, settingsAclOps.timeoutMs);
  const reply = wait === "timed-out" ? undefined : (receiveMessageOnPort(port1)?.message as WindowsHelperReply | undefined);
  port1.close();
  if (wait === "timed-out") {
    closeWindowsSecurityHelper();
    throw new Error(`Packdeck timed out ${action} for ${file}`);
  }
  return reply ?? { ok: false, error: "helper returned no reply" };
}

function invokeWindowsSecurity(payload: Record<string, unknown>, action: string, file: string): WindowsHelperReply {
  const command = settingsAclOps.windowsHelper();
  if (command.kind === "powershell" && winPsClm) return { ok: false, clm: true };
  const reply = runWindowsHelper(command, payload, action, file);
  if (reply.clm) winPsClm = true;
  return reply;
}

function readWindowsSecurityClmOneShot(targets: string[]): { owner: string; dacl: string }[] {
  for (const target of targets) {
    const st = fs.lstatSync(target, { bigint: true, throwIfNoEntry: false });
    if (!st || !st.isFile()) throw new Error(`Packdeck could not read access rules for ${target}: target is not a plain file`);
  }
  const cmd = settingsAclOps.windowsClmRead ? settingsAclOps.windowsClmRead(targets) : windowsSecurityClmReadCommand(targets);
  const stdout = execTool("powershell-clm", [cmd.file], cmd.args, "reading access rules", targets[0], undefined, cmd.env);
  const lines = stdout.split(/\r?\n/).map((line) => line.trim()).filter((line) => line.startsWith("O:"));
  if (lines.length !== targets.length) throw new Error(`Packdeck could not read access rules for ${targets[0]}`);
  return lines.map((line, i) => {
    const parsed = parseWindowsSecuritySddl(line);
    if (!parsed) throw new Error(`Packdeck could not read access rules for ${targets[i]}`);
    return parsed;
  });
}

function readWindowsSecurityMany(targets: string[]): { owner: string; dacl: string }[] {
  if (targets.length === 0) return [];
  const file = targets[0];
  const reply = invokeWindowsSecurity({ op: "read", targets }, "reading access rules", file);
  if (reply.clm) return readWindowsSecurityClmOneShot(targets);
  if (!reply.ok) {
    const detail = (reply.payload || reply.error || "").trim();
    throw new Error(`Packdeck could not read access rules for ${file}${detail ? `: ${detail}` : ""}`);
  }
  const lines = (reply.payload ?? "").split("\t").map((line) => line.trim()).filter(Boolean);
  if (lines.length !== targets.length) throw new Error(`Packdeck could not read access rules for ${file}`);
  return lines.map((line, i) => {
    const parsed = parseWindowsSecuritySddl(line);
    if (!parsed) throw new Error(`Packdeck could not read access rules for ${targets[i]}`);
    return parsed;
  });
}

function assertPlainNonSymlinkBeforeIcacls(target: string, file: string, links: 1n | 2n = 1n): void {
  const st = fs.lstatSync(target, { bigint: true, throwIfNoEntry: false });
  if (!st || !st.isFile() || st.nlink !== links) {
    throw new Error(`Packdeck's staging file for ${file} is no longer an owned plain file`);
  }
}

function setWindowsDacl(
  file: string,
  target: string,
  sddl: string,
  mode: WindowsApplyDaclPlan["mode"],
  action: string,
  links: 1n | 2n = 1n,
  clmFallback?: () => { owner: string; dacl: string },
): { owner: string; dacl: string } {
  const reply = invokeWindowsSecurity({ op: "set", target, sddl, mode, links: Number(links) }, action, file);
  if (reply.clm) {
    if (clmFallback) return clmFallback();
    throw new Error(`${file} has custom access rules that Packdeck cannot restore while ${powershellLimitedNote()}`);
  }
  if (!reply.ok) {
    const detail = (reply.payload || reply.error || "").trim();
    throw new Error(`Packdeck could not ${action} for ${file}${detail ? `: ${detail}` : ""}`);
  }
  const parsed = parseWindowsSecuritySddl(reply.payload ?? "");
  if (!parsed) throw new Error(`Packdeck could not verify access rules for ${file}`);
  return parsed;
}

export function ensureWindowsPrivateStaging(sourceFile: string, target: string, links: 1n | 2n = 1n): void {
  const sid = settingsAclOps.currentWindowsSid();
  const result = setWindowsDacl(sourceFile, target, windowsPrivateLockDacl(sid), "protected", "locking private staging access", links, () => {
    assertPlainNonSymlinkBeforeIcacls(target, sourceFile, links);
    execTool("icacls", winTool("icacls.exe"), windowsPrivateLockArgs(target, sid), "locking private staging access", sourceFile);
    assertPlainNonSymlinkBeforeIcacls(target, sourceFile, links);
    return settingsAclOps.readWindowsSecurity([target])[0];
  });
  if (!isWindowsOwnerOnlyProtectedSddl(result.dacl, sid)) {
    throw new Error(`Packdeck could not verify private staging access for ${sourceFile}`);
  }
}

export function resetWindowsNewFileAcl(file: string, target: string, links: 1n | 2n = 1n): void {
  const result = setWindowsDacl(file, target, "D:", "unprotected", "restoring default access rules", links, () => {
    assertPlainNonSymlinkBeforeIcacls(target, file, links);
    execTool("icacls", winTool("icacls.exe"), windowsResetAclArgs(target), "restoring default access rules", file);
    assertPlainNonSymlinkBeforeIcacls(target, file, links);
    return settingsAclOps.readWindowsSecurity([target])[0];
  });
  const parsed = parseWindowsDacl(result.dacl);
  if (!parsed || parsed.isProtected) {
    throw new Error(`Packdeck could not verify default inherited access rules on new settings file ${file}`);
  }
}

export function applyWindowsAcl(file: string, target: string, access: SettingsAccess, links: 1n | 2n = 1n): void {
  if (access.acl === null) throw new Error(`Packdeck is missing saved access rules for ${file}`);
  const plan = windowsApplyDaclPlan(access.acl);
  if (!plan) throw new Error(`Packdeck could not parse saved access rules for ${file}`);
  if (access.winOwner !== undefined) {
    const current = settingsAclOps.readWindowsSecurity([target])[0];
    if (!sameWindowsPrincipal(current.owner, access.winOwner)) {
      throw new Error(`${file} belongs to another owner, so Packdeck cannot replace it while keeping its owner`);
    }
    if (sameWindowsDacl(current.dacl, access.acl)) return;
  }
  const result = setWindowsDacl(
    file,
    target,
    plan.sddl,
    plan.mode,
    "preserving custom access rules",
    links,
    plan.pureInherited
      ? () => {
          assertPlainNonSymlinkBeforeIcacls(target, file, links);
          execTool("icacls", winTool("icacls.exe"), windowsResetAclArgs(target), "restoring inherited access rules", file);
          assertPlainNonSymlinkBeforeIcacls(target, file, links);
          return settingsAclOps.readWindowsSecurity([target])[0];
        }
      : () => {
          const current = settingsAclOps.readWindowsSecurity([target])[0];
          if (sameWindowsDacl(current.dacl, access.acl!)) return current;
          throw new Error(`${file} has custom access rules that Packdeck cannot restore while ${powershellLimitedNote()}`);
        },
  );
  const ownerMatches = access.winOwner === undefined || sameWindowsPrincipal(result.owner, access.winOwner);
  if (ownerMatches && sameWindowsDacl(result.dacl, access.acl)) return;
  if (ownerMatches && plan.mode === "unprotected") {
    const saved = parseWindowsDacl(access.acl);
    const actual = parseWindowsDacl(result.dacl);
    if (saved && actual && !saved.isNull && !actual.isProtected && !actual.isNull &&
        actual.explicitAces.join("") === saved.explicitAces.join("") &&
        actual.inheritedAces.join("") !== saved.inheritedAces.join("")) {
      throw new Error(`The inherited access rules on ${file} differ from the rules its folder now supplies. To use the folder’s current rules, reset inheritance on the file and try again.`);
    }
  }
  throw new Error(`Packdeck could not verify preserved permissions, owner, or access rules on ${file}`);
}

export const settingsAclOps = {
  timeoutMs: ACL_HELPER_TIMEOUT_MS,
  startupTimeoutMs: 45_000,
  windowsHelper: windowsSecurityBackendCommand,
  windowsClmRead: undefined as ((targets: string[]) => { file: string; args: string[]; env: NodeJS.ProcessEnv }) | undefined,
  closeWindowsHelper: closeWindowsSecurityHelper,
  readAcl: (file: string): string | null =>
    HOST_PLATFORM === "linux" ? readLinuxAcl(file) :
    HOST_PLATFORM === "darwin" ? readDarwinParsed(file).canonical :
    HOST_PLATFORM === "win32" ? settingsAclOps.readWindowsSecurity([file])[0].dacl : null,
  readWindowsSecurity: readWindowsSecurityMany,
  currentWindowsSid: currentWindowsUserSid,
  resetNewFileAcl(file: string, target: string, links?: 1n | 2n): void {
    if (HOST_PLATFORM === "win32") resetWindowsNewFileAcl(file, target, links);
  },
  ensurePrivateStaging(sourceFile: string, target: string, identity: fs.BigIntStats, links?: 1n | 2n): void {
    const now = assertOwnedTemp(target, identity, `Packdeck could not verify private staging file for ${sourceFile}`, { expectZero: true, links });
    if (POSIX && (now.mode & 0o777n) !== 0o600n) throw new Error(`Packdeck could not verify private 0o600 staging permissions for ${sourceFile}`);
    if (HOST_PLATFORM === "darwin") ensureDarwinPrivateStaging(sourceFile, target);
    else if (HOST_PLATFORM === "win32") ensureWindowsPrivateStaging(sourceFile, target, links);
  },
  applyAcl(file: string, target: string, access: SettingsAccess, links?: 1n | 2n): void {
    if (HOST_PLATFORM === "linux") applyLinuxAcl(file, target, access);
    else if (HOST_PLATFORM === "darwin") applyDarwinAcl(file, target, access);
    else if (HOST_PLATFORM === "win32") applyWindowsAcl(file, target, access, links);
    else if (POSIX && access.mode !== undefined) fs.chmodSync(target, access.mode);
  },
};

// Restoring an unprotected Windows DACL merges the folder's current rules, which can include new readers.
// Verify that result while the copy is empty. Keep the original handle so a deny-write rule cannot force
// a second open after verification, or redirect the write to a different file.
export function createPrivateOwnedFile(
  sourceFile: string,
  targetPath: string,
  contents: string | Buffer,
  writeVia: "path" | "fd",
  checkFolder?: () => void,
  stage?: { anchor: string; expose: (owned: OwnedFileHandle) => boolean; cleanup: (checkFolder?: () => void) => void; conflictPath?: (error: unknown) => string },
  access?: SettingsAccess,
): OwnedFileHandle {
  const parent = path.dirname(targetPath);
  const parentStat = fs.statSync(parent, { bigint: true });
  const parentReal = fs.realpathSync.native(parent);
  const fd = fs.openSync(stage?.anchor ?? targetPath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW ?? 0), 0o600);
  let owned: OwnedFileHandle | undefined;
  let linked = false;
  let complete = false;
  try {
    let writable = targetPath;
    let links: 1n | 2n = 1n;
    try {
      const identity = fs.fstatSync(fd, { bigint: true });
      const handle: OwnedFileHandle = {
        identity, parentStat, parentReal,
        cleanup(overrideCheckFolder) {
          if (stage) stage.cleanup(overrideCheckFolder ?? checkFolder);
          else cleanupOwnedFile(parent, targetPath, parentStat, parentReal, identity, overrideCheckFolder ?? checkFolder, settingsCopyOwners(Number(identity.uid)), { expected: complete ? contents : undefined });
        },
      };
      owned = handle;
      linked = stage?.expose(handle) ?? false;
      if (POSIX) fs.fchmodSync(fd, 0o600);
      links = linked ? 2n : 1n;
      writable = stage && !linked ? stage.anchor : targetPath;
      settingsAclOps.ensurePrivateStaging(sourceFile, writable, identity, links);
      const changed = `Packdeck's private staging file for ${sourceFile} changed before writing bytes`;
      assertOwnedTemp(writable, identity, changed, { expectZero: true, links });
      if (stage && linked) assertOwnedTemp(stage.anchor, identity, `Packdeck's private witness for ${sourceFile} changed before writing bytes`, { expectZero: true, links });
      if (!POSIX && access) {
        applySettingsAccess(sourceFile, writable, access, links);
        assertOwnedTemp(writable, identity, changed, { expectZero: true, links });
        if (stage && linked) assertOwnedTemp(stage.anchor, identity, `Packdeck's private witness for ${sourceFile} changed before writing bytes`, { expectZero: true, links });
      }
      if (writeVia === "path" && POSIX) {
        fs.writeFileSync(writable, contents, { flag: "r+", flush: true });
        complete = true;
      } else {
        const opened = fs.fstatSync(fd, { bigint: true });
        if (!opened.isFile() || opened.nlink !== links || (identity.ino !== 0n && (opened.dev !== identity.dev || opened.ino !== identity.ino || opened.birthtimeNs !== identity.birthtimeNs))) {
          throw new Error(`Packdeck's private ${writeVia === "path" ? "staging" : "recovery"} file for ${sourceFile} changed before writing bytes`);
        }
        if (writeVia === "path") {
          fs.writeFileSync(fd, contents, { flag: "r+", flush: true });
          complete = true;
          fs.fsyncSync(fd);
        } else {
          const buf = typeof contents === "string" ? Buffer.from(contents, "utf8") : contents;
          for (let offset = 0; offset < buf.length; ) offset += fs.writeSync(fd, buf, offset, buf.length - offset);
          complete = true;
          fs.fsyncSync(fd);
        }
      }
    } finally { fs.closeSync(fd); }
    assertOwnedTemp(writable, owned.identity, `Packdeck's private staging file for ${sourceFile} changed after writing bytes`, { links });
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
  const isWindows = left.winOwner !== undefined || right.winOwner !== undefined;
  const aclEqual = left.acl === right.acl ||
    (isWindows && left.acl !== null && right.acl !== null && sameWindowsDacl(left.acl, right.acl));
  return left.uid === right.uid && left.gid === right.gid && left.mode === right.mode && aclEqual && ownerEqual;
}

export function applySettingsAccess(file: string, target: string, access: SettingsAccess, links?: 1n | 2n): void {
  preserveOwner(file, target, access);
  settingsAclOps.applyAcl(file, target, access, links);
}

export function verifySettingsAclExternal(file: string, expected: SettingsAccess): void {
  const actual = settingsAclOps.readAcl(file);
  const match = HOST_PLATFORM === "win32"
    ? actual !== null && expected.acl !== null && sameWindowsDacl(actual, expected.acl)
    : actual === expected.acl;
  if (!match) {
    throw new Error(`${file} changed permissions, owner, or access rules while Packdeck was preparing to write it`);
  }
}

// Durable recovery can run in a fresh process after a crash without a prior ctimeNs baseline, so Windows verifies
// both owner and DACL together in one batched call.
export function verifySettingsAclExternalMany(items: Array<{ file: string; expected: SettingsAccess; errorMessage: string; createError?: () => Error }>): void {
  if (items.length === 0) return;
  if (HOST_PLATFORM === "win32") {
    const results = settingsAclOps.readWindowsSecurity(items.map((item) => item.file));
    for (let i = 0; i < items.length; i++) {
      const { expected, errorMessage, createError } = items[i];
      if (expected.acl === null || !sameWindowsDacl(results[i].dacl, expected.acl) || (expected.winOwner !== undefined && !sameWindowsPrincipal(results[i].owner, expected.winOwner))) {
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
