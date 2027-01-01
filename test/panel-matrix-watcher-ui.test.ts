// Built panel integration tests for Coverage Matrix UI and quiet live-watch refreshes.
// Intent source: PACK-414 goal, PACK-394 matrix_watcher spec, and VISION.md visibility rules.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { openEngine } from "../src/engine.ts";
import { createPanelRequests } from "../src/panel-requests.ts";
import { chooseMenu, fixtures, openPart, panelWindow, tick, waitForDom } from "./panel-setup.ts";

function writeSkill(dir: string, name: string, desc: string, body: string) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: ${desc}\n---\n\n# ${name}\n${body}\n`);
}

test("Coverage Matrix switches layouts, filters kinds/agents, opens Inspector, toggles cells, and refreshes quietly on packdeckWatch events", async (t) => {
  let holdNextSnapshot: (() => void) | null = null;
  let snapshotGate: Promise<void> | null = null;
  let holdNextVerify: (() => void) | null = null;
  let verifyGate: Promise<void> | null = null;
  // Register before panelWindow(t) so held bridge calls release before panelWindow drains pending promises.
  t.after(() => {
    snapshotGate = null;
    holdNextSnapshot?.();
    verifyGate = null;
    holdNextVerify?.();
  });
  const { dir, dom, mount } = panelWindow(t);
  let watchListener: ((event: { paths: string[]; at: number; limited?: boolean; warning?: string }) => void) | null = null;
  let unsubscribed = false;

  (dom.window as typeof dom.window & {
    packdeckWatch?: {
      onChange: (listener: (event: { paths: string[]; at: number; limited?: boolean; warning?: string }) => void) => () => void;
    };
  }).packdeckWatch = {
    onChange: (listener) => {
      watchListener = listener;
      return () => { unsubscribed = true; };
    },
  };

  const packdeck = path.join(dir, "packdeck");
  const claude = path.join(dir, "claude");
  const codex = path.join(dir, "codex");
  const gemini = path.join(dir, "gemini");
  const grok = path.join(dir, "grok");
  const cursorAbsent = path.join(dir, "cursor-absent");
  for (const d of [claude, codex, gemini, grok]) fs.mkdirSync(d, { recursive: true });
  fs.copyFileSync(path.join(fixtures, "settings", "claude-settings.json"), path.join(claude, "settings.json"));
  fs.copyFileSync(path.join(fixtures, "settings", "codex-config.toml"), path.join(codex, "config.toml"));
  fs.copyFileSync(path.join(fixtures, "settings", "gemini-config.json"), path.join(gemini, "config.json"));
  fs.copyFileSync(path.join(fixtures, "settings", "gemini-skills.json"), path.join(gemini, "skills.json"));
  fs.copyFileSync(path.join(fixtures, "settings", "grok-config.toml"), path.join(grok, "config.toml"));

  // MCP config with cross-harness drift on github-tools
  fs.writeFileSync(
    path.join(dir, ".claude.json"),
    JSON.stringify({ mcpServers: { "github-tools": { command: "node", args: ["/v1.js"] } } }, null, 2),
  );
  fs.appendFileSync(
    path.join(codex, "config.toml"),
    '\n[mcp_servers.github-tools]\ncommand = "node"\nargs = ["/v2.js"]\n',
  );

  // Drifted skill across Claude and Codex + Claude subagent + local command hook
  const claudeSkills = path.join(claude, "skills");
  const codexSkills = path.join(codex, "skills");
  writeSkill(path.join(claudeSkills, "deploy-check"), "deploy-check", "Deploy checklist", "Claude v1");
  writeSkill(path.join(codexSkills, "deploy-check"), "deploy-check", "Deploy checklist", "Codex v2");
  fs.mkdirSync(path.join(claude, "agents"), { recursive: true });
  fs.writeFileSync(path.join(claude, "agents", "reviewer.md"), "---\nname: reviewer\ndescription: Review helper\n---\nCheck diffs.\n");
  const hookScript = path.join(claude, "hooks", "guard.mjs");
  fs.mkdirSync(path.dirname(hookScript), { recursive: true });
  const guardSource = 'import fs from "node:fs";\nconst p = JSON.parse(fs.readFileSync(0, "utf8"));\nprocess.exit(p.tool_input?.command === "git push --force" ? 2 : 0);\n';
  fs.writeFileSync(hookScript, guardSource);
  const claudeSettings = JSON.parse(fs.readFileSync(path.join(claude, "settings.json"), "utf8"));
  claudeSettings.hooks = { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: `${JSON.stringify(process.execPath)} ${JSON.stringify(hookScript)}` }] }] };
  fs.writeFileSync(path.join(claude, "settings.json"), JSON.stringify(claudeSettings, null, 2));

  const homes = {
    userHome: dir,
    packdeck,
    claude,
    codex,
    gemini,
    grok,
    cursor: cursorAbsent,
    skillRoots: [
      { id: "claude", path: claudeSkills, harnesses: ["claude"], configHarnesses: ["claude"] },
      { id: "codex", path: codexSkills, harnesses: ["codex"], configHarnesses: ["codex"] },
    ],
  };
  const engine = openEngine({ home: packdeck, homes, allowRoots: [dir], registerWithCli: false });
  const requests = createPanelRequests(engine);
  const pack = path.join(dir, "matt");
  fs.cpSync(path.join(fixtures, "matt"), pack, { recursive: true });
  requests["packdeck.add"]({ source: pack, folders: [] });
  requests["packdeck.scan"]();

  const calls: string[] = [];
  const callWaiters = new Set<() => void>();
  const waitForCalls = (predicate: () => boolean, label: string) =>
    predicate()
      ? Promise.resolve()
      : new Promise<void>((resolve, reject) => {
          const timer = setTimeout(() => {
            callWaiters.delete(check);
            reject(new Error(`Timed out waiting for ${label}`));
          }, 10_000);
          const check = () => {
            if (!predicate()) return;
            clearTimeout(timer);
            callWaiters.delete(check);
            resolve();
          };
          callWaiters.add(check);
        });
  const notifyCallWaiters = () => { for (const check of [...callWaiters]) check(); };
  let verifyComputed = false;
  mount(async (name, input) => {
    calls.push(name);
    notifyCallWaiters();
    const result = await requests[name](input);
    if (name === "packdeck.snapshot" && snapshotGate) await snapshotGate;
    if (name === "packdeck.hook.guardrail.verify") {
      verifyComputed = true;
      notifyCallWaiters();
      if (verifyGate) await verifyGate;
    }
    return result;
  });

  const doc = dom.window.document;
  await waitForDom(doc, "initial load finishes", () => doc.querySelector('#app[aria-busy="false"] #nav button'));
  assert.ok(watchListener, "panel subscribes to packdeckWatch");

  // Open the Library and ask its View menu who has what
  doc.querySelector<HTMLButtonElement>('#nav [data-focus-key="nav:skills"]')!.click();
  await waitForDom(doc, "the View button renders", () => doc.querySelector("#library-view"));
  await chooseMenu(doc, "View", "Who has what");
  await waitForDom(doc, "coverage matrix renders", () => doc.querySelector('[data-testid="coverage-matrix"]'));

  // Detected agents appear; the absent Grok Build desktop app stays hidden until Show all agents is toggled
  const colIds = () =>
    [...doc.querySelectorAll('[data-testid="coverage-matrix"] th[data-matrix-harness]')].map((el) =>
      el.getAttribute("data-matrix-harness"),
    );
  assert.ok(colIds().includes("claude"));
  assert.ok(colIds().includes("codex"));
  assert.ok(!colIds().includes("cursor"));
  doc.querySelector<HTMLButtonElement>('[data-testid="matrix-show-all-agents"]')!.click();
  await waitForDom(doc, "absent cursor column appears", () => colIds().includes("cursor"));
  doc.querySelector<HTMLButtonElement>('[data-testid="matrix-show-all-agents"]')!.click();
  await waitForDom(doc, "absent cursor column hides again", () => !colIds().includes("cursor"));

  // The table holds the type Library is on until it is asked for every type.
  assert.ok(!doc.querySelector('[data-matrix-row-kind="mcp"]'));
  doc.querySelector<HTMLButtonElement>('[data-matrix-kind="all"]')!.click();
  await waitForDom(doc, "every type has its rows", () => doc.querySelector('[data-matrix-row-kind="mcp"]'));

  // Cross-agent drift shows on both deploy-check skill and github-tools MCP rows
  assert.equal(
    doc.querySelector('[data-matrix-cell="installed:claude:deploy-check::claude"]')?.getAttribute("data-matrix-state"),
    "drifted",
  );
  assert.equal(
    doc.querySelector('[data-matrix-cell="claude-json:mcp:github-tools::claude"]')?.getAttribute("data-matrix-state"),
    "drifted",
  );
  assert.ok(doc.querySelector('[data-matrix-row-kind="agent"]'));

  // Pressing an item's name in Who has what opens its panel
  doc.querySelector<HTMLButtonElement>('[data-matrix-row="claude-json:mcp:github-tools"] button')!.click();
  await waitForDom(doc, "MCP inspector opens from matrix", () => doc.querySelector("[data-item-panel]"));
  doc.querySelector<HTMLButtonElement>('button[aria-label="Close panel"]')!.click();
  await waitForDom(doc, "inspector closes", () => !doc.querySelector("[data-item-panel]"));

  // Toggling a switchable skill cell updates disk & matrix cell state
  doc.querySelector<HTMLButtonElement>('[data-matrix-cell="installed:claude:deploy-check::claude"] button')!.click();
  await waitForDom(doc, "toggled skill cell becomes off-packdeck", () =>
    doc.querySelector('#app[aria-busy="false"]') &&
    doc.querySelector('[data-matrix-cell="installed:claude:deploy-check::claude"]')?.getAttribute("data-matrix-state") === "off-packdeck",
  );

  // Set search text, emit a warning + external skill addition through packdeckWatch without clicking Refresh
  const searchInput = doc.querySelector<HTMLInputElement>("#skills-search")!;
  Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value")!.set!.call(searchInput, "watch-");
  searchInput.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
  await tick();

  writeSkill(path.join(claudeSkills, "watch-added"), "watch-added", "Added externally", "Body");
  requests["packdeck.scan"]();
  const callsBefore = calls.length;
  watchListener!({ paths: [path.join(claudeSkills, "watch-added")], at: Date.now(), warning: "Watch limit warning" });

  await waitForDom(doc, "watch-added appears without Refresh", () =>
    doc.querySelector('[data-matrix-row="installed:claude:watch-added"]'),
  );
  assert.ok(calls.length > callsBefore);
  assert.equal(doc.querySelector<HTMLInputElement>("#skills-search")!.value, "watch-");
  assert.match(doc.querySelector("#messages")?.textContent ?? "", /Watch limit warning/);

  // Clear search so after-hold and the subagent row are visible during the overlapping inspector + watch refresh check.
  Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value")!.set!.call(searchInput, "");
  searchInput.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
  await tick();

  // A watch refresh arriving while a skill inspector's open-time refresh is in flight must not strand readerRefreshing/aria-busy.
  snapshotGate = new Promise<void>((resolve) => { holdNextSnapshot = resolve; });
  doc.querySelector<HTMLButtonElement>('[data-matrix-row="installed:claude:watch-added"] button')!.click();
  await waitForDom(doc, "inspector opens while snapshot is held", () => doc.querySelector("[data-item-panel]") && doc.querySelector('#app[aria-busy="true"]'));
  watchListener!({ paths: [path.join(claudeSkills, "after-hold")], at: Date.now() });
  writeSkill(path.join(claudeSkills, "after-hold"), "after-hold", "Added while inspector refreshed", "Body");
  requests["packdeck.scan"]();
  await new Promise((resolve) => setTimeout(resolve, 180));
  snapshotGate = null;
  holdNextSnapshot!();
  await waitForDom(doc, "inspector open-time refresh finishes and clears aria-busy", () =>
    doc.querySelector('#app[aria-busy="false"]') &&
    doc.querySelector('[data-matrix-row="installed:claude:after-hold"]'),
  );
  doc.querySelector<HTMLButtonElement>('button[aria-label="Close panel"]')!.click();
  await waitForDom(doc, "inspector closes", () => !doc.querySelector("[data-item-panel]"));

  // Open agent inspector stays consistent after an outside edit triggers a watch refresh.
  const agentRowBtn = doc.querySelector<HTMLButtonElement>('[data-matrix-row-kind="agent"] button')!;
  agentRowBtn.click();
  await openPart(doc, "says");
  await waitForDom(doc, "agent inspector opens", () => doc.querySelector("[data-item-panel]")?.textContent?.includes("Check diffs."));
  fs.writeFileSync(path.join(claude, "agents", "reviewer.md"), "---\nname: reviewer\ndescription: Review helper\n---\nUpdated outside.\n");
  watchListener!({ paths: [path.join(claude, "agents", "reviewer.md")], at: Date.now() });
  await waitForDom(doc, "open agent inspector picks up outside edit", () =>
    doc.querySelector("[data-item-panel]")?.textContent?.includes("Updated outside."),
  );
  doc.querySelector<HTMLButtonElement>('button[aria-label="Close panel"]')!.click();
  await waitForDom(doc, "agent inspector closes", () => !doc.querySelector("[data-item-panel]"));

  // Editing a local hook script rotates its content-hashed hook.id; an open Hook Inspector stays attached to that declaration,
  // keeps a fresh preview visible when the snapshot catches up, and never cancels an in-flight guardrail verification.
  const hookRowBtn = doc.querySelector<HTMLButtonElement>('[data-matrix-row-kind="hook"] button')!;
  hookRowBtn.click();
  await openPart(doc, "try");
  await waitForDom(doc, "the hook's test run opens", () => doc.querySelector('[aria-label="Stdin JSON payload"]'));
  const guardrails = doc.querySelector<HTMLElement>('[aria-label="Saved guardrails"]')!;
  const setField = (el: HTMLInputElement | HTMLTextAreaElement, value: string, proto: object) => {
    Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(el, value);
    el.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
  };
  setField(
    doc.querySelector<HTMLTextAreaElement>('[aria-label="Stdin JSON payload"]')!,
    JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "git push --force" } }),
    dom.window.HTMLTextAreaElement.prototype,
  );
  setField(
    guardrails.querySelector<HTMLInputElement>('[aria-label="Guardrail name"]')!,
    "Block force push",
    dom.window.HTMLInputElement.prototype,
  );
  await waitForDom(doc, "Save case button enables", () => {
    const btn = [...guardrails.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Save case");
    return btn && !btn.disabled;
  });
  [...guardrails.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Save case")!.click();
  await waitForDom(doc, "saved guardrail renders", () => guardrails.textContent?.includes("Block force push · Expect deny"));

  const stdinBefore = doc.querySelector<HTMLTextAreaElement>('[aria-label="Stdin JSON payload"]')!;
  const readsBefore = calls.filter((name) => name === "packdeck.hooks.read").length;
  const snapshotsBefore = calls.filter((name) => name === "packdeck.snapshot").length;
  const editedGuard = `${guardSource}// edited\n`;
  fs.writeFileSync(hookScript, editedGuard);
  [...guardrails.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Preview saved cases")!.click();
  await waitForDom(doc, "guardrail preview renders before watcher catches up", () =>
    [...guardrails.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Verify saved cases"),
  );
  const guardrailsBefore = calls.filter((name) => name === "packdeck.hook.guardrails").length;
  watchListener!({ paths: [hookScript], at: Date.now() });
  await waitForCalls(
    () =>
      calls.filter((name) => name === "packdeck.snapshot").length > snapshotsBefore &&
      calls.filter((name) => name === "packdeck.hooks.read").length > readsBefore &&
      calls.filter((name) => name === "packdeck.hook.guardrails").length > guardrailsBefore,
    "watch refresh completes and updates hook.id",
  );
  await tick();
  assert.ok(!doc.querySelector("[data-item-panel]")?.textContent?.includes("Hook not found"), "hook inspector must not show Hook not found after script edit");
  assert.ok(doc.querySelector('[aria-label="Stdin JSON payload"]') === stdinBefore, "the test run stays mounted across hook.id rotation");
  const verifyBtn = [...guardrails.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Verify saved cases");
  assert.ok(verifyBtn, "fresh preview stays visible after snapshot catches up to edited script");

  // Rotate hook.id again while guardrail verification is in flight; verify must not be cancelled.
  verifyGate = new Promise<void>((resolve) => { holdNextVerify = resolve; });
  const cancelsBefore = calls.filter((name) => name === "packdeck.hook.cancel").length;
  verifyBtn!.click();
  await waitForCalls(() => verifyComputed, "verify finishes executing before hook edit");
  const readsMidVerify = calls.filter((name) => name === "packdeck.hooks.read").length;
  const snapshotsMidVerify = calls.filter((name) => name === "packdeck.snapshot").length;
  const guardrailsMidVerify = calls.filter((name) => name === "packdeck.hook.guardrails").length;
  fs.writeFileSync(hookScript, `${editedGuard}// edited again\n`);
  watchListener!({ paths: [hookScript], at: Date.now() });
  await waitForCalls(
    () =>
      calls.filter((name) => name === "packdeck.snapshot").length > snapshotsMidVerify &&
      calls.filter((name) => name === "packdeck.hooks.read").length > readsMidVerify &&
      calls.filter((name) => name === "packdeck.hook.guardrails").length > guardrailsMidVerify,
    "mid-verify watch refresh finishes and updates hook.id",
  );
  await tick();
  verifyGate = null;
  holdNextVerify!();
  await waitForDom(doc, "guardrail results arrive after mid-verify hook.id rotation", () =>
    guardrails.querySelector('[aria-label="Guardrail results"]')?.textContent?.includes("Block force push · Expected deny, observed deny"),
  );
  assert.equal(calls.filter((name) => name === "packdeck.hook.cancel").length, cancelsBefore, "hook.id rotation must not cancel in-flight verification");

  await openPart(doc, "says");
  await waitForDom(doc, "hook source reflects edited script bytes", () =>
    doc.querySelector("[data-item-panel]")?.textContent?.includes("// edited again"),
  );
  doc.querySelector<HTMLButtonElement>('button[aria-label="Close panel"]')!.click();
  await waitForDom(doc, "hook inspector closes", () => !doc.querySelector("[data-item-panel]"));

  dom.window.dispatchEvent(new dom.window.Event("beforeunload"));
  assert.equal(unsubscribed, true);
  dom.window.close();
});
