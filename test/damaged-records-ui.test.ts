// Built panel against the real engine while profiles.json or state.json holds valid JSON of the wrong kind.
// Intent: the report that {} in profiles.json at start showed an empty library under "profiles.flatMap is not a function",
// and while Packdeck was open left Loadout on "profiles is not iterable" and Plugins without a list; and the ask that such
// a file shows an error naming it while the rest of the window stays usable. VISION.md: "Failures are named, never
// guessed": no screen calls a pack's part inactive or asks for a first profile while the profiles are only unread.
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
    const { engine, requests, pack, at } = hookedLibrary(t);
    engine.setLoadoutView("on");
    const tickets = engine.mcpServers().find((item) => item.packId === pack.id)!;
    engine.allowPart(tickets.id, tickets.approvalHash!);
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
    const press = async (selector: string) => {
      await waitForDom(doc, selector, () => doc.querySelector(selector));
      doc.querySelector<HTMLElement>(selector)!.click();
    };
    // What the window says of the pack's skill and tool server, which only the profiles tell to be active or not.
    const activity = async () => {
      const attribute = (selector: string, name = "title") => doc.querySelector(selector)?.getAttribute(name) ?? "";
      const card = `[data-mcp-id="${tickets.id}"]`, page = '[data-testid="mcp-overview"]', cell = '[data-matrix-cell="team:skills/test-first::claude"]';
      const told = [attribute('[data-focus-key="skill-switch:team:skills/test-first"]')];
      await press('[data-focus-key="skills-layout:matrix"]');
      await waitForDom(doc, "the matrix", () => doc.querySelector(cell));
      told.push(attribute(`${cell} [aria-label]`, "aria-label"));
      await press('[data-focus-key="skills-layout:grid"]');
      await press('[data-focus-key="hub-tab:mcp"]');
      await waitForDom(doc, "the tool server", () => doc.querySelector(card));
      told.push(attribute(`${card} [title^="A"]`));
      await press(card);
      await waitForDom(doc, "the tool server's page", () => doc.querySelector(page));
      told.push(doc.querySelector(page)!.textContent!);
      await press('[aria-label="Close inspector"]');
      await press('[data-focus-key="hub-tab:skills"]');
      await press('[data-focus-key="skills-mode:packs"]');
      await press('[data-focus-key="pack:team"]');
      await waitForDom(doc, "the pack", () => content().includes("sql-review"));
      told.push(content());
      return told;
    };
    const badge = () => doc.querySelector('[data-slot="packdeck-brand"] [data-slot="badge"]')?.textContent;

    fs.writeFileSync(file, "{}\n");
    mount(async (request, input) => requests[request](input));
    for (const text of ["{}\n", "[null]\n"]) {
      write(text);
      await waitForDom(doc, `${text} is named`, () => said().startsWith(`${name} is not ${what}; fix it or put back a working copy in the Packdeck folder.`));
      await open("skills", "All Skills");
      button("All Skills")!.click();
      await shown("Skills", "code-review");
      for (const words of await activity()) {
        assert.equal(words.includes("Your profiles could not be read"), unread, words);
        assert.ok(!/inactive|not (?:currently )?active|not present|not placed in[^.]*profile/.test(words), words);
      }
      assert.ok(!button("New profile"), "no screen asks for a first profile");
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
