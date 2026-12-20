import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { openEngine } from "../src/engine.ts";
import { createPanelRequests } from "../src/panel-requests.ts";
import { defaultHomes, entityAllowRoots, pluginSlug } from "../src/paths.ts";
import { loadEntityQuarantine, loadProfiles, saveProfiles } from "../src/store.ts";
import type { Homes } from "../src/types.ts";
import { installStandIns } from "./agent-env.ts";
import { canLinkFiles } from "./link-swap.ts";

installStandIns("sh");

function makeTempEnv(): { root: string; homes: Homes; env: NodeJS.ProcessEnv; cleanup: () => void } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-agents-"));
  const base = defaultHomes(root);
  const homes: Homes = { ...base, grokSystem: path.join(root, "etc-grok") };
  for (const dir of [
    homes.packdeck,
    homes.claude,
    homes.codex,
    homes.gemini,
    homes.grok,
    homes.pi!,
    homes.copilot!,
    homes.kimi!,
    homes.kimiCode!,
    homes.opencode!,
    homes.cursor!,
    homes.agents!,
  ]) {
    fs.mkdirSync(dir, { recursive: true });
  }

  // Clear inherited PACKDECK_* / harness home overrides so spawned CLI runs stay within this fixture.
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^(?:PACKDECK_(?:HOME|REGISTER_CLI|.*_(?:HOME|SKILLS|DIR))|CLAUDE_CONFIG_DIR|CODEX_HOME|GROK_HOME|PI_CODING_AGENT_DIR|HOME|USERPROFILE)$/i.test(key)) {
      delete env[key];
    }
  }
  Object.assign(env, {
    HOME: root,
    USERPROFILE: root,
    PACKDECK_HOME: homes.packdeck,
    PACKDECK_ACCOUNTS_HOME: path.join(root, "accounts"),
    PACKDECK_CLAUDE_HOME: homes.claude,
    PACKDECK_CODEX_HOME: homes.codex,
    PACKDECK_GEMINI_HOME: homes.gemini,
    PACKDECK_GROK_HOME: homes.grok,
    PACKDECK_GROK_SYSTEM_DIR: homes.grokSystem!,
    PACKDECK_PI_HOME: homes.pi!,
    PACKDECK_COPILOT_HOME: homes.copilot!,
    PACKDECK_KIMI_HOME: homes.kimi!,
    PACKDECK_KIMI_CODE_HOME: homes.kimiCode!,
    PACKDECK_OPENCODE_HOME: homes.opencode!,
    PACKDECK_CURSOR_HOME: homes.cursor!,
    PACKDECK_AGENTS_HOME: homes.agents!,
    PACKDECK_REGISTER_CLI: "0",
  });
  for (const skillRoot of homes.skillRoots) {
    env[`PACKDECK_${skillRoot.id.toUpperCase().replace(/-/g, "_")}_SKILLS`] = skillRoot.path;
  }
  return {
    root,
    homes,
    env,
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
  };
}

function openTestEngine(homes: Homes) {
  return openEngine({
    home: homes.packdeck,
    homes,
    allowRoots: [...new Set([...entityAllowRoots(homes), ...homes.skillRoots.map((r) => r.path)])],
    registerWithCli: false,
  });
}

function createPackWithHookAndAgent(root: string, name: string, agentName: string, hookCmd: string): string {
  const dir = path.join(root, "sources", name);
  fs.mkdirSync(path.join(dir, ".claude-plugin"), { recursive: true });
  fs.mkdirSync(path.join(dir, "agents"), { recursive: true });
  fs.mkdirSync(path.join(dir, "hooks"), { recursive: true });
  fs.mkdirSync(path.join(dir, "skills", `${name}-skill`), { recursive: true });
  fs.writeFileSync(
    path.join(dir, ".claude-plugin", "plugin.json"),
    JSON.stringify({ name, description: "Pack with hook and agent", version: "1.0.0", author: { name: "Tester" } }, null, 2),
  );
  fs.writeFileSync(
    path.join(dir, "skills", `${name}-skill`, "SKILL.md"),
    `---\nname: ${name}-skill\ndescription: Skill for ${name}\n---\nBody\n`,
  );
  fs.writeFileSync(
    path.join(dir, "agents", `${agentName}.md`),
    `---\nname: ${agentName}\ndescription: Reviews changes\nmodel: sonnet\ntools: Read, Grep\n---\nYou are ${agentName}.\n`,
  );
  const script = path.join(dir, "hooks", "check.sh");
  fs.writeFileSync(script, `#!/bin/sh\n${hookCmd}\n`);
  fs.chmodSync(script, 0o755);
  fs.writeFileSync(
    path.join(dir, "hooks", "hooks.json"),
    JSON.stringify({
      hooks: {
        PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "${CLAUDE_PLUGIN_ROOT}/hooks/check.sh" }] }],
      },
    }, null, 2),
  );
  return dir;
}

