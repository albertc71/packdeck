import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { runInTerminal, terminalDriver, terminalSkipReason } from "./terminal-pty.ts";

// Verify a live PID still belongs to this fixture (via its unique pidFile path in argv) before asserting or signalling it;
// throw on ps lookup failure or signal interruption so an inspection error is never mistaken for process exit.
function pidPresent(pid: number): "own" | "other-user" | "absent" {
  try {
    process.kill(pid, 0);
    return "own";
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ESRCH") return "absent";
    if (code === "EPERM") return "other-user";
    throw error;
  }
}

function fixtureProcessAlive(pid: number, marker: string): boolean {
  if (pidPresent(pid) !== "own") return false;
  const ps = spawnSync("ps", ["-ww", "-o", "command=", "-p", String(pid)], { encoding: "utf8" });
  if (ps.error) throw ps.error;
  if (ps.signal) throw new Error(`ps inspection of PID ${pid} stopped by signal ${ps.signal}`);
  if (ps.status === 0) return ps.stdout.includes(marker);
  if (ps.status === 1 && !ps.stdout.trim() && !ps.stderr.trim() && pidPresent(pid) !== "own") return false;
  throw new Error(`ps inspection of PID ${pid} failed (status ${ps.status}): ${ps.stderr.trim() || "no output"}`);
}

function readPids(pidFile: string): number[] {
  if (!fs.existsSync(pidFile)) return [];
  return fs.readFileSync(pidFile, "utf8").trim().split(/\s+/).filter(Boolean).map(Number).filter((pid) => Number.isInteger(pid) && pid > 0);
}

// Intent: select Python pty.fork() on macOS, util-linux script(1) with single-quote escaping on Linux, and no driver on Windows.
test("terminalDriver picks python3 on macOS, script on Linux, and none on Windows", () => {
  const linux = terminalDriver(["/opt/node/bin/node", "/trial/repo/src/cli.ts", "parts", "allow", "a'b"], "linux");
  assert.deepEqual(linux, {
    command: "script",
    args: ["-qefc", "'/opt/node/bin/node' '/trial/repo/src/cli.ts' 'parts' 'allow' 'a'\\''b'", "/dev/null"],
  });
  const darwin = terminalDriver(["/opt/node/bin/node", "/trial/repo/src/cli.ts"], "darwin");
  assert.equal(darwin?.command, "python3");
  assert.deepEqual(darwin?.args.slice(0, 3), ["-I", "-B", "-c"]);
  assert.deepEqual(darwin?.args.slice(4), ["/opt/node/bin/node", "/trial/repo/src/cli.ts"]);
  assert.equal(terminalDriver(["node"], "win32"), undefined);
});

