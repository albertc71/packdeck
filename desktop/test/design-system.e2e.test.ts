// Checks the design system's Packdeck changes in the built gallery (npm run test:ui), from the approved plan for
// adopting shadcn/ui and the one for the calm look: the slim sidebar stays in the window at the 760 px minimum
// with a name under each icon and collapses to an icon rail, Input and Textarea keep 14 px text there, a switch
// shows its three states apart, also disabled and with a high contrast theme, such a theme also shows what is chosen
// and where the keyboard is, quiet controls show on every fill, the control under the keyboard has the look's ring,
// scroll bars are thin, the bundled Geist font loads, and nothing the design system needs is packed into the
// installer. It needs no engine, so it is also the check of these on Windows and macOS.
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
import { chromium, type Browser, type Locator, type Page } from "playwright-core";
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
    const names = [...container.querySelectorAll<HTMLElement>("[data-slot=sidebar-menu-name]")];
    const logo = document.querySelector("[data-slot=packdeck-brand] svg")!.getBoundingClientRect();
    return {
      state: document.querySelector<HTMLElement>("[data-slot=sidebar]")!.dataset.state,
      shown: getComputedStyle(container).display !== "none" && rect.left === 0 && rect.width > 0,
      width: rect.width,
      names: [...new Set(names.map((name) => (!name.getClientRects().length ? "hidden" : name.scrollWidth > name.clientWidth ? "cut" : "whole")))],
      logo: [logo.width, logo.height],
      // The page, the gallery's scrolling pane and each table must not scroll sideways.
      sideways: [document.documentElement, document.querySelector("[data-slot=sidebar-inset] > div")!, ...document.querySelectorAll("[data-slot=table-container]")]
        .reduce((most, element) => Math.max(most, element.scrollWidth - element.clientWidth), 0),
    };
  });
}

test("at the 760 px minimum the sidebar stays in the window with a whole name under each icon, and collapses to a rail of icons", async () => {
  const open = await sidebar();
  assert.deepEqual(open, { state: "expanded", shown: true, width: 76, names: ["whole"], logo: [26, 26], sideways: 0 });
  await page.locator("[data-slot=sidebar-trigger]").click();
  await page.waitForFunction(() => document.querySelector("[data-slot=sidebar-container]")!.getBoundingClientRect().width === 60);
  const rail = await sidebar();
  assert.deepEqual(rail, { state: "collapsed", shown: true, width: 60, names: ["hidden"], logo: [26, 26], sideways: 0 });
  await page.locator("[data-slot=sidebar-trigger]").click();
});

test("Input and Textarea keep 14 px text at the 760 px minimum", async () => {
  const sizes = await page.evaluate(() =>
    ["input", "textarea"].map((slot) => getComputedStyle(document.querySelector(`[data-theme=light] [data-slot=${slot}]`)!).fontSize),
  );
  assert.deepEqual(sizes, ["14px", "14px"]);
});

// Reads one switch as it is drawn in one theme, once its fades have ended. `edge` is the ring drawn inside the track, or
// the border that takes its place with a high contrast theme, and `gaps` the room above, below and beside the knob.
function drawnSwitch(theme: string, label: string) {
  return page.evaluate(async ([theme, label]) => {
    const column = document.querySelector(`[data-theme=${theme}]`)!;
    const track = column.querySelector(`[data-slot=switch][aria-label="${label}"]`)!;
    const thumb = track.firstElementChild!;
    await Promise.all([track, thumb].flatMap((element) => element.getAnimations({ subtree: true })).map((animation) => animation.finished.catch(() => undefined)));
    const [box, knob, press] = [track.getBoundingClientRect(), thumb.getBoundingClientRect(), getComputedStyle(track, "::before")];
    const style = getComputedStyle(track);
    return {
      size: [box.width, box.height],
      press: [parseFloat(press.width), parseFloat(press.height)],
      knob: knob.left + knob.width / 2 < box.left + box.width / 2 ? "left" : "right",
      gaps: [knob.top - box.top, box.bottom - knob.bottom, Math.min(knob.left - box.left, box.right - knob.right)],
      fill: /^rgba.*, 0\)$/.test(style.backgroundColor) ? "none" : style.backgroundColor,
      edge: style.boxShadow.match(/(rgb\([^)]*\)) 0px 0px 0px 1\.5px inset/)?.[1] ?? (style.borderTopWidth === "0px" ? "none" : style.borderTopColor),
      thumb: getComputedStyle(thumb).backgroundColor,
      rim: getComputedStyle(thumb).boxShadow.match(/(rgb\([^)]*\)) 0px 0px 0px 1px/)?.[1],
      behind: getComputedStyle(column).backgroundColor,
    };
  }, [theme, label]);
}

