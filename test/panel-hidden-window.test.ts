// Built panel against the real engine while its window is hidden and shown, or an action runs.
// Intent source: PACK-609. A hidden window waits, then refreshes once when shown, and a change to a listed file still
// appears without Refresh.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { openEngine } from "../src/engine.ts";
import { createPanelRequests } from "../src/panel-requests.ts";
import { chooseMenu, markProfileConfirmed, panelWindow, profileSwitch, waitForDom } from "./panel-setup.ts";

type Change = { paths: string[]; at: number };

// Longer than the panel gathers changes before it refreshes.
const QUIET_MS = 400;

async function open(t: TestContext) {
  const { dir, dom, mount } = panelWindow(t);
  const doc = dom.window.document;
  let tell = (_event: Change) => {};
  Object.assign(dom.window, { packdeckWatch: { onChange: (listener: typeof tell) => { tell = listener; return () => {}; } } });
  const homes = { packdeck: path.join(dir, "packdeck"), claude: path.join(dir, "claude"), codex: path.join(dir, "codex"), gemini: path.join(dir, "gemini"), grok: path.join(dir, "grok"), skillRoots: [] };
  fs.mkdirSync(homes.packdeck, { recursive: true });
  const requests = createPanelRequests(openEngine({ home: homes.packdeck, homes, allowRoots: [dir], registerWithCli: false }));
  requests["packdeck.profile.create"]({ name: "Daily" });
  const panel = { doc, snapshots: 0, refuseScan: false, duringSwitch: null as (() => void) | null, refuseSnapshot: false, slow: null as Promise<void> | null };
  mount(async (name, input) => {
    if (name === "packdeck.snapshot") panel.snapshots++;
    if (name === "packdeck.snapshot" && panel.refuseSnapshot) {
      panel.refuseSnapshot = false;
      throw new Error("Packdeck could not read profiles.json (EACCES).");
    }
    if (name === "packdeck.profile.switch") panel.duringSwitch?.();
    if (name === "packdeck.snapshot" && panel.slow) {
      const answer = requests[name](input);
      await panel.slow;
      return answer;
    }
    if (name === "packdeck.scan" && panel.refuseScan) throw new Error("Another Packdeck command is running.");
    return requests[name](input);
  });
  await waitForDom(doc, "the first profile is drawn", () => doc.querySelector("#app[aria-busy=false]") && doc.body.textContent?.includes("Daily"));
  return {
    panel,
    // Switches a profile the person has confirmed before, so it switches at once and offers Undo.
    async switchOn(name: string) {
      markProfileConfirmed(dom, requests, name);
      profileSwitch(doc, name).click();
      await waitForDom(doc, "the switch's Undo", () => doc.querySelector('#app[aria-busy=false] [data-testid="undo-message"]'));
      return doc.querySelector('[data-testid="undo-message"]')!.textContent;
    },
    async undo() {
      [...doc.querySelectorAll<HTMLButtonElement>('[data-testid="undo-message"] button')].find((node) => node.textContent === "Undo")!.click();
      await waitForDom(doc, "the undone switch", () => doc.querySelector("#app[aria-busy=false]") && requests["packdeck.snapshot"]({}).profiles.every((profile: { on: boolean }) => !profile.on));
      return doc.querySelector('[data-testid="undo-message"]')!.textContent;
    },
    show(visible: boolean) {
      Object.defineProperty(doc, "hidden", { configurable: true, value: !visible });
      doc.dispatchEvent(new dom.window.Event("visibilitychange"));
    },
    // As a CLI command outside the window makes it.
    makeOutside(name: string) {
      requests["packdeck.profile.create"]({ name });
      tell({ paths: [path.join(homes.packdeck, "profiles.json")], at: Date.now() });
    },
    // Presses Refresh, under View in the Library, while another Packdeck command holds the library, waits for the reason and goes Home.
    async refreshRefused() {
      const press = async (key: string) => {
        const button = () => doc.querySelector<HTMLButtonElement>(`[data-focus-key="${key}"]:enabled`);
        await waitForDom(doc, key, button);
        button()!.click();
      };
      panel.refuseScan = true;
      await press("nav:skills");
      await waitForDom(doc, "the Library's View button", () => doc.querySelector("#library-view:enabled"));
      await chooseMenu(doc, "View", "Refresh");
      await waitForDom(doc, "the refusal is shown", () => doc.body.textContent?.includes("Another Packdeck command is running."));
      await press("nav:profiles");
    },
    shows: (name: string) => waitForDom(doc, `${name} is drawn`, () => doc.querySelector("#app[aria-busy=false]") && doc.body.textContent?.includes(name)),
  };
}

