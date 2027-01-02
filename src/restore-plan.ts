// What Restore does, told by Restore itself. A listing runs the same steps as a real Restore with every write left out,
// so the two decide by the same code; a step that would write tells this what it would have left instead.
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { HARNESSES, agentName, loadsSkillAt } from "./harness-registry.ts";
import { resolvedPlace, resolveHarnessHomes, sameSpelling } from "./paths.ts";
import { RESTORE_GROUPS, restoreUntouchedSentence, type RestoreChange, type RestoreGroup, type RestorePlan, type RestoreScope, type RestoreUntouched } from "./restore-groups.ts";
import { appendRestoreOther, briefly, summarizeRestoreLeftovers, type RestoreLeftoverDetail, type RestoreLeftoverEntry, type RestoreLeftoverObserved } from "./restore-leftovers.ts";
import { PackdeckError } from "./errors.ts";
import type { FileJournal, HarnessId, Homes, QuarantineEntry, SkillRoot, StateFile } from "./types.ts";

export { RESTORE_GROUPS, restoreUntouchedSentence, type RestoreChange, type RestoreGroup, type RestorePlan, type RestoreScope, type RestoreUntouched };
export { appendRestoreOther, type RestoreLeftoverDetail, type RestoreLeftoverEntry, type RestoreLeftoverObserved };

export const ALL_RESTORE_SCOPE: RestoreScope = { kind: "all" };

const VALID_RESTORE_AGENTS = HARNESSES.filter((spec) => spec.id !== "custom").map((spec) => spec.id);

export function normalizeRestoreScope(scope?: RestoreScope, registered?: ReadonlyMap<string, string>): RestoreScope {
  if (scope === undefined || scope?.kind === "all") return ALL_RESTORE_SCOPE;
  if (scope?.kind === "switched-off") return { kind: "switched-off" };
  if (scope?.kind === "agent" && typeof scope.agent === "string") {
    const agent = scope.agent.trim();
    const ids = new Set([...VALID_RESTORE_AGENTS, ...(registered?.keys() ?? [])]);
    if (!ids.has(agent)) throw new PackdeckError(`Unknown agent "${scope.agent}". Choose one of: ${[...ids].join(", ")}.`, "INVALID_USAGE");
    return { kind: "agent", agent };
  }
  throw new PackdeckError("Restore scope must be all, switched-off, or a known agent id.", "INVALID_USAGE");
}

export function restoreScopeCliArgs(scope?: RestoreScope): string[] {
  if (!scope || scope.kind === "all") return [];
  if (scope.kind === "switched-off") return ["--switched-off"];
  return ["--agent", scope.agent];
}

export function rootOwnerAgent(rootId: string): HarnessId | null {
  const owners = HARNESSES.filter((spec) => spec.own.includes(rootId));
  return owners.length === 1 ? owners[0].id : null;
}

// The requester of a folder move is not its owner. Count paused readers too: they see the folder when they resume.
export function quarantineOwnerAgent(entry: QuarantineEntry, roots: SkillRoot[]): HarnessId | null {
  const root = roots.find((item) => item.id === entry.rootId);
  if (!root || normPlace(path.resolve(root.path, entry.relativePath)) !== normPlace(entry.originalPath)) return null;
  const destination = resolvedPlace(entry.originalPath);
  if (!destination) return null;
  const readers = new Set(roots.flatMap((item) => {
    const dir = resolvedPlace(item.path);
    if (!dir || !isSameOrInside(destination, dir)) return [];
    return (item.harnesses ?? []).filter((id) => loadsSkillAt(id, item.id, path.relative(dir, destination)));
  }));
  return readers.size === 1 ? [...readers][0] : null;
}

// Both the saved readers and the readers at the current destination must permit this return.
export function exclusiveOwner(entry: { harness?: HarnessId; harnesses?: HarnessId[]; rootId: string }, readers: Set<HarnessId>): HarnessId | null {
  const owner = rootOwnerAgent(entry.rootId) ?? entry.harness ?? entry.harnesses?.[0];
  if (!owner || entry.harnesses?.some((id) => id !== owner)) return null;
  return readers.size === 1 && readers.has(owner) ? owner : null;
}

function normPlace(target: string): string {
  return sameSpelling(path.resolve(target));
}

function isSameOrInside(target: string, folder: string): boolean {
  const a = normPlace(target);
  const b = normPlace(folder);
  const prefix = b.endsWith(path.sep) ? b : b + path.sep;
  return a === b || a.startsWith(prefix);
}

