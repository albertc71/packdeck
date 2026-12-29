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
import { closePanel, openItem, openPart, panelWindow, waitForDom } from "./panel-setup.ts";

test("Try it says that a hook cannot block Codex Interrupt, also beside a saved guardrail that passes, and still says that PreToolUse is blocked", async (t) => {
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
    const row = () => doc.querySelector(`[data-hook-id*="${event}"]`);
    await waitForDom(doc, `the ${event} hook`, row);
    await openItem(doc, row());
    await openPart(doc, "try");
    await press("Run", at('[data-focus-key="hook-test-run"]'));
    await waitForDom(doc, `the ${event} result`, () => doc.querySelector('[data-testid="hook-test-result"]'));
    return {
      badge: doc.querySelector('[data-testid="hook-verdict-badge"]')!.textContent,
      cannotBlock: doc.querySelector('[data-testid="hook-test-result"]')!.textContent!.match(/A hook cannot block \w+ in Codex\./)?.[0],
    };
  };

  await press("Library", at('#nav [data-focus-key="nav:skills"]'));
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

  await closePanel(doc);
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
  assert.equal(xUpd.badge, "Invalid JSON · does not block");
  assert.match(xUpd.text, /Codex refuses this PermissionRequest answer: hookSpecificOutput\.decision\.updatedInput is not supported on PermissionRequest\./);
  assert.doesNotMatch(xUpd.text, /Parse error:/);
  assert.doesNotMatch(xUpd.text, /Reason:/);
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

test("Test Run and Overview show each agent's documented failure setting, ignored-setting warning and defaults", async (t) => {
  const { dir, dom, mount } = panelWindow(t);
  const homes = { ...defaultHomes(dir), grokSystem: path.join(dir, "etc-grok") };
  const crash = path.join(dir, "crash.mjs");
  const badJson = path.join(dir, "bad-json.mjs");
  const claudeStopFb = path.join(dir, "claude-stop-fb.mjs");
  const grokStopFb = path.join(dir, "grok-stop-fb.mjs");
  fs.writeFileSync(crash, 'process.stderr.write("Missing policy module");\nprocess.exit(1);\n');
  fs.writeFileSync(badJson, 'process.stdout.write("{broken json\\n");\n');
  fs.writeFileSync(claudeStopFb, 'console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: "Stop", additionalContext: "Run the tests first." } }));\nprocess.exit(1);\n');
  fs.writeFileSync(grokStopFb, 'console.log(JSON.stringify({ hookSpecificOutput: { additionalContext: "Run the tests first." } }));\nprocess.exit(1);\n');
  const cmd = (script: string, extra: Record<string, unknown> = {}) => ({
    type: "command",
    command: `"${process.execPath}" "${script}"`,
    ...extra,
  });

  fs.mkdirSync(homes.claude, { recursive: true });
  fs.mkdirSync(homes.codex, { recursive: true });
  fs.mkdirSync(path.join(homes.grok, "hooks"), { recursive: true });
  fs.mkdirSync(path.join(homes.copilot!, "hooks"), { recursive: true });
  fs.mkdirSync(homes.cursor!, { recursive: true });
  fs.writeFileSync(path.join(homes.claude, "settings.json"), JSON.stringify({
    hooks: {
      PreToolUse: [
        { matcher: "Bash", hooks: [cmd(crash, { onFailure: "block" })] },
        { matcher: "AsyncBash", hooks: [cmd(crash, { onFailure: "block", async: true })] },
        { matcher: "Write", hooks: [cmd(crash, { failClosed: true })] },
      ],
      Stop: [{ hooks: [cmd(crash, { onFailure: "block" }), cmd(claudeStopFb, { onFailure: "block" })] }],
    },
  }));
  fs.writeFileSync(path.join(homes.codex, "hooks.json"), JSON.stringify({
    hooks: {
      PreToolUse: [
        { matcher: "Bash", hooks: [cmd(crash, { onFailure: "block" })] },
        { matcher: "AsyncBash", hooks: [cmd(crash, { onFailure: "block", async: true })] },
      ],
    },
  }));
  fs.writeFileSync(path.join(homes.grok, "hooks", "stop.json"), JSON.stringify({
    hooks: { Stop: [{ hooks: [cmd(grokStopFb)] }] },
  }));
  fs.writeFileSync(path.join(homes.copilot!, "hooks.json"), JSON.stringify({
    version: 1,
    hooks: { preToolUse: [cmd(crash)] },
  }));
  fs.writeFileSync(path.join(homes.copilot!, "hooks", "stand.mjs"), `process.exit(1);\n`);
  fs.writeFileSync(path.join(homes.cursor!, "hooks.json"), JSON.stringify({
    version: 1,
    hooks: { beforeShellExecution: [cmd(badJson)] },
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

  const inspectHook = async (id: string) => {
    await press(`open ${id}`, at(`[data-focus-key="hook-test-open:${id}"]`));
    await waitForDom(doc, `preview ${id}`, () => doc.querySelector('[data-testid="hook-preview-hash"]'));
    const previewText = doc.querySelector('[data-testid="hook-test-run-tab"]')!.textContent ?? "";
    await press(`run ${id}`, at('[data-focus-key="hook-test-run"]'));
    await waitForDom(doc, `result ${id}`, () => doc.querySelector('[data-testid="hook-test-result"]'));
    const badge = doc.querySelector('[data-testid="hook-verdict-badge"]')!.textContent;
    const resultText = doc.querySelector('[data-testid="hook-test-result"]')!.textContent ?? "";
    await press(`overview ${id}`, at('[data-focus-key="inspector-tab:overview"]'));
    await waitForDom(doc, `overview body ${id}`, () => doc.querySelector('[data-testid="hook-overview"]'));
    const overviewText = doc.querySelector('[data-testid="hook-overview"]')!.textContent ?? "";
    await press(`close ${id}`, at('button[aria-label="Close inspector"]'));
    return { badge, resultText, previewText, overviewText };
  };

  const allHooks = engine.hooks();
  const claudeBlock = allHooks.find((h) => h.rootId === "claude" && h.event === "PreToolUse" && h.matcher === "Bash")!;
  const claudeAsync = allHooks.find((h) => h.rootId === "claude" && h.event === "PreToolUse" && h.matcher === "AsyncBash")!;
  const claudeIgnored = allHooks.find((h) => h.rootId === "claude" && h.event === "PreToolUse" && h.failClosed === true)!;
  const claudeStop = allHooks.find((h) => h.rootId === "claude" && h.event === "Stop" && h.command?.includes("crash.mjs"))!;
  const claudeStopFbHook = allHooks.find((h) => h.rootId === "claude" && h.event === "Stop" && h.command?.includes("claude-stop-fb.mjs"))!;
  const codexBlock = allHooks.find((h) => h.rootId === "codex" && h.matcher === "Bash")!;
  const codexAsync = allHooks.find((h) => h.rootId === "codex" && h.matcher === "AsyncBash")!;
  const grokStop = allHooks.find((h) => h.rootId === "grok" && h.event === "Stop")!;
  const copilotPre = allHooks.find((h) => h.rootId === "copilot" && h.rawEvent === "preToolUse")!;
  const copilotStand = allHooks.find((h) => h.rootId === "copilot" && h.storage === "standalone-file")!;
  const cursorShell = allHooks.find((h) => h.rootId === "cursor" && h.rawEvent === "beforeShellExecution")!;

  await press("Skills", at('#nav [data-focus-key="nav:skills"]'));
  await press("Hooks", at('[data-focus-key="hub-tab:hooks"]'));

  const rClaudeBlock = await inspectHook(claudeBlock.id);
  assert.equal(rClaudeBlock.badge, "Fail closed · blocks action");
  assert.match(rClaudeBlock.overviewText, /Fail policy & timeoutFail-closed/);

  const rClaudeAsync = await inspectHook(claudeAsync.id);
  assert.equal(rClaudeAsync.badge, "Fail open");
  assert.match(rClaudeAsync.previewText, /Claude Code ignores onFailure: "block" on background/);
  assert.match(rClaudeAsync.resultText, /A background command hook cannot block PreToolUse in Claude Code\./);
  assert.match(rClaudeAsync.overviewText, /Fail policy & timeoutFail-open \(background\)/);

  const rClaudeIgnored = await inspectHook(claudeIgnored.id);
  assert.equal(rClaudeIgnored.badge, "Fail open");
  assert.match(rClaudeIgnored.previewText, /Claude Code ignores failClosed; set onFailure to "block"/);
  assert.match(rClaudeIgnored.overviewText, /Fail policy & timeoutFail-open/);

  const rClaudeStop = await inspectHook(claudeStop.id);
  assert.equal(rClaudeStop.badge, "Fail closed · does not block");
  assert.match(rClaudeStop.resultText, /Claude Code's documentation does not say that a failed hook blocks Stop\./);
  assert.match(rClaudeStop.overviewText, /Fail policy & timeoutFail-closed \(does not block\)/);

  const rClaudeStopFb = await inspectHook(claudeStopFbHook.id);
  assert.equal(rClaudeStopFb.badge, "Inject · blocks action");
  assert.match(rClaudeStopFb.resultText, /Run the tests first\./);

  const rCodexBlock = await inspectHook(codexBlock.id);
  assert.equal(rCodexBlock.badge, "Fail closed · blocks action");
  assert.match(rCodexBlock.overviewText, /Fail policy & timeoutFail-closed/);

  const rCodexAsync = await inspectHook(codexAsync.id);
  assert.equal(rCodexAsync.badge, "Fail open");
  assert.match(rCodexAsync.previewText, /Codex skips async command hooks configured with onFailure: "block"/);
  assert.match(rCodexAsync.resultText, /Codex skips async command hooks configured with onFailure: "block"\./);
  assert.match(rCodexAsync.overviewText, /Fail policy & timeoutFail-open \(async, skipped\)/);

  const rGrokStop = await inspectHook(grokStop.id);
  assert.equal(rGrokStop.badge, "Inject · blocks action");
  assert.match(rGrokStop.resultText, /Run the tests first\./);

  const rCopilot = await inspectHook(copilotPre.id);
  assert.equal(rCopilot.badge, "Fail closed · blocks action");
  assert.match(rCopilot.overviewText, /Fail policy & timeoutFail-closed on errors/);

  await press(`open ${copilotStand.id}`, at(`[data-focus-key="hook-test-open:${copilotStand.id}"]`));
  await press(`overview ${copilotStand.id}`, at('[data-focus-key="inspector-tab:overview"]'));
  await waitForDom(doc, `overview body ${copilotStand.id}`, () => doc.querySelector('[data-testid="hook-overview"]'));
  assert.match(doc.querySelector('[data-testid="hook-overview"]')!.textContent ?? "", /Fail policy & timeoutFail-closed on errors/);
  await press(`close ${copilotStand.id}`, at('button[aria-label="Close inspector"]'));

  const rCursor = await inspectHook(cursorShell.id);
  assert.equal(rCursor.badge, "Invalid JSON · blocks action");
  assert.match(rCursor.overviewText, /Fail policy & timeoutFail-open, invalid output blocks/);
});

test("Test Run refuses Codex JSON answers with bad fields, names the field once on denials, non-denials, running async commands, and Interrupt, honors onFailure: block, and shows refusal notes under saved guardrails", async (t) => {
  const { dir, dom, mount } = panelWindow(t);
  const homes = { ...defaultHomes(dir), grokSystem: path.join(dir, "etc-grok") };
  const writeHook = (name: string, source: string, extra: Record<string, unknown> = {}) => {
    const file = path.join(dir, name);
    fs.writeFileSync(file, source);
    return { hooks: [{ type: "command", command: `"${process.execPath}" "${file}"`, ...extra }] };
  };
  const jsonHook = (name: string, payload: object, extra: Record<string, unknown> = {}) =>
    writeHook(name, `console.log(${JSON.stringify(JSON.stringify(payload))});\n`, extra);

  const guardByCmd = writeHook(
    "guard-by-cmd.mjs",
    `import fs from "node:fs";
const input = JSON.parse(fs.readFileSync(0, "utf8"));
const cmd = input?.tool_input?.command ?? "";
console.log(JSON.stringify(cmd.includes("typo")
  ? { decision: "block", reason: "Force push is frozen.", extraField: true }
  : { decision: "block", reason: "Force push is frozen." }));
`,
  );

  fs.mkdirSync(homes.codex, { recursive: true });
  fs.writeFileSync(path.join(homes.codex, "hooks.json"), JSON.stringify({
    hooks: {
      PreToolUse: [
        { matcher: "Bash", ...jsonHook("unknown-top.mjs", { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: "Deploys are frozen." }, extra: true }) },
        { matcher: "Bash", ...jsonHook("wrong-type.mjs", { decision: "block", reason: "Deploys are frozen.", systemMessage: 123 }) },
        { matcher: "Bash", ...jsonHook("fail-open-ask.mjs", { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "ask" } }) },
        { matcher: "Bash", ...jsonHook("fail-closed-wrong-type.mjs", { systemMessage: 123 }, { onFailure: "block" }) },
        { matcher: "Bash", ...jsonHook("async-unknown-deny.mjs", { decision: "block", reason: "Deploys are frozen.", extra: true }, { async: true }) },
        { matcher: "Bash", ...jsonHook("async-wrong-type.mjs", { systemMessage: 123 }, { async: true }) },
        { matcher: "Bash", ...jsonHook("async-skipped-extra.mjs", { decision: "block", reason: "Deploys are frozen.", extra: true }, { async: true, onFailure: "block" }) },
        { matcher: "Bash", ...guardByCmd },
      ],
      PermissionRequest: [
        jsonHook("fail-closed-perm-bad-decision.mjs", { hookSpecificOutput: { hookEventName: "PermissionRequest", decision: 123 } }, { onFailure: "block" }),
      ],
      Interrupt: [
        jsonHook("interrupt-bad-field.mjs", { extra: true }, { onFailure: "block" }),
        jsonHook("interrupt-skipped-extra.mjs", { extra: true }, { async: true, onFailure: "block" }),
      ],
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
  const at = (selector: string) => () => doc.querySelector<HTMLButtonElement>(selector);
  const openCard = async (scriptName: string) => {
    await waitForDom(doc, scriptName, () => [...doc.querySelectorAll(".hook-card")].some((card) => card.textContent?.includes(scriptName)));
    const card = [...doc.querySelectorAll(".hook-card")].find((el) => el.textContent?.includes(scriptName))!;
    card.querySelector<HTMLButtonElement>('[data-focus-key^="hook-test-open:"]')!.click();
  };
  const runCard = async (scriptName: string) => {
    await openCard(scriptName);
    await press("Run", at('[data-focus-key="hook-test-run"]'));
    await waitForDom(doc, `${scriptName} result`, () => doc.querySelector('[data-testid="hook-test-result"]'));
    const badge = doc.querySelector('[data-testid="hook-verdict-badge"]')!.textContent;
    const text = doc.querySelector('[data-testid="hook-test-result"]')!.textContent!;
    await press("Close inspector", at('button[aria-label="Close inspector"]'));
    return { badge, text };
  };

  await press("Skills", at('#nav [data-focus-key="nav:skills"]'));
  await press("Hooks", at('[data-focus-key="hub-tab:hooks"]'));

  const unknownTop = await runCard("unknown-top.mjs");
  assert.equal(unknownTop.badge, "Deny · does not block");
  assert.match(unknownTop.text, /Codex refuses this PreToolUse answer: extra is not an accepted field\./);

  const wrongType = await runCard("wrong-type.mjs");
  assert.equal(wrongType.badge, "Deny · does not block");
  assert.match(wrongType.text, /Codex refuses this PreToolUse answer: systemMessage must be a string or null\./);

  const failOpenAsk = await runCard("fail-open-ask.mjs");
  assert.equal(failOpenAsk.badge, "Invalid JSON · does not block");
  assert.match(failOpenAsk.text, /Codex refuses this PreToolUse answer: hookSpecificOutput\.permissionDecision "ask" is not supported on PreToolUse\./);
  assert.doesNotMatch(failOpenAsk.text, /Reason:|Parse error:/);

  const failClosedBadDecision = await runCard("fail-closed-perm-bad-decision.mjs");
  assert.equal(failClosedBadDecision.badge, "Invalid JSON · blocks action");
  assert.match(failClosedBadDecision.text, /Codex blocks PermissionRequest because it refuses this answer: hookSpecificOutput\.decision must be an object or null\./);
  assert.doesNotMatch(failClosedBadDecision.text, /must be a string|Reason:|Parse error:/);

  const interruptBad = await runCard("interrupt-bad-field.mjs");
  assert.equal(interruptBad.badge, "Invalid JSON · does not block");
  assert.match(interruptBad.text, /A hook cannot block Interrupt in Codex\. Codex refuses this answer: extra is not an accepted field\./);
  assert.doesNotMatch(interruptBad.text, /Reason:|Parse error:/);

  const interruptSkipped = await runCard("interrupt-skipped-extra.mjs");
  assert.equal(interruptSkipped.badge, "Invalid JSON · does not block");
  assert.match(interruptSkipped.text, /A hook cannot block Interrupt in Codex\. Codex skips async command hooks configured with onFailure: "block"\./);
  assert.doesNotMatch(interruptSkipped.text, /Codex refuses this answer/);

  const asyncDeny = await runCard("async-unknown-deny.mjs");
  assert.equal(asyncDeny.badge, "Deny · does not block");
  assert.match(asyncDeny.text, /A background command hook cannot block PreToolUse in Codex\. Codex refuses this answer: extra is not an accepted field\./);

  const asyncWrongType = await runCard("async-wrong-type.mjs");
  assert.equal(asyncWrongType.badge, "Invalid JSON · does not block");
  assert.match(asyncWrongType.text, /A background command hook cannot block PreToolUse in Codex\. Codex refuses this answer: systemMessage must be a string or null\./);
  assert.doesNotMatch(asyncWrongType.text, /Reason:|Parse error:/);

  const asyncSkipped = await runCard("async-skipped-extra.mjs");
  assert.equal(asyncSkipped.badge, "Deny · does not block");
  assert.match(asyncSkipped.text, /Codex skips async command hooks configured with onFailure: "block"\./);
  assert.doesNotMatch(asyncSkipped.text, /extra is not an accepted field/);

  const guardrails = () => doc.querySelector('section[aria-label="Saved guardrails"]');
  const guardrailButton = (text: string) => () => [...(guardrails()?.querySelectorAll("button") ?? [])].find((button) => button.textContent === text);
  const setField = (field: HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement, value: string) => {
    const proto = field.tagName === "SELECT" ? dom.window.HTMLSelectElement.prototype
      : field.tagName === "TEXTAREA" ? dom.window.HTMLTextAreaElement.prototype
        : dom.window.HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(field, value);
    field.dispatchEvent(new dom.window.Event(field.tagName === "SELECT" ? "change" : "input", { bubbles: true }));
  };

  // A fail-closed (onFailure: "block") non-denial Codex refuses renders as Invalid JSON · blocks action once and fails an Expect allow guardrail.
  await openCard("fail-closed-wrong-type.mjs");
  await press("Run", at('[data-focus-key="hook-test-run"]'));
  await waitForDom(doc, "fail-closed-wrong-type.mjs result", () => doc.querySelector('[data-testid="hook-test-result"]'));
  assert.equal(doc.querySelector('[data-testid="hook-verdict-badge"]')!.textContent, "Invalid JSON · blocks action");
  const failClosedText = doc.querySelector('[data-testid="hook-test-result"]')!.textContent!;
  assert.match(failClosedText, /Codex blocks PreToolUse because it refuses this answer: systemMessage must be a string or null\./);
  assert.doesNotMatch(failClosedText, /Allowed by hook|Reason:|Parse error:/);
  setField(guardrails()!.querySelector<HTMLInputElement>('[aria-label="Guardrail name"]')!, "Allow status");
  setField(guardrails()!.querySelector<HTMLSelectElement>('[aria-label="Expected decision"]')!, "allow");
  await press("Save case", guardrailButton("Save case"));
  await waitForDom(doc, "saved allow case", () => guardrails()!.querySelectorAll('button[aria-label^="Remove "]').length === 1);
  await press("Preview saved cases", guardrailButton("Preview saved cases"));
  await press("Verify saved cases", guardrailButton("Verify saved cases"));
  const closedResults = () => doc.querySelectorAll('ul[aria-label="Guardrail results"] li');
  await waitForDom(doc, "fail-closed guardrail result", () => closedResults().length === 1);
  assert.deepEqual([...closedResults()].map((row) => row.textContent), [
    "FailAllow status · Expected allow, observed invalid-jsonCodex blocks PreToolUse because it refuses this answer: systemMessage must be a string or null.",
  ]);
  await press("Close inspector", at('button[aria-label="Close inspector"]'));

  // Saved guardrails: both cases expect and observe deny, so only the row with the bad field shows the refusal note.
  await openCard("guard-by-cmd.mjs");
  await waitForDom(doc, "stdin editor", () => doc.querySelector<HTMLTextAreaElement>('[data-testid="hook-stdin-json"]')?.value);
  const stdinEditor = () => doc.querySelector<HTMLTextAreaElement>('[data-testid="hook-stdin-json"]')!;

  const saveCase = async (name: string, command: string, saved: number) => {
    const parsed = JSON.parse(stdinEditor().value);
    parsed.tool_input = { ...(parsed.tool_input ?? {}), command };
    setField(stdinEditor(), JSON.stringify(parsed, null, 2));
    setField(guardrails()!.querySelector<HTMLInputElement>('[aria-label="Guardrail name"]')!, name);
    setField(guardrails()!.querySelector<HTMLSelectElement>('[aria-label="Expected decision"]')!, "deny");
    await press("Save case", guardrailButton("Save case"));
    await waitForDom(doc, `saved case ${name}`, () => guardrails()!.querySelectorAll('button[aria-label^="Remove "]').length === saved);
  };

  await saveCase("Clean denial", "git push --force", 1);
  await saveCase("Unknown-field denial", "git push --force --typo", 2);
  await press("Preview saved cases", guardrailButton("Preview saved cases"));
  await press("Verify saved cases", guardrailButton("Verify saved cases"));
  const results = () => doc.querySelectorAll('ul[aria-label="Guardrail results"] li');
  await waitForDom(doc, "guardrail results", () => results().length === 2);
  assert.deepEqual([...results()].map((row) => row.textContent), [
    "PassClean denial · Expected deny, observed deny",
    "PassUnknown-field denial · Expected deny, observed denyCodex refuses this PreToolUse answer: extraField is not an accepted field.",
  ]);
});
