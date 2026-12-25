import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { checkWriteRoute, ensurePluginDirectory, heldIn, heldLink, preparePluginCopy, replacePluginPath, writeDigest } from "./plugin-writes.ts";
import { removeTree } from "./remove-tree.ts";
import { createPrivateOwnedFile, type SettingsAccess } from "./settings-access.ts";
import { atomicRemoveSettings, atomicWriteSettings } from "./transaction.ts";

export interface Target {
  path: string;
  // Undo never restores the approval ledger, so a yes taken back stays taken back.
  undo?: boolean;
  journal?: boolean;
  backups?: boolean;
  agentSettings?: "codex" | "antigravity";
  settingsFile?: true;
  allowsLink?: boolean;
  pack?: string;
  addedRoot?: boolean;
  releasedRoot?: boolean;
  existingQuarantine?: string[];
  existingSwitches?: string[];
  consent?: boolean;
  // A folder Packdeck published for Grok Build, copied from the generated plugin of the same name.
  grokCopy?: boolean;
}

export interface Saved extends Target {
  before: string;
  after?: string;
  beforeJournal?: string;
  afterJournal?: string;
  beforeAccess?: SettingsAccess;
  link?: string;
}

const ABSENT = "-";
export const digest = writeDigest;
export const savedCopy = (folder: string, item: Target, index: number) => path.join(folder, item.consent ? "generated" : String(index));
const bytesDigest = (bytes: Buffer) => `f:${createHash("sha256").update(bytes).digest("hex")}`;
const HOST_PLATFORM = process.platform;

function isValidSettingsAccess(access: unknown): access is SettingsAccess {
  if (typeof access !== "object" || access === null) return false;
  const candidate = access as Partial<SettingsAccess>;
  if (candidate.acl !== null && typeof candidate.acl !== "string") return false;
  if (candidate.uid !== undefined && !Number.isSafeInteger(candidate.uid)) return false;
  if (candidate.gid !== undefined && !Number.isSafeInteger(candidate.gid)) return false;
  if (candidate.mode !== undefined && (!Number.isSafeInteger(candidate.mode) || candidate.mode < 0 || candidate.mode > 0o777)) return false;
  if (candidate.winOwner !== undefined && typeof candidate.winOwner !== "string") return false;
  if (HOST_PLATFORM === "win32") return typeof candidate.acl === "string" && typeof candidate.winOwner === "string";
  return candidate.uid !== undefined && candidate.gid !== undefined && candidate.mode !== undefined;
}

