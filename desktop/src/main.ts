import { localViews } from "./local-views.ts";
import { execFile, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { app, BrowserWindow, dialog, ipcMain, nativeTheme, session, utilityProcess } from "electron";
import { createRequests, shellLimit, type EngineProcess } from "./requests.ts";

const panelDir = path.join(import.meta.dirname, "panel");
const panelUrl = pathToFileURL(path.join(panelDir, "panel.html")).href;
const windowIcon = path.join(import.meta.dirname, process.platform === "win32" ? "icon.ico" : "icon.png");

const ZOOM_MIN = 0.75;
const ZOOM_MAX = 1.5;
const ZOOM_STEP = 0.1;

function clampZoom(value: number): number {
  if (!Number.isFinite(value)) return 1;
  return Math.round(Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, value)) * 100) / 100;
}

function stepZoom(current: number, delta: number): number {
  const next = delta > 0
    ? Math.ceil((current + 1e-9) * 10) / 10
    : Math.floor((current - 1e-9) * 10) / 10;
  return clampZoom(next);
}

function uiPrefsPath(): string {
  return path.join(app.getPath("userData"), "ui-prefs.json");
}

function loadZoomFactor(): number {
  try {
    const raw = JSON.parse(fs.readFileSync(uiPrefsPath(), "utf8")) as { zoomFactor?: unknown };
    return typeof raw.zoomFactor === "number" ? clampZoom(raw.zoomFactor) : 1;
  } catch {
    return 1;
  }
}

function saveZoomFactor(zoomFactor: number): void {
  try {
    const file = uiPrefsPath();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ zoomFactor }, null, 2) + "\n", "utf8");
    fs.renameSync(tmp, file);
  } catch {
    // Ignore preference write errors so zoom remains responsive.
  }
}

let currentZoom = 1;

let window: BrowserWindow | null = null;
const runner = app.isPackaged ? path.join(process.resourcesPath, "runner") : path.join(import.meta.dirname, "../dist-runner");
const local = localViews(runner);

// A window opened from the macOS Finder or a Linux menu gets a minimal PATH,
// so git and the agents' commands would not be found. The login shell has the user's PATH.
// Its startup files may print text of their own, so the value travels between markers,
// and the shell runs asynchronously so a slow startup does not hold the window.
// All but the initial library and draft reads wait for this lookup, so it gives up at its own deadline:
// a shell that ignores signals, or leaves a program holding its output open, never ends the lookup by itself.
// A read answered before the lookup lets a person quit while the shell still runs, so the quit stops it, and only the
// app that holds the single-instance lock starts one.
const locked = app.requestSingleInstanceLock();
let lookup: ChildProcess | undefined;
const mark = "__PACKDECK_PATH__";
const workerEnv = new Promise<NodeJS.ProcessEnv>((resolve) => {
  if (!locked || process.platform === "win32") return resolve(process.env);
  const deadline = setTimeout(() => {
    shell.kill("SIGKILL");
    resolve(process.env);
  }, shellLimit(process.env));
  const shell = lookup = execFile(process.env.SHELL || "/bin/sh", ["-ilc", `printf '${mark}%s${mark}' "$PATH"`], { encoding: "utf8" }, (_error, stdout) => {
    clearTimeout(deadline);
    const found = new RegExp(`${mark}(.*?)${mark}`, "s").exec(stdout ?? "")?.[1];
    resolve(found ? { ...process.env, PATH: found } : process.env);
  });
});

const requests = createRequests({
  env: workerEnv,
  fork: (env, pathReady) => utilityProcess.fork(path.join(import.meta.dirname, "engine-worker.mjs"), pathReady ? [runner, "--path-ready"] : [runner], { serviceName: "Packdeck engine", env }) as EngineProcess,
  quit: () => app.quit(),
  stopFailed: (message) => dialog.showErrorBox("Packdeck could not confirm that its AI work stopped", message),
});

function isFromPanel(event: Electron.IpcMainInvokeEvent): boolean {
  const frame = event.senderFrame;
  return event.sender === window?.webContents && frame !== null && frame.parent === null && frame.url === panelUrl;
}

