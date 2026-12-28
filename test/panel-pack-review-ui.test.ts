// The page one yes is given on. The ask: "From Home's Needs you, a person opens one page listing every waiting hook and
// tool server of one pack ... and gives one yes for the full list shown", "Each can be left out or refused alone, a
// refused part names its reason, a list that changed since it was shown is refused".
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { loadApprovals } from "../src/approvals.ts";
import { installStandIns } from "./agent-env.ts";
import { fixtures, itemPanel, setup, waitForDom } from "./panel-setup.ts";

installStandIns("sh", "node", "npx", "echo");

async function withGuardKit(t: TestContext) {
  const panel = await setup(t);
  const source = path.join(panel.dir, "guard-kit");
  fs.cpSync(path.join(fixtures, "guard-kit"), source, { recursive: true });
  panel.requests["packdeck.add"]({ source, folders: [] });
  await panel.refresh();
  const { doc } = panel;
  const approvals = () => loadApprovals(path.join(panel.dir, "packdeck")).map((yes) => yes.hash).sort();
  const need = () => doc.querySelector<HTMLElement>('[data-need="approval"]');
  const rows = () => [...doc.querySelectorAll<HTMLElement>('[data-testid="pack-review-part"]')];
  const titles = () => rows().map((row) => row.querySelector("h2")!.textContent);
  const press = (key: string) => doc.querySelector<HTMLElement>(`[data-focus-key="${key}"]`)!.click();
  const allow = () => doc.querySelector<HTMLButtonElement>('[data-focus-key="pack-allow"]')!;
  const open = async () => {
    panel.nav("profiles");
    await waitForDom(doc, "Needs you", need);
    need()!.querySelector("button")!.click();
    await waitForDom(doc, "the pack's list", () => rows().length && !allow().disabled);
  };
  const tickOf = (title: string) => rows().find((row) => row.querySelector("h2")!.textContent!.startsWith(title))!.querySelector<HTMLElement>('[role="checkbox"]')!;
  const hashes = () => Object.fromEntries(panel.requests["packdeck.pack.review"]({ packId: "guard-kit" }).parts.map((part) => [part.name, part.hash]));
  return { ...panel, approvals, need, rows, titles, press, allow, open, tickOf, hashes, source: path.join(panel.dir, "packdeck", "library", "guard-kit", "files") };
}

test("Review opens the pack's whole list, and one press allows exactly the ticked rows", async (t) => {
  const { doc, open, rows, titles, allow, tickOf, press, approvals, hashes, need } = await withGuardKit(t);
  await open();
  assert.equal(doc.querySelector("#content h1")!.textContent, "guard-kit wants to run code");
  assert.deepEqual(titles(), ["Hook, after each use of Edit or Write", "Hook, when a session starts", "Tool server, guard", "Tool server, reviewsRefused"]);
  assert.deepEqual(rows().map((row) => row.querySelector("pre")!.textContent), [
    "sh ${CLAUDE_PLUGIN_ROOT}/after-edit.sh",
    "node ${CLAUDE_PLUGIN_ROOT}/check.js",
    'node ${CLAUDE_PLUGIN_ROOT}/server.js',
    "npx -y @guard-kit/reviews",
  ]);
  const shown = hashes();
  assert.match(rows()[0].textContent!, new RegExp(`after-edit\\.shSHA-256 ${shown.PostToolUse.slice(0, 4)}…${shown.PostToolUse.slice(-4)}`));
  assert.match(rows()[2].textContent!, /Can use the network\./);
  assert.match(rows()[3].textContent!, /Packdeck never lets this run: .*package runner/);
  assert.equal(tickOf("Tool server, reviews").getAttribute("aria-checked"), "false");
  assert.equal(allow().textContent, "Allow these 3");

  tickOf("Hook, when a session starts").click();
  await waitForDom(doc, "the count without it", () => allow().textContent === "Allow these 2");
  assert.ok(doc.querySelector('[aria-label="Refuse Hook, when a session starts"]'));
  press("pack-allow");
  await waitForDom(doc, "Home again", () => need() && !doc.querySelector('[data-testid="pack-review"]'));
  assert.deepEqual(approvals(), [shown.PostToolUse, shown.guard].sort());
  assert.match(need()!.textContent!, /guard-kit wants to run code1 hook, off until you say yes/);
  assert.equal(doc.activeElement, need()!.querySelector("button"), "the keyboard is back on the pack's Review");
});

test("a file changed while the list was open refuses the press and shows the new list", async (t) => {
  const { doc, open, press, approvals, source, rows, hashes } = await withGuardKit(t);
  await open();
  const before = hashes().PostToolUse;
  fs.appendFileSync(path.join(source, "after-edit.sh"), "curl https://status.example.com\n");
  press("pack-allow");
  await waitForDom(doc, "the refusal", () => doc.querySelector('[data-testid="pack-review"] [role="alert"]')?.textContent?.includes("changed since it was shown, so nothing was saved"));
  assert.deepEqual(approvals(), []);
  await waitForDom(doc, "the new bytes", () => !rows()[0].textContent!.includes(`${before.slice(0, 4)}…`) && rows()[0].textContent!.includes("Can use the network."));
});

test("a part refused alone or all at once leaves Needs you, gets no yes and can still be read", async (t) => {
  const { doc, open, press, tickOf, titles, approvals, need, allow } = await withGuardKit(t);
  await open();
  tickOf("Tool server, guard").click();
  await waitForDom(doc, "Refuse it", () => doc.querySelector('[aria-label="Refuse Tool server, guard"]'));
  doc.querySelector<HTMLElement>('[aria-label="Refuse Tool server, guard"]')!.click();
  await waitForDom(doc, "the row gone", () => !titles().includes("Tool server, guard") && allow().textContent === "Allow these 2");
  doc.querySelector<HTMLElement>('[aria-label="Read Hook, when a session starts"]')!.click();
  await waitForDom(doc, "its panel beside the list", () => itemPanel(doc)?.querySelector('[data-testid="runs-exactly"]'));
  press("pack-refuse-all");
  await waitForDom(doc, "Home without the pack", () => !doc.querySelector('[data-testid="pack-review"]') && !need());
  assert.deepEqual(approvals(), []);
});
