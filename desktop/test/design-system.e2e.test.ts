// Checks the design system's Packdeck changes in the built gallery (npm run test:ui), from the approved plan
// for adopting shadcn/ui: the sidebar stays in the window at the 760 px minimum and collapses to an icon rail
// that shows only the logo, Input and Textarea keep 14 px text there, the switch is Packdeck's green, the
// bundled Geist font loads, and nothing the design system needs is packed into the installer.
import { offlineArgs } from "../platform/offline.ts";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { chromium, type Browser, type Page } from "playwright-core";
import { stripAgentEnv } from "../../test/agent-env.ts";
import { offDesktopBus } from "./electron-cleanup.ts";

const desktop = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const gallery = path.join(desktop, "dist-gallery", "gallery-main.mjs");

let child: ChildProcess;
let browser: Browser;
let page: Page;
let root: string;
const problems: string[] = [];

before(async () => {
  assert.ok(fs.existsSync(gallery), "build the gallery first: node build.mjs --gallery");
  root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-gallery-"));
  const electron = createRequire(import.meta.url)("electron") as string;
  // Port 0 lets this Electron pick its own port and print the address, so the test can only ever attach to
  // (and later close) the window it started, never another app listening on a port it guessed.
  child = spawn(electron, [gallery, ...offlineArgs, `--user-data-dir=${path.join(root, "user-data")}`, "--remote-debugging-port=0"], { env: offDesktopBus({ ...stripAgentEnv(), HOME: root, USERPROFILE: root, PACKDECK_REGISTER_CLI: "0" }), stdio: ["ignore", "ignore", "pipe"] });
  const endpoint = await new Promise<string>((resolve, reject) => {
    let printed = "";
    const timer = setTimeout(() => reject(new Error("The gallery did not open its debugging port")), 30_000);
    child.stderr!.on("data", (chunk: Buffer) => {
      printed += chunk;
      // Only a whole line: stderr can split the address across chunks.
      const found = printed.match(/DevTools listening on (ws:\/\/\S+)\r?\n/);
      if (found) { clearTimeout(timer); resolve(found[1]); }
    });
    child.once("exit", (code) => { clearTimeout(timer); reject(new Error(`The gallery exited with ${code}`)); });
  });
  browser = await chromium.connectOverCDP(endpoint);
  const context = browser.contexts()[0];
  page = context.pages()[0] ?? (await context.waitForEvent("page"));
  page.on("console", (message) => { if (message.type() === "error" || message.type() === "warning") problems.push(message.text()); });
  page.on("pageerror", (error) => problems.push(String(error)));
  // Reloading after the listeners are attached catches what the first load printed before the test connected.
  await page.reload();
  await page.waitForSelector("[data-slot=sidebar]");
  await page.evaluate(() => document.fonts.ready);
  // Electron lets a page resize its own window; the window's 760 x 560 minimum stops it there.
  await page.evaluate(() => window.resizeTo(760, 560));
  await page.waitForFunction(() => window.outerWidth === 760 && window.outerHeight === 560);
});

after(async () => {
  const exited = child && child.exitCode === null && child.signalCode === null ? once(child, "exit") : undefined;
  // Killing only the main process leaves Electron's helper processes holding the profile folder on Windows
  // for a moment, so the folder cannot be deleted; asking the app to close ends them with it.
  if (browser) {
    const session = await browser.newBrowserCDPSession().catch(() => undefined);
    await session?.send("Browser.close").catch(() => undefined);
  }
  if (exited) {
    const timer = setTimeout(() => child.kill(), 10_000);
    await exited;
    clearTimeout(timer);
  }
  if (root) fs.rmSync(root, { recursive: true, force: true, maxRetries: 10 });
});

