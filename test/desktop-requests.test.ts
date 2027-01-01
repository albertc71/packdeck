// The desktop main process's request dispatch, run without Electron: the engine process is a recording stand-in,
// since what is checked is what the dispatcher sends it and when it lets a quit go ahead.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createWorker } from "../desktop/src/engine-worker.ts";
import { createRequests, shellLimit, type Answer, type EngineRequest, type FsChangeEvent } from "../desktop/src/requests.ts";
import type { ActiveSendSummary } from "../src/panel-requests.ts";
import { defaultHomes, withCustomSkillRoots } from "../src/paths.ts";
import { rebuildReads } from "../src/rebuild-reads.ts";

// Intent source: the goal that tests stop waiting fixed times, which made the login-shell wait a setting.
test("the login shell has five seconds unless its deadline is set to 1 through 60000 milliseconds", () => {
  assert.equal(shellLimit({}), 5000);
  for (const ms of [1, 2000, 60_000]) {
    assert.equal(shellLimit({ PACKDECK_SHELL_TIMEOUT_MS: String(ms) }), ms);
  }
  for (const value of ["", "0", "-1", "1.5", "2e3", " 1", "2ms", "60001", "Infinity"]) {
    assert.equal(shellLimit({ PACKDECK_SHELL_TIMEOUT_MS: value }), 5000, JSON.stringify(value));
  }
});

class Engine extends EventEmitter {
  messages: EngineRequest[] = [];
  get sent() { return this.messages.filter((message) => "id" in message); }
  killed = false;
  postMessage(message: EngineRequest): void { this.messages.push(message); }
  kill(): boolean { this.killed = true; return true; }
  answer(id: number, answer: Answer): void { this.emit("message", { ...answer, id }); }
  // As the engine process says, whenever it changes, whether a program its AI work started may still run.
  report(programs: boolean): void { this.emit("message", { programs }); }
  reportSends(sends: ActiveSendSummary[]): void { this.emit("message", { sends }); }
  fsChanged(event: FsChangeEvent): void { this.emit("message", { fsChanged: event }); }
}

