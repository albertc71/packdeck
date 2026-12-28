import { startsProgram } from "../../src/ai-programs.ts";
import type { ActiveSendSummary } from "../../src/panel-requests.ts";

export function shellLimit(env: NodeJS.ProcessEnv): number {
  const text = env.PACKDECK_SHELL_TIMEOUT_MS ?? "";
  const ms = Number(text);
  return /^[1-9][0-9]*$/.test(text) && ms <= 60_000 ? ms : 5000;
}

export type Answer = { ok: true; value: unknown; notes?: string[] } | { ok: false; message: string; notes?: string[] };

// How many paths one report names at most; a report that full may have left some out.
export const MAX_PENDING_PATHS = 64;
// What the engine process sends: an answer to a request, whether a program its AI work started may still run,
// running Sends and their waiting permission questions, or a debounced filesystem change notification from the live watcher.
export type FsChangeEvent = { paths: string[]; at: number; incomplete?: boolean; limited?: boolean; warning?: string };
export type EngineMessage = (Answer & { id: number }) | { programs: boolean } | { sends: ActiveSendSummary[] } | { fsChanged: FsChangeEvent };
export type EngineRequest = { id: number; name: string; input: unknown } | { path: string | undefined } | { watch: boolean };

// Both sides of the port must agree on what can run before the login shell answers.
export function canSkipPath(name: string): boolean {
  return name === "packdeck.snapshot" || name === "packdeck.draft.list" || name === "packdeck.send.list";
}

// The engine process as the main process uses it; Electron's utility process is one.
export interface EngineProcess {
  postMessage(message: EngineRequest): void;
  kill(): boolean | void;
  on(event: "message", listener: (message: EngineMessage) => void): unknown;
  on(event: "exit", listener: (code: number) => void): unknown;
}

// Requests that start work a quit must stop: a Send, a sign-in, the routes check, a link import, and a hook script test.
const AI_STARTS = new Set(["packdeck.send", "packdeck.ask.send", "packdeck.plan.send", "packdeck.organize.send", "packdeck.account.connect", "packdeck.routes", "packdeck.draft.import", "packdeck.hook.test", "packdeck.hook.guardrail.verify"]);

type Engine = { process: EngineProcess; pathReady: boolean; used: boolean; sent: Set<number>; programs: boolean; starts: Set<number>; hasSends: boolean };

// Whether a program the engine started for AI work may still run: the engine said one may, or a request that starts
// one, as startsProgram says, is still unanswered, so the engine may have started a program it has not yet said runs.
function mayRun(engine: Engine): boolean {
  return engine.programs || engine.starts.size > 0;
}

