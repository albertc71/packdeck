// Built panel integration tests for Coverage Matrix UI and quiet live-watch refreshes.
// Intent source: PACK-414 goal, PACK-394 matrix_watcher spec, and VISION.md visibility rules.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { openEngine } from "../src/engine.ts";
import { createPanelRequests } from "../src/panel-requests.ts";
import { fixtures, panelWindow, tick, waitForDom } from "./panel-setup.ts";

function writeSkill(dir: string, name: string, desc: string, body: string) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: ${desc}\n---\n\n# ${name}\n${body}\n`);
}

test("Coverage Matrix switches layouts, filters kinds/agents, opens Inspector, toggles cells, and refreshes quietly on packdeckWatch events", async (t) => {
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

  // Drifted skill across Claude and Codex + Claude subagent
  const claudeSkills = path.join(claude, "skills");
  const codexSkills = path.join(codex, "skills");
  writeSkill(path.join(claudeSkills, "deploy-check"), "deploy-check", "Deploy checklist", "Claude v1");
  writeSkill(path.join(codexSkills, "deploy-check"), "deploy-check", "Deploy checklist", "Codex v2");
  fs.mkdirSync(path.join(claude, "agents"), { recursive: true });
  fs.writeFileSync(path.join(claude, "agents", "reviewer.md"), "---\nname: reviewer\ndescription: Review helper\n---\nCheck diffs.\n");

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
  let holdNextSnapshot: (() => void) | null = null;
  let snapshotGate: Promise<void> | null = null;
  mount(async (name, input) => {
    calls.push(name);
    const result = requests[name](input);
    if (name === "packdeck.snapshot" && snapshotGate) await snapshotGate;
    return result;
  });

  const doc = dom.window.document;
  await waitForDom(doc, "initial load finishes", () => doc.querySelector('#app[aria-busy="false"] #nav button'));
  assert.ok(watchListener, "panel subscribes to packdeckWatch");

  // Open Skills hub and switch to Coverage Matrix layout
  doc.querySelector<HTMLButtonElement>('#nav [data-focus-key="nav:skills"]')!.click();
  await waitForDom(doc, "layout toggle renders", () => doc.querySelector('[data-focus-key="skills-layout:matrix"]'));
  doc.querySelector<HTMLButtonElement>('[data-focus-key="skills-layout:matrix"]')!.click();
  await waitForDom(doc, "coverage matrix renders", () => doc.querySelector('[data-testid="coverage-matrix"]'));

  // Detected agents appear; absent Cursor stays hidden until Show all agents is toggled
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

  // Clicking an item name opens the Inspector drawer
  doc.querySelector<HTMLButtonElement>('[data-matrix-row="claude-json:mcp:github-tools"] button')!.click();
  await waitForDom(doc, "MCP inspector opens from matrix", () => doc.querySelector(".inspector-drawer"));
  doc.querySelector<HTMLButtonElement>('button[aria-label="Close inspector"]')!.click();
  await waitForDom(doc, "inspector closes", () => !doc.querySelector(".inspector-drawer"));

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
  await waitForDom(doc, "inspector opens while snapshot is held", () => doc.querySelector(".inspector-drawer") && doc.querySelector('#app[aria-busy="true"]'));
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
  doc.querySelector<HTMLButtonElement>('button[aria-label="Close inspector"]')!.click();
  await waitForDom(doc, "inspector closes", () => !doc.querySelector(".inspector-drawer"));

  // Open agent inspector stays consistent after an outside edit triggers a watch refresh.
  const agentRowBtn = doc.querySelector<HTMLButtonElement>('[data-matrix-row-kind="agent"] button')!;
  agentRowBtn.click();
  await waitForDom(doc, "agent inspector opens", () => doc.querySelector(".inspector-drawer")?.textContent?.includes("Check diffs."));
  fs.writeFileSync(path.join(claude, "agents", "reviewer.md"), "---\nname: reviewer\ndescription: Review helper\n---\nUpdated outside.\n");
  watchListener!({ paths: [path.join(claude, "agents", "reviewer.md")], at: Date.now() });
  await waitForDom(doc, "open agent inspector picks up outside edit", () =>
    doc.querySelector(".inspector-drawer")?.textContent?.includes("Updated outside."),
  );
  doc.querySelector<HTMLButtonElement>('button[aria-label="Close inspector"]')!.click();
  await waitForDom(doc, "agent inspector closes", () => !doc.querySelector(".inspector-drawer"));

  dom.window.dispatchEvent(new dom.window.Event("beforeunload"));
  assert.equal(unsubscribed, true);
  dom.window.close();
});
