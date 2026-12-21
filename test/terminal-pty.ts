import { spawn, spawnSync } from "node:child_process";

// On macOS, Node's spawn connects stdio with Unix socketpairs, which causes BSD script(1) to fail with
// "tcgetattr/ioctl: Operation not supported on socket" (and even behind a real pipe, BSD script(1) writes ^D on
// stdin EOF before a child can read its confirmation line). Use Python's pty.fork() on macOS instead, which works
// under platform/mac.py's scrubbed system PATH (/usr/bin/python3), keeps stdin EOF from injecting ^D, forwards
// termination signals to the child process group, and exits with the child's status.
const PYTHON_PTY = `
import errno, os, pty, select, signal, sys

def write_all(fd, data):
    view = memoryview(data)
    while view:
        try:
            written = os.write(fd, view)
        except OSError as err:
            if err.errno == errno.EINTR:
                continue
            raise
        view = view[written:]

argv = sys.argv[1:]
if not argv:
    sys.exit(2)

pid, master = pty.fork()
if pid == 0:
    try:
        os.execvp(argv[0], argv)
    except OSError as err:
        os.write(2, f"{err}\\n".encode())
        os._exit(127)

def signal_group(signum):
    try:
        os.killpg(pid, signum)
    except (ProcessLookupError, PermissionError):
        pass

for sig in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP):
    signal.signal(sig, lambda signum, _frame: signal_group(signum))

stdin_open = True
eof = False
try:
    while True:
        rfds = [master, 0] if stdin_open else [master]
        try:
            ready, _, _ = select.select(rfds, [], [])
        except InterruptedError:
            continue
        if master in ready:
            try:
                chunk = os.read(master, 4096)
            except OSError as err:
                if err.errno == errno.EIO:
                    eof = True
                    break
                if err.errno == errno.EINTR:
                    continue
                raise
            if not chunk:
                eof = True
                break
            write_all(1, chunk)
        if 0 in ready:
            try:
                chunk = os.read(0, 4096)
            except OSError as err:
                if err.errno == errno.EINTR:
                    continue
                stdin_open = False
                continue
            if not chunk:
                stdin_open = False
            else:
                try:
                    write_all(master, chunk)
                except OSError:
                    stdin_open = False
finally:
    if not eof:
        signal_group(signal.SIGTERM)
    try:
        os.close(master)
    except OSError:
        pass
    _, status = os.waitpid(pid, 0)

if os.WIFEXITED(status):
    sys.exit(os.WEXITSTATUS(status))
if os.WIFSIGNALED(status):
    sys.exit(128 + os.WTERMSIG(status))
sys.exit(1)
`;

export function terminalDriver(argv: string[], platform: NodeJS.Platform = process.platform): { command: string; args: string[] } | undefined {
  if (platform === "linux") {
    const quoted = argv.map((word) => `'${word.replaceAll("'", "'\\''")}'`).join(" ");
    return { command: "script", args: ["-qefc", quoted, "/dev/null"] };
  }
  if (platform === "darwin") {
    return { command: "python3", args: ["-I", "-B", "-c", PYTHON_PTY, ...argv] };
  }
  return undefined;
}

export const terminalSkipReason: string | false =
  process.platform === "win32"
    ? "Windows has no POSIX pseudo-terminal"
    : process.platform === "darwin"
      ? spawnSync("python3", ["-I", "-B", "-c", "import pty"], { encoding: "utf8" }).status === 0
        ? false
        : "needs python3 pty for a terminal"
      : process.platform === "linux"
        ? spawnSync("sh", ["-c", "command -v script"], { encoding: "utf8" }).status === 0
          ? false
          : "needs script(1) for a terminal"
        : "needs macOS or Linux for a pseudo-terminal";

export function runInTerminal(
  argv: string[],
  options: { env: NodeJS.ProcessEnv; prompt: string; answer: string; timeoutMs?: number },
): Promise<{ status: number | null; text: string }> {
  const driver = terminalDriver(argv);
  if (!driver) throw new Error(`no pseudo-terminal driver for ${process.platform}`);
  const child = spawn(driver.command, driver.args, { env: options.env, timeout: options.timeoutMs ?? 25_000 });
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  return new Promise((resolve, reject) => {
    let text = "";
    let replied = false;
    let closed = false;
    child.stdout.on("data", (chunk: string) => {
      text += chunk;
      if (!replied && text.includes(options.prompt)) {
        replied = true;
        child.stdin.end(`${options.answer}\n`);
      }
    });
    child.stderr.on("data", (chunk: string) => { text += chunk; });
    child.on("error", reject);
    child.stdin.on("error", (error: NodeJS.ErrnoException) => {
      if (replied && (error.code === "EPIPE" || error.code === "ERR_STREAM_DESTROYED")) return;
      if (!closed) reject(error);
    });
    child.on("close", (status) => {
      closed = true;
      resolve({ status, text });
    });
  });
}
