// Built panel against the real engine while approvals.json or disabled-hooks.json holds valid JSON of the wrong kind.
// Intent: the ask that such a file shows an error naming it while the rest of the window stays usable. VISION.md:
// "Failures are named, never guessed": no screen calls a hook or tool server unapproved while its yes is only unread.
import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { hookTitle } from "../desktop/src/panel/hub-shared.ts";
import { ADVICE, hookedLibrary } from "./hooked-library.ts";
import { chooseFilter, closePanel, confirmButton, openItem, openPart, openProfile, panelWindow, profileSwitch, waitForDom, waitForResults } from "./panel-setup.ts";

for (const [name, notice, what] of [["approvals.json", "approvals-error", "a list of approvals"], ["disabled-hooks.json", "disabled-hooks-error", "a list of switched-off hooks"]] as const) {
  test(`a ${name} of the wrong kind is named above every screen, at start and while open, and all shows again once it is back`, async (t) => {
    const { dom, mount } = panelWindow(t);
    const doc = dom.window.document;
    let tell = (_event: { paths: string[]; at: number }) => {};
    Object.assign(dom.window, { packdeckWatch: { onChange: (listener: typeof tell) => { tell = listener; return () => {}; } } });
    const { engine, requests, pack, at, hook } = hookedLibrary(t);
    engine.setLoadoutView("on");
    const tickets = engine.mcpServers().find((item) => item.packId === pack.id)!;
    engine.allowPart(tickets.id, tickets.approvalHash!);
    const lint = engine.hooks().find((item) => item.command === "npm run lint")!.id;
    engine.toggleHook(lint, false);
    const ledger = name === "approvals.json", file = at(name), saved = fs.readFileSync(file, "utf8");
    const write = (text: string) => { fs.writeFileSync(file, text); tell({ paths: [file], at: Date.now() }); };
    const content = () => doc.querySelector("#content")?.textContent ?? "";
    const said = () => doc.querySelector(`[data-testid="${notice}"]`)?.textContent ?? "";
    const button = (text: string) => [...doc.querySelectorAll<HTMLButtonElement>("button")].find((node) => node.textContent?.trim() === text);
    const press = async (selector: string) => {
      await waitForDom(doc, selector, () => doc.querySelector(selector));
      doc.querySelector<HTMLElement>(selector)!.click();
    };
    const open = async (view: string, words: string) => {
      await press(`#nav [data-focus-key="nav:${view === "plugins" ? "settings" : view}"]`);
      if (view === "plugins") {
        await waitForDom(doc, "Settings leads to Plugins", () => button("Open Plugins and History"));
        button("Open Plugins and History")!.click();
      }
      await waitForDom(doc, `${view} shows ${words}`, () => doc.querySelector("#app[aria-busy=false]") && content().includes(words));
    };
    const stop = `[data-hook-id="${hook("Stop").id}"]`, off = `[data-hook-id="${lint}"]`, server = `[data-mcp-id="${tickets.id}"]`;
    const names = [hookTitle(hook("Stop")), "tickets"];
    // What the window says of the pack's approved hook and tool server: in the lists, in their own panels, among the pack's
    // contents and on the page of the profile that holds them; which of On and Off lists them, whether their agents or
    // names are drawn as off, which buttons for a yes are offered, and whether the hook Packdeck switched off is listed.
    const approvals = async () => {
      await open("skills", "code-review");
      const told: string[] = [], offered: string[] = [], filtered: string[] = [], faded: string[] = [];
      let listed = false;
      for (const [tab, selector, kind] of [["hooks", stop, "hook"], ["mcp", server, "mcp"]] as const) {
        await press(`[data-focus-key="hub-tab:${tab}"]`);
        await waitForDom(doc, tab, () => doc.querySelector(selector));
        listed ||= Boolean(doc.querySelector(off));
        told.push(doc.querySelector(selector)!.textContent!);
        if (doc.querySelector(`${selector} [role="img"]`)!.classList.contains("grayscale")) faded.push(kind);
        if (doc.querySelector(`${selector} [data-focus-key*="-inspect:"]`)!.classList.contains("text-muted-foreground")) faded.push(`${kind} name`);
        for (const status of ["on", "off"]) {
          await chooseFilter(doc, "Filter by status", status);
          if (doc.querySelector(selector)) filtered.push(`${kind} ${status}`);
        }
        await chooseFilter(doc, "Filter by status", "all");
        await press('[aria-label="Close filters"]');
        await waitForDom(doc, `${tab} without a filter`, () => doc.querySelector(selector));
        const panel = await openItem(doc, doc.querySelector(selector));
        told.push(panel.querySelector(`[data-testid="${kind}-approval-panel"]`)!.textContent!);
        for (const choice of ["approve", "deny"]) if (panel.querySelector(`[data-focus-key="${kind}-${choice}"]`)) offered.push(`${kind} ${choice}`);
        if (kind === "hook") {
          await openPart(doc, "files");
          await press(`[data-focus-key="pack-contents-toggle:${pack.id}"]`);
          const contents = () => [...doc.querySelectorAll(`[data-testid="contents:pack-contents-toggle:${pack.id}"] button`)].map((row) => row.textContent!).filter((words) => names.some((item) => words.startsWith(item)));
          await waitForDom(doc, "the pack's contents", () => contents().length);
          told.push(...contents());
        }
        await closePanel(doc);
      }
      await press('[data-focus-key="hub-tab:skills"]');
      await openProfile(doc, "Daily");
      const held = [...doc.querySelectorAll('[data-testid="profile-page"] li')].filter((row) => names.some((item) => row.textContent!.startsWith(item)));
      told.push(...held.map((row) => row.textContent!));
      faded.push(...held.filter((row) => row.querySelector("button span span")!.classList.contains("text-muted-foreground")).map(() => "profile's page"));
      await open("profiles", "Daily");
      return { told, listed, offered, filtered, faded };
    };
    // The preview of turning Daily off: how it describes each part without a yes, whether it can be confirmed, and its words.
    const preview = async () => {
      profileSwitch(doc, "Daily").click();
      const dialog = () => doc.querySelector('[role="dialog"]');
      await waitForDom(doc, "the preview", () => dialog()?.querySelector('[aria-label="Parts that run code"]') && !dialog()!.textContent!.includes("Checking what will change"));
      const code = [...dialog()!.querySelectorAll('[aria-label="Parts that run code"] li')].map((row) => row.textContent!);
      const ready = !confirmButton(doc)!.disabled, words = dialog()!.textContent!;
      button("Cancel")!.click();
      await waitForDom(doc, "the preview closes", () => !dialog());
      return { code, ready, words };
    };

    fs.writeFileSync(file, "null\n");
    mount(async (request, input) => requests[request](input));
    for (const text of ["null\n", "[null]\n"]) {
      write(text);
      await waitForDom(doc, `${text} is named`, () => said().startsWith(`${name} is not ${what}; ${ADVICE}.`));
      const { told, listed, offered, filtered, faded } = await approvals();
      assert.equal(told.length, 8, "two rows, two panels, two of the pack's contents and two lines on the profile's page");
      for (const words of told) assert.deepEqual([words.includes("Approval not read"), /needs your yes|until you say yes|no exact file|changed/i.test(words)], [ledger, false], words);
      assert.deepEqual(faded, []);
      assert.deepEqual([listed, offered, filtered], ledger ? [true, [], []] : [false, ["hook deny", "mcp deny"], ["hook on", "mcp on"]]);
      const { code, ready, words } = await preview();
      assert.deepEqual(code.map((row) => [row.includes("Approval not read"), row.includes("Off until you say yes")]), ledger ? [[true, false], [true, false], [true, false]] : [[false, true]], code.join("\n"));
      assert.deepEqual([ready, words.includes(name)], [!ledger, ledger], words);
      await open("loadout", "code-review");
      const placed = [...doc.querySelectorAll('[data-testid="loadout-entry:mcp:tickets"]')].map((row) => [row.getAttribute("data-resolution"), row.textContent!.includes("Approval not read")]);
      assert.deepEqual(placed, [ledger ? ["approval-unread", true] : ["active", false]]);
      await open("plugins", "team");
      await open("settings", "Restore");
      button("Restore settings")!.click();
      await waitForDom(doc, "what Restore will do", () => doc.querySelector('[data-testid="restore-list"]'));
      const kept = [...doc.querySelectorAll('[data-testid="restore-list"] section')].find((group) => group.textContent!.startsWith("Left as they are"))?.textContent ?? "";
      const confirmation = doc.querySelector('[role="dialog"]')!.textContent!;
      assert.ok(kept.includes(name), kept);
      assert.deepEqual([/every setting/.test(confirmation), confirmation.includes("If approvals.json or disabled-hooks.json cannot be read, Restore leaves that file as it is.")], [false, true], confirmation);
      // Returning the switched-off items keeps every yes, so only the record of the hooks can hold it up.
      const scope = doc.querySelector<HTMLSelectElement>("#restore-scope")!;
      Object.getOwnPropertyDescriptor(dom.window.HTMLSelectElement.prototype, "value")!.set!.call(scope, "switched-off");
      scope.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
      const dialog = () => doc.querySelector('[role="dialog"]')!.textContent!;
      await waitForDom(doc, "what returning them will do", () => dialog().includes("If disabled-hooks.json cannot be read, Restore leaves that file as it is.") && !dialog().includes("Reading what Restore would change"));
      assert.deepEqual([dialog().includes("approvals.json"), dialog().includes("Left as they are")], [false, !ledger], dialog());
      button("Cancel")!.click();
      await waitForDom(doc, "the dialog closes", () => !doc.querySelector('[role="dialog"]'));
      await open("studio", "Your drafts and replies will appear here.");
      await open("profiles", "Daily");
      assert.ok(said(), "the last screen keeps the error in sight");
      assert.ok(!doc.querySelector('[data-need="duplicates"]'), "Home's duplicate check does not name the file a second time");

      write(saved);
      await waitForDom(doc, "the error goes once the file is back", () => said() === "");
      const back = await approvals();
      for (const words of back.told) assert.match(words, /Allowed/);
      assert.deepEqual([back.listed, back.offered, back.filtered], [true, ["hook deny", "mcp deny"], ["hook on", "mcp on"]]);
    }
  });
}

