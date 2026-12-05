import { execFile } from "node:child_process";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { app, BrowserWindow, ipcMain, nativeTheme, session, utilityProcess, type UtilityProcess } from "electron";

type Answer = { ok: true; value: unknown } | { ok: false; message: string };

const panelDir = path.join(import.meta.dirname, "panel");
const panelUrl = pathToFileURL(path.join(panelDir, "panel.html")).href;

let window: BrowserWindow | null = null;
let worker: UtilityProcess | null = null;
let quitting = false;
let nextId = 1;
const pending = new Map<number, (answer: Answer) => void>();
const AI_STARTS = new Set(["packdeck.send", "packdeck.account.connect"]);

// A window opened from the macOS Finder or a Linux menu gets a minimal PATH,
// so git and the agents' commands would not be found. The login shell has the user's PATH.
// Its startup files may print text of their own, so the value travels between markers,
// and the shell runs asynchronously so a slow startup does not hold the window.
// Requests wait for this lookup, and quitting waits for requests, so it gives up at its own deadline:
// a shell that ignores signals, or leaves a program holding its output open, never ends the lookup by itself.
const mark = "__PACKDECK_PATH__";
const workerEnv = new Promise<NodeJS.ProcessEnv>((resolve) => {
  if (process.platform === "win32") return resolve(process.env);
  const deadline = setTimeout(() => {
    shell.kill("SIGKILL");
    resolve(process.env);
  }, 5000);
  const shell = execFile(process.env.SHELL || "/bin/sh", ["-ilc", `printf '${mark}%s${mark}' "$PATH"`], { encoding: "utf8" }, (_error, stdout) => {
    clearTimeout(deadline);
    const found = new RegExp(`${mark}(.*?)${mark}`, "s").exec(stdout ?? "")?.[1];
    resolve(found ? { ...process.env, PATH: found } : process.env);
  });
});

function settle(id: number, answer: Answer): void {
  pending.get(id)?.(answer);
  pending.delete(id);
  if (quitting && !pending.size) app.quit();
}

function startWorker(env: NodeJS.ProcessEnv): UtilityProcess {
  const child = utilityProcess.fork(path.join(import.meta.dirname, "engine-worker.mjs"), [], { serviceName: "Packdeck engine", env });
  child.on("message", (answer: Answer & { id: number }) => settle(answer.id, answer));
  child.on("exit", (code) => {
    if (worker === child) worker = null;
    for (const id of [...pending.keys()]) settle(id, { ok: false, message: `The Packdeck engine stopped (exit code ${code}).` });
  });
  return child;
}

async function request(name: unknown, input: unknown): Promise<Answer> {
  if (typeof name !== "string") return { ok: false, message: "Unknown Packdeck request" };
  if (quitting) return { ok: false, message: "Packdeck is closing." };
  const id = nextId++;
  const answer = new Promise<Answer>((resolve) => pending.set(id, resolve));
  try {
    const env = await workerEnv;
    // A quit asked for while this request waited for the lookup finds no engine to stop, so a Send or sign-in
    // is refused here instead of starting; a settings change already asked for still runs.
    if (quitting && AI_STARTS.has(name)) {
      settle(id, { ok: false, message: "Packdeck is closing." });
      return answer;
    }
    worker ??= startWorker(env);
    worker.postMessage({ id, name, input });
  } catch (error) {
    settle(id, { ok: false, message: `The Packdeck engine could not start: ${error instanceof Error ? error.message : String(error)}` });
  }
  return answer;
}

function isPanelFile(url: string): boolean {
  if (!url.startsWith("file:")) return false;
  const relative = path.relative(panelDir, fileURLToPath(url));
  return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative);
}

function createWindow(): void {
  window = new BrowserWindow({
    width: 1180,
    height: 760,
    minWidth: 760,
    minHeight: 560,
    // The panel's own window colour, so the window shows no other colour before the page paints.
    backgroundColor: nativeTheme.shouldUseDarkColors ? "#111113" : "#ffffff",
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
  void window.loadURL(panelUrl);
}

if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on("second-instance", () => {
    if (window?.isMinimized()) window.restore();
    window?.focus();
  });
  app.whenReady().then(() => {
    // The panel needs only its own files; nothing else loads, so the page stays offline.
    session.defaultSession.webRequest.onBeforeRequest((details, callback) => callback({ cancel: !isPanelFile(details.url) }));
    // The reader's Copy button is the panel's only use of a permission.
    session.defaultSession.setPermissionRequestHandler((_contents, permission, callback) => callback(permission === "clipboard-sanitized-write"));
    ipcMain.handle("packdeck:request", (event, name: unknown, input: unknown) => {
      const frame = event.senderFrame;
      const fromPanel = event.sender === window?.webContents && frame !== null && frame.parent === null && frame.url === panelUrl;
      return fromPanel ? request(name, input) : { ok: false, message: "Unknown sender" };
    });
    createWindow();
    app.on("activate", () => { if (!window) createWindow(); });
  });
  app.on("window-all-closed", () => {
    if (process.platform !== "darwin") app.quit();
  });
  // Stopping the engine mid-request could leave an agent's settings half changed,
  // so quitting waits for requests already sent; settle() quits once they answer.
  // The engine bounds its git and agent commands, so a stuck command cannot hold the quit forever,
  // and it stops a running Send or sign-in when asked, answering once each has stopped.
  app.on("before-quit", (event) => {
    // Always, even with nothing pending: a sign-in waits in the engine between the panel's requests.
    if (!quitting && worker) {
      const id = nextId++;
      pending.set(id, () => undefined);
      worker.postMessage({ id, name: "packdeck.stop-ai", input: {} });
    }
    quitting = true;
    if (pending.size) event.preventDefault();
  });
  app.on("will-quit", () => { worker?.kill(); });
}
