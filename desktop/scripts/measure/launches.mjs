// Runs inside the sandbox measure.mjs starts: seeds a library for each version, then opens the real app at each version
// in turns and writes what it read. Launches never overlap: two apps at once would slow each other, and a window behind
// another one may never paint.
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { chromium } from "playwright-core";
import { runElectronProof } from "../../test/electron-cleanup.ts";
import { folders, SWITCHED } from "./library.mjs";

const QUIET_MS = 800; // longer than the 400 ms the file watcher and window wait before a refresh a switch causes
const LIMIT_MS = 60_000;

const [scratch, rounds, skills] = [process.argv[2], Number(process.argv[3]), Number(process.argv[4])];

async function until(what, ready) {
  const deadline = Date.now() + LIMIT_MS;
  for (;;) {
    const value = await ready();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`${what} took more than ${LIMIT_MS / 1000} s`);
    await delay(25);
  }
}

function stat(pid) {
  const text = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
  return text.slice(text.lastIndexOf(")") + 2).split(" ");
}

// Proportional memory of the app's process and everything it started, in KiB: pages shared by several processes count once.
function memory(root) {
  const parents = new Map();
  const gone = (error) => { if (!["ENOENT", "ESRCH"].includes(error.code)) throw error; };
  for (const entry of fs.readdirSync("/proc")) {
    if (!/^\d+$/.test(entry)) continue;
    try { parents.set(Number(entry), Number(stat(entry)[1])); } catch (error) { gone(error); }
  }
  let total = 0;
  for (const pid of parents.keys()) {
    let above = pid;
    while (above && above !== root) above = parents.get(above);
    if (above !== root) continue;
    try { total += Number(/^Pss:\s+(\d+)/m.exec(fs.readFileSync(`/proc/${pid}/smaps_rollup`, "utf8"))[1]); } catch (error) { gone(error); }
  }
  return total;
}

// Presses the skill's switch and waits, inside the window, until it shows its new state and the window is ready again.
async function pressSwitch(page) {
  const control = page.getByRole("switch", { name: new RegExp(`^Toggle ${SWITCHED}`) });
  const wanted = (await control.getAttribute("aria-checked")) === "true" ? "false" : "true";
  await page.evaluate(({ name, wanted }) => {
    window.measured = new Promise((resolve) => {
      let pressedAt;
      addEventListener("pointerdown", () => { pressedAt = performance.now(); }, { capture: true, once: true });
      const observer = new MutationObserver(() => {
        const shown = document.querySelector(`[role="switch"][aria-label^="Toggle ${name}"]`)?.getAttribute("aria-checked");
        if (pressedAt === undefined || shown !== wanted || !document.querySelector('#app[aria-busy="false"]')) return;
        observer.disconnect();
        requestAnimationFrame(() => setTimeout(() => resolve(performance.now() - pressedAt)));
      });
      observer.observe(document.documentElement, { subtree: true, childList: true, attributes: true, attributeFilter: ["aria-busy", "aria-checked"] });
    });
  }, { name: SWITCHED, wanted });
  await control.click();
  return Promise.race([
    page.evaluate(() => window.measured),
    delay(LIMIT_MS, undefined, { ref: false }).then(() => { throw new Error(`The switch did not show ${wanted === "true" ? "on" : "off"} within ${LIMIT_MS / 1000} s`); }),
  ]);
}

