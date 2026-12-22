// Engine and panel tests for installed MCP sources, native command eligibility,
// profile membership and publication, clashes, and hand-edit protection.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { loadApprovals } from "../src/approvals.ts";
import { openEngine } from "../src/engine.ts";
import { createPanelRequests } from "../src/panel-requests.ts";
import { homesFromEnv, pluginSlug } from "../src/paths.ts";
import { panelWindow, setup, tick, waitForDom } from "./panel-setup.ts";

function writeFile(filePath: string, content: string) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, "utf8");
}

function prependPath(dir: string): NodeJS.ProcessEnv {
  const key = Object.keys(process.env).find((name) => name.toUpperCase() === "PATH") ?? "PATH";
  const current = process.env[key];
  return { ...process.env, [key]: current ? `${dir}${path.delimiter}${current}` : dir };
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

  return { homes, packdeck, claude, binDir, agyLog, secretVal };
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
    crewEnv: prependPath(env.binDir),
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

  // Mount panel UI and exercise packdeck.parts, MCP tab, McpInspector Approve/Deny, Commands tab, Contents, and Ctrl+K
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

  // Check expandable Contents on Profile (scoped strictly to the Contents section)
  doc.querySelector<HTMLElement>('[data-focus-key="nav:profiles"]')!.click();
  await waitForDom(doc, "profile contents toggle", () => Boolean(doc.querySelector('[data-focus-key="profile-contents-toggle:Work"]')));
  const contentsSection = doc.querySelector<HTMLElement>('[data-testid="contents:profile-contents-toggle:Work"]')!;
  const profileContentsBtn = contentsSection.querySelector<HTMLButtonElement>('[data-focus-key="profile-contents-toggle:Work"]')!;
  assert.ok(profileContentsBtn.textContent?.includes("1 needs approval"));
  profileContentsBtn.click();
  await tick();
  assert.ok(contentsSection.textContent?.includes("safe-echo"));

  // Navigate to MCP tab & open safe-echo inspector
  doc.querySelector<HTMLElement>('[data-focus-key="nav:skills"]')!.click();
  await waitForDom(doc, "MCP tab", () => Boolean(doc.querySelector('[data-focus-key="hub-tab:mcp"]')));
  doc.querySelector<HTMLElement>('[data-focus-key="hub-tab:mcp"]')!.click();
  await waitForDom(doc, "safe-echo row", () => Boolean(doc.querySelector(`[data-mcp-id="${safeEcho.id}"]`)));
  doc.querySelector<HTMLElement>(`[data-mcp-id="${safeEcho.id}"]`)!.click();
  await waitForDom(doc, "MCP approval panel", () => Boolean(doc.querySelector('[data-testid="mcp-approval-panel"]')));

  // Secret redacted in inspector DOM
  assert.equal(doc.body.textContent?.includes(env.secretVal), false, "secret value must never appear in UI");
  assert.equal(doc.querySelector('[data-testid="mcp-approval-hash"]')?.textContent?.trim(), safeEcho.approvalHash);

  // Approve -> calls packdeck.part.allow, writes approvals.json, and emits safe-echo into generated plugin
  doc.querySelector<HTMLButtonElement>('[data-focus-key="mcp-approve"]')!.click();
  await waitForDom(doc, "approve settles", () => called.includes("packdeck.part.allow") && !doc.querySelector<HTMLButtonElement>('[data-focus-key="mcp-deny"]')?.disabled);
  assert.equal(loadApprovals(env.packdeck).some((a) => a.id === safeEcho.id && a.hash === safeEcho.approvalHash), true);
  const mcpOut = JSON.parse(fs.readFileSync(path.join(workPluginDir, ".mcp.json"), "utf8"));
  assert.ok(mcpOut.mcpServers["safe-echo"], "approved MCP must be emitted into generated plugin");
  assert.equal(Boolean(mcpOut.mcpServers["refused-npx"]), false, "refused MCP must never be emitted");

  // Deny -> calls packdeck.part.deny and removes approval from approvals.json
  doc.querySelector<HTMLButtonElement>('[data-focus-key="mcp-deny"]')!.click();
  await waitForDom(doc, "deny settles", () => called.includes("packdeck.part.deny") && !doc.querySelector<HTMLButtonElement>('[data-focus-key="mcp-approve"]')?.disabled);
  assert.equal(loadApprovals(env.packdeck).length, 0);

  // Close inspector and check Commands tab collision badge + quarantine one command for status search
  doc.querySelector<HTMLButtonElement>('button[aria-label="Close inspector"]')!.click();
  await tick();
  doc.querySelector<HTMLElement>('[data-focus-key="hub-tab:commands"]')!.click();
  await waitForDom(doc, "command review row", () => Boolean(doc.querySelector('[data-command-id="claude:command:review.md"]')));
  assert.ok(doc.body.textContent?.includes("Collides with skill"));
  engine.toggleCommand("grok:command:deploy.md", false);
  doc.querySelector<HTMLElement>('[data-focus-key="nav:profiles"]')!.click();
  await tick();
  // Trigger a refresh via clicking Scan/Refresh so snapshot picks up quarantined command
  doc.querySelector<HTMLButtonElement>('[data-focus-key="refresh"]')?.click();
  await tick();

  // Check Ctrl+K search by status ("needs approval") finds MCP server and opens its inspector via keyboard Enter
  doc.querySelector<HTMLElement>('[data-focus-key="open-palette"]')!.click();
  await waitForDom(doc, "palette search", () => Boolean(doc.querySelector('input[aria-label="Command palette search"]')));
  const paletteInput = doc.querySelector<HTMLInputElement>('input[aria-label="Command palette search"]')!;
  const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value")!.set!;
  setter.call(paletteInput, "safe-echo needs approval");
  paletteInput.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
  await waitForDom(doc, "safe-echo palette result", () =>
    [...doc.querySelectorAll<HTMLButtonElement>('[role="option"] button')].some((b) => b.textContent?.includes("safe-echo")),
  );
  paletteInput.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  await waitForDom(doc, "MCP inspector from Ctrl+K Enter", () => Boolean(doc.querySelector('[data-testid="mcp-approval-panel"]')));

  // Close inspector and check Ctrl+K search by status ("quarantined") opens Command inspector via keyboard Enter
  doc.querySelector<HTMLButtonElement>('button[aria-label="Close inspector"]')!.click();
  await tick();
  doc.querySelector<HTMLElement>('[data-focus-key="open-palette"]')!.click();
  await waitForDom(doc, "palette search for command", () => Boolean(doc.querySelector('input[aria-label="Command palette search"]')));
  const cmdPaletteInput = doc.querySelector<HTMLInputElement>('input[aria-label="Command palette search"]')!;
  setter.call(cmdPaletteInput, "deploy quarantined");
  cmdPaletteInput.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
  await waitForDom(doc, "deploy quarantined palette result", () =>
    [...doc.querySelectorAll<HTMLButtonElement>('[role="option"] button')].some((b) => b.textContent?.includes("/deploy")),
  );
  cmdPaletteInput.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  await waitForDom(doc, "Command inspector from Ctrl+K Enter", () => Boolean(doc.querySelector('[data-testid="command-overview"]')));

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
    crewEnv: prependPath(env.binDir),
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
  await waitForDom(doc, "claude-json-srv checkbox", () => Boolean(doc.querySelector('[aria-label="Select MCP server claude-json-srv"]')));
  doc.querySelector<HTMLElement>('[aria-label="Select MCP server claude-json-srv"]')!.click();
  await waitForDom(doc, "batch disable button", () => [...doc.querySelectorAll("button")].some((b) => b.textContent?.trim().startsWith("Disable (")));
  [...doc.querySelectorAll("button")].find((b) => b.textContent?.trim().startsWith("Disable ("))!.click();
  await waitForDom(doc, "batch error notice", () => Boolean(doc.body.textContent?.includes("duplicate keys; left read-only")));
  assert.ok(doc.body.textContent?.includes("opencode:mcp:opencode-srv"));
});

