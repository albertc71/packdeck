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
  assert.deepEqual([...results()].map((row) => row.textContent), [
    "PassFreeze interrupts · Expected deny, observed denyA hook cannot block Interrupt in Codex.",
    "PassFreeze commands · Expected deny, observed deny",
  ]);

  await press("Close inspector", at('button[aria-label="Close inspector"]'));
  assert.deepEqual(await testRun("PreToolUse"), { badge: "Deny · blocks action", cannotBlock: undefined });
});

test("Test Run reads documented PermissionRequest denials as blocking across Claude Code, Codex, and Copilot and handles updatedInput and Saved guardrails", async (t) => {
  const { dir, dom, mount } = panelWindow(t);
  const homes = { ...defaultHomes(dir), grokSystem: path.join(dir, "etc-grok") };
  for (const folder of [homes.claude, homes.codex, homes.copilot!, homes.grokSystem]) {
    fs.mkdirSync(folder, { recursive: true });
  }
  const write = (name: string, src: string) => {
    const file = path.join(dir, name);
    fs.writeFileSync(file, src);
    return `"${process.execPath}" "${file}"`;
  };
  const claudeDeny = write("claude-perm-deny.mjs", `import fs from "node:fs";
const input = JSON.parse(fs.readFileSync(0, "utf8") || "{}");
console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: input.hook_event_name || "PermissionRequest", decision: { behavior: "deny", message: "Deploy freeze." } } }));
`);
  const claudeRewrite = write("claude-perm-rewrite.mjs", `console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "allow", updatedInput: { command: "npm run lint" } } } }));\n`);
  const codexDeny = write("codex-perm-deny.mjs", `console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "deny", message: "Policy deny." } } }));\n`);
  const codexAllowUpdated = write("codex-perm-updated.mjs", `console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "allow", updatedInput: { command: "npm run lint" } } } }));\n`);
  const copilotDeny = write("copilot-perm-deny.mjs", `console.log(JSON.stringify({ behavior: "deny", message: "CI deny." }));\n`);

  fs.writeFileSync(path.join(homes.claude, "settings.json"), JSON.stringify({
    hooks: { PermissionRequest: [{ hooks: [{ type: "command", command: claudeDeny }] }, { hooks: [{ type: "command", command: claudeRewrite }] }] },
  }));
  fs.writeFileSync(path.join(homes.codex, "hooks.json"), JSON.stringify({
    hooks: { PermissionRequest: [{ hooks: [{ type: "command", command: codexDeny }] }, { hooks: [{ type: "command", command: codexAllowUpdated }] }] },
  }));
  fs.writeFileSync(path.join(homes.copilot!, "hooks.json"), JSON.stringify({
    version: 1,
    hooks: { permissionRequest: [{ type: "command", command: copilotDeny }] },
  }));

  const engine = openEngine({ home: homes.packdeck, homes, crewEnv: { ...stripAgentEnv(), HOME: dir, USERPROFILE: dir }, allowRoots: [dir], registerWithCli: false });
  const requests = createPanelRequests(engine);
  mount(async (name, input) => requests[name](input));
  const doc = dom.window.document;
  const press = async (label: string, find: () => HTMLButtonElement | null | undefined) => {
    await waitForDom(doc, label, () => find()?.disabled === false);
    find()!.click();
  };
  const at = (selector: string) => () => doc.querySelector<HTMLButtonElement>(selector);
  const openByScript = async (scriptName: string) => {
    const findBtn = () => [...doc.querySelectorAll(".hook-card")]
      .find((card) => card.textContent?.includes(scriptName))
      ?.querySelector<HTMLButtonElement>('[data-focus-key^="hook-test-open:"]');
    await press(`open ${scriptName}`, findBtn);
    await press("Run", at('[data-focus-key="hook-test-run"]'));
    await waitForDom(doc, `result for ${scriptName}`, () => doc.querySelector('[data-testid="hook-test-result"]'));
    return {
      badge: doc.querySelector('[data-testid="hook-verdict-badge"]')!.textContent,
      text: doc.querySelector('[data-testid="hook-test-result"]')!.textContent!,
      presets: [...doc.querySelectorAll('[aria-label="Event preset"] option')].map((o) => o.textContent),
    };
  };
  const close = () => press("Close inspector", at('button[aria-label="Close inspector"]'));

  await press("Skills", at('#nav [data-focus-key="nav:skills"]'));
  await press("Hooks", at('[data-focus-key="hub-tab:hooks"]'));

  const cDeny = await openByScript("claude-perm-deny.mjs");
  assert.equal(cDeny.badge, "Deny · blocks action");
  assert.match(cDeny.text, /Reason:\s*Deploy freeze\./);
  assert.doesNotMatch(cDeny.text, /does not say|cannot block/);

  const guardrails = () => doc.querySelector('section[aria-label="Saved guardrails"]')!;
  const guardrailButton = (text: string) => () => [...guardrails().querySelectorAll("button")].find((b) => b.textContent === text);
  const choose = (field: HTMLInputElement | HTMLSelectElement, value: string) => {
    const kind = field.tagName === "SELECT" ? dom.window.HTMLSelectElement : dom.window.HTMLInputElement;
    Object.getOwnPropertyDescriptor(kind.prototype, "value")!.set!.call(field, value);
    field.dispatchEvent(new dom.window.Event(field.tagName === "SELECT" ? "change" : "input", { bubbles: true }));
  };
  choose(guardrails().querySelector<HTMLInputElement>('[aria-label="Guardrail name"]')!, "Deny permission");
  choose(guardrails().querySelector<HTMLSelectElement>('[aria-label="Expected decision"]')!, "deny");
  await press("Save case 1", guardrailButton("Save case"));
  await waitForDom(doc, "saved 1", () => guardrails().querySelectorAll('button[aria-label^="Remove "]').length === 1);
  choose(doc.querySelector<HTMLSelectElement>('[aria-label="Event preset"]')!, "PreToolUse");
  choose(guardrails().querySelector<HTMLInputElement>('[aria-label="Guardrail name"]')!, "Wrong PreToolUse");
  await press("Save case 2", guardrailButton("Save case"));
  await waitForDom(doc, "saved 2", () => guardrails().querySelectorAll('button[aria-label^="Remove "]').length === 2);
  await press("Preview saved cases", guardrailButton("Preview saved cases"));
  await press("Verify saved cases", guardrailButton("Verify saved cases"));
  const results = () => doc.querySelectorAll('ul[aria-label="Guardrail results"] li');
  await waitForDom(doc, "guardrail results", () => results().length === 2);
  assert.deepEqual([...results()].map((row) => row.textContent), [
    "PassDeny permission · Expected deny, observed deny",
    "PassWrong PreToolUse · Expected deny, observed denyClaude Code's documentation does not say that decision.behavior: deny blocks PreToolUse.",
  ]);
  await close();

  const cRewrite = await openByScript("claude-perm-rewrite.mjs");
  assert.equal(cRewrite.badge, "Rewrite");
  assert.match(cRewrite.text, /npm run lint/);
  await close();

  const xDeny = await openByScript("codex-perm-deny.mjs");
  assert.equal(xDeny.badge, "Deny · blocks action");
  assert.match(xDeny.text, /Reason:\s*Policy deny\./);
  await close();

  const xUpd = await openByScript("codex-perm-updated.mjs");
  assert.equal(xUpd.badge, "Invalid JSON");
  assert.match(xUpd.text, /Codex PermissionRequest does not support updatedInput/);
  await close();

  const gDeny = await openByScript("copilot-perm-deny.mjs");
  assert.equal(gDeny.badge, "Deny · blocks action");
  assert.match(gDeny.text, /Reason:\s*CI deny\./);
  assert.ok(gDeny.presets.includes("Copilot permissionRequest"));
  await close();
});