async function launch(version) {
  const run = fs.mkdtempSync(path.join(scratch, "run-"));
  const port = path.join(version.profile, "DevToolsActivePort");
  fs.rmSync(port, { force: true });
  const env = {
    ...version.env,
    DISPLAY: process.env.DISPLAY, XAUTHORITY: process.env.XAUTHORITY, XDG_SESSION_TYPE: "x11",
    XDG_RUNTIME_DIR: run, XDG_CONFIG_HOME: path.join(run, "config"), XDG_CACHE_HOME: path.join(run, "cache"), TMPDIR: run,
    MEASURE_MAIN: path.join(version.root, "desktop", "dist", "main.mjs"),
    MEASURE_STARTED_AT: String(Date.now()),
  };
  const reading = {};
  const args = [path.join(import.meta.dirname, "app"), `--user-data-dir=${version.profile}`, "--remote-debugging-port=0"];
  try {
    await runElectronProof(version.electron, args, { env, stdio: ["ignore", "ignore", "ignore", "ipc"] }, async (app, connected) => {
      const ask = (what) => new Promise((resolve, reject) => {
        const ended = () => reject(new Error("The app ended before it answered"));
        app.once("message", (answer) => { app.off("disconnect", ended); resolve(answer); });
        app.once("disconnect", ended);
        app.send(what);
      });
      const quiet = () => until("Settling", async () => {
        const { inFlight, quietFor } = await ask("state");
        return inFlight === 0 && quietFor >= QUIET_MS;
      });
      const sent = async () => (await ask("sent")).reduce((total, { bytes }) => total + bytes, 0);

      const start = await until("Starting", async () => {
        const state = await ask("state");
        if (state.failure) throw new Error(`The window could not be watched: ${state.failure}`);
        return state.start;
      });
      Object.assign(reading, { firstPaint: start.paint, shown: start.shown, start: start.ready });
      await quiet();
      reading.memory = memory(app.pid);
      reading.startSent = await sent();

      const address = fs.readFileSync(port, "utf8").split("\n")[0];
      const browser = await chromium.connectOverCDP(`http://127.0.0.1:${address}`);
      connected(browser);
      const page = browser.contexts()[0].pages()[0];
      page.setDefaultTimeout(LIMIT_MS);
      await page.locator("#nav").getByRole("button", { name: "Skills" }).click();
      await page.getByRole("switch", { name: new RegExp(`^Toggle ${SWITCHED}`) }).waitFor();
      await quiet();
      await sent();
      // One press a launch: the skill goes off in one round and on in the next, the same way for both versions.
      reading.switch = await pressSwitch(page);
      await quiet();
      reading.switchSent = await sent();
    });
  } finally {
    fs.rmSync(run, { recursive: true, force: true, maxRetries: 5 });
  }
  for (const [name, value] of Object.entries(reading)) {
    if (!Number.isFinite(value)) throw new Error(`No reading for ${name}`);
  }
  return reading;
}

// Each version is seeded by its own command in a process of its own, so the two run side by side.
const seeded = await Promise.allSettled(["before", "after"].map(async (name) => {
  const root = path.join(scratch, folders[name]);
  const home = path.join(scratch, `${folders[name]}-library`);
  fs.mkdirSync(home);
  const { stdout } = await promisify(execFile)(process.execPath, [path.join(import.meta.dirname, "library.mjs"), home, root, String(skills)], { encoding: "utf8" })
    .catch((error) => { throw new Error(`Making the ${name} version's library failed:\n${error.stderr}`); });
  const electron = createRequire(path.join(root, "desktop", "package.json"))("electron");
  return [name, { root, electron, profile: path.join(home, "profile"), env: JSON.parse(stdout) }];
}));
for (const { reason } of seeded) if (reason) throw reason;
const versions = Object.fromEntries(seeded.map(({ value }) => value));

async function measured(name) {
  try { return await launch(versions[name]); }
  catch (error) {
    const reasons = (error.errors ?? [error]).map((each) => each.message).join("\n");
    console.error(`Measuring the ${name} version failed: ${reasons}`);
    process.exit(1);
  }
}

// The first opening of a new profile fills Chromium's caches, as a person's first ever start does; it is not counted.
for (const name of ["before", "after"]) await measured(name);
const readings = [];
for (let round = 0; round < rounds; round++) {
  // Whichever goes second in a round goes first in the next, so a computer that is getting busier favours neither.
  const order = round % 2 ? ["after", "before"] : ["before", "after"];
  const reading = {};
  for (const name of order) reading[name] = await measured(name);
  readings.push(reading);
  console.error(`Round ${round + 1} of ${rounds} done`);
}
fs.writeFileSync(path.join(scratch, "readings.json"), JSON.stringify(readings));
