import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import net, { type AddressInfo } from "node:net";
import test from "node:test";
import { stopBackend } from "./local-git.ts";

const WAIT_TIMEOUT_MS = 5000;

function errno(code: string): NodeJS.ErrnoException {
  return Object.assign(new Error(`kill ${code}`), { code, syscall: "kill" });
}

function withDeadline<T>(promise: Promise<T>, label: string, timeoutMs = WAIT_TIMEOUT_MS): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`timed out waiting for ${label} after ${timeoutMs} ms`)), timeoutMs);
    }),
  ]).finally(() => clearTimeout(timer));
}

function readLine(stream: NodeJS.ReadableStream, timeoutMs = WAIT_TIMEOUT_MS): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    let out = "";
    let timer: ReturnType<typeof setTimeout>;
    const cleanup = () => {
      clearTimeout(timer);
      stream.off("data", onData);
      stream.off("end", onEnd);
      stream.off("error", onError);
    };
    timer = setTimeout(() => {
      cleanup();
      reject(new Error(`timed out waiting for child output after ${timeoutMs} ms`));
    }, timeoutMs);
    const onError = (error: Error) => { cleanup(); reject(error); };
    const onEnd = () => { cleanup(); resolve(out); };
    const onData = (chunk: Buffer | string) => {
      out += String(chunk);
      const newline = out.indexOf("\n");
      if (newline >= 0) {
        cleanup();
        resolve(out.slice(0, newline));
      }
    };
    stream.on("data", onData);
    stream.once("end", onEnd);
    stream.once("error", onError);
  });
}

// Disarms teardown once the owned leader exits so cleanup never signals a reused process ID.
function armGroupCleanup(t: test.TestContext, child: ReturnType<typeof spawn>) {
  let owned = true;
  const disarm = () => { owned = false; };
  child.once("exit", disarm);
  child.once("close", disarm);
  t.after(() => {
    if (!owned || child.exitCode !== null || child.signalCode !== null || !child.pid || child.pid <= 1) return;
    try { process.kill(-child.pid, "SIGKILL"); } catch {}
  });
}

// Synchronously waits while holding the JS thread (so libuv cannot reap the child yet) until macOS
// reports EPERM on the child's process group, confirming an unreaped zombie group.
function waitUntilMacZombieGroup(pid: number, timeoutMs = WAIT_TIMEOUT_MS): boolean {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      process.kill(-pid, 0);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EPERM") return true;
      return false;
    }
  }
  return false;
}

// Synchronously waits while holding the JS thread until ps reports zombie state (Z), which stays
// observable even when a live grandchild in the same process group keeps kill(-pid, 0) succeeding.
function waitUntilZombieState(pid: number, timeoutMs = WAIT_TIMEOUT_MS): boolean {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const ps = spawnSync("ps", ["-o", "state=", "-p", String(pid)], { encoding: "utf8", timeout: WAIT_TIMEOUT_MS });
    if (ps.status === 0 && ps.stdout.trim().startsWith("Z")) return true;
  }
  return false;
}

