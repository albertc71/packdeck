// Intent: in linked agent homes (Grok Build, Antigravity, Pi), subagents and hooks switched off by Packdeck render
// as plain Off in each item's panel and in Who has what, while external switch-offs stay Off in the agent's settings.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { switchNativeHooks } from "../src/apply.ts";
import { openEngine } from "../src/engine.ts";
import { createPanelRequests } from "../src/panel-requests.ts";
import { homesFromEnv } from "../src/paths.ts";
import { chooseMenu, closePanel, itemPanel, openItem, openPart, panelWindow, waitForDom } from "./panel-setup.ts";

const json = (doc: unknown) => `${JSON.stringify(doc, null, 2)}\n`;

test("panels and Who has what label Packdeck switch-offs as plain Off in linked Grok, Antigravity, and Pi homes", async (t) => {
  const { dir, dom, mount } = panelWindow(t);
  const packdeck = path.join(dir, "packdeck");
  const claude = path.join(dir, "claude");
  const codex = path.join(dir, "codex");
  const cursor = path.join(dir, "cursor");
  const grokReal = path.join(dir, "grok-real");
  const geminiReal = path.join(dir, "gemini-real");
  const piReal = path.join(dir, "pi-real");
  for (const folder of [packdeck, claude, codex, cursor, grokReal, geminiReal, piReal]) {
    fs.mkdirSync(folder, { recursive: true });
  }
  const grok = path.join(dir, "grok");
  const gemini = path.join(dir, "gemini");
  const pi = path.join(dir, "pi");
  fs.symlinkSync(grokReal, grok, "junction");
  fs.symlinkSync(geminiReal, gemini, "junction");
  fs.symlinkSync(piReal, pi, "junction");

  fs.writeFileSync(path.join(claude, "settings.json"), "{}\n");
  fs.writeFileSync(path.join(codex, "config.toml"), "");
  fs.writeFileSync(path.join(gemini, "config.json"), "{}\n");
  fs.writeFileSync(path.join(gemini, "skills.json"), json({ exclude: [] }));

  fs.mkdirSync(path.join(grok, "agents"), { recursive: true });
  fs.mkdirSync(path.join(claude, "agents"), { recursive: true });
  fs.writeFileSync(path.join(grok, "agents", "audit-grok.md"), "---\nname: audit-grok\n---\nAudit.\n");
  fs.writeFileSync(path.join(grok, "agents", "external-grok.md"), "---\nname: external-grok\n---\nExternal.\n");
  fs.writeFileSync(path.join(claude, "agents", "shared-reviewer.md"), "---\nname: shared-reviewer\n---\nReview.\n");
  fs.writeFileSync(
    path.join(grok, "config.toml"),
    [
      "[subagents.toggle]",
      "external-grok = false",
      "",
      "[[hooks.PreToolUse]]",
      'matcher = "Write"',
      'hooks = [{ type = "command", command = "echo grok-toml-ours" }]',
      "",
    ].join("\n"),
  );

  fs.mkdirSync(path.join(grok, "hooks"), { recursive: true });
  fs.writeFileSync(
    path.join(grok, "hooks", "audit.json"),
    json({
      hooks: {
        PreToolUse: [
          {
            matcher: "Bash",
            hooks: [
              { type: "command", command: "echo grok-json-ours" },
              { type: "command", command: "echo grok-json-ext" },
            ],
          },
        ],
      },
    }),
  );
  fs.writeFileSync(path.join(grok, "disabled-hooks"), "global/audit:pre_tool_use[0].hooks[1]\n");

  fs.writeFileSync(
    path.join(gemini, "hooks.json"),
    json({
      "safety-gate": {
        PreToolUse: [{ matcher: "run_command", hooks: [{ type: "command", command: "echo agy-ours" }] }],
      },
      "manual-gate": {
        enabled: false,
        SessionStart: [{ type: "command", command: "echo agy-ext" }],
      },
    }),
  );

  const piExtDir = path.join(pi, "extensions");
  fs.mkdirSync(piExtDir, { recursive: true });
  const guardExt = path.join(piExtDir, "guard.ts");
  const manualExt = path.join(piExtDir, "manual.ts");
  fs.writeFileSync(guardExt, "export default function guard() {}\n");
  fs.writeFileSync(manualExt, "export default function manual() {}\n");
  fs.writeFileSync(path.join(pi, "settings.json"), json({ extensions: [`-${manualExt}`] }));

  const homes = homesFromEnv(
    {
      PACKDECK_HOME: packdeck,
      PACKDECK_CLAUDE_HOME: claude,
      PACKDECK_CODEX_HOME: codex,
      PACKDECK_CURSOR_HOME: cursor,
      PACKDECK_GROK_HOME: grok,
      PACKDECK_GEMINI_HOME: gemini,
      PACKDECK_PI_HOME: pi,
      PACKDECK_GROK_SYSTEM_DIR: "",
    },
    dir,
  );
  switchNativeHooks(
    packdeck,
    { homes, allowRoots: [dir], registerWithCli: false },
    [
      { agent: "grok", name: "global/audit:pre_tool_use[0].hooks[0]" },
      { agent: "grok", name: "user:pre_tool_use[0].hooks[0]" },
    ],
    false,
  );

  const service = openEngine({ home: packdeck, homes, allowRoots: [dir], registerWithCli: false });
  const requests = createPanelRequests(service);
  mount(async (name, input) => requests[name](input));
  const doc = dom.window.document;
  const idle = () => doc.querySelector('#app[aria-busy="false"]');

  await waitForDom(doc, "panel draws initial view", () => Boolean(idle() && doc.querySelector('#nav [data-focus-key="nav:skills"]')));
  doc.querySelector<HTMLButtonElement>('#nav [data-focus-key="nav:skills"]')!.click();
  await waitForDom(doc, "Subagents tab", () => Boolean(idle() && doc.querySelector('[data-focus-key="hub-tab:agents"]')));
  doc.querySelector<HTMLButtonElement>('[data-focus-key="hub-tab:agents"]')!.click();
  const row = (key: string) => doc.querySelector<HTMLElement>(`[data-item^="${key}"]`);
  const commandRow = (command: string) => [...doc.querySelectorAll<HTMLElement>("[data-hook-id]")].find((item) => item.textContent?.includes(command)) ?? null;
  // One agent's line under Agents in an item's panel says what that agent does with it.
  const agentLine = (agent: string) => itemPanel(doc)?.querySelector<HTMLElement>(`[data-agent-line="${agent}"]`);
  const inspect = async (item: Element | null, agent: string) => {
    await openItem(doc, item);
    await openPart(doc, "agents");
    return agentLine(agent)!.textContent!;
  };
  const switchOff = async (item: Element | null, agent: string) => {
    await inspect(item, agent);
    agentLine(agent)!.querySelector<HTMLButtonElement>('[role="switch"]')!.click();
    await waitForDom(doc, `${agent} is switched off`, () => Boolean(idle() && agentLine(agent)?.querySelector('[role="switch"][aria-checked="false"]')));
    await closePanel(doc);
  };
  const ours = async (item: Element | null, agent: string, what: string) => {
    const said = await inspect(item, agent);
    assert.match(said, /Off/, what);
    assert.doesNotMatch(itemPanel(doc)!.textContent!, /Off in the agent's settings/, what);
    await closePanel(doc);
  };
  const external = async (item: Element | null, agent: string, what: string) => {
    assert.match(await inspect(item, agent), /Off in the agent's settings/, what);
    await closePanel(doc);
  };

  const audit = "grok:agent:agents/audit-grok.md", reviewer = "claude:agent:agents/shared-reviewer.md";
  await waitForDom(doc, "the subagents", () => Boolean(idle() && row(audit)));
  for (const id of [audit, reviewer]) await switchOff(row(id), "grok");
  for (const id of [audit, reviewer]) await ours(row(id), "grok", id);
  await external(row("grok:agent:agents/external-grok.md"), "grok", "external-grok");

  doc.querySelector<HTMLButtonElement>('[data-focus-key="hub-tab:hooks"]')!.click();
  await waitForDom(doc, "the hooks", () => Boolean(idle() && doc.querySelectorAll("[data-hook-id]").length >= 7));
  await switchOff(row("antigravity:safety-gate:"), "antigravity");
  await switchOff(row("pi:ext:guard.ts"), "pi");
  await ours(commandRow("echo grok-json-ours"), "grok", "the hook in Grok's hooks folder");
  await ours(commandRow("echo grok-toml-ours"), "grok", "the hook in Grok's config.toml");
  await ours(row("antigravity:safety-gate:"), "antigravity", "safety-gate");
  await ours(row("pi:ext:guard.ts"), "pi", "guard.ts");
  await external(commandRow("echo grok-json-ext"), "grok", "the hook in Grok's own list");
  await external(row("antigravity:manual-gate:"), "antigravity", "manual-gate");
  await external(row("pi:ext:manual.ts"), "pi", "manual.ts");

  await chooseMenu(doc, "View", "Who has what");
  await waitForDom(doc, "Who has what draws", () => Boolean(idle() && doc.querySelector('[data-testid="coverage-matrix"]')));
  doc.querySelector<HTMLButtonElement>('[data-matrix-kind="all"]')!.click();
  await waitForDom(doc, "every type in the grid", () => Boolean(doc.querySelector('[data-matrix-cell="grok:agent:agents/audit-grok.md::grok"]')));

  const stateOf = (selector: string) => doc.querySelector(selector)?.getAttribute("data-matrix-state");
  assert.equal(stateOf('[data-matrix-cell="grok:agent:agents/audit-grok.md::grok"]'), "off-packdeck");
  assert.equal(stateOf('[data-matrix-cell="claude:agent:agents/shared-reviewer.md::grok"]'), "off-packdeck");
  assert.equal(stateOf('[data-matrix-cell="grok:agent:agents/external-grok.md::grok"]'), "off-external");
  assert.equal(stateOf('[data-matrix-cell="pi:ext:guard.ts::pi"]'), "off-packdeck");
  assert.equal(stateOf('[data-matrix-cell="pi:ext:manual.ts::pi"]'), "off-external");
  const grokJsonStates = [...doc.querySelectorAll('[data-matrix-cell^="grok:hooks/audit.json:"][data-matrix-cell$="::grok"]')]
    .map((el) => el.getAttribute("data-matrix-state"))
    .sort();
  assert.deepEqual(grokJsonStates, ["off-external", "off-packdeck"]);
  assert.equal(stateOf('[data-matrix-cell^="grok:config.toml:"][data-matrix-cell$="::grok"]'), "off-packdeck");
  assert.equal(stateOf('[data-matrix-cell^="antigravity:safety-gate:"][data-matrix-cell$="::antigravity"]'), "off-packdeck");
  assert.equal(stateOf('[data-matrix-cell^="antigravity:manual-gate:"][data-matrix-cell$="::antigravity"]'), "off-external");
});