function sidebar() {
  return page.evaluate(() => {
    const container = document.querySelector("[data-slot=sidebar-container]")!;
    const rect = container.getBoundingClientRect();
    const badge = document.querySelector("[data-slot=packdeck-brand] [data-slot=badge]")!;
    const brandName = document.querySelector("[data-slot=packdeck-brand] b")!;
    const logo = document.querySelector("[data-slot=packdeck-brand] svg")!.getBoundingClientRect();
    return {
      state: document.querySelector<HTMLElement>("[data-slot=sidebar]")!.dataset.state,
      shown: getComputedStyle(container).display !== "none" && rect.left === 0 && rect.width > 0,
      width: rect.width,
      badgeShown: getComputedStyle(badge).display !== "none",
      nameClipped: brandName.scrollWidth > brandName.clientWidth,
      logo: [logo.width, logo.height],
      // The page, the gallery's scrolling pane and each table must not scroll sideways.
      sideways: [document.documentElement, document.querySelector("[data-slot=sidebar-inset] > div")!, ...document.querySelectorAll("[data-slot=table-container]")]
        .reduce((most, element) => Math.max(most, element.scrollWidth - element.clientWidth), 0),
    };
  });
}

test("at the 760 px minimum the sidebar stays in the window, and collapses to a rail with only the logo", async () => {
  const open = await sidebar();
  assert.deepEqual(open, { state: "expanded", shown: true, width: 212, badgeShown: true, nameClipped: false, logo: [18, 18], sideways: 0 });
  await page.locator("[data-slot=sidebar-trigger]").click();
  await page.waitForFunction(() => document.querySelector("[data-slot=sidebar-container]")!.getBoundingClientRect().width === 48);
  const rail = await sidebar();
  assert.deepEqual(rail, { state: "collapsed", shown: true, width: 48, badgeShown: false, nameClipped: false, logo: [18, 18], sideways: 0 });
  await page.locator("[data-slot=sidebar-trigger]").click();
});

test("Input and Textarea keep 14 px text at the 760 px minimum", async () => {
  const sizes = await page.evaluate(() =>
    ["input", "textarea"].map((slot) => getComputedStyle(document.querySelector(`[data-theme=light] [data-slot=${slot}]`)!).fontSize),
  );
  assert.deepEqual(sizes, ["14px", "14px"]);
});

test("the switch is Packdeck's green with a white thumb when on, in both themes, and flips on a click", async () => {
  const on = await page.evaluate(() =>
    ["light", "dark"].map((theme) => {
      const track = document.querySelector(`[data-theme=${theme}] [data-slot=switch][aria-label=On]`)!;
      return [getComputedStyle(track).backgroundColor, getComputedStyle(track.firstElementChild!).backgroundColor];
    }),
  );
  // #16a34a in light and #22c55e in dark, the panel's own "on" green.
  assert.deepEqual(on, [["rgb(22, 163, 74)", "rgb(255, 255, 255)"], ["rgb(34, 197, 94)", "rgb(255, 255, 255)"]]);
  const off = page.locator("[data-theme=light] [data-slot=switch][aria-label=Off]");
  assert.equal(await off.getAttribute("role"), "switch");
  assert.equal(await off.getAttribute("aria-checked"), "false");
  await off.click();
  assert.equal(await off.getAttribute("aria-checked"), "true");
  await off.click();
});

