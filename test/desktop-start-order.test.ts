// The goal these rules come from: start the engine at launch and let the first snapshot skip the login-shell PATH wait
// when it runs no command, keeping quit behaviour. The engine process is a queue in front of the real worker.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { createWorker } from "../desktop/src/engine-worker.ts";
import { createRequests, type EngineRequest } from "../desktop/src/requests.ts";

const EVENTS = ["launch", "snapshot", "read", "routes", "lookup", "deliver", "exit", "quit"] as const;
type Event = (typeof EVENTS)[number];
const DEPTH = 7;
const SHORT = "/short/bin";
const LOGIN = "/login/bin";

const tick = () => new Promise((resolve) => setImmediate(resolve));

// Runs one order of events, then lets the lookup finish and delivers all that is left. Answers false, having checked
// nothing, when a step could not happen in that order.
async function run(order: readonly Event[]): Promise<boolean> {
  const at = () => order.join(", ");
  // Collected rather than thrown where they happen, since createRequests catches what a fork or a post throws.
  const broken: string[] = [];
  let resolveEnv!: (env: NodeJS.ProcessEnv) => void;
  const env = new Promise<NodeJS.ProcessEnv>((resolve) => { resolveEnv = resolve; });
  let lookedUp = false;
  let launched = false;
  let quitting = false;
  let asked = 0;
  let answered = 0;
  let engine: (EventEmitter & { queue: EngineRequest[]; handle: ReturnType<typeof createWorker> }) | null = null;

  const requests = createRequests({
    env,
    fork: (forkEnv, pathReady) => {
      const own = { PATH: forkEnv === process.env ? SHORT : forkEnv.PATH };
      const child = Object.assign(new EventEmitter(), {
        queue: [] as EngineRequest[],
        handle: createWorker(own, pathReady, () => {
          const path = own.PATH;
          const programs = () => { if (path !== LOGIN) broken.push("a program would run on the short PATH"); };
          return { "packdeck.snapshot": () => null, "packdeck.read": programs, "packdeck.routes": programs, "packdeck.stop-ai": programs };
        }),
        postMessage(message: EngineRequest) {
          if ("name" in message && message.name === "packdeck.routes" && quitting) broken.push("a routes check started after the quit");
          child.queue.push(message);
        },
        kill: () => true,
      });
      return (engine = child);
    },
    // Each answer reaches its asker a few microtasks after the request is settled, all before the next macrotask.
    quit: () => setImmediate(() => { if (answered !== asked) broken.push("quit while a request was unanswered"); }),
    stopFailed: () => {},
  });

  async function deliver(): Promise<boolean> {
    const current = engine;
    const message = current?.queue.shift();
    if (!current || !message) return false;
    if ("path" in message) current.handle(message);
    else {
      current.handle(message);
      current.emit("message", { id: message.id, ok: true, value: null });
    }
    await tick();
    return true;
  }
  function ask(name: string): void {
    // A request refused at once during a quit is not one the quit waits for.
    if (!quitting) asked++;
    const counted = !quitting;
    void requests.request(name, {}).then(() => { if (counted) answered++; });
  }

  for (const event of order) {
    if (event === "launch") {
      if (launched || quitting) return false;
      launched = true;
      requests.launch();
    } else if (event === "lookup") {
      if (lookedUp) return false;
      lookedUp = true;
      resolveEnv({ PATH: LOGIN });
    } else if (event === "deliver") {
      if (!(await deliver())) return false;
      continue;
    } else if (event === "exit") {
      if (!engine) return false;
      const gone = engine;
      engine = null;
      gone.emit("exit", 1);
    } else if (event === "quit") {
      if (quitting) return false;
      requests.beginQuit();
      quitting = true;
    } else ask(`packdeck.${event}`);
    await tick();
  }

  if (!lookedUp) resolveEnv({ PATH: LOGIN });
  await tick();
  while (await deliver());
  await tick();
  assert.equal(answered, asked, `a request was never answered: ${at()}`);
  assert.deepEqual(broken, [], `after: ${at()}`);
  return true;
}

test(`no order of up to ${DEPTH} start, request, lookup, engine and quit events runs a program on the short PATH, starts AI work after a quit, or leaves a request unanswered`, async () => {
  let ran = 0;
  async function extend(order: Event[]): Promise<void> {
    for (const event of EVENTS) {
      const next = [...order, event];
      if (!(await run(next))) continue;
      ran++;
      if (next.length < DEPTH) await extend(next);
    }
  }
  await extend([]);
  // Fewer would mean the walk stopped early and checked little.
  assert.ok(ran > 100_000, `only ${ran} orders ran`);
});
