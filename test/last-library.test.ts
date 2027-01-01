// Intent: PACK-575 lesson 5 - Packdeck shows the last known library at launch, with its switches locked until it has
// checked the files.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createLastLibrary, libraryKey } from "../desktop/src/last-library.ts";
import { openEngine } from "../src/engine.ts";
import { createPanelRequests } from "../src/panel-requests.ts";
import { homesFromEnv } from "../src/paths.ts";
import { fixtures, panelWindow, tick, waitForDom } from "./panel-setup.ts";

// What the panel may ask while the check runs. Any other request could change something.
const READS = new Set(["packdeck.snapshot", "packdeck.draft.list", "packdeck.send.list", "packdeck.parts", "packdeck.read", "packdeck.routes.recent", "packdeck.plugins.check", "packdeck.doctor", "packdeck.plugins.staged"]);

// Rule: until this launch's own check has answered, no switch press and no tray command changes anything, and a library
// from the last launch is on screen only while that check runs. Every kind of saved copy, both ends of the check, both
// orders of the two answers, with every switch on the screen pressed after each step and a tray menu command waiting
// from the start. Buttons outside the switches' lock are not covered: Install and Remove command, a hook's Run test and
// guardrail buttons, and terminal launch.
const copies = ["whole", "none", "cut short", "refused"] as const;
for (const copy of copies) for (const check of ["passes", "fails"] as const) for (const first of ["copy", "check"] as const) {
  test(`saved copy ${copy}, check ${check}, ${first} answers first: switches and the tray wait for the check`, async (t) => {
    let endCheck!: () => void;
    const checked = new Promise<void>((resolve) => { endCheck = resolve; });
    let handCopy!: () => void;
    const handed = new Promise<void>((resolve) => { handCopy = resolve; });
    // Registered before panelWindow's own cleanup, which waits for every request still held.
    t.after(() => { endCheck(); handCopy(); });
    const { dir, dom, mount } = panelWindow(t);
    const homes = { packdeck: path.join(dir, "packdeck"), claude: path.join(dir, "claude"), codex: path.join(dir, "codex"), gemini: path.join(dir, "gemini"), grok: path.join(dir, "grok"), skillRoots: [] };
    const requests = createPanelRequests(openEngine({ home: homes.packdeck, homes, allowRoots: [dir], registerWithCli: false }));
    requests["packdeck.add"]({ source: path.join(fixtures, "pstack"), folders: [] });
    requests["packdeck.profile.create"]({ name: "From last time" });
    const text = JSON.stringify(requests["packdeck.snapshot"]());
    requests["packdeck.profile.rename"]({ name: "From last time", nextName: "On disk now" });

    const asked: string[] = [];
    let start!: () => void;
    const started = new Promise<void>((resolve) => { start = resolve; });
    (dom.window as any).packdeckLastLibrary = async () => {
      await handed;
      if (copy === "refused") throw new Error("Unknown sender");
      return copy === "none" ? null : copy === "whole" ? text : text.slice(0, text.length / 2);
    };
    (dom.window as any).packdeckTray = {
      onCommand: () => () => {},
      takePending: async () => [{ kind: "toggle", name: "On disk now", enabled: true }],
    };
    mount(async (name, input) => {
      asked.push(name);
      if (name === "packdeck.snapshot") {
        start();
        await checked;
        if (check === "fails") throw new Error("The scan failed");
      }
      return structuredClone(requests[name](input));
    });
    const doc = dom.window.document;
    const writes = () => asked.filter((name) => !READS.has(name));
    const asks = () => Boolean(doc.querySelector('[role="dialog"], [role="alertdialog"]'));
    const settle = async () => { for (let turn = 0; turn < 5; turn++) await tick(); };
    const shows = (name: string) => Boolean(doc.querySelector("#content")?.textContent?.includes(name));
    const press = () => { for (const control of doc.querySelectorAll<HTMLButtonElement>('[role="switch"]')) control.click(); };
    await started;
    press();

    const copyAnswers = async () => { handCopy(); await settle(); };
    const checkAnswers = async () => { assert.deepEqual(writes(), []); endCheck(); await waitForDom(doc, "the check ends", () => doc.querySelector("#app[aria-busy=false]")); await settle(); };
    if (first === "copy") {
      await copyAnswers();
      assert.equal(shows("From last time"), copy === "whole");
      assert.equal(doc.querySelectorAll('[role="switch"]').length > 0, copy === "whole");
      assert.ok(doc.querySelector("#app[aria-busy=true]"));
      press();
      await settle();
      assert.equal(asks(), false);
      await checkAnswers();
    } else {
      await checkAnswers();
      await copyAnswers();
    }
    assert.equal(shows("From last time"), false);
    assert.equal(doc.body.textContent!.includes("Checking…"), false);
    assert.equal(shows("On disk now"), check === "passes");
    const switches = [...doc.querySelectorAll<HTMLButtonElement>('[role="switch"]')];
    assert.equal(switches.length > 0, check === "passes");
    assert.ok(switches.every((control) => !control.disabled));
    assert.equal(doc.body.textContent!.includes("The scan failed"), check === "fails");
    // The tray's command asks for its confirmation on the checked library, and only there.
    if (check === "passes") await waitForDom(doc, "the tray's command asks", asks);
    else assert.equal(asks(), false);
    assert.deepEqual(writes(), []);
  });
}

