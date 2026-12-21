import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { scratchFolder } from "./scratch-folder.ts";
import { runInTerminal, terminalDriver, terminalSkipReason } from "./terminal-pty.ts";
import { alive } from "./timed-command.ts";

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

// Intent: a stalled, SIGTERM-ignoring, or stopped child inside the pseudo-terminal helper must fail promptly on timeout
// and leave no surviving process.
test("runInTerminal bounds timeout cleanup and reaps a stalled child promptly", { skip: terminalSkipReason }, async (t) => {
  const root = scratchFolder(t, "packdeck-pty-timeout-");
  const env = { PATH: process.env.PATH, HOME: root };
  const cases = process.platform === "darwin"
    ? [
        { name: "sigterm-and-sighup-ignoring", script: 'printf %s "$$" > "$1"; printf "READY\\n"; trap "" TERM HUP; exec sleep 60' },
        { name: "stopped", script: 'printf %s "$$" > "$1"; printf "READY\\n"; kill -STOP $$' },
      ]
    : [
        { name: "stalled", script: 'printf %s "$$" > "$1"; printf "READY\\n"; exec sleep 60' },
      ];
  for (const item of cases) {
    const pidFile = path.join(root, `${item.name}.pid`);
    const started = Date.now();
    const result = await runInTerminal(["/bin/sh", "-c", item.script, "sh", pidFile], {
      env,
      prompt: "NEVER_PRINTED",
      answer: "yes",
      timeoutMs: 1_500,
    });
    const elapsedMs = Date.now() - started;
    assert.equal(result.status, null, `${item.name}: expected timeout status null, got ${result.status}`);
    assert.ok(result.text.includes("READY"), `${item.name}: child did not emit READY before timeout`);
    assert.ok(elapsedMs < 15_000, `${item.name}: cleanup took ${elapsedMs}ms`);
    assert.ok(fs.existsSync(pidFile), `${item.name}: stalled child did not start before timeout`);
    const pid = Number(fs.readFileSync(pidFile, "utf8").trim());
    assert.ok(Number.isInteger(pid) && pid > 0, `${item.name}: invalid pid ${pid}`);
    if (process.platform === "darwin") {
      assert.equal(alive(pid), false, `${item.name}: child ${pid} survived timeout cleanup`);
    }
  }
});