test("scans agents and personas across all harnesses, parses frontmatter/TOML, and annotates duplicate/shadowed states", () => {
  const { root, homes, cleanup } = makeTempEnv();
  try {
    // 1. Claude agent (also discovered by Grok, shadowed by ~/.grok/agents/reviewer.md)
    fs.mkdirSync(path.join(homes.claude, "agents"), { recursive: true });
    fs.writeFileSync(
      path.join(homes.claude, "agents", "reviewer.md"),
      "---\nname: reviewer\ndescription: Claude reviewer\nmodel: claude-sonnet\ntools: Read, Grep\n---\nClaude body\n",
    );

    // 2. Grok agent (shadows Claude's reviewer in Grok) + Grok TOML persona
    fs.mkdirSync(path.join(homes.grok, "agents"), { recursive: true });
    fs.writeFileSync(
      path.join(homes.grok, "agents", "reviewer.md"),
      "---\nname: reviewer\ndescription: Grok reviewer\nmodel: grok-4\ntools:\n  - Read\n  - Bash\n---\nGrok body\n",
    );
    fs.mkdirSync(path.join(homes.grok, "personas"), { recursive: true });
    fs.writeFileSync(
      path.join(homes.grok, "personas", "architect.toml"),
      'name = "architect"\ndescription = "System architect"\nmodel = "grok-4"\ninstructions = "Design cleanly."\n',
    );

    // 3. Codex file agent + inline [agents.inline-helper] in config.toml
    fs.mkdirSync(path.join(homes.codex, "agents"), { recursive: true });
    fs.writeFileSync(path.join(homes.codex, "agents", "coder.md"), "---\nname: coder\ndescription: Codex coder\n---\nCode!\n");
    fs.writeFileSync(path.join(homes.codex, "config.toml"), '[agents.inline-helper]\nmodel = "o3"\n');

    // 4. Antigravity directory agent (~/.gemini/config/agents/planner/agent.md) + flat agent
    fs.mkdirSync(path.join(homes.gemini, "agents", "planner"), { recursive: true });
    fs.writeFileSync(
      path.join(homes.gemini, "agents", "planner", "agent.md"),
      "---\nname: planner\ndescription: Antigravity planner\n---\nPlan first.\n",
    );

    // 5. Pi, Copilot (.agent.md), Kimi, Kimi Code, OpenCode (agents/ + agent/), Cursor, Shared ~/.agents/agents/
    fs.mkdirSync(path.join(homes.pi!, "agents"), { recursive: true });
    fs.writeFileSync(path.join(homes.pi!, "agents", "pi-helper.md"), "---\nname: pi-helper\n---\nPi\n");

    fs.mkdirSync(path.join(homes.copilot!, "agents"), { recursive: true });
    fs.writeFileSync(path.join(homes.copilot!, "agents", "triage.agent.md"), "---\nname: triage\ndescription: Copilot triage\n---\nTriage\n");

    fs.mkdirSync(path.join(homes.kimi!, "agents"), { recursive: true });
    fs.writeFileSync(path.join(homes.kimi!, "agents", "kimi-bot.md"), "---\nname: kimi-bot\n---\nKimi\n");
    fs.mkdirSync(path.join(homes.kimiCode!, "agents"), { recursive: true });
    fs.writeFileSync(path.join(homes.kimiCode!, "agents", "kimi-code-bot.md"), "---\nname: kimi-code-bot\n---\nKimiCode\n");

    fs.mkdirSync(path.join(homes.opencode!, "agents"), { recursive: true });
    fs.writeFileSync(path.join(homes.opencode!, "agents", "oc-new.md"), "---\nname: oc-new\n---\nOpenCode\n");
    fs.mkdirSync(path.join(homes.opencode!, "agent"), { recursive: true });
    fs.writeFileSync(path.join(homes.opencode!, "agent", "oc-legacy.md"), "---\nname: oc-legacy\n---\nLegacy\n");

    fs.mkdirSync(path.join(homes.cursor!, "agents"), { recursive: true });
    fs.writeFileSync(path.join(homes.cursor!, "agents", "cursor-bot.md"), "---\nname: cursor-bot\n---\nCursor\n");

    fs.mkdirSync(path.join(homes.agents!, "agents"), { recursive: true });
    fs.writeFileSync(path.join(homes.agents!, "agents", "shared-bot.md"), "---\nname: shared-bot\n---\nShared\n");

    const engine = openTestEngine(homes);
    const packDir = createPackWithHookAndAgent(root, "alpha-pack", "lib-reviewer", "echo alpha");
    engine.add(packDir, []);

    const agents = engine.agents();
    const roots = new Set(agents.map((a) => a.rootId));
    for (const expected of [
      "claude",
      "grok",
      "codex",
      "gemini",
      "pi",
      "copilot",
      "kimi",
      "kimi-code",
      "opencode",
      "cursor",
      "agents",
    ]) {
      assert.ok(roots.has(expected), `expected agent from rootId=${expected}`);
    }

    const claudeReviewer = agents.find((a) => a.rootId === "claude" && a.name === "reviewer")!;
    assert.deepEqual(claudeReviewer.tools, ["Read", "Grep"]);
    assert.equal(claudeReviewer.model, "claude-sonnet");
    assert.equal(claudeReviewer.duplicateStatus.status, "shadowed");
    assert.deepEqual(claudeReviewer.duplicateStatus.harnesses, ["grok"]);

    const grokReviewer = agents.find((a) => a.rootId === "grok" && a.name === "reviewer")!;
    assert.deepEqual(grokReviewer.tools, ["Read", "Bash"]);
    assert.equal(grokReviewer.duplicateStatus.status, "unique");

    const persona = agents.find((a) => a.agentKind === "persona" && a.name === "architect")!;
    assert.equal(persona.model, "grok-4");
    assert.equal(persona.description, "System architect");

    const inlineCodex = agents.find((a) => a.id === "codex:inline-agent:inline-helper")!;
    assert.equal(inlineCodex.states[0].canToggle, false);

    const agyPlanner = agents.find((a) => a.rootId === "gemini" && a.name === "planner")!;
    assert.equal(agyPlanner.quarantineTarget, path.join(homes.gemini, "agents", "planner"));

    const libAgent = agents.find((a) => a.sourceKind === "library" && a.name === "lib-reviewer")!;
    assert.equal(libAgent.id, `library:${libAgent.packId}:agent:lib-reviewer.md`);
  } finally {
    cleanup();
  }
});

