import { flushStdio, parseCliInvocation, resolveDesktopTarget } from "./cli-mode.ts";
import { cliShimStatus, installCliShim, removeCliShim, type CliShimOptions } from "./cli-shim.ts";
import { clampZoom, nextZoom, viewItems, type ZoomAction } from "./zoom.ts";
import { localViews } from "./local-views.ts";
import { execFile, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { app, BrowserWindow, dialog, ipcMain, Menu, nativeImage, nativeTheme, session, Tray, utilityProcess } from "electron";
import { createRequests, shellLimit, type EngineProcess } from "./requests.ts";
import { buildTrayMenuTemplate, trayProfileNeedsPreview, trayTooltip, type TraySnapshot } from "./tray.ts";

const panelDir = path.join(import.meta.dirname, "panel");
const panelUrl = pathToFileURL(path.join(panelDir, "panel.html")).href;
const windowIcon = path.join(import.meta.dirname, process.platform === "win32" ? "icon.ico" : "icon.png");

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
let tray: Tray | null = null;
let latestTraySnapshot: TraySnapshot | null = null;
let trayBusy = false;
let pendingImpact: { name: string; enabled: boolean; exclusive?: boolean } | null = null;
const invocation = parseCliInvocation(process.argv, app.isPackaged);
const runner = app.isPackaged ? path.join(process.resourcesPath, "runner") : path.join(import.meta.dirname, "../dist-runner");

// Headless CLI mode runs before single-instance locking, login-shell lookup, or window creation.
// Give each CLI process its own disposable Chromium userData dir so it never shares the GUI's locked profile.
if (invocation.mode === "cli") {
  const cliProfile = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-cli-"));
  app.setPath("userData", cliProfile);
  if (process.platform === "darwin") app.dock?.hide();
  (globalThis as { __packdeckDesktopCli?: boolean }).__packdeckDesktopCli = true;
  void (async () => {
    let code = 1;
    try {
      const cli = (await import("./cli.mjs")) as { runCli: (argv: string[], options?: { workerDir?: string }) => Promise<number> };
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

function applyZoom(action: ZoomAction): number {
  currentZoom = nextZoom(currentZoom, action);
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
    if (pendingImpact && window && !window.isDestroyed()) {
      window.webContents.send("packdeck:open-profile-impact", pendingImpact);
      pendingImpact = null;
    }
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
  window.webContents.on("did-start-navigation", local.close);
  window.webContents.on("render-process-gone", local.close);
  window.on("closed", () => { local.close(); window = null; });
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

function sendProfileImpact(impact: { name: string; enabled: boolean; exclusive?: boolean }): void {
  if (!window || window.isDestroyed() || window.webContents.isLoading()) {
    pendingImpact = impact;
    showMainWindow();
    return;
  }
  showMainWindow();
  window.webContents.send("packdeck:open-profile-impact", impact);
}

function refreshTrayMenu(): void {
  if (!tray) return;
  try {
    const template = buildTrayMenuTemplate(
      latestTraySnapshot,
      {
        toggleProfile: (name, nextEnabled) => {
          const snap = latestTraySnapshot;
          const profile = snap?.profiles.find((item) => item.name === name);
          if (!snap || !profile) return;
          if (trayProfileNeedsPreview(profile, snap, nextEnabled, { exclusive: false })) {
            sendProfileImpact({ name, enabled: nextEnabled, exclusive: false });
            return;
          }
          void runTraySwitch(() => requests.request("packdeck.profile.switch", { name, enabled: nextEnabled }));
        },
        useBinding: (profileName) => {
          const snap = latestTraySnapshot;
          const profile = snap?.profiles.find((item) => item.name === profileName);
          if (!snap || !profile) return;
          if (trayProfileNeedsPreview(profile, snap, true, { exclusive: true })) {
            sendProfileImpact({ name: profileName, enabled: true, exclusive: true });
            return;
          }
          void runTraySwitch(() => requests.request("packdeck.profile.use", { name: profileName, exclusive: true }));
        },
        allProfilesOff: () => {
          void runTraySwitch(() => requests.request("packdeck.profile.allOff", {}));
        },
        showWindow: () => showMainWindow(),
        quit: () => app.quit(),
      },
      { busy: trayBusy },
    );
    tray.setToolTip(trayTooltip(latestTraySnapshot));
    tray.setContextMenu(Menu.buildFromTemplate(template));
  } catch {
    // Keep desktop app running if the host tray cannot update menus.
  }
}

function updateTraySnapshot(value: unknown): void {
  if (!value || typeof value !== "object") return;
  const candidate = value as Partial<TraySnapshot>;
  if (!Array.isArray(candidate.profiles)) return;
  latestTraySnapshot = candidate as TraySnapshot;
  refreshTrayMenu();
}

async function runTraySwitch(work: () => Promise<Awaited<ReturnType<typeof requests.request>>>): Promise<void> {
  if (trayBusy) return;
  trayBusy = true;
  refreshTrayMenu();
  let errorMessage = "";
  let effects: string[] = [];
  try {
    const result = await work();
    if (!result.ok) {
      errorMessage = result.message;
      if (result.notes?.length) effects.push(...result.notes);
    } else {
      if (result.value && typeof result.value === "object") {
        const val = result.value as { effects?: unknown; report?: { effects?: unknown } };
        const raw = Array.isArray(val.report?.effects) ? val.report.effects : Array.isArray(val.effects) ? val.effects : [];
        effects = raw.filter((item): item is string => typeof item === "string");
      }
      if (result.notes?.length) effects.push(...result.notes);
    }
    const snap = await requests.request("packdeck.snapshot", {});
    if (snap.ok) {
      updateTraySnapshot(snap.value);
      if (window && !window.isDestroyed() && !window.webContents.isLoading()) {
        window.webContents.send("packdeck:snapshot-updated", {
          snapshot: snap.value,
          ...(errorMessage ? { error: errorMessage } : {}),
          ...(effects.length ? { effects } : {}),
        });
      }
    } else if (errorMessage || snap.message) {
      if (window && !window.isDestroyed() && !window.webContents.isLoading()) {
        window.webContents.send("packdeck:snapshot-updated", {
          error: errorMessage || snap.message,
        });
      }
    }
  } finally {
    trayBusy = false;
    refreshTrayMenu();
  }
}

function createTray(): void {
  try {
    const baseIcon = nativeImage.createFromPath(windowIcon);
    const size = process.platform === "linux" ? 22 : 16;
    const trayIcon = baseIcon.isEmpty() ? baseIcon : baseIcon.resize({ width: size, height: size });
    tray = new Tray(trayIcon);
    tray.setToolTip("Packdeck");
    tray.on("click", () => showMainWindow());
    refreshTrayMenu();
  } catch {
    tray = null;
  }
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
    ipcMain.handle("packdeck:request", async (event, name: unknown, input: unknown) => {
      if (!isFromPanel(event)) return { ok: false, message: "Unknown sender" };
      const answer = await requests.request(name, input);
      if (name === "packdeck.snapshot" && answer.ok) updateTraySnapshot(answer.value);
      return answer;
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
    const shimOptions = async (): Promise<CliShimOptions> => {
      const resolvedEnv = await workerEnv;
      return {
        home: app.getPath("home"),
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
      try { return { ok: true as const, value: await action(await shimOptions()) }; }
      catch (error) { return { ok: false as const, message: error instanceof Error ? error.message : String(error) }; }
    };
    ipcMain.handle("packdeck:cli-shim-status", (event) =>
      isFromPanel(event) ? runShim(cliShimStatus) : { ok: false, message: "Unknown sender" },
    );
    ipcMain.handle("packdeck:cli-shim-install", (event) =>
      isFromPanel(event) ? runShim(installCliShim) : { ok: false, message: "Unknown sender" },
    );
    ipcMain.handle("packdeck:cli-shim-remove", (event) =>
      isFromPanel(event) ? runShim(removeCliShim) : { ok: false, message: "Unknown sender" },
    );
    ipcMain.handle("packdeck:pick-directory", async (event, defaultPath?: unknown) => {
      if (!isFromPanel(event) || !window) return null;
      const raw = typeof defaultPath === "string" ? defaultPath.trim() : "";
      const candidate = raw === "~"
        ? app.getPath("home")
        : /^~[\\/]/.test(raw)
          ? path.join(app.getPath("home"), raw.slice(2))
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
    if (process.platform !== "darwin") app.quit();
  });
  // The engine bounds its git and agent commands, so a stuck command cannot hold the quit forever.
  app.on("before-quit", (event) => {
    if (requests.beginQuit()) event.preventDefault();
  });
  app.on("will-quit", () => {
    tray?.destroy();
    tray = null;
    lookup?.kill("SIGKILL");
    requests.stop();
  });
}
}
