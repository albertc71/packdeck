// Intent: in linked agent homes (Grok Build, Antigravity, Pi), subagents and hooks switched off by Packdeck render
// as neutral Off (Packdeck) across Subagents hub, Agent Inspector, Hooks hub, Hook Inspector, and Coverage Matrix,
// while external switch-offs stay warning External off.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { switchNativeHooks } from "../src/apply.ts";
import { openEngine } from "../src/engine.ts";
import { createPanelRequests } from "../src/panel-requests.ts";
import { homesFromEnv } from "../src/paths.ts";
import { panelWindow, waitForDom } from "./panel-setup.ts";

const json = (doc: unknown) => `${JSON.stringify(doc, null, 2)}\n`;

test("panel hub, inspectors, and Coverage Matrix label Packdeck switch-offs as Off (Packdeck) in linked Grok, Antigravity, and Pi homes", async (t) => {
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
        SessionStart: [{ matcher: "*", hooks: [{ type: "command", command: "echo agy-ext" }] }],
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
  await waitForDom(doc, "audit-grok pill", () => Boolean(idle() && doc.querySelector('[data-focus-key="agent-harness:grok:grok:agent:agents/audit-grok.md"]')));

  doc.querySelector<HTMLButtonElement>('[data-focus-key="agent-harness:grok:grok:agent:agents/audit-grok.md"]')!.click();
  await waitForDom(doc, "audit-grok updates to off-packdeck", () =>
    Boolean(idle() && /off \(packdeck\)/i.test(doc.querySelector('[data-focus-key="agent-harness:grok:grok:agent:agents/audit-grok.md"]')?.textContent ?? "")),
  );
  doc.querySelector<HTMLButtonElement>('[data-focus-key="agent-harness:grok:claude:agent:agents/shared-reviewer.md"]')!.click();
  await waitForDom(doc, "shared-reviewer updates to off-packdeck", () =>
    Boolean(idle() && /off \(packdeck\)/i.test(doc.querySelector('[data-focus-key="agent-harness:grok:claude:agent:agents/shared-reviewer.md"]')?.textContent ?? "")),
  );

  const auditPill = doc.querySelector<HTMLButtonElement>('[data-focus-key="agent-harness:grok:grok:agent:agents/audit-grok.md"]')!;
  const sharedPill = doc.querySelector<HTMLButtonElement>('[data-focus-key="agent-harness:grok:claude:agent:agents/shared-reviewer.md"]')!;
  const extAgentPill = doc.querySelector<HTMLButtonElement>('[data-focus-key="agent-harness:grok:grok:agent:agents/external-grok.md"]')!;
  assert.doesNotMatch(auditPill.className, /warning/);
  assert.doesNotMatch(sharedPill.className, /warning/);
  assert.match(extAgentPill.textContent ?? "", /external off/i);
  assert.match(extAgentPill.className, /warning/);

  doc.querySelector<HTMLButtonElement>('[data-focus-key="agent-inspect:claude:agent:agents/shared-reviewer.md"]')!.click();
  await waitForDom(doc, "shared-reviewer Inspector", () => doc.querySelector('[data-testid="agent-overview"]')?.textContent?.includes("Off (Packdeck)"));
  assert.doesNotMatch(doc.querySelector('[role="dialog"]')?.textContent ?? "", /External off/);
  doc.querySelector<HTMLButtonElement>('[data-focus-key="close-inspector"]')!.click();
  await waitForDom(doc, "Agent Inspector closes", () => !doc.querySelector('[data-testid="agent-overview"]'));

  doc.querySelector<HTMLButtonElement>('[data-focus-key="hub-tab:hooks"]')!.click();
  await waitForDom(doc, "hooks cards draw", () => Boolean(idle() && doc.querySelectorAll(".hook-card").length >= 7));
  const hookCard = (needle: string) => [...doc.querySelectorAll<HTMLElement>(".hook-card")].find((c) => c.textContent?.includes(needle));
  hookCard("safety-gate")!.querySelector<HTMLButtonElement>('[data-focus-key^="hook-agent:antigravity:"]')!.click();
  await waitForDom(doc, "safety-gate updates to off-packdeck", () =>
    Boolean(idle() && /off \(packdeck\)/i.test(hookCard("safety-gate")?.querySelector('[data-focus-key^="hook-agent:antigravity:"]')?.textContent ?? "")),
  );
  doc.querySelector<HTMLButtonElement>('[data-focus-key="hook-agent:pi:pi:ext:guard.ts"]')!.click();
  await waitForDom(doc, "guard.ts updates to off-packdeck", () =>
    Boolean(idle() && /off \(packdeck\)/i.test(doc.querySelector('[data-focus-key="hook-agent:pi:pi:ext:guard.ts"]')?.textContent ?? "")),
  );

  for (const [needle, agent] of [
    ["echo grok-json-ours", "grok"],
    ["echo grok-toml-ours", "grok"],
    ["safety-gate", "antigravity"],
    ["guard.ts", "pi"],
  ] as const) {
    const pill = hookCard(needle)!.querySelector<HTMLButtonElement>(`[data-focus-key^="hook-agent:${agent}:"]`)!;
    assert.match(pill.textContent ?? "", /off \(packdeck\)/i, `${needle} pill label`);
    assert.doesNotMatch(pill.className, /warning/, `${needle} pill neutral colour`);
    assert.doesNotMatch(hookCard(needle)!.textContent ?? "", /External off/, `${needle} card status`);
  }
  for (const [needle, agent] of [
    ["echo grok-json-ext", "grok"],
    ["manual-gate", "antigravity"],
    ["manual.ts", "pi"],
  ] as const) {
    const pill = hookCard(needle)!.querySelector<HTMLButtonElement>(`[data-focus-key^="hook-agent:${agent}:"]`)!;
    assert.match(pill.textContent ?? "", /external off/i, `${needle} external pill label`);
    assert.match(pill.className, /warning/, `${needle} external pill warning colour`);
  }

  hookCard("echo grok-json-ours")!.querySelector<HTMLButtonElement>('[data-focus-key^="hook-inspect:"]')!.click();
  await waitForDom(doc, "Hook Inspector opens", () => doc.querySelector('[data-testid="hook-overview"]')?.textContent?.includes("Off (Packdeck)"));
  assert.doesNotMatch(doc.querySelector('[role="dialog"]')?.textContent ?? "", /External off/);
  doc.querySelector<HTMLButtonElement>('[data-focus-key="close-inspector"]')!.click();
  await waitForDom(doc, "Hook Inspector closes", () => !doc.querySelector('[data-testid="hook-overview"]'));

  doc.querySelector<HTMLButtonElement>('[data-focus-key="skills-layout:matrix"]')!.click();
  await waitForDom(doc, "Coverage Matrix draws", () => Boolean(idle() && doc.querySelector('[data-testid="coverage-matrix"]')));
  doc.querySelector<HTMLButtonElement>('[data-matrix-kind="all"]')!.click();
  await waitForDom(doc, "Matrix shows all items", () => Boolean(doc.querySelector('[data-matrix-cell="grok:agent:agents/audit-grok.md::grok"]')));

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
