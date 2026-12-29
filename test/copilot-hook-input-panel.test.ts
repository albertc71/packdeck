// Intent (PACK-1511): Test Run in the built desktop panel gives Copilot hooks configured on PascalCase or camelCase
// names the exact documented input, shows the configured preset, lets preset switches update the stdin format, and
// verifies saved guardrails with the configured VS Code input.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { openEngine } from "../src/engine.ts";
import { createPanelRequests } from "../src/panel-requests.ts";
import { defaultHomes } from "../src/paths.ts";
import { stripAgentEnv } from "./agent-env.ts";
import { panelWindow, waitForDom } from "./panel-setup.ts";

test("Test Run gives Copilot PreToolUse, SubagentStop, SubagentStart and preToolUse hooks their documented inputs and verifies saved guardrails", async (t) => {
  const { dir, dom, mount } = panelWindow(t);
  const homes = { ...defaultHomes(dir), grokSystem: path.join(dir, "etc-grok") };
  fs.mkdirSync(homes.copilot!, { recursive: true });

  const writeScript = (name: string, src: string) => {
    const file = path.join(dir, name);
    fs.writeFileSync(file, src);
    return `"${process.execPath}" "${file}"`;
  };

  const preToolPascal = writeScript(
    "pascal-pre.mjs",
    `import fs from "node:fs";
const input = JSON.parse(fs.readFileSync(0, "utf8"));
if (input.hook_event_name === "PreToolUse" && typeof input.session_id === "string" && typeof input.timestamp === "string" && input.tool_name === "Bash" && input.tool_input?.command && !("hookEventName" in input)) {
  console.log(JSON.stringify({ permissionDecision: "deny", permissionDecisionReason: "Blocked Bash in VS Code format." }));
} else {
  console.log("{}");
}
`,
  );
  const subagentStopPascal = writeScript(
    "pascal-subagent-stop.mjs",
    `import fs from "node:fs";
const input = JSON.parse(fs.readFileSync(0, "utf8"));
if (input.hook_event_name === "SubagentStop" && typeof input.timestamp === "string" && typeof input.last_assistant_message === "string" && input.stop_reason === "end_turn" && !("toolName" in input)) {
  console.log(JSON.stringify({ decision: "block", reason: "Run tests before finishing." }));
} else {
  console.log("{}");
}
`,
  );
  const preToolCamel = writeScript(
    "camel-pre.mjs",
    `import fs from "node:fs";
const input = JSON.parse(fs.readFileSync(0, "utf8"));
if (typeof input.sessionId === "string" && typeof input.timestamp === "number" && input.toolName === "bash" && input.toolArgs?.command && !("hookEventName" in input) && !("hook_event_name" in input)) {
  console.log(JSON.stringify({ permissionDecision: "deny", permissionDecisionReason: "Blocked bash in camelCase format." }));
} else {
  console.log("{}");
}
`,
  );
  const subagentStartPascal = writeScript("pascal-subagent-start.mjs", 'console.log("{}");\n');

  fs.writeFileSync(
    path.join(homes.copilot!, "hooks.json"),
    JSON.stringify({
      version: 1,
      hooks: {
        PreToolUse: [{ type: "command", command: preToolPascal }],
        SubagentStop: [{ type: "command", command: subagentStopPascal }],
        preToolUse: [{ type: "command", command: preToolCamel }],
        SubagentStart: [{ type: "command", command: subagentStartPascal }],
      },
    }),
  );

  const engine = openEngine({
    home: homes.packdeck,
    homes,
    crewEnv: { ...stripAgentEnv(), HOME: dir, USERPROFILE: dir },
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
  const at = (selector: string) => () => doc.querySelector<HTMLButtonElement>(selector);
  const choose = (field: HTMLInputElement | HTMLSelectElement, value: string) => {
    const kind = field.tagName === "SELECT" ? dom.window.HTMLSelectElement : dom.window.HTMLInputElement;
    Object.getOwnPropertyDescriptor(kind.prototype, "value")!.set!.call(field, value);
    field.dispatchEvent(new dom.window.Event(field.tagName === "SELECT" ? "change" : "input", { bubbles: true }));
  };

  await press("Skills", at('#nav [data-focus-key="nav:skills"]'));
  await press("Hooks", at('[data-focus-key="hub-tab:hooks"]'));

  const openAndRun = async (rawEvent: string) => {
    const findOpen = () => [...doc.querySelectorAll<HTMLButtonElement>('[data-focus-key^="hook-test-open:"]')]
      .find((button) => button.getAttribute("data-focus-key")?.includes(`:${rawEvent}:`));
    await press(`open ${rawEvent}`, findOpen);
    await waitForDom(doc, `preview for ${rawEvent}`, () => doc.querySelector('[data-testid="hook-preview-hash"]') && at('[data-focus-key="hook-test-run"]')()?.disabled === false);
    const select = doc.querySelector<HTMLSelectElement>("#hook-preset-select")!;
    const presetValue = select.value;
    const stdin = JSON.parse(doc.querySelector<HTMLTextAreaElement>('[data-testid="hook-stdin-json"]')!.value);
    await press(`run ${rawEvent}`, at('[data-focus-key="hook-test-run"]'));
    await waitForDom(doc, `result for ${rawEvent}`, () => doc.querySelector('[data-testid="hook-test-result"]'));
    const badge = doc.querySelector('[data-testid="hook-verdict-badge"]')!.textContent;
    return { presetValue, stdin, badge };
  };
  const closeInspector = async () => {
    await press("Close inspector", at('button[aria-label="Close inspector"]'));
    await waitForDom(doc, "inspector closed", () => !doc.querySelector('[data-testid="hook-test-run-tab"]'));
  };

  const prePascal = await openAndRun("PreToolUse");
  assert.equal(prePascal.presetValue, "PreToolUse");
  assert.equal(prePascal.stdin.hook_event_name, "PreToolUse");
  assert.equal(prePascal.stdin.tool_name, "Bash");
  assert.equal(prePascal.badge, "Deny · blocks action");

  // Switching preset between PascalCase and camelCase updates editable stdin JSON immediately.
  const select = doc.querySelector<HTMLSelectElement>("#hook-preset-select")!;
  choose(select, "preToolUse");
  await waitForDom(doc, "switched to preToolUse", () => {
    const val = doc.querySelector<HTMLTextAreaElement>('[data-testid="hook-stdin-json"]')?.value ?? "";
    return val.includes('"toolName": "bash"');
  });
  choose(select, "PreToolUse");
  await waitForDom(doc, "switched back to PreToolUse", () => {
    const val = doc.querySelector<HTMLTextAreaElement>('[data-testid="hook-stdin-json"]')?.value ?? "";
    return val.includes('"tool_name": "Bash"');
  });

  // Saved guardrail on PascalCase PreToolUse persists and passes verification.
  const guardrails = () => doc.querySelector('section[aria-label="Saved guardrails"]')!;
  const guardrailButton = (text: string) => () => [...guardrails().querySelectorAll("button")].find((b) => b.textContent === text);
  choose(guardrails().querySelector<HTMLInputElement>('[aria-label="Guardrail name"]')!, "Block Bash in VS Code format");
  choose(guardrails().querySelector<HTMLSelectElement>('[aria-label="Expected decision"]')!, "deny");
  await press("Save case", guardrailButton("Save case"));
  await waitForDom(doc, "saved case", () => guardrails().querySelectorAll('button[aria-label^="Remove "]').length === 1);
  await press("Preview saved cases", guardrailButton("Preview saved cases"));
  await press("Verify saved cases", guardrailButton("Verify saved cases"));
  await waitForDom(doc, "guardrail results", () => doc.querySelectorAll('ul[aria-label="Guardrail results"] li').length === 1);
  assert.equal(
    doc.querySelector('ul[aria-label="Guardrail results"] li')!.textContent,
    "PassBlock Bash in VS Code format · Expected deny, observed deny",
  );

  await closeInspector();

  const subStop = await openAndRun("SubagentStop");
  assert.equal(subStop.presetValue, "SubagentStop");
  assert.equal(subStop.stdin.hook_event_name, "SubagentStop");
  assert.equal(typeof subStop.stdin.last_assistant_message, "string");
  assert.equal("toolName" in subStop.stdin, false);
  assert.equal(subStop.badge, "Deny · blocks action");
  await closeInspector();

  const preCamel = await openAndRun("preToolUse");
  assert.equal(preCamel.presetValue, "preToolUse");
  assert.equal(preCamel.stdin.toolName, "bash");
  assert.equal(typeof preCamel.stdin.timestamp, "number");
  assert.equal("hookEventName" in preCamel.stdin, false);
  assert.equal(preCamel.badge, "Deny · blocks action");
  await closeInspector();

  // An unlisted PascalCase Copilot event such as SubagentStart still displays its own name instead of falling back to preToolUse.
  const subStart = await openAndRun("SubagentStart");
  assert.equal(subStart.presetValue, "SubagentStart");
  assert.equal(subStart.stdin.hook_event_name, "SubagentStart");
  assert.equal(typeof subStart.stdin.agent_name, "string");
});
