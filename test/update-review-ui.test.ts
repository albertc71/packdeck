import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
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
  assert.match(review()!.querySelector('[data-review-file="skills/tdd/SKILL.md"]')!.textContent!, /Run the failing test first\.U\+202E/);
  button("Update").click();
  await waitForDom(doc, "the review closes after updating", () => !review());
  assert.equal(fs.readFileSync(saved, "utf8"), fs.readFileSync(source, "utf8"));
});
