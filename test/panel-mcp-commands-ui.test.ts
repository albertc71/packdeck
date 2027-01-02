// Engine and panel tests for installed MCP sources, native command eligibility,
// profile membership and publication, clashes, and hand-edit protection.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { loadApprovals } from "../src/approvals.ts";
import { openEngine } from "../src/engine.ts";
import { agentName } from "../src/harness-registry.ts";
import { createPanelRequests } from "../src/panel-requests.ts";
import { homesFromEnv, pluginSlug } from "../src/paths.ts";
import { fileOnlyEnv } from "./agent-env.ts";
import { chooseFilter, chooseMenu, closePanel, itemPanel, openItem, openPart, openProfile, panelWindow, setup, showDetails, tick, waitForDom } from "./panel-setup.ts";

function writeFile(filePath: string, content: string) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, "utf8");
}

function seedFullEnv(dir: string) {
  const claude = path.join(dir, ".claude");
  const codex = path.join(dir, ".codex");
  const grok = path.join(dir, ".grok");
  const cursor = path.join(dir, ".cursor");
  const gemini = path.join(dir, ".gemini", "config");
  const opencode = path.join(dir, ".config", "opencode");
  const copilot = path.join(dir, ".copilot");
  const pi = path.join(dir, ".pi", "agent");
  const packdeck = path.join(dir, ".packdeck");
  const binDir = path.join(dir, "bin");
  fs.mkdirSync(binDir, { recursive: true });

  const agyLog = path.join(dir, "agy.log");
  const agyBin = path.join(binDir, "agy");
  writeFile(agyBin, `#!/bin/sh\necho "AGY $*" >> "${agyLog}"\nexit 1\n`);
  fs.chmodSync(agyBin, 0o755);

  const secretVal = "TOP_SECRET_UI_VALUE_778899";

  // 9 user MCP sources
  writeFile(path.join(dir, ".claude.json"), JSON.stringify({
    oauthAccount: { token: secretVal },
    mcpServers: { "claude-json-srv": { command: "echo", args: ["cj"], env: { TOKEN: secretVal } } },
  }, null, 2) + "\n");
  writeFile(path.join(claude, "settings.json"), JSON.stringify({
    model: "claude-opus-4-6",
    mcpServers: { "claude-settings-srv": { command: "echo", args: ["cs"] } },
  }, null, 2) + "\n");
  writeFile(path.join(codex, "config.toml"), `[mcp_servers.codex-srv]\ncommand = "echo"\nargs = ["cx"]\n`);
  writeFile(path.join(grok, "config.toml"), `[mcp_servers.grok-srv]\nurl = "https://grok.example/mcp"\nhttp_headers = { Authorization = "Bearer ${secretVal}" }\n`);
  writeFile(path.join(cursor, "mcp.json"), JSON.stringify({ mcpServers: { "cursor-srv": { command: "echo" } } }, null, 2) + "\n");
  writeFile(path.join(gemini, "mcp_config.json"), JSON.stringify({ mcpServers: { "gemini-srv": { serverUrl: "https://g.example/mcp" } } }, null, 2) + "\n");
  writeFile(path.join(opencode, "opencode.json"), JSON.stringify({ mcp: { "opencode-srv": { type: "local", command: ["echo"], enabled: true } } }, null, 2) + "\n");
  writeFile(path.join(copilot, "mcp-config.json"), JSON.stringify({ mcpServers: { "copilot-srv": { command: "echo" } } }, null, 2) + "\n");
  writeFile(path.join(pi, "mcp.json"), JSON.stringify({ mcpServers: { "pi-srv": { command: "echo" } } }, null, 2) + "\n");

  // This covers published command folders, a retired Codex prompt, and a colliding skill.
  writeFile(path.join(claude, "skills", "review", "SKILL.md"), "---\nname: review\ndescription: Review skill\n---\n# review\n");
  writeFile(path.join(claude, "commands", "review.md"), "---\ndescription: Review command\n---\nRun review.\n");
  writeFile(path.join(grok, "commands", "deploy.md"), "---\ndescription: Deploy command\n---\nRun deploy.\n");
  writeFile(path.join(cursor, "commands", "tidy.md"), "---\ndescription: Tidy command\n---\nTidy.\n");
  writeFile(path.join(codex, "prompts", "sum.md"), "---\ndescription: Codex summary prompt\n---\nSum.\n");
  writeFile(path.join(pi, "prompts", "note.md"), "---\ndescription: Pi prompt\n---\nNote.\n");
  writeFile(path.join(opencode, "commands", "explain.md"), "---\ndescription: Explain command\n---\nExplain.\n");

  // Library pack with approvable MCP server, refused MCP server, command, and skill
  const packRoot = path.join(packdeck, "library", "demo-pack");
  const filesRoot = path.join(packRoot, "files");
  writeFile(path.join(filesRoot, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "demo-pack" }));
  writeFile(path.join(filesRoot, "skills", "helper", "SKILL.md"), "---\nname: helper\ndescription: Helper\n---\n# helper\n");
  writeFile(path.join(filesRoot, "commands", "ship.md"), "---\ndescription: Ship checklist\n---\nShip it.\n");
  writeFile(path.join(filesRoot, "scripts", "echo.mjs"), "export const ok = true;\n");
  writeFile(path.join(filesRoot, ".mcp.json"), JSON.stringify({
    mcpServers: {
      "safe-echo": { command: "node", args: ["${CLAUDE_PLUGIN_ROOT}/scripts/echo.mjs"], env: { API_KEY: secretVal } },
      "refused-npx": { command: "npx", args: ["-y", "remote-srv"] },
    },
  }, null, 2) + "\n");
  writeFile(path.join(packRoot, "pack.json"), JSON.stringify({
    id: "demo-pack",
    source: filesRoot,
    author: "tester",
    commit: null,
    branch: null,
    defaultBranch: null,
    skills: [{ packId: "demo-pack", name: "helper", author: "tester", directory: path.join(filesRoot, "skills", "helper"), relativePath: "skills/helper" }],
    installedPluginNames: [],
  }, null, 2) + "\n");

  const homes = homesFromEnv({
    HOME: dir,
    PACKDECK_HOME: packdeck,
    PACKDECK_CLAUDE_HOME: claude,
    PACKDECK_CODEX_HOME: codex,
    PACKDECK_GEMINI_HOME: gemini,
    PACKDECK_GROK_HOME: grok,
    PACKDECK_GROK_SYSTEM_DIR: path.join(dir, "grok-system"),
    PACKDECK_PI_HOME: pi,
    PACKDECK_COPILOT_HOME: copilot,
    PACKDECK_OPENCODE_HOME: opencode,
    PACKDECK_CURSOR_HOME: cursor,
    PACKDECK_AGENTS_HOME: path.join(dir, ".agents"),
  }, dir);

  return { homes, packdeck, claude, agyLog, secretVal };
}