// On macOS, signaling an unreaped zombie http-backend process group returns EPERM, which
// previously caused uncaught errors in local-git tests and left the fixture HTTPS server open.
test("stopBackend handles macOS zombie group EPERM without masking real permission errors or leaking live descendants", async (t) => {
  if (process.platform === "darwin") {
    // 1. Solo unreaped zombie detached leader (hits real kernel EPERM on macOS).
    // Holding the JS thread between SIGUSR1 and stopBackend prevents libuv from reaping the child
    // before stopBackend runs, reproducing the exact zombie-group window deterministically.
    {
      const child = spawn(
        process.execPath,
        ["-e", 'process.on("SIGUSR1", () => process.exit(0)); process.stdout.write("ready\\n"); setInterval(() => {}, 60000);'],
        { detached: true, stdio: ["ignore", "pipe", "ignore"] },
      );
      const closed = once(child, "close");
      closed.catch(() => {});
      armGroupCleanup(t, child);
      assert.equal(await readLine(child.stdout), "ready");
      process.kill(child.pid!, "SIGUSR1");
      assert.equal(waitUntilMacZombieGroup(child.pid!), true, "expected child to reach macOS zombie-group EPERM before reap");
      assert.equal(child.exitCode, null);
      stopBackend(child);
      await withDeadline(closed, "zombie child close");
      assert.equal(child.exitCode, 0);
    }

    // 2. Unreaped zombie leader with a live grandchild in the same process group: stopBackend must
    // still kill the grandchild through the process group. The grandchild connects over a loopback
    // socket owned by this test rather than inheriting leader stdio (which Node closes on leader
    // exit), so teardown closes the socket instead of ever signaling a bare grandchild PID.
    {
      const server = net.createServer();
      const extraSockets = new Set<net.Socket>();
      let conn: net.Socket | undefined;
      let connClosed: Promise<unknown> | undefined;
      let connEnded = false;
      let serverClosed: Promise<void> | undefined;
      const connected = new Promise<net.Socket>((resolve) => {
        server.on("connection", (socket) => {
          socket.on("error", () => {});
          if (conn) {
            extraSockets.add(socket);
            socket.once("close", () => extraSockets.delete(socket));
            socket.destroy();
            return;
          }
          conn = socket;
          connClosed = once(socket, "close").then(() => { connEnded = true; });
          connClosed.catch(() => {});
          // Stop accepting further connections once the fixture grandchild connects.
          serverClosed = new Promise<void>((done) => server.close(() => done()));
          resolve(socket);
        });
      });
      await withDeadline(new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", resolve);
      }), "grandchild socket listen");
      const { port } = server.address() as AddressInfo;
      t.after(async () => {
        for (const extra of extraSockets) extra.destroy();
        if (conn && !connEnded) {
          conn.end();
          await withDeadline(connClosed!, "grandchild socket cleanup").catch(() => {});
          conn.destroy();
        }
        const closing = serverClosed ?? new Promise<void>((done) => server.close(() => done()));
        await withDeadline(closing, "grandchild server close");
      });

      const grandchildScript = [
        'const net = require("node:net");',
        `const s = net.connect(${port}, "127.0.0.1");`,
        's.on("connect", () => s.write("ready\\n"));',
        's.on("end", () => process.exit(0));',
        's.on("close", () => process.exit(0));',
        's.on("error", () => process.exit(0));',
      ].join(" ");
      const leaderScript = [
        'process.on("SIGUSR1", () => process.exit(0));',
        'const { spawn } = require("node:child_process");',
        `spawn(process.execPath, ["-e", ${JSON.stringify(grandchildScript)}], { stdio: "ignore" });`,
        'setInterval(() => {}, 60000);',
      ].join(" ");
      const leader = spawn(process.execPath, ["-e", leaderScript], { detached: true, stdio: "ignore" });
      const closed = once(leader, "close");
      closed.catch(() => {});
      armGroupCleanup(t, leader);

      const socket = await withDeadline(connected, "grandchild connection");
      assert.equal(await readLine(socket), "ready");
      socket.resume();
      process.kill(leader.pid!, "SIGUSR1");
      assert.equal(waitUntilZombieState(leader.pid!), true, "expected leader to reach zombie state before reap");
      assert.equal(leader.exitCode, null);
      // On macOS, a zombie-only process group rejects kill(-pid, 0) with EPERM, so a passing
      // signal-zero probe here proves the grandchild is still live in the group right now.
      assert.doesNotThrow(() => process.kill(-leader.pid!, 0), "expected live grandchild to keep the detached process group signalable");
      stopBackend(leader);
      await withDeadline(connClosed!, "grandchild termination");
      await withDeadline(closed, "zombie leader close");
      assert.equal(leader.exitCode, 0);
    }

    // 3. Double-stop before reap (mirrors response close followed by server.close teardown).
    {
      const child = spawn(
        process.execPath,
        ["-e", 'process.stdout.write("ready\\n"); setInterval(() => {}, 60000);'],
        { detached: true, stdio: ["ignore", "pipe", "ignore"] },
      );
      const closed = once(child, "close");
      closed.catch(() => {});
      armGroupCleanup(t, child);
      assert.equal(await readLine(child.stdout), "ready");
      stopBackend(child);
      assert.equal(waitUntilMacZombieGroup(child.pid!), true, "expected SIGKILLed child to reach macOS zombie-group EPERM before reap");
      assert.equal(child.exitCode, null);
      stopBackend(child);
      await withDeadline(closed, "double-stopped child close");
      assert.equal(child.signalCode, "SIGKILL");
    }
  }

  for (const directOutcome of ["ok", "ESRCH"] as const) {
    const calls: [number, NodeJS.Signals | number | undefined][] = [];
    stopBackend({ pid: 4242, exitCode: null, signalCode: null }, "darwin", (pid, sig) => {
      calls.push([pid, sig]);
      if (pid < 0) throw errno("EPERM");
      if (directOutcome === "ESRCH") throw errno("ESRCH");
    });
    assert.deepEqual(calls, [[-4242, "SIGKILL"], [4242, "SIGKILL"]], directOutcome);
  }

  // Genuine EPERM on a process this user cannot signal must still throw on macOS.
  const darwinDenied: [number, NodeJS.Signals | number | undefined][] = [];
  assert.throws(() => stopBackend({ pid: 4242, exitCode: null, signalCode: null }, "darwin", (pid, sig) => {
    darwinDenied.push([pid, sig]);
    throw errno("EPERM");
  }), { code: "EPERM" });
  assert.deepEqual(darwinDenied, [[-4242, "SIGKILL"], [4242, "SIGKILL"]]);

  // Non-macOS POSIX platforms do not return EPERM for zombie groups, so EPERM must still throw.
  const linuxDenied: [number, NodeJS.Signals | number | undefined][] = [];
  assert.throws(() => stopBackend({ pid: 4242, exitCode: null, signalCode: null }, "linux", (pid, sig) => {
    linuxDenied.push([pid, sig]);
    throw errno("EPERM");
  }), { code: "EPERM" });
  assert.deepEqual(linuxDenied, [[-4242, "SIGKILL"]]);

  // Non-ESRCH/EPERM errors propagate without fallback.
  const invalidCalls: [number, NodeJS.Signals | number | undefined][] = [];
  assert.throws(() => stopBackend({ pid: 4242, exitCode: null, signalCode: null }, "darwin", (pid, sig) => {
    invalidCalls.push([pid, sig]);
    throw errno("EINVAL");
  }), { code: "EINVAL" });
  assert.deepEqual(invalidCalls, [[-4242, "SIGKILL"]]);

  for (const platform of ["darwin", "linux"] as const) {
    const calls: [number, NodeJS.Signals | number | undefined][] = [];
    stopBackend({ pid: 4242, exitCode: null, signalCode: null }, platform, (pid, sig) => {
      calls.push([pid, sig]);
      throw errno("ESRCH");
    });
    assert.deepEqual(calls, [[-4242, "SIGKILL"]], platform);
  }

  for (const skipped of [
    { pid: undefined, exitCode: null, signalCode: null },
    { pid: 0, exitCode: null, signalCode: null },
    { pid: 1, exitCode: null, signalCode: null },
    { pid: 4242, exitCode: 0, signalCode: null },
    { pid: 4242, exitCode: null, signalCode: "SIGKILL" as NodeJS.Signals },
  ]) {
    let called = 0;
    stopBackend(skipped, "darwin", () => { called++; });
    assert.equal(called, 0);
  }
});
