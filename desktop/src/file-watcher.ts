// Bounded, debounced watcher for what a rebuild reads (src/rebuild-reads.ts), and for nothing else.
// Keeps open OS watcher handles within MAX_WATCHERS, except one more on macOS for as long as waitForMacStream takes, and
// disposes every handle and timer cleanly.
import fs from "node:fs";
import path from "node:path";
import { agentRegistry } from "../../src/agent-plugins.ts";
import { CREW_ID } from "../../src/crew-reader-contract.ts";
import { whileShowing } from "../../src/closed-folders.ts";
import { hookReads, oncePerFile } from "../../src/hooks.ts";
import { homesFromEnv, pluginSlug, withCustomSkillRoots } from "../../src/paths.ts";
import { loadPlugins, type Plugin } from "../../src/plugins.ts";
import { claudeServersDigest, rebuildReads, type RebuildReads } from "../../src/rebuild-reads.ts";
import { resolveLinks, spellOut, stepsBack } from "../../src/resolve-links.ts";
import { loadProfiles, loadSettings } from "../../src/store.ts";
import { MAX_PENDING_PATHS, type FsChangeEvent } from "./requests.ts";

// Every folder on the list for all agents at once is about 65; the rest is room for own folders, links and one
// for each profile that is on.
export const MAX_WATCHERS = 96;
export const DEFAULT_DEBOUNCE_MS = 250;
const CLAUDE_JSON_POLL_MS = 2000;

export type WatchHandle = {
  close(): void;
  unref?(): void;
};

export type WatchFactory = (
  dir: string,
  listener: (eventType: string, filename: string | Buffer | null) => void,
  onError: (error: NodeJS.ErrnoException) => void,
) => WatchHandle;

export type FileWatchApi = {
  watchFile(file: string, listener: () => void): () => void;
};

export type StatLike = {
  isDirectory(): boolean;
  isFile(): boolean;
  isSymbolicLink(): boolean;
  dev?: bigint | number;
  ino?: bigint | number;
  mode?: bigint | number;
  size?: bigint | number;
  mtimeNs?: bigint;
  ctimeNs?: bigint;
};

export type LiveWatcherOptions = {
  reads: () => RebuildReads;
  onChange: (event: FsChangeEvent) => void;
  onWarning?: (warning: string) => void;
  maxWatchers?: number;
  debounceMs?: number;
  watchDir?: WatchFactory;
  // For a platform whose handles open late: returns true once every open handle reports changes. Setting it also makes
  // the watcher compare folders with what it last saw, which only macOS needs.
  waitForStream?: (dir: string) => boolean;
  fileWatch?: FileWatchApi;
  lstat?: (target: string) => StatLike;
  realpath?: (target: string) => string;
  now?: () => number;
};

const IGNORED_NAMES = new Set([
  ".DS_Store",
  "Thumbs.db",
  ".git",
  "node_modules",
  ".trash",
  ".staging",
  "lock",
]);

const LIBRARY_TEMP_RE = /^\.(?:case|packdeck-directory)-/;

function isTempOrLockName(name: string): boolean {
  const lower = name.toLowerCase();
  if (IGNORED_NAMES.has(name)) return true;
  if (lower.startsWith("packdeck-job-")) return true;
  if (lower.endsWith(".lock") || lower.endsWith(".tmp") || /\.tmp\./i.test(lower)) return true;
  if (lower.endsWith(".swp") || lower.endsWith(".swo") || lower.endsWith(".part") || lower.endsWith("~")) return true;
  return false;
}

// In a folder whose every item counts, the names that are only a write in progress or a tool's own bookkeeping.
export function shouldIgnoreChange(filename: string): boolean {
  return isTempOrLockName(filename) || LIBRARY_TEMP_RE.test(filename);
}

// Events carry the disk's spelling of a name, which can differ from the one in settings by letter case or accent encoding.
const diskName = (name: string) => name.normalize().toLowerCase();

// One listed name in a folder: its spelling on the list, and the listed paths a change to it is reported as. A link on
// the list gives its target's folder such a name too. counts says which changes to it do.
type Listed = { name: string; reports: Set<string>; counts: Counts };
// itself: a folder or link only when it appears, goes or is replaced, because Windows also names a folder for every change
// inside it. there: a file only when it appears or goes. One name listed in several ways counts by the first of these.
const COUNTS = ["any", "itself", "there"] as const;
type Counts = (typeof COUNTS)[number];
// What counts in one real folder. every holds each path it is followed by when all its items count.
type Followed = { dir: string; dirs: Set<string>; names: Map<string, Listed>; every: Set<string> };