test("commands view labels unverified installed backups Unverified and inspector shows route and publication warnings", async (t) => {
  const { dir, dom, mount } = panelWindow(t);
  const env = seedFullEnv(dir);
  const engine = openEngine({
    home: env.packdeck,
    homes: env.homes,
    allowRoots: [env.packdeck, env.claude, env.homes.codex, env.homes.gemini, env.homes.grok, env.homes.pi!, env.homes.copilot!, env.homes.opencode!, env.homes.cursor!, env.homes.agents!],
    registerWithCli: false,
    crewEnv: prependPath(env.binDir),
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
  await waitForDom(doc, "review command row", () => Boolean(doc.querySelector('[data-command-row="claude:command:review.md"]')));

  // Verify grid view label
  const gridRowText = doc.querySelector('[data-command-row="claude:command:review.md"]')!.textContent ?? "";
  assert.match(gridRowText, /Unverified/);
  assert.doesNotMatch(gridRowText, /\bPack\b/);

  // Verify list view label too
  doc.querySelector<HTMLElement>('[data-focus-key="skills-layout:list"]')!.click();
  await waitForDom(doc, "table row in list view", () => Boolean(doc.querySelector('tr[data-command-row="claude:command:review.md"]')));
  const listRowText = doc.querySelector('tr[data-command-row="claude:command:review.md"]')!.textContent ?? "";
  assert.match(listRowText, /Unverified/);
  assert.doesNotMatch(listRowText, /\bPack\b/);

  // Verify installed command inspector shows route and publication warnings
  doc.querySelector<HTMLElement>('tr[data-command-row="claude:command:review.md"]')!.click();
  await waitForDom(doc, "command overview", () => Boolean(doc.querySelector('[data-testid="command-overview"]')));
  const overviewText = doc.querySelector('[data-testid="command-overview"]')!.textContent ?? "";
  assert.match(overviewText, /Cannot verify restore route/i);
  assert.match(overviewText, /Publication status unverified/i);

  // Unverified publication doesn't change the library command's native targets.
  doc.querySelector<HTMLButtonElement>('button[aria-label="Close inspector"]')!.click();
  await tick();
  doc.querySelector<HTMLElement>(`tr[data-command-row="${shipCmd.id}"]`)!.click();
  await waitForDom(doc, "library command overview", () => Boolean(doc.querySelector('[data-testid="command-overview"]')));
  const libOverview = doc.querySelector('[data-testid="command-overview"]')!;
  assert.match(libOverview.textContent ?? "", /Publication status unverified/i);
  const libAlerts = [...libOverview.querySelectorAll('[role="alert"]')].map((el) => el.textContent ?? "");
  assert.equal(libAlerts.filter((t) => /Publication status unverified/i.test(t)).length, 1);
  const agents = [...libOverview.querySelectorAll("section")].find((section) => section.firstElementChild?.textContent === "Agents");
  const targetLine = [...(agents?.children ?? [])].find((row) => row.textContent?.startsWith("Loaded by: "));
  assert.equal(targetLine?.textContent, "Loaded by: Claude Code");
  assert.doesNotMatch(agents?.textContent ?? "", /Codex|Antigravity/);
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
    crewEnv: { ...process.env, PATH: `${env.binDir}:${process.env.PATH ?? ""}` },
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
    const closeBtn = doc.querySelector<HTMLButtonElement>('button[aria-label="Close inspector"]');
    if (closeBtn) { closeBtn.click(); await tick(); }
    await waitForDom(doc, `MCP row ${id}`, () => Boolean(doc.querySelector(`[data-mcp-id="${id}"]`)));
    doc.querySelector<HTMLElement>(`[data-mcp-id="${id}"]`)!.click();
    await waitForDom(doc, `Check in agent for ${id}`, () => Boolean(doc.querySelector('[data-testid="mcp-check-in-agent"]')));
  };

  await waitForDom(doc, "skills nav", () => Boolean(doc.querySelector('[data-focus-key="nav:skills"]')));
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
  assert.equal(doc.querySelector('[data-testid="mcp-cli-list-note"]'), null);
  assert.doesNotMatch(doc.querySelector('[data-testid="mcp-check-in-agent"]')!.textContent ?? "", /\/mcp|claude mcp|codex mcp/i);

  // Library pack server supports switching selected agent guidance across Claude, Codex, and Grok.
  const safeEcho = engine.mcpServers().find((m) => m.name === "safe-echo")!;
  await openMcp(safeEcho.id);
  assert.match(doc.querySelector('[data-testid="mcp-config-scope"]')!.textContent ?? "", /Library pack/);
  assert.match(doc.querySelector('[data-testid="mcp-config-state"]')!.textContent ?? "", /Needs approval/);
  doc.querySelector<HTMLButtonElement>('[data-focus-key="mcp-guidance-agent:codex"]')!.click();
  await waitForDom(doc, "codex guidance on library server", () =>
    /codex mcp list/.test(doc.querySelector('[data-testid="mcp-cli-list-note"]')?.textContent ?? ""),
  );
  doc.querySelector<HTMLButtonElement>('[data-focus-key="mcp-guidance-agent:grok"]')!.click();
  await waitForDom(doc, "grok unsupported limit on library server", () => Boolean(doc.querySelector('[data-testid="mcp-unsupported-limit"]')));

  // Inspecting and switching guidance triggers zero backend calls and never launches agy.
  assert.equal(called.length, callsBeforeInspect);
  assert.equal(fs.existsSync(env.agyLog), false);
  assert.equal(loadApprovals(env.packdeck).length, 0);
});

// VISION.md: a file Packdeck cannot read is left alone "and says so". An empty MCP section has no tab, so the tab has to
// stay while it holds the only notice about the record of the servers Packdeck switched off.
test("the MCP tab stays with no servers while its record cannot be read, and its notice names the failure", async (t) => {
  let record = "";
  const { doc, nav, button } = await setup(t, undefined, (dir) => {
    record = path.join(dir, "packdeck", "disabled-mcp.json");
    return { homes: { userHome: dir, packdeck: path.join(dir, "packdeck"), claude: path.join(dir, "claude"), codex: path.join(dir, "codex"), gemini: path.join(dir, "gemini"), grok: path.join(dir, "grok"), skillRoots: [] } };
  });
  nav("skills");
  const mcpTab = () => doc.querySelector<HTMLButtonElement>('[data-focus-key="hub-tab:mcp"]');
  assert.equal(mcpTab() === null, true, "with a readable record and no servers there is no tab");
  writeFile(record, "{corrupt");
  button("Refresh").click();
  await waitForDom(doc, "the MCP tab", mcpTab);
  assert.equal(doc.querySelector('[data-focus-key="hub-tab:commands"]') === null, true);
  mcpTab()!.click();
  await waitForDom(doc, "the notice", () => /MCP ownership record unreadable: .*corrupt/i.test(doc.querySelector('.skills-hub [role="alert"]')?.textContent ?? ""));
  assert.equal(fs.readFileSync(record, "utf8"), "{corrupt", "the unreadable record is left alone");
});
