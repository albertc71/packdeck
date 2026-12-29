import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { saveApprovals } from "../src/approvals.ts";
import { openEngine } from "../src/engine.ts";
import { computeLoadout, estimateTokens, formatLoadoutText } from "../src/loadout.ts";
import { createPanelRequests } from "../src/panel-requests.ts";
import { defaultHomes, packFilesRoot } from "../src/paths.ts";
import { packParts } from "../src/plugin-parts.ts";
import { loadPacks } from "../src/store.ts";
import type { HarnessId, Homes } from "../src/types.ts";
import { stripAgentEnv } from "./agent-env.ts";
import { scratchFolder } from "./scratch-folder.ts";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

function writeFile(file: string, content: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, "utf8");
}

function writeSkill(dir: string, name: string, description: string, body = "Use this skill.\n"): void {
  writeFile(path.join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: ${description}\n---\n\n${body}`);
}

function treeDigest(baseDir: string): string {
  const hash = createHash("sha256");
  const walk = (dir: string) => {
    const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      const rel = path.relative(baseDir, full);
      const lstat = fs.lstatSync(full);
      hash.update(`${rel}|${lstat.isDirectory() ? "D" : lstat.isSymbolicLink() ? "L" : "F"}|${lstat.size}\n`);
      if (lstat.isDirectory()) walk(full);
      else if (lstat.isFile()) hash.update(fs.readFileSync(full));
    }
  };
  if (fs.existsSync(baseDir)) walk(baseDir);
  return hash.digest("hex");
}

function makeFixture(t: test.TestContext, unpublished: readonly string[] = []) {
  const tmp = scratchFolder(t, "packdeck-loadout-test-");

  const packdeck = path.join(tmp, "packdeck");
  const claude = path.join(tmp, "claude");
  const codex = path.join(tmp, "codex");
  const gemini = path.join(tmp, "gemini");
  const grok = path.join(tmp, "grok");
  const pi = path.join(tmp, "pi");
  const copilot = path.join(tmp, "copilot");
  const opencode = path.join(tmp, "opencode");
  const cursor = path.join(tmp, "cursor");
  const agents = path.join(tmp, "agents");
  const workspace = path.join(tmp, "workspace");

  for (const dir of [claude, codex, gemini, grok, pi, copilot, opencode, cursor, agents, workspace]) {
    fs.mkdirSync(dir, { recursive: true });
  }

  // Installed skills, hook with inline env + secret arg, subagent
  writeSkill(path.join(claude, "skills", "shared-skill"), "shared-skill", "User-level shared skill wins in Claude Code");
  writeSkill(path.join(claude, "skills", "disabled-skill"), "disabled-skill", "Should not count when disabled");
  writeSkill(path.join(claude, "skills", "diff-overlap"), "diff-overlap", "Installed version of diff-overlap");
  writeFile(path.join(claude, "settings.json"), JSON.stringify({
    skillOverrides: { "disabled-skill": "off" },
    hooks: {
      PreToolUse: [
        { matcher: "Bash", hooks: [{ type: "command", command: "API_KEY=SECRET_INLINE_ENV_VAL TOKEN=\"SECRET_QUOTED_ENV\" echo SECRET_HOOK_ARG_VALUE" }] },
      ],
    },
  }, null, 2));
  writeFile(path.join(claude, "agents", "reviewer.md"), "---\nname: reviewer\ndescription: Reviews code diffs carefully\nmodel: sonnet\n---\n\nReview changes.\n");

  // Shared user skill in ~/.agents/skills
  writeSkill(path.join(agents, "skills", "agent-shared"), "agent-shared", "Shared across agents");

  // Library pack Alpha (whole-pack member in profile Alpha): skill + command + hook + approved/pending/refused MCP
  const packAlpha = path.join(tmp, "pack-alpha");
  writeFile(path.join(packAlpha, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "pack-alpha", version: "1.0.0" }));
  writeSkill(path.join(packAlpha, "skills", "alpha-skill"), "alpha-skill", "Alpha pack skill description");
  writeSkill(path.join(packAlpha, "skills", "overlap-skill"), "overlap-skill", "Shared overlap skill from alpha");
  writeFile(path.join(packAlpha, "commands", "deploy-check.md"), "---\ndescription: Run read-only deploy checklist\n---\n\nCheck deployment readiness.\n");
  writeFile(path.join(packAlpha, "hooks", "hooks.json"), JSON.stringify({
    hooks: {
      PostToolUse: [
        { matcher: "Write", hooks: [{ type: "command", command: "node ${CLAUDE_PLUGIN_ROOT}/hooks/post.mjs" }] },
      ],
    },
  }, null, 2));
  writeFile(path.join(packAlpha, "hooks", "post.mjs"), "console.log('ok');\n");
  writeFile(path.join(packAlpha, ".mcp.json"), JSON.stringify({
    mcpServers: {
      "approved-mcp": {
        type: "http",
        url: "https://mcp.example.test/SUPER_SECRET_PATH_TOKEN/api?token=SUPER_SECRET_QUERY_TOKEN",
        headers: { Authorization: "Bearer SUPER_SECRET_HEADER" },
      },
      "pending-mcp": {
        type: "http",
        url: "https://pending.example.test/v1",
      },
      "refused-mcp": {
        command: "npx",
        args: ["-y", "@example/unpinned-server"],
      },
    },
  }, null, 2));

  // Library pack Beta (whole-pack member in profile Beta, different-content overlap with installed diff-overlap)
  const packBeta = path.join(tmp, "pack-beta");
  writeSkill(path.join(packBeta, "skills", "overlap-skill"), "overlap-skill", "Shared overlap skill from beta");
  writeSkill(path.join(packBeta, "skills", "beta-only"), "beta-only", "Only in beta profile");
  writeSkill(path.join(packBeta, "skills", "diff-overlap"), "diff-overlap", "Different profile content for diff-overlap");

  // Library pack Single (added as SINGLE-SKILL member only; its MCP/command must NOT load!)
  const packSingle = path.join(tmp, "pack-single");
  writeFile(path.join(packSingle, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "pack-single", version: "1.0.0" }));
  writeSkill(path.join(packSingle, "skills", "single-skill"), "single-skill", "Picked individually without pack parts");
  writeFile(path.join(packSingle, "commands", "hidden-cmd.md"), "---\ndescription: Must not load for single-skill member\n---\n\nHidden.\n");
  writeFile(path.join(packSingle, ".mcp.json"), JSON.stringify({
    mcpServers: {
      "single-pack-mcp": { type: "http", url: "https://hidden.example.test/api" },
    },
  }, null, 2));

  // Workspace with all 5 repo-local override folders + root .mcp.json (and ignored .claude/mcp.json)
  writeSkill(path.join(workspace, ".claude", "skills", "shared-skill"), "shared-skill", "Project Claude skill shadowed by personal ~/.claude/skills");
  writeFile(path.join(workspace, ".claude", "commands", "ws-cmd.md"), "---\ndescription: Workspace slash command\n---\n\nRun workspace helper.\n");
  writeFile(path.join(workspace, ".claude", "agents", "ws-agent.md"), "---\nname: ws-agent\ndescription: Workspace subagent override\n---\n\nHelp in repo.\n");
  writeFile(path.join(workspace, ".claude", "mcp.json"), JSON.stringify({
    mcpServers: {
      "ignored-claude-subdir-mcp": { command: "node", args: ["./ignored.js"] },
    },
  }, null, 2));
  writeFile(path.join(workspace, ".mcp.json"), JSON.stringify({
    mcpServers: {
      "ws-root-mcp": {
        command: "node",
        args: ["./server.js"],
        env: { API_KEY: "SUPER_SECRET_WS_ENV" },
      },
    },
  }, null, 2));
  writeSkill(path.join(workspace, ".agents", "skills", "repo-agents-skill"), "repo-agents-skill", "Repo-local .agents override");
  writeSkill(path.join(workspace, ".cursor", "skills", "repo-cursor-skill"), "repo-cursor-skill", "Repo-local .cursor override seen by Grok Build");
  writeSkill(path.join(workspace, ".github", "skills", "repo-copilot-skill"), "repo-copilot-skill", "Repo-local .github/skills override");
  writeSkill(path.join(workspace, ".opencode", "skills", "repo-opencode-skill"), "repo-opencode-skill", "Repo-local .opencode override");

  const homes: Homes = {
    userHome: tmp,
    packdeck,
    claude,
    codex,
    gemini,
    grok,
    pi,
    copilot,
    opencode,
    cursor,
    agents,
    skillRoots: [
      { id: "claude", path: path.join(claude, "skills"), harnesses: ["claude", "grok", "kimi"], configHarnesses: ["claude", "grok"] },
      { id: "agents", path: path.join(agents, "skills"), harnesses: ["codex", "antigravity", "grok", "pi", "copilot", "kimi", "opencode"], configHarnesses: ["codex", "grok", "pi"] },
      { id: "grok", path: path.join(grok, "skills"), harnesses: ["grok"], configHarnesses: ["grok"] },
      { id: "codex", path: path.join(codex, "skills"), harnesses: ["codex"], configHarnesses: ["codex"] },
      { id: "gemini", path: path.join(gemini, "skills"), harnesses: ["antigravity"], configHarnesses: ["antigravity"] },
      { id: "cursor", path: path.join(cursor, "skills"), harnesses: ["cursor", "grok"], configHarnesses: ["grok"] },
      { id: "pi", path: path.join(pi, "skills"), harnesses: ["pi"], configHarnesses: ["pi"] },
      { id: "copilot", path: path.join(copilot, "skills"), harnesses: ["copilot"], configHarnesses: [] },
      { id: "opencode", path: path.join(opencode, "skills"), harnesses: ["opencode"], configHarnesses: [] },
    ],
  };

  const engine = openEngine({ home: packdeck, homes, allowRoots: [tmp], registerWithCli: false });
  const addedAlpha = engine.add(packAlpha, []);
  const addedBeta = engine.add(packBeta, []);
  const addedSingle = engine.add(packSingle, []);

  // Approve approved-mcp, alpha's hook, AND single-pack-mcp so only profile membership rules gate them
  const packs = loadPacks(packdeck);
  const alphaPack = packs.find((p) => p.id === addedAlpha.id)!;
  const alphaParts = packParts(packFilesRoot(packdeck, alphaPack.id), alphaPack);
  const approvedServer = alphaParts.flatMap((g) => g.servers).find((s) => s.key === "approved-mcp")!;
  const alphaHook = alphaParts.flatMap((g) => g.hooks)[0]!;

  const singlePack = packs.find((p) => p.id === addedSingle.id)!;
  const singleParts = packParts(packFilesRoot(packdeck, singlePack.id), singlePack);
  const singleServer = singleParts.flatMap((g) => g.servers).find((s) => s.key === "single-pack-mcp")!;

  saveApprovals(packdeck, [
    {
      id: approvedServer.id, packId: alphaPack.id, kind: "server",
      config: approvedServer.config, key: approvedServer.key, hash: approvedServer.hash,
      command: approvedServer.command, at: new Date().toISOString(),
    },
    {
      id: alphaHook.id, packId: alphaPack.id, kind: "hook",
      config: alphaHook.config, key: alphaHook.key, hash: alphaHook.hash,
      command: alphaHook.command, at: new Date().toISOString(),
    },
    {
      id: singleServer.id, packId: singlePack.id, kind: "server",
      config: singleServer.config, key: singleServer.key, hash: singleServer.hash,
      command: singleServer.command, at: new Date().toISOString(),
    },
  ]);

  // Profiles: Alpha (whole packAlpha, on), Beta (whole packBeta, on), SingleOnly (single skill only, on),
  // HookOnly (explicit kind:"hook" member referencing alphaHook, off)
  engine.createProfile("Alpha");
  engine.addToProfile("Alpha", addedAlpha.id);
  engine.createProfile("Beta");
  engine.addToProfile("Beta", addedBeta.id);
  engine.createProfile("SingleOnly");
  engine.addToProfile("SingleOnly", addedSingle.id, "single-skill");
  engine.createProfile("HookOnly");
  engine.addToProfile("HookOnly", addedAlpha.id, undefined, undefined, { kind: "hook", memberId: alphaHook.id, memberName: alphaHook.label });

  for (const name of ["Alpha", "Beta", "SingleOnly"]) {
    if (!unpublished.includes(name)) engine.on(name);
  }
  if (unpublished.length) {
    const profilesPath = path.join(packdeck, "profiles.json");
    const profiles = JSON.parse(fs.readFileSync(profilesPath, "utf8")) as Array<{ name: string; on: boolean }>;
    for (const p of profiles) if (unpublished.includes(p.name)) p.on = true;
    fs.writeFileSync(profilesPath, JSON.stringify(profiles, null, 2) + "\n", "utf8");
  }

  return { tmp, packdeck, homes, workspace, engine, addedAlpha, alphaHook };
}

// Intent: commit 9ec4b74 — Loadout is a read-only view of what each agent loads. It follows the rules a profile switch applies,
// keeps prompt and config-only bytes apart, redacts secrets and previews one profile's switch.
test("loadout matches apply/dedupe rules, redacts secrets including URL paths, moves hooks on profile flip, and never writes", (t) => {
  const { tmp, packdeck, homes, workspace, engine } = makeFixture(t, ["Alpha"]);
  // Commands need a publication, not just an on flag in the saved profile.
  assert.ok(!engine.loadout().agents.some((a) => a.entries.some((e) => e.name === "deploy-check")));
  engine.on("Alpha");
  const before = treeDigest(tmp);

  const report = computeLoadout(homes, packdeck, {
    workspaceDir: workspace,
    pendingReloads: ["Claude Code"],
  });

  // Strictly read-only across workspace, user homes, and Packdeck home
  assert.equal(treeDigest(tmp), before, "computeLoadout must never modify any file");
  assert.equal(report.readOnly, true);

  assert.deepEqual(
    report.workspace?.detectedDirs,
    [".claude", ".agents", ".cursor", ".github/skills", ".opencode"],
  );

  const claude = report.agents.find((a) => a.harness === "claude")!;
  assert.equal(claude.folderFound, true);
  assert.equal(claude.reloadStatus, "pending");

  // Complete secret redaction including URL path, hook inline env vars, and hook arguments
  const rawJson = JSON.stringify(report);
  const formatted = formatLoadoutText(report);
  for (const secret of [
    "SUPER_SECRET_PATH_TOKEN",
    "SUPER_SECRET_QUERY_TOKEN",
    "SUPER_SECRET_HEADER",
    "SUPER_SECRET_WS_ENV",
    "SECRET_HOOK_ARG_VALUE",
    "SECRET_INLINE_ENV_VAL",
    "SECRET_QUOTED_ENV",
  ]) {
    assert.ok(!rawJson.includes(secret), `JSON report must redact ${secret}`);
    assert.ok(!formatted.includes(secret), `Formatted text must redact ${secret}`);
  }

  // Claude Code personal ~/.claude/skills outranks project .claude/skills
  const sharedEntries = claude.entries.filter((e) => e.kind === "skill" && e.name === "shared-skill");
  assert.equal(sharedEntries.length, 2);
  const sharedWinner = sharedEntries.find((e) => e.resolution === "active")!;
  const sharedShadowed = sharedEntries.find((e) => e.resolution === "shadowed")!;
  assert.equal(sharedWinner.scope, "installed");
  assert.equal(sharedShadowed.scope, "workspace");
  assert.equal(sharedShadowed.winnerId, sharedWinner.id);

  // Claude Code reads root .mcp.json and ignores .claude/mcp.json
  assert.ok(claude.entries.some((e) => e.kind === "mcp" && e.name === "ws-root-mcp" && e.resolution === "active"));
  assert.ok(!claude.entries.some((e) => e.kind === "mcp" && e.name === "ignored-claude-subdir-mcp"));

  // Single-skill member brings its skill ONLY — never pack MCP server or command
  assert.ok(claude.entries.some((e) => e.kind === "skill" && e.name === "single-skill" && e.resolution === "active"));
  assert.ok(!claude.entries.some((e) => e.kind === "mcp" && e.name === "single-pack-mcp"));
  assert.ok(!claude.entries.some((e) => e.kind === "command" && e.name === "hidden-cmd"));

  // Grok Build does not get plugin MCP servers (matches apply.ts target agents)
  const grok = report.agents.find((a) => a.harness === "grok")!;
  assert.ok(!grok.entries.some((e) => e.kind === "mcp" && e.name === "approved-mcp"));
  assert.ok(grok.workspaceDirsRead.includes(".cursor"));
  assert.ok(grok.entries.some((e) => e.kind === "skill" && e.name === "repo-cursor-skill" && e.resolution === "active"));

  // Different-content profile skill vs installed skill stays duplicate (both load)
  const diffEntries = claude.entries.filter((e) => e.kind === "skill" && e.name === "diff-overlap");
  assert.equal(diffEntries.length, 2);
  assert.ok(diffEntries.some((e) => e.scope === "installed" && e.resolution === "active"));
  assert.ok(diffEntries.some((e) => e.scope === "profile" && e.resolution === "duplicate" && e.activeOnSession));

  // Disabled skill excluded from active totals
  const disabled = claude.entries.find((e) => e.kind === "skill" && e.name === "disabled-skill")!;
  assert.equal(disabled.resolution, "disabled");
  assert.equal(disabled.activeOnSession, false);

  // Managed MCP servers: approved active, pending needs-approval, refused refused (all config-metadata)
  const approvedMcp = claude.entries.find((e) => e.kind === "mcp" && e.name === "approved-mcp")!;
  const pendingMcp = claude.entries.find((e) => e.kind === "mcp" && e.name === "pending-mcp")!;
  const refusedMcp = claude.entries.find((e) => e.kind === "mcp" && e.name === "refused-mcp")!;
  assert.equal(approvedMcp.resolution, "active");
  assert.equal(approvedMcp.costKind, "config-metadata");
  assert.equal(pendingMcp.resolution, "needs-approval");
  assert.equal(refusedMcp.resolution, "refused");

  // Prompt description totals exclude config-only MCP/hook entries
  const promptBytes = claude.entries.filter((e) => e.activeOnSession && e.costKind === "prompt-description").reduce((s, e) => s + e.descriptionBytes, 0);
  const configBytes = claude.entries.filter((e) => e.activeOnSession && e.costKind === "config-metadata").reduce((s, e) => s + e.descriptionBytes, 0);
  assert.equal(claude.totals.descriptionBytes, promptBytes);
  assert.equal(claude.totals.configOnlyBytes, configBytes);
  assert.ok(configBytes > 0);

  // Commands, subagents, active hooks, and Copilot / OpenCode workspace readers
  assert.ok(claude.entries.some((e) => e.kind === "command" && e.name === "deploy-check" && e.resolution === "active"));
  assert.ok(claude.entries.some((e) => e.kind === "command" && e.name === "ws-cmd" && e.resolution === "active"));
  assert.ok(claude.entries.some((e) => e.kind === "agent" && e.name === "reviewer" && e.resolution === "active"));
  assert.ok(claude.entries.some((e) => e.kind === "agent" && e.name === "ws-agent" && e.resolution === "active"));
  assert.ok(claude.entries.some((e) => e.kind === "hook" && e.event === "PreToolUse" && e.name.includes("echo") && e.resolution === "active"));
  assert.ok(claude.entries.some((e) => e.kind === "hook" && e.event === "PostToolUse" && e.resolution === "active"));

  const copilot = report.agents.find((a) => a.harness === "copilot")!;
  assert.ok(copilot.workspaceDirsRead.includes(".github/skills"));
  assert.ok(copilot.entries.some((e) => e.kind === "skill" && e.name === "repo-copilot-skill" && e.resolution === "active"));

  const opencode = report.agents.find((a) => a.harness === "opencode")!;
  assert.ok(opencode.workspaceDirsRead.includes(".opencode"));
  assert.ok(opencode.entries.some((e) => e.kind === "skill" && e.name === "repo-opencode-skill" && e.resolution === "active"));

  // Flipping HookOnly (explicit kind:"hook" member) ON moves the hook count delta
  const hookOnlyImpact = claude.profileImpacts.find((p) => p.name === "HookOnly")!;
  assert.equal(hookOnlyImpact.currentlyOn, false);
  assert.equal(hookOnlyImpact.deltaLoadedCount, 1);
  assert.equal(hookOnlyImpact.addedItems, 1);
  // Flipping Alpha (whole pack with approved hook) OFF removes all 5 parts: 2 skills + 1 command + 1 MCP server + 1 hook
  const alphaImpact = claude.profileImpacts.find((p) => p.name === "Alpha")!;
  assert.equal(alphaImpact.removedItems, 5, "Alpha off must remove alpha-skill, overlap-skill, deploy-check, approved-mcp, and PostToolUse hook");
  assert.equal(alphaImpact.deltaLoadedCount, -5);

  // IPC handler parity and read-only check
  const requests = createPanelRequests(engine);
  const ipcReport = requests["packdeck.loadout"]({ workspaceDir: workspace });
  assert.equal(ipcReport.summary.totalLoadedItems, report.summary.totalLoadedItems);
  assert.equal(ipcReport.summary.totalDescriptionBytes, report.summary.totalDescriptionBytes);
  assert.equal(ipcReport.summary.totalConfigOnlyBytes, report.summary.totalConfigOnlyBytes);
  assert.equal(treeDigest(tmp), before, "packdeck.loadout IPC must never modify any file");
});

// Intent: commit 9ec4b74 — packdeck loadout takes --workspace, --agent and --json, names a project setting it cannot read and
// changes no file.
test("loadout reports malformed workspace config warnings, handles missing path, and filters CLI --json with --agent", (t) => {
  const { tmp, packdeck, homes, workspace } = makeFixture(t);
  writeFile(path.join(workspace, ".cursor", "mcp.json"), "{ invalid json");
  const before = treeDigest(tmp);

  const badJsonReport = computeLoadout(homes, packdeck, { workspaceDir: workspace });
  assert.ok(badJsonReport.warnings.some((w) => w.scope === "workspace" && /Could not parse \.cursor\/mcp\.json/.test(w.message)));

  const missing = path.join(tmp, "does-not-exist");
  const missingReport = computeLoadout(homes, packdeck, { workspaceDir: missing });
  assert.equal(missingReport.workspace?.exists, false);
  assert.ok(missingReport.warnings.some((w) => w.scope === "workspace" && /does not exist/i.test(w.message)));

  const cliEnv: NodeJS.ProcessEnv = {
    ...stripAgentEnv(),
    HOME: tmp,
    USERPROFILE: tmp,
    PACKDECK_HOME: packdeck,
    PACKDECK_CLAUDE_HOME: homes.claude,
    PACKDECK_CODEX_HOME: homes.codex,
    PACKDECK_GEMINI_HOME: homes.gemini,
    PACKDECK_GROK_HOME: homes.grok,
    PACKDECK_PI_HOME: homes.pi,
    PACKDECK_COPILOT_HOME: homes.copilot,
    PACKDECK_OPENCODE_HOME: homes.opencode,
    PACKDECK_CURSOR_HOME: homes.cursor,
    PACKDECK_AGENTS_HOME: homes.agents,
    PACKDECK_CURSOR_SYSTEM_SKILLS: path.join(tmp, "cursor-system-empty"),
    PACKDECK_KIMI_HOME: path.join(tmp, "kimi-empty"),
    PACKDECK_KIMI_CODE_HOME: path.join(tmp, "kimi-code-empty"),
    PACKDECK_CONFIG_AGENTS_SKILLS: path.join(tmp, "config-agents-empty"),
    PACKDECK_REGISTER_CLI: "0",
  };
  const jsonOut = execFileSync(
    process.execPath,
    ["--experimental-strip-types", path.join(root, "src", "cli.ts"), "loadout", "--workspace", workspace, "--agent", "claude", "--json"],
    { env: cliEnv, encoding: "utf8" },
  );
  const cliReport = JSON.parse(jsonOut) as ReturnType<typeof computeLoadout>;
  assert.equal(cliReport.readOnly, true);
  assert.equal(cliReport.agents.length, 1);
  assert.equal(cliReport.agents[0].harness, "claude");
  assert.deepEqual(cliReport.workspace?.detectedDirs, badJsonReport.workspace?.detectedDirs);

  const textOut = execFileSync(
    process.execPath,
    ["--experimental-strip-types", path.join(root, "src", "cli.ts"), "loadout", "--workspace", workspace, "--agent", "claude"],
    { env: cliEnv, encoding: "utf8" },
  );
  assert.match(textOut, /Claude Code/);
  assert.match(textOut, /config-only/);
  assert.equal(treeDigest(tmp), before, "CLI loadout must never modify any file");
  assert.equal(estimateTokens(0), 0);
  assert.equal(estimateTokens(1), 1);
  assert.equal(estimateTokens(4), 1);
  assert.equal(estimateTokens(5), 2);
});

// Intent: commit 9ec4b74 — a part a profile holds twice is claimed once, as in the plugin a switch writes.
test("loadout deduplicates duplicate skill folders, servers, commands, and subagents within a single profile", (t) => {
  const { tmp, packdeck, homes, engine } = makeFixture(t);
  const packOne = path.join(tmp, "dup-one");
  writeFile(path.join(packOne, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "dup-one", version: "1.0.0" }));
  writeSkill(path.join(packOne, "skills", "dup-skill"), "dup-skill", "Skill listed twice in one profile");
  writeFile(path.join(packOne, "commands", "shared-cmd.md"), "---\ndescription: First command\n---\n\nOne.\n");
  writeFile(path.join(packOne, "agents", "shared-agent.md"), "---\nname: shared-agent\ndescription: First agent\n---\n\nOne.\n");
  writeFile(path.join(packOne, ".mcp.json"), JSON.stringify({
    mcpServers: { "shared-srv": { type: "http", url: "https://one.example.test/mcp" } },
  }, null, 2));

  const packTwo = path.join(tmp, "dup-two");
  writeFile(path.join(packTwo, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "dup-two", version: "1.0.0" }));
  writeFile(path.join(packTwo, "commands", "shared-cmd.md"), "---\ndescription: Second command\n---\n\nTwo.\n");
  writeFile(path.join(packTwo, "agents", "shared-agent.md"), "---\nname: shared-agent\ndescription: Second agent\n---\n\nTwo.\n");
  writeFile(path.join(packTwo, ".mcp.json"), JSON.stringify({
    mcpServers: { "shared-srv": { type: "http", url: "https://two.example.test/mcp" } },
  }, null, 2));

  const addedOne = engine.add(packOne, []);
  const addedTwo = engine.add(packTwo, []);
  const packs = loadPacks(packdeck);
  const srvOne = packParts(packFilesRoot(packdeck, addedOne.id), packs.find((p) => p.id === addedOne.id)!)
    .flatMap((g) => g.servers).find((s) => s.key === "shared-srv")!;
  const srvTwo = packParts(packFilesRoot(packdeck, addedTwo.id), packs.find((p) => p.id === addedTwo.id)!)
    .flatMap((g) => g.servers).find((s) => s.key === "shared-srv")!;
  saveApprovals(packdeck, [
    { id: srvOne.id, packId: addedOne.id, kind: "server", config: srvOne.config, key: srvOne.key, hash: srvOne.hash, command: srvOne.command, at: new Date().toISOString() },
    { id: srvTwo.id, packId: addedTwo.id, kind: "server", config: srvTwo.config, key: srvTwo.key, hash: srvTwo.hash, command: srvTwo.command, at: new Date().toISOString() },
  ]);

  engine.createProfile("DupCheck");
  const profilesPath = path.join(packdeck, "profiles.json");
  const profiles = JSON.parse(fs.readFileSync(profilesPath, "utf8")) as Array<{ name: string; on: boolean; members: unknown[] }>;
  const target = profiles.find((p) => p.name === "DupCheck")!;
  target.on = true;
  target.members = [{ packId: addedOne.id }, { packId: addedOne.id }, { packId: addedTwo.id }];
  for (const p of profiles) p.on = p.name === "DupCheck";
  fs.writeFileSync(profilesPath, JSON.stringify(profiles, null, 2) + "\n", "utf8");

  assert.ok(!engine.loadout().agents.some((a) => a.entries.some((e) => e.name === "shared-cmd")));
  engine.on("DupCheck");
  const report = computeLoadout(homes, packdeck);
  const claude = report.agents.find((a) => a.harness === "claude")!;
  const profileEntries = claude.entries.filter((e) => e.profileName === "DupCheck");
  assert.equal(profileEntries.filter((e) => e.kind === "skill" && e.name === "dup-skill").length, 1);
  assert.equal(profileEntries.filter((e) => e.kind === "mcp" && e.name === "shared-srv").length, 1);
  assert.equal(profileEntries.filter((e) => e.kind === "command" && e.name === "shared-cmd").length, 1);
  assert.equal(profileEntries.filter((e) => e.kind === "agent" && e.name === "shared-agent").length, 1);
});

// Intent: a library skill switched off leaves every agent the switch names, also through a profile, as the person asked, and
// Loadout lists what an agent gets. README.md gives each agent's way: Claude Code goes by skill name and Codex by each copy,
// and the profile's copy steps in for one of the person's own that is off, except where an agent's own list goes by name.
test("loadout lists a profile's skills for each agent as the switches leave them", (t) => {
  const root = scratchFolder(t, "packdeck-loadout-switch-");
  const homes = defaultHomes(root);
  for (const home of [homes.claude, homes.codex, homes.gemini, homes.grok]) fs.mkdirSync(home, { recursive: true });
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false });
  writeSkill(path.join(homes.claude, "skills", "code-review"), "code-review", "Reviews a pull request for regressions");
  engine.scan();
  for (const id of ["alpha", "beta"]) writeSkill(path.join(root, id, "skills", "plan-first"), "plan-first", `Writes a short plan for ${id}`);
  writeFile(path.join(root, "alpha", ".claude-plugin", "plugin.json"), JSON.stringify({ name: "alpha", version: "1.0.0" }));
  writeFile(path.join(root, "alpha", "commands", "plan-first.md"), "---\ndescription: Start a plan\n---\n\nAsk for the goal first.\n");
  const [alpha, beta] = ["alpha", "beta"].map((id) => engine.add(path.join(root, id)).id);
  engine.createProfile("Daily");
  engine.addToProfile("Daily", alpha);
  engine.addToProfile("Daily", "installed:claude", "code-review");
  engine.on("Daily");
  engine.createProfile("Weekly");
  engine.addToProfile("Weekly", beta);
  engine.on("Weekly");
  const listed = (harness: HarnessId, kind: string) => computeLoadout(homes, homes.packdeck).agents.find((agent) => agent.harness === harness)!.entries
    .filter((entry) => entry.scope === "profile" && entry.kind === kind);
  const skill = (harness: HarnessId, name: string, profile: string) => {
    const { resolution, statusDetail } = listed(harness, "skill").find((entry) => entry.name === name && entry.profileName === profile)!;
    return resolution === "disabled" ? statusDetail : "listed";
  };
  assert.deepEqual(listed("codex", "command"), [], "the skill has the command's name");

  engine.skillSwitch("plan-first", false, alpha);
  assert.equal(skill("claude", "plan-first", "Weekly"), "Switched off in Packdeck");
  assert.equal(skill("codex", "plan-first", "Weekly"), "listed");
  assert.equal(skill("codex", "plan-first", "Daily"), "Switched off in Packdeck");
  assert.deepEqual(listed("codex", "command").map((entry) => entry.name), ["plan-first"], "the command takes the name the skill left");

  for (const harness of ["claude", "grok"] as const) engine.skillSwitch("code-review", false, "installed:claude", { harness });
  assert.equal(skill("claude", "code-review", "Daily"), "listed");
  assert.equal(skill("grok", "code-review", "Daily"), "Switched off in the agent's own settings");
});

// Intent: PACK-1063 — Loadout overstated Codex, which lists a skill by name and location and adds its description only when
// the person's Codex settings turn that on. A command of a profile reaches Codex as a skill too, and every skill of a profile
// is listed at Codex's own copy of the profile's plugin, with the plugin's name before its own. README.md gives the cap of
// 1,024 characters.
test("loadout counts what Codex lists for a skill from its own folder, a project and a profile, and a switch changes the total as previewed", (t) => {
  const root = scratchFolder(t, "packdeck-loadout-codex-");
  const homes = defaultHomes(root);
  for (const home of [homes.claude, homes.codex, homes.gemini, homes.grok]) fs.mkdirSync(home, { recursive: true });
  const workspace = path.join(root, "project");
  const kit = path.join(root, "release-kit");
  const long = "Résumé export ".repeat(80).trimEnd();
  const described: Record<string, string> = {
    review: "Reviews a pull request for regressions",
    "export-check": Array.from(long).slice(0, 1024).join(""),
    changelog: "Drafts release notes from merged pull requests",
    notes: "Keeps the notes of a release",
    "ops-verify": "Checks the published manifest",
  };
  writeSkill(path.join(homes.codex, "skills", "review"), "review", described.review);
  writeSkill(path.join(workspace, ".agents", "skills", "export-check"), "export-check", long);
  writeFile(path.join(kit, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "release-kit", version: "1.0.0" }));
  writeSkill(path.join(kit, "skills", "changelog"), "changelog", described.changelog);
  // Claude Code has this one already, so the plugin holds a copy for each other agent.
  for (const folder of [kit, homes.claude]) writeSkill(path.join(folder, "skills", "notes"), "notes", described.notes);
  writeFile(path.join(kit, "commands", "ops", "verify.md"), `---\ndescription: ${described["ops-verify"]}\nmodel: sonnet\n---\n\nCompare the files.\n`);

  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false });
  engine.createProfile("Release");
  engine.addToProfile("Release", engine.add(kit, []).id);
  engine.on("Release");
  const manifest = path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-release", ".codex-plugin", "plugin.json");
  const { version } = JSON.parse(fs.readFileSync(manifest, "utf8")) as { version: string };
  const cached = (...rel: string[]) => path.join(homes.codex, "plugins", "cache", "packdeck", "pd-release", version, ...rel, "SKILL.md");
  const own: Array<[string, string]> = [
    ["review", path.join(homes.codex, "skills", "review", "SKILL.md")],
    ["export-check", path.join(workspace, ".agents", "skills", "export-check", "SKILL.md")],
  ];
  const profile: Array<[string, string]> = [
    ["pd-release:changelog", cached("skills", "changelog")],
    ["pd-release:notes", cached("codex-skills", "notes")],
    ["pd-release:ops-verify", cached("command-skills", "ops-verify")],
  ];

  for (const shown of [false, true]) {
    if (shown) fs.appendFileSync(path.join(homes.codex, "config.toml"), "\n[features]\nomit_skill_descriptions = false\n");
    const bytes = (skills: Array<[string, string]>) => skills.map(([name, file]) => Buffer.byteLength(name + file + (shown ? described[name.replace("pd-release:", "")] : "")));
    const sum = (sizes: number[]) => sizes.reduce((total, size) => total + size, 0);
    const tokens = (sizes: number[]) => sum(sizes.map((size) => Math.ceil(size / 4)));
    for (const on of [true, false]) {
      if (on) engine.on("Release");
      else engine.off("Release");
      const report = computeLoadout(homes, homes.packdeck, { workspaceDir: workspace });
      const codex = report.agents.find((agent) => agent.harness === "codex")!;
      const listed = bytes([...own, ...(on ? profile : [])]);
      const [{ deltaDescriptionBytes, deltaDescriptionTokens }] = codex.profileImpacts;
      assert.deepEqual(
        { bytes: codex.totals.descriptionBytes, tokens: codex.totals.descriptionTokens, deltaDescriptionBytes, deltaDescriptionTokens },
        {
          bytes: sum(listed),
          tokens: tokens(listed),
          deltaDescriptionBytes: (on ? -1 : 1) * sum(bytes(profile)),
          deltaDescriptionTokens: (on ? -1 : 1) * tokens(bytes(profile)),
        },
        `descriptions ${shown ? "shown" : "omitted"}, profile ${on ? "on" : "off"}`,
      );
      assert.equal(formatLoadoutText(report, "codex").includes("names and locations only"), !shown);
    }
  }
});

// Intent: README.md — Loadout is hidden until the person enables it under Settings → Display → Loadout view.
test("loadoutView setting defaults off, persists on, and clears back to omitted default", (t) => {
  const { packdeck, engine } = makeFixture(t);
  const requests = createPanelRequests(engine);
  const settingsPath = path.join(packdeck, "settings.json");

  assert.equal(engine.status().loadoutView, "off");
  assert.equal(requests["packdeck.snapshot"]().loadoutView, "off");

  assert.deepEqual(requests["packdeck.setting.loadoutView"]({ enabled: true }), { loadoutView: "on" });
  assert.equal(engine.status().loadoutView, "on");
  assert.equal(JSON.parse(fs.readFileSync(settingsPath, "utf8")).loadoutView, "on");

  assert.deepEqual(requests["packdeck.setting.loadoutView"]({ enabled: false }), { loadoutView: "off" });
  assert.equal(engine.status().loadoutView, "off");
  assert.equal(JSON.parse(fs.readFileSync(settingsPath, "utf8")).loadoutView, undefined);
});
