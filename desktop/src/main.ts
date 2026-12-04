import { execFileSync } from "node:child_process";
import path from "node:path";
import { app, BrowserWindow, ipcMain, session, utilityProcess, type UtilityProcess } from "electron";

type Answer = { ok: true; value: unknown } | { ok: false; message: string };

let window: BrowserWindow | null = null;
let worker: UtilityProcess | null = null;
let nextId = 1;
const pending = new Map<number, (answer: Answer) => void>();

// A window opened from the macOS Finder or a Linux menu gets a minimal PATH,
// so git and the agents' commands would not be found. The login shell has the user's PATH.
function workerEnv(): NodeJS.ProcessEnv {
  if (process.platform === "win32") return process.env;
  try {
    const shell = process.env.SHELL || "/bin/sh";
    const found = execFileSync(shell, ["-ilc", 'printf "%s" "$PATH"'], { encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "ignore"] });
    return found ? { ...process.env, PATH: found } : process.env;
  } catch {
    return process.env;
  }
}

function startWorker(): UtilityProcess {
  const child = utilityProcess.fork(path.join(import.meta.dirname, "engine-worker.mjs"), [], { serviceName: "Packdeck engine", env: workerEnv() });
  child.on("message", (answer: Answer & { id: number }) => {
    pending.get(answer.id)?.(answer);
    pending.delete(answer.id);
  });
  child.on("exit", (code) => {
    if (worker === child) worker = null;
    for (const resolve of pending.values()) resolve({ ok: false, message: `The Packdeck engine stopped (exit code ${code}).` });
    pending.clear();
  });
  return child;
}

function request(name: unknown, input: unknown): Promise<Answer> {
  if (typeof name !== "string") return Promise.resolve({ ok: false, message: "Unknown Packdeck request" });
  worker ??= startWorker();
  const id = nextId++;
  return new Promise((resolve) => {
    pending.set(id, resolve);
    worker!.postMessage({ id, name, input });
  });
}

function createWindow(): void {
  window = new BrowserWindow({
    width: 520,
    height: 860,
    minWidth: 360,
    title: "Packdeck",
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(import.meta.dirname, "preload.cjs"),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
    },
  });
  window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  window.webContents.on("will-navigate", (event) => event.preventDefault());
  window.on("closed", () => { window = null; });
  void window.loadFile(path.join(import.meta.dirname, "panel", "panel.html"));
}

if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on("second-instance", () => {
    if (window?.isMinimized()) window.restore();
    window?.focus();
  });
  app.whenReady().then(() => {
    session.defaultSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
    ipcMain.handle("packdeck:request", (event, name: unknown, input: unknown) =>
      event.sender === window?.webContents ? request(name, input) : { ok: false, message: "Unknown sender" });
    createWindow();
    app.on("activate", () => { if (!window) createWindow(); });
  });
  app.on("window-all-closed", () => {
    if (process.platform !== "darwin") app.quit();
  });
  app.on("will-quit", () => { worker?.kill(); });
}