// The relative luminance and contrast of WCAG 2, for colours written as rgb(r, g, b).
function contrast(a: string, b: string) {
  const [light, dark] = [a, b].map((colour) => {
    const [red, green, blue] = colour.match(/\d+/g)!.map((part) => { const c = Number(part) / 255; return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; });
    return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
  }).sort((x, y) => y - x);
  return (light + 0.05) / (dark + 0.05);
}

// The calm look plan's switch: on is filled green, allowed but not active is an outline with the knob right, off is an
// outline with the knob left; 36 by 22 with a press area of 24 or more, and 3:1 against what is behind it, its knob too.
test("a switch shows on, allowed but not active, and off apart in both themes, large enough to press and to see, and flips on a click", async () => {
  const colours = { light: { on: "rgb(61, 154, 104)", outline: "rgb(139, 139, 150)" }, dark: { on: "rgb(74, 168, 119)", outline: "rgb(125, 125, 136)" } };
  for (const [theme, { on, outline }] of Object.entries(colours)) {
    const states = { "On": { knob: "right", gaps: [3, 3, 3], fill: on, edge: "none", thumb: "rgb(255, 255, 255)" }, "Allowed, not active": { knob: "right", gaps: [5, 5, 5], fill: "none", edge: outline, thumb: outline }, "Off": { knob: "left", gaps: [5, 5, 5], fill: "none", edge: outline, thumb: outline } };
    for (const [label, look] of Object.entries(states)) {
      const { size, press, behind, rim, ...drawn } = await drawnSwitch(theme, label);
      assert.deepEqual(drawn, look, `${label} in ${theme}`);
      assert.deepEqual(size, [36, 22], `${label} in ${theme}`);
      assert.ok(Math.min(...press) >= 24, `${label} in ${theme} takes a press on ${press.join(" by ")}`);
      const against = contrast(look.fill === "none" ? look.edge : look.fill, behind);
      assert.ok(against >= 3, `${label} in ${theme} is ${against.toFixed(2)}:1`);
      const knob = contrast(drawn.thumb, rim ?? (look.fill === "none" ? behind : look.fill));
      assert.ok(knob >= 3, `the knob of ${label} in ${theme} is ${knob.toFixed(2)}:1`);
      const { knob: at, gaps, fill, edge, thumb } = await drawnSwitch(theme, `${label}, disabled`);
      assert.deepEqual({ knob: at, gaps, fill, edge, thumb }, look, `${label}, disabled in ${theme}`);
    }
  }
  const off = page.locator("[data-theme=light] [data-slot=switch][aria-label=Off]");
  assert.equal(await off.getAttribute("role"), "switch");
  assert.equal(await off.getAttribute("aria-checked"), "false");
  await off.click();
  assert.equal(await off.getAttribute("aria-checked"), "true");
  await off.click();
});

// What a high contrast theme makes of the system's own colours.
const systemColours = (...names: string[]) => page.evaluate((names) => names.map((name) => {
  const swatch = document.body.appendChild(document.createElement("i"));
  swatch.style.color = name;
  const { color } = getComputedStyle(swatch);
  swatch.remove();
  return color;
}), names);

// The calm look plan keeps the three switch states apart, and its review found them one empty outline with a high contrast
// theme, which draws every colour but the system's own as the page's.
test("a switch shows on, allowed but not active, and off apart with a high contrast theme, also disabled", async () => {
  try {
    for (const colorScheme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme, forcedColors: "active" });
      const [on, onKnob, line, gray, behind] = await systemColours("Highlight", "HighlightText", "ButtonText", "GrayText", "Canvas");
      const looks = {
        "On": { knob: "right", gaps: [3, 3, 3], fill: on, edge: line, thumb: onKnob },
        "Allowed, not active": { knob: "right", gaps: [5, 5, 5], fill: "none", edge: line, thumb: line },
        "Off": { knob: "left", gaps: [5, 5, 5], fill: "none", edge: line, thumb: line },
        "On, disabled": { knob: "right", gaps: [3, 3, 3], fill: gray, edge: gray, thumb: behind },
        "Allowed, not active, disabled": { knob: "right", gaps: [5, 5, 5], fill: "none", edge: gray, thumb: gray },
        "Off, disabled": { knob: "left", gaps: [5, 5, 5], fill: "none", edge: gray, thumb: gray },
      };
      for (const [label, look] of Object.entries(looks)) {
        const { knob, gaps, fill, edge, thumb } = await drawnSwitch("light", label);
        assert.deepEqual({ knob, gaps, fill, edge, thumb }, look, `${label} with a ${colorScheme} high contrast theme`);
      }
    }
  } finally {
    await page.emulateMedia({ colorScheme: null, forcedColors: null });
  }
});

