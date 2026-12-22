// The goal these rules come from: start the engine at launch and let the first snapshot skip the login-shell PATH wait
// when it runs no command, keeping quit behaviour. The rule on watching comes from the goal that an item added after a
// list was read shows without Refresh. The engine process is a queue in front of the real worker.
// Every order is run on the router and worker themselves: a written spec of the same few events would still need each
// order replayed into them.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { createWorker } from "../desktop/src/engine-worker.ts";
import { createRequests, type EngineRequest } from "../desktop/src/requests.ts";

const EVENTS = ["launch", "snapshot", "read", "routes", "lookup", "deadline", "deliver", "exit", "close", "quit"] as const;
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
  // The PATH the lookup ended with: the login shell's, or the inherited one when it gave up at its deadline.
  let found: string | undefined;
  let launched = false;
  let quitting = false;
  let panelOpen = false;
  let asked = 0;
  let answered = 0;
  // A quit either goes ahead at once or is deferred; the app is gone once it goes ahead or the router asks again.
  let deferred = false;
  let resumed = 0;
  let engine: (EventEmitter & { queue: EngineRequest[]; watching: boolean; handle: ReturnType<typeof createWorker> }) | null = null;

  const requests = createRequests({
    env,
    fork: (forkEnv, pathReady) => {
      const own = { PATH: forkEnv === process.env ? SHORT : forkEnv.PATH };
      let stopped = false;
      const child = Object.assign(new EventEmitter(), {
        queue: [] as EngineRequest[],
        watching: false,
        handle: createWorker(own, pathReady, () => {
          const path = own.PATH;
          const programs = () => { if (path !== found) broken.push("a program would run before the lookup gave its PATH"); };
          const routes = () => {
            programs();
            if (stopped) broken.push("the engine ran a routes check after being told to stop");
          };
          return { "packdeck.snapshot": () => null, "packdeck.read": programs, "packdeck.routes": routes, "packdeck.stop-ai": () => { stopped = true; } };
        }),
        postMessage(message: EngineRequest) {
          if ("name" in message && message.name === "packdeck.routes" && quitting) broken.push("a routes check was sent after the quit");
          child.queue.push(message);
        },
        kill: () => true,
      });
      return (engine = child);
    },
    // Each answer reaches its asker a few microtasks after the request is settled, all before the next macrotask.
    quit: () => {
      resumed++;
      setImmediate(() => { if (answered !== asked) broken.push("quit while a request was unanswered"); });
    },
    stopFailed: () => {},
  });

  async function deliver(): Promise<boolean> {
    const current = engine;
    const message = current?.queue.shift();
    if (!current || !message) return false;
    current.handle(message);
    if ("watch" in message) current.watching = message.watch;
    else if ("id" in message) {
      if (message.name === "packdeck.snapshot" && !current.watching) broken.push("a list was read before watching started");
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

  function end(path: string): void {
    found = path;
    resolveEnv({ PATH: path });
  }

  for (const event of order) {
    // Nothing happens in an app that has quit.
    if ((quitting && !deferred) || resumed) return false;
    if (event === "launch") {
      if (launched || quitting) return false;
      launched = true;
      requests.launch();
    } else if (event === "lookup" || event === "deadline") {
      if (found) return false;
      end(event === "lookup" ? LOGIN : SHORT);
    } else if (event === "deliver") {
      if (!(await deliver())) return false;
      continue;
    } else if (event === "exit") {
      if (!engine) return false;
      const gone = engine;
      engine = null;
      gone.emit("exit", 1);
    } else if (event === "close") {
      if (!panelOpen) return false;
      panelOpen = false;
      requests.stopWatching();
    } else if (event === "quit") {
      if (quitting) return false;
      deferred = requests.beginQuit();
      quitting = true;
      if (!deferred && answered !== asked) broken.push("the quit went ahead while a request was unanswered");
    } else {
      if (event === "snapshot") panelOpen = true;
      ask(`packdeck.${event}`);
    }
    await tick();
  }

  if (!quitting || deferred) {
    if (!found) end(LOGIN);
    await tick();
    while (await deliver());
    await tick();
  }
  if (resumed !== (deferred ? 1 : 0)) broken.push(`a ${deferred ? "deferred" : "immediate"} quit was asked for again ${resumed} times`);
  assert.equal(answered, asked, `a request was never answered: ${at()}`);
  assert.deepEqual(broken, [], `after: ${at()}`);
  return true;
}

test(`no order of up to ${DEPTH} start, request, lookup, engine, window and quit events runs a program before the lookup gives its PATH, reads a list before watching has started, starts AI work after a quit, or leaves a request unanswered`, async () => {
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
