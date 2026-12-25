// Records Packdeck's release media from the built desktop app: the seven intro video scenes as screencast frames,
// the README screenshots, the teaser's frames and the stills for the banner and link image.
// Usage, from the desktop folder after node build.mjs: node scripts/media/capture.mjs <output folder>
// On Linux, run that under sh scripts/with-xvfb.sh, so the app never opens on the desktop.
// It starts the app with a scratch home holding the neutral demo library (demo-library.mjs) and its own Electron
// profile, so nothing reads or writes this computer's own Packdeck library or agent settings.
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import { createRequire } from "node:module";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import { requireTestDisplay, runElectronProof } from "../../test/electron-cleanup.ts";
import { createDemoHome, packdeck, seedLibrary, writeFolderPack } from "./demo-library.mjs";

const desktop = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const out = path.resolve(process.argv[2] ?? "");
if (!process.argv[2]) throw new Error("Usage: node scripts/media/capture.mjs <output folder>");
// Ahead of the output folder being emptied, so a refused run keeps the earlier recording.
requireTestDisplay();
if (!fs.existsSync(path.join(desktop, "dist", "main.mjs"))) throw new Error("Build the app first: node build.mjs");
const timing = JSON.parse(fs.readFileSync(path.join(desktop, "..", "docs", "media", "timing.json"), "utf8"));
const scene = Object.fromEntries(timing.scenes.map((item) => [item.id, item]));
// The icon's inner drawing, placed in each card's own svg element with the icon's 96-unit viewBox.
const logo = fs.readFileSync(path.join(desktop, "assets", "icon.svg"), "utf8").replace(/^\s*<svg[^>]*>|<\/svg>\s*$/g, "");
const repositoryUrl = "github.com/albertc71/packdeck";

// The folder is emptied before recording, so only an empty folder or an earlier capture (which holds seed.log) is accepted.
if (fs.existsSync(out) && fs.readdirSync(out).length && !fs.existsSync(path.join(out, "seed.log"))) throw new Error(`${out} is not empty and holds no earlier capture`);
fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(out, { recursive: true });
// The app shows full paths, such as an agent's folder in the command palette, so the scratch home and the pack the video
// adds sit at a short path that names no one. Its real path is used, as /tmp is a link on macOS and Packdeck does not write through one.
const demoFolders = process.platform === "win32" ? path.join(path.parse(desktop).root, "packdeck-demo") : "/tmp/packdeck-demo";
if (fs.existsSync(demoFolders)) throw new Error(`${demoFolders} already exists; remove it before recording`);
const folderPack = path.join(demoFolders, "docs-pack");

async function freePort() {
  const server = net.createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();
  server.close();
  return port;
}

