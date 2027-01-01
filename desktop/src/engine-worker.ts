import { packagedWorker } from "../../src/code-contracts.ts";
import { engineFromEnv } from "../../src/engine.ts";
import { createPanelRequests, createSnapshotMemory } from "../../src/panel-requests.ts";
import { createLiveWatcher, readsForWatchEnv, type LiveWatcherOptions } from "./file-watcher.ts";
import { createLastRead } from "./last-read.ts";
import { canSkipPath, MAX_PENDING_PATHS, type EngineRequest, type FsChangeEvent } from "./requests.ts";

type Handlers = Record<string, (input: unknown) => unknown>;

const WATCH_RECONCILE_REQUESTS = new Set([
  "packdeck.snapshot",
  "packdeck.add",
  "packdeck.scan",
  "packdeck.customRoot.add",
  "packdeck.customRoot.remove",
]);

// Its first argument is the folder of the worker that runs approved code.
// The engine runs git and agent commands synchronously, so it lives in this
// separate process to keep the window responsive.
// A setting the engine refuses, such as a bad PACKDECK_COMMAND_TIMEOUT_MS, is answered to every request
// rather than stopping this process, so the panel shows the reason.
// Whether a program AI work started may still run goes to the main process as it changes, since this process cannot
// answer once it has stopped: { programs }, beside the answers, which carry an id.
export function createWorker(
  env: NodeJS.ProcessEnv,
  pathReady: boolean,
  build: () => Handlers,
  options: {
    onFsChange?: (event: FsChangeEvent) => void;
    watcherOptions?: Partial<LiveWatcherOptions>;
  } = {},
) {
  function open() {
    try {
      return { handlers: build() };
    } catch (error) {
      return { error };
    }
  }

  let engine = open();
  let watcher: ReturnType<typeof createLiveWatcher> | null = null;
  const reads = options.watcherOptions?.reads ?? (() => readsForWatchEnv(env));
  const lastRead = createLastRead(reads);
  const onChange = (event: FsChangeEvent) => {
    if (event.paths.length >= MAX_PENDING_PATHS) lastRead.forget();
    else if (lastRead.stillHolds(event.paths)) return;
    options.onFsChange?.(event);
  };
  const startWatcher = () => {
    if (!options.onFsChange) return;
    if (watcher && !watcher.isDisposed()) {
      watcher.refresh();
      return;
    }
    watcher = createLiveWatcher({
      onWarning: (warning) => options.onFsChange?.({ paths: [], at: Date.now(), limited: true, warning }),
      ...options.watcherOptions,
      reads,
      onChange,
    });
    watcher.start();
  };
  const stopWatcher = () => {
    if (!watcher) return;
    const current = watcher;
    watcher = null;
    current.dispose();
  };

  function handle(message: EngineRequest) {
    if ("watch" in message) {
      if (message.watch) startWatcher();
      else stopWatcher();
      return;
    }
    if ("path" in message) {
      if (pathReady) return;
      if (message.path === undefined) delete env.PATH;
      else env.PATH = message.path;
      // Command runners copy the environment. Rebuild synchronously before the next message on this port.
      engine = open();
      pathReady = true;
      watcher?.refresh();
      return;
    }
    const { name, input } = message;
    if (!pathReady && !canSkipPath(name)) throw new Error("The Packdeck engine is waiting for PATH.");
    if ("error" in engine) throw engine.error;
    if (!Object.hasOwn(engine.handlers, name)) throw new Error(`Unknown Packdeck request: ${name}`);
    const { handlers } = engine;
    return name === "packdeck.snapshot" && watcher ? lastRead.during(() => handlers[name](input)) : handlers[name](input);
  }
  handle.afterRequest = (name: string) => {
    if (WATCH_RECONCILE_REQUESTS.has(name)) watcher?.refresh();
  };
  handle.dispose = stopWatcher;
  handle.watcherCount = () => watcher?.activeCount() ?? 0;
  // Plugin recovery notes and lock-release warnings travel beside the answer, never in its data.
  handle.notes = async (name: string): Promise<string[]> =>
    name === "packdeck.recoveryNotes" || "error" in engine ? [] : ((await engine.handlers["packdeck.recoveryNotes"]?.(undefined)) as string[] | undefined) ?? [];
  return handle;
}

const port = process.parentPort;
if (port) {
  // Shared by the requests before and after PATH arrives, so the first switch need not read and send everything again.
  const memory = createSnapshotMemory();
  const handle = createWorker(
    process.env,
    process.argv.includes("--path-ready"),
    () =>
      createPanelRequests(engineFromEnv(process.env, undefined, packagedWorker(process.argv[2])), {
        memory,
        programs: (running) => port.postMessage({ programs: running }),
        sends: (active) => port.postMessage({ sends: active }),
      }) as unknown as Handlers,
    {
      onFsChange: (event) => port.postMessage({ fsChanged: event }),
      watcherOptions: { reads: () => readsForWatchEnv(process.env, memory.reads.programLookups) },
    },
  );
  process.once("exit", () => handle.dispose());
  process.once("disconnect", () => handle.dispose());
  // A Send or sign-in answers later, so requests are awaited; others keep arriving meanwhile, such as a cancel.
  port.on("message", async ({ data }: { data: EngineRequest }) => {
    if ("path" in data || "watch" in data) return handle(data);
    const { id, name } = data;
    try {
      const value = await handle(data);
      handle.afterRequest(name);
      const notes = await handle.notes(name);
      port.postMessage({ id, ok: true, value, ...(notes.length > 0 ? { notes } : {}) });
    } catch (error) {
      // A refusal the recovery made while this request ran is still told, beside the error that ended it.
      let notes: string[] = [];
      try {
        notes = await handle.notes(name);
      } catch { /* the error below is what the panel needs */ }
      const detail = error instanceof Error && "detail" in error ? (error as { detail?: unknown }).detail : undefined;
      port.postMessage({ id, ok: false, message: error instanceof Error ? error.message : String(error), ...(notes.length > 0 ? { notes } : {}), ...(detail !== undefined ? { detail } : {}) });
    }
  });
}