const MAX_LINKS = 8;

// Orders folders by priority: those that hold listed files, ~/.packdeck first, get handles before the rest, and what only
// a hook's script needs comes last, after the targets of every other link.
function followedFolders(reads: RebuildReads, disk: { lstat: (target: string) => StatLike; realpath: (target: string) => string; linksIn: (dir: string) => string[] }): Map<string, Followed & { stat: StatLike }> {
  // Many scripts share the folders above them, so the disk is asked once about each path, there or not.
  const look = { lstat: oncePerFile(disk.lstat), realpath: oncePerFile(disk.realpath), readlink: oncePerFile((link) => fs.readlinkSync(link)), linksIn: disk.linksIn };
  const found = new Map<string, Followed & { stat: StatLike }>();
  const follow = (dir: string) => {
    try {
      const own = look.lstat(dir);
      const real = look.realpath(dir);
      // A link is never handed to the system's watch; the folder it leads to is.
      const linked = own.isSymbolicLink();
      const stat = linked ? look.lstat(real) : own;
      if (!stat.isDirectory() || stat.isSymbolicLink()) return null;
      const folder = found.get(real) ?? { dir: linked ? real : dir, dirs: new Set<string>(), names: new Map<string, Listed>(), every: new Set<string>(), stat };
      found.set(real, folder);
      folder.dirs.add(dir);
      return folder;
    } catch {
      return null;
    }
  };
  const list = (dir: string, name: string, report: string, counts: Counts = "any") => {
    const names = follow(dir)?.names;
    if (!names) return false;
    const listed = names.get(diskName(name)) ?? { name, reports: new Set<string>(), counts };
    listed.reports.add(report);
    listed.counts = COUNTS.find((one) => one === listed.counts || one === counts)!;
    names.set(diskName(name), listed);
    return true;
  };
  // Each folder on the way to dir, itself first, with the one it is in. Nobody can make a folder in the root of a Mac's
  // disk, and a watch there would hear of every change on the computer.
  const wayTo = (dir: string) => {
    const way: Array<{ at: string; up: string }> = [];
    for (let at = dir, up = path.dirname(at); up !== at && !(process.platform === "darwin" && up === "/"); at = up, up = path.dirname(at)) way.push({ at, up });
    return way;
  };
  const visits = new Map<string, Map<string, number>>();
  const visit = (at: string, report: string, role: Counts | "ancestor", step: number) => {
    const seen = visits.get(report) ?? new Map<string, number>();
    visits.set(report, seen);
    const key = `${role}\0${at}`;
    // A missing step can restart a suffix already explored for this report; only a shorter route has more hops left.
    if ((seen.get(key) ?? Infinity) <= step) return false;
    seen.set(key, step);
    return true;
  };
  const listNearest = (dir: string, report: string, counts: Counts, step: number) => {
    const at = wayTo(dir).find(({ at, up }) => list(up, path.basename(at), report, "itself"))?.at;
    if (at && isLink(at)) followLink(at, report, counts, step);
  };
  const targetOf = (link: string, up: string, report: string, step: number): string | null => {
    const folder = look.realpath(up);
    const text = look.readlink(link);
    if (process.platform === "win32" || !stepsBack(text)) return path.resolve(folder, text);
    const target = spellOut(folder, text, (before) => {
      // Stepping back hides this part of the path from the final spelling, but repointing a link here changes the read.
      listLinksOnWay(before, report, step);
      try {
        const real = look.realpath(before);
        if (look.lstat(real).isDirectory()) return real;
      } catch (error) {
        // A cycle has no missing destination to follow. Its link entries above still report retargeting.
        if ((error as NodeJS.ErrnoException)?.code === "ELOOP") return undefined;
      }
      listNearest(before, report, "itself", step + 1);
      return undefined;
    });
    // If the system could not step back, normalizing this spelling would watch a file the link does not open.
    return stepsBack(target) ? null : target;
  };
  // Lists each link on the way to a folder, and on the way to what those lead to: one that is pointed elsewhere changes
  // what is found there, and nothing in the folder it led to says so.
  const listLinksOnWay = (dir: string, report: string, step: number) => {
    for (const { at, up } of wayTo(dir)) {
      if (!isLink(at) || !visit(at, report, "ancestor", step)) continue;
      list(up, path.basename(at), report, "itself");
      try {
        const target = targetOf(at, up, report, step);
        if (target !== null) listLinksOnWay(target, report, step);
      } catch { /* It went away; the next refresh looks again. */ }
    }
  };
  // Lists a file whose folder may not be there yet: then the first missing part of its path counts, and once that is made
  // the next refresh lists the part after it.
  const listAhead = (dir: string, name: string, report: string, counts: Counts = "any", step = 0) => {
    const listed = list(dir, name, report, counts);
    listLinksOnWay(dir, report, step);
    if (!listed) listNearest(dir, report, counts, step);
  };
  const isLink = (target: string) => {
    try { return look.lstat(target).isSymbolicLink(); } catch { return false; }
  };
  const leadsToFolder = (link: string) => {
    try { return look.lstat(look.realpath(link)).isDirectory(); } catch { return false; }
  };
  const followLink = (link: string, report: string, counts: Counts = "any", from = 0) => {
    let at = link;
    for (let step = from; step < MAX_LINKS && isLink(at); step++) {
      // The contents of a linked folder, such as a skill kept elsewhere, need Refresh like those of a plain one.
      if (step === 0 && leadsToFolder(at)) break;
      if (!visit(at, report, counts, step)) break;
      try {
        const target = targetOf(at, path.dirname(at), report, step);
        if (target === null) break;
        at = target;
      } catch {
        break;
      }
      listAhead(path.dirname(at), path.basename(at), report, counts, step + 1);
    }
  };

  for (const file of reads.files) list(path.dirname(file), path.basename(file), file);
  const links = [...reads.files];
  for (const dir of reads.folders) {
    const folder = follow(dir);
    if (!folder) continue;
    folder.every.add(dir);
    try {
      for (const name of look.linksIn(folder.dir)) if (!shouldIgnoreChange(name)) links.push(path.join(dir, name));
    } catch { /* An unreadable folder has no links to follow. */ }
  }
  for (const link of links) followLink(link, link);
  for (const file of reads.scripts) listAhead(path.dirname(file), path.basename(file), file);
  for (const file of reads.scripts) followLink(file, file);
  for (const file of reads.markers) {
    listAhead(path.dirname(file), path.basename(file), file, "there");
    followLink(file, file, "there");
  }
  // These parents are followed already, so this takes no handle.
  const parents = new Set([...reads.files, ...reads.scripts, ...reads.markers].map((file) => path.dirname(file)));
  for (const dir of new Set([...reads.folders, ...parents])) {
    if (parents.has(path.dirname(dir))) list(path.dirname(dir), path.basename(dir), dir, "itself");
  }
  return found;
}

