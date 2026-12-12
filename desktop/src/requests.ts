import { startsProgram } from "../../src/ai-programs.ts";

export function shellLimit(env: NodeJS.ProcessEnv): number {
  const text = env.PACKDECK_SHELL_TIMEOUT_MS ?? "";
  const ms = Number(text);
  return /^[1-9][0-9]*$/.test(text) && ms <= 60_000 ? ms : 5000;
}

export type Answer = { ok: true; value: unknown; notes?: string[] } | { ok: false; message: string; notes?: string[] };

// What the engine process sends: an answer to a request, or, whenever it changes, whether a program its AI work
// started may still run.
export type EngineMessage = (Answer & { id: number }) | { programs: boolean };

// The engine process as the main process uses it; Electron's utility process is one.
export interface EngineProcess {
  postMessage(message: { id: number; name: string; input: unknown }): void;
  kill(): boolean | void;
  on(event: "message", listener: (message: EngineMessage) => void): unknown;
  on(event: "exit", listener: (code: number) => void): unknown;
}

// Requests that start work a quit must stop: a Send, a sign-in, the routes check and a link import.
const AI_STARTS = new Set(["packdeck.send", "packdeck.account.connect", "packdeck.routes", "packdeck.draft.import"]);

type Engine = { process: EngineProcess; programs: boolean; starts: Set<number> };

// Whether a program the engine started for AI work may still run: the engine said one may, or a request that starts
// one, as startsProgram says, is still unanswered, so the engine may have started a program it has not yet said runs.
function mayRun(engine: Engine): boolean {
  return engine.programs || engine.starts.size > 0;
}

// Hands the panel's requests to the engine process and decides when a quit may go ahead. env is the
// environment the engine starts with, which on macOS and Linux waits for the login-shell lookup; fork starts
// the engine; quit is asked for again once the last request a quit waits on has answered; stopFailed is told,
// before that quit, when the engine could not confirm that a program it started has stopped. An engine that
// stopped, by a signal or a crash, confirms that only when no program its AI work started may still run.
export function createRequests(options: { env: Promise<NodeJS.ProcessEnv>; fork: (env: NodeJS.ProcessEnv) => EngineProcess; quit: () => void; stopFailed: (message: string) => void }) {
  let worker: Engine | null = null;
  let quitting = false;
  let nextId = 1;
  const pending = new Map<number, (answer: Answer) => void>();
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

  function settle(id: number, answer: Answer): void {
    pending.get(id)?.(answer);
    pending.delete(id);
    if (quitting && !pending.size) options.quit();
  }

  function start(env: NodeJS.ProcessEnv): Engine {
    const child = options.fork(env);
    const engine: Engine = { process: child, programs: false, starts: new Set() };
    child.on("message", (message) => {
      if ("programs" in message) {
        engine.programs = message.programs;
        return;
      }
      engine.starts.delete(message.id);
      settle(message.id, message);
    });
    child.on("exit", (code) => {
      if (worker === engine) worker = null;
      const message = `The Packdeck engine stopped (exit code ${code}).`;
      if (mayRun(engine)) lost ??= message;
      for (const id of [...pending.keys()]) settle(id, { ok: false, message });
    });
    return engine;
  }

  return {
    async request(name: unknown, input: unknown): Promise<Answer> {
      if (typeof name !== "string") return { ok: false, message: "Unknown Packdeck request" };
      if (quitting) return { ok: false, message: "Packdeck is closing." };
      const id = nextId++;
      const answer = new Promise<Answer>((resolve) => pending.set(id, resolve));
      try {
        const env = await options.env;
        // A quit asked for while this request waited for the lookup finds no engine to stop, so a Send, sign-in,
        // routes check or link import is refused here instead of starting; a settings change already asked for still runs.
        if (quitting && AI_STARTS.has(name)) {
          settle(id, { ok: false, message: "Packdeck is closing." });
          return answer;
        }
        worker ??= start(env);
        if (startsProgram(name, input)) worker.starts.add(id);
        worker.process.postMessage({ id, name, input });
      } catch (error) {
        settle(id, { ok: false, message: `The Packdeck engine could not start: ${error instanceof Error ? error.message : String(error)}` });
      }
      return answer;
    },
    // Stopping the engine mid-request could leave an agent's settings half changed, so a quit waits for
    // requests already sent. It always asks a running engine to stop its AI work first, since a sign-in waits
    // in the engine between the panel's requests, and waits for that answer, which comes once each Send and
    // sign-in has finished its own cleanup. Answers whether the quit must wait.
    beginQuit(): boolean {
      if (!quitting) {
        const engine = worker;
        if (engine) {
          const id = nextId++;
          // An answer that is not ok shows only while a program may still run: an engine that stopped with none
          // running, or one that refused to start and so ran none, has nothing left that could still run.
          pending.set(id, (answer) => {
            if (!answer.ok && mayRun(engine)) stopFailed(answer.message);
          });
          engine.process.postMessage({ id, name: "packdeck.stop-ai", input: {} });
        }
        if (lost) stopFailed(lost);
      }
      quitting = true;
      return pending.size > 0;
    },
    stop(): void {
      worker?.process.kill();
    },
  };
}
