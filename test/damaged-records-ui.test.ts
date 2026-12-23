// Built panel against the real engine while profiles.json or state.json holds valid JSON of the wrong kind.
// Intent: the report that {} in profiles.json at start showed an empty library under "profiles.flatMap is not a function",
// and while Packdeck was open left Loadout on "profiles is not iterable" and Plugins without a list; and the ask that such
// a file shows an error naming it while the rest of the window stays usable.
import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { hookedLibrary } from "./hooked-library.ts";
import { panelWindow, waitForDom } from "./panel-setup.ts";

for (const [name, notice, what] of [["profiles.json", "profiles-error", "a list of profiles"], ["state.json", "state-error", "a record of changed agent settings"]] as const) {
  test(`a ${name} of the wrong kind is named above every screen, at start and while open, and all shows again once it is back`, async (t) => {
    const { dom, mount } = panelWindow(t);
    const doc = dom.window.document;
    let tell = (_event: { paths: string[]; at: number }) => {};
    Object.assign(dom.window, { packdeckWatch: { onChange: (listener: typeof tell) => { tell = listener; return () => {}; } } });
    const { engine, requests, at } = hookedLibrary(t);
    engine.setLoadoutView("on");
    const file = at(name), saved = fs.readFileSync(file, "utf8");
    const write = (text: string) => { fs.writeFileSync(file, text); tell({ paths: [file], at: Date.now() }); };
    const content = () => doc.querySelector("#content")?.textContent ?? "";
    const said = () => doc.querySelector(`[data-testid="${notice}"]`)?.textContent ?? "";
    const button = (text: string) => [...doc.querySelectorAll<HTMLButtonElement>("button")].find((node) => node.textContent?.trim() === text);
    const shown = (screen: string, words: string) => waitForDom(doc, `${screen} shows ${words}`, () => doc.querySelector("#app[aria-busy=false]") && content().includes(words));
    const open = async (view: string, words: string) => {
      doc.querySelector<HTMLButtonElement>(`#nav [data-focus-key="nav:${view === "plugins" ? "settings" : view}"]`)!.click();
      if (view === "plugins") {
        await waitForDom(doc, "Settings leads to Plugins", () => button("Open Plugins and History"));
        button("Open Plugins and History")!.click();
      }
      await shown(view, words);
    };
    const unread = name === "profiles.json";
    const badge = () => doc.querySelector('[data-slot="packdeck-brand"] [data-slot="badge"]')?.textContent;

    fs.writeFileSync(file, "{}\n");
    mount(async (request, input) => requests[request](input));
    for (const text of ["{}\n", "[null]\n"]) {
      write(text);
      await waitForDom(doc, `${text} is named`, () => said().startsWith(`${name} is not ${what}; fix it or put back a working copy in the Packdeck folder.`));
      await open("skills", "All Skills");
      button("All Skills")!.click();
      await shown("Skills", "code-review");
      await open("loadout", "code-review");
      await open("plugins", "team");
      await open("settings", "Restore");
      await open("studio", "Your drafts and replies will appear here.");
      await open("profiles", unread ? "Your profiles cannot be shown" : "Daily");
      assert.ok(said(), "the last screen keeps the error in sight");
      assert.equal(badge(), unread ? "Profiles not read" : "1 profile on");
      assert.ok(!button("Create first profile") && !button("Save my current setup"), "the window does not say there are no profiles");
      assert.ok(!doc.querySelector('[data-testid="dedupe-banner"]'), "the duplicate check does not name the file a second time");

      write(saved);
      await waitForDom(doc, "the error goes once the file is back", () => said() === "");
      await shown("Profiles", "Review");
      assert.equal(badge(), "1 profile on");
    }
  });
}
