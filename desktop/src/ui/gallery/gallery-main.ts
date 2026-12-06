// Opens the design system gallery (npm run gallery). It is built into dist-gallery, outside dist,
// so it never goes into the installer.
import path from "node:path";
import { pathToFileURL } from "node:url";
import { app, BrowserWindow, nativeTheme, session } from "electron";

const here = import.meta.dirname;
const own = pathToFileURL(here + path.sep).href;

app.whenReady().then(() => {
  // Like the app, the gallery loads only its own files and nothing from the network.
  session.defaultSession.webRequest.onBeforeRequest((details, callback) => callback({ cancel: !details.url.startsWith(own) }));
  const window = new BrowserWindow({
    width: 1180,
    height: 760,
    minWidth: 760,
    minHeight: 560,
    backgroundColor: nativeTheme.shouldUseDarkColors ? "#111113" : "#ffffff",
    icon: path.join(here, process.platform === "win32" ? "icon.ico" : "icon.png"),
    title: "Packdeck design system",
    autoHideMenuBar: true,
    webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false },
  });
  window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  void window.loadFile(path.join(here, "gallery.html"));
});

app.on("window-all-closed", () => app.quit());
