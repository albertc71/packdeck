// Change sets a person's own coding agent staged with `packdeck plugins stage <file>`. Staging runs the plugin list's
// own check and keeps a set that passes as an agent-made record in staged-sets/, beside nothing else: the plugin list,
// the library, History and every agent's settings stay as they were. The record is a draft for the person: it shows on
// the Plugins view's change card, only the app's Apply (which carries the person mark and the digest of the check it
// showed) applies it, and Undo takes it back through History. No command applies a staged set.
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { checkedRecord } from "./change-plan.ts";
import type { PlanRecord } from "./conversation.ts";
import { DRAFT_LIFETIME_MS } from "./draft-lifecycle.ts";
import { resolvedPlace } from "./paths.ts";
import { checkWriteRoute } from "./plugin-writes.ts";
import { nothingLeftSince, parseChangeSet, type Applied, type ChangeSet, type Checked } from "./plugins.ts";
import { PackdeckError } from "./store.ts";
import { atomicWrite } from "./transaction.ts";

// waiting: undecided sets kept at once, so an agent in a loop cannot fill the folder; fileBytes: the staged file's text
// the card shows; lifetimeMs: a record goes this long after it was staged or decided, as an unsaved draft does.
export const STAGED_LIMITS = { waiting: 20, fileBytes: 64 * 1024, lifetimeMs: DRAFT_LIFETIME_MS };

export interface StagedSet {
  v: 1;
  id: string;
  at: string;
  // Staged through the command line, which an agent runs; the app never stages.
  agentMade: true;
  // The file's own name and text as the agent wrote it, shown folded on the card.
  name: string;
  file: string;
  set: ChangeSet;
  // The check at staging; the card shows a fresh one, and Apply binds to that.
  checked: PlanRecord["checked"];
  decision?: "applied" | "undone" | "unconfirmed";
  decidedAt?: string;
  history?: string;
}

const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function stagedDir(home: string): string {
  return path.join(home, "staged-sets");
}

function plainStagedDir(configuredHome: string): string {
  const base = resolvedPlace(configuredHome);
  if (base === null) throw new PackdeckError(`${configuredHome} is reached through a link or could not be checked`, "REFUSED");
  const dir = stagedDir(base);
  const info = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (info && (!info.isDirectory() || info.isSymbolicLink())) throw new PackdeckError(`${dir} is not a plain directory`, "REFUSED");
  checkWriteRoute(path.join(dir, ".entry"));
  return dir;
}

function plainRecordPath(dir: string, id: unknown): string {
  if (typeof id !== "string" || !ID.test(id)) throw new PackdeckError("invalid staged set id", "INVALID_USAGE");
  const file = path.join(dir, `${id}.json`);
  checkWriteRoute(file);
  const info = fs.lstatSync(file, { throwIfNoEntry: false });
  if (info && !info.isFile()) throw new PackdeckError(`${file} is not a plain file`, "REFUSED");
  return file;
}

const isTime = (value: unknown): value is string => typeof value === "string" && !Number.isNaN(Date.parse(value));

// The kept check as checkedRecord writes it, so the card can draw it.
function isChecked(value: unknown): value is StagedSet["checked"] {
  if (!value || typeof value !== "object") return false;
  const checked = value as Partial<StagedSet["checked"]>;
  return typeof checked.ok === "boolean" && typeof checked.touchesSettings === "boolean"
    && Array.isArray(checked.steps) && checked.steps.every((step) => typeof step === "string")
    && Array.isArray(checked.refusals) && checked.refusals.every((item) => !!item && typeof item === "object" && Number.isInteger(item.n) && typeof item.text === "string")
    && (checked.note === undefined || typeof checked.note === "string");
}

