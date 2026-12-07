// End-to-end journey for the desktop app the approved Packdeck plan asks for:
// every panel action, driven through the desktop window, its bridge and its engine process.
// Set PACKDECK_DESKTOP_EXE to drive a packaged app; otherwise it runs the built dist folder.
import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import fuses from "@electron/fuses";
import fuseConstants from "@electron/fuses/dist/constants.js";
import { chromium, type Browser, type Page } from "playwright-core";
import { openAccounts } from "../../src/accounts.ts";
import { engineFromEnv } from "../../src/engine.ts";

const desktop = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const fixtures = path.resolve(desktop, "..", "test", "fixtures");
const shots = process.env.PACKDECK_DESKTOP_SHOTS;
const windows = process.platform === "win32";
const packaged = process.env.PACKDECK_DESKTOP_EXE;

// The person's own Git configuration (signing, hooks, URL rewrites) must not reach the fixture or the app:
// every inherited GIT_ variable (a repository, inline -c settings, a template folder) is dropped,
// and global and system configuration are replaced by an empty file.
const inherited: NodeJS.ProcessEnv = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.toUpperCase().startsWith("GIT_")));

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
function scratch(root: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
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
    const home = path.join(root, name.toLowerCase());
    fs.mkdirSync(home, { recursive: true });
    fs.copyFileSync(path.join(fixtures, "settings", fixture), path.join(home, file));
    env[`PACKDECK_${name}_HOME`] = home;
  }
  for (const name of ["CLAUDE", "AGENTS", "GROK", "CODEX", "GEMINI", "CURSOR", "CURSOR_SYSTEM", "PI"]) {
    env[`PACKDECK_${name}_SKILLS`] = path.join(root, "skills", name.toLowerCase());
    fs.mkdirSync(env[`PACKDECK_${name}_SKILLS`]!, { recursive: true });
  }
  fs.cpSync(path.join(fixtures, "ub", "skills", "ub-mode"), path.join(root, "skills", "claude", "ub-mode"), { recursive: true });
  fs.cpSync(path.join(fixtures, "matt"), path.join(root, "matt"), { recursive: true });
  fs.writeFileSync(path.join(root, "matt", "skills", "tdd", "notes.md"), "Notes the reader loses\n");
  const repo = path.join(root, "ponytail");
  fs.cpSync(path.join(fixtures, "ponytail"), repo, { recursive: true });
  git(root, repo, "init", "-q", "-b", "main");
  git(root, repo, "add", ".");
  git(root, repo, "commit", "-q", "-m", "ponytail");
  Object.assign(env, { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: `url.${pathToFileURL(repo).href}.insteadOf`, GIT_CONFIG_VALUE_0: "https://github.com/example/ponytail.git" });
  return env;
}

// An app opened from the Finder or a menu gets a short PATH; the login shell has the user's.
// This login shell prints a greeting, as startup files can, and puts a logging git and
// disposable agent commands first on PATH. The git sleeps while the slow marker exists so the test can quit during a request.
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
  fs.writeFileSync(path.join(tools, "git"), `#!/bin/sh\necho "$1" >> '${root}/git.log'\n${stuckGit}\n[ -e '${root}/slow' ] && sleep 3\nexec '${realGit}' "$@"\n`, { mode: 0o755 });
  for (const agent of ["claude", "codex", "agy"]) {
    fs.writeFileSync(path.join(tools, agent), `#!/bin/sh\necho "${agent} $*" >> '${root}/agents.log'\n`, { mode: 0o755 });
  }
  const shell = path.join(root, "login-shell");
  // While the stalled-shell marker exists, startup does not finish and ignores SIGTERM.
  const stall = stuckWhile(path.join(root, "stall-shell"), path.join(root, "shell.pid"));
  fs.writeFileSync(shell, `#!/bin/sh\n${stall}\necho "Welcome back"\nPATH='${tools}':"$PATH" exec /bin/sh -c "$2"\n`, { mode: 0o755 });
  return { SHELL: shell };
}

async function freePort(): Promise<number> {
  const server = net.createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as net.AddressInfo;
  server.close();
  return port;
}

type App = { page: Page; process: ChildProcess; exited: Promise<unknown>; userData: string };

