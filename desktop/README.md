# Packdeck desktop app

The desktop app shares its library, agent settings and environment variables with the `packdeck` command and follows the system theme. Create, rename, duplicate, or delete off profiles in **Profiles**, bind local project folders to profiles (stored strictly in `~/.packdeck/bindings.json`, never in project repositories), switch exclusively to a profile or bound folder via **Profiles**, the `Ctrl+K` palette, or the system tray / menu-bar quick switcher (every switch uses the same impact preview, confirmation, and exact-byte approval rules as Profiles), with **Settings → Basic → Keep Packdeck in the tray** (off by default) if it should stay there after its window closes, capture your active representable setup with **Save current setup**, or **Save my current setup** on the first screen (previewing saved items alongside anything kept local), use the inline **Add skills** picker (or browse the library), and preview a profile's impact before first, changed-scope, or risky switches. Use **Export** and **Import** in **Profiles** to move deterministic portable JSON profiles (pack sources, pinned commits, memberships and tags, never approvals, history, state, `.code-views`, local paths or accounts) between computers with a preview of missing packs, differences and fresh exact-byte approvals before importing. In **Skills**, switch between **All Skills** and **By agent / pack**, open **Filters** to filter by agent, source, status or tag, switch between cards, a compact list and a **Coverage Matrix** (comparing skills, hooks, subagents, MCP servers and commands across detected agents, with **Show all agents** to reveal undetected ones), and open any item to inspect its files or exact-byte approval. Packdeck watches Packdeck's own files in `~/.packdeck`, agent settings files in detected folders, `~/.claude.json` (if present), and items added, removed or renamed directly in skill, hooks, agents, commands and prompts folders and `~/.packdeck/library` (bounded to at most 48 directory handles) so outside CLI switches and those changes refresh the panel automatically. Nested edits inside an existing folder (such as editing `SKILL.md` inside an existing skill folder, or a hook script in a subfolder) still need **Refresh** in the top bar, which reloads the snapshot and rescans the agents' skill folders on demand. While a change runs, one status line names it while navigating, search, and the inspector stay usable; only writing actions wait. Select multiple skills to tag them or add them to a profile. To enable batch switching for library skills, turn on **Batch switch library skills** under **Settings → Advanced → Switching**. When Settings puts the live reply in a **Live** tab, a Live item appears in the sidebar.

With **Keep Packdeck in the tray** on, closing the window leaves only the tray icon: Packdeck stops its window and engine processes until the next switch, so it uses less memory. A profile you confirmed in its preview, and whose files have not changed since, then switches from the tray without the window, and a notification names it. Packdeck remembers a digest of each confirmed profile's packs in `~/.packdeck/profile-previews.json`. A new or changed profile, or one with hooks or tool servers, still opens its preview, as does the first press after an update from a version without this record. Opening Packdeck again brings the window back, and **Quit Packdeck** in the tray ends it. On a desktop that shows no tray icons, leave the setting off.

Use Ctrl+K to open the command palette (including **Plugins and History**, which also lives under **Settings → Advanced**), Ctrl+J to open or close Ask Packdeck, and Ctrl+F to focus search in **Skills**. On macOS use Command in place of Ctrl. **Add link or folder** opens a dedicated review dialog with folder browsing and stays available even when AI Studio is off. **AI Studio** lets you build a skill or plugin, mix a profile, ask questions and organize the library. **Ask Packdeck** changes the plugin list by talking, docked beside every view or as a thread in AI Studio, as Settings' **Talk panel** chooses. Improve with AI and Fork in the Inspector start a separate draft with a comparison against the original.

