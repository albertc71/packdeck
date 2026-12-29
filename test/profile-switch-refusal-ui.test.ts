import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import type { TrayCommand } from "../desktop/src/tray.ts";
import { openEngine } from "../src/engine.ts";
import { createPanelRequests } from "../src/panel-requests.ts";
import { defaultHomes } from "../src/paths.ts";
import { passesThrough } from "./agent-folders.ts";
import { denyRead, readsEverything } from "./deny-read.ts";
import { fixtures, markProfileConfirmed, panelWindow, profileSwitch, waitForDom } from "./panel-setup.ts";

// A direct switch once still counted Codex as ready beside the error about it closing. The first error must reflect the
// remaining agents, whether or not the panel hears about the file change. VISION.md: failures are named, never guessed.
// The sidebar mentions agents only while one can't open, so its row is absent until the refusal.
for (const action of ["on", "off", "use only", "all off", "undo"]) {
  const dailyOn = action !== "undo";
  const releaseOn = action === "off" || action === "all off" || action === "undo";
  for (const event of ["none", "during write", "during read"]) {
    test(`direct profile ${action}: Home and the sidebar reflect the closed folder at refusal, notification: ${event}`, {
      skip: readsEverything || passesThrough,
    }, async (t) => {
      const { dom, dir, mount } = panelWindow(t);
      const doc = dom.window.document;
      const homes = defaultHomes(dir);
      for (const home of [homes.claude, homes.codex, homes.gemini, homes.grok]) fs.mkdirSync(home, { recursive: true });
      const settings = path.join(homes.codex, "config.toml");
      let notify: (change: { paths: string[]; at: number }) => void;
      let tray: (command: TrayCommand) => void;
      dom.window.packdeckWatch = { onChange(listener) { notify = listener; return () => {}; } };
      dom.window.packdeckTray = { onCommand(listener) { tray = listener; return () => {}; }, takePending: async () => [] };
      let armed = action !== "undo";
      let switching = false;
      let reopen: (() => void) | undefined;
      const engine = openEngine({
        home: homes.packdeck, homes, allowRoots: [dir], registerWithCli: false,
        beforeWrite(file) {
          if (!switching || reopen || file !== settings) return;
          reopen = denyRead(homes.codex);
          if (event === "during write") notify({ paths: [file], at: Date.now() });
        },
      });
      const requests = createPanelRequests(engine);
      const pack = engine.add(path.join(fixtures, "matt"));
      for (const [name, skill] of [["Daily", "tdd"], ["Release", "grill-with-docs"]]) {
        engine.createProfile(name);
        engine.addToProfile(name, pack.id, skill);
        markProfileConfirmed(dom, requests, name);
      }
      engine.on("Daily");
      if (action === "off" || action === "all off") engine.on("Release");
      let refusal = "";
      mount(async (name, input) => {
        if (armed && (name === "packdeck.profile.switch" || name === "packdeck.profile.use" || name === "packdeck.profile.allOff" || name === "packdeck.plugins.apply")) {
          switching = true;
          if (name === "packdeck.plugins.apply") {
            reopen = denyRead(homes.codex);
            if (event === "during write") notify({ paths: [settings], at: Date.now() });
          }
          try { return await requests[name](input); }
          catch (error) { refusal = (error as Error).message; throw error; }
        }
        if (name === "packdeck.snapshot" && switching && event === "during read") {
          switching = false;
          notify({ paths: [settings], at: Date.now() });
        }
        return requests[name](input);
      });
      const sidebar = () => doc.querySelector('[role="complementary"] button[aria-label*="agents ready"]')?.getAttribute("aria-label");
      const home = () => doc.querySelector("#content h1 + p")?.textContent;
      await waitForDom(doc, "Home with both switches", () => doc.querySelector('#app[aria-busy=false] [data-focus-key="profile-switch:Release"]'));
      assert.equal(sidebar(), undefined);
      assert.match(home()!, /in all 4 agents/);
      try {
        if (action === "use only") tray!({ kind: "use", name: "Release", exclusive: true });
        else if (action === "all off") {
          tray!({ kind: "confirmOff" });
          const confirm = () => [...doc.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find((button) => button.textContent === "Turn off profiles");
          await waitForDom(doc, "the confirmation for all profiles", confirm);
          confirm()!.click();
        } else if (action === "undo") {
          tray!({ kind: "use", name: "Release", exclusive: true });
          const undo = () => doc.querySelector<HTMLButtonElement>('#app[aria-busy=false] [data-focus-key="undo"]');
          await waitForDom(doc, "the multi-profile Undo button", () =>
            undo() &&
            profileSwitch(doc, "Daily").getAttribute("aria-checked") === "false" &&
            profileSwitch(doc, "Release").getAttribute("aria-checked") === "true"
          );
          assert.equal(sidebar(), undefined);
          assert.match(home()!, /in all 4 agents/);
          armed = true;
          undo()!.click();
        } else profileSwitch(doc, "Release").click();
        await waitForDom(doc, "the first error", () => {
          const error = doc.querySelector("#messages .error .text");
          if (!error) return false;
          assert.ok(reopen && (action === "undo" ? refusal.includes("Codex") : refusal.includes(homes.codex)), refusal);
          assert.equal(error.textContent, refusal);
          assert.equal(sidebar(), "3 agents ready, 1 can't open: Codex");
          assert.match(home()!, /in all 3 agents/);
          assert.equal(profileSwitch(doc, "Daily").getAttribute("aria-checked"), String(dailyOn));
          assert.equal(profileSwitch(doc, "Release").getAttribute("aria-checked"), String(releaseOn));
          assert.ok(!doc.querySelector('[data-testid="undo-message"]'));
          assert.ok(!doc.querySelector('[data-testid="switch-preview"]'));
          return true;
        });
      } finally {
        reopen?.();
      }
    });
  }
}