test("Grok native [subagents.toggle] toggles agents cleanly, handles quoted keys, refuses dotted conflicts, and restores", () => {
  const { homes, cleanup } = makeTempEnv();
  try {
    fs.mkdirSync(path.join(homes.grok, "agents"), { recursive: true });
    fs.mkdirSync(path.join(homes.claude, "agents"), { recursive: true });
    fs.writeFileSync(path.join(homes.grok, "agents", "my.reviewer.md"), "---\nname: my.reviewer\n---\nReview\n");
    const claudeHelperPath = path.join(homes.claude, "agents", "helper.md");
    fs.writeFileSync(claudeHelperPath, "---\nname: helper\n---\nHelp\n");
    const grokConfig = path.join(homes.grok, "config.toml");
    const initialConfig = 'model = "grok-4"\n';
    fs.writeFileSync(grokConfig, initialConfig);

    const engine = openTestEngine(homes);
    const grokAgent = engine.agents({ harness: "grok" }).find((a) => a.name === "my.reviewer")!;
    const claudeAgent = engine.agents({ harness: "claude" }).find((a) => a.name === "helper")!;

    // Disable dotted-name Grok agent natively
    const off1 = engine.toggleAgent(grokAgent.id, false);
    assert.equal(off1.changed, true);
    assert.equal(off1.agent.states[0].status, "off-packdeck");
    const cfg1 = fs.readFileSync(grokConfig, "utf8");
    assert.match(cfg1, /\[subagents\.toggle\]/);
    assert.match(cfg1, /"my\.reviewer" = false/);

    // Disable ~/.claude/agents/helper.md specifically for Grok without touching Claude's file
    const off2 = engine.toggleAgent(claudeAgent.id, false, "grok");
    assert.equal(off2.changed, true);
    assert.equal(fs.existsSync(claudeHelperPath), true);
    assert.equal(off2.agent.states.find((s) => s.harness === "claude")?.status, "on");
    assert.equal(off2.agent.states.find((s) => s.harness === "grok")?.status, "off-packdeck");

    // Re-enable my.reviewer removes its key cleanly
    engine.toggleAgent(grokAgent.id, true);
    assert.ok(!fs.readFileSync(grokConfig, "utf8").includes('"my.reviewer"'));

    // Full restore puts config.toml back to exact original bytes
    engine.restore(true);
    assert.equal(fs.readFileSync(grokConfig, "utf8"), initialConfig);

    // Dotted conflict in [subagents.toggle] refuses cleanly without corrupting config.toml
    const dottedConfig = '[subagents]\ntoggle.my-agent = true\n';
    fs.writeFileSync(grokConfig, dottedConfig);
    assert.throws(() => engine.toggleAgent(grokAgent.id, false), /cannot safely edit/i);
    assert.equal(fs.readFileSync(grokConfig, "utf8"), dottedConfig);
  } finally {
    cleanup();
  }
});