function isPanelFile(url: string): boolean {
  if (!url.startsWith("file:")) return false;
  const relative = path.relative(panelDir, fileURLToPath(url));
  return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative);
}

function applyZoom(next: number): number {
  currentZoom = clampZoom(next);
  saveZoomFactor(currentZoom);
  if (window && !window.isDestroyed()) {
    window.webContents.setZoomFactor(currentZoom);
    window.webContents.send("packdeck:zoom-changed", currentZoom);
  }
  return currentZoom;
}

function createWindow(): void {
  currentZoom = loadZoomFactor();
  window = new BrowserWindow({
    width: 1180,
    height: 760,
    minWidth: 760,
    minHeight: 560,
    // The panel's own window colour, so the window shows no other colour before the page paints.
    backgroundColor: nativeTheme.shouldUseDarkColors ? "#111113" : "#ffffff",
    icon: windowIcon,
    title: "Packdeck",
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(import.meta.dirname, "preload.cjs"),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      zoomFactor: currentZoom,
    },
  });
  window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  window.webContents.on("will-navigate", (event) => event.preventDefault());
  window.webContents.on("did-finish-load", () => {
    window?.webContents.setZoomFactor(currentZoom);
  });
  window.webContents.on("before-input-event", (event, input) => {
    if (input.type !== "keyDown" || input.alt || !(input.control || input.meta)) return;
    if (input.key === "+" || input.key === "=" || input.code === "NumpadAdd") {
      event.preventDefault();
      applyZoom(stepZoom(currentZoom, ZOOM_STEP));
    } else if (input.key === "-" || input.key === "_" || input.code === "NumpadSubtract") {
      event.preventDefault();
      applyZoom(stepZoom(currentZoom, -ZOOM_STEP));
    } else if (input.key === "0" || input.code === "Numpad0") {
      event.preventDefault();
      applyZoom(1);
    }
  });
  window.webContents.on("did-start-navigation", local.close);
  window.webContents.on("render-process-gone", local.close);
  window.on("closed", () => { local.close(); window = null; });
  void window.loadURL(panelUrl);
}

if (!locked) app.quit();
else {
  app.on("second-instance", () => {
    if (window?.isMinimized()) window.restore();
    window?.focus();
  });
  app.whenReady().then(() => {
    requests.launch();
    // The panel needs only its own files; nothing else loads, so the page stays offline.
    session.defaultSession.webRequest.onBeforeRequest((details, callback) => callback({ cancel: !isPanelFile(details.url) }));
    // The reader's Copy button is the panel's only use of a permission.
    session.defaultSession.setPermissionRequestHandler((_contents, permission, callback) => callback(permission === "clipboard-sanitized-write"));
    ipcMain.handle("packdeck:request", (event, name: unknown, input: unknown) =>
      isFromPanel(event) ? requests.request(name, input) : { ok: false, message: "Unknown sender" },
    );
    ipcMain.handle("packdeck:local-view", async (event, action: string, value: string) => {
      if (!isFromPanel(event)) return { error: "Unknown sender" };
      try { return { value: await local.request(action, value) }; }
      catch (error) { return { error: (error as Error).message }; }
    });
    ipcMain.handle("packdeck:zoom-get", (event) => (isFromPanel(event) ? currentZoom : 1));
    ipcMain.handle("packdeck:zoom-set", (event, action: unknown) => {
      if (!isFromPanel(event)) return currentZoom;
      if (action === "in") return applyZoom(stepZoom(currentZoom, ZOOM_STEP));
      if (action === "out") return applyZoom(stepZoom(currentZoom, -ZOOM_STEP));
      if (action === "reset") return applyZoom(1);
      return currentZoom;
    });
    createWindow();
    app.on("activate", () => { if (!window) createWindow(); });
  });
  app.on("window-all-closed", () => {
    if (process.platform !== "darwin") app.quit();
  });
  // The engine bounds its git and agent commands, so a stuck command cannot hold the quit forever.
  app.on("before-quit", (event) => {
    if (requests.beginQuit()) event.preventDefault();
  });
  app.on("will-quit", () => {
    lookup?.kill("SIGKILL");
    requests.stop();
  });
}
