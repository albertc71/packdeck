// One case of the Xvfb launcher's bounded check, run as root of a throwaway user, mount and network namespace whose /tmp
// is an empty tmpfs: `case <layout of :0> <layout of :1> <launcher>` lays out stand-in X servers' names, runs the
// launcher with this file's `probe` as its command, and prints what each step saw as JSON. `ending <how> <server>
// <launcher>` ends one run of the launcher and prints, in order, what its command and its display server did. For that,
// the programs in xvfb-stand-in come first on the launcher's PATH, and its Xvfb is this file's `server`.
import assert from "node:assert/strict";
import { execFile, execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";

const folder = "/tmp/.X11-unix";

// The shared names a run could disturb: each socket folder entry with its inode, each lock file with its contents, and
// each abstract X socket name in this network namespace.
function names() {
  const files = fs.existsSync(folder) ? fs.readdirSync(folder).sort().map((name) => `${name} ${fs.lstatSync(path.join(folder, name)).ino}`) : [];
  const locks = fs.readdirSync("/tmp").filter((name) => /^\.X\d+-lock$/.test(name)).sort()
    .map((name) => `${name} ${fs.readFileSync(path.join("/tmp", name), "utf8").trim()}`);
  const abstract = [...new Set(fs.readFileSync("/proc/net/unix", "utf8").split("\n").slice(1)
    .map((line) => line.trim().split(/\s+/)[7]).filter((name) => name?.startsWith(`@${folder}/`)))].sort();
  return { files, locks, abstract };
}

// A stand-in X server of display n answers a client's first bytes with its own name, so a probe can tell which server it
// reached.
function listen(address, n) {
  return new Promise((resolve, reject) => {
    const server = net.createServer((socket) => socket.once("data", () => socket.end(`stand-in :${n}`)));
    server.once("error", reject);
    server.listen(address, () => resolve(server));
  });
}

function lock(n) {
  fs.writeFileSync(`/tmp/.X${n}-lock`, `${String(process.pid).padStart(10)}\n`);
}

// Each layout is what one kind of X server, or what it left behind, shows under a display number.
const layouts = {
  none: async () => {},
  "lock file": async (n) => lock(n),
  // Node removes a socket's file when its server closes, so a second name keeps the file, which then takes the first.
  "stale socket file": async (n) => {
    const server = await listen(`${folder}/X${n}`, n);
    fs.linkSync(`${folder}/X${n}`, `${folder}/.keep${n}`);
    await new Promise((resolve) => server.close(resolve));
    fs.renameSync(`${folder}/.keep${n}`, `${folder}/X${n}`);
  },
  "socket file": async (n) => { await listen(`${folder}/X${n}`, n); },
  "socket whose file was removed": async (n) => {
    await listen(`${folder}/X${n}`, n);
    fs.unlinkSync(`${folder}/X${n}`);
  },
  "abstract name": async (n) => { await listen(`\0${folder}/X${n}`, n); },
  // A Wayland compositor's Xwayland, such as Hyprland's: a lock and two socket files, and no abstract name.
  compositor: async (n) => {
    await listen(`${folder}/X${n}_`, n);
    await listen(`${folder}/X${n}`, n);
    lock(n);
  },
  // An Xvfb or Xorg server: a lock, a socket file and an abstract name.
  "X server": async (n) => {
    await listen(`\0${folder}/X${n}`, n);
    await listen(`${folder}/X${n}`, n);
    lock(n);
  },
};

// An X connection setup: reply settles on the first bytes the server answers, whose first byte from an X server is 1 for
// success and 0 for refusal, and the connection stays open until close.
function setup(socket, cookie) {
  const name = Buffer.from(cookie ? "MIT-MAGIC-COOKIE-1" : "");
  const data = cookie ?? Buffer.alloc(0);
  const padded = (bytes) => Buffer.concat([bytes, Buffer.alloc((4 - (bytes.length % 4)) % 4)]);
  const head = Buffer.alloc(12);
  head.write("l", 0);
  head.writeUInt16LE(11, 2);
  head.writeUInt16LE(name.length, 6);
  head.writeUInt16LE(data.length, 8);
  const connection = net.createConnection(socket, () => connection.write(Buffer.concat([head, padded(name), padded(data)])));
  const reply = new Promise((resolve, reject) => {
    connection.once("data", resolve);
    connection.once("error", reject);
    connection.once("close", () => reject(new Error("closed before replying")));
  });
  return { reply, close: () => connection.destroy() };
}

// The cookie libxcb would send for a display given as a socket path, which it looks up as display 0 on this host.
function cookieFor(file) {
  const bytes = fs.readFileSync(file);
  let at = 0;
  const field = () => { const length = bytes.readUInt16BE(at); at += 2 + length; return bytes.subarray(at - length, at); };
  while (at < bytes.length) {
    const family = bytes.readUInt16BE(at);
    at += 2;
    const [address, number, name, data] = [field(), field(), field(), field()];
    const host = family === 0xffff || (family === 256 && address.toString() === os.hostname());
    if (host && ["", "0"].includes(number.toString()) && name.toString() === "MIT-MAGIC-COOKIE-1") return data;
  }
  return undefined;
}

// Parallel cases can pick the same display number. In the Linux trial Xvfb writes and unlinks
// server-<number>.xkm here, outside the private /tmp, even while another server needs it.
function privateKeymaps() {
  const keymaps = "/var/lib/xkb";
  const shared = fs.statSync(keymaps, { throwIfNoEntry: false });
  if (!shared?.isDirectory()) return;
  execFileSync("mount", ["-t", "tmpfs", "tmpfs", keymaps]);
  assert.notEqual(fs.statSync(keymaps).dev, shared.dev, "each case needs a private keymap filesystem");
}

const [mode, ...rest] = process.argv.slice(2);
if (mode === "probe") {
  const during = names();
  const cookie = cookieFor(process.env.XAUTHORITY);
  const display = process.env.DISPLAY;
  // A display that cannot be reached reports why in place of a reply byte, so the names seen still reach the test.
  const why = (error) => error.code ?? error.message;
  // The admitted client stays connected while the other one tries: an X server resets once its last client leaves, and
  // drops a connection that arrives during the reset.
  const admittedClient = cookie ? setup(display, cookie) : undefined;
  const admitted = admittedClient ? await admittedClient.reply.then((bytes) => bytes[0], why) : "no cookie for a socket path display";
  const refusedClient = setup(display);
  const without = await refusedClient.reply.then((bytes) => bytes[0], why);
  // What a client that names display n by number reaches, such as Steam on a desktop's :1: libxcb on Linux tries the
  // abstract name and then the socket file, and this client, like one of another display, holds no cookie for this one.
  const reach = async (n) => {
    for (const address of [`\0${folder}/X${n}`, `${folder}/X${n}`]) {
      const client = setup(address);
      try {
        const bytes = await client.reply;
        return bytes.toString().startsWith("stand-in") ? bytes.toString() : `an X server that replied ${bytes[0]}`;
      } catch (error) {
        if (!["ENOENT", "ECONNREFUSED"].includes(error.code)) return `a server that ${why(error)}`;
      } finally {
        client.close();
      }
    }
    return "nothing";
  };
  const reached = {};
  for (const n of new Set([0, 1, Number(/X(\d+)$/.exec(display)?.[1])])) reached[n] = await reach(n);
  admittedClient?.close();
  refusedClient.close();
  console.log(JSON.stringify({ during, display, testDisplay: process.env.PACKDECK_TEST_DISPLAY, admitted, without, reached }));
} else if (mode === "case") {
  const [first, second, launcher] = rest;
  privateKeymaps();
  fs.mkdirSync(folder, { mode: 0o1777 });
  await layouts[first](0);
  await layouts[second](1);
  const before = names();
  // The launcher runs while this process keeps serving its stand-in displays, which the probe connects to.
  const run = await new Promise((resolve) => {
    execFile("sh", [launcher, process.execPath, import.meta.filename, "probe"], (error, stdout, stderr) =>
      resolve({ status: error ? (error.code ?? String(error)) : 0, stdout, stderr }));
  });
  const probe = run.status === 0 ? JSON.parse(run.stdout) : undefined;
  console.log(JSON.stringify({ status: run.status, stderr: run.stderr, before, probe, after: names() }));
  process.exit(0);
} else if (mode === "ending") {
  const [how, server, launcher] = rest;
  privateKeymaps();
  // Each command waits for its turn, so the case decides what has happened to the server before the command ends. One that
  // is signalled takes a moment to quit, as the desktop app does.
  const ends = {
    "command fails": "exit 7",
    "command dies from a signal": "kill -KILL $$",
    "command leaves a process running": "sleep 60 </dev/null >/dev/null 2>&1 &",
  };
  const command = `trap 'sleep 0.3; echo "command finished"; exit 0' HUP INT TERM
    echo "command ready"; until [ -e /tmp/go ]; do sleep 0.02; done; echo "command finished"; ${ends[how] ?? "exit 0"}`;
  const run = spawn("sh", [launcher, "sh", "-c", command], {
    detached: true, stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, NODE: process.execPath, SERVER: server, PATH: `${path.join(import.meta.dirname, "xvfb-stand-in")}:${process.env.PATH}` },
  });
  const events = [];
  const awaited = new Map();
  const seen = (event) => new Promise((resolve) => { if (events.includes(event)) resolve(); else awaited.set(event, resolve); });
  createInterface({ input: run.stdout }).on("line", (event) => { events.push(event); awaited.get(event)?.(); });
  let stderr = "";
  run.stderr.setEncoding("utf8").on("data", (text) => { stderr += text; });
  const folders = () => fs.readdirSync("/tmp").filter((name) => name.startsWith("packdeck-xvfb."));
  const exited = once(run, "exit").then(([code, signal]) => ({ status: code ?? signal, left: folders() }));
  // Longer than each limit of the launcher's own, so only a run that hangs or leaves a process behind reaches it.
  setTimeout(() => {
    console.log(JSON.stringify({ status: "still running after 45 s", left: folders(), events, stderr }));
    process.exit(0);
  }, 45_000);
  // The server and each of the launcher's helpers hold its output open, so this comes only once all of them have ended.
  const closed = once(run, "close");
  // A launcher that ended by itself leaves nothing to act on; its status and what it wrote then say what went wrong.
  const started = await Promise.race([seen("command ready"), seen("server not armed yet"), exited.then(() => "ended")]) !== "ended";
  if (started) {
    if (server === "gone early") {
      fs.writeFileSync(path.join("/tmp", folders()[0], "tmp", "crash"), "");
      await seen("server ended");
    }
    const [, target, signal] = /^(group|launcher) gets (SIG\w+)$/.exec(how) ?? [];
    if (signal) process.kill(target === "group" ? -run.pid : run.pid, signal);
    if (server === "not armed yet") {
      // The launcher's reader outlives a launcher that is killed by up to 30 s; a line in place of the display number ends it.
      fs.writeSync(fs.openSync(path.join("/tmp", folders()[0], "ready"), "r+"), "\n");
    } else if (signal === "SIGKILL") {
      await seen(server === "deaf to the stop signal" ? "server told to stop" : "server ended");
    }
    // Someone who presses Ctrl-C again while the launcher waits for a slow server.
    if (target === "group" && server === "deaf to the stop signal") {
      await seen("server told to stop");
      if (run.exitCode === null && run.signalCode === null) process.kill(-run.pid, signal);
    }
    // A command signalled with its group quits by itself.
    if (target !== "group") fs.writeFileSync("/tmp/go", "");
  }
  const result = await exited;
  await closed;
  console.log(JSON.stringify({ ...result, events, stderr }));
  process.exit(0);
} else if (mode === "server") {
  // Stands in for Xvfb: the real one, beside a writer that adds files under the server's private /tmp until the server
  // ends, as Mesa's threads do inside the real one. SERVER says how it ends. It writes for 0.5 s after it is told to stop
  // when "slow to stop", which leaves a busy computer time before the launcher's supervisor kills it at 5 s; until it is
  // killed when "deaf to the stop signal"; and until /tmp/crash exists when "gone early".
  const { SERVER: how, PATH: search } = process.env;
  if (how === "never starts") process.exit(1);
  const say = (event) => fs.writeSync(1, `${event}\n`);
  let told;
  process.on("SIGTERM", () => {
    if (told === undefined) say("server told to stop");
    told ??= performance.now();
  });
  const real = spawn("Xvfb", rest, { stdio: [0, 1, 2, 3], env: { ...process.env, PATH: search.slice(search.indexOf(":") + 1) } });
  const ended = once(real, "exit");
  const cache = "/tmp/.cache/mesa_shader_cache";
  fs.mkdirSync(cache, { recursive: true });
  for (let written = 0; how !== "slow to stop" || told === undefined || performance.now() - told < 500; written++) {
    try {
      fs.writeFileSync(path.join(cache, String(written % 1000)), "");
    } catch (error) {
      say(`server lost its folder while it ran: ${error.code}`);
      break;
    }
    if (how === "gone early" && fs.existsSync("/tmp/crash")) {
      real.kill("SIGKILL");
      break;
    }
    await new Promise((resolve) => { if (told !== undefined && how === "deaf to the stop signal") setTimeout(resolve, 10); else setImmediate(resolve); });
  }
  await ended;
  say("server ended");
  process.exit(0);
}