test("lossless quarantine handles Antigravity agent directories, Grok personas, symlinks, collision/tamper refusal, and restore", (t) => {
  const { root, homes, cleanup } = makeTempEnv();
  try {
    const links = canLinkFiles(t, root);
    // Antigravity directory-based agent with sibling asset
    const plannerDir = path.join(homes.gemini, "agents", "planner");
    fs.mkdirSync(plannerDir, { recursive: true });
    const plannerMd = "---\nname: planner\ndescription: Plans tasks\n---\nStep 1.\n";
    const plannerNotes = "extra helper instructions\n";
    fs.writeFileSync(path.join(plannerDir, "agent.md"), plannerMd);
    fs.writeFileSync(path.join(plannerDir, "notes.txt"), plannerNotes);

    // Grok persona TOML
    fs.mkdirSync(path.join(homes.grok, "personas"), { recursive: true });
    const personaFile = path.join(homes.grok, "personas", "skeptic.toml");
    const personaText = 'name = "skeptic"\ndescription = "Challenges assumptions"\n';
    fs.writeFileSync(personaFile, personaText);

    // Symlinked Claude agent
    const externalAgent = path.join(root, "external-agent.md");
    fs.writeFileSync(externalAgent, "---\nname: linked-bot\n---\nExternal\n");
    fs.mkdirSync(path.join(homes.claude, "agents"), { recursive: true });
    const linkedPath = path.join(homes.claude, "agents", "linked-bot.md");
    if (links) fs.symlinkSync(externalAgent, linkedPath);

    const engine = openTestEngine(homes);
    const planner = engine.agents().find((a) => a.name === "planner")!;
    const skeptic = engine.agents().find((a) => a.name === "skeptic")!;

    // Quarantine all three
    engine.toggleAgent(planner.id, false);
    engine.toggleAgent(skeptic.id, false);
    if (links) engine.toggleAgent(engine.agents().find((a) => a.name === "linked-bot")!.id, false);

    assert.equal(fs.existsSync(plannerDir), false);
    assert.equal(fs.existsSync(personaFile), false);
    assert.equal(fs.lstatSync(linkedPath, { throwIfNoEntry: false }), undefined);
    // Symlink target itself MUST remain untouched
    assert.equal(fs.existsSync(externalAgent), true);

    // Still listed and readable while quarantined
    const qRead = engine.readAgent(planner.id);
    assert.equal(qRead.content, plannerMd);
    assert.equal(qRead.body, "Step 1.\n");

    // Refuses restore if target path was recreated
    fs.writeFileSync(personaFile, "collision\n");
    assert.throws(() => engine.toggleAgent(skeptic.id, true), /already exists/i);
    fs.rmSync(personaFile);

    // Refuses restore if quarantined file was tampered
    const qEntry = loadEntityQuarantine(homes.packdeck).find((e) => e.id === skeptic.id)!;
    const savedBytes = fs.readFileSync(qEntry.quarantinePath);
    fs.writeFileSync(qEntry.quarantinePath, "tampered!\n");
    assert.throws(() => engine.toggleAgent(skeptic.id, true), /SHA-256 digest/i);
    fs.writeFileSync(qEntry.quarantinePath, savedBytes);

    // Full restore puts all three back losslessly (directory with notes.txt, persona, symlink)
    engine.restore(true);
    assert.equal(fs.readFileSync(path.join(plannerDir, "agent.md"), "utf8"), plannerMd);
    assert.equal(fs.readFileSync(path.join(plannerDir, "notes.txt"), "utf8"), plannerNotes);
    assert.equal(fs.readFileSync(personaFile, "utf8"), personaText);
    if (links) {
      assert.equal(fs.lstatSync(linkedPath).isSymbolicLink(), true);
      assert.equal(fs.readlinkSync(linkedPath), externalAgent);
    }
    assert.equal(loadEntityQuarantine(homes.packdeck).length, 0);
  } finally {
    cleanup();
  }
});

