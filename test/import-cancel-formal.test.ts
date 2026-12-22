// Intent: Staged import cancellation reliably aborts pending DNS, HTTP and Git network
// operations on macOS and all platforms even when cancel is written immediately after stage start
// under concurrent load or when fs.watch drops events, errors asynchronously or fails to attach.
// Bounded check: (1) all 44 combinations of 4 watcher modes (real, silent, async-error, sync-throw)
// x (5 cancel phases x 2 cancel sources [cancelImport, external marker file] + 1 no-cancel control),
// asserting abort error, pre-DNS cutoff, response close, empty drafts scratch, watcher close and
// zero leaked intervals; (2) real Git staging cancelled while waiting on the local Git fixture under
// a silent fs.watch across both cancel sources; (3) real HTTPS fixture holding response bodies open
// under 8-worker concurrent load (real watcher) and silent watcher, asserting stage rejection and
// server-side socket close; (4) real-OS concurrent load (64 DNS waits across 8 workers) and
// cross-process cancel without mocking fs.watch; (5) direct fetchPublic abort-close behavior.
// On macOS an import opens no watcher, so there every watcher mode tests the cancel poll alone.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import type http from "node:http";
import https from "node:https";
import type net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { cancelImport, stageImport } from "../src/import-draft.ts";
import { fetchPublic, type NetworkOptions, type TransportResponse } from "../src/net-guard.ts";
import { PackdeckError } from "../src/store.ts";
import { fixture, githubCertificate, localGithubFixture, stageLocalGithub, type FixtureServer } from "./local-git.ts";

const tddSkill = fs.readFileSync(path.join(fixture, "skills", "tdd", "SKILL.md"));
const PUBLIC_IP = { address: "140.82.112.3", family: 4 as const };

function workspace() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-cancel-"));
  const env = {
    ...process.env,
    PACKDECK_HOME: path.join(dir, "library"),
    PACKDECK_REGISTER_CLI: "0",
  };
  return { dir, env };
}

async function within<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`timed out after ${ms} ms waiting for ${what}`)), ms);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

// Joins every sibling worker before returning or throwing so one failure never starts test
// teardown while sibling stages or fixtures are still active.
async function runWorkerPool(total: number, workers: number, runItem: (index: number) => Promise<void>, label: string): Promise<void> {
  let next = 0;
  let stop = false;
  const outcomes = await Promise.allSettled(Array.from({ length: workers }, async () => {
    while (!stop) {
      const index = next++;
      if (index >= total) return;
      try {
        await runItem(index);
      } catch (error) {
        stop = true;
        throw error;
      }
    }
  }));
  const failures = outcomes
    .filter((item): item is PromiseRejectedResult => item.status === "rejected")
    .map((item) => item.reason);
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1) throw new AggregateError(failures, `${failures.length} ${label} workers failed`);
}

async function drainStage(staging: Promise<unknown> | undefined, settled: boolean, release: () => void, ms: number, label: string): Promise<unknown> {
  if (settled || !staging) return undefined;
  release();
  try {
    await within(Promise.allSettled([staging]), ms, label);
    return undefined;
  } catch (error) {
    return error;
  }
}

function combineErrors(primary: unknown, drain: unknown, label: string): void {
  if (primary !== undefined && drain !== undefined) throw new AggregateError([primary, drain], `${label} and teardown drain failed`);
  if (drain !== undefined) throw drain;
  if (primary !== undefined) throw primary;
}

type WatcherMode = "real" | "silent" | "async-error" | "sync-throw";
type CancelPhase = "in-started" | "after-start-async" | "during-dns" | "during-http-headers" | "during-http-body";
type CancelSource = "cancelImport" | "external-marker";

interface StubWatcher {
  closed: boolean;
}

// Tracks timers opened during one stageImport call so a leaked cancel poll fails the case directly.
function trackIntervals() {
  const realSet = globalThis.setInterval;
  const realClear = globalThis.clearInterval;
  const active = new Set<NodeJS.Timeout>();
  globalThis.setInterval = ((...args: Parameters<typeof setInterval>) => {
    const handle = realSet(...args);
    active.add(handle);
    return handle;
  }) as typeof setInterval;
  globalThis.clearInterval = ((handle?: Parameters<typeof clearInterval>[0]) => {
    if (handle !== undefined) active.delete(handle as NodeJS.Timeout);
    return realClear(handle);
  }) as typeof clearInterval;
  return {
    activeCount: () => active.size,
    restore: () => {
      for (const handle of active) realClear(handle);
      active.clear();
      globalThis.setInterval = realSet;
      globalThis.clearInterval = realClear;
    },
  };
}