// The colours in the picture of a control's words, the most common first, which is what lies behind them. A picture,
// because with a high contrast theme the browser can lay a plate behind words that no style names.
async function drawnWords(control: Locator) {
  await control.scrollIntoViewIfNeeded();
  const clip = await control.evaluate(async (element) => {
    await Promise.all(element.getAnimations({ subtree: true }).map((animation) => animation.finished.catch(() => undefined)));
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT), words = document.createRange();
    words.selectNode(walker.nextNode()!);
    const { x, y, width, height } = words.getBoundingClientRect();
    return { x, y, width, height };
  });
  const picture = await page.screenshot({ clip, scale: "css" });
  return page.evaluate(async (png) => {
    const bitmap = await createImageBitmap(new Blob([Uint8Array.from(atob(png), (letter) => letter.charCodeAt(0))]));
    const context = new OffscreenCanvas(bitmap.width, bitmap.height).getContext("2d")!;
    context.drawImage(bitmap, 0, 0);
    const { data } = context.getImageData(0, 0, bitmap.width, bitmap.height), counts = new Map<string, number>();
    for (let at = 0; at < data.length; at += 4) {
      const colour = `rgb(${data[at]}, ${data[at + 1]}, ${data[at + 2]})`;
      counts.set(colour, (counts.get(colour) ?? 0) + 1);
    }
    return [...counts].sort((a, b) => b[1] - a[1]).map(([colour]) => colour);
  }, picture.toString("base64"));
}

// Asked for: with a high contrast theme "a person can see which page, Library type, tab and toggle is chosen" and "which
// sidebar item has the keyboard". Such a theme drops the fills that say so, and drew an outline around every item.
test("with a high contrast theme what is chosen stands out with its words readable, and only the item under the keyboard has an outline", async () => {
  const items = page.locator("[data-slot=sidebar-menu-button]");
  const light = page.locator("[data-theme=light]");
  const pairs: Record<string, [Locator, Locator]> = {
    "sidebar page": [items.nth(0), items.nth(1)],
    "toggle": [light.getByRole("button", { name: "Only installed" }), light.getByRole("button", { name: "Show hidden" })],
    "toggle in a group": [light.getByRole("button", { name: "All", exact: true }), light.getByRole("button", { name: "Off", exact: true })],
    "tab": [light.getByRole("tab", { name: "SKILL.md" }), light.getByRole("tab", { name: "Files" })],
  };
  const outlined = (selector: string) => page.locator(selector).evaluateAll((all) => all.filter((item) => getComputedStyle(item).outlineStyle !== "none").map((item) => item === document.activeElement));
  try {
    for (const colorScheme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme, forcedColors: "active" });
      const [ground] = await systemColours("Canvas");
      for (const [what, [chosen, other]] of Object.entries(pairs)) {
        const [fill, ...rest] = await drawnWords(chosen);
        const [plain] = await drawnWords(other);
        assert.equal(plain, ground, `a ${what} that is not chosen has no fill in ${colorScheme}`);
        assert.ok(contrast(fill, ground) >= 3, `the chosen ${what} is filled with ${fill} on ${ground}`);
        const words = Math.max(...rest.map((colour) => contrast(colour, fill)));
        assert.ok(words >= 4.5, `the words of the chosen ${what} are ${words.toFixed(2)}:1 on ${fill}`);
      }
      assert.deepEqual(await outlined("[data-slot^=sidebar-]"), [], `no part of the sidebar has an outline in ${colorScheme}`);
      await page.keyboard.press("Tab");
      for (const at of [0, 1]) {
        await items.nth(at).focus();
        assert.deepEqual(await outlined("[data-slot^=sidebar-]"), [true], `only the item under the keyboard has an outline in ${colorScheme}`);
      }
      await light.getByRole("button", { name: "More" }).press("Enter");
      await page.getByRole("menuitem", { name: "Copy" }).waitFor();
      await page.keyboard.press("ArrowDown");
      assert.deepEqual(await outlined("[role=menuitem]"), [true], `only the menu's item under the keyboard has an outline in ${colorScheme}`);
      await page.keyboard.press("Escape");
      await page.getByRole("menu").waitFor({ state: "detached" });
      await page.evaluate(() => (document.activeElement as HTMLElement).blur());
    }
  } finally {
    await page.emulateMedia({ colorScheme: null, forcedColors: null });
  }
});