test("all 9 MCP sources, supported command folders, profile membership, hand-edit guard, and UI flows", async (t) => {
  const { dir, dom, mount } = panelWindow(t);
  const env = seedFullEnv(dir);
  const engine = openEngine({
    home: env.packdeck,
    homes: env.homes,
    allowRoots: [
      env.packdeck,
      env.claude,
      env.homes.codex,
      env.homes.gemini,
      env.homes.grok,
      env.homes.pi!,
      env.homes.copilot!,
      env.homes.opencode!,
      env.homes.cursor!,
      env.homes.agents!,
    ],
    registerWithCli: false,
    crewEnv: fileOnlyEnv(dir),
  });

  // Verify all 9 installed MCP sources + 2 library MCP servers
  const mcpList = engine.mcpServers();
  const expectedInstalledMcp = [
    "claude-json-srv",
    "claude-settings-srv",
    "codex-srv",
    "grok-srv",
    "cursor-srv",
    "gemini-srv",
    "opencode-srv",
    "copilot-srv",
    "pi-srv",
  ];
  for (const name of expectedInstalledMcp) {
    assert.ok(mcpList.some((m) => m.name === name && m.sourceKind === "installed"), `missing installed MCP server ${name}`);
  }
  assert.ok(mcpList.some((m) => m.name === "safe-echo" && m.sourceKind === "library" && m.approvalStatus === "needs-yes"));
  assert.ok(mcpList.some((m) => m.name === "refused-npx" && m.sourceKind === "library" && m.approvalStatus === "refused"));

  // The native eligibility rule keeps all supported fixtures and excludes the retired prompt.
  assert.deepEqual(engine.commands().map(({ id }) => id).sort(), [
    "claude:command:review.md",
    "cursor:command:tidy.md",
    "grok:command:deploy.md",
    "library:demo-pack:.:commands/ship.md",
    "opencode:command:explain.md",
    "pi:command:note.md",
  ]);

  // Profile membership: installed MCP refused, library MCP allowed, installed command allowed
  engine.createProfile("Work");
  assert.throws(
    () => engine.addToProfile("Work", "installed:claude", undefined, undefined, { kind: "mcp", memberName: "claude-json-srv" }),
    /only library pack MCP servers/i,
  );
  const safeEcho = mcpList.find((m) => m.name === "safe-echo")!;
  engine.addToProfile("Work", "demo-pack", undefined, undefined, { kind: "mcp", memberId: safeEcho.id, memberName: safeEcho.name });
  engine.addToProfile("Work", "installed:claude", undefined, undefined, { kind: "command", memberId: "claude:command:review.md", memberName: "review" });

  // Unapproved library MCP is omitted when profile switches on; selected command IS emitted.
  const onRes = engine.on("Work");
  assert.ok(onRes.effects.some((e) => e.includes("safe-echo") && e.includes("approve")));
  const workPluginDir = path.join(env.packdeck, "generated", "marketplace", "plugins", pluginSlug("Work"));
  assert.ok(fs.existsSync(path.join(workPluginDir, "commands", "review.md")), "selected command must be emitted");
  assert.equal(fs.existsSync(path.join(workPluginDir, "commands", "ship.md")), false, "unselected command must not be emitted");
  assert.equal(fs.existsSync(path.join(workPluginDir, ".mcp.json")), false, "unapproved MCP must not be emitted");

  // Hand-edit guard: after disabling claude-json-srv, adding a same-named entry by hand stops overwrite on Restore
  engine.toggleMcpServer("claude-json:mcp:claude-json-srv", false);
  const cjPath = path.join(dir, ".claude.json");
  const handEdited = JSON.parse(fs.readFileSync(cjPath, "utf8"));
  handEdited.mcpServers["claude-json-srv"] = { command: "hand-edited-cmd" };
  fs.writeFileSync(cjPath, JSON.stringify(handEdited, null, 2) + "\n", "utf8");
  const notices = engine.restore(false);
  assert.ok(notices.some((n) => n.includes("added by hand") || n.includes("could not restore MCP server claude-json-srv")));
  assert.equal(JSON.parse(fs.readFileSync(cjPath, "utf8")).mcpServers["claude-json-srv"].command, "hand-edited-cmd");

  // The built panel: a profile's page, MCP, a server's yes and no in its panel, Commands and Ctrl+K
  const handlers = createPanelRequests(engine);
  const called: string[] = [];
  mount(async (name, input) => {
    called.push(name);
    const fn = handlers[name as keyof typeof handlers];
    if (!fn) return {};
    return await fn(input as never);
  });

  const doc = dom.window.document;
  await waitForDom(doc, "profiles nav", () => Boolean(doc.querySelector('[data-focus-key="nav:profiles"]') && called.includes("packdeck.snapshot")));
  assert.equal(called.includes("packdeck.parts"), false, "startup should reuse snapshot partSummaries instead of a second full audit");

  // The profile's own page lists the MCP server with the yes it waits for
  await openProfile(doc, "Work");
  const waiting = [...doc.querySelectorAll('ul[aria-label="In Work"] li')].find((row) => row.textContent?.includes("safe-echo"));
  assert.match(waiting?.textContent ?? "", /Needs your yes/);

  // Navigate to the MCP servers & open safe-echo's panel
  doc.querySelector<HTMLElement>('[data-focus-key="nav:skills"]')!.click();
  await waitForDom(doc, "MCP tab", () => Boolean(doc.querySelector('[data-focus-key="hub-tab:mcp"]')));
  // The ask "Use MCP": the type's button says MCP, and a sentence says MCP servers, never a lowercased mcp.
  assert.match(doc.querySelector('[data-focus-key="hub-tab:mcp"]')!.textContent ?? "", /^MCP/);
  doc.querySelector<HTMLElement>('[data-focus-key="hub-tab:mcp"]')!.click();
  await waitForDom(doc, "safe-echo row", () => Boolean(doc.querySelector(`[data-mcp-id="${safeEcho.id}"]`)));
  assert.equal(doc.querySelector("#skills-search")!.getAttribute("placeholder"), "Search MCP servers");
  await openItem(doc, doc.querySelector(`[data-mcp-id="${safeEcho.id}"]`));
  await waitForDom(doc, "MCP approval panel", () => Boolean(doc.querySelector('[data-testid="mcp-approval-panel"]')));
  await openPart(doc, "files");
  await openPart(doc, "says");
  await waitForDom(doc, "its settings", () => doc.querySelector('[data-testid="mcp-config"]')?.textContent);

  // Secret redacted in inspector DOM
  assert.equal(doc.body.textContent?.includes(env.secretVal), false, "secret value must never appear in UI");
  assert.equal(doc.querySelector('[data-testid="mcp-approval-hash"]')?.textContent?.trim(), safeEcho.approvalHash);

  // Approve -> calls packdeck.part.allow, writes approvals.json, and emits safe-echo into generated plugin
  doc.querySelector<HTMLButtonElement>('[data-focus-key="mcp-approve"]')!.click();
  await waitForDom(doc, "approve settles", () => called.includes("packdeck.part.allow") && doc.querySelector<HTMLButtonElement>('[data-focus-key="mcp-deny"]')?.disabled === false);
  assert.equal(loadApprovals(env.packdeck).some((a) => a.id === safeEcho.id && a.hash === safeEcho.approvalHash), true);
  const mcpOut = JSON.parse(fs.readFileSync(path.join(workPluginDir, ".mcp.json"), "utf8"));
  assert.ok(mcpOut.mcpServers["safe-echo"], "approved MCP must be emitted into generated plugin");
  assert.equal(Boolean(mcpOut.mcpServers["refused-npx"]), false, "refused MCP must never be emitted");

  // Deny -> calls packdeck.part.deny and removes approval from approvals.json
  doc.querySelector<HTMLButtonElement>('[data-focus-key="mcp-deny"]')!.click();
  await waitForDom(doc, "deny settles", () => called.includes("packdeck.part.deny") && doc.querySelector<HTMLButtonElement>('[data-focus-key="mcp-approve"]')?.disabled === false);
  assert.equal(loadApprovals(env.packdeck).length, 0);

  // Close the panel and check the command that shares a skill's name + quarantine one command for status search
  await closePanel(doc);
  doc.querySelector<HTMLElement>('[data-focus-key="hub-tab:commands"]')!.click();
  await waitForDom(doc, "command review row", () => Boolean(doc.querySelector('[data-command-id="claude:command:review.md"]')));
  assert.match(doc.querySelector('[data-command-id="claude:command:review.md"]')!.textContent ?? "", /Same name as a skill/);
  engine.toggleCommand("grok:command:deploy.md", false);
  await chooseMenu(doc, "View", "Refresh");

  // The section's former name and Enter still open the section, not a server that the former words also find
  doc.querySelector<HTMLElement>('[data-focus-key="open-palette"]')!.click();
  await waitForDom(doc, "palette search by the former name", () => Boolean(doc.querySelector('input[aria-label="Command palette search"]')));
  const formerInput = doc.querySelector<HTMLInputElement>('input[aria-label="Command palette search"]')!;
  Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value")!.set!.call(formerInput, "tool server");
  formerInput.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
  const options = () => [...doc.querySelectorAll('[role="option"] button')].map((b) => b.textContent ?? "");
  await waitForDom(doc, "the former name's results", () => options().some((text) => text.includes("Go to MCP servers")));
  assert.match(options()[0], /^Go to MCP servers/);
  formerInput.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  await waitForDom(doc, "the MCP section from Enter", () => doc.querySelector('[data-focus-key="hub-tab:mcp"]')?.getAttribute("aria-pressed") === "true");
  assert.equal(Boolean(itemPanel(doc)), false, "Enter opened no server's panel");

  // Ctrl+K finds a tool server by what its state was called before, shows the state in the Library's words, and opens it
  doc.querySelector<HTMLElement>('[data-focus-key="open-palette"]')!.click();
  await waitForDom(doc, "palette search", () => Boolean(doc.querySelector('input[aria-label="Command palette search"]')));
  const paletteInput = doc.querySelector<HTMLInputElement>('input[aria-label="Command palette search"]')!;
  const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value")!.set!;
  setter.call(paletteInput, "safe-echo needs approval");
  paletteInput.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
  const result = (name: string) => [...doc.querySelectorAll<HTMLButtonElement>('[role="option"] button')].find((b) => b.textContent?.includes(name))?.textContent ?? "";
  await waitForDom(doc, "safe-echo palette result", () => result("safe-echo"));
  assert.match(result("safe-echo"), /Needs your yes/);
  assert.doesNotMatch(result("safe-echo"), /needs approval/i);
  // Wording only: a search in the words the kind had before still finds the way in and the server.
  setter.call(paletteInput, "tool servers");
  paletteInput.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
  await waitForDom(doc, "the MCP view by its former name", () => result("Go to MCP servers"));
  setter.call(paletteInput, "tool server needs approval");
  paletteInput.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
  await waitForDom(doc, "safe-echo by its kind's former words", () => result("safe-echo"));
  assert.match(result("safe-echo"), /MCP · Needs your yes/);
  paletteInput.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  await waitForDom(doc, "MCP inspector from Ctrl+K Enter", () => Boolean(doc.querySelector('[data-testid="mcp-approval-panel"]')));

  // Close the panel and check Ctrl+K search by status ("quarantined") opens the command's panel via keyboard Enter
  await closePanel(doc);
  doc.querySelector<HTMLElement>('[data-focus-key="open-palette"]')!.click();
  await waitForDom(doc, "palette search for command", () => Boolean(doc.querySelector('input[aria-label="Command palette search"]')));
  const cmdPaletteInput = doc.querySelector<HTMLInputElement>('input[aria-label="Command palette search"]')!;
  setter.call(cmdPaletteInput, "deploy quarantined");
  cmdPaletteInput.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
  await waitForDom(doc, "deploy quarantined palette result", () => result("/deploy"));
  assert.match(result("/deploy"), /Moved aside/);
  assert.doesNotMatch(result("/deploy"), /quarantined/i);
  cmdPaletteInput.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  await waitForDom(doc, "the command's panel from Ctrl+K Enter", () => itemPanel(doc)?.querySelector("h2")?.textContent === "/deploy" && doc.querySelector('[data-testid="command-state"]'));

  // Verify agy was never executed
  assert.equal(fs.existsSync(env.agyLog), false);
});