async function launch(t: import("node:test").TestContext, root: string, env: NodeJS.ProcessEnv): Promise<App> {
  const exe = process.env.PACKDECK_DESKTOP_EXE ?? (createRequire(import.meta.url)("electron") as string);
  const args = process.env.PACKDECK_DESKTOP_EXE ? [] : [desktop];
  const port = await freePort();
  // Its own Electron profile keeps the app's single-instance lock away from a Packdeck already open.
  const userData = path.join(root, "user-data");
  // An AppImage starts the app as a child of its own runtime, so the test stops the whole process group.
  const child = spawn(exe, [...args, `--user-data-dir=${userData}`, `--remote-debugging-port=${port}`], {
    env: { ...inherited, ...env },
    stdio: "ignore",
    detached: !windows,
  });
  const exited = child.exitCode === null ? once(child, "exit") : Promise.resolve();
  let browser: Browser | undefined;
  t.after(async () => {
    // A stuck git or stalled login shell ignores SIGTERM; without its marker it ends by itself, even when the test failed.
    for (const marker of ["hang", "stall-shell"]) fs.rmSync(path.join(root, marker), { force: true });
    await browser?.close().catch(() => undefined);
    if (child.exitCode === null && child.signalCode === null) {
      if (windows) child.kill();
      else process.kill(-child.pid!);
    }
    await exited;
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10 });
  });
  const endpoint = `http://127.0.0.1:${port}`;
  for (let tries = 0; ; tries++) {
    if (child.exitCode !== null) throw new Error(`Desktop app exited with ${child.exitCode}`);
    if (await fetch(`${endpoint}/json/version`).then(() => true, () => false)) break;
    if (tries === 300) throw new Error("Desktop app did not open its debugging port");
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  browser = await chromium.connectOverCDP(endpoint);
  const context = browser.contexts()[0];
  // The debugger can answer before the window has created or loaded its page.
  const page = context.pages()[0] ?? (await context.waitForEvent("page"));
  await page.waitForURL(/panel\.html$/);
  await page.waitForSelector("#content button");
  return { page, process: child, exited, userData };
}

async function shot(page: Page, name: string): Promise<void> {
  if (shots) await page.screenshot({ path: path.join(shots, `${name}.png`) });
}

// While a request runs the panel disables every button it draws; each view always draws one that is otherwise enabled.
async function idle(page: Page): Promise<void> {
  await page.waitForFunction(() => document.querySelector("#content button:not([disabled])") !== null);
}

async function errorText(page: Page): Promise<string> {
  await idle(page);
  return (await page.locator("#messages .error").innerText()).trim();
}

async function click(page: Page, name: string | RegExp): Promise<void> {
  await page.getByRole("button", { name, exact: typeof name === "string" }).click();
  await idle(page);
}

async function tab(page: Page, name: string): Promise<void> {
  if (name === "Library" || name === "Installed") {
    await page.getByRole("navigation", { name: "Packdeck sections" }).getByRole("button", { name: /^Skills/ }).click();
    const sub = name === "Library" ? "By Harness / Pack" : "All Skills";
    await page.getByRole("button", { name: sub, exact: true }).click();
    return;
  }
  await page.getByRole("navigation", { name: "Packdeck sections" }).getByRole("button", { name: new RegExp(`^${name}`) }).click();
}

async function addPack(page: Page, source: string): Promise<void> {
  if (!(await page.getByLabel("GitHub link or local folder").isVisible())) await page.click("#open-add");
  await page.getByLabel("GitHub link or local folder").fill(source);
  await click(page, "Add to library");
}

// The names in the list pane of Profiles or Library, and selecting one to show it in the detail pane.
async function rows(page: Page): Promise<string[]> {
  return page.locator(".list .row-main b").allInnerTexts();
}

async function select(page: Page, name: string): Promise<void> {
  await page.locator(".list .row-main", { has: page.locator("b", { hasText: new RegExp(`^${name.replace(/[/.]/g, "\\$&")}$`) }) }).click();
}

function plugins(settings: string): Record<string, boolean> {
  const enabled: Record<string, boolean> = JSON.parse(fs.readFileSync(settings, "utf8")).enabledPlugins ?? {};
  return Object.fromEntries(Object.entries(enabled).filter(([id]) => id.endsWith("@packdeck")));
}

// A profile's switch appears in its list row and, once selected, in the detail pane; the row's is read and pressed.
function profileSwitch(page: Page, name: string) {
  return page.locator(".list").getByRole("switch", { name: `Switch ${name}` });
}

async function on(page: Page, name: string): Promise<boolean> {
  return (await page.locator(".list, .inspector-drawer, .settings").getByRole("switch", { name }).getAttribute("aria-checked")) === "true";
}

