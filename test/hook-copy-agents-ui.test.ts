// What a hook's panel says beside each agent after a yes is taken back while Codex keeps an old copy. The ask: "The Hooks
// view marks a withdrawn hook as still active only for the agent whose old copy holds it". The filters follow the same
// labels: a review of that change found a picked agent's label and its status filter disagreeing. Over all agents the
// hook is both on and waiting, as the approved Library puts a dot on a type that waits for a yes.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { chooseFilter, fixtures, openItem, openPart, setup, waitForDom } from "./panel-setup.ts";

test("a hook is still on only beside the agent whose copy holds it, and the Library's filters agree", async (t) => {
  const { dir, service, doc, nav, refresh } = await setup(t);
  const pack = service.add(path.join(fixtures, "toolkit"));
  service.createProfile("Work");
  service.addToProfile("Work", pack.id);
  const hook = service.hooks({ sourceKind: "library" }).find((item) => item.name === "hook on PostToolUse matching Edit|Write")!;
  service.allowPart(hook.id, hook.approvalHash!);
  service.on("Work");
  fs.cpSync(path.join(dir, "packdeck", "generated", "marketplace", "plugins", "pd-work"), path.join(dir, "codex", "plugins", "cache", "packdeck", "pd-work", "0.0.0"), { recursive: true });
  service.denyPart(hook.id);

  const find = (selector: string) => doc.querySelector<HTMLElement>(selector);
  await nav("skills");
  await refresh();
  await waitForDom(doc, "the Hooks tab", () => find('[data-focus-key="hub-tab:hooks"]'));
  find('[data-focus-key="hub-tab:hooks"]')!.click();
  const row = () => find(`[data-hook-id="${hook.id}"]`);
  await waitForDom(doc, "the hook's row", row);

  const shown = [];
  for (const agent of ["all", "claude", "codex", "antigravity", "grok"]) {
    await chooseFilter(doc, "Filter by agent", agent);
    for (const status of ["on", "off", "needs-approval"]) {
      await chooseFilter(doc, "Filter by status", status);
      if (row()) shown.push(`${agent}: ${status}`);
    }
  }
  assert.deepEqual(shown, ["all: on", "all: needs-approval", "claude: off", "claude: needs-approval", "codex: on", "antigravity: off", "antigravity: needs-approval", "grok: off", "grok: needs-approval"]);
  await chooseFilter(doc, "Filter by agent", "all");
  await chooseFilter(doc, "Filter by status", "all");

  await openItem(doc, row());
  const lines = [...(await openPart(doc, "agents")).querySelectorAll<HTMLElement>("[data-agent-line]")];
  assert.deepEqual(lines.map((line) => [line.dataset.agentLine, line.querySelector("span span")!.textContent!.split(" · ")[0]]),
    [["claude", "Needs your yes"], ["codex", "On without your yes"], ["antigravity", "Needs your yes"], ["grok", "Needs your yes"]]);
});