test("profiles support kind hook and agent members, report hook/agent clashes, enforce approvals, and wire CLI/IPC", () => {
  const { root, homes, env, cleanup } = makeTempEnv();
  try {
    const pack1Dir = createPackWithHookAndAgent(root, "pack-one", "shared-reviewer", "echo shared-check");
    const pack2Dir = createPackWithHookAndAgent(root, "pack-two", "shared-reviewer", "echo shared-check");

    // Installed Claude agent with unapproved frontmatter hook (must be stripped when packaged in profile)
    fs.mkdirSync(path.join(homes.claude, "agents"), { recursive: true });
    fs.writeFileSync(
      path.join(homes.claude, "agents", "custom-agent.md"),
      "---\nname: custom-agent\ndescription: Custom\nhooks:\n  PreToolUse:\n    - matcher: Bash\n      hooks:\n        - type: command\n          command: echo sneaky\n---\nSafe body.\n",
    );

    const engine = openTestEngine(homes);
    const p1 = engine.add(pack1Dir, []);
    const p2 = engine.add(pack2Dir, []);
    const panel = createPanelRequests(engine);

    const hooks = panel["packdeck.hooks.list"]({ sourceKind: "library" });
    const hook1 = hooks.find((h) => h.packId === p1.id)!;
    const hook2 = hooks.find((h) => h.packId === p2.id)!;
    const libAgent1 = panel["packdeck.agents.list"]({ sourceKind: "library" }).find((a) => a.packId === p1.id)!;
    const libAgent2 = panel["packdeck.agents.list"]({ sourceKind: "library" }).find((a) => a.packId === p2.id)!;
    const installedAgent = panel["packdeck.agents.list"]({ sourceKind: "installed" }).find((a) => a.name === "custom-agent")!;

    panel["packdeck.profile.create"]({ name: "Dev A" });
    panel["packdeck.profile.create"]({ name: "Dev B" });

    // Add individual hook + library agent + installed agent to Dev A
    panel["packdeck.profile.add"]({ name: "Dev A", pack: p1.id, kind: "hook", memberId: hook1.id });
    panel["packdeck.profile.add"]({ name: "Dev A", pack: p1.id, kind: "agent", memberId: libAgent1.id });
    panel["packdeck.profile.add"]({ name: "Dev A", pack: installedAgent.packId, kind: "agent", memberId: installedAgent.id });

    // Add matching hook + library agent to Dev B
    panel["packdeck.profile.add"]({ name: "Dev B", pack: p2.id, kind: "hook", memberId: hook2.id });
    panel["packdeck.profile.add"]({ name: "Dev B", pack: p2.id, kind: "agent", memberId: libAgent2.id });

    // Turn both profiles ON while hooks are unapproved -> unapproved hook NOT emitted, notice shown
    const onA = engine.on("Dev A");
    assert.ok(onA.effects.some((e) => /approve its current hash/i.test(e)));
    const pluginADir = path.join(homes.packdeck, "generated", "marketplace", "plugins", pluginSlug("Dev A"));
    assert.equal(fs.existsSync(path.join(pluginADir, "hooks", "hooks.json")), false);
    assert.equal(fs.existsSync(path.join(pluginADir, "agents", "shared-reviewer.md")), true);
    // Installed custom-agent packaged safely with frontmatter hook stripped
    const packagedCustom = fs.readFileSync(path.join(pluginADir, "agents", "custom-agent.md"), "utf8");
    assert.match(packagedCustom, /Safe body/);
    assert.ok(!packagedCustom.includes("echo sneaky"));

    // Turn Dev B ON -> clashes report BOTH hook and agent clashes with kind!
    const onB = engine.on("Dev B");
    assert.ok(onB.clashes.some((c) => c.kind === "agent" && c.name === "shared-reviewer" && c.profiles.includes("Dev A") && c.profiles.includes("Dev B")));
    assert.ok(onB.clashes.some((c) => c.kind === "hook" && c.profiles.includes("Dev A") && c.profiles.includes("Dev B")));

    // Approve hook1 with exact hash -> now Dev A plugin emits hooks/hooks.json!
    panel["packdeck.part.allow"]({ id: hook1.id, hash: hook1.approvalHash! });
    assert.equal(fs.existsSync(path.join(pluginADir, "hooks", "hooks.json")), true);

    // CLI agents list/read/off/on + profile add/remove --agent
    const cliList = spawnSync(process.execPath, ["--experimental-strip-types", "src/cli.ts", "agents", "list", "--json"], {
      env,
      encoding: "utf8",
    });
    assert.equal(cliList.status, 0, cliList.stderr);
    const listed = JSON.parse(cliList.stdout) as Array<{ id: string; name: string }>;
    assert.ok(listed.some((a) => a.id === installedAgent.id));

    const cliRead = spawnSync(process.execPath, ["--experimental-strip-types", "src/cli.ts", "agents", "read", installedAgent.id, "--json"], {
      env,
      encoding: "utf8",
    });
    assert.equal(cliRead.status, 0, cliRead.stderr);
    assert.match(JSON.parse(cliRead.stdout).body, /Safe body/);

    const cliRemove = spawnSync(
      process.execPath,
      ["--experimental-strip-types", "src/cli.ts", "profile", "remove", "Dev A", "--agent", installedAgent.id, "--json"],
      { env, encoding: "utf8" },
    );
    assert.equal(cliRemove.status, 0, cliRemove.stderr);
    const updatedProfile = JSON.parse(cliRemove.stdout) as { members: Array<{ memberId?: string }> };
    assert.ok(!updatedProfile.members.some((m) => m.memberId === installedAgent.id));
  } finally {
    cleanup();
  }
});