function defaultWatchDir(
  dir: string,
  listener: (eventType: string, filename: string | Buffer | null) => void,
  onError: (error: NodeJS.ErrnoException) => void,
): WatchHandle {
  const watcher = fs.watch(dir, { persistent: false }, (eventType, filename) => listener(eventType, filename));
  watcher.on("error", (err) => onError(err as NodeJS.ErrnoException));
  return watcher;
}

// On macOS fs.watch returns before its handle reports anything: libuv rebuilds one FSEvents stream for all handles, on
// another thread, whenever one opens or closes. Closing a handle waits for that rebuild, so one extra handle, closed at
// once, is the wait, however busy the computer is.
function waitForMacStream(dir: string): boolean {
  try {
    fs.watch(dir, { persistent: false }).close();
    return true;
  } catch {
    return false;
  }
}

const defaultFileWatch: FileWatchApi = {
  watchFile(file, listener) {
    const handler = (curr: fs.Stats, prev: fs.Stats) => {
      if (curr.mtimeMs !== prev.mtimeMs || curr.size !== prev.size || curr.ino !== prev.ino) {
        listener();
      }
    };
    fs.watchFile(file, { persistent: false, interval: CLAUDE_JSON_POLL_MS }, handler);
    return () => fs.unwatchFile(file, handler);
  },
};

