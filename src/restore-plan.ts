// What Restore does, told by Restore itself. A listing runs the same steps as a real Restore with every write left out,
// so the two decide by the same code; a step that would write tells this what it would have left instead.
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { RESTORE_GROUPS, type RestoreChange, type RestoreGroup, type RestorePlan } from "./restore-groups.ts";
import { appendRestoreOther, briefly, summarizeRestoreLeftovers, type RestoreLeftoverDetail, type RestoreLeftoverEntry, type RestoreLeftoverObserved } from "./restore-leftovers.ts";

export { RESTORE_GROUPS, type RestoreChange, type RestoreGroup, type RestorePlan };
export { appendRestoreOther, type RestoreLeftoverDetail, type RestoreLeftoverEntry, type RestoreLeftoverObserved };

export class RestoreRun {
  readonly changes: RestoreChange[] = [];
  readonly dry: boolean;
  private readonly seen = new Set<string>();
  // What a listing's left-out writes would have left in each file, null for one removed, so a later step that edits the
  // same file starts from what it would in a real Restore.
  private readonly files = new Map<string, string | null>();

  // Settings files whose record a listing emptied while another record still named them.
  private readonly waiting = new Set<string>();
  // Leftovers observed during a real Restore, kept apart from dry-run listing state so sha256 never depends on them.
  private readonly leftoverEntries: RestoreLeftoverEntry[] = [];
  private readonly coveredNotices = new Set<string>();
  private readonly caches = new Set<string>();
  readonly copyAliases = new Map<string, string>();
  private auditFailed = false;

  constructor(dry: boolean) {
    this.dry = dry;
  }

  leftover(entry: RestoreLeftoverEntry, notice?: string): void {
    if (this.dry) return;
    if (entry.kind === "claude-cache") this.caches.add(entry.folder);
    this.leftoverEntries.push(entry);
    if (notice !== undefined) this.coveredNotices.add(notice);
  }

  // A skills-only version has no part findings but is still a copy in a cache Restore reported.
  cacheEntry(cache: string, entry: RestoreLeftoverEntry): void {
    if (this.caches.has(cache)) this.leftover(entry);
  }

  copyName(folder: string): string {
    return this.copyAliases.get(folder) ?? folder;
  }

  coverNotice(notice: string): void {
    if (this.dry) return;
    this.coveredNotices.add(notice);
  }

  markAuditFailed(): void {
    if (this.dry) return;
    this.auditFailed = true;
  }

  rewriteNotice(before: string, after: string): void {
    if (this.dry || before === after || !this.coveredNotices.has(before)) return;
    this.coveredNotices.delete(before);
    this.coveredNotices.add(after);
  }

  leftovers(details: readonly string[], baseHeadline?: string, ignoreOther?: ReadonlySet<string>): RestoreLeftoverDetail | undefined {
    if (this.dry) return undefined;
    const other = details.filter((line) => !this.coveredNotices.has(line) && !ignoreOther?.has(line));
    if (this.leftoverEntries.length === 0 && other.length === 0) return undefined;
    return summarizeRestoreLeftovers({
      // Inventory and custody refusals can predate the second probe. Keep notices in their original spelling.
      entries: this.copyAliases.size ? this.leftoverEntries.map((entry) => ({ ...entry, folder: this.copyName(entry.folder) })) : this.leftoverEntries,
      other,
      details,
      baseHeadline,
      auditFailed: this.auditFailed,
      sep: path.sep === "\\" ? "\\" : "/",
    });
  }

  note(group: RestoreGroup, name: string, file?: string, reason?: string): void {
    const change: RestoreChange = { group, name, ...(file === undefined ? {} : { file }), ...(reason === undefined ? {} : { reason: briefly(reason, file, path.sep === "\\" ? "\\" : "/") }) };
    const key = JSON.stringify(change);
    if (this.seen.has(key)) return;
    this.seen.add(key);
    this.changes.push(change);
  }

  exists(file: string): boolean {
    const held = this.files.get(path.resolve(file));
    return held === undefined ? fs.existsSync(file) : held !== null;
  }

  // Empty for a file that would be removed, so a later step does not fall back to what the disk still holds; undefined
  // for a file no left-out write touched.
  held(file: string): string | undefined {
    const held = this.files.get(path.resolve(file));
    return held === null ? "" : held;
  }

  leftOut(file: string, text: string | null): void {
    this.files.set(path.resolve(file), text);
  }

  waitFor(file: string): void {
    this.waiting.add(path.resolve(file));
  }

  waitsFor(file: string): boolean {
    return this.waiting.has(path.resolve(file));
  }

  // Whether a listing left a removal out here, for a step that looks at more of the disk than a file's text.
  removes(file: string): boolean {
    return this.files.get(path.resolve(file)) === null;
  }

  // The file each record a listing would drop names, once for each record.
  private readonly dropped: string[] = [];

  dropRecord(file: string): void {
    this.dropped.push(file);
  }

  // places, one for each record, without those whose record a listing would drop.
  recordsLeft(places: string[]): string[] {
    const left = [...places];
    for (const file of this.dropped) {
      const at = left.indexOf(file);
      if (at >= 0) left.splice(at, 1);
    }
    return left;
  }

  plan(): RestorePlan {
    return { changes: [...this.changes], sha256: createHash("sha256").update(JSON.stringify(this.changes)).digest("hex") };
  }
}

export class RestoreChanged extends Error {
  // done names what Restore had already changed when it found the list no longer held.
  constructor(done: string[] = []) {
    super(done.length === 0
      ? "What Restore would do has changed since that list, so it changed nothing."
      : `What Restore would do has changed since that list, so it put nothing back. Before it found that, it ${done.join(" and ")}.`);
    this.name = "RestoreChanged";
  }
}

export function withRestoreDetail<T extends Error>(error: T, detail: RestoreLeftoverDetail | undefined): T {
  if (detail !== undefined) (error as T & { detail?: RestoreLeftoverDetail }).detail = detail;
  return error;
}

export function restorePlanLines(plan: RestorePlan): string[] {
  if (plan.changes.length === 0) return ["Restore has nothing to put back."];
  return Object.entries(RESTORE_GROUPS).flatMap(([group, title]) => {
    const items = plan.changes.filter((change) => change.group === group);
    if (items.length === 0) return [];
    return [`${title}:`, ...items.map((item) => `  ${item.name}${item.file === undefined ? "" : ` (${item.file})`}${item.reason === undefined ? "" : `: ${item.reason}`}`)];
  });
}