test("batch toggle report surfaces per-item errors in the desktop UI notice", async (t) => {
  const { dir, dom, mount } = panelWindow(t);
  const env = seedFullEnv(dir);
  const engine = openEngine({
    home: env.packdeck,
    homes: env.homes,
    allowRoots: [env.packdeck, env.claude, env.homes.codex, env.homes.gemini, env.homes.grok, env.homes.pi!, env.homes.copilot!, env.homes.opencode!, env.homes.cursor!, env.homes.agents!],
    registerWithCli: false,
    crewEnv: fileOnlyEnv(dir),
  });
  const handlers = createPanelRequests(engine);
  mount(async (name, input) => {
    if (name === "packdeck.mcp.toggleMany") {
      return {
        results: [],
        effects: [],
        errors: [{ id: "opencode:mcp:opencode-srv", error: "duplicate keys; left read-only" }],
      };
    }
    const fn = handlers[name as keyof typeof handlers];
    if (!fn) return {};
    return await fn(input as never);
  });
  const doc = dom.window.document;
  await waitForDom(doc, "skills nav", () => Boolean(doc.querySelector('[data-focus-key="nav:skills"]')));
  doc.querySelector<HTMLElement>('[data-focus-key="nav:skills"]')!.click();
  await waitForDom(doc, "MCP tab", () => Boolean(doc.querySelector('[data-focus-key="hub-tab:mcp"]')));
  doc.querySelector<HTMLElement>('[data-focus-key="hub-tab:mcp"]')!.click();
  await waitForDom(doc, "claude-json-srv checkbox", () => Boolean(doc.querySelector('[aria-label="Select claude-json-srv"]')));
  doc.querySelector<HTMLElement>('[aria-label="Select claude-json-srv"]')!.click();
  const off = () => [...doc.querySelectorAll<HTMLButtonElement>(".batch-toolbar button")].find((b) => b.textContent?.trim() === "Turn off");
  await waitForDom(doc, "batch turn off button", off);
  off()!.click();
  await waitForDom(doc, "batch error notice", () => Boolean(doc.body.textContent?.includes("duplicate keys; left read-only")));
  assert.ok(doc.body.textContent?.includes("opencode:mcp:opencode-srv"));
});

