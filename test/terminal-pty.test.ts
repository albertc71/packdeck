import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { runInTerminal, terminalDriver, terminalSkipReason } from "./terminal-pty.ts";

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    throw error;
  }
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
  const recordedPids: number[] = [];
  t.after(() => {
    for (const pid of recordedPids) {
      try { process.kill(pid, "SIGKILL"); } catch {}
    }
    fs.rmSync(root, { recursive: true, force: true });
  });
  const env = { PATH: process.env.PATH, HOME: root };
  // Each fixture arms its adverse state and writes its PID(s) before printing ARMED so startup time comes out of
  // startupTimeoutMs rather than the short post-ready timeout.
  const cases = process.platform === "darwin"
    ? [
        {
          name: "sigterm-and-sighup-ignoring",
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
          code: [
            'const fs = require("node:fs");',
            'const { spawn, execFileSync } = require("node:child_process");',
            'process.on("SIGTERM", () => {});',
            'process.on("SIGHUP", () => {});',
            'const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 60_000)"], { stdio: "ignore" });',
            'fs.writeFileSync(process.argv[1], `${process.pid} ${child.pid}`);',
            'process.kill(child.pid, "SIGSTOP");',
            'while (!/T/.test(execFileSync("/bin/ps", ["-o", "state=", "-p", String(child.pid)], { encoding: "utf8" }))) {}',
            'console.log("ARMED");',
            'setInterval(() => {}, 60_000);',
          ].join("\n"),
        },
      ]
    : [
        {
          name: "stalled",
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
    const started = Date.now();
    const result = await runInTerminal([process.execPath, "-e", item.code, pidFile], {
      env,
      prompt: "NEVER_PRINTED",
      answer: "yes",
      ready: "ARMED",
      startupTimeoutMs: 25_000,
      timeoutMs: 300,
    });
    const elapsedMs = Date.now() - started;
    assert.equal(result.status, null, `${item.name}: expected timeout status null, got ${result.status}`);
    assert.ok(result.text.includes("ARMED"), `${item.name}: child did not arm before timeout`);
    assert.ok(elapsedMs < 15_000, `${item.name}: cleanup took ${elapsedMs}ms`);
    assert.ok(fs.existsSync(pidFile), `${item.name}: pid file missing`);
    const pids = fs.readFileSync(pidFile, "utf8").trim().split(/\s+/).map(Number);
    assert.ok(pids.length >= 1 && pids.every((pid) => Number.isInteger(pid) && pid > 0), `${item.name}: invalid pids ${pids}`);
    recordedPids.push(...pids);
    if (process.platform === "darwin") {
      for (const pid of pids) {
        assert.equal(alive(pid), false, `${item.name}: child ${pid} survived timeout cleanup`);
      }
    }
  }
});
