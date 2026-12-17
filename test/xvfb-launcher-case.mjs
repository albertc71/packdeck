// One case of the Xvfb launcher's bounded check, run as root of a throwaway user, mount and network namespace whose /tmp
// is an empty tmpfs: `case <layout of :0> <layout of :1> <launcher>` lays out stand-in X servers' names, runs the
// launcher with this file's `probe` as its command, and prints what each step saw as JSON.
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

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
  // Parallel cases can pick the same display number. In the Linux trial Xvfb writes and unlinks
  // server-<number>.xkm here, outside the private /tmp, even while another server needs it.
  const keymaps = "/var/lib/xkb";
  const shared = fs.statSync(keymaps, { throwIfNoEntry: false });
  if (shared?.isDirectory()) {
    execFileSync("mount", ["-t", "tmpfs", "tmpfs", keymaps]);
    assert.notEqual(fs.statSync(keymaps).dev, shared.dev, "each case needs a private keymap filesystem");
  }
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
  // The launcher's Xvfb stops after the launcher exits; its socket name leaves /proc/net/unix once it has.
  const own = probe ? ` ${probe.display.replace(/^.*\/tmp\//, "/tmp/")}` : undefined;
  for (let waited = 0; own && waited < 10_000 && fs.readFileSync("/proc/net/unix", "utf8").split("\n").some((line) => line.endsWith(own)); waited += 50) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  console.log(JSON.stringify({ status: run.status, stderr: run.stderr, before, probe, after: names() }));
  process.exit(0);
}