// approved plan, View: "tag filter, select several". With one agent chosen, the bar for several items says it switches for
// that agent only, so what was picked for another agent, and is now hidden, stays as it was.
test("the batch bar with an agent chosen leaves a picked tool server and command of another agent as they were", async (t) => {
  const { dir, dom, mount } = panelWindow(t);
  const env = seedFullEnv(dir);
  const engine = openEngine({
    home: env.packdeck,
    homes: env.homes,
    allowRoots: [env.packdeck, env.claude, env.homes.codex, env.homes.gemini, env.homes.grok, env.homes.pi!, env.homes.copilot!, env.homes.opencode!, env.homes.cursor!, env.homes.agents!],
    registerWithCli: false,
    crewEnv: fileOnlyEnv(dir),
  });
  const handlers = createPanelRequests(engine);
  mount(async (name, input) => await (handlers[name as keyof typeof handlers] as ((input: never) => unknown) | undefined)?.(input as never) ?? {});
  const doc = dom.window.document;
  await waitForDom(doc, "the first screen", () => doc.querySelector('#app[aria-busy=false] [data-focus-key="nav:skills"]'));
  doc.querySelector<HTMLElement>('[data-focus-key="nav:skills"]')!.click();
  const bar = () => doc.querySelector(".batch-toolbar")?.textContent ?? "";
  for (const [type, agent, other, own, off] of [
    ["mcp", "cursor", "claude-json-srv", "cursor-srv", () => engine.mcpServers().filter((m) => m.sourceKind === "installed" && !m.enabled).map((m) => m.name)],
    ["commands", "grok", "/review", "/deploy", () => engine.commands().filter((c) => c.quarantined).map((c) => c.slashName)],
  ] as const) {
    doc.querySelector<HTMLElement>(`[data-focus-key="hub-tab:${type}"]`)!.click();
    await waitForDom(doc, `${other} in the list`, () => doc.querySelector(`[aria-label="Select ${other}"]`));
    assert.deepEqual(off(), []);
    doc.querySelector<HTMLElement>(`[aria-label="Select ${other}"]`)!.click();
    await chooseFilter(doc, "Filter by agent", agent);
    doc.querySelector<HTMLElement>(`[aria-label="Select ${own}"]`)!.click();
    await waitForDom(doc, "both picked, one hidden", () => /2 selected \(including 1 hidden\)/.test(bar()));
    assert.ok(bar().includes(`${agentName(agent)} only`), bar());
    [...doc.querySelectorAll<HTMLButtonElement>(".batch-toolbar button")].find((b) => b.textContent?.trim() === "Turn off")!.click();
    await waitForDom(doc, `${own} off`, () => off().length && doc.querySelector("#app[aria-busy=false]"));
    assert.deepEqual(off(), [own]);
  }
});

