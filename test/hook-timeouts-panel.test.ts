// Intent (PACK-1504): Test Run in the desktop panel must not override an agent or hook timeout with a hardcoded 30s
// dropdown value, must filter options to the active event's maximum, and must stop slow hooks and saved guardrails at
// the agent's documented timeout. Drives the built panel, real engine IPC, and real hook scripts.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { openEngine } from "../src/engine.ts";
import { createPanelRequests } from "../src/panel-requests.ts";
import { defaultHomes } from "../src/paths.ts";
import { stripAgentEnv } from "./agent-env.ts";
import { panelWindow, waitForDom } from "./panel-setup.ts";

test("Test Run defaults to the agent/event timeout, filters options by event max, honors Copilot timeoutSec, and times out slow hooks and guardrails", async (t) => {
  const { dir, dom, mount } = panelWindow(t);
  const homes = { ...defaultHomes(dir), grokSystem: path.join(dir, "etc-grok") };

  const slowDeny = path.join(dir, "slow-deny.mjs");
  fs.writeFileSync(slowDeny, 'setTimeout(() => { process.stderr.write("Too slow"); process.exit(2); }, 5000);\n');
  const fast = path.join(dir, "fast.mjs");
  fs.writeFileSync(fast, 'console.log(JSON.stringify({ permissionDecision: "allow" }));\n');
  const cmd = (script: string) => `${JSON.stringify(process.execPath)} ${JSON.stringify(script)}`;

  fs.mkdirSync(homes.codex, { recursive: true });
  fs.writeFileSync(path.join(homes.codex, "hooks.json"), JSON.stringify({
    hooks: {
      Interrupt: [
        { hooks: [{ type: "command", command: cmd(slowDeny) }] },
        { hooks: [{ type: "command", command: cmd(fast), timeout: 10 }] },
      ],
    },
  }));
  fs.mkdirSync(homes.copilot!, { recursive: true });
  fs.writeFileSync(path.join(homes.copilot!, "hooks.json"), JSON.stringify({
    version: 1,
    hooks: {
      preToolUse: [{ type: "command", command: cmd(fast), timeoutSec: 2, timeout: 20 }],
    },
  }));

  const engine = openEngine({
    home: homes.packdeck,
    homes,
    crewEnv: { ...stripAgentEnv(), HOME: dir, USERPROFILE: dir, PACKDECK_REGISTER_CLI: "0" },
    allowRoots: [dir],
    registerWithCli: false,
  });
  const requests = createPanelRequests(engine);
  mount(async (name, input) => requests[name](input));
  const doc = dom.window.document;

  const press = async (label: string, find: () => HTMLButtonElement | null | undefined) => {
    await waitForDom(doc, label, () => find()?.disabled === false);
    find()!.click();
  };
  const choose = (field: HTMLInputElement | HTMLSelectElement, value: string) => {
    const kind = field.tagName === "SELECT" ? dom.window.HTMLSelectElement : dom.window.HTMLInputElement;
    Object.getOwnPropertyDescriptor(kind.prototype, "value")!.set!.call(field, value);
    field.dispatchEvent(new dom.window.Event(field.tagName === "SELECT" ? "change" : "input", { bubbles: true }));
  };
  const at = (selector: string) => () => doc.querySelector<HTMLButtonElement>(selector);
  const timeoutSelect = () => doc.querySelector<HTMLSelectElement>("#hook-timeout-select")!;
  const optionTexts = () => [...timeoutSelect().options].map((o) => o.textContent);
  const openCard = async (match: string) => {
    await waitForDom(doc, `card ${match}`, () => [...doc.querySelectorAll(".hook-card")].find((el) => el.textContent?.includes(match)));
    const card = [...doc.querySelectorAll(".hook-card")].find((el) => el.textContent?.includes(match))!;
    card.querySelector<HTMLButtonElement>('[data-focus-key^="hook-test-open:"]')!.click();
    await waitForDom(doc, `preview for ${match}`, () => doc.querySelector('[data-testid="hook-preview-timeout"]'));
  };

  await press("Skills", at('#nav [data-focus-key="nav:skills"]'));
  await press("Hooks", at('[data-focus-key="hub-tab:hooks"]'));

  // 1. Codex Interrupt unset -> opens on Default (1s), filtered to 3s max, updates on preset switch, keeps option "" at Default (1s).
  await openCard("slow-deny.mjs");
  assert.equal(timeoutSelect().value, "");
  assert.deepEqual(optionTexts(), ["Default (1s)", "1 second", "3 seconds"]);
  assert.equal(doc.querySelector('[data-testid="hook-preview-timeout"]')!.textContent, "1s (Codex max 3s)");

  choose(doc.querySelector<HTMLSelectElement>("#hook-preset-select")!, "PreToolUse");
  await waitForDom(doc, "PreToolUse default 600s", () => optionTexts()[0] === "Default (600s)");
  assert.ok(optionTexts().includes("600 seconds"));
  assert.equal(doc.querySelector('[data-testid="hook-preview-timeout"]')!.textContent, "600s (max 600s)");

  choose(doc.querySelector<HTMLSelectElement>("#hook-preset-select")!, "Interrupt");
  await waitForDom(doc, "Interrupt default 1s", () => optionTexts()[0] === "Default (1s)");
  choose(timeoutSelect(), "3");
  await waitForDom(doc, "3s override", () => doc.querySelector('[data-testid="hook-preview-timeout"]')!.textContent === "3s (Codex max 3s)");
  assert.equal(optionTexts()[0], "Default (1s)", "option '' must keep naming the unoverridden default");
  choose(timeoutSelect(), "");
  await waitForDom(doc, "restore 1s default", () => doc.querySelector('[data-testid="hook-preview-timeout"]')!.textContent === "1s (Codex max 3s)");

  // Running the slow script cuts it off at ~1s with Timed out badge.
  await press("Run test", at('[data-focus-key="hook-test-run"]'));
  await waitForDom(doc, "timed out result", () => doc.querySelector('[data-testid="hook-test-result"]'), 10_000);
  const resText = doc.querySelector('[data-testid="hook-test-result"]')!.textContent!;
  assert.equal(doc.querySelector('[data-testid="hook-verdict-badge"]')!.textContent, "Fail open");
  assert.match(resText, /Timed out/);
  assert.match(resText, /Hook timed out \(fail-open\)\./);

  // Saved guardrail preview shows 1s and verification fails on timeout instead of passing under 30s.
  const guardrails = () => doc.querySelector('section[aria-label="Saved guardrails"]')!;
  const gBtn = (label: string) => () => [...guardrails().querySelectorAll("button")].find((b) => b.textContent === label);
  choose(guardrails().querySelector<HTMLInputElement>('[aria-label="Guardrail name"]')!, "Slow interrupt");
  choose(guardrails().querySelector<HTMLSelectElement>('[aria-label="Expected decision"]')!, "deny");
  await press("Save case", gBtn("Save case"));
  await waitForDom(doc, "saved case", () => guardrails().querySelectorAll('button[aria-label^="Remove "]').length === 1);
  await press("Preview saved cases", gBtn("Preview saved cases"));
  await waitForDom(doc, "guardrail preview", () => guardrails().querySelector('section[aria-label="Guardrail preview"]'));
  assert.match(guardrails().querySelector('section[aria-label="Guardrail preview"]')!.textContent!, /Slow interrupt · codex · Interrupt · 1s/);
  await press("Verify saved cases", gBtn("Verify saved cases"));
  await waitForDom(doc, "guardrail results", () => guardrails().querySelectorAll('ul[aria-label="Guardrail results"] li').length === 1, 10_000);
  assert.match(guardrails().querySelector('ul[aria-label="Guardrail results"]')!.textContent!, /Fail.*Expected deny, observed fail-open/);

  await press("Close inspector", at('button[aria-label="Close inspector"]'));

  // 2. Codex Interrupt configured timeout=10 clamps to 3s and shows Hook (3s) + warning.
  await openCard("fast.mjs");
  // Both Codex timeout=10 and Copilot use fast.mjs; target the Codex card specifically if needed.
  if (!doc.querySelector('[data-testid="hook-test-run-tab"]')!.textContent!.includes("Codex max 3s")) {
    await press("Close inspector", at('button[aria-label="Close inspector"]'));
    const codexCard = [...doc.querySelectorAll(".hook-card")].find((el) => el.textContent?.includes("Codex") && el.textContent?.includes("fast.mjs"))!;
    codexCard.querySelector<HTMLButtonElement>('[data-focus-key^="hook-test-open:"]')!.click();
    await waitForDom(doc, "Codex clamped preview", () => doc.querySelector('[data-testid="hook-preview-timeout"]')?.textContent === "3s (Codex max 3s)");
  }
  assert.deepEqual(optionTexts(), ["Hook (3s)", "1 second", "3 seconds"]);
  assert.match(doc.querySelector('[data-testid="hook-test-run-tab"]')!.textContent!, /Codex's 3s maximum for Interrupt/);
  await press("Close inspector", at('button[aria-label="Close inspector"]'));

  // 3. Copilot timeoutSec=2 takes precedence over timeout=20 in both Test Run and Overview.
  const copilotCard = [...doc.querySelectorAll(".hook-card")].find((el) => el.textContent?.includes("Copilot"))!;
  copilotCard.querySelector<HTMLButtonElement>('[data-focus-key^="hook-test-open:"]')!.click();
  await waitForDom(doc, "Copilot preview", () => doc.querySelector('[data-testid="hook-preview-timeout"]')?.textContent === "2s (max 600s)");
  assert.equal(optionTexts()[0], "Hook (2s)");
  const overviewTab = [...doc.querySelectorAll('[role="tab"]')].find((el) => el.textContent === "Overview") as HTMLButtonElement;
  overviewTab.click();
  await waitForDom(doc, "Overview timeout", () => doc.body.textContent?.includes("Fail-closed on errors · 2s"));
});
