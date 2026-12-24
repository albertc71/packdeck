// The hook's and the tool server's page after a yes is taken back while Claude Code keeps an old copy. Source: the choice
// made when that change was reviewed: "Show Needs approval, and name the old copy on the hook's page". The approved plan
// for the new Library words that state "Off until you say yes" and offers "Take back my yes" only while there is one.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fixtures, openItem, setup, waitForDom } from "./panel-setup.ts";

for (const [page, tab, label] of [["hook", "hooks", "hook on PostToolUse matching Edit|Write"], ["mcp", "mcp", "tool server notes"]] as const) test(`the ${page} panel says it is off until a yes and names Claude Code's old copy`, async (t) => {
  const { dir, service, doc, nav, refresh } = await setup(t);
  const pack = service.add(path.join(fixtures, "toolkit"));
  service.createProfile("Work");
  service.addToProfile("Work", pack.id);
  const part = (service.parts() as { id: string; label?: string; hash: string }[]).find((item) => item.label === label)!;
  service.allowPart(part.id, part.hash);
  service.on("Work");
  const copy = path.join(dir, "claude", "plugins", "cache", "packdeck", "pd-work", "0.0.0");
  fs.cpSync(path.join(dir, "packdeck", "generated", "marketplace", "plugins", "pd-work"), copy, { recursive: true });

  const find = (selector: string) => doc.querySelector<HTMLButtonElement>(selector);
  const row = () => [...doc.querySelectorAll<HTMLElement>("[data-item]")].find((node) => node.dataset.item === part.id);
  await nav("skills");
  await refresh();
  await waitForDom(doc, "the tab", () => find(`[data-focus-key="hub-tab:${tab}"]`));
  find(`[data-focus-key="hub-tab:${tab}"]`)!.click();
  await waitForDom(doc, "the part", row);
  await openItem(doc, row()!);
  await waitForDom(doc, "the yes shown", () => find(`[data-focus-key="${page}-deny"]:not([disabled])`));
  assert.ok(!find('[data-testid="old-copies"]'), "a part with a yes has no old copy to name");

  find(`[data-focus-key="${page}-deny"]`)!.click();
  await waitForDom(doc, "the old copy's line", () => find('[data-testid="old-copies"]'));
  assert.ok(find('[data-testid="old-copies"]')!.textContent!.includes(copy));
  const panel = find(`[data-testid="${page}-approval-panel"]`)!.textContent!;
  assert.match(panel, /Off until you say yes/);
  assert.doesNotMatch(panel, /On without your yes/);
  assert.ok(!find(`[data-focus-key="${page}-approve"]`)!.disabled);
  assert.ok(!find(`[data-focus-key="${page}-deny"]`), "there is no yes left to take back");
});
