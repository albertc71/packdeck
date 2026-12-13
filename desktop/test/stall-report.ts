// What a desktop app that never opened its debugging port is waiting on, for the error a desktop test throws: such
// launches left only "did not open its debugging port" behind. The report reads Linux's /proc, where a test may read the
// threads and memory of the Electron it started, and is empty on other systems.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";

// The Linux system calls a stalled thread is usually found in, by processor architecture.
const CALLS: Partial<Record<NodeJS.Architecture, Record<number, string>>> = {
  x64: { 0: "read", 7: "poll", 47: "recvmsg", 61: "wait4", 202: "futex", 232: "epoll_wait", 271: "ppoll", 281: "epoll_pwait", 441: "epoll_pwait2" },
  arm64: { 22: "epoll_pwait", 63: "read", 73: "ppoll", 98: "futex", 212: "recvmsg", 260: "wait4", 441: "epoll_pwait2" },
};

// Which argument holds each call's time limit, and whether it is a count of milliseconds, where any negative number means
// none, or a pointer to a timespec, where 0 (NULL) means none.
const LIMITS: Record<string, [number, "ms" | "pointer"]> = {
  poll: [2, "ms"], ppoll: [2, "pointer"], epoll_wait: [3, "ms"], epoll_pwait: [3, "ms"], epoll_pwait2: [3, "pointer"], futex: [3, "pointer"],
};

const BUS_WAIT_MS = 2000;

export async function stallReport(launched: number, port: number, env: NodeJS.ProcessEnv): Promise<string> {
  if (process.platform !== "linux") return "";
  const main = electronMain(launched, port);
  const lines = [mainProcess(main), mainThread(main), started(main), await sessionBus(env.DBUS_SESSION_BUS_ADDRESS)];
  return `What it was waiting on, read from /proc:\n${lines.map((line) => `- ${line}`).join("\n")}`;
}

function read(file: string): string | undefined {
  try { return fs.readFileSync(file, "utf8"); } catch { return undefined; }
}

function children(pid: number): number[] {
  return fs.readdirSync(`/proc/${pid}/task`).flatMap((task) => (read(`/proc/${pid}/task/${task}/children`) ?? "").split(" ").filter(Boolean).map(Number));
}

// Chromium's child processes rewrite their command line as one title with spaces, so it is split at spaces too.
function args(pid: number): string[] {
  return (read(`/proc/${pid}/cmdline`) ?? "").split(/[\0 ]/).filter(Boolean);
}

// The fields of /proc/<pid>/stat after the command name, which may itself hold spaces: the state first, then the parent.
function stat(pid: number): string[] {
  const text = read(`/proc/${pid}/stat`) ?? "";
  return text.slice(text.lastIndexOf(")") + 2).split(" ");
}

// The process given the test's debugging port and no --type, which is Electron's main process even when an AppImage's
// runtime started it as a child.
function electronMain(launched: number, port: number): number {
  const queue = [launched];
  for (let pid = queue.shift(); pid !== undefined; pid = queue.shift()) {
    const argv = args(pid);
    if (argv.includes(`--remote-debugging-port=${port}`) && !argv.some((arg) => arg.startsWith("--type="))) return pid;
    try { queue.push(...children(pid)); } catch { /* the process ended while the report read it */ }
  }
  return launched;
}

const STATES: Record<string, string> = { R: "running", S: "asleep", D: "in an uninterruptible wait", T: "stopped", t: "stopped by a debugger", Z: "exited but not reaped" };

function mainProcess(pid: number): string {
  const fields = stat(pid);
  if (!fields[0]) return `Electron's main process ${pid} had ended`;
  // utime and stime are in clock ticks, which Linux fixes at 100 a second for programs on x86 and Arm.
  const cpu = (Number(fields[11]) + Number(fields[12])) / 100;
  return `Electron's main process ${pid} is ${STATES[fields[0]] ?? fields[0]} and has used ${cpu.toFixed(2)} s of processor time`;
}

function mainThread(pid: number): string {
  const call = read(`/proc/${pid}/task/${pid}/syscall`)?.trim();
  if (call === undefined) return "Its main thread's system call could not be read";
  if (call === "running") return "Its main thread is running";
  const [number, ...values] = call.split(" ");
  if (number === "-1") return "Its main thread is waiting outside a system call";
  const name = CALLS[process.arch]?.[Number(number)] ?? `system call ${number}`;
  const limit = LIMITS[name] ? timeLimit(BigInt(values[LIMITS[name][0]]), LIMITS[name][1]) : "";
  const on = waitedOn(pid, name, values.map((value) => BigInt(value)));
  return `Its main thread waits in ${name}${limit}${on ? ` on ${on}` : ""}`;
}

function timeLimit(value: bigint, kind: "ms" | "pointer"): string {
  if (kind === "pointer") return value === 0n ? " with no time limit" : " with a time limit";
  const ms = BigInt.asIntN(32, value);
  return ms < 0n ? " with no time limit" : ` with a time limit of ${ms} ms`;
}

