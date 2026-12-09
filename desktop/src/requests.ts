export type Answer = { ok: true; value: unknown } | { ok: false; message: string };

// The engine process as the main process uses it; Electron's utility process is one.
export interface EngineProcess {
  postMessage(message: { id: number; name: string; input: unknown }): void;
  kill(): boolean | void;
  on(event: "message", listener: (answer: Answer & { id: number }) => void): unknown;
  on(event: "exit", listener: (code: number) => void): unknown;
}

// Requests that start work a quit must stop: a Send, a sign-in, the routes check that runs Claude Code, the
// Antigravity sign-in check that runs Antigravity, and a link import, which downloads.
const AI_STARTS = new Set(["packdeck.send", "packdeck.account.connect", "packdeck.routes", "packdeck.account.antigravity", "packdeck.draft.import"]);

// Hands the panel's requests to the engine process and decides when a quit may go ahead. env is the
// environment the engine starts with, which on macOS and Linux waits for the login-shell lookup; fork starts
// the engine; quit is asked for again once the last request a quit waits on has answered; stopFailed is told,
// before that quit, when the engine could not confirm that a program it started has stopped.
export function createRequests(options: { env: Promise<NodeJS.ProcessEnv>; fork: (env: NodeJS.ProcessEnv) => EngineProcess; quit: () => void; stopFailed: (message: string) => void }) {
  let worker: EngineProcess | null = null;
  let quitting = false;
  let nextId = 1;
  const pending = new Map<number, (answer: Answer) => void>();

  function settle(id: number, answer: Answer): void {
    pending.get(id)?.(answer);
    pending.delete(id);
    if (quitting && !pending.size) options.quit();
  }

  function start(env: NodeJS.ProcessEnv): EngineProcess {
    const child = options.fork(env);
    child.on("message", (answer) => settle(answer.id, answer));
    child.on("exit", (code) => {
      if (worker === child) worker = null;
      for (const id of [...pending.keys()]) settle(id, { ok: false, message: `The Packdeck engine stopped (exit code ${code}).` });
    });
    return child;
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
        worker.postMessage({ id, name, input });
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
      if (!quitting && worker) {
        const id = nextId++;
        pending.set(id, (answer) => {
          if (!answer.ok) options.stopFailed(answer.message);
        });
        worker.postMessage({ id, name: "packdeck.stop-ai", input: {} });
      }
      quitting = true;
      return pending.size > 0;
    },
    stop(): void {
      worker?.kill();
    },
  };
}
