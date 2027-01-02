// End-to-end journey for the desktop app the approved Packdeck plan asks for:
// every panel action, driven through the desktop window, its bridge and its engine process.
// Set PACKDECK_DESKTOP_EXE to drive a packaged app; otherwise it runs the built dist folder.
import { offlineArgs } from "../platform/offline.ts";
import { exitOf, offDesktopBus, requireTestDisplay, signal, watchElectron, terminate, type Stop } from "./electron-cleanup.ts";
import { stallReport } from "./stall-report.ts";
import { createDemoHome, seedLibrary, writeSkill } from "../scripts/media/demo-library.mjs";
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import { createRequire } from "node:module";
import path from "node:path";
import { createInterface } from "node:readline";
import test, { describe, type TestContext, type TestOptions } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import fuses from "@electron/fuses";
import fuseConstants from "@electron/fuses/dist/constants.js";
import { chromium, type Browser, type Locator, type Page } from "playwright-core";
import { agentName } from "../../src/harness-registry.ts";
import { HOOK_DIALECTS } from "../../src/hook-runner.ts";
import { LOCK_WAIT_MS, openAccounts } from "../../src/accounts.ts";
import { findAgy } from "../../src/antigravity.ts";
import { grokCustodyOf } from "../../src/apply.ts";
import { CHECK_TIMEOUT_MS, STOP_CONFIRM_MS } from "../../src/claude-code.ts";
import { engineFromEnv } from "../../src/engine.ts";
import { defaultHomes, packFilesRoot } from "../../src/paths.ts";
import { createSnapshotHolder } from "../../src/snapshot-parts.ts";
import { loadState, saveProfiles, saveState } from "../../src/store.ts";
import { addMessage, closeThread, createThread } from "../../src/threads.ts";
import { stripAgentEnv } from "../../test/agent-env.ts";
import { denyRead, readsEverything } from "../../test/deny-read.ts";
import { localGitTransport } from "../../test/local-git-transport.ts";
import { plainFolder } from "../../test/scratch-folder.ts";
import { assertTerminalWrapper, standInTerminal, standInTerminalWithShell } from "../../test/terminal-stand-ins.ts";

const desktop = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const fixtures = path.resolve(desktop, "..", "test", "fixtures");
const shots = process.env.PACKDECK_DESKTOP_SHOTS;
const windows = process.platform === "win32";
const packaged = process.env.PACKDECK_DESKTOP_EXE;
const testDisplay = process.platform === "linux" ? process.env.PACKDECK_TEST_DISPLAY : undefined;
const parallel = testDisplay && testDisplay === process.env.DISPLAY && !packaged && !shots;
// A quit has no bound of its own (waitForQuit), so a test's time limit allows this much for each quit it waits on. On a
// Windows PC with every processor busy and under 1 GB of memory free, one quit took 181 s.
const QUIT_ROOM_MS = 300_000;

// The person's own Git configuration (signing, hooks, URL rewrites) must not reach the fixture or the app:
// every inherited GIT_ variable (a repository, inline -c settings, a template folder) is dropped,
// and global and system configuration are replaced by an empty file.
// Nothing a test starts from it gets the person's session bus either, or a bus the outer run opted into.
const inherited: NodeJS.ProcessEnv = offDesktopBus(Object.fromEntries(Object.entries(stripAgentEnv(process.env)).filter(([name]) => !name.toUpperCase().startsWith("GIT_") && name !== "PACKDECK_TEST_SESSION_BUS")));
delete inherited.PACKDECK_SHELL_TIMEOUT_MS;

function gitIsolation(root: string): NodeJS.ProcessEnv {
  const config = path.join(root, "gitconfig");
  if (!fs.existsSync(config)) fs.writeFileSync(config, "");
  return { GIT_CONFIG_GLOBAL: config, GIT_CONFIG_NOSYSTEM: "1" };
}

function git(root: string, cwd: string, ...args: string[]): void {
  const hooks = path.join(root, "no-hooks");
  fs.mkdirSync(hooks, { recursive: true });
  const settings = ["user.name=Packdeck test", "user.email=test@packdeck.invalid", "commit.gpgsign=false", `core.hooksPath=${hooks}`];
  execFileSync("git", [...settings.flatMap((setting) => ["-c", setting]), ...args], { cwd, stdio: "ignore", env: { ...inherited, ...gitIsolation(root) } });
}

// Scratch Packdeck and agent homes, an installed skill to scan, and a local repository
// that stands in for a GitHub pack through git's insteadOf rewrite.
// On macOS and Linux every launch also gets the scratch login shell, never the person's own.
function scratch(root: string, base = inherited): NodeJS.ProcessEnv {
  installProgramStandIns(root);
  const env: NodeJS.ProcessEnv = {
    ...providerEnv(root, base),
    PACKDECK_ACCOUNTS_HOME: path.join(root, "accounts"),
    PACKDECK_REGISTER_CLI: "0",
    PACKDECK_HOME: path.join(root, "packdeck"),
    ...gitIsolation(root),
    ...(windows ? {} : loginShell(root)),
  };
  for (const [name, file, fixture] of [
    ["CLAUDE", "settings.json", "claude-settings.json"],
    ["CODEX", "config.toml", "codex-config.toml"],
    ["GEMINI", "config.json", "gemini-config.json"],
    ["GEMINI", "skills.json", "gemini-skills.json"],
    ["GROK", "config.toml", "grok-config.toml"],
  ]) {
    const home = name === "GEMINI" ? defaultHomes(root).gemini : path.join(root, name.toLowerCase());
    fs.mkdirSync(home, { recursive: true });
    fs.copyFileSync(path.join(fixtures, "settings", fixture), path.join(home, file));
    env[`PACKDECK_${name}_HOME`] = home;
  }
  for (const name of ["CLAUDE", "AGENTS", "GROK", "CODEX", "GEMINI", "CURSOR", "CURSOR_SYSTEM", "PI", "COPILOT", "KIMI", "KIMI_CODE", "CONFIG_AGENTS", "OPENCODE"]) {
    env[`PACKDECK_${name}_SKILLS`] = path.join(root, "skills", name.toLowerCase());
    fs.mkdirSync(env[`PACKDECK_${name}_SKILLS`]!, { recursive: true });
  }
  fs.cpSync(path.join(fixtures, "ub", "skills", "ub-mode"), path.join(root, "skills", "claude", "ub-mode"), { recursive: true });
  fs.cpSync(path.join(fixtures, "matt"), path.join(root, "matt"), { recursive: true });
  fs.writeFileSync(path.join(root, "matt", "skills", "tdd", "notes.md"), "Notes the reader lists\n");
  const repo = path.join(root, "ponytail");
  fs.cpSync(path.join(fixtures, "ponytail"), repo, { recursive: true });
  git(root, repo, "init", "-q", "-b", "main");
  git(root, repo, "add", ".");
  git(root, repo, "commit", "-q", "-m", "ponytail");
  // On Windows git's file transport starts its own sh.exe, which cannot start when the PC is short of memory, so git
  // reads the fixture through its receiver directly. Git's trace keeps the errors the engine keeps off the panel.
  const transport = localGitTransport(repo, pathToFileURL(repo).href);
  Object.assign(env, { GIT_ALLOW_PROTOCOL: transport.protocol, GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: `url.${transport.url}.insteadOf`, GIT_CONFIG_VALUE_0: "https://github.com/example/ponytail.git", GIT_TRACE2_EVENT: gitTrace(root) });
  return env;
}

function gitTrace(root: string): string {
  return path.join(root, "git-trace.json");
}

// The messages of the error events git wrote to its trace from the given offset on. A record git was still writing, or
// a trace that cannot be read, adds nothing, so the failure the caller reports is never replaced by a trace error.
function gitErrors(trace: string, from: number): string[] {
  let text: string;
  try { text = fs.readFileSync(trace).subarray(from).toString("utf8"); } catch { return []; }
  return text.split(/\r?\n/).flatMap((line) => {
    try { const event = JSON.parse(line); return event?.event === "error" && typeof event.msg === "string" ? [event.msg] : []; } catch { return []; }
  });
}

// An app opened from the Finder or a menu gets a short PATH; the login shell has the user's.
// This login shell prints a greeting, as startup files can, and puts the logging tools first on PATH.
// The git sleeps while the slow marker exists so the test can quit during a request.
// While the hang marker exists it does not finish and ignores SIGTERM, as a stuck command can.
// It ends by itself once the marker is gone, so the test's teardown stops it without signalling a recorded process id.
function stuckWhile(marker: string, pidFile: string): string {
  return `if [ -e '${marker}' ]; then echo $$ > '${pidFile}'; trap '' TERM; n=0; while [ -e '${marker}' ] && [ $n -lt 3000 ]; do sleep 0.2; n=$((n+1)); done; exit 1; fi`;
}

function loginShell(root: string): NodeJS.ProcessEnv {
  const tools = path.join(root, "tools");
  fs.mkdirSync(tools);
  const realGit = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  const stuckGit = stuckWhile(path.join(root, "hang"), path.join(root, "git.pid"));
  const slowGit = `n=0; while [ -e '${root}/slow' ] && [ $n -lt 3000 ]; do sleep 0.2; n=$((n+1)); done`;
  fs.writeFileSync(path.join(tools, "git"), `#!/bin/sh\necho "$1" >> '${root}/git.log'\n${stuckGit}\n${slowGit}\nexec '${realGit}' "$@"\n`, { mode: 0o755 });
  const shell = path.join(root, "login-shell");
  // While the stalled-shell marker exists, startup does not finish and ignores SIGTERM.
  const stall = stuckWhile(path.join(root, "stall-shell"), path.join(root, "shell.pid"));
  fs.writeFileSync(shell, `#!/bin/sh\n${stall}\necho "Welcome back"\nPATH='${tools}':"$PATH" exec /bin/sh -c "$2"\n`, { mode: 0o755 });
  return { SHELL: shell };
}

// A launch whose app did not open its debugging port, with what the app was waiting on. opened waits for the same app
// to open its port after all, for up to the time given.
class StalledLaunch extends Error {
  readonly opened: (waitMs: number) => Promise<string>;
  constructor(message: string, opened: (waitMs: number) => Promise<string>) { super(message); this.opened = opened; }
}

async function stalled(child: ChildProcess, port: number, env: NodeJS.ProcessEnv, startedAt: number): Promise<StalledLaunch> {
  const waited = ((Date.now() - startedAt) / 1000).toFixed(1);
  const report = await stallReport(child.pid!, port, env).catch((error: Error) => `What it was waiting on could not be read: ${error.message}`);
  return new StalledLaunch(`Desktop app did not open its debugging port within ${waited} s${report ? `\n${report}` : ""}`, (waitMs) => debuggerAddress(child, port, env, waitMs));
}

// Starts watching for the address before its first wait, so a caller that releases a stalled app after calling it
// cannot miss the address the app then prints.
async function debuggerAddress(child: ChildProcess, port: number, env: NodeJS.ProcessEnv, waitMs: number): Promise<string> {
  const startedAt = Date.now();
  if (port !== 0) {
    const endpoint = `http://127.0.0.1:${port}`;
    for (let tries = 0; ; tries++) {
      if (child.exitCode !== null || child.signalCode !== null) throw new Error(`Desktop app exited ${exitOf(child)}`);
      if (await fetch(`${endpoint}/json/version`).then(() => true, () => false)) return endpoint;
      if (tries >= waitMs / 100) throw await stalled(child, port, env, startedAt);
      await delay(100);
    }
  }
  // Concurrent windows cannot reserve a port by probing it and then closing it. Use the
  // address Electron bound, as in the gallery, and keep draining stderr after startup.
  return new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => stalled(child, port, env, startedAt).then(finish), waitMs);
    const exited = () => finish(new Error(`Desktop app exited ${exitOf(child)}`));
    let pending = "";
    const read = (chunk: Buffer) => {
      pending += chunk;
      const address = pending.match(/DevTools listening on (ws:\/\/127\.0\.0\.1:\d+\/devtools\/browser\/[^\s]+)\r?\n/);
      if (address) finish(address[1]);
      else pending = pending.slice(pending.lastIndexOf("\n") + 1);
    };
    function finish(result: string | Error) {
      clearTimeout(timer);
      child.off("exit", exited);
      child.stderr!.off("data", read).resume();
      if (typeof result === "string") resolve(result);
      else reject(result);
    }
    child.once("exit", exited);
    child.stderr!.on("data", read);
  });
}

async function freePort(): Promise<number> {
  const server = net.createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as net.AddressInfo;
  server.close();
  return port;
}

type App = { page: Page; process: ChildProcess; userData: string; main: number };

// How to stop each app launched on a scratch folder, in launch order. The folder's one cleanup stops them all before it
// removes the folder: an app still running holds its profile there, so removing the folder first fails on Windows, and a
// cleanup that throws skips every later one, which would leave a restarted test's second app running.
const launched = new Map<string, Stop[]>();

// Makes a test's scratch folder and registers its cleanup before anything that can fail, so a test that fails while it
// sets up its folders or launches the app still removes the folder.
function scratchRoot(t: import("node:test").TestContext, prefix = "packdeck-desktop-"): string {
  const root = plainFolder(prefix);
  const stops: Stop[] = [];
  launched.set(root, stops);
  t.after(async () => {
    launched.delete(root);
    // A stuck git or stalled login shell ignores SIGTERM; without its marker it ends by itself, even when the test failed.
    for (const marker of ["hang", "slow", "stall-shell"]) fs.rmSync(path.join(root, marker), { force: true });
    const abnormal: string[] = [];
    for (const stop of stops) {
      const { ended, normal } = await stop();
      t.diagnostic(ended);
      if (!normal) abnormal.push(ended);
    }
    // On Windows, files in Electron's profile can stay locked for a few seconds after the app exits, even with no Electron process left.
    // fs.rmSync's retries do not wait there (Node 25 sleeps a thousandth of the intended delay between them), so it gives up at once;
    // fs.promises.rm waits 100 ms longer before each retry, about 5.5 s in all.
    await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 10 });
    // A test whose own checks passed still fails when its app crashed or would not quit.
    assert.deepEqual(abnormal, [], "every app the test opened exited normally");
  });
  return root;
}

// waitMs is how long the launch waits for the app's debugging port before it reports the app as stalled.
// opened is what the window shows once the test may start: by default the checked library, since a relaunch first draws
// the last one with its switches locked.
async function launch(root: string, env: NodeJS.ProcessEnv, appFolder = desktop, waitMs = 30_000, opened = '#app[aria-busy="false"] #content button'): Promise<App> {
  const stops = launched.get(root);
  if (!stops) throw new Error("launch the app only on a folder scratchRoot made, whose cleanup stops it");
  // Fail before Electron can fall through to an installed program if the fixture is missing or shadowed.
  const bin = programFolder(root);
  assert.equal(env.HOME, root);
  assert.equal(env.PATH?.split(path.delimiter)[0], bin);
  fs.accessSync(path.join(bin, windows ? "claude.exe" : "claude"), fs.constants.X_OK);
  assert.equal(findAgy(env)?.command, path.join(bin, windows ? "agy.exe" : "agy"));
  const exe = process.env.PACKDECK_DESKTOP_EXE ?? (createRequire(import.meta.url)("electron") as string);
  const args = process.env.PACKDECK_DESKTOP_EXE ? [] : [appFolder];
  const port = parallel ? 0 : await freePort();
  // Its own Electron profile keeps the app's single-instance lock away from a Packdeck already open.
  const userData = path.join(root, "user-data");
  requireTestDisplay(env);
  const appEnv = offDesktopBus(env);
  // An AppImage starts the app as a child of its own runtime, so the test stops the whole process group.
  const child = spawn(exe, [...args, ...offlineArgs, `--user-data-dir=${userData}`, `--remote-debugging-port=${port}`], {
    env: appEnv,
    stdio: parallel ? ["ignore", "ignore", "pipe"] : "ignore",
    detached: !windows,
  });
  let browser: Browser | undefined;
  // A directly launched Electron is the test's own child; only a packaged app's Electron is read from the debugger.
  let main = packaged ? undefined : child.pid;
  const stop = watchElectron(child, () => main);
  stops.push(async () => {
    await browser?.close().catch(() => undefined);
    return stop();
  });
  browser = await chromium.connectOverCDP(await debuggerAddress(child, port, appEnv, waitMs));
  const named = await browserPid(browser);
  if (main !== undefined && named !== main) throw new Error(`the debugger names process ${named}, not the launched Electron ${main}, as Electron's main process`);
  main = named;
  const context = browser.contexts()[0];
  // The debugger can answer before the window has created or loaded its page.
  const page = context.pages()[0] ?? (await context.waitForEvent("page"));
  await page.waitForURL(/panel\.html$/);
  await page.waitForSelector(opened);
  return { page, process: child, userData, main };
}

// The Electron main process, read from the debugger, since a packaged AppImage runs it as a child.
async function browserPid(browser: Browser): Promise<number> {
  const cdp = await browser.newBrowserCDPSession();
  const { processInfo } = (await cdp.send("SystemInfo.getProcessInfo")) as { processInfo: Array<{ type: string; id: number }> };
  return processInfo.find((info) => info.type === "browser")!.id;
}

// A launched Electron is followed through the test's own handle on its process, whose exit no later process with the
// same number can stand in for; only an Electron an AppImage's runtime started is followed by its number.
function electronEnded(child: ChildProcess, main: number): boolean {
  return main === child.pid ? child.exitCode !== null || child.signalCode !== null : !alive(main);
}

// On a busy Windows PC a screenshot of the window, which usually takes under a second, once did not finish within
// Playwright's default 30 s. A test that takes screenshots allows this much more time for each one.
const SHOT_ROOM_MS = shots ? 120_000 : 0;

async function shot(page: Page, name: string): Promise<void> {
  if (shots) await page.screenshot({ path: path.join(shots, `${name}.png`), timeout: SHOT_ROOM_MS });
}

// Search and view controls can stay usable while the engine finishes a request.
async function idle(page: Page): Promise<void> {
  await page.waitForFunction(() => document.querySelector("#app")?.getAttribute("aria-busy") === "false");
}

// A theme or window-width change fades colours and slides the sidebar's width, so a picture taken before those
// transitions end shows the view half-drawn. Two frames pass first, so the change's transitions have started and are
// listed. Only transitions are awaited: a spinner's endless rotation never finishes.
async function settled(page: Page): Promise<void> {
  await idle(page);
  await page.evaluate(async () => {
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    await Promise.all(document.getAnimations().filter((animation) => animation instanceof CSSTransition).map((animation) => animation.finished.catch(() => undefined)));
  });
}

async function errorText(page: Page): Promise<string> {
  await idle(page);
  return (await page.locator("#messages .error").innerText()).trim();
}

async function click(page: Page, name: string | RegExp): Promise<void> {
  await page.getByRole("button", { name, exact: typeof name === "string" }).click();
  await idle(page);
}

// A skipped folder keeps Restore open. Its original notice belongs in Full details, not behind the dialog.
async function folderNotice(page: Page, restoring: boolean, picture?: string): Promise<string> {
  const notices = restoring ? page.getByTestId("restore-leftovers-details") : page.locator("#messages");
  if (restoring) await notices.locator("summary").click();
  const said = await notices.innerText();
  assert.equal(await page.locator("#messages .error").count(), 0, said);
  if (picture) await shot(page, picture);
  await click(page, restoring ? "Cancel" : "Dismiss notice");
  return said;
}

// Reads the agents' folders again from the Library, where Refresh stands, and leaves the window there.
async function rescan(page: Page): Promise<void> {
  await page.locator('#nav [data-focus-key="nav:skills"]').click();
  await view(page, "Refresh");
}

// Presses one line of Library's View menu. A line that ticks leaves the menu open, so it is closed after.
async function view(page: Page, line: string): Promise<void> {
  await page.locator("#library-view").click();
  const menu = page.getByRole("menu");
  await menu.locator('[role^="menuitem"]', { hasText: line }).click();
  if (await menu.isVisible()) await page.keyboard.press("Escape");
  await menu.waitFor({ state: "detached" });
  await idle(page);
}

// Opens the new profile's dialog from Home. The first screen offers it itself when no skill is found, and among Other
// ways to start when some are on.
async function startProfile(page: Page): Promise<void> {
  await tab(page, "Home");
  const create = page.locator('[data-focus-key="new-profile-tile"], [data-focus-key="first-profile"]');
  const ways = page.getByRole("button", { name: "Other ways to start", exact: true });
  await create.or(ways).first().waitFor();
  if (await create.isVisible()) await create.click();
  else {
    await ways.click();
    await page.getByRole("dialog").getByRole("button", { name: "Create", exact: true }).click();
  }
  await page.getByRole("form", { name: "Create profile" }).waitFor();
}

async function createProfile(page: Page, name: string): Promise<void> {
  await startProfile(page);
  await page.getByLabel("Profile name").fill(name);
  await page.getByRole("form", { name: "Create profile" }).getByRole("button", { name: "Create", exact: true }).click();
  await page.getByRole("dialog").waitFor({ state: "detached" });
  await idle(page);
}

// The profiles on Home, and opening one's own page.
async function profileNames(page: Page): Promise<string[]> {
  await tab(page, "Home");
  await page.locator('ul[aria-label="Profiles"]').waitFor();
  return page.locator('ul[aria-label="Profiles"] [data-focus-key^="profile:"] > span:first-child').allInnerTexts();
}

async function openProfile(page: Page, name: string): Promise<Locator> {
  await tab(page, "Home");
  await page.locator(`[data-focus-key="profile:${name}"]`).click();
  const found = page.getByTestId("profile-page").filter({ has: page.getByRole("heading", { name, exact: true }) });
  await found.waitFor();
  return found;
}

// What Home's heading says is on.
const profilesOn = (page: Page): Promise<string> => page.locator("#content h1").innerText();

async function chooseMenu(page: Page, trigger: string | RegExp, item: string): Promise<void> {
  await page.getByRole("button", { name: trigger, exact: typeof trigger === "string" }).click();
  await page.getByRole("menuitem", { name: item, exact: true }).click();
  await idle(page);
}

async function openAdvancedSettings(page: Page): Promise<void> {
  const details = page.locator(".settings details").first();
  await details.waitFor();
  const isOpen = await details.evaluate((el) => (el as HTMLDetailsElement).open);
  if (!isOpen) await details.locator("> summary").click();
}

async function tab(page: Page, name: string): Promise<void> {
  if (name === "Library" || name === "Installed") {
    await page.getByRole("navigation", { name: "Packdeck sections" }).getByRole("button", { name: /^Library/ }).click();
    await page.locator('[data-focus-key="hub-tab:skills"]').click();
    // "Library" is its skills under the heading of the pack or agent they came with, "Installed" the same as one list.
    if ((await page.locator("[data-pack-heading]").count() > 0) !== (name === "Library")) await view(page, "Group by agent or pack");
    return;
  }
  if (name === "Plugins") {
    await page.getByRole("navigation", { name: "Packdeck sections" }).getByRole("button", { name: /^Settings/ }).click();
    await openAdvancedSettings(page);
    await page.getByRole("button", { name: "Open Plugins and History" }).click();
    return;
  }
  await page.getByRole("navigation", { name: "Packdeck sections" }).getByRole("button", { name: new RegExp(`^${name}`) }).click();
}

async function confirmImpactIfOpen(page: Page): Promise<void> {
  const confirm = page.locator('[role="dialog"] [data-focus-key="confirm-switch"]');
  if (await confirm.count()) {
    await page.locator('[role="dialog"] [data-focus-key="confirm-switch"]:not([disabled])').waitFor();
    await confirm.click();
    await page.getByRole("dialog").waitFor({ state: "detached" });
  }
  await idle(page);
}

async function openFilters(page: Page): Promise<void> {
  await view(page, "Filter by tag");
}

// A link import first asks the network whether the host answers, so this offline test adds a GitHub link (rewritten
// to a local repository by git's insteadOf) through the engine's direct add and the panel's Refresh instead.
// A failed add names only the link, so the failure carries git's own errors from the trace scratch() set up.
async function addGitHubPack(page: Page, root: string, link: string): Promise<void> {
  const trace = gitTrace(root);
  // The trace only explains a refusal, so one that cannot be read leaves the add to run and its refusal to stand.
  let from = 0;
  try { from = fs.statSync(trace).size; } catch {}
  const refusal = await page.evaluate((source) => (window as any).packdeckRequest("packdeck.add", { source, folders: [] }).then(() => null, (error: { message?: string }) => String(error?.message ?? error)), link);
  if (refusal !== null) assert.fail(`${refusal}; git said: ${gitErrors(trace, from).join(" | ") || "nothing"}`);
  await rescan(page);
  await tab(page, "Library");
}

// A local folder goes through Add link or folder as a person would: stage, check the choices, save, back to the Library.
async function addPack(page: Page, source: string): Promise<void> {
  await tab(page, "Library");
  await page.click("#open-add");
  const dialog = page.getByRole("dialog");
  await dialog.locator("#input-source").waitFor();
  await dialog.locator("#input-source").fill(source);
  await click(page, "Stage for review");
  const save = dialog.getByRole("button", { name: "Save to library", exact: true });
  // The dialog says why it refused; the page says it too once the dialog is closed.
  const refused = dialog.getByRole("alert").first();
  await save.or(refused).first().waitFor();
  if (await refused.isVisible()) {
    await dialog.locator('[data-slot="dialog-close"]').click();
    await dialog.waitFor({ state: "detached" });
    return;
  }
  const check = dialog.getByRole("button", { name: "Check choices", exact: true });
  if (await check.count()) await click(page, "Check choices");
  await save.click();
  await dialog.locator("[aria-label=Saved]").waitFor();
  await idle(page);
  await dialog.locator('[data-slot="dialog-close"]').click();
  await dialog.waitFor({ state: "detached" });
  await tab(page, "Library");
}

// The packs the grouped Library names in its headings.
async function packs(page: Page): Promise<string[]> {
  return page.locator("[data-pack-heading]").allInnerTexts();
}

// The panel beside Library's list: what it shows, one of its folded parts opened, and closing it.
const panelOf = (page: Page): Locator => page.locator("[data-item-panel]");

// Library draws only the rows near its window, so one further down is there once the list has scrolled to it.
async function reveal(page: Page, row: Locator): Promise<void> {
  await idle(page);
  const list = page.locator(".library-list");
  await list.or(panelOf(page)).first().waitFor();
  if (await row.count()) return;
  // The rows at a new place are drawn a frame after the scroll, so each step, the one to the top too, waits for them.
  const scrollTo = (step: "top" | "down") => list.evaluate((node, step) => new Promise<boolean>((done) => {
    const from = node.scrollTop;
    node.scrollTop = step === "top" ? 0 : from + node.clientHeight / 2;
    requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(() => done(node.scrollTop > from))));
  }), step);
  await scrollTo("top");
  while (!(await row.count())) {
    if (!(await scrollTo("down"))) return row.waitFor({ timeout: 5000 });
  }
}

// A pack's skill row by its name. Its key holds the skill's folder, which a folder reviewed on the way in can move.
const packSkill = (page: Page, pack: string, name: string): Locator =>
  page.locator(`[data-skill-key^="${pack}:"]`).filter({ has: page.locator('[data-focus-key^="skill-inspect:"]').getByText(name, { exact: true }) });

async function openItem(page: Page, row: Locator): Promise<Locator> {
  await reveal(page, row);
  const button = row.locator('[data-focus-key*="-inspect:"]');
  const name = await button.innerText();
  await button.click();
  await panelOf(page).getByRole("heading", { level: 2, name, exact: true }).waitFor();
  await idle(page);
  return panelOf(page);
}

async function openPart(page: Page, id: string): Promise<Locator> {
  const part = panelOf(page).locator(`[data-part="${id}"]`);
  const fold = part.locator("h3 button");
  if (await fold.getAttribute("aria-expanded") !== "true") await fold.click();
  return part;
}

async function agentSwitch(page: Page, skill: Locator, agent: string): Promise<Locator> {
  await openItem(page, skill);
  return (await openPart(page, "agents")).getByRole("switch", { name: new RegExp(` for ${agent}(\\.|$)`) });
}

async function closeInspector(page: Page): Promise<void> {
  await panelOf(page).getByRole("button", { name: "Close panel" }).click();
  await panelOf(page).waitFor({ state: "detached" });
}

// What a pack's own menu does, from its heading in the grouped Library.
async function packMenu(page: Page, pack: string, item: string): Promise<void> {
  await chooseMenu(page, `More for ${pack}`, item);
}

function plugins(settings: string): Record<string, boolean> {
  const enabled: Record<string, boolean> = JSON.parse(fs.readFileSync(settings, "utf8")).enabledPlugins ?? {};
  return Object.fromEntries(Object.entries(enabled).filter(([id]) => id.endsWith("@packdeck")));
}

// A profile's own switch, on its deck or its page. Its name says what a press does, so it is found by its key.
function profileSwitch(page: Page, name: string) {
  return page.locator(`[data-focus-key="profile-switch:${name}"]`);
}

async function on(page: Page, name: string): Promise<boolean> {
  return (await page.locator("[data-item-panel], .settings").getByRole("switch", { name }).getAttribute("aria-checked")) === "true";
}

// On a private display, run only independent profiles together. Copy needs exclusive
// focus, the quit-during-sign-in check must not share port 1455 with Settings, and
// the skill hover and Ctrl+K palette checks lose Playwright's pointer to the display's
// own when another window opens or closes.
// Register those as ordinary top-level tests, outside the concurrent suite.
// The concurrent suite reads this list once, at the end of this file, and node:test runs a describe callback as soon as
// it is declared, so a journey declared after it would never register. journey() refuses one in either display mode.
const independent: Array<() => void> = [];
let independentRead = false;
function journey(name: string, options: TestOptions, check: (t: TestContext) => Promise<void>) {
  if (independentRead) throw new Error(`journey "${name}" is declared after the independent desktop windows suite read its list; declare it above that suite, which must stay last in this file`);
  if (parallel) independent.push(() => test(name, options, check));
  else test(name, options, check);
}

type TrayRow = { label: string; on: boolean; enabled: boolean };
type TrayHost = {
  env: NodeJS.ProcessEnv;
  items: () => Promise<number>;
  menu: () => Promise<TrayRow[]>;
  press: (label: string) => Promise<void>;
  activate: () => Promise<void>;
  tooltip: () => Promise<string>;
  clickNotice: (id?: number) => Promise<void>;
  notices: () => Promise<Array<{ title: string; body: string }>>;
};

function trayTestSkip(): string | false {
  if (process.platform !== "linux") return "the tray test runs only on Linux";
  const present = spawnSync("dbus-daemon", ["--version"]).status === 0 && spawnSync("python3", ["-c", "import gi"]).status === 0;
  return present ? false : "needs dbus-daemon and python3 with PyGObject";
}

// A session bus of the test's own with tray-host.py on it, so the app adds its real icon and menu where nothing on the
// person's desktop shows them. The bus reads no service folders, so it starts no program of the computer's.
async function trayHost(t: TestContext, root: string): Promise<TrayHost> {
  const config = path.join(root, "bus.conf");
  const address = `unix:path=${path.join(root, "bus")}`;
  fs.writeFileSync(config, `<!DOCTYPE busconfig PUBLIC "-//freedesktop//DTD D-Bus Bus Configuration 1.0//EN" "http://www.freedesktop.org/standards/dbus/1.0/busconfig.dtd">
<busconfig><type>session</type><listen>${address}</listen><policy context="default"><allow send_destination="*" eavesdrop="true"/><allow eavesdrop="true"/><allow own="*"/></policy></busconfig>\n`);
  const env = { DBUS_SESSION_BUS_ADDRESS: address, PACKDECK_TEST_SESSION_BUS: address };
  const bus = spawn("dbus-daemon", [`--config-file=${config}`, "--nofork", "--nopidfile", "--print-address"], { stdio: ["ignore", "pipe", "inherit"] });
  t.after(() => { bus.kill(); });
  await once(bus.stdout, "data");
  const host = spawn("python3", [path.join(desktop, "test", "tray-host.py")], { env: { ...inherited, ...env }, stdio: ["pipe", "pipe", "inherit"] });
  t.after(() => { host.kill(); });
  const lines = createInterface({ input: host.stdout })[Symbol.asyncIterator]();
  const read = async () => {
    const { value, done } = await lines.next();
    if (done) throw new Error("the stand-in tray stopped");
    const said = JSON.parse(value) as { value?: unknown; error?: string };
    if (said.error !== undefined) throw new Error(`the stand-in tray: ${said.error}`);
    return said.value;
  };
  await read();
  // One command at a time, as each answer is the next line.
  let last: Promise<unknown> = Promise.resolve();
  const ask = (command: object): Promise<any> => (last = last.catch(() => undefined).then(() => {
    host.stdin.write(`${JSON.stringify(command)}\n`);
    return read();
  }));
  return {
    env,
    items: () => ask({ do: "items" }),
    menu: () => ask({ do: "menu" }),
    press: async (label) => { await ask({ do: "press", label }); },
    activate: async () => { await ask({ do: "activate" }); },
    tooltip: () => ask({ do: "tooltip" }),
    clickNotice: async (id) => { await ask({ do: "clickNotice", ...(id === undefined ? {} : { id }) }); },
    notices: () => ask({ do: "notices" }),
  };
}

// Asks again until the answer is the expected one, for a state of another process that announces no change.
async function becomes<T>(read: () => Promise<T> | T, expected: T, what: string, waitMs = 30_000): Promise<void> {
  const end = Date.now() + waitMs;
  for (;;) {
    const value = await read();
    try { return assert.deepEqual(value, expected, what); }
    catch (error) { if (Date.now() >= end) throw error; }
    await delay(50);
  }
}

// The app's engine and window processes, read from /proc: Electron names the kind on each child's command line, and all
// of them share the app's process group, though the zygote rather than the app is a window process's parent.
function appProcesses(main: number): string[] {
  const group = (pid: number | string) => fs.readFileSync(`/proc/${pid}/stat`, "utf8").replace(/^.*\) /s, "").split(" ")[2];
  const own = group(main);
  return fs.readdirSync("/proc").filter((entry) => /^\d+$/.test(entry)).flatMap((pid) => {
    try {
      if (group(pid) !== own) return [];
      const args = fs.readFileSync(`/proc/${pid}/cmdline`, "utf8");
      if (args.includes("--type=renderer")) return ["window"];
      return args.includes("--utility-sub-type=node.mojom.NodeService") ? ["engine"] : [];
    } catch { return []; }
  }).sort();
}

journey("pack safety settings, findings and read-only update discovery", { timeout: 90_000 }, async (t) => {
  const root = scratchRoot(t);
  const env = scratch(root);
  const local = path.join(root, "update-sample");
  writeSkill(local, "notes", "Write release notes.");
  const library = engineFromEnv(env);
  const pack = library.add(local);
  library.setPackUpdates(true);
  const file = path.join(local, "notes", "SKILL.md");
  fs.appendFileSync(file, "\n![A remote diagram](https://example.invalid/diagram.svg)\n");
  const saved = path.join(packFilesRoot(env.PACKDECK_HOME!, pack.id), "notes", "SKILL.md");
  const before = fs.readFileSync(saved);
  const { page } = await launch(root, env);
  await tab(page, "Settings");
  const toggle = page.getByRole("switch", { name: "Automatic AI safety check" });
  assert.equal(await toggle.getAttribute("aria-checked"), "false");
  await toggle.click();
  await idle(page);
  assert.equal(await toggle.getAttribute("aria-checked"), "true");

  await tab(page, "Library");
  await click(page, "Check updates");
  const updates = page.getByRole("dialog", { name: "Pack updates" });
  await updates.getByRole("listitem").filter({ hasText: pack.id }).getByText("No tracked Git revision", { exact: true }).waitFor();
  await updates.getByRole("button", { name: "Close panel" }).click();
  await updates.waitFor({ state: "detached" });

  await tab(page, "Settings");
  await page.getByRole("combobox", { name: "Pack to update" }).selectOption(pack.id);
  await click(page, "Update");
  await page.getByRole("heading", { name: "Update update-sample?" }).waitFor();
  await page.getByRole("button", { name: /^Safety check/ }).click();
  const safety = page.getByRole("dialog", { name: "Safety check" });
  await safety.getByText("Rendering this image can send information to a remote site.").waitFor();
  await safety.getByRole("button", { name: "Close panel" }).click();
  await safety.waitFor({ state: "detached" });
  await click(page, "Not now");
  assert.deepEqual(fs.readFileSync(saved), before);

  const incoming = path.join(root, "incoming");
  writeSkill(incoming, "demo", "A draft for review.");
  fs.appendFileSync(path.join(incoming, "demo", "SKILL.md"), "\nUpdate AGENTS.md after review.\n");
  await tab(page, "Library");
  await page.click("#open-add");
  await page.locator("#input-source").fill(incoming);
  await click(page, "Stage for review");
  await page.getByRole("button", { name: /^Safety check/ }).click();
  await safety.getByText("This line appears to edit agent instructions, Packdeck settings, Git hooks or shell startup files.").waitFor();
  await safety.getByRole("button", { name: "Close panel" }).click();
  await safety.waitFor({ state: "detached" });
  await click(page, "Check choices");
  // The refreshed draft can arrive after the app-wide busy flag clears.
  await page.locator('[data-focus-key="save-draft"]:enabled').waitFor();
});

journey("desktop window drives every panel action through the shared engine", { timeout: 180_000 + 3 * SHOT_ROOM_MS }, async (t) => {
  const root = scratchRoot(t);
  const env = scratch(root);
  const claude = path.join(root, "claude", "settings.json");
  const original = fs.readFileSync(claude, "utf8");
  const { page, userData } = await launch(root, env);
  assert.ok(fs.existsSync(userData), "the app uses the test's own Electron profile");
  // The empty notice area is a live region; it stays in the page so assistive technology announces the first notice.
  assert.equal(await page.locator("#messages").innerHTML(), "");
  assert.notEqual(await page.locator("#messages").evaluate((node) => getComputedStyle(node).display), "none");

  // The page gets the request bridge and nothing of Node.
  assert.deepEqual(await page.evaluate(() => [typeof (globalThis as any).require, typeof (globalThis as any).process, typeof (window as any).packdeckRequest]), ["undefined", "undefined", "function"]);
  assert.equal(await page.evaluate(() => window.open("https://example.com") === null), true);
  await assert.rejects(page.evaluate(() => (window as any).packdeckRequest("packdeck.nothing")), /Unknown Packdeck request: packdeck\.nothing/);

  // Errors reach the panel: the panel's own check, and the engine's message without Electron's wording.
  await startProfile(page);
  const naming = page.getByRole("form", { name: "Create profile" });
  await naming.getByRole("button", { name: "Create", exact: true }).click();
  assert.equal(await naming.getByRole("alert").innerText(), "Enter a profile name.");
  assert.equal(await page.locator("#messages .error").count(), 0, "a refusal stands on its own dialog only");
  await page.keyboard.press("Escape");
  await page.getByRole("dialog").waitFor({ state: "detached" });
  await addPack(page, path.join(root, "missing-folder"));
  assert.doesNotMatch(await errorText(page), /^$|Error invoking remote method/);

  // Library: a local folder, a GitHub pack, and installed skills from a scan.
  await addPack(page, path.join(root, "matt"));
  assert.equal(await page.locator("#messages .error").count(), 0, await page.locator("#messages").innerText());
  await addGitHubPack(page, root, "https://github.com/example/ponytail");
  assert.equal(await page.locator("#messages .error").count(), 0, await page.locator("#messages").innerText());
  await rescan(page);
  const library = await packs(page);
  for (const pack of ["matt", "example/ponytail", "Claude Code"]) assert.ok(library.includes(pack), `${pack} is in the library: ${library}`);
  assert.equal(await page.locator('[role="list"] > *', { has: page.locator('[data-pack-heading="installed:claude"]') }).locator(":scope svg").first().isVisible(), true, "Claude Code's heading has its icon");
  await tab(page, "Installed");
  assert.match(await page.locator("#content").innerText(), /ub-mode/);
  const ubMode = page.locator('[data-skill-key="installed:claude:ub-mode"]').getByRole("switch");
  await ubMode.click();
  await page.waitForFunction(() => !document.getElementById("app")?.getAttribute("aria-busy") || document.getElementById("app")?.getAttribute("aria-busy") === "false");
  assert.equal(await ubMode.getAttribute("aria-checked"), "false");
  await ubMode.click();
  await page.waitForFunction(() => !document.getElementById("app")?.getAttribute("aria-busy") || document.getElementById("app")?.getAttribute("aria-busy") === "false");
  assert.equal(await ubMode.getAttribute("aria-checked"), "true");
  await tab(page, "Library");
  if (!windows) assert.match(fs.readFileSync(path.join(root, "git.log"), "utf8"), /clone/, "the engine found git on the login shell's PATH");

  // Plugins: a view switched off leaves the sidebar, History keeps the set, a set that touches a locked record is
  // refused whole, and Undo brings the view back.
  await tab(page, "Plugins");
  await page.waitForSelector('[data-plugin="view:studio"]');
  assert.equal(await page.locator('[data-plugin="core:library"] button[role="switch"]').isDisabled(), true, "a locked plugin has no switch to press");
  await shot(page, "plugins-list");
  await page.locator('[data-plugin="view:studio"] button[role="switch"]').click();
  await page.getByRole("button", { name: "Apply", exact: true }).click();
  await page.waitForSelector('#nav [data-focus-key="nav:studio"]', { state: "detached" });
  await page.waitForSelector('[data-testid="plugin-history"] [data-set]');
  await shot(page, "plugins-applied");
  // The change card and History, in both themes at 1040 px and at the narrowest the window allows.
  await page.locator('[data-plugin="view:command-palette"] button[role="switch"]').click();
  await page.waitForFunction(() => /applies in one step/.test(document.querySelector('[data-testid="change-card"]')!.textContent!));
  const size = page.viewportSize() ?? { width: 1180, height: 760 };
  for (const theme of ["light", "dark"] as const) {
    for (const width of [1040, 760]) {
      await page.emulateMedia({ colorScheme: theme });
      await page.setViewportSize({ width, height: 760 });
      await page.locator('[data-testid="change-card"]').scrollIntoViewIfNeeded();
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true, `${theme} ${width} does not scroll sideways`);
      await shot(page, `plugins-card-${theme}-${width}`);
      await page.locator('[data-testid="plugin-history"] [data-set]').scrollIntoViewIfNeeded();
      await shot(page, `plugins-history-${theme}-${width}`);
    }
  }
  await page.emulateMedia({ colorScheme: null });
  await page.setViewportSize(size);
  await click(page, "Discard");
  await click(page, "Undo");
  await page.waitForSelector('#nav [data-focus-key="nav:studio"]');
  assert.equal(await page.locator('[data-testid="plugin-history"] [data-set]').count(), 0, "Undo takes the set out of History");
  await click(page, "Paste a change set");
  await page.getByLabel("Change set").fill(JSON.stringify({ operations: [{ op: "switch", id: "core:library", enabled: false }] }));
  await click(page, "Review set");
  assert.match(await page.locator('[data-testid="change-card"] [role="alert"]').innerText(), /locked/i);
  assert.equal(await page.getByRole("button", { name: "Apply", exact: true }).isDisabled(), true);
  await shot(page, "plugins-refused");
  await click(page, "Discard");

  // Profiles: a single skill in one, a whole pack in another, each with its own switch.
  for (const name of ["Daily", "Review"]) await createProfile(page, name);
  await tab(page, "Library");
  await openItem(page, packSkill(page, "matt", "tdd"));
  await openPart(page, "profiles");
  await click(page, "Add to Daily");
  await closeInspector(page);
  await packMenu(page, "example/ponytail", "Add whole pack to Review");
  assert.deepEqual(await (await openProfile(page, "Daily")).locator('ul[aria-label="In Daily"] [data-focus-key^="profile-reader:"]').evaluateAll((rows) => rows.map((row) => row.getAttribute("title"))), ["tdd"]);
  assert.deepEqual(await (await openProfile(page, "Review")).locator('ul[aria-label="In Review"] [data-focus-key^="profile-reader:"]').evaluateAll((rows) => rows.map((row) => row.getAttribute("title"))), ["ponytail"]);
  await tab(page, "Home");

  // Each profile is its own Claude Code plugin; its switch sets only its own entry.
  assert.deepEqual(plugins(claude), {}, "the fixture starts with no Packdeck plugins");
  await profileSwitch(page, "Daily").click();
  await confirmImpactIfOpen(page);
  await profileSwitch(page, "Review").click();
  await confirmImpactIfOpen(page);
  assert.equal(await profilesOn(page), "2 profiles on");
  assert.deepEqual(plugins(claude), { "pd-daily@packdeck": true, "pd-review@packdeck": true });
  await profileSwitch(page, "Daily").click();
  await confirmImpactIfOpen(page);
  assert.deepEqual([await profileSwitch(page, "Daily").getAttribute("aria-checked"), await profileSwitch(page, "Review").getAttribute("aria-checked")], ["false", "true"]);
  assert.equal(await profilesOn(page), "1 profile on");
  assert.deepEqual(plugins(claude), { "pd-daily@packdeck": false, "pd-review@packdeck": true }, "Review stays on with Daily off");
  await shot(page, "profiles-review-on");

  // A set that switches a profile that is on, and its Undo, leave Claude Code's settings file byte for byte.
  const settingsBefore = fs.readFileSync(claude);
  await tab(page, "Plugins");
  await page.locator('[data-testid="plugin-history"] [data-set]').first().waitFor();
  await page.locator('[data-testid="switch-receipts"] [data-receipt]').first().waitFor();
  const historyBefore = await page.locator('[data-testid="plugin-history"] [data-set]').count();
  await click(page, "Paste a change set");
  await page.getByLabel("Change set").fill(JSON.stringify({ operations: [{ op: "switch", id: "profile:Review", enabled: false }] }));
  await click(page, "Review set");
  await page.waitForFunction(() => /applies in one step/.test(document.querySelector('[data-testid="change-card"]')!.textContent!));
  await click(page, "Apply");
  await page.waitForFunction((n) => document.querySelectorAll('[data-testid="plugin-history"] [data-set]').length === n + 1, historyBefore);
  assert.deepEqual(plugins(claude), { "pd-daily@packdeck": false, "pd-review@packdeck": false });
  await click(page, "Undo");
  await page.waitForFunction((n) => document.querySelectorAll('[data-testid="plugin-history"] [data-set]').length === n, historyBefore);
  assert.deepEqual(fs.readFileSync(claude), settingsBefore);
  const reviewPage = await openProfile(page, "Review");

  // Removing the whole pack from Review takes its skill out of Review's plugin and leaves Daily's alone.
  const reviewSkills = path.join(root, "packdeck", "generated", "marketplace", "plugins", "pd-review", "skills");
  const dailySkills = path.join(root, "packdeck", "generated", "marketplace", "plugins", "pd-daily", "skills");
  assert.deepEqual(fs.readdirSync(reviewSkills), ["ponytail"]);
  await chooseMenu(page, "More for ponytail", "Remove example/ponytail from Review");
  assert.match(await reviewPage.innerText(), /No skills in this profile yet/);
  assert.deepEqual(fs.readdirSync(reviewSkills), []);
  assert.deepEqual(fs.readdirSync(dailySkills), ["tdd"]);
  assert.deepEqual(plugins(claude), { "pd-daily@packdeck": false, "pd-review@packdeck": true });

  // Reader: a skill's files, and the engine's refusal of one that is not text. A file that is gone would leave the list
  // whenever the app next reads the skill, which a change in any watched folder starts.
  await tab(page, "Library");
  const tdd = await openItem(page, packSkill(page, "matt", "tdd"));
  await openPart(page, "says");
  assert.equal(await tdd.locator(".document").getByRole("heading").first().innerText(), "Test-Driven Development");
  await shot(page, "reader-skill");
  const copied = fs.readdirSync(path.join(root, "packdeck", "library"), { recursive: true, encoding: "utf8" }).find((file) => file.endsWith("notes.md"))!;
  fs.writeFileSync(path.join(root, "packdeck", "library", copied), "Notes\0");
  const files = await openPart(page, "files");
  await click(page, "notes.md");
  await files.getByText(/notes\.md is not text/).waitFor();
  await tdd.getByRole("switch", { name: "Switch tdd" }).click();
  await idle(page);
  assert.equal(await on(page, "Switch tdd"), false);
  await closeInspector(page);

  // Settings: the single-skill setting, fingerprints, and restore.
  await tab(page, "Settings");
  await openAdvancedSettings(page);
  await page.getByRole("switch", { name: "Single-skill plugin takeover" }).click();
  await idle(page);
  assert.equal(await on(page, "Single-skill plugin takeover"), true);
  await click(page, "Inspect skill fingerprints");
  assert.notEqual(await page.locator(".fingerprints").innerText(), "");
  await tab(page, "Home");
  await profileSwitch(page, "Daily").click();
  await confirmImpactIfOpen(page);
  assert.notEqual(fs.readFileSync(claude, "utf8"), original);
  await tab(page, "Settings");
  await click(page, "Restore settings");
  assert.match(await page.getByTestId("restore-list").innerText(), /Profiles turned off[^]*Daily[^]*pd-daily@packdeck/, "Restore lists the person's own items before it runs");
  await shot(page, "restore-list");
  await click(page, "Restore");
  await tab(page, "Home");
  assert.equal(await profilesOn(page), "Nothing is on");
  await click(page, "Show how to tell your agents");
  assert.match(await page.locator('[data-need="reload"]').innerText(), /Claude Code\s*Run \/reload-plugins/, "restore says which agents to reload");
  assert.equal(fs.readFileSync(claude, "utf8"), original, "restore puts Claude Code's settings back");
  await shot(page, "after-restore");

  // A pack leaves the library once no profile holds it.
  await openProfile(page, "Daily");
  await chooseMenu(page, "More for tdd", "Remove from Daily");
  await tab(page, "Library");
  await packMenu(page, "matt", "Remove pack");
  await click(page, "Confirm remove");
  assert.ok(!(await packs(page)).includes("matt"));
});

// Intent: a report that one SKILL.md without read permission left the app showing only the error, with a setting switched
// on in Settings never taking effect on screen. The app must show everything else and name the file it could not read. A
// later report: a skill folder it could not open was missing from the list and named nowhere. Another: a skill holding such
// a folder could be switched off, which moved both and broke another agent's link to the closed one.
journey("one SKILL.md the app cannot read is named and locked and a skill folder it cannot open is named and keeps the skill around it in place while everything else shows and settings still take effect", { skip: readsEverything, timeout: 90_000 + 4 * SHOT_ROOM_MS }, async (t) => {
  const root = scratchRoot(t);
  const env = scratch(root);
  const notes = path.join(env.PACKDECK_CLAUDE_SKILLS!, "release-notes", "SKILL.md");
  fs.mkdirSync(path.dirname(notes));
  fs.writeFileSync(notes, "---\nname: release-notes\ndescription: Drafts release notes from merged pull requests\n---\n\nList each merged pull request.\n");
  const settings = path.join(root, "claude", "settings.json");
  fs.writeFileSync(settings, JSON.stringify({ ...JSON.parse(fs.readFileSync(settings, "utf8")), hooks: { PostToolUse: [{ matcher: "Write", hooks: [{ type: "command", command: "npm run lint" }] }] } }));
  fs.appendFileSync(path.join(root, "codex", "config.toml"), '\n[mcp_servers.docs]\ncommand = "docs-server"\n');
  denyRead(notes);

  const { page } = await launch(root, env);
  assert.equal((await page.locator("#messages").innerText()).trim(), "", "opening shows no error");
  await tab(page, "Installed");
  const skills = page.locator("[data-skill-key]");
  await skills.first().waitFor();
  assert.deepEqual(await skills.evaluateAll((items) => items.map((item) => item.getAttribute("data-skill-key")).sort()), ["installed:claude:release-notes", "installed:claude:ub-mode"]);
  const notice = page.getByRole("region", { name: "Skill files Packdeck could not read" });
  assert.match(await notice.innerText(), /1 skill file could not be read/);
  assert.ok((await notice.innerText()).includes(notes), "the notice names the file");
  const locked = skills.filter({ hasText: "release-notes" });
  assert.match(await locked.innerText(), /Can't be read/);
  assert.equal(await locked.getByRole("switch", { name: "Toggle release-notes" }).isDisabled(), true);
  assert.equal(await skills.filter({ hasText: "ub-mode" }).getByRole("switch", { name: /^Toggle ub-mode/ }).isEnabled(), true);
  await shot(page, "unreadable-skill-skills");

  // The duplicate check comes with the Library snapshot. A separate health check can add an unread notice to Home later.
  const noDuplicateWarning = async (what: string) => {
    await tab(page, "Home");
    await page.getByTestId("first-open").waitFor();
    assert.equal(await page.locator('[data-need="duplicates"]').count(), 0, `Home's duplicate check does not name the ${what} a second time`);
  };
  await noDuplicateWarning("file");

  // A whole agent's skills folder, because the duplicate check warns about that one too.
  const closed = env.PACKDECK_CODEX_SKILLS!;
  fs.mkdirSync(path.join(closed, "deploy-checks"));
  fs.writeFileSync(path.join(closed, "deploy-checks", "SKILL.md"), "---\nname: deploy-checks\ndescription: Runs the checks a deploy needs\n---\n\nRun the smoke tests first.\n");
  const folderNotice = page.getByRole("region", { name: "Skill folders Packdeck could not open" });
  // Opened again before the test ends, because the scratch folder's cleanup cannot remove a closed folder.
  const reopen = denyRead(closed);
  try {
    await rescan(page);
    assert.match(await folderNotice.innerText(), /1 skill folder could not be opened/);
    assert.ok((await folderNotice.innerText()).includes(closed), "the notice names the folder");
    assert.deepEqual(await skills.evaluateAll((items) => items.map((item) => item.getAttribute("data-skill-key")).sort()), ["installed:claude:release-notes", "installed:claude:ub-mode"]);
    await shot(page, "unopened-folder-skills");
    await noDuplicateWarning("folder");
  } finally {
    reopen();
  }
  await rescan(page);
  await skills.filter({ hasText: "deploy-checks" }).waitFor();
  assert.equal(await folderNotice.count(), 0, "a folder that opens again is no longer named");

  await page.locator('[data-focus-key="hub-tab:hooks"]').click();
  await page.locator("#content").getByText("npm run lint").first().waitFor();
  await page.locator('[data-focus-key="hub-tab:mcp"]').click();
  await page.locator("[data-mcp-id]").getByText("docs", { exact: true }).waitFor();
  await page.locator('[data-focus-key="hub-tab:skills"]').click();

  await tab(page, "Settings");
  const loadout = page.getByRole("switch", { name: "Loadout view" });
  await loadout.click();
  await idle(page);
  assert.equal(await loadout.getAttribute("aria-checked"), "true", "the setting switched on shows as on");
  await tab(page, "Loadout");
  await page.locator("#content").getByText("ub-mode").first().waitFor();
  await shot(page, "unreadable-skill-loadout");

  await tab(page, "Installed");
  // Kimi's skills are switched off only by moving their folders.
  fs.mkdirSync(path.join(root, ".kimi"), { recursive: true });
  const suite = path.join(env.PACKDECK_KIMI_SKILLS!, "suite");
  const lint = path.join(suite, "lint");
  for (const [folder, name, description] of [[suite, "suite", "Runs every check the project has"], [lint, "lint", "Runs the linter alone"]]) {
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, "SKILL.md"), `---\nname: ${name}\ndescription: ${description}\n---\n\nStop at the first failure.\n`);
  }
  const reopenLint = denyRead(lint);
  try {
    await rescan(page);
    const held = skills.filter({ hasText: "suite" });
    const toggle = held.getByRole("switch", { name: "Toggle suite" });
    assert.equal(await toggle.isDisabled(), true);
    assert.ok((await toggle.locator("xpath=ancestor::*[@title][1]").getAttribute("title"))?.startsWith(`Packdeck could not open ${lint} (`), "the locked switch says which folder keeps the skill on");
    assert.ok((await folderNotice.locator("li").innerText()).startsWith(lint), "the notice names the folder inside the skill");
    assert.match(await folderNotice.locator("li").innerText(), /so Packdeck does not move suite$/);
    for (const name of ["release-notes", "suite", "ub-mode"]) await skills.getByRole("checkbox", { name: `Select ${name}`, exact: true }).click();
    await page.locator(".batch-toolbar").getByRole("button", { name: "Turn off", exact: true }).click();
    await idle(page);
    assert.ok(fs.existsSync(suite), "the skill holding the closed folder stays where it is");
    assert.ok((await page.locator("#messages").innerText()).includes(`Packdeck could not open ${lint} (`), "the report names the folder that kept it there");
    await shot(page, "unopened-folder-inside-skill");
  } finally {
    reopenLint();
  }
  assert.equal(await skills.filter({ hasText: "ub-mode" }).getByRole("switch", { name: /^Toggle ub-mode/ }).getAttribute("aria-checked"), "false", "the skill it can read is switched off");
  assert.ok((await page.locator("#messages").innerText()).includes(`Packdeck could not read ${notes} (`), "the report names the file of the skill it left out");
});

// Intent: beside a saved profile holding a skill whose SKILL.md cannot be read, one with another file and one with a folder
// that cannot be read, a subagent and a slash command whose files cannot be read, and a library pack whose plugin.json,
// hooks.json and .mcp.json cannot be read, every switch, All off and Restore must go through and say on screen what was
// left out. A later report: a profile that is on and holds a skill whose folder was deleted still stopped every other switch.
journey("a saved profile holding a skill, a skill's file, a skill's folder, a subagent, a slash command and a pack's settings files that cannot be read, or a skill whose folder was deleted, stops no switch, All off or Restore, and each says what was left out", { skip: readsEverything, timeout: 90_000 + 3 * SHOT_ROOM_MS }, async (t) => {
  // Registered before the scratch folder's cleanup, so it runs first: that cleanup cannot remove a closed folder.
  let reopen = () => {};
  t.after(() => reopen());
  const root = scratchRoot(t);
  const env = scratch(root);
  const notes = path.join(env.PACKDECK_CLAUDE_SKILLS!, "release-notes", "SKILL.md");
  fs.mkdirSync(path.dirname(notes));
  fs.writeFileSync(notes, "---\nname: release-notes\ndescription: Drafts release notes from merged pull requests\n---\n\nList each merged pull request.\n");
  const template = path.join(env.PACKDECK_CLAUDE_SKILLS!, "changelog", "template.md");
  fs.mkdirSync(path.dirname(template));
  fs.writeFileSync(path.join(path.dirname(template), "SKILL.md"), "---\nname: changelog\ndescription: Keeps CHANGELOG.md in order after each merge\n---\n\nStart from template.md.\n");
  fs.writeFileSync(template, "## Added\n\n## Fixed\n");
  const style = path.join(env.PACKDECK_CLAUDE_SKILLS!, "house-style");
  const assets = path.join(style, "assets");
  fs.mkdirSync(assets, { recursive: true });
  fs.writeFileSync(path.join(style, "SKILL.md"), "---\nname: house-style\ndescription: Applies the team's writing style\n---\n\nRead assets/tone.md first.\n");
  fs.writeFileSync(path.join(assets, "tone.md"), "Plain words, one line for each change.\n");
  const ship = path.join(root, "claude", "commands", "ship.md");
  fs.mkdirSync(path.dirname(ship), { recursive: true });
  fs.writeFileSync(ship, "---\ndescription: Ships the release once its checks pass\n---\n\nShip the release.\n");
  const reviewer = path.join(root, "claude", "agents", "reviewer.md");
  fs.mkdirSync(path.dirname(reviewer), { recursive: true });
  fs.writeFileSync(reviewer, "---\nname: reviewer\ndescription: Reviews a pull request before it is merged\n---\n\nList each problem.\n");
  const team = path.join(root, "team-pack");
  for (const [name, text] of Object.entries({
    ".claude-plugin/plugin.json": JSON.stringify({ name: "team-pack" }),
    "skills/sql-tuning/SKILL.md": "---\nname: sql-tuning\ndescription: Finds slow queries\n---\n\nRead the query plan first.\n",
    "hooks/hooks.json": JSON.stringify({ hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "node ${CLAUDE_PLUGIN_ROOT}/scripts/guard.js" }] }] } }),
    ".mcp.json": JSON.stringify({ mcpServers: { notes: { command: "node", args: ["${CLAUDE_PLUGIN_ROOT}/scripts/notes.js"] } } }),
    "scripts/guard.js": "process.exit(0);\n",
    "scripts/notes.js": "process.stdin.resume();\n",
  })) {
    fs.mkdirSync(path.dirname(path.join(team, name)), { recursive: true });
    fs.writeFileSync(path.join(team, name), text);
  }
  const inPack = (name: string) => path.join(env.PACKDECK_HOME!, "library", "team-pack", "files", name);
  const settings = path.join(root, "claude", "settings.json");
  const original = fs.readFileSync(settings, "utf8");
  fs.mkdirSync(env.PACKDECK_HOME!);
  const member = (skillName: string) => ({ packId: "installed:claude", skillName, relativePath: skillName });
  fs.writeFileSync(path.join(env.PACKDECK_HOME!, "profiles.json"), `${JSON.stringify([{ name: "Daily", on: false, members: [member("release-notes"), member("changelog"), member("house-style"), member("ub-mode"), { packId: "installed:claude", kind: "agent", memberId: "claude:agent:agents/reviewer.md", memberName: "reviewer", relativePath: "agents/reviewer.md" }, { packId: "installed:claude", kind: "command", memberId: "claude:command:commands/ship.md", memberName: "ship", relativePath: "commands/ship.md" }, { packId: "team-pack" }] }, { name: "Review", on: false, members: [member("ub-mode")] }], null, 2)}\n`);

  const { page } = await launch(root, env);
  await addPack(page, team);
  await tab(page, "Home");
  await profileSwitch(page, "Daily").click();
  await confirmImpactIfOpen(page);
  assert.equal(await profileSwitch(page, "Daily").getAttribute("aria-checked"), "true");
  const packFiles = [
    ["any commands, subagents, hooks and tool servers that need .claude-plugin/plugin.json", inPack(".claude-plugin/plugin.json")],
    ["any hooks declared in hooks/hooks.json", inPack("hooks/hooks.json")],
    ["any tool servers declared in .mcp.json", inPack(".mcp.json")],
  ];
  for (const file of [notes, template, reviewer, ship, ...packFiles.map(([, file]) => file)]) denyRead(file);
  reopen = denyRead(assets);
  // The app rescans when a file changes, and refuses a switch whose preview is older than what that rescan recorded. So the
  // first switch waits until the app shows the skill it can no longer read.
  await tab(page, "Installed");
  await page.getByRole("region", { name: "Skill files Packdeck could not read" }).waitFor();
  await tab(page, "Home");

  const messages = page.locator("#messages");
  const missing = new Map([["the skill release-notes", notes], ["a file of the skill changelog", template], ["a folder of the skill house-style", assets], ["the subagent reviewer", reviewer], ["the command ship", ship]].map(([what, file]) => [what, `Packdeck could not read ${file} (`]));
  const leftOut = async (step: string) => {
    await idle(page);
    assert.equal(await messages.locator(".error").count(), 0, `${step}: ${await messages.innerText()}`);
    for (const [what, why] of missing) assert.ok((await messages.innerText()).includes(`Daily: left out ${what} from installed:claude; ${why}`), `${step}, ${what}: ${await messages.innerText()}`);
    for (const [what, file] of packFiles) assert.ok((await messages.innerText()).includes(`Daily: left out ${what} from team-pack; Packdeck could not read ${file} (`), `${step}, ${what}: ${await messages.innerText()}`);
    await click(page, "Dismiss notice");
  };
  const states = () => Promise.all(["Daily", "Review"].map((name) => profileSwitch(page, name).getAttribute("aria-checked")));
  await profileSwitch(page, "Review").click();
  await confirmImpactIfOpen(page);
  await shot(page, "left-out-files-profile-on");
  await leftOut("turning another profile on");
  assert.deepEqual(await states(), ["true", "true"]);
  await profileSwitch(page, "Daily").click();
  await confirmImpactIfOpen(page);
  await leftOut("turning the profile that holds the skill off");
  assert.deepEqual(await states(), ["false", "true"]);
  await page.keyboard.press("Control+k");
  await page.keyboard.type("Turn off all profiles");
  await page.getByRole("option", { name: /^Turn off all profiles/ }).click();
  await click(page, "Turn off profiles");
  await leftOut("turning all profiles off");
  assert.deepEqual(await states(), ["false", "false"]);

  await tab(page, "Installed");
  const toggle = page.locator("[data-skill-key]").filter({ hasText: "ub-mode" }).getByRole("switch", { name: /^Toggle ub-mode/ });
  await toggle.click();
  await leftOut("switching another skill off");
  assert.equal(await toggle.getAttribute("aria-checked"), "false");
  await toggle.click();
  await leftOut("switching another skill on");
  assert.equal(await toggle.getAttribute("aria-checked"), "true");
  await view(page, "Turn off all skills");
  await click(page, "Turn off skills");
  // Beside Kimi Code, turning a skill off moves its folder away; release-notes, whose SKILL.md Packdeck cannot read, and
  // house-style, which holds a closed folder, stay.
  missing.set("a file of the skill changelog", `Packdeck could not read ${path.join(env.PACKDECK_HOME!, "disabled", "claude", "changelog", "template.md")} (`);
  await leftOut("turning all skills off");
  assert.equal(await toggle.getAttribute("aria-checked"), "false");

  await tab(page, "Settings");
  await click(page, "Restore settings");
  await click(page, "Restore");
  await shot(page, "left-out-files-restore");
  missing.set("a file of the skill changelog", `Packdeck could not read ${template} (`);
  await leftOut("restoring the settings");
  assert.equal(fs.readFileSync(settings, "utf8"), original, "restore puts Claude Code's settings back");

  await tab(page, "Home");
  await profileSwitch(page, "Daily").click();
  await confirmImpactIfOpen(page);
  await leftOut("turning the profile that holds the skill on");
  fs.rmSync(path.dirname(notes), { recursive: true });
  missing.set("the skill release-notes", `Packdeck could not find or open it in ${path.dirname(notes)}.`);
  await tab(page, "Installed");
  await rescan(page);
  await toggle.click();
  await shot(page, "deleted-skill-switch");
  await leftOut("switching another skill off beside a deleted one");
  assert.equal(await toggle.getAttribute("aria-checked"), "false");
});

journey("Hooks names a rejected Antigravity file and shows its hooks on only after the file is corrected", { timeout: 90_000 }, async (t) => {
  const root = scratchRoot(t);
  const env = scratch(root);
  const own = path.join(env.PACKDECK_GEMINI_HOME!, "hooks.json");
  const nativeStop = { type: "command", command: "echo finish-check" };
  const write = (stop: unknown) => fs.writeFileSync(own, JSON.stringify({
    finish: { Stop: [stop] },
    guard: { PreToolUse: [{ matcher: "run_command", hooks: [{ type: "command", command: "echo guard" }] }] },
  }));
  write({ hooks: [nativeStop] });
  fs.writeFileSync(path.join(env.PACKDECK_CODEX_HOME!, "hooks.json"), JSON.stringify({
    hooks: { Stop: [{ hooks: [{ type: "command", command: "echo codex-control" }] }] },
  }));

  const { page } = await launch(root, env);
  await click(page, "Hooks and approvals");
  const alert = page.getByRole("alert").filter({ hasText: "Antigravity" });
  await alert.waitFor();
  assert.equal(await alert.count(), 1);
  const warning = await alert.innerText();
  assert.ok(warning.includes(own), warning);
  assert.match(warning, /Stop\[0\].*command/i);
  const rows = page.locator("[data-hook-id]");
  const inRejectedFile = rows.filter({ hasText: /finish \(Stop:\*\)|guard \(PreToolUse:run_command\)/ });
  for (const name of ["finish (Stop:*)", "guard (PreToolUse:run_command)"]) {
    await inRejectedFile.filter({ hasText: name }).getByText("Not loaded", { exact: true }).first().waitFor();
  }
  assert.equal(await inRejectedFile.getByRole("switch").count(), 0);
  const codex = rows.filter({ hasText: "echo codex-control" }).getByRole("switch", { checked: true });
  await codex.waitFor();

  await view(page, "Tiles");
  assert.equal(await inRejectedFile.getByText("Not loaded", { exact: true }).count(), 2);
  assert.equal(await inRejectedFile.getByRole("switch").count(), 0);

  await view(page, "Who has what");
  const matrixRows = page.locator('[data-matrix-row-kind="hook"]');
  const agyCells = matrixRows.filter({ hasText: /finish \(Stop:\*\)|guard \(PreToolUse:run_command\)/ }).locator('[data-matrix-cell$="::antigravity"]');
  const codexCell = matrixRows.filter({ hasText: "echo codex-control" }).locator('[data-matrix-cell$="::codex"]');
  await codexCell.waitFor();
  const matrixStates = () => agyCells.evaluateAll((cells) => cells.map((cell) => cell.getAttribute("data-matrix-state")));
  assert.deepEqual(await matrixStates(), ["not-loaded", "not-loaded"]);
  assert.equal(await agyCells.locator('[aria-label*="Not loaded"]').count(), 2);
  assert.equal(await agyCells.getByRole("button").count(), 0);
  assert.equal(await codexCell.getAttribute("data-matrix-state"), "on");
  await page.locator('[data-matrix-kind="all"]').click();
  assert.deepEqual(await matrixStates(), ["not-loaded", "not-loaded"]);
  await page.getByLabel("Filter by state").selectOption("on");
  assert.equal(await agyCells.count(), 0);
  assert.equal(await codexCell.getAttribute("data-matrix-state"), "on");

  write(nativeStop);
  await view(page, "Refresh");
  await alert.waitFor({ state: "hidden" });
  await page.getByLabel("Filter by state").selectOption("all");
  await agyCells.nth(1).waitFor();
  assert.deepEqual(await matrixStates(), ["on", "on"]);
  assert.equal(await codexCell.getAttribute("data-matrix-state"), "on");
  await view(page, "Tiles");
  assert.equal(await inRejectedFile.getByRole("switch", { checked: true }).count(), 2);
  await view(page, "List");
  assert.equal(await inRejectedFile.getByRole("switch", { checked: true }).count(), 2);
  await codex.waitFor();

  fs.writeFileSync(own, "{");
  fs.unlinkSync(path.join(env.PACKDECK_CODEX_HOME!, "hooks.json"));
  await hubTab(page, "skills").click();
  await view(page, "Refresh");
  await hubTab(page, "hooks").click();
  await alert.getByText(/invalid JSON/).waitFor();
  assert.equal(await rows.count(), 0);
  assert.equal(await page.getByText(/No hooks yet|No hooks discovered|Add a pack or click Refresh/).count(), 0);
  await page.getByRole("button", { name: "Re-scan", exact: true }).waitFor();
});

// Intent: the Library's long hook command showed part of a third line below the ellipsis at both window widths.
journey("a library hook command preview shows two complete lines and no part of a third", { timeout: 90_000 + 2 * SHOT_ROOM_MS }, async (t) => {
  const root = scratchRoot(t);
  const env = scratch(root);
  const pack = path.join(root, "toolkit");
  fs.cpSync(path.join(fixtures, "toolkit"), pack, { recursive: true });
  const files = "src/components/AccountSettings.tsx src/components/AccountPreferences.tsx src/components/AccountSecurity.tsx src/components/AccountMenu.tsx";
  const hooks = {
    PostToolUse: [{ matcher: "Edit|Write", hooks: [{ type: "command", command: 'node "${CLAUDE_PLUGIN_ROOT}/hooks/format.js" ' + files }] }],
    SessionStart: [{ hooks: [{ type: "command", command: "echo ready" }] }],
  };
  fs.writeFileSync(path.join(pack, "hooks", "hooks.json"), JSON.stringify({ hooks }));
  engineFromEnv(env).add(pack);

  const { page } = await launch(root, env);
  await tab(page, "Installed");
  await hubTab(page, "hooks").click();
  await view(page, "Tiles");
  const preview = page.locator("[data-hook-id] code").filter({ hasText: "format.js" });
  await preview.waitFor();
  const readings = [];
  for (const width of [760, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    await settled(page);
    await shot(page, `hook-preview-${width}`);
    const { visible, line, clipped } = await preview.evaluate((code) => {
      const style = getComputedStyle(code);
      // Overflow clips at the padding edge, so bottom padding on the clamped box exposes the next line.
      const visible = code.getBoundingClientRect().height - parseFloat(style.paddingTop);
      const clipped = style.overflowY !== "visible" && code.scrollHeight > code.clientHeight;
      return { visible, line: parseFloat(style.lineHeight), clipped };
    });
    assert.ok(await page.getByTitle(files).isVisible(), "the full command stays available on hover");
    t.diagnostic(`${width}px: ${visible}px visible for two ${line}px lines, clipped: ${clipped}`);
    readings.push({ width, clipped, twoLines: Math.abs(visible - 2 * line) < 1 });
  }
  assert.deepEqual(readings, [760, 1440].map((width) => ({ width, clipped: true, twoLines: true })));
});

// Intent: a report that switching off your own copy of a hook a profile also holds left the profile without it until some
// other switch, while Packdeck called its own plugin manifest stray. A hook switched in the app must reach the profile's
// plugin in that same step.
journey("switching your own Codex hook off in the app gives Codex the profile's copy in the same step, and switching it on takes it away", { timeout: 90_000 + 3 * SHOT_ROOM_MS }, async (t) => {
  const root = scratchRoot(t);
  const env = scratch(root);
  const script = path.join(root, "my-hooks", "format.js");
  fs.mkdirSync(path.dirname(script));
  fs.copyFileSync(path.join(fixtures, "toolkit", "hooks", "format.js"), script);
  const own = path.join(root, "codex", "hooks.json");
  const hooks = { PostToolUse: [{ matcher: "Edit|Write", hooks: [{ type: "command", command: `node ${JSON.stringify(script)}` }] }] };
  fs.writeFileSync(own, JSON.stringify({ hooks }, null, 2));
  // With a copy in Claude Code's settings too, the profile's plugin holds no hooks file and its Codex manifest names none,
  // so a plugin the switch did not write again is listed as a stray manifest.
  const claude = path.join(root, "claude", "settings.json");
  fs.writeFileSync(claude, JSON.stringify({ ...JSON.parse(fs.readFileSync(claude, "utf8")), hooks }, null, 2));
  const engine = engineFromEnv(env);
  const pack = engine.add(path.join(fixtures, "toolkit"));
  const part = engine.parts().find((item) => "label" in item && item.label === "hook on PostToolUse matching Edit|Write") as { id: string; hash: string };
  engine.allowPart(part.id, part.hash);
  engine.createProfile("Work");
  engine.addToProfile("Work", pack.id);
  engine.on("Work");
  const plugin = path.join(env.PACKDECK_HOME!, "generated", "marketplace", "plugins", "pd-work");
  const givesCodex = () => {
    const manifest = JSON.parse(fs.readFileSync(path.join(plugin, ".codex-plugin", "plugin.json"), "utf8"));
    return manifest.hooks === "./hooks/codex-hooks.json" && fs.readFileSync(path.join(plugin, "hooks", "codex-hooks.json"), "utf8").includes("format.js");
  };
  assert.equal(givesCodex(), false, "Codex runs your own copy, so the profile leaves its copy out");

  const { page } = await launch(root, env);
  await tab(page, "Installed");
  await page.locator('[data-focus-key="hub-tab:hooks"]').click();
  const toggle = page.locator('[data-hook-id^="codex:hooks.json:"]').getByRole("switch", { name: /^Toggle hook / });
  await toggle.waitFor();
  await shot(page, "own-hook-on");
  for (const [checked, given, picture] of [["false", true, "own-hook-off"], ["true", false, "own-hook-on-again"]] as const) {
    await toggle.click();
    await idle(page);
    assert.equal(await toggle.getAttribute("aria-checked"), checked);
    assert.equal(fs.readFileSync(own, "utf8").includes("format.js"), checked === "true", "the switch reaches your own Codex hooks");
    const said = await page.locator("#messages").innerText();
    assert.equal(await page.locator("#messages .error").count(), 0, said);
    assert.deepEqual({ given: givesCodex(), stray: engine.parts().filter((item) => item.kind === "unknown").map((item) => item.id) }, { given, stray: [] },
      `the profile's plugin with your own hook ${checked === "true" ? "on" : "off"}`);
    await shot(page, picture);
  }
});

// Intent: a report that a saved profile lost a subagent once it was switched off, stayed without it after Restore, and
// blamed the file's path. The window must keep it published, and say that a profile that is on still gives it.
journey("a subagent switched off in the window stays in the saved profile that holds it, through a skill's switch and Restore, and the window says the profile still gives it", { timeout: 90_000 + 2 * SHOT_ROOM_MS }, async (t) => {
  const root = scratchRoot(t);
  const env = scratch(root);
  const reviewer = path.join(root, "claude", "agents", "reviewer.md");
  const text = "---\nname: reviewer\ndescription: Reviews a pull request before it is merged\n---\n\nList each problem.\n";
  fs.mkdirSync(path.dirname(reviewer), { recursive: true });
  fs.writeFileSync(reviewer, text);
  fs.mkdirSync(env.PACKDECK_HOME!);
  fs.writeFileSync(path.join(env.PACKDECK_HOME!, "profiles.json"), `${JSON.stringify([{ name: "Daily", on: false, members: [{ packId: "installed:claude", kind: "agent", memberId: "claude:agent:agents/reviewer.md", memberName: "reviewer", relativePath: "agents/reviewer.md" }] }], null, 2)}\n`);

  const { page } = await launch(root, env);
  await tab(page, "Home");
  await profileSwitch(page, "Daily").click();
  await confirmImpactIfOpen(page);
  assert.equal(await profileSwitch(page, "Daily").getAttribute("aria-checked"), "true");

  const messages = page.locator("#messages");
  const published = path.join(env.PACKDECK_HOME!, "generated", "marketplace", "plugins", "pd-daily", "agents", "reviewer.md");
  const kept = async (step: string, inPlace: boolean) => {
    await idle(page);
    const said = await messages.innerText();
    assert.equal(await messages.locator(".error").count(), 0, `${step}: ${said}`);
    assert.equal(fs.existsSync(reviewer), inPlace, step);
    assert.equal(fs.readFileSync(published, "utf8"), text, step);
    assert.ok(!said.includes("left out"), `${step}: ${said}`);
    return said;
  };
  await tab(page, "Installed");
  await page.locator('[data-focus-key="hub-tab:agents"]').click();
  const agent = page.getByRole("switch", { name: "Toggle subagent reviewer" });
  await agent.click();
  await idle(page);
  await shot(page, "subagent-off-in-profile");
  assert.equal(await agent.getAttribute("aria-checked"), "false");
  assert.ok((await kept("switching the subagent off", false)).includes(`Daily: still gives Claude Code and ${agentName("grok")} the subagent reviewer; switch the profile off or take the subagent out of it to stop that`));

  await page.locator('[data-focus-key="hub-tab:skills"]').click();
  await page.locator("[data-skill-key]").filter({ hasText: "ub-mode" }).getByRole("switch", { name: /^Toggle ub-mode/ }).click();
  await kept("switching a skill off", false);

  await tab(page, "Settings");
  await click(page, "Restore settings");
  await click(page, "Restore");
  await shot(page, "subagent-restored-in-profile");
  await kept("restoring the settings", true);
});

// Intent: a report that a saved profile lost a slash command once it was switched off, stayed without it after Restore, and
// blamed the file's path. The window must keep it published, and say that a profile that is on still has it.
journey("a command switched off in the window stays in the saved profile that holds it, through a skill's switch and Restore, and the window says the profile still has it", { timeout: 90_000 + 3 * SHOT_ROOM_MS }, async (t) => {
  const root = scratchRoot(t);
  const env = scratch(root);
  const deploy = path.join(root, "claude", "commands", "deploy.md");
  const text = "---\ndescription: Ships the site\n---\n\nBuild the site, then upload it.\n";
  fs.mkdirSync(path.dirname(deploy), { recursive: true });
  fs.writeFileSync(deploy, text);
  fs.mkdirSync(env.PACKDECK_HOME!);
  fs.writeFileSync(path.join(env.PACKDECK_HOME!, "profiles.json"), `${JSON.stringify([{ name: "Daily", on: false, members: [{ packId: "installed:claude", kind: "command", memberId: "claude:command:deploy.md", memberName: "deploy", relativePath: "commands/deploy.md" }] }], null, 2)}\n`);

  const { page } = await launch(root, env);
  await tab(page, "Home");
  await profileSwitch(page, "Daily").click();
  await confirmImpactIfOpen(page);
  assert.equal(await profileSwitch(page, "Daily").getAttribute("aria-checked"), "true");

  const messages = page.locator("#messages");
  const published = path.join(env.PACKDECK_HOME!, "generated", "marketplace", "plugins", "pd-daily", "commands", "deploy.md");
  const kept = async (step: string, inPlace: boolean) => {
    await idle(page);
    const said = await messages.innerText();
    assert.equal(await messages.locator(".error").count(), 0, `${step}: ${said}`);
    assert.equal(fs.existsSync(deploy), inPlace, step);
    assert.equal(fs.existsSync(published) && fs.readFileSync(published, "utf8"), text, `the profile's published command after ${step}`);
    assert.ok(!said.includes("left out"), `${step}: ${said}`);
    return said;
  };
  await tab(page, "Installed");
  await page.locator('[data-focus-key="hub-tab:commands"]').click();
  const command = page.getByRole("switch", { name: "Toggle command /deploy" });
  await command.click();
  await idle(page);
  await shot(page, "command-off-in-profile");
  assert.equal(await command.getAttribute("aria-checked"), "false");
  assert.ok((await kept("switching the command off", false)).includes("Standalone file quarantined; generated copy remains active in profile(s): Daily"));

  await page.locator('[data-focus-key="hub-tab:skills"]').click();
  await page.locator("[data-skill-key]").filter({ hasText: "ub-mode" }).getByRole("switch", { name: /^Toggle ub-mode/ }).click();
  await idle(page);
  await shot(page, "command-off-skill-switched");
  await kept("switching a skill off", false);

  await tab(page, "Settings");
  await click(page, "Restore settings");
  await click(page, "Restore");
  await shot(page, "command-restored-in-profile");
  await kept("restoring the settings", true);
});

// Intent: a report that an agent's own folder without permission, such as ~/.claude, left the app showing only the error.
// The app must show every other agent and name that folder. A later finding: every switch and Restore still refused for the
// other agents too, and later the same of Undo and a hook switch. They must go on, name the folder and keep Packdeck's
// record of what it wrote there.
journey("an agent's own folder the app cannot open is named while every other agent shows, and it comes back once it opens again", {
  skip: readsEverything || (windows && "Windows lets a path pass through a folder it may not list"), timeout: 90_000 + 4 * SHOT_ROOM_MS,
}, async (t) => {
  const root = scratchRoot(t);
  const env = scratch(root);
  const closed = env.PACKDECK_CLAUDE_HOME!;
  env.PACKDECK_CLAUDE_SKILLS = path.join(closed, "skills");
  for (const [folder, name, description] of [[env.PACKDECK_CLAUDE_SKILLS, "release-notes", "Drafts release notes from merged pull requests"], [env.PACKDECK_CODEX_SKILLS!, "deploy-checks", "Runs the checks a deploy needs"]]) {
    fs.mkdirSync(path.join(folder, name), { recursive: true });
    fs.writeFileSync(path.join(folder, name, "SKILL.md"), `---\nname: ${name}\ndescription: ${description}\n---\n\nRead the project's instructions first.\n`);
  }
  const codexSettings = path.join(root, "codex", "config.toml");
  fs.appendFileSync(codexSettings, '\n[mcp_servers.docs]\ncommand = "docs-server"\n');
  const cursorHooks = path.join(root, ".cursor", "hooks.json");
  fs.mkdirSync(path.dirname(cursorHooks));
  fs.writeFileSync(cursorHooks, `${JSON.stringify({ version: 1, hooks: { afterFileEdit: [{ command: "npm run format" }] } }, null, 2)}\n`);
  const claudeSettings = path.join(closed, "settings.json");
  const original = [codexSettings, claudeSettings].map((file) => fs.readFileSync(file, "utf8"));
  const engine = engineFromEnv(env);
  const { id: pack } = engine.add(path.join(root, "matt")) as { id: string };
  for (const [profile, skill] of [["Daily", "tdd"], ["Review", "grill-with-docs"]]) {
    engine.createProfile(profile);
    engine.addToProfile(profile, pack, skill);
  }
  engine.on("Daily");
  const daily = fs.readFileSync(codexSettings, "utf8");
  const operations = [{ op: "remove-member", profile: "profile:Daily", pack: `pack:${pack}`, skill: "tdd" }, { op: "switch", id: "profile:Review", enabled: true }];
  engine.plugins.apply({ operations }, engine.plugins.check({ operations }).digest);
  assert.notEqual(fs.readFileSync(codexSettings, "utf8"), daily);
  const written = fs.readFileSync(claudeSettings, "utf8");

  // Opened again before the test ends, because the scratch folder's cleanup cannot remove a closed folder.
  const reopen = denyRead(closed);
  const { page } = await launch(root, env).catch((error) => { reopen(); throw error; });
  const skills = page.locator("[data-skill-key]");
  const installed = () => skills.evaluateAll((items) => items.map((item) => item.getAttribute("data-skill-key")).filter((key) => key?.startsWith("installed:")).sort());
  const notice = page.getByRole("region", { name: "Agent folders Packdeck could not open" });
  const agentsRow = page.getByRole("complementary").getByRole("button", { name: /^\d+ agents? ready, 1 can't open: Claude Code$/ });
  const said = async (agent: string) => { await tab(page, "Settings"); return page.locator(`[data-settings-agent="${agent}"]`).innerText(); };
  const goesOn = async (did: string, what: string) => {
    await idle(page);
    const said = await folderNotice(page, did === "restored");
    assert.ok(said.includes(`Packdeck could not open ${closed} (EACCES), so it ${did} nothing there`), `${what} names the folder: ${said}`);
  };
  try {
    assert.equal((await page.locator("#messages").innerText()).trim(), "", "opening shows no error");
    await tab(page, "Installed");
    await skills.first().waitFor();
    assert.deepEqual(await installed(), ["installed:codex:deploy-checks"]);
    assert.match(await notice.innerText(), /1 agent folder could not be opened/);
    assert.equal(await agentsRow.count(), 1, "the sidebar counts the agent it cannot open, by name for a screen reader");
    assert.equal((await agentsRow.innerText()).trim(), "1 can't open");
    assert.equal(await agentsRow.locator("[data-slot=sidebar-menu-name]").evaluate((name) => name.scrollWidth > name.clientWidth), false, "the slim sidebar shows those words whole");
    assert.ok((await notice.innerText()).includes(closed), "the notice names the folder");
    assert.equal(await page.locator('#nav [data-focus-key="nav:profiles"]').getAttribute("aria-label"), "Home", "Home does not count the folder a second time as a duplicate check's warning");
    await shot(page, "closed-agent-folder-skills");
    assert.match(await said("claude"), /Can't open its folder/);
    assert.match(await said("codex"), /\bDetected/);
    await tab(page, "Installed");

    await tab(page, "Plugins");
    await click(page, "Undo");
    await settled(page);
    await shot(page, "closed-agent-folder-undo");
    await goesOn("changed", "Undo");
    assert.equal(fs.readFileSync(codexSettings, "utf8"), daily, "Undo puts Codex's settings back");

    await tab(page, "Installed");
    await page.locator('[data-focus-key="hub-tab:hooks"]').click();
    await page.locator("[data-hook-id]").filter({ hasText: "npm run format" }).getByRole("switch", { name: /^Toggle hook/ }).click();
    await settled(page);
    await shot(page, "closed-agent-folder-hook");
    await goesOn("changed", "a hook switch");
    assert.doesNotMatch(fs.readFileSync(cursorHooks, "utf8"), /npm run format/);
    await page.locator('[data-focus-key="hub-tab:skills"]').click();

    await skills.getByRole("switch", { name: /^Toggle deploy-checks/ }).click();
    await goesOn("changed", "a skill switch");
    assert.equal(await skills.getByRole("switch", { name: /^Toggle deploy-checks/ }).getAttribute("aria-checked"), "false");

    await page.locator('[data-focus-key="hub-tab:mcp"]').click();
    await page.locator("[data-mcp-id]").getByText("docs", { exact: true }).waitFor();
    assert.ok((await notice.innerText()).includes(closed), "the other types name the folder too");
    await page.locator('[data-focus-key="hub-tab:skills"]').click();

    await tab(page, "Home");
    await profileSwitch(page, "Review").click();
    await page.getByRole("dialog").getByText(`Packdeck could not open ${closed}`).waitFor();
    await shot(page, "closed-agent-folder-profile");
    await confirmImpactIfOpen(page);
    await goesOn("changed", "a profile switch");
    assert.equal(await profileSwitch(page, "Review").getAttribute("aria-checked"), "true");
    assert.match(fs.readFileSync(codexSettings, "utf8"), /pd-review@packdeck/, "Codex loads the profile");

    await page.locator('[data-focus-key="home-new"]').click();
    await page.locator('[data-focus-key="save-current-profile"]').click();
    const captureDialog = page.getByTestId("save-current-profile-dialog");
    await captureDialog.waitFor();
    await captureDialog.getByTestId("capture-included").getByText("grill-with-docs").waitFor();
    assert.ok((await captureDialog.getByTestId("capture-omitted").innerText()).includes(closed), "capture preview names the closed folder");
    await captureDialog.getByRole("button", { name: "Save profile", exact: true }).click();
    await captureDialog.waitFor({ state: "detached" });
    await idle(page);
    assert.equal(await page.locator("#messages .error").count(), 0);
    assert.ok((await page.locator("#messages").innerText()).includes(`Packdeck could not open ${closed} (EACCES)`));
    await click(page, "Dismiss notice");

    await tab(page, "Settings");
    await openAdvancedSettings(page);
    const singleSwitch = page.getByRole("switch", { name: "Single-skill plugin takeover" });
    await singleSwitch.click();
    await idle(page);
    assert.equal(await singleSwitch.getAttribute("aria-checked"), "true");
    assert.equal(await page.locator("#messages .error").count(), 0);
    assert.ok((await page.locator("#messages").innerText()).includes(`Packdeck could not open ${closed} (EACCES)`));
    await click(page, "Dismiss notice");
    await singleSwitch.click();
    await idle(page);
    assert.equal(await singleSwitch.getAttribute("aria-checked"), "false");
    assert.equal(await page.locator("#messages .error").count(), 0);
    await click(page, "Dismiss notice");
    const grokMode = page.getByLabel("Grok Build terminal deduplication mode");
    await grokMode.selectOption("disable-compat");
    await idle(page);
    assert.equal(await grokMode.inputValue(), "disable-compat");
    assert.equal(await page.locator("#messages .error").count(), 0);
    assert.ok((await page.locator("#messages").innerText()).includes(`Packdeck could not open ${closed} (EACCES)`));
    await click(page, "Dismiss notice");
    await grokMode.selectOption("smart-omission");
    await idle(page);
    assert.equal(await grokMode.inputValue(), "smart-omission");
    assert.equal(await page.locator("#messages .error").count(), 0);
    await click(page, "Dismiss notice");

    await click(page, "Restore settings");
    await click(page, "Restore");
    await goesOn("restored", "Restore");
    assert.equal(fs.readFileSync(codexSettings, "utf8"), original[0]);
  } finally {
    reopen();
  }
  assert.equal(fs.readFileSync(claudeSettings, "utf8"), written, "nothing in the closed folder changed");
  await click(page, "Restore settings");
  await click(page, "Restore");
  await idle(page);
  assert.equal(fs.readFileSync(claudeSettings, "utf8"), original[1], "Restore still knows what Packdeck wrote there");

  await tab(page, "Installed");
  await skills.filter({ hasText: "release-notes" }).waitFor();
  assert.deepEqual(await installed(), ["installed:claude:release-notes", "installed:codex:deploy-checks"]);
  assert.equal(await notice.count(), 0, "a folder that opens again is no longer named");
  assert.equal(await page.getByRole("complementary").getByRole("button", { name: /agents? ready/ }).count(), 0, "the sidebar says nothing of agents that all open");
  assert.match(await said("claude"), /\bDetected/);
});

// Intent: task goal and VISION.md ("Failures are named, never guessed") across the built desktop app.
journey("closing an agent's own folder between check and Apply refuses naming that folder without calling its skills gone", {
  skip: readsEverything || (windows && "Windows lets a path pass through a folder it may not list"), timeout: 90_000 + 3 * SHOT_ROOM_MS,
}, async (t) => {
  const root = scratchRoot(t);
  const env = scratch(root);
  const claude = env.PACKDECK_CLAUDE_HOME!;
  const cursor = path.join(root, ".cursor");
  env.PACKDECK_CLAUDE_SKILLS = path.join(claude, "skills");
  env.PACKDECK_CURSOR_SKILLS = path.join(cursor, "skills");
  for (const [folder, name, description] of [
    [env.PACKDECK_CLAUDE_SKILLS, "release-notes", "Drafts release notes from merged pull requests"],
    [env.PACKDECK_CURSOR_SKILLS, "refactor", "Splits a large module into smaller ones"],
  ]) {
    fs.mkdirSync(path.join(folder, name), { recursive: true });
    fs.writeFileSync(path.join(folder, name, "SKILL.md"), `---\nname: ${name}\ndescription: ${description}\n---\n\nStart with the newest entry.\n`);
  }
  const codexSettings = path.join(root, "codex", "config.toml");
  const claudeSettings = path.join(claude, "settings.json");
  const originalClaude = fs.readFileSync(claudeSettings, "utf8");
  const engine = engineFromEnv(env);
  engine.scan();
  engine.add(path.join(root, "matt"));
  engine.createProfile("Daily");
  engine.addToProfile("Daily", "installed:claude", "release-notes");
  engine.createProfile("CursorWork");
  engine.addToProfile("CursorWork", "installed:cursor", "refactor");
  engine.createProfile("Notes");

  const { page } = await launch(root, env);
  const dialog = page.getByTestId("switch-preview");
  // The panel re-checks an open preview soon after a folder changes, and a slow click would then meet a check that already
  // knows the folder is closed. A hidden window puts that re-check off until it shows, so the press meets the earlier check.
  const hide = (hidden: boolean) => page.evaluate((value) => {
    Object.defineProperty(document, "hidden", { configurable: true, value });
    document.dispatchEvent(new Event("visibilitychange"));
  }, hidden);
  await tab(page, "Home");
  await hide(true);
  await profileSwitch(page, "Daily").click();
  await dialog.waitFor();
  await dialog.locator('[data-focus-key="confirm-switch"]:not([disabled])').waitFor();
  const codexBefore = fs.readFileSync(codexSettings, "utf8");
  const reopenClaude1 = denyRead(claude);
  try {
    await dialog.locator('[data-focus-key="confirm-switch"]').click();
    await page.waitForFunction(() => document.querySelector("#app")?.getAttribute("aria-busy") === "false"
      && [...document.querySelectorAll('[data-testid="switch-preview"] [role="alert"]')].some((el) => /differs from what was shown/.test(el.textContent || "")));
    await settled(page);
    const alerts = await dialog.locator('[role="alert"]').allInnerTexts();
    const reason = alerts.find((line) => /differs from what was shown/.test(line)) ?? "";
    assert.ok(reason.includes(`Packdeck could not open ${claude} (EACCES)`), `no-scan dialog: ${reason}`);
    assert.ok(!reason.includes("is no longer in") && !reason.includes("can no longer be read"), `no-scan dialog: ${reason}`);
    assert.equal(fs.readFileSync(codexSettings, "utf8"), codexBefore, "refused Apply leaves Codex settings untouched");
    await shot(page, "closed-mid-check-profile-no-scan");
    await hide(false);
    await dialog.locator('[data-focus-key="confirm-switch"]:not([disabled])').waitFor();
    await dialog.locator('[data-focus-key="confirm-switch"]').click();
    await dialog.waitFor({ state: "detached" });
    await settled(page);
    assert.match(fs.readFileSync(codexSettings, "utf8"), /pd-daily@packdeck/);
  } finally {
    reopenClaude1();
  }
  assert.equal(fs.readFileSync(claudeSettings, "utf8"), originalClaude, "closed Claude Code settings stay untouched");
  await rescan(page);

  // Plugins does not re-check on background watch refreshes, so it isolates post-scan refusals for settings and non-settings folders.
  await tab(page, "Plugins");
  const pasteAndReview = async (set: object) => {
    await page.getByRole("button", { name: "Paste a change set", exact: true }).click();
    await page.locator("textarea").fill(JSON.stringify(set, null, 2));
    await page.getByRole("button", { name: "Review set", exact: true }).click();
    await idle(page);
    await page.waitForFunction(() => [...document.querySelectorAll("button")].some((btn) => btn.textContent?.trim() === "Apply" && !(btn as HTMLButtonElement).disabled));
  };
  const apply = page.getByRole("button", { name: "Apply", exact: true });
  // Closing ~/.claude can also surface a settingsError alert in #messages after a watch refresh; read the action error specifically.
  const actionError = async () => {
    await idle(page);
    const alert = page.locator("#messages .error").filter({ has: page.getByRole("button", { name: "Dismiss error", exact: true }) });
    await alert.waitFor();
    return (await alert.innerText()).trim();
  };

  await pasteAndReview({ title: "Turn off Daily", operations: [{ op: "switch", id: "profile:Daily", enabled: false }] });
  const codexBeforeOff = fs.readFileSync(codexSettings, "utf8");
  const reopenClaude2 = denyRead(claude);
  try {
    await page.evaluate(() => (window as any).packdeckRequest("packdeck.scan"));
    await apply.click();
    const text = await actionError();
    await settled(page);
    assert.ok(text.includes(`Packdeck could not open ${claude} (EACCES)`), `post-scan claude: ${text}`);
    assert.ok(!text.includes("is no longer in") && !text.includes("can no longer be read"), `post-scan claude: ${text}`);
    assert.equal(fs.readFileSync(codexSettings, "utf8"), codexBeforeOff, "refused post-scan switch writes nothing");
    await shot(page, "closed-mid-check-plugins-claude-after-scan");
  } finally {
    reopenClaude2();
  }
  await page.getByRole("button", { name: "Discard", exact: true }).click();

  const mixed = {
    title: "Add tdd and turn on CursorWork",
    operations: [
      { op: "add-member", profile: "profile:Notes", pack: "pack:matt", skill: "tdd" },
      { op: "switch", id: "profile:CursorWork", enabled: true },
    ],
  };
  await pasteAndReview(mixed);
  const codexBeforeMixed = fs.readFileSync(codexSettings, "utf8");
  const reopenCursor = denyRead(cursor);
  try {
    await page.evaluate(() => (window as any).packdeckRequest("packdeck.scan"));
    await apply.click();
    const text = await actionError();
    await settled(page);
    assert.ok(text.includes(`Packdeck could not open ${cursor} (EACCES)`), `post-scan cursor: ${text}`);
    assert.ok(!text.includes("is no longer in") && !text.includes("can no longer be read"), `post-scan cursor: ${text}`);
    assert.equal(fs.readFileSync(codexSettings, "utf8"), codexBeforeMixed, "refused mixed set writes nothing");
    await shot(page, "closed-mid-check-plugins-cursor");
    await page.getByRole("button", { name: "Discard", exact: true }).click();
    await pasteAndReview(mixed);
    await apply.click();
    await settled(page);
    assert.match(fs.readFileSync(codexSettings, "utf8"), /pd-cursorwork@packdeck/);
  } finally {
    reopenCursor();
  }
});

// Intent: a report that when a generated Grok Build plugin folder (such as ~/.grok/plugins/pd-daily) closes inside an open
// ~/.grok between applying a change set and pressing Undo, Undo must leave that plugin and its config.toml setting untouched,
// revert the other agents and open Grok plugins, name the closed folder cleanly, and let Restore finish once reopened.
journey("Undo in Plugins handles a closed Grok Build plugin folder cleanly inside an open ~/.grok, reverts other agents and open plugins, and Restore cleans up once reopened", {
  skip: readsEverything || (windows && "Windows lets a path pass through a folder it may not list"), timeout: 90_000 + 2 * SHOT_ROOM_MS,
}, async (t) => {
  const root = scratchRoot(t);
  const env = scratch(root);
  const claudeSettings = path.join(env.PACKDECK_CLAUDE_HOME!, "settings.json");
  const codexSettings = path.join(env.PACKDECK_CODEX_HOME!, "config.toml");
  const grokSettings = path.join(env.PACKDECK_GROK_HOME!, "config.toml");
  const original = [claudeSettings, codexSettings, grokSettings].map((file) => fs.readFileSync(file, "utf8"));
  const engine = engineFromEnv(env);
  const { id: pack } = engine.add(path.join(root, "matt")) as { id: string };
  for (const [profile, skill] of [["Daily", "tdd"], ["Release", "grill-with-docs"]]) {
    engine.createProfile(profile);
    engine.addToProfile(profile, pack, skill);
  }
  const operations = [
    { op: "switch" as const, id: "profile:Daily", enabled: true },
    { op: "switch" as const, id: "profile:Release", enabled: true },
  ];
  engine.plugins.apply({ operations }, engine.plugins.check({ operations }).digest);
  const dailyPlugin = path.join(env.PACKDECK_GROK_HOME!, "plugins", "pd-daily");
  const releasePlugin = path.join(env.PACKDECK_GROK_HOME!, "plugins", "pd-release");
  assert.ok(fs.existsSync(dailyPlugin) && fs.existsSync(releasePlugin), "both Grok Build plugins were published");

  const { page } = await launch(root, env);
  await tab(page, "Plugins");
  await page.locator('[data-testid="plugin-history"] [data-set]').first().waitFor();
  assert.equal(await page.locator('[data-testid="plugin-history"] [data-set]').count(), 1, "applied set appears in History");

  const reopen = denyRead(dailyPlugin);
  try {
    await click(page, "Undo");
    await settled(page);
    const said = await page.locator("#messages").innerText();
    assert.equal(await page.locator("#messages .error").count(), 0, `Undo shows no error: ${said}`);
    assert.ok(said.includes(`Packdeck could not open ${dailyPlugin} (EACCES), so it left pd-daily in Grok Build terminal as it is. Once you can open it, your next profile switch brings it up to date.`), `Undo names closed pd-daily: ${said}`);
    assert.ok(said.includes(`Packdeck could not check ${dailyPlugin}, since it cannot open it; it may still hold hooks or tool servers`), `Undo shows one explicit audit warning: ${said}`);
    assert.doesNotMatch(said, /scandir|permission denied|did not publish|not one Packdeck published|remove that copy or reinstall the plugin/i);
    await page.locator('[data-testid="plugin-history"]').getByText("No set applied yet.").waitFor();
    await settled(page);
    await shot(page, "closed-grok-plugin-undo");
    assert.equal(await page.locator('[data-testid="plugin-history"] [data-set]').count(), 0, "Undo removes set from History");
    assert.equal(fs.readFileSync(claudeSettings, "utf8"), original[0], "Claude Code settings reverted");
    assert.equal(fs.readFileSync(codexSettings, "utf8"), original[1], "Codex settings reverted");
    assert.equal(fs.existsSync(releasePlugin), false, "open pd-release plugin was removed");
    assert.doesNotMatch(fs.readFileSync(grokSettings, "utf8"), /pd-release/, "open pd-release removed from config.toml");
    assert.match(fs.readFileSync(grokSettings, "utf8"), /pd-daily/, "closed pd-daily kept in config.toml");
  } finally {
    reopen();
  }

  await tab(page, "Settings");
  await click(page, "Restore settings");
  await click(page, "Restore");
  await idle(page);
  assert.equal(fs.existsSync(dailyPlugin), false, "Restore removes pd-daily once reopened");
  assert.equal(fs.readFileSync(claudeSettings, "utf8"), original[0]);
  assert.equal(fs.readFileSync(codexSettings, "utf8"), original[1]);
  assert.equal(fs.readFileSync(grokSettings, "utf8"), original[2], "Restore puts Grok config.toml back byte for byte");
});

// Intent: "While an installed skills folder that a profile holds whole cannot be opened, Packdeck says it could not open
// the folder instead of calling its skills gone, and does not let the profile give up their names until the folder opens."
journey("a profile holding a whole installed skills folder says Packdeck could not open it instead of calling its skills gone", {
  skip: readsEverything || (windows && "Windows lets a path pass through a folder it may not list"), timeout: 90_000 + 3 * SHOT_ROOM_MS,
}, async (t) => {
  const root = scratchRoot(t);
  const env = scratch(root);
  const closed = env.PACKDECK_CLAUDE_HOME!;
  env.PACKDECK_CLAUDE_SKILLS = path.join(closed, "skills");
  for (const [folder, name, description] of [
    [env.PACKDECK_CLAUDE_SKILLS, "code-review", "Reviews a pull request for regressions"],
    [path.join(root, "notes", "skills"), "code-review", "Reviews notes before publishing"],
  ]) {
    fs.mkdirSync(path.join(folder, name), { recursive: true });
    fs.writeFileSync(path.join(folder, name, "SKILL.md"), `---\nname: ${name}\ndescription: ${description}\n---\n\nRead the project's instructions first.\n`);
  }
  const engine = engineFromEnv(env);
  engine.add(path.join(root, "notes"));
  engine.scan();
  engine.createProfile("Daily");
  engine.addToProfile("Daily", "installed:claude");

  const reopen = denyRead(closed);
  const { page } = await launch(root, env).catch((error) => { reopen(); throw error; });
  try {
    await page.locator('[data-focus-key="profile:Daily"]').click();
    await page.locator('[data-testid="profile-page"]').waitFor();
    await settled(page);
    const pageText = await page.locator('[data-testid="profile-page"]').innerText();
    assert.match(pageText, /Can't open folder/);
    assert.ok(pageText.includes(`Packdeck could not open ${closed} (permission denied, EACCES)`), pageText);
    assert.doesNotMatch(pageText, /Gone from Claude Code, name still taken/);
    assert.doesNotMatch(pageText, /Whole pack\. It has nothing a profile can turn on\./);
    assert.equal(await page.locator('button[aria-label="Remove code-review from Daily"]').count(), 0);
    await shot(page, "profile-closed-whole-folder");

    await page.locator('[data-focus-key="profile-add-skills"]').click();
    await page.getByLabel("Pack to add from").selectOption("notes");
    await page.getByRole("button", { name: "Add whole pack", exact: true }).click();
    const err = await errorText(page);
    assert.ok(err.includes("Daily already holds a skill named code-review"), err);
    assert.ok(err.includes(`Packdeck could not open ${closed} (EACCES)`), err);
    assert.ok(!err.includes("is gone from"), err);
    assert.ok(!err.includes("remove code-review from Daily"), err);
    await shot(page, "profile-closed-whole-folder-refusal");
    await click(page, "Dismiss error");
  } finally {
    reopen();
  }

  await rescan(page);
  await tab(page, "Home");
  await page.locator('[data-focus-key="profile:Daily"]').click();
  await page.locator('[data-testid="profile-page"]').waitFor();
  await settled(page);
  const reopenedText = await page.locator('[data-testid="profile-page"]').innerText();
  assert.match(reopenedText, /code-review/);
  assert.doesNotMatch(reopenedText, /Can't open folder/);
  assert.doesNotMatch(reopenedText, /name still taken/);
  await shot(page, "profile-reopened-whole-folder");
});

// Intent: "When a built-in skills folder such as ~/.claude/skills links into a closed folder while the agent folder
// itself is open, profile edits and switches do not crash with raw EACCES in isFolder and instead handle or name the
// unopened folder cleanly."
journey("profile edits and switches work cleanly beside a built-in skills folder linked into a closed folder while its agent home stays open", {
  skip: readsEverything || (windows && "Windows lets a path pass through a folder it may not list"), timeout: 90_000 + 3 * SHOT_ROOM_MS,
}, async (t) => {
  const root = scratchRoot(t);
  const env = scratch(root);
  const claudeHome = env.PACKDECK_CLAUDE_HOME!;
  const claudeSettings = path.join(claudeHome, "settings.json");
  const claudeSkills = path.join(claudeHome, "skills");
  env.PACKDECK_CLAUDE_SKILLS = claudeSkills;
  const dotfiles = path.join(root, "dotfiles");
  const backed = path.join(dotfiles, "claude-skills");
  for (const [folder, name, description] of [
    [backed, "code-review", "Reviews a pull request for regressions"],
    [path.join(root, "notes", "skills"), "release-notes", "Drafts concise release notes"],
    [path.join(root, "extra", "skills"), "triage", "Triages incoming defect reports"],
  ]) {
    fs.mkdirSync(path.join(folder, name), { recursive: true });
    fs.writeFileSync(path.join(folder, name, "SKILL.md"), `---\nname: ${name}\ndescription: ${description}\n---\n\nFollow the team checklist.\n`);
  }
  fs.symlinkSync(backed, claudeSkills, "dir");

  const engine = engineFromEnv(env);
  engine.add(path.join(root, "notes"));
  engine.add(path.join(root, "extra"));
  engine.scan();
  engine.createProfile("Daily");
  engine.addToProfile("Daily", "notes");
  engine.addToProfile("Daily", "extra");
  engine.on("Daily");
  assert.equal(plugins(claudeSettings)["pd-daily@packdeck"], true);

  const reopen = denyRead(dotfiles);
  const { page } = await launch(root, env).catch((error) => { reopen(); throw error; });
  try {
    assert.equal(await page.locator("#messages .error").count(), 0, "opening shows no error");

    await openProfile(page, "Daily");
    await chooseMenu(page, "More for triage", "Remove extra from Daily");
    await settled(page);
    const afterRemove = await page.locator("#messages").innerText();
    assert.equal(await page.locator("#messages .error").count(), 0, `profile edit shows no error: ${afterRemove}`);
    assert.ok(afterRemove.includes(`Packdeck could not open ${claudeSkills} (EACCES)`), `profile edit names linked closed skills root: ${afterRemove}`);
    assert.doesNotMatch(afterRemove, /, stat '/, `profile edit hides raw stat error: ${afterRemove}`);
    const pageAfterRemove = await page.locator('[data-testid="profile-page"]').innerText();
    assert.match(pageAfterRemove, /release-notes/);
    assert.doesNotMatch(pageAfterRemove, /triage/);
    await shot(page, "linked-closed-skills-profile-edit");

    await profileSwitch(page, "Daily").click();
    await confirmImpactIfOpen(page);
    await settled(page);
    const afterOff = await page.locator("#messages").innerText();
    assert.equal(await page.locator("#messages .error").count(), 0, `turning profile off shows no error: ${afterOff}`);
    assert.ok(afterOff.includes(`Packdeck could not open ${claudeSkills} (EACCES)`), `turning profile off names linked closed skills root: ${afterOff}`);
    assert.doesNotMatch(afterOff, /, stat '/);
    assert.equal(plugins(claudeSettings)["pd-daily@packdeck"], false, "open Claude settings updated on switch off");

    await profileSwitch(page, "Daily").click();
    await confirmImpactIfOpen(page);
    await settled(page);
    const afterOn = await page.locator("#messages").innerText();
    assert.equal(await page.locator("#messages .error").count(), 0, `turning profile on shows no error: ${afterOn}`);
    assert.ok(afterOn.includes(`Packdeck could not open ${claudeSkills} (EACCES)`), `turning profile on names linked closed skills root: ${afterOn}`);
    assert.equal(plugins(claudeSettings)["pd-daily@packdeck"], true, "open Claude settings updated on switch on");

    await tab(page, "Installed");
    const folderNotice = page.getByRole("region", { name: "Skill folders Packdeck could not open" });
    await folderNotice.waitFor();
    assert.deepEqual(await folderNotice.getByRole("listitem").allInnerTexts(), [`${claudeSkills} (permission denied, EACCES)`]);
    await shot(page, "linked-closed-skills-library");
  } finally {
    reopen();
  }

  await rescan(page);
  await page.getByRole("region", { name: "Skill folders Packdeck could not open" }).waitFor({ state: "detached" });
  await page.locator('[data-skill-key="installed:claude:code-review"]').waitFor();
  await shot(page, "linked-closed-skills-reopened");
});

const hubTab = (page: Page, id: string) => page.locator(`[data-focus-key="hub-tab:${id}"]`);
type ClosedKind = "Subagent" | "Hook" | "Command" | "Plugins" | "Profile plugin";
const closedNotice = (page: Page, kind: ClosedKind) => page.getByRole("region", { name: `${kind} folders Packdeck could not open` });

async function namesClosed(page: Page, kind: ClosedKind, folder: string, where: string): Promise<void> {
  const notice = closedNotice(page, kind);
  assert.ok((await notice.innerText()).includes(`1 ${kind.toLowerCase()} folder could not be opened`), where);
  assert.deepEqual(await notice.getByRole("listitem").allInnerTexts(), [`${folder} (permission denied, EACCES)`], where);
}

async function opensWith(page: Page, item: Locator, id: string, text: string): Promise<void> {
  const panel = await openItem(page, item);
  const part = await openPart(page, id);
  await part.getByText(text).or(panel.getByRole("alert")).first().waitFor();
  assert.ok(await part.getByText(text).count(), `opens with its text: ${await panel.innerText()}`);
}

// Intent: a report that a folder without permission inside an agent's agents folder, such as ~/.claude/agents/reviewer, left
// the app showing only the error. The app must show everything else and name that folder. A review then found that every
// hook was listed but opened on the error alone, so what is listed must also open.
journey("a subagent folder the app cannot open is named beside every type while everything else shows and opens, and it is no longer named once it opens again", {
  skip: readsEverything || (windows && "Windows lets a path pass through a folder it may not list"), timeout: 90_000 + 4 * SHOT_ROOM_MS,
}, async (t) => {
  const root = scratchRoot(t);
  const env = scratch(root);
  const subagents = path.join(env.PACKDECK_CLAUDE_HOME!, "agents");
  const reviewer = path.join(subagents, "reviewer");
  fs.mkdirSync(reviewer, { recursive: true });
  for (const [file, name, description] of [[path.join(reviewer, "agent.md"), "reviewer", "Reviews a pull request before it is merged"], [path.join(subagents, "planner.md"), "planner", "Splits a feature into small steps"]]) {
    fs.writeFileSync(file, `---\nname: ${name}\ndescription: ${description}\n---\n\nName each file you read.\n`);
  }
  fs.appendFileSync(path.join(root, "codex", "config.toml"), '\n[mcp_servers.docs]\ncommand = "docs-server"\n');
  fs.writeFileSync(path.join(root, "codex", "hooks.json"), JSON.stringify({ hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "npm run check-command" }] }] } }));

  // Opened again before the test ends, because the scratch folder's cleanup cannot remove a closed folder.
  let reopen = denyRead(reviewer);
  try {
    const { page } = await launch(root, env);
    assert.equal((await page.locator("#messages").innerText()).trim(), "", "opening shows no error");
    await tab(page, "Installed");
    await page.locator('[data-skill-key="installed:claude:ub-mode"]').waitFor();
    await namesClosed(page, "Subagent", reviewer, "the Library's skills");
    assert.equal(await page.locator('#nav [data-focus-key="nav:profiles"]').getAttribute("aria-label"), "Home", "Home does not count the folder a second time as a duplicate check's warning");
    await shot(page, "closed-subagent-folder-skills");
    await opensWith(page, page.locator('[data-skill-key="installed:claude:ub-mode"]'), "files", "name: ub-mode");
    await closeInspector(page);
    await hubTab(page, "hooks").click();
    await opensWith(page, page.locator("[data-hook-id]"), "says", '"matcher":"Bash"');
    await shot(page, "closed-subagent-folder-hook-source");
    const guardrails = (await openPart(page, "try")).getByRole("region", { name: "Saved guardrails" });
    await guardrails.getByText("No guardrails saved for this hook.").or(guardrails.getByRole("alert")).first().waitFor();
    assert.equal(await guardrails.getByRole("alert").count(), 0, "the hook's saved guardrails load");
    await closeInspector(page);
    await namesClosed(page, "Subagent", reviewer, "its hooks");
    await hubTab(page, "agents").click();
    await page.locator("#content").getByText("planner").first().waitFor();
    await namesClosed(page, "Subagent", reviewer, "its subagents");
    await shot(page, "closed-subagent-folder-subagents");
    await opensWith(page, page.locator("[data-agent-id]", { hasText: "planner" }), "says", "Name each file you read.");
    await closeInspector(page);
    await hubTab(page, "mcp").click();
    const server = page.locator("[data-mcp-id]", { has: page.getByText("docs", { exact: true }) });
    await server.waitFor();
    await namesClosed(page, "Subagent", reviewer, "its tool servers");
    await opensWith(page, server, "says", '"command": "docs-server"');
    await closeInspector(page);

    reopen();
    await rescan(page);
    await closedNotice(page, "Subagent").waitFor({ state: "detached" });
    await hubTab(page, "agents").click();
    await page.locator("#content").getByText("planner").first().waitFor();

    // With no subagent left to list, the Library has no Subagents button, so the folder is named beside the skills.
    await hubTab(page, "skills").click();
    reopen = denyRead(subagents);
    await rescan(page);
    await closedNotice(page, "Subagent").waitFor();
    assert.equal(await hubTab(page, "agents").count(), 0);
    await page.locator('[data-skill-key="installed:claude:ub-mode"]').waitFor();
    await namesClosed(page, "Subagent", subagents, "the Library without its Subagents button");
    assert.equal(await page.locator('#nav [data-focus-key="nav:profiles"]').getAttribute("aria-label"), "Home", "Home does not count the agents folder either");
    await shot(page, "closed-subagent-folder-without-its-button");
  } finally {
    reopen();
  }
});

journey("shared hook files do not show as running or make a personal hook look duplicated", { timeout: 90_000 }, async (t) => {
  const root = scratchRoot(t);
  const env = scratch(root);
  const shared = path.join(root, ".agents");
  const hook = { type: "command", command: "echo same-check" };
  const definition = JSON.stringify({ hooks: { Stop: [{ hooks: [hook] }] } });
  const settings = path.join(env.PACKDECK_CLAUDE_HOME!, "settings.json");
  fs.mkdirSync(path.join(shared, "hooks"), { recursive: true });
  fs.mkdirSync(path.join(shared, "agents"), { recursive: true });
  fs.writeFileSync(settings, definition);
  fs.writeFileSync(path.join(shared, "hooks.json"), definition);
  fs.writeFileSync(path.join(shared, "hooks", "extra.json"), definition);
  fs.writeFileSync(path.join(shared, "hooks", "extra.sh"), "#!/bin/sh\nexit 0\n");
  fs.writeFileSync(path.join(shared, "agents", "researcher.md"), "---\nname: researcher\ndescription: Looks up facts\n---\nReport what you find.\n");

  const { page } = await launch(root, env);
  await tab(page, "Installed");
  await hubTab(page, "hooks").click();
  const cards = page.locator("[data-hook-id]");
  await cards.first().waitFor();
  assert.equal(await cards.count(), 1);
  const own = await cards.first().innerText();
  assert.match(own, /echo same-check/);
  await cards.first().getByRole("img", { name: /Claude.*Grok Build terminal/ }).waitFor();
  assert.doesNotMatch(own, /Duplicate load|Loads twice/);

  await hubTab(page, "agents").click();
  await page.locator("[data-agent-id]").getByText("researcher", { exact: true }).first().waitFor();
});

// A closed hook or command folder can hide entries, so the app must name the closed folder and still show the rest.
journey("a hook or command folder the app cannot open is named beside every type while everything else shows and opens, and it is no longer named once it opens again", {
  skip: readsEverything || (windows && "Windows lets a path pass through a folder it may not list"), timeout: 90_000 + 4 * SHOT_ROOM_MS,
}, async (t) => {
  const root = scratchRoot(t);
  const env = scratch(root);
  const hooks = path.join(env.PACKDECK_GROK_HOME!, "hooks");
  const commands = path.join(env.PACKDECK_CLAUDE_HOME!, "commands");
  const git = path.join(commands, "git");
  const hook = (command: string) => JSON.stringify({ hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command }] }] } });
  for (const [file, text] of [
    [path.join(hooks, "deploy.json"), hook("npm run deploy-check")], [path.join(root, "codex", "hooks.json"), hook("npm run check-command")],
    [path.join(commands, "release.md"), "---\ndescription: Drafts the release notes\n---\n\nList each merged change.\n"], [path.join(git, "commit.md"), "---\ndescription: Writes a commit message\n---\n\nSay why the change is needed.\n"],
    [path.join(root, "claude", "agents", "planner.md"), "---\nname: planner\ndescription: Splits a feature into small steps\n---\n\nName each file you read.\n"],
  ]) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  }
  fs.appendFileSync(path.join(root, "codex", "config.toml"), '\n[mcp_servers.docs]\ncommand = "docs-server"\n');

  // Opened again before the test ends, because the scratch folder's cleanup cannot remove a closed folder.
  let reopen = denyRead(hooks);
  try {
    const { page } = await launch(root, env);
    // Each type with an item it shows whichever of these folders is closed.
    const types = { skills: "ub-mode", hooks: "npm run check-command", agents: "planner", mcp: "docs" };
    const names = async (kind: "Hook" | "Command", folder: string) => {
      for (const [id, item] of Object.entries(types)) {
        await hubTab(page, id).click();
        await page.locator("#content").getByText(item).first().waitFor();
        await namesClosed(page, kind, folder, `its ${id}, closed: ${folder}`);
        assert.equal(await page.getByRole("region", { name: /could not open$/ }).count(), 1, `its ${id} shows no other notice, closed: ${folder}`);
        assert.equal(await page.locator('#nav [data-focus-key="nav:profiles"]').getAttribute("aria-label"), "Home", "Home does not count the folder a second time as a duplicate check's warning");
      }
    };
    const listed = async (id: string, items: string, all: string[]) => {
      await hubTab(page, id).click();
      await page.locator(items).first().waitFor();
      const texts = await page.locator(items).allInnerTexts();
      return all.filter((name) => texts.some((text) => text.includes(name)));
    };
    const shownHooks = () => listed("hooks", "[data-hook-id]", ["npm run check-command", "npm run deploy-check"]);
    const shownCommands = () => listed("commands", "[data-command-id]", ["/release", "/git:commit"]);
    // Closes one folder in place of the one closed before and waits for the refreshed list to say so.
    const closeInstead = async (folder: string) => {
      reopen();
      reopen = denyRead(folder);
      await rescan(page);
      await closedNotice(page, "Command").getByText(`${folder} (`).waitFor();
    };

    assert.equal((await page.locator("#messages").innerText()).trim(), "", "opening shows no error");
    await tab(page, "Installed");
    await names("Hook", hooks);
    assert.deepEqual(await shownHooks(), ["npm run check-command"]);
    await shot(page, "closed-hook-folder-hooks");
    await opensWith(page, page.locator("[data-hook-id]"), "says", '"matcher":"Bash"');
    await closeInspector(page);
    assert.deepEqual(await shownCommands(), ["/release", "/git:commit"]);
    await namesClosed(page, "Hook", hooks, "its commands");
    await opensWith(page, page.locator("[data-command-id]", { hasText: "/release" }), "says", "List each merged change.");
    await closeInspector(page);

    await closeInstead(git);
    await names("Command", git);
    assert.deepEqual(await shownHooks(), ["npm run check-command", "npm run deploy-check"], "the hook folder opens again");
    assert.deepEqual(await shownCommands(), ["/release"]);
    await namesClosed(page, "Command", git, "its commands");
    await shot(page, "closed-command-folder-commands");

    // With no command left to list, the Library has no Commands button, so the folder is named beside the other types.
    await hubTab(page, "hooks").click();
    await closeInstead(commands);
    assert.equal(await hubTab(page, "commands").count(), 0);
    await names("Command", commands);
    await shot(page, "closed-command-folder-without-its-button");

    reopen();
    await rescan(page);
    await closedNotice(page, "Command").waitFor({ state: "detached" });
    assert.deepEqual(await shownCommands(), ["/release", "/git:commit"]);
  } finally {
    reopen();
  }
});

// Intent: a report that the Library showed only an error, and no skill or All Skills button, when Grok Build's plugins
// folder was closed while Claude Code's catalog still listed the plugin of a profile. Opening the Library and pressing
// Refresh must keep every readable skill and name the folder, and a switch beside it must refuse as before.
journey("Grok Build's plugins folder closed while Claude Code lists a profile's plugin is named in the Library, every skill stays through Refresh, and a profile switch still refuses", {
  skip: readsEverything || (windows && "Windows lets a path pass through a folder it may not list"), timeout: 90_000 + 2 * SHOT_ROOM_MS,
}, async (t) => {
  const root = scratchRoot(t);
  const env = scratch(root);
  const plugins = path.join(env.PACKDECK_GROK_HOME!, "plugins");
  fs.mkdirSync(plugins);
  const catalog = path.join(env.PACKDECK_CLAUDE_HOME!, "plugins", "installed_plugins.json");
  fs.mkdirSync(path.dirname(catalog), { recursive: true });
  fs.writeFileSync(catalog, JSON.stringify({ version: 2, plugins: { "pd-daily@packdeck": [{ scope: "user", installPath: path.join(path.dirname(catalog), "cache", "packdeck", "pd-daily", "1.0.0"), version: "1.0.0" }] } }));
  const deploy = path.join(env.PACKDECK_CODEX_SKILLS!, "deploy-checks");
  fs.mkdirSync(deploy, { recursive: true });
  fs.writeFileSync(path.join(deploy, "SKILL.md"), "---\nname: deploy-checks\ndescription: Runs the checks a deploy needs\n---\n\nRead the project's instructions first.\n");
  const engine = engineFromEnv(env);
  const { id: pack } = engine.add(path.join(root, "matt")) as { id: string };
  engine.createProfile("Release");
  engine.addToProfile("Release", pack, "tdd");
  const settings = ["claude/settings.json", "codex/config.toml", "grok/config.toml"].map((file) => path.join(root, file));
  const original = settings.map((file) => fs.readFileSync(file, "utf8"));

  let reopen = denyRead(plugins);
  try {
    const { page } = await launch(root, env);
    const everySkill = async (where: string) => {
      await page.locator('[data-skill-key="installed:codex:deploy-checks"]').first().waitFor();
      const shown = await page.locator("[data-skill-key]").evaluateAll((items) => items.map((item) => item.getAttribute("data-skill-key")).filter((key) => key?.startsWith("installed:")).sort());
      assert.deepEqual(shown, ["installed:claude:ub-mode", "installed:codex:deploy-checks"], where);
      const messages = (await page.locator("#messages").innerText()).trim();
      assert.equal(await page.locator("#messages .error").count(), 0, `${where} shows no error: ${messages}`);
      assert.doesNotMatch(messages, /EACCES/, `${where} shows no raw permission error`);
    };
    await tab(page, "Installed");
    await everySkill("opening the Library");
    await namesClosed(page, "Plugins", plugins, "opening the Library");
    await shot(page, "closed-grok-plugins-folder-skills");
    await hubTab(page, "native-plugins").click();
    await page.locator("#content").getByText(plugins).waitFor();
    assert.equal(await closedNotice(page, "Plugins").count(), 0, "the Third-party plugins tab names the folder in its own warning only");

    reopen();
    await hubTab(page, "skills").click();
    await view(page, "Refresh");
    await closedNotice(page, "Plugins").waitFor({ state: "detached" });
    await everySkill("Refresh with the folder open");
    reopen = denyRead(plugins);
    await view(page, "Refresh");
    await closedNotice(page, "Plugins").waitFor();
    await everySkill("Refresh with the folder closed again");
    await namesClosed(page, "Plugins", plugins, "Refresh with the folder closed again");

    await tab(page, "Home");
    await profileSwitch(page, "Release").click();
    const preview = page.getByTestId("switch-preview");
    await preview.getByRole("alert").waitFor();
    assert.ok((await preview.getByRole("alert").innerText()).includes(plugins), "the refusal names the folder");
    assert.ok(await preview.getByRole("button", { name: "Turn on", exact: true }).isDisabled(), "the refused switch cannot be confirmed");
    await shot(page, "closed-grok-plugins-folder-switch");
    await preview.getByRole("button", { name: "Cancel", exact: true }).click();
    await preview.waitFor({ state: "detached" });
    assert.equal(await profileSwitch(page, "Release").getAttribute("aria-checked"), "false");
    assert.deepEqual(settings.map((file) => fs.readFileSync(file, "utf8")), original, "no agent's settings changed");
  } finally {
    reopen();
  }
});

// A profile Daily with a skill installed for one agent, which Grok Build loads from the profile's plugin and from a copy of the
// person's own. Codex loads its own skill already, so the plugin then holds that one in a folder for each other agent. A skill
// of Pi's is in the plugin's skills folder. Placing the copy in Claude Code's folder keeps a readable duplicate for Claude Code
// when Grok Build's skills folder closes, without creating a manual-to-manual overlap in Grok Build desktop.
function dailyTwiceInGrok(t: TestContext, from: "codex" | "pi", duplicateIn: "grok" | "claude" = "grok") {
  const root = scratchRoot(t);
  const env = scratch(root);
  const deploy = path.join(from === "pi" ? env.PACKDECK_PI_SKILLS! : env.PACKDECK_CODEX_SKILLS!, "deploy-checks");
  fs.mkdirSync(deploy, { recursive: true });
  fs.writeFileSync(path.join(deploy, "SKILL.md"), "---\nname: deploy-checks\ndescription: Runs the checks a deploy needs\n---\n\nRead the project's instructions first.\n");
  const engine = engineFromEnv(env);
  engine.installed();
  engine.createProfile("Daily");
  engine.addToProfile("Daily", `installed:${from}`, "deploy-checks");
  engine.on("Daily");
  const plugin = path.join(env.PACKDECK_GROK_HOME!, "plugins", "pd-daily");
  assert.ok(fs.existsSync(plugin), "Grok Build has its copy of the profile's plugin");
  // A copy of the person's own, which Grok Build then loads beside the profile's, so Deduplicate has something to take out.
  const copyRoot = duplicateIn === "claude" ? env.PACKDECK_CLAUDE_SKILLS! : env.PACKDECK_GROK_SKILLS!;
  fs.cpSync(deploy, path.join(copyRoot, "deploy-checks"), { recursive: true });
  const agentFiles = () => ["CLAUDE", "CODEX", "GEMINI", "GROK"].flatMap((name) => fs.readdirSync(env[`PACKDECK_${name}_HOME`]!, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile()).map((entry) => path.join(entry.parentPath, entry.name)).sort().map((file) => [path.relative(root, file), fs.readFileSync(file, "utf8")]));
  return { root, env, plugin, agentFiles };
}

// Intent: a report that the Library showed only a raw permission error, and no skill, when the folder of one profile's plugin
// was closed, and that Deduplicate changed agents' files before it failed there. Opening the Library and pressing Refresh
// must keep every readable skill and name the folder, and Deduplicate must refuse by that name with every file as it was.
journey("the closed folder of one profile's plugin is named in the Library, every skill stays through Refresh, and Deduplicate refuses in plain words before it changes a file", {
  skip: readsEverything || (windows && "Windows lets a path pass through a folder it may not list"), timeout: 90_000 + 2 * SHOT_ROOM_MS,
}, async (t) => {
  const { root, env, plugin, agentFiles } = dailyTwiceInGrok(t, "codex");
  let reopen = denyRead(plugin);
  try {
    const { page } = await launch(root, env);
    const messages = page.locator("#messages");
    const everySkill = async (where: string) => {
      await page.locator('[data-skill-key="installed:codex:deploy-checks"]').first().waitFor();
      const shown = await page.locator("[data-skill-key]").evaluateAll((items) => items.map((item) => item.getAttribute("data-skill-key")).filter((key) => key?.startsWith("installed:")).sort());
      assert.deepEqual(shown, ["installed:claude:ub-mode", "installed:codex:deploy-checks", "installed:grok:deploy-checks"], where);
      assert.equal(await messages.locator(".error").count(), 0, `${where} shows no error: ${await messages.innerText()}`);
    };
    await tab(page, "Installed");
    await everySkill("opening the Library");
    await namesClosed(page, "Profile plugin", plugin, "opening the Library");
    await shot(page, "closed-profile-plugin-folder-skills");
    reopen();
    await view(page, "Refresh");
    await closedNotice(page, "Profile plugin").waitFor({ state: "detached" });

    await tab(page, "Home");
    await click(page, "Show duplicates");
    const fix = page.locator('[data-focus-key="dedupe-fix"]');
    await fix.waitFor();
    const before = agentFiles();
    reopen = denyRead(plugin);
    // Home drops the button once it reads the closed folder, which can happen before a click lands. The command palette
    // offers Deduplicate whatever Home found, so it can still be run here.
    await rescan(page);
    const details = await openHomeDuplicates(page);
    await details.getByText("deploy-checks", { exact: true }).waitFor();
    assert.equal(await fix.count(), 0, "Home offers no Deduplicate that the closed folder would refuse");
    await page.keyboard.press("Control+k");
    await page.getByLabel("Command palette search").fill("Deduplicate");
    await page.getByRole("option", { name: /Deduplicate skills, hooks and agents/ }).click();
    await messages.getByText(`Packdeck could not open ${plugin} (EACCES), so it cannot check what Grok Build terminal loads from there and changed nothing. Once you can open that folder, try again.`).waitFor();
    await idle(page);
    await shot(page, "closed-profile-plugin-folder-deduplicate");
    await tab(page, "Installed");
    await view(page, "Refresh");
    await closedNotice(page, "Profile plugin").waitFor();
    await everySkill("Refresh with the folder closed again");
    await namesClosed(page, "Profile plugin", plugin, "Refresh with the folder closed again");
    reopen();
    assert.deepEqual(agentFiles(), before, "Deduplicate changed no agent's file");

    await view(page, "Refresh");
    await closedNotice(page, "Profile plugin").waitFor({ state: "detached" });
    await tab(page, "Home");
    if (!await fix.isVisible()) await click(page, "Show duplicates");
    await fix.click();
    await messages.getByText("Deduplication applied.").waitFor();
    assert.notDeepEqual(agentFiles(), before, "Deduplicate goes through once the folder opens");
  } finally {
    reopen();
  }
});

// Intent: a report that beside the closed folder of a profile's plugin, which Packdeck had published for Grok Build itself,
// All off and Restore said that Packdeck did not publish it or that it had changed, and Home's switch dialog stopped on a raw
// permission error. Each must go through, name the folder, say that Packdeck left the plugin, and finish once it opens.
// Also a report that each of them then listed 17 parts it could not check there, telling the person to remove the plugin.
journey("beside the closed folder of a profile's plugin in Grok Build, a switch from Home, All off and Restore go through and say Packdeck could not open it, and Restore takes the plugin away once it opens", {
  skip: readsEverything || (windows && "Windows lets a path pass through a folder it may not list"), timeout: 90_000 + 3 * SHOT_ROOM_MS,
}, async (t) => {
  const root = scratchRoot(t);
  const env = scratch(root);
  const engine = engineFromEnv(env);
  const { id: pack } = engine.add(path.join(root, "matt")) as { id: string };
  engine.createProfile("Daily");
  engine.addToProfile("Daily", pack, "tdd");
  engine.on("Daily");
  const plugin = path.join(env.PACKDECK_GROK_HOME!, "plugins", "pd-daily");
  const files = () => fs.readdirSync(plugin, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile())
    .map((entry) => path.join(entry.parentPath, entry.name)).sort().map((file) => [path.relative(plugin, file), fs.readFileSync(file, "utf8")]);
  const published = files();
  assert.ok(published.length > 1, "Grok Build has its copy of the profile's plugin");

  const untrue = /did not publish|no longer exactly|is not one Packdeck published|permission denied/;
  const reopen = denyRead(plugin);
  try {
    const { page } = await launch(root, env);
    const leaves = async (what: string, retry: string, name: string) => {
      await idle(page);
      const said = await folderNotice(page, what === "Restore", `closed-profile-plugin-${name}`);
      assert.ok(said.includes(`Packdeck could not open ${plugin} (EACCES), so it left pd-daily in Grok Build terminal as it is. Once you can open it, ${retry} again.`), `${what} names the folder: ${said}`);
      assert.doesNotMatch(said, untrue, what);
      assert.deepEqual(said.match(/Packdeck could not check .+?, since it cannot open it/g), [`Packdeck could not check ${plugin}, since it cannot open it`], `${what} names once what it could not check: ${said}`);
      assert.doesNotMatch(said, /remove that copy|reinstall the plugin|could not be checked/, `${what} tells nobody to remove the plugin`);
    };
    await tab(page, "Home");
    // A profile's first switch is previewed and goes through a change set. The next one goes straight to the engine.
    await profileSwitch(page, "Daily").click();
    await page.getByTestId("switch-preview").waitFor();
    await confirmImpactIfOpen(page);
    await leaves("the previewed switch", "switch", "switch");
    assert.equal(await profileSwitch(page, "Daily").getAttribute("aria-checked"), "false");
    await profileSwitch(page, "Daily").click();
    await leaves("the switch back", "switch", "switch-back");
    assert.equal(await profileSwitch(page, "Daily").getAttribute("aria-checked"), "true");
    await page.keyboard.press("Control+k");
    await page.keyboard.type("Turn off all profiles");
    await page.getByRole("option", { name: /^Turn off all profiles/ }).click();
    await click(page, "Turn off profiles");
    await leaves("All off", "switch", "all-off");
    await tab(page, "Settings");
    await click(page, "Restore settings");
    const listed = await page.getByTestId("restore-list").innerText();
    assert.ok(listed.includes(`Packdeck could not open ${plugin} (EACCES), so it left pd-daily in Grok Build terminal as it is.`), `Restore's list names the folder: ${listed}`);
    assert.doesNotMatch(listed, untrue, "Restore's list");
    await click(page, "Restore");
    await leaves("Restore", "run Restore", "restore");

    reopen();
    assert.deepEqual(files(), published, "the plugin is as it was");
    await click(page, "Restore settings");
    await click(page, "Restore");
    await idle(page);
    assert.ok(!fs.existsSync(plugin), "Restore takes the plugin away once its folder opens");
  } finally {
    if (fs.existsSync(plugin)) reopen();
  }
});

// Intent: a report that Antigravity's plugins folder, closed as a whole, was passed over as if Antigravity held no copy of a
// profile's plugin, and that Codex's was named only on Home. The Library must name each and keep every readable skill, and
// what goes through beside them must still go through.
journey("Antigravity's and Codex's plugins folders closed as a whole are named in the Library once, every skill stays through Refresh, and a profile switch and Deduplicate go through", {
  skip: readsEverything || (windows && "Windows lets a path pass through a folder it may not list"), timeout: 90_000 + 2 * SHOT_ROOM_MS,
}, async (t) => {
  const root = scratchRoot(t);
  const env = scratch(root);
  const write = (file: string, text: string) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  };
  write(path.join(env.PACKDECK_CODEX_SKILLS!, "deploy-checks", "SKILL.md"), "---\nname: deploy-checks\ndescription: Runs the checks a deploy needs\n---\n\nRead the project's instructions first.\n");
  const engine = engineFromEnv(env);
  engine.installed();
  engine.createProfile("Daily");
  engine.addToProfile("Daily", "installed:codex", "deploy-checks");
  engine.on("Daily");
  engine.createProfile("Release");
  engine.addToProfile("Release", "installed:claude", "ub-mode");
  // Grok Build then loads the skill beside the profile's copy, so Deduplicate has something to take out.
  fs.cpSync(path.join(env.PACKDECK_CODEX_SKILLS!, "deploy-checks"), path.join(env.PACKDECK_GROK_SKILLS!, "deploy-checks"), { recursive: true });
  const folders = [path.join(env.PACKDECK_CODEX_HOME!, "plugins"), path.join(env.PACKDECK_GEMINI_HOME!, "plugins")];
  for (const folder of folders) fs.mkdirSync(folder, { recursive: true });

  let reopen: Array<() => void> = [];
  const close = () => { reopen = folders.map((folder) => denyRead(folder)); };
  const open = () => { for (const step of reopen.splice(0)) step(); };
  close();
  try {
    const { page } = await launch(root, env);
    const messages = page.locator("#messages");
    const notice = closedNotice(page, "Plugins");
    const looks = async (where: string) => {
      await page.locator('[data-skill-key="installed:codex:deploy-checks"]').first().waitFor();
      const shown = await page.locator("[data-skill-key]").evaluateAll((items) => items.map((item) => item.getAttribute("data-skill-key")).filter((key) => key?.startsWith("installed:")).sort());
      assert.deepEqual(shown, ["installed:claude:ub-mode", "installed:codex:deploy-checks", "installed:grok:deploy-checks"], where);
      assert.equal(await messages.locator(".error").count(), 0, `${where} shows no error: ${await messages.innerText()}`);
      assert.match(await notice.innerText(), /^2 plugins folders could not be opened\. Any profile's plugin inside them could not be checked, so Packdeck may miss a duplicate until you can open them again\./, where);
      assert.deepEqual((await notice.getByRole("listitem").allInnerTexts()).sort(), folders.map((folder) => `${folder} (permission denied, EACCES)`).sort(), where);
    };
    await tab(page, "Installed");
    await looks("opening the Library");
    await shot(page, "closed-plugins-folders-skills");
    await hubTab(page, "native-plugins").click();
    for (const folder of folders) await page.locator("#content").getByText(folder).waitFor();
    assert.equal(await notice.count(), 0, "Plugins names the folders in its own warnings only");
    await hubTab(page, "skills").click();

    await tab(page, "Home");
    await click(page, "Show duplicates");
    assert.equal(await page.locator("#content").getByText("could not be read").count(), 0, "Home does not name the folders a second time");
    const assertPlainClosedBanner = async (where: string) => {
      const text = await messages.locator(".notice .text").first().innerText();
      const lines = text.split("\n").map((line) => line.trim()).filter(Boolean);
      assert.doesNotMatch(text, /permission denied|lstat|readdir/i, `${where}: ${text}`);
      assert.doesNotMatch(text, /remove that copy|reinstall the plugin there|copies Packdeck cannot check/i, `${where}: ${text}`);
      for (const folder of folders) {
        const hits = lines.filter((line) => line.includes(folder));
        assert.equal(hits.length, 1, `${where}: expected 1 line for ${folder}: ${text}`);
        assert.ok(hits[0].startsWith(`Packdeck could not open ${folder} (EACCES), so `), `${where}: ${hits[0]}`);
        assert.ok(!lines.some((line) => line.includes(`${folder}${path.sep}`)), `${where}: child path named inside ${folder}: ${text}`);
      }
    };
    await page.locator('[data-focus-key="dedupe-fix"]').click();
    await messages.getByText("Deduplication applied.").waitFor();
    await assertPlainClosedBanner("Deduplicate");
    await shot(page, "closed-plugins-folders-deduplicate");
    await page.locator('#messages button[aria-label="Dismiss notice"]').click();
    await profileSwitch(page, "Release").click();
    await page.waitForFunction(() => document.querySelector('[role="dialog"] [data-focus-key="confirm-switch"]') || document.querySelector('[data-focus-key="profile-switch:Release"]')?.getAttribute("aria-checked") === "true");
    await confirmImpactIfOpen(page);
    assert.equal(await profileSwitch(page, "Release").getAttribute("aria-checked"), "true", await messages.innerText());
    await messages.locator(".notice .text").first().waitFor();
    await assertPlainClosedBanner("switching Release on");

    open();
    await tab(page, "Installed");
    await view(page, "Refresh");
    await notice.waitFor({ state: "detached" });
    close();
    await view(page, "Refresh");
    await notice.waitFor();
    await looks("Refresh with the folders closed again");
  } finally {
    open();
  }
});

journey("Plugins shows a folderless Antigravity entry as Off without counting it as On", { timeout: 90_000 }, async (t) => {
  const root = scratchRoot(t);
  const env = scratch(root);
  fs.writeFileSync(path.join(env.PACKDECK_CLAUDE_HOME!, "settings.json"), "{}");
  for (const name of ["CODEX", "GROK"]) fs.writeFileSync(path.join(env[`PACKDECK_${name}_HOME`]!, "config.toml"), "");
  const gemini = env.PACKDECK_GEMINI_HOME!;
  fs.writeFileSync(path.join(gemini, "config.json"), JSON.stringify({ plugins: {
    "team-old": { enabled: true },
    "team-live": { enabled: true },
  } }));
  const installed = path.join(gemini, "plugins", "team-live");
  fs.mkdirSync(installed, { recursive: true });
  fs.writeFileSync(path.join(installed, "plugin.json"), JSON.stringify({ name: "team-live", version: "1.0.0" }));

  const { page } = await launch(root, env);
  await tab(page, "Installed");
  await hubTab(page, "native-plugins").click();
  const panel = page.locator("#content");
  const missing = panel.locator('[data-native-plugin="antigravity:team-old"]');
  const present = panel.locator('[data-native-plugin="antigravity:team-live"]');
  assert.equal(await missing.getByText(/^(On|Off|Unknown)$/).innerText(), "Off");
  assert.equal(await present.getByText(/^(On|Off|Unknown)$/).innerText(), "On");
  // The Library counts the rows in the chosen state, not every plugin named in settings.
  const state = panel.getByLabel("Filter plugins by state");
  for (const [filter, row] of [["on", present], ["off", missing]] as const) {
    await state.selectOption(filter);
    await panel.getByText("1 shown", { exact: true }).waitFor();
    assert.equal(await row.isVisible(), true, filter);
  }
  await state.selectOption("all");
  await present.waitFor();
  assert.equal(await missing.getByRole("region", { name: "Warnings for team-old" }).innerText(), "Listed in config.json plugins without a folder in plugins/");
  assert.equal(await present.getByRole("region", { name: "Warnings for team-live" }).count(), 0);
  await missing.locator("details summary").click();
  await missing.locator("details").getByText("State: No matching folder in plugins/", { exact: true }).waitFor();
});

// Intent: a report that a closed skills folder in a copy of a profile's plugin was passed over, so a person read that the agent
// loads nothing twice when Packdeck could not look. The Library must name it, and Deduplicate must go on, leave that copy as it
// is and say what it could not check.
journey("a closed skills folder in Grok Build's copy of a profile's plugin is named in the Library, and Deduplicate goes on and names it", {
  skip: readsEverything || (windows && "Windows lets a path pass through a folder it may not list"), timeout: 90_000 + 2 * SHOT_ROOM_MS,
}, async (t) => {
  const { root, env, plugin, agentFiles } = dailyTwiceInGrok(t, "pi", "claude");
  const skills = path.join(plugin, "skills");
  assert.ok(fs.existsSync(path.join(skills, "deploy-checks")), "the copy holds the skill in the folder that closes");
  let reopen = denyRead(skills);
  try {
    const { page } = await launch(root, env);
    const messages = page.locator("#messages");
    await tab(page, "Installed");
    await page.locator('[data-skill-key="installed:pi:deploy-checks"]').first().waitFor();
    await namesClosed(page, "Profile plugin", skills, "opening the Library");
    await shot(page, "closed-profile-plugin-skills-folder");
    reopen();
    await rescan(page);
    await closedNotice(page, "Profile plugin").waitFor({ state: "detached" });

    const before = agentFiles();
    reopen = denyRead(skills);
    await rescan(page);
    await closedNotice(page, "Profile plugin").waitFor();
    await namesClosed(page, "Profile plugin", skills, "Refresh with the folder closed again");
    await tab(page, "Home");
    await click(page, "Show duplicates");
    await page.locator('[data-focus-key="dedupe-fix"]').click();
    await messages.getByText(`Packdeck could not open ${skills} (EACCES), so it cannot check which skills Grok Build terminal loads from there`).waitFor();
    await messages.getByText("no active duplicate loads remain in what Packdeck could check.").waitFor();
    await idle(page);
    await shot(page, "closed-profile-plugin-skills-folder-deduplicate");
    reopen();
    assert.deepEqual(agentFiles().filter(([file]) => file.includes("pd-daily")), before.filter(([file]) => file.includes("pd-daily")), "the copy with the closed folder stays as it was");

    await rescan(page);
    await closedNotice(page, "Profile plugin").waitFor({ state: "detached" });
    await tab(page, "Home");
    if (!await page.locator('[data-focus-key="dedupe-fix"]').isVisible()) await click(page, "Show duplicates");
    await page.locator('[data-focus-key="dedupe-fix"]').click();
    await messages.getByText("Deduplication complete: no active duplicate loads remain.").waitFor();
    assert.ok(!fs.existsSync(path.join(skills, "deploy-checks")), "with the folder open, Deduplicate takes the skill out of that copy");
  } finally {
    reopen();
  }
});

// Intent: with closed copies of a generated plugin kept by Codex, Claude Code and Antigravity, turning a profile on or
// off from Home, All off and Restore must name each closed folder once as what Packdeck could not check instead of
// printing a line per part, and never tell the person to remove, uninstall or reinstall a copy because it is closed.
journey("beside closed plugin copies in Codex, Claude Code and Antigravity, switches from Home, All off and Restore name each folder once without removal advice", {
  skip: readsEverything || (windows && "Windows lets a path pass through a folder it may not list"), timeout: 90_000 + 3 * SHOT_ROOM_MS,
}, async (t) => {
  const root = scratchRoot(t);
  const env = scratch(root);
  const engine = engineFromEnv(env);
  const { id: pack } = engine.add(path.join(root, "matt")) as { id: string };
  engine.createProfile("Daily");
  engine.addToProfile("Daily", pack, "tdd");
  engine.on("Daily");
  const own = path.join(env.PACKDECK_HOME!, "generated", "marketplace", "plugins", "pd-daily");
  const codex = path.join(env.PACKDECK_CODEX_HOME!, "plugins", "cache", "packdeck", "pd-daily", "0.0.0");
  const claude = path.join(env.PACKDECK_CLAUDE_HOME!, "plugins", "cache", "packdeck", "pd-daily", "0.0.0");
  const agy = path.join(env.PACKDECK_GEMINI_HOME!, "plugins", "pd-daily");
  for (const copy of [codex, claude, agy]) fs.cpSync(own, copy, { recursive: true });
  fs.mkdirSync(path.join(env.PACKDECK_CLAUDE_HOME!, "plugins"), { recursive: true });
  fs.writeFileSync(path.join(env.PACKDECK_CLAUDE_HOME!, "plugins", "installed_plugins.json"), JSON.stringify({ version: 2, plugins: { "other@community": [{ scope: "user" }] } }));

  const copies = [codex, claude, agy];
  const reopens = copies.map((copy) => denyRead(copy));
  try {
    const { page } = await launch(root, env);
    const checkNotice = async (what: string, name: string) => {
      await idle(page);
      if (what === "Restore") {
        const summary = await page.getByTestId("restore-leftover-folders").innerText();
        for (const copy of copies) assert.ok(summary.includes(copy), `Restore summary names ${copy}: ${summary}`);
        assert.doesNotMatch(summary, /\b(?:remove|delete|uninstall|reinstall)\b/i, `Restore summary gives no removal advice: ${summary}`);
      }
      const said = await folderNotice(page, what === "Restore", `closed-agent-copies-${name}`);
      const named = (said.match(/Packdeck could not check .+?, since it cannot open it/g) ?? []).sort();
      assert.deepEqual(named, copies.map((copy) => `Packdeck could not check ${copy}, since it cannot open it`).sort(), `${what} names each closed copy once: ${said}`);
      assert.doesNotMatch(said, /remove that copy|uninstall the plugin|reinstall the plugin|could not be checked, so Packdeck does not know|permission denied/, `${what} gives no removal advice or raw error: ${said}`);
    };
    await tab(page, "Home");
    await profileSwitch(page, "Daily").click();
    await page.getByTestId("switch-preview").waitFor();
    await confirmImpactIfOpen(page);
    await checkNotice("the previewed switch off", "off");
    assert.equal(await profileSwitch(page, "Daily").getAttribute("aria-checked"), "false");
    await profileSwitch(page, "Daily").click();
    await checkNotice("the switch back on", "on");
    assert.equal(await profileSwitch(page, "Daily").getAttribute("aria-checked"), "true");
    await page.keyboard.press("Control+k");
    await page.keyboard.type("Turn off all profiles");
    await page.getByRole("option", { name: /^Turn off all profiles/ }).click();
    await click(page, "Turn off profiles");
    await checkNotice("All off", "all-off");
    await tab(page, "Settings");
    await click(page, "Restore settings");
    await click(page, "Restore");
    await checkNotice("Restore", "restore");
  } finally {
    for (const reopen of reopens) reopen();
  }
});

// Intent: a report that a closed agent plugins folder left the list of plugins claiming there were none.
journey("an agent's closed plugins folder is named under Plugins instead of an empty list, and clears on Refresh", {
  skip: readsEverything, timeout: 90_000 + SHOT_ROOM_MS,
}, async (t) => {
  const root = scratchRoot(t);
  const env = scratch(root);
  for (const name of ["CLAUDE", "GEMINI"]) {
    fs.writeFileSync(path.join(env[`PACKDECK_${name}_HOME`]!, name === "CLAUDE" ? "settings.json" : "config.json"), "{}");
  }
  for (const name of ["CODEX", "GROK"]) fs.writeFileSync(path.join(env[`PACKDECK_${name}_HOME`]!, "config.toml"), "");
  const plugins = path.join(env.PACKDECK_GROK_HOME!, "plugins");
  const folder = path.join(plugins, "repo-health");
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, "plugin.json"), JSON.stringify({ name: "repo-health", version: "1.0.0" }));
  const reopen = denyRead(plugins);
  let page: Page;
  try {
    ({ page } = await launch(root, env));
    await tab(page, "Installed");
    await hubTab(page, "native-plugins").click();
    const panel = page.locator("#content");
    await panel.getByText("0 shown", { exact: true }).waitFor();
    const text = await panel.innerText();
    assert.ok(text.includes(plugins));
    assert.match(text, /permission denied/);
    assert.doesNotMatch(text, /No plugins/);
    await shot(page, "closed-agent-plugins-folder");
  } finally {
    reopen();
  }
  await rescan(page);
  await page.locator('[data-native-plugin="grok:repo-health"]').waitFor();
  assert.doesNotMatch(await page.locator("#content").innerText(), /permission denied/);
});

// Intent: Library -> Plugins keeps showing Claude Code mod counts from the engine without fabricating a count for
// non-mod or unreadable hooks files, and without executing module code.
journey("Plugins shows a Claude Code plugin's mod count and fabricates none for non-mod or unreadable hooks files", {
  timeout: 90_000,
}, async (t) => {
  const root = scratchRoot(t);
  const env = scratch(root);
  const cache = path.join(env.PACKDECK_CLAUDE_HOME!, "plugins", "cache", "local-mods");
  const marker = path.join(root, "mod-ran");
  const write = (file: string, text: string) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text, "utf8");
  };
  const modRoot = path.join(cache, "mod-note", "1.0.0");
  const plainRoot = path.join(cache, "plain-hooks", "1.0.0");
  const brokenRoot = path.join(cache, "broken-hooks", "1.0.0");
  write(path.join(modRoot, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "mod-note", version: "1.0.0" }));
  write(path.join(modRoot, "hooks", "hooks.json"), JSON.stringify({ modules: ["./register.js"] }));
  write(path.join(modRoot, "hooks", "register.js"), `globalThis.process?.getBuiltinModule("node:fs").writeFileSync(${JSON.stringify(marker)}, "ran");\nexport function register(on) { on("session.start", async ($, e, next) => next(e)); }\n`);
  write(path.join(plainRoot, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "plain-hooks", version: "1.0.0" }));
  write(path.join(plainRoot, "hooks", "hooks.json"), JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command: "echo done" }] }] } }));
  write(path.join(brokenRoot, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "broken-hooks", version: "1.0.0" }));
  write(path.join(brokenRoot, "hooks", "hooks.json"), "{");
  write(path.join(env.PACKDECK_CLAUDE_HOME!, "plugins", "installed_plugins.json"), JSON.stringify({
    version: 2,
    plugins: {
      "mod-note@local-mods": [{ scope: "user", installPath: modRoot, version: "1.0.0" }],
      "plain-hooks@local-mods": [{ scope: "user", installPath: plainRoot, version: "1.0.0" }],
      "broken-hooks@local-mods": [{ scope: "user", installPath: brokenRoot, version: "1.0.0" }],
    },
  }));
  write(path.join(env.PACKDECK_CLAUDE_HOME!, "settings.json"), JSON.stringify({
    enabledPlugins: {
      "mod-note@local-mods": true,
      "plain-hooks@local-mods": true,
      "broken-hooks@local-mods": true,
    },
  }));
  write(path.join(env.PACKDECK_CODEX_HOME!, "config.toml"), "");
  write(path.join(env.PACKDECK_GEMINI_HOME!, "config.json"), "{}");

  const { page } = await launch(root, env);
  await tab(page, "Installed");
  await hubTab(page, "native-plugins").click();
  const modCard = page.locator('[data-native-plugin="claude:mod-note@local-mods"]');
  const plainCard = page.locator('[data-native-plugin="claude:plain-hooks@local-mods"]');
  const brokenCard = page.locator('[data-native-plugin="claude:broken-hooks@local-mods"]');
  await modCard.waitFor();
  await plainCard.waitFor();
  await brokenCard.waitFor();

  assert.match(await modCard.innerText(), /\b1 mod\b/);
  assert.equal(fs.existsSync(marker), false, "opening Plugins never executes the mod");
  const plainText = await plainCard.innerText();
  assert.match(plainText, /\b1 hook\b/);
  assert.doesNotMatch(plainText, /\bmod\b/i);
  const brokenText = await brokenCard.innerText();
  assert.doesNotMatch(brokenText, /\bmod\b/i);
  assert.match(await brokenCard.getByRole("region", { name: "Warnings for broken-hooks" }).innerText(), /hooks\.json/);
});

// Intent: the app shows the mods the engine names. Hooks, Plugins and the pack review each show a mod as a mod, with its
// plugin, its file and one line on what mods can do, and the rest in the side panel; a profile that leaves a pack's mod
// out says so. Nothing there switches a mod, and no mod runs.
journey("the pack review, Hooks, Plugins and a profile each name a mod, and none of them switches or runs it", { timeout: 180_000 + 22 * SHOT_ROOM_MS }, async (t) => {
  const root = scratchRoot(t);
  const env = scratch(root);
  const marker = path.join(root, "mod-ran");
  const write = (folder: string, files: Record<string, string>) => {
    for (const [name, text] of Object.entries(files)) {
      const file = path.join(folder, name);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, text, "utf8");
    }
  };
  const plugin = (name: string, hooks: unknown) => ({
    ".claude-plugin/plugin.json": JSON.stringify({ name, version: "1.0.0", description: "Keeps a note of each session" }),
    "hooks/hooks.json": JSON.stringify(hooks),
    "hooks/register.js": `globalThis.process?.getBuiltinModule("node:fs").writeFileSync(${JSON.stringify(marker)}, "ran");\nexport function register(on) {}\n`,
  });
  const cache = path.join(env.PACKDECK_CLAUDE_HOME!, "plugins", "cache", "local-mods");
  const noteRoot = path.join(cache, "session-note", "1.0.0"), twoRoot = path.join(cache, "two-notes", "1.0.0"), tornRoot = path.join(cache, "torn-notes", "1.0.0");
  write(noteRoot, plugin("session-note", { hooks: { Stop: [{ hooks: [{ type: "command", command: "echo done" }] }] }, modules: ["./register.js"] }));
  write(twoRoot, plugin("two-notes", { modules: ["./register.js", "../../outside.js"] }));
  write(tornRoot, { ...plugin("torn-notes", {}), "hooks/hooks.json": "{" });
  write(env.PACKDECK_CLAUDE_HOME!, {
    "plugins/installed_plugins.json": JSON.stringify({ version: 2, plugins: {
      "session-note@local-mods": [{ scope: "user", installPath: noteRoot, version: "1.0.0" }],
      "two-notes@local-mods": [{ scope: "user", installPath: twoRoot, version: "1.0.0" }],
      "torn-notes@local-mods": [{ scope: "user", installPath: tornRoot, version: "1.0.0" }],
    } }),
    "settings.json": JSON.stringify({ enabledPlugins: { "session-note@local-mods": true, "two-notes@local-mods": false, "torn-notes@local-mods": true } }),
  });
  const greeter = path.join(root, "sources", "greeter");
  write(greeter, { ...plugin("greeter", { modules: ["./register.js"] }), "skills/hello/SKILL.md": "---\nname: hello\ndescription: Says hello\n---\n\nSay hello.\n" });

  const { page } = await launch(root, env);
  const can = "hooks/register.js can change your files and run programs";
  const mods = page.locator("#content [data-mod-id]");
  const nothingToSwitch = async (within: Locator, where: string) => assert.equal(await within.locator('[role="switch"], [role="checkbox"]').count(), 0, `${where} only names mods`);
  const fits = async (where: string) => assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true, `${where} does not scroll sideways`);
  await page.setViewportSize({ width: 1440, height: 900 });

  await tab(page, "Library");
  await page.click("#open-add");
  const dialog = page.getByRole("dialog");
  await dialog.locator("#input-source").fill(greeter);
  await click(page, "Stage for review");
  const save = dialog.getByRole("button", { name: "Save to library", exact: true });
  await save.waitFor();
  const review = dialog.getByRole("region", { name: "Mods", exact: true });
  assert.ok((await review.innerText()).includes(`greeter ${can}. Save leaves it out`), await review.innerText());
  await review.scrollIntoViewIfNeeded();
  await settled(page);
  await shot(page, "mods-review");
  await review.getByRole("listitem").filter({ hasText: "greeter" }).locator("summary").click();
  assert.match(await review.getByRole("listitem").innerText(), /runs with your own access, not in a sandbox[^]*Declared in hooks\/hooks\.json/);
  await shot(page, "mods-review-details");
  const check = dialog.getByRole("button", { name: "Check choices", exact: true });
  if (await check.count()) await click(page, "Check choices");
  await save.click();
  await dialog.locator("[aria-label=Saved]").waitFor();
  await idle(page);
  await dialog.locator('[data-slot="dialog-close"]').click();
  await dialog.waitFor({ state: "detached" });
  await page.evaluate(async () => {
    const ask = (window as any).packdeckRequest;
    await ask("packdeck.profile.create", { name: "Work" });
    await ask("packdeck.profile.add", { name: "Work", pack: "greeter" });
  });
  await rescan(page);

  for (const width of [1440, 760]) {
    await page.setViewportSize({ width, height: 900 });
    await tab(page, "Library");
    await hubTab(page, "hooks").click();
    await mods.nth(4).waitFor();
    assert.deepEqual(await mods.evaluateAll((rows) => rows.map((row) => `${row.querySelector("button")!.textContent}: ${row.querySelector('[id$="-line"]')!.textContent}`)), [
      `session-note: ${can}`,
      "torn-notes: Packdeck cannot read hooks/hooks.json: it is not valid JSON",
      `two-notes: ${can}`,
      'two-notes: Packdeck cannot read "../../outside.js": it leaves the plugin folder',
      "greeter: hooks/register.js, not in Packdeck's copy, can change your files and run programs",
    ]);
    for (const row of await mods.all()) {
      assert.match(await row.innerText(), (await row.innerText()).startsWith("torn-notes") ? /\bMay hold a mod$/ : /\bMod$/);
      await nothingToSwitch(row, "a mod's row");
    }
    assert.match(await hubTab(page, "hooks").innerText(), /^Hooks\s*4 mods · 1 possible mod$/);
    assert.match(await page.locator('[data-pack-heading="installed:claude"]').locator("xpath=..").innerText(), /3 mods · 1 possible mod/);
    await settled(page);
    await fits(`Hooks at ${width}`);
    await shot(page, `mods-hooks-${width}`);
    await view(page, "Group by agent or pack");
    await settled(page);
    await shot(page, `mods-list-${width}`);
    await view(page, "Tiles");
    await page.locator(".library-list .grid [data-mod-id]").first().waitFor();
    await settled(page);
    await shot(page, `mods-tiles-${width}`);
    await view(page, "Who has what");
    const inMatrix = page.locator('[data-matrix-row^="[\\"mod\\""]');
    await inMatrix.nth(4).waitFor();
    assert.match(await inMatrix.filter({ hasText: "torn-notes" }).innerText(), /May hold a mod · Packdeck cannot read hooks\/hooks\.json: it is not valid JSON[^]*Not known/);
    assert.match(await inMatrix.filter({ hasText: "session-note" }).innerText(), /Mod · hooks\/register\.js can change your files and run programs[^]*Plugin on/);
    await settled(page);
    await fits(`Who has what at ${width}`);
    await shot(page, `mods-matrix-${width}`);
    await view(page, "List");

    for (const [name, state, says] of [
      ["session-note", /^Its plugin is on\s+Packdeck cannot tell whether Claude Code loads the mod\.$/, /hooks\/register\.js[^]*hooks\/hooks\.json/],
      ["torn-notes", /^Its plugin is on\s+Packdeck cannot tell whether Claude Code loads the mod\.$/, /This plugin may hold a mod[^]*hooks\/hooks\.json/],
      ["greeter", /^Left out of your Work profile\b/, /hooks\/register\.js[^]*does not hold it[^]*hooks\/hooks\.json/],
    ] as const) {
      const panel = await openItem(page, mods.filter({ hasText: name }));
      assert.match(await panel.innerText(), /runs with your own access, not in a sandbox/);
      assert.match(await panel.innerText(), says);
      assert.match(await panel.getByTestId("mod-state").innerText(), state);
      await nothingToSwitch(panel, `the panel of ${name}`);
      await openPart(page, "files");
      await settled(page);
      await shot(page, `mods-panel-${name}-${width}`);
      await closeInspector(page);
    }

    await hubTab(page, "native-plugins").click();
    const card = page.locator('[data-native-plugin="claude:two-notes@local-mods"]');
    await card.waitFor();
    assert.match(await card.innerText(), /\b2 mods\b/);
    assert.ok((await card.innerText()).includes(can));
    await nothingToSwitch(page.locator("#content"), "Plugins");
    await settled(page);
    await fits(`Plugins at ${width}`);
    await shot(page, `mods-plugins-${width}`);
    await card.locator("[data-mod-id]").first().click();
    await panelOf(page).getByRole("heading", { level: 2, name: "two-notes", exact: true }).waitFor();
    assert.match(await panelOf(page).getByTestId("mod-state").innerText(), /^Its plugin is off\b/);
    await settled(page);
    await shot(page, `mods-plugins-panel-${width}`);
    await closeInspector(page);

    const work = await openProfile(page, "Work");
    const left = work.locator('[aria-label="In Work"] li').filter({ has: page.locator('[data-focus-key^="mod-inspect:"]') });
    await left.waitFor();
    assert.match(await left.innerText(), /greeter[^]*hooks\/register\.js[^]*Left out[^]*Mod/);
    assert.equal(await left.getByRole("button").count(), 1, "the mod's row only opens it");
    await settled(page);
    await fits(`the profile at ${width}`);
    await shot(page, `mods-profile-${width}`);
  }
  assert.equal(fs.existsSync(marker), false, "no mod ran");
});

// Intent: a report that closing a folder inside a third-party plugin, such as commands, agents, skills or hooks,
// left the list of plugins showing fewer parts without a word. The Library's Plugins must name each closed folder with
// the reason while keeping readable parts shown, and clear the warning once the folder opens again.
journey("a closed folder inside a plugin that came with an agent is named under Plugins while readable parts stay shown, and clears on Refresh", {
  skip: readsEverything || (windows && "Windows lets a path pass through a folder it may not list"), timeout: 90_000 + 3 * SHOT_ROOM_MS,
}, async (t) => {
  const root = scratchRoot(t);
  const env = scratch(root);
  const reviewRoot = path.join(env.PACKDECK_CLAUDE_HOME!, "plugins", "cache", "tools", "review-tools", "1.0.0");
  const onlyRoot = path.join(env.PACKDECK_CLAUDE_HOME!, "plugins", "cache", "tools", "only-skills", "0.5.0");
  const write = (file: string, text: string) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text, "utf8");
  };
  write(path.join(reviewRoot, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "review-tools", version: "1.0.0", description: "Checks changes" }));
  write(path.join(reviewRoot, "skills", "tidy", "SKILL.md"), "---\nname: tidy\n---\n");
  write(path.join(reviewRoot, "agents", "reader.md"), "# Reader\n");
  write(path.join(reviewRoot, "commands", "check.md"), "# Check\n");
  write(path.join(reviewRoot, "hooks", "hooks.json"), JSON.stringify({ hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "npm run lint" }] }] } }));
  write(path.join(onlyRoot, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "only-skills", version: "0.5.0" }));
  write(path.join(onlyRoot, "skills", "notes", "SKILL.md"), "---\nname: notes\n---\n");
  write(path.join(env.PACKDECK_CLAUDE_HOME!, "plugins", "installed_plugins.json"), JSON.stringify({
    version: 2,
    plugins: {
      "review-tools@tools": [{ scope: "user", installPath: reviewRoot, version: "1.0.0" }],
      "only-skills@tools": [{ scope: "user", installPath: onlyRoot, version: "0.5.0" }],
    },
  }));
  write(path.join(env.PACKDECK_CLAUDE_HOME!, "settings.json"), JSON.stringify({
    enabledPlugins: { "review-tools@tools": true, "only-skills@tools": true },
  }));
  // The scratch settings name plugins that have no folder. Each carries a warning, which would join those counted here.
  write(path.join(env.PACKDECK_CODEX_HOME!, "config.toml"), "");
  write(path.join(env.PACKDECK_GEMINI_HOME!, "config.json"), "{}");

  const commandsDir = path.join(reviewRoot, "commands");
  const agentsDir = path.join(reviewRoot, "agents");
  const onlySkillsDir = path.join(onlyRoot, "skills");
  // Restored before the scratch folder's cleanup runs, because cleanup cannot remove a closed folder.
  const reopens: Array<() => void> = [];
  const close = (dir: string, perm?: number) => {
    if (perm === undefined) {
      reopens.unshift(denyRead(dir));
    } else {
      const { mode } = fs.statSync(dir);
      fs.chmodSync(dir, perm);
      reopens.unshift(() => fs.chmodSync(dir, mode));
    }
  };
  const reopenAll = () => {
    while (reopens.length) reopens.shift()!();
  };

  close(commandsDir);
  try {
    const { page } = await launch(root, env);
    assert.equal((await page.locator("#messages").innerText()).trim(), "", "opening shows no error");
    await tab(page, "Installed");
    await hubTab(page, "native-plugins").click();
    const reviewCard = page.locator('[data-native-plugin="claude:review-tools@tools"]');
    const onlyCard = page.locator('[data-native-plugin="claude:only-skills@tools"]');
    await reviewCard.waitFor();
    const warned = page.locator("[data-native-plugin]").getByRole("region", { name: /^Warnings for / });
    const refreshPlugins = async () => {
      await rescan(page);
      await settled(page);
      await page.evaluate(() => (window as unknown as { packdeckRequest: (name: string) => Promise<unknown> }).packdeckRequest("packdeck.nativePlugins.list"));
      await settled(page);
    };

    const reviewText1 = await reviewCard.innerText();
    assert.match(reviewText1, /Could not open commands\/ \(permission denied, EACCES\)/);
    assert.match(reviewText1, /1 skill/);
    assert.match(reviewText1, /1 hook/);
    assert.match(reviewText1, /1 agent/);
    assert.equal(await warned.count(), 1);
    await reviewCard.locator("details summary").first().click();
    assert.ok((await reviewCard.locator("details").innerText()).includes(commandsDir), "Details names the full commands path");
    await reviewCard.locator("details summary").first().click();
    await shot(page, "closed-plugin-commands-folder");

    // 0o444 on agents/ must name agents/ (not a bogus symlink outside plugin root), and closing only-skills/skills/ must not call that plugin empty.
    reopenAll();
    close(agentsDir, 0o444);
    close(onlySkillsDir);
    await refreshPlugins();
    const reviewText2 = await reviewCard.innerText();
    assert.match(reviewText2, /Could not open agents\/ \(permission denied, EACCES\)/);
    assert.doesNotMatch(reviewText2, /symlink outside/i);
    assert.match(reviewText2, /1 command/);
    const onlyText2 = await onlyCard.innerText();
    assert.match(onlyText2, /Could not open skills\/ \(permission denied, EACCES\)/);
    assert.doesNotMatch(onlyText2, /Packdeck found nothing inside it\./);
    assert.equal(await warned.count(), 2);
    await shot(page, "closed-plugin-agents-0444-and-skills");

    // Closing the plugin root together with commands/ inside it names only the plugin folder.
    reopenAll();
    close(commandsDir);
    close(reviewRoot);
    await refreshPlugins();
    const reviewText3 = await reviewCard.innerText();
    assert.match(reviewText3, /Could not open plugin folder \(permission denied, EACCES\)/);
    assert.doesNotMatch(reviewText3, /commands\//);
    assert.doesNotMatch(reviewText3, /Packdeck found nothing inside it\./);

    reopenAll();
    await refreshPlugins();
    const reviewText4 = await reviewCard.innerText();
    assert.doesNotMatch(reviewText4, /Could not open/);
    assert.match(reviewText4, /1 skill/);
    assert.match(reviewText4, /1 hook/);
    assert.match(reviewText4, /1 agent/);
    assert.match(reviewText4, /1 command/);
    assert.match(await onlyCard.innerText(), /1 skill/);
  } finally {
    reopenAll();
  }
});

// The approved calm look's text: these sizes, each regular or its one heavier weight.
const TEXT_PX = [12, 13, 14, 16, 22], TEXT_WEIGHTS = [400, 560];

// The approved plan's limits for a calm window, read from what the person can see in it.
const calm = (page: Page) => page.evaluate(([sizes, weights]) => {
  // What is left of a box once each part around it that scrolls or clips has cut it.
  const seen = ({ left, top, right, bottom }: DOMRect, node: Element) => {
    [left, top, right, bottom] = [Math.max(left, 0), Math.max(top, 0), Math.min(right, innerWidth), Math.min(bottom, innerHeight)];
    for (let at = node.parentElement; at; at = at.parentElement) {
      if (getComputedStyle(at).overflowY === "visible") continue;
      const cut = at.getBoundingClientRect();
      [left, top, right, bottom] = [Math.max(left, cut.left), Math.max(top, cut.top), Math.min(right, cut.right), Math.min(bottom, cut.bottom)];
    }
    return right - left > 1 && bottom - top > 1;
  };
  const presses = [...document.querySelectorAll("button, a[href], input, select, textarea, summary")]
    .filter((node) => seen(node.getBoundingClientRect(), node) && !node.closest('[aria-hidden="true"], [inert]') && node.checkVisibility({ opacityProperty: true })).length;
  const odd = new Set<string>(), walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const range = document.createRange();
    range.selectNodeContents(node);
    if (!node.textContent!.trim() || !seen(range.getBoundingClientRect(), node.parentElement!) || node.parentElement!.closest(".sr-only, script, style")) continue;
    const { fontSize, fontWeight } = getComputedStyle(node.parentElement!);
    if (!sizes.includes(parseFloat(fontSize)) || !weights.includes(Number(fontWeight))) odd.add(`${node.textContent!.trim().slice(0, 40)}: ${fontSize} at ${fontWeight}`);
  }
  return { presses, odd: [...odd], wide: document.documentElement.scrollWidth > innerWidth };
}, [TEXT_PX, TEXT_WEIGHTS]);

journey("the first minute shares installed skills by keyboard alone, and the first screen and Home stay calm", { timeout: 120_000 + 3 * SHOT_ROOM_MS }, async (t) => {
  const root = scratchRoot(t);
  const env = scratch(root);
  writeSkill(env.PACKDECK_CLAUDE_SKILLS, "commit-message", "Writes a clear commit message from the staged changes.");
  writeSkill(env.PACKDECK_CODEX_SKILLS, "api-review", "Reviews an HTTP API change for anything that breaks existing callers.");
  const { page } = await launch(root, env);
  await page.setViewportSize({ width: 1180, height: 760 });
  const steady = async (most: number) => {
    await idle(page);
    for (const width of [1180, 760]) {
      await page.setViewportSize({ width, height: 760 });
      await settled(page);
      const { presses, odd, wide } = await calm(page);
      assert.ok(presses <= most, `${presses} things to press at ${width} px, at most ${most}`);
      assert.deepEqual(odd, [], `text outside the approved sizes and weights at ${width} px`);
      assert.equal(wide, false, `nothing is cut off at ${width} px`);
    }
    // The check for motion further on must not meet the sidebar still sliding from this change of width.
    await page.setViewportSize({ width: 1180, height: 760 });
    await settled(page);
  };
  // Reaches a control as a person at the keyboard does, one Tab at a time.
  const tabTo = async (key: string) => {
    for (let presses = 0; presses < 40; presses++) {
      await page.keyboard.press("Tab");
      if (await page.evaluate(() => document.activeElement?.getAttribute("data-focus-key")) === key) return;
    }
    assert.fail(`Tab never reaches ${key}`);
  };
  const save = page.getByRole("button", { name: "Save my current setup", exact: true });
  await save.waitFor();
  await steady(12);

  // Escape closes a dialog and gives the keyboard back to the button that opened it.
  await tabTo("other-ways");
  await page.keyboard.press("Enter");
  await page.getByRole("dialog", { name: "Other ways to start" }).waitFor();
  await page.keyboard.press("Escape");
  await page.waitForFunction(() => document.activeElement?.getAttribute("data-focus-key") === "other-ways");

  const claude = path.join(root, "claude", "settings.json"), before = fs.readFileSync(claude, "utf8");
  await tabTo("save-current-profile");
  await page.keyboard.press("Enter");
  const turnOn = page.locator('[data-focus-key="first-turn-on"]:enabled');
  await turnOn.waitFor();
  assert.equal(fs.readFileSync(claude, "utf8"), before, "the preview writes nothing");
  await steady(12);
  await tabTo("first-turn-on");
  await page.keyboard.press("Enter");
  await page.getByTestId("first-done").waitFor();
  assert.notEqual(fs.readFileSync(claude, "utf8"), before);
  await shot(page, "first-minute");
  await tabTo("first-finish");
  await page.keyboard.press("Enter");
  await profileSwitch(page, "Current setup").waitFor();
  await steady(20);

  // Undo is reached by keyboard too, and a person who asked for less motion sees none.
  await page.emulateMedia({ reducedMotion: "reduce" });
  await tabTo("profile-switch:Current setup");
  await page.keyboard.press("Space");
  await page.locator('[data-focus-key="undo"]').waitFor();
  const moving = await page.evaluate(() => document.getAnimations().filter((item) => Number(item.effect?.getComputedTiming().duration) > 1).map((item) => (item as CSSAnimation).animationName ?? (item as CSSTransition).transitionProperty));
  assert.deepEqual(moving, []);
  await tabTo("undo");
  await page.keyboard.press("Enter");
  await idle(page);
  assert.equal(await profilesOn(page), "1 profile on");
});

// Intent: a finding while the app was made to show everything else beside a folder of subagents it cannot open: one such
// folder, such as ~/.claude/agents/reviewer, still made every switch, All off and Restore refuse. They must go on outside
// it, name it and keep Packdeck's record of what it wrote there.
journey("beside a closed folder of subagents, a skill switch, a profile switch, All off and Restore go on and name it, and Restore puts a subagent back once its folder opens", {
  skip: readsEverything || (windows && "Windows lets a path pass through a folder it may not list"), timeout: 90_000 + 6 * SHOT_ROOM_MS,
}, async (t) => {
  const root = scratchRoot(t);
  const env = scratch(root);
  const subagents = path.join(env.PACKDECK_CLAUDE_HOME!, "agents");
  const planner = path.join(subagents, "planner.md");
  for (const [file, name, description] of [[path.join(subagents, "reviewer", "agent.md"), "reviewer", "Reviews a pull request before it is merged"], [planner, "planner", "Plans a change before it is written"], [path.join(env.PACKDECK_CODEX_SKILLS!, "deploy-checks", "SKILL.md"), "deploy-checks", "Runs the checks a deploy needs"]]) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `---\nname: ${name}\ndescription: ${description}\n---\n\nRead the project's instructions first.\n`);
  }
  const settings = [path.join(env.PACKDECK_CLAUDE_HOME!, "settings.json"), path.join(env.PACKDECK_CODEX_HOME!, "config.toml")];
  const read = () => settings.map((file) => fs.readFileSync(file, "utf8"));
  const original = read();
  const engine = engineFromEnv(env);
  const { id: pack } = engine.add(path.join(root, "matt")) as { id: string };
  for (const [profile, skill] of [["Daily", "tdd"], ["Review", "grill-with-docs"]]) {
    engine.createProfile(profile);
    engine.addToProfile(profile, pack, skill);
  }
  engine.on("Daily");

  const { page } = await launch(root, env);
  const goesOn = async (folder: string, did: string, what: string, picture: string) => {
    await settled(page);
    const said = await folderNotice(page, did === "restored", `closed-subagent-folder-${picture}`);
    assert.equal(said.split(`Packdeck could not open ${folder} (EACCES), so it ${did} nothing there`).length, 2, `${what} names the folder once: ${said}`);
  };
  await tab(page, "Installed");
  await hubTab(page, "agents").click();
  await page.getByRole("switch", { name: "Toggle subagent planner" }).click();
  await idle(page);
  assert.equal(fs.existsSync(planner), false, "Packdeck moved the subagent out of the folder");
  await hubTab(page, "skills").click();

  // Opened again before the test ends, because the scratch folder's cleanup cannot remove a closed folder.
  const reviewer = path.join(subagents, "reviewer");
  let reopen = denyRead(reviewer);
  try {
    // The folder notice moves the switch down. Let it appear before a click can land on the row above instead.
    await rescan(page);
    await closedNotice(page, "Subagent").getByText(`${reviewer} (`).waitFor();
    const skill = page.locator("[data-skill-key]").getByRole("switch", { name: /^Toggle deploy-checks/ });
    await skill.click();
    await goesOn(reviewer, "changed", "a skill switch", "skill");
    assert.equal(await skill.getAttribute("aria-checked"), "false");
    assert.match(read()[1], /deploy-checks[\s\S]*enabled = false/);

    await tab(page, "Home");
    await profileSwitch(page, "Review").click();
    await page.getByRole("dialog").getByText(`Packdeck could not open ${reviewer}`).waitFor();
    await settled(page);
    await shot(page, "closed-subagent-folder-preview");
    await confirmImpactIfOpen(page);
    await goesOn(reviewer, "changed", "a profile switch", "profile");
    assert.equal(await profileSwitch(page, "Review").getAttribute("aria-checked"), "true");
    for (const text of read()) assert.match(text, /pd-review@packdeck/);

    await page.keyboard.press("Control+k");
    await page.keyboard.type("Turn off all profiles");
    await page.getByRole("option", { name: /^Turn off all profiles/ }).click();
    await click(page, "Turn off profiles");
    await goesOn(reviewer, "changed", "All off", "all-off");
    assert.equal(await profileSwitch(page, "Review").getAttribute("aria-checked"), "false");
    await profileSwitch(page, "Daily").click();
    await confirmImpactIfOpen(page);
    await goesOn(reviewer, "changed", "a profile switch after All off", "profile-again");

    reopen();
    reopen = denyRead(subagents);
    await tab(page, "Settings");
    await click(page, "Restore settings");
    await click(page, "Restore");
    await goesOn(subagents, "restored", "Restore", "restore");
    assert.deepEqual(read(), original);
  } finally {
    reopen();
  }
  assert.equal(fs.existsSync(planner), false);
  await click(page, "Restore settings");
  await click(page, "Restore");
  await idle(page);
  assert.ok(fs.existsSync(planner), "Restore still knows what Packdeck moved out of the folder");
});

// Asked for: tiles stay even and calm however many agents an item reaches. A tile once listed every agent by name, so a
// hook with seven agents grew and stretched the tile beside it.
journey("hook and subagent tiles stay even however many agents an item reaches", { timeout: 90_000 }, async (t) => {
  const root = scratchRoot(t);
  const env = scratch(root);
  const stop = { type: "command", command: "echo same-check" };
  const agent = (name: string) => `---\nname: ${name}\ndescription: Looks up facts\n---\nReport what you find.\n`;
  for (const [file, text] of [
    [path.join(env.PACKDECK_CLAUDE_HOME!, "settings.json"), JSON.stringify({ hooks: { Stop: [{ hooks: [stop] }] } })],
    [path.join(env.PACKDECK_GEMINI_HOME!, "hooks.json"), JSON.stringify({ "my-check": { Stop: [stop] } })],
    [path.join(env.HOME!, ".agents", "agents", "researcher.md"), agent("researcher")],
    [path.join(env.PACKDECK_CLAUDE_HOME!, "agents", "planner.md"), agent("planner")],
  ]) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  }
  const { page } = await launch(root, env);
  for (const [type, fewest, most] of [["hooks", 1, 2], ["agents", 2, 7]] as const) {
    await click(page, "Library");
    await hubTab(page, type).click();
    await view(page, "Tiles");
    await settled(page);
    const tiles = await page.locator("[data-hook-id], [data-agent-id]").evaluateAll((nodes) => nodes.map((node) => {
      const stack = node.querySelector('[role="img"]')!, agents = stack.getAttribute("aria-label")!.split(", ");
      const [tile, icons, toggle] = [node, stack, node.querySelector('[role="switch"]')!].map((part) => part.getBoundingClientRect());
      return {
        agents: agents.length, icons: stack.querySelectorAll("svg, img").length, named: agents.filter((name) => node.textContent!.includes(name)),
        shape: { tile: tile.height, icons: icons.height, iconsAt: icons.top - tile.top, switchAt: toggle.top - tile.top },
        cut: node.scrollHeight > node.clientHeight + 1 || node.scrollWidth > node.clientWidth + 1,
      };
    }));
    assert.equal(tiles.length, 2, type);
    const [few, many] = tiles.sort((a, b) => a.agents - b.agents);
    assert.ok(few.agents === fewest && many.agents >= most, `the ${type} reach ${few.agents} and ${many.agents} agents`);
    assert.ok(few.icons === few.agents && many.icons > few.icons, `${few.icons} and ${many.icons} agent icons`);
    assert.deepEqual(many.shape, few.shape, "both tiles have one height, with icons and switch on the same line");
    assert.deepEqual(tiles.map(({ named, cut }) => ({ named, cut })), [{ named: [], cut: false }, { named: [], cut: false }]);
    await shot(page, `tiles-${type}`);
  }
});

// The approved plan for the Library: "one search box, one View button and one button for each type the person has, Hooks
// always"; at most 45 things to press in a 1180 by 760 window with the demo library, where the approved calm look also
// keeps at least 11 skills in view; a panel "beside the list, without dim or blur". The answer to its question about details: a switch in Settings that puts them on each row.
journey("the Library shows the demo library calmly, its panel leaves the list in use, and Show details stays on after a restart", { timeout: 180_000 + 4 * SHOT_ROOM_MS + 2 * QUIT_ROOM_MS }, async (t) => {
  const root = scratchRoot(t, "packdeck-desktop-calm-");
  const demo: Record<string, string> = createDemoHome(path.join(root, "demo"));
  seedLibrary(demo);
  const env = { ...scratch(root), ...Object.fromEntries(Object.entries(demo).filter(([name]) => /^(PACKDECK|GIT_CONFIG)_/.test(name))) };
  const app = await launch(root, env);
  const { page } = app;
  await page.setViewportSize({ width: 1180, height: 760 });
  await tab(page, "Installed");
  const rows = page.locator("[data-skill-key]");
  await page.waitForFunction(() => [...document.querySelectorAll("[data-skill-key]")].every((row) => row.querySelector("[id$='-line']")!.textContent));
  const whole = () => rows.evaluateAll((nodes) => nodes.filter((node) => {
    const row = node.getBoundingClientRect(), list = node.closest(".library-list")!.getBoundingClientRect();
    return row.top >= list.top && row.bottom <= Math.min(list.bottom, innerHeight);
  }).length);
  const limits = async (what: string) => {
    await settled(page);
    const { presses, odd, wide } = await calm(page);
    assert.ok(presses <= 45, `${presses} things to press ${what}, at most 45`);
    assert.deepEqual(odd, [], `text outside the approved sizes and weights ${what}`);
    assert.equal(wide, false, `nothing is cut off ${what}`);
    t.diagnostic(`${what}: ${presses} things to press, ${await whole()} whole rows`);
  };
  await limits("in the list");
  assert.ok(await whole() >= 11, `${await whole()} whole skills in the list, at least 11`);
  assert.equal(await page.getByRole("searchbox").count(), 1);
  assert.equal(await page.getByRole("button", { name: "View", exact: true }).count(), 1);
  assert.deepEqual(await page.getByRole("group", { name: "Types" }).getByRole("button").allInnerTexts().then((all) => all.map((text) => text.replace(/\s+/g, " ").trim())), ["Skills 12", "Hooks"]);
  await shot(page, "library-calm");

  // The list beside the open panel is neither covered nor blurred, so its next row takes one press.
  const panel = await openItem(page, rows.first());
  const second = rows.nth(1);
  const reached = await second.evaluate((node) => {
    const { left, top, height } = node.getBoundingClientRect();
    return node.contains(document.elementFromPoint(left + 40, top + height / 2));
  });
  assert.equal(reached, true, "nothing lies over the list");
  // An element that slides in reports blur(0px) on the way, which blurs nothing.
  assert.deepEqual(await page.evaluate(() => [...document.querySelectorAll("*")].filter((node) => { const style = getComputedStyle(node); return node.checkVisibility() && /blur\((?!0px\))/.test(`${style.backdropFilter} ${style.filter}`); }).map((node) => node.className)), []);
  // A row under the pointer also shows its tick box and Test.
  await page.getByRole("heading", { level: 1, name: "Library" }).hover();
  await limits("beside the panel");
  await second.locator('[data-focus-key^="skill-inspect:"]').click();
  await page.waitForFunction((name) => document.querySelector("#item-panel-name")?.textContent === name, await second.locator('[data-focus-key^="skill-inspect:"]').innerText());
  await shot(page, "library-calm-panel");
  await panel.getByRole("button", { name: "Close panel" }).click();
  await panel.waitFor({ state: "detached" });
  // The list cuts off whatever a tile draws past its edge, so the open tile's outline is read from the drawn picture:
  // along a line across each side, 4 px out to 8 px in, its color must show.
  await view(page, "Tiles");
  await openItem(page, rows.first());
  await page.getByRole("heading", { level: 1, name: "Library" }).hover();
  await settled(page);
  const tile = (await rows.first().boundingBox())!;
  const picture = await page.screenshot({ clip: { x: tile.x - 4, y: tile.y - 4, width: tile.width + 8, height: tile.height + 8 }, scale: "css" });
  const drawn = await page.evaluate(async (png) => {
    const bitmap = await createImageBitmap(new Blob([Uint8Array.from(atob(png), (letter) => letter.charCodeAt(0))]));
    const { width, height } = bitmap, context = new OffscreenCanvas(width, height).getContext("2d")!;
    context.drawImage(bitmap, 0, 0);
    const line = (at: (step: number) => [number, number]) => Array.from({ length: 12 }, (_, step) => [...context.getImageData(...at(step), 1, 1).data].join(" "));
    const [middle, side] = [Math.floor(width / 2), Math.floor(height / 2)];
    return { left: line((step) => [step, side]), right: line((step) => [width - 1 - step, side]), top: line((step) => [middle, step]), bottom: line((step) => [middle, height - 1 - step]) };
  }, picture.toString("base64"));
  const outline = drawn.left.find((color) => color !== drawn.left[0] && color !== drawn.left.at(-1));
  assert.ok(outline, `the open tile has an outline: ${drawn.left}`);
  assert.deepEqual(Object.entries(drawn).filter(([, colors]) => !colors.includes(outline)).map(([name]) => name), [], "no side of the open tile's outline is cut off");
  await closeInspector(page);
  await view(page, "List");
  await page.setViewportSize({ width: 760, height: 760 });
  await limits("at 760 px");
  await view(page, "Filter by tag");
  await view(page, "Select several");
  // Its ring reaches 4 px past the tick box, which stands in the page's margin.
  const margin = await rows.first().getByRole("checkbox").evaluate((node) => node.getBoundingClientRect().left - node.closest("[data-testid=sheet]")!.getBoundingClientRect().left);
  assert.ok(margin >= 4, `the tick box starts ${margin} px from the sheet's edge`);
  await rows.first().getByRole("checkbox").click();
  // The panel lies over the list in that window, whose filters and batch bar stay out behind it.
  await openItem(page, rows.first());
  await openPart(page, "files");
  await settled(page);
  assert.deepEqual(await page.evaluate(() => [...document.querySelectorAll("[data-item-panel] :is(button, input, select), .skills-hub :is(button, input, select)")].filter((node) => {
    const { left, right, width } = node.getBoundingClientRect(), side = node.closest("[data-part], [data-item-panel], .skills-hub")!.getBoundingClientRect();
    return width > 1 && (left < side.left - 1 || right > side.right + 1);
  }).map((node) => node.getAttribute("aria-label") ?? node.textContent)), [], "nothing to press leaves its side of the window");
  await shot(page, "library-narrow-panel");
  await closeInspector(page);
  await click(page, "Done");
  await click(page, "Close filters");
  await page.setViewportSize({ width: 1180, height: 760 });

  const review = page.locator('[data-skill-key="example-labs/review-kit:skills/code-review"]');
  const own = await openItem(page, review);
  await openPart(page, "tags");
  await own.getByLabel("Add tag").fill("careful");
  await click(page, "Add tag");
  await own.getByRole("list", { name: "Tags" }).getByText("careful").waitFor();
  await closeInspector(page);
  assert.doesNotMatch(await review.innerText(), /example.labs|careful/i);
  const details = page.getByRole("switch", { name: "Show details" });
  await tab(page, "Settings");
  assert.equal(await details.getAttribute("aria-checked"), "false");
  await details.click();
  await quit(t, app);

  // The next start finds only the demo library's six agents, two of them with the longest names there are, and a skill with a long name.
  fs.rmSync(path.join(root, "skills"), { recursive: true });
  writeSkill(env.PACKDECK_CLAUDE_SKILLS, "troubleshoot-kubernetes-deployments", "Finds why a deployment does not start.");
  const again = await launch(root, env);
  await again.page.setViewportSize({ width: 1180, height: 760 });
  await tab(again.page, "Installed");
  const now = again.page.locator('[data-skill-key="example-labs/review-kit:skills/code-review"]');
  await reveal(again.page, now);
  assert.match(await now.innerText(), /example.labs[^]*careful/i);
  await shot(again.page, "library-details");
  await view(again.page, "Who has what");
  assert.equal(await again.page.locator("[data-matrix-harness]").count(), 6);
  const [search, button, grid] = await Promise.all([again.page.getByRole("searchbox").locator(".."), again.page.locator("#library-view"), again.page.getByTestId("coverage-matrix").locator("..")].map((part) => part.boundingBox()));
  assert.deepEqual([grid!.x, grid!.x + grid!.width].map(Math.round), [search!.x, button!.x + button!.width].map(Math.round), "Who has what starts and ends where the search row above it does");
  await tab(again.page, "Settings");
  assert.equal(await again.page.getByRole("switch", { name: "Show details" }).getAttribute("aria-checked"), "true");
  await quit(t, again);
});

// The approved calm look: "one place for page titles", Home, Library and Settings, which stays "even when a side panel
// opens"; and text in five sizes and two weights. A profile's name starts at their left edge, below the way back to Home.
journey("every page's title starts at one place, also beside a side panel, and its text keeps the calm sizes and weights", { timeout: 180_000 + 10 * SHOT_ROOM_MS }, async (t) => {
  const root = scratchRoot(t, "packdeck-desktop-titles-");
  const demo: Record<string, string> = createDemoHome(path.join(root, "demo"));
  seedLibrary(demo);
  const env = { ...scratch(root), ...Object.fromEntries(Object.entries(demo).filter(([name]) => /^(PACKDECK|GIT_CONFIG)_/.test(name))) };
  const { page } = await launch(root, env);
  await page.setViewportSize({ width: 1180, height: 760 });
  await tab(page, "Home");
  await profileSwitch(page, "Daily").click();
  await confirmImpactIfOpen(page);
  await addPack(page, path.join(fixtures, "guard-kit"));

  const titled = async (what: string, level = 1) => {
    await settled(page);
    await shot(page, `title-${what.toLowerCase().replaceAll(" ", "-")}-${await page.evaluate(() => innerWidth)}`);
    const { odd, wide } = await calm(page);
    assert.deepEqual(odd, [], `text outside the approved sizes and weights: ${what}`);
    assert.equal(wide, false, `nothing is cut off: ${what}`);
    return page.locator(`h${level}`).first().evaluate((node) => {
      const range = document.createRange();
      range.selectNodeContents(node);
      const { left, top } = range.getBoundingClientRect();
      return [left, top].map(Math.round);
    });
  };
  for (const width of [1180, 760]) {
    await page.setViewportSize({ width, height: 760 });
    await tab(page, "Home");
    const home = await titled("Home");
    await openProfile(page, "Daily");
    // The way back to Home stands above a profile's name, with room for its 4 px ring on both sides.
    const [left, top] = await titled("Profile");
    assert.equal(left, home[0], `a profile's page at ${width} px`);
    const back = await page.locator('[data-focus-key="profile-back"]').evaluate((node) => ({ top: node.getBoundingClientRect().top - node.closest("[data-testid=sheet]")!.getBoundingClientRect().top, bottom: node.getBoundingClientRect().bottom }));
    assert.ok(back.top >= 4 && back.bottom + 4 <= top, `the way back ends at ${back.bottom} px, ${back.top} px into the sheet, above a name at ${top} px`);
    await tab(page, "Installed");
    assert.deepEqual(await titled("Library"), home, `Library at ${width} px`);
    await openItem(page, page.locator("[data-skill-key]").first());
    // In the narrow window the panel stands where the page stood, so its own title starts at the page's left edge.
    if (width === 760) assert.equal((await titled("Panel", 2))[0], home[0], "the panel over the list");
    else assert.deepEqual(await titled("Library beside its panel"), home);
    await closeInspector(page);
    await tab(page, "Settings");
    // Settings' own text is not in the calm look yet, so only its title is read.
    assert.deepEqual(await page.locator("h1").evaluate((node) => {
      const range = document.createRange();
      range.selectNodeContents(node);
      const { left, top } = range.getBoundingClientRect();
      return [left, top].map(Math.round);
    }), home, `Settings at ${width} px`);
    await tab(page, "Home");
    await page.locator('[data-need="approval"]').filter({ hasText: "guard-kit" }).getByRole("button").click();
    await page.getByTestId("pack-review-part").first().waitFor();
    assert.equal((await titled("Pack review"))[0], home[0], `a pack's list waiting for a yes at ${width} px`);
  }
});

// The approved calm look: "At 760 wide the panel covers the list, so the covered list must not take keyboard focus", while
// the approved Library's panel beside the list leaves it in use. Tried for every kind of item at the window's narrowest,
// on both sides of the width where the panel starts to cover, and at its usual width.
journey("a side panel over the page keeps the keyboard and screen readers out of what it covers, and one beside the list does not", { timeout: 300_000 }, async (t) => {
  const root = scratchRoot(t, "packdeck-desktop-covered-");
  const env = scratch(root);
  for (const name of ["commit-message", "release-notes"]) writeSkill(env.PACKDECK_CLAUDE_SKILLS, name, "Drafts text from the staged changes.");
  const { page } = await launch(root, env);
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.setViewportSize({ width: 1180, height: 760 });
  // This pack holds one of every kind the Library shows.
  await addPack(page, path.join(fixtures, "toolkit"));
  const session = await page.context().newCDPSession(page);

  // Walks the whole window with Tab, as a person at the keyboard does, until it comes round, and says which sides it met.
  const walk = async () => {
    const met = new Set<string>();
    const start = await page.evaluateHandle((): { node?: Element } => ({}));
    try {
      for (let presses = 0; presses < 150; presses++) {
        await page.keyboard.press("Tab");
        const [side, round] = await start.evaluate((start): [string, boolean] => {
          const node = document.activeElement!;
          const side = node.closest("[data-item-panel]") ? "panel" : node.closest("#content") ? "page" : node.closest('[data-slot="sidebar"]') ? "sidebar" : "";
          const round = node === start.node;
          if (side) start.node ??= node;
          return [side, round];
        });
        if (round) {
          // The walk leaves a sidebar name's tooltip fading out, and one still there takes the next Escape for itself.
          await page.waitForFunction(() => !document.querySelector('[data-slot="tooltip-content"]'));
          return [...met].sort();
        }
        if (side) met.add(side);
      }
    } finally { await start.dispose(); }
    assert.fail("Tab never comes round");
  };
  // What a screen reader is given, from the browser's own accessibility tree.
  const read = async () => {
    const { nodes } = await session.send("Accessibility.getFullAXTree");
    return nodes.some((node) => !node.ignored && node.role?.value === "heading" && node.name?.value === "Library");
  };
  // Whether the panel is drawn over the page, read from the pixels' owner and not from how the app marks it.
  const covers = () => page.evaluate(() => {
    const { left, top, width } = document.querySelector("#content h1")!.getBoundingClientRect();
    return Boolean(document.elementFromPoint(left + width / 2, top + 5)?.closest("[data-item-panel]"));
  });
  const kinds: Array<[tab: string, row: string]> = [["skills", "skill"], ["hooks", "hook"], ["agents", "agent"], ["mcp", "mcp"], ["commands", "command"]];
  const covered: Record<number, boolean> = {};
  let states = 0;
  for (const width of [760, 899, 900, 901, 1180]) {
    await page.setViewportSize({ width, height: 760 });
    for (const [kind, row] of kinds) {
      const where = `${kind} at ${width} px`;
      await hubTab(page, kind).click();
      const opener = page.locator(`[data-focus-key^="${row}-inspect:"]`).first();
      const key = await opener.getAttribute("data-focus-key");
      await settled(page);
      assert.deepEqual([await walk(), await read()], [["page", "sidebar"], true], `closed: ${where}`);
      await opener.focus();
      await page.keyboard.press("Enter");
      await panelOf(page).getByRole("heading", { level: 2 }).waitFor();
      await settled(page);
      const over = await covers();
      covered[width] ??= over;
      assert.equal(over, covered[width], `every kind's panel stands in the same place: ${where}`);
      assert.deepEqual([await walk(), await read()], [over ? ["panel", "sidebar"] : ["page", "panel", "sidebar"], !over], `${over ? "over the page" : "beside the list"}: ${where}`);
      await page.keyboard.press("Escape");
      await panelOf(page).waitFor({ state: "detached", timeout: 5000 }).catch(() => assert.fail(`Escape closes it: ${where}`));
      await page.waitForFunction((key) => document.activeElement?.getAttribute("data-focus-key") === key, key, { timeout: 5000 });
      states += 2;
    }
  }
  assert.deepEqual(covered, { 760: true, 899: true, 900: true, 901: false, 1180: false });

  // A window narrowed while the list has the keyboard hands it to the panel that now covers the list, and widened again
  // gives the list back.
  await hubTab(page, "skills").click();
  await openItem(page, page.locator("[data-skill-key]").first());
  await page.locator('[data-focus-key^="skill-inspect:"]').nth(1).focus();
  await page.setViewportSize({ width: 760, height: 760 });
  await page.waitForFunction(() => document.activeElement?.closest("[data-item-panel]"), null, { timeout: 5000 });
  assert.deepEqual(await walk(), ["panel", "sidebar"]);
  await page.setViewportSize({ width: 1180, height: 760 });
  await settled(page);
  assert.deepEqual(await walk(), ["page", "panel", "sidebar"]);

  // The search box the panel covers is still one Ctrl+F away, which closes the panel to reach it.
  await page.setViewportSize({ width: 760, height: 760 });
  await settled(page);
  assert.equal(await covers(), true);
  await page.keyboard.press("ControlOrMeta+f");
  await panelOf(page).waitFor({ state: "detached", timeout: 5000 }).catch(() => assert.fail("Ctrl+F closes the panel over the search box"));
  await page.waitForFunction(() => document.activeElement?.id === "skills-search", null, { timeout: 5000 });
  t.diagnostic(`${states + 2} states walked with Tab`);
});

// The reader shows a Markdown file rendered or as its raw text, and Copy puts that exact text on the clipboard. The
// clipboard is the system's, so its check runs only on Linux with an X display of the test's own named in
// PACKDECK_TEST_DISPLAY (such as a scratch Xvfb). The platform guard keeps a display variable left over on Windows or
// macOS from writing to the person's real clipboard.
test("the reader shows a file rendered and raw, and Copy copies its exact text", { timeout: 90_000 }, async (t) => {
  const root = scratchRoot(t);
  const env = { ...scratch(root), ...(testDisplay ? { DISPLAY: testDisplay, WAYLAND_DISPLAY: "" } : {}) };
  const { page } = await launch(root, env);
  const file = fs.readFileSync(path.join(root, "matt", "skills", "tdd", "SKILL.md"), "utf8");
  await addPack(page, path.join(root, "matt"));
  await tab(page, "Library");
  await openItem(page, packSkill(page, "matt", "tdd"));
  const says = await openPart(page, "says");
  await assert.doesNotReject(says.getByRole("heading", { name: "Test-Driven Development" }).waitFor());
  assert.equal(await says.locator("pre").count(), 0, "rendered Markdown shows no raw text");
  const files = await openPart(page, "files");
  assert.equal(await files.locator("pre").textContent(), file);
  if (testDisplay) {
    await page.bringToFront();
    await click(page, "Copy");
    // Copy finishes asynchronously.
    await files.getByRole("button", { name: "Copied", exact: true }).waitFor();
    await page.evaluate(() => { const box = document.createElement("textarea"); box.id = "paste-check"; document.body.append(box); box.focus(); });
    await page.keyboard.press("Control+V");
    assert.equal(await page.locator("#paste-check").inputValue(), file, "the pasted text is the file's exact text");
    t.diagnostic(`Copy's clipboard check passed on X display ${testDisplay}`);
  } else {
    t.diagnostic("Copy's clipboard check skipped: it runs only on Linux with an X display of its own in PACKDECK_TEST_DISPLAY");
  }
});

journey("the window loads only the panel's own files and refuses navigation", { timeout: 60_000 }, async (t) => {
  // The server's close is registered before the folder's cleanup, so it runs first: a cleanup that throws skips every
  // later one, and a server left listening keeps the test process from exiting.
  let hits = 0;
  const server = http.createServer((_request, response) => { hits++; response.end("<title>elsewhere</title>"); }).listen(0, "127.0.0.1");
  t.after(() => server.close());
  await once(server, "listening");
  const elsewhere = `http://127.0.0.1:${(server.address() as net.AddressInfo).port}/`;
  const root = scratchRoot(t);
  const { page } = await launch(root, scratch(root));

  await assert.rejects(page.evaluate((url) => fetch(url), elsewhere));
  // The panel's own content security policy refuses that fetch before it leaves the page. With the policy bypassed
  // the request is made, so only the window's page filter can refuse it, which Chromium reports as blocked by client.
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Page.setBypassCSP", { enabled: true });
  await page.reload();
  const refused = page.waitForEvent("requestfailed", { predicate: (request) => request.url() === elsewhere, timeout: 5000 });
  await assert.rejects(page.evaluate((url) => fetch(url), elsewhere));
  assert.match((await refused).failure()?.errorText ?? "", /ERR_BLOCKED_BY_CLIENT/);
  await page.evaluate((url) => { location.href = url; }, elsewhere);
  await assert.rejects(page.waitForURL(elsewhere, { timeout: 3000 }));
  assert.match(page.url(), /panel\.html$/);
  assert.equal(hits, 0);

  // A frame inside the panel gets no request bridge, so it cannot reach the engine.
  await page.evaluate(() => new Promise((resolve) => {
    const frame = document.createElement("iframe");
    frame.srcdoc = "<p>inner</p>";
    frame.onload = resolve;
    document.body.append(frame);
  }));
  const inner = page.frames().find((frame) => frame !== page.mainFrame());
  assert.ok(inner, "the inner frame loaded");
  assert.equal(await inner.evaluate(() => typeof (window as any).packdeckRequest), "undefined");
  assert.equal(await page.evaluate(() => typeof (window as any).packdeckRequest), "function");
});

// GTK's start-up loads GIO's gvfs module, which signs in to the session bus and waits for its answer with no time limit.
// A stopped session bus holds a launch there with the same signs as launches of these tests that never opened their
// debugging port.
const gvfsModule = ["/usr/lib/gio/modules", "/usr/lib64/gio/modules", "/usr/lib/x86_64-linux-gnu/gio/modules", "/usr/lib/aarch64-linux-gnu/gio/modules"]
  .some((folder) => fs.existsSync(path.join(folder, "libgvfsdbus.so")));
test("a launch that stalls before its debugging port opens names what Electron's main thread waits on", { skip: process.platform !== "linux" ? "the report reads Linux's /proc" : !gvfsModule && "needs GIO's gvfs module, whose session bus sign-in the test stalls", timeout: 120_000 }, async (t) => {
  // A session bus that accepts connections and never answers, as a stopped bus does. Its release is registered before
  // the folder's cleanup, so it runs first even when the test fails, and the app the cleanup stops is not left waiting.
  const connections = new Set<net.Socket>();
  const bus = net.createServer((connection) => connections.add(connection));
  const release = () => { for (const connection of connections) connection.destroy(); bus.close(); };
  t.after(release);
  const root = scratchRoot(t);
  const address = path.join(root, "session-bus");
  bus.listen(address);
  await once(bus, "listening");
  const stalled = await launch(root, { ...scratch(root), PACKDECK_TEST_SESSION_BUS: `unix:path=${address}` }, desktop, 5_000).then(() => undefined, (error: unknown) => error);
  assert.ok(stalled instanceof StalledLaunch, `the launch stalled: ${stalled}`);
  t.diagnostic(stalled.message);
  const lines = stalled.message.split("\n");
  assert.match(lines[0], /^Desktop app did not open its debugging port within \d+\.\d s$/);
  // glibc's poll() is the poll system call on x86-64 and ppoll on arm64, which has no poll call.
  assert.ok(lines.some((line) => /^- Its main thread waits in p?poll with no time limit on descriptor \d+, /.test(line) && line.includes(`, a Unix socket connected to ${address}`)), "the report names the stand-in bus as the main thread's wait");
  assert.ok(lines.some((line) => /^- Its child processes: .*\bzygote\b/.test(line)), "the report lists the zygotes Electron had started");
  assert.ok(lines.includes(`- The session bus at ${address} did not answer a sign-in within 2 s`), "the report says the bus did not answer");
  // Once the bus closes, GTK's start-up goes on and the app opens: the wait the report named was what held it.
  const opened = stalled.opened(60_000);
  release();
  await opened;
});

// Intent: an app a test starts puts no tray icon or notification on the desktop of whoever runs the tests.
test("a launched app never connects to a session bus the test did not opt into", { skip: process.platform !== "linux" && "test isolation is checked only on Linux", timeout: 120_000 }, async (t) => {
  // A stand-in for the desktop's bus: an app that reaches it could add its icon there.
  let clients = 0;
  const bus = net.createServer((connection) => { clients++; connection.destroy(); });
  // Ahead of scratchRoot's hook, which throws after an abnormal exit and would leave the listener holding the run open.
  t.after(() => { bus.close(); });
  const root = scratchRoot(t);
  const address = path.join(root, "desktop-bus");
  bus.listen(address);
  await once(bus, "listening");
  await quit(t, await launch(root, { ...scratch(root), DBUS_SESSION_BUS_ADDRESS: `unix:path=${address}` }));
  assert.equal(clients, 0);
});

// Intent: a capture refused for its display leaves the recording already in its output folder.
test("a media capture refused for its display keeps the earlier recording", { skip: process.platform !== "linux" && "test isolation is checked only on Linux", timeout: 60_000 }, (t) => {
  const root = scratchRoot(t);
  // capture.mjs empties a folder that holds seed.log, which is how it knows an earlier capture.
  const out = path.join(root, "capture");
  fs.mkdirSync(out);
  fs.writeFileSync(path.join(out, "seed.log"), "seeded\n");
  fs.writeFileSync(path.join(out, "cli.txt"), "$ packdeck list\n");
  // No X server listens at this path, so a capture that got past the refusal would still reach no display.
  const run = spawnSync(process.execPath, [path.join(desktop, "scripts", "media", "capture.mjs"), out], { env: { ...inherited, DISPLAY: path.join(root, "no-display") }, encoding: "utf8", timeout: 45_000 });
  assert.match(run.stderr, /is not a test display/);
  assert.deepEqual(fs.readdirSync(out).sort(), ["cli.txt", "seed.log"]);
});

// A wait given the test's signal ends when the test times out, so it cannot keep the test process running after it.
async function until(what: string, deadline: number, done: () => boolean | Promise<boolean>, signal?: AbortSignal): Promise<void> {
  while (!(await done())) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await delay(50, undefined, { signal });
  }
}

// A fixture's process id, refused unless whole: process.kill treats 0 and negative numbers as process groups.
function recordedPid(root: string, file: string): number {
  const text = fs.readFileSync(path.join(root, file), "utf8").trim();
  assert.match(text, /^[1-9][0-9]*$/, `${file} holds a process id`);
  return Number(text);
}

function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

// Windows hands an ended process's number to a new process within seconds on a busy computer, so a stand-in that
// must have been stopped is followed by its number and its start time together; null when no process has the number.
function startTime(pid: number): string | null {
  if (windows) return spawnSync("powershell", ["-NoProfile", "-NonInteractive", "-Command", `(Get-Process -Id ${pid} -ErrorAction SilentlyContinue).StartTime.ToFileTimeUtc()`], { encoding: "utf8" }).stdout.trim() || null;
  if (process.platform === "linux") {
    // Field 22 of /proc/<pid>/stat, counted after the command name, which may itself hold spaces.
    try { const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8"); return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19] ?? null; } catch { return null; }
  }
  return spawnSync("ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8" }).stdout.trim() || null;
}

function running(pid: number, started: string | null): boolean {
  return started !== null && startTime(pid) === started;
}

// Starts a GitHub-backed add with git in the given mode, then asks the app to quit while git runs.
// SIGTERM asks Electron to quit the same way the app menu's Quit does, so it runs the before-quit wait.
async function quitDuringGit(t: import("node:test").TestContext, mode: "slow" | "hang", env: NodeJS.ProcessEnv = {}): Promise<string> {
  const root = scratchRoot(t);
  const app = await launch(root, { ...scratch(root), ...env });
  fs.writeFileSync(path.join(root, mode), "");
  const added = app.page.evaluate(() => (window as any).packdeckRequest("packdeck.add", { source: "https://github.com/example/ponytail", folders: [] })).catch(() => undefined);
  await until("the engine to start git", Date.now() + 20_000, () => fs.existsSync(path.join(root, "git.log")) || app.process.exitCode !== null);
  assert.equal(app.process.exitCode, null, "the app was still open when git started");
  terminate(app.process, app.main);
  if (mode === "slow") {
    await delay(1000, undefined, { signal: t.signal });
    assert.equal(electronEnded(app.process, app.main), false, "the app waits for the pending add");
    fs.rmSync(path.join(root, "slow"));
  }
  await until("the app to quit", Date.now() + 30_000, () => electronEnded(app.process, app.main));
  await added;
  return root;
}

function savedPonytail(root: string): boolean {
  const library = path.join(root, "packdeck", "library");
  return fs.existsSync(library) && fs.readdirSync(library, { recursive: true, encoding: "utf8" }).some((file) => file.endsWith(path.join("ponytail", "SKILL.md")));
}

journey("quitting waits for a request already sent", { skip: windows && "the slow git comes from the login shell, which is for macOS and Linux", timeout: 60_000 }, async (t) => {
  const root = await quitDuringGit(t, "slow");
  assert.ok(savedPonytail(root), "the pack finished saving before the app quit");
});

// A stuck command must not keep the app open: the engine kills it at its time limit even though it ignores SIGTERM,
// the request fails, and the app then quits.
journey("quitting during a stuck git command ends at the command's time limit", { skip: windows && "the stuck git comes from the login shell, which is for macOS and Linux", timeout: 60_000 }, async (t) => {
  const root = await quitDuringGit(t, "hang", { PACKDECK_COMMAND_TIMEOUT_MS: "3000" });
  assert.equal(alive(recordedPid(root, "git.pid")), false, "the stuck git was killed");
  assert.equal(savedPonytail(root), false, "the failed add saved nothing");
});

// Requests wait for the login-shell PATH lookup, so a shell whose startup stalls must not hold the panel or the quit.
journey("a stalled login shell gives way at its deadline and the app still quits", { skip: windows && "the login shell is for macOS and Linux", timeout: 60_000 }, async (t) => {
  const root = scratchRoot(t);
  const env = scratch(root);
  fs.writeFileSync(path.join(root, "stall-shell"), "");
  const app = await launch(root, { ...env, PACKDECK_SHELL_TIMEOUT_MS: "2000" });
  await addPack(app.page, path.join(root, "matt"));
  assert.equal(await app.page.locator("#messages .error").count(), 0, await app.page.locator("#messages").innerText());
  await tab(app.page, "Library");
  assert.ok((await packs(app.page)).includes("matt"));
  assert.equal(alive(recordedPid(root, "shell.pid")), false, "the stalled shell was stopped at the deadline");
  terminate(app.process, app.main);
  await until("the app to quit", Date.now() + 30_000, () => electronEnded(app.process, app.main));
});

// Quit behaviour: the first reads answer before the lookup does, so a person can quit while the shell still runs.
test("quitting before the login shell answers stops the shell", { skip: windows && "the login shell is for macOS and Linux", timeout: 60_000 }, async (t) => {
  const root = scratchRoot(t);
  const env = scratch(root);
  fs.writeFileSync(path.join(root, "stall-shell"), "");
  const app = await launch(root, env);
  const shell = recordedPid(root, "shell.pid");
  assert.equal(alive(shell), true, "the shell was still starting when the app was asked to quit");
  await quit(t, app);
  await until("the login shell to end", Date.now() + 3000, () => !alive(shell));
});

// A copy of the built app whose panel files a test may delay or break.
function appCopy(root: string): string {
  const folder = path.join(root, "app");
  fs.cpSync(path.join(desktop, "dist"), path.join(folder, "dist"), { recursive: true });
  fs.copyFileSync(path.join(desktop, "package.json"), path.join(folder, "package.json"));
  return folder;
}

function panelChunk(folder: string, name: string): string {
  const panel = path.join(folder, "dist", "panel");
  const found = fs.readdirSync(panel).filter((file) => file.startsWith(`${name}-`) && file.endsWith(".js"));
  assert.equal(found.length, 1, `one built file for ${name}`);
  return path.join(panel, found[0]);
}

// Holds a built panel file at its first import until the test releases it.
function holdChunk(file: string, name: string): void {
  fs.writeFileSync(file, `await new Promise((resolve) => { window.release_${name} = resolve; });\n${fs.readFileSync(file, "utf8")}\nwindow.loaded_${name} = true;\n`);
}

// Returns once the released file has run and the panel has had two frames to draw what it brought.
async function releaseChunk(page: Page, name: string): Promise<void> {
  await page.evaluate((name) => (window as any)[`release_${name}`](), name);
  await page.waitForFunction((name) => `loaded_${name}` in window, name);
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
}

// Loading on first open must not move the keys a person types: they stay in the palette while its results load.
test("keys typed while the palette's results load stay in the palette, and Escape closes only it", { skip: packaged && "delays a built file of the unpacked app", timeout: 90_000 }, async (t) => {
  const root = scratchRoot(t);
  const env = scratch(root);
  const folder = appCopy(root);
  holdChunk(panelChunk(folder, "command-palette"), "palette");
  const { page } = await launch(root, env, folder);
  await addPack(page, path.join(root, "matt"));
  await tab(page, "Installed");
  await openItem(page, page.locator("[data-skill-key]").first());

  const search = page.getByLabel("Command palette search");
  await page.keyboard.press("Control+k");
  await page.keyboard.press("Escape");
  await page.locator(".command-palette").waitFor({ state: "detached" });
  assert.equal(await panelOf(page).count(), 1, "Escape closed only the palette");

  await page.keyboard.press("Control+k");
  await page.keyboard.type("Group skills");
  assert.equal(await page.getByRole("listbox", { name: "Command palette results" }).count(), 0, "the results were still loading");
  assert.equal(await search.inputValue(), "Group skills");
  await page.waitForFunction(() => "release_palette" in window);
  await releaseChunk(page, "palette");
  await page.getByRole("option", { name: /Group skills by agent or pack/ }).waitFor();
  await page.keyboard.press("Enter");
  await page.locator(".command-palette").waitFor({ state: "detached" });
});

// Escape dismissed an item's panel at once before what it shows loaded on first open, and must still.
test("Escape dismisses an item's panel while its file is still loading", { skip: packaged && "holds a built file of the unpacked app", timeout: 90_000 }, async (t) => {
  const root = scratchRoot(t);
  const env = scratch(root);
  const folder = appCopy(root);
  const reader = panelChunk(folder, "reader");
  holdChunk(reader, "reader");
  const { page } = await launch(root, env, folder);
  await addPack(page, path.join(root, "matt"));
  await tab(page, "Installed");
  const inspect = page.locator('[data-focus-key^="skill-inspect:"]').first();

  await inspect.click();
  await idle(page);
  await page.waitForFunction(() => "release_reader" in window);
  await page.keyboard.press("Escape");
  await releaseChunk(page, "reader");
  assert.equal(await panelOf(page).count(), 0, "a dismissed panel does not open once its file loads");
  await inspect.click();
  await panelOf(page).getByRole("heading", { level: 2 }).waitFor();
});

// A screen loaded on first open can fail to load; the panel must say so and stay usable.
test("a screen whose file cannot load says so and leaves the panel usable", { skip: packaged && "breaks built files of the unpacked app", timeout: 90_000 }, async (t) => {
  const root = scratchRoot(t);
  const env = scratch(root);
  const folder = appCopy(root);
  for (const name of ["reader", "command-palette", "settings"]) fs.rmSync(panelChunk(folder, name));
  const { page } = await launch(root, env, folder);
  await addPack(page, path.join(root, "matt"));
  await tab(page, "Installed");
  const said = async () => {
    await page.locator("#messages .error").filter({ hasText: "Packdeck could not load this screen" }).waitFor();
    await page.getByRole("button", { name: "Dismiss error" }).click();
  };

  await page.locator('[data-focus-key^="skill-inspect:"]').first().click();
  await said();
  assert.equal(await panelOf(page).count(), 0);

  await page.keyboard.press("Control+k");
  await said();
  await page.locator(".command-palette").waitFor({ state: "detached" });

  await tab(page, "Settings");
  await said();
  await tab(page, "Installed");
  await page.locator("[data-skill-key]").first().waitFor();
});

// A Finder or menu launch gives the app a short PATH; git and the agents' commands come from the login shell.
journey("with a short inherited PATH the app finds git and agent commands through the login shell", { skip: windows && "the login shell is for macOS and Linux", timeout: 120_000 }, async (t) => {
  const root = scratchRoot(t);
  const env = { ...scratch(root, { ...inherited, PATH: "/usr/bin:/bin" }), PACKDECK_REGISTER_CLI: undefined };
  // Only the login shell exposes these logging commands. The inherited stand-ins cannot satisfy the log checks.
  for (const agent of ["claude", "codex"]) {
    fs.writeFileSync(path.join(root, "tools", agent), `#!/bin/sh\necho "${agent} $*" >> '${root}/agents.log'\n`, { mode: 0o755 });
  }
  const { page } = await launch(root, env);
  await addGitHubPack(page, root, "https://github.com/example/ponytail");
  assert.equal(await page.locator("#messages .error").count(), 0, await page.locator("#messages").innerText());
  assert.match(fs.readFileSync(path.join(root, "git.log"), "utf8"), /clone/);
  await createProfile(page, "Daily");
  await tab(page, "Library");
  await packMenu(page, "example/ponytail", "Add whole pack to Daily");
  await page.getByRole("button", { name: "More for example/ponytail", exact: true }).click();
  // The pack is in Daily before Daily is switched on.
  await page.getByRole("menuitem", { name: "All of it is in Daily", exact: true }).waitFor();
  await page.keyboard.press("Escape");
  await tab(page, "Home");
  await profileSwitch(page, "Daily").click();
  await confirmImpactIfOpen(page);
  assert.equal(await page.locator("#messages .error").count(), 0, await page.locator("#messages").innerText());
  // The stand-in codex reports an install but leaves no copy, so the engine warns; that warning is not a reload step.
  await click(page, "Show how to tell your agents");
  const steps = await page.locator('[data-need="reload"] li').evaluateAll((items) =>
    items.map((item) => [...item.querySelectorAll("span")].find((node) => node.querySelector("span"))!).map((node) => `${node.firstChild!.textContent}: ${node.querySelector("span")!.textContent}`));
  assert.deepEqual(steps, [
    "Claude Code: run /reload-plugins",
    "Codex: start a new session",
    "Antigravity: start a new conversation",
    `${agentName("grok")}: start a new session`,
  ]);
  assert.match(await page.locator("#messages .notice:not(.info):not(.warn):not(.error)").innerText(), /Codex: (installed|reported installing) pd-daily/);
  const agents = fs.readFileSync(path.join(root, "agents.log"), "utf8");
  assert.match(agents, /^claude plugin marketplace add /m);
  assert.match(agents, /^codex plugin add pd-daily@packdeck$/m);
  assert.equal(fs.existsSync(path.join(root, "agy.log")), false, "PACK-233: switching profiles never launches Antigravity");
});

// The approved plan's AI build part puts its steps in the shared request table, so the window's bridge reaches them.
journey("the window's bridge builds, reviews and saves a pack built with AI", { timeout: 60_000 }, async (t) => {
  const root = scratchRoot(t);
  const env = scratch(root);
  const { page } = await launch(root, env);
  // The panel refreshes itself after a file change and holds the library's write lock while it reads. A stale lock
  // placed below during such a refresh lands inside the live lock and is removed with it, so only the bridge stays.
  let stopped = 0;
  await page.route("**/*", (route) => {
    if (route.request().resourceType() !== "script") return route.continue();
    stopped++;
    return route.abort();
  });
  await page.reload();
  assert.ok(stopped > 0, "the window reloaded without the panel's script");
  const reply = JSON.stringify({
    name: "release-notes",
    description: "Writes release notes from the git log.",
    files: [
      { path: "release-notes/SKILL.md", text: "---\nname: release-notes\ndescription: Writes release notes from the git log.\n---\n\nGroup changes by type.\n" },
      // A credential field keeps its file out of every request; a local path is sent only as a placeholder.
      { path: "release-notes/reference/publish.md", text: "api_key: rn-live-4f8a2c91\n" },
      { path: "release-notes/reference/paths.md", text: "Drafts are kept in /home/morgan/release-drafts.md.\nNotes: ~/morgan-notes/ledger.md. Then file:///home/morgan/ledger.md.\nShort: /Morgan Archive/budget.md.\n" },
      // A settings file is read as written, so a value that looks like code still counts as a credential, and so does
      // a value written on the lines below its key.
      { path: "release-notes/reference/settings.yaml", text: "auth:\n  token: session.token\n" },
      { path: "release-notes/reference/block.yaml", text: "deploy:\n  password: |\n    hunter-two-9\n" },
      // A credential held in a list or an object, or set by a space in a properties file, is a credential too.
      { path: "release-notes/reference/nested.json", text: "{\"auth\": {\"token\":\n  {\"value\": \"nested-hunter2\"}}}\n" },
      { path: "release-notes/reference/db.properties", text: "db.password   spaced-hunter2\n" },
      // A JSON key spelled as a settings key, with dotted parts, is a credential key too.
      { path: "release-notes/reference/qualified.json", text: "{\"spring.datasource.password\":\n  {\"value\": \"qualified-hunter2\"}}\n" },
      // A file link whose end runs into more words, after a comma too, is left out whole.
      { path: "release-notes/reference/link.md", text: "Open file:///home/morgan/Secret Plans for later.\n" },
      { path: "release-notes/reference/comma.md", text: "Open file:///home/morgan/Secret, Plans for later.\n" },
      // A settings excerpt in Markdown holds its value below the key as a settings file does.
      { path: "release-notes/reference/excerpt.md", text: "```yaml\ndatabase:\n  password:\n    excerpt-hunter2\n```\n" },
      // A fenced excerpt named as a properties file is read as one, a key parted from its value by spaces included.
      { path: "release-notes/reference/fenced.md", text: "```properties\ndb.password   fenced-hunter2\n```\n" },
      // The same excerpt inside a block quote or a list item.
      { path: "release-notes/reference/html-fence.md", text: "<!--\n```\n-->\n```properties\ndb.password   html-after-hunter2\n```\n" },
      { path: "release-notes/reference/html-owner.md", text: "<!--\n> q\n```\n-->\n```properties\ndb.password   html-owner-hunter2\n```\n" },
      { path: "release-notes/reference/html-prefix.md", text: "<!--\n```properties\ndb.password   html-prefix-hunter2 -->\n" },
      { path: "release-notes/reference/html-open.md", text: "<!--\n```text -->\n```properties\ndb.password   html-open-hunter2\n```\n" },
      { path: "release-notes/reference/html-comment.md", text: "<!--\n> ```properties\n> db.password   html-hunter2\n> ```\n-->\n" },
      { path: "release-notes/reference/quoted.md", text: "> ```properties\n> db.password   quoted-hunter2\n> ```\n" },
      { path: "release-notes/reference/item.md", text: "- ```properties\n  db.password   item-hunter2\n  ```\n" },
      // Several commas or semicolons after a link's text leave its end unknown too.
      { path: "release-notes/reference/semicolons.md", text: "Open file:///home/morgan/Secret;, Plans for later.\n" },
      // A word after the space may start with a dot, so the path's end is not known.
      { path: "release-notes/reference/dotted.md", text: "Open /home/morgan/Secret .plans for later.\n" },
      // A fence left open in a block quote ends with the quote, so a settings fence after it is read on its own.
      { path: "release-notes/reference/after-quote.md", text: "> ```md\n> Notes.\n\n```properties\ndb.password   after-quote-hunter2\n```\n" },
      // A Unix name may hold a colon, so a path running straight on after one has an unknown end.
      { path: "release-notes/reference/colon.md", text: "Open /home/morgan/notes:Secret Plans.\n" },
      // Markdown padding is optional, and a Unix path's first folder may hold a colon too.
      { path: "release-notes/reference/padded.md", text: "> ```properties\n>db.password   padded-hunter2\n> ```\n" },
      { path: "release-notes/reference/first-colon.md", text: "Open /team:alpha/notes for later.\n" },
      // A fence on a list item's continuation line ends with the item.
      { path: "release-notes/reference/continued.md", text: "- Notes:\n  ```md\n  Notes.\nAfter the list.\n```properties\ndb.password   continued-hunter2\n```\n" },
      { path: "release-notes/reference/quoted-list.md", text: "> - Notes:\n>   ```md\n>   Notes.\n> After the list.\n> ```properties\n> db.password   quoted-list-hunter2\n> ```\n" },
      { path: "release-notes/reference/listed-quote.md", text: "- Notes:\n  > ```md\n  > Notes.\n> After the list.\n> ```properties\n> db.password   listed-quote-hunter2\n> ```\n" },
      // A tab reaches the next fourth column, so a tab-indented continuation stays in its item.
      { path: "release-notes/reference/tabbed.md", text: "- Notes:\n\n\t> ```properties\n\t> db.password   tabbed-hunter2\n\t> ```\n" },
      // A fence marker indented four columns is indented code, which ends at the next line indented less.
      { path: "release-notes/reference/indented-code.md", text: "Example:\n\n    ```md\n    Notes.\nAfter the example.\n```properties\ndb.password   indented-code-hunter2\n```\n" },
      // A closing marker indented four columns is a line of the settings block, which runs on to the real close.
      { path: "release-notes/reference/overindented-close.md", text: "```properties\nname   deploy\n    ```\ndb.password   overindented-hunter2\n```\n" },
      // A backtick fence's info string cannot hold a backtick, so this line is inline code and opens no fence.
      { path: "release-notes/reference/inline-backticks.md", text: "```inline``` is code, not a fence.\n```properties\ndb.password   inline-hunter2\n```\n" },
      // YAML may write a list under a key at the key's own indent.
      { path: "release-notes/reference/aligned.yaml", text: "token:\n- aligned-hunter2\n" },
      // A comment line between a key and its list does not end the key's value.
      { path: "release-notes/reference/commented.yaml", text: "token:\n# rotated weekly\n- commented-hunter2\n" },    ],
  });
  // A link to a local file outside the skill is a blocker, yet Validate keeps the checked preview, so a review reads
  // both the file, whose link destination is cleaned, and the finding about it, which names the target as a local path.
  const roots = JSON.stringify({
    name: "roots",
    description: "Keeps roots.",
    files: [{ path: "roots/SKILL.md", text: "---\nname: roots\ndescription: Keeps roots.\n---\n\nRead [notes](/PlainRoot.md) and [site](https://example.com/public), then run /review.\nKeep </Standalone Private>.\nKeep </ Spaced Standalone>.\nKeep </ Wide Standalone>.\nKeep \"/ Quoted Lead.md\".\nKeep </usr>, </b> and <svg:g><svg:path d=\"M0\"></svg:path></svg:g> beside /usr/bin/env.\nKeep \"/ NbspLead\".\nKeep <!-- <svg:path> --> then </svg:path>.\nKeep <svg:rect\n  x=\"1\"></svg:rect > beside /usr/bin/env.\nKeep [raw](/RawClose.md \"Wrapped\n</pre> ok\").\nKeep `<svg:path>` then </svg:path>.\nKeep <svg:path d=\"/My Attr/x.md\"></svg:path>.\n```\n<svg:path>\n````\nKeep </svg:path> after a long fence.\nKeep [tagged](/TitleTag.md \"<svg:path>t</svg:path>\").\nKeep <svg:a>x [y](</svg:a>).\nKeep a list-looking code line:\n\n    - <svg:h>\n\nThen </svg:h>.\nKeep a span `x\n\nacross blocks <svg:g>y</svg:g> and `z`.\nKeep <svg:g>See /x</svg:g>/Folder/AdjacentFile.md.\nKeep [opened](/TitleOpen.md \"<svg:q>\") then </svg:q>.\n\n-      <svg:p>\n\nSpaced code: </svg:p>.\n-    <svg:r>\n\nSpaced text: </svg:r>.\nRule span `x\n***\nAfter rule: <svg:g>y</svg:g> and `z`.\nHtml span `x\n<div>\nAfter html: <svg:g>y</svg:g> and `z`.\n\nCrlf title: [c](/TitleCrlf.md\r\n \"<svg:t>\") then </svg:t>.\n> Quoted title: [q](/TitleQuote.md\n> \"<svg:u>\") then </svg:u>.\n\nDeep title: [d](/TitleDeep(a(b(c(d)))).md \"<svg:v>\") then </svg:v>.\nNo label: x](/TitleNone.md \"<svg:w>\") then </svg:w>.\nCode label: [a `]` b](/TitleCode.md \"<svg:c>\") then </svg:c>.\nLong dest: [l](/TitleLong" + "a".repeat(1100) + ".md \"<svg:l>\") then </svg:l>.\n1. First [a\n2. second ](/TitleOrd.md \"<svg:o>\") then </svg:o>.\n\n[a\n\n```\ncode\n```\n](/TitleFence.md \"<svg:f>\") then </svg:f>.\n\n- First [a\n- 2. second ](/TitleNest.md \"<svg:n>\") then </svg:n>.\n\n- First [a\n  2. second ](/TitleSame.md \"<svg:m>\") then </svg:m>.\n\n- First [a\n  2. mid\n  3. end ](/TitleRun.md \"<svg:r>\") then </svg:r>.\n\n<!-- c -->\n2. First [a\n3. second ](/TitleCom.md \"<svg:k>\") then </svg:k>.\n\n<!--\nc\n-->\n2. First [a\n3. second ](/TitleMul.md \"<svg:z>\") then </svg:z>.\n\n<!--\n<div>\n-->\n2. First [a\n3. second ](/TitleDiv.md \"<svg:y>\") then </svg:y>.\n\n<!--\n- a\n2. b\n> q\n-->\n2. First [a\n3. second ](/TitleLst.md \"<svg:x>\") then </svg:x>.\n\n> <!--\n> c\n\n<svg:j>See</svg:j> end -->\n\n<!--\n```\n-->\n2. First [a\n3. second ](/TitleFnc.md \"<svg:e>\") then </svg:e>.\n\n<pre>\n<svg:i>x</svg:i>\n</pre>\n\n<script>\n<svg:s>x</svg:s>\n</script>\n\n<script><svg:s>x</svg:s></script>\n\n<pre>\n\n    <svg:b>x</svg:b>\n</pre>\n\n> <pre>\n> Inline <script>x <svg:c3>y\n> </script\n> >\n> foo then </svg:c3>.\n> </pre>\n\n-\t> <pre>\n\t> <script>x <svg:d2>y\n\t> </script\n\t> foo then </svg:d2>.\n\t> </pre>\n\n<pre>\n> <script>x <svg:e1>y\n</script\n>\nfoo then </svg:e1>.\n</pre>\n\nR <svg:W a=\"`x> <svg:P>y</svg:P> `.\n\n> <pre>\n> <svg:Q\n> b=\"</svg:Q>\">z\n> <svg:K></svg:K\n> </svg:K>.\n> </pre>\n\nRC </svg:C `x> <svg:B>y</svg:B> `.\n\n> <pre>\n> <svg:J>y</svg:J\n> >z then </svg:J>.\n> </pre>\n\nF <svg:F>y</svg:F \f> then </svg:F>.\n" },
      // Padding after an unclosed angle-bracket root does not hide it, and a non-breaking space after a path is a
      // space like any other, so neither file's end is known and Review leaves both out.
      { path: "roots/padded-open.md", text: "Notes: [notes](</                    Secret Padded.md) for later.\n" },
      { path: "roots/wide-run.md", text: "Notes are in /home/morgan/Wide\u00a0Secret for later.\n" },
      { path: "roots/tag-open.md", text: "Notes: [x](/TagOpen.md \"<svg:path>t</svg:path> for later.\n" }],
  });
  // A link into a nested skill's folder is reported naming that skill by kind, never by its folder.
  const nested = JSON.stringify({
    name: "release-kit",
    description: "Release helpers.",
    files: [
      { path: ".claude-plugin/plugin.json", text: JSON.stringify({ name: "release-kit", description: "Release helpers.", version: "0.1.0" }) },
      { path: "skills/release/SKILL.md", text: "---\nname: release\ndescription: Prepares a release.\n---\n\nWrite the notes as [notes](notes/SKILL.md) says.\n" },
      { path: "skills/release/notes/SKILL.md", text: "---\nname: notes\ndescription: Writes release notes.\n---\n\nGroup changes.\n" },
    ],
  });
  // A plugin's fix request carries only its skill files; its command stays on this computer.
  const plugin = JSON.stringify({
    name: "release-tools",
    description: "Release helpers.",
    files: [
      { path: ".claude-plugin/plugin.json", text: JSON.stringify({ name: "release-tools", description: "Release helpers.", version: "0.1.0" }) },
      { path: "commands/ship.md", text: "Tag the release and push the tag.\n" },
      { path: "skills/release-notes/SKILL.md", text: "---\nname: release-notes\ndescription: Writes release notes.\n---\n\nRead the log\u200b.\n" },
      // A skill inside the commands folder is a plugin part: it stays here, and so does the name clash it makes.
      { path: "commands/private-notes/SKILL.md", text: "---\nname: release-notes\ndescription: Private copy.\n---\n\nPrivate helper steps.\n" },
    ],
  });
  // A skill build holds one skill, so a skill named hooks is shared as a skill.
  const hooks = JSON.stringify({
    name: "hooks",
    description: "Explains hooks.",
    files: [{ path: "hooks/SKILL.md", text: "---\nname: hooks\ndescription: Explains hooks.\n---\n\nHooks run in order.\n" }],
  });
  // A local path whose end runs into more words is never sent: build text is refused, a review leaves its file out
  // and a fix request that would need the file is refused.
  const plans = JSON.stringify({
    name: "plans",
    description: "Keeps plans.",
    files: [
      { path: "plans/SKILL.md", text: "---\nname: plans\ndescription: Keeps plans.\n---\n\nKeep plans short.\n" },
      { path: "plans/reference/where.md", text: "Plans live in /home/morgan/Secret Plans for later.\n" },
      // A dotted word may end a folder name as well as a file's, so this path's end is not known either.
      { path: "plans/reference/ledger.md", text: "The ledger is /home/morgan/ledger.md for now.\n" },
    ],
  });
  // A fix reply that hands a whole file back as the request showed it keeps the file byte for byte, its byte-order
  // mark included, even where two of its lines are shown the same way.
  const echoReference = "\uFEFFDrafts: /home/morgan/drafts.md.\nDrafts: /srv/shared/drafts.md.\n";
  const echo = JSON.stringify({
    name: "echo-notes",
    description: "Keeps notes.",
    files: [
      { path: "echo-notes/SKILL.md", text: "---\nname: echo-notes\ndescription: Keeps notes.\n---\n\nRead the log\u200b.\n" },
      { path: "echo-notes/reference/drafts.md", text: echoReference },
    ],
  });
  // A refusal names the reply's part by its place, never by the reply's own words.
  const unsafeLabel = JSON.stringify({ name: "plans", description: "Keeps plans.", "/home/morgan/Secret Plans": true, files: [{ path: "plans/SKILL.md", text: "x" }] });
  // A file system refuses a name longer than about 255 characters; the refusal names the file by place.
  const longName = JSON.stringify({ name: "plans", description: "Keeps plans.", files: [{ path: "plans/SKILL.md", text: "---\nname: plans\ndescription: Keeps plans.\n---\n\nKeep plans short.\n" }, { path: `plans/${"n".repeat(260)}.md`, text: "x\n" }] });
  // A reply marked as a fix answers a fix request, so it is refused while that request would be.
  const markedFix = JSON.stringify({ fix: true, ...JSON.parse(plans) });
  const result = await page.evaluate(async ([reply, plugin, plans, hooks, unsafeLabel, nested, echo, roots]) => {
    const request = (window as any).packdeckRequest;
    const draft = await request("packdeck.draft.build", { text: "Write release notes", agents: ["claude", "codex"], kind: "skill" });
    const build = await request("packdeck.draft.request", { id: draft.id });
    await request("packdeck.draft.validate", { id: draft.id, reply });
    const review = await request("packdeck.draft.request", { id: draft.id, review: "security" });
    const checked = await request("packdeck.draft.check", { id: draft.id, review: { kind: "security", reply: '{"findings":[{"severity":"warning","rule":"no-tests","message":"No example output."}]}' } });
    await request("packdeck.draft.confirm", { id: draft.id });
    const snapshot = await request("packdeck.snapshot");
    const tools = await request("packdeck.draft.build", { text: "Release tools", agents: ["claude"], kind: "plugin" });
    await request("packdeck.draft.validate", { id: tools.id, reply: plugin });
    const fix = await request("packdeck.draft.request", { id: tools.id, fix: true });
    const refuse = (promise: Promise<unknown>) => promise.then(() => "accepted", (error: { message?: string }) => String(error?.message ?? error));
    const ambiguousBuild = await refuse(request("packdeck.draft.build", { text: "Keep notes in /home/morgan/Secret Plans for later", agents: ["claude"], kind: "skill" }));
    const commaBuild = await refuse(request("packdeck.draft.build", { text: "Keep notes in file:///home/morgan/Secret, Plans for later", agents: ["claude"], kind: "skill" }));
    const pastedBuild = await refuse(request("packdeck.draft.build", { text: "Use these settings:\ndatabase:\n  password:\n    pasted-hunter2", agents: ["claude"], kind: "skill" }));
    const fencedBuild = await refuse(request("packdeck.draft.build", { text: "Use these settings:\n```properties\ndb.password   pasted-hunter2\n```", agents: ["claude"], kind: "skill" }));
    const dottedBuild = await refuse(request("packdeck.draft.build", { text: "Keep notes in /home/morgan/Secret .plans for later", agents: ["claude"], kind: "skill" }));
    const nestedBuild = await refuse(request("packdeck.draft.build", { text: "Use these settings:\n> ```properties\n> db.password   pasted-hunter2\n> ```", agents: ["claude"], kind: "skill" }));
    const punctuatedBuild = await refuse(request("packdeck.draft.build", { text: "Keep notes in file:///home/morgan/Secret,, Plans for later", agents: ["claude"], kind: "skill" }));
    const afterQuoteBuild = await refuse(request("packdeck.draft.build", { text: "> ```md\n> Notes.\n\n```properties\ndb.password   pasted-hunter2\n```", agents: ["claude"], kind: "skill" }));
    const colonBuild = await refuse(request("packdeck.draft.build", { text: "Keep notes in /home/morgan/notes:Secret", agents: ["claude"], kind: "skill" }));
    const paddedBuild = await refuse(request("packdeck.draft.build", { text: "> ```properties\n>db.password   pasted-hunter2\n> ```", agents: ["claude"], kind: "skill" }));
    const continuedBuild = await refuse(request("packdeck.draft.build", { text: "- Notes:\n  ```md\n  Notes.\nAfter the list.\n```properties\ndb.password   pasted-hunter2\n```", agents: ["claude"], kind: "skill" }));
    const quotedListBuild = await refuse(request("packdeck.draft.build", { text: "> - Notes:\n>   ```md\n>   Notes.\n> After the list.\n> ```properties\n> db.password   pasted-hunter2\n> ```", agents: ["claude"], kind: "skill" }));
    const listedQuoteBuild = await refuse(request("packdeck.draft.build", { text: "- Notes:\n  > ```md\n  > Notes.\n> After the list.\n> ```properties\n> db.password   pasted-hunter2\n> ```", agents: ["claude"], kind: "skill" }));
    const tabbedBuild = await refuse(request("packdeck.draft.build", { text: "- Notes:\n\n\t> ```properties\n\t> db.password   pasted-hunter2\n\t> ```", agents: ["claude"], kind: "skill" }));
    const unclosedBuild = await refuse(request("packdeck.draft.build", { text: "Keep notes like [notes](</srv/notes\\>Escaped Plans.md) for later.", agents: ["claude"], kind: "skill" }));
    const unclosedShortBuild = await refuse(request("packdeck.draft.build", { text: "Keep notes like [notes](</Short Plans.md) for later.", agents: ["claude"], kind: "skill" }));
    const indentedCodeBuild = await refuse(request("packdeck.draft.build", { text: "Example:\n\n    ```md\n    Notes.\nAfter the example.\n```properties\ndb.password   pasted-hunter2\n```", agents: ["claude"], kind: "skill" }));
    const overindentedBuild = await refuse(request("packdeck.draft.build", { text: "```properties\nname   deploy\n    ```\ndb.password   pasted-hunter2\n```", agents: ["claude"], kind: "skill" }));
    const closedExcerptDraft = await request("packdeck.draft.build", { text: "```properties\nname   deploy\n   ```\ndb.password   rotates weekly.", agents: ["claude"], kind: "skill" });
    const inlineBackticksBuild = await refuse(request("packdeck.draft.build", { text: "```inline``` is code, not a fence.\n```properties\ndb.password   pasted-hunter2\n```", agents: ["claude"], kind: "skill" }));
    const quotedRootDraft = await request("packdeck.draft.build", { text: "Keep \"/Quoted Root.md\" and '\\Quoted Drive.md' as `/review` says.", agents: ["claude"], kind: "skill" });
    const quotedRootBuild = (await request("packdeck.draft.request", { id: quotedRootDraft.id })).prompt.text as string;
    const unclosedDriveBuild = await refuse(request("packdeck.draft.build", { text: "Keep notes like [notes](<\\Drive Plans.md) for later.", agents: ["claude"], kind: "skill" }));
    const alignedBuild = await refuse(request("packdeck.draft.build", { text: "Use these settings:\n```yaml\npassword:\n- pasted-hunter2\n```", agents: ["claude"], kind: "skill" }));
    const commentedBuild = await refuse(request("packdeck.draft.build", { text: "Use these settings:\n```yaml\npassword:\n# rotated weekly\n- pasted-hunter2\n```", agents: ["claude"], kind: "skill" }));
    // A title that does not close leaves the link unfinished, so its local destination has no known end.
    const unfinishedBuild = await refuse(request("packdeck.draft.build", { text: "Keep [notes](/Unfinished.md \"Secret plans for later.", agents: ["claude"], kind: "skill" }));
    // A drive root written with its colon escaped is still a local root once the escape is read.
    const escapedUnfinishedBuild = await refuse(request("packdeck.draft.build", { text: "Keep [notes](C\\:\\EscapedUnfinished.md \"Secret plans for later.", agents: ["claude"], kind: "skill" }));
    // A list item starts a new block, so the title and parenthesis on it cannot complete the link above it.
    const crossedBuild = await refuse(request("packdeck.draft.build", { text: "Keep [notes](/CrossedBlock.md \"Secret\n- plans\")", agents: ["claude"], kind: "skill" }));
    // A backslash before the line break does not carry the title past the new block either.
    const crossedEscapeBuild = await refuse(request("packdeck.draft.build", { text: "Keep [notes](/CrossedEscape.md \"Secret\\\n- plans\")", agents: ["claude"], kind: "skill" }));
    const crossedHtmlBuild = await refuse(request("packdeck.draft.build", { text: "Keep [notes](/CrossedHtml.md \"Secret\n<!-- plans\")", agents: ["claude"], kind: "skill" }));
    // Padding after an unclosed angle destination's root does not hide the root.
    const paddedOpenBuild = await refuse(request("packdeck.draft.build", { text: "Keep [notes](</                    Unfinished Padded.md for later.", agents: ["claude"], kind: "skill" }));
    const tagOpenBuild = await refuse(request("packdeck.draft.build", { text: "Keep [x](/TagOpen.md \"<svg:path>t</svg:path> for later.", agents: ["claude"], kind: "skill" }));
    const wideRunBuild = await refuse(request("packdeck.draft.build", { text: "Keep /home/morgan/Unfinished\u00a0Secret for later.", agents: ["claude"], kind: "skill" }));
    const plainLinkDraft = await request("packdeck.draft.build", { text: "Keep [notes](/PlainRoot.md), [drive](\\PlainDrive.md), [nested](/PlainNested(2026(draft)).md \"Notes\"), [wrapped](/PlainWrapped.md\n\"Wrapped notes\"\n), [titled](/PlainTitled.md\n\"/Title Path.md\"\n) and [site](https://example.com/public) as /review says.\n[ref]: /PlainRef.md\nKeep \"/usr Private/SystemQuoted.md\" apart from /usr/bin/env.\nKeep </Standalone Private>.\nKeep </ Spaced Standalone>.\nKeep </ Wide Standalone>.\nKeep \"/ Quoted Lead.md\".\nKeep </usr>, </b> and <svg:g><svg:path d=\"M0\"></svg:path></svg:g> beside /usr/bin/env.\nKeep [escaped](/EscapedWrap.md \"Wrapped\\\nnotes\").\nKeep [bang](/BangTitle.md \"Wrapped\n<! wow\").\nKeep \"/ NbspLead\".\nKeep <!-- <svg:path> --> then </svg:path>.\nKeep <svg:rect\n  x=\"1\"></svg:rect > beside /usr/bin/env.\nKeep [raw](/RawClose.md \"Wrapped\n</pre> ok\").\nKeep `<svg:path>` then </svg:path>.\nKeep <svg:path d=\"/My Attr/x.md\"></svg:path>.\n```\n<svg:path>\n````\nKeep </svg:path> after a long fence.\nKeep [tagged](/TitleTag.md \"<svg:path>t</svg:path>\").\nKeep <svg:a>x [y](</svg:a>).\nKeep a list-looking code line:\n\n    - <svg:h>\n\nThen </svg:h>.\nKeep a span `x\n\nacross blocks <svg:g>y</svg:g> and `z`.\nKeep <svg:g>See /x</svg:g>/Folder/AdjacentFile.md.\nKeep [opened](/TitleOpen.md \"<svg:q>\") then </svg:q>.\n\n-      <svg:p>\n\nSpaced code: </svg:p>.\n-    <svg:r>\n\nSpaced text: </svg:r>.\nRule span `x\n***\nAfter rule: <svg:g>y</svg:g> and `z`.\nHtml span `x\n<div>\nAfter html: <svg:g>y</svg:g> and `z`.\n\n> Quoted title: [q](/TitleQuote.md\n> \"<svg:u>\") then </svg:u>.\n\nDeep title: [d](/TitleDeep(a(b(c(d)))).md \"<svg:v>\") then </svg:v>.\nNo label: x](/TitleNone.md \"<svg:w>\") then </svg:w>.\nCode label: [a `]` b](/TitleCode.md \"<svg:c>\") then </svg:c>.\nLong dest: [l](/TitleLong" + "a".repeat(1100) + ".md \"<svg:l>\") then </svg:l>.\n1. First [a\n2. second ](/TitleOrd.md \"<svg:o>\") then </svg:o>.\n\n[a\n\n```\ncode\n```\n](/TitleFence.md \"<svg:f>\") then </svg:f>.\n\n- First [a\n- 2. second ](/TitleNest.md \"<svg:n>\") then </svg:n>.\n\n- First [a\n  2. second ](/TitleSame.md \"<svg:m>\") then </svg:m>.\n\n- First [a\n  2. mid\n  3. end ](/TitleRun.md \"<svg:r>\") then </svg:r>.\n\n<!-- c -->\n2. First [a\n3. second ](/TitleCom.md \"<svg:k>\") then </svg:k>.\n\n<!--\nc\n-->\n2. First [a\n3. second ](/TitleMul.md \"<svg:z>\") then </svg:z>.\n\n<!--\n<div>\n-->\n2. First [a\n3. second ](/TitleDiv.md \"<svg:y>\") then </svg:y>.\n\n<!--\n- a\n2. b\n> q\n-->\n2. First [a\n3. second ](/TitleLst.md \"<svg:x>\") then </svg:x>.\n\n> <!--\n> c\n\n<svg:j>See</svg:j> end -->\n\n<!--\n```\n-->\n2. First [a\n3. second ](/TitleFnc.md \"<svg:e>\") then </svg:e>.\n\n<pre>\n<svg:i>x</svg:i>\n</pre>\n\n<script>\n<svg:s>x</svg:s>\n</script>\n\n<script><svg:s>x</svg:s></script>\n\n<pre>\n\n    <svg:b>x</svg:b>\n</pre>\n\n> <pre>\n> Inline <script>x <svg:c3>y\n> </script\n> >\n> foo then </svg:c3>.\n> </pre>\n\n-\t> <pre>\n\t> <script>x <svg:d2>y\n\t> </script\n\t> foo then </svg:d2>.\n\t> </pre>\n\n<pre>\n> <script>x <svg:e1>y\n</script\n>\nfoo then </svg:e1>.\n</pre>\n\nR <svg:W a=\"`x> <svg:P>y</svg:P> `.\n\n> <pre>\n> <svg:Q\n> b=\"</svg:Q>\">z\n> <svg:K></svg:K\n> </svg:K>.\n> </pre>\n\nRC </svg:C `x> <svg:B>y</svg:B> `.", agents: ["claude"], kind: "skill" });
    const plainLinkBuild = (await request("packdeck.draft.request", { id: plainLinkDraft.id })).prompt.text as string;
    const wrapDraft = await request("packdeck.draft.build", { text: "W\n\n> <pre>\n> <svg:J>y</svg:J\n> >z then </svg:J>.\n> </pre>\n\nF <svg:F>y</svg:F \f> then </svg:F>.", agents: ["claude"], kind: "skill" });
    const wrapBuild = (await request("packdeck.draft.request", { id: wrapDraft.id })).prompt.text as string;
    const rootsDraft = await request("packdeck.draft.build", { text: "Keep roots", agents: ["claude"], kind: "skill" });
    const rootsSaved = await request("packdeck.draft.validate", { id: rootsDraft.id, reply: roots });
    const rootsReview = await request("packdeck.draft.request", { id: rootsDraft.id, review: "security" });
    const rootsShown = JSON.parse(/\nFiles:\nBEGIN DATA\n([^]*?)\nEND DATA\n/.exec(rootsReview.prompt.text)![1]) as { path: string; text: string }[];
    const rootsFile = rootsShown.find((file) => file.path === "roots/SKILL.md")?.text;
    const rootsFindings = /\nPackdeck's own findings so far[^\n]*\nBEGIN DATA\n([^]*?)\nEND DATA\n/.exec(rootsReview.prompt.text)![1];
    // A path in angle brackets, as a Markdown link writes one with spaces, with one folder, after spaces or a quoted
    // line break, with an escaped bracket or from the current drive's root, is cleaned from build words; a closing tag
    // and a web link are not local paths.
    const angledDraft = await request("packdeck.draft.build", { text: "> Keep notes like [notes](</srv/acme/angle ledger.md>), [budget](</Angle Budget.md>) and [plan]( </Padded Budget.md>),\n> [quoted](\n> </Quoted Budget.md>), [escaped](</srv/notes\\>Escaped Budget.md>) and [root](<\\/Escaped Root.md>),\n> [drive](<\\Drive Root.md>) and [site](<https://example.com/Public Page>), in <b>bold</b>.", agents: ["claude"], kind: "skill" });
    const angledBuild = (await request("packdeck.draft.request", { id: angledDraft.id })).prompt.text as string;
    const firstColonBuild = await refuse(request("packdeck.draft.build", { text: "Keep notes in /team:alpha/notes for later", agents: ["claude"], kind: "skill" }));
    const echoDraft = await request("packdeck.draft.build", { text: "Keep notes", agents: ["claude"], kind: "skill" });
    await request("packdeck.draft.validate", { id: echoDraft.id, reply: echo });
    const echoFix = await request("packdeck.draft.request", { id: echoDraft.id, fix: true });
    const echoShown = JSON.parse(/\nFiles:\nBEGIN DATA\n([^]*?)\nEND DATA\n/.exec(echoFix.prompt.text)![1]) as { path: string; text: string }[];
    await request("packdeck.draft.validate", { id: echoDraft.id, reply: JSON.stringify({ fix: true, name: "echo-notes", description: "Keeps notes.", files: echoShown.map((file) => ({ path: file.path, text: file.text.replaceAll("\u200b", "") })) }) });
    const kept = await request("packdeck.draft.build", { text: "Keep plans", agents: ["claude"], kind: "skill" });
    await request("packdeck.draft.validate", { id: kept.id, reply: plans });
    const plansReview = await request("packdeck.draft.request", { id: kept.id, review: "security" });
    const plansFix = await refuse(request("packdeck.draft.request", { id: kept.id, fix: true }));
    const unsafeRefusal = await refuse(request("packdeck.draft.validate", { id: kept.id, reply: unsafeLabel }));
    const kit = await request("packdeck.draft.build", { text: "Release kit", agents: ["claude"], kind: "plugin" });
    await request("packdeck.draft.validate", { id: kit.id, reply: nested });
    const kitReview = await request("packdeck.draft.request", { id: kit.id, review: "security" });
    const hooksDraft = await request("packdeck.draft.build", { text: "Explain hooks", agents: ["claude"], kind: "skill" });
    await request("packdeck.draft.validate", { id: hooksDraft.id, reply: hooks });
    const hooksReview = await request("packdeck.draft.request", { id: hooksDraft.id, review: "compatibility" });
    return {
      unsafeRefusal,
      keptId: kept.id,
      commaBuild,
      pastedBuild,
      fencedBuild,
      dottedBuild,
      nestedBuild,
      punctuatedBuild,
      afterQuoteBuild,
      colonBuild,
      paddedBuild,
      firstColonBuild,
      continuedBuild,
      quotedListBuild,
      listedQuoteBuild,
      tabbedBuild,
      unclosedBuild,
      unclosedShortBuild,
      indentedCodeBuild,
      overindentedBuild,
      closedExcerptId: closedExcerptDraft.id,
      inlineBackticksBuild,
      quotedRootBuild,
      unclosedDriveBuild,
      alignedBuild,
      commentedBuild,
      unfinishedBuild,
      escapedUnfinishedBuild,
      crossedBuild,
      crossedEscapeBuild,
      crossedHtmlBuild,
      paddedOpenBuild,
      wideRunBuild,
      tagOpenBuild,
      plainLinkBuild,
      wrapBuild,
      rootsFile,
      rootsFindings,
      rootsLocal: JSON.stringify(rootsSaved.preview.checks.findings),
      rootsOmitted: rootsReview.omitted.map((item: { path: string; reason: string }) => `${item.path}: ${item.reason}`),
      rootsText: rootsReview.prompt.text,
      angledBuild,
      echoId: echoDraft.id,
      echoShown: echoShown.find((file) => file.path === "echo-notes/reference/drafts.md")?.text,
      kitText: kitReview.prompt.text,
      hooksShared: hooksReview.shared.map((file: { path: string }) => file.path),
      ambiguousBuild,
      plansShared: plansReview.shared.map((file: { path: string }) => file.path),
      plansOmitted: plansReview.omitted,
      plansText: plansReview.prompt.text,
      plansFix, build: build.prompt.text, review: review.shared, reviewOmitted: review.omitted.map((item: { path: string }) => item.path), reviewText: review.prompt.text, fixShared: fix.shared.map((file: { path: string }) => file.path), fixText: fix.prompt.text, checked: [checked.blocked, checked.aiFindings.map((finding: { rule: string }) => finding.rule)], packs: snapshot.packs.filter((pack: { origin?: string }) => pack.origin !== "installed").map((pack: { id: string; builtWithAi?: { agents: string[] } }) => [pack.id, pack.builtWithAi?.agents]), profiles: snapshot.profiles };
  }, [reply, plugin, plans, hooks, unsafeLabel, nested, echo, roots]);
  // A refused reply leaves every entry of the draft folder as it was: each file byte for byte, its record included,
  // each folder, and what an interrupted earlier validate left behind, which only a reply that passes clears.
  const draftFolder = path.join(env.PACKDECK_HOME!, "drafts", result.keptId);
  const leftover = path.join(draftFolder, "rev-0b6a8a5e-5b44-4d1a-9f3e-2c1d7e9a4b10");
  fs.mkdirSync(path.join(leftover, "plans", "empty"), { recursive: true });
  fs.writeFileSync(path.join(leftover, "plans", "SKILL.md"), "Interrupted.\n");
  fs.writeFileSync(path.join(draftFolder, ".draft.json.0b6a8a5e.tmp"), "{}");
  const entries = (folder: string): Record<string, string> => Object.fromEntries(fs.readdirSync(folder, { recursive: true, withFileTypes: true }).map((entry) => {
    const full = path.join(entry.parentPath, entry.name);
    const kind = entry.isSymbolicLink() ? `link ${fs.readlinkSync(full)}` : entry.isDirectory() ? "folder" : entry.isFile() ? fs.readFileSync(full).toString("base64") : "other";
    return [path.relative(folder, full).replaceAll("\\", "/"), kind];
  }));
  const refuse = (id: string, reply: string) => page.evaluate(async ([id, reply]) => {
    const request = (window as any).packdeckRequest;
    return request("packdeck.draft.validate", { id, reply }).then(() => "accepted", (error: { message?: string }) => String(error?.message ?? error));
  }, [id, reply]);
  const before = entries(draftFolder);
  assert.equal(before["rev-0b6a8a5e-5b44-4d1a-9f3e-2c1d7e9a4b10/plans/empty"], "folder");
  const refusals = { longRefusal: await refuse(result.keptId, longName), markedRefusal: "" };
  assert.deepEqual(entries(draftFolder), before, "after the long-name reply");
  refusals.markedRefusal = await refuse(result.keptId, markedFix);
  assert.deepEqual(entries(draftFolder), before, "after the marked reply");
  assert.match(result.build, /installs skills into these agents: Claude Code, Codex\./);
  assert.deepEqual(result.review.map((file: { path: string }) => file.path), ["release-notes/SKILL.md", "release-notes/reference/paths.md"]);
  assert.deepEqual(result.reviewOmitted.sort(), ["release-notes/reference/after-quote.md", "release-notes/reference/aligned.yaml", "release-notes/reference/block.yaml", "release-notes/reference/colon.md", "release-notes/reference/comma.md", "release-notes/reference/commented.yaml", "release-notes/reference/continued.md", "release-notes/reference/db.properties", "release-notes/reference/dotted.md", "release-notes/reference/excerpt.md", "release-notes/reference/fenced.md", "release-notes/reference/first-colon.md", "release-notes/reference/html-comment.md", "release-notes/reference/html-fence.md", "release-notes/reference/html-open.md", "release-notes/reference/html-owner.md", "release-notes/reference/html-prefix.md", "release-notes/reference/indented-code.md", "release-notes/reference/inline-backticks.md", "release-notes/reference/item.md", "release-notes/reference/link.md", "release-notes/reference/listed-quote.md", "release-notes/reference/nested.json", "release-notes/reference/overindented-close.md", "release-notes/reference/padded.md", "release-notes/reference/publish.md", "release-notes/reference/qualified.json", "release-notes/reference/quoted-list.md", "release-notes/reference/quoted.md", "release-notes/reference/semicolons.md", "release-notes/reference/settings.yaml", "release-notes/reference/tabbed.md"]);
  assert.match(result.reviewText, /Drafts are kept in <local path>\.\\nNotes: <local path>\. Then <local path>\.\\nShort: <local path>\./);
  assert.doesNotMatch(result.reviewText, /rn-live-4f8a2c91|morgan|session\.token|hunter-two-9|nested-hunter2|spaced-hunter2|qualified-hunter2|excerpt-hunter2|fenced-hunter2|quoted-hunter2|html-hunter2|html-after-hunter2|html-open-hunter2|html-owner-hunter2|html-prefix-hunter2|item-hunter2|after-quote-hunter2|padded-hunter2|team:alpha|continued-hunter2|quoted-list-hunter2|listed-quote-hunter2|tabbed-hunter2|indented-code-hunter2|overindented-hunter2|inline-hunter2|aligned-hunter2|commented-hunter2|\.plans|Secret|Plans for later|Archive|budget/);
  assert.deepEqual(result.fixShared, ["skills/release-notes/SKILL.md"]);
  assert.match(result.fixText, /"rule": "hidden-character"/);
  assert.doesNotMatch(result.fixText, /Tag the release|plugin\.json|private-notes|Private/);
  // The pack saved above clashes with the shared skill, so that clash is sent; the clash with the commands folder's
  // skill is not.
  assert.equal(result.fixText.match(/"rule": "name-clash"/g)?.length, 1);
  assert.match(result.fixText, /The library already has another skill with this name/);
  assert.deepEqual(result.hooksShared, ["hooks/SKILL.md"]);
  assert.match(result.unsafeRefusal, /invalid reply: reply has a key other than fix, name, description, files/);
  assert.doesNotMatch(result.unsafeRefusal, /morgan|Secret/);
  assert.match(refusals.longRefusal, /invalid reply: this computer cannot write files\[1\](?: \([A-Z0-9_]+\))?$/);
  assert.match(refusals.markedRefusal, /invalid reply: a fix request must carry every skill file; plans\/reference\/ledger\.md cannot be shared/);
  assert.doesNotMatch(refusals.markedRefusal, /morgan|Secret/);
  assert.match(result.kitText, /refers to [^,\n]+, which belongs to another skill and is saved only when that skill is chosen too\./);
  assert.doesNotMatch(result.kitText, /belongs to the skill in/);
  const ambiguous = "names a local path without quotes whose end cannot be told apart from the words after it; quote the path or remove it";
  assert.equal(result.ambiguousBuild.includes(`the request ${ambiguous}`), true, result.ambiguousBuild);
  assert.equal(result.commaBuild.includes(`the request ${ambiguous}`), true, result.commaBuild);
  assert.equal(result.dottedBuild.includes(`the request ${ambiguous}`), true, result.dottedBuild);
  assert.match(result.pastedBuild, /the request looks like it holds a credential/);
  assert.match(result.fencedBuild, /the request looks like it holds a credential/);
  assert.match(result.nestedBuild, /the request looks like it holds a credential/);
  assert.equal(result.punctuatedBuild.includes(`the request ${ambiguous}`), true, result.punctuatedBuild);
  assert.match(result.afterQuoteBuild, /the request looks like it holds a credential/);
  assert.equal(result.colonBuild.includes(`the request ${ambiguous}`), true, result.colonBuild);
  assert.match(result.paddedBuild, /the request looks like it holds a credential/);
  assert.match(result.continuedBuild, /the request looks like it holds a credential/);
  assert.match(result.quotedListBuild, /the request looks like it holds a credential/);
  assert.match(result.listedQuoteBuild, /the request looks like it holds a credential/);
  assert.match(result.tabbedBuild, /the request looks like it holds a credential/);
  assert.equal(result.unclosedBuild.includes(`the request ${ambiguous}`), true, result.unclosedBuild);
  assert.equal(result.unclosedShortBuild.includes(`the request ${ambiguous}`), true, result.unclosedShortBuild);
  assert.match(result.indentedCodeBuild, /the request looks like it holds a credential/);
  assert.match(result.overindentedBuild, /the request looks like it holds a credential/);
  assert.equal(typeof result.closedExcerptId, "string");
  assert.match(result.inlineBackticksBuild, /the request looks like it holds a credential/);
  assert.match(result.quotedRootBuild, /Keep "<local path>" and '<local path>' as `\/review` says\./);
  assert.doesNotMatch(result.quotedRootBuild, /Quoted Root|Quoted Drive/);
  assert.equal(result.unclosedDriveBuild.includes(`the request ${ambiguous}`), true, result.unclosedDriveBuild);
  assert.match(result.alignedBuild, /the request looks like it holds a credential/);
  assert.match(result.commentedBuild, /the request looks like it holds a credential/);
  for (const text of [result.unfinishedBuild, result.escapedUnfinishedBuild, result.crossedBuild, result.crossedEscapeBuild, result.crossedHtmlBuild, result.paddedOpenBuild, result.wideRunBuild, result.tagOpenBuild]) {
    assert.match(text, /names a local path without quotes whose end cannot be told apart/);
    assert.doesNotMatch(text, /Unfinished|CrossedBlock|CrossedEscape|CrossedHtml|Secret|TagOpen/);
  }
  assert.match(result.plainLinkBuild, /Keep \[notes\]\(<local path>\), \[drive\]\(<local path>\), \[nested\]\(<local path> "Notes"\), \[wrapped\]\(<local path>\n"Wrapped notes"\n\), \[titled\]\(<local path>\n"<local path>"\n\) and \[site\]\(https:\/\/example\.com\/public\) as \/review says\.\n\[ref\]: <local path>\nKeep "<local path>" apart from \/usr\/bin\/env\.\nKeep <<local path>>\.\nKeep <<local path>>\.\nKeep <<local path>>\.\nKeep "<local path>"\.\nKeep <\/usr>, <\/b> and <svg:g><svg:path d="M0"><\/svg:path><\/svg:g> beside \/usr\/bin\/env\.\nKeep \[escaped\]\(<local path> "Wrapped\\\nnotes"\)\.\nKeep \[bang\]\(<local path> "Wrapped\n<! wow"\)\.\nKeep "<local path>"\.\nKeep <!-- <svg:path> --> then <<local path>>\.\nKeep <svg:rect\n  x="1"><\/svg:rect > beside \/usr\/bin\/env\.\nKeep \[raw\]\(<local path> "Wrapped\n<\/pre> ok"\)\.\nKeep `<svg:path>` then <<local path>>\.\nKeep <svg:path d="<local path>"><\/svg:path>\.\n```\n<svg:path>\n````\nKeep <<local path>> after a long fence\.\nKeep \[tagged\]\(<local path> "<svg:path>t<<local path>>"\)\.\nKeep <svg:a>x \[y\]\(<<local path>>\)\.\nKeep a list-looking code line:\n\n    - <svg:h>\n\nThen <<local path>>\.\nKeep a span `x\n\nacross blocks <svg:g>y<\/svg:g> and `z`\.\nKeep <svg:g>See \/x<\/svg:g><local path>\.\nKeep \[opened\]\(<local path> "<svg:q>"\) then <<local path>>\.\n\n-      <svg:p>\n\nSpaced code: <<local path>>\.\n-    <svg:r>\n\nSpaced text: <\/svg:r>\.\nRule span `x\n\*\*\*\nAfter rule: <svg:g>y<\/svg:g> and `z`\.\nHtml span `x\n<div>\nAfter html: <svg:g>y<\/svg:g> and `z`\.\n\n> Quoted title: \[q\]\(<local path>\n> "<svg:u>"\) then <<local path>>\.\n\nDeep title: \[d\]\(<local path> "<svg:v>"\) then <<local path>>\.\nNo label: x\]\(<local path> "<svg:w>"\) then <\/svg:w>\.\nCode label: \[a `\]` b\]\(<local path> "<svg:c>"\) then <<local path>>\.\nLong dest: \[l\]\(<local path> "<svg:l>"\) then <<local path>>\.\n1\. First \[a\n2\. second \]\(<local path> "<svg:o>"\) then <\/svg:o>\.\n\n\[a\n\n```\ncode\n```\n\]\(<local path> "<svg:f>"\) then <\/svg:f>\.\n\n- First \[a\n- 2\. second \]\(<local path> "<svg:n>"\) then <\/svg:n>\.\n\n- First \[a\n  2\. second \]\(<local path> "<svg:m>"\) then <<local path>>\.\n\n- First \[a\n  2\. mid\n  3\. end \]\(<local path> "<svg:r>"\) then <<local path>>\.\n\n<!-- c -->\n2\. First \[a\n3\. second \]\(<local path> "<svg:k>"\) then <\/svg:k>\.\n\n<!--\nc\n-->\n2\. First \[a\n3\. second \]\(<local path> "<svg:z>"\) then <\/svg:z>\.\n\n<!--\n<div>\n-->\n2\. First \[a\n3\. second \]\(<local path> "<svg:y>"\) then <\/svg:y>\.\n\n<!--\n- a\n2\. b\n> q\n-->\n2\. First \[a\n3\. second \]\(<local path> "<svg:x>"\) then <\/svg:x>\.\n\n> <!--\n> c\n\n<svg:j>See<\/svg:j> end -->\n\n<!--\n```\n-->\n2\. First \[a\n3\. second \]\(<local path> "<svg:e>"\) then <\/svg:e>\.\n\n<pre>\n<svg:i>x<\/svg:i>\n<\/pre>\n\n<script>\n<svg:s>x<<local path>>\n<\/script>\n\n<script><svg:s>x<<local path>><\/script>\n\n<pre>\n\n    <svg:b>x<\/svg:b>\n<\/pre>\n\n> <pre>\n> Inline <script>x <svg:c3>y\n> <\/script\n> >\n> foo then <<local path>>.\n> <\/pre>\n\n-\t> <pre>\n\t> <script>x <svg:d2>y\n\t> <\/script\n\t> foo then <\/svg:d2>.\n\t> <\/pre>\n\n<pre>\n> <script>x <svg:e1>y\n<\/script\n>\nfoo then <<local path>>.\n<\/pre>\n\nR <svg:W a="`x> <svg:P>y<<local path>> `\.\n\n> <pre>\n> <svg:Q\n> b="<<local path>>">z\n> <svg:K><\/svg:K\n> <\/svg:K>\.\n> <\/pre>\n\nRC <<local path>> <svg:B>y<<local path>> `\./);
  // A complete quoted continuation closes its opener, so the later lone closer is cleaned; a form feed is not XML white
  // space, so that closer closes nothing and the later one pairs.
  assert.ok(result.wrapBuild.includes("W\n\n> <pre>\n> <svg:J>y</svg:J\n> >z then <<local path>>.\n> </pre>\n\nF <svg:F>y<<local path>> then </svg:F>."), result.wrapBuild);
  assert.doesNotMatch(result.plainLinkBuild, /PlainRoot|PlainDrive|PlainRef|PlainNested|PlainWrapped|PlainTitled|Title Path|SystemQuoted|Private|Standalone|EscapedWrap|Quoted Lead|BangTitle|NbspLead|RawClose|My Attr|TitleTag|AdjacentFile|TitleOpen|TitleCrlf|TitleQuote|TitleDeep|TitleNone|TitleCode|TitleLong|TitleOrd|TitleFence|TitleNest|TitleSame|TitleRun|TitleCom|TitleMul|TitleDiv|TitleLst|TitleFnc|<\/svg:p>|<\/svg:u>|<\/svg:v>|<\/svg:q>|<\/svg:h>|<\/svg:a>|2026|draft\)/);
  assert.equal(result.rootsFile, "---\nname: roots\ndescription: Keeps roots.\n---\n\nRead [notes](<local path>) and [site](https://example.com/public), then run /review.\nKeep <<local path>>.\nKeep <<local path>>.\nKeep <<local path>>.\nKeep \"<local path>\".\nKeep </usr>, </b> and <svg:g><svg:path d=\"M0\"></svg:path></svg:g> beside /usr/bin/env.\nKeep \"<local path>\".\nKeep <!-- <svg:path> --> then <<local path>>.\nKeep <svg:rect\n  x=\"1\"></svg:rect > beside /usr/bin/env.\nKeep [raw](<local path> \"Wrapped\n</pre> ok\").\nKeep `<svg:path>` then <<local path>>.\nKeep <svg:path d=\"<local path>\"></svg:path>.\n```\n<svg:path>\n````\nKeep <<local path>> after a long fence.\nKeep [tagged](<local path> \"<svg:path>t<<local path>>\").\nKeep <svg:a>x [y](<<local path>>).\nKeep a list-looking code line:\n\n    - <svg:h>\n\nThen <<local path>>.\nKeep a span `x\n\nacross blocks <svg:g>y</svg:g> and `z`.\nKeep <svg:g>See /x</svg:g><local path>.\nKeep [opened](<local path> \"<svg:q>\") then <<local path>>.\n\n-      <svg:p>\n\nSpaced code: <<local path>>.\n-    <svg:r>\n\nSpaced text: </svg:r>.\nRule span `x\n***\nAfter rule: <svg:g>y</svg:g> and `z`.\nHtml span `x\n<div>\nAfter html: <svg:g>y</svg:g> and `z`.\n\nCrlf title: [c](<local path>\r\n \"<svg:t>\") then <<local path>>.\n> Quoted title: [q](<local path>\n> \"<svg:u>\") then <<local path>>.\n\nDeep title: [d](<local path> \"<svg:v>\") then <<local path>>.\nNo label: x](<local path> \"<svg:w>\") then </svg:w>.\nCode label: [a `]` b](<local path> \"<svg:c>\") then <<local path>>.\nLong dest: [l](<local path> \"<svg:l>\") then <<local path>>.\n1. First [a\n2. second ](<local path> \"<svg:o>\") then </svg:o>.\n\n[a\n\n```\ncode\n```\n](<local path> \"<svg:f>\") then </svg:f>.\n\n- First [a\n- 2. second ](<local path> \"<svg:n>\") then </svg:n>.\n\n- First [a\n  2. second ](<local path> \"<svg:m>\") then <<local path>>.\n\n- First [a\n  2. mid\n  3. end ](<local path> \"<svg:r>\") then <<local path>>.\n\n<!-- c -->\n2. First [a\n3. second ](<local path> \"<svg:k>\") then </svg:k>.\n\n<!--\nc\n-->\n2. First [a\n3. second ](<local path> \"<svg:z>\") then </svg:z>.\n\n<!--\n<div>\n-->\n2. First [a\n3. second ](<local path> \"<svg:y>\") then </svg:y>.\n\n<!--\n- a\n2. b\n> q\n-->\n2. First [a\n3. second ](<local path> \"<svg:x>\") then </svg:x>.\n\n> <!--\n> c\n\n<svg:j>See</svg:j> end -->\n\n<!--\n```\n-->\n2. First [a\n3. second ](<local path> \"<svg:e>\") then </svg:e>.\n\n<pre>\n<svg:i>x</svg:i>\n</pre>\n\n<script>\n<svg:s>x<<local path>>\n</script>\n\n<script><svg:s>x<<local path>></script>\n\n<pre>\n\n    <svg:b>x</svg:b>\n</pre>\n\n> <pre>\n> Inline <script>x <svg:c3>y\n> </script\n> >\n> foo then <<local path>>.\n> </pre>\n\n-\t> <pre>\n\t> <script>x <svg:d2>y\n\t> </script\n\t> foo then </svg:d2>.\n\t> </pre>\n\n<pre>\n> <script>x <svg:e1>y\n</script\n>\nfoo then <<local path>>.\n</pre>\n\nR <svg:W a=\"`x> <svg:P>y<<local path>> `.\n\n> <pre>\n> <svg:Q\n> b=\"<<local path>>\">z\n> <svg:K></svg:K\n> </svg:K>.\n> </pre>\n\nRC <<local path>> <svg:B>y<<local path>> `.\n\n> <pre>\n> <svg:J>y</svg:J\n> >z then <<local path>>.\n> </pre>\n\nF <svg:F>y<<local path>> then </svg:F>.\n");
  assert.match(result.rootsFindings, /Line \d+ refers to <local path>, which is outside the skill and is not saved with it\./);
  // The check run on the machine still names the path it found; the same finding, by rule, file and line, reaches the
  // AI without it.
  type Found = { rule: string; file: string | null; line: number | null; message: string };
  const sameFinding = (finding: Found) => (other: Found) => other.rule === finding.rule && other.file === finding.file && other.line === finding.line;
  const localOutside = (JSON.parse(result.rootsLocal) as Found[]).find((finding) => finding.rule === "outside-skill" && /PlainRoot\.md/.test(finding.message))!;
  assert.match(localOutside.message, /PlainRoot\.md/);
  const sentOutside = (JSON.parse(result.rootsFindings) as Found[]).find(sameFinding(localOutside));
  assert.ok(sentOutside, "the review request carries the same finding");
  assert.doesNotMatch(sentOutside.message, /PlainRoot/);
  assert.doesNotMatch(result.rootsFindings, /PlainRoot|Standalone|Quoted Lead|NbspLead|RawClose|My Attr|TitleTag|AdjacentFile|TitleOpen|TitleCrlf|TitleQuote|TitleDeep|TitleNone|TitleCode|TitleLong|TitleOrd|TitleFence|TitleNest|TitleSame|TitleRun|TitleCom|TitleMul|TitleDiv|TitleLst|TitleFnc|<\/svg:p>|<\/svg:u>|<\/svg:v>|<\/svg:q>|<\/svg:h>|<\/svg:a>/);
  assert.deepEqual(result.rootsOmitted.sort(), ["roots/padded-open.md", "roots/tag-open.md", "roots/wide-run.md"].map((name) => `${name}: it names a local path without quotes whose end cannot be told apart from the words after it; quote the path or remove it`));
  assert.doesNotMatch(result.rootsText, /Secret|Padded|Wide|TagOpen/);
  assert.match(result.angledBuild, /Keep notes like \[notes\]\(<<local path>>\), \[budget\]\(<<local path>>\) and \[plan\]\( <<local path>>\),\n> \[quoted\]\(\n> <<local path>>\), \[escaped\]\(<<local path>>\) and \[root\]\(<<local path>>\),\n> \[drive\]\(<<local path>>\) and \[site\]\(<https:\/\/example\.com\/Public Page>\), in <b>bold<\/b>\./);
  assert.doesNotMatch(result.angledBuild, /acme|angle ledger|Angle Budget|Padded Budget|Quoted Budget|Escaped Budget|Escaped Root|Drive Root/);
  assert.equal(result.firstColonBuild.includes(`the request ${ambiguous}`), true, result.firstColonBuild);
  for (const text of [result.commaBuild, result.dottedBuild, result.pastedBuild, result.fencedBuild, result.nestedBuild, result.punctuatedBuild, result.afterQuoteBuild, result.colonBuild, result.paddedBuild, result.firstColonBuild, result.continuedBuild, result.quotedListBuild, result.listedQuoteBuild, result.tabbedBuild, result.unclosedBuild, result.unclosedShortBuild, result.indentedCodeBuild, result.overindentedBuild, result.unclosedDriveBuild, result.inlineBackticksBuild, result.alignedBuild, result.commentedBuild, result.unfinishedBuild, result.escapedUnfinishedBuild, result.crossedBuild, result.crossedEscapeBuild, result.crossedHtmlBuild]) assert.doesNotMatch(text, /morgan|Secret|Plans|plans|hunter2|team:alpha/);
  assert.equal(result.echoShown, "\uFEFFDrafts: <local path>.\nDrafts: <local path>.\n");
  const echoRecord = JSON.parse(fs.readFileSync(path.join(env.PACKDECK_HOME!, "drafts", result.echoId, "draft.json"), "utf8"));
  assert.deepEqual(fs.readFileSync(path.join(env.PACKDECK_HOME!, "drafts", result.echoId, echoRecord.preview.filesFolder, "echo-notes", "reference", "drafts.md")), Buffer.from(echoReference, "utf8"));

  // What an earlier validate left cannot be removed: on Windows a program works in it, elsewhere its owner may not
  // change it. The reply is still saved, with the trouble reported beside it, and the next validate removes it.
  const validate = (id: string, reply: string) => page.evaluate(async ([id, reply]) => {
    const saved = await (window as any).packdeckRequest("packdeck.draft.validate", { id, reply });
    return { description: saved.preview.description as string, cleanupWarning: saved.cleanupWarning as string | undefined };
  }, [id, reply]);
  const held = path.join(env.PACKDECK_HOME!, "drafts", result.echoId, "rev-5d1c3b7e-8a2f-4e6d-9b0c-1f2e3d4c5b6a", "held");
  fs.mkdirSync(held, { recursive: true });
  fs.writeFileSync(path.join(held, "SKILL.md"), "Interrupted.\n");
  let release: () => Promise<void>;
  if (process.platform === "win32") {
    const holder = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { cwd: held, stdio: "ignore", env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" } });
    await once(holder, "spawn");
    release = async () => { if (holder.exitCode === null && holder.signalCode === null) { holder.kill(); await once(holder, "exit"); } };
  } else {
    fs.chmodSync(held, 0o555);
    release = async () => fs.chmodSync(held, 0o755);
  }
  const tidy = JSON.stringify({ ...JSON.parse(echo), description: "Keeps notes tidy." });
  // Released before any assertion can end the test: a holder still running would keep the test process open.
  let tidyResult: Awaited<ReturnType<typeof validate>>;
  try {
    tidyResult = await validate(result.echoId, tidy);
  } finally {
    await release();
  }
  assert.deepEqual(tidyResult, { description: "Keeps notes tidy.", cleanupWarning: "Saved; the next validate tries again to remove what an earlier one left in the draft's scratch" });
  assert.ok(fs.existsSync(held));
  assert.deepEqual(await validate(result.echoId, echo), { description: "Keeps notes.", cleanupWarning: undefined });
  assert.ok(!fs.existsSync(held));

  // A lock left by a Packdeck process that ended, which the worker cannot retire as it stands. The step keeps its own
  // outcome, and once the hold ends the same worker's next write retires it.
  const stale = path.join(env.PACKDECK_HOME!, ".write-lock");
  const ended = Number(execFileSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], { encoding: "utf8" }));
  fs.mkdirSync(path.join(stale, "kept"), { recursive: true });
  fs.writeFileSync(path.join(stale, "owner.json"), JSON.stringify({ pid: ended }));
  fs.writeFileSync(path.join(stale, "kept", "notes.txt"), "Kept.\n");
  const attempt = (id: string, reply: string) => page.evaluate(async ([id, reply]) => {
    return (window as any).packdeckRequest("packdeck.draft.validate", { id, reply }).then(
      (saved: { preview: { description: string }; cleanupWarning?: string }) => ({ description: saved.preview.description, cleanupWarning: saved.cleanupWarning }),
      (error: { message?: string }) => ({ refused: String(error?.message ?? error) }));
  }, [id, reply]);
  const retiredLocks = () => fs.readdirSync(env.PACKDECK_HOME!).filter((entry) => entry.startsWith(".retired-lock-"));
  const staleDraft = path.join(env.PACKDECK_HOME!, "drafts", result.echoId);
  const savedDescription = () => JSON.parse(fs.readFileSync(path.join(staleDraft, "draft.json"), "utf8")).preview.description as string;
  const beforeStale = entries(staleDraft);
  if (process.platform === "win32") {
    // A program holds a file in the lock open without letting it be deleted, so Windows cannot move the lock: the
    // write cannot start and is refused. The file's path reaches the program as data, never as part of its script,
    // and the program says held only once the file is open; ending before that fails the test with its own words.
    const holder = spawn("powershell", ["-NoProfile", "-NonInteractive", "-Command", "$ErrorActionPreference = 'Stop'; $file = [IO.File]::Open($env:PACKDECK_HELD_FILE, 'Open', 'Read', 'Read'); [Console]::Out.WriteLine('held'); [Console]::Out.Flush(); Start-Sleep 60"],
      { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, PACKDECK_HELD_FILE: path.join(stale, "kept", "notes.txt") } });
    const reap = async () => { if (holder.pid !== undefined && holder.exitCode === null && holder.signalCode === null) { holder.kill(); await once(holder, "exit"); } };
    let heldResult: Awaited<ReturnType<typeof attempt>>;
    try {
      await new Promise<void>((resolve, reject) => {
        let out = "";
        let errors = "";
        holder.stdout!.on("data", (chunk) => { out += chunk; if (/^held\r?\n/.test(out)) resolve(); });
        holder.stderr!.on("data", (chunk) => { errors += chunk; });
        holder.once("error", reject);
        holder.once("exit", (code) => reject(new Error(`the holding program ended (${code}) before it held the file: ${errors}`)));
      });
      heldResult = await attempt(result.echoId, tidy);
    } finally {
      await reap();
    }
    assert.deepEqual(heldResult, { refused: "this computer cannot validate the reply (EPERM)" });
    assert.ok(fs.existsSync(path.join(stale, "kept", "notes.txt")));
    assert.deepEqual(retiredLocks(), []);
    assert.deepEqual(entries(staleDraft), beforeStale);
  }
  // A folder in the lock cannot have its file removed: on Windows an access rule denies deleting it, elsewhere its
  // owner may not change the folder. The lock is moved but cannot be removed, so the reply is saved with a warning
  // beside it.
  // Each rule is undone once made, even when a later one fails; the lock folder may by then have moved to a retired
  // name, so it is found again by its kept folder.
  const made = { folder: false, file: false };
  const unkeep = (): unknown[] => {
    const errors: unknown[] = [];
    const undo = (step: () => void) => { try { step(); } catch (error) { errors.push(error); } };
    for (const entry of fs.readdirSync(env.PACKDECK_HOME!)) {
      const kept = path.join(env.PACKDECK_HOME!, entry, "kept");
      if ((entry !== ".write-lock" && !entry.startsWith(".retired-lock-")) || !fs.existsSync(kept)) continue;
      if (process.platform !== "win32") {
        if (made.folder) undo(() => fs.chmodSync(kept, 0o755));
        continue;
      }
      // Removing the deny rules this fixture added for Everyone (S-1-1-0) restores deleting.
      if (made.file) undo(() => execFileSync("icacls", [path.join(kept, "notes.txt"), "/remove:d", "*S-1-1-0"], { stdio: "ignore" }));
      if (made.folder) undo(() => execFileSync("icacls", [kept, "/remove:d", "*S-1-1-0"], { stdio: "ignore" }));
    }
    return errors;
  };
  // The saved reply's files differ from the earlier preview's, so the draft's files can be told from the old ones.
  const tidied = JSON.stringify({ ...JSON.parse(tidy), files: [JSON.parse(echo).files[0], { path: "echo-notes/reference/drafts.md", text: "Drafts stay tidy.\n" }] });
  let staleResult: Awaited<ReturnType<typeof attempt>> | undefined;
  let staleError: unknown;
  try {
    const kept = path.join(stale, "kept");
    if (process.platform !== "win32") {
      fs.chmodSync(kept, 0o555);
      made.folder = true;
    } else {
      // Everyone may not delete anything in the folder, nor the file itself.
      execFileSync("icacls", [kept, "/deny", "*S-1-1-0:(DC)"], { stdio: "ignore" });
      made.folder = true;
      execFileSync("icacls", [path.join(kept, "notes.txt"), "/deny", "*S-1-1-0:(D)"], { stdio: "ignore" });
      made.file = true;
    }
    staleResult = await attempt(result.echoId, tidied);
  } catch (error) {
    staleError = error;
  }
  const undoErrors = unkeep();
  if (staleError !== undefined || undoErrors.length > 0) throw staleError !== undefined && undoErrors.length === 0 ? staleError : new AggregateError([...(staleError === undefined ? [] : [staleError]), ...undoErrors], "the lock fixture failed or could not undo its access rules");
  assert.deepEqual(staleResult, { description: "Keeps notes tidy.", cleanupWarning: "Packdeck could not finish releasing its write lock; the next Packdeck write tries again" });
  assert.ok(!fs.existsSync(stale));
  assert.equal(retiredLocks().length, 1);
  // The reply with the warning is the saved one: the draft names it, and its files are the reply's paths and bytes,
  // before the next validate replaces it.
  assert.equal(savedDescription(), "Keeps notes tidy.");
  const savedFolder = path.join(staleDraft, JSON.parse(fs.readFileSync(path.join(staleDraft, "draft.json"), "utf8")).preview.filesFolder);
  assert.deepEqual(entries(savedFolder), {
    "echo-notes": "folder",
    "echo-notes/SKILL.md": Buffer.from(JSON.parse(echo).files[0].text, "utf8").toString("base64"),
    "echo-notes/reference": "folder",
    "echo-notes/reference/drafts.md": Buffer.from("Drafts stay tidy.\n", "utf8").toString("base64"),
  });
  assert.deepEqual(await validate(result.echoId, echo), { description: "Keeps notes.", cleanupWarning: undefined });
  assert.ok(!fs.existsSync(stale));
  assert.deepEqual(retiredLocks(), []);

  // A fix reply whose restored private lines take a file over the size cap is refused before anything is written.
  const cap = 128 * 1024;
  const longPath = `Logs live in /home/morgan/${"release-log-".repeat(20)}.md.`;
  const capped = "---\nname: echo-notes\ndescription: Keeps notes.\n---\n\nRead the log\u200b.\n" + longPath + "\n" + "Keep the notes short.\n".repeat(5800);
  assert.ok(Buffer.byteLength(capped) < cap);
  const shownCapped = await page.evaluate(async ([id, reply]) => {
    const request = (window as any).packdeckRequest;
    await request("packdeck.draft.validate", { id, reply });
    const fix = await request("packdeck.draft.request", { id, fix: true });
    return JSON.parse(/\nFiles:\nBEGIN DATA\n([^]*?)\nEND DATA\n/.exec(fix.prompt.text)![1]) as { path: string; text: string }[];
  }, [result.echoId, JSON.stringify({ name: "echo-notes", description: "Keeps notes.", files: [{ path: "echo-notes/SKILL.md", text: capped }] })]);
  const grown = shownCapped[0].text.replaceAll("\u200b", "") + "Added notes for the team.\n".repeat(Math.ceil((cap - Buffer.byteLength(capped) + 1) / 26));
  assert.ok(Buffer.byteLength(grown) <= cap);
  const echoFolder = path.join(env.PACKDECK_HOME!, "drafts", result.echoId);
  const beforeCapped = entries(echoFolder);
  const cappedRefusal = await refuse(result.echoId, JSON.stringify({ fix: true, name: "echo-notes", description: "Keeps notes.", files: [{ path: shownCapped[0].path, text: grown }] }));
  assert.equal(cappedRefusal.includes("invalid reply: files[0] is over 131072 bytes once the lines the request cleaned are restored"), true, cappedRefusal);
  assert.deepEqual(entries(echoFolder), beforeCapped);
  assert.deepEqual(result.plansShared, ["plans/SKILL.md"]);
  assert.deepEqual(result.plansOmitted, [{ path: "plans/reference/ledger.md", reason: `it ${ambiguous}` }, { path: "plans/reference/where.md", reason: `it ${ambiguous}` }]);
  assert.equal(result.plansFix.includes(`a fix request must carry every skill file; plans/reference/ledger.md cannot be shared (it ${ambiguous})`), true, result.plansFix);
  for (const text of [result.ambiguousBuild, result.plansText, result.plansFix]) assert.doesNotMatch(text, /morgan|Secret|Plans live/);
  assert.deepEqual(result.checked, [false, ["no-tests"]]);
  // The scratch homes seed an installed Claude skill, which the snapshot lists as its own pack; the library holds only the built one.
  assert.deepEqual(result.packs, [["built:release-notes", ["claude", "codex"]]]);
  assert.deepEqual(result.profiles, []);
  assert.ok(fs.existsSync(path.join(env.PACKDECK_HOME!, "library", "built--release-notes", "files", "release-notes", "SKILL.md")));
});

journey("a Packdeck folder that cannot be set up is named by step and code in the panel and the bridge", { timeout: 60_000 }, async (t) => {
  const root = scratchRoot(t);
  const blocker = path.join(root, "blocker");
  fs.writeFileSync(blocker, "");
  const { page } = await launch(root, { ...scratch(root), PACKDECK_HOME: path.join(blocker, "packdeck") });
  const refusal = await page.evaluate(() => (window as any).packdeckRequest("packdeck.draft.build", { text: "Keep notes", agents: ["claude"], kind: "skill" }).then(() => "accepted", (error: { message?: string }) => String(error?.message ?? error)));
  for (const text of [await errorText(page), refusal]) {
    assert.match(text, /^this computer cannot set up the Packdeck folder \([A-Z]+\)$/);
    assert.doesNotMatch(text, /packdeck-desktop-|blocker/);
  }
});

journey("a refused command time limit shows its reason in the panel", { timeout: 60_000 }, async (t) => {
  const root = scratchRoot(t);
  const { page } = await launch(root, { ...scratch(root), PACKDECK_COMMAND_TIMEOUT_MS: "5m" });
  assert.equal(await errorText(page), "PACKDECK_COMMAND_TIMEOUT_MS must be a whole number of milliseconds above zero");
});

// Intent: the AI runner's plan: a Send can be cancelled, and quitting stops it and applies nothing. The Send
// here waits for its sign-in's refresh, held by this test process, with no network call. Its thread ends cancelled only
// when the quit stopped it; one left waiting names the lock's limit, or nothing when the app exits first. Its claim on
// the lock is gone after the quit, so the engine finished its own cleanup before it was stopped.
journey("quitting during a running Send stops it at once and applies nothing", { timeout: 180_000 + QUIT_ROOM_MS }, async (t) => {
  const root = scratchRoot(t);
  const env = scratch(root);
  const engine = engineFromEnv(env);
  const imported = engine.stageFolder(path.join(root, "matt"));
  engine.validateDraft(imported.id, { selection: imported.choices.map((choice: { code: string }) => choice.code) });
  engine.confirmDraft(imported.id);
  engine.createProfile("Source");
  engine.addToProfile("Source", "matt");
  const mix = engine.stageMix("Mixed", ["Source"]);
  const shown = engine.draftRequest(mix.id, "Only testing skills");
  const accounts = openAccounts(env.PACKDECK_ACCOUNTS_HOME!, env.PACKDECK_HOME!);
  accounts.save({ route: "codex", access: "expired-access", refresh: "expired-refresh", expires: Date.now() - 1000, accountId: "4f0c2d1e-9a8b-4c7d-8e6f-5a4b3c2d1e0f", connectedAt: Date.now() });
  const lock = path.join(env.PACKDECK_ACCOUNTS_HOME!, "codex.lock");
  fs.mkdirSync(lock);
  fs.writeFileSync(path.join(lock, "owner.json"), JSON.stringify({ pid: process.pid, token: "held-by-the-test" }));
  const app = await launch(root, env);
  const sending = app.page.evaluate(([id, sha256]) => (window as any).packdeckRequest("packdeck.send", { id, agent: "codex", request: sha256, text: "Only testing skills" }), [mix.id, shown.sha256!]).catch(() => undefined);
  // The Send's own claim on the lock, waiting beside the test's, shows it reached the refresh. On a busy Windows PC
  // the app took a minute to start and the Send then more than 20 s to reach the lock.
  await until("the Send to wait for the sign-in's lock", Date.now() + 60_000, () => fs.readdirSync(env.PACKDECK_ACCOUNTS_HOME!).some((name) => name.startsWith(".codex-claim-")), t.signal);
  await quit(t, app);
  await sending;
  const ended = engine.threads.get(mix.id)?.messages.flatMap((message) => (message.role === "event" ? [message.text] : []));
  assert.deepEqual(ended, ["Send to Codex stopped: Send cancelled"], "the quit cancelled the Send");
  assert.deepEqual(fs.readdirSync(env.PACKDECK_ACCOUNTS_HOME!).filter((name) => name.startsWith(".codex-")), []);
  assert.equal(engine.inspectDraft(mix.id).selection, null);
  assert.equal(JSON.parse(fs.readFileSync(path.join(lock, "owner.json"), "utf8")).token, "held-by-the-test");
  assert.equal(accounts.read("codex")!.refresh, "expired-refresh");
});

// Intent: the AI runner's plan: a sign-in can be cancelled, and quitting stops it at once, also when the panel
// has asked for no answer since it showed the link, so no request of the panel's keeps the quit waiting. The
// ChatGPT return address was free before the app started and answers once the sign-in starts, so Packdeck
// opened it; the quit closes it, where a sign-in left running would hold it and the quit for its 15-minute limit.
// That the quit waits for the engine's acknowledgement is owned by test/desktop-requests.test.ts. Other Packdeck test
// runs on the same computer open this fixed port too, so the test skips when another program took it meanwhile.
test("quitting during a sign-in the panel is not waiting on stops it at once, closes its return address and saves nothing", { timeout: 120_000 + QUIT_ROOM_MS }, async (t) => {
  if (await answers(1455, t.signal)) return t.skip("another program holds the ChatGPT return port 1455");
  const root = scratchRoot(t);
  const env = scratch(root);
  const app = await launch(root, env);
  const request = app.page.evaluate(() => (window as any).packdeckRequest("packdeck.account.connect", { route: "codex" }));
  const takenMeanwhile = await answeredDuring(1455, request, t.signal);
  const started = await request;
  assert.match(started.event.url, /^https:\/\/auth\.openai\.com\/oauth\/authorize\?/);
  // A Packdeck that reports the port busy opened nothing there, so whatever answered was another program, and
  // Packdeck rightly reported it busy; this test then has nothing left to show.
  if (started.portBusy && takenMeanwhile) return t.skip("another program took the ChatGPT return port 1455 while the app started");
  assert.equal(started.portBusy, false);
  assert.equal(await answers(1455, t.signal), true, "the sign-in opened its return address");
  const askedAt = askToQuit(app);
  while (await answers(1455, t.signal)) await delay(50, undefined, { signal: t.signal });
  t.diagnostic(`the sign-in closed its return address ${Date.now() - askedAt} ms after the quit was asked`);
  await waitForQuit(t, app, askedAt);
  assert.equal(fs.existsSync(path.join(env.PACKDECK_ACCOUNTS_HOME!, "codex.json")), false);
});

// Whether something accepts a connection on a local TCP port. Only a refused connection means nothing listens there:
// on a busy Windows PC a connect to a listening port also failed now and then with EADDRINUSE, so any other failure is
// read again, and one that persists fails the test. The test's signal ends a read in flight.
async function answers(port: number, signal: AbortSignal): Promise<boolean> {
  for (let attempt = 1; ; attempt++) {
    const socket = net.connect({ port, host: "127.0.0.1", signal });
    const error = await once(socket, "connect").then(() => null, (error: NodeJS.ErrnoException) => error);
    socket.destroy();
    signal.throwIfAborted();
    if (!error) return true;
    if (error.code === "ECONNREFUSED") return false;
    if (attempt === 20) throw new Error(`could not read local port ${port}: ${error.message}`);
    await delay(50, undefined, { signal });
  }
}

// Reads a local TCP port every 50 ms until the work settles, failed or not, then answers whether anything accepted a
// connection there at any read, the last one taken after it settled.
async function answeredDuring(port: number, work: Promise<unknown>, signal: AbortSignal): Promise<boolean> {
  let settled = false;
  work.then(() => (settled = true), () => (settled = true));
  let seen = false;
  while (!settled) {
    if (await answers(port, signal)) seen = true;
    await delay(50, undefined, { signal });
  }
  return (await answers(port, signal)) || seen;
}

// Asks the app to quit as each system's Quit does: closing the last window on Windows, and on macOS and Linux the
// SIGTERM Electron treats as its menu's Quit, since closing the window does not quit on macOS. Answers when it asked.
function askToQuit(app: App): number {
  assert.equal(electronEnded(app.process, app.main), false, "the app was running when asked to quit");
  if (windows) app.page.evaluate(() => window.close()).catch(() => undefined);
  else terminate(app.process, app.main);
  return Date.now();
}

// Waits for the app to exit with no bound of its own: on a Windows PC under heavy load a quit took 2 s to 3 minutes,
// even when Packdeck stopped its work at once. A test checks that its quit stopped the work by the work's own signs, and
// an app that never exits fails at the test's time limit, which allows QUIT_ROOM_MS for each quit.
async function waitForQuit(t: import("node:test").TestContext, app: App, askedAt: number): Promise<void> {
  await until("the app to quit", Infinity, () => electronEnded(app.process, app.main), t.signal);
  t.diagnostic(`the app quit ${Date.now() - askedAt} ms after it was asked`);
}

async function quit(t: import("node:test").TestContext, app: App): Promise<void> {
  await waitForQuit(t, app, askToQuit(app));
}

// The packaging config's fuses must be what the packaged app carries.
test("the packaged app carries every configured fuse", { skip: (!packaged || packaged.endsWith(".AppImage")) && "needs an unpacked packaged app in PACKDECK_DESKTOP_EXE" }, async () => {
  const config: Record<string, boolean> = JSON.parse(fs.readFileSync(path.join(desktop, "package.json"), "utf8")).build.electronFuses;
  const wire = await fuses.getCurrentFuseWire(packaged!);
  const configured = Object.entries(config).filter(([name]) => name !== "resetAdHocDarwinSignature");
  assert.equal(configured.length, 6);
  for (const [name, wanted] of configured) {
    const fuse = fuses.FuseV1Options[(name[0].toUpperCase() + name.slice(1)) as keyof typeof fuses.FuseV1Options];
    assert.equal(wire[fuse as keyof typeof wire], wanted ? fuseConstants.FuseState.ENABLE : fuseConstants.FuseState.DISABLE, name);
  }
});

journey("native titlebar geometry leaves the Packdeck mark, sheet and keyboard focus clear", { timeout: 120_000 + QUIT_ROOM_MS }, async (t) => {
  const root = scratchRoot(t, "packdeck-desktop-titlebar-");
  const { page } = await launch(root, scratch(root));
  const mac = process.platform === "darwin";
  const integrated = mac || windows;
  const drag = page.locator(".window-drag-surface");
  assert.equal(await drag.count(), integrated ? 1 : 0, "only macOS and Windows integrate the native titlebar");
  if (integrated) {
    await page.waitForFunction(() => (navigator as Navigator & { windowControlsOverlay: { visible: boolean } }).windowControlsOverlay?.visible);
    assert.equal(await drag.evaluate((element) => getComputedStyle(element).getPropertyValue("-webkit-app-region")), "drag", "the empty titlebar can drag the window");
  }
  if (mac) {
    for (const reducedMotion of ["reduce", "no-preference"] as const) {
      await page.emulateMedia({ reducedMotion });
      await page.setViewportSize({ width: 1180, height: 560 });
      await page.waitForFunction(() => document.querySelector('[data-testid="sheet"]')!.getBoundingClientRect().top === 8);
      await page.evaluate(() => {
        const sidebar = document.querySelector('[data-slot="sidebar"]')!;
        (window as any).titlebarCollapse = new Promise((resolve) => {
          const observer = new MutationObserver(async () => {
            if (sidebar.getAttribute("data-state") !== "collapsed") return;
            observer.disconnect();
            const frames = [];
            for (let i = 0; i < 8; i++) {
              await new Promise((paint) => requestAnimationFrame(paint));
              const sheet = document.querySelector('[data-testid="sheet"]')!.getBoundingClientRect();
              const overlay = (navigator as any).windowControlsOverlay.getTitlebarAreaRect();
              if (sheet.left < overlay.left) frames.push({ sheetTop: sheet.top, nativeBottom: overlay.bottom });
            }
            resolve(frames);
          });
          observer.observe(sidebar, { attributes: true, attributeFilter: ["data-state"] });
        });
      });
      await page.setViewportSize({ width: 760, height: 560 });
      const frames: Array<{ sheetTop: number; nativeBottom: number }> = await page.evaluate(() => (window as any).titlebarCollapse);
      assert.ok(frames.length > 0, `${reducedMotion}: a frame reached the overhang`);
      assert.ok(frames.every(({ sheetTop, nativeBottom }) => sheetTop > nativeBottom), `${reducedMotion}: drawn rail widths leave the sheet clear during collapse: ${JSON.stringify(frames)}`);
    }
  }
  for (const colorScheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme, reducedMotion: "reduce" });
    for (const width of [760, 1180]) {
      await page.setViewportSize({ width, height: 560 });
      for (const step of [0, -3, 5]) {
        const zoom = await page.evaluate(async (step) => {
          const bridge = (window as any).packdeckZoom;
          let factor = await bridge.set("reset");
          for (let i = 0; i < Math.abs(step); i++) factor = await bridge.set(step < 0 ? "out" : "in");
          return factor;
        }, step);
        const sizes = await (await page.waitForFunction(({ mac, integrated, width, zoom }) => {
          const rect = (selector: string) => document.querySelector(selector)?.getBoundingClientRect().toJSON();
          const overlay = (navigator as any).windowControlsOverlay?.getTitlebarAreaRect().toJSON();
          const drag = rect(".window-drag-surface");
          const sheet = rect('[data-testid="sheet"]');
          if (mac) {
            const narrow = matchMedia("(max-width: 900px)").matches;
            const measured = rect('[data-slot="sidebar-gap"]').width;
            const stored = parseFloat(getComputedStyle(document.querySelector("#app")!).getPropertyValue("--window-sidebar-width"));
            // Compare the layout units that Chromium uses for resize observation.
            const layoutUnits = (px: number) => Math.trunc(px * 64);
            if ((zoom === 1 && narrow !== (width === 760)) || layoutUnits(measured) !== layoutUnits(narrow ? 60 : 76) || layoutUnits(stored) !== layoutUnits(measured)) return false;
          }
          if (integrated && (!overlay?.width || !(["left", "top", "right"] as const).every((edge) => Math.abs(drag[edge] - overlay[edge]) <= 1))) return false;
          return { overlay, drag, sheet, brand: rect('[data-slot="packdeck-brand"]') };
        }, { mac, integrated, width, zoom }, { timeout: 3000 }).catch(async (cause) => {
          const snapshot = await page.evaluate(() => {
            const app = document.querySelector("#app")!;
            const rail = document.querySelector('[data-slot="sidebar-gap"]')!.getBoundingClientRect();
            const drag = document.querySelector(".window-drag-surface")?.getBoundingClientRect().toJSON();
            return { viewport: innerWidth, narrow: matchMedia("(max-width: 900px)").matches, rail: rail.width,
              stored: getComputedStyle(app).getPropertyValue("--window-sidebar-width"), drag,
              overlay: (navigator as any).windowControlsOverlay?.getTitlebarAreaRect().toJSON() };
          });
          throw new Error(`${colorScheme}, ${width}px, zoom ${zoom}: layout did not settle: ${JSON.stringify(snapshot)}`, { cause });
        })).jsonValue();
        const label = `${colorScheme}, ${width}px, zoom ${zoom}`;
        if (integrated) {
          assert.ok(sizes.overlay.width > 0 && sizes.overlay.height > 0, label);
          assert.ok(sizes.drag.height > 0 && sizes.drag.bottom <= sizes.overlay.bottom + 1, `${label}: drag stays in the native titlebar area`);
          assert.ok(sizes.brand.top > sizes.overlay.bottom, `${label}: mark clears native controls`);
          const beside = mac && sizes.overlay.left > 0 && sizes.overlay.left <= sizes.sheet.left;
          if (beside) {
            assert.equal(sizes.sheet.top, 8, `${label}: the sheet reclaims the top beside the traffic lights`);
            assert.ok(sizes.drag.height <= 16, `${label}: only the empty top edge can drag over the sheet`);
            const edgeDrags = await page.evaluate(() => {
              const hit = new Set(document.elementsFromPoint(200, 12));
              // Electron applies app regions in document order, not visual stacking order.
              const lastRegion = [...document.querySelectorAll("#app *")].findLast((element) =>
                hit.has(element) && ["drag", "no-drag"].includes(getComputedStyle(element).getPropertyValue("-webkit-app-region")));
              return lastRegion?.matches(".window-drag-surface");
            });
            assert.equal(edgeDrags, true, `${label}: the empty top edge of the sheet can drag`);
          } else {
            assert.ok(sizes.sheet.top > sizes.overlay.bottom, `${label}: sheet clears overhanging native controls`);
          }
          if (mac && zoom === 1) assert.equal(beside, width === 1180, `${label}: native control boundary ${sizes.overlay.left}px vs. rail edge ${sizes.sheet.left}px`);
        } else {
          assert.ok(!sizes.overlay?.height, `${label}: Linux has no app overlay`);
          assert.equal(sizes.sheet.top, 8, `${label}: Linux's standard sheet margin is unchanged`);
        }
      }
    }
    await page.locator("#nav button").first().focus();
    await page.keyboard.press("Shift+Tab");
    const search = page.getByRole("button", { name: "Search or ask", exact: true });
    assert.equal(await search.evaluate((button) => button === document.activeElement), true);
    await page.keyboard.press("Enter");
    await page.getByRole("listbox", { name: "Command palette results" }).waitFor();
    const dialog = page.getByRole("dialog", { name: "Command palette" });
    assert.equal(await dialog.evaluate((element) => getComputedStyle(element).getPropertyValue("-webkit-app-region")), "no-drag", "open dialogs override the titlebar drag area");
    await page.keyboard.press("Escape");
  }

  {
    await page.evaluate(() => (window as any).packdeckZoom.set("reset"));
    await page.setViewportSize({ width: 760, height: 560 });
    // Use the Windows layout even on the Linux CI host, which has no native app drag surface.
    await page.evaluate(() => {
      const app = document.getElementById("app")!;
      app.dataset.windowChrome = "windows";
      if (!app.querySelector(".window-drag-surface")) {
        const surface = document.createElement("div");
        surface.className = "window-drag-surface";
        app.prepend(surface);
      }
    });
    await page.getByRole("button", { name: "Other ways to start", exact: true }).click();
    await page.locator('[data-focus-key="profiles-import"]').click();
    const dialog = page.getByRole("dialog", { name: "Import profiles", exact: true });
    await dialog.locator("#profile-import-json").fill(JSON.stringify({
      format: "packdeck-profiles", version: 1, packs: [], tags: {},
      profiles: Array.from({ length: 36 }, (_, i) => ({ name: `Example profile ${i + 1}`, members: [] })),
    }));
    await dialog.getByRole("button", { name: "Preview import" }).click();
    await dialog.getByTestId("profile-import-preview").waitFor();
    await dialog.evaluate(async (element) => { await Promise.all(element.getAnimations().map((animation) => animation.finished)); });
    const close = dialog.getByRole("button", { name: "Close", exact: true });
    for (const colorScheme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme, reducedMotion: "reduce" });
      for (const captionHeight of [31, 23, 42, 1, 2, 0]) {
        await page.evaluate((height) => document.documentElement.style.setProperty("--window-caption-height", `${height}px`), captionHeight);
        const readGeometry = () => dialog.evaluate((element) => {
          const app = document.getElementById("app")!;
          const surface = app.querySelector(".window-drag-surface")!;
          const style = getComputedStyle(surface);
          return {
            popup: element.getBoundingClientRect().toJSON(),
            button: element.querySelector('[data-slot="dialog-close"]')!.getBoundingClientRect().toJSON(),
            dragHeight: surface.getBoundingClientRect().height,
            sheetTop: app.querySelector('[data-testid="sheet"]')!.getBoundingClientRect().top,
            chrome: app.dataset.windowChrome,
            height: style.getPropertyValue("--window-caption-height"),
            drag: style.getPropertyValue("--window-drag-height"),
            computedDragHeight: style.height,
            popupMaxHeight: getComputedStyle(element).maxHeight,
            inset: style.getPropertyValue("--window-sheet-inset"),
          };
        });
        const expected = captionHeight > 2 ? captionHeight : 0;
        const label = `${colorScheme}, Windows caption ${captionHeight}px`;
        let geometry = await readGeometry();
        // A synthetic caption can update its CSS value before Chromium uses it for layout.
        await until(`${label} to settle`, Date.now() + 3000, async () => {
          geometry = await readGeometry();
          return geometry.dragHeight === expected && geometry.sheetTop === expected + 8;
        }, t.signal).catch((cause) => {
          throw new Error(`${label}: only a usable titlebar has a drag region and sheet inset: ${JSON.stringify(geometry)}`, { cause });
        });
        const { popup, button } = geometry;
        assert.ok(button.y >= expected && popup.y >= expected && popup.bottom <= 560, `${label}: tall dialog and Close fit below the caption: ${JSON.stringify(geometry)}`);
        assert.equal(geometry.dragHeight, expected, `${label}: only a usable titlebar has a drag region`);
        assert.equal(geometry.sheetTop, expected + 8, `${label}: the sheet follows the usable caption`);
      }
    }
    await close.click();
    await dialog.waitFor({ state: "hidden" });
  }
});

// Intent: PACK-81 Part 1 — Settings Display zoom controls clamp between 75% and 150%, step on 10% grid, show HUD pill, and persist across restart.
journey("Settings Display zoom controls clamp between 75% and 150%, step on 10% grid, and persist across restart", { timeout: 120_000 + 2 * QUIT_ROOM_MS }, async (t) => {
  const root = scratchRoot(t, "packdeck-desktop-zoom-");
  const env = scratch(root);
  const app1 = await launch(root, env);
  const { page } = app1;
  // Playwright's waitForFunction takes the promise of an async check as a yes, whatever it resolves to, so this polls here.
  const waitZoom = async (expected: number, on = page) => {
    await until(`the app's zoom to be ${expected}`, Date.now() + 30_000, async () => (await on.evaluate(() => (window as any).packdeckZoom.get())) === expected, t.signal);
  };

  await tab(page, "Settings");
  assert.equal(await page.evaluate(() => (window as any).packdeckZoom.get()), 1);
  // The note leaves after 1.5 seconds, which on a busy computer can be before the click returns, so the page records it.
  await page.evaluate(() => {
    new MutationObserver((_, observer) => {
      const note = document.querySelector<HTMLElement>('[data-testid="zoom-hud"]');
      if (!note?.checkVisibility({ visibilityProperty: true })) return;
      (window as any).zoomNote = note.innerText;
      observer.disconnect();
    }).observe(document.body, { childList: true, subtree: true });
  });
  await page.getByRole("button", { name: "Zoom in" }).click();
  assert.equal(await (await page.waitForFunction(() => (window as any).zoomNote)).jsonValue(), "110%");
  await waitZoom(1.1);

  // Zooming past 130% folds the sidebar and slides these buttons, so a mouse press can start on one and end beside it,
  // which is no click. The keyboard presses the button wherever it is.
  for (let i = 0; i < 4; i += 1) await page.getByRole("button", { name: "Zoom in" }).press("Enter");
  await waitZoom(1.5);
  await page.waitForFunction(() => document.querySelector('button[aria-label="Reset zoom"]')?.textContent === "150%");
  assert.equal(await page.getByRole("button", { name: "Reset zoom" }).innerText(), "150%");
  assert.equal(await page.getByRole("button", { name: "Zoom in" }).isDisabled(), true);

  await page.getByRole("button", { name: "Zoom out" }).press("Enter");
  await waitZoom(1.4);
  await page.getByRole("button", { name: "Reset zoom" }).press("Enter");
  await waitZoom(1);
  for (let i = 0; i < 3; i += 1) await page.getByRole("button", { name: "Zoom out" }).press("Enter");
  await waitZoom(0.75);
  await page.waitForFunction(() => document.querySelector('button[aria-label="Reset zoom"]')?.textContent === "75%");
  assert.equal(await page.getByRole("button", { name: "Zoom out" }).isDisabled(), true);

  await page.getByRole("button", { name: "Zoom in" }).press("Enter");
  await waitZoom(0.8);
  await page.getByRole("button", { name: "Zoom in" }).press("Enter");
  await waitZoom(0.9);
  await page.getByRole("button", { name: "Zoom in" }).press("Enter");
  await waitZoom(1);
  await page.getByRole("button", { name: "Zoom in" }).press("Enter");
  await waitZoom(1.1);

  await quit(t, app1);

  const app2 = await launch(root, env);
  assert.equal(await app2.page.evaluate(() => (window as any).packdeckZoom.get()), 1.1);
  await tab(app2.page, "Settings");
  await app2.page.getByRole("button", { name: "Reset zoom" }).click();
  await waitZoom(1, app2.page);
  await app2.page.getByRole("button", { name: "Zoom out" }).click();
  await waitZoom(0.9, app2.page);
  await app2.page.waitForFunction(() => document.querySelector('button[aria-label="Reset zoom"]')?.textContent === "90%");
  await quit(t, app2);
});


// PACK-312: enable display without writing agent settings, then distinguish a settings switch from a folder move.
journey("Infinitary crew badges show the winning copy and stay read-only", { timeout: 150_000 + 7 * SHOT_ROOM_MS + QUIT_ROOM_MS }, async (t) => {
  const root = scratchRoot(t, "packdeck-desktop-crew-");
  const env = scratch(root);
  env.PACKDECK_AGENTS_SKILLS = path.join(root, ".agents", "skills");
  env.PACKDECK_CLAUDE_HOME = path.join(root, ".claude");
  env.PACKDECK_CLAUDE_SKILLS = path.join(env.PACKDECK_CLAUDE_HOME, "skills");
  const file = path.join(env.PACKDECK_CLAUDE_HOME, "settings.json");
  const initialSettings = '{"skillOverrides":{},"enabledPlugins":{}}\n';
  fs.mkdirSync(env.PACKDECK_CLAUDE_HOME, { recursive: true });
  fs.writeFileSync(file, initialSettings);
  for (const [from, parent, name] of [
    [path.join(fixtures, "ub", "skills", "ub-mode"), env.PACKDECK_AGENTS_SKILLS, "ub-mode"],
    [path.join(fixtures, "ub", "skills", "ub-mode"), env.PACKDECK_CLAUDE_SKILLS, "ub-mode"],
    [path.join(fixtures, "matt", "skills", "tdd"), env.PACKDECK_AGENTS_SKILLS, "tdd"],
  ]) fs.cpSync(from, path.join(parent, name), { recursive: true });

  const reply = path.join(root, "crew-reply.txt");
  const calls = path.join(root, "crew-calls.txt");
  const channel = "inf:settings:personal-resources:get";
  if (!windows) fs.writeFileSync(path.join(programFolder(root), "infinitary-axi"), `#!/bin/sh\nprintf '%s\\n' "$*" >> ${shellQuote(calls)}\nexec /bin/cat ${shellQuote(reply)}\n`, { mode: 0o755 });
  fs.writeFileSync(reply, JSON.stringify({ channel, value: true }));
  const app = await launch(root, env);
  const { page } = app;
  await page.setViewportSize({ width: 1180, height: 760 });
  await page.emulateMedia({ colorScheme: "light", reducedMotion: "reduce" });
  const badge = page.getByTestId("crew-badge");
  const crewPlugin = page.locator('[data-plugin="agent:infinitary-crew"]');
  const setBadge = async (on: boolean) => {
    await tab(page, "Plugins");
    const toggle = crewPlugin.getByRole("switch");
    await toggle.waitFor();
    await toggle.click();
    const apply = page.getByTestId("change-card").getByRole("button", { name: "Apply", exact: true });
    await apply.and(page.locator(":not([disabled])")).click();
    await idle(page);
    await crewPlugin.getByRole("switch", { name: `Infinitary crew ${on ? "on" : "off"}`, exact: true }).waitFor();
    assert.equal(await toggle.getAttribute("aria-checked"), String(on));
  };
  // Show details puts the badge on each row; without it the skill's panel says the same.
  await tab(page, "Settings");
  await page.getByRole("switch", { name: "Show details" }).click();
  await tab(page, "Installed");
  await page.locator('[data-skill-key="installed:claude:ub-mode"]').getByTestId("row-details").waitFor();
  assert.equal(await badge.count(), 0);
  await setBadge(true);
  assert.equal(fs.readFileSync(file, "utf8"), initialSettings, "the badge switch writes only Packdeck's record");
  await crewPlugin.scrollIntoViewIfNeeded();
  await shot(page, "crew-plugins-on");
  await tab(page, "Installed");
  const copy = (place: string, name = "ub-mode") => page.locator(`[data-skill-key="installed:${place}:${name}"]`);
  const claude = copy("claude");
  await claude.getByTestId("crew-badge").waitFor();
  assert.equal(await claude.getByTestId("crew-badge").innerText(), "Infinitary crew: reads the copy in ~/.agents/skills");
  assert.equal(await copy("agents").getByTestId("crew-badge").innerText(), "Infinitary crew: reads this copy");
  assert.equal(await claude.getByRole("button", { name: /Infinitary crew/ }).count(), 0, "there is no crew skill switch");
  assert.match((await (await agentSwitch(page, copy("agents", "tdd"), "Kimi")).getAttribute("aria-label"))!, /also turns off .*Infinitary crew/);
  await closeInspector(page);
  assert.match((await (await agentSwitch(page, copy("agents"), "Kimi")).getAttribute("aria-label"))!, /also turns off (?!.*Infinitary crew)/);
  await closeInspector(page);
  await (await agentSwitch(page, claude, "Claude")).click();
  await idle(page);
  await panelOf(page).getByText("Off for Claude Code, but Infinitary's crew still reads ub-mode from ~/.agents/skills.", { exact: true }).waitFor();
  await closeInspector(page);
  await claude.getByText("Off for Claude Code, but Infinitary's crew still reads ub-mode from ~/.agents/skills.", { exact: true }).waitFor();
  await page.locator("#messages").getByText("Infinitary's crew still reads ub-mode from ~/.agents/skills.", { exact: false }).waitFor();
  await page.locator("#messages").getByText("Infinitary crew: start a new task", { exact: false }).waitFor();
  await shot(page, "crew-card-warning");
  await view(page, "Tiles");
  await claude.getByTestId("crew-badge").waitFor();
  await shot(page, "crew-tiles-warning");
  await (await agentSwitch(page, copy("agents"), "Kimi")).click();
  await idle(page);
  await closeInspector(page);
  await claude.getByText("Infinitary crew: reads this copy", { exact: true }).waitFor();
  await page.locator("#messages").getByText("Infinitary's crew now reads the copy of ub-mode in ~/.claude/skills.", { exact: false }).waitFor();
  await shot(page, "crew-folder-fallback");

  const cli = (...args: string[]) => execFileSync(process.execPath, [path.resolve(desktop, "../src/cli.ts"), ...args], { env, encoding: "utf8" });
  cli("add", path.join(root, "matt"));
  cli("profile", "create", "Daily");
  cli("profile", "add", "Daily", "--pack", "matt");
  cli("on", "Daily");
  const registry = path.join(env.PACKDECK_CLAUDE_HOME!, "plugins", "installed_plugins.json");
  fs.mkdirSync(path.dirname(registry), { recursive: true });
  fs.writeFileSync(registry, JSON.stringify({ version: 2, plugins: {
    "pd-daily@packdeck": [{ scope: "user", installPath: path.join(env.PACKDECK_HOME!, "generated", "marketplace", "plugins", "pd-daily") }],
  } }));
  await rescan(page);
  await tab(page, "Installed");
  const search = page.getByRole("searchbox", { name: "Search skills" });
  await search.fill("grill-with-docs");
  const library = page.locator('[data-skill-key^="matt:"]').filter({ hasText: "grill-with-docs" });
  await library.getByText("Infinitary crew: reads it through Daily", { exact: true }).waitFor();
  await shot(page, "crew-profile-copy");
  await search.clear();

  await tab(page, "Settings");
  const source = page.getByLabel("Infinitary crew source");
  const row = page.getByRole("row", { name: "Infinitary crew" });
  await source.scrollIntoViewIfNeeded();
  assert.match(await row.innerText(), /Shows only\s+Start a new task/);
  assert.equal(await source.inputValue(), "your-word");
  assert.equal(fs.existsSync(calls), false, "Packdeck switch never calls Infinitary");
  await source.selectOption("ask-infinitary");
  await idle(page);
  assert.equal(await source.inputValue(), "ask-infinitary");
  await source.scrollIntoViewIfNeeded();
  await shot(page, "crew-settings-source");
  if (!windows) {
    assert.match(await row.innerText(), /Badges on/);
    assert.ok(fs.readFileSync(calls, "utf8").trim().split("\n").every((line) => line === `api ${channel} --json`));
  }
  fs.writeFileSync(reply, "error: Infinitary not open\ncode: NO_CHANNEL\n");
  await rescan(page);
  await tab(page, "Settings");
  await row.getByText("Infinitary's switch unknown").waitFor();
  await tab(page, "Installed");
  await claude.getByText("Infinitary crew: switch unknown").waitFor();
  assert.equal(await claude.getByText(/still reads/).count(), 0);
  await shot(page, "crew-unknown");
  await setBadge(false);
  const before = fs.existsSync(calls) ? fs.readFileSync(calls, "utf8") : null;
  await tab(page, "Installed");
  await rescan(page);
  assert.equal(await badge.count(), 0);
  assert.equal(fs.existsSync(calls) ? fs.readFileSync(calls, "utf8") : null, before, "disabled badges never ask Infinitary");
  t.diagnostic("Both source choices and read-only badges worked; moving the winning folder handed the name to the second copy.");
  await quit(t, app);
});

// User request (fewer controls in the Library): a skill shows its name, one line, its agents and one switch. The tick box
// and Test show when someone points at the skill or reaches it by keyboard, in space kept for them; the rest is in its panel.
test("a skill shows its tick box and Test only when pointed at or reached by keyboard, and nothing moves", { timeout: 120_000 + 2 * SHOT_ROOM_MS + QUIT_ROOM_MS }, async (t) => {
  const root = scratchRoot(t, "packdeck-desktop-quiet-");
  const env = scratch(root);
  for (const name of ["commit-message", "release-notes"]) {
    fs.mkdirSync(path.join(env.PACKDECK_CLAUDE_SKILLS!, name), { recursive: true });
    fs.writeFileSync(path.join(env.PACKDECK_CLAUDE_SKILLS!, name, "SKILL.md"), `---\nname: ${name}\ndescription: Writes the ${name.replace("-", " ")} from the staged changes.\n---\n`);
  }
  const app = await launch(root, env);
  const { page } = app;
  await page.setViewportSize({ width: 1180, height: 760 });
  await page.emulateMedia({ reducedMotion: "reduce" });
  await rescan(page);
  await tab(page, "Installed");
  await idle(page);
  const skill = (name: string) => page.locator(`[data-skill-key="installed:claude:${name}"]`);
  const tick = (name: string) => skill(name).getByRole("checkbox", { name: `Select ${name}` });
  const test = (name: string) => skill(name).getByRole("button", { name: `Test ${name} in terminal` });
  // Playwright calls a see-through element visible, so this reads the opacity a person sees.
  const seen = (item: Locator) => item.evaluate((node) => {
    let opacity = 1;
    for (let at: Element | null = node; at; at = at.parentElement) opacity *= Number(getComputedStyle(at).opacity);
    return opacity > 0.4;
  });
  const shows = async (name: string, expected: boolean) => {
    for (const item of [tick(name), test(name)]) await page.waitForFunction(([node, want]) => {
      let opacity = 1;
      for (let at: Element | null = node as Element; at; at = at.parentElement) opacity *= Number(getComputedStyle(at).opacity);
      return want ? opacity === 1 : opacity === 0;
    }, [await item.elementHandle(), expected] as const);
  };
  const places = () => page.locator("[data-skill-key], [data-skill-key] *").evaluateAll((nodes) => nodes.map((node) => {
    const { x, y, width, height } = node.getBoundingClientRect();
    return `${node.tagName} ${x} ${y} ${width} ${height}`;
  }));
  const away = async () => { await page.mouse.move(600, 4); await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur()); };

  for (const layout of ["List", "Tiles"]) {
    await view(page, layout);
    await away();
    await shows("commit-message", false);
    assert.equal(await seen(skill("commit-message").getByRole("switch")), true);
    assert.equal(await skill("commit-message").getByRole("button").count(), 2, "only the name and Test are buttons");
    // A screen reader is told of both while they are see-through.
    const tree = await skill("commit-message").ariaSnapshot();
    assert.match(tree, /checkbox "Select commit-message"/);
    assert.match(tree, /button "Test commit-message in terminal"/);

    const before = await places();
    await skill("commit-message").hover();
    await shows("commit-message", true);
    assert.equal(await seen(test("release-notes")), false, "only the skill pointed at shows them");
    assert.deepEqual(await places(), before);
    await shot(page, `skills-pointed-${layout.toLowerCase()}`);
    await tick("commit-message").click();
    await page.locator(".batch-toolbar").waitFor();
    // Once one skill is ticked, every tick box shows, so the selection can go on.
    await page.waitForFunction((node) => getComputedStyle(node!).opacity === "1", await tick("release-notes").elementHandle());
    await page.locator(".batch-toolbar").getByRole("button", { name: "Done" }).click();
    await away();
    await shows("commit-message", false);

    // Tab reaches each control in order, from the last one before the first skill.
    const first = page.locator("[data-skill-key]").first();
    const name = (await first.getAttribute("data-skill-key"))!.split(":").at(-1)!;
    await first.locator('[data-focus-key^="skill-inspect:"]').focus();
    await page.keyboard.press("Shift+Tab");
    await shows(name, true);
    assert.equal(await tick(name).evaluate((node) => node === document.activeElement), true);
    await page.keyboard.press("Space");
    assert.equal(await tick(name).getAttribute("aria-checked"), "true");
    await page.keyboard.press("Space");
    // The name comes between them.
    for (let i = 0; i < 2; i++) await page.keyboard.press("Tab");
    assert.equal(await test(name).evaluate((node) => node === document.activeElement), true);
    await page.keyboard.press("Enter");
    await page.locator('[data-testid="terminal-launch-dialog"]').waitFor();
    await page.keyboard.press("Escape");
    await page.locator('[data-testid="terminal-launch-dialog"]').waitFor({ state: "detached" });
  }
  await quit(t, app);
});

// approved plan: faster lists. The Library draws only the rows on screen, and every skill stays reachable.
journey("the Library's list scrolls to its last skill in a narrow window", { timeout: 120_000 + QUIT_ROOM_MS }, async (t) => {
  const root = scratchRoot(t, "packdeck-desktop-rows-");
  const env = scratch(root);
  const names = Array.from({ length: 410 }, (_, i) => `review-step-${String(i).padStart(3, "0")}`);
  for (const name of names) {
    fs.mkdirSync(path.join(env.PACKDECK_AGENTS_SKILLS!, name), { recursive: true });
    fs.writeFileSync(path.join(env.PACKDECK_AGENTS_SKILLS!, name, "SKILL.md"), `---\nname: ${name}\ndescription: Check one step of a change before it ships.\n---\n`);
  }
  const app = await launch(root, env);
  const { page } = app;
  await rescan(page);
  await tab(page, "Installed");
  await idle(page);
  await page.setViewportSize({ width: 720, height: 700 });
  await page.emulateMedia({ reducedMotion: "reduce" });
  // Scroll the way a reader does, one part of a screen at a time, so rows leave from above as others arrive.
  const list = page.locator(".library-list");
  const atEnd = () => list.evaluate((n) => n.scrollTop + n.clientHeight >= n.scrollHeight - 2);
  for (let turn = 0; turn < 260 && !(await atEnd()); turn++) {
    await list.evaluate((n) => new Promise<void>((done) => {
      n.scrollTop += n.clientHeight * 0.7;
      requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(done, 30)));
    }));
  }
  assert.equal(await atEnd(), true, "the list scrolls to its end");
  assert.equal(await page.locator("[data-skill-key]", { hasText: names.at(-1)! }).count(), 1, "the last skill is drawn");

  // Who has what draws 120 of them first. The names, and the buttons that lead to the rest, stay inside the window.
  await view(page, "Who has what");
  const table = page.getByTestId("coverage-matrix");
  const drawn = table.locator("[data-matrix-row]");
  const inside = async (what: Locator) => {
    const box = (await what.boundingBox())!;
    return box.x >= 0 && box.y >= 0 && box.x + box.width <= 720 && box.y + box.height <= 700;
  };
  for (const rows of [120, 240]) {
    assert.equal(await drawn.count(), rows);
    for (const part of [table.getByRole("columnheader", { name: "Name", exact: true }), drawn.first().getByRole("rowheader"), page.getByRole("button", { name: "Show more" }), page.getByRole("button", { name: "Show all" })]) {
      assert.ok(await inside(part), `${await part.innerText()} is inside the window with ${rows} rows drawn`);
    }
    if (rows === 120) await click(page, "Show more");
  }
  await click(page, "Show all");
  assert.ok(await drawn.filter({ hasText: names.at(-1)! }).count() === 1, "Show all reaches the last skill");
  await quit(t, app);
});

test("the Library keeps its tags after a restart, and its layouts, panel, several picked skills and Ctrl+K work", { timeout: 180_000 + 2 * QUIT_ROOM_MS + 3 * SHOT_ROOM_MS }, async (t) => {
  const root = scratchRoot(t, "packdeck-desktop-hub-");
  const env = scratch(root);
  const app1 = await launch(root, env);
  const { page } = app1;

  await addPack(page, path.join(root, "matt"));
  await rescan(page);
  for (const name of ["Daily", "Review"]) await createProfile(page, name);
  await tab(page, "Library");
  for (const name of ["Daily", "Review"]) await packMenu(page, "matt", `Add whole pack to ${name}`);

  // Both profiles hold the whole pack, so turning both on asks which one keeps each skill
  await tab(page, "Home");
  for (const name of ["Daily", "Review"]) {
    await profileSwitch(page, name).click();
    await confirmImpactIfOpen(page);
  }
  assert.match(await page.locator('[data-need="clash"]').first().innerText(), /Two profiles hold/);
  await tab(page, "Installed");

  const skills = page.locator("[data-skill-key]");
  assert.ok((await skills.count()) >= 3);
  await shot(page, "skills-hub-list");
  // Tiles stand side by side, rows one under the other.
  const tops = () => skills.evaluateAll((nodes) => new Set(nodes.map((node) => Math.round(node.getBoundingClientRect().top))).size);
  assert.equal(await tops(), await skills.count());
  await view(page, "Tiles");
  assert.ok((await tops()) < await skills.count());
  assert.deepEqual(await skills.evaluateAll((nodes) => nodes.filter((node) => [...node.querySelectorAll("*")].some((part) => part.getBoundingClientRect().right > node.getBoundingClientRect().right)).map((node) => node.textContent)), [], "nothing sticks out of its tile, with its Test button and a warning in it");
  assert.equal(await skills.filter({ hasText: "Loads twice" }).count(), 2);
  await shot(page, "skills-hub-tiles");
  await view(page, "List");

  // Search, then the panel of the skill it leaves
  await page.keyboard.press("Control+f");
  assert.equal(await page.evaluate(() => document.activeElement?.id), "skills-search");
  await page.keyboard.type("ub-mode");
  await page.locator('#skills-search[aria-busy="false"]').waitFor();
  assert.equal(await skills.count(), 1);
  await chooseMenu(page, "View", "Turn off all skills");
  await page.getByRole("dialog", { name: "Turn off all skills?" }).waitFor();
  await page.keyboard.press("Escape");
  await page.getByRole("dialog").waitFor({ state: "detached" });
  assert.equal(await page.locator("#skills-search").inputValue(), "ub-mode");
  assert.equal(await page.getByRole("switch", { name: "Toggle ub-mode" }).getAttribute("aria-checked"), "true");
  const panel = await openItem(page, skills);
  for (const part of ["says", "check", "files", "agents"]) await openPart(page, part);
  await openPart(page, "tags");
  await panel.getByLabel("Add tag").fill("workflow");
  await click(page, "Add tag");
  await panel.getByRole("list", { name: "Tags" }).getByText("workflow").waitFor();
  await shot(page, "skills-hub-panel-tags");
  await closeInspector(page);
  assert.equal(await page.locator("#skills-search").inputValue(), "ub-mode");
  await page.locator("#skills-search").fill("");
  await page.locator('#skills-search[aria-busy="false"]').waitFor();

  // Several picked: tag, turn off, turn on, add to a profile
  const bar = page.locator(".batch-toolbar");
  await view(page, "Select several");
  for (const n of [0, 1]) await skills.nth(n).getByRole("checkbox").click();
  assert.match(await bar.innerText(), /2 selected/);
  await bar.getByRole("button", { name: "Tag", exact: true }).click();
  await page.getByLabel("Batch tag").fill("batch-e2e");
  await page.getByRole("dialog", { name: "Tag what is selected" }).getByRole("button", { name: "Add tag" }).click();
  await idle(page);
  const first = skills.nth(0).getByRole("switch");
  await bar.getByRole("button", { name: "Turn off", exact: true }).click();
  await idle(page);
  assert.equal(await first.getAttribute("aria-checked"), "false", "Turn off turns the first picked skill off");
  await bar.getByRole("button", { name: "Turn on", exact: true }).click();
  await idle(page);
  assert.equal(await first.getAttribute("aria-checked"), "true", "Turn on turns the first picked skill back on");
  await bar.getByRole("button", { name: "Add to profile" }).click();
  await page.getByRole("menuitem", { name: "Daily" }).click();
  await idle(page);
  assert.equal(await page.locator("#messages .error").count(), 0, "Add to profile succeeds");
  await bar.getByRole("button", { name: "Done" }).click();
  assert.equal(await bar.count(), 0);

  // One agent's own switch, then Escape with the palette over the open panel
  const ubMode = page.locator('[data-skill-key="installed:claude:ub-mode"]');
  const claudeSwitch = await agentSwitch(page, ubMode, "Claude");
  for (const checked of ["false", "true"]) {
    await claudeSwitch.click();
    await idle(page);
    assert.equal(await claudeSwitch.getAttribute("aria-checked"), checked);
  }
  await closeInspector(page);

  // The approved new Library: the panel stands beside a list that still works, and another row takes its place.
  await openItem(page, ubMode);
  const beside = await page.evaluate(() => {
    const list = document.querySelector(".library-list")!.getBoundingClientRect(), panel = document.querySelector("[data-item-panel]")!.getBoundingClientRect();
    return list.right <= panel.left + 1 && list.width > 300;
  });
  assert.equal(beside, true, "the panel covers none of the list");
  const tdd = packSkill(page, "matt", "tdd");
  await openItem(page, tdd);
  assert.equal(await panelOf(page).count(), 1);
  await page.keyboard.press("Control+k");
  // The dialog opens at once; its results load on first open.
  await page.locator(".command-palette").waitFor();
  await page.keyboard.press("Escape");
  assert.equal(await page.locator(".command-palette").count(), 0, "Escape closes the palette first");
  assert.ok(await panelOf(page).isVisible(), "the panel stays open when the palette closes");
  await page.keyboard.press("Escape");
  await panelOf(page).waitFor({ state: "detached" });
  assert.equal(await page.evaluate(() => (document.activeElement as HTMLElement).dataset.focusKey), `skill-inspect:${await tdd.getAttribute("data-skill-key")}`, "the keyboard is back on the row");

  // Verify tags.json on disk and persistence across restart
  const tagsFile = path.join(root, "packdeck", "tags.json");
  assert.ok(fs.existsSync(tagsFile), "tags.json is written to disk");
  const savedTags = JSON.parse(fs.readFileSync(tagsFile, "utf8"));
  assert.ok(Object.values(savedTags).some((arr: any) => Array.isArray(arr) && arr.includes("workflow")));
  assert.ok(Object.values(savedTags).some((arr: any) => Array.isArray(arr) && arr.includes("batch-e2e")), "batch-e2e tag persisted");

  // Ctrl+K Command Palette
  await page.keyboard.press("Control+k");
  const options = page.locator('.command-palette [role="option"]');
  await options.first().waitFor();
  await shot(page, "skills-hub-command-palette");
  // Arrow keys must bring results beyond the first screen into view.
  await page.keyboard.press("ArrowUp");
  assert.equal(await options.last().getAttribute("aria-selected"), "true", "ArrowUp from the first result selects the last");
  const highlighted = page.locator('.command-palette [aria-selected="true"]');
  assert.ok(await highlighted.evaluate(node => {
    const list = node.parentElement!.getBoundingClientRect();
    const option = node.getBoundingClientRect();
    return option.top >= list.top && option.bottom <= list.bottom;
  }));
  await page.getByLabel("Command palette search").fill("Group skills by agent");
  await page.locator('.command-palette [role="listbox"][aria-busy="false"]').waitFor();
  await page.keyboard.press("Enter");
  await page.locator(".command-palette").waitFor({ state: "detached" });
  assert.deepEqual((await packs(page)).filter((name) => name === "matt"), ["matt"]);

  await quit(t, app1);

  // Restart and confirm tags survived
  const app2 = await launch(root, env);
  await tab(app2.page, "Installed");
  await openFilters(app2.page);
  const tagFilter = app2.page.getByLabel("Filter by tag");
  assert.ok(await tagFilter.isVisible());
  await tagFilter.selectOption("workflow");
  assert.equal(await app2.page.locator("[data-skill-key]").count(), 1);
  await quit(t, app2);
});

function programFolder(root: string, platform = process.platform): string {
  return platform === "win32" ? path.join(root, "programs") : path.join(root, ".local", "bin");
}

// The worker falls back to Electron's original PATH if the login shell stalls. agy checks the home install
// before PATH on Unix and LocalAppData before Path on Windows, where differently cased keys are aliases.
function providerEnv(root: string, base: NodeJS.ProcessEnv, platform = process.platform): NodeJS.ProcessEnv {
  const env = { ...base };
  const win = platform === "win32";
  let search = env.PATH;
  if (win) {
    for (const key of Object.keys(env)) {
      if (key.toUpperCase() === "PATH") search ??= env[key];
      if (["HOME", "USERPROFILE", "LOCALAPPDATA", "PATH"].includes(key.toUpperCase())) delete env[key];
    }
    env.USERPROFILE = root;
    env.LOCALAPPDATA = path.join(root, "local-app-data");
  }
  env.HOME = root;
  env.PATH = [programFolder(root, platform), search].filter(Boolean).join(win ? ";" : ":");
  return env;
}

// Settings and AI Studio must not run installed providers, even before the login shell supplies its PATH.
// Only look up the programs: the home and PATH outside the app are disposable competitors, never run.
test("desktop provider lookup prefers the scratch programs over home and PATH installs", (t) => {
  const root = scratchRoot(t);
  const outside = path.join(root, "outside");
  const listed = path.join(outside, "bin");
  const local = path.join(outside, "AppData", "Local");
  const first = path.join(outside, ".local", "bin");
  const installed = path.join(local, "agy", "bin");
  for (const dir of [listed, first, installed]) fs.mkdirSync(dir, { recursive: true });
  for (const name of ["claude", "agy", "claude.exe", "agy.exe"]) fs.writeFileSync(path.join(listed, name), "", { mode: 0o755 });
  fs.writeFileSync(path.join(first, "agy"), "", { mode: 0o755 });
  fs.writeFileSync(path.join(installed, "agy.exe"), "");

  const env = scratch(root, { ...inherited, HOME: outside, PATH: listed, LOCALAPPDATA: local });
  assert.equal(env.HOME, root);
  if (!windows) {
    const bin = path.join(root, ".local", "bin");
    const login = execFileSync(env.SHELL!, ["-ilc", 'printf "%s" "$PATH"'], { env, encoding: "utf8" }).split("\n").at(-1)!;
    for (const PATH of [env.PATH, login]) {
      const worker = { ...env, PATH };
      const claude = execFileSync("/bin/sh", ["-c", "command -v claude"], { env: worker, encoding: "utf8" }).trim();
      const agy = findAgy(worker)?.command;
      assert.equal(claude, path.join(bin, "claude"));
      assert.equal(agy, path.join(bin, "agy"));
      t.diagnostic(`${PATH === login ? "Login shell" : "Initial"} lookup: ${claude}, ${agy}`);
    }
  }

  // On Unix the Windows lookup needs only files with the right names, not a compiler or a Windows process.
  const bin = path.join(root, "programs");
  if (!windows) {
    fs.mkdirSync(bin);
    for (const name of ["claude.exe", "agy.exe"]) fs.writeFileSync(path.join(bin, name), "");
  }
  for (const key of ["PATH", "Path", "path"]) {
    const child = providerEnv(root, { Home: outside, UserProfile: outside, LocalAppData: local, [key]: listed }, "win32");
    assert.equal(child.HOME, root);
    assert.equal(child.USERPROFILE, root);
    assert.equal(child.LOCALAPPDATA, path.join(root, "local-app-data"));
    assert.deepEqual(Object.keys(child).filter((name) => name.toUpperCase() === "PATH"), ["PATH"]);
    const claude = child.PATH!.split(";").map((dir) => path.join(dir, "claude.exe")).find((file) => fs.existsSync(file));
    const agy = findAgy(child, "win32")?.command;
    assert.equal(claude, path.join(bin, "claude.exe"));
    assert.equal(agy, path.join(bin, "agy.exe"));
    t.diagnostic(`Windows ${key} lookup: ${claude}, ${agy}`);
  }
});

// Both stand-ins need a compiled launcher on Windows: a .cmd shim cannot preserve Claude Code's
// arguments in Packdeck's job, and findAgy looks for agy.exe.
function installProgramStandIns(root: string) {
  const tools = programFolder(root);
  fs.mkdirSync(tools, { recursive: true });
  const repo = path.resolve(desktop, "..", "test");
  const scenario = path.join(root, "agy-scenario.json");
  const signedInFile = path.join(root, "agy-signed-in");
  fs.writeFileSync(scenario, JSON.stringify({ log: path.join(root, "agy.log"), signedInFile }));
  fs.writeFileSync(signedInFile, "yes");
  const commands = {
    claude: [process.execPath, "--experimental-strip-types", "--no-warnings", path.join(repo, "claude-stand-in.ts")],
    agy: [process.execPath, path.join(repo, "agy-stand-in.mjs"), scenario],
  };
  if (windows) {
    const built = path.join(root, "stand-in-program.exe");
    execFileSync(path.join(process.env.SystemRoot ?? "C:\\Windows", "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe"), ["-nologo", `-out:${built}`, path.join(desktop, "test", "stand-in-program.cs")], { stdio: "ignore" });
    for (const [name, command] of Object.entries(commands)) {
      fs.copyFileSync(built, path.join(tools, `${name}.exe`));
      fs.writeFileSync(path.join(tools, `${name}.exe.target`), command.join("\n"));
    }
  } else {
    for (const [name, command] of Object.entries(commands)) {
      fs.writeFileSync(path.join(tools, name), `#!/bin/sh\nset -a\n. ${shellQuote(path.join(tools, `${name}.env`))}\nset +a\nexec ${command.map(shellQuote).join(" ")} "$@"\n`, { mode: 0o755 });
    }
    fs.writeFileSync(path.join(tools, "agy.env"), "");
    // Registration is tested only through the login shell. Never fall through to an installed codex.
    fs.writeFileSync(path.join(tools, "codex"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  }
  programStandIns(root).claude("signed-out");
}

function shellQuote(word: string): string {
  return `'${word.replace(/'/g, "'\\''")}'`;
}

// The Claude Code stand-in reads its mode on each run, so a test can change answers between Sends.
function programStandIns(root: string) {
  const tools = programFolder(root);
  const record = path.join(root, "claude-run.json");
  return {
    record,
    claude(mode: string) {
      fs.writeFileSync(path.join(tools, "claude.env"), `CLAUDE_STAND_IN=${mode}\nCLAUDE_STAND_IN_RECORD=${windows ? record : shellQuote(record)}\n`);
    },
  };
}

// Claude Code's own check runs before the routes reach the panel and before a Send to Claude Code starts the program.
// It may take up to its check limit and then up to twice STOP_CONFIRM_MS to stop; on a busy Windows PC the Connect
// button after Disconnect took longer than Playwright's default 30 s to show.
const CLAUDE_CHECK_MS = CHECK_TIMEOUT_MS + 2 * STOP_CONFIRM_MS;
const ROUTES_CHECK_MS = CLAUDE_CHECK_MS + 30_000;

// Waits up to the timeout for what should show, failing at once with the panel's error when that shows first.
async function shownUnlessFailed(shown: Locator, failed: Locator, timeout: number): Promise<void> {
  await shown.or(failed).first().waitFor({ timeout });
  if (await failed.count()) assert.fail(`the panel showed an error: ${await failed.first().innerText()}`);
}

// The split Send button's menu, each route row as "label: state" with "(off)" when it cannot be picked, then Escape
// to close it.
async function sendMenu(page: Page): Promise<string[]> {
  await page.getByRole("button", { name: "Other ways to send" }).click();
  const menu = page.getByRole("menu");
  await menu.waitFor();
  const items = await menu.getByRole("menuitem").evaluateAll((nodes) => nodes.map((node) => {
    const [label, state] = [...node.querySelectorAll("span")].map((span) => span.textContent ?? "");
    const off = node.getAttribute("aria-disabled") === "true" || node.hasAttribute("data-disabled") ? " (off)" : "";
    return state === undefined ? (label ?? node.textContent ?? "") : `${label}: ${state}${off}`;
  }));
  await page.keyboard.press("Escape");
  await menu.waitFor({ state: "detached" });
  return items;
}

// A mix named Combined from the first profile, with the words the request carries, staged in the window; it waits for
// the request card.
async function stageMixInWindow(page: Page): Promise<void> {
  await tab(page, "Home");
  await chooseMenu(page, "New", "Mix a profile with AI");
  await page.getByLabel("New profile name").fill("Combined");
  await page.locator('form[aria-label="New thread"] fieldset [role=checkbox]').first().click();
  await page.locator('form[aria-label="New thread"] textarea').fill("Reviewing pull requests");
  await click(page, "Stage mix");
  await page.locator("[aria-label=Request]").getByText(/mix v1/).waitFor();
}

test("Organizer refreshes an audit-only library and restores a checked reply and its route after desktop restart", { timeout: 300_000 }, async (t) => {
  const root = scratchRoot(t);
  const replyFile = path.join(root, "organizer-answer.json");
  const env: NodeJS.ProcessEnv = { ...scratch(root), PACKDECK_ACCOUNTS_HOME: path.join(root, "accounts"), CLAUDE_STAND_IN_REPLY_FILE: replyFile };
  programStandIns(root).claude("signed-in");
  fs.appendFileSync(path.join(programFolder(root), "claude.env"), `CLAUDE_STAND_IN_REPLY_FILE=${windows ? replyFile : shellQuote(replyFile)}\n`);
  const installed = path.join(env.PACKDECK_CLAUDE_SKILLS!, "ub-mode", "SKILL.md");
  const duplicate = path.join(env.PACKDECK_CODEX_SKILLS!, "ub-mode", "SKILL.md");
  fs.mkdirSync(path.dirname(duplicate), { recursive: true });
  const original = fs.readFileSync(installed, "utf8");
  const screened = original.replace("name: ub-mode", "name: sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789");
  for (const file of [installed, duplicate]) fs.writeFileSync(file, screened);
  openAccounts(env.PACKDECK_ACCOUNTS_HOME!, env.PACKDECK_HOME!).save({ route: "codex", access: "unused-access", refresh: "unused-refresh", expires: Date.now() + 3_600_000, accountId: "4f0c2d1e-9a8b-4c7d-8e6f-5a4b3c2d1e0f", connectedAt: Date.now() });
  const open = async (page: Page) => {
    await tab(page, "Create");
    await click(page, "Organize library");
    await click(page, "Show request");
    return page.locator('[aria-label="Library organizer"]');
  };
  const duplicates = (view: ReturnType<Page["locator"]>) => view.locator('[aria-label="Duplicates, from fingerprints on this computer"]');
  const app = await launch(root, env);
  const view = await open(app.page);
  await view.getByText("No skill can be sent for tagging right now.", { exact: false }).waitFor();
  assert.deepEqual(await duplicates(view).locator("li").allTextContents(), ["installed:claude:ub-mode", "installed:codex:ub-mode"]);
  assert.equal(await view.getByRole("button", { name: /Check reply|Send to/ }).count(), 0);
  for (const file of [installed, duplicate]) fs.writeFileSync(file, original);
  await click(app.page, "Read the library again");
  const text = await view.locator('[aria-label="Request text"]').innerText();
  const id = JSON.parse(text.split("\n").find((line) => line.startsWith('{"id":'))!).id;
  fs.writeFileSync(replyFile, JSON.stringify({ tags: [{ id, add: ["testing"] }], duplicates: [], drift: [] }));
  await view.getByRole("button", { name: "Send to Codex", exact: true }).waitFor();
  await view.getByRole("button", { name: "Other ways to send" }).click();
  await app.page.getByRole("menuitem").filter({ hasText: "Send to Claude Code" }).click();
  const pick = (page: Page) => page.getByRole("checkbox", { name: "Add testing to installed:claude:ub-mode" });
  await pick(app.page).waitFor();
  assert.equal(await pick(app.page).getAttribute("aria-checked"), "true");
  await view.getByRole("button", { name: "Send to Claude Code", exact: true }).waitFor();
  await quit(t, app);

  const restarted = await launch(root, env);
  const restored = await open(restarted.page);
  await pick(restarted.page).waitFor();
  await restored.getByRole("button", { name: "Send to Claude Code", exact: true }).waitFor();
  assert.ok((await sendMenu(restarted.page)).some((row) => row.startsWith("Send to Codex: Ready")));
  assert.match(await restored.locator('[aria-label="Request text"]').innerText(), /"name":"ub-mode"/);
  assert.equal(await restored.getByRole("button", { name: "Apply 1 tag", exact: true }).isEnabled(), true);
  const folder = path.join(env.PACKDECK_HOME!, "organizer-replies");
  const [saved] = fs.readdirSync(folder);
  fs.writeFileSync(path.join(folder, saved), "Not a complete saved reply");
  await click(restarted.page, "Read the library again");
  await restored.getByRole("status").filter({ hasText: "could not verify the saved reply" }).waitFor();
  assert.deepEqual(await duplicates(restored).locator("li").allTextContents(), ["installed:claude:ub-mode", "installed:codex:ub-mode"]);
  assert.equal(await restored.getByRole("button", { name: "Check reply", exact: true }).isEnabled(), true);
  assert.equal(await restored.getByRole("button", { name: /^Apply/ }).count(), 0);
  assert.equal(fs.existsSync(path.join(env.PACKDECK_HOME!, "tags.json")), false);
});

// Intent: Ask Packdeck changes plugins by talking. Ctrl+J docks it beside every view, a Send through Claude Code keeps
// the answer and shows its change set on a change card (each operation, the checks, the raw reply folded), Apply
// changes the plugin list and Undo takes it back, a refused set names its reason, and Settings' Talk panel moves it
// into an AI Studio thread. Claude Code is the local stand-in.
test("Ask Packdeck docks on Ctrl+J, sends through Claude Code, applies and undoes its change card, and moves to Create", { timeout: 240_000 + 2 * CLAUDE_CHECK_MS + 14 * SHOT_ROOM_MS }, async (t) => {
  const root = scratchRoot(t);
  const replyFile = path.join(root, "plan-answer.json");
  const env: NodeJS.ProcessEnv = { ...scratch(root), CLAUDE_STAND_IN_REPLY_FILE: replyFile };
  programStandIns(root).claude("signed-in");
  fs.appendFileSync(path.join(programFolder(root), "claude.env"), `CLAUDE_STAND_IN_REPLY_FILE=${windows ? replyFile : shellQuote(replyFile)}\n`);
  const engine = engineFromEnv(env);
  const imported = engine.stageFolder(path.join(root, "matt"));
  engine.validateDraft(imported.id, { selection: imported.choices.map((choice: { code: string }) => choice.code) });
  engine.confirmDraft(imported.id);
  const grokOff = () => engine.plugins.off().includes("route:grok");
  const app = await launch(root, env);
  const { page } = app;
  const dock = page.locator('[aria-label="Ask Packdeck dock"]');
  const card = dock.locator('[data-testid="ask-change-card"]');
  const size = page.viewportSize() ?? { width: 1180, height: 760 };
  const sweep = async (name: string) => {
    for (const theme of ["light", "dark"] as const) {
      for (const width of [1040, 760]) {
        await page.emulateMedia({ colorScheme: theme });
        await page.setViewportSize({ width, height: 760 });
        await settled(page);
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true, `${name} ${theme} ${width} does not scroll sideways`);
        await shot(page, `${name}-${theme}-${width}`);
      }
    }
    await page.emulateMedia({ colorScheme: null });
    await page.setViewportSize(size);
  };

  await tab(page, "Library");
  await idle(page);
  await sweep("ask-before-skills");
  await page.keyboard.press("Control+j");
  await dock.waitFor();
  for (const view of ["Home", "Plugins", "Settings", "Create", "Library"]) {
    await tab(page, view);
    assert.equal(await dock.isVisible(), true, `the dock stays beside ${view}`);
  }
  await dock.getByLabel("Your message").fill("Stop sending through Grok Build");
  await dock.getByRole("button", { name: "Show request", exact: true }).click();
  const request = dock.locator('[aria-label="Request text"]');
  await request.waitFor();
  const text = await request.innerText();
  assert.match(text, /^route:grok \| route \| on \| Grok Build: Send a request through this AI$/m);
  assert.doesNotMatch(text, /Write a failing test first/, "no skill file leaves");
  await dock.getByRole("button", { name: "Send to Claude Code", exact: true }).waitFor({ timeout: ROUTES_CHECK_MS });
  await sweep("ask-dock-request");
  const reply = JSON.stringify({ answer: "Switching off the Grok Build route stops Send through it; copy and paste still work.", changeSet: { title: "Stop sending through Grok Build", operations: [{ op: "switch", id: "route:grok", enabled: false }] } });
  fs.writeFileSync(replyFile, reply);
  await dock.getByRole("button", { name: "Send to Claude Code", exact: true }).click();
  await card.getByRole("button", { name: "Apply", exact: true }).and(page.locator(":not([disabled])")).waitFor({ timeout: ROUTES_CHECK_MS });
  assert.equal(JSON.parse(fs.readFileSync(programStandIns(root).record, "utf8")).stdin, text, "Claude Code was given the request on screen");
  assert.deepEqual(await card.locator('[aria-label="Operations"] li').allInnerTexts(), ["Switch route:grok off"]);
  assert.match(await card.locator('[aria-label="Checks"]').innerText(), /check passed/);
  assert.equal(await card.locator("details").getAttribute("open"), null, "the raw reply starts folded");
  assert.equal(grokOff(), false, "an answer changes nothing");
  await sweep("ask-dock-change-card");
  await card.getByRole("button", { name: "Apply", exact: true }).click();
  await card.getByRole("button", { name: "Undo" }).waitFor();
  await idle(page);
  assert.equal(grokOff(), true);
  await shot(page, "ask-dock-applied");
  await card.getByRole("button", { name: "Undo" }).click();
  await card.getByText("Applied, then undone").waitFor();
  await idle(page);
  assert.equal(grokOff(), false);
  await shot(page, "ask-dock-undone");

  // A refused set: its reason, no Apply, and nothing changes.
  const plugins = JSON.stringify(engine.plugins.list());
  await dock.getByLabel("Your message").fill("Switch the library off");
  await dock.getByRole("button", { name: "Show request", exact: true }).click();
  await dock.locator('[aria-label="Request"] textarea').fill(JSON.stringify({ answer: "This set switches the library off.", changeSet: { title: "Switch the library off", operations: [{ op: "switch", id: "core:library", enabled: false }] } }));
  await dock.getByRole("button", { name: "Keep reply", exact: true }).click();
  const refused = dock.locator('[data-testid="ask-change-card"]').last();
  await refused.locator('[aria-label="Checks"] [role="alert"]').waitFor();
  assert.equal(await refused.locator('[aria-label="Checks"] [role="alert"]').innerText(), "Refused: operation 1: core:library is locked and is never changed by a set. Nothing changes.");
  assert.equal(await refused.getByRole("button", { name: "Apply", exact: true }).isDisabled(), true);
  await refused.scrollIntoViewIfNeeded();
  await sweep("ask-dock-refused");
  assert.equal(JSON.stringify(engine.plugins.list()), plugins);
  await page.keyboard.press("Control+j");
  await dock.waitFor({ state: "detached" });

  // Ctrl+J does nothing while a confirmation is open.
  await page.keyboard.press("Control+k");
  await page.keyboard.type("Turn off all skills");
  await page.getByRole("option", { name: /Turn off all skills/ }).click();
  const confirmation = page.getByRole("dialog", { name: "Turn off all skills?" });
  await confirmation.waitFor();
  await page.keyboard.press("Control+j");
  await idle(page);
  assert.equal(await dock.count(), 0, "Ctrl+J does nothing while a confirmation is open");
  await confirmation.getByRole("button", { name: "Cancel" }).click();
  await confirmation.waitFor({ state: "detached" });

  // Settings' Talk panel moves Ask Packdeck into an AI Studio thread.
  await tab(page, "Settings");
  await idle(page);
  await sweep("ask-settings");
  await page.getByLabel("Talk panel").selectOption("studio");
  await idle(page);
  await tab(page, "Library");
  await page.keyboard.press("Control+j");
  const thread = page.locator('#content [aria-label="Ask Packdeck"]');
  await thread.waitFor();
  assert.equal(await dock.count(), 0);
  await idle(page);
  await sweep("ask-studio-thread");

  // After a restart the Talk panel choice stays, and the conversation shows each answer and what became of its set.
  await quit(t, app);
  assert.equal(engineFromEnv(env).status().askPanel, "studio");
  const reopened = await launch(root, env);
  await tab(reopened.page, "Library");
  await reopened.page.keyboard.press("Control+j");
  const kept = reopened.page.locator('#content [aria-label="Ask Packdeck"]');
  await kept.waitFor();
  assert.equal(await reopened.page.locator('[aria-label="Ask Packdeck dock"]').count(), 0);
  await kept.getByLabel("Choose a conversation").selectOption({ index: 1 });
  const cards = kept.locator('[data-testid="ask-change-card"]');
  await cards.nth(1).waitFor();
  assert.match(await cards.nth(0).innerText(), /Applied, then undone/);
  // The undecided set is checked again on opening, and its refusal shows when that check answers.
  await cards.nth(1).locator('[aria-label="Checks"] [role="alert"]').waitFor();
  assert.equal(await cards.nth(1).locator('[aria-label="Checks"] [role="alert"]').innerText(), "Refused: operation 1: core:library is locked and is never changed by a set. Nothing changes.");
  assert.equal(grokOff(), false);
  await idle(reopened.page);
  await shot(reopened.page, "ask-restart-thread");
});

// Intent: the AI Studio plan's "quitting stops AI work", for a Send started from the request card: quitting while
// Claude Code is working on the request ends it and every program it started, and applies nothing.
// Its two Claude Code checks, the routes' and the Send's, may each wait out Claude Code's own check limit and its stop
// on a busy PC.
journey("quitting during a Send to Claude Code started from the request card stops Claude Code and what it started", { timeout: 180_000 + 2 * CLAUDE_CHECK_MS + QUIT_ROOM_MS }, async (t) => {
  // Before the scratch folder's cleanup, which fails when the app exited abnormally and so skips later cleanups. A
  // stand-in that cannot be stopped is reported only after the folder's cleanup, so it cannot skip that either.
  const stand: { pid: number; started: string | null }[] = [];
  const unstopped: unknown[] = [];
  t.after(() => { for (const { pid, started } of stand) try { if (running(pid, started)) signal(pid, "SIGTERM"); } catch (error) { unstopped.push(error); t.diagnostic(`could not stop the stand-in's process ${pid}: ${error}`); } });
  const root = scratchRoot(t);
  t.after(() => { if (unstopped.length) throw new AggregateError(unstopped, "the cleanup could not stop every stand-in process"); });
  const env: NodeJS.ProcessEnv = scratch(root);
  const programs = programStandIns(root);
  programs.claude("hang");
  const engine = engineFromEnv(env);
  const imported = engine.stageFolder(path.join(root, "matt"));
  engine.validateDraft(imported.id, { selection: imported.choices.map((choice: { code: string }) => choice.code) });
  engine.confirmDraft(imported.id);
  engine.createProfile("Source");
  engine.addToProfile("Source", "matt");
  const app = await launch(root, env);
  const { page } = app;
  await stageMixInWindow(page);
  const mix = (await page.evaluate(() => (window as any).packdeckRequest("packdeck.draft.list"))).find((draft: { kind: string }) => draft.kind === "mix");
  // Codex and Grok Build have no sign-in, so the split button's own action is Claude Code.
  await page.locator("[aria-label=Request]").getByRole("button", { name: "Send to Claude Code" }).click({ timeout: ROUTES_CHECK_MS });
  await page.locator('[aria-label="Send progress"]').getByText(/Request sent, waiting for the reply/).waitFor({ timeout: ROUTES_CHECK_MS });
  await until("Claude Code to record its process and the one it started", Date.now() + 30_000, () => fs.existsSync(programs.record) && Boolean(JSON.parse(fs.readFileSync(programs.record, "utf8") || "{}").descendant));
  const hung = JSON.parse(fs.readFileSync(programs.record, "utf8")) as { pid: number; descendant: number };
  stand.push(...[hung.pid, hung.descendant].map((pid) => ({ pid, started: startTime(pid) })));
  for (const { pid, started } of stand) assert.notEqual(started, null, `the stand-in's process ${pid} was running when the app was asked to quit`);
  // A quit that waited for the Send would take its 10-minute limit, past this test's own time limit.
  await quit(t, app);
  for (const { pid, started } of stand) assert.equal(running(pid, started), false, `the stand-in's process ${pid} was stopped by the quit`);
  assert.equal(engine.inspectDraft(mix.id).selection, null, "the quit applied nothing");
});

// Intent: part 4 of the approved AI routes plan, in the real window: Send sits beside Copy prompt for each agent whose
// route is ready, takes the full request on screen bound to its sha256, shows progress and Cancel, and lands the
// reply in the same check view as a paste. The user's "use agy acp cli for packdeck now" offers Antigravity to mix and
// build requests and never to a review, and Settings lists its route with no sign-in of Packdeck's.
// Settings disconnects and connects Codex with its sign-in link shown as text. Programs are local stand-ins.
// Each of its six Claude Code checks, four for the routes and one for each Send, may wait out Claude Code's own check
// limit and its stop on a busy PC, and Disconnect may first wait out the sign-in lock's own limit.
journey("the window sends and cancels with Claude Code, never offers a review to Antigravity, and connects Codex in Settings", { timeout: 300_000 + 6 * CLAUDE_CHECK_MS + LOCK_WAIT_MS + 7 * SHOT_ROOM_MS }, async (t) => {
  const root = scratchRoot(t);
  const env: NodeJS.ProcessEnv = scratch(root);
  const programs = programStandIns(root);
  programs.claude("hang");
  const engine = engineFromEnv(env);
  const imported = engine.stageFolder(path.join(root, "matt"));
  engine.validateDraft(imported.id, { selection: imported.choices.map((choice: { code: string }) => choice.code) });
  engine.confirmDraft(imported.id);
  engine.createProfile("Source");
  engine.addToProfile("Source", "matt");
  const accounts = openAccounts(env.PACKDECK_ACCOUNTS_HOME!, env.PACKDECK_HOME!);
  accounts.save({ route: "codex", access: "unused-access", refresh: "unused-refresh", expires: Date.now() + 3_600_000, accountId: "4f0c2d1e-9a8b-4c7d-8e6f-5a4b3c2d1e0f", label: "person@example.com", connectedAt: Date.now() });
  const { page } = await launch(root, env);
  const card = page.locator("[aria-label=Request]");
  const messages = page.locator("#messages");

  await stageMixInWindow(page);
  const text = (await card.locator("pre").textContent())!;
  const sha256 = createHash("sha256").update(text, "utf8").digest("hex");
  assert.match((await card.textContent())!, new RegExp(`sha256 ${sha256}`));
  // Codex has a saved sign-in, Claude Code is signed in and Grok Build has none.
  await card.getByRole("button", { name: "Send to Codex" }).waitFor({ timeout: ROUTES_CHECK_MS });
  const grokOff = "Send to Grok Build: Off: see AI connections in Settings (off)";
  const antigravity = "Send to Antigravity: Ready · Antigravity chooses the model";
  assert.deepEqual(await sendMenu(page), ["Send to Codex: Ready · gpt-6.1-terra", "Send to Claude Code: Ready · sonnet", antigravity, grokOff, "Copy prompt instead"]);
  await shot(page, "send-split-button");

  // A Send to a Claude Code that never answers shows its progress and stops on Cancel, applying nothing.
  await page.getByRole("button", { name: "Other ways to send" }).click();
  await page.getByRole("menuitem").filter({ hasText: "Send to Claude Code" }).click();
  const progress = page.locator('[aria-label="Send progress"]');
  await progress.waitFor();
  assert.match((await progress.textContent())!, /^Sending to Claude Code · sonnet · \d+ s · /);
  await until("Claude Code to be started", Date.now() + ROUTES_CHECK_MS, () => fs.existsSync(programs.record));
  // The engine reports the stage: Claude Code was started with the request.
  await progress.getByText(/Request sent, waiting for the reply/).waitFor({ timeout: 30_000 });
  await shot(page, "send-progress");
  const hung = JSON.parse(fs.readFileSync(programs.record, "utf8")) as { pid: number; descendant: number };
  const stand = [hung.pid, hung.descendant].map((pid) => ({ pid, started: startTime(pid) }));
  for (const { pid, started } of stand) assert.notEqual(started, null, `the stand-in's process ${pid} was running before Cancel`);
  await progress.getByRole("button", { name: "Cancel" }).click();
  await messages.getByText("Send to Claude Code cancelled. Nothing was applied.").waitFor({ timeout: 30_000 });
  await progress.waitFor({ state: "detached" });
  for (const { pid, started } of stand) assert.equal(running(pid, started), false, `the stand-in's process ${pid} was stopped`);
  const mix = (await page.evaluate(() => (window as any).packdeckRequest("packdeck.draft.list"))).find((draft: { kind: string }) => draft.kind === "mix");
  assert.equal(engine.inspectDraft(mix.id).selection, null, "the cancelled Send applied nothing");
  assert.equal(await card.getByRole("button", { name: "Copy prompt" }).isEnabled(), true);
  await shot(page, "send-cancelled");

  // The same request sent again: the reply lands in the Review exactly as a pasted one would.
  fs.rmSync(programs.record);
  programs.claude("signed-in");
  await card.getByRole("button", { name: "Send to Codex" }).waitFor();
  await page.getByRole("button", { name: "Other ways to send" }).click();
  await page.getByRole("menuitem").filter({ hasText: "Send to Claude Code" }).click();
  await page.getByRole("button", { name: "Save profile", exact: true }).and(page.locator(":not([disabled])")).waitFor({ timeout: ROUTES_CHECK_MS });
  assert.equal(await page.locator("#messages .error").count(), 0, await messages.innerText());
  assert.match(await messages.innerText(), /Sent to Claude Code\. The reply was checked as a pasted one would be\./);
  assert.equal(JSON.parse(fs.readFileSync(programs.record, "utf8")).stdin, text, "Claude Code was given the request on screen");
  const sent = engine.inspectDraft(mix.id);
  assert.deepEqual(sent.selection, ["S1"]);
  assert.deepEqual(sent.sends.map((send: { route: string; request: { sha256: string } }) => [send.route, send.request.sha256]), [["claude-code", sha256]]);
  await page.locator('[aria-label="Thread history"]').getByText("Sent to Claude Code (claude-sonnet-5-5); the reply was checked").waitFor();
  assert.match((await page.locator('[aria-label="Thread history"]').textContent())!, /Reply checked.*Sent to Claude Code/s, "the sent reply is kept on the thread");
  assert.match((await page.locator(".list .row-main", { hasText: "Mix: Combined" }).textContent())!, /Ready to save · Claude Code/);
  await shot(page, "send-landed");
  // Saving ends the draft; the route used last is kept with its thread.
  await click(page, "Save profile");
  await page.locator(".list .row-main", { hasText: "Mix: Combined" }).getByText(/Saved/).waitFor({ timeout: 30_000 });

  // A build offers Antigravity; its security review names it and does not offer it.
  await tab(page, "Create");
  await click(page, "New thread");
  await click(page, "Build skill");
  await page.locator('form[aria-label="New thread"] textarea').fill("A skill that writes release notes from the git log");
  await click(page, "Make request");
  await card.getByText(/build-skill v\d/).waitFor();
  // The last Send went to Claude Code, and its draft is saved and gone, so the split button names it now.
  await card.getByRole("button", { name: "Send to Claude Code" }).waitFor();
  const claudeLast = "Send to Claude Code: Ready, used last · sonnet";
  assert.deepEqual(await sendMenu(page), [claudeLast, "Send to Codex: Ready · gpt-6.1-terra", antigravity, grokOff, "Copy prompt instead"]);
  const skill = "---\nname: release-notes\ndescription: Writes release notes from the git log. Use when preparing a release.\n---\n\n# release-notes\n\nGroup the git log by change type.\n";
  await card.locator("textarea").fill(JSON.stringify({ name: "release-notes", description: "Writes release notes from the git log.", files: [{ path: "release-notes/SKILL.md", text: skill }] }));
  await click(page, "Check reply");
  await page.locator("[aria-label=Review]").waitFor();
  await click(page, "AI security review");
  await card.getByText(/security-review v\d/).waitFor();
  await card.getByRole("button", { name: "Send to Claude Code" }).waitFor();
  assert.deepEqual(await sendMenu(page), [claudeLast, "Send to Codex: Ready · gpt-6.1-terra", grokOff, "Send to Antigravity: Not offered for this request (off)", "Copy prompt instead"]);
  await page.getByRole("button", { name: "Other ways to send" }).click();
  await page.getByRole("menu").waitFor();
  await shot(page, "send-review-menu");
  await page.keyboard.press("Escape");
  assert.equal(fs.existsSync(path.join(root, "agy.log")), false, "no Antigravity program was started");

  // Settings lists Antigravity with nothing to connect; Codex can still be disconnected and connected.
  await tab(page, "Settings");
  await openAdvancedSettings(page);
  const section = page.locator('[aria-label="AI connections"]');
  const row = (label: string) => section.locator(`tr[aria-label="${label}"]`);
  await row("Claude Code").waitFor({ timeout: ROUTES_CHECK_MS });
  assert.match((await row("Claude Code").textContent())!, /Found and signed in as person@example\.com/);
  assert.match((await row("Codex").textContent())!, /readyperson@example\.com/);
  assert.deepEqual(await row("Claude Code").getByRole("button").allTextContents(), []);
  assert.match((await row("Antigravity").textContent())!, /Found; whether it is signed in shows when you Send/);
  assert.deepEqual(await row("Antigravity").getByRole("button").allTextContents(), []);
  await section.scrollIntoViewIfNeeded();
  await shot(page, "settings-ai-connections");

  // Disconnect removes the sign-in under its lock, which it may wait for up to the lock's own limit, and only then checks
  // the routes again, showing a status row until they come; each step has its own bound and ends on the panel's error.
  const failed = messages.locator(".error").or(section.locator("p.text-destructive-foreground"));
  await row("Codex").getByRole("button", { name: "Disconnect" }).click();
  await shownUnlessFailed(section.getByRole("status").or(row("Codex").getByRole("button", { name: "Connect", exact: true })), failed, LOCK_WAIT_MS + 30_000);
  assert.equal(fs.existsSync(path.join(env.PACKDECK_ACCOUNTS_HOME!, "codex.json")), false, "Disconnect removed the saved sign-in");
  await shownUnlessFailed(row("Codex").getByRole("button", { name: "Connect", exact: true }), failed, ROUTES_CHECK_MS);
  await row("Codex").getByRole("button", { name: "Connect", exact: true }).click();
  const signIn = page.locator('[aria-label="Codex sign-in"]');
  await signIn.waitFor();
  assert.match((await signIn.locator('[aria-label="Sign-in address"]').textContent())!, /^https:\/\/auth\.openai\.com\/oauth\/authorize\?/);
  assert.equal(await signIn.getByRole("button", { name: "Copy link" }).count(), 1);
  assert.match(page.url(), /panel\.html$/, "the panel did not open the link");
  await shot(page, "settings-codex-link");
  await signIn.getByRole("button", { name: "Cancel" }).click();
  await messages.getByText("Codex sign-in cancelled. No account was saved.").waitFor({ timeout: 30_000 });
  assert.equal(fs.existsSync(path.join(env.PACKDECK_ACCOUNTS_HOME!, "codex.json")), false, "the cancelled sign-in saved no account");
  await row("Codex").getByRole("button", { name: "Connect", exact: true }).waitFor({ timeout: ROUTES_CHECK_MS });

  // With Codex disconnected, the security review request no longer offers it.
  await tab(page, "Create");
  await page.locator(".list .row-main", { hasText: "A skill that writes release notes" }).click();
  // A review request is shown only until the thread is left, so it is asked for again.
  await click(page, "AI security review");
  await card.getByText(/security-review v\d/).waitFor();
  await card.getByRole("button", { name: "Send to Claude Code" }).waitFor();
  const codexOff = "Send to Codex: Off: see AI connections in Settings (off)";
  assert.deepEqual(await sendMenu(page), [claudeLast, codexOff, grokOff, "Send to Antigravity: Not offered for this request (off)", "Copy prompt instead"]);
});

// Intent: the user's "use agy acp cli for packdeck now" with agy's permission requests shown to the person: the route
// used last names the Send button, an earlier Antigravity Send included; the question shows with agy's own choices and
// agy gets the one pressed.
journey("an Antigravity Send shows agy's permission question and passes on the choice pressed", { timeout: 180_000 + 2 * SHOT_ROOM_MS }, async (t) => {
  const root = scratchRoot(t);
  const env: NodeJS.ProcessEnv = scratch(root);
  const programs = programStandIns(root);
  programs.claude("signed-in");
  const log = path.join(root, "agy.log");
  fs.writeFileSync(path.join(root, "agy-scenario.json"), JSON.stringify({
    log,
    asks: [{ title: "Run command", kind: "execute", rawInput: { command: "ls ~/Documents" } }],
    chunks: [JSON.stringify({ selection: ["S1"], name: "Testing mix" })],
  }));
  const engine = engineFromEnv(env);
  const imported = engine.stageFolder(path.join(root, "matt"));
  engine.validateDraft(imported.id, { selection: imported.choices.map((choice: { code: string }) => choice.code) });
  engine.confirmDraft(imported.id);
  engine.createProfile("Source");
  engine.addToProfile("Source", "matt");
  const historical = "11111111-1111-4111-8111-111111111111";
  createThread(env.PACKDECK_HOME!, historical, "mix", "Previous mix");
  addMessage(env.PACKDECK_HOME!, historical, { role: "event", text: "Sent to Antigravity; the reply was checked", route: "antigravity" });
  closeThread(env.PACKDECK_HOME!, historical, "saved", "Saved");
  const { page } = await launch(root, env);
  await stageMixInWindow(page);
  const card = page.locator("[aria-label=Request]");
  const send = card.getByRole("button", { name: "Send to Antigravity" });
  await send.waitFor({ timeout: ROUTES_CHECK_MS });
  assert.equal(fs.existsSync(log), false, "no Antigravity program was started before Send");
  await send.click();

  const question = page.locator('[aria-label="Antigravity permission"]');
  await question.waitFor({ timeout: 30_000 });
  assert.match((await question.textContent())!, /Antigravity asks: Run command/);
  assert.equal(await question.locator('[aria-label="What it asks to do"]').textContent(), "command: ls ~/Documents");
  assert.deepEqual(await question.getByRole("button").allTextContents(), ["Allow", "Reject"]);
  await page.locator('[aria-label="Send progress"]').getByText(/Waiting for your answer/).waitFor();
  assert.equal(await question.locator("button:focus").count(), 0, "no choice takes the focus");
  await question.scrollIntoViewIfNeeded();
  await shot(page, "send-permission");

  await question.getByRole("button", { name: "Reject" }).click();
  await page.getByRole("button", { name: "Save profile", exact: true }).and(page.locator(":not([disabled])")).waitFor({ timeout: 30_000 });
  const entries = fs.readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.deepEqual(entries.filter((entry) => entry.permissionAnswer).map((entry) => entry.permissionAnswer), [{ outcome: { outcome: "selected", optionId: "no" } }]);
  assert.equal(entries.filter((entry) => entry.started).length, 1, "one press started agy once");
  await page.locator('[aria-label="Thread history"]').getByText("You chose “Reject” when Antigravity asked: Run command").waitFor();
});

// A coding agent stages sets with the packdeck command, outside the app. Home's Needs you holds one row for those that
// wait, which opens their change cards; only the Apply on a set's own card applies it, and its Undo takes the set back.
journey("a set your coding agent stages shows on Home and waits on the change card until Apply, and Undo and Discard take it back", { timeout: 180_000 + 12 * SHOT_ROOM_MS }, async (t) => {
  const root = scratchRoot(t);
  const env = scratch(root);
  const engine = engineFromEnv(env);
  const home = env.PACKDECK_HOME!;
  const imported = engine.stageFolder(path.join(root, "matt"));
  engine.validateDraft(imported.id, { selection: imported.choices.map((choice: { code: string }) => choice.code) });
  engine.confirmDraft(imported.id);
  engine.createProfile("Daily");
  engine.addToProfile("Daily", "matt", "grill-with-docs");
  engine.on("Daily");
  const cli = path.resolve(desktop, "..", "src", "cli.ts");
  const transcript: string[] = [];
  const stage = (name: string, set: unknown) => {
    const file = path.join(root, name);
    fs.writeFileSync(file, JSON.stringify(set, null, 2) + "\n");
    const run = spawnSync(process.execPath, [cli, "plugins", "stage", file], { env, encoding: "utf8" });
    transcript.push(`$ packdeck plugins stage ${name}\n${run.stdout}${run.stderr}exit status ${run.status}\n`);
    return run;
  };
  // What a set reaches: the plugin list, the profiles, the generated plugins and Claude Code's settings and skills.
  const reached = () => {
    const out: Record<string, string> = {};
    const walk = (place: string) => {
      if (!fs.existsSync(place)) return;
      if (fs.statSync(place).isDirectory()) for (const name of fs.readdirSync(place)) walk(path.join(place, name));
      else out[path.relative(root, place)] = createHash("sha256").update(fs.readFileSync(place)).digest("hex");
    };
    for (const place of [path.join(home, "plugins.json"), path.join(home, "profiles.json"), path.join(home, "generated"), path.join(root, "claude"), path.join(root, "skills", "claude")]) walk(place);
    return out;
  };
  const members = () => JSON.parse(fs.readFileSync(path.join(home, "profiles.json"), "utf8")).find((profile: { name: string }) => profile.name === "Daily").members.map((member: { skillName: string }) => member.skillName);
  const grokOff = () => engine.plugins.off().includes("route:grok");
  const daily = { title: "Daily profile with tdd, no Grok Build Send", operations: [{ op: "add-member", profile: "profile:Daily", pack: "pack:matt", skill: "tdd" }, { op: "switch", id: "route:grok", enabled: false }] };
  const app = await launch(root, env);
  const { page } = app;
  await idle(page);
  // The look for problems answers after the library settles, and here it lists a skill that some agents cannot see. Its
  // rows are counted beside Home too, so they come first and the staged row adds one.
  await page.locator('[data-need="unseen"]').first().waitFor();
  const otherNeeds = Number(await page.getByTestId("needs-count").textContent());
  const row = page.locator('[data-need="staged"]');
  assert.equal(await row.count(), 0);
  const before = reached();
  const staged = stage("agent-set.json", daily);
  assert.equal(staged.status, 0, staged.stderr);
  assert.deepEqual(reached(), before, "staging changes nothing a set reaches");
  // The agent stages from outside the app, which reads its staged sets again when its window is focused.
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await row.getByText(`Your coding agent staged “${daily.title}”`).waitFor();
  assert.equal(await page.getByTestId("needs-count").textContent(), String(otherNeeds + 1));
  assert.deepEqual(await row.getByRole("button").allTextContents(), ["Review"], "Home offers no Apply");
  await settled(page);
  await shot(page, "home-staged");
  // A narrow window puts the change card below the plugin list, and Review still lands on it.
  const window760 = page.viewportSize() ?? { width: 1180, height: 760 };
  await page.setViewportSize({ width: 760, height: 760 });
  await row.getByRole("button").focus();
  await page.keyboard.press("Enter");
  await page.waitForFunction(() => {
    const card = document.activeElement;
    if (!card?.hasAttribute("data-staged")) return false;
    const box = card.getBoundingClientRect();
    return box.top >= 0 && box.top < window.innerHeight;
  });
  await idle(page);
  await settled(page);
  await shot(page, "home-staged-review-760");
  await page.setViewportSize(window760);
  const card = page.locator('[data-testid="staged-change-card"]');
  await card.getByRole("button", { name: "Apply", exact: true }).and(page.locator(":not([disabled])")).waitFor();
  await idle(page);
  assert.equal(await card.getAttribute("aria-label"), `Staged set ${daily.title}`);
  assert.match(await card.innerText(), /Waiting for you/);
  assert.match(await card.innerText(), /Staged by your coding agent/);
  assert.deepEqual(await card.locator('[aria-label="Operations"] li').allInnerTexts(), ["Add pack:matt/tdd to profile:Daily", "Switch route:grok off"]);
  assert.match(await card.locator('[aria-label="Checks"]').innerText(), /check passed/);
  assert.equal(await card.locator("details").getAttribute("open"), null, "the staged file starts folded");
  assert.equal(await card.locator('[aria-label="Staged file"]').textContent(), fs.readFileSync(path.join(root, "agent-set.json"), "utf8"));
  assert.deepEqual(reached(), before, "showing the staged set changes nothing");
  assert.equal(grokOff(), false);

  // A narrow window puts the change card below the list, so the list's top points to the staged set.
  const size = page.viewportSize() ?? { width: 1180, height: 760 };
  const pointer = page.getByText("Your coding agent staged a set that waits for you on the change card.");
  assert.equal(await pointer.isVisible(), false, "a wide window shows the change card beside the list");
  await page.setViewportSize({ width: 760, height: 760 });
  await pointer.waitFor();
  await settled(page);
  await shot(page, "plugins-pointer-760");
  await page.getByRole("button", { name: "Review", exact: true }).click();
  await page.waitForFunction(() => { const box = document.querySelector('[data-testid="staged-sets"]')!.getBoundingClientRect(); return box.top >= 0 && box.top < window.innerHeight; });
  await page.setViewportSize(size);

  for (const theme of ["light", "dark"] as const) {
    for (const width of [1040, 760]) {
      await page.emulateMedia({ colorScheme: theme });
      await page.setViewportSize({ width, height: 760 });
      await page.locator('[aria-label="Change card and History"]').scrollIntoViewIfNeeded();
      await settled(page);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true, `${theme} ${width} does not scroll sideways`);
      await shot(page, `plugins-${theme}-${width}`);
    }
  }
  await page.emulateMedia({ colorScheme: null });
  await page.setViewportSize(size);

  // A set that touches the locked core is refused at staging, and no card appears for it.
  const locked = stage("locked-set.json", { title: "Switch the library off", operations: [{ op: "switch", id: "route:grok", enabled: false }, { op: "switch", id: "core:library", enabled: false }] });
  assert.equal(locked.status, 4);
  assert.match(locked.stderr, /the set is refused, so nothing was staged: operation 2: core:library is locked and is never changed by a set/);
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await idle(page);
  assert.equal(await card.count(), 1);

  await card.getByRole("button", { name: "Apply", exact: true }).click();
  await card.getByRole("button", { name: "Undo" }).waitFor();
  await idle(page);
  await tab(page, "Home");
  await page.getByRole("list", { name: "Profiles" }).waitFor();
  assert.equal(await row.count(), 0, "an applied set keeps its card but no longer waits");
  await tab(page, "Plugins");
  await card.getByRole("button", { name: "Undo" }).waitFor();
  await idle(page);
  assert.equal(grokOff(), true);
  assert.deepEqual(members(), ["grill-with-docs", "tdd"]);
  assert.notDeepEqual(reached(), before);
  assert.match(await card.innerText(), /Applied/);
  // The card is there as soon as Plugins opens, and History is read after that.
  const applied = page.locator('[data-testid="plugin-history"]').getByText(daily.title);
  await applied.first().waitFor();
  assert.equal(await applied.count(), 1);
  await page.locator('[aria-label="Change card and History"]').scrollIntoViewIfNeeded();
  await settled(page);
  await shot(page, "staged-applied");
  await card.getByRole("button", { name: "Undo" }).click();
  await card.getByText("Applied, then undone").waitFor();
  await idle(page);
  assert.equal(grokOff(), false);
  assert.deepEqual(members(), ["grill-with-docs"]);
  assert.deepEqual(reached(), before, "Undo puts back every file the set changed");
  await settled(page);
  await shot(page, "staged-undone");
  await card.getByRole("button", { name: "Close" }).click();
  await card.waitFor({ state: "detached" });
  await idle(page);

  // Discard drops a staged set and changes nothing else.
  const studio = stage("studio-set.json", { title: "Hide Create", operations: [{ op: "switch", id: "view:studio", enabled: false }] });
  assert.equal(studio.status, 0, studio.stderr);
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await card.getByRole("button", { name: "Discard", exact: true }).waitFor();
  assert.equal(await card.getAttribute("aria-label"), "Staged set Hide Create");
  await card.getByRole("button", { name: "Discard", exact: true }).click();
  await card.waitFor({ state: "detached" });
  await idle(page);
  assert.deepEqual(reached(), before);
  assert.equal(engine.plugins.off().includes("view:studio"), false);
  assert.deepEqual(fs.readdirSync(path.join(home, "staged-sets")), []);
  if (shots) fs.writeFileSync(path.join(shots, "stage-transcript.txt"), transcript.join("\n"));
  await quit(t, app);
});

// PACK-201: an external view needs actual key events and a second, deliberate Apply.
test("local view approval, explicit open and CLI withdrawal", { skip: process.platform !== "linux" || process.arch !== "x64" || (!packaged && !fs.existsSync(path.join(desktop, "dist-runner/client.mjs"))), timeout: 120_000 }, async t => {
  const { localPackage, id } = await import("../../test/local-view-fixture.ts");
  const root = scratchRoot(t);
  const env = scratch(root);
  const folder = localPackage(root);
  const { page } = await launch(root, env);
  const cli = (...args: string[]) => JSON.parse(execFileSync(process.execPath, [path.join(desktop, "../src/cli.ts"), "plugins", ...args, "--json"], { env, encoding: "utf8" }));
  await addPack(page, path.join(root, "matt"));
  await tab(page, "Plugins");
  const local = page.getByRole("region", { name: "Local code plugins" });
  const press = (action: string) => local.locator(`[data-local-view="${action}"]`).first().click();
  const capture = async (part: string, target: Locator) => {
    for (const theme of ["light", "dark"] as const) for (const width of [760, 1040]) {
      await page.emulateMedia({ colorScheme: theme });
      await page.setViewportSize({ width, height: 760 });
      await target.scrollIntoViewIfNeeded();
      assert.equal(await local.evaluate(el => el.scrollWidth <= el.clientWidth && document.documentElement.scrollWidth <= window.innerWidth), true);
      await shot(page, `local-${part}-${theme}-${width}`);
    }
  };
  await local.getByLabel("Local plugin folder").fill(folder);
  await press("add");
  await press("review");
  const field = local.getByLabel("Type yes to allow this code");
  await field.waitFor();
  assert.equal(cli("inspect", id).enabled, false);
  await assert.rejects(page.evaluate(id => (window as any).packdeckLocalView("apply", id), id), /button/);
  await field.pressSequentially("y");
  await field.fill("yes");
  await press("apply");
  await local.getByRole("alert").or(local.locator('[data-local-view="open"]')).waitFor();
  assert.equal(cli("inspect", id).approved, false);
  await press("review");
  await field.pressSequentially("yes");
  for (const key of ["Enter", "ArrowLeft", "Escape"]) await field.press(key);
  await capture("review", local.getByTestId("local-review"));
  await press("apply");
  await local.getByRole("alert").or(local.locator('[data-local-view="open"]')).waitFor();
  assert.equal(await local.getByRole("alert").count(), 0, await local.innerText());
  assert.equal(cli("inspect", id).enabled, true);
  await press("open");
  const result = local.getByRole("region", { name: "Plugin result" });
  await result.waitFor();
  assert.match(await result.innerText(), /tdd/);
  assert.equal(await result.locator("input,textarea,iframe,a,img").count(), 0);
  await capture("result", result);
  cli("off", id);
  assert.equal(cli("inspect", id).enabled, false);
  cli("on", id);
  assert.equal(cli("inspect", id).enabled, true);
  await press("navigate");
  await local.getByRole("alert").waitFor();
  assert.equal(await panelOf(page).count(), 0);
  await press("open");
  await result.waitFor();
  await press("navigate");
  await panelOf(page).waitFor();
  assert.equal(cli("deny", id).approved, false);
  assert.equal(cli("inspect", id).enabled, false);
});

// PACK-201's settings harness: the real worker proposes, the person reads the exact entry and presses Apply.
test("harness skill switch: approval, preview, Apply and Undo", { skip: process.platform !== "linux" || process.arch !== "x64" || (!packaged && !fs.existsSync(path.join(desktop, "dist-runner/client.mjs"))), timeout: 120_000 }, async t => {
  const { switchPackage, id } = await import("../../test/harness-fixture.ts");
  const root = scratchRoot(t);
  const env = scratch(root);
  const folder = switchPackage(root);
  const orbit = path.join(root, ".orbit");
  fs.mkdirSync(path.join(orbit, "skills", "release-notes"), { recursive: true });
  fs.writeFileSync(path.join(orbit, "skills", "release-notes", "SKILL.md"), "---\nname: release-notes\ndescription: Write release notes\n---\nWrite them.\n");
  const settings = path.join(orbit, "settings.json");
  const before = '{\n  "theme": "dark",\n  "skills": {\n    "disabled": []\n  }\n}\n';
  fs.writeFileSync(settings, before);
  const cli = (...args: string[]) => JSON.parse(execFileSync(process.execPath, [path.join(desktop, "../src/cli.ts"), "plugins", ...args, "--json"], { env, encoding: "utf8" }));
  const set = path.join(root, "orbit-agent.json");
  fs.writeFileSync(set, JSON.stringify({ operations: [{ op: "add", id: "agent:orbit", manifest: { id: "orbit", name: "Orbit", skills: [{ path: "~/.orbit/skills", switch: "quarantine" }], reload: "open a new Orbit session" } }] }));
  cli("apply", set);
  const { page } = await launch(root, env);
  await tab(page, "Plugins");
  const local = page.getByRole("region", { name: "Local code plugins" });
  const press = (action: string) => local.locator(`[data-local-view="${action}"]`).first().click();
  const capture = async (part: string, target: Locator) => {
    for (const theme of ["light", "dark"] as const) for (const width of [760, 1040]) {
      await page.emulateMedia({ colorScheme: theme });
      await page.setViewportSize({ width, height: 760 });
      await target.scrollIntoViewIfNeeded();
      assert.equal(await local.evaluate(el => el.scrollWidth <= el.clientWidth && document.documentElement.scrollWidth <= window.innerWidth), true);
      await shot(page, `switch-${part}-${theme}-${width}`);
    }
  };
  await local.getByLabel("Local plugin folder").fill(folder);
  await press("add");
  await press("review");
  const review = local.getByTestId("local-review");
  await review.waitFor();
  assert.ok((await review.innerText()).includes(JSON.stringify(settings)));
  await local.getByLabel("Type yes to allow this code").pressSequentially("yes");
  await capture("review", review);
  await press("apply");
  await local.locator('[data-local-view="skills"]').waitFor();
  assert.equal(fs.readFileSync(settings, "utf8"), before);
  await press("skills");
  const list = local.getByRole("region", { name: "Skill switches" });
  await list.waitFor();
  await press("propose");
  const preview = local.getByTestId("switch-preview");
  await preview.or(local.getByRole("alert")).waitFor();
  assert.equal(await local.getByRole("alert").count(), 0, await local.innerText());
  assert.equal(await preview.getByLabel("After").innerText(), '    "disabled": ["release-notes"]');
  assert.equal(fs.readFileSync(settings, "utf8"), before, "a preview writes nothing");
  await capture("preview", preview);
  // A script has no person's press, so it cannot apply the shown change.
  await assert.rejects(page.evaluate(id => (window as any).packdeckLocalView("switch", id), id), /button/);
  await press("switch");
  await local.getByRole("alert").waitFor();
  assert.match(await local.getByRole("alert").innerText(), /Switched release-notes off for Orbit/);
  assert.equal(fs.readFileSync(settings, "utf8"), before.replace('"disabled": []', '"disabled": ["release-notes"]'));
  const history = page.getByTestId("plugin-history");
  await history.getByText(/Switch release-notes off for Orbit/).first().waitFor();
  await capture("applied", local);
  await history.getByRole("button", { name: "Undo" }).click();
  await until("Undo to put the settings back", Date.now() + 30_000, () => fs.readFileSync(settings, "utf8") === before, t.signal);
});

// Intent: PACK-201 part routes-and-sources, in the real window with the real isolated worker: a code AI route shows
// the plugin, backend, model and request before Send and sends only to that choice; a link source parser shows its
// destination before anything is fetched, and a withdrawn parser fetches nothing. Claude Code is a local stand-in,
// and the link is never fetched: its only fetch here is one the withdrawal refuses first.
test("an AI route shows its choice before Send, and a link parser its destination before fetching", { skip: process.platform !== "linux" || process.arch !== "x64" || (!packaged && !fs.existsSync(path.join(desktop, "dist-runner/client.mjs"))), timeout: 180_000 + 2 * CLAUDE_CHECK_MS + 4 * SHOT_ROOM_MS }, async (t) => {
  const { codePackage, guest } = await import("../../test/code-fixtures.ts");
  const root = scratchRoot(t);
  const env: NodeJS.ProcessEnv = scratch(root);
  const programs = programStandIns(root);
  programs.claude("signed-in");
  const engine = engineFromEnv(env);
  const imported = engine.stageFolder(path.join(root, "matt"));
  engine.validateDraft(imported.id, { selection: imported.choices.map((choice: { code: string }) => choice.code) });
  engine.confirmDraft(imported.id);
  engine.createProfile("Source");
  engine.addToProfile("Source", "matt");
  const route = codePackage(root, "code:by-purpose", "route", [{ backend: "claude-code", model: "sonnet" }], guest(JSON.stringify({ backend: "claude-code", model: "sonnet" })));
  const source = "https://catalog.example.org/skills.zip";
  const parser = codePackage(root, "code:catalog", "source", "catalog.example.org", guest(JSON.stringify({ source })));
  const { page } = await launch(root, env);
  const cli = (...args: string[]) => JSON.parse(execFileSync(process.execPath, [path.join(desktop, "../src/cli.ts"), "plugins", ...args, "--json"], { env, encoding: "utf8" }));
  const capture = async (part: string, target: Locator) => {
    for (const theme of ["light", "dark"] as const) for (const width of [760, 1040]) {
      await page.emulateMedia({ colorScheme: theme });
      await page.setViewportSize({ width, height: 760 });
      await target.scrollIntoViewIfNeeded();
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
      await shot(page, `${part}-${theme}-${width}`);
    }
  };
  await tab(page, "Plugins");
  const local = page.getByRole("region", { name: "Local code plugins" });
  for (const [folder, id, name, says] of [
    [route, "code:by-purpose", "route-review", /Chooses one of these.*Claude Code sonnet.*never its text/],
    [parser, "code:catalog", "parser-review", /source on catalog\.example\.org/],
  ] as const) {
    await local.getByLabel("Local plugin folder").fill(folder);
    await local.locator('[data-local-view="add"]').click();
    const row = local.locator("div.border-t", { hasText: id });
    await row.locator('[data-local-view="review"]').click();
    const review = row.getByTestId("local-review");
    await review.waitFor();
    assert.match(await review.innerText(), says);
    await capture(name, review);
    await review.getByLabel("Type yes to allow this code").pressSequentially("yes");
    await review.locator('[data-local-view="apply"]').click();
    await row.locator('[data-local-view="off"]').waitFor();
    // Only a view has anything to open.
    assert.equal(await row.locator('[data-local-view="open"]').count(), 0);
    assert.equal(cli("inspect", id).enabled, true);
  }

  await stageMixInWindow(page);
  const card = page.locator("[aria-label=Request]");
  const mix = (await page.evaluate(() => (window as any).packdeckRequest("packdeck.draft.list"))).find((draft: { kind: string }) => draft.kind === "mix");
  const choose = async () => {
    await card.getByRole("button", { name: "Other ways to send" }).click({ timeout: ROUTES_CHECK_MS });
    await page.getByRole("menuitem", { name: "Choose with code:by-purpose" }).click();
    const panel = card.getByRole("region", { name: "Route choice" });
    await panel.waitFor();
    return panel;
  };
  const panel = await choose();
  assert.match(await panel.innerText(), /Send to Claude Code with model sonnet[\s\S]*code:by-purpose v1\.0\.0 \(sha256 [0-9a-f]{12}[\s\S]*with no tools/);
  assert.equal(fs.existsSync(`${programs.record}.launches`), false, "choosing starts no program");
  await capture("route-choice", panel);
  // Switched off and on again since it was shown: that choice no longer sends.
  cli("off", "code:by-purpose");
  cli("on", "code:by-purpose");
  await panel.getByRole("button", { name: "Send", exact: true }).click();
  await idle(page);
  assert.match(await errorText(page), /differs from the one shown/);
  assert.equal(fs.existsSync(`${programs.record}.launches`), false);
  await (await choose()).getByRole("button", { name: "Send", exact: true }).click();
  await page.getByText("Sent to Claude Code. The reply was checked as a pasted one would be.").waitFor({ timeout: ROUTES_CHECK_MS });
  assert.equal(fs.readFileSync(`${programs.record}.launches`, "utf8").trim().split("\n").length, 1);
  const { args } = JSON.parse(fs.readFileSync(programs.record, "utf8")) as { args: string[] };
  assert.equal(args[args.indexOf("--model") + 1], "sonnet");
  assert.notEqual(engine.inspectDraft(mix.id).selection, null);

  // The command line switches the route off while claude is working on the window's Send.
  await stageMixInWindow(page);
  const next = (await page.evaluate(() => (window as any).packdeckRequest("packdeck.draft.list"))).find((draft: { id: string; kind: string }) => draft.kind === "mix" && draft.id !== mix.id);
  programs.claude("hang");
  fs.rmSync(programs.record);
  await (await choose()).getByRole("button", { name: "Send", exact: true }).click();
  await until("claude to start", Date.now() + ROUTES_CHECK_MS, () => fs.existsSync(programs.record));
  const running = JSON.parse(fs.readFileSync(programs.record, "utf8")) as { pid: number; descendant: number };
  cli("off", "code:by-purpose");
  await page.getByText("Send stopped: the route plugin's approval changed. Nothing was applied.").first().waitFor({ timeout: ROUTES_CHECK_MS });
  await until("claude and what it started to stop", Date.now() + ROUTES_CHECK_MS, () => !alive(running.pid) && !alive(running.descendant));
  assert.equal(engine.inspectDraft(next.id).selection, null);
  const thread = await page.evaluate((id) => (window as any).packdeckRequest("packdeck.thread.get", { id }), next.id);
  assert.deepEqual(thread.messages.filter((message: { role: string }) => message.role === "reply"), []);

  await tab(page, "Library");
  await page.click("#open-add");
  const form = page.getByRole("form", { name: "New thread" });
  await form.getByLabel("Link or folder").fill("https://links.example.net/skills/test-first");
  await form.getByRole("combobox").selectOption("code:catalog");
  await click(page, "Show destination");
  const named = form.getByRole("region", { name: "Parser choice" });
  await named.waitFor();
  assert.match(await named.innerText(), /Fetch from catalog\.example\.org[\s\S]*code:catalog v1\.0\.0[\s\S]*Nothing has been fetched[\s\S]*https:\/\/catalog\.example\.org\/skills\.zip/);
  await capture("parser-choice", named);
  // The dialog says why it refused, and nothing says it a second time behind it.
  const refusal = async (words: RegExp) => {
    await page.getByRole("dialog").getByRole("alert").filter({ hasText: words }).waitFor();
    assert.equal(await page.locator("#messages .error").count(), 0);
  };
  const drafts = async () => (await page.evaluate(() => (window as any).packdeckRequest("packdeck.draft.list"))).length;
  const before = await drafts();
  cli("deny", "code:catalog");
  await named.getByRole("button", { name: "Fetch and review" }).click();
  await refusal(/Review this installation/);
  assert.equal(await drafts(), before);
  // The withdrawn parser stays chosen: neither the link nor a folder goes to Packdeck until the person says so.
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await form.getByRole("option", { name: "code:catalog (not available)" }).waitFor({ state: "attached" });
  assert.equal(await form.getByRole("combobox").inputValue(), "code:catalog");
  await click(page, "Show destination");
  await refusal(/code:catalog is not available/);
  await form.getByLabel("Link or folder").fill(path.join(root, "matt"));
  await click(page, "Show destination");
  await refusal(/A parser reads links only/);
  assert.equal(await drafts(), before);
  await form.getByRole("combobox").selectOption("");
  await form.getByRole("button", { name: "Stage for review" }).waitFor();
});

// Source: "Check it in your agent" in a tool server's panel keeps config state separate from Connection not checked, restricts /mcp steps
// to Claude Code and Codex, shows same-name sources and distinct transport guidance, fits 760x560 without container
// overflow, and writes no files or launches no agent stand-ins while inspecting.
journey("a tool server's panel keeps its state on disk separate from Connection not checked", { timeout: 180_000 + 8 * SHOT_ROOM_MS + QUIT_ROOM_MS }, async (t) => {
  const root = scratchRoot(t);
  const env = scratch(root);
  const grokSystem = path.join(root, "grok-system");
  fs.mkdirSync(grokSystem, { recursive: true });
  env.PACKDECK_GROK_SYSTEM_DIR = grokSystem;
  for (const name of ["CURSOR", "PI", "COPILOT", "OPENCODE", "AGENTS", "KIMI", "KIMI_CODE"]) {
    const dir = path.join(root, name.toLowerCase());
    fs.mkdirSync(dir, { recursive: true });
    env[`PACKDECK_${name}_HOME`] = dir;
  }
  const secretSentinel = "PACKDECK_MCP_GUIDANCE_SECRET_9911";
  const bin = programFolder(root);
  const standInLogs = ["claude", "codex", "grok", "agy"].map((name) => path.join(root, `${name}.log`));
  const logScript = path.join(root, "log-and-exit.mjs");
  const claudeWrapper = path.join(root, "claude-log-wrapper.mjs");
  fs.writeFileSync(logScript, `import fs from "node:fs";\nconst [logFile, label, ...rest] = process.argv.slice(2);\nfs.appendFileSync(logFile, label + " " + rest.join(" ") + "\\n");\nprocess.exit(1);\n`);
  const claudeStandIn = path.resolve(desktop, "..", "test", "claude-stand-in.ts");
  fs.writeFileSync(claudeWrapper, `import { spawnSync } from "node:child_process";\nimport fs from "node:fs";\nconst [logFile, ...rest] = process.argv.slice(2);\nfs.appendFileSync(logFile, "claude " + rest.join(" ") + "\\n");\nconst res = spawnSync(process.execPath, ["--experimental-strip-types", "--no-warnings", ${JSON.stringify(claudeStandIn)}, ...rest], { stdio: "inherit", env: process.env });\nprocess.exit(res.status ?? 1);\n`);
  if (windows) {
    const builtExe = path.join(root, "stand-in-program.exe");
    fs.writeFileSync(path.join(bin, "claude.exe.target"), [process.execPath, claudeWrapper, path.join(root, "claude.log")].join("\n"));
    for (const name of ["codex", "grok"]) {
      fs.copyFileSync(builtExe, path.join(bin, `${name}.exe`));
      fs.writeFileSync(path.join(bin, `${name}.exe.target`), [process.execPath, logScript, path.join(root, `${name}.log`), name].join("\n"));
    }
  } else {
    fs.writeFileSync(path.join(bin, "claude"), `#!/bin/sh\nset -a\n. ${shellQuote(path.join(bin, "claude.env"))}\nset +a\nexec ${shellQuote(process.execPath)} ${shellQuote(claudeWrapper)} ${shellQuote(path.join(root, "claude.log"))} "$@"\n`, { mode: 0o755 });
    fs.writeFileSync(path.join(bin, "codex"), `#!/bin/sh\nexec ${shellQuote(process.execPath)} ${shellQuote(logScript)} ${shellQuote(path.join(root, "codex.log"))} codex "$@"\n`, { mode: 0o755 });
    fs.writeFileSync(path.join(bin, "grok"), `#!/bin/sh\nexec ${shellQuote(process.execPath)} ${shellQuote(logScript)} ${shellQuote(path.join(root, "grok.log"))} grok "$@"\n`, { mode: 0o755 });
  }
  const claudeJson = path.join(root, ".claude.json");
  const claudeSettings = path.join(env.PACKDECK_CLAUDE_HOME!, "settings.json");
  const codexToml = path.join(env.PACKDECK_CODEX_HOME!, "config.toml");
  const grokToml = path.join(env.PACKDECK_GROK_HOME!, "config.toml");

  fs.writeFileSync(claudeJson, JSON.stringify({
    mcpServers: {
      "docs-http": { type: "http", url: "https://docs.example.test/mcp", headers: { Authorization: `Bearer ${secretSentinel}` } },
      "shared-tool": { type: "http", url: "https://shared-claude.example.test/mcp" },
      "local-stdio": { type: "stdio", command: "node", args: ["server.mjs"], env: { API_TOKEN: secretSentinel } },
      "legacy-sse": { type: "sse", url: "https://events.example.test/sse" },
      "ext-off": { type: "http", url: "https://off.example.test/mcp", disabled: true },
    },
  }, null, 2) + "\n");
  fs.writeFileSync(claudeSettings, JSON.stringify({
    mcpServers: {
      "shared-tool": { type: "stdio", command: "node", args: ["settings-server.mjs"] },
    },
  }, null, 2) + "\n");
  fs.writeFileSync(codexToml, [
    "[mcp_servers.shared-tool]",
    'url = "https://shared-codex.example.test/mcp"',
    "",
    "[mcp_servers.codex-stdio]",
    'command = "uv"',
    'args = ["run", "mcp-server"]',
  ].join("\n") + "\n");
  fs.writeFileSync(grokToml, [
    "[mcp_servers.grok-helper]",
    'command = "echo"',
    'args = ["ok"]',
  ].join("\n") + "\n");

  const packDir = path.join(root, "mcp-guidance-pack");
  fs.mkdirSync(path.join(packDir, ".claude-plugin"), { recursive: true });
  fs.mkdirSync(path.join(packDir, "skills", "guide"), { recursive: true });
  fs.mkdirSync(path.join(packDir, "scripts"), { recursive: true });
  fs.writeFileSync(path.join(packDir, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "mcp-guidance-pack" }));
  fs.writeFileSync(path.join(packDir, "skills", "guide", "SKILL.md"), "---\nname: guide\ndescription: Pack guide.\n---\n# guide\n");
  fs.writeFileSync(path.join(packDir, "scripts", "echo.mjs"), "export const ok = true;\n");
  fs.writeFileSync(path.join(packDir, ".mcp.json"), JSON.stringify({
    mcpServers: {
      "pack-echo": { command: "node", args: ["${CLAUDE_PLUGIN_ROOT}/scripts/echo.mjs"] },
      "pack-refused": { command: "npx", args: ["-y", "remote-srv"] },
    },
  }, null, 2) + "\n");

  const app = await launch(root, env);
  const { page } = app;
  await addPack(page, packDir);
  await page.setViewportSize({ width: 760, height: 560 });
  await page.locator('[data-focus-key="nav:skills"]').click();
  await page.locator('[data-focus-key="hub-tab:mcp"]').click();

  // Stash local-stdio via the real UI switch so disabled-mcp.json contains a Packdeck-stashed entry.
  const stashToggle = page.getByRole("switch", { name: "Toggle tool server local-stdio" });
  await reveal(page, page.locator('[data-mcp-id="claude-json:mcp:local-stdio"]'));
  await stashToggle.click();
  await idle(page);

  const hashFile = (filePath: string) =>
    fs.existsSync(filePath) ? createHash("sha256").update(fs.readFileSync(filePath)).digest("hex") : null;
  const watchedFiles = [
    claudeJson,
    claudeSettings,
    codexToml,
    grokToml,
    path.join(env.PACKDECK_HOME!, "disabled-mcp.json"),
    path.join(env.PACKDECK_HOME!, "approvals.json"),
  ];
  const beforeHashes = watchedFiles.map((filePath) => [filePath, hashFile(filePath)] as const);
  assert.notEqual(beforeHashes[4][1], null, "disabled-mcp.json exists after stashing local-stdio");
  assert.equal(beforeHashes[5][1], null, "approvals.json does not exist before any approval");

  const openMcp = async (id: string) => {
    if (await panelOf(page).count()) await closeInspector(page);
    await openItem(page, page.locator(`[data-mcp-id="${id}"]`));
    await openPart(page, "connect");
    await page.getByTestId("mcp-check-in-agent").waitFor();
  };

  const readLog = (filePath: string) => (fs.existsSync(filePath) ? fs.readFileSync(filePath, "utf8") : null);
  const beforeStandInLogs = standInLogs.map((filePath) => [filePath, readLog(filePath)] as const);

  const assertNoHorizontalOverflow = async (label: string) => {
    const metrics = await page.evaluate(() => {
      const drawer = document.querySelector("[data-item-panel]");
      const scroll = document.querySelector("[data-item-panel] .doc-scroll");
      const section = document.querySelector('[data-testid="mcp-check-in-agent"]');
      const scrollRect = scroll?.getBoundingClientRect();
      const sectionRect = section?.getBoundingClientRect();
      return {
        docOk: document.documentElement.scrollWidth <= window.innerWidth,
        docScrollWidth: document.documentElement.scrollWidth,
        windowInnerWidth: window.innerWidth,
        drawerOk: drawer ? drawer.scrollWidth <= drawer.clientWidth : false,
        drawerScrollWidth: drawer?.scrollWidth ?? -1,
        drawerClientWidth: drawer?.clientWidth ?? -1,
        scrollOk: scroll ? scroll.scrollWidth <= scroll.clientWidth : false,
        scrollScrollWidth: scroll?.scrollWidth ?? -1,
        scrollClientWidth: scroll?.clientWidth ?? -1,
        sectionOk: section ? section.scrollWidth <= section.clientWidth : false,
        sectionScrollWidth: section?.scrollWidth ?? -1,
        sectionClientWidth: section?.clientWidth ?? -1,
        sectionFitsInScroll: Boolean(scrollRect && sectionRect && sectionRect.right <= scrollRect.right + 1),
      };
    });
    assert.equal(metrics.docOk, true, `${label}: document scrolls sideways (${metrics.docScrollWidth} > ${metrics.windowInnerWidth})`);
    assert.equal(metrics.drawerOk, true, `${label}: drawer scrolls sideways (${metrics.drawerScrollWidth} > ${metrics.drawerClientWidth})`);
    assert.equal(metrics.scrollOk, true, `${label}: inspector scroll container scrolls sideways (${metrics.scrollScrollWidth} > ${metrics.scrollClientWidth})`);
    assert.equal(metrics.sectionOk, true, `${label}: Check in agent section scrolls sideways (${metrics.sectionScrollWidth} > ${metrics.sectionClientWidth})`);
    assert.equal(metrics.sectionFitsInScroll, true, `${label}: Check in agent extends past inspector scroll container`);
  };

  // 1. Installed HTTP server (light & dark at 760x560).
  await openMcp("claude-json:mcp:docs-http");
  assert.match(await page.getByTestId("mcp-config-scope").innerText(), /User scope \(~\/\.claude\.json\)/);
  assert.match(await page.getByTestId("mcp-config-state").innerText(), /Enabled on disk/);
  assert.equal((await page.getByTestId("mcp-connection-status").innerText()).trim(), "Connection not checked");
  assert.match(await page.getByTestId("mcp-guidance-steps").innerText(), /same project/);
  assert.match(await page.getByTestId("mcp-guidance-steps").innerText(), /\/mcp/);
  assert.match(await page.getByTestId("mcp-cli-list-note").innerText(), /claude mcp list/);
  assert.match(await page.getByTestId("mcp-check-in-agent").innerText(), /Unspecified editors, remote clients, and cloud sessions/);
  const httpTransport = await page.getByTestId("mcp-transport-guidance").innerText();
  assert.match(httpTransport, /HTTP/);
  assert.equal((await panelOf(page).innerText()).includes(secretSentinel), false);
  for (const theme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme: theme });
    await settled(page);
    await assertNoHorizontalOverflow(`${theme} 760x560 docs-http`);
    await shot(page, `after-mcp-inspector-${theme}-760x560`);
  }

  // 2. Help topics (keyboard Enter toggle on Connected) and no persistence on reopen.
  await page.emulateMedia({ colorScheme: "light" });
  await settled(page);
  for (const topicId of ["absent", "auth-required", "other-failure"]) {
    await page.getByTestId(`mcp-help-topic:${topicId}`).locator("summary").click();
  }
  const connectedSummary = page.getByTestId("mcp-help-topic:connected").locator("summary");
  await connectedSummary.focus();
  await page.keyboard.press("Enter");
  assert.equal(await page.getByTestId("mcp-help-topic:connected").evaluate((el) => (el as HTMLDetailsElement).open), true);
  assert.equal((await page.getByTestId("mcp-connection-status").innerText()).trim(), "Connection not checked");
  await page.getByTestId("mcp-help-topic:connected").scrollIntoViewIfNeeded();
  await assertNoHorizontalOverflow("light 760x560 help topics open");
  await shot(page, "after-mcp-help-connected-light-760x560");
  await openPart(page, "says");
  await page.getByTestId("mcp-config").waitFor();
  assert.equal((await page.getByTestId("mcp-config").innerText()).includes(secretSentinel), false);
  await openMcp("claude-json:mcp:docs-http");
  assert.equal((await page.getByTestId("mcp-connection-status").innerText()).trim(), "Connection not checked");

  // 3. Off, stashed, unapproved library, and refused library entries.
  await openMcp("claude-json:mcp:ext-off");
  assert.match(await page.getByTestId("mcp-config-state").innerText(), /Off on disk/);
  assert.equal((await page.getByTestId("mcp-connection-status").innerText()).trim(), "Connection not checked");

  await openMcp("claude-json:mcp:local-stdio");
  assert.match(await page.getByTestId("mcp-config-state").innerText(), /Moved aside/);
  assert.equal((await page.getByTestId("mcp-connection-status").innerText()).trim(), "Connection not checked");
  const stdioTransport = await page.getByTestId("mcp-transport-guidance").innerText();
  assert.match(stdioTransport, /stdio/);
  assert.notEqual(stdioTransport, httpTransport);

  await openMcp("claude-json:mcp:legacy-sse");
  const sseTransport = await page.getByTestId("mcp-transport-guidance").innerText();
  assert.match(sseTransport, /SSE/);
  assert.notEqual(sseTransport, httpTransport);
  assert.notEqual(sseTransport, stdioTransport);

  const packEchoRow = page.locator('[data-mcp-id]').filter({ hasText: "pack-echo" });
  if (await panelOf(page).count()) await closeInspector(page);
  await reveal(page, packEchoRow);
  const packEchoId = (await packEchoRow.getAttribute("data-mcp-id"))!;
  await openMcp(packEchoId);
  assert.match(await page.getByTestId("mcp-config-scope").innerText(), /Library pack/);
  assert.match(await page.getByTestId("mcp-config-state").innerText(), /Needs your yes/);
  assert.equal((await page.getByTestId("mcp-connection-status").innerText()).trim(), "Connection not checked");
  await page.locator('[data-focus-key="mcp-guidance-agent:codex"]').click();
  assert.match(await page.getByTestId("mcp-cli-list-note").innerText(), /codex mcp list/);

  const packRefusedRow = page.locator('[data-mcp-id]').filter({ hasText: "pack-refused" });
  if (await panelOf(page).count()) await closeInspector(page);
  await reveal(page, packRefusedRow);
  const packRefusedId = (await packRefusedRow.getAttribute("data-mcp-id"))!;
  await openMcp(packRefusedId);
  assert.match(await page.getByTestId("mcp-config-scope").innerText(), /Library pack/);
  assert.match(await page.getByTestId("mcp-config-state").innerText(), /Refused/);
  assert.equal((await page.getByTestId("mcp-connection-status").innerText()).trim(), "Connection not checked");

  // 4. Same-name sources across ~/.claude.json, settings.json, and ~/.codex/config.toml.
  await closeInspector(page);
  for (const [id, twice] of [["claude-json", true], ["claude-settings", true], ["codex", false]] as const) {
    const row = page.locator(`[data-mcp-id="${id}:mcp:shared-tool"]`);
    await reveal(page, row);
    assert.equal((await row.innerText()).includes("Loads twice"), twice, `${id} in the list`);
  }

  await openMcp("claude-json:mcp:shared-tool");
  assert.match(await page.getByTestId("mcp-config-scope").innerText(), /User scope \(~\/\.claude\.json\)/);
  assert.match(await page.getByTestId("mcp-same-name-sources").innerText(), /Scope not established \(settings\.json\)/);
  assert.match(await page.getByTestId("mcp-same-name-sources").innerText(), /User scope \(~\/\.codex\/config\.toml\)/);

  await openMcp("claude-settings:mcp:shared-tool");
  assert.match(await page.getByTestId("mcp-config-scope").innerText(), /Scope not established \(settings\.json\)/);

  await openMcp("codex:mcp:shared-tool");
  assert.match(await page.getByTestId("mcp-config-scope").innerText(), /User scope \(~\/\.codex\/config\.toml\)/);
  assert.match(await page.getByTestId("mcp-cli-list-note").innerText(), /codex mcp list/);
  assert.match(await page.getByTestId("mcp-same-name-sources").innerText(), /User scope \(~\/\.claude\.json\)/);
  assert.match(await page.getByTestId("mcp-same-name-sources").innerText(), /Scope not established \(settings\.json\)/);
  assert.doesNotMatch(await panelOf(page).innerText(), /Hidden by another copy|Same server name also appears in/);
  await settled(page);
  await assertNoHorizontalOverflow("light 760x560 codex same-name");
  await shot(page, "after-mcp-same-name-codex-light-760x560");

  // 5. Unsupported client (Grok Build) gets explicit limit with no /mcp instructions.
  await openMcp("grok:mcp:grok-helper");
  assert.ok(await page.getByTestId("mcp-unsupported-limit").count());
  assert.equal(await page.getByTestId("mcp-cli-list-note").count(), 0);
  assert.doesNotMatch(await page.getByTestId("mcp-check-in-agent").innerText(), /\/mcp|claude mcp|codex mcp/i);
  await page.emulateMedia({ colorScheme: "dark" });
  await settled(page);
  await assertNoHorizontalOverflow("dark 760x560 unsupported grok");
  await shot(page, "after-mcp-unsupported-grok-dark-760x560");

  // Confirm zero side effects on files or stand-in binaries while inspecting.
  for (const [filePath, expectedHash] of beforeHashes) {
    assert.equal(hashFile(filePath), expectedHash, `${path.basename(filePath)} was unchanged while inspecting`);
  }
  for (const [filePath, expectedLog] of beforeStandInLogs) {
    assert.equal(readLog(filePath), expectedLog, `${path.basename(filePath)} gained no launches while inspecting`);
  }
  await quit(t, app);
});

// Intent: PACK-163 in the real window, the reply shows while a Send runs: under its request by default, with the
// sidebar and thread row saying Sending, in both themes at the two minimum widths; Settings can move it to a Live tab;
// and Cancel keeps the text written so far as a reply never checked. The program is a stand-in that streams one piece.
test("the window shows a running Send's reply as it is written, in the thread or a Live tab, and Cancel keeps it as never checked", { timeout: 300_000 }, async (t) => {
  const root = scratchRoot(t);
  const env: NodeJS.ProcessEnv = { ...scratch(root), PACKDECK_ACCOUNTS_HOME: path.join(root, "accounts") };
  const programs = programStandIns(root, env);
  programs.claude("streams-then-hang");
  const engine = engineFromEnv({ ...inherited, ...env });
  const imported = engine.stageFolder(path.join(root, "matt"));
  engine.validateDraft(imported.id, { selection: imported.choices.map((choice: { code: string }) => choice.code) });
  engine.confirmDraft(imported.id);
  engine.createProfile("Source");
  engine.addToProfile("Source", "matt");
  const { page } = await launch(root, env);
  await stageMixInWindow(page);
  await page.getByRole("button", { name: "Send to Claude Code" }).click();
  const live = page.locator('[aria-label="Live reply"]');
  await live.waitFor({ timeout: 60_000 });
  await until("the first piece shows", Date.now() + 30_000, async () => (await live.textContent()) === '{"selection":["S1"],');
  assert.match(await page.locator('#nav [data-focus-key="nav:studio"]').innerText(), /Sending/);
  assert.match((await page.locator('[aria-label="Send progress"]').textContent())!, /Writing the reply/);
  for (const colorScheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme });
    for (const width of [1040, 760]) {
      await page.setViewportSize({ width, height: 700 });
      assert.equal(await live.isVisible(), true, `${colorScheme} ${width}`);
      await live.scrollIntoViewIfNeeded();
      await page.waitForTimeout(500);
      await shot(page, `live-reply-thread-${colorScheme}-${width}`);
    }
  }
  await page.setViewportSize({ width: 1040, height: 700 });
  await page.emulateMedia({ colorScheme: "light" });

  await tab(page, "Settings");
  await openAdvancedSettings(page);
  await page.getByRole("radio", { name: "In a Live tab" }).or(page.getByRole("button", { name: "In a Live tab" })).first().click();
  await page.locator('#nav [data-focus-key="nav:live"]').click();
  await live.waitFor({ timeout: 30_000 });
  assert.equal(await live.textContent(), '{"selection":["S1"],');
  await shot(page, "live-reply-tab");
  await page.locator('[aria-label^="Live Send for"]').getByRole("button", { name: "Cancel" }).click();
  await page.getByText(/No Send is running/).waitFor({ timeout: 30_000 });
  await tab(page, "Create");
  await page.locator('[aria-label="Thread history"]').getByText(/Partial reply, never checked/).waitFor({ timeout: 30_000 });
  const mix = (await page.evaluate(() => (window as any).packdeckRequest("packdeck.draft.list"))).find((draft: { kind: string }) => draft.kind === "mix");
  assert.equal(engine.inspectDraft(mix.id).selection, null, "the cancelled Send applied nothing");
});

// Intent: PACK-163 in the real window, a build Send's reply shows while it is written and ends checked: thinking folded,
// the files listed with a Raw reply switch, the place held while more arrives, the thread found again by the AI Studio
// item, the rail's mark at 760 px, both themes at both minimum widths, a Live tab chosen in Settings, and History
// keeping the thinking. The program is a stand-in that writes each piece when the test asks.
test("the window shows a build Send's reply as it is written, holds the reader's place, and keeps it with its thinking once checked", { timeout: 600_000 }, async (t) => {
  const root = scratchRoot(t);
  const env: NodeJS.ProcessEnv = { ...scratch(root), PACKDECK_ACCOUNTS_HOME: path.join(root, "accounts") };
  const programs = programStandIns(root, env);
  programs.claude("streams-gated");
  const { page } = await launch(root, env);
  let steps = 0;
  const write = (value: object) => {
    fs.writeFileSync(`${programs.record}.tmp`, JSON.stringify(value));
    fs.renameSync(`${programs.record}.tmp`, `${programs.record}.step-${steps++}`);
  };
  const thinking = "Planning one file for release notes.";
  const body = "---\nname: release-notes\ndescription: Writes release notes from the git log.\n---\n\n" + "Group the git log by change type.\n".repeat(60);
  const reply = JSON.stringify({ name: "release-notes", description: "Writes release notes from the git log.", files: [{ path: "release-notes/SKILL.md", text: body }] });
  const cut = reply.indexOf("Group the git log") + 900;

  await tab(page, "Create");
  await click(page, "Build skill");
  await page.locator('form[aria-label="New thread"] textarea').fill("A skill that writes release notes from the git log");
  await click(page, "Make request");
  await page.getByRole("button", { name: "Send to Claude Code" }).click();
  write({ delta: ["thinking", thinking] });
  write({ delta: ["reply", reply.slice(0, cut)] });
  const file = page.locator('[aria-label="Live text of release-notes/SKILL.md"]');
  await file.waitFor({ timeout: 60_000 });
  const thought = page.locator('details:has([aria-label="Live thinking"])');
  assert.equal(await thought.getAttribute("open"), null, "thinking is folded");
  assert.match((await page.locator('[aria-label="Files in the reply"]').textContent())!, /release-notes\/SKILL\.md.*writing/);

  await tab(page, "Home");
  await tab(page, "Create");
  await file.waitFor({ timeout: 30_000 });
  assert.match((await page.locator('[aria-label="Send progress"]').textContent())!, /Writing the reply/);

  const rail = page.locator('#nav [role=img][aria-label="Sending"]');
  for (const colorScheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme });
    for (const width of [1040, 760]) {
      await page.setViewportSize({ width, height: 700 });
      await file.scrollIntoViewIfNeeded();
      await page.waitForTimeout(500);
      assert.equal(await rail.isVisible(), width === 760, `the rail mark at ${width}`);
      if (width === 760) {
        const mark = (await rail.boundingBox())!;
        const item = (await page.locator('#nav [data-focus-key="nav:studio"]').boundingBox())!;
        assert.ok(mark.width > 0 && mark.x >= item.x && mark.x + mark.width <= item.x + item.width + 1 && mark.y >= item.y - 1, `the mark sits on the Create item: ${JSON.stringify({ mark, item })}`);
      }
      await shot(page, `live-build-thread-${colorScheme}-${width}`);
    }
  }
  await page.setViewportSize({ width: 1040, height: 700 });
  await page.emulateMedia({ colorScheme: "light" });

  // Scrolled up, the file holds its place while more arrives; Jump to latest returns to the newest line.
  await file.evaluate((box) => { box.scrollTop = 0; });
  const jump = page.getByRole("button", { name: "Jump to latest" });
  await jump.waitFor({ timeout: 30_000 });
  const before = (await file.textContent())!.length;
  write({ delta: ["reply", reply.slice(cut, cut + 400)] });
  await until("more of the file to arrive", Date.now() + 30_000, async () => (await file.textContent())!.length > before);
  assert.equal(await file.evaluate((box) => box.scrollTop), 0, "the place is held");
  await shot(page, "live-build-held");
  await jump.click();
  assert.ok(await file.evaluate((box) => box.scrollHeight - box.scrollTop - box.clientHeight <= 24), "back at the newest line");

  await page.getByRole("checkbox", { name: "Raw reply" }).check();
  assert.equal(await page.locator('[aria-label="Live reply"]').textContent(), reply.slice(0, cut + 400));
  await shot(page, "live-build-raw");

  await tab(page, "Settings");
  await openAdvancedSettings(page);
  await page.getByRole("radio", { name: "In a Live tab" }).click();
  await page.locator('#nav [data-focus-key="nav:live"]').click();
  await file.waitFor({ timeout: 30_000 });
  assert.equal(await thought.getAttribute("open"), null, "thinking is folded in the Live tab");
  await shot(page, "live-build-tab");

  write({ delta: ["reply", reply.slice(cut + 400)] });
  write({ result: reply });
  await page.getByText(/No Send is running/).waitFor({ timeout: 60_000 });
  await tab(page, "Create");
  await page.locator('[aria-label="Send result"]').getByText("Sent to Claude Code · reply checked · build-skill request").waitFor({ timeout: 30_000 });
  const history = page.locator('[aria-label="Thread history"]');
  await history.getByText("Reply checked", { exact: true }).click();
  const kept = history.locator('details:has(> summary:text-is("Thinking"))');
  assert.equal(await kept.getAttribute("open"), null, "History keeps the thinking folded");
  await kept.locator("summary").click();
  assert.equal(await kept.locator("pre").textContent(), thinking);
  await shot(page, "live-build-history");
});

async function openHomeDuplicates(page: Page): Promise<Locator> {
  await tab(page, "Home");
  await click(page, "Show duplicates");
  return page.getByTestId("dedupe-details");
}

async function homeDedupeShots(page: Page, name: string): Promise<void> {
  if (!shots) return;
  await page.emulateMedia({ colorScheme: "light" });
  for (const width of [1440, 760]) {
    await page.setViewportSize({ width, height: 900 });
    await settled(page);
    await shot(page, `home-dedupe-${name}-${width}`);
  }
}

journey("Home offers Deduplicate for the generated copy, not for an old Antigravity copy or personal hooks", { timeout: 90_000 + QUIT_ROOM_MS + 8 * SHOT_ROOM_MS }, async (t) => {
  const root = scratchRoot(t);
  const env = scratch(root);
  const engine = engineFromEnv(env);
  const source = path.join(root, "guard");
  fs.mkdirSync(path.join(source, ".claude-plugin"), { recursive: true });
  fs.mkdirSync(path.join(source, "hooks"));
  const own = path.join(root, "guard.mjs");
  const script = "process.exit(0);\n";
  fs.writeFileSync(own, script);
  fs.writeFileSync(path.join(source, "guard.mjs"), script);
  fs.writeFileSync(path.join(source, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "guard", version: "1.0.0" }));
  const declared = (command: string) => ({ hooks: { PreToolUse: [{ hooks: [{ type: "command", command }] }] } });
  fs.writeFileSync(path.join(source, "hooks", "hooks.json"), JSON.stringify(declared('node "${CLAUDE_PLUGIN_ROOT}/guard.mjs"')));
  const pack = engine.add(source);
  for (const part of engine.parts()) if (part.kind === "hook") engine.allowPart(part.id, part.hash);
  engine.createProfile("Work");
  engine.addToProfile("Work", pack.id);
  engine.on("Work");
  const generated = path.join(env.PACKDECK_HOME!, "generated", "marketplace", "plugins");
  const copy = path.join(env.PACKDECK_GEMINI_HOME!, "plugins", "pd-work");
  fs.cpSync(path.join(generated, "pd-work"), copy, { recursive: true });
  engine.off("Work");
  engine.renameProfile("Work", "Daily");
  engine.on("Daily");
  const personal = declared(`node ${JSON.stringify(own)}`);
  const agySettings = path.join(env.PACKDECK_GEMINI_HOME!, "hooks.json");
  fs.writeFileSync(agySettings, JSON.stringify(personal));
  const copyBefore = fs.readFileSync(path.join(copy, "hooks.json"));
  const claudeSettings = path.join(env.PACKDECK_CLAUDE_HOME!, "settings.json");
  const original = JSON.parse(fs.readFileSync(claudeSettings, "utf8"));
  const generatedHooks = path.join(generated, "pd-daily", "hooks", "hooks.json");
  assert.ok(fs.existsSync(generatedHooks));

  const { page } = await launch(root, env);
  const details = await openHomeDuplicates(page);
  const action = details.getByRole("button", { name: "Deduplicate", exact: true });
  const antigravity = details.getByText(/The copy of pd-work installed in Antigravity.*leaves that copy in place/);
  await antigravity.waitFor();
  await homeDedupeShots(page, "antigravity-only");
  assert.equal(await action.count(), 0, "the old Antigravity copy is reported, not offered for repair");

  const claudeBefore = JSON.stringify({ ...original, ...personal });
  fs.writeFileSync(claudeSettings, claudeBefore);
  await rescan(page);
  await openHomeDuplicates(page);
  const projected = details.getByText(/Published plugin pd-daily still carries hook.*for claude/);
  await projected.waitFor();
  await antigravity.waitFor();
  await homeDedupeShots(page, "mixed");
  await action.click();
  await idle(page);
  await projected.waitFor({ state: "hidden" });
  await antigravity.waitFor();
  await homeDedupeShots(page, "mixed-fixed");
  assert.equal(await action.count(), 0, "the remaining duplicate is not repairable");
  assert.equal(fs.existsSync(generatedHooks), false, "the generated copy no longer holds the hook");
  assert.equal(fs.readFileSync(claudeSettings, "utf8"), claudeBefore, "the personal hook setting is untouched");
  assert.deepEqual(fs.readFileSync(path.join(copy, "hooks.json")), copyBefore);

  fs.rmSync(agySettings);
  const grokHooks = path.join(env.PACKDECK_GROK_HOME!, "hooks");
  fs.mkdirSync(grokHooks, { recursive: true });
  fs.writeFileSync(path.join(grokHooks, "guard.json"), JSON.stringify(personal));
  await rescan(page);
  await openHomeDuplicates(page);
  await details.getByText(/is active in both/).waitFor();
  await homeDedupeShots(page, "personal-only");
  assert.equal(await action.count(), 0, "the action would not change either personal hook");
});

journey("Home leaves reports alone and offers Deduplicate for the Grok fallback it can stop", { timeout: 90_000 + QUIT_ROOM_MS + 10 * SHOT_ROOM_MS }, async (t) => {
  const root = scratchRoot(t);
  const env = scratch(root);
  const writeSkill = (dir: string, name: string, desc: string) => {
    fs.mkdirSync(path.join(dir, name), { recursive: true });
    fs.writeFileSync(path.join(dir, name, "SKILL.md"), `---\nname: ${name}\ndescription: ${desc}\n---\n\n# ${name}\n`);
  };
  const engine = engineFromEnv(env);
  engine.createProfile("Work");
  const skill = "release-check";
  writeSkill(env.PACKDECK_AGENTS_SKILLS!, skill, "Verify what will ship.");
  writeSkill(env.PACKDECK_PI_SKILLS!, skill, "Verify what the release contains.");
  const claude = path.join(env.PACKDECK_CLAUDE_HOME!, "settings.json");
  const { page } = await launch(root, env);
  const details = await openHomeDuplicates(page);
  const action = details.getByRole("button", { name: "Deduplicate", exact: true });
  const shadowed = details.getByText("Shadowed", { exact: true });
  await shadowed.first().waitFor();
  await homeDedupeShots(page, "shadowed-only");
  assert.equal(await action.count(), 0, "shadowing is informational");

  fs.rmSync(path.join(env.PACKDECK_PI_SKILLS!, skill), { recursive: true });
  const foreign = path.join(env.PACKDECK_GROK_HOME!, "plugins", "pd-work");
  fs.mkdirSync(foreign, { recursive: true });
  fs.writeFileSync(claude, JSON.stringify({ enabledPlugins: { "pd-work@packdeck": true } }));
  await rescan(page);
  await openHomeDuplicates(page);
  await details.getByText("grok-foreign-plugin", { exact: true }).waitFor();
  assert.equal(await shadowed.count(), 0);
  await homeDedupeShots(page, "warning-only");
  assert.equal(await action.count(), 0, "an unmanaged Grok folder is reported but left untouched");

  fs.rmdirSync(foreign);
  writeSkill(env.PACKDECK_PI_SKILLS!, skill, "Verify what the release contains.");
  await rescan(page);
  await openHomeDuplicates(page);
  const leak = details.getByText(/Claude plugin slug is reachable/);
  await leak.waitFor();
  await homeDedupeShots(page, "grok-leak");
  await action.click();
  await idle(page);
  await leak.waitFor({ state: "hidden" });
  await shadowed.first().waitFor();
  await homeDedupeShots(page, "grok-fixed");
  assert.equal(await action.count(), 0);
  assert.ok(!engine.dedupe().grokFallbacks.some((item) => item.leaked));

  const grokConfig = path.join(env.PACKDECK_GROK_HOME!, "config.toml");
  const outsideDir = path.join(root, "outside-grok");
  fs.mkdirSync(outsideDir, { recursive: true });
  const outsideConfig = path.join(outsideDir, "config.toml");
  fs.writeFileSync(outsideConfig, '[cli]\ninstaller = "internal"\n');
  const probe = path.join(outsideDir, "probe-link");
  let canLink = true;
  try {
    fs.symlinkSync(outsideConfig, probe, "file");
    fs.unlinkSync(probe);
  } catch (error) {
    if (process.platform !== "win32" || (error as NodeJS.ErrnoException).code !== "EPERM") throw error;
    canLink = false;
  }
  if (canLink) {
    fs.writeFileSync(claude, JSON.stringify({ enabledPlugins: { "pd-work@packdeck": true } }));
    fs.rmSync(grokConfig);
    fs.symlinkSync(outsideConfig, grokConfig, "file");
    await rescan(page);
    await openHomeDuplicates(page);
    await details.getByText(/Packdeck leaves this plugin setting in place\./).waitFor();
    await homeDedupeShots(page, "blocked-leak");
    assert.equal(await action.count(), 0, "a blocked Grok config offers no Deduplicate button");
  }
});

journey("Home hides Deduplicate for a retained plugin-plus-skill hook until one copy becomes stale", { timeout: 90_000 + QUIT_ROOM_MS + 6 * SHOT_ROOM_MS }, async (t) => {
  const root = scratchRoot(t);
  const env = scratch(root);
  const engine = engineFromEnv(env);
  const source = path.join(root, "release");
  const script = '#!/usr/bin/env node\nprocess.exit(0);\n';
  const command = 'node "${CLAUDE_PLUGIN_ROOT}/check.mjs" --strict';
  fs.mkdirSync(path.join(source, ".claude-plugin"), { recursive: true });
  fs.mkdirSync(path.join(source, "hooks"));
  fs.mkdirSync(path.join(source, "skills", "ship"), { recursive: true });
  fs.writeFileSync(path.join(source, "check.mjs"), script);
  fs.writeFileSync(path.join(source, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "release", version: "1.0.0" }));
  const declared = { hooks: { PreToolUse: [{ hooks: [{ type: "command", command }] }] } };
  fs.writeFileSync(path.join(source, "hooks", "hooks.json"), JSON.stringify(declared));
  const skillText = (withHook: boolean) => `---\nname: ship\ndescription: Ships a release.\n${withHook ? `hooks: ${JSON.stringify(declared.hooks)}\n` : ""}---\nShip it.\n`;
  fs.writeFileSync(path.join(source, "skills", "ship", "SKILL.md"), skillText(true));
  const pack = engine.add(source);
  for (const part of engine.parts()) if (part.kind === "hook") engine.allowPart(part.id, part.hash);
  engine.createProfile("Work");
  engine.addToProfile("Work", pack.id);
  engine.on("Work");

  const { page } = await launch(root, env);
  const details = await openHomeDuplicates(page);
  const action = details.getByRole("button", { name: "Deduplicate", exact: true });
  const overlap = details.getByText(/Skill ship in published plugin pd-work (?:declares|still declares) hook/);
  await overlap.waitFor();
  await homeDedupeShots(page, "retained-plugin-skill");
  assert.equal(await action.count(), 0, "an unchanged plugin-plus-skill hook stays after rebuilding");

  fs.writeFileSync(path.join(env.PACKDECK_HOME!, "library", pack.id, "files", "skills", "ship", "SKILL.md"), skillText(false));
  await rescan(page);
  await openHomeDuplicates(page);
  await details.getByText(/Skill ship in published plugin pd-work still declares hook.*run packdeck dedupe --fix to regenerate/).waitFor();
  await homeDedupeShots(page, "stale-plugin-skill");
  await action.click();
  await idle(page);
  await overlap.waitFor({ state: "hidden" });
  await homeDedupeShots(page, "stale-plugin-skill-fixed");
  assert.equal(await action.count(), 0);
});


// A long hook command left only a few pixels for its explanation on Home. Shadowed items and Grok plugin names use the same layout.
journey("Home gives duplicate, shadowed and plugin explanations room below long names", { timeout: 90_000 + QUIT_ROOM_MS }, async (t) => {
  const root = scratchRoot(t);
  const env = scratch(root);
  const command = "node ~/.local/share/engineering/automation/release/hooks/checkProductionDeploymentPermissions.mjs";
  const hooks = { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command }] }] };
  const enabledPlugins = { "pd-production-release-review@packdeck": true };
  const folder = path.join(env.PACKDECK_GROK_HOME!, "hooks");
  fs.mkdirSync(folder);
  fs.writeFileSync(path.join(folder, "guard.json"), JSON.stringify({ hooks }));
  fs.writeFileSync(path.join(env.PACKDECK_CLAUDE_HOME!, "settings.json"), JSON.stringify({ hooks, enabledPlugins }));
  const skill = "production-release-readiness-checklist-for-database-migrations";
  writeSkill(env.PACKDECK_PI_SKILLS!, skill, "Review database changes before release.");
  writeSkill(env.PACKDECK_AGENTS_SKILLS!, skill, "Check that migrations can be rolled back.");
  engineFromEnv(env).createProfile("Work");

  const { page } = await launch(root, env);
  await click(page, "Show duplicates");
  const details = page.getByTestId("dedupe-details");
  await page.evaluate(() => document.fonts.ready);
  for (const width of [1180, 760]) {
    await page.setViewportSize({ width, height: 760 });
    await settled(page);
    const available = await details.evaluate(el => el.clientWidth);
    for (const reason of [/is active in both/, /shadows .* for skill/, /Claude plugin slug/]) {
      const explanation = await details.getByText(reason).boundingBox();
      assert.ok(explanation && explanation.width > available / 2, `${reason} gets most of the row at ${width}px, not a narrow column`);
    }
    const needs = page.getByRole("list", { name: "Needs you" });
    assert.ok(await needs.evaluate(el => el.scrollWidth <= el.clientWidth), `the full command fits at ${width}px`);
  }
});

// Offline harness SVG icons (Copilot, Kimi, OpenCode), live-detected Infinitary harnesses
// in Sidebar and Settings with plain-English switching and .agents sharing explanations, Grok dedupe mode setting,
// the Library's Hooks and Subagents with Deduplicate, a hook's panel (a yes for its exact file, taking it back, Try it),
// a subagent's panel, and Ctrl+K integration.
test("Hooks and Subagents in the Library: harness icons, deduplicate, a yes for one exact file, Try it, and a subagent's panel", { timeout: 180_000 + QUIT_ROOM_MS }, async (t) => {
  const root = scratchRoot(t);
  const env = scratch(root);
  const grokSystem = path.join(root, "grok-system");
  fs.mkdirSync(grokSystem, { recursive: true });
  env.PACKDECK_GROK_SYSTEM_DIR = grokSystem;
  env.TEST_SECRET_API_KEY = "secret-e2e-must-scrub";
  env.PACKDECK_JOB_RESULT = "internal-job-var-always-blocked";
  env.PATH = `${env.PATH}${path.delimiter}${path.dirname(process.execPath)}`;
  // Keep the Grok Build desktop app absent so Settings contrasts Detected vs Not detected.
  env.PACKDECK_CURSOR_HOME = path.join(root, "cursor-absent");
  env.PACKDECK_CURSOR_SKILLS = path.join(root, "cursor-absent", "skills");
  env.PACKDECK_CURSOR_SYSTEM_SKILLS = path.join(root, "cursor-absent", "skills-cursor");

  // Populate shared .agents skill + Grok shadow + Copilot/Kimi/OpenCode skills
  const writeSkill = (dir: string, name: string, desc: string) => {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: ${desc}\n---\n\n# ${name}\n`);
  };
  writeSkill(path.join(env.PACKDECK_AGENTS_SKILLS!, "shared-review"), "shared-review", "Shared cross-harness review checklist.");
  writeSkill(path.join(env.PACKDECK_GROK_SKILLS!, "shared-review"), "shared-review", "Shared cross-harness review checklist.");
  writeSkill(path.join(env.PACKDECK_COPILOT_SKILLS!, "copilot-helper"), "copilot-helper", "Copilot CLI helper.");
  writeSkill(path.join(env.PACKDECK_KIMI_SKILLS!, "kimi-docs"), "kimi-docs", "Kimi documentation skill.");
  writeSkill(path.join(env.PACKDECK_OPENCODE_SKILLS!, "opencode-refactor"), "opencode-refactor", "OpenCode refactoring skill.");

  // Populate installed hooks (Claude cross-platform Node command hook script, Antigravity native hook, Grok policy hook)
  const hookScript = path.join(env.PACKDECK_CLAUDE_HOME!, "hooks", "guard.mjs");
  fs.mkdirSync(path.dirname(hookScript), { recursive: true });
  fs.writeFileSync(
    hookScript,
    `import fs from "node:fs";
const payload = fs.readFileSync(0, "utf8");
process.stderr.write("guard stderr\\n");
fs.writeFileSync("hook-audit.txt", "audit entry\\n", "utf8");
if (payload.includes("rm -rf")) {
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: "Blocked destructive command" } }) + "\\n");
} else {
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow", permissionDecisionReason: "Allowed" } }) + "\\n");
}
`,
    "utf8",
  );
  const triggerMarker = path.join(root, "trigger-preview-ran.marker");
  const triggerScript = path.join(env.PACKDECK_CLAUDE_HOME!, "hooks", "format-on-save.mjs");
  fs.writeFileSync(
    triggerScript,
    `import fs from "node:fs";\nfs.writeFileSync(${JSON.stringify(triggerMarker)}, "ran\\n", "utf8");\nprocess.stdout.write(JSON.stringify({ continue: true }) + "\\n");\n`,
    "utf8",
  );
  const claudeSettingsPath = path.join(env.PACKDECK_CLAUDE_HOME!, "settings.json");
  const claudeSettings = JSON.parse(fs.readFileSync(claudeSettingsPath, "utf8"));
  claudeSettings.hooks = {
    PreToolUse: [
      { matcher: "Bash", hooks: [{ type: "command", command: `${JSON.stringify(process.execPath)} ${JSON.stringify(hookScript)}`, timeout: 15 }] },
      { matcher: "*", hooks: [{ type: "command", command: `${JSON.stringify(process.execPath)} ${JSON.stringify(triggerScript)}`, timeout: 10 }] },
      { matcher: "Bash", hooks: [{ type: "command", if: "Bash(rm *)", command: `${JSON.stringify(process.execPath)} ${JSON.stringify(triggerScript)}`, timeout: 10 }] },
    ],
    PostToolUse: [
      { matcher: "Edit|Write", hooks: [{ type: "command", command: `${JSON.stringify(process.execPath)} ${JSON.stringify(triggerScript)}`, timeout: 15 }] },
      { matcher: "mcp__memory__.*", hooks: [{ type: "command", command: `${JSON.stringify(process.execPath)} ${JSON.stringify(triggerScript)}`, timeout: 15 }] },
    ],
  };
  fs.writeFileSync(claudeSettingsPath, JSON.stringify(claudeSettings, null, 2));
  fs.writeFileSync(
    path.join(env.PACKDECK_GEMINI_HOME!, "hooks.json"),
    JSON.stringify({ hooks: { PreToolUse: [{ name: "agy-lint", enabled: true, matcher: "run_command", hooks: [{ type: "command", command: "echo ok" }] }] } }),
  );
  fs.writeFileSync(
    path.join(grokSystem, "requirements.toml"),
    `[[hooks.pre_tool_use]]\nname = "corp-policy"\nmatcher = "Bash"\ncommand = "echo policy"\n`,
  );

  // Populate installed agents (Claude + Grok)
  fs.mkdirSync(path.join(env.PACKDECK_CLAUDE_HOME!, "agents"), { recursive: true });
  fs.writeFileSync(
    path.join(env.PACKDECK_CLAUDE_HOME!, "agents", "code-reviewer.md"),
    "---\nname: code-reviewer\ndescription: Reviews pull requests.\nmodel: claude-sonnet-4-5\ntools:\n  - Read\n  - Grep\n---\n\nInspect every changed line for regressions.\n",
  );
  fs.mkdirSync(path.join(env.PACKDECK_GROK_HOME!, "agents"), { recursive: true });
  fs.writeFileSync(
    path.join(env.PACKDECK_GROK_HOME!, "agents", "security-auditor.md"),
    "---\nname: security-auditor\ndescription: Audits scripts.\nmodel: grok-code\ntools:\n  - Read\n---\n\nCheck hash-bound approvals.\n",
  );

  // Populate library pack with plugin manifest, hook needing approval, and agent
  const guardPack = path.join(root, "guard-pack");
  fs.mkdirSync(path.join(guardPack, ".claude-plugin"), { recursive: true });
  fs.writeFileSync(path.join(guardPack, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "guard-pack", version: "1.0.0" }));
  writeSkill(path.join(guardPack, "skills", "guard-guide"), "guard-guide", "Safety guide.");
  fs.mkdirSync(path.join(guardPack, "scripts"), { recursive: true });
  fs.writeFileSync(path.join(guardPack, "scripts", "check.mjs"), 'process.stdout.write(JSON.stringify({ decision: "approve" }) + "\\n");\n', "utf8");
  fs.mkdirSync(path.join(guardPack, "hooks"), { recursive: true });
  fs.writeFileSync(
    path.join(guardPack, "hooks", "hooks.json"),
    JSON.stringify({ hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: 'node "${CLAUDE_PLUGIN_ROOT}/scripts/check.mjs"' }] }] } }),
  );
  fs.mkdirSync(path.join(guardPack, "agents"), { recursive: true });
  fs.writeFileSync(
    path.join(guardPack, "agents", "pack-auditor.md"),
    "---\nname: pack-auditor\ndescription: Checks plugin manifests.\nmodel: claude-haiku-4-5\ntools:\n  - Read\n---\n\nCheck plugin manifests.\n",
  );

  const { page } = await launch(root, env);
  await addPack(page, guardPack);
  await rescan(page);

  // 1. Offline SVG icons + live-detected harnesses in Settings (plain-English switching explanations)
  await tab(page, "Settings");
  const agentsPanel = page.locator('[data-testid="settings-agents-panel"]');
  await agentsPanel.scrollIntoViewIfNeeded();
  for (const id of ["copilot", "kimi", "opencode"]) {
    const row = agentsPanel.locator(`[data-settings-agent="${id}"]`);
    assert.equal(await row.locator("svg").count(), 1, `Settings renders inline SVG for ${id}`);
    assert.match(await row.innerText(), /Detected/);
    assert.match(await row.innerText(), /Switches by moving folders/);
    assert.match(await row.innerText(), /\.agents shared/);
  }
  assert.match(await agentsPanel.locator('[data-settings-agent="cursor"]').innerText(), /Not detected/);
  await openAdvancedSettings(page);
  const grokDedupeSelect = page.getByLabel(`${agentName("grok")} deduplication mode`);
  await grokDedupeSelect.selectOption("disable-compat");
  await idle(page);
  await grokDedupeSelect.selectOption("smart-omission");
  await idle(page);

  // 2. Only the Grok Build desktop app loads both copies. Its terminal reads just the first.
  await tab(page, "Home");
  assert.doesNotMatch(await page.locator("#content").innerText(), /may load twice/);
  fs.mkdirSync(env.PACKDECK_CURSOR_HOME);
  await rescan(page);
  await tab(page, "Home");
  assert.match(await page.locator('[data-need="duplicates"]').innerText(), /^1 thing may load twice/);
  await page.locator('[data-focus-key="dedupe-details-toggle"]').click();
  assert.match(await page.locator('[data-testid="dedupe-details"]').innerText(), /shared-review/);
  assert.equal(await page.locator('[data-focus-key="dedupe-fix"]').count(), 0, "personal copies cannot be fixed by Deduplicate");
  await page.locator('#nav [data-focus-key="nav:skills"]').click();

  // 3. Hooks: a yes for a pack's hook and taking it back, then Try it on an installed one
  await page.locator('[data-focus-key="hub-tab:hooks"]').click();
  await page.locator("[data-hook-id]").first().waitFor();
  await page.locator('[data-focus-key^="hook-review:"]').first().click();
  // The person reads what it runs before the yes, in the panel itself.
  assert.match(await page.locator('[data-testid="runs-exactly"]').innerText(), /scripts\/check\.mjs/);
  await openPart(page, "files");
  const hashText = (await page.locator('[data-testid="hook-approval-hash"]').innerText()).trim();
  assert.match(hashText, /^[0-9a-f]{64}$/);
  await page.locator('[data-focus-key="hook-approve"]').click();
  await idle(page);
  const approvalsPath = path.join(root, "packdeck", "approvals.json");
  assert.match(fs.readFileSync(approvalsPath, "utf8"), new RegExp(hashText));
  await page.locator('[data-focus-key="hook-deny"]').click();
  await idle(page);
  assert.doesNotMatch(fs.readFileSync(approvalsPath, "utf8"), new RegExp(hashText));
  await closeInspector(page);

  // Snapshot after Approve/Deny (which registers Packdeck's marketplace) so we prove Check trigger itself writes nothing.
  const claudeSettingsBeforePreview = fs.readFileSync(claudeSettingsPath, "utf8");
  const approvalsBeforePreview = fs.readFileSync(approvalsPath, "utf8");

  // A row's heading is short, and its title holds the full name with the event and matcher these hooks differ by.
  const hookNamed = (...parts: string[]) =>
    page.locator("[data-hook-id]", { has: page.locator(`button${parts.map((part) => `[title*=${JSON.stringify(part)}]`).join("")}`) }).first();
  // Check trigger preview: PostToolUse Edit|Write against success Write, failure Write, Read, wildcard, regex, if condition, and Antigravity dialect
  await openItem(page, hookNamed("Edit|Write"));
  await openPart(page, "when");
  await page.locator('[data-testid="hook-check-trigger"]').waitFor();
  await page.locator("#hook-trigger-event").selectOption("PostToolUse");
  await page.locator("#hook-trigger-tool").fill("Write");
  assert.equal((await page.locator('[data-testid="hook-trigger-status"]').innerText()).trim(), "Match");
  assert.match(await page.locator('[data-testid="hook-trigger-disclaimer"]').innerText(), /does not prove/i);
  await page.locator("#hook-trigger-event").selectOption("PostToolUseFailure");
  assert.equal((await page.locator('[data-testid="hook-trigger-status"]').innerText()).trim(), "Does not match");
  assert.match(await page.locator('[data-testid="hook-trigger-event-check"]').innerText(), /PostToolUseFailure/);
  await page.locator("#hook-trigger-event").selectOption("PostToolUse");
  await page.locator("#hook-trigger-tool").fill("Read");
  assert.equal((await page.locator('[data-testid="hook-trigger-status"]').innerText()).trim(), "Does not match");
  assert.match(await page.locator('[data-testid="hook-trigger-matcher-check"]').innerText(), /Read/);
  await closeInspector(page);

  await openItem(page, hookNamed("PreToolUse:*:"));
  await openPart(page, "when");
  await page.locator("#hook-trigger-tool").fill("WebFetch");
  assert.equal((await page.locator('[data-testid="hook-trigger-status"]').innerText()).trim(), "Match");
  await closeInspector(page);

  await openItem(page, hookNamed("mcp__memory__.*"));
  await openPart(page, "when");
  await page.locator("#hook-trigger-tool").fill("mcp__memory__get");
  assert.equal((await page.locator('[data-testid="hook-trigger-status"]').innerText()).trim(), "Not evaluated");
  await page.locator("#hook-trigger-event").selectOption("PostToolUseFailure");
  assert.equal((await page.locator('[data-testid="hook-trigger-status"]').innerText()).trim(), "Does not match");
  await closeInspector(page);

  await openItem(page, hookNamed("PreToolUse:Bash:", "format-on-save.mjs"));
  await openPart(page, "when");
  await page.locator('[data-testid="hook-trigger-conditions-check"]').waitFor();
  await page.locator("#hook-trigger-tool").fill("Bash");
  assert.equal((await page.locator('[data-testid="hook-trigger-status"]').innerText()).trim(), "Not evaluated");
  assert.match(await page.locator('[data-testid="hook-trigger-conditions-check"]').innerText(), /Bash\(rm \*\)/);
  await page.locator("#hook-trigger-tool").fill("Read");
  assert.equal((await page.locator('[data-testid="hook-trigger-status"]').innerText()).trim(), "Does not match");
  await closeInspector(page);

  await openItem(page, hookNamed("PreToolUse:run_command:"));
  await openPart(page, "when");
  assert.equal((await page.locator('[data-testid="hook-trigger-status"]').innerText()).trim(), "Not evaluated");
  await closeInspector(page);

  assert.equal(fs.existsSync(triggerMarker), false, "Check trigger never executes the hook script");
  assert.equal(fs.readFileSync(claudeSettingsPath, "utf8"), claudeSettingsBeforePreview, "Check trigger never edits settings.json");
  assert.equal(fs.readFileSync(approvalsPath, "utf8"), approvalsBeforePreview, "Check trigger never edits approvals.json");

  await openItem(page, page.locator("[data-hook-id]", { hasText: "guard.mjs" }).first());
  await openPart(page, "try");
  await page.locator('[data-testid="hook-preview-hash"]').waitFor();
  const envText = await page.locator('[data-testid="hook-env-list"]').innerText();
  assert.match(envText, /TEST_SECRET_API_KEY/);
  assert.match(envText, /PACKDECK_JOB_RESULT/);
  assert.match(envText, /always blocked/);
  assert.equal(await page.locator('[aria-label="Opt in env PACKDECK_JOB_RESULT"]').count(), 0);
  await page.locator('[data-testid="hook-stdin-json"]').fill(JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "rm -rf /tmp/x" } }, null, 2));
  await page.waitForFunction(() => !document.querySelector<HTMLButtonElement>('[data-focus-key="hook-test-run"]')?.disabled);
  await page.locator('[data-focus-key="hook-test-run"]').click();
  await page.locator('[data-testid="hook-test-result"]').waitFor();
  assert.match(await page.locator('[data-testid="hook-verdict-badge"]').innerText(), /Deny/);
  assert.match(await page.locator('[data-testid="hook-stdout"]').innerText(), /Blocked destructive command/);
  assert.match(await page.locator('[data-testid="hook-stderr"]').innerText(), /guard stderr/);
  assert.match(await page.locator('[data-testid="hook-scratch-diff"]').innerText(), /hook-audit\.txt/);
  assert.doesNotMatch(fs.readFileSync(approvalsPath, "utf8"), new RegExp(hashText), "Test Run never writes approvals.json");
  await closeInspector(page);

  // 4. A subagent's panel, from its row and from Ctrl+K
  await page.locator('[data-focus-key="hub-tab:agents"]').click();
  await openItem(page, page.locator("[data-agent-id]", { hasText: "code-reviewer" }));
  for (const part of ["says", "setup"]) await openPart(page, part);
  await page.locator('[data-testid="agent-raw-prompt"]').waitFor();
  assert.match(await page.locator('[data-testid="agent-model"]').innerText(), /claude-sonnet-4-5/);
  assert.match(await page.locator('[data-testid="agent-tools"]').innerText(), /Read/);
  assert.match(await page.locator('[data-testid="agent-frontmatter"]').innerText(), /Reviews pull requests/);
  assert.match(await page.locator('[data-testid="agent-raw-prompt"]').innerText(), /Inspect every changed line/);
  await page.locator('[data-focus-key="close-inspector"]').click();

  await page.keyboard.press("Control+k");
  await page.getByLabel("Command palette search").fill("security-auditor");
  await page.locator('.command-palette [role="option"]', { hasText: "security-auditor" }).first().click();
  await panelOf(page).getByRole("heading", { level: 2, name: "security-auditor", exact: true }).waitFor();
  await openPart(page, "setup");
  assert.match(await page.locator('[data-testid="agent-model"]').innerText(), /grok-code/);
  await page.locator('[data-focus-key="close-inspector"]').click();
});

journey("Commands exposes native file controls, not retired Codex prompts", { timeout: 100_000 + 4 * SHOT_ROOM_MS + QUIT_ROOM_MS }, async (t) => {
  const root = scratchRoot(t);
  const env = scratch(root);
  const put = (home: string, relative: string, bytes: string) => {
    const file = path.join(home, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, bytes);
    return file;
  };
  const review = put(env.PACKDECK_CLAUDE_HOME!, "commands/review-patch.md", "---\ndescription: Review a staged patch\n---\nReport regressions and missing tests.\n");
  const retired = "---\ndescription: Summarize a branch\n---\nList the changes since main.\n";
  const prompt = put(env.PACKDECK_CODEX_HOME!, "prompts/branch-summary.md", retired);
  put(env.PACKDECK_CODEX_SKILLS!, "commit-notes/SKILL.md", "---\nname: commit-notes\ndescription: Draft notes from the staged diff\n---\nSummarize the behavior and checks.\n");
  put(env.PACKDECK_GROK_SKILLS!, "check-tests/SKILL.md", "---\nname: check-tests\ndescription: Review test coverage.\n---\nIdentify untested changes in the staged diff.\n");
  const pack = path.join(root, "review-tools");
  put(pack, ".claude-plugin/plugin.json", '{"name":"review-tools"}');
  put(pack, "commands/check-tests.md", "---\ndescription: Find missing tests\n---\nCheck the changed behavior against its fixtures.\n");
  const engine = engineFromEnv(env);
  engine.add(pack);
  saveProfiles(env.PACKDECK_HOME!, [{ name: "Legacy", on: false, members: [{
    kind: "command", packId: "installed:codex", memberId: "codex:command:branch-summary.md", memberName: "branch-summary", relativePath: "prompts/branch-summary.md",
  }] }]);

  const app = await launch(root, env);
  const { page } = app;
  await page.locator('[data-focus-key="nav:skills"]').click();
  await page.locator('[data-focus-key="hub-tab:commands"]').click();
  const library = page.locator('[data-command-id="library:review-tools:.:commands/check-tests.md"]');
  const toggle = page.getByRole("switch", { name: "Toggle command /review-patch" });
  await toggle.waitFor();
  await library.waitFor();
  await shot(page, "native-commands");
  await openFilters(page);
  const agent = page.getByLabel("Filter by agent", { exact: true });
  // Plugin parts: only the library command has the profile's native targets. The standalone file belongs to Claude Code.
  assert.deepEqual(await agent.locator("option").evaluateAll((options) => options.map((option) => (option as HTMLOptionElement).value)), ["all", "claude", "grok"]);
  await agent.selectOption("grok");
  await toggle.waitFor({ state: "detached" });
  assert.ok(await library.isVisible());
  await agent.selectOption("all");
  await click(page, "Close filters");
  assert.equal(await page.locator('[data-command-id="codex:command:branch-summary.md"]').count(), 0);
  await toggle.click();
  await idle(page);
  assert.equal(fs.existsSync(review), false);
  await toggle.click();
  await idle(page);
  assert.equal(fs.existsSync(review), true);

  await openItem(page, library);
  const agents = await openPart(page, "agents");
  await shot(page, "native-command-panel");
  assert.match(await agents.innerText(), /Native targets: Claude Code, Grok Build terminal/);
  assert.doesNotMatch(await agents.innerText(), /Codex|Antigravity/);
  await closeInspector(page);

  await page.locator('[data-focus-key="open-palette"]').click();
  const search = page.getByLabel("Command palette search");
  const options = page.locator('.command-palette [role="option"]');
  // The second agent name pushed a repeated collision warning past the edge of the palette.
  await search.fill("check-tests");
  const warning = options.filter({ hasText: "/check-tests" }).getByText(/Same name as a skill/i);
  assert.equal((await warning.innerText()).match(/Same name as a skill/gi)?.length, 1);
  assert.ok(await warning.evaluate((node) => node.scrollWidth <= node.clientWidth));
  await search.fill("review-patch");
  await options.filter({ hasText: "/review-patch" }).waitFor();
  await search.fill("branch-summary");
  await options.filter({ hasText: "/review-patch" }).waitFor({ state: "detached" });
  assert.equal(await options.filter({ hasText: "/branch-summary" }).count(), 0);
  await search.fill("commit-notes");
  await options.filter({ hasText: "commit-notes" }).waitFor();
  await page.keyboard.press("Escape");

  await page.locator('[data-focus-key="nav:profiles"]').click();
  await page.locator('[data-focus-key="profile:Legacy"]').click();
  const saved = page.locator('ul[aria-label="In Legacy"] > li').filter({ hasText: "/branch-summary" });
  await saved.waitFor();
  await shot(page, "retired-command-member");
  assert.match(await saved.innerText(), /Unavailable/);
  assert.equal(await saved.getByRole("button", { name: "/branch-summary", exact: true }).count(), 0);
  await chooseMenu(page, "More for /branch-summary", "Remove from Legacy");
  await saved.waitFor({ state: "detached" });
  assert.equal(fs.readFileSync(prompt, "utf8"), retired);
  await quit(t, app);
});

test("Test in terminal starts from a skill's row, its panel and a subagent's panel", { timeout: 240_000 + QUIT_ROOM_MS }, async (t) => {
  const root = scratchRoot(t);
  const env = scratch(root);
  const bin = programFolder(root);
  const workspace = path.join(root, "test-workspace");
  fs.mkdirSync(workspace, { recursive: true });
  const launchLog = path.join(root, "terminal-launch.json");

  if (!windows) {
    for (const extra of ["grok", "pi"]) {
      fs.writeFileSync(path.join(bin, extra), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    }
    Object.assign(env, standInTerminal(bin, launchLog));
    // Isolate login-shell PATH to stand-in bin and clear host system bin dirs so absent CLIs stay deterministically absent.
    const isolatedShell = path.join(root, "isolated-terminal-shell");
    fs.writeFileSync(isolatedShell, `#!/bin/sh\nPATH='${bin}' exec /bin/sh -c "$2"\n`, { mode: 0o755 });
    env.SHELL = isolatedShell;
    env.PACKDECK_CLI_SYSTEM_DIRS = "";
  }

  fs.mkdirSync(path.join(env.PACKDECK_CLAUDE_HOME!, "agents"), { recursive: true });
  fs.writeFileSync(
    path.join(env.PACKDECK_CLAUDE_HOME!, "agents", "code-reviewer.md"),
    "---\nname: code-reviewer\ndescription: Reviews diffs cleanly.\nmodel: claude-sonnet-4-5\ntools:\n  - Read\n---\n\nReview changed lines carefully.\n",
  );

  const { page } = await launch(root, env);
  await rescan(page);
  await page.locator('#nav [data-focus-key="nav:skills"]').click();
  await idle(page);

  // 1. "Test in terminal" on a skill's row opens the dialog with all 8 harness CLIs
  const skillCardBtn = page.locator('[data-focus-key^="skill-terminal:"][aria-label="Test ub-mode in terminal"]').first();
  await skillCardBtn.waitFor();
  await skillCardBtn.click();
  await page.locator('[data-testid="terminal-launch-dialog"]').waitFor();
  await page.locator('[data-testid="terminal-command-input"]').waitFor();

  for (const id of ["grok", "claude", "codex", "antigravity", "pi", "copilot", "kimi", "opencode"]) {
    await page.locator(`[data-testid="terminal-harness:${id}"]`).waitFor();
  }
  assert.equal(await page.locator('[data-testid="terminal-harness:claude"]').getAttribute("data-detected"), "true");
  assert.equal(await page.locator('[data-testid="terminal-harness:antigravity"]').getAttribute("data-detected"), "true");

  if (!windows) {
    // 2. Absent CLI (copilot) disables Launch and offers one-click Copy command fallback
    assert.equal(await page.locator('[data-testid="terminal-harness:copilot"]').getAttribute("data-detected"), "false");
    await page.locator('[data-testid="terminal-harness:copilot"]').click();
    await page.locator('[data-testid="terminal-cli-absent-alert"]').waitFor();
    assert.equal(await page.locator('[data-testid="terminal-launch-submit"]').isDisabled(), true);
    const copilotCmd = await page.locator('[data-testid="terminal-command-input"]').inputValue();
    assert.match(copilotCmd, /^copilot -i /);
    await page.locator('[data-testid="terminal-copy-command"]').click();
    await page.locator('[data-testid="terminal-copy-command"]', { hasText: /Copied command/ }).waitFor();

    // 3. Switch to detected agy, set workspace dir, edit prompt, verify sync + direct edit + Reset, then launch
    await page.locator('[data-testid="terminal-harness:antigravity"]').click();
    await page.locator('[data-testid="terminal-cli-status"]').waitFor();
    await page.locator('[data-testid="terminal-cwd-input"]').fill(path.join(workspace, "does-not-exist"));
    await page.locator('[data-testid="terminal-cwd-error"]').waitFor();
    assert.equal(await page.locator('[data-testid="terminal-launch-submit"]').isDisabled(), true);

    await page.locator('[data-testid="terminal-cwd-input"]').fill(workspace);
    await page.locator('[data-testid="terminal-prompt-input"]').fill("Check ub-mode skill trigger");
    await page.waitForFunction(() => {
      const el = document.querySelector<HTMLTextAreaElement>('[data-testid="terminal-command-input"]');
      const btn = document.querySelector<HTMLButtonElement>('[data-testid="terminal-launch-submit"]');
      return Boolean(el?.value.includes("Check ub-mode skill trigger") && btn && !btn.disabled);
    });

    await page.locator('[data-testid="terminal-command-input"]').fill("agy -i 'Manual override'");
    await page.locator('[data-testid="terminal-reset-command"]').waitFor();
    await page.locator('[data-testid="terminal-reset-command"]').click();
    await page.waitForFunction(() => {
      const el = document.querySelector<HTMLTextAreaElement>('[data-testid="terminal-command-input"]');
      const btn = document.querySelector<HTMLButtonElement>('[data-testid="terminal-launch-submit"]');
      return Boolean(el?.value.includes("Check ub-mode skill trigger") && btn && !btn.disabled);
    });

    if (process.platform === "darwin") {
      // On macOS Packdeck opens iTerm2 or Terminal.app via osascript (ignoring PACKDECK_TERMINAL), so stop before Launch.
      await page.locator('[data-testid="terminal-launch-dialog"] button', { hasText: /^Cancel$/ }).click();
      await page.locator('[data-testid="terminal-launch-dialog"]').waitFor({ state: "detached" });
    } else {
      await page.locator('[data-testid="terminal-launch-submit"]').click();
      await page.locator('[data-testid="terminal-launch-dialog"]').waitFor({ state: "detached" });

      let recorded: { argv: string[]; cwd: string } | null = null;
      for (let i = 0; i < 40; i += 1) {
        if (fs.existsSync(launchLog)) {
          recorded = JSON.parse(fs.readFileSync(launchLog, "utf8"));
          break;
        }
        await delay(50);
      }
      assert.ok(recorded, "stand-in native terminal should have been launched");
      assert.equal(recorded.cwd, workspace);
      assert.ok(recorded.argv.some((a) => a.includes("agy -i 'Check ub-mode skill trigger'")));
    }
  } else {
    await page.locator('[data-testid="terminal-launch-dialog"] button', { hasText: /^Cancel$/ }).click();
    await page.locator('[data-testid="terminal-launch-dialog"]').waitFor({ state: "detached" });
  }

  // 4. A skill's panel offers it too, and stays open when Escape closes the dialog
  await page.locator('[data-focus-key^="skill-inspect:"][title="ub-mode"]').first().click();
  await page.locator('[data-testid="inspector-test-terminal"]').waitFor();
  await page.locator('[data-testid="inspector-test-terminal"]').click();
  await page.locator('[data-testid="terminal-launch-dialog"]').waitFor();
  await page.keyboard.press("Escape");
  await page.locator('[data-testid="terminal-launch-dialog"]').waitFor({ state: "detached" });
  assert.equal(await panelOf(page).isVisible(), true);
  await page.locator('[data-focus-key="close-inspector"]').click();

  // 5. So do a subagent's row and panel
  await page.locator('[data-focus-key="hub-tab:agents"]').click();
  await page.locator('[data-focus-key^="agent-terminal:"]').first().waitFor();
  await page.locator('[data-focus-key^="agent-inspect:"][title="code-reviewer"]').first().click();
  await page.locator('[data-testid="inspector-test-terminal"]').waitFor();
  await page.locator('[data-testid="inspector-test-terminal"]').click();
  await page.locator('[data-testid="terminal-prompt-input"]').waitFor();
  assert.match(await page.locator('[data-testid="terminal-prompt-input"]').inputValue(), /code-reviewer/);
  await page.locator('[data-testid="terminal-launch-dialog"] button', { hasText: /^Cancel$/ }).click();
  await page.locator('[data-testid="terminal-launch-dialog"]').waitFor({ state: "detached" });
  await page.locator('[data-focus-key="close-inspector"]').click();
});

// Intent: from a saved profile, a person opens Claude Code in their own terminal with that profile only, while every
// other window keeps what is switched on now. The window says which profile it opened, names what loads from outside it,
// and says why Grok Build is left out. Codex says what it needs first instead of opening without the profile.
test("Open in terminal on a profile's page starts an agent with that profile and changes no agent settings", { skip: process.platform !== "linux" && "the launch is read from a Linux stand-in terminal", timeout: 180_000 + QUIT_ROOM_MS }, async (t) => {
  const root = scratchRoot(t);
  const env = scratch(root);
  const bin = programFolder(root);
  const workspace = path.join(root, "work");
  fs.mkdirSync(workspace);
  const launchLog = path.join(root, "terminal-launch.json");
  Object.assign(env, standInTerminal(bin, launchLog));
  const skill = path.join(root, "notes-pack", "skills", "release-notes");
  fs.mkdirSync(skill, { recursive: true });
  fs.writeFileSync(path.join(skill, "SKILL.md"), "---\nname: release-notes\ndescription: Writes release notes.\n---\n\nWrite them.\n");
  const engine = engineFromEnv(env);
  const pack = engine.add(path.join(root, "notes-pack"), []);
  engine.createProfile("Writing");
  engine.addToProfile("Writing", pack.id);
  const settings = [path.join(root, "claude", "settings.json"), path.join(root, "codex", "config.toml")];
  const before = settings.map((file) => fs.readFileSync(file, "utf8"));

  const app = await launch(root, env);
  const { page } = app;
  const dialog = page.locator('[data-testid="terminal-launch-dialog"]');
  const submit = dialog.locator('[data-testid="terminal-launch-submit"]');
  await openProfile(page, "Writing");
  await chooseMenu(page, "More for this profile", "Open in terminal");
  await dialog.locator('[data-testid="terminal-command-input"]').waitFor();
  assert.deepEqual(await dialog.locator('[data-testid^="terminal-harness:"]').evaluateAll((items) => items.map((item) => item.getAttribute("data-testid"))), ["terminal-harness:claude", "terminal-harness:codex"]);
  assert.match(await dialog.locator('[data-testid="terminal-profile-left-out"]').innerText(), /Grok Build is left out/);
  await dialog.locator('[data-testid="terminal-cwd-input"]').fill(workspace);
  await page.waitForFunction(() => document.querySelector<HTMLTextAreaElement>('[data-testid="terminal-command-input"]')?.value.includes("claude --settings ")
    && !document.querySelector<HTMLButtonElement>('[data-testid="terminal-launch-submit"]')?.disabled);
  assert.match(await dialog.locator('[data-testid="terminal-outside-profile"]').innerText(), /built-in skills/);
  await submit.click();
  assert.match(await dialog.locator('[data-testid="terminal-opened"]').innerText(), /^Opened Writing in Claude Code/);
  for (let i = 0; i < 100 && !fs.existsSync(launchLog); i += 1) await delay(50);
  const recorded = JSON.parse(fs.readFileSync(launchLog, "utf8")) as { argv: string[]; cwd: string };
  assert.equal(recorded.cwd, workspace);
  assert.ok(recorded.argv.some((word) => word.includes("claude --settings ") && word.includes('"pd-writing@packdeck":true')), recorded.argv.join("\n"));
  await dialog.locator('[data-testid="terminal-opened-done"]').click();
  await dialog.waitFor({ state: "detached" });

  // Codex holds no copy of the profile's plugin until the profile has been on once.
  await chooseMenu(page, "More for this profile", "Open in terminal");
  await dialog.locator('[data-testid="terminal-harness:codex"]').click();
  assert.match(await dialog.locator('[data-testid="terminal-profile-blocked"]').innerText(), /Turn Writing on once/);
  assert.equal(await submit.isDisabled(), true);
  assert.equal(await dialog.locator('[data-testid="terminal-copy-command"]').isDisabled(), true);
  assert.equal(fs.existsSync(path.join(root, "codex", "pd-writing.config.toml")), false);
  assert.deepEqual(settings.map((file) => fs.readFileSync(file, "utf8")), before);
  await quit(t, app);
});

// Intent: Test in terminal finds fallback agents under a short login PATH on macOS and Linux.
// Only Linux launches here: the macOS fallback launch test covers the shell line without opening a terminal window.
test("Test in terminal detects ~/.local/bin and Homebrew fallback agents under a short login-shell PATH", { skip: windows && "POSIX fallback folders", timeout: 180_000 + QUIT_ROOM_MS }, async (t) => {
  const root = scratchRoot(t, "packdeck-short-path-term-");
  const env = scratch(root);
  const bin = programFolder(root); // <root>/.local/bin
  const brewBin = path.join(root, "homebrew-bin");
  const shortBin = path.join(root, "short-path");
  const termBin = path.join(root, "term-bin");
  const workspace = path.join(root, "test-workspace");
  const launchLog = path.join(root, "short-path-launch.json");
  const agentRanLog = path.join(root, "agy-ran.txt");
  for (const dir of [brewBin, shortBin, termBin, workspace]) fs.mkdirSync(dir, { recursive: true });

  // Place a recording agy in ~/.local/bin (overwriting the default stand-in) and grok only in brewBin.
  fs.writeFileSync(
    path.join(bin, "agy"),
    `#!/bin/sh\nprintf '%s|%s\\n' "$PWD" "$*" > ${JSON.stringify(agentRanLog)}\nexit 0\n`,
    { mode: 0o755 },
  );
  fs.writeFileSync(path.join(brewBin, "grok"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });

  env.PACKDECK_TERMINAL = standInTerminalWithShell(termBin, launchLog);
  env.PACKDECK_CLI_SYSTEM_DIRS = brewBin;
  // Login shell returns a minimal PATH that omits ~/.local/bin, brewBin, and host /usr/bin CLIs.
  const shortShell = path.join(root, "short-login-shell");
  fs.writeFileSync(shortShell, `#!/bin/sh\nPATH='${shortBin}' exec /bin/sh -c "$2"\n`, { mode: 0o755 });
  env.SHELL = shortShell;

  const { page } = await launch(root, env);
  await rescan(page);
  await page.locator('#nav [data-focus-key="nav:skills"]').click();
  await idle(page);

  const skillBtn = page.locator('[data-focus-key^="skill-terminal:"][aria-label="Test ub-mode in terminal"]').first();
  await skillBtn.waitFor();
  await skillBtn.click();
  await page.locator('[data-testid="terminal-launch-dialog"]').waitFor();
  await page.locator('[data-testid="terminal-command-input"]').waitFor();

  assert.equal(await page.locator('[data-testid="terminal-harness:antigravity"]').getAttribute("data-detected"), "true");
  assert.equal(await page.locator('[data-testid="terminal-harness:grok"]').getAttribute("data-detected"), "true");
  assert.equal(await page.locator('[data-testid="terminal-harness:copilot"]').getAttribute("data-detected"), "false");

  await page.locator('[data-testid="terminal-harness:grok"]').click();
  await page.locator('[data-testid="terminal-cli-status"]', { hasText: path.join(brewBin, "grok") }).waitFor();

  await page.locator('[data-testid="terminal-harness:antigravity"]').click();
  await page.locator('[data-testid="terminal-cli-status"]', { hasText: path.join(bin, "agy") }).waitFor();
  await page.locator('[data-testid="terminal-cwd-input"]').fill(workspace);
  await page.locator('[data-testid="terminal-prompt-input"]').fill("Short path desktop launch");
  await page.waitForFunction(() => {
    const el = document.querySelector<HTMLTextAreaElement>('[data-testid="terminal-command-input"]');
    const btn = document.querySelector<HTMLButtonElement>('[data-testid="terminal-launch-submit"]');
    return Boolean(el?.value.includes("Short path desktop launch") && btn && !btn.disabled);
  });

  if (process.platform === "darwin") {
    await page.locator('[data-testid="terminal-launch-dialog"] button', { hasText: /^Cancel$/ }).click();
    await page.locator('[data-testid="terminal-launch-dialog"]').waitFor({ state: "detached" });
  } else {
    await page.locator('[data-testid="terminal-launch-submit"]').click();
    await page.locator('[data-testid="terminal-launch-dialog"]').waitFor({ state: "detached" });
    await assertTerminalWrapper(launchLog);
    assert.equal(fs.readFileSync(agentRanLog, "utf8").trim(), `${workspace}|-i Short path desktop launch`);
  }
});

// Intent: PACK-391 part 9 (bundled-desktop-cli) — Settings installs/removes a reversible per-user packdeck shim,
// refuses foreign or hand-edited files, and runs packdeck-build and packdeck-change without Node.js or a repo clone.
journey("Settings packdeck command installs a working headless shim, runs built-in skills without Node, and protects unowned files", { timeout: 120_000 + 2 * QUIT_ROOM_MS }, async (t) => {
  const root = scratchRoot(t, "packdeck-desktop-cli-shim-");
  const winPathFile = path.join(root, "win-user-path.txt");
  const initialWinPath = "C:\\Windows\\System32;";
  if (windows) fs.writeFileSync(winPathFile, initialWinPath, "utf8");
  const env = { ...scratch(root), ...(windows ? { PACKDECK_WIN_PATH_FILE: winPathFile } : {}) };
  const app = await launch(root, env);
  const { page } = app;

  const shimDir = windows
    ? path.join(env.LOCALAPPDATA || path.join(root, "AppData", "Local"), "Packdeck", "bin")
    : path.join(root, ".local", "bin");
  const shimPath = path.join(shimDir, windows ? "packdeck.cmd" : "packdeck");

  await click(page, "Settings");
  await openAdvancedSettings(page);
  const section = page.locator('[data-testid="settings-cli-shim"]');
  await section.waitFor();
  assert.equal(await section.locator('[data-testid="cli-shim-badge"]').textContent(), "Not installed");

  // One-click Agent tools pack install in calm Settings -> Command line (no framed cards or pills).
  const toolsRow = section.locator('[data-testid="settings-agent-tools"]');
  await toolsRow.waitFor();
  await toolsRow.getByRole("button", { name: "Install" }).click();
  await toolsRow.locator('[data-testid="agent-tools-status"]', { hasText: "Installed" }).waitFor();
  await toolsRow.getByRole("button", { name: "Show in Library" }).waitFor();

  await section.getByRole("button", { name: "Install command" }).click();
  await section.locator('[data-testid="cli-shim-badge"]', { hasText: "Installed" }).waitFor();
  await section.getByRole("button", { name: "Remove command" }).waitFor();
  assert.equal(fs.existsSync(shimPath), true);
  const ownedBytes = fs.readFileSync(shimPath);
  if (windows) {
    assert.equal(fs.readFileSync(winPathFile, "utf8"), `${initialWinPath}${shimDir};`);
    const packaged = process.env.PACKDECK_DESKTOP_EXE;
    if (packaged) {
      // PACK-434: a ZIP launch must target the extracted binary, not the build's unpacked output or installer.
      const command = ownedBytes.toString("utf8").split("\r\n").find(line => line.endsWith(" --cli %*"));
      assert.equal(command?.toLowerCase(), `"${path.resolve(packaged).replaceAll("%", "%%")}" --cli %*`.toLowerCase());
    }
  } else {
    assert.equal(fs.statSync(shimPath).mode & 0o111, 0o111);
  }
  if (shots) {
    await page.waitForTimeout(200);
    await page.screenshot({ path: path.join(shots, "after-settings-installed.png") });
  }

  // Run the installed shim while the GUI window is open, outside any repo clone, with Node absent from PATH.
  const workDir = path.join(root, "outside-repo");
  fs.mkdirSync(workDir, { recursive: true });
  const emptyBin = path.join(root, "no-node-bin");
  fs.mkdirSync(emptyBin, { recursive: true });
  if (!windows) fs.symlinkSync("/bin/sh", path.join(emptyBin, "sh"));
  const cliEnv: NodeJS.ProcessEnv = {
    ...env,
    PATH: windows ? `${shimDir};${process.env.SystemRoot ?? "C:\\Windows"}\\System32` : `${shimDir}:${emptyBin}`,
    ELECTRON_RUN_AS_NODE: "1",
  };
  delete cliEnv.DISPLAY;
  // Run asynchronously so sibling journeys in Independent desktop windows keep their event loop.
  const runShim = (cliArgs: string[], extraEnv: NodeJS.ProcessEnv = {}) => new Promise<{ status: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string }>((resolve, reject) => {
    const command = windows ? (process.env.ComSpec || "cmd.exe") : shimPath;
    const args = windows ? ["/d", "/s", "/c", shimPath, ...cliArgs] : cliArgs;
    const child = spawn(command, args, { cwd: workDir, env: { ...cliEnv, ...extraEnv }, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => { stdout += chunk; });
    child.stderr.on("data", (chunk: string) => { stderr += chunk; });
    const timer = setTimeout(() => {
      timedOut = true;
      if (windows && child.pid) spawn("taskkill", ["/F", "/T", "/PID", String(child.pid)], { stdio: "ignore" }).once("error", () => { child.kill(); });
      else child.kill("SIGTERM");
      killTimer = setTimeout(() => { child.kill("SIGKILL"); }, 5_000);
      killTimer.unref();
    }, 30_000);
    const clearTimers = () => {
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
    };
    child.once("error", (error) => {
      clearTimers();
      reject(error);
    });
    child.once("close", (status, sig) => {
      clearTimers();
      if (timedOut) {
        reject(new Error(`packdeck shim timed out after 30 s: ${cliArgs.join(" ")}\n${stderr}`));
        return;
      }
      resolve({ status, signal: sig, stdout, stderr });
    });
  });

  // Discovery flags and refused commands must respect semantic exit codes without creating PACKDECK_HOME.
  const absentHome = path.join(root, "absent-packdeck-home");
  const verRes = await runShim(["--version"], { PACKDECK_HOME: absentHome });
  assert.equal(verRes.status, 0, verRes.stderr);
  assert.match(verRes.stdout, /^packdeck \d+\.\d+\.\d+/);
  const schemaRes = await runShim(["schema", "--json"], { PACKDECK_HOME: absentHome });
  assert.equal(schemaRes.status, 0, schemaRes.stderr);
  assert.deepEqual((JSON.parse(schemaRes.stdout) as { exitCodes: Array<{ code: number }> }).exitCodes.map((e) => e.code), [0, 1, 2, 3, 4, 5, 64]);
  const refused = await runShim(["account", "connect", "antigravity", "--json"], { PACKDECK_HOME: absentHome });
  assert.equal(refused.signal, null);
  assert.equal(refused.status, 4);
  assert.equal(refused.stdout, "");
  let refusedJson: { ok?: boolean; error?: { code?: string; message?: string } };
  try {
    refusedJson = JSON.parse(refused.stderr);
  } catch (error) {
    assert.fail(`expected JSON error on stderr, got: ${JSON.stringify(refused.stderr)} (${error})`);
  }
  assert.equal(refusedJson.ok, false);
  assert.equal(refusedJson.error?.code, "REFUSED");
  assert.match(refusedJson.error?.message ?? "", /Antigravity/);
  assert.equal(fs.existsSync(absentHome), false);

  // packdeck-build flow through only the installed shim.
  const stagedBuild = await runShim(["stage", "build", "--text", "Format release notes", "--for", "claude", "--kind", "skill", "--json"]);
  assert.equal(stagedBuild.status, 0, stagedBuild.stderr);
  const draftId = (JSON.parse(stagedBuild.stdout) as { id: string }).id;
  assert.ok(draftId);

  const buildReq = await runShim(["request", draftId]);
  assert.equal(buildReq.status, 0, buildReq.stderr);
  assert.ok(buildReq.stdout.includes("Format release notes"));

  const skillDir = path.join(workDir, "packdeck-draft", "release-notes");
  fs.mkdirSync(skillDir, { recursive: true });
  fs.writeFileSync(path.join(skillDir, "SKILL.md"), "---\nname: release-notes\ndescription: Format release notes concisely.\n---\n\nSummarize grouped changes clearly.\n");

  const validated = await runShim(["validate", draftId, "--folder", path.join(workDir, "packdeck-draft"), "--json"]);
  assert.equal(validated.status, 0, validated.stderr);
  JSON.parse(validated.stdout);

  const checked = await runShim(["check", draftId, "--json"]);
  assert.equal(checked.status, 0, checked.stderr);
  JSON.parse(checked.stdout);

  const inspected = await runShim(["inspect", draftId, "--json"]);
  assert.equal(inspected.status, 0, inspected.stderr);
  assert.equal((JSON.parse(inspected.stdout) as { id: string }).id, draftId);

  // CLI parity through the headless desktop shim: drafts list/read, tags, and organize audit.
  const draftsList = await runShim(["drafts", "list", "--kind", "build", "--json"]);
  assert.equal(draftsList.status, 0, draftsList.stderr);
  assert.ok((JSON.parse(draftsList.stdout) as Array<{ id: string }>).some((d) => d.id === draftId));

  const tagsSet = await runShim(["tags", "set", "builtin:packdeck-tools:packdeck-build", "agent-tools", "--json"]);
  assert.equal(tagsSet.status, 0, tagsSet.stderr);
  assert.deepEqual((JSON.parse(tagsSet.stdout) as { tags: string[] }).tags, ["agent-tools"]);

  const organizeAudit = await runShim(["organize", "audit", "--json"]);
  assert.equal(organizeAudit.status, 0, organizeAudit.stderr);
  assert.ok((JSON.parse(organizeAudit.stdout) as { skills: number }).skills >= 2);

  // packdeck-change flow through only the installed shim.
  const pluginsList = await runShim(["plugins", "list", "--json"]);
  assert.equal(pluginsList.status, 0, pluginsList.stderr);
  assert.ok(Array.isArray(JSON.parse(pluginsList.stdout)));

  const skillList = await runShim(["list", "--json"]);
  assert.equal(skillList.status, 0, skillList.stderr);
  assert.ok(Array.isArray(JSON.parse(skillList.stdout)));

  const changeFile = path.join(workDir, "packdeck-change.json");
  fs.writeFileSync(changeFile, JSON.stringify({
    title: "Create Demo profile",
    operations: [{ op: "add", id: "profile:Demo" }],
  }));
  const changeCheck = await runShim(["plugins", "check", changeFile, "--json"]);
  assert.equal(changeCheck.status, 0, changeCheck.stderr);
  assert.equal((JSON.parse(changeCheck.stdout) as { ok: boolean }).ok, true);

  const changeStage = await runShim(["plugins", "stage", changeFile, "--json"]);
  assert.equal(changeStage.status, 0, changeStage.stderr);
  assert.equal((JSON.parse(changeStage.stdout) as { changed: boolean }).changed, false);

  // Standalone .js hook preview through the shim must resolve node, not the Electron/Packdeck binary.
  const copilotHome = path.join(root, "copilot-hook-home");
  const hookScript = path.join(copilotHome, "hooks", "check.js");
  fs.mkdirSync(path.dirname(hookScript), { recursive: true });
  fs.writeFileSync(hookScript, "console.log(JSON.stringify({ permissionDecision: 'allow' }));\n", { mode: 0o644 });
  const hookList = await runShim(["hooks", "list", "--harness", "copilot", "--json"], { PACKDECK_COPILOT_HOME: copilotHome });
  assert.equal(hookList.status, 0, hookList.stderr);
  const hooks = JSON.parse(hookList.stdout) as Array<{ id: string }>;
  assert.equal(hooks.length, 1);
  const hookPreview = await runShim(["hooks", "test", hooks[0].id, "--json"], { PACKDECK_COPILOT_HOME: copilotHome });
  assert.equal(hookPreview.status, 0, hookPreview.stderr);
  const preview = JSON.parse(hookPreview.stdout) as { runnable: boolean; argv: string[] };
  assert.equal(preview.runnable, true);
  assert.equal(preview.argv[0], "node");

  // Hand-edited shim must be left untouched and flagged as Blocked in Settings.
  const edited = Buffer.concat([ownedBytes, Buffer.from(windows ? "rem user edit\r\n" : "# user edit\n")]);
  fs.writeFileSync(shimPath, edited);
  await tab(page, "Home");
  await idle(page);
  await click(page, "Settings");
  await openAdvancedSettings(page);
  await section.locator('[data-testid="cli-shim-badge"]', { hasText: "Blocked" }).waitFor();
  assert.ok((await section.locator('[data-testid="cli-shim-message"]').textContent())?.includes(shimPath));
  assert.equal(await section.getByRole("button", { name: "Remove command" }).count(), 0);
  assert.deepEqual(fs.readFileSync(shimPath), edited);

  // Restore exact owned bytes and remove cleanly through Settings.
  fs.writeFileSync(shimPath, ownedBytes);
  await tab(page, "Home");
  await idle(page);
  await click(page, "Settings");
  await openAdvancedSettings(page);
  await section.locator('[data-testid="cli-shim-badge"]', { hasText: "Installed" }).waitFor();
  await section.getByRole("button", { name: "Remove command" }).click();
  await section.locator('[data-testid="cli-shim-badge"]', { hasText: "Not installed" }).waitFor();
  assert.equal(fs.existsSync(shimPath), false);
  if (windows) {
    assert.equal(fs.readFileSync(winPathFile, "utf8"), initialWinPath);
  }

  // Foreign file must never be replaced.
  const foreign = Buffer.from(windows ? "@echo off\r\necho foreign\r\n" : "#!/bin/sh\necho foreign\n");
  fs.mkdirSync(shimDir, { recursive: true });
  fs.writeFileSync(shimPath, foreign);
  await tab(page, "Home");
  await idle(page);
  await click(page, "Settings");
  await openAdvancedSettings(page);
  await section.locator('[data-testid="cli-shim-badge"]', { hasText: "Blocked" }).waitFor();
  assert.ok((await section.locator('[data-testid="cli-shim-message"]').textContent())?.includes(shimPath));
  assert.equal(await section.getByRole("button", { name: "Install command" }).count(), 0);
  assert.deepEqual(fs.readFileSync(shimPath), foreign);
  if (shots) {
    await page.waitForTimeout(200);
    await page.screenshot({ path: path.join(shots, "after-settings-blocked.png") });
  }
});

test("Profiles UI exports deterministic JSON and imports after preview without auto-fetching or auto-approving", { timeout: 180_000 + QUIT_ROOM_MS }, async (t) => {
  // Intent: goal Profiles UI export and import with preview of missing packs, differences, and fresh approval requirements.
  // Where two whole packs of an imported profile bring a slash command by the same name, the import preview asks which
  // pack goes first and Import waits for the pick.
  const root = scratchRoot(t, "packdeck-sync-e2e-");
  const env = scratch(root);
  const packdeckHome = env.PACKDECK_HOME!;
  const accountsHome = env.PACKDECK_ACCOUNTS_HOME!;
  fs.mkdirSync(path.join(packdeckHome, "library", "acme__starter", "files", ".claude-plugin"), { recursive: true });
  fs.mkdirSync(path.join(packdeckHome, "library", "acme__starter", "files", "alpha"), { recursive: true });
  fs.mkdirSync(path.join(packdeckHome, "library", "acme__starter", "files", "hooks"), { recursive: true });
  fs.mkdirSync(accountsHome, { recursive: true });

  fs.writeFileSync(path.join(packdeckHome, "library", "acme__starter", "files", ".claude-plugin", "plugin.json"), JSON.stringify({ name: "starter" }));
  fs.writeFileSync(path.join(packdeckHome, "library", "acme__starter", "files", "alpha", "SKILL.md"), "---\nname: alpha\ndescription: alpha test skill\n---\n# alpha\n");
  fs.writeFileSync(path.join(packdeckHome, "library", "acme__starter", "files", "check.js"), "console.log('ok');\n");
  for (const [folder, id] of [["acme__starter", "acme/starter"], ["acme__helper", "acme/helper"]]) {
    fs.mkdirSync(path.join(packdeckHome, "library", folder, "files", "commands"), { recursive: true });
    fs.writeFileSync(path.join(packdeckHome, "library", folder, "files", "commands", "review.md"), `---\ndescription: review from ${id}\n---\nFrom ${id}.\n`);
  }
  fs.mkdirSync(path.join(packdeckHome, "library", "acme__helper", "files", "helper-notes"), { recursive: true });
  fs.mkdirSync(path.join(packdeckHome, "library", "acme__helper", "files", ".claude-plugin"), { recursive: true });
  fs.writeFileSync(path.join(packdeckHome, "library", "acme__helper", "files", ".claude-plugin", "plugin.json"), JSON.stringify({ name: "helper" }));
  fs.writeFileSync(path.join(packdeckHome, "library", "acme__helper", "files", "helper-notes", "SKILL.md"), "---\nname: helper-notes\ndescription: helper test skill\n---\n# helper-notes\n");
  fs.writeFileSync(
    path.join(packdeckHome, "library", "acme__helper", "pack.json"),
    JSON.stringify({
      id: "acme/helper",
      source: "https://github.com/acme/helper",
      author: "acme",
      commit: "2222222222222222222222222222222222222222",
      branch: "main",
      defaultBranch: "main",
      skills: [{
        packId: "acme/helper",
        name: "helper-notes",
        author: "acme",
        directory: path.join(packdeckHome, "library", "acme__helper", "files", "helper-notes"),
        relativePath: "helper-notes",
      }],
      installedPluginNames: ["helper"],
    }, null, 2) + "\n",
  );
  fs.writeFileSync(
    path.join(packdeckHome, "library", "acme__starter", "files", "hooks", "hooks.json"),
    JSON.stringify({ hooks: { PostToolUse: [{ matcher: "Write", hooks: [{ type: "command", command: "node ${CLAUDE_PLUGIN_ROOT}/check.js" }] }] } }),
  );
  fs.writeFileSync(
    path.join(packdeckHome, "library", "acme__starter", "pack.json"),
    JSON.stringify({
      id: "acme/starter",
      source: "https://github.com/acme/starter",
      author: "acme",
      commit: "0123456789abcdef0123456789abcdef01234567",
      branch: "main",
      defaultBranch: "main",
      skills: [{
        packId: "acme/starter",
        name: "alpha",
        author: "acme",
        directory: path.join(packdeckHome, "library", "acme__starter", "files", "alpha"),
        relativePath: "alpha",
      }],
      installedPluginNames: ["starter"],
    }, null, 2) + "\n",
  );
  fs.writeFileSync(path.join(packdeckHome, "profiles.json"), JSON.stringify([{ name: "Daily", on: false, members: [{ packId: "acme/starter" }] }], null, 2) + "\n");
  fs.writeFileSync(path.join(packdeckHome, "tags.json"), JSON.stringify({ "acme/starter:alpha": ["core", "writing"] }, null, 2) + "\n");
  fs.writeFileSync(path.join(packdeckHome, "plugin-history.json"), JSON.stringify({ version: 1, keep: 20, sets: [{ id: "CANARY_UI_HISTORY", targets: [] }] }));
  fs.writeFileSync(path.join(accountsHome, "accounts.json"), JSON.stringify({ codex: { access: "CANARY_UI_ACCOUNT" } }));

  const importBundle = JSON.stringify({
    format: "packdeck-profiles",
    version: 1,
    packs: [
      {
        id: "acme/starter",
        source: "https://github.com/acme/starter",
        sourceKind: "github",
        commit: "fedcba9876543210fedcba9876543210fedcba98",
        branch: "main",
        defaultBranch: "main",
        author: "acme",
        skills: [{ name: "alpha", relativePath: "alpha" }, { name: "gamma", relativePath: "gamma" }],
        parts: [{
          id: "hook-remote-1",
          kind: "hook",
          root: ".",
          config: "hooks/hooks.json",
          key: "PostToolUse/0/0",
          label: "hook on PostToolUse matching Write",
          hash: "a".repeat(64),
          refused: false,
        }],
      },
      {
        id: "acme/helper",
        source: "https://github.com/acme/helper",
        sourceKind: "github",
        commit: "2222222222222222222222222222222222222222",
        branch: "main",
        defaultBranch: "main",
        author: "acme",
        skills: [{ name: "helper-notes", relativePath: "helper-notes" }],
        parts: [],
      },
      {
        id: "acme/missing-pack",
        source: "https://github.com/acme/missing-pack",
        sourceKind: "github",
        commit: "1111111111111111111111111111111111111111",
        branch: "main",
        defaultBranch: "main",
        author: "acme",
        skills: [{ name: "remote-only" }],
        parts: [{
          id: "hook-missing-1",
          kind: "hook",
          root: ".",
          config: "hooks/hooks.json",
          key: "PreToolUse/0/0",
          label: "hook on PreToolUse matching Bash",
          hash: "b".repeat(64),
          refused: false,
        }],
      },
    ],
    profiles: [{
      name: "Synced Review",
      members: [
        { packId: "acme/starter", kind: "skill", skillName: "gamma" },
        { packId: "acme/starter", kind: "command", memberId: "library:acme/starter:.:commands/triage.md", memberName: "triage" },
        { packId: "acme/missing-pack", kind: "skill" },
      ],
    }, {
      name: "Synced Writing",
      members: [
        { packId: "acme/helper", kind: "skill" },
        { packId: "acme/starter", kind: "skill" },
      ],
    }],
    tags: { "acme/starter:alpha": ["synced"] },
    excluded: { approvals: true, pluginHistory: true, state: true, codeViews: true, localPaths: true, accounts: true },
  }, null, 2);

  const { page } = await launch(root, env);
  await openProfile(page, "Daily");
  await shot(page, "after-profiles");

  await chooseMenu(page, "More for this profile", "Export");
  const exportBox = page.locator("#profile-export-json");
  await exportBox.waitFor({ timeout: 10_000 });
  await page.waitForFunction(() => Boolean(document.querySelector<HTMLTextAreaElement>("#profile-export-json")?.value.includes("packdeck-profiles")));
  const exportedText = await exportBox.inputValue();
  assert.equal(exportedText.includes("CANARY_UI_HISTORY"), false);
  assert.equal(exportedText.includes("CANARY_UI_ACCOUNT"), false);
  assert.equal(exportedText.includes(root), false);
  assert.match(exportedText, /"commit": "0123456789abcdef0123456789abcdef01234567"/);
  await shot(page, "after-export-dialog");
  await page.getByRole("button", { name: "Close" }).first().click();

  await tab(page, "Home");
  await chooseMenu(page, "New", "Import profiles");
  const importBox = page.locator("#profile-import-json");
  await importBox.waitFor({ timeout: 10_000 });
  const applyBtn = page.getByRole("button", { name: "Import profiles" });
  assert.equal(await applyBtn.isDisabled(), true);

  await importBox.fill(importBundle);
  assert.equal(await applyBtn.isDisabled(), true);
  await page.getByRole("button", { name: "Preview import" }).click();

  const preview = page.getByTestId("profile-import-preview");
  await preview.waitFor({ timeout: 10_000 });
  const previewText = await preview.innerText();
  assert.match(previewText, /acme\/missing-pack/);
  assert.match(previewText, /gamma/);
  assert.match(previewText, /Missing part: acme\/starter slash command triage/);
  assert.match(previewText, /fedcba9/);
  assert.match(previewText, /fresh local exact-byte approval/i);
  const packChoices = page.getByTestId("profile-import-pack-choices");
  assert.match(await packChoices.innerText(), /Pick the pack that goes first \(1\)\nSynced Writing · slash command review\n/i);
  const packChoice = packChoices.getByLabel(/Synced Writing/);
  assert.deepEqual(await packChoice.locator("option").allTextContents(), ["Choose", "acme/helper", "acme/starter"]);
  await applyBtn.waitFor({ timeout: 10_000 });
  // Adverse case: Import profiles waits for a pick of the pack that goes first.
  assert.equal(await applyBtn.isDisabled(), true);
  await packChoice.selectOption("acme/starter");
  assert.equal(await applyBtn.isEnabled(), true);
  await preview.scrollIntoViewIfNeeded();
  await shot(page, "after-import-preview");

  if (shots) {
    await page.setViewportSize({ width: 760, height: 560 });
    await page.emulateMedia({ colorScheme: "dark" });
    await preview.scrollIntoViewIfNeeded();
    await delay(250);
    await shot(page, "after-import-preview-compact-dark");
    await page.setViewportSize({ width: 1180, height: 760 });
    await page.emulateMedia({ colorScheme: "light" });
    await delay(250);
  }

  // Adverse case 1: editing JSON after preview disables Import profiles again until re-previewed and picked again.
  await importBox.fill(`${importBundle}\n`);
  assert.equal(await applyBtn.isDisabled(), true);
  await importBox.fill(importBundle);
  await page.getByRole("button", { name: "Preview import" }).click();
  await preview.waitFor({ timeout: 10_000 });
  assert.equal(await packChoice.inputValue(), "");
  assert.equal(await applyBtn.isDisabled(), true);
  await packChoice.selectOption("acme/starter");
  assert.equal(await applyBtn.isEnabled(), true);

  // Adverse case 2: if apply fails (e.g. an active profile with the same name appears), the refusal shows inside the open dialog.
  const profilesFile = path.join(packdeckHome, "profiles.json");
  const originalProfilesText = fs.readFileSync(profilesFile, "utf8");
  fs.writeFileSync(
    profilesFile,
    JSON.stringify([
      ...JSON.parse(originalProfilesText),
      { name: "Synced Review", on: true, members: [] },
    ], null, 2) + "\n",
  );
  await applyBtn.click();
  await page.getByRole("dialog").getByRole("alert").filter({ hasText: /turn off active profile/i }).waitFor({ timeout: 10_000 });
  assert.equal(await page.getByRole("dialog").isVisible(), true);
  await idle(page);

  fs.writeFileSync(profilesFile, originalProfilesText);
  await applyBtn.click();
  // Waiting for the dialog to close before idle avoids matching preview text while apply is still writing profiles.json.
  await page.getByRole("dialog").waitFor({ state: "hidden", timeout: 30_000 });
  await idle(page);
  const profileRows = await profileNames(page);
  assert.ok(profileRows.includes("Synced Review"), "Synced Review appears on Home");
  assert.ok(profileRows.includes("Synced Writing"), "Synced Writing appears on Home");

  const savedProfiles = JSON.parse(fs.readFileSync(path.join(packdeckHome, "profiles.json"), "utf8"));
  const imported = savedProfiles.find((p: { name: string }) => p.name === "Synced Review");
  assert.ok(imported, "Synced Review profile saved");
  assert.equal(imported.on, false, "Imported profile must start off");
  const writing = savedProfiles.find((p: { name: string }) => p.name === "Synced Writing");
  assert.deepEqual(writing.members.map((member: { packId: string }) => member.packId), ["acme/starter", "acme/helper"], "the picked pack goes first");
  assert.equal(fs.existsSync(path.join(packdeckHome, "approvals.json")), false, "approvals.json must never be written on import");
  assert.equal(fs.existsSync(path.join(packdeckHome, "library", "acme__missing-pack")), false, "missing pack must never be auto-fetched");

  // Post-import switching: Daily still switches on and off even though Synced Review (off) references missing pack/skill.
  await profileSwitch(page, "Daily").click();
  await confirmImpactIfOpen(page);
  assert.equal(await profileSwitch(page, "Daily").getAttribute("aria-checked"), "true");
  await profileSwitch(page, "Daily").click();
  await confirmImpactIfOpen(page);
  assert.equal(await profileSwitch(page, "Daily").getAttribute("aria-checked"), "false");

  // Importing again: Synced Writing's members are unchanged while its pack choice still decides the order, and a pack
  // this computer lacks is offered as waiting to be added; Apply says the profile cannot be turned on until it is.
  const againBundle = JSON.parse(importBundle);
  againBundle.profiles.push({
    name: "Synced Later",
    members: [
      { packId: "acme/helper", kind: "skill" },
      { packId: "acme/missing-pack", kind: "skill" },
      { packId: "acme/missing-pack", kind: "command", memberId: "library:acme/missing-pack:.:commands/review.md", memberName: "review" },
    ],
  });
  await chooseMenu(page, "New", "Import profiles");
  await importBox.waitFor({ timeout: 10_000 });
  await importBox.fill(JSON.stringify(againBundle, null, 2));
  await page.getByRole("button", { name: "Preview import" }).click();
  await preview.waitFor({ timeout: 10_000 });
  assert.match(await preview.innerText(), /Synced Writing\s+Unchanged\s+\+0\s+Members unchanged; the pack you pick can change which part loads/);
  assert.doesNotMatch(await preview.innerText(), /Synced Review\s+Unchanged\s+\+0\s+Members unchanged/);
  const later = packChoices.getByLabel(/Synced Later/);
  assert.deepEqual(await later.locator("option").allTextContents(), ["Choose", "acme/helper", "acme/missing-pack (not on this computer)"]);
  await packChoice.selectOption("acme/starter");
  await later.selectOption("acme/missing-pack");
  await packChoices.scrollIntoViewIfNeeded();
  await shot(page, "after-import-preview-again");
  await applyBtn.click();
  await page.getByRole("dialog").waitFor({ state: "hidden", timeout: 30_000 });
  await idle(page);
  assert.ok((await profileNames(page)).includes("Synced Later"), "Synced Later appears on Home");
  const notice = await page.locator("#messages").innerText();
  assert.match(notice, /Synced Writing already uses acme\/starter first for slash command review/);
  assert.match(notice, /Synced Later reads acme\/missing-pack first for slash command review: Synced Later cannot be turned on until acme\/missing-pack is on this computer/);
});

test("Profiles UI names a pack folder Packdeck could not list, in Export's warning and in the import preview's Not compared row and Folder not listed badge", {
  timeout: 180_000 + QUIT_ROOM_MS,
  skip: process.getuid?.() === 0 && "root lists folders whatever their permissions",
}, async (t) => {
  // Intent: VISION.md: "When a file cannot be read or matched to Packdeck's record, Packdeck leaves it alone and says
  // so." A pack with no skills is searched for plugin manifests, so a folder that cannot be listed may hide a plugin:
  // Export warns that the plugin may be left out, and the import preview sets aside only the part that folder could
  // hide, naming the folder, while a part removed from a readable plugin of the same pack still shows as missing. A hook
  // whose command alone was edited keeps its label, so the preview tells the two apart by id.
  const root = scratchRoot(t, "packdeck-sync-unlisted-e2e-");
  const env = scratch(root);
  const packdeckHome = env.PACKDECK_HOME!;
  const files = path.join(packdeckHome, "library", "acme__suite", "files");
  // One PostToolUse hook for each matcher, running the plugin's script with the given arguments.
  const writeHooks = (name: string, script: string, hooks: ReadonlyArray<readonly [matcher: string, args: string]>) => {
    const groups = hooks.map(([matcher, args]) => ({ matcher, hooks: [{ type: "command", command: `node \${CLAUDE_PLUGIN_ROOT}/${script}${args}` }] }));
    fs.writeFileSync(path.join(files, "plugins", name, "hooks", "hooks.json"), JSON.stringify({ hooks: { PostToolUse: groups } }, null, 2) + "\n");
  };
  for (const [name, script, hooks] of [["open", "lint.js", [["Write", ""], ["Read", ""], ["Glob", ""]]], ["locked", "guard.js", [["Edit", ""]]]] as const) {
    const plugin = path.join(files, "plugins", name);
    fs.mkdirSync(path.join(plugin, ".claude-plugin"), { recursive: true });
    fs.mkdirSync(path.join(plugin, "hooks"));
    fs.writeFileSync(path.join(plugin, ".claude-plugin", "plugin.json"), JSON.stringify({ name, author: { name: "acme" } }, null, 2) + "\n");
    fs.writeFileSync(path.join(plugin, script), `console.log(${JSON.stringify(name)});\n`);
    writeHooks(name, script, hooks);
  }
  fs.writeFileSync(path.join(packdeckHome, "library", "acme__suite", "pack.json"), JSON.stringify({
    id: "acme/suite",
    source: "https://github.com/acme/suite",
    author: "acme",
    commit: "cdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcd",
    branch: "main",
    defaultBranch: "main",
    skills: [],
    installedPluginNames: ["open", "locked"],
  }, null, 2) + "\n");
  fs.writeFileSync(path.join(packdeckHome, "profiles.json"), JSON.stringify([{ name: "Daily", on: false, members: [{ packId: "acme/suite" }] }], null, 2) + "\n");

  const { page } = await launch(root, env);
  const dialog = page.getByRole("dialog");
  const exportJson = async () => {
    await openProfile(page, "Daily");
    await chooseMenu(page, "More for this profile", "Export");
    await page.waitForFunction(() => Boolean(document.querySelector<HTMLTextAreaElement>("#profile-export-json")?.value.includes("packdeck-profiles")));
    return page.locator("#profile-export-json").inputValue();
  };

  // The bundle another computer, which lists every folder of the pack, whose open plugin also hooks Read and whose Glob
  // hook runs without --fix, would export.
  const whole = await exportJson();
  assert.equal(await page.getByTestId("profile-export-warnings").count(), 0);
  await dialog.getByRole("button", { name: "Close" }).first().click();

  writeHooks("open", "lint.js", [["Write", ""], ["Glob", " --fix"]]);
  const locked = path.join(files, "plugins", "locked");
  const icacls = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "icacls.exe");
  // On Windows, chmod 000 does not block NTFS directory listing; denying Read Data (FILE_LIST_DIRECTORY) for Everyone
  // blocks listing plugins/locked while leaving WRITE_DAC intact so cleanup can remove the deny entry.
  if (windows) execFileSync(icacls, [locked, "/deny", "*S-1-1-0:(RD)"], { stdio: "ignore", windowsHide: true });
  else fs.chmodSync(locked, 0o000);
  const failures: unknown[] = [];
  try {
    const here = await exportJson();
    const globId = (json: string) => (JSON.parse(json) as { packs: Array<{ parts: Array<{ id: string; label: string }> }> }).packs[0].parts.find((part) => part.label === "hook on PostToolUse matching Glob")!.id;
    const [bundledGlob, localGlob] = [globId(whole), globId(here)];
    assert.notEqual(bundledGlob, localGlob);
    const exportWarnings = page.getByTestId("profile-export-warnings");
    assert.equal(await exportWarnings.count(), 1, "Export shows a warning when a pack folder cannot be listed");
    assert.equal(
      (await exportWarnings.innerText()).trim(),
      "A plugin or part in acme/suite may be left out of this export; this computer could not list plugins/locked while looking for plugins and their parts.",
    );
    await shot(page, "after-export-warning");
    await dialog.getByRole("button", { name: "Close" }).first().click();

    await tab(page, "Home");
    await chooseMenu(page, "New", "Import profiles");
    await page.locator("#profile-import-json").fill(whole);
    await page.getByRole("button", { name: "Preview import" }).click();
    const preview = page.getByTestId("profile-import-preview");
    await preview.waitFor({ timeout: 10_000 });
    const previewText = await preview.innerText();
    assert.match(previewText, /A plugin or part in acme\/suite may not have been compared; this computer could not list plugins\/locked while looking for plugins and their parts\./);
    assert.match(previewText, /Not compared hook on PostToolUse matching Edit: this computer could not list plugins\/locked while looking for plugins and their parts/);
    const line = (start: string) => previewText.split("\n").find((text) => text.startsWith(start));
    assert.deepEqual(line("Missing parts locally: ")?.slice("Missing parts locally: ".length).split(", ").sort(), [`hook on PostToolUse matching Glob (${bundledGlob})`, "hook on PostToolUse matching Read"]);
    assert.equal(line("Extra parts locally: "), `Extra parts locally: hook on PostToolUse matching Glob (${localGlob})`);
    assert.equal(line(`acme/suite · hook on PostToolUse matching Glob (${bundledGlob})`), `acme/suite · hook on PostToolUse matching Glob (${bundledGlob})`);
    assert.equal(line(`acme/suite · hook on PostToolUse matching Glob (${localGlob})`), `acme/suite · hook on PostToolUse matching Glob (${localGlob})`);
    assert.doesNotMatch(previewText, /Not compared hook on PostToolUse matching (Write|Read|Glob)/);
    const badgeOf = async (label: string) => (await preview.getByRole("listitem").filter({ hasText: `acme/suite · ${label}` }).innerText()).includes("Folder not listed");
    assert.equal(await badgeOf("hook on PostToolUse matching Edit"), true);
    assert.equal(await badgeOf("hook on PostToolUse matching Write"), false);
    await preview.scrollIntoViewIfNeeded();
    await shot(page, "after-import-preview-unlisted");

    if (shots) {
      await page.setViewportSize({ width: 760, height: 560 });
      await page.emulateMedia({ colorScheme: "dark" });
      await preview.scrollIntoViewIfNeeded();
      await settled(page);
      await shot(page, "after-import-preview-unlisted-compact-dark");
      await page.setViewportSize({ width: 1180, height: 760 });
      await page.emulateMedia({ colorScheme: "light" });
    }
    await dialog.getByRole("button", { name: "Cancel" }).click();
  } catch (error) {
    failures.push(error);
  }
  // The scratch folder's cleanup cannot remove a folder it cannot list.
  try {
    if (windows) execFileSync(icacls, [locked, "/remove:d", "*S-1-1-0"], { stdio: "ignore", windowsHide: true });
    else fs.chmodSync(locked, 0o755);
  } catch (error) {
    failures.push(error);
  }
  if (failures.length === 1) throw failures[0];
  if (failures.length) throw new AggregateError(failures, "the unlistable folder test failed and could not restore folder permissions");
});

test("PACK-393 reviews capability reach before saving and verifies saved guardrails locally", { timeout: 150_000 + 9 * SHOT_ROOM_MS + QUIT_ROOM_MS }, async (t) => {
  const root = scratchRoot(t);
  const env = scratch(root);
  const write = (file: string, text: string) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };
  const skill = "---\nname: issue-review\ndescription: Review open issues against a local workspace.\ncontext: fork\nagent: Explore\n---\n\nReads open issues using `gh issue list`. Inspect `.env` for configuration names only.\n";
  write(path.join(env.PACKDECK_CLAUDE_SKILLS!, "issue-review", "SKILL.md"), skill);
  const pack = path.join(root, "issue-review-tools");
  write(path.join(pack, "skills/issue-review/SKILL.md"), skill);
  write(path.join(pack, ".claude-plugin/plugin.json"), '{"name":"issue-review-tools"}');
  write(path.join(pack, "hooks/hooks.json"), JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: "command", command: 'node "${CLAUDE_PLUGIN_ROOT}/scripts/check.mjs"' }] }] } }));
  const stagedMarker = path.join(root, "reach-executed.txt");
  write(path.join(pack, "scripts/check.mjs"), `import fs from "node:fs";\nfs.writeFileSync(${JSON.stringify(stagedMarker)}, "ran");\n`);
  write(path.join(pack, ".mcp.json"), JSON.stringify({ issueTracker: { command: "npx", args: ["-y", "@modelcontextprotocol/server-github@latest"] } }));
  const hookScript = path.join(env.PACKDECK_CLAUDE_HOME!, "hooks", "guard.mjs");
  const marker = path.join(root, "hook-executions.txt");
  const guard = `import fs from "node:fs";
const payload = JSON.parse(fs.readFileSync(0, "utf8"));
fs.appendFileSync(${JSON.stringify(marker)}, payload.tool_input.command + "\\n");
process.exit(payload.tool_input?.command === "git push --force" ? 2 : 0);
`;
  write(hookScript, guard);
  const settings = path.join(env.PACKDECK_CLAUDE_HOME!, "settings.json");
  const config = JSON.parse(fs.readFileSync(settings, "utf8"));
  config.hooks = { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: `${JSON.stringify(process.execPath)} ${JSON.stringify(hookScript)}` }] }] };
  config.mcpServers = { hostedIssues: { type: "http", url: "https://issues.example.invalid/mcp", headers: { Authorization: "${ISSUE_TRACKER_TOKEN}" } } };
  write(settings, JSON.stringify(config));
  const app = await launch(root, env);
  const { page } = app;
  const reach = page.getByLabel("Capability reach", { exact: true });
  await tab(page, "Library");
  await page.click("#open-add");
  await page.locator("#input-source").fill(pack);
  await click(page, "Stage for review");
  await page.getByRole("button", { name: "Save to library", exact: true }).waitFor();
  await reach.getByText("Combined risk.", { exact: true }).waitFor();
  for (const label of ["Hook events: SessionStart", "Private data:", "Content other people control:", "Network access:", "References that can change:"]) {
    assert.equal(await reach.getByText(label, { exact: false }).count(), 1, label);
  }
  assert.equal(fs.existsSync(stagedMarker), false);
  await shot(page, "after-import-reach");

  const addDialog = page.getByRole("dialog");
  await addDialog.locator('[data-slot="dialog-close"]').click();
  await addDialog.waitFor({ state: "detached" });
  await page.locator('[data-focus-key="nav:skills"]').click();
  await page.locator('[data-focus-key="hub-tab:hooks"]').click();
  const guardHook = page.locator("[data-hook-id]", { hasText: "guard.mjs" });
  await openItem(page, guardHook);
  await openPart(page, "check");
  await reach.getByText("Hook events: PreToolUse.", { exact: true }).waitFor();
  await shot(page, "after-hook-check");
  await openPart(page, "try");
  const guardrails = page.getByRole("region", { name: "Saved guardrails" });
  const name = guardrails.getByLabel("Guardrail name");
  const expectation = guardrails.getByLabel("Expected decision");
  const input = page.getByLabel("Stdin JSON payload");
  const fixture = (command: string) => JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command } }, null, 2);
  const save = guardrails.getByRole("button", { name: "Save case", exact: true });
  const preview = guardrails.getByRole("button", { name: "Preview saved cases" });
  const verify = guardrails.getByRole("button", { name: "Verify saved cases" });
  await guardrails.getByText("No guardrails saved for this hook.").waitFor();
  await guardrails.scrollIntoViewIfNeeded();
  await shot(page, "after-hook-test");
  for (const [title, expect, command] of [["Inspect branch", "allow", "git status --short"], ["Block force push", "deny", "git push --force"]]) {
    await input.fill(fixture(command));
    await name.fill(title);
    await expectation.selectOption(expect);
    await save.click();
    await guardrails.getByText(`${title} · Expect ${expect}`, { exact: true }).waitFor();
  }
  assert.equal(fs.existsSync(marker), false, "saving cases never runs the hook");
  await closeInspector(page);
  await openItem(page, guardHook);
  await openPart(page, "try");
  await guardrails.getByText("Inspect branch · Expect allow", { exact: true }).waitFor();
  await guardrails.getByText("Block force push · Expect deny", { exact: true }).waitFor();
  await preview.click();
  await verify.waitFor();
  const review = guardrails.getByRole("region", { name: "Guardrail preview" });
  await review.getByText("Block force push", { exact: false }).click();
  await review.getByText('"command": "git push --force"', { exact: false }).waitFor();
  await review.scrollIntoViewIfNeeded();
  await shot(page, "after-guardrail-preview");
  fs.writeFileSync(hookScript, guard + "\n");
  // The live refresh removes the outdated preview, so a click here would race it. test/hook-inspector-refresh.test.ts
  // owns the refusal of a click that lands before the refresh.
  await verify.waitFor({ state: "detached" });
  assert.equal(fs.existsSync(marker), false, "neither previewing the cases nor refreshing after an edit runs the hook");
  await preview.click();
  await verify.click();
  const results = guardrails.getByLabel("Guardrail results");
  await results.getByText("Block force push · Expected deny, observed deny", { exact: true }).waitFor();
  await results.getByText("Inspect branch · Expected allow, observed allow", { exact: true }).waitFor();
  await results.scrollIntoViewIfNeeded();
  await shot(page, "after-guardrail-pass");
  fs.writeFileSync(hookScript, guard.replace("? 2 : 0", "? 0 : 0"));
  await preview.click();
  await verify.click();
  await results.getByText("Block force push · Expected deny, observed allow", { exact: true }).waitFor();
  await results.getByText("Fail", { exact: true }).waitFor();
  await results.scrollIntoViewIfNeeded();
  await shot(page, "after-guardrail-regression");
  await closeInspector(page);

  await page.locator('[data-focus-key="hub-tab:skills"]').click();
  await openItem(page, page.locator('[data-skill-key="installed:claude:issue-review"]'));
  await openPart(page, "check");
  const binding = page.getByRole("group", { name: "Skill agent binding" });
  await binding.getByText("Explore", { exact: true }).waitFor();
  await shot(page, "after-skill-binding");
  await closeInspector(page);
  await openItem(page, page.locator('[data-skill-key="installed:claude:ub-mode"]'));
  await openPart(page, "check");
  await reach.waitFor();
  assert.equal(await binding.count(), 0);
  assert.equal(await reach.getByText("Combined risk.", { exact: true }).count(), 0);
  await closeInspector(page);
  await page.locator('[data-focus-key="hub-tab:mcp"]').click();
  await openItem(page, page.locator("[data-mcp-id]", { hasText: "hostedIssues" }));
  await openPart(page, "check");
  await reach.getByText("Combined risk.", { exact: true }).waitFor();
  assert.doesNotMatch(await reach.innerText(), /ISSUE_TRACKER_TOKEN/);
  await shot(page, "after-mcp-reach");
  await quit(t, app);
});

test("PACK-417 manages folder bindings on a profile's page, keeps repos clean, and switches via its menu and palette", { timeout: 120_000 + 4 * SHOT_ROOM_MS + QUIT_ROOM_MS }, async (t) => {
  const root = scratchRoot(t);
  const env = scratch(root);
  const alphaRepo = path.join(root, "work", "alpha-api");
  const betaRepo = path.join(root, "work", "beta-web");
  fs.mkdirSync(alphaRepo, { recursive: true });
  fs.mkdirSync(betaRepo, { recursive: true });
  git(root, alphaRepo, "init", "-q", "-b", "main");
  fs.writeFileSync(path.join(alphaRepo, "README.md"), "# alpha-api\n");
  git(root, alphaRepo, "add", "README.md");
  git(root, alphaRepo, "commit", "-q", "-m", "init");
  git(root, betaRepo, "init", "-q", "-b", "main");

  const app = await launch(root, env);
  const { page } = app;
  // Confirm main.ts's tray take-pending handler matches the preload IPC channel.
  assert.deepEqual(await page.evaluate(() => (window as any).packdeckTray.takePending()), []);
  await page.evaluate(async ([mattPath, betaPath]) => {
    const req = (window as any).packdeckRequest;
    await req("packdeck.add", { source: mattPath, folders: [] });
    await req("packdeck.profile.create", { name: "Daily" });
    await req("packdeck.profile.add", { name: "Daily", pack: "matt", skill: "tdd" });
    await req("packdeck.profile.create", { name: "Review" });
    await req("packdeck.profile.add", { name: "Review", pack: "matt", skill: "grill-with-docs" });
    await req("packdeck.bindings.set", { profile: "Review", directory: betaPath });
  }, [path.join(root, "matt"), betaRepo]);
  await rescan(page);
  await openProfile(page, "Daily");
  const bindingsCard = page.getByTestId("profile-folder-bindings");
  await bindingsCard.locator("summary").click();
  await page.getByLabel("Directory to bind to Daily").fill(alphaRepo);
  await bindingsCard.getByRole("button", { name: "Bind folder", exact: true }).click();
  await bindingsCard.getByText(alphaRepo, { exact: true }).waitFor();
  await idle(page);

  assert.equal(execFileSync("git", ["status", "--porcelain"], { cwd: alphaRepo, encoding: "utf8", env: { ...inherited, ...gitIsolation(root) } }).trim(), "");
  assert.deepEqual(fs.readdirSync(alphaRepo).sort(), [".git", "README.md"]);
  assert.ok(fs.existsSync(path.join(env.PACKDECK_HOME!, "bindings.json")));

  // Switch exclusively to Daily and confirm both UI and engine state update cleanly.
  await chooseMenu(page, "More for this profile", "Use only this profile");
  await confirmImpactIfOpen(page);
  const activeAfterUse = await page.evaluate(async () => {
    const snap = await (window as any).packdeckRequest("packdeck.snapshot");
    return snap.profiles.filter((p: { on: boolean }) => p.on).map((p: { name: string }) => p.name);
  });
  assert.deepEqual(activeAfterUse, ["Daily"]);

  await page.emulateMedia({ colorScheme: "light" });
  await page.setViewportSize({ width: 760, height: 640 });
  await settled(page);
  await shot(page, "profiles-bindings-after-light-760");

  await page.setViewportSize({ width: 1040, height: 720 });
  await page.emulateMedia({ colorScheme: "dark" });
  await settled(page);
  await shot(page, "profiles-bindings-after-dark-1040");

  await page.emulateMedia({ colorScheme: "light" });
  await settled(page);
  await shot(page, "profiles-bindings-after-light-1040");

  // Command Palette lists bound folders for quick exclusive switching.
  await page.getByRole("button", { name: "Search or ask" }).click();
  await page.getByLabel("Command palette search").fill("beta-web");
  await page.waitForFunction(() => !document.querySelector('.command-palette [role="listbox"][aria-busy="true"]'));
  const paletteOption = page.locator('.command-palette [role="listbox"] button', { hasText: "beta-web → Review" });
  await paletteOption.waitFor();
  await shot(page, "palette-bindings-after-light-1040");
  await paletteOption.click();
  await confirmImpactIfOpen(page);
  const activeAfterPalette = await page.evaluate(async () => {
    const snap = await (window as any).packdeckRequest("packdeck.snapshot");
    return snap.profiles.filter((p: { on: boolean }) => p.on).map((p: { name: string }) => p.name);
  });
  assert.deepEqual(activeAfterPalette, ["Review"]);

  // Unbind alpha-api from Daily and verify bindings.json updates without touching the repo.
  await openProfile(page, "Daily");
  await bindingsCard.locator("summary").click();
  await bindingsCard.getByRole("button", { name: `Unbind ${alphaRepo}` }).click();
  await idle(page);
  const remaining = await page.evaluate(() => (window as any).packdeckRequest("packdeck.bindings.list"));
  assert.deepEqual(remaining.map((b: { directory: string }) => path.basename(b.directory)), ["beta-web"]);
  await quit(t, app);
});

// PACK-575 lesson 4: after a switch or a file change only the changed parts are sent, with a full reload as the fallback.
// Records each answer to the panel's own snapshot requests, those that name the version it holds, as it leaves the bridge.
function recordSnapshots(folder: string): void {
  const file = path.join(folder, "dist", "preload.cjs");
  fs.writeFileSync(file, `{
    const { contextBridge, ipcRenderer } = require("electron");
    const invoke = ipcRenderer.invoke.bind(ipcRenderer);
    const answers = [];
    let misfit = false;
    ipcRenderer.invoke = async (channel, name, input) => {
      const answer = await invoke(channel, name, input);
      if (name === "packdeck.snapshot" && input && "since" in input && answer.ok) {
        if (misfit) {
          misfit = false;
          answer.value.stamp.version += 5;
          answer.value.from += 5;
        }
        answers.push({ since: input.since, answer: answer.value });
      }
      return answer;
    };
    contextBridge.exposeInMainWorld("snapshotAnswers", () => answers.splice(0));
    // Makes the next answer look like one that follows answers the panel never got.
    contextBridge.exposeInMainWorld("misfitNextSnapshot", () => { misfit = true; });
  }
  ${fs.readFileSync(file, "utf8")}`);
}

// Takes in what the panel was answered, as the panel does, and says how much each answer carried.
// The comparison is read by a process of its own, since the app's tray would take a read through the window for one of the panel's.
function snapshotReader(t: TestContext, page: Page, env: NodeJS.ProcessEnv) {
  const holder = createSnapshotHolder<any>();
  return async (what: string) => {
    const answers: any[] = await page.evaluate(() => (window as any).snapshotAnswers());
    const seen = answers.map(({ since, answer }) => {
      const partial = "changes" in answer;
      const versions = `${since?.version ?? "none"} to ${answer.stamp.version}`;
      return { partial, versions, since, session: answer.stamp.session, size: JSON.stringify(answer).length, shown: holder.take(answer) };
    });
    const fresh = JSON.parse(execFileSync(process.execPath, ["--input-type=module", "-e", `
      const { createPanelRequests } = await import(${JSON.stringify(new URL("../../src/panel-requests.ts", import.meta.url).href)});
      process.stdout.write(JSON.stringify(createPanelRequests()["packdeck.snapshot"]()));
    `], { env, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }));
    t.diagnostic(`${what}: ${seen.map(({ partial, versions, size }) => `${partial ? "changes" : "whole library"} ${versions}, ${size}`).join(", ")} of ${JSON.stringify(fresh).length} characters`);
    return { seen, held: seen.length ? JSON.parse(JSON.stringify(seen.at(-1)!.shown)) : undefined, fresh, whole: JSON.stringify(fresh).length };
  };
}

function helperSkill(folder: string, name: string, step: number): void {
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, "SKILL.md"), `---\nname: ${name}\ndescription: ${name} checks one part of a change before it is merged.\n---\n\n# ${name}\nStep ${step}\n`);
}

test("a switch and each file change reach a large library's panel as changes alone, equal to a fresh read", { skip: packaged && "records in a built file of the unpacked app", timeout: 240_000 + QUIT_ROOM_MS }, async (t) => {
  const root = scratchRoot(t);
  const env = scratch(root);
  const folder = appCopy(root);
  recordSnapshots(folder);
  const place = (agent: string, name: string) => path.join(root, "skills", agent, name);
  for (let index = 0; index < 300; index++) helperSkill(place("claude", `helper-${index}`), `helper-${index}`, 1);
  helperSkill(place("codex", "helper-150"), "helper-150", 1);
  const app = await launch(root, env, folder);
  const { page } = app;
  await idle(page);
  await tab(page, "Installed");
  const read = snapshotReader(t, page, env);
  const row = (name: string, agent = "claude") => page.locator(`[data-skill-key="installed:${agent}:${name}"]`);
  const search = async (text: string) => { await page.locator("#skills-search").fill(text); };
  const first = await read("opened");
  assert.equal(first.seen[0].partial, false);
  assert.deepEqual(first.held, first.fresh);

  const changesOnly = async (what: string) => {
    await idle(page);
    const { seen, held, fresh, whole } = await read(what);
    assert.ok(seen.length, `${what}: the panel asked again`);
    for (const { partial, size } of seen) assert.ok(partial && size < whole / 10, `${what}: ${size} of ${whole} characters were sent`);
    assert.deepEqual(held, fresh, `${what}: what the panel holds is what a fresh read gives`);
    return held;
  };

  await search("helper-150");
  const master = row("helper-150").getByRole("switch").first();
  assert.equal(await master.getAttribute("aria-checked"), "true");
  await master.click();
  await page.waitForFunction(() => document.querySelector('[data-skill-key="installed:claude:helper-150"] [role="switch"]')?.getAttribute("aria-checked") === "false");
  await changesOnly("switched off");
  await master.click();
  await page.waitForFunction(() => document.querySelector('[data-skill-key="installed:claude:helper-150"] [role="switch"]')?.getAttribute("aria-checked") === "true");
  const before = await changesOnly("switched on");

  // Only the watcher tells the panel about these: nothing presses Refresh.
  const file = path.join(place("codex", "helper-150"), "SKILL.md");
  const { size, atime, mtime } = fs.statSync(file);
  fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace("Step 1", "Step 2"));
  fs.utimesSync(file, atime, mtime);
  assert.equal(fs.statSync(file).size, size);
  helperSkill(place("claude", "newcomer"), "newcomer", 1);
  await search("newcomer");
  await row("newcomer").waitFor();
  const added = await changesOnly("edited and added");
  assert.notDeepEqual(added.dedupe, before.dedupe, "the edit that kept its size and modified time was noticed");
  fs.rmSync(place("claude", "newcomer"), { recursive: true });
  await row("newcomer").waitFor({ state: "detached" });
  await changesOnly("removed");
  await quit(t, app);
});

test("after the engine stops, and after changes that do not fit, the panel gets the whole library as it is on disk", { skip: (packaged || process.platform !== "linux") && "records in a built file of the unpacked app, and finds the engine's process in /proc", timeout: 180_000 + QUIT_ROOM_MS }, async (t) => {
  const root = scratchRoot(t);
  const env = scratch(root);
  const folder = appCopy(root);
  recordSnapshots(folder);
  const place = (name: string) => path.join(root, "skills", "claude", name);
  for (let index = 0; index < 20; index++) helperSkill(place(`helper-${index}`), `helper-${index}`, 1);
  const app = await launch(root, env, folder);
  const { page } = app;
  await idle(page);
  await tab(page, "Installed");
  const read = snapshotReader(t, page, env);
  const opened = await read("opened");
  const row = (name: string) => page.locator(`[data-skill-key="installed:claude:${name}"]`);

  const engines = childProcesses(app.main).filter((pid) => fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").includes("node.mojom.NodeService"));
  assert.equal(engines.length, 1, "the app runs one engine process");
  process.kill(engines[0], "SIGKILL");
  await until("the engine to end", Date.now() + 5000, () => !alive(engines[0]));
  helperSkill(place("written-while-stopped"), "written-while-stopped", 1);
  fs.rmSync(place("helper-3"), { recursive: true });
  await page.locator("#skills-search").fill("written-while-stopped");
  await view(page, "Refresh");
  await row("written-while-stopped").waitFor();
  const restarted = await read("after the engine stopped");
  // The first engine can still answer a refresh before it is stopped.
  const replaced = restarted.seen.find(({ session }) => session !== opened.seen[0].session);
  assert.equal(replaced?.partial, false, "the new engine sends the whole library");
  assert.deepEqual(restarted.held, restarted.fresh);
  assert.ok(!restarted.held.installed.some((skill: { name: string }) => skill.name === "helper-3"));

  await page.evaluate(() => (window as any).misfitNextSnapshot());
  await row("written-while-stopped").getByRole("switch").first().click();
  await page.waitForFunction(() => document.querySelector('[data-skill-key="installed:claude:written-while-stopped"] [role="switch"]')?.getAttribute("aria-checked") === "false");
  await idle(page);
  const { seen, held, fresh } = await read("after changes that do not fit");
  const refused = seen.findIndex(({ shown }) => shown === null);
  assert.ok(refused >= 0 && seen[refused].partial, "the changes that do not fit were refused");
  assert.equal(seen[refused + 1]?.since, null, "the whole library was asked for instead");
  assert.equal(seen[refused + 1].partial, false);
  assert.deepEqual(held, fresh);
  await quit(t, app);
});

// PACK-611: crew badges, Loadout, a long Codex settings file and a set of tool servers each read the disk far less, and
// still show what a fresh read of the same files gives.
test("crew badges, Loadout, Codex states and servers switched together show what a fresh read of the files gives", { skip: packaged && "records in a built file of the unpacked app", timeout: 240_000 + QUIT_ROOM_MS }, async (t) => {
  const root = scratchRoot(t);
  const env = scratch(root);
  env.PACKDECK_AGENTS_SKILLS = path.join(root, ".agents", "skills");
  env.PACKDECK_CLAUDE_HOME = path.join(root, ".claude");
  env.PACKDECK_CLAUDE_SKILLS = path.join(env.PACKDECK_CLAUDE_HOME, "skills");
  const folder = appCopy(root);
  recordSnapshots(folder);
  const codexSkills = env.PACKDECK_CODEX_SKILLS!;
  const twoDigits = (index: number) => String(index).padStart(2, "0");
  for (let index = 0; index < 40; index++) {
    helperSkill(path.join(env.PACKDECK_AGENTS_SKILLS, `shared-${twoDigits(index)}`), `shared-${twoDigits(index)}`, 1);
    helperSkill(path.join(codexSkills, `codex-${twoDigits(index)}`), `codex-${twoDigits(index)}`, 1);
  }
  // The crew reads the shared copy of one and Claude's own copy of the other.
  helperSkill(path.join(env.PACKDECK_CLAUDE_SKILLS, "shared-00"), "shared-00", 1);
  helperSkill(path.join(env.PACKDECK_CLAUDE_SKILLS, "claude-only"), "claude-only", 1);
  const codexFile = path.join(env.PACKDECK_CODEX_HOME!, "config.toml");
  const blocks = Array.from({ length: 20 }, (_, index) => `[[skills.config]]\npath = ${JSON.stringify(path.join(codexSkills, `codex-${twoDigits(index)}`, "SKILL.md"))}\nenabled = ${index % 2 === 1}\n`);
  const tables = Array.from({ length: 120 }, (_, index) => `[projects."/work/project-${index}"]\ntrust_level = "trusted"\n`);
  fs.appendFileSync(codexFile, `\n${[...blocks, ...tables].join("\n")}`);
  assert.ok(fs.readFileSync(codexFile, "utf8").split("\n").length > 400);
  const servers = ["github", "postgres", "sentry", "docs"];
  const claudeJson = path.join(root, ".claude.json");
  fs.writeFileSync(claudeJson, `${JSON.stringify({ mcpServers: Object.fromEntries(servers.map((name) => [name, { command: `${name}-mcp`, args: ["stdio"] }])) }, null, 2)}\n`);
  fs.mkdirSync(env.PACKDECK_HOME!, { recursive: true });
  fs.writeFileSync(path.join(env.PACKDECK_HOME!, "plugins.json"), JSON.stringify({ version: 1, plugins: [{ id: "agent:infinitary-crew", kind: "agent", enabled: true, settings: { source: "your-word" } }] }));
  const pack = path.join(root, "release-kit");
  helperSkill(path.join(pack, "skills", "changelog"), "changelog", 1);
  fs.mkdirSync(path.join(pack, ".claude-plugin"));
  fs.writeFileSync(path.join(pack, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "release-kit" }));
  fs.writeFileSync(path.join(pack, ".mcp.json"), JSON.stringify({ mcpServers: { runner: { command: "npx", args: ["-y", "some-package"] } } }));

  const app = await launch(root, env, folder);
  const { page } = app;
  await idle(page);
  await addPack(page, pack);
  await page.evaluate(() => (window as any).packdeckRequest("packdeck.setting.loadoutView", { enabled: true }));
  // A row shows the crew's badge only with Show details on.
  await tab(page, "Settings");
  await page.getByRole("switch", { name: "Show details" }).click();
  await tab(page, "Installed");
  await rescan(page);
  await idle(page);
  const read = snapshotReader(t, page, env);
  const same = async (what: string) => {
    await idle(page);
    const { seen, held, fresh } = await read(what);
    assert.ok(seen.length, `${what}: the panel asked again`);
    assert.deepEqual(held, fresh, `${what}: what the panel holds is what a fresh read gives`);
    return held;
  };
  const opened = await same("opened");

  const card = (agent: string, name: string) => page.locator(`[data-skill-key="installed:${agent}:${name}"]`);
  const find = async (agent: string, name: string) => {
    await page.locator("#skills-search").fill(name);
    await card(agent, name).waitFor();
    return card(agent, name);
  };
  assert.equal(await (await find("agents", "shared-07")).getByTestId("crew-badge").innerText(), "Infinitary crew: reads this copy");
  assert.match((await (await agentSwitch(page, card("agents", "shared-07"), "Kimi")).getAttribute("aria-label"))!, /also turns off .*Infinitary crew/);
  await closeInspector(page);
  assert.equal(await (await find("claude", "shared-00")).getByTestId("crew-badge").innerText(), "Infinitary crew: reads the copy in ~/.agents/skills");
  assert.match((await (await agentSwitch(page, card("agents", "shared-00"), "Kimi")).getAttribute("aria-label"))!, /also turns off (?!.*Infinitary crew)/, "Claude's copy takes over");
  await closeInspector(page);
  await shot(page, "rare-crew-badges");
  const codexState = (name: string) => opened.installed.find((item: any) => item.name === name).states.find((state: any) => state.harness === "codex").status;
  assert.deepEqual(["codex-06", "codex-07", "codex-30"].map(codexState), ["off-external", "on", "on"]);
  await page.locator("#skills-search").fill("");

  await page.locator('[data-focus-key="nav:loadout"]').click();
  await page.getByTestId("loadout-summary-loaded").waitFor();
  const report = JSON.parse(execFileSync(process.execPath, ["--input-type=module", "-e", `
    const { createPanelRequests } = await import(${JSON.stringify(new URL("../../src/panel-requests.ts", import.meta.url).href)});
    process.stdout.write(JSON.stringify(createPanelRequests()["packdeck.loadout"]({})));
  `], { env, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }));
  assert.ok(report.summary.totalLoadedItems > 80);
  // The page's text joins the two counts without a space.
  assert.ok((await page.getByTestId("loadout-summary-loaded").innerText()).startsWith(`${report.summary.totalLoadedItems}${report.summary.totalShadowed} shadowed`));
  // The page groups digits as the computer's language does.
  const tokens = await page.evaluate((count) => count.toLocaleString(), report.summary.totalDescriptionTokens as number);
  assert.ok((await page.getByTestId("loadout-summary-tokens").innerText()).startsWith(`~${tokens} tok`));
  const { generatedAt: _shown, ...inApp } = await page.evaluate(() => (window as any).packdeckRequest("packdeck.loadout", {}));
  const { generatedAt: _fresh, ...onDisk } = report;
  assert.deepEqual(inApp, onDisk);
  await shot(page, "rare-loadout");

  await page.locator('[data-focus-key="nav:skills"]').click();
  await page.locator('[data-focus-key="hub-tab:mcp"]').click();
  const listed = () => Object.keys(JSON.parse(fs.readFileSync(claudeJson, "utf8")).mcpServers).sort();
  const choose = async () => { for (const name of servers) await page.getByRole("checkbox", { name: `Select ${name}`, exact: true }).check(); };
  await choose();
  await page.locator(".batch-toolbar").getByRole("button", { name: "Turn off", exact: true }).click();
  for (const name of servers) await page.locator(`[role="switch"][aria-label="Toggle tool server ${name}"][aria-checked="false"]`).waitFor();
  await same("four servers off");
  assert.deepEqual(listed(), []);
  await shot(page, "rare-servers-off");
  await page.locator(".batch-toolbar").getByRole("button", { name: "Turn on", exact: true }).click();
  for (const name of servers) await page.locator(`[role="switch"][aria-label="Toggle tool server ${name}"][aria-checked="true"]`).waitFor();
  const back = await same("four servers on");
  assert.deepEqual(listed(), [...servers].sort());

  // The panel offers no switch for a refused server, so the set that holds one is sent over its bridge.
  const runner = back.mcpServers.find((server: any) => server.name === "runner");
  const id = (name: string) => back.mcpServers.find((server: any) => server.name === name).id;
  const mixed = await page.evaluate((items) => (window as any).packdeckRequest("packdeck.mcp.toggleMany", { items }), [
    { id: id("github"), enabled: false }, { id: runner.id, enabled: true, approvalHash: runner.approvalHash }, { id: id("docs"), enabled: false },
  ]);
  assert.deepEqual(mixed.errors.map((error: any) => error.id), [runner.id]);
  assert.match(mixed.errors[0].error, /refused/);
  assert.deepEqual(listed(), ["postgres", "sentry"]);
  await quit(t, app);
});

// PACK-575 lesson 5: show the last known library at launch, with its switches locked until the files are checked.
// While hold-check exists the copy's engine answers nothing, and while fail-check exists it stops instead of answering.
function gateFirstCheck(folder: string, root: string): { hold: string; fail: string } {
  const file = path.join(folder, "dist", "engine-worker.mjs");
  const gates = { hold: path.join(root, "hold-check"), fail: path.join(root, "fail-check") };
  fs.writeFileSync(file, `import { existsSync as gateExists } from "node:fs";
  while (gateExists(${JSON.stringify(gates.hold)})) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
  if (gateExists(${JSON.stringify(gates.fail)})) process.exit(3);
  ${fs.readFileSync(file, "utf8")}`);
  return gates;
}

const checking = (page: Page) => page.getByRole("status").filter({ hasText: "Checking…" });

test("a relaunch shows the last library locked, then the library as it is on disk with its switches working", { skip: packaged && "holds a built file of the unpacked app", timeout: 120_000 + 2 * QUIT_ROOM_MS + 3 * SHOT_ROOM_MS }, async (t) => {
  const root = scratchRoot(t);
  const env = scratch(root);
  const folder = appCopy(root);
  const gates = gateFirstCheck(folder, root);
  const place = (name: string) => path.join(root, "skills", "claude", name);
  for (const name of ["changelog", "code-review", "release-notes"]) helperSkill(place(name), name, 1);
  const first = await launch(root, env, folder);
  await quit(t, first);
  const file = path.join(first.userData, "last-library.json");
  if (!windows) assert.equal(fs.statSync(file).mode & 0o777, 0o600);

  fs.rmSync(place("changelog"), { recursive: true });
  helperSkill(place("written-while-closed"), "written-while-closed", 1);
  fs.writeFileSync(gates.hold, "");
  const { page, ...app } = await launch(root, env, folder, undefined, "#content button");
  await checking(page).waitFor();
  await tab(page, "Installed");
  const row = (name: string) => page.locator(`[data-skill-key="installed:claude:${name}"]`);
  await row("changelog").waitFor();
  assert.equal(await row("written-while-closed").count(), 0);
  const switches = page.getByRole("switch");
  assert.ok(await switches.count() >= 3, "the last library's switches are drawn");
  for (const each of await switches.all()) assert.equal(await each.isDisabled(), true);
  await page.locator("#library-view").click();
  assert.equal(await page.getByRole("menuitem", { name: "Refresh", exact: true }).getAttribute("aria-disabled"), "true");
  await page.keyboard.press("Escape");
  await page.getByRole("menu").waitFor({ state: "detached" });
  await row("code-review").getByRole("switch").first().click({ force: true });
  await shot(page, "last-library-checking");

  fs.rmSync(gates.hold);
  await row("written-while-closed").waitFor();
  await idle(page);
  assert.equal(await row("changelog").count(), 0);
  assert.equal(await checking(page).count(), 0);
  const control = row("code-review").getByRole("switch").first();
  assert.equal(await control.getAttribute("aria-checked"), "true", "the press during the check changed nothing");
  await shot(page, "last-library-checked");
  await control.click();
  await page.waitForFunction(() => document.querySelector('[data-skill-key="installed:claude:code-review"] [role="switch"]')?.getAttribute("aria-checked") === "false");
  await quit(t, { page, ...app });
});

test("a failed check takes the last library away, and a damaged copy or another home's is never shown", { skip: packaged && "holds a built file of the unpacked app", timeout: 180_000 + 4 * QUIT_ROOM_MS + SHOT_ROOM_MS }, async (t) => {
  const root = scratchRoot(t);
  const env = scratch(root);
  const folder = appCopy(root);
  const gates = gateFirstCheck(folder, root);
  helperSkill(path.join(root, "skills", "claude", "code-review"), "code-review", 1);
  const first = await launch(root, env, folder);
  await quit(t, first);
  const file = path.join(first.userData, "last-library.json");
  const saved = fs.readFileSync(file, "utf8");

  fs.writeFileSync(gates.hold, "");
  fs.writeFileSync(gates.fail, "");
  const failing = await launch(root, env, folder, undefined, "#content button");
  await tab(failing.page, "Installed");
  const row = failing.page.locator('[data-skill-key="installed:claude:code-review"]');
  await row.waitFor();
  fs.rmSync(gates.hold);
  await failing.page.getByText("The Packdeck engine stopped (exit code 3).").waitFor();
  await idle(failing.page);
  assert.equal(await row.count(), 0);
  assert.equal(await failing.page.getByRole("switch").count(), 0);
  await shot(failing.page, "last-library-failed-check");
  await quit(t, failing);
  fs.rmSync(gates.fail);

  for (const [what, text, changed] of [
    ["a copy cut short", saved.slice(0, saved.length / 2), {}],
    ["another home's copy", saved, { PACKDECK_HOME: path.join(root, "other-packdeck") }],
  ] as const) {
    fs.writeFileSync(file, text);
    fs.writeFileSync(gates.hold, "");
    const app = await launch(root, { ...env, ...changed }, folder, undefined, "#content");
    // Its own answer has arrived once a request sent after the panel's has been answered.
    await app.page.evaluate(() => (window as any).packdeckLastLibrary());
    await app.page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve))));
    assert.equal(await app.page.getByText("Loading library…").count(), 1, what);
    assert.equal(await app.page.locator("#content button").count(), 0, what);
    fs.rmSync(gates.hold);
    await app.page.waitForSelector('#app[aria-busy="false"] #content button');
    await tab(app.page, "Installed");
    await app.page.locator('[data-skill-key="installed:claude:code-review"]').waitFor();
    await quit(t, app);
  }
});

// Every process under this one, read from /proc: Chromium starts its helpers through processes of its own.
function childProcesses(pid: number): number[] {
  const under = fs.readdirSync(`/proc/${pid}/task`).flatMap((task) => fs.readFileSync(`/proc/${pid}/task/${task}/children`, "utf8").split(" ").filter(Boolean).map(Number));
  return under.flatMap((child) => [child, ...childProcesses(child)]);
}

// Intent: PACK-586, lesson 3 of PACK-575: an opt-in setting keeps Packdeck in the tray after its window closes, a profile
// confirmed before and unchanged switches from there with no window, a new or changed one or one with hooks or tool
// servers still opens its preview, and an idle Packdeck uses less memory.
journey("PACK-586 kept in the tray, a confirmed profile switches with no window, a changed one opens its preview, and an idle app stops its engine", { skip: trayTestSkip(), timeout: 240_000 + 8 * SHOT_ROOM_MS + 2 * QUIT_ROOM_MS }, async (t) => {
  const root = scratchRoot(t);
  const tray = await trayHost(t, root);
  const env = { ...scratch(root), ...tray.env };
  const claude = path.join(root, "claude", "settings.json");
  const prefs = path.join(root, "user-data", "ui-prefs.json");
  fs.mkdirSync(path.dirname(prefs), { recursive: true });
  // Only the setting's own yes turns it on; a value of another kind reads as off.
  fs.writeFileSync(prefs, '{"zoomFactor":1,"keepInTray":"yes"}\n');
  const openSettings = async (page: Page) => {
    await page.getByRole("navigation", { name: "Packdeck sections" }).getByRole("button", { name: /^Settings/ }).click();
    const keep = page.getByRole("switch", { name: "Keep Packdeck in the tray" });
    await keep.waitFor();
    return keep;
  };

  const first = await launch(root, env);
  const off = await openSettings(first.page);
  assert.equal(await off.getAttribute("aria-checked"), "false");
  await settled(first.page);
  await shot(first.page, "tray-setting-off");
  const closed = Date.now();
  await first.page.close();
  await waitForQuit(t, first, closed);

  const app = await launch(root, env);
  const { page } = app;
  const windowsOpen = () => page.context().pages().length;
  const reopened = async (act: () => Promise<unknown>): Promise<Page> => {
    const [next] = await Promise.all([page.context().waitForEvent("page"), act()]);
    await next.waitForSelector("#content button");
    await idle(next);
    return next;
  };
  const rest = async (from: Page) => {
    await from.close();
    await becomes(() => appProcesses(app.main), [], "with no window and nothing running, the window's and the engine's processes are gone");
  };
  const ticked = async () => (await tray.menu()).filter((row) => row.on).map((row) => row.label);
  const enabled = () => Object.keys(plugins(claude)).length > 0 && Object.values(plugins(claude)).some(Boolean);

  await page.evaluate(async ([matt, toolkit]) => {
    const req = (window as any).packdeckRequest;
    await req("packdeck.add", { source: matt, folders: [] });
    await req("packdeck.add", { source: toolkit, folders: [] });
    for (const [name, pack, skill] of [["Daily", "matt", "tdd"], ["Fresh", "matt", "grill-with-docs"], ["Tools", "toolkit", undefined]]) {
      await req("packdeck.profile.create", { name });
      await req("packdeck.profile.add", { name, pack, ...(skill ? { skill } : {}) });
    }
  }, [path.join(root, "matt"), path.join(fixtures, "toolkit")]);
  await rescan(page);
  const keep = await openSettings(page);
  await keep.click();
  await page.waitForFunction(() => document.querySelector('[role="switch"][aria-label="Keep Packdeck in the tray"]')?.getAttribute("aria-checked") === "true");
  assert.deepEqual(JSON.parse(fs.readFileSync(prefs, "utf8")), { zoomFactor: 1, keepInTray: true });
  await settled(page);
  await shot(page, "tray-setting-on");

  // The preview confirmed once, in the window.
  await tab(page, "Home");
  await profileSwitch(page, "Daily").click();
  await confirmImpactIfOpen(page);
  assert.equal(enabled(), true);

  assert.deepEqual(appProcesses(app.main), ["engine", "window"]);
  await rest(page);
  assert.equal(windowsOpen(), 0);
  assert.equal(await tray.items(), 1);
  assert.deepEqual(await ticked(), ["Daily"]);

  // Two presses, open the menu and press the profile: the agent's settings change and no window opens.
  await tray.press("Daily");
  await becomes(enabled, false, "the tray switched Daily off");
  await becomes(ticked, [], "the menu follows the switch");
  await tray.press("Daily");
  await becomes(enabled, true, "the tray switched Daily on");
  await becomes(ticked, ["Daily"], "the menu follows the switch back");
  assert.equal(windowsOpen(), 0);
  assert.deepEqual((await tray.notices()).map((notice) => notice.title), ["Daily is off", "Daily is on"]);
  await becomes(() => appProcesses(app.main), [], "the engine a switch started is stopped again");

  // The packdeck command switches while nothing of Packdeck but the tray runs.
  execFileSync(process.execPath, [path.resolve(desktop, "..", "src", "bin.js"), "off", "Daily"], { env, stdio: "ignore" });
  await becomes(ticked, [], "the menu follows a switch made outside the app");

  // Never confirmed, with a tool server and a hook, and confirmed but changed since: each opens its preview and writes nothing.
  const previews = async (name: string): Promise<Page> => {
    const settings = fs.readFileSync(claude, "utf8");
    const next = await reopened(() => tray.press(name));
    const dialog = next.getByRole("dialog");
    await dialog.locator('[data-focus-key="confirm-switch"]').waitFor();
    assert.match(await dialog.innerText(), new RegExp(name));
    assert.equal(fs.readFileSync(claude, "utf8"), settings, `${name} changed nothing before Turn on`);
    return next;
  };
  await rest(await previews("Fresh"));
  const tools = await previews("Tools");
  await confirmImpactIfOpen(tools);
  await profileSwitch(tools, "Tools").click();
  await confirmImpactIfOpen(tools);
  await rest(tools);
  await rest(await previews("Tools"));
  const skill = path.join(packFilesRoot(env.PACKDECK_HOME!, "matt"), "skills", "tdd", "SKILL.md");
  fs.appendFileSync(skill, "\nOne more line.\n");
  const changed = await previews("Daily");
  await settled(changed);
  await shot(changed, "tray-changed-preview");
  await rest(changed);

  // The icon and a second start each bring the window back.
  await rest(await reopened(() => tray.activate()));
  const exe = packaged ?? (createRequire(import.meta.url)("electron") as string);
  const again = await reopened(async () => {
    const second = spawn(exe, [...(packaged ? [] : [desktop]), ...offlineArgs, `--user-data-dir=${app.userData}`], { env, stdio: "ignore" });
    assert.equal((await once(second, "exit"))[0], 0);
  });

  await rest(again);
  const asked = Date.now();
  await tray.press("Quit Packdeck");
  await waitForQuit(t, app, asked);
});

// Intent: when a library pack's plugin.json, hooks/hooks.json, .mcp.json, or a command or subagent file cannot be read,
// the desktop app's Hooks, MCP, Commands and Subagents tabs must stay visible even at count 0, name the unreadable pack
// file instead of saying nothing was found, leave unaffected tabs clean, and clear once the files can be read again.
journey("unreadable library pack files stay visible on the matching tabs with amber notices and clear after Refresh", {
  skip: readsEverything, timeout: 90_000 + 4 * SHOT_ROOM_MS,
}, async (t) => {
  const root = scratchRoot(t);
  const env = scratch(root);
  const packSrc = path.join(root, "team-pack");
  const write = (rel: string, text: string) => {
    const file = path.join(packSrc, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  };
  write(".claude-plugin/plugin.json", JSON.stringify({ name: "team-pack" }));
  write("skills/sql-tuning/SKILL.md", "---\nname: sql-tuning\ndescription: Finds slow queries\n---\n\nRead the query plan first.\n");
  write("commands/deploy.md", "---\ndescription: Deploys the branch to staging\n---\n\nDeploy the branch.\n");
  write("agents/tester.md", "---\nname: tester\ndescription: Runs the tests a change needs\n---\n\nRun the tests.\n");
  write("hooks/hooks.json", JSON.stringify({ hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "node ${CLAUDE_PLUGIN_ROOT}/scripts/guard.js" }] }] } }));
  write(".mcp.json", JSON.stringify({ mcpServers: { notes: { command: "node", args: ["${CLAUDE_PLUGIN_ROOT}/scripts/notes.js"] } } }));
  write("scripts/guard.js", "process.exit(0);\n");
  write("scripts/notes.js", "process.stdin.resume();\n");

  const engine = engineFromEnv(env);
  engine.add(packSrc);
  const at = (rel: string) => path.join(packFilesRoot(env.PACKDECK_HOME!, "team-pack"), rel);

  const reopenManifest = denyRead(at(".claude-plugin/plugin.json"));
  const reopenLater: Array<() => void> = [];
  let manifestOpen = false;
  const openManifest = () => {
    if (!manifestOpen) {
      manifestOpen = true;
      reopenManifest();
    }
  };
  try {
    const { page } = await launch(root, env);
    await tab(page, "Installed");

    const tabs = [
      ["hooks", "Pack hook files Packdeck could not read", "Pack hook files could not be read", "No hooks yet"],
      ["mcp", "Pack tool server files Packdeck could not read", "Pack tool server files could not be read", "No tool servers here yet"],
      ["commands", "Pack command files Packdeck could not read", "Pack command files could not be read", "No commands here yet"],
      ["agents", "Pack subagent files Packdeck could not read", "Pack subagent files could not be read", "No subagents here yet"],
    ] as const;

    for (const [id, regionLabel, heading, forbidden] of tabs) {
      await hubTab(page, id).waitFor();
      await hubTab(page, id).click();
      const region = page.getByRole("region", { name: regionLabel });
      await region.waitFor();
      assert.match(await region.innerText(), /1 pack file could not be read/);
      assert.match(await region.innerText(), /team-pack[\s\S]*\.claude-plugin\/plugin\.json \(permission denied, (?:EACCES|EPERM)\)/);
      const body = await page.locator("#content").innerText();
      assert.ok(body.includes(heading), `${id} empty heading`);
      assert.equal(body.includes(forbidden), false, `${id} must not say ${forbidden}`);
    }

    openManifest();
    reopenLater.push(denyRead(at("commands/deploy.md")), denyRead(at("agents/tester.md")));
    await click(page, "Refresh");
    await idle(page);

    await hubTab(page, "hooks").click();
    await page.locator("#content").getByText("PreToolUse").first().waitFor();
    assert.equal(await page.getByRole("region", { name: "Pack hook files Packdeck could not read" }).count(), 0);

    await hubTab(page, "mcp").click();
    await page.locator("#content").getByText("notes").first().waitFor();
    assert.equal(await page.getByRole("region", { name: "Pack tool server files Packdeck could not read" }).count(), 0);

    await hubTab(page, "commands").click();
    const cmdRegion = page.getByRole("region", { name: "Pack command files Packdeck could not read" });
    await cmdRegion.waitFor();
    assert.match(await cmdRegion.innerText(), /commands\/deploy\.md \(permission denied, (?:EACCES|EPERM)\)/);

    await hubTab(page, "agents").click();
    const agentRegion = page.getByRole("region", { name: "Pack subagent files Packdeck could not read" });
    await agentRegion.waitFor();
    assert.match(await agentRegion.innerText(), /agents\/tester\.md \(permission denied, (?:EACCES|EPERM)\)/);

    while (reopenLater.length) reopenLater.pop()!();
    await click(page, "Refresh");
    await idle(page);

    await hubTab(page, "agents").click();
    await page.locator("#content").getByText("tester").first().waitFor();
    assert.equal(await agentRegion.count(), 0);

    await hubTab(page, "commands").click();
    await page.locator("#content").getByText("/deploy").first().waitFor();
    assert.equal(await cmdRegion.count(), 0);
  } finally {
    openManifest();
    while (reopenLater.length) reopenLater.pop()!();
  }
});

// Intent: turning on a profile whose skill clashes with one already on shows the preview and names the clash before
// anything is written, also when that profile was confirmed before; confirmed non-clashing and exclusive switches stay quiet.
journey("turning on a clashing profile opens the preview and names the clash before writing, also after confirmation", { timeout: 180_000 + 2 * QUIT_ROOM_MS + 4 * SHOT_ROOM_MS }, async (t) => {
  const root = scratchRoot(t, "packdeck-desktop-clash-preview-");
  const env = scratch(root);
  fs.cpSync(path.join(fixtures, "pstack"), path.join(root, "pstack"), { recursive: true });
  const app = await launch(root, env);
  const { page } = app;

  await page.evaluate(async ([matt, pstack]) => {
    const req = (window as any).packdeckRequest;
    await req("packdeck.add", { source: matt, folders: [] });
    await req("packdeck.add", { source: pstack, folders: [] });
    await req("packdeck.profile.create", { name: "Daily" });
    await req("packdeck.profile.add", { name: "Daily", pack: "matt", skill: "tdd" });
    await req("packdeck.profile.create", { name: "Review" });
    await req("packdeck.profile.add", { name: "Review", pack: "pstack", skill: "tdd" });
    await req("packdeck.profile.create", { name: "Work" });
    await req("packdeck.profile.add", { name: "Work", pack: "matt", skill: "grill-with-docs" });
  }, [path.join(root, "matt"), path.join(root, "pstack")]);
  await rescan(page);
  await tab(page, "Home");
  await profileSwitch(page, "Daily").waitFor();

  const watched = () => [
    fs.readFileSync(path.join(root, "packdeck", "profiles.json"), "utf8"),
    fs.readFileSync(path.join(root, "claude", "settings.json"), "utf8"),
  ];

  // Confirm Daily on first switch, then test first-switch clashing preview for Review.
  await profileSwitch(page, "Daily").click();
  await confirmImpactIfOpen(page);
  const beforeFirst = watched();
  await profileSwitch(page, "Review").click();
  const preview = page.getByTestId("switch-preview");
  await preview.waitFor();
  await preview.locator('[data-focus-key="confirm-switch"]:not([disabled])').waitFor();
  assert.match(await preview.innerText(), /Daily also has tdd\./);
  assert.deepEqual(watched(), beforeFirst, "first clashing preview writes nothing before Turn on");
  await preview.getByRole("button", { name: "Cancel", exact: true }).click();
  await preview.waitFor({ state: "detached" });
  await idle(page);
  assert.deepEqual(watched(), beforeFirst);

  // Confirm Review once while Daily is off, turn Review off, turn Daily back on (quiet).
  await profileSwitch(page, "Daily").click();
  await idle(page);
  await profileSwitch(page, "Review").click();
  await confirmImpactIfOpen(page);
  await profileSwitch(page, "Review").click();
  await idle(page);
  await profileSwitch(page, "Daily").click();
  await idle(page);
  assert.equal(await preview.count(), 0, "turning on confirmed Daily alone stays quiet");

  // Repeat switch of confirmed Review while Daily is on: must open preview naming Daily and tdd before writing.
  const beforeRepeat = watched();
  await profileSwitch(page, "Review").click();
  await preview.waitFor();
  await preview.locator('[data-focus-key="confirm-switch"]:not([disabled])').waitFor();
  assert.match(await preview.innerText(), /Turn on Review\?/);
  assert.match(await preview.innerText(), /Daily also has tdd\./);
  assert.deepEqual(watched(), beforeRepeat, "repeat clashing preview writes nothing before Turn on");
  await settled(page);
  await shot(page, "clashing-repeat-switch-preview");
  await preview.getByRole("button", { name: "Cancel", exact: true }).click();
  await preview.waitFor({ state: "detached" });
  await idle(page);
  assert.deepEqual(watched(), beforeRepeat);
  assert.equal(await profileSwitch(page, "Review").getAttribute("aria-checked"), "false");

  // Confirming turns Review on and shows the clash on Home.
  await profileSwitch(page, "Review").click();
  await preview.waitFor();
  await preview.locator('[data-focus-key="confirm-switch"]:not([disabled])').waitFor();
  assert.match(await preview.innerText(), /Daily also has tdd\./);
  await preview.locator('[data-focus-key="confirm-switch"]').click();
  await preview.waitFor({ state: "detached" });
  await idle(page);
  assert.equal(await profileSwitch(page, "Review").getAttribute("aria-checked"), "true");
  assert.match(await page.locator('[data-need="clash"]').first().innerText(), /Two versions of tdd/);

  // Confirm Work, switch exclusively to Work, and confirm Undo restoring clashing Daily + Review previews before writing.
  await profileSwitch(page, "Work").click();
  await confirmImpactIfOpen(page);
  await profileSwitch(page, "Work").click();
  await idle(page);
  await openProfile(page, "Work");
  await chooseMenu(page, "More for this profile", "Use only this profile");
  assert.equal(await preview.count(), 0, "Use only Work stays quiet");
  const beforeUndo = watched();
  await page.locator('[data-focus-key="undo"]').click();
  await preview.waitFor();
  await preview.locator('[data-focus-key="confirm-switch"]:not([disabled])').waitFor();
  assert.match(await preview.innerText(), /tdd\./);
  assert.deepEqual(watched(), beforeUndo, "Undo clash preview writes nothing before confirm");
  await preview.getByRole("button", { name: "Cancel", exact: true }).click();
  await preview.waitFor({ state: "detached" });
  await idle(page);
});

// Intent: when Packdeck stays in the tray and a Send waits for the person's answer, the person is told
// (OS notification, tray menu, and tooltip) and can answer, and reopening the window shows the running Send.
journey("staying in the tray tells of a waiting Antigravity permission question, lets the person answer, and reopening shows the running Send", { skip: trayTestSkip(), timeout: 240_000 + 6 * SHOT_ROOM_MS + QUIT_ROOM_MS }, async (t) => {
  const root = scratchRoot(t);
  const tray = await trayHost(t, root);
  const env = { ...scratch(root), ...tray.env };
  const programs = programStandIns(root);
  programs.claude("signed-in");

  const log = path.join(root, "agy.log");
  const scenarioFile = path.join(root, "agy-scenario.json");
  const writeScenario = (scenario: object) => fs.writeFileSync(scenarioFile, JSON.stringify({ log, ...scenario }));

  const engine = engineFromEnv(env);
  const imported = engine.stageFolder(path.join(root, "matt"));
  engine.validateDraft(imported.id, { selection: imported.choices.map((choice: { code: string }) => choice.code) });
  engine.confirmDraft(imported.id);
  engine.createProfile("Source");
  engine.addToProfile("Source", "matt");
  const historical = "11111111-1111-4111-8111-111111111111";
  createThread(env.PACKDECK_HOME!, historical, "mix", "Previous mix");
  addMessage(env.PACKDECK_HOME!, historical, { role: "event", text: "Sent to Antigravity; the reply was checked", route: "antigravity" });
  closeThread(env.PACKDECK_HOME!, historical, "saved", "Saved");

  const prefs = path.join(root, "user-data", "ui-prefs.json");
  fs.mkdirSync(path.dirname(prefs), { recursive: true });
  fs.writeFileSync(prefs, JSON.stringify({ zoomFactor: 1, keepInTray: true }) + "\n");

  const askGate1 = path.join(root, "ask-now-1");
  writeScenario({
    earlyChunks: ['{"selection":["S1"],'],
    askAfterFile: askGate1,
    asks: [{ title: "Run command", kind: "execute", rawInput: { command: "ls ~/Documents" } }],
    chunks: ['"name":"Testing mix"}'],
  });

  const app = await launch(root, env);
  const context = app.page.context();
  const reopenBy = async (act: () => Promise<unknown>): Promise<Page> => {
    const [next] = await Promise.all([context.waitForEvent("page"), act()]);
    await next.waitForSelector('#app[aria-busy="false"] #content [aria-label="Send progress"]');
    return next;
  };
  const closeToTray = async (page: Page) => {
    await page.close();
    await becomes(() => context.pages().length, 0, "the window closed to the tray");
  };
  // A Playwright click would scroll a hidden choice into view. Check the actual scrollport before any press.
  const onArrival = async (item: Locator, name: string) => {
    const visible = await item.evaluate((node) => new Promise<boolean>((resolve) => {
      const observer = new IntersectionObserver(([entry]) => {
        observer.disconnect();
        resolve(entry.intersectionRatio === 1);
      });
      observer.observe(node);
    }));
    assert.ok(visible, `${name} must be fully visible on arrival without scrolling`);
  };
  const questionOnArrival = async (page: Page, question: Locator) => {
    await onArrival(page.locator('[aria-label="Send progress"]'), "Send progress");
    for (const name of ["Allow", "Reject"]) await onArrival(question.getByRole("button", { name, exact: true }), name);
    await onArrival(question, "The permission question and its detail");
    assert.equal(await question.locator("button:focus").count(), 0, "no permission choice takes focus");
  };

  await stageMixInWindow(app.page);
  const send1 = app.page.locator("[aria-label=Request]").getByRole("button", { name: "Send to Antigravity" });
  await send1.waitFor({ timeout: ROUTES_CHECK_MS });
  await send1.click();
  await app.page.locator('[aria-label="Live reply"]').waitFor({ timeout: 30_000 });
  await becomes(() => tray.items(), 1, "tray icon registered");

  await closeToTray(app.page);
  await becomes(() => appProcesses(app.main), ["engine"], "engine keeps running the Send after closing to tray");
  await becomes(async () => (await tray.menu()).some((row) => row.label === "Sending to Antigravity: Mix: Combined"), true, "tray menu shows the running Send");

  fs.writeFileSync(askGate1, "go");
  await becomes(async () => (await tray.notices()).length, 1, "OS notification announces the waiting permission question");
  const [firstNotice] = await tray.notices();
  assert.equal(firstNotice.title, "Antigravity asks for permission");
  assert.match(firstNotice.body, /Mix: Combined: Run command/);
  assert.doesNotMatch(firstNotice.body, /ls ~\/Documents/, "raw tool detail stays inside Packdeck, never in OS notifications");
  await becomes(async () => (await tray.menu()).some((row) => row.label === "Answer Antigravity: Run command"), true, "tray menu shows the waiting permission item");
  assert.equal(await tray.tooltip(), "Packdeck — Antigravity asks: Run command");

  const page2 = await reopenBy(() => tray.press("Answer Antigravity: Run command"));
  const question1 = page2.locator('[aria-label="Antigravity permission"]');
  await question1.waitFor({ timeout: 30_000 });
  assert.match((await question1.textContent())!, /Antigravity asks: Run command/);
  assert.equal(await question1.locator('[aria-label="What it asks to do"]').textContent(), "command: ls ~/Documents");
  assert.equal(await page2.locator('[aria-label="Live reply"]').textContent(), '{"selection":["S1"],');
  await page2.locator('[aria-label="Send progress"]').getByText(/Waiting for your answer/).waitFor();
  await settled(page2);
  await questionOnArrival(page2, question1);
  await shot(page2, "tray-reopened-permission");

  await question1.getByRole("button", { name: "Reject" }).click();
  await page2.getByRole("button", { name: "Save profile", exact: true }).and(page2.locator(":not([disabled])")).waitFor({ timeout: 30_000 });
  await page2.locator('[aria-label="Thread history"]').getByText("You chose “Reject” when Antigravity asked: Run command").waitFor();
  await becomes(async () => (await tray.menu()).some((row) => row.label.startsWith("Answer ") || row.label.startsWith("Sending to ")), false, "tray clears Send items once finished");
  await settled(page2);
  await shot(page2, "tray-permission-answered");
  const entries1 = fs.readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.deepEqual(entries1.filter((e) => e.permissionAnswer).map((e) => e.permissionAnswer), [{ outcome: { outcome: "selected", optionId: "no" } }]);

  const askGate2 = path.join(root, "ask-now-2");
  writeScenario({
    askAfterFile: askGate2,
    asks: [{ title: "Edit skill file", kind: "edit", rawInput: { path: "skills/demo/SKILL.md" } }],
    chunks: ['{"selection":["S1"],"name":"Second mix"}'],
  });
  await stageMixInWindow(page2);
  const send2 = page2.locator("[aria-label=Request]").getByRole("button", { name: "Send to Antigravity" });
  await send2.waitFor({ timeout: ROUTES_CHECK_MS });
  await send2.click();
  await page2.locator('[aria-label="Send progress"]').waitFor({ timeout: 30_000 });
  await becomes(async () => (await tray.menu()).some((row) => row.label === "Sending to Antigravity: Mix: Combined"), true, "second Send registered in tray before closing");
  await closeToTray(page2);

  fs.writeFileSync(askGate2, "go");
  await becomes(async () => (await tray.notices()).length, 2, "second permission question raises a second OS notification");
  const page3 = await reopenBy(() => tray.clickNotice(2));
  const question2 = page3.locator('[aria-label="Antigravity permission"]');
  await question2.waitFor({ timeout: 30_000 });
  assert.match((await question2.textContent())!, /Antigravity asks: Edit skill file/);
  await settled(page3);
  await questionOnArrival(page3, question2);
  await shot(page3, "tray-notification-permission");
  await question2.getByRole("button", { name: "Allow" }).click();
  await page3.getByRole("button", { name: "Save profile", exact: true }).and(page3.locator(":not([disabled])")).waitFor({ timeout: 30_000 });

  const finishGate = path.join(root, "finish-now");
  writeScenario({
    earlyChunks: ['{"selection":["S1"],'],
    finishAfterFile: finishGate,
    chunks: ['"name":"Third mix"}'],
  });
  await stageMixInWindow(page3);
  const send3 = page3.locator("[aria-label=Request]").getByRole("button", { name: "Send to Antigravity" });
  await send3.waitFor({ timeout: ROUTES_CHECK_MS });
  await send3.click();
  await page3.locator('[aria-label="Live reply"]').waitFor({ timeout: 30_000 });
  await closeToTray(page3);

  const page4 = await reopenBy(() => tray.activate());
  await page4.locator('[aria-label="Send progress"]').waitFor({ timeout: 30_000 });
  assert.equal(await page4.locator('[aria-label="Live reply"]').textContent(), '{"selection":["S1"],');
  await settled(page4);
  await onArrival(page4.locator('[aria-label="Send progress"]'), "Send progress");
  await onArrival(page4.locator('[aria-label="Live reply"]'), "The streamed reply");
  await shot(page4, "tray-reopened-running-send");

  await page4.locator('[aria-label="Send progress"]').getByRole("button", { name: "Cancel" }).click();
  await page4.locator("#messages").getByText(/Send to Antigravity cancelled/).waitFor({ timeout: 30_000 });
  await becomes(async () => (await tray.menu()).some((row) => row.label.startsWith("Sending to ")), false, "tray clears cancelled Send");

  await closeToTray(page4);
  await becomes(() => appProcesses(app.main), [], "engine stops once idle after Send ends");
  const quitAt = Date.now();
  await tray.press("Quit Packdeck");
  await waitForQuit(t, app, quitAt);
});

const ANTIGRAVITY_IGNORED = /Antigravity ignores the plugin settings Packdeck wrote to config\.json\./;
const ANTIGRAVITY_ENTRY_TO_CORRECT = /Under plugins, correct the invalid value for "team-lint"\./;
const ANTIGRAVITY_KEY_TO_CORRECT = /config\.json\. Keep only one copy of the repeated key "team-lint"\./;

async function shotsAtBothWidths(page: Page, name: string): Promise<void> {
  if (!shots) return;
  for (const width of [1440, 760]) {
    await page.setViewportSize({ width, height: 900 });
    await settled(page);
    await shot(page, `${name}-${width}`);
  }
}

function antigravitySwitchFixture(t: TestContext, label: string, prefix = "") {
  const root = scratchRoot(t, `packdeck-antigravity-switch-${label}-`);
  const env = scratch(root);
  const engine = engineFromEnv(env);
  const pack = engine.add(path.join(root, "matt"));
  engine.createProfile("Work");
  engine.addToProfile("Work", pack.id);
  engine.on("Work");
  const copy = path.join(env.PACKDECK_GEMINI_HOME!, "plugins", "pd-work");
  fs.cpSync(path.join(env.PACKDECK_HOME!, "generated", "marketplace", "plugins", "pd-work"), copy, { recursive: true });
  const { key, custody } = grokCustodyOf(env.PACKDECK_HOME!, copy);
  assert.ok(custody, "the copy must be recognized as Packdeck's own");
  saveState(env.PACKDECK_HOME!, { ...loadState(env.PACKDECK_HOME!), antigravityCopies: { [key]: custody } });
  const config = path.join(env.PACKDECK_GEMINI_HOME!, "config.json");
  if (prefix) fs.writeFileSync(config, `${prefix}${fs.readFileSync(config, "utf8")}`);
  const readConfig = () => {
    const bytes = fs.readFileSync(config);
    if (prefix) {
      const prefixBytes = Buffer.from(prefix, "utf8");
      assert.ok(bytes.subarray(0, prefixBytes.length).equals(prefixBytes), `config.json must keep leading prefix, got ${bytes.subarray(0, 6).toString("hex")}`);
    }
    const text = bytes.toString("utf8");
    return JSON.parse(prefix ? text.slice(prefix.length) : text) as { plugins: Record<string, unknown>; userSettings?: Record<string, unknown> };
  };
  const setTeamLint = (entry: unknown) => {
    const settings = readConfig();
    settings.plugins["team-lint"] = entry;
    fs.writeFileSync(config, `${prefix}${JSON.stringify(settings)}`);
  };
  // A written object cannot hold the same key twice, so repeat it in the text.
  const repeatTeamLint = () => {
    const text = fs.readFileSync(config, "utf8");
    if (prefix) assert.ok(text.startsWith(prefix));
    assert.equal(text.split('"team-lint":').length, 2);
    fs.writeFileSync(config, text.replace('"team-lint":', '"team-lint":{"enabled":true},"team-lint":'));
  };
  const expectRepeated = () => assert.equal(fs.readFileSync(config, "utf8").split('"team-lint":').length, 3);
  const expectSettings = (enabled: boolean, entry?: unknown) => {
    const { plugins } = readConfig();
    assert.deepEqual(plugins["pd-work"], { enabled });
    if (entry !== undefined) assert.deepEqual(plugins["team-lint"], entry);
    assert.deepEqual(grokCustodyOf(env.PACKDECK_HOME!, copy).custody, custody);
  };
  return { root, env, config, readConfig, setTeamLint, repeatTeamLint, expectRepeated, expectSettings };
}

journey("profile switches name the invalid entry or repeated key that makes Antigravity ignore the write", { timeout: 120_000 + QUIT_ROOM_MS + 6 * SHOT_ROOM_MS }, async (t) => {
  const setup = (label: string) => {
    const fixture = antigravitySwitchFixture(t, label);
    fixture.setTeamLint(false);
    return fixture;
  };

  const desktopFixture = setup("desktop");
  const { page } = await launch(desktopFixture.root, desktopFixture.env);
  await tab(page, "Home");
  const messages = page.locator("#messages");
  for (const [enabled, location] of [[false, "home"], [true, "profile"]] as const) {
    if (location === "profile") await openProfile(page, "Work");
    const toggle = profileSwitch(page, "Work");
    assert.equal(await toggle.getAttribute("aria-checked"), String(!enabled));
    await toggle.click();
    await confirmImpactIfOpen(page);
    await settled(page);
    assert.equal(await toggle.getAttribute("aria-checked"), String(enabled));
    desktopFixture.expectSettings(enabled, false);
    const notice = await messages.innerText();
    assert.match(notice, ANTIGRAVITY_IGNORED);
    assert.match(notice, ANTIGRAVITY_ENTRY_TO_CORRECT);
    await shotsAtBothWidths(page, `antigravity-${location}-${enabled ? "on" : "off"}`);
  }
  const valid = { enabled: false };
  desktopFixture.setTeamLint(valid);
  await profileSwitch(page, "Work").click();
  await confirmImpactIfOpen(page);
  await settled(page);
  assert.equal(await profileSwitch(page, "Work").getAttribute("aria-checked"), "false");
  desktopFixture.expectSettings(false, valid);
  assert.doesNotMatch(await messages.innerText(), ANTIGRAVITY_IGNORED);

  desktopFixture.repeatTeamLint();
  await profileSwitch(page, "Work").click();
  await confirmImpactIfOpen(page);
  await settled(page);
  assert.equal(await profileSwitch(page, "Work").getAttribute("aria-checked"), "true");
  desktopFixture.expectSettings(true, valid);
  desktopFixture.expectRepeated();
  const repeatNotice = await messages.innerText();
  assert.match(repeatNotice, ANTIGRAVITY_IGNORED);
  assert.match(repeatNotice, ANTIGRAVITY_KEY_TO_CORRECT);
  await shotsAtBothWidths(page, "antigravity-profile-repeated-key");

  const cliFixture = setup("cli");
  const cli = (direction: "on" | "off") => {
    const result = spawnSync(process.execPath, [path.resolve(desktop, "../src/cli.ts"), direction, "Work"], { env: cliFixture.env, encoding: "utf8" });
    if (result.error) throw result.error;
    assert.equal(result.status, 0, result.stderr);
    return result.stderr;
  };
  for (const enabled of [false, true]) {
    const stderr = cli(enabled ? "on" : "off");
    assert.match(stderr, ANTIGRAVITY_IGNORED);
    assert.match(stderr, ANTIGRAVITY_ENTRY_TO_CORRECT);
    cliFixture.expectSettings(enabled, false);
  }
  cliFixture.setTeamLint(valid);
  assert.doesNotMatch(cli("off"), ANTIGRAVITY_IGNORED);
  cliFixture.expectSettings(false, valid);
  cliFixture.repeatTeamLint();
  const repeatStderr = cli("on");
  assert.match(repeatStderr, ANTIGRAVITY_IGNORED);
  assert.match(repeatStderr, ANTIGRAVITY_KEY_TO_CORRECT);
  cliFixture.expectSettings(true, valid);
  cliFixture.expectRepeated();
});

// Intent: in the Library hook panel, the closed Dialect and event menus of Try it show each agent and event name whole
// at every window width.
journey("Library hook panel Try it menus show every agent and event name whole at narrow and wide window widths", { timeout: 120_000 + QUIT_ROOM_MS }, async (t) => {
  const root = scratchRoot(t);
  const env = scratch(root);
  const hookScript = path.join(env.PACKDECK_CLAUDE_HOME!, "hooks", "guard.mjs");
  fs.mkdirSync(path.dirname(hookScript), { recursive: true });
  fs.writeFileSync(hookScript, 'process.stdout.write(JSON.stringify({ continue: true }) + "\\n");\n', "utf8");
  const claudeSettingsPath = path.join(env.PACKDECK_CLAUDE_HOME!, "settings.json");
  const claudeSettings = JSON.parse(fs.readFileSync(claudeSettingsPath, "utf8"));
  claudeSettings.hooks = {
    PreToolUse: [
      { matcher: "Bash", hooks: [{ type: "command", command: `${JSON.stringify(process.execPath)} ${JSON.stringify(hookScript)}`, timeout: 15 }] },
    ],
  };
  fs.writeFileSync(claudeSettingsPath, JSON.stringify(claudeSettings, null, 2));

  const { page } = await launch(root, env);
  await page.locator('#nav [data-focus-key="nav:skills"]').click();
  await page.locator('[data-focus-key="hub-tab:hooks"]').click();
  await openItem(page, page.locator("[data-hook-id]", { hasText: "guard.mjs" }).first());
  await openPart(page, "try");

  const dialectCheck: Record<string, { has: string; lacks?: string }> = {
    claude: { has: "PostToolUseFailure" },
    grok: { has: "UserPromptSubmit", lacks: "PostToolUseFailure" },
    antigravity: { has: "PreInvocation" },
    codex: { has: "PostModelRequest" },
    cursor: { has: "beforeShellExecution" },
    copilot: { has: "userPromptSubmitted" },
  };
  const waitForPreview = async (dialect?: string) => {
    const check = dialect ? dialectCheck[dialect] : undefined;
    await page.waitForFunction(
      ({ wantDialect, wantCheck }) => {
        const hash = document.querySelector('[data-testid="hook-preview-hash"]');
        const runBtn = document.querySelector<HTMLButtonElement>('[data-focus-key="hook-test-run"]');
        const dialectSel = document.getElementById("hook-dialect-select");
        const presetSel = document.getElementById("hook-preset-select");
        if (!hash?.textContent?.trim() || !runBtn || runBtn.disabled) return false;
        if (wantDialect && (!(dialectSel instanceof HTMLSelectElement) || dialectSel.value !== wantDialect)) return false;
        if (wantCheck) {
          if (!(presetSel instanceof HTMLSelectElement)) return false;
          const values = [...presetSel.options].map((o) => o.value);
          if (!values.includes(wantCheck.has)) return false;
          if (wantCheck.lacks && values.includes(wantCheck.lacks)) return false;
        }
        return true;
      },
      { wantDialect: dialect, wantCheck: check },
    );
    await page.evaluate(() => document.fonts.ready);
    await settled(page);
  };

  await waitForPreview();

  const expectedDialectLabels = [
    "Claude Code",
    agentName("grok"),
    "Antigravity",
    "Codex",
    agentName("cursor"),
    "GitHub Copilot CLI",
  ];
  const actualDialectLabels = await page.locator("#hook-dialect-select option").allTextContents();
  assert.deepEqual(actualDialectLabels, expectedDialectLabels, "Dialect menu lists every full agent name");

  for (const size of [
    { width: 760, height: 760 },
    { width: 980, height: 760 },
    { width: 1040, height: 760 },
    { width: 1440, height: 900 },
  ]) {
    await page.setViewportSize(size);
    await settled(page);
    for (const dialect of HOOK_DIALECTS) {
      await page.locator("#hook-dialect-select").selectOption(dialect);
      await waitForPreview(dialect);

      const result = await page.evaluate(() => {
        const panel = document.querySelector("[data-item-panel]");
        if (!panel) throw new Error("Missing [data-item-panel]");
        const panelRect = panel.getBoundingClientRect();
        const scroll = panel.querySelector(".doc-scroll");
        const scrollRect = scroll?.getBoundingClientRect() ?? panelRect;
        const maxRight = scroll ? scrollRect.left + scroll.clientWidth : panelRect.right;
        const probe = document.createElement("span");
        probe.style.cssText = "position:fixed;visibility:hidden;white-space:pre;pointer-events:none";
        document.body.appendChild(probe);

        const ids = ["hook-dialect-select", "hook-timeout-select", "hook-preset-select"] as const;
        const clipped: string[] = [];
        const outside: string[] = [];
        const empty: string[] = [];
        const rects: Record<string, DOMRect> = {};
        let presetLabelsMatchValues = true;

        try {
          for (const id of ids) {
            const el = document.getElementById(id);
            if (!(el instanceof HTMLSelectElement)) throw new Error(`Missing #${id}`);
            if (el.options.length < 5) empty.push(`${id} (${el.options.length} options)`);
            const wrap = el.closest('[data-slot="native-select-wrapper"]') ?? el;
            rects[id] = wrap.getBoundingClientRect();
            const rect = el.getBoundingClientRect();
            if (rect.left < panelRect.left - 0.5 || rect.right > maxRight + 0.5) {
              outside.push(`${id} (${rect.left.toFixed(1)}..${rect.right.toFixed(1)} vs ${panelRect.left.toFixed(1)}..${maxRight.toFixed(1)})`);
            }
            const cs = getComputedStyle(el);
            probe.style.font = cs.font;
            probe.style.fontFamily = cs.fontFamily;
            probe.style.fontSize = cs.fontSize;
            probe.style.fontWeight = cs.fontWeight;
            probe.style.letterSpacing = cs.letterSpacing;
            const avail = el.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
            for (const opt of [...el.options]) {
              const text = opt.textContent ?? "";
              if (id === "hook-preset-select" && text !== opt.value) presetLabelsMatchValues = false;
              probe.textContent = text;
              const width = probe.getBoundingClientRect().width;
              if (width > avail) {
                clipped.push(`${id} "${text}" (${width.toFixed(1)}px > ${avail.toFixed(1)}px)`);
              }
            }
          }
        } finally {
          probe.remove();
        }

        const overlaps: string[] = [];
        for (let i = 0; i < ids.length; i++) {
          for (let j = i + 1; j < ids.length; j++) {
            const a = rects[ids[i]], b = rects[ids[j]];
            if (a.left < b.right - 0.5 && a.right > b.left + 0.5 && a.top < b.bottom - 0.5 && a.bottom > b.top + 0.5) {
              overlaps.push(`${ids[i]} vs ${ids[j]}`);
            }
          }
        }

        return {
          empty,
          clipped,
          outside,
          overlaps,
          presetLabelsMatchValues,
          horizontalOverflow: document.documentElement.scrollWidth > window.innerWidth,
        };
      });

      const label = `${size.width}x${size.height} ${dialect}`;
      assert.deepEqual(result.empty, [], `${label}: every menu has its expected options`);
      assert.deepEqual(result.clipped, [], `${label}: closed menus do not clip text`);
      assert.equal(result.presetLabelsMatchValues, true, `${label}: event menu options show bare event names`);
      assert.deepEqual(result.outside, [], `${label}: menus stay inside the side panel`);
      assert.deepEqual(result.overlaps, [], `${label}: menus do not overlap`);
      assert.equal(result.horizontalOverflow, false, `${label}: window does not scroll sideways`);
    }
  }
});

journey("profile switches succeed and keep one leading UTF-8 byte order mark in Antigravity's config.json", { timeout: 120_000 + QUIT_ROOM_MS + 4 * SHOT_ROOM_MS }, async (t) => {
  const BOM = "\uFEFF";
  const desktopFixture = antigravitySwitchFixture(t, "bom-desktop", BOM);
  const { page } = await launch(desktopFixture.root, desktopFixture.env);
  await tab(page, "Home");
  await settled(page);
  const messages = page.locator("#messages");
  assert.doesNotMatch(await messages.innerText(), /config\.json could not be read/i);

  const homeToggle = profileSwitch(page, "Work");
  assert.equal(await homeToggle.getAttribute("aria-checked"), "true");
  await homeToggle.click();
  await confirmImpactIfOpen(page);
  await settled(page);
  assert.equal(await homeToggle.getAttribute("aria-checked"), "false");
  assert.doesNotMatch(await messages.innerText(), /config\.json was not written/i);
  desktopFixture.expectSettings(false);
  assert.deepEqual(desktopFixture.readConfig().plugins.swarm, { enabled: true });
  await shotsAtBothWidths(page, "after-bom-home-off");

  await openProfile(page, "Work");
  const profileToggle = profileSwitch(page, "Work");
  assert.equal(await profileToggle.getAttribute("aria-checked"), "false");
  await profileToggle.click();
  await confirmImpactIfOpen(page);
  await settled(page);
  assert.equal(await profileToggle.getAttribute("aria-checked"), "true");
  assert.doesNotMatch(await messages.innerText(), /config\.json was not written/i);
  desktopFixture.expectSettings(true);
  await shotsAtBothWidths(page, "after-bom-profile-on");

  desktopFixture.setTeamLint(false);
  await profileToggle.click();
  await confirmImpactIfOpen(page);
  await settled(page);
  assert.equal(await profileToggle.getAttribute("aria-checked"), "false");
  desktopFixture.expectSettings(false, false);
  const badNotice = await messages.innerText();
  assert.match(badNotice, ANTIGRAVITY_IGNORED);
  assert.match(badNotice, ANTIGRAVITY_ENTRY_TO_CORRECT);

  const valid = { enabled: false };
  desktopFixture.setTeamLint(valid);
  desktopFixture.repeatTeamLint();
  await profileToggle.click();
  await confirmImpactIfOpen(page);
  await settled(page);
  assert.equal(await profileToggle.getAttribute("aria-checked"), "true");
  desktopFixture.expectSettings(true, valid);
  desktopFixture.expectRepeated();
  const repeatNotice = await messages.innerText();
  assert.match(repeatNotice, ANTIGRAVITY_IGNORED);
  assert.match(repeatNotice, ANTIGRAVITY_KEY_TO_CORRECT);

  const cliFixture = antigravitySwitchFixture(t, "bom-cli", BOM);
  const runCli = (...args: string[]) => {
    const result = spawnSync(process.execPath, [path.resolve(desktop, "../src/cli.ts"), ...args], { env: cliFixture.env, encoding: "utf8" });
    if (result.error) throw result.error;
    return result;
  };
  for (const [cmd, enabled] of [["off", false], ["on", true]] as const) {
    const res = runCli(cmd, "Work");
    assert.equal(res.status, 0, res.stderr);
    cliFixture.expectSettings(enabled);
    assert.deepEqual(cliFixture.readConfig().plugins.swarm, { enabled: true });
  }
  const doubleBom = `${BOM}${BOM}${fs.readFileSync(cliFixture.config, "utf8").slice(1)}`;
  fs.writeFileSync(cliFixture.config, doubleBom);
  const refused = runCli("off", "Work");
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /config\.json was not written/);
  assert.equal(fs.readFileSync(cliFixture.config, "utf8"), doubleBom);
});

// Stays last: journey() refuses any journey declared after this reads its list.
independentRead = true;
if (parallel) describe("Independent desktop windows", { concurrency: 3 }, () => {
  for (const register of independent) register();
});
