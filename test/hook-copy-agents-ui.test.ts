// What the Hooks view draws beside each agent after a yes is taken back while Codex keeps an old copy. The ask: "The Hooks
// view marks a withdrawn hook as still active only for the agent whose old copy holds it". The filters follow the same
// labels: a review of that change found a picked agent's label and its status filter disagreeing.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { chooseFilter, fixtures, setup, waitForDom } from "./panel-setup.ts";
import { agentName } from "../src/harness-registry.ts";

const GROK = agentName("grok");

test("the Hooks view says Still active only beside the agent whose copy holds the hook, and its filters agree", async (t) => {
  const { dir, service, doc, button, nav } = await setup(t);
  const pack = service.add(path.join(fixtures, "toolkit"));
  service.createProfile("Work");
  service.addToProfile("Work", pack.id);
  const hook = service.hooks({ sourceKind: "library" }).find((item) => item.name === "hook on PostToolUse matching Edit|Write")!;
  service.allowPart(hook.id, hook.approvalHash!);
  service.on("Work");
  fs.cpSync(path.join(dir, "packdeck", "generated", "marketplace", "plugins", "pd-work"), path.join(dir, "codex", "plugins", "cache", "packdeck", "pd-work", "0.0.0"), { recursive: true });
  service.denyPart(hook.id);

  const find = (selector: string) => doc.querySelector<HTMLElement>(selector);
  const expected = ["Claude Needs approval", "Codex Still active", "Antigravity Needs approval", `${GROK} Needs approval`];
  nav("skills");
  button("Refresh").click();
  await waitForDom(doc, "the Hooks tab", () => find('[data-focus-key="hub-tab:hooks"]'));
  find('[data-focus-key="hub-tab:hooks"]')!.click();
  await waitForDom(doc, "the hook's card", () => find(`.hook-card[data-hook-id="${hook.id}"]`));
  const card = find(`.hook-card[data-hook-id="${hook.id}"]`)!;
  const labels = [...card.querySelectorAll('[data-slot="badge"]')].map((badge) => [...badge.querySelectorAll("span")].map((part) => part.textContent).join(" "));
  assert.deepEqual(labels.filter((text) => new RegExp(`^(Claude|Codex|Antigravity|${GROK}) `).test(text)), expected);

  const shown = [];
  for (const agent of ["all", "claude", "codex", "antigravity", "grok"]) {
    await chooseFilter(doc, "Filter hooks by agent", agent);
    for (const status of ["on", "off", "needs-approval"]) {
      await chooseFilter(doc, "Filter hooks by status", status);
      if (find(`.hook-card[data-hook-id="${hook.id}"]`)) shown.push(`${agent}: ${status}`);
    }
  }
  assert.deepEqual(shown, ["all: on", "claude: off", "claude: needs-approval", "codex: on", "antigravity: off", "antigravity: needs-approval", "grok: off", "grok: needs-approval"]);
  await chooseFilter(doc, "Filter hooks by agent", "all");
  await chooseFilter(doc, "Filter hooks by status", "all");

  find(`[data-focus-key="hook-inspect:${hook.id}"]`)!.click();
  await waitForDom(doc, "the hook's page", () => find('[data-testid="hook-overview"]'));
  const page = find('[data-testid="hook-overview"]')!.textContent!;
  assert.deepEqual([...page.matchAll(new RegExp(`(Claude|Codex|Antigravity|${GROK})(Still active|Needs approval) · approval`, "g"))].map(([, agent, label]) => `${agent} ${label}`), expected);
});
