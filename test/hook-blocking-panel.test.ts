// The report: the panel showed "Deny · blocks action" for a Codex hook on Interrupt, which Codex documents that no hook
// can block. This drives the built panel, the real engine and the hook's own script.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { openEngine } from "../src/engine.ts";
import { createPanelRequests } from "../src/panel-requests.ts";
import { defaultHomes } from "../src/paths.ts";
import { stripAgentEnv } from "./agent-env.ts";
import { panelWindow, waitForDom } from "./panel-setup.ts";

test("Test Run says that a hook cannot block Codex Interrupt, also beside a saved guardrail that passes, and still says that PreToolUse is blocked", async (t) => {
  const { dir, dom, mount } = panelWindow(t);
  const homes = { ...defaultHomes(dir), grokSystem: path.join(dir, "etc-grok") };
  const script = path.join(dir, "freeze.mjs");
  fs.writeFileSync(script, 'process.stderr.write("Deploys are frozen until Monday.");\nprocess.exit(2);\n');
  const freeze = { hooks: [{ type: "command", command: `"${process.execPath}" "${script}"` }] };
  fs.mkdirSync(homes.codex, { recursive: true });
  fs.writeFileSync(path.join(homes.codex, "hooks.json"), JSON.stringify({ hooks: { Interrupt: [freeze], PreToolUse: [{ matcher: "Bash", ...freeze }] } }));
  const engine = openEngine({ home: homes.packdeck, homes, crewEnv: { ...stripAgentEnv(), HOME: dir, USERPROFILE: dir }, allowRoots: [dir], registerWithCli: false });
  const requests = createPanelRequests(engine);
  mount(async (name, input) => requests[name](input));
  const doc = dom.window.document;
  const press = async (label: string, find: () => HTMLButtonElement | null | undefined) => {
    await waitForDom(doc, label, () => find()?.disabled === false);
    find()!.click();
  };
  const at = (selector: string) => () => doc.querySelector<HTMLButtonElement>(selector);
  const guardrails = () => doc.querySelector('section[aria-label="Saved guardrails"]');
  const guardrailButton = (text: string) => () => [...(guardrails()?.querySelectorAll("button") ?? [])].find((button) => button.textContent === text);
  const testRun = async (event: string) => {
    await press(`the ${event} hook`, at(`[data-focus-key^="hook-test-open:"][data-focus-key*="${event}"]`));
    await press("Run", at('[data-focus-key="hook-test-run"]'));
    await waitForDom(doc, `the ${event} result`, () => doc.querySelector('[data-testid="hook-test-result"]'));
    return {
      badge: doc.querySelector('[data-testid="hook-verdict-badge"]')!.textContent,
      cannotBlock: doc.querySelector('[data-testid="hook-test-result"]')!.textContent!.match(/A hook cannot block \w+ in Codex\./)?.[0],
    };
  };

  await press("Skills", at('#nav [data-focus-key="nav:skills"]'));
  await press("Hooks", at('[data-focus-key="hub-tab:hooks"]'));
  assert.deepEqual(await testRun("Interrupt"), { badge: "Deny · does not block", cannotBlock: "A hook cannot block Interrupt in Codex." });

  const choose = (field: HTMLInputElement | HTMLSelectElement, value: string) => {
    const kind = field.tagName === "SELECT" ? dom.window.HTMLSelectElement : dom.window.HTMLInputElement;
    Object.getOwnPropertyDescriptor(kind.prototype, "value")!.set!.call(field, value);
    field.dispatchEvent(new dom.window.Event(field.tagName === "SELECT" ? "change" : "input", { bubbles: true }));
  };
  const saveDeny = async (name: string, saved: number) => {
    choose(guardrails()!.querySelector<HTMLInputElement>('[aria-label="Guardrail name"]')!, name);
    choose(guardrails()!.querySelector<HTMLSelectElement>('[aria-label="Expected decision"]')!, "deny");
    await press("Save case", guardrailButton("Save case"));
    await waitForDom(doc, `the saved case ${name}`, () => guardrails()!.querySelectorAll('button[aria-label^="Remove "]').length === saved);
  };
  await saveDeny("Freeze interrupts", 1);
  choose(doc.querySelector<HTMLSelectElement>('[aria-label="Event preset"]')!, "PreToolUse");
  await saveDeny("Freeze commands", 2);
  await press("Preview saved cases", guardrailButton("Preview saved cases"));
  await press("Verify saved cases", guardrailButton("Verify saved cases"));
  const results = () => doc.querySelectorAll('ul[aria-label="Guardrail results"] li');
  await waitForDom(doc, "the guardrail results", () => results().length);
  // Both cases pass alike, so only the sentence in a case's own row tells which of them cannot block.
  assert.deepEqual([...results()].map((row) => [...row.querySelectorAll("p")].map((line) => line.textContent)), [
    ["Freeze interrupts · Expected deny, observed deny", "A hook cannot block Interrupt in Codex."],
    ["Freeze commands · Expected deny, observed deny"],
  ]);

  await press("Close inspector", at('button[aria-label="Close inspector"]'));
  assert.deepEqual(await testRun("PreToolUse"), { badge: "Deny · blocks action", cannotBlock: undefined });
});