test("desktop window drives every panel action through the shared engine", { timeout: 180_000 }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-desktop-"));
  const env = scratch(root);
  const claude = path.join(root, "claude", "settings.json");
  const original = fs.readFileSync(claude, "utf8");
  const { page, userData } = await launch(t, root, env);
  assert.ok(fs.existsSync(userData), "the app uses the test's own Electron profile");
  // The empty notice area is a live region; it stays in the page so assistive technology announces the first notice.
  assert.equal(await page.locator("#messages").innerHTML(), "");
  assert.notEqual(await page.locator("#messages").evaluate((node) => getComputedStyle(node).display), "none");

  // The page gets the request bridge and nothing of Node.
  assert.deepEqual(await page.evaluate(() => [typeof (globalThis as any).require, typeof (globalThis as any).process, typeof (window as any).packdeckRequest]), ["undefined", "undefined", "function"]);
  assert.equal(await page.evaluate(() => window.open("https://example.com") === null), true);
  await assert.rejects(page.evaluate(() => (window as any).packdeckRequest("packdeck.nothing")), /Unknown Packdeck request: packdeck\.nothing/);

  // Errors reach the panel: the panel's own check, and the engine's message without Electron's wording.
  await page.getByRole("button", { name: "Create first profile" }).click();
  await click(page, "Create");
  assert.equal(await errorText(page), "Enter a profile name.");
  await addPack(page, path.join(root, "missing-folder"));
  assert.doesNotMatch(await errorText(page), /^$|Error invoking remote method/);

  // Library: a local folder, a GitHub pack, and installed skills from a scan.
  await addPack(page, path.join(root, "matt"));
  assert.equal(await page.locator("#messages .error").count(), 0, await page.locator("#messages").innerText());
  await addPack(page, "https://github.com/example/ponytail");
  assert.equal(await page.locator("#messages .error").count(), 0, await page.locator("#messages").innerText());
  await click(page, "Scan installed agent skills");
  const library = await rows(page);
  for (const pack of ["matt", "example/ponytail", "Claude Code"]) assert.ok(library.includes(pack), `${pack} is in the library: ${library}`);
  // Part 1: no purple left stripe on selected row, harness SVG icon present, no Installed badge, Ctrl zoom + Settings Display
  const selectedBoxShadow = await page.locator(".list li.selected").evaluate((el) => getComputedStyle(el).boxShadow);
  assert.equal(selectedBoxShadow, "none", "selected row has no purple inset border");
  assert.equal(await page.locator('.list [data-focus-key="pack:installed:claude"] svg').count(), 1, "Claude Code row has harness SVG icon");
  assert.equal(await page.locator('.list [data-slot="badge"]', { hasText: "Installed" }).count(), 0, "no redundant Installed badge");
  assert.equal(await page.locator('#nav [data-focus-key="nav:skills"] .count').innerText(), "4");
  await tab(page, "Installed");
  assert.match(await page.locator("#content").innerText(), /ub-mode/);
  await page.getByRole("button", { name: "Toggle ub-mode for Claude: currently Claude on" }).click();
  await page.waitForFunction(() => !document.getElementById("app")?.getAttribute("aria-busy") || document.getElementById("app")?.getAttribute("aria-busy") === "false");
  assert.ok(await page.getByRole("button", { name: "Toggle ub-mode for Claude: currently Claude off" }).isVisible());
  await page.getByRole("button", { name: "Toggle ub-mode for Claude: currently Claude off" }).click();
  await page.waitForFunction(() => !document.getElementById("app")?.getAttribute("aria-busy") || document.getElementById("app")?.getAttribute("aria-busy") === "false");
  assert.ok(await page.getByRole("button", { name: "Toggle ub-mode for Claude: currently Claude on" }).isVisible());
  await tab(page, "Library");
  if (!windows) assert.match(fs.readFileSync(path.join(root, "git.log"), "utf8"), /clone/, "the engine found git on the login shell's PATH");

  // Profiles: a single skill in one, a whole pack in another, each with its own switch.
  await tab(page, "Profiles");
  for (const name of ["Daily", "Review"]) {
    if (!(await page.getByLabel("New profile name").isVisible())) await page.getByRole("button", { name: "New profile", exact: true }).click();
    await page.getByLabel("New profile name").fill(name);
    await click(page, "Create");
  }
  await tab(page, "Library");
  await select(page, "matt");
  await page.getByLabel("Profile to add to").selectOption("Daily");
  await click(page, "Add tdd to Daily");
  await select(page, "example/ponytail");
  await page.getByLabel("Profile to add to").selectOption("Review");
  await click(page, "Add whole pack to Review");
  await tab(page, "Profiles");
  await select(page, "Daily");
  assert.match(await page.locator(".detail").innerText(), /SINGLE SKILLS\ntdd\s*matt/i);
  await select(page, "Review");
  assert.match(await page.locator(".detail").innerText(), /WHOLE PACKS\nexample\/ponytail/i);

  // Each profile is its own Claude Code plugin; its switch sets only its own entry.
  assert.deepEqual(plugins(claude), {}, "the fixture starts with no Packdeck plugins");
  await profileSwitch(page, "Daily").click();
  await idle(page);
  await profileSwitch(page, "Review").click();
  await idle(page);
  assert.equal(await page.locator("[data-slot=packdeck-brand] [data-slot=badge]").innerText(), "2 on");
  assert.deepEqual(plugins(claude), { "pd-daily@packdeck": true, "pd-review@packdeck": true });
  await profileSwitch(page, "Daily").click();
  await idle(page);
  assert.deepEqual([await on(page, "Switch Daily"), await on(page, "Switch Review")], [false, true]);
  assert.equal(await page.locator("[data-slot=packdeck-brand] [data-slot=badge]").innerText(), "1 on");
  assert.deepEqual(plugins(claude), { "pd-daily@packdeck": false, "pd-review@packdeck": true }, "Review stays on with Daily off");
  await shot(page, "profiles-review-on");

  // Removing the whole pack from Review takes its skill out of Review's plugin and leaves Daily's alone.
  const reviewSkills = path.join(root, "packdeck", "generated", "marketplace", "plugins", "pd-review", "skills");
  const dailySkills = path.join(root, "packdeck", "generated", "marketplace", "plugins", "pd-daily", "skills");
  assert.deepEqual(fs.readdirSync(reviewSkills), ["ponytail"]);
  await click(page, "Remove example/ponytail from Review");
  assert.match(await page.locator(".detail").innerText(), /No packs or skills in this profile yet/);
  assert.deepEqual(fs.readdirSync(reviewSkills), []);
  assert.deepEqual(fs.readdirSync(dailySkills), ["tdd"]);
  assert.deepEqual(plugins(claude), { "pd-daily@packdeck": false, "pd-review@packdeck": true });

  // Reader: a skill's files, and the engine's error for a file gone from the library.
  await tab(page, "Library");
  await select(page, "matt");
  await page.locator(".detail").getByRole("button", { name: "tdd", exact: true }).click();
  await idle(page);
  assert.equal(await page.locator(".document h1").innerText(), "Test-Driven Development");
  await shot(page, "reader-skill");
  const copied = fs.readdirSync(path.join(root, "packdeck", "library"), { recursive: true, encoding: "utf8" }).find((file) => file.endsWith("notes.md"))!;
  fs.rmSync(path.join(root, "packdeck", "library", copied));
  await page.getByRole("tab", { name: "Files" }).click();
  await click(page, "notes.md");
  assert.equal(await errorText(page), "no file notes.md");
  await page.locator(".inspector-drawer").getByRole("switch", { name: "Switch tdd" }).click();
  await idle(page);
  assert.equal(await on(page, "Switch tdd"), false);
  await page.getByRole("button", { name: "Close inspector" }).click();

  // Settings: the single-skill setting, fingerprints, and restore.
  await tab(page, "Settings");
  await page.getByRole("switch", { name: "Single-skill plugin takeover" }).click();
  await idle(page);
  assert.equal(await on(page, "Single-skill plugin takeover"), true);
  await click(page, "Inspect skill fingerprints");
  assert.notEqual(await page.locator(".fingerprints").innerText(), "");
  await tab(page, "Profiles");
  await profileSwitch(page, "Daily").click();
  await idle(page);
  assert.notEqual(fs.readFileSync(claude, "utf8"), original);
  await tab(page, "Settings");
  await click(page, "Restore settings");
  await click(page, "Confirm restore");
  assert.equal(await page.locator("[data-slot=packdeck-brand] [data-slot=badge]").innerText(), "All off");
  assert.match(await page.locator("#messages .info").innerText(), /Claude Code\s+\/reload-plugins/, "restore says which agents to reload");
  assert.equal(fs.readFileSync(claude, "utf8"), original, "restore puts Claude Code's settings back");
  await shot(page, "after-restore");

  // A pack leaves the library once no profile holds it.
  await tab(page, "Profiles");
  await select(page, "Daily");
  await click(page, "Remove tdd from Daily");
  await tab(page, "Library");
  await select(page, "matt");
  await page.locator(".detail").getByRole("button", { name: "Remove pack" }).click();
  await click(page, "Confirm remove");
  assert.ok(!(await rows(page)).includes("matt"));
});

