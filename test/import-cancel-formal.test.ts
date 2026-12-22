// Intent: Staged import cancellation reliably aborts pending DNS, HTTP and Git network
// operations on macOS and all platforms even when cancel is written immediately after stage start
// under concurrent load or when fs.watch drops events, errors asynchronously or fails to attach.
// Bounded check: (1) all 44 combinations of 4 watcher modes (real, silent, async-error, sync-throw)
// x (5 cancel phases x 2 cancel sources [cancelImport, external marker file] + 1 no-cancel control),
// asserting abort error, pre-DNS cutoff, response close, empty drafts scratch, watcher close and
// zero leaked intervals; (2) real Git staging cancelled while waiting on the local Git fixture under
// a silent fs.watch across both cancel sources; (3) real-OS concurrent load (64 stages across 8
// workers in fresh directories) and cross-process cancel without mocking fs.watch.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { cancelImport, stageImport } from "../src/import-draft.ts";
import { fetchPublic, type NetworkOptions, type TransportResponse } from "../src/net-guard.ts";
import { PackdeckError } from "../src/store.ts";
import { fixture, localGithubFixture, stageLocalGithub, type FixtureServer } from "./local-git.ts";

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
          staging.catch(() => {});

          await within(assert.rejects(staging, /import cancelled/, label), 5000, label);
          assert.ok(id, `${label}: started callback must supply id`);
          assert.deepEqual(fs.readdirSync(draftsDir), [], `${label}: drafts scratch must be empty`);
          assert.equal(intervals.activeCount(), 0, `${label}: cancel poll interval leaked`);
          assert.equal(watcherStub.opened.length, mode === "silent" || mode === "async-error" ? 1 : 0, `${label}: unexpected watcher count`);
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
        } finally {
          if (asyncTimer !== undefined) clearTimeout(asyncTimer);
          releasePending?.();
          if (staging) await Promise.allSettled([staging]);
          intervals.restore();
          watcherStub.restore();
          fs.rmSync(dir, { recursive: true, force: true });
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
      assert.equal(watcherStub.opened.length, mode === "silent" || mode === "async-error" ? 1 : 0, `${label}: unexpected watcher count after success`);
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
    try {
      const repo = localGithubFixture(dir);
      let draftDir = "";
      const seen: FixtureServer = {
        sent: 0,
        atStart: (startedDir) => { draftDir = startedDir; },
        hold: () => {
          if (seen.held || !draftDir) return false;
          writeCancel(env.PACKDECK_HOME, path.basename(draftDir), source);
          return true;
        },
      };
      await within(
        assert.rejects(stageLocalGithub(env, repo, undefined, {}, [], seen), /import cancelled/, source),
        15000,
        `Git cancel (${source})`,
      );
      assert.equal(seen.held, 1, `${source}: fixture should have held one Git request`);
      assert.equal(seen.heldExpired, undefined, `${source}: Packdeck should stop Git before the fixture's 20s hold`);
      assert.equal(seen.openAtTeardown, 0, `${source}: tunnel connection still open at teardown`);
      assert.deepEqual(fs.readdirSync(draftsDir), [], `${source}: drafts scratch must be empty`);
      assert.equal(intervals.activeCount(), 0, `${source}: interval leaked after Git cancel`);
      assert.equal(watcherStub.opened.length, 1, `${source}: expected one fs.watch handle`);
      for (const handle of watcherStub.opened) assert.equal(handle.closed, true, `${source}: watcher not closed`);
    } finally {
      intervals.restore();
      watcherStub.restore();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

test("real OS cancel aborts 64 concurrent fresh-directory DNS waits across 8 workers and handles cross-process cancel", { timeout: 30000 }, async (t) => {
  // Reproduces the 8-worker fresh-TMPDIR load that intermittently missed FSEvents on macOS.
  const total = 64;
  const workers = 8;
  let next = 0;
  const runWorker = async () => {
    while (true) {
      const index = next++;
      if (index >= total) return;
      const { dir, env } = workspace();
      let releaseLookup: (() => void) | undefined;
      let staging: Promise<unknown> | undefined;
      try {
        let id = "";
        const network: NetworkOptions = {
          lookup: () => {
            cancelImport(env.PACKDECK_HOME, id);
            return new Promise((_resolve, reject) => { releaseLookup = () => reject(new Error("test teardown")); });
          },
        };
        staging = stageImport(env.PACKDECK_HOME, "https://example.com/skills.zip", (started) => { id = started; }, { network });
        staging.catch(() => {});
        await within(
          assert.rejects(staging, /import cancelled/, `concurrent run ${index}`),
          5000,
          `concurrent DNS cancel ${index}`,
        );
        assert.deepEqual(fs.readdirSync(path.join(env.PACKDECK_HOME, "drafts")), []);
      } finally {
        releaseLookup?.();
        if (staging) await Promise.allSettled([staging]);
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  };
  await Promise.all(Array.from({ length: workers }, () => runWorker()));

  // Cross-process cancel: emit the id from inside lookup so the child is already blocked on DNS
  // (past started and the initial synchronous cancel check) when the parent writes dir/cancel.
  const { dir, env } = workspace();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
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
    if (!closed && child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
      await within(childClosed, 5000, "child kill teardown").catch(() => {});
    }
  });

  let stdout = "";
  let stderr = "";
  child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString("utf8"); });
  const startedId = await within(new Promise<string>((resolve, reject) => {
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
      const newline = stdout.indexOf("\n");
      if (newline >= 0) resolve(stdout.slice(0, newline).trim());
    });
    child.once("error", reject);
    child.once("exit", (code) => reject(new Error(`child exited before lookup: code=${code} stderr=${stderr}`)));
  }), 5000, "child lookup id");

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