test("a hidden window reads nothing for changes made meanwhile, and reads once when it is shown", async (t) => {
  const { panel, show, makeOutside, shows } = await open(t);
  show(false);
  const before = panel.snapshots;
  for (const name of ["Review", "Writing", "Release"]) {
    makeOutside(name);
    await delay(QUIET_MS);
  }
  assert.equal(panel.snapshots, before);

  show(true);
  await shows("Release");
  await delay(QUIET_MS);
  assert.equal(panel.snapshots, before + 1);

  show(false);
  show(true);
  await delay(QUIET_MS);
  assert.equal(panel.snapshots, before + 1, "nothing changed while it was hidden this time");
});

test("a window shown just after a change still reads once", async (t) => {
  const { panel, show, makeOutside, shows } = await open(t);
  show(false);
  makeOutside("Review");
  await delay(QUIET_MS);
  const before = panel.snapshots;
  makeOutside("Writing");
  show(true);
  await shows("Writing");
  await delay(QUIET_MS);
  assert.equal(panel.snapshots, before + 1);
});

test("a change that waits while an action fails is still shown", async (t) => {
  const { show, makeOutside, refreshRefused, shows } = await open(t);
  show(false);
  makeOutside("Review");
  await delay(QUIET_MS);
  await refreshRefused();
  show(true);
  await shows("Review");
});

// The engine takes each snapshot it answered as read, so it says nothing more about a change that only a dropped one held.
test("a change whose refresh is overtaken by an action that fails is still shown", async (t) => {
  const { panel, makeOutside, refreshRefused, shows } = await open(t);
  const before = panel.snapshots;
  let answer = () => {};
  panel.slow = new Promise((resolve) => { answer = resolve; });
  makeOutside("Review");
  for (let i = 0; i < 100 && panel.snapshots === before; i++) await delay(20);
  assert.equal(panel.snapshots, before + 1, "the change is being read");
  await refreshRefused();
  panel.slow = null;
  answer();
  await shows("Review");
});

// Intent: the refresh step PACK-609 and the approved Home both change. A switch keeps its Undo, and a file change that comes
// in during it is not forgotten when the switch's own reading of the library fails.
test("a change heard during a switch is shown after the switch's read fails, and the switch keeps its Undo", async (t) => {
  const { panel, makeOutside, switchOn, undo, shows } = await open(t);
  panel.duringSwitch = () => { panel.duringSwitch = null; panel.refuseSnapshot = true; makeOutside("Review"); };
  assert.equal(await switchOn("Daily"), "Daily is onUndo");
  await shows("Packdeck could not read profiles.json (EACCES).");
  await shows("Review");
  assert.equal(await undo(), "Daily is offUndo");
});

test("a change heard during a switch is read once, with the switch, and the switch keeps its Undo", async (t) => {
  const { panel, makeOutside, switchOn, shows } = await open(t);
  const before = panel.snapshots;
  panel.duringSwitch = () => { panel.duringSwitch = null; makeOutside("Review"); };
  assert.equal(await switchOn("Daily"), "Daily is onUndo");
  await shows("Review");
  await delay(QUIET_MS);
  assert.equal(panel.snapshots, before + 1);
});