// The reader shows a Markdown file rendered or as its raw text, and Copy puts that exact text on the clipboard. The
// clipboard is the system's, so its check runs only on Linux with an X display of the test's own named in
// PACKDECK_TEST_DISPLAY (such as a scratch Xvfb). The platform guard keeps a display variable left over on Windows or
// macOS from writing to the person's real clipboard.
const testDisplay = process.platform === "linux" ? process.env.PACKDECK_TEST_DISPLAY : undefined;
test("the reader shows a file rendered and raw, and Copy copies its exact text", { timeout: 90_000 }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-desktop-"));
  const env = { ...scratch(root), ...(testDisplay ? { DISPLAY: testDisplay, WAYLAND_DISPLAY: "" } : {}) };
  const { page } = await launch(t, root, env);
  const file = fs.readFileSync(path.join(root, "matt", "skills", "tdd", "SKILL.md"), "utf8");
  await addPack(page, path.join(root, "matt"));
  await tab(page, "Library");
  await select(page, "matt");
  await page.locator(".detail").getByRole("button", { name: "tdd", exact: true }).click();
  await idle(page);
  const document = page.locator(".doc-scroll .document");
  await assert.doesNotReject(document.getByRole("heading", { name: "Test-Driven Development" }).waitFor());
  assert.equal(await document.locator("pre").count(), 0, "rendered Markdown shows no raw text");
  await page.getByRole("tab", { name: "Raw" }).click();
  assert.equal(await document.locator("pre.raw").textContent(), file);
  if (testDisplay) {
    await page.bringToFront();
    await click(page, "Copy");
    assert.match(await page.locator("#messages").innerText(), /Copied/);
    // A paste into a field of the test's own reads the clipboard back the way a person would.
    await page.evaluate(() => { const box = document.createElement("textarea"); box.id = "paste-check"; document.body.append(box); box.focus(); });
    await page.keyboard.press("Control+V");
    assert.equal(await page.locator("#paste-check").inputValue(), file, "the pasted text is the file's exact text");
    t.diagnostic(`Copy's clipboard check passed on X display ${testDisplay}`);
  } else {
    t.diagnostic("Copy's clipboard check skipped: it runs only on Linux with an X display of its own in PACKDECK_TEST_DISPLAY");
  }
  await page.getByRole("tab", { name: "Rendered" }).click();
  await assert.doesNotReject(document.getByRole("heading", { name: "Test-Driven Development" }).waitFor());
  assert.equal(await document.locator("pre").count(), 0, "Rendered after Raw shows no raw text");
});