// Intent: a stalled, SIGTERM/SIGHUP-ignoring, or stopped child inside the pseudo-terminal helper must fail promptly
// once its adverse state is armed and leave no surviving process.
test("runInTerminal bounds timeout cleanup and reaps a stalled child promptly", { skip: terminalSkipReason }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-pty-timeout-"));
  const pidFiles: string[] = [];
  t.after(() => {
    let inspectError: unknown;
    try {
      for (const pidFile of pidFiles) {
        for (const pid of readPids(pidFile)) {
          try {
            if (fixtureProcessAlive(pid, pidFile)) {
              try { process.kill(pid, "SIGKILL"); } catch {}
            }
          } catch (error) {
            inspectError ??= error;
          }
        }
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
    if (inspectError) throw inspectError;
  });
  const env = { PATH: process.env.PATH, HOME: root };
  // Each fixture arms its adverse state and records its PID(s) before printing ARMED so startup time comes out of
  // startupTimeoutMs rather than the short post-ready timeout. Every fixture process carries pidFile in argv so
  // teardown can verify process identity before signalling.
  const cases = process.platform === "darwin"
    ? [
        {
          name: "sigterm-and-sighup-ignoring",
          expectedPids: 1,
          code: [
            'const fs = require("node:fs");',
            'process.on("SIGTERM", () => {});',
            'process.on("SIGHUP", () => {});',
            'fs.writeFileSync(process.argv[1], String(process.pid));',
            'console.log("ARMED");',
            'setInterval(() => {}, 60_000);',
          ].join("\n"),
        },
        {
          name: "stopped",
          expectedPids: 2,
          code: [
            'const fs = require("node:fs");',
            'const { spawn, execFileSync } = require("node:child_process");',
            'process.on("SIGTERM", () => {});',
            'process.on("SIGHUP", () => {});',
            'const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 60_000)", process.argv[1]], { stdio: "ignore" });',
            'fs.writeFileSync(process.argv[1], `${process.pid} ${child.pid}`);',
            'process.kill(child.pid, "SIGSTOP");',
            'while (!/T/.test(execFileSync("/bin/ps", ["-o", "state=", "-p", String(child.pid)], { encoding: "utf8" }))) {}',
            'console.log("ARMED");',
            'setInterval(() => {}, 60_000);',
          ].join("\n"),
        },
        {
          name: "leader-exits-before-signal-ignoring-descendant",
          expectedPids: 2,
          code: [
            'const fs = require("node:fs");',
            'const { spawn } = require("node:child_process");',
            'process.on("SIGTERM", () => process.exit(0));',
            'process.on("SIGHUP", () => process.exit(0));',
            'fs.writeFileSync(process.argv[1], String(process.pid));',
            'const childCode = [',
            '  "const fs = require(\\"node:fs\\");",',
            '  "process.on(\\"SIGTERM\\", () => {});",',
            '  "process.on(\\"SIGHUP\\", () => {});",',
            '  "fs.appendFileSync(process.argv[1], \\" \\" + process.pid);",',
            '  "console.log(\\"ARMED\\");",',
            '  "setInterval(() => {}, 60_000);",',
            '].join("\\n");',
            'spawn(process.execPath, ["-e", childCode, process.argv[1]], { stdio: ["ignore", "inherit", "ignore"] });',
            'setInterval(() => {}, 60_000);',
          ].join("\n"),
        },
      ]
    : [
        {
          name: "stalled",
          expectedPids: 1,
          code: [
            'const fs = require("node:fs");',
            'fs.writeFileSync(process.argv[1], String(process.pid));',
            'console.log("ARMED");',
            'setInterval(() => {}, 60_000);',
          ].join("\n"),
        },
      ];
  for (const item of cases) {
    const pidFile = path.join(root, `${item.name}.pid`);
    pidFiles.push(pidFile);
    const result = await runInTerminal([process.execPath, "-e", item.code, pidFile], {
      env,
      prompt: "NEVER_PRINTED",
      answer: "yes",
      ready: "ARMED",
      startupTimeoutMs: 25_000,
      timeoutMs: 300,
    });
    assert.equal(result.status, null, `${item.name}: expected timeout status null, got ${result.status}`);
    assert.ok(result.text.includes("ARMED"), `${item.name}: child did not arm before timeout`);
    assert.ok(result.afterReadyMs !== undefined && result.afterReadyMs < 15_000, `${item.name}: post-ready cleanup took ${result.afterReadyMs}ms`);
    const pids = readPids(pidFile);
    assert.equal(pids.length, item.expectedPids, `${item.name}: expected ${item.expectedPids} recorded PID(s), got ${pids.length}`);
    if (process.platform === "darwin") {
      for (const pid of pids) {
        assert.equal(fixtureProcessAlive(pid, pidFile), false, `${item.name}: child ${pid} survived timeout cleanup`);
      }
    }
  }

  // Regression for the Darwin forkpty startup window: if stdin closes before the forked child calls
  // setsid(), kill(-pid, 0) raises ESRCH while the child is still live and owned, so cleanup must
  // still signal the child directly and escalate to SIGKILL without leaking it.
  if (process.platform === "darwin") {
    const pidFile = path.join(root, "disconnect-before-setsid.pid");
    pidFiles.push(pidFile);
    const driver = terminalDriver([process.execPath, "-e", "setInterval(() => {}, 60_000)", pidFile], "darwin");
    assert.ok(driver);
    const relayCode = driver.args[3];
    // Wrap pty.fork with real os.openpty + os.fork so the child stays live pre-setsid across the
    // soft-signal grace period while ignoring SIGTERM/SIGHUP, proving direct-PID SIGKILL runs.
    const harness = [
      "import os, pty, signal, sys, time",
      "pid_file = sys.argv[1]",
      "relay_code = sys.argv[2]",
      "target_argv = sys.argv[3:]",
      "def delayed_setsid_fork():",
      "    master, slave = os.openpty()",
      "    pid = os.fork()",
      "    if pid == 0:",
      "        os.close(master)",
      "        signal.signal(signal.SIGTERM, signal.SIG_IGN)",
      "        signal.signal(signal.SIGHUP, signal.SIG_IGN)",
      "        with open(pid_file + '.tmp', 'w') as f:",
      "            f.write(str(os.getpid()))",
      "        os.replace(pid_file + '.tmp', pid_file)",
      "        time.sleep(0.8)",
      "        os.setsid()",
      "        os.dup2(slave, 0)",
      "        os.dup2(slave, 1)",
      "        os.dup2(slave, 2)",
      "        if slave > 2:",
      "            os.close(slave)",
      "        return 0, -1",
      "    os.close(slave)",
      "    deadline = time.monotonic() + 5.0",
      "    while time.monotonic() < deadline:",
      "        if os.path.exists(pid_file) and os.path.getsize(pid_file) > 0:",
      "            return pid, master",
      "        time.sleep(0.01)",
      "    os.write(2, b'disconnect-before-setsid: pid_file marker missing\\n')",
      "    os._exit(98)",
      "pty.fork = delayed_setsid_fork",
      "sys.argv = ['relay', *target_argv]",
      "exec(compile(relay_code, '<python-pty>', 'exec'), {'__name__': '__main__'})",
    ].join("\n");
    const started = Date.now();
    const res = spawnSync(driver.command, ["-I", "-B", "-c", harness, pidFile, relayCode, process.execPath, "-e", "setInterval(() => {}, 60_000)", pidFile], {
      env,
      stdio: ["ignore", "pipe", "pipe"],
      encoding: "utf8",
      timeout: 15_000,
      killSignal: "SIGKILL",
    });
    assert.ifError(res.error);
    assert.equal(res.status, 143, `disconnect-before-setsid: expected exit 143, got ${res.status} (${res.stderr})`);
    assert.ok(Date.now() - started < 10_000, `disconnect-before-setsid: cleanup took ${Date.now() - started}ms`);
    const pids = readPids(pidFile);
    assert.equal(pids.length, 1, `disconnect-before-setsid: expected 1 recorded PID, got ${pids.length}`);
    assert.equal(fixtureProcessAlive(pids[0], pidFile), false, `disconnect-before-setsid: child ${pids[0]} survived pre-setsid disconnect`);

    // Regression for transition after an ESRCH probe: child calls setsid(), spawns a signal-ignoring
    // descendant, and exits into Z after the first kill(-pid, 0) raises ESRCH. Cleanup must stay
    // non-reaping so it still detects and SIGKILLs the descendant, and must signal pid before -pid.
    const transitionPidFile = path.join(root, "setsid-after-esrch.pid");
    pidFiles.push(transitionPidFile);
    const transitionHarness = [
      "import os, pty, select, signal, subprocess, sys, time",
      "pid_file = sys.argv[1]",
      "relay_code = sys.argv[2]",
      "target_argv = sys.argv[3:]",
      "go_r, go_w = os.pipe()",
      "done_r, done_w = os.pipe()",
      "child_pid = None",
      "triggered = False",
      "sig_targets = []",
      "orig_kill = os.kill",
      "def wait_leader_zombie(p):",
      "    deadline = time.monotonic() + 5.0",
      "    while time.monotonic() < deadline:",
      "        res = subprocess.run(['/bin/ps', '-o', 'state=', '-p', str(p)], stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, timeout=1.0)",
      "        if res.returncode == 0 and res.stdout.strip().startswith('Z'):",
      "            return",
      "        time.sleep(0.01)",
      "    os.write(2, b'setsid-after-esrch: leader did not reach zombie state\\n')",
      "    os._exit(96)",
      "def delayed_transition_fork():",
      "    global child_pid",
      "    master, slave = os.openpty()",
      "    p = os.fork()",
      "    if p == 0:",
      "        os.close(master); os.close(go_w); os.close(done_r)",
      "        with open(pid_file + '.tmp', 'w') as f:",
      "            f.write(str(os.getpid()))",
      "        os.replace(pid_file + '.tmp', pid_file)",
      "        os.read(go_r, 1)",
      "        os.close(go_r)",
      "        os.setsid()",
      "        dpid = os.fork()",
      "        if dpid == 0:",
      "            os.close(slave)",
      "            signal.signal(signal.SIGTERM, signal.SIG_IGN)",
      "            signal.signal(signal.SIGHUP, signal.SIG_IGN)",
      "            with open(pid_file, 'a') as f:",
      "                f.write(' ' + str(os.getpid()))",
      "            os.write(done_w, b'1')",
      "            os.close(done_w)",
      "            time.sleep(60)",
      "            os._exit(0)",
      "        os.close(done_w); os.close(slave)",
      "        os._exit(0)",
      "    child_pid = p",
      "    os.close(slave); os.close(go_r); os.close(done_w)",
      "    deadline = time.monotonic() + 5.0",
      "    while time.monotonic() < deadline:",
      "        if os.path.exists(pid_file) and os.path.getsize(pid_file) > 0:",
      "            return p, master",
      "        time.sleep(0.01)",
      "    os.write(2, b'setsid-after-esrch: pid_file marker missing\\n')",
      "    os._exit(98)",
      "def wrapped_kill(target, sig):",
      "    global triggered",
      "    if sig in (signal.SIGTERM, signal.SIGKILL) and child_pid is not None and abs(target) == child_pid:",
      "        sig_targets.append((sig, target))",
      "    try:",
      "        return orig_kill(target, sig)",
      "    except ProcessLookupError:",
      "        if not triggered and child_pid is not None and target == -child_pid and sig == 0:",
      "            triggered = True",
      "            os.close(go_w)",
      "            ready, _, _ = select.select([done_r], [], [], 5.0)",
      "            if not ready or os.read(done_r, 1) != b'1':",
      "                os.write(2, b'setsid-after-esrch: missing descendant ack\\n')",
      "                os._exit(97)",
      "            os.close(done_r)",
      "            wait_leader_zombie(child_pid)",
      "        raise",
      "pty.fork = delayed_transition_fork",
      "os.kill = wrapped_kill",
      "sys.argv = ['relay', *target_argv]",
      "try:",
      "    exec(compile(relay_code, '<python-pty>', 'exec'), {'__name__': '__main__'})",
      "finally:",
      "    for s in (signal.SIGTERM, signal.SIGKILL):",
      "        pair = [t for sig, t in sig_targets if sig == s][:2]",
      "        if pair != [child_pid, -child_pid]:",
      "            os.write(2, f'wrong signal order for {s}: {pair}\\n'.encode())",
      "            os._exit(99)",
    ].join("\n");
    const transStarted = Date.now();
    const transRes = spawnSync(
      driver.command,
      ["-I", "-B", "-c", transitionHarness, transitionPidFile, relayCode, process.execPath, "-e", "setInterval(() => {}, 60_000)", transitionPidFile],
      { env, stdio: ["ignore", "pipe", "pipe"], encoding: "utf8", timeout: 15_000, killSignal: "SIGKILL" },
    );
    assert.ifError(transRes.error);
    assert.equal(transRes.status, 143, `setsid-after-esrch: expected exit 143, got ${transRes.status} (${transRes.stderr})`);
    assert.ok(Date.now() - transStarted < 10_000, `setsid-after-esrch: cleanup took ${Date.now() - transStarted}ms`);
    const transPids = readPids(transitionPidFile);
    assert.equal(transPids.length, 2, `setsid-after-esrch: expected 2 recorded PIDs, got ${transPids.length}`);
    for (const pid of transPids) {
      assert.equal(fixtureProcessAlive(pid, transitionPidFile), false, `setsid-after-esrch: child ${pid} survived transition cleanup`);
    }
  }
});
