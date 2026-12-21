import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { stopBackend } from "./local-git.ts";

function errno(code: string): NodeJS.ErrnoException {
  return Object.assign(new Error(`kill ${code}`), { code, syscall: "kill" });
}

// On macOS, signaling an unreaped zombie http-backend process group returns EPERM, which
// previously caused uncaught errors in local-git tests and left the fixture HTTPS server open.
test("stopBackend handles macOS zombie group EPERM without masking real permission errors", () => {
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

// Synchronously waits while holding the JS thread (so libuv cannot reap the child yet) until macOS
// reports EPERM on the child's process group, confirming an unreaped zombie group.
function waitUntilMacZombieGroup(pid: number, timeoutMs = 5000): boolean {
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
function waitUntilZombieState(pid: number, timeoutMs = 5000): boolean {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const ps = spawnSync("ps", ["-o", "state=", "-p", String(pid)], { encoding: "utf8" });
    if (ps.status === 0 && ps.stdout.trim().startsWith("Z")) return true;
  }
  return false;
}

async function waitUntilGone(pid: number, timeoutMs = 5000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") return true;
    }
    await delay(10);
  }
  return false;
}

async function readLine(stream: NodeJS.ReadableStream): Promise<string> {
  let out = "";
  for await (const chunk of stream) {
    out += String(chunk);
    const newline = out.indexOf("\n");
    if (newline >= 0) return out.slice(0, newline);
  }
  return out;
}

test("stopBackend stops real detached backends, unreaped zombies, double-stops, and live grandchildren", async (t) => {
  if (process.platform === "win32") {
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 60000)"], { stdio: "ignore", windowsHide: true });
    t.after(() => { try { child.kill("SIGKILL"); } catch {} });
    await once(child, "spawn");
    const closed = once(child, "close");
    stopBackend(child);
    await closed;
    stopBackend(child);
    return;
  }

  // 1. Solo unreaped zombie detached leader (hits real kernel EPERM on macOS).
  // Holding the JS thread between SIGUSR1 and stopBackend prevents libuv from reaping the child
  // before stopBackend runs, reproducing the exact zombie-group window deterministically.
  {
    const child = spawn(
      process.execPath,
      ["-e", 'process.on("SIGUSR1", () => process.exit(0)); process.stdout.write("ready\\n"); setInterval(() => {}, 60000);'],
      { detached: true, stdio: ["ignore", "pipe", "ignore"] },
    );
    t.after(() => { try { if (child.pid) process.kill(-child.pid, "SIGKILL"); } catch {} });
    const closed = once(child, "close");
    assert.equal(await readLine(child.stdout), "ready");
    process.kill(child.pid!, "SIGUSR1");
    if (process.platform === "darwin") {
      assert.equal(waitUntilMacZombieGroup(child.pid!), true, "expected child to reach macOS zombie-group EPERM before reap");
    } else {
      assert.equal(waitUntilZombieState(child.pid!), true, "expected child to reach zombie state before reap");
    }
    assert.equal(child.exitCode, null);
    stopBackend(child);
    await closed;
    assert.equal(child.exitCode, 0);
  }

  // 2. Unreaped zombie leader with a live grandchild in the same process group: stopBackend must
  // still kill the grandchild through the process group.
  {
    const script = [
      'const { spawn } = require("node:child_process");',
      'const g = spawn(process.execPath, ["-e", "setInterval(() => {}, 60000)"], { stdio: "ignore" });',
      'process.on("SIGUSR1", () => process.exit(0));',
      'process.stdout.write(g.pid + "\\n");',
      'setInterval(() => {}, 60000);',
    ].join(" ");
    const leader = spawn(process.execPath, ["-e", script], { detached: true, stdio: ["ignore", "pipe", "ignore"] });
    t.after(() => { try { if (leader.pid) process.kill(-leader.pid, "SIGKILL"); } catch {} });
    const closed = once(leader, "close");
    const line = await readLine(leader.stdout);
    const grandchildPid = Number(line.trim());
    assert.ok(Number.isInteger(grandchildPid) && grandchildPid > 1, `unexpected grandchild pid: ${line}`);
    t.after(() => { try { process.kill(grandchildPid, "SIGKILL"); } catch {} });
    process.kill(grandchildPid, 0);
    process.kill(leader.pid!, "SIGUSR1");
    assert.equal(waitUntilZombieState(leader.pid!), true, "expected leader to reach zombie state before reap");
    assert.equal(leader.exitCode, null);
    stopBackend(leader);
    await closed;
    assert.equal(leader.exitCode, 0);
    assert.equal(await waitUntilGone(grandchildPid), true, "expected live grandchild in detached process group to be killed");
  }

  // 3. Double-stop before reap (mirrors response close followed by server.close teardown).
  {
    const child = spawn(
      process.execPath,
      ["-e", 'process.stdout.write("ready\\n"); setInterval(() => {}, 60000);'],
      { detached: true, stdio: ["ignore", "pipe", "ignore"] },
    );
    t.after(() => { try { if (child.pid) process.kill(-child.pid, "SIGKILL"); } catch {} });
    const closed = once(child, "close");
    assert.equal(await readLine(child.stdout), "ready");
    stopBackend(child);
    if (process.platform === "darwin") {
      assert.equal(waitUntilMacZombieGroup(child.pid!), true, "expected SIGKILLed child to reach macOS zombie-group EPERM before reap");
    } else {
      assert.equal(waitUntilZombieState(child.pid!), true, "expected SIGKILLed child to reach zombie state before reap");
    }
    assert.equal(child.exitCode, null);
    stopBackend(child);
    await closed;
    assert.equal(child.signalCode, "SIGKILL");
  }
});