test("the window loads only the panel's own files and refuses navigation", { timeout: 60_000 }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-desktop-"));
  let hits = 0;
  const server = http.createServer((_request, response) => { hits++; response.end("<title>elsewhere</title>"); }).listen(0, "127.0.0.1");
  t.after(() => server.close());
  await once(server, "listening");
  const elsewhere = `http://127.0.0.1:${(server.address() as net.AddressInfo).port}/`;
  const { page } = await launch(t, root, scratch(root));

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

async function until(what: string, deadline: number, done: () => boolean): Promise<void> {
  while (!done()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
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

// The Electron main process, read from the debugger, since a packaged AppImage runs it as a child.
async function mainPid(app: App): Promise<number> {
  const cdp = await app.page.context().browser()!.newBrowserCDPSession();
  const { processInfo } = (await cdp.send("SystemInfo.getProcessInfo")) as { processInfo: Array<{ type: string; id: number }> };
  return processInfo.find((info) => info.type === "browser")!.id;
}

// Starts a GitHub-backed add with git in the given mode, then asks the app to quit while git runs.
// SIGTERM asks Electron to quit the same way the app menu's Quit does, so it runs the before-quit wait.
async function quitDuringGit(t: import("node:test").TestContext, mode: "slow" | "hang", env: NodeJS.ProcessEnv = {}): Promise<string> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-desktop-"));
  const app = await launch(t, root, { ...scratch(root), ...env });
  const main = await mainPid(app);
  fs.writeFileSync(path.join(root, mode), "");
  const added = app.page.evaluate(() => (window as any).packdeckRequest("packdeck.add", { source: "https://github.com/example/ponytail", folders: [] })).catch(() => undefined);
  await until("the engine to start git", Date.now() + 20_000, () => fs.existsSync(path.join(root, "git.log")) || app.process.exitCode !== null);
  assert.equal(app.process.exitCode, null, "the app was still open when git started");
  process.kill(main, "SIGTERM");
  await until("the app to quit", Date.now() + 30_000, () => !alive(main));
  await added;
  return root;
}

function savedPonytail(root: string): boolean {
  const library = path.join(root, "packdeck", "library");
  return fs.existsSync(library) && fs.readdirSync(library, { recursive: true, encoding: "utf8" }).some((file) => file.endsWith(path.join("ponytail", "SKILL.md")));
}

test("quitting waits for a request already sent", { skip: windows && "the slow git comes from the login shell, which is for macOS and Linux", timeout: 60_000 }, async (t) => {
  const root = await quitDuringGit(t, "slow");
  assert.ok(savedPonytail(root), "the pack finished saving before the app quit");
});

// A stuck command must not keep the app open: the engine kills it at its time limit even though it ignores SIGTERM,
// the request fails, and the app then quits.
test("quitting during a stuck git command ends at the command's time limit", { skip: windows && "the stuck git comes from the login shell, which is for macOS and Linux", timeout: 60_000 }, async (t) => {
  const root = await quitDuringGit(t, "hang", { PACKDECK_COMMAND_TIMEOUT_MS: "3000" });
  assert.equal(alive(recordedPid(root, "git.pid")), false, "the stuck git was killed");
  assert.equal(savedPonytail(root), false, "the failed add saved nothing");
});

// Requests wait for the login-shell PATH lookup, so a shell whose startup stalls must not hold the panel or the quit.
test("a stalled login shell gives way at its deadline and the app still quits", { skip: windows && "the login shell is for macOS and Linux", timeout: 60_000 }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-desktop-"));
  const env = scratch(root);
  fs.writeFileSync(path.join(root, "stall-shell"), "");
  const app = await launch(t, root, env);
  await addPack(app.page, path.join(root, "matt"));
  assert.equal(await app.page.locator("#messages .error").count(), 0, await app.page.locator("#messages").innerText());
  assert.ok((await rows(app.page)).includes("matt"));
  assert.equal(alive(recordedPid(root, "shell.pid")), false, "the stalled shell was stopped at the deadline");
  const main = await mainPid(app);
  process.kill(main, "SIGTERM");
  await until("the app to quit", Date.now() + 30_000, () => !alive(main));
});

// A Finder or menu launch gives the app a short PATH; git and the agents' commands come from the login shell.
test("with a short inherited PATH the app finds git and agent commands through the login shell", { skip: windows && "the login shell is for macOS and Linux", timeout: 120_000 }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-desktop-"));
  const env = { ...scratch(root), PATH: "/usr/bin:/bin", PACKDECK_REGISTER_CLI: undefined };
  const { page } = await launch(t, root, env);
  await addPack(page, "https://github.com/example/ponytail");
  assert.equal(await page.locator("#messages .error").count(), 0, await page.locator("#messages").innerText());
  await tab(page, "Profiles");
  await page.getByRole("button", { name: "Create first profile" }).click();
  await page.getByLabel("New profile name").fill("Daily");
  await click(page, "Create");
  await tab(page, "Library");
  await select(page, "example/ponytail");
  await page.getByLabel("Profile to add to").selectOption("Daily");
  await click(page, "Add whole pack to Daily");
  assert.equal(await page.getByRole("button", { name: "Whole pack added to Daily" }).count(), 1, "the pack is in Daily before Daily is switched on");
  await tab(page, "Profiles");
  await profileSwitch(page, "Daily").click();
  await idle(page);
  assert.equal(await page.locator("#messages .error").count(), 0, await page.locator("#messages").innerText());
  // The stand-in codex reports an install but leaves no copy, so the engine warns; that warning is not a reload step.
  assert.equal(await page.locator("#messages .notice.info .chip").count(), 3, await page.locator("#messages").innerText());
  assert.match(await page.locator("#messages .notice:not(.info):not(.warn):not(.error)").innerText(), /Codex: (installed|reported installing) pd-daily/);
  assert.match(fs.readFileSync(path.join(root, "git.log"), "utf8"), /clone/);
  const agents = fs.readFileSync(path.join(root, "agents.log"), "utf8");
  assert.match(agents, /^claude plugin marketplace add /m);
  assert.match(agents, /^codex plugin add pd-daily@packdeck$/m);
  assert.match(agents, /^agy plugin install /m);
});

