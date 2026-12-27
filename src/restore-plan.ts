// What Restore does, told by Restore itself. A listing runs the same steps as a real Restore with every write left out,
// so the two decide by the same code; a step that would write tells this what it would have left instead.
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { RESTORE_GROUPS, type RestoreChange, type RestoreGroup, type RestorePlan } from "./restore-groups.ts";

export { RESTORE_GROUPS, type RestoreChange, type RestoreGroup, type RestorePlan };

export class RestoreRun {
  readonly changes: RestoreChange[] = [];
  readonly dry: boolean;
  private readonly seen = new Set<string>();
  // What a listing's left-out writes would have left in each file, null for one removed, so a later step that edits the
  // same file starts from what it would in a real Restore.
  private readonly files = new Map<string, string | null>();

  // Settings files whose record a listing emptied while another record still named them.
  private readonly waiting = new Set<string>();

  constructor(dry: boolean) {
    this.dry = dry;
  }

  note(group: RestoreGroup, name: string, file?: string, reason?: string): void {
    const change: RestoreChange = { group, name, ...(file === undefined ? {} : { file }), ...(reason === undefined ? {} : { reason }) };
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

  plan(): RestorePlan {
    return { changes: [...this.changes], sha256: createHash("sha256").update(JSON.stringify(this.changes)).digest("hex") };
  }
}

export class RestoreChanged extends Error {
  constructor() {
    super("What Restore would do has changed since that list, so it changed nothing.");
    this.name = "RestoreChanged";
  }
}

export function restorePlanLines(plan: RestorePlan): string[] {
  if (plan.changes.length === 0) return ["Restore has nothing to put back."];
  return Object.entries(RESTORE_GROUPS).flatMap(([group, title]) => {
    const items = plan.changes.filter((change) => change.group === group);
    if (items.length === 0) return [];
    return [`${title}:`, ...items.map((item) => `  ${item.name}${item.file === undefined ? "" : ` (${item.file})`}${item.reason === undefined ? "" : `: ${item.reason}`}`)];
  });
}
