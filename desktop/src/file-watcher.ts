// Bounded, symlink-safe, debounced filesystem watcher for ~/.packdeck and detected harness roots.
// Keeps open OS watcher handles within MAX_WATCHERS, except one more on macOS for as long as waitForMacStream takes, and
// disposes every handle and timer cleanly.
import fs from "node:fs";
import path from "node:path";
import { homesFromEnv, resolveHarnessHomes, withCustomSkillRoots } from "../../src/paths.ts";
import { loadSettings } from "../../src/store.ts";
import type { Homes } from "../../src/types.ts";

export const MAX_WATCHERS = 48;
export const DEFAULT_DEBOUNCE_MS = 250;
export const MAX_PENDING_PATHS = 64;
const CLAUDE_JSON_POLL_MS = 2000;

export type FsChangeEvent = {
  paths: string[];
  at: number;
  limited?: boolean;
  warning?: string;
};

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
  homes: () => Homes;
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

const PACKDECK_IGNORED_NAMES = new Set([
  "threads",
  "conversations",
  "command-records",
  ".trash",
  ".staging",
  ".git",
  "node_modules",
  ".write-lock",
  ".plugin-write.json",
]);

const LIBRARY_IGNORED_NAMES = new Set([
  ".git",
  "node_modules",
  ".staging",
  ".trash",
]);

const HARNESS_IGNORED_NAMES = new Set([
  ".git",
  "node_modules",
  "cache",
  "logs",
  "debug",
  "telemetry",
  "shell-snapshots",
  "todos",
  "statsig",
  "projects",
  "sessions",
  "file-history",
  "paste-cache",
  "plans",
  "history.jsonl",
  "backups",
]);

const PACKDECK_TRANSACTION_RE = /^\.(?:lock|retired-lock|import|publish|builtin|update|packdeck-directory)-/;
const LIBRARY_TEMP_RE = /^\.(?:case|packdeck-directory)-/;

function isTempOrLockName(name: string): boolean {
  const lower = name.toLowerCase();
  if (IGNORED_NAMES.has(name)) return true;
  if (lower.startsWith("packdeck-job-")) return true;
  if (lower.endsWith(".lock") || lower.endsWith(".tmp") || /\.tmp\./i.test(lower)) return true;
  if (lower.endsWith(".swp") || lower.endsWith(".swo") || lower.endsWith(".part") || lower.endsWith("~")) return true;
  return false;
}

// Filters direct child names reported by non-recursive fs.watch handles.
export function shouldIgnoreChange(
  filename: string | null | undefined,
  kind: WatchCandidate["kind"],
): boolean {
  if (!filename) return false;
  if (isTempOrLockName(filename)) return true;
  if (kind === "packdeck") {
    return PACKDECK_IGNORED_NAMES.has(filename) || PACKDECK_TRANSACTION_RE.test(filename);
  }
  if (kind === "library") {
    return LIBRARY_IGNORED_NAMES.has(filename) || LIBRARY_TEMP_RE.test(filename);
  }
  if (kind === "harness") {
    return HARNESS_IGNORED_NAMES.has(filename) || filename.startsWith(".packdeck-directory-");
  }
  return filename === ".git" || filename === "node_modules" || filename.startsWith(".packdeck-directory-");
}

export type WatchCandidate = {
  dir: string;
  kind: "packdeck" | "library" | "harness" | "skills";
};