test("a refused command time limit shows its reason in the panel", { timeout: 60_000 }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-desktop-"));
  const { page } = await launch(t, root, { ...scratch(root), PACKDECK_COMMAND_TIMEOUT_MS: "5m" });
  assert.equal(await errorText(page), "PACKDECK_COMMAND_TIMEOUT_MS must be a whole number of milliseconds above zero");
});

// Intent: the AI runner's plan: a Send can be cancelled, and quitting stops it and applies nothing. The Send
// here waits for its sign-in's refresh, held by this test process, with no network call, so without the stop
// the quit would wait for the lock's own one-minute limit. Its claim on the lock is gone after the quit, so the
// engine finished its own cleanup before it was stopped.
test("quitting during a running Send stops it at once and applies nothing", { timeout: 120_000 }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-desktop-"));
  const env = { ...scratch(root), PACKDECK_ACCOUNTS_HOME: path.join(root, "accounts") };
  const engine = engineFromEnv({ ...inherited, ...env });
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
  const app = await launch(t, root, env);
  const main = await mainPid(app);
  const sending = app.page.evaluate(([id, sha256]) => (window as any).packdeckRequest("packdeck.send", { id, agent: "codex", request: sha256, text: "Only testing skills" }), [mix.id, shown.sha256!]).catch(() => undefined);
  // The Send's own claim on the lock, waiting beside the test's, shows it reached the refresh.
  await until("the Send to wait for the sign-in's lock", Date.now() + 20_000, () => fs.readdirSync(env.PACKDECK_ACCOUNTS_HOME!).some((name) => name.startsWith(".codex-claim-")));
  await quitWithin(app, main, 30_000);
  await sending;
  assert.deepEqual(fs.readdirSync(env.PACKDECK_ACCOUNTS_HOME!).filter((name) => name.startsWith(".codex-")), []);
  assert.equal(engine.inspectDraft(mix.id).selection, null);
  assert.equal(JSON.parse(fs.readFileSync(path.join(lock, "owner.json"), "utf8")).token, "held-by-the-test");
  assert.equal(accounts.read("codex")!.refresh, "expired-refresh");
});

// Intent: the AI runner's plan: a sign-in can be cancelled, and quitting stops it at once, also when the panel
// has asked for no answer since it showed the link, so no request of the panel's keeps the quit waiting. The
// ChatGPT return address was free before the app started and answers once the sign-in starts, so Packdeck
// opened it; after the quit nothing answers there. That the quit waits for the engine's acknowledgement is
// owned by test/desktop-requests.test.ts.
test("quitting during a sign-in the panel is not waiting on stops it at once, closes its return address and saves nothing", { timeout: 120_000 }, async (t) => {
  if (await answers(1455)) return t.skip("another program holds the ChatGPT return port 1455");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-desktop-"));
  const env = { ...scratch(root), PACKDECK_ACCOUNTS_HOME: path.join(root, "accounts") };
  const app = await launch(t, root, env);
  const main = await mainPid(app);
  const started = await app.page.evaluate(() => (window as any).packdeckRequest("packdeck.account.connect", { route: "codex" }));
  assert.match(started.event.url, /^https:\/\/auth\.openai\.com\/oauth\/authorize\?/);
  assert.equal(started.portBusy, false);
  assert.equal(await answers(1455), true, "the sign-in opened its return address");
  await quitWithin(app, main, 30_000);
  assert.equal(await answers(1455), false, "the return address closed with the quit");
  assert.equal(fs.existsSync(path.join(env.PACKDECK_ACCOUNTS_HOME!, "codex.json")), false);
});

// Whether something accepts a connection on a local TCP port.
async function answers(port: number): Promise<boolean> {
  const socket = net.connect(port, "127.0.0.1");
  // once() rejects when the socket reports an error first, as a refused connection does.
  const result = await once(socket, "connect").then(() => true, () => false);
  socket.destroy();
  return result;
}

