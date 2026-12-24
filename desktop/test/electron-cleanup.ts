import { spawn, spawnSync, type ChildProcess, type SpawnOptions } from "node:child_process";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";

// How an app a test opened ended, for the test's diagnostics, and whether that was a normal exit.
type Ended = { ended: string; normal: boolean };
export type Stop = () => Promise<Ended>;

// How long a test's cleanup waits for an app it asked to quit before it stops all of the app's processes at once.
const CLEANUP_QUIT_MS = 60_000;

// A process already gone is what the signal was for.
export function signal(pid: number, name: NodeJS.Signals): void {
  try { process.kill(pid, name); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
}

export function exitOf(child: ChildProcess): string {
  return child.signalCode ? `on ${child.signalCode}` : `with code ${child.exitCode}`;
}

function exitedNormally(child: ChildProcess): boolean {
  return child.signalCode === null && child.exitCode === 0;
}

// The environment for an app a test or proof starts on Linux, so that its notifications and tray icon never reach the
// session bus of whoever runs it. Removing the address would not do that, as D-Bus clients then connect to
// $XDG_RUNTIME_DIR/bus; `disabled:` names no transport, so connecting fails at once. A caller with a private bus of its
// own names it in PACKDECK_TEST_SESSION_BUS. An address already in env is not kept, as one bus can be written many ways.
export function offDesktopBus(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  if (process.platform !== "linux") return env;
  return { ...env, DBUS_SESSION_BUS_ADDRESS: env.PACKDECK_TEST_SESSION_BUS || "disabled:" };
}

// Without a session bus Electron puts its tray icon on the X display instead, so on Linux the app also has to be on a
// display of the test's own: the one PACKDECK_TEST_DISPLAY names, as scripts/with-xvfb.sh sets it. No display at all is
// refused too: Electron runs natively on Wayland when XDG_SESSION_TYPE says so, and Wayland clients find the desktop's
// compositor even with WAYLAND_DISPLAY unset.
export function requireTestDisplay(env: NodeJS.ProcessEnv = process.env): void {
  if (process.platform !== "linux") return;
  if (env.DISPLAY && env.DISPLAY === process.env.PACKDECK_TEST_DISPLAY && !env.WAYLAND_DISPLAY && env.XDG_SESSION_TYPE !== "wayland") return;
  const named = ["DISPLAY", "WAYLAND_DISPLAY", "XDG_SESSION_TYPE"].map((name) => `${name} ${env[name] || "unset"}`).join(", ");
  throw new Error(`The app's display (${named}) is not a test display, so it could show on your desktop. Run this with desktop/scripts/with-xvfb.sh, or name a scratch X display of your own in PACKDECK_TEST_DISPLAY, outside any Wayland session.`);
}

// SIGTERM, which Electron treats as its menu's Quit, to Electron's main process.
export function terminate(child: ChildProcess, main: number | undefined): void {
  if (main === undefined || main === child.pid) child.kill("SIGTERM");
  else signal(main, "SIGTERM");
}

// Register at launch: Quit or a crash can precede teardown by minutes, when the group number may belong to another app.
export function watchElectron(child: ChildProcess, main: () => number | undefined, deadline = CLEANUP_QUIT_MS) {
  let forced = false;
  const exited = once(child, "exit").then(() => {
    if (!forced && main() === child.pid && process.platform !== "win32") signal(-child.pid!, "SIGTERM");
  });
  // Keep an early error for the caller even if the journey is still running.
  const result = exited.then(() => null, (error) => ({ error }));
  return async (): Promise<Ended> => {
    const end = await stopElectron(child, main(), result, deadline, () => {
      forced = true;
      signal(-child.pid!, "SIGKILL");
    });
    const failure = await result;
    if (failure) throw failure.error;
    return end;
  };
}

async function stopElectron(child: ChildProcess, main: number | undefined, exited: Promise<unknown>, deadline: number, force: () => void): Promise<Ended> {
  // Only a launched Electron's exit is judged: an AppImage's runtime exits on its own terms, so for it, or for a
  // packaged app the debugger never named, the cleanup reports only how the launched process exited.
  const judged = main === child.pid;
  const who = judged ? "the app" : "the launched process, whose exit is not read as Electron's,";
  // Only the cleanup's own taskkill may end the app with a failing exit code; an app that ended before the cleanup, as
  // a test's Quit ends it, must have exited normally.
  if (child.exitCode !== null || child.signalCode !== null) return { ended: `${who} had exited ${exitOf(child)} before the cleanup`, normal: !judged || exitedNormally(child) };
  // On Windows, stopping only the main process leaves the processes it started (the engine's utility process and the
  // commands the engine runs) able to write into the scratch folder after it is removed, so taskkill /T stops them too.
  // child.kill() runs only if taskkill could not run, so `exited` still comes. After taskkill it is not called: while the
  // main process is still terminating, killing it again can fail with EPERM, which rejects `exited`.
  if (process.platform === "win32") {
    if (spawnSync("taskkill", ["/F", "/T", "/PID", String(child.pid)], { stdio: "ignore" }).error) child.kill();
    await exited;
    return { ended: "the cleanup stopped the app and the processes it started with taskkill", normal: true };
  }
  // A signal to the whole process group also reaches Electron's GPU process, which ends while the main process still
  // quits, and the main process then aborts with "GPU process isn't usable" (SIGTRAP). So the main process alone is asked
  // to quit, which ends its own children, and the group is signalled after it exits, for anything left.
  const askedAt = Date.now();
  terminate(child, main);
  const timer = new AbortController();
  const quitInTime = await Promise.race([exited.then(() => true), delay(deadline, false, { signal: timer.signal })]).finally(() => timer.abort());
  if (!quitInTime) force();
  else if (!judged) signal(-child.pid!, "SIGTERM");
  await exited;
  if (!quitInTime) return { ended: `${who} did not quit within ${deadline} ms of the cleanup's SIGTERM, so the cleanup stopped its processes with SIGKILL`, normal: !judged };
  return { ended: `${who} exited ${exitOf(child)} ${Date.now() - askedAt} ms after the cleanup's SIGTERM`, normal: !judged || exitedNormally(child) };
}

// Direct Electron only: the process we spawn must be the main process, not an AppImage launcher.
export async function runElectronProof(
  executable: string, args: string[], options: Pick<SpawnOptions, "env" | "cwd" | "stdio">,
  journey: (app: ChildProcess, connected: (browser: { close(): Promise<void> }) => void) => Promise<void>,
  deadline = CLEANUP_QUIT_MS,
): Promise<void> {
  if (process.platform === "win32") throw new Error("Use the desktop suite for Windows proofs");
  requireTestDisplay(options.env);
  const child = spawn(executable, args, { stdio: "inherit", ...options, env: offDesktopBus(options.env), detached: true });
  await once(child, "spawn");
  const stop = watchElectron(child, () => child.pid, deadline);
  let browser: { close(): Promise<void> } | undefined;
  const failures: unknown[] = [];
  try {
    await journey(child, (connection) => { browser = connection; });
  } catch (error) {
    failures.push(error);
  }
  try {
    await browser?.close();
  } catch (error) {
    failures.push(error);
  }
  try {
    const { normal, ended } = await stop();
    if (!normal) failures.push(new Error(ended));
  } catch (error) {
    failures.push(error);
  }
  if (failures.length === 1) throw failures[0];
  if (failures.length) throw new AggregateError(failures, "Electron proof and cleanup failed");
}
