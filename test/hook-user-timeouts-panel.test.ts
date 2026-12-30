import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { openEngine } from "../src/engine.ts";
import { createPanelRequests } from "../src/panel-requests.ts";
import { defaultHomes } from "../src/paths.ts";
import { fileOnlyEnv } from "./agent-env.ts";
import { openItem, openPart, panelWindow, waitForDom } from "./panel-setup.ts";

function hookPanel(t: TestContext, event: "SessionEnd" | "PreToolUse", launchBudget?: string) {
  const { dir, dom, mount } = panelWindow(t);
  const homes = { ...defaultHomes(dir), grokSystem: path.join(dir, "etc-grok") };
  const settings = path.join(homes.claude, "settings.json");
  const script = path.join(homes.claude, "cleanup.mjs");
  fs.mkdirSync(homes.claude, { recursive: true });
  fs.writeFileSync(script, 'console.log("Cleanup complete");\n');
  const command = `${JSON.stringify(process.execPath)} ${JSON.stringify(script)}`;
  const budget = (ms: string, validJson = true) => {
    const config = JSON.stringify({
      env: { CLAUDE_CODE_SESSIONEND_HOOKS_TIMEOUT_MS: ms },
      hooks: { [event]: [{ hooks: [{ type: "command", command, ...(event === "SessionEnd" ? { timeout: 1 } : {}) }] }] },
    });
    fs.writeFileSync(settings, validJson ? config : `// The old budget\n${config}`);
  };
  budget("7000");
  const crewEnv = { ...fileOnlyEnv(dir), CLAUDE_CODE_SESSIONEND_HOOKS_TIMEOUT_MS: launchBudget };
  const engine = openEngine({ homes, home: homes.packdeck, allowRoots: [dir], crewEnv, registerWithCli: false });
  const requests = createPanelRequests(engine);
  mount(async (name, input) => requests[name](input));
  const doc = dom.window.document;
  const press = async (name: string, find: () => HTMLButtonElement | null | undefined) => {
    await waitForDom(doc, name, () => find()?.disabled === false);
    find()!.click();
  };
  const at = (selector: string) => () => doc.querySelector<HTMLButtonElement>(selector);
  const timeout = () => doc.querySelector('[data-testid="hook-preview-timeout"]')?.textContent;
  const inspect = async () => {
    await press("Skills", at('#nav [data-focus-key="nav:skills"]'));
    await press("Hooks", at('[data-focus-key="hub-tab:hooks"]'));
    await waitForDom(doc, "hook row", () => doc.querySelector("[data-hook-id]"));
    await openItem(doc, doc.querySelector("[data-hook-id]"));
    await openPart(doc, "try");
  };
  return { doc, dom, engine, budget, press, at, timeout, inspect };
}

// Intent: Test Run must use the current user budget, including after an open preview is refreshed.
test("refreshing to a lower budget clears a now-unavailable timeout selection", async (t) => {
  const { doc, dom, budget, press, at, timeout, inspect } = hookPanel(t, "SessionEnd");
  await inspect();
  await waitForDom(doc, "configured one-second hook under the original budget", () => timeout() === "1s (Claude Code max 7s)");
  const select = doc.querySelector<HTMLSelectElement>("#hook-timeout-select")!;
  assert.ok([...select.options].some((option) => option.value === "5"));
  Object.getOwnPropertyDescriptor(dom.window.HTMLSelectElement.prototype, "value")!.set!.call(select, "5");
  select.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
  await waitForDom(doc, "the selected five-second timeout", () => timeout() === "5s (Claude Code max 7s)");
  budget("3000");
  await press("Refresh preview", at('[data-focus-key="hook-preview-refresh"]'));
  await waitForDom(doc, "the refreshed three-second maximum", () => timeout()?.includes("max 3s"));
  await waitForDom(doc, "the refreshed run is available", () => at('[data-focus-key="hook-test-run"]')()?.disabled === false);
  assert.equal(timeout(), "1s (Claude Code max 3s)", "the preview uses the hook timeout, not a hidden five-second override clamped to three");
  assert.equal(select.selectedOptions[0]?.textContent, "Hook (1s)");
  assert.ok(![...select.options].some((option) => option.value === "5"));
});

// Intent: review the saved case’s own settings and clamp before approving it, even on a different Test Run event.
test("saved-case preview shows its timeout warnings before verification", async (t) => {
  const { doc, engine, budget, press, timeout, inspect } = hookPanel(t, "PreToolUse", "700000");
  const hook = engine.hooks().find((item) => item.rootId === "claude")!;
  engine.saveHookGuardrail(hook.id, { name: "Finish cleanup", event: "SessionEnd", expect: "allow" });
  await inspect();
  await waitForDom(doc, "the tool-use preview", () => timeout() === "600s (max 600s)");
  budget("7000", false);
  const guardrailArea = () => doc.querySelector('[aria-label="Saved guardrails"]');
  await press("Preview saved cases", () => [...guardrailArea()!.querySelectorAll("button")].find((button) => button.textContent === "Preview saved cases"));
  const review = () => doc.querySelector('[aria-label="Guardrail preview"]');
  await waitForDom(doc, "the saved-case preview", review);
  const details = review()!.querySelector("details")!;
  assert.equal(details.open, false);
  assert.match(details.querySelector("summary")!.textContent!, /Finish cleanup · claude · SessionEnd · 600s/);
  const warnings = [...review()!.querySelectorAll("li")].map((item) => item.textContent);
  assert.ok(warnings.some((warning) => /settings\.json could not be read: invalid JSON/.test(warning ?? "")), "the saved-case preview names the unreadable settings file");
  assert.ok(warnings.some((warning) => /clamped to 600s/.test(warning ?? "")), "the saved-case preview explains its cap before Verify");
});
