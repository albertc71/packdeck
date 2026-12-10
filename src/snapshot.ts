// Exact copies of the files and folders a plugin set can change, so a set that fails, and an Undo, put back the very
// bytes that were there rather than running the opposite operations.
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { removeTree } from "./remove-tree.ts";
import type { StateFile } from "./types.ts";

export interface Target {
  path: string;
  // False for approvals.json: a failed set puts it back, but Undo never does, so a yes taken back stays taken back.
  undo?: boolean;
  // The settings journal: what it records as installed in an agent is kept when an older copy goes back.
  journal?: boolean;
  // The library folder of this pack.
  pack?: string;
  // Holds what a yes for a hook or tool server allowed to be written.
  consent?: boolean;
}

export interface Saved extends Target {
  // The digest before the set and, once it finished, after it. ABSENT for nothing there.
  before: string;
  after?: string;
  link?: string;
}

const ABSENT = "-";

function lstat(file: string): fs.Stats | null {
  try {
    return fs.lstatSync(file);
  } catch (error) {
    if (["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) return null;
    throw error;
  }
}

export function digest(file: string): string {
  const stat = lstat(file);
  if (!stat) return ABSENT;
  const hash = createHash("sha256");
  if (stat.isSymbolicLink()) return `l:${hash.update(fs.readlinkSync(file)).digest("hex")}`;
  if (!stat.isDirectory()) return `f:${hash.update(fs.readFileSync(file)).digest("hex")}`;
  for (const name of fs.readdirSync(file).sort()) hash.update(`${name}\0${digest(path.join(file, name))}\0`);
  return `d:${hash.digest("hex")}`;
}

// Copies each target into folder, by its position in the list.
export function capture(targets: Target[], folder: string): Saved[] {
  fs.mkdirSync(folder, { recursive: true });
  return targets.map((target, index) => {
    const before = digest(target.path);
    const link = before.startsWith("l:") ? fs.readlinkSync(target.path) : undefined;
    if (before !== ABSENT && link === undefined) fs.cpSync(target.path, path.join(folder, String(index)), { recursive: true, verbatimSymlinks: true });
    return { ...target, before, ...(link === undefined ? {} : { link }) };
  });
}

function remove(file: string): void {
  const stat = lstat(file);
  if (!stat) return;
  // A link is taken away itself, never followed into what it points at.
  if (stat.isSymbolicLink()) {
    try {
      fs.unlinkSync(file);
    } catch {
      fs.rmdirSync(file);
    }
  } else removeTree(file, true);
}

// Puts back what capture took. One that cannot be put back does not stop the others; the reasons are thrown together.
export function putBack(saved: Saved[], folder: string, skip: (item: Saved) => boolean = () => false): void {
  const trouble: string[] = [];
  saved.forEach((item, index) => {
    try {
      if (skip(item) || digest(item.path) === item.before) return;
      const copy = path.join(folder, String(index));
      if (item.journal) return putJournal(item.path, item.before === ABSENT ? null : fs.readFileSync(copy, "utf8"));
      // A file that stays a file is written in place, which keeps its permissions.
      if (item.before.startsWith("f:") && lstat(item.path)?.isFile()) return fs.writeFileSync(item.path, fs.readFileSync(copy));
      remove(item.path);
      if (item.before === ABSENT) return;
      fs.mkdirSync(path.dirname(item.path), { recursive: true });
      if (item.link !== undefined) fs.symlinkSync(item.link, item.path, process.platform === "win32" ? "junction" : null);
      else fs.cpSync(copy, item.path, { recursive: true, verbatimSymlinks: true });
    } catch (error) {
      trouble.push(`${item.path}: ${error instanceof Error ? error.message : String(error)}`);
    }
  });
  if (trouble.length) throw new Error(trouble.join("; "));
}

// The records of what Packdeck installed in an agent through that agent's own commands outlive an older journal:
// without them Restore could no longer remove those installs. With none to carry, the older bytes go back as they were.
function putJournal(file: string, before: string | null): void {
  let current: StateFile | null = null;
  try {
    current = JSON.parse(fs.readFileSync(file, "utf8")) as StateFile;
  } catch {
    current = null;
  }
  const state = before === null ? ({ version: 1, files: {}, takeovers: [] } as StateFile) : (JSON.parse(before) as StateFile);
  let carried = false;
  for (const [key, book] of Object.entries(current?.files ?? {})) {
    const installs = (book.codexInstalls ?? []).filter((id) => !state.files[key]?.codexInstalls?.includes(id));
    if (installs.length === 0) continue;
    const kept = (state.files[key] ??= { ...book, entries: [] });
    kept.codexInstalls = [...(kept.codexInstalls ?? []), ...installs];
    kept.codexCopies = { ...book.codexCopies, ...kept.codexCopies };
    carried = true;
  }
  for (const [key, copy] of Object.entries(current?.antigravityCopies ?? {})) {
    if (state.antigravityCopies?.[key]) continue;
    state.antigravityCopies = { ...state.antigravityCopies, [key]: copy };
    carried = true;
  }
  if (carried) fs.writeFileSync(file, JSON.stringify(state, null, 2) + "\n");
  else if (before === null) fs.rmSync(file, { force: true });
  else fs.writeFileSync(file, before);
}
