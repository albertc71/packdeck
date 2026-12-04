# Packdeck desktop app

The desktop app shows the Packdeck panel from `orca-plugin` in its own window. It uses the same Packdeck library, agent settings and environment variables as the `packdeck` command and the Orca sidebar.

The window's page has no Node access. A small preload gives the panel the same `window.orca.plugin.request` call that Orca gives it, and the main process passes each request to a separate engine process that answers it with the shared request table in `src/panel-requests.ts`. On macOS and Linux the engine process takes `PATH` from your login shell, so it finds `git` and the agents' commands when the app is opened from the Finder or an application menu.

## Run and build

From this folder:

```text
npm install
npm start          # build and open the app
npm run test:e2e   # drive the panel in the app with scratch settings
npm run dist       # build installers for this system
```

`npm run dist` builds an NSIS installer on Windows, a dmg on macOS, and an AppImage and a deb on Linux, in `release`. A dmg builds only on macOS. The installers are not code signed and the app does not update itself.

Set `PACKDECK_DESKTOP_EXE` to a packaged app's executable to run the end-to-end test against it, and `PACKDECK_DESKTOP_SHOTS` to a folder to save its screenshots there. The test starts the app with its own scratch Packdeck library and agent settings and with agent commands off.
