// Intent: PACK-586, an idle Packdeck in the tray uses less memory. The rule: stopping the idle engine never cuts off a
// request, a program its AI work started, or an open window, and an engine nobody uses does stop.
// The engine process is a queue in front of the real worker, as in desktop-start-order.test.ts, so every order of
// events runs on the real router and worker.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { createWorker } from "../desktop/src/engine-worker.ts";
import { createRequests, type EngineRequest, type EngineProcess } from "../desktop/src/requests.ts";

const EVENTS = ["lookup", "snapshot", "switch", "signIn", "programs", "ended", "deliver", "open", "close", "release", "exit", "quit"] as const;
type Event = (typeof EVENTS)[number];
const DEPTH = 6;

const tick = () => new Promise((resolve) => setImmediate(resolve));

// Runs one order of events, then delivers all that is left. Answers null, having checked nothing, when a step could
// not happen in that order; otherwise how many engines it stopped on the way.
async function run(order: readonly Event[]): Promise<number | null> {
  const at = () => order.join(", ");
  const broken: string[] = [];
  let resolveEnv!: (env: NodeJS.ProcessEnv) => void;
  const env = new Promise<NodeJS.ProcessEnv>((resolve) => { resolveEnv = resolve; });
  let found = false;
  let windowOpen = false;
  let quitting = false;
  let resumed = false;
  let asked = 0;
  let answered = 0;
  let stopped = 0;
  // working: AI work outlives the request that began it, as a sign-in does. program: one it started
  // may still run, which can outlast the work itself when its stop could not be confirmed.
  type Child = EventEmitter & { queue: EngineRequest[]; handle: ReturnType<typeof createWorker>; working: boolean; program: boolean };
  let engine: Child | null = null;

  const requests = createRequests({
    env,
    fork: (forkEnv, pathReady) => {
      const child: Child = Object.assign(new EventEmitter(), {
        queue: [] as EngineRequest[],
        working: false,
        program: false,
        handle: createWorker({ PATH: forkEnv.PATH }, pathReady, () => ({
          "packdeck.snapshot": () => null,
          "packdeck.profile.switchPreviewed": () => null,
          "packdeck.account.connect": () => { child.working = true; },
          "packdeck.idle": () => !child.working,
          "packdeck.stop-ai": () => null,
        })),
        postMessage(message: EngineRequest) { child.queue.push(message); },
        kill() {
          stopped++;
          if (engine !== child) broken.push("an engine that was no longer the running one was stopped");
          if (asked > answered) broken.push("the engine was stopped while a request was unanswered");
          if (child.working) broken.push("the engine was stopped during AI work");
          if (child.program) broken.push("the engine was stopped while a program it started may still run");
          if (windowOpen) broken.push("the engine was stopped under an open window");
          if (quitting) broken.push("the release stopped an engine the quit is waiting on");
          engine = null;
          return true;
        },
      });
      return (engine = child) as unknown as EngineProcess;
    },
    quit: () => { resumed = true; },
    stopFailed: () => {},
  });

  async function deliver(): Promise<boolean> {
    const current = engine;
    const message = current?.queue.shift();
    if (!current || !message) return false;
    if ("path" in message || !("id" in message)) current.handle(message);
    else {
      current.emit("message", { id: message.id, ok: true, value: await current.handle(message) });
    }
    await tick();
    return true;
  }
  function ask(name: string): void {
    if (quitting) return void requests.request(name, {});
    asked++;
    void requests.request(name, {}).then(() => { answered++; });
  }

  // The app starts its engine as it opens, before the login shell gives PATH; a snapshot does not wait for that.
  requests.launch();
  for (const event of order) {
    if (resumed) return null;
    if (event === "lookup") {
      if (found) return null;
      found = true;
      resolveEnv({ PATH: "/login/bin" });
    } else if (event === "snapshot") ask("packdeck.snapshot");
    else if (event === "switch") ask("packdeck.profile.switchPreviewed");
    else if (event === "signIn") ask("packdeck.account.connect");
    else if (event === "programs") {
      if (!engine?.working && !engine?.program) return null;
      engine.program = !engine.program;
      engine.emit("message", { programs: engine.program });
    } else if (event === "ended") {
      if (!engine?.working) return null;
      engine.working = false;
    } else if (event === "deliver") {
      if (!(await deliver())) return null;
      continue;
    } else if (event === "open" || event === "close") {
      if (windowOpen === (event === "open")) return null;
      windowOpen = event === "open";
    } else if (event === "release") {
      if (windowOpen) return null;
      void requests.release(() => !windowOpen);
    } else if (event === "exit") {
      if (!engine) return null;
      const gone = engine;
      engine = null;
      gone.emit("exit", 1);
    } else {
      if (quitting) return null;
      if (!requests.beginQuit()) resumed = true;
      quitting = true;
    }
    await tick();
  }

  const during = stopped;
  if (!resumed) {
    if (!found) resolveEnv({ PATH: "/login/bin" });
    await tick();
    while (await deliver());
    // Nothing is left to do, so a release now must stop the engine: a rule that never let go would free no memory.
    if (!quitting && !windowOpen) {
      const free = !engine || (!(engine as Child).working && !(engine as Child).program);
      const released = requests.release(() => !windowOpen);
      await tick();
      while (await deliver());
      assert.equal(await released, free, `whether the idle engine was let go: ${at()}`);
      if (free) assert.equal(engine, null, `an idle engine still runs: ${at()}`);
    }
  }
  assert.equal(answered, asked, `a request was never answered: ${at()}`);
  assert.deepEqual(broken, [], `after: ${at()}`);
  return during;
}

test(`no order of up to ${DEPTH} request, sign-in, window, release, engine and quit events stops an engine in use, and an idle one is let go`, async () => {
  let ran = 0;
  let stops = 0;
  async function extend(order: Event[]): Promise<void> {
    for (const event of EVENTS) {
      const next = [...order, event];
      const stopped = await run(next);
      if (stopped === null) continue;
      ran++;
      stops += stopped;
      if (next.length < DEPTH) await extend(next);
    }
  }
  await extend([]);
  // Fewer would mean the walk stopped early, or never reached a release that stops an engine.
  assert.ok(ran > 50_000 && stops > 500, `${ran} orders ran and stopped ${stops} engines`);
});
