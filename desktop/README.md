# Packdeck desktop app

The desktop app shows the Packdeck panel in its own window: Profiles, Library and Settings tabs, and a reader for skill files. It uses the same Packdeck library, agent settings and environment variables as the `packdeck` command.

The panel's page is in `src/panel`. It has no Node access and loads only its own files. A small preload gives it one call, `window.packdeckRequest(name, input)`, and the main process passes each request to a separate engine process that answers it with the shared request table in `../src/panel-requests.ts`. The table also answers the draft steps for building a skill or plugin with AI and reviewing it (`packdeck.draft.*`), which the panel does not show yet. Closing the window or quitting waits for a request already sent, so a settings change is not cut off halfway. The engine stops a git or agent plugin command after the time limit the main README describes (five minutes unless `PACKDECK_COMMAND_TIMEOUT_MS` sets another), even one that ignores a request to stop, so a stuck command cannot hold the app open; the request then fails and the engine keeps running. If `PACKDECK_COMMAND_TIMEOUT_MS` is not a valid limit, every request in the panel shows that error. On macOS and Linux the engine process takes `PATH` from your login shell, so it finds `git` and the agents' commands when the app is opened from the Finder or an application menu. That lookup gives up after five seconds, whatever the time limit, and then uses the app's own `PATH`.

## Run and build

From this folder:

```text
npm install
npm start          # build and open the app
npm run test:e2e   # drive the panel in the app with scratch settings
npm run dist       # build installers for this system
```

`npm run dist` builds an NSIS installer on Windows, a dmg on macOS, and an AppImage and a deb on Linux, in `release`. A dmg builds only on macOS. The installers are not code signed and nothing is published: Windows signing is turned off, the macOS signing identity is set to none so no certificate is looked up, the macOS app keeps only the ad hoc signature written after its fuses are set, and the app does not update itself.

Set `PACKDECK_DESKTOP_EXE` to a packaged app's executable to run the end-to-end test against it, and `PACKDECK_DESKTOP_SHOTS` to a folder to save its screenshots there. The test starts the app with its own scratch Packdeck library, agent settings, empty Git configuration and Electron profile, and with agent commands off. On macOS and Linux every launch uses a scratch login shell that puts a logging `git` and stand-in `claude`, `codex` and `agy` commands first on `PATH`. There the test also checks that a request already sent finishes before the app quits when asked to (it sends the app SIGTERM, which quits like the app menu's Quit), and that with a short inherited `PATH` the app still finds `git` and the agent commands. Against an unpacked packaged executable (not an AppImage) it also checks each fuse set in `package.json`.