// Command delivery: a shared name does not imply shadowing, and reapplying profiles cannot remove either requested delivery.
test("command details distinguish a shared name from two profile copies without offering Deduplicate", async (t) => {
  const { dir, doc, service, nav, refresh } = await setup(t, undefined, (home) => ({ crewEnv: fileOnlyEnv(home) }));
  const pack = path.join(dir, "notes");
  const file = "commands/draft-notes.md";
  const standalone = path.join(dir, "claude", file);
  writeFile(standalone, "Write the minutes of the last meeting.\n");
  writeFile(path.join(pack, ".claude-plugin/plugin.json"), JSON.stringify({ name: "notes" }));
  writeFile(path.join(pack, file), "Summarize changes since the last release.\n");
  const { id } = service.add(pack);
  service.createProfile("Notes");
  service.addToProfile("Notes", id);
  await showDetails(doc);
  nav("skills");
  await waitForDom(doc, "the Library View menu", () => doc.querySelector("#library-view"));
  await refresh();
  const commands = () => doc.querySelector<HTMLButtonElement>('[data-focus-key="hub-tab:commands"]');
  await waitForDom(doc, "Commands in the Library", commands);
  commands()!.click();
  const command = service.commands().find((item) => item.packId === id)!;
  const row = () => doc.querySelector(`[data-command-id="${command.id}"]`);
  await waitForDom(doc, "the profile command", row);
  for (const layout of ["List", "Tiles"]) {
    await chooseMenu(doc, "View", layout);
    const details = row()!.querySelector('[data-testid="row-details"]')!.textContent!;
    assert.match(details, /Duplicate name/, layout);
    assert.doesNotMatch(details, /Hidden by another copy/, layout);
  }

  fs.unlinkSync(standalone);
  service.createProfile("Release");
  service.addToProfile("Release", id);
  service.on("Notes");
  service.on("Release");
  await refresh();
  await waitForDom(doc, "both profiles deliver the command", () => row()?.textContent?.includes("Loads twice"));
  const panel = await openItem(doc, row());
  assert.match(panel.querySelector('[data-testid="duplicate-status"]')!.textContent!, /Loads twice/);
  assert.equal(Boolean(panel.querySelector('[data-focus-key="panel-deduplicate"]')), false, "Deduplicate cannot remove a profile command");
});