// Quits as each system's Quit does: closing the last window on Windows, and on macOS and Linux the SIGTERM
// Electron treats as its menu's Quit, since closing the window does not quit on macOS. Packdeck stops its AI
// work within two seconds, but Electron's own shutdown after that took up to 15 seconds on a busy Windows PC,
// so the bound tells a quit at once apart from one held for the sign-in lock's 60-second wait.
async function quitWithin(app: App, main: number, ms: number): Promise<void> {
  assert.equal(alive(main), true, "the app was running when asked to quit");
  const askedAt = Date.now();
  if (windows) app.page.evaluate(() => window.close()).catch(() => undefined);
  else process.kill(main, "SIGTERM");
  await until("the app to quit", Date.now() + 50_000, () => !alive(main));
  assert.ok(Date.now() - askedAt < ms, `quit took ${Date.now() - askedAt} ms`);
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

// Intent: PACK-81 Part 1 — Settings Display zoom controls clamp between 75% and 150%, step on 10% grid, show HUD pill, and persist across restart.
test("Settings Display zoom controls clamp between 75% and 150%, step on 10% grid, and persist across restart", { timeout: 60_000 }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-desktop-zoom-"));
  const env = scratch(root);
  const app1 = await launch(t, root, env);
  const { page } = app1;
  const waitZoom = async (expected: number) => {
    await page.waitForFunction(
      async (target) => (await (window as any).packdeckZoom.get()) === target,
      expected,
      { timeout: 5000 },
    );
  };

  await tab(page, "Settings");
  assert.equal(await page.evaluate(() => (window as any).packdeckZoom.get()), 1);
  await page.getByRole("button", { name: "Zoom in" }).click();
  await page.waitForSelector('[data-testid="zoom-hud"]');
  assert.equal(await page.locator('[data-testid="zoom-hud"]').innerText(), "110%");
  await waitZoom(1.1);

  for (let i = 0; i < 4; i += 1) await page.getByRole("button", { name: "Zoom in" }).click();
  await waitZoom(1.5);
  await page.waitForFunction(() => document.querySelector('button[aria-label="Reset zoom"]')?.textContent === "150%", { timeout: 5000 });
  assert.equal(await page.getByRole("button", { name: "Reset zoom" }).innerText(), "150%");
  assert.equal(await page.getByRole("button", { name: "Zoom in" }).isDisabled(), true);

  await page.getByRole("button", { name: "Zoom out" }).click();
  await waitZoom(1.4);
  await page.getByRole("button", { name: "Reset zoom" }).click();
  await waitZoom(1);
  for (let i = 0; i < 3; i += 1) await page.getByRole("button", { name: "Zoom out" }).click();
  await waitZoom(0.75);
  await page.waitForFunction(() => document.querySelector('button[aria-label="Reset zoom"]')?.textContent === "75%", { timeout: 5000 });
  assert.equal(await page.getByRole("button", { name: "Zoom out" }).isDisabled(), true);

  await page.getByRole("button", { name: "Zoom in" }).click();
  await waitZoom(0.8);
  await page.getByRole("button", { name: "Zoom in" }).click();
  await waitZoom(0.9);
  await page.getByRole("button", { name: "Zoom in" }).click();
  await waitZoom(1);
  await page.getByRole("button", { name: "Zoom in" }).click();
  await waitZoom(1.1);

  await quitWithin(app1, await mainPid(app1), 30_000);

  const app2 = await launch(t, root, env);
  assert.equal(await app2.page.evaluate(() => (window as any).packdeckZoom.get()), 1.1);
  await tab(app2.page, "Settings");
  await app2.page.getByRole("button", { name: "Reset zoom" }).click();
  await app2.page.waitForFunction(async () => (await (window as any).packdeckZoom.get()) === 1, { timeout: 5000 });
  await quitWithin(app2, await mainPid(app2), 30_000);
});

