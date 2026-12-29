import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { openEngine } from "../src/engine.ts";
import { createPanelRequests } from "../src/panel-requests.ts";
import { defaultHomes } from "../src/paths.ts";
import { fileOnlyEnv } from "./agent-env.ts";
import { panelWindow, waitForDom } from "./panel-setup.ts";

// Intent: Test Run must use the current user budget, including after an open preview is refreshed.
test("refreshing to a lower budget clears a now-unavailable timeout selection", async (t) => {
  const { dir, dom, mount } = panelWindow(t);
  const homes = { ...defaultHomes(dir), grokSystem: path.join(dir, "etc-grok") };
  const settings = path.join(homes.claude, "settings.json");
  const script = path.join(homes.claude, "cleanup.mjs");
  fs.mkdirSync(homes.claude, { recursive: true });
  fs.writeFileSync(script, 'console.log("Cleanup complete");\n');
  const command = `${JSON.stringify(process.execPath)} ${JSON.stringify(script)}`;
  const budget = (ms: string) => fs.writeFileSync(settings, JSON.stringify({
    env: { CLAUDE_CODE_SESSIONEND_HOOKS_TIMEOUT_MS: ms },
    hooks: { SessionEnd: [{ hooks: [{ type: "command", command, timeout: 1 }] }] },
  }));
  budget("7000");
  const engine = openEngine({ homes, home: homes.packdeck, allowRoots: [dir], crewEnv: fileOnlyEnv(dir), registerWithCli: false });
  const requests = createPanelRequests(engine);
  mount(async (name, input) => requests[name](input));
  const doc = dom.window.document;
  const press = async (name: string, find: () => HTMLButtonElement | null | undefined) => {
    await waitForDom(doc, name, () => find()?.disabled === false);
    find()!.click();
  };
  const at = (selector: string) => () => doc.querySelector<HTMLButtonElement>(selector);
  const timeout = () => doc.querySelector('[data-testid="hook-preview-timeout"]')?.textContent;
  await press("Skills", at('#nav [data-focus-key="nav:skills"]'));
  await press("Hooks", at('[data-focus-key="hub-tab:hooks"]'));
  await press("Test Run", at('.hook-card [data-focus-key^="hook-test-open:"]'));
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