function isUnder(base: string, target: string): boolean {
  const rel = process.platform === "win32"
    ? path.relative(base.toLowerCase(), target.toLowerCase())
    : path.relative(base, target);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

function insideFolder(root: string, file: string): boolean {
  const rawRoot = path.resolve(root);
  const rawFile = path.resolve(file);
  if (isUnder(rawRoot, rawFile)) return true;
  try {
    const realRoot = fs.realpathSync.native(rawRoot);
    if (isUnder(realRoot, rawFile)) return true;
    const parent = path.dirname(rawFile);
    if (fs.existsSync(parent)) return isUnder(realRoot, path.join(fs.realpathSync.native(parent), path.basename(rawFile)));
  } catch { /* fall through */ }
  return false;
}

// Identifies agent settings targets explicitly (settingsFile/agentSettings) and also recognizes legacy
// plugin-history entries recorded before settingsFile existed (plain files outside Packdeck's home folder).
export function isSettingsTarget(target: Target | Saved, home?: string): boolean {
  if (target.settingsFile || target.agentSettings !== undefined) return true;
  if (home === undefined) return false;
  if (target.journal || target.backups || target.consent || target.grokCopy || target.pack !== undefined || target.allowsLink) return false;
  const saved = target as Partial<Saved>;
  const isFileHistory = Boolean(saved.before?.startsWith("f:") || saved.after?.startsWith("f:"));
  return isFileHistory && !insideFolder(home, target.path);
}

export function capture(targets: Target[], folder: string): Saved[] {
  checkWriteRoute(path.join(folder, "0"));
  fs.mkdirSync(folder, { recursive: true });
  return targets.map((target, index) => {
    checkWriteRoute(target.path);
    const before = digest(target.path);
    const link = before.startsWith("l:") ? fs.readlinkSync(target.path) : undefined;
    if (link !== undefined && !target.allowsLink) throw new Error(`${target.path} is a link; Packdeck cannot keep a checked Undo copy`);
    if (before !== ABSENT && link === undefined) {
      const copy = savedCopy(folder, target, index);
      if (isSettingsTarget(target)) {
        const info = fs.lstatSync(target.path, { throwIfNoEntry: false });
        if (!info?.isFile()) throw new Error(`${target.path} is not a plain settings file`);
        const bytes = fs.readFileSync(target.path);
        if (bytesDigest(bytes) !== before) throw new Error(`${target.path} changed while Packdeck saved its Undo copy`);
        createPrivateOwnedFile(target.path, copy, bytes, "fd");
      } else {
        fs.cpSync(target.path, copy, { recursive: true, verbatimSymlinks: true });
      }
      if (digest(copy) !== before) throw new Error(`${target.path} changed while Packdeck saved its Undo copy`);
    }
    return { ...target, before, ...(link === undefined ? {} : { link }) };
  });
}

export function putBack(saved: Saved[], folder: string, skip: (item: Saved) => boolean, prepare?: (item: Saved, copy: string, staged: string) => string | undefined, confirm?: (item: Saved, replacement?: string) => void): void {
  saved.forEach((item, index) => {
    if (skip(item)) return;
    if (isSettingsTarget(item)) throw new Error(`${item.path} must be restored through settings-aware Undo`);
    const copy = savedCopy(folder, item, index);
    const check = () => {
      checkWriteRoute(item.path);
      if (digest(item.path) !== item.after) throw new Error(`${item.path} changed after this set`);
    };
    check();
    checkWriteRoute(copy);
    if (item.before !== ABSENT && item.link === undefined && digest(copy) !== item.before) throw new Error(`the saved copy of ${item.path} is gone or changed`);
    ensurePluginDirectory(path.dirname(item.path));
    const staged = path.join(path.dirname(item.path), `.packdeck-undo-${randomUUID()}`);
    try {
      const proposed = prepare?.(item, copy, staged);
      if (proposed === undefined && item.before !== ABSENT) {
        preparePluginCopy(staged, item.link !== undefined ? [heldLink(item.link)] : heldIn(copy));
        if (item.link !== undefined) fs.symlinkSync(item.link, staged, process.platform === "win32" ? "junction" : "dir");
        else fs.cpSync(copy, staged, { recursive: true, verbatimSymlinks: true });
        if (digest(staged) !== item.before) throw new Error(`the saved copy of ${item.path} changed while Undo prepared it`);
      }
      check();
      const replacement = proposed ?? (item.before === ABSENT ? undefined : staged);
      replacePluginPath(item.path, replacement, { expected: item.after, returnSource: proposed === copy, confirm: confirm && (() => confirm(item, replacement)) });
    } finally {
      removeTree(staged, true);
    }
  });
}

export function putBackSettings(
  saved: Saved[],
  folder: string,
  skip: (item: Saved) => boolean,
  prepare?: (item: Saved, copyBytes: Buffer | undefined) => Buffer | string | undefined,
  confirm?: (item: Saved, replacementText: string) => void,
): void {
  saved.forEach((item, index) => {
    if (skip(item)) return;
    const copy = savedCopy(folder, item, index);
    const check = () => {
      checkWriteRoute(item.path);
      if (digest(item.path) !== item.after) throw new Error(`${item.path} changed after this set`);
    };
    check();
    checkWriteRoute(copy);
    let copyBytes: Buffer | undefined;
    if (item.before !== ABSENT) {
      if (item.link !== undefined) throw new Error(`${item.path} is not a plain settings file`);
      const info = fs.lstatSync(copy, { throwIfNoEntry: false });
      if (!info?.isFile()) throw new Error(`the saved copy of ${item.path} is gone or changed`);
      copyBytes = fs.readFileSync(copy);
      if (bytesDigest(copyBytes) !== item.before) throw new Error(`the saved copy of ${item.path} is gone or changed`);
    }
    const proposed = prepare?.(item, copyBytes);
    const replacement = proposed !== undefined
      ? (typeof proposed === "string" ? Buffer.from(proposed, "utf8") : proposed)
      : copyBytes;
    const confirmTarget = () => {
      check();
      confirm?.(item, replacement === undefined ? "" : replacement.toString("utf8"));
    };
    if (replacement === undefined) {
      atomicRemoveSettings(item.path, { expected: item.after, confirm: confirmTarget });
      return;
    }
    if (bytesDigest(replacement) === item.after) {
      confirmTarget();
      return;
    }
    if (item.after === ABSENT && !isValidSettingsAccess(item.beforeAccess)) {
      throw new Error(`Packdeck is missing saved access rules to recreate ${item.path}`);
    }
    ensurePluginDirectory(path.dirname(item.path));
    atomicWriteSettings(item.path, replacement, {
      expected: item.after,
      confirm: confirmTarget,
      ...(item.after === ABSENT ? { restoreAccess: item.beforeAccess } : {}),
    });
  });
}