export function pathOwnerAgent(fileOrFolder: string, homes: Homes): HarnessId | null {
  const resolved = resolveHarnessHomes(homes);
  const target = normPlace(fileOrFolder);
  if (target === normPlace(path.join(resolved.userHome, ".claude.json"))) return "claude";
  const roots: Array<{ agent: HarnessId; dir: string }> = [
    { agent: "claude", dir: resolved.claude },
    { agent: "codex", dir: resolved.codex },
    { agent: "antigravity", dir: resolved.gemini },
    { agent: "grok", dir: resolved.grok },
    { agent: "pi", dir: resolved.pi },
    { agent: "opencode", dir: resolved.opencode },
    { agent: "copilot", dir: resolved.copilot },
    { agent: "kimi", dir: resolved.kimi },
    { agent: "kimi", dir: resolved.kimiCode },
    { agent: "cursor", dir: resolved.cursor },
    { agent: "gemini-cli", dir: resolved.geminiCli },
  ];
  // Match longest prefix first so ~/.gemini/config (antigravity) wins over ~/.gemini (gemini-cli).
  roots.sort((a, b) => normPlace(b.dir).length - normPlace(a.dir).length);
  for (const { agent, dir } of roots) {
    if (isSameOrInside(fileOrFolder, dir)) return agent;
  }
  return null;
}

export function settingsNames(home: string, primary: string): string[] {
  if (home === "gemini") return [primary, "config.json", "hooks.json"];
  if (home === "grok") return [primary, "disabled-hooks"];
  return [primary];
}

// A home can move, be shared or be reassigned. The agent saved on the record counts wherever its home is now, together
// with every agent whose exact settings destination is this file, native hook files and the previous plugin homes on
// record included. If two agents are left neither may take the file alone.
export function journalAgents(journal: FileJournal, homes: Homes, state: StateFile): HarnessId[] {
  const resolved = resolveHarnessHomes(homes);
  const file = normPlace(journal.path);
  return HARNESSES.flatMap(({ id, settings }) => {
    if (!settings) return [];
    if (id === journal.agent) return [id];
    const { home } = settings;
    // The writer resolves the current parent once. Prior homes already name the places written then.
    const current = resolvedPlace(resolved[home]);
    const roots = [...(current ? [current] : []), ...(home === "pi" ? [] : state.agentHomes?.[home] ?? [])];
    const names = settingsNames(home, settings.file);
    if (!roots.some((dir) => names.some((name) => file === normPlace(path.join(dir, name))))) return [];
    return [id];
  });
}

export function journalOwnerAgent(journal: FileJournal, homes: Homes, state: StateFile): HarnessId | null {
  const agents = journalAgents(journal, homes, state);
  if (journal.codexInstalls !== undefined && agents[0] !== "codex") return null;
  return agents.length === 1 ? agents[0] : null;
}

export class RestoreRun {
  readonly changes: RestoreChange[] = [];
  readonly dry: boolean;
  readonly scope: RestoreScope;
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
  // What the sha256 covers beyond the rows, where a row shows only part of a saved record.
  private readonly covered: string[][] = [];

  // Only the engine knows an added agent's name, so it says what this Restore put back.
  private readonly restored: string | undefined;

  constructor(dry: boolean, scope: RestoreScope = ALL_RESTORE_SCOPE, restored?: string) {
    this.dry = dry;
    this.scope = scope;
    this.restored = restored;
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
      restored: this.restored,
      yesKept: this.scope.kind !== "all",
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

  cover(...identity: string[]): void {
    this.covered.push(identity);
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

  plan(extra?: { agents?: HarnessId[]; untouched?: RestoreUntouched }): RestorePlan {
    // Bind scope into the digest so a hash listed under one scope cannot authorize a different scope.
    const sha256 = createHash("sha256").update(JSON.stringify({ scope: this.scope, changes: this.changes, covered: this.covered })).digest("hex");
    return {
      changes: [...this.changes],
      sha256,
      scope: this.scope,
      ...(extra?.agents === undefined ? {} : { agents: extra.agents }),
      ...(extra?.untouched === undefined ? {} : { untouched: extra.untouched }),
    };
  }
}

export class RestoreChanged extends PackdeckError {
  // done names what Restore had already changed when it found the list no longer held.
  constructor(done: string[] = []) {
    super(
      done.length === 0
        ? "What Restore would do has changed since that list, so it changed nothing."
        : `What Restore would do has changed since that list, so it put nothing back. Before it found that, it ${done.join(" and ")}.`,
      "CONFLICT",
    );
    this.name = "RestoreChanged";
  }
}

export function withRestoreDetail<T extends Error>(error: T, detail: RestoreLeftoverDetail | undefined): T {
  if (detail !== undefined) (error as T & { detail?: RestoreLeftoverDetail }).detail = detail;
  return error;
}

export function restorePlanLines(plan: RestorePlan, nameOf: (id: HarnessId) => string = agentName): string[] {
  if (plan.changes.length === 0) {
    if (plan.scope?.kind === "switched-off") return ["No switched-off items to put back."];
    if (plan.scope?.kind === "agent") return [`Restore has nothing to put back for ${nameOf(plan.scope.agent)}.`];
    return ["Restore has nothing to put back."];
  }
  const lines = Object.entries(RESTORE_GROUPS).flatMap(([group, title]) => {
    const items = plan.changes.filter((change) => change.group === group);
    if (items.length === 0) return [];
    return [`${title}:`, ...items.map((item) => `  ${item.name}${item.file === undefined ? "" : ` (${item.file})`}${item.reason === undefined ? "" : `: ${item.reason}`}`)];
  });
  const untouched = restoreUntouchedSentence(plan);
  if (untouched) lines.push(untouched);
  return lines;
}