function setup() {
  let resolveEnv!: (env: NodeJS.ProcessEnv) => void;
  const env = new Promise<NodeJS.ProcessEnv>((resolve) => { resolveEnv = resolve; });
  const engines: Engine[] = [];
  const forks: { env: NodeJS.ProcessEnv; pathReady: boolean }[] = [];
  let quits = 0;
  const shown: string[] = [];
  const requests = createRequests({
    env,
    fork: (env, pathReady) => {
      forks.push({ env, pathReady });
      const engine = new Engine();
      engines.push(engine);
      return engine;
    },
    quit: () => { quits++; },
    stopFailed: (message) => { shown.push(`${message} (quits so far: ${quits})`); },
  });
  return { requests, resolveEnv, engines, forks, quits: () => quits, shown };
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

// Intent source: the goal that the app is usable sooner after launch: the first screens are read while the
// login shell still runs, and nothing that can start a program runs before PATH is known.
test("launch forks once, only the initial reads pass the PATH wait, and a restart inherits the resolved environment", async () => {
  const { requests, resolveEnv, engines, forks } = setup();
  requests.launch();
  assert.equal(forks.length, 1);
  assert.ok(forks[0].env === process.env);
  assert.equal(forks[0].pathReady, false);
  const engine = engines[0];
  assert.deepEqual(engine.messages, []);
  const add = requests.request("packdeck.add", { source: "example/pack" });
  const snapshot = requests.request("packdeck.snapshot", {});
  const drafts = requests.request("packdeck.draft.list", {});
  const sends = requests.request("packdeck.send.list", {});
  const read = requests.request("packdeck.read", {});
  await tick();
  assert.deepEqual(engine.messages, [
    { watch: true },
    { id: 2, name: "packdeck.snapshot", input: {} },
    { id: 3, name: "packdeck.draft.list", input: {} },
    { id: 4, name: "packdeck.send.list", input: {} },
  ]);
  engine.answer(2, { ok: true, value: {} });
  engine.answer(3, { ok: true, value: [] });
  engine.answer(4, { ok: true, value: [] });
  await Promise.all([snapshot, drafts, sends]);
  resolveEnv({ PATH: "/login/bin" });
  await tick();
  assert.deepEqual(engine.messages.slice(4), [
    { path: "/login/bin" },
    { id: 1, name: "packdeck.add", input: { source: "example/pack" } },
    { id: 5, name: "packdeck.read", input: {} },
  ]);
  engine.answer(1, { ok: true, value: {} });
  engine.answer(5, { ok: true, value: {} });
  await Promise.all([add, read]);
  engine.emit("exit", 1);
  const routes = requests.request("packdeck.routes", {});
  await tick();
  assert.deepEqual(forks[1], { env: { PATH: "/login/bin" }, pathReady: true });
  assert.deepEqual(engines[1].messages, [{ watch: true }, { id: 6, name: "packdeck.routes", input: {} }]);
  engines[1].answer(6, { ok: true, value: [] });
  await routes;
});

// Intent source: the goal that the app is usable sooner after launch: an engine starts before anything is asked
// of it, and must not hold up a quit.
test("quitting with an unused launch worker waits for nothing and still kills it", async () => {
  const { requests, engines, resolveEnv } = setup();
  resolveEnv({ PATH: "/ready" });
  await tick();
  requests.launch();
  assert.equal(requests.beginQuit(), false);
  assert.deepEqual(engines[0].messages, []);
  requests.stop();
  assert.equal(engines[0].killed, true);
});

// Intent source: the goal that the app is usable sooner after launch: an engine can stop while requests still
// wait for the login shell, and a settings change among them is still made.
test("an early exit fails only sent requests, and quit still waits for settings but refuses AI starts", async () => {
  const { requests, engines, resolveEnv, quits, shown } = setup();
  requests.launch();
  const snapshot = requests.request("packdeck.snapshot", {});
  const routes = requests.request("packdeck.routes", {});
  const setting = requests.request("packdeck.setting", { enabled: true });
  assert.equal(requests.beginQuit(), true);
  engines[0].emit("exit", 3);
  assert.deepEqual(await snapshot, { ok: false, message: "The Packdeck engine stopped (exit code 3)." });
  assert.equal(quits(), 0);
  resolveEnv({ PATH: "/login/bin" });
  await tick();
  assert.deepEqual(await routes, { ok: false, message: "Packdeck is closing." });
  assert.deepEqual(engines[1].messages, [{ id: 3, name: "packdeck.setting", input: { enabled: true } }]);
  assert.equal(quits(), 0);
  engines[1].answer(3, { ok: true, value: {} });
  await setting;
  assert.equal(quits(), 1);
  assert.deepEqual(shown, []);
});

// Intent source: PACK-414 live watcher dispatch and window-close disposal, and the goal that an item added just after the
// panel's first list was read shows without Refresh.
test("the first list starts watching before it is read, fsChanged events are forwarded, a new engine watches again, and a closed panel or a quit stops it", async () => {
  let resolveEnv!: (env: NodeJS.ProcessEnv) => void;
  const env = new Promise<NodeJS.ProcessEnv>((resolve) => { resolveEnv = resolve; });
  const engines: Engine[] = [];
  const fsEvents: FsChangeEvent[] = [];
  const requests = createRequests({
    env,
    fork: () => {
      const engine = new Engine();
      engines.push(engine);
      return engine;
    },
    quit: () => undefined,
    stopFailed: () => undefined,
    onFsChange: (event) => fsEvents.push(event),
  });
  resolveEnv({ PATH: "/ready" });
  await tick();
  const first = requests.request("packdeck.snapshot", {});
  await tick();
  assert.deepEqual(engines[0].messages, [{ watch: true }, { id: 1, name: "packdeck.snapshot", input: {} }]);
  engines[0].answer(1, { ok: true, value: {} });
  await first;
  engines[0].fsChanged({ paths: ["/home/.packdeck/switches.json"], at: 123 });
  assert.deepEqual(fsEvents, [{ paths: ["/home/.packdeck/switches.json"], at: 123 }]);

  engines[0].emit("exit", 1);
  const pending = requests.request("packdeck.snapshot", {});
  await tick();
  assert.deepEqual(engines[1].messages, [
    { watch: true },
    { id: 2, name: "packdeck.snapshot", input: {} },
  ]);
  engines[1].answer(2, { ok: true, value: {} });
  await pending;

  requests.stopWatching();
  assert.deepEqual(engines[1].messages.at(-1), { watch: false });

  const reopened = requests.request("packdeck.snapshot", {});
  await tick();
  assert.deepEqual(engines[1].messages.slice(-2), [{ watch: true }, { id: 3, name: "packdeck.snapshot", input: {} }]);
  engines[1].answer(3, { ok: true, value: {} });
  await reopened;
  requests.beginQuit();
  assert.deepEqual(engines[1].messages.slice(-2).map((m) => ("watch" in m ? `watch:${m.watch}` : "name" in m ? m.name : "path")), ["watch:false", "packdeck.stop-ai"]);
});

// Intent source: the goal that an item added between the panel's list and the start of watching, or before a refresh first
// watches its folder, shows without Refresh. The real dispatcher, worker and file system run it; the list's handler adds
// the item as soon as it has read the folder, which is the moment nothing used to report.
test("an item added as soon as a list has read its folder is reported, for the first list and for a folder a later list is the first to find", async (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-list-gap-")));
  // Nothing watches the folder that holds this one, so only the refresh after a list can report it.
  const later = path.join(root, "own-skills");
  const homes = withCustomSkillRoots(defaultHomes(root), [{ id: "own", path: later }]);
  const present = path.join(homes.claude, "skills");
  for (const dir of [homes.packdeck, present]) fs.mkdirSync(dir, { recursive: true });
  const reported: string[] = [];
  let addAfterList = "";
  let dispose = () => {};
  t.after(() => {
    dispose();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const requests = createRequests({
    env: Promise.resolve({}),
    fork: () => {
      const handle = createWorker({}, true, () => ({
        "packdeck.snapshot": () => {
          const list = [present, later].flatMap((dir) => fs.existsSync(dir) ? fs.readdirSync(dir) : []);
          fs.mkdirSync(addAfterList);
          return list;
        },
      }), { onFsChange: (event) => engine.fsChanged(event), watcherOptions: { reads: () => rebuildReads(homes), debounceMs: 20 } });
      const engine = new Engine();
      // As the engine process does, in the order its port brought them: a list, then the refresh, then the answer.
      engine.postMessage = (message) => void setImmediate(() => {
        const value = handle(message);
        if (!("id" in message)) return;
        handle.afterRequest(message.name);
        engine.answer(message.id, { ok: true, value });
      });
      dispose = handle.dispose;
      return engine;
    },
    quit: () => undefined,
    stopFailed: () => undefined,
    onFsChange: (event) => reported.push(...event.paths),
  });
  const list = async (added: string) => {
    addAfterList = added;
    const answer = await requests.request("packdeck.snapshot", {});
    assert.ok(answer.ok);
    assert.deepEqual(answer.value, [], "the list was read before the item was added");
  };
  const arrives = async (file: string) => {
    for (let i = 0; i < 100 && !reported.includes(file); i++) await delay(20);
    assert.ok(reported.includes(file), `expected ${file} in ${JSON.stringify(reported)}`);
  };

  await list(path.join(present, "beside-first-list"));
  await arrives(path.join(present, "beside-first-list"));
  fs.rmdirSync(path.join(present, "beside-first-list"));

  fs.mkdirSync(later);
  await list(path.join(later, "beside-later-list"));
  await arrives(later);
});

// Intent source: the goal that outside edits show in the open window without Refresh: the worker follows Packdeck's
// folder, follows an agent's folder that appears once a list is read again, and reports nothing after it stops watching.
test("createWorker starts, reconciles on scan/customRoot, and disposes its watcher cleanly", async () => {
  // The stand-in disk knows these folders only by this spelling, and the worker asks for them as path.join spells them,
  // which on Windows is with backslashes.
  const packdeckHome = path.join(os.tmpdir(), "pd-watch-test");
  const claudeHome = path.join(os.tmpdir(), "pd-claude-test");
  const seen: FsChangeEvent[] = [];
  let changeSwitches: (() => void) | null = null;
  let closes = 0;
  let claudePresent = false;
  const handle = createWorker(
    { PACKDECK_HOME: packdeckHome, PACKDECK_CLAUDE_HOME: claudeHome },
    true,
    () => ({ "packdeck.scan": () => ({ ok: true }) }),
    {
      onFsChange: (event) => seen.push(event),
      watcherOptions: {
        debounceMs: 0,
        lstat: (target) => ({
          isDirectory: () => target === packdeckHome || (claudePresent && target === claudeHome),
          isFile: () => false,
          isSymbolicLink: () => false,
        }),
        realpath: (target) => target,
        watchDir: (dir, listener) => {
          if (dir === packdeckHome) changeSwitches = () => listener("change", "switches.json");
          return { close: () => { closes++; }, unref: () => undefined };
        },
      },
    },
  );
  handle({ watch: true });
  assert.equal(handle.watcherCount(), 1);
  claudePresent = true;
  handle.afterRequest("packdeck.scan");
  assert.equal(handle.watcherCount(), 2);
  changeSwitches!();
  handle({ watch: false });
  assert.equal(handle.watcherCount(), 0);
  assert.equal(closes, 2);
  handle.dispose();
  // Timers of one length fire in the order they were set, so a report still waiting would arrive before this ends.
  await delay(0);
  assert.deepEqual(seen, []);
});

// Intent source: the goal that the app is usable sooner after launch, without running a program under the PATH
// the app was started with.
test("the worker refuses commands before PATH and rebuilds handlers that captured the inherited PATH", () => {
  const env = { PATH: "/inherited" };
  const ran: string[] = [];
  const handle = createWorker(env, false, () => {
    const captured = env.PATH;
    return {
      "packdeck.snapshot": () => "snapshot",
      "packdeck.draft.list": () => [],
      "packdeck.routes": () => ran.push(captured),
    };
  });
  assert.equal(handle({ id: 1, name: "packdeck.snapshot", input: {} }), "snapshot");
  assert.deepEqual(handle({ id: 2, name: "packdeck.draft.list", input: {} }), []);
  assert.throws(() => handle({ id: 3, name: "packdeck.routes", input: {} }), /waiting for PATH/);
  assert.deepEqual(ran, []);
  handle({ path: "/login/bin" });
  handle({ id: 4, name: "packdeck.routes", input: {} });
  assert.deepEqual(ran, ["/login/bin"]);
});

// A Send, a sign-in, a routes check, a link import and a hook test each can start work outside the panel, a Send,
// sign-in or routes check an AI program, here Claude Code, Add from link a download, and a hook test the tested hook
// command; one asked for while the login-shell lookup still runs, once a quit began, would start in an engine the quit
// no longer stops.
test("a Send, sign-in, routes check, link import or hook test waiting for the login shell when quitting begins is refused and starts no engine", async () => {
  const { requests, resolveEnv, engines, quits } = setup();
  const send = requests.request("packdeck.send", { draftId: "d1", agent: "codex", request: "a".repeat(64) });
  const connect = requests.request("packdeck.account.connect", { route: "grok" });
  const routes = requests.request("packdeck.routes", {});
  const link = requests.request("packdeck.draft.import", { source: "https://github.com/example/ponytail" });
  const hookTest = requests.request("packdeck.hook.test", { id: "h1", previewHash: "a".repeat(64) });
  assert.equal(requests.beginQuit(), true, "the quit waits for the five requests already asked for");
  resolveEnv({ PATH: "/usr/bin" });
  await tick();
  assert.equal(engines.length, 0, "no engine was started");
  assert.deepEqual(await send, { ok: false, message: "Packdeck is closing." });
  assert.deepEqual(await connect, { ok: false, message: "Packdeck is closing." });
  assert.deepEqual(await routes, { ok: false, message: "Packdeck is closing." });
  assert.deepEqual(await link, { ok: false, message: "Packdeck is closing." });
  assert.deepEqual(await hookTest, { ok: false, message: "Packdeck is closing." });
  assert.equal(quits(), 1, "the quit is asked for again once all five have answered");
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

// Intent source: the goal that quitting waits for the engine to stop its AI work, and only when there is an engine.
test("quitting before any engine started waits for nothing", () => {
  const { requests, engines } = setup();
  assert.equal(requests.beginQuit(), false);
  assert.equal(engines.length, 0);
});

// Found on a real Windows PC: the app closed in the middle of its work on the PATH entry.
test("a quit waits for the main process's own work, whether it succeeds or fails, and refuses to start more", async () => {
  for (const fails of [false, true]) {
    const { requests, quits } = setup();
    let end!: () => void;
    const steps: string[] = [];
    const work = requests.finish(async () => {
      await new Promise<void>((resolve) => { end = resolve; });
      steps.push(`cleaned up before quit ${quits()}`);
      if (fails) throw new Error("PowerShell failed");
      return "read";
    });
    assert.equal(requests.beginQuit(), true);
    await assert.rejects(requests.finish(async () => { steps.push("started late"); }), /Packdeck is closing/);
    assert.equal(quits(), 0);
    end();
    if (fails) await assert.rejects(work, /PowerShell failed/);
    else assert.equal(await work, "read");
    assert.deepEqual(steps, ["cleaned up before quit 0"]);
    assert.equal(quits(), 1);
    assert.equal(requests.beginQuit(), false);
  }
});

// Intent: after a forced end the next start lets the person remove the packdeck command from the app. The command counts as
// Packdeck's from the start of its install, so Settings, opened again meanwhile, could remove it before its PATH entry is in.
test("the main process's own work runs one at a time, in order, and one that fails does not stop the next", async () => {
  const { requests } = setup();
  const steps: string[] = [];
  const work = (name: string, fails = false) => requests.finish(async () => {
    steps.push(`${name} starts`);
    await tick();
    steps.push(`${name} ends`);
    if (fails) throw new Error(`${name} failed`);
    return name;
  });
  const install = work("install", true), status = work("status"), remove = work("remove");
  await assert.rejects(install, /install failed/);
  assert.deepEqual([await status, await remove], ["status", "remove"]);
  assert.deepEqual(steps, ["install starts", "install ends", "status starts", "status ends", "remove starts", "remove ends"]);
});

// Intent: stopping the idle engine never cuts off work in progress. desktop-release-order.test.ts walks that rule over requests
// and windows; this one covers the packdeck command's work, which the main process does itself, one piece after another.
test("the idle engine is kept until the last of the main process's own work ends, also work that starts while the engine is asked, and then stops", async () => {
  const { requests, resolveEnv, engines } = setup();
  resolveEnv({});
  requests.launch();
  const [engine] = engines;
  const ends: (() => void)[] = [];
  const work = () => requests.finish(() => new Promise<void>((resolve) => { ends.push(resolve); }));
  const release = () => requests.release(() => true);
  const install = work(), remove = work();
  await tick();
  assert.equal(ends.length, 1, "remove waits for install");
  assert.equal(await release(), false);
  ends[0]();
  await install;
  assert.equal(await release(), false);
  await tick();
  ends[1]();
  await remove;

  const read = requests.request("packdeck.read", {});
  await tick();
  engine.answer(engine.sent[0].id, { ok: true, value: null });
  await read;
  const asked = release();
  const late = work();
  await tick();
  const idle = () => engine.sent.filter((message) => message.name === "packdeck.idle");
  engine.answer(idle()[0].id, { ok: true, value: true });
  assert.equal(await asked, false);
  assert.equal(engine.killed, false);
  ends[2]();
  await late;

  const last = release();
  await tick();
  engine.answer(idle()[1].id, { ok: true, value: true });
  assert.equal(await last, true);
  assert.equal(engine.killed, true);
});

// Intent source: the goal that quitting waits for the engine to stop its AI work; an engine that is gone never answers.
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
    const sending = requests.request("packdeck.send", { draftId: "d1", agent: "claude" });
    await tick();
    const engine = engines[0];
    // The Send's program starts, and a stop that could not be confirmed keeps it reported as running.
    engine.report(true);
    assert.equal(requests.beginQuit(), true);
    const message = "Packdeck could not confirm that Claude Code and the programs it started have stopped";
    for (const index of order) engine.answer(engine.sent[index].id, { ok: false, message });
    assert.deepEqual(await sending, { ok: false, message, id: engine.sent[0].id });
    assert.deepEqual(shown, [`${message} (quits so far: 0)`], String(order));
    assert.equal(quits(), 1);
  }
});

// Intent: an engine process that has stopped, as a SIGTERM to the app's whole process group stops it, makes the quit
// say Packdeck could not confirm its AI work stopped only when a program the engine started may really still run;
// otherwise nothing holds the quit open behind that message.
// Rule: quitting says it, once and before the quit goes ahead, exactly when an engine answers the quit's stop that it
// could not confirm its AI work stopped, or an engine stopped before answering while work it was asked for that can run
// a program of its own had not finished: a routes check, a Send through Claude Code or Antigravity, or a link import.
// A sign-in, or a Send through a Packdeck sign-in, which the engine process makes itself, never makes it say so. This
// holds whatever order the engine's exit, the quit and the engine's messages come in.
// Bounded check: every order of one engine's messages for one piece of work of each kind, one quit and one exit, with
// no later engine, and with a later engine that a settings request started after the exit, whose own stop is confirmed
// or not.
test("the quit says Packdeck could not confirm its AI work stopped exactly when a program the engine started may still run, in every order", async (t) => {
  const UNCONFIRMED = "Packdeck could not confirm that Claude Code and the programs it started have stopped";
  const REFUSED = "PACKDECK_COMMAND_TIMEOUT_MS must be a whole number of milliseconds above zero";
  const EXITED = "The Packdeck engine stopped (exit code 15).";
  const stopped: Answer = { ok: true, value: { stopped: true } };
  type Event = "running" | "ended" | "answered" | "quit" | "exit" | "stop answered" | "restart" | "later stop answered";
  // program: whether the work can run a program of its own, as the rule lists.
  // messages: the engine's own, in the order it sends them: its reports that a program may run ("running", "ended")
  // and its answer to the request. Its answer to the quit's stop comes only after stopAfter, as it waits for the work to
  // finish stopping. finishedBy: the message after which the work can no longer run anything; null when its stop was
  // never confirmed.
  type Work = { request: string | null; input: unknown; program: boolean; messages: Event[]; stopAfter: Event | null; finishedBy: Event | null; answer: Answer; stopAnswer: Answer; unconfirmed: boolean };
  const send = (request: string, input: unknown): Work => ({ request, input, program: true, messages: ["running", "ended", "answered"], stopAfter: "ended", finishedBy: "answered", answer: { ok: false, message: "Send cancelled" }, stopAnswer: stopped, unconfirmed: false });
  // A link import answers with its draft and runs on until it ends.
  const imported: Work = { request: "packdeck.draft.import", input: { source: "https://github.com/example/ponytail" }, program: true, messages: ["running", "answered", "ended"], stopAfter: "ended", finishedBy: "ended", answer: { ok: true, value: { id: "d1" } }, stopAnswer: stopped, unconfirmed: false };
  // The engine never reports a program for work that runs none; its answer to the quit's stop comes after the work's.
  const programFree = (request: string, input: unknown, answer: Answer): Work => ({ request, input, program: false, messages: ["answered"], stopAfter: "answered", finishedBy: "answered", answer, stopAnswer: stopped, unconfirmed: false });
  const kinds: Record<string, Work> = {
    "no AI work": { request: null, input: {}, program: false, messages: [], stopAfter: null, finishedBy: null, answer: stopped, stopAnswer: stopped, unconfirmed: false },
    "a Claude Code Send": send("packdeck.send", { draftId: "d1", agent: "claude" }),
    "an Ask Send through Claude Code": send("packdeck.ask.send", { conversation: null, text: "Where can I add a tag?", agent: "claude" }),
    "an Ask Packdeck Send through Claude Code": send("packdeck.plan.send", { conversation: null, text: "Switch off the Grok Build route", agent: "claude" }),
    "an Organizer Send through Claude Code": send("packdeck.organize.send", { page: 0, agent: "claude" }),
    "an Antigravity Send": send("packdeck.send", { draftId: "d1", agent: "antigravity" }),
    "a routes check": send("packdeck.routes", {}),
    "a link import": imported,
    "a Codex Send": programFree("packdeck.send", { draftId: "d1", agent: "codex" }, { ok: false, message: "Send cancelled" }),
    "an Ask Send through Codex": programFree("packdeck.ask.send", { conversation: null, text: "Where can I add a tag?", agent: "codex" }, { ok: false, message: "Send cancelled" }),
    "an Ask Packdeck Send through Codex": programFree("packdeck.plan.send", { conversation: null, text: "Switch off the Grok Build route", agent: "codex" }, { ok: false, message: "Send cancelled" }),
    "an Organizer Send through Grok Build": programFree("packdeck.organize.send", { page: 0, agent: "grok" }, { ok: false, message: "Send cancelled" }),
    // A sign-in answers with its link and waits on for the person, inside the engine process.
    "a ChatGPT sign-in": programFree("packdeck.account.connect", { route: "codex" }, { ok: true, value: { session: "s1" } }),
    // Its program stays reported as running, and the engine answers both the Send and the quit's stop with that error.
    "a Claude Code Send whose stop could not be confirmed": { request: "packdeck.send", input: { draftId: "d1", agent: "claude" }, program: true, messages: ["running", "answered"], stopAfter: "running", finishedBy: null, answer: { ok: false, message: UNCONFIRMED }, stopAnswer: { ok: false, message: UNCONFIRMED }, unconfirmed: true },
    // An engine that refused to start runs nothing and answers every request, in the order asked, with its refusal.
    "an engine that refused to start": { request: "packdeck.send", input: { draftId: "d1", agent: "claude" }, program: true, messages: ["answered"], stopAfter: "answered", finishedBy: "answered", answer: { ok: false, message: REFUSED }, stopAnswer: { ok: false, message: REFUSED }, unconfirmed: false },
  };

  type Later = "none" | "stop confirmed" | "stop not confirmed";
  function* orders(work: Work, later: boolean, done: Event[] = []): Generator<Event[]> {
    const has = (event: Event) => done.includes(event);
    const alive = !has("exit");
    const stopSent = has("quit") && (alive || done.indexOf("quit") < done.indexOf("exit"));
    const next: Event[] = [];
    const message = work.messages.find((event) => !has(event));
    if (alive && message) next.push(message);
    if (!has("quit")) next.push("quit");
    if (alive) next.push("exit");
    if (stopSent && alive && !has("stop answered") && (work.stopAfter === null || has(work.stopAfter))) next.push("stop answered");
    if (later && !alive && !has("quit") && !has("restart")) next.push("restart");
    if (has("restart") && has("quit") && !has("later stop answered")) next.push("later stop answered");
    if (!next.length) {
      if (!later || has("restart")) yield done;
      return;
    }
    for (const event of next) yield* orders(work, later, [...done, event]);
  }

  // Worked out from the rule alone: the engine's own answer to the stop when it gave one, otherwise whether the work
  // had finished before the engine stopped, and then the later engine's answer to the stop. The first of these is
  // said.
  function expected(work: Work, events: Event[], later: Later): string | null {
    if (events.includes("stop answered")) return work.unconfirmed ? UNCONFIRMED : null;
    const finished = work.finishedBy !== null && events.includes(work.finishedBy) && events.indexOf(work.finishedBy) < events.indexOf("exit");
    if (work.program && !finished) return EXITED;
    return later === "stop not confirmed" && events.includes("later stop answered") ? UNCONFIRMED : null;
  }

  let cases = 0;
  for (const [kind, work] of Object.entries(kinds)) {
    for (const later of ["none", "stop confirmed", "stop not confirmed"] as const) {
      for (const events of orders(work, later !== "none")) {
        cases++;
        const label = `${kind}, later engine ${later}: ${events.join(", ")}`;
        const { requests, resolveEnv, engines, quits, shown } = setup();
        resolveEnv({});
        void requests.request(work.request ?? "packdeck.snapshot", work.input);
        await tick();
        const engine = engines[0];
        const asked = engine.sent[0].id;
        if (work.request === null) engine.answer(asked, { ok: true, value: null });
        const stopOf = (of: Engine) => of.sent.find((message) => message.name === "packdeck.stop-ai")!.id;
        let waits = false;
        for (const event of events) {
          if (event === "running") engine.report(true);
          else if (event === "ended") engine.report(false);
          else if (event === "answered") engine.answer(asked, work.answer);
          else if (event === "quit") waits = requests.beginQuit();
          else if (event === "exit") engine.emit("exit", 15);
          else if (event === "stop answered") engine.answer(stopOf(engine), work.stopAnswer);
          else if (event === "restart") {
            const applied = requests.request("packdeck.apply", { profile: "p" });
            await tick();
            engines[1].answer(engines[1].sent[0].id, { ok: true, value: "applied" });
            await applied;
            // A Send the later engine runs, whose stop could not be confirmed, stays reported as running.
            if (later === "stop not confirmed") engines[1].report(true);
          } else engines[1].answer(stopOf(engines[1]), later === "stop not confirmed" ? { ok: false, message: UNCONFIRMED } : stopped);
        }
        const want = expected(work, events, later);
        assert.deepEqual(shown, want ? [`${want} (quits so far: 0)`] : [], label);
        // The quit goes ahead: at once when nothing is left to wait for, otherwise once the last answer came.
        assert.equal(quits(), waits ? 1 : 0, label);
      }
    }
  }
  t.diagnostic(`${cases} orders`);
});

// Intent: active Send and permission updates pushed by the engine reach main immediately and clear if the
// engine exits unexpectedly.
test("sends updates are forwarded to onSends and cleared when the active engine exits", async () => {
  const engines: Engine[] = [];
  const seen: ActiveSendSummary[][] = [];
  const requests = createRequests({
    env: Promise.resolve({ PATH: "/bin" }),
    fork: () => {
      const engine = new Engine();
      engines.push(engine);
      return engine;
    },
    quit: () => undefined,
    stopFailed: () => undefined,
    onSends: (sends) => seen.push(sends),
  });
  requests.launch();
  const active: ActiveSendSummary = {
    send: "s1",
    target: "11111111-1111-4111-8111-111111111111",
    scope: "draft",
    title: "Mix: Testing",
    request: "a".repeat(64),
    kind: "mix",
    label: "Antigravity",
    model: null,
    startedAt: 100,
    cancelling: false,
    permission: { number: 1, title: "Run command" },
  };
  engines[0].reportSends([active]);
  assert.deepEqual(seen, [[active]]);
  engines[0].emit("exit", 1);
  assert.deepEqual(seen, [[active], []]);
});

// Intent: structured leftover detail attached to a failed engine answer crosses request dispatch intact.
test("failed engine answers preserve optional detail while plain failures omit it", async () => {
  const { engines, requests, resolveEnv } = setup();
  resolveEnv({ PATH: "/bin" });
  const detail = {
    headline: "Restored settings, with 1 leftover folder.",
    folders: [{ folder: "/demo/.cursor/skills/mine", summary: "Skill mine stayed switched off (something else is already there).", removable: false }],
    other: [],
    details: ["mine (Cannot restore mine: /demo/.cursor/skills/mine already exists)"],
  };
  const first = requests.request("packdeck.restore", {});
  await tick();
  engines[0].answer(engines[0].sent[0].id, { ok: false, message: "Restored settings, but 1 quarantined folder(s) stayed in disabled: mine", detail });
  assert.deepEqual(await first, {
    ok: false,
    id: engines[0].sent[0].id,
    message: "Restored settings, but 1 quarantined folder(s) stayed in disabled: mine",
    detail,
  });

  const second = requests.request("packdeck.restore", {});
  await tick();
  engines[0].answer(engines[0].sent[1].id, { ok: false, message: "What Restore would do has changed since that list, so it changed nothing." });
  const plain = await second;
  assert.equal(plain.ok, false);
  assert.equal("detail" in plain, false);
});