test("a tool server that one agent loads from two places says Loads twice without offering Deduplicate", async (t) => {
  const { dir, doc, service, nav, refresh } = await setup(t, undefined, (home) => ({ crewEnv: fileOnlyEnv(home) }));
  const server = { command: "echo", args: ["notes"] };
  const pack = path.join(dir, "notes");
  writeFile(path.join(pack, ".claude-plugin/plugin.json"), JSON.stringify({ name: "notes" }));
  writeFile(path.join(pack, ".mcp.json"), JSON.stringify({ mcpServers: { "team-notes": server } }));
  writeFile(path.join(dir, "claude/settings.json"), JSON.stringify({ mcpServers: { "team-notes": server } }));
  const { id } = service.add(pack);
  service.createProfile("Notes");
  service.addToProfile("Notes", id);
  const waiting = service.mcpServers().find((item) => item.packId === id)!;
  service.allowPart(waiting.id, waiting.approvalHash!);
  service.on("Notes");
  nav("skills");
  await refresh();
  const servers = () => doc.querySelector<HTMLButtonElement>('[data-focus-key="hub-tab:mcp"]');
  await waitForDom(doc, "Tool servers in the Library", servers);
  servers()!.click();
  const copies = service.mcpServers().filter((item) => item.name === "team-notes");
  assert.deepEqual(copies.map((item) => item.sourceKind).sort(), ["installed", "library"]);
  for (const copy of copies) {
    const row = () => doc.querySelector(`[data-mcp-id="${copy.id}"]`);
    await waitForDom(doc, `the ${copy.sourceKind} copy`, () => row()?.textContent?.includes("Loads twice"));
    const panel = await openItem(doc, row());
    assert.match(panel.querySelector('[data-testid="duplicate-status"]')!.textContent!, /Loads twice/, copy.sourceKind);
    assert.equal(Boolean(panel.querySelector('[data-focus-key="panel-deduplicate"]')), false, `Deduplicate cannot remove a tool server: ${copy.sourceKind}`);
    await closePanel(doc);
  }
});

test("a command whose backup is unverified says so in the Library, and its panel shows route and publication warnings", async (t) => {
  const { dir, dom, mount } = panelWindow(t);
  const env = seedFullEnv(dir);
  const engine = openEngine({
    home: env.packdeck,
    homes: env.homes,
    allowRoots: [env.packdeck, env.claude, env.homes.codex, env.homes.gemini, env.homes.grok, env.homes.pi!, env.homes.copilot!, env.homes.opencode!, env.homes.cursor!, env.homes.agents!],
    registerWithCli: false,
    crewEnv: fileOnlyEnv(dir),
  });
  engine.createProfile("PubCheck");
  engine.addToProfile("PubCheck", "installed:claude", undefined, undefined, {
    kind: "command",
    memberId: "claude:command:review.md",
    memberName: "review",
  });
  const shipCmd = engine.commands().find((c) => c.sourceKind === "library" && c.name === "ship")!;
  engine.addToProfile("PubCheck", "demo-pack", undefined, undefined, {
    kind: "command",
    memberId: shipCmd.id,
    memberName: "ship",
  });
  engine.on("PubCheck");
  engine.toggleCommand("claude:command:review.md", false);
  const recPath = path.join(env.packdeck, "generated", "marketplace", "plugins", pluginSlug("PubCheck"), ".packdeck-commands.json");
  fs.unlinkSync(recPath);
  const commandsDir = path.join(env.claude, "commands");
  const realCommands = path.join(dir, "real-commands");
  fs.renameSync(commandsDir, realCommands);
  fs.symlinkSync(realCommands, commandsDir, "junction");

  const handlers = createPanelRequests(engine);
  mount(async (name, input) => {
    const fn = handlers[name as keyof typeof handlers];
    if (!fn) return {};
    return await fn(input as never);
  });

  const doc = dom.window.document;
  await waitForDom(doc, "skills nav", () => Boolean(doc.querySelector('[data-focus-key="nav:skills"]')));
  doc.querySelector<HTMLElement>('[data-focus-key="nav:skills"]')!.click();
  await waitForDom(doc, "Commands tab", () => Boolean(doc.querySelector('[data-focus-key="hub-tab:commands"]')));
  doc.querySelector<HTMLElement>('[data-focus-key="hub-tab:commands"]')!.click();
  const row = (id: string) => doc.querySelector(`[data-command-id="${id}"]`);
  await waitForDom(doc, "review command row", () => row("claude:command:review.md"));

  // The row says it is unverified, as a list and as tiles
  for (const layout of ["List", "Tiles"]) {
    await chooseMenu(doc, "View", layout);
    assert.match(row("claude:command:review.md")!.textContent ?? "", /Unverified/, layout);
    assert.doesNotMatch(row("claude:command:review.md")!.textContent ?? "", /\bPack\b/, layout);
  }

  // An installed command's panel shows route and publication warnings
  const installed = (await openItem(doc, row("claude:command:review.md"))).textContent ?? "";
  assert.match(installed, /Cannot verify restore route/i);
  assert.match(installed, /Publication status unverified/i);

  // Plugin parts: the inspector still names both native targets when it cannot verify the active copy.
  await closePanel(doc);
  const library = await openItem(doc, row(shipCmd.id));
  await openPart(doc, "agents");
  assert.equal(library.textContent!.match(/Publication status unverified/gi)?.length, 1);
  // The missing marketplace index does not invalidate Grok's separately published plugin.
  assert.match(library.querySelector('[data-testid="command-state"]')!.textContent!, /Verified for Grok Build terminal\./);
  const agents = library.querySelector('[data-part="agents"]')!;
  assert.match(agents.textContent ?? "", new RegExp(`Native targets: ${agentName("claude")}, ${agentName("grok")}`));
  assert.doesNotMatch(agents.textContent ?? "", /Codex|Antigravity/);
  assert.deepEqual([...agents.querySelectorAll<HTMLElement>("[data-agent-line]")].map((line) => line.dataset.agentLine), ["claude", "grok"]);
});