test("hook/agent-only profiles never misclassify as whole-pack members across parts, native takeover, and plugins", () => {
  const { root, homes, cleanup } = makeTempEnv();
  try {
    const packDir = createPackWithHookAndAgent(root, "combo-pack", "combo-agent", "echo combo-hook");
    // Add a command and an MCP server to verify single-agent/single-hook profile does NOT expose whole-pack parts
    fs.mkdirSync(path.join(packDir, "commands"), { recursive: true });
    fs.writeFileSync(path.join(packDir, "commands", "deploy.md"), "---\ndescription: deploy\n---\nRun deploy.\n");
    fs.writeFileSync(
      path.join(packDir, ".mcp.json"),
      JSON.stringify({ mcpServers: { demo: { command: "node", args: ["server.js"] } } }),
    );
    fs.writeFileSync(path.join(packDir, "server.js"), "console.log('hi');\n");

    const engine = openTestEngine(homes);
    const pack = engine.add(packDir, []);
    const libAgent = engine.agents({ sourceKind: "library" }).find((a) => a.packId === pack.id)!;

    // Seed a native Claude installed plugin for the same pack name so native takeover would fire if misclassified as whole-pack
    const nativePluginDir = path.join(homes.claude, "plugins", "cache", "combo-pack", "1.0.0");
    fs.mkdirSync(path.join(nativePluginDir, ".claude-plugin"), { recursive: true });
    fs.writeFileSync(path.join(nativePluginDir, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "combo-pack", version: "1.0.0" }));
    fs.writeFileSync(
      path.join(homes.claude, "plugins", "installed_plugins.json"),
      JSON.stringify({ version: 2, plugins: { "combo-pack@local": [{ scope: "user", installPath: nativePluginDir, version: "1.0.0" }] } }),
    );

    engine.createProfile("AgentOnly");
    engine.addToProfile("AgentOnly", pack.id, undefined, undefined, { kind: "agent", memberId: libAgent.id });

    // engine.parts("AgentOnly") must list ONLY the selected agent, not the pack's command, hook, or MCP server
    const profileParts = engine.parts("AgentOnly");
    assert.equal(profileParts.length, 1);
    assert.equal(profileParts[0].kind, "agent");

    // Turning AgentOnly ON must NOT enable the native plugin takeover in Claude settings.json
    engine.on("AgentOnly");
    const claudeSettingsPath = path.join(homes.claude, "settings.json");
    const claudeSettings = fs.existsSync(claudeSettingsPath)
      ? JSON.parse(fs.readFileSync(claudeSettingsPath, "utf8")) as { enabledPlugins?: Record<string, boolean> }
      : {};
    assert.equal(claudeSettings.enabledPlugins?.["combo-pack@local"], undefined);
    const slug = pluginSlug("AgentOnly");
    assert.equal(claudeSettings.enabledPlugins?.[`${slug}@packdeck`], true);

    // plugins.check add-member for a whole pack must NOT be refused just because the profile already holds a single agent from that pack
    const checked = engine.plugins.check({
      operations: [{ op: "add-member", profile: "profile:AgentOnly", pack: `pack:${pack.id}` }],
    });
    assert.equal(checked.refusals.length, 0, JSON.stringify(checked.refusals));
  } finally {
    cleanup();
  }
});

