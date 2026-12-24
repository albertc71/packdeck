import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { checkWriteRoute, ensurePluginDirectory, heldIn, heldLink, preparePluginCopy, replacePluginPath, writeDigest } from "./plugin-writes.ts";
import { removeTree } from "./remove-tree.ts";

export interface Target {
  path: string;
  // Undo never restores the approval ledger, so a yes taken back stays taken back.
  undo?: boolean;
  journal?: boolean;
  backups?: boolean;
  agentSettings?: "codex" | "antigravity";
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
  link?: string;
}

const ABSENT = "-";
export const digest = writeDigest;
export const savedCopy = (folder: string, item: Target, index: number) => path.join(folder, item.consent ? "generated" : String(index));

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
      fs.cpSync(target.path, copy, { recursive: true, verbatimSymlinks: true });
      if (digest(copy) !== before) throw new Error(`${target.path} changed while Packdeck saved its Undo copy`);
    }
    return { ...target, before, ...(link === undefined ? {} : { link }) };
  });
}

export function putBack(saved: Saved[], folder: string, skip: (item: Saved) => boolean, prepare?: (item: Saved, copy: string, staged: string) => string | undefined, confirm?: (item: Saved, replacement?: string) => void): void {
  saved.forEach((item, index) => {
    if (skip(item)) return;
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