// Home and the panels withhold the fix while it would only stop at a damaged file, so search does too.
test("search offers Deduplicate except while a damaged file stops it, also when it is already open", async (t) => {
  const { dom, mount } = panelWindow(t);
  const doc = dom.window.document;
  let tell = (_event: { paths: string[]; at: number }) => {};
  Object.assign(dom.window, { packdeckWatch: { onChange: (listener: typeof tell) => { tell = listener; return () => {}; } } });
  const { engine, requests, at } = hookedLibrary(t);
  engine.toggleHook(engine.hooks().find((item) => item.command === "npm run lint")!.id, false);
  mount(async (request, input) => requests[request](input));
  await waitForDom(doc, "the first screen", () => doc.querySelector("#app[aria-busy=false] #content button"));
  doc.querySelector<HTMLElement>('button[aria-label="Search or ask"]')!.click();
  const search = () => doc.querySelector<HTMLInputElement>('[aria-label="Command palette search"]');
  await waitForDom(doc, "the search", search);
  Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value")!.set!.call(search(), "Deduplicate");
  search()!.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
  await waitForResults(doc);
  const offered = () => [...doc.querySelectorAll('.command-palette [role="option"]')].some((row) => row.textContent!.startsWith("Deduplicate skills, hooks and agents"));
  await waitForDom(doc, "Deduplicate in search", offered);
  for (const [name, stops] of [["approvals", true], ["profiles", true], ["switches", true], ["state", true], ["disabled-hooks", false]] as const) {
    const file = at(`${name}.json`), saved = fs.readFileSync(file, "utf8");
    const write = (text: string) => { fs.writeFileSync(file, text); tell({ paths: [file], at: Date.now() }); };
    const named = () => doc.querySelector(`[data-testid="${name}-error"]`);
    write("3\n");
    await waitForDom(doc, `${name}.json is named`, () => named() && offered() === !stops);
    write(saved);
    await waitForDom(doc, `Deduplicate once ${name}.json is back`, () => !named() && offered());
  }
});