// Source: Check in agent keeps agent, scope, and config state separate from Connection not checked, shows /mcp steps
// only for Claude Code and Codex, omits secret values, and sends zero backend requests while inspecting or switching.
test("MCP Inspector Check in agent separates config state from Connection not checked with no side effects", async (t) => {
  const { dir, dom, mount } = panelWindow(t);
  const env = seedFullEnv(dir);
  const secretSentinel = env.secretVal;

  writeFile(path.join(dir, ".claude.json"), JSON.stringify({
    mcpServers: {
      "docs-http": { type: "http", url: "https://docs.example/mcp", headers: { Authorization: `Bearer ${secretSentinel}` } },
      "shared-srv": { type: "http", url: "https://shared.example/mcp" },
      "legacy-sse": { type: "sse", url: "https://events.example/sse" },
      "ext-off": { type: "http", url: "https://off.example/mcp", disabled: true },
    },
  }, null, 2) + "\n");
  writeFile(path.join(env.claude, "settings.json"), JSON.stringify({
    mcpServers: {
      "shared-srv": { type: "stdio", command: "node", args: ["settings.mjs"], env: { TOKEN: secretSentinel } },
    },
  }, null, 2) + "\n");
  writeFile(path.join(env.homes.codex, "config.toml"), [
    "[mcp_servers.shared-srv]",
    'url = "https://codex-shared.example/mcp"',
    "",
    "[mcp_servers.codex-stdio]",
    'command = "uv"',
    'args = ["run", "srv"]',
  ].join("\n") + "\n");

  const engine = openEngine({
    home: env.packdeck,
    homes: env.homes,
    allowRoots: [
      env.packdeck,
      env.claude,
      env.homes.codex,
      env.homes.gemini,
      env.homes.grok,
      env.homes.pi!,
      env.homes.copilot!,
      env.homes.opencode!,
      env.homes.cursor!,
      env.homes.agents!,
    ],
    registerWithCli: false,
    crewEnv: fileOnlyEnv(dir),
  });

  const handlers = createPanelRequests(engine);
  const called: string[] = [];
  mount(async (name, input) => {
    called.push(name);
    const fn = handlers[name as keyof typeof handlers];
    if (!fn) return {};
    return await fn(input as never);
  });

  const doc = dom.window.document;
  const openMcp = async (id: string) => {
    if (itemPanel(doc)) await closePanel(doc);
    await waitForDom(doc, `MCP row ${id}`, () => Boolean(doc.querySelector(`[data-mcp-id="${id}"]`)));
    await openItem(doc, doc.querySelector(`[data-mcp-id="${id}"]`));
    await openPart(doc, "connect");
    await waitForDom(doc, `Check in agent for ${id}`, () => Boolean(doc.querySelector('[data-testid="mcp-check-in-agent"]')));
  };

  // Home checks the installed servers after opening. Let that read finish before counting calls from the inspector.
  await waitForDom(doc, "Home's saved key warning", () => doc.querySelector('[data-need="secret"]'));
  doc.querySelector<HTMLElement>('[data-focus-key="nav:skills"]')!.click();
  await waitForDom(doc, "MCP tab", () => Boolean(doc.querySelector('[data-focus-key="hub-tab:mcp"]')));
  doc.querySelector<HTMLElement>('[data-focus-key="hub-tab:mcp"]')!.click();

  const callsBeforeInspect = called.length;

  // Installed HTTP server for Claude Code + help topics + no persistence after reopening.
  await openMcp("claude-json:mcp:docs-http");
  assert.match(doc.querySelector('[data-testid="mcp-config-scope"]')!.textContent ?? "", /User scope \(~\/\.claude\.json\)/);
  assert.match(doc.querySelector('[data-testid="mcp-config-state"]')!.textContent ?? "", /Enabled on disk/);
  assert.equal(doc.querySelector('[data-testid="mcp-connection-status"]')!.textContent?.trim(), "Connection not checked");
  assert.match(doc.querySelector('[data-testid="mcp-guidance-steps"]')!.textContent ?? "", /\/mcp/);
  assert.match(doc.querySelector('[data-testid="mcp-cli-list-note"]')!.textContent ?? "", /claude mcp list/);
  const httpTransport = doc.querySelector('[data-testid="mcp-transport-guidance"]')!.textContent ?? "";
  assert.match(httpTransport, /HTTP/);
  assert.equal(doc.body.textContent?.includes(secretSentinel), false);
  for (const topicId of ["absent", "auth-required", "other-failure", "connected"]) {
    const details = doc.querySelector<HTMLDetailsElement>(`[data-testid="mcp-help-topic:${topicId}"]`)!;
    details.open = true;
    await tick();
  }
  assert.equal(doc.querySelector('[data-testid="mcp-connection-status"]')!.textContent?.trim(), "Connection not checked");
  await openMcp("claude-json:mcp:docs-http");
  assert.equal(doc.querySelector('[data-testid="mcp-connection-status"]')!.textContent?.trim(), "Connection not checked");

  // Same-name sources across ~/.claude.json, settings.json, and ~/.codex/config.toml.
  await openMcp("claude-settings:mcp:shared-srv");
  assert.match(doc.querySelector('[data-testid="mcp-config-scope"]')!.textContent ?? "", /Scope not established \(settings\.json\)/);
  const settingsSameName = doc.querySelector('[data-testid="mcp-same-name-sources"]')!.textContent ?? "";
  assert.match(settingsSameName, /\.claude\.json/);
  assert.match(settingsSameName, /config\.toml/);
  const stdioTransport = doc.querySelector('[data-testid="mcp-transport-guidance"]')!.textContent ?? "";
  assert.match(stdioTransport, /stdio/);
  assert.notEqual(stdioTransport, httpTransport);

  await openMcp("codex:mcp:shared-srv");
  assert.match(doc.querySelector('[data-testid="mcp-config-scope"]')!.textContent ?? "", /User scope \(~\/\.codex\/config\.toml\)/);
  assert.match(doc.querySelector('[data-testid="mcp-cli-list-note"]')!.textContent ?? "", /codex mcp list/);
  assert.match(doc.querySelector('[data-testid="mcp-same-name-sources"]')!.textContent ?? "", /Scope not established \(settings\.json\)/);

  // Distinct SSE transport guidance.
  await openMcp("claude-json:mcp:legacy-sse");
  const sseTransport = doc.querySelector('[data-testid="mcp-transport-guidance"]')!.textContent ?? "";
  assert.match(sseTransport, /SSE/);
  assert.notEqual(sseTransport, httpTransport);
  assert.notEqual(sseTransport, stdioTransport);

  // Externally off server is never presented as ready.
  await openMcp("claude-json:mcp:ext-off");
  assert.match(doc.querySelector('[data-testid="mcp-config-state"]')!.textContent ?? "", /Off on disk/);
  assert.equal(doc.querySelector('[data-testid="mcp-connection-status"]')!.textContent?.trim(), "Connection not checked");

  // Unsupported client gets explicit limit with no /mcp instructions.
  await openMcp("grok:mcp:grok-srv");
  assert.ok(doc.querySelector('[data-testid="mcp-unsupported-limit"]'));
  assert.ok(!doc.querySelector('[data-testid="mcp-cli-list-note"]'));
  assert.doesNotMatch(doc.querySelector('[data-testid="mcp-check-in-agent"]')!.textContent ?? "", /\/mcp|claude mcp|codex mcp/i);

  // Source: the Library's Group by agent or pack. Grok Build has this server and no skills folder, so only the
  // server's own id can name the group and where the server came from.
  await chooseMenu(doc, "View", "Group by agent or pack");
  assert.equal(doc.querySelector('[data-pack-heading="installed:grok"]')?.textContent, agentName("grok"));
  await openPart(doc, "files");
  const cameFrom = itemPanel(doc)!.querySelector('[data-part="files"]')!.textContent ?? "";
  assert.ok(cameFrom.includes(agentName("grok")), cameFrom);
  assert.doesNotMatch(cameFrom, /installed:/);
  // A pack's switch turns its skills alone on or off. demo-pack and Claude Code both hold a skill, and neither heading
  // offers that switch over their tool servers.
  assert.ok(doc.querySelector('[data-focus-key="pack-menu:demo-pack"]'));
  assert.equal(doc.querySelectorAll('[data-focus-key^="pack-switch:"]').length, 0);

  // Library pack server supports switching selected agent guidance across Claude, Codex, and Grok.
  const safeEcho = engine.mcpServers().find((m) => m.name === "safe-echo")!;
  await openMcp(safeEcho.id);
  assert.match(doc.querySelector('[data-testid="mcp-config-scope"]')!.textContent ?? "", /Library pack/);
  assert.match(doc.querySelector('[data-testid="mcp-config-state"]')!.textContent ?? "", /Needs your yes/);
  doc.querySelector<HTMLButtonElement>('[data-focus-key="mcp-guidance-agent:codex"]')!.click();
  await waitForDom(doc, "codex guidance on library server", () =>
    /codex mcp list/.test(doc.querySelector('[data-testid="mcp-cli-list-note"]')?.textContent ?? ""),
  );
  doc.querySelector<HTMLButtonElement>('[data-focus-key="mcp-guidance-agent:grok"]')!.click();
  await waitForDom(doc, "grok unsupported limit on library server", () => Boolean(doc.querySelector('[data-testid="mcp-unsupported-limit"]')));

  assert.deepEqual(called.slice(callsBeforeInspect), [], "inspecting and switching guidance needs no backend call");
  assert.equal(fs.existsSync(env.agyLog), false);
  assert.equal(loadApprovals(env.packdeck).length, 0);
});