function asRecord(value: unknown): StagedSet | null {
  if (!value || typeof value !== "object") return null;
  const item = value as Partial<StagedSet>;
  if (item.v !== 1 || typeof item.id !== "string" || !ID.test(item.id) || !isTime(item.at)) return null;
  if (item.agentMade !== true || typeof item.name !== "string" || typeof item.file !== "string" || !isChecked(item.checked)) return null;
  if (item.decision !== undefined && !["applied", "undone", "unconfirmed"].includes(item.decision)) return null;
  // A decided record has its time, which its lifetime counts from; an applied one names its History entry.
  if (item.decision !== undefined ? !isTime(item.decidedAt) : item.decidedAt !== undefined) return null;
  if (item.history !== undefined && typeof item.history !== "string") return null;
  try {
    // The set is read through the list's own parser, so a hand-edited record cannot hold what a staged file could not.
    return { ...(item as StagedSet), set: parseChangeSet(item.set) };
  } catch {
    return null;
  }
}

function lastChange(record: StagedSet): number {
  return Date.parse(record.decidedAt ?? record.at);
}

function save(home: string, record: StagedSet): void {
  const dir = plainStagedDir(home);
  fs.mkdirSync(dir, { recursive: true });
  const file = plainRecordPath(dir, record.id);
  atomicWrite(file, JSON.stringify(record, null, 2) + "\n", () => {
    plainRecordPath(plainStagedDir(home), record.id);
  });
}

// Every staged set still in its lifetime, newest first. Expired records, and files this version cannot read once they
// are as old, are removed here, so an expired set is never shown or applied. Only plain files count: a link or a
// folder in the staged sets' folder is neither read, followed nor removed.
export function listStaged(home: string, now = Date.now()): StagedSet[] {
  const dir = plainStagedDir(home);
  let names: string[];
  try { names = fs.readdirSync(dir); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const kept: StagedSet[] = [];
  for (const name of names) {
    if (!name.endsWith(".json") || name.startsWith(".")) continue;
    const file = path.join(dir, name);
    const entry = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!entry?.isFile()) continue;
    let record: StagedSet | null = null;
    try { record = asRecord(JSON.parse(fs.readFileSync(file, "utf8"))); } catch { /* read as unreadable below */ }
    const changed = record ? lastChange(record) : entry.mtimeMs;
    if (now - changed > STAGED_LIMITS.lifetimeMs) {
      plainStagedDir(home);
      fs.rmSync(file, { force: true });
      continue;
    }
    if (record && name === `${record.id}.json`) kept.push(record);
  }
  return kept.sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
}

export function readStaged(home: string, id: unknown, now = Date.now()): StagedSet {
  if (typeof id !== "string" || !ID.test(id)) throw new PackdeckError("invalid staged set id", "INVALID_USAGE");
  const dir = plainStagedDir(home);
  const found = listStaged(home, now).find((record) => record.id === id);
  if (!found) throw new PackdeckError("no such staged set; it was discarded, closed or expired", "NOT_FOUND");
  const file = plainRecordPath(dir, id);
  if (!fs.existsSync(file)) throw new PackdeckError("no such staged set; it was discarded, closed or expired", "NOT_FOUND");
  return found;
}

// Refuses a file over the size limit, or a stage beyond the waiting limit, before the file is read as a set or any
// logo link in it is fetched; stageSet asks again just before it saves.
export function assertStageRoom(home: string, file: string, now = Date.now()): void {
  if (Buffer.byteLength(file, "utf8") > STAGED_LIMITS.fileBytes) throw new PackdeckError(`a staged change set file is at most ${STAGED_LIMITS.fileBytes / 1024} KB`, "INVALID_USAGE");
  const waiting = listStaged(home, now).filter((record) => record.decision === undefined).length;
  if (waiting >= STAGED_LIMITS.waiting) throw new PackdeckError(`${waiting} staged sets already wait in Packdeck's Plugins view; the person applies or discards one there before another is staged`, "CONFLICT");
}

// Only the app's Apply carries the person mark; anything else is refused before Packdeck takes its write lock.
export function assertPersonApply(input: { decision: unknown; person?: unknown }): void {
  if (input.decision === "apply" && input.person !== true) throw new PackdeckError("a staged set is applied only by the person's Apply in Packdeck's Plugins view", "REFUSED");
}

