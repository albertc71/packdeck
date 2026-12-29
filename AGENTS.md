# Desktop proof drivers

Prefer the existing `desktop/test/desktop.e2e.test.ts` launcher, including for Windows and packaged apps. For a one-off Linux or macOS proof that launches Electron directly, import `runElectronProof` from `desktop/test/electron-cleanup.ts` in the checkout under test. Use Node 22.18 or newer, a disposable home and profile, local agent stand-ins and an isolated debugging port.

```js
await runElectronProof(electron, [desktop, `--user-data-dir=${profile}`, `--remote-debugging-port=${port}`], { env }, async (app, connected) => {
  await waitForDebugger(app, port);
  const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
  connected(browser);
  await checkPanel(browser);
});
```

On Linux, run the driver on a private display, `sh desktop/scripts/with-xvfb.sh node <driver>`: `runElectronProof` refuses your desktop's display and keeps the app off your session bus, so a proof puts no tray icon or notification in your bar. A proof that needs a bus names its own private one in `PACKDECK_TEST_SESSION_BUS` in `env`. A driver that starts Electron some other way calls `requireTestDisplay(env)` and passes Electron `offDesktopBus(env)`, both from the same file.

Supply the debugger wait and panel assertions in the driver. Register the connection immediately. Let failures propagate, including every error in an `AggregateError`. Report success and remove scratch data only after the helper settles (remove data in `finally`).

Never send SIGTERM to the process group first: losing GPU helpers while Electron is running can cause SIGTRAP. The helper disconnects Playwright, asks the main process to quit, then sweeps its group after exit. A missed deadline forces a group stop and fails the proof. A signal or nonzero exit fails even when all UI checks passed.

A script or test never passes the whole environment on to `packdeck`, the engine or the app; use `stripAgentEnv` (or `fileOnlyEnv`) from `test/agent-env.ts`, or a cleared environment (`env -i` / `bwrap --clearenv`), and set a disposable `HOME` (and `USERPROFILE` on Windows). Run one test file with `node test/run-tests.mjs <file>`; plain `node --test` skips `test/run-tests.mjs`, leaving inherited variables open in test files that do not call the helper.

Before pushing a new or changed root test (`test/*.test.ts`) whose result can depend on inherited environment variables, file ownership or groups, or outside tools such as `getfacl`, run its file in the Linux launcher's `root` mode. The batch check runs the root suite in that sandbox, which sets `PACKDECK_REGISTER_CLI=0`, maps one group and offers few tools, so such a test can pass on your computer and hold a batch. Use it for one focused pass you already owe, not as an extra full run; native runs, required repeats, live proof, review and the full batch check all stay. A file that needs the desktop packages, such as one importing `test/panel-setup.ts`, or the built worker cannot run in this mode: a failure there says nothing about the sandbox, so it waits for the full round. The mode needs a Linux x64 computer with Bubblewrap and Node 24 on PATH, and runs what you committed. Keep the cache outside the checkout and reuse it until `package-lock.json` changes:

```sh
python3 -B platform/prepare.py <new-cache> --cli
python3 -B platform/check.py <new-cache> root test/<name>.test.ts
```

For a non-breaking change (fix, feature, chore, test or docs) rated low or medium on every risk dimension, keep type checks, focused tests, the Linux root-mode check when required, timing repeats and live proof before pushing. Keep all isolation rules and checks specifically required before push. Do not queue a duplicate full Linux test run or full root sweep on your computer before push when GitHub's mandatory platform (24, full) batch check covers the same checks: the independent reviewer may accept that mandatory GitHub check instead. Confirm coverage and the merge requirement first. State which checks still await GitHub. Require the full check to pass on the final batch before merge. If coverage differs, a check failed or the reviewer asks for it, run the full check locally.

Run 10 consecutive repeats only for tests that depend on timing, file watchers, child-process races, signals, locks or the desktop app; deterministic unit, CLI and formal tests need their deliberate break check and one clean pass. Chain one version's command-line checks (type checks, focused tests and any timing repeats) into one heavy run on your computer instead of queuing separate runs per test file or repeat round, plus at most one desktop run and one Linux root-mode sandbox run when required.

After a rebase or replay, the independent reviewer compares the change’s own commits with git range-diff. A result that passed on the earlier version still counts when neither that difference nor the new base reaches what it checks. Rerun the type checks and every check they do reach, and name the version each kept result came from. The reviewer may agree to this in advance for later rebases that meet the same conditions. The mandatory GitHub batch check must still pass on the final batch before merge.

The approved vision of what Packdeck is for is in VISION.md; a change should align with it, or be resisted by it.
