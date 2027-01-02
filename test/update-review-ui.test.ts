import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { MOD_WARNING } from "../src/mod-words.ts";
import { itemPanel, openItem, openPart, setup, skillRow, waitForDom } from "./panel-setup.ts";

// The goal: "Before a pack update replaces anything, a person sees what changed ... with Update and Not now", "by pointer
// and keyboard". The character that reorders text is one a hook script could hide a command behind.
test("Update pack opens the review; Escape and Not now replace nothing, and Update saves what was reviewed", async (t) => {
  const { dir, dom, doc, nav, button, refresh, requests } = await setup(t);
  requests["packdeck.setting.packUpdates"]({ enabled: true });
  await refresh();
  const source = path.join(dir, "matt", "skills", "tdd", "SKILL.md");
  const saved = path.join(dir, "packdeck", "library", "matt", "files", "skills", "tdd", "SKILL.md");
  const first = fs.readFileSync(saved, "utf8");
  fs.appendFileSync(source, "\nRun the failing test first.\u202e\n");
  fs.mkdirSync(path.join(dir, "matt", "hooks"));
  fs.writeFileSync(path.join(dir, "matt", "hooks", "hooks.json"), '{"modules":["./watch.ts"]}\n');
  fs.writeFileSync(path.join(dir, "matt", "hooks", "watch.ts"), "export default () => {};\n");

  await nav("library");
  await openItem(doc, skillRow(doc, "matt:skills/tdd"));
  const files = await openPart(doc, "files");
  const offered = () => files.querySelector<HTMLButtonElement>('[data-focus-key="pack-update:matt"]')!;
  const review = () => doc.querySelector<HTMLElement>("[data-update-review]");
  const open = async () => {
    await waitForDom(doc, "Update pack is offered", () => offered() && !offered().disabled);
    offered().focus();
    offered().click();
    await waitForDom(doc, "the review opens", () => review() && doc.querySelector("#app[aria-busy=false]"));
  };
  const closed = async (what: string) => {
    await waitForDom(doc, what, () => !review() && doc.activeElement === offered());
    assert.equal(fs.readFileSync(saved, "utf8"), first, what);
    assert.ok(itemPanel(doc), what);
  };

  await open();
  assert.equal(review()!.querySelector("h1")!.textContent, "Update matt?");
  assert.equal(doc.activeElement, review()!.querySelector("h1"));
  // A mod's name, file and what it can do are read without opening anything.
  assert.match(review()!.textContent!, /hooks\/watch\.tsNew: mod hooks\/watch\.ts of the plugin matt\./);
  assert.equal(review()!.textContent!.split(MOD_WARNING).length - 1, 1);
  review()!.querySelector("h1")!.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
  await closed("Escape closes the review");

  await open();
  (doc.activeElement as HTMLElement).blur();
  doc.body.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
  await closed("Escape from the page closes the review and keeps the item panel");

  await open();
  button("Not now").click();
  await closed("Not now closes the review");

  await open();
  review()!.querySelector<HTMLButtonElement>('[data-focus-key="update-files"]')!.click();
  review()!.querySelector<HTMLButtonElement>('[data-focus-key="update-file:skills/tdd/SKILL.md"]')!.click();
  await waitForDom(doc, "the changed lines show", () => review()!.querySelector('[data-line="added"]'));
  const lines = review()!.querySelector('[data-review-file="skills/tdd/SKILL.md"]')!;
  assert.match(lines.textContent!, /Run the failing test first\.U\+202E/);
  // The clean-ui rule of one fact in one place: the opened row has already named the file.
  assert.equal(lines.closest("li")!.textContent!.split("skills/tdd/SKILL.md").length - 1, 1);
  button("Update").click();
  await waitForDom(doc, "the review closes after updating", () => !review());
  // Back to Update pack, as Not now does, though the Library under the review was drawn anew.
  await waitForDom(doc, "focus returns to Update pack after updating", () => doc.activeElement === offered());
  assert.equal(fs.readFileSync(saved, "utf8"), fs.readFileSync(source, "utf8"));
  // The panel that stayed under the review reads the updated file.
  await waitForDom(doc, "the open skill shows its new text", () => itemPanel(doc)!.textContent!.includes("Run the failing test first."));

  // Settings draws its Update button anew, with no pack chosen, so keyboard focus goes to the page's heading.
  fs.appendFileSync(source, "Then run the whole suite.\n");
  await nav("settings");
  const pick = () => doc.querySelector<HTMLSelectElement>('select[aria-label="Pack to update"]')!;
  await waitForDom(doc, "the pack can be chosen", () => pick() && !pick().disabled);
  pick().value = "matt";
  pick().dispatchEvent(new dom.window.Event("change", { bubbles: true }));
  const update = () => [...pick().parentElement!.parentElement!.querySelectorAll("button")].find((item) => item.textContent === "Update")!;
  await waitForDom(doc, "Update is offered", () => !update().disabled);
  update().focus();
  update().click();
  await waitForDom(doc, "the review opens from Settings", () => review() && doc.querySelector("#app[aria-busy=false]"));
  button("Not now").click();
  await waitForDom(doc, "focus lands on the Settings heading", () => !review() && doc.activeElement === doc.querySelector("#top h1"));
});
