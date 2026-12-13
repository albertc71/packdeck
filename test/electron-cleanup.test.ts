import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { text } from "node:stream/consumers";
import test from "node:test";
import { runElectronProof, watchElectron } from "../desktop/test/electron-cleanup.ts";

// The desktop proof incident hid a signal behind passing UI checks and also occurred after a locator timeout.
test("proofs disconnect and quit main first, retaining both UI and exit failures", { skip: process.platform === "win32" }, async (t) => {
  const kill = process.kill.bind(process);
  for (const failUI of [false, true]) {
    for (const [onTerm, failure] of [
      ["process.exit(0)", null],
      ["process.exit(7)", /code 7/],
      ['process.kill(process.pid, "SIGKILL")', /on SIGKILL/],
      ["", /did not quit.*SIGKILL/],
    ] as const) {
      const ui = new Error("locator timed out");
      const events: string[] = [];
      let group: number;
      const sweep = t.mock.method(process, "kill", (target, name) => {
        assert.equal(target, group);
        events.push(`group ${name}`);
        return kill(target, name);
      });
      const script = `process.on('SIGTERM', () => { ${onTerm} }); process.send('ready'); setTimeout(() => process.exit(99), 10000)`;
      const proof = runElectronProof(process.execPath, ["-e", script], { stdio: ["ignore", "ignore", "inherit", "ipc"] }, async (child, connected) => {
        await once(child, "message");
        connected({ async close() { events.push("disconnect"); } });
        group = -child.pid!;
        const send = child.kill.bind(child);
        t.mock.method(child, "kill", (name) => {
          events.push(`main ${name}`);
          return send(name);
        });
        child.once("exit", () => events.push("exit"));
        if (failUI) throw ui;
      }, onTerm ? 5000 : 50);
      const errors = await proof.then(() => [], (error) => error instanceof AggregateError ? error.errors : [error]);
      if (failUI) assert.equal(errors.shift(), ui);
      if (failure) assert.match(errors.shift()?.message, failure);
      assert.deepEqual(errors, []);
      sweep.mock.restore();
      assert.deepEqual(events, ["disconnect", "main SIGTERM", ...(onTerm ? ["exit", "group SIGTERM"] : ["group SIGKILL", "exit"])]);
    }
  }
});

// An explicit Quit can finish before the journey returns. Its helper must not live until teardown.
test("an early main exit sweeps the surviving helper during the journey", { skip: process.platform === "win32" }, async () => {
  const helper = `
    process.on('SIGTERM', () => { console.log('swept'); process.exit(0); });
    setTimeout(() => process.exit(99), 5000);
    process.send('ready');`;
  const main = `
    const child = require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(helper)}], { stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
    child.once('message', () => process.exit(0));
    setTimeout(() => process.exit(99), 10000);`;
  await runElectronProof(process.execPath, ["-e", main], { stdio: ["ignore", "pipe", "inherit"] }, async (child) => {
    let output = "";
    for await (const chunk of child.stdout!) output += chunk;
    assert.equal(output.trim(), "swept");
  });
});

// An AppImage runtime exiting is not evidence that its Electron main has quit.
test("a wrapper exit does not signal the live Electron group", { skip: process.platform === "win32" }, async (t) => {
  const program = `
    process.once('disconnect', () => process.stdout.write('alive', () => process.exit(0)));
    setTimeout(() => process.exit(99), 5000);
    process.send('ready');`;
  const wrapper = spawn(process.execPath, ["-e", `
    const child = require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(program)}], { stdio: ['inherit', 'inherit', 'inherit', 'ipc'] });
    child.once('message', () => process.send(child.pid, () => process.exit(0)));
    setTimeout(() => process.exit(99), 10000);`], { detached: true, stdio: ["ignore", "pipe", "inherit", "ipc"] });
  // Node drains unread stdout on wrapper exit, even when the main process still has the pipe open.
  const output = text(wrapper.stdout!);
  const signals = t.mock.method(process, "kill");
  let main: number | undefined;
  const stop = watchElectron(wrapper, () => main);
  const exited = once(wrapper, "exit");
  [main] = await once(wrapper, "message");
  await exited;
  await stop();
  assert.equal(signals.mock.callCount(), 0);
  assert.equal((await output).trim(), "alive");
});
