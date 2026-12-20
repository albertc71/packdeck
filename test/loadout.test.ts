import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { saveApprovals } from "../src/approvals.ts";
import { openEngine } from "../src/engine.ts";
import { computeLoadout, estimateTokens, formatLoadoutText } from "../src/loadout.ts";
import { createPanelRequests } from "../src/panel-requests.ts";
import { packFilesRoot } from "../src/paths.ts";
import { packParts } from "../src/plugin-parts.ts";
import { loadPacks } from "../src/store.ts";
import type { Homes } from "../src/types.ts";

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

function makeFixture(t: test.TestContext) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-loadout-test-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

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

  // Installed skills, hook with secret arg, subagent
  writeSkill(path.join(claude, "skills", "shared-skill"), "shared-skill", "User-level shared skill wins in Claude Code");
  writeSkill(path.join(claude, "skills", "disabled-skill"), "disabled-skill", "Should not count when disabled");
  writeSkill(path.join(claude, "skills", "diff-overlap"), "diff-overlap", "Installed version of diff-overlap");
  writeFile(path.join(claude, "settings.json"), JSON.stringify({
    skillOverrides: { "disabled-skill": "off" },
    hooks: {
      PreToolUse: [
        { matcher: "Bash", hooks: [{ type: "command", command: "echo SECRET_HOOK_ARG_VALUE" }] },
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

  const profilesPath = path.join(packdeck, "profiles.json");
  const profiles = JSON.parse(fs.readFileSync(profilesPath, "utf8")) as Array<{ name: string; on: boolean }>;
  for (const p of profiles) p.on = p.name === "Alpha" || p.name === "Beta" || p.name === "SingleOnly";
  fs.writeFileSync(profilesPath, JSON.stringify(profiles, null, 2) + "\n", "utf8");

  return { tmp, packdeck, homes, workspace, engine, addedAlpha, alphaHook };
}

test("loadout matches apply/dedupe rules, redacts secrets including URL paths, moves hooks on profile flip, and never writes", (t) => {
  const { tmp, packdeck, homes, workspace, engine } = makeFixture(t);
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

  // Complete secret redaction including URL path and hook arguments
  const rawJson = JSON.stringify(report);
  const formatted = formatLoadoutText(report);
  for (const secret of [
    "SUPER_SECRET_PATH_TOKEN",
    "SUPER_SECRET_QUERY_TOKEN",
    "SUPER_SECRET_HEADER",
    "SUPER_SECRET_WS_ENV",
    "SECRET_HOOK_ARG_VALUE",
  ]) {
    assert.ok(!rawJson.includes(secret), `JSON report must redact ${secret}`);
    assert.ok(!formatted.includes(secret), `Formatted text must redact ${secret}`);
  }

  // Claude Code personal ~/.claude/skills outranks project .claude/skills (F3)
  const sharedEntries = claude.entries.filter((e) => e.kind === "skill" && e.name === "shared-skill");
  assert.equal(sharedEntries.length, 2);
  const sharedWinner = sharedEntries.find((e) => e.resolution === "active")!;
  const sharedShadowed = sharedEntries.find((e) => e.resolution === "shadowed")!;
  assert.equal(sharedWinner.scope, "installed");
  assert.equal(sharedShadowed.scope, "workspace");
  assert.equal(sharedShadowed.winnerId, sharedWinner.id);

  // Claude Code reads root .mcp.json and ignores .claude/mcp.json (F3)
  assert.ok(claude.entries.some((e) => e.kind === "mcp" && e.name === "ws-root-mcp" && e.resolution === "active"));
  assert.ok(!claude.entries.some((e) => e.kind === "mcp" && e.name === "ignored-claude-subdir-mcp"));

  // Single-skill member brings its skill ONLY — never pack MCP server or command (F1)
  assert.ok(claude.entries.some((e) => e.kind === "skill" && e.name === "single-skill" && e.resolution === "active"));
  assert.ok(!claude.entries.some((e) => e.kind === "mcp" && e.name === "single-pack-mcp"));
  assert.ok(!claude.entries.some((e) => e.kind === "command" && e.name === "hidden-cmd"));

  // Grok Build does not get plugin MCP servers (target agents from apply.ts, F1)
  const grok = report.agents.find((a) => a.harness === "grok")!;
  assert.ok(!grok.entries.some((e) => e.kind === "mcp" && e.name === "approved-mcp"));
  assert.ok(grok.workspaceDirsRead.includes(".cursor"));
  assert.ok(grok.entries.some((e) => e.kind === "skill" && e.name === "repo-cursor-skill" && e.resolution === "active"));

  // Different-content profile skill vs installed skill stays duplicate (both load, F4)
  const diffEntries = claude.entries.filter((e) => e.kind === "skill" && e.name === "diff-overlap");
  assert.equal(diffEntries.length, 2);
  assert.ok(diffEntries.some((e) => e.scope === "installed" && e.resolution === "active"));
  assert.ok(diffEntries.some((e) => e.scope === "profile" && e.resolution === "duplicate" && e.activeOnSession));

  // Disabled skill excluded from active totals
  const disabled = claude.entries.find((e) => e.kind === "skill" && e.name === "disabled-skill")!;
  assert.equal(disabled.resolution, "disabled");
  assert.equal(disabled.activeOnSession, false);

  // Managed MCP servers: approved active, pending needs-approval, refused refused (all config-metadata, F7)
  const approvedMcp = claude.entries.find((e) => e.kind === "mcp" && e.name === "approved-mcp")!;
  const pendingMcp = claude.entries.find((e) => e.kind === "mcp" && e.name === "pending-mcp")!;
  const refusedMcp = claude.entries.find((e) => e.kind === "mcp" && e.name === "refused-mcp")!;
  assert.equal(approvedMcp.resolution, "active");
  assert.equal(approvedMcp.costKind, "config-metadata");
  assert.equal(pendingMcp.resolution, "needs-approval");
  assert.equal(refusedMcp.resolution, "refused");

  // Prompt description totals exclude config-only MCP/hook entries (F7)
  const promptBytes = claude.entries.filter((e) => e.activeOnSession && e.costKind === "prompt-description").reduce((s, e) => s + e.descriptionBytes, 0);
  const configBytes = claude.entries.filter((e) => e.activeOnSession && e.costKind === "config-metadata").reduce((s, e) => s + e.descriptionBytes, 0);
  assert.equal(claude.totals.descriptionBytes, promptBytes);
  assert.equal(claude.totals.configOnlyBytes, configBytes);
  assert.ok(configBytes > 0);

  // Flipping HookOnly (explicit kind:"hook" member) ON moves the hook count delta (F2)
  const hookOnlyImpact = claude.profileImpacts.find((p) => p.name === "HookOnly")!;
  assert.equal(hookOnlyImpact.currentlyOn, false);
  assert.equal(hookOnlyImpact.deltaLoadedCount, 1);
  assert.equal(hookOnlyImpact.addedItems, 1);
  // Flipping Alpha (whole pack with approved hook) OFF removes its hook as well as skills/cmd/MCP (F2)
  const alphaImpact = claude.profileImpacts.find((p) => p.name === "Alpha")!;
  assert.ok(alphaImpact.removedItems >= 4, "Alpha off removes skill, command, MCP server, and hook");

  // IPC handler parity and read-only check
  const requests = createPanelRequests(engine);
  const ipcReport = requests["packdeck.loadout"]({ workspaceDir: workspace });
  assert.equal(ipcReport.summary.totalLoadedItems, report.summary.totalLoadedItems);
  assert.equal(ipcReport.summary.totalDescriptionBytes, report.summary.totalDescriptionBytes);
  assert.equal(ipcReport.summary.totalConfigOnlyBytes, report.summary.totalConfigOnlyBytes);
  assert.equal(treeDigest(tmp), before, "packdeck.loadout IPC must never modify any file");
});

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
    ...process.env,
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