// Rule: what a launch gets back is exactly what the last one kept, and only when the same engine reads the same folders.
test("a kept library is handed back unchanged to the same engine and folders, and to no other", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-last-library-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const engines = ["one", "two"].map((name) => path.join(dir, name));
  for (const engine of engines) fs.writeFileSync(engine, engine);
  const homes = ["ada", "bo"].map((name) => homesFromEnv({ PACKDECK_HOME: path.join(dir, name) }, dir));
  const service = openEngine({ home: path.join(dir, "ada"), homes: homes[0], allowRoots: [dir], registerWithCli: false });
  const library = createPanelRequests(service)["packdeck.snapshot"]();
  const file = path.join(dir, "settings", "last-library.json");
  for (const engine of engines) for (const home of homes) {
    const key = libraryKey(engine, home);
    const kept = createLastLibrary(file, key);
    // Nothing is kept before the key is known.
    await key;
    kept.keep(library);
    kept.flush();
    for (const otherEngine of engines) for (const otherHome of homes) {
      const text = await createLastLibrary(file, libraryKey(otherEngine, otherHome)).read();
      assert.equal(text, otherEngine === engine && otherHome === home ? JSON.stringify(library) : null);
    }
  }
});

// Intent: the same lesson, for every section the panel opens: no switch works before the check has answered. Keeping
// Packdeck in the tray is the app's own setting, which no request to the engine carries, so its bridge is watched too.
test("every section's switches stay locked until the check ends, the tray setting's too", async (t) => {
  let endCheck!: () => void;
  const checked = new Promise<void>((resolve) => { endCheck = resolve; });
  t.after(() => endCheck());
  const { dir, dom, mount } = panelWindow(t);
  const homes = { packdeck: path.join(dir, "packdeck"), claude: path.join(dir, "claude"), codex: path.join(dir, "codex"), gemini: path.join(dir, "gemini"), grok: path.join(dir, "grok"), skillRoots: [] };
  const requests = createPanelRequests(openEngine({ home: homes.packdeck, homes, allowRoots: [dir], registerWithCli: false }));
  requests["packdeck.add"]({ source: path.join(fixtures, "pstack"), folders: [] });
  requests["packdeck.profile.create"]({ name: "Daily" });
  const text = JSON.stringify(requests["packdeck.snapshot"]());
  const kept: boolean[] = [];
  (dom.window as any).packdeckLastLibrary = async () => text;
  (dom.window as any).packdeckTray = {
    onCommand: () => () => {},
    takePending: async () => [],
    keep: async () => ({ on: true, available: true }),
    setKeep: async (on: boolean) => { kept.push(on); return { on, available: true }; },
  };
  mount(async (name, input) => {
    if (name === "packdeck.snapshot") await checked;
    return structuredClone(requests[name](input));
  });
  const doc = dom.window.document;
  const switches = () => [...doc.querySelectorAll<HTMLButtonElement>('[role="switch"]')];
  const tray = () => doc.querySelector<HTMLButtonElement>('[role="switch"][aria-label="Keep Packdeck in the tray"]');
  await waitForDom(doc, "the last library", () => doc.querySelector('[data-focus-key="nav:settings"]') && doc.body.textContent!.includes("Checking…"));
  const seen: Record<string, number> = {};
  for (const section of doc.querySelectorAll<HTMLButtonElement>('[data-focus-key^="nav:"]')) {
    const name = section.getAttribute("aria-label")!;
    section.click();
    // Each section is loaded the first time it opens.
    await waitForDom(doc, `${name} opens`, () => section.getAttribute("aria-current") === "page" && doc.querySelector("#content button"));
    // On, as the bridge says, so what keeps it disabled from here is the check alone.
    if (name === "Settings") await waitForDom(doc, "the tray setting", () => tray()?.getAttribute("aria-checked") === "true");
    const unlocked = switches().filter((control) => !control.disabled).map((control) => control.getAttribute("aria-label"));
    assert.deepEqual(unlocked, [], `${name} has no working switch`);
    seen[name] = switches().length;
    for (const control of switches()) control.click();
  }
  assert.ok(seen.Home > 0 && seen.Library > 0 && seen.Settings > 1, JSON.stringify(seen));
  assert.deepEqual(kept, []);
  endCheck();
  await waitForDom(doc, "the check ends", () => doc.querySelector("#app[aria-busy=false]"));
  await waitForDom(doc, "the tray setting unlocks", () => tray()?.disabled === false);
  tray()!.click();
  await tick();
  assert.deepEqual(kept, [false]);
});
