// End-to-end journey for the desktop app the approved Packdeck plan asks for:
// the Orca panel's actions, driven through the desktop window, its bridge and its engine process.
// Set PACKDECK_DESKTOP_EXE to drive a packaged app; otherwise it runs the built dist folder.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import net from "node:net";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { chromium, type Browser, type Page } from "playwright-core";

const desktop = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const fixtures = path.resolve(desktop, "..", "test", "fixtures");
const shots = process.env.PACKDECK_DESKTOP_SHOTS;

function scratchHomes(root: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { PACKDECK_REGISTER_CLI: "0", PACKDECK_HOME: path.join(root, "packdeck") };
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
  for (const name of ["CLAUDE", "AGENTS", "GROK", "CODEX", "GEMINI"]) {
    env[`PACKDECK_${name}_SKILLS`] = path.join(root, "skills", name.toLowerCase());
    fs.mkdirSync(env[`PACKDECK_${name}_SKILLS`]!, { recursive: true });
  }
  return env;
}

async function freePort(): Promise<number> {
  const server = net.createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as net.AddressInfo;
  server.close();
  return port;
}

async function launch(t: import("node:test").TestContext, root: string): Promise<Page> {
  const exe = process.env.PACKDECK_DESKTOP_EXE ?? (createRequire(import.meta.url)("electron") as string);
  const args = process.env.PACKDECK_DESKTOP_EXE ? [] : [desktop];
  const port = await freePort();
  // An AppImage starts the app as a child of its own runtime, so the test stops the whole process group.
  const app = spawn(exe, [...args, `--remote-debugging-port=${port}`], {
    env: { ...process.env, ...scratchHomes(root) },
    stdio: "ignore",
    detached: process.platform !== "win32",
  });
  let browser: Browser | undefined;
  t.after(async () => {
    await browser?.close();
    if (process.platform === "win32") app.kill();
    else process.kill(-app.pid!);
    fs.rmSync(root, { recursive: true, force: true });
  });
  const endpoint = `http://127.0.0.1:${port}`;
  for (let tries = 0; ; tries++) {
    if (app.exitCode !== null) throw new Error(`Desktop app exited with ${app.exitCode}`);
    if (await fetch(`${endpoint}/json/version`).then(() => true, () => false)) break;
    if (tries === 300) throw new Error("Desktop app did not open its debugging port");
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  browser = await chromium.connectOverCDP(endpoint);
  const context = browser.contexts()[0];
  // The debugger can answer before the window has created or loaded its page.
  const page = context.pages()[0] ?? (await context.waitForEvent("page"));
  await page.waitForURL(/panel\.html$/);
  await page.waitForSelector("#profiles");
  return page;
}

async function shot(page: Page, name: string): Promise<void> {
  if (shots) await page.screenshot({ path: path.join(shots, `${name}.png`) });
}

async function message(page: Page): Promise<string> {
  await page.waitForFunction(() => !document.querySelector("#refresh")!.hasAttribute("disabled"));
  return page.locator("#messages").innerText();
}

test("desktop window drives every panel action through the shared engine", { timeout: 120_000 }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-desktop-"));
  const page = await launch(t, root);

  // The page gets the request bridge and nothing of Node.
  assert.deepEqual(await page.evaluate(() => [typeof (globalThis as any).require, typeof (globalThis as any).process, Object.keys((window as any).orca.plugin)]), ["undefined", "undefined", ["request"]]);
  assert.equal(await page.evaluate(() => window.open("https://example.com") === null), true);
  await assert.rejects(page.evaluate(() => (window as any).orca.plugin.request("packdeck.nothing")), /Unknown Packdeck request: packdeck\.nothing/);

  // An engine error reaches the panel as the engine's own message.
  await page.fill("#source", path.join(root, "missing-folder"));
  await page.click("#add-pack");
  assert.doesNotMatch(await message(page), /^$|Error invoking remote method/);
  assert.equal(await page.locator("#messages .error").count(), 1);

  await page.fill("#source", path.join(fixtures, "matt"));
  await page.click("#add-pack");
  await message(page);
  assert.equal(await page.inputValue("#pack"), "matt");
  await page.click("#scan");
  await message(page);

  await page.fill("#profile-name", "Daily mix");
  await page.click("#create-profile");
  await message(page);
  await page.selectOption("#skill", "tdd");
  await page.waitForSelector("#file");
  await page.click("#add-skill");
  await message(page);
  assert.match(await page.locator("#members").innerText(), /tdd · matt/);

  const claude = path.join(root, "claude", "settings.json");
  const before = fs.readFileSync(claude, "utf8");
  await page.getByLabel("Enable Daily mix").check();
  await message(page);
  assert.equal(await page.getByLabel("Enable Daily mix").isChecked(), true);
  assert.notEqual(fs.readFileSync(claude, "utf8"), before);

  await page.selectOption("#file", "SKILL.md");
  await page.waitForSelector("#reader pre");
  assert.equal((await page.locator("#reader pre").innerText()).trim(), fs.readFileSync(path.join(fixtures, "matt", "skills", "tdd", "SKILL.md"), "utf8").trim());
  await shot(page, "profile-on-reading-skill");

  await page.getByLabel("Enable tdd").uncheck();
  await message(page);
  assert.equal(await page.getByLabel("Enable tdd").isChecked(), false);

  await page.click("summary");
  await page.getByLabel("Switch installed plugins for individual skills").check();
  await message(page);
  assert.equal(await page.getByLabel("Switch installed plugins for individual skills").isChecked(), true);
  await page.click("#fingerprint");
  await message(page);
  assert.notEqual(await page.locator("#fingerprints").innerText(), "");
  await page.click("#restore");
  await message(page);
  assert.equal(await page.getByLabel("Enable Daily mix").isChecked(), false);
  await shot(page, "after-restore");

  await page.click("#members >> text=Remove from profile");
  await message(page);
  await page.click("#remove-pack >> text=Remove pack");
  await page.click("#remove-pack >> text=Confirm removal");
  await message(page);
  assert.deepEqual(await page.locator("#pack option").allInnerTexts(), ["Choose a pack"]);

  // Last, because Playwright then waits on the navigation the window refused.
  await page.evaluate(() => { location.href = "https://example.com"; });
  assert.equal(await page.evaluate(() => location.protocol), "file:");
});