function installWatcherStub(t: test.TestContext, draftsPrefix: string, mode: WatcherMode) {
  const opened: StubWatcher[] = [];
  if (mode === "real") return { opened, restore: () => {} };
  const realWatch = fs.watch;
  const mock = t.mock.method(fs, "watch", (filename: fs.PathLike, ...args: unknown[]) => {
    const target = path.resolve(String(filename));
    if (!target.startsWith(draftsPrefix + path.sep)) {
      return (realWatch as (...params: unknown[]) => fs.FSWatcher)(filename, ...args);
    }
    if (mode === "sync-throw") {
      throw Object.assign(new Error("EMFILE: too many open files, watch"), { code: "EMFILE" });
    }
    const emitter = new EventEmitter();
    const record: StubWatcher = { closed: false };
    opened.push(record);
    const fake = Object.assign(emitter, {
      close() { record.closed = true; },
      ref() { return fake; },
      unref() { return fake; },
    }) as unknown as fs.FSWatcher;
    if (mode === "async-error") {
      queueMicrotask(() => {
        if (!record.closed) emitter.emit("error", Object.assign(new Error("ENOSPC: watch failed"), { code: "ENOSPC" }));
      });
    }
    return fake;
  });
  return { opened, restore: () => mock.mock.restore() };
}

function writeCancel(home: string, id: string, source: CancelSource) {
  if (source === "cancelImport") {
    cancelImport(home, id);
  } else {
    fs.writeFileSync(path.join(home, "drafts", id, "cancel"), "");
  }
}

