// What the Coverage Matrix draws after a tool server's yes is taken back while one agent keeps an old copy.
// The ask: "The who-has-what table marks a tool server whose yes was taken back as still active only for the agent whose
// copy still holds it". With an agent picked, the MCP tab's filters, count and badge and the server's page follow that same
// status, so none of them contradicts the table.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { chooseFilter, fixtures, setup, waitForDom } from "./panel-setup.ts";

test("the Coverage Matrix says Active! only beside the agent whose copy holds the tool server, and the MCP tab and the server's page agree", async (t) => {
  const { dir, service, doc, button, nav } = await setup(t);
  const pack = service.add(path.join(fixtures, "toolkit"));
  service.createProfile("Work");
  service.addToProfile("Work", pack.id);
  const server = service.mcpServers({ sourceKind: "library" }).find((item) => item.name === "notes")!;
  service.allowPart(server.id, server.approvalHash!);
  service.on("Work");
  const held = path.join(dir, "held");
  fs.cpSync(path.join(dir, "packdeck", "generated", "marketplace", "plugins", "pd-work"), held, { recursive: true });
  service.denyPart(server.id);

  const find = (selector: string) => doc.querySelector<HTMLElement>(selector);
  const open = async (key: string, shows: string) => {
    await waitForDom(doc, key, () => find(`[data-focus-key="${key}"]`));
    find(`[data-focus-key="${key}"]`)!.click();
    await waitForDom(doc, shows, () => find(shows));
  };
  const AGENTS = ["claude", "codex", "antigravity", "grok"];
  const cell = (agent: string) => find(`[data-matrix-cell="${server.id}::${agent}"]`)?.textContent?.trim();
  const card = `[data-mcp-id="${server.id}"]`;
  const page = '[data-testid="mcp-config-state"]';
  const label = (selector: string) => find(selector)?.textContent?.match(/Still active|Needs approval/)?.[0];
  for (const { holder, folder, cells, filters, labels } of [
    {
      holder: "codex", folder: path.join(dir, "codex", "plugins", "cache", "packdeck", "pd-work", "0.0.0"),
      cells: ["Approve", "Active!", "—", "Approve"],
      filters: ["all: on", "claude: off", "claude: needs-approval", "codex: on", "grok: off", "grok: needs-approval"],
      // The number is the servers that need approval: the pack's docs server, for each agent Packdeck writes it for, and
      // this one. Packdeck refuses the pack's other two.
      labels: ["all: Still active (1)", "claude: Needs approval (2)", "codex: Still active (1)", "grok: Needs approval (2)"],
    },
    {
      holder: "antigravity", folder: path.join(dir, "gemini", "plugins", "pd-work"),
      cells: ["Approve", "Approve", "Active!", "Approve"],
      filters: ["all: on", "claude: off", "claude: needs-approval", "codex: off", "codex: needs-approval", "antigravity: on", "grok: off", "grok: needs-approval"],
      labels: ["all: Still active (1)", "claude: Needs approval (2)", "codex: Needs approval (2)", "antigravity: Still active (0)", "grok: Needs approval (2)"],
    },
  ]) {
    fs.cpSync(held, folder, { recursive: true });
    nav("skills");
    button("Refresh").click();
    await waitForDom(doc, "the MCP tab", () => find('[data-focus-key="hub-tab:mcp"]'));
    find('[data-focus-key="hub-tab:mcp"]')!.click();
    await open("skills-layout:grid", card);
    const shown: string[] = [];
    const labelled: string[] = [];
    for (const agent of ["all", ...AGENTS]) {
      if (agent === "antigravity" && holder !== "antigravity") continue;
      await chooseFilter(doc, "Filter by agent", agent);
      for (const status of ["on", "off", "needs-approval"]) {
        await chooseFilter(doc, "Filter by status", status);
        if (find(card)) shown.push(`${agent}: ${status}`);
      }
      const statuses = await chooseFilter(doc, "Filter by status", "all");
      labelled.push(`${agent}: ${label(card)} ${[...statuses.options].find(({ value }) => value === "needs-approval")!.text.replace("Needs approval ", "")}`);
      if (agent === "all") continue;
      find(card)!.click();
      await waitForDom(doc, `the server's page for ${agent}`, () => find(page));
      assert.equal(label(page), agent === holder ? "Still active" : "Needs approval", `the page with ${agent} picked, ${holder} holding`);
      find('[aria-label="Close inspector"]')!.click();
      await waitForDom(doc, "the page closes", () => !find(page));
    }
    assert.deepEqual(shown, filters, holder);
    assert.deepEqual(labelled, labels, holder);
    for (const name of ["agent", "status"]) await chooseFilter(doc, `Filter by ${name}`, "all");
    await open("skills-layout:matrix", '[data-testid="coverage-matrix"]');
    if (find('[data-testid="matrix-show-all-agents"]')?.textContent?.includes("Show all")) find('[data-testid="matrix-show-all-agents"]')!.click();
    await waitForDom(doc, `${holder} is marked`, () => cell(holder) === "Active!");
    assert.deepEqual(AGENTS.map(cell), cells, holder);
    fs.rmSync(folder, { recursive: true });
  }
});