// The list for the homes the engine reads: the environment's, the person's own skill folders and those of added agents.
export function readsForWatchEnv(env: NodeJS.ProcessEnv, comparedPrograms?: ReadonlySet<string>): RebuildReads {
  let homes = homesFromEnv(env);
  try {
    homes = withCustomSkillRoots(homes, loadSettings(homes.packdeck).customSkillRoots ?? []);
  } catch { /* The engine answers with the reason; the files that would fix it are still followed. */ }
  let plugins: Plugin[] = [];
  let checked: string[] = [];
  try {
    plugins = loadPlugins(homes.packdeck).plugins;
    const registry = agentRegistry(homes, plugins);
    homes = registry.homes;
    checked = registry.specs.flatMap((spec) => spec.manifest ? [...spec.hooks ?? [], ...spec.agents ?? []] : []);
  } catch { /* The engine reads on without a broken plugin list too. */ }
  let hooks: Partial<ReturnType<typeof hookReads>> = {};
  try {
    hooks = whileShowing(() => hookReads(homes, homes.packdeck));
  } catch { /* The engine answers with the reason, and the file that would fix it is on the list by its own name. */ }
  if (comparedPrograms?.size) hooks.programLookups = [...new Set([...(hooks.programLookups ?? []), ...comparedPrograms])];
  let slugs: string[] = [];
  try {
    slugs = loadProfiles(homes.packdeck).filter(({ on }) => on).map(({ name }) => pluginSlug(name));
  } catch { /* The engine answers with the reason, and profiles.json is followed. */ }
  return rebuildReads(homes, { crew: plugins.some(({ id, enabled }) => id === CREW_ID && enabled), checked, ...hooks, slugs, searchPath: (env.PATH ?? "").split(path.delimiter).filter((folder) => path.isAbsolute(folder)) });
}