test("bounded check (44 cases): staged import cancellation and healthy completion hold across all watcher modes, cancel phases and cancel sources", async (t) => {
  const watcherModes: WatcherMode[] = ["real", "silent", "async-error", "sync-throw"];
  const cancelPhases: CancelPhase[] = ["in-started", "after-start-async", "during-dns", "during-http-headers", "during-http-body"];
  const cancelSources: CancelSource[] = ["cancelImport", "external-marker"];
  let cases = 0;

  for (const mode of watcherModes) {
    for (const phase of cancelPhases) {
      for (const source of cancelSources) {
        const label = `${mode} / ${phase} / ${source}`;
        const { dir, env } = workspace();
        const draftsDir = path.resolve(env.PACKDECK_HOME, "drafts");
        const watcherStub = installWatcherStub(t, draftsDir, mode);
        const intervals = trackIntervals();
        let asyncTimer: NodeJS.Timeout | undefined;
        let releasePending: (() => void) | undefined;
        let staging: Promise<unknown> | undefined;
        let settled = false;
        let primaryError: unknown;
        try {
          let id = "";
          const looked: string[] = [];
          let transportCalls = 0;
          let bodyClosed = false;
          let headerSignalAborted = false;

          const network: NetworkOptions = {
            lookup: (host) => {
              looked.push(host);
              if (phase === "during-dns") {
                writeCancel(env.PACKDECK_HOME, id, source);
                return new Promise((_resolve, reject) => { releasePending = () => reject(new Error("test teardown")); });
              }
              if (phase === "after-start-async") {
                return new Promise((_resolve, reject) => { releasePending = () => reject(new Error("test teardown")); });
              }
              return Promise.resolve([PUBLIC_IP]);
            },
            transport: (_url, _address, signal): Promise<TransportResponse> => {
              transportCalls++;
              if (phase === "during-http-headers") {
                writeCancel(env.PACKDECK_HOME, id, source);
                return new Promise((_resolve, reject) => {
                  releasePending = () => reject(new Error("test teardown"));
                  const onAbort = () => {
                    headerSignalAborted = true;
                    reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
                  };
                  if (signal.aborted) onAbort();
                  else signal.addEventListener("abort", onAbort, { once: true });
                });
              }
              if (phase === "during-http-body") {
                // close() finishes the async iterable cleanly without throwing so fetchPublic
                // must still reject on signal.aborted rather than returning truncated bytes.
                let finishWait: (() => void) | undefined;
                releasePending = () => finishWait?.();
                const body = (async function* () {
                  yield Buffer.from("---\nname: tdd\n");
                  writeCancel(env.PACKDECK_HOME, id, source);
                  await new Promise<void>((resolve) => {
                    if (bodyClosed) resolve();
                    else finishWait = resolve;
                  });
                })();
                return Promise.resolve({
                  status: 200,
                  headers: {},
                  body,
                  close() {
                    bodyClosed = true;
                    finishWait?.();
                  },
                });
              }
              throw new Error(`unexpected transport call in ${label}`);
            },
          };

          staging = stageImport(
            env.PACKDECK_HOME,
            "https://example.com/skills/tdd/SKILL.md",
            (started) => {
              id = started;
              if (phase === "in-started") writeCancel(env.PACKDECK_HOME, started, source);
              if (phase === "after-start-async") {
                asyncTimer = setTimeout(() => writeCancel(env.PACKDECK_HOME, started, source), 10);
              }
            },
            { network },
          );
          staging.then(() => { settled = true; }, () => { settled = true; });

          await within(assert.rejects(staging, /import cancelled/, label), 5000, label);
          assert.ok(id, `${label}: started callback must supply id`);
          assert.deepEqual(fs.readdirSync(draftsDir), [], `${label}: drafts scratch must be empty`);
          assert.equal(intervals.activeCount(), 0, `${label}: cancel poll interval leaked`);
          for (const handle of watcherStub.opened) assert.equal(handle.closed, true, `${label}: watcher not closed`);
          if (phase === "in-started") {
            assert.deepEqual(looked, [], `${label}: DNS lookup ran after start-callback cancel`);
            assert.equal(transportCalls, 0, `${label}: transport ran after start-callback cancel`);
          }
          if (phase === "during-http-headers") {
            assert.equal(headerSignalAborted, true, `${label}: transport AbortSignal never aborted`);
          }
          if (phase === "during-http-body") {
            assert.equal(bodyClosed, true, `${label}: response.close() not called on body cancel`);
          }
          cases++;
        } catch (error) {
          primaryError = error;
        } finally {
          if (asyncTimer !== undefined) clearTimeout(asyncTimer);
          const drainError = await drainStage(staging, settled, () => releasePending?.(), 5000, `bounded stage teardown (${label})`);
          intervals.restore();
          watcherStub.restore();
          if (drainError === undefined) fs.rmSync(dir, { recursive: true, force: true });
          combineErrors(primaryError, drainError, label);
        }
      }
    }

    // Negative control: without a cancel marker, even a failing or silent watcher completes normally.
    const label = `${mode} / no-cancel`;
    const { dir, env } = workspace();
    const draftsDir = path.resolve(env.PACKDECK_HOME, "drafts");
    const watcherStub = installWatcherStub(t, draftsDir, mode);
    const intervals = trackIntervals();
    try {
      const network: NetworkOptions = {
        lookup: async () => [PUBLIC_IP],
        transport: async () => ({
          status: 200,
          headers: { "content-length": String(tddSkill.length) },
          body: (async function* () {
            await new Promise((resolve) => setTimeout(resolve, 40));
            yield tddSkill;
          })(),
          close() {},
        }),
      };
      const draft = await within(
        stageImport(env.PACKDECK_HOME, "https://example.com/skills/tdd/SKILL.md", undefined, { network }),
        5000,
        label,
      );
      assert.ok("choices" in draft, `${label}: expected staged draft`);
      assert.equal(draft.choices.length, 1, `${label}: expected one skill`);
      assert.equal(intervals.activeCount(), 0, `${label}: cancel poll interval leaked after success`);
      for (const handle of watcherStub.opened) assert.equal(handle.closed, true, `${label}: watcher not closed after success`);
      cases++;
    } finally {
      intervals.restore();
      watcherStub.restore();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  assert.equal(cases, 44);
  t.diagnostic(`${cases} bounded cases passed`);
});

test("Git staging aborts cleanly when cancelled while waiting on the host even if fs.watch drops every event", async (t) => {
  for (const source of ["cancelImport", "external-marker"] as CancelSource[]) {
    const { dir, env } = workspace();
    const draftsDir = path.resolve(env.PACKDECK_HOME, "drafts");
    const watcherStub = installWatcherStub(t, draftsDir, "silent");
    const intervals = trackIntervals();
    const seen: FixtureServer = {
      sent: 0,
      connections: [],
    };
    let staging: Promise<unknown> | undefined;
    let settled = false;
    let primaryError: unknown;
    try {
      const repo = localGithubFixture(dir);
      let draftDir = "";
      seen.atStart = (startedDir) => { draftDir = startedDir; };
      seen.hold = () => {
        if (seen.held || !draftDir) return false;
        writeCancel(env.PACKDECK_HOME, path.basename(draftDir), source);
        return true;
      };
      staging = stageLocalGithub(env, repo, undefined, {}, [], seen);
      staging.then(() => { settled = true; }, () => { settled = true; });
      await within(
        assert.rejects(staging, /import cancelled/, source),
        15000,
        `Git cancel (${source})`,
      );
      assert.equal(seen.held, 1, `${source}: fixture should have held one Git request`);
      assert.equal(seen.heldExpired, undefined, `${source}: Packdeck should stop Git before the fixture's 20s hold`);
      assert.equal(seen.openAtTeardown, 0, `${source}: tunnel connection still open at teardown`);
      assert.deepEqual(fs.readdirSync(draftsDir), [], `${source}: drafts scratch must be empty`);
      assert.equal(intervals.activeCount(), 0, `${source}: interval leaked after Git cancel`);
      for (const handle of watcherStub.opened) assert.equal(handle.closed, true, `${source}: watcher not closed`);
    } catch (error) {
      primaryError = error;
    } finally {
      const drainError = await drainStage(
        staging,
        settled,
        () => { for (const socket of seen.connections ?? []) socket.destroy(); },
        10000,
        `Git stage teardown (${source})`,
      );
      intervals.restore();
      watcherStub.restore();
      if (drainError === undefined) fs.rmSync(dir, { recursive: true, force: true });
      combineErrors(primaryError, drainError, `Git cancel (${source})`);
    }
  }
});

test("real HTTPS fixture closes stalled response sockets and rejects stages after early cancel under concurrent load", { timeout: 30000 }, async (t) => {
  const cert = githubCertificate();
  interface HeldEntry {
    home: string;
    id: string;
    source: CancelSource;
    request?: http.ClientRequest;
    response?: http.ServerResponse;
    resolveClosed: () => void;
    closed: Promise<void>;
  }
  const active = new Map<string, HeldEntry>();
  const server = https.createServer(cert, (request, response) => {
    const key = request.url ?? "";
    const entry = active.get(key);
    if (!entry) {
      response.writeHead(404).end();
      return;
    }
    entry.response = response;
    request.resume();
    response.once("close", () => entry.resolveClosed());
    response.writeHead(200, { "content-type": "text/markdown" });
    response.write("---\nname: tdd\n");
    writeCancel(entry.home, entry.id, entry.source);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const { port } = server.address() as net.AddressInfo;

  const loopbackHttps: NetworkOptions["transport"] = (url, _address, signal) => new Promise((resolve, reject) => {
    const req = https.request({
      method: "GET",
      path: url.pathname + url.search,
      signal,
      agent: false,
      host: "127.0.0.1",
      port,
      servername: "github.com",
      ca: cert.cert,
      headers: { host: url.host, "user-agent": "packdeck", accept: "*/*", "accept-encoding": "identity" },
    }, (res) => resolve({
      status: res.statusCode ?? 0,
      headers: res.headers,
      body: res,
      close: () => res.destroy(),
    }));
    const entry = active.get(url.pathname + url.search);
    if (entry) entry.request = req;
    req.on("error", reject);
    req.end();
  });

  const runCase = async (key: string, source: CancelSource, mode: "real" | "silent") => {
    const { dir, env } = workspace();
    const draftsDir = path.resolve(env.PACKDECK_HOME, "drafts");
    const watcherStub = installWatcherStub(t, draftsDir, mode);
    const intervals = mode === "silent" ? trackIntervals() : null;
    let resolveClosed = () => {};
    const closed = new Promise<void>((resolve) => { resolveClosed = resolve; });
    const entry: HeldEntry = { home: env.PACKDECK_HOME, id: "", source, resolveClosed, closed };
    active.set(key, entry);
    let staging: Promise<unknown> | undefined;
    let settled = false;
    let primaryError: unknown;
    try {
      const network: NetworkOptions = {
        lookup: async () => [PUBLIC_IP],
        transport: loopbackHttps,
      };
      staging = stageImport(
        env.PACKDECK_HOME,
        `https://example.com${key}`,
        (started) => { entry.id = started; },
        { network },
      );
      staging.then(() => { settled = true; }, () => { settled = true; });
      await within(assert.rejects(staging, /import cancelled/, `${mode} ${key}`), 5000, `HTTPS cancel (${mode} ${key})`);
      await within(entry.closed, 5000, `HTTPS server socket close (${mode} ${key})`);
      assert.equal(entry.response?.writableEnded, false, `${mode} ${key}: server response should abort before ending`);
      assert.deepEqual(fs.readdirSync(draftsDir), [], `${mode} ${key}: drafts scratch must be empty`);
      if (intervals) assert.equal(intervals.activeCount(), 0, `${mode} ${key}: interval leaked`);
      for (const handle of watcherStub.opened) assert.equal(handle.closed, true, `${mode} ${key}: watcher not closed`);
    } catch (error) {
      primaryError = error;
    } finally {
      const drainError = await drainStage(
        staging,
        settled,
        () => {
          entry.request?.destroy();
          entry.response?.destroy();
        },
        5000,
        `HTTPS stage teardown (${mode} ${key})`,
      );
      active.delete(key);
      intervals?.restore();
      watcherStub.restore();
      if (drainError === undefined) fs.rmSync(dir, { recursive: true, force: true });
      combineErrors(primaryError, drainError, `HTTPS cancel (${mode} ${key})`);
    }
  };

  // 8-worker concurrent HTTPS load (16 held response sockets) with nothing mocked: the OS watcher and the poll, or on
  // macOS the poll alone.
  await runWorkerPool(16, 8, async (index) => {
    const source: CancelSource = index % 2 === 0 ? "cancelImport" : "external-marker";
    await runCase(`/skills/load-${index}/SKILL.md`, source, "real");
  }, "concurrent HTTPS cancel");

  // Deterministic dropped-event watcher on the same real HTTPS socket fixture.
  for (const source of ["cancelImport", "external-marker"] as CancelSource[]) {
    await runCase(`/skills/silent-${source}/SKILL.md`, source, "silent");
  }
});

test("real OS cancel aborts 64 concurrent fresh-directory DNS waits across 8 workers", { timeout: 60000 }, async () => {
  // 8 workers in fresh folders: a load under which macOS drops watch events, so a cancel must not depend on them.
  await runWorkerPool(64, 8, async (index) => {
    const { dir, env } = workspace();
    let releaseLookup: (() => void) | undefined;
    let staging: Promise<unknown> | undefined;
    let settled = false;
    let primaryError: unknown;
    try {
      let id = "";
      const network: NetworkOptions = {
        lookup: () => {
          cancelImport(env.PACKDECK_HOME, id);
          return new Promise((_resolve, reject) => { releaseLookup = () => reject(new Error("test teardown")); });
        },
      };
      staging = stageImport(env.PACKDECK_HOME, "https://example.com/skills.zip", (started) => { id = started; }, { network });
      staging.then(() => { settled = true; }, () => { settled = true; });
      await within(
        assert.rejects(staging, /import cancelled/, `concurrent run ${index}`),
        5000,
        `concurrent DNS cancel ${index}`,
      );
      assert.deepEqual(fs.readdirSync(path.join(env.PACKDECK_HOME, "drafts")), []);
    } catch (error) {
      primaryError = error;
    } finally {
      const drainError = await drainStage(staging, settled, () => releaseLookup?.(), 5000, `concurrent DNS teardown ${index}`);
      if (drainError === undefined) fs.rmSync(dir, { recursive: true, force: true });
      combineErrors(primaryError, drainError, `concurrent DNS cancel ${index}`);
    }
  }, "concurrent DNS cancel");
});

test("real OS cross-process cancel aborts a child stage waiting on DNS and removes its scratch", { timeout: 60000 }, async (t) => {
  // Emit the id from inside lookup so the child is already blocked on DNS
  // (past started and the initial synchronous cancel check) when the parent writes dir/cancel.
  const { dir, env } = workspace();
  const moduleUrl = new URL("../src/import-draft.ts", import.meta.url).href;
  const script = [
    `import { stageImport } from ${JSON.stringify(moduleUrl)};`,
    `let draftId = "";`,
    `try {`,
    `  await stageImport(process.env.PACKDECK_HOME, "https://example.com/skills.zip", (id) => { draftId = id; }, {`,
    `    network: {`,
    `      lookup: () => {`,
    `        process.stdout.write(draftId + "\\n");`,
    `        return new Promise(() => {});`,
    `      },`,
    `    },`,
    `  });`,
    `  process.exit(2);`,
    `} catch (error) {`,
    `  process.stdout.write("ERR:" + (error instanceof Error ? error.message : String(error)) + "\\n");`,
    `}`,
  ].join("\n");
  const child = spawn(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", script], {
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let closed = false;
  const childClosed = new Promise<number | null>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (status) => { closed = true; resolve(status); });
  });
  childClosed.catch(() => {});
  t.after(async () => {
    if (!closed) {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      await within(childClosed, 5000, "child kill teardown");
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  let stdout = "";
  let stderr = "";
  child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString("utf8"); });
  // Give child spawn and module loading its own startup watchdog; the tight 5s cancel
  // deadline below begins only after the child is in lookup and the parent writes cancel.
  const startedId = await within(new Promise<string>((resolve, reject) => {
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
      const newline = stdout.indexOf("\n");
      if (newline >= 0) resolve(stdout.slice(0, newline).trim());
    });
    child.once("error", reject);
    child.once("exit", (code) => reject(new Error(`child exited before lookup: code=${code} stderr=${stderr}`)));
  }), 20000, "child lookup startup");

  assert.match(startedId, /^[0-9a-f-]{36}$/, `unexpected started id: ${startedId}`);
  const cancelOutcome = cancelImport(env.PACKDECK_HOME, startedId);
  assert.ok(
    "cancelling" in cancelOutcome ? cancelOutcome.cancelling === true : cancelOutcome.cancelled === true,
    `unexpected cancelImport outcome: ${JSON.stringify(cancelOutcome)}`,
  );
  const code = await within(childClosed, 5000, "child exit after cross-process cancel");

  assert.equal(code, 0, `unexpected exit ${code}; stdout=${stdout}; stderr=${stderr}`);
  assert.match(stdout, /ERR:import cancelled/);
  assert.deepEqual(fs.readdirSync(path.join(env.PACKDECK_HOME, "drafts")), []);
});

test("fetchPublic closes the response and rejects on abort even if response.close ends the body stream without throwing", async () => {
  // Post-transport abort: signal already aborted when transport resolves must close and reject before reading body.
  {
    const controller = new AbortController();
    let closed = 0;
    let bodyRead = false;
    const network: NetworkOptions = {
      lookup: async () => [PUBLIC_IP],
      transport: async () => {
        controller.abort(new PackdeckError("import cancelled"));
        return {
          status: 200,
          headers: {},
          body: (async function* () { bodyRead = true; yield Buffer.from("never"); })(),
          close() { closed++; },
        };
      },
    };
    await assert.rejects(fetchPublic("https://example.com/file.txt", network, { signal: controller.signal }), /import cancelled/);
    assert.equal(closed, 1);
    assert.equal(bodyRead, false);
  }

  // Mid-body abort: close() ends the async iterable cleanly; fetchPublic must still reject instead of returning truncated bytes.
  {
    const controller = new AbortController();
    let closed = 0;
    let finishWait: (() => void) | undefined;
    const network: NetworkOptions = {
      lookup: async () => [PUBLIC_IP],
      transport: async () => ({
        status: 200,
        headers: {},
        body: (async function* () {
          yield Buffer.from("partial");
          controller.abort(new PackdeckError("import cancelled"));
          await new Promise<void>((resolve) => {
            if (closed > 0) resolve();
            else finishWait = resolve;
          });
        })(),
        close() {
          closed++;
          finishWait?.();
        },
      }),
    };
    await assert.rejects(fetchPublic("https://example.com/file.txt", network, { signal: controller.signal }), /import cancelled/);
    assert.equal(closed, 1);
  }
});