async function capture(app, connected, port) {
  const endpoint = `http://127.0.0.1:${port}`;
  for (let tries = 0; !(await fetch(`${endpoint}/json/version`).then(() => true, () => false)); tries++) {
    if (app.exitCode !== null || tries === 300) throw new Error("The desktop app did not open its debugging port");
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  const browser = await chromium.connectOverCDP(endpoint);
  connected(browser);
  const context = browser.contexts()[0];
  const page = context.pages()[0] ?? (await context.waitForEvent("page"));
  await page.waitForURL(/panel\.html$/);
  await page.waitForSelector("#content button");
  await record(page);
}
let env;
let created = false;
try {
  fs.mkdirSync(demoFolders);
  created = true;
  const root = path.join(fs.realpathSync(demoFolders), "scratch");
  const port = await freePort();
  const executable = createRequire(import.meta.url)("electron");
  const args = [desktop, `--user-data-dir=${path.join(root, "user-data")}`, `--remote-debugging-port=${port}`];
  env = createDemoHome(root);
  fs.writeFileSync(path.join(out, "seed.log"), seedLibrary(env));
  writeFolderPack(folderPack);
  const runCapture = (app, connected) => capture(app, connected, port);
  if (process.platform === "win32") {
    const app = spawn(executable, args, { env, stdio: "ignore" });
    const exited = once(app, "exit");
    let browser;
    try { await runCapture(app, (connection) => { browser = connection; }); }
    finally {
      await browser?.close().catch(() => undefined);
      if (app.exitCode === null) app.kill();
      await exited;
    }
  } else {
    await runElectronProof(executable, args, { env, stdio: "ignore" }, runCapture);
  }
} finally {
  if (created) fs.rmSync(demoFolders, { recursive: true, force: true, maxRetries: 10 });
}

async function record(page) {
  const cdp = await page.context().newCDPSession(page);
  const view = async (width, height, scale) => {
    await cdp.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: scale, mobile: false });
    await page.waitForTimeout(400);
  };
  const theme = async (colorScheme) => { await page.emulateMedia({ colorScheme }); await page.waitForTimeout(300); };
  const wait = (ms) => page.waitForTimeout(ms);
  const idle = () => page.waitForFunction(() => document.querySelector("#app")?.getAttribute("aria-busy") === "false");

  // A drawn pointer, since a screencast shows no system cursor; it follows the page's own mouse events.
  await page.evaluate(() => {
    const pointer = document.createElement("div");
    pointer.id = "media-pointer";
    pointer.style.cssText = "position:fixed;left:0;top:0;z-index:2147483647;pointer-events:none;transform:translate(-40px,-40px);transition:opacity .2s";
    pointer.innerHTML = '<svg width="22" height="26" viewBox="0 0 22 26"><path d="M2 2 L2 21 L7 16.5 L10.5 24 L14 22.5 L10.6 15.2 L17.5 15 Z" fill="#111827" stroke="#ffffff" stroke-width="1.6" stroke-linejoin="round"/></svg>';
    document.body.append(pointer);
    addEventListener("mousemove", (event) => { pointer.style.transform = `translate(${event.clientX - 2}px,${event.clientY - 2}px)`; }, true);
    addEventListener("mousedown", () => { pointer.firstElementChild.style.transform = "scale(.82)"; }, true);
    addEventListener("mouseup", () => { pointer.firstElementChild.style.transform = ""; }, true);
  });
  const pointer = { x: 900, y: 420 };
  const moveTo = async (target, steps = 28) => {
    const box = await target.boundingBox();
    if (!box) throw new Error(`Nothing to point at: ${target}`);
    const x = box.x + box.width / 2;
    const y = box.y + box.height / 2;
    for (let step = 1; step <= steps; step++) {
      const t = step / steps;
      const ease = t < 0.5 ? 2 * t * t : 1 - (-2 * t + 2) ** 2 / 2;
      await page.mouse.move(pointer.x + (x - pointer.x) * ease, pointer.y + (y - pointer.y) * ease);
      await wait(14);
    }
    Object.assign(pointer, { x, y });
  };
  const press = async (target, steps = 28) => {
    await moveTo(target, steps);
    await wait(150);
    await page.mouse.down();
    await wait(90);
    await page.mouse.up();
  };
  const confirmImpactIfOpen = async (usePress = false) => {
    const confirm = page.locator('[role="dialog"] [data-focus-key="confirm-switch"]');
    if (await confirm.waitFor({ timeout: 1500 }).then(() => true, () => false)) {
      await page.locator('[role="dialog"] [data-focus-key="confirm-switch"]:not([disabled])').waitFor({ timeout: 30_000 });
      await wait(100);
      if (usePress) await press(confirm, 16);
      else await confirm.click();
      await confirm.waitFor({ state: "detached" });
    }
  };
  const section = (name) => page.getByRole("navigation", { name: "Packdeck sections" }).getByRole("button", { name: new RegExp(`^${name}`) });
  const profileSwitch = (name) => page.locator(`[data-focus-key="profile-switch:${name}"]`);
  const skillRow = (name) => page.locator("[data-skill-key]", { hasText: name }).first();
  const openRow = async (name, usePress) => {
    const row = page.locator('[data-focus-key^="skill-inspect:"]', { hasText: name }).first();
    if (usePress) await press(row, 20);
    else await row.click();
    await page.locator("[data-item-panel]").waitFor();
  };

  // A full-window layer above the panel for the title, problem, terminal and end scenes and the image stills.
  const overlay = async (html, css = "") => {
    await page.evaluate(({ html, css }) => {
      document.getElementById("media-overlay")?.remove();
      const layer = document.createElement("div");
      layer.id = "media-overlay";
      layer.innerHTML = `<style>${css}</style>${html}`;
      layer.style.cssText = "position:fixed;inset:0;z-index:2147483646;overflow:hidden";
      document.body.append(layer);
      document.getElementById("media-pointer").style.visibility = "hidden";
    }, { html, css });
    await page.evaluate(() => document.fonts.ready);
  };
  const clearOverlay = () => page.evaluate(() => {
    document.getElementById("media-overlay")?.remove();
    document.getElementById("media-pointer").style.visibility = "";
  });

  // Screencast frames carry the time they were drawn; each is held until the next, so motion keeps its real speed.
  const recordScene = async (id, act) => {
    const folder = path.join(out, "scenes", id);
    fs.mkdirSync(folder, { recursive: true });
    const frames = [];
    const onFrame = async ({ data, metadata, sessionId }) => {
      const file = path.join(folder, `${String(frames.length).padStart(5, "0")}.jpg`);
      frames.push({ file, time: metadata.timestamp });
      fs.writeFileSync(file, Buffer.from(data, "base64"));
      await cdp.send("Page.screencastFrameAck", { sessionId }).catch(() => undefined);
    };
    cdp.on("Page.screencastFrame", onFrame);
    await cdp.send("Page.startScreencast", { format: "jpeg", quality: 92, everyNthFrame: 1 });
    // A pointer nudge makes the first frame arrive at once even on a still screen.
    await page.mouse.move(pointer.x + 1, pointer.y);
    await page.mouse.move(pointer.x, pointer.y);
    await act();
    const end = Date.now() / 1000;
    await cdp.send("Page.stopScreencast");
    cdp.off("Page.screencastFrame", onFrame);
    if (frames.length === 0) throw new Error(`No frames recorded for ${id}`);
    const lines = ["ffconcat version 1.0"];
    frames.forEach((frame, index) => {
      const next = frames[index + 1]?.time ?? end;
      lines.push(`file '${path.basename(frame.file)}'`, `duration ${Math.max(next - frame.time, 0.001).toFixed(4)}`);
    });
    lines.push(`file '${path.basename(frames.at(-1).file)}'`);
    fs.writeFileSync(path.join(folder, "frames.ffconcat"), `${lines.join("\n")}\n`);
    console.log(`${id}: ${frames.length} frames over ${(end - frames[0].time).toFixed(2)} s (scene ${scene[id]?.duration ?? "teaser"} s)`);
  };
  // Holds a scene until `mark` seconds after it started, then `tail` more. The mark is the scene's cut, where the
  // assembly trims the clip and drops steps that ran past it, or endCardAt, which late steps would push the end card
  // past. A busy computer slows the steps, so a take whose steps end past their mark is refused rather than kept.
  const holdUntil = async (started, mark, tail = 0) => {
    const elapsed = (Date.now() - started) / 1000;
    if (elapsed > mark) throw new Error(`steps ran ${elapsed.toFixed(2)} s into a scene that must finish them by ${mark.toFixed(2)} s, so the video would drop them or show the end card late; record again on a less busy computer`);
    await wait((mark + tail - elapsed) * 1000);
  };

  const cardCss = `
    .card { position:absolute; inset:0; display:flex; flex-direction:column; align-items:center; justify-content:center; gap:28px;
      background: radial-gradient(ellipse at 50% 35%, #26294a 0%, #12131d 62%); color:#f8fafc; font-family:"Geist Variable", system-ui, sans-serif; }
    .card svg.logo { width:150px; height:150px; filter: drop-shadow(0 18px 40px rgba(99,102,241,.35)); }
    .card h1 { margin:0; font-size:84px; font-weight:700; letter-spacing:-2px; }
    .card p { margin:0; font-size:26px; color:#c7cbe0; }
    .card .small { font-size:20px; color:#9aa0bd; }
    .card .url { font-family: ui-monospace, "Cascadia Mono", Consolas, monospace; font-size:28px; color:#a5b4fc; }
    .rise { opacity:0; animation: rise .9s cubic-bezier(.2,.7,.2,1) forwards; }
    @keyframes rise { from { opacity:0; transform: translateY(18px) scale(.97); } to { opacity:1; transform:none; } }
  `;
  const titleCard = `<div class="card"><svg class="logo rise" viewBox="0 0 96 96">${logo}</svg>
    <h1 class="rise" style="animation-delay:.25s">Packdeck</h1>
    <p class="rise" style="animation-delay:.5s">One deck for your coding agents' skills</p></div>`;
  const endCard = `<div class="card"><svg class="logo rise" viewBox="0 0 96 96">${logo}</svg>
    <h1 class="rise" style="animation-delay:.2s">Packdeck</h1>
    <p class="rise" style="animation-delay:.4s">Free and open source</p>
    <div class="url rise" style="animation-delay:.6s">${repositoryUrl}</div>
    <p class="small rise" style="animation-delay:.8s">MIT License</p></div>`;

  // Video scenes: 1280x720 laid out at 1.5x, so frames are 1920x1080 with text at a readable size.
  await view(1280, 720, 1.5);
  await theme("light");
  await section("Library").click();
  await page.mouse.move(pointer.x, pointer.y);

  await recordScene("title", async () => {
    const started = Date.now();
    await overlay(titleCard, cardCss);
    await holdUntil(started, scene.title.duration, 0.3);
  });

  const folders = [
    ["Claude Code", "~/.claude/skills", ["commit-message", "release-notes"], "settings.json", '"enabledPlugins": { … }'],
    ["Codex", "~/.codex/skills", ["api-review"], "config.toml", "[[skills.config]]"],
    ["Antigravity", "~/.gemini/config/skills", ["sql-explain"], "skills.json", '"exclude": [ … ]'],
    ["Grok Build", "~/.grok/skills", ["log-triage"], "config.toml", "[cli]"],
  ];
  const problem = `<div class="problem"><h2 class="rise">Skills live in a different place for every agent</h2><div class="grid">${folders.map(([agent, folder, skills, file, line], index) => `
    <section class="rise" style="animation-delay:${0.9 + index * 0.9}s"><h3>${agent}</h3><code>${folder}</code>
      <ul>${skills.map((name) => `<li>${name}</li>`).join("")}</ul>
      <div class="file rise" style="animation-delay:${5.6 + index * 0.6}s"><b>${file}</b><code>${line}</code></div></section>`).join("")}</div>
    <p class="rise" style="animation-delay:8.4s">Switching them by hand means editing each agent's settings files.</p></div>`;
  const problemCss = `${cardCss}
    .problem { position:absolute; inset:0; padding:56px 64px; display:flex; flex-direction:column; justify-content:center; gap:40px; background:#f6f7fb; color:#111827; font-family:"Geist Variable", system-ui, sans-serif; }
    .problem h2 { margin:0; font-size:40px; letter-spacing:-.5px; }
    .problem .grid { display:grid; grid-template-columns:repeat(4, 1fr); gap:18px; }
    .problem section { background:#fff; border:1px solid #e3e5ee; border-radius:14px; padding:24px; min-height:300px; display:flex; flex-direction:column; gap:12px; box-shadow:0 6px 18px rgba(17,24,39,.06); }
    .problem h3 { margin:0; font-size:24px; }
    .problem code { font-family: ui-monospace, "Cascadia Mono", Consolas, monospace; font-size:14px; color:#4338ca; }
    .problem ul { margin:0; padding-left:20px; font-size:19px; color:#374151; line-height:1.7; min-height:58px; }
    .problem .file { margin-top:auto; border-top:1px dashed #d4d7e3; padding-top:12px; display:flex; flex-direction:column; gap:6px; font-size:14px; }
    .problem .file code { color:#b45309; background:#fff7ed; border-radius:6px; padding:4px 6px; }
    .problem > p { margin:0; font-size:26px; color:#374151; }
  `;
  await recordScene("the-problem", async () => {
    const started = Date.now();
    await overlay(problem, problemCss);
    await holdUntil(started, scene["the-problem"].duration, 0.3);
  });
  await clearOverlay();

  await recordScene("skills-hub-and-toggle", async () => {
    const started = Date.now();
    await wait(700);
    await moveTo(page.locator("[data-skill-key]").nth(1), 20);
    await wait(300);
    await press(page.locator("#library-view"), 20);
    await press(page.getByRole("menuitem", { name: "Filter by tag…" }), 20);
    const agentFilter = page.getByLabel("Filter by agent");
    await moveTo(agentFilter, 20);
    await agentFilter.selectOption("codex");
    await wait(600);
    await page.getByRole("button", { name: "Clear filters" }).click();
    await wait(200);
    await openRow("commit-message", true);
    await wait(1100);
    await press(page.getByRole("button", { name: "Close panel" }), 20);
    await wait(200);
    const toggle = skillRow("commit-message").getByRole("switch");
    await press(toggle, 20);
    await idle();
    // Switched back on only when the scene has time left to show it.
    if (Date.now() - started < (scene["skills-hub-and-toggle"].duration - 4) * 1000) {
      await wait(700);
      await press(toggle, 20);
      await idle();
    }
    await holdUntil(started, scene["skills-hub-and-toggle"].duration, 0.3);
  });

  await recordScene("stack-profiles", async () => {
    const started = Date.now();
    await press(section("Home"), 20);
    await wait(600);
    await press(profileSwitch("Daily"), 20);
    await confirmImpactIfOpen(true);
    await idle();
    await wait(450);
    await press(profileSwitch("Review"), 20);
    await confirmImpactIfOpen(true);
    await idle();
    await holdUntil(started, scene["stack-profiles"].duration, 0.3);
  });

  await recordScene("add-a-pack", async () => {
    const started = Date.now();
    await press(section("Library"), 12);
    // Add opens the Add pack modal to review and save the folder.
    await press(page.locator("#open-add"), 12);
    const field = page.locator("#input-source");
    await field.waitFor();
    await field.focus();
    await page.keyboard.type(folderPack, { delay: 5 });
    await wait(60);
    await press(page.getByRole("button", { name: "Stage for review", exact: true }), 12);
    const review = page.locator('[aria-label="Review"]');
    await review.waitFor({ timeout: 60_000 });
    await idle();
    await moveTo(review.getByText("readme-polish", { exact: true }), 10);
    await wait(150);
    const checkChoices = review.getByRole("button", { name: "Check choices", exact: true });
    if (await checkChoices.isVisible()) {
      await checkChoices.evaluate((node) => node.scrollIntoView({ block: "center", behavior: "instant" }));
      await wait(60);
      await press(checkChoices, 10);
      await idle();
    }
    const save = review.getByRole("button", { name: "Save to library", exact: true });
    await save.evaluate((node) => node.scrollIntoView({ block: "center", behavior: "instant" }));
    await page.waitForFunction(() => {
      const button = [...document.querySelectorAll("button")].find((el) => el.textContent?.trim() === "Save to library");
      return Boolean(button && !button.disabled);
    }, { timeout: 30_000 });
    await wait(80);
    await press(save, 10);
    await page.locator('[aria-label="Saved"]').waitFor();
    await holdUntil(started, scene["add-a-pack"].duration, 0.3);
  });
  await page.keyboard.press("Escape");
  await page.locator('[role="dialog"]').waitFor({ state: "detached" }).catch(() => undefined);

  // The terminal shows the packdeck command's real output in the same scratch home the app uses.
  const command = "packdeck off Review";
  const printed = packdeck(env, "off", "Review").trimEnd();
  const escape = (text) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;");
  const terminal = `<div class="term"><div class="window rise"><div class="bar"><i></i><i></i><i></i><span>Terminal</span></div>
    <pre><span class="prompt">$ </span><span id="typed"></span><span class="caret">▍</span>
<span id="printed"></span></pre></div></div>`;
  const terminalCss = `${cardCss}
    .term { position:absolute; inset:0; display:flex; align-items:center; justify-content:center; background: radial-gradient(ellipse at 50% 35%, #26294a 0%, #12131d 62%); }
    .window { width:980px; background:#0d0f17; border:1px solid #2c3050; border-radius:14px; box-shadow:0 30px 80px rgba(0,0,0,.45); overflow:hidden; }
    .bar { display:flex; gap:8px; align-items:center; padding:12px 16px; background:#171a28; color:#8b90ad; font:13px "Geist Variable", system-ui; }
    .bar i { width:12px; height:12px; border-radius:50%; background:#3b3f5c; } .bar span { margin-left:10px; }
    pre { margin:0; padding:22px 26px 28px; min-height:380px; color:#e5e7f0; font: 17px/1.5 ui-monospace, "Cascadia Mono", Consolas, monospace; white-space:pre-wrap; }
    .prompt { color:#22c55e; } .caret { color:#a5b4fc; animation: blink 1s steps(1) infinite; } @keyframes blink { 50% { opacity:0; } }
  `;
  await recordScene("cli", async () => {
    const started = Date.now();
    await overlay(terminal, terminalCss);
    // Settings opens under the terminal so its AI connections check, which waits on Claude Code, is done before the next scene.
    await section("Settings").evaluate((button) => button.click());
    await wait(700);
    for (let index = 1; index <= command.length; index++) {
      await page.evaluate((text) => { document.getElementById("typed").textContent = text; }, command.slice(0, index));
      await wait(55);
    }
    await wait(450);
    await page.evaluate((text) => { document.getElementById("printed").innerHTML = text; }, escape(printed));
    await holdUntil(started, scene.cli.duration, 0.3);
  });
  await clearOverlay();
  fs.writeFileSync(path.join(out, "cli.txt"), `$ ${command}\n${printed}\n`);

  await recordScene("restore-and-end", async () => {
    const started = Date.now();
    // The AI connections table fills in once Claude Code answers, which moves everything below it; scroll after that.
    await page.locator('[aria-label="AI connections"] [role="status"]').waitFor({ state: "detached", timeout: 60_000 });
    const restore = page.getByRole("button", { name: "Restore settings", exact: true });
    await restore.evaluate((button) => button.scrollIntoView({ block: "center", behavior: "instant" }));
    await wait(400);
    await press(restore);
    // press moves the mouse, which does not wait for the button to open once the list is read.
    await page.locator('[role="dialog"] [data-focus-key="confirm-restore"]:not([disabled])').waitFor({ timeout: 30_000 });
    await wait(300);
    await press(page.getByRole("button", { name: "Restore", exact: true }));
    await idle();
    await section("Home").click();
    await page.getByRole("heading", { name: "Nothing is on", exact: true }).waitFor({ timeout: 5_000 });
    // The end card comes up in the narration's pause before "Packdeck is free and open source".
    await holdUntil(started, timing.endCardAt - scene["restore-and-end"].start);
    await overlay(endCard, cardCss);
    await holdUntil(started, scene["restore-and-end"].duration, 0.3);
  });
  await clearOverlay();
  await page.evaluate(() => { document.getElementById("media-pointer").style.opacity = "0"; });

  // README screenshots at 1280x800, with Daily switched on so the Library and Home show a working setup.
  const stills = path.join(out, "stills");
  fs.mkdirSync(stills, { recursive: true });
  await view(1280, 800, 1);
  await section("Home").click();
  await profileSwitch("Daily").click();
  await confirmImpactIfOpen(false);
  await idle();
  // The reload steps are marked done so the screenshots show the views themselves.
  const steps = page.getByRole("button", { name: "Show how to tell your agents" });
  if (await steps.count()) {
    await steps.click();
    await page.locator('[data-need="reload"]').getByRole("button", { name: "Done", exact: true }).click();
  }
  await page.getByTestId("undo-message").waitFor({ state: "detached" });
  await wait(500);
  await page.screenshot({ path: path.join(stills, "profiles.png") });
  await section("Library").click();
  await wait(500);
  await page.screenshot({ path: path.join(stills, "skills-hub.png") });
  await openRow("test-first");
  await wait(700);
  await page.screenshot({ path: path.join(stills, "inspector.png") });
  await page.getByRole("button", { name: "Close panel" }).click();
  await wait(300);
  await page.keyboard.press("Control+K");
  await page.getByLabel("Command palette search").fill("review");
  await wait(500);
  await page.screenshot({ path: path.join(stills, "command-palette.png") });
  await page.keyboard.press("Escape");
  // Closing gives the keyboard back to the row, whose outline does not belong in the dark shot.
  await wait(300);
  await page.evaluate(() => document.activeElement?.blur());
  // Opening the panel may have scrolled the list to its row; the dark shot shows the list from the top, as the light one does.
  await page.evaluate(() => document.querySelectorAll("#content *").forEach((node) => { if (node.scrollTop) node.scrollTop = 0; }));
  await theme("dark");
  await wait(500);
  await page.screenshot({ path: path.join(stills, "skills-hub-dark.png") });
  await theme("light");

  // Teaser frames at 960x600: a skill switched, Review stacked onto Daily, then the palette.
  await view(1280, 800, 0.75);
  await page.evaluate(() => { document.getElementById("media-pointer").style.opacity = "1"; });
  await recordScene("teaser", async () => {
    await wait(1200);
    const toggle = skillRow("release-notes").getByRole("switch");
    await press(toggle);
    await idle();
    await wait(900);
    await press(section("Home"));
    await wait(700);
    await press(profileSwitch("Review"));
    await confirmImpactIfOpen(true);
    await idle();
    await wait(1800);
    await page.keyboard.press("Control+K");
    await wait(300);
    await page.keyboard.type("test", { delay: 90 });
    await wait(1800);
    await page.keyboard.press("Escape");
    await wait(400);
  });
  await page.evaluate(() => { document.getElementById("media-pointer").style.opacity = "0"; });

  // Banner (1280x400) and link image (1280x640): the logo and name beside the light Library screenshot.
  const shotData = `data:image/png;base64,${fs.readFileSync(path.join(stills, "skills-hub.png")).toString("base64")}`;
  const brandCss = `${cardCss}
    .brand { position:absolute; inset:0; display:flex; align-items:center; gap:56px; padding:0 0 0 72px; overflow:hidden;
      background: radial-gradient(ellipse at 20% 40%, #26294a 0%, #12131d 70%); color:#f8fafc; font-family:"Geist Variable", system-ui, sans-serif; }
    .brand .text { display:flex; flex-direction:column; gap:16px; flex:0 0 auto; }
    .brand .name { display:flex; align-items:center; gap:22px; }
    .brand svg { width:96px; height:96px; }
    .brand h1 { margin:0; font-size:72px; letter-spacing:-2px; }
    .brand p { margin:0; font-size:24px; color:#c7cbe0; max-width:430px; line-height:1.35; }
    .brand .url { font: 19px ui-monospace, "Cascadia Mono", Consolas, monospace; color:#a5b4fc; }
    .brand img { align-self:flex-start; margin-top:44px; width:880px; border-radius:14px; border:1px solid #33375a; box-shadow:0 30px 80px rgba(0,0,0,.5); transform: perspective(1600px) rotateY(-12deg) rotateX(4deg); transform-origin:left center; }
  `;
  const brand = (tall) => `<div class="brand"><div class="text"><div class="name"><svg viewBox="0 0 96 96">${logo}</svg><h1>Packdeck</h1></div>
    <p>Switch your coding agents' skills on and off in profiles, from one desktop app or the command line.</p>
    ${tall ? `<div class="url">${repositoryUrl}</div>` : ""}</div><img src="${shotData}" alt=""></div>`;
  await view(1280, 400, 1);
  await overlay(brand(false), brandCss);
  await wait(300);
  await page.screenshot({ path: path.join(stills, "banner.png") });
  await view(1280, 640, 1);
  await overlay(brand(true), brandCss);
  await wait(300);
  await page.screenshot({ path: path.join(stills, "link-image.png") });
  await clearOverlay();
}
