// What Who has what draws after a tool server's yes is taken back while one agent keeps an old copy.
// The ask: "The who-has-what table marks a tool server whose yes was taken back as still active only for the agent whose
// copy still holds it". With an agent picked, the Library's filters, count and rows and the server's panel follow that same
// status, so none of them contradicts the table.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { chooseFilter, chooseMenu, closePanel, fixtures, openItem, openPart, setup, waitForDom } from "./panel-setup.ts";

test("Who has what says On, no yes only beside the agent whose copy holds the tool server, and the Library's rows and the server's panel agree", async (t) => {
  const { dir, service, doc, nav, refresh } = await setup(t);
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
  const AGENTS = ["claude", "codex", "antigravity", "grok"];
  const cell = (agent: string) => find(`[data-matrix-cell="${server.id}::${agent}"]`)?.textContent?.trim();
  const row = `[data-mcp-id="${server.id}"]`;
  const label = (part: HTMLElement | null) => part?.textContent?.match(/On without your yes|Needs your yes/)?.[0];
  for (const { holder, folder, cells, filters, labels } of [
    {
      holder: "codex", folder: path.join(dir, "codex", "plugins", "cache", "packdeck", "pd-work", "0.0.0"),
      cells: ["Needs yes", "On, no yes", "—", "Needs yes"],
      filters: ["all: on", "all: needs-approval", "claude: off", "claude: needs-approval", "codex: on", "grok: off", "grok: needs-approval"],
      // The number is the servers that wait for a yes: the pack's docs server, for each agent Packdeck writes it for, and
      // this one. Over every agent it is what the type's dot counts, so it holds one that still runs without a yes too.
      // Packdeck refuses the pack's other two.
      labels: ["all: On without your yes (2)", "claude: Needs your yes (2)", "codex: On without your yes (1)", "grok: Needs your yes (2)"],
    },
    {
      holder: "antigravity", folder: path.join(dir, "gemini", "plugins", "pd-work"),
      cells: ["Needs yes", "Needs yes", "On, no yes", "Needs yes"],
      filters: ["all: on", "all: needs-approval", "claude: off", "claude: needs-approval", "codex: off", "codex: needs-approval", "antigravity: on", "grok: off", "grok: needs-approval"],
      labels: ["all: On without your yes (2)", "claude: Needs your yes (2)", "codex: Needs your yes (2)", "antigravity: On without your yes (0)", "grok: Needs your yes (2)"],
    },
  ]) {
    fs.cpSync(held, folder, { recursive: true });
    nav("skills");
    await refresh();
    await waitForDom(doc, "the Tool servers button", () => find('[data-focus-key="hub-tab:mcp"]'));
    find('[data-focus-key="hub-tab:mcp"]')!.click();
    await waitForDom(doc, "the server's row", () => find(row));
    const shown: string[] = [];
    const labelled: string[] = [];
    for (const agent of ["all", ...AGENTS]) {
      if (agent === "antigravity" && holder !== "antigravity") continue;
      await chooseFilter(doc, "Filter by agent", agent);
      for (const status of ["on", "off", "needs-approval"]) {
        // View offers "Needs your yes" only while a server of the picked agent waits for one.
        if (!doc.querySelector(`select[aria-label="Filter by status"] option[value="${status}"]`)) continue;
        await chooseFilter(doc, "Filter by status", status);
        if (find(row)) shown.push(`${agent}: ${status}`);
      }
      const statuses = await chooseFilter(doc, "Filter by status", "all");
      labelled.push(`${agent}: ${label(find(row))} ${[...statuses.options].find(({ value }) => value === "needs-approval")?.text.replace("Needs your yes ", "") ?? "(0)"}`);
      if (agent === "all") continue;
      await openItem(doc, find(row));
      assert.equal(label((await openPart(doc, "connect")).querySelector('[data-testid="mcp-config-state"]')), agent === holder ? "On without your yes" : "Needs your yes", `the panel with ${agent} picked, ${holder} holding`);
      await closePanel(doc);
    }
    assert.deepEqual(shown, filters, holder);
    assert.deepEqual(labelled, labels, holder);
    for (const name of ["agent", "status"]) await chooseFilter(doc, `Filter by ${name}`, "all");
    await chooseMenu(doc, "View", "Who has what");
    const everyAgent = () => find('[data-testid="matrix-show-all-agents"]');
    await waitForDom(doc, "the table", () => find('[data-testid="coverage-matrix"]'));
    if (everyAgent()?.getAttribute("aria-pressed") === "false") everyAgent()!.click();
    await waitForDom(doc, `${holder} is marked`, () => cell(holder) === "On, no yes");
    assert.deepEqual(AGENTS.map(cell), cells, holder);
    fs.rmSync(folder, { recursive: true });
    await chooseMenu(doc, "View", "List");
  }
});