test("status, error, tab and sidebar labels keep 4.5:1 contrast on what is drawn behind them in both themes", async () => {
  // WCAG AA for body text, which the panel already meets for the same labels. The showcase columns force
  // their own theme; the sidebar follows the page, so the page is forced light and then dark.
  const low = new Set<string>();
  for (const theme of ["light", "dark"]) {
    const found = await page.evaluate(async (theme) => {
      const root = document.documentElement;
      const before = root.getAttribute("data-theme");
      root.setAttribute("data-theme", theme);
      try {
        // Badges and buttons fade their colours, so right after the switch they still report the old theme's.
        // Only transitions are awaited: the Spinner's endless rotation never finishes.
        await Promise.all(document.getAnimations().filter((animation) => animation instanceof CSSTransition).map((animation) => animation.finished.catch(() => undefined)));
        const canvas = document.createElement("canvas");
        canvas.width = canvas.height = 1;
        const context = canvas.getContext("2d", { willReadFrequently: true })!;
        // A canvas only turns a colour (rgb, oklab, color(...)) into sRGB; it is always painted opaque, because an
        // 8-bit canvas rounds translucent blends enough to move a ratio across 4.5. Alpha is blended here instead.
        const parse = (colour: string): [number[], number] => {
          let alpha = 1;
          let opaque = colour;
          const rgba = colour.match(/^rgba\((.+),\s*([\d.]+)\)$/);
          const slash = colour.match(/^(.*)\/\s*([\d.]+)(%?)\s*\)$/);
          if (rgba) { alpha = Number(rgba[2]); opaque = `rgb(${rgba[1]})`; }
          else if (slash) { alpha = Number(slash[2]) / (slash[3] ? 100 : 1); opaque = `${slash[1]})`; }
          context.clearRect(0, 0, 1, 1);
          context.fillStyle = opaque;
          context.fillRect(0, 0, 1, 1);
          return [[...context.getImageData(0, 0, 1, 1).data].slice(0, 3), alpha];
        };
        const blend = (colours: string[]) => {
          let drawn = [255, 255, 255];
          for (const colour of colours) {
            const [rgb, alpha] = parse(colour);
            drawn = drawn.map((value, i) => rgb[i] * alpha + value * (1 - alpha));
          }
          return drawn;
        };
        const luminance = (rgb: number[]) => {
          const [r, g, b] = rgb.map((v) => { const c = v / 255; return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; });
          return 0.2126 * r + 0.7152 * g + 0.0722 * b;
        };
        // The fills of the element and its ancestors, outermost first. A sidebar count badge is not inside its
        // row's button but is positioned over it, so that button's fill (the active row's accent) goes under it.
        const backgrounds = (element: Element) => {
          const layers: string[] = [];
          for (let at: Element | null = element; at; at = at.parentElement) layers.unshift(getComputedStyle(at).backgroundColor);
          const row = element.matches("[data-slot=sidebar-menu-badge]") && element.parentElement!.querySelector(":scope > [data-slot=sidebar-menu-button]");
          if (row) layers.splice(layers.length - 1, 0, getComputedStyle(row).backgroundColor);
          return layers;
        };
        const selectors = [
          "[data-theme] [data-slot=badge]",
          "[data-theme] [data-slot=alert] [data-slot=alert-title]",
          "[data-theme] [data-slot=alert] [data-slot=alert-description]",
          // A disabled control is exempt from the contrast rule and is drawn faded on purpose.
          "[data-theme] [data-slot=button]:not(:disabled)",
          "[data-theme] [data-slot=tabs-trigger]",
          "[data-slot=sidebar-group-label]",
          "[data-slot=sidebar-menu-badge]",
        ];
        const results: string[] = [];
        for (const element of document.querySelectorAll(selectors.join(","))) {
          const behind = backgrounds(element);
          const text = blend([...behind, getComputedStyle(element).color]);
          const fill = blend(behind);
          const [light, dark] = [luminance(text), luminance(fill)].sort((a, b) => b - a);
          const ratio = (light + 0.05) / (dark + 0.05);
          const where = element.closest("[data-theme]")!.getAttribute("data-theme");
          if (ratio < 4.5) results.push(`${where}: "${element.textContent}" ${ratio.toFixed(2)}:1`);
        }
        return results;
      } finally {
        if (before === null) root.removeAttribute("data-theme");
        else root.setAttribute("data-theme", before);
      }
    }, theme);
    for (const line of found) low.add(line);
  }
  assert.deepEqual([...low], []);
});

test("text is set in the bundled Geist at 13 px and the page loads with no errors or warnings", async () => {
  const font = await page.evaluate(() => ({
    geist: document.fonts.check('13px "Geist Variable"') && [...document.fonts].some((face) => face.family.includes("Geist") && face.status === "loaded"),
    size: getComputedStyle(document.body).fontSize,
  }));
  assert.deepEqual(font, { geist: true, size: "13px" });
  // A loaded face proves little on its own (Kbd asks for Geist too), so ask the renderer which font it really
  // drew a stretch of ordinary body copy with.
  const session = await page.context().newCDPSession(page);
  const { root: documentNode } = await session.send("DOM.getDocument");
  const { nodeId } = await session.send("DOM.querySelector", { nodeId: documentNode.nodeId, selector: "[data-theme=light] [data-slot=card-description]" });
  await session.send("CSS.enable");
  const { fonts } = await session.send("CSS.getPlatformFontsForNode", { nodeId });
  await session.detach();
  assert.deepEqual(fonts.map((used) => used.familyName), ["Geist"]);
  assert.deepEqual(problems, []);
});

test("the design system adds nothing to what the installer packs", () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(desktop, "package.json"), "utf8"));
  assert.equal(manifest.dependencies, undefined);
  assert.deepEqual(manifest.build.files, ["dist/**/*", "package.json"]);
});
