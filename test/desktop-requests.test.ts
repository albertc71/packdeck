// The desktop main process's request dispatch, run without Electron: the engine process is a recording stand-in,
// since what is checked is what the dispatcher sends it and when it lets a quit go ahead.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { createRequests, type Answer } from "../desktop/src/requests.ts";

class Engine extends EventEmitter {
  sent: { id: number; name: string; input: unknown }[] = [];
  killed = false;
  postMessage(message: { id: number; name: string; input: unknown }): void { this.sent.push(message); }
  kill(): boolean { this.killed = true; return true; }
  answer(id: number, answer: Answer): void { this.emit("message", { ...answer, id }); }
}

function setup() {
  let resolveEnv!: (env: NodeJS.ProcessEnv) => void;
  const env = new Promise<NodeJS.ProcessEnv>((resolve) => { resolveEnv = resolve; });
  const engines: Engine[] = [];
  let quits = 0;
  const shown: string[] = [];
  const requests = createRequests({
    env,
    fork: () => { const engine = new Engine(); engines.push(engine); return engine; },
    quit: () => { quits++; },
    stopFailed: (message) => { shown.push(`${message} (quits so far: ${quits})`); },
  });
  return { requests, resolveEnv, engines, quits: () => quits, shown };
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

// A Send, a sign-in, a routes check and a link import each can start work outside the panel, a Send, sign-in or
// routes check an AI program, here Claude Code, and Add from link a download; one asked for while the login-shell
// lookup still runs, once a quit began, would start in an engine the quit no longer stops.
test("a Send, sign-in, routes check or link import waiting for the login shell when quitting begins is refused and starts no engine", async () => {
  const { requests, resolveEnv, engines, quits } = setup();
  const send = requests.request("packdeck.send", { draftId: "d1", agent: "codex", request: "a".repeat(64) });
  const connect = requests.request("packdeck.account.connect", { route: "grok" });
  const routes = requests.request("packdeck.routes", {});
  const link = requests.request("packdeck.draft.import", { source: "https://github.com/example/ponytail" });
  assert.equal(requests.beginQuit(), true, "the quit waits for the four requests already asked for");
  resolveEnv({ PATH: "/usr/bin" });
  await tick();
  assert.equal(engines.length, 0, "no engine was started");
  assert.deepEqual(await send, { ok: false, message: "Packdeck is closing." });
  assert.deepEqual(await connect, { ok: false, message: "Packdeck is closing." });
  assert.deepEqual(await routes, { ok: false, message: "Packdeck is closing." });
  assert.deepEqual(await link, { ok: false, message: "Packdeck is closing." });
  assert.equal(quits(), 1, "the quit is asked for again once all four have answered");
  assert.deepEqual(await requests.request("packdeck.routes", {}), { ok: false, message: "Packdeck is closing." });
});

// A settings change already asked for still runs when the quit begins, so an agent's settings are not left half changed.
test("a settings change waiting for the login shell when quitting begins still runs before the quit", async () => {
  const { requests, resolveEnv, engines, quits } = setup();
  const apply = requests.request("packdeck.apply", { profile: "p" });
  assert.equal(requests.beginQuit(), true);
  resolveEnv({});
  await tick();
  assert.equal(engines.length, 1);
  assert.deepEqual(engines[0].sent.map((m) => m.name), ["packdeck.apply"]);
  assert.equal(quits(), 0, "the quit waits for the settings change");
  engines[0].answer(engines[0].sent[0].id, { ok: true, value: "applied" });
  assert.deepEqual(await apply, { ok: true, value: "applied", id: engines[0].sent[0].id });
  assert.equal(quits(), 1);
});

// Review finding: a sign-in waits in the engine between the panel's requests, so quitting must ask the engine to stop
// its AI work and wait for its acknowledgement, which comes after each Send and sign-in has cleaned up.
test("quitting with a running engine and nothing pending asks it to stop AI work and quits only after it answers", async () => {
  const { requests, resolveEnv, engines, quits, shown } = setup();
  resolveEnv({});
  const started = requests.request("packdeck.account.connect", { route: "codex" });
  await tick();
  const engine = engines[0];
  engine.answer(engine.sent[0].id, { ok: true, value: { url: "https://auth.openai.com/oauth/authorize" } });
  await started;

  assert.equal(requests.beginQuit(), true, "the quit waits for the engine's answer");
  assert.deepEqual(engine.sent.map((m) => m.name), ["packdeck.account.connect", "packdeck.stop-ai"]);
  assert.equal(quits(), 0);
  assert.equal(requests.beginQuit(), true, "a second quit request does not ask again");
  assert.equal(engine.sent.length, 2);

  engine.answer(engine.sent[1].id, { ok: true, value: null });
  assert.equal(quits(), 1, "the quit goes ahead once the engine acknowledged the stop");
  assert.deepEqual(shown, []);
  assert.equal(requests.beginQuit(), false, "nothing is left to wait for");
  requests.stop();
  assert.equal(engine.killed, true);
});

test("quitting before any engine started waits for nothing", () => {
  const { requests, engines } = setup();
  assert.equal(requests.beginQuit(), false);
  assert.equal(engines.length, 0);
});

test("an engine that exits answers every waiting request and lets the quit go ahead", async () => {
  const { requests, resolveEnv, engines, quits } = setup();
  resolveEnv({});
  const send = requests.request("packdeck.send", { draftId: "d1" });
  await tick();
  assert.equal(requests.beginQuit(), true);
  engines[0].emit("exit", 3);
  assert.deepEqual(await send, { ok: false, message: "The Packdeck engine stopped (exit code 3)." });
  assert.equal(quits(), 1);
});

// Intent: Cancel ends the child, and when Packdeck cannot tell that it did, the person is told so before the app
// quits.
test("a quit whose stop of AI work could not be confirmed shows the engine's message before quitting, whichever answer comes first", async () => {
  for (const order of [[0, 1], [1, 0]]) {
    const { requests, resolveEnv, engines, quits, shown } = setup();
    resolveEnv({});
    const sending = requests.request("packdeck.send", { draftId: "d1" });
    await tick();
    const engine = engines[0];
    assert.equal(requests.beginQuit(), true);
    const message = "Packdeck could not confirm that Claude Code and the programs it started have stopped";
    for (const index of order) engine.answer(engine.sent[index].id, { ok: false, message });
    assert.deepEqual(await sending, { ok: false, message, id: engine.sent[0].id });
    assert.deepEqual(shown, [`${message} (quits so far: 0)`], String(order));
    assert.equal(quits(), 1);
  }
});