[Local code plugins](../docs/plugins.md#local-code-plugins) use a separate trusted interaction in Plugins. The isolated preload checks the keyboard entry and button gesture. Only the main process holds the pending review. It invokes the worker for views; the engine process invokes it for AI routes and link source parsers. For development on Linux x64, prepare the locked Rust dependencies and run `npm run build:runner` before `npm start` or `npm run test:e2e`. The release build includes this step.

The panel's page is in `src/panel`. It has no Node access and loads only its own files. A small preload gives it one call, `window.packdeckRequest(name, input)`, and the main process passes each request to a separate engine process that answers it with the shared request table in `../src/panel-requests.ts`. The table also answers the draft steps for building a skill or plugin with AI, reviewing a link or folder and mixing a profile (`packdeck.draft.*`) and the threads that keep each one (`packdeck.thread.*`), which AI Studio shows, and its Send and sign-ins: `packdeck.routes`, `packdeck.send`, `packdeck.ask.send`, `packdeck.plan.send` and `packdeck.organize.send` with `packdeck.send.cancel` and `packdeck.send.status`, which says how far a running Send has got and gives the reply and thinking it has written since the offsets it is passed, for the Live reply the panel shows under the request or in its Live tab (`packdeck.setting.liveReply` chooses), `packdeck.account.*` for the Codex and Grok Build sign-ins. A running Antigravity Send's permission question comes back in `packdeck.send.status`, and `packdeck.send.permission` passes on the choice the person pressed. The panel shows a sign-in link or device code as text with Copy buttons and opens no page itself. Its `packdeck.draft.confirm` is the person's Save, so it also saves a build draft your own agent made; give it the preview's `hash` to save only the preview that was shown. The engine process answers each request as it finishes, so a long one, such as a Send or an account sign-in, does not hold up the others, including a cancel. Quitting stops a running Send or sign-in, which then applies nothing, and cancels a running link import, which then leaves no draft, and waits for any other request already sent, so a settings change is not cut off halfway. If Packdeck cannot confirm that a program it started for that work has stopped, as when the engine process itself stopped while a Claude Code check, a Send through Claude Code or Antigravity, or a link import (which may run git) ran, the app says so before it closes. A sign-in, or a Send through a Packdeck sign-in, runs no program of its own, so when the engine process stopped with none of that program work running, the app closes without that message. The engine stops a git or agent plugin command after the time limit the main README describes (five minutes unless `PACKDECK_COMMAND_TIMEOUT_MS` sets another), even one that ignores a request to stop, so a stuck command cannot hold the app open; the request then fails and the engine keeps running. If `PACKDECK_COMMAND_TIMEOUT_MS` is not a valid limit, every request in the panel shows that error. On macOS and Linux the engine process takes `PATH` from your login shell, so it finds `git` and the agents' commands when the app is opened from the Finder or an application menu. That lookup gives up after five seconds by default and then uses the app's own `PATH`. Set `PACKDECK_SHELL_TIMEOUT_MS` to a whole number from 1 to 60000 to change the lookup deadline independently of the command time limit.

## Run and build

The end-to-end tests also import the engine directly from source. Run `npm ci` in the repository root first for its SVG reader. Then, from this folder:

```text
npm install
npm start          # build and open the app
npm run test:e2e   # drive the panel in the app with scratch settings
npm run test:e2e:xvfb  # run the same checks on a private Linux display
npm run gallery    # open the design system gallery
npm run test:ui    # check the design system in the gallery
npm run icons      # regenerate PNG, ICO, and ICNS assets from assets/icon.svg
npm run test:icons # check deterministic icon generation and build/manifest wiring
npm run measure    # compare the app's speed at two versions, on Linux (see the main README)
npm run test:measure # check that the speed check's sandbox hides your home and network
npm run dist       # build distribution files for this system
```

For headless Linux runs, including Bubblewrap sandboxes, use `npm run test:e2e:xvfb` with `Xvfb`, `xauth`, util-linux's `setpriv`, `unshare` and `mount`, iproute2's `ss`, GIO's gvfs module for the stalled session bus test, `dbus-daemon` and `python3` with PyGObject for the tray test, `timeout` from GNU coreutils 9.5 or later, and libxcb 1.16 or later installed; earlier libxcb releases do not let X clients such as Electron take a socket path in `DISPLAY`, so the tests could not reach the display. Earlier `timeout` releases have two race conditions that can leave Xvfb running, or signal an unrelated process, when the command is stopped as it starts; if your distribution has applied those 9.5 fixes to an earlier release, set `PACKDECK_TIMEOUT_BACKPORT=1`. The command starts an X display of its own that admits only clients holding its cookie, runs the clipboard check there and stops the display when the tests finish. Xvfb runs in a user and mount namespace of its own whose `/tmp` is a private folder, so it never creates, replaces or removes the socket or lock files of displays already on the computer, such as a desktop's Xwayland, and it listens on no abstract socket name or TCP port, so those displays' own X clients keep reaching their server and never this one. Its display number is one that no display the command can see uses, and `DISPLAY` and `PACKDECK_TEST_DISPLAY` give the full path of its socket. This needs unprivileged user namespaces; where they are refused, or if Xvfb cannot start that display, the command stops before any test runs. Without `/dev/dri`, it selects Mesa for this run or disables Xvfb's GLX extension if the Mesa vendor file is unavailable. This avoids a crash in NVIDIA's EGL driver during Xvfb startup.

On its private Linux display, the end-to-end suite runs up to three independent windows at once. The clipboard, sign-in shutdown, skill hover and Ctrl+K palette checks run alone. Packaged apps, screenshot runs and runs without the private display still run one test at a time.

On Linux x86-64, `npm run dist` also needs a native GNU Rust toolchain and the locked worker crates cached before the offline build. See [worker build, checks and disabled targets](../docs/plugin-worker.md).

`npm run dist` builds an NSIS installer and `Packdeck-<version>-win.zip` on Windows x64, a dmg on macOS, and an AppImage and a deb on Linux, in `release`. Extract the entire ZIP and run its `Packdeck.exe` without installing. It uses the same user-profile data, `~/.packdeck` library, and agent settings as the installed app. If you install the `packdeck` command from the extracted app, the shim points to that folder; update it from Settings if you move the folder.

Local builds are not code signed and nothing is published. Unsigned Windows builds can trigger SmartScreen warnings and can be blocked by Smart App Control. On macOS no certificate is looked up: the app keeps only the ad hoc signature written after its fuses are set. The app does not update itself.

The **Mac release build** workflow runs on a `v*` tag, or by hand from the Actions tab. It builds the Apple silicon disk image on GitHub's `macos-26` runner from that commit. A tag must be `v` followed by the version in `package.json`. The run keeps the disk image and its `SHA256SUMS` as the `mac-release` artifact for 14 days, and publishes nothing.

Set `PACKDECK_DESKTOP_EXE` to a packaged app's executable to run the end-to-end test against it, and `PACKDECK_DESKTOP_SHOTS` to a folder to save its screenshots there. Every launch uses a scratch home, Packdeck library, accounts folder, agent settings, empty Git configuration and Electron profile. The tests put local Claude Code and `agy` stand-ins first on the app's search path, including when Settings or AI Studio opens. On Windows they use the .NET Framework compiler to build the stand-ins and move `LOCALAPPDATA` into the scratch folder. On macOS and Linux the stand-ins live in the scratch home's `.local/bin`, where `agy` lookup starts. They stay available even if the scratch login shell times out.

On macOS and Linux the tests also check that a request already sent finishes before the app quits (SIGTERM works like the app menu's Quit). Only the short `PATH` test turns on agent registration, using the login shell's logging `git`, `claude` and `codex` commands. Against an unpacked packaged executable (not an AppImage) it also checks each fuse set in `package.json`. The reader test checks the text Copy puts on the clipboard only on Linux when `PACKDECK_TEST_DISPLAY` names an X display of the test's own, such as a scratch Xvfb, so it never uses the clipboard of the desktop you are working on; on Windows and macOS the variable is ignored. When the check runs, the test log says it passed on that display.

## Install on a Mac

1. Get `Packdeck-<version>-arm64.dmg` and `SHA256SUMS` from a release that has a Mac download, and in their folder run `shasum -a 256 --check --ignore-missing SHA256SUMS`.
2. Open the disk image and drag **Packdeck** to **Applications**.
3. While the app is unsigned, macOS blocks the first open. Try to open Packdeck, then click **Done** on the warning, not **Move to Bin** (**Move to Trash** on some Macs). Done only closes the warning; the app does not open yet.
4. Choose Apple menu > **System Settings** > **Privacy & Security**, go to **Security** and click **Open Anyway**. The button stays for about an hour after that try.
5. If macOS warns you again, confirm that you want to open the app. Then enter your login password and click **OK**. Packdeck opens.

Local code views stay off on macOS.

## Release media

The intro video, the banner, the teaser, the README screenshots and the repository's link image are recorded from this app with the scripts in `scripts/media`. `capture.mjs` builds a scratch home holding a made-up demo library (`demo-library.mjs`: example packs, authors and installed skills), writes the pack the video adds from a folder to `packdeck-demo` at the top of the repository's drive on Windows, such as `C:\packdeck-demo`, or to `/tmp/packdeck-demo` elsewhere (it stops if that folder exists, and removes it when done), starts the built app with that home, its own Electron profile and agent commands off, and records the seven scenes of the narration in `../docs/media/narration.md` as screencast frames, then the screenshots and stills for the banner and link image. It stops with an error when a busy computer slows a scene's steps past its cut or the end card past `endCardAt`, since the video would drop the late steps or show the end card late; run it again. `assemble.mjs` cuts each scene to the narration timing in `../docs/media/timing.json` (`endCardAt` is when the end card comes up), mixes the narration over the music bed, writes the video and its poster to a folder you name, and writes the images to `../docs/media`. It stops with an error when a file misses its spec: an H.264 1920x1080 30 fps yuv420p MP4 with AAC audio and faststart, under 20 MB; 1280x800 screenshots, a 1280x400 banner, a 1280x640 link image, and a silent 960x600 teaser of at most 12 seconds and 5 MB. `assemble.mjs` needs ffmpeg and ImageMagick's `magick` on `PATH`. The narration and music are audio files kept with each release, not in the repository.

```text
npm install
node build.mjs
node scripts/media/capture.mjs <capture folder>
node scripts/media/assemble.mjs <capture folder> <narration.wav> <music.wav, or - for none> <video folder>
```

The app window opens on screen while it records. Keep it visible, because the recording takes its frames from what the window draws.

## Design system

Packdeck's design system is built from [shadcn/ui](https://ui.shadcn.com/docs): its components are copied into `src/ui` and styled with Packdeck's own colours. `components.json` sets the Base UI style (`base-nova`), the zinc base colour, CSS variables, lucide icons and the `@/` alias for `src/ui`. Everything it needs (React, Base UI, Tailwind and the `shadcn` command, pinned at 4.24.1) is a devDependency: esbuild and the Tailwind CLI bundle it into plain files, so the installer packs no packages: `dist` and the isolated worker resources, plus the repository's `LICENSE` and `THIRD_PARTY_NOTICES.md` beside the app.

- `src/ui/components/ui` holds the copied components. They are changed for Packdeck: Alert has `warning` and `info` variants; Badge has `brand`, `success` and `warning`; Switch is green when on; Input and Textarea keep 14 px text at every width; and the Sidebar never turns into a phone sheet. It stays in the window at the 760 px minimum and collapses to an icon rail (<kbd>Ctrl</kbd>+<kbd>B</kbd> in the gallery).
- `src/ui/components` holds Packdeck's own pieces built from them, such as `PackdeckBrand`, the sidebar header that shows only the logo in the icon rail.
- `src/ui/styles/globals.css` holds the colours, the bundled Geist font and 13 px body text.
- `src/panel` holds the panel's screens (Profiles, Skills, the slide-over Inspector drawer, the Ctrl+K Command Palette, the Ctrl+J Ask Packdeck dock, Settings, the notices, the empty views and AI Studio). They are React components that import only from `src/ui`. In the panel the sidebar follows the window: it collapses to the icon rail at 900 px wide and below, and <kbd>Ctrl</kbd>+<kbd>B</kbd> is left to the page.
- `src/ui/gallery` is a page that shows every component in the light theme beside the dark one. `npm run gallery` builds it into `dist-gallery` and opens it. It is never packaged.

### Add a component

From this folder, run `npx shadcn add <component>`, for example `npx shadcn add accordion`. Then:

1. Check `package.json`. The command can add packages under `dependencies`; move each one to `devDependencies` with `npm install -D <package>`, because the installer packs no packages.
2. Look for classes that change at a web breakpoint (`md:`, `lg:`). Packdeck's window is 760 px wide at least, so a phone layout below 768 px must not apply.
3. Use Packdeck's colour names in place of fixed colours.
4. Add the component to `src/ui/gallery/gallery.tsx` and check it with `npm run gallery` in both themes.

### Use the colours

Write the colour names as Tailwind classes, such as `bg-background`, `text-muted-foreground`, `border-border`, `bg-brand-soft` or `text-warning-foreground`. Never write a colour value in a component, except for `PackdeckLogo` in `src/ui/components/packdeck-brand.tsx` (fixed Stacked Deck brand colours to match `assets/icon.svg`) and `HarnessIcon` in `src/ui/components/harness-icons.tsx` (real AI provider brand marks). The window follows the system's light or dark theme. Each name has a light and a dark value in `globals.css`. `data-theme="light"` or `data-theme="dark"` on an element sets one theme for that element and everything inside it.

| Names | Use |
| --- | --- |
| `background`, `foreground`, `surface`, `card`, `popover`, `muted`, `accent`, `border`, `input`, `ring` | shadcn's surfaces, text and lines |
| `primary`, `secondary`, `destructive`, `destructive-foreground` | shadcn's buttons and errors; `destructive-foreground` is error text on a tinted fill |
| `sidebar`, `sidebar-foreground`, `sidebar-primary`, `sidebar-accent`, `sidebar-border` | the sidebar |
| `brand`, `brand-soft`, `brand-border`, `brand-foreground` | Packdeck's indigo: the current item, information and reload hints |
| `success`, `success-soft`, `success-border`, `success-foreground` | something on or up to date |
| `warning`, `warning-soft`, `warning-border`, `warning-foreground` | clashes and other warnings |
| `switch`, `switch-off`, `switch-thumb`, `switch-thumb-off` | the switch track and thumb |

The `-soft` names are fills, the `-border` names are outlines, and the `-foreground` names are text on those fills.

Body text is 13 px. Text is set in Geist (Latin and Latin Extended, about 46 KB, under the SIL Open Font License) so Linux does not fall back to a wider font. The packaged app carries it in `dist/panel/fonts`. Code is set in the system's monospace font.

### Build

`build.mjs` has a `buildUi` step for a design system page. It bundles the TSX entry with esbuild into `<entry>.js` and builds `globals.css` with the Tailwind CLI into `ui.css`, which reads class names only from `src/ui` and `src/panel`. It also copies the Geist files into `fonts`. `npm run build` runs it for the panel, so `dist/panel` holds `panel.html`, `panel.js`, the other ES modules, `ui.css` and `fonts`, and copies `assets/icon.png` and `assets/icon.ico` into `dist` (and `dist-gallery` for `--gallery`). `assets/icon.svg` is the master source for the app icons; keep it in step with `PackdeckLogo` and run `npm run icons` to regenerate `icon.png`, `icon-256.png`, `icon.ico`, and `icon.icns`. The panel tests in the repository's `test` folder build the page with a single classic script in a scratch folder with `node build.mjs --panel <folder>`, leaving `dist` alone, and load that `panel.js`. They need `npm install` both in the repository's top folder and in this one.
