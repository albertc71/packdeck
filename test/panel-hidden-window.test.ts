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
import { panelWindow, waitForDom } from "./panel-setup.ts";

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
  const panel = { doc, snapshots: 0, refuseScan: false, slow: null as Promise<void> | null };
  mount(async (name, input) => {
    if (name === "packdeck.snapshot") panel.snapshots++;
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
    show(visible: boolean) {
      Object.defineProperty(doc, "hidden", { configurable: true, value: !visible });
      doc.dispatchEvent(new dom.window.Event("visibilitychange"));
    },
    // As a CLI command outside the window makes it.
    makeOutside(name: string) {
      requests["packdeck.profile.create"]({ name });
      tell({ paths: [path.join(homes.packdeck, "profiles.json")], at: Date.now() });
    },
    // Presses Refresh while another Packdeck command holds the library, and waits for the reason to show.
    async refreshRefused() {
      panel.refuseScan = true;
      [...doc.querySelectorAll<HTMLButtonElement>("button")].find((node) => node.textContent?.trim() === "Refresh" || node.getAttribute("aria-label") === "Refresh")!.click();
      await waitForDom(doc, "the refusal is shown", () => doc.body.textContent?.includes("Another Packdeck command is running."));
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