// The descriptors a waiting call watches: a poll's array of pollfd structs, read from the process's memory, an epoll
// instance's watched descriptors, read from its fdinfo, or the one descriptor a read is on.
function waitedOn(pid: number, call: string, values: bigint[]): string {
  let fds: number[] = [];
  if (call === "poll" || call === "ppoll") fds = pollfds(pid, Number(values[0]), Math.min(Number(values[1]), 16));
  else if (call.startsWith("epoll")) fds = [...(read(`/proc/${pid}/fdinfo/${values[0]}`) ?? "").matchAll(/^tfd:\s*(\d+)/gm)].map((match) => Number(match[1]));
  else if (call === "read" || call === "recvmsg") fds = [Number(values[0])];
  if (fds.length === 0) return "";
  const peers = socketPeers();
  return fds.map((fd) => `descriptor ${fd}, ${described(pid, fd, peers)}`).join("; ");
}

function pollfds(pid: number, address: number, count: number): number[] {
  if (count <= 0) return [];
  const buffer = Buffer.alloc(count * 8);
  let mem: number | undefined;
  try {
    mem = fs.openSync(`/proc/${pid}/mem`, "r");
    fs.readSync(mem, buffer, 0, buffer.length, address);
  } catch {
    return [];
  } finally {
    if (mem !== undefined) fs.closeSync(mem);
  }
  return Array.from({ length: count }, (_, index) => buffer.readInt32LE(index * 8)).filter((fd) => fd >= 0);
}

// Each connected Unix socket's inode, keyed to the name its peer listens on, from the socket table ss reads.
function socketPeers(): Map<string, string> {
  const peers = new Map<string, string>();
  const { stdout } = spawnSync("ss", ["-xanH"], { encoding: "utf8", timeout: BUS_WAIT_MS });
  for (const line of stdout?.split("\n") ?? []) {
    // Netid, state, both queues, then the local name and inode and the peer's: a listener's accepted socket carries
    // the name it listens on, and its peer inode is the connecting socket's own.
    const [, , , , name, , , client] = line.trim().split(/\s+/);
    if (name && name !== "*" && client && client !== "0") peers.set(client, name);
  }
  return peers;
}

function described(pid: number, fd: number, peers: Map<string, string>): string {
  let target: string;
  try { target = fs.readlinkSync(`/proc/${pid}/fd/${fd}`); } catch { return "which had closed"; }
  const socket = /^socket:\[(\d+)\]$/.exec(target);
  if (socket) return peers.has(socket[1]) ? `a Unix socket connected to ${peers.get(socket[1])}` : "a socket whose peer has no name";
  return target;
}

// Which of Electron's processes had started shows how far its start-up got.
function started(pid: number): string {
  let kids: number[];
  try { kids = children(pid); } catch { return "Its child processes could not be read"; }
  const names = kids.map((kid) => {
    const argv = args(kid);
    const option = (name: string) => argv.find((arg) => arg.startsWith(`--${name}=`))?.slice(name.length + 3);
    const type = option("type");
    const sub = option("utility-sub-type");
    const name = type ? `${type}${sub ? ` (${sub})` : ""}` : read(`/proc/${kid}/comm`)?.trim() ?? String(kid);
    return stat(kid)[0] === "Z" ? `${name} (exited but not reaped)` : name;
  });
  return names.length ? `Its child processes: ${names.join(", ")}` : "It had started no child process";
}

// The unix:path or unix:abstract socket of the first address in a D-Bus address list, with its %-escapes decoded.
function busSocket(address: string): { path: string; name: string } | undefined {
  const match = /^unix:(?:[^;]*,)?(path|abstract)=([^,;]*)/.exec(address);
  if (!match) return undefined;
  const value = decodeURIComponent(match[2]);
  return match[1] === "path" ? { path: value, name: value } : { path: `\0${value}`, name: `@${value}` };
}

// Starts a D-Bus sign-in and waits for the bus's first answer: a bus that is stopped still accepts the connection but
// never answers. The connection is closed before the sign-in finishes, so the bus registers no client.
async function sessionBus(address: string | undefined): Promise<string> {
  if (!address) return "No session bus address was set, so none was probed";
  const bus = busSocket(address);
  if (!bus) return `The session bus at ${address} was not probed: only unix:path and unix:abstract addresses are`;
  const startedAt = Date.now();
  const socket = net.connect(bus.path);
  const answer = await new Promise<string>((resolve) => {
    const timer = setTimeout(() => resolve(`did not answer a sign-in within ${BUS_WAIT_MS / 1000} s`), BUS_WAIT_MS);
    const settle = (text: string) => { clearTimeout(timer); resolve(text); };
    socket.on("connect", () => socket.write(`\0AUTH EXTERNAL ${Buffer.from(String(process.getuid!())).toString("hex")}\r\n`));
    socket.on("data", (data) => settle(`answered a sign-in in ${Date.now() - startedAt} ms with ${data.toString("latin1").split(/\s/)[0]}`));
    socket.on("error", (error: NodeJS.ErrnoException) => settle(`could not be reached: ${error.code ?? error.message}`));
    socket.on("close", () => settle("closed the connection without answering"));
  });
  socket.destroy();
  return `The session bus at ${bus.name} ${answer}`;
}
