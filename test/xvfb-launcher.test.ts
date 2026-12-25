import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";

const launcher = path.join(import.meta.dirname, "..", "desktop", "scripts", "with-xvfb.sh");
const helper = path.join(import.meta.dirname, "xvfb-launcher-case.mjs");
const layouts = ["none", "lock file", "stale socket file", "socket file", "socket whose file was removed", "abstract name", "compositor", "X server"];
// The layouts whose server a client naming its display number can reach, by its abstract name or its socket file.
const reachable = new Set(["socket file", "abstract name", "compositor", "X server"]);

// Each case runs in a user, mount and network namespace of its own with an empty /tmp, so its stand-in X servers and
// the launcher's display never meet this computer's real displays. A process namespace of its own ends whatever a failing
// case leaves running once the first process in it ends. That one is a shell, since Node reaps no process it did not start.
const sandbox = ["--user", "--map-root-user", "--mount", "--net", "--pid", "--fork", "--kill-child", "sh", "-c", 'mount -t tmpfs tmpfs /tmp && "$@"; exit $?', "sh"];

function unavailable(): string | false {
  if (process.platform !== "linux") return "the Xvfb launcher runs only on Linux";
  for (const command of ["Xvfb", "xauth", "setpriv", "unshare"]) {
    if (spawnSync("sh", ["-c", 'command -v "$1"', "sh", command]).status !== 0) return `${command} is not installed`;
  }
  const [major, minor] = (/^timeout \(GNU coreutils\) (\d+)\.(\d+)/.exec(spawnSync("timeout", ["--version"], { encoding: "utf8" }).stdout ?? "") ?? []).slice(1).map(Number);
  if (!(major > 9 || (major === 9 && minor >= 5)) && process.env.PACKDECK_TIMEOUT_BACKPORT !== "1") return "the launcher needs GNU timeout 9.5 or later";
  if (spawnSync("unshare", [...sandbox, "true"]).status !== 0) return "this computer refuses unprivileged user namespaces";
  return false;
}

// Intent: what a test run starts on the private display puts no tray icon or notification on the desktop's bar. An unset
// address would not do, as D-Bus clients then connect to $XDG_RUNTIME_DIR/bus.
test("the Xvfb launcher's command never gets the session bus the launcher was given", { skip: unavailable(), timeout: 120_000 }, () => {
  for (const given of [undefined, "", "unix:path=/run/user/1000/bus", "disabled:"]) {
    const { status, stdout, stderr } = spawnSync("unshare", [...sandbox, "sh", launcher, "sh", "-c", 'printf %s "${DBUS_SESSION_BUS_ADDRESS-unset}"'], {
      encoding: "utf8", env: { ...process.env, TMPDIR: undefined, DBUS_SESSION_BUS_ADDRESS: given },
    });
    assert.equal(status, 0, stderr);
    assert.equal(stdout, "disabled:", `given ${JSON.stringify(given)}`);
  }
});

// Intent: a desktop test run must never take a display number a live X server uses, never create, replace or remove a
// socket name or lock file of another display, and never fail because those names exist. A client of another display,
// such as Steam on a desktop's :1, keeps reaching that display's own server and never the test display, which would
// refuse it with "Authorization required". This runs the real launcher with every pair of layouts on displays 0 and 1,
// from a compositor's Xwayland to a socket file left behind.
test("the Xvfb launcher leaves every other display and its clients alone and picks a free number", { skip: unavailable(), timeout: 240_000 }, async () => {
  const cases = layouts.flatMap((first) => layouts.map((second) => [first, second]));
  const failures: string[] = [];
  const run = async ([first, second]: string[]) => {
    const { stdout } = await promisify(execFile)("unshare", [...sandbox, process.execPath, helper, "case", first, second, launcher], {
      env: { ...process.env, TMPDIR: undefined },
    });
    const result = JSON.parse(stdout);
    const expected = first === "none" ? 0 : second === "none" ? 1 : 2;
    try {
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.probe.display, new RegExp(`/tmp/\\.X11-unix/X${expected}$`));
      assert.ok(!result.probe.display.startsWith("/tmp/.X11-unix/"), "the display's socket is in the launcher's own folder");
      assert.equal(result.probe.testDisplay, result.probe.display);
      assert.deepEqual(result.probe.during, result.before, "nothing shared changed while the command ran");
      assert.deepEqual(result.after, result.before, "nothing shared changed after the launcher exited");
      assert.equal(result.probe.admitted, 1, "a client with the cookie connects");
      assert.equal(result.probe.without, 0, "a client without the cookie is refused");
      const server = (n: number, layout: string) => (reachable.has(layout) ? `stand-in :${n}` : "nothing");
      assert.deepEqual(result.probe.reached, { 0: server(0, first), 1: server(1, second), [expected]: "nothing" },
        "a client naming a display's number reaches that display's own server, and never the launcher's display");
    } catch (error) {
      failures.push(`:0 ${first}, :1 ${second}: ${(error as Error).message}`);
    }
  };
  for (let next = 0; next < cases.length; next += 4) await Promise.all(cases.slice(next, next + 4).map(run));
  assert.deepEqual(failures, []);
});

// Intent: the launcher removes its folder only once its display server has ended, however its run ends, so a run whose
// command passed never fails on a file the server, such as Mesa's threads in it, adds while the folder is being removed.
// Nothing of a run outlives it either: a case answers only once every process that holds the launcher's output has ended.
test("the Xvfb launcher removes its folder only once its server has ended", { skip: unavailable(), timeout: 120_000 }, async () => {
  const statuses = {
    "command passes": 0, "command fails": 7, "command dies from a signal": 137, "command leaves a process running": 0,
    "group gets SIGHUP": 129, "group gets SIGINT": 130, "group gets SIGTERM": 143, "launcher gets SIGKILL": "SIGKILL",
  };
  const orders = {
    "slow to stop": ["command ready", "command finished", "server told to stop", "server ended"],
    "gone early": ["command ready", "server ended", "command finished"],
    "deaf to the stop signal": ["command ready", "command finished", "server told to stop"],
  };
  const run = async (how: string, server: string) => {
    const { stdout } = await promisify(execFile)("unshare", [...sandbox, process.execPath, helper, "ending", how, server, launcher], {
      env: { ...process.env, TMPDIR: undefined },
    });
    const { left, stderr, ...result } = JSON.parse(stdout);
    return { left, stderr, result };
  };
  const cases = Object.entries(orders).flatMap(([server, order]) => Object.entries(statuses).map(([how, status]) => ({ server, order, how, status })));
  for (let next = 0; next < cases.length; next += 4) {
    await Promise.all(cases.slice(next, next + 4).map(async ({ server, order, how, status }) => {
      const { left, stderr, result } = await run(how, server);
      const why = `${how}, server ${server}: ${stderr}`;
      // The server of a launcher that was killed stops at once, whatever the command still does, but nobody is left to
      // remove the folder.
      const killed = how === "launcher gets SIGKILL";
      const events = killed ? [...order.filter((event) => event !== "command finished"), "command finished"] : order;
      assert.deepEqual(result, { status, events }, why);
      if (!killed) assert.deepEqual(left, [], why);
    }));
  }
  const unstarted = await run("command passes", "never starts");
  assert.deepEqual([unstarted.result, unstarted.left], [{ status: 1, events: [] }, []], unstarted.stderr);
  const early = await run("launcher gets SIGKILL", "not armed yet");
  assert.deepEqual(early.result, { status: "SIGKILL", events: ["server not armed yet"] }, early.stderr);
});
