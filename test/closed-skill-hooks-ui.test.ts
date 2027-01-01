// Intent: the Hooks list, both hooks' panels and Who has what must explain the reported gap, not offer to fix an unconfirmed duplicate.
import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { passesThrough } from "./agent-folders.ts";
import { denyRead, readsEverything } from "./deny-read.ts";
import { chooseFilter, chooseMenu, closePanel, openItem, setup, waitForDom } from "./panel-setup.ts";
import { skillHookProfile } from "./skill-hook-profile.ts";

test("Hooks explains both unchecked rows, keeps them out of confirmed duplicates and recovers on Refresh", { skip: readsEverything || passesThrough }, async (t) => {
  const { dir, service, doc, nav, refresh } = await setup(t);
  const plugin = skillHookProfile(t, service, dir, path.join(dir, "claude"), path.join(dir, "packdeck"));
  const folder = path.join(plugin, "skills");
  const reopen = denyRead(folder);
  const rows = () => [...doc.querySelectorAll<HTMLElement>("[data-hook-id]")];
  try {
    nav("skills");
    doc.querySelector<HTMLElement>('[data-focus-key="hub-tab:hooks"]')!.click();
    await refresh();
    await waitForDom(doc, "both hook rows", () => rows().length === 2);
    assert.equal(doc.querySelector(".skills-hub")!.textContent!.split(folder).length, 2);
    for (const row of rows()) {
      assert.match(row.textContent!, /Skill hooks unchecked/);
      const panel = await openItem(doc, row);
      assert.match(panel.querySelector('[data-testid="duplicate-status"]')!.textContent!, /^Skill hooks unchecked.*could not check.*Claude Code.*skill/);
      assert.doesNotMatch(panel.textContent!, /Deduplicate|Another copy runs instead|Same folder as another/);
      await closePanel(doc);
    }
    await chooseMenu(doc, "View", "Who has what");
    const claude = () => [...doc.querySelectorAll('[data-matrix-row-kind="hook"] [data-matrix-cell$="::claude"]')]
      .filter((cell) => cell.closest("tr")!.textContent!.includes("ship"));
    await waitForDom(doc, "both Claude Code cells", () => claude().length === 2);
    for (const cell of claude()) assert.equal(cell.textContent, "Unchecked");
    assert.deepEqual(claude().flatMap((cell) => [...cell.querySelectorAll("button")].map((toggle) => toggle.getAttribute("aria-pressed"))), ["true"]);
    await chooseFilter(doc, "Filter by state", "shadowed");
    await waitForDom(doc, "only confirmed duplicates", () => claude().length === 0);
    await chooseMenu(doc, "View", "List");
    await waitForDom(doc, "back to both rows", () => rows().length === 2);
    // A filter offers only what the list holds, so this one appears with the first confirmed duplicate.
    const status = await chooseFilter(doc, "Filter by status", "all");
    assert.ok(![...status.options].some((option) => option.value === "duplicate"), "an unchecked hook is no confirmed duplicate");
  } finally {
    reopen();
  }
  await refresh();
  await waitForDom(doc, "two confirmed duplicates", () => rows().filter((row) => /Loads twice/.test(row.textContent!)).length === 2);
  await chooseFilter(doc, "Filter by status", "duplicate");
  await waitForDom(doc, "the filter keeps both", () => doc.querySelector('[data-focus-key="clear-filters"]') && rows().length === 2);
  assert.ok(!doc.querySelector(".skills-hub")!.textContent!.includes(folder));
});
