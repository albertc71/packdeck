// Intent: the Hooks tab and both inspectors must explain the reported gap, not offer to fix an unconfirmed duplicate.
import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { passesThrough } from "./agent-folders.ts";
import { denyRead, readsEverything } from "./deny-read.ts";
import { chooseFilter, setup, waitForDom } from "./panel-setup.ts";
import { skillHookProfile } from "./skill-hook-profile.ts";

test("Hooks explains both unchecked rows, keeps them out of confirmed duplicates and recovers on Refresh", { skip: readsEverything || passesThrough }, async (t) => {
  const { dir, service, doc, button, nav, refresh } = await setup(t);
  const plugin = skillHookProfile(t, service, dir, path.join(dir, "claude"), path.join(dir, "packdeck"));
  const folder = path.join(plugin, "skills");
  const reopen = denyRead(folder);
  const rows = () => [...doc.querySelectorAll<HTMLElement>("[data-hook-id]")].filter((row) => row.textContent?.includes("ship complete"));
  try {
    nav("skills");
    doc.querySelector<HTMLElement>('[data-focus-key="hub-tab:hooks"]')!.click();
    refresh();
    await waitForDom(doc, "both hook rows", () => rows().length === 2);
    assert.equal(doc.querySelector(".skills-hub")!.textContent!.split(folder).length, 2);
    for (const row of rows()) {
      assert.match(row.textContent!, /Skill hooks unchecked/);
      row.querySelector<HTMLElement>('[data-focus-key^="hook-inspect:"]')!.click();
      const overview = () => doc.querySelector('[data-testid="hook-overview"]');
      await waitForDom(doc, "hook details", overview);
      assert.match(overview()!.textContent!, /could not check.*Claude Code.*skill/);
      assert.doesNotMatch(overview()!.textContent!, /Deduplicate|Duplicate, not loaded|Symlink alias/);
      button("Close inspector").click();
      await waitForDom(doc, "inspector closed", () => !overview());
    }
    await chooseFilter(doc, "Filter hooks by status", "duplicate");
    await waitForDom(doc, "filtered count", () => doc.querySelector('[data-focus-key="clear-filters"]'));
    assert.equal(rows().length, 0);
  } finally {
    reopen();
  }
  refresh();
  await waitForDom(doc, "two confirmed duplicates", () => rows().length === 2);
  for (const row of rows()) assert.match(row.textContent!, /Duplicate load/);
  assert.ok(!doc.querySelector(".skills-hub")!.textContent!.includes(folder));
});
