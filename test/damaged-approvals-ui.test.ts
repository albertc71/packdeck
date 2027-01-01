// Built panel against the real engine while approvals.json or disabled-hooks.json holds valid JSON of the wrong kind.
// Intent: the ask that such a file shows an error naming it while the rest of the window stays usable. VISION.md:
// "Failures are named, never guessed": no screen calls a hook or tool server unapproved while its yes is only unread.
import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { ADVICE, hookedLibrary } from "./hooked-library.ts";
import { panelWindow, waitForDom } from "./panel-setup.ts";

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
    // What the window says of the pack's approved hook and tool server, in the lists and on their own pages, and whether
    // it lists the hook Packdeck switched off.
    const approvals = async () => {
      await open("skills", "Skills");
      await press('[data-focus-key="hub-tab:hooks"]');
      await waitForDom(doc, "the hooks", () => doc.querySelector(stop));
      const told = [doc.querySelector(stop)!.textContent!], listed = Boolean(doc.querySelector(off));
      await press(`${stop} [data-focus-key^="hook-inspect:"]`);
      await waitForDom(doc, "the hook's page", () => doc.querySelector('[data-testid="hook-approval-panel"]'));
      told.push(doc.querySelector('[data-testid="hook-approval-panel"]')!.textContent!);
      const choices = ["hook-approve", "hook-deny"].map((key) => doc.querySelector<HTMLButtonElement>(`[data-focus-key="${key}"]`)!.disabled);
      await press('[aria-label="Close inspector"]');
      await press('[data-focus-key="hub-tab:mcp"]');
      await waitForDom(doc, "the tool server", () => doc.querySelector(server));
      told.push(doc.querySelector(server)!.textContent!);
      await press(server);
      await waitForDom(doc, "the tool server's page", () => doc.querySelector('[data-testid="mcp-overview"]'));
      told.push(doc.querySelector('[data-testid="mcp-overview"]')!.textContent!);
      choices.push(...["mcp-approve", "mcp-deny"].map((key) => doc.querySelector<HTMLButtonElement>(`[data-focus-key="${key}"]`)!.disabled));
      await press('[aria-label="Close inspector"]');
      await press('[data-focus-key="hub-tab:skills"]');
      return { told, listed, choices };
    };

    fs.writeFileSync(file, "null\n");
    mount(async (request, input) => requests[request](input));
    for (const text of ["null\n", "[null]\n"]) {
      write(text);
      await waitForDom(doc, `${text} is named`, () => said().startsWith(`${name} is not ${what}; ${ADVICE}.`));
      const { told, listed, choices } = await approvals();
      // Only Skills, still open here, draws what the duplicate check found.
      assert.ok(!doc.querySelector('[data-testid="dedupe-banner"]'), "the duplicate check does not name the file a second time");
      for (const words of told) assert.deepEqual([words.includes("Approval not read"), /needs approval|approval required|re-approve/i.test(words)], [ledger, false], words);
      assert.deepEqual([listed, choices], [ledger, ledger ? [true, true, true, true] : [true, false, true, false]]);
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
      button("Cancel")!.click();
      await waitForDom(doc, "the dialog closes", () => !doc.querySelector('[role="dialog"]'));
      await open("studio", "Your drafts and replies will appear here.");
      await open("profiles", "Daily");
      assert.ok(said(), "the last screen keeps the error in sight");

      write(saved);
      await waitForDom(doc, "the error goes once the file is back", () => said() === "");
      const back = await approvals();
      for (const words of back.told) assert.match(words, /Approved/);
      assert.deepEqual([back.listed, back.choices], [true, [true, false, true, false]]);
    }
  });
}
