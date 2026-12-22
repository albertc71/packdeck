import { spawn } from "node:child_process";

// On macOS, Node's spawn connects stdio with Unix socketpairs, which causes BSD script(1) to fail with
// "tcgetattr/ioctl: Operation not supported on socket" (and even behind a real pipe, BSD script(1) writes ^D on
// stdin EOF before a child can read its confirmation line). Use Python's pty.fork() on macOS instead, which works
// under platform/mac.py's scrubbed system PATH (/usr/bin/python3). runInTerminal keeps stdin open after writing the
// answer, so stdin EOF happens only when the caller disconnects or dies (even before Python starts) and triggers
// bounded SIGTERM+SIGCONT then SIGKILL cleanup of the child session without injecting ^D.
const PYTHON_PTY = `
import errno, os, pty, select, signal, subprocess, sys, time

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
    # Signal pid before -pid so a child that calls setsid() and forks between the two calls
    # still has its newly created group signaled; pid stays unreaped until cleanup finishes.
    for target in (pid, -pid):
        try:
            os.kill(target, signum)
        except (ProcessLookupError, PermissionError):
            pass

def child_state():
    try:
        res = subprocess.run(
            ["/bin/ps", "-o", "state=", "-p", str(pid)],
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            text=True,
            timeout=1.0,
        )
    except (OSError, subprocess.SubprocessError):
        return "?"
    if res.returncode != 0:
        return None
    out = res.stdout.strip()
    return out or None

def group_alive():
    # Keep pid unreaped throughout escalation so neither pid nor -pid can be reused. On macOS,
    # kill(-pid, 0) succeeds while any leader or descendant in -pid is live and raises EPERM once
    # only zombies remain. On ESRCH (pre-setsid Darwin forkpty window), inspect pid non-reapingly
    # via ps and re-probe -pid once pid is Z so a transition into setsid() + descendant + exit
    # between probes never skips group cleanup.
    try:
        os.kill(-pid, 0)
        return True
    except PermissionError:
        return False
    except ProcessLookupError:
        state = child_state()
        if state is None or state.startswith("Z"):
            try:
                os.kill(-pid, 0)
                return True
            except (ProcessLookupError, PermissionError):
                return False
        return True

def wait_group_empty(seconds):
    deadline = time.monotonic() + seconds
    while group_alive():
        if time.monotonic() >= deadline:
            return False
        time.sleep(0.02)
    return True

def wait_bounded(seconds):
    deadline = time.monotonic() + seconds
    while True:
        try:
            wpid, st = os.waitpid(pid, os.WNOHANG)
        except ChildProcessError:
            return None
        if wpid == pid:
            return st
        if time.monotonic() >= deadline:
            return None
        time.sleep(0.02)

class StopSignal(BaseException):
    def __init__(self, signum):
        self.signum = signum

def on_signal(signum, _frame):
    raise StopSignal(signum)

for sig in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP):
    signal.signal(sig, on_signal)

stop_sig = None
eof = False
status = None
try:
    while True:
        try:
            ready, _, _ = select.select([master, 0], [], [])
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
                stop_sig = signal.SIGTERM
                break
            if not chunk:
                stop_sig = signal.SIGTERM
                break
            try:
                write_all(master, chunk)
            except OSError:
                eof = True
                break
except StopSignal as stop:
    stop_sig = stop.signum
finally:
    for sig in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP):
        signal.signal(sig, signal.SIG_IGN)
    try:
        os.close(master)
    except OSError:
        pass
    if eof and stop_sig is None:
        wait_group_empty(2.0)
    if group_alive():
        signal_group(stop_sig or signal.SIGTERM)
        signal_group(signal.SIGCONT)
        wait_group_empty(0.5)
    if group_alive():
        kill_deadline = time.monotonic() + 2.0
        while group_alive():
            signal_group(signal.SIGKILL)
            if time.monotonic() >= kill_deadline:
                break
            time.sleep(0.02)
    status = wait_bounded(2.0)

if stop_sig is not None:
    sys.exit(128 + stop_sig)
if status is not None and os.WIFEXITED(status):
    sys.exit(os.WEXITSTATUS(status))
if status is not None and os.WIFSIGNALED(status):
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

// Skip only on Windows, which lacks a POSIX pseudo-terminal; supported POSIX hosts fail loudly if python3 or script(1) is missing.
export const terminalSkipReason: string | false =
  process.platform === "win32" ? "Windows has no POSIX pseudo-terminal" : false;

export function runInTerminal(
  argv: string[],
  options: {
    env: NodeJS.ProcessEnv;
    prompt: string;
    answer: string;
    timeoutMs?: number;
    ready?: string;
    startupTimeoutMs?: number;
  },
): Promise<{ status: number | null; text: string; afterReadyMs?: number }> {
  const driver = terminalDriver(argv);
  if (!driver) throw new Error(`no pseudo-terminal driver for ${process.platform}`);
  const timeoutMs = options.timeoutMs ?? 25_000;
  const startupTimeoutMs = options.startupTimeoutMs ?? 25_000;
  // Keep the relay in the caller's process group so worker cancellation reaches it directly.
  const child = spawn(driver.command, driver.args, { env: options.env });
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  return new Promise((resolve, reject) => {
    let text = "";
    let replied = false;
    let closed = false;
    let timedOut = false;
    let readySeen = options.ready === undefined;
    let readyAt: number | undefined;
    let timer: NodeJS.Timeout | undefined;
    let forceKill: NodeJS.Timeout | undefined;
    const clearTimers = () => {
      if (timer) clearTimeout(timer);
      if (forceKill) clearTimeout(forceKill);
    };
    const armTimeout = (ms: number) => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        timedOut = true;
        // Signal the relay and close its answer stream so macOS PYTHON_PTY runs its bounded SIGTERM+SIGCONT -> SIGKILL
        // reap of the child session before the 3s fallback SIGKILL fires.
        try {
          child.stdin.end();
        } catch {
          // Stream already closed.
        }
        try {
          child.kill("SIGTERM");
        } catch {
          // Process already exited.
        }
        forceKill = setTimeout(() => {
          try {
            child.kill("SIGKILL");
          } catch {
            // Process already exited.
          }
        }, 3_000);
      }, ms);
    };
    armTimeout(readySeen ? timeoutMs : startupTimeoutMs);
    child.stdout.on("data", (chunk: string) => {
      text += chunk;
      if (!readySeen && !timedOut && options.ready !== undefined && text.includes(options.ready)) {
        readySeen = true;
        readyAt = Date.now();
        armTimeout(timeoutMs);
      }
      if (!replied && !timedOut && text.includes(options.prompt)) {
        replied = true;
        // Leave stdin open after writing the answer so stdin EOF unambiguously signals caller disconnect or death.
        child.stdin.write(`${options.answer}\n`);
      }
    });
    child.stderr.on("data", (chunk: string) => { text += chunk; });
    child.on("error", (error) => {
      closed = true;
      clearTimers();
      reject(error);
    });
    child.stdin.on("error", (error: NodeJS.ErrnoException) => {
      if ((replied || timedOut) && (error.code === "EPIPE" || error.code === "ERR_STREAM_DESTROYED")) return;
      if (!closed) {
        clearTimers();
        reject(error);
      }
    });
    child.on("close", (status) => {
      closed = true;
      clearTimers();
      child.stdin.destroy();
      resolve({
        status: timedOut ? null : status,
        text,
        ...(readyAt !== undefined ? { afterReadyMs: Date.now() - readyAt } : {}),
      });
    });
  });
}