// Hands the panel's requests to the engine process and decides when a quit may go ahead. A worker started before
// the login shell answers inherits the app's environment. Later workers get the resolved environment at fork.
// quit is asked for again once the last request a quit waits on has answered; stopFailed is told,
// before that quit, when the engine could not confirm that a program it started has stopped. An engine that
// stopped, by a signal or a crash, confirms that only when no program its AI work started may still run.
export function createRequests(options: {
  env: Promise<NodeJS.ProcessEnv>;
  fork: (env: NodeJS.ProcessEnv, pathReady: boolean) => EngineProcess;
  quit: () => void;
  stopFailed: (message: string) => void;
  onFsChange?: (event: FsChangeEvent) => void;
  onSends?: (sends: ActiveSendSummary[]) => void;
}) {
  let worker: Engine | null = null;
  let env: NodeJS.ProcessEnv | undefined;
  let watching = false;
  options.env.then((value) => { env = value; }, () => { /* reported by the requests waiting for it */ });
  let quitting = false;
  let nextId = 1;
  const pending = new Map<number, (answer: Answer) => void>();
  let finishing: Promise<unknown> = Promise.resolve();
  // From an engine that stopped while a program its AI work started may still run, kept for the quit: the engine that
  // answers the quit's stop may be a later one, or none.
  let lost: string | null = null;
  // Told once: a second message would only repeat that a program may still run.
  let told = false;

  function stopFailed(message: string): void {
    if (told) return;
    told = true;
    options.stopFailed(message);
  }

  // Kept while no engine runs, so the next one starts watching before it answers anything.
  function watch(enabled: boolean): void {
    if (watching === enabled || (quitting && enabled)) return;
    watching = enabled;
    worker?.process.postMessage({ watch: enabled });
  }

  function settle(id: number, answer: Answer): void {
    pending.get(id)?.(answer);
    pending.delete(id);
    if (quitting && !pending.size) options.quit();
  }

  function start(): Engine {
    const child = options.fork(env ?? process.env, !!env);
    const engine: Engine = { process: child, pathReady: !!env, used: false, sent: new Set(), programs: false, starts: new Set(), hasSends: false };
    child.on("message", (message) => {
      if ("programs" in message) {
        engine.programs = message.programs;
        return;
      }
      if ("sends" in message) {
        engine.hasSends = message.sends.length > 0;
        options.onSends?.(message.sends);
        return;
      }
      if ("fsChanged" in message) {
        options.onFsChange?.(message.fsChanged);
        return;
      }
      engine.sent.delete(message.id);
      engine.starts.delete(message.id);
      settle(message.id, message);
    });
    child.on("exit", (code) => {
      const current = worker === engine;
      if (current) worker = null;
      if (current && engine.hasSends) {
        engine.hasSends = false;
        options.onSends?.([]);
      }
      const message = `The Packdeck engine stopped (exit code ${code}).`;
      if (mayRun(engine)) lost ??= message;
      // Requests still waiting for PATH belong to the next worker.
      for (const id of engine.sent) settle(id, { ok: false, message });
    });
    if (watching && !quitting) child.postMessage({ watch: true });
    return engine;
  }

  function send(engine: Engine, id: number, name: string, input: unknown): void {
    if (!engine.pathReady && env && !canSkipPath(name)) {
      engine.process.postMessage({ path: env.PATH });
      engine.pathReady = true;
    }
    engine.process.postMessage({ id, name, input });
    engine.used = true;
    engine.sent.add(id);
    if (startsProgram(name, input)) engine.starts.add(id);
  }

  return {
    launch(): void {
      if (quitting) return;
      try {
        worker ??= start();
      } catch { /* The first request retries and can show the error. */ }
    },
    async request(name: unknown, input: unknown): Promise<Answer> {
      if (typeof name !== "string") return { ok: false, message: "Unknown Packdeck request" };
      if (quitting) return { ok: false, message: "Packdeck is closing." };
      const id = nextId++;
      const answer = new Promise<Answer>((resolve) => pending.set(id, resolve));
      try {
        if (!canSkipPath(name)) await options.env;
        // A quit asked for while this request waited for the lookup asks no engine to stop what it would start, so a
        // Send, sign-in, routes check, link import or hook test is refused here; a settings change already asked for still runs.
        if (quitting && AI_STARTS.has(name)) {
          settle(id, { ok: false, message: "Packdeck is closing." });
          return answer;
        }
        // Ahead of the list on the same port, so no change can fall between the list and the start of watching. Not
        // sooner: the panel listens only once it is ready to ask for its first list, and the watcher warns once.
        if (name === "packdeck.snapshot") watch(true);
        worker ??= start();
        send(worker, id, name, input);
      } catch (error) {
        settle(id, { ok: false, message: `The Packdeck engine could not start: ${error instanceof Error ? error.message : String(error)}` });
      }
      return answer;
    },
    // For work the main process does itself, such as the packdeck command's PATH entry: a quit waits for it as for a
    // request, since stopping halfway could leave the command in place without its PATH entry. One at a time: a Remove
    // that overtook an install would delete the record of the PATH entry the install is still adding.
    async finish<T>(work: () => Promise<T>): Promise<T> {
      if (quitting) throw new Error("Packdeck is closing.");
      const id = nextId++;
      pending.set(id, () => {});
      const done = finishing.then(work);
      finishing = done.catch(() => {});
      try {
        return await done;
      } finally {
        settle(id, { ok: true, value: null });
      }
    },
    // Its panel has closed; the next panel's first list starts watching again.
    stopWatching(): void {
      watch(false);
    },
    // Stopping the engine mid-request could leave an agent's settings half changed, so a quit waits for
    // requests already sent or waiting for PATH. It asks the engine to stop its AI work first, since a sign-in waits
    // in the engine between the panel's requests, and waits for that answer, which comes once each Send and
    // sign-in has finished its own cleanup. Answers whether the quit must wait.
    beginQuit(): boolean {
      if (!quitting) {
        watch(false);
        const engine = worker;
        // Before PATH, the engine can only have handled the initial path-free reads and has no AI work to stop.
        if (engine?.used && env) {
          const id = nextId++;
          // An answer that is not ok shows only while a program may still run: an engine that stopped with none
          // running, or one that refused to start and so ran none, has nothing left that could still run.
          pending.set(id, (answer) => {
            if (!answer.ok && mayRun(engine)) stopFailed(answer.message);
          });
          send(engine, id, "packdeck.stop-ai", {});
        }
        if (lost) stopFailed(lost);
      }
      quitting = true;
      return pending.size > 0;
    },
    // Stops an engine nobody uses, to free its memory; the next request starts another. unused is asked again after
    // the engine's own answer, since a request, a program or a window can arrive while it is on its way. Answers
    // whether no engine is left running.
    async release(unused: () => boolean): Promise<boolean> {
      const engine = worker;
      if (!engine) return true;
      const busy = () => quitting || pending.size > 0 || mayRun(engine) || !unused();
      if (busy()) return false;
      if (engine.used) {
        const idle = await this.request("packdeck.idle", {});
        if (!worker) return true;
        if (worker !== engine || busy() || !idle.ok || idle.value !== true) return false;
      }
      worker = null;
      engine.process.kill();
      return true;
    },
    stop(): void {
      worker?.process.kill();
    },
  };
}