// Orders targets by priority so ~/.packdeck and active skill roots always get handles before optional entity subfolders.
export function collectWatchCandidates(homes: Homes): WatchCandidate[] {
  const resolved = resolveHarnessHomes(homes);
  const candidates: WatchCandidate[] = [
    { dir: homes.packdeck, kind: "packdeck" },
    { dir: path.join(homes.packdeck, "library"), kind: "library" },
  ];
  for (const root of homes.skillRoots) {
    if (!root.system) candidates.push({ dir: root.path, kind: "skills" });
  }
  const harnessHomes = [
    resolved.claude,
    resolved.codex,
    resolved.gemini,
    resolved.geminiCli,
    resolved.grok,
    resolved.pi,
    resolved.copilot,
    resolved.kimi,
    resolved.kimiCode,
    resolved.opencode,
    resolved.cursor,
    resolved.agents,
  ];
  for (const dir of harnessHomes) {
    candidates.push({ dir, kind: "harness" });
  }
  for (const dir of harnessHomes) {
    for (const sub of ["hooks", "agents", "commands", "prompts"]) {
      candidates.push({ dir: path.join(dir, sub), kind: "skills" });
    }
  }
  candidates.push({ dir: path.join(resolved.grok, "personas"), kind: "skills" });
  candidates.push({ dir: path.join(resolved.opencode, "agent"), kind: "skills" });
  return candidates;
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

// Events carry the disk's spelling of a name, which can differ from the one in settings by letter case or accent encoding.
const diskName = (name: string) => name.normalize().toLowerCase();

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

export function homesForWatchEnv(env: NodeJS.ProcessEnv): Homes {
  const base = homesFromEnv(env);
  try {
    const settings = loadSettings(base.packdeck);
    return withCustomSkillRoots(base, settings.customSkillRoots ?? []);
  } catch {
    return base;
  }
}

export function createLiveWatcher(options: LiveWatcherOptions) {
  const maxWatchers = Math.max(0, Math.floor(options.maxWatchers ?? MAX_WATCHERS));
  const debounceMs = Math.max(0, Math.floor(options.debounceMs ?? DEFAULT_DEBOUNCE_MS));
  const watchDir = options.watchDir ?? defaultWatchDir;
  const waitForStream = options.waitForStream ?? (process.platform === "darwin" && !options.watchDir ? waitForMacStream : null);
  const fileWatch = options.fileWatch ?? defaultFileWatch;
  const lstat = options.lstat ?? ((target: string) => fs.lstatSync(target, { bigint: true }));
  const realpath = options.realpath ?? ((target: string) => fs.realpathSync(target));
  const now = options.now ?? (() => Date.now());

  const identityOf = (stat: StatLike): string | null => {
    if (stat.dev === undefined || stat.ino === undefined) return null;
    if (stat.ino === 0n || stat.ino === 0) return null;
    return `${stat.dev}:${stat.ino}`;
  };

  // seen holds each direct child's signature when last looked at, and the folder's own under "".
  type Folder = WatchCandidate & { seen: Map<string, string> };
  const active = new Map<string, Folder & { handle: WatchHandle; identity: string | null }>();
  // The identity of each folder whose watch failed after it had opened, by real path.
  const failed = new Map<string, string | null>();
  const pending = new Set<string>();
  let unwatchClaudeJson: (() => void) | null = null;
  let watchedClaudeJson: string | null = null;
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
    const signature = signatureOf(path.join(folder.dir, name));
    if (signature === (folder.seen.get(name) ?? "")) return false;
    if (signature) folder.seen.set(name, signature);
    else folder.seen.delete(name);
    return true;
  };

  const scan = (folder: Folder): string[] => {
    let names: string[] = [];
    try {
      names = fs.readdirSync(folder.dir);
    } catch {
      // The folder went away, so everything seen in it now reads as removed.
    }
    return [...new Set(["", ...names, ...folder.seen.keys()])]
      .filter((name) => !shouldIgnoreChange(name, folder.kind) && changedSinceSeen(folder, name));
  };

  const reportDifferences = () => {
    for (const folder of active.values()) {
      for (const name of scan(folder)) schedule(path.join(folder.dir, name));
    }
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

  const syncClaudeJson = (homes: Homes) => {
    const resolved = resolveHarnessHomes(homes);
    const target = path.join(resolved.userHome, ".claude.json");
    let exists = false;
    try {
      const stat = lstat(target);
      exists = stat.isFile() && !stat.isSymbolicLink();
    } catch {
      exists = false;
    }
    if (!exists) {
      if (unwatchClaudeJson) {
        unwatchClaudeJson();
        unwatchClaudeJson = null;
        watchedClaudeJson = null;
      }
      return;
    }
    if (watchedClaudeJson === target && unwatchClaudeJson) return;
    if (unwatchClaudeJson) unwatchClaudeJson();
    watchedClaudeJson = target;
    unwatchClaudeJson = fileWatch.watchFile(target, () => schedule(target));
  };

  const reconcile = (starting = false) => {
    if (disposed || !started) return;
    const homes = options.homes();
    const desired = new Map<string, WatchCandidate & { identity: string | null }>();
    let droppedForCap = false;

    for (const candidate of collectWatchCandidates(homes)) {
      let stat: StatLike;
      try {
        stat = lstat(candidate.dir);
      } catch {
        continue;
      }
      if (!stat.isDirectory() || stat.isSymbolicLink()) continue;
      let real: string;
      try {
        real = realpath(candidate.dir);
      } catch {
        continue;
      }
      if (desired.has(real)) continue;
      if (desired.size >= maxWatchers) {
        droppedForCap = true;
        continue;
      }
      desired.set(real, { ...candidate, identity: identityOf(stat) });
    }

    for (const existing of [...active.keys()]) {
      const next = desired.get(existing);
      const current = active.get(existing);
      if (!next || (current?.identity && next.identity && current.identity !== next.identity)) {
        closeEntry(existing);
        // Closing drops the queued event that says this folder was removed or replaced.
        if (waitForStream && current) schedule(current.dir);
      }
    }

    if (droppedForCap) {
      limited = true;
      emitCapWarning(`Live file watching is capped at ${maxWatchers} folders; some extra folders need manual Refresh.`);
    }

    if (fatalLimitHit) {
      syncClaudeJson(homes);
      return;
    }

    for (const [real, candidate] of desired) {
      if (active.has(real)) continue;
      if (active.size >= maxWatchers) {
        limited = true;
        break;
      }
      const folder: Folder = { dir: candidate.dir, kind: candidate.kind, seen: new Map() };
      if (waitForStream) scan(folder);
      try {
        const handle = watchDir(
          candidate.dir,
          (_eventType, rawName) => {
            if (disposed) return;
            const filename = rawName === null || rawName === undefined
              ? null
              : typeof rawName === "string"
                ? rawName
                : rawName.toString("utf8");
            if (shouldIgnoreChange(filename, candidate.kind)) return;
            if (waitForStream) {
              // macOS names a folder's own event after the folder. Under heavy activity that one event can stand for
              // changes anywhere below it, so other watched folders are compared too.
              if (!filename || diskName(filename) === diskName(path.basename(candidate.dir))) {
                reportDifferences();
                return;
              }
              // FSEvents also delivers changes from shortly before watching began.
              if (!changedSinceSeen(folder, filename)) return;
            }
            const changed = filename ? path.join(candidate.dir, filename) : candidate.dir;
            schedule(changed);
          },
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
        if (!starting && failed.get(real) !== candidate.identity) schedule(candidate.dir);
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

    syncClaudeJson(homes);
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