export function createLiveWatcher(options: LiveWatcherOptions) {
  const maxWatchers = Math.max(0, Math.floor(options.maxWatchers ?? MAX_WATCHERS));
  const debounceMs = Math.max(0, Math.floor(options.debounceMs ?? DEFAULT_DEBOUNCE_MS));
  const watchDir = options.watchDir ?? defaultWatchDir;
  const waitForStream = options.waitForStream ?? (process.platform === "darwin" && !options.watchDir ? waitForMacStream : null);
  const fileWatch = options.fileWatch ?? defaultFileWatch;
  const lstat = options.lstat ?? ((target: string) => fs.lstatSync(target, { bigint: true }));
  const realpath = options.realpath ?? ((target: string) => resolveLinks(target));
  const linksIn = (dir: string) => fs.readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isSymbolicLink()).map((entry) => entry.name);
  const now = options.now ?? (() => Date.now());

  const identityOf = (stat: StatLike): string | null => {
    if (stat.dev === undefined || stat.ino === undefined) return null;
    if (stat.ino === 0n || stat.ino === 0) return null;
    return `${stat.dev}:${stat.ino}`;
  };

  // seen holds the signature of each name when last looked at, and the folder's own under "".
  type Folder = Followed & { seen: Map<string, string> };
  const active = new Map<string, Folder & { handle: WatchHandle; identity: string | null }>();
  // The identity of each folder whose watch failed after it had opened, by real path.
  const failed = new Map<string, string | null>();
  const pending = new Set<string>();
  let unwatchClaudeJson: (() => void) | null = null;
  let watchedClaudeJson: string | null = null;
  let claudeServers: string | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let disposed = false;
  let started = false;
  let limited = false;
  let warnedCap = false;
  let warnedFatal = false;
  let fatalLimitHit = false;
  let rearmed = false;

  const emitCapWarning = (message: string) => {
    if (warnedCap) return;
    warnedCap = true;
    options.onWarning?.(message);
  };

  const emitFatalWarning = (message: string) => {
    if (warnedFatal) return;
    warnedFatal = true;
    options.onWarning?.(message);
  };

  const clearTimer = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };

  const flush = () => {
    timer = null;
    if (disposed || pending.size === 0) return;
    const paths = [...pending].sort();
    pending.clear();
    options.onChange({
      paths,
      at: now(),
      ...(limited ? { limited: true } : {}),
    });
  };

  const schedule = (changedPath: string) => {
    if (disposed) return;
    if (pending.size < MAX_PENDING_PATHS) pending.add(changedPath);
    if (timer !== null) clearTimeout(timer);
    timer = setTimeout(flush, debounceMs);
    timer.unref?.();
  };

  // Where every item of a folder counts, so does every change to one that is also listed by its name.
  const countsOf = (folder: Folder, name: string): Counts => {
    const counts = folder.names.get(diskName(name))?.counts ?? "any";
    return counts === "there" && folder.every.size > 0 ? "any" : counts;
  };

  // A folder counts by identity and mode alone: its times move with what is inside it, which fs.watch does not report.
  const signatureOf = (target: string): string => {
    try {
      const stat = lstat(target);
      const own = `${stat.dev}:${stat.ino}:${stat.mode}`;
      return stat.isDirectory() ? own : `${own}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
    } catch {
      return "";
    }
  };

  const changedSinceSeen = (folder: Folder, name: string): boolean => {
    const target = path.join(folder.dir, name);
    const signature = countsOf(folder, name) === "there" ? (fs.existsSync(target) ? "there" : "") : signatureOf(target);
    if (signature === (folder.seen.get(name) ?? "")) return false;
    if (signature) folder.seen.set(name, signature);
    else folder.seen.delete(name);
    return true;
  };

  // The list's own spelling of a name it holds, and the disk's for any other.
  const listedName = (folder: Folder, name: string) => folder.names.get(diskName(name))?.name ?? name;

  // The paths a change to this name is reported as; none when a rebuild does not read it.
  const reportsOf = (folder: Folder, name: string): string[] => [
    ...folder.names.get(diskName(name))?.reports ?? [],
    ...(shouldIgnoreChange(name) ? [] : [...folder.every].map((dir) => path.join(dir, name))),
  ];

  const scan = (folder: Folder): string[] => {
    let names: string[] = [];
    try {
      if (folder.every.size > 0) names = fs.readdirSync(folder.dir).map((name) => listedName(folder, name));
    } catch {
      // The folder went away, so everything seen in it now reads as removed.
    }
    return [...new Set(["", ...names, ...[...folder.names.values()].map(({ name }) => name), ...folder.seen.keys()])]
      .filter((name) => (name === "" || reportsOf(folder, name).length > 0) && changedSinceSeen(folder, name));
  };

  const reportName = (folder: Folder, name: string) => {
    for (const changed of name === "" ? folder.dirs : reportsOf(folder, name)) schedule(changed);
  };

  const reportDifferences = () => {
    for (const folder of active.values()) {
      for (const name of scan(folder)) reportName(folder, name);
    }
  };

  const onEvent = (real: string, filename: string | null) => {
    const folder = active.get(real);
    if (disposed || !folder) return;
    // A folder's own event carries no name, or the folder's.
    if (!filename || diskName(filename) === diskName(path.basename(folder.dir))) {
      // On macOS, under heavy activity, that one event can stand for changes anywhere below the folder, so other
      // watched folders are compared too.
      if (waitForStream) reportDifferences();
      else {
        // Windows can discard a full change buffer and report only the folder.
        reportName(folder, "");
        for (const { name, counts } of folder.names.values()) {
          if (counts === "any" || changedSinceSeen(folder, name)) reportName(folder, name);
        }
      }
      return;
    }
    const name = listedName(folder, filename);
    if (reportsOf(folder, name).length === 0) return;
    // FSEvents also delivers changes from shortly before watching began.
    if ((waitForStream || countsOf(folder, name) !== "any") && !changedSinceSeen(folder, name)) return;
    reportName(folder, name);
  };

  // A rebuilt stream drops what the old one had queued for every folder, not only the one that was re-armed.
  const rescan = () => {
    if (!waitForStream || !rearmed) return;
    rearmed = false;
    [...active.values()].some(({ dir }) => waitForStream(dir));
    reportDifferences();
  };

  const closeEntry = (real: string) => {
    const entry = active.get(real);
    if (!entry) return;
    active.delete(real);
    rearmed = true;
    try {
      entry.handle.close();
    } catch {
      // Handle may already be closed after a folder was removed or hit an OS error.
    }
  };

  const syncClaudeJson = (target: string) => {
    if (watchedClaudeJson === target) return;
    unwatchClaudeJson?.();
    watchedClaudeJson = target;
    claudeServers = claudeServersDigest(target);
    unwatchClaudeJson = fileWatch.watchFile(target, () => {
      const servers = claudeServersDigest(target);
      if (servers !== null && servers === claudeServers) return;
      claudeServers = servers;
      schedule(target);
    });
  };

  const reconcile = (starting = false) => {
    if (disposed || !started) return;
    const reads = options.reads();
    const desired = new Map<string, Followed & { identity: string | null }>();
    let droppedForCap = false;

    for (const [real, { stat, ...folder }] of followedFolders(reads, { lstat, realpath, linksIn })) {
      if (desired.size >= maxWatchers) {
        droppedForCap = true;
        break;
      }
      desired.set(real, { ...folder, identity: identityOf(stat) });
    }

    for (const existing of [...active.keys()]) {
      const next = desired.get(existing);
      const current = active.get(existing);
      if (!next || (current?.identity && next.identity && current.identity !== next.identity)) {
        closeEntry(existing);
        // Closing drops the queued event that says this folder was removed or replaced.
        if (waitForStream && current) reportName(current, "");
      } else if (current) {
        // Something new to follow in a folder that is already open, such as the target of a link made since.
        const gained = [...next.names.values()].filter(({ name, reports }) => [...reports].some((file) => !reportsOf(current, name).includes(file)));
        const gainedAll = [...next.every].filter((dir) => !current.every.has(dir));
        Object.assign(current, { dirs: next.dirs, names: next.names, every: next.every });
        for (const { name, reports } of gained) {
          if (waitForStream || countsOf(current, name) !== "any") changedSinceSeen(current, name);
          for (const file of reports) schedule(file);
        }
        if (gainedAll.length > 0) scan(current);
        for (const dir of gainedAll) schedule(dir);
      }
    }

    if (droppedForCap) {
      limited = true;
      emitCapWarning(`Live file watching is capped at ${maxWatchers} folders; some extra folders need manual Refresh.`);
    }

    if (fatalLimitHit) {
      syncClaudeJson(reads.claudeJson);
      return;
    }

    for (const [real, candidate] of desired) {
      if (active.has(real)) continue;
      if (active.size >= maxWatchers) {
        limited = true;
        break;
      }
      const folder: Folder = { dir: candidate.dir, dirs: candidate.dirs, names: candidate.names, every: candidate.every, seen: new Map() };
      if (waitForStream) scan(folder);
      else for (const { name } of folder.names.values()) if (countsOf(folder, name) !== "any") changedSinceSeen(folder, name);
      try {
        const handle = watchDir(
          candidate.dir,
          (_eventType, rawName) => onEvent(real, rawName === null || rawName === undefined ? null : String(rawName)),
          (error) => {
            closeEntry(real);
            failed.set(real, candidate.identity);
            const code = error?.code;
            if (code === "EMFILE" || code === "ENOSPC") {
              fatalLimitHit = true;
              limited = true;
              emitFatalWarning(`Live file watching paused new folders because the system watch limit was reached (${code}). Use Refresh for changes in paused folders.`);
            }
          },
        );
        handle.unref?.();
        active.set(real, { ...folder, handle, identity: candidate.identity });
        rearmed = true;
        // The panel read its list before this refresh, so nothing else reports what the folder gained in between.
        // Each report makes the panel ask again, which refreshes again, so a folder whose watch fails after every
        // opening, as on a network share that sends no changes, would otherwise keep the panel reloading.
        if (!starting && failed.get(real) !== candidate.identity) reportName(folder, "");
      } catch (error) {
        const code = (error as NodeJS.ErrnoException)?.code;
        if (code === "EMFILE" || code === "ENOSPC") {
          fatalLimitHit = true;
          limited = true;
          emitFatalWarning(`Live file watching paused because the system watch limit was reached (${code}). Use Refresh for changes.`);
          break;
        }
      }
    }

    syncClaudeJson(reads.claudeJson);
  };

  return {
    start() {
      if (disposed) return;
      started = true;
      reconcile(true);
      rescan();
    },
    refresh() {
      if (disposed || !started) return;
      reconcile();
      rescan();
    },
    dispose() {
      disposed = true;
      started = false;
      clearTimer();
      pending.clear();
      for (const real of [...active.keys()]) closeEntry(real);
      if (unwatchClaudeJson) {
        try {
          unwatchClaudeJson();
        } catch {
          // Ignore unwatch errors during shutdown.
        }
        unwatchClaudeJson = null;
        watchedClaudeJson = null;
      }
    },
    activeCount(): number {
      return active.size;
    },
    watchingFile(): string | null {
      return watchedClaudeJson;
    },
    isLimited(): boolean {
      return limited;
    },
    isDisposed(): boolean {
      return disposed;
    },
  };
}