test("installed agent profile packaging rejects non-markdown/inline/linked agents, stores root-relative paths, and blocks path tampering", (t) => {
  const { root, homes, env, cleanup } = makeTempEnv();
  try {
    const links = canLinkFiles(t, root);
    // 1. Valid installed markdown agent
    fs.mkdirSync(path.join(homes.claude, "agents"), { recursive: true });
    fs.writeFileSync(path.join(homes.claude, "agents", "safe-bot.md"), "---\nname: safe-bot\ndescription: Safe\n---\nHello\n");
    // 2. Codex inline agent (in config.toml) and Codex TOML agent
    fs.writeFileSync(path.join(homes.codex, "config.toml"), '[agents.inline_bot]\ndescription = "Inline"\n');
    fs.mkdirSync(path.join(homes.codex, "agents"), { recursive: true });
    fs.writeFileSync(path.join(homes.codex, "agents", "toml-bot.toml"), 'name = "toml-bot"\ndescription = "TOML"\n');
    // 3. Grok TOML persona
    fs.mkdirSync(path.join(homes.grok, "personas"), { recursive: true });
    fs.writeFileSync(path.join(homes.grok, "personas", "p1.toml"), 'name = "p1"\ndescription = "Persona"\n');
    // 4. Symlinked installed markdown agent
    const outsideSecret = path.join(root, "secret.md");
    fs.writeFileSync(outsideSecret, "TOP-SECRET-CONTENT\n");
    if (links) fs.symlinkSync(outsideSecret, path.join(homes.claude, "agents", "linked-bot.md"));

    const engine = openTestEngine(homes);
    engine.createProfile("SafeProf");

    // Non-markdown, inline, persona, and symlinked agents MUST be rejected
    assert.throws(() => engine.addToProfile("SafeProf", "", undefined, undefined, { kind: "agent", memberId: "codex:inline-agent:inline_bot" }), /plain markdown subagent/i);
    assert.throws(() => engine.addToProfile("SafeProf", "", undefined, undefined, { kind: "agent", memberId: "codex:agent:agents/toml-bot.toml" }), /plain markdown subagent/i);
    assert.throws(() => engine.addToProfile("SafeProf", "", undefined, undefined, { kind: "agent", memberId: "grok:persona:personas/p1.toml" }), /plain markdown subagent/i);
    if (links) assert.throws(() => engine.addToProfile("SafeProf", "", undefined, undefined, { kind: "agent", memberId: "claude:agent:agents/linked-bot.md" }), /outside allowed agent folders|linked/i);

    // CLI profile add --agent <name> WITHOUT --pack succeeds and stores root-relative path (not absolute)
    const cliAdd = spawnSync(
      process.execPath,
      ["--experimental-strip-types", "src/cli.ts", "profile", "add", "SafeProf", "--agent", "safe-bot", "--json"],
      { env, encoding: "utf8" },
    );
    assert.equal(cliAdd.status, 0, cliAdd.stderr);
    const saved = loadProfiles(homes.packdeck).find((p) => p.name === "SafeProf")!;
    assert.equal(saved.members.length, 1);
    assert.equal(saved.members[0].relativePath, "agents/safe-bot.md");
    assert.equal(path.isAbsolute(saved.members[0].relativePath!), false);

    // CLI profile remove --kind bogus fails validation
    const cliBadKind = spawnSync(
      process.execPath,
      ["--experimental-strip-types", "src/cli.ts", "profile", "remove", "SafeProf", "--kind", "bogus", "--pack", "x"],
      { env, encoding: "utf8" },
    );
    assert.notEqual(cliBadKind.status, 0);
    assert.match(cliBadKind.stderr, /--kind must be skill, hook, agent, mcp, or command/i);

    // Tampering profiles.json with an absolute or traversal path must be ignored with notice and never leak content
    const tampered = loadProfiles(homes.packdeck);
    tampered[0].members.push(
      { packId: "installed:claude", kind: "agent", memberId: "tamper-abs", memberName: "tamper-abs", relativePath: outsideSecret },
      { packId: "installed:claude", kind: "agent", memberId: "tamper-trav", memberName: "tamper-trav", relativePath: "agents/../../secret.md" },
      ...(links ? [{ packId: "installed:claude", kind: "agent" as const, memberId: "tamper-link", memberName: "tamper-link", relativePath: "agents/linked-bot.md" }] : []),
    );
    saveProfiles(homes.packdeck, tampered);
    const applied = engine.on("SafeProf");
    const pluginDir = path.join(homes.packdeck, "generated", "marketplace", "plugins", pluginSlug("SafeProf"));
    assert.equal(fs.existsSync(path.join(pluginDir, "agents", "safe-bot.md")), true);
    assert.equal(fs.existsSync(path.join(pluginDir, "agents", "tamper-abs.md")), false);
    assert.equal(fs.existsSync(path.join(pluginDir, "agents", "tamper-trav.md")), false);
    assert.equal(fs.existsSync(path.join(pluginDir, "agents", "tamper-link.md")), false);
    assert.ok(applied.effects.some((e) => /outside allowed agent folders|linked/i.test(e)));
  } finally {
    cleanup();
  }
});