// VISION.md: a file Packdeck cannot read is left alone "and says so". A type the person has none of has no button, so
// the MCP button has to stay while it holds the only notice about the record of the servers Packdeck switched off.
test("the MCP button stays with no servers while its record cannot be read, and its notice names the failure", async (t) => {
  let record = "";
  const { doc, nav, button, refresh } = await setup(t, undefined, (dir) => {
    record = path.join(dir, "packdeck", "disabled-mcp.json");
    return { homes: { userHome: dir, packdeck: path.join(dir, "packdeck"), claude: path.join(dir, "claude"), codex: path.join(dir, "codex"), gemini: path.join(dir, "gemini"), grok: path.join(dir, "grok"), skillRoots: [] } };
  });
  nav("skills");
  const mcpTab = () => doc.querySelector<HTMLButtonElement>('[data-focus-key="hub-tab:mcp"]');
  assert.equal(mcpTab() === null, true, "with a readable record and no servers there is no tab");
  writeFile(record, "{corrupt");
  await refresh();
  await waitForDom(doc, "the MCP tab", mcpTab);
  assert.equal(doc.querySelector('[data-focus-key="hub-tab:commands"]') === null, true);
  mcpTab()!.click();
  await waitForDom(doc, "the notice", () => /cannot read its record of the MCP servers it switched off: .*corrupt/i.test(doc.querySelector('.skills-hub [role="alert"]')?.textContent ?? ""));
  assert.equal(fs.readFileSync(record, "utf8"), "{corrupt", "the unreadable record is left alone");
});