// Keeps a set whose check passed. A refused set keeps nothing, so the agent reads the refusal and stages a fixed file.
export function stageSet(home: string, input: { name: string; file: string; set: ChangeSet; checked: Checked }, now = Date.now()): StagedSet {
  const { name, file, set, checked } = input;
  assertStageRoom(home, file, now);
  if (!checked.ok) throw new PackdeckError(`the set is refused, so nothing was staged: ${checked.refusals.map((item) => `${item.n ? `operation ${item.n}: ` : ""}${item.text}`).join("; ")}`, "REFUSED");
  const record: StagedSet = { v: 1, id: randomUUID(), at: new Date(now).toISOString(), agentMade: true, name: path.basename(name), file, set, checked: checkedRecord(checked) };
  save(home, record);
  return record;
}

// Apply records that it started before the list changes, so an interrupted or unrecorded outcome never puts the same
// set back on the card as a new choice; an Apply that stopped and left nothing of the set puts the choice back. Discard
// removes the record and changes nothing else. Only the app passes person: the command line has no way to apply a staged set.
export function decideStaged(home: string, input: { id: unknown; decision: unknown; person?: unknown }, apply: (set: ChangeSet) => Applied, now = Date.now()): { staged?: StagedSet; applied?: Applied; warning?: string } {
  if (input.decision !== "apply" && input.decision !== "discard") throw new PackdeckError("choose Apply or Discard", "INVALID_USAGE");
  const found = readStaged(home, input.id, now);
  if (found.decision) throw new PackdeckError("you already chose what to do with this staged set", "CONFLICT");
  if (input.decision === "discard") {
    fs.rmSync(plainRecordPath(plainStagedDir(home), found.id), { force: true });
    return {};
  }
  assertPersonApply(input);
  const nothingLeft = nothingLeftSince(home);
  const started: StagedSet = { ...found, decision: "unconfirmed", decidedAt: new Date(now).toISOString() };
  save(home, started);
  let applied: Applied;
  try {
    applied = apply(found.set);
  } catch (error) {
    // A choice that could not be put back stays unconfirmed on disk, so the card is told the same.
    let back = nothingLeft();
    if (back) try { save(home, found); } catch { back = false; }
    if (back) throw error;
    const message = error instanceof Error ? error.message : String(error);
    return { staged: started, warning: `Packdeck could not confirm that the set was applied. Check its History. ${message}` };
  }
  const staged: StagedSet = { ...started, decision: "applied", history: applied.id };
  try {
    save(home, staged);
    return { staged, applied };
  } catch {
    return { staged: started, applied, warning: "Packdeck applied the set but could not record it on its card; Undo it from History." };
  }
}

// Undo takes back the History entry this set's Apply made, and only while it is still the newest.
export function undoStaged<T>(home: string, input: { id: unknown }, undo: (history: string) => T, now = Date.now()): { staged: StagedSet; undone: T; warning?: string } {
  const found = readStaged(home, input.id, now);
  if (found.decision !== "applied" || !found.history) throw new PackdeckError("only an applied staged set can be undone", "REFUSED");
  const undone = undo(found.history);
  const staged: StagedSet = { ...found, decision: "undone", decidedAt: new Date(now).toISOString() };
  try {
    save(home, staged);
    return { staged, undone };
  } catch {
    return { staged: found, undone, warning: "Packdeck undid the set but could not record it on its card." };
  }
}

// Takes a decided set off the card; an applied one stays in History with its Undo.
export function closeStaged(home: string, input: { id: unknown }, now = Date.now()): void {
  const found = readStaged(home, input.id, now);
  if (!found.decision) throw new PackdeckError("apply or discard this staged set first", "REFUSED");
  fs.rmSync(plainRecordPath(plainStagedDir(home), found.id), { force: true });
}