test("unified Skills hub persists tags across restart, renders Inspector drawer, Quick Profile Pills, batch toolbar, and Ctrl+K palette", { timeout: 120_000 }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-desktop-hub-"));
  const env = scratch(root);
  const app1 = await launch(t, root, env);
  const { page } = app1;

  await addPack(page, path.join(root, "matt"));
  await click(page, "Scan installed agent skills");
  await tab(page, "Profiles");
  for (const name of ["Daily", "Review"]) {
    if (!(await page.getByLabel("New profile name").isVisible())) await page.getByRole("button", { name: "New profile", exact: true }).click();
    await page.getByLabel("New profile name").fill(name);
    await click(page, "Create");
    await idle(page);
  }
  await tab(page, "Library");
  await select(page, "matt");
  await page.getByLabel("Profile to add to").selectOption("Daily");
  await click(page, "Add whole pack to Daily");
  await page.getByLabel("Profile to add to").selectOption("Review");
  await click(page, "Add whole pack to Review");

  await tab(page, "Installed");
  // Quick Profile Pills toggle both on -> clash badge appears
  await page.locator('[data-focus-key="quick-profile:Daily"]').click();
  await idle(page);
  await page.locator('[data-focus-key="quick-profile:Review"]').click();
  await idle(page);
  assert.match(await page.locator('[data-focus-key="quick-profile:Daily"]').innerText(), /clash/);

  // Card Grid -> Compact List -> Card Grid
  assert.ok((await page.locator(".skill-card").count()) >= 3);
  await shot(page, "skills-hub-grid");
  await page.getByRole("button", { name: "Compact List" }).click();
  assert.equal(await page.locator(".skill-card").count(), 0);
  assert.ok((await page.locator("tr[data-skill-key]").count()) >= 3);
  await page.getByRole("button", { name: "Card Grid" }).click();

  // Search + slide-over Inspector drawer across all 5 tabs
  await page.locator("#skills-search").fill("ub-mode");
  assert.equal(await page.locator(".skill-card").count(), 1);
  await page.locator('.skill-card button[data-focus-key^="skill-inspect:"]').first().click();
  await idle(page);
  assert.ok(await page.locator(".inspector-drawer").isVisible());
  await page.getByRole("tab", { name: "Raw" }).click();
  await page.getByRole("tab", { name: "Files" }).click();
  await page.getByRole("tab", { name: "Agents & Security" }).click();
  await page.getByRole("tab", { name: "Tags" }).click();
  await page.getByLabel("Add tag").fill("workflow");
  await click(page, "Add tag");
  await shot(page, "skills-hub-inspector-tags");
  await page.getByRole("button", { name: "Close inspector" }).click();
  assert.equal(await page.locator(".inspector-drawer").count(), 0);
  assert.equal(await page.locator("#skills-search").inputValue(), "ub-mode");
  await page.locator("#skills-search").fill("");

  // Multi-select batch toolbar: tag, disable, enable, add-to-profile (all asserted)
  const boxes = page.locator('.skill-card [role="checkbox"]');
  await boxes.nth(0).click();
  await boxes.nth(1).click();
  assert.match(await page.locator(".batch-toolbar").innerText(), /2 selected/);
  await page.getByLabel("Batch tag").fill("batch-e2e");
  await page.locator(".batch-toolbar").getByRole("button", { name: "Add tag" }).click();
  await idle(page);
  await page.locator(".batch-toolbar").getByRole("button", { name: "Disable" }).click();
  await idle(page);
  assert.equal(await page.locator('.skill-card button[role="switch"]').nth(0).getAttribute("aria-checked"), "false", "batch Disable turns first selected skill off");
  await page.locator(".batch-toolbar").getByRole("button", { name: "Enable" }).click();
  await idle(page);
  assert.equal(await page.locator('.skill-card button[role="switch"]').nth(0).getAttribute("aria-checked"), "true", "batch Enable turns first selected skill back on");
  await page.locator(".batch-toolbar").getByLabel("Target profile for batch add").selectOption("Daily");
  await page.locator(".batch-toolbar").getByRole("button", { name: "Add to profile" }).click();
  await idle(page);
  assert.equal(await page.locator("#messages .error").count(), 0, "batch Add to profile succeeds");
  await page.locator(".batch-toolbar").getByRole("button", { name: "Clear" }).click();

  // Toggle per-agent badge directly on card & test Escape in Inspector + Ctrl+K over open drawer
  const claudeBadge = page.locator('.skill-card button[aria-label^="Toggle ub-mode for Claude"]').first();
  await claudeBadge.click();
  await idle(page);
  assert.match((await claudeBadge.getAttribute("aria-label")) ?? "", /Claude off/);
  await claudeBadge.click();
  await idle(page);
  assert.match((await claudeBadge.getAttribute("aria-label")) ?? "", /Claude on/);

  await page.locator('.skill-card button[data-focus-key^="skill-inspect:"]').first().click();
  await idle(page);
  assert.ok(await page.locator(".inspector-drawer").isVisible());
  await page.keyboard.press("Control+k");
  assert.ok(await page.locator(".command-palette").isVisible());
  await page.keyboard.press("Escape");
  assert.equal(await page.locator(".command-palette").count(), 0, "Escape closes Command Palette first");
  assert.ok(await page.locator(".inspector-drawer").isVisible(), "Inspector stays open when palette closes");
  await page.keyboard.press("Escape");
  assert.equal(await page.locator(".inspector-drawer").count(), 0, "Escape closes Inspector drawer");

  // Verify tags.json on disk and persistence across restart
  const tagsFile = path.join(root, "packdeck", "tags.json");
  assert.ok(fs.existsSync(tagsFile), "tags.json is written to disk");
  const savedTags = JSON.parse(fs.readFileSync(tagsFile, "utf8"));
  assert.ok(Object.values(savedTags).some((arr: any) => Array.isArray(arr) && arr.includes("workflow")));
  assert.ok(Object.values(savedTags).some((arr: any) => Array.isArray(arr) && arr.includes("batch-e2e")), "batch-e2e tag persisted");

  // Ctrl+K Command Palette
  await page.keyboard.press("Control+k");
  assert.ok(await page.locator(".command-palette").isVisible());
  await shot(page, "skills-hub-command-palette");
  await page.getByLabel("Command palette search").fill("By Harness");
  await page.keyboard.press("Enter");
  assert.equal(await page.locator(".command-palette").count(), 0);
  assert.ok(await page.locator(".list").isVisible());

  await quitWithin(app1, await mainPid(app1), 30_000);

  // Restart and confirm tags survived
  const app2 = await launch(t, root, env);
  await tab(app2.page, "Installed");
  assert.ok(await app2.page.locator('[data-focus-key="skills-tag:workflow"]').isVisible());
  await app2.page.locator('[data-focus-key="skills-tag:workflow"]').click();
  assert.equal(await app2.page.locator(".skill-card").count(), 1);
  await quitWithin(app2, await mainPid(app2), 30_000);
});
