import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { text } from "node:stream/consumers";
import test from "node:test";
import { offDesktopBus, requireTestDisplay, runElectronProof, watchElectron } from "../desktop/test/electron-cleanup.ts";

// Node stands in for Electron here, so no display is needed, and on Linux the helper refuses a desktop's.
delete process.env.DISPLAY;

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

// Intent: a proof's app puts no tray icon or notification on the desktop of whoever runs it, and a proof can still give it
// a bus of its own. Every address a driver can start with is tried against every environment it can pass.
test("a proof's app gets a session bus only when its driver opts in", { skip: process.platform !== "linux" && "test isolation is checked only on Linux", timeout: 120_000 }, async (t) => {
  const started = process.env.DBUS_SESSION_BUS_ADDRESS;
  const restore = (address: string | undefined) => {
    if (address === undefined) delete process.env.DBUS_SESSION_BUS_ADDRESS;
    else process.env.DBUS_SESSION_BUS_ADDRESS = address;
  };
  t.after(() => restore(started));
  const script = "process.on('SIGTERM', () => process.exit(0)); process.send(process.env.DBUS_SESSION_BUS_ADDRESS ?? 'unset'); setTimeout(() => process.exit(99), 10000)";
  const desktopBus = "unix:path=/run/user/1000/bus";
  const standIn = "unix:path=/tmp/stand-in-bus";
  for (const driver of [undefined, "", desktopBus, "disabled:"]) {
    restore(driver);
    const passed: Array<[string, NodeJS.ProcessEnv | undefined, string]> = [
      ["no environment", undefined, "disabled:"],
      ["a copy of its own", { ...process.env }, "disabled:"],
      ["no address", { ...process.env, DBUS_SESSION_BUS_ADDRESS: undefined }, "disabled:"],
      ["an empty address", { ...process.env, DBUS_SESSION_BUS_ADDRESS: "" }, "disabled:"],
      ["the desktop's bus spelled another way", { ...process.env, DBUS_SESSION_BUS_ADDRESS: `${desktopBus},guid=0123456789abcdef0123456789abcdef` }, "disabled:"],
      ["a bus of its own", { ...process.env, PACKDECK_TEST_SESSION_BUS: standIn }, standIn],
    ];
    for (const [name, env, expected] of passed) {
      let got: unknown;
      await runElectronProof(process.execPath, ["-e", script], { env, stdio: ["ignore", "ignore", "inherit", "ipc"] }, async (child) => {
        [got] = await once(child, "message");
      });
      assert.equal(got, expected, `started with ${JSON.stringify(driver)}, passed ${name}`);
    }
  }
});

// Intent: without a session bus the app's tray icon goes to the X display, so a proof must not run on the desktop's.
test("a proof starts its app only on a display of the test's own", { skip: process.platform !== "linux" && "test isolation is checked only on Linux", timeout: 120_000 }, async (t) => {
  const started = process.env.PACKDECK_TEST_DISPLAY;
  const restore = (display: string | undefined) => {
    if (display === undefined) delete process.env.PACKDECK_TEST_DISPLAY;
    else process.env.PACKDECK_TEST_DISPLAY = display;
  };
  t.after(() => restore(started));
  const script = "process.on('SIGTERM', () => process.exit(0)); process.send('ready'); setTimeout(() => process.exit(99), 10000)";
  const testDisplay = "/tmp/own-display/X7";
  for (const own of [undefined, "", testDisplay]) {
    restore(own);
    for (const display of [":0", ":1", "localhost:10.0", testDisplay]) {
      let opened = false;
      const proof = runElectronProof(process.execPath, ["-e", script], { env: { ...process.env, DISPLAY: display }, stdio: ["ignore", "ignore", "inherit", "ipc"] }, async (child) => {
        await once(child, "message");
        opened = true;
      });
      const name = `display ${display} with the test's own ${JSON.stringify(own)}`;
      if (display === own) await proof;
      else await assert.rejects(proof, /is not a test display/, name);
      assert.equal(opened, display === own, name);
    }
  }
});

// Intent: only Linux has these routes to the desktop, so a Windows or macOS launch keeps the environment it had.
test("outside Linux an app keeps the environment its test passes", (t) => {
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  t.after(() => { Object.defineProperty(process, "platform", platform); });
  const env = { DBUS_SESSION_BUS_ADDRESS: "unix:path=/tmp/kept-bus", DISPLAY: ":0" };
  for (const name of ["darwin", "win32"]) {
    Object.defineProperty(process, "platform", { ...platform, value: name });
    assert.deepEqual(offDesktopBus(env), { DBUS_SESSION_BUS_ADDRESS: "unix:path=/tmp/kept-bus", DISPLAY: ":0" }, name);
    assert.doesNotThrow(() => requireTestDisplay(env), name);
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