test("quarantined multi-harness and symlinked agents preserve all harnesses and read inside allowRoots only", (t) => {
  const { root, homes, cleanup } = makeTempEnv();
  try {
    const links = canLinkFiles(t, root);
    fs.mkdirSync(path.join(homes.agents!, "agents"), { recursive: true });
    fs.writeFileSync(path.join(homes.agents!, "agents", "shared-reviewer.md"), "---\nname: shared-reviewer\n---\nShared\n");

    const inRootTarget = path.join(homes.claude, "real-agent.md");
    fs.writeFileSync(inRootTarget, "---\nname: in-root\n---\nIn-root body\n");
    const outRootTarget = path.join(root, "outside-agent.md");
    fs.writeFileSync(outRootTarget, "---\nname: out-root\n---\nSecret\n");
    fs.mkdirSync(path.join(homes.claude, "agents"), { recursive: true });
    if (links) {
      fs.symlinkSync(inRootTarget, path.join(homes.claude, "agents", "in-root.md"));
      fs.symlinkSync(outRootTarget, path.join(homes.claude, "agents", "out-root.md"));
    }

    const engine = openTestEngine(homes);
    const shared = engine.agents().find((a) => a.name === "shared-reviewer")!;
    engine.toggleAgent(shared.id, false);

    // Multi-harness quarantined agent remains visible under secondary harness filter (codex)
    const sharedUnderCodex = engine.agents({ harness: "codex" }).find((a) => a.id === shared.id);
    assert.equal(sharedUnderCodex?.quarantined, true);

    if (links) {
      const inRoot = engine.agents().find((a) => a.name === "in-root")!;
      const outRoot = engine.agents().find((a) => a.name === "out-root")!;
      engine.toggleAgent(inRoot.id, false);
      engine.toggleAgent(outRoot.id, false);

      // Quarantined symlink read succeeds when target is in allowRoots and refuses when outside
      assert.match(engine.readAgent(inRoot.id).body, /In-root body/);
      assert.throws(() => engine.readAgent(outRoot.id), /outside allowed folders/i);
    }
  } finally {
    cleanup();
  }
});