// The calm look sets buttons and fields apart by a tint, not a line, and its review found them gone on tinted panels and
// on white boxes inside those. Named by the fill each one stands on.
test("a quiet button and a field show on the sheet, on a tinted box and on a sheet-coloured box inside one, in both themes", async () => {
  const fills = await page.evaluate(() => Object.fromEntries(["light", "dark"].map((theme) => [theme, Object.fromEntries([...document.querySelectorAll(`[data-theme=${theme}] [data-quiet-on]`)]
    .map((row) => [row.getAttribute("data-quiet-on"), [...row.children].map((control) => getComputedStyle(control).backgroundColor)]))])));
  const [sheet, tint, darkSheet, darkTint] = ["rgb(255, 255, 255)", "rgb(245, 245, 247)", "rgb(27, 27, 30)", "rgb(35, 35, 39)"].map((fill) => [fill, fill]);
  assert.deepEqual(fills, {
    light: { "bg-muted": sheet, "bg-surface": sheet, "bg-background": tint, "bg-card": tint, "bg-popover": tint },
    dark: { "bg-muted": darkSheet, "bg-surface": darkSheet, "bg-background": darkTint, "bg-card": darkTint, "bg-popover": darkTint },
  });
});

// The calm look's preview draws a 2 px violet ring around whatever the keyboard is on, and its review found switches
// left with the browser's own.
test("every kind of control the keyboard reaches shows the look's own ring", async () => {
  const slots = ["button", "checkbox", "switch", "input", "textarea", "native-select", "toggle", "tabs-trigger"];
  await page.keyboard.press("Tab");
  const rings: Record<string, string> = {};
  for (const slot of slots) rings[slot] = await page.evaluate(async (slot) => {
    const control = document.querySelector<HTMLElement>(`[data-theme=light] [data-slot=${slot}]`)!;
    control.focus({ preventScroll: true });
    // Some fade the ring in from their text's colour.
    await Promise.all(control.getAnimations().map((animation) => animation.finished.catch(() => undefined)));
    const { outlineStyle, outlineWidth, outlineColor } = getComputedStyle(control);
    return [control === document.activeElement, outlineStyle, outlineWidth, outlineColor].join(" ");
  }, slot);
  assert.deepEqual(rings, Object.fromEntries(slots.map((slot) => [slot, "true solid 2px rgb(106, 102, 224)"])));
});

// The calm look plan: "Scroll bars are thin and have no arrows", on every system. macOS lays its own over the page, where
// they take no room, unless its settings always show them.
test("a list's scroll bar is thinner than the system's own, has no arrows and takes the look's colour in both themes", async (t) => {
  const bars = await page.evaluate(() => {
    const box = document.createElement("div");
    // A colour of its own keeps this box on the system's bar, which the stylesheet replaces outside macOS.
    box.style.cssText = "all: initial; position: fixed; width: 100px; height: 100px; overflow-y: scroll; scrollbar-color: gray white";
    document.body.append(box);
    const own = box.offsetWidth - box.clientWidth;
    box.remove();
    const pane = document.querySelector<HTMLElement>("[data-slot=sidebar-inset] > div")!;
    // A test before this one can leave the list scrolled, and then a press that does nothing would pass.
    pane.scrollTo({ top: 0, behavior: "instant" });
    const { right, bottom } = pane.getBoundingClientRect();
    return {
      own,
      pane: pane.offsetWidth - pane.clientWidth,
      end: { x: right - (pane.offsetWidth - pane.clientWidth) / 2, y: bottom - 4 },
      page: pane.clientHeight,
      colours: ["light", "dark"].map((theme) => {
        const inside = document.querySelector(`[data-theme=${theme}] [data-slot=switch]`)!;
        const own = getComputedStyle(inside).scrollbarColor;
        return own === "auto" ? getComputedStyle(inside, "::-webkit-scrollbar-thumb").backgroundColor : own.replace(" rgba(0, 0, 0, 0)", "");
      }),
    };
  });
  t.diagnostic(`the system's own bar takes ${bars.own}px and a list's takes ${bars.pane}px`);
  assert.deepEqual(bars.colours, ["rgb(211, 211, 217)", "rgb(61, 61, 69)"]);
  if (!bars.own) return assert.equal(bars.pane, 0);
  assert.ok(bars.pane < bars.own && bars.pane > 0, `${bars.pane}px beside the system's ${bars.own}px`);
  // A press meets the bar as it was last drawn, which can still be scrolled or have a high contrast theme's arrows. A
  // picture draws it again first.
  await page.screenshot();
  // An arrow there would move the list by a few lines; the bar itself moves it by most of a page.
  await page.mouse.click(bars.end.x, bars.end.y);
  await page.waitForFunction((least) => document.querySelector("[data-slot=sidebar-inset] > div")!.scrollTop >= least, bars.page / 2, { timeout: 5000 })
    .catch(() => assert.fail("a press at the bar's end meets the bar, not an arrow"));
  await page.evaluate(() => document.querySelector("[data-slot=sidebar-inset] > div")!.scrollTo({ top: 0, behavior: "instant" }));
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
