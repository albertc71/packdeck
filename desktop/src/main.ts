import { flushStdio, parseCliInvocation, resolveDesktopTarget } from "./cli-mode.ts";
import { cliShimStatus, installCliShim, removeCliShim, type CliShimOptions } from "./cli-shim.ts";
import { clampZoom, nextZoom, viewItems, type ZoomAction } from "./zoom.ts";
import { localViews } from "./local-views.ts";
import { execFile, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { app, BrowserWindow, dialog, ipcMain, Menu, nativeImage, nativeTheme, Notification, session, Tray, utilityProcess } from "electron";
import { createLastLibrary, libraryKey } from "./last-library.ts";
import { createRequests, shellLimit, type EngineProcess } from "./requests.ts";
import { changesTrayMenu, createTrayController, createTrayFollower, switchNotice } from "./tray.ts";
import { readUiPrefs, writeUiPref } from "./ui-prefs.ts";
import { homesFromEnv } from "../../src/paths.ts";
import { inStorePackage } from "../../src/store-package.ts";
import { STORE_PACKAGE_ARGUMENT } from "./store-argument.ts";
import { TRAY_COMMAND_CHANNEL, TRAY_KEEP_GET_CHANNEL, TRAY_KEEP_SET_CHANNEL, TRAY_TAKE_PENDING_CHANNEL } from "./tray-channels.ts";

const panelDir = path.join(import.meta.dirname, "panel");
const panelUrl = pathToFileURL(path.join(panelDir, "panel.html")).href;
const windowIcon = path.join(import.meta.dirname, process.platform === "win32" ? "icon.ico" : "icon.png");

function uiPrefsPath(): string {
  return path.join(app.getPath("userData"), "ui-prefs.json");
}

function loadZoomFactor(): number {
  const { zoomFactor } = readUiPrefs(uiPrefsPath());
  return typeof zoomFactor === "number" ? clampZoom(zoomFactor) : 1;
}

function saveZoomFactor(zoomFactor: number): void {
  try {
    writeUiPref(uiPrefsPath(), { zoomFactor });
  } catch {
    // Ignore preference write errors so zoom remains responsive.
  }
}

let currentZoom = 1;

let window: BrowserWindow | null = null;
let tray: Tray | null = null;
let rendererReadyForTray = false;
let keepInTray = false;
let quitting = false;
let balloonClick: (() => void) | null = null;
// Keep references to clickable notifications until they close so GC cannot drop their click handlers.
const activeNotifications = new Set<Notification>();
const invocation = parseCliInvocation(process.argv, app.isPackaged);
const runner = app.isPackaged ? path.join(process.resourcesPath, "runner") : path.join(import.meta.dirname, "../dist-runner");

// Headless CLI mode runs before single-instance locking, login-shell lookup, or window creation.
// Give each CLI process its own disposable Chromium userData dir so it never shares the GUI's locked profile.
if (invocation.mode === "cli") {
  const cliProfile = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-cli-"));
  app.setPath("userData", cliProfile);
  app.commandLine.appendSwitch("log-level", "3");
  if (process.platform === "darwin") app.dock?.hide();
  (globalThis as { __packdeckDesktopCli?: boolean }).__packdeckDesktopCli = true;
  void (async () => {
    let code = 1;
    try {
      const cli = await import("./cli.mjs");
      code = await cli.runCli(invocation.args, { workerDir: runner });
    } catch (error) {
      process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
      code = 1;
    } finally {
      await flushStdio();
      try { fs.rmSync(cliProfile, { recursive: true, force: true }); } catch { /* ignore temp cleanup errors on exit */ }
      app.exit(code);
    }
  })();
} else {
const local = localViews(runner);

// A window opened from the macOS Finder or a Linux menu gets a minimal PATH,
// so git and the agents' commands would not be found. The login shell has the user's PATH.
// Its startup files may print text of their own, so the value travels between markers,
// and the shell runs asynchronously so a slow startup does not hold the window.
// Requests other than the initial library, draft and running Send reads wait for this lookup, so it has its own deadline:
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
  onFsChange: (event) => {
    if (window && !window.isDestroyed()) window.webContents.send("packdeck:fs-changed", event);
    if (tray && changesTrayMenu(event.paths)) void trayFollower.refresh();
  },
  onSends: (sends) => {
    const had = trayController.sends.length > 0;
    trayController.updateSends(sends);
    if (had && sends.length === 0 && resting()) releaseWhenIdle();
  },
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

function applyZoom(action: ZoomAction): number {
  currentZoom = nextZoom(currentZoom, action);
  saveZoomFactor(currentZoom);
  if (window && !window.isDestroyed()) {
    window.webContents.setZoomFactor(currentZoom);
    window.webContents.send("packdeck:zoom-changed", currentZoom);
  }
  return currentZoom;
}

// With no window, Packdeck rests in the tray. Without a tray icon only opening Packdeck again could bring it back.
const resting = (): boolean => keepInTray && tray !== null && !window;

const IDLE_MS = 3000;
// How soon to look again when a sign-in or link import outlives the window; a Send reports its end through onSends.
const STILL_BUSY_MS = 30_000;
let idleTimer: NodeJS.Timeout | undefined;
function releaseWhenIdle(wait = IDLE_MS): void {
  clearTimeout(idleTimer);
  if (!resting()) return;
  idleTimer = setTimeout(() => {
    void requests.release(resting).then((released) => { if (!released) releaseWhenIdle(STILL_BUSY_MS); });
  }, wait);
}

// The packdeck command can switch profiles while no engine watches, so the tray menu follows these two files itself.
let libraryWatch: fs.FSWatcher | undefined;
let refreshTimer: NodeJS.Timeout | undefined;
function watchLibrary(): void {
  stopLibraryWatch();
  try {
    libraryWatch = fs.watch(homesFromEnv(process.env).packdeck, (_event, file) => {
      if (file !== null && file !== "profiles.json" && file !== "bindings.json") return;
      clearTimeout(refreshTimer);
      refreshTimer = setTimeout(() => { if (resting()) void trayFollower.refresh(); }, 300);
    });
    libraryWatch.on("error", stopLibraryWatch);
  } catch { /* With no library folder there is no profile to follow. */ }
}
function stopLibraryWatch(): void {
  clearTimeout(refreshTimer);
  libraryWatch?.close();
  libraryWatch = undefined;
}

function notify(title: string, body: string, onClick?: () => void): (() => void) | undefined {
  // Windows shows a notification only for an app registered with its Start menu, which the ZIP build is not.
  try {
    if (process.platform === "win32") {
      balloonClick = onClick ?? null;
      tray?.displayBalloon({ title, content: body || "Switched from the tray." });
      return onClick ? () => {
        if (balloonClick !== onClick) return;
        balloonClick = null;
        tray?.removeBalloon();
      } : undefined;
    } else if (Notification.isSupported()) {
      const notice = new Notification({ title, body, silent: !onClick });
      if (onClick) {
        activeNotifications.add(notice);
        const drop = () => activeNotifications.delete(notice);
        notice.on("click", () => { drop(); onClick(); });
        notice.on("close", drop);
      }
      notice.show();
      return () => {
        activeNotifications.delete(notice);
        try { notice.close(); } catch { /* The desktop notification may already be closed. */ }
      };
    }
  } catch { /* The tray menu still shows the profile state or waiting question. */ }
  return undefined;
}

function windowColors() {
  // Match the ground (--sidebar) and text (--foreground) in the panel's stylesheet.
  return nativeTheme.shouldUseDarkColors
    ? { color: "#141416", symbolColor: "#e7e7eb" }
    : { color: "#f4f4f6", symbolColor: "#1d1d22" };
}

function createWindow(): void {
  clearTimeout(idleTimer);
  stopLibraryWatch();
  requests.launch();
  currentZoom = loadZoomFactor();
  const colors = windowColors();
  const created = window = new BrowserWindow({
    ...(process.platform === "darwin" ? {
      titleBarStyle: "hiddenInset" as const,
      titleBarOverlay: true,
      trafficLightPosition: { x: 8, y: 11 },
    }
      : process.platform === "win32" ? { titleBarStyle: "hidden" as const, titleBarOverlay: colors }
      : {}),
    width: 1180,
    height: 760,
    minWidth: 760,
    minHeight: 560,
    // The panel's own window colour, so the window shows no other colour before the page paints.
    backgroundColor: colors.color,
    icon: windowIcon,
    title: "Packdeck",
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(import.meta.dirname, "preload.cjs"),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      zoomFactor: currentZoom,
      additionalArguments: inStorePackage() ? [STORE_PACKAGE_ARGUMENT] : [],
    },
  });
  if (process.platform === "win32") {
    const recolor = () => {
      const colors = windowColors();
      created.setTitleBarOverlay(colors);
      created.setBackgroundColor(colors.color);
    };
    nativeTheme.on("updated", recolor);
    created.once("closed", () => nativeTheme.off("updated", recolor));
  }
  window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  window.webContents.on("will-navigate", (event) => event.preventDefault());
  window.webContents.on("did-finish-load", () => {
    window?.webContents.setZoomFactor(currentZoom);
  });
  window.webContents.on("before-input-event", (event, input) => {
    if (input.type !== "keyDown" || input.alt || !(input.control || input.meta)) return;
    if (input.key === "+" || input.key === "=" || input.code === "NumpadAdd") {
      event.preventDefault();
      applyZoom("in");
    } else if (input.key === "-" || input.key === "_" || input.code === "NumpadSubtract") {
      event.preventDefault();
      applyZoom("out");
    } else if (input.key === "0" || input.code === "Numpad0") {
      event.preventDefault();
      applyZoom("reset");
    }
  });
  window.webContents.on("did-start-navigation", (event) => {
    local.close();
    if (event.isMainFrame) rendererReadyForTray = false;
  });
  window.webContents.on("render-process-gone", () => {
    local.close();
    rendererReadyForTray = false;
  });
  window.on("show", () => trayController.windowVisibilityChanged());
  window.on("hide", () => trayController.windowVisibilityChanged());
  window.on("minimize", () => trayController.windowVisibilityChanged());
  window.on("restore", () => trayController.windowVisibilityChanged());
  window.on("closed", () => {
    requests.stopWatching();
    local.close();
    rendererReadyForTray = false;
    window = null;
    trayController.windowVisibilityChanged();
    if (resting()) {
      watchLibrary();
      releaseWhenIdle();
    }
  });
  rendererReadyForTray = false;
  trayController.windowVisibilityChanged();
  void window.loadURL(panelUrl);
}

function showMainWindow(): void {
  if (!window || window.isDestroyed()) {
    createWindow();
    return;
  }
  if (window.isMinimized()) window.restore();
  window.show();
  window.focus();
}

const trayController = createTrayController({
  showWindow: showMainWindow,
  sendIfReady: (command) => {
    if (!window || window.isDestroyed() || !rendererReadyForTray) return false;
    window.webContents.send(TRAY_COMMAND_CHANNEL, command);
    return true;
  },
  onMenuChange: () => {
    if (!tray) return;
    try {
      tray.setToolTip(trayController.tooltip());
      tray.setContextMenu(Menu.buildFromTemplate(trayController.menuTemplate()));
    } catch {
      // Keep desktop app running if the host tray cannot update menus.
    }
  },
  quit: () => app.quit(),
  resting,
  windowVisible: () => Boolean(window && !window.isDestroyed() && window.isVisible() && !window.isMinimized()),
  canNotify: () => !quitting && (window && !window.isDestroyed() ? !window.isVisible() || window.isMinimized() : resting() || process.platform === "darwin"),
  notifyPermission: (_send, notice, onClick) => notify(notice.title, notice.body, onClick),
  switchQuietly: async (command) => {
    const input = command.kind === "use" ? { name: command.name, exclusive: true } : { name: command.name, enabled: command.enabled };
    const answer = await requests.request("packdeck.profile.switchPreviewed", input);
    if (!answer.ok) return { failed: `Switching ${command.name} from the tray failed: ${answer.message}`, notes: answer.notes };
    const result = answer.value as { switched: false } | { switched: true; report: Parameters<typeof switchNotice>[1] };
    if (!result.switched) return { switched: false, notes: answer.notes };
    const { title, body } = switchNotice(command, result.report, answer.notes);
    notify(title, body);
    await trayFollower.refresh();
    return { switched: true };
  },
});
const trayFollower = createTrayFollower(trayController, (name, input) => requests.request(name, input), (notes) => {
  if (notes.length > 0) notify("Packdeck", notes.join("\n"));
  releaseWhenIdle();
});

function createTray(): void {
  try {
    const baseIcon = nativeImage.createFromPath(windowIcon);
    const size = process.platform === "linux" ? 22 : 16;
    const trayIcon = baseIcon.isEmpty() ? baseIcon : baseIcon.resize({ width: size, height: size });
    tray = new Tray(trayIcon);
    tray.setToolTip(trayController.tooltip());
    tray.on("click", () => showMainWindow());
    tray.on("balloon-click", () => {
      const handler = balloonClick;
      balloonClick = null;
      handler?.();
    });
    tray.setContextMenu(Menu.buildFromTemplate(trayController.menuTemplate()));
  } catch {
    tray = null;
  }
}

if (!locked) app.quit();
else {
  const lastLibrary = createLastLibrary(path.join(app.getPath("userData"), "last-library.json"), libraryKey(path.join(import.meta.dirname, "engine-worker.mjs"), homesFromEnv(process.env)));
  app.on("second-instance", () => {
    if (app.isReady()) showMainWindow();
  });
  app.whenReady().then(() => {
    keepInTray = readUiPrefs(uiPrefsPath()).keepInTray === true;
    requests.launch();
    // The panel needs only its own files; nothing else loads, so the page stays offline.
    session.defaultSession.webRequest.onBeforeRequest((details, callback) => callback({ cancel: !isPanelFile(details.url) }));
    // The reader's Copy button is the panel's only use of a permission.
    session.defaultSession.setPermissionRequestHandler((_contents, permission, callback) => callback(permission === "clipboard-sanitized-write"));
    ipcMain.handle("packdeck:last-library", (event) => (isFromPanel(event) ? lastLibrary.read() : null));
    ipcMain.handle("packdeck:request", async (event, name: unknown, input: unknown) => {
      if (!isFromPanel(event)) return { ok: false, message: "Unknown sender" };
      const answer = await requests.request(name, input);
      if (name === "packdeck.snapshot" && answer.ok) trayFollower.shown(answer.value, lastLibrary.keep);
      return answer;
    });
    ipcMain.handle(TRAY_TAKE_PENDING_CHANNEL, (event) => {
      if (!isFromPanel(event)) return [];
      rendererReadyForTray = true;
      return trayController.takePending();
    });
    ipcMain.handle(TRAY_KEEP_GET_CHANNEL, (event) =>
      isFromPanel(event) ? { ok: true, value: { on: keepInTray, available: tray !== null } } : { ok: false, message: "Unknown sender" },
    );
    ipcMain.handle(TRAY_KEEP_SET_CHANNEL, (event, on: unknown) => {
      if (!isFromPanel(event)) return { ok: false, message: "Unknown sender" };
      try { writeUiPref(uiPrefsPath(), { keepInTray: on === true }); }
      catch (error) { return { ok: false, message: `Packdeck could not save this setting: ${error instanceof Error ? error.message : String(error)}` }; }
      keepInTray = on === true;
      return { ok: true, value: { on: keepInTray, available: tray !== null } };
    });
    ipcMain.handle("packdeck:local-view", async (event, action: string, value: string) => {
      if (!isFromPanel(event)) return { error: "Unknown sender" };
      // The lock warning travels beside the answer, never in its data.
      try { return { value: await local.request(action, value), notes: local.notes() }; }
      catch (error) { return { error: (error as Error).message, notes: local.notes() }; }
    });
    ipcMain.handle("packdeck:zoom-get", (event) => (isFromPanel(event) ? currentZoom : 1));
    ipcMain.handle("packdeck:zoom-set", (event, action: unknown) => {
      if (!isFromPanel(event)) return currentZoom;
      if (action === "in" || action === "out" || action === "reset") return applyZoom(action);
      return currentZoom;
    });
    const userHome = (): string => (process.platform === "win32" ? app.getPath("home") : os.homedir());
    const shimOptions = async (): Promise<CliShimOptions> => {
      const resolvedEnv = await workerEnv;
      return {
        home: userHome(),
        env: process.env,
        pathEnv: resolvedEnv.PATH,
        recordPath: path.join(app.getPath("userData"), "cli-shim.json"),
        target: resolveDesktopTarget({
          isPackaged: app.isPackaged,
          execPath: process.execPath,
          appPath: app.getAppPath(),
          env: process.env,
        }),
      };
    };
    const runShim = async (action: (options: CliShimOptions) => Promise<Awaited<ReturnType<typeof cliShimStatus>>>) => {
      try {
        const options = await shimOptions();
        return { ok: true as const, value: await requests.finish(() => action(options)) };
      }
      catch (error) { return { ok: false as const, message: error instanceof Error ? error.message : String(error) }; }
    };
    // The Store package's command comes from its app execution alias. A PATH entry would outlast the package, and the
    // launcher and PATH entry of an installer's app are not the Store package's to read or remove.
    const shimRequest = (event: Electron.IpcMainInvokeEvent, action: Parameters<typeof runShim>[0]) => {
      if (!isFromPanel(event)) return { ok: false as const, message: "Unknown sender" };
      if (inStorePackage()) return { ok: false as const, message: "The Microsoft Store package brings the packdeck command itself." };
      return runShim(action);
    };
    ipcMain.handle("packdeck:cli-shim-status", (event) => shimRequest(event, cliShimStatus));
    ipcMain.handle("packdeck:cli-shim-install", (event) => shimRequest(event, installCliShim));
    ipcMain.handle("packdeck:cli-shim-remove", (event) => shimRequest(event, removeCliShim));
    ipcMain.handle("packdeck:pick-directory", async (event, defaultPath?: unknown) => {
      if (!isFromPanel(event) || !window) return null;
      const raw = typeof defaultPath === "string" ? defaultPath.trim() : "";
      const home = userHome();
      const candidate = raw === "~"
        ? home
        : /^~[\\/]/.test(raw)
          ? path.join(home, raw.slice(2))
          : raw;
      const resolved = candidate && !candidate.includes("\0") && fs.existsSync(candidate) ? candidate : undefined;
      const picked = await dialog.showOpenDialog(window, {
        title: "Choose workspace directory",
        ...(resolved ? { defaultPath: resolved } : {}),
        properties: ["openDirectory"],
      });
      return picked.canceled ? null : (picked.filePaths[0] ?? null);
    });
    Menu.setApplicationMenu(Menu.buildFromTemplate([
      ...(process.platform === "darwin" ? [{ role: "appMenu" as const }] : []),
      { role: "fileMenu" },
      { role: "editMenu" },
      { role: "viewMenu", submenu: viewItems(applyZoom) },
      { role: "windowMenu" },
    ]));
    createWindow();
    createTray();
    app.on("activate", () => { if (!window) createWindow(); });
  });
  app.on("window-all-closed", () => {
    if (process.platform !== "darwin" && !resting()) app.quit();
  });
  // The engine bounds its git and agent commands, and each program the packdeck command's PATH entry needs has 15
  // seconds, so a stuck one cannot hold the quit forever.
  app.on("before-quit", (event) => {
    quitting = true;
    trayController.beginQuit();
    if (requests.beginQuit()) event.preventDefault();
  });
  app.on("will-quit", () => {
    quitting = true;
    trayController.beginQuit();
    requests.stopWatching();
    clearTimeout(idleTimer);
    stopLibraryWatch();
    tray?.destroy();
    tray = null;
    lookup?.kill("SIGKILL");
    requests.stop();
    lastLibrary.flush();
  });
}
}