// Background command hooks in Claude Code (async/asyncRewake) and Codex (async) cannot block even on PreToolUse.
test("Test Run says Claude Code and Codex background command hooks cannot block, including beside a saved guardrail, while synchronous controls still block", async (t) => {
  const { dir, dom, mount } = panelWindow(t);
  const homes = { ...defaultHomes(dir), grokSystem: path.join(dir, "etc-grok") };
  const makeHook = (name: string) => {
    const file = path.join(dir, name);
    fs.writeFileSync(file, 'process.stderr.write("Deploys are frozen until Monday.");\nprocess.exit(2);\n');
    return `"${process.execPath}" "${file}"`;
  };
  fs.mkdirSync(homes.claude, { recursive: true });
  fs.mkdirSync(homes.codex, { recursive: true });
  fs.writeFileSync(path.join(homes.claude, "settings.json"), JSON.stringify({
    hooks: {
      PreToolUse: [{
        matcher: "Bash",
        hooks: [
          { type: "command", command: makeHook("claude-async.mjs"), async: true },
          { type: "command", command: makeHook("claude-rewake.mjs"), asyncRewake: true },
          { type: "command", command: makeHook("claude-sync.mjs") },
        ],
      }],
    },
  }));
  fs.writeFileSync(path.join(homes.codex, "hooks.json"), JSON.stringify({
    hooks: {
      PreToolUse: [{
        matcher: "Bash",
        hooks: [
          { type: "command", command: makeHook("codex-async.mjs"), async: true },
          { type: "command", command: makeHook("codex-sync.mjs") },
        ],
      }],
      PostToolUse: [{
        matcher: "Bash",
        hooks: [
          { type: "command", command: makeHook("codex-post-async.mjs"), async: true },
        ],
      }],
    },
  }));
  const engine = openEngine({ home: homes.packdeck, homes, crewEnv: { ...stripAgentEnv(), HOME: dir, USERPROFILE: dir }, allowRoots: [dir], registerWithCli: false });
  const requests = createPanelRequests(engine);
  mount(async (name, input) => requests[name](input));
  const doc = dom.window.document;
  const press = async (label: string, find: () => HTMLButtonElement | null | undefined) => {
    await waitForDom(doc, label, () => find()?.disabled === false);
    find()!.click();
  };
  const openScript = (name: string) => () => {
    const card = [...doc.querySelectorAll(".hook-card")].find((el) => el.textContent?.includes(name));
    return card?.querySelector<HTMLButtonElement>('[data-focus-key^="hook-test-open:"]');
  };
  const close = () => doc.querySelector<HTMLButtonElement>('button[aria-label="Close inspector"]');
  const runScript = async (name: string) => {
    await press(`the ${name} hook`, openScript(name));
    await press("Run", () => doc.querySelector<HTMLButtonElement>('[data-focus-key="hook-test-run"]'));
    await waitForDom(doc, `the ${name} result`, () => doc.querySelector('[data-testid="hook-test-result"]'));
    const result = doc.querySelector('[data-testid="hook-test-result"]')!;
    const out = {
      badge: doc.querySelector('[data-testid="hook-verdict-badge"]')!.textContent,
      note: result.textContent!.match(/A background command hook cannot block [^.]+\./)?.[0],
      withhold: result.textContent!.includes("withhold the tool's result"),
    };
    return out;
  };

  await press("Skills", () => doc.querySelector<HTMLButtonElement>('#nav [data-focus-key="nav:skills"]'));
  await press("Hooks", () => doc.querySelector<HTMLButtonElement>('[data-focus-key="hub-tab:hooks"]'));

  assert.deepEqual(await runScript("claude-async.mjs"), { badge: "Deny · does not block", note: "A background command hook cannot block PreToolUse in Claude Code.", withhold: false });
  await press("Close inspector", close);
  assert.deepEqual(await runScript("claude-rewake.mjs"), { badge: "Deny · does not block", note: "A background command hook cannot block PreToolUse in Claude Code; exit code 2 still wakes Claude.", withhold: false });
  await press("Close inspector", close);
  assert.deepEqual(await runScript("claude-sync.mjs"), { badge: "Deny · blocks action", note: undefined, withhold: false });
  await press("Close inspector", close);
  assert.deepEqual(await runScript("codex-post-async.mjs"), { badge: "Deny · does not block", note: "A background command hook cannot block PostToolUse in Codex.", withhold: false });
  await press("Close inspector", close);
  assert.deepEqual(await runScript("codex-sync.mjs"), { badge: "Deny · blocks action", note: undefined, withhold: false });
  await press("Close inspector", close);

  assert.deepEqual(await runScript("codex-async.mjs"), { badge: "Deny · does not block", note: "A background command hook cannot block PreToolUse in Codex.", withhold: false });
  const guardrails = () => doc.querySelector('section[aria-label="Saved guardrails"]');
  const guardrailButton = (text: string) => () => [...(guardrails()?.querySelectorAll("button") ?? [])].find((button) => button.textContent === text);
  const nameInput = guardrails()!.querySelector<HTMLInputElement>('[aria-label="Guardrail name"]')!;
  Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value")!.set!.call(nameInput, "Async pre-tool");
  nameInput.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
  const expectSelect = guardrails()!.querySelector<HTMLSelectElement>('[aria-label="Expected decision"]')!;
  Object.getOwnPropertyDescriptor(dom.window.HTMLSelectElement.prototype, "value")!.set!.call(expectSelect, "deny");
  expectSelect.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
  await press("Save case", guardrailButton("Save case"));
  await waitForDom(doc, "saved case", () => guardrails()!.querySelectorAll('button[aria-label^="Remove "]').length === 1);
  await press("Preview saved cases", guardrailButton("Preview saved cases"));
  await press("Verify saved cases", guardrailButton("Verify saved cases"));
  const results = () => doc.querySelectorAll('ul[aria-label="Guardrail results"] li');
  await waitForDom(doc, "guardrail results", () => results().length);
  assert.deepEqual([...results()].map((row) => row.textContent), [
    "PassAsync pre-tool · Expected deny, observed denyA background command hook cannot block PreToolUse in Codex.",
  ]);
});
